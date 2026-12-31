import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  attachmentLabels,
  isCollapsibleLongBotMessage,
  LONG_BOT_MESSAGE_CHAR_THRESHOLD,
  LONG_BOT_MESSAGE_LINE_THRESHOLD,
  latestBotTextMessageId,
  messageAttachmentLabels,
  messageBlocksForQuestionCards,
} from "./message-presentation.js";

const choice: MessageBlock = {
  kind: "choice",
  question: "Pick one.",
  options: [{ id: "a", label: "A", letter: "A" }],
};

describe("visible choice question projection", () => {
  it("pairs one card with at most one exact narration and retains later identical prose", () => {
    const before: MessageBlock = { kind: "text", text: "  Pick one.  " };
    const after: MessageBlock = { kind: "text", text: "Pick one." };
    const blocks = Object.freeze([before, choice, after]);
    expect(messageBlocksForQuestionCards(blocks, true)).toEqual([choice, after]);
  });
  it("pairs repeated cards separately without removing excess prose", () => {
    const text: MessageBlock = { kind: "text", text: "Pick one." };
    const blocks = [text, choice, text, choice, text];
    expect(messageBlocksForQuestionCards(blocks, true)).toEqual([choice, choice, text]);
    expect(messageBlocksForQuestionCards(blocks, false)).toBe(blocks);
  });
  it("removes just the duplicate standalone question without changing saved blocks", () => {
    const blocks: MessageBlock[] = [
      { kind: "text", text: "Before." },
      { kind: "text", text: "Pick one." },
      choice,
      { kind: "text", text: "Pick one. Then explain why." },
    ];
    expect(messageBlocksForQuestionCards(blocks, true)).toEqual([blocks[0], choice, blocks[3]]);
    expect(blocks).toHaveLength(4);
  });
  it("keeps text fallback when a card cannot render or has been dismissed", () => {
    const blocks: MessageBlock[] = [{ kind: "text", text: "Pick one." }, choice];
    expect(messageBlocksForQuestionCards(blocks, false)).toBe(blocks);
    expect(
      messageBlocksForQuestionCards([blocks[0]!, { ...choice, answerId: "_dismissed" }], true),
    ).toEqual([blocks[0], { ...choice, answerId: "_dismissed" }]);
  });
  it("does not let a dismissed or unrenderable card consume additional narration", () => {
    const text: MessageBlock = { kind: "text", text: "Pick one." };
    const dismissed = { ...choice, answerId: "_dismissed" };
    expect(messageBlocksForQuestionCards([text, choice, text, dismissed], true)).toEqual([
      choice,
      text,
      dismissed,
    ]);
    expect(messageBlocksForQuestionCards([text, dismissed, text], true)).toEqual([
      text,
      dismissed,
      text,
    ]);
  });
  it("pairs approval narration once while retaining a repeated later sentence", () => {
    const approval: MessageBlock = {
      kind: "ask",
      text: "Approve?",
      actions: [{ id: "yes", label: "Yes" }],
    };
    const text: MessageBlock = { kind: "text", text: "Approve?" };
    expect(messageBlocksForQuestionCards([text, approval, text], false)).toEqual([approval, text]);
  });
  it("preserves an approval card and removes only its duplicate narration", () => {
    const approval: MessageBlock = {
      kind: "ask",
      text: "Approve?",
      actions: [{ id: "yes", label: "Yes" }],
    };
    const text: MessageBlock = { kind: "text", text: "Approve?" };
    expect(messageBlocksForQuestionCards([text, approval], false)).toEqual([approval]);
    expect(
      messageBlocksForQuestionCards([approval, { ...choice, question: "Approve?" }], true),
    ).toEqual([approval, { ...choice, question: "Approve?" }]);
  });
  it("does not strip user prose that merely mentions an option or a similar question", () => {
    const text: MessageBlock = { kind: "text", text: "Please pick one." };
    expect(messageBlocksForQuestionCards([text, choice], true)).toEqual([text, choice]);
  });
});

describe("duplicate attachment display", () => {
  it("distinguishes equal-name/equal-size files using original immutable IDs", () => {
    const files = [
      { id: "a", name: "报告.txt", size: 12 },
      { id: "b", name: "报告.txt", size: 12 },
      { id: "c", name: "other.txt", size: 12 },
    ];
    expect([...attachmentLabels(files)]).toEqual([
      ["a", "1 · 12 B"],
      ["b", "2 · 12 B"],
    ]);
    expect(files[0]!.name).toBe("报告.txt");
    expect(attachmentLabels([files[1]!, files[2]!]).size).toBe(0);
  });
});

it("distinguishes duplicate-name versions across loaded messages without counting the same artifact twice", () => {
  const file = (artifactId: string): MessageBlock => ({
    kind: "file",
    artifactId,
    name: "report.txt",
    mimeType: "text/plain",
    size: 7,
  });
  const labels = messageAttachmentLabels([
    { blocks: [file("a")] },
    { blocks: [file("b"), file("a")] },
  ]);
  expect([...labels]).toEqual([
    ["a", "1 · 7 B"],
    ["b", "2 · 7 B"],
  ]);
});

describe("long historical bot message collapsing", () => {
  const longByChars = "A".repeat(LONG_BOT_MESSAGE_CHAR_THRESHOLD);
  const longByLines = Array.from(
    { length: LONG_BOT_MESSAGE_LINE_THRESHOLD },
    (_, i) => `Line ${i}`,
  ).join("\n");

  it("collapses historical bot text exceeding character or line thresholds", () => {
    expect(isCollapsibleLongBotMessage(longByChars)).toBe(true);
    expect(isCollapsibleLongBotMessage(longByLines)).toBe(true);
    expect(isCollapsibleLongBotMessage("A".repeat(LONG_BOT_MESSAGE_CHAR_THRESHOLD - 1))).toBe(
      false,
    );
    expect(
      isCollapsibleLongBotMessage(
        Array.from({ length: LONG_BOT_MESSAGE_LINE_THRESHOLD - 1 }, (_, i) => `Line ${i}`).join(
          "\n",
        ),
      ),
    ).toBe(false);
  });

  it("never collapses latest, streaming, or force-expanded messages", () => {
    expect(isCollapsibleLongBotMessage(longByChars, { isLatest: true })).toBe(false);
    expect(isCollapsibleLongBotMessage(longByChars, { isStreaming: true })).toBe(false);
    expect(isCollapsibleLongBotMessage(longByChars, { forceExpanded: true })).toBe(false);
  });

  it("identifies the latest completed bot text message while ignoring user messages, peer receipts, and live progress", () => {
    expect(
      latestBotTextMessageId([
        { id: "m1", role: "bot", blocks: [{ kind: "text", text: "First report" }] },
        { id: "m2", role: "user", blocks: [{ kind: "text", text: "Follow up" }] },
        {
          id: "m3",
          role: "bot",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "b2",
              toBotName: "Helper",
              text: "Check this",
            },
          ],
        },
        { id: "progress:run-1", role: "bot", blocks: [{ kind: "text", text: "Streaming..." }] },
      ]),
    ).toBe("m1");

    expect(
      latestBotTextMessageId([
        { id: "m1", role: "bot", blocks: [{ kind: "text", text: "Old report" }] },
        { id: "m2", role: "bot", blocks: [{ kind: "text", text: "New report" }] },
        { id: "m3", role: "user", blocks: [{ kind: "text", text: "Thanks" }] },
      ]),
    ).toBe("m2");
  });
});
