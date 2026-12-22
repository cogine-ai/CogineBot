import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { redactSecretText } from "@rakazo/logging/redaction";
import { enqueueBotSignal } from "./signal-pool.js";
import { isT3TerminalStatus, T3ThreadReadResult } from "./t3-thread-wake.js";

/** Minimum spacing between milestone signals (commit / assistant update) on one active T3 run. */
export const DEFAULT_T3_PROGRESS_MILESTONE_COOLDOWN_MS = 3 * 60_000;
/** Periodic checkpoint interval when a long-running T3 run has substantial activity without commits. */
export const DEFAULT_T3_PROGRESS_INTERVAL_MS = 10 * 60_000;
/** Minimum new file edits required for a periodic checkpoint when no test/build command completed. */
export const DEFAULT_T3_PROGRESS_MIN_FILE_CHANGES = 3;
/** Minimum new completed commands required for a periodic checkpoint when no test/build command completed. */
export const DEFAULT_T3_PROGRESS_MIN_COMMANDS = 3;
/** Debounce window when enqueuing mid-flight progress signals into bot_signals. */
export const DEFAULT_T3_PROGRESS_DEBOUNCE_MS = 15_000;

const MAX_PENDING_ITEMS = 8;

export type T3ProgressPolicy = {
  milestoneCooldownMs: number;
  periodicIntervalMs: number;
  minPeriodicFileChanges: number;
  minPeriodicCommands: number;
  debounceMs: number;
};

export const DEFAULT_T3_PROGRESS_POLICY: T3ProgressPolicy = {
  milestoneCooldownMs: DEFAULT_T3_PROGRESS_MILESTONE_COOLDOWN_MS,
  periodicIntervalMs: DEFAULT_T3_PROGRESS_INTERVAL_MS,
  minPeriodicFileChanges: DEFAULT_T3_PROGRESS_MIN_FILE_CHANGES,
  minPeriodicCommands: DEFAULT_T3_PROGRESS_MIN_COMMANDS,
  debounceMs: DEFAULT_T3_PROGRESS_DEBOUNCE_MS,
};

export type T3ProgressCommit = {
  position: number;
  command: string;
  commitLine: string | null;
  updatedAt: Date | null;
};

export type T3ProgressMessage = {
  position: number;
  excerpt: string;
  updatedAt: Date | null;
};

export type T3ProgressTestCommand = {
  position: number;
  command: string;
  excerpt: string | null;
  updatedAt: Date | null;
};

export type T3ProgressSnapshot = {
  runId: string;
  t3ThreadId: string;
  environmentId?: string | null;
  serverId?: string | null;
  title?: string;
  status: string;
  now: Date;
  runStartedAt?: Date | null;
  lastPosition: number | null;
  lastUpdatedAt: Date | null;
  commits: readonly T3ProgressCommit[];
  assistantMessages: readonly T3ProgressMessage[];
  completedTestCommands: readonly T3ProgressTestCommand[];
  fileChangePositions: readonly number[];
  recentFiles: readonly string[];
  completedCommandPositions: readonly number[];
};

export type T3ProgressState = {
  runId: string;
  lastPosition: number | null;
  lastReportedPosition: number | null;
  lastReportedAt: Date;
  baselineAt: Date;
  reportedCommitCount: number;
  /** Unreported milestones/activity accumulated across sliding activity windows. */
  pendingCommits: T3ProgressCommit[];
  pendingMessages: T3ProgressMessage[];
  pendingTests: T3ProgressTestCommand[];
  pendingFileChanges: number;
  pendingCompletedCommands: number;
  pendingRecentFiles: string[];
};

export type T3ProgressReason = "milestone_commit" | "milestone_message" | "periodic_progress";

export type T3ProgressSignal = {
  reason: T3ProgressReason;
  dedupeKey: string;
  runId: string;
  title: string;
  summary: string;
  metadata: Record<string, string | number | boolean | null>;
};

export type T3ProgressEvaluation = {
  nextState: T3ProgressState | null;
  signal: T3ProgressSignal | null;
};

const GIT_COMMIT_COMMAND_RE = /\bgit\b(?:\s+-C\s+\S+|\s+--?[a-z0-9-]+(?:=\S+)?)*\s+commit\b/i;
const GIT_COMMIT_NON_WRITE_FLAG_RE = /(?:^|\s)(?:--dry-run|--help|-h)(?:\s|$)/i;
const GIT_COMMIT_LINE_RE = /^\[[^\]]+\s+[0-9a-f]{7,40}\].*$/m;
const TEST_OR_BUILD_COMMAND_RE =
  /\b(?:vitest|jest|pytest|unittest|cargo\s+(?:test|build|check)|go\s+(?:test|build)|node\s+--test|npm\s+(?:run\s+)?(?:test|build|check|typecheck|lint)|pnpm\s+(?:--filter\s+\S+\s+)?(?:exec\s+)?(?:vitest|test|build|check|typecheck|lint)|tsc\b)/i;

function parseDate(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function compactSingleLine(raw: string, maxChars: number): string {
  const cleaned = redactSecretText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractCommitLine(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = GIT_COMMIT_LINE_RE.exec(text);
  if (!match) return null;
  return compactSingleLine(match[0], 180);
}

function isCompletedSuccessfulCommand(item: { status?: string; exitCode?: unknown }): boolean {
  const status = (item.status ?? "").toLowerCase();
  if (
    status === "failed" ||
    status === "error" ||
    status === "running" ||
    status === "in_progress"
  ) {
    return false;
  }
  if (typeof item.exitCode === "number" && item.exitCode !== 0) return false;
  return status === "completed" || status === "succeeded" || item.exitCode === 0;
}

function mergeDistinctStrings(
  existing: readonly string[],
  incoming: readonly string[],
  limit: number,
): string[] {
  const merged = new Set(existing);
  for (const item of incoming) {
    if (item) merged.add(item);
  }
  return [...merged].slice(-limit);
}

function mergeByPosition<T extends { position: number }>(
  existing: readonly T[],
  incoming: readonly T[],
  limit: number,
): T[] {
  const map = new Map<number, T>();
  for (const item of existing) map.set(item.position, item);
  for (const item of incoming) map.set(item.position, item);
  return [...map.values()].sort((a, b) => a.position - b.position).slice(-limit);
}

export function t3ProgressDedupeKey(
  runId: string,
  kind: "commit" | "message" | "progress",
  anchor: number,
): string {
  return `t3-progress:${runId}:${kind}:${anchor}`;
}

/**
 * Extract zero-token mid-flight progress facts from the same `t3_thread_read(view: "activity")`
 * payload already fetched by `pollT3Thread` (no extra MCP calls, no T3 modifications).
 * Items are sorted by `position` ascending and sliced strictly to the current turn.
 */
export function extractT3ProgressSnapshot(
  rawRead: unknown,
  fallback: {
    t3ThreadId: string;
    environmentId?: string | null;
    serverId?: string | null;
    runId: string | null;
    title?: string;
    status: string;
    runStartedAt?: Date | null;
    now?: Date;
  },
): T3ProgressSnapshot | null {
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
  const commits: T3ProgressCommit[] = [];
  const assistantMessages: T3ProgressMessage[] = [];
  const completedTestCommands: T3ProgressTestCommand[] = [];
  const fileChangePositions: number[] = [];
  const recentFilesSet = new Set<string>();
  const completedCommandPositions: number[] = [];

  for (const item of currentTurnItems) {
    const pos = typeof item.position === "number" ? item.position : null;
    if (pos !== null) {
      lastPosition = lastPosition === null ? pos : Math.max(lastPosition, pos);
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
      if (pos !== null) fileChangePositions.push(pos);
      if (typeof item.title === "string" && item.title.trim()) {
        recentFilesSet.add(compactSingleLine(item.title, 120));
      }
      continue;
    }

    if (itemType === "assistant_message" && item.createdBy !== "user") {
      const status = (item.status ?? "").toLowerCase();
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (pos !== null && status === "completed" && text.length > 0) {
        assistantMessages.push({
          position: pos,
          excerpt: compactSingleLine(text, 320),
          updatedAt: itemUpdated,
        });
      }
      continue;
    }

    if (itemType === "command_execution" || itemType === "shell" || itemType === "command") {
      const command =
        typeof rawRecord.command === "string"
          ? rawRecord.command.trim()
          : typeof item.title === "string"
            ? item.title.trim()
            : "";
      if (!command || pos === null) continue;
      if (
        !isCompletedSuccessfulCommand({
          status: item.status,
          exitCode: rawRecord.exitCode,
        })
      ) {
        continue;
      }

      completedCommandPositions.push(pos);
      const safeCommand = compactSingleLine(command, 180);

      if (GIT_COMMIT_COMMAND_RE.test(command) && !GIT_COMMIT_NON_WRITE_FLAG_RE.test(command)) {
        commits.push({
          position: pos,
          command: safeCommand,
          commitLine: extractCommitLine(item.text),
          updatedAt: itemUpdated,
        });
      } else if (TEST_OR_BUILD_COMMAND_RE.test(command)) {
        const excerpt =
          typeof item.text === "string" && item.text.trim()
            ? compactSingleLine(item.text, 200)
            : null;
        completedTestCommands.push({
          position: pos,
          command: safeCommand,
          excerpt,
          updatedAt: itemUpdated,
        });
      }
    }
  }

  return {
    runId,
    t3ThreadId: thread.threadId || fallback.t3ThreadId,
    environmentId: fallback.environmentId ?? null,
    serverId: fallback.serverId ?? null,
    title: thread.title ?? fallback.title,
    status: fallback.status,
    now: fallback.now ?? new Date(),
    runStartedAt,
    lastPosition,
    lastUpdatedAt,
    commits,
    assistantMessages,
    completedTestCommands,
    fileChangePositions,
    recentFiles: [...recentFilesSet].slice(-MAX_PENDING_ITEMS),
    completedCommandPositions,
  };
}

/**
 * Pure zero-token mid-flight T3 progress evaluator.
 * Accumulates incremental items across sliding activity windows (never drops milestones during
 * cooldowns or double-counts overlapped positions) and emits objective signals into `bot_signals`:
 * 1. Completed `git commit` milestones (subject to milestone cooldown after the first commit).
 * 2. Substantive completed mid-flight `assistant_message` updates (after initial activity).
 * 3. Periodic substantial progress checkpoints (e.g. >= 10m with real edits/commands/tests).
 */
export function evaluateMidFlightT3Progress(
  prev: T3ProgressState | null,
  snapshot: T3ProgressSnapshot,
  policyOverrides: Partial<T3ProgressPolicy> = {},
): T3ProgressEvaluation {
  if (!snapshot.runId || isT3TerminalStatus(snapshot.status)) {
    return { nextState: null, signal: null };
  }

  const milestoneCooldownMs = Math.max(
    1,
    policyOverrides.milestoneCooldownMs ?? DEFAULT_T3_PROGRESS_POLICY.milestoneCooldownMs,
  );
  const periodicIntervalMs = Math.max(
    1,
    policyOverrides.periodicIntervalMs ?? DEFAULT_T3_PROGRESS_POLICY.periodicIntervalMs,
  );
  const minPeriodicFileChanges = Math.max(
    1,
    policyOverrides.minPeriodicFileChanges ?? DEFAULT_T3_PROGRESS_POLICY.minPeriodicFileChanges,
  );
  const minPeriodicCommands = Math.max(
    1,
    policyOverrides.minPeriodicCommands ?? DEFAULT_T3_PROGRESS_POLICY.minPeriodicCommands,
  );

  const nowMs = snapshot.now.getTime();
  const sameRun = prev !== null && prev.runId === snapshot.runId;
  const runStartMs = snapshot.runStartedAt?.getTime();
  const baselineAt = sameRun
    ? prev.baselineAt
    : new Date(runStartMs !== undefined ? Math.min(nowMs, runStartMs) : nowMs);
  const lastReportedAt = sameRun ? prev.lastReportedAt : baselineAt;
  const lastReportedPos = sameRun ? prev.lastReportedPosition : null;
  const reportedCommitCount = sameRun ? prev.reportedCommitCount : 0;

  // Deduplicate overlapped activity items using the highest previously observed position,
  // while still accepting items whose status just transitioned from running -> completed
  // at positions > lastReportedPos (e.g. a long `git commit` or `pnpm test` finishing).
  const observedCutoff = sameRun && prev.lastPosition !== null ? prev.lastPosition : -1;
  const reportCutoff = lastReportedPos ?? -1;

  const incomingCommits = snapshot.commits.filter((commit) => commit.position > reportCutoff);
  const incomingMessages = snapshot.assistantMessages.filter((msg) => msg.position > reportCutoff);
  const incomingTests = snapshot.completedTestCommands.filter((cmd) => cmd.position > reportCutoff);

  const pendingCommits = mergeByPosition(
    sameRun ? prev.pendingCommits : [],
    incomingCommits,
    MAX_PENDING_ITEMS,
  );
  const pendingMessages = mergeByPosition(
    sameRun ? prev.pendingMessages : [],
    incomingMessages,
    MAX_PENDING_ITEMS,
  );
  const pendingTests = mergeByPosition(
    sameRun ? prev.pendingTests : [],
    incomingTests,
    MAX_PENDING_ITEMS,
  );
  const deltaFileChanges = snapshot.fileChangePositions.filter(
    (pos) => pos > Math.max(observedCutoff, reportCutoff),
  ).length;
  const deltaCommands = snapshot.completedCommandPositions.filter(
    (pos) => pos > Math.max(observedCutoff, reportCutoff),
  ).length;

  const pendingFileChanges = (sameRun ? prev.pendingFileChanges : 0) + deltaFileChanges;
  const pendingCompletedCommands = (sameRun ? prev.pendingCompletedCommands : 0) + deltaCommands;
  const pendingRecentFiles = mergeDistinctStrings(
    sameRun ? prev.pendingRecentFiles : [],
    snapshot.recentFiles,
    MAX_PENDING_ITEMS,
  );

  const nextLastPosition =
    snapshot.lastPosition !== null
      ? sameRun && prev.lastPosition !== null
        ? Math.max(prev.lastPosition, snapshot.lastPosition)
        : snapshot.lastPosition
      : sameRun
        ? prev.lastPosition
        : null;

  const elapsedSinceReportMs = Math.max(0, nowMs - lastReportedAt.getTime());
  const elapsedMinutes = Math.floor(Math.max(0, nowMs - baselineAt.getTime()) / 60_000);
  const label = compactSingleLine(snapshot.title?.trim() || snapshot.t3ThreadId, 120);

  const carriedState: T3ProgressState = {
    runId: snapshot.runId,
    lastPosition: nextLastPosition,
    lastReportedPosition: lastReportedPos,
    lastReportedAt,
    baselineAt,
    reportedCommitCount,
    pendingCommits,
    pendingMessages,
    pendingTests,
    pendingFileChanges,
    pendingCompletedCommands,
    pendingRecentFiles,
  };

  const makeReportedState = (
    reportedPos: number | null,
    addedCommits: number,
  ): T3ProgressState => ({
    runId: snapshot.runId,
    lastPosition: nextLastPosition ?? reportedPos,
    lastReportedPosition: reportedPos ?? nextLastPosition ?? lastReportedPos,
    lastReportedAt: snapshot.now,
    baselineAt,
    reportedCommitCount: reportedCommitCount + addedCommits,
    pendingCommits: [],
    pendingMessages: [],
    pendingTests: [],
    pendingFileChanges: 0,
    pendingCompletedCommands: 0,
    pendingRecentFiles: [],
  });

  // 1. Milestone commit(s)
  if (
    pendingCommits.length > 0 &&
    (lastReportedPos === null || elapsedSinceReportMs >= milestoneCooldownMs)
  ) {
    const latestCommit = pendingCommits[pendingCommits.length - 1]!;
    const commitHighlights = pendingCommits
      .slice(-3)
      .map((entry) => entry.commitLine || entry.command)
      .join("; ");
    const latestTest = pendingTests[pendingTests.length - 1];
    const parts = [
      `T3 run ${snapshot.runId} on thread ${snapshot.t3ThreadId} is still running (${elapsedMinutes}m elapsed) and landed ${pendingCommits.length} new git commit${pendingCommits.length === 1 ? "" : "s"}: ${commitHighlights}.`,
    ];
    if (latestTest) {
      parts.push(`Recent passing check: ${latestTest.command}.`);
    }
    if (pendingFileChanges > 0) {
      parts.push(
        `${pendingFileChanges} file edit${pendingFileChanges === 1 ? "" : "s"} observed since the last progress update.`,
      );
    }
    const anchorPos = Math.max(nextLastPosition ?? latestCommit.position, latestCommit.position);
    return {
      nextState: makeReportedState(anchorPos, pendingCommits.length),
      signal: {
        reason: "milestone_commit",
        dedupeKey: t3ProgressDedupeKey(snapshot.runId, "commit", latestCommit.position),
        runId: snapshot.runId,
        title: `T3 milestone commit: ${label}`,
        summary: parts.join(" "),
        metadata: {
          reason: "milestone_commit",
          runId: snapshot.runId,
          t3ThreadId: snapshot.t3ThreadId,
          environmentId: snapshot.environmentId ?? null,
          serverId: snapshot.serverId ?? null,
          lastPosition: anchorPos,
          newCommits: pendingCommits.length,
          totalReportedCommits: reportedCommitCount + pendingCommits.length,
          fileChangesSinceLastReport: pendingFileChanges,
          commandsSinceLastReport: pendingCompletedCommands,
          elapsedMinutes,
        },
      },
    };
  }

  // 2. Substantive completed mid-flight assistant_message
  const hasMeaningfulWork =
    pendingFileChanges > 0 || pendingCompletedCommands > 0 || elapsedMinutes >= 1;
  if (
    pendingMessages.length > 0 &&
    hasMeaningfulWork &&
    (lastReportedPos === null || elapsedSinceReportMs >= milestoneCooldownMs)
  ) {
    const latestMsg = pendingMessages[pendingMessages.length - 1]!;
    const anchorPos = Math.max(nextLastPosition ?? latestMsg.position, latestMsg.position);
    const parts = [
      `T3 run ${snapshot.runId} on thread ${snapshot.t3ThreadId} posted a mid-flight update (${elapsedMinutes}m elapsed): "${latestMsg.excerpt}".`,
    ];
    if (pendingFileChanges > 0 || pendingCompletedCommands > 0) {
      parts.push(
        `Activity since last update: ${pendingFileChanges} file edits, ${pendingCompletedCommands} completed commands.`,
      );
    }
    return {
      nextState: makeReportedState(anchorPos, 0),
      signal: {
        reason: "milestone_message",
        dedupeKey: t3ProgressDedupeKey(snapshot.runId, "message", latestMsg.position),
        runId: snapshot.runId,
        title: `T3 mid-flight update: ${label}`,
        summary: parts.join(" "),
        metadata: {
          reason: "milestone_message",
          runId: snapshot.runId,
          t3ThreadId: snapshot.t3ThreadId,
          environmentId: snapshot.environmentId ?? null,
          serverId: snapshot.serverId ?? null,
          lastPosition: anchorPos,
          fileChangesSinceLastReport: pendingFileChanges,
          commandsSinceLastReport: pendingCompletedCommands,
          elapsedMinutes,
        },
      },
    };
  }

  // 3. Periodic substantial progress checkpoint (no commits yet, but real active work)
  const substantialProgress =
    pendingFileChanges >= minPeriodicFileChanges ||
    pendingCompletedCommands >= minPeriodicCommands ||
    pendingTests.length > 0;
  if (elapsedSinceReportMs >= periodicIntervalMs && substantialProgress) {
    const anchorPos = nextLastPosition ?? Math.floor(nowMs / periodicIntervalMs);
    const parts = [
      `T3 run ${snapshot.runId} on thread ${snapshot.t3ThreadId} is actively making progress (${elapsedMinutes}m elapsed): ${pendingFileChanges} file edits and ${pendingCompletedCommands} completed commands since the last checkpoint.`,
    ];
    if (pendingTests.length > 0) {
      parts.push(`Passing check: ${pendingTests[pendingTests.length - 1]!.command}.`);
    }
    if (pendingRecentFiles.length > 0) {
      parts.push(`Recent files: ${pendingRecentFiles.slice(-4).join(", ")}.`);
    }
    return {
      nextState: makeReportedState(nextLastPosition, 0),
      signal: {
        reason: "periodic_progress",
        dedupeKey: t3ProgressDedupeKey(snapshot.runId, "progress", anchorPos),
        runId: snapshot.runId,
        title: `T3 progress checkpoint: ${label}`,
        summary: parts.join(" "),
        metadata: {
          reason: "periodic_progress",
          runId: snapshot.runId,
          t3ThreadId: snapshot.t3ThreadId,
          environmentId: snapshot.environmentId ?? null,
          serverId: snapshot.serverId ?? null,
          lastPosition: nextLastPosition,
          fileChangesSinceLastReport: pendingFileChanges,
          commandsSinceLastReport: pendingCompletedCommands,
          passingChecks: pendingTests.length,
          elapsedMinutes,
        },
      },
    };
  }

  return { nextState: carriedState, signal: null };
}

/**
 * Evaluate mid-flight T3 progress and enqueue a deduped `source: "t3"` signal into `bot_signals`
 * when a milestone commit, substantive mid-flight update, or periodic progress checkpoint occurs.
 */
export async function feedT3ProgressSignal(
  deps: {
    prisma: Pick<PrismaClient, "bot" | "botSignal">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  target: { spaceId: string; userId: string; botId: string },
  prev: T3ProgressState | null,
  snapshot: T3ProgressSnapshot,
  policyOverrides?: Partial<T3ProgressPolicy>,
): Promise<T3ProgressEvaluation & { enqueued: boolean }> {
  const evaluation = evaluateMidFlightT3Progress(prev, snapshot, policyOverrides);
  if (!evaluation.signal) {
    return { ...evaluation, enqueued: false };
  }

  const debounceMs = Math.max(
    0,
    policyOverrides?.debounceMs ?? DEFAULT_T3_PROGRESS_POLICY.debounceMs,
  );
  const result = await enqueueBotSignal(deps, {
    spaceId: target.spaceId,
    userId: target.userId,
    botId: target.botId,
    source: "t3",
    trusted: false,
    dedupeKey: evaluation.signal.dedupeKey,
    title: evaluation.signal.title,
    summary: evaluation.signal.summary,
    metadata: evaluation.signal.metadata,
    debounceMs,
    now: snapshot.now,
  });

  return { ...evaluation, enqueued: result.enqueued };
}
