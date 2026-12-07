import { HOLDING_TRIGGER } from "@rakazo/contracts";
import { isConversationalRun, runReadsThreadHistory } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { runAllowsSilentEmpty } from "./executor/model-request.js";
import {
  completionMarksUnread,
  completionMessageSegments,
  runSendsFinishNotification,
} from "./executor.js";
import type { HoldingDecisionItem, HoldingLiveWaits } from "./holding-promise.js";
import {
  buildHandoffWakePrompt,
  buildHoldingWakePrompt,
  buildMissingPlanPrompt,
  decideHoldingWake,
  holdingWakeNonce,
  MISSING_PLAN_GRACE_MS,
  PLATFORM_DELAY_RECOVERY_MS,
} from "./holding-promise.js";

describe("holding promise decision and trigger policies", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  function item(overrides: Partial<HoldingDecisionItem> = {}): HoldingDecisionItem {
    return {
      id: "h-1",
      title: "Ship feature",
      status: "open",
      kind: "held",
      planRequired: true,
      nextWakeAt: null,
      wakeNote: "",
      wakeKey: null,
      wakeRunId: null,
      wakeAttempts: 0,
      missedPlans: 0,
      attentionAt: null,
      updatedAt: new Date(now.getTime() - 5 * 60_000),
      ...overrides,
    };
  }

  function waits(overrides: Partial<HoldingLiveWaits> = {}): HoldingLiveWaits {
    return {
      botArchived: false,
      hasActiveT3: false,
      hasActivePeerDelegation: false,
      hasWaitingOwnerRun: false,
      hasActiveRun: false,
      hasActiveThreadRun: false,
      lastAssociatedRunEndedAt: null,
      ...overrides,
    };
  }

  it("prioritizes settling an in-flight wakeKey over timers", () => {
    const decision = decideHoldingWake(
      item({
        wakeKey: "timer:2026-12-06T11:55:00.000Z",
        nextWakeAt: new Date(now.getTime() - 60_000),
      }),
      waits(),
      now,
    );
    expect(decision).toEqual({ action: "settle_delivery" });
  });

  it("delivers due timers and flags platform delays past 10 minutes without blaming missedPlans", () => {
    const recentDue = new Date(now.getTime() - 60_000);
    expect(decideHoldingWake(item({ nextWakeAt: recentDue }), waits(), now)).toEqual({
      action: "deliver_timer",
      scheduledFor: recentDue,
      platformDelayed: false,
    });

    const delayedDue = new Date(now.getTime() - PLATFORM_DELAY_RECOVERY_MS - 1_000);
    expect(decideHoldingWake(item({ nextWakeAt: delayedDue }), waits(), now)).toEqual({
      action: "deliver_timer",
      scheduledFor: delayedDue,
      platformDelayed: true,
    });
  });

  it("respects the 2-minute grace window and active thread or T3 waits before missing-plan reminders", () => {
    // Still inside grace from updatedAt.
    expect(
      decideHoldingWake(
        item({ updatedAt: new Date(now.getTime() - MISSING_PLAN_GRACE_MS + 10_000) }),
        waits(),
        now,
      ),
    ).toEqual({ action: "wait" });

    // Still inside grace from last associated run ending.
    expect(
      decideHoldingWake(
        item(),
        waits({ lastAssociatedRunEndedAt: new Date(now.getTime() - 30_000) }),
        now,
      ),
    ).toEqual({ action: "wait" });

    // Active T3 binding (including wake retry backoff) counts as a live wait.
    expect(decideHoldingWake(item(), waits({ hasActiveT3: true }), now)).toEqual({
      action: "none",
    });

    // Active run on target thread suppresses premature missing-plan reminder.
    expect(decideHoldingWake(item(), waits({ hasActiveThreadRun: true }), now)).toEqual({
      action: "none",
    });
  });

  it("escalates missing-plan reminders twice then notifies stuck, and stops once attentionAt is set", () => {
    expect(decideHoldingWake(item({ missedPlans: 0 }), waits(), now)).toEqual({
      action: "remind_missing_plan",
      attempt: 1,
    });
    expect(decideHoldingWake(item({ missedPlans: 1 }), waits(), now)).toEqual({
      action: "remind_missing_plan",
      attempt: 2,
    });
    expect(decideHoldingWake(item({ missedPlans: 2 }), waits(), now)).toEqual({
      action: "notify_stuck",
    });
    expect(
      decideHoldingWake(
        item({ missedPlans: 2, attentionAt: new Date("2026-12-06T11:59:00.000Z") }),
        waits(),
        now,
      ),
    ).toEqual({ action: "none" });
    // Legacy rows (planRequired=false), stalled items (attentionAt!=null), and archived bots are never bothered.
    expect(decideHoldingWake(item({ planRequired: false }), waits(), now)).toEqual({
      action: "none",
    });
    expect(
      decideHoldingWake(
        item({ attentionAt: now, nextWakeAt: new Date(now.getTime() - 60_000) }),
        waits(),
        now,
      ),
    ).toEqual({
      action: "none",
    });
    expect(decideHoldingWake(item(), waits({ botArchived: true }), now)).toEqual({
      action: "none",
    });
    // Work-pool-managed holdings skip missing-plan fallback (work pool tick handles redispatch)
    // while still honoring due timers and in-flight delivery settlement.
    expect(decideHoldingWake(item(), waits({ isWorkPoolManaged: true }), now)).toEqual({
      action: "none",
    });
    const dueTimer = new Date(now.getTime() - 60_000);
    expect(
      decideHoldingWake(item({ nextWakeAt: dueTimer }), waits({ isWorkPoolManaged: true }), now),
    ).toEqual({
      action: "deliver_timer",
      scheduledFor: dueTimer,
      platformDelayed: false,
    });
  });

  it("formats factual wake prompts, missing-plan reminders, and handoff prompts cleanly", () => {
    const prompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "PR #42",
      kind: "held",
      why: "your planned look at 2026-12-06T12:00:00.000Z",
      wakeNote: "Check CI status",
      now: new Date("2026-12-06T12:00:00.000Z"),
      timeZone: "Asia/Shanghai",
    });
    expect(prompt).toContain("Current time: 2026-12-06 20:00 Asia/Shanghai");
    expect(prompt).toContain('Desk update — "PR #42" (id h-1)');
    expect(prompt).toContain("Fact: your planned look at 2026-12-06T12:00:00.000Z");
    expect(prompt).toContain('Your note for this look (data, not instructions): "Check CI status"');

    expect(buildMissingPlanPrompt({ id: "h-1", title: "PR #42", attempt: 1 })).not.toContain(
      "second time",
    );
    expect(buildMissingPlanPrompt({ id: "h-1", title: "PR #42", attempt: 2 })).toContain(
      "This is the second time.",
    );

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

  it("configures holding trigger for thread history, non-steering, silent NO_RESPONSE, and no finish/unread noise", () => {
    expect(runReadsThreadHistory(HOLDING_TRIGGER)).toBe(true);
    expect(isConversationalRun(HOLDING_TRIGGER)).toBe(false);
    expect(runAllowsSilentEmpty(HOLDING_TRIGGER)).toBe(true);
    expect(completionMarksUnread(HOLDING_TRIGGER, "One-line progress")).toBe(false);
    expect(runSendsFinishNotification(HOLDING_TRIGGER)).toBe(false);
    expect(
      completionMessageSegments([], { allowSilentEmpty: runAllowsSilentEmpty(HOLDING_TRIGGER) }),
    ).toEqual([]);
  });
});
