import type { BotExchange, BotWorkbench, MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  exchangeTarget,
  inlineQuestions,
  nextHoldingQuestion,
  projectWorkbench,
  readHoldingQuestion,
  readPendingCount,
  requestedQuestion,
} from "./workbench";

const at = "2026-12-22T16:00:00.000Z";
const question = {
  botId: "a",
  runId: "run",
  messageId: "m",
  itemId: "i",
  blocks: [1, 2].map((i) => ({
    kind: "ask" as const,
    status: "pending" as const,
    text: `Question ${i}`,
    actions: [
      { id: `ask-batch-${i}-choice-1`, label: "Yes" },
      { id: `ask-batch-${i}-choice-2`, label: "No" },
    ],
  })),
};
const item = { id: "i", botId: "a", status: "parked" as const, title: "Fix", notes: "" };
const work: BotWorkbench = {
  dayStart: at,
  timezone: "Asia/Shanghai",
  bots: ["a", "b"].map((id) => ({ id, name: id, color: "ink" })),
  questions: [question],
  items: [item],
  exchanges: [],
};
const handoff: BotExchange = {
  id: "first",
  kind: "handoff",
  from: "a",
  to: "b",
  itemId: "received",
  sourceItemId: "old",
  at,
  text: "Fix",
};

describe("mobile workbench", () => {
  it("targets the exact question only when stopping is available", () => {
    expect(projectWorkbench(work).pending[0]?.stopTarget).toBeUndefined();
    const enabled = { ...question, canStop: true };
    expect(projectWorkbench({ ...work, questions: [enabled] }).pending[0]?.stopTarget).toEqual({
      botId: "a",
      runId: "run",
      messageId: "m",
    });
    expect(
      projectWorkbench({
        ...work,
        questions: [{ ...enabled, blocks: [{ kind: "ask", input: "secret", text: "Private" }] }],
      }).pending[0]?.stopTarget,
    ).toBeUndefined();
  });

  it("keeps the home count consistent with the visible requests", async () => {
    const call = vi.fn().mockResolvedValue({ ...work, questions: [question, question] });
    expect(await readPendingCount(call)).toBe(1);
    expect(call).toHaveBeenCalledWith("holdings/workbench", { timezone: expect.any(String) });
    call.mockResolvedValue({ ...work, questions: [] });
    expect(await readPendingCount(call)).toBe(0);
  });

  it("counts a batch once, pinning its message without losing the paused state", () => {
    const data = projectWorkbench({ ...work, questions: [question, question] });
    expect(data.pending).toHaveLength(1);
    expect(data.pending[0]).toMatchObject({
      paused: true,
      preview: "Question 1",
      target: {
        pathname: "/holding",
        params: { botId: "a", itemId: "i", runId: "run", messageId: "m" },
      },
    });
    expect(data.open).toHaveLength(0);
    expect(data.paused).toHaveLength(0);
    expect(projectWorkbench({ ...work, questions: [] }).paused).toHaveLength(1);
    expect(inlineQuestions(question.blocks)).toHaveLength(2);
  });

  it("projects only preceding visible messages and advances past protected or completed requests", async () => {
    const anchor = { ...question, id: "m", seq: 4, role: "bot", threadId: "t" };
    const text = {
      id: "origin",
      role: "user",
      threadId: "t",
      seq: 3,
      blocks: [{ kind: "text", text: "Prefer the coast" }],
    };
    const read = vi.fn().mockResolvedValue({
      threadId: "t",
      messages: [text, anchor, { ...text, id: "later", seq: 5 }],
      olderCursor: null,
      activeRuns: [{ id: "run", status: "waiting_input" }],
    });
    const pending = await readHoldingQuestion(read, "a", "run", "m");
    expect(pending?.context).toEqual([{ id: "origin", role: "user", text: "Prefer the coast" }]);
    const login = {
      ...question,
      messageId: "protected",
      runId: "private",
      blocks: [{ kind: "ask", status: "pending", input: "secret", text: "Protected input" }],
    };
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        ...work,
        questions: [question, login, { ...question, messageId: "later", runId: "next" }],
      })
      .mockResolvedValueOnce({ ...work, questions: [login] });
    expect(await nextHoldingQuestion(call, "m")).toMatchObject({
      params: { runId: "next", messageId: "later" },
    });
    expect(await nextHoldingQuestion(call, "m")).toBeUndefined();
  });

  it("opens an older task question outside the recent chat page while a newer run waits", async () => {
    const target = { id: "m", runId: "run", blocks: question.blocks, seq: 2 };
    const recent = {
      threadId: "thread",
      olderCursor: 101,
      activeRuns: ["run", "other"].map((id) => ({ id, status: "waiting_input" })),
      messages: [{ ...target, id: "new", runId: "other", seq: 105 }],
    };
    const page = { threadId: "thread", messages: [target], olderCursor: null };
    const call = vi.fn().mockResolvedValueOnce(recent).mockResolvedValueOnce(page);
    expect(await readHoldingQuestion(call, "a", "run", "m")).toEqual(target);
    expect(call).toHaveBeenNthCalledWith(1, "threads/get", {
      botId: "a",
      includeWaitingQuestions: true,
    });
    expect(call).toHaveBeenNthCalledWith(2, "threads/messages", {
      botId: "a",
      around: { messageId: "m" },
    });

    call.mockResolvedValueOnce(recent).mockResolvedValueOnce({ ...page, threadId: "other" });
    expect(await readHoldingQuestion(call, "a", "run", "m")).toBeUndefined();
    call.mockClear().mockResolvedValueOnce({ ...recent, messages: [target, ...recent.messages] });
    expect(await readHoldingQuestion(call, "a", "run", "m")).toEqual(target);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("returns expired or reassigned questions to the original chat", () => {
    for (const items of [[], [{ ...item, botId: "b" }], [{ ...item, status: "done" as const }]]) {
      const { pending } = projectWorkbench({ ...work, items });
      expect(pending[0]?.target).toEqual({
        pathname: "/thread",
        params: { botId: "a", messageId: "m" },
      });
    }
    const message = { id: "m", runId: "run" };
    expect(requestedQuestion(question, message)).toBe(true);
    expect(requestedQuestion(question, { ...message, id: "new" })).toBe(false);
    expect(requestedQuestion(question, { ...message, runId: "new" })).toBe(false);
    expect(requestedQuestion(question, undefined)).toBe(false);
  });

  it("leaves all protected content and mixed prompts in their original chats", () => {
    const special: MessageBlock[] = [
      { kind: "ask", text: "private", input: "secret" },
      { kind: "ask", text: "private", approvalEffectId: "effect", approvalDetails: "private" },
      { kind: "ask", text: "private", reviewMode: "screen" },
      {
        kind: "ask",
        text: "private",
        outgoingDraft: {
          revision: "revision",
          account: "Mailbox",
          to: "Recipient",
          body: "Message",
        },
      },
      { kind: "ask", text: "private", loginRequestEffectId: "effect" },
      { kind: "ask", text: "private", status: "answered" },
      { kind: "ask", text: "private", purpose: "otp" },
      { kind: "ask", text: "private", loginExpectedRevision: null },
      { kind: "ask", text: "private", loginBotName: "Bot" },
      { kind: "ask", text: "private", site: "example.test" },
    ];
    for (const unsafe of special)
      for (const blocks of [[unsafe], [question.blocks[0]!, unsafe]]) {
        expect(inlineQuestions(blocks)).toBeNull();
        const data = projectWorkbench({ ...work, questions: [{ ...question, blocks }] });
        expect(data.pending[0]?.target.pathname).toBe("/thread");
        expect(JSON.stringify(data.pending)).not.toContain("private");
      }
  });

  it("does not submit a batch when its full message contains non-question blocks", () => {
    const extra = { kind: "text" as const, text: "Context" };
    expect(inlineQuestions([extra, ...question.blocks])).toBeNull();
    expect(inlineQuestions([extra, question.blocks[0]!])).toEqual([question.blocks[0]]);
  });

  it("uses the account day, preserves distinct transfers and opens the historical recipient", () => {
    const next = {
      ...handoff,
      id: "last",
      from: "b",
      to: "a",
      at: "2026-12-22T16:15:00.000Z",
      itemId: "later",
      sourceItemId: "received",
    };
    const yesterday = {
      ...handoff,
      id: "old",
      kind: "request" as const,
      waiting: true,
      at: "2026-12-22T15:59:59.999Z",
    };
    const { today } = projectWorkbench({ ...work, exchanges: [handoff, yesterday, next, handoff] });
    expect(today.map((e) => e.id)).toEqual(["last", "first"]);
    expect(today.map((e) => e.time)).toEqual(["00:15", "00:00"]);
    expect(exchangeTarget(handoff)).toEqual({
      pathname: "/holding",
      params: { botId: "b", itemId: "received" },
    });
    expect(exchangeTarget({ ...handoff, itemId: undefined })).toEqual({
      pathname: "/on-hand",
      params: { botId: "b" },
    });
    expect(exchangeTarget({ ...handoff, kind: "result" })).toEqual({
      pathname: "/peer-chat",
      params: { botId: "a", peerBotId: "b", messageId: "first" },
    });
  });
});
