import {
  toolRequiresApproval,
  toolResultTaintsRun,
  unattendedTriggerToolRequiresApproval,
} from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { runSendsFinishNotification, selectBuiltinToolsForRun } from "./executor.js";
import {
  mapNotifyOwnerKind,
  NOTIFY_OWNER_DEDUPE_MS,
  NotifyOwnerDeduper,
  notifyOwnerFromTool,
} from "./notify-owner.js";

describe("notify_owner", () => {
  it("maps decide to help and preserves ready, stuck, and proposal kinds", () => {
    expect(mapNotifyOwnerKind("decide")).toBe("help");
    expect(mapNotifyOwnerKind("ready")).toBe("ready");
    expect(mapNotifyOwnerKind("stuck")).toBe("stuck");
    expect(mapNotifyOwnerKind("proposal")).toBe("proposal");
  });

  it("deduplicates same bot, kind, and holding within 10 minutes", async () => {
    let clock = 1_000_000;
    const deduper = new NotifyOwnerDeduper();
    const sendNotification = vi.fn(async () => undefined);
    const publishChatLine = vi.fn(async () => undefined);
    const deps = { deduper, now: () => clock, sendNotification, publishChatLine };

    const first = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "PR #42 is ready for review.",
      holdingId: "h-1",
    });
    expect(first).toEqual({ ok: true, notified: true, kind: "ready" });
    expect(sendNotification).toHaveBeenCalledWith("ready", "PR #42 is ready for review.");
    expect(publishChatLine).toHaveBeenCalledWith("ready", "PR #42 is ready for review.");

    // Duplicate within 10 minutes is suppressed.
    clock += 60_000;
    const second = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "PR #42 is ready for review.",
      holdingId: "h-1",
    });
    expect(second).toEqual({ ok: true, notified: false, deduplicated: true, kind: "ready" });
    expect(sendNotification).toHaveBeenCalledTimes(1);

    // Different kind on same holding still sends.
    const differentKind = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "stuck",
      text: "Blocked on missing token.",
      holdingId: "h-1",
    });
    expect(differentKind).toEqual({ ok: true, notified: true, kind: "stuck" });
    expect(sendNotification).toHaveBeenCalledTimes(2);

    // Past 10-minute window sends again.
    clock += NOTIFY_OWNER_DEDUPE_MS;
    const afterWindow = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "PR #42 is still ready.",
      holdingId: "h-1",
    });
    expect(afterWindow).toEqual({ ok: true, notified: true, kind: "ready" });
    expect(sendNotification).toHaveBeenCalledTimes(3);
  });

  it("rejects invalid kind and overly long text", async () => {
    const deps = {
      sendNotification: vi.fn(async () => undefined),
      publishChatLine: vi.fn(async () => undefined),
    };
    expect(
      "error" in
        (await notifyOwnerFromTool(deps, {
          spaceId: "s-1",
          botId: "b-1",
          kind: "invalid",
          text: "hi",
        })),
    ).toBe(true);
    expect(
      "error" in
        (await notifyOwnerFromTool(deps, {
          spaceId: "s-1",
          botId: "b-1",
          kind: "proposal",
          text: "x".repeat(301),
        })),
    ).toBe(true);
  });

  it("blocks notify_owner on unattended webhooks and external messaging channels, and suppresses finish notifications for holding runs", () => {
    expect(toolRequiresApproval("notify_owner", false)).toBe(false);
    expect(toolResultTaintsRun("notify_owner")).toBe(false);
    expect(unattendedTriggerToolRequiresApproval("webhook", "notify_owner", false)).toBe(true);

    const messagingTools = selectBuiltinToolsForRun({
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "messaging",
      semanticMemoryEnabled: false,
      messagingChannelRun: true,
    }).map((tool) => tool.name);
    expect(messagingTools).not.toContain("notify_owner");

    expect(runSendsFinishNotification("holding")).toBe(false);
    expect(runSendsFinishNotification("user")).toBe(true);
  });
});
