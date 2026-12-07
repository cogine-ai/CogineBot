import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  backfillStandingHoldings,
  deliverHandoffWake,
  processHoldingWake,
  reconcileHoldings,
} from "./holding-reconciler.js";
import {
  addHoldingFromTool,
  closeHoldingFromTool,
  ensureStandingHolding,
} from "./holding-tools.js";
import { WAKE_MAX_ATTEMPTS, wakeRetryDelayMs } from "./wake-outbox.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "Holding outbox, CAS timer wake, handoffs, retries, and missing-plan guard (PostgreSQL)",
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

    it("escalates planRequired items with no live wait twice and then marks stuck without a third model call", async () => {
      const t = await setup();
      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Forgot next wake",
          status: "open",
          planRequired: true,
          nextWakeAt: null,
          updatedAt: new Date("2026-12-06T11:50:00.000Z"),
        },
      });

      // Attempt 1
      let clock = new Date("2026-12-06T12:00:00.000Z");
      await reconcileHoldings(t.deps, clock);
      let state = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(state.missedPlans).toBe(1);
      expect(state.wakeRunId).toBeTruthy();

      await prisma.run.update({
        where: { id: state.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:00:30.000Z") },
      });
      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:00:35.000Z"));

      // Past 2-minute grace -> Attempt 2
      clock = new Date("2026-12-06T12:03:00.000Z");
      await processHoldingWake(t.deps, holding.id, clock);
      state = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(state.missedPlans).toBe(2);
      expect(state.wakeRunId).toBeTruthy();

      await prisma.run.update({
        where: { id: state.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:03:30.000Z") },
      });
      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:03:35.000Z"));

      // Past 2-minute grace -> Stuck notice, NO 3rd run
      clock = new Date("2026-12-06T12:06:00.000Z");
      await processHoldingWake(t.deps, holding.id, clock);
      state = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(state.attentionAt).not.toBeNull();
      expect(await prisma.run.count({ where: { holdingId: holding.id } })).toBe(2);
      expect(t.deps.notifications.send).toHaveBeenCalledTimes(1);

      expect(
        await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:15:00.000Z")),
      ).toBe("idle");
    });

    it("wakes recipient bot immediately on transactional handoff with nonce handoff:<id> and falls back if ignored", async () => {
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
            await deliverHandoffWake({ prisma, jobs: t.deps.jobs }, handoff, t0);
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

      const recipientHolding = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: newHoldingId },
      });
      expect(recipientHolding.botId).toBe(recipient.id);
      expect(recipientHolding.wakeKey).toBe("handoff");
      expect(recipientHolding.wakeRunId).toBeTruthy();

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

      await processHoldingWake(t.deps, newHoldingId, new Date(completedAt.getTime() + 3 * 60_000));
      const reminded = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: newHoldingId },
      });
      expect(reminded.missedPlans).toBe(1);
      expect(reminded.wakeRunId).toBeTruthy();
      expect(reminded.wakeRunId).not.toBe(wakeRun.id);
    });

    it("backfillStandingHoldings upgrades untouched legacy 24h defaults to 60m without touching custom standing rows", async () => {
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

      await backfillStandingHoldings(prisma, now, 100);

      const upgraded = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: legacyDefault.id },
      });
      expect(upgraded.cadenceMinutes).toBe(60);
      expect(upgraded.quietIfNothingNew).toBe(false);
      expect(upgraded.nextWakeAt).not.toBeNull();
      expect(upgraded.nextWakeAt!.getTime()).toBeGreaterThanOrEqual(now.getTime() + 60 * 60_000);
      expect(upgraded.nextWakeAt!.getTime()).toBeLessThanOrEqual(now.getTime() + 75 * 60_000);

      const preserved = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: customStanding.id },
      });
      expect(preserved.cadenceMinutes).toBe(24 * 60);
      expect(preserved.quietIfNothingNew).toBe(true);
      expect(preserved.nextWakeAt?.getTime()).toBe(farWake.getTime());

      // ensureStandingHolding also upgrades untouched legacy 24h defaults when enriching stage notes.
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
        { spaceId: t.spaceId, userId: t.userId, botId: scannedBot.id, stageNames: ["Development"] },
      );
      expect(ensured.id).toBe(scannedLegacy.id);
      expect(ensured.cadenceMinutes).toBe(60);
      expect(ensured.quietIfNothingNew).toBe(false);
      expect(ensured.notes).toContain("Development");
      expect(ensured.nextWakeAt!.getTime()).toBeLessThanOrEqual(now.getTime() + 75 * 60_000);
    });
  },
);
