import { describe, expect, it } from "vitest";
import {
  defaultActiveHoursConfig,
  isWithinActiveHours,
  localPartsInTimeZone,
  nextActiveWindowStart,
  readActiveHoursConfig,
  sameLocalWorkday,
} from "./active-hours.js";

describe("active-hours", () => {
  it("treats all 7 days as workdays by default and parses custom workdays and hours", () => {
    const def = readActiveHoursConfig({});
    expect(def.startHour).toBe(9);
    expect(def.endHour).toBe(22);
    expect([...def.workDays].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);

    const weekdaysOnly = readActiveHoursConfig({
      HOLDING_ACTIVE_HOURS: "8-20",
      HOLDING_WORK_DAYS: "1-5",
    });
    expect(weekdaysOnly.startHour).toBe(8);
    expect(weekdaysOnly.endHour).toBe(20);
    expect([...weekdaysOnly.workDays].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("evaluates active hours and night sleep in the owner's timezone", () => {
    const cfg = defaultActiveHoursConfig();
    // 2026-12-07 09:00 Asia/Shanghai = 01:00 UTC
    expect(isWithinActiveHours(new Date("2026-12-07T00:59:00Z"), "Asia/Shanghai", cfg)).toBe(false);
    expect(isWithinActiveHours(new Date("2026-12-07T01:00:00Z"), "Asia/Shanghai", cfg)).toBe(true);
    // 2026-12-07 21:59 Asia/Shanghai = 13:59 UTC
    expect(isWithinActiveHours(new Date("2026-12-07T13:59:00Z"), "Asia/Shanghai", cfg)).toBe(true);
    // 2026-12-07 22:00 Asia/Shanghai = 14:00 UTC
    expect(isWithinActiveHours(new Date("2026-12-07T14:00:00Z"), "Asia/Shanghai", cfg)).toBe(false);
  });

  it("defers night wakes to next active window start with deterministic per-bot jitter", () => {
    const cfg = defaultActiveHoursConfig();
    // Final fractional minute before opening must land on today's 09:00, not skip to tomorrow.
    expect(nextActiveWindowStart(new Date("2026-12-07T08:59:01Z"), "UTC", cfg).toISOString()).toBe(
      "2026-12-07T09:00:00.000Z",
    );
    // 23:30 Asia/Shanghai on 2026-12-07 (15:30 UTC) -> next day 09:00 Asia/Shanghai (01:00 UTC on Dec 8)
    const night = new Date("2026-12-07T15:30:00Z");
    const exact = nextActiveWindowStart(night, "Asia/Shanghai", cfg);
    expect(exact.toISOString()).toBe("2026-12-08T01:00:00.000Z");

    const jitteredA = nextActiveWindowStart(night, "Asia/Shanghai", cfg, "bot-alpha");
    const jitteredB = nextActiveWindowStart(night, "Asia/Shanghai", cfg, "bot-alpha");
    expect(jitteredA.getTime()).toBe(jitteredB.getTime());
    expect(jitteredA.getTime()).toBeGreaterThanOrEqual(exact.getTime());
    expect(jitteredA.getTime()).toBeLessThanOrEqual(exact.getTime() + 20 * 60_000);
  });

  it("skips non-workdays when configured to weekdays only", () => {
    const weekdays = readActiveHoursConfig({ HOLDING_WORK_DAYS: "1-5" });
    // 2026-12-05 is Saturday (weekday=6), 12:00 Asia/Shanghai (04:00 UTC)
    const saturday = new Date("2026-12-05T04:00:00Z");
    expect(isWithinActiveHours(saturday, "Asia/Shanghai", weekdays)).toBe(false);
    // Default config treats Saturday as a workday
    expect(isWithinActiveHours(saturday, "Asia/Shanghai", defaultActiveHoursConfig())).toBe(true);

    const nextMonday = nextActiveWindowStart(saturday, "Asia/Shanghai", weekdays);
    const local = localPartsInTimeZone(nextMonday, "Asia/Shanghai");
    expect(local.dateKey).toBe("2026-12-07");
    expect(local.hour).toBe(9);
    expect(local.minute).toBe(0);
  });

  it("compares local workdays accurately across midnight", () => {
    const beforeMidnight = new Date("2026-12-07T15:59:00Z"); // 23:59 Asia/Shanghai Dec 7
    const afterMidnight = new Date("2026-12-07T16:01:00Z"); // 00:01 Asia/Shanghai Dec 8
    expect(sameLocalWorkday(beforeMidnight, afterMidnight, "Asia/Shanghai")).toBe(false);
    expect(sameLocalWorkday(beforeMidnight, afterMidnight, "UTC")).toBe(true);
  });
});
