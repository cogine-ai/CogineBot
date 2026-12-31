import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob, t3ThreadWatchJob } from "@rakazo/adapter-kit";
import { parseT3SessionLink, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isConversationalRun } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  EMPTY_WORK_POOL_LAUNCH,
  lockSpaceLifecycle,
  matchesT3Connection,
  Prisma,
  runAsSystem,
  runAsTenant,
  settleCollaborationReturnInTransaction,
  T3_FIRST_SEND_STATE,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { peerRequestWorkInFlight } from "./bot-messages.js";
import { notifyCollaborationNotices } from "./collaboration-policy.js";
import { ActionRuleDispatchError } from "./connector-dispatch.js";
import type { ContinuationTask } from "./continuation-context.js";
import { CURRENT_WORK_LIST_LIMIT } from "./continuation-context.js";
import { DEFERRED_PEER_REQUEST } from "./peer-delegations.js";
import type { T3ControlBinding } from "./t3-session-control.js";
import {
  adaptiveCloudT3PollMs,
  buildT3WakePrompt,
  decideT3Messages,
  decideT3Wake,
  isCloudT3ServerId,
  isT3CheckRoutine,
  isT3TerminalStatus,
  T3_POLL_MS,
  T3_PUSH_RECONCILE_MS,
  T3_WAKE_MAX_ATTEMPTS,
  T3_WAKE_SETTLE_MS,
  type T3Observation,
  type T3WakeEvent,
  t3CheckRoutineThreadId,
  t3WakeAttemptNonce,
  t3WakeBindingId,
  t3WakeEventIsCurrent,
  t3WakeNonce,
} from "./t3-thread-wake.js";
import {
  concludeWorkPoolDelivery,
  createT3WakeRun,
  lockReachableBinding,
  NO_DELIVERY,
  workPoolExecutorOutcome,
} from "./t3-wake-delivery.js";

import { postStallNoticeInTransaction } from "./wake-outbox.js";

export type T3WatchDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "append" | "notify">;
};

/** The T3 tools that start or continue work on a thread. A successful call binds the thread. */
export const T3_BINDING_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_launch",
  "t3_thread_send",
]);

/** The T3 tool with which the Bot stops a thread itself. */
export const T3_STOP_TOOL = "t3_thread_interrupt";

const receiptSchema = z
  .object({
    threadId: z.string().min(1).max(512).optional(),
    environmentId: z.string().min(1).max(200).optional(),
    link: z.string().max(1024).optional(),
    runId: z.string().min(1).max(512).nullish(),
    status: z.string().max(64).nullish(),
    messageId: z.string().min(1).max(512).optional(),
  })
  .passthrough();

/** An MCP tool result carries its data as structured content or as one JSON text part. */
export function t3ToolPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") return undefined;
  const value = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  if (value.isError) return undefined;
  if (value.structuredContent !== undefined) return value.structuredContent;
  const text = value.content?.find((part) => part.type === "text")?.text;
  if (text === undefined) return result;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export type T3BindingInput = {
  dispatch?: T3ControlDispatch;
  spaceId: string;
  userId: string;
  botId: string;
  /** The chat thread that receives the wake. */
  threadId: string;
  serverId: string;
  workPoolRunId?: string;
  /** The source binding must still belong to this assignment when the receipt arrives. */
  workPoolWakeBindingId?: string;
  ownerMessageIds?: string[];
  requestRunId?: string;
  sourceRunId?: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  /** The pull request a review Bot's launch reviews; a later launch for it continues this thread. */
  pullRequestKey?: string;
  /** Optional holding this T3 work belongs to, so holding reconciler & summary see the live wait. */
  holdingId?: string;
};

export class T3ControlBusyError extends Error {
  constructor() {
    super("A T3 request is in progress. Try again shortly.");
  }
}

// Longer than the owner and MCP request deadlines. A crashed dispatcher
// cannot hold the session permanently.
const CONTROL_LEASE_MS = 120_000;

const firstSendState = { ...T3_FIRST_SEND_STATE, wakeKey: null };

export type T3ControlDispatch = {
  id: string;
  runId: string | null;
  controlSequence: number;
  armed?: boolean;
  retryUpdatedAt?: Date;
};

/** Reserve the order before crossing the connector boundary. A prepared send
 * must also survive a lost receipt, so arm its recovery in the same write. */
export async function beginT3Control(
  store: Pick<Prisma.TransactionClient, "t3ThreadBinding">,
  scope: Pick<T3BindingInput, "spaceId" | "userId" | "botId" | "threadId" | "serverId"> & {
    t3ThreadId: string;
    ownerBindingId?: string;
    retryUpdatedAt?: Date;
  },
  toolName: "t3_thread_send" | typeof T3_STOP_TOOL,
): Promise<T3ControlDispatch | undefined> {
  const now = new Date();
  const controlLeaseUntil = new Date(now.getTime() + CONTROL_LEASE_MS);
  // A cloud verifier already claimed this exact version for its completion.
  // Its own lease writes may preserve the claim only while no other writer won.
  const version = scope.retryUpdatedAt ? { updatedAt: scope.retryUpdatedAt } : {};
  const send = toolName === "t3_thread_send";
  const where = {
    ...version,
    // Protect the accepted run until its authorized read settles. Stops must still work.
    ...(send && { pendingSend: { equals: Prisma.DbNull } }),
    OR: [{ controlLeaseUntil: null }, { controlLeaseUntil: { lte: now } }],
    spaceId: scope.spaceId,
    userId: scope.userId,
    botId: scope.botId,
    threadId: scope.threadId,
    serverId: scope.serverId,
    t3ThreadId: scope.t3ThreadId,
    ...(scope.ownerBindingId ? { id: scope.ownerBindingId, workPoolRunId: null } : {}),
  };
  const select = { id: true, runId: true, controlSequence: true } as const;
  const controlSequence = { increment: 1 };
  const preparedState = { ...firstSendState, watching: false };
  if (send) {
    const [prepared] = await store.t3ThreadBinding.updateManyAndReturn({
      where: { ...where, ...preparedState },
      data: {
        controlSequence,
        controlLeaseUntil,
        watching: true,
        errorCount: 0,
        nextCheckAt: new Date(Date.now() + T3_PUSH_RECONCILE_MS),
      },
      select,
    });
    if (prepared) return { ...prepared, armed: true };
  }
  // A refusal can restore the prepared state between the two updates. Also
  // wait for an unreadable wake to settle, since it will turn off the watch.
  const settling = { status: "unverified", runId: null, wakeKey: { not: null } };
  const [current] = await store.t3ThreadBinding.updateManyAndReturn({
    where: send ? { ...where, NOT: [preparedState, settling] } : where,
    data: { controlSequence, controlLeaseUntil, ...version },
    select,
  });
  if (current)
    return scope.retryUpdatedAt ? { ...current, retryUpdatedAt: scope.retryUpdatedAt } : current;
  const { botId, serverId, t3ThreadId } = scope;
  const existing = await store.t3ThreadBinding.findUnique({
    where: { botId_serverId_t3ThreadId: { botId, serverId, t3ThreadId } },
    select: { id: true, threadId: true, workPoolRunId: true },
  });
  // An unbound thread can be adopted by a Bot on the first successful send.
  if (
    !existing ||
    (scope.ownerBindingId && (existing.id !== scope.ownerBindingId || existing.workPoolRunId))
  )
    return;
  if (existing.threadId !== scope.threadId)
    throw new Error("Use the original chat to control this T3 session.");
  throw new T3ControlBusyError();
}

// Release a successful control only after recording its receipt. A different
// run must not win the handoff. Ambiguous failures leave the lease to expire.
export async function finishT3Control(
  store: Pick<Prisma.TransactionClient, "t3ThreadBinding">,
  dispatch: T3ControlDispatch,
  refused: boolean,
) {
  const where = { id: dispatch.id, controlSequence: dispatch.controlSequence };
  try {
    if (refused && dispatch.armed) {
      const released = await store.t3ThreadBinding.updateMany({
        where: { ...where, ...firstSendState, watching: true },
        data: { controlLeaseUntil: null, watching: false, nextCheckAt: null, errorCount: 0 },
      });
      if (released.count) return;
    }
    if (dispatch.retryUpdatedAt) {
      const released = await store.t3ThreadBinding.updateMany({
        where: { ...where, updatedAt: dispatch.retryUpdatedAt },
        data: { controlLeaseUntil: null, updatedAt: dispatch.retryUpdatedAt },
      });
      if (released.count) return;
    }
    await store.t3ThreadBinding.updateMany({ where, data: { controlLeaseUntil: null } });
  } catch {
    getLogger().warn("T3 control release deferred until lease expiry");
  }
}

// A push can reveal a successor before its receipt arrives. A later dispatch
// alone is insufficient evidence of success: it may have been rejected.
function superseded(
  binding: T3ControlDispatch & { appliedControlSequence: number },
  dispatch: T3ControlDispatch,
  runId: string | null | undefined,
) {
  return (
    binding.appliedControlSequence >= dispatch.controlSequence ||
    (binding.controlSequence > dispatch.controlSequence &&
      binding.runId !== dispatch.runId &&
      binding.runId !== runId)
  );
}

async function scheduleWatch(
  deps: Pick<T3WatchDeps, "jobs">,
  bindingId: string,
  availableAt: Date | null,
) {
  if (!availableAt) return;
  // The row is the outbox; a lost job is recovered by reconciliation.
  await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId }, availableAt)).catch(() => {
    getLogger().warn("T3 thread watch scheduling deferred to reconciliation");
  });
}

// A started terminal report can outlive the binding's wake pointer. Link its
// own run so the ordinary outcome job can finish delivery after a handoff.
async function linkPeerReport(
  tx: Prisma.TransactionClient,
  scope: Pick<T3BindingInput, "spaceId" | "userId" | "botId" | "threadId">,
  bindingId: string,
  runId: string,
  request: { id: string; createdAt: Date; collaborationStatus: string | null },
  server: Parameters<typeof matchesT3Connection>[0],
) {
  // An executor ID ending in a retry suffix is ambiguous after the pointer is gone.
  if (/#\d+$/.test(runId)) return false;
  const nonces = Array.from({ length: T3_WAKE_MAX_ATTEMPTS }, (_, index) =>
    t3WakeAttemptNonce(bindingId, `terminal:${runId}`, index + 1),
  );
  const eligible = {
    ...scope,
    trigger: "cloud_agent",
    createdAt: { gte: request.createdAt },
    receivedOutsideMessage: false,
    memberGrant: null,
  };
  const reportable = [
    { status: "completed" },
    { status: { in: [...ACTIVE_RUN_STATUSES] }, startedAt: { not: null } },
  ];
  const attempts = await tx.run.findMany({
    where: { ...eligible, clientNonce: { in: nonces }, OR: [...reportable, { status: "failed" }] },
    select: {
      id: true,
      status: true,
      clientNonce: true,
      peerRequestRunId: true,
      t3WakeServerRevision: true,
    },
  });
  for (const nonce of nonces) {
    const attempt = attempts.find((row) => row.clientNonce === nonce);
    if (
      attempt?.t3WakeServerRevision == null ||
      !matchesT3Connection(server, attempt.t3WakeServerRevision) ||
      (attempt.peerRequestRunId && attempt.peerRequestRunId !== request.id)
    )
      return false;
    if (attempt.status === "failed") continue;
    if (attempt.peerRequestRunId === request.id) return true;
    if (request.collaborationStatus !== "waiting_peer") return false;
    const attached = await tx.run.updateMany({
      where: {
        ...eligible,
        id: attempt.id,
        t3WakeServerRevision: attempt.t3WakeServerRevision,
        peerRequestRunId: null,
        botOutcomeReturnedAt: null,
        OR: reportable,
      },
      data: { peerRequestRunId: request.id },
    });
    return attached.count === 1;
  }
  return false;
}

// An accepted send can lose its watch before the request has finished. Keep
// the obligation on the request itself. The last live task can still answer it.
async function retainPeerOutcome(
  tx: Prisma.TransactionClient,
  scope: Pick<T3BindingInput, "spaceId" | "userId" | "botId" | "threadId">,
  requestId: string,
) {
  const { spaceId, userId, botId, threadId } = scope;
  const pending = await peerRequestWorkInFlight(tx, requestId);
  await tx.run.updateMany({
    where: {
      spaceId,
      userId,
      botId,
      threadId,
      id: requestId,
      origin: "bot_peer",
      trigger: "bot_message",
      collaborationStatus: "waiting_peer",
      status: { in: [...ACTIVE_RUN_STATUSES, "completed"] },
      OR: [{ peerOutcomeText: null }, { peerOutcomeText: "" }],
    },
    data: { peerOutcomeText: "", ...(!pending && { botOutcomeReturnedAt: null }) },
  });
}

// Retire only an orphaned wait. A displaced wake can still owe a result until it ends.
async function settleDisplacedRequest(
  tx: Prisma.TransactionClient,
  scope: Pick<T3BindingInput, "spaceId" | "userId" | "botId" | "threadId">,
  oldId: string | null | undefined,
) {
  if (!oldId) return [];
  const { spaceId, userId, botId, threadId } = scope;
  const deferred = await tx.run.findFirst({
    where: {
      spaceId,
      userId,
      botId,
      threadId,
      id: oldId,
      origin: "bot_peer",
      ...DEFERRED_PEER_REQUEST,
    },
    select: { peerOutcomeText: true },
  });
  if (!deferred || (await peerRequestWorkInFlight(tx, oldId))) return [];
  if (deferred.peerOutcomeText === "") {
    // The request deferred first. Let its ordinary delivery job consume the
    // missing-report fallback using the same key as a direct reply.
    await tx.run.updateMany({
      where: { id: oldId, ...DEFERRED_PEER_REQUEST },
      data: { botOutcomeReturnedAt: null },
    });
    return [];
  }
  return settleCollaborationReturnInTransaction(tx, oldId);
}

export async function reconcileDisplacedWake(
  deps: Pick<T3WatchDeps, "prisma" | "events">,
  run: Pick<T3BindingInput, "spaceId" | "userId" | "botId" | "threadId">,
  bindingId: string,
  requestId: string,
) {
  const { spaceId, userId, botId, threadId } = run;
  const scope = { spaceId, userId, botId, threadId };
  const notices = await deps.prisma.$transaction(async (tx) => {
    await lockSpaceLifecycle(tx, spaceId);
    const binding = await tx.t3ThreadBinding.findFirst({
      where: { id: bindingId, ...scope },
      select: { requestRunId: true },
    });
    // A still-bound failure belongs to the ordinary wake retry path.
    if (!binding || binding.requestRunId === requestId) return [];
    return settleDisplacedRequest(tx, scope, requestId);
  });
  await notifyCollaborationNotices(deps.events, notices);
}

/** T3 can refuse a call using the MCP error flag or an error in the payload. */
export function isT3ToolError(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  if ("isError" in result && result.isError === true) return true;
  const payload = t3ToolPayload(result);
  return Boolean(
    payload && typeof payload === "object" && "error" in payload && payload.error != null,
  );
}

// Bound the period a displaced receipt can reserve the session, including
// when the provider keeps the turn queued or the transport never recovers.
const SEND_VERIFICATION_MS = 15 * 60_000;

const pendingSendSchema = z.object({
  verifyUntil: z.number().int().optional(),
  runId: z.string().min(1).max(512),
  serverRevision: z.number().int(),
  requestRunId: z.string().optional(),
  messageId: z.string().optional(),
  ownerMessageIds: z.array(z.string()),
});

/** An endpoint change can reuse a server, thread and run ID. Only policy edits preserve continuity. */
async function receiptConnection(
  tx: Prisma.TransactionClient,
  { spaceId, userId, serverId }: T3BindingInput,
  revision: number | undefined,
) {
  if (revision == null) return;
  const server = await tx.mcpServer.findFirst({
    where: { id: serverId, spaceId, userId, enabled: true },
    select: { revision: true, t3PolicyFrom: true, t3PolicyThrough: true },
  });
  return server && matchesT3Connection(server, revision) ? server : undefined;
}

/** A negative result requires a read of the original session. A transient failure stays pending. */
export type T3SendVerifier = (
  binding: T3ControlBinding,
  runId: string,
  revision: number,
) => Promise<boolean | "unverifiable" | undefined>;

type T3Registration = { id: string; status: "registered" | "pending" };

/** A stop stays in force while an accepted send waits for an authorized read. */
export async function reconcileT3Send(
  deps: Pick<T3WatchDeps, "prisma" | "jobs"> & Partial<Pick<T3WatchDeps, "events">>,
  binding: T3ControlBinding & {
    pendingSend: unknown;
    errorCount: number;
    stoppedAt: Date | null;
    updatedAt: Date;
    controlSequence: number;
  },
  verify: T3SendVerifier,
): Promise<T3Registration | undefined> {
  if (!binding.pendingSend || !binding.stoppedAt || binding.workPoolRunId) return;
  const pending = pendingSendSchema.safeParse(binding.pendingSend);
  if (!pending.success) return;
  const { id, stoppedAt, updatedAt, controlSequence } = binding;
  const { runId, serverRevision, messageId, ownerMessageIds, requestRunId } = pending.data;
  // No database lock is held over the provider call. A later control always wins.
  const outcome = await verify(binding, runId, serverRevision).catch((error: unknown) =>
    error instanceof ActionRuleDispatchError ? ("denied" as const) : undefined,
  );
  // Allow one reconciliation interval for a grant to be restored. Transport
  // failures and queued turns never count as policy denials.
  const denied = outcome === "denied";
  const confirmed = typeof outcome === "boolean" ? outcome : undefined;
  const now = Date.now();
  const deadline = pending.data.verifyUntil ?? stoppedAt.getTime() + SEND_VERIFICATION_MS;
  // A definitive read still wins at the deadline. A timeout never cancels remote work.
  const stopTracking =
    outcome === "unverifiable" ||
    (confirmed === undefined && ((denied && binding.errorCount > 0) || now >= deadline));
  const ended = confirmed === false || stopTracking;
  const nextCheckAt = ended
    ? null
    : new Date(confirmed ? now + T3_POLL_MS : Math.min(now + T3_PUSH_RECONCILE_MS, deadline));
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Serialize a discarded receipt with the peer's decision to defer its response.
    if (requestRunId || stopTracking) await lockSpaceLifecycle(tx, binding.spaceId);
    const updated = await tx.t3ThreadBinding.updateMany({
      where: {
        id,
        stoppedAt,
        updatedAt,
        controlSequence,
        watching: false,
        workPoolRunId: null,
        pendingSend: { equals: pending.data },
      },
      data: {
        nextCheckAt,
        errorCount: denied ? binding.errorCount + 1 : 0,
        ...(stopTracking && { status: "unverified" }),
        ...((confirmed !== undefined || stopTracking) && { pendingSend: Prisma.DbNull }),
        ...(confirmed && {
          watching: true,
          stoppedAt: null,
          runId,
          status: "running",
          terminalRunId: null,
          pendingKey: null,
          pendingRequestId: null,
          ...NO_DELIVERY,
          ...(requestRunId && { requestRunId }),
          ...(messageId && { messageId, messagePosition: null }),
          ...(ownerMessageIds.length && { ownerMessageIds: { push: ownerMessageIds } }),
        }),
      },
    });
    if (!updated.count) return;
    if (!ended) return [];
    // A different current run rules out adoption, but says nothing about the
    // accepted run's outcome. A timeout or loss of access has the same limit.
    if (requestRunId) await retainPeerOutcome(tx, binding, requestRunId);
    if (!stopTracking || !(await lockReachableBinding(tx, binding))) return [];
    const notice = await postStallNoticeInTransaction(
      tx,
      binding,
      denied
        ? "T3 accepted the message, but read access is blocked. Tracking stopped. Check the session before sending again."
        : "T3 accepted the message, but its outcome is unknown. Tracking stopped. Check the session before sending again.",
    );
    return [notice];
  });
  if (!committed) {
    // A peer can add its return address during the read. Leave the newer row
    // untouched and acknowledge only a receipt still owned by the worker.
    const current = await deps.prisma.t3ThreadBinding.findFirst({
      where: {
        id,
        stoppedAt,
        controlSequence,
        watching: false,
        workPoolRunId: null,
        nextCheckAt: { not: null },
      },
      select: { pendingSend: true },
    });
    const saved = pendingSendSchema.safeParse(current?.pendingSend).data;
    if (
      saved &&
      saved.runId === runId &&
      saved.messageId === messageId &&
      saved.serverRevision === serverRevision &&
      (!requestRunId || saved.requestRunId === requestRunId)
    )
      return { id, status: "pending" };
    return;
  }
  if (deps.events) await notifyCollaborationNotices(deps.events, committed);
  await scheduleWatch(deps, id, nextCheckAt);
  if (ended) return;
  return { id, status: confirmed ? "registered" : "pending" };
}

/**
 * Bind the T3 thread a successful launch or send names to the Bot and chat that made the call.
 * A send re-arms a binding that had settled.
 */
export async function recordT3ThreadBinding(
  deps: Pick<T3WatchDeps, "prisma" | "jobs"> &
    Partial<Pick<T3WatchDeps, "events">> & {
      verifySend?: T3SendVerifier;
      persistReceipt?: (
        tx: Prisma.TransactionClient,
        status: T3Registration["status"],
      ) => Promise<void>;
      serverRevision?: number;
    },
  input: T3BindingInput,
): Promise<T3Registration | undefined> {
  if (!T3_BINDING_TOOLS.has(input.toolName)) return undefined;
  if (isT3ToolError(input.result)) return undefined;
  const payload = t3ToolPayload(input.result);
  const receipt = receiptSchema.safeParse(payload);
  // A send names its thread in the call; a launch names it in the receipt.
  const argThread =
    input.toolName === "t3_thread_send" &&
    typeof input.args.threadId === "string" &&
    input.args.threadId.length > 0 &&
    input.args.threadId.length <= 512
      ? input.args.threadId
      : undefined;
  const parsed = receipt.success ? receipt.data : undefined;
  const t3ThreadId = parsed?.threadId ?? argThread;
  // A malformed optional field must not hide an explicit reply to a different thread.
  if (
    !t3ThreadId ||
    (argThread &&
      payload &&
      typeof payload === "object" &&
      "threadId" in payload &&
      payload.threadId != null &&
      payload.threadId !== argThread)
  )
    return undefined;
  const runId = parsed?.runId;
  const status = parsed?.status;
  const messageId = parsed?.messageId;
  const linkEnvironmentId = parsed?.link
    ? parseT3SessionLink(parsed.link)?.environmentId?.slice(0, 200)
    : undefined;
  const environmentId =
    typeof input.args.environmentId === "string" && input.args.environmentId
      ? input.args.environmentId.slice(0, 200)
      : (parsed?.environmentId?.slice(0, 200) ?? linkEnvironmentId ?? null);
  const title =
    input.toolName === "t3_thread_launch" && typeof input.args.title === "string"
      ? input.args.title.slice(0, 200)
      : undefined;
  const initialPollMs = isCloudT3ServerId(input.serverId) ? adaptiveCloudT3PollMs(0) : T3_POLL_MS;
  // A prepared thread is steerable, but cannot satisfy a delegated delivery without a run.
  const idle =
    input.toolName === "t3_thread_launch" &&
    ((runId === null && status == null) || (runId == null && status === "idle"));
  if (idle && !input.workPoolRunId && (input.workPoolWakeBindingId || input.requestRunId)) return;
  // A prepared session remains readable and steerable without scheduling worker activity.
  const nextCheckAt = idle ? null : new Date(Date.now() + initialPollMs);
  const key = { botId: input.botId, serverId: input.serverId, t3ThreadId };
  // The Bot's own send advances the message cursor even if a push has already queued a wake.
  const cursor =
    input.toolName === "t3_thread_launch"
      ? { messagePosition: -1, messageId: null }
      : messageId
        ? { messagePosition: null, messageId }
        : {};
  const state = {
    threadId: input.threadId,
    ...(input.workPoolRunId || input.toolName === "t3_thread_launch"
      ? { workPoolRunId: input.workPoolRunId ?? null }
      : {}),
    runId: runId ?? null,
    status: idle ? "idle" : (status ?? "running"),
    watching: !idle,
    // A send re-arms a thread the Bot had stopped.
    stoppedAt: null,
    terminalRunId: null,
    pendingKey: null,
    pendingRequestId: null,
    // The Bot acted on the thread, so whatever it was last woken for has reached it.
    ...NO_DELIVERY,
    ...cursor,
    errorCount: 0,
    nextCheckAt,
  };
  const ownerMessages = input.ownerMessageIds?.length
    ? { ownerMessageIds: { push: input.ownerMessageIds } }
    : {};
  const upsert = (
    store: Pick<Prisma.TransactionClient, "t3ThreadBinding">,
    {
      newAssignment,
      keepDelivery,
      requestRunId,
    }: { newAssignment: boolean; keepDelivery: boolean; requestRunId?: string },
  ) =>
    store.t3ThreadBinding.upsert({
      where: { botId_serverId_t3ThreadId: key },
      create: {
        spaceId: input.spaceId,
        userId: input.userId,
        botId: input.botId,
        serverId: input.serverId,
        t3ThreadId,
        environmentId,
        ...(title ? { title } : {}),
        ...(input.pullRequestKey ? { pullRequestKey: input.pullRequestKey } : {}),
        ...(input.holdingId ? { holdingId: input.holdingId } : {}),
        ...(requestRunId ? { requestRunId } : {}),
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.ownerMessageIds?.length ? { ownerMessageIds: input.ownerMessageIds } : {}),
        ...state,
      },
      update: {
        ...(environmentId ? { environmentId } : {}),
        ...(title ? { title } : {}),
        ...(input.pullRequestKey ? { pullRequestKey: input.pullRequestKey } : {}),
        ...(newAssignment
          ? {
              holdingId: input.holdingId ?? null,
              requestRunId: requestRunId ?? null,
              sourceRunId: input.sourceRunId ?? null,
              ownerMessageIds: input.ownerMessageIds ?? [],
            }
          : {
              ...(input.holdingId ? { holdingId: input.holdingId } : {}),
              ...(requestRunId ? { requestRunId } : {}),
              ...ownerMessages,
            }),
        ...(input.dispatch ? { appliedControlSequence: input.dispatch.controlSequence } : {}),
        pendingSend: Prisma.DbNull,
        interruptedRunId: null,
        ...(keepDelivery ? cursor : state),
      },
      select: { id: true, requestRunId: true, nextCheckAt: true },
    });
  const send = input.toolName === "t3_thread_send";
  const register = async (tx: Prisma.TransactionClient) => {
    // Owner sends and launches can also displace a deferred peer receipt.
    await lockSpaceLifecycle(tx, input.spaceId);
    const scope = {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      threadId: input.threadId,
    };
    // Dispatch can precede a recall. Only the still-open request may receive a
    // result, but keep tracking the accepted run in the executing Bot's own chat.
    const request = input.requestRunId
      ? await tx.run.findFirst({
          where: { ...scope, id: input.requestRunId, origin: "bot_peer", trigger: "bot_message" },
          select: { id: true, collaborationStatus: true, createdAt: true },
        })
      : null;
    if (input.requestRunId && !request) return;
    const requestRunId = request?.collaborationStatus === "waiting_peer" ? request.id : undefined;
    // Lock both bindings in a consistent order. A launch may register a new target.
    await tx.$queryRaw`
            SELECT id FROM t3_thread_bindings
            WHERE id = ${input.workPoolWakeBindingId ?? null}
               OR ("botId" = ${key.botId} AND "serverId" = ${key.serverId} AND "t3ThreadId" = ${key.t3ThreadId})
            ORDER BY id FOR UPDATE
          `;
    const previous = await tx.t3ThreadBinding.findUnique({
      where: { botId_serverId_t3ThreadId: key },
    });
    if (
      previous &&
      (previous.spaceId !== scope.spaceId ||
        previous.userId !== scope.userId ||
        previous.threadId !== scope.threadId ||
        (input.workPoolWakeBindingId && previous.workPoolRunId !== input.workPoolRunId))
    )
      return;
    const oldId = previous?.requestRunId;
    const pending = previous?.pendingSend
      ? pendingSendSchema.safeParse(previous.pendingSend).data
      : undefined;
    const connection =
      send && (request || (pending && pending.serverRevision !== deps.serverRevision))
        ? await receiptConnection(tx, input, deps.serverRevision)
        : undefined;
    const samePending =
      send &&
      !input.workPoolRunId &&
      pending &&
      pending.runId === runId &&
      (!environmentId || environmentId === previous?.environmentId) &&
      deps.serverRevision != null &&
      (pending.serverRevision === deps.serverRevision ||
        (connection && matchesT3Connection(connection, pending.serverRevision)))
        ? pending
        : undefined;
    const sameRun = runId && previous?.runId === runId && !previous.workPoolRunId;
    // Two requests can steer one run. Only the first registered recipient can
    // receive its report, even after read failures have stopped the watch.
    const recipient =
      pending && pending.runId === runId ? pending.requestRunId : sameRun ? oldId : undefined;
    const claimedByOther = request && recipient && recipient !== request.id;
    // A pending or registered successor owns its own timeline. Report an accepted
    // send separately without changing that timeline or borrowing its output.
    const reportDisplaced = async () => {
      const { dispatch } = input;
      if (
        !send ||
        !runId ||
        !previous ||
        (dispatch ? previous.id !== dispatch.id : !requestRunId) ||
        previous.workPoolRunId ||
        input.workPoolRunId ||
        input.workPoolWakeBindingId ||
        (environmentId && previous.environmentId !== environmentId) ||
        !(await lockReachableBinding(tx, scope))
      )
        return;
      // A first send can leave before the other request creates the binding.
      const key = dispatch?.controlSequence ?? `peer:${requestRunId}`;
      const clientNonce = `t3-unverified:${previous.id}:${key}`;
      const existing = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: scope.threadId, clientNonce } },
        select: { id: true },
      });
      if (existing) return;
      const linked =
        !claimedByOther &&
        request &&
        connection &&
        (await linkPeerReport(tx, scope, previous.id, runId, request, connection));
      if (requestRunId) await retainPeerOutcome(tx, scope, requestRunId);
      if (linked) {
        return { binding: { id: previous.id, nextCheckAt: null }, notices: [] };
      }
      if (request && !requestRunId) return;
      const notice = await postStallNoticeInTransaction(
        tx,
        scope,
        "T3 accepted an earlier message, but its outcome is unknown. Check the session before sending again.",
        clientNonce,
      );
      return { displaced: true, notices: [notice] };
    };
    if (claimedByOther) return reportDisplaced();
    // A completed report can outlive its wake pointer. Claim only that report
    // before handling a pending successor, without reopening the stopped watch.
    if (request && sameRun && previous.terminalRunId === runId) {
      if (!requestRunId || !input.dispatch) return;
      if (!previous.wakeRunId) return reportDisplaced();
    }
    const firstRequest = !oldId && sameRun ? requestRunId : undefined;
    // Check before either path can adopt a return address. A live watch can
    // already have a pending question or a terminal report of its own.
    if (firstRequest && previous) {
      if (!input.dispatch) return;
      if (!connection || (environmentId && previous.environmentId !== environmentId))
        return reportDisplaced();
      if (previous.wakeRunId) {
        const wake = await tx.run.findFirst({
          where: {
            ...scope,
            id: previous.wakeRunId,
            trigger: "cloud_agent",
            peerRequestRunId: null,
            receivedOutsideMessage: false,
            memberGrant: null,
          },
          select: { t3WakeServerRevision: true },
        });
        if (
          wake?.t3WakeServerRevision == null ||
          !matchesT3Connection(connection, wake.t3WakeServerRevision)
        )
          return reportDisplaced();
      }
    }
    // A control dispatched before the pending receipt was saved can still finish late.
    if (previous?.pendingSend && !samePending) {
      if (
        !pending ||
        !input.dispatch ||
        pending.runId === runId ||
        previous.runId === runId ||
        previous.interruptedRunId === runId
      )
        return;
      return reportDisplaced();
    }
    const linkEarlyWake = async () => {
      if (!firstRequest || !previous?.wakeRunId) return;
      await tx.run.updateMany({
        where: {
          ...scope,
          id: previous.wakeRunId,
          trigger: "cloud_agent",
          peerRequestRunId: null,
        },
        data: { peerRequestRunId: firstRequest },
      });
    };
    if (input.dispatch) {
      if (!previous || previous.id !== input.dispatch.id) return;
      if (superseded(previous, input.dispatch, runId)) {
        if (runId && previous.interruptedRunId === runId) return;
        if (previous.stoppedAt) {
          // A late response cannot by itself undo a stop or prove the run is watched.
          if (
            !send ||
            !runId ||
            !previous.environmentId ||
            (!deps.verifySend && !input.sourceRunId) ||
            deps.serverRevision == null ||
            previous.runId === runId ||
            previous.workPoolRunId ||
            input.workPoolRunId ||
            input.workPoolWakeBindingId ||
            (environmentId && previous.environmentId !== environmentId)
          )
            return;
          const defer = (stopped: NonNullable<typeof previous>, verify?: T3SendVerifier) => ({
            stopped,
            verify,
          });
          if (previous.pendingSend) {
            // Two sends can describe the same successor. Adopt only its missing
            // return address, leaving the owner's cursor and retry schedule intact.
            if (!samePending || !previous.nextCheckAt) return;
            if (!requestRunId || samePending.requestRunId) {
              if (
                samePending.messageId !== messageId ||
                (requestRunId && samePending.requestRunId !== requestRunId)
              )
                return;
              return defer(previous);
            }
            const pendingSend = { ...samePending, requestRunId };
            const saved = await tx.t3ThreadBinding.update({
              where: { id: previous.id },
              data: { pendingSend },
              select: { updatedAt: true },
            });
            // An owner verification already in flight will lose its conditional write.
            return defer({ ...previous, pendingSend, ...saved });
          }
          const pendingSend = {
            verifyUntil: Date.now() + SEND_VERIFICATION_MS,
            runId,
            ...(requestRunId && { requestRunId }),
            serverRevision: deps.serverRevision,
            ...(messageId ? { messageId } : {}),
            ownerMessageIds: input.ownerMessageIds ?? [],
          };
          // Save first so the worker can finish if the caller disconnects.
          const saved = await tx.t3ThreadBinding.update({
            where: { id: previous.id },
            data: {
              pendingSend,
              errorCount: 0,
              nextCheckAt: new Date(Date.now() + T3_PUSH_RECONCILE_MS),
            },
            select: { updatedAt: true, nextCheckAt: true, errorCount: true },
          });
          return defer(
            { ...previous, pendingSend, ...saved },
            previous.controlLeaseUntil ? undefined : deps.verifySend,
          );
        }
        // A later dispatch can still win after lease expiry. Its watch cannot
        // acknowledge a displaced run, even if no peer return address is owed.
        if (!runId) return;
        if (previous.runId !== runId) {
          const applied = previous.appliedControlSequence;
          const sequence = input.dispatch.controlSequence;
          if (!previous.runId || applied === sequence) return;
          // A read can advance the watch while a newer control is still undecided.
          // The waiting peer is owed a result even if that control is refused.
          if (applied < sequence && !requestRunId) return;
          return reportDisplaced();
        }
        if (input.workPoolRunId && previous.workPoolRunId !== input.workPoolRunId) return;
        if (requestRunId && requestRunId !== oldId) {
          // An owner can continue the peer's run before its receipt arrives.
          // Adopt only the return address, never the superseded state or cursor.
          if (!firstRequest) return;
          if (!previous.watching) return reportDisplaced();
          await tx.t3ThreadBinding.update({
            where: { id: previous.id },
            data: { requestRunId: firstRequest },
          });
          await linkEarlyWake();
        }
        return { binding: { id: previous.id, nextCheckAt: null }, notices: [] };
      }
    }
    const bind = async (newAssignment = false) => {
      // A push may have queued a wake before the send receipt arrived. Only a
      // different run or assignment can supersede that outstanding delivery.
      const keepDelivery = Boolean(
        send &&
          !newAssignment &&
          previous?.wakeKey &&
          (!requestRunId || oldId === requestRunId || firstRequest) &&
          (!runId || !previous.runId || previous.runId === runId),
      );
      const binding = await upsert(tx, {
        newAssignment,
        keepDelivery,
        requestRunId: requestRunId ?? samePending?.requestRunId,
      });
      if (keepDelivery) await linkEarlyWake();
      const notices = [];
      for (const id of new Set([oldId, pending?.requestRunId])) {
        if (id && id !== binding.requestRunId)
          notices.push(...(await settleDisplacedRequest(tx, scope, id)));
      }
      return { binding, notices };
    };
    if (!input.workPoolRunId) {
      if (input.workPoolWakeBindingId) return;
      return bind();
    }
    if (input.workPoolWakeBindingId) {
      const source = await tx.t3ThreadBinding.findFirst({
        where: {
          id: input.workPoolWakeBindingId,
          ...scope,
          workPoolRunId: input.workPoolRunId,
          watching: true,
          stoppedAt: null,
        },
        select: { id: true },
      });
      if (!source) return;
    }
    if (!(await lockReachableBinding(tx, scope))) return;
    const dispatch = await tx.run.findFirst({
      where: {
        ...scope,
        id: input.workPoolRunId,
        trigger: WORK_POOL_TRIGGER,
        origin: WORK_POOL_TRIGGER,
        workPoolSourceRunId: null,
        workPoolConclusionMessageId: null,
        status: { notIn: ["cancelled", "failed"] },
      },
      select: { id: true, workPoolDeliveryOutcome: true },
    });
    if (!dispatch) return;
    const unstarted = {
      id: dispatch.id,
      workPoolConclusionMessageId: null,
      workPoolBindings: { none: {} },
    };
    if (idle) {
      await tx.run.updateMany({
        where: { ...unstarted, workPoolDeliveryOutcome: null, workPoolDeliveryText: null },
        data: EMPTY_WORK_POOL_LAUNCH,
      });
      return;
    }
    // Withdraw only the placeholder in the same transaction as the first real binding.
    if (dispatch.workPoolDeliveryOutcome === EMPTY_WORK_POOL_LAUNCH.workPoolDeliveryOutcome) {
      await tx.run.updateMany({
        where: { ...unstarted, ...EMPTY_WORK_POOL_LAUNCH },
        data: { workPoolDeliveryOutcome: null, workPoolDeliveryText: null },
      });
    }
    const result = await bind(Boolean(previous && previous.workPoolRunId !== dispatch.id));
    const notice =
      previous?.workPoolRunId &&
      previous.workPoolRunId !== dispatch.id &&
      previous.watching &&
      (!previous.terminalRunId || previous.wakeKey)
        ? await concludeWorkPoolDelivery(
            tx,
            previous,
            (previous.terminalRunId && workPoolExecutorOutcome(previous.status)) || "cancelled",
          )
        : undefined;
    return {
      binding: result.binding,
      notices: notice ? [...result.notices, notice] : result.notices,
    };
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    const registration = await register(tx);
    if (registration && !("displaced" in registration))
      await deps.persistReceipt?.(tx, "stopped" in registration ? "pending" : "registered");
    return registration;
  });
  if (!committed) return;
  if ("stopped" in committed) {
    if (committed.verify) return reconcileT3Send(deps, committed.stopped, committed.verify);
    // Bot sends defer the authorized read to the worker, never replaying the tool.
    await scheduleWatch(deps, committed.stopped.id, committed.stopped.nextCheckAt);
    return { id: committed.stopped.id, status: "pending" };
  }
  if (deps.events) await notifyCollaborationNotices(deps.events, committed.notices);
  if ("displaced" in committed) return;
  await scheduleWatch(deps, committed.binding.id, committed.binding.nextCheckAt);
  return { id: committed.binding.id, status: "registered" };
}

/** The one-off T3 check a run was started by, when it was. Any doubt answers undefined. */
async function readT3CheckRoutine(
  prisma: Pick<PrismaClient, "routine">,
  run: { trigger: string; routineId?: string | null },
): Promise<{ name: string; t3ThreadId: string | null } | undefined> {
  if (run.trigger !== "routine" || !run.routineId) return undefined;
  try {
    const routine = await prisma.routine.findUnique({
      where: { id: run.routineId },
      select: { name: true, crons: true, t3ThreadId: true },
    });
    return routine !== null && isT3CheckRoutine(routine) ? routine : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a run was started by a one-off T3 check the Bot set for itself. Any doubt answers no,
 * which keeps the schedule tools hidden.
 */
export async function runIsT3Check(
  prisma: Pick<PrismaClient, "routine">,
  run: { trigger: string; routineId?: string | null },
): Promise<boolean> {
  return (await readT3CheckRoutine(prisma, run)) !== undefined;
}

type ContinuationRun = {
  id?: string;
  trigger: string;
  routineId?: string | null;
  clientNonce?: string | null;
  workPoolSourceRunId?: string | null;
  botId: string;
  spaceId: string;
  userId: string;
  threadId: string;
};

export type T3ContinuationContext = {
  /**
   * The one task a wake or check continues. A run that serves a person continues no task in
   * particular, even when only one is in flight, because the person may be asking about something
   * else.
   */
  bindingId?: string;
  t3ThreadId?: string;
  environmentId?: string;
  serverId?: string;
  holdingId?: string | null;
  ownerMessageIds?: string[];
  /** The tasks in flight, named for a run that serves a person. A wake or check has its own task. */
  tasks?: ContinuationTask[];
  moreT3Tasks?: boolean;
};

/** The tasks of this Bot that the chat is still watching, each named with its own thread id. */
async function loadActiveTasksContext(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  run: ContinuationRun,
): Promise<T3ContinuationContext | undefined> {
  const rows = await prisma.t3ThreadBinding.findMany({
    where: {
      botId: run.botId,
      spaceId: run.spaceId,
      userId: run.userId,
      threadId: run.threadId,
      watching: true,
      stoppedAt: null,
    },
    select: { id: true, title: true, t3ThreadId: true, status: true, pendingKey: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: CURRENT_WORK_LIST_LIMIT + 1,
  });
  if (!rows.length) return undefined;
  return {
    tasks: rows
      .slice(0, CURRENT_WORK_LIST_LIMIT)
      .reverse()
      .map((row) => ({
        title: row.title,
        t3ThreadId: row.t3ThreadId,
        status: row.pendingKey ? "needs input" : row.status,
      })),
    ...(rows.length > CURRENT_WORK_LIST_LIMIT ? { moreT3Tasks: true } : {}),
  };
}

/**
 * The delegated T3 work a run continues. A wake run names its binding in its nonce and a one-off
 * check names the T3 thread in its schedule; each continues that one task. A run that is part of
 * the conversation, such as one a person started, gets every task the chat is still watching for
 * this Bot, named so the Bot knows what is in flight. Any other run, or any doubt, answers
 * undefined.
 */
export async function loadT3ContinuationContext(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "routine">,
  run: ContinuationRun,
): Promise<T3ContinuationContext | undefined> {
  try {
    const scope = { botId: run.botId, spaceId: run.spaceId, userId: run.userId };
    const select = {
      id: true,
      t3ThreadId: true,
      environmentId: true,
      serverId: true,
      holdingId: true,
      ownerMessageIds: true,
    } as const;
    let binding: {
      id: string;
      t3ThreadId: string;
      environmentId: string | null;
      serverId: string;
      holdingId: string | null;
      ownerMessageIds: string[];
    } | null = null;
    const wakeBindingId =
      run.trigger === "cloud_agent" || run.trigger === WORK_POOL_TRIGGER
        ? t3WakeBindingId(run.clientNonce)
        : undefined;
    if (wakeBindingId) {
      const delivery = run.workPoolSourceRunId
        ? { workPoolRunId: run.workPoolSourceRunId }
        : run.id
          ? { wakeRunId: run.id }
          : undefined;
      if (!delivery) return undefined;
      binding = await prisma.t3ThreadBinding.findFirst({
        where: {
          id: wakeBindingId,
          ...scope,
          ...delivery,
        },
        select,
      });
    } else {
      const check = await readT3CheckRoutine(prisma, run);
      if (!check) {
        return isConversationalRun(run.trigger)
          ? await loadActiveTasksContext(prisma, run)
          : undefined;
      }
      const t3ThreadId = t3CheckRoutineThreadId(check);
      if (t3ThreadId) {
        // The same T3 thread id can be bound through more than one server; this chat's binding wins.
        const rows = await prisma.t3ThreadBinding.findMany({
          where: { ...scope, t3ThreadId },
          select: { ...select, threadId: true },
          orderBy: { updatedAt: "desc" },
          take: 5,
        });
        binding = rows.find((row) => row.threadId === run.threadId) ?? rows[0] ?? null;
      }
    }
    if (!binding) return undefined;
    return {
      bindingId: binding.id,
      t3ThreadId: binding.t3ThreadId,
      ...(binding.environmentId ? { environmentId: binding.environmentId } : {}),
      serverId: binding.serverId,
      holdingId: binding.holdingId,
      ownerMessageIds: binding.ownerMessageIds,
    };
  } catch {
    return undefined;
  }
}

export type T3StopInput = {
  dispatch?: T3ControlDispatch;
  spaceId: string;
  botId: string;
  serverId: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  workPoolWake?: boolean;
  workPoolRunId?: string;
};

// An idle thread or a run that already ended only reports its state. In
// either case the original watch still owes the Bot its final observation.
export function t3InterruptReceipt(result: unknown, args: Record<string, unknown>) {
  if (!result || typeof result !== "object" || isT3ToolError(result)) return;
  const parsed = receiptSchema.safeParse(t3ToolPayload(result));
  if (!parsed.success) return;
  const { status, runId, ok } = parsed.data;
  if (ok === false || (status == null && !parsed.data.threadId && !runId && ok !== true)) return;
  const threadId = parsed.data.threadId ?? args.threadId;
  if (typeof threadId !== "string" || !threadId || threadId.length > 512) return;
  if (args.threadId != null && args.threadId !== threadId) return;
  if (runId && args.runId != null && args.runId !== runId) return;
  // Legacy servers can omit status or acknowledge the interruption directly.
  if (status != null && status !== "interrupt_requested" && status !== "interrupted") {
    if (status === "no_active_run" || isT3TerminalStatus(status)) return { unchanged: status };
    return;
  }
  return { threadId, runId: runId ?? (typeof args.runId === "string" ? args.runId : undefined) };
}

/**
 * Mark a bound thread as stopped by the Bot when its own interrupt succeeded. The watch ends, so
 * the interrupted state it caused never wakes the Bot. A later send re-arms the binding.
 */
export async function recordT3ThreadStop(
  deps: Pick<T3WatchDeps, "prisma"> & Partial<Pick<T3WatchDeps, "events">>,
  input: T3StopInput,
): Promise<boolean> {
  if (input.toolName !== T3_STOP_TOOL) return false;
  const receipt = t3InterruptReceipt(input.result, input.args);
  if (!receipt?.threadId) return false;
  const { threadId: t3ThreadId, runId: stoppedRunId } = receipt;
  const result = await deps.prisma.$transaction(async (tx) => {
    await lockSpaceLifecycle(tx, input.spaceId);
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE "botId" = ${input.botId} AND "serverId" = ${input.serverId} AND "t3ThreadId" = ${t3ThreadId} FOR UPDATE`;
    const binding = await tx.t3ThreadBinding.findUnique({
      where: {
        botId_serverId_t3ThreadId: { botId: input.botId, serverId: input.serverId, t3ThreadId },
      },
    });
    if (
      !binding ||
      binding.spaceId !== input.spaceId ||
      (input.dispatch &&
        (input.dispatch.id !== binding.id || superseded(binding, input.dispatch, stoppedRunId))) ||
      (input.workPoolWake &&
        (!input.workPoolRunId || binding.workPoolRunId !== input.workPoolRunId))
    )
      return;
    const pending = binding.pendingSend
      ? pendingSendSchema.safeParse(binding.pendingSend).data
      : undefined;
    // A stop without a matching run cannot retire the pending send or its peer wait.
    if (binding.pendingSend && (!stoppedRunId || pending?.runId !== stoppedRunId)) return;
    if (stoppedRunId && binding.runId && binding.runId !== stoppedRunId) {
      if (!input.dispatch || binding.workPoolRunId) return;
      // The remote run can advance before its send receipt is registered locally.
      if (binding.watching) {
        // Keep the current watch until we see which run actually ended.
        await tx.t3ThreadBinding.update({
          where: { id: binding.id },
          data: {
            interruptedRunId: stoppedRunId,
            appliedControlSequence: input.dispatch.controlSequence,
          },
        });
        return;
      }
      // With no watch to protect, a matching pending receipt or an unapplied
      // control can account for the successor. Its late receipt must not re-arm it.
      if (
        !binding.pendingSend &&
        binding.appliedControlSequence + 1 === input.dispatch.controlSequence
      )
        return;
    }
    const reachable =
      binding.workPoolRunId &&
      binding.watching &&
      (!binding.terminalRunId || binding.wakeKey) &&
      (await lockReachableBinding(tx, binding));
    await tx.t3ThreadBinding.update({
      where: { id: binding.id },
      data: {
        ...(input.dispatch ? { appliedControlSequence: input.dispatch.controlSequence } : {}),
        ...(stoppedRunId ? { runId: stoppedRunId } : {}),
        pendingSend: Prisma.DbNull,
        interruptedRunId: null,
        watching: false,
        nextCheckAt: null,
        stoppedAt: new Date(),
        ...NO_DELIVERY,
      },
    });
    return {
      notices: await settleDisplacedRequest(
        tx,
        binding,
        pending?.requestRunId ?? binding.requestRunId,
      ),
      notice: reachable ? await concludeWorkPoolDelivery(tx, binding, "cancelled") : undefined,
    };
  });
  if (result && deps.events) await notifyCollaborationNotices(deps.events, result.notices);
  if (result?.notice) {
    await deps.events?.notify(result.notice.threadId, result.notice.seq).catch(() => {
      getLogger().warn("Work pool stop notice deferred to catch-up");
    });
  }
  return Boolean(result);
}

export type T3ApplyResult = {
  bindingId: string;
  woke: boolean;
  watching: boolean;
  /** When to look at the thread again. */
  nextCheckAt: Date | null;
};

/** Work pool runs follow the T3 run named by their own dispatch receipt. */
export function observesDifferentWorkPoolRun(
  binding: { workPoolRunId: string | null; runId: string | null },
  observation: T3Observation,
): boolean {
  const observedRunId = observation.activeRunId ?? observation.latestRunId;
  return (
    binding.workPoolRunId !== null && (observedRunId === null || observedRunId !== binding.runId)
  );
}

/** An idle read during dispatch says nothing about whether T3 will accept the send. */
export function emptyT3Watch(
  binding: {
    status: string;
    runId: string | null;
    pendingKey: string | null;
    wakeKey: string | null;
    controlSequence: number;
    appliedControlSequence: number;
  },
  observation: T3Observation,
) {
  if (
    !T3_FIRST_SEND_STATE.status.in.includes(binding.status) ||
    binding.runId ||
    binding.pendingKey ||
    binding.wakeKey ||
    observation.status !== "idle" ||
    observation.activeRunId ||
    observation.latestRunId ||
    observation.pending?.blocking
  )
    return;
  return binding.controlSequence > binding.appliedControlSequence ? "unconfirmed" : "idle";
}

/**
 * Apply one observation to a binding: decide, advance its state and, when the observation is a
 * wake, queue the Bot's run. The wake run is keyed by the event, so a push repeat, a poll and a
 * retry can never wake the Bot twice for the same event.
 */
export async function applyT3Observation(
  deps: T3WatchDeps,
  bindingId: string,
  observation: T3Observation,
  options: { pushHealthy?: boolean; observedBindingAt?: Date; serverRevision?: number } = {},
): Promise<T3ApplyResult | undefined> {
  const committed = await deps.prisma.$transaction(async (tx) => {
    const endedByStop =
      !observation.activeRunId && ["interrupted", "cancelled"].includes(observation.status);
    if (endedByStop) {
      // A named stop may end the peer's last wait. Lock in the same order as a direct stop.
      const target = await tx.t3ThreadBinding.findUnique({
        where: { id: bindingId },
        select: { spaceId: true },
      });
      if (!target) return;
      await lockSpaceLifecycle(tx, target.spaceId);
    }
    // The row lock orders pushes and polls.
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE id = ${bindingId} FOR UPDATE`;
    const binding = await tx.t3ThreadBinding.findUnique({ where: { id: bindingId } });
    // A thread the Bot stopped itself is not watched; its interrupted state is not news to it.
    if (!binding?.watching || binding.stoppedAt) return undefined;
    if (
      (options.observedBindingAt &&
        binding.updatedAt.getTime() !== options.observedBindingAt.getTime()) ||
      observesDifferentWorkPoolRun(binding, observation)
    )
      return undefined;
    if (
      endedByStop &&
      binding.interruptedRunId &&
      observation.latestRunId === binding.interruptedRunId
    ) {
      await tx.t3ThreadBinding.update({
        where: { id: bindingId },
        data: {
          runId: binding.interruptedRunId,
          interruptedRunId: null,
          status: observation.status,
          watching: false,
          nextCheckAt: null,
          stoppedAt: new Date(),
          ...NO_DELIVERY,
        },
      });
      return { notices: await settleDisplacedRequest(tx, binding, binding.requestRunId) };
    }
    const stillEmpty = emptyT3Watch(binding, observation);
    // Empty pushes cannot confirm a failed send or postpone its recovery read.
    if (stillEmpty === "unconfirmed" || (stillEmpty && observation.source === "push"))
      return undefined;
    const decision = decideT3Wake(binding, observation);
    // An idle shell update carries no outcome. Keep the known terminal status for this run.
    const keepTerminalStatus =
      binding.workPoolRunId &&
      binding.terminalRunId &&
      binding.terminalRunId === decision.patch.terminalRunId &&
      isT3TerminalStatus(binding.status) &&
      !isT3TerminalStatus(decision.patch.status);

    // Same lock order as clearing a chat: thread first, then the rows a wake writes.
    const reachable = await lockReachableBinding(tx, binding);
    // A wake that has not reached the Bot stays open only while its event is still the news.
    let delivery: {
      wakeKey: string | null;
      wakeRunId: string | null;
      wakeAttempts: number;
    } =
      reachable && binding.wakeKey && t3WakeEventIsCurrent(binding.wakeKey, decision.patch)
        ? {
            wakeKey: binding.wakeKey,
            wakeRunId: binding.wakeRunId,
            wakeAttempts: binding.wakeAttempts,
          }
        : NO_DELIVERY;

    // Executor messages ride with a terminal or blocked wake.
    const messages = decideT3Messages(binding, observation, { wake: decision.wake });
    const wake = decision.wake;

    let wakeRunId: string | undefined;
    if (reachable && wake) {
      // The nonce is built from the event, so a push repeat, a poll and a retry share it.
      const clientNonce = t3WakeNonce(binding.id, wake.key);
      wakeRunId = await createT3WakeRun(
        tx,
        binding,
        clientNonce,
        buildT3WakePrompt(binding, wake, observation, messages.deliver),
        options.serverRevision,
      );
      // A new event replaces one still undelivered: the Bot reads the thread as it is now.
      if (wakeRunId) delivery = { wakeKey: wake.key, wakeRunId, wakeAttempts: 1 };
    }
    // The thread's own watch may end, but not while a wake is still on its way to the Bot.
    const watching =
      reachable && !stillEmpty && (decision.patch.watching || delivery.wakeKey !== null);
    // A healthy push stream delivers changes; reads then only reconcile what it missed.
    let interval =
      options.pushHealthy && decision.checkInMs === T3_POLL_MS
        ? T3_PUSH_RECONCILE_MS
        : decision.checkInMs === T3_POLL_MS && isCloudT3ServerId(binding.serverId)
          ? adaptiveCloudT3PollMs(
              Date.now() - (observation.runStartedAt ?? binding.createdAt).getTime(),
            )
          : decision.checkInMs;
    if (delivery.wakeKey !== null) {
      interval = Math.min(interval ?? T3_WAKE_SETTLE_MS, T3_WAKE_SETTLE_MS);
    }
    const nextCheckAt = watching && interval !== null ? new Date(Date.now() + interval) : null;
    await tx.t3ThreadBinding.update({
      where: { id: binding.id },
      data: {
        runId: decision.patch.runId,
        ...((!watching ||
          (binding.interruptedRunId &&
            decision.patch.runId &&
            decision.patch.runId !== binding.runId &&
            decision.patch.runId !== binding.interruptedRunId)) && { interruptedRunId: null }),
        status: keepTerminalStatus ? binding.status : decision.patch.status,
        ...(decision.patch.title ? { title: decision.patch.title.slice(0, 200) } : {}),
        terminalRunId: decision.patch.terminalRunId,
        pendingKey: decision.patch.pendingKey,
        pendingRequestId: decision.patch.pendingRequestId,
        pendingSequence: decision.patch.pendingSequence,
        watching,
        nextCheckAt,
        errorCount: 0,
        ...delivery,
        ...messages.patch,
      },
    });
    return { binding, decision, wakeRunId, watching, nextCheckAt };
  });
  if (!committed) return undefined;
  if (committed.notices) {
    await notifyCollaborationNotices(deps.events, committed.notices);
    return;
  }
  const { binding, wakeRunId, watching, nextCheckAt } = committed;
  if (wakeRunId) {
    // The existing run reconciler recovers a queued wake after an enqueue failure.
    await deps.jobs.enqueue(runContinueJob(wakeRunId)).catch(() => {
      getLogger().warn("T3 wake deferred to reconciliation");
    });
  }
  await scheduleWatch(deps, binding.id, nextCheckAt);
  return { bindingId: binding.id, woke: Boolean(wakeRunId), watching, nextCheckAt };
}

/** Apply a push update to every watching binding of the thread, whoever owns it. */
export async function applyT3PushObservation(
  deps: T3WatchDeps,
  serverIds: readonly string[],
  t3ThreadId: string,
  observation: T3Observation,
  options: { pushHealthy?: boolean } = {},
): Promise<number> {
  const bindings = await runAsSystem("find the Bots watching a T3 thread", () =>
    deps.prisma.t3ThreadBinding.findMany({
      where: { serverId: { in: [...serverIds] }, t3ThreadId, watching: true },
      select: { id: true, spaceId: true, userId: true },
    }),
  );
  let woken = 0;
  for (const binding of bindings) {
    const result = await runAsTenant(binding, () =>
      applyT3Observation(deps, binding.id, observation, options),
    );
    if (result?.woke) woken += 1;
  }
  return woken;
}

/**
 * Return every `serverId` that already has any binding row (regardless of `watching` or
 * `stoppedAt`) for `t3ThreadId`. Used to keep Bot-managed threads strictly out of the
 * external/human signal-pool channel.
 */
export async function findBoundT3ServerIds(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  serverIds: readonly string[],
  t3ThreadId: string,
): Promise<Set<string>> {
  if (serverIds.length === 0 || !t3ThreadId) return new Set();
  const rows = await runAsSystem("check existing T3 bindings for mutual exclusion", () =>
    prisma.t3ThreadBinding.findMany({
      where: { serverId: { in: [...serverIds] }, t3ThreadId },
      select: { serverId: true },
    }),
  );
  return new Set(rows.map((row) => row.serverId));
}

export type { T3WakeEvent };
