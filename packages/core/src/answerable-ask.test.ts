import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { isOrdinaryTextAnswerableAsk } from "./action-approval.js";
import {
  answerableAskMessageIds,
  askUserActions,
  askUserBatchQuestions,
  customAskChoiceAnswer,
  latestAnswerableAskMessageId,
  reconcileWebsiteLoginAnswer,
  resolveAskChoice,
  resolveAskUserBatchAnswer,
  resolveAskUserCardAnswer,
  resolveMessagingAskReply,
  selectedAskActionLabel,
  WebsiteLoginAnswerUnconfirmed,
} from "./answerable-ask.js";

it("requires a complete answer tied to each question in a grouped card", () => {
  const blocks: MessageBlock[] = [
    { kind: "ask", text: "Which city?", actions: askUserActions(["Berlin", "Seoul"], false, 0) },
    { kind: "ask", text: "Which days?", actions: askUserActions(["Monday", "Friday"], true, 1) },
  ];
  const questions = askUserBatchQuestions(blocks)!;
  expect(questions).toEqual(blocks);
  expect(askUserBatchQuestions([...blocks].reverse())).toBeNull();
  expect(
    askUserBatchQuestions([{ ...blocks[0]!, input: "secret" } as MessageBlock, blocks[1]!]),
  ).toBeNull();

  const day = "ask-batch-2-choice-multiple-1";
  const city = "ask-batch-1-choice-1";
  expect(resolveAskUserBatchAnswer(JSON.stringify([city, day]), questions)).toEqual([
    { recorded: city, selected: [{ id: city, label: "Berlin" }] },
    { recorded: day, selected: [{ id: day, label: "Monday" }] },
  ]);
  for (const invalid of [[city], [day, city], [city, `${day},${day}`], ["choice-text: ", day]]) {
    expect(resolveAskUserBatchAnswer(JSON.stringify(invalid), questions)).toBeNull();
  }
});

it("validates every selected ID against its card and keeps the offered order", () => {
  const actions = askUserActions(["Berlin", "Seoul"], true);
  expect(resolveAskUserCardAnswer("choice-multiple-2,choice-multiple-1", actions)).toEqual({
    kind: "multiple",
    selected: actions,
  });
  for (const invalid of [
    "choice-multiple-1,choice-multiple-1",
    "choice-multiple-1,choice-multiple-3",
    "choice-multiple-1,",
    "choice-multiple-1,choice-multiple-2,choice-multiple-1,choice-multiple-2",
  ]) {
    expect(resolveAskUserCardAnswer(invalid, actions)).toEqual({ kind: "invalid" });
  }
  expect(selectedAskActionLabel("choice-multiple-1,choice-multiple-2", actions)).toBe(
    "Berlin, Seoul",
  );
  expect(
    selectedAskActionLabel("choice-multiple-12", [{ id: "choice-multiple-12", label: "Kyoto" }]),
  ).toBe("Kyoto");
});

it("keeps a custom answer verbatim even when it equals an offered choice ID", () => {
  const actions = askUserActions(["Berlin", "Seoul"], false);
  const answer = customAskChoiceAnswer(" choice-2 ");
  expect(resolveAskUserCardAnswer(answer, actions)).toEqual({ kind: "text", text: "choice-2" });
  expect(selectedAskActionLabel(answer, actions)).toBe("choice-2");
  expect(resolveAskUserCardAnswer(answer, [{ id: "allow", label: "Allow once" }])).toBeUndefined();
});

it("checks the same card again without resubmitting when the first read fails", async () => {
  const original = {
    id: "message-1",
    runId: "run-1",
    blocks: [{ kind: "ask", status: "pending", loginRequestEffectId: "effect-1" }],
  };
  const answered = {
    ...original,
    blocks: [{ ...original.blocks[0]!, status: "answered" }],
  };
  const responses = [
    [{ ...answered, runId: "different-run" }],
    [
      {
        ...answered,
        blocks: [{ ...answered.blocks[0]!, loginRequestEffectId: "different-effect" }],
      },
    ],
    [original],
    [answered],
  ];
  let reads = 0;
  const confirmed = vi.fn();
  const receipt = await reconcileWebsiteLoginAnswer(
    original,
    async () => {
      if (reads++ === 0) throw new Error("Read unavailable");
      return responses[reads - 2]!;
    },
    { confirmed },
  ).catch((error: unknown) => error);
  expect(receipt).toBeInstanceOf(WebsiteLoginAnswerUnconfirmed);
  if (!(receipt instanceof WebsiteLoginAnswerUnconfirmed)) throw new Error("Receipt fixture");
  await expect(receipt.check()).rejects.toThrow("original protected login card");
  await expect(receipt.check()).rejects.toThrow("original protected login card");
  await expect(receipt.check()).resolves.toBe(false);
  await expect(receipt.check()).resolves.toBe(true);
  expect(confirmed).toHaveBeenCalledOnce();
  await expect(
    reconcileWebsiteLoginAnswer(original, async () => [original]),
  ).rejects.toBeInstanceOf(WebsiteLoginAnswerUnconfirmed);
  await expect(
    reconcileWebsiteLoginAnswer(original, async () => [original], {
      rejection: { status: 400 },
    }),
  ).resolves.toBe(false);
});

describe("answerable questions", () => {
  it("finds a waiting prompt even when a newer group run is active", () => {
    expect(
      latestAnswerableAskMessageId({
        run: { id: "run-newer", status: "running" },
        activeRuns: [
          { id: "run-newer", status: "running" },
          { id: "run-waiting", status: "waiting_input" },
        ],
        messages: [
          {
            id: "ask-1",
            runId: "run-waiting",
            blocks: [{ kind: "ask", status: "pending" }],
          },
        ],
      }),
    ).toBe("ask-1");
  });

  it("keeps the requested question independent of transcript order and page boundaries", () => {
    const primary = { id: "newer", status: "waiting_input" };
    const older = { id: "older", status: "waiting_input" };
    const blocks = [{ kind: "ask", status: "pending" }];
    const messages = [
      { id: "primary-ask", runId: primary.id, blocks },
      { id: "later-ask", runId: older.id, blocks },
    ];
    const direct = { botId: "bot", run: primary, activeRuns: [primary, older], messages };
    expect(latestAnswerableAskMessageId({ ...direct, activeRuns: undefined })).toBe("primary-ask");
    expect(latestAnswerableAskMessageId(direct, primary.id)).toBe("primary-ask");
    expect(latestAnswerableAskMessageId(direct, older.id)).toBe("later-ask");
    const otherPage = { ...direct, messages: messages.slice(1) };
    expect(latestAnswerableAskMessageId(otherPage)).toBe("later-ask");
    expect(latestAnswerableAskMessageId(otherPage, primary.id)).toBeNull();
  });

  function concurrentQuestions() {
    const ask = (id: string, runId: string, status = "pending") => ({
      id,
      runId,
      blocks: [{ kind: "ask", status }],
    });
    const run = { id: "first", status: "waiting_input" };
    return {
      run,
      activeRuns: [
        run,
        { id: "second", status: "waiting_input" },
        { id: "finished", status: "completed" },
      ],
      messages: [
        ask("outdated", "first"),
        ask("target", "first"),
        ask("answered", "first", "answered"),
        ask("latest", "second"),
        ask("stale", "finished"),
      ],
    };
  }

  it("offers one answer per waiting run in a Bot chat but only one in a group", () => {
    const snapshot = concurrentQuestions();
    expect(answerableAskMessageIds({ ...snapshot, botId: "bot" })).toEqual(
      new Set(["target", "latest"]),
    );
    expect(answerableAskMessageIds({ ...snapshot, groupId: "group" })).toEqual(new Set(["latest"]));
    expect(answerableAskMessageIds({ ...snapshot, botId: "bot", activeRuns: [] }).size).toBe(0);
    expect(answerableAskMessageIds(null).size).toBe(0);
  });

  it("selects only the newest open question of a requested waiting run", () => {
    const snapshot = concurrentQuestions();
    expect(latestAnswerableAskMessageId(snapshot)).toBe("latest");
    expect(latestAnswerableAskMessageId(snapshot, "first")).toBe("target");
    expect(latestAnswerableAskMessageId(snapshot, "finished")).toBeNull();
    expect(latestAnswerableAskMessageId(snapshot, "missing")).toBeNull();
    expect(latestAnswerableAskMessageId({ ...snapshot, activeRuns: [] }, "first")).toBeNull();
    expect(
      latestAnswerableAskMessageId({ run: snapshot.run, messages: snapshot.messages }, "first"),
    ).toBe("target");
  });

  it("ignores answered prompts and prompts from non-waiting runs", () => {
    expect(
      latestAnswerableAskMessageId({
        run: { id: "run-1", status: "running" },
        messages: [{ id: "ask-1", runId: "run-1", blocks: [{ kind: "ask", status: "pending" }] }],
      }),
    ).toBeNull();
    expect(
      latestAnswerableAskMessageId({
        run: { id: "run-1", status: "waiting_input" },
        messages: [{ id: "ask-1", runId: "run-1", blocks: [{ kind: "ask", status: "answered" }] }],
      }),
    ).toBeNull();
  });
});

describe("selectedAskActionLabel", () => {
  it("maps a choice answer id to its user-facing label", () => {
    expect(
      selectedAskActionLabel("choice-2", [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
      ]),
    ).toBe("Seoul");
  });

  it("falls back to the answer when an action is unavailable", () => {
    expect(selectedAskActionLabel("custom", undefined)).toBe("custom");
  });
});

describe("resolveAskChoice", () => {
  const actions = [
    { id: "choice-1", label: "Berlin" },
    { id: "choice-2", label: "Seoul" },
  ];

  it("matches an offered choice by id or label", () => {
    expect(resolveAskChoice("choice-2", actions)).toEqual({ id: "choice-2", label: "Seoul" });
    expect(resolveAskChoice(" seoul ", actions)).toEqual({ id: "choice-2", label: "Seoul" });
  });

  it("leaves unmatched free-text as a custom answer", () => {
    expect(resolveAskChoice("Toronto", actions)).toBeUndefined();
  });
});

describe("isOrdinaryTextAnswerableAsk", () => {
  it("allows ordinary pending free-text and single/multi choice ask cards", () => {
    expect(isOrdinaryTextAnswerableAsk({ kind: "ask", status: "pending" })).toBe(true);
    expect(
      isOrdinaryTextAnswerableAsk({
        kind: "ask",
        status: "pending",
        actions: askUserActions(["Option A", "Option B"], false),
      }),
    ).toBe(true);
    expect(
      isOrdinaryTextAnswerableAsk({
        kind: "ask",
        status: "pending",
        actions: askUserActions(["Option A", "Option B"], true),
      }),
    ).toBe(true);
  });

  it("fails closed on approval, secret, login, site, settings, outgoingDraft, reviewMode, answered, and multi-question cards", () => {
    const blocked = [
      { kind: "ask", status: "answered" },
      { kind: "text" },
      { kind: "ask", status: "pending", approvalEffectId: "eff-1" },
      {
        kind: "ask",
        status: "pending",
        approvalEffectId: "eff-1",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
      },
      { kind: "ask", status: "pending", input: "secret" },
      { kind: "ask", status: "pending", reviewMode: "screen" },
      { kind: "ask", status: "pending", botSettings: { kind: "identity" } },
      { kind: "ask", status: "pending", loginFields: [{ name: "username" }] },
      { kind: "ask", status: "pending", loginRequestEffectId: "eff-login" },
      { kind: "ask", status: "pending", credential: { auth: { type: "api_key" } } },
      { kind: "ask", status: "pending", purpose: "connect" },
      { kind: "ask", status: "pending", outgoingDraft: { body: "hi" } },
      { kind: "ask", status: "pending", site: "example.com" },
    ];
    for (const card of blocked) {
      expect(isOrdinaryTextAnswerableAsk(card)).toBe(false);
    }
    const grouped: MessageBlock[] = [
      { kind: "ask", text: "Q1?", actions: askUserActions(["A", "B"], false, 0) },
      { kind: "ask", text: "Q2?", actions: askUserActions(["C", "D"], false, 1) },
    ];
    expect(isOrdinaryTextAnswerableAsk(grouped[0]!, grouped, { singlePendingAsk: true })).toBe(
      false,
    );
    const mixed: MessageBlock[] = [
      { kind: "ask", text: "Ordinary?", status: "pending" },
      { kind: "ask", text: "Secret?", status: "pending", input: "secret" },
    ];
    expect(isOrdinaryTextAnswerableAsk(mixed[0]!, mixed, { singlePendingAsk: true })).toBe(false);
    expect(isOrdinaryTextAnswerableAsk(mixed[0]!, mixed)).toBe(true);
  });
});

describe("resolveMessagingAskReply", () => {
  it("maps 1-based numbers and labels on single-select choices to choiceAnswer ids", () => {
    const actions = askUserActions(["Plan A", "Plan B"], false);
    expect(resolveMessagingAskReply("2", actions)).toEqual({
      answer: "Plan B",
      choiceAnswer: "choice-2",
    });
    expect(resolveMessagingAskReply("plan a", actions)).toEqual({
      answer: "Plan A",
      choiceAnswer: "choice-1",
    });
    expect(resolveMessagingAskReply("custom idea", actions)).toEqual({
      answer: "custom idea",
      choiceAnswer: "custom idea",
    });
  });

  it("expands 1-based option numbers for multi-select cards into canonical choice IDs and leaves invalid/free text intact", () => {
    const actions = askUserActions(["Alpha", "Beta", "Gamma"], true);
    expect(resolveMessagingAskReply("1, 3", actions)).toEqual({
      answer: "Alpha, Gamma",
      choiceAnswer: "choice-multiple-1,choice-multiple-3",
    });
    expect(resolveMessagingAskReply("2、1", actions)).toEqual({
      answer: "Beta, Alpha",
      choiceAnswer: "choice-multiple-1,choice-multiple-2",
    });
    expect(resolveMessagingAskReply("1 1", actions)).toEqual({ answer: "1 1" });
    expect(resolveMessagingAskReply("4", actions)).toEqual({ answer: "4" });
    expect(resolveMessagingAskReply("All of them", actions)).toEqual({ answer: "All of them" });
  });
});
