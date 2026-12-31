import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { askUserActions } from "./answerable-ask.js";
import {
  groupVoiceChats,
  isCallRunWorking,
  latestCallReply,
  voiceChatDuration,
  voiceChatSummary,
} from "./voice-chat-groups.js";

it("uses call follow-ups only during scheduled or executing work", () => {
  for (const status of ["queued", "leased", "running"]) expect(isCallRunWorking(status)).toBe(true);
  for (const status of [
    "waiting_input",
    "waiting_takeover",
    "waiting_limit",
    "completed",
    "failed",
    "cancelled",
    undefined,
  ])
    expect(isCallRunWorking(status)).toBe(false);
});

let seq = 0;
function message(fields: Partial<ThreadMessage> & { role: ThreadMessage["role"] }): ThreadMessage {
  seq += 1;
  return {
    id: `message-${seq}`,
    threadId: "thread-1",
    seq,
    blocks: [{ kind: "text", text: "Hello" }],
    createdAt: new Date(Date.UTC(2026, 7, 16, 0, 0, seq)).toISOString(),
    ...fields,
  };
}

describe("groupVoiceChats", () => {
  it("keeps two calls in separate groups", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1" }),
      message({ role: "user", callId: "call-2" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "voiceChat"]);
    expect(items.flatMap((item) => (item.kind === "voiceChat" ? [item.callId] : []))).toEqual([
      "call-1",
      "call-2",
    ]);
  });

  it("breaks a group when a typed message lands between call turns", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1" }),
      message({ role: "user" }),
      message({ role: "user", callId: "call-1" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message", "voiceChat"]);
  });

  it("does not speak a typed concurrent reply into the call", () => {
    const callTurn = message({ role: "user", callId: "call-1", runId: "run-1" });
    const callReply = message({ role: "bot", runId: "run-1" });
    const typed = message({ role: "user", runId: "run-1" });
    const typedReply = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "text", text: "Typed answer" }],
    });

    expect(latestCallReply([callTurn, callReply], "call-1")?.message.id).toBe(callReply.id);
    expect(latestCallReply([callTurn, callReply, typed, typedReply], "call-1")?.message.id).toBe(
      callReply.id,
    );
  });

  it("stops offering a spoken reply once the hang-up marker closed the card", () => {
    const callTurn = message({ role: "user", callId: "call-1", runId: "run-1" });
    const callReply = message({ role: "bot", runId: "run-1" });
    const marker = message({
      role: "bot",
      runId: "run-1",
      callId: "call-1",
      blocks: [{ kind: "voice_call", callId: "call-1", title: "Done", farewell: "Bye" }],
    });
    const wrapUp = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "text", text: "Here is the list" }],
    });

    expect(latestCallReply([callTurn, callReply, marker, wrapUp], "call-1")).toBeUndefined();
  });

  it("numbers the segments a typed message split a call into, and keeps them across pages", () => {
    const opening = message({ role: "user", callId: "call-1" });
    const resumed = message({ role: "user", callId: "call-1" });
    const page = [opening, message({ role: "user" }), resumed];

    expect(
      groupVoiceChats(page).flatMap((item) => (item.kind === "voiceChat" ? [item.key] : [])),
    ).toEqual(["call:call-1", "call:call-1:2"]);

    // An older page lands in front and extends the first segment: the keys hold.
    const older = [message({ role: "bot", callId: "call-1" }), ...page];
    expect(
      groupVoiceChats(older).flatMap((item) => (item.kind === "voiceChat" ? [item.key] : [])),
    ).toEqual(["call:call-1", "call:call-1:2"]);
  });

  it("joins the bot reply to the call by runId", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({ role: "user" }),
    ]);

    expect(items).toHaveLength(2);
    expect(items[0]?.kind === "voiceChat" && items[0].messages).toHaveLength(2);
    expect(items[1]?.kind).toBe("message");
  });

  it("keeps a pending question actionable outside the transcript even after hang-up", () => {
    const turn = message({ role: "user", callId: "call", runId: "work" });
    const question = message({
      role: "bot",
      runId: "work",
      blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
    });
    const marker = message({
      role: "bot",
      callId: "call",
      blocks: [{ kind: "voice_call", callId: "call", title: "Trip", farewell: "" }],
    });
    expect(latestCallReply([turn, question], "call")).toMatchObject({
      kind: "question",
      message: question,
      text: "Which city?",
    });
    expect(groupVoiceChats([turn, question, marker])).toMatchObject([
      { kind: "voiceChat", messages: [turn, marker], marker },
      { kind: "message", message: question },
    ]);
    expect(latestCallReply([turn, question, marker], "call")).toBeUndefined();
    const answered = message({
      ...question,
      blocks: [{ kind: "ask", text: "Which city?", status: "answered", answer: "Lima" }],
    });
    // Chat records the selection on the card itself, without a spoken user message.
    expect(groupVoiceChats([turn, answered, marker])).toMatchObject([
      { kind: "voiceChat", messages: [turn, marker], marker },
      { kind: "message", message: answered },
    ]);
    const answer = message({ role: "user", callId: "call", runId: "work" });
    expect(groupVoiceChats([turn, answered, answer, marker])).toMatchObject([
      { kind: "voiceChat", messages: [turn, answered, answer, marker] },
    ]);
  });

  it("keeps an older parallel run's question from displacing the current one", () => {
    const turn = message({ role: "user", runId: "first", callId: "call" });
    const followUp = message({ role: "user", runId: "second", callId: "call" });
    const ask = message({
      role: "bot",
      runId: "second",
      blocks: [{ kind: "ask", text: "Which day?", status: "pending" }],
    });
    const other = message({
      role: "bot",
      runId: "first",
      blocks: [{ kind: "ask", text: "Allow?", reviewMode: "screen", status: "pending" }],
    });
    expect(latestCallReply([turn, followUp, ask, other], "call")).toMatchObject({
      kind: "question",
      message: ask,
    });
  });

  it("only offers voice answers for ordinary single questions", () => {
    const turn = message({ role: "user", callId: "call", runId: "work" });
    const ask = { kind: "ask", text: "Which day?", status: "pending" } as const;
    const reply = (blocks: ThreadMessage["blocks"]) =>
      latestCallReply([turn, message({ role: "bot", runId: "work", blocks })], "call");
    expect(
      reply([
        {
          ...ask,
          actions: askUserActions(["Next Monday", "Friday"], false),
        },
      ]),
    ).toMatchObject({
      kind: "question",
      text: "Which day? Next Monday, Friday",
    });
    for (const blocks of [
      [{ ...ask, input: "secret" as const }],
      [{ ...ask, loginRequestEffectId: "login" }],
      [{ ...ask, approvalEffectId: "approval" }],
      [{ ...ask, actions: [{ id: "allow", label: "Allow" }] }],
      [{ ...ask, actions: askUserActions(["Tuesday"], true) }],
      [{ ...ask, actions: askUserActions(["Tuesday"], false, 0) }],
      [ask, { ...ask, text: "What time?" }],
    ]) {
      expect(reply(blocks)).toMatchObject({ kind: "chat" });
    }
  });

  it("leaves on-screen approvals in chat while preserving the call transcript and marker", () => {
    const callTurn = message({ role: "user", callId: "call-1", runId: "run-1" });
    const ordinaryAsk = message({
      role: "bot",
      runId: "run-1",
      blocks: [{ kind: "ask", text: "Which period?", status: "answered", answer: "May" }],
    });
    const spokenAnswer = message({ role: "user", callId: "call-1", runId: "run-1" });
    const screenReview = message({
      role: "bot",
      runId: "run-1",
      blocks: [
        {
          kind: "ask",
          reviewMode: "screen",
          text: "Review the change",
          detail: "- Before\n+ After",
          status: "pending",
        },
      ],
    });
    const marker = message({
      role: "bot",
      runId: "wrap-up-run",
      callId: "call-1",
      blocks: [{ kind: "voice_call", callId: "call-1", title: "Planning update", farewell: "" }],
    });
    const wrapUp = message({ role: "bot", runId: "run-1" });

    const spoken = [callTurn, ordinaryAsk, spokenAnswer];
    const items = groupVoiceChats([...spoken, screenReview, marker, wrapUp]);

    expect(items).toMatchObject([
      { kind: "voiceChat", messages: [...spoken, marker], marker },
      { kind: "message", message: screenReview },
      { kind: "message", message: wrapUp },
    ]);
    expect(latestCallReply([...spoken, screenReview], "call-1")).toEqual({
      kind: "screenReview",
      message: screenReview,
    });
    expect(latestCallReply([...spoken, screenReview, marker], "call-1")).toBeUndefined();
    expect(latestCallReply([...spoken, { ...screenReview, runId: "typed-run" }], "call-1")).toEqual(
      { kind: "spoken", message: ordinaryAsk },
    );
  });

  it("leaves a typed message and its reply out of the card even on the call's run", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({ role: "user", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
    ]);

    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message", "message"]);
    expect(items[0]?.kind === "voiceChat" && items[0].messages).toHaveLength(2);
  });

  it("closes the group at the call marker and leaves later work of that run outside", () => {
    const items = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({ role: "bot", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "voice_call", callId: "call-1", title: "Made a list", farewell: "Bye" }],
      }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Here is the list" }],
      }),
    ]);

    const group = items[0];
    expect(items.map((item) => item.kind)).toEqual(["voiceChat", "message"]);
    expect(group?.kind === "voiceChat" && group.messages).toHaveLength(3);
    expect(group?.kind === "voiceChat" && group.marker?.id).toBe(
      group?.kind === "voiceChat" ? group.messages[2]?.id : undefined,
    );
  });
});

describe("voiceChatSummary", () => {
  it("takes the first sentence of the first spoken bot reply", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Deploy is green. I also restarted the worker." }],
      }),
    ]);

    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy is green.");
  });

  it("prefers the title the bot hung up with", () => {
    const [group] = groupVoiceChats([
      message({ role: "user", callId: "call-1", runId: "run-1" }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "text", text: "Deploy is green. I also restarted the worker." }],
      }),
      message({
        role: "bot",
        runId: "run-1",
        blocks: [{ kind: "voice_call", callId: "call-1", title: "Deploy check", farewell: "Bye" }],
      }),
    ]);

    expect(group?.kind === "voiceChat" && voiceChatSummary(group)).toBe("Deploy check");
  });
});

describe("voiceChatDuration", () => {
  it("counts whole seconds between the first and last turn", () => {
    const start = message({ role: "user", callId: "call-1", runId: "run-1" });
    const end = message({ role: "bot", runId: "run-1" });
    const [group] = groupVoiceChats([start, end]);

    expect(group?.kind === "voiceChat" && voiceChatDuration(group)).toBe(
      Math.round((Date.parse(end.createdAt) - Date.parse(start.createdAt)) / 1000),
    );
  });
});
