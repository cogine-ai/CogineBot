import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deliverHandoffWake, processHoldingWake, reconcileHoldings } from "./holding-reconciler.js";
import { addHoldingFromTool, closeHoldingFromTool } from "./holding-tools.js";
import { WAKE_MAX_ATTEMPTS, wakeRetryDelayMs } from "./wake-outbox.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "Holding outbox, CAS timer wake, retries, and missing-plan guard (PostgreSQL)",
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
      if (!db) return;
      await prisma.organization.deleteMany({ where: { id: { in: cleanupOrgs } } });
      await prisma.user.deleteMany({ where: { id: { in: cleanupUsers } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    });

    async function setup() {
      const id = randomUUID();
      cleanupUsers.push(id);
      cleanupOrgs.push(id);
      await prisma.user.create({
        data: { id, name: "Owner", email: `reconcile-${id}@example.test` },
      });
      await prisma.organization.create({
        data: {
          id,
          name: "Reconcile Org",
          slug: `reconcile-org-${id.slice(0, 8)}`,
          createdAt: new Date(),
        },
      });
      const space = await prisma.space.create({
        data: { id: `space-${id}`, organizationId: id, name: "Space" },
      });
      await prisma.member.create({
        data: {
          id: `m-${id}`,
          organizationId: id,
          userId: id,
          role: "owner",
          createdAt: new Date(),
        },
      });
      await prisma.spaceMember.create({
        data: {
          id: `sm-${id}`,
          organizationId: id,
          spaceId: space.id,
          userId: id,
          role: "owner",
          createdAt: new Date(),
        },
      });
      const bot = await prisma.bot.create({
        data: {
          id: `bot-${id}`,
          spaceId: space.id,
          userId: id,
          name: "Builder",
          color: "#222222",
          instructions: "",
        },
      });
      const thread = await prisma.thread.create({
        data: {
          id: `thread-${id}`,
          spaceId: space.id,
          userId: id,
          botId: bot.id,
        },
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
        userId: id,
        spaceId: space.id,
        botId: bot.id,
        threadId: thread.id,
        enqueued,
        deps: { prisma, jobs, events, notifications },
      };
    }

    it("delivers due timer wakes with CAS clear, preserves in-flight wakeKey for incoming events, and batches events after settlement", async () => {
      const t = await setup();
      const t0 = new Date("2026-12-06T12:00:00.000Z");
      const added = await addHoldingFromTool(
        { prisma, now: () => t0 },
        {
          spaceId: t.spaceId,
          botId: t.botId,
          userId: t.userId,
          title: "Watch PR #42",
          next: { afterMinutes: 10, note: "check CI" },
        },
      );
      expect("item" in added).toBe(true);
      if (!("item" in added)) return;
      const holdingId = added.item.id;

      // Due at t0 + 10m -> creates holding run and clears nextWakeAt in the same transaction.
      const tDue = new Date("2026-12-06T12:10:00.000Z");
      expect(await processHoldingWake(t.deps, holdingId, tDue)).toBe("acted");
      const afterWake = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(afterWake.nextWakeAt).toBeNull();
      expect(afterWake.wakeKey).toBe(`timer:${tDue.toISOString()}`);
      expect(afterWake.wakeRunId).toBeTruthy();

      // While wakeRunId is still running, a new event arrives: wakeKey must NOT be overwritten.
      await prisma.holdingEvent.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          holdingId,
          key: "gh:acme/demo#42:checks:abc:success",
          facts: { summary: "checks completed: success" },
        },
      });
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:10:30.000Z")),
      ).toBe("acted");
      const duringRun = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(duringRun.wakeKey).toBe(`timer:${tDue.toISOString()}`);

      // Mark the timer run completed -> settlement clears wakeKey without swallowing the new event.
      await prisma.run.update({
        where: { id: afterWake.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:11:00.000Z") },
      });
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:11:05.000Z")),
      ).toBe("acted");
      const settled = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(settled.wakeKey).toBeNull();

      // Next pass picks up the queued event and claims it for the new event wake run.
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:11:10.000Z")),
      ).toBe("acted");
      const eventWake = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } });
      expect(eventWake.wakeKey).toMatch(/^events:/);
      expect(eventWake.wakeRunId).toBeTruthy();
      const claimedEvent = await prisma.holdingEvent.findFirstOrThrow({ where: { holdingId } });
      expect(claimedEvent.claimedRunId).toBe(eventWake.wakeRunId);
      expect(claimedEvent.deliveredRunId).toBeNull();

      // Complete the event wake run -> deliveredRunId is finally populated.
      await prisma.run.update({
        where: { id: eventWake.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:11:30.000Z") },
      });
      expect(
        await processHoldingWake(t.deps, holdingId, new Date("2026-12-06T12:11:35.000Z")),
      ).toBe("acted");
      const deliveredEvent = await prisma.holdingEvent.findFirstOrThrow({ where: { holdingId } });
      expect(deliveredEvent.deliveredRunId).toBe(eventWake.wakeRunId);
    });

    it("retries failed wakes with backoff up to the attempt cap, then notifies owner once", async () => {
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
      const notices = await prisma.message.findMany({
        where: { threadId: t.threadId, role: "bot" },
      });
      expect(notices).toHaveLength(1);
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

      // Run 1 finishes without setting next -> settle delivery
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

      // Run 2 finishes without setting next -> settle delivery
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
      const totalRuns = await prisma.run.count({ where: { holdingId: holding.id } });
      expect(totalRuns).toBe(2);
      expect(t.deps.notifications.send).toHaveBeenCalledTimes(1);

      // Subsequent passes do nothing.
      expect(
        await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:15:00.000Z")),
      ).toBe("idle");
    });

    it("claims only the 20 events shown in a wake prompt and delivers the overflow on the next wake", async () => {
      const t = await setup();
      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Busy PR",
          status: "open",
        },
      });
      await prisma.holdingEvent.createMany({
        data: Array.from({ length: 25 }, (_, index) => ({
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          holdingId: holding.id,
          key: `ev-${String(index).padStart(2, "0")}`,
          facts: { summary: `event ${index}` },
          createdAt: new Date(Date.UTC(2026, 11, 6, 12, 0, index)),
        })),
      });

      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:01:00.000Z"));
      const first = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(first.wakeRunId).toBeTruthy();

      // Complete first wake -> only the 20 claimed events settle as delivered.
      await prisma.run.update({
        where: { id: first.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:01:10.000Z") },
      });
      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:01:15.000Z"));

      const remainingAfterFirst = await prisma.holdingEvent.count({
        where: { holdingId: holding.id, deliveredRunId: null },
      });
      expect(remainingAfterFirst).toBe(5);

      // Next wake delivers the remaining 5 events cleanly.
      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:01:20.000Z"));
      const second = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(second.wakeRunId).toBeTruthy();
      expect(second.wakeRunId).not.toBe(first.wakeRunId);

      await prisma.run.update({
        where: { id: second.wakeRunId! },
        data: { status: "completed", completedAt: new Date("2026-12-06T12:01:30.000Z") },
      });
      await processHoldingWake(t.deps, holding.id, new Date("2026-12-06T12:01:35.000Z"));

      expect(
        await prisma.holdingEvent.count({
          where: { holdingId: holding.id, deliveredRunId: null },
        }),
      ).toBe(0);
    });

    it("does not restart an exhausted event wake or repost stall notices on subsequent passes", async () => {
      const t = await setup();
      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          title: "Event retry exhaustion",
          status: "open",
        },
      });
      await prisma.holdingEvent.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          botId: t.botId,
          holdingId: holding.id,
          key: "pr:checks:1",
          facts: { summary: "checks failed" },
        },
      });

      let clock = new Date("2026-12-06T12:00:00.000Z");
      await processHoldingWake(t.deps, holding.id, clock);

      for (let attempt = 1; attempt <= WAKE_MAX_ATTEMPTS; attempt += 1) {
        const current = await prisma.scratchpadItem.findUniqueOrThrow({
          where: { id: holding.id },
        });
        expect(current.wakeAttempts).toBe(attempt);
        const failedAt = new Date(clock.getTime() + 1_000);
        await prisma.run.update({
          where: { id: current.wakeRunId! },
          data: { status: "failed", completedAt: failedAt },
        });
        clock = new Date(failedAt.getTime() + wakeRetryDelayMs(attempt) + 1_000);
        await processHoldingWake(t.deps, holding.id, clock);
      }

      const stalled = await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } });
      expect(stalled.attentionAt).not.toBeNull();
      expect(stalled.wakeKey).toBeNull();

      // Next reconcile pass must NOT restart retries or repost stall notice.
      clock = new Date(clock.getTime() + 5 * 60_000);
      expect(await reconcileHoldings(t.deps, clock)).toBe(0);
      expect(await prisma.run.count({ where: { holdingId: holding.id } })).toBe(4);
      expect(await prisma.message.count({ where: { threadId: t.threadId, role: "bot" } })).toBe(1);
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

      // If recipient finishes the handoff wake without setting nextWakeAt, reconciler catches it after 2m grace.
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
  },
);
