import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { teamChatAmbientPrompt, teamChatPrompt, teamChatResponseText } from "./team-chat-bridge.js";

describe("team chat bridge helpers", () => {
  it("attributes an external speaker without changing their message", () => {
    expect(teamChatPrompt("slack", "Ada Lovelace", "Review the launch plan")).toBe(
      "Slack message from Ada Lovelace:\n\nReview the launch plan",
    );
  });

  it("keeps provider IDs out of ambient conversation context", () => {
    const prompt = teamChatAmbientPrompt({
      provider: "slack",
      channelId: "G123",
      channelName: "leadership",
      rules: "Engage on launch risks.",
      messages: [{ senderName: "Pat", senderId: "U123", content: "Launch moved to Friday." }],
    });
    expect(prompt).toContain("Slack channel update from #leadership.");
    expect(prompt).toContain("Pat: Launch moved to Friday.");
    expect(prompt).not.toContain("G123");
    expect(prompt).not.toContain("U123");
  });

  it("returns written agent output without leaking tool or computer blocks", () => {
    const blocks: MessageBlock[] = [
      { kind: "progress", text: "Searching" },
      { kind: "text", text: "The plan is ready." },
      { kind: "meta", text: "internal metadata" },
    ];
    expect(teamChatResponseText(blocks)).toBe("The plan is ready.");
    expect(teamChatResponseText([])).toBe("Bot completed the request without a written reply.");
  });

  it("delivers Page-only and mixed results without IDs, while keeping ordinary text fragments joined", () => {
    const card = { kind: "page", pageId: "private-id", version: 1, title: "Plan" } as const;
    expect(teamChatResponseText([card], "Bot", true)).toBe("Plan");
    expect(
      teamChatResponseText([
        { kind: "text", text: "I made " },
        { kind: "text", text: "[Plan](pa" },
        { kind: "text", text: "ge:private-id)." },
        card,
        { ...card, pageId: "private-other", title: "Details" },
      ]),
    ).toBe("I made Plan.\nDetails");
    expect(teamChatResponseText([], "Bot", true)).toBe("");
  });
});
