import type { Actor } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import { createRepos } from "./repos.js";
import { BotSectionNameConflictError, IsolationError } from "./scope.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("sidebar group undo (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `section-user-${suffix}`;
  const otherUserId = `section-other-user-${suffix}`;
  const spaceId = `section-space-${suffix}`;
  const otherSpaceId = `section-other-space-${suffix}`;
  const organizationId = `section-org-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@example.test`,
    isDeploymentOwner: false,
  };
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Section tester", email: actor.email },
        { id: otherUserId, name: "Other section tester", email: `${otherUserId}@example.test` },
      ],
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Section Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "General", isDefault: true },
        { id: otherSpaceId, organizationId, name: "Other", isDefault: false },
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("reorders owned sidebar bots without changing activity times or hidden rows", async () => {
    const space = await prisma.space.create({
      data: { id: `ordering-${suffix}`, organizationId, name: "Ordering" },
    });
    const updatedAt = new Date("2025-01-02T03:04:05.123Z");
    const common = { spaceId: space.id, userId, color: "blue", updatedAt };
    const first = `first-${suffix}`;
    const second = `second-${suffix}`;
    const archived = `archived-${suffix}`;
    const shared = `shared-${suffix}`;
    await prisma.bot.createMany({
      data: [
        { ...common, id: first, name: "First", position: 0 },
        { ...common, id: second, name: "Second", position: 1 },
        { ...common, id: archived, name: "Archive", position: 2, archivedAt: updatedAt },
        {
          ...common,
          id: shared,
          name: "Team",
          position: 3,
          sharedChat: true,
          teamAccessKey: shared,
        },
      ],
    });

    const repos = createRepos(prisma);
    await repos.reorderBots({ ...actor, spaceId: space.id }, [second, first]);
    expect(
      await prisma.bot.findMany({
        where: { spaceId: space.id },
        orderBy: { position: "asc" },
        select: { id: true, position: true, updatedAt: true },
      }),
    ).toEqual([
      { id: second, position: 0, updatedAt },
      { id: first, position: 1, updatedAt },
      { id: archived, position: 2, updatedAt },
      { id: shared, position: 3, updatedAt },
    ]);
  });

  it("retries the real unique-key race with a regular same-name create and restores archived members", async () => {
    const section = await prisma.botSection.create({ data: { spaceId, userId, name: "Product" } });
    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: "Planner",
        color: "blue",
        sectionId: section.id,
        archivedAt: new Date(),
      },
    });
    const group = await prisma.chatGroup.create({
      data: { spaceId, userId, name: "Planning", sectionId: section.id, archivedAt: new Date() },
    });
    const snapshot = await createRepos(prisma).removeBotSection(actor, section.id);
    const concurrentBot = await prisma.bot.create({
      data: { spaceId, userId, name: "Concurrent creator", color: "blue" },
    });
    let winnerId: string | undefined;
    const conflicts: string[] = [];
    const racingPrisma = prisma.$extends({
      query: {
        botSection: {
          async create({ args, query }) {
            // The restore transaction has already read its Serializable snapshot.
            // This ordinary create commits on a separate connection before its INSERT.
            if (!winnerId) {
              const winner = await createRepos(prisma).createBotSection(actor, {
                botId: concurrentBot.id,
                name: "Product",
              });
              winnerId = winner.id;
            }
            try {
              return await query(args);
            } catch (error) {
              if (error && typeof error === "object" && "code" in error)
                conflicts.push(String(error.code));
              throw error;
            }
          },
        },
      },
    });

    const restored = await createRepos(racingPrisma as unknown as PrismaClient).restoreBotSection(
      actor,
      snapshot,
    );

    expect(conflicts).toEqual(["P2002"]);
    expect(restored.id).toBe(winnerId);
    expect(await prisma.botSection.count({ where: { spaceId, userId, name: "Product" } })).toBe(1);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).toMatchObject({
      sectionId: winnerId,
      archivedAt: expect.any(Date),
    });
    expect(await prisma.chatGroup.findUniqueOrThrow({ where: { id: group.id } })).toMatchObject({
      sectionId: winnerId,
      archivedAt: expect.any(Date),
    });
  });

  it("rejects an existing name atomically without moving or unpinning the target", async () => {
    const existing = await prisma.botSection.create({
      data: { spaceId, userId, name: "Existing" },
    });
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Unmoved", color: "blue", pinned: true },
    });

    await expect(
      createRepos(prisma).createBotSection(actor, {
        botId: bot.id,
        name: existing.name,
      }),
    ).rejects.toBeInstanceOf(BotSectionNameConflictError);

    expect(await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).toMatchObject({
      sectionId: null,
      pinned: true,
    });
    expect(await prisma.botSection.count({ where: { spaceId, userId, name: existing.name } })).toBe(
      1,
    );
  });
  it("rejects client-supplied historical reserved names through both restore paths", async () => {
    const section = await prisma.botSection.create({
      data: { spaceId, userId, name: "Unassigned" },
    });
    const repos = createRepos(prisma);
    await repos.updateBotSection(actor, { sectionId: section.id, name: "Legacy renamed" });
    await expect(
      repos.updateBotSection(actor, { sectionId: section.id, name: "Unassigned" }),
    ).rejects.toThrow();

    await expect(
      repos.restoreBotSectionName(actor, {
        sectionId: section.id,
        name: "Unassigned",
        expectedName: "Legacy renamed",
      }),
    ).rejects.toThrow();

    const snapshot = await repos.removeBotSection(actor, section.id);
    await expect(
      repos.restoreBotSection(actor, {
        ...snapshot,
        section: { ...snapshot.section, name: "Unassigned" },
      }),
    ).rejects.toThrow();

    expect(await prisma.botSection.findUnique({ where: { id: section.id } })).toBeNull();
  });

  it("keeps a concurrent rename when the expected-name update no longer matches", async () => {
    const section = await prisma.botSection.create({ data: { spaceId, userId, name: "Current" } });
    const racingPrisma = prisma.$extends({
      query: {
        botSection: {
          async update({ args, query }) {
            await prisma.botSection.update({ where: { id: section.id }, data: { name: "Later" } });
            return query(args);
          },
        },
      },
    });

    await expect(
      createRepos(racingPrisma as unknown as PrismaClient).restoreBotSectionName(actor, {
        sectionId: section.id,
        name: "Previous",
        expectedName: "Current",
      }),
    ).rejects.toBeInstanceOf(BotSectionNameConflictError);

    expect(await prisma.botSection.findUniqueOrThrow({ where: { id: section.id } })).toMatchObject({
      name: "Later",
    });
  });

  it("scopes listBotSections, creates sections for pinned bots/groups atomically, and rejects invalid targets", async () => {
    const isolatedSpace = await prisma.space.create({
      data: { id: `list-create-${suffix}`, organizationId, name: "ListCreate" },
    });
    const scopedActor: Actor = { ...actor, spaceId: isolatedSpace.id };
    const repos = createRepos(prisma);

    const ownSection = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Own" },
    });
    await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "Foreign" },
    });
    await prisma.botSection.create({
      data: { spaceId: otherSpaceId, userId, name: "OtherSpace" },
    });
    expect((await repos.listBotSections(scopedActor)).map((row) => row.id)).toEqual([
      ownSection.id,
    ]);

    const pinnedBot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Pinned Bot", color: "blue", pinned: true },
    });
    const pinnedGroup = await prisma.chatGroup.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Pinned Group", pinned: true },
    });
    const botSection = await repos.createBotSection(scopedActor, {
      botId: pinnedBot.id,
      name: "  Product  ",
    });
    const groupSection = await repos.createBotSection(scopedActor, {
      groupId: pinnedGroup.id,
      name: "  Design  ",
    });
    expect(botSection.name).toBe("Product");
    expect(groupSection.name).toBe("Design");
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: pinnedBot.id } })).toMatchObject({
      sectionId: botSection.id,
      pinned: false,
    });
    expect(
      await prisma.chatGroup.findUniqueOrThrow({ where: { id: pinnedGroup.id } }),
    ).toMatchObject({
      sectionId: groupSection.id,
      pinned: false,
    });

    // Duplicate group name rejects without moving/unpinning the target group.
    const untouchedGroup = await prisma.chatGroup.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Untouched Group", pinned: true },
    });
    await expect(
      repos.createBotSection(scopedActor, { groupId: untouchedGroup.id, name: "Design" }),
    ).rejects.toBeInstanceOf(BotSectionNameConflictError);
    expect(
      await prisma.chatGroup.findUniqueOrThrow({ where: { id: untouchedGroup.id } }),
    ).toMatchObject({ sectionId: null, pinned: true });

    // Rolls back a newly created section if the membership write fails inside the transaction.
    const rollbackBot = await prisma.bot.create({
      data: {
        spaceId: isolatedSpace.id,
        userId,
        name: "Rollback Bot",
        color: "blue",
        pinned: true,
      },
    });
    const failingPrisma = prisma.$extends({
      query: {
        bot: {
          async update() {
            throw new Error("membership write failed");
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(
      createRepos(failingPrisma).createBotSection(scopedActor, {
        botId: rollbackBot.id,
        name: "RolledBack",
      }),
    ).rejects.toThrow("membership write failed");
    expect(
      await prisma.botSection.findFirst({
        where: { spaceId: isolatedSpace.id, userId, name: "RolledBack" },
      }),
    ).toBeNull();
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: rollbackBot.id } })).toMatchObject({
      sectionId: null,
      pinned: true,
    });

    // Rejects missing, ambiguous, foreign, and archived targets.
    const foreignBot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "Foreign", color: "blue" },
    });
    const archivedBot = await prisma.bot.create({
      data: {
        spaceId: isolatedSpace.id,
        userId,
        name: "Archived",
        color: "blue",
        archivedAt: new Date(),
      },
    });
    for (const target of [
      {},
      { botId: foreignBot.id },
      { botId: archivedBot.id },
      { botId: pinnedBot.id, groupId: pinnedGroup.id },
    ]) {
      await expect(
        repos.createBotSection(scopedActor, { ...target, name: "Rejected" }),
      ).rejects.toBeInstanceOf(IsolationError);
    }
    expect(
      await prisma.botSection.findFirst({
        where: { spaceId: isolatedSpace.id, userId, name: "Rejected" },
      }),
    ).toBeNull();
  });

  it("reserves localized/Unicode system names across create, rename, and restore", async () => {
    const isolatedSpace = await prisma.space.create({
      data: { id: `reserved-${suffix}`, organizationId, name: "Reserved" },
    });
    const scopedActor: Actor = { ...actor, spaceId: isolatedSpace.id };
    const repos = createRepos(prisma);
    const bot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Bot", color: "blue" },
    });
    const section = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Custom" },
    });
    for (const name of [
      "Unassigned",
      " unASSIGNED ",
      "未分组",
      "Nicht zugewiesen",
      " NICHT ZUGEWIESEN ",
      "Sin asignar",
      "Без раздела",
      "섹션 없음",
      "Atanmamış",
      "असाइन नहीं किया गया",
      "Não atribuído",
      "Non assigné",
      "Na\u0303o atribui\u0301do",
      "Non assigne\u0301",
      "섹션 없음".normalize("NFD"),
      " ",
    ]) {
      await expect(repos.createBotSection(scopedActor, { botId: bot.id, name })).rejects.toThrow();
      await expect(
        repos.updateBotSection(scopedActor, { sectionId: section.id, name }),
      ).rejects.toThrow();
    }
    expect(await prisma.botSection.findUniqueOrThrow({ where: { id: section.id } })).toMatchObject({
      name: "Custom",
    });
  });

  it("reorders personal sections without touching another user and rejects invalid ID sets", async () => {
    const isolatedSpace = await prisma.space.create({
      data: { id: `reorder-sec-${suffix}`, organizationId, name: "ReorderSections" },
    });
    const scopedActor: Actor = { ...actor, spaceId: isolatedSpace.id };
    const repos = createRepos(prisma);
    const a = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Alpha", position: 0 },
    });
    const b = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Beta", position: 1 },
    });
    const foreign = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "Foreign", position: 8 },
    });

    const reordered = await repos.reorderBotSections(scopedActor, [b.id, a.id]);
    expect(reordered.map((row) => [row.id, row.position])).toEqual([
      [b.id, 0],
      [a.id, 1],
    ]);
    expect(await prisma.botSection.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({
      position: 8,
    });

    for (const bad of [[a.id], [a.id, "missing"], [a.id, foreign.id], [a.id, a.id], []]) {
      await expect(repos.reorderBotSections(scopedActor, bad)).rejects.toBeInstanceOf(
        IsolationError,
      );
    }
    expect((await repos.listBotSections(scopedActor)).map((row) => [row.id, row.position])).toEqual(
      [
        [b.id, 0],
        [a.id, 1],
      ],
    );
  });

  it("enforces actor/space scoping, idempotent name undo, and safe member/ownership restoration", async () => {
    const isolatedSpace = await prisma.space.create({
      data: { id: `restore-scope-${suffix}`, organizationId, name: "RestoreScope" },
    });
    const scopedActor: Actor = { ...actor, spaceId: isolatedSpace.id };
    const repos = createRepos(prisma);

    // Name restoration is idempotent, rejects subsequent renames, and enforces actor/space scope.
    const renamed = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Product" },
    });
    const foreignSection = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "Product" },
    });
    const otherSpaceSection = await prisma.botSection.create({
      data: { spaceId: otherSpaceId, userId, name: "Product" },
    });
    const undoName = { sectionId: renamed.id, name: "Original", expectedName: "Product" };
    await expect(repos.restoreBotSectionName(scopedActor, undoName)).resolves.toMatchObject({
      name: "Original",
    });
    await expect(repos.restoreBotSectionName(scopedActor, undoName)).resolves.toMatchObject({
      name: "Original",
    });
    await repos.updateBotSection(scopedActor, { sectionId: renamed.id, name: "Later" });
    await expect(repos.restoreBotSectionName(scopedActor, undoName)).rejects.toBeInstanceOf(
      BotSectionNameConflictError,
    );
    for (const badId of [foreignSection.id, otherSpaceSection.id]) {
      await expect(
        repos.restoreBotSectionName(scopedActor, {
          sectionId: badId,
          name: "Hijack",
          expectedName: "Product",
        }),
      ).rejects.toBeInstanceOf(IsolationError);
    }

    // Remove/restore preserves surviving members after permanent deletion, preserves later moves/pins,
    // rolls back on delete failure, and authorizes every member/section ID before mutating anything.
    const work = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Work", position: 1 },
    });
    const other = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Other", position: 2 },
    });
    const keptBot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Kept", color: "blue", sectionId: work.id },
    });
    const deletedBot = await prisma.bot.create({
      data: {
        spaceId: isolatedSpace.id,
        userId,
        name: "Deleted",
        color: "blue",
        sectionId: work.id,
      },
    });
    const movedBot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Moved", color: "blue", sectionId: work.id },
    });
    const pinnedBot = await prisma.bot.create({
      data: {
        spaceId: isolatedSpace.id,
        userId,
        name: "Pinned",
        color: "blue",
        sectionId: work.id,
      },
    });
    const keptGroup = await prisma.chatGroup.create({
      data: { spaceId: isolatedSpace.id, userId, name: "KeptGroup", sectionId: work.id },
    });
    const foreignBot = await prisma.bot.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "Foreign", color: "blue" },
    });
    const otherSpaceBot = await prisma.bot.create({
      data: { spaceId: otherSpaceId, userId, name: "OtherSpace", color: "blue" },
    });
    const foreignGroup = await prisma.chatGroup.create({
      data: { spaceId: isolatedSpace.id, userId: otherUserId, name: "ForeignGroup" },
    });

    await expect(repos.removeBotSection(scopedActor, foreignSection.id)).rejects.toBeInstanceOf(
      IsolationError,
    );

    const failingDeletePrisma = prisma.$extends({
      query: {
        botSection: {
          async delete() {
            throw new Error("delete failed");
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(
      createRepos(failingDeletePrisma).removeBotSection(scopedActor, work.id),
    ).rejects.toThrow("delete failed");
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: keptBot.id } })).toMatchObject({
      sectionId: work.id,
    });

    const snapshot = await repos.removeBotSection(scopedActor, work.id);
    await prisma.bot.delete({ where: { id: deletedBot.id } });
    await prisma.bot.update({ where: { id: movedBot.id }, data: { sectionId: other.id } });
    await prisma.bot.update({ where: { id: pinnedBot.id }, data: { pinned: true } });

    // Unauthorized snapshots must fail before creating the section or reattaching any member.
    for (const bad of [
      { ...snapshot, botIds: [keptBot.id, foreignBot.id] },
      { ...snapshot, botIds: [keptBot.id, otherSpaceBot.id] },
      { ...snapshot, groupIds: [foreignGroup.id] },
      { ...snapshot, section: { ...snapshot.section, id: foreignSection.id } },
    ]) {
      await expect(repos.restoreBotSection(scopedActor, bad)).rejects.toBeInstanceOf(
        IsolationError,
      );
      expect(await prisma.bot.findUniqueOrThrow({ where: { id: keptBot.id } })).toMatchObject({
        sectionId: null,
      });
    }

    // Reuse an existing same-name personal section while preserving later moves and pin choices.
    const sameName = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "Work", position: 3 },
    });
    const restored = await repos.restoreBotSection(scopedActor, snapshot);
    expect(restored.id).toBe(sameName.id);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: keptBot.id } })).toMatchObject({
      sectionId: sameName.id,
    });
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: movedBot.id } })).toMatchObject({
      sectionId: other.id,
    });
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: pinnedBot.id } })).toMatchObject({
      sectionId: sameName.id,
      pinned: true,
    });
    expect(await prisma.chatGroup.findUniqueOrThrow({ where: { id: keptGroup.id } })).toMatchObject(
      { sectionId: sameName.id },
    );

    // Bounds persistent P2002 retries at 3 attempts without leaving partial writes.
    const retrySection = await prisma.botSection.create({
      data: { spaceId: isolatedSpace.id, userId, name: "RetryBound", position: 4 },
    });
    const retryBot = await prisma.bot.create({
      data: {
        spaceId: isolatedSpace.id,
        userId,
        name: "RetryBot",
        color: "blue",
        sectionId: retrySection.id,
      },
    });
    const retrySnapshot = await repos.removeBotSection(scopedActor, retrySection.id);
    let createAttempts = 0;
    const alwaysConflictPrisma = prisma.$extends({
      query: {
        botSection: {
          async create() {
            createAttempts += 1;
            throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(
      createRepos(alwaysConflictPrisma).restoreBotSection(scopedActor, retrySnapshot),
    ).rejects.toMatchObject({ code: "P2002" });
    expect(createAttempts).toBe(3);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: retryBot.id } })).toMatchObject({
      sectionId: null,
    });
  });
});
