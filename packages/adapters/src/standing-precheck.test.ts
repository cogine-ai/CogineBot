import { describe, expect, it, vi } from "vitest";
import { createHoldingTimerPrecheck, readHoldingBudgetConfig } from "./standing-precheck.js";

function fakeTx(recentRunOffsetsMin: number[], now: Date) {
  const recentRuns = recentRunOffsetsMin
    .map((offsetMin) => ({ createdAt: new Date(now.getTime() - offsetMin * 60_000) }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return {
    computerExecutionLease: {
      findFirst: vi.fn(async () => null),
    },
    run: {
      findMany: vi.fn(async () => recentRuns),
    },
  };
}

const holding = {
  id: "h-1",
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-1",
  kind: "held",
  quietIfNothingNew: false,
  cadenceMinutes: 5,
  lastLookAt: null,
};

describe("standing-precheck burst spacing and convergence signal", () => {
  it("parses burst config defaults and overrides", () => {
    expect(readHoldingBudgetConfig({})).toEqual({
      maxWakesPerBotHour: 6,
      burstThreshold: 3,
      burstWindowMinutes: 15,
      burstMinSpacingMinutes: 10,
    });
    expect(
      readHoldingBudgetConfig({
        HOLDING_MAX_WAKES_PER_BOT_HOUR: "8",
        HOLDING_BURST_THRESHOLD: "4",
        HOLDING_BURST_WINDOW_MINUTES: "20",
        HOLDING_BURST_MIN_SPACING_MINUTES: "12",
      }),
    ).toEqual({
      maxWakesPerBotHour: 8,
      burstThreshold: 4,
      burstWindowMinutes: 20,
      burstMinSpacingMinutes: 12,
    });
  });

  it("defers a 4th rapid-fire holding wake within 15 minutes until 10 minutes after the latest run", async () => {
    const now = new Date("2026-12-29T07:30:00.000Z");
    const precheck = createHoldingTimerPrecheck({ config: readHoldingBudgetConfig({}) });
    // 3 wakes in the last 12 minutes; latest was 2 minutes ago -> defer by 8 minutes.
    const tx = fakeTx([12, 7, 2], now);
    const result = await precheck({ tx: tx as never, holding, now });
    expect(result).toEqual({
      decision: "defer",
      retryAt: new Date(now.getTime() + 8 * 60_000),
    });
  });

  it("evaluates burst windows longer than one hour independently of the hourly cap", async () => {
    const now = new Date("2026-12-29T07:30:00.000Z");
    const precheck = createHoldingTimerPrecheck({
      config: { ...readHoldingBudgetConfig({}), burstWindowMinutes: 120 },
    });
    const tx = fakeTx([90, 70, 2], now);
    const result = await precheck({ tx: tx as never, holding, now });
    expect(result).toEqual({
      decision: "defer",
      retryAt: new Date(now.getTime() + 8 * 60_000),
    });
    expect(tx.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gt: new Date(now.getTime() - 120 * 60_000) },
        }),
      }),
    );
  });

  it("allows normal spaced wakes and adds a visible convergence signal near the hourly limit", async () => {
    const now = new Date("2026-12-29T07:30:00.000Z");
    const precheck = createHoldingTimerPrecheck({ config: readHoldingBudgetConfig({}) });
    // 4 prior wakes well-spaced across the past hour -> wake #5 of 6 includes convergence guidance.
    const tx = fakeTx([52, 40, 28, 16], now);
    const result = await precheck({ tx: tx as never, holding, now });
    expect(result).toEqual({
      decision: "wake",
      deferredNote: expect.stringContaining("Holding wake 5 of 6 this hour"),
    });
  });
});
