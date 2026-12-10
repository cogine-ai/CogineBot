import type { HoldingPullRequest } from "@rakazo/contracts";
import { z } from "zod";
import { pullRequestTarget } from "./work-pool-provider.js";

const GithubPullRequest = z.object({
  number: z.number().int(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/i) }),
});
const CheckRuns = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })),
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
const MAX_ENTRIES = 256;
const MAX_PENDING = 4;

export type HoldingPullRequestReader = (url: string) => HoldingPullRequest | undefined;

function publicPullRequest(value: string) {
  if (value.length > 512) return undefined;
  const target = pullRequestTarget(value);
  if (!target?.repository || /\/\.{1,2}$/.test(target.repository)) return undefined;
  const { repository, number } = target;
  return { repository, number, url: `https://github.com/${repository}/pull/${number}` };
}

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
    headSha?: string;
    status?: Status;
    updatedAt?: number;
    refreshAt: number;
    pending?: boolean;
  };
  const cache = new Map<string, Entry>();
  let pending = 0;
  let resumeAt = 0;

  async function get(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json" },
      redirect: "error",
      signal,
    });
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      resumeAt = Math.max(resumeAt, Math.min(resetAt || now() + REFRESH_MS, now() + 60 * 60_000));
    }
    if (response.status === 429 || response.status === 403) {
      const retryMs = Number(response.headers.get("retry-after")) * 1000;
      resumeAt = Math.max(resumeAt, now() + Math.min(retryMs || REFRESH_MS, 60 * 60_000));
    }
    if (!response.ok) throw new Error("Could not read public pull request status");
    return response.json();
  }

  async function load(
    target: NonNullable<ReturnType<typeof publicPullRequest>>,
    entry: Entry,
  ): Promise<Status> {
    const root = `/repos/${target.repository}`;
    const signal = AbortSignal.timeout(5_000);
    const pr = GithubPullRequest.parse(await get(`${root}/pulls/${target.number}`, signal));
    if (pr.number !== target.number) throw new Error("Pull request identity changed");
    if (pr.head.sha !== entry.headSha) {
      entry.headSha = pr.head.sha;
      entry.status = undefined;
    }
    if (pr.merged) return "merged";
    if (pr.state === "closed") return undefined;
    if (now() < resumeAt) throw new Error("Public pull request status is rate-limited");
    const commit = `${root}/commits/${pr.head.sha}`;
    const [checks, status] = await Promise.all([
      get(`${commit}/check-runs?per_page=100`, signal).then((result) => CheckRuns.parse(result)),
      get(`${commit}/status?per_page=1`, signal).then((result) => CommitStatus.parse(result)),
    ]);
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

  return (value) => {
    const target = publicPullRequest(value);
    if (!target) return undefined;
    const { url, number } = target;
    const at = now();
    let entry = cache.get(url);
    if (!entry && pending < MAX_PENDING && at >= resumeAt) {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      entry = { refreshAt: at };
      cache.set(url, entry);
    }
    if (
      entry &&
      !entry.pending &&
      at >= Math.max(resumeAt, entry.refreshAt) &&
      pending < MAX_PENDING
    ) {
      const current = entry;
      current.pending = true;
      pending++;
      void load(target, current)
        .then((status) => {
          current.status = status;
          current.updatedAt = now();
        })
        .catch(() => undefined)
        .finally(() => {
          current.pending = false;
          current.refreshAt = current.status === "merged" ? Infinity : now() + REFRESH_MS;
          pending--;
        });
    }
    const status =
      entry?.status === "merged" ||
      (entry?.updatedAt !== undefined && at - entry.updatedAt < MAX_AGE_MS)
        ? entry.status
        : undefined;
    return { url, number, status };
  };
}
