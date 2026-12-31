import { describe, expect, it } from "vitest";
import { historyMessageText, mergeHistorySourceReferences } from "./history-retrieval.js";

describe("local history retrieval (pure helpers)", () => {
  it("omits confidential peer messages from extracted history text", () => {
    expect(
      historyMessageText([
        { kind: "text", text: "visible line" },
        {
          kind: "bot_message_received",
          fromBotId: "bot-a",
          fromBotName: "Bot A",
          text: "secret budget",
          confidential: true,
        },
        {
          kind: "bot_message_sent",
          toBotId: "bot-b",
          toBotName: "Bot B",
          text: "secret follow-up",
          confidential: true,
        },
        {
          kind: "text",
          text: "confidential reply text",
          confidential: true,
        },
        {
          kind: "bot_message_received",
          fromBotId: "bot-c",
          fromBotName: "Bot C",
          text: "normal peer update",
        },
      ]),
    ).toBe("visible line\nnormal peer update");
  });

  it("retains an original before its linked outcomes when citations fill the card", () => {
    const reference = (messageId: string) => ({ threadId: "thread", messageId });
    const original = reference("original");
    const outcomes = Array.from({ length: 5 }, (_, index) => reference(`outcome-${index}`));
    expect(
      mergeHistorySourceReferences([reference("earlier"), original], [original, ...outcomes]),
    ).toEqual([original, ...outcomes.slice(0, 4)]);
  });

  it("omits non-text secrets, progress, and commands from retrieved text", () => {
    expect(
      historyMessageText([
        { kind: "text", text: "visible" },
        { kind: "secret_prompt", text: "hidden" },
        { kind: "progress", text: "trace" },
      ]),
    ).toBe("visible");
  });
});
