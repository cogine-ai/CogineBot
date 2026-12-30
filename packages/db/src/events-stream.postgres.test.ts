import { randomUUID } from "node:crypto";
import { stuckWorkStatusMessage } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelRunsInTransaction } from "./cancel-runs.js";
import { createDb } from "./client.js";
import { appendEvent } from "./events/stream.js";
import { expireStuckRun } from "./expire-stuck-run.js";
import {
  assertRunCanWriteHistory,
  createThreadMessage,
  createThreadMessageInTransaction,
  loadRunHistoryMessages,
  RunHistoryWriteError,
} from "./messages.js";
import { listSpaceBackupModels, replaceSpaceBackupModels } from "./model-backups.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe.sequential : describe.skip;

describePostgres("real PostgreSQL DB contracts (events, cancel, backups, messages, expiry)", () => {
  let database: ReturnType<typeof createDb>;

  beforeAll(() => {
    database = createDb(databaseUrl!);
  });

  afterAll(async () => {
    if (!database) return;
    await database.prisma.$disconnect();
    await database.pool.end();
  });

  async function seedFixture(options?: {
    runStatus?:
      | "queued"
      | "running"
      | "completed"
      | "cancelled"
      | "waiting_input"
      | "waiting_takeover";
    withComputerControl?: boolean;
  }) {
    const id = randomUUID();
    const user = await database.prisma.user.create({
      data: { id: `dbc-user-${id}`, name: "DB Contract User", email: `dbc-${id}@example.test` },
    });
    const org = await database.prisma.organization.create({
      data: {
        id: `dbc-org-${id}`,
        name: "DB Contract Org",
        slug: `dbc-org-${id}`,
        createdAt: new Date(),
      },
    });
    const space = await database.prisma.space.create({
      data: { id: `dbc-space-${id}`, organizationId: org.id, name: "DB Contract Space" },
    });
    await database.prisma.member.create({
      data: {
        id: `dbc-org-member-${id}`,
        organizationId: org.id,
        userId: user.id,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await database.prisma.spaceMember.create({
      data: {
        id: `dbc-member-${id}`,
        organizationId: org.id,
        spaceId: space.id,
        userId: user.id,
        createdAt: new Date(),
      },
    });
    let computerId: string | undefined;
    if (options?.withComputerControl) {
      computerId = `dbc-comp-${id}`;
      await database.prisma.computer.create({
        data: {
          id: computerId,
          spaceId: space.id,
          userId: user.id,
          scope: "team",
          scopeKey: computerId,
          homeKey: computerId,
          kind: "e2b",
          providerRef: `provider-${id}`,
          state: "running",
          controlHolder: "user",
          controlLeaseId: `lease-${id}`,
          controlLeaseExpiresAt: new Date("2030-01-01"),
        },
      });
    }
    const bot = await database.prisma.bot.create({
      data: {
        id: `dbc-bot-${id}`,
        spaceId: space.id,
        userId: user.id,
        name: "Chief",
        color: "ink",
        ...(computerId ? { computerId } : {}),
      },
    });
    if (computerId) {
      await database.prisma.computer.update({
        where: { id: computerId },
        data: { controlBotId: bot.id },
      });
    }
    const thread = await database.prisma.thread.create({
      data: { id: `dbc-thread-${id}`, spaceId: space.id, userId: user.id, botId: bot.id },
    });
    const task = await database.prisma.task.create({
      data: {
        spaceId: space.id,
        botId: bot.id,
        userId: user.id,
        threadId: thread.id,
        prompt: "db contract",
        status: "running",
      },
    });
    const run = await database.prisma.run.create({
      data: {
        id: `dbc-run-${id}`,
        spaceId: space.id,
        userId: user.id,
        threadId: thread.id,
        botId: bot.id,
        taskId: task.id,
        status: options?.runStatus ?? "running",
        trigger: "user",
        leaseOwner: "worker-b",
        leaseFence: 2,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const attempt = await database.prisma.attempt.create({
      data: { runId: run.id, fence: 2, status: "running" },
    });
    return { user, org, space, bot, thread, task, run, attempt, computerId };
  }

  it("rejects zombie worker writes with a stale lease fence or wrong owner while accepting the active lease", async () => {
    const { space, bot, thread, run } = await seedFixture();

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

    expect(await database.prisma.event.findMany({ where: { threadId: thread.id } })).toHaveLength(
      0,
    );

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
    const persisted = await database.prisma.event.findMany({
      where: { threadId: thread.id },
      orderBy: { seq: "asc" },
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.id).toBe(committed.id);
  });

  it("cancelRunsInTransaction cancels only active winners and leaves already-completed runs untouched", async () => {
    const active = await seedFixture({ runStatus: "running" });
    const finished = await seedFixture({ runStatus: "completed" });
    const cancelledAt = new Date("2026-12-29T10:00:00.000Z");

    const winners = await database.prisma.$transaction((tx) =>
      cancelRunsInTransaction(
        tx,
        [
          { id: active.run.id, taskId: active.task.id },
          { id: finished.run.id, taskId: finished.task.id },
        ],
        cancelledAt,
      ),
    );
    expect(winners.map((w) => w.id)).toEqual([active.run.id]);

    const activeRun = await database.prisma.run.findUniqueOrThrow({ where: { id: active.run.id } });
    expect(activeRun).toMatchObject({ status: "cancelled", leaseOwner: null });
    const activeTask = await database.prisma.task.findUniqueOrThrow({
      where: { id: active.task.id },
    });
    expect(activeTask.status).toBe("cancelled");
    const activeAttempt = await database.prisma.attempt.findUniqueOrThrow({
      where: { id: active.attempt.id },
    });
    expect(activeAttempt.status).toBe("cancelled");

    // Completed run and its task must remain completely untouched.
    const finishedRun = await database.prisma.run.findUniqueOrThrow({
      where: { id: finished.run.id },
    });
    expect(finishedRun.status).toBe("completed");
    const finishedTask = await database.prisma.task.findUniqueOrThrow({
      where: { id: finished.task.id },
    });
    expect(finishedTask.status).toBe("running");

    // Empty / already-terminal winner set returns [] cleanly.
    const none = await database.prisma.$transaction((tx) =>
      cancelRunsInTransaction(tx, [{ id: finished.run.id, taskId: finished.task.id }], cancelledAt),
    );
    expect(none).toEqual([]);
  });

  it("replaceSpaceBackupModels enforces membership, scoping, ordering, clearing, and rollback on validation failure", async () => {
    const a = await seedFixture();
    const b = await seedFixture();
    const scopeA = { userId: a.user.id, spaceId: a.space.id };
    const scopeB = { userId: b.user.id, spaceId: b.space.id };

    await replaceSpaceBackupModels(database.prisma, scopeA, [
      { provider: "openai", modelId: "gpt-4.1" },
      { provider: "anthropic", modelId: "claude-sonnet-4" },
    ]);
    await replaceSpaceBackupModels(database.prisma, scopeB, [
      { provider: "google", modelId: "gemini-2.5-pro" },
    ]);

    await expect(listSpaceBackupModels(database.prisma, scopeA)).resolves.toEqual([
      { provider: "openai", modelId: "gpt-4.1", modelCredentialId: null },
      { provider: "anthropic", modelId: "claude-sonnet-4", modelCredentialId: null },
    ]);

    // Missing membership fails without touching any backups.
    await expect(
      replaceSpaceBackupModels(database.prisma, { userId: a.user.id, spaceId: b.space.id }, []),
    ).rejects.toThrow("Space membership not found");

    // Validation error rolls back atomically so existing rows stay intact.
    await expect(
      replaceSpaceBackupModels(
        database.prisma,
        scopeA,
        [{ provider: "openai", modelId: "replacement" }],
        async () => {
          throw new Error("stale connection");
        },
      ),
    ).rejects.toThrow("stale connection");
    expect((await listSpaceBackupModels(database.prisma, scopeA)).map((m) => m.modelId)).toEqual([
      "gpt-4.1",
      "claude-sonnet-4",
    ]);

    // Clearing scopeA leaves scopeB untouched.
    await replaceSpaceBackupModels(database.prisma, scopeA, []);
    await expect(listSpaceBackupModels(database.prisma, scopeA)).resolves.toEqual([]);
    expect((await listSpaceBackupModels(database.prisma, scopeB)).map((m) => m.modelId)).toEqual([
      "gemini-2.5-pro",
    ]);
  });

  it("createThreadMessage and assertRunCanWriteHistory enforce unread defaults, cancellation guards, and lease fencing", async () => {
    const { thread, run } = await seedFixture({ runStatus: "running" });

    // Silent bot message opts out of unread; visible bot message sets unread=true.
    await createThreadMessage(database.prisma, {
      threadId: thread.id,
      role: "bot",
      blocks: [{ kind: "text", text: "quiet update" }],
      markUnread: false,
    });
    expect(
      (await database.prisma.thread.findUniqueOrThrow({ where: { id: thread.id } })).unread,
    ).toBe(false);

    await createThreadMessage(database.prisma, {
      threadId: thread.id,
      role: "bot",
      blocks: [{ kind: "text", text: "visible update" }],
    });
    expect(
      (await database.prisma.thread.findUniqueOrThrow({ where: { id: thread.id } })).unread,
    ).toBe(true);

    // Executing lease fencing on real DB rows.
    await database.prisma.$transaction(async (tx) => {
      await expect(
        assertRunCanWriteHistory(tx, run.id, { lease: { owner: "worker-b", fence: 2 } }),
      ).resolves.toMatchObject({ status: "running", leaseFence: 2 });
      await expect(
        assertRunCanWriteHistory(tx, run.id, { lease: { owner: "worker-b", fence: 1 } }),
      ).rejects.toBeInstanceOf(RunHistoryWriteError);
      await expect(
        assertRunCanWriteHistory(tx, run.id, { lease: { owner: "worker-other", fence: 2 } }),
      ).rejects.toBeInstanceOf(RunHistoryWriteError);
      await expect(
        assertRunCanWriteHistory(tx, "missing-run", { lease: { owner: "worker-b", fence: 2 } }),
      ).rejects.toBeInstanceOf(RunHistoryWriteError);
    });

    // Verify assertRunCanWriteHistory actually holds a PostgreSQL FOR SHARE row lock on `runs`
    // until commit so no concurrent worker can reclaim or update the row before the write commits.
    let signalLockHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalLockHeld = resolve;
    });
    let releaseTx!: () => void;
    const txGate = new Promise<void>((resolve) => {
      releaseTx = resolve;
    });
    const readerTx = database.prisma.$transaction(async (tx) => {
      await assertRunCanWriteHistory(tx, run.id, { lease: { owner: "worker-b", fence: 2 } });
      signalLockHeld();
      await txGate;
    });
    try {
      await lockHeld;
      await expect(
        database.prisma.$transaction(
          (tx) => tx.$queryRaw`SELECT id FROM runs WHERE id = ${run.id} FOR UPDATE NOWAIT`,
        ),
      ).rejects.toThrow(/could not obtain lock|55P03/i);
    } finally {
      releaseTx();
    }
    await readerTx;
    // Once the share-locked history transaction commits, FOR UPDATE NOWAIT succeeds immediately.
    await expect(
      database.prisma.$transaction(
        (tx) => tx.$queryRaw`SELECT id FROM runs WHERE id = ${run.id} FOR UPDATE NOWAIT`,
      ),
    ).resolves.toHaveLength(1);

    // Final output after waiting_input / completed releases ownership is allowed for same fence.
    for (const terminalStatus of ["waiting_input", "waiting_takeover", "completed"] as const) {
      await database.prisma.run.update({
        where: { id: run.id },
        data: { status: terminalStatus, leaseOwner: null },
      });
      await database.prisma.$transaction(async (tx) => {
        await expect(
          assertRunCanWriteHistory(tx, run.id, { lease: { owner: "worker-b", fence: 2 } }),
        ).resolves.toMatchObject({ status: terminalStatus });
      });
    }

    // Cancelled run rejects normal writes, accepts opted-in terminal echo only with matching fence.
    await database.prisma.run.update({
      where: { id: run.id },
      data: { status: "cancelled", leaseOwner: null },
    });
    await expect(
      database.prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: thread.id,
          role: "bot",
          runId: run.id,
          blocks: [{ kind: "text", text: "blocked" }],
        }),
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    await expect(
      database.prisma.$transaction((tx) =>
        assertRunCanWriteHistory(tx, run.id, {
          lease: { owner: "worker-b", fence: 1 },
          allowCancelled: true,
        }),
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    const echo = await database.prisma.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        runId: run.id,
        allowCancelledRun: true,
        blocks: [{ kind: "text", text: "Stopped." }],
      }),
    );
    expect(echo.id).toBeTruthy();
  });

  it("expireStuckRun respects updatedAt fences, preserves active user takeover screens, and preserves tasks with active siblings", async () => {
    const now = new Date("2026-12-29T12:00:00.000Z");

    // 1. Active user takeover screen must NOT be expired.
    const takeover = await seedFixture({
      runStatus: "waiting_takeover",
      withComputerControl: true,
    });
    const staleTakeoverResult = await database.prisma.$transaction((tx) =>
      expireStuckRun(tx, {
        runId: takeover.run.id,
        threadId: takeover.thread.id,
        status: "waiting_takeover",
        updatedAt: takeover.run.updatedAt,
        now,
      }),
    );
    expect(staleTakeoverResult).toBeNull();
    expect(
      (await database.prisma.run.findUniqueOrThrow({ where: { id: takeover.run.id } })).status,
    ).toBe("waiting_takeover");

    // 2. Stale updatedAt fence returns null without cancelling.
    const queued = await seedFixture({ runStatus: "queued" });
    const movedOn = await database.prisma.$transaction((tx) =>
      expireStuckRun(tx, {
        runId: queued.run.id,
        threadId: queued.thread.id,
        status: "queued",
        updatedAt: new Date(queued.run.updatedAt.getTime() - 10_000),
        now,
      }),
    );
    expect(movedOn).toBeNull();

    // 3. Matching episode cancels queued run, writes status message & run.cancelled event, and cancels task.
    const expired = await database.prisma.$transaction((tx) =>
      expireStuckRun(tx, {
        runId: queued.run.id,
        threadId: queued.thread.id,
        status: "queued",
        updatedAt: queued.run.updatedAt,
        now,
      }),
    );
    expect(expired).not.toBeNull();
    expect(
      await database.prisma.run.findUniqueOrThrow({ where: { id: queued.run.id } }),
    ).toMatchObject({ status: "cancelled", error: stuckWorkStatusMessage("queued") });
    expect(
      (await database.prisma.task.findUniqueOrThrow({ where: { id: queued.task.id } })).status,
    ).toBe("cancelled");
    const sysMessages = await database.prisma.message.findMany({
      where: { threadId: queued.thread.id, role: "system" },
    });
    expect(sysMessages).toHaveLength(1);

    // 4. Sibling active run keeps parent task running while expiring the stuck sibling.
    const withSibling = await seedFixture({ runStatus: "waiting_input" });
    await database.prisma.run.create({
      data: {
        spaceId: withSibling.space.id,
        userId: withSibling.user.id,
        threadId: withSibling.thread.id,
        botId: withSibling.bot.id,
        taskId: withSibling.task.id,
        status: "running",
        trigger: "user",
      },
    });
    const siblingResult = await database.prisma.$transaction((tx) =>
      expireStuckRun(tx, {
        runId: withSibling.run.id,
        threadId: withSibling.thread.id,
        status: "waiting_input",
        updatedAt: withSibling.run.updatedAt,
        now,
      }),
    );
    expect(siblingResult).not.toBeNull();
    expect(
      (await database.prisma.task.findUniqueOrThrow({ where: { id: withSibling.task.id } })).status,
    ).toBe("running");
  });

  it("loadRunHistoryMessages isolates channel turns to the active run and excludes unrelated private bot replies", async () => {
    const f = await seedFixture({ runStatus: "running" });
    const channelId = `chan-${randomUUID()}`;
    const otherTask = await database.prisma.task.create({
      data: {
        spaceId: f.space.id,
        botId: f.bot.id,
        userId: f.user.id,
        threadId: f.thread.id,
        prompt: "private dm task",
        status: "completed",
      },
    });
    const privateRun = await database.prisma.run.create({
      data: {
        spaceId: f.space.id,
        userId: f.user.id,
        threadId: f.thread.id,
        botId: f.bot.id,
        taskId: otherTask.id,
        status: "completed",
        trigger: "user",
      },
    });

    const channelUserMsg = await createThreadMessage(database.prisma, {
      threadId: f.thread.id,
      role: "user",
      authorUserId: f.user.id,
      blocks: [
        {
          kind: "channel_message",
          provider: "slack",
          channelId,
          fromAddress: "alice@example.test",
          fromLabel: "Alice",
          text: "public question",
        },
      ],
    });
    const privateBotMsg = await createThreadMessage(database.prisma, {
      threadId: f.thread.id,
      role: "bot",
      botId: f.bot.id,
      runId: privateRun.id,
      blocks: [{ kind: "text", text: "CONFIDENTIAL_PRIVATE_REPLY" }],
    });
    const channelBotMsg = await createThreadMessage(database.prisma, {
      threadId: f.thread.id,
      role: "bot",
      botId: f.bot.id,
      runId: f.run.id,
      blocks: [{ kind: "text", text: "PUBLIC_CHANNEL_REPLY" }],
    });

    const loaded = await loadRunHistoryMessages(
      database.prisma,
      { id: f.run.id, threadId: f.thread.id, botId: f.bot.id },
      50,
      channelId,
    );
    const loadedIds = loaded.map((m) => m.id);
    expect(loadedIds).toContain(channelUserMsg.id);
    expect(loadedIds).toContain(channelBotMsg.id);
    // B02 invariant: private replies from another run of the same bot MUST NOT leak into channel history.
    expect(loadedIds).not.toContain(privateBotMsg.id);
  });
});
