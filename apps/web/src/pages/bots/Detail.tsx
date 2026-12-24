import { Trans, useLingui } from "@lingui/react/macro";
import type {
  BotExchange,
  BotWorkbench,
  HoldingListItem,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import { askUserBatchQuestions, t3SessionPhase } from "@rakazo/core";
import { Button } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { Ref } from "react";
import { useEffect, useState } from "react";
import { AskBatchCard, AskCard } from "../../components/AskCard";
import { rpc } from "../../lib/rpc";
import { useT3SessionLabels } from "../../lib/use-t3-session-labels";
import type { Item, Question } from "./flow";

export function useKindLabel() {
  const { t } = useLingui();
  const labels = {
    request: t`Requested help`,
    question: t`Asked`,
    status: t`Progress`,
    result: t`Result`,
    stopped: t`Automatic collaboration stopped`,
    fyi: t`Update`,
    dispatch: t`Sent task`,
    handoff: t`Handed over`,
  };
  return (event: BotExchange) =>
    event.initiator === "owner" ? t`Reassigned by owner` : labels[event.kind];
}

function Answer({ question, refresh }: { question: Question; refresh: () => Promise<void> }) {
  const { botId, messageId, runId, blocks } = question;
  const batch = askUserBatchQuestions(blocks);
  const answer = async (text: string, username?: string, login?: WebsiteLoginAnswer) => {
    await rpc.threads.answer({ botId, messageId, runId, answer: text, username, login });
    await refresh().catch(() => undefined);
  };
  return batch ? (
    <AskBatchCard questions={batch} canAnswer onAnswer={answer} />
  ) : (
    blocks.map((block, index) =>
      block.kind === "ask" ? (
        <AskCard key={index} block={block} canAnswer onAnswer={answer} />
      ) : null,
    )
  );
}

export function Detail({
  ref,
  exiting,
  item,
  botId,
  questions,
  data,
  events,
  close,
  refresh,
}: {
  ref: Ref<HTMLElement>;
  exiting: boolean;
  item?: Item;
  botId: string;
  questions: Question[];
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
      {questions.map((question) => (
        <Answer key={question.messageId} question={question} refresh={refresh} />
      ))}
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
