import { describe, expect, it, vi } from "vitest";
import {
  dispatchBackgroundJob,
  HISTORY_COMPACT_MAX_ATTEMPTS,
  historyCompactJob,
  historyCompactJobKey,
  messagingDeliverJob,
  parseBackgroundJob,
  routineRetryJob,
  signalPoolDrainJob,
  t3ThreadWatchJob,
} from "./background-jobs.js";
import type { BackgroundJobHandlers } from "./types.js";

function handlers(): BackgroundJobHandlers {
  return {
    "native.source.poll": vi.fn(async () => undefined),
    "native.notion.signal": vi.fn(async () => undefined),
    "native.discord.signal": vi.fn(async () => undefined),
    "native.slack.signal": vi.fn(async () => undefined),
    "native.slack.lifecycle": vi.fn(async () => undefined),
    "run.continue": vi.fn(async () => undefined),
    "routine.wakeup": vi.fn(async () => undefined),
    "routine.retry": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "history.compact": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "t3.thread.watch": vi.fn(async () => undefined),
    "holding.wake": vi.fn(async () => undefined),
    "reminder.check": vi.fn(async () => undefined),
    "signal.pool.drain": vi.fn(async () => undefined),
  };
}

describe("background job contracts", () => {
  it("validates and dispatches messaging.deliver", async () => {
    const target = handlers();
    await dispatchBackgroundJob(target, "messaging.deliver", { runId: "run-1" });
    expect(target["messaging.deliver"]).toHaveBeenCalledWith({ runId: "run-1" });
    expect(messagingDeliverJob("run-1")).toEqual({
      name: "messaging.deliver",
      payload: { runId: "run-1" },
      replaceKey: "messaging.deliver:run-1",
    });
    expect(messagingDeliverJob()).toEqual({
      name: "messaging.deliver",
      payload: {},
      replaceKey: "messaging.deliver:drain",
    });
  });

  it("validates and dispatches a typed job", async () => {
    const target = handlers();
    await dispatchBackgroundJob(target, "routine.wakeup", {
      routineId: "routine-1",
      scheduledFor: "2026-08-15T12:00:00.000Z",
    });
    expect(target["routine.wakeup"]).toHaveBeenCalledWith({
      routineId: "routine-1",
      scheduledFor: "2026-08-15T12:00:00.000Z",
    });
  });

  it("passes the run handoff callback only when an execution is supplied", async () => {
    const target = handlers();
    const execution = { onRunStarted: vi.fn() };
    await dispatchBackgroundJob(target, "run.continue", { runId: "run-a" }, execution);
    expect(target["run.continue"]).toHaveBeenCalledExactlyOnceWith({ runId: "run-a" }, execution);
    await dispatchBackgroundJob(target, "run.continue", { runId: "run-b" });
    expect(vi.mocked(target["run.continue"]).mock.calls[1]).toEqual([{ runId: "run-b" }]);
  });

  it("validates a delayed Routine retry and keys it by the original Run", async () => {
    const target = handlers();
    const availableAt = new Date("2026-08-15T12:12:00.000Z");
    const job = routineRetryJob("failed-run", availableAt);
    expect(job).toEqual({
      name: "routine.retry",
      payload: { runId: "failed-run" },
      availableAt,
      replaceKey: "routine.retry:failed-run",
      keepExisting: true,
    });
    await dispatchBackgroundJob(target, job.name, job.payload);
    expect(target["routine.retry"]).toHaveBeenCalledExactlyOnceWith({ runId: "failed-run" });
    expect(() => parseBackgroundJob("routine.retry", { runId: "" })).toThrow();
  });

  it("rejects unknown names and malformed deliveries", () => {
    expect(() => parseBackgroundJob("unknown", {})).toThrow("Unknown background job");
    expect(() =>
      parseBackgroundJob("routine.wakeup", {
        routineId: "routine-1",
        scheduledFor: "not-a-date",
      }),
    ).toThrow();
    expect(() => parseBackgroundJob("run.continue", { runId: "" })).toThrow();
    expect(() =>
      parseBackgroundJob("computer.control-expire", {
        computerId: "computer-1",
        leaseId: "",
      }),
    ).toThrow();
  });

  it("keys a T3 thread watch by its binding so a new look replaces the waiting one", async () => {
    const target = handlers();
    const availableAt = new Date("2026-12-02T10:00:00.000Z");
    const job = t3ThreadWatchJob({ bindingId: "binding-1" }, availableAt);
    expect(job).toEqual({
      name: "t3.thread.watch",
      payload: { bindingId: "binding-1" },
      replaceKey: "t3.thread.watch:binding-1",
      availableAt,
    });
    await dispatchBackgroundJob(target, job.name, job.payload);
    expect(target["t3.thread.watch"]).toHaveBeenCalledExactlyOnceWith({ bindingId: "binding-1" });
    expect(() => parseBackgroundJob("t3.thread.watch", { bindingId: "" })).toThrow();
  });

  it("only passes a membership and consent revision to a reminder worker", async () => {
    const target = handlers();
    const payload = { memberId: "member", revision: "revision" };
    await dispatchBackgroundJob(target, "reminder.check", payload);
    expect(target["reminder.check"]).toHaveBeenCalledExactlyOnceWith(payload);
    expect(() => parseBackgroundJob("reminder.check", { ...payload, threadId: "other" })).toThrow();
    expect(() => parseBackgroundJob("reminder.check", { memberId: "member" })).toThrow();
  });

  it("keys a signal pool drain job by bot so bursts coalesce cleanly", async () => {
    const target = handlers();
    const availableAt = new Date("2026-12-21T10:00:30.000Z");
    const job = signalPoolDrainJob(
      { botId: "bot-1", spaceId: "space-1", userId: "user-1" },
      availableAt,
    );
    expect(job).toEqual({
      name: "signal.pool.drain",
      payload: { botId: "bot-1", spaceId: "space-1", userId: "user-1" },
      replaceKey: "signal.pool.drain:bot-1",
      availableAt,
    });
    await dispatchBackgroundJob(target, job.name, job.payload);
    expect(target["signal.pool.drain"]).toHaveBeenCalledExactlyOnceWith({
      botId: "bot-1",
      spaceId: "space-1",
      userId: "user-1",
    });
    expect(() =>
      parseBackgroundJob("signal.pool.drain", { botId: "", spaceId: "s", userId: "u" }),
    ).toThrow();
  });

  it("validates and dispatches a control-expiry job", async () => {
    const target = handlers();
    await dispatchBackgroundJob(target, "computer.control-expire", {
      computerId: "computer-1",
      leaseId: "lease-1",
    });
    expect(target["computer.control-expire"]).toHaveBeenCalledWith({
      computerId: "computer-1",
      leaseId: "lease-1",
    });
  });
});

describe("historyCompactJob", () => {
  it("builds a job with a replace key scoped to the thread", () => {
    expect(historyCompactJob("thread-1")).toEqual({
      name: "history.compact",
      payload: { threadId: "thread-1" },
      replaceKey: historyCompactJobKey("thread-1"),
      maxAttempts: HISTORY_COMPACT_MAX_ATTEMPTS,
    });
  });

  it("caps attempts below the queue default so a stuck thread cannot storm", () => {
    expect(HISTORY_COMPACT_MAX_ATTEMPTS).toBeLessThan(25);
  });

  it("keys different threads differently", () => {
    expect(historyCompactJobKey("thread-1")).not.toBe(historyCompactJobKey("thread-2"));
  });
});
