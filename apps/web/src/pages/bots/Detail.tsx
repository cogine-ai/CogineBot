import { Trans, useLingui } from "@lingui/react/macro";
import { useQuestionContext } from "@rakazo/chat-ui/question-context";
import type {
  BotExchange,
  BotWorkbench,
  HoldingListItem,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import { askUserBatchQuestions, t3SessionPhase } from "@rakazo/core";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
} from "@rakazo/ui-web";
import { ArrowUpRight, X } from "lucide-react";
import type { Ref } from "react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AskBatchCard, AskCard } from "../../components/AskCard";
import { rpc } from "../../lib/rpc";
import { useT3SessionLabels } from "../../lib/use-t3-session-labels";
import type { Item, Question } from "./flow";

import { useKindLabel } from "./use-kind-label";

const readContext: Parameters<typeof useQuestionContext>[1] = (target, signal) =>
  rpc.threads.messages(target, { signal });

function Answer({
  question,
  refresh,
  name,
}: {
  question: Question;
  refresh: () => Promise<void>;
  name: string;
}) {
  const { t } = useLingui();
  const { entries, failed, retry } = useQuestionContext(question, readContext);
  const { botId, messageId, runId, blocks } = question;
  const batch = askUserBatchQuestions(blocks);
  const [answered, setAnswered] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const stop = async () => {
    setConfirmStop(false);
    setBusy(true);
    setStopFailed(false);
    try {
      await rpc.threads.stopQuestion({ botId, runId, messageId });
      setAnswered(true);
    } catch {
      setStopFailed(true);
    } finally {
      await refresh().catch(() => undefined);
      setBusy(false);
    }
  };
  const answer = async (text: string, username?: string, login?: WebsiteLoginAnswer) => {
    setBusy(true);
    setStopFailed(false);
    try {
      await rpc.threads.answer({ botId, messageId, runId, answer: text, username, login });
      setAnswered(true);
    } finally {
      await refresh().catch(() => undefined);
      setBusy(false);
    }
  };
  const card = batch ? (
    <AskBatchCard questions={batch} canAnswer onAnswer={answer} />
  ) : (
    blocks.map((block, index) =>
      block.kind === "ask" ? (
        <AskCard key={index} block={block} canAnswer onAnswer={answer} />
      ) : null,
    )
  );
  return (
    <>
      <section className="space-y-2">
        {entries?.length ? (
          <div className="space-y-2 rounded-xl bg-muted/60 px-3 py-2.5">
            {entries.map((entry) => (
              <p key={entry.id} dir="auto" className="text-[13px] leading-5 wrap-anywhere">
                <span className="me-2 font-medium text-muted-foreground">
                  {entry.role === "user" ? t`You` : name}
                </span>
                {entry.text}
              </p>
            ))}
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <Link
            className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
            to={`/app/${encodeURIComponent(botId)}?m=${encodeURIComponent(messageId)}`}
          >
            <Trans>Open chat</Trans>
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Link>
          {failed ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                retry();
                void refresh().catch(() => undefined);
              }}
            >
              <Trans>Retry</Trans>
            </Button>
          ) : !entries ? (
            <span role="status">
              <Trans>Loading…</Trans>
            </span>
          ) : question.canStop && !answered ? (
            <AlertDialog open={confirmStop} onOpenChange={setConfirmStop}>
              <AlertDialogTrigger disabled={busy} render={<Button variant="ghost" size="sm" />}>
                <Trans>Stop</Trans>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    <Trans>Stop this run?</Trans>
                  </AlertDialogTitle>
                  <AlertDialogDescription
                    className="max-h-40 overflow-y-auto whitespace-pre-wrap wrap-anywhere"
                    dir="auto"
                  >
                    {blocks
                      .flatMap((block) => (block.kind === "ask" ? [block.text] : []))
                      .join("\n")}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>
                    <Trans>Cancel</Trans>
                  </AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={() => void stop()}>
                    <Trans>Stop</Trans>
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
        </div>
        {stopFailed && (
          <p className="text-sm text-destructive" role="alert">
            <Trans>Failed to stop</Trans>
          </p>
        )}
      </section>
      {entries && !answered ? <div inert={busy}>{card}</div> : null}
    </>
  );
}

export function Detail({
  ref,
  exiting,
  item,
  botId,
  question,
  data,
  events,
  close,
  refresh,
}: {
  ref: Ref<HTMLElement>;
  exiting: boolean;
  item?: Item;
  botId: string;
  question?: Question;
  data: BotWorkbench;
  events: BotExchange[];
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const { t } = useLingui();
  const label = useKindLabel();
  const sessionLabels = useT3SessionLabels();
  const [detail, setDetail] = useState<HoldingListItem>();
  const [failed, setFailed] = useState(false);
  const itemId = item?.id;
  useEffect(() => {
    if (!itemId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function load() {
      try {
        const rows = await rpc.holdings.list({ botId }, { signal });
        if (!signal.aborted) {
          setDetail(rows.find((row) => row.id === itemId));
          setFailed(false);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      }
      if (!signal.aborted) timer = window.setTimeout(load, 10000);
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [itemId, botId]);
  const name = (id: string) => data.bots.find((bot) => bot.id === id)?.name;
  const pr = detail?.pullRequest;
  const checks = {
    checks_running: t`checks running`,
    checks_passed: t`checks passed`,
    checks_failed: t`checks failed`,
    merged: t`merged`,
  };
  const session = detail?.t3Session;
  const today = events.filter((event) => event.at >= data.dayStart);
  const clock = new Intl.DateTimeFormat(undefined, {
    timeZone: data.timezone,
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <aside
      ref={ref}
      inert={exiting}
      className="rk-scroll w-[340px] max-w-[85vw] shrink-0 space-y-5 overflow-auto border-l bg-background p-5 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold wrap-anywhere">
            {item?.title ?? t({ context: "workbench", message: "Needs you" })}
          </h2>
          <p className="text-muted-foreground">{name(botId)}</p>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={close} aria-label={t`Close panel`}>
          <X />
        </Button>
      </div>
      {question ? (
        <Answer
          key={question.messageId}
          question={question}
          refresh={refresh}
          name={name(botId) ?? t`Bot`}
        />
      ) : null}
      {item?.stageNote && <p>{item.stageNote}</p>}
      {item?.notes && (
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">{item.notes}</p>
      )}
      {failed && (
        <p role="alert">
          <Trans>Could not load details</Trans>
        </p>
      )}
      {session && (
        <p className="wrap-anywhere">
          T3 · {session.title} · {sessionLabels[t3SessionPhase(session)]}
        </p>
      )}
      {item?.pullRequestUrl && (
        <a className="block underline" href={item.pullRequestUrl} target="_blank" rel="noreferrer">
          PR #{pr?.number ?? item.pullRequestUrl.split("/").pop()} {pr?.status && checks[pr.status]}
        </a>
      )}
      {events
        .filter((e) => e.waiting)
        .map((e) => (
          <p key={e.id}>{t`Waiting on ${name(e.to)}`}</p>
        ))}
      {today.length > 0 && (
        <section>
          <h3 className="font-semibold">
            <Trans>Today</Trans>
          </h3>
          {today.toReversed().map((event) => (
            <div key={event.id} className="mt-3 border-t pt-3">
              <time className="float-end text-xs text-muted-foreground">
                {clock.format(Date.parse(event.at))}
              </time>
              <div className="font-medium">
                {name(event.from)} → {name(event.to)}
              </div>
              <div className="text-xs text-muted-foreground">{label(event)}</div>
              <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{event.text}</p>
            </div>
          ))}
        </section>
      )}
    </aside>
  );
}
