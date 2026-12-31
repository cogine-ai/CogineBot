import { Trans, useLingui } from "@lingui/react/macro";
import type {
  Bot,
  BotT3Session,
  HoldingActivity,
  HoldingListItem,
  Routine,
  ScratchpadItem,
  ThreadMessage,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import { askUserBatchQuestions } from "@rakazo/core";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  BotAvatar,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CirclePause,
  Clock3,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { AskBatchCard, AskCard } from "../../components/AskCard";
import { formatHoldingNextTime } from "../../lib/holding-summary";
import { formatRelativeTime } from "../../lib/relative-time";
import { rpc } from "../../lib/rpc";
import { formatToolActivityDuration } from "../../lib/tool-activity-view";
import { isRoutineFailurePaused } from "../RoutineEditor";

function HoldingActivityLine({ event }: { event: HoldingActivity }) {
  const { t } = useLingui();
  const duration = formatToolActivityDuration(event.durationMs);
  const descriptions = {
    added: t`Added`,
    paused: t`Paused`,
    closed: event.label?.startsWith("handed_off:") ? t`Handed off` : t`Closed`,
    looked: t`Standby check`,
    wake: t`Woke as planned`,
    run: duration
      ? t`Worked for ${duration}`
      : event.status === "waiting_input"
        ? t`Needs you`
        : t`Run`,
    t3_started: t`Started T3 session`,
    t3_ended: event.status === "completed" ? t`T3 session completed` : t`T3 session ended`,
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      <span>{descriptions[event.kind]}</span>
      {event.kind.startsWith("t3_") && event.label ? (
        <span className="truncate">{event.label}</span>
      ) : null}
      {event.kind === "closed" && event.label ? (
        <span>{event.label.replace(/^\w+:\s*/, "")}</span>
      ) : null}
      <time className="ms-auto shrink-0 tabular-nums" dateTime={event.at}>
        {formatHoldingNextTime(event.at)}
      </time>
    </div>
  );
}

export function OnHandPanel({
  bot,
  bots,
  items,
  loadFailed,
  selectedId,
  onSelect,
  onClose,
  onMutate,
  onOpenSession,
  routines,
  onOpenRoutine,
  askMessage,
  onAnswer,
  activityRevision,
  progress,
  progressItemIds,
}: {
  bot: Bot;
  bots: readonly Bot[];
  items: HoldingListItem[] | undefined;
  loadFailed: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  onMutate: (item: ScratchpadItem | null, itemId: string) => void;
  onOpenSession: (session: BotT3Session) => void;
  routines: readonly Routine[];
  onOpenRoutine: (routine: Routine) => void;
  askMessage?: ThreadMessage;
  onAnswer: (
    message: ThreadMessage,
    text: string,
    username?: string,
    login?: WebsiteLoginAnswer,
  ) => Promise<void>;
  activityRevision: number;
  progress?: ReactNode;
  progressItemIds?: readonly string[];
}) {
  const { t } = useLingui();
  const [closedOpen, setClosedOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [unattachedSessions, setUnattachedSessions] = useState<BotT3Session[]>([]);
  const [timeline, setTimeline] = useState<{
    itemId: string;
    events: HoldingActivity[];
    sessions: BotT3Session[];
    waitingRunId: string | null;
  } | null>(null);
  const item = items?.find((row) => row.id === selectedId);
  const detail = timeline?.itemId === item?.id ? timeline : null;
  const itemId = item?.id;
  const itemVersion = item?.updatedAt;
  const refreshTimeline = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (selectedId) return;
    const controller = new AbortController();
    void rpc.holdings
      .unattachedSessions({ botId: bot.id }, { signal: controller.signal })
      .then((sessions) => {
        if (!controller.signal.aborted) setUnattachedSessions(sessions);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activityRevision, bot.id, selectedId]);
  useEffect(() => {
    if (!itemId) return;
    const controller = new AbortController();
    let pending = false;
    refreshTimeline.current = () => {
      if (pending) return;
      pending = true;
      void rpc.holdings
        .timeline({ botId: bot.id, itemId }, { signal: controller.signal })
        .then((result) => {
          if (!controller.signal.aborted) setTimeline({ itemId, ...result });
        })
        .catch(() => undefined)
        .finally(() => {
          pending = false;
        });
    };
    return () => {
      refreshTimeline.current = null;
      controller.abort();
    };
  }, [bot.id, itemId]);
  useEffect(() => {
    refreshTimeline.current?.();
  }, [bot.id, itemId, itemVersion, activityRevision]);

  function select(id: string | null) {
    setError(false);
    onSelect(id);
  }

  async function mutate(operation: () => Promise<ScratchpadItem | null>) {
    if (!item || busy) return;
    setError(false);
    setBusy(true);
    try {
      const updated = await operation();
      onMutate(updated, item.id);
      if (!updated) {
        setDeleteOpen(false);
        select(null);
      }
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  const teammates = bots.filter((entry) => entry.id !== bot.id && entry.spaceId === bot.spaceId);
  const beneficiary = (row: HoldingListItem) =>
    row.forBotId ? (bots.find((entry) => entry.id === row.forBotId)?.name ?? t`Teammate`) : t`You`;
  function waiting(row: HoldingListItem) {
    if (row.status !== "open") return null;
    const labels = {
      owner: t`Your answer`,
      t3_thread: t`T3 session`,
      teammate: t`Teammate`,
      running: t`Run in progress`,
    };
    return row.waitKinds.length ? row.waitKinds.map((kind) => labels[kind]).join(" · ") : null;
  }
  function status(row: HoldingListItem) {
    if (row.status === "done") {
      if (row.closedOutcome?.startsWith("handed_off:")) return t`Handed off`;
      if (row.closedOutcome?.startsWith("dropped:")) return t`Dropped`;
      return t`Done`;
    }
    if (row.status === "parked") return t`Paused`;
    if (row.waitKinds.includes("owner")) return t`Needs you`;
    if (row.attentionAt) return t`Stuck`;
    return row.kind === "standing" ? t`On standby` : t`In progress`;
  }

  function renderRow(row: HoldingListItem) {
    const icon =
      row.status === "done"
        ? Check
        : row.status === "parked"
          ? CirclePause
          : row.attentionAt || row.waitKinds.includes("owner")
            ? AlertCircle
            : row.kind === "standing"
              ? Clock3
              : Circle;
    const Icon = icon;
    const next = formatHoldingNextTime(row.nextWakeAt);
    const liveWait = waiting(row);
    const wait = liveWait ? t`Waiting on ${liveWait}` : row.status === "open" ? row.wakeNote : null;
    return (
      <button
        key={row.id}
        type="button"
        onClick={() => select(row.id)}
        className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2.5 text-start hover:bg-accent focus-visible:outline-ring"
      >
        <Icon
          aria-hidden
          className={cn(
            "mt-0.5 size-4 shrink-0 text-muted-foreground",
            icon === AlertCircle && "text-warning",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">
            {row.kind === "standing" ? t`On standby` : row.title}
          </span>
          <span
            className="mt-0.5 block truncate text-xs text-muted-foreground"
            title={wait || undefined}
          >
            {[
              row.status === "open" ? wait || (row.attentionAt ? status(row) : null) : status(row),
              next ? t`Next ${next}` : null,
              t`For ${beneficiary(row)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        <time className="shrink-0 text-xs text-muted-foreground" dateTime={row.updatedAt}>
          {formatRelativeTime(row.updatedAt)}
        </time>
      </button>
    );
  }

  function section(label: string, rows: HoldingListItem[]) {
    if (!rows.length) return null;
    return (
      <section>
        <h3 className="px-2 pb-0.5 text-sm font-semibold">
          {label}{" "}
          <span className="ms-1 text-xs font-normal tabular-nums text-muted-foreground">
            {rows.length}
          </span>
        </h3>
        {rows.map(renderRow)}
      </section>
    );
  }

  const standing = items?.filter((row) => row.kind === "standing") ?? [];
  const held = items?.filter((row) => row.kind !== "standing") ?? [];
  const open = held.filter((row) => row.status === "open");
  const attention = open.filter((row) => row.attentionAt || row.waitKinds.includes("owner"));
  const otherOpen = open.filter(({ id }) => !progressItemIds?.includes(id));
  const paused = held.filter((row) => row.status === "parked");
  const closed = held.filter((row) => row.status === "done");
  const scheduled = routines.filter((routine) => routine.crons.length > 0 && !routine.groupScoped);
  const nextWake = open.flatMap((row) => (row.nextWakeAt ? [row.nextWakeAt] : [])).sort()[0];
  const nextTime = formatHoldingNextTime(nextWake);
  const liveWaits = [...new Set(open.map(waiting).filter(Boolean))];
  const canChange = item && item.status !== "done";
  const canTransfer = canChange && item.kind !== "standing" && teammates.length > 0;
  const question = askMessage && detail?.waitingRunId === askMessage.runId ? askMessage : undefined;
  const questions = question ? askUserBatchQuestions(question.blocks) : undefined;
  const result = item?.closedOutcome?.replace(/^\w+:\s*/, "");
  const handedOff = item?.status === "done" && item.closedOutcome?.startsWith("handed_off:");
  const ownerName = handedOff ? item.handoffRecipient?.name : bot.name;

  const ownerChoices =
    item &&
    teammates.map((entry) => (
      <DropdownMenuItem
        key={entry.id}
        onClick={() =>
          void mutate(() =>
            rpc.holdings.reassign({ botId: bot.id, itemId: item.id, toBotId: entry.id }),
          )
        }
      >
        <BotAvatar identity={entry.id} color={entry.color} size={22} />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {entry.title ? <span className="text-xs text-muted-foreground">{entry.title}</span> : null}
      </DropdownMenuItem>
    ));

  function ownerMenu(label: string) {
    if (!canTransfer || !item) return null;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="xs" variant="ghost" disabled={busy} />}>
          {label}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">{ownerChoices}</DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <section aria-label={t`On hand`} className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-1.5 border-b border-border px-4">
        {item ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Back to On hand`}
            onClick={() => select(null)}
          >
            <ArrowLeft className="size-4 rtl:rotate-180" />
          </Button>
        ) : null}
        <h2 className="flex-1 text-sm font-semibold">
          <Trans>On hand</Trans>
        </h2>
        <Button variant="ghost" size="icon-sm" aria-label={t`Close panel`} onClick={onClose}>
          <X className="size-4" />
        </Button>
      </header>
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4" key={itemId ?? "list"}>
        {error ? (
          <p role="alert" className="mb-3 text-sm text-destructive">
            <Trans>Could not update item</Trans>
          </p>
        ) : null}
        {item ? (
          <div className="space-y-4">
            <div>
              <h3 className="wrap-anywhere text-lg font-semibold">
                {item.kind === "standing" ? t`On standby` : item.title}
              </h3>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {canChange ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={t`Change status`}
                          disabled={busy}
                        />
                      }
                    >
                      {status(item)}
                      <ChevronDown className="size-3" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {item.status === "parked" ? (
                        <DropdownMenuItem
                          onClick={() =>
                            void mutate(() =>
                              rpc.scratchpad.update({
                                itemId: item.id,
                                status: "open",
                                expectedStatus: item.status,
                              }),
                            )
                          }
                        >
                          <Trans>In progress</Trans>
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem
                          onClick={() =>
                            void mutate(() =>
                              rpc.scratchpad.update({
                                itemId: item.id,
                                status: "parked",
                                expectedStatus: item.status,
                              }),
                            )
                          }
                        >
                          <Trans>Pause</Trans>
                        </DropdownMenuItem>
                      )}
                      {item.kind !== "standing" ? (
                        <>
                          <DropdownMenuItem
                            onClick={() =>
                              void mutate(() =>
                                rpc.scratchpad.update({
                                  itemId: item.id,
                                  status: "done",
                                  expectedStatus: item.status,
                                }),
                              )
                            }
                          >
                            <Trans>Mark done</Trans>
                          </DropdownMenuItem>
                          {canTransfer ? (
                            <DropdownMenuSub>
                              <DropdownMenuSubTrigger>
                                <Trans>Change owner…</Trans>
                              </DropdownMenuSubTrigger>
                              <DropdownMenuSubContent>{ownerChoices}</DropdownMenuSubContent>
                            </DropdownMenuSub>
                          ) : null}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => setDeleteOpen(true)}
                          >
                            <Trans>Delete</Trans>
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <span
                    className={cn(
                      "font-medium",
                      (item.attentionAt || item.waitKinds.includes("owner")) && "text-warning",
                    )}
                  >
                    {status(item)}
                  </span>
                )}
                <time
                  dateTime={item.createdAt}
                >{t`Since ${formatHoldingNextTime(item.createdAt) ?? ""}`}</time>
                {item.threadId === bot.threadId ? (
                  <span>
                    <Trans>Main chat</Trans>
                  </span>
                ) : null}
              </div>
            </div>
            {detail?.sessions.length ? (
              <div className="flex flex-wrap gap-2">
                {detail.sessions.map((session) => (
                  <Button
                    key={session.id}
                    size="xs"
                    variant="outline"
                    disabled={!session.session}
                    onClick={() => onOpenSession(session)}
                  >
                    {session.title || t`T3 session`}
                  </Button>
                ))}
              </div>
            ) : null}
            <dl className="space-y-2 text-sm">
              {(item.status === "done"
                ? [...(result ? [[t`Result`, result]] : [])]
                : [
                    [t`Waiting on`, waiting(item) || item.wakeNote || "—"],
                    [t`Next`, formatHoldingNextTime(item.nextWakeAt) ?? "—"],
                  ]
              ).map(([label, value]) => (
                <div
                  key={label}
                  className="grid grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-2"
                >
                  <dt className="shrink-0 text-muted-foreground">{label}</dt>
                  <dd className="wrap-anywhere">{value}</dd>
                </div>
              ))}
              {ownerName ? (
                <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2">
                  <dt className="text-muted-foreground">
                    <Trans>Owner</Trans>
                  </dt>
                  <dd className="flex min-w-0 items-center gap-2">
                    {ownerName}
                    {ownerMenu(t`Change owner…`)}
                  </dd>
                </div>
              ) : null}
              <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">
                  <Trans>For</Trans>
                </dt>
                <dd>{beneficiary(item)}</dd>
              </div>
            </dl>
            {item.notes ? (
              <p className="whitespace-pre-wrap wrap-anywhere text-sm text-muted-foreground">
                {item.notes}
              </p>
            ) : null}
            {question &&
              (questions ? (
                <AskBatchCard
                  questions={questions}
                  canAnswer
                  onAnswer={(answer) => onAnswer(question, answer)}
                />
              ) : (
                question.blocks.map((block, index) =>
                  block.kind === "ask" ? (
                    <AskCard
                      key={index}
                      block={block}
                      canAnswer
                      onAnswer={(text, username, login) =>
                        onAnswer(question, text, username, login)
                      }
                    />
                  ) : null,
                )
              ))}
            {detail?.events.length ? (
              <section>
                <h4 className="mb-2 text-sm font-medium">
                  <Trans>Activity</Trans>
                </h4>
                <ol className="space-y-3 border-s border-border ps-3">
                  {detail.events.map((event) => (
                    <li key={event.id}>
                      <HoldingActivityLine event={event} />
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            {progress}
            {otherOpen.length ? (
              <p className="px-2 text-xs text-muted-foreground">
                {[
                  t`${open.length} open`,
                  liveWaits.join(" / "),
                  nextTime ? t`Next ${nextTime}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null}
            {loadFailed && !items ? (
              <p role="alert" className="text-sm text-destructive">
                <Trans>Could not load On hand</Trans>
              </p>
            ) : null}
            {items && !open.length && !paused.length ? (
              <p className="px-2 text-sm text-muted-foreground">
                <Trans>Nothing on hand</Trans>
              </p>
            ) : null}
            {section(
              t`Needs you`,
              otherOpen.filter((row) => attention.includes(row)),
            )}
            {section(
              t`In progress`,
              otherOpen.filter((row) => !attention.includes(row)),
            )}
            {section(t`Paused`, paused)}
            {standing.length || scheduled.length ? (
              <section>
                <h3 className="px-2 pb-0.5 text-sm font-semibold">
                  <Trans>Standing</Trans>{" "}
                  <span className="ms-1 text-xs font-normal tabular-nums text-muted-foreground">
                    {standing.length + scheduled.length}
                  </span>
                </h3>
                {standing.map(renderRow)}
                {scheduled.map((routine) => {
                  const failurePaused = isRoutineFailurePaused(routine);
                  return (
                    <button
                      key={routine.id}
                      type="button"
                      onClick={() => onOpenRoutine(routine)}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2.5 text-start text-sm hover:bg-accent"
                    >
                      {failurePaused ? (
                        <AlertCircle className="size-4 shrink-0 text-warning" />
                      ) : (
                        <Clock3 className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{routine.name}</span>
                      <span
                        className={cn(
                          "shrink-0 text-xs",
                          failurePaused ? "text-warning" : "text-muted-foreground",
                        )}
                      >
                        {routine.active
                          ? formatHoldingNextTime(routine.nextRunAt)
                          : failurePaused
                            ? t`Paused after failures`
                            : t`Paused`}
                      </span>
                    </button>
                  );
                })}
              </section>
            ) : null}
            {closed.length ? (
              <section>
                <button
                  type="button"
                  aria-expanded={closedOpen}
                  onClick={() => setClosedOpen(!closedOpen)}
                  className="flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-start text-xs font-medium text-muted-foreground hover:bg-accent"
                >
                  {closedOpen ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5 rtl:rotate-180" />
                  )}
                  <Trans>Closed</Trans>{" "}
                  <span className="ms-1 text-xs font-normal tabular-nums text-muted-foreground">
                    {closed.length}
                  </span>
                </button>
                {closedOpen ? closed.map(renderRow) : null}
              </section>
            ) : null}
            {unattachedSessions.length ? (
              <details className="px-2">
                <summary className="cursor-pointer rounded-md py-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-ring">
                  <Trans>T3 sessions</Trans>
                </summary>
                {unattachedSessions.map((session) => (
                  <Button
                    key={session.id}
                    size="xs"
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={() => onOpenSession(session)}
                  >
                    <span className="truncate">{session.title || t`T3 session`}</span>
                  </Button>
                ))}
              </details>
            ) : null}
          </div>
        )}
      </div>
      {item ? (
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <Trans>Delete this item?</Trans>
              </AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>
                <Trans>Cancel</Trans>
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() =>
                  void mutate(async () => {
                    await rpc.scratchpad.remove({ itemId: item.id });
                    return null;
                  })
                }
              >
                <Trans>Delete</Trans>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </section>
  );
}
