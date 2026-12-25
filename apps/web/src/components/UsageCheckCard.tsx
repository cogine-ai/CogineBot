import { useLingui } from "@lingui/react/macro";
import { usageCheckView } from "@rakazo/chat-ui/usage-check";
import type { UsageCheck } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { Activity, ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import {
  ConversationCard,
  ConversationCardHeader,
  ConversationCardStatus,
} from "./ai/ConversationCard";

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
    spike: (actual, usual) =>
      t`I used ${actual} tokens in the last 24 hours, up from ${usual} per active day.`,
  });
  if (view.empty)
    return (
      <p data-testid="usage-check-empty" className="text-[15px]">
        {view.empty}
      </p>
    );
  return (
    <ConversationCard data-testid="usage-check-card">
      <ConversationCardHeader
        icon={<Activity />}
        title={view.title}
        wrapTitle
        trailing={
          check.automatic ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-mr-2 gap-1 text-muted-foreground"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? view.period : t`Details`}
              {expanded ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : (
            <ConversationCardStatus tone="neutral">{view.period}</ConversationCardStatus>
          )
        }
      />
      {view.notice && <p className="text-sm leading-relaxed">{view.notice}</p>}
      {expanded && (
        <>
          <dl className="grid grid-cols-[1.5fr_1fr_1fr] divide-x divide-border rounded-xl bg-muted/65 py-3">
            {view.stats.map(({ label, value }) => (
              <div key={label} className="flex min-w-0 flex-col gap-1 px-3">
                <dt className="wrap-anywhere text-xs text-muted-foreground">{label}</dt>
                <dd className="wrap-anywhere text-lg font-semibold leading-tight tabular-nums">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {view.rows.length > 0 && (
            <dl className="grid gap-2 text-sm">
              {view.rows.map(({ label, value }) => (
                <div key={label} className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="shrink-0 font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {view.missing && <p className="text-xs text-muted-foreground">{view.missing}</p>}
        </>
      )}
    </ConversationCard>
  );
}
