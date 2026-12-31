import { createRouterClient } from "@orpc/server";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe
  .skipIf(!enabled)
  .sequential("shared MCP server settings & assignments (PostgreSQL)", () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const organizationId = `mcps-org-${suffix}`;
    const spaceId = `mcps-space-${suffix}`;
    const otherSpaceId = `mcps-space2-${suffix}`;
    const userId = `mcps-user-${suffix}`;
    const otherUserId = `mcps-other-${suffix}`;
    const actor: Actor = {
      userId,
      spaceId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: true,
    };

    let prisma: PrismaClient;
    let close: () => Promise<void>;
    let seq = 0;

    const nextId = (prefix: string) => `${prefix}-${suffix}-${++seq}`;

    function clientFor(currentActor: Actor = actor, prismaOverride?: PrismaClient) {
      const notify = vi.fn(async () => undefined);
      const deps = {
        prisma: prismaOverride ?? prisma,
        events: { notify },
        secrets: {},
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "test",
          sandboxProvider: "fake",
        },
        dataDir: "/tmp/mcp-sharing-postgres-test",
      } as unknown as RouterDeps;
      return {
        client: createRouterClient(createRouter(deps), {
          context: { actor: currentActor } as never,
        }),
        notify,
      };
    }

    async function seedWorld() {
      const server = await prisma.mcpServer.create({
        data: {
          spaceId,
          userId,
          slug: nextId("demo"),
          name: "Demo MCP",
          transport: "streamable_http",
          endpoint: "https://mcp.example.test/mcp",
          enabled: true,
          verbatimResults: false,
          allowServerGuidance: false,
          botScope: "all",
          allowAllTools: false,
          allowedTools: [],
          revision: 1,
        },
      });
      const bots = await Promise.all(
        ["Bot1", "Bot2", "FutureBot"].map(async (name) => {
          const bot = await prisma.bot.create({
            data: { spaceId, userId, name, color: "#3b82f6" },
          });
          const thread = await prisma.thread.create({
            data: { spaceId, userId, botId: bot.id },
          });
          const message = await prisma.message.create({
            data: {
              threadId: thread.id,
              seq: 1,
              role: "bot",
              botId: bot.id,
              blocks: [
                {
                  kind: "mcp_approval",
                  serverId: server.id,
                  serverRevision: 1,
                  name: "Demo MCP",
                  transport: "streamable_http",
                  endpoint: server.endpoint,
                  needsOAuth: false,
                  status: "pending",
                },
              ] as never,
            },
          });
          return { bot, thread, message };
        }),
      );
      const archivedBot = await prisma.bot.create({
        data: { spaceId, userId, name: "ArchivedBot", color: "#3b82f6", archivedAt: new Date() },
      });
      const foreignBot = await prisma.bot.create({
        data: { spaceId: otherSpaceId, userId: otherUserId, name: "ForeignBot", color: "#3b82f6" },
      });
      return { server, bots, archivedBot, foreignBot };
    }

    async function cardStatuses(messageIds: string[]) {
      const rows = await prisma.message.findMany({ where: { id: { in: messageIds } } });
      const byId = new Map(rows.map((r) => [r.id, r]));
      return messageIds.map((id) => {
        const blocks = byId.get(id)!.blocks as MessageBlock[];
        return (blocks[0] as Extract<MessageBlock, { kind: "mcp_approval" }>).status;
      });
    }

    beforeAll(async () => {
      const db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
      close = async () => {
        await prisma.$disconnect();
        await db.pool.end();
      };
      const now = new Date();
      await prisma.user.createMany({
        data: [
          { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
          { id: otherUserId, name: "Other", email: `${otherUserId}@rakazo.test` },
        ],
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "MCPS Org", slug: `mcps-org-${suffix}`, createdAt: now },
      });
      await prisma.space.createMany({
        data: [
          { id: spaceId, organizationId, name: "Primary", isDefault: true },
          { id: otherSpaceId, organizationId, name: "Secondary", isDefault: false },
        ],
      });
      await prisma.member.createMany({
        data: [
          { id: nextId("m"), organizationId, userId, role: "owner", createdAt: now },
          { id: nextId("m"), organizationId, userId: otherUserId, role: "member", createdAt: now },
        ],
      });
      await prisma.spaceMember.createMany({
        data: [
          { id: nextId("sm"), organizationId, spaceId, userId, role: "owner", createdAt: now },
          {
            id: nextId("sm"),
            organizationId,
            spaceId: otherSpaceId,
            userId: otherUserId,
            role: "owner",
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });
    });

    afterAll(async () => {
      if (!prisma) return;
      await prisma.auditEvent.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      await close();
    });

    it("persists verbatimResults, guidance hash pinning/drift, botScope=selected visibility & card reconciliation, and cross-tenant isolation", async () => {
      const { server, bots, archivedBot, foreignBot } = await seedWorld();
      const messageIds = bots.map((b) => b.message.id);
      const { client } = clientFor();

      // 1. verbatimResults toggles independently, preserves omitted values, tracks t3Policy range, leaves cards pending
      const listed0 = (await client.mcp.servers.list()).find((s) => s.id === server.id)!;
      expect(listed0).toMatchObject({
        verbatimResults: false,
        allowServerGuidance: false,
        guidanceChanged: false,
      });
      const saved = await client.mcp.servers.setTools({
        id: server.id,
        revision: 1,
        allowAllTools: false,
        allowedTools: [],
        verbatimResults: true,
      });
      expect(saved).toMatchObject({
        verbatimResults: true,
        allowAllTools: false,
        allowedTools: [],
        revision: 2,
      });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        t3PolicyFrom: 1,
        t3PolicyThrough: 2,
        secretId: null,
      });
      const kept = await client.mcp.servers.setTools({
        id: server.id,
        revision: 2,
        allowAllTools: false,
        allowedTools: [],
      });
      expect(kept).toMatchObject({ verbatimResults: true, revision: 3 });
      const cleared = await client.mcp.servers.setTools({
        id: server.id,
        revision: 3,
        allowAllTools: false,
        allowedTools: [],
        verbatimResults: false,
      });
      expect(cleared).toMatchObject({ verbatimResults: false, revision: 4 });
      expect(await cardStatuses(messageIds)).toEqual(["pending", "pending", "pending"]);

      // 2. Guidance hash pinning, rug-pull drift detection, re-approval, and clearing on disable
      await expect(
        client.mcp.servers.setTools({
          id: server.id,
          revision: 4,
          allowAllTools: false,
          allowedTools: [],
          allowServerGuidance: true,
        }),
      ).rejects.toThrow(/Refresh tools from the server/);

      const hash1 = "1".repeat(64);
      const guidanceOn = await client.mcp.servers.setTools({
        id: server.id,
        revision: 4,
        allowAllTools: false,
        allowedTools: [],
        allowServerGuidance: true,
        approvedGuidanceHash: hash1,
      });
      expect(guidanceOn).toMatchObject({
        allowServerGuidance: true,
        guidanceChanged: false,
        revision: 5,
      });
      await expect(
        client.mcp.servers.setTools({
          id: server.id,
          revision: 5,
          allowAllTools: false,
          allowedTools: [],
          allowServerGuidance: true,
          approvedGuidanceHash: null,
        }),
      ).rejects.toThrow(/cannot be cleared/);

      const hash2 = "2".repeat(64);
      await prisma.mcpServer.update({
        where: { id: server.id },
        data: { observedGuidanceHash: hash2 },
      });
      expect((await client.mcp.servers.list()).find((s) => s.id === server.id)).toMatchObject({
        allowServerGuidance: true,
        guidanceChanged: true,
      });
      const reapproved = await client.mcp.servers.setTools({
        id: server.id,
        revision: 5,
        allowAllTools: false,
        allowedTools: [],
        allowServerGuidance: true,
        approvedGuidanceHash: hash2,
      });
      expect(reapproved).toMatchObject({
        allowServerGuidance: true,
        guidanceChanged: false,
        revision: 6,
      });
      const guidanceOff = await client.mcp.servers.setTools({
        id: server.id,
        revision: 6,
        allowAllTools: false,
        allowedTools: [],
        allowServerGuidance: false,
      });
      expect(guidanceOff).toMatchObject({
        allowServerGuidance: false,
        guidanceChanged: false,
        revision: 7,
      });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        approvedGuidanceHash: null,
        observedGuidanceHash: null,
      });

      // 3. botScope="selected": rejects foreign and archived botIds, filters assignments.list & all, reconciles cards, blocks excluded approve
      for (const badBotId of [foreignBot.id, archivedBot.id]) {
        await expect(
          client.mcp.servers.setTools({
            id: server.id,
            revision: 7,
            allowAllTools: true,
            allowedTools: [],
            botScope: "selected",
            botIds: [bots[0]!.bot.id, badBotId],
          }),
        ).rejects.toThrow(/not available in this space/);
      }

      const scoped = await client.mcp.servers.setTools({
        id: server.id,
        revision: 7,
        allowAllTools: false,
        allowedTools: ["read", "read"],
        botScope: "selected",
        botIds: [bots[0]!.bot.id],
      });
      expect(scoped).toMatchObject({
        botScope: "selected",
        botIds: [bots[0]!.bot.id],
        allowedTools: ["read"],
        revision: 8,
      });
      expect(await cardStatuses(messageIds)).toEqual(["connected", "pending", "pending"]);
      expect(
        (await client.mcp.assignments.list({ botId: bots[0]!.bot.id })).filter(
          (a) => a.serverId === server.id,
        ),
      ).toMatchObject([{ botId: bots[0]!.bot.id, serverId: server.id, allowedTools: ["read"] }]);
      expect(
        (await client.mcp.assignments.list({ botId: bots[1]!.bot.id })).filter(
          (a) => a.serverId === server.id,
        ),
      ).toHaveLength(0);
      const allAssignments = (await client.mcp.assignments.all()).filter(
        (a) => a.serverId === server.id,
      );
      expect(allAssignments.map((a) => a.botId)).toEqual([bots[0]!.bot.id]);

      // Excluded bot cannot approve a selected-scope server (403 FORBIDDEN)
      await prisma.message.update({
        where: { id: bots[1]!.message.id },
        data: {
          blocks: [
            {
              kind: "mcp_approval",
              serverId: server.id,
              serverRevision: 8,
              name: "Demo MCP",
              transport: "streamable_http",
              endpoint: server.endpoint,
              needsOAuth: false,
              status: "pending",
            },
          ] as never,
        },
      });
      await expect(
        client.mcp.assignments.approve({
          botId: bots[1]!.bot.id,
          serverId: server.id,
          threadId: bots[1]!.thread.id,
          revision: 8,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Switching back to "all" deletes bot_mcp_servers rows, restores visibility, and connects all pending cards
      const restored = await client.mcp.servers.setTools({
        id: server.id,
        revision: 8,
        allowAllTools: false,
        allowedTools: ["read"],
        botScope: "all",
      });
      expect(restored).toMatchObject({ botScope: "all", botIds: [], revision: 9 });
      expect(await prisma.botMcpServer.count({ where: { serverId: server.id } })).toBe(0);
      expect(await cardStatuses(messageIds)).toEqual(["connected", "connected", "connected"]);
      expect(
        (await client.mcp.assignments.list({ botId: bots[1]!.bot.id })).filter(
          (a) => a.serverId === server.id,
        ),
      ).toHaveLength(1);

      // 4. Stale revision, deprecated replace, and cross-user / cross-space isolation
      await expect(
        client.mcp.servers.setTools({
          id: server.id,
          revision: 8,
          allowAllTools: true,
          allowedTools: [],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        client.mcp.assignments.replace({ botId: bots[0]!.bot.id, assignments: [] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      for (const foreign of [
        { ...actor, userId: otherUserId },
        { ...actor, spaceId: otherSpaceId },
      ]) {
        const fClient = clientFor(foreign).client;
        await expect(
          fClient.mcp.servers.setTools({
            id: server.id,
            revision: 9,
            allowAllTools: true,
            allowedTools: [],
          }),
        ).rejects.toThrow();
        await expect(
          fClient.mcp.assignments.approve({
            botId: bots[0]!.bot.id,
            serverId: server.id,
            revision: 9,
          }),
        ).rejects.toThrow();
      }
      const auditRows = await prisma.auditEvent.findMany({
        where: { organizationId, targetId: server.id, action: "approval.policy.changed" },
      });
      expect(auditRows.length).toBeGreaterThanOrEqual(3);
    });

    it("enforces card revision, keeps dismissed cards closed without threadId, never widens restricted allowlists, and rejects replay", async () => {
      const { server, bots } = await seedWorld();
      const messageIds = bots.map((b) => b.message.id);
      const { client } = clientFor();
      const base = { botId: bots[0]!.bot.id, serverId: server.id, threadId: bots[0]!.thread.id };

      // Missing or wrong revision rejected with CONFLICT
      await expect(client.mcp.assignments.approve(base)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(client.mcp.assignments.approve({ ...base, revision: 2 })).rejects.toMatchObject({
        code: "CONFLICT",
      });

      // Disabled server cannot be approved via an open card and must keep its policy/cards unchanged
      await prisma.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });
      await expect(client.mcp.assignments.approve({ ...base, revision: 1 })).rejects.toThrow();
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        enabled: false,
        allowAllTools: false,
        revision: 1,
      });
      expect(await cardStatuses(messageIds)).toEqual(["pending", "pending", "pending"]);
      await prisma.mcpServer.update({ where: { id: server.id }, data: { enabled: true } });

      // Dismissing bot0's card blocks both thread-scoped and omitted-thread revisioned approval
      await client.mcp.assignments.dismiss(base);
      expect(await cardStatuses(messageIds)).toEqual(["dismissed", "pending", "pending"]);
      await expect(client.mcp.assignments.approve({ ...base, revision: 1 })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(
        client.mcp.assignments.approve({
          botId: bots[0]!.bot.id,
          serverId: server.id,
          revision: 1,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        allowAllTools: false,
        revision: 1,
      });

      // Valid card approval from bot1 enables all tools, paints all bots' cards, writes audit, and rejects replay
      const approveBot1 = {
        botId: bots[1]!.bot.id,
        serverId: server.id,
        threadId: bots[1]!.thread.id,
        revision: 1,
      };
      await client.mcp.assignments.approve(approveBot1);
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        allowAllTools: true,
        allowedTools: [],
        revision: 2,
        t3PolicyFrom: 1,
        t3PolicyThrough: 2,
      });
      expect(await cardStatuses(messageIds)).toEqual(["dismissed", "connected", "connected"]);
      await expect(client.mcp.assignments.approve(approveBot1)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      // Dismissing an already-approved card never revokes the enabled shared policy
      await client.mcp.assignments.dismiss({
        botId: bots[1]!.bot.id,
        serverId: server.id,
        threadId: bots[1]!.thread.id,
      });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        allowAllTools: true,
        revision: 2,
      });

      // An old/other bot's approval card must NEVER widen an already-configured restricted allowlist
      await client.mcp.servers.setTools({
        id: server.id,
        revision: 2,
        allowAllTools: false,
        allowedTools: ["read"],
      });
      await prisma.message.update({
        where: { id: bots[2]!.message.id },
        data: {
          blocks: [
            {
              kind: "mcp_approval",
              serverId: server.id,
              serverRevision: 3,
              name: "Demo MCP",
              transport: "streamable_http",
              endpoint: server.endpoint,
              needsOAuth: false,
              status: "pending",
            },
          ] as never,
        },
      });
      await client.mcp.assignments.approve({
        botId: bots[2]!.bot.id,
        serverId: server.id,
        threadId: bots[2]!.thread.id,
        revision: 3,
      });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
        allowAllTools: false,
        allowedTools: ["read"],
        revision: 3,
      });
      expect(await cardStatuses(messageIds)).toEqual(["dismissed", "connected", "connected"]);
    });

    it.each(["settings", "card"] as const)(
      "keeps policy, revision, and all bot cards consistent under real Serializable race when %s wins",
      async (winner) => {
        const { server, bots } = await seedWorld();
        const messageIds = bots.map((b) => b.message.id);

        // Pause the second operation right before its $transaction until the first starts,
        // forcing genuine PostgreSQL Serializable concurrency on the same McpServer revision.
        let releaseSecond!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
        let txCalls = 0;
        const racedPrisma = new Proxy(prisma, {
          get(target, prop, receiver) {
            if (prop === "$transaction") {
              return (...args: Parameters<typeof target.$transaction>) => {
                txCalls += 1;
                if (txCalls === 1) releaseSecond();
                return target.$transaction(...args);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const { client } = clientFor(actor, racedPrisma);

        const settings = () =>
          client.mcp.servers.setTools({
            id: server.id,
            revision: 1,
            allowAllTools: false,
            allowedTools: ["read"],
          });
        const card = () =>
          client.mcp.assignments.approve({
            botId: bots[0]!.bot.id,
            serverId: server.id,
            threadId: bots[0]!.thread.id,
            revision: 1,
          });

        const leading = winner === "settings" ? settings() : card();
        await firstStarted;
        const trailing = winner === "settings" ? card() : settings();
        const outcomes = await Promise.allSettled([leading, trailing]);
        const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
        const rejected = outcomes.filter((o) => o.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });

        const finalRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: server.id } });
        expect(finalRow.revision).toBe(2);
        expect(finalRow.allowAllTools).toBe(
          outcomes[0]!.status === "fulfilled" ? winner === "card" : winner === "settings",
        );
        expect(finalRow.allowedTools).toEqual(finalRow.allowAllTools ? [] : ["read"]);
        expect(await cardStatuses(messageIds)).toEqual(["connected", "connected", "connected"]);
      },
    );
  });
