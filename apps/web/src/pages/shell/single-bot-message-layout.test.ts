import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { continuesSingleBotGroup } from "./single-bot-message-layout";

function message(
  id: string,
  offset: number,
  overrides: Partial<ThreadMessage> = {},
): ThreadMessage {
  return {
    id,
    threadId: "thread",
    seq: 0,
    role: "bot",
    blocks: [{ kind: "text", text: "Reply" }],
    createdAt: new Date(Date.UTC(2026, 0, 1) + offset).toISOString(),
    ...overrides,
  };
}

describe("single Bot message groups", () => {
  const botId = "chief";
  const previous = message("first", 0);

  it("joins consecutive messages at the five-minute boundary using the active Bot for older rows", () => {
    const next = message("second", 300_000, { botId });
    expect(continuesSingleBotGroup(previous, next, botId, new Set())).toBe(true);
    expect(continuesSingleBotGroup(previous, message("late", 300_001), botId, new Set())).toBe(
      false,
    );
  });

  it("starts a group on a different sender, system row, or time separator", () => {
    const next = message("second", 1);
    expect(
      continuesSingleBotGroup(previous, message("peer", 1, { botId: "peer" }), botId, new Set()),
    ).toBe(false);
    expect(
      continuesSingleBotGroup(previous, message("user", 1, { role: "user" }), botId, new Set()),
    ).toBe(false);
    expect(
      continuesSingleBotGroup(message("system", 0, { role: "system" }), next, botId, new Set()),
    ).toBe(false);
    expect(continuesSingleBotGroup(previous, next, botId, new Set([next.id]))).toBe(false);
  });

  it("joins consecutive user messages and treats an intervening voice card as a boundary", () => {
    const first = message("first", 0, { role: "user" });
    const second = message("second", 1, { role: "user" });
    expect(continuesSingleBotGroup(first, second, botId, new Set())).toBe(true);
    expect(continuesSingleBotGroup(first, { ...second, teammate: "Blair" }, botId)).toBe(false);
    expect(continuesSingleBotGroup(undefined, second, botId, new Set())).toBe(false);
  });
});
