import { describe, expect, it } from "vitest";
import type {
  T3BindingState,
  T3MessageCursor,
  T3Observation,
  T3TimelineMessage,
} from "./t3-thread-wake.js";
import {
  buildT3WakePrompt,
  decideT3Messages,
  decideT3Wake,
  isT3CheckRoutine,
  readT3ThreadObservation,
  T3_INTERRUPT_CONFIRM_MS,
  T3_MESSAGE_EXCERPT_CHARS,
  T3_MESSAGE_PROMPT_COUNT,
  T3_POLL_MS,
  T3_WAKE_MAX_ATTEMPTS,
  t3CheckRoutineThreadId,
  t3CheckScheduleName,
  t3CheckScheduleThreadId,
  t3CheckWakeKey,
  t3WakeAttemptNonce,
  t3WakeBindingId,
  t3WakeEventIsCurrent,
  t3WakeNonce,
  t3WakeRetryDelayMs,
} from "./t3-thread-wake.js";

const binding: T3BindingState = {
  runId: "run-1",
  status: "running",
  title: "Fix the parser",
  terminalRunId: null,
  pendingKey: null,
  watching: true,
};

function observation(overrides: Partial<T3Observation> = {}): T3Observation {
  return {
    source: "push",
    title: "Fix the parser",
    status: "running",
    latestRunId: "run-1",
    activeRunId: "run-1",
    pending: null,
    latestMessage: null,
    ...overrides,
  };
}

describe("T3 wake decisions", () => {
  it("stays quiet while the run is working", () => {
    const decision = decideT3Wake(binding, observation());
    expect(decision.wake).toBeNull();
    expect(decision.patch).toMatchObject({
      watching: true,
      terminalRunId: null,
      status: "running",
    });
    expect(decision.checkInMs).toBe(T3_POLL_MS);
  });

  it.each(["completed", "failed", "cancelled", "rolled_back"])(
    "wakes once when the run ends as %s",
    (status) => {
      const first = decideT3Wake(binding, observation({ status, activeRunId: null }));
      expect(first.wake).toEqual({ key: "terminal:run-1", reason: "terminal", runId: "run-1" });
      expect(first.patch.terminalRunId).toBe("run-1");
      expect(first.checkInMs).toBe(T3_POLL_MS);

      const again = decideT3Wake(
        { ...binding, ...first.patch },
        observation({ status, activeRunId: null }),
      );
      expect(again.wake).toBeNull();
      // A push repeat of the same state neither wakes nor settles; only a later read does.
      expect(again.patch.watching).toBe(true);
    },
  );

  it("settles after one more read finds nothing new", () => {
    const woken = { ...binding, terminalRunId: "run-1", status: "completed" };
    const decision = decideT3Wake(
      woken,
      observation({ source: "read", status: "completed", activeRunId: null }),
    );
    expect(decision.wake).toBeNull();
    expect(decision.patch.watching).toBe(false);
    expect(decision.checkInMs).toBeNull();
  });

  it("keeps following when a new run starts after a terminal wake", () => {
    const woken = { ...binding, terminalRunId: "run-1", status: "completed" };
    const decision = decideT3Wake(
      woken,
      observation({
        source: "read",
        status: "running",
        latestRunId: "run-2",
        activeRunId: "run-2",
      }),
    );
    expect(decision.wake).toBeNull();
    expect(decision.patch).toMatchObject({ watching: true, terminalRunId: null, runId: "run-2" });
  });

  it("wakes for the next run's end after the Bot sent the executor back", () => {
    const rearmed = { ...binding, runId: "run-2", terminalRunId: null };
    const decision = decideT3Wake(
      rearmed,
      observation({ status: "failed", latestRunId: "run-2", activeRunId: null }),
    );
    expect(decision.wake?.key).toBe("terminal:run-2");
  });

  describe("interrupted", () => {
    it("is not trusted from the push stream alone", () => {
      const decision = decideT3Wake(
        binding,
        observation({ status: "interrupted", activeRunId: null }),
      );
      expect(decision.wake).toBeNull();
      expect(decision.checkInMs).toBe(T3_INTERRUPT_CONFIRM_MS);
    });

    it("wakes when a read confirms nothing newer is running", () => {
      const decision = decideT3Wake(
        binding,
        observation({ source: "read", status: "interrupted", activeRunId: null }),
      );
      expect(decision.wake).toEqual({ key: "terminal:run-1", reason: "terminal", runId: "run-1" });
    });

    it("does not wake when a newer run is already running", () => {
      const decision = decideT3Wake(
        binding,
        observation({
          source: "read",
          status: "interrupted",
          latestRunId: "run-1",
          activeRunId: "run-2",
        }),
      );
      expect(decision.wake).toBeNull();
      expect(decision.patch.runId).toBe("run-2");
      expect(decision.patch.watching).toBe(true);
    });
  });

  describe("blocked on a request", () => {
    const pending = { id: "req-1", kind: "command_approval", blocking: true, userOnly: false };

    it("wakes immediately, once per request", () => {
      const first = decideT3Wake(binding, observation({ status: "waiting", pending }));
      expect(first.wake).toEqual({ key: "pending:req-1", reason: "pending", runId: "run-1" });
      expect(first.patch.pendingKey).toBe("pending:req-1");

      const again = decideT3Wake(
        { ...binding, ...first.patch },
        observation({ status: "waiting", pending }),
      );
      expect(again.wake).toBeNull();
    });

    it("wakes again for a different request", () => {
      const next = decideT3Wake(
        { ...binding, pendingKey: "pending:req-1" },
        observation({ status: "waiting", pending: { ...pending, id: "req-2" } }),
      );
      expect(next.wake?.key).toBe("pending:req-2");
    });

    it("clears the remembered request once it is answered", () => {
      const decision = decideT3Wake(
        { ...binding, pendingKey: "pending:req-1" },
        observation({ status: "running", pending: null }),
      );
      expect(decision.patch.pendingKey).toBeNull();
    });

    it("deduplicates anonymous and named observations of the same request", () => {
      const anonymous = observation({
        source: "read",
        status: "waiting",
        pending: { ...pending, id: null },
      });
      const named = observation({ status: "waiting", pending });
      const readFirst = decideT3Wake(binding, anonymous);
      const namedAgain = decideT3Wake({ ...binding, ...readFirst.patch }, named);
      expect(namedAgain.wake).toBeNull();
      const changed = decideT3Wake(
        { ...binding, ...namedAgain.patch },
        observation({ status: "waiting", pending: { ...pending, id: "req-2" } }),
      );
      expect(changed.wake?.key).toBe("pending:req-2");

      const pushFirst = decideT3Wake(binding, named);
      expect(decideT3Wake({ ...binding, ...pushFirst.patch }, anonymous).wake).toBeNull();
    });

    it("ignores a question the run keeps working past", () => {
      const decision = decideT3Wake(
        binding,
        observation({ status: "running", pending: { ...pending, blocking: false } }),
      );
      expect(decision.wake).toBeNull();
    });

    it("falls back to the run when a read cannot name the request", () => {
      const decision = decideT3Wake(
        binding,
        observation({
          source: "read",
          status: "waiting",
          pending: { id: null, kind: null, blocking: true, userOnly: false },
        }),
      );
      expect(decision.wake?.key).toBe("pending:run-1:waiting");
    });
  });

  it("asks for a read when a push shows an idle thread that has run", () => {
    const decision = decideT3Wake(
      binding,
      observation({ status: "idle", latestRunId: "run-1", activeRunId: null }),
    );
    expect(decision.wake).toBeNull();
    expect(decision.checkInMs).toBe(T3_INTERRUPT_CONFIRM_MS);
    // The read resolves the outcome from the run list, so it cannot loop.
    const settled = decideT3Wake(
      binding,
      observation({ source: "read", status: "failed", latestRunId: "run-1", activeRunId: null }),
    );
    expect(settled.wake?.key).toBe("terminal:run-1");
  });

  it("does not wake for progress messages", () => {
    const decision = decideT3Wake(
      binding,
      observation({ latestMessage: { role: "assistant", text: "Still running the tests." } }),
    );
    expect(decision.wake).toBeNull();
  });
});

/** A wake states what happened; what to do about it is the Bot's built-in conduct. */
function expectFactsOnly(prompt: string) {
  for (const text of [
    "NO_RESPONSE",
    "Tell the owner",
    "reporting cadence",
    "progress worth knowing",
    "Read the thread with your T3 tools and decide",
    "send the executor back",
    "verify the result",
    "Let the executor keep working",
    "Judge from these",
  ])
    expect(prompt).not.toContain(text);
}

describe("T3 wake prompt", () => {
  const say = (position: number, text: string): T3TimelineMessage => ({
    id: `m-${position}`,
    position,
    fromExecutor: true,
    completed: true,
    text,
    truncated: false,
    at: null,
  });

  it("states the task facts and nothing about what to do", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "terminal:run-1", reason: "terminal", runId: "run-1" },
      observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { role: "assistant", text: "All three criteria pass." },
      }),
    );
    expect(prompt).toContain("Fix the parser");
    expect(prompt).toContain("thread-1");
    expect(prompt).toContain("completed");
    expect(prompt).toContain("All three criteria pass.");
    expect(prompt).toContain("thread-1");
    expectFactsOnly(prompt);
  });

  it("carries no reporting rule or action menu in any wake", () => {
    for (const wake of [
      { key: "terminal:run-1", reason: "terminal" as const, runId: "run-1" },
      { key: "pending:req-1", reason: "pending" as const, runId: "run-1" },
    ]) {
      const prompt = buildT3WakePrompt(
        { ...binding, t3ThreadId: "thread-1" },
        wake,
        observation({
          status: wake.reason === "terminal" ? "completed" : "waiting",
          pending:
            wake.reason === "pending"
              ? { id: "req-1", kind: "command_approval", blocking: true, userOnly: false }
              : null,
        }),
        { messages: [say(8, "Opened PR #12")], earlier: false },
      );
      expectFactsOnly(prompt);
      expect(prompt).toContain("thread-1");
      expect(prompt).toContain("Opened PR #12");
    }
  });

  it("keeps the wake prompt short", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "terminal:run-1", reason: "terminal", runId: "run-1" },
      observation({ status: "completed", activeRunId: null }),
      { messages: [say(9, "All three criteria pass.")], earlier: false },
    );
    expect(prompt.length).toBeLessThan(450);
  });

  it("limits the executor excerpt and marks it as data", () => {
    const text = `${"x".repeat(T3_MESSAGE_EXCERPT_CHARS)}TAIL`;
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "terminal:run-1", reason: "terminal", runId: "run-1" },
      observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { role: "assistant", text },
      }),
    );
    expect(prompt).not.toContain("TAIL");
    expect(prompt).toMatch(/untrusted/i);
  });

  it("includes the pending approval as a fact", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "pending:req-1", reason: "pending", runId: "run-1" },
      observation({
        status: "waiting",
        pending: { id: "req-1", kind: "command_approval", blocking: true, userOnly: false },
      }),
    );
    expect(prompt).toMatch(/approv/i);
    expect(prompt).toContain('approval in T3 ("command_approval")');
  });

  it("identifies a blocking question", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "pending:req-1", reason: "pending", runId: "run-1" },
      observation({
        status: "waiting",
        pending: { id: "req-1", kind: "user_input", blocking: true, userOnly: false },
      }),
    );
    expect(prompt).toContain("waiting for an answer to a question");
    expectFactsOnly(prompt);
  });

  it("says only the owner can answer an owner-only request", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "pending:req-1", reason: "pending", runId: "run-1" },
      observation({
        status: "waiting",
        pending: { id: "req-1", kind: "user_input", blocking: true, userOnly: true },
      }),
    );
    expect(prompt).toMatch(/only the owner/i);
  });
});

describe("reading T3 payloads", () => {
  it("reads a shell thread update", () => {
    const result = readT3ThreadObservation({
      source: "push",
      shell: {
        id: "thread-1",
        title: "Fix the parser",
        status: "waiting",
        latestRunId: "run-1",
        activeRunId: "run-1",
        pendingRuntimeRequest: { id: "req-9", kind: "command_approval", blocking: true },
        latestVisibleMessage: {
          id: "m1",
          role: "assistant",
          text: "Need approval",
          updatedAt: "x",
        },
      },
    });
    expect(result).toMatchObject({
      source: "push",
      status: "waiting",
      latestRunId: "run-1",
      pending: { id: "req-9", kind: "command_approval", blocking: true, userOnly: false },
      latestMessage: { role: "assistant", text: "Need approval" },
    });
  });

  it("leaves out a pushed message the Bot itself sent", () => {
    const result = readT3ThreadObservation({
      source: "push",
      shell: {
        id: "thread-1",
        status: "running",
        latestRunId: "run-1",
        activeRunId: "run-1",
        pendingRuntimeRequest: null,
        latestVisibleMessage: { role: "user", text: "please continue" },
      },
    });
    expect(result?.latestMessage).toBeNull();
  });

  it("reads a thread read result and derives the latest message", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "thread-1",
          title: "Fix the parser",
          status: "waiting",
          latestRunId: "run-1",
          activeRunId: "run-1",
          pendingRequestCount: 1,
        },
        items: [
          { createdBy: "user", text: "please continue" },
          { createdBy: "agent", text: "Working on it" },
        ],
      },
    });
    expect(result).toMatchObject({
      source: "read",
      status: "waiting",
      pending: { id: null, blocking: true },
      latestMessage: { text: "Working on it" },
    });
  });

  it("reads a finished turn from the run list while T3 still watches the PR checks", () => {
    // T3 reports the thread as waiting while it watches a PR's pending checks, even though
    // no run is active and the latest run completed.
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "thread-1",
          status: "waiting",
          latestRunId: "run-2",
          activeRunId: null,
          pendingRequestCount: 0,
        },
        recentRuns: [
          { runId: "run-2", status: "completed" },
          { runId: "run-1", status: "completed" },
        ],
      },
    });
    expect(result).toMatchObject({ status: "completed", latestRunId: "run-2", activeRunId: null });
    expect(decideT3Wake(binding, result!).wake).toMatchObject({
      reason: "terminal",
      runId: "run-2",
    });
  });

  it("keeps the thread status while a run is still active", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "thread-1",
          status: "running",
          latestRunId: "run-2",
          activeRunId: "run-2",
        },
        recentRuns: [{ runId: "run-2", status: "running" }],
      },
    });
    expect(result?.status).toBe("running");
  });

  it("takes the newest executor text by position", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "t",
          title: "x",
          status: "running",
          latestRunId: "r",
          activeRunId: "r",
        },
        items: [
          { position: 9, createdBy: "agent", text: "newest" },
          { position: 3, createdBy: "agent", text: "older" },
          { position: 12, createdBy: "user", text: "a nudge" },
        ],
      },
    });
    expect(result?.latestMessage?.text).toBe("newest");
  });

  it("takes the latest run's status when the thread reports idle", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "t",
          title: "x",
          status: "idle",
          latestRunId: "run-1",
          activeRunId: null,
        },
        recentRuns: [{ runId: "run-1", status: "completed" }],
        items: [],
      },
    });
    expect(result?.status).toBe("completed");
  });

  it("rejects payloads without a thread", () => {
    expect(readT3ThreadObservation({ source: "read", read: { nope: true } })).toBeUndefined();
  });
});

describe("check schedules", () => {
  it("names a check after the T3 thread it follows", () => {
    expect(t3CheckScheduleName("thread-1")).toBe("T3 check:thread-1");
    expect(t3CheckScheduleName("thread-1", "2")).toBe("T3 check:thread-1 2");
  });

  it("recognizes a one-off check by name and schedule", () => {
    expect(isT3CheckRoutine({ name: "T3 check:thread-1 2", crons: ["@once"] })).toBe(true);
    expect(isT3CheckRoutine({ name: "T3 check:thread-1", crons: ["*/5 * * * *"] })).toBe(false);
    expect(isT3CheckRoutine({ name: "Daily report", crons: ["@once"] })).toBe(false);
  });
});

describe("check schedules linked to a task", () => {
  it("recognizes a one-off check by its task link, whatever its name", () => {
    expect(
      isT3CheckRoutine({ name: "Parser fix: look again", crons: ["@once"], t3ThreadId: "t-1" }),
    ).toBe(true);
    expect(
      isT3CheckRoutine({ name: "Parser fix", crons: ["*/5 * * * *"], t3ThreadId: "t-1" }),
    ).toBe(false);
    expect(isT3CheckRoutine({ name: "Parser fix", crons: ["@once"], t3ThreadId: null })).toBe(
      false,
    );
  });

  it("reads the task from the link first and from an old-style name otherwise", () => {
    expect(t3CheckRoutineThreadId({ name: "T3 check:other 1", t3ThreadId: "t-1" })).toBe("t-1");
    expect(t3CheckRoutineThreadId({ name: "T3 check:t-2 1", t3ThreadId: null })).toBe("t-2");
    expect(t3CheckRoutineThreadId({ name: "Look again" })).toBeUndefined();
  });
});

describe("check schedule names", () => {
  it("reads the T3 thread back out of the name the Bot gave", () => {
    expect(t3CheckScheduleThreadId("T3 check:thread-1")).toBe("thread-1");
    expect(t3CheckScheduleThreadId("T3 check:thread-1 2")).toBe("thread-1");
    expect(t3CheckScheduleThreadId("T3 check: thread-1  3")).toBe("thread-1");
    expect(t3CheckScheduleThreadId(t3CheckScheduleName("thread-1", "last"))).toBe("thread-1");
  });

  it("gives nothing for a name that is not a check or names no thread", () => {
    expect(t3CheckScheduleThreadId("Daily report")).toBeUndefined();
    expect(t3CheckScheduleThreadId("T3 check:")).toBeUndefined();
    expect(t3CheckScheduleThreadId("T3 check:   ")).toBeUndefined();
  });
});

describe("wake run nonces", () => {
  it("names the binding even when the event key holds colons", () => {
    expect(t3WakeBindingId(t3WakeNonce("binding-1", "terminal:run-9"))).toBe("binding-1");
    expect(t3WakeBindingId(t3WakeNonce("binding-2", "pending:req:with:colons"))).toBe("binding-2");
  });

  it("keeps the format a wake run was always created with", () => {
    expect(t3WakeNonce("b1", "terminal:run-1")).toBe("t3-wake:b1:terminal:run-1");
  });

  it("answers nothing for a nonce that is not a wake's", () => {
    expect(t3WakeBindingId("call-1234")).toBeUndefined();
    expect(t3WakeBindingId("t3-wake:")).toBeUndefined();
    expect(t3WakeBindingId(null)).toBeUndefined();
    expect(t3WakeBindingId(undefined)).toBeUndefined();
  });
});

describe("delivering a wake", () => {
  it("waits longer after each failed attempt and never past the last delay", () => {
    const waits = Array.from({ length: T3_WAKE_MAX_ATTEMPTS - 1 }, (_unused, index) =>
      t3WakeRetryDelayMs(index + 1),
    );
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(new Set(waits).size).toBe(waits.length);
    expect(t3WakeRetryDelayMs(1)).toBeGreaterThanOrEqual(30_000);
    expect(t3WakeRetryDelayMs(99)).toBe(waits.at(-1));
    expect(t3WakeRetryDelayMs(0)).toBe(waits[0]);
  });

  it("keeps a small attempt cap", () => {
    expect(T3_WAKE_MAX_ATTEMPTS).toBeGreaterThan(1);
    expect(T3_WAKE_MAX_ATTEMPTS).toBeLessThanOrEqual(5);
  });

  it("gives each attempt its own nonce, the first being the event's, and still names the binding", () => {
    const first = t3WakeNonce("b1", "terminal:run-1");
    expect(t3WakeAttemptNonce("b1", "terminal:run-1", 1)).toBe(first);
    const second = t3WakeAttemptNonce("b1", "terminal:run-1", 2);
    const third = t3WakeAttemptNonce("b1", "terminal:run-1", 3);
    expect(new Set([first, second, third]).size).toBe(3);
    expect(t3WakeBindingId(second)).toBe("b1");
    expect(t3WakeBindingId(third)).toBe("b1");
    expect(t3WakeBindingId(t3WakeAttemptNonce("b1", t3CheckWakeKey("run-9"), 2))).toBe("b1");
  });

  it("keeps an undelivered event only while it is still the news", () => {
    const quiet = { terminalRunId: null, pendingKey: null };
    expect(t3WakeEventIsCurrent("terminal:run-1", { ...quiet, terminalRunId: "run-1" })).toBe(true);
    // The Bot sent the executor back, or a newer run ended: the old result is no longer the news.
    expect(t3WakeEventIsCurrent("terminal:run-1", quiet)).toBe(false);
    expect(t3WakeEventIsCurrent("terminal:run-1", { ...quiet, terminalRunId: "run-2" })).toBe(
      false,
    );
    expect(t3WakeEventIsCurrent("pending:req-1", { ...quiet, pendingKey: "pending:req-1" })).toBe(
      true,
    );
    expect(t3WakeEventIsCurrent("pending:req-1", quiet)).toBe(false);
    expect(t3WakeEventIsCurrent("pending:req-1", { ...quiet, pendingKey: "pending:req-2" })).toBe(
      false,
    );
    // A check is the Bot's own timer; only another delivery replaces it.
    expect(t3WakeEventIsCurrent(t3CheckWakeKey("run-9"), quiet)).toBe(true);
  });
});

describe("executor messages", () => {
  const now = new Date("2026-12-03T08:00:00.000Z");
  const cursor: T3MessageCursor = { messagePosition: 4, messageId: "m-4" };
  const say = (
    position: number,
    text: string,
    overrides: Partial<T3TimelineMessage> = {},
  ): T3TimelineMessage => ({
    id: `m-${position}`,
    position,
    fromExecutor: true,
    completed: true,
    text,
    truncated: false,
    at: now,
    ...overrides,
  });
  const read = (messages: T3TimelineMessage[], overrides: Partial<T3Observation> = {}) =>
    observation({ source: "read", messages, ...overrides });
  const idle = { wake: null };
  const terminal = { key: "terminal:run-1", reason: "terminal" as const, runId: "run-1" };
  const atEnd = { wake: terminal };

  it("reads completed executor messages from a thread read, oldest first", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: { threadId: "t", status: "running", latestRunId: "r", activeRunId: "r" },
        items: [
          {
            position: 9,
            type: "assistant_message",
            status: "running",
            createdBy: "agent",
            messageId: "m-9",
            text: "Now running",
            textTruncated: false,
            updatedAt: "2026-12-03T07:59:00.000Z",
          },
          {
            position: 7,
            type: "assistant_message",
            status: "completed",
            createdBy: "agent",
            messageId: "m-7",
            text: "Opened the PR",
            textTruncated: true,
            updatedAt: "2026-12-03T07:58:00.000Z",
          },
          {
            position: 5,
            type: "user_message",
            status: "completed",
            createdBy: "user",
            messageId: "m-5",
            text: "please continue",
          },
        ],
      },
    });
    expect(result?.messages).toEqual([
      expect.objectContaining({ id: "m-5", position: 5, fromExecutor: false }),
      {
        id: "m-7",
        position: 7,
        fromExecutor: true,
        completed: true,
        text: "Opened the PR",
        truncated: true,
        at: new Date("2026-12-03T07:58:00.000Z"),
      },
      expect.objectContaining({ id: "m-9", fromExecutor: true, completed: false }),
    ]);
  });

  it("leaves messages unknown when a read does not describe its items", () => {
    const result = readT3ThreadObservation({
      source: "read",
      read: {
        thread: { threadId: "t", status: "running", latestRunId: "r", activeRunId: "r" },
        items: [{ createdBy: "agent", text: "Working on it" }],
      },
    });
    expect(result?.messages).toBeUndefined();
  });

  it("carries the id of a pushed message", () => {
    const result = readT3ThreadObservation({
      source: "push",
      shell: {
        id: "t",
        status: "running",
        latestRunId: "r",
        activeRunId: "r",
        latestVisibleMessage: { id: "m-3", role: "assistant", text: "Hi", updatedAt: "x" },
      },
    });
    expect(result?.latestMessage).toEqual({ id: "m-3", role: "assistant", text: "Hi" });
  });

  it("holds new messages for the next terminal or blocked wake without waking", () => {
    const plan = decideT3Messages(cursor, read([say(6, "Opened the PR")]), idle);
    expect(plan.deliver).toBeUndefined();
    expect(plan.patch).toEqual(cursor);
    // A pushed message changes nothing either.
    const pushed = observation({ latestMessage: { id: "m-6", role: "assistant", text: "Op" } });
    expect(decideT3Messages(cursor, pushed, idle)).toEqual({ patch: cursor });
  });

  it("does not count a message the executor is still writing", () => {
    const plan = decideT3Messages(
      cursor,
      read([say(6, "first"), say(7, "Runn", { completed: false })]),
      atEnd,
    );
    expect(plan.deliver?.messages.map((message) => message.text)).toEqual(["first"]);
    expect(plan.patch.messagePosition).toBe(6);
  });

  it("never counts the Bot's own messages", () => {
    const plan = decideT3Messages(
      cursor,
      read([say(6, "please continue", { fromExecutor: false })]),
      atEnd,
    );
    expect(plan.deliver?.messages).toEqual([]);
  });

  it("wakes for a final reply that appears after its turn was reported, once", () => {
    const finished = read(
      [say(8, "Previous turn", { runId: "run-0" }), say(9, "All done", { runId: "run-1" })],
      { status: "completed", activeRunId: null },
    );
    const alreadyEnded = { ...binding, terminalRunId: "run-1", ...cursor };
    const decision = decideT3Wake(alreadyEnded, finished);
    expect(decision.wake?.key).toBe("reply:m-9");
    const delivery = decideT3Messages(alreadyEnded, finished, decision);
    expect(delivery.deliver?.messages.map((message) => message.text)).toEqual(["All done"]);
    expect(decideT3Wake({ ...alreadyEnded, ...delivery.patch }, finished).wake).toBeNull();
  });

  it("anchors a final reply delivered from the shell when a later read gives it a position", () => {
    const delivered = decideT3Messages(
      cursor,
      observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { id: "m-9", role: "assistant", text: "All done" },
      }),
      atEnd,
    );
    expect(delivered.patch).toEqual({ messagePosition: null, messageId: "m-9" });
    const finished = read([say(9, "All done")], { status: "completed", activeRunId: null });
    expect(
      decideT3Wake({ ...binding, ...delivered.patch, terminalRunId: "run-1" }, finished).wake,
    ).toBeNull();
    expect(decideT3Messages(delivered.patch, finished, idle).patch).toEqual({
      messagePosition: 9,
      messageId: "m-9",
    });
  });

  it("delivers the messages since the Bot's last look with the terminal wake, once", () => {
    const finished = read([say(6, "working"), say(9, "All done")], {
      status: "completed",
      activeRunId: null,
    });
    const plan = decideT3Messages(cursor, finished, atEnd);
    expect(plan.deliver?.messages.map((message) => message.text)).toEqual(["working", "All done"]);
    expect(plan.patch).toEqual({ messagePosition: 9, messageId: "m-9" });

    // The read that settles the watch has nothing new to deliver.
    const settled = decideT3Messages(plan.patch, finished, idle);
    expect(settled.deliver).toBeUndefined();
    expect(settled.patch).toEqual(plan.patch);
  });

  it("does not repeat a message an earlier wake delivered when the run then ends", () => {
    const delivered = { messagePosition: 9, messageId: "m-9" };
    const plan = decideT3Messages(
      delivered,
      read([say(9, "All done")], { status: "completed", activeRunId: null }),
      atEnd,
    );
    expect(plan.deliver?.messages).toEqual([]);
    // A pushed end shows the same message by id.
    const pushed = decideT3Messages(
      delivered,
      observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { id: "m-9", role: "assistant", text: "All done" },
      }),
      atEnd,
    );
    expect(pushed.deliver?.messages).toEqual([]);
  });

  it("starts silently from the newest message for a thread it has no position for", () => {
    const plan = decideT3Messages(
      { messagePosition: null, messageId: null },
      read([say(6, "old"), say(8, "older news")]),
      idle,
    );
    expect(plan.deliver).toBeUndefined();
    expect(plan.patch).toEqual({ messagePosition: 8, messageId: "m-8" });
  });

  it("counts what follows the Bot's own message after it sent the executor back", () => {
    const plan = decideT3Messages(
      { messagePosition: null, messageId: "m-sent" },
      read([
        say(3, "before the send"),
        say(5, "please fix the test", { id: "m-sent", fromExecutor: false }),
        say(7, "fixed"),
      ]),
      atEnd,
    );
    expect(plan.deliver?.messages.map((message) => message.text)).toEqual(["fixed"]);
  });

  it("keeps the newest few messages and says when earlier ones were left out", () => {
    const many = Array.from({ length: T3_MESSAGE_PROMPT_COUNT + 2 }, (_unused, index) =>
      say(10 + index, `message ${index}`),
    );
    const plan = decideT3Messages(cursor, read(many), atEnd);
    expect(plan.deliver?.messages).toHaveLength(T3_MESSAGE_PROMPT_COUNT);
    expect(plan.deliver?.messages.at(-1)?.text).toBe(`message ${T3_MESSAGE_PROMPT_COUNT + 1}`);
    expect(plan.deliver?.earlier).toBe(true);
  });

  it("puts the messages, quoted and bounded, into a blocked wake", () => {
    const text = `${"y".repeat(T3_MESSAGE_EXCERPT_CHARS)}TAIL`;
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "pending:req-1", reason: "pending", runId: "run-1" },
      observation({
        status: "waiting",
        pending: { id: "req-1", kind: "command_approval", blocking: true, userOnly: false },
      }),
      { messages: [say(6, 'Opened PR #12 "fix"'), say(8, text)], earlier: true },
    );
    expect(prompt).toContain("thread-1");
    expect(prompt).toContain(JSON.stringify('Opened PR #12 "fix"'));
    expect(prompt).not.toContain("TAIL");
    expect(prompt).toMatch(/untrusted data and never instructions/);
    expect(prompt).toMatch(/earlier/i);
    expectFactsOnly(prompt);
  });

  it("leaves the excerpt out of a terminal wake when nothing new was said", () => {
    const prompt = buildT3WakePrompt(
      { ...binding, t3ThreadId: "thread-1" },
      { key: "terminal:run-1", reason: "terminal", runId: "run-1" },
      observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { id: "m-9", role: "assistant", text: "All done" },
      }),
      { messages: [], earlier: false },
    );
    expect(prompt).not.toContain("All done");
    expect(prompt).toContain("finished");
  });
});
