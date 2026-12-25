import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { expect, it } from "vitest";
import { readLive } from "./projection.js";

it.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)(
  "keeps private spaces, other users, unlisted bots and unsafe blocks out of a live broadcast",
  async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const userId = randomUUID(),
      member = randomUUID(),
      spaceId = randomUUID(),
      other = randomUUID(),
      createdAt = new Date();
    try {
      await prisma.organization.create({
        data: { id: spaceId, name: "Example", slug: spaceId, createdAt },
      });
      for (const id of [userId, member]) {
        await prisma.user.create({ data: { id, email: `${id}@example.test`, name: "Example" } });
        await prisma.member.create({
          data: {
            id: randomUUID(),
            role: "member",
            organizationId: spaceId,
            userId: id,
            createdAt,
          },
        });
      }
      for (const id of [spaceId, other]) {
        await prisma.space.create({ data: { id, organizationId: spaceId, name: "Studio" } });
        for (const person of [userId, member])
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              organizationId: spaceId,
              spaceId: id,
              userId: person,
              role: person === userId ? "owner" : "member",
              createdAt,
            },
          });
      }
      const add = async (name: string, space = spaceId, user = userId) => {
        const bot = await prisma.bot.create({
          data: { name, color: "ink", userId: user, spaceId: space },
        });
        const thread = await prisma.thread.create({
          data: { userId: user, spaceId: space, botId: bot.id },
        });
        const target = { botId: bot.id, threadId: thread.id };
        await prisma.message.create({
          data: {
            ...target,
            role: "bot",
            seq: 0,
            blocks: [{ kind: "text", text: `${name} ready` }],
          },
        });
        return target;
      };
      const a = await add("A"),
        b = await add("B"),
        privateBot = await add("private", other),
        stranger = await add("stranger", spaceId, member),
        unlisted = await add("unlisted");
      const config = {
        userId,
        spaceId,
        spaceName: "Studio",
        botIds: [a.botId, b.botId, privateBot.botId, stranger.botId],
      };
      const msg = async (seq: number, toBotId: string) =>
        prisma.message.create({
          data: {
            ...a,
            role: "bot",
            seq,
            blocks: [
              {
                kind: "bot_message_sent",
                text: "Help",
                intent: "request",
                toBotId,
                toBotName: "B",
                deliveryStatus: "waiting_peer",
              },
            ],
          },
        });
      await msg(1, unlisted.botId);
      await msg(2, stranger.botId);
      await msg(3, privateBot.botId);
      const request = await msg(4, b.botId);
      const task = await prisma.task.create({
        data: {
          ...a,
          userId,
          spaceId,
          prompt: "Please start",
          status: "completed",
        },
      });
      const run = await prisma.run.create({
        data: {
          ...a,
          taskId: task.id,
          userId,
          spaceId,
          status: "completed",
          trigger: "user",
        },
      });
      await prisma.message.create({
        data: {
          threadId: a.threadId,
          role: "user",
          authorUserId: userId,
          runId: run.id,
          seq: 5,
          blocks: [{ kind: "text", text: "Please start" }],
        },
      });
      await prisma.message.create({
        data: {
          threadId: a.threadId,
          role: "user",
          authorUserId: member,
          seq: 6,
          blocks: [{ kind: "text", text: "private" }],
        },
      });
      await prisma.message.create({
        data: { ...a, role: "bot", seq: 7, blocks: [{ kind: "text", text: "password: private" }] },
      });
      await prisma.scratchpadItem.create({
        data: {
          ...a,
          userId,
          spaceId,
          title: "Demo",
          notes: "private",
          kind: "held",
          status: "open",
        },
      });
      const live = await readLive(prisma, config);
      expect(live.floor.bots.map((b) => b.name).sort()).toEqual(["A", "B"]);
      expect(live.floor.exchanges).toHaveLength(1);
      expect(live.floor.exchanges[0]?.waiting).toBe(true);
      expect(live.floor.items[0]?.title).toBe("Demo");
      expect(live.messages.map((m) => m.text)).toEqual(
        expect.arrayContaining(["A ready", "B ready", "Please start", "…"]),
      );
      expect(JSON.stringify(live)).not.toMatch(/private|stranger|unlisted/);
      for (const id of [a.botId, b.botId, spaceId, userId, a.threadId, request.id])
        expect(JSON.stringify(live)).not.toContain(id);
      await prisma.message.create({
        data: {
          ...b,
          role: "bot",
          seq: 1,
          blocks: [
            {
              kind: "bot_message_sent",
              text: "Done",
              intent: "result",
              toBotId: a.botId,
              toBotName: "A",
              requestReceiptId: request.id,
            },
          ],
        },
      });
      const updated = await readLive(prisma, config);
      expect(updated.floor.exchanges.map((e) => e.kind)).toEqual(["request", "result"]);
      expect(updated.floor.exchanges[0]?.waiting).toBe(false);
      expect(updated.floor.exchanges[1]?.requestId).toBe(live.floor.exchanges[0]?.id);
      await expect(readLive(prisma, { ...config, spaceName: "renamed" })).rejects.toThrow("closed");
    } finally {
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, member] } } });
      await prisma.$disconnect();
      await pool.end();
    }
  },
);
