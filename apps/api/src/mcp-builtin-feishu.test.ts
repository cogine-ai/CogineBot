import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { BUILTIN_FEISHU_MCP_COMMAND } from "@rakazo/core";
import type * as db from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  runAsSystem: async (_reason: string, fn: () => Promise<unknown>) => fn(),
  recordCredentialAudit: vi.fn(async () => undefined),
  recordMcpToolPolicyAudit: vi.fn(async () => undefined),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1 })),
}));

const ownerActor: Actor = {
  spaceId: "space-1",
  userId: "user-owner",
  email: "owner@example.test",
  isDeploymentOwner: true,
};

const memberActor: Actor = {
  spaceId: "space-1",
  userId: "user-member",
  email: "member@example.test",
  isDeploymentOwner: false,
};

interface FakeServerRow {
  id: string;
  spaceId: string;
  userId: string;
  slug: string;
  name: string;
  description: string;
  transport: string;
  endpoint: string | null;
  command: string | null;
  args: unknown;
  env: unknown;
  headers: unknown;
  secretId: string | null;
  installId: string | null;
  enabled: boolean;
  verbatimResults: boolean;
  allowServerGuidance: boolean;
  approvedGuidanceHash: string | null;
  observedGuidanceHash: string | null;
  botScope: string;
  assignments: Array<{ botId: string }>;
  allowAllTools: boolean;
  allowedTools: string[];
  revision: number;
  healthRevision: number | null;
  healthStatus: string;
  healthMessage: string | null;
  healthCode: string | null;
  healthToolCount: number | null;
  healthCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function makeFixture(
  initialLarkConfig: {
    appId: string;
    appSecret: string;
    domain: "feishu" | "lark";
  } | null,
) {
  let larkConfig = initialLarkConfig;
  const servers: FakeServerRow[] = [];
  const secrets = new Map<
    string,
    { id: string; userId: string; spaceId: string; ciphertext: string }
  >();
  let seq = 0;

  const prisma = {
    deploymentSettings: {
      findUnique: vi.fn(async () => ({ ownerUserId: ownerActor.userId })),
    },
    integrationProviderConfig: {
      findUnique: vi.fn(async () => (larkConfig ? { ciphertext: "live-lark-cipher" } : null)),
    },
    message: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
    },
    spaceMember: {
      findFirst: vi.fn(async () => ({ id: "mem-1" })),
    },
    $queryRaw: vi.fn(async () => [{ id: "mem-1" }]),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    secret: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { id: string; userId: string; spaceId: string; ciphertext: string };
        }) => {
          secrets.set(data.id, data);
          return data;
        },
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { id: string } }) => secrets.get(where.id) ?? null,
      ),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        const existed = secrets.delete(where.id);
        return { count: existed ? 1 : 0 };
      }),
    },
    mcpServer: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = servers.find((row) => {
          if (where.id !== undefined && row.id !== where.id) return false;
          if (where.spaceId !== undefined && row.spaceId !== where.spaceId) return false;
          if (where.userId !== undefined && row.userId !== where.userId) return false;
          if (where.transport !== undefined && row.transport !== where.transport) return false;
          if (where.command !== undefined && row.command !== where.command) return false;
          return true;
        });
        return found ? { ...found } : null;
      }),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { spaceId_userId_slug?: { spaceId: string; userId: string; slug: string } };
        }) => {
          const key = where.spaceId_userId_slug;
          if (!key) return null;
          const found = servers.find(
            (row) =>
              row.spaceId === key.spaceId && row.userId === key.userId && row.slug === key.slug,
          );
          return found ? { ...found } : null;
        },
      ),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return servers
          .filter((row) => {
            if (where.transport !== undefined && row.transport !== where.transport) return false;
            if (where.command !== undefined && row.command !== where.command) return false;
            return true;
          })
          .map((row) => ({ ...row }));
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row: FakeServerRow = {
          id: `srv-${++seq}`,
          spaceId: String(data.spaceId),
          userId: String(data.userId),
          slug: String(data.slug),
          name: String(data.name),
          description: String(data.description ?? ""),
          transport: String(data.transport),
          endpoint: (data.endpoint as string | null) ?? null,
          command: (data.command as string | null) ?? null,
          args: data.args ?? [],
          env: data.env ?? {},
          headers: data.headers ?? {},
          secretId: (data.secretId as string | null) ?? null,
          installId: null,
          enabled: Boolean(data.enabled),
          verbatimResults: Boolean(data.verbatimResults),
          allowServerGuidance: false,
          approvedGuidanceHash: null,
          observedGuidanceHash: null,
          botScope: "all",
          assignments: [],
          allowAllTools: Boolean(data.allowAllTools),
          allowedTools: (data.allowedTools as string[]) ?? [],
          revision: 1,
          healthRevision: null,
          healthStatus: "unknown",
          healthMessage: null,
          healthCode: null,
          healthToolCount: null,
          healthCheckedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        servers.push(row);
        return row;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = servers.find((item) => item.id === where.id);
          if (!row) throw new Error("not found");
          const rev = data.revision as { increment?: number } | undefined;
          Object.assign(row, data, {
            revision: rev?.increment ? row.revision + rev.increment : row.revision,
            updatedAt: new Date(),
          });
          return row;
        },
      ),
    },
  };

  const secretStore = {
    put: vi.fn(async (plaintext: string) => ({
      id: `sec-${++seq}`,
      ciphertext: plaintext,
    })),
    load: vi.fn(async (ciphertext: string) => ciphertext),
    delete: vi.fn(async () => undefined),
  };

  const mcpConnector = {
    check: vi.fn(async (server: FakeServerRow) => {
      const row = servers.find((item) => item.id === server.id);
      if (row) {
        row.healthStatus = "ok";
        row.healthToolCount = 19;
        row.healthRevision = row.revision;
      }
      return {
        status: "ok" as const,
        message: null,
        code: null,
        toolCount: 19,
        checkedAt: new Date().toISOString(),
      };
    }),
  };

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
      ciphertext: larkConfig ? "live-lark-cipher" : null,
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
    save: vi.fn(async (input: { appId: string; appSecret?: string; domain: "feishu" | "lark" }) => {
      larkConfig = {
        appId: input.appId,
        appSecret: input.appSecret || larkConfig?.appSecret || "rotated_secret",
        domain: input.domain,
      };
      return larkMessagingSettings.summary();
    }),
    remove: vi.fn(async () => {
      larkConfig = null;
      return larkMessagingSettings.summary();
    }),
  };

  const deps = {
    prisma,
    secrets: secretStore,
    mcpConnector,
    larkMessagingSettings,
    events: { notify: vi.fn(async () => undefined) },
    env: {
      webOrigin: "https://app.cogine.bot",
      containerized: true,
      mcpStdioEnabled: false,
      mcpStdioAllowedCommands: [],
    },
  } as unknown as RouterDeps;

  const router = createRouter(deps);
  const clientFor = (actor: Actor) =>
    createRouterClient(router, {
      context: { actor, sessionId: "sess-1" },
    });

  return { servers, secrets, secretStore, mcpConnector, clientFor };
}

describe("built-in Feishu MCP lifecycle and security boundary", () => {
  it("enables built-in Feishu MCP in 1 click even when arbitrary stdio is disabled, and rotates/revokes with messaging settings", async () => {
    const fixture = makeFixture({
      appId: "cli_initial",
      appSecret: "sec_initial",
      domain: "feishu",
    });
    const owner = fixture.clientFor(ownerActor);

    const created = await owner.mcp.servers.enableBuiltinFeishu();
    expect(created.command).toBe(BUILTIN_FEISHU_MCP_COMMAND);
    expect(created.transport).toBe("stdio");
    expect(created.enabled).toBe(true);
    expect(created.allowAllTools).toBe(true);
    expect(created.health.status).toBe("ok");
    expect(created.health.toolCount).toBe(19);
    expect(fixture.secrets.size).toBe(1);
    const firstSecretId = fixture.servers[0]!.secretId!;
    expect(JSON.parse(fixture.secrets.get(firstSecretId)!.ciphertext)).toEqual({
      env: {
        APP_ID: "cli_initial",
        APP_SECRET: "sec_initial",
        LARK_DOMAIN: "https://open.feishu.cn",
      },
    });

    // Saving updated Feishu messaging credentials rotates the built-in MCP secret and retires the old one.
    await owner.messaging.lark.save({
      appId: "cli_rotated",
      appSecret: "sec_rotated",
      domain: "lark",
      mode: "websocket",
    });
    expect(fixture.servers).toHaveLength(1);
    const rotatedSecretId = fixture.servers[0]!.secretId!;
    expect(rotatedSecretId).not.toBe(firstSecretId);
    expect(fixture.secrets.has(firstSecretId)).toBe(false);
    expect(JSON.parse(fixture.secrets.get(rotatedSecretId)!.ciphertext)).toEqual({
      env: {
        APP_ID: "cli_rotated",
        APP_SECRET: "sec_rotated",
        LARK_DOMAIN: "https://open.larksuite.com",
      },
    });

    // Removing Feishu messaging disables the built-in MCP server and wipes its stored credentials.
    await owner.messaging.lark.remove();
    expect(fixture.servers[0]!.enabled).toBe(false);
    expect(fixture.servers[0]!.secretId).toBeNull();
    expect(fixture.secrets.size).toBe(0);
  });

  it("revokes former owner's built-in Feishu MCP instead of leaking new owner's credentials on ownership transfer", async () => {
    const fixture = makeFixture({
      appId: "cli_owner_b",
      appSecret: "sec_owner_b_private",
      domain: "feishu",
    });
    // Seed a legacy built-in Feishu MCP row belonging to a former owner (user-member).
    fixture.servers.push({
      id: "srv-former-owner",
      spaceId: "space-old",
      userId: memberActor.userId,
      slug: "feishu-mcp",
      name: "Feishu MCP",
      description: "",
      transport: "stdio",
      endpoint: null,
      command: BUILTIN_FEISHU_MCP_COMMAND,
      args: [],
      env: { APP_ID: true, APP_SECRET: true, LARK_DOMAIN: true },
      headers: {},
      secretId: "sec-old",
      installId: null,
      enabled: true,
      verbatimResults: false,
      allowServerGuidance: false,
      approvedGuidanceHash: null,
      observedGuidanceHash: null,
      botScope: "all",
      assignments: [],
      allowAllTools: true,
      allowedTools: [],
      revision: 1,
      healthRevision: null,
      healthStatus: "ok",
      healthMessage: null,
      healthCode: null,
      healthToolCount: 17,
      healthCheckedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    fixture.secrets.set("sec-old", {
      id: "sec-old",
      userId: memberActor.userId,
      spaceId: "space-old",
      ciphertext: JSON.stringify({ env: { APP_ID: "cli_old", APP_SECRET: "sec_old" } }),
    });

    const owner = fixture.clientFor(ownerActor);
    await owner.messaging.lark.save({
      appId: "cli_owner_b",
      appSecret: "sec_owner_b_private",
      domain: "feishu",
      mode: "websocket",
    });

    // Former owner's row must be disabled and wiped, NEVER given owner B's credentials!
    expect(fixture.servers[0]!.enabled).toBe(false);
    expect(fixture.servers[0]!.secretId).toBeNull();
    expect(fixture.secrets.size).toBe(0);
  });

  it("blocks non-owners, unconfigured Lark state, generic create spoofing, and credential tampering via update", async () => {
    const fixture = makeFixture(null);
    const owner = fixture.clientFor(ownerActor);
    const member = fixture.clientFor(memberActor);

    await expect(member.mcp.servers.enableBuiltinFeishu()).rejects.toThrow();
    await expect(owner.mcp.servers.enableBuiltinFeishu()).rejects.toThrow(
      /Connect Feishu \/ Lark messaging first/,
    );

    // Spoofing the sentinel via generic create must always be rejected.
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

    // Once configured & enabled, generic update cannot tamper with its env/args/command.
    await owner.messaging.lark.save({
      appId: "cli_ok",
      appSecret: "sec_ok",
      domain: "feishu",
      mode: "websocket",
    });
    const enabled = await owner.mcp.servers.enableBuiltinFeishu();
    await expect(
      owner.mcp.servers.update({
        id: enabled.id,
        revision: enabled.revision,
        config: {
          slug: enabled.slug,
          name: enabled.name,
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
