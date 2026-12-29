import type { UsageCheck } from "@rakazo/contracts";

type Labels = {
  title: string;
  period: string;
  tokens: string;
  runs: string;
  failed: string;
  unknown: string;
  empty: string;
  first: string;
  queue: string;
  longest: string;
  routine: string;
  missing: (count: string) => string;
  failures: (failed: string, total: string) => string;
  slow: (slow: string, total: string) => string;
  spike: string;
  recent: string;
  baseline: string;
};

function duration(ms: number, locale: string) {
  const [scale, unit] =
    ms >= 3_600_000
      ? ([3_600_000, "hour"] as const)
      : ms >= 60_000
        ? ([60_000, "minute"] as const)
        : ms >= 1000
          ? ([1000, "second"] as const)
          : ([1, "millisecond"] as const);
  try {
    return new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits: 1 }).format(
      ms / scale,
    );
  } catch {
    // Some mobile runtimes support decimal formatting but not duration units.
    return `${new Intl.NumberFormat(locale).format(ms)} ms`;
  }
}

export function usageCheckView(check: UsageCheck, locale: string, labels: Labels) {
  const number = new Intl.NumberFormat(locale).format;
  const notice =
    check.alert === "failures"
      ? labels.failures(number(check.recentFailed), number(check.recentRuns))
      : check.alert === "slow"
        ? labels.slow(number(check.recentSlow), number(check.recentReplies))
        : undefined;
  // Compare only the two measured periods. Missing totals cannot establish a trend.
  const { recentTokens, typicalTokens } = check;
  const comparison =
    check.alert === "tokens" &&
    !check.missingTokens &&
    typicalTokens !== null &&
    typicalTokens > 0 &&
    recentTokens !== null &&
    recentTokens > typicalTokens
      ? {
          title: labels.spike,
          multiple: `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(recentTokens / typicalTokens)}×`,
          bars: [
            { label: labels.recent, value: number(recentTokens), fraction: 1 },
            {
              label: labels.baseline,
              value: number(typicalTokens),
              fraction: typicalTokens / recentTokens,
            },
          ],
        }
      : undefined;
  const rows: { key: "routine" | "first" | "queue" | "longest"; label: string; value: string }[] =
    [];
  if (check.routineTokens !== null)
    rows.push({ key: "routine", label: labels.routine, value: number(check.routineTokens) });
  for (const [key, ms] of [
    ["first", check.firstReplyMs],
    ["queue", check.queueMs],
    ["longest", check.longestMs],
  ] as const) {
    if (ms !== null) rows.push({ key, label: labels[key], value: duration(ms, locale) });
  }
  return {
    title: labels.title,
    period: labels.period,
    empty: !check.runs && check.tokens === null && !check.missingTokens ? labels.empty : undefined,
    notice,
    comparison,
    stats: [
      {
        key: "tokens",
        label: labels.tokens,
        value: check.tokens === null ? labels.unknown : number(check.tokens),
      },
      { key: "runs", label: labels.runs, value: number(check.runs) },
      { key: "failed", label: labels.failed, value: number(check.failed) },
    ],
    rows,
    missing: check.missingTokens ? labels.missing(number(check.missingTokens)) : undefined,
  };
}
