import { createHash } from "node:crypto";

export const DEFAULT_ACTIVE_START_HOUR = 9;
export const DEFAULT_ACTIVE_END_HOUR = 22;
export const DEFAULT_WORK_DAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6];
const MAX_WAKE_JITTER_MINUTES = 20;

export type ActiveHoursConfig = {
  /** Inclusive local start hour (0..23). Default 9 (09:00). */
  startHour: number;
  /** Exclusive local end hour (1..24). Default 22 (22:00). */
  endHour: number;
  /** Active weekday numbers (0 = Sunday .. 6 = Saturday). Defaults to all 7 days. */
  workDays: ReadonlySet<number>;
};

export type LocalTimeParts = {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
  dateKey: string;
  weekdayShort: string;
  timeZone: string;
  label: string;
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function defaultActiveHoursConfig(): ActiveHoursConfig {
  return {
    startHour: DEFAULT_ACTIVE_START_HOUR,
    endHour: DEFAULT_ACTIVE_END_HOUR,
    workDays: new Set(DEFAULT_WORK_DAYS),
  };
}

export function normalizeActiveHoursConfig(
  override?: Partial<ActiveHoursConfig>,
): ActiveHoursConfig {
  const defaults = defaultActiveHoursConfig();
  const startHour =
    override?.startHour !== undefined &&
    Number.isInteger(override.startHour) &&
    override.startHour >= 0 &&
    override.startHour <= 23
      ? override.startHour
      : defaults.startHour;
  const endHour =
    override?.endHour !== undefined &&
    Number.isInteger(override.endHour) &&
    override.endHour >= 1 &&
    override.endHour <= 24 &&
    override.endHour > startHour
      ? override.endHour
      : defaults.endHour > startHour
        ? defaults.endHour
        : 24;
  const workDays =
    override?.workDays && override.workDays.size > 0
      ? new Set([...override.workDays].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      : defaults.workDays;
  return {
    startHour,
    endHour,
    workDays: workDays.size > 0 ? workDays : defaults.workDays,
  };
}

export function readActiveHoursConfig(
  env: Record<string, string | undefined> = process.env,
): ActiveHoursConfig {
  let startHour: number | undefined;
  let endHour: number | undefined;
  const rawHours = env.HOLDING_ACTIVE_HOURS?.trim();
  if (rawHours) {
    const match = rawHours.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    if (match) {
      const parsedStart = Number.parseInt(match[1]!, 10);
      const parsedEnd = Number.parseInt(match[2]!, 10);
      if (
        parsedStart >= 0 &&
        parsedStart <= 23 &&
        parsedEnd >= 1 &&
        parsedEnd <= 24 &&
        parsedEnd > parsedStart
      ) {
        startHour = parsedStart;
        endHour = parsedEnd;
      }
    }
  }

  let workDays: Set<number> | undefined;
  const rawDays = env.HOLDING_WORK_DAYS?.trim();
  if (rawDays) {
    const parsed = new Set<number>();
    for (const part of rawDays.split(",")) {
      const token = part.trim();
      const range = token.match(/^(\d)\s*-\s*(\d)$/);
      if (range) {
        const from = Number.parseInt(range[1]!, 10);
        const to = Number.parseInt(range[2]!, 10);
        if (from <= to && from >= 0 && to <= 6) {
          for (let d = from; d <= to; d++) parsed.add(d);
        }
      } else if (/^\d$/.test(token)) {
        const day = Number.parseInt(token, 10);
        if (day >= 0 && day <= 6) parsed.add(day);
      }
    }
    if (parsed.size > 0) workDays = parsed;
  }

  return normalizeActiveHoursConfig({ startHour, endHour, workDays });
}

export function normalizeTimeZone(raw: string | null | undefined): string {
  const candidate = raw?.trim();
  if (!candidate) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

export function localPartsInTimeZone(date: Date, rawTimeZone?: string | null): LocalTimeParts {
  const timeZone = normalizeTimeZone(rawTimeZone);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = Number.parseInt(get("year"), 10);
  const month = Number.parseInt(get("month"), 10);
  const day = Number.parseInt(get("day"), 10);
  const rawHour = Number.parseInt(get("hour"), 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number.parseInt(get("minute"), 10);
  const weekdayShort = get("weekday") || "Mon";
  const weekday = WEEKDAY_MAP[weekdayShort] ?? 1;
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateKey = `${year}-${pad(month)}-${pad(day)}`;
  return {
    year,
    month,
    day,
    weekday,
    hour,
    minute,
    dateKey,
    weekdayShort,
    timeZone,
    label: `${dateKey} ${pad(hour)}:${pad(minute)} ${timeZone} (${weekdayShort})`,
  };
}

export function isWithinActiveHours(
  now: Date,
  rawTimeZone: string | null | undefined,
  config: ActiveHoursConfig = defaultActiveHoursConfig(),
): boolean {
  const local = localPartsInTimeZone(now, rawTimeZone);
  return (
    config.workDays.has(local.weekday) &&
    local.hour >= config.startHour &&
    local.hour < config.endHour
  );
}

export function sameLocalWorkday(
  a: Date | null | undefined,
  b: Date,
  rawTimeZone?: string | null,
): boolean {
  if (!a) return false;
  return (
    localPartsInTimeZone(a, rawTimeZone).dateKey === localPartsInTimeZone(b, rawTimeZone).dateKey
  );
}

function deterministicJitterMinutes(seed: string | undefined): number {
  if (!seed) return 0;
  const hash = createHash("sha256").update(seed).digest();
  return hash.readUInt16BE(0) % (MAX_WAKE_JITTER_MINUTES + 1);
}

/**
 * Computes the next UTC instant when the local active window opens (startHour:00 on an eligible workday)
 * strictly after `now`, plus an optional deterministic 0..20 minute jitter per bot.
 */
export function nextActiveWindowStart(
  now: Date,
  rawTimeZone: string | null | undefined,
  config: ActiveHoursConfig = defaultActiveHoursConfig(),
  jitterSeed?: string,
): Date {
  const timeZone = normalizeTimeZone(rawTimeZone);
  const jitterMs = deterministicJitterMinutes(jitterSeed) * 60_000;
  // Step forward in 15-minute increments up to 8 days to handle arbitrary DST transitions cleanly.
  // Align to the next whole minute first so startHour:00 lands accurately.
  const baseMs = Math.ceil(now.getTime() / 60_000) * 60_000;
  const maxSteps = 8 * 24 * 4;
  for (let step = 0; step <= maxSteps; step++) {
    const candidate = new Date(baseMs + step * 15 * 60_000);
    const local = localPartsInTimeZone(candidate, timeZone);
    if (!config.workDays.has(local.weekday)) continue;
    if (local.hour === config.startHour && local.minute < 15) {
      // Back up to exact startHour:00
      const exactStart = new Date(candidate.getTime() - local.minute * 60_000);
      if (exactStart.getTime() > now.getTime()) {
        return new Date(exactStart.getTime() + jitterMs);
      }
    }
  }
  return new Date(now.getTime() + 60 * 60_000 + jitterMs);
}
