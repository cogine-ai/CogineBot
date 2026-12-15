import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  addHoldingFromTool,
  closeHoldingFromTool,
  listHoldingsFromTool,
  updateHoldingFromTool,
} from "./holding-tools.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres("Holdings persistence, standing uniqueness, and handoffs (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const cleanupUsers: string[] = [];
  const cleanupOrgs: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });

  afterAll(async () => {
    for (const orgId of cleanupOrgs) {
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
    }
    for (const userId of cleanupUsers) {
      await prisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
    await db.pool.end();
  });

  async function createScope() {
    const userId = `user-${randomUUID()}`;
    const orgId = `org-${randomUUID()}`;
    const spaceId = `space-${randomUUID()}`;
    cleanupUsers.push(userId);
    cleanupOrgs.push(orgId);

    const now = new Date();
    await prisma.user.create({
      data: { id: userId, email: `${userId}@example.com`, name: "Owner" },
    });
    await prisma.organization.create({
      data: { id: orgId, name: "Test Org", slug: orgId, createdAt: now },
    });
    await prisma.member.create({
      data: {
        id: `member-${randomUUID()}`,
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt: now,
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId: orgId, name: "Test Space", createdByUserId: userId },
    });
    await prisma.spaceMember.create({
      data: { id: `sm-${randomUUID()}`, spaceId, organizationId: orgId, userId, createdAt: now },
    });
    const botA = await prisma.bot.create({
      data: { spaceId, userId, name: "Coder", color: "blue" },
    });
    const botB = await prisma.bot.create({
      data: { spaceId, userId, name: "Tester", color: "green" },
    });
    return { userId, orgId, spaceId, botAId: botA.id, botBId: botB.id };
  }

  it("links and unlinks a public pull request on the scoped holding", async () => {
    const { spaceId, userId, botAId: botId, botBId } = await createScope();
    const deps = { prisma };
    const url = "https://github.com/fixture-owner/fixture-repo/pull/42";
    const scope = { spaceId, userId, botId };
    const added = await addHoldingFromTool(deps, {
      ...scope,
      title: "Delivery checks",
      pullRequestUrl: `${url}/checks`,
    });
    if (!("item" in added)) throw new Error(added.error);
    expect(added.item.pullRequestUrl).toBe(url);
    const id = added.item.id;
    await expect(
      updateHoldingFromTool(deps, { ...scope, id, botId: botBId, pullRequestUrl: "" }),
    ).resolves.toEqual({ error: "Holding item not found." });
    await expect(
      updateHoldingFromTool(deps, { ...scope, id, pullRequestUrl: "" }),
    ).resolves.toMatchObject({ item: { pullRequestUrl: null } });
  });

  it("allows open items without a timer, updates timers, and clears wake fields on close", async () => {
    const scope = await createScope();
    const now = new Date("2026-12-06T12:00:00.000Z");
    const deps = { prisma, now: () => now };

    const missingNext = await addHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      title: "Fix login",
    });
    expect(missingNext).toMatchObject({ item: { status: "open", nextWakeAt: null } });

    const added = await addHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      title: "Ship PR #42",
      stageNote: "  Preparing the release.\n  ",
      next: { afterMinutes: 15, note: "check CI" },
    });
    expect("item" in added).toBe(true);
    if (!("item" in added)) return;
    expect(added.item.nextWakeAt).toBe("2026-12-06T12:15:00.000Z");
    expect(added.item.stageNote).toBe("Preparing the release.");

    const retimed = await updateHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: added.item.id,
      next: { afterMinutes: 30, note: "CI still running" },
    });
    expect("item" in retimed).toBe(true);
    if (!("item" in retimed)) return;
    expect(retimed.item.nextWakeAt).toBe("2026-12-06T12:30:00.000Z");
    expect(retimed.item.stageNote).toBe("Preparing the release.");

    const cleared = await updateHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: added.item.id,
      stageNote: "",
    });
    expect(cleared).toMatchObject({ item: { stageNote: null } });

    const closed = await closeHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: added.item.id,
      outcome: "done",
      summary: "Merged PR #42",
    });
    expect("item" in closed).toBe(true);
    if (!("item" in closed)) return;
    expect(closed.item.status).toBe("done");
    expect(closed.item.nextWakeAt).toBeNull();
  });

  it("keeps the updating turn's owner messages with the item, once, but not on standing", async () => {
    const scope = await createScope();
    const deps = { prisma, now: () => new Date("2026-12-06T12:00:00.000Z") };
    const ids = { spaceId: scope.spaceId, botId: scope.botAId, userId: scope.userId };
    const added = await addHoldingFromTool(deps, {
      ...ids,
      title: "Ship PR #42",
      ownerMessageIds: ["owner-ask"],
    });
    if (!("item" in added)) throw new Error("holding was not added");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const updated = await updateHoldingFromTool(deps, {
        ...ids,
        id: added.item.id,
        appendNotes: "Owner: hold the merge.",
        ownerMessageIds: ["owner-ask", "owner-hold"],
      });
      expect("item" in updated).toBe(true);
    }
    await expect(
      prisma.scratchpadItem.findUniqueOrThrow({ where: { id: added.item.id } }),
    ).resolves.toMatchObject({ ownerMessageIds: ["owner-ask", "owner-hold"] });

    const standing = await updateHoldingFromTool(deps, {
      ...ids,
      id: "standing",
      notes: "Watch the board.",
      ownerMessageIds: ["owner-hold"],
    });
    if (!("item" in standing)) throw new Error("standing was not updated");
    await expect(
      prisma.scratchpadItem.findUniqueOrThrow({ where: { id: standing.item.id } }),
    ).resolves.toMatchObject({ ownerMessageIds: [] });
  });

  it("enforces standing uniqueness, turns off quietIfNothingNew on explicit standing timer, and flips legacy rows on update", async () => {
    const scope = await createScope();
    const now = new Date("2026-12-06T12:00:00.000Z");
    const deps = { prisma, now: () => now };

    const standing = await updateHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: "standing",
      notes: "Owner wants better signup conversion",
      next: { afterMinutes: 120, note: "Review funnel data" },
    });
    expect("item" in standing).toBe(true);
    if (!("item" in standing)) return;
    expect(standing.item.kind).toBe("standing");
    expect(standing.item.quietIfNothingNew).toBe(false);
    expect(standing.item.planRequired).toBe(false);

    // Partial unique index prevents a second standing row for the same bot.
    await expect(
      prisma.scratchpadItem.create({
        data: {
          spaceId: scope.spaceId,
          botId: scope.botAId,
          userId: scope.userId,
          kind: "standing",
          title: "Duplicate standing",
        },
      }),
    ).rejects.toThrow();

    const legacy = await prisma.scratchpadItem.create({
      data: {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        title: "Owner note",
        planRequired: false,
      },
    });
    expect(legacy.planRequired).toBe(false);

    const updated = await updateHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: legacy.id,
      next: { afterMinutes: 60 },
    });
    expect(updated).toMatchObject({
      item: { nextWakeAt: new Date(now.getTime() + 60 * 60_000).toISOString() },
    });

    const listed = await listHoldingsFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
    });
    expect(listed.items.length).toBeGreaterThanOrEqual(2);
  });

  it("hands off a holding atomically to an active teammate in the same space and refuses archived targets", async () => {
    const scope = await createScope();
    const now = new Date("2026-12-06T12:00:00.000Z");
    const handoffs: unknown[] = [];
    const deps = {
      prisma,
      now: () => now,
      onHandoffCreated: async (handoff: unknown) => {
        handoffs.push(handoff);
      },
    };

    const created = await addHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      title: "Verify PR #441",
      notes: "Head commit abc123",
      next: { afterMinutes: 15 },
    });
    expect("item" in created).toBe(true);
    if (!("item" in created)) return;

    const archived = await prisma.bot.create({
      data: {
        spaceId: scope.spaceId,
        userId: scope.userId,
        name: "ArchivedBot",
        color: "gray",
        archivedAt: now,
      },
    });
    const refused = await closeHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: created.item.id,
      outcome: "handed_off",
      summary: "Ready for testing",
      toBotId: archived.id,
    });
    expect("error" in refused).toBe(true);
    const stillOpen = await prisma.scratchpadItem.findUniqueOrThrow({
      where: { id: created.item.id },
    });
    expect(stillOpen.status).toBe("open");

    const handed = await closeHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: created.item.id,
      outcome: "handed_off",
      summary: "PR #441 ready for independent test",
      toBotId: scope.botBId,
    });
    expect("item" in handed).toBe(true);
    if (!("item" in handed)) return;
    expect(handed.item.status).toBe("done");
    expect(handed.item.handoffRecipient).toEqual({ botId: scope.botBId, name: "Tester" });
    expect(handed.handedOffHoldingId).toBeTruthy();
    expect(handoffs).toHaveLength(1);

    const targetItem = await prisma.scratchpadItem.findUniqueOrThrow({
      where: { id: handed.handedOffHoldingId! },
    });
    expect(targetItem).toMatchObject({
      botId: scope.botBId,
      handoffFromBotId: scope.botAId,
      handoffFromItemId: created.item.id,
      handoffInitiator: "bot",
      createdAt: expect.any(Date),
    });
    expect(targetItem.status).toBe("open");
    expect(targetItem.nextWakeAt).toBeNull();
    expect(targetItem.forBotId).toBe(scope.botAId);
    expect(targetItem.notes).toContain("PR #441 ready for independent test");
    expect(targetItem.notes).toContain(created.item.id);

    // Repeating close/handoff on an already closed item must be rejected atomically without duplicates.
    const duplicate = await closeHoldingFromTool(deps, {
      spaceId: scope.spaceId,
      botId: scope.botAId,
      userId: scope.userId,
      id: created.item.id,
      outcome: "handed_off",
      summary: "Duplicate handoff attempt",
      toBotId: scope.botBId,
    });
    expect("error" in duplicate).toBe(true);
    expect(handoffs).toHaveLength(1);
    const recipientCount = await prisma.scratchpadItem.count({
      where: { botId: scope.botBId, kind: "held" },
    });
    expect(recipientCount).toBe(1);
  });

  it("copies the latest committed notes when an owner handoff waits for a concurrent edit", async () => {
    const { botAId, botBId, spaceId, userId } = await createScope();
    const item = await prisma.scratchpadItem.create({
      data: { botId: botAId, spaceId, userId, title: "Prepare release", notes: "Initial notes" },
    });

    let handoff: ReturnType<typeof closeHoldingFromTool> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.scratchpadItem.update({
        where: { id: item.id },
        data: { notes: "Updated verification steps" },
      });
      const [lockHolder] = await tx.$queryRaw<
        Array<{ pid: number }>
      >`SELECT pg_backend_pid() AS pid`;
      handoff = closeHoldingFromTool(
        { prisma },
        {
          spaceId,
          botId: botAId,
          userId,
          id: item.id,
          outcome: "handed_off",
          summary: "Reassigned by Owner to",
          toBotId: botBId,
          initiatedByOwner: true,
        },
      );
      await vi.waitFor(
        async () => {
          const [row] = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND ${lockHolder!.pid}::int = ANY(pg_blocking_pids(pid))
          ) AS blocked`;
          expect(row?.blocked).toBe(true);
        },
        { timeout: 3_000 },
      );
    });

    const result = await handoff;
    expect(result).toMatchObject({
      item: { status: "done" },
      handedOffHoldingId: expect.any(String),
    });
    const received = await prisma.scratchpadItem.findFirstOrThrow({
      where: { botId: botBId, kind: "held" },
    });
    expect(received).toMatchObject({
      notes: "Updated verification steps",
      handoffFromBotId: botAId,
      handoffFromItemId: item.id,
      handoffInitiator: "owner",
    });
  });
});
