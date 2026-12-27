import { describe, expect, it } from "vitest";
import {
  beginReminderCheck,
  finishReminderCheck,
  privateReminderText,
  reminderFacts,
} from "./state.js";

const now = Date.parse("2026-06-20T11:00:00Z");
const hour = 3_600_000;
const auth = "revision";
describe("private reminder checks", () => {
  it("charges quiet and failed attempts against one rolling window even on a switch", () => {
    let state = beginReminderCheck({}, now, auth, "one")!;
    for (let i = 0; i < 4; i++) {
      const at = now + i * hour;
      if (i) state = beginReminderCheck(state, at, auth, String(i))!;
      state = finishReminderCheck(state, i % 2 === 0 ? "quiet" : "failed");
    }
    expect(state.checks).toHaveLength(4);
    expect(beginReminderCheck(state, now + 23 * hour, "other", "five")).toBeNull();
    expect(beginReminderCheck(state, now + 24 * hour, "other", "five")?.checks).toHaveLength(4);
    expect(state.checks.filter((c) => c.result === "sent")).toHaveLength(0);
  });
  it("recovers an abandoned reservation without charging for a second check", () => {
    const first = beginReminderCheck({}, now, auth, "one")!;
    expect(beginReminderCheck(first, now + hour, auth, "retry")?.checks).toEqual(first.checks);
    expect(beginReminderCheck(first, now + hour, "new", "next")?.checks).toHaveLength(2);
  });
  it("reports a postponement discovered after the original start exactly once", () => {
    const before = now - hour;
    const after = now + 2 * hour;
    const input = { calendar: [{ key: "meeting", start: after }], mail: [], commitments: [] };
    const next = reminderFacts({ calendar: { meeting: before, expired: before } }, now, input);
    expect(next.facts).toEqual([{ kind: "calendar", before, after }]);
    expect(next.state.calendar).toEqual({ meeting: after });
    expect(reminderFacts(next.state, now + hour, input).facts).toEqual([]);
  });
  it("keeps unexpired baselines for other calendars when one account fails", () => {
    const previous = { calendar: { one: now + hour, two: now + 2 * hour, expired: now - hour } };
    const first = reminderFacts(previous, now, {
      calendar: [{ key: "one", start: now + hour }],
      mail: [],
      commitments: [],
    });
    expect(first.state.calendar).toEqual({ one: now + hour, two: now + 2 * hour });
    const next = reminderFacts(first.state, now, {
      calendar: [{ key: "two", start: now + 4 * hour }],
      mail: [],
      commitments: [],
    });
    expect(next.facts).toEqual([
      { kind: "calendar", before: now + 2 * hour, after: now + 4 * hour },
    ]);
  });
  it("renders a single pending item inline and groups a batch under one heading", () => {
    const item = { kind: "commitment", title: "Cover" } as const;
    expect(privateReminderText([item], "en", "UTC")).toBe("Pending for a day · Cover");
    const facts = [item, { ...item, title: "Proof\n*copy*" }];
    expect(privateReminderText(facts, "en", "UTC")).toBe(
      "**Pending for a day · 2**\n\n- Cover\n- Proof \\*copy\\*",
    );
    expect(privateReminderText(facts, "zh-CN", "UTC")).toContain("**一天没进展的待办 · 2**");
  });
  it("only reports new facts, without forwarding external text or repeating a calendar snapshot", () => {
    const agenda = [{ key: "event", start: now + hour }];
    const first = reminderFacts({}, now, { calendar: agenda, mail: [], commitments: [] });
    expect(first.facts).toEqual([]);
    const input = {
      calendar: [{ key: "event", start: now + 2 * hour }],
      mail: ["urgent", "urgent"],
      commitments: [{ key: "due", title: "Sample draft" }],
    };
    const next = reminderFacts(first.state, now, input);
    expect(next.facts).toHaveLength(3);
    const message = privateReminderText(next.facts, "zh-CN", "UTC");
    expect(message).toContain("Sample draft");
    expect(message).toContain("紧急");
    expect(message).toContain("13:00");
    expect(reminderFacts(next.state, now + 1, input).facts).toEqual([]);
    expect(
      reminderFacts(next.state, now + 2, { ...input, calendar: undefined }).state.calendar,
    ).toEqual(next.state.calendar);
  });
});
