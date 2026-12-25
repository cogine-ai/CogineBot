import { randomUUID } from "node:crypto";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubWorkPool } from "./github-work-pool.js";
import { createJobReconciler } from "./job-reconciler.js";
import { createWorkPoolTools } from "./work-pool.js";
import { reconcileWorkPoolAssignments } from "./work-pool-assignment-wakes.js";
import { workPoolCommentHandoffFixture } from "./work-pool-comment-handoff-fixture.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolAssignmentCard } from "./work-pool-provider.js";

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(process.env.VERIFY_DATABASE !== "1" || !databaseUrl)(
  "durable work pool assignment wakes",
  () => {
    let db: ReturnType<typeof createDb>;
    let spaceId: string;
    let outsideSpaceId: string;
    let userId: string;
    let organizationId: string;
    let botA: string;
    let botB: string;
    let config: ReturnType<typeof parseWorkPoolConfig>;
    let assignments: WorkPoolAssignmentCard[];
    const projectId = "fixture-project";
    const listAssignments = vi.fn(async () => ({ projectId, assignments }));
    const jobs = { enqueue: vi.fn(async () => {}), close: vi.fn(), cancel: vi.fn() };

    const card = (owner: string, number = 1) => ({
      itemId: `card-${number}`,
      owner,
      url: `https://github.com/fixture/repo/issues/${number}`,
    });

    const scan = (prisma = db.prisma, settings = config) =>
      reconcileWorkPoolAssignments(
        { prisma, config: settings, provider: { listAssignments }, jobs },
        new AbortController().signal,
      );
    const runs = () =>
      runAsSystem("read fixture wakes", () =>
        db.prisma.run.findMany({
          where: { spaceId, trigger: WORK_POOL_ASSIGNMENT_TRIGGER },
          include: { task: { select: { prompt: true } } },
        }),
      );
    const wakes = () =>
      runAsSystem("read fixture receipts", () =>
        db.prisma.workPoolAssignmentWake.count({ where: { spaceId } }),
      );

    beforeEach(async () => {
      listAssignments.mockClear();
      jobs.enqueue.mockClear();
      assignments = [];
      db = createDb(databaseUrl!);
      spaceId = randomUUID();
      outsideSpaceId = randomUUID();
      userId = randomUUID();
      organizationId = randomUUID();
      config = parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
        intervalSeconds: 1,
        assignmentWakesEnabled: true,
      });
      await runAsSystem("seed assignment fixture", async () => {
        const { prisma } = db;
        await prisma.user.create({
          data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
        });
        await prisma.organization.create({
          data: {
            id: organizationId,
            name: "Fixture",
            slug: organizationId,
            createdAt: new Date(),
          },
        });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
        });
        for (const id of [spaceId, outsideSpaceId]) {
          await prisma.space.create({ data: { id, organizationId, name: "Fixture" } });
          await prisma.spaceMember.create({
            data: { id: randomUUID(), organizationId, spaceId: id, userId, createdAt: new Date() },
          });
        }
        botA = (await createBot("Coding", spaceId)).id;
        botB = (await createBot("Review", spaceId)).id;
        await createBot("Coding", outsideSpaceId);
        await createBot("Outside", outsideSpaceId);
      });
    });

    function createBot(name: string, targetSpace: string, archivedAt?: Date) {
      return db.prisma.bot.create({
        data: {
          spaceId: targetSpace,
          userId,
          name,
          color: "slate",
          archivedAt,
          thread: { create: { spaceId: targetSpace, userId } },
        },
      });
    }

    afterEach(async () => {
      try {
        await runAsSystem("remove assignment fixture", async () => {
          await db.prisma.organization.deleteMany({ where: { id: organizationId } });
          await db.prisma.user.deleteMany({ where: { id: userId } });
        });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    });

    it("handles first assignment, concurrent scans, restarts, reassignment, and A → B → A", async () => {
      assignments = [card(""), card("Human", 2), card("Outside", 3)];
      await scan();
      expect(await runs()).toEqual([]);
      expect(jobs.enqueue).not.toHaveBeenCalled();

      assignments = [card("Coding")];
      const restarted = createDb(databaseUrl!);
      try {
        await Promise.all([scan(), scan(restarted.prisma)]);
        const [first] = await runs();
        expect(first).toMatchObject({ botId: botA, status: "queued" });
        expect(first?.task.prompt).toContain(card("Coding").url);
        expect(jobs.enqueue).toHaveBeenCalledTimes(1);
        await scan(restarted.prisma);
        expect(jobs.enqueue).toHaveBeenCalledTimes(1);

        assignments = [card("Review")];
        await scan(restarted.prisma);
        assignments = [card("Coding")];
        await scan();
        expect((await runs()).map((run) => run.botId).sort()).toEqual([botA, botB].sort());
        expect(jobs.enqueue).toHaveBeenCalledTimes(2);
        expect(await wakes()).toBe(2);
      } finally {
        await restarted.prisma.$disconnect();
        await restarted.pool.end();
      }
    });

    it.each(["denied", "unconfirmed"] as const)(
      "wakes the next assignee on the first scan after a %s comment",
      async (outcome) => {
        const { prisma } = db;
        const fixture = workPoolCommentHandoffFixture(config, outcome);
        const provider = new GitHubWorkPool(config, "fixture-token", fixture.fetch);
        const signal = new AbortController().signal;
        const scanBoard = () =>
          reconcileWorkPoolAssignments({ config, prisma, provider, jobs }, signal);

        await scanBoard();
        expect(await runs()).toMatchObject([{ botId: botA }]);
        expect(jobs.enqueue).toHaveBeenCalledTimes(1);

        const run = await runAsSystem("seed the active comment run", async () => {
          const bot = await prisma.bot.findUniqueOrThrow({
            where: { id: botA },
            include: { thread: { select: { id: true } } },
          });
          const target = { spaceId, userId, botId: botA, threadId: bot.thread!.id };
          const task = await prisma.task.create({
            data: { ...target, status: "running", prompt: "Leave a handoff comment" },
          });
          const saved = await prisma.run.create({
            data: {
              ...target,
              taskId: task.id,
              status: "running",
              trigger: "user",
              origin: "human",
              leaseOwner: "fixture-worker",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          return {
            ...target,
            id: saved.id,
            taskId: task.id,
            trigger: "user",
            workerId: "fixture-worker",
            fence: 1,
          };
        });
        const tools = createWorkPoolTools({
          config,
          provider,
          prisma,
          events: createThreadEvents(prisma),
        });
        const comment = () =>
          tools.tool(run, "work_pool_comment", {
            itemId: fixture.itemId,
            body: "Ready for review.",
          });
        const pendingWrites = () =>
          runAsSystem("read the comment journal", () =>
            prisma.workPoolCommentWrite.count({
              where: { runId: run.id, subjectId: fixture.subjectId, state: "pending" },
            }),
          );

        expect(await comment()).toMatchObject(
          outcome === "denied"
            ? { status: "not_sent", error: expect.stringMatching(/denied permission to comment/i) }
            : { status: "needs_verification", error: expect.stringMatching(/original target/i) },
        );
        const expectedPending = outcome === "unconfirmed" ? 1 : 0;
        expect(await pendingWrites()).toBe(expectedPending);
        expect(fixture.commentRequests).toEqual([fixture.subjectId]);
        expect(fixture.receiptRequests).toEqual(
          outcome === "unconfirmed" ? [fixture.subjectId] : [],
        );

        const beforeMove = await provider.read(fixture.itemId, signal);
        expect(beforeMove).toMatchObject({ stage: config.stages.development, owner: "Coding" });
        const moved = await provider.setStage(
          fixture.itemId,
          config.stages.review,
          { expected: beforeMove!, check: async () => {} },
          signal,
        );
        expect(moved).toMatchObject({ stage: config.stages.review, owner: "Coding" });
        await scanBoard();
        expect(jobs.enqueue).toHaveBeenCalledTimes(1);

        const reassigned = await provider.setOwner(
          fixture.itemId,
          "Review",
          { expected: moved, check: async () => {} },
          signal,
        );
        expect(reassigned).toMatchObject({ stage: config.stages.review, owner: "Review" });
        expect(await provider.read(fixture.itemId, signal)).toMatchObject({
          stage: config.stages.review,
          owner: "Review",
        });
        expect(await pendingWrites()).toBe(expectedPending);
        await scanBoard();
        const newOwnerWakes = (await runs()).filter((wake) => wake.botId === botB);
        expect(newOwnerWakes).toMatchObject([
          { botId: botB, task: { prompt: expect.stringContaining(fixture.url) } },
        ]);
        expect(jobs.enqueue).toHaveBeenLastCalledWith(
          expect.objectContaining({
            name: "run.continue",
            payload: { runId: newOwnerWakes[0]!.id },
          }),
        );
        await scanBoard();
        expect(await pendingWrites()).toBe(expectedPending);
        expect(await runs()).toHaveLength(2);
        expect(await wakes()).toBe(2);
        expect(jobs.enqueue).toHaveBeenCalledTimes(2);
        expect(fixture.assignmentReads).toEqual(["Coding", "Coding", "Review", "Review"]);

        if (outcome === "unconfirmed") {
          expect(await comment()).toMatchObject({ status: "needs_verification" });
          fixture.revealReceipt();
          expect(await comment()).toMatchObject({ commented: true });
          expect(await pendingWrites()).toBe(0);
          expect(fixture.receiptRequests).toEqual(Array(3).fill(fixture.subjectId));
        }
        expect(fixture.commentRequests).toEqual([fixture.subjectId]);
        expect(fixture.postedComments).toHaveLength(expectedPending);
      },
    );

    it("waits for an unambiguous active Bot name", async () => {
      const duplicate = await runAsSystem("seed ambiguous fixture", async () => {
        await createBot("Archived", spaceId, new Date());
        return createBot("Coding", spaceId);
      });
      assignments = [card("Coding"), card("Archived", 2)];
      await scan();
      expect(await wakes()).toBe(0);
      await runAsSystem("archive duplicate fixture", () =>
        db.prisma.bot.update({
          where: { id: duplicate.id },
          data: { archivedAt: new Date() },
        }),
      );
      await scan();
      expect((await runs()).map((run) => run.botId)).toEqual([botA]);
    });

    it("writes nothing on read failure and rolls back a receipt if its run cannot be created", async () => {
      assignments = [card("Coding")];
      listAssignments.mockRejectedValueOnce(new Error("board unavailable"));
      await expect(scan()).rejects.toMatchObject({
        stage: "list_assignments",
        cause: expect.objectContaining({ message: "board unavailable" }),
      });
      expect(await wakes()).toBe(0);
      expect(jobs.enqueue).not.toHaveBeenCalled();

      const failing = db.prisma.$extends({
        query: {
          run: {
            create: async () => {
              throw new Error("run insert unavailable");
            },
          },
        },
      });
      await scan(failing as PrismaClient);
      expect(await wakes()).toBe(0);
      expect(await runs()).toEqual([]);
      expect(
        await runAsSystem("check fixture tasks", () =>
          db.prisma.task.count({ where: { spaceId } }),
        ),
      ).toBe(0);
      expect(jobs.enqueue).not.toHaveBeenCalled();

      await scan();
      expect(await wakes()).toBe(1);
      expect(await runs()).toHaveLength(1);
      expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    });

    it("recovers a committed run after job publication fails", async () => {
      assignments = [card("Coding")];
      jobs.enqueue.mockRejectedValueOnce(new Error("publisher unavailable"));
      await scan();
      const [run] = await runs();
      expect(run?.status).toBe("queued");
      expect(await wakes()).toBe(1);

      await scan();
      expect(jobs.enqueue).toHaveBeenCalledTimes(1);
      await runAsSystem("recover queued fixture run", () =>
        createJobReconciler({ prisma: db.prisma, jobs }).reconcileOnce(),
      );
      expect(jobs.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "run.continue",
          payload: { runId: run?.id },
          keepExisting: true,
        }),
      );
      expect(await runs()).toHaveLength(1);
    });

    it("requires opt-in to scan a populated board and can queue all existing eligible pairs on first enable", async () => {
      assignments = Array.from({ length: 350 }, (_, index) => card("Coding", index + 1));
      const disabled = parseWorkPoolConfig({ organization: "fixture", projectNumber: 1, spaceId });
      await scan(db.prisma, disabled);
      expect(listAssignments).not.toHaveBeenCalled();
      expect(await wakes()).toBe(0);

      await scan();
      await scan();
      expect(await wakes()).toBe(350);
      expect(await runs()).toHaveLength(350);
      expect(jobs.enqueue).toHaveBeenCalledTimes(350);
    });

    it("re-wakes on versioned bounce-back A(v1) -> B(v2) -> A(v3) without double-waking on stage-only edits", async () => {
      const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      assignments = [
        {
          ...card("Coding"),
          stage: config.stages.development,
          stageVersion: "stage:t1",
          ownerVersion: "owner:t1",
        },
      ];
      await scan();
      expect(await runs()).toMatchObject([
        {
          botId: botA,
          workPoolPoolId: poolId,
          workPoolItemId: "card-1",
        },
      ]);
      expect(jobs.enqueue).toHaveBeenCalledTimes(1);

      // Moving stage while ownerVersion is unchanged must NOT double-wake Coding.
      assignments = [
        {
          ...card("Coding"),
          stage: config.stages.review,
          stageVersion: "stage:t2",
          ownerVersion: "owner:t1",
        },
      ];
      await scan();
      expect(await runs()).toHaveLength(1);
      expect(jobs.enqueue).toHaveBeenCalledTimes(1);

      // Hand off to Review at v2.
      assignments = [
        {
          ...card("Review"),
          stage: config.stages.review,
          stageVersion: "stage:t2",
          ownerVersion: "owner:t2",
        },
      ];
      await scan();
      expect(await runs()).toHaveLength(2);
      expect(jobs.enqueue).toHaveBeenCalledTimes(2);

      // Bounce back to Coding at v3 -> must create a fresh wake run with a new clientNonce.
      assignments = [
        {
          ...card("Coding"),
          stage: config.stages.development,
          stageVersion: "stage:t3",
          ownerVersion: "owner:t3",
        },
      ];
      await scan();
      await scan();
      const allRuns = await runs();
      expect(allRuns).toHaveLength(3);
      expect(allRuns.filter((run) => run.botId === botA)).toHaveLength(2);
      expect(new Set(allRuns.map((run) => run.clientNonce)).size).toBe(3);
      expect(await wakes()).toBe(3);
      expect(jobs.enqueue).toHaveBeenCalledTimes(3);
    });

    it("adopts pre-upgrade legacy wakes without a deploy wake storm while still waking later bounce-backs", async () => {
      await runAsSystem("seed pre-upgrade legacy wakes", () =>
        db.prisma.workPoolAssignmentWake.createMany({
          data: [
            { spaceId, projectId, itemId: "card-1", botId: botA, assignmentVersion: "legacy" },
            { spaceId, projectId, itemId: "card-2", botId: botA, assignmentVersion: "legacy" },
            { spaceId, projectId, itemId: "card-2", botId: botB, assignmentVersion: "legacy" },
          ],
        }),
      );

      assignments = [
        {
          ...card("Coding", 1),
          stage: config.stages.development,
          stageVersion: "stage:s1",
          ownerVersion: "owner:v1",
        },
        {
          ...card("Review", 2),
          stage: config.stages.review,
          stageVersion: "stage:s2",
          ownerVersion: "owner:v2",
        },
      ];
      await scan();
      expect(await runs()).toEqual([]);
      expect(jobs.enqueue).not.toHaveBeenCalled();

      // Now card-2 bounces back to Coding at v3: card-2 already has a non-legacy row (Review v2),
      // so Coding's pre-upgrade legacy row is NOT adopted and Coding receives a fresh wake.
      assignments = [
        {
          ...card("Coding", 1),
          stage: config.stages.development,
          stageVersion: "stage:s1",
          ownerVersion: "owner:v1",
        },
        {
          ...card("Coding", 2),
          stage: config.stages.development,
          stageVersion: "stage:s3",
          ownerVersion: "owner:v3",
        },
      ];
      await scan();
      expect(await runs()).toMatchObject([{ botId: botA, workPoolItemId: "card-2" }]);
      expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    });

    it("verifies drifted pending comment writes before invalidating and fires >1h stale alerts once across restarts", async () => {
      const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      const warn = vi.spyOn(getLogger(), "warn");
      const notify = vi.fn(async () => {});
      const verifyComment =
        vi.fn<
          (
            subjectId: string,
            marker: string,
            signal: AbortSignal,
          ) => Promise<{ url?: string } | undefined>
        >();

      try {
        const seededRun = await runAsSystem("seed pending comment writes", async () => {
          const bot = await db.prisma.bot.findUniqueOrThrow({
            where: { id: botA },
            include: { thread: { select: { id: true } } },
          });
          const target = { spaceId, userId, botId: botA, threadId: bot.thread!.id };
          const task = await db.prisma.task.create({
            data: { ...target, status: "running", prompt: "Comment fixture" },
          });
          const savedRun = await db.prisma.run.create({
            data: {
              ...target,
              taskId: task.id,
              status: "running",
              trigger: "user",
              origin: "human",
              workPoolItemUrl: "https://github.com/fixture/repo/issues/1",
              leaseOwner: "fixture-worker",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);
          const seventyMinutesAgo = new Date(Date.now() - 70 * 60_000);
          const thirtySecondsAgo = new Date(Date.now() - 30_000);

          await db.prisma.workPoolCommentWrite.createMany({
            data: [
              // 1. Drifted & landed on GitHub -> must become confirmed, NEVER invalidated
              {
                id: "write-landed",
                runId: savedRun.id,
                spaceId,
                poolId,
                itemId: "card-1",
                subjectId: "subj-1",
                marker: "marker-landed",
                state: "pending",
                stageVersion: "stage:old",
                ownerVersion: "owner:old",
                createdAt: fiveMinutesAgo,
                updatedAt: fiveMinutesAgo,
              },
              // 2. Drifted & verified absent -> must become invalidated
              {
                id: "write-absent",
                runId: savedRun.id,
                spaceId,
                poolId,
                itemId: "card-1",
                subjectId: "subj-1",
                marker: "marker-absent",
                state: "pending",
                stageVersion: "stage:old",
                ownerVersion: "owner:old",
                createdAt: fiveMinutesAgo,
                updatedAt: fiveMinutesAgo,
              },
              // 3. Drifted & verify throws -> must stay pending
              {
                id: "write-error",
                runId: savedRun.id,
                spaceId,
                poolId,
                itemId: "card-1",
                subjectId: "subj-1",
                marker: "marker-error",
                state: "pending",
                stageVersion: "stage:old",
                ownerVersion: "owner:old",
                createdAt: fiveMinutesAgo,
                updatedAt: fiveMinutesAgo,
              },
              // 4. Inside 2-minute grace window -> must not even call verifyComment
              {
                id: "write-recent",
                runId: savedRun.id,
                spaceId,
                poolId,
                itemId: "card-1",
                subjectId: "subj-1",
                marker: "marker-recent",
                state: "pending",
                stageVersion: "stage:old",
                ownerVersion: "owner:old",
                createdAt: thirtySecondsAgo,
                updatedAt: thirtySecondsAgo,
              },
              // 5. Undrifted & > 1h old -> must trigger single stale alert + thread notice
              {
                id: "write-stale",
                runId: savedRun.id,
                spaceId,
                poolId,
                itemId: "card-1",
                subjectId: "subj-1",
                marker: "marker-stale",
                state: "pending",
                stageVersion: "stage:new",
                ownerVersion: "owner:new",
                createdAt: seventyMinutesAgo,
                updatedAt: seventyMinutesAgo,
              },
            ],
          });
          return savedRun;
        });

        verifyComment.mockImplementation(async (_subjectId, marker) => {
          if (marker === "marker-landed")
            return { url: "https://github.com/fixture/repo/issues/1#c1" };
          if (marker === "marker-absent") return undefined;
          if (marker === "marker-error") throw new Error("temporary github outage");
          throw new Error(`unexpected verifyComment call for ${marker}`);
        });

        assignments = [
          {
            ...card("Review", 1),
            stage: config.stages.review,
            stageVersion: "stage:new",
            ownerVersion: "owner:new",
          },
        ];

        const runScan = (prisma = db.prisma) =>
          reconcileWorkPoolAssignments(
            {
              prisma,
              config,
              provider: { listAssignments, verifyComment },
              jobs,
              events: { notify },
            },
            new AbortController().signal,
          );

        await runScan();

        const states = await runAsSystem("read comment write states", async () => {
          const rows = await db.prisma.workPoolCommentWrite.findMany({
            where: { runId: seededRun.id },
            orderBy: { id: "asc" },
          });
          return Object.fromEntries(rows.map((row) => [row.id, row]));
        });

        expect(states["write-landed"]?.state).toBe("confirmed");
        expect(states["write-absent"]?.state).toBe("invalidated");
        expect(states["write-absent"]?.invalidatedAt).not.toBeNull();
        expect(states["write-error"]?.state).toBe("pending");
        expect(states["write-recent"]?.state).toBe("pending");
        expect(states["write-stale"]?.state).toBe("pending");
        expect(states["write-stale"]?.staleNotifiedAt).not.toBeNull();
        expect(verifyComment.mock.calls.map(([, marker]) => marker)).toEqual([
          "marker-absent",
          "marker-error",
          "marker-landed",
        ]);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          "work_pool.comment_write_stale",
          expect.objectContaining({ commentWriteId: "write-stale", itemId: "card-1" }),
        );

        // Verify persisted owner-visible Message, Event (thread.message.created), seq, and unread flag.
        const [notifiedThreadId, notifiedSeq] = (notify.mock.calls[0] ?? []) as unknown as [
          string,
          number,
        ];
        const persistedNotice = await runAsSystem("read stale notice event & thread", async () => {
          const thread = await db.prisma.thread.findUniqueOrThrow({
            where: { id: seededRun.threadId },
            select: { unread: true },
          });
          const events = await db.prisma.event.findMany({
            where: { threadId: seededRun.threadId, type: "thread.message.created" },
          });
          const messages = await db.prisma.message.findMany({
            where: { threadId: seededRun.threadId, role: "system" },
          });
          return { thread, events, messages };
        });
        expect(notifiedThreadId).toBe(seededRun.threadId);
        expect(persistedNotice.thread.unread).toBe(true);
        expect(persistedNotice.messages).toHaveLength(1);
        expect(persistedNotice.events).toHaveLength(1);
        expect(persistedNotice.events[0]?.seq).toBe(notifiedSeq);

        // Simulate concurrent scans & restart: >1h stale alert must NOT repeat.
        const restarted = createDb(databaseUrl!);
        try {
          await Promise.all([runScan(), runScan(restarted.prisma)]);
          expect(notify).toHaveBeenCalledTimes(1);
          const staleLogs = warn.mock.calls.filter(
            ([message]) => message === "work_pool.comment_write_stale",
          );
          expect(staleLogs).toHaveLength(1);
        } finally {
          await restarted.prisma.$disconnect();
          await restarted.pool.end();
        }
      } finally {
        warn.mockRestore();
      }
    });

    it("enforces cross-space isolation, concurrent stale-claim atomicity, and missing-card drift rules", async () => {
      const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      const notify = vi.fn(async () => {});
      const verifyComment = vi.fn(async () => undefined);
      const seventyMinutesAgo = new Date(Date.now() - 70 * 60_000);
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000);

      const { outsideWriteId, preMigrationWriteId } = await runAsSystem(
        "seed cross-space and missing-card writes",
        async () => {
          const ownBot = await db.prisma.bot.findUniqueOrThrow({
            where: { id: botA },
            include: { thread: { select: { id: true } } },
          });
          const outsideBot = await db.prisma.bot.findFirstOrThrow({
            where: { spaceId: outsideSpaceId, name: "Coding" },
            include: { thread: { select: { id: true } } },
          });

          const ownTask = await db.prisma.task.create({
            data: {
              spaceId,
              userId,
              botId: ownBot.id,
              threadId: ownBot.thread!.id,
              status: "running",
              prompt: "Own space write",
            },
          });
          const ownRun = await db.prisma.run.create({
            data: {
              spaceId,
              userId,
              botId: ownBot.id,
              threadId: ownBot.thread!.id,
              taskId: ownTask.id,
              status: "running",
              trigger: "user",
              origin: "human",
            },
          });

          const outsideTask = await db.prisma.task.create({
            data: {
              spaceId: outsideSpaceId,
              userId,
              botId: outsideBot.id,
              threadId: outsideBot.thread!.id,
              status: "running",
              prompt: "Outside space write",
            },
          });
          const outsideRun = await db.prisma.run.create({
            data: {
              spaceId: outsideSpaceId,
              userId,
              botId: outsideBot.id,
              threadId: outsideBot.thread!.id,
              taskId: outsideTask.id,
              status: "running",
              trigger: "user",
              origin: "human",
            },
          });

          await db.prisma.workPoolCommentWrite.createMany({
            data: [
              // Same poolId in another space -> Space A must NEVER stamp or alert it.
              {
                id: "write-outside-space",
                runId: outsideRun.id,
                spaceId: outsideSpaceId,
                poolId,
                itemId: "card-outside",
                subjectId: "subj-outside",
                marker: "marker-outside",
                state: "pending",
                stageVersion: "stage:s1",
                ownerVersion: "owner:o1",
                createdAt: seventyMinutesAgo,
                updatedAt: seventyMinutesAgo,
              },
              // Pre-migration row in Space A (poolId: null, backfilled spaceId) -> must alert once under concurrency.
              {
                id: "write-pre-migration",
                runId: ownRun.id,
                spaceId,
                poolId: null,
                itemId: null,
                subjectId: "subj-legacy",
                marker: "marker-legacy",
                state: "pending",
                createdAt: seventyMinutesAgo,
                updatedAt: seventyMinutesAgo,
              },
              // Disappeared card that HAD an owner -> must verify & invalidate.
              {
                id: "write-disappeared-owned",
                runId: ownRun.id,
                spaceId,
                poolId,
                itemId: "card-gone-owned",
                subjectId: "subj-gone",
                marker: "marker-gone-owned",
                state: "pending",
                stageVersion: "stage:s1",
                ownerVersion: "owner:o1",
                createdAt: fiveMinutesAgo,
                updatedAt: fiveMinutesAgo,
              },
              // Card absent from assignments because it had NO owner -> must remain pending without verify.
              {
                id: "write-unassigned",
                runId: ownRun.id,
                spaceId,
                poolId,
                itemId: "card-unassigned",
                subjectId: "subj-unassigned",
                marker: "marker-unassigned",
                state: "pending",
                stageVersion: "stage:s1",
                ownerVersion: null,
                createdAt: fiveMinutesAgo,
                updatedAt: fiveMinutesAgo,
              },
            ],
          });
          return {
            outsideWriteId: "write-outside-space",
            preMigrationWriteId: "write-pre-migration",
          };
        },
      );

      assignments = [];
      const second = createDb(databaseUrl!);
      try {
        await Promise.all([
          reconcileWorkPoolAssignments(
            {
              prisma: db.prisma,
              config,
              provider: { listAssignments, verifyComment },
              jobs,
              events: { notify },
            },
            new AbortController().signal,
          ),
          reconcileWorkPoolAssignments(
            {
              prisma: second.prisma,
              config,
              provider: { listAssignments, verifyComment },
              jobs,
              events: { notify },
            },
            new AbortController().signal,
          ),
        ]);
      } finally {
        await second.prisma.$disconnect();
        await second.pool.end();
      }

      const rows = await runAsSystem("inspect isolated writes", () =>
        db.prisma.workPoolCommentWrite.findMany({
          where: {
            id: {
              in: [
                outsideWriteId,
                preMigrationWriteId,
                "write-disappeared-owned",
                "write-unassigned",
              ],
            },
          },
        }),
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[outsideWriteId]?.staleNotifiedAt).toBeNull();
      expect(byId[preMigrationWriteId]?.staleNotifiedAt).not.toBeNull();
      expect(byId["write-disappeared-owned"]?.state).toBe("invalidated");
      expect(byId["write-unassigned"]?.state).toBe("pending");
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("refuses to resend an invalidated comment write when work_pool_comment is replayed", async () => {
      const { prisma } = db;
      const fixture = workPoolCommentHandoffFixture(config, "unconfirmed");
      const provider = new GitHubWorkPool(config, "fixture-token", fixture.fetch);
      const signal = new AbortController().signal;

      const run = await runAsSystem("seed active comment replay run", async () => {
        const bot = await prisma.bot.findUniqueOrThrow({
          where: { id: botA },
          include: { thread: { select: { id: true } } },
        });
        const target = { spaceId, userId, botId: botA, threadId: bot.thread!.id };
        const task = await prisma.task.create({
          data: { ...target, status: "running", prompt: "Leave a handoff comment" },
        });
        const saved = await prisma.run.create({
          data: {
            ...target,
            taskId: task.id,
            status: "running",
            trigger: "user",
            origin: "human",
            leaseOwner: "fixture-worker",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        return {
          ...target,
          id: saved.id,
          taskId: task.id,
          trigger: "user",
          workerId: "fixture-worker",
          fence: 1,
        };
      });

      const tools = createWorkPoolTools({
        config,
        provider,
        prisma,
        events: createThreadEvents(prisma),
      });
      const comment = () =>
        tools.tool(run, "work_pool_comment", {
          itemId: fixture.itemId,
          body: "Ready for review after fix.",
        });

      expect(await comment()).toMatchObject({ status: "needs_verification" });
      expect(fixture.commentRequests).toHaveLength(1);

      // Move stage on board and age the pending write past the 2-minute grace window.
      const beforeMove = await provider.read(fixture.itemId, signal);
      await provider.setStage(
        fixture.itemId,
        config.stages.review,
        { expected: beforeMove!, check: async () => {} },
        signal,
      );
      await runAsSystem("age pending comment write", () =>
        prisma.workPoolCommentWrite.updateMany({
          where: { runId: run.id },
          data: { updatedAt: new Date(Date.now() - 5 * 60_000) },
        }),
      );

      // Receipt is NOT visible -> reconciler verifies absence and marks it invalidated.
      await reconcileWorkPoolAssignments({ config, prisma, provider, jobs }, signal);
      const writes = await runAsSystem("read invalidated write", () =>
        prisma.workPoolCommentWrite.findMany({ where: { runId: run.id } }),
      );
      expect(writes).toMatchObject([{ state: "invalidated" }]);
      expect(writes[0]?.invalidatedAt).not.toBeNull();

      // Replaying the same work_pool_comment returns not_sent and NEVER issues a 2nd GitHub mutation.
      expect(await comment()).toMatchObject({ status: "not_sent" });
      expect(fixture.commentRequests).toHaveLength(1);
    });

    it("reconciles pending comment writes and >1h alerts even when assignmentWakesEnabled is false", async () => {
      const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      const disabled = parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
      });
      const notify = vi.fn(async () => {});
      const verifyComment = vi.fn(async () => undefined);

      // No pending writes -> must NOT scan GitHub.
      assignments = [
        {
          ...card("Coding", 1),
          stage: config.stages.review,
          stageVersion: "stage:new",
          ownerVersion: "owner:new",
        },
      ];
      await reconcileWorkPoolAssignments(
        {
          prisma: db.prisma,
          config: disabled,
          provider: { listAssignments, verifyComment },
          jobs,
          events: { notify },
        },
        new AbortController().signal,
      );
      expect(listAssignments).not.toHaveBeenCalled();

      // Seed one drifted pending write and one >1h stale pending write.
      await runAsSystem("seed pending writes with wakes disabled", async () => {
        const bot = await db.prisma.bot.findUniqueOrThrow({
          where: { id: botA },
          include: { thread: { select: { id: true } } },
        });
        const task = await db.prisma.task.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.thread!.id,
            status: "running",
            prompt: "Disabled wakes fixture",
          },
        });
        const run = await db.prisma.run.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.thread!.id,
            taskId: task.id,
            status: "running",
            trigger: "user",
            origin: "human",
          },
        });
        const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
        const seventyMinAgo = new Date(Date.now() - 70 * 60_000);
        await db.prisma.workPoolCommentWrite.createMany({
          data: [
            {
              id: "disabled-drifted",
              runId: run.id,
              spaceId,
              poolId,
              itemId: "card-1",
              subjectId: "subj-1",
              marker: "marker-disabled-drifted",
              state: "pending",
              stageVersion: "stage:old",
              ownerVersion: "owner:old",
              createdAt: fiveMinAgo,
              updatedAt: fiveMinAgo,
            },
            {
              id: "disabled-stale",
              runId: run.id,
              spaceId,
              poolId,
              itemId: "card-1",
              subjectId: "subj-1",
              marker: "marker-disabled-stale",
              state: "pending",
              stageVersion: "stage:new",
              ownerVersion: "owner:new",
              createdAt: seventyMinAgo,
              updatedAt: seventyMinAgo,
            },
          ],
        });
      });

      await reconcileWorkPoolAssignments(
        {
          prisma: db.prisma,
          config: disabled,
          provider: { listAssignments, verifyComment },
          jobs,
          events: { notify },
        },
        new AbortController().signal,
      );

      // Must NOT queue assignment wakes, MUST invalidate drifted write and notify stale write.
      expect(await runs()).toEqual([]);
      expect(await wakes()).toBe(0);
      const rows = await runAsSystem("read disabled-mode comment writes", () =>
        db.prisma.workPoolCommentWrite.findMany({
          where: { id: { in: ["disabled-drifted", "disabled-stale"] } },
        }),
      );
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      expect(byId["disabled-drifted"]?.state).toBe("invalidated");
      expect(byId["disabled-stale"]?.staleNotifiedAt).not.toBeNull();
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("preserves comment reconciliation cursor across passes so failing older writes never starve newer ones", async () => {
      const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
      await runAsSystem("seed 11 drifted pending writes", async () => {
        const bot = await db.prisma.bot.findUniqueOrThrow({
          where: { id: botA },
          include: { thread: { select: { id: true } } },
        });
        const task = await db.prisma.task.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.thread!.id,
            status: "running",
            prompt: "Cursor fixture",
          },
        });
        const run = await db.prisma.run.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.thread!.id,
            taskId: task.id,
            status: "running",
            trigger: "user",
            origin: "human",
          },
        });
        await db.prisma.workPoolCommentWrite.createMany({
          data: Array.from({ length: 11 }, (_, idx) => ({
            id: `cursor-write-${String(idx).padStart(2, "0")}`,
            runId: run.id,
            spaceId,
            poolId,
            itemId: "card-1",
            subjectId: "subj-1",
            marker: idx < 10 ? `fail-${idx}` : "ok-absent",
            state: "pending" as const,
            stageVersion: "stage:old",
            ownerVersion: "owner:old",
            createdAt: fiveMinAgo,
            updatedAt: fiveMinAgo,
          })),
        });
      });

      const verifyComment = vi.fn(async (_subjectId: string, marker: string) => {
        if (marker.startsWith("fail-")) throw new Error("persistent error");
        return undefined;
      });
      assignments = [
        {
          ...card("Review", 1),
          stage: config.stages.review,
          stageVersion: "stage:new",
          ownerVersion: "owner:new",
        },
      ];
      const cursor: { lastId?: string } = {};

      // Pass 1 consumes the 10-call verification budget on fail-0..fail-9 and records cursor.
      await reconcileWorkPoolAssignments(
        {
          prisma: db.prisma,
          config,
          provider: { listAssignments, verifyComment },
          jobs,
          commentReconcileCursor: cursor,
        },
        new AbortController().signal,
      );
      expect(cursor.lastId).toBe("cursor-write-09");

      // Pass 2 resumes after cursor-write-09 and reaches cursor-write-10 ("ok-absent").
      await reconcileWorkPoolAssignments(
        {
          prisma: db.prisma,
          config,
          provider: { listAssignments, verifyComment },
          jobs,
          commentReconcileCursor: cursor,
        },
        new AbortController().signal,
      );
      const target = await runAsSystem("read 11th write", () =>
        db.prisma.workPoolCommentWrite.findUniqueOrThrow({ where: { id: "cursor-write-10" } }),
      );
      expect(target.state).toBe("invalidated");
      expect(cursor.lastId).toBeUndefined();
    });

    it("injects recorded owner decisions into subsequent Bot assignment wakes and work_pool_read", async () => {
      const { prisma } = db;
      const fixture = workPoolCommentHandoffFixture(config, "denied");
      const provider = new GitHubWorkPool(config, "fixture-token", fixture.fetch);
      const signal = new AbortController().signal;

      // 1. Coding wakes on the card (run gets server-owned workPoolPoolId & workPoolItemId).
      await reconcileWorkPoolAssignments({ config, prisma, provider, jobs }, signal);
      const [codingWake] = await runs();
      expect(codingWake).toBeTruthy();

      // 2. Coding pauses with an ordinary ask_user card; Owner answers it.
      const events = createThreadEvents(prisma);
      await runAsSystem("pause coding wake for owner question", async () => {
        await prisma.run.update({
          where: { id: codingWake!.id },
          data: {
            status: "running",
            leaseOwner: "fixture-worker",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        const attempt = await prisma.attempt.create({
          data: {
            runId: codingWake!.id,
            fence: 1,
            status: "running",
          },
        });
        await events.pauseRunForInput({
          spaceId,
          threadId: codingWake!.threadId,
          botId: botA,
          runId: codingWake!.id,
          attemptId: attempt.id,
          leaseOwner: "fixture-worker",
          leaseFence: 1,
          blocks: [
            {
              kind: "ask",
              status: "pending",
              text: "Should we keep backward compatibility with v1 clients?",
            },
          ],
        });
      });

      const askMessage = await runAsSystem("find coding ask message", () =>
        prisma.message.findFirstOrThrow({
          where: { threadId: codingWake!.threadId, runId: codingWake!.id },
          orderBy: { seq: "desc" },
          select: { id: true },
        }),
      );

      await runAsSystem("owner answers coding question", () =>
        events.answerRunInput({
          spaceId,
          threadId: codingWake!.threadId,
          runId: codingWake!.id,
          messageId: askMessage.id,
          answeredByUserId: userId,
          answer: "Yes, keep v1 compatibility until Q2",
        }),
      );

      // 3. Hand off card to Review -> Review's wake prompt includes <work_pool_decisions>.
      const current = await provider.read(fixture.itemId, signal);
      await provider.setOwner(
        fixture.itemId,
        "Review",
        { expected: current!, check: async () => {} },
        signal,
      );
      await reconcileWorkPoolAssignments({ config, prisma, provider, jobs }, signal);
      const reviewWake = (await runs()).find((wake) => wake.botId === botB);
      expect(reviewWake).toBeTruthy();
      expect(reviewWake!.task.prompt).toContain("<work_pool_decisions");
      expect(reviewWake!.task.prompt).toContain("Yes, keep v1 compatibility until Q2");

      // 4. Review calls work_pool_read -> receives structured decisions array.
      await runAsSystem("lease review wake for work_pool_read", () =>
        prisma.run.update({
          where: { id: reviewWake!.id },
          data: {
            status: "running",
            leaseOwner: "fixture-worker",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        }),
      );
      const tools = createWorkPoolTools({ config, provider, prisma, events });
      const readResult = await tools.tool(
        {
          id: reviewWake!.id,
          spaceId,
          botId: botB,
          userId,
          threadId: reviewWake!.threadId,
          trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
          workerId: "fixture-worker",
          fence: 1,
        },
        "work_pool_read",
        { itemId: fixture.itemId },
      );
      expect(readResult).toMatchObject({
        itemId: fixture.itemId,
        decisions: [
          {
            version: 1,
            question: "Should we keep backward compatibility with v1 clients?",
            answer: "Yes, keep v1 compatibility until Q2",
          },
        ],
      });
    });
  },
);
