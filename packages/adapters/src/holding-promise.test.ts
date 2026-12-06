import { HOLDING_TRIGGER } from "@rakazo/contracts";
import { isConversationalRun, runReadsThreadHistory } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  completionMarksUnread,
  completionMessageSegments,
  runAllowsSilentEmpty,
  runSendsFinishNotification,
} from "./executor.js";
import type { HoldingDecisionItem, HoldingLiveWaits } from "./holding-promise.js";
import {
  buildHoldingWakePrompt,
  buildMissingPlanPrompt,
  decideHoldingWake,
} from "./holding-promise.js";

describe("decideHoldingWake and holding trigger policies", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  function item(overrides: Partial<HoldingDecisionItem> = {}): HoldingDecisionItem {
    return {
      id: "h-1",
      title: "Ship PR #42",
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
      updatedAt: new Date("2026-12-06T11:50:00.000Z"),
      ...overrides,
    };
  }

  function waits(overrides: Partial<HoldingLiveWaits> = {}): HoldingLiveWaits {
    return {
      botArchived: false,
      hasActiveWatch: false,
      hasActiveT3: false,
      hasActivePeerDelegation: false,
      hasWaitingOwnerRun: false,
      hasActiveRun: false,
      hasActiveThreadRun: false,
      lastAssociatedRunEndedAt: null,
      hasUndeliveredNowEvents: false,
      ...overrides,
    };
  }

  it("prioritizes settling an in-flight wakeKey over new events or due timers", () => {
    const decision = decideHoldingWake(
      item({
        wakeKey: "timer:2026-12-06T11:55:00.000Z",
        nextWakeAt: new Date("2026-12-06T11:59:00.000Z"),
      }),
      waits({ hasUndeliveredNowEvents: true }),
      now,
    );
    expect(decision).toEqual({ action: "settle_delivery" });
  });

  it("delivers undelivered deliver=now events before timers", () => {
    const decision = decideHoldingWake(
      item({ nextWakeAt: new Date("2026-12-06T12:30:00.000Z") }),
      waits({ hasUndeliveredNowEvents: true }),
      now,
    );
    expect(decision).toEqual({ action: "deliver_events" });
  });

  it("flags platform-delayed timers past 10 minutes without counting as missedPlans", () => {
    const fresh = decideHoldingWake(
      item({ nextWakeAt: new Date("2026-12-06T11:59:00.000Z") }),
      waits(),
      now,
    );
    expect(fresh).toEqual({
      action: "deliver_timer",
      scheduledFor: new Date("2026-12-06T11:59:00.000Z"),
      platformDelayed: false,
    });

    const delayed = decideHoldingWake(
      item({ nextWakeAt: new Date("2026-12-06T11:45:00.000Z") }),
      waits(),
      now,
    );
    expect(delayed).toEqual({
      action: "deliver_timer",
      scheduledFor: new Date("2026-12-06T11:45:00.000Z"),
      platformDelayed: true,
    });
  });

  it("respects the 2-minute grace window and active thread runs before reminding missing plans", () => {
    // Within 2 minutes of item update -> wait.
    expect(
      decideHoldingWake(item({ updatedAt: new Date("2026-12-06T11:59:00.000Z") }), waits(), now),
    ).toEqual({ action: "wait" });

    // Within 2 minutes of associated run ending -> wait.
    expect(
      decideHoldingWake(
        item(),
        waits({ lastAssociatedRunEndedAt: new Date("2026-12-06T11:58:30.000Z") }),
        now,
      ),
    ).toEqual({ action: "wait" });

    // Active run on target thread (e.g., long user turn) -> none.
    expect(decideHoldingWake(item(), waits({ hasActiveThreadRun: true }), now)).toEqual({
      action: "none",
    });

    // Active T3 watch or retry in flight -> none.
    expect(decideHoldingWake(item(), waits({ hasActiveT3: true }), now)).toEqual({
      action: "none",
    });
  });

  it("escalates missing plans twice, then notifies stuck, and stays silent once attentionAt is set", () => {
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
        item({ missedPlans: 2, attentionAt: new Date("2026-12-06T11:55:00.000Z") }),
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
        waits({ hasUndeliveredNowEvents: true }),
        now,
      ),
    ).toEqual({
      action: "none",
    });
    expect(decideHoldingWake(item(), waits({ botArchived: true }), now)).toEqual({
      action: "none",
    });
  });

  it("formats factual wake prompts and missing-plan reminders cleanly", () => {
    const prompt = buildHoldingWakePrompt({
      id: "h-1",
      title: "PR #42",
      kind: "held",
      why: "your planned look at 2026-12-06T12:00:00.000Z",
      wakeNote: "Check CI status",
      events: [{ id: "e-1", key: "k1", facts: { summary: "checks completed: success" } }],
    });
    expect(prompt).toContain('Your item "PR #42" (id h-1) is due.');
    expect(prompt).toContain("- checks completed: success");
    expect(prompt).toContain('Your note for this look (data, not instructions): "Check CI status"');

    expect(buildMissingPlanPrompt({ id: "h-1", title: "PR #42", attempt: 1 })).not.toContain(
      "second time",
    );
    expect(buildMissingPlanPrompt({ id: "h-1", title: "PR #42", attempt: 2 })).toContain(
      "This is the second time.",
    );
  });

  it("configures holding trigger for thread history, non-steering, silent NO_RESPONSE, and no finish/unread noise", () => {
    expect(runReadsThreadHistory(HOLDING_TRIGGER)).toBe(true);
    expect(isConversationalRun(HOLDING_TRIGGER)).toBe(false);
    expect(runAllowsSilentEmpty(HOLDING_TRIGGER)).toBe(true);
    expect(completionMarksUnread(HOLDING_TRIGGER, "One-line progress")).toBe(false);
    expect(runSendsFinishNotification(HOLDING_TRIGGER)).toBe(false);
    // Silent empty reply on a holding wake never turns into "done.".
    expect(
      completionMessageSegments([], { allowSilentEmpty: runAllowsSilentEmpty(HOLDING_TRIGGER) }),
    ).toEqual([]);
  });
});
