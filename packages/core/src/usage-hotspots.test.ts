import { describe, expect, it } from "vitest";
import {
  buildUsageHotspots,
  formatUsageSharePercent,
  primaryUsageHotspot,
  USAGE_HOTSPOT_MIN_TOTAL_TOKENS,
} from "./usage-hotspots.js";

describe("usage hotspots", () => {
  it("ranks bots by token total, computes shares against total volume, and caps to top N", () => {
    const result = buildUsageHotspots(
      [
        { botId: "b1", botName: "Market Sentinel", totalTokens: 600_000, modelCalls: 40 },
        { botId: "b2", botName: "Chief", totalTokens: 250_000, modelCalls: 25 },
        { botId: "b3", botName: "Digest", totalTokens: 150_000, modelCalls: 15 },
        { botId: "b4", botName: "Zero", totalTokens: 0, modelCalls: 2 },
      ],
      7,
      2,
    );
    expect(result.windowDays).toBe(7);
    expect(result.totalTokens).toBe(1_000_000);
    expect(result.bots).toEqual([
      { botId: "b1", botName: "Market Sentinel", totalTokens: 600_000, modelCalls: 40, share: 0.6 },
      { botId: "b2", botName: "Chief", totalTokens: 250_000, modelCalls: 25, share: 0.25 },
    ]);
  });

  it("identifies a primary hotspot only when multiple bots are active and volume exceeds minimum", () => {
    const concentrated = buildUsageHotspots([
      { botId: "b1", botName: "Market Sentinel", totalTokens: 120_000, modelCalls: 12 },
      { botId: "b2", botName: "Chief", totalTokens: 80_000, modelCalls: 8 },
    ]);
    expect(primaryUsageHotspot(concentrated)?.botId).toBe("b1");
    expect(formatUsageSharePercent(concentrated.bots[0]!.share)).toBe(60);

    // Single bot -> never a concentration alarm, even when unattributed usage is present.
    const singleBot = buildUsageHotspots([
      { botId: "b1", botName: "Chief", totalTokens: 500_000, modelCalls: 20 },
    ]);
    expect(primaryUsageHotspot(singleBot)).toBeNull();
    const singleBotPlusUnattributed = buildUsageHotspots([
      { botId: "b1", botName: "Chief", totalTokens: 120_000, modelCalls: 10 },
      { botId: null, botName: null, totalTokens: 80_000, modelCalls: 5 },
    ]);
    expect(primaryUsageHotspot(singleBotPlusUnattributed)).toBeNull();

    // Below minimum volume -> never a concentration alarm.
    const tiny = buildUsageHotspots([
      {
        botId: "b1",
        botName: "Market Sentinel",
        totalTokens: USAGE_HOTSPOT_MIN_TOTAL_TOKENS - 10_000,
        modelCalls: 2,
      },
      { botId: "b2", botName: "Chief", totalTokens: 5_000, modelCalls: 1 },
    ]);
    expect(primaryUsageHotspot(tiny)).toBeNull();

    // Balanced usage (<40% top share) -> no alarm.
    const balanced = buildUsageHotspots([
      { botId: "b1", botName: "A", totalTokens: 350_000, modelCalls: 10 },
      { botId: "b2", botName: "B", totalTokens: 330_000, modelCalls: 10 },
      { botId: "b3", botName: "C", totalTokens: 320_000, modelCalls: 10 },
    ]);
    expect(primaryUsageHotspot(balanced)).toBeNull();
  });

  it("preserves null botId and deleted bot entries without throwing", () => {
    const result = buildUsageHotspots([
      { botId: null, botName: null, totalTokens: 150_000, modelCalls: 5 },
      { botId: "deleted-bot", botName: null, totalTokens: 50_000, modelCalls: 3 },
    ]);
    expect(result.bots[0]).toMatchObject({ botId: null, botName: null, share: 0.75 });
    expect(primaryUsageHotspot(result)).toBeNull();
  });
});
