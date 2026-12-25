import { useLingui } from "@lingui/react/macro";
import type { BotExchange, LiveSnapshot } from "@rakazo/contracts";
import { BotAvatar, Button, cn } from "@rakazo/ui-web";
import {
  ArrowLeft,
  Eye,
  History,
  LayoutGrid,
  MessagesSquare,
  Moon,
  Radio,
  Sun,
} from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Floor } from "../pages/bots/Floor";
import type { Desk, Item } from "../pages/bots/flow";
import { forItem } from "../pages/bots/flow";
import { Sky, skyPalette } from "../pages/bots/Sky";
import { BotsLogo, Cloud, Ribbon } from "../pages/bots/ToolbarArt";
import { useKindLabel } from "../pages/bots/use-kind-label";
import { useBroadcast } from "./use-broadcast";
import "../pages/bots/bots.css";
import "./live.css";

function useBotStatusLabel() {
  const { t } = useLingui();
  return (data: LiveSnapshot, bot: Desk) => {
    if (data.waiting.some((q) => q.botId === bot.id)) return t`Waiting for owner`;
    if (data.active.includes(bot.id)) return t`Working`;
    if (data.floor.exchanges.some((e) => e.from === bot.id && e.waiting)) {
      return t`Waiting for reply`;
    }
    return data.floor.items.some((i) => i.botId === bot.id && i.status === "open")
      ? t`Open tasks`
      : t`Idle`;
  };
}

function Conversation({
  data,
  bot,
  choose,
  item,
  events,
  replay,
}: {
  data: LiveSnapshot;
  bot: Desk;
  choose: (id: string) => void;
  item?: Item;
  events: BotExchange[];
  replay: boolean;
}) {
  const { t, i18n } = useLingui();
  const kindLabel = useKindLabel();
  const statusLabel = useBotStatusLabel();
  const { bots, timezone } = data.floor;
  const find = (id: string) => bots.find((b) => b.id === id)!;
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const rows = [
    ...(item || replay
      ? []
      : data.messages
          .filter((m) => m.botId === bot.id)
          .map((m) => ({
            ...m,
            by: m.owner ? t`Owner` : bot.name,
            avatar: m.owner ? undefined : bot,
          }))),
    ...events
      .filter((e) => item || replay || e.from === bot.id || e.to === bot.id)
      .map((e) => ({
        id: e.id,
        at: e.at,
        text: e.text,
        owner: false,
        by: `${find(e.from).name} → ${find(e.to).name} · ${kindLabel(e)}`,
        avatar: find(e.from),
      })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const last = rows.at(-1)?.id;
  useLayoutEffect(() => {
    const el = list.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [last]);
  const time = new Intl.DateTimeFormat(i18n.locale || "zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: timezone,
  });
  const activeBotName = bot.name;
  return (
    <section aria-label={t`Conversation`} className="live-panel flex min-h-0 flex-col">
      <div className="flex items-center gap-3 border-b px-5 py-4">
        {item && (
          <Button
            size="icon"
            variant="ghost"
            aria-label={t`Back to conversation`}
            onClick={() => choose(bot.id)}
          >
            <ArrowLeft />
          </Button>
        )}
        {replay ? <History /> : <BotAvatar identity={bot.id} color={bot.color} size={40} />}
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">
            {replay ? t`Replay today` : bot.name}
          </h2>
          <p className="text-xs text-muted-foreground">
            {replay ? t`Collaboration history` : statusLabel(data, bot)}
          </p>
        </div>
      </div>
      {!replay && (
        <div className="flex gap-1 overflow-x-auto border-b px-4 py-3">
          {bots.map((b) => {
            const botName = b.name;
            return (
              <button
                type="button"
                key={b.id}
                onClick={() => choose(b.id)}
                aria-label={t`View ${botName} conversation`}
                aria-pressed={!item && bot.id === b.id}
                className="flex min-w-12 flex-1 flex-col items-center gap-1 rounded-xl px-1 py-2 text-xs hover:bg-muted aria-pressed:bg-muted"
              >
                <BotAvatar identity={b.id} color={b.color} size={27} />
                <span className="max-w-full truncate">{botName}</span>
              </button>
            );
          })}
        </div>
      )}
      {item && (
        <div className="border-b px-5 py-4">
          <p className="mb-1 text-xs text-muted-foreground">
            {item.status === "parked" ? t`Paused` : t`Task`}
          </p>
          <h3 className="font-semibold wrap-anywhere">{item.title}</h3>
        </div>
      )}
      <div
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="rk-scroll flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-5"
        role="log"
      >
        {!rows.length && (
          <div className="m-auto flex flex-col items-center gap-3 text-center text-sm text-muted-foreground">
            <BotAvatar identity={bot.id} color={bot.color} size={62} />
            {item ? t`No related exchanges today` : t`${activeBotName} has no public messages yet`}
          </div>
        )}
        {rows.map((r) => (
          <article key={r.id} className={cn("flex gap-2.5", r.owner && "flex-row-reverse")}>
            {r.avatar && <BotAvatar identity={r.avatar.id} color={r.avatar.color} size={28} />}
            <div className={cn("min-w-0", r.owner && "max-w-[90%]")}>
              <div
                className={cn(
                  "mb-1.5 flex items-center gap-2 text-xs font-medium",
                  r.owner && "justify-end",
                )}
              >
                {r.by}
                <time className="text-muted-foreground">{time.format(new Date(r.at))}</time>
              </div>
              <p
                className={cn(
                  "text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere",
                  r.owner && "rounded-2xl bg-muted px-4 py-2.5",
                )}
              >
                {r.text === "…" ? t`Sensitive content hidden` : r.text}
              </p>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

export function Live() {
  const { t } = useLingui();
  const statusLabel = useBotStatusLabel();
  const { state, offline, starts } = useBroadcast();
  const [dark, setDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  const [picked, pick] = useState<string>();
  const [task, select] = useState<string>();
  const [record, setRecord] = useState<string[]>();
  const [elapsed, setElapsed] = useState(0);
  const [mobileChat, showChat] = useState(false);
  const data = state?.data;
  const floor = data?.floor;
  const item = floor?.items.find((i) => i.id === task);
  const bot = floor?.bots.find((b) => b.id === (item?.botId ?? picked)) ?? floor?.bots[0];
  const today = floor?.exchanges.filter((e) => e.at >= floor.dayStart) ?? [];
  const byId = new Map(today.map((e) => [e.id, e]));
  const replay = record?.every((id) => byId.has(id))
    ? record.map((id) => byId.get(id)!)
    : undefined;
  const related = item && floor ? forItem(floor.exchanges, item.id) : (floor?.exchanges ?? []);
  const peers = new Set([bot?.id, ...related.flatMap((e) => [e.from, e.to])]);
  function choose(id: string) {
    pick(id);
    select(undefined);
    setRecord(undefined);
    showChat(true);
  }
  useEffect(() => {
    if (record && !replay) setRecord(undefined);
  }, [record, replay]);
  return (
    <main
      className="wb-world live-page flex flex-col overflow-hidden text-foreground"
      data-chat={mobileChat ? "yes" : "no"}
      style={skyPalette as CSSProperties}
    >
      <Sky />
      <header className="wb-header">
        <h1 aria-label="CogineBot">
          <BotsLogo />
        </h1>
        <div role="status" className="wb-flag flex items-center gap-1.5 text-sm">
          <Ribbon />
          <Radio size={16} />
          {state ? (replay ? t`Replay` : "LIVE") : offline ? t`Reconnecting` : t`Connecting`}
          {state && (
            <span title={t`Viewer connections`} className="live-viewers flex items-center gap-1">
              <Eye size={15} />
              {state.viewers}
            </span>
          )}
        </div>
        <div className="wb-cloud">
          <Cloud />
          <Button
            className="live-switch"
            variant="ghost"
            size="sm"
            onClick={() => showChat(!mobileChat)}
            aria-label={mobileChat ? t`Workbench` : t`Conversation`}
          >
            {mobileChat ? <LayoutGrid /> : <MessagesSquare />}
            <span>{mobileChat ? t`Workbench` : t`Conversation`}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label={replay ? t`Back to live broadcast` : t`Replay today`}
            disabled={!today.length}
            onClick={() => {
              select(undefined);
              showChat(false);
              starts.clear();
              setElapsed(0);
              setRecord(replay ? undefined : today.map((e) => e.id));
            }}
          >
            <History />
            <span>{replay ? t`Back to live broadcast` : t`Replay today`}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t`Switch theme`}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun className="wb-icon" /> : <Moon className="wb-icon" />}
          </Button>
        </div>
      </header>
      {data && floor && bot ? (
        <div className="live-split flex min-h-0 flex-1">
          <section className="live-floor flex min-w-0 flex-1 overflow-hidden">
            <Floor
              key={replay ? "record" : "live"}
              data={floor}
              bots={item ? floor.bots.filter((b) => peers.has(b.id)) : floor.bots}
              events={replay ?? related}
              replay={!!replay}
              starts={starts}
              selected={item?.id}
              activeBot={replay ? undefined : bot.id}
              onBot={choose}
              activity={(b) => statusLabel(data, b)}
              onReplayCount={setElapsed}
              select={(id) => {
                select(id);
                if (id) {
                  pick(floor.items.find((i) => i.id === id)?.botId);
                  showChat(true);
                }
              }}
            />
          </section>
          <Conversation
            key={replay ? "record" : (item?.id ?? bot.id)}
            data={data}
            bot={bot}
            item={item}
            choose={choose}
            events={replay?.slice(0, elapsed) ?? related}
            replay={!!replay}
          />
        </div>
      ) : (
        <div className="live-notice m-auto text-sm">
          {offline
            ? t`Live broadcast unavailable`
            : state
              ? t`No public bots yet`
              : t`Connecting to live broadcast…`}
        </div>
      )}
    </main>
  );
}
