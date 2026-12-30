import { afterAll, describe, expect, it } from "vitest";
import { createDb, type PrismaClient } from "./client.js";
import { provisionMessagingIdentity } from "./messaging.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("provisionMessagingIdentity (PostgreSQL)", () => {
  const provider = "sendblue";
  const address = "+15550001111";
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let provisioned: { userId: string; spaceId: string; botId: string } | null = null;

  afterAll(async () => {
    if (provisioned) {
      await prisma.messagingIdentity.deleteMany({ where: { provider, address } });
      await prisma.organization.deleteMany({ where: { id: provisioned.spaceId } });
      await prisma.user.deleteMany({ where: { id: provisioned.userId } });
    }
    await close?.();
  });

  it("provisions a user, workspace, bot, thread, and messaging identity row", async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };

    const result = await provisionMessagingIdentity(
      prisma,
      { provider, address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    provisioned = result;

    expect(result.created).toBe(true);
    expect(result.provider).toBe(provider);
    expect(result.address).toBe(address);

    const user = await prisma.user.findUnique({
      where: { id: result.userId },
      include: { accounts: true, members: true },
    });
    expect(user).toBeTruthy();
    expect(user!.email).toMatch(/^msg-[a-f0-9]{32}@messaging\.invalid$/);
    expect(user!.accounts).toHaveLength(0);
    expect(user!.members).toHaveLength(1);
    expect(user!.members[0]!.organizationId).toBe(result.spaceId);
    expect(user!.members[0]!.role).toBe("owner");

    const org = await prisma.organization.findUnique({ where: { id: result.spaceId } });
    expect(org!.name).toBe("Personal");
    expect(org!.slug).toBe(`user-${result.userId.slice(0, 12)}`);

    const space = await prisma.space.findUnique({
      where: { id: result.spaceId },
      include: { memberships: true },
    });
    expect(space).toMatchObject({
      organizationId: org!.id,
      name: "Personal",
    });
    expect(space!.memberships).toEqual([expect.objectContaining({ userId: result.userId })]);

    const bot = await prisma.bot.findUnique({
      where: { id: result.botId },
      include: { thread: true },
    });
    expect(bot).toBeTruthy();
    expect(bot!.spaceId).toBe(result.spaceId);
    expect(bot!.userId).toBe(result.userId);
    expect(bot!.thread).toBeTruthy();
    expect(result.threadId).toBe(bot!.thread!.id);

    const identity = await prisma.messagingIdentity.findUnique({
      where: { provider_address: { provider, address } },
    });
    expect(identity).toBeTruthy();
    expect(identity!.userId).toBe(result.userId);
    expect(identity!.spaceId).toBe(result.spaceId);
    expect(identity!.botId).toBe(result.botId);
    expect(identity!.dmThreadId).toBeNull();
    expect(identity!.outboundSinceInbound).toBe(0);
    expect(identity!.verifiedAt).toBeNull();

    // bootstrap parity: same surrounding rows the auth signup hook creates
    const memories = await prisma.memoryDocument.findMany({
      where: { spaceId: result.spaceId, userId: result.userId },
    });
    expect(memories.some((m) => m.scope === "user" && m.path === "MEMORY.md")).toBe(true);
    expect(memories.some((m) => m.scope === "bot" && m.botId === result.botId)).toBe(true);
    const pref = await prisma.notificationPreference.findFirst({
      where: { spaceId: result.spaceId, userId: result.userId },
    });
    expect(pref).toBeTruthy();
  });

  it("does not let a texter claim deployment ownership", async () => {
    const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    expect(settings?.ownerUserId ?? null).not.toBe(provisioned!.userId);
  });

  it("is idempotent for a repeat inbound from the same address", async () => {
    const again = await provisionMessagingIdentity(
      prisma,
      { provider, address },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );

    expect(again.created).toBe(false);
    expect(again.userId).toBe(provisioned!.userId);
    expect(again.spaceId).toBe(provisioned!.spaceId);
    expect(again.botId).toBe(provisioned!.botId);

    const users = await prisma.user.findMany({
      where: { id: provisioned!.userId },
    });
    expect(users).toHaveLength(1);
    const identities = await prisma.messagingIdentity.findMany({ where: { provider, address } });
    expect(identities).toHaveLength(1);
  });

  it("does not reuse a legacy synthetic email without an identity binding", async () => {
    const partialAddress = "+15550002222";
    // This could be an abandoned attempt or an attacker registration. An
    // email address alone cannot distinguish those origins.
    const orphan = await prisma.user.create({
      data: {
        id: `partial${Date.now()}`,
        name: "Sendblue 2222",
        email: "msg-sendblue15550002222@messaging.invalid",
        emailVerified: false,
      },
    });
    try {
      const result = await provisionMessagingIdentity(
        prisma,
        { provider, address: partialAddress },
        { signupsEnabled: undefined, signupAllowlist: undefined },
      );

      expect(result.created).toBe(true);
      expect(result.userId).not.toBe(orphan.id);
      const identity = await prisma.messagingIdentity.findUnique({
        where: { provider_address: { provider, address: partialAddress } },
      });
      expect(identity).toBeTruthy();
      const bots = await prisma.bot.findMany({
        where: { spaceId: result.spaceId, userId: result.userId },
      });
      expect(bots).toHaveLength(1);

      await prisma.messagingIdentity.deleteMany({ where: { provider, address: partialAddress } });
      await prisma.organization.deleteMany({ where: { id: result.spaceId } });
      await prisma.user.deleteMany({ where: { id: result.userId } });
    } finally {
      await prisma.user.deleteMany({ where: { id: orphan.id } });
    }
  });

  it("resumes after a partial attempt that reached createBot, reusing the orphaned bot", async () => {
    const partialAddress = "+15550003333";
    // First attempt: let it provision fully, then delete only the identity row.
    const first = await provisionMessagingIdentity(
      prisma,
      { provider, address: partialAddress },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    await prisma.messagingIdentity.deleteMany({ where: { provider, address: partialAddress } });
    try {
      const second = await provisionMessagingIdentity(
        prisma,
        { provider, address: partialAddress },
        { signupsEnabled: undefined, signupAllowlist: undefined },
      );

      expect(second.userId).toBe(first.userId);
      expect(second.spaceId).toBe(first.spaceId);
      expect(second.botId).toBe(first.botId);
      const bots = await prisma.bot.findMany({
        where: { spaceId: first.spaceId, userId: first.userId },
      });
      expect(bots).toHaveLength(1);
    } finally {
      await prisma.messagingIdentity.deleteMany({ where: { provider, address: partialAddress } });
      await prisma.organization.deleteMany({ where: { id: first.spaceId } });
      await prisma.user.deleteMany({ where: { id: first.userId } });
    }
  });

  it("rejects malformed addresses and throws when an existing identity has no thread", async () => {
    for (const bad of ["", "+1 (555) 123-4567", "has space", "a".repeat(129)]) {
      await expect(
        provisionMessagingIdentity(
          prisma,
          { provider, address: bad },
          { signupsEnabled: undefined, signupAllowlist: undefined },
        ),
      ).rejects.toThrow(/Invalid messaging address/);
    }

    const noThreadAddress = "+15550004444";
    const created = await provisionMessagingIdentity(
      prisma,
      { provider, address: noThreadAddress },
      { signupsEnabled: undefined, signupAllowlist: undefined },
    );
    try {
      await prisma.thread.deleteMany({ where: { botId: created.botId } });
      await expect(
        provisionMessagingIdentity(
          prisma,
          { provider, address: noThreadAddress },
          { signupsEnabled: undefined, signupAllowlist: undefined },
        ),
      ).rejects.toThrow(/thread/i);
    } finally {
      await prisma.messagingIdentity.deleteMany({
        where: { provider, address: noThreadAddress },
      });
      await prisma.organization.deleteMany({ where: { id: created.spaceId } });
      await prisma.user.deleteMany({ where: { id: created.userId } });
    }
  });

  it("resolves the winning bot and thread on a concurrent create race and propagates DB failures", async () => {
    const raceAddress = "+15550005555";
    let winner: { userId: string; spaceId: string; botId: string; threadId: string } | null = null;
    try {
      // Seed the loser's user/space/bot first, then race a distinct winning bot on identity insert.
      const seeded = await provisionMessagingIdentity(
        prisma,
        { provider, address: raceAddress },
        { signupsEnabled: undefined, signupAllowlist: undefined },
      );
      await prisma.messagingIdentity.deleteMany({ where: { provider, address: raceAddress } });
      const winnerBot = await prisma.bot.create({
        data: { spaceId: seeded.spaceId, userId: seeded.userId, name: "Winner", color: "blue" },
      });
      const winnerThread = await prisma.thread.create({
        data: { spaceId: seeded.spaceId, userId: seeded.userId, botId: winnerBot.id },
      });
      winner = {
        userId: seeded.userId,
        spaceId: seeded.spaceId,
        botId: winnerBot.id,
        threadId: winnerThread.id,
      };

      const racingPrisma = prisma.$extends({
        query: {
          messagingIdentity: {
            async create({ args, query }) {
              await prisma.messagingIdentity.create({
                data: {
                  provider,
                  address: raceAddress,
                  userId: seeded.userId,
                  spaceId: seeded.spaceId,
                  botId: winnerBot.id,
                },
              });
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;

      const result = await provisionMessagingIdentity(
        racingPrisma,
        { provider, address: raceAddress },
        { signupsEnabled: undefined, signupAllowlist: undefined },
      );
      expect(result).toEqual({
        provider,
        address: raceAddress,
        userId: winner.userId,
        spaceId: winner.spaceId,
        botId: winner.botId,
        threadId: winner.threadId,
        created: false,
      });

      // Non-unique DB errors on user.create must propagate instead of being treated as races.
      const brokenPrisma = prisma.$extends({
        query: {
          user: {
            async create() {
              throw new Error("database unavailable");
            },
          },
        },
      }) as unknown as PrismaClient;
      await expect(
        provisionMessagingIdentity(
          brokenPrisma,
          { provider, address: "+15550006666" },
          { signupsEnabled: undefined, signupAllowlist: undefined },
        ),
      ).rejects.toThrow("database unavailable");
    } finally {
      await prisma.messagingIdentity.deleteMany({ where: { provider, address: raceAddress } });
      if (winner) {
        await prisma.organization.deleteMany({ where: { id: winner.spaceId } });
        await prisma.user.deleteMany({ where: { id: winner.userId } });
      }
    }
  });

  it("keeps punctuation, long addresses, case, and tuple boundaries distinct", async () => {
    const requests = [
      ["slack", "a-b"],
      ["slack", "ab"],
      ["slack", "AB"],
      ["slack", `${"a".repeat(70)}1`],
      ["slack", `${"a".repeat(70)}2`],
      ["slack-a", "b"],
    ] as const;
    const results: Array<{ provider: string; address: string; userId: string; spaceId: string }> =
      [];
    try {
      for (const [reqProvider, reqAddress] of requests) {
        results.push(
          await provisionMessagingIdentity(
            prisma,
            { provider: reqProvider, address: reqAddress },
            { signupsEnabled: "true", signupAllowlist: "" },
          ),
        );
      }
      expect(new Set(results.map((r) => r.userId)).size).toBe(requests.length);
    } finally {
      for (const r of results) {
        await prisma.messagingIdentity.deleteMany({
          where: { provider: r.provider, address: r.address },
        });
        await prisma.organization.deleteMany({ where: { id: r.spaceId } });
        await prisma.user.deleteMany({ where: { id: r.userId } });
      }
    }
  });
});
