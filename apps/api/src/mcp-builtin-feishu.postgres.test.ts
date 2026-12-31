import { createRouterClient } from "@orpc/server";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { BUILTIN_FEISHU_MCP_COMMAND } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const LARK_PROVIDER_ID = "messaging-lark";

describe
  .skipIf(!enabled)
  .sequential("built-in Feishu MCP lifecycle & security boundary (PostgreSQL)", () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const organizationId = `feishu-org-${suffix}`;
    const spaceId = `feishu-space-${suffix}`;
    const oldSpaceId = `feishu-old-space-${suffix}`;
    const ownerUserId = `feishu-owner-${suffix}`;
    const memberUserId = `feishu-member-${suffix}`;
    const ownerSessionId = `feishu-sess-owner-${suffix}`;
    const expiredSessionId = `feishu-sess-expired-${suffix}`;

    const ownerActor: Actor = {
      spaceId,
      userId: ownerUserId,
      email: `${ownerUserId}@rakazo.test`,
      isDeploymentOwner: true,
    };
    const memberActor: Actor = {
      spaceId,
      userId: memberUserId,
      email: `${memberUserId}@rakazo.test`,
      isDeploymentOwner: false,
    };

    let prisma: PrismaClient;
    let close: () => Promise<void>;
    let savedDeployment: { ownerUserId: string | null } | null = null;
    let savedLarkProvider: { ciphertext: string } | null = null;
    let seq = 0;

    const nextId = (prefix: string) => `${prefix}-${suffix}-${++seq}`;

    function makeHarness(
      initialLarkConfig: { appId: string; appSecret: string; domain: "feishu" | "lark" } | null,
    ) {
      let larkConfig = initialLarkConfig;
      let cipherSeq = 0;
      const notify = vi.fn(async () => undefined);

      async function syncProviderRow(ciphertext: string | null) {
        if (ciphertext === null) {
          await prisma.integrationProviderConfig.deleteMany({ where: { id: LARK_PROVIDER_ID } });
        } else {
          await prisma.integrationProviderConfig.upsert({
            where: { id: LARK_PROVIDER_ID },
            create: { id: LARK_PROVIDER_ID, ciphertext },
            update: { ciphertext },
          });
        }
      }

      const secretStore = {
        put: vi.fn(async (plaintext: string) => ({
          id: nextId("sec"),
          ciphertext: plaintext,
        })),
        load: vi.fn(async (ciphertext: string) => ciphertext),
        delete: vi.fn(async () => undefined),
      };

      const mcpConnector = {
        check: vi.fn(async (server: { id: string; revision: number }) => {
          await prisma.mcpServer.update({
            where: { id: server.id },
            data: {
              healthStatus: "ok",
              healthToolCount: 19,
              healthRevision: server.revision,
              healthCheckedAt: new Date(),
            },
          });
          return {
            status: "ok" as const,
            message: null,
            code: null,
            toolCount: 19,
            checkedAt: new Date().toISOString(),
          };
        }),
      };

      let currentCipher: string | null = initialLarkConfig ? `lark-cipher-${++cipherSeq}` : null;
      const larkMessagingSettings = {
        resolve: vi.fn(async () => ({
          config: larkConfig
            ? {
                ...larkConfig,
                mode: "websocket" as const,
                verificationToken: "",
                encryptKey: "",
                botName: "CogineBot",
              }
            : null,
          source: larkConfig ? ("db" as const) : ("none" as const),
          ciphertext: currentCipher,
        })),
        summary: vi.fn(async () => ({
          configured: Boolean(larkConfig),
          source: larkConfig ? ("db" as const) : ("none" as const),
          appId: larkConfig?.appId ?? null,
          botName: larkConfig ? "CogineBot" : null,
          domain: larkConfig?.domain ?? ("feishu" as const),
          mode: "websocket" as const,
          hasVerificationToken: false,
          hasEncryptKey: false,
          canManage: true,
        })),
        save: vi.fn(
          async (input: { appId: string; appSecret?: string; domain: "feishu" | "lark" }) => {
            larkConfig = {
              appId: input.appId,
              appSecret: input.appSecret || larkConfig?.appSecret || "rotated_secret",
              domain: input.domain,
            };
            currentCipher = `lark-cipher-${++cipherSeq}`;
            await syncProviderRow(currentCipher);
            return larkMessagingSettings.summary();
          },
        ),
        remove: vi.fn(async () => {
          larkConfig = null;
          currentCipher = null;
          await syncProviderRow(null);
          return larkMessagingSettings.summary();
        }),
      };

      const deps = {
        prisma,
        secrets: secretStore,
        mcpConnector,
        larkMessagingSettings,
        events: { notify },
        env: {
          webOrigin: "https://app.cogine.bot",
          containerized: true,
          mcpStdioEnabled: false,
          mcpStdioAllowedCommands: [],
        },
      } as unknown as RouterDeps;

      const router = createRouter(deps);
      const clientFor = (actor: Actor, sessionId = ownerSessionId) =>
        createRouterClient(router, { context: { actor, sessionId } as never });

      return {
        syncProviderRow,
        initialCipher: currentCipher,
        secretStore,
        mcpConnector,
        larkMessagingSettings,
        notify,
        clientFor,
      };
    }

    beforeAll(async () => {
      const db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
      close = async () => {
        await prisma.$disconnect();
        await db.pool.end();
      };
      savedDeployment = await prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { ownerUserId: true },
      });
      savedLarkProvider = await prisma.integrationProviderConfig.findUnique({
        where: { id: LARK_PROVIDER_ID },
        select: { ciphertext: true },
      });

      const now = new Date();
      await prisma.user.createMany({
        data: [
          { id: ownerUserId, name: "Owner", email: `${ownerUserId}@rakazo.test` },
          { id: memberUserId, name: "Member", email: `${memberUserId}@rakazo.test` },
        ],
      });
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Feishu Org",
          slug: `feishu-org-${suffix}`,
          createdAt: now,
        },
      });
      await prisma.space.createMany({
        data: [
          { id: spaceId, organizationId, name: "Primary", isDefault: true },
          { id: oldSpaceId, organizationId, name: "OldOwner", isDefault: false },
        ],
      });
      await prisma.member.createMany({
        data: [
          { id: nextId("m"), organizationId, userId: ownerUserId, role: "owner", createdAt: now },
          { id: nextId("m"), organizationId, userId: memberUserId, role: "member", createdAt: now },
        ],
      });
      await prisma.spaceMember.createMany({
        data: [
          {
            id: nextId("sm"),
            organizationId,
            spaceId,
            userId: ownerUserId,
            role: "owner",
            createdAt: now,
          },
          {
            id: nextId("sm"),
            organizationId,
            spaceId,
            userId: memberUserId,
            role: "member",
            createdAt: now,
          },
          {
            id: nextId("sm"),
            organizationId,
            spaceId: oldSpaceId,
            userId: memberUserId,
            role: "owner",
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });
      await prisma.session.createMany({
        data: [
          {
            id: ownerSessionId,
            userId: ownerUserId,
            token: `tok-${ownerSessionId}`,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
          {
            id: expiredSessionId,
            userId: ownerUserId,
            token: `tok-${expiredSessionId}`,
            expiresAt: new Date(Date.now() - 60 * 1000),
          },
        ],
      });
      await prisma.deploymentSettings.upsert({
        where: { id: "default" },
        create: { id: "default", ownerUserId },
        update: { ownerUserId },
      });
    });

    afterEach(async () => {
      await prisma.mcpServer.deleteMany({ where: { spaceId: { in: [spaceId, oldSpaceId] } } });
      await prisma.secret.deleteMany({ where: { spaceId: { in: [spaceId, oldSpaceId] } } });
      await prisma.bot.deleteMany({ where: { spaceId: { in: [spaceId, oldSpaceId] } } });
      await prisma.integrationProviderConfig.deleteMany({ where: { id: LARK_PROVIDER_ID } });
    });

    afterAll(async () => {
      if (!prisma) return;
      await prisma.auditEvent.deleteMany({ where: { organizationId } });
      if (savedDeployment) {
        await prisma.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", ownerUserId: savedDeployment.ownerUserId },
          update: { ownerUserId: savedDeployment.ownerUserId },
        });
      } else {
        await prisma.deploymentSettings.deleteMany({ where: { id: "default" } });
      }
      if (savedLarkProvider) {
        await prisma.integrationProviderConfig.upsert({
          where: { id: LARK_PROVIDER_ID },
          create: { id: LARK_PROVIDER_ID, ciphertext: savedLarkProvider.ciphertext },
          update: { ciphertext: savedLarkProvider.ciphertext },
        });
      } else {
        await prisma.integrationProviderConfig.deleteMany({ where: { id: LARK_PROVIDER_ID } });
      }
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerUserId, memberUserId] } } });
      await close();
    });

    it("enables built-in Feishu MCP when arbitrary stdio is disabled, rotates & revokes secrets + approval cards, and enforces live DB snapshot checks", async () => {
      const h = makeHarness({
        appId: "cli_initial",
        appSecret: "sec_initial",
        domain: "feishu",
      });
      await h.syncProviderRow(h.initialCipher);
      const owner = h.clientFor(ownerActor);

      // Seed a slug collision ("feishu-mcp") to verify fallback slug generation
      await prisma.mcpServer.create({
        data: {
          spaceId,
          userId: ownerUserId,
          slug: "feishu-mcp",
          name: "Existing Unrelated",
          transport: "streamable_http",
          endpoint: "https://other.example.test/mcp",
        },
      });

      const created = await owner.mcp.servers.enableBuiltinFeishu();
      expect(created).toMatchObject({
        command: BUILTIN_FEISHU_MCP_COMMAND,
        transport: "stdio",
        enabled: true,
        allowAllTools: true,
        health: { status: "ok", toolCount: 19 },
      });
      expect(created.slug).toMatch(/^feishu-mcp-[a-f0-9]{8}$/);

      const dbRow1 = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
      const firstSecretId = dbRow1.secretId!;
      const sec1 = await prisma.secret.findUniqueOrThrow({ where: { id: firstSecretId } });
      expect(JSON.parse(sec1.ciphertext)).toEqual({
        env: {
          APP_ID: "cli_initial",
          APP_SECRET: "sec_initial",
          LARK_DOMAIN: "https://open.feishu.cn",
        },
      });

      // Seed a bot + connected approval card for this server so revoke reconciles it back to pending.
      const bot = await prisma.bot.create({
        data: { spaceId, userId: ownerUserId, name: "FeishuBot", color: "#3b82f6" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId, userId: ownerUserId, botId: bot.id },
      });
      const cardMsg = await prisma.message.create({
        data: {
          threadId: thread.id,
          seq: 1,
          role: "bot",
          botId: bot.id,
          blocks: [
            { kind: "mcp_approval", serverId: created.id, name: "Feishu MCP", status: "connected" },
          ] as never,
        },
      });

      // Saving updated Feishu credentials rotates the secret, retires the old one, and resets guidance flags.
      await prisma.mcpServer.update({
        where: { id: created.id },
        data: { allowServerGuidance: true, approvedGuidanceHash: "a".repeat(64) },
      });
      await owner.messaging.lark.save({
        appId: "cli_rotated",
        appSecret: "sec_rotated",
        domain: "lark",
        mode: "websocket",
      });
      const dbRow2 = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
      expect(dbRow2.secretId).not.toBe(firstSecretId);
      expect(dbRow2.allowServerGuidance).toBe(false);
      expect(dbRow2.approvedGuidanceHash).toBeNull();
      expect(await prisma.secret.findUnique({ where: { id: firstSecretId } })).toBeNull();
      const sec2 = await prisma.secret.findUniqueOrThrow({ where: { id: dbRow2.secretId! } });
      expect(JSON.parse(sec2.ciphertext)).toEqual({
        env: {
          APP_ID: "cli_rotated",
          APP_SECRET: "sec_rotated",
          LARK_DOMAIN: "https://open.larksuite.com",
        },
      });

      // Removing Feishu messaging disables built-in MCP, deletes secret, and reverts connected cards -> pending.
      await owner.messaging.lark.remove();
      const dbRow3 = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
      expect(dbRow3.enabled).toBe(false);
      expect(dbRow3.secretId).toBeNull();
      expect(await prisma.secret.findUnique({ where: { id: sec2.id } })).toBeNull();
      const revertedBlocks = (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
        .blocks as MessageBlock[];
      expect((revertedBlocks[0] as Extract<MessageBlock, { kind: "mcp_approval" }>).status).toBe(
        "pending",
      );

      // Re-enabling updates the existing row in place and reconciles approval cards back to connected.
      await owner.messaging.lark.save({
        appId: "cli_again",
        appSecret: "sec_again",
        domain: "feishu",
        mode: "websocket",
      });
      const reenabled = await owner.mcp.servers.enableBuiltinFeishu();
      expect(reenabled.id).toBe(created.id);
      expect(reenabled.enabled).toBe(true);
      const reconnectedBlocks = (
        await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } })
      ).blocks as MessageBlock[];
      expect((reconnectedBlocks[0] as Extract<MessageBlock, { kind: "mcp_approval" }>).status).toBe(
        "connected",
      );

      // Stale live IntegrationProviderConfig ciphertext rejects enableBuiltinFeishu with CONFLICT.
      await h.syncProviderRow("mutated-concurrently");
      await expect(owner.mcp.servers.enableBuiltinFeishu()).rejects.toMatchObject({
        code: "CONFLICT",
      });

      // Audit trail recorded real credential & tool policy events in PG.
      const audits = await prisma.auditEvent.findMany({
        where: { organizationId, targetId: created.id },
      });
      expect(audits.map((a) => a.action)).toEqual(
        expect.arrayContaining([
          "credential.created",
          "credential.changed",
          "credential.deleted",
          "approval.policy.changed",
        ]),
      );
    });

    it("revokes former owner's built-in Feishu MCP on ownership transfer and blocks non-owners, expired sessions, create spoofing, and update tampering", async () => {
      const h = makeHarness(null);
      const owner = h.clientFor(ownerActor);
      const member = h.clientFor(memberActor);

      // Non-owner and unconfigured Lark rejected; expired session rejected by lockActiveMembership
      await expect(member.mcp.servers.enableBuiltinFeishu()).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(owner.mcp.servers.enableBuiltinFeishu()).rejects.toThrow(
        /Connect Feishu \/ Lark messaging first/,
      );

      // Generic create spoofing BUILTIN_FEISHU_MCP_COMMAND is always rejected
      await expect(
        owner.mcp.servers.create({
          slug: "spoof",
          name: "Spoof",
          transport: "stdio",
          command: BUILTIN_FEISHU_MCP_COMMAND,
          args: [],
          enabled: true,
          verbatimResults: false,
        }),
      ).rejects.toThrow(/Feishu integration panel/);

      // Seed a legacy built-in Feishu MCP row + secret belonging to the former owner (memberUserId)
      const oldSecret = await prisma.secret.create({
        data: {
          id: nextId("old-sec"),
          userId: memberUserId,
          spaceId: oldSpaceId,
          kind: "mcp",
          ciphertext: JSON.stringify({ env: { APP_ID: "cli_old", APP_SECRET: "sec_old" } }),
        },
      });
      const formerRow = await prisma.mcpServer.create({
        data: {
          spaceId: oldSpaceId,
          userId: memberUserId,
          slug: "feishu-mcp",
          name: "Feishu MCP",
          transport: "stdio",
          command: BUILTIN_FEISHU_MCP_COMMAND,
          args: [],
          env: { APP_ID: true, APP_SECRET: true, LARK_DOMAIN: true },
          headers: {},
          secretId: oldSecret.id,
          enabled: true,
          allowAllTools: true,
        },
      });

      // Current owner saves new Feishu credentials -> former owner's row MUST be disabled & wiped, NEVER rotated with new creds!
      await owner.messaging.lark.save({
        appId: "cli_owner_b",
        appSecret: "sec_owner_b_private",
        domain: "feishu",
        mode: "websocket",
      });
      const revokedRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: formerRow.id } });
      expect(revokedRow.enabled).toBe(false);
      expect(revokedRow.secretId).toBeNull();
      expect(await prisma.secret.findUnique({ where: { id: oldSecret.id } })).toBeNull();
      expect(await prisma.secret.count({ where: { spaceId: oldSpaceId } })).toBe(0);

      // Expired session rejected by real PG lockActiveMembership
      await expect(
        h.clientFor(ownerActor, expiredSessionId).mcp.servers.enableBuiltinFeishu(),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      // Once enabled, generic update cannot tamper with its env/args/command
      const enabledRow = await owner.mcp.servers.enableBuiltinFeishu();
      await expect(
        owner.mcp.servers.update({
          id: enabledRow.id,
          revision: enabledRow.revision,
          config: {
            slug: enabledRow.slug,
            name: enabledRow.name,
            description: "",
            transport: "stdio",
            command: BUILTIN_FEISHU_MCP_COMMAND,
            args: ["--evil"],
            env: { APP_ID: "hijacked" },
            enabled: true,
          },
        }),
      ).rejects.toThrow(/managed from Feishu \/ Lark messaging settings/);
    });
  });
