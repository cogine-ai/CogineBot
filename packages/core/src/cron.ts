import { Cron } from "croner";
import {
  DAY_MS,
  moveRoutineWallTime,
  routineWallInstant,
  routineWallTime,
  validRoutineTimezone,
} from "./routine-time.js";

const WEEKDAYS = "1-5";
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const ONCE_ROUTINE_CRON = "@once";

export function isOneShotRoutineCron(cron: string): boolean {
  return cron.trim() === ONCE_ROUTINE_CRON;
}

// A routine is one-shot only when it has exactly one schedule and that
// schedule is @once — a mix of @once plus recurring schedules doesn't make
// sense (the one-shot slot would never get a "next run" to compute).
export function isOneShotRoutineCrons(crons: string[]): boolean {
  return crons.length === 1 && isOneShotRoutineCron(crons[0] ?? "");
}

/**
 * True when a routine is currently paused due to consecutive failures rather than a manual pause.
 * `failurePaused` tracks the active pause reason independently from `failurePausedAt` (the
 * failure-streak boundary), so resuming and manually pausing before the next run clears the
 * failure-pause badge without discarding the streak boundary. Falls back to the timestamp
 * heuristic when older servers omit `failurePaused`.
 */
export function isRoutineFailurePaused(routine: {
  active: boolean;
  failurePaused?: boolean;
  failurePausedAt?: string | null;
  lastRunAt?: string | null;
}): boolean {
  if (routine.active) return false;
  if (typeof routine.failurePaused === "boolean") return routine.failurePaused;
  if (!routine.failurePausedAt) return false;
  const pausedMs = Date.parse(routine.failurePausedAt);
  if (!Number.isFinite(pausedMs)) return false;
  if (!routine.lastRunAt) return true;
  const lastRunMs = Date.parse(routine.lastRunAt);
  return !Number.isFinite(lastRunMs) || lastRunMs <= pausedMs;
}

// True when @once is combined with any other schedule — never valid, since
// the one-shot slot has no "next run" to compute and would sit inert
// forever. Callers that persist crons must reject this rather than let
// isOneShotRoutineCrons quietly classify the array as recurring.
export function hasMixedOneShotSchedule(crons: string[]): boolean {
  return crons.length > 1 && crons.some(isOneShotRoutineCron);
}

export const CRON_FREQS = [
  "Every hour",
  "Every day",
  "Weekdays",
  "Every week",
  "Every month",
  "Interval",
  "Advanced",
] as const;

export type CronFreq = (typeof CRON_FREQS)[number];
export type CronUnit = "minutes" | "hours" | "days";

export type CronPreset = {
  freq: CronFreq;
  n: number;
  unit: CronUnit;
  time: string;
  cron: string;
};

export type CronPresetInput = {
  freq: CronFreq;
  n?: number;
  unit?: CronUnit;
  time?: string;
  cron?: string;
};

export function defaultCronPreset(): CronPreset {
  return { freq: "Every day", n: 3, unit: "minutes", time: "9:00 AM", cron: "" };
}

const INTERVAL_AMOUNTS = [1, 2, 3, 5, 10, 15, 30, 45];
export const CRON_INTERVAL_MAX: Record<CronUnit, number> = { minutes: 59, hours: 23, days: 31 };

// Cron steps cannot exceed the field's range, so offer only amounts that fit.
export function cronIntervalAmounts(unit: CronUnit, current?: number): number[] {
  const amounts = INTERVAL_AMOUNTS.filter((n) => n <= CRON_INTERVAL_MAX[unit]);
  if (current === undefined || current > CRON_INTERVAL_MAX[unit] || amounts.includes(current)) {
    return amounts;
  }
  return [...amounts, current].sort((a, b) => a - b);
}

export function clampIntervalAmount(n: number, unit: CronUnit): number {
  if (n <= CRON_INTERVAL_MAX[unit]) return n;
  return cronIntervalAmounts(unit).at(-1) ?? 1;
}

export function cronFromPreset(input: CronPresetInput): string {
  const advancedCron = input.cron?.trim();
  if (input.freq === "Advanced") {
    if (advancedCron && isOneShotRoutineCron(advancedCron)) return ONCE_ROUTINE_CRON;
    return advancedCron || "*/3 * * * *";
  }
  if (input.freq === "Every hour") return "0 * * * *";
  if (input.freq === "Interval") {
    const n = Number.isFinite(input.n) && (input.n ?? 0) > 0 ? (input.n as number) : 5;
    if (input.unit === "days") return `0 0 */${n} * *`;
    if (input.unit === "hours") return `0 */${n} * * *`;
    return `*/${n} * * * *`;
  }
  const { hour, minute } = parseClock(input.time ?? "9:00 AM");
  if (input.freq === "Weekdays") return `${minute} ${hour} * * ${WEEKDAYS}`;
  if (input.freq === "Every week") return `${minute} ${hour} * * 1`;
  if (input.freq === "Every month") return `${minute} ${hour} 1 * *`;
  return `${minute} ${hour} * * *`;
}

export function presetFromCron(cron: string): CronPreset {
  const preset = parseCronPreset(cron);
  if (preset.freq === "Interval" && preset.n > CRON_INTERVAL_MAX[preset.unit]) {
    return { ...defaultCronPreset(), freq: "Advanced", cron: cron.trim() };
  }
  return preset;
}

function parseCronPreset(cron: string): CronPreset {
  const base = defaultCronPreset();
  const trimmed = cron.trim();
  if (isOneShotRoutineCron(trimmed)) {
    return { ...base, freq: "Advanced", cron: ONCE_ROUTINE_CRON };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 5) {
    return { ...base, freq: "Advanced", cron: trimmed };
  }
  const minute = parts[0] ?? "*";
  const hour = parts[1] ?? "*";
  const day = parts[2] ?? "*";
  const month = parts[3] ?? "*";
  const dow = parts[4] ?? "*";
  if (month !== "*") {
    return { ...base, freq: "Advanced", cron: trimmed };
  }

  const minuteStep = stepValue(minute);
  const hourStep = stepValue(hour);
  const dayStep = stepValue(day);

  if (minute === "0" && hour === "*" && day === "*" && dow === "*") {
    return { ...base, freq: "Every hour" };
  }
  if (minuteStep && hour === "*" && day === "*" && dow === "*") {
    return { ...base, freq: "Interval", n: minuteStep, unit: "minutes" };
  }
  if (minute === "0" && hourStep && day === "*" && dow === "*") {
    return { ...base, freq: "Interval", n: hourStep, unit: "hours" };
  }
  if (minute === "0" && hour === "0" && dayStep && dow === "*") {
    return { ...base, freq: "Interval", n: dayStep, unit: "days" };
  }
  if (!isCronClock(minute, hour)) {
    return { ...base, freq: "Advanced", cron: trimmed };
  }

  const time = formatClock(Number(hour), Number(minute));
  if (day === "*" && dow === WEEKDAYS) {
    return { ...base, freq: "Weekdays", time };
  }
  if (day === "*" && dow === "1") {
    return { ...base, freq: "Every week", time };
  }
  if (day === "1" && dow === "*") {
    return { ...base, freq: "Every month", time };
  }
  if (day === "*" && dow === "*") {
    return { ...base, freq: "Every day", time };
  }
  return { ...base, freq: "Advanced", cron: trimmed };
}

export function describeCronPreset(preset: CronPreset): { lead: string; detail: string } {
  if (preset.freq === "Interval") {
    return { lead: "Every", detail: `${preset.n} ${preset.unit}` };
  }
  if (preset.freq === "Every hour") {
    return { lead: "Every hour", detail: "" };
  }
  if (preset.freq === "Advanced") {
    return { lead: "Cron", detail: preset.cron || "*/3 * * * *" };
  }
  if (preset.freq === "Weekdays") {
    return { lead: "Weekdays", detail: `at ${preset.time}` };
  }
  if (preset.freq === "Every week") {
    return { lead: "Every Monday", detail: `at ${preset.time}` };
  }
  if (preset.freq === "Every month") {
    return { lead: "Monthly", detail: `on the 1st at ${preset.time}` };
  }
  return { lead: "Every day", detail: `at ${preset.time}` };
}

export function formatSchedule(preset: CronPreset): string {
  const { lead, detail } = describeCronPreset(preset);
  return [lead, detail].filter(Boolean).join(" ");
}

// The editor presets only represent Monday; cron also aliases Sunday as 7.
export function weeklyCronTime(cron: string) {
  const weekly = /^(\d+)\s+(\d+)\s+\*\s+\*\s+([0-7])$/.exec(cron.trim());
  if (!weekly || !isCronClock(weekly[1] ?? "", weekly[2] ?? "")) return null;
  return { weekday: Number(weekly[3]) % 7, hour: Number(weekly[2]), minute: Number(weekly[1]) };
}

export function formatCron(cron: string): string {
  if (isOneShotRoutineCron(cron)) return "One-time";
  const weekly = weeklyCronTime(cron);
  if (weekly) {
    return `Every ${WEEKDAY_NAMES[weekly.weekday]} at ${formatClock(weekly.hour, weekly.minute)}`;
  }
  return formatSchedule(presetFromCron(cron));
}

export function resolveRoutineNextRunAt(
  cron: string,
  from: Date,
  timezone: string,
  existing: Date | null | undefined,
): Date | null {
  if (isOneShotRoutineCron(cron)) return existing ?? null;
  return nextCronDate(cron, from, timezone);
}

export function nextCronDate(cron: string, from: Date, timezone = "UTC"): Date {
  if (isOneShotRoutineCron(cron)) {
    throw new Error("nextCronDate does not apply to one-shot routines");
  }
  if (cron.trim().split(/\s+/).length !== 5) {
    throw new RangeError("Cron expressions must contain five fields");
  }
  const zone = validRoutineTimezone(timezone);
  // Cron matches calendar fields. Resolve those matches in the Routine zone so the
  // repeated hour never sends a job back into the past or runs an occurrence twice.
  const schedule = new Cron(cron, { paused: true, utcOffset: 0 });
  let wall = routineWallTime(from.getTime(), zone);
  for (;;) {
    const match = schedule.nextRun(new Date(wall));
    if (!match) throw new RangeError(`Cron expression has no future run: ${cron}`);
    wall = match.getTime();
    const next = routineWallInstant(wall, zone);
    if (next > from.getTime()) return new Date(next);
  }
}

export function nextRoutineDateFrom(
  crons: string[],
  now: Date,
  zone: string,
  startAt?: Date | null,
) {
  // The cron search is exclusive. Include an exact match when the floor is in the future.
  const from = startAt && startAt >= now ? new Date(startAt.getTime() - 1) : now;
  return nextCronDateAcrossStrict(crons, from, zone);
}

function intervalPreset(cron: string): CronPreset | undefined {
  // Saved intervals can exceed the picker limits. Keep their scheduling semantics.
  const preset = parseCronPreset(cron);
  return preset.freq === "Interval" && cronFromPreset(preset) === cron.trim() ? preset : undefined;
}

export function isIntervalCron(cron: string): boolean {
  return intervalPreset(cron) !== undefined;
}

/** Keep the author's cadence selection when its text also represents raw cron. */
export function routineCronPresets(crons: string[], intervalBased?: boolean): CronPreset[] {
  return crons.map((cron) => {
    const preset = presetFromCron(cron);
    return intervalBased === false && preset.freq === "Interval"
      ? { ...preset, freq: "Advanced", cron }
      : preset;
  });
}

function unevenInterval(crons: string[], intervalBased: boolean): CronPreset | undefined {
  const cron = crons[0];
  if (!intervalBased || crons.length !== 1 || !cron) return undefined;
  const preset = intervalPreset(cron);
  if (!preset) return undefined;
  const span = { minutes: 60, hours: 24, days: 1 }[preset.unit];
  if (preset.n > CRON_INTERVAL_MAX[preset.unit] || span % preset.n === 0) return undefined;
  return preset;
}

export function intervalUsesAnchor(crons: string[], intervalBased: boolean): boolean {
  return Boolean(unevenInterval(crons, intervalBased));
}

/** A future start follows the local calendar, except for elapsed-time intervals. */
export function retimeRoutineStart(
  crons: string[],
  first: Date,
  fromZone: string,
  toZone: string,
  intervalBased: boolean,
): Date {
  const interval = unevenInterval(crons, intervalBased);
  return interval && interval.unit !== "days"
    ? first
    : moveRoutineWallTime(first, fromZone, toZone, true);
}

/** Keep the authored midnight when an original day anchor landed in a DST gap. */
export function retimeIntervalAnchor(
  cron: string,
  first: Date,
  fromZone: string,
  toZone: string,
): Date {
  const preset = intervalPreset(cron);
  if (preset?.unit === "days") {
    const wall = routineWallTime(first.getTime(), validRoutineTimezone(fromZone));
    const midnight = Math.floor(wall / DAY_MS) * DAY_MS;
    return new Date(routineWallInstant(midnight, validRoutineTimezone(toZone)));
  }
  if (unevenInterval([cron], true)) return first;
  return moveRoutineWallTime(first, fromZone, toZone);
}

/** Keep an occurrence's local time when moving a repeat to a new zone, including a delayed start. */
export function retimeRoutineTimezone(
  crons: string[],
  due: Date,
  now: Date,
  fromZone: string,
  toZone: string,
) {
  const source = validRoutineTimezone(fromZone);
  const wall = routineWallTime(due.getTime(), source);
  const before = routineWallTime(due.getTime() - 1, source);
  // At a clock jump, the persisted instant can stand for a skipped calendar slot.
  const gapSlot =
    wall - before > 1 ? nextCronDateAcrossStrict(crons, new Date(before), "UTC") : null;
  const authoredWall = gapSlot && gapSlot.getTime() <= wall ? gapSlot.getTime() : wall;
  const local = new Date(routineWallInstant(authoredWall, validRoutineTimezone(toZone)));
  if (
    local > now &&
    (crons.length > 1 || local <= due || authoredWall !== wall) &&
    nextRoutineDateFrom(crons, now, toZone, local)?.getTime() === local.getTime()
  ) {
    return local;
  }
  return nextRoutineDateFrom(crons, now, toZone, local > now ? due : null);
}

/** Continue an uneven interval from its due occurrence. Multi-cron plans keep calendar matching. */
export function nextRoutineOccurrence(
  crons: string[],
  due: Date,
  now: Date,
  zone: string,
  intervalBased = false,
): Date | null {
  const from = new Date(Math.max(due.getTime(), now.getTime()));
  const interval = unevenInterval(crons, intervalBased);
  if (!interval || crons[0] === undefined) return nextCronDateAcross(crons, from, zone);
  if (interval.unit !== "days") {
    const gap = interval.n * (interval.unit === "hours" ? 3_600_000 : 60_000);
    return new Date(due.getTime() + (Math.floor((from.getTime() - due.getTime()) / gap) + 1) * gap);
  }
  const validZone = validRoutineTimezone(zone);
  const dueWall = routineWallTime(due.getTime(), validZone);
  const midnight = Math.floor(dueWall / DAY_MS) * DAY_MS;
  const anchor = routineWallInstant(midnight, validZone) === due.getTime() ? midnight : dueWall;
  const gap = interval.n * DAY_MS;
  const fromWall = routineWallTime(from.getTime(), validZone);
  for (let step = Math.max(1, Math.floor((fromWall - anchor) / gap)); ; step++) {
    const next = routineWallInstant(anchor + step * gap, validZone);
    if (next > from.getTime()) return new Date(next);
  }
}

// Nearest next run across every recurring schedule on a routine. Ignores
// @once slots (they don't recur) and any schedule that fails to parse. Only
// the wakeup path (packages/adapters/src/executor.ts) should use this —
// legacy or hand-edited records may carry a stale cron, and skipping it
// there is safer than crashing the wakeup job. Anything that persists a
// routine's crons must reject malformed input instead — see
// nextCronDateAcrossStrict.
export function nextCronDateAcross(crons: string[], from: Date, timezone = "UTC"): Date | null {
  let earliest: Date | null = null;
  for (const cron of crons) {
    if (isOneShotRoutineCron(cron)) continue;
    let next: Date;
    try {
      next = nextCronDate(cron, from, timezone);
    } catch {
      continue;
    }
    if (!earliest || next < earliest) earliest = next;
  }
  return earliest;
}

// Same as nextCronDateAcross, but throws on the first malformed recurring
// cron instead of silently skipping it. Use this before persisting a
// routine's crons — a partially-invalid array should be rejected outright,
// not saved with the bad entry quietly never firing.
export function nextCronDateAcrossStrict(
  crons: string[],
  from: Date,
  timezone = "UTC",
): Date | null {
  let earliest: Date | null = null;
  for (const cron of crons) {
    if (isOneShotRoutineCron(cron)) continue;
    const next = nextCronDate(cron, from, timezone);
    if (!earliest || next < earliest) earliest = next;
  }
  return earliest;
}

function parseClock(time: string): { hour: number; minute: number } {
  const [rawH, rest] = time.split(":");
  const minute = Number((rest ?? "00").slice(0, 2));
  let hour = Number(rawH);
  if (/pm/i.test(time) && hour < 12) hour += 12;
  if (/am/i.test(time) && hour === 12) hour = 0;
  return { hour, minute };
}

function formatClock(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${period}`;
}

function stepValue(expr: string): number | null {
  const match = /^\*\/(\d+)$/.exec(expr);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isInt(expr: string): boolean {
  return /^\d+$/.test(expr);
}

function isCronClock(minute: string, hour: string): boolean {
  return isInt(minute) && Number(minute) <= 59 && isInt(hour) && Number(hour) <= 23;
}
