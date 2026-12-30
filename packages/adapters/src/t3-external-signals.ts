import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { redactSecretText } from "@rakazo/logging/redaction";
import { z } from "zod";
import type { CloudContext } from "./cloud-t3-mcp.js";
import {
  cloudAccess,
  cloudComputer,
  cloudEndpoint,
  cloudIdentity,
  cloudModeSetting,
  eligibleCloudComputer,
} from "./cloud-t3-mcp.js";
import { enqueueBotSignal } from "./signal-pool.js";
import { parseT3EventsOrigin } from "./t3-environment.js";
import { findBoundT3ServerIds, t3ToolPayload } from "./t3-thread-binding.js";
import type { T3Observation } from "./t3-thread-wake.js";
import { isT3TerminalStatus } from "./t3-thread-wake.js";

export const T3_EXTERNAL_SIGNAL_DEBOUNCE_MS = 60_000;
export const T3_EXTERNAL_LOOKBACK_MS = 15 * 60_000;
export const T3_EXTERNAL_DIGEST_MAX_CHARS = 250;
export const T3_EXTERNAL_TITLE_MAX_CHARS = 80;
export const T3_EXTERNAL_SCAN_LIMIT = 20;
const T3_EXTERNAL_SCAN_TIMEOUT_MS = 5_000;
const T3_EXTERNAL_SCAN_PAGE_SIZE = 50;
const T3_EXTERNAL_SCAN_MAX_PAGES = 100;

const WAITING_EXTERNAL_STATUSES = new Set(["waiting_input", "waiting", "blocked"]);

const externalThreadRowSchema = z
  .object({
    threadId: z.string().min(1).max(200).optional(),
    id: z.string().min(1).max(200).optional(),
    environmentId: z.string().min(1).max(200).nullish(),
    title: z.string().max(400).nullish(),
    status: z.string().min(1).max(64).nullish(),
    latestRunId: z.string().min(1).max(512).nullish(),
    activeRunId: z.string().min(1).max(512).nullish(),
    pendingRequestCount: z.number().optional(),
    pendingRuntimeRequest: z
      .object({
        id: z.string().min(1).max(200).optional(),
        kind: z.string().max(64).optional(),
        blocking: z.boolean().optional(),
      })
      .nullish(),
    latestVisibleMessage: z
      .object({
        role: z.string().max(32).optional(),
        text: z.string().max(2_000).optional(),
      })
      .nullish(),
    latestCommitTitle: z.string().max(300).nullish(),
    updatedAt: z.string().max(128).nullish(),
    deletedAt: z.unknown().optional(),
  })
  .passthrough();

const externalThreadListSchema = z
  .object({
    threads: z.array(externalThreadRowSchema),
  })
  .passthrough();

function sanitizeExternalField(raw: string | null | undefined, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = redactSecretText(raw)
    .replace(/[\r\n\p{Bidi_Control}\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function parseExternalTimestamp(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function isT3ReportableExternalStatus(
  observation: Pick<T3Observation, "status" | "activeRunId" | "pending">,
): boolean {
  const status = observation.status.trim().toLowerCase();
  if (observation.pending?.blocking) return true;
  if (WAITING_EXTERNAL_STATUSES.has(status)) return true;
  return isT3TerminalStatus(status) && observation.activeRunId === null;
}

export function buildExternalT3SignalDedupeKey(
  serverId: string,
  threadId: string,
  observation: Pick<T3Observation, "status" | "latestRunId" | "pending">,
): string {
  const status = sanitizeExternalField(observation.status, 32).toLowerCase() || "unknown";
  if (isT3TerminalStatus(status)) {
    return `t3:external:${serverId}:${threadId}:${observation.latestRunId ?? status}`;
  }
  const suffix = observation.pending?.id ? `pending:${observation.pending.id}` : status;
  return `t3:external:${serverId}:${threadId}:${observation.latestRunId ?? "none"}:${suffix}`;
}

/** Build a compact, redacted pre-digest (<= 250 chars) so Chief can summarize without reading every thread. */
export function buildExternalT3SignalSummary(input: {
  threadId: string;
  title?: string | null;
  status: string;
  latestMessageText?: string | null;
  latestCommitTitle?: string | null;
  pendingKind?: string | null;
}): string {
  const status = sanitizeExternalField(input.status, 32).toLowerCase() || "unknown";
  const title =
    sanitizeExternalField(input.title, T3_EXTERNAL_TITLE_MAX_CHARS) ||
    sanitizeExternalField(input.threadId, T3_EXTERNAL_TITLE_MAX_CHARS) ||
    "Untitled";
  const head = `[external] ${title} (${status})`;
  const useTail = !input.pendingKind?.trim() && !input.latestCommitTitle?.trim();
  const detailSource =
    input.pendingKind?.trim() ||
    input.latestCommitTitle?.trim() ||
    input.latestMessageText?.trim() ||
    "";
  if (!detailSource) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  const remaining = T3_EXTERNAL_DIGEST_MAX_CHARS - head.length - 2;
  if (remaining <= 8) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  const cleanedFull = sanitizeExternalField(detailSource, 2_000);
  if (!cleanedFull) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  const detail =
    cleanedFull.length <= remaining
      ? cleanedFull
      : useTail
        ? `…${cleanedFull.slice(Math.max(0, cleanedFull.length - (remaining - 1)))}`
        : `${cleanedFull.slice(0, Math.max(0, remaining - 1))}…`;
  const combined = `${head}: ${detail}`;
  return combined.length <= T3_EXTERNAL_DIGEST_MAX_CHARS
    ? combined
    : `${combined.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS - 1)}…`;
}

type ServerScope = {
  id: string;
  spaceId: string;
  userId: string;
  botScope: string;
  assignments?: Array<{ botId: string }>;
};

/**
 * Resolve the single controller Bot for an external T3 server within the exact `(spaceId, userId)`
 * scope: prefers an active non-team Bot named "Chief", then pinned, then oldest owned Bot.
 * Respects `botScope === "selected"` assignments strictly.
 */
export async function resolveT3ExternalTargetBot(
  prisma: Pick<PrismaClient, "bot">,
  server: ServerScope,
): Promise<{ id: string; spaceId: string; userId: string } | undefined> {
  const allowedBotIds =
    server.botScope === "selected" ? (server.assignments?.map((item) => item.botId) ?? []) : null;
  if (allowedBotIds && allowedBotIds.length === 0) return undefined;

  const bots = await runAsSystem("resolve controller Bot for external T3 signal", () =>
    prisma.bot.findMany({
      where: {
        spaceId: server.spaceId,
        userId: server.userId,
        archivedAt: null,
        deletionPending: false,
        ...(allowedBotIds ? { id: { in: allowedBotIds } } : {}),
      },
      orderBy: [{ pinned: "desc" }, { createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        spaceId: true,
        userId: true,
        name: true,
        pinned: true,
        createdAt: true,
        teamAccessKey: true,
        sharedChat: true,
      },
      take: 50,
    }),
  );

  const personalBots = bots.filter(
    (bot) =>
      bot.spaceId === server.spaceId &&
      bot.userId === server.userId &&
      !(bot.teamAccessKey && bot.sharedChat),
  );
  if (personalBots.length === 0) return undefined;
  const chief = personalBots.find((bot) => bot.name.trim().toLowerCase() === "chief");
  const pinned = personalBots.find((bot) => bot.pinned);
  const chosen = chief ?? pinned ?? personalBots[0]!;
  return { id: chosen.id, spaceId: chosen.spaceId, userId: chosen.userId };
}

export async function enqueueExternalT3Signal(
  deps: {
    prisma: Pick<PrismaClient, "bot" | "botSignal">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  input: {
    targetBot: { id: string; spaceId: string; userId: string };
    serverId: string;
    threadId: string;
    observation: T3Observation;
    environmentId?: string | null;
    latestCommitTitle?: string | null;
    debounceMs?: number;
    now?: Date;
  },
): Promise<{ enqueued: boolean; deduplicated: boolean }> {
  const safeStatus = sanitizeExternalField(input.observation.status, 32).toLowerCase() || "unknown";
  const safeTitle =
    sanitizeExternalField(input.observation.title, T3_EXTERNAL_TITLE_MAX_CHARS) || "Untitled";
  const summary = buildExternalT3SignalSummary({
    threadId: input.threadId,
    title: input.observation.title,
    status: safeStatus,
    latestMessageText:
      input.observation.latestMessage?.role !== "user"
        ? input.observation.latestMessage?.text
        : undefined,
    latestCommitTitle: input.latestCommitTitle,
    pendingKind: input.observation.pending?.blocking ? input.observation.pending.kind : undefined,
  });
  const result = await enqueueBotSignal(deps, {
    spaceId: input.targetBot.spaceId,
    userId: input.targetBot.userId,
    botId: input.targetBot.id,
    source: "t3",
    trusted: false,
    dedupeKey: buildExternalT3SignalDedupeKey(input.serverId, input.threadId, input.observation),
    title: `T3 external session ${safeStatus}: ${safeTitle}`,
    summary,
    metadata: {
      origin: "external",
      serverId: input.serverId,
      t3ThreadId: input.threadId,
      title: safeTitle,
      status: safeStatus,
      latestRunId: input.observation.latestRunId ?? null,
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    },
    debounceMs: input.debounceMs ?? T3_EXTERNAL_SIGNAL_DEBOUNCE_MS,
    now: input.now,
  });
  return { enqueued: result.enqueued, deduplicated: result.deduplicated };
}

export async function handleExternalT3PushObservation(
  deps: {
    prisma: Pick<PrismaClient, "bot" | "botSignal" | "mcpServer" | "t3ThreadBinding">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  target: { serverIds: readonly string[] },
  threadId: string,
  observation: T3Observation,
  options: {
    trustedOrigin?: string;
    isSnapshot: boolean;
    updatedAt: Date | null;
    latestCommitTitle?: string | null;
    environmentId?: string | null;
    processReadyCutoff: Date;
    lookbackMs?: number;
    debounceMs?: number;
    now?: Date;
  },
): Promise<{ enqueued: number; skippedBound: number }> {
  if (!isT3ReportableExternalStatus(observation)) {
    return { enqueued: 0, skippedBound: 0 };
  }
  const trustedOrigin = parseT3EventsOrigin(options.trustedOrigin);
  if (!trustedOrigin || target.serverIds.length === 0) {
    return { enqueued: 0, skippedBound: 0 };
  }
  const now = options.now ?? new Date();
  const windowStartMs = Math.max(
    now.getTime() - (options.lookbackMs ?? T3_EXTERNAL_LOOKBACK_MS),
    options.processReadyCutoff.getTime(),
  );
  if (options.isSnapshot) {
    if (!options.updatedAt || options.updatedAt.getTime() < windowStartMs) {
      return { enqueued: 0, skippedBound: 0 };
    }
  } else if (options.updatedAt && options.updatedAt.getTime() < windowStartMs) {
    return { enqueued: 0, skippedBound: 0 };
  }

  // Hard mutual exclusion: if ANY server on this trusted origin has ANY binding row
  // for this threadId, the thread is Bot-managed and must never enter the external channel.
  const boundServerIds = await findBoundT3ServerIds(deps.prisma, target.serverIds, threadId);
  if (boundServerIds.size > 0) {
    return { enqueued: 0, skippedBound: boundServerIds.size };
  }

  const servers = await runAsSystem("load enabled T3 MCP servers for external signals", () =>
    deps.prisma.mcpServer.findMany({
      where: {
        id: { in: [...target.serverIds] },
        enabled: true,
        transport: { not: "stdio" },
        endpoint: { not: null },
      },
      orderBy: [{ id: "asc" }],
      select: {
        id: true,
        spaceId: true,
        userId: true,
        endpoint: true,
        botScope: true,
        assignments: { select: { botId: true } },
      },
    }),
  );

  const trustedServers = servers.filter((server) => {
    const origin = URL.parse(server.endpoint ?? "")?.origin;
    return Boolean(origin && origin === trustedOrigin);
  });
  if (trustedServers.length === 0) {
    return { enqueued: 0, skippedBound: 0 };
  }

  // Fail closed if multiple distinct (spaceId, userId) tenants share the same trusted origin:
  // an origin-wide push event does not establish which tenant owns an unbound thread.
  const tenantKeys = new Set(trustedServers.map((server) => `${server.spaceId}:${server.userId}`));
  if (tenantKeys.size > 1) {
    getLogger().warn("Skipping unbound T3 external push on multi-tenant shared origin", {
      tenantCount: tenantKeys.size,
    });
    return { enqueued: 0, skippedBound: 0 };
  }

  // Single unambiguous owner on this trusted origin; route once even if duplicate registrations exist.
  const primaryServer = trustedServers[0]!;
  const targetBot = await resolveT3ExternalTargetBot(deps.prisma, primaryServer);
  if (!targetBot) {
    return { enqueued: 0, skippedBound: 0 };
  }
  if (targetBot.spaceId !== primaryServer.spaceId || targetBot.userId !== primaryServer.userId) {
    return { enqueued: 0, skippedBound: 0 };
  }
  const outcome = await enqueueExternalT3Signal(deps, {
    targetBot,
    serverId: primaryServer.id,
    threadId,
    observation,
    environmentId: options.environmentId,
    latestCommitTitle: options.latestCommitTitle,
    debounceMs: options.debounceMs,
    now,
  });
  return { enqueued: outcome.enqueued ? 1 : 0, skippedBound: 0 };
}

async function listCloudThreadsOnce(
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  },
  server: { id: string; slug: string; revision: number },
  context: CloudContext,
  timeoutMs: number,
): Promise<unknown> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
  const scopedContext: CloudContext = { ...context, signal };
  const route: ConnectorRoute = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: server.revision,
    toolName: "t3_thread_list",
  };
  let output: unknown;
  for await (const event of connector.execute(
    {
      tool: `mcp__${server.slug}__t3_thread_list`,
      args: { limit: T3_EXTERNAL_SCAN_LIMIT },
      route,
      executionId: `t3-external-scan:${randomUUID()}`,
    },
    scopedContext,
  )) {
    if (event.type === "result") output = event.data;
  }
  return t3ToolPayload(output);
}

/**
 * Lightweight scanner for already-running Cloud T3 computers. Never wakes suspended or stopped
 * computers, excludes every thread present in `t3_thread_bindings`, and relies on persistent
 * `bot_signals.dedupeKey` + time-window cutoff for restart idempotency (no volatile memory Map).
 */
export async function scanCloudT3ExternalSessions(deps: {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  };
  sandbox: SandboxProvider;
  mode?: string;
  processReadyCutoff: Date;
  lookbackMs?: number;
  debounceMs?: number;
  pageSize?: number;
  maxPages?: number;
  now?: Date;
  signal?: AbortSignal;
}): Promise<{ scannedComputers: number; enqueued: number; deduplicated: number }> {
  if (!cloudModeSetting(deps.mode)) {
    return { scannedComputers: 0, enqueued: 0, deduplicated: 0 };
  }
  const now = deps.now ?? new Date();
  const windowStartMs = Math.max(
    now.getTime() - (deps.lookbackMs ?? T3_EXTERNAL_LOOKBACK_MS),
    deps.processReadyCutoff.getTime(),
  );
  const baseSignal = deps.signal ?? new AbortController().signal;
  const pageSize = Math.max(1, deps.pageSize ?? T3_EXTERNAL_SCAN_PAGE_SIZE);
  const maxPages = Math.max(1, deps.maxPages ?? T3_EXTERNAL_SCAN_MAX_PAGES);

  let scannedComputers = 0;
  let enqueued = 0;
  let deduplicated = 0;
  let cursorBotId: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    if (baseSignal.aborted) break;
    const bots = await runAsSystem("find running dedicated Cloud T3 computers", () =>
      deps.prisma.bot.findMany({
        where: {
          archivedAt: null,
          deletionPending: false,
          computerSwitching: false,
          NOT: [{ AND: [{ teamAccessKey: { not: null } }, { sharedChat: true }] }],
          ...(cursorBotId ? { id: { gt: cursorBotId } } : {}),
          computer: {
            scope: "dedicated",
            kind: "docker",
            state: "running",
            controlHolder: { not: "user" },
            stopRequestedAt: null,
            providerRef: { not: null },
          },
        },
        orderBy: [{ id: "asc" }],
        select: {
          id: true,
          spaceId: true,
          userId: true,
          teamAccessKey: true,
          sharedChat: true,
          computer: {
            select: {
              id: true,
              kind: true,
              scope: true,
              homeKey: true,
              userId: true,
              spaceId: true,
              controlHolder: true,
              stopRequestedAt: true,
              state: true,
              providerRef: true,
            },
          },
        },
        take: pageSize,
      }),
    );

    if (bots.length === 0) break;

    for (const bot of bots) {
      if (baseSignal.aborted) break;
      if (bot.teamAccessKey && bot.sharedChat) continue;
      const computer = bot.computer;
      if (!computer?.providerRef) continue;
      const serverId = cloudIdentity(bot.id, computer.id).id;
      const adapterCtx: CloudContext = {
        operationId: `t3-external-scan:${bot.id}:${now.getTime()}`,
        traceId: `t3-external-scan:${bot.id}:${now.getTime()}`,
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId: bot.id,
        signal: baseSignal,
        [cloudComputer]: computer.id,
        [cloudAccess]: "owner",
      };
      if (!eligibleCloudComputer(computer, adapterCtx)) continue;

      try {
        const server = await runAsSystem("verify Cloud T3 MCP registration", () =>
          deps.prisma.mcpServer.findFirst({
            where: {
              id: serverId,
              spaceId: bot.spaceId,
              userId: bot.userId,
              enabled: true,
              endpoint: cloudEndpoint,
              transport: "streamable_http",
              secretId: null,
              installId: null,
            },
            select: { id: true, slug: true, revision: true },
          }),
        );
        if (!server) continue;

        const supported = await deps.sandbox.supportsCloudT3?.(baseSignal, {
          id: computer.providerRef,
          botId: bot.id,
          spaceId: bot.spaceId,
        });
        if (!supported) continue;

        const payload = await listCloudThreadsOnce(
          deps.connector,
          server,
          adapterCtx,
          T3_EXTERNAL_SCAN_TIMEOUT_MS,
        );
        scannedComputers += 1;
        const parsed = externalThreadListSchema.safeParse(payload);
        if (!parsed.success || parsed.data.threads.length === 0) continue;

        const existingBindings = await runAsSystem("load bound Cloud T3 thread IDs", () =>
          deps.prisma.t3ThreadBinding.findMany({
            where: { serverId: server.id },
            select: { t3ThreadId: true },
          }),
        );
        const boundThreadIds = new Set(existingBindings.map((row) => row.t3ThreadId));

        for (const row of parsed.data.threads) {
          if (row.deletedAt != null) continue;
          const threadId = (row.threadId ?? row.id ?? "").trim();
          if (!threadId || boundThreadIds.has(threadId)) continue;
          const updatedAt = parseExternalTimestamp(row.updatedAt);
          if (!updatedAt || updatedAt.getTime() < windowStartMs) continue;

          const status = (row.status ?? "unknown").trim().toLowerCase() || "unknown";
          const pending = row.pendingRuntimeRequest
            ? {
                id: row.pendingRuntimeRequest.id ?? null,
                kind: row.pendingRuntimeRequest.kind ?? null,
                blocking: row.pendingRuntimeRequest.blocking !== false,
                userOnly: false,
              }
            : (row.pendingRequestCount ?? 0) > 0
              ? { id: null, kind: "pending_request", blocking: true, userOnly: false }
              : null;
          const observation: T3Observation = {
            source: "read",
            ...(row.title ? { title: row.title } : {}),
            status,
            latestRunId: row.latestRunId ?? null,
            activeRunId: row.activeRunId ?? null,
            pending,
            latestMessage:
              row.latestVisibleMessage &&
              row.latestVisibleMessage.role !== "user" &&
              row.latestVisibleMessage.text
                ? {
                    role: row.latestVisibleMessage.role ?? "assistant",
                    text: row.latestVisibleMessage.text,
                  }
                : null,
          };
          if (!isT3ReportableExternalStatus(observation)) continue;

          const outcome = await enqueueExternalT3Signal(deps, {
            targetBot: { id: bot.id, spaceId: bot.spaceId, userId: bot.userId },
            serverId: server.id,
            threadId,
            observation,
            environmentId: row.environmentId ?? null,
            latestCommitTitle: row.latestCommitTitle ?? null,
            debounceMs: deps.debounceMs,
            now,
          });
          if (outcome.enqueued) enqueued += 1;
          if (outcome.deduplicated) deduplicated += 1;
        }
      } catch (error) {
        getLogger().warn("Cloud T3 external session scan skipped a computer", {
          botId: bot.id,
          reason: error instanceof Error ? error.message.slice(0, 160) : "unknown",
        });
      }
    }

    if (bots.length < pageSize) break;
    cursorBotId = bots[bots.length - 1]!.id;
  }

  return { scannedComputers, enqueued, deduplicated };
}
