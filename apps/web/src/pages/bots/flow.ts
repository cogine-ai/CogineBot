import type { BotExchange, BotWorkbench } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";

export type Desk = BotWorkbench["bots"][number];
export type Item = BotWorkbench["items"][number];
export type Question = BotWorkbench["questions"][number];

export function ink(bot: Desk) {
  const avatar = parseBotAvatarValue(bot.color);
  return avatar.kind === "image" || avatar.kind === "other" ? "var(--foreground)" : avatar.color;
}
export function isRequest(event: BotExchange) {
  return event.kind === "request" || event.kind === "question";
}

export function forItem(events: BotExchange[], itemId: string) {
  const related = new Set([itemId]);
  for (const event of events.toReversed()) {
    if (event.itemId && related.has(event.itemId) && event.sourceItemId)
      related.add(event.sourceItemId);
  }
  return events.filter((event) => event.itemId && related.has(event.itemId));
}

export function contacts(events: BotExchange[], id: string, outgoing: boolean) {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (!isRequest(event) || (outgoing ? event.from : event.to) !== id) continue;
    const peer = outgoing ? event.to : event.from;
    counts.set(peer, (counts.get(peer) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

export const replayDuration = 90000;
export const beltHeight = 232;
const mid = beltHeight / 2;
// Keep half a card plus its outline clear of both desks.
export const dockInset = 24;
const replaySpeed = 240;
const replayLoad = 400;
export function positions(bots: Desk[], width: number) {
  const columns = Math.ceil(bots.length / 2);
  return bots.map((bot, index) => ({
    ...bot,
    column: index % columns,
    top: index < columns,
    offset: ((index % columns) % 2) * 19,
    x: (((index % columns) + 0.5) * width) / columns,
  }));
}
export type Position = ReturnType<typeof positions>[number];

function path(a: Position, b: Position) {
  const x = a.x + (a.top ? -11 : 11);
  const end = b.x + (b.top ? 11 : -11);
  const y = a.top ? dockInset - a.offset : beltHeight + a.offset - dockInset;
  const bottom = b.top ? dockInset - b.offset : beltHeight + b.offset - dockInset;
  const lane = mid + (b.x > a.x ? 11 : -11);
  return {
    d: `M${x} ${y}V${lane}H${end}V${bottom}`,
    length: Math.abs(y - lane) + Math.abs(x - end) + Math.abs(bottom - lane),
  };
}

export type Movement = {
  event: BotExchange;
  start: number;
  end: number;
  d: string;
  load: number;
  length: number;
  speed: number;
};

// Integrate v(t) = speed * (1 - exp(-7t)) from rest. The item and arrows
// share this ramp. Loading and unloading happen at the plugs, off the belt.
export function travel(time: number, speed: number) {
  return speed * (time - (1 - Math.exp(-7 * time)) / 7);
}
export function progress(ride: Movement, now: number) {
  const elapsed = Math.max(0, now - ride.start - ride.load) / 1000;
  return Math.min(1, travel(elapsed, ride.speed) / ride.length);
}

function rideDuration(length: number, speed: number, load: number) {
  return 2 * load + 1000 * (length / speed + 1 / 7);
}

export function schedule(
  events: BotExchange[],
  bots: Position[],
  started: Map<string, number>,
  replay: boolean,
) {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const movements: Movement[] = [];
  const speed = replay ? replaySpeed : 90;
  const load = replay ? replayLoad : 900;
  for (const event of events) {
    const from = byId.get(event.from);
    const to = byId.get(event.to);
    const start = started.get(event.id);
    if (!from || !to || start === undefined || event.kind === "status" || event.kind === "stopped")
      continue;
    const route = path(from, to);
    const end = start + rideDuration(route.length, speed, load);
    movements.push({ event, start, end, ...route, load, speed });
  }
  return movements;
}

export function replayTimes(events: BotExchange[], bots: Position[]) {
  // Scale the timestamp range once, leaving enough time for the longest route.
  // Keep the same spacing if a result is later marked as stopped.
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  let tail = 8000;
  for (const event of events) {
    const from = byId.get(event.from);
    const to = byId.get(event.to);
    if (!from || !to) continue;
    tail = Math.max(tail, rideDuration(path(from, to).length, replaySpeed, replayLoad));
  }
  const windowMs = Math.max(0, replayDuration - Math.ceil(tail));
  const first = Date.parse(events[0]!.at);
  const span = Math.max(1, Date.parse(events.at(-1)!.at) - first);
  return new Map(
    events.map((event) => [event.id, ((Date.parse(event.at) - first) / span) * windowMs]),
  );
}

export function questionText(question: Question) {
  return question.blocks
    .filter((block) => block.kind === "ask")
    .map((block) => block.text)
    .join(" · ");
}
