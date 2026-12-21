import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { redactSecretText } from "@rakazo/logging/redaction";
import { enqueueBotSignal } from "./signal-pool.js";
import { isT3TerminalStatus, T3ThreadReadResult } from "./t3-thread-wake.js";

export const DEFAULT_T3_WATCHDOG_SILENT_STALL_MS = 10 * 60_000;
export const DEFAULT_T3_WATCHDOG_COMMAND_LOOP_THRESHOLD = 4;

export type T3WatchdogPolicy = {
  /** Emit a silent-stall alert after this many ms without position or updatedAt progress. */
  silentStallMs: number;
  /** Emit a command-loop alert after this many consecutive identical failed commands with 0 file changes. */
  commandLoopThreshold: number;
};

export const DEFAULT_T3_WATCHDOG_POLICY: T3WatchdogPolicy = {
  silentStallMs: DEFAULT_T3_WATCHDOG_SILENT_STALL_MS,
  commandLoopThreshold: DEFAULT_T3_WATCHDOG_COMMAND_LOOP_THRESHOLD,
};

export type T3WatchdogCommandRecord = {
  command: string;
  exitCode?: number | null;
  failed?: boolean;
  /** File changes observed strictly between the previous command and this command. */
  fileChanges?: number;
};

export type T3WatchdogSnapshot = {
  runId: string;
  t3ThreadId: string;
  title?: string;
  status: string;
  now: Date;
  /** When the current active run started (prevents stale prior-turn timestamps from triggering false stalls). */
  runStartedAt?: Date | null;
  lastPosition: number | null;
  lastUpdatedAt: Date | null;
  recentCommands?: readonly T3WatchdogCommandRecord[];
  /** Aggregate file changes (used only when per-command fileChanges are omitted by direct callers). */
  fileChanges?: number;
  /** File changes observed after the latest command in the current turn. */
  trailingFileChanges?: number;
};

export type T3WatchdogState = {
  runId: string;
  lastPosition: number | null;
  lastUpdatedAt: Date | null;
  lastProgressObservedAt: Date;
};

export type T3WatchdogReason = "silent_stall" | "command_loop";

export type T3WatchdogAlert = {
  reason: T3WatchdogReason;
  dedupeKey: string;
  runId: string;
  title: string;
  summary: string;
  metadata: Record<string, string | number | boolean | null>;
};

export type T3WatchdogEvaluation = {
  nextState: T3WatchdogState | null;
  alert: T3WatchdogAlert | null;
};

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function isFailedCommand(record: T3WatchdogCommandRecord): boolean {
  if (record.failed === true) return true;
  return typeof record.exitCode === "number" && record.exitCode !== 0;
}

function detectCommandLoop(
  commands: readonly T3WatchdogCommandRecord[] | undefined,
  snapshotFileChanges: number | undefined,
  trailingFileChanges: number | undefined,
  threshold: number,
): { command: string; count: number; exitCode: number | null } | null {
  if (!commands || commands.length < threshold) return null;
  // A file edit after the latest failed command means the executor is actively attempting a fix.
  if ((trailingFileChanges ?? 0) > 0) return null;

  const last = commands[commands.length - 1];
  if (!last || !isFailedCommand(last)) return null;
  const targetCommand = normalizeCommand(last.command);
  if (!targetCommand) return null;

  let streak = 0;
  let hasPerCommandFileChangeData = false;
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const entry = commands[i]!;
    if (!isFailedCommand(entry)) break;
    if (normalizeCommand(entry.command) !== targetCommand) break;
    if (entry.fileChanges !== undefined) hasPerCommandFileChangeData = true;
    streak += 1;
    // File edits that occurred strictly *between* this command and the prior command break
    // the streak before stepping further back, while edits *before* the first failure in
    // the streak are allowed.
    if ((entry.fileChanges ?? 0) > 0) break;
  }

  if (streak < threshold) return null;
  // Backward-compatible fallback for direct callers that supply only aggregate `fileChanges`
  // without per-command `fileChanges` tracking.
  if (!hasPerCommandFileChangeData && (snapshotFileChanges ?? 0) > 0) return null;

  return {
    command: targetCommand,
    count: streak,
    exitCode: typeof last.exitCode === "number" ? last.exitCode : null,
  };
}

export function t3WatchdogDedupeKey(runId: string, reason: T3WatchdogReason): string {
  return `t3-watchdog:${runId}:${reason}`;
}

/**
 * Pure zero-token mid-flight T3 watchdog evaluator.
 * Detects:
 * 1. Command loops: >= 4 consecutive identical failed commands with 0 file changes during the streak.
 * 2. Silent stalls: >= 10 minutes with no position or updatedAt change.
 */
export function evaluateMidFlightT3Watchdog(
  prev: T3WatchdogState | null,
  snapshot: T3WatchdogSnapshot,
  policyOverrides: Partial<T3WatchdogPolicy> = {},
): T3WatchdogEvaluation {
  if (!snapshot.runId || isT3TerminalStatus(snapshot.status)) {
    return { nextState: null, alert: null };
  }

  const silentStallMs = Math.max(
    1,
    policyOverrides.silentStallMs ?? DEFAULT_T3_WATCHDOG_POLICY.silentStallMs,
  );
  const commandLoopThreshold = Math.max(
    2,
    policyOverrides.commandLoopThreshold ?? DEFAULT_T3_WATCHDOG_POLICY.commandLoopThreshold,
  );

  const sameRun = prev !== null && prev.runId === snapshot.runId;
  const positionAdvanced =
    sameRun &&
    snapshot.lastPosition !== null &&
    (prev.lastPosition === null || snapshot.lastPosition > prev.lastPosition);
  const updatedAtAdvanced =
    sameRun &&
    snapshot.lastUpdatedAt !== null &&
    (prev.lastUpdatedAt === null ||
      snapshot.lastUpdatedAt.getTime() > prev.lastUpdatedAt.getTime());

  // On a new run (`!sameRun`), anchor the progress clock to `max(runStartedAt, lastUpdatedAt)`
  // (clamped to `now`), or `now` if `runStartedAt` is absent, so stale Turn-1 timestamps never
  // fire an instant false-positive stall when Turn 2 begins after an idle gap.
  const nowMs = snapshot.now.getTime();
  const runStartMs = snapshot.runStartedAt?.getTime();
  const updatedMs = snapshot.lastUpdatedAt?.getTime();
  const initialProgressAt = new Date(
    runStartMs !== undefined
      ? Math.min(nowMs, Math.max(runStartMs, updatedMs ?? runStartMs))
      : nowMs,
  );

  const lastProgressObservedAt = !sameRun
    ? initialProgressAt
    : positionAdvanced || updatedAtAdvanced
      ? snapshot.now
      : prev.lastProgressObservedAt;

  const nextState: T3WatchdogState = {
    runId: snapshot.runId,
    lastPosition: snapshot.lastPosition ?? (sameRun ? prev.lastPosition : null),
    lastUpdatedAt: snapshot.lastUpdatedAt ?? (sameRun ? prev.lastUpdatedAt : null),
    lastProgressObservedAt,
  };

  const label = redactSecretText(snapshot.title?.trim() || snapshot.t3ThreadId).slice(0, 120);

  const loop = detectCommandLoop(
    snapshot.recentCommands,
    snapshot.fileChanges,
    snapshot.trailingFileChanges,
    commandLoopThreshold,
  );
  if (loop) {
    const safeCommand = redactSecretText(loop.command).slice(0, 180);
    return {
      nextState,
      alert: {
        reason: "command_loop",
        dedupeKey: t3WatchdogDedupeKey(snapshot.runId, "command_loop"),
        runId: snapshot.runId,
        title: `T3 command loop detected: ${label}`,
        summary: `Mid-flight T3 run ${snapshot.runId} on thread ${snapshot.t3ThreadId} repeated the same failed command ${loop.count} times in a row with 0 file changes${loop.exitCode !== null ? ` (exit ${loop.exitCode})` : ""}: ${safeCommand}`,
        metadata: {
          reason: "command_loop",
          runId: snapshot.runId,
          t3ThreadId: snapshot.t3ThreadId,
          consecutiveFailures: loop.count,
          exitCode: loop.exitCode,
          fileChanges: 0,
          command: safeCommand,
        },
      },
    };
  }

  const stalledMs = nowMs - lastProgressObservedAt.getTime();
  if (stalledMs >= silentStallMs) {
    const stalledMinutes = Math.floor(stalledMs / 60_000);
    return {
      nextState,
      alert: {
        reason: "silent_stall",
        dedupeKey: t3WatchdogDedupeKey(snapshot.runId, "silent_stall"),
        runId: snapshot.runId,
        title: `T3 silent stall detected: ${label}`,
        summary: `Mid-flight T3 run ${snapshot.runId} on thread ${snapshot.t3ThreadId} has shown no timeline position or timestamp progress for ${stalledMinutes}m (last position: ${nextState.lastPosition ?? "none"}).`,
        metadata: {
          reason: "silent_stall",
          runId: snapshot.runId,
          t3ThreadId: snapshot.t3ThreadId,
          stalledMs,
          stalledMinutes,
          lastPosition: nextState.lastPosition,
          lastUpdatedAt: nextState.lastUpdatedAt?.toISOString() ?? null,
        },
      },
    };
  }

  return { nextState, alert: null };
}

function parseDate(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Extract a mid-flight watchdog snapshot from a raw `t3_thread_read` payload.
 * Items are sorted by numeric `position` ascending and sliced strictly to the current turn
 * (after the latest `user_message`) so prior-turn failures never contaminate the current turn.
 */
export function extractT3WatchdogSnapshot(
  rawRead: unknown,
  fallback: {
    t3ThreadId: string;
    runId: string | null;
    title?: string;
    status: string;
    runStartedAt?: Date | null;
    now?: Date;
  },
): T3WatchdogSnapshot | null {
  const parsed = T3ThreadReadResult.safeParse(rawRead);
  if (!parsed.success) return null;
  const { thread, items = [], recentRuns = [] } = parsed.data;
  const runId = thread.activeRunId ?? fallback.runId;
  if (!runId) return null;

  const followedRun = recentRuns.find((run) => run.runId === runId);
  const runStartedAt =
    fallback.runStartedAt ??
    parseDate(followedRun?.startedAt) ??
    parseDate(followedRun?.requestedAt);

  const sortedItems = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const posA = typeof a.item.position === "number" ? a.item.position : Number.MAX_SAFE_INTEGER;
      const posB = typeof b.item.position === "number" ? b.item.position : Number.MAX_SAFE_INTEGER;
      return posA - posB || a.index - b.index;
    })
    .map(({ item }) => item);

  // Slice strictly to items after the latest user_message (current turn only).
  let lastUserMessageIdx = -1;
  for (let i = sortedItems.length - 1; i >= 0; i -= 1) {
    const item = sortedItems[i]!;
    if (item.type === "user_message" || item.createdBy === "user") {
      lastUserMessageIdx = i;
      break;
    }
  }
  const currentTurnItems =
    lastUserMessageIdx >= 0 ? sortedItems.slice(lastUserMessageIdx + 1) : sortedItems;

  let lastPosition: number | null = null;
  let lastUpdatedAt: Date | null = null;
  let totalFileChanges = 0;
  let fileChangesSincePrevCommand = 0;
  const recentCommands: T3WatchdogCommandRecord[] = [];

  for (const item of currentTurnItems) {
    if (typeof item.position === "number") {
      lastPosition = lastPosition === null ? item.position : Math.max(lastPosition, item.position);
    }
    const itemUpdated = parseDate(item.updatedAt);
    if (itemUpdated && (!lastUpdatedAt || itemUpdated.getTime() > lastUpdatedAt.getTime())) {
      lastUpdatedAt = itemUpdated;
    }

    const rawRecord = item as Record<string, unknown>;
    const itemType = (item.type ?? "").toLowerCase();
    if (
      itemType.includes("file_change") ||
      itemType.includes("file_edit") ||
      itemType.includes("patch")
    ) {
      totalFileChanges += 1;
      fileChangesSincePrevCommand += 1;
    }
    if (itemType === "command_execution" || itemType === "shell" || itemType === "command") {
      const command =
        typeof rawRecord.command === "string"
          ? rawRecord.command
          : typeof item.title === "string"
            ? item.title
            : "";
      const exitCode = typeof rawRecord.exitCode === "number" ? rawRecord.exitCode : null;
      const failed =
        item.status === "failed" ||
        item.status === "error" ||
        (exitCode !== null && exitCode !== 0);
      if (command.trim()) {
        recentCommands.push({
          command,
          exitCode,
          failed,
          fileChanges: fileChangesSincePrevCommand,
        });
        fileChangesSincePrevCommand = 0;
      }
    }
  }

  return {
    runId,
    t3ThreadId: thread.threadId || fallback.t3ThreadId,
    title: thread.title ?? fallback.title,
    status: fallback.status,
    now: fallback.now ?? new Date(),
    runStartedAt,
    lastPosition,
    lastUpdatedAt,
    recentCommands,
    fileChanges: totalFileChanges,
    trailingFileChanges: fileChangesSincePrevCommand,
  };
}

/**
 * Evaluate the watchdog and emit a deduped `source: "t3"` signal into `bot_signals`
 * whenever a stall or command loop triggers.
 */
export async function feedT3WatchdogSignal(
  deps: {
    prisma: Pick<PrismaClient, "bot" | "botSignal">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  target: { spaceId: string; userId: string; botId: string },
  prev: T3WatchdogState | null,
  snapshot: T3WatchdogSnapshot,
  policyOverrides?: Partial<T3WatchdogPolicy>,
): Promise<T3WatchdogEvaluation & { enqueued: boolean }> {
  const evaluation = evaluateMidFlightT3Watchdog(prev, snapshot, policyOverrides);
  if (!evaluation.alert) {
    return { ...evaluation, enqueued: false };
  }

  const result = await enqueueBotSignal(deps, {
    spaceId: target.spaceId,
    userId: target.userId,
    botId: target.botId,
    source: "t3",
    trusted: false,
    dedupeKey: evaluation.alert.dedupeKey,
    title: evaluation.alert.title,
    summary: evaluation.alert.summary,
    metadata: evaluation.alert.metadata,
    debounceMs: 5_000,
    now: snapshot.now,
  });

  return { ...evaluation, enqueued: result.enqueued };
}
