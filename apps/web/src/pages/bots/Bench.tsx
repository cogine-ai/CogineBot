import { Trans, useLingui } from "@lingui/react/macro";
import type { BotExchange, BotWorkbench } from "@rakazo/contracts";
import { BotAvatar, cn, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { Check, ChevronRight, Flag, Mail, Pause } from "lucide-react";
import type { CSSProperties } from "react";
import { Companion } from "./Companion";
import type { Position } from "./flow";
import { contacts, ink, questionText } from "./flow";
import { useKindLabel } from "./use-kind-label";

function Contacts({
  botId,
  data,
  events,
}: {
  botId: string;
  data: BotWorkbench;
  events: BotExchange[];
}) {
  const { t } = useLingui();
  const today = events.filter((e) => e.at >= data.dayStart);
  const find = (id: string) => data.bots.find((b) => b.id === id)!;
  return (
    <div className="grid grid-cols-2 gap-3 divide-x text-xs">
      {[true, false].map((outgoing) => {
        const list = contacts(today, botId, outgoing);
        return (
          <div key={String(outgoing)} className="min-w-0 pe-2">
            <p className="mb-1 font-medium">{outgoing ? t`Asked` : t`Asked by`}</p>
            {list.length === 0 && (
              <span className="text-muted-foreground">
                <Trans>No one</Trans>
              </span>
            )}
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
  );
}

export function Bench({
  bot,
  data,
  events,
  parked,
  onBot,
  active,
  activity,
  select,
  selected,
  replay,
}: {
  bot: Position;
  data: BotWorkbench;
  events: BotExchange[];
  parked: BotExchange[];
  active?: boolean;
  activity?: string;
  onBot?: (id: string) => void;
  select: (id: string) => void;
  selected?: string;
  replay: boolean;
}) {
  const { t } = useLingui();
  const label = useKindLabel();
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
  const deskHeight = replay || cards.length >= 3 ? 166 : cards.length === 2 ? 136 : 110;
  const style: CSSProperties & { "--wb-color": string } = {
    "--wb-color": ink(bot),
    left: bot.x,
    height: deskHeight,
    ...(bot.top
      ? { bottom: `calc(100% + ${bot.offset}px)` }
      : { top: `calc(100% + ${bot.offset}px)` }),
  };
  return (
    <section
      aria-label={bot.name}
      data-watching={active || undefined}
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
      {onBot && (
        <button
          className="live-desk-hit"
          type="button"
          aria-label={bot.name}
          aria-pressed={active}
          onClick={() => onBot(bot.id)}
        />
      )}
      <div className="flex h-10 shrink-0 items-center gap-2 pe-1.5">
        {onBot ? (
          <button
            type="button"
            data-desk={bot.id}
            className="wb-name truncate rounded-md px-1.5 py-1 font-semibold"
            onClick={() => onBot(bot.id)}
          >
            {bot.name}
          </button>
        ) : (
          <Popover>
            <PopoverTrigger
              data-desk={bot.id}
              className="wb-name truncate rounded-md px-1.5 py-1 font-semibold"
              openOnHover
              delay={500}
              closeDelay={120}
            >
              {bot.name}
            </PopoverTrigger>
            <PopoverContent
              aria-label={bot.name}
              side="top"
              align="start"
              // Clear the avatar above the name and the task list if the popup flips below.
              sideOffset={({ side }) => (side === "top" ? 76 : deskHeight - 20)}
              className="rk-scroll max-h-48 w-64 overflow-y-auto rounded-2xl border-2 p-3 motion-reduce:animate-none"
            >
              <Contacts botId={bot.id} data={data} events={replay ? events : data.exchanges} />
            </PopoverContent>
          </Popover>
        )}
        {!replay && <span className="ms-auto text-xs opacity-80">{activity ?? cards.length}</span>}
      </div>
      <div key={asks[0]?.messageId ?? "items"} className="rk-scroll flex-1 overflow-auto">
        {replay
          ? events
              .filter((e) => e.from === bot.id || e.to === bot.id)
              .slice(-3)
              .reverse()
              .map((e) => (
                <p key={e.id} className="truncate border-t px-1 py-2 text-xs">
                  {e.from === bot.id ? "→" : "←"} {find(e.from === bot.id ? e.to : e.from).name} ·{" "}
                  {label(e)}
                </p>
              ))
          : cards.map((card) => (
              <button
                type="button"
                key={card.id}
                onClick={() => select(card.id)}
                aria-current={selected === card.id ? "true" : undefined}
                className={cn(
                  "wb-card relative mb-1.5 flex h-8 w-full items-center gap-1.5 rounded-lg border bg-card px-2.5 text-start text-[13px] shadow-sm hover:border-foreground",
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
            ))}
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
