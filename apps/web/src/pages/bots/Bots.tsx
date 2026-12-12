import { Trans, useLingui } from "@lingui/react/macro";
import type { BotExchange, BotWorkbench } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { ChevronLeft, Flag, History, Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { selectedSpaceId, subscribeSelectedSpace } from "../../lib/rpc";
import { WindowChrome } from "../WindowChrome";
import { Belt } from "./Belt";
import { Bench, questionText } from "./Bench";
import { Detail } from "./Detail";
import {
  beltHeight,
  forItem,
  ink,
  isRequest,
  positions,
  replayDuration,
  replayTimes,
  schedule,
} from "./flow";
import { useWorkbench } from "./use-workbench";
import "./bots.css";

export function BotsPage() {
  const space = useSyncExternalStore(subscribeSelectedSpace, selectedSpaceId);
  return <Workbench key={space} />;
}

function Workbench() {
  const { snapshot, starts, reload, failed } = useWorkbench();
  const [recording, setRecording] = useState<BotWorkbench>();
  const [selected, setSelected] = useState<string>();
  const { t } = useLingui();
  const data = recording ?? snapshot;
  const today = useMemo(() => data?.exchanges.filter((e) => e.at >= data.dayStart) ?? [], [data]);
  const selectedItem = data?.items.find((item) => item.id === selected);
  const questions = data?.questions.filter((q) => (q.itemId ?? q.messageId) === selected) ?? [];
  const botId = selectedItem?.botId ?? questions[0]?.botId;
  const related = useMemo(
    () => (selectedItem && data ? forItem(data.exchanges, selectedItem.id) : []),
    [selectedItem, data],
  );
  const peers = new Set([botId, ...related.flatMap((e) => [e.from, e.to])]);
  const visible = botId ? data?.bots.filter((bot) => peers.has(bot.id)) : data?.bots;
  const close = () => setSelected(undefined);
  useEffect(() => {
    if (!selected || !snapshot) return;
    const moved = snapshot.exchanges.find((e) => e.sourceItemId === selected);
    if (moved) setSelected(moved.itemId);
    else if (!botId) setSelected(undefined);
  }, [snapshot, selected, botId]);
  return (
    <main className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <WindowChrome />
      <header className="flex min-h-14 items-center gap-3 border-b px-5">
        <Button
          variant="ghost"
          size="icon"
          nativeButton={false}
          render={<Link to="/app" />}
          aria-label={t`Back`}
        >
          <ChevronLeft />
        </Button>
        <h1 className="text-lg font-semibold">
          <Trans>Bots</Trans>
        </h1>
        {failed && (
          <span role="alert" className="text-xs text-destructive">
            <Trans>Reconnecting…</Trans>
          </span>
        )}
        {!recording && data && data.questions.length > 0 && (
          <div className="rk-scroll flex items-center gap-2 overflow-x-auto">
            <span className="shrink-0 text-xs text-muted-foreground">
              <Trans>Needs you</Trans>
            </span>
            {data.questions.map((q) => (
              <Button
                key={q.messageId}
                size="sm"
                variant="outline"
                onClick={() => setSelected(q.itemId ?? q.messageId)}
              >
                <Flag className="fill-current" />
                <span className="max-w-48 truncate">
                  {data.items.find((i) => i.id === q.itemId)?.title ?? questionText(q)}
                </span>
              </Button>
            ))}
          </div>
        )}
        <Button
          className="ms-auto shrink-0"
          size="sm"
          variant="outline"
          disabled={!today.length}
          onClick={() => {
            close();
            starts.clear();
            setRecording(recording ? undefined : snapshot);
          }}
        >
          <History />
          {recording ? t`Back to live` : t`Replay today`}
        </Button>
      </header>
      {data && visible && (
        <div className="flex min-h-0 flex-1">
          <Floor
            key={recording ? "replay" : "live"}
            data={data}
            bots={visible}
            events={recording ? today : botId ? related : data.exchanges}
            replay={!!recording}
            starts={starts}
            select={setSelected}
            selected={botId ? selected : undefined}
          />
          {botId && (
            <Detail
              key={selected}
              item={selectedItem}
              questions={questions}
              botId={botId}
              refresh={() => reload.current()}
              data={data}
              events={related}
              close={close}
            />
          )}
        </div>
      )}
    </main>
  );
}

function Floor({
  data,
  bots,
  events,
  starts,
  replay,
  selected,
  select,
}: {
  data: BotWorkbench;
  bots: BotWorkbench["bots"];
  events: BotExchange[];
  starts: Map<string, number>;
  replay: boolean;
  selected?: string;
  select: (id?: string) => void;
}) {
  const { t } = useLingui();
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [now, setNow] = useState(() => (replay ? 0 : performance.now()));
  const [paused, setPaused] = useState(false);
  const [reduced, setReduced] = useState(
    () => matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    media.addEventListener("change", change);
    const observer = new ResizeObserver((entries) => setWidth(entries[0]!.contentRect.width));
    observer.observe(host.current!);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", change);
    };
  }, []);
  const layout = useMemo(() => positions(bots, width), [bots, width]);
  const times = useMemo(() => (replay ? replayTimes(events) : starts), [replay, events, starts]);
  const rides = useMemo(
    () => schedule(events, layout, times, replay),
    [events, layout, times, replay],
  );
  const last = rides.reduce((end, ride) => Math.max(end, ride.end), 0);
  const duration = replay ? Math.max(replayDuration, last) : last;
  const playing = !paused && now < duration && (replay || !reduced);
  useEffect(() => {
    if (!playing) return;
    let previous = performance.now();
    const timer = window.setInterval(
      () => {
        const current = performance.now();
        const elapsed = current - previous;
        previous = current;
        setNow((time) => (replay ? Math.min(duration, time + elapsed) : current));
      },
      reduced ? 200 : 32,
    );
    return () => clearInterval(timer);
  }, [replay, playing, duration, reduced]);
  const shown = replay ? events.filter((e) => times.get(e.id)! <= now) : events;

  const returning = new Set(
    shown.filter((e) => e.kind === "result" && e.requestId).map((e) => e.requestId),
  );
  const waiting = shown.filter((e) => (replay ? isRequest(e) && !returning.has(e.id) : e.waiting));
  // Never queue a reply behind a long trip. Collapse simultaneous parcels
  // on the same route without discarding the individual ledger entries.
  const current = new Map<string, (typeof rides)[number]>();
  if (!reduced)
    for (const ride of rides) {
      const { event } = ride;
      if (ride.start > now || ride.end <= now || returning.has(event.id)) continue;
      const key = event.kind === "handoff" ? event.id : `${event.from}:${event.to}`;
      current.set(key, ride);
    }
  const moving = [...current.values()];
  const hidden = new Set(
    moving.flatMap((r) =>
      r.event.kind === "handoff" &&
      r.event.itemId &&
      !data.questions.some((q) => q.itemId === r.event.itemId)
        ? [r.event.itemId]
        : [],
    ),
  );
  const parked = waiting.filter((e) => !moving.some((r) => r.event.id === e.id));
  const turning = waiting.filter(
    (e) => !moving.some((r) => r.event.id === e.id && now < r.start + r.load),
  );
  const minWidth = Math.max(1, Math.ceil(bots.length / 2)) * 240;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="desk-floor rk-scroll flex flex-1 overflow-auto">
        <div
          className="relative m-auto w-full"
          ref={host}
          style={{ minWidth, maxWidth: Math.max(1200, minWidth), height: beltHeight + 392 }}
        >
          {selected && (
            <button
              type="button"
              tabIndex={-1}
              className="absolute inset-0 cursor-default"
              aria-label={t`Close panel`}
              onClick={() => select()}
            />
          )}
          {width > 0 && (
            <div
              className="absolute inset-x-0 top-[196px] pointer-events-none"
              style={{ height: beltHeight }}
            >
              {layout.map((bot) => (
                <div className="pointer-events-auto" key={bot.id}>
                  <Bench
                    bot={bot}
                    data={data}
                    events={shown}
                    selected={selected}
                    replay={replay}
                    select={select}
                    hidden={hidden}
                    parked={parked.filter((e) => e.to === bot.id)}
                  />
                </div>
              ))}
              <Belt
                bots={layout}
                waiting={turning}
                moving={moving}
                replay={replay}
                paused={paused || reduced || (replay && now === duration)}
                now={now}
                focused={!!selected}
              />
            </div>
          )}
        </div>
      </div>
      {replay && (
        <div className="flex items-center gap-4 border-t px-6 py-3">
          <Button
            size="icon"
            aria-label={paused || now === duration ? t`Play` : t`Pause`}
            onClick={() => {
              if (now === duration) {
                setNow(0);
                setPaused(false);
              } else setPaused(!paused);
            }}
          >
            {paused || now === duration ? <Play /> : <Pause />}
          </Button>
          <time className="text-xs tabular-nums">
            {new Date(shown.at(-1)!.at).toLocaleTimeString(undefined, { timeZone: data.timezone })}
          </time>
          <div className="relative flex flex-1 items-center">
            {events.map((event) => (
              <span
                key={event.id}
                className="pointer-events-none absolute bottom-full w-0.5"
                style={{
                  left: `${(times.get(event.id)! * 100) / duration}%`,
                  height: event.kind === "handoff" ? 13 : 6,
                  background: ink(bots.find((bot) => bot.id === event.from)!),
                }}
              />
            ))}
            <input
              type="range"
              className="w-full accent-primary"
              aria-label={t`Replay today`}
              value={now}
              max={duration}
              onChange={(e) => setNow(Number(e.target.value))}
            />
          </div>
        </div>
      )}
    </div>
  );
}
