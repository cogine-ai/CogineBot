import { expect, it, vi } from "vitest";
import {
  createHoldingPullRequestReader,
  normalizeHoldingPullRequestUrl,
} from "./holding-pull-requests.js";

const url = "https://github.com/fixture-owner/fixture-repo/pull/42";
const sha = "a".repeat(40);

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

it("refreshes GitHub checks states and stops fetching after merge", async () => {
  let now = 0;
  let conclusion: string | null = null;
  let legacyStatus = "pending";
  let merged = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/42")) {
      return Response.json({
        number: 42,
        state: merged ? "closed" : "open",
        merged,
        head: { sha },
      });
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
  const read = createHoldingPullRequestReader({ fetchImpl, now: () => now });
  expect(read(url)).toEqual({ url, number: 42, status: undefined });
  read(url);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(read(url)?.status).toBe("checks_running"));
  expect(fetchImpl).toHaveBeenCalledTimes(3);

  now += 3 * 60_000;
  conclusion = "success";
  legacyStatus = "failure";
  await vi.waitFor(() => expect(read(url)?.status).toBe("checks_failed"));

  now += 3 * 60_000;
  legacyStatus = "success";
  await vi.waitFor(() => expect(read(url)?.status).toBe("checks_passed"));

  now += 3 * 60_000;
  merged = true;
  await vi.waitFor(() => expect(read(url)?.status).toBe("merged"));
  expect(fetchImpl).toHaveBeenCalledTimes(10);
  now += 30 * 60_000;
  expect(read(url)?.status).toBe("merged");
  expect(fetchImpl).toHaveBeenCalledTimes(10);
});

it("backs off globally during rate limiting and keeps check status absent when no check ran", async () => {
  let now = 0;
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl.mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { "retry-after": "240" } }),
  );
  const read = createHoldingPullRequestReader({ fetchImpl, now: () => now });
  expect(read(url)?.status).toBeUndefined();
  await new Promise<void>((resolve) => setImmediate(resolve));
  now += 3 * 60_000;
  const second = url.replace(/42$/, "43");
  expect(read(second)?.status).toBeUndefined();
  expect(fetchImpl).toHaveBeenCalledTimes(1);

  fetchImpl
    .mockResolvedValueOnce(
      Response.json({ number: 43, state: "open", merged: false, head: { sha } }),
    )
    .mockResolvedValueOnce(Response.json({ total_count: 0, check_runs: [] }))
    .mockResolvedValueOnce(Response.json({ total_count: 0, state: "pending" }));
  now += 60_000;
  expect(read(second)?.status).toBeUndefined();
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
  expect(read(second)?.status).toBeUndefined();
});

it("does not show a previous head's passed checks after discovering a new head", async () => {
  let now = 0;
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ number: 42, state: "open", merged: false, head: { sha } }),
    )
    .mockResolvedValueOnce(Response.json({ total_count: 0, check_runs: [] }))
    .mockResolvedValueOnce(Response.json({ total_count: 1, state: "success" }));
  const read = createHoldingPullRequestReader({ fetchImpl, now: () => now });
  await vi.waitFor(() => expect(read(url)?.status).toBe("checks_passed"));
  fetchImpl
    .mockResolvedValueOnce(
      Response.json({ number: 42, state: "open", merged: false, head: { sha: "b".repeat(40) } }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  now += 3 * 60_000;
  await vi.waitFor(() => expect(read(url)?.status).toBeUndefined());
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});
