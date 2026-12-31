import { describe, expect, it } from "vitest";
import {
  advanceBriefReads,
  briefFailures,
  externalBriefStatus,
  isQuietRoutine,
} from "./catch-up.js";

const owner = { userId: "owner", spaceId: "one" };
const failed = {
  ...owner,
  botId: "bot",
  threadId: "thread",
  routineId: "daily",
  runId: "a",
  cause: "provider:insufficient_balance",
  resourceKey: "connection-1",
  incidentKey: "outage-1",
  paused: true,
  failedAt: 10,
};
const retry = {
  ...owner,
  botId: "bot",
  threadId: "thread",
  routineId: "daily",
  status: "completed" as const,
  retryOfRunId: "a",
  runId: "b",
  completedAt: 11,
  unresolvedEffect: false,
};

describe("returning to a brief", () => {
  it("keeps failures across unrelated successful work and ambiguous retries", () => {
    for (const change of [
      { retryOfRunId: null },
      { threadId: "other" },
      { spaceId: "other" },
      { userId: "other" },
      { routineId: "other" },
      { botId: "other" },
      { unresolvedEffect: true },
      { status: "failed" as const },
      { completedAt: 9 },
      { runId: "a" },
    ]) {
      expect(briefFailures([failed], [{ ...retry, ...change }])).toHaveLength(1);
    }
    expect(briefFailures([failed], [retry])).toHaveLength(0);
  });
  it("counts 14 distinct failures in four paused schedules, including only the affected rows", () => {
    const runs = Array.from({ length: 14 }, (_, i) => ({
      ...failed,
      spaceId: String(i % 4),
      runId: String(i),
      failedAt: i,
    }));
    const separate = { ...failed, runId: "other", cause: "script", paused: false, failedAt: 1 };
    const groups = briefFailures([...runs, runs[0]!, separate], []);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.rows.map((r) => r.runId)).toEqual(runs.map((r) => r.runId).reverse());
    expect(groups.map((g) => g.pausedRoutineCount)).toEqual([4, 0]);
    expect(
      briefFailures(
        runs.filter((r) => r.spaceId === "0"),
        [],
      )[0]?.rows,
    ).toHaveLength(4);
  });
  it("does not infer a common incident from a matching label or unverified source", () => {
    for (const change of [
      { resourceKey: "two" },
      { incidentKey: "two" },
      { userId: "two" },
      { cause: "other" },
      { resourceKey: null },
      { incidentKey: null },
      { cause: null },
      { resourceKey: " " },
    ]) {
      const first = { ...failed, ...change };
      expect(briefFailures([failed, { ...first, runId: "c" }], [])).toHaveLength(2);
      if (!first.resourceKey?.trim() || !first.incidentKey || !first.cause) {
        expect(briefFailures([first, { ...first, runId: "d" }], [])).toHaveLength(2);
      }
    }
  });
  it("retains the rest of a cluster after one explicit recovery", () => {
    const other = { ...failed, runId: "c", failedAt: 12 };
    expect(briefFailures([failed, other], [retry])).toEqual([
      { rows: [other], pausedRoutineCount: 1 },
    ]);
  });
  it("keeps blocking and in-flight sessions out of deliveries", () => {
    const completed = {
      status: "completed",
      blocking: false,
      activeRunId: null,
      latestRunId: "r",
      serverId: "server",
      threadId: "thread",
      result: { serverId: "server", threadId: "thread", runId: "r" },
    };
    expect(externalBriefStatus(completed)).toBe("delivered");
    for (const status of ["waiting_input", "blocked", "waiting", "waiting_takeover"]) {
      expect(externalBriefStatus({ ...completed, status })).toBe("needs_input");
    }
    expect(externalBriefStatus({ ...completed, blocking: true })).toBe("needs_input");
    expect(externalBriefStatus({ ...completed, activeRunId: "new" })).toBe("in_progress");
    expect(externalBriefStatus({ ...completed, status: "failed" })).toBe("failed");
    expect(externalBriefStatus({ ...completed, status: "running" })).toBe("in_progress");
    for (const status of ["rolled_back", "cancelled", "interrupted"]) {
      expect(externalBriefStatus({ ...completed, status })).toBe("stopped");
    }
    for (const change of [
      { result: null },
      { result: { ...completed.result, runId: "different" } },
      { status: "pending" },
      { latestRunId: null },
      { activeRunId: undefined },
      { blocking: undefined },
    ]) {
      expect(externalBriefStatus({ ...completed, ...change })).toBe("unverified");
    }
  });
  it("requires result provenance even when two external sessions reuse a run ID", () => {
    const result = { serverId: "s", threadId: "t", runId: "r" };
    const session = {
      serverId: "s",
      threadId: "t",
      status: "completed",
      blocking: false,
      activeRunId: null,
      latestRunId: "r",
      result,
    };
    for (const change of [{ serverId: "other" }, { threadId: "other" }, { serverId: "" }]) {
      expect(externalBriefStatus({ ...session, ...change })).toBe("unverified");
    }
    expect(externalBriefStatus(session)).toBe("delivered");
  });
  it("only counts confirmed silent successes, never visible bot output or uncertain effects", () => {
    const silent = {
      trigger: "routine",
      status: "completed",
      confirmedSilent: true,
      hasDeliverable: false,
      hasProblem: false,
      messages: [],
    };
    expect(isQuietRoutine(silent)).toBe(true);
    for (const change of [
      { trigger: "user" },
      { status: "failed" },
      { status: "cancelled" },
      { confirmedSilent: false },
      { hasDeliverable: true },
      { hasProblem: true },
      { messages: [{ role: "bot", visible: true }] },
    ]) {
      expect(isQuietRoutine({ ...silent, ...change })).toBe(false);
    }
    expect(isQuietRoutine({ ...silent, messages: [{ role: "bot", visible: false }] })).toBe(true);
  });
  it("keeps only the exact displayed keys and does not mark a late record as seen", () => {
    const before = { report: 5, check: 4 };
    const next = advanceBriefReads(before, ["question", "report"], 6, 4);
    expect(next).toEqual({ question: 6, report: 6, check: 4 });
    expect(Object.hasOwn(next, "late")).toBe(false);
    expect(before).toEqual({ report: 5, check: 4 });
  });
  it("expires old receipts without regressing a surviving receipt on clock skew", () => {
    const before = { old: 3, current: 10 };
    expect(advanceBriefReads(before, ["current"], 9, 4)).toEqual({ current: 10 });
  });
});
