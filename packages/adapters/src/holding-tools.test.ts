import { DisabledBuiltinToolsSchema, disabledBuiltinToolSet } from "@rakazo/contracts";
import {
  toolRequiresApproval,
  toolResultTaintsRun,
  unattendedTriggerToolRequiresApproval,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  formatHoldingCommitment,
  MAX_WAKE_MINUTES,
  normalizeHoldingWatchTarget,
  parseHoldingNext,
  standingInitialNextWakeAt,
  updateHoldingFromTool,
} from "./holding-tools.js";

describe("holding tools parsing and policy", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  it("rejects providing both at and afterMinutes", () => {
    const result = parseHoldingNext({ at: "2026-12-06T12:30:00.000Z", afterMinutes: 15 }, now);
    expect("error" in result && result.error).toContain("not both");
  });

  it("enforces the 1-minute minimum floor for afterMinutes and at", () => {
    expect("error" in parseHoldingNext({ afterMinutes: 0 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ afterMinutes: 0.5 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ at: "2026-12-06T12:00:30.000Z" }, now)).toBe(true);

    const validRel = parseHoldingNext({ afterMinutes: 15, note: "check CI" }, now);
    expect("parsed" in validRel).toBe(true);
    if ("parsed" in validRel) {
      expect(validRel.parsed.nextWakeAt?.toISOString()).toBe("2026-12-06T12:15:00.000Z");
      expect(validRel.parsed.cadenceMinutes).toBe(15);
      expect(validRel.parsed.note).toBe("check CI");
    }

    const validAbs = parseHoldingNext({ at: "2026-12-06T13:00:00.000Z" }, now);
    expect("parsed" in validAbs).toBe(true);
    if ("parsed" in validAbs) {
      expect(validAbs.parsed.nextWakeAt?.toISOString()).toBe("2026-12-06T13:00:00.000Z");
      expect(validAbs.parsed.cadenceMinutes).toBe(60);
    }
  });

  it("normalizes watch targets and supports combined timer + waitFor", () => {
    expect(
      normalizeHoldingWatchTarget("github_pr", "https://github.com/acme/demo/pull/42"),
    ).toEqual({ target: "github.com/acme/demo#42" });
    expect(normalizeHoldingWatchTarget("github_pr", "acme/demo#42")).toEqual({
      target: "github.com/acme/demo#42",
    });
    expect("error" in normalizeHoldingWatchTarget("github_pr", "not-a-pr")).toBe(true);
    expect(normalizeHoldingWatchTarget("ticket", "tkt-1")).toEqual({ target: "ticket:tkt-1" });
    expect(normalizeHoldingWatchTarget("teammate_reply", "run-9")).toEqual({
      target: "peer:run-9",
    });

    const parsed = parseHoldingNext(
      {
        afterMinutes: 30,
        waitFor: [
          { kind: "github_pr", target: "acme/demo#42", events: ["checks_completed"] },
          { kind: "ticket", target: "tkt-1", deliver: "next_look" },
        ],
      },
      now,
    );
    expect("parsed" in parsed).toBe(true);
    if ("parsed" in parsed) {
      expect(parsed.parsed.hasTimer).toBe(true);
      expect(parsed.parsed.waitFor).toEqual([
        {
          kind: "github_pr",
          target: "github.com/acme/demo#42",
          events: ["checks_completed"],
          deliver: "now",
        },
        {
          kind: "ticket",
          target: "ticket:tkt-1",
          events: ["changed", "comment"],
          deliver: "next_look",
        },
      ]);
    }
  });

  it("formats a human-readable commitment echo", () => {
    const text = formatHoldingCommitment(
      {
        status: "open",
        nextWakeAt: new Date("2026-12-06T12:20:00.000Z"),
        watches: [
          {
            kind: "github_pr",
            target: "github.com/acme/demo#42",
            events: ["checks_completed"],
            deliver: "now",
            active: true,
          },
        ],
      },
      now,
    );
    expect(text).toContain("2026-12-06T12:20:00.000Z (in 20m)");
    expect(text).toContain("github.com/acme/demo#42 (checks_completed)");
  });

  it("spreads standing initial nextWakeAt deterministically across 24-30 hours", () => {
    const a = standingInitialNextWakeAt("bot-a", now);
    const b = standingInitialNextWakeAt("bot-b", now);
    const min = now.getTime() + 24 * 60 * 60_000;
    const max = now.getTime() + 30 * 60 * 60_000;
    expect(a.getTime()).toBeGreaterThanOrEqual(min);
    expect(a.getTime()).toBeLessThanOrEqual(max);
    expect(b.getTime()).toBeGreaterThanOrEqual(min);
    expect(b.getTime()).toBeLessThanOrEqual(max);
    expect(a.getTime()).not.toBe(b.getTime());
  });

  it("enforces approval and webhook unattended boundaries for holding tools", () => {
    for (const tool of ["holding_list", "holding_add", "holding_update", "holding_close"]) {
      expect(toolRequiresApproval(tool, false)).toBe(false);
      expect(toolResultTaintsRun(tool)).toBe(false);
    }
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_list", false)).toBe(false);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_add", false)).toBe(true);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_update", false)).toBe(true);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_close", false)).toBe(true);
  });

  it("maps legacy disabled scratchpad tool names without disabling holding_close for scratchpad_remove", () => {
    expect(
      DisabledBuiltinToolsSchema.parse([
        "scratchpad_add",
        "scratchpad_complete",
        "scratchpad_remove",
      ]),
    ).toEqual(["scratchpad_add", "scratchpad_complete", "scratchpad_remove"]);
    const disabled = disabledBuiltinToolSet([
      "scratchpad_add",
      "scratchpad_complete",
      "scratchpad_remove",
    ]);
    expect(disabled.has("holding_add")).toBe(true);
    expect(disabled.has("holding_close")).toBe(true);
    expect(disabled.has("holding_update")).toBe(false);

    const removeOnly = disabledBuiltinToolSet(["scratchpad_remove"]);
    expect(removeOnly.has("holding_close")).toBe(false);
  });

  it("rejects afterMinutes and at beyond the 90-day horizon", () => {
    expect("error" in parseHoldingNext({ afterMinutes: 1e13 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ afterMinutes: MAX_WAKE_MINUTES + 1 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ at: "2027-06-01T00:00:00.000Z" }, now)).toBe(true);
    expect("parsed" in parseHoldingNext({ afterMinutes: MAX_WAKE_MINUTES }, now)).toBe(true);
  });

  it("refuses scheduling next on a parked item unless status is explicitly reopened", async () => {
    const fakePrisma = {
      scratchpadItem: {
        findFirst: async () => ({
          id: "h-parked",
          kind: "held",
          status: "parked",
          notes: "",
        }),
      },
    } as unknown as Parameters<typeof updateHoldingFromTool>[0]["prisma"];
    const result = await updateHoldingFromTool(
      { prisma: fakePrisma, now: () => now },
      {
        spaceId: "s-1",
        botId: "b-1",
        userId: "u-1",
        id: "h-parked",
        next: { afterMinutes: 30 },
      },
    );
    expect(result).toEqual({
      error: 'Item is parked; pass status: "open" to schedule a next wake.',
    });
  });
});
