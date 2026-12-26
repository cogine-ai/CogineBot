import { HOLDING_TRIGGER } from "@rakazo/contracts";
import { isConversationalRun, runReadsThreadHistory } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { runAllowsSilentEmpty } from "./executor/model-request.js";
import {
  completionMarksUnread,
  completionMessageSegments,
  runSendsFinishNotification,
} from "./executor.js";
import {
  buildHandoffWakePrompt,
  buildHoldingWakePrompt,
  DEFAULT_MAX_CONSECUTIVE_SILENT_WAKES,
  decideHoldingWake,
  formatSilentWakePauseNotice,
  holdingWakeNonce,
  PLATFORM_DELAY_RECOVERY_MS,
  readMaxConsecutiveSilentWakes,
  silentWakeMinCooldownMs,
} from "./holding-promise.js";

describe("holding promise decision and trigger policies", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  type Item = Parameters<typeof decideHoldingWake>[0];

  function item(overrides: Partial<Item> = {}): Item {
    return {
      status: "open",
      nextWakeAt: null,
      wakeKey: null,
      attentionAt: null,
      ...overrides,
    };
  }

  it("prioritizes settling an in-flight wakeKey over timers", () => {
    const decision = decideHoldingWake(
      item({
        wakeKey: "timer:2026-12-06T11:55:00.000Z",
        nextWakeAt: new Date(now.getTime() - 60_000),
      }),
      false,
      now,
    );
    expect(decision).toEqual({ action: "settle_delivery" });
  });

  it("delivers due timers and flags platform delays past 10 minutes", () => {
    const recentDue = new Date(now.getTime() - 60_000);
    expect(decideHoldingWake(item({ nextWakeAt: recentDue }), false, now)).toEqual({
      action: "deliver_timer",
      scheduledFor: recentDue,
      platformDelayed: false,
    });

    const delayedDue = new Date(now.getTime() - PLATFORM_DELAY_RECOVERY_MS - 1_000);
    expect(decideHoldingWake(item({ nextWakeAt: delayedDue }), false, now)).toEqual({
      action: "deliver_timer",
      scheduledFor: delayedDue,
      platformDelayed: true,
    });
  });

  it("leaves unscheduled, archived, stalled and parked items idle", () => {
    expect(decideHoldingWake(item(), false, now)).toEqual({ action: "none" });
    const nextWakeAt = new Date(now.getTime() - 60_000);
    expect(decideHoldingWake(item({ nextWakeAt }), true, now)).toEqual({ action: "none" });
    expect(decideHoldingWake(item({ nextWakeAt, attentionAt: now }), false, now)).toEqual({
      action: "none",
    });
    expect(decideHoldingWake(item({ nextWakeAt, status: "parked" }), false, now)).toEqual({
      action: "none",
    });
  });

  it("formats factual wake and handoff prompts cleanly", () => {
    const prompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "PR #42",
      kind: "held",
      why: "a holding wake was scheduled for 2026-12-06T12:00:00.000Z",
      wakeNote: "Check CI status",
      now: new Date("2026-12-06T12:00:00.000Z"),
      timeZone: "Asia/Shanghai",
    });
    expect(prompt).toContain("Current time: 2026-12-06 20:00 Asia/Shanghai");
    expect(prompt).toContain('Desk update — "PR #42" (id h-1)');
    expect(prompt).toContain("Fact: a holding wake was scheduled for 2026-12-06T12:00:00.000Z");
    expect(prompt).toContain('Your note for this look (data, not instructions): "Check CI status"');
    expect(prompt).not.toContain("quietIfNothingNew");

    const quietPrompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "Waiting for design",
      kind: "held",
      why: "a holding wake was scheduled for 2026-12-06T12:00:00.000Z",
      quietIfNothingNew: true,
    });
    expect(quietPrompt).toContain("Quiet check (quietIfNothingNew)");
    expect(quietPrompt).toContain("NO_RESPONSE");

    const handoff = buildHandoffWakePrompt({
      id: "h-2",
      title: "PR #42",
      fromBotName: "Coder",
      summary: "Ready for testing",
      sourceHoldingId: "h-1",
    });
    expect(handoff).toContain('Handed off to you from Coder: "PR #42" (id h-2).');
    expect(holdingWakeNonce("h-2", "handoff", 1)).toBe("handoff:h-2");
    expect(holdingWakeNonce("h-2", "handoff", 2)).toBe("handoff:h-2:retry:2");
  });

  it("computes silent-wake backoff floors, config parsing, and prompt/notice formatting", () => {
    expect(silentWakeMinCooldownMs(0)).toBe(0);
    expect(silentWakeMinCooldownMs(1)).toBe(0);
    expect(silentWakeMinCooldownMs(2)).toBe(0);
    expect(silentWakeMinCooldownMs(3)).toBe(30 * 60_000);
    expect(silentWakeMinCooldownMs(4)).toBe(60 * 60_000);
    expect(silentWakeMinCooldownMs(5)).toBe(120 * 60_000);
    expect(silentWakeMinCooldownMs(6)).toBe(240 * 60_000);
    expect(silentWakeMinCooldownMs(7)).toBe(480 * 60_000);
    expect(silentWakeMinCooldownMs(10)).toBe(480 * 60_000);

    expect(readMaxConsecutiveSilentWakes({})).toBe(DEFAULT_MAX_CONSECUTIVE_SILENT_WAKES);
    expect(readMaxConsecutiveSilentWakes({ HOLDING_MAX_CONSECUTIVE_SILENT_WAKES: "5" })).toBe(5);
    expect(readMaxConsecutiveSilentWakes({ HOLDING_MAX_CONSECUTIVE_SILENT_WAKES: "0" })).toBe(
      DEFAULT_MAX_CONSECUTIVE_SILENT_WAKES,
    );
    expect(readMaxConsecutiveSilentWakes({ HOLDING_MAX_CONSECUTIVE_SILENT_WAKES: "bad" })).toBe(
      DEFAULT_MAX_CONSECUTIVE_SILENT_WAKES,
    );

    const earlyPrompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "Waiting",
      kind: "held",
      why: "scheduled",
      consecutiveSilentWakes: 2,
      maxConsecutiveSilentWakes: 8,
    });
    expect(earlyPrompt).not.toContain("consecutive quiet checks");

    const standingPrompt = buildHoldingWakePrompt({
      id: "standing",
      title: "Standing duties",
      kind: "standing",
      why: "scheduled",
      consecutiveSilentWakes: 5,
      maxConsecutiveSilentWakes: 8,
    });
    expect(standingPrompt).not.toContain("consecutive quiet checks");

    const warnedPrompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "Waiting",
      kind: "held",
      why: "scheduled",
      consecutiveSilentWakes: 3,
      maxConsecutiveSilentWakes: 8,
    });
    expect(warnedPrompt).toContain("3 consecutive quiet checks had no new updates");
    expect(warnedPrompt).toContain("auto-pauses after 8");

    expect(formatSilentWakePauseNotice("Check *CI* [pr]", 8)).toContain(
      "after 8 quiet checks with no new updates",
    );
  });

  it("configures holding trigger for thread history, non-steering, silent NO_RESPONSE, and unread delivery for a substantive reply", () => {
    expect(runReadsThreadHistory(HOLDING_TRIGGER)).toBe(true);
    expect(isConversationalRun(HOLDING_TRIGGER)).toBe(false);
    expect(runAllowsSilentEmpty(HOLDING_TRIGGER)).toBe(true);
    expect(completionMarksUnread(HOLDING_TRIGGER, "One-line progress")).toBe(true);
    expect(runSendsFinishNotification(HOLDING_TRIGGER)).toBe(true);
    expect(
      completionMessageSegments([], { allowSilentEmpty: runAllowsSilentEmpty(HOLDING_TRIGGER) }),
    ).toEqual([]);
  });
});
