import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { createTaughtSkillsService, type TaughtSkillsDeps } from "./taught-skills.js";

const databaseUrl = process.env.DATABASE_URL;
it.skipIf(process.env.VERIFY_DATABASE !== "1" || !databaseUrl)(
  "preserves a running task and its execution lease until teaching commits",
  async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const spaceId = randomUUID();
    const userId = randomUUID();
    const actor = { spaceId, userId, email: "owner@example.test", isDeploymentOwner: false };
    const botId = randomUUID();
    const runId = randomUUID();
    const expiresAt = new Date(Date.now() + 60000);
    try {
      await prisma.organization.create({
        data: { id: spaceId, slug: spaceId, name: "Teaching fixture", createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId: spaceId, name: "Test" } });
      const computer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scopeKey: botId,
          homeKey: botId,
          kind: "docker",
          providerRef: "test-screen",
          state: "running",
          controlBotId: botId,
          controlLeaseId: "test-lease",
          controlHolder: "user",
          controlLeaseExpiresAt: expiresAt,
          executionBotId: botId,
          executionRunId: runId,
          executionLeaseExpiresAt: expiresAt,
        },
      });
      await prisma.bot.create({
        data: { id: botId, spaceId, userId, name: "Test", color: "slate", computerId: computer.id },
      });
      const thread = await prisma.thread.create({ data: { spaceId, botId, userId } });
      const scope = { spaceId, botId, threadId: thread.id };
      const task = await prisma.task.create({
        data: { ...scope, userId, prompt: "Test", status: "running" },
      });
      await prisma.run.create({
        data: { ...scope, userId, id: runId, taskId: task.id, trigger: "chat", status: "running" },
      });
      await prisma.computerExecutionLease.create({
        data: { computerId: computer.id, botId, runId, expiresAt },
      });
      await prisma.event.create({
        data: { ...scope, runId, seq: 1, type: "thread.progress", payload: {} },
      });
      const connectScreen = vi.fn();
      const service = createTaughtSkillsService({
        prisma,
        sandbox: { connectScreen, setScreenControl: vi.fn(), observe: async () => null },
        events: { notify: vi.fn() },
        jobs: { enqueue: vi.fn(), cancel: vi.fn() },
      } as unknown as TaughtSkillsDeps);
      const start = () => service.start(actor, botId, "Test");
      const check = async (recording: boolean) => {
        const run = await prisma.run.findUniqueOrThrow({ where: { id: runId } });
        const lease = await prisma.computerExecutionLease.findFirstOrThrow({ where: { runId } });
        const current = await prisma.computer.findUniqueOrThrow({ where: { id: computer.id } });
        expect(run.status).toBe(recording ? "cancelled" : "running");
        expect(current.executionRunId).toBe(recording ? null : runId);
        expect(lease.expiresAt).toEqual(recording ? new Date(0) : expiresAt);
        expect(await prisma.event.count({ where: { runId, type: "thread.progress" } })).toBe(
          recording ? 0 : 1,
        );
        expect(await prisma.taughtSkill.count({ where: { botId, status: "recording" } })).toBe(
          recording ? 1 : 0,
        );
      };
      connectScreen.mockRejectedValueOnce(new Error("Screen not ready"));
      await expect(start()).rejects.toMatchObject({ code: "CONFLICT" });
      await check(false);
      // Lose control between the supervisor response and the transaction's lease check.
      const session = { url: "/screen", close: async () => {} };
      connectScreen.mockImplementationOnce(async () => {
        await prisma.computer.update({
          where: { id: computer.id },
          data: { controlLeaseId: null, controlHolder: "bot", controlBotId: null },
        });
        return session;
      });
      await expect(start()).rejects.toMatchObject({ code: "CONFLICT" });
      await check(false);
      await prisma.computer.update({
        where: { id: computer.id },
        data: { controlHolder: "user", controlLeaseId: "new-lease", controlBotId: botId },
      });
      connectScreen.mockResolvedValueOnce(session);
      await expect(start()).resolves.toMatchObject({ status: "recording" });
      await check(true);
    } finally {
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      expect(await prisma.run.count({ where: { id: runId } })).toBe(0);
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
