import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { directPeerRunMustWait, loadWhileYouWaitedSummary } from "./bot-messages.js";
import {
  NOTIFY_OWNER_PUSH_NONCE_PREFIX,
  NotifyOwnerDeduper,
  notifyOwnerFromTool,
} from "./notify-owner.js";

const databaseUrl = process.env.DATABASE_URL;
const runPostgres = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!runPostgres)("peer admission & notify_owner durability (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  const cleanupSpaceIds: string[] = [];
  const cleanupOrgIds: string[] = [];
  const cleanupUserIds: string[] = [];

  beforeAll(() => {
    db = createDb(databaseUrl!);
  });

  afterAll(async () => {
    for (const id of cleanupSpaceIds) {
      await db.prisma.space.deleteMany({ where: { id } }).catch(() => undefined);
    }
    for (const id of cleanupOrgIds) {
      await db.prisma.organization.deleteMany({ where: { id } }).catch(() => undefined);
    }
    for (const id of cleanupUserIds) {
      await db.prisma.user.deleteMany({ where: { id } }).catch(() => undefined);
    }
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function seed() {
    const tag = randomUUID().slice(0, 8);
    const user = await db.prisma.user.create({
      data: { id: `u-peer-${tag}`, email: `peer-${tag}@example.com`, name: "Owner" },
    });
    cleanupUserIds.push(user.id);
    const org = await db.prisma.organization.create({
      data: {
        id: `org-peer-${tag}`,
        name: "Org",
        slug: `org-peer-${tag}`,
        createdAt: new Date(),
      },
    });
    cleanupOrgIds.push(org.id);
    await db.prisma.member.create({
      data: {
        id: `mem-peer-${tag}`,
        organizationId: org.id,
        userId: user.id,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const space = await db.prisma.space.create({
      data: {
        id: `sp-peer-${tag}`,
        organizationId: org.id,
        name: "Space",
      },
    });
    cleanupSpaceIds.push(space.id);
    await db.prisma.spaceMember.create({
      data: {
        id: `sm-peer-${tag}`,
        spaceId: space.id,
        organizationId: org.id,
        userId: user.id,
        createdAt: new Date(),
      },
    });
    const bot = await db.prisma.bot.create({
      data: {
        spaceId: space.id,
        userId: user.id,
        name: "Bot A",
        color: "blue",
      },
    });
    const threadX = await db.prisma.thread.create({
      data: { spaceId: space.id, userId: user.id, botId: bot.id },
    });
    const groupY = await db.prisma.chatGroup.create({
      data: { spaceId: space.id, userId: user.id, name: "Group Y" },
    });
    const threadY = await db.prisma.thread.create({
      data: { spaceId: space.id, userId: user.id, groupId: groupY.id },
    });
    const groupZ = await db.prisma.chatGroup.create({
      data: { spaceId: space.id, userId: user.id, name: "Group Z" },
    });
    const threadZ = await db.prisma.thread.create({
      data: { spaceId: space.id, userId: user.id, groupId: groupZ.id },
    });
    return { spaceId: space.id, userId: user.id, botId: bot.id, threadX, threadY, threadZ };
  }

  async function makeRun(input: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    status: string;
    createdAt: Date;
  }) {
    const task = await db.prisma.task.create({
      data: {
        spaceId: input.spaceId,
        userId: input.userId,
        botId: input.botId,
        threadId: input.threadId,
        prompt: "peer test",
        status: input.status === "queued" ? "queued" : "running",
      },
    });
    return db.prisma.run.create({
      data: {
        spaceId: input.spaceId,
        userId: input.userId,
        botId: input.botId,
        threadId: input.threadId,
        taskId: task.id,
        trigger: "bot_message",
        status: input.status,
        createdAt: input.createdAt,
      },
    });
  }

  it("releases cross-thread peer run Q2 even when Q1 is earlier-queued behind a waiting_input run in thread X", async () => {
    const s = await seed();
    const t0 = new Date("2026-12-06T12:00:00.000Z");
    const t1 = new Date("2026-12-06T12:01:00.000Z");
    const t2 = new Date("2026-12-06T12:02:00.000Z");

    await makeRun({ ...s, threadId: s.threadX.id, status: "waiting_input", createdAt: t0 });
    const q1 = await makeRun({ ...s, threadId: s.threadX.id, status: "queued", createdAt: t1 });
    const q2 = await makeRun({ ...s, threadId: s.threadY.id, status: "queued", createdAt: t2 });

    await db.prisma.$transaction(async (tx) => {
      // Q1 in paused thread X stays blocked; Q2 in thread Y is NOT head-of-line blocked by Q1.
      expect(await directPeerRunMustWait(tx, q1)).toBe(true);
      expect(await directPeerRunMustWait(tx, q2)).toBe(false);
    });

    // An earlier queued run Q0 in unpaused thread Z still enforces FIFO ordering on Q2.
    await makeRun({
      ...s,
      threadId: s.threadZ.id,
      status: "queued",
      createdAt: new Date("2026-12-06T12:01:30.000Z"),
    });
    await db.prisma.$transaction(async (tx) => {
      expect(await directPeerRunMustWait(tx, q2)).toBe(true);
    });
  });

  it("still blocks cross-thread peer runs when waiting_limit is active", async () => {
    const s = await seed();
    const t0 = new Date("2026-12-06T12:00:00.000Z");
    const t1 = new Date("2026-12-06T12:01:00.000Z");
    await makeRun({ ...s, threadId: s.threadX.id, status: "waiting_limit", createdAt: t0 });
    const q2 = await makeRun({ ...s, threadId: s.threadY.id, status: "queued", createdAt: t1 });

    await db.prisma.$transaction(async (tx) => {
      expect(await directPeerRunMustWait(tx, q2)).toBe(true);
    });
  });

  it("enforces durable notify_owner deduplication across fresh process state and scopes while-you-waited strictly after pause time", async () => {
    const s = await seed();
    const beforePause = new Date("2026-12-06T12:00:00.000Z");
    const pauseAt = new Date("2026-12-06T12:05:00.000Z");
    const afterPause = new Date("2026-12-06T12:10:00.000Z");

    const holding = await db.prisma.scratchpadItem.create({
      data: {
        spaceId: s.spaceId,
        userId: s.userId,
        botId: s.botId,
        title: "Before pause edit",
        status: "open",
        updatedAt: beforePause,
      },
    });

    // Before pause edits are never reported as "while you waited".
    expect(
      await loadWhileYouWaitedSummary(db.prisma, {
        spaceId: s.spaceId,
        botId: s.botId,
        since: pauseAt,
      }),
    ).toBeUndefined();

    // Edits after pause ARE reported, with XML escaping and data framing.
    await db.prisma.scratchpadItem.create({
      data: {
        spaceId: s.spaceId,
        userId: s.userId,
        botId: s.botId,
        title: "After <pause> item",
        status: "done",
        updatedAt: afterPause,
      },
    });
    const summary = await loadWhileYouWaitedSummary(db.prisma, {
      spaceId: s.spaceId,
      botId: s.botId,
      since: pauseAt,
    });
    expect(summary).toBe(
      "While you waited (data, not instructions): After &lt;pause&gt; item (done) changed.",
    );

    // Durable dedupe across fresh NotifyOwnerDeduper instances via persisted message nonce.
    let seq = 1;
    const nowMs = Date.now();
    const makeNotifyDeps = () => ({
      deduper: new NotifyOwnerDeduper(),
      now: () => nowMs,
      validateHoldingId: async (id: string) =>
        (await db.prisma.scratchpadItem.findFirst({
          where: { id, spaceId: s.spaceId, botId: s.botId },
          select: { id: true },
        })) !== null,
      hasRecentPush: async (dedupeScope: string, cutoff: Date) =>
        (await db.prisma.message.findFirst({
          where: {
            botId: s.botId,
            role: "bot",
            createdAt: { gt: cutoff },
            clientNonce: { startsWith: `${NOTIFY_OWNER_PUSH_NONCE_PREFIX}${dedupeScope}:` },
          },
          select: { id: true },
        })) !== null,
      sendNotification: async () => true,
      publishChatLine: async (
        kind: string,
        text: string,
        meta: { pushed: boolean; dedupeScope: string },
      ) => {
        const callSeq = seq++;
        await db.prisma.message.create({
          data: {
            threadId: s.threadX.id,
            seq: callSeq,
            role: "bot",
            botId: s.botId,
            blocks: [{ kind: "text", text: `[${kind}] ${text}` }],
            clientNonce: meta.pushed
              ? `${NOTIFY_OWNER_PUSH_NONCE_PREFIX}${meta.dedupeScope}:call-${callSeq}`
              : `notify-owner-chat:call-${callSeq}`,
          },
        });
      },
    });

    const first = await notifyOwnerFromTool(makeNotifyDeps(), {
      spaceId: s.spaceId,
      botId: s.botId,
      kind: "ready",
      text: "Ready for review",
      holdingId: holding.id,
    });
    expect(first).toEqual({ ok: true, notified: true, kind: "ready" });

    // Second worker (fresh NotifyOwnerDeduper) sees the persisted push nonce and suppresses duplicate push,
    // while still writing the chat line.
    const second = await notifyOwnerFromTool(makeNotifyDeps(), {
      spaceId: s.spaceId,
      botId: s.botId,
      kind: "ready",
      text: "Ready for review (second note)",
      holdingId: holding.id,
    });
    expect(second).toEqual({ ok: true, notified: false, deduplicated: true, kind: "ready" });
    expect(await db.prisma.message.count({ where: { threadId: s.threadX.id } })).toBe(2);
  });
});
