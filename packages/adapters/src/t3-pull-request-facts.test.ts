import { describe, expect, it } from "vitest";
import type { T3PullRequestFact } from "./t3-pull-request-facts.js";
import { decideT3PullRequests, readT3PullRequestDetail } from "./t3-pull-request-facts.js";

const pr: T3PullRequestFact = {
  host: "github.com",
  repository: "example/parser",
  number: 42,
  url: "https://github.com/example/parser/pull/42",
  state: "open",
  headSha: "abc123",
};

describe("T3 PR facts", () => {
  it("does not report CI complete while checks are pending, missing, or incomplete", () => {
    const read = (checks: unknown) =>
      readT3PullRequestDetail({ ...pr, isDraft: false, checks }, pr);
    expect(read({ pending: 1, passed: 2, failed: ["test"] })?.checks).toBe("pending");
    expect(read({ pending: 0, passed: 2, failed: [], incomplete: true })?.checks).toBeUndefined();
    expect(read({ pending: 0, passed: 0, failed: [] })?.checks).toBeUndefined();
    expect(read({ pending: 0, passed: 2, failed: ["test"] })?.checks).toBe("failed");
  });

  it("reports CI once for each finished head and keeps the PR open for its merge", () => {
    const first = decideT3PullRequests([], [{ ...pr, checks: "pending" }]);
    expect(first.changes).toHaveLength(1);
    const done = decideT3PullRequests(first.pullRequests, [{ ...pr, checks: "passed" }]);
    expect(done.changes).toHaveLength(1);
    expect(done.watching).toBe(true);
    const stale = decideT3PullRequests(done.pullRequests, [{ ...pr, checks: "pending" }]);
    expect(stale.changes).toHaveLength(0);
    expect(stale.pullRequests[0]?.checks).toBe("passed");
    const second = { ...pr, headSha: "def456" };
    const updated = decideT3PullRequests(stale.pullRequests, [second]);
    expect(updated.changes).toHaveLength(0);
    expect(updated.pullRequests[0]?.checks).toBeUndefined();
    const doneAgain = decideT3PullRequests(updated.pullRequests, [{ ...second, checks: "passed" }]);
    expect(doneAgain.changes).toHaveLength(1);
    expect(doneAgain.key).not.toBe(done.key);
    const merged = decideT3PullRequests(doneAgain.pullRequests, [{ ...second, state: "merged" }]);
    expect(merged.changes).toHaveLength(1);
    expect(merged.watching).toBe(false);
  });
});
