import type { JobPublisher } from "@rakazo/adapter-kit";
import type { HoldingPullRequest } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { redactSecretText } from "@rakazo/logging/redaction";
import { z } from "zod";
import { enqueueBotSignal } from "./signal-pool.js";
import { pullRequestTarget } from "./work-pool-provider.js";

const GithubPullRequest = z.object({
  id: z.number().int().positive(),
  number: z.number().int(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/i) }),
});
const CheckRuns = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(
    z.object({
      name: z.string().optional(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});
const CommitStatus = z.object({
  total_count: z.number().int().nonnegative(),
  state: z.enum(["success", "failure", "error", "pending"]),
});

const FAILURE_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "stale",
  "startup_failure",
  "timed_out",
]);
const REFRESH_MS = 3 * 60_000;
const MAX_AGE_MS = 15 * 60_000;
const MERGED_REFRESH_MS = 15 * 60_000;
const MERGED_MAX_AGE_MS = 30 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const MAX_ENTRIES = 256;
const MAX_PENDING = 4;
const REFRESH_BURST = 4;
// A refresh uses at most three requests. Refill ten refresh slots per hour after the initial burst.
const REFRESH_BUDGET_INTERVAL_MS = 6 * 60_000;
const SHARED_GITHUB_QUOTA_RESERVE = 15;
const WAITING_SPACE_IDLE_MS = 45_000;

export type HoldingPullRequestReader = (
  urls: readonly string[],
  spaceId: string,
) => ReadonlyMap<string, HoldingPullRequest>;

function publicPullRequest(value: string) {
  if (value.length > 512) return undefined;
  const target = pullRequestTarget(value);
  if (!target?.repository || /\/\.{1,2}$/.test(target.repository)) return undefined;
  const { repository, number } = target;
  return { repository, number, url: `https://github.com/${repository}/pull/${number}` };
}

type Target = NonNullable<ReturnType<typeof publicPullRequest>>;

export function normalizeHoldingPullRequestUrl(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return publicPullRequest(trimmed)?.url;
}

export function createHoldingPullRequestReader({
  fetchImpl = fetch,
  now = Date.now,
}: {
  fetchImpl?: typeof fetch;
  now?: () => number;
} = {}): HoldingPullRequestReader {
  type Status = HoldingPullRequest["status"];
  type Entry = {
    pullRequestId?: number;
    headSha?: string;
    status?: Status;
    updatedAt?: number;
    refreshAt: number;
    pending?: boolean;
  };
  type SpaceRefresh = { lastUrl?: string; backoffUntil?: number };
  const cache = new Map<string, Entry>();
  const refreshingSpaces = new Set<string>();
  const waitingSpaces = new Map<string, number>();
  const spaces = new Map<string, SpaceRefresh>();
  let quotaResetsAt = 0;
  const maxBudgetMs = REFRESH_BURST * REFRESH_BUDGET_INTERVAL_MS;
  let refreshBudgetMs = maxBudgetMs;
  let budgetUpdatedAt = now();

  function hasRefreshBudget(at: number) {
    if (at > budgetUpdatedAt) {
      refreshBudgetMs = Math.min(maxBudgetMs, refreshBudgetMs + (at - budgetUpdatedAt));
      budgetUpdatedAt = at;
    }
    return refreshBudgetMs >= REFRESH_BUDGET_INTERVAL_MS;
  }

  function blockedUntil(spaceId: string) {
    return Math.max(quotaResetsAt, spaces.get(spaceId)?.backoffUntil ?? 0);
  }

  function takeRefreshSlot(spaceId: string, at: number) {
    if (refreshingSpaces.has(spaceId) || at < (spaces.get(spaceId)?.backoffUntil ?? 0))
      return false;
    for (const [waiting, until] of waitingSpaces) {
      if (until <= at) waitingSpaces.delete(waiting);
    }
    if (!waitingSpaces.has(spaceId) && waitingSpaces.size >= MAX_ENTRIES) return false;
    // Refresh the caller's expiry without moving it to the back of the queue.
    waitingSpaces.set(spaceId, at + WAITING_SPACE_IDLE_MS);
    if (
      waitingSpaces.keys().next().value !== spaceId ||
      at < quotaResetsAt ||
      refreshingSpaces.size >= MAX_PENDING ||
      !hasRefreshBudget(at)
    )
      return false;
    waitingSpaces.delete(spaceId);
    refreshBudgetMs -= REFRESH_BUDGET_INTERVAL_MS;
    return true;
  }

  function updateSpace(spaceId: string, changes: SpaceRefresh) {
    const space = { ...spaces.get(spaceId), ...changes };
    spaces.delete(spaceId);
    if (spaces.size >= MAX_ENTRIES) spaces.delete(spaces.keys().next().value!);
    spaces.set(spaceId, space);
  }

  async function get(path: string, spaceId: string, signal: AbortSignal): Promise<unknown> {
    if (now() < blockedUntil(spaceId))
      throw new Error("Public pull request status is rate-limited");
    const response = await fetchImpl(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json" },
      redirect: "error",
      signal,
    });
    const at = now();
    const remaining = Number.parseInt(response.headers.get("x-ratelimit-remaining") ?? "", 10);
    const reserveReached = remaining <= SHARED_GITHUB_QUOTA_RESERVE;
    // Anonymous quota is shared by outbound IP. Leave capacity for interactive GitHub operations.
    if (reserveReached) {
      const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      quotaResetsAt = Math.max(
        quotaResetsAt,
        Math.min(resetAt || at + REFRESH_MS, at + MAX_BACKOFF_MS),
      );
    }
    if (!reserveReached && (response.status === 429 || response.status === 403)) {
      const retryMs = Number(response.headers.get("retry-after")) * 1000;
      const until = Math.max(
        spaces.get(spaceId)?.backoffUntil ?? 0,
        at + Math.min(retryMs > 0 ? retryMs : REFRESH_MS, MAX_BACKOFF_MS),
      );
      updateSpace(spaceId, { backoffUntil: until });
    }
    if (!response.ok) throw new Error("Could not read public pull request status");
    return response.json();
  }

  async function load(target: Target, entry: Entry, spaceId: string): Promise<Status> {
    const root = `/repos/${target.repository}`;
    const signal = AbortSignal.timeout(5_000);
    const pr = GithubPullRequest.parse(
      await get(`${root}/pulls/${target.number}`, spaceId, signal),
    );
    if (pr.number !== target.number) throw new Error("Pull request identity changed");
    if (pr.id !== entry.pullRequestId || pr.head.sha !== entry.headSha) {
      entry.pullRequestId = pr.id;
      entry.headSha = pr.head.sha;
      entry.status = undefined;
    }
    if (pr.merged) return "merged";
    if (pr.state === "closed") return undefined;
    const commit = `${root}/commits/${pr.head.sha}`;
    const [checkRuns, commitStatus] = await Promise.allSettled([
      get(`${commit}/check-runs?per_page=100`, spaceId, signal).then((result) =>
        CheckRuns.parse(result),
      ),
      get(`${commit}/status?per_page=1`, spaceId, signal).then((result) =>
        CommitStatus.parse(result),
      ),
    ]);
    if (checkRuns.status !== "fulfilled" || commitStatus.status !== "fulfilled")
      throw new Error("Could not read public pull request checks");
    const checks = checkRuns.value;
    const status = commitStatus.value;
    if (
      status.state === "failure" ||
      status.state === "error" ||
      checks.check_runs.some(({ conclusion }) => conclusion && FAILURE_CONCLUSIONS.has(conclusion))
    )
      return "checks_failed";
    if (
      (status.total_count > 0 && status.state === "pending") ||
      checks.check_runs.some(({ status }) => status !== "completed")
    )
      return "checks_running";
    if (
      checks.total_count <= checks.check_runs.length &&
      (status.state === "success" ||
        checks.check_runs.some(({ conclusion }) => conclusion === "success"))
    )
      return "checks_passed";
    return undefined;
  }

  return (values, spaceId) => {
    const at = now();
    const after = spaces.get(spaceId)?.lastUrl ?? "";
    let first: Target | undefined;
    let next: Target | undefined;
    const results = new Map<string, HoldingPullRequest>();
    for (const value of values) {
      if (results.has(value)) continue;
      const target = publicPullRequest(value);
      if (!target) continue;
      const { url, number } = target;
      const entry = cache.get(url);
      const maxAge = entry?.status === "merged" ? MERGED_MAX_AGE_MS : MAX_AGE_MS;
      const status =
        entry?.updatedAt !== undefined && at - entry.updatedAt < maxAge ? entry.status : undefined;
      results.set(value, { url, number, status });

      if (entry?.pending || at < (entry?.refreshAt ?? 0)) continue;
      // Walk the URLs cyclically so list reordering and cache eviction do not restart the scan.
      if (!first || url < first.url) first = target;
      if (url > after && (!next || url < next.url)) next = target;
    }
    const target = next ?? first;
    if (!target || !takeRefreshSlot(spaceId, at)) return results;

    let entry = cache.get(target.url);
    if (!entry) {
      if (cache.size >= MAX_ENTRIES) {
        for (const [key, cached] of cache) {
          if (cached.pending) continue;
          cache.delete(key);
          break;
        }
      }
      entry = { refreshAt: at };
      cache.set(target.url, entry);
    }
    const current = entry;
    current.pending = true;
    refreshingSpaces.add(spaceId);
    updateSpace(spaceId, { lastUrl: target.url });
    void load(target, current, spaceId)
      .then((status) => {
        current.status = status;
        current.updatedAt = now();
      })
      .catch(() => undefined)
      .finally(() => {
        current.pending = false;
        current.refreshAt = now() + (current.status === "merged" ? MERGED_REFRESH_MS : REFRESH_MS);
        refreshingSpaces.delete(spaceId);
      });
    return results;
  };
}

type ObservedPullRequestChecks = {
  pullRequestId: number;
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  status: HoldingPullRequest["status"];
  failedChecks: string[];
  checkedAt: number;
  refreshAt: number;
};

const RECONCILE_PR_HOLDING_LIMIT = 50;
const MAX_PR_SIGNAL_PROBES_PER_PASS = 4;

export function holdingPullRequestSignalDedupeKey(
  holdingId: string,
  pullRequestNumber: number,
  headSha: string,
  verdict: "checks_failed" | "checks_passed",
): string {
  const prefix = verdict === "checks_failed" ? "pr-checks-failed" : "pr-checks-passed";
  return `${prefix}:${holdingId}:${pullRequestNumber}:${headSha.toLowerCase()}`;
}

function setBoundedCacheEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

/**
 * Background zero-model reconciler that watches open holdings with a `pullRequestUrl` and
 * emits at most one deduped `source: "github_pr"` signal per `(holdingId, headSha, verdict)`
 * when CI checks finish red (`checks_failed`) or green (`checks_passed`).
 */
export function createHoldingPullRequestSignalReconciler({
  prisma,
  jobs,
  fetchImpl = fetch,
  now = Date.now,
  refreshIntervalMs = REFRESH_MS,
  batchLimit = RECONCILE_PR_HOLDING_LIMIT,
  maxProbesPerPass = MAX_PR_SIGNAL_PROBES_PER_PASS,
}: {
  prisma: Pick<PrismaClient, "scratchpadItem" | "bot" | "botSignal">;
  jobs: Pick<JobPublisher, "enqueue">;
  fetchImpl?: typeof fetch;
  now?: () => number;
  refreshIntervalMs?: number;
  batchLimit?: number;
  maxProbesPerPass?: number;
}): () => Promise<number> {
  const cache = new Map<string, ObservedPullRequestChecks>();
  const failedRetryAt = new Map<string, number>();
  let quotaResetsAt = 0;
  let backoffUntil = 0;
  let scanCursorId: string | null = null;

  async function getJson(path: string, signal: AbortSignal): Promise<unknown> {
    const start = now();
    if (start < Math.max(quotaResetsAt, backoffUntil)) {
      throw new Error("Public pull request status is rate-limited");
    }
    const response = await fetchImpl(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json" },
      redirect: "error",
      signal,
    });
    const at = now();
    const remaining = Number.parseInt(response.headers.get("x-ratelimit-remaining") ?? "", 10);
    const reserveReached = remaining <= SHARED_GITHUB_QUOTA_RESERVE;
    if (reserveReached) {
      const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      quotaResetsAt = Math.max(
        quotaResetsAt,
        Math.min(resetAt || at + refreshIntervalMs, at + MAX_BACKOFF_MS),
      );
    }
    if (!reserveReached && (response.status === 429 || response.status === 403)) {
      const retryMs = Number(response.headers.get("retry-after")) * 1000;
      backoffUntil = Math.max(
        backoffUntil,
        at + Math.min(retryMs > 0 ? retryMs : refreshIntervalMs, MAX_BACKOFF_MS),
      );
    }
    if (!response.ok) throw new Error("Could not read public pull request status");
    return response.json();
  }

  async function probeTarget(target: Target): Promise<ObservedPullRequestChecks> {
    const root = `/repos/${target.repository}`;
    const signal = AbortSignal.timeout(5_000);
    const pr = GithubPullRequest.parse(await getJson(`${root}/pulls/${target.number}`, signal));
    if (pr.number !== target.number) throw new Error("Pull request identity changed");
    const at = now();
    if (pr.merged || pr.state === "closed") {
      return {
        pullRequestId: pr.id,
        headSha: pr.head.sha,
        state: pr.state,
        merged: pr.merged,
        status: pr.merged ? "merged" : undefined,
        failedChecks: [],
        checkedAt: at,
        refreshAt: at + (pr.merged ? MERGED_REFRESH_MS : refreshIntervalMs),
      };
    }

    const commit = `${root}/commits/${pr.head.sha}`;
    const [checkRuns, commitStatus] = await Promise.allSettled([
      getJson(`${commit}/check-runs?per_page=100`, signal).then((result) =>
        CheckRuns.parse(result),
      ),
      getJson(`${commit}/status?per_page=1`, signal).then((result) => CommitStatus.parse(result)),
    ]);
    if (checkRuns.status !== "fulfilled" || commitStatus.status !== "fulfilled") {
      throw new Error("Could not read public pull request checks");
    }
    const checks = checkRuns.value;
    const status = commitStatus.value;
    const failedChecks = [
      ...new Set(
        checks.check_runs
          .filter(({ conclusion }) => conclusion && FAILURE_CONCLUSIONS.has(conclusion))
          .map(({ name }) => (name ? redactSecretText(name).trim().slice(0, 80) : ""))
          .filter(Boolean),
      ),
    ].slice(0, 6);

    let resolved: HoldingPullRequest["status"];
    if (status.state === "failure" || status.state === "error" || failedChecks.length > 0) {
      resolved = "checks_failed";
    } else if (
      (status.total_count > 0 && status.state === "pending") ||
      checks.check_runs.some(({ status: runStatus }) => runStatus !== "completed")
    ) {
      resolved = "checks_running";
    } else if (
      checks.total_count <= checks.check_runs.length &&
      (status.state === "success" ||
        checks.check_runs.some(({ conclusion }) => conclusion === "success"))
    ) {
      resolved = "checks_passed";
    }

    return {
      pullRequestId: pr.id,
      headSha: pr.head.sha,
      state: pr.state,
      merged: pr.merged,
      status: resolved,
      failedChecks,
      checkedAt: at,
      refreshAt: at + refreshIntervalMs,
    };
  }

  async function loadOpenHoldingBatch(afterId: string | null) {
    return prisma.scratchpadItem.findMany({
      where: {
        status: "open",
        pullRequestUrl: { not: null },
        bot: { archivedAt: null },
        ...(afterId !== null ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: "asc" },
      take: batchLimit,
      select: {
        id: true,
        spaceId: true,
        userId: true,
        botId: true,
        title: true,
        pullRequestUrl: true,
      },
    });
  }

  return async () => {
    const at = now();
    if (at < Math.max(quotaResetsAt, backoffUntil)) return 0;

    let rows = await loadOpenHoldingBatch(scanCursorId);
    if (rows.length === 0 && scanCursorId !== null) {
      scanCursorId = null;
      rows = await loadOpenHoldingBatch(null);
    }
    if (rows.length === 0) return 0;

    let probesUsed = 0;
    let enqueuedCount = 0;
    let cursorFrozen = false;
    let lastCompletedId: string | null = scanCursorId;

    for (const holding of rows) {
      const target = holding.pullRequestUrl ? publicPullRequest(holding.pullRequestUrl) : undefined;
      if (!target) {
        if (!cursorFrozen) lastCompletedId = holding.id;
        continue;
      }

      const { url } = target;
      const currentAt = now();
      const retryUntil = failedRetryAt.get(url);
      if (retryUntil !== undefined && currentAt < retryUntil) {
        if (!cursorFrozen) lastCompletedId = holding.id;
        continue;
      }

      let observed = cache.get(url);
      if (!observed || currentAt >= observed.refreshAt) {
        if (probesUsed >= maxProbesPerPass || currentAt < Math.max(quotaResetsAt, backoffUntil)) {
          cursorFrozen = true;
          continue;
        }
        probesUsed += 1;
        try {
          observed = await probeTarget(target);
          failedRetryAt.delete(url);
          setBoundedCacheEntry(cache, url, observed);
        } catch {
          const failedAt = now();
          if (failedAt < Math.max(quotaResetsAt, backoffUntil)) {
            cursorFrozen = true;
            continue;
          }
          const nextRetryAt = failedAt + refreshIntervalMs;
          setBoundedCacheEntry(failedRetryAt, url, nextRetryAt);
          if (observed) observed.refreshAt = nextRetryAt;
          if (!cursorFrozen) lastCompletedId = holding.id;
          continue;
        }
      }

      if (!cursorFrozen) lastCompletedId = holding.id;

      if (
        observed.state !== "open" ||
        observed.merged ||
        (observed.status !== "checks_failed" && observed.status !== "checks_passed")
      ) {
        continue;
      }

      const verdict = observed.status;
      const shortSha = observed.headSha.slice(0, 12);
      const failedClause =
        verdict === "checks_failed" && observed.failedChecks.length > 0
          ? ` (failing checks: ${observed.failedChecks.join(", ")})`
          : "";

      const cleanTitle = redactSecretText(holding.title).replace(/\s+/g, " ").trim().slice(0, 100);
      const dedupeKey = holdingPullRequestSignalDedupeKey(
        holding.id,
        target.number,
        observed.headSha,
        verdict,
      );
      const title =
        verdict === "checks_failed"
          ? `PR #${target.number} checks failed: ${cleanTitle}`
          : `PR #${target.number} checks passed: ${cleanTitle}`;
      const summary =
        verdict === "checks_failed"
          ? `GitHub checks failed on ${target.url} at head ${shortSha}${failedClause} for open holding "${cleanTitle}" (id ${holding.id}). Inspect the failed checks and dispatch T3 to fix them or report blockers.`
          : `GitHub checks passed on ${target.url} at head ${shortSha} for open holding "${cleanTitle}" (id ${holding.id}). Verify whether the task is ready for review, merge, or owner closeout.`;

      const result = await enqueueBotSignal(
        { prisma, jobs },
        {
          spaceId: holding.spaceId,
          userId: holding.userId,
          botId: holding.botId,
          source: "github_pr",
          trusted: false,
          dedupeKey,
          title,
          summary,
          url: target.url,
          metadata: {
            holdingId: holding.id,
            pullRequestUrl: target.url,
            pullRequestNumber: target.number,
            repository: target.repository,
            headSha: observed.headSha,
            checkStatus: verdict,
            ...(observed.failedChecks.length > 0 ? { failedChecks: observed.failedChecks } : {}),
          },
          now: new Date(now()),
        },
      );
      if (result.enqueued) enqueuedCount += 1;
    }

    if (cursorFrozen) {
      scanCursorId = lastCompletedId;
    } else {
      scanCursorId = rows.length < batchLimit ? null : (rows.at(-1)?.id ?? null);
    }

    return enqueuedCount;
  };
}
