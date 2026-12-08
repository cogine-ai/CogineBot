import type { BotHoldingSummary, BotHoldingWaitKind } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { formatHoldingNextTime, formatHoldingSummaryLine } from "./holding-summary";

const labels = {
  stuck: (title: string) => `Stuck: ${title}`,
  holding: (count: number) => `Holding ${count}`,
  next: (time: string) => `next ${time}`,
  waitKind: (kind: BotHoldingWaitKind) =>
    kind === "t3_thread" ? "T3" : kind === "owner" ? "Owner" : "Running",
};

describe("holding-summary", () => {
  it("returns null when bot has no open holdings or stuck items", () => {
    const empty: BotHoldingSummary = {
      botId: "bot-1",
      openCount: 0,
      parkedCount: 1,
      nextWakeAt: null,
      standingNextWakeAt: new Date(2026, 11, 7, 15, 0).toISOString(),
      attentionTitle: null,
      waitKinds: [],
    };
    expect(formatHoldingSummaryLine(empty, labels, new Date(2026, 11, 7, 10, 0))).toBeNull();
    expect(formatHoldingSummaryLine(undefined, labels)).toBeNull();
  });

  it("prioritizes stuck attention title over open count", () => {
    const stuck: BotHoldingSummary = {
      botId: "bot-1",
      openCount: 3,
      parkedCount: 0,
      nextWakeAt: new Date(2026, 11, 7, 14, 30).toISOString(),
      standingNextWakeAt: null,
      attentionTitle: "Deploy staging",
      waitKinds: ["t3_thread"],
    };
    expect(formatHoldingSummaryLine(stuck, labels, new Date(2026, 11, 7, 10, 0))).toBe(
      "Stuck: Deploy staging",
    );
  });

  it("formats open holdings with wait kinds and same-day next wake time", () => {
    const now = new Date(2026, 11, 7, 10, 0);
    const wake = new Date(2026, 11, 7, 14, 5);
    const active: BotHoldingSummary = {
      botId: "bot-1",
      openCount: 2,
      parkedCount: 0,
      nextWakeAt: wake.toISOString(),
      standingNextWakeAt: null,
      attentionTitle: null,
      waitKinds: ["t3_thread", "owner"],
    };
    expect(formatHoldingSummaryLine(active, labels, now)).toBe(
      "Holding 2 · T3 / Owner · next 14:05",
    );
  });

  it("includes month and day when next wake is on another day", () => {
    const now = new Date(2026, 11, 7, 22, 0);
    const tomorrow = new Date(2026, 11, 8, 9, 30);
    expect(formatHoldingNextTime(tomorrow.toISOString(), now)).toBe("12/8 09:30");
  });

  it("ignores invalid ISO dates gracefully", () => {
    expect(formatHoldingNextTime("not-a-date")).toBeNull();
    expect(formatHoldingNextTime(null)).toBeNull();
  });
});
