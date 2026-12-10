import { Trans, useLingui } from "@lingui/react/macro";
import type { BotT3Session, HoldingListItem } from "@rakazo/contracts";
import type { HoldingProgress } from "@rakazo/core";
import { Button, cn } from "@rakazo/ui-web";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  LoaderCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  readCollapsedHoldingProgress,
  writeCollapsedHoldingProgress,
} from "../../lib/bot-chat-preferences";
import { formatHoldingNextTime } from "../../lib/holding-summary";
import { formatToolActivityDuration } from "../../lib/tool-activity-view";

const FINISHED_VISIBLE_MS = 5000;
const PROGRESS_CARD_LIMIT = 3;

type FinishedHolding = { item: HoldingListItem; until: number };

function allocateProgressRows(rows: readonly HoldingProgress[], finished: FinishedHolding[]) {
  const waitingOnOwner = rows.filter((row) => row.waitingOnOwner);
  const finishingRows = finished
    .filter(({ item }) => !rows.some((row) => row.item.id === item.id))
    .slice(0, Math.max(0, PROGRESS_CARD_LIMIT - waitingOnOwner.length));
  const activeRows = [...waitingOnOwner, ...rows.filter((row) => !row.waitingOnOwner)].slice(
    0,
    PROGRESS_CARD_LIMIT - finishingRows.length,
  );
  return { activeRows, finishingRows, remaining: rows.length - activeRows.length };
}

export function useHoldingProgressView(
  scope: string | null,
  rows: readonly HoldingProgress[],
  items: readonly HoldingListItem[] | undefined,
) {
  const [previous, setPrevious] = useState({ scope, rows });
  const [finished, setFinished] = useState<FinishedHolding[]>([]);
  if (previous.scope !== scope || previous.rows !== rows) {
    setPrevious({ scope, rows });
    if (previous.scope !== scope) {
      setFinished([]);
    } else {
      const { activeRows } = allocateProgressRows(previous.rows, finished);
      const closed = activeRows.flatMap(({ item }) => {
        const current = items?.find(({ id }) => id === item.id);
        return current?.status === "done"
          ? [{ item: current, until: Date.now() + FINISHED_VISIBLE_MS }]
          : [];
      });
      if (closed.length) {
        const closedIds = new Set(closed.map(({ item }) => item.id));
        setFinished([...finished.filter(({ item }) => !closedIds.has(item.id)), ...closed]);
      }
    }
  }
  useEffect(() => {
    if (!finished.length) return;
    const until = Math.min(...finished.map((row) => row.until));
    const timer = window.setTimeout(
      () => {
        setFinished((current) => current.filter((row) => row.until > Date.now()));
      },
      Math.max(0, until - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [finished]);
  return allocateProgressRows(rows, finished);
}

export function HoldingProgressCard({
  view,
  botName,
  className,
  onOpenItem,
  onOpenAsk,
  onOpenSession,
  onOpenList,
}: {
  view: ReturnType<typeof useHoldingProgressView>;
  botName: string;
  className?: string;
  onOpenItem: (itemId: string) => void;
  onOpenAsk: (itemId: string) => void;
  onOpenSession: (session: BotT3Session) => void;
  onOpenList?: () => void;
}) {
  const { t } = useLingui();
  const pullRequestLabels = {
    checks_running: t`checks running`,
    checks_passed: t`checks passed`,
    checks_failed: t`checks failed`,
    merged: t`merged`,
  };
  const [collapsed, setCollapsed] = useState(readCollapsedHoldingProgress);
  const { activeRows, finishingRows, remaining: n } = view;
  if (!activeRows.length && !finishingRows.length) return null;
  function toggle(itemId: string) {
    const next = new Set(collapsed);
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    writeCollapsedHoldingProgress(next);
    setCollapsed(next);
  }

  return (
    <section
      aria-label={t`In progress`}
      data-holding-progress=""
      data-testid="holding-progress"
      className={cn(
        "rk-scroll rounded-xl border border-border bg-card text-card-foreground shadow-sm",
        className,
      )}
    >
      {activeRows.map(({ item, running, runningSince, waitingOnOwner, waitingOnPeer, peers }) => {
        const expanded = !collapsed.has(item.id);
        const Status = waitingOnOwner ? AlertCircle : running ? LoaderCircle : Clock3;
        const session = item.t3Session;
        const prNumber = item.pullRequest?.number;
        const duration = runningSince
          ? formatToolActivityDuration(Date.now() - Date.parse(runningSince))
          : null;
        const sessionLabel =
          session?.status === "running"
            ? t`T3 writing`
            : session?.status === "completed"
              ? t`T3 done`
              : t`T3 session`;
        const sessionState =
          session?.status === "failed"
            ? t`Failed`
            : session?.status === "blocked"
              ? t`Blocked`
              : null;
        return (
          <article
            key={item.id}
            className="border-b border-border px-3 py-2.5 last:border-b-0"
            data-testid="holding-progress-item"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Status
                aria-hidden="true"
                className={cn(
                  "size-4 shrink-0 text-muted-foreground",
                  waitingOnOwner && "text-warning",
                  Status === LoaderCircle && "motion-safe:animate-spin",
                )}
              />
              <button
                type="button"
                onClick={() => onOpenItem(item.id)}
                className="min-w-0 flex-1 truncate rounded-sm text-start text-sm font-medium hover:underline focus-visible:outline-ring"
                title={item.title}
              >
                {item.title}
              </button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={expanded ? t`Collapse` : t`Expand`}
                aria-expanded={expanded}
                onClick={() => toggle(item.id)}
              >
                {expanded ? (
                  <ChevronDown aria-hidden="true" />
                ) : (
                  <ChevronRight aria-hidden="true" className="rtl:rotate-180" />
                )}
              </Button>
            </div>
            {expanded ? (
              <div className="ms-6 space-y-1.5 py-1 text-xs text-muted-foreground">
                {item.stageNote ? (
                  <p className="truncate text-foreground" title={item.stageNote}>
                    {item.stageNote}
                  </p>
                ) : null}
                {running ? (
                  <div className="flex items-center justify-between gap-2">
                    <span>{t`${botName} running`}</span>
                    {duration ? <span className="shrink-0 tabular-nums">{duration}</span> : null}
                  </div>
                ) : null}
                {session ? (
                  session.session ? (
                    <button
                      type="button"
                      className="flex w-full min-w-0 items-center gap-1 rounded-sm text-start hover:text-foreground focus-visible:outline-ring"
                      onClick={() => onOpenSession(session)}
                    >
                      <span>{sessionLabel}</span>
                      {sessionState ? (
                        <span
                          className={cn(
                            "ms-auto",
                            session.status === "failed" && "text-destructive",
                          )}
                        >
                          {sessionState}
                        </span>
                      ) : null}
                      <ArrowUpRight
                        className={cn("size-3 shrink-0", !sessionState && "ms-auto")}
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <div className="flex justify-between gap-2">
                      <span>{sessionLabel}</span>
                      {sessionState ? <span>{sessionState}</span> : null}
                    </div>
                  )
                ) : null}
                {waitingOnOwner ? (
                  <button
                    type="button"
                    className="w-full rounded-sm text-start text-warning hover:underline focus-visible:outline-ring"
                    onClick={() => onOpenAsk(item.id)}
                  >
                    <Trans>Waiting on you</Trans>
                  </button>
                ) : null}
                {waitingOnPeer
                  ? (peers.length ? peers : [{ name: t`Teammate`, at: undefined }]).map(
                      ({ name, at }) => (
                        <div
                          key={`${name}:${at ?? ""}`}
                          className="flex items-center justify-between gap-2"
                        >
                          <span>{t`Waiting on ${name}`}</span>
                          {at ? (
                            <time className="shrink-0 tabular-nums" dateTime={at}>
                              {formatHoldingNextTime(at)}
                            </time>
                          ) : null}
                        </div>
                      ),
                    )
                  : null}
                {item.pullRequest ? (
                  <a
                    className="flex min-w-0 items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-ring"
                    href={item.pullRequest.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>{t`PR #${prNumber}`}</span>
                    {item.pullRequest.status ? (
                      <span
                        className={cn(
                          "ms-auto truncate",
                          item.pullRequest.status === "checks_failed" && "text-destructive",
                          item.pullRequest.status === "merged" && "text-success",
                        )}
                      >
                        {pullRequestLabels[item.pullRequest.status]}
                      </span>
                    ) : null}
                    <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                  </a>
                ) : null}
              </div>
            ) : null}
          </article>
        );
      })}
      {finishingRows.map(({ item }) => (
        <article
          key={item.id}
          className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-3 last:border-b-0 motion-safe:animate-[holding-progress-finished_5s_ease-in_forwards]"
        >
          <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
          <button
            type="button"
            onClick={() => onOpenItem(item.id)}
            className="min-w-0 flex-1 truncate rounded-sm text-start text-sm font-medium hover:underline focus-visible:outline-ring"
          >
            {item.title}
          </button>
          <span className="text-xs text-success">
            <Trans>Done</Trans>
          </span>
        </article>
      ))}
      {n ? (
        onOpenList ? (
          <button
            type="button"
            className="flex w-full items-center justify-between rounded-b-xl px-3 py-2.5 text-start text-xs text-muted-foreground hover:bg-accent focus-visible:outline-ring"
            onClick={onOpenList}
          >
            <span>{t`${n} more on hand`}</span>
            <ChevronRight className="size-3.5 rtl:rotate-180" aria-hidden="true" />
          </button>
        ) : (
          <p className="px-3 py-2.5 text-xs text-muted-foreground">{t`${n} more on hand`}</p>
        )
      ) : null}
    </section>
  );
}
