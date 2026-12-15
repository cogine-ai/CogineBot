import { useLingui } from "@lingui/react/macro";
import type { BotExchange, BotWorkbench } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { Pause, Play } from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { selectedSpaceId, subscribeSelectedSpace } from "../../lib/rpc";
import { Belt } from "./Belt";
import { Bench } from "./Bench";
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
import { Sky, skyPalette } from "./Sky";
import { Toolbar } from "./Toolbar";
import { useWorkbench } from "./use-workbench";
import "./bots.css";

export function BotsPage() {
  const space = useSyncExternalStore(subscribeSelectedSpace, selectedSpaceId);
  return <Workbench key={space} />;
}

function Workbench() {
  const { snapshot, starts, reload, failed } = useWorkbench();
  const [replayIds, setReplayIds] = useState<Set<string>>();
  const [selected, setSelected] = useState<string>();
  const [exiting, setExiting] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  const [target, setTarget] = useState<{ id: string }>();
  const [theme, setTheme] = useState<string>();
  const today = useMemo(
    () => snapshot?.exchanges.filter((e) => e.at >= snapshot.dayStart) ?? [],
    [snapshot],
  );
  // Freeze the timeline, not delivery status. A queued return can still be
  // revoked after replay starts. Leave replay if its records leave scope.
  const recording = useMemo(() => {
    if (!replayIds) return;
    const events = today.filter((e) => replayIds.has(e.id));
    return events.length === replayIds.size ? events : undefined;
  }, [today, replayIds]);
  useEffect(() => {
    if (replayIds && !recording) setReplayIds(undefined);
  }, [replayIds, recording]);
  // Restore the full floor immediately, keeping only the inert panel until its exit ends.
  const detailId = selected ?? exiting;
  const selectedItem = snapshot?.items.find((item) => item.id === detailId);
  const questions = snapshot?.questions.filter((q) => (q.itemId ?? q.messageId) === detailId) ?? [];
  const botId = selectedItem?.botId ?? questions[0]?.botId;
  const related = useMemo(
    () => (selectedItem && snapshot ? forItem(snapshot.exchanges, selectedItem.id) : []),
    [selectedItem, snapshot],
  );
  const peers = new Set([botId, ...related.flatMap((e) => [e.from, e.to])]);
  const focused = botId ? selected : undefined;
  const visible = focused ? snapshot?.bots.filter((bot) => peers.has(bot.id)) : snapshot?.bots;
  const select = (id?: string) => {
    setExiting(id ? undefined : selected);
    setSelected(id);
  };
  useLayoutEffect(() => {
    if (!exiting) return;
    const animations = panel.current?.getAnimations() ?? [];
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setExiting(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [exiting]);
  useEffect(() => {
    if (!selected || !snapshot) return;
    const moved = snapshot.exchanges.find((e) => e.sourceItemId === selected);
    if (moved) setSelected(moved.itemId);
    else if (!botId) setSelected(undefined);
  }, [snapshot, selected, botId]);
  return (
    <main
      style={skyPalette as CSSProperties}
      data-theme={theme}
      className="wb-world flex h-screen flex-col overflow-hidden text-foreground"
    >
      <Sky />
      <Toolbar
        snapshot={snapshot}
        bots={snapshot?.bots ?? []}
        failed={failed}
        playing={!!recording}
        answer={(id) => {
          if (recording) {
            starts.clear();
            setReplayIds(undefined);
          }
          select(id);
        }}
        locate={(id) => {
          select();
          setTarget({ id });
        }}
        changeLight={() =>
          setTheme((theme ?? document.documentElement.dataset.theme) === "dark" ? "light" : "dark")
        }
        replay={
          !today.length
            ? undefined
            : () => {
                select();
                starts.clear();
                setReplayIds(recording ? undefined : new Set(today.map((e) => e.id)));
              }
        }
      />
      {snapshot && visible && (
        <div className="relative flex min-h-0 flex-1" data-returning={exiting ? "" : undefined}>
          <Floor
            key={recording ? "replay" : "live"}
            data={snapshot}
            bots={visible}
            target={target}
            events={recording ?? (focused ? related : snapshot.exchanges)}
            replay={!!recording}
            starts={starts}
            select={select}
            selected={focused}
          />
          {botId && (
            <Detail
              key={detailId}
              ref={panel}
              exiting={!!exiting}
              item={selectedItem}
              questions={questions}
              botId={botId}
              refresh={() => reload.current()}
              data={snapshot}
              events={related}
              close={() => select()}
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
  target,
  events,
  starts,
  replay,
  selected,
  select,
}: {
  data: BotWorkbench;
  bots: BotWorkbench["bots"];
  target?: { id: string };
  events: BotExchange[];
  starts: Map<string, number>;
  replay: boolean;
  selected?: string;
  select: (id?: string) => void;
}) {
  const { t } = useLingui();
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!target) return;
    const desk = host.current?.querySelector<HTMLButtonElement>(
      `[data-desk="${CSS.escape(target.id)}"]`,
    );
    desk?.focus({ preventScroll: true });
    desk?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [target]);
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
  const times = useMemo(
    () => (replay ? replayTimes(events, layout) : starts),
    [replay, events, layout, starts],
  );
  const rides = useMemo(
    () => schedule(events, layout, times, replay),
    [events, layout, times, replay],
  );
  const last = rides.reduce((end, ride) => Math.max(end, ride.end), 0);
  const duration = replay ? replayDuration : last;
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

  const settled = new Set(
    shown
      .filter((e) => (e.kind === "result" || e.kind === "stopped") && e.requestId)
      .map((e) => e.requestId),
  );
  const waiting = shown.filter((e) => (replay ? isRequest(e) && !settled.has(e.id) : e.waiting));
  // Never queue a reply behind a long trip. Collapse simultaneous parcels
  // on the same route without discarding the individual ledger entries.
  const current = new Map<string, (typeof rides)[number]>();
  if (!reduced)
    for (const ride of rides) {
      const { event } = ride;
      if (ride.start > now || ride.end <= now || settled.has(event.id)) continue;
      const key = event.kind === "handoff" ? event.id : `${event.from}:${event.to}`;
      current.set(key, ride);
    }
  const moving = [...current.values()];
  const parked = waiting.filter((e) => !moving.some((r) => r.event.id === e.id));
  const turning = waiting.filter(
    (e) => !moving.some((r) => r.event.id === e.id && now < r.start + r.load),
  );
  const columns = Math.max(1, Math.ceil(bots.length / 2));
  const minWidth = columns * 240;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="desk-floor rk-scroll flex flex-1 overflow-auto">
        <div
          className="wb-stage relative m-auto w-full"
          data-focused={selected ? "" : undefined}
          ref={host}
          style={
            {
              "--wb-columns": columns,
              minWidth,
              maxWidth: Math.max(1280, minWidth),
              height: bots.length === 1 ? 340 : beltHeight + 453,
            } as CSSProperties
          }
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
              className="absolute inset-x-0 pointer-events-none"
              style={{ height: beltHeight, top: bots.length === 1 ? 275 : 262 }}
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
        <div className="flex items-center gap-4 border-t bg-background px-6 py-3">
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
              min={0}
              max={duration}
              onChange={(e) => setNow(Number(e.target.value))}
            />
          </div>
        </div>
      )}
    </div>
  );
}
