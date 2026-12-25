import { describe, expect, it } from "vitest";
import { matchesArtifactDate } from "./artifact-date.js";

describe("artifact calendar filters", () => {
  const now = new Date(2026, 2, 3, 11, 30);
  const at = (day: number, hour = 0) => new Date(2026, 2, day, hour).toISOString();

  it("uses the local creation date, including midnight", () => {
    expect(matchesArtifactDate(at(2, 23), "today", now)).toBe(false);
    expect(matchesArtifactDate(at(3), "today", now)).toBe(true);
    expect(matchesArtifactDate(at(3, 23), "today", now)).toBe(true);
    expect(matchesArtifactDate("invalid", "today", now)).toBe(false);
    expect(matchesArtifactDate("invalid", "all", now)).toBe(true);
  });

  it("starts the week on Sunday even across a month or year boundary", () => {
    expect(now.getDay()).toBe(2);
    expect(matchesArtifactDate(at(0, 23), "week", now)).toBe(false);
    expect(matchesArtifactDate(at(1), "week", now)).toBe(true);
    const january = new Date(2026, 0, 1, 8);
    const sunday = new Date(2025, 11, 28).toISOString();
    expect(matchesArtifactDate(sunday, "week", january)).toBe(true);
    expect(matchesArtifactDate(sunday, "month", january)).toBe(false);
  });

  it("matches the local month and year instead of a rolling window", () => {
    expect(matchesArtifactDate(at(0, 23), "month", now)).toBe(false);
    expect(matchesArtifactDate(at(1), "month", now)).toBe(true);
    expect(matchesArtifactDate(new Date(2025, 2, 3).toISOString(), "month", now)).toBe(false);
  });
});
