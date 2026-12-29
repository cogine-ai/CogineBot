import type { T3SessionPage } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { createT3Timeline, t3EntrySource, t3SessionPhase } from "./t3-session-timeline.js";

const first: T3SessionPage = {
  title: "Test",
  botName: "Bot",
  startedAt: "2026-05-01T08:00:00Z",
  status: "running",
  nextPosition: 3,
  entries: [
    {
      position: 3,
      kind: "command",
      title: "Test",
      text: "running",
      active: true,
      failed: false,
      updatedAt: null,
      more: null,
    },
  ],
};

it("checks an open empty thread slowly until the first run starts", () => {
  const timeline = createT3Timeline();
  const empty = { ...first, entries: [], nextPosition: null, notStarted: true };
  expect(t3SessionPhase(empty)).toBe("idle");
  expect(timeline.accept(empty).delay).toBe(30_000);
  expect(timeline.accept({ ...first, nextPosition: null }).delay).toBe(2500);
  expect(timeline.accept({ ...empty, stopped: true }).delay).toBeUndefined();
});

it("rewinds a stale command once before completing a paged session", () => {
  const timeline = createT3Timeline();
  expect(timeline.afterPosition).toBe(-1);
  expect(timeline.accept(first).delay).toBe(0);
  expect(timeline.afterPosition).toBe(3);
  const end: T3SessionPage = { ...first, status: "completed", entries: [], nextPosition: null };
  expect(timeline.accept(end)).toMatchObject({ delay: 0, reconciling: true });
  expect(timeline.afterPosition).toBe(2);
  const result = timeline.accept({
    ...end,
    entries: [{ ...first.entries[0]!, text: "success", active: false }],
  });
  expect(result.page.entries.map((e) => e.text)).toEqual(["success"]);
  expect(result.delay).toBeUndefined();
  expect(result.reconciling).toBe(false);
});

it("polls blocked sessions, stops at the terminal page even if a command is stale", () => {
  const timeline = createT3Timeline();
  timeline.accept(first);
  expect(
    timeline.accept({ ...first, status: "blocked", nextPosition: null }).delay,
  ).toBeGreaterThan(0);
  expect(timeline.afterPosition).toBe(2);
  timeline.accept(first);
  const end: T3SessionPage = { ...first, status: "failed", nextPosition: null };
  expect(timeline.accept(end).delay).toBe(0);
  expect(timeline.accept(end).delay).toBeUndefined();
});

it("invalidates continuations when an undated item changes", () => {
  const entry = first.entries[0]!;
  const truncated = { ...entry, more: { id: "cmd", offset: 5 } };
  expect(t3EntrySource(truncated)).not.toBe(t3EntrySource(entry));
  expect(t3EntrySource(truncated)).not.toBe(t3EntrySource({ ...truncated, text: "edited" }));
  expect(t3EntrySource(truncated)).not.toBe(
    t3EntrySource({ ...truncated, more: { id: "cmd", offset: 8 } }),
  );
});
