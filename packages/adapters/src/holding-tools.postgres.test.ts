import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addHoldingFromTool,
  closeHoldingFromTool,
  listHoldingsFromTool,
  updateHoldingFromTool,
} from "./holding-tools.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "Holdings persistence, watches, standing uniqueness and events (PostgreSQL)",
  () => {
    let db: ReturnType<typeof createDb>;
    let prisma: PrismaClient;
    const cleanupUsers: string[] = [];
    const cleanupOrgs: string[] = [];

    beforeAll(() => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
    });

    afterAll(async () => {
      if (!db) return;
      await prisma.organization.deleteMany({ where: { id: { in: cleanupOrgs } } });
      await prisma.user.deleteMany({ where: { id: { in: cleanupUsers } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    });

    async function createScope() {
      const id = randomUUID();
      cleanupUsers.push(id);
      cleanupOrgs.push(id);
      await prisma.user.create({
        data: { id, name: "Tester", email: `holding-${id}@example.test` },
      });
      await prisma.organization.create({
        data: {
          id,
          name: "Holding Org",
          slug: `holding-org-${id.slice(0, 8)}`,
          createdAt: new Date(),
        },
      });
      const space = await prisma.space.create({
        data: { id: `space-${id}`, organizationId: id, name: "Space" },
      });
      const botA = await prisma.bot.create({
        data: {
          id: `bot-a-${id}`,
          spaceId: space.id,
          userId: id,
          name: "Bot A",
          color: "#222222",
          instructions: "",
        },
      });
      const botB = await prisma.bot.create({
        data: {
          id: `bot-b-${id}`,
          spaceId: space.id,
          userId: id,
          name: "Bot B",
          color: "#333333",
          instructions: "",
        },
      });
      return { userId: id, spaceId: space.id, botAId: botA.id, botBId: botB.id };
    }

    it("enforces required next on open items, partial merge on update, and watch deactivation on close", async () => {
      const scope = await createScope();
      const now = new Date("2026-12-06T12:00:00.000Z");
      const deps = { prisma, now: () => now };

      const rejected = await addHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        title: "Missing next",
      });
      expect("error" in rejected).toBe(true);

      const added = await addHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        title: "Ship PR #42",
        next: {
          afterMinutes: 15,
          waitFor: [{ kind: "github_pr", target: "acme/demo#42", events: ["checks_completed"] }],
          note: "Check CI",
        },
      });
      expect("item" in added).toBe(true);
      if (!("item" in added)) return;
      expect(added.item.planRequired).toBe(true);
      expect(added.item.watches).toHaveLength(1);

      // Updating only the timer preserves existing waitFor watches.
      const extended = await updateHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        id: added.item.id,
        next: { afterMinutes: 30 },
      });
      expect("item" in extended).toBe(true);
      if (!("item" in extended)) return;
      expect(extended.item.nextWakeAt).toBe("2026-12-06T12:30:00.000Z");
      expect(extended.item.watches).toHaveLength(1);

      // Passing waitFor: [] clears watches explicitly.
      const cleared = await updateHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        id: added.item.id,
        next: { waitFor: [] },
      });
      expect("item" in cleared).toBe(true);
      if (!("item" in cleared)) return;
      expect(cleared.item.watches).toHaveLength(0);

      // Re-attach a watch then close: watch must be deactivated.
      await updateHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        id: added.item.id,
        next: { waitFor: [{ kind: "ticket", target: "t-1" }] },
      });
      const closed = await closeHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        id: added.item.id,
        outcome: "done",
        summary: "Merged and verified",
      });
      expect("item" in closed).toBe(true);
      const activeWatches = await prisma.holdingWatch.count({
        where: { holdingId: added.item.id, active: true },
      });
      expect(activeWatches).toBe(0);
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

      // Legacy owner-created row starts planRequired=false; bot update flips it to true.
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
      expect("item" in updated && updated.item.planRequired).toBe(true);

      const listed = await listHoldingsFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
      });
      expect(listed.items.length).toBeGreaterThanOrEqual(2);
    });

    it("allows two bots watching the same PR to record the same event key independently", async () => {
      const scope = await createScope();
      const now = new Date("2026-12-06T12:00:00.000Z");
      const deps = { prisma, now: () => now };

      const a = await addHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botAId,
        userId: scope.userId,
        title: "Review PR #99",
        next: { waitFor: [{ kind: "github_pr", target: "acme/demo#99" }] },
      });
      const b = await addHoldingFromTool(deps, {
        spaceId: scope.spaceId,
        botId: scope.botBId,
        userId: scope.userId,
        title: "Test PR #99",
        next: { waitFor: [{ kind: "github_pr", target: "acme/demo#99" }] },
      });
      expect("item" in a && "item" in b).toBe(true);
      if (!("item" in a) || !("item" in b)) return;

      const eventKey = "gh:acme/demo#99:checks:abc123:success";
      await prisma.holdingEvent.create({
        data: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botAId,
          holdingId: a.item.id,
          key: eventKey,
          facts: { state: "SUCCESS" },
        },
      });
      await prisma.holdingEvent.create({
        data: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botBId,
          holdingId: b.item.id,
          key: eventKey,
          facts: { state: "SUCCESS" },
        },
      });

      const count = await prisma.holdingEvent.count({
        where: { spaceId: scope.spaceId, key: eventKey },
      });
      expect(count).toBe(2);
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

      // Archived target is refused with fallback guidance and leaves source item open.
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

      // Active teammate in same space receives a new open planRequired item in the same transaction.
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
      expect(handed.handedOffHoldingId).toBeTruthy();
      expect(handoffs).toHaveLength(1);

      const targetItem = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: handed.handedOffHoldingId! },
      });
      expect(targetItem.botId).toBe(scope.botBId);
      expect(targetItem.status).toBe("open");
      expect(targetItem.planRequired).toBe(true);
      expect(targetItem.nextWakeAt).toBeNull();
      expect(targetItem.forBotId).toBe(scope.botAId);
      expect(targetItem.notes).toContain("PR #441 ready for independent test");
      expect(targetItem.notes).toContain(created.item.id);
    });
  },
);
