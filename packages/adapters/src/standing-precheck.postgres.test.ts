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

    it("skips default quiet standing when nothing is new, then wakes on intentional standing plan and reschedules after silent reply", async () => {
      const t = await setup();
      const skipped: string[] = [];
      const beforeTimerWake = createHoldingTimerPrecheck({
        onSkipped: ({ holdingId }) => {
          skipped.push(holdingId);
        },
      });
      const deps = {
        prisma,
        jobs: t.jobs,
        events: t.events,
        notifications: t.notifications,
        beforeTimerWake,
      };

      const t0 = new Date("2026-12-06T12:00:00.000Z");
      const createdCount = await backfillStandingHoldings(prisma, t0);
      expect(createdCount).toBeGreaterThanOrEqual(1);

      const standing = await prisma.scratchpadItem.findFirstOrThrow({
        where: { botId: t.botId, kind: "standing" },
      });
      expect(standing.quietIfNothingNew).toBe(true);
      expect(standing.planRequired).toBe(false);
      expect(standing.nextWakeAt!.getTime()).toBeGreaterThanOrEqual(
        t0.getTime() + 24 * 60 * 60_000,
      );
      expect(standing.nextWakeAt!.getTime()).toBeLessThanOrEqual(t0.getTime() + 30 * 60 * 60_000);

      // Advance to due time with nothing new -> skipped with 0 runs and nextWakeAt rolled +24h.
      const dueAt = new Date(standing.nextWakeAt!.getTime() + 1_000);
      expect(await processHoldingWake(deps, standing.id, dueAt)).toBe("acted");
      expect(skipped).toEqual([standing.id]);
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(0);
      const afterSkip = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: standing.id },
      });
      expect(afterSkip.nextWakeAt!.getTime()).toBeGreaterThan(dueAt.getTime() + 23 * 60 * 60_000);

      // Bot sets an intentional look -> quietIfNothingNew flips to false and wakes on schedule.
      const intentional = await updateHoldingFromTool(
        { prisma, now: () => dueAt },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          id: "standing",
          next: { afterMinutes: 60, note: "Check signup conversion goal" },
        },
      );
      expect("item" in intentional && intentional.item.quietIfNothingNew).toBe(false);

      const intentionalDue = new Date(dueAt.getTime() + 61 * 60_000);
      expect(await processHoldingWake(deps, standing.id, intentionalDue)).toBe("acted");
      expect(await prisma.run.count({ where: { holdingId: standing.id } })).toBe(1);

      // Standing completes silently without setting nextWakeAt -> settlement auto-reschedules by cadence.
      const awake = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: standing.id } });
      await prisma.run.update({
        where: { id: awake.wakeRunId! },
        data: { status: "completed", completedAt: new Date(intentionalDue.getTime() + 10_000) },
      });
      await processHoldingWake(deps, standing.id, new Date(intentionalDue.getTime() + 15_000));
      const rescheduled = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: standing.id },
      });
      expect(rescheduled.wakeKey).toBeNull();
      expect(rescheduled.nextWakeAt).not.toBeNull();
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
