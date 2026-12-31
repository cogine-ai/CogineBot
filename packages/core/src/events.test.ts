import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  appendTextSegment,
  appendToolCallSegment,
  appendToolStep,
  containsSecret,
  createStreamingRedactor,
  endsSentence,
  humanizeToolName,
  isRunTerminalEvent,
  liveNarrationStatusLine,
  normalizeResponseStreamingPreference,
  projectMessages,
  reduceLiveMessageBlocks,
  responseStreamingEnabled,
  runFailureError,
  sanitizeJsonValue,
  sanitizeUtf16ForJson,
  stripLiveStreamingProgress,
  trackToolCallStreak,
  trackToolNameStreak,
  withLiveStreamingProgress,
  withToolStepOutcomes,
  workToolLabel,
} from "./events.js";

describe("tool step outcomes", () => {
  it("keeps completion and stopping separate across grouped calls and narration", () => {
    const segments: MessageBlock[] = [
      { kind: "steps", steps: [{ label: "Shell", count: 3 }] },
      { kind: "text", text: "Saved the first file." },
      { kind: "steps", steps: [{ label: "Write file", count: 1 }] },
    ];
    expect(
      withToolStepOutcomes(segments, [
        { label: "Shell", outcome: "succeeded" },
        { label: "Shell", outcome: "failed" },
        { label: "Shell", outcome: "stopped" },
        { label: "Write file", outcome: undefined },
      ]),
    ).toEqual([
      {
        kind: "steps",
        steps: [{ label: "Shell", count: 3, outcomes: { succeeded: 1, failed: 1, stopped: 1 } }],
      },
      segments[1],
      segments[2],
    ]);
    expect(segments[0]).not.toHaveProperty("steps.0.outcomes");
  });

  it("does not assign new outcomes to unmatched restored calls", () => {
    const segments: MessageBlock[] = [
      { kind: "steps", steps: [{ label: "Shell", count: 2, outcomes: { succeeded: 1 } }] },
    ];
    expect(withToolStepOutcomes(segments, [{ label: "Shell", outcome: "succeeded" }])).toEqual(
      segments,
    );
    expect(
      withToolStepOutcomes(segments, [
        { label: "Shell", outcome: "succeeded" },
        { label: "Write file", outcome: "succeeded" },
      ]),
    ).toEqual(segments);
  });

  it("updates known outcomes without treating still-pending calls as successful", () => {
    const segments: MessageBlock[] = [
      { kind: "steps", steps: [{ label: "Shell", count: 2, outcomes: { succeeded: 2 } }] },
    ];
    const result = withToolStepOutcomes(segments, [
      { label: "Shell", outcome: "succeeded" },
      { label: "Shell", outcome: undefined },
    ]);
    expect(result[0]).toHaveProperty("steps.0.outcomes", { succeeded: 1 });
    expect(
      appendToolStep((result[0] as Extract<MessageBlock, { kind: "steps" }>).steps, "shell"),
    ).toEqual([{ label: "Shell", count: 3, outcomes: { succeeded: 1 } }]);
  });
});

describe("containsSecret", () => {
  it("detects secrets that JSON escaping changes", () => {
    expect(containsSecret({ 'api"key': { nested: 'api"key' } }, ['api"key'])).toBe(true);
    expect(containsSecret({ nested: ["line\nbreak"] }, ["line\nbreak"])).toBe(true);
  });

  it("does not confuse escaped text with the original control character", () => {
    expect(containsSecret({ value: "literal\\ntext" }, ["\n"])).toBe(false);
  });
});

describe("isRunTerminalEvent", () => {
  it("recognizes every terminal run outcome", () => {
    expect(isRunTerminalEvent({ type: "run.completed" })).toBe(true);
    expect(isRunTerminalEvent({ type: "run.failed" })).toBe(true);
    expect(isRunTerminalEvent({ type: "run.cancelled" })).toBe(true);
    expect(isRunTerminalEvent({ type: "run.waiting_input" })).toBe(false);
  });
});

describe("response streaming preference", () => {
  it("enables streaming only for an explicit on value", () => {
    expect(normalizeResponseStreamingPreference("on")).toBe("on");
    expect(normalizeResponseStreamingPreference(" ON ")).toBe("on");
    expect(normalizeResponseStreamingPreference("off")).toBe("off");
    expect(normalizeResponseStreamingPreference(" OFF ")).toBe("off");
    expect(normalizeResponseStreamingPreference("")).toBe("off");
    expect(normalizeResponseStreamingPreference(null)).toBe("off");
    expect(normalizeResponseStreamingPreference("maybe")).toBe("off");
    expect(responseStreamingEnabled()).toBe(false);
    expect(responseStreamingEnabled("off")).toBe(false);
    expect(responseStreamingEnabled("on")).toBe(true);
  });

  it("strips live token bubbles and leaves tool activity", () => {
    const messages = [
      {
        id: "m1",
        blocks: [{ kind: "text" as const, text: "hi" }],
      },
      {
        id: "progress:run-1",
        blocks: [{ kind: "progress" as const, text: "Lisbon" }],
      },
      {
        id: "progress:run-2",
        blocks: [
          { kind: "progress" as const, text: "partial" },
          { kind: "steps" as const, steps: [{ label: "Shell", count: 1 }] },
        ],
      },
      {
        id: "progress:run-3",
        blocks: [{ kind: "progress" as const, text: "Using browser", activity: true as const }],
      },
    ];
    expect(stripLiveStreamingProgress(messages)).toEqual([
      messages[0],
      {
        id: "progress:run-2",
        blocks: [{ kind: "steps" as const, steps: [{ label: "Shell", count: 1 }] }],
      },
      messages[3],
    ]);
  });

  it("strips flushed narration text from synthetic progress messages", () => {
    const durable = {
      id: "m-final",
      blocks: [{ kind: "text" as const, text: "Lisbon is the capital of Portugal." }],
    };
    const live = {
      id: "progress:run-1",
      blocks: [
        { kind: "text" as const, text: "I'm checking that now." },
        { kind: "steps" as const, steps: [{ label: "Browser", count: 1 }] },
        { kind: "progress" as const, text: "Lisbon is the cap" },
      ],
    };
    expect(stripLiveStreamingProgress([durable, live])).toEqual([
      durable,
      {
        id: "progress:run-1",
        blocks: [{ kind: "steps" as const, steps: [{ label: "Browser", count: 1 }] }],
      },
    ]);
  });

  it("returns the same snapshot when streaming is on or there is nothing to strip", () => {
    const snapshot = {
      messages: [{ id: "m1", blocks: [{ kind: "text" as const, text: "done" }] }],
    };
    expect(withLiveStreamingProgress(snapshot, true)).toBe(snapshot);
    expect(withLiveStreamingProgress(snapshot, false)).toBe(snapshot);
    expect(withLiveStreamingProgress(null, false)).toBeNull();
  });
});

describe("reduceLiveMessageBlocks", () => {
  it("preserves structured live activity markers", () => {
    expect(
      reduceLiveMessageBlocks([], {
        type: "progress",
        payload: { text: "Using browser", activity: true },
      }),
    ).toEqual([{ kind: "progress", text: "Using browser", activity: true }]);
  });

  it("resets streamed narration, keeps tools, and replaces the short status when the reply streams", () => {
    const status = {
      kind: "progress",
      text: "Checking the totals.",
      activity: true,
      narrationStatus: true,
    } as const;
    const blocks = reduceLiveMessageBlocks(
      [
        { kind: "text", text: "Earlier streamed text" },
        { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
        { kind: "progress", text: "One moment", pendingToolNames: ["browser"] },
      ],
      {
        type: "progress",
        payload: { text: status.text, reset: true, activity: true, narrationStatus: true },
      },
    );
    const steps = {
      kind: "steps",
      steps: [
        { label: "Shell", count: 1 },
        { label: "Browser", count: 1 },
      ],
    };
    expect(blocks).toEqual([steps, status]);

    const duringTool = reduceLiveMessageBlocks(blocks, { type: "tool", name: "browser" });
    const duringSteps = {
      kind: "steps",
      steps: [
        { label: "Shell", count: 1 },
        { label: "Browser", count: 2 },
      ],
    };
    expect(duringTool).toEqual([duringSteps, status]);
    expect(
      reduceLiveMessageBlocks(duringTool, {
        type: "progress",
        payload: { text: "Using shell", activity: true },
      }),
    ).toEqual(duringTool);
    expect(
      reduceLiveMessageBlocks(duringTool, {
        type: "progress",
        payload: { delta: "Done", streaming: true },
      }),
    ).toEqual([duringSteps, { kind: "progress", text: "Done" }]);
  });

  it("projects the newest active Run's short status even when reply streaming is disabled", () => {
    const status = {
      id: "progress:run-1",
      blocks: [
        { kind: "progress", text: "Checking the totals.", activity: true, narrationStatus: true },
      ],
    } as const;
    const ordinaryTool = {
      id: "progress:run-2",
      blocks: [{ kind: "progress", text: "Using shell", activity: true }],
    } as const;

    const snapshot = withLiveStreamingProgress({ messages: [status, ordinaryTool] }, false);
    expect(liveNarrationStatusLine(snapshot!.messages, ["run-1"])).toBe(status.blocks[0].text);
    expect(liveNarrationStatusLine(snapshot!.messages, ["run-1", "run-2"])).toBeUndefined();
    expect(liveNarrationStatusLine(snapshot!.messages, ["run-2"])).toBeUndefined();
    expect(liveNarrationStatusLine([{ ...status, id: "durable" }], ["run-1"])).toBeUndefined();
  });

  it("replaces punctuated activity text with its tool step", () => {
    const activity = reduceLiveMessageBlocks([], {
      type: "progress",
      payload: { text: "Running: echo done.", activity: true },
    });

    expect(reduceLiveMessageBlocks(activity, { type: "tool", name: "shell" })).toEqual([
      { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
    ]);
  });
});

describe("runFailureError", () => {
  it("preserves full diagnostic text only for an explicit details consumer", () => {
    const details = `  ${"x".repeat(500)}  `;
    const event = { type: "run.failed", payload: { error: details } };
    expect(runFailureError(event, { preserveDetails: true })).toBe("x".repeat(500));
    expect(runFailureError(event)).toBe(`${"x".repeat(300)}…`);
    expect(
      runFailureError(
        { type: "run.completed", payload: { error: details } },
        { preserveDetails: true },
      ),
    ).toBeNull();
  });

  it("returns the error only for run.failed with a real message", () => {
    expect(runFailureError({ type: "run.failed", payload: { error: "provider missing" } })).toBe(
      "provider missing",
    );
    expect(runFailureError({ type: "run.failed", payload: {} })).toBeNull();
    expect(runFailureError({ type: "run.failed", payload: { error: "   " } })).toBeNull();
    expect(runFailureError({ type: "run.failed", payload: { error: 42 } })).toBeNull();
    expect(runFailureError({ type: "run.failed" })).toBeNull();
    expect(runFailureError({ type: "run.completed", payload: { error: "nope" } })).toBeNull();
    expect(runFailureError({ type: "run.cancelled", payload: { error: "nope" } })).toBeNull();
  });

  it("trims surrounding space and clamps a runaway message", () => {
    expect(runFailureError({ type: "run.failed", payload: { error: "  spaced  " } })).toBe(
      "spaced",
    );
    const long = runFailureError({ type: "run.failed", payload: { error: "x".repeat(400) } });
    expect(long).toHaveLength(301);
    expect(long?.endsWith("…")).toBe(true);
  });
});

describe("projectMessages", () => {
  it("replays durable messages and trailing live tokens from progress events", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.message.created",
        payload: { messageId: "m1", role: "user", blocks: [{ kind: "text", text: "hi" }] },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "Lis", streaming: true },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        seq: 2,
        type: "thread.progress",
        runId: "r1",
        payload: { delta: "bon", streaming: true },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.blocks[0]).toEqual({ kind: "text", text: "hi" });
    expect(messages[1]?.blocks[0]).toEqual({ kind: "progress", text: "Lisbon" });
  });

  it("drops streaming tokens once the completed message is durable", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "Lisbon", streaming: true },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "thread.message.created",
        runId: "r1",
        payload: { messageId: "m2", role: "bot", blocks: [{ kind: "text", text: "Lisbon" }] },
        createdAt: "2026-01-01T00:00:03.000Z",
      },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.blocks[0]).toEqual({ kind: "text", text: "Lisbon" });
  });

  it("keeps live subagent cards until a durable subagent message arrives", () => {
    const live = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.subagent",
        runId: "r1",
        payload: {
          agentId: "a1",
          name: "helper",
          task: "summarize",
          status: "running",
          progress: "working…",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ]);
    expect(live).toHaveLength(1);
    expect(live[0]?.blocks[0]).toMatchObject({
      kind: "subagent",
      name: "helper",
      status: "running",
    });

    const durable = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.subagent",
        runId: "r1",
        payload: {
          agentId: "a1",
          name: "helper",
          task: "summarize",
          status: "running",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "thread.message.created",
        runId: "r1",
        payload: {
          messageId: "m1",
          role: "bot",
          blocks: [
            {
              kind: "subagent",
              agentId: "a1",
              name: "helper",
              task: "summarize",
              status: "completed",
              result: "ok",
            },
          ],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(durable).toHaveLength(1);
    expect(durable[0]?.blocks[0]).toMatchObject({ status: "completed", result: "ok" });
  });

  it("drops prior history when a later clear event is replayed", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.message.created",
        payload: { messageId: "m1", role: "user", blocks: [{ kind: "text", text: "old" }] },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "draft" },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        seq: 2,
        type: "thread.cleared",
        payload: {},
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(messages).toEqual([]);
  });

  it("collapses repeated tool calls into one step with a count", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "SLACK_FETCH_CONVERSATION_HISTORY" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "SLACK_FETCH_CONVERSATION_HISTORY" },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        seq: 2,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "SLACK_FIND_CHANNELS" },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.blocks[0]).toEqual({
      kind: "steps",
      steps: [
        { label: "Slack fetch conversation history", count: 2 },
        { label: "Slack find channels", count: 1 },
      ],
    });
  });

  it("holds a tool call that lands mid-sentence until the sentence completes", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "Let me check Slack ", streaming: true },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "SLACK_FIND_CHANNELS" },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        seq: 2,
        type: "thread.progress",
        runId: "r1",
        payload: { delta: "for a broad search.", streaming: true },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(messages).toHaveLength(1);
    // The sentence only finishes once "for a broad search." streams in, so the completed
    // sentence and the held-back tool call appear together, in that order.
    expect(messages[0]?.blocks).toEqual([
      { kind: "text", text: "Let me check Slack for a broad search." },
      { kind: "steps", steps: [{ label: "Slack find channels", count: 1 }] },
    ]);
  });

  it("places a tool before response text when no narration preceded it", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "shell" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "The check passed.", streaming: true },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ]);
    expect(messages[0]?.blocks).toEqual([
      { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
      { kind: "progress", text: "The check passed." },
    ]);
  });

  it("keeps a tool call hidden while narration keeps streaming with no sentence end", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "Let me check what I have ", streaming: true },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "shell" },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        seq: 2,
        type: "thread.progress",
        runId: "r1",
        payload: { delta: "locally and try the GitHub API", streaming: true },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ]);
    expect(messages).toHaveLength(1);
    // No sentence terminator has streamed in yet, so the "Shell" call stays hidden and
    // everything so far renders as one continuous progress tail.
    expect(messages[0]?.blocks).toEqual([
      {
        kind: "progress",
        text: "Let me check what I have locally and try the GitHub API",
        pendingToolNames: ["shell"],
      },
    ]);
  });

  it("keeps interleaved group runs and their tool calls isolated", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        botId: "bot-a",
        seq: 0,
        type: "thread.progress",
        runId: "r1",
        payload: { text: "Alpha " },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        botId: "bot-b",
        seq: 1,
        type: "thread.progress",
        runId: "r2",
        payload: { text: "Beta." },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "e3",
        threadId: "t1",
        botId: "bot-a",
        seq: 2,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "shell" },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
      {
        id: "e4",
        threadId: "t1",
        botId: "bot-b",
        seq: 3,
        type: "agent.tool.called",
        runId: "r2",
        payload: { name: "read_file" },
        createdAt: "2026-01-01T00:00:03.000Z",
      },
      {
        id: "e5",
        threadId: "t1",
        botId: "bot-a",
        seq: 4,
        type: "thread.progress",
        runId: "r1",
        payload: { delta: "done." },
        createdAt: "2026-01-01T00:00:04.000Z",
      },
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        id: "progress:r1",
        botId: "bot-a",
        blocks: [
          { kind: "text", text: "Alpha done." },
          { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
        ],
      }),
      expect.objectContaining({
        id: "progress:r2",
        botId: "bot-b",
        blocks: [
          { kind: "text", text: "Beta." },
          { kind: "steps", steps: [{ label: "Read file", count: 1 }] },
        ],
      }),
    ]);
  });

  it("clears the live step trail once the run ends", () => {
    const messages = projectMessages([
      {
        id: "e1",
        threadId: "t1",
        seq: 0,
        type: "agent.tool.called",
        runId: "r1",
        payload: { name: "SLACK_FIND_CHANNELS" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "e2",
        threadId: "t1",
        seq: 1,
        type: "run.cancelled",
        runId: "r1",
        payload: {},
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ]);
    expect(messages).toHaveLength(0);
  });
});

describe("humanizeToolName", () => {
  it("turns a Composio-style constant into a readable label", () => {
    expect(humanizeToolName("SLACK_FIND_CHANNELS")).toBe("Slack find channels");
  });

  it("turns a lowercase builtin tool name into a readable label", () => {
    expect(humanizeToolName("request_takeover")).toBe("Request takeover");
  });
});

describe("appendToolStep", () => {
  it("starts a new step for the first call", () => {
    expect(appendToolStep([], "SLACK_FIND_CHANNELS")).toEqual([
      { label: "Slack find channels", count: 1 },
    ]);
  });

  it("increments the count when the same tool fires again in a row", () => {
    const first = appendToolStep([], "SLACK_FIND_CHANNELS");
    expect(appendToolStep(first, "SLACK_FIND_CHANNELS")).toEqual([
      { label: "Slack find channels", count: 2 },
    ]);
  });

  it("appends a new step when a different tool fires", () => {
    const first = appendToolStep([], "SLACK_FIND_CHANNELS");
    expect(appendToolStep(first, "SLACK_FETCH_CONVERSATION_HISTORY")).toEqual([
      { label: "Slack find channels", count: 1 },
      { label: "Slack fetch conversation history", count: 1 },
    ]);
  });
});

describe("trackToolCallStreak", () => {
  it("starts a streak of 1 for the first call", () => {
    expect(
      trackToolCallStreak({ key: undefined, count: 0 }, "SLACK_FIND_CHANNELS", { cursor: "a" }),
    ).toEqual({
      key: 'SLACK_FIND_CHANNELS:{"cursor":"a"}',
      count: 1,
      shape: 'SLACK_FIND_CHANNELS:{"cursor":"a"}',
      shapeCount: 1,
    });
  });

  it("increments the count when the same tool and args repeat", () => {
    const first = trackToolCallStreak({ key: undefined, count: 0 }, "SLACK_FIND_CHANNELS", {
      cursor: "a",
    });
    expect(trackToolCallStreak(first, "SLACK_FIND_CHANNELS", { cursor: "a" })).toEqual({
      key: 'SLACK_FIND_CHANNELS:{"cursor":"a"}',
      count: 2,
      shape: 'SLACK_FIND_CHANNELS:{"cursor":"a"}',
      shapeCount: 2,
    });
  });

  it("resets the streak when the same tool is called with different args", () => {
    const first = trackToolCallStreak({ key: undefined, count: 0 }, "SLACK_FIND_CHANNELS", {
      cursor: "a",
    });
    expect(trackToolCallStreak(first, "SLACK_FIND_CHANNELS", { cursor: "b" })).toEqual({
      key: 'SLACK_FIND_CHANNELS:{"cursor":"b"}',
      count: 1,
      shape: 'SLACK_FIND_CHANNELS:{"cursor":"b"}',
      shapeCount: 1,
    });
  });

  it("resets the streak when a different tool is called", () => {
    const first = trackToolCallStreak({ key: undefined, count: 0 }, "SLACK_FIND_CHANNELS", {
      cursor: "a",
    });
    expect(trackToolCallStreak(first, "SLACK_FETCH_CONVERSATION_HISTORY", { cursor: "a" })).toEqual(
      {
        key: 'SLACK_FETCH_CONVERSATION_HISTORY:{"cursor":"a"}',
        count: 1,
        shape: 'SLACK_FETCH_CONVERSATION_HISTORY:{"cursor":"a"}',
        shapeCount: 1,
      },
    );
  });

  it("counts calls whose text arguments differ only by digits as one similar streak", () => {
    let streak = trackToolCallStreak({ key: undefined, count: 0 }, "shell", {
      command: "echo noop-1",
    });
    streak = trackToolCallStreak(streak, "shell", { command: "echo noop-22" });
    expect(streak).toEqual({
      key: 'shell:{"command":"echo noop-22"}',
      count: 1,
      shape: 'shell:{"command":"echo noop-#"}',
      shapeCount: 2,
    });
    streak = trackToolCallStreak(streak, "shell", { command: "echo other-3" });
    expect(streak).toEqual({
      key: 'shell:{"command":"echo other-3"}',
      count: 1,
      shape: 'shell:{"command":"echo other-#"}',
      shapeCount: 1,
    });
  });

  it("does not blank numbers that are not part of a text argument", () => {
    let streak = trackToolCallStreak({ key: undefined, count: 0 }, "read_file", { offset: 1 });
    streak = trackToolCallStreak(streak, "read_file", { offset: 2 });
    expect(streak).toEqual({
      key: 'read_file:{"offset":2}',
      count: 1,
      shape: 'read_file:{"offset":2}',
      shapeCount: 1,
    });
  });
});

describe("trackToolNameStreak", () => {
  it("starts a streak of 1 for the first call", () => {
    expect(trackToolNameStreak({ name: undefined, count: 0 }, "shell")).toEqual({
      name: "shell",
      count: 1,
    });
  });

  it("increments the count when the same tool name repeats, even with different arguments", () => {
    const first = trackToolNameStreak({ name: undefined, count: 0 }, "shell");
    expect(trackToolNameStreak(first, "shell")).toEqual({ name: "shell", count: 2 });
  });

  it("resets the streak when a different tool is called", () => {
    const first = trackToolNameStreak({ name: undefined, count: 0 }, "shell");
    expect(trackToolNameStreak(first, "recall_memory")).toEqual({
      name: "recall_memory",
      count: 1,
    });
  });
});

describe("endsSentence", () => {
  it("is false mid-clause, with no terminal punctuation", () => {
    expect(endsSentence("Let me check what I have loca")).toBe(false);
  });

  it("is false when the text trails off on whitespace with no punctuation", () => {
    expect(endsSentence("Let me check Slack ")).toBe(false);
  });

  it("is true once the text ends on a sentence terminator", () => {
    expect(endsSentence("Let me check. ")).toBe(true);
    expect(endsSentence("Is that right?")).toBe(true);
    expect(endsSentence('She said "stop!"')).toBe(true);
  });

  it("is true for an empty or whitespace-only string — nothing to protect", () => {
    expect(endsSentence("")).toBe(true);
    expect(endsSentence("   ")).toBe(true);
  });
});

describe("appendTextSegment", () => {
  it("starts a new text segment when there are none", () => {
    expect(appendTextSegment([], "hello")).toEqual([{ kind: "text", text: "hello" }]);
  });

  it("does nothing when the text is empty", () => {
    const segments = [{ kind: "steps" as const, steps: [{ label: "Shell", count: 1 }] }];
    expect(appendTextSegment(segments, "")).toEqual(segments);
  });

  it("merges into the last segment when it is already text", () => {
    const segments = appendTextSegment([], "a");
    expect(appendTextSegment(segments, "b")).toEqual([{ kind: "text", text: "ab" }]);
  });

  it("starts a new text segment after a steps segment", () => {
    const segments = [{ kind: "steps" as const, steps: [{ label: "Shell", count: 1 }] }];
    expect(appendTextSegment(segments, "done")).toEqual([
      { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
      { kind: "text", text: "done" },
    ]);
  });
});

describe("appendToolCallSegment", () => {
  it("starts a new steps segment when there are none", () => {
    expect(appendToolCallSegment([], "SLACK_FIND_CHANNELS")).toEqual([
      { kind: "steps", steps: [{ label: "Slack find channels", count: 1 }] },
    ]);
  });

  it("collapses into the last steps segment for the same tool", () => {
    const segments = appendToolCallSegment([], "SLACK_FIND_CHANNELS");
    expect(appendToolCallSegment(segments, "SLACK_FIND_CHANNELS")).toEqual([
      { kind: "steps", steps: [{ label: "Slack find channels", count: 2 }] },
    ]);
  });

  it("starts a new steps segment after a text segment", () => {
    const segments = [{ kind: "text" as const, text: "hi" }];
    expect(appendToolCallSegment(segments, "shell")).toEqual([
      { kind: "text", text: "hi" },
      { kind: "steps", steps: [{ label: "Shell", count: 1 }] },
    ]);
  });

  it("adds a new step entry within the same steps segment for a different tool", () => {
    const segments = appendToolCallSegment([], "SLACK_FIND_CHANNELS");
    expect(appendToolCallSegment(segments, "shell")).toEqual([
      {
        kind: "steps",
        steps: [
          { label: "Slack find channels", count: 1 },
          { label: "Shell", count: 1 },
        ],
      },
    ]);
  });
});

describe("createStreamingRedactor", () => {
  it("never emits a secret split across streaming chunks", () => {
    const redactor = createStreamingRedactor(["fake-secret-123"]);
    const output = [
      redactor.push("before fake-se"),
      redactor.push("cret-123 after"),
      redactor.finish(),
    ].join("");
    expect(output).toBe("before [redacted] after");
    expect(output).not.toContain("fake-secret-123");
  });

  it("skips old output while hiding secrets that continue across the boundary", () => {
    const redactor = createStreamingRedactor(["fake-secret-123"]);
    expect(redactor.push("before fake-se")).toBe("");
    redactor.skip();
    const output = redactor.push("cret-123 after") + redactor.finish();
    expect(output).toBe("[redacted] after");
  });

  it("does not delay chunks when there are no known secrets", () => {
    const redactor = createStreamingRedactor([]);
    expect(redactor.push("hello")).toBe("hello");
    expect(redactor.finish()).toBe("");
  });

  it("buffers a trailing UTF-16 high surrogate until the next chunk completes the emoji", () => {
    const redactor = createStreamingRedactor([]);
    const high = "\uD83D";
    const low = "\uDE00";
    expect(redactor.push(`hello ${high}`)).toBe("hello ");
    expect(redactor.push(`${low} world`)).toBe("😀 world");
    expect(redactor.finish()).toBe("");
  });

  it("does not emit a high surrogate when the secret hold window would split an emoji pair", () => {
    const redactor = createStreamingRedactor(["abcdefghij"]); // length 10
    const high = "\uD83D";
    const low = "\uDE00";
    // safeStartLimit lands between high and low; the pair must stay buffered together.
    expect(redactor.push(`x${high}${low}abcdefgh`)).toBe("x");
    expect(redactor.push("ij done")).toBe("😀[redacted]");
    expect(redactor.finish()).toBe(" done");
  });

  it("replaces an orphaned high surrogate at end of stream", () => {
    const redactor = createStreamingRedactor([]);
    expect(redactor.push("end\uD83D")).toBe("end");
    expect(redactor.finish()).toBe("\uFFFD");
  });
});

describe("sanitizeUtf16ForJson", () => {
  it("preserves pairs surrounded by orphaned surrogates in long event text", () => {
    const prefix = "a".repeat(65_535);
    const text = `${prefix}\uD800😀\uDFFF字符\uDBFF\uDFFF\uDC00\uD800`;
    expect(sanitizeJsonValue({ text })).toEqual({
      text: `${prefix}\uFFFD😀\uFFFD字符\u{10FFFF}\uFFFD\uFFFD`,
    });
  });

  it("keeps complete surrogate pairs and replaces NUL bytes and unpaired surrogates", () => {
    expect(sanitizeUtf16ForJson("😀")).toBe("😀");
    expect(sanitizeUtf16ForJson("a\u0000b")).toBe("a\uFFFDb");
    expect(sanitizeUtf16ForJson("a\uD83D")).toBe("a\uFFFD");
    expect(sanitizeUtf16ForJson("\uDE00b")).toBe("\uFFFDb");
    expect(
      sanitizeJsonValue({
        delta: "x\uD83D",
        stdout: "bin\u0000data",
        nested: ["\uDE00", "\u0000"],
      }),
    ).toEqual({
      delta: "x\uFFFD",
      stdout: "bin\uFFFDdata",
      nested: ["\uFFFD", "\uFFFD"],
    });
  });

  it("replaces NUL bytes and unpaired surrogates when String.prototype.toWellFormed is absent", () => {
    const original = Object.getOwnPropertyDescriptor(String.prototype, "toWellFormed");
    Object.defineProperty(String.prototype, "toWellFormed", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(sanitizeUtf16ForJson("a\u0000😀\uD83D\uDE00\uD83D\u0000")).toBe(
        "a\uFFFD😀😀\uFFFD\uFFFD",
      );
    } finally {
      if (original) Object.defineProperty(String.prototype, "toWellFormed", original);
    }
  });

  it("replaces NUL bytes in strings and nested JSON values while preserving Date instances", () => {
    const when = new Date("2026-12-29T10:00:00.000Z");
    expect(sanitizeUtf16ForJson("\x7fELF\0bin\0")).toBe("\x7fELF\uFFFDbin\uFFFD");
    expect(
      sanitizeJsonValue({
        stdout: "head\0tail\uD83D",
        nested: ["a\0b"],
        // biome-ignore lint/complexity/useLiteralKeys: intentional NUL-containing key fixture
        ["k\0"]: 1,
        when,
      }),
    ).toEqual({
      stdout: "head\uFFFDtail\uFFFD",
      nested: ["a\uFFFDb"],
      "k\uFFFD": 1,
      when,
    });
  });

  it("sanitizes nested object keys and disambiguates collisions after replacement", () => {
    expect(
      sanitizeJsonValue({
        outer: {
          // biome-ignore lint/complexity/useLiteralKeys: keep computed keys so unpaired surrogates stay intentional fixtures
          ["meta\uD83D"]: "ok",
          // biome-ignore lint/complexity/useLiteralKeys: keep computed keys so unpaired surrogates stay intentional fixtures
          ["meta\uDE00"]: "also",
        },
      }),
    ).toEqual({
      outer: {
        "meta\uFFFD": "ok",
        "meta\uFFFD#2": "also",
      },
    });
  });
});

describe("workToolLabel", () => {
  it("humanizes both local t3 and dynamic cloud-t3 MCP slugs in raw and humanized forms", () => {
    expect(workToolLabel("mcp__t3__t3_thread_read")).toBe("Read work session");
    expect(workToolLabel("Mcp  t3  t3 thread send")).toBe("Send message to work session");
    expect(workToolLabel("mcp__cloud-t3-ecfcc171f6__t3_thread_read")).toBe("Read work session");
    expect(workToolLabel("Mcp  cloud-t3-ecfcc171f6  t3 thread read")).toBe("Read work session");
    expect(workToolLabel("mcp__cloud-t3-ecfcc171f6__t3_thread_send")).toBe(
      "Send message to work session",
    );
    expect(workToolLabel("Mcp  cloud-t3-ecfcc171f6  t3 thread launch")).toBe("Start work session");
    expect(workToolLabel("mcp__cloud-t3-ecfcc171f6__t3_project_list")).toBe("Use a work tool");
    expect(workToolLabel("mcp__github__list_issues")).toBeUndefined();
  });
});
