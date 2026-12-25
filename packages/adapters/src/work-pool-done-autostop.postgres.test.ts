import { randomUUID } from "node:crypto";
import {
  claimRoutineRetry,
  createDb,
  createThreadEvents,
  hasActiveWorkPoolObservationGrant,
  runAsSystem,
} from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processHoldingWake } from "./holding-reconciler.js";
import { reconcileWorkPoolAssignments } from "./work-pool-assignment-wakes.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolAssignmentCard, WorkPoolBoardItemState } from "./work-pool-provider.js";

const databaseUrl = process.env.DATABASE_URL;

describe("work pool observation grant validation", () => {
  it("accepts active grants and rejects missing, malformed, expired, or revoked grants", () => {
    const now = new Date("2030-01-01T12:00:00.000Z");
    expect(hasActiveWorkPoolObservationGrant(null, now)).toBe(false);
    expect(hasActiveWorkPoolObservationGrant({ purpose: "" }, now)).toBe(false);
    expect(hasActiveWorkPoolObservationGrant({ purpose: "Watch", extra: true }, now)).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Watch", expiresAt: "2030-01-02T00:00:00" },
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Watch", expiresAt: "2030-01-02T00:00:00.000Z" },
        new Date(Number.NaN),
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Monitor post-merge metrics", expiresAt: "2030-01-02T00:00:00.000Z" },
        now,
      ),
    ).toBe(true);
    expect(
      hasActiveWorkPoolObservationGrant(
        { purpose: "Expired watch", expiresAt: "2030-01-01T11:59:59.000Z" },
        now,
      ),
    ).toBe(false);
    expect(
      hasActiveWorkPoolObservationGrant(
        {
          purpose: "Revoked watch",
          expiresAt: "2030-01-02T00:00:00.000Z",
          revokedAt: "2030-01-01T10:00:00.000Z",
        },
        now,
      ),
    ).toBe(false);
  });
});

describe.skipIf(process.env.VERIFY_DATABASE !== "1" || !databaseUrl)(
  "work pool terminal auto-stop & reopen (Postgres)",
  () => {
    let db: ReturnType<typeof createDb>;
    let organizationId: string;
    let spaceId: string;
    let userId: string;
    let botId: string;
    let threadId: string;
    let config: ReturnType<typeof parseWorkPoolConfig>;
    let assignments: WorkPoolAssignmentCard[];
    let itemStates: WorkPoolBoardItemState[];
    const poolId = "fixture/1";
    const itemId = "card-done-1";
    const jobs = {
      enqueue: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    beforeEach(async () => {
      jobs.enqueue.mockClear();
      jobs.cancel.mockClear();
      assignments = [];
      itemStates = [];
      db = createDb(databaseUrl!);
      organizationId = randomUUID();
      spaceId = randomUUID();
      userId = randomUUID();
      config = parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
        assignmentWakesEnabled: true,
      });

      await runAsSystem("seed done auto-stop fixture", async () => {
        const { prisma } = db;
        await prisma.user.create({
          data: { id: userId, name: "Owner", email: `${userId}@example.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, name: "Org", slug: organizationId, createdAt: new Date() },
        });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), organizationId, spaceId, userId, createdAt: new Date() },
        });
        const bot = await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name: "Coding",
            color: "slate",
            thread: { create: { spaceId, userId } },
          },
          include: { thread: { select: { id: true } } },
        });
        botId = bot.id;
        threadId = bot.thread!.id;
      });
    });

    afterEach(async () => {
      try {
        await runAsSystem("clean done auto-stop fixture", async () => {
          await db.prisma.organization.deleteMany({ where: { id: organizationId } });
          await db.prisma.user.deleteMany({ where: { id: userId } });
        });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    });

    const scan = () =>
      reconcileWorkPoolAssignments(
        {
          config,
          prisma: db.prisma,
          jobs,
          provider: {
            listAssignments: async () => ({ projectId: "proj-1", assignments, itemStates }),
          },
        },
        new AbortController().signal,
      );

    it("auto-pauses routines and closes holdings on confirmed done, respects active grants, and resumes only auto-stopped items on reopen", async () => {
      const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      const past = new Date(Date.now() - 60_000).toISOString();

      const seeded = await runAsSystem("seed bound routines and holdings", async () => {
        const { prisma } = db;
        const baseRoutine = {
          spaceId,
          botId,
          userId,
          threadId,
          crons: ["0 * * * *"],
          timezone: "UTC",
          prompt: "Check PR status",
          workPoolPoolId: poolId,
          workPoolItemId: itemId,
        };
        const ungrantedRoutine = await prisma.routine.create({
          data: { ...baseRoutine, name: "Ungranted", active: true, nextRunAt: new Date() },
        });
        const grantedRoutine = await prisma.routine.create({
          data: {
            ...baseRoutine,
            name: "Granted",
            active: true,
            nextRunAt: new Date(),
            workPoolObservationGrant: { purpose: "Watch canary for 24h", expiresAt: future },
          },
        });
        const expiredGrantRoutine = await prisma.routine.create({
          data: {
            ...baseRoutine,
            name: "ExpiredGrant",
            active: true,
            nextRunAt: new Date(),
            workPoolObservationGrant: { purpose: "Old watch", expiresAt: past },
          },
        });
        const manuallyPausedRoutine = await prisma.routine.create({
          data: { ...baseRoutine, name: "ManualPause", active: false, nextRunAt: null },
        });
        const eventOnlyRoutine = await prisma.routine.create({
          data: { ...baseRoutine, name: "EventOnly", crons: [], active: true, nextRunAt: null },
        });

        const queuedTask = await prisma.task.create({
          data: { spaceId, botId, userId, threadId, status: "queued", prompt: "Queued check" },
        });
        const queuedRun = await prisma.run.create({
          data: {
            spaceId,
            botId,
            userId,
            threadId,
            taskId: queuedTask.id,
            routineId: ungrantedRoutine.id,
            status: "queued",
            trigger: "routine",
          },
        });
        const runningTask = await prisma.task.create({
          data: { spaceId, botId, userId, threadId, status: "running", prompt: "In-flight check" },
        });
        const runningRun = await prisma.run.create({
          data: {
            spaceId,
            botId,
            userId,
            threadId,
            taskId: runningTask.id,
            routineId: ungrantedRoutine.id,
            status: "running",
            trigger: "routine",
          },
        });

        const ungrantedHolding = await prisma.scratchpadItem.create({
          data: {
            spaceId,
            botId,
            userId,
            threadId,
            title: "Track CI",
            status: "open",
            nextWakeAt: new Date(Date.now() + 60_000),
            workPoolPoolId: poolId,
            workPoolItemId: itemId,
          },
        });
        const grantedHolding = await prisma.scratchpadItem.create({
          data: {
            spaceId,
            botId,
            userId,
            threadId,
            title: "Canary watch",
            status: "open",
            nextWakeAt: new Date(Date.now() + 60_000),
            workPoolPoolId: poolId,
            workPoolItemId: itemId,
            workPoolObservationGrant: { purpose: "Owner authorized watch", expiresAt: future },
          },
        });
        const manuallyClosedHolding = await prisma.scratchpadItem.create({
          data: {
            spaceId,
            botId,
            userId,
            threadId,
            title: "Already closed",
            status: "done",
            closedOutcome: "done",
            workPoolPoolId: poolId,
            workPoolItemId: itemId,
          },
        });

        return {
          ungrantedRoutine,
          grantedRoutine,
          expiredGrantRoutine,
          manuallyPausedRoutine,
          eventOnlyRoutine,
          queuedRun,
          runningRun,
          ungrantedHolding,
          grantedHolding,
          manuallyClosedHolding,
        };
      });

      // 1. Card transitions to Done -> auto-pause/auto-close ungranted & expired-grant items.
      itemStates = [
        {
          itemId,
          stage: config.stages.done,
          stageVersion: "stage:done",
          owner: "Coding",
          ownerVersion: "owner:v1",
          isTerminal: true,
        },
      ];
      await scan();

      const afterDone = await runAsSystem("inspect after done", async () => ({
        routines: Object.fromEntries(
          (await db.prisma.routine.findMany({ where: { spaceId } })).map((r) => [r.id, r]),
        ),
        holdings: Object.fromEntries(
          (await db.prisma.scratchpadItem.findMany({ where: { spaceId } })).map((h) => [h.id, h]),
        ),
        queuedRun: await db.prisma.run.findUniqueOrThrow({ where: { id: seeded.queuedRun.id } }),
        runningRun: await db.prisma.run.findUniqueOrThrow({ where: { id: seeded.runningRun.id } }),
      }));

      expect(afterDone.routines[seeded.ungrantedRoutine.id]?.active).toBe(false);
      expect(afterDone.routines[seeded.ungrantedRoutine.id]?.workPoolAutoPausedAt).not.toBeNull();
      expect(afterDone.routines[seeded.expiredGrantRoutine.id]?.active).toBe(false);
      expect(afterDone.routines[seeded.grantedRoutine.id]?.active).toBe(true);
      expect(afterDone.routines[seeded.manuallyPausedRoutine.id]?.active).toBe(false);
      expect(afterDone.routines[seeded.manuallyPausedRoutine.id]?.workPoolAutoPausedAt).toBeNull();
      expect(afterDone.routines[seeded.eventOnlyRoutine.id]?.active).toBe(false);
      expect(afterDone.routines[seeded.eventOnlyRoutine.id]?.workPoolAutoPausedAt).not.toBeNull();
      expect(afterDone.queuedRun.status).toBe("cancelled");
      expect(afterDone.queuedRun.error).toBe("work_pool_done");
      expect(afterDone.runningRun.status).toBe("running");

      expect(afterDone.holdings[seeded.ungrantedHolding.id]).toMatchObject({
        status: "done",
        closedOutcome: "work_pool_done",
      });
      expect(afterDone.holdings[seeded.ungrantedHolding.id]?.workPoolAutoClosedAt).not.toBeNull();
      expect(afterDone.holdings[seeded.grantedHolding.id]?.status).toBe("open");
      expect(afterDone.holdings[seeded.manuallyClosedHolding.id]).toMatchObject({
        status: "done",
        closedOutcome: "done",
        workPoolAutoClosedAt: null,
      });
      const cancelledTask = await runAsSystem("read cancelled queued task", () =>
        db.prisma.task.findUniqueOrThrow({ where: { id: afterDone.queuedRun.taskId } }),
      );
      expect(cancelledTask.status).toBe("cancelled");

      // 2. Card reopens (isTerminal: true -> false) -> resume ONLY auto-paused/auto-closed items.
      itemStates = [
        {
          itemId,
          stage: config.stages.development,
          stageVersion: "stage:reopened",
          owner: "Coding",
          ownerVersion: "owner:v2",
          isTerminal: false,
        },
      ];
      await scan();

      const afterReopen = await runAsSystem("inspect after reopen", async () => ({
        routines: Object.fromEntries(
          (await db.prisma.routine.findMany({ where: { spaceId } })).map((r) => [r.id, r]),
        ),
        holdings: Object.fromEntries(
          (await db.prisma.scratchpadItem.findMany({ where: { spaceId } })).map((h) => [h.id, h]),
        ),
      }));

      expect(afterReopen.routines[seeded.ungrantedRoutine.id]?.active).toBe(true);
      expect(afterReopen.routines[seeded.ungrantedRoutine.id]?.workPoolAutoPausedAt).toBeNull();
      expect(afterReopen.routines[seeded.ungrantedRoutine.id]?.nextRunAt).not.toBeNull();
      expect(afterReopen.routines[seeded.manuallyPausedRoutine.id]?.active).toBe(false);
      expect(afterReopen.routines[seeded.eventOnlyRoutine.id]?.active).toBe(true);
      expect(afterReopen.routines[seeded.eventOnlyRoutine.id]?.workPoolAutoPausedAt).toBeNull();
      expect(afterReopen.routines[seeded.eventOnlyRoutine.id]?.nextRunAt).toBeNull();
      expect(afterReopen.holdings[seeded.ungrantedHolding.id]).toMatchObject({
        status: "open",
        closedOutcome: null,
        workPoolAutoClosedAt: null,
      });
      expect(afterReopen.holdings[seeded.manuallyClosedHolding.id]).toMatchObject({
        status: "done",
        closedOutcome: "done",
      });
    });

    it("enforces Layer 2 terminal guards in processHoldingWake and claimRoutineRetry", async () => {
      const { holdingId, failedRunId, routineId } = await runAsSystem(
        "seed Layer 2 terminal state",
        async () => {
          await db.prisma.workPoolItemState.create({
            data: {
              spaceId,
              poolId,
              itemId,
              stage: config.stages.done,
              isTerminal: true,
            },
          });
          const holding = await db.prisma.scratchpadItem.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              title: "Stale holding wake",
              status: "open",
              nextWakeAt: new Date(Date.now() - 5_000),
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
            },
          });
          const routine = await db.prisma.routine.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              name: "Retryable routine",
              prompt: "Check CI",
              crons: ["0 * * * *"],
              timezone: "UTC",
              active: true,
              nextRunAt: new Date(Date.now() + 60 * 60_000),
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
            },
          });
          const task = await db.prisma.task.create({
            data: { spaceId, botId, userId, threadId, status: "failed", prompt: "Check CI" },
          });
          const failedRun = await db.prisma.run.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              taskId: task.id,
              routineId: routine.id,
              status: "failed",
              trigger: "routine",
              routineRetryAt: new Date(Date.now() - 5_000),
            },
          });
          await db.prisma.routine.update({
            where: { id: routine.id },
            data: { latestRunId: failedRun.id },
          });
          return { holdingId: holding.id, failedRunId: failedRun.id, routineId: routine.id };
        },
      );

      // processHoldingWake must close the holding and queue ZERO runs.
      const events = createThreadEvents(db.prisma);
      await runAsSystem("run processHoldingWake", () =>
        processHoldingWake({ prisma: db.prisma, jobs, events }, holdingId, new Date()),
      );
      const holdingAfter = await runAsSystem("read holding after guard", () =>
        db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holdingId } }),
      );
      expect(holdingAfter).toMatchObject({ status: "done", closedOutcome: "work_pool_done" });
      expect(jobs.enqueue).not.toHaveBeenCalled();

      // claimRoutineRetry must discard retry and auto-pause the routine.
      const claimed = await runAsSystem("run claimRoutineRetry", () =>
        claimRoutineRetry(db.prisma, failedRunId, new Date()),
      );
      expect(claimed).toBeNull();
      const routineAfter = await runAsSystem("read routine after guard", () =>
        db.prisma.routine.findUniqueOrThrow({ where: { id: routineId } }),
      );
      expect(routineAfter.active).toBe(false);
      expect(routineAfter.workPoolAutoPausedAt).not.toBeNull();
      expect(routineAfter.latestRunId).toBeNull();
    });

    it("propagates workPoolPoolId and workPoolItemId on routine retries and reconciles bound follow-ups even when assignmentWakesEnabled is false", async () => {
      const { failedRunId, boundHoldingId } = await runAsSystem(
        "seed non-terminal retry and disabled-wake holding",
        async () => {
          await db.prisma.workPoolItemState.create({
            data: { spaceId, poolId, itemId, stage: config.stages.development, isTerminal: false },
          });
          const routine = await db.prisma.routine.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              name: "Active work-pool routine",
              prompt: "Check PR",
              crons: ["0 * * * *"],
              timezone: "UTC",
              active: true,
              nextRunAt: new Date(Date.now() + 60 * 60_000),
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
            },
          });
          const task = await db.prisma.task.create({
            data: { spaceId, botId, userId, threadId, status: "failed", prompt: "Check PR" },
          });
          const failedRun = await db.prisma.run.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              taskId: task.id,
              routineId: routine.id,
              status: "failed",
              trigger: "routine",
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
              routineRetryAt: new Date(Date.now() - 5_000),
            },
          });
          await db.prisma.routine.update({
            where: { id: routine.id },
            data: { latestRunId: failedRun.id },
          });
          const holding = await db.prisma.scratchpadItem.create({
            data: {
              spaceId,
              botId,
              userId,
              threadId,
              title: "Follow-up holding with wakes disabled",
              status: "open",
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
            },
          });
          return { failedRunId: failedRun.id, boundHoldingId: holding.id };
        },
      );

      // Retry child run must inherit workPoolPoolId & workPoolItemId from source run.
      const claimed = await runAsSystem("claim retry on active card", () =>
        claimRoutineRetry(db.prisma, failedRunId, new Date()),
      );
      expect(claimed?.runId).toBeTruthy();
      const childRun = await runAsSystem("read retry child run", () =>
        db.prisma.run.findUniqueOrThrow({ where: { id: claimed!.runId! } }),
      );
      expect(childRun).toMatchObject({ workPoolPoolId: poolId, workPoolItemId: itemId });

      // With assignmentWakesEnabled=false, bound follow-ups STILL auto-close on terminal scan.
      const disabledConfig = parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
      });
      await reconcileWorkPoolAssignments(
        {
          config: disabledConfig,
          prisma: db.prisma,
          jobs,
          provider: {
            listAssignments: async () => ({
              projectId: "proj-1",
              assignments: [],
              itemStates: [
                { itemId, stage: config.stages.done, owner: "Coding", isTerminal: true },
              ],
            }),
          },
        },
        new AbortController().signal,
      );
      const closedHolding = await runAsSystem("read disabled-mode closed holding", () =>
        db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: boundHoldingId } }),
      );
      expect(closedHolding).toMatchObject({ status: "done", closedOutcome: "work_pool_done" });
    });
  },
);
