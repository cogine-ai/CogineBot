import { useLingui } from "@lingui/react/macro";
import { usageCheckView } from "@rakazo/chat-ui/usage-check";
import type { UsageCheck } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import {
  ChartNoAxesColumn,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Clock3,
  Hourglass,
  Repeat2,
  Timer,
  TrendingUp,
  Zap,
} from "lucide-react";
import { useState } from "react";
import {
  ConversationCard,
  ConversationCardHeader,
  ConversationCardStatus,
} from "./ai/ConversationCard";

const rowIcons = { routine: Repeat2, first: Zap, queue: Hourglass, longest: Clock3 };

export function UsageCheckCard({ check }: { check: UsageCheck }) {
  const { t, i18n } = useLingui();
  const [expanded, setExpanded] = useState(!check.automatic);
  const view = usageCheckView(check, i18n.locale, {
    title: t`Usage and performance`,
    period: t`Last 7 days`,
    tokens: t`Recorded tokens`,
    runs: t`Runs`,
    failed: t`Failed`,
    unknown: t`Not recorded`,
    empty: t`No runs or usage recorded in this chat in the last 7 days.`,
    first: t`Median first reply`,
    queue: t`Median queue time`,
    longest: t`Longest run`,
    routine: t`Routine tokens`,
    missing: (count) => t`Missing token totals (${count})`,
    failures: (failed, total) =>
      t`In the last 24 hours, ${failed} of ${total} runs failed. Check the latest failure before retrying.`,
    slow: (slow, total) =>
      t`In the last 24 hours, ${slow} of ${total} first replies took at least 30 seconds. Check the queue time.`,
    spike: t`Token usage`,
    recent: t`Last 24 hours`,
    baseline: t`Avg. per active day`,
  });
  if (view.empty)
    return (
      <p data-testid="usage-check-empty" className="text-[15px]">
        {view.empty}
      </p>
    );

  const { comparison } = view;
  const insight = comparison ? (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[13px] font-medium">{comparison.title}</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.07] px-1.5 py-0.5 text-xs font-semibold tabular-nums">
          <TrendingUp aria-hidden size={13} />
          {comparison.multiple}
        </span>
      </div>
      <dl className="grid grid-cols-[fit-content(40%)_minmax(1rem,1fr)_fit-content(40%)] items-center gap-x-3 gap-y-2 text-[13px]">
        {comparison.bars.map(({ label, fraction, value }) => (
          <div key={label} className="contents">
            <dt className="wrap-anywhere text-muted-foreground">{label}</dt>
            <dd className="col-span-2 grid grid-cols-subgrid items-center">
              <span aria-hidden className="h-1.5 overflow-hidden rounded-full bg-foreground/[0.07]">
                <span
                  className={cn(
                    "block h-full rounded-full",
                    fraction === 1 ? "bg-foreground" : "bg-muted-foreground",
                  )}
                  style={{ width: `${fraction * 100}%` }}
                />
              </span>
              <span className="wrap-anywhere text-end font-medium tabular-nums">{value}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  ) : view.notice ? (
    <div className="flex items-start gap-2.5 text-[13px] leading-5">
      {check.alert === "failures" ? (
        <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0 text-destructive" />
      ) : (
        <Timer aria-hidden size={16} className="mt-0.5 shrink-0 text-warning" />
      )}
      <p className="text-pretty">{view.notice}</p>
    </div>
  ) : null;
  const automatic = check.automatic && Boolean(insight);

  return (
    <ConversationCard
      data-testid="usage-check-card"
      className="gap-0 overflow-hidden rounded-2xl p-0"
    >
      <div className="px-4 pb-4 pt-3 sm:px-5">
        <ConversationCardHeader
          icon={<ChartNoAxesColumn size={19} strokeWidth={2.4} className="text-foreground" />}
          title={<span className="font-semibold">{view.title}</span>}
          wrapTitle
          trailing={
            automatic ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-mr-2 gap-1 text-muted-foreground"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? t`Collapse` : t`Details`}
                {expanded ? <ChevronUp /> : <ChevronDown />}
              </Button>
            ) : (
              <ConversationCardStatus tone="neutral">{view.period}</ConversationCardStatus>
            )
          }
        />
        {automatic && <div className="mt-2">{insight}</div>}
        {(!automatic || expanded) && (
          <div className="mt-3">
            {automatic && (
              <div className="mb-2 flex items-center gap-3 text-xs font-medium text-muted-foreground">
                {view.period}
                <span aria-hidden className="h-px flex-1 bg-border" />
              </div>
            )}
            <dl className="grid grid-cols-[minmax(min-content,1.75fr)_minmax(0,1fr)_minmax(0,0.85fr)] gap-x-3">
              {view.stats.map(({ key, label, value }) => (
                <div key={key} className="flex min-w-0 flex-col-reverse justify-end gap-1">
                  <dt className="wrap-anywhere text-xs text-muted-foreground">{label}</dt>
                  <dd
                    className={cn(
                      "min-h-8 content-end wrap-anywhere text-[25px] font-semibold leading-8 tracking-tight tabular-nums",
                      key === "failed" && check.failed > 0 && "text-destructive",
                      key === "tokens" && check.tokens !== null && "whitespace-nowrap",
                      key === "tokens" && check.tokens === null && "text-base tracking-normal",
                      value.length > 9 && "text-lg",
                      value.length > 12 && "text-base",
                      value.length > 15 && "text-xs",
                    )}
                  >
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            {view.missing && <p className="mt-2 text-xs text-muted-foreground">{view.missing}</p>}
            {view.rows.length > 0 && (
              <dl className="mt-4 grid gap-2.5 border-t border-border pt-3.5 text-[13px] leading-5">
                {view.rows.map(({ key, label, value }) => {
                  const Icon = rowIcons[key];
                  return (
                    <div key={key} className="flex items-center justify-between gap-3">
                      <dt className="flex items-center gap-2.5 text-muted-foreground">
                        <Icon aria-hidden size={15} strokeWidth={1.7} className="shrink-0" />
                        {label}
                      </dt>
                      <dd className="shrink-0 font-medium tabular-nums">{value}</dd>
                    </div>
                  );
                })}
              </dl>
            )}
          </div>
        )}
      </div>
      {!automatic && insight && (
        <div className="border-t border-border bg-muted/50 px-4 py-3.5 sm:px-5">{insight}</div>
      )}
    </ConversationCard>
  );
}
