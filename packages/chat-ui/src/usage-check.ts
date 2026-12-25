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
  spike: (actual: string, usual: string) => string;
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
        : check.alert === "tokens" && check.recentTokens !== null && check.typicalTokens !== null
          ? labels.spike(number(check.recentTokens), number(check.typicalTokens))
          : undefined;
  const rows: { label: string; value: string }[] = [];
  if (check.routineTokens !== null)
    rows.push({ label: labels.routine, value: number(check.routineTokens) });
  for (const [label, ms] of [
    [labels.first, check.firstReplyMs],
    [labels.queue, check.queueMs],
    [labels.longest, check.longestMs],
  ] as const) {
    if (ms !== null) rows.push({ label, value: duration(ms, locale) });
  }
  return {
    title: labels.title,
    period: labels.period,
    empty: !check.runs && check.tokens === null && !check.missingTokens ? labels.empty : undefined,
    notice,
    stats: [
      {
        label: labels.tokens,
        value: check.tokens === null ? labels.unknown : number(check.tokens),
      },
      { label: labels.runs, value: number(check.runs) },
      { label: labels.failed, value: number(check.failed) },
    ],
    rows,
    missing: check.missingTokens ? labels.missing(number(check.missingTokens)) : undefined,
  };
}
