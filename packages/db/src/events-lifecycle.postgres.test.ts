import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import {
  appendEvent,
  appendEventInTransaction,
  claimSteering,
  clearThread,
  createPendingSteeringRun,
  finalizeRun,
  pauseRunForInput,
} from "./events.js";
import { RunHistoryWriteError } from "./messages.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

function createFanout() {
  const published: Array<{ topic: string; payload: string }> = [];
  const fanout: RealtimeFanout = {
    describe: () => ({
      id: "test",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { distributed: false, push: true },
    }),
    async publish(topic, payload) {
      published.push({ topic, payload });
    },
    async subscribe() {
      return async () => undefined;
    },
    async close() {},
  };
  return { fanout, published };
}

describe.skipIf(!enabled).sequential("events lifecycle and steering (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `evlife-org-${suffix}`;
  const spaceId = `evlife-space-${suffix}`;
  const userId = `evlife-user-${suffix}`;
  const otherUserId = `evlife-other-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Events Owner", email: `${userId}@example.test` },
        { id: otherUserId, name: "Other Member", email: `${otherUserId}@example.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Events Org", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Events Space", isDefault: true },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  async function seedRun(
    opts: {
      status?: string;
      trigger?: string;
      leaseOwner?: string | null;
      leaseFence?: number;
      connectionIds?: string[];
      sourceBlocks?: Array<Record<string, unknown>>;
    } = {},
  ) {
    seq += 1;
    const tag = `${suffix}-${seq}`;
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: `Bot ${seq}`, color: "blue" },
    });
    const thread = await prisma.thread.create({
      data: { spaceId, userId, botId: bot.id, nextMessageSeq: 1, nextEventSeq: 0 },
    });
    const sourceMessage = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 0,
        role: "user",
        authorUserId: userId,
        blocks: (opts.sourceBlocks ?? [{ kind: "text", text: `Seed ${tag}` }]) as never,
      },
    });
    const task = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        prompt: "Original prompt",
        status: opts.status ?? "running",
        connectionIds: opts.connectionIds ?? [],
      },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        sourceMessageId: sourceMessage.id,
        status: opts.status ?? "running",
        trigger: opts.trigger ?? "user",
        leaseOwner: opts.leaseOwner === undefined ? "worker-1" : opts.leaseOwner,
        leaseFence: opts.leaseFence ?? 2,
        startedAt: new Date("2026-09-01T12:00:00Z"),
      },
    });
    const attempt = await prisma.attempt.create({
      data: { runId: run.id, fence: opts.leaseFence ?? 2, status: "running" },
    });
    return { bot, thread, sourceMessage, task, run, attempt };
  }

  it("enforces appendEvent guards, sanitizes split surrogates, stamps firstResponseAt once, and publishes only after commit", async () => {
    const f = await seedRun();
    const { fanout, published } = createFanout();

    // Unpaired UTF-16 high surrogate is sanitized before PostgreSQL JSONB persistence.
    const streamed = await appendEvent(
      prisma,
      {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        type: "thread.progress",
        payload: { delta: "hello \uD83D", streaming: true },
        lease: { owner: "worker-1", fence: 2 },
      },
      fanout,
    );
    expect((streamed.payload as { delta: string }).delta).toBe("hello \uFFFD");
    expect((streamed.payload as { delta: string }).delta).not.toMatch(/[\uD800-\uDFFF]/);
    expect(published).toEqual([
      { topic: `thread:${f.thread.id}`, payload: JSON.stringify({ cursor: streamed.seq }) },
    ]);

    // firstResponseAt is stamped once in the same transaction and never overwritten by a later event.
    const firstStamp = (await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } }))
      .firstResponseAt;
    expect(firstStamp).toBeInstanceOf(Date);
    await appendEvent(
      prisma,
      {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        type: "thread.progress",
        payload: { delta: "more", streaming: true },
        lease: { owner: "worker-1", fence: 2 },
      },
      fanout,
    );
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).firstResponseAt,
    ).toEqual(firstStamp);

    // Preserves caller-supplied event ID inside appendEventInTransaction.
    const customId = `evt-custom-${suffix}`;
    const inTx = await prisma.$transaction((tx) =>
      appendEventInTransaction(
        tx,
        {
          spaceId,
          threadId: f.thread.id,
          botId: f.bot.id,
          runId: f.run.id,
          type: "thread.progress",
          payload: { delta: "custom", streaming: true },
          lease: { owner: "worker-1", fence: 2 },
        },
        customId,
      ),
    );
    expect(inTx.id).toBe(customId);

    // Superseded lease is rejected before writing an event or publishing.
    const countBefore = await prisma.event.count({ where: { threadId: f.thread.id } });
    const pubBefore = published.length;
    await expect(
      appendEvent(
        prisma,
        {
          spaceId,
          threadId: f.thread.id,
          botId: f.bot.id,
          runId: f.run.id,
          type: "thread.progress",
          payload: { delta: "stale", streaming: true },
          lease: { owner: "worker-1", fence: 1 },
        },
        fanout,
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(await prisma.event.count({ where: { threadId: f.thread.id } })).toBe(countBefore);
    expect(published.length).toBe(pubBefore);

    // run.cancelled is rejected while running or without a runId, and accepted once cancelled.
    await expect(
      appendEvent(prisma, {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        type: "run.cancelled",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    await expect(
      appendEvent(prisma, {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        type: "run.cancelled",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);

    await prisma.run.update({ where: { id: f.run.id }, data: { status: "cancelled" } });
    await expect(
      appendEvent(
        prisma,
        {
          spaceId,
          threadId: f.thread.id,
          botId: f.bot.id,
          runId: f.run.id,
          type: "thread.progress",
          payload: { delta: "after-cancel" },
        },
        fanout,
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    const cancelledEvt = await appendEvent(
      prisma,
      {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        type: "run.cancelled",
        payload: {},
      },
      fanout,
    );
    expect(cancelledEvt.type).toBe("run.cancelled");
  });

  it("clears thread history, advances compaction cursor, cancels runs, and scopes lease cleanup to cancelled runs", async () => {
    const f = await seedRun();
    const other = await seedRun();
    const { fanout, published } = createFanout();
    const computerA = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        kind: "e2b",
        scopeKey: `scope-a-${suffix}`,
        homeKey: `home-a-${suffix}`,
        executionRunId: f.run.id,
        executionBotId: f.bot.id,
        executionLeaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const computerB = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        kind: "e2b",
        scopeKey: `scope-b-${suffix}`,
        homeKey: `home-b-${suffix}`,
        executionRunId: other.run.id,
        executionBotId: other.bot.id,
        executionLeaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const leaseA = await prisma.computerExecutionLease.create({
      data: {
        computerId: computerA.id,
        botId: f.bot.id,
        runId: f.run.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const leaseB = await prisma.computerExecutionLease.create({
      data: {
        computerId: computerB.id,
        botId: other.bot.id,
        runId: other.run.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const failedRetry = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: f.bot.id,
        threadId: f.thread.id,
        taskId: f.task.id,
        status: "failed",
        trigger: "routine",
        routineRetryAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.thread.update({
      where: { id: f.thread.id },
      data: { nextMessageSeq: 42, historyCompactionSummary: "old summary" },
    });

    const cleared = await clearThread(
      prisma,
      { spaceId, threadId: f.thread.id, botId: f.bot.id },
      fanout,
    );
    expect(cleared.event.type).toBe("thread.cleared");
    expect(cleared.cancelledRunIds).toEqual([f.run.id]);
    expect(published).toHaveLength(1);
    expect(await prisma.thread.findUniqueOrThrow({ where: { id: f.thread.id } })).toMatchObject({
      historyCompactedUpToSeq: 41,
      historyCompactionSummary: null,
      historyCompactionGeneration: 1,
    });
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: failedRetry.id } })).routineRetryAt,
    ).toBeNull();
    expect(
      (await prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: leaseA.id } }))
        .expiresAt,
    ).toEqual(new Date(0));
    expect(
      (await prisma.computer.findUniqueOrThrow({ where: { id: computerA.id } })).executionRunId,
    ).toBeNull();
    // Unrelated run's lease and computer pointer remain untouched.
    expect(
      (
        await prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: leaseB.id } })
      ).expiresAt.getTime(),
    ).toBeGreaterThan(Date.now());
    expect(
      (await prisma.computer.findUniqueOrThrow({ where: { id: computerB.id } })).executionRunId,
    ).toBe(other.run.id);
  });

  it("pauses a running run for input and stores offeredActions in choice_ask_v1 checkpoint", async () => {
    const f = await seedRun();
    const { fanout, published } = createFanout();
    const paused = await pauseRunForInput(
      prisma,
      {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        attemptId: f.attempt.id,
        leaseOwner: "worker-1",
        leaseFence: 2,
        blocks: [
          {
            kind: "ask",
            text: "Which token?",
            status: "pending",
            actions: [
              { id: "choice-1", label: "use [redacted]" },
              { id: "choice-2", label: "use plain" },
            ],
          },
        ],
        offeredActions: [
          { id: "choice-1", label: "use secret-choice" },
          { id: "choice-2", label: "use plain" },
        ],
      },
      fanout,
    );
    expect(paused).toBe(true);
    const updatedRun = await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } });
    expect(updatedRun).toMatchObject({
      status: "waiting_input",
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(JSON.parse(updatedRun.checkpoint!)).toEqual({
      kind: "choice_ask_v1",
      actions: [
        { id: "choice-1", label: "use secret-choice" },
        { id: "choice-2", label: "use plain" },
      ],
    });
    const events = await prisma.event.findMany({
      where: { threadId: f.thread.id },
      orderBy: { seq: "asc" },
    });
    expect(events.map((e) => e.type)).toEqual(["thread.message.created", "run.waiting_input"]);
    expect(published).toHaveLength(1);
  });

  it("enforces claimSteering ordering, trigger/origin filters, owner attribution, and connection metadata merges", async () => {
    const gmail1 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "gmail",
        displayName: "Gmail 1",
        status: "connected",
      },
    });
    const gmail2 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "composio",
        provider: "gmail",
        displayName: "Gmail 2",
        status: "connected",
      },
    });
    const cal1 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "googlecalendar",
        displayName: "Cal 1",
        status: "connected",
      },
    });
    const slack1 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "composio",
        provider: "slack",
        displayName: "Slack 1",
        status: "connected",
      },
    });

    const f = await seedRun({ connectionIds: [gmail1.id, cal1.id] });
    const msg1 = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 2,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Owner note" }] as never,
      },
    });
    const msg2 = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 3,
        role: "user",
        authorUserId: otherUserId,
        blocks: [{ kind: "text", text: "Other member note" }] as never,
      },
    });
    const msg3 = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 4,
        role: "user",
        authorUserId: null,
        clientNonce: "messaging:ext-1",
        blocks: [{ kind: "text", text: "External DM" }] as never,
      },
    });
    const s1 = await prisma.steeringMessage.create({
      data: {
        messageId: msg1.id,
        botId: f.bot.id,
        userId,
        connectionIds: [gmail2.id, "deleted-target"],
      },
    });
    await prisma.steeringMessage.create({
      data: {
        messageId: msg2.id,
        botId: f.bot.id,
        userId: otherUserId,
        connectionIds: [slack1.id],
      },
    });
    await prisma.steeringMessage.create({
      data: { messageId: msg3.id, botId: f.bot.id, userId },
    });

    // Stale fence leaves pending rows and task connectionIds untouched.
    expect(
      await claimSteering(prisma, {
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        leaseOwner: "worker-1",
        leaseFence: 1,
        seenIds: [],
      }),
    ).toEqual([]);
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).connectionIds,
    ).toEqual([gmail1.id, cal1.id]);

    // Valid fence claims in message seq order, merges same-provider gmail, retains missing ID, and
    // attributes only the authenticated owner message in ownerMessageIds.
    const claimed = await claimSteering(prisma, {
      threadId: f.thread.id,
      botId: f.bot.id,
      runId: f.run.id,
      leaseOwner: "worker-1",
      leaseFence: 2,
      seenIds: [],
    });
    expect(claimed.map((c) => c.text)).toEqual(["Owner note", "Other member note", "External DM"]);
    expect(claimed.filter((c) => c.ownerInput).map((c) => c.id)).toEqual([s1.id]);
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).ownerMessageIds,
    ).toEqual([msg1.id]);
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).connectionIds,
    ).toEqual([cal1.id, gmail2.id, "deleted-target", slack1.id]);

    // Creation intro must not swallow unassigned in-app (originTrigger: null) or messaging steering.
    const intro = await seedRun({ trigger: "created" });
    const introInAppMsg = await prisma.message.create({
      data: {
        threadId: intro.thread.id,
        seq: 2,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "In-app wait behind intro" }] as never,
      },
    });
    const introInAppSteer = await prisma.steeringMessage.create({
      data: {
        messageId: introInAppMsg.id,
        botId: intro.bot.id,
        userId,
        runId: intro.run.id,
        originTrigger: null,
      },
    });
    expect(
      await claimSteering(prisma, {
        threadId: intro.thread.id,
        botId: intro.bot.id,
        runId: intro.run.id,
        leaseOwner: "worker-1",
        leaseFence: 2,
        seenIds: [],
      }),
    ).toEqual([]);
    // Remove the in-app steering so finalizeRun resumes the held messaging inbound cleanly.
    await prisma.steeringMessage.delete({ where: { id: introInAppSteer.id } });
    const introMsg = await prisma.message.create({
      data: {
        threadId: intro.thread.id,
        seq: 3,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Wait behind intro" }] as never,
      },
    });
    await prisma.steeringMessage.create({
      data: { messageId: introMsg.id, botId: intro.bot.id, userId, originTrigger: "messaging" },
    });

    // Finalizing the intro resumes the held messaging inbound as a messaging continuation run.
    const finalized = await finalizeRun(prisma, {
      spaceId,
      threadId: intro.thread.id,
      botId: intro.bot.id,
      runId: intro.run.id,
      taskId: intro.task.id,
      attemptId: intro.attempt.id,
      leaseOwner: "worker-1",
      leaseFence: 2,
      outcome: "failed",
      error: "intro failed",
    });
    expect(finalized).toMatchObject({ continuationRunId: expect.any(String) });
    const contRun = await prisma.run.findUniqueOrThrow({
      where: { id: (finalized as { continuationRunId: string }).continuationRunId },
    });
    expect(contRun).toMatchObject({
      trigger: "messaging",
      sourceMessageId: introMsg.id,
      status: "queued",
    });

    // Direct-message run excludes channel_message rows when claiming steering.
    const dm = await seedRun({ trigger: "messaging" });
    const chMsg = await prisma.message.create({
      data: {
        threadId: dm.thread.id,
        seq: 2,
        role: "user",
        blocks: [
          {
            kind: "channel_message",
            provider: "slack",
            channelId: "C1",
            fromAddress: "U1",
            fromLabel: "Alice",
            text: "Channel ping",
          },
        ] as never,
      },
    });
    await prisma.steeringMessage.create({
      data: { messageId: chMsg.id, botId: dm.bot.id, userId, originTrigger: "messaging" },
    });
    expect(
      await claimSteering(prisma, {
        threadId: dm.thread.id,
        botId: dm.bot.id,
        runId: dm.run.id,
        leaseOwner: "worker-1",
        leaseFence: 2,
        seenIds: [],
      }),
    ).toEqual([]);

    // Attached held messaging steering authored by the same user without a messaging nonce
    // must NOT be treated as authenticated in-app ownerInput or added to ownerMessageIds.
    const heldOwnerRun = await seedRun({ trigger: "user" });
    const heldMsg = await prisma.message.create({
      data: {
        threadId: heldOwnerRun.thread.id,
        seq: 2,
        role: "user",
        authorUserId: userId,
        clientNonce: null,
        blocks: [{ kind: "text", text: "Held messaging row" }] as never,
      },
    });
    await prisma.steeringMessage.create({
      data: {
        messageId: heldMsg.id,
        botId: heldOwnerRun.bot.id,
        userId,
        runId: heldOwnerRun.run.id,
        originTrigger: "messaging",
      },
    });
    const heldClaimed = await claimSteering(prisma, {
      threadId: heldOwnerRun.thread.id,
      botId: heldOwnerRun.bot.id,
      runId: heldOwnerRun.run.id,
      leaseOwner: "worker-1",
      leaseFence: 2,
      seenIds: [],
    });
    expect(heldClaimed).toHaveLength(1);
    expect(heldClaimed[0]?.ownerInput).toBeFalsy();
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: heldOwnerRun.run.id } })).ownerMessageIds,
    ).toEqual([]);
  });

  it("builds a pending steering continuation with ordered connection merges and skips while a run is active", async () => {
    const gmail1 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "gmail",
        displayName: "Cont Gmail 1",
        status: "connected",
      },
    });
    const gmail2 = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "composio",
        provider: "gmail",
        displayName: "Cont Gmail 2",
        status: "connected",
      },
    });
    const f = await seedRun({ status: "running" });
    const m1 = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 2,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Batch 1" }] as never,
      },
    });
    const m2 = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 3,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Batch 2" }] as never,
      },
    });
    const mOther = await prisma.message.create({
      data: {
        threadId: f.thread.id,
        seq: 4,
        role: "user",
        blocks: [{ kind: "text", text: "Other origin" }] as never,
      },
    });
    const sm1 = await prisma.steeringMessage.create({
      data: { messageId: m1.id, botId: f.bot.id, userId, connectionIds: [gmail1.id] },
    });
    const sm2 = await prisma.steeringMessage.create({
      data: { messageId: m2.id, botId: f.bot.id, userId, connectionIds: [gmail2.id] },
    });
    const smOther = await prisma.steeringMessage.create({
      data: { messageId: mOther.id, botId: f.bot.id, userId, originTrigger: "messaging" },
    });

    // While an active run exists, createPendingSteeringRun returns null and touches nothing.
    expect(
      await prisma.$transaction((tx) =>
        createPendingSteeringRun(tx, { spaceId, threadId: f.thread.id, botId: f.bot.id }),
      ),
    ).toBeNull();
    expect(
      (await prisma.steeringMessage.findUniqueOrThrow({ where: { id: sm1.id } })).runId,
    ).toBeNull();

    // Once completed, it merges same-origin batch connectionIds and leaves other origin untouched.
    await prisma.run.update({ where: { id: f.run.id }, data: { status: "completed" } });
    const contId = await prisma.$transaction((tx) =>
      createPendingSteeringRun(tx, { spaceId, threadId: f.thread.id, botId: f.bot.id }),
    );
    expect(contId).toBeTruthy();
    const contRun = await prisma.run.findUniqueOrThrow({
      where: { id: contId! },
      include: { task: true },
    });
    expect(contRun).toMatchObject({ trigger: "follow_up", sourceMessageId: m2.id });
    expect(contRun.task.connectionIds).toEqual([gmail2.id]);
    expect((await prisma.steeringMessage.findUniqueOrThrow({ where: { id: sm2.id } })).runId).toBe(
      contId,
    );
    expect(
      (await prisma.steeringMessage.findUniqueOrThrow({ where: { id: smOther.id } })).runId,
    ).toBeNull();
  });

  it("retries finalizeRun on P2034 serialization conflict without duplicating terminal events or notifications", async () => {
    const f = await seedRun();
    const { fanout, published } = createFanout();
    let injected = false;
    const conflictingPrisma = prisma.$extends({
      query: {
        event: {
          async create({ args, query }) {
            if (!injected) {
              injected = true;
              throw Object.assign(new Error("serialization conflict"), { code: "P2034" });
            }
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    await expect(
      finalizeRun(
        conflictingPrisma,
        {
          spaceId,
          threadId: f.thread.id,
          botId: f.bot.id,
          runId: f.run.id,
          taskId: f.task.id,
          attemptId: f.attempt.id,
          leaseOwner: "worker-1",
          leaseFence: 2,
          outcome: "failed",
          error: "transient conflict test",
        },
        fanout,
      ),
    ).resolves.toEqual({ continuationRunId: null });
    expect(injected).toBe(true);
    expect(await prisma.event.count({ where: { runId: f.run.id, type: "run.failed" } })).toBe(1);
    expect(published).toHaveLength(1);
  });

  it("guards firstResponseAt with a CAS predicate when firstResponseAt is stamped before updateMany", async () => {
    const f = await seedRun();
    const earlier = new Date("2026-09-01T12:00:00.500Z");
    let stamped = false;

    const committed = await prisma.$transaction(async (tx) => {
      const wrappedTx = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "event") {
            return {
              ...target.event,
              async create(args: Parameters<typeof target.event.create>[0]) {
                const created = await target.event.create(args);
                if (!stamped) {
                  stamped = true;
                  await target.run.update({
                    where: { id: f.run.id },
                    data: { firstResponseAt: earlier },
                  });
                }
                return created;
              },
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return appendEventInTransaction(wrappedTx, {
        spaceId,
        threadId: f.thread.id,
        botId: f.bot.id,
        runId: f.run.id,
        type: "thread.progress",
        payload: { delta: "late race", streaming: true },
        lease: { owner: "worker-1", fence: 2 },
      });
    });
    expect(stamped).toBe(true);
    expect(committed.firstResponse).toBe(false);
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).firstResponseAt,
    ).toEqual(earlier);
  });

  it("compares modelCredentialId equality before pinning a steering continuation model", async () => {
    for (const [secondCredential, shouldPin] of [
      ["cred-a", true],
      ["cred-b", false],
    ] as const) {
      const f = await seedRun({ status: "completed" });
      const m1 = await prisma.message.create({
        data: {
          threadId: f.thread.id,
          seq: 2,
          role: "user",
          blocks: [{ kind: "text", text: "First pinned" }] as never,
        },
      });
      const m2 = await prisma.message.create({
        data: {
          threadId: f.thread.id,
          seq: 3,
          role: "user",
          blocks: [{ kind: "text", text: "Second pinned" }] as never,
        },
      });
      await prisma.steeringMessage.createMany({
        data: [
          {
            messageId: m1.id,
            botId: f.bot.id,
            userId,
            modelProvider: "openai-compatible",
            modelId: "private-model",
            modelCredentialId: "cred-a",
            thinkingLevel: "low",
          },
          {
            messageId: m2.id,
            botId: f.bot.id,
            userId,
            modelProvider: "openai-compatible",
            modelId: "private-model",
            modelCredentialId: secondCredential,
            thinkingLevel: "low",
          },
        ],
      });
      const contId = await prisma.$transaction((tx) =>
        createPendingSteeringRun(tx, { spaceId, threadId: f.thread.id, botId: f.bot.id }),
      );
      const contRun = await prisma.run.findUniqueOrThrow({ where: { id: contId! } });
      expect(contRun.modelPinned).toBe(shouldPin);
      expect(contRun.modelCredentialId).toBe(shouldPin ? "cred-a" : null);
    }
  });
});
