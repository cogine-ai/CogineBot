import { expect, it, vi } from "vitest";
import {
  createHoldingPullRequestReader,
  createHoldingPullRequestSignalReconciler,
  holdingPullRequestSignalDedupeKey,
  normalizeHoldingPullRequestUrl,
} from "./holding-pull-requests.js";

const url = "https://github.com/fixture-owner/fixture-repo/pull/42";
const otherUrl = "https://github.com/fixture-owner/fixture-repo/pull/43";
const space = "fixture-space";
const otherSpace = "other-fixture-space";
const sha = "a".repeat(40);

function pull(number: number, { id = number, merged = false, headSha = sha } = {}) {
  return Response.json({
    id,
    number,
    state: merged ? "closed" : "open",
    merged,
    head: { sha: headSha },
  });
}

function readOne(options: Parameters<typeof createHoldingPullRequestReader>[0]) {
  const read = createHoldingPullRequestReader(options);
  return (url: string, spaceId: string) => read([url], spaceId).get(url);
}

function serveOpenPullRequests(requested: number[] = []) {
  return vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    const match = /\/pulls\/(\d+)$/.exec(path);
    if (match) {
      const number = Number(match[1]);
      requested.push(number);
      return pull(number);
    }
    return path.endsWith("/check-runs")
      ? Response.json({ total_count: 0, check_runs: [] })
      : Response.json({ total_count: 1, state: "success" });
  });
}

it("normalizes a GitHub pull request and rejects unrelated destinations", () => {
  expect(normalizeHoldingPullRequestUrl(`${url}/checks?tab=all`)).toBe(url);
  expect(normalizeHoldingPullRequestUrl(" ")).toBeNull();
  expect(
    normalizeHoldingPullRequestUrl("https://github.com/fixture-owner/../pull/42"),
  ).toBeUndefined();
  expect(
    normalizeHoldingPullRequestUrl("https://example.test/fixture-owner/fixture-repo/pull/42"),
  ).toBeUndefined();
});

it("refreshes GitHub check states and checks merged pull requests less often", async () => {
  let now = 0;
  let conclusion: string | null = null;
  let legacyStatus = "pending";
  let merged = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/42")) {
      return pull(42, { merged });
    }
    if (path.endsWith(`/commits/${sha}/check-runs`)) {
      return Response.json({
        total_count: 1,
        check_runs: [{ status: conclusion ? "completed" : "in_progress", conclusion }],
      });
    }
    expect(path).toMatch(new RegExp(`/commits/${sha}/status$`));
    return Response.json({ total_count: 1, state: legacyStatus });
  });
  const read = readOne({ fetchImpl, now: () => now });
  expect(read(url, space)).toEqual({ url, number: 42, status: undefined });
  read(url, space);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("checks_running"));
  expect(fetchImpl).toHaveBeenCalledTimes(3);

  now += 3 * 60_000;
  conclusion = "success";
  legacyStatus = "failure";
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("checks_failed"));

  now += 3 * 60_000;
  legacyStatus = "success";
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("checks_passed"));

  now += 3 * 60_000;
  merged = true;
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("merged"));
  expect(fetchImpl).toHaveBeenCalledTimes(10);
  now += 14 * 60_000;
  expect(read(url, space)?.status).toBe("merged");
  expect(fetchImpl).toHaveBeenCalledTimes(10);
});

it("honors shared quota exhaustion and omits status when no checks ran", async () => {
  let now = 0;
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl.mockResolvedValueOnce(
    new Response(null, {
      status: 429,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "240" },
    }),
  );
  const read = readOne({ fetchImpl, now: () => now });
  expect(read(url, space)?.status).toBeUndefined();
  await new Promise<void>((resolve) => setImmediate(resolve));
  now += 3 * 60_000;
  expect(read(otherUrl, otherSpace)?.status).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(1);

  fetchImpl
    .mockResolvedValueOnce(pull(43))
    .mockResolvedValueOnce(Response.json({ total_count: 0, check_runs: [] }))
    .mockResolvedValueOnce(Response.json({ total_count: 0, state: "pending" }));
  now += 60_000;
  expect(read(otherUrl, otherSpace)?.status).toBeUndefined();
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
  expect(read(otherUrl, otherSpace)?.status).toBeUndefined();
});

it("does not show a previous head's passed checks after discovering a new head", async () => {
  let now = 0;
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(pull(42))
    .mockResolvedValueOnce(Response.json({ total_count: 0, check_runs: [] }))
    .mockResolvedValueOnce(Response.json({ total_count: 1, state: "success" }));
  const read = readOne({ fetchImpl, now: () => now });
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("checks_passed"));
  fetchImpl
    .mockResolvedValueOnce(pull(42, { headSha: "b".repeat(40) }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  now += 3 * 60_000;
  await vi.waitFor(() => expect(read(url, space)?.status).toBeUndefined());
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});

it("keeps a slow or rate-limited space from occupying another space's refresh capacity", async () => {
  let finishSlowRead: (response: Response) => void = () => undefined;
  const slowRead = new Promise<Response>((resolve) => {
    finishSlowRead = resolve;
  });
  const thirdUrl = "https://github.com/fixture-owner/fixture-repo/pull/44";
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(slowRead)
    .mockResolvedValueOnce(pull(43, { merged: true }))
    .mockResolvedValueOnce(pull(44, { merged: true }));
  const read = readOne({ fetchImpl, now: () => 0 });
  read(url, space);
  read(otherUrl, space);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(read(otherUrl, otherSpace)?.status).toBe("merged"));
  finishSlowRead(new Response(null, { status: 429, headers: { "retry-after": "240" } }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(read(thirdUrl, space)?.status).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(read(thirdUrl, otherSpace)?.status).toBe("merged"));
});

it("revalidates a merged link and drops its badge if the PR identity has changed", async () => {
  let now = 0;
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(pull(42, { merged: true }))
    .mockResolvedValueOnce(pull(42, { id: 100 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const read = readOne({ fetchImpl, now: () => now });
  await vi.waitFor(() => expect(read(url, space)?.status).toBe("merged"));
  now += 15 * 60_000;
  await vi.waitFor(() => expect(read(url, space)?.status).toBeUndefined());
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it("rotates through all open pull requests even when earlier entries expire", async () => {
  let now = 0;
  const numbers = Array.from({ length: 260 }, (_, index) => 1000 + index);
  const urls = numbers.map((number) => url.replace(/42$/, String(number)));
  const reversed = [...urls].reverse();
  const requested: number[] = [];
  const fetchImpl = serveOpenPullRequests(requested);
  const read = createHoldingPullRequestReader({ fetchImpl, now: () => now });
  for (let index = 0; index < urls.length; index++) {
    read(index % 2 ? reversed : urls, space);
    await new Promise<void>((resolve) => setImmediate(resolve));
    now += 6 * 60_000;
  }
  expect(requested).toEqual(numbers);
  const last = urls.at(-1)!;
  expect(read(urls, space).get(last)?.status).toBe("checks_passed");
});

it("paces cumulative GitHub reads across Spaces and refills the budget over time", async () => {
  let now = 0;
  const numbers = [42, 43, 44, 45, 46];
  const fetchImpl = serveOpenPullRequests();
  const read = readOne({ fetchImpl, now: () => now });
  for (const number of numbers) {
    read(url.replace(/42$/, String(number)), `${space}-${number}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    now += 15_000;
  }
  expect(fetchImpl).toHaveBeenCalledTimes(12);
  now = 6 * 60_000;
  await vi.waitFor(() =>
    expect(read(url.replace(/42$/, "46"), `${space}-46`)?.status).toBe("checks_passed"),
  );
  expect(fetchImpl).toHaveBeenCalledTimes(15);
});

it("leaves reported anonymous quota available for other GitHub workflows", async () => {
  let now = 0;
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response(
      JSON.stringify({ id: 42, number: 42, state: "open", merged: false, head: { sha } }),
      {
        headers: { "x-ratelimit-remaining": "15", "x-ratelimit-reset": "240" },
      },
    ),
  );
  const read = readOne({ fetchImpl, now: () => now });
  read(url, space);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(read(otherUrl, otherSpace)?.status).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  now = 240_000;
  fetchImpl.mockResolvedValueOnce(pull(43, { merged: true }));
  await vi.waitFor(() => expect(read(otherUrl, otherSpace)?.status).toBe("merged"));
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("rotates refilled slots between Spaces even when one always polls first", async () => {
  let now = 0;
  const requested: number[] = [];
  const fetchImpl = serveOpenPullRequests(requested);
  const read = readOne({ fetchImpl, now: () => now });
  for (; now <= 60 * 60_000; now += 15_000) {
    read(url, space);
    await new Promise<void>((resolve) => setImmediate(resolve));
    read(otherUrl, otherSpace);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const first = requested.filter((number) => number === 42).length;
  const second = requested.length - first;
  expect(first).toBeGreaterThanOrEqual(6);
  expect(second).toBeGreaterThanOrEqual(6);
  expect(Math.abs(first - second)).toBeLessThanOrEqual(1);
});

it("lets an active Space use a slot after the first waiting Space stops polling", async () => {
  let now = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const number = Number(new URL(String(input)).pathname.split("/").at(-1));
    return pull(number, { merged: true });
  });
  const read = readOne({ fetchImpl, now: () => now });
  for (const number of [44, 45, 46, 47]) {
    const target = url.replace(/42$/, String(number));
    await vi.waitFor(() => expect(read(target, space)?.status).toBe("merged"));
  }
  now = 6 * 60_000 - 45_000;
  read(url, space);
  now += 15_000;
  read(otherUrl, otherSpace);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  now = 6 * 60_000;
  await vi.waitFor(() => expect(read(otherUrl, otherSpace)?.status).toBe("merged"));
  expect(
    fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname.split("/").at(-1)),
  ).toEqual(["44", "45", "46", "47", "43"]);
});

it("emits deduped github_pr signals when an open holding's PR fails or passes CI, and re-wakes on a new head SHA", async () => {
  let now = 1_000_000;
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  let currentHead = sha1;
  let currentCheckConclusion: "failure" | "success" | null = "failure";
  let currentCheckStatus: "completed" | "in_progress" = "completed";

  const seenSignals = new Set<string>();
  const enqueuedSignals: Array<Record<string, unknown>> = [];
  const prisma = {
    scratchpadItem: {
      findMany: vi.fn(async () => [
        {
          id: "holding-cli-1",
          spaceId: space,
          userId: "owner-1",
          botId: "bot-chief",
          title: "CLI CSV regression test",
          pullRequestUrl: url,
        },
      ]),
    },
    bot: { findFirst: vi.fn(async () => ({ id: "bot-chief" })) },
    botSignal: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        let count = 0;
        for (const row of data) {
          const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
          if (!seenSignals.has(key)) {
            seenSignals.add(key);
            enqueuedSignals.push(row);
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };

  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/42")) return pull(42, { headSha: currentHead });
    if (path.endsWith("/check-runs")) {
      return Response.json({
        total_count: 1,
        check_runs: [
          {
            name: "Test Suite (stable)",
            status: currentCheckStatus,
            conclusion: currentCheckConclusion,
          },
        ],
      });
    }
    return Response.json({ total_count: 0, state: "pending" });
  });

  const reconcile = createHoldingPullRequestSignalReconciler({
    prisma: prisma as never,
    jobs,
    fetchImpl,
    now: () => now,
  });

  // 1. Initial failing CI on sha1 -> emits 1 checks_failed signal naming the failing check.
  expect(await reconcile()).toBe(1);
  expect(enqueuedSignals).toHaveLength(1);
  expect(enqueuedSignals[0]).toMatchObject({
    botId: "bot-chief",
    source: "github_pr",
    trusted: false,
    dedupeKey: holdingPullRequestSignalDedupeKey("holding-cli-1", 42, sha1, "checks_failed"),
  });
  expect(String(enqueuedSignals[0]?.summary)).toContain("Test Suite (stable)");

  // 2. Next pass on same sha1 (even after cache expiry) -> deduped, 0 duplicate signals.
  now += 4 * 60_000;
  expect(await reconcile()).toBe(0);
  expect(enqueuedSignals).toHaveLength(1);

  // 3. Bot pushes fix commit sha2 while CI is still in_progress -> 0 signals while running.
  currentHead = sha2;
  currentCheckStatus = "in_progress";
  currentCheckConclusion = null;
  now += 4 * 60_000;
  expect(await reconcile()).toBe(0);

  // 4. CI completes green on sha2 -> emits 1 checks_passed signal for sha2.
  currentCheckStatus = "completed";
  currentCheckConclusion = "success";
  now += 4 * 60_000;
  expect(await reconcile()).toBe(1);
  expect(enqueuedSignals).toHaveLength(2);
  expect(enqueuedSignals[1]).toMatchObject({
    dedupeKey: holdingPullRequestSignalDedupeKey("holding-cli-1", 42, sha2, "checks_passed"),
  });
});

it("paginates open holdings across passes beyond the 50-row batch limit and wraps back to the start", async () => {
  let now = 2_000_000;
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const headsByPr = new Map<number, string>();
  const allHoldings = Array.from({ length: 55 }, (_, index) => {
    const number = index + 1;
    headsByPr.set(number, sha1);
    const id = `holding-${String(number).padStart(3, "0")}`;
    return {
      id,
      spaceId: space,
      userId: "owner-1",
      botId: "bot-chief",
      title: `Tracked PR ${number}`,
      pullRequestUrl: `https://github.com/acme-org/code-metrics/pull/${number}`,
    };
  });

  const seenSignals = new Set<string>();
  const signaledHoldings = new Set<string>();
  const prisma = {
    scratchpadItem: {
      findMany: vi.fn(async (query?: { where?: { id?: { gt?: string } }; take?: number }) => {
        const afterId = query?.where?.id?.gt;
        const limit = query?.take ?? 50;
        return allHoldings
          .filter((row) => (afterId ? row.id > afterId : true))
          .sort((left, right) => left.id.localeCompare(right.id))
          .slice(0, limit);
      }),
    },
    bot: { findFirst: vi.fn(async () => ({ id: "bot-chief" })) },
    botSignal: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        let count = 0;
        for (const row of data) {
          const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
          if (!seenSignals.has(key)) {
            seenSignals.add(key);
            signaledHoldings.add(String((row.metadata as { holdingId?: string })?.holdingId ?? ""));
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };

  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const pathname = new URL(String(input)).pathname;
    const prMatch = /\/pulls\/(\d+)$/.exec(pathname);
    if (prMatch) {
      const prNumber = Number(prMatch[1]);
      return pull(prNumber, { headSha: headsByPr.get(prNumber) ?? sha1 });
    }
    if (pathname.endsWith("/check-runs")) {
      return Response.json({
        total_count: 1,
        check_runs: [{ name: "CI", status: "completed", conclusion: "success" }],
      });
    }
    return Response.json({ total_count: 0, state: "pending" });
  });

  const reconcile = createHoldingPullRequestSignalReconciler({
    prisma: prisma as never,
    jobs,
    fetchImpl,
    now: () => now,
  });

  // 55 distinct PRs at 4 probes per pass takes ceil(55 / 4) = 14 passes to cover every holding,
  // including holding-051..holding-055 past the 50-row batch limit.
  let totalEmitted = 0;
  for (let pass = 0; pass < 14; pass += 1) {
    now += 1_000;
    totalEmitted += await reconcile();
  }
  expect(totalEmitted).toBe(55);
  expect(signaledHoldings.has("holding-001")).toBe(true);
  expect(signaledHoldings.has("holding-050")).toBe(true);
  expect(signaledHoldings.has("holding-055")).toBe(true);

  // Advance past the 3-minute cache TTL and push a new commit to PR #1: the wrapped cursor
  // reaches holding-001 again on the very next pass.
  headsByPr.set(1, sha2);
  now += 4 * 60_000;
  expect(await reconcile()).toBe(1);
});

it("backs off failed initial PR probes (such as 404 private repos) so they do not starve healthy PRs", async () => {
  let now = 3_000_000;
  const sha = "c".repeat(40);
  const holdings = [1, 2, 3, 4, 5].map((number) => ({
    id: `holding-${number}`,
    spaceId: space,
    userId: "owner-1",
    botId: "bot-chief",
    title: `Holding ${number}`,
    pullRequestUrl: `https://github.com/acme-org/repo-${number}/pull/${number}`,
  }));

  const seenSignals = new Set<string>();
  const enqueuedSignals: Array<Record<string, unknown>> = [];
  const prisma = {
    scratchpadItem: {
      findMany: vi.fn(async (query?: { where?: { id?: { gt?: string } }; take?: number }) => {
        const afterId = query?.where?.id?.gt;
        const limit = query?.take ?? 50;
        return holdings.filter((row) => (afterId ? row.id > afterId : true)).slice(0, limit);
      }),
    },
    bot: { findFirst: vi.fn(async () => ({ id: "bot-chief" })) },
    botSignal: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        let count = 0;
        for (const row of data) {
          const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
          if (!seenSignals.has(key)) {
            seenSignals.add(key);
            enqueuedSignals.push(row);
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
  const jobs = { enqueue: vi.fn(async () => undefined) };

  const prProbeCounts = new Map<number, number>();
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const pathname = new URL(String(input)).pathname;
    const prMatch = /\/pulls\/(\d+)$/.exec(pathname);
    if (prMatch) {
      const prNumber = Number(prMatch[1]);
      prProbeCounts.set(prNumber, (prProbeCounts.get(prNumber) ?? 0) + 1);
      if (prNumber <= 4) {
        return new Response("Not Found", { status: 404 });
      }
      return pull(prNumber, { headSha: sha });
    }
    if (pathname.endsWith("/check-runs")) {
      return Response.json({
        total_count: 1,
        check_runs: [{ name: "lint", status: "completed", conclusion: "failure" }],
      });
    }
    return Response.json({ total_count: 0, state: "pending" });
  });

  const reconcile = createHoldingPullRequestSignalReconciler({
    prisma: prisma as never,
    jobs,
    fetchImpl,
    now: () => now,
  });

  // Pass 1 attempts the first 4 private/404 PR URLs, records failure backoff, and hits the 4-probe cap.
  expect(await reconcile()).toBe(0);
  expect([1, 2, 3, 4].map((n) => prProbeCounts.get(n))).toEqual([1, 1, 1, 1]);
  expect(prProbeCounts.get(5)).toBeUndefined();

  // Pass 2 (10s later, well within the 3m backoff) probes PR #5 without re-fetching PRs 1..4,
  // and Pass 3 (another 10s later, after wrapping back to the start) still skips PRs 1..4 during backoff.
  now += 10_000;
  expect(await reconcile()).toBe(1);
  now += 10_000;
  expect(await reconcile()).toBe(0);
  expect([1, 2, 3, 4].map((n) => prProbeCounts.get(n))).toEqual([1, 1, 1, 1]);
  expect(prProbeCounts.get(5)).toBe(1);
  expect(enqueuedSignals).toHaveLength(1);
  expect(enqueuedSignals[0]).toMatchObject({
    dedupeKey: holdingPullRequestSignalDedupeKey("holding-5", 5, sha, "checks_failed"),
  });
});
