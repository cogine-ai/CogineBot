import type { MessageBlock } from "@rakazo/contracts";
import { REPLY_QUOTE_MAX_LENGTH } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyLocalChoiceDismissals,
  choiceCardOptions,
  DISMISSED_CHOICE_ANSWER_ID,
  hasVisibleMessagePresentation,
  isCenteredAgentEvent,
  messageCardSegments,
  messagePresentationSegments,
  quotableMessageSegments,
  threadCardWidth,
  truncateQuoteExcerpt,
} from "./message-presentation";

describe("mobile message presentation", () => {
  it("keeps live charts between their own text segments and out of the placeholder bubble", () => {
    const chart = {
      kind: "chart",
      name: "Revenue",
      spec: { marks: [{ type: "barY", options: { x: "month", y: "amount" } }] },
      data: [{ month: "May", amount: 12 }],
    } satisfies MessageBlock;
    const before = { kind: "text", text: "Monthly results" } satisfies MessageBlock;
    const after = { kind: "text", text: "Source: ledger" } satisfies MessageBlock;
    expect(hasVisibleMessagePresentation([chart])).toBe(true);
    expect(messageCardSegments([chart])).toEqual([{ kind: "chart", block: chart }]);
    expect(messageCardSegments([before, chart, after, chart])).toEqual([
      { kind: "content", blocks: [before] },
      { kind: "chart", block: chart },
      { kind: "content", blocks: [after] },
      { kind: "chart", block: chart },
    ]);
  });

  it.each([
    { kind: "file", artifactId: "doc", name: "orders.csv", mimeType: "text/csv", size: 15 },
    { kind: "image", artifactId: "image", name: "orders.png", mimeType: "image/png" },
  ] satisfies MessageBlock[])("keeps captions with each chart when a $kind is attached", (file) => {
    const first = { kind: "text", text: "Orders by day" } satisfies MessageBlock;
    const second = { kind: "text", text: "Orders by city" } satisfies MessageBlock;
    const a = { kind: "chart", name: "Daily", spec: {}, data: [] } satisfies MessageBlock;
    const b = { ...a, name: "City" };
    const page = {
      kind: "page",
      pageId: "report",
      version: 1,
      title: "Report",
    } satisfies MessageBlock;
    expect(messageCardSegments([file, first, a, page, second, b])).toEqual([
      { kind: "content", blocks: [file, first] },
      { kind: "chart", block: a },
      { kind: "content", blocks: [page, second] },
      { kind: "chart", block: b },
    ]);
  });

  it("centers handoffs, inter-agent messages, and channel mirrors", () => {
    const blocks = [
      { kind: "handoff", fromBotId: "a", toBotId: "b", text: "Go" },
      { kind: "bot_message_sent", toBotId: "b", toBotName: "Research", text: "Go" },
      {
        kind: "bot_message_received",
        fromBotId: "b",
        fromBotName: "Research",
        text: "Done",
      },
      {
        kind: "channel_message",
        provider: "sendblue",
        channelId: "ch-1",
        fromAddress: "+15551234567",
        fromLabel: "Alex",
        text: "Hello from the group",
      },
    ] as MessageBlock[];

    for (const block of blocks) expect(isCenteredAgentEvent([block])).toBe(true);
    expect(isCenteredAgentEvent([{ kind: "text", text: "Hello" }])).toBe(false);
  });

  it("hides completed tool activity", () => {
    const blocks = [
      {
        kind: "steps",
        steps: [
          { label: "Read file", count: 1 },
          { label: "Message bot", count: 1 },
        ],
      },
      { kind: "bot_message_sent", toBotId: "b", toBotName: "Research", text: "Go" },
    ] as MessageBlock[];

    expect(messagePresentationSegments(blocks)).toEqual([
      {
        kind: "content",
        blocks: [{ kind: "bot_message_sent", toBotId: "b", toBotName: "Research", text: "Go" }],
      },
    ]);
    expect(
      hasVisibleMessagePresentation([
        { kind: "steps", steps: [{ label: "Message bot", count: 1 }] },
      ]),
    ).toBe(false);
  });

  it("hides marked activity without treating Using narration as a tool", () => {
    const activity = { kind: "progress", text: "Using browser", activity: true } as const;
    const narration = { kind: "progress", text: "Using browser is optional." } as const;

    expect(messagePresentationSegments([activity, narration])).toEqual([
      { kind: "content", blocks: [narration] },
    ]);

    const mixed: Extract<MessageBlock, { kind: "progress" }> = {
      kind: "progress",
      text: "Let me check",
      pendingToolNames: ["browser"],
    };
    expect(messagePresentationSegments([mixed])).toEqual([{ kind: "content", blocks: [mixed] }]);
  });

  it("keeps the short working status out of message bubbles", () => {
    const status: MessageBlock = {
      kind: "progress",
      text: "Checking the totals.",
      activity: true,
      narrationStatus: true,
    };
    expect(hasVisibleMessagePresentation([status])).toBe(false);
    expect(messagePresentationSegments([status])).toEqual([]);
  });

  it("keeps only response content around tool activity", () => {
    const tool: Extract<MessageBlock, { kind: "steps" }> = {
      kind: "steps",
      steps: [{ label: "Read file", count: 1 }],
    };

    expect(
      messagePresentationSegments([
        { kind: "text", text: "Checking." },
        tool,
        { kind: "text", text: "Done." },
      ]),
    ).toEqual([
      {
        kind: "content",
        blocks: [
          { kind: "text", text: "Checking." },
          { kind: "text", text: "Done." },
        ],
      },
    ]);

    expect(
      messagePresentationSegments([
        { kind: "steps", steps: [{ label: "Message bot", count: 1 }] },
        { kind: "text", text: "Done." },
      ]),
    ).toEqual([{ kind: "content", blocks: [{ kind: "text", text: "Done." }] }]);
  });

  const choice: Extract<MessageBlock, { kind: "choice" }> = {
    kind: "choice",
    question: "What do you want me on first?",
    options: [
      { id: "day", letter: "A", label: "Day-to-day work" },
      { id: "inbox", letter: "B", label: "Inbox & email" },
    ],
  };

  it("keeps the choice card out of the text bubble", () => {
    expect(messagePresentationSegments([choice])).toEqual([]);
    expect(hasVisibleMessagePresentation([choice])).toBe(true);
    expect(messagePresentationSegments([{ kind: "text", text: "Pick one." }, choice])).toEqual([
      { kind: "content", blocks: [{ kind: "text", text: "Pick one." }] },
    ]);
  });

  it("keeps a choice prompt from appearing twice when steps separate it from its card", () => {
    const prompt = { kind: "text", text: choice.question } satisfies MessageBlock;
    const tool = {
      kind: "steps",
      steps: [{ label: "Read file", count: 1 }],
    } satisfies MessageBlock;
    expect(messageCardSegments([prompt, tool, choice], true)).toEqual([
      { kind: "steps", block: tool },
      { kind: "content", blocks: [choice] },
    ]);
    expect(messageCardSegments([prompt, tool, choice], true, false)[0]).toEqual({
      kind: "content",
      blocks: [prompt],
    });
  });

  it("lists every choice option until one is picked, then only that one", () => {
    expect(choiceCardOptions(choice)).toEqual(choice.options);
    expect(choiceCardOptions({ ...choice, answerId: "inbox" })).toEqual([
      { id: "inbox", letter: "B", label: "Inbox & email" },
    ]);
  });

  it("hides a dismissed choice card", () => {
    const dismissed = { ...choice, answerId: DISMISSED_CHOICE_ANSWER_ID };
    expect(choiceCardOptions(dismissed)).toEqual([]);
    expect(hasVisibleMessagePresentation([dismissed])).toBe(false);
  });

  it("hides a locally dismissed choice before the snapshot stores it", () => {
    const dismissed = new Set([choice.question]);
    expect(hasVisibleMessagePresentation(applyLocalChoiceDismissals([choice], dismissed))).toBe(
      false,
    );
    expect(
      hasVisibleMessagePresentation(
        applyLocalChoiceDismissals([{ kind: "text", text: "Still here." }, choice], dismissed),
      ),
    ).toBe(true);
    const blocks = [choice];
    expect(applyLocalChoiceDismissals(blocks, new Set())).toBe(blocks);
  });

  it("sizes thread cards to the bot row, capped on wide screens", () => {
    expect(threadCardWidth(393)).toBe(317);
    expect(threadCardWidth(1024)).toBe(340);
  });

  it("keeps the computer takeover card out of the text bubble", () => {
    const computer: Extract<MessageBlock, { kind: "computer" }> = {
      kind: "computer",
      state: "Needs you",
      text: "Sign in to continue.",
    };

    expect(messagePresentationSegments([computer])).toEqual([]);
    expect(hasVisibleMessagePresentation([computer])).toBe(true);
    expect(messagePresentationSegments([{ kind: "text", text: "Opening." }, computer])).toEqual([
      { kind: "content", blocks: [{ kind: "text", text: "Opening." }] },
    ]);
  });

  it("keeps choice and computer cards out of the text bubble together", () => {
    const computer: Extract<MessageBlock, { kind: "computer" }> = {
      kind: "computer",
      state: "Needs you",
      text: "Sign in to continue.",
    };
    expect(messagePresentationSegments([{ kind: "text", text: "Hi." }, choice, computer])).toEqual([
      { kind: "content", blocks: [{ kind: "text", text: "Hi." }] },
    ]);
  });
});

describe("quotableMessageSegments", () => {
  it("exposes the server's visible text, not the typographer-rendered glyphs", () => {
    // Bubbles render `—`, curly quotes, and `…`; the server validates against
    // the raw visible text, so the sheet must offer the untransformed glyphs.
    const segments = quotableMessageSegments("bot", [
      {
        kind: "text",
        text: 'run `pnpm dev -- --watch` ... say "hi" -- soon...',
      } as MessageBlock,
    ]);
    expect(segments).toEqual(['run pnpm dev -- --watch ... say "hi" -- soon...']);
  });

  it("keeps user text verbatim since replies validate it as plain text", () => {
    const segments = quotableMessageSegments("user", [
      { kind: "text", text: "look at **this** commit" } as MessageBlock,
    ]);
    expect(segments).toEqual(["look at **this** commit"]);
  });

  it("keeps text blocks as separate segments and drops non-text blocks", () => {
    const segments = quotableMessageSegments("bot", [
      { kind: "text", text: "first" } as MessageBlock,
      {
        kind: "image",
        artifactId: "a1",
        mimeType: "image/png",
        name: "x.png",
      } as MessageBlock,
      { kind: "text", text: "   " } as MessageBlock,
      { kind: "text", text: "second" } as MessageBlock,
    ]);
    expect(segments).toEqual(["first", "second"]);
  });

  it("yields no segments past the server's source bound", () => {
    const segments = quotableMessageSegments("bot", [
      { kind: "text", text: "x".repeat(90_000) } as MessageBlock,
      { kind: "text", text: "y".repeat(90_000) } as MessageBlock,
    ]);
    expect(segments).toEqual([]);
  });

  it("memoizes segments so row chrome does not reparse markdown", () => {
    const blocks = [{ kind: "text", text: "**bold** words" } as MessageBlock];
    expect(quotableMessageSegments("bot", blocks)).toBe(quotableMessageSegments("bot", blocks));
    expect(quotableMessageSegments("user", blocks)).not.toBe(
      quotableMessageSegments("bot", blocks),
    );
  });
});

describe("truncateQuoteExcerpt", () => {
  it("leaves short excerpts untouched", () => {
    expect(truncateQuoteExcerpt("short")).toBe("short");
  });

  it("caps at the contract limit", () => {
    expect(truncateQuoteExcerpt("x".repeat(REPLY_QUOTE_MAX_LENGTH + 50))).toHaveLength(
      REPLY_QUOTE_MAX_LENGTH,
    );
  });

  it("does not split a surrogate pair at the boundary", () => {
    const excerpt = "x".repeat(REPLY_QUOTE_MAX_LENGTH - 1) + "😀";
    const truncated = truncateQuoteExcerpt(excerpt + "tail");
    expect(truncated).toHaveLength(REPLY_QUOTE_MAX_LENGTH - 1);
    expect(truncated).toBe("x".repeat(REPLY_QUOTE_MAX_LENGTH - 1));
  });
});

it("preserves the order of visible tool steps between text and charts and hides raw activity", () => {
  const before = { kind: "text", text: "Checking stock" } satisfies MessageBlock;
  const activity = {
    kind: "progress",
    text: "Internal activity",
    activity: true,
  } satisfies MessageBlock;
  const steps = {
    kind: "steps",
    steps: [{ label: "Read inventory", count: 1 }],
  } satisfies MessageBlock;
  const after = { kind: "text", text: "All set" } satisfies MessageBlock;
  expect(hasVisibleMessagePresentation([steps])).toBe(false);
  expect(hasVisibleMessagePresentation([steps], true)).toBe(true);
  expect(hasVisibleMessagePresentation([activity], true)).toBe(false);
  expect(hasVisibleMessagePresentation([{ kind: "steps", steps: [] }], true)).toBe(false);
  expect(messageCardSegments([before, activity, steps, after])).toEqual([
    { kind: "content", blocks: [before, after] },
  ]);
  const chart = {
    kind: "chart",
    name: "Stock",
    spec: { marks: [{ type: "barY", options: { x: "item", y: "qty" } }] },
    data: [{ item: "A", qty: 1 }],
  } satisfies MessageBlock;
  expect(messageCardSegments([before, activity, steps, chart, after], true)).toEqual([
    { kind: "content", blocks: [before] },
    { kind: "steps", block: steps },
    { kind: "chart", block: chart },
    { kind: "content", blocks: [after] },
  ]);
});
