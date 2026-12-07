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
import { publishMessage } from "./run-messages.js";

describe("notify_owner", () => {
  it("maps decide to help and preserves ready, stuck, and proposal kinds", () => {
    expect(mapNotifyOwnerKind("decide")).toBe("help");
    expect(mapNotifyOwnerKind("ready")).toBe("ready");
    expect(mapNotifyOwnerKind("stuck")).toBe("stuck");
    expect(mapNotifyOwnerKind("proposal")).toBe("proposal");
  });

  it("deduplicates pushes per holding within 10 minutes while still publishing the chat line", async () => {
    let clock = 1_000_000;
    const deduper = new NotifyOwnerDeduper();
    const sendNotification = vi.fn(async () => true);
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
    expect(publishChatLine).toHaveBeenCalledWith("ready", "PR #42 is ready for review.", {
      pushed: true,
      dedupeScope: "ready:h:h-1",
    });

    // Duplicate push within 10 minutes is suppressed, but the chat line is still written.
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
    expect(publishChatLine).toHaveBeenCalledTimes(2);
    expect(publishChatLine).toHaveBeenLastCalledWith("ready", "PR #42 is ready for review.", {
      pushed: false,
      dedupeScope: "ready:h:h-1",
    });

    // Different kind on same holding still pushes.
    const differentKind = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "stuck",
      text: "Blocked on missing token.",
      holdingId: "h-1",
    });
    expect(differentKind).toEqual({ ok: true, notified: true, kind: "stuck" });
    expect(sendNotification).toHaveBeenCalledTimes(2);

    // Past 10-minute window pushes again.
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

  it("hashes text when holdingId is omitted so unrelated notices do not collide", async () => {
    const deduper = new NotifyOwnerDeduper();
    const sendNotification = vi.fn(async () => true);
    const publishChatLine = vi.fn(async () => undefined);
    const deps = { deduper, now: () => 5_000_000, sendNotification, publishChatLine };

    const a = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "PR #10 is ready.",
    });
    const b = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "PR #11 is ready.",
    });
    const aDup = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "ready",
      text: "  PR #10   is ready. ",
    });

    expect(a).toEqual({ ok: true, notified: true, kind: "ready" });
    expect(b).toEqual({ ok: true, notified: true, kind: "ready" });
    expect(aDup).toEqual({ ok: true, notified: false, deduplicated: true, kind: "ready" });
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(publishChatLine).toHaveBeenCalledTimes(3);
  });

  it("rejects unknown holdingId, invalid kind, and overly long text", async () => {
    const deps = {
      validateHoldingId: vi.fn(async (id: string) => id === "known-holding"),
      sendNotification: vi.fn(async () => true),
      publishChatLine: vi.fn(async () => undefined),
    };
    expect(
      await notifyOwnerFromTool(deps, {
        spaceId: "s-1",
        botId: "b-1",
        kind: "ready",
        text: "Done.",
        holdingId: "random-forged-id",
      }),
    ).toEqual({ error: "Unknown holdingId for this bot." });
    expect(deps.sendNotification).not.toHaveBeenCalled();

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

  it("honors durable cross-worker hasRecentPush and reports notified=false when push did not send", async () => {
    const sendNotification = vi.fn(async () => false);
    const publishChatLine = vi.fn(async () => undefined);
    const notDelivered = await notifyOwnerFromTool(
      {
        deduper: new NotifyOwnerDeduper(),
        now: () => 1_000_000,
        sendNotification,
        publishChatLine,
      },
      {
        spaceId: "s-1",
        botId: "b-1",
        kind: "ready",
        text: "Ready.",
        holdingId: "h-disabled",
      },
    );
    expect(notDelivered).toEqual({ ok: true, notified: false, kind: "ready" });

    const durableDup = await notifyOwnerFromTool(
      {
        deduper: new NotifyOwnerDeduper(),
        now: () => 1_000_000,
        hasRecentPush: async () => true,
        sendNotification: vi.fn(async () => true),
        publishChatLine,
      },
      {
        spaceId: "s-1",
        botId: "b-1",
        kind: "ready",
        text: "Ready.",
        holdingId: "h-durable",
      },
    );
    expect(durableDup).toEqual({ ok: true, notified: false, deduplicated: true, kind: "ready" });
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

  it("releases the dedupe slot when delivery throws so a retry succeeds", async () => {
    const deduper = new NotifyOwnerDeduper();
    const publishChatLine = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce(undefined);
    const sendNotification = vi.fn(async () => true);
    const deps = { deduper, now: () => 2_000_000, sendNotification, publishChatLine };

    await expect(
      notifyOwnerFromTool(deps, {
        spaceId: "s-1",
        botId: "b-1",
        kind: "stuck",
        text: "Needs retry.",
        holdingId: "h-2",
      }),
    ).rejects.toThrow("transient db error");

    const retry = await notifyOwnerFromTool(deps, {
      spaceId: "s-1",
      botId: "b-1",
      kind: "stuck",
      text: "Needs retry.",
      holdingId: "h-2",
    });
    expect(retry).toEqual({ ok: true, notified: true, kind: "stuck" });
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });

  it("publishes text blocks on background runs only when allowBackgroundText is set", async () => {
    const tx = vi.fn(async () => ({
      message: { id: "m-1", seq: 1 },
      eventSeq: 1,
      firstResponseRunId: undefined,
    }));
    const notify = vi.fn(async () => undefined);
    const fakeDeps = {
      prisma: { $transaction: tx },
      events: { notify },
    } as unknown as Parameters<typeof publishMessage>[0];
    const backgroundRun = {
      id: "r-1",
      spaceId: "s-1",
      threadId: "t-1",
      botId: "b-1",
      trigger: "tickets",
    };

    const dropped = await publishMessage(fakeDeps, backgroundRun, "bot", [
      { kind: "text", text: "ignored" },
    ]);
    expect(dropped).toBeNull();
    expect(tx).not.toHaveBeenCalled();

    const persisted = await publishMessage(
      fakeDeps,
      backgroundRun,
      "bot",
      [{ kind: "text", text: "[ready] PR merged" }],
      true,
      "notify-owner:k1",
      { allowBackgroundText: true },
    );
    expect(persisted).toEqual({ id: "m-1", seq: 1 });
    expect(tx).toHaveBeenCalledTimes(1);
  });
});
