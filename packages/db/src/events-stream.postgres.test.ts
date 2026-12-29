import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { appendEvent } from "./events/stream.js";
import { RunHistoryWriteError } from "./messages.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe.sequential : describe.skip;

describePostgres("appendEvent real PostgreSQL lease-fencing and sequencing contracts", () => {
  let database: ReturnType<typeof createDb>;

  beforeAll(() => {
    database = createDb(databaseUrl!);
  });

  afterAll(async () => {
    if (!database) return;
    await database.prisma.$disconnect();
    await database.pool.end();
  });

  async function seedRunningRun() {
    const id = randomUUID();
    const user = await database.prisma.user.create({
      data: {
        id: `evt-user-${id}`,
        name: "Event Stream User",
        email: `evt-${id}@example.test`,
      },
    });
    const org = await database.prisma.organization.create({
      data: {
        id: `evt-org-${id}`,
        name: "Event Stream Contract Org",
        slug: `evt-org-${id}`,
        createdAt: new Date(),
      },
    });
    const space = await database.prisma.space.create({
      data: { id: `evt-space-${id}`, organizationId: org.id, name: "Event Stream Space" },
    });
    const bot = await database.prisma.bot.create({
      data: {
        id: `evt-bot-${id}`,
        spaceId: space.id,
        userId: user.id,
        name: "Chief",
        color: "ink",
      },
    });
    const thread = await database.prisma.thread.create({
      data: { id: `evt-thread-${id}`, spaceId: space.id, userId: user.id, botId: bot.id },
    });
    const task = await database.prisma.task.create({
      data: {
        spaceId: space.id,
        botId: bot.id,
        userId: user.id,
        threadId: thread.id,
        prompt: "event stream contract",
        status: "running",
      },
    });
    const run = await database.prisma.run.create({
      data: {
        id: `evt-run-${id}`,
        spaceId: space.id,
        userId: user.id,
        threadId: thread.id,
        botId: bot.id,
        taskId: task.id,
        status: "running",
        trigger: "user",
        leaseOwner: "worker-b",
        leaseFence: 2,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    return { space, bot, thread, run };
  }

  it("rejects zombie worker writes with a stale lease fence or wrong owner while accepting the active lease", async () => {
    const { space, bot, thread, run } = await seedRunningRun();

    // N10 contract: superseded worker with old leaseFence (1) must be rejected by real DB check.
    await expect(
      appendEvent(database.prisma, {
        spaceId: space.id,
        threadId: thread.id,
        botId: bot.id,
        runId: run.id,
        type: "thread.message.created",
        payload: { messageId: "zombie-msg", messageSeq: 1, role: "bot", blocks: [] },
        lease: { owner: "worker-b", fence: 1 },
      }),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);

    // Wrong lease owner with matching fence must also be rejected.
    await expect(
      appendEvent(database.prisma, {
        spaceId: space.id,
        threadId: thread.id,
        botId: bot.id,
        runId: run.id,
        type: "thread.message.created",
        payload: { messageId: "wrong-owner-msg", messageSeq: 2, role: "bot", blocks: [] },
        lease: { owner: "worker-a", fence: 2 },
      }),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);

    // No zombie events should have been committed to the events table.
    const persistedBefore = await database.prisma.event.findMany({
      where: { threadId: thread.id },
    });
    expect(persistedBefore).toHaveLength(0);

    // Active worker holding current lease (worker-b, fence 2) commits cleanly with monotonic seq.
    const committed = await appendEvent(database.prisma, {
      spaceId: space.id,
      threadId: thread.id,
      botId: bot.id,
      runId: run.id,
      type: "thread.message.created",
      payload: { messageId: "valid-msg", messageSeq: 1, role: "bot", blocks: [] },
      lease: { owner: "worker-b", fence: 2 },
    });
    expect(committed.seq).toBeGreaterThanOrEqual(0);
    expect(committed.type).toBe("thread.message.created");

    const persistedAfter = await database.prisma.event.findMany({
      where: { threadId: thread.id },
      orderBy: { seq: "asc" },
    });
    expect(persistedAfter).toHaveLength(1);
    expect(persistedAfter[0]!.id).toBe(committed.id);
  });
});
