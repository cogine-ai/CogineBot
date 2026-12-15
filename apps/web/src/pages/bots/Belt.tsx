import type { BotExchange } from "@rakazo/contracts";
import { Check, Mail } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Movement, Position } from "./flow";
import { beltHeight, dockInset, ink, progress } from "./flow";

function Lane({
  length,
  colors,
  speed,
  paused,
}: {
  length: number;
  colors: string[];
  speed: number;
  paused: boolean;
}) {
  const active = colors.length > 0;
  const strip = useRef<HTMLDivElement>(null);
  const motion = useRef({ offset: 0, speed: 0 });
  const stride = 15 * Math.max(1, colors.length);
  useEffect(() => {
    const node = strip.current;
    if (!node || paused) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const state = motion.current;
    let frame = 0;
    let previous = performance.now();
    function tick(now: number) {
      if (!node || media.matches) return;
      const seconds = (now - previous) / 1000;
      previous = now;
      const target = active ? speed : 0;
      const delta = (state.speed - target) * (1 - Math.exp(-7 * seconds));
      state.offset = (state.offset + target * seconds + delta / 7) % stride;
      state.speed -= delta;
      node.style.transform = `translateX(${state.offset}px)`;
      if (active || state.speed > 0.5) frame = requestAnimationFrame(tick);
    }
    if (active || state.speed > 0.5) frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active, paused, speed, stride]);
  return (
    <div className="absolute h-[22px] overflow-hidden" style={{ width: length }}>
      <div ref={strip} className="flex h-full w-max items-center" style={{ marginLeft: -stride }}>
        {Array.from({ length: Math.ceil((length + stride) / 15) }, (_, index) => (
          <span
            key={index}
            className="grid w-[15px] wb-tread place-items-center"
            style={{ color: colors[index % colors.length] }}
          >
            <span
              className={
                active
                  ? "size-2.5 rotate-45 rounded-[1px] border-current border-r-2 border-t-2"
                  : "h-3 border-r-2"
              }
            />
          </span>
        ))}
      </div>
    </div>
  );
}

export function Belt({
  bots,
  waiting,
  moving,
  replay,
  paused,
  now,
  focused,
}: {
  bots: Position[];
  waiting: BotExchange[];
  moving: Movement[];
  replay: boolean;
  paused: boolean;
  now: number;
  focused: boolean;
}) {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const columns = bots.filter((bot) => bot.top);
  const activity = new Map<string, Set<string>>();
  function mark(lane: string, color: string) {
    if (!activity.has(lane)) activity.set(lane, new Set());
    activity.get(lane)!.add(color);
  }
  for (const event of [
    ...waiting,
    ...moving
      .filter((ride) => now >= ride.start + ride.load && now <= ride.end - ride.load)
      .map((ride) => ride.event),
  ]) {
    const from = byId.get(event.from);
    const to = byId.get(event.to);
    if (!from || !to) continue;
    mark(`out${from.id}`, ink(from));
    mark(`in${to.id}`, ink(from));
    for (let i = Math.min(from.column, to.column); i < Math.max(from.column, to.column); i++)
      mark((from.x < to.x ? "right" : "left") + i, ink(from));
  }
  function lane(key: string, length: number) {
    return (
      <Lane
        length={length}
        colors={[...(activity.get(key) ?? [])]}
        speed={replay ? 240 : 90}
        paused={paused}
      />
    );
  }
  if (bots.length < 2) return null;
  const stub = beltHeight / 2 - 24;
  const inset = focused ? columns[0]!.x - 25 : Math.max(24, columns[0]!.x - 140);
  return (
    <div aria-hidden="true" className="absolute inset-0 pointer-events-none" dir="ltr">
      <div
        className="wb-rail absolute top-1/2 h-[46px] -translate-y-1/2 rounded-full border-2 border-border bg-muted"
        style={{ left: inset, right: inset }}
      >
        <div className="absolute inset-x-5 top-1/2 border-t border-border" />
      </div>
      {columns.map((bot, i) => {
        const next = columns[i + 1];
        const length = next ? next.x - bot.x - 48 : 0;
        return (
          <div key={bot.id} className="absolute top-1/2" style={{ left: bot.x }}>
            <div className="wb-hub absolute -left-6 -top-6 size-12 rounded-lg border-2 border-border bg-muted" />
            {next && (
              <>
                <div className="absolute left-6 top-0">{lane(`right${i}`, length)}</div>
                <div className="absolute top-0 rotate-180" style={{ left: length + 24 }}>
                  {lane(`left${i}`, length)}
                </div>
              </>
            )}
          </div>
        );
      })}
      {bots.map((bot) => (
        <div
          key={bot.id}
          className="wb-rail absolute w-[46px] border-x-2 border-border bg-muted"
          style={{
            height: stub + bot.offset,
            top: bot.top ? -bot.offset : stub + 48,
            left: bot.x - 23,
            transform: bot.top ? "" : "rotate(180deg)",
          }}
        >
          <div className="absolute left-1/2 inset-y-0 border-l border-border" />
          <div className="absolute left-[22px] rotate-90">
            {lane(`out${bot.id}`, stub + bot.offset)}
          </div>
          <div className="absolute bottom-0 left-[20px] -rotate-90">
            {lane(`in${bot.id}`, stub + bot.offset)}
          </div>
          <div className="wb-plug absolute -left-1 -top-0.5 h-1.5 w-[50px] rounded-sm bg-muted-foreground" />
        </div>
      ))}
      {moving.map((ride) => {
        const { event, start, end, load, d } = ride;
        const amount = Math.min(1, (now - start) / load, (end - now) / load);
        const atSource = now < start + load;
        const bot = byId.get(atSource ? event.from : event.to)!;
        const lift = (bot.top ? -1 : 1) * dockInset * (1 - amount);
        return (
          <div
            key={event.id}
            data-ride={event.kind}
            className="wb-packet absolute flex items-center shadow-md rounded-md bg-card text-card-foreground"
            style={{
              offsetPath: `path('${d}')`,
              offsetRotate: "0deg",
              offsetDistance: `${100 * progress(ride, now)}%`,
              transform: `translateY(${lift}px) scale(${amount})`,
              opacity: Math.min(1, amount * 3),
            }}
          >
            {event.kind === "handoff" ? (
              <span className="w-44 truncate rounded-lg border px-3 py-2 text-xs font-medium">
                {event.text}
              </span>
            ) : (
              <span
                className="grid h-5 w-7 place-items-center rounded-md text-primary-foreground"
                style={{ background: ink(byId.get(event.from)!) }}
              >
                {event.kind === "result" ? <Check size={15} /> : <Mail size={15} />}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
