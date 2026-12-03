import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { querySpaceSearch } from "./search.js";

const databaseUrl = process.env.DATABASE_URL;
const postgres = process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

postgres("global message search (PostgreSQL)", () => {
  const userId = randomUUID();
  const organizationId = randomUUID();
  const spaceId = randomUUID();
  const actor = { spaceId, userId };
  const mixed = "%_'\"\\";
  const queries = ["kind", "text", "%", "_", "'", '"', "\\", mixed, "ORCHID"];
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    const { prisma } = db;
    await prisma.user.create({
      data: { id: userId, name: "Fixture", email: `${userId}@example.test`, emailVerified: false },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
    const bot = await prisma.bot.create({ data: { ...actor, name: "Fixture bot", color: "ink" } });
    const group = await prisma.chatGroup.create({ data: { ...actor, name: "Fixture group" } });
    for (const target of [{ botId: bot.id }, { groupId: group.id }]) {
      const thread = await prisma.thread.create({ data: { ...actor, ...target } });
      await prisma.message.createMany({
        data: [
          {
            threadId: thread.id,
            seq: 1,
            role: "user",
            createdAt: new Date(0),
            blocks: [
              { kind: "text", text: `A kind text about an orchid: ${mixed}` },
              { kind: "text", text: "See https://example.test/guide" },
            ],
          },
          ...Array.from({ length: 26 }, (_, index) => ({
            threadId: thread.id,
            seq: index + 2,
            role: "assistant",
            blocks: [
              { kind: "text", text: "Unrelated prose" },
              { kind: "tool", text: queries.join(" "), metadata: "private-marker" },
            ],
          })),
        ],
      });
    }
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.prisma.organization.deleteMany({ where: { id: organizationId } });
      await db.prisma.user.deleteMany({ where: { id: userId } });
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it.each(queries)("returns only visible message content for %j", async (query) => {
    const hits = await querySpaceSearch(db.prisma, actor, query);
    expect(hits.map((hit) => [hit.kind, hit.seq])).toEqual([
      ["message", 1],
      ["message", 1],
    ]);
    expect(hits[0]?.botId).toBeDefined();
    expect(hits[1]?.groupId).toBeDefined();
    for (const hit of hits) expect(hit.snippet.toLowerCase()).toContain(query.toLowerCase());
  });

  it("excludes metadata and messages outside the actor scope", async () => {
    expect(await querySpaceSearch(db.prisma, actor, "private-marker")).toEqual([]);
    expect(await querySpaceSearch(db.prisma, { ...actor, userId: randomUUID() }, "orchid")).toEqual(
      [],
    );
    expect(
      await querySpaceSearch(db.prisma, { ...actor, spaceId: randomUUID() }, "orchid"),
    ).toEqual([]);
  });

  it("keeps link results alongside their source messages", async () => {
    const hits = await querySpaceSearch(db.prisma, actor, "example.test/guide");
    expect(hits.map((hit) => hit.kind)).toEqual(["message", "link", "message", "link"]);
    expect(hits[1]?.url).toBe("https://example.test/guide");
    expect(hits[1]?.messageId).toBe(hits[0]?.messageId);
  });

  it("matches conversation names literally", async () => {
    const name = `Label ${mixed}`;
    await db.prisma.bot.create({ data: { ...actor, name, color: "ink" } });
    await db.prisma.bot.create({
      data: { ...actor, name: name.replace("%_", "abc"), color: "ink" },
    });
    const hits = await querySpaceSearch(db.prisma, actor, name);
    expect(hits.map(({ kind, title }) => [kind, title])).toEqual([["conversation", name]]);
  });
});
