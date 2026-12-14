import { Trans, useLingui } from "@lingui/react/macro";
import type { BotExchange, BotWorkbench } from "@rakazo/contracts";
import { BotAvatar, cn } from "@rakazo/ui-web";
import { Check, ChevronRight, Flag, Mail, Pause } from "lucide-react";
import type { CSSProperties } from "react";
import { useRef, useState } from "react";
import { Companion } from "./Companion";
import { useKindLabel } from "./Detail";
import type { Position } from "./flow";
import { contacts, ink, questionText } from "./flow";

export function Bench({
  bot,
  data,
  events,
  parked,
  select,
  selected,
  replay,
}: {
  bot: Position;
  data: BotWorkbench;
  events: BotExchange[];
  parked: BotExchange[];
  select: (id: string) => void;
  selected?: string;
  replay: boolean;
}) {
  const { t } = useLingui();
  const label = useKindLabel();
  const [hover, setHover] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const find = (id: string) => data.bots.find((b) => b.id === id)!;
  const asks = data.questions.filter((q) => q.botId === bot.id);
  const waiting = new Map<string, string[]>();
  for (const event of events) {
    if (!event.waiting || event.from !== bot.id || !event.itemId) continue;
    const peers = waiting.get(event.itemId) ?? [];
    if (!peers.includes(event.to)) peers.push(event.to);
    waiting.set(event.itemId, peers);
  }
  const replies = new Set(
    events
      .filter((event) => event.kind === "result" && event.requestId && event.from !== bot.id)
      .map((event) => event.itemId),
  );
  const cards = [
    ...asks
      .filter((q) => !q.itemId)
      .map((q) => ({ id: q.messageId, title: questionText(q), waiting: true, paused: false })),
    ...data.items
      .filter((item) => item.botId === bot.id)
      .map((item) => ({
        id: item.id,
        title: item.title,
        waiting: asks.some((q) => q.itemId === item.id),
        paused: item.status === "parked",
      })),
  ].sort((a, b) => Number(b.waiting) - Number(a.waiting) || Number(a.paused) - Number(b.paused));
  const style: CSSProperties & { "--wb-color": string } = {
    "--wb-color": ink(bot),
    left: bot.x,
    height: replay || cards.length >= 3 ? 166 : cards.length === 2 ? 136 : 110,
    ...(bot.top
      ? { bottom: `calc(100% + ${bot.offset}px)` }
      : { top: `calc(100% + ${bot.offset}px)` }),
  };
  return (
    <section
      aria-label={bot.name}
      onMouseLeave={() => setHover(false)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setHover(false);
      }}
      className="wb-desk absolute flex -translate-x-1/2 flex-col px-2 pb-2"
      style={style}
    >
      <Companion
        id={bot.id}
        color={bot.color}
        waiting={!replay && asks.length > 0}
        right={bot.column % 2 === Number(bot.top)}
        showProp={bot.top || parked.length === 0}
      />
      <button
        data-desk={bot.id}
        type="button"
        className="wb-name flex h-10 shrink-0 items-center gap-2 px-1.5 text-sm font-semibold"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => {
          const list = listRef.current;
          if (list && list.scrollHeight <= list.clientHeight) setHover(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setHover(false);
        }}
        onClick={() => setHover(true)}
      >
        <span className="truncate">{bot.name}</span>
        {!replay && <span className="ms-auto font-normal text-xs opacity-80">{cards.length}</span>}
      </button>
      <div
        ref={listRef}
        key={hover ? "contacts" : (asks[0]?.messageId ?? "items")}
        className="rk-scroll flex-1 overflow-auto"
      >
        {hover ? (
          <div className="grid grid-cols-2 gap-2 px-1 text-xs">
            {[true, false].map((outgoing) => {
              const list = contacts(
                (replay ? events : data.exchanges).filter((e) => e.at >= data.dayStart),
                bot.id,
                outgoing,
              );
              return (
                <div key={String(outgoing)} className="min-w-0">
                  <p className="mb-1 font-medium">{outgoing ? t`Asked` : t`Asked by`}</p>
                  {list.length === 0 && <Trans>No one</Trans>}
                  {list.map(([id, count]) => (
                    <div className="flex items-center gap-1 py-1" key={id}>
                      <BotAvatar identity={id} color={find(id).color} size={16} />
                      <span className="truncate" title={find(id).name}>
                        {find(id).name}
                      </span>
                      <b className="ms-auto">{count}×</b>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        ) : replay ? (
          events
            .filter((e) => e.from === bot.id || e.to === bot.id)
            .slice(-3)
            .reverse()
            .map((e) => (
              <p key={e.id} className="truncate border-t px-1 py-2 text-xs">
                {e.from === bot.id ? "→" : "←"} {find(e.from === bot.id ? e.to : e.from).name} ·{" "}
                {label(e)}
              </p>
            ))
        ) : (
          cards.map((card) => (
            <button
              type="button"
              key={card.id}
              onClick={() => select(card.id)}
              aria-current={selected === card.id ? "true" : undefined}
              className={cn(
                "wb-card mb-1.5 flex h-8 w-full items-center gap-1.5 rounded-lg border bg-card px-2.5 text-start text-[13px] shadow-sm hover:border-foreground",
                card.waiting && "wb-waiting font-semibold",
              )}
            >
              {card.waiting && (
                <Flag
                  className="wb-flag-icon shrink-0 fill-current"
                  size={14}
                  aria-label={t({ context: "workbench", message: "Needs you" })}
                />
              )}
              {card.paused && <Pause className="shrink-0" size={13} />}
              <span className="flex-1 truncate" title={card.title}>
                {card.title}
              </span>
              {waiting.has(card.id) && (
                <span className="flex shrink-0 items-center gap-1 text-xs">
                  {waiting
                    .get(card.id)
                    ?.slice(0, 2)
                    .map((id) => (
                      <span key={id} title={t`Waiting on ${find(id).name}`}>
                        <BotAvatar identity={id} color={find(id).color} size={17} />
                      </span>
                    ))}
                  {waiting.get(card.id)!.length > 2 && (
                    <span>+{waiting.get(card.id)!.length - 2}</span>
                  )}
                </span>
              )}
              {replies.has(card.id) && (
                <Check className="shrink-0" size={14} aria-label={t`Reply received`} />
              )}
              {selected === card.id && (
                <ChevronRight aria-hidden className="shrink-0" size={16} strokeWidth={3} />
              )}
            </button>
          ))
        )}
      </div>
      {parked.length > 0 && (
        <div
          className={cn(
            "wb-parked absolute flex flex-col gap-1 text-[11px] rounded-xl bg-card px-1 py-1 text-card-foreground shadow-sm",
            !selected && "w-20",
            bot.top || bot.column % 2 === 1 ? "left-[calc(50%+32px)]" : "right-[calc(50%+32px)]",
            bot.top ? "top-[calc(100%+12px)]" : "bottom-[calc(100%+8px)]",
          )}
        >
          {parked.slice(0, 2).map((e) => (
            <div key={e.id} className="flex items-center gap-1" title={e.text}>
              <Mail size={19} className="shrink-0" style={{ color: ink(find(e.from)) }} />
              {!selected && <span className="truncate">{t`for ${find(e.from).name}`}</span>}
            </div>
          ))}
          {parked.length > 2 && <span>+{parked.length - 2}</span>}
        </div>
      )}
    </section>
  );
}
