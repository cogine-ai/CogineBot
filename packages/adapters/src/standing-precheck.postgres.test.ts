import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { HOLDING_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  backfillStandingHoldings,
  processHoldingWake,
  reconcileHoldings,
} from "./holding-reconciler.js";
import { summarizeBotHoldings, updateHoldingFromTool } from "./holding-tools.js";
import { createHoldingTimerPrecheck } from "./standing-precheck.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "standing precheck, wake budgets, backfill, and holding summary (PostgreSQL)",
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

    async function setup(options: { ambient?: boolean } = {}) {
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
        data: {
          id: `sm-${randomUUID()}`,
          spaceId,
          organizationId: orgId,
          userId,
          createdAt: now,
        },
      });
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "ProactiveBot",
          color: "blue",
          teamChatAmbientEnabled: options.ambient ?? false,
        },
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
        jobs,
        events,
        notifications,
      };
    }

    it("runs fixed 60m standing looks in owner active hours, sleeps overnight, and enforces per-workday real-look floor on quiet standing", async () => {
      const t = await setup();
      await prisma.user.update({ where: { id: t.userId }, data: { timezone: "Asia/Shanghai" } });
      const skipped: Array<{ holdingId: string; reason?: string }> = [];
      let scopeHasUpdate = false;
      const beforeTimerWake = createHoldingTimerPrecheck({
        onSkipped: ({ holdingId, reason }) => {
          skipped.push({ holdingId, reason });
        },
        hasScopeUpdate: async () => scopeHasUpdate,
      });
      const deps = {
        prisma,
        jobs: t.jobs,
        events: t.events,
        notifications: t.notifications,
        beforeTimerWake,
      };

      // 10:00 Asia/Shanghai (02:00 UTC) -> inside active hours (09:00-22:00)
      const t0 = new Date("2026-12-07T02:00:00.000Z");
      const createdCount = await backfillStandingHoldings(prisma, t0);
      expect(createdCount).toBeGreaterThanOrEqual(1);

      const standing = await prisma.scratchpadItem.findFirstOrThrow({
        where: { botId: t.botId, kind: "standing" },
      });
      expect(standing.quietIfNothingNew).toBe(false);
      expect(standing.cadenceMinutes).toBe(60);
      expect(standing.planRequired).toBe(false);
      expect(standing.nextWakeAt!.getTime()).toBeGreaterThanOrEqual(t0.getTime() + 60 * 60_000);
      expect(standing.nextWakeAt!.getTime()).toBeLessThanOrEqual(t0.getTime() + 75 * 60_000);

      // First standing wake in active hours runs the model (fixed 60m cadence).
      const dueAt = new Date(standing.nextWakeAt!.getTime() + 1_000);
      expect(await processHoldingWake(deps, standing.id, dueAt)).toBe("acted");
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(1);

      // Standing completes silently without calling holding_update -> reschedules at fixed 60m (no backoff stretching).
      const awake = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: standing.id } });
      await prisma.run.update({
        where: { id: awake.wakeRunId! },
        data: {
          status: "completed",
          createdAt: dueAt,
          completedAt: new Date(dueAt.getTime() + 10_000),
        },
      });
      const settledAt = new Date(dueAt.getTime() + 15_000);
      await processHoldingWake(deps, standing.id, settledAt);
      const rescheduled = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: standing.id },
      });
      expect(rescheduled.wakeKey).toBeNull();
      expect(rescheduled.nextWakeAt!.getTime()).toBe(settledAt.getTime() + 60 * 60_000);

      // If quietIfNothingNew is opted in after already looking today, skips when scope has nothing new,
      // then wakes immediately when responsible scope reports an update.
      const quietDue = new Date(settledAt.getTime() + 61 * 60_000);
      await prisma.scratchpadItem.update({
        where: { id: standing.id },
        data: { quietIfNothingNew: true, nextWakeAt: quietDue },
      });
      expect(
        await processHoldingWake(deps, standing.id, new Date(quietDue.getTime() + 1_000)),
      ).toBe("acted");
      expect(skipped).toContainEqual({ holdingId: standing.id, reason: "nothing_new" });
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(1);

      // Scope update -> wakes on next due time even with quietIfNothingNew=true.
      scopeHasUpdate = true;
      const scopeDue = new Date(quietDue.getTime() + 62 * 60_000);
      await prisma.scratchpadItem.update({
        where: { id: standing.id },
        data: { nextWakeAt: scopeDue },
      });
      expect(
        await processHoldingWake(deps, standing.id, new Date(scopeDue.getTime() + 1_000)),
      ).toBe("acted");
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(2);
      const awake2 = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: standing.id } });
      await prisma.run.update({
        where: { id: awake2.wakeRunId! },
        data: {
          status: "completed",
          createdAt: scopeDue,
          completedAt: new Date(scopeDue.getTime() + 5_000),
        },
      });
      await processHoldingWake(deps, standing.id, new Date(scopeDue.getTime() + 10_000));

      // Overnight (23:30 Asia/Shanghai = 15:30 UTC): standing sleeps with 0 model runs and defers to 09:00+jitter.
      scopeHasUpdate = false;
      const nightDue = new Date("2026-12-07T15:30:00.000Z");
      await prisma.scratchpadItem.update({
        where: { id: standing.id },
        data: { quietIfNothingNew: false, nextWakeAt: nightDue },
      });
      expect(
        await processHoldingWake(deps, standing.id, new Date(nightDue.getTime() + 1_000)),
      ).toBe("acted");
      expect(skipped).toContainEqual({ holdingId: standing.id, reason: "night_sleep" });
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(2);
      const morningStanding = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: standing.id },
      });
      expect(morningStanding.nextWakeAt!.getTime()).toBeGreaterThanOrEqual(
        new Date("2026-12-08T01:00:00.000Z").getTime(),
      );
      expect(morningStanding.nextWakeAt!.getTime()).toBeLessThanOrEqual(
        new Date("2026-12-08T01:20:00.000Z").getTime(),
      );

      // Next workday morning (Dec 8 09:25 Asia/Shanghai) with quietIfNothingNew=true and nothing new:
      // per-workday minimum 1 real look floor guarantees it wakes once on the new workday!
      await prisma.scratchpadItem.update({
        where: { id: standing.id },
        data: { quietIfNothingNew: true },
      });
      expect(
        await processHoldingWake(deps, standing.id, new Date("2026-12-08T01:25:00.000Z")),
      ).toBe("acted");
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(3);
    });

    it("enforces hourly wake budget and reports deferred count on the next wake", async () => {
      const t = await setup();
      const beforeTimerWake = createHoldingTimerPrecheck({
        config: { maxWakesPerBotHour: 2, standingMinIntervalMinutes: 30 },
      });
      const deps = {
        prisma,
        jobs: t.jobs,
        events: t.events,
        notifications: t.notifications,
        beforeTimerWake,
      };

      const now = new Date("2026-12-06T12:00:00.000Z");
      // Seed 2 recent holding runs in the last hour.
      for (const offsetMin of [40, 20]) {
        const task = await prisma.task.create({
          data: {
            spaceId: t.spaceId,
            userId: t.userId,
            botId: t.botId,
            threadId: t.threadId,
            prompt: "prior holding wake",
            status: "completed",
          },
        });
        await prisma.run.create({
          data: {
            spaceId: t.spaceId,
            userId: t.userId,
            botId: t.botId,
            threadId: t.threadId,
            taskId: task.id,
            trigger: HOLDING_TRIGGER,
            status: "completed",
            createdAt: new Date(now.getTime() - offsetMin * 60_000),
          },
        });
      }

      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Budgeted check",
          status: "open",
          nextWakeAt: new Date(now.getTime() - 1_000),
        },
      });

      // At T=12:00, 2 runs exist in [11:00, 12:00] -> deferred until 12:20 (oldest 11:20 + 60m).
      await processHoldingWake(deps, holding.id, now);
      expect(await prisma.run.count({ where: { holdingId: holding.id } })).toBe(0);

      // At T=12:21, oldest run expired -> wakes and includes "wake budget reached; deferred 1".
      await processHoldingWake(deps, holding.id, new Date(now.getTime() + 21 * 60_000));
      const wakeRun = await prisma.run.findFirstOrThrow({
        where: { holdingId: holding.id },
        include: { task: true },
      });
      expect(wakeRun.task.prompt).toContain("wake budget reached; deferred 1");
    });

    it("summarizes open, parked, attention, standing, and live wait kinds per bot", async () => {
      const t = await setup();
      const t1 = new Date("2026-12-06T14:20:00.000Z");
      const t2 = new Date("2026-12-06T16:00:00.000Z");

      const openItem = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Review release checklist",
          status: "open",
          nextWakeAt: t1,
        },
      });
      await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Blocked deploy",
          status: "open",
          attentionAt: new Date("2026-12-06T13:00:00.000Z"),
        },
      });
      await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Parked idea",
          status: "parked",
        },
      });
      await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          kind: "standing",
          title: "Standing duties",
          status: "open",
          planRequired: false,
          nextWakeAt: t2,
        },
      });
      const task = await prisma.task.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          threadId: t.threadId,
          prompt: "ask owner",
          status: "running",
        },
      });
      await prisma.run.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          threadId: t.threadId,
          taskId: task.id,
          holdingId: openItem.id,
          trigger: "user",
          status: "waiting_input",
        },
      });

      const summaries = await summarizeBotHoldings(prisma, {
        spaceId: t.spaceId,
        userId: t.userId,
      });
      expect(summaries).toEqual([
        {
          botId: t.botId,
          openCount: 2,
          parkedCount: 1,
          nextWakeAt: t1.toISOString(),
          standingNextWakeAt: t2.toISOString(),
          attentionTitle: "Blocked deploy",
          ownerAttentionTitle: "Review release checklist",
          waitKinds: ["owner"],
        },
      ]);

      // Also verify reconcileHoldings triggers backfill without crashing.
      expect(
        await reconcileHoldings({ prisma, jobs: t.jobs, events: t.events }, t1),
      ).toBeGreaterThanOrEqual(0);
    });
  },
);
