import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  backfillStandingHoldings,
  processHoldingWake,
  reconcileHoldings,
} from "./holding-reconciler.js";
import {
  addHoldingFromTool,
  closeHoldingFromTool,
  ensureStandingHolding,
  updateHoldingFromTool,
} from "./holding-tools.js";
import { WAKE_MAX_ATTEMPTS, wakeRetryDelayMs } from "./wake-outbox.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "Holding outbox, CAS timer wake, handoffs, retries, and optional timers (PostgreSQL)",
  () => {
    let db: ReturnType<typeof createDb>;
    let prisma: PrismaClient;
    const cleanupUsers: string[] = [];
    const cleanupOrgs: string[] = [];

    beforeAll(() => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
    });

    afterAll(async () => {
      for (const orgId of cleanupOrgs) {
        await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
      }
      for (const userId of cleanupUsers) {
        await prisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
      }
      await prisma.$disconnect();
      await db.pool.end();
    });

    async function setup() {
      const userId = `user-${randomUUID()}`;
      const orgId = `org-${randomUUID()}`;
      const spaceId = `space-${randomUUID()}`;
      cleanupUsers.push(userId);
      cleanupOrgs.push(orgId);

      const now = new Date();
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.com`, name: "Owner" },
      });
      await prisma.organization.create({
        data: { id: orgId, name: "Org", slug: orgId, createdAt: now },
      });
      await prisma.member.create({
        data: {
          id: `m-${randomUUID()}`,
          organizationId: orgId,
          userId,
          role: "owner",
          createdAt: now,
        },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId: orgId, name: "Space", createdByUserId: userId },
      });
      await prisma.spaceMember.create({
        data: { id: `sm-${randomUUID()}`, spaceId, organizationId: orgId, userId, createdAt: now },
      });
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: "WorkerBot", color: "blue" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId, userId, botId: bot.id },
      });
      const enqueued: BackgroundJob[] = [];
      const jobs: JobPublisher = {
        enqueue: vi.fn(async (job: BackgroundJob) => {
          enqueued.push(job);
        }),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
      const events = { notify: vi.fn(async () => undefined) };
      const notifications = { send: vi.fn(async () => undefined) };
      return {
        userId,
        spaceId,
        botId: bot.id,
        threadId: thread.id,
        enqueued,
        deps: { prisma, jobs, events, notifications },
      };
    }

    it("delivers due timer wakes with CAS clear and settles cleanly on completion", async () => {
      const t = await setup();
      const t0 = new Date("2026-12-06T12:00:00.000Z");
      const added = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "Check PR #444",
          next: { afterMinutes: 10, note: "check CI status" },
        },
      );
      if (!("item" in added)) throw new Error("expected item");
      const holdingId = added.item.id;

      // Not due yet at +5m
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:05:00.000Z")),
      ).toBe("idle");

      // Due at +10m -> CAS clears nextWakeAt, sets wakeKey and creates holding run
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:10:00.000Z")),
      ).toBe("acted");
      const afterWake = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(afterWake.nextWakeAt).toBeNull();
      expect(afterWake.wakeKey).toBe("timer:2026-12-06T12:10:00.000Z");
      expect(afterWake.wakeRunId).toBeTruthy();

      const wakeRun = await prisma.run.findUniqueOrThrow({ where: { id: afterWake.wakeRunId! } });
      expect(wakeRun.trigger).toBe("holding");
      expect(wakeRun.holdingId).toBe(holdingId);

      // Complete the wake run -> settlement clears wakeKey
      await prisma.run.update({
        where: { id: wakeRun.id },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:11:00.000Z") },
      });
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:11:05.000Z")),
      ).toBe("acted");
      const settled = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(settled.wakeKey).toBeNull();
      expect(settled.wakeRunId).toBeNull();
    });

    it("retries failed wakes with backoff up to the attempt cap, then notifies owner once without looping", async () => {
      const t = await setup();
      const t0 = new Date("2026-12-06T12:00:00.000Z");
      const added = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "Retryable task",
          next: { afterMinutes: 5 },
        },
      );
      if (!("item" in added)) throw new Error("expected item");
      const holdingId = added.item.id;

      let clock = new Date("2026-12-06T12:05:00.000Z");
      await processHoldingWake(t.deps, holdingId, clock);

      for (let attempt = 1; attempt <= WAKE_MAX_ATTEMPTS; attempt += 1) {
        const current = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
        expect(current.wakeAttempts).toBe(attempt);
        const failedAt = new Date(clock.getTime() + 1_000);
        await prisma.run.update({
          where: { id: current.wakeRunId! },
          data: { status: "failed", completedAt: failedAt },
        });
        clock = new Date(failedAt.getTime() + wakeRetryDelayMs(attempt) + 1_000);
        await processHoldingWake(t.deps, holdingId, clock);
      }

      const stalled = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(stalled.wakeKey).toBeNull();
      expect(stalled.attentionAt).not.toBeNull();
      expect(t.deps.notifications.send).toHaveBeenCalledTimes(1);
      expect(await prisma.message.count({ where: { threadId: t.threadId, role: "bot" } })).toBe(1);

      // Subsequent reconciliation passes do not restart retries or repost stall notices.
      clock = new Date(clock.getTime() + 5 * 60_000);
      expect(await reconcileHoldings(t.deps, clock)).toBe(0);
      expect(await prisma.run.count({ where: { holdingId } })).toBe(4);
      expect(await prisma.message.count({ where: { threadId: t.threadId, role: "bot" } })).toBe(1);
    });

    it("keeps legacy open items without timers idle and clears retired wake deliveries", async () => {
      const t = await setup();
      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Legacy open item",
          status: "open",
          planRequired: true,
          missedPlans: 2,
          updatedAt: new Date("2026-12-06T11:50:00.000Z"),
        },
      });
      const now = new Date("2026-12-06T12:00:00.000Z");
      expect(await reconcileHoldings(t.deps, now)).toBe(0);
      await prisma.scratchpadItem.update({
        where: { id: holding.id },
        data: { wakeKey: "missing:2:123", wakeAttempts: 1 },
      });
      expect(await reconcileHoldings(t.deps, now)).toBe(1);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } }),
      ).toMatchObject({
        status: "open",
        wakeKey: null,
        wakeRunId: null,
        attentionAt: null,
      });
      expect(await prisma.run.count({ where: { holdingId: holding.id } })).toBe(0);
      expect(t.deps.notifications.send).not.toHaveBeenCalled();
    });

    it.each(["immediate", "recovery"])(
      "wakes the handoff recipient once via %s delivery",
      async (delivery) => {
        const t = await setup();
        const recipient = await prisma.bot.create({
          data: { spaceId: t.spaceId, userId: t.userId, name: "TesterBot", color: "green" },
        });
        const recipientThread = await prisma.thread.create({
          data: { spaceId: t.spaceId, userId: t.userId, botId: recipient.id },
        });

        const t0 = new Date("2026-12-06T12:00:00.000Z");
        const added = await addHoldingFromTool(
          { prisma, now: () => t0 },
          {
            spaceId: t.spaceId,
            botId: t.botId,
            userId: t.userId,
            title: "Verify PR #444",
            next: { afterMinutes: 15 },
          },
        );
        if (!("item" in added)) throw new Error("expected item");

        const closed = await closeHoldingFromTool(
          {
            prisma,
            now: () => t0,
            onHandoffCreated: async (handoff) => {
              if (delivery === "recovery") throw new Error("wake dispatch unavailable");
              await processHoldingWake(t.deps, handoff.newHoldingId, t0);
            },
          },
          {
            spaceId: t.spaceId,
            botId: t.botId,
            userId: t.userId,
            id: added.item.id,
            outcome: "handed_off",
            summary: "PR #444 ready for independent verification",
            toBotId: recipient.id,
          },
        );
        expect("item" in closed).toBe(true);
        if (!("item" in closed) || !closed.handedOffHoldingId) throw new Error("expected handoff");
        const newHoldingId = closed.handedOffHoldingId;

        if (delivery === "recovery") {
          expect(
            await prisma.scratchpadItem.findUnique({ where: { id: newHoldingId } }),
          ).toMatchObject({
            wakeKey: "handoff",
            wakeRunId: null,
            nextWakeAt: null,
          });
          await reconcileHoldings(t.deps, t0);
          await reconcileHoldings(t.deps, t0);
        }
        expect(await prisma.run.count({ where: { holdingId: newHoldingId } })).toBe(1);
        const recipientHolding = await prisma.scratchpadItem.findUniqueOrThrow({
          where: { id: newHoldingId },
        });
        expect(recipientHolding.botId).toBe(recipient.id);
        expect(recipientHolding.wakeKey).toBe("handoff");
        expect(recipientHolding.wakeRunId).toBeTruthy();
        expect(recipientHolding.handoffWakePrompt).toBeNull();

        const wakeRun = await prisma.run.findUniqueOrThrow({
          where: { id: recipientHolding.wakeRunId! },
          include: { task: true },
        });
        expect(wakeRun.clientNonce).toBe(`handoff:${newHoldingId}`);
        expect(wakeRun.threadId).toBe(recipientThread.id);
        expect(wakeRun.task.prompt).toContain("PR #444 ready for independent verification");

        const completedAt = new Date(recipientHolding.updatedAt.getTime() + 30_000);
        await prisma.run.update({
          where: { id: wakeRun.id },
          data: { status: "completed", completedAt },
        });
        await processHoldingWake(t.deps, newHoldingId, new Date(completedAt.getTime() + 5_000));

        expect(
          await processHoldingWake(
            t.deps,
            newHoldingId,
            new Date(completedAt.getTime() + 3 * 60_000),
          ),
        ).toBe("idle");
        expect(await prisma.run.count({ where: { holdingId: newHoldingId } })).toBe(1);
      },
    );

    it("backfill and ensure preserve existing standing schedules", async () => {
      const t = await setup();
      const customBot = await prisma.bot.create({
        data: { spaceId: t.spaceId, userId: t.userId, name: "CustomBot", color: "purple" },
      });
      await prisma.thread.create({
        data: { spaceId: t.spaceId, userId: t.userId, botId: customBot.id },
      });

      const now = new Date("2026-12-07T02:00:00.000Z");
      const farWake = new Date(now.getTime() + 24 * 60 * 60_000);
      const legacyDefault = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          threadId: t.threadId,
          title: "Standing duties",
          kind: "standing",
          status: "open",
          notes: "",
          planRequired: false,
          quietIfNothingNew: true,
          cadenceMinutes: 24 * 60,
          nextWakeAt: farWake,
        },
      });
      const customStanding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: customBot.id,
          title: "Standing duties",
          kind: "standing",
          status: "open",
          notes: "Only review weekly digest",
          planRequired: false,
          quietIfNothingNew: true,
          cadenceMinutes: 24 * 60,
          nextWakeAt: farWake,
        },
      });

      await backfillStandingHoldings(prisma, 100);

      const upgraded = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: legacyDefault.id },
      });
      expect(upgraded.cadenceMinutes).toBe(24 * 60);
      expect(upgraded.quietIfNothingNew).toBe(true);
      expect(upgraded.nextWakeAt?.getTime()).toBe(farWake.getTime());

      const preserved = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: customStanding.id },
      });
      expect(preserved.cadenceMinutes).toBe(24 * 60);
      expect(preserved.quietIfNothingNew).toBe(true);
      expect(preserved.nextWakeAt?.getTime()).toBe(farWake.getTime());

      // Ensuring a standing holding does not change an existing schedule.
      const scannedBot = await prisma.bot.create({
        data: { spaceId: t.spaceId, userId: t.userId, name: "ScannedBot", color: "green" },
      });
      const scannedLegacy = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: scannedBot.id,
          title: "Standing duties",
          kind: "standing",
          status: "open",
          notes: "",
          planRequired: false,
          quietIfNothingNew: true,
          cadenceMinutes: 24 * 60,
          nextWakeAt: farWake,
        },
      });
      const ensured = await ensureStandingHolding(
        { prisma, now: () => now },
        { spaceId: t.spaceId, userId: t.userId, botId: scannedBot.id },
      );
      expect(ensured.id).toBe(scannedLegacy.id);
      expect(ensured.cadenceMinutes).toBe(24 * 60);
      expect(ensured.quietIfNothingNew).toBe(true);
      expect(ensured.notes).toBe("");
      expect(ensured.nextWakeAt?.getTime()).toBe(farWake.getTime());
    });

    it("stops retrying holding wakes immediately on 402 insufficient balance, deduplicates notices, and defers other due timers until recovery", async () => {
      const t = await setup();
      const t0 = new Date("2026-12-22T00:00:00.000Z");

      const h1 = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "TaskForge M4",
          next: { afterMinutes: 1, note: "check M4" },
        },
      );
      const h2 = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "TaskForge M5",
          next: { afterMinutes: 1, note: "check M5" },
        },
      );
      const h3 = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "TaskForge M6",
          next: { afterMinutes: 1, note: "check M6" },
        },
      );
      if (!("item" in h1) || !("item" in h2) || !("item" in h3)) throw new Error("expected items");

      const tDue = new Date("2026-12-22T00:02:00.000Z");
      expect(await processHoldingWake(t.deps, h1.item.id, tDue)).toBe("acted");
      expect(await processHoldingWake(t.deps, h2.item.id, tDue)).toBe("acted");

      const row1 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: h1.item.id } });
      const row2 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: h2.item.id } });
      expect(row1.wakeRunId).toBeTruthy();
      expect(row2.wakeRunId).toBeTruthy();

      const failedAt = new Date("2026-12-22T00:02:30.000Z");
      const billingError =
        '402: {"message":"Insufficient Balance (request_id: abc)","type":"insufficient_balance_error","code":"insufficient_balance_error"}';
      await prisma.run.updateMany({
        where: { id: { in: [row1.wakeRunId!, row2.wakeRunId!] } },
        data: { status: "failed", error: billingError, completedAt: failedAt, updatedAt: failedAt },
      });

      const tSettle = new Date("2026-12-22T00:03:00.000Z");
      const enqueuedBefore = t.enqueued.length;
      expect(await processHoldingWake(t.deps, h1.item.id, tSettle)).toBe("acted");
      expect(await processHoldingWake(t.deps, h2.item.id, tSettle)).toBe("acted");

      // Must NOT enqueue retry runs for h1 or h2, and must post only 1 deduplicated billing notice.
      const runContinues = t.enqueued
        .slice(enqueuedBefore)
        .filter((job) => job.name === "run.continue");
      expect(runContinues).toHaveLength(0);

      const botMessages = await prisma.message.findMany({
        where: { threadId: t.threadId, role: "bot" },
      });
      expect(botMessages).toHaveLength(1);
      expect(JSON.stringify(botMessages[0]!.blocks)).toContain("insufficient balance");

      // 3rd due timer holding in the same Space must defer instead of creating a new wake run.
      const runsBeforeH3 = await prisma.run.count({ where: { spaceId: t.spaceId } });
      expect(await processHoldingWake(t.deps, h3.item.id, tSettle)).toBe("acted");
      expect(await prisma.run.count({ where: { spaceId: t.spaceId } })).toBe(runsBeforeH3);

      // Once a subsequent run completes in the Space, h3 wakes normally.
      const recoveryTask = await prisma.task.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          threadId: t.threadId,
          status: "completed",
          prompt: "top up verified",
        },
      });
      await prisma.run.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          threadId: t.threadId,
          taskId: recoveryTask.id,
          status: "completed",
          trigger: "user",
          origin: "human",
          updatedAt: new Date("2026-12-22T00:03:30.000Z"),
        },
      });
      expect(
        await processHoldingWake(t.deps, h3.item.id, new Date("2026-12-22T00:04:00.000Z")),
      ).toBe("acted");
      expect(await prisma.run.count({ where: { spaceId: t.spaceId } })).toBe(runsBeforeH3 + 2);
    });

    it("backs off and auto-pauses a held item after consecutive silent timer wakes, and resets on productive wake or external update", async () => {
      const t = await setup();
      const guardedDeps = { ...t.deps, maxConsecutiveSilentWakes: 4 };
      const t0 = new Date("2026-12-27T01:00:00.000Z");
      const added = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "Wait for teammate reply",
          next: { afterMinutes: 10, quietIfNothingNew: true, note: "check again" },
        },
      );
      if (!("item" in added)) throw new Error("expected item");
      const holdingId = added.item.id;

      // Helper: fire timer wake, simulate a silent NO_RESPONSE run that re-arms +10m from inside itself, and settle.
      async function runSilentCycle(at: Date, rearm = true) {
        expect(await processHoldingWake(guardedDeps, holdingId, at)).toBe("acted");
        const waking = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
        const wakeRunId = waking.wakeRunId!;
        expect(wakeRunId).toBeTruthy();

        const updateAt = new Date(at.getTime() + 15_000);
        if (rearm) {
          // Mirror executor.ts recording a completed externalEffect for holding_update
          // (and also verify failed non-bookkeeping effects do not falsely reset the streak).
          await prisma.externalEffect.create({
            data: {
              spaceId: t.spaceId,
              runId: wakeRunId,
              kind: "holding_update",
              idempotencyKey: `holding-update:${wakeRunId}`,
              status: "completed",
              request: { id: holdingId, next: { afterMinutes: 10, quietIfNothingNew: true } },
            },
          });
          await prisma.externalEffect.create({
            data: {
              spaceId: t.spaceId,
              runId: wakeRunId,
              kind: "shell",
              idempotencyKey: `shell-failed:${wakeRunId}`,
              status: "failed",
              request: { command: "check status" },
            },
          });
          // Also mirror executor.ts recording status="completed" for error tool results
          // and read-only manage_computer(inspect) probes — neither is substantive progress.
          await prisma.externalEffect.create({
            data: {
              spaceId: t.spaceId,
              runId: wakeRunId,
              kind: "shell",
              idempotencyKey: `shell-error-result:${wakeRunId}`,
              status: "completed",
              request: { command: "ls" },
              result: {
                error: "Computer is still busy. Stop retrying computer tools in this turn.",
              },
            },
          });
          await prisma.externalEffect.create({
            data: {
              spaceId: t.spaceId,
              runId: wakeRunId,
              kind: "manage_computer",
              idempotencyKey: `manage-inspect:${wakeRunId}`,
              status: "completed",
              request: { action: "inspect" },
              result: { ok: true, action: "inspect", state: "running", running: true },
            },
          });
          const updated = await updateHoldingFromTool(
            { prisma, now: () => updateAt },
            {
              spaceId: t.spaceId,
              botId: t.botId,
              userId: t.userId,
              id: holdingId,
              activeRunId: wakeRunId,
              next: { afterMinutes: 10, quietIfNothingNew: true },
            },
          );
          expect("item" in updated).toBe(true);
        }

        const completedAt = new Date(at.getTime() + 20_000);
        await prisma.run.update({
          where: { id: wakeRunId },
          data: { status: "completed", completedAt },
        });
        const settleAt = new Date(at.getTime() + 30_000);
        expect(await processHoldingWake(guardedDeps, holdingId, settleAt)).toBe("acted");
        return { wakeRunId, settleAt };
      }

      // Wakes 1 & 2: below backoff threshold (3) — keep requested +10m cadence.
      const c1 = await runSilentCycle(new Date("2026-12-27T01:10:00.000Z"));
      const after1 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(after1.consecutiveSilentWakes).toBe(1);
      expect(after1.attentionAt).toBeNull();
      expect(after1.nextWakeAt!.getTime()).toBe(new Date("2026-12-27T01:20:15.000Z").getTime());

      await runSilentCycle(after1.nextWakeAt!);
      const after2 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(after2.consecutiveSilentWakes).toBe(2);
      expect(after2.attentionAt).toBeNull();

      // Wake 3: hits backoff threshold (3) -> nextWakeAt pushed to at least settleAt + 30m!
      const c3 = await runSilentCycle(after2.nextWakeAt!);
      const after3 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(after3.consecutiveSilentWakes).toBe(3);
      expect(after3.attentionAt).toBeNull();
      expect(after3.nextWakeAt!.getTime()).toBeGreaterThanOrEqual(
        c3.settleAt.getTime() + 30 * 60_000,
      );

      // Wake 4: prompt includes silent-streak warning, and settling at cap (4) with re-arm pauses the loop!
      const c4 = await runSilentCycle(after3.nextWakeAt!);
      const wake4Run = await prisma.run.findUniqueOrThrow({
        where: { id: c4.wakeRunId },
        include: { task: true },
      });
      expect(wake4Run.task.prompt).toContain(
        "3 consecutive quiet checks had no new updates (auto-pauses after 4)",
      );

      const paused = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(paused.consecutiveSilentWakes).toBe(4);
      expect(paused.nextWakeAt).toBeNull();
      expect(paused.attentionAt).not.toBeNull();
      expect(t.deps.notifications.send).toHaveBeenCalledTimes(1);
      expect(await prisma.message.count({ where: { threadId: t.threadId, role: "bot" } })).toBe(1);

      // Reconciler must stay completely idle for this holding after pause.
      expect(
        await processHoldingWake(
          guardedDeps,
          holdingId,
          new Date(c4.settleAt.getTime() + 60 * 60_000),
        ),
      ).toBe("idle");
      expect(await prisma.run.count({ where: { holdingId } })).toBe(4);

      // External / owner-driven holding_update resets consecutiveSilentWakes and clears attentionAt.
      const resumeAt = new Date(c4.settleAt.getTime() + 2 * 60 * 60_000);
      const resumed = await updateHoldingFromTool(
        { prisma, now: () => resumeAt },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          id: holdingId,
          next: { afterMinutes: 15, note: "owner asked to retry" },
        },
      );
      expect("item" in resumed).toBe(true);
      const afterResume = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: holdingId },
      });
      expect(afterResume.consecutiveSilentWakes).toBe(0);
      expect(afterResume.attentionAt).toBeNull();
      expect(afterResume.nextWakeAt).not.toBeNull();

      // A productive wake (emitting a message) also resets a non-zero streak back to 0.
      await prisma.scratchpadItem.update({
        where: { id: holdingId },
        data: { consecutiveSilentWakes: 3 },
      });
      const productiveAt = afterResume.nextWakeAt!;
      expect(await processHoldingWake(guardedDeps, holdingId, productiveAt)).toBe("acted");
      const prodItem = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      const prodRunId = prodItem.wakeRunId!;
      await prisma.message.create({
        data: {
          threadId: t.threadId,
          botId: t.botId,
          runId: prodRunId,
          seq: 99,
          role: "bot",
          blocks: [{ kind: "text", text: "Teammate replied with the final draft." }],
        },
      });
      await prisma.run.update({
        where: { id: prodRunId },
        data: { status: "completed", completedAt: new Date(productiveAt.getTime() + 5_000) },
      });
      expect(
        await processHoldingWake(guardedDeps, holdingId, new Date(productiveAt.getTime() + 10_000)),
      ).toBe("acted");
      const afterProd = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: holdingId },
      });
      expect(afterProd.consecutiveSilentWakes).toBe(0);
      expect(c1.wakeRunId).not.toBe(prodRunId);

      // A completed non-bookkeeping external effect (e.g. write_file) also resets the streak.
      const effectWakeAt = new Date(productiveAt.getTime() + 60 * 60_000);
      await prisma.scratchpadItem.update({
        where: { id: holdingId },
        data: { consecutiveSilentWakes: 3, nextWakeAt: effectWakeAt },
      });
      expect(await processHoldingWake(guardedDeps, holdingId, effectWakeAt)).toBe("acted");
      const effItem = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      const effRunId = effItem.wakeRunId!;
      await prisma.externalEffect.create({
        data: {
          spaceId: t.spaceId,
          runId: effRunId,
          kind: "write_file",
          idempotencyKey: `write-file:${effRunId}`,
          status: "completed",
          request: { path: "shared/report.md" },
        },
      });
      await prisma.run.update({
        where: { id: effRunId },
        data: { status: "completed", completedAt: new Date(effectWakeAt.getTime() + 5_000) },
      });
      expect(
        await processHoldingWake(guardedDeps, holdingId, new Date(effectWakeAt.getTime() + 10_000)),
      ).toBe("acted");
      const afterEff = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: holdingId },
      });
      expect(afterEff.consecutiveSilentWakes).toBe(0);
    });

    it("does not mark stuck when a bot stops re-polling on the final silent wake", async () => {
      const t = await setup();
      const guardedDeps = { ...t.deps, maxConsecutiveSilentWakes: 2 };
      const t0 = new Date("2026-12-27T05:00:00.000Z");
      const added = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "One last check",
          next: { afterMinutes: 10 },
        },
      );
      if (!("item" in added)) throw new Error("expected item");
      const holdingId = added.item.id;
      await prisma.scratchpadItem.update({
        where: { id: holdingId },
        data: { consecutiveSilentWakes: 1 },
      });

      const wakeAt = new Date("2026-12-27T05:10:00.000Z");
      expect(await processHoldingWake(guardedDeps, holdingId, wakeAt)).toBe("acted");
      const waking = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      await prisma.run.update({
        where: { id: waking.wakeRunId! },
        data: { status: "completed", completedAt: new Date(wakeAt.getTime() + 5_000) },
      });
      expect(
        await processHoldingWake(guardedDeps, holdingId, new Date(wakeAt.getTime() + 10_000)),
      ).toBe("acted");

      const settled = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(settled.consecutiveSilentWakes).toBe(2);
      expect(settled.attentionAt).toBeNull();
      expect(settled.nextWakeAt).toBeNull();
      expect(t.deps.notifications.send).not.toHaveBeenCalled();
    });
  },
);
