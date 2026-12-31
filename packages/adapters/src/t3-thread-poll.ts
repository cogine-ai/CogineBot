import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { runContinueJob, t3ThreadWatchJob } from "@rakazo/adapter-kit";
import type { T3SessionInput } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { Prisma, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { z } from "zod";
import {
  cloudAccess,
  cloudComputer,
  cloudEndpoint,
  cloudIdentity,
  cloudModeSetting,
  eligibleCloudComputer,
} from "./cloud-t3-mcp.js";
import type { CloudT3Verifier } from "./cloud-t3-verify.js";
import { ActionRuleDispatchError, dispatchTransaction } from "./connector-dispatch.js";
import type { T3ProgressState } from "./t3-progress.js";
import { extractT3ProgressSnapshot, feedT3ProgressSignal } from "./t3-progress.js";
import type { T3SendVerifier } from "./t3-thread-binding.js";
import {
  applyT3Observation,
  emptyT3Watch,
  observesDifferentWorkPoolRun,
  reconcileT3Send,
  t3ToolPayload,
} from "./t3-thread-binding.js";
import {
  decideT3Wake,
  isCloudT3ServerId,
  isT3TerminalStatus,
  readT3ThreadObservation,
  T3_MAX_READ_ERRORS,
  T3_WAKE_SETTLE_MS,
  T3ThreadReadResult,
  t3WakeNonce,
} from "./t3-thread-wake.js";
import {
  createT3WakeRun,
  lockReachableBinding,
  NO_DELIVERY,
  settleT3WakeDelivery,
} from "./t3-wake-delivery.js";
import type { T3WatchdogState } from "./t3-watchdog.js";
import { extractT3WatchdogSnapshot, feedT3WatchdogSignal } from "./t3-watchdog.js";

const t3WatchdogStates = new Map<string, T3WatchdogState>();
const t3ProgressStates = new Map<string, T3ProgressState>();
const t3ActivityScanCursors = new Map<string, { runId: string; cursor: number }>();
const MAX_T3_WATCHDOG_STATES = 2_000;
const MAX_T3_WATCHDOG_ACTIVITY_PAGES = 16;
const T3_WATCHDOG_OVERLAP_ITEMS = 20;

function setT3ActivityScanCursor(
  bindingId: string,
  entry: { runId: string; cursor: number } | null,
): void {
  t3ActivityScanCursors.delete(bindingId);
  if (!entry) return;
  if (t3ActivityScanCursors.size >= MAX_T3_WATCHDOG_STATES) {
    const oldest = t3ActivityScanCursors.keys().next().value;
    if (oldest !== undefined) t3ActivityScanCursors.delete(oldest);
  }
  t3ActivityScanCursors.set(bindingId, entry);
}

function latestUserMessagePosition(readData: unknown): number | null {
  if (!readData || typeof readData !== "object" || Array.isArray(readData)) return null;
  const rawItems = (readData as Record<string, unknown>).items;
  if (!Array.isArray(rawItems)) return null;
  let latest: number | null = null;
  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
    const kind = typeof item.kind === "string" ? item.kind.toLowerCase() : "";
    const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
    const createdBy = typeof item.createdBy === "string" ? item.createdBy.toLowerCase() : "";
    const pos =
      typeof item.position === "number" && Number.isFinite(item.position) ? item.position : null;
    if (
      pos !== null &&
      (type === "user_message" ||
        type === "user" ||
        kind === "user_message" ||
        kind === "user" ||
        role === "user" ||
        createdBy === "user")
    ) {
      if (latest === null || pos > latest) latest = pos;
    }
  }
  return latest;
}

async function readT3WatchdogActivityData(
  readThread: T3ThreadReader,
  binding: T3ReadBinding,
  initialReadData: unknown,
  prev: T3WatchdogState | null,
  activeRunId: string,
): Promise<unknown | null> {
  const userAnchor = latestUserMessagePosition(initialReadData);
  const savedScan = t3ActivityScanCursors.get(binding.id);
  const scanCursor = savedScan?.runId === activeRunId ? savedScan.cursor : null;
  let cursor =
    prev?.runId === activeRunId && prev.lastPosition !== null
      ? Math.max(0, prev.lastPosition - T3_WATCHDOG_OVERLAP_ITEMS)
      : scanCursor !== null
        ? Math.max(0, scanCursor - T3_WATCHDOG_OVERLAP_ITEMS)
        : userAnchor !== null
          ? Math.max(0, userAnchor - 1)
          : 0;
  const itemsByPosition = new Map<number, Record<string, unknown>>();
  const unpositionedItems: Record<string, unknown>[] = [];
  let hasMore = false;
  let lastMeta: Record<string, unknown> | null = null;

  for (let page = 0; page < MAX_T3_WATCHDOG_ACTIVITY_PAGES; page += 1) {
    const activityRead = await readThread(binding, { afterPosition: cursor });
    if (!activityRead.ok) return null;
    const data = activityRead.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    lastMeta = record;
    const rawItems = Array.isArray(record.items) ? record.items : [];
    let maxPos = cursor;
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      const pos =
        typeof item.position === "number" && Number.isFinite(item.position) ? item.position : null;
      if (pos !== null) {
        itemsByPosition.set(pos, item);
        if (pos > maxPos) maxPos = pos;
      } else {
        unpositionedItems.push(item);
      }
    }
    hasMore = record.hasMore === true;
    if (!hasMore || maxPos <= cursor) break;
    cursor = maxPos;
  }

  // If activity pagination did not reach the live tail within the page bound (e.g. a marathon
  // 1,000+ item thread right after worker restart), persist the scan cursor so the next poll
  // resumes forward instead of resetting to 0 forever, while skipping this tick to avoid false stalls.
  if (hasMore) {
    setT3ActivityScanCursor(binding.id, { runId: activeRunId, cursor });
    return null;
  }
  setT3ActivityScanCursor(binding.id, null);

  const mergedItems = [
    ...Array.from(itemsByPosition.entries())
      .sort(([left], [right]) => left - right)
      .map(([, item]) => item),
    ...unpositionedItems,
  ];
  return {
    ...(lastMeta ?? {}),
    items: mergedItems,
    hasMore: false,
  };
}

function setT3WatchdogState(bindingId: string, state: T3WatchdogState | null): void {
  t3WatchdogStates.delete(bindingId);
  if (!state) return;
  if (t3WatchdogStates.size >= MAX_T3_WATCHDOG_STATES) {
    const oldest = t3WatchdogStates.keys().next().value;
    if (oldest !== undefined) t3WatchdogStates.delete(oldest);
  }
  t3WatchdogStates.set(bindingId, state);
}

function setT3ProgressState(bindingId: string, state: T3ProgressState | null): void {
  t3ProgressStates.delete(bindingId);
  if (!state) return;
  if (t3ProgressStates.size >= MAX_T3_WATCHDOG_STATES) {
    const oldest = t3ProgressStates.keys().next().value;
    if (oldest !== undefined) t3ProgressStates.delete(oldest);
  }
  t3ProgressStates.set(bindingId, state);
}

/** Longest wait between failed reads of one thread. */
const MAX_BACKOFF_MS = 10 * 60_000;
const BASE_BACKOFF_MS = 60_000;
const READ_TIMEOUT_MS = 30_000;

export type T3ReadBinding = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  serverId: string;
  t3ThreadId: string;
  environmentId: string | null;
};

export type T3ReadDispatchCheck = (
  toolName: string,
  route: ConnectorRoute,
  tx?: Prisma.TransactionClient,
) => Promise<void>;

type T3ThreadReadOutcome =
  | { ok: true; data: unknown; serverRevision?: number }
  | { ok: false; reason: string; blockedByRule?: true; paused?: true; computerOffline?: true };

export type T3ThreadReader = (
  binding: T3ReadBinding,
  page?: Pick<T3SessionInput, "afterPosition" | "item"> & { signal?: AbortSignal },
  authorization?: {
    serverRevision: number;
    signal: AbortSignal;
    beforeDispatch?: T3ReadDispatchCheck;
  },
) => Promise<T3ThreadReadOutcome>;

/** Read a watched thread through the user's own MCP server, the same path the Bot's tools take. */
export function createT3ThreadReader(deps: {
  beforeDispatch?: T3ReadDispatchCheck;
  cloudMode?: string;
  signal?: AbortSignal;
  prisma: PrismaClient;
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  };
}): T3ThreadReader {
  return async (binding, page, authorization) => {
    const server = await deps.prisma.mcpServer.findFirst({
      where: {
        id: binding.serverId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        enabled: true,
        ...(authorization ? { revision: authorization.serverRevision } : {}),
      },
      select: { id: true, slug: true, revision: true, endpoint: true },
    });
    if (!server) return { ok: false, reason: "The T3 server is not registered or is disabled." };
    let computerId: string | undefined;
    if (server.endpoint === cloudEndpoint) {
      if (!cloudModeSetting(deps.cloudMode))
        return { ok: false, paused: true, reason: "Cloud T3 is disabled." };
      const bot = await deps.prisma.bot.findFirst({
        where: { id: binding.botId, userId: binding.userId, spaceId: binding.spaceId },
        select: {
          computerId: true,
          ...(page && {
            archivedAt: true,
            computerSwitching: true,
            deletionPending: true,
            computer: {
              select: {
                state: true,
                kind: true,
                scope: true,
                homeKey: true,
                spaceId: true,
                userId: true,
                controlHolder: true,
                stopRequestedAt: true,
              },
            },
          }),
        },
      });
      if (!bot?.computerId || cloudIdentity(binding.botId, bot.computerId).id !== server.id)
        return { ok: false, reason: "The dedicated T3 computer changed." };
      // A session preview must not wake a computer or retry a known power state.
      if (
        page &&
        bot.computer &&
        (bot.computer.state === "suspended" || bot.computer.state === "stopped")
      ) {
        if (
          bot.archivedAt ||
          bot.computerSwitching ||
          bot.deletionPending ||
          !eligibleCloudComputer(bot.computer, binding)
        )
          return { ok: false, reason: "The dedicated T3 computer is unavailable." };
        return { ok: false, computerOffline: true, reason: "Computer is not running." };
      }
      computerId = bot.computerId;
    }
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const callerSignal = authorization?.signal ?? page?.signal ?? deps.signal;
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
    const operation = `t3-watch:${binding.id}:${Date.now()}`;
    const tool = `mcp__${server.slug}__t3_thread_read`;
    const route: ConnectorRoute = {
      connectorId: "mcp",
      toolName: "t3_thread_read",
      resourceId: server.id,
      resourceRevision: server.revision,
    };
    const check = deps.beforeDispatch ?? authorization?.beforeDispatch;
    let ruleError: ActionRuleDispatchError | undefined;
    const verifyDispatch = async (tx?: Prisma.TransactionClient) => {
      try {
        await check?.(tool, route, tx);
      } catch (error) {
        if (error instanceof ActionRuleDispatchError) ruleError = error;
        throw error;
      }
    };
    const beforeDispatch =
      check &&
      Object.assign(() => verifyDispatch(), {
        [dispatchTransaction]: verifyDispatch,
      });
    let outcome: T3ThreadReadOutcome = {
      ok: false,
      reason: "The T3 server returned nothing.",
    };
    try {
      for await (const event of deps.connector.execute(
        {
          tool,
          ...(beforeDispatch ? { beforeDispatch } : {}),
          args: {
            threadId: binding.t3ThreadId,
            ...(binding.environmentId ? { environmentId: binding.environmentId } : {}),
            ...(page
              ? {
                  view: "activity",
                  ...(page.item
                    ? {
                        itemId: page.item.id,
                        textOffset: page.item.offset,
                        afterPosition: page.item.position - 1,
                        limit: 1,
                      }
                    : { afterPosition: page.afterPosition, limit: 50 }),
                  maxCharsPerItem: 20_000,
                }
              : {}),
          },
          executionId: operation,
          route,
        },
        {
          ...{
            [cloudAccess]: {
              threadId: binding.t3ThreadId,
              environmentId: binding.environmentId ?? undefined,
            },
            [cloudComputer]: computerId,
          },
          operationId: operation,
          traceId: operation,
          spaceId: binding.spaceId,
          userId: binding.userId,
          botId: binding.botId,
          signal,
        },
      )) {
        if (event.type === "error") outcome = { ok: false, reason: event.message };
        if (event.type === "result") {
          const data = t3ToolPayload(event.data);
          outcome =
            data === undefined
              ? { ok: false, reason: "The T3 server returned an error." }
              : { ok: true, data, serverRevision: server.revision };
        }
      }
    } catch (error) {
      outcome = { ok: false, reason: error instanceof Error ? error.message : "Read failed." };
    }
    return ruleError ? { ok: false, reason: ruleError.message, blockedByRule: true } : outcome;
  };
}

export type T3PollDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "append" | "notify">;
  readThread: T3ThreadReader;
  verifySend?: T3SendVerifier;
  /** True while the push stream is delivering changes, so reads only reconcile. */
  pushHealthy?: () => boolean;
  /** Optional post-completion deterministic verification & bounded auto-retry hook for Cloud T3. */
  verifyCompletedCloudT3?: CloudT3Verifier;
  /**
   * Opt-in mid-flight progress signals into `bot_signals`. Off by default so routine
   * T3 compilation chatter does not consume the Bot's hourly wake budget; watchdog
   * anomaly alerts (`command_loop` / `silent_stall`) and terminal/blocked wakes remain active.
   */
  emitMidFlightProgressSignals?: boolean;
};

/**
 * One scheduled look at a watched thread: read it, apply what it shows, then check how the wake
 * it may owe the Bot is going, and schedule the next look. The two are independent: a thread that
 * cannot be read still has its wake delivered, and a wake still being delivered does not stop the
 * thread being read.
 */
export async function pollT3Thread(deps: T3PollDeps, bindingId: string): Promise<void> {
  const binding = await deps.prisma.t3ThreadBinding.findUnique({ where: { id: bindingId } });
  if (!binding) return;
  const now = Date.now();
  if (!binding.watching) {
    if (
      deps.verifySend &&
      binding.nextCheckAt &&
      binding.nextCheckAt.getTime() <= now + 1000 &&
      (!binding.controlLeaseUntil || binding.controlLeaseUntil.getTime() <= now)
    ) {
      await reconcileT3Send(deps, binding, deps.verifySend);
    }
    return;
  }
  if (binding.nextCheckAt && binding.nextCheckAt.getTime() > now + 1000) {
    // Woken early, for instance by a replaced job; the row says when the next look is due.
    await deps.jobs
      .enqueue(t3ThreadWatchJob({ bindingId }, binding.nextCheckAt))
      .catch(() => undefined);
    return;
  }
  if (!terminalWakeAwaitingDelivery(binding) || binding.errorCount < T3_MAX_READ_ERRORS) {
    const read = await deps.readThread(binding);
    const observation = read.ok
      ? readT3ThreadObservation({
          source: "read",
          read: read.data,
          ...(binding.workPoolRunId && binding.runId && { workPoolT3RunId: binding.runId }),
        })
      : undefined;
    const unconfirmed =
      !binding.workPoolRunId && observation && emptyT3Watch(binding, observation) === "unconfirmed";
    if (observation && !observesDifferentWorkPoolRun(binding, observation) && !unconfirmed) {
      const plannedWake = decideT3Wake(binding, observation).wake;
      let observedBindingAt = binding.updatedAt;
      if (plannedWake) {
        const complete = await readWakeMessages(
          deps.readThread,
          binding,
          observation.activeRunId ?? observation.latestRunId,
          read.ok ? read.serverRevision : undefined,
        );
        if (complete) observation.messages = complete;
        else observation.messagesIncomplete = true;

        if (
          deps.verifyCompletedCloudT3 &&
          plannedWake.reason === "terminal" &&
          observation.status === "completed" &&
          isCloudT3ServerId(binding.serverId) &&
          !binding.workPoolRunId
        ) {
          const verified = await deps
            .verifyCompletedCloudT3(binding, observation, read.ok ? read.data : undefined)
            .catch(() => undefined);
          if (verified?.updatedBindingAt) observedBindingAt = verified.updatedBindingAt;
          if (verified?.retried) return;
          if (verified?.evidenceSummary) {
            observation.verificationSummary = verified.evidenceSummary;
          }
        }
      }
      if (
        !plannedWake &&
        !isT3TerminalStatus(observation.status) &&
        observation.activeRunId !== null &&
        observation.pending === null &&
        read.ok &&
        deps.prisma.botSignal &&
        deps.prisma.bot
      ) {
        const prev = t3WatchdogStates.get(bindingId) ?? null;
        const prevProgress = t3ProgressStates.get(bindingId) ?? null;
        const activityData = await readT3WatchdogActivityData(
          deps.readThread,
          binding,
          read.data,
          prev,
          observation.activeRunId,
        ).catch(() => null);
        const snapshot = activityData
          ? extractT3WatchdogSnapshot(activityData, {
              t3ThreadId: binding.t3ThreadId,
              runId: observation.activeRunId,
              title: observation.title ?? binding.title,
              status: observation.status,
              runStartedAt: observation.runStartedAt ?? null,
              now: new Date(now),
            })
          : null;
        let watchdogAlerted = false;
        if (snapshot) {
          const evaluated = await feedT3WatchdogSignal(
            { prisma: deps.prisma, jobs: deps.jobs },
            { spaceId: binding.spaceId, userId: binding.userId, botId: binding.botId },
            prev,
            snapshot,
          ).catch((error) => {
            getLogger().warn("T3 mid-flight watchdog signal failed", error);
            return null;
          });
          if (evaluated) {
            setT3WatchdogState(bindingId, evaluated.nextState);
            watchdogAlerted = Boolean(evaluated.alert);
          }
        }
        if (
          deps.emitMidFlightProgressSignals !== false &&
          activityData &&
          !binding.workPoolRunId &&
          !watchdogAlerted
        ) {
          const progressSnapshot = extractT3ProgressSnapshot(activityData, {
            t3ThreadId: binding.t3ThreadId,
            environmentId: binding.environmentId,
            serverId: binding.serverId,
            runId: observation.activeRunId,
            title: observation.title ?? binding.title,
            status: observation.status,
            runStartedAt: observation.runStartedAt ?? null,
            now: new Date(now),
          });
          if (progressSnapshot) {
            const evaluatedProgress = await feedT3ProgressSignal(
              { prisma: deps.prisma, jobs: deps.jobs },
              { spaceId: binding.spaceId, userId: binding.userId, botId: binding.botId },
              prevProgress,
              progressSnapshot,
            ).catch((error) => {
              getLogger().warn("T3 mid-flight progress signal failed", error);
              return null;
            });
            if (evaluatedProgress) setT3ProgressState(bindingId, evaluatedProgress.nextState);
          }
        }
      } else if (
        isT3TerminalStatus(observation.status) ||
        observation.activeRunId === null ||
        observation.pending !== null
      ) {
        setT3WatchdogState(bindingId, null);
        setT3ProgressState(bindingId, null);
        setT3ActivityScanCursor(bindingId, null);
      }
      await applyT3Observation(deps, bindingId, observation, {
        pushHealthy: deps.pushHealthy?.() ?? false,
        observedBindingAt,
        serverRevision: read.ok ? read.serverRevision : undefined,
      });
    } else if (unconfirmed || (!read.ok && read.paused)) {
      // A healthy empty read is not a refusal. Reconcile slowly until the first run or
      // an explicit stop, without consuming the budget for consecutive read failures.
      const nextCheckAt = new Date(now + (unconfirmed ? MAX_BACKOFF_MS : BASE_BACKOFF_MS));
      const updated = await deps.prisma.t3ThreadBinding.updateMany({
        where: { id: bindingId, watching: true, updatedAt: binding.updatedAt },
        data: { nextCheckAt, ...(unconfirmed && { errorCount: 0 }) },
      });
      if (updated.count)
        await deps.jobs
          .enqueue(t3ThreadWatchJob({ bindingId }, nextCheckAt))
          .catch(() => undefined);
    } else {
      await recordFailedRead(deps, binding, read, now);
    }
  }
  // After the read, so an event it just found replaces one still undelivered instead of racing it.
  await settleT3WakeDelivery(deps, bindingId).catch((error) => {
    getLogger().warn("T3 wake delivery was not settled", {
      bindingId,
      reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  });
}

const T3_WAKE_READ_CHAR_LIMIT = 256_000;
const T3_WAKE_READ_ITEM_LIMIT = 1024;

/** Read the executor messages and any continuation of a long text item before sending the wake. */
async function readWakeMessages(
  read: T3ThreadReader,
  binding: T3ReadBinding & { messagePosition: number | null; messageId: string | null },
  observedRunId: string | null,
  serverRevision: number | undefined,
) {
  let cursor = binding.messagePosition ?? -1;
  const items: NonNullable<z.infer<typeof T3ThreadReadResult>["items"]> = [];
  const signal = AbortSignal.timeout(30_000);
  let characters = 0;
  while (!signal.aborted) {
    const page = await read(binding, { afterPosition: cursor, signal });
    if (!page.ok || page.serverRevision !== serverRevision) return undefined;
    const parsed = T3ThreadReadResult.safeParse(page.data);
    if (!parsed.success || !parsed.data.items) return undefined;
    const { thread, hasMore, nextPosition } = parsed.data;
    if ((thread.activeRunId ?? thread.latestRunId ?? null) !== observedRunId) return undefined;
    for (const item of parsed.data.items) {
      if (item.type !== "assistant_message" && item.type !== "user_message") continue;
      if (item.position === undefined) return undefined;
      characters += item.text?.length ?? 0;
      if (characters > T3_WAKE_READ_CHAR_LIMIT || items.length >= T3_WAKE_READ_ITEM_LIMIT)
        return undefined;
      if (item.type === "assistant_message" && item.itemId && item.textTruncated) {
        let offset = item.nextTextOffset;
        while (offset && !signal.aborted) {
          const chunk = await read(binding, {
            afterPosition: cursor,
            item: { id: item.itemId, position: item.position, offset },
            signal,
          });
          if (chunk.ok && chunk.serverRevision !== serverRevision) return undefined;
          const next = chunk.ok ? T3ThreadReadResult.safeParse(chunk.data) : undefined;
          const part = next?.success
            ? next.data.items?.find(({ itemId }) => itemId === item.itemId)
            : undefined;
          if (!part?.text) break;
          characters += part.text.length;
          if (characters > T3_WAKE_READ_CHAR_LIMIT) return undefined;
          item.text = (item.text ?? "") + part.text;
          item.textTruncated = part.textTruncated;
          offset =
            part.nextTextOffset && part.nextTextOffset > offset ? part.nextTextOffset : undefined;
        }
      }
      items.push(item);
    }
    if (!hasMore) {
      return readT3ThreadObservation({ source: "read", read: { thread, items } })?.messages;
    }
    if (nextPosition == null || nextPosition <= cursor) return undefined;
    cursor = nextPosition;
  }
  return undefined;
}

function terminalWakeAwaitingDelivery(binding: {
  workPoolRunId: string | null;
  terminalRunId: string | null;
  wakeKey: string | null;
}): boolean {
  return Boolean(
    binding.wakeKey?.startsWith("unreadable:") ||
      (binding.terminalRunId && binding.wakeKey === `terminal:${binding.terminalRunId}`),
  );
}

async function recordFailedRead(
  deps: T3PollDeps,
  binding: { id: string; errorCount: number; updatedAt: Date },
  read: { ok: true; data: unknown } | { ok: false; reason: string },
  now: number,
): Promise<void> {
  const bindingId = binding.id;
  const errorCount = Math.min(binding.errorCount + 1, T3_MAX_READ_ERRORS);
  const giveUp = errorCount >= T3_MAX_READ_ERRORS;
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** Math.min(errorCount - 1, 6), MAX_BACKOFF_MS);
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE id = ${bindingId} FOR UPDATE`;
    const current = await tx.t3ThreadBinding.findUnique({ where: { id: bindingId } });
    if (!current?.watching || current.updatedAt.getTime() !== binding.updatedAt.getTime()) return;
    // The recovery scan must still find a terminal wake if the worker exits before settlement.
    const terminalWake = terminalWakeAwaitingDelivery(current);
    const abandon =
      giveUp && !terminalWake && !(current.terminalRunId && isT3TerminalStatus(current.status));
    const reachable = abandon && (await lockReachableBinding(tx, current));
    // Before the first run, each send can independently exhaust its recovery.
    const wakeKey = `unreadable:${current.runId ?? `unknown:${current.controlSequence}`}`;
    const wakeRunId = reachable
      ? await createT3WakeRun(
          tx,
          current,
          t3WakeNonce(bindingId, wakeKey),
          !current.runId && current.controlSequence > current.appliedControlSequence
            ? `T3 never confirmed a run on thread ${current.t3ThreadId}. The watch stopped. Its outcome is unknown.`
            : `T3 thread ${JSON.stringify(current.title || current.t3ThreadId)} (${current.t3ThreadId}) could no longer be read. The watch stopped after repeated read failures. Its outcome is unknown.`,
        )
      : undefined;
    const nextCheckAt = !giveUp
      ? new Date(now + delay)
      : terminalWake || wakeRunId
        ? new Date(now + T3_WAKE_SETTLE_MS)
        : null;
    await tx.t3ThreadBinding.update({
      where: { id: bindingId },
      data: {
        errorCount,
        watching: nextCheckAt !== null,
        nextCheckAt,
        ...(abandon && { ...NO_DELIVERY, status: "unverified" }),
        ...(wakeRunId && { wakeKey, wakeRunId, wakeAttempts: 1 }),
      },
    });
    return { nextCheckAt, wakeRunId };
  });
  if (!committed) return;
  if (committed.wakeRunId) {
    await deps.jobs.enqueue(runContinueJob(committed.wakeRunId)).catch(() => undefined);
  }
  getLogger().warn(committed.nextCheckAt ? "T3 thread read failed" : "T3 thread watch given up", {
    bindingId,
    errorCount,
    reason: read.ok ? "No current executor observation was available." : read.reason.slice(0, 200),
  });
  if (committed.nextCheckAt) {
    await deps.jobs
      .enqueue(t3ThreadWatchJob({ bindingId }, committed.nextCheckAt))
      .catch(() => undefined);
  }
}

/** A shell event names the state, while the read supplies the full result. */
export async function requestT3WatchRead(
  deps: Pick<T3PollDeps, "prisma" | "jobs">,
  serverIds: readonly string[],
  t3ThreadId: string,
  dueAt: Date,
  confirmInterruption = false,
) {
  const due = await runAsSystem("schedule a read for a T3 thread update", () =>
    deps.prisma.t3ThreadBinding.updateManyAndReturn({
      where: {
        serverId: { in: [...serverIds] },
        t3ThreadId,
        stoppedAt: null,
        watching: true,
        errorCount: { lt: T3_MAX_READ_ERRORS },
        ...(confirmInterruption
          ? {}
          : { OR: [{ nextCheckAt: null }, { nextCheckAt: { gt: dueAt } }] }),
      },
      data: { nextCheckAt: dueAt },
      select: { id: true },
    }),
  );
  for (const { id } of due) {
    await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId: id }, dueAt)).catch(() => undefined);
  }
}

/** Queue a look for every watched thread that is due and has no job waiting. */
export async function reconcileT3ThreadWatches(
  deps: Pick<T3PollDeps, "prisma" | "jobs">,
): Promise<void> {
  const due = await runAsSystem("find T3 thread watches that are due", () =>
    deps.prisma.t3ThreadBinding.findMany({
      where: {
        OR: [{ watching: true }, { pendingSend: { not: Prisma.DbNull }, stoppedAt: { not: null } }],
        nextCheckAt: { lte: new Date(Date.now() - 30_000) },
      },
      orderBy: { nextCheckAt: "asc" },
      take: 100,
      select: { id: true },
    }),
  );
  for (const binding of due) {
    // The replace key makes this safe when a job is already waiting.
    await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId: binding.id })).catch(() => undefined);
  }
}
