/** All rows must already be authorized for the reader. Keys are opaque, never credentials. */
type SpaceReader = { userId: string; spaceId: string };

type RunIdentity = SpaceReader & {
  botId: string;
  threadId: string;
  routineId: string | null;
  runId: string;
};

export type BriefFailure = RunIdentity & {
  failedAt: number;
  cause: string | null;
  resourceKey: string | null;
  incidentKey: string | null;
  paused: boolean;
};

export type BriefRetry = RunIdentity & {
  retryOfRunId: string | null;
  status: string;
  completedAt: number | null;
  unresolvedEffect: boolean;
};

function occurrenceKey(run: RunIdentity, runId: string) {
  return JSON.stringify([run.userId, run.spaceId, run.botId, run.threadId, run.routineId, runId]);
}

function failureKey(run: BriefFailure) {
  const { userId, cause, resourceKey, incidentKey } = run;
  // A common error label alone cannot establish a shared outage.
  return cause?.trim() && resourceKey?.trim() && incidentKey?.trim()
    ? JSON.stringify([userId, cause, resourceKey, incidentKey])
    : occurrenceKey(run, run.runId);
}

/** Sort before grouping so every card is keyed to its newest outstanding occurrence. */
export function briefFailures<T extends BriefFailure>(
  failures: readonly T[],
  retries: readonly BriefRetry[],
) {
  const recovered = new Map<string, number>();
  for (const retry of retries) {
    if (
      retry.status !== "completed" ||
      !retry.retryOfRunId ||
      retry.retryOfRunId === retry.runId ||
      retry.unresolvedEffect !== false ||
      retry.completedAt == null
    )
      continue;
    const key = occurrenceKey(retry, retry.retryOfRunId);
    recovered.set(key, Math.max(recovered.get(key) ?? -Infinity, retry.completedAt));
  }

  const groups = new Map<string, T[]>();
  const included = new Set<string>();
  for (const failure of [...failures].sort(
    (a, b) => b.failedAt - a.failedAt || b.runId.localeCompare(a.runId),
  )) {
    const occurrence = occurrenceKey(failure, failure.runId);
    if (included.has(occurrence) || (recovered.get(occurrence) ?? -Infinity) >= failure.failedAt)
      continue;
    included.add(occurrence);
    const key = failureKey(failure);
    const group = groups.get(key);
    if (group) group.push(failure);
    else groups.set(key, [failure]);
  }

  return Array.from(groups.values(), (rows) => {
    const paused = new Set(
      rows
        .filter((row) => row.paused && row.routineId)
        .map((row) => JSON.stringify([row.spaceId, row.routineId])),
    );
    return { rows, pausedRoutineCount: paused.size };
  });
}

/** Use the observed session status, not a signal's queue state. Missing evidence stays explicit. */
export function externalBriefStatus(input: {
  status: string;
  blocking: boolean | undefined;
  activeRunId: string | null | undefined;
  latestRunId: string | null;
  serverId: string;
  threadId: string;
  result: { serverId: string; threadId: string; runId: string } | null;
}) {
  const status = input.status.trim().toLowerCase();
  if (
    input.blocking ||
    ["waiting_input", "waiting_takeover", "waiting", "blocked"].includes(status)
  )
    return "needs_input";
  if (input.activeRunId || ["running", "queued", "leased", "waiting_limit"].includes(status))
    return "in_progress";
  if (status === "failed") return "failed";
  if (["interrupted", "cancelled", "rolled_back"].includes(status)) return "stopped";
  if (
    status === "completed" &&
    input.blocking === false &&
    input.activeRunId === null &&
    input.latestRunId?.trim() &&
    input.serverId.trim() &&
    input.threadId.trim() &&
    input.result?.serverId === input.serverId &&
    input.result.threadId === input.threadId &&
    input.latestRunId === input.result.runId
  )
    return "delivered";
  return "unverified";
}

/** Visibility includes all user-facing blocks, not just text. Missing messages alone prove nothing. */
export function isQuietRoutine(run: {
  trigger: string;
  status: string;
  confirmedSilent: boolean;
  hasDeliverable: boolean;
  hasProblem: boolean;
  messages: readonly { role: string; visible: boolean }[];
}) {
  return (
    run.trigger === "routine" &&
    run.status === "completed" &&
    run.confirmedSilent === true &&
    run.hasDeliverable === false &&
    run.hasProblem === false &&
    !run.messages.some((message) => message.role === "bot" && message.visible)
  );
}

/** Keep receipts per membership. Timestamps expire old keys, never determine read order. */
export function advanceBriefReads(
  previous: Readonly<Record<string, number>>,
  keys: readonly string[],
  now: number,
  oldest: number,
) {
  const next = Object.fromEntries(Object.entries(previous).filter(([, at]) => at >= oldest));
  for (const key of keys) next[key] = Math.max(now, previous[key] ?? 0);
  return next;
}
