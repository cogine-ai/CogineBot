import { createHash } from "node:crypto";
import { z } from "zod";

const identity = z.object({
  host: z.string().min(1).max(253),
  repository: z.string().min(1).max(512),
  number: z.number().int().positive(),
  url: z.string().max(2048),
});
const state = z.enum(["open", "closed", "merged"]).nullish();
const checks = z.enum(["pending", "passed", "failed", "finished"]);
const fact = identity.extend({
  state,
  draft: z.boolean().optional(),
  headSha: z.string().max(128).optional(),
  checks: checks.optional(),
  revision: z.number().int().nonnegative().optional(),
});
export type T3PullRequestFact = z.infer<typeof fact>;
export const T3_MAX_PULL_REQUESTS = 20;

// The shell exposes the watcher snapshot; the MCP thread read exposes a smaller link summary.
const link = identity.extend({
  source: z.string().optional(),
  state,
  snapshot: z
    .object({
      state,
      isDraft: z.boolean().optional(),
      checksState: z.enum(["passing", "failing", "pending"]).nullish(),
    })
    .nullish(),
  watch: z
    .object({
      headSha: z.string().max(128).nullish(),
      checksPending: z.boolean().optional(),
      passed: z.boolean().optional(),
      failedChecks: z.array(z.string()).optional(),
    })
    .optional(),
});

export function t3PullRequestKey(
  pr: Pick<T3PullRequestFact, "host" | "repository" | "number">,
): string {
  return JSON.stringify([pr.host.toLowerCase(), pr.repository.toLowerCase(), pr.number]);
}

export function readT3PullRequestLinks(value: unknown): T3PullRequestFact[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, T3_MAX_PULL_REQUESTS).flatMap((entry) => {
    const parsed = link.safeParse(entry);
    if (!parsed.success || parsed.data.source === "stack-dismissed") return [];
    const { host, repository, number, url, state, snapshot, watch } = parsed.data;
    const outcome =
      watch?.checksPending === true ||
      (watch?.checksPending === undefined && snapshot?.checksState === "pending")
        ? "pending"
        : watch?.headSha &&
            watch.checksPending === false &&
            !watch.failedChecks?.length &&
            watch.passed
          ? "passed"
          : watch?.headSha && watch.checksPending === false && watch.failedChecks?.length
            ? "failed"
            : undefined;
    return [
      {
        host,
        repository,
        number,
        url,
        state: snapshot?.state ?? state ?? null,
        ...(snapshot?.isDraft !== undefined ? { draft: snapshot.isDraft } : {}),
        ...(watch?.headSha ? { headSha: watch.headSha } : {}),
        ...(outcome ? { checks: outcome } : {}),
      },
    ];
  });
}

const detail = identity.extend({
  state,
  isDraft: z.boolean(),
  headSha: z.string().max(128).nullish(),
  checks: z
    .object({
      pending: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      failed: z.array(z.string()),
      incomplete: z.boolean().nullish(),
    })
    .optional(),
  checkRuns: z.array(z.object({ placeholder: z.boolean().nullish() })).nullish(),
});

export function readT3PullRequestDetail(
  value: unknown,
  expected: T3PullRequestFact,
): T3PullRequestFact | undefined {
  const parsed = detail.safeParse(value);
  if (!parsed.success || t3PullRequestKey(parsed.data) !== t3PullRequestKey(expected)) return;
  const { state, isDraft, headSha, checks, checkRuns } = parsed.data;
  const hasChecks =
    checks &&
    (checks.passed > 0 || checks.failed.length > 0 || checkRuns?.some((run) => !run.placeholder));
  const outcome = checks?.pending
    ? "pending"
    : headSha && checks && !checks.incomplete && hasChecks
      ? checks.failed.length
        ? "failed"
        : checks.passed
          ? "passed"
          : "finished"
      : undefined;
  return {
    ...expected,
    state: state ?? expected.state,
    draft: isDraft,
    ...(headSha ? { headSha } : {}),
    ...(outcome ? { checks: outcome } : { checks: undefined }),
  };
}

export function storedT3PullRequests(value: unknown): T3PullRequestFact[] {
  const parsed = z.array(fact).safeParse(value);
  return parsed.success ? parsed.data : [];
}

export function mergeT3PullRequestFacts(
  existing: T3PullRequestFact[],
  incoming: T3PullRequestFact[],
): T3PullRequestFact[] {
  const facts = new Map(existing.map((pr) => [t3PullRequestKey(pr), pr]));
  for (const pr of incoming) {
    const key = t3PullRequestKey(pr);
    const last = facts.get(key);
    const sameHead = !last?.headSha || !pr.headSha || last.headSha === pr.headSha;
    facts.set(key, {
      ...pr,
      state: pr.state ?? last?.state ?? null,
      ...(pr.draft !== undefined || last?.draft !== undefined
        ? { draft: pr.draft ?? last?.draft }
        : {}),
      headSha: pr.headSha ?? last?.headSha,
      checks: pr.checks ?? (sameHead ? last?.checks : undefined),
    });
  }
  return [...facts.values()];
}

const ciFinished = (status: T3PullRequestFact["checks"]) =>
  status !== undefined && status !== "pending";

export function decideT3PullRequests(previous: unknown, incoming: T3PullRequestFact[]) {
  const before = new Map(storedT3PullRequests(previous).map((pr) => [t3PullRequestKey(pr), pr]));
  const pullRequests = mergeT3PullRequestFacts([...before.values()], incoming);
  const changes: T3PullRequestFact[] = [];
  const keys: string[] = [];
  for (const pr of pullRequests) {
    const key = t3PullRequestKey(pr);
    const last = before.get(key);
    // A delayed report or a rerun of the same head must not reopen a completed CI event.
    if (last?.headSha === pr.headSha && ciFinished(last?.checks) && pr.checks === "pending") {
      pr.checks = last?.checks;
    }
    const changed =
      !last ||
      (pr.state !== last.state && (last.state != null || pr.state !== "open")) ||
      (last.draft !== undefined && pr.draft !== last.draft);
    const finished =
      ciFinished(pr.checks) &&
      (!ciFinished(last?.checks) || (last?.headSha && pr.headSha !== last.headSha));
    pr.revision = (last?.revision ?? 0) + Number(changed);
    if (changed || finished) {
      changes.push(pr);
      keys.push(JSON.stringify(changed ? [key, pr.revision] : [key, pr.headSha, "ci-finished"]));
    }
  }
  return {
    pullRequests,
    changes,
    watching: pullRequests.some((pr) => pr.state !== "closed" && pr.state !== "merged"),
    key: createHash("sha256").update(JSON.stringify(keys.toSorted())).digest("hex"),
  };
}

export function t3PullRequestLines(pullRequests: T3PullRequestFact[]): string[] {
  const lines = pullRequests.slice(0, 5).map((pr) => {
    const status = pr.state === "open" && pr.draft ? "open, draft" : (pr.state ?? "linked");
    const ci = !pr.checks
      ? ""
      : pr.checks === "pending"
        ? "; CI pending"
        : `; CI finished${pr.checks === "finished" ? "" : ` (${pr.checks})`}`;
    const head = pr.headSha && pr.checks ? ` at ${JSON.stringify(pr.headSha)}` : "";
    return `PR #${pr.number} ${JSON.stringify(pr.url.slice(0, 500))}: ${status}${ci}${head}.`;
  });
  if (pullRequests.length > lines.length)
    lines.push(`${pullRequests.length - lines.length} additional PR updates.`);
  return lines;
}
