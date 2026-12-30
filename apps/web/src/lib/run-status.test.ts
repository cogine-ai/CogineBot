import type { ProductEvent, Run, ThreadSnapshot } from "@rakazo/contracts";
import { selectRunStatus } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { activeThreadRuns, mergeThreadSnapshot, reduceThreadSnapshot } from "./thread-events";

const now = "2026-01-01T00:00:00.000Z";
const running: Run = {
  id: "run",
  botId: "bot",
  taskId: "task",
  threadId: "thread",
  status: "running",
  trigger: "user",
  routineId: null,
  modelProvider: null,
  modelId: null,
  startedAt: now,
  createdAt: now,
  completedAt: null,
  error: null,
};
const initial: ThreadSnapshot = {
  threadId: running.threadId,
  botId: running.botId,
  cursor: 0,
  olderCursor: null,
  messages: [],
  run: running,
  runActivities: [],
};

function frame(
  seq: number,
  type: ProductEvent["type"],
  payload: ProductEvent["payload"],
  run = running,
): ProductEvent {
  return {
    id: String(seq),
    spaceId: "space",
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    seq,
    type,
    payload,
    createdAt: now,
  };
}

function apply(snapshot: ThreadSnapshot, ...events: ProductEvent[]): ThreadSnapshot {
  return events.reduce((current, event) => reduceThreadSnapshot(current, event)!, snapshot);
}

function status(snapshot: ThreadSnapshot, recovering = false) {
  return selectRunStatus(snapshot, activeThreadRuns(snapshot), recovering);
}

describe("conversation run status", () => {
  it("shows only a validated generation count until the file step ends", () => {
    const snapshot = apply(
      initial,
      frame(1, "run.activity", {
        attempt: 1,
        stepId: 1,
        phase: "start",
        kind: "file",
        object: "draft-18",
      }),
    );
    expect(status(snapshot)).toMatchObject({ kind: "file", generatedKiB: 18 });
    expect(status(snapshot, true)).not.toHaveProperty("generatedKiB");
    expect(
      status(apply(snapshot, frame(2, "run.activity", { attempt: 1, stepId: 1, phase: "end" }))),
    ).not.toHaveProperty("generatedKiB");
    for (const object of ["draft-0", "draft-44x", "draft-private", "draft-9999999999999999999"]) {
      expect(
        status(
          apply(
            initial,
            frame(1, "run.activity", {
              attempt: 1,
              stepId: 1,
              phase: "start",
              kind: "file",
              object,
            }),
          ),
        ),
      ).not.toHaveProperty("generatedKiB");
    }
  });

  it.each([
    ["memorySearch", "memorySearch"],
    ["routineDraft", "routineDraft"],
    ["unknown_tool", "tool"],
    ["constructor", "tool"],
    [undefined, "tool"],
  ])(
    "displays only recognized tool activities on live events and snapshot replay",
    (object, expected) => {
      const snapshot = apply(
        initial,
        frame(1, "run.activity", {
          attempt: 1,
          stepId: 1,
          phase: "start",
          kind: "tool",
          object,
        }),
      );
      expect(status(snapshot)?.kind).toBe(expected);
      expect(status(JSON.parse(JSON.stringify(snapshot)))?.kind).toBe(expected);
      expect(status(snapshot, true)?.kind).toBe("working");
    },
  );

  it("keeps parallel calls matched by step and reports streaming replies", () => {
    const tools = apply(
      initial,
      frame(1, "run.activity", {
        attempt: 1,
        stepId: 1,
        phase: "start",
        kind: "shell",
        object: "echo",
      }),
      frame(2, "run.activity", {
        attempt: 1,
        stepId: 2,
        phase: "start",
        kind: "write_file",
        object: "export.py",
      }),
    );
    expect(status(tools)).toMatchObject({ kind: "write_file" });
    const finished = apply(
      tools,
      frame(3, "run.activity", { attempt: 1, stepId: 2, phase: "end" }),
      frame(4, "run.activity", { attempt: 1, stepId: 2, phase: "start", kind: "tool" }),
    );
    expect(status(finished)).toMatchObject({ kind: "shell" });
    const streaming = apply(
      finished,
      frame(5, "thread.progress", { streaming: true, text: "Here is the result." }),
    );
    expect(status(streaming)?.kind).toBe("replying");
    const newStep = apply(
      streaming,
      frame(6, "run.activity", {
        attempt: 1,
        stepId: 3,
        phase: "start",
        kind: "subagent",
      }),
    );
    expect(status(newStep)?.kind).toBe("subagent");
  });

  it("keeps work status hidden when replaying a reply older than the latest phase", () => {
    const reply = (seq: number) =>
      frame(seq, "thread.message.created", {
        role: "bot",
        messageId: `reply-${seq}`,
        messageSeq: seq,
        blocks: [{ kind: "text", text: "Reply" }],
      });
    const latest = apply(
      { ...initial, olderCursor: 1 },
      frame(2, "run.activity", { attempt: 1, stepId: 1, phase: "start", kind: "shell" }),
      reply(3),
    );
    const replayed = apply(latest, reply(1));
    expect(replayed.messages.some((message) => message.id === "reply-1")).toBe(true);
    expect(status(replayed)).toBeUndefined();
  });

  it("clears activity across pause, resume, and failure", () => {
    const active = apply(
      initial,
      frame(1, "run.activity", { attempt: 1, stepId: 1, phase: "start", kind: "shell" }),
    );
    const waiting = apply(active, frame(2, "run.waiting_input", {}));
    expect(waiting.runActivities).toEqual([]);
    expect(status(waiting)).toBeUndefined();
    const resumed = apply(
      waiting,
      frame(3, "run.started", { trigger: "user" }),
      frame(4, "run.activity", { attempt: 2, stepId: 1, phase: "start", kind: "model" }),
      frame(5, "run.activity", { attempt: 1, stepId: 2, phase: "start", kind: "write_file" }),
    );
    expect(status(resumed)?.kind).toBe("model");
    const failed = apply(resumed, frame(6, "run.failed", { error: "fixture failure" }));
    expect(failed.runActivities).toEqual([]);
    expect(status(failed)).toBeUndefined();
  });

  it("uses a restored snapshot, withdraws specific activity during a disconnect, and rejects stale refreshes", () => {
    const snapshot = apply(
      initial,
      frame(1, "run.activity", {
        attempt: 1,
        stepId: 1,
        phase: "start",
        kind: "shell",
        object: "echo",
      }),
    );
    const restored = mergeThreadSnapshot(null, snapshot);
    expect(status(restored)).toMatchObject({ kind: "shell" });
    expect(status(restored, true)).toMatchObject({ kind: "working" });
    const ended = apply(
      restored,
      frame(2, "run.activity", { attempt: 1, stepId: 1, phase: "end" }),
    );
    expect(status(mergeThreadSnapshot(ended, snapshot))?.kind).toBe("working");
    const replied = apply(
      ended,
      frame(3, "thread.message.created", {
        role: "bot",
        messageId: "reply",
        messageSeq: 1,
        blocks: [{ kind: "text", text: "Done." }],
      }),
    );
    expect(status(replied)).toBeUndefined();
  });

  it("attributes the latest active step to its group member and keeps siblings independent", () => {
    const sibling = { ...running, id: "sibling-run", botId: "sibling-bot" };
    const group = apply(
      { ...initial, groupId: "group", activeRuns: [running, sibling] },
      frame(1, "run.activity", { attempt: 1, stepId: 1, phase: "start", kind: "thinking" }),
      frame(2, "run.activity", { attempt: 1, stepId: 1, phase: "start", kind: "history" }, sibling),
    );
    expect(status(group)).toMatchObject({ kind: "history", run: { botId: sibling.botId } });
    const waiting = apply(group, frame(3, "computer.takeover.requested", {}, sibling));
    expect(status(waiting)).toMatchObject({ kind: "thinking", run: { botId: running.botId } });
  });
});
