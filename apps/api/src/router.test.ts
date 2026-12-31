import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRouterClient, isProcedure, traverseContractProcedures } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { ManagedConnectorProvider } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_SCOPE,
  COMPUTER_SCREEN_UNAVAILABLE,
  CodexCatalogCache,
  ComputerBusyError,
  ComputerScreenUnavailableError,
  EncryptedSecretStore,
  IntegrationProviderSettings,
  LocalAgentHomeStore,
  listPiCatalog,
  ProviderCatalogSelections,
  probeCatalogProviderModels,
  probeModelInference,
  screenLeaseIdForRun,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor, Bot, ProductEvent } from "@rakazo/contracts";
import { appContract, REPLY_QUOTE_MAX_LENGTH } from "@rakazo/contracts";
import { parsePlatformModelAllowlist } from "@rakazo/core";
import { openScreenCapability } from "@rakazo/core/node/screen-capability";
import type { PrismaClient } from "@rakazo/db";
import { withTransactionContext } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter, enqueueBotIntroRun, HEARTBEAT_MS, SESSION_RECHECK_MS } from "./router.js";

function explicitCredentialFixture<
  T extends { id: string; userId: string; provider: string; secretId: string },
>(rows: T[]) {
  const findMany = vi.fn().mockResolvedValue(rows);
  return {
    findMany,
    findFirst: vi.fn(
      async (args: { where: { id?: string; userId?: string; provider?: string } }) => {
        const row = ((await findMany()) as T[]).find(
          (item) =>
            item.id === args.where.id &&
            item.userId === args.where.userId &&
            (!args.where.provider || item.provider === args.where.provider),
        );
        return row ? { ...row, connectionRevision: 1, preferences: [] } : null;
      },
    ),
  };
}

describe("account preferences", () => {
  function preferencesDeps(avatarStyle: string) {
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      user: {
        update,
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@rakazo.test",
          name: "Test User",
          avatarStyle,
        }),
      },
      spaceMember: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    return { update, deps, actor, handler: new RPCHandler(createRouter(deps)) };
  }

  it("implements every procedure in the client contract at its published path", () => {
    const { deps } = preferencesDeps("robot");
    const router = createRouter(deps);
    const expected: string[] = [];
    traverseContractProcedures({ router: appContract, path: [] }, ({ path }) => {
      expected.push(path.join("."));
    });

    function implementedPaths(branch: object, prefix: string[]): string[] {
      return Object.entries(branch).flatMap(([name, child]) => {
        const path = [...prefix, name];
        return isProcedure(child) ? [path.join(".")] : implementedPaths(child, path);
      });
    }

    expect(implementedPaths(router, []).sort()).toEqual(expected.sort());
  });

  it.each([
    [false, "UNAUTHORIZED"],
    [true, "FORBIDDEN"],
  ] as const)(
    "checks Space access across router groups (session authenticated: %s)",
    async (sessionAuthenticated, code) => {
      const { deps } = preferencesDeps("robot");
      deps.env.ticketBoardEnabled = true;
      const client = createRouterClient(createRouter(deps), {
        context: { actor: null, sessionAuthenticated } as never,
      });
      const calls = [
        () => client.models.credentials(),
        () => client.bots.list(),
        () => client.computer.status({ botId: "bot-1" }),
        () => client.boards.list(),
        () => client.mcp.servers.list(),
        () => client.autoReview.getModel(),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({ code });
      }
    },
  );

  it.each(["always_allow", "require_approval"] as const)(
    "persists and returns a canonical site rule with the actor's scope (%s)",
    async (effect) => {
      const { deps, actor } = preferencesDeps("robot");
      const createManyAndReturn = vi.fn(
        async ({
          data,
        }: {
          data: {
            effect: typeof effect;
            matchKind: "site";
            matchValue: string;
            spaceId: string;
            createdByUserId: string;
          };
        }) => [{ id: "rule-1", ...data, createdAt: new Date("2026-11-01T00:00:00Z") }],
      );
      const findMany = vi.fn(async () => await createManyAndReturn.mock.results[0]!.value);
      const executeRaw = vi.fn(async () => 1);
      const tx = {
        $executeRaw: executeRaw,
        actionApprovalRule: { createManyAndReturn },
        space: { findUniqueOrThrow: vi.fn(async () => ({ organizationId: "organization-1" })) },
        auditEvent: { createMany: vi.fn(async () => ({ count: 1 })) },
      };
      Object.assign(deps.prisma, {
        $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
        actionApprovalRule: { findMany },
      });
      const client = createRouterClient(createRouter(deps), { context: { actor } as never });
      const saved = await client.approvalRules.set({
        effect,
        matchKind: "site",
        matchValue: "https://Docs.Example.com/report",
      });
      expect(saved.matchValue).toBe("example.com");
      expect(executeRaw).toHaveBeenCalledOnce();
      await expect(client.approvalRules.list()).resolves.toEqual([saved]);
      expect(findMany).toHaveBeenCalledWith({
        where: { spaceId: actor.spaceId, createdByUserId: actor.userId },
        orderBy: { createdAt: "asc" },
      });
      expect(createManyAndReturn).toHaveBeenCalledWith({
        data: {
          spaceId: actor.spaceId,
          createdByUserId: actor.userId,
          effect,
          matchKind: "site",
          matchValue: "example.com",
        },
        skipDuplicates: true,
      });
    },
  );

  it("leaves the rule writer closed to blocks during the worker compatibility phase", async () => {
    const { deps, actor } = preferencesDeps("robot");
    const transaction = vi.fn();
    Object.assign(deps.prisma, { $transaction: transaction });
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    await expect(
      client.approvalRules.set({
        effect: "deny",
        matchKind: "tool",
        matchValue: "demo_write",
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects an invalid site before writing any rule", async () => {
    const { deps, actor } = preferencesDeps("robot");
    const transaction = vi.fn();
    Object.assign(deps.prisma, { $transaction: transaction });
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    await expect(
      client.approvalRules.set({
        effect: "always_allow",
        matchKind: "site",
        matchValue: "ftp://example.com/file",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("atomically replaces or clears non-deny tool rules and refuses to overwrite deny rules", async () => {
    const { deps, actor } = preferencesDeps("robot");
    const createdAt = new Date("2026-12-23T00:00:00Z");
    let rows = [
      {
        id: "rule-req",
        spaceId: actor.spaceId,
        createdByUserId: actor.userId,
        effect: "require_approval",
        matchKind: "tool",
        matchValue: "mcp__feishu__send",
        createdAt,
      },
      {
        id: "rule-allow",
        spaceId: actor.spaceId,
        createdByUserId: actor.userId,
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "mcp__feishu__send",
        createdAt,
      },
    ];
    const deleteMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
      rows = rows.filter((row) => !where.id.in.includes(row.id));
      return { count: where.id.in.length };
    });
    const createManyAndReturn = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const match = rows.find(
        (row) => row.effect === data.effect && row.matchValue === data.matchValue,
      );
      if (match) return [];
      const next = { id: "rule-new", ...data, createdAt } as (typeof rows)[number];
      rows.push(next);
      return [next];
    });
    const findUniqueOrThrow = vi.fn(
      async ({
        where,
      }: {
        where: {
          spaceId_createdByUserId_effect_matchKind_matchValue: {
            effect: string;
            matchValue: string;
          };
        };
      }) =>
        rows.find(
          (row) =>
            row.effect === where.spaceId_createdByUserId_effect_matchKind_matchValue.effect &&
            row.matchValue === where.spaceId_createdByUserId_effect_matchKind_matchValue.matchValue,
        )!,
    );
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      actionApprovalRule: {
        findMany: vi.fn(async () => [...rows]),
        deleteMany,
        createManyAndReturn,
        findUniqueOrThrow,
      },
      space: { findUniqueOrThrow: vi.fn(async () => ({ organizationId: "organization-1" })) },
      auditEvent: { createMany: vi.fn(async () => ({ count: 1 })) },
    };
    Object.assign(deps.prisma, {
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      space: tx.space,
      auditEvent: tx.auditEvent,
    });
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });

    // Replacing both conflicting rules with default clears both in one transaction.
    const cleared = await client.approvalRules.replace({
      effect: "default",
      matchKind: "tool",
      matchValue: "mcp__feishu__send",
    });
    expect(cleared).toEqual({ rule: null, removedIds: ["rule-req", "rule-allow"] });
    expect(rows).toEqual([]);

    // Setting always_allow creates one rule.
    const allowed = await client.approvalRules.replace({
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "mcp__feishu__send",
    });
    expect(allowed).toMatchObject({
      rule: { id: "rule-new", effect: "always_allow", matchValue: "mcp__feishu__send" },
      removedIds: [],
    });

    // Refuses to touch a tool that has a deny rule.
    rows.push({
      id: "rule-deny",
      spaceId: actor.spaceId,
      createdByUserId: actor.userId,
      effect: "deny",
      matchKind: "tool",
      matchValue: "mcp__feishu__send",
      createdAt,
    });
    await expect(
      client.approvalRules.replace({
        effect: "default",
        matchKind: "tool",
        matchValue: "mcp__feishu__send",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("reports model credential store outages as service unavailable", async () => {
    const { deps, actor } = preferencesDeps("robot");
    Object.assign(deps.prisma, {
      userModelCredential: {
        findMany: vi.fn(async () => [{ secretId: "secret", preferences: [] }]),
      },
      secret: { findMany: vi.fn(async () => [{ id: "secret", ciphertext: "ref" }]) },
    });
    deps.secrets = {
      load: vi.fn(async () => {
        throw new SecretStoreUnavailableError();
      }),
    } as never;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    await expect(client.models.credentials()).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      status: 503,
    });
  });

  it("keeps an unconfigured catalog offline unless explicitly requested", async () => {
    const { actor, deps } = preferencesDeps("robot");
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ results: [] }), {
        headers: { "content-type": "application/json" },
      }),
    );
    deps.remoteConnectors = { fetch } as RouterDeps["remoteConnectors"];
    const handler = new RPCHandler(createRouter(deps));
    const request = async (usePublicCatalog?: boolean) =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/capabilities/catalogSearch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { query: "notion", usePublicCatalog } }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    const { response } = await request();
    await expect(response.json()).resolves.toEqual({ json: { enabled: false, results: [] } });
    expect(fetch).not.toHaveBeenCalled();
    await request(true);
    expect(fetch).toHaveBeenCalled();
  });

  it("persists and returns the selected avatar style", async () => {
    const { update, actor, handler } = preferencesDeps("organic");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/preferences/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { avatarStyle: "organic" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { avatarStyle: "organic" },
    });
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ avatarStyle: "organic" }),
    });
  });

  it("rejects avatar styles outside robot|organic", async () => {
    const { update, actor, handler } = preferencesDeps("robot");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/preferences/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { avatarStyle: "dicebear" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("coerces unknown stored avatar styles to robot on me", async () => {
    const { actor, handler } = preferencesDeps("custom-cdn");

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/me", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ avatarStyle: "robot" }),
    });
  });
});

describe("billing", () => {
  function billingDeps(isDeploymentOwner: boolean, billing?: RouterDeps["billing"]) {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@rakazo.test",
          name: "Test User",
          avatarStyle: "robot",
        }),
      },
      spaceMember: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      billing,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner,
    } satisfies Actor;
    return createRouterClient(createRouter(deps), { context: { actor } });
  }

  it("is not found when the deployment does not bill", async () => {
    const client = billingDeps(false);
    await expect(client.billing.status()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.billing.checkout()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.me()).resolves.toMatchObject({ billingEnabled: false });
  });

  it("enables billing on me for everyone but the deployment owner", async () => {
    const billing = { status: vi.fn() } as unknown as RouterDeps["billing"];
    await expect(billingDeps(false, billing).me()).resolves.toMatchObject({
      billingEnabled: true,
    });
    await expect(billingDeps(true, billing).me()).resolves.toMatchObject({
      billingEnabled: false,
    });
  });
});

describe("model setup gate", () => {
  function modelGateDeps(options: {
    agentRuntime: string;
    deploymentModelConfigured?: boolean;
    deploymentModelHostCredentials?: boolean;
    deploymentModelCredentialCipher?: string;
  }) {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@rakazo.test",
          name: "Test User",
          avatarStyle: "robot",
        }),
      },
      spaceMember: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: {
        findUnique: vi
          .fn()
          .mockResolvedValue(
            options.deploymentModelCredentialCipher
              ? { deploymentModelCredentialCipher: options.deploymentModelCredentialCipher }
              : null,
          ),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        agentRuntime: options.agentRuntime,
        defaultProvider: "openrouter",
        defaultModel: "test-model",
        deploymentModelConfigured: options.deploymentModelConfigured,
        deploymentModelHostCredentials: options.deploymentModelHostCredentials,
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    return { actor, deps, handler: new RPCHandler(createRouter(deps)) };
  }

  async function call(handler: RPCHandler<never>, actor: Actor, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it.each([
    { expiryOffset: -1, refreshOffset: 60_000, checkerAvailable: false },
    { expiryOffset: -1, refreshOffset: -1, checkerAvailable: true },
    { expiryOffset: 60_000, refreshOffset: 30_000, checkerAvailable: true },
    { expiryOffset: 60_000, refreshOffset: 30_000, checkerAvailable: false, listsModel: false },
    { expiryOffset: 60_000, refreshOffset: 30_000, checkerAvailable: true, backup: true },
  ])(
    "reports approval model readiness without renewing a subscription (expires=$expiryOffset, renew=$refreshOffset, available=$checkerAvailable)",
    async ({
      expiryOffset,
      refreshOffset,
      checkerAvailable,
      listsModel = true,
      backup = false,
    }) => {
      const { actor, deps } = modelGateDeps({ agentRuntime: "pi" });
      const provider = CHATGPT_PLAN_PROVIDER_ID;
      const modelId = "fixture-review-model";
      const connection = {
        id: "fixture-review-connection",
        userId: actor.userId,
        provider,
        secretId: "fixture-review-secret",
      };
      const now = Date.now();
      Object.assign(deps.prisma, {
        spaceMember: {
          findUnique: vi.fn().mockResolvedValue({
            approvalModelProvider: provider,
            approvalModelId: modelId,
            approvalModelCredentialId: backup ? "missing-primary" : connection.id,
            approvalModelBackups: backup
              ? [{ provider, modelId, modelCredentialId: connection.id }]
              : [],
            approvalModelRevision: 1,
          }),
        },
        actionAutoReviewPreference: { findUnique: vi.fn().mockResolvedValue({ enabled: true }) },
        userModelCredential: explicitCredentialFixture([connection]),
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: connection.secretId, ciphertext: "fixture" }),
        },
      });
      Object.assign(deps, {
        secrets: {
          load: vi.fn().mockResolvedValue(
            serializeModelSecret({
              kind: "oauth",
              credential: {
                type: "oauth",
                access: "fake-access",
                refresh: "fake-refresh",
                expires: now + expiryOffset,
                earliestRefreshAt: now + refreshOffset,
                issuer: CHATGPT_PLAN_ISSUER,
                clientId: "oaiapp_fake",
                hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
                subject: "fake-subject",
                idToken: "fake-id-token",
                scopes: [CHATGPT_PLAN_SCOPE],
                chatgptPlanModels: listsModel
                  ? [{ id: modelId, name: "Fixture review model" }]
                  : [],
              },
            }),
          ),
        },
      });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Settings must not contact the provider"));
      try {
        const client = createRouterClient(createRouter(deps), { context: { actor } });
        await expect(client.autoReview.get()).resolves.toEqual({ enabled: true, checkerAvailable });
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it("does not require a model credential for the scripted test runtime", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it("accepts a configured deployment model as model configuration", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelConfigured: true,
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it.each([
    [false, "Unavailable"],
    [true, "openrouter/test-model"],
  ])(
    "shows the system model in Bot history only when available (%s)",
    async (configured, label) => {
      const { actor, deps, handler } = modelGateDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: configured,
      });
      Object.assign(deps.prisma, {
        bot: {
          findFirst: vi.fn().mockResolvedValue({
            id: "bot-1",
            name: "Bot",
            instructions: "",
            modelProvider: null,
            modelId: null,
            modelCredentialId: null,
            thinkingLevel: null,
            voiceId: null,
            autoSpeak: false,
            settingsRevision: 0,
            settingsHistory: [],
          }),
        },
        spaceVoicePreference: { findFirst: vi.fn().mockResolvedValue(null) },
      });
      const response = await call(handler, actor, "bots/settingsHistory", { botId: "bot-1" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        json: {
          current: expect.arrayContaining([{ field: "model", source: "system", after: label }]),
        },
      });
    },
  );

  it("uses the router's default live catalog for thinking shown in Bot history", async () => {
    const { actor, deps, handler } = modelGateDeps({ agentRuntime: "pi" });
    const choice = { provider: "openai-codex", modelId: "live-only-thinking-fixture" };
    const credential = {
      id: "connection-1",
      userId: actor.userId,
      provider: choice.provider,
      label: "Fixture",
      secretId: "secret-1",
      connectionRevision: 2,
    };
    Object.assign(deps.prisma, {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          name: "Bot",
          instructions: "",
          modelProvider: choice.provider,
          modelId: choice.modelId,
          modelCredentialId: credential.id,
          thinkingLevel: null,
          voiceId: null,
          autoSpeak: false,
          settingsRevision: 0,
          settingsHistory: [],
        }),
      },
      spaceVoicePreference: { findFirst: vi.fn().mockResolvedValue(null) },
      userModelCredential: explicitCredentialFixture([credential]),
      spaceMember: {
        findUnique: vi.fn().mockResolvedValue({
          member: {
            user: {
              thinkingDefaultHistory: [
                {
                  value: { model: choice, level: "minimal" },
                  revision: 1,
                  receipt: { clientNonce: "fixture", requestHash: "fixture" },
                },
              ],
            },
          },
          thinkingOverrideHistory: [],
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: credential.secretId, ciphertext: "fixture" }),
      },
    });
    Object.assign(deps, {
      secrets: {
        load: vi.fn().mockResolvedValue(
          serializeModelSecret({
            kind: "oauth",
            credential: {
              type: "oauth",
              access: "fake-oauth-access",
              refresh: "fake-oauth-refresh",
              expires: Date.now() + 3_600_000,
              accountId: "fixture-account",
            },
          }),
        ),
      },
    });
    const known = listPiCatalog().filter(({ provider }) => provider === choice.provider);
    const anchors = known.slice(0, Math.ceil(known.length / 4)).map(({ id }) => ({
      slug: id,
      reasoningEfforts: [],
      supportsImages: false,
      supportsFastTier: false,
    }));
    const read = vi.spyOn(CodexCatalogCache.prototype, "read").mockResolvedValue([
      {
        slug: choice.modelId,
        reasoningEfforts: ["minimal", "medium"],
        supportsImages: false,
        supportsFastTier: false,
      },
      ...anchors,
    ]);
    try {
      const response = await call(handler, actor, "bots/settingsHistory", { botId: "bot-1" });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        json: {
          current: expect.arrayContaining([
            { field: "thinkingLevel", source: "account", after: "minimal" },
          ]),
        },
      });
    } finally {
      read.mockRestore();
    }
  });

  it("names the provider the deployment default runs on with host credentials", async () => {
    const hostCredentials = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelConfigured: true,
      deploymentModelHostCredentials: true,
    });
    const keyed = modelGateDeps({ agentRuntime: "pi", deploymentModelConfigured: true });

    const withHost = await call(hostCredentials.handler, hostCredentials.actor, "me", null);
    const withKey = await call(keyed.handler, keyed.actor, "me", null);

    await expect(withHost.json()).resolves.toEqual({
      json: expect.objectContaining({
        hostCredentialProvider: "openrouter",
        hostCredentialSource: "host",
      }),
    });
    await expect(withKey.json()).resolves.toEqual({
      json: expect.objectContaining({ hostCredentialProvider: null, hostCredentialSource: null }),
    });
  });

  it("does not accept a stored deployment cipher the executor cannot use", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelCredentialCipher: "legacy-ciphertext",
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: true }),
    });
  });

  it("reflects current mailbox proof rather than cached caller identity in me", async () => {
    const f = modelGateDeps({
      agentRuntime: "pi",
      deploymentModelConfigured: true,
      deploymentModelHostCredentials: true,
    });
    f.deps.env.platformModelAllowlist = parsePlatformModelAllowlist("@allowed.test");
    const account = { email: "member@allowed.test", emailVerified: true };
    Object.assign(f.deps.prisma.user, { findUnique: vi.fn(async () => account) });
    f.actor.email = "cached@outside.test";
    f.actor.isDeploymentOwner = false;
    const allowed = await call(f.handler, f.actor, "me", null);
    await expect(allowed.json()).resolves.toMatchObject({
      json: {
        needsModel: false,
        defaultProvider: "openrouter",
        defaultModel: "test-model",
        hostCredentialProvider: "openrouter",
      },
    });
    account.emailVerified = false;
    f.actor.email = "cached@allowed.test";
    f.actor.isDeploymentOwner = true;
    const revoked = await call(f.handler, f.actor, "me", null);
    await expect(revoked.json()).resolves.toMatchObject({
      json: {
        needsModel: true,
        defaultProvider: null,
        defaultModel: null,
        hostCredentialProvider: null,
        hostCredentialSource: null,
      },
    });
  });

  it.each([true, false])(
    "uses stored owner authority with cached owner flag %s",
    async (isOwner) => {
      const f = modelGateDeps({ agentRuntime: "pi", deploymentModelConfigured: true });
      f.deps.env.platformModelAllowlist = "owner_only";
      Object.assign(f.deps.prisma.user, {
        findUnique: vi.fn(async () => ({ email: "owner@messaging.invalid", emailVerified: false })),
      });
      vi.mocked(f.deps.prisma.deploymentSettings.findUnique).mockResolvedValue({
        ownerUserId: isOwner ? f.actor.userId : "different-owner",
      } as never);
      f.actor.isDeploymentOwner = !isOwner;
      const response = await call(f.handler, f.actor, "me", null);
      await expect(response.json()).resolves.toMatchObject({
        json: { needsModel: !isOwner, defaultProvider: isOwner ? "openrouter" : null },
      });
    },
  );

  it("does not grant platform access to a missing current account", async () => {
    const f = modelGateDeps({ agentRuntime: "pi", deploymentModelConfigured: true });
    f.deps.env.platformModelAllowlist = "owner_only";
    Object.assign(f.deps.prisma.user, { findUnique: vi.fn(async () => null) });
    vi.mocked(f.deps.prisma.deploymentSettings.findUnique).mockResolvedValue({
      ownerUserId: f.actor.userId,
    } as never);
    const response = await call(f.handler, f.actor, "me", null);
    await expect(response.json()).resolves.toMatchObject({
      json: { needsModel: true, defaultProvider: null },
    });
  });

  it.each(["none", undefined])("keeps local defaults usable with policy %s", async (policy) => {
    const f = modelGateDeps({ agentRuntime: "pi", deploymentModelConfigured: true });
    f.deps.env.platformModelAllowlist = parsePlatformModelAllowlist(policy);
    f.deps.env.defaultProvider = "local";
    f.deps.env.defaultModel = "local-model";
    Object.assign(f.deps.prisma.user, {
      findUnique: vi.fn(async () => ({ email: "member@outside.test", emailVerified: false })),
    });
    const response = await call(f.handler, f.actor, "me", null);
    await expect(response.json()).resolves.toMatchObject({
      json: { needsModel: false, defaultProvider: "local", defaultModel: "local-model" },
    });
  });

  it("does not claim an unconfigured local environment default can start runs", async () => {
    const f = modelGateDeps({ agentRuntime: "pi" });
    f.deps.env.platformModelAllowlist = "owner_only";
    f.deps.env.defaultProvider = "local";
    f.deps.env.defaultModel = "fixture-local-model";
    Object.assign(f.deps.prisma.user, {
      findUnique: vi.fn(async () => ({ email: "member@outside.test", emailVerified: false })),
    });
    const response = await call(f.handler, f.actor, "me", null);
    await expect(response.json()).resolves.toMatchObject({ json: { needsModel: true } });
  });

  it("rejects a reply quote without a reply target", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyQuote: "just this span",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });

  it("rejects an over-length reply quote", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyToMessageId: "parent-1",
      replyQuote: "x".repeat(REPLY_QUOTE_MAX_LENGTH + 1),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });
});

describe("platform model target send authorization", () => {
  function targetSendFixture(kind: "owned" | "foreign" | "missing-secret", accepted = false) {
    const actor = {
      userId: "member",
      spaceId: "space",
      email: "member@example.test",
      isDeploymentOwner: false,
    } satisfies Actor;
    const connection = {
      id: "connection",
      userId: kind === "foreign" ? "different-user" : actor.userId,
      provider: "openai",
      secretId: "user-secret",
      connectionRevision: 1,
      preferences: [],
    };
    const bot = {
      id: "bot",
      userId: actor.userId,
      spaceId: actor.spaceId,
      archivedAt: null,
      name: "Test Bot",
      thread: { id: "thread" },
      computer: null,
      modelProvider: "openai",
      modelId: "user-model",
      modelCredentialId: connection.id,
    };
    const createMessage = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "message",
      seq: 0,
      ...data,
    }));
    const active = {
      id: "active-run",
      taskId: "task",
      botId: bot.id,
      status: "running",
      trigger: "user",
    };
    const prisma = {
      user: { findUnique: vi.fn(async () => ({ email: actor.email, emailVerified: true })) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
      spaceMember: { findUnique: vi.fn(async () => null) },
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
      userModelCredential: {
        findFirst: vi.fn(
          async ({ where }: { where: { id?: string; userId: string; provider?: string } }) =>
            (!where.id || where.id === connection.id) &&
            where.userId === connection.userId &&
            (!where.provider || where.provider === connection.provider)
              ? connection
              : null,
        ),
      },
      secret: {
        findFirst: vi.fn(
          async ({ where }: { where: { id: string; userId: string; spaceId: null } }) =>
            kind !== "missing-secret" &&
            where.id === connection.secretId &&
            where.userId === actor.userId &&
            where.spaceId === null
              ? {
                  id: connection.secretId,
                  userId: actor.userId,
                  spaceId: null,
                  ciphertext: "fake-user-cipher",
                }
              : null,
        ),
      },
      bot: {
        findFirst: vi.fn(
          async ({ where }: { where: { id: string; userId: string; spaceId: string } }) =>
            where.id === bot.id && where.userId === actor.userId && where.spaceId === actor.spaceId
              ? bot
              : null,
        ),
      },
      taughtSkill: { findFirst: vi.fn(async () => null) },
      thread: { update: vi.fn(async () => ({ nextMessageSeq: 1, nextEventSeq: 1 })) },
      message: {
        create: createMessage,
        update: vi.fn(async () => ({})),
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { threadId_clientNonce: { threadId: string; clientNonce: string } };
          }) =>
            accepted &&
            where.threadId_clientNonce.threadId === "thread" &&
            where.threadId_clientNonce.clientNonce === "accepted"
              ? { id: "accepted-message", seq: 7, runId: active.id, sourceRuns: [active] }
              : null,
        ),
      },
      task: { create: vi.fn(async () => ({ id: "new-task" })) },
      run: {
        findMany: vi.fn(async () => [active]),
        findUnique: vi.fn(async () => ({ status: "running", startedAt: new Date(0) })),
        create: vi.fn(async () => ({ id: "new-run", taskId: "new-task" })),
      },
      steeringMessage: { create: vi.fn(async () => ({ id: "steering" })) },
      event: {
        create: vi.fn(async () => ({ seq: 0 })),
        findFirst: vi.fn(async ({ where }: { where: { type?: string } }) =>
          where.type
            ? { payload: { messageId: "accepted-message", runIds: [active.id] } }
            : { seq: 9 },
        ),
      },
    };
    Object.assign(prisma, {
      $transaction: async (operation: (tx: typeof prisma) => unknown) => operation(prisma),
    });
    const notify = vi.fn(async () => undefined);
    const deps = {
      prisma,
      env: {
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "host-model",
        platformModelAllowlist: "owner_only",
      },
      secrets: { load: vi.fn(async () => "fake-user-key") },
      events: { notify },
      jobs: { enqueue: vi.fn(async () => undefined) },
    } as unknown as RouterDeps;
    return {
      actor,
      bot,
      createMessage,
      notify,
      prisma,
      deps,
      handler: new RPCHandler(createRouter(deps)),
    };
  }

  it("accepts the target's owned connection without a platform restriction or deployment model", async () => {
    const f = targetSendFixture("owned");
    const deps = {
      ...f.deps,
      env: { ...f.deps.env, platformModelAllowlist: [], deploymentModelConfigured: false },
    };
    const client = createRouterClient(createRouter(deps), { context: { actor: f.actor } });
    await expect(client.threads.send({ botId: "bot", text: "hello" })).resolves.toMatchObject({
      runId: "active-run",
    });
    expect(f.createMessage).toHaveBeenCalledOnce();
  });

  it.each(["none", "unavailable", "deployment"])(
    "uses the sender's default (%s) even when the shared bot's creator has a private model",
    async (source) => {
      const f = targetSendFixture("owned");
      const memberGrant = "reader-grant";
      Object.assign(f.bot, { sharedChat: true, teamAccessKey: "published" });
      Object.assign(f.prisma.thread, {
        findFirst: async () => ({
          id: "shared",
          teamBot: f.bot,
          teamReaders: [{ grant: memberGrant }],
        }),
      });
      Object.assign(f.prisma, { $queryRaw: async () => [{ teamBotId: f.bot.id }] });
      Object.assign(f.prisma.user, {
        findMany: async () => [{ id: f.actor.userId, name: "Sender" }],
      });
      if (source === "unavailable") {
        const modelDefaultHistory = [
          {
            value: { provider: "openai", modelId: "missing" },
            revision: 1,
            receipt: { clientNonce: "fixture", requestHash: "fixture" },
          },
        ];
        Object.assign(f.prisma.spaceMember, {
          findUnique: async () => ({ member: { user: { modelDefaultHistory } } }),
        });
        Object.assign(f.prisma.spaceModelPreference, { findMany: async () => [] });
      }
      const deps = {
        ...f.deps,
        env: {
          ...f.deps.env,
          platformModelAllowlist: [],
          deploymentModelConfigured: source !== "none",
        },
      };
      const client = createRouterClient(createRouter(deps), { context: { actor: f.actor } });
      const result = await client.threads.send({ botId: f.bot.id, memberGrant, text: "hello" });
      if (source === "deployment") {
        expect(result).toMatchObject({ runIds: ["new-run"] });
      } else {
        expect(result).toMatchObject({ modelRequired: true, runIds: [] });
        expect(f.prisma.run.create).not.toHaveBeenCalled();
        expect(deps.jobs.enqueue).not.toHaveBeenCalled();
      }
      expect(f.prisma.userModelCredential.findFirst).not.toHaveBeenCalled();
    },
  );

  it.each(["screen question", "image edit"])(
    "rejects %s requests without a model before accepting the attachment",
    async (kind) => {
      const f = targetSendFixture("missing-secret");
      const deps = {
        ...f.deps,
        env: { ...f.deps.env, platformModelAllowlist: [], deploymentModelConfigured: false },
      };
      const client = createRouterClient(createRouter(deps), { context: { actor: f.actor } });
      const send =
        kind === "screen question"
          ? client.threads.askAboutScreen({
              botId: f.bot.id,
              threadId: f.bot.thread.id,
              question: "What is this?",
              contentBase64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              clientNonce: "screen-crop",
            })
          : client.threads.send({
              botId: f.bot.id,
              replyToMessageId: "original",
              imageHandling: "confirm",
              imageEdit: {
                artifactId: "original-image",
                marks: [{ kind: "pin", points: [{ x: 200, y: 300 }], note: "Make it larger" }],
              },
              clientNonce: "marked-image",
            });
      await expect(send).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Connect a model to start a run.",
      });
      expect(f.createMessage).not.toHaveBeenCalled();
      expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    },
  );

  it("accepts the message and posts model guidance when there is no deployment model", async () => {
    const f = targetSendFixture("missing-secret");
    const deps = {
      ...f.deps,
      env: { ...f.deps.env, platformModelAllowlist: [], deploymentModelConfigured: false },
    };
    const client = createRouterClient(createRouter(deps), { context: { actor: f.actor } });
    await expect(client.threads.send({ botId: "bot", text: "hello" })).resolves.toMatchObject({
      modelRequired: true,
      runIds: [],
    });
    expect(f.createMessage).toHaveBeenCalledTimes(2);
    expect(f.createMessage).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        role: "bot",
        blocks: expect.arrayContaining([{ kind: "first_run_action", action: "connect_model" }]),
      }),
    });
    expect(f.prisma.run.create).not.toHaveBeenCalled();
    expect(f.prisma.steeringMessage.create).not.toHaveBeenCalled();
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });

  it.each(["owned", "foreign", "missing-secret"] as const)(
    "checks the target's %s BYOK binding independently of a missing Space default",
    async (kind) => {
      const f = targetSendFixture(kind);
      const { response } = await f.handler.handle(
        new Request("http://127.0.0.1/rpc/threads/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { botId: "bot", text: "hello" } }),
        }),
        { prefix: "/rpc", context: { actor: f.actor } },
      );
      const body = await response!.json();
      expect(response!.status, JSON.stringify(body)).toBe(200);
      if (kind === "owned") {
        expect(body).toEqual({
          json: expect.objectContaining({ runId: "active-run", taskId: "task", seq: 0 }),
        });
        expect(f.createMessage).toHaveBeenCalledExactlyOnceWith({
          data: expect.objectContaining({
            threadId: "thread",
            role: "user",
            blocks: [{ kind: "text", text: "hello" }],
          }),
        });
        expect(f.notify).toHaveBeenCalledWith("thread", 0);
      } else {
        expect(body).toMatchObject({ json: { modelRequired: true, runIds: [] } });
        expect(f.createMessage).toHaveBeenCalledTimes(2);
        expect(f.prisma.run.create).not.toHaveBeenCalled();
        expect(f.prisma.steeringMessage.create).not.toHaveBeenCalled();
        expect(f.deps.jobs.enqueue).not.toHaveBeenCalled();
      }
    },
  );

  it("returns an accepted send receipt before checking newly revoked model access", async () => {
    const f = targetSendFixture("missing-secret", true);
    const { response } = await f.handler.handle(
      new Request("http://127.0.0.1/rpc/threads/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot", text: "hello", clientNonce: "accepted" } }),
      }),
      { prefix: "/rpc", context: { actor: f.actor } },
    );
    const body = await response!.json();
    expect(response!.status, JSON.stringify(body)).toBe(200);
    expect(body).toEqual({
      json: { runId: "active-run", taskId: "task", seq: 7, runIds: ["active-run"] },
    });
    expect(f.prisma.message.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { threadId_clientNonce: { threadId: "thread", clientNonce: "accepted" } },
      }),
    );
    expect(f.prisma.user.findUnique).not.toHaveBeenCalled();
    expect(f.prisma.secret.findFirst).not.toHaveBeenCalled();
    expect(f.createMessage).not.toHaveBeenCalled();
    expect(f.prisma.task.create).not.toHaveBeenCalled();
    expect(f.prisma.run.create).not.toHaveBeenCalled();
  });

  it.each([
    { text: "hello", mentions: [{ kind: "bot", id: "bot" }], allowed: true },
    { text: "@Unconfigured hello", mentions: [], allowed: false },
    { text: "@everyone hello", mentions: [], allowed: false },
  ])("authorizes only the actual group targets for $text", async ({ text, mentions, allowed }) => {
    const f = targetSendFixture("owned");
    const group = {
      id: "group",
      name: "Team",
      thread: { id: "thread" },
      members: [
        { bot: { ...f.bot, color: "blue", runs: [] } },
        {
          bot: {
            id: "unconfigured",
            name: "Unconfigured",
            color: "red",
            archivedAt: null,
            runs: [],
          },
        },
      ],
    };
    const updateGroup = vi.fn(async () => group);
    Object.assign(f.prisma, {
      chatGroup: { findFirst: vi.fn(async () => group), update: updateGroup },
      $queryRaw: vi.fn(async () => [{ id: group.id }]),
    });
    const { response } = await f.handler.handle(
      new Request("http://127.0.0.1/rpc/threads/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { groupId: group.id, text, mentions } }),
      }),
      { prefix: "/rpc", context: { actor: f.actor } },
    );
    const body = await response!.json();
    expect(response!.status, JSON.stringify(body)).toBe(allowed ? 200 : 403);
    if (allowed) {
      expect(body).toMatchObject({ json: { runIds: ["active-run"] } });
      expect(f.prisma.steeringMessage.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ botId: "bot", runId: "active-run" }),
      });
      expect(f.prisma.bot.findFirst).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: "unconfigured" }) }),
      );
      expect(f.createMessage).toHaveBeenCalledTimes(1);
    } else {
      expect(body).toMatchObject({ json: { message: "platform_model_forbidden" } });
      expect(f.createMessage).not.toHaveBeenCalled();
      expect(updateGroup).not.toHaveBeenCalled();
    }
    expect(f.prisma.task.create).not.toHaveBeenCalled();
    expect(f.prisma.run.create).not.toHaveBeenCalled();
  });
});

describe("thread answer delivery", () => {
  it("accepts a durable answer when the immediate worker wake fails", async () => {
    const answerRunInput = vi.fn().mockResolvedValue(true);
    const enqueue = vi.fn().mockRejectedValue(new Error("job broker unavailable"));
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          thread: { id: "thread-1" },
          computer: null,
        }),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      events: { answerRunInput },
      jobs: { enqueue },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/threads/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: {
            botId: "bot-1",
            runId: "run-1",
            messageId: "message-1",
            answer: "Paris",
            clientNonce: "call:call-1:spoken-answer",
          },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(answerRunInput).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        clientNonce: "call:call-1:spoken-answer",
      }),
    );
    expect(enqueue).toHaveBeenCalledOnce();
    expect(sink.events.some((event) => event.message === "thread answer enqueue")).toBe(true);
    installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
  });
});

describe("thread stream authorization", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("applies the group receipt source limit before opening a subscription", () => {
    const schema = appContract.threads.subscribeGroupPeerReplies["~orpc"].inputSchema!;
    const sources = Array.from({ length: 20 }, (_, index) => ({
      botId: `bot-${index}`,
      cursor: -1,
    }));
    expect(schema.safeParse({ groupId: "group-1", sources }).success).toBe(true);
    expect(
      schema.safeParse({ groupId: "group-1", sources: [sources[0], sources[0]] }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        groupId: "group-1",
        sources: [...sources, { botId: "older-bot", cursor: 0 }],
      }).success,
    ).toBe(false);
  });

  it.each([false, true])(
    "bounds receipt source resolution with cancellation %s",
    async (cancel) => {
      const actor: Actor = {
        spaceId: "space-1",
        userId: "user-1",
        email: "user@rakazo.test",
        isDeploymentOwner: false,
      };
      const botIds = [
        "chief",
        "scout",
        "former-member",
        "archived-sender",
        "other-owner",
        "older-sender",
      ];
      const abort = new AbortController();
      const gates = botIds.map(() => Promise.withResolvers<void>());
      const bot = (id: string) => ({
        id,
        thread: { id: `thread-${id}` },
        runs: [],
        archivedAt: id === "archived-sender" ? new Date() : null,
      });
      const findBot = vi.fn(
        async ({
          where,
        }: {
          where: { id: string; spaceId: string; userId: string; archivedAt?: null };
        }) => {
          await gates[botIds.indexOf(where.id)]!.promise;
          if (
            where.spaceId !== actor.spaceId ||
            where.userId !== actor.userId ||
            where.id === "other-owner"
          )
            return null;
          return where.archivedAt === null && bot(where.id).archivedAt ? null : bot(where.id);
        },
      );
      const follow = vi.fn((threadId: string, cursor: number) =>
        (async function* () {
          yield {
            id: `event-${threadId}`,
            threadId,
            spaceId: actor.spaceId,
            botId: threadId.slice(7),
            seq: cursor + 1,
            type: "thread.cleared" as const,
            createdAt: new Date().toISOString(),
            payload: {},
          };
        })(),
      );
      const client = createRouterClient(
        createRouter({
          prisma: {
            chatGroup: {
              findFirst: vi.fn(async ({ where }) =>
                where.id === "group-1"
                  ? {
                      id: "group-1",
                      thread: { id: "group-thread" },
                      members: ["chief", "scout"].map((id) => ({ bot: bot(id) })),
                    }
                  : null,
              ),
            },
            bot: { findFirst: findBot },
          },
          events: { follow },
          env: {},
        } as unknown as RouterDeps),
        { context: { actor, signal: abort.signal } },
      );
      const stream = await client.threads.subscribeGroupPeerReplies({
        groupId: "group-1",
        sources: botIds.map((botId, cursor) => ({ botId, cursor })),
      });
      const next = stream.next();
      await vi.waitFor(() => expect(findBot).toHaveBeenCalledTimes(4));
      expect(follow).not.toHaveBeenCalled();
      if (cancel) abort.abort();
      for (const gate of gates) gate.resolve();
      if (cancel) {
        await expect(next).resolves.toMatchObject({ done: true });
        expect(findBot).toHaveBeenCalledTimes(4);
        expect(follow).not.toHaveBeenCalled();
        return;
      }
      await expect(next).resolves.toMatchObject({ done: false });
      expect(findBot).toHaveBeenCalledTimes(6);
      expect(follow.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        ["thread-chief", 0],
        ["thread-scout", 1],
        ["thread-former-member", 2],
        ["thread-archived-sender", 3],
        ["thread-older-sender", 5],
      ]);
      expect(
        findBot.mock.calls.every(
          ([{ where }]) => where.spaceId === actor.spaceId && where.userId === actor.userId,
        ),
      ).toBe(true);
      await stream.return?.(undefined);
      const unauthorized = await client.threads.subscribeGroupPeerReplies({
        groupId: "other-group",
        sources: [{ botId: "chief", cursor: 0 }],
      });
      await expect(unauthorized.next()).rejects.toBeDefined();
      expect(findBot).toHaveBeenCalledTimes(6);
    },
  );

  function threadStream(trigger = "bot_message") {
    vi.useFakeTimers();
    const queued: ProductEvent[] = [];
    let waiting: ((result: IteratorResult<ProductEvent>) => void) | undefined;
    const follow = {
      next: () =>
        queued.length > 0
          ? Promise.resolve({ done: false as const, value: queued.shift()! })
          : new Promise<IteratorResult<ProductEvent>>((resolve) => {
              waiting = resolve;
            }),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
    };
    const emit = (seq: number, text: string, extra?: Partial<ProductEvent>) => {
      const event: ProductEvent = {
        id: `event-${seq}`,
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        seq,
        type: "thread.message.created",
        createdAt: new Date().toISOString(),
        payload: { text },
        ...extra,
      };
      if (waiting) {
        waiting({ done: false, value: event });
        waiting = undefined;
      } else {
        queued.push(event);
      }
    };
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          thread: { id: "thread-1" },
          computer: null,
        }),
      },
      run: {
        findUnique: vi.fn().mockResolvedValue({ trigger }),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      events: { follow: vi.fn(() => follow) },
      env: { webOrigin: "http://127.0.0.1:5173", screenProxySecret: "fake-test-secret" },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const stillAuthorized = vi.fn().mockResolvedValue(true);
    const client = createRouterClient(createRouter(deps), {
      context: { actor, stillAuthorized },
    });
    return { client, emit, follow, stillAuthorized, findBot: prisma.bot.findFirst };
  }

  it("stops delivering a busy thread once the session is revoked", async () => {
    const { client, emit, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    emit(1, "before");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 1 } });
    expect(stillAuthorized).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    emit(2, "still signed in");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 2 } });
    expect(stillAuthorized).toHaveBeenCalledTimes(1);

    stillAuthorized.mockResolvedValue(false);
    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    emit(3, "after revocation");
    await expect(stream.next()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(follow.return).toHaveBeenCalled();
  });

  it("ends an idle stream at its next heartbeat once the session is revoked", async () => {
    const { client, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    stillAuthorized.mockResolvedValue(false);
    const ended = expect(stream.next()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    await ended;
    expect(follow.return).toHaveBeenCalled();
  });

  it("keeps the heartbeat deadline when ordinary peer progress is filtered", async () => {
    const { client, emit } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });
    let frame: ProductEvent | undefined;
    const next = stream.next().then((result) => {
      frame = result.value;
    });
    try {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS / 2);
      emit(1, "progress", { type: "thread.progress", runId: "run-peer", payload: {} });
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS / 2);
      expect(frame?.type).toBe("heartbeat");
    } finally {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
      await next;
      await stream.return?.(undefined);
    }
  });

  it("keeps ticket replies visible in ordinary streams without forwarding execution details", async () => {
    const { client, emit } = threadStream("tickets");
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });
    const text = { kind: "text", text: "Ticket result" };
    emit(1, "result", { runId: "run-ticket", payload: { blocks: [text, { kind: "steps" }] } });
    await expect(stream.next()).resolves.toMatchObject({
      value: { seq: 1, payload: { blocks: [text] } },
    });
    await stream.return?.(undefined);
  });

  it("keeps ticket text from admitting new events to the receipt-only stream", async () => {
    const { client, emit } = threadStream("tickets");
    const stream = await client.threads.subscribe({
      botId: "bot-1",
      cursor: -1,
      peerReceiptChangesOnly: true,
    });
    const receipt = { kind: "bot_message_received", text: "Reply" };
    emit(1, "ticket result", {
      runId: "run-ticket",
      payload: { replyToMessageId: "other-send", blocks: [receipt, { kind: "text" }] },
    });
    emit(2, "ticket input", {
      runId: "run-ticket",
      payload: { replyToMessageId: "group-send", blocks: [receipt, { kind: "ask" }] },
    });
    await expect(stream.next()).resolves.toMatchObject({
      value: { seq: 2, payload: { replyToMessageId: "group-send" } },
    });
    await stream.return?.(undefined);
  });

  it("preserves the older Web receipt subscription and filters its direct conversation", async () => {
    const { client, emit, findBot } = threadStream();
    const stream = await client.threads.subscribe({
      botId: "bot-1",
      cursor: -1,
      peerReceiptChangesOnly: true,
    });
    const next = stream.next();
    emit(1, "ordinary direct conversation");
    emit(2, "reply", {
      payload: {
        replyToMessageId: "group-send",
        blocks: [{ kind: "bot_message_received", text: "Reply" }],
      },
    });
    expect((await next).value).toMatchObject({ seq: 2, type: "thread.message.created" });
    expect(findBot).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "bot-1", spaceId: "workspace-1", userId: "user-1" } }),
    );
    const cleared = stream.next();
    emit(3, "clear", { type: "thread.cleared", payload: { cancelledRunIds: ["run-1"] } });
    expect((await cleared).value?.payload).toEqual({});
    await stream.return?.(undefined);
  });

  it("keeps one group receipt stream for two senders and projects only receipt changes", async () => {
    vi.useFakeTimers();
    const actor: Actor = {
      spaceId: "space-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: false,
    };
    const sources = new Map(
      ["chief", "scout"].map((botId) => {
        const threadId = `thread-${botId}`;
        let waiting = Promise.withResolvers<IteratorResult<ProductEvent>>();
        const source = {
          next: () => waiting.promise,
          return: vi.fn(async () => ({ done: true as const, value: undefined })),
        };
        const emit = (
          type: ProductEvent["type"],
          seq: number,
          payload: ProductEvent["payload"],
        ) => {
          const current = waiting;
          waiting = Promise.withResolvers();
          current.resolve({
            done: false,
            value: {
              id: `event-${botId}-${seq}`,
              botId,
              spaceId: actor.spaceId,
              threadId,
              seq,
              type,
              createdAt: new Date().toISOString(),
              payload,
            },
          });
        };
        return [threadId, { emit, source }] as const;
      }),
    );
    const bot = (id: string) => ({
      id,
      archivedAt: null,
      runs: [],
      thread: { id: `thread-${id}` },
    });
    const follow = vi.fn((threadId: string) => sources.get(threadId)!.source);
    const abort = new AbortController();
    const client = createRouterClient(
      createRouter({
        prisma: {
          chatGroup: {
            findFirst: vi.fn(async () => ({
              id: "group-1",
              thread: { id: "group-thread" },
              members: ["chief", "scout"].map((id) => ({ bot: bot(id) })),
            })),
          },
          bot: { findFirst: vi.fn(async ({ where }) => bot(where.id)) },
        },
        events: { follow },
        env: {},
      } as unknown as RouterDeps),
      { context: { actor, signal: abort.signal } },
    );
    const stream = await client.threads.subscribeGroupPeerReplies({
      groupId: "group-1",
      sources: [
        { botId: "chief", cursor: 4 },
        { botId: "scout", cursor: 7 },
      ],
    });
    const heartbeat = stream.next();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS / 2);
    sources.get("thread-chief")!.emit("thread.progress", 5, {});
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS / 2);
    await expect(heartbeat).resolves.toMatchObject({
      value: { type: "heartbeat", threadId: "group-thread" },
    });
    expect(follow.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["thread-chief", 4],
      ["thread-scout", 7],
    ]);

    const clear = stream.next();
    sources.get("thread-scout")!.emit("thread.cleared", 8, { cancelledRunIds: ["run-1"] });
    await expect(clear).resolves.toMatchObject({
      value: { type: "thread.cleared", botId: "scout", seq: 8 },
    });
    expect((await clear).value?.payload).toEqual({});
    const reply = stream.next();
    sources.get("thread-chief")!.emit("thread.message.created", 6, {
      replyToMessageId: "receipt-1",
      blocks: [{ kind: "bot_message_received", text: "Reply" }],
    });
    await expect(reply).resolves.toMatchObject({
      value: {
        type: "thread.message.created",
        botId: "chief",
        seq: 6,
      },
    });
    expect((await reply).value?.payload).toEqual({ replyToMessageId: "receipt-1" });
    const idle = stream.next();
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await expect(idle).resolves.toMatchObject({ done: true });
    for (const { source } of sources.values()) expect(source.return).toHaveBeenCalledOnce();
  });

  it("re-checks authorization before skipping filtered peer events", async () => {
    const { client, emit, follow, stillAuthorized } = threadStream();
    const stream = await client.threads.subscribe({ botId: "bot-1", cursor: -1 });

    emit(1, "before");
    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 1 } });
    expect(stillAuthorized).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + SESSION_RECHECK_MS);
    stillAuthorized.mockResolvedValue(false);
    emit(2, "hidden", { type: "thread.progress", runId: "run-peer", payload: {} });
    const pending = stream.next();
    const outcome = await Promise.race([
      pending.then(
        () => "yielded" as const,
        () => "rejected" as const,
      ),
      (async () => {
        for (let step = 0; step < 30; step++) {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(0);
        }
        return "still-open" as const;
      })(),
    ]);
    expect(outcome).toBe("rejected");
    await expect(pending).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(stillAuthorized).toHaveBeenCalledTimes(1);
    expect(follow.return).toHaveBeenCalled();
  });
});

describe("MCP server deletion", () => {
  const attachedIds = ["rotated-secret", "old-secret", null];
  it.each(attachedIds)("deletes the attached credential (%s)", async (secretId) => {
    const deleteServer = vi.fn().mockResolvedValue({ secretId });
    const deleteSecrets = vi
      .fn()
      .mockResolvedValue({ count: secretId === "rotated-secret" ? 1 : 0 });
    const lockMaterial = vi.fn().mockResolvedValue(1);
    const appendAudit = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({ id: "server-1", secretId: "old-secret" }),
        delete: deleteServer,
      },
      secret: { deleteMany: deleteSecrets },
      message: { findMany: vi.fn().mockResolvedValue([]) },
      space: { findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      auditEvent: { createMany: appendAudit },
      $executeRaw: lockMaterial,
      $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/mcp-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/mcp/servers/remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { id: "server-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(lockMaterial).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining("mcp-oauth-material")]),
      "server-1",
    );
    expect(lockMaterial).toHaveBeenCalledBefore(deleteServer);
    expect(deleteServer).toHaveBeenCalledWith({
      where: { id: "server-1", spaceId: actor.spaceId, userId: actor.userId },
      select: { secretId: true },
    });
    if (secretId)
      expect(deleteSecrets).toHaveBeenCalledWith({
        where: { id: secretId, spaceId: actor.spaceId, userId: actor.userId },
      });
    else expect(deleteSecrets).not.toHaveBeenCalled();
    if (secretId === "rotated-secret") {
      expect(appendAudit).toHaveBeenCalledTimes(1);
      expect(deleteSecrets).toHaveBeenCalledBefore(appendAudit);
      expect(appendAudit).toHaveBeenCalledWith({
        skipDuplicates: true,
        data: [
          {
            id: expect.any(String),
            createdAt: expect.any(Date),
            organizationId: "org-1",
            spaceId: actor.spaceId,
            actorId: actor.userId,
            actorType: "user",
            action: "credential.deleted",
            targetType: "mcp_server",
            targetId: "server-1",
            outcome: "success",
            metadata: {},
          },
        ],
      });
    } else expect(appendAudit).not.toHaveBeenCalled();
  });
});

describe("MCP prepared credential updates", () => {
  it("keeps slow secret I/O outside transactions and retries a concurrent OAuth edit", async () => {
    let clock = 0;
    let active = false;
    let writes = 0;
    const server = {
      id: "server",
      spaceId: "space",
      userId: "user",
      slug: "demo",
      name: "Demo",
      description: "",
      enabled: true,
      allowAllTools: false,
      allowedTools: [],
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/mcp",
      secretId: "old",
      revision: 1,
      args: [],
      env: {},
      headers: {},
      command: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const rows = new Map([["old", { id: "old", ciphertext: "old-ref" }]]);
    const values = new Map([
      [
        "old-ref",
        JSON.stringify({ oauth: { tokens: { access_token: "old", token_type: "bearer" } } }),
      ],
    ]);
    const prisma = {
      mcpServer: {
        findFirst: async () => ({ ...server }),
        update: async ({
          data,
        }: {
          data: { secretId: string; revision: { increment: number } };
        }) => {
          Object.assign(server, data, { revision: server.revision + data.revision.increment });
          return { ...server };
        },
      },
      secret: {
        findFirst: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
        create: async ({ data }: { data: { id: string; ciphertext: string } }) => {
          rows.set(data.id, data);
          return data;
        },
        deleteMany: async ({ where }: { where: { id: string } }) => {
          rows.delete(where.id);
          return { count: 1 };
        },
        count: async ({ where }: { where: { ciphertext: string } }) =>
          [...rows.values()].filter((row) => row.ciphertext === where.ciphertext).length,
      },
      botSecret: { count: async () => 0 },
      integrationProviderConfig: { count: async () => 0 },
      nativeAppConfig: { count: async () => 0 },
      deploymentIdentity: { count: async () => 0 },
      deploymentTransferSession: { count: async () => 0 },
      deploymentTransferItem: { count: async () => 0 },
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      async $transaction(callback: (tx: typeof prisma) => Promise<unknown>) {
        active = true;
        const start = clock;
        try {
          const result = await callback(prisma);
          if (clock - start > 5000) throw new Error("Transaction expired");
          return result;
        } finally {
          active = false;
        }
      },
    };
    const secrets = {
      load: async (ref: string) => {
        expect(active).toBe(false);
        clock += 15000;
        return values.get(ref)!;
      },
      put: async (plaintext: string) => {
        expect(active).toBe(false);
        clock += 15000;
        const id = `write-${++writes}`;
        values.set(id, plaintext);
        if (writes === 1) {
          rows.set("concurrent", { id: "concurrent", ciphertext: "concurrent-ref" });
          values.set(
            "concurrent-ref",
            JSON.stringify({
              oauth: { tokens: { access_token: "concurrent", token_type: "bearer" } },
            }),
          );
          server.secretId = "concurrent";
          server.revision++;
        }
        return { id, ref: id, ciphertext: id };
      },
      delete: vi.fn(async (ref: string) => {
        expect(active).toBe(false);
        values.delete(ref);
      }),
    };
    const deps = {
      prisma,
      secrets,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "space",
      userId: "user",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    await client.mcp.servers.update({ id: "server", secret: "updated-key" });
    expect(writes).toBe(2);
    expect(values.has("write-1")).toBe(false);
    expect(JSON.parse(values.get(server.secretId)!)).toMatchObject({
      secret: "updated-key",
      oauth: { tokens: { access_token: "concurrent" } },
    });
  });
});

describe("MCP loopback endpoints", () => {
  const LOOPBACK = "http://localhost:3100/api/auth/get-session";

  function mcpDeps() {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      id: "server-1",
      secretId: null,
      revision: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }));
    const prisma = {
      mcpServer: {
        create,
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: "server-1", endpoint: LOOPBACK, secretId: null }),
      },
      mcpOAuthSession: {
        count: vi.fn().mockResolvedValue(0),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      secret: { findFirst: vi.fn() },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue({ ownerUserId: "owner-1" }) },
      $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    return { create, handler: new RPCHandler(createRouter(deps)) };
  }

  function actor(isDeploymentOwner: boolean): Actor {
    return {
      spaceId: "workspace-1",
      userId: isDeploymentOwner ? "owner-1" : "member-1",
      email: "user@rakazo.test",
      isDeploymentOwner,
    };
  }

  function rpc(path: string, json: unknown) {
    return new Request(`http://127.0.0.1/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json }),
    });
  }

  const createInput = {
    transport: "streamable_http",
    slug: "local",
    name: "Local",
    endpoint: LOOPBACK,
  };

  it("refuses a loopback endpoint from a user who is not the deployment owner", async () => {
    const { create, handler } = mcpDeps();
    const { response } = await handler.handle(rpc("mcp/servers/create", createInput), {
      prefix: "/rpc",
      context: { actor: actor(false) },
    });

    expect(response.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("lets the deployment owner save a loopback endpoint", async () => {
    const { create, handler } = mcpDeps();
    const { response } = await handler.handle(rpc("mcp/servers/create", createInput), {
      prefix: "/rpc",
      context: { actor: actor(true) },
    });

    expect(response.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("returns 409 CONFLICT on duplicate MCP slug unique-constraint collision during create", async () => {
    const { create, handler } = mcpDeps();
    create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    const { response } = await handler.handle(rpc("mcp/servers/create", createInput), {
      prefix: "/rpc",
      context: { actor: actor(true) },
    });

    expect(response.status).toBe(409);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("discovers unfiltered server tools via mcp.servers.listTools and conflicts on revision change", async () => {
    const catalog = {
      revision: 3,
      health: {
        status: "ok" as const,
        message: null,
        code: null,
        toolCount: 2,
        checkedAt: "2026-12-23T00:00:00.000Z",
      },
      tools: [
        { name: "chat_list", description: "List chats", readOnly: true, requiresApproval: false },
        { name: "message_send", description: "Send", readOnly: false, requiresApproval: true },
      ],
    };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "server-1",
        slug: "feishu-a1b2c3",
        spaceId: "workspace-1",
        userId: "owner-1",
        enabled: true,
        revision: 3,
      })
      .mockResolvedValueOnce({ id: "server-1" })
      .mockResolvedValueOnce({
        id: "server-1",
        slug: "feishu-a1b2c3",
        spaceId: "workspace-1",
        userId: "owner-1",
        enabled: true,
        revision: 3,
      })
      .mockResolvedValueOnce(null);
    const listServerTools = vi.fn().mockResolvedValue(catalog);
    const prisma = { mcpServer: { findFirst } } as unknown as PrismaClient;
    const deps = {
      prisma,
      mcpConnector: { check: vi.fn(), listServerTools },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));

    const ok = await handler.handle(rpc("mcp/servers/listTools", { id: "server-1" }), {
      prefix: "/rpc",
      context: { actor: actor(true) },
    });
    expect(ok.response.status).toBe(200);
    await expect(ok.response.json()).resolves.toEqual({ json: catalog });
    expect(listServerTools).toHaveBeenCalledTimes(1);

    const conflict = await handler.handle(rpc("mcp/servers/listTools", { id: "server-1" }), {
      prefix: "/rpc",
      context: { actor: actor(true) },
    });
    expect(conflict.response.status).toBe(409);
  });

  it("refuses to start OAuth against a stored loopback endpoint for a non-owner", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      const { handler } = mcpDeps();
      const { response } = await handler.handle(
        rpc("mcp/oauth/begin", {
          serverId: "server-1",
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        }),
        { prefix: "/rpc", context: { actor: actor(false) } },
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { json: { message: string } };
      expect(body.json.message).toMatch(/HTTPS/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("private API connectors", () => {
  function privateDeps(mcpAllowPrivateEndpoint = false) {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      id: "install-1",
      secretId: null,
      version: "1.0.0",
      digest: "sha256:fake",
      createdAt: new Date(0),
    }));
    const prisma = {
      capabilityInstall: { create },
      $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        mcpAllowPrivateEndpoint,
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    return { create, handler: new RPCHandler(createRouter(deps)) };
  }

  function actor(isDeploymentOwner: boolean): Actor {
    return {
      spaceId: "workspace-1",
      userId: isDeploymentOwner ? "owner-1" : "member-1",
      email: "user@rakazo.test",
      isDeploymentOwner,
    };
  }

  function rpc(path: string, json: unknown) {
    return new Request(`http://127.0.0.1/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json }),
    });
  }

  const installInput = {
    kind: "api",
    name: "Local API",
    source: "http://localhost:4000",
    config: {
      auth: { type: "none" },
      operations: [{ id: "list_items", method: "GET", path: "/items" }],
    },
  };

  it.each([
    ["the deployment owner", true, false],
    ["every user under the instance flag", false, true],
  ])("lets %s install a loopback API connector", async (_label, owner, flag) => {
    const { create, handler } = privateDeps(flag);
    const { response } = await handler.handle(rpc("capabilities/install", installInput), {
      prefix: "/rpc",
      context: { actor: actor(owner) },
    });

    expect(response.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses a loopback API connector from a user who is not the deployment owner", async () => {
    const { create, handler } = privateDeps();
    const { response } = await handler.handle(rpc("capabilities/install", installInput), {
      prefix: "/rpc",
      context: { actor: actor(false) },
    });

    expect(response.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("connections.begin", () => {
  function fixture(rows: Array<{ id: string; status: string }> = []) {
    const begin = vi.fn().mockResolvedValue({
      state: "new-authorization-request",
      authorizationUrl: "https://auth.example/authorize",
    });
    const findMany = vi.fn().mockResolvedValue(rows);
    const update = vi.fn();
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "conn-new",
      ...data,
      createdAt: new Date(0),
    }));
    const tx = {
      $executeRaw: vi.fn(),
      connection: { findMany, update, updateMany, create },
    };
    const deps = {
      prisma: {
        connection: { updateMany },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx)),
      },
      connectors: { managed: vi.fn(() => ({ begin })) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    return { begin, findMany, update, updateMany, create, client };
  }

  it("creates a new grant and preserves old revoked references", async () => {
    const f = fixture([{ id: "conn-old", status: "revoked" }]);
    await expect(
      f.client.connections.begin({
        connectorId: "composio",
        provider: "gmail",
        displayName: "Gmail",
      }),
    ).resolves.toEqual({
      connectionId: "conn-new",
      authorizationUrl: "https://auth.example/authorize",
    });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: "workspace-1",
        userId: "user-1",
        provider: "gmail",
        status: "pending",
        metadata: { authRevision: expect.any(String) },
      }),
    });
    const revision = f.create.mock.calls[0]![0].data.metadata;
    expect(f.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "conn-new", spaceId: "workspace-1", userId: "user-1", status: "pending" },
        data: expect.objectContaining({
          metadata: { ...(revision as object), state: "new-authorization-request" },
        }),
      }),
    );
  });

  it.each(["error", "revoked"])(
    "reauthorizes only the requested %s source into a new row",
    async (status) => {
      const f = fixture([
        { id: "sibling-error", status: "error" },
        { id: "requested", status },
      ]);
      await f.client.connections.begin({
        connectorId: "pipedream",
        provider: "gmail",
        displayName: "My account",
        connectionId: "requested",
      });
      expect(f.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            spaceId: "workspace-1",
            userId: "user-1",
            connectorId: "pipedream",
            provider: "gmail",
          },
        }),
      );
      expect(f.update).not.toHaveBeenCalled();
      expect(f.create).toHaveBeenCalledOnce();
    },
  );

  it("does not replace a live account or an in-progress authorization", async () => {
    for (const status of ["connected", "pending"]) {
      const f = fixture([{ id: "live", status }]);
      await expect(
        f.client.connections.begin({
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          connectionId: "live",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.begin).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      expect(f.update).not.toHaveBeenCalled();
    }
  });

  it("rejects a target outside this owner, Space, and catalog item", async () => {
    const f = fixture([{ id: "owned-sibling", status: "error" }]);
    await expect(
      f.client.connections.begin({
        connectorId: "composio",
        provider: "gmail",
        displayName: "Gmail",
        connectionId: "not-in-scope",
      }),
    ).rejects.toThrow();
    expect(f.begin).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("does not change old accounts when the new authorization fails", async () => {
    const f = fixture([{ id: "old-error", status: "error" }]);
    f.begin.mockRejectedValue(new Error("Authorization unavailable"));
    await expect(
      f.client.connections.begin({
        connectorId: "composio",
        provider: "gmail",
        displayName: "Gmail",
        connectionId: "old-error",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.update).not.toHaveBeenCalled();
    expect(f.updateMany).toHaveBeenCalledWith({
      where: { id: "conn-new", spaceId: "workspace-1", userId: "user-1", status: "pending" },
      data: { status: "error" },
    });
  });
});

describe("connections.complete", () => {
  it("disconnects a reserved grant without revoking an account by app name", async () => {
    const current = {
      id: "reserved-grant",
      connectorId: "composio",
      provider: "gmail",
      providerRef: null,
      status: "pending",
      metadata: { authRevision: "reserved-authorization", chatAppGrant: true },
    };
    const revoke = vi.fn(async () => undefined);
    const tx = {
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn(async (query: TemplateStringsArray, ..._params: unknown[]) =>
        query.join(" ").includes("RETURNING xmin") ? [{ version: "1" }] : [],
      ),
      connection: {
        findFirst: vi.fn(async () => current),
        count: vi.fn(async () => 0),
      },
      space: { findUniqueOrThrow: vi.fn(async () => ({ organizationId: "org-test" })) },
      auditEvent: { createMany: vi.fn(async () => ({ count: 1 })) },
    };
    const deps = {
      prisma: {
        ...tx,
        $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
          callback(tx),
        ),
      },
      connectors: { managed: vi.fn(() => ({ revoke })) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    await expect(client.connections.revoke({ connectionId: current.id })).resolves.toEqual({
      ok: true,
    });
    expect(
      tx.$queryRaw.mock.calls.filter(([query]) => query.join(" ").includes("RETURNING xmin")),
    ).toEqual([[expect.any(Array), expect.any(Date), current.id, actor.spaceId, actor.userId]]);
    expect(tx.auditEvent.createMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            action: "connection.revoked",
            targetId: current.id,
            metadata: { remoteOutcome: "not_requested" },
          }),
        ],
      }),
    );
    expect(tx.connection.count).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each(["error", "connected", "pending"])(
    "handles an unresolved %s sibling without adopting its raw ref",
    async (siblingStatus) => {
      const current = {
        id: "new-grant",
        connectorId: "pipedream",
        provider: "gmail",
        providerRef: "new-explicit-request",
        displayName: "New Gmail",
        status: "pending",
        createdAt: new Date(0),
        metadata: { authRevision: "new-authorization" },
      };
      const sibling = {
        id: "old-grant",
        provider: current.provider,
        providerRef: "old-unresolvable-ref",
        status: siblingStatus,
      };
      const resolveConnectedAccountId = vi.fn(
        async (
          _userId: string,
          _slug: string,
          ref: string,
          _excludeIds: string[],
          _spaceId: string,
        ) => (ref === current.providerRef ? "apn_new_explicit" : undefined),
      );
      const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => [
        { ...current, ...data },
      ]);
      const tx = {
        $executeRaw: vi.fn(),
        connection: {
          findFirst: vi.fn(async ({ where }: { where: { id?: unknown; providerRef?: string } }) =>
            typeof where.id === "string"
              ? current
              : where.providerRef === sibling.providerRef
                ? sibling
                : null,
          ),
          findMany: vi.fn(async ({ where }: { where: { providerRef?: string } }) =>
            !where.providerRef || where.providerRef === sibling.providerRef ? [sibling] : [],
          ),
          updateManyAndReturn: update,
        },
      };
      const deps = {
        prisma: {
          connection: { findFirst: vi.fn(async () => current) },
          $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
            callback(tx),
          ),
        },
        connectors: {
          managed: vi.fn(() => ({
            connectionReady: vi.fn(async () => true),
            resolveConnectedAccountId,
          })),
        },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps;
      const actor = {
        spaceId: "workspace-1",
        userId: "user-1",
        email: "user@rakazo.test",
        isDeploymentOwner: true,
      } satisfies Actor;
      const client = createRouterClient(createRouter(deps), { context: { actor } as never });
      const result = await client.connections.complete({ connectionId: current.id });
      expect(tx.connection.findMany).toHaveBeenCalledWith({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          connectorId: current.connectorId,
          id: { not: current.id },
          status: { in: ["connected", "pending", "error"] },
        },
        select: { provider: true, providerRef: true, status: true },
      });
      expect(resolveConnectedAccountId).toHaveBeenCalledWith(
        actor.userId,
        current.provider,
        sibling.providerRef,
        [],
        actor.spaceId,
      );
      if (siblingStatus === "error") {
        expect(result.status).toBe("connected");
        expect(resolveConnectedAccountId).toHaveBeenCalledWith(
          actor.userId,
          current.provider,
          current.providerRef,
          [sibling.providerRef],
          actor.spaceId,
        );
        expect(update).toHaveBeenCalledWith({
          where: { id: current.id, status: "pending" },
          data: { status: "connected", providerRef: "apn_new_explicit" },
        });
      } else {
        expect(result.status).toBe("pending");
        expect(resolveConnectedAccountId).toHaveBeenCalledOnce();
        expect(update).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps a failed sibling's raw ref excluded when its resolver throws", async () => {
    const current = {
      id: "new-grant",
      connectorId: "composio",
      provider: "gmail",
      providerRef: "new-request",
      displayName: "New Gmail",
      status: "pending",
      createdAt: new Date(0),
    };
    const resolveConnectedAccountId = vi.fn(
      async (
        _userId: string,
        _slug: string,
        ref: string,
        _excludeIds: string[],
        _spaceId: string,
      ) => {
        if (ref === "failed-request") throw new Error("Old authorization request no longer exists");
        return "ca_new_explicit";
      },
    );
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => [
      { ...current, ...data },
    ]);
    const tx = {
      $executeRaw: vi.fn(),
      connection: {
        findFirst: vi.fn().mockResolvedValueOnce(current).mockResolvedValueOnce(null),
        findMany: vi.fn(async ({ where }: { where: { providerRef?: string } }) =>
          where.providerRef
            ? []
            : [{ provider: current.provider, providerRef: "failed-request", status: "error" }],
        ),
        updateManyAndReturn: update,
      },
    };
    const deps = {
      prisma: {
        connection: { findFirst: vi.fn(async () => current) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
          callback(tx),
        ),
      },
      connectors: {
        managed: vi.fn(() => ({
          connectionReady: vi.fn(async () => true),
          resolveConnectedAccountId,
        })),
      },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    expect((await client.connections.complete({ connectionId: current.id })).status).toBe(
      "connected",
    );
    expect(resolveConnectedAccountId).toHaveBeenLastCalledWith(
      actor.userId,
      current.provider,
      current.providerRef,
      ["failed-request"],
      actor.spaceId,
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: current.id, status: "pending" },
      data: { status: "connected", providerRef: "ca_new_explicit" },
    });
  });

  it.each([
    ["complete", false],
    ["complete", true],
    ["revoke", false],
    ["revoke", true],
  ] as const)(
    "prepares slow configured credentials for %s (changed: %s)",
    async (operation, changed) => {
      const secrets = new EncryptedSecretStore("test-encryption-key");
      const stored = await secrets.put(
        JSON.stringify({ provider: "composio", apiKey: "fake-key" }),
        {
          operationId: "test",
          traceId: "test",
          spaceId: "workspace-1",
          userId: "user-1",
          signal: new AbortController().signal,
        },
        { recordId: "integration-provider:composio" },
      );
      let ref = stored.ref;
      let inTransaction = false;
      let elapsed = 0;
      const originalLoad = EncryptedSecretStore.prototype.load.bind(secrets);
      const load = vi.spyOn(secrets, "load").mockImplementation(async (...args) => {
        expect(inTransaction).toBe(false);
        elapsed += 15_000;
        return originalLoad(...args);
      });
      const row = {
        id: "conn-1",
        connectorId: "composio",
        provider: "gmail",
        providerRef: "gmail",
        displayName: "Gmail",
        status: "pending",
        createdAt: new Date(0),
      };
      const client = {
        integrationProviderConfig: {
          findUnique: vi.fn(async () => ({ id: "composio", ciphertext: ref })),
        },
        connection: {
          findFirst: vi.fn(async () => row),
          findMany: vi.fn(async () => []),
          count: vi.fn(async () => 0),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        $executeRaw: vi.fn(),
        $queryRaw: vi.fn(async (query: TemplateStringsArray) =>
          query.join(" ").includes("RETURNING xmin") ? [{ version: "1" }] : [],
        ),
      };
      let transactionId = 0;
      const raw = {
        ...client,
        $transaction: vi.fn(async (fn: (tx: typeof client) => Promise<unknown>) => {
          const started = elapsed;
          if (changed) ref = "replacement-ref";
          inTransaction = true;
          try {
            const scope = { txId: `configured-provider-fixture-${++transactionId}` };
            const result = await fn(
              new Proxy(client, {
                get(target, property, receiver) {
                  return property === Symbol.for("prisma.client.transaction.scope_context")
                    ? scope
                    : Reflect.get(target, property, receiver);
                },
              }),
            );
            expect(elapsed - started).toBeLessThan(5_000);
            return result;
          } finally {
            inTransaction = false;
          }
        }),
      };
      Object.assign(raw, { $extends: () => raw });
      const prisma = withTransactionContext(raw as unknown as PrismaClient);
      const complete = vi.fn(async () => ({ connectionRef: "gmail" }));
      const revoke = vi.fn(async () => undefined);
      const adapter = {
        complete,
        revoke,
        connectionReady: vi.fn(async () => false),
      } as unknown as ManagedConnectorProvider;
      const settings = new IntegrationProviderSettings(
        prisma as unknown as PrismaClient,
        secrets,
        "fake-identity",
        {},
        () => adapter,
      );
      const connector = settings
        .providers()
        .find((provider) => provider.describe().id === "composio");
      const handler = new RPCHandler(
        createRouter({
          prisma,
          connectors: { managed: () => connector },
          env: {
            defaultProvider: "fake",
            defaultModel: "fake-model",
            webOrigin: "http://127.0.0.1:5173",
            screenProxySecret: "fake-test-secret",
            sandboxProvider: "fake",
          },
        } as unknown as RouterDeps),
      );
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/connections/${operation}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            json: {
              connectionId: row.id,
              ...(operation === "complete" ? { code: "fake-code" } : {}),
            },
          }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              spaceId: "workspace-1",
              userId: "user-1",
              email: "user@rakazo.test",
              isDeploymentOwner: true,
            },
          },
        },
      );
      expect(response.status).toBe(changed ? 409 : 200);
      expect(elapsed).toBe(15_000);
      expect(load).toHaveBeenCalledTimes(1);
      expect(operation === "complete" ? complete : revoke).toHaveBeenCalledTimes(changed ? 0 : 1);
    },
  );

  it("forwards an optional code to the managed connector", async () => {
    const complete = vi.fn().mockResolvedValue({ connectionRef: "gmail" });
    const connectionReady = vi.fn().mockResolvedValue(true);
    const update = vi.fn().mockResolvedValue({
      id: "conn-1",
      connectorId: "composio",
      provider: "gmail",
      displayName: "Gmail",
      status: "connected",
      createdAt: new Date("2026-08-26T00:00:00.000Z"),
    });
    const prisma = {
      connection: {
        findFirst: vi.fn().mockResolvedValue({
          id: "conn-1",
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          providerRef: "gmail-state",
          status: "pending",
          createdAt: new Date("2026-08-26T00:00:00.000Z"),
        }),
        findMany: vi.fn().mockResolvedValue([]),
        update,
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const row = {
          id: "conn-1",
          connectorId: "composio",
          provider: "gmail",
          displayName: "Gmail",
          providerRef: "gmail-state",
          status: "pending",
          createdAt: new Date("2026-08-26T00:00:00.000Z"),
        };
        const tx = {
          $executeRaw: vi.fn().mockResolvedValue(undefined),
          connection: {
            findFirst: vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce(null),
            findMany: vi.fn().mockResolvedValue([]),
            updateManyAndReturn: vi
              .fn()
              .mockImplementation(async ({ data }: { data: Record<string, unknown> }) => [
                { ...row, ...data },
              ]),
          },
        };
        return fn(tx);
      }),
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      connectors: {
        managed: vi.fn(() => ({ complete, connectionReady })),
      },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));

    const { matched, response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/connections/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: {
            connectionId: "conn-1",
            code: "123456",
          },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(matched).toBe(true);
    expect(response.status).toBe(200);
    expect(complete).toHaveBeenCalledWith(
      { state: "gmail-state", code: "123456" },
      expect.objectContaining({ spaceId: "workspace-1", userId: "user-1" }),
    );
    expect(connectionReady).toHaveBeenCalled();
  });
});

describe("updater owner gate", () => {
  function updaterDeps() {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@rakazo.test",
          name: "Test User",
          avatarStyle: "robot",
        }),
      },
      spaceMember: { findUnique: vi.fn(async () => null) },
      spaceModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        gitSha: "deadbeef",
        updaterUrl: undefined,
        updaterToken: undefined,
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    return { deps, handler: new RPCHandler(createRouter(deps)) };
  }

  it("forbids non-owners from updater status", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-2",
      email: "member@rakazo.test",
      isDeploymentOwner: false,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(403);
  });

  it("lets the deployment owner read status without applying git", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "owner@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.json.supported).toBe(false);
    expect(["source", "compose"]).toContain(body.json.installKind);
    expect(Array.isArray(body.json.manualCommands)).toBe(true);
  });

  it("refuses apply when the sidecar is not configured", async () => {
    const { handler } = updaterDeps();
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "owner@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;

    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/updater/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: {} }),
      }),
      { prefix: "/rpc", context: { actor } },
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.json();
    const message = JSON.stringify(body);
    expect(message).toMatch(/sidecar/i);
    expect(message).not.toMatch(/git (fetch|merge|pull)/i);
  });
});

const goneE2BComputerClaim = {
  id: "computer-1",
  providerRef: "sandbox-ref-1",
  spaceId: "workspace-1",
  userId: "user-1",
  homeKey: "home-1",
  kind: "e2b",
  state: "running",
  screenGeneration: 3,
  maintenanceId: null,
  stopRequestedAt: null,
};

describe("computer screen url", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const computerRow = {
    id: "computer-1",
    spaceId: "workspace-1",
    userId: "user-1",
    maintenanceId: null,
    screenGeneration: 3,
    kind: "e2b",
    scope: "team",
    state: "running",
    providerRef: "sandbox-ref-1",
    homeKey: "home-1",
    controlHolder: "none",
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    controlRunId: null,
  };

  const callScreenUrl = async (connectScreen: () => Promise<unknown>, updateMany = vi.fn()) => {
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          screenGeneration: 2,
          thread: { id: "thread-1" },
          computer: computerRow,
        }),
      },
      computer: { updateMany },
      computerExecutionLease: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      sandbox: { connectScreen },
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "e2b",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/computer/screenUrl", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { response, updateMany };
  };

  it("issues lifecycle-bound capabilities for managed-provider screens too", async () => {
    const { response } = await callScreenUrl(async () => ({
      url: "https://screen.example/vnc.html?token=fake-token",
    }));
    expect(response.status).toBe(200);
    const { json } = await response.json();
    const url = new URL(json.url);
    expect(url.origin).toBe("http://127.0.0.1:5173");
    expect(openScreenCapability(url.pathname, "fake-test-secret")).toMatchObject({
      scope: {
        botId: "bot-1",
        computerId: "computer-1",
        botGeneration: 2,
        computerGeneration: 3,
        controlLeaseId: null,
      },
      target: { hostname: "screen.example", interactive: false },
    });
  });

  it("returns desktop provider screen URLs without sealing them", async () => {
    const { response } = await callScreenUrl(async () => ({
      url: "desktop://screen/computer-1",
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: { url: "desktop://screen/computer-1?view_only=true" },
    });
  });

  it("clears the row instead of 500ing when the provider says the sandbox is gone", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(
        Object.assign(new Error("Sandbox is probably not running anymore"), {
          name: "SandboxNotFoundError",
        }),
      ),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { url: null } });
    expect(updateMany).toHaveBeenCalledWith({
      where: goneE2BComputerClaim,
      data: {
        state: "stopped",
        providerRef: null,
        runningSince: null,
        runningObservedAt: null,
        suspensionReason: null,
      },
    });
  });

  it("keeps a transport blip an error and leaves the row alone", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })),
    );
    expect(response.status).toBe(500);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("returns a recoverable conflict when the screen is temporarily busy", async () => {
    const { response, updateMany } = await callScreenUrl(() =>
      Promise.reject(new ComputerScreenUnavailableError()),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "CONFLICT",
        message: COMPUTER_SCREEN_UNAVAILABLE,
      }),
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("computer terminal and file transfer", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const controlled = {
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlLeaseExpiresAt: new Date(Date.now() + 60_000),
    controlBotId: "bot-1",
  };

  function setup(computer: Record<string, unknown> = {}) {
    const sandbox = {
      execute: vi.fn(async function* () {
        yield { type: "exit" as const, code: 0 };
      }),
      listFiles: vi.fn().mockResolvedValue([]),
      desktopWindows: vi.fn().mockResolvedValue({ t3: true, windows: [] }),
      connectTerminal: vi.fn().mockResolvedValue({
        url: "https://screen.example/vnc.html?path=websockify%3Ftoken%3Dterminal-1",
      }),
      connectScreen: vi.fn().mockResolvedValue({
        url: "https://screen.example/vnc.html?path=websockify%3Ftoken%3Dscreen-1",
      }),
      readFile: vi.fn().mockResolvedValue(new TextEncoder().encode("hello")),
      writeFile: vi.fn().mockResolvedValue(undefined),
      sendInput: vi.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          screenGeneration: 2,
          thread: { id: "thread-1" },
          computer: {
            id: "computer-1",
            spaceId: "workspace-1",
            userId: "user-1",
            maintenanceId: null,
            screenGeneration: 3,
            kind: "docker",
            scope: "team",
            state: "running",
            providerRef: "sandbox-ref-1",
            homeKey: "home-1",
            controlHolder: "none",
            controlLeaseId: null,
            controlLeaseExpiresAt: null,
            controlBotId: null,
            controlRunId: null,
            ...computer,
          },
        }),
      },
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computerExecutionLease: { findUnique: vi.fn().mockResolvedValue(null) },
      taughtSkill: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      sandbox,
      jobs: { enqueue: vi.fn().mockResolvedValue(undefined) },
      env: {
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "docker",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const call = async (procedure: string, json: Record<string, unknown>) => {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/computer/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { botId: "bot-1", ...json } }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      return { status: response.status, body: await response.json() };
    };
    return { sandbox, prisma, call };
  }

  it("rejects a known-blocked reset before claiming a Team execution lease", async () => {
    const { prisma, call } = setup({
      providerAuthority: "original-provider-authority",
      state: "quarantined",
    });
    prisma.computer.findUniqueOrThrow = vi.fn();
    await expect(call("reset", {})).resolves.toMatchObject({
      status: 409,
      body: {
        json: {
          code: "CONFLICT",
          message: expect.stringContaining("restore the original computer provider settings"),
        },
      },
    });
    expect(prisma.computer.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(prisma.computer.updateMany).not.toHaveBeenCalled();
  });

  it("prepares an unused bot's folders before listing a running Team Computer", async () => {
    const { sandbox, call } = setup();
    let prepared = false;
    sandbox.execute.mockImplementation(async function* () {
      prepared = true;
      yield { type: "exit" as const, code: 0 };
    });
    sandbox.listFiles.mockImplementation(async () => {
      if (!prepared) throw new Error("workspace folder does not exist");
      return [];
    });

    await expect(call("files", { path: "" })).resolves.toEqual({
      status: 200,
      body: { json: [] },
    });
    expect(sandbox.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sandbox-ref-1" }),
      { argv: ["mkdir", "-p", "shared", "bots/bot-1"] },
      expect.anything(),
    );
    expect(sandbox.listFiles).toHaveBeenCalledWith(
      expect.anything(),
      "bots/bot-1",
      expect.anything(),
    );
  });

  it("prepares the bot's folders when boot reuses an already running Team Computer", async () => {
    const { sandbox, call } = setup();
    await expect(call("boot", {})).resolves.toMatchObject({ status: 200 });
    expect(sandbox.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sandbox-ref-1" }),
      { argv: ["mkdir", "-p", "shared", "bots/bot-1"] },
      expect.anything(),
    );
  });

  it("clears a reclaimed sandbox before boot attempts provisioning again", async () => {
    const { sandbox, prisma, call } = setup({ kind: "e2b" });
    sandbox.execute.mockImplementation(async function* () {
      yield await Promise.reject(
        Object.assign(new Error("Sandbox is probably not running anymore"), {
          name: "SandboxNotFoundError",
        }),
      );
    });
    const findUniqueOrThrow = vi.fn().mockRejectedValue(new ComputerBusyError());
    prisma.computer.findUniqueOrThrow = findUniqueOrThrow;

    await expect(call("boot", {})).resolves.toMatchObject({ status: 409 });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith({
      where: goneE2BComputerClaim,
      data: {
        state: "stopped",
        providerRef: null,
        runningSince: null,
        runningObservedAt: null,
        suspensionReason: null,
      },
    });
    expect(findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: "computer-1" } });
  });

  it("does not discard a live sandbox when folder preparation fails", async () => {
    const { sandbox, prisma, call } = setup();
    sandbox.execute.mockImplementation(async function* () {
      yield { type: "exit" as const, code: 1 };
    });
    await expect(call("boot", {})).resolves.toMatchObject({ status: 500 });
    expect(prisma.computer.updateMany).not.toHaveBeenCalled();
  });

  it("does not reveal a desktop outside the caller's scope", async () => {
    const { call, prisma, sandbox } = setup(controlled);
    vi.mocked(prisma.bot.findFirst).mockResolvedValueOnce(null);
    expect((await call("windows", { action: { kind: "list" } })).status).toBe(404);
    expect(sandbox.desktopWindows).not.toHaveBeenCalled();
  });

  it("scopes desktop windows to a live control lease and a matching owner", async () => {
    for (const computer of [
      {},
      { ...controlled, controlBotId: "bot-2" },
      { ...controlled, userId: "user-2" },
      { ...controlled, spaceId: "other" },
      { ...controlled, controlLeaseExpiresAt: new Date(0) },
      { ...controlled, restorePending: true },
      { ...controlled, maintenanceId: "busy" },
    ]) {
      const { sandbox, call } = setup(computer);
      await expect(call("windows", { action: { kind: "list" } })).resolves.toMatchObject({
        status: 403,
      });
      await expect(
        call("windows", { action: { kind: "resize", width: 800, height: 700 } }),
      ).resolves.toMatchObject({
        status: 403,
      });
      expect(sandbox.desktopWindows).not.toHaveBeenCalled();
    }
  });

  it("only launches T3 on this bot's dedicated computer", async () => {
    const team = setup(controlled);
    await expect(team.call("windows", { action: { kind: "t3" } })).resolves.toMatchObject({
      status: 403,
    });
    expect(team.sandbox.desktopWindows).not.toHaveBeenCalled();
    await expect(team.call("windows", { action: { kind: "list" } })).resolves.toMatchObject({
      status: 200,
      body: { json: { t3: false } },
    });
    const { sandbox, call } = setup({ ...controlled, scope: "dedicated", homeKey: "bot-1" });
    await expect(call("windows", { action: { kind: "t3" } })).resolves.toMatchObject({
      status: 200,
      body: { json: { t3: true } },
    });
    expect(sandbox.desktopWindows).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sandbox-ref-1" }),
      { controlToken: "lease-1", action: { kind: "t3" } },
      expect.objectContaining({ botId: "bot-1" }),
    );
  });

  it("uses the current lease for viewport changes and preserves teaching coordinates", async () => {
    const { call, sandbox, prisma } = setup(controlled);
    const action = { kind: "resize", width: 771, height: 669 };
    await expect(call("windows", { action })).resolves.toMatchObject({ status: 200 });
    expect(sandbox.desktopWindows.mock.calls[0]?.[1]).toEqual({ action, controlToken: "lease-1" });
    vi.mocked(prisma.taughtSkill.findFirst).mockResolvedValueOnce({ id: "demo" } as never);
    await expect(call("windows", { action })).resolves.toMatchObject({ status: 200 });
    expect(sandbox.desktopWindows.mock.calls[1]?.[1]).toEqual({
      action: { kind: "resize", width: 1280, height: 800 },
      controlToken: "lease-1",
    });
  });

  it("opens a terminal only for the user holding this bot's control lease", async () => {
    const released = setup();
    await expect(released.call("terminalUrl", {})).resolves.toMatchObject({ status: 403 });
    expect(released.sandbox.connectTerminal).not.toHaveBeenCalled();

    const { sandbox, call } = setup(controlled);
    const { status, body } = await call("terminalUrl", {});
    expect(status).toBe(200);
    expect(sandbox.connectTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sandbox-ref-1" }),
      { controlToken: "lease-1", cwd: "bots/bot-1" },
      expect.anything(),
    );
    const url = new URL(body.json.url);
    expect(url.origin).toBe("http://127.0.0.1:5173");
    expect(openScreenCapability(url.pathname, "fake-test-secret")).toMatchObject({
      scope: { botId: "bot-1", controlLeaseId: "lease-1" },
      target: { hostname: "screen.example", interactive: true },
    });
  });

  it("clears the row when the provider reclaimed the sandbox before the terminal opened", async () => {
    const gone = setup({ ...controlled, kind: "e2b" });
    gone.sandbox.connectTerminal.mockRejectedValueOnce(
      Object.assign(new Error("Sandbox is probably not running anymore"), {
        name: "SandboxNotFoundError",
      }),
    );
    await expect(gone.call("terminalUrl", {})).resolves.toEqual({
      status: 200,
      body: { json: { url: null } },
    });
    expect(gone.prisma.computer.updateMany).toHaveBeenCalledWith({
      where: goneE2BComputerClaim,
      data: {
        state: "stopped",
        providerRef: null,
        runningSince: null,
        runningObservedAt: null,
        suspensionReason: null,
      },
    });

    const blip = setup(controlled);
    blip.sandbox.connectTerminal.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(blip.call("terminalUrl", {})).resolves.toMatchObject({ status: 500 });
    expect(blip.prisma.computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          state: "stopped",
          providerRef: null,
          runningSince: null,
          runningObservedAt: null,
          suspensionReason: null,
        },
      }),
    );
  });

  it("offers no terminal on host computers", async () => {
    const { sandbox, call } = setup({ ...controlled, kind: "desktop" });
    await expect(call("terminalUrl", {})).resolves.toEqual({
      status: 200,
      body: { json: { url: null } },
    });
    expect(sandbox.connectTerminal).not.toHaveBeenCalled();
  });

  it("allows watching but blocks writes and control while the running computer needs restore", async () => {
    const { sandbox, prisma, call } = setup({ ...controlled, restorePending: true });
    const contentBase64 = Buffer.from("notes").toString("base64");
    await expect(call("takeover", {})).resolves.toMatchObject({ status: 400 });
    await expect(call("uploadFile", { path: "notes.txt", contentBase64 })).resolves.toMatchObject({
      status: 409,
    });
    await expect(call("terminalUrl", {})).resolves.toEqual({
      status: 200,
      body: { json: { url: null } },
    });
    await expect(call("input", { kind: "key", payload: { key: "Enter" } })).resolves.toMatchObject({
      status: 403,
    });
    expect(sandbox.writeFile).not.toHaveBeenCalled();
    expect(sandbox.connectTerminal).not.toHaveBeenCalled();
    expect(prisma.computer.updateMany).not.toHaveBeenCalled();
    await expect(call("screenUrl", {})).resolves.toMatchObject({ status: 200 });
    expect(sandbox.connectScreen).toHaveBeenCalledWith(
      expect.anything(),
      { view: "stream", interactive: false, controlToken: undefined },
      expect.anything(),
    );
  });

  it("does not grant or reuse a takeover if a restore became pending after reading the computer", async () => {
    const { prisma, call } = setup({ restorePending: false });
    vi.mocked(prisma.computer.updateMany).mockResolvedValueOnce({ count: 0 });
    prisma.computer.findUnique = vi.fn().mockResolvedValue({
      ...controlled,
      restorePending: true,
    });
    await expect(call("takeover", {})).resolves.toMatchObject({ status: 409 });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ restorePending: false }) }),
    );
  });

  it("does not refresh a suspension claim while delivering input", async () => {
    const { sandbox, prisma, call } = setup({ ...controlled, state: "suspending" });
    await expect(call("input", { kind: "key", payload: { key: "Enter" } })).resolves.toMatchObject({
      status: 403,
    });
    expect(prisma.computer.updateMany).not.toHaveBeenCalled();
    expect(sandbox.sendInput).not.toHaveBeenCalled();
  });

  it("uploads into the bot workspace only under control", async () => {
    const contentBase64 = Buffer.from("notes").toString("base64");
    const released = setup();
    await expect(
      released.call("uploadFile", { path: "notes.txt", contentBase64 }),
    ).resolves.toMatchObject({ status: 403 });
    expect(released.sandbox.writeFile).not.toHaveBeenCalled();

    const { sandbox, call } = setup(controlled);
    await expect(call("uploadFile", { path: "notes.txt", contentBase64 })).resolves.toMatchObject({
      status: 200,
    });
    expect(sandbox.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sandbox-ref-1" }),
      { path: "bots/bot-1/notes.txt", content: Buffer.from("notes") },
      expect.anything(),
    );
  });

  it("rejects team uploads into another bot workspace", async () => {
    const contentBase64 = Buffer.from("x").toString("base64");
    const { sandbox, call } = setup(controlled);
    await expect(
      call("uploadFile", { path: "bots/bot-2/secret.txt", contentBase64 }),
    ).resolves.toMatchObject({ status: 400 });
    expect(sandbox.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      "uploadFile",
      { path: "notes.txt", contentBase64: Buffer.from("notes").toString("base64") },
      409,
    ],
    ["input", { kind: "key", payload: { key: "Enter" } }, 409],
    ["terminalUrl", {}, 200],
  ] as const)("rechecks restore and control before %s", async (procedure, input, status) => {
    const { sandbox, prisma, call } = setup({ ...controlled, restorePending: false });
    vi.mocked(prisma.computer.updateMany).mockResolvedValueOnce({ count: 0 });
    const response = await call(procedure, input);
    expect(response.status).toBe(status);
    if (procedure === "terminalUrl") expect(response.body).toEqual({ json: { url: null } });
    expect(prisma.computer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          restorePending: false,
          providerRef: "sandbox-ref-1",
          screenGeneration: 3,
          controlLeaseId: "lease-1",
        }),
      }),
    );
    expect(sandbox.writeFile).not.toHaveBeenCalled();
    expect(sandbox.sendInput).not.toHaveBeenCalled();
    expect(sandbox.connectTerminal).not.toHaveBeenCalled();
  });

  it("downloads bytes from a running computer", async () => {
    const { sandbox, call } = setup();
    await expect(call("downloadFile", { path: "notes.txt" })).resolves.toEqual({
      status: 200,
      body: { json: { path: "notes.txt", contentBase64: Buffer.from("hello").toString("base64") } },
    });
    expect(sandbox.readFile).toHaveBeenCalledWith(
      expect.anything(),
      "bots/bot-1/notes.txt",
      expect.anything(),
      { maxBytes: 10 * 1024 * 1024 },
    );
    const stopped = setup({ state: "stopped" });
    await expect(stopped.call("downloadFile", { path: "notes.txt" })).resolves.toMatchObject({
      status: 409,
    });
  });
});

describe("integration setup authorization", () => {
  it.each([
    { owner: false, configured: false, needsSetup: false },
    { owner: true, configured: false, needsSetup: true },
    { owner: true, configured: true, needsSetup: false },
  ])(
    "offers server setup only to an owner without configured providers: %j",
    async ({ owner, configured, needsSetup }) => {
      const lookup = vi.fn(async () => configured);
      const deps = {
        prisma: {},
        env: { webOrigin: "https://example.test" },
        integrationSettings: { configured: lookup },
      } as unknown as RouterDeps;
      const handler = new RPCHandler(createRouter(deps));
      const { response } = await handler.handle(
        new Request("https://example.test/rpc/integrationSetup/get", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: null }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              userId: "user",
              spaceId: "space",
              email: "user@rakazo.test",
              isDeploymentOwner: owner,
            },
          },
        },
      );
      const result = (await response.json()).json;
      expect(result).toMatchObject({ canConfigure: owner, needsSetup });
      if (!owner) {
        expect(result.providers).toEqual([]);
        expect(lookup).not.toHaveBeenCalled();
      }
    },
  );

  it("rejects provider credentials from a non-owner before verification or persistence", async () => {
    const save = vi.fn();
    const deps = {
      prisma: {},
      env: { webOrigin: "https://example.test" },
      integrationSettings: { save },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const { response } = await handler.handle(
      new Request("https://example.test/rpc/integrationSetup/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { provider: "composio", apiKey: "fake-key" } }),
      }),
      {
        prefix: "/rpc",
        context: {
          actor: {
            userId: "member",
            spaceId: "space",
            email: "member@rakazo.test",
            isDeploymentOwner: false,
          },
        },
      },
    );
    expect(response.status).toBe(403);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("interrupted computer reservation release", () => {
  function fixture(state = "booting") {
    const order: string[] = [];
    const computerUpdate = {
      findFirst: vi.fn(async () => ({
        id: "update-1",
        computerId: "computer-1",
        computer: { state, stopRequestedAt: null },
      })),
      updateMany: vi.fn(async () => {
        order.push("operation");
        return { count: 1 };
      }),
    };
    const computer = {
      updateMany: vi.fn(async () => {
        order.push("computer");
        return { count: 1 };
      }),
    };
    const prisma = { computer, computerUpdate, $transaction: vi.fn(async (fn) => fn(prisma)) };
    const handler = new RPCHandler(
      createRouter({ prisma, env: { sandboxProvider: "fake" } } as unknown as RouterDeps),
    );
    const call = async (owner: boolean, workersStopped?: boolean) =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/computer/releaseInterrupted", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { id: "update-1", workersStopped } }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              spaceId: "space-1",
              userId: "user-1",
              email: "user@rakazo.test",
              isDeploymentOwner: owner,
            },
          },
        },
      );
    return { prisma, computer, computerUpdate, order, call };
  }
  it.each([
    { owner: false, stopped: true, status: 403 },
    { owner: true, stopped: false, status: 400 },
    { owner: true, stopped: undefined, status: 400 },
  ])(
    "requires owner authorization and an explicit stopped-workers assertion: %j",
    async ({ owner, stopped, status }) => {
      const { call, prisma } = fixture();
      const { response } = await call(owner, stopped);
      expect(response.status).toBe(status);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );
  it("atomically releases only an interrupted reservation in the owner's workspace", async () => {
    const { call, computer, computerUpdate, order } = fixture();
    const { response } = await call(true, true);
    expect(response.status).toBe(200);
    expect(computerUpdate.findFirst).toHaveBeenCalledWith({
      where: {
        id: "update-1",
        status: "interrupted",
        computer: { spaceId: "space-1", bots: { some: { userId: "user-1", archivedAt: null } } },
      },
      include: { computer: { select: { state: true, stopRequestedAt: true } } },
    });
    expect(computerUpdate.updateMany).toHaveBeenCalledWith({
      where: { id: "update-1", status: "interrupted" },
      data: { status: "failed" },
    });
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        state: "booting",
        stopRequestedAt: null,
      },
      data: { maintenanceId: null, state: "error" },
    });
    expect(order).toEqual(["operation", "computer"]);
  });
  it("keeps an interrupted restore quarantined after attended release", async () => {
    const { call, computer } = fixture("restoring");
    const { response } = await call(true, true);
    expect(response.status).toBe(200);
    expect(computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        maintenanceId: "update-1",
        state: "restoring",
        stopRequestedAt: null,
      },
      data: expect.objectContaining({
        maintenanceId: null,
        state: "quarantined",
        restorePending: true,
        stopRequestedAt: null,
      }),
    });
  });
});

describe("model credential persistence", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function started(provider: string) {
    return {
      loginId: "login-1",
      provider,
      mode: "auth-url",
      verificationUri: "https://auth.example.test/authorize",
      expiresInSeconds: 900,
    };
  }

  function persistDeps(options?: { envDefaultModel?: string }) {
    const upsert = vi.fn().mockResolvedValue({ id: "preference" });
    const begin = vi.fn();
    const finish = vi.fn();
    const assertSaving = vi.fn();
    const recordConnected = vi.fn();
    const inference = vi.fn().mockResolvedValue("accepted");
    const claim = {
      id: "fixture-signin",
      userId: actor.userId,
      spaceId: actor.spaceId,
      leaseOwner: "fixture-process",
      credentialId: null,
      credentialRevision: null,
    };
    // Connect loads any previous credential on the root client before the write transaction.
    const userModelCredential = {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async ({ data }: { data: { provider: string } }) => ({
        id: "cred-1",
        userId: actor.userId,
        provider: data.provider,
        label: data.provider,
        secretId: "secret-1",
        supportsImages: false,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })),
      update: vi.fn(),
    };
    const spaceModelPreference = {
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      userModelCredential,
      secret: { create: vi.fn().mockResolvedValue({}) },
      spaceModelPreference,
    };
    const deps = {
      prisma: {
        userModelCredential,
        spaceModelPreference,
        $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
      },
      secrets: {
        put: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
      oauthLogins: {
        begin,
        finish,
        sessions: { assertSaving, recordConnected },
      },
      modelInferenceProbe: inference,
      env: {
        defaultProvider: "openrouter",
        defaultModel: options?.envDefaultModel ?? "openai/gpt-5.6-luna",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "pi",
      },
    } as unknown as RouterDeps;
    return {
      upsert,
      begin,
      finish,
      assertSaving,
      recordConnected,
      claim,
      inference,
      deps,
      tx,
      handler: new RPCHandler(createRouter(deps)),
    };
  }

  async function call(
    handler: RPCHandler<never>,
    path: string,
    body: unknown,
    stillAuthorized?: () => Promise<boolean>,
  ): Promise<Response> {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor, stillAuthorized } },
    );
    return response;
  }

  const verifiedConnect = {
    provider: "openai",
    modelId: listPiCatalog().find((entry) => entry.provider === "openai" && entry.inferenceProbe)!
      .id,
    apiKey: "fixture-connect-key",
    verifyInference: true,
  };

  const draftModel = { ...verifiedConnect, modelId: "gpt-fixture-new-directory-model" };
  const grokDraftModel = {
    ...draftModel,
    provider: "xai",
    modelId: "grok-fixture-new-directory-model",
  };
  const deepSeekDraftModel = {
    ...draftModel,
    provider: "deepseek",
    modelId: "deepseek-fixture-new-directory-model",
  };
  const draftCatalog = listPiCatalog()
    .filter(({ provider }) => provider === draftModel.provider)
    .map(({ id }) => id);

  function draftCatalogFixture(modelLiveCatalogEnabled = true, model = draftModel) {
    const fixture = persistDeps();
    const bundled = listPiCatalog()
      .filter(({ provider }) => provider === model.provider)
      .map(({ id }) => id);
    const catalogProbe = vi.fn().mockResolvedValue([...bundled, model.modelId]);
    const selections = new ProviderCatalogSelections("fixture-directory-signer");
    const handler = new RPCHandler(
      createRouter({
        ...fixture.deps,
        env: { ...fixture.deps.env, modelLiveCatalogEnabled },
        providerCatalogSelections: selections,
        catalogProbe,
      }),
    );
    return { ...fixture, handler, catalogProbe, selections, bundled };
  }

  const draftModels = [
    draftModel,
    grokDraftModel,
    deepSeekDraftModel,
    { ...draftModel, provider: "groq", modelId: "fixture-vendor/chat-new-directory-model" },
    { ...draftModel, provider: "anthropic", modelId: "claude-fixture-new-directory-model" },
    { ...draftModel, provider: "google", modelId: "gemini-fixture-new-directory-model" },
    {
      ...draftModel,
      provider: "openrouter",
      modelId: "fixture-vendor/chat-new-directory-model:free",
    },
  ];

  it.each(draftModels)("checks a first $provider model draft", async (model) => {
    const { handler, catalogProbe, inference, tx, selections, bundled } = draftCatalogFixture(
      true,
      model,
    );
    const probeRequest = { provider: model.provider, apiKey: model.apiKey };
    catalogProbe.mockResolvedValueOnce([
      ...bundled,
      model.modelId,
      "fixture-embedding",
      "grok-imagine-fixture",
      "grok-imagine.preview",
      "grok-voice_preview",
      "deepseek-fixture-live.preview",
      "fixture-vendor/prompt-guard-2-fixture",
      "groq/compound-mini",
      "canopylabs/orpheus-v1-english",
      `${model.modelId}-${model.apiKey}`,
    ]);
    const directory = await call(handler, "models/probeCatalog", probeRequest);
    const { json } = await directory.json();
    expect(json.draftModelIds).toEqual([model.modelId]);
    expect(JSON.stringify(json)).not.toContain(model.apiKey);
    expect(inference).not.toHaveBeenCalled();
    const { verifyInference, ...input } = model;
    const tested = await call(handler, "models/probeInference", input);
    expect((await tested.json()).json).toEqual({ status: "accepted" });
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    tx.userModelCredential.update.mockImplementation(async ({ data }) => ({
      id: "cred-1",
      provider: input.provider,
      userId: actor.userId,
      label: "Fixture",
      ...data,
    }));
    const saved = await call(handler, "models/connect", { ...input, verifyInference });
    expect(saved.status).toBe(200);
    expect((await saved.json()).json).toMatchObject({
      modelId: input.modelId,
      inferenceStatus: "accepted",
      savedProviderCatalogModelIds: [input.modelId],
    });
    expect(catalogProbe).toHaveBeenCalledTimes(3);
    expect(catalogProbe.mock.calls.map(([request]) => request)).toEqual(
      Array.from({ length: 3 }, () => probeRequest),
    );
    expect(inference).toHaveBeenCalledTimes(2);
    for (const [request] of inference.mock.calls)
      expect(request).toEqual({ ...input, providerCatalogModel: true });
    const { where, data } = tx.userModelCredential.update.mock.calls[0]![0];
    expect(where).toEqual({ id: "cred-1" });
    const owner = { id: where.id, userId: actor.userId, provider: input.provider, ...data };
    expect(selections.read(owner, { kind: "api_key", key: input.apiKey })).toEqual([input.modelId]);
    expect(selections.read(owner, { kind: "api_key", key: "fixture-different-key" })).toEqual([]);
  });

  it.each([
    { enabled: false, listed: [...draftCatalog, draftModel.modelId], status: "unavailable" },
    { enabled: true, listed: [draftModel.modelId], status: "unavailable" },
    { enabled: true, listed: draftCatalog, status: "model" },
  ])(
    "requires a trusted current draft directory before inference or writes: $status",
    async ({ enabled, listed, status }) => {
      const { handler, catalogProbe, inference, deps } = draftCatalogFixture(enabled);
      catalogProbe.mockResolvedValue(listed);
      const { verifyInference, ...input } = draftModel;
      const tested = await call(handler, "models/probeInference", input);
      expect((await tested.json()).json).toEqual({ status });
      const refused = await call(handler, "models/connect", { ...input, verifyInference });
      expect(refused.status).toBe(400);
      expect((await refused.json()).json).toMatchObject({ data: { inferenceStatus: status } });
      expect(catalogProbe).toHaveBeenCalledTimes(enabled ? 2 : 0);
      expect(inference).not.toHaveBeenCalled();
      expect(deps.secrets.put).not.toHaveBeenCalled();
    },
  );

  it("discards the directory result if a first connection is created while confirming the draft", async () => {
    const { handler, catalogProbe, inference, deps, tx } = draftCatalogFixture();
    catalogProbe.mockImplementationOnce(async () => {
      tx.userModelCredential.findFirst.mockResolvedValue({ id: "newer-connection" });
      return [...draftCatalog, draftModel.modelId];
    });
    const response = await call(handler, "models/connect", draftModel);
    expect(response.status).toBe(409);
    expect(inference).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("guards the first connection in the write transaction even without inference consent", async () => {
    const { handler, catalogProbe, inference, tx } = draftCatalogFixture();
    catalogProbe.mockImplementationOnce(async () => {
      tx.userModelCredential.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: "newer-connection",
      });
      return [...draftCatalog, draftModel.modelId];
    });
    const response = await call(handler, "models/connect", {
      ...draftModel,
      verifyInference: undefined,
    });
    expect(response.status).toBe(409);
    expect(inference).not.toHaveBeenCalled();
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    expect(tx.userModelCredential.update).not.toHaveBeenCalled();
  });

  it.each(["auth", "model", "credit", "spending"])(
    "refuses to save a new key with a conclusive %s failure",
    async (failure) => {
      const { deps, handler, inference, tx } = persistDeps();
      inference.mockResolvedValueOnce(failure);
      const response = await call(handler, "models/connect", verifiedConnect);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.json).toMatchObject({ code: "BAD_REQUEST", data: { inferenceStatus: failure } });
      expect(JSON.stringify(body)).not.toContain(verifiedConnect.apiKey);
      expect(inference).toHaveBeenCalledOnce();
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    },
  );

  it.each(["accepted", "rate", "timeout", "unavailable"])(
    "commits the tested key and reports %s on the write receipt",
    async (status) => {
      const { deps, handler, inference, tx } = persistDeps();
      inference.mockResolvedValueOnce(status);
      const response = await call(handler, "models/connect", {
        ...verifiedConnect,
        apiKey: `  ${verifiedConnect.apiKey}  `,
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.json).toMatchObject({
        id: "cred-1",
        modelId: verifiedConnect.modelId,
        inferenceStatus: status,
      });
      expect(JSON.stringify(body)).not.toContain(verifiedConnect.apiKey);
      expect(inference).toHaveBeenCalledExactlyOnceWith(
        {
          provider: verifiedConnect.provider,
          modelId: verifiedConnect.modelId,
          apiKey: verifiedConnect.apiKey,
        },
        expect.objectContaining({}),
      );
      expect(inference.mock.invocationCallOrder[0]).toBeLessThan(
        tx.userModelCredential.create.mock.invocationCallOrder[0]!,
      );
      expect(deps.secrets.put).toHaveBeenCalledOnce();
    },
  );

  it("keeps legacy connects and unsupported providers free of inference requests", async () => {
    const { handler, inference } = persistDeps();
    for (const input of [
      { ...verifiedConnect, verifyInference: undefined },
      { ...verifiedConnect, provider: "google", modelId: undefined },
    ]) {
      const response = await call(handler, "models/connect", input);
      expect(response.status).toBe(200);
      expect((await response.json()).json).not.toHaveProperty("inferenceStatus");
    }
    expect(inference).not.toHaveBeenCalled();
  });

  it.each([
    {
      provider: "openrouter",
      modelId: "openai/gpt-oss-120b",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      rejection: { code: 402, message: "Insufficient credits" },
      distinctFailure: "credit",
      transient: { code: 402, metadata: { limit_source: "openrouter_in_flight_budget" } },
    },
    {
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-4.6",
      endpoint: "https://openrouter.ai/api/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"type":"message","id":"msg-fixture","role":"assistant","model":"anthropic/claude-sonnet-4.6"}}\n\n',
      rejection: { code: 403, metadata: { limit_source: "openrouter_key_limit" } },
      distinctFailure: "spending",
      transient: { code: 402, metadata: { limit_source: "openrouter_in_flight_budget" } },
    },
    {
      provider: "groq",
      modelId: "openai/gpt-oss-120b",
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      rejection: { code: "blocked_api_access", message: "Request failed" },
      distinctFailure: "spending",
      transient: { code: 498 },
    },
    {
      provider: "deepseek",
      modelId: "deepseek-flash",
      endpoint: "https://api.deepseek.com/chat/completions",
      rejection: { code: 402, message: "Insufficient Balance" },
      distinctFailure: "credit",
      transient: { code: 429 },
    },
    {
      provider: "together",
      modelId: "zai-org/GLM-5.3",
      endpoint: "https://api.together.ai/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"zai-org/GLM-5.3","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
      rejection: { code: 403, message: "Requested model is not available for this account" },
      distinctFailure: "model",
      transient: { code: 429 },
    },
    {
      provider: "cerebras",
      modelId: "qwen-3.8-27b",
      endpoint: "https://api.cerebras.ai/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"qwen-3.8-27b","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\n',
      rejectionFrame: { status_code: 402, error: { message: "Payment required" } },
      distinctFailure: "credit",
      transient: { code: 429 },
    },
    {
      provider: "moonshotai",
      modelId: "kimi-k3",
      endpoint: "https://api.moonshot.ai/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"kimi-k3","choices":[{"index":0,"delta":{"reasoning_content":"Consider"},"finish_reason":null}]}\n\n',
      rejection: { type: "exceeded_current_quota_error" },
      distinctFailure: "credit",
      transient: { code: 429, type: "rate_limit_reached_error" },
    },
    {
      provider: "moonshotai-cn",
      modelId: "kimi-k3",
      endpoint: "https://api.moonshot.cn/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"kimi-k3","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\n',
      rejection: { type: "exceeded_current_quota_error" },
      distinctFailure: "credit",
      transient: { code: 429, type: "engine_overloaded_error" },
    },
    {
      provider: "kimi-coding",
      modelId: "k3-256k",
      endpoint: "https://api.kimi.com/coding/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"k3-256k","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\n',
      rejection: {
        message: "You've reached the Extra Usage limit set for your account by your organization.",
      },
      rejectionHttpStatus: 429,
      distinctFailure: "spending",
      transient: { code: 429, message: "You've reached your concurrent request limit." },
    },
    {
      provider: "minimax",
      modelId: "MiniMax-M3",
      endpoint: "https://api.minimax.io/anthropic/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"MiniMax-M3"}}\n\n',
      rejection: { message: "usage limit reached and credit auto consumption is off (2067)" },
      rejectionHttpStatus: 429,
      distinctFailure: "credit",
      transient: { code: 429, message: "usage limit exceeded (2056)" },
    },
    {
      provider: "fireworks",
      modelId: "accounts/fireworks/models/ember-1",
      endpoint: "https://api.fireworks.ai/inference/v1/messages",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"accounts/fireworks/models/ember-1"}}\n\n',
      rejection: {
        code: "NOT_FOUND",
        message: "Model not found, inaccessible, and/or not deployed",
      },
      rejectionHttpStatus: 404,
      distinctFailure: "model",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "fireworks",
      modelId: "accounts/fireworks/models/glm-5p3",
      endpoint: "https://api.fireworks.ai/inference/v1/chat/completions",
      acceptedFrame:
        'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"accounts/fireworks/models/glm-5p3","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\n',
      rejection: { code: "PAYMENT_REQUIRED", message: "Payment required" },
      rejectionHttpStatus: 402,
      distinctFailure: "credit",
      transient: { code: 429, message: "Too many requests" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "anthropic/claude-haiku-4.5",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"anthropic/claude-haiku-4.5"}}\n\n',
      rejection: { type: "quota_for_entity_exceeded" },
      rejectionHttpStatus: 402,
      distinctFailure: "spending",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "anthropic/claude-sonnet-4.6",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"anthropic/claude-sonnet-4.6"}}\n\n',
      rejection: { type: "customer_verification_required" },
      rejectionHttpStatus: 403,
      distinctFailure: "credit",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "deepseek/deepseek-v4.1-flash",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"deepseek/deepseek-v4.1-flash"}}\n\n',
      rejection: {
        type: "forbidden",
        message: "Select a model approved for your team.",
        param: { ruleId: "fixture-rule" },
      },
      rejectionHttpStatus: 403,
      distinctFailure: "model",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "google/gemini-3.8-flash",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"google/gemini-3.8-flash"}}\n\n',
      rejection: { type: "model_not_found" },
      rejectionHttpStatus: 404,
      distinctFailure: "model",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "openai/gpt-4.1-mini",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"openai/gpt-4.1-mini"}}\n\n',
      rejection: { type: "customer_verification_required" },
      rejectionHttpStatus: 403,
      distinctFailure: "credit",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "openai/gpt-5.5",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"openai/gpt-5.5"}}\n\n',
      rejection: { type: "quota_for_entity_exceeded" },
      rejectionHttpStatus: 402,
      distinctFailure: "spending",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "openai/gpt-6.1-sol",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"openai/gpt-6.1-sol"}}\n\n',
      rejection: { type: "authentication_error" },
      rejectionHttpStatus: 401,
      distinctFailure: "auth",
      transient: { code: 429, type: "rate_limit_error" },
    },
    {
      provider: "vercel-ai-gateway",
      modelId: "openai/o3-mini",
      endpoint: "https://ai-gateway.vercel.sh/v1/messages",
      keyHeader: "x-api-key",
      acceptedFrame:
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg-fixture","type":"message","role":"assistant","model":"openai/o3-mini"}}\n\n',
      rejection: {
        type: "forbidden",
        message: "Select a model approved for your team.",
        param: { ruleId: "fixture-rule" },
      },
      rejectionHttpStatus: 403,
      distinctFailure: "model",
      transient: { code: 429, type: "rate_limit_error" },
    },
  ])(
    "tests and connects a $provider $modelId model using exactly the draft credential",
    async ({
      provider,
      modelId,
      endpoint,
      acceptedFrame,
      keyHeader,
      rejection,
      rejectionFrame,
      rejectionHttpStatus,
      distinctFailure,
      transient,
    }) => {
      const { deps, tx } = persistDeps();
      const model = listPiCatalog().find(
        (entry) => entry.provider === provider && entry.id === modelId,
      )!;
      expect(model.inferenceProbe).toBe(true);
      const input = {
        provider: model.provider,
        modelId: model.id,
        apiKey: `fixture-${provider}-draft`,
      };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response(
            acceptedFrame ??
              'data: {"id":"gen-fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          ),
        )
        .mockResolvedValueOnce(
          rejectionHttpStatus === undefined
            ? new Response(`data: ${JSON.stringify(rejectionFrame ?? { error: rejection })}\n\n`, {
                headers: { "content-type": "text/event-stream" },
              })
            : Response.json({ error: rejection }, { status: rejectionHttpStatus }),
        )
        .mockResolvedValueOnce(Response.json({ error: transient }, { status: transient.code }));
      const handler = new RPCHandler(
        createRouter({
          ...deps,
          modelInferenceProbe: (model, options) =>
            probeModelInference(model, { ...options, fetch }),
        }),
      );
      const tested = await call(handler, "models/probeInference", input);
      expect(tested.status).toBe(200);
      expect((await tested.json()).json).toEqual({ status: "accepted" });
      const rejected = await call(handler, "models/connect", { ...input, verifyInference: true });
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).json).toMatchObject({
        code: "BAD_REQUEST",
        data: { inferenceStatus: distinctFailure },
      });
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(tx.userModelCredential.create).not.toHaveBeenCalled();
      const saved = await call(handler, "models/connect", { ...input, verifyInference: true });
      expect(saved.status).toBe(200);
      expect((await saved.json()).json).toMatchObject({
        provider: input.provider,
        modelId: input.modelId,
        inferenceStatus: "rate",
      });
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [url, init] of fetch.mock.calls) {
        const request = new Request(url, init);
        expect(request.url).toBe(endpoint);
        if (keyHeader) {
          expect(request.headers.get(keyHeader)).toBe(input.apiKey);
          expect(request.headers.has("authorization")).toBe(false);
        } else {
          expect(request.headers.get("authorization")).toBe(`Bearer ${input.apiKey}`);
        }
        expect(await request.json()).toMatchObject({ model: model.id });
      }
      expect(deps.secrets.put).toHaveBeenCalledOnce();
      expect(tx.userModelCredential.create).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["together", "zai-org/GLM-5.3", "first connection"],
    ["together", "zai-org/GLM-5.3", "key replacement"],
    ["cerebras", "qwen-3.8-27b", "first connection"],
    ["cerebras", "qwen-3.8-27b", "key replacement"],
    ["moonshotai", "kimi-k3", "first connection"],
    ["moonshotai-cn", "kimi-k3", "key replacement"],
    ["kimi-coding", "k3-256k", "key replacement"],
    ["fireworks", "accounts/fireworks/models/glm-5p3", "key replacement"],
  ] as const)(
    "blocks %s %s %s when the stream names another model",
    async (provider, modelId, mode) => {
      const { deps, tx } = persistDeps();
      const apiKey = `fixture-${provider}-draft`;
      const existing = { id: "fixture-connection", connectionRevision: 7, secretId: "fixture-key" };
      const previousSecret = { id: existing.secretId, ciphertext: "fixture-ciphertext" };
      const load = vi
        .fn()
        .mockResolvedValue(
          serializeModelSecret({ kind: "api_key", key: `fixture-${provider}-old-key` }),
        );
      if (mode === "key replacement") tx.userModelCredential.findFirst.mockResolvedValue(existing);
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(
            'data: {"id":"gen-fixture","object":"chat.completion.chunk","model":"fixture/other-model","choices":[{"delta":{"role":"assistant"}}]}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      const handler = new RPCHandler(
        createRouter({
          ...deps,
          prisma: {
            ...deps.prisma,
            secret: { ...deps.prisma.secret, findFirst: vi.fn().mockResolvedValue(previousSecret) },
          },
          secrets: { ...deps.secrets, load },
          modelInferenceProbe: (model, options) =>
            probeModelInference(model, { ...options, fetch }),
        }),
      );
      const profile =
        mode === "key replacement"
          ? { credentialId: existing.id, expectedRevision: existing.connectionRevision }
          : {};
      const response = await call(handler, "models/connect", {
        ...profile,
        provider,
        modelId,
        apiKey,
        verifyInference: true,
      });
      expect(response.status).toBe(400);
      expect((await response.json()).json).toMatchObject({ data: { inferenceStatus: "model" } });
      expect(fetch).toHaveBeenCalledOnce();
      const request = new Request(...fetch.mock.calls[0]!);
      expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
      expect(await request.json()).toMatchObject({ model: modelId });
      expect(deps.secrets.put).not.toHaveBeenCalled();
      expect(tx.userModelCredential.update).not.toHaveBeenCalled();
      expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    },
  );

  it("blocks saving an OpenRouter connection on a readable spending refusal", async () => {
    const { deps, tx } = persistDeps();
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: 402, message: "Spending limit exceeded" } }, { status: 402 }),
    );
    const handler = new RPCHandler(
      createRouter({
        ...deps,
        modelInferenceProbe: (model, options) => probeModelInference(model, { ...options, fetch }),
      }),
    );
    const refused = await call(handler, "models/connect", {
      provider: "openrouter",
      modelId: "openai/gpt-oss-120b",
      apiKey: "fixture-gateway-draft",
      verifyInference: true,
    });
    expect(refused.status).toBe(400);
    expect((await refused.json()).json).toMatchObject({ data: { inferenceStatus: "spending" } });
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("allows saving an OpenRouter connection when the reason for a 402 is unavailable", async () => {
    const { deps, tx } = persistDeps();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    let startReading = () => {};
    const reading = new Promise<void>((resolve) => {
      startReading = resolve;
    });
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(new ReadableStream({ pull: startReading, cancel }, { highWaterMark: 0 }), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
    );
    const handler = new RPCHandler(
      createRouter({
        ...deps,
        modelInferenceProbe: (model, options) => probeModelInference(model, { ...options, fetch }),
      }),
    );
    const input = {
      provider: "openrouter",
      modelId: "openai/gpt-oss-120b",
      apiKey: "fixture-gateway-draft",
      verifyInference: true,
    };
    const pending = call(handler, "models/connect", input).finally(() => timeout.mockRestore());
    await reading;
    deadline.abort();
    const saved = await pending;
    expect(saved.status).toBe(200);
    expect((await saved.json()).json).toMatchObject({
      provider: input.provider,
      modelId: input.modelId,
      inferenceStatus: "timeout",
    });
    expect(tx.userModelCredential.create).toHaveBeenCalledOnce();
    expect(deps.secrets.put).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("checks the native Gemini route and draft key before a first connection", async () => {
    const { deps, tx } = persistDeps();
    const input = {
      provider: "google",
      modelId: "gemini-3.8-flash",
      apiKey: "fixture-google-draft",
    };
    expect(
      listPiCatalog().find(
        (entry) => entry.provider === input.provider && entry.id === input.modelId,
      )?.inferenceProbe,
    ).toBe(true);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]}}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 402, status: "RESOURCE_EXHAUSTED", message: input.apiKey } },
          { status: 402 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, { status: 429 }),
      );
    const handler = new RPCHandler(
      createRouter({
        ...deps,
        modelInferenceProbe: (model, options) => probeModelInference(model, { ...options, fetch }),
      }),
    );
    const tested = await call(handler, "models/probeInference", input);
    expect((await tested.json()).json).toEqual({ status: "accepted" });
    const refused = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(refused.status).toBe(400);
    const rejection = await refused.json();
    expect(rejection.json).toMatchObject({ data: { inferenceStatus: "credit" } });
    expect(JSON.stringify(rejection)).not.toContain(input.apiKey);
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    const saved = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(saved.status).toBe(200);
    expect((await saved.json()).json).toMatchObject({
      provider: input.provider,
      modelId: input.modelId,
      inferenceStatus: "rate",
    });
    expect(deps.secrets.put).toHaveBeenCalledOnce();
    expect(tx.userModelCredential.create).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const args of fetch.mock.calls) {
      const request = new Request(...args);
      expect(request.url).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
      );
      expect(request.headers.get("x-goog-api-key")).toBe(input.apiKey);
    }
  });

  it("checks the Anthropic Messages route and draft key before a first connection", async () => {
    const { deps, tx } = persistDeps();
    const input = {
      provider: "anthropic",
      modelId: "claude-haiku-5-5",
      apiKey: "fixture-claude-draft",
    };
    const model = listPiCatalog().find(
      (entry) => entry.provider === input.provider && entry.id === input.modelId,
    );
    expect(model?.inferenceProbe).toBe(true);
    expect(model?.catalogProbe).toBe(true);
    const frame =
      'event: message_start\ndata: {"type":"message_start","message":{"type":"message","id":"msg-fixture","role":"assistant","model":"claude-haiku-5-5"}}\n\n';
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { type: "permission_error" } }, { status: 403 }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              type: "rate_limit_error",
              details: { error_code: "contract_spend_limit_reached" },
            },
          },
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(frame, { headers: { "content-type": "text/event-stream" } }),
      );
    const handler = new RPCHandler(
      createRouter({
        ...deps,
        modelInferenceProbe: (model, options) => probeModelInference(model, { ...options, fetch }),
      }),
    );
    const blocked = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).json).toMatchObject({ data: { inferenceStatus: "model" } });
    const spendBlocked = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(spendBlocked.status).toBe(400);
    expect((await spendBlocked.json()).json).toMatchObject({
      data: { inferenceStatus: "spending" },
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();

    const saved = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(saved.status).toBe(200);
    expect((await saved.json()).json).toMatchObject({
      provider: input.provider,
      modelId: input.modelId,
      inferenceStatus: "accepted",
    });
    expect(deps.secrets.put).toHaveBeenCalledOnce();
    expect(tx.userModelCredential.create).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls) {
      const request = new Request(url, init);
      expect(new URL(request.url).origin).toBe("https://api.anthropic.com");
      expect(new URL(request.url).pathname).toBe("/v1/messages");
      expect(request.headers.get("x-api-key")).toBe(input.apiKey);
      expect(await request.json()).toMatchObject({ model: input.modelId });
    }
  });

  it("checks Grok before saving an API key and distinguishes credit rejection from rate limiting", async () => {
    const { deps, tx } = persistDeps();
    const input = { provider: "xai", modelId: "grok-4.7", apiKey: "fixture-xai-draft" };
    expect(
      listPiCatalog().find(
        (entry) => entry.provider === input.provider && entry.id === input.modelId,
      )?.inferenceProbe,
    ).toBe(true);
    const started =
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp-fixture","status":"in_progress","model":"grok-4.7"}}\n\n';
    const frame = `${started}data: {"type":"response.output_text.delta","delta":"OK"}\n\n`;
    const streamCredit = `${started}event: error\ndata: {"type":"error","status":402,"error":{"message":"Payment required"}}\n\n`;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(frame, { headers: { "content-type": "text/event-stream" } }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            code: "Forbidden",
            error: "Your newly created team doesn't have any credits or licenses yet.",
          },
          { status: 403 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(streamCredit, { headers: { "content-type": "text/event-stream" } }),
      )
      .mockResolvedValueOnce(Response.json({ error: "Too many requests" }, { status: 429 }));
    const handler = new RPCHandler(
      createRouter({
        ...deps,
        modelInferenceProbe: (model, options) => probeModelInference(model, { ...options, fetch }),
      }),
    );
    const tested = await call(handler, "models/probeInference", input);
    expect(tested.status).toBe(200);
    expect((await tested.json()).json).toEqual({ status: "accepted" });
    const refused = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(refused.status).toBe(400);
    expect((await refused.json()).json).toMatchObject({ data: { inferenceStatus: "credit" } });
    const refusedInStream = await call(handler, "models/connect", {
      ...input,
      verifyInference: true,
    });
    expect(refusedInStream.status).toBe(400);
    expect((await refusedInStream.json()).json).toMatchObject({
      data: { inferenceStatus: "credit" },
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    const saved = await call(handler, "models/connect", { ...input, verifyInference: true });
    expect(saved.status).toBe(200);
    expect((await saved.json()).json).toMatchObject({
      provider: input.provider,
      modelId: input.modelId,
      inferenceStatus: "rate",
    });
    expect(deps.secrets.put).toHaveBeenCalledOnce();
    expect(tx.userModelCredential.create).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const args of fetch.mock.calls) {
      const request = new Request(...args);
      expect(request.url).toBe("https://api.x.ai/v1/responses");
      expect(request.headers.get("authorization")).toBe(`Bearer ${input.apiKey}`);
      expect(await request.json()).toMatchObject({ model: input.modelId, store: false });
    }
  });

  it("checks authorization on both sides of the provider wait", async () => {
    const { deps, handler, inference } = persistDeps();
    let authorized = false;
    expect(
      (await call(handler, "models/connect", verifiedConnect, async () => authorized)).status,
    ).toBe(403);
    expect(inference).not.toHaveBeenCalled();
    authorized = true;
    inference.mockImplementationOnce(async () => {
      authorized = false;
      return "accepted";
    });
    expect(
      (await call(handler, "models/connect", verifiedConnect, async () => authorized)).status,
    ).toBe(403);
    expect(inference).toHaveBeenCalledOnce();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("does not overwrite a connection created during the first key check", async () => {
    const { deps, handler, inference, tx } = persistDeps();
    inference.mockImplementationOnce(async () => {
      tx.userModelCredential.findFirst.mockResolvedValueOnce({
        id: "newer-connection",
        provider: verifiedConnect.provider,
        connectionRevision: 1,
      });
      return "accepted";
    });
    const response = await call(handler, "models/connect", verifiedConnect);
    expect(response.status).toBe(409);
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    expect(tx.secret.create).not.toHaveBeenCalled();
    expect(deps.secrets.put).toHaveBeenCalledOnce();
  });

  it("does not overwrite a connection created just before a legacy first-key save", async () => {
    const { handler, inference, tx } = persistDeps();
    tx.userModelCredential.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "newer-connection",
      provider: verifiedConnect.provider,
      connectionRevision: 1,
    });
    const response = await call(handler, "models/connect", {
      ...verifiedConnect,
      verifyInference: undefined,
    });
    expect(response.status).toBe(409);
    expect(inference).not.toHaveBeenCalled();
    expect(tx.userModelCredential.create).not.toHaveBeenCalled();
    expect(tx.userModelCredential.update).not.toHaveBeenCalled();
    expect(tx.secret.create).not.toHaveBeenCalled();
  });

  it("locks the ChatGPT user/provider slot before finalization reads or creates its first credential", async () => {
    const { begin, tx, handler, claim, assertSaving, recordConnected } = persistDeps();
    begin.mockImplementation(async (input, persist) => {
      await persist(
        {
          status: "connected",
          provider: "chatgpt-plan",
          credential: {
            type: "oauth",
            access: "fake-access",
            refresh: "fake-refresh",
            expires: Date.now() + 60_000,
            clientId: "oaiapp_fixture",
            issuer: "https://auth.openai.com",
            subject: "fixture-subject",
            hostId: "urn:uuid:8d497bea-75d5-4b56-9bed-401ec51007a3",
            idToken: "fake-id-token",
            scopes: ["chatgpt.tokens.use.direct"],
            chatgptPlanModels: [{ id: "account-model", name: "Account model" }],
          },
          signal: new AbortController().signal,
        },
        claim,
      );
      return started(input.provider);
    });
    const response = await call(handler, "models/beginOAuth", { provider: "chatgpt-plan" });
    expect(response.status).toBe(200);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(4);
    expect(assertSaving).toHaveBeenCalledWith(tx, claim);
    expect(recordConnected).toHaveBeenCalledWith(
      tx,
      claim,
      expect.objectContaining({ provider: "chatgpt-plan" }),
    );
    expect(tx.$queryRaw.mock.calls[0]![1]).toBe(
      JSON.stringify(["account-model-selection", actor.userId]),
    );
    expect(tx.$queryRaw.mock.calls[1]![1]).toBe(
      JSON.stringify(["space-model-selection", actor.spaceId, actor.userId]),
    );
    expect(tx.$queryRaw.mock.calls[2]![0]).toMatchObject({
      values: [actor.userId],
      strings: expect.arrayContaining([
        expect.stringContaining("coginebot-chatgpt-plan-connection"),
      ]),
    });
    expect(tx.$queryRaw.mock.invocationCallOrder[2]).toBeLessThan(
      tx.userModelCredential.findFirst.mock.invocationCallOrder[0]!,
    );
    expect(tx.$queryRaw.mock.invocationCallOrder[2]).toBeLessThan(
      tx.userModelCredential.create.mock.invocationCallOrder[0]!,
    );
  });

  it("does not persist a stringified null model id from subscription sign-in", async () => {
    const { upsert, begin, handler, claim, recordConnected } = persistDeps();
    begin.mockImplementation(async (input, persist) => {
      await persist(
        {
          status: "connected",
          provider: "anthropic",
          modelId: "null",
          label: "Anthropic",
          credential: {
            type: "oauth",
            access: "access-token",
            refresh: "refresh-token",
            expires: Date.now() + 60_000,
          },
          signal: new AbortController().signal,
        },
        claim,
      );
      return started(input.provider);
    });

    const response = await call(handler, "models/beginOAuth", { provider: "anthropic" });
    expect(response.status).toBe(200);
    const persisted = upsert.mock.calls[0]?.[0] as {
      create: { modelId: string | null };
      update: { modelId: string | null };
    };
    expect(persisted.create.modelId).not.toBe("null");
    expect(persisted.create.modelId).toBeTruthy();
    expect(persisted.update.modelId).toBe(persisted.create.modelId);
    expect(recordConnected).toHaveBeenCalledWith(
      expect.anything(),
      claim,
      expect.objectContaining({ provider: "anthropic", modelId: persisted.create.modelId }),
    );
  });

  it("does not persist a missing model id as the string null", async () => {
    const { upsert, handler } = persistDeps({ envDefaultModel: "null" });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: undefined,
    });
    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ modelId: null }),
        update: expect.objectContaining({ modelId: null }),
      }),
    );
  });

  it("rejects an API key for ChatGPT-subscription Codex before persisting", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "openai-codex",
      apiKey: "sk-test-key-123",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: expect.stringContaining("ChatGPT subscription sign-in is required"),
      }),
    });
    expect(deps.secrets.put).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("still accepts an API key for other providers", async () => {
    const { deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
    });

    expect(response.status).toBe(200);
    expect(deps.secrets.put).toHaveBeenCalledWith(
      "sk-test-key-123",
      expect.objectContaining({ userId: actor.userId }),
    );
  });

  it.each([
    ["github-copilot", "GitHub Copilot"],
    ["openai-codex", "OpenAI Codex"],
    ["anthropic", "Anthropic"],
    ["opencode-go", "OpenCode Go"],
    ["opencode", "OpenCode Zen"],
  ])("labels a %s subscription sign-in with its own provider name", async (provider, label) => {
    const { begin, deps, handler, claim } = persistDeps();
    begin.mockImplementation(async (input, persist) => {
      await persist(
        {
          status: "connected",
          provider,
          credential: {
            type: "oauth",
            access: "access-token",
            refresh: "refresh-token",
            expires: Date.now() + 60_000,
          },
          signal: new AbortController().signal,
        },
        claim,
      );
      return started(input.provider);
    });

    const response = await call(handler, "models/beginOAuth", { provider });

    expect(response.status).toBe(200);
    expect(deps.prisma.userModelCredential.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider, label }),
      }),
    );
  });

  it.each([
    {
      name: "revokes an OpenCode Go OAuth refresh token best-effort on disconnect",
      plaintext: JSON.stringify({
        type: "oauth",
        access: "fake-oc-access",
        refresh: "fake-oc-refresh",
        expires: Date.now() + 60_000,
        serverUrl: "https://console.opencode.ai",
      }),
      revokeFails: false,
      expectRevoke: true,
    },
    {
      name: "still succeeds locally when OpenCode remote revocation fails",
      plaintext: JSON.stringify({
        type: "oauth",
        access: "fake-oc-access",
        refresh: "fake-oc-refresh",
        expires: Date.now() + 60_000,
      }),
      revokeFails: true,
      expectRevoke: true,
    },
    {
      name: "does not call remote OAuth revocation when disconnecting an OpenCode API key",
      plaintext: "oc_sk_fake_key_9999",
      revokeFails: false,
      expectRevoke: false,
    },
  ])("$name", async ({ plaintext, revokeFails, expectRevoke }) => {
    const opencodeOAuthFetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (revokeFails) throw new Error("network unreachable");
      return new Response(null, { status: 200 });
    });
    const credentialRow = {
      id: "cred-oc",
      userId: actor.userId,
      provider: "opencode-go",
      secretId: "sec-oc",
      connectionRevision: 1,
    };
    const emptyMany = vi.fn().mockResolvedValue([]);
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockResolvedValue([]),
      userModelCredential: {
        findMany: vi.fn().mockResolvedValue([credentialRow]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        count: vi.fn().mockResolvedValue(0),
      },
      userVoiceCredential: {
        count: vi.fn().mockResolvedValue(0),
      },
      spaceModelPreference: {
        findMany: emptyMany,
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      spaceMember: {
        findMany: emptyMany,
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      bot: { findMany: emptyMany },
      routine: { findMany: emptyMany },
      run: { findMany: emptyMany },
      steeringMessage: { findMany: emptyMany },
      spaceBackupModel: { findMany: emptyMany },
      secret: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      integrationConnection: { count: vi.fn().mockResolvedValue(0) },
      botSecret: { count: vi.fn().mockResolvedValue(0) },
      connectorInstallation: { count: vi.fn().mockResolvedValue(0) },
      auditEvent: { createMany: vi.fn(async () => ({ count: 1 })) },
      [Symbol.for("prisma.client.transaction.scope_context")]: { txId: "tx-disconnect" },
    };
    const rawPrisma = {
      userModelCredential: {
        findMany: vi.fn().mockResolvedValue([credentialRow]),
      },
      secret: {
        findMany: vi.fn().mockResolvedValue([{ id: "sec-oc", ciphertext: "cipher-oc" }]),
      },
      auditEvent: tx.auditEvent,
      $extends: () => rawPrisma,
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const deps = {
      prisma: withTransactionContext(rawPrisma as unknown as PrismaClient),
      secrets: {
        load: vi.fn().mockResolvedValue(plaintext),
      },
      oauthLogins: {
        sessions: { cancelBeforeSave: vi.fn().mockResolvedValue(undefined) },
      },
      opencodeOAuthFetch,
      env: {
        defaultProvider: "openrouter",
        defaultModel: "openai/gpt-5.6-luna",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "pi",
      },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));

    const response = await call(handler, "models/disconnect", {
      provider: "opencode-go",
      credentialId: "cred-oc",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    if (expectRevoke) {
      expect(opencodeOAuthFetch).toHaveBeenCalledOnce();
      const [url, init] = opencodeOAuthFetch.mock.calls[0]!;
      expect(String(url)).toBe("https://opencode.ai/console/auth/oauth/revoke");
      expect(JSON.parse(String(init?.body))).toEqual({
        token: "fake-oc-refresh",
        token_type_hint: "refresh_token",
        client_id: "opencode-cli",
      });
    } else {
      expect(opencodeOAuthFetch).not.toHaveBeenCalled();
    }
  });
});

describe("bot intro run", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const bot = { id: "bot-1", threadId: "thread-1" } as unknown as Bot;

  function introDeps(
    options: { agentRuntime?: string; hasCredential?: boolean; missingDefault?: boolean } = {},
  ) {
    let calls = 0;
    const create = vi.fn(({ data }: { data: object }) => {
      calls += 1;
      return Promise.resolve({ id: `record-${calls}`, ...data });
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const tx = { task: { create }, run: { create } };
    const preference =
      (options.hasCredential ?? true)
        ? { isDefault: true, modelId: "model-1", credential: { id: "cred-1", provider: "test" } }
        : null;
    const spaceModelPreference = {
      findFirst: vi.fn().mockResolvedValue(preference),
      findMany: vi.fn(async () => []),
    };
    const deps = {
      prisma: {
        $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        spaceMember: {
          findUnique: vi.fn(async () =>
            options.missingDefault
              ? {
                  member: {
                    user: {
                      modelDefaultHistory: [
                        {
                          value: { provider: "openai-compatible", modelId: "same-model" },
                          revision: 1,
                          receipt: { clientNonce: "fixture-nonce", requestHash: "fixture-hash" },
                        },
                      ],
                    },
                  },
                  modelOverrideHistory: [],
                }
              : null,
          ),
        },
        spaceModelPreference,
        deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      },
      jobs: { enqueue },
      env: { agentRuntime: options.agentRuntime ?? "pi" },
    } as unknown as RouterDeps;
    return { create, enqueue, deps };
  }

  it("queues an invisible-prompt run so the bot states how it read its role", async () => {
    const { create, enqueue, deps } = introDeps();

    await enqueueBotIntroRun(deps, actor, bot);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          spaceId: "space-1",
          botId: "bot-1",
          threadId: "thread-1",
          userId: "user-1",
          status: "queued",
        }),
      }),
    );
    const [taskCall, runCall] = create.mock.calls as Array<
      [{ data: { prompt?: string; trigger?: string; taskId?: string } }]
    >;
    expect(taskCall?.[0].data.prompt).toMatch(/understood your role/i);
    expect(runCall?.[0].data.trigger).toBe("created");
    // The Run must reference the Task this same call created, not a stale or
    // mismatched id, and the enqueued job must target that Run.
    expect(runCall?.[0].data.taskId).toBe("record-1");
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ payload: { runId: "record-2" } }),
    );
  });

  it("includes the user's preferred language in the creation prompt", async () => {
    const { create, deps } = introDeps();
    await enqueueBotIntroRun(deps, actor, bot, "zh-CN, en;q=0.7");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ prompt: expect.stringContaining("zh-CN") }),
      }),
    );
  });

  it("does nothing when the bot has no thread", async () => {
    const { create, enqueue, deps } = introDeps();

    await enqueueBotIntroRun(deps, actor, { id: "bot-1", threadId: null } as unknown as Bot);

    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does nothing on the scripted test/eval runtime", async () => {
    const { create, enqueue, deps } = introDeps({ agentRuntime: "scripted" });

    await enqueueBotIntroRun(deps, actor, bot);

    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does nothing when no model is configured yet", async () => {
    const { create, enqueue, deps } = introDeps({ hasCredential: false });

    await enqueueBotIntroRun(deps, actor, bot);

    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("does not queue a failing intro when the inherited model has no Space binding", async () => {
    const { create, enqueue, deps } = introDeps({ missingDefault: true });
    await enqueueBotIntroRun(deps, actor, bot);
    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not awaken or recreate an archived Bot creation intent", async () => {
    const { deps, create, enqueue } = introDeps();
    await enqueueBotIntroRun(deps, actor, {
      ...bot,
      spawnKey: "bot-create:archived-intent",
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(deps.prisma.$transaction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    {
      code: "P2002",
      meta: {
        driverAdapterError: {
          cause: { originalCode: "23505", constraint: { index: "other_unique_key" } },
        },
      },
    },
    { code: "P2002" },
    {
      code: "P2003",
      meta: {
        driverAdapterError: {
          cause: { originalCode: "23505", constraint: { index: "runs_spaceId_clientNonce_key" } },
        },
      },
    },
  ])(
    "preserves an unrelated persistence failure instead of accepting a nonce winner: %j",
    async (failure) => {
      const { deps } = introDeps();
      const findUnique = vi.fn();
      Object.assign(deps.prisma, {
        $transaction: vi.fn().mockRejectedValue(failure),
        run: { findUnique },
      });
      await expect(
        enqueueBotIntroRun(deps, actor, { ...bot, spawnKey: "bot-create:intent" }),
      ).rejects.toBe(failure);
      expect(findUnique).not.toHaveBeenCalled();
    },
  );

  it("recovers the same queued intro only for the measured Run nonce constraint", async () => {
    const { deps, enqueue } = introDeps();
    const failure = {
      code: "P2002",
      meta: {
        driverAdapterError: {
          cause: { originalCode: "23505", constraint: { index: "runs_spaceId_clientNonce_key" } },
        },
      },
    };
    const findUnique = vi.fn(async () => ({
      ...actor,
      botId: bot.id,
      threadId: bot.threadId,
      id: "intro-winner",
      status: "queued",
      trigger: "created",
    }));
    Object.assign(deps.prisma, {
      $transaction: vi.fn().mockRejectedValue(failure),
      run: { findUnique },
    });
    await enqueueBotIntroRun(deps, actor, { ...bot, spawnKey: "bot-create:intent" });
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId_clientNonce: {
            spaceId: actor.spaceId,
            clientNonce: "bot-intro:bot-1:bot-create:intent",
          },
        },
      }),
    );
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ payload: { runId: "intro-winner" } }),
    );
  });
});

describe("codex catalog auth", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const oauth = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
  const apiKey = "sk-test-api-key-12345678";

  async function call(handler: RPCHandler<never>, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  function catalogDeps() {
    const load = vi.fn((ciphertext: string) => (ciphertext === "cipher-oauth" ? oauth : apiKey));
    const prisma = {
      userModelCredential: {
        findMany: vi.fn().mockResolvedValue([
          { provider: "openai-codex", secretId: "secret-api" },
          { provider: "openai-codex", secretId: "secret-oauth" },
        ]),
      },
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { credential: { provider: "openai-codex", secretId: "secret-oauth" } },
          ]),
      },
      secret: {
        findMany: vi.fn().mockResolvedValue([{ id: "secret-oauth", ciphertext: "cipher-oauth" }]),
      },
    };
    const deps = {
      prisma,
      secrets: { load },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    return { load, prisma, handler: new RPCHandler(createRouter(deps)) };
  }

  it("hides Codex Spark for the space's ChatGPT credential when a newer key exists", async () => {
    const { load, prisma, handler } = catalogDeps();

    const response = await call(handler, "models/list", null);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      json: Array<{ provider: string; id: string }>;
    };
    expect(body.json.some((entry) => entry.provider === "openai-codex" && entry.id === spark)).toBe(
      false,
    );
    expect(body.json.some((entry) => entry.provider === "openai-codex" && entry.id === luna)).toBe(
      true,
    );
    expect(prisma.spaceModelPreference.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId, spaceId: actor.spaceId },
      }),
    );
    expect(load).toHaveBeenCalledWith("cipher-oauth", "secret-oauth");
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });
});

describe("codex live catalog", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const sol = "gpt-6-sol";
  const oauth = (accountId?: string) =>
    JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      ...(accountId ? { accountId } : {}),
    });
  const apiKey = "sk-test-api-key-12345678";

  function liveModel(slug: string) {
    return {
      slug,
      reasoningEfforts: ["low", "medium", "high"],
      contextWindow: 272_000,
      supportsImages: false,
      supportsFastTier: true,
    };
  }

  async function call(handler: RPCHandler<never>, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  async function listIds(handler: RPCHandler<never>): Promise<string[]> {
    const response = await call(handler, "models/list", null);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      json: Array<{ provider: string; id: string }>;
    };
    return body.json.filter((entry) => entry.provider === "openai-codex").map((entry) => entry.id);
  }

  function catalogDeps(opts: {
    read: ReturnType<typeof vi.fn>;
    oauthAccountId?: string | null;
    apiKeyOnly?: boolean;
    disconnected?: boolean;
    releases?: { dataDir: string; enabled: boolean };
  }) {
    const oauthPlaintext = oauth(
      opts.oauthAccountId === null ? undefined : (opts.oauthAccountId ?? "acct-live-test"),
    );
    const load = vi.fn((ciphertext: string) =>
      ciphertext === "cipher-oauth" ? oauthPlaintext : apiKey,
    );
    const apiConnection = {
      provider: "openai-codex",
      secretId: "secret-api",
      connectionRevision: 1,
    };
    const oauthConnection = { ...apiConnection, secretId: "secret-oauth" };
    const prisma = opts.disconnected
      ? {
          userModelCredential: { findMany: vi.fn().mockResolvedValue([]) },
          spaceModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
          secret: { findMany: vi.fn().mockResolvedValue([]) },
        }
      : opts.apiKeyOnly
        ? {
            userModelCredential: {
              findMany: vi.fn().mockResolvedValue([apiConnection]),
            },
            spaceModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
            secret: {
              findMany: vi.fn().mockResolvedValue([{ id: "secret-api", ciphertext: "cipher-api" }]),
            },
          }
        : {
            userModelCredential: {
              findMany: vi.fn().mockResolvedValue([apiConnection, oauthConnection]),
            },
            spaceMember: {
              findUnique: vi.fn(async () => null),
              findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
              update: vi.fn(),
            },
            spaceModelPreference: {
              findMany: vi.fn().mockResolvedValue([{ credential: oauthConnection }]),
            },
            secret: {
              findMany: vi
                .fn()
                .mockResolvedValue([{ id: "secret-oauth", ciphertext: "cipher-oauth" }]),
            },
          };
    const deps = {
      prisma,
      secrets: { load },
      dataDir: opts.releases?.dataDir,
      env: {
        agentRuntime: opts.releases ? "pi" : undefined,
        modelLiveCatalogEnabled: opts.releases?.enabled,
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      codexCatalog: { read: opts.read },
    } as unknown as RouterDeps;
    return { handler: new RPCHandler(createRouter(deps)) };
  }

  it("adds release dates only to the authorized list and honors the live catalog switch", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "model-list-"));
    const read = vi.fn().mockResolvedValue([liveModel(luna)]);
    const fetch = vi.fn(async () =>
      Response.json({
        models: Object.fromEntries(
          [luna, sol].map((id) => [
            `openai/${id}`,
            { id: `openai/${id}`, release_date: "2025-01-01" },
          ]),
        ),
        providers: {},
      }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      for (const enabled of [false, true]) {
        const { handler } = catalogDeps({ read, releases: { dataDir, enabled } });
        const response = await call(handler, "models/list", null);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          json: Array<{ provider: string; id: string; releaseDate?: string }>;
        };
        const rows = body.json.filter((entry) => entry.provider === "openai-codex");
        expect(rows.map((row) => row.id)).toEqual([luna]);
        expect(rows[0]?.releaseDate).toBe(enabled ? "2025-01-01" : undefined);
        expect(fetch).toHaveBeenCalledTimes(enabled ? 1 : 0);
      }
    } finally {
      vi.unstubAllGlobals();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("unlocks Spark and bounds the codex list to the live account catalog", async () => {
    const read = vi.fn().mockResolvedValue([liveModel(spark), liveModel(luna)]);
    const { handler } = catalogDeps({ read });

    const ids = await listIds(handler);

    expect(ids).toContain(spark);
    expect(ids).toContain(luna);
    expect(ids).not.toContain(sol);
    expect(read).toHaveBeenCalledWith(
      actor.userId,
      expect.objectContaining({
        accountId: "acct-live-test",
        bearerDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        connection: {
          secretId: "secret-oauth",
          connectionRevision: 1,
        },
      }),
    );
  });

  it("checks the saved approval model against a cold directory for its exact connection", async () => {
    const provider = "openai-codex";
    const connection = {
      id: "fixture-approval-codex",
      userId: actor.userId,
      provider,
      secretId: "fixture-approval-oauth",
    };
    const known = listPiCatalog().filter((entry) => entry.provider === provider);
    const models = [spark, ...known.slice(0, Math.ceil(known.length / 4)).map((entry) => entry.id)];
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        models: models.map((slug) => ({ slug, visibility: "list", supported_in_api: true })),
      }),
    );
    const refreshExpiredModelCredential = vi.fn();
    const probe = vi.fn();
    const deps = {
      prisma: {
        spaceMember: {
          findUnique: vi.fn().mockResolvedValue({
            approvalModelId: spark,
            approvalModelProvider: provider,
            approvalModelCredentialId: connection.id,
            approvalModelRevision: 1,
          }),
        },
        actionAutoReviewPreference: { findUnique: vi.fn().mockResolvedValue({ enabled: true }) },
        userModelCredential: explicitCredentialFixture([connection]),
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: connection.secretId, ciphertext: "fixture" }),
        },
      },
      secrets: { load: vi.fn().mockResolvedValue(oauth("fixture-approval-account")) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      codexCatalog: new CodexCatalogCache({ fetch: fetchImpl }),
      refreshExpiredModelCredential,
      modelInferenceProbe: probe,
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const client = createRouterClient(createRouter(deps), { context: { actor } });
    await expect(client.autoReview.get()).resolves.toEqual({
      enabled: true,
      checkerAvailable: true,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const request = new Request(...fetchImpl.mock.calls[0]!);
    expect(request.method).toBe("GET");
    expect(new URL(request.url).pathname).toMatch(/\/models$/);
    expect(request.headers.get("authorization")).toBe("Bearer access-token");
    expect(request.headers.get("chatgpt-account-id")).toBe("fixture-approval-account");
    expect(refreshExpiredModelCredential).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    {
      provider: "openai-codex",
      modelId: sol,
      listed: ["minimal"],
      accepted: "minimal",
      rejected: "low",
    },
    {
      provider: "openai-codex",
      modelId: sol,
      listed: undefined,
      accepted: "low",
      rejected: "minimal",
    },
    {
      provider: CHATGPT_PLAN_PROVIDER_ID,
      modelId: "fixture-plan-review",
      listed: undefined,
      accepted: "high",
      rejected: "max",
    },
  ] as const)(
    "validates the listed approval effort for the bound $provider connection ($accepted)",
    async ({ provider, modelId, listed, accepted, rejected }) => {
      const connection = {
        id: "fixture-review-connection",
        userId: actor.userId,
        provider,
        label: "Fixture reviewer",
        secretId: "fixture-review-secret",
        connectionRevision: 1,
        preferences: [],
      };
      const row = {
        approvalModelProvider: null,
        approvalModelId: null,
        approvalModelCredentialId: null,
        approvalModelThinkingLevel: null,
        approvalModelRevision: 0,
      };
      const updateMany = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(row, { ...data, approvalModelRevision: 1 });
        return { count: 1 };
      });
      const secret = { id: connection.secretId, ciphertext: "fixture-ciphertext" };
      const prisma = {
        $queryRaw: vi.fn(async () => [{ id: connection.id }]),
        $transaction: async (operation: (tx: unknown) => Promise<unknown>) => operation(prisma),
        spaceMember: { findUnique: async () => row, updateMany },
        userModelCredential: explicitCredentialFixture([connection]),
        secret: { findFirst: async () => secret, findMany: async () => [secret] },
      };
      const read = vi.fn<NonNullable<RouterDeps["codexCatalog"]>["read"]>(
        async (_userId, _account, options) =>
          listed && options?.waitMs !== 0
            ? [{ ...liveModel(modelId), reasoningEfforts: [...listed] }]
            : undefined,
      );
      const plaintext =
        provider === CHATGPT_PLAN_PROVIDER_ID
          ? serializeModelSecret({
              kind: "oauth",
              credential: {
                type: "oauth",
                access: "fixture-access",
                refresh: "fixture-refresh",
                expires: Date.now() + 60_000,
                earliestRefreshAt: Date.now() + 30_000,
                issuer: CHATGPT_PLAN_ISSUER,
                clientId: "oaiapp_fixture",
                hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
                subject: "fixture-subject",
                idToken: "fixture-id-token",
                scopes: [CHATGPT_PLAN_SCOPE],
                chatgptPlanModels: [{ id: modelId, name: "Fixture reviewer", reasoning: true }],
              },
            })
          : oauth("fixture-review-account");
      const deps = {
        prisma,
        secrets: { load: async () => plaintext },
        codexCatalog: { read },
        env: { sandboxProvider: "fake" },
      } as unknown as RouterDeps;
      const client = createRouterClient(createRouter(deps), { context: { actor } });
      const option = (await client.autoReview.modelOptions()).find(
        (entry) => entry.modelCredentialId === connection.id && entry.modelId === modelId,
      );
      expect(option?.thinkingLevels).toContain(accepted);
      expect(option?.thinkingLevels).not.toContain(rejected);
      const model = { provider, modelId, modelCredentialId: connection.id };
      await expect(
        client.autoReview.setModel({
          model: { ...model, expectedConnectionRevision: 1, thinkingLevel: rejected },
          expectedRevision: 0,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Thinking level is unavailable for this model.",
      });
      expect(updateMany).not.toHaveBeenCalled();
      await expect(
        client.autoReview.setModel({
          model: { ...model, expectedConnectionRevision: 1, thinkingLevel: accepted },
          expectedRevision: 0,
        }),
      ).resolves.toEqual({ model: { ...model, thinkingLevel: accepted }, revision: 1 });
      if (provider === "openai-codex")
        expect(read).toHaveBeenLastCalledWith(
          actor.userId,
          expect.objectContaining({
            connection: expect.objectContaining({
              secretId: connection.secretId,
              connectionRevision: 1,
            }),
          }),
          expect.objectContaining({ freshOnly: true }),
        );
      else expect(read).not.toHaveBeenCalled();
    },
  );

  it("keeps the static oauth catalog when the live read fails", async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const { handler } = catalogDeps({ read });

    const ids = await listIds(handler);

    expect(ids).not.toContain(spark);
    expect(ids).toContain(luna);
  });

  it("ignores a live catalog that shares no known codex slug", async () => {
    const read = vi.fn().mockResolvedValue([liveModel("gpt-unknown-from-backend")]);
    const { handler } = catalogDeps({ read });

    const ids = await listIds(handler);

    expect(ids).not.toContain(spark);
    expect(ids).toContain(luna);
    expect(ids).not.toContain("gpt-unknown-from-backend");
  });

  it("never reads the catalog for an API-key credential and still lists Spark", async () => {
    const read = vi.fn().mockResolvedValue([liveModel(spark)]);
    const { handler } = catalogDeps({ read, apiKeyOnly: true });

    const ids = await listIds(handler);

    expect(ids).toContain(spark);
    expect(read).not.toHaveBeenCalled();
  });

  it("never reads the catalog when no credential exists", async () => {
    const read = vi.fn().mockResolvedValue([liveModel(spark)]);
    const { handler } = catalogDeps({ read, disconnected: true });

    const ids = await listIds(handler);

    // Disconnected browsing still lists Codex models but keeps the Spark exclusion.
    expect(ids).not.toContain(spark);
    expect(ids).toContain(luna);
    expect(read).not.toHaveBeenCalled();
  });

  it("falls back to the static catalog when the oauth credential has no account id", async () => {
    const read = vi.fn().mockResolvedValue([liveModel(spark)]);
    const { handler } = catalogDeps({ read, oauthAccountId: null });

    const ids = await listIds(handler);

    expect(ids).not.toContain(spark);
    expect(ids).toContain(luna);
    expect(read).not.toHaveBeenCalled();
  });

  it("governs each codex model by the credential that owns it", async () => {
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const credentialA = {
      id: "cred-a",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT A",
      secretId: "secret-a",
      connectionRevision: 1,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const credentialB = { ...credentialA, id: "cred-b", secretId: "secret-b" };
    const prisma = {
      userModelCredential: { findMany: vi.fn().mockResolvedValue([credentialA, credentialB]) },
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pref-luna",
            modelId: luna,
            isDefault: true,
            updatedAt: stamp,
            credential: credentialA,
          },
          {
            id: "pref-spark",
            modelId: spark,
            isDefault: false,
            updatedAt: stamp,
            credential: credentialB,
          },
        ]),
      },
      secret: {
        findMany: vi.fn().mockResolvedValue([
          { id: "secret-a", ciphertext: "cipher-a" },
          { id: "secret-b", ciphertext: "cipher-b" },
        ]),
      },
    };
    const secrets = {
      load: (ciphertext: string) => (ciphertext === "cipher-a" ? oauth("acct-a") : oauth("acct-b")),
    };
    const deps = {
      prisma,
      secrets,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;

    // Spark's preference points at account B: only B's catalog can unlock it.
    const read = vi.fn(async (_userId: string, account: { accountId: string }) =>
      account.accountId === "acct-b" ? [liveModel(spark)] : [liveModel(luna)],
    );
    deps.codexCatalog = { read };
    const first = await listIds(new RPCHandler(createRouter(deps)));
    expect(first).toContain(spark);
    expect(first).toContain(luna);

    // Account A listing Spark must not unlock it — B's catalog does not list it.
    const swapped = vi.fn(async (_userId: string, account: { accountId: string }) =>
      account.accountId === "acct-a" ? [liveModel(spark), liveModel(luna)] : [liveModel(luna)],
    );
    deps.codexCatalog = { read: swapped };
    const second = await listIds(new RPCHandler(createRouter(deps)));
    expect(second).not.toContain(spark);
    expect(second).toContain(luna);
  });

  it("never fetches the catalog for an expired token and kicks a detached refresh", async () => {
    const expiredOauth = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() - 1_000,
      accountId: "acct-live-test",
    });
    const prisma = {
      userModelCredential: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { provider: "openai-codex", secretId: "secret-oauth", connectionRevision: 1 },
          ]),
      },
      spaceModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
      secret: {
        findMany: vi.fn().mockResolvedValue([{ id: "secret-oauth", ciphertext: "cipher-oauth" }]),
      },
    };
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ models: [{ slug: spark, visibility: "list", supported_in_api: true }] }),
          { status: 200 },
        ),
    );
    const refreshExpiredModelCredential = vi.fn();
    const deps = {
      prisma,
      secrets: { load: vi.fn(() => expiredOauth), put: vi.fn() },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      codexCatalog: new CodexCatalogCache({ fetch: fetchImpl }),
      refreshExpiredModelCredential,
    } as unknown as RouterDeps;

    const ids = await listIds(new RPCHandler(createRouter(deps)));

    // Static exclusion stands this round; the credential's refresh is kicked so
    // the next read can see the account's real catalog.
    expect(ids).not.toContain(spark);
    expect(ids).toContain(luna);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(refreshExpiredModelCredential).toHaveBeenCalledWith(
      expect.objectContaining({ userId: actor.userId }),
      "secret-oauth",
      "openai-codex",
    );
  });

  it("lets models.setDefault pick Spark when the account's live catalog lists it", async () => {
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: stamp,
      updatedAt: stamp,
    };
    const upsert = vi.fn(async () => ({ id: "pref-spark" }));
    const tx = {
      $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
        query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
      ),
      userModelCredential: explicitCredentialFixture([oauthCredential]),
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(async () => ({ count: 0 })),
        upsert,
      },
      secret: {
        findFirst: vi.fn(async () => ({ id: "secret-oauth", ciphertext: "cipher-oauth" })),
      },
    };
    const deps = {
      prisma: { ...tx, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) },
      secrets: { load: vi.fn(() => oauth("acct-live-test")) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      codexCatalog: { read: vi.fn(async () => [liveModel(spark)]) },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: spark,
      modelCredentialId: "cred-oauth",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId_userId_credentialId: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            credentialId: "cred-oauth",
          },
        },
      }),
    );
  });

  it("still rejects models.setDefault for Spark when the live catalog omits it", async () => {
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: stamp,
      updatedAt: stamp,
    };
    const tx = {
      userModelCredential: explicitCredentialFixture([oauthCredential]),
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(async () => ({ count: 0 })),
        upsert: vi.fn(async () => ({ id: "pref-spark" })),
      },
      secret: {
        findFirst: vi.fn(async () => ({ id: "secret-oauth", ciphertext: "cipher-oauth" })),
      },
    };
    const deps = {
      prisma: { ...tx, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) },
      secrets: { load: vi.fn(() => oauth("acct-live-test")) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      codexCatalog: { read: vi.fn(async () => [liveModel(luna)]) },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: spark,
      modelCredentialId: "cred-oauth",
      expectedRevision: 1,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: expect.stringMatching(/not available with your current sign-in/i),
      }),
    });
  });

  it.each(["unchanged", "rotated", "reconnected", "unavailable"] as const)(
    "prepares slow model secrets before the transaction: %s",
    async (change) => {
      const stamp = new Date("2026-01-01T00:00:00.000Z");
      const oauthCredential = {
        id: "cred-oauth",
        userId: actor.userId,
        provider: "openai-codex",
        label: "ChatGPT",
        secretId: "secret-oauth",
        createdAt: stamp,
        updatedAt: stamp,
      };
      const upsert = vi.fn(async () => ({ id: "pref-spark" }));
      const tx = {
        $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
          query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
        ),
        userModelCredential: explicitCredentialFixture([oauthCredential]),
        spaceMember: {
          findUnique: vi.fn(async () => null),
          findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
          update: vi.fn(),
        },
        spaceModelPreference: {
          findMany: vi.fn().mockResolvedValue([]),
          updateMany: vi.fn(async () => ({ count: 0 })),
          upsert,
        },
        secret: {
          findFirst: vi.fn(async () => ({ id: "secret-oauth", ciphertext: "cipher-oauth" })),
        },
      };
      let elapsed = 0;
      let inTransaction = false;
      const transaction = vi.fn(async (fn: (client: typeof tx) => unknown) => {
        if (change === "rotated")
          tx.secret.findFirst.mockResolvedValue({ id: "secret-oauth", ciphertext: "rotated" });
        if (change === "reconnected")
          tx.userModelCredential.findMany.mockResolvedValue([
            { ...oauthCredential, secretId: "replacement" },
          ]);
        const started = elapsed;
        inTransaction = true;
        try {
          const result = await fn(tx);
          expect(elapsed - started).toBeLessThan(5_000);
          return result;
        } finally {
          inTransaction = false;
        }
      });
      const prisma = {
        $transaction: transaction,
        userModelCredential: tx.userModelCredential,
        spaceModelPreference: { findMany: tx.spaceModelPreference.findMany },
        secret: tx.secret,
      };
      const read = vi.fn(
        async (_userId: string, _account: { accountId: string }, _opts?: { waitMs?: number }) => [
          liveModel(spark),
        ],
      );
      const refreshExpiredModelCredential = vi.fn();
      const deps = {
        prisma,
        secrets: {
          load: vi.fn(async () => {
            expect(inTransaction).toBe(false);
            elapsed += 15_000;
            if (change === "unavailable") throw new SecretStoreUnavailableError();
            return oauth("acct-live-test");
          }),
          put: vi.fn(),
        },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
        codexCatalog: { read },
        refreshExpiredModelCredential,
      } as unknown as RouterDeps;
      const handler = new RPCHandler(createRouter(deps));

      const response = await call(handler, "models/setDefault", {
        provider: "openai-codex",
        modelId: spark,
        modelCredentialId: "cred-oauth",
        expectedRevision: 1,
      });

      expect(elapsed).toBe(15_000);
      expect(response.status).toBe(
        change === "unchanged" ? 200 : change === "unavailable" ? 503 : 409,
      );
      if (change === "unchanged") {
        expect(read).toHaveBeenCalledTimes(1);
        expect(read.mock.invocationCallOrder[0]).toBeLessThan(
          transaction.mock.invocationCallOrder[0]!,
        );
        expect(upsert).toHaveBeenCalled();
      } else {
        expect(upsert).not.toHaveBeenCalled();
      }
    },
  );
});

describe("model set default auth", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const oauth = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
  const apiKey = "sk-test-api-key-12345678";

  async function call(handler: RPCHandler<never>, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it("sets Spark from the API-key preference when a newer ChatGPT credential exists", async () => {
    const older = new Date("2026-01-01T00:00:00.000Z");
    const newer = new Date("2026-02-01T00:00:00.000Z");
    const apiCredential = {
      id: "cred-api",
      userId: actor.userId,
      provider: "openai-codex",
      label: "API key",
      secretId: "secret-api",
      createdAt: older,
      updatedAt: older,
    };
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: newer,
      updatedAt: newer,
    };
    const secretFindFirst = vi.fn(async (args: { where: { id?: string } }) => {
      if (args.where.id === "secret-api") return { id: "secret-api", ciphertext: "cipher-api" };
      if (args.where.id === "secret-oauth") {
        return { id: "secret-oauth", ciphertext: "cipher-oauth" };
      }
      return null;
    });
    const upsert = vi.fn(async () => ({ id: "pref-spark" }));
    const tx = {
      $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
        query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
      ),
      userModelCredential: explicitCredentialFixture([oauthCredential, apiCredential]),
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pref-spark",
            modelId: spark,
            isDefault: false,
            updatedAt: older,
            credential: apiCredential,
          },
          {
            id: "pref-luna",
            modelId: luna,
            isDefault: true,
            updatedAt: newer,
            credential: oauthCredential,
          },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert,
      },
      secret: { findFirst: secretFindFirst },
    };
    const load = vi.fn((ciphertext: string) => (ciphertext === "cipher-oauth" ? oauth : apiKey));
    const handler = new RPCHandler(
      createRouter({
        prisma: {
          ...tx,
          $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        },
        secrets: { load },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
    );

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: spark,
      modelCredentialId: "cred-api",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(secretFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "secret-api", userId: actor.userId, spaceId: null }),
      }),
    );
    expect(load).toHaveBeenCalledWith("cipher-api", "secret-api");
    expect(load).not.toHaveBeenCalledWith("cipher-oauth", "secret-oauth");
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId_userId_credentialId: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            credentialId: "cred-api",
          },
        },
        update: { modelId: spark, isDefault: true, thinkingLevel: null },
      }),
    );
  });

  it("does not rewrite a Spark API-key preference when another Codex model becomes the default", async () => {
    const older = new Date("2026-01-01T00:00:00.000Z");
    const newer = new Date("2026-02-01T00:00:00.000Z");
    const apiCredential = {
      id: "cred-api",
      userId: actor.userId,
      provider: "openai-codex",
      label: "API key",
      secretId: "secret-api",
      createdAt: older,
      updatedAt: older,
    };
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: newer,
      updatedAt: newer,
    };
    const secretFindFirst = vi.fn(async (args: { where: { id?: string } }) => {
      if (args.where.id === "secret-api") return { id: "secret-api", ciphertext: "cipher-api" };
      if (args.where.id === "secret-oauth") {
        return { id: "secret-oauth", ciphertext: "cipher-oauth" };
      }
      return null;
    });
    const upsert = vi.fn(async () => ({ id: "pref-luna" }));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
        query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
      ),
      userModelCredential: explicitCredentialFixture([oauthCredential, apiCredential]),
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pref-spark",
            modelId: spark,
            isDefault: true,
            updatedAt: older,
            credential: apiCredential,
          },
        ]),
        updateMany,
        upsert,
      },
      secret: { findFirst: secretFindFirst },
    };
    const load = vi.fn((ciphertext: string) => (ciphertext === "cipher-oauth" ? oauth : apiKey));
    const handler = new RPCHandler(
      createRouter({
        prisma: {
          ...tx,
          $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        },
        secrets: { load },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
    );

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: luna,
      modelCredentialId: "cred-oauth",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(load).toHaveBeenCalledWith("cipher-oauth", "secret-oauth");
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId_userId_credentialId: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            credentialId: "cred-oauth",
          },
        },
        create: expect.objectContaining({ modelId: luna, isDefault: true }),
        update: { modelId: luna, isDefault: true, thinkingLevel: null },
      }),
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        isDefault: true,
        credentialId: { not: "cred-oauth" },
      },
      data: { isDefault: false },
    });
  });

  it("keeps the working space credential when the other Codex secret cannot be read", async () => {
    const older = new Date("2026-01-01T00:00:00.000Z");
    const newer = new Date("2026-02-01T00:00:00.000Z");
    const apiCredential = {
      id: "cred-api",
      userId: actor.userId,
      provider: "openai-codex",
      label: "API key",
      secretId: "secret-api",
      createdAt: older,
      updatedAt: older,
    };
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: newer,
      updatedAt: newer,
    };
    const upsert = vi.fn(async () => ({ id: "pref-luna" }));
    const tx = {
      $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
        query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
      ),
      userModelCredential: explicitCredentialFixture([oauthCredential, apiCredential]),
      spaceMember: {
        findUnique: vi.fn(async () => null),
        findUniqueOrThrow: vi.fn(async () => ({ modelOverrideHistory: [] })),
        update: vi.fn(),
      },
      spaceModelPreference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pref-spark",
            modelId: spark,
            isDefault: true,
            updatedAt: older,
            credential: apiCredential,
          },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert,
      },
      secret: {
        findFirst: vi.fn(async (args: { where: { id?: string } }) => {
          if (args.where.id === "secret-api") return { id: "secret-api", ciphertext: "cipher-api" };
          if (args.where.id === "secret-oauth") {
            return { id: "secret-oauth", ciphertext: "cipher-oauth" };
          }
          return null;
        }),
      },
    };
    const load = vi.fn((ciphertext: string) => {
      if (ciphertext === "cipher-oauth") throw new Error("unreadable");
      return apiKey;
    });
    const handler = new RPCHandler(
      createRouter({
        prisma: {
          ...tx,
          $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        },
        secrets: { load },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
    );

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: luna,
      modelCredentialId: "cred-api",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId_userId_credentialId: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            credentialId: "cred-api",
          },
        },
        update: { modelId: luna, isDefault: true, thinkingLevel: null },
      }),
    );
  });
});

describe("bot model auth on save", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const oauth = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
  const apiKey = "sk-test-api-key-12345678";

  async function call(handler: RPCHandler<never>, path: string, body: unknown) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  function storedBot(modelId: string) {
    const now = new Date("2026-01-01T00:00:00.000Z");
    return {
      id: "bot-1",
      spaceId: actor.spaceId,
      userId: actor.userId,
      name: "Ada",
      title: "",
      description: "",
      instructions: "",
      settingsRevision: 0,
      settingsHistory: [],
      color: "ink",
      notifyOnFinish: true,
      pinned: false,
      position: 0,
      sectionId: null,
      archivedAt: null,
      parentBotId: null,
      memoryScope: null,
      createdAt: now,
      updatedAt: now,
      voiceId: null,
      autoSpeak: false,
      modelProvider: "openai-codex",
      modelId,
      modelCredentialId: null,
      thinkingLevel: null,
      teamChatAmbientEnabled: false,
      teamChatRules: "",
      webhookSecretId: null,
      spawnKey: null,
      thread: { id: "thread-1", unread: false, messages: [], runs: [] },
      computer: null,
      runs: [],
    };
  }

  function credentialRow(id: string, secretId: string) {
    return {
      id,
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
  }

  function saveDeps(options: {
    modelId: string;
    preferences: (args: { where: { modelId?: string; credential?: { provider?: string } } }) => {
      credential: ReturnType<typeof credentialRow>;
      isDefault: boolean;
      modelId: string;
    } | null;
  }) {
    const bot = storedBot(options.modelId);
    const preferenceFindFirst = vi.fn(options.preferences);
    const secretFindFirst = vi.fn(async (args: { where: { id?: string } }) => {
      if (args.where.id === "secret-api") {
        return { id: "secret-api", ciphertext: "cipher-api" };
      }
      if (args.where.id === "secret-oauth") {
        return { id: "secret-oauth", ciphertext: "cipher-oauth" };
      }
      return null;
    });
    const botUpdate = vi.fn(async () => ({
      id: bot.id,
      name: "Ada renamed",
      title: bot.title,
      description: bot.description,
    }));
    const credentialFindFirst = vi.fn(async (args: { where: { id?: string } }) => {
      const id = args.where.id;
      return id === "cred-api" || id === "cred-oauth"
        ? {
            ...credentialRow(id, id === "cred-api" ? "secret-api" : "secret-oauth"),
            connectionRevision: 1,
            preferences: [],
          }
        : null;
    });
    const tx = {
      $queryRaw: vi.fn(async (query?: { sql?: string; values?: unknown[] }) =>
        query?.sql?.includes("FROM user_model_credentials") ? [{ id: query.values?.[0] }] : [],
      ),
      userModelCredential: { findFirst: credentialFindFirst },
      secret: { findFirst: secretFindFirst },
      bot: { findFirst: vi.fn(async () => bot), update: botUpdate },
      botSettingsJournal: { upsert: vi.fn() },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 2 })) },
      event: { create: vi.fn(async () => ({ seq: 1 })) },
    };
    const prisma = {
      $queryRaw: tx.$queryRaw,
      bot: {
        findFirst: vi.fn(async () => bot),
        findMany: vi.fn(async ({ where }) =>
          where.userId === actor.userId ? [{ ...bot, name: "Ada renamed" }] : [],
        ),
        update: botUpdate,
      },
      spaceMember: {
        findUnique: vi.fn(async () => ({ role: "owner" })),
        findFirst: vi.fn(async () => null),
      },
      spaceModelPreference: { findFirst: preferenceFindFirst },
      thread: { findMany: vi.fn(async () => []) },
      userModelCredential: { findFirst: credentialFindFirst },
      secret: { findFirst: secretFindFirst },
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const deps = {
      prisma,
      secrets: {
        load: (ciphertext: string) => (ciphertext === "cipher-oauth" ? oauth : apiKey),
      },
      events: { notify: vi.fn().mockResolvedValue(undefined) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    return {
      preferenceFindFirst,
      secretFindFirst,
      botUpdate,
      handler: new RPCHandler(createRouter(deps)),
    };
  }

  it("saves a rename without revalidating an unchanged Spark override", async () => {
    const { preferenceFindFirst, secretFindFirst, botUpdate, handler } = saveDeps({
      modelId: spark,
      preferences: () => null,
    });

    const response = await call(handler, "bots/update", {
      botId: "bot-1",
      name: "Ada renamed",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ id: "bot-1", name: "Ada renamed", modelId: spark }),
    });
    expect(preferenceFindFirst).not.toHaveBeenCalled();
    expect(secretFindFirst).not.toHaveBeenCalled();
    expect(botUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: "Ada renamed" }),
      }),
    );
  });

  it("rejects setting Codex Spark on the space's ChatGPT subscription credential", async () => {
    const oauthCredential = credentialRow("cred-oauth", "secret-oauth");
    const { preferenceFindFirst, handler } = saveDeps({
      modelId: luna,
      preferences: (args) => {
        if (args.where.modelId) return null;
        if (args.where.credential?.provider === "openai-codex") {
          return { credential: oauthCredential, isDefault: true, modelId: luna };
        }
        return null;
      },
    });

    const response = await call(handler, "bots/update", {
      botId: "bot-1",
      modelProvider: "openai-codex",
      modelId: spark,
      modelCredentialId: "cred-oauth",
      expectedRevision: 1,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: expect.stringMatching(/not available with your current sign-in/i),
      }),
    });
    expect(preferenceFindFirst).not.toHaveBeenCalled();
  });

  it("accepts Spark when the preference that owns that model is an API key", async () => {
    const apiCredential = credentialRow("cred-api", "secret-api");
    const oauthCredential = credentialRow("cred-oauth", "secret-oauth");
    const { secretFindFirst, handler } = saveDeps({
      modelId: luna,
      preferences: (args) => {
        if (args.where.modelId === spark) {
          return { credential: apiCredential, isDefault: false, modelId: spark };
        }
        if (args.where.credential?.provider === "openai-codex") {
          return { credential: oauthCredential, isDefault: true, modelId: luna };
        }
        return null;
      },
    });

    const response = await call(handler, "bots/update", {
      botId: "bot-1",
      modelProvider: "openai-codex",
      modelId: spark,
      modelCredentialId: "cred-api",
      expectedRevision: 1,
    });

    expect(response.status).toBe(200);
    expect(secretFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "secret-api", userId: actor.userId, spaceId: null }),
      }),
    );
  });
});

describe("bot restore computer quota", () => {
  function fixture(archivedBot: { archivedAt: Date | null } | null, inUse = 0) {
    const bot = archivedBot
      ? {
          ...archivedBot,
          id: "bot-archived",
          computerId: "computer-archived",
          computer: { id: "computer-archived" },
          userId: "user-1",
        }
      : null;
    const botApi = {
      findFirst: vi.fn(async () => bot),
      update: vi.fn(async () => ({})),
    };
    const computer = {
      count: vi.fn(async (args: { where: { id?: string } }) => (args.where.id ? 0 : inUse)),
    };
    const $queryRaw = vi.fn(async () => [{ lock: "1" }]);
    const prisma = {
      $extends() {
        return this;
      },
      bot: botApi,
      computer,
      $queryRaw,
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          [Symbol.for("prisma.client.transaction.scope_context")]: { txId: "restore" },
          $queryRaw,
          computer,
          bot: botApi,
        }),
      ),
    };
    const handler = new RPCHandler(
      createRouter({
        prisma: withTransactionContext(prisma as unknown as PrismaClient),
        env: { sandboxProvider: "fake" },
      } as unknown as RouterDeps),
    );
    const call = async () =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/bots/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { botId: "bot-archived" } }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: {
              spaceId: "space-1",
              userId: "user-1",
              email: "user@rakazo.test",
              isDeploymentOwner: true,
            },
          },
        },
      );
    return { prisma, call };
  }

  it("archives, creates, then restores is refused when the restore would exceed the cap", async () => {
    process.env.SANDBOX_MAX_COMPUTERS_PER_USER = "1";
    const { prisma, call } = fixture({ archivedAt: new Date() }, 1);
    const { response } = await call();
    expect(response.status).toBe(400);
    expect(prisma.bot.update).not.toHaveBeenCalled();
  });

  it("restores normally when the user is below the cap or the computer is already live", async () => {
    process.env.SANDBOX_MAX_COMPUTERS_PER_USER = "1";
    const { prisma, call } = fixture({ archivedAt: new Date() }, 0);
    const { response } = await call();
    expect(response.status).toBe(200);
    expect(prisma.bot.update).toHaveBeenCalledWith({
      where: { id: "bot-archived" },
      data: { archivedAt: null },
    });
  });

  it("does not enforce anything when the cap is unset", async () => {
    const { prisma, call } = fixture({ archivedAt: new Date() }, 99);
    const { response } = await call();
    expect(response.status).toBe(200);
    expect(prisma.bot.update).toHaveBeenCalledOnce();
  });
});

afterEach(() => {
  delete process.env.SANDBOX_MAX_COMPUTERS_PER_USER;
});

describe("routines.update", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const routine = {
    id: "routine-1",
    botId: "bot-1",
    spaceId: "space-1",
    userId: "user-1",
    name: "Later",
    prompt: "say done",
    crons: ["@once"],
    timezone: "UTC",
    active: false,
    notify: false,
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: new Date("2026-09-01T00:00:00.000Z"),
  };

  function fixture(
    botArchived: boolean,
    archivedBeforeWrite = false,
    model: Record<string, unknown> = {},
    billing?: Pick<NonNullable<RouterDeps["billing"]>, "assertAccess">,
  ) {
    const savedRoutine = { ...routine, ...model };
    const notify = vi.fn(async () => undefined);
    const update = vi.fn(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (archivedBeforeWrite) throw Object.assign(new Error("not found"), { code: "P2025" });
        return {
          ...savedRoutine,
          ...Object.fromEntries(
            Object.entries(args.data).filter(([, value]) => value !== undefined),
          ),
        };
      },
    );
    const enqueue = vi.fn(async () => undefined);
    const prisma = {
      // Native trigger listing checks membership and reads the owned trigger rows.
      spaceMember: {
        findUnique: vi.fn(async (args: { where: { spaceId_userId: unknown } }) => {
          expect(args.where.spaceId_userId).toEqual({
            userId: actor.userId,
            spaceId: actor.spaceId,
          });
          return { id: "membership-1" };
        }),
      },
      $queryRaw: vi.fn(async (query: { sql: string }) => {
        if (query.sql.includes("/*native-event:list*/")) return [];
        // This fixture keeps its existing @once schedule when native intent is omitted.
        if (query.sql.includes("/*native-event:has-any-trigger*/")) return [{ allowed: true }];
        throw new Error("Unexpected native event SQL in Routine update fixture");
      }),
      // The routine, trigger check and thread event commit together.
      $transaction: vi.fn(
        async <T>(work: (tx: PrismaClient) => Promise<T>): Promise<T> =>
          work(prisma as unknown as PrismaClient),
      ),
      thread: { update: vi.fn(async () => ({ nextEventSeq: 2 })) },
      event: {
        create: vi.fn(async ({ data }: { data: { threadId: string; seq: number } }) => data),
      },
      spaceModelPreference: {
        findMany: vi.fn(async () => []),
        findFirst: vi.fn(async () => ({ id: "preference-1" })),
      },
      userModelCredential: {
        findMany: vi.fn(async () => [
          {
            id: "credential-1",
            provider: "openai-compatible",
            apiKey: "fake-key",
            userId: actor.userId,
          },
        ]),
      },
      routine: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async (args: { where: { bot?: { archivedAt: null } } }) =>
          botArchived && args.where.bot?.archivedAt === null ? null : savedRoutine,
        ),
        update,
      },
      run: {
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      bot: {
        findFirst: vi.fn(async () =>
          botArchived ? null : { id: "bot-1", thread: { id: "thread-1" }, computer: null },
        ),
      },
    };
    const handler = new RPCHandler(
      createRouter({
        prisma,
        billing,
        env: { sandboxProvider: "fake" },
        events: { notify },
        jobs: { enqueue, cancel: vi.fn(async () => undefined) },
      } as unknown as RouterDeps),
    );
    const call = (patch: Record<string, unknown> = {}) =>
      handler.handle(
        new Request("http://127.0.0.1/rpc/routines/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            json: {
              routineId: "routine-1",
              active: true,
              runAt: new Date(Date.now() + 60_000).toISOString(),
              ...patch,
            },
          }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    return { update, enqueue, notify, call, findFirst: prisma.routine.findFirst, prisma };
  }

  it("refuses to re-arm a routine on an archived bot without writing", async () => {
    const { update, enqueue, call } = fixture(true);
    const { response } = await call();
    expect(response.status).toBe(404);
    expect(update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("authorizes a supplied prompt but leaves provenance alone on other edits", async () => {
    const { update, call } = fixture(false, false, {
      authorizedInstructions: null,
      authorizedSites: ["old.example"],
    });
    const { response: renamed } = await call({ name: "New name", prompt: routine.prompt });
    expect(renamed.status).toBe(200);
    expect(update.mock.calls[0]?.[0].data).not.toHaveProperty("authorizedInstructions");
    expect(update.mock.calls[0]?.[0].data).not.toHaveProperty("authorizedSites");
    const prompt = "Read https://docs.example.org";
    const { response: saved } = await call({ prompt });
    expect(saved.status).toBe(200);
    expect(update.mock.calls[1]?.[0].data).toMatchObject({
      prompt,
      authorizedInstructions: prompt,
      authorizedSites: [],
    });
    const { json } = await saved.json();
    expect(json.prompt).toBe(prompt);
    expect(json).not.toHaveProperty("authorizedInstructions");
    expect(json).not.toHaveProperty("authorizedSites");
  });

  it("re-arms a routine on an active bot", async () => {
    const { update, enqueue, notify, call } = fixture(false);
    const { response } = await call();
    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "routine-1", bot: { archivedAt: null } },
        data: expect.objectContaining({ active: true }),
      }),
    );
    expect(notify).toHaveBeenCalledExactlyOnceWith("thread-1", 1);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("refuses to re-arm a routine when other members have filled the bot's quota", async () => {
    const { call, prisma, update, enqueue } = fixture(false);
    prisma.routine.count.mockResolvedValue(50);

    const { response } = await call();

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("50 active routines");
    expect(update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not re-arm when the bot is archived between the read and the write", async () => {
    const { enqueue, notify, call } = fixture(false, true);
    const { response } = await call();
    expect(response.status).toBe(404);
    expect(notify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects a Routine edit when a concurrent rearm made the skipped billing check necessary", async () => {
    const assertAccess = vi.fn(async () => undefined);
    const { update, enqueue, call, findFirst } = fixture(
      false,
      false,
      { active: true, nextRunAt: new Date(Date.now() + 60_000) },
      { assertAccess },
    );
    findFirst.mockResolvedValueOnce(routine);

    const { response } = await call({ active: undefined, runAt: undefined, name: "Renamed" });

    expect(response.status).toBe(409);
    expect(update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(assertAccess).not.toHaveBeenCalled();
  });

  const ownModel = {
    modelProvider: "openai-compatible",
    modelId: "old-model",
    thinkingLevel: "high",
  };

  it("keeps direct inbound triggers out of a group routine", async () => {
    const { call, update } = fixture(false, false, { groupScoped: true });
    const { response } = await call({ active: false, runAt: undefined, webhookEnabled: true });
    expect(response.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects enabling messaging delivery on a group-scoped routine", async () => {
    const { call, update } = fixture(false, false, {
      groupScoped: true,
      deliverToMessaging: false,
    });
    const { response } = await call({
      active: false,
      runAt: undefined,
      deliverToMessaging: true,
    });
    expect(response.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it("stamps already-finished routine runs as mirrored when deliverToMessaging is enabled", async () => {
    const { call, prisma } = fixture(false, false, { deliverToMessaging: false });
    const { response } = await call({ deliverToMessaging: true });
    expect(response.status).toBe(200);
    expect(prisma.run.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        routineId: "routine-1",
        trigger: "routine",
        status: { in: ["completed", "failed"] },
        messagingMirroredAt: null,
      },
      data: { messagingMirroredAt: expect.any(Date) },
    });
  });

  it("leaves model columns out of unrelated updates", async () => {
    const { call, update } = fixture(false, false, ownModel);
    expect((await call({ name: "Renamed" })).response.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "routine-1", bot: { archivedAt: null } } }),
    );
    const data = update.mock.calls[0]![0].data;
    for (const column of ["modelProvider", "modelId", "thinkingLevel"])
      expect(data).not.toHaveProperty(column);
  });

  it.each([
    { modelProvider: "openai-compatible", modelId: "new-model", thinkingLevel: "low" },
    { modelProvider: "openrouter" },
    { modelId: null },
  ])("rejects a model mutation without a complete connection binding: %j", async (patch) => {
    const { call, update } = fixture(false);
    expect((await call(patch)).response.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });
  it("persists a routine thinking override without introducing a model pin", async () => {
    const { call, update } = fixture(false);
    expect((await call({ thinkingLevel: "high" })).response.status).toBe(200);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ thinkingLevel: "high" }) }),
    );
    expect(update.mock.calls[0]![0].data).not.toHaveProperty("modelProvider");
  });

  it("does not bypass the archive guard with deferred model fields", async () => {
    const { call } = fixture(false, true);
    expect((await call({ thinkingLevel: "low" })).response.status).toBe(404);
  });
});

describe("threads.endCall", () => {
  function fixture(duplicateMarker?: boolean, userSpoke = true) {
    const created: { blocks?: unknown; clientNonce?: string }[] = [];
    const events: { type: string; payload: Record<string, unknown> }[] = [];
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextMessageSeq: 3, nextEventSeq: 5 }) },
      message: {
        findFirst: vi.fn().mockResolvedValue(userSpoke ? { id: "utterance-1" } : null),
        create: vi.fn(async ({ data }: { data: { blocks: unknown; clientNonce?: string } }) => {
          if (duplicateMarker) throw Object.assign(new Error("unique"), { code: "P2002" });
          created.push({ blocks: data.blocks, clientNonce: data.clientNonce });
          return { id: "message-1" };
        }),
      },
      event: vi.fn(),
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      run: {
        create: vi.fn().mockResolvedValue({ id: "run-1" }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued", startedAt: null }),
      },
    };
    tx.event = {
      create: vi.fn(async ({ data }: { data: { type: string; payload: never } }) => {
        events.push({ type: data.type, payload: data.payload });
        return { seq: 4, threadId: "thread-1" };
      }),
    } as never;
    const prisma = {
      bot: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: "bot-1", thread: { id: "thread-1" }, computer: null }),
      },
      taughtSkill: { findFirst: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => run(tx)),
    } as unknown as PrismaClient;
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const deps = {
      prisma,
      events: { notify: vi.fn().mockResolvedValue(undefined) },
      jobs: { enqueue },
      env: { sandboxProvider: "fake" },
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "space-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const handler = new RPCHandler(createRouter(deps));
    return {
      tx,
      created,
      events,
      enqueue,
      call: () =>
        handler.handle(
          new Request("http://127.0.0.1/rpc/threads/endCall", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ json: { botId: "bot-1", callId: "call-1" } }),
          }),
          { prefix: "/rpc", context: { actor } },
        ),
    };
  }

  it("closes the card and queues a call_end run", async () => {
    const { call, created, events, tx, enqueue } = fixture();
    const { response } = await call();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(created[0]?.blocks).toEqual([
      { kind: "voice_call", callId: "call-1", title: "", farewell: "" },
    ]);
    expect(created[0]?.clientNonce).toBe("call:call-1:marker");
    expect(events.map((event) => event.type)).toEqual([
      "thread.message.created",
      "thread.call.ended",
    ]);
    expect(events[1]?.payload).toMatchObject({
      callId: "call-1",
      title: "",
      messageId: "message-1",
    });
    expect(events[0]?.payload).toMatchObject({ callId: "call-1", messageId: "message-1" });
    expect(tx.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ trigger: "call_end", taskId: "task-1" }),
      }),
    );
    expect(String(tx.run.create.mock.calls[0]?.[0]?.data?.clientNonce)).toMatch(/^call:call-1:/);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("is a no-op for a late hang-up with no user call utterance", async () => {
    const { call, created, events, tx, enqueue } = fixture(false, false);
    const { response } = await call();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(tx.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          threadId: "thread-1",
          role: "user",
          clientNonce: { startsWith: "call:call-1:" },
        }),
      }),
    );
    expect(created).toEqual([]);
    expect(events).toEqual([]);
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("is a no-op when a concurrent hang-up already wrote the marker", async () => {
    const { call, created, events, tx, enqueue } = fixture(true);
    const { response } = await call();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ json: { ok: true } });
    expect(created).toEqual([]);
    expect(events).toEqual([]);
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("groups.removeArchived", () => {
  it("requires the exact archive timestamp and returns a conflict after restoration", async () => {
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "group-1" }]),
      chatGroup: {
        findUnique: vi.fn(async () => ({
          archivedAt: null,
          members: [{ botId: "bot-1" }],
          thread: { id: "thread-1" },
          artifacts: [],
        })),
        delete: vi.fn(),
      },
    };
    const deps = {
      prisma: { $transaction: (work: (client: typeof tx) => unknown) => work(tx) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: false,
    } satisfies Actor;
    const client = createRouterClient(createRouter(deps), { context: { actor } });
    const procedure = appContract.groups.removeArchived["~orpc"].inputSchema!;
    expect(procedure.safeParse({ groupId: "group-1" }).success).toBe(false);
    expect(procedure.safeParse({ groupId: "group-1", expectedArchivedAt: null }).success).toBe(
      false,
    );
    await expect(
      client.groups.removeArchived({
        groupId: "group-1",
        expectedArchivedAt: "2026-09-26T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tx.chatGroup.delete).not.toHaveBeenCalled();
  });
});

describe("groups.archive", () => {
  async function archiveGroup(archivedAt: Date | null) {
    const calls: string[] = [];
    const groupUpdate = vi.fn();
    // As in production: the run's computer is known only through its execution lease.
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-1" }]),
      chatGroup: {
        findFirst: vi.fn().mockResolvedValue({
          archivedAt,
          thread: { id: "thread-1" },
        }),
        update: groupUpdate,
      },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-1", taskId: "task-1" }]),
        updateManyAndReturn: vi
          .fn()
          .mockResolvedValue([{ id: "run-1", spaceId: "workspace-1", userId: "user-1" }]),
      },
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      attempt: { updateMany: vi.fn() },
      task: { updateMany: vi.fn() },
      routine: { updateMany: vi.fn(async () => ({ count: 0 })) },
      computerExecutionLease: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { computerId: "computer-1", botId: "bot-1", runId: "run-1", fence: 3 },
          ]),
        updateMany: vi.fn(async () => {
          calls.push("expire lease");
        }),
      },
      computer: {
        findMany: vi.fn(async ({ where }: { where: { OR?: unknown } }) =>
          where.OR
            ? [
                {
                  id: "computer-1",
                  homeKey: "home-1",
                  kind: "docker",
                  providerRef: "computer-1",
                  executionBotId: null,
                  executionRunId: null,
                },
              ]
            : [],
        ),
        updateMany: vi.fn(),
      },
      event: { deleteMany: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      computerExecutionLease: {
        updateMany: vi.fn(async () => {
          calls.push("expire lease");
        }),
      },
      computer: { updateMany: vi.fn() },
    } as unknown as PrismaClient;
    const releaseScreen = vi.fn(async () => {
      calls.push("release screen");
    });
    const execute = vi.fn(() => {
      calls.push("cancel run work");
      return [];
    });
    const deps = {
      prisma,
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
      sandbox: { releaseScreen, execute },
      jobs: { cancel: vi.fn().mockResolvedValue(undefined) },
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;

    const { response } = await new RPCHandler(createRouter(deps)).handle(
      new Request("http://127.0.0.1/rpc/groups/archive", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { groupId: "group-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { response, releaseScreen, calls, groupUpdate };
  }

  it("stops each member's run work and releases its screen before expiring the lease", async () => {
    const { response, releaseScreen, calls } = await archiveGroup(null);

    expect(response?.status).toBe(200);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ id: "computer-1" }),
      expect.objectContaining({
        botId: "bot-1",
        runId: "run-1",
        screenLeaseId: screenLeaseIdForRun({ runId: "run-1", fence: 3 }, "run-1"),
        cancelRunWork: true,
      }),
    );
    expect(calls).toEqual(["cancel run work", "release screen", "expire lease"]);
  });

  it("finishes teardown when the group is already archived and a lease is still live", async () => {
    const { response, releaseScreen, calls, groupUpdate } = await archiveGroup(
      new Date("2026-09-26T00:00:00.000Z"),
    );

    expect(response?.status).toBe(200);
    expect(groupUpdate).not.toHaveBeenCalled();
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ id: "computer-1" }),
      expect.objectContaining({
        botId: "bot-1",
        runId: "run-1",
        screenLeaseId: screenLeaseIdForRun({ runId: "run-1", fence: 3 }, "run-1"),
        cancelRunWork: true,
      }),
    );
    expect(calls).toEqual(["cancel run work", "release screen", "expire lease"]);
  });
});

describe("boards.rename", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function boardRow(ticketPrefix = "RAK") {
    return {
      id: "board-1",
      spaceId: "workspace-1",
      name: "Personal",
      ticketPrefix,
      nextNumber: 2,
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
      updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    };
  }

  function renameDeps(tickets: number, ticketPrefix = "RAK") {
    const count = vi.fn(async () => tickets);
    const update = vi.fn(async ({ data }: { data: { name?: string; ticketPrefix?: string } }) => ({
      ...boardRow(ticketPrefix),
      ...data,
      updatedAt: new Date("2026-06-02T00:00:00.000Z"),
    }));
    const prisma = {
      board: {
        findUnique: vi.fn(async () => boardRow(ticketPrefix)),
        update,
      },
      ticket: { count },
    } as unknown as PrismaClient;
    const deps = { prisma, env: { ticketBoardEnabled: true } } as unknown as RouterDeps;
    return { count, update, handler: new RPCHandler(createRouter(deps)) };
  }

  async function rename(handler: RPCHandler<never>, body: unknown) {
    const { response } = await handler.handle(
      new Request("http://127.0.0.1/rpc/boards/rename", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it("rejects a prefix change after tickets exist", async () => {
    const { count, update, handler } = renameDeps(2);
    const response = await rename(handler, { ticketPrefix: "OPS" });
    expect(response?.status).toBe(400);
    await expect(response?.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: "Cannot change the ticket prefix once tickets exist.",
      }),
    });
    expect(count).toHaveBeenCalledWith({
      where: { boardId: "board-1", spaceId: "workspace-1" },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("renames the board without changing the prefix", async () => {
    const { count, update, handler } = renameDeps(2);
    const response = await rename(handler, { name: "Launch" });
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      json: expect.objectContaining({ name: "Launch", ticketPrefix: "RAK" }),
    });
    expect(count).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: "board-1" },
      data: { name: "Launch" },
    });
  });
});

describe("export.bot", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function homeWith(files: Record<string, string | Uint8Array>) {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-export-"));
    roots.push(root);
    const home = new LocalAgentHomeStore(root);
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(home.pathFor("home-1"), file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    return home;
  }

  async function exportFiles(scope: "team" | "dedicated", home: LocalAgentHomeStore) {
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          name: "Writer",
          title: "",
          description: "",
          instructions: "",
          thread: { id: "thread-1" },
          computer: { id: "computer-1", scope, homeKey: "home-1" },
        }),
      },
      memoryDocument: { findMany: vi.fn().mockResolvedValue([]) },
      routine: { findMany: vi.fn().mockResolvedValue([]) },
      message: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      home,
      env: {
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "docker",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const client = createRouterClient(createRouter(deps), { context: { actor } as never });
    const manifest = await client.export.bot({ botId: "bot-1" });
    return manifest.files.sort((a, b) => a.path.localeCompare(b.path));
  }

  it("exports only the bot's own folder from a Team Computer", async () => {
    const home = await homeWith({
      "bots/bot-1/notes/result.txt": "mine",
      "bots/bot-1/project/.gitignore": "dist",
      "bots/bot-1/.cache/pip/wheel": "cache",
      "bots/bot-10/notes.txt": "prefix-sharing bot",
      "bots/bot-2/private.txt": "other bot",
      "shared/handoff.txt": "shared",
      ".cache/fontconfig/cache-1": Uint8Array.from([0, 159, 146, 150]),
      ".browser-profiles/chromium-bot-1/Cookies": "session",
    });
    const own = path.join(home.pathFor("home-1"), "bots/bot-1");
    await symlink("../bot-2", path.join(own, "peer-dir"));
    await symlink("../bot-2/private.txt", path.join(own, "peer-file"));
    await symlink("../../shared", path.join(own, "shared-link"));
    await symlink(".cache/pip/wheel", path.join(own, "wheel.txt"));

    expect(await exportFiles("team", home)).toEqual([
      { path: "notes/result.txt", content: "mine" },
      { path: "project/.gitignore", content: "dist" },
    ]);
  });

  it.each(["team", "dedicated"] as const)(
    "exports the bot's isolated project on a %s Computer",
    async (scope) => {
      const desktopFile = scope === "team" ? "bots/bot-1/result.bin" : "result.bin";
      const home = await homeWith({ [desktopFile]: "desktop" });
      const projects = path.join(roots[roots.length - 1]!, "project-workspaces", "home-1");
      for (const owner of ["bot-1", "bot-2"]) {
        await home.ensureHomeDirectory("home-1", owner);
        await writeFile(
          path.join(projects, owner, "result.bin"),
          owner === "bot-1" ? Buffer.from([0xff]) : "peer",
        );
      }
      await writeFile(path.join(projects, "bot-1/.state"), "hidden");
      expect(await exportFiles(scope, home)).toEqual([
        { path: "project://result.bin", content: "/w==", encoding: "base64" },
        { path: "result.bin", content: "desktop" },
      ]);
    },
  );

  it("keeps the bot's files that another bot links to", async () => {
    const home = await homeWith({
      "bots/bot-1/attachments/photo.bin": Uint8Array.from([0, 255]),
      "bots/bot-00/notes.txt": "other bot",
    });
    await symlink("../bot-1/attachments", path.join(home.pathFor("home-1"), "bots/bot-00/grab"));

    expect((await exportFiles("team", home)).map((file) => file.path)).toEqual([
      "attachments/photo.bin",
    ]);
  });

  it("exports nothing when the bot's Team Computer folder is a link", async () => {
    const home = await homeWith({ "bots/bot-2/private.txt": "other bot" });
    await symlink("bot-2", path.join(home.pathFor("home-1"), "bots/bot-1"));

    expect(await exportFiles("team", home)).toEqual([]);
  });

  it("skips machine state at the root of a Private Computer home", async () => {
    const home = await homeWith({
      "notes/result.txt": "mine",
      "project/.gitignore": "dist",
      ".cache/fontconfig/cache-1": Uint8Array.from([0, 159, 146, 150]),
      ".config/mimeapps.list": "[Default Applications]",
      ".browser-profiles/chromium/Cookies": "session",
      ".bash_history": "history",
    });
    const root = home.pathFor("home-1");
    await symlink(".bash_history", path.join(root, "history.txt"));
    await symlink(".config/mimeapps.list", path.join(root, "notes/mimeapps.list"));
    await symlink(".gitignore", path.join(root, "project/ignore.txt"));

    expect((await exportFiles("dedicated", home)).map((file) => file.path)).toEqual([
      "notes/result.txt",
      "project/.gitignore",
      "project/ignore.txt",
    ]);
  });

  it("keeps binary and byte-order-marked files byte-exact", async () => {
    const binary = Uint8Array.from([0, 255, 137, 80, 78, 71, 13, 10, 26, 10, 192, 128]);
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hello")]);
    const home = await homeWith({ "image.png": binary, "bom.txt": bom, "plain.txt": "שלום ✎" });

    const files = await exportFiles("dedicated", home);
    expect(files).toEqual([
      { path: "bom.txt", content: "\uFEFFhello" },
      { path: "image.png", content: Buffer.from(binary).toString("base64"), encoding: "base64" },
      { path: "plain.txt", content: "שלום ✎" },
    ]);
    expect(new TextEncoder().encode(files[0]!.content)).toEqual(bom);
  });
});

describe("link favicons", () => {
  function faviconClient(actor: Actor | null) {
    const favicon = vi.fn().mockResolvedValue({ icon: "data:image/png;base64,AAAA" });
    const deps = {
      prisma: {} as PrismaClient,
      favicons: { favicon },
      env: { webOrigin: "http://127.0.0.1:5173", screenProxySecret: "fake-test-secret" },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const client = createRouterClient(createRouter(deps), { context: { actor } });
    return { client, favicon };
  }

  const reader = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: false,
  } satisfies Actor;

  it("answers a signed-in reader with the resolved icon for an origin", async () => {
    const { client, favicon } = faviconClient(reader);
    await expect(client.links.favicon({ origin: "https://x.com" })).resolves.toEqual({
      icon: "data:image/png;base64,AAAA",
    });
    expect(favicon).toHaveBeenCalledWith("https://x.com");
  });

  it("passes a busy answer through so the client can ask again", async () => {
    const { client, favicon } = faviconClient(reader);
    favicon.mockResolvedValue({ icon: null, retry: true });
    await expect(client.links.favicon({ origin: "https://x.com" })).resolves.toEqual({
      icon: null,
      retry: true,
    });
  });

  it("accepts the longest origin a host name allows and nothing longer", async () => {
    const { client, favicon } = faviconClient(reader);
    // 253 characters: three 63-character labels and one 61-character label.
    const host = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    expect(host).toHaveLength(253);
    const longest = `https://${host}:65535`;
    await expect(client.links.favicon({ origin: longest })).resolves.toBeDefined();
    expect(favicon).toHaveBeenCalledWith(longest);
    await expect(client.links.favicon({ origin: `${longest}0` })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("refuses a request without a session before resolving anything", async () => {
    const { client, favicon } = faviconClient(null);
    await expect(client.links.favicon({ origin: "https://x.com" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(favicon).not.toHaveBeenCalled();
  });
});

describe("Routine list Native query batching", () => {
  it("reads all Native metadata once for an existing list with no Native triggers", async () => {
    const actor = {
      userId: "owner",
      spaceId: "space",
      email: "synthetic@example.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: `routine-${index}`,
      botId: "bot",
      userId: actor.userId,
      spaceId: actor.spaceId,
      name: "Synthetic",
      prompt: "Synthetic prompt",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: false,
      webhookEnabled: false,
      githubEnabled: false,
      messageProvider: null,
      modelProvider: null,
      modelId: null,
      thinkingLevel: null,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: new Date(),
    }));
    const findMany = vi.fn(async () => rows);
    const query = vi.fn(async () => rows.map((row) => ({ ownedRoutineId: row.id, id: null })));
    const prisma = {
      bot: { findFirst: vi.fn(async () => ({ id: "bot", thread: null, computer: null })) },
      routine: { findMany },
      $queryRaw: query,
    };
    const client = createRouterClient(
      createRouter({ prisma, env: { sandboxProvider: "fake" } } as unknown as RouterDeps),
      { context: { actor } as never },
    );
    const routines = await client.routines.list({ botId: "bot" });
    expect(findMany).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledOnce();
    expect(routines).toHaveLength(20);
    expect(routines.every((routine) => routine.nativeTriggers?.length === 0)).toBe(true);
  });
});

describe("saved model catalog checks", () => {
  const actor = {
    spaceId: "space-one",
    userId: "user-one",
    email: "user@example.test",
    isDeploymentOwner: false,
  } satisfies Actor;
  const savedInput = { provider: "openai", credentialId: "stored-model", expectedRevision: 7 };
  const storedKey = "fixture-credential-value";

  const bundled = listPiCatalog()
    .filter((m) => m.provider === "openai")
    .map(({ id }) => id);
  const inferenceModelId = listPiCatalog().find(
    (entry) => entry.provider === "openai" && entry.inferenceProbe,
  )!.id;

  function fixture(modelLiveCatalogEnabled = false, provider = savedInput.provider) {
    const selections = new ProviderCatalogSelections("fixture-deployment-key");
    const owner = {
      id: savedInput.credentialId,
      provider,
      userId: actor.userId,
    };
    const state = {
      modelId: bundled[0]!,
      proof: undefined as ReturnType<typeof selections.sign> | undefined,
      revision: 7,
      ciphertext: "fixture-sealed-key",
      allowed: true,
      authorizationUnavailable: false,
      secretId: "fixture-secret",
      plaintext: storedKey,
    };
    const probe = vi.fn().mockResolvedValue(["example-chat"]);
    const inference = vi.fn().mockResolvedValue("accepted");
    const readDirectory = vi
      .fn<NonNullable<RouterDeps["codexCatalog"]>["read"]>()
      .mockResolvedValue(undefined);
    const refreshExpiredModelCredential = vi.fn();
    const findCredential = vi.fn(async ({ where }) =>
      where.id === savedInput.credentialId &&
      where.userId === actor.userId &&
      where.provider === provider &&
      (where.connectionRevision === undefined || where.connectionRevision === state.revision) &&
      (where.secretId === undefined || where.secretId === state.secretId)
        ? {
            ...owner,
            secretId: state.secretId,
            connectionRevision: state.revision,
            providerCatalogSelection: state.proof,
          }
        : null,
    );
    const findSecret = vi.fn(async ({ where }) =>
      where.id === state.secretId &&
      where.userId === actor.userId &&
      where.spaceId === null &&
      (where.ciphertext === undefined || where.ciphertext === state.ciphertext)
        ? { id: where.id, ciphertext: state.ciphertext }
        : null,
    );
    const load = vi.fn(async () => state.plaintext);
    const findCredentials = vi.fn(async ({ where }) =>
      where.userId === actor.userId
        ? [
            {
              id: savedInput.credentialId,
              provider,
              label: "Fixture connection",
              preferences: [{ modelId: state.modelId, isDefault: true }],
              providerCatalogSelection: state.proof,
              userId: actor.userId,
              secretId: state.secretId,
              connectionRevision: state.revision,
            },
          ]
        : [],
    );
    const findSecrets = vi.fn(async ({ where }) =>
      where.userId === actor.userId &&
      where.spaceId === null &&
      where.id.in.includes(state.secretId)
        ? [{ id: state.secretId, ciphertext: state.ciphertext }]
        : [],
    );
    const handler = new RPCHandler(
      createRouter({
        prisma: {
          userModelCredential: { findFirst: findCredential, findMany: findCredentials },
          secret: { findFirst: findSecret, findMany: findSecrets },
        },
        secrets: { load },
        catalogProbe: probe,
        codexCatalog: { read: readDirectory },
        modelInferenceProbe: inference,
        refreshExpiredModelCredential,
        providerCatalogSelections: selections,
        env: {
          defaultProvider: "fake",
          defaultModel: "fixture",
          sandboxProvider: "fake",
          agentRuntime: "pi",
          modelLiveCatalogEnabled,
        },
      } as unknown as RouterDeps),
    );
    async function request(
      method: string,
      input: unknown,
      currentActor: Actor,
      signal?: AbortSignal,
    ) {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/models/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        {
          prefix: "/rpc",
          context: {
            actor: currentActor,
            signal,
            stillAuthorized: async () => {
              if (state.authorizationUnavailable)
                throw new Error("Fixture membership lookup failed");
              return state.allowed;
            },
          },
        },
      );
      if (!response) throw new Error("Expected a catalog response");
      return { status: response.status, body: await response.json() };
    }
    const call = (input: unknown, currentActor = actor, signal?: AbortSignal) =>
      request("probeCatalog", input, currentActor, signal);
    const infer = (input: unknown, currentActor = actor, signal?: AbortSignal) =>
      request("probeInference", input, currentActor, signal);
    const connect = (input: unknown) => request("connect", input, actor);
    const credentials = async (currentActor = actor, includeProviderCatalog = true) =>
      (await request("credentials", { includeProviderCatalog }, currentActor)).body.json;

    const confirm = (modelId: string) => {
      state.modelId = modelId;
      state.proof = selections.sign(owner, { kind: "api_key", key: storedKey }, [modelId]);
    };
    return {
      state,
      call,
      infer,
      connect,
      inference,
      readDirectory,
      refreshExpiredModelCredential,
      credentials,
      botChoices: async () =>
        (await request("credentials", { includeBotModels: true }, actor)).body.json[0],
      findSecret,
      load,
      probe,
      confirm,
    };
  }

  const codexProbe = { ...savedInput, provider: "openai-codex", modelId: "gpt-6.2-astra" };
  const codexAuth = {
    access: "fixture-stored-access",
    refresh: "fixture-stored-refresh",
    accountId: "fixture-stored-account",
  };

  function codexFixture(expires = Date.now() + 60_000, modelLiveCatalogEnabled = false) {
    const result = fixture(modelLiveCatalogEnabled, codexProbe.provider);
    result.state.modelId = codexProbe.modelId;
    result.state.plaintext = serializeModelSecret({
      kind: "oauth",
      credential: { type: "oauth", ...codexAuth, expires },
    });
    return result;
  }

  const directoryProbe = { ...codexProbe, modelId: "fixture-subscription-chat" };
  const catalogRow = (slug: string) => ({
    slug,
    supportsImages: false,
    supportsFastTier: false,
    reasoningEfforts: [],
  });
  const codexBundled = listPiCatalog()
    .filter(({ provider }) => provider === codexProbe.provider)
    .map(({ id }) => catalogRow(id));
  const codexDirectory = [...codexBundled, catalogRow(directoryProbe.modelId)];

  it("returns only models observed on the Bot picker connection, including a replacement for its saved model", async () => {
    const { botChoices, state, readDirectory, inference } = codexFixture(undefined, true);
    state.modelId = "gpt-6.2-sol";
    readDirectory.mockResolvedValue([catalogRow("gpt-6.2-astra")]);
    expect(await botChoices()).toMatchObject({
      modelId: state.modelId,
      botModelIds: ["gpt-6.2-astra"],
    });
    readDirectory.mockResolvedValue(undefined);
    expect(await botChoices()).toMatchObject({ modelId: state.modelId, botModelIds: null });
    readDirectory.mockResolvedValue([]);
    expect(await botChoices()).toMatchObject({ botModelIds: [] });
    expect(inference).not.toHaveBeenCalled();
  });

  it("offers no new subscription choices or retry when live discovery is disabled", async () => {
    const { botChoices, state, readDirectory } = codexFixture();
    expect(await botChoices()).toMatchObject({ modelId: state.modelId, botModelIds: [] });
    expect(readDirectory).not.toHaveBeenCalled();
  });

  it("offers and checks a new model only on the selected subscription's trusted directory", async () => {
    const { credentials, infer, inference, readDirectory, state } = codexFixture(undefined, true);
    readDirectory.mockResolvedValue(codexDirectory);
    const connection = (await credentials())[0];
    expect(connection.connectionCatalogModels).toEqual([
      expect.objectContaining({ id: directoryProbe.modelId, auth: "oauth", inferenceProbe: true }),
    ]);
    expect(connection).not.toHaveProperty("plaintext");
    expect(inference).not.toHaveBeenCalled();
    readDirectory.mockClear();

    expect(await infer(directoryProbe)).toEqual({
      status: 200,
      body: { json: { status: "accepted" } },
    });
    expect(readDirectory).toHaveBeenCalledExactlyOnceWith(
      actor.userId,
      {
        accountId: codexAuth.accountId,
        accessToken: expect.any(Function),
        bearerDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        connection: {
          secretId: state.secretId,
          connectionRevision: state.revision,
        },
      },
      {
        connection: { secretId: state.secretId, connectionRevision: state.revision },
        freshOnly: true,
        onFailure: expect.any(Function),
      },
    );
    expect(await readDirectory.mock.calls[0]?.[1].accessToken()).toBe(codexAuth.access);
    expect(inference).toHaveBeenCalledExactlyOnceWith(
      {
        provider: directoryProbe.provider,
        modelId: directoryProbe.modelId,
        codex: {
          accessToken: codexAuth.access,
          accountId: codexAuth.accountId,
          directoryModel: true,
        },
      },
      { signal: undefined },
    );
  });

  it.each([
    ["missing", codexBundled],
    ["untrusted", [catalogRow(directoryProbe.modelId)]],
    ["unavailable", undefined],
  ] as const)("does not infer on a %s directory model retained in settings", async (_, models) => {
    const { credentials, infer, inference, readDirectory, state } = codexFixture(undefined, true);
    state.modelId = directoryProbe.modelId;
    readDirectory.mockResolvedValue(models ? [...models] : undefined);
    const connection = (await credentials())[0];
    expect(connection.connectionCatalogModels).toEqual([
      expect.objectContaining({ id: directoryProbe.modelId }),
    ]);
    expect(connection.connectionCatalogModels[0]).not.toHaveProperty("inferenceProbe");
    expect(await infer(directoryProbe)).toEqual({
      status: 200,
      body: { json: { status: "unavailable" } },
    });
    expect(inference).not.toHaveBeenCalled();
  });

  it.each(["auth", "rate", "timeout"] as const)(
    "returns a confirmed directory %s result without sending an inference request",
    async (failure) => {
      const { infer, inference, readDirectory } = codexFixture(undefined, true);
      readDirectory.mockImplementationOnce(async (_userId, _account, options) => {
        options?.onFailure?.(failure);
        return undefined;
      });
      expect(await infer(directoryProbe)).toEqual({
        status: 200,
        body: { json: { status: failure } },
      });
      expect(inference).not.toHaveBeenCalled();
    },
  );

  it("rejects unsupported routes and unowned requests before using the subscription directory", async () => {
    const enabled = codexFixture(undefined, true);
    const disabled = codexFixture();
    const unavailable = { status: 200, body: { json: { status: "unavailable" } } };
    expect(await disabled.infer(directoryProbe)).toEqual(unavailable);
    expect(await enabled.infer({ ...directoryProbe, apiKey: "fixture-draft-key" })).toEqual(
      unavailable,
    );
    expect(await enabled.infer({ ...directoryProbe, modelId: "fixture-image-model" })).toEqual(
      unavailable,
    );
    expect(
      (await enabled.infer(directoryProbe, { ...actor, userId: "another-fixture-user" })).status,
    ).toBe(404);
    expect((await enabled.infer({ ...directoryProbe, expectedRevision: 6 })).status).toBe(409);
    expect(disabled.readDirectory).not.toHaveBeenCalled();
    expect(enabled.readDirectory).not.toHaveBeenCalled();
    expect(disabled.inference).not.toHaveBeenCalled();
    expect(enabled.inference).not.toHaveBeenCalled();
  });

  it.each(["credential", "membership"] as const)(
    "does not dispatch a directory-model check after its %s changes during the lookup",
    async (change) => {
      const { infer, inference, readDirectory, state } = codexFixture(undefined, true);
      readDirectory.mockImplementationOnce(async () => {
        if (change === "credential") state.revision += 1;
        else state.allowed = false;
        return codexDirectory;
      });
      expect((await infer(directoryProbe)).status).toBe(change === "credential" ? 409 : 403);
      expect(inference).not.toHaveBeenCalled();
    },
  );

  it("refreshes an expired bearer before dispatching a directory-model check", async () => {
    const startedAt = Date.now();
    const expires = startedAt + 60_000;
    const { infer, inference, readDirectory, refreshExpiredModelCredential, state } = codexFixture(
      expires,
      true,
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    try {
      readDirectory.mockImplementationOnce(async () => {
        now.mockReturnValue(expires);
        return codexDirectory;
      });
      expect(await infer(directoryProbe)).toEqual({
        status: 200,
        body: { json: { status: "unavailable" } },
      });
      expect(refreshExpiredModelCredential).toHaveBeenCalledExactlyOnceWith(
        actor,
        state.secretId,
        directoryProbe.provider,
      );
      expect(inference).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("checks the exact model with the owned subscription and never accepts a draft credential", async () => {
    const { infer, inference, state } = codexFixture();
    const unavailable = { status: 200, body: { json: { status: "unavailable" } } };
    expect(await infer({ ...codexProbe, apiKey: "fixture-draft-key" })).toEqual(unavailable);
    expect(await infer({ ...codexProbe, modelId: "gpt-6.2-terra" })).toEqual(unavailable);
    expect((await infer(codexProbe, { ...actor, userId: "another-fixture-user" })).status).toBe(
      404,
    );
    expect((await infer({ ...codexProbe, expectedRevision: 6 })).status).toBe(409);
    expect(inference).not.toHaveBeenCalled();
    expect(await infer(codexProbe)).toEqual({
      status: 200,
      body: { json: { status: "accepted" } },
    });
    expect(inference).toHaveBeenCalledExactlyOnceWith(
      {
        provider: codexProbe.provider,
        modelId: codexProbe.modelId,
        codex: { accessToken: codexAuth.access, accountId: codexAuth.accountId },
      },
      { signal: undefined },
    );
    inference.mockImplementationOnce(async () => {
      state.ciphertext = "fixture-rotated-ciphertext";
      return "accepted";
    });
    expect((await infer(codexProbe)).status).toBe(409);
  });

  it("uses normal locked refresh for an expired subscription and reports no inference result", async () => {
    const { infer, inference, refreshExpiredModelCredential, state } = codexFixture(1);
    expect(await infer(codexProbe)).toEqual({
      status: 200,
      body: { json: { status: "unavailable" } },
    });
    expect(refreshExpiredModelCredential).toHaveBeenCalledExactlyOnceWith(
      actor,
      state.secretId,
      codexProbe.provider,
    );
    expect(inference).not.toHaveBeenCalled();
  });

  it.each(["before", "after"] as const)(
    "rejects a connection changed during the secret read %s the subscription check",
    async (timing) => {
      const { infer, inference, load, state } = codexFixture();
      const rotateOnSecretRead = async () => {
        state.revision += 1;
        return state.plaintext;
      };
      if (timing === "before") {
        load.mockResolvedValueOnce(state.plaintext).mockImplementationOnce(rotateOnSecretRead);
      } else {
        inference.mockImplementationOnce(async () => {
          load.mockImplementationOnce(rotateOnSecretRead);
          return "accepted";
        });
      }

      expect((await infer(codexProbe)).status).toBe(409);
      expect(inference).toHaveBeenCalledTimes(timing === "before" ? 0 : 1);
    },
  );

  it("runs inference only on explicit draft and owned saved-key requests", async () => {
    const { call, infer, inference, probe } = fixture();
    const modelId = inferenceModelId;
    const draft = { provider: "openai", modelId, apiKey: "fixture-draft-key" };
    await call(savedInput);
    expect(inference).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledOnce();
    expect(await infer(draft)).toEqual({ status: 200, body: { json: { status: "accepted" } } });
    expect(await infer({ ...savedInput, modelId })).toEqual({
      status: 200,
      body: { json: { status: "accepted" } },
    });
    expect(inference.mock.calls.map(([input]) => input)).toEqual([
      draft,
      { provider: savedInput.provider, modelId, apiKey: storedKey },
    ]);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("fences ownership, credential revision, and unsupported targets before inference", async () => {
    const { infer, inference } = fixture();
    const modelId = inferenceModelId;
    const input = { ...savedInput, modelId };
    expect((await infer(input, { ...actor, userId: "another-fixture-owner" })).status).toBe(404);
    expect((await infer({ ...input, expectedRevision: 6 })).status).toBe(409);
    expect((await infer({ ...input, modelId: "gpt-fixture-embedding" })).body.json).toEqual({
      status: "unavailable",
    });
    expect(inference).not.toHaveBeenCalled();
  });

  it.each([
    ["xai", "grok-4.7"],
    ["kimi-coding", "k3-256k"],
    ["minimax", "MiniMax-M3"],
    ["fireworks", "accounts/fireworks/models/ember-1"],
    ["vercel-ai-gateway", "anthropic/claude-haiku-4.5"],
  ])("only probes the saved %s connection when it owns an API key", async (provider, modelId) => {
    const { infer, inference, probe, state } = fixture(false, provider);
    const request = { ...savedInput, provider, modelId };
    state.plaintext = serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: "fixture-oauth",
        refresh: "fixture-refresh",
        expires: 0,
      },
    });
    expect((await infer(request)).status).toBe(400);
    expect(inference).not.toHaveBeenCalled();
    state.plaintext = storedKey;
    expect(await infer(request)).toEqual({ status: 200, body: { json: { status: "accepted" } } });
    expect(inference).toHaveBeenCalledExactlyOnceWith(
      {
        provider: request.provider,
        modelId: request.modelId,
        apiKey: storedKey,
      },
      expect.anything(),
    );
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ["openai", "gpt-fixture-signed-choice"],
    ["xai", "grok-fixture-signed-choice"],
    ["deepseek", "deepseek-fixture-signed-choice"],
    ["groq", "fixture-vendor/chat-signed-choice"],
    ["anthropic", "claude-fixture-signed-choice"],
  ])(
    "tests a signed %s choice without refreshing the catalog or accepting an unbound ID",
    async (provider, modelId) => {
      const { confirm, credentials, infer, inference, probe } = fixture(false, provider);
      const draft = { provider, modelId, apiKey: storedKey };
      const target = { ...savedInput, provider, modelId };
      expect((await infer(draft)).body.json).toEqual({ status: "unavailable" });
      expect(await infer(target)).toEqual({
        status: 200,
        body: { json: { status: "unavailable" } },
      });
      expect(inference).not.toHaveBeenCalled();
      confirm(modelId);
      expect((await credentials(actor, false))[0]).toMatchObject({
        providerCatalogInferenceProbe: "saved",
        savedProviderCatalogModelIds: [modelId],
      });
      expect((await infer(target)).body.json).toEqual({ status: "accepted" });
      expect(inference).toHaveBeenCalledExactlyOnceWith(
        { ...draft, providerCatalogModel: true },
        expect.any(Object),
      );
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["openai", "gpt-fixture-dynamic-choice"],
    ["xai", "grok-fixture-dynamic-choice"],
    ["deepseek", "deepseek-fixture-dynamic-choice"],
    ["groq", "fixture-vendor/chat-dynamic-choice"],
    ["anthropic", "claude-fixture-dynamic-choice"],
  ])(
    "checks a replacement %s key's own catalog before sending inference",
    async (provider, modelId) => {
      const { confirm, infer, inference, probe, credentials } = fixture(true, provider);
      const providerModels = listPiCatalog()
        .filter((entry) => entry.provider === provider)
        .map(({ id }) => id);
      const apiKey = "fixture-new-key";
      const input = { ...savedInput, provider, modelId, apiKey };
      confirm(modelId);
      expect((await credentials(actor, false))[0]).toMatchObject({
        providerCatalogInferenceProbe: "replacement",
      });
      probe.mockResolvedValueOnce(providerModels);
      expect(await infer(input)).toEqual({ status: 200, body: { json: { status: "model" } } });
      expect(probe.mock.calls[0]?.[0]).toMatchObject({ apiKey });
      expect(inference).not.toHaveBeenCalled();

      const qualified = "fixture-qualified-key";
      probe.mockResolvedValueOnce([...providerModels, modelId]);
      expect((await infer({ ...input, apiKey: qualified })).body.json).toEqual({
        status: "accepted",
      });
      expect(inference).toHaveBeenCalledExactlyOnceWith(
        { provider: input.provider, modelId, apiKey: qualified, providerCatalogModel: true },
        expect.any(Object),
      );
    },
  );

  it("refuses the old target when a dynamic connection's key changes in place during a replacement test", async () => {
    const { connect, inference, probe, state } = fixture(true);
    const modelId = "gpt-fixture-dynamic-choice";
    const newKey = "fixture-replacement-key";
    probe.mockResolvedValueOnce([...bundled, modelId]);
    inference.mockImplementationOnce(async () => {
      state.plaintext = "fixture-concurrent-external-key";
      return "accepted";
    });
    const result = await connect({ ...savedInput, modelId, apiKey: newKey, verifyInference: true });
    expect(result.status).toBe(409);
    expect(inference).toHaveBeenCalledExactlyOnceWith(
      { provider: savedInput.provider, modelId, apiKey: newKey, providerCatalogModel: true },
      expect.any(Object),
    );
  });

  it("does not start inference if the saved key changes during directory confirmation", async () => {
    const { confirm, infer, inference, probe, state } = fixture(true);
    const modelId = "gpt-fixture-dynamic-choice";
    confirm(modelId);
    probe.mockImplementationOnce(async () => {
      state.plaintext = "fixture-concurrently-rotated-model-key";
      return [...bundled, modelId];
    });
    const result = await infer({ ...savedInput, modelId, apiKey: "fixture-candidate-key" });
    expect(result.status).toBe(409);
    expect(probe).toHaveBeenCalledOnce();
    expect(inference).not.toHaveBeenCalled();
  });

  it.each([
    [401, "auth"],
    [429, "rate"],
    [502, "unavailable"],
  ] as const)(
    "reports directory HTTP %i without probing or storing the replacement key",
    async (http, status) => {
      const { confirm, connect, credentials, infer, inference, probe } = fixture(true);
      const modelId = "gpt-fixture-saved";
      const input = { ...savedInput, modelId, apiKey: "fixture-candidate-key" };
      confirm(modelId);
      const directoryFetch = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ error: { message: input.apiKey } }), { status: http }),
      );
      probe.mockImplementation((request, _fetch, signal) =>
        probeCatalogProviderModels(request, directoryFetch, signal),
      );
      const before = await credentials(actor, false);
      expect(await infer(input)).toEqual({ status: 200, body: { json: { status } } });
      const save = await connect({ ...input, verifyInference: true });
      expect(save).toMatchObject({
        status: 400,
        body: { json: { data: { inferenceStatus: status } } },
      });
      expect(JSON.stringify(save.body)).not.toContain(input.apiKey);
      expect(directoryFetch).toHaveBeenCalledTimes(2);
      expect(inference).not.toHaveBeenCalled();
      expect(await credentials(actor, false)).toEqual(before);
      directoryFetch.mockResolvedValueOnce(
        Response.json({ data: [...bundled, modelId].map((id) => ({ id })) }),
      );
      expect(await infer(input)).toEqual({ status: 200, body: { json: { status: "accepted" } } });
      expect(directoryFetch).toHaveBeenCalledTimes(3);
      expect(inference).toHaveBeenCalledTimes(1);
    },
  );

  it("discards inference outcomes after a key rotation or revoked membership", async () => {
    const { infer, inference, state } = fixture();
    const modelId = inferenceModelId;
    inference.mockImplementationOnce(async () => {
      state.plaintext = "fixture-key-replaced-in-place";
      return "accepted";
    });
    const rotated = await infer({ ...savedInput, modelId });
    expect(rotated.status).toBe(409);
    expect(JSON.stringify(rotated)).not.toContain(state.plaintext);
    inference.mockImplementationOnce(async () => {
      state.allowed = false;
      return "accepted";
    });
    const revoked = await infer({ ...savedInput, modelId });
    expect(revoked.status).toBe(403);
    expect(inference).toHaveBeenCalledTimes(2);
  });

  it("lists supported trusted IDs on an owned credential and shares a warm result", async () => {
    const { credentials, probe } = fixture(true);
    probe.mockResolvedValue([
      ...bundled,
      "gpt-fixture-new-model",
      "gpt-fixture-embedding",
      "gpt-live-1",
      "fixture-unregistered-chat",
      `gpt-${storedKey}`,
    ]);
    expect((await credentials(actor, false))[0]).not.toHaveProperty("providerListedModelIds");
    expect(probe).not.toHaveBeenCalled();
    const result = await credentials();
    expect(result).toMatchObject([
      {
        id: savedInput.credentialId,
        connectionRevision: 7,
        providerListedModelIds: expect.arrayContaining([bundled[0], "gpt-fixture-new-model"]),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("fixture-unregistered-chat");
    expect(JSON.stringify(result)).not.toContain("gpt-fixture-embedding");
    expect(JSON.stringify(result)).not.toContain("gpt-live-1");
    expect(JSON.stringify(result)).not.toContain(storedKey);
    expect(await credentials({ ...actor, spaceId: "space-two" })).toEqual(result);
    expect(await credentials({ ...actor, userId: "other-user" })).toEqual([]);
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      { provider: "openai", apiKey: storedKey },
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("retains the confirmed ID when a trusted directory no longer lists it", async () => {
    const { credentials, probe, confirm } = fixture(true);
    const modelId = "gpt-fixture-saved";
    confirm(modelId);
    probe.mockResolvedValue(bundled);
    expect((await credentials())[0]).toMatchObject({
      modelId,
      savedProviderCatalogModelIds: [modelId],
      savedModelDirectory: { notListed: true },
    });
    expect((await credentials(actor, false))[0]).not.toHaveProperty("savedModelDirectory");
  });

  it("recognizes a saved Claude 4.5 alias from its listed snapshot", async () => {
    const provider = "anthropic";
    const { credentials, state, probe, call } = fixture(true, provider);
    const alias = "claude-haiku-4-5";
    const snapshot = "claude-haiku-4-5-20251001";
    const models = listPiCatalog()
      .filter((entry) => entry.provider === provider && !entry.id.endsWith("-4-5"))
      .map(({ id }) => id);
    expect(models).toContain(snapshot);
    state.modelId = alias;
    probe.mockResolvedValue(models);

    const [saved] = await credentials();
    expect(saved).toMatchObject({
      modelId: alias,
      providerListedModelIds: expect.arrayContaining([snapshot, alias]),
    });
    expect(saved).not.toHaveProperty("savedModelDirectory");
    expect(await call({ ...savedInput, provider })).toMatchObject({
      status: 200,
      body: { json: { catalogUpdated: true, models: expect.arrayContaining([snapshot, alias]) } },
    });
  });

  it("requires new confirmation after the stored key changes without proving retirement", async () => {
    const { credentials, state, probe, confirm } = fixture(true);
    const modelId = "gpt-fixture-saved";
    confirm(modelId);
    probe.mockResolvedValue([...bundled, modelId]);
    expect((await credentials())[0]).not.toHaveProperty("savedModelDirectory");
    state.plaintext = "fixture-rotated-credential-value";
    probe.mockRejectedValue(new Error("Directory is temporarily unavailable"));
    const [saved] = await credentials();
    expect(saved).toMatchObject({ modelId, savedModelDirectory: { confirmationRequired: true } });
    expect(saved).not.toHaveProperty("providerListedModelIds");
    expect(saved).not.toHaveProperty("savedProviderCatalogModelIds");
    expect(saved.savedModelDirectory).not.toHaveProperty("notListed");
  });

  it("refreshes trusted saved-key status from an explicit check without a second probe", async () => {
    const { credentials, state, probe, confirm, call } = fixture(true);
    const modelId = "gpt-fixture-saved";
    confirm(modelId);
    state.plaintext = "fixture-rotated-credential-value";
    probe.mockResolvedValueOnce(bundled).mockResolvedValueOnce([...bundled, modelId]);
    expect((await credentials())[0]?.savedModelDirectory).toEqual({
      confirmationRequired: true,
      notListed: true,
    });
    expect(await call(savedInput)).toMatchObject({
      status: 200,
      body: { json: { catalogUpdated: true } },
    });
    expect((await credentials())[0]?.savedModelDirectory).toEqual({ confirmationRequired: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("discards a manual observation when the key changes in place during the check", async () => {
    const { call, state, probe, credentials } = fixture(true);
    probe.mockImplementationOnce(async () => {
      state.plaintext = "fixture-rotated-credential-value";
      return bundled;
    });
    expect((await call(savedInput)).status).toBe(409);
    probe.mockResolvedValueOnce([...bundled, "gpt-fixture-new-key-only"]);
    expect((await credentials())[0]?.providerListedModelIds).toContain("gpt-fixture-new-key-only");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps a retained choice visible when automatic confirmation is disabled", async () => {
    const { credentials, state, probe, confirm } = fixture();
    confirm("gpt-fixture-saved");
    state.plaintext = "fixture-rotated-credential-value";
    expect((await credentials())[0]?.savedModelDirectory).toEqual({
      confirmationRequired: true,
      confirmationUnavailable: true,
    });
    expect((await credentials())[0]).not.toHaveProperty("providerCatalogInferenceProbe");
    expect(probe).not.toHaveBeenCalled();
  });

  it("keeps the manual check enabled when the deployment turns automatic lookup off", async () => {
    const { credentials, call, probe } = fixture();
    expect((await credentials())[0]).not.toHaveProperty("providerListedModelIds");
    expect(probe).not.toHaveBeenCalled();
    expect((await call(savedInput)).status).toBe(200);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each(["partial", "failed"] as const)(
    "keeps a %s response out of the picker",
    async (outcome) => {
      const { credentials, probe } = fixture(true);
      if (outcome === "partial") probe.mockResolvedValue([bundled[0]]);
      else probe.mockRejectedValue(new Error("Fixture catalog temporarily unavailable"));
      expect((await credentials())[0]).not.toHaveProperty("providerListedModelIds");
      expect((await credentials())[0]).not.toHaveProperty("providerListedModelIds");
      expect(probe).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["revision", "ciphertext", "external-key", "authorization"] as const)(
    "drops an automatic result when %s changes while it loads",
    async (change) => {
      const { credentials, state, probe } = fixture(true);
      probe.mockImplementationOnce(async () => {
        if (change === "revision") state.revision++;
        else if (change === "ciphertext") state.ciphertext = "new-fixture-ciphertext";
        else if (change === "external-key") state.plaintext = "fixture-new-credential-value";
        else state.allowed = false;
        return bundled;
      });
      expect((await credentials())[0]).not.toHaveProperty("providerListedModelIds");
      if (change === "authorization") {
        expect((await credentials())[0]).not.toHaveProperty("providerListedModelIds");
        expect(probe).toHaveBeenCalledTimes(1);
      } else {
        state.plaintext = "fixture-new-credential-value";
        probe.mockResolvedValueOnce(bundled);
        expect((await credentials())[0]).toHaveProperty("providerListedModelIds");
        expect(probe).toHaveBeenLastCalledWith(
          { provider: "openai", apiKey: state.plaintext },
          undefined,
          expect.any(AbortSignal),
        );
      }
    },
  );

  it.each(["credential", "authorization"] as const)(
    "keeps the credential readback if the optional %s check fails after the probe",
    async (failure) => {
      const { credentials, probe, findSecret, state } = fixture(true);
      probe.mockImplementationOnce(async () => {
        if (failure === "credential")
          findSecret.mockRejectedValueOnce(new Error("Fixture secret lookup failed"));
        else state.authorizationUnavailable = true;
        return bundled;
      });
      const [connection] = await credentials();
      expect(connection).toMatchObject({ id: savedInput.credentialId, connectionRevision: 7 });
      expect(connection).not.toHaveProperty("providerListedModelIds");
      expect(probe).toHaveBeenCalledTimes(1);
    },
  );

  it("tests only the owned stored key, and discards a key reflected as a model ID", async () => {
    const { call, load, probe } = fixture();
    probe.mockResolvedValue(["example-chat", `echo-${storedKey}`]);
    await expect(call(savedInput)).resolves.toEqual({
      status: 200,
      body: { json: { models: ["example-chat"] } },
    });
    expect(load.mock.calls).toEqual(
      Array.from({ length: 3 }, () => ["fixture-sealed-key", "fixture-secret"]),
    );
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      { provider: "openai", apiKey: storedKey },
      undefined,
      undefined,
    );
  });

  it("keeps an unsaved key separate and rejects ambiguous or cross-owner inputs", async () => {
    const { call, load, probe } = fixture();
    expect((await call({ ...savedInput, apiKey: "fixture-draft-key" })).status).toBe(400);
    expect((await call({ ...savedInput, expectedRevision: 6 })).status).toBe(409);
    expect((await call({ ...savedInput, provider: "openrouter" })).status).toBe(404);
    expect((await call(savedInput, { ...actor, userId: "other-user" })).status).toBe(404);
    expect(load).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect((await call({ provider: "openai", apiKey: "fixture-draft-key" })).status).toBe(200);
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      { provider: "openai", apiKey: "fixture-draft-key" },
      undefined,
      undefined,
    );
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["revision", "ciphertext", "authorization"] as const)(
    "rejects results when %s changes during the provider fetch",
    async (change) => {
      const { call, state, probe } = fixture();
      probe.mockImplementationOnce(async () => {
        if (change === "revision") state.revision++;
        else if (change === "ciphertext") state.ciphertext = "rotated-secret";
        else state.allowed = false;
        return ["late-model"];
      });
      const result = await call(savedInput);
      expect(result.status).toBe(change === "authorization" ? 403 : 409);
      expect(JSON.stringify(result.body)).not.toContain("late-model");
    },
  );

  it("rejects unreadable auth or a key rotated during loading before sending the probe", async () => {
    const { call, state, load, probe } = fixture();
    load.mockImplementationOnce(async () => {
      state.ciphertext = "another-sealed-key";
      return storedKey;
    });
    expect((await call(savedInput)).status).toBe(409);
    state.plaintext = JSON.stringify({
      type: "oauth",
      access: "fixture-bearer",
      refresh: "fixture-refresh",
      expires: 600,
    });
    expect((await call(savedInput)).status).toBe(400);
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns a connection conflict if an obsolete probe fails after rotation", async () => {
    const { call, state, probe } = fixture();
    probe.mockImplementationOnce(async () => {
      state.revision++;
      throw new Error("401: expired old key");
    });
    const result = await call(savedInput);
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain("expired old key");
  });

  it("recognizes a new revision if replacement removes the old secret before loading it", async () => {
    const { call, state, findSecret, load, probe } = fixture();
    findSecret.mockImplementationOnce(async () => {
      state.revision++;
      state.secretId = "replacement-secret";
      return null;
    });
    expect((await call(savedInput)).status).toBe(409);
    expect(load).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("keeps the saved key out of failure details", async () => {
    const { call, probe } = fixture();
    probe.mockRejectedValueOnce(new Error(`401: provider echoed ${storedKey}`));
    const result = await call(savedInput);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("401");
    expect(JSON.stringify(result.body)).not.toContain(storedKey);
  });
});
