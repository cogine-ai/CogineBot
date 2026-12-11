import { randomUUID } from "node:crypto";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobReconciler } from "./job-reconciler.js";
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
  },
);
