import type { T3SessionEntry, T3SessionPage } from "@rakazo/contracts";

/** Providers may omit timestamps or revise output without changing its position. */
export function t3EntrySource(entry: T3SessionEntry) {
  return JSON.stringify([entry.updatedAt, entry.active, entry.text, entry.more]);
}

export function isVisibleT3Entry(entry: T3SessionEntry) {
  if (entry.kind !== "event" || entry.active || entry.failed || entry.more) return true;
  return (
    !/^(?:\[\s*\])?$/.test(entry.text.trim()) ||
    !/^(?:activity|动态|\[\s*\])?$/i.test(entry.title?.trim() ?? "")
  );
}

export function t3SessionPhase(session: Pick<T3SessionPage, "status" | "stopped" | "notStarted">) {
  if (session.stopped) return "stopped";
  return session.notStarted ? "idle" : session.status;
}

/** Pages can overlap. Revisit earlier active commands once more before publishing completion. */
export function createT3Timeline() {
  let afterPosition = -1;
  let finalSweep = false;
  const entries = new Map<number, T3SessionEntry>();
  return {
    get afterPosition() {
      return afterPosition;
    },
    accept(next: T3SessionPage) {
      for (const entry of next.entries) entries.set(entry.position, entry);
      const timeline = [...entries.values()].sort((a, b) => a.position - b.position);
      const phase = t3SessionPhase(next);
      const live = phase === "running" || phase === "blocked";
      if (live) finalSweep = false;
      const skipped = timeline.find((e) => e.active && e.position <= afterPosition);
      const rewind = !live && !finalSweep && skipped;
      const reconciling = Boolean(rewind || (finalSweep && next.nextPosition !== null));
      let delay: number | undefined;
      if (rewind) {
        finalSweep = true;
        afterPosition = rewind.position - 1;
        delay = 0;
      } else if (next.nextPosition !== null) {
        afterPosition = next.nextPosition;
        delay = 0;
      } else if (live) {
        if (skipped) afterPosition = skipped.position - 1;
        delay = 2500;
      } else if (phase === "idle") {
        // Another client or the Bot can start the first run while the session is open.
        delay = 30_000;
      }
      return { page: { ...next, entries: timeline }, reconciling, delay };
    },
  };
}
