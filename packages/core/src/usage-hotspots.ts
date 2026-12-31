import type { UsageBotHotspot, UsageHotspots } from "@rakazo/contracts";

export const USAGE_HOTSPOT_WINDOW_DAYS = 7;
export const USAGE_HOTSPOT_MAX_BOTS = 6;
export const USAGE_HOTSPOT_SHARE_THRESHOLD = 0.4;
export const USAGE_HOTSPOT_MIN_TOTAL_TOKENS = 100_000;

export type RawBotUsageAggregate = {
  botId: string | null;
  botName: string | null;
  totalTokens: number;
  modelCalls: number;
};

/**
 * Aggregates per-bot token usage into a ranked top-N hotspot breakdown with shares over the
 * full window total (including bots outside the top-N cap).
 */
export function buildUsageHotspots(
  rows: readonly RawBotUsageAggregate[],
  windowDays = USAGE_HOTSPOT_WINDOW_DAYS,
  maxBots = USAGE_HOTSPOT_MAX_BOTS,
): UsageHotspots {
  const merged = new Map<string, RawBotUsageAggregate>();
  for (const row of rows) {
    const tokens = Math.max(0, Math.trunc(row.totalTokens));
    const calls = Math.max(0, Math.trunc(row.modelCalls));
    if (tokens === 0) continue;
    const key = row.botId ?? "__unattributed__";
    const existing = merged.get(key);
    if (existing) {
      existing.totalTokens += tokens;
      existing.modelCalls += calls;
      if (!existing.botName && row.botName) existing.botName = row.botName;
    } else {
      merged.set(key, {
        botId: row.botId,
        botName: row.botName,
        totalTokens: tokens,
        modelCalls: calls,
      });
    }
  }
  const sorted = [...merged.values()].sort(
    (a, b) =>
      b.totalTokens - a.totalTokens ||
      b.modelCalls - a.modelCalls ||
      (a.botId ?? "").localeCompare(b.botId ?? ""),
  );
  const totalTokens = sorted.reduce((sum, entry) => sum + entry.totalTokens, 0);
  if (totalTokens === 0) {
    return { windowDays, totalTokens: 0, bots: [] };
  }
  const bots: UsageBotHotspot[] = sorted.slice(0, maxBots).map((entry) => ({
    botId: entry.botId,
    botName: entry.botName,
    totalTokens: entry.totalTokens,
    modelCalls: entry.modelCalls,
    share: Math.min(1, Math.max(0, entry.totalTokens / totalTokens)),
  }));
  return { windowDays, totalTokens, bots };
}

/**
 * Highlights a single bot driving an outsized share of recent token consumption.
 * Requires at least two active bots and >= 100k tokens so small or single-bot spaces do not
 * receive false alarms.
 */
export function primaryUsageHotspot(hotspots?: UsageHotspots | null): UsageBotHotspot | null {
  if (!hotspots) return null;
  if (hotspots.totalTokens < USAGE_HOTSPOT_MIN_TOTAL_TOKENS) return null;
  const activeBotCount = hotspots.bots.filter((entry) => entry.botId !== null).length;
  if (activeBotCount < 2) return null;
  const top = hotspots.bots[0];
  if (!top || top.botId === null) return null;
  if (top.share < USAGE_HOTSPOT_SHARE_THRESHOLD) return null;
  return top;
}

export function formatUsageSharePercent(share: number): number {
  if (!Number.isFinite(share)) return 0;
  return Math.min(100, Math.max(0, Math.round(share * 100)));
}
