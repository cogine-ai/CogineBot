import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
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
import { enqueueBotSignal, signalDedupeKey } from "./signal-pool.js";
import { parseT3EventsOrigin } from "./t3-environment.js";
import { findBoundT3ServerIds, t3ToolPayload } from "./t3-thread-binding.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import type { T3Observation } from "./t3-thread-wake.js";
import { isT3TerminalStatus, readT3ThreadObservation } from "./t3-thread-wake.js";

export const T3_EXTERNAL_SIGNAL_DEBOUNCE_MS = 60_000;
export const T3_EXTERNAL_LOOKBACK_MS = 15 * 60_000;
export const T3_EXTERNAL_DIGEST_MAX_CHARS = 360;
export const T3_EXTERNAL_TITLE_MAX_CHARS = 80;
export const T3_EXTERNAL_SCAN_LIMIT = 20;
const T3_EXTERNAL_SCAN_TIMEOUT_MS = 5_000;
const T3_EXTERNAL_READ_TIMEOUT_MS = 3_000;
const T3_EXTERNAL_SCAN_MAX_READS = 5;
const T3_EXTERNAL_SCAN_PAGE_SIZE = 50;
const T3_EXTERNAL_SCAN_MAX_PAGES = 100;
const T3_EXTERNAL_SCAN_MAX_PASS_MS = 25_000;

const WAITING_EXTERNAL_STATUSES = new Set(["waiting_input", "waiting", "blocked"]);
const NON_RETRYABLE_EXTERNAL_READ_REASON_RE =
  /\b(?:unauthorized|forbidden|permission|access denied|not found|not registered|disabled|dedicated t3 computer (?:is unavailable|changed))\b|\b(?:401|403|404)\b/i;

/**
 * Verify that a follow-up `t3_thread_read` enrichment belongs to the exact same run and status
 * as the `t3_thread_list` candidate so a newer run's reply/failure is never spliced onto an
 * earlier run's completion status.
 */
export function canEnrichExternalObservation(
  candidate: Pick<T3Observation, "status" | "latestRunId" | "activeRunId" | "pending">,
  enriched: Pick<
    T3Observation,
    "status" | "latestRunId" | "activeRunId" | "pending" | "latestMessage"
  >,
): boolean {
  if (
    !enriched.latestMessage ||
    enriched.latestMessage.role === "user" ||
    !enriched.latestMessage.text.trim()
  ) {
    return false;
  }
  if (enriched.activeRunId !== null) return false;
  const candidateStatus = candidate.status.trim().toLowerCase();
  const enrichedStatus = enriched.status.trim().toLowerCase();
  if (!candidateStatus || candidateStatus !== enrichedStatus) return false;
  if (Boolean(enriched.pending?.blocking) !== Boolean(candidate.pending?.blocking)) return false;
  if (enriched.latestRunId !== candidate.latestRunId) return false;
  return candidate.latestRunId !== null || isT3TerminalStatus(enrichedStatus);
}

function isRetryableExternalReadFailure(verified: {
  ok: false;
  reason?: string;
  blockedByRule?: true;
  paused?: true;
  computerOffline?: true;
}): boolean {
  if (verified.blockedByRule || verified.paused || verified.computerOffline) return false;
  const reason = verified.reason ?? "";
  if (!reason.trim()) return true;
  return !NON_RETRYABLE_EXTERNAL_READ_REASON_RE.test(reason);
}

const noRequests = {
  pendingRuntimeRequest: z.null().optional(),
  pendingRequests: z.array(z.unknown()).length(0).nullish(),
};
const externalResumeRead = z.object({
  ...noRequests,
  thread: z.object({ ...noRequests, threadId: z.string(), pendingRequestCount: z.literal(0) }),
});

const externalThreadRowSchema = z
  .object({
    threadId: z.string().min(1).max(200).optional(),
    id: z.string().min(1).max(200).optional(),
    environmentId: z.string().min(1).max(200).nullish(),
    title: z.string().nullish(),
    status: z.string().min(1).max(64).nullish(),
    latestRunId: z.string().min(1).max(512).nullish(),
    activeRunId: z.string().min(1).max(512).nullish(),
    pendingRequestCount: z.number().optional(),
    pendingRuntimeRequest: z
      .object({
        id: z.string().min(1).max(200).optional(),
        kind: z.string().optional(),
        blocking: z.boolean().optional(),
      })
      .nullish(),
    latestVisibleMessage: z
      .object({
        role: z.string().max(32).optional(),
        text: z.string().optional(),
      })
      .nullish(),
    latestCommitTitle: z.string().nullish(),
    updatedAt: z.string().max(128).nullish(),
    deletedAt: z.unknown().optional(),
  })
  .passthrough();

const LOCAL_MARKDOWN_LINK_RE = /\[([^\]\n]{1,120})\]\((?:file:\/\/)?\/[^)\s]{1,400}\)/g;

function cleanExternalText(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return redactSecretText(raw)
    .replace(LOCAL_MARKDOWN_LINK_RE, "$1")
    .replace(/[\r\n\p{Bidi_Control}\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeExternalField(raw: string | null | undefined, maxChars: number): string {
  const cleaned = cleanExternalText(raw);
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

/** Build a compact, redacted pre-digest (<= 360 chars) so Chief can summarize without reading every thread. */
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
  const useHeadAndTail = !input.pendingKind?.trim() && !input.latestCommitTitle?.trim();
  const detailSource =
    input.pendingKind?.trim() ||
    input.latestCommitTitle?.trim() ||
    input.latestMessageText?.trim() ||
    "";
  if (!detailSource) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  const remaining = T3_EXTERNAL_DIGEST_MAX_CHARS - head.length - 2;
  if (remaining <= 8) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  const cleanedFull = cleanExternalText(detailSource);
  if (!cleanedFull) return head.slice(0, T3_EXTERNAL_DIGEST_MAX_CHARS);
  let detail: string;
  if (cleanedFull.length <= remaining) {
    detail = cleanedFull;
  } else if (useHeadAndTail && remaining >= 24) {
    const headLen = Math.floor((remaining - 3) * 0.6);
    const tailLen = remaining - 3 - headLen;
    const prefix = cleanedFull.slice(0, headLen).trimEnd();
    const suffix = cleanedFull.slice(Math.max(headLen, cleanedFull.length - tailLen)).trimStart();
    detail = `${prefix} … ${suffix}`;
  } else {
    detail = `${cleanedFull.slice(0, Math.max(0, remaining - 1))}…`;
  }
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

  const baseWhere = {
    spaceId: server.spaceId,
    userId: server.userId,
    archivedAt: null,
    deletionPending: false,
    NOT: [{ AND: [{ teamAccessKey: { not: null } }, { sharedChat: true }] }],
    ...(allowedBotIds ? { id: { in: allowedBotIds } } : {}),
  };
  const botSelect = {
    id: true,
    spaceId: true,
    userId: true,
    name: true,
    pinned: true,
    createdAt: true,
    teamAccessKey: true,
    sharedChat: true,
  } as const;
  const isEligiblePersonalBot = (bot: {
    spaceId: string;
    userId: string;
    teamAccessKey: string | null;
    sharedChat: boolean;
  }) =>
    bot.spaceId === server.spaceId &&
    bot.userId === server.userId &&
    !(bot.teamAccessKey && bot.sharedChat);

  const chiefCandidates = await runAsSystem("resolve Chief Bot for external T3 signal", () =>
    prisma.bot.findMany({
      where: {
        ...baseWhere,
        name: { equals: "chief", mode: "insensitive" },
      },
      orderBy: [{ pinned: "desc" }, { createdAt: "asc" }, { id: "asc" }],
      select: botSelect,
      take: 5,
    }),
  );
  const chief = chiefCandidates.find(
    (bot) => isEligiblePersonalBot(bot) && bot.name.trim().toLowerCase() === "chief",
  );
  if (chief) {
    return { id: chief.id, spaceId: chief.spaceId, userId: chief.userId };
  }

  const fallbackCandidates = await runAsSystem(
    "resolve fallback controller Bot for external T3 signal",
    () =>
      prisma.bot.findMany({
        where: baseWhere,
        orderBy: [{ pinned: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        select: botSelect,
        take: 10,
      }),
  );
  const personalBots = fallbackCandidates.filter(isEligiblePersonalBot);
  if (personalBots.length === 0) return undefined;
  const pinned = personalBots.find((bot) => bot.pinned);
  const chosen = pinned ?? personalBots[0]!;
  return { id: chosen.id, spaceId: chosen.spaceId, userId: chosen.userId };
}

type ExternalBot = { id: string; spaceId: string; userId: string };

// A resumed session is not a new notification. Annotate the last pending
// observation only; a stale scan must not clear a newer request.
async function pendingExternalSignals(
  prisma: Pick<PrismaClient, "$queryRaw">,
  bot: ExternalBot,
  serverId: string,
  resumed: Map<string, Date>,
  includeResumed = false,
) {
  if (!resumed.size) return [];
  const scope = { botId: bot.id, userId: bot.userId, spaceId: bot.spaceId, source: "t3" };
  const rows = await externalSignalRows(prisma, bot, null, resumed.size, {
    botId: bot.id,
    serverId,
    threadIds: [...resumed.keys()],
  });
  const pending = [];
  for (const { id, metadata, createdAt } of rows) {
    const parsed = briefObservation.safeParse(metadata);
    if (!parsed.success || !metadata || typeof metadata !== "object" || Array.isArray(metadata))
      continue;
    const meta = parsed.data;
    const at = resumed.get(meta.t3ThreadId);
    if (
      !at ||
      meta.serverId !== serverId ||
      (meta.observedAt ?? createdAt.getTime()) >= at.getTime() ||
      (meta.resumed && !includeResumed) ||
      !(meta.blocking || WAITING_EXTERNAL_STATUSES.has(meta.status))
    )
      continue;
    pending.push({ scope, id, metadata, observedAt: at.getTime() });
  }
  return pending;
}

// A lost comparison says nothing about the winning observation's time.
// Reload within the same owner scope and re-evaluate before retrying.
async function reconcileObservation(apply: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await apply()) return;
  }
  throw new Error("External session observations changed repeatedly");
}

async function markResumed(
  prisma: Pick<PrismaClient, "botSignal" | "$queryRaw">,
  bot: ExternalBot,
  serverId: string,
  resumed: Map<string, Date>,
) {
  if (!resumed.size) return;
  await reconcileObservation(async () => {
    let settled = true;
    for (const { scope, id, metadata, observedAt } of await pendingExternalSignals(
      prisma,
      bot,
      serverId,
      resumed,
      true,
    )) {
      const { count } = await prisma.botSignal.updateMany({
        where: { ...scope, id, metadata: { equals: metadata } },
        data: { metadata: { ...metadata, resumed: true, observedAt } },
      });
      if (!count) settled = false;
    }
    return settled;
  });
}

function isResumed(observation: T3Observation) {
  return (
    !observation.pending?.blocking &&
    ["running", "queued", "leased"].includes(observation.status.trim().toLowerCase())
  );
}

export async function enqueueExternalT3Signal(
  deps: {
    prisma: Pick<PrismaClient, "$queryRaw" | "bot" | "botSignal">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  input: {
    targetBot: ExternalBot;
    observedAt?: Date;
    serverId: string;
    threadId: string;
    observation: T3Observation;
    environmentId?: string | null;
    latestCommitTitle?: string | null;
    debounceMs?: number;
    now?: Date;
  },
): Promise<{ enqueued: boolean; deduplicated: boolean }> {
  const { observation, serverId, threadId, targetBot } = input;
  const observedAt = input.observedAt ?? input.now ?? new Date();
  if (!isT3ReportableExternalStatus(observation)) {
    if (observation.source === "read" && isResumed(observation))
      await markResumed(deps.prisma, targetBot, serverId, new Map([[threadId, observedAt]]));
    return { enqueued: false, deduplicated: false };
  }
  const dedupeKey = buildExternalT3SignalDedupeKey(serverId, threadId, observation);
  const verified =
    observation.source === "read" &&
    observation.status.trim().toLowerCase() === "completed" &&
    !observation.pending?.blocking &&
    observation.activeRunId === null &&
    observation.completedResult?.threadId === threadId &&
    observation.completedResult.runId === observation.latestRunId;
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
    dedupeKey,
    title: `T3 external session ${safeStatus}: ${safeTitle}`,
    summary,
    metadata: {
      origin: "external",
      observedAt: observedAt.getTime(),
      serverId: input.serverId,
      t3ThreadId: input.threadId,
      title: safeTitle,
      status: safeStatus,
      latestRunId: input.observation.latestRunId ?? null,
      activeRunId: input.observation.activeRunId,
      blocking: Boolean(input.observation.pending?.blocking),
      ...(verified && { result: { serverId, threadId, runId: observation.latestRunId } }),
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    },
    debounceMs: input.debounceMs ?? T3_EXTERNAL_SIGNAL_DEBOUNCE_MS,
    now: input.now,
  });
  // A list observation can win the insert before a verified read arrives.
  // Only add attribution from the existing scoped row, never requeue the signal.
  const waiting =
    observation.source === "read" &&
    (observation.pending?.blocking || WAITING_EXTERNAL_STATUSES.has(safeStatus));
  if (result.deduplicated && (verified || waiting)) {
    const scope = {
      spaceId: targetBot.spaceId,
      userId: targetBot.userId,
      botId: targetBot.id,
      source: "t3",
      dedupeKey: signalDedupeKey(dedupeKey),
    };
    await reconcileObservation(async () => {
      const [row] = await deps.prisma.botSignal.findMany({
        where: scope,
        select: { id: true, metadata: true, createdAt: true },
        take: 1,
      });
      const metadata = row?.metadata;
      const parsed = briefObservation.safeParse(metadata);
      if (
        !row ||
        !metadata ||
        typeof metadata !== "object" ||
        Array.isArray(metadata) ||
        !parsed.success
      )
        return true;
      const meta = parsed.data;
      if (
        meta.serverId !== serverId ||
        meta.t3ThreadId !== threadId ||
        meta.latestRunId !== observation.latestRunId
      )
        return true;
      const previous = meta.observedAt ?? row.createdAt.getTime();
      const newer = observedAt.getTime() > previous;
      // A blocking request can follow a verified completion on the same run.
      const complete =
        verified &&
        meta.status === "completed" &&
        (newer ||
          (!meta.result && !meta.resumed && !meta.blocking && observedAt.getTime() === previous));
      if (!complete && !(waiting && newer)) return true;
      const { count } = await deps.prisma.botSignal.updateMany({
        where: { ...scope, id: row.id, metadata: { equals: metadata } },
        data: {
          metadata: {
            ...metadata,
            resumed: false,
            observedAt: observedAt.getTime(),
            ...(complete
              ? {
                  activeRunId: null,
                  blocking: false,
                  result: { serverId, threadId, runId: meta.latestRunId },
                }
              : { blocking: true }),
          },
        },
      });
      return count === 1;
    });
  }
  return { enqueued: result.enqueued, deduplicated: result.deduplicated };
}

export async function handleExternalT3PushObservation(
  deps: {
    prisma: Pick<PrismaClient, "$queryRaw" | "bot" | "botSignal" | "mcpServer" | "t3ThreadBinding">;
    jobs: Pick<JobPublisher, "enqueue">;
    readThread?: T3ThreadReader;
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
): Promise<{ enqueued: number; skippedBound: number; retryableReadFailure?: boolean }> {
  const resumeHint = !isT3ReportableExternalStatus(observation);
  if (resumeHint && !isResumed(observation)) {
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

  // Load ALL registrations at the trusted origin (including disabled ones) so neither disabled
  // bindings nor disabled secondary tenants can bypass mutual exclusion or tenant isolation.
  const candidateServers = await runAsSystem(
    "load all T3 MCP servers at trusted origin for external signals",
    () =>
      deps.prisma.mcpServer.findMany({
        where: {
          transport: { not: "stdio" },
          endpoint: { not: null },
          OR: [
            { id: { in: [...target.serverIds] } },
            { endpoint: { startsWith: trustedOrigin, mode: "insensitive" } },
          ],
        },
        orderBy: [{ id: "asc" }],
        select: {
          id: true,
          spaceId: true,
          userId: true,
          enabled: true,
          endpoint: true,
          botScope: true,
          assignments: { select: { botId: true } },
        },
      }),
  );

  const sameOriginServers = candidateServers.filter((server) => {
    const origin = URL.parse(server.endpoint ?? "")?.origin;
    return Boolean(origin && origin === trustedOrigin);
  });
  const allOriginServerIds = [
    ...new Set([...target.serverIds, ...sameOriginServers.map((server) => server.id)]),
  ];

  // Hard mutual exclusion: if ANY registration on this trusted origin (enabled or disabled)
  // holds a binding row for this threadId, the thread is Bot-managed and must never enter external.
  const boundServerIds = await findBoundT3ServerIds(deps.prisma, allOriginServerIds, threadId);
  if (boundServerIds.size > 0) {
    return { enqueued: 0, skippedBound: boundServerIds.size };
  }

  if (sameOriginServers.length === 0) {
    return { enqueued: 0, skippedBound: 0 };
  }

  // Fail closed if multiple distinct (spaceId, userId) tenants have registrations (enabled or
  // disabled) on the same trusted origin: an origin-wide push event does not identify the tenant.
  const tenantKeys = new Set(
    sameOriginServers.map((server) => `${server.spaceId}:${server.userId}`),
  );
  if (tenantKeys.size > 1) {
    getLogger().warn("Skipping unbound T3 external push on multi-tenant shared origin", {
      tenantCount: tenantKeys.size,
    });
    return { enqueued: 0, skippedBound: 0 };
  }

  const enabledTrustedServers = sameOriginServers.filter((server) => server.enabled);
  if (enabledTrustedServers.length === 0) {
    return { enqueued: 0, skippedBound: 0 };
  }

  // Single unambiguous owner on this trusted origin; route once even if duplicate registrations exist.
  const primaryServer = enabledTrustedServers[0]!;
  const targetBot = await resolveT3ExternalTargetBot(deps.prisma, primaryServer);
  if (!targetBot) {
    return { enqueued: 0, skippedBound: 0 };
  }
  if (targetBot.spaceId !== primaryServer.spaceId || targetBot.userId !== primaryServer.userId) {
    return { enqueued: 0, skippedBound: 0 };
  }

  // Treat the origin-wide subscribeShell push frame strictly as an untrusted wakeup hint.
  // Authorize and read the thread using the target owner's own MCP registration before enqueuing
  // so the privileged events token never exposes another tenant's thread content.
  if (!deps.readThread) {
    return { enqueued: 0, skippedBound: 0 };
  }
  // Origin-wide pushes are hints. Do not read unrelated live threads.
  if (
    resumeHint &&
    !(
      await pendingExternalSignals(
        deps.prisma,
        targetBot,
        primaryServer.id,
        new Map([[threadId, options.updatedAt ?? now]]),
      )
    ).length
  )
    return { enqueued: 0, skippedBound: 0 };
  const verified = await deps
    .readThread({
      id: `external:${primaryServer.id}:${threadId}`,
      spaceId: primaryServer.spaceId,
      userId: primaryServer.userId,
      botId: targetBot.id,
      serverId: primaryServer.id,
      t3ThreadId: threadId,
      environmentId: options.environmentId ?? null,
    })
    .catch(() => ({ ok: false as const, reason: "readThread failed" }));
  if (!verified.ok) {
    return {
      enqueued: 0,
      skippedBound: 0,
      ...(isRetryableExternalReadFailure(verified) ? { retryableReadFailure: true } : {}),
    };
  }
  const pushPendingId = observation.pending?.id
    ? sanitizeExternalField(observation.pending.id, 128)
    : "";
  const readPendingId = (() => {
    if (!verified.data || typeof verified.data !== "object") return "";
    const record = verified.data as Record<string, unknown>;
    const threadObj =
      record.thread && typeof record.thread === "object"
        ? (record.thread as Record<string, unknown>)
        : undefined;
    const directReq =
      (threadObj?.pendingRuntimeRequest as { id?: unknown } | undefined)?.id ??
      (record.pendingRuntimeRequest as { id?: unknown } | undefined)?.id;
    if (typeof directReq === "string" && directReq.trim()) {
      return sanitizeExternalField(directReq, 128);
    }
    if (Array.isArray(record.pendingRequests)) {
      const first = record.pendingRequests[0] as { id?: unknown } | undefined;
      if (typeof first?.id === "string" && first.id.trim()) {
        return sanitizeExternalField(first.id, 128);
      }
    }
    return "";
  })();
  const pendingRequestIds = readPendingId
    ? [readPendingId]
    : pushPendingId
      ? [pushPendingId]
      : undefined;
  const verifiedObservation = readT3ThreadObservation({
    source: "read",
    read: verified.data,
    ...(pendingRequestIds ? { pendingRequestIds } : {}),
  });
  if (!verifiedObservation) {
    return { enqueued: 0, skippedBound: 0 };
  }

  if (resumeHint || isResumed(verifiedObservation)) {
    const parsed = externalResumeRead.safeParse(verified.data);
    if (
      !parsed.success ||
      parsed.data.thread.threadId !== threadId ||
      !isResumed(verifiedObservation)
    )
      return { enqueued: 0, skippedBound: 0 };
  }

  const outcome = await enqueueExternalT3Signal(deps, {
    targetBot,
    serverId: primaryServer.id,
    threadId,
    observation: verifiedObservation,
    observedAt: now,
    environmentId: options.environmentId,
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
      args: { allProjects: true, limit: T3_EXTERNAL_SCAN_LIMIT },
      route,
      executionId: `t3-external-scan:${randomUUID()}`,
    },
    scopedContext,
  )) {
    if (event.type === "result") output = event.data;
  }
  if (output && typeof output === "object" && (output as { isError?: boolean }).isError) {
    const content = (output as { content?: Array<{ type?: string; text?: string }> }).content;
    const text = content?.find((part) => part.type === "text")?.text;
    let code = "mcp_error";
    if (typeof text === "string") {
      try {
        const parsed = JSON.parse(text) as { code?: unknown; _tag?: unknown };
        if (typeof parsed.code === "string" && parsed.code.trim()) {
          code = parsed.code.trim().slice(0, 64);
        } else if (typeof parsed._tag === "string" && parsed._tag.trim()) {
          code = parsed._tag.trim().slice(0, 64);
        }
      } catch {
        // Keep generic code when error payload is non-JSON.
      }
    }
    getLogger().warn("Cloud T3 external session scan received MCP tool error", {
      botId: context.botId,
      code,
    });
  }
  return t3ToolPayload(output);
}

async function readCloudThreadObservationOnce(
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  },
  server: { id: string; slug: string; revision: number },
  context: CloudContext,
  threadId: string,
  timeoutMs: number,
): Promise<T3Observation | undefined> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
  const scopedContext: CloudContext = { ...context, signal };
  const route: ConnectorRoute = {
    connectorId: "mcp",
    resourceId: server.id,
    resourceRevision: server.revision,
    toolName: "t3_thread_read",
  };
  let output: unknown;
  for await (const event of connector.execute(
    {
      tool: `mcp__${server.slug}__t3_thread_read`,
      args: { threadId, view: "messages", limit: 10, maxCharsPerItem: 600 },
      route,
      executionId: `t3-external-read:${randomUUID()}`,
    },
    scopedContext,
  )) {
    if (event.type === "result") output = event.data;
  }
  const payload = t3ToolPayload(output);
  if (payload === undefined) return undefined;
  return readT3ThreadObservation({ source: "read", read: payload });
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
  maxPassMs?: number;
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
  const maxPassMs = Math.max(1_000, deps.maxPassMs ?? T3_EXTERNAL_SCAN_MAX_PASS_MS);
  const passDeadlineMs = Date.now() + maxPassMs;

  let scannedComputers = 0;
  let enqueued = 0;
  let deduplicated = 0;
  let cursorBotId: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    if (baseSignal.aborted || Date.now() >= passDeadlineMs) break;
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
      if (baseSignal.aborted || Date.now() >= passDeadlineMs) break;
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

        const remainingPassMs = passDeadlineMs - Date.now();
        if (remainingPassMs <= 0) break;
        const payload = await listCloudThreadsOnce(
          deps.connector,
          server,
          adapterCtx,
          Math.min(T3_EXTERNAL_SCAN_TIMEOUT_MS, remainingPassMs),
        );
        scannedComputers += 1;
        const rawThreads =
          payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as { threads?: unknown }).threads
            : undefined;
        if (!Array.isArray(rawThreads) || rawThreads.length === 0) continue;

        const existingBindings = await runAsSystem("load bound Cloud T3 thread IDs", () =>
          deps.prisma.t3ThreadBinding.findMany({
            where: { serverId: server.id },
            select: { t3ThreadId: true },
          }),
        );
        const boundThreadIds = new Set(existingBindings.map((row) => row.t3ThreadId));

        type ExternalCandidate = {
          threadId: string;
          environmentId: string | null;
          latestCommitTitle: string | null;
          observation: T3Observation;
          observedAt: Date;
          dedupeKey: string;
        };
        const candidates: ExternalCandidate[] = [];
        const resumed = new Map<string, Date>();
        for (const rawRow of rawThreads) {
          const parsedRow = externalThreadRowSchema.safeParse(rawRow);
          if (!parsedRow.success) continue;
          const row = parsedRow.data;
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
          if (!isT3ReportableExternalStatus(observation)) {
            if (
              isResumed(observation) &&
              row.pendingRequestCount === 0 &&
              !row.pendingRuntimeRequest &&
              (row.pendingRequests == null ||
                (Array.isArray(row.pendingRequests) && row.pendingRequests.length === 0))
            )
              resumed.set(threadId, updatedAt);
            continue;
          }
          candidates.push({
            threadId,
            observedAt: updatedAt,
            environmentId: row.environmentId ?? null,
            latestCommitTitle: row.latestCommitTitle ?? null,
            observation,
            dedupeKey: signalDedupeKey(
              buildExternalT3SignalDedupeKey(server.id, threadId, observation),
            ),
          });
        }
        await markResumed(deps.prisma, bot, server.id, resumed);
        if (candidates.length === 0) continue;

        const existingSignalKeys = new Set<string>();
        const awaitingProof = new Set<string>();
        if (typeof deps.prisma.botSignal?.findMany === "function") {
          const existingSignals = await runAsSystem(
            "check existing external T3 signal dedupe keys",
            () =>
              deps.prisma.botSignal.findMany({
                where: {
                  botId: bot.id,
                  spaceId: bot.spaceId,
                  userId: bot.userId,
                  source: "t3",
                  dedupeKey: { in: candidates.map((item) => item.dedupeKey) },
                },
                select: { dedupeKey: true, metadata: true },
              }),
          );
          for (const item of existingSignals) {
            existingSignalKeys.add(item.dedupeKey);
            const parsed = briefObservation.safeParse(item.metadata);
            if (
              parsed.success &&
              (parsed.data.resumed || parsed.data.blocking) &&
              parsed.data.status === "completed"
            ) {
              const candidate = candidates.find((c) => c.dedupeKey === item.dedupeKey);
              if (
                candidate &&
                parsed.data.serverId === server.id &&
                parsed.data.t3ThreadId === candidate.threadId &&
                parsed.data.latestRunId === candidate.observation.latestRunId &&
                candidate.observedAt.getTime() > (parsed.data.observedAt ?? 0)
              )
                awaitingProof.add(item.dedupeKey);
            }
          }
        }

        let digestReads = 0;
        for (const candidate of candidates) {
          let observation = candidate.observation;
          const needsDigest =
            !observation.pending?.blocking &&
            ((!existingSignalKeys.has(candidate.dedupeKey) &&
              !observation.latestMessage?.text &&
              !candidate.latestCommitTitle?.trim()) ||
              (awaitingProof.has(candidate.dedupeKey) && observation.status === "completed"));
          const remainingForRead = passDeadlineMs - Date.now();
          if (
            needsDigest &&
            digestReads < T3_EXTERNAL_SCAN_MAX_READS &&
            remainingForRead > 500 &&
            !baseSignal.aborted
          ) {
            digestReads += 1;
            const enriched = await readCloudThreadObservationOnce(
              deps.connector,
              server,
              adapterCtx,
              candidate.threadId,
              Math.min(T3_EXTERNAL_READ_TIMEOUT_MS, remainingForRead),
            ).catch(() => undefined);
            if (enriched && canEnrichExternalObservation(observation, enriched)) {
              observation = {
                ...observation,
                latestMessage: enriched.latestMessage,
                ...(enriched.completedResult && { completedResult: enriched.completedResult }),
              };
            }
          }

          const outcome = await enqueueExternalT3Signal(deps, {
            targetBot: { id: bot.id, spaceId: bot.spaceId, userId: bot.userId },
            serverId: server.id,
            threadId: candidate.threadId,
            observedAt: candidate.observedAt,
            observation,
            environmentId: candidate.environmentId,
            latestCommitTitle: candidate.latestCommitTitle,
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

const briefObservation = z.object({
  origin: z.literal("external"),
  resumed: z.boolean().optional(),
  observedAt: z.number().optional(),
  serverId: z.string().min(1),
  t3ThreadId: z.string().min(1),
  latestRunId: z.string().nullish(),
  status: z.string(),
  activeRunId: z.string().nullish(),
  blocking: z.boolean().optional(),
  result: z.object({ serverId: z.string(), threadId: z.string(), runId: z.string() }).nullish(),
});

// Rank before applying the history window. Dedupe prevents an unchanged
// pending observation from acquiring a fresh timestamp on every poll.
function externalSignalRows(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  from: Date | null,
  take: number,
  filter?: { botId: string; serverId: string; threadIds: string[] },
) {
  return prisma.$queryRaw<
    {
      id: string;
      botId: string;
      botName: string;
      createdAt: Date;
      current: boolean;
      metadata: Prisma.JsonValue;
    }[]
  >`
    WITH observations AS (
      SELECT s.id, s."botId", b.name AS "botName", s."createdAt", s.metadata,
        CASE WHEN jsonb_typeof(s.metadata->'observedAt') = 'number'
          THEN (s.metadata->>'observedAt')::numeric
          ELSE extract(epoch FROM s."createdAt") * 1000 END AS observed_ms
      FROM bot_signals s JOIN bots b
        ON b.id = s."botId" AND b."spaceId" = s."spaceId" AND b."userId" = s."userId"
      WHERE s."spaceId" = ${owner.spaceId} AND s."userId" = ${owner.userId}
        AND b."archivedAt" IS NULL AND NOT b."deletionPending"
        AND (${filter?.botId ?? null}::text IS NULL OR (
          s."botId"=${filter?.botId ?? null}
          AND s.metadata->>'serverId'=${filter?.serverId ?? null}
          AND s.metadata->>'t3ThreadId'=ANY(${filter?.threadIds ?? []}::text[])
        ))
        AND s.source = 't3' AND s.metadata->>'origin' = 'external'
    ), signals AS (
      SELECT *, (row_number() OVER (
        PARTITION BY "botId", metadata->>'serverId', metadata->>'t3ThreadId'
        ORDER BY observed_ms DESC, "createdAt" DESC, id DESC
      ) = 1) AS "current"
      FROM observations
    )
    SELECT id, "botId", "botName", "createdAt", metadata, "current"
    FROM signals WHERE "current" OR "createdAt" >= ${from}::timestamp
    ORDER BY observed_ms DESC, "createdAt" DESC, id DESC LIMIT ${take}
  `;
}
export async function readExternalBriefSignals(
  prisma: Pick<PrismaClient, "$queryRaw">,
  owner: { spaceId: string; userId: string },
  from: Date,
  take: number,
) {
  const rows = await externalSignalRows(prisma, owner, from, take);
  return rows.map(({ metadata, ...row }) => {
    const parsed = briefObservation.safeParse(metadata);
    if (!parsed.success) return { ...row, observation: null };
    const { serverId, t3ThreadId, status, latestRunId, activeRunId, blocking, result } =
      parsed.data;
    return {
      ...row,
      observation: {
        serverId,
        threadId: t3ThreadId,
        status: parsed.data.resumed ? "running" : status,
        latestRunId: latestRunId ?? null,
        activeRunId,
        blocking: parsed.data.resumed ? false : blocking,
        result: result ?? null,
      },
    };
  });
}
