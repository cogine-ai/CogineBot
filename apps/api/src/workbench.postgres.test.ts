import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { readWorkbench } from "./router/workbench.js";

describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)("Bots workbench", () => {
  it("limits both ends and all count inputs to the viewer, even for a space owner", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    const createdAt = new Date();
    try {
      await prisma.organization.create({
        data: { id: spaceId, slug: spaceId, name: "Example", createdAt },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId: spaceId, name: "Studio" } });
      async function pair(userId: string, role: string) {
        await prisma.user.create({
          data: { id: userId, name: role, email: `${userId}@example.test` },
        });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId: spaceId, userId, role, createdAt },
        });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), spaceId, organizationId: spaceId, userId, role, createdAt },
        });
        return Promise.all(
          ["A", "B"].map(async (name) => {
            const bot = await prisma.bot.create({ data: { name, color: "ink", spaceId, userId } });
            const thread = await prisma.thread.create({ data: { botId: bot.id, spaceId, userId } });
            return { botId: bot.id, threadId: thread.id };
          }),
        );
      }
      const [a, b] = await pair(owner, "owner");
      const [x, y] = await pair(member, "member");
      async function send(
        from: typeof a,
        to: typeof b,
        seq: number,
        intent = "request",
        requestReceiptId?: string,
        deliveryStatus = "waiting_peer",
        outcomeUnknown = false,
      ) {
        return prisma.message.create({
          data: {
            ...from!,
            role: "bot",
            seq,
            blocks: [
              {
                kind: "bot_message_sent",
                toBotName: "Target",
                toBotId: to!.botId,
                intent,
                text: "Draft",
                deliveryStatus,
                ...(outcomeUnknown && { outcomeUnknown: true }),
                ...(requestReceiptId ? { requestReceiptId } : {}),
              },
            ],
          },
        });
      }
      await send(x, y, 0);
      await send(x, a, 1);
      await send(a, x, 0);
      const scope = { spaceId, userId: owner };
      const before = await readWorkbench(prisma, scope, "UTC");
      expect(before.bots.map((bot) => bot.id).sort()).toEqual([a!.botId, b!.botId].sort());
      expect(before.exchanges).toEqual([]);
      const request = await send(a, b, 1);
      await send(b, a, 0, "status", request.id);
      const progress = await readWorkbench(prisma, scope, "UTC");
      expect(progress.exchanges).toHaveLength(2);
      expect(progress.exchanges.find((e) => e.id === request.id)?.waiting).toBe(true);
      const result = await send(b, a, 1, "result", request.id);
      const after = await readWorkbench(prisma, scope, "UTC");
      expect(after.exchanges.filter((e) => e.kind === "request")).toMatchObject([
        { waiting: false },
      ]);
      expect(after.exchanges.filter((e) => e.requestId === request.id)).toHaveLength(2);
      expect(
        (await readWorkbench(prisma, { spaceId, userId: member }, "UTC")).exchanges,
      ).toHaveLength(1);
      // A stale waiting receipt must not resurrect a settled request at midnight.
      const yesterday = new Date(Date.parse(after.dayStart) - 60000);
      const pending = await send(a, b, 2);
      const revoked = await send(a, b, 3);
      const stopped = await send(b, a, 2, "result", revoked.id, "policy_disabled");
      const silent = await send(a, b, 4);
      const missing = await send(b, a, 3, "result", silent.id, "completed", true);
      const changed = await readWorkbench(prisma, scope, "UTC");
      expect(changed.exchanges.find((e) => e.id === missing.id)).toMatchObject({
        kind: "stopped",
        requestId: silent.id,
      });
      expect(changed.exchanges.find((e) => e.id === silent.id)?.waiting).toBe(false);
      expect(changed.exchanges.find((e) => e.id === stopped.id)).toMatchObject({
        kind: "stopped",
        requestId: revoked.id,
      });
      expect(changed.exchanges.find((e) => e.id === revoked.id)?.waiting).toBe(false);
      await prisma.message.updateMany({
        where: { id: { in: [request.id, result.id, pending.id, revoked.id, stopped.id] } },
        data: { createdAt: yesterday },
      });
      const nextDay = await readWorkbench(prisma, scope, "UTC");
      expect(nextDay.exchanges.filter((e) => e.waiting).map((e) => e.id)).toEqual([pending.id]);
      expect(nextDay.exchanges.some((e) => e.id === result.id)).toBe(false);
    } finally {
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: { in: [owner, member] } } });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
