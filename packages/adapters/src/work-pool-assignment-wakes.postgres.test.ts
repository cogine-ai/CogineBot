import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundJobHandlers } from "./background-job-handlers.js";
import { createRunExecutor } from "./executor.js";
import { createJobReconciler } from "./job-reconciler.js";
import { InMemoryRealtimeFanout } from "./realtime.js";
import { RunJobPublisher, RunStarter, RunWorkerHost } from "./run-wakeup.js";
import { InMemoryJobQueue } from "./wakeup.js";
import { reconcileWorkPoolAssignments } from "./work-pool-assignment-wakes.js";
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

    const scan = (
      prisma = db.prisma,
      settings = config,
      publisher: Pick<JobPublisher, "enqueue"> = jobs,
    ) =>
      reconcileWorkPoolAssignments(
        { prisma, config: settings, provider: { listAssignments }, jobs: publisher },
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
      await expect(scan()).rejects.toThrow("board unavailable");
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

    const receipt = () =>
      runAsSystem("read assignment receipt fixture", () =>
        db.prisma.workPoolAssignmentWake.findFirstOrThrow({ where: { spaceId } }),
      );
    const wait = (assertion: () => Promise<void>) =>
      vi.waitFor(assertion, { timeout: 5000, interval: 20 });

    function worker(workerId: string, options: { receiptWriteFails?: boolean } = {}) {
      const reachedAttempt = vi.fn();
      const inference = vi.fn(() => {
        throw new Error("fixture must stop before inference");
      });
      const prisma = db.prisma.$extends({
        query: {
          attempt: {
            create({ args }) {
              reachedAttempt(args.data);
              // Simulate losing the process immediately before attempt setup, after durable admission.
              throw new Error("fixture process lost before attempt setup");
            },
          },
          ...(options.receiptWriteFails
            ? {
                workPoolAssignmentWake: {
                  updateMany({ args, query }) {
                    if ("receivedAt" in args.data) throw new Error("fixture receipt write failed");
                    return query(args);
                  },
                },
              }
            : {}),
        },
      }) as PrismaClient;
      const realtime = new InMemoryRealtimeFanout();
      const starter = new RunStarter(realtime);
      const jobs = new RunJobPublisher(prisma, new InMemoryJobQueue(), starter);
      const events = createThreadEvents(prisma, realtime);
      const runtime = {
        describe: () => ({ capabilities: { scripted: false } }),
        run: inference,
      };
      const deps = { prisma, jobs, events, runtime, secrets: [], sandbox: {} };
      const executor = createRunExecutor(
        deps as unknown as Parameters<typeof createRunExecutor>[0],
      );
      const handlers = createBackgroundJobHandlers({
        ...deps,
        executor,
        workerId,
      } as unknown as Parameters<typeof createBackgroundJobHandlers>[0]);
      const host = new RunWorkerHost(prisma, realtime, starter, { intervalMs: 25 });
      return { starter, handlers, host, jobs, reachedAttempt, inference };
    }

    it("recovers a lost publish through the real reconciler, claims once, and resumes after lease expiry", async () => {
      assignments = [card("Coding")];
      const publisherPrisma = db.prisma.$extends({
        query: {
          run: {
            updateMany({ args, query }) {
              if (args.where?.wakeAt === null && args.data.wakeAt instanceof Date)
                throw new Error("fixture publisher lost before delivery hint");
              return query(args);
            },
          },
        },
      }) as PrismaClient;
      const sender = new RunJobPublisher(
        publisherPrisma,
        new InMemoryJobQueue(),
        new RunStarter(new InMemoryRealtimeFanout()),
      );
      await scan(db.prisma, config, sender);
      const [run] = await runs();
      expect(run).toMatchObject({ botId: botA, status: "queued", leaseFence: 0, wakeAt: null });

      const before = await receipt();
      expect(before).toMatchObject({
        runId: run!.id,
        projectId,
        itemId: card("Coding").itemId,
        botId: botA,
        publishedAt: null,
        receivedAt: null,
      });
      const first = worker("first-fixture-worker");
      const competitor = worker("competing-fixture-worker");
      const recovered = worker("restarted-fixture-worker");
      try {
        first.starter.attach(first.handlers);
        competitor.starter.attach(competitor.handlers);
        await runAsSystem("recover queued fixture run", () =>
          createJobReconciler({ prisma: db.prisma, jobs: first.jobs }).reconcileOnce(),
        );
        await wait(async () => {
          expect((await runs())[0]).toMatchObject({
            botId: botA,
            status: "running",
            leaseFence: 1,
          });
          expect(await receipt()).toMatchObject({ receivedAt: expect.any(Date) });
          expect(first.reachedAttempt).toHaveBeenCalled();
        });
        await runAsSystem("redeliver to competing fixture workers", () =>
          Promise.all([
            first.jobs.enqueue(runContinueJob(run!.id)),
            competitor.jobs.enqueue(runContinueJob(run!.id)),
          ]),
        );
        await Promise.all([first.starter.stop(), competitor.starter.stop()]);
        const firstReceipt = await receipt();
        expect(firstReceipt.publishedAt).toBeInstanceOf(Date);
        expect(firstReceipt.observedAt).toBeInstanceOf(Date);
        expect((await runs())[0]).toMatchObject({
          leaseOwner: "first-fixture-worker",
          leaseFence: 1,
        });
        expect(competitor.reachedAttempt).not.toHaveBeenCalled();

        await db.prisma.run.update({
          where: { id: run!.id },
          data: { leaseExpiresAt: new Date(0) },
        });
        await recovered.host.start(recovered.handlers);
        await wait(async () => {
          expect((await runs())[0]).toMatchObject({
            leaseOwner: "restarted-fixture-worker",
            leaseFence: 2,
          });
          expect(recovered.reachedAttempt).toHaveBeenCalled();
        });
        expect(await receipt()).toEqual(firstReceipt);
        expect(await wakes()).toBe(1);
        await recovered.host.stop();
        await db.prisma.run.update({ where: { id: run!.id }, data: { status: "failed" } });
        await scan();
        await runAsSystem("recover fixture after terminal status", () =>
          createJobReconciler({ prisma: db.prisma, jobs: recovered.jobs }).reconcileOnce(),
        );
        expect(await runs()).toHaveLength(1);
        expect(await receipt()).toEqual(firstReceipt);
      } finally {
        await Promise.all([first.starter.stop(), competitor.starter.stop(), recovered.host.stop()]);
        expect(first.inference).not.toHaveBeenCalled();
        expect(competitor.inference).not.toHaveBeenCalled();
        expect(recovered.inference).not.toHaveBeenCalled();
      }
    });

    it("rejects an incorrect Bot thread and rolls back a claim when writing the receipt fails", async () => {
      assignments = [card("Coding")];
      await scan();
      const [run] = await runs();
      const wrong = await db.prisma.thread.findUniqueOrThrow({ where: { botId: botB } });
      const consumer = worker("fixture-worker");
      const failing = worker("fixture-failing-worker", { receiptWriteFails: true });
      try {
        await db.prisma.run.update({ where: { id: run!.id }, data: { threadId: wrong.id } });
        await consumer.handlers["run.continue"]!({ runId: run!.id });
        expect((await runs())[0]).toMatchObject({ status: "queued", leaseFence: 0 });
        expect(await receipt()).toMatchObject({ receivedAt: null });

        await db.prisma.run.update({ where: { id: run!.id }, data: { threadId: run!.threadId } });
        await expect(failing.handlers["run.continue"]!({ runId: run!.id })).rejects.toThrow(
          "fixture receipt write failed",
        );
        expect((await runs())[0]).toMatchObject({ status: "queued", leaseFence: 0 });
        expect(await receipt()).toMatchObject({ receivedAt: null });

        const competing = worker("second-fixture-worker");
        const outcomes = await Promise.allSettled([
          consumer.handlers["run.continue"]!({ runId: run!.id }),
          competing.handlers["run.continue"]!({ runId: run!.id }),
        ]);
        expect(outcomes.filter(({ status }) => status === "rejected")).toEqual([
          expect.objectContaining({
            reason: expect.objectContaining({
              message: "fixture process lost before attempt setup",
            }),
          }),
        ]);
        expect((await runs())[0]).toMatchObject({ leaseFence: 1 });
        expect(await receipt()).toMatchObject({ botId: botA, receivedAt: expect.any(Date) });
        expect(competing.inference).not.toHaveBeenCalled();
      } finally {
        expect(consumer.inference).not.toHaveBeenCalled();
        expect(failing.inference).not.toHaveBeenCalled();
      }
    });

    it("leaves a pre-claim terminal assignment unreceived and admits a normal run without a receipt", async () => {
      assignments = [card("Coding")];
      await scan();
      const [run] = await runs();
      await db.prisma.run.update({ where: { id: run!.id }, data: { status: "failed" } });
      const identity = { spaceId, userId, botId: botA, threadId: run!.threadId };
      const task = await db.prisma.task.create({
        data: { ...identity, status: "queued", prompt: "ordinary fixture run" },
      });
      const normal = await db.prisma.run.create({
        data: { ...identity, taskId: task.id, status: "queued", trigger: "user" },
      });
      const consumer = worker("ordinary-fixture-worker");
      await consumer.handlers["run.continue"]!({ runId: run!.id });
      await expect(consumer.handlers["run.continue"]!({ runId: normal.id })).rejects.toThrow(
        "fixture process lost before attempt setup",
      );
      await scan();
      expect(await runs()).toEqual([
        expect.objectContaining({ id: run!.id, status: "failed", leaseFence: 0 }),
      ]);
      expect(await receipt()).toMatchObject({ runId: run!.id, receivedAt: null });
      expect(await wakes()).toBe(1);
      expect(await db.prisma.run.findUniqueOrThrow({ where: { id: normal.id } })).toMatchObject({
        status: "running",
        leaseOwner: "ordinary-fixture-worker",
        leaseFence: 1,
      });
      expect(consumer.inference).not.toHaveBeenCalled();
    });

    it("requires opt-in to scan a populated board and can queue all existing eligible pairs on first enable", async () => {
      assignments = Array.from({ length: 350 }, (_, index) => card("Coding", index + 1));
      const disabled = parseWorkPoolConfig({ organization: "fixture", projectNumber: 1, spaceId });
      await scan(db.prisma, disabled);
      expect(listAssignments).not.toHaveBeenCalled();
      expect(await wakes()).toBe(0);

      const sender = new RunJobPublisher(
        db.prisma,
        new InMemoryJobQueue(),
        new RunStarter(new InMemoryRealtimeFanout()),
      );
      const enqueue = vi.spyOn(sender, "enqueue");
      const observedAt = new Date("2030-01-01T00:00:00.000Z");
      vi.setSystemTime(observedAt);
      try {
        // Publication has no attached executor here, leaving the entire cohort in the durable queue.
        await scan(db.prisma, config, sender);
        vi.setSystemTime(new Date(observedAt.getTime() + 3000));
        await scan(db.prisma, config, sender);
        const late = await runAsSystem("read late fixture receipts", () =>
          db.prisma.workPoolAssignmentWake.count({
            where: {
              spaceId,
              projectId,
              receivedAt: null,
              publishedAt: { not: null },
              observedAt: { lt: new Date(Date.now() - config.intervalSeconds! * 1000) },
            },
          }),
        );
        expect(late).toBe(350);
        expect(await wakes()).toBe(350);
        expect((await runs()).filter(({ status }) => status === "queued")).toHaveLength(350);
        expect(enqueue).toHaveBeenCalledTimes(350);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);
