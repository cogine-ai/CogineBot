import { createRouterClient } from "@orpc/server";
import type { SecretContext } from "@rakazo/adapter-kit";
import { SecretNotFoundError, SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { EncryptedSecretStore, McpOAuthBroker } from "@rakazo/adapters";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("MCP connection updates & status (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `mcpc-org-${suffix}`;
  const spaceId = `mcpc-space-${suffix}`;
  const otherSpaceId = `mcpc-space2-${suffix}`;
  const userId = `mcpc-user-${suffix}`;
  const otherUserId = `mcpc-other-${suffix}`;
  const sessionId = `mcpc-sess-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: true,
  };

  const oauthClient = {
    authorizationServer: "https://login.example.test/issuer",
    clientId: "fixture-client",
    clientSecret: "fixture-client-secret",
  };
  const files = { CONFIG_FILE: '{"token":"{{oauth.access_token}}","tag":"fixture-private"}' };
  const envVars = { MCP_TOKEN: "Bearer {{oauth.access_token}}" };
  const baseMaterial = {
    secret: "fixture-bearer",
    env: { KEEP: "env" },
    headers: { Authorization: "old", "X-Static": "preserved" },
    oauth: { tokens: { access_token: "fixture-oauth", token_type: "bearer" } },
  };

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;
  const nextId = (p: string) => `${p}-${suffix}-${++seq}`;

  function makeHarness(opts?: {
    stdioEnabled?: boolean;
    containerized?: boolean;
    store?: EncryptedSecretStore;
    onPut?: (value: string) => Promise<void>;
    onLoad?: (ref: string, ctx: SecretContext) => Promise<string | undefined>;
    mcpConnector?: { check: ReturnType<typeof vi.fn> };
  }) {
    const store = opts?.store ?? new EncryptedSecretStore(`mcpc-key-${suffix}`);
    const put = vi.fn(
      async (plaintext: string, ctx: SecretContext, putOpts?: { recordId?: string }) => {
        if (opts?.onPut) await opts.onPut(plaintext);
        return store.put(plaintext, ctx, putOpts);
      },
    );
    const load = vi.fn(async (ref: string, ctx: SecretContext) => {
      if (opts?.onLoad) {
        const overridden = await opts.onLoad(ref, ctx);
        if (overridden !== undefined) return overridden;
      }
      return store.load(ref, ctx);
    });
    const del = vi.fn(async (ref: string, ctx: SecretContext) => store.delete(ref, ctx));
    const secrets = { put, load, delete: del };
    const broker = new McpOAuthBroker(prisma, secrets as never);
    const deps = {
      prisma,
      secrets,
      mcpOAuth: broker,
      mcpConnector: opts?.mcpConnector,
      events: { notify: vi.fn(async () => undefined) },
      remoteConnectors: {
        resolveHostname: async (hostname: string) => [
          { address: hostname === "private.example.test" ? "10.0.0.8" : "203.0.113.10", family: 4 },
        ],
      },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fixture",
        sandboxProvider: "fake",
        containerized: opts?.containerized ?? false,
        mcpStdioEnabled: opts?.stdioEnabled ?? true,
        mcpStdioAllowedCommands: ["/opt/example-mcp", "/opt/example-mcp-v2"],
      },
      dataDir: "/tmp/mcp-connection-postgres-test",
    } as unknown as RouterDeps;
    const router = createRouter(deps);
    const clientFor = (currentActor = actor, currentSessionId = sessionId) =>
      createRouterClient(router, {
        context: { actor: currentActor, sessionId: currentSessionId } as never,
      });
    return { store, secrets, put, load, del, client: clientFor(), clientFor };
  }

  async function seedSecret(
    store: EncryptedSecretStore,
    plaintext: string,
    recordId = nextId("sec"),
  ) {
    const stored = await store.put(
      plaintext,
      {
        ...actor,
        operationId: "seed",
        traceId: "seed",
        botId: "seed",
        signal: new AbortController().signal,
      },
      { recordId },
    );
    await prisma.secret.create({
      data: { id: stored.id, userId, spaceId, kind: "mcp", ciphertext: stored.ciphertext },
    });
    return stored;
  }

  async function seedPluginServer(
    store: EncryptedSecretStore,
    opts?: {
      stdio?: boolean;
      enabled?: boolean;
      material?: unknown;
      rawCiphertext?: string;
      withPlugin?: boolean;
      allowAllTools?: boolean;
      allowedTools?: string[];
      withOAuthSession?: boolean;
    },
  ) {
    const parent =
      opts?.withPlugin !== false
        ? await prisma.capabilityInstall.create({
            data: {
              spaceId,
              userId,
              kind: "plugin",
              name: "Demo Plugin",
              source: "registry://demo",
              clientNonce: nextId("nonce"),
              requestBinding: "a".repeat(64),
              version: "b".repeat(40),
              digest: `sha256:${"c".repeat(64)}`,
              status: "installed",
              cleanupRefs: [],
            },
          })
        : null;
    let secretId: string | null = null;
    let secretRef: string | null = null;
    if (opts?.rawCiphertext !== undefined) {
      secretId = nextId("sec");
      secretRef = opts.rawCiphertext;
      await prisma.secret.create({
        data: { id: secretId, userId, spaceId, kind: "mcp", ciphertext: opts.rawCiphertext },
      });
    } else if (opts?.material !== null) {
      const stored = await seedSecret(store, JSON.stringify(opts?.material ?? baseMaterial));
      secretId = stored.id;
      secretRef = stored.ciphertext;
    }
    const stdio = opts?.stdio ?? false;
    const server = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId,
        installId: parent?.id ?? null,
        slug: nextId("demo"),
        name: "Demo",
        transport: stdio ? "stdio" : "streamable_http",
        endpoint: stdio ? null : "https://tools.example.test/mcp",
        command: stdio ? "/opt/example-mcp" : null,
        args: [],
        env: { KEEP: true },
        headers: { Authorization: true, "X-Static": true },
        secretId,
        enabled: opts?.enabled ?? false,
        verbatimResults: true,
        allowAllTools: opts?.allowAllTools ?? false,
        allowedTools: opts?.allowedTools ?? [],
        revision: 1,
      },
    });
    if (opts?.withOAuthSession) {
      await prisma.mcpOAuthSession.create({
        data: {
          id: nextId("oas"),
          spaceId,
          userId,
          serverId: server.id,
          endpoint: server.endpoint ?? "https://tools.example.test/mcp",
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          oauthCiphertext: "cipher",
        },
      });
    }
    return { server, parent, secretId, secretRef };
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
      data: { id: organizationId, name: "MCPC Org", slug: `mcpc-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: otherSpaceId, organizationId, name: "Other", isDefault: false },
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
    await prisma.session.create({
      data: {
        id: sessionId,
        userId,
        token: `tok-${sessionId}`,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
  });

  afterEach(async () => {
    await prisma.mcpServer.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.capabilityInstall.deleteMany({
      where: { spaceId: { in: [spaceId, otherSpaceId] } },
    });
    await prisma.bot.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.secret.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.auditEvent.deleteMany({ where: { organizationId } });
    await prisma.spaceMember.createMany({
      data: [
        { id: nextId("sm"), organizationId, spaceId, userId, role: "owner", createdAt: new Date() },
      ],
      skipDuplicates: true,
    });
    await prisma.session.upsert({
      where: { id: sessionId },
      create: {
        id: sessionId,
        userId,
        token: `tok-${sessionId}`,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
      update: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.auditEvent.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("manages stdio registration, secret rotation/clearing, revision guards, remote->stdio reset, owner gate, and unsafe declaration blocks", async () => {
    const h = makeHarness();
    const baseCfg = {
      transport: "stdio" as const,
      slug: nextId("stdio"),
      name: "Fixture",
      command: "/opt/example-mcp",
      enabled: false,
    };

    // 1. Non-owner rejected before touching secrets; unsafe declarations rejected with BAD_REQUEST
    const member = h.clientFor({ ...actor, isDeploymentOwner: false });
    await expect(member.mcp.servers.create({ ...baseCfg, oauthClient })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    for (const bad of [
      { command: "/opt/disallowed-mcp" },
      { command: "/opt/disallowed-mcp", files },
      { oauthClient: { ...oauthClient, authorizationServer: "https://private.example.test" } },
      { oauthClient: { ...oauthClient, authorizationServer: "http://login.example.test" } },
      { oauthClient: { ...oauthClient, authorizationParams: "STATE=fixture" } },
      { files },
      { files: { CONFIG_FILE: "{{oauth.unknown}}" }, oauthClient },
      { files: { "../CONFIG_FILE": "fixture" }, oauthClient },
      { args: ["fixture\0arg"] },
      { env: { KEY: "fixture\0val" } },
    ]) {
      await expect(h.client.mcp.servers.create({ ...baseCfg, ...bad })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(h.put).not.toHaveBeenCalled();

    // 2. Create stores declaration in scoped Secret without leaking values and audits credential.created
    const created = await h.client.mcp.servers.create({
      ...baseCfg,
      enabled: true,
      env: envVars,
      files,
      oauthClient,
      args: ["--serve"],
    });
    expect(created).toMatchObject({ enabled: true, envKeys: ["MCP_TOKEN"], hasSecret: true });
    expect(JSON.stringify(created)).not.toMatch(
      /fixture-client|fixture-private|oauth\.access_token/,
    );
    const audits1 = await prisma.auditEvent.findMany({
      where: { organizationId, targetId: created.id },
    });
    expect(audits1.map((a) => a.action)).toEqual(["credential.created"]);

    // Inject an oauth grant into the secret to verify metadata edit preserves it, rotating secret discards it,
    // rebinding issuer drops omitted clientSecret, and changing command wipes args/env/secret/tools.
    const db1 = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
    const withGrant = await seedSecret(
      h.store,
      JSON.stringify({ env: envVars, files, oauthClient, oauth: baseMaterial.oauth }),
      db1.secretId!,
    ).catch(async () => {
      const updated = await h.store.put(
        JSON.stringify({ env: envVars, files, oauthClient, oauth: baseMaterial.oauth }),
        {
          ...actor,
          operationId: "op",
          traceId: "tr",
          botId: "b",
          signal: new AbortController().signal,
        },
        { recordId: db1.secretId! },
      );
      await prisma.secret.update({
        where: { id: db1.secretId! },
        data: { ciphertext: updated.ciphertext },
      });
      return updated;
    });
    expect(withGrant.id).toBe(db1.secretId);

    // Revision required for stdio material/launch changes
    await expect(
      h.client.mcp.servers.update({
        id: created.id,
        config: { ...baseCfg, clearCredential: true },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      h.client.mcp.servers.update({
        id: created.id,
        config: { ...baseCfg, command: "/opt/example-mcp-v2" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Metadata-only edit preserves args & oauth grant without rewriting secret
    h.put.mockClear();
    await h.client.mcp.servers.update({
      id: created.id,
      config: { ...baseCfg, enabled: true, name: "Renamed" },
    });
    expect(h.put).not.toHaveBeenCalled();

    // Removing oauthClient while env/files still reference {{oauth.*}} is rejected
    const revNow = (await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } }))
      .revision;
    await expect(
      h.client.mcp.servers.update({
        id: created.id,
        revision: revNow,
        config: { ...baseCfg, oauthClient: null },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Rotating clientSecret discards old oauth grant; rebinding issuer drops omitted clientSecret
    const rotated = { ...oauthClient, clientSecret: "next-secret" };
    const afterRot = await h.client.mcp.servers.update({
      id: created.id,
      revision: revNow,
      config: { ...baseCfg, oauthClient: rotated },
    });
    const rotRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
    const rotSec = await prisma.secret.findUniqueOrThrow({ where: { id: rotRow.secretId! } });
    expect(JSON.parse(await h.store.load(rotSec.ciphertext, rotSec.id))).toEqual({
      env: envVars,
      files,
      oauthClient: rotated,
    });
    const rebound = {
      clientId: oauthClient.clientId,
      authorizationServer: "https://other.example.test",
    };
    const afterRebind = await h.client.mcp.servers.update({
      id: created.id,
      revision: afterRot.revision,
      config: { ...baseCfg, oauthClient: rebound },
    });
    const rebRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } });
    const rebSec = await prisma.secret.findUniqueOrThrow({ where: { id: rebRow.secretId! } });
    expect(JSON.parse(await h.store.load(rebSec.ciphertext, rebSec.id)).oauthClient).toEqual(
      rebound,
    );

    // Changing command clears args, env, secretId, allowAllTools, allowedTools
    await prisma.mcpServer.update({
      where: { id: created.id },
      data: { allowAllTools: true, allowedTools: ["t1"] },
    });
    await h.client.mcp.servers.update({
      id: created.id,
      revision: afterRebind.revision,
      config: { ...baseCfg, command: "/opt/example-mcp-v2" },
    });
    expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
      args: [],
      env: {},
      secretId: null,
      allowAllTools: false,
      allowedTools: [],
    });

    // 3. Switching remote server -> stdio deletes old secret, clears tools, and reverts connected mcp_approval cards in PG
    const remote = await seedPluginServer(h.store, {
      withPlugin: false,
      enabled: true,
      allowAllTools: true,
      allowedTools: ["old-tool"],
    });
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "McpBot", color: "#3b82f6" },
    });
    const thread = await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
    const cardMsg = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "bot",
        botId: bot.id,
        blocks: [
          { kind: "mcp_approval", serverId: remote.server.id, name: "Demo", status: "connected" },
        ] as never,
      },
    });
    await h.client.mcp.servers.update({
      id: remote.server.id,
      revision: 1,
      config: { ...baseCfg, slug: remote.server.slug, enabled: true },
    });
    expect(
      await prisma.mcpServer.findUniqueOrThrow({ where: { id: remote.server.id } }),
    ).toMatchObject({
      transport: "stdio",
      secretId: null,
      allowAllTools: false,
      allowedTools: [],
    });
    expect(await prisma.secret.findUnique({ where: { id: remote.secretId! } })).toBeNull();
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
          .blocks as MessageBlock[]
      )[0],
    ).toMatchObject({
      status: "dismissed",
    });

    // 4. Withdrawn stdio (mcpStdioEnabled: false): can disable without loading secret, can clearCredential+oauthClient:null without loading,
    // blocks new registration data, and partial clearCredential failure disables server + returns 503 without deleting secret!
    const withdrawn = makeHarness({
      stdioEnabled: false,
      onLoad: async () => {
        throw new SecretStoreUnavailableError();
      },
    });
    const legacy = await seedPluginServer(withdrawn.store, {
      stdio: true,
      enabled: true,
      withPlugin: false,
    });
    const disabled = await withdrawn.client.mcp.servers.update({
      id: legacy.server.id,
      config: { ...baseCfg, slug: legacy.server.slug, enabled: false },
    });
    expect(disabled).toMatchObject({ enabled: false, hasSecret: true, oauthStatus: "unknown" });
    expect(withdrawn.load).not.toHaveBeenCalled();

    await expect(
      withdrawn.client.mcp.servers.update({
        id: legacy.server.id,
        revision: disabled.revision,
        config: { ...baseCfg, slug: legacy.server.slug, args: ["--new"] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Partial clearCredential on store outage disables and returns 503 without deleting secret
    await prisma.mcpServer.update({ where: { id: legacy.server.id }, data: { enabled: true } });
    await expect(
      withdrawn.client.mcp.servers.update({
        id: legacy.server.id,
        revision: disabled.revision,
        config: { ...baseCfg, slug: legacy.server.slug, clearCredential: true },
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const afterPartialFail = await prisma.mcpServer.findUniqueOrThrow({
      where: { id: legacy.server.id },
    });
    expect(afterPartialFail).toMatchObject({ enabled: false, secretId: legacy.secretId });

    // Full explicit clear (clearCredential: true + oauthClient: null) succeeds without reading old blob
    const fullyCleared = await withdrawn.client.mcp.servers.update({
      id: legacy.server.id,
      revision: afterPartialFail.revision,
      config: { ...baseCfg, slug: legacy.server.slug, clearCredential: true, oauthClient: null },
    });
    expect(fullyCleared).toMatchObject({ enabled: false, hasSecret: false, oauthStatus: "none" });
    expect(await prisma.secret.findUnique({ where: { id: legacy.secretId! } })).toBeNull();
  });

  it("handles remote endpoint moves, header patches, revision conflicts, membership/session/plugin revocation compensation, and credential audits", async () => {
    const h = makeHarness();

    // 1. Same-target normalized URL edit preserves secret & OAuth session without audit
    const s1 = await seedPluginServer(h.store, { withOAuthSession: true });
    await prisma.mcpServer.update({
      where: { id: s1.server.id },
      data: { endpoint: "https://tools.example.test" },
    });
    const sameTarget = await h.client.mcp.servers.update({
      id: s1.server.id,
      config: {
        slug: s1.server.slug,
        name: "Edited",
        transport: "sse",
        endpoint: "https://TOOLS.example.test:443/",
        enabled: true,
        verbatimResults: false,
      },
    });
    expect(sameTarget).toMatchObject({
      name: "Edited",
      transport: "sse",
      oauthStatus: "connected",
      verbatimResults: false,
    });
    expect(
      (await prisma.mcpServer.findUniqueOrThrow({ where: { id: s1.server.id } })).secretId,
    ).toBe(s1.secretId);
    expect(await prisma.mcpOAuthSession.count({ where: { serverId: s1.server.id } })).toBe(1);
    expect(
      await prisma.auditEvent.count({ where: { organizationId, targetId: s1.server.id } }),
    ).toBe(0);

    // 2. Same-target header update preserves named blank header value and audits credential.changed
    const hdrSaved = await h.client.mcp.servers.update({
      id: s1.server.id,
      config: {
        slug: s1.server.slug,
        name: "Edited",
        transport: "streamable_http",
        endpoint: "https://tools.example.test",
        headers: { authorization: "", "X-New": "new" },
      },
    });
    expect(hdrSaved.oauthStatus).toBe("connected");
    expect([...hdrSaved.headerKeys].sort()).toEqual(["X-New", "authorization"]);
    const hdrRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: s1.server.id } });
    const hdrSec = await prisma.secret.findUniqueOrThrow({ where: { id: hdrRow.secretId! } });
    expect(JSON.parse(await h.store.load(hdrSec.ciphertext, hdrSec.id)).headers).toEqual({
      authorization: "old",
      "X-New": "new",
    });

    // 3. Moving endpoint drops old material, records parent plugin cleanupRefs, clears McpOAuthSession, audits credential.changed
    const moved = await h.client.mcp.servers.update({
      id: s1.server.id,
      config: {
        slug: s1.server.slug,
        name: "Edited",
        transport: "streamable_http",
        endpoint: "https://tools.example.test/other",
        headers: { Authorization: "", "X-New": "fresh" },
      },
    });
    expect(moved).toMatchObject({
      endpoint: "https://tools.example.test/other",
      oauthStatus: "none",
      headerKeys: ["X-New"],
    });
    expect(await prisma.mcpOAuthSession.count({ where: { serverId: s1.server.id } })).toBe(0);
    expect(await prisma.secret.findUnique({ where: { id: hdrRow.secretId! } })).toBeNull();
    const movedRow = await prisma.mcpServer.findUniqueOrThrow({ where: { id: s1.server.id } });
    const movedSec = await prisma.secret.findUniqueOrThrow({ where: { id: movedRow.secretId! } });
    expect(JSON.parse(await h.store.load(movedSec.ciphertext, movedSec.id))).toEqual({
      headers: { "X-New": "fresh" },
    });

    // 4. Revision-bound connection patch: enable without headerUpdates skips secret I/O; headerUpdates merges & audits;
    // replay & concurrent revision bump reject with CONFLICT; casing-only non-Auth skips audit while Auth casing audits!
    const s2 = await seedPluginServer(h.store, { allowedTools: ["read"] });
    const enabledOnly = await h.client.mcp.servers.update({
      id: s2.server.id,
      connection: { revision: 1, enabled: true },
    });
    expect(enabledOnly).toMatchObject({
      enabled: true,
      revision: 2,
      oauthStatus: "unknown",
      allowedTools: ["read"],
    });

    // Casing-only non-Authorization identical value -> no credential audit
    const casingNoop = await h.client.mcp.servers.update({
      id: s2.server.id,
      connection: { revision: 2, enabled: true, headerUpdates: { "x-static": "preserved" } },
    });
    expect(
      await prisma.auditEvent.count({ where: { organizationId, targetId: s2.server.id } }),
    ).toBe(0);

    // Authorization casing change -> audits credential.changed; replay fails with CONFLICT
    const patchInput = {
      id: s2.server.id,
      connection: {
        revision: casingNoop.revision,
        enabled: false,
        headerUpdates: { authorization: "old", "X-New": "val" },
      },
    };
    const patched = await h.client.mcp.servers.update(patchInput);
    expect(patched).toMatchObject({
      revision: casingNoop.revision + 1,
      enabled: false,
      oauthStatus: "connected",
      allowedTools: ["read"],
    });
    expect(JSON.stringify(patched)).not.toContain("val");
    expect(
      await prisma.auditEvent.count({
        where: { organizationId, targetId: s2.server.id, action: "credential.changed" },
      }),
    ).toBe(1);
    await expect(h.client.mcp.servers.update(patchInput)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    // Cross-user / cross-space & stdio connection patch rejected
    await expect(
      h.clientFor({ ...actor, userId: otherUserId }).mcp.servers.update({
        id: s2.server.id,
        connection: { revision: patched.revision, enabled: true },
      }),
    ).rejects.toThrow();
    const sStdio = await seedPluginServer(h.store, { stdio: true, withPlugin: false });
    await expect(
      h.client.mcp.servers.update({
        id: sStdio.server.id,
        connection: { revision: 1, enabled: true },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 5. Revoking SpaceMember, Session, or CapabilityInstall during slow secrets.put rejects and compensates prepared secret
    for (const fault of ["member", "session", "parent"] as const) {
      const sRev = await seedPluginServer(h.store);
      let injected = false;
      const revH = makeHarness({
        store: h.store,
        onPut: async () => {
          if (injected) return;
          injected = true;
          if (fault === "member") {
            await prisma.spaceMember.deleteMany({ where: { spaceId, userId } });
          } else if (fault === "session") {
            await prisma.session.update({
              where: { id: sessionId },
              data: { expiresAt: new Date(Date.now() - 10_000) },
            });
          } else {
            await prisma.capabilityInstall.update({
              where: { id: sRev.parent!.id },
              data: { status: "removed" },
            });
          }
        },
      });
      await expect(
        revH.client.mcp.servers.update({
          id: sRev.server.id,
          connection: { revision: 1, enabled: true, headerUpdates: { "X-Key": "v" } },
        }),
      ).rejects.toThrow();
      expect(revH.del).toHaveBeenCalled();
      expect(
        await prisma.mcpServer.findUniqueOrThrow({ where: { id: sRev.server.id } }),
      ).toMatchObject({
        enabled: false,
        secretId: sRev.secretId,
        revision: 1,
      });
      // Restore member/session for next loop iteration
      await prisma.spaceMember.createMany({
        data: [
          {
            id: nextId("sm"),
            organizationId,
            spaceId,
            userId,
            role: "owner",
            createdAt: new Date(),
          },
        ],
        skipDuplicates: true,
      });
      await prisma.session.update({
        where: { id: sessionId },
        data: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      });
    }

    // 6. Move/replace AND connection.headerUpdates fail closed on 503 load outage (never wiping stored secret);
    // explicit clearCredential succeeds on 503 and audits credential.deleted; static credential add + clear preserves OAuth grant!
    const sOut = await seedPluginServer(h.store, { withPlugin: false });
    const outageH = makeHarness({
      store: h.store,
      onLoad: async () => {
        throw new SecretStoreUnavailableError(503);
      },
    });
    await expect(
      outageH.client.mcp.servers.update({
        id: sOut.server.id,
        connection: { revision: 1, enabled: true, headerUpdates: { "X-Key": "val" } },
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(outageH.put).not.toHaveBeenCalled();
    expect(
      await prisma.mcpServer.findUniqueOrThrow({ where: { id: sOut.server.id } }),
    ).toMatchObject({
      revision: 1,
      secretId: sOut.secretId,
    });
    await expect(
      outageH.client.mcp.servers.update({
        id: sOut.server.id,
        config: {
          slug: sOut.server.slug,
          name: "Demo",
          transport: "streamable_http",
          endpoint: "https://another.example.test/mcp",
        },
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const clearedOnOutage = await outageH.client.mcp.servers.update({
      id: sOut.server.id,
      config: {
        slug: sOut.server.slug,
        name: "Demo",
        transport: "streamable_http",
        endpoint: sOut.server.endpoint!,
        clearCredential: true,
      },
    });
    expect(clearedOnOutage).toMatchObject({ hasSecret: false, oauthStatus: "none" });
    expect(
      await prisma.auditEvent.count({
        where: { organizationId, targetId: sOut.server.id, action: "credential.deleted" },
      }),
    ).toBe(1);

    // Static credential add & clear preserves OAuth grant
    const sOauthOnly = await seedPluginServer(h.store, {
      withPlugin: false,
      material: { oauth: baseMaterial.oauth },
    });
    await h.client.mcp.servers.update({ id: sOauthOnly.server.id, secret: "static-key" });
    const afterClearStatic = await h.client.mcp.servers.update({
      id: sOauthOnly.server.id,
      config: {
        slug: sOauthOnly.server.slug,
        name: "Demo",
        transport: "streamable_http",
        endpoint: sOauthOnly.server.endpoint!,
        clearCredential: true,
      },
    });
    expect(afterClearStatic.oauthStatus).toBe("connected");
    const oauthSec = await prisma.secret.findUniqueOrThrow({
      where: {
        id: (await prisma.mcpServer.findUniqueOrThrow({ where: { id: sOauthOnly.server.id } }))
          .secretId!,
      },
    });
    expect(JSON.parse(await h.store.load(oauthSec.ciphertext, oauthSec.id))).toEqual({
      oauth: baseMaterial.oauth,
    });
  });

  it("enforces localT3 container gate, check revision conflict, and per-server list fault isolation agreeing with patch status", async () => {
    // 1. localT3 / prepareLocalT3 blocked in container, ready on host loopback, and preserves custom allowedTools on reuse
    const containerH = makeHarness({ containerized: true });
    expect(await containerH.client.mcp.servers.localT3()).toBeNull();
    await expect(containerH.client.mcp.servers.prepareLocalT3()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const hostH = makeHarness({ containerized: false });
    expect(await hostH.client.mcp.servers.localT3()).toBe("ready");
    // Remote SSRF guard on create blocks private/loopback endpoints for non-owners
    await expect(
      hostH.clientFor({ ...actor, isDeploymentOwner: false }).mcp.servers.create({
        slug: nextId("ssrf"),
        name: "SSRF",
        transport: "streamable_http",
        endpoint: "https://private.example.test/mcp",
        enabled: true,
        verbatimResults: false,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Existing local T3 server reuse with shareCodingTools preserves previously approved custom tools
    const t3First = await hostH.client.mcp.servers.prepareLocalT3();
    await prisma.mcpServer.update({
      where: { id: t3First.id },
      data: { allowAllTools: false, allowedTools: ["t3_custom_tool"] },
    });
    await hostH.client.mcp.servers.prepareLocalT3({ shareCodingTools: true });
    expect(
      (await prisma.mcpServer.findUniqueOrThrow({ where: { id: t3First.id } })).allowedTools,
    ).toContain("t3_custom_tool");
    await prisma.mcpServer.delete({ where: { id: t3First.id } });

    // 2. check rejects foreign server and returns CONFLICT if revision changes mid-check
    const checkTarget = await seedPluginServer(hostH.store, { enabled: true, withPlugin: false });
    const checkFn = vi.fn(async (srv: { id: string }) => {
      await prisma.mcpServer.update({
        where: { id: srv.id },
        data: { revision: { increment: 1 } },
      });
      return {
        status: "ok",
        message: null,
        code: null,
        toolCount: 1,
        checkedAt: new Date().toISOString(),
      };
    });
    const checkH = makeHarness({ store: hostH.store, mcpConnector: { check: checkFn } });
    await expect(checkH.client.mcp.servers.check({ id: "foreign-id" })).rejects.toThrow();
    expect(checkFn).not.toHaveBeenCalled();
    await expect(
      checkH.client.mcp.servers.check({ id: checkTarget.server.id }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });

    // 3. list isolates bad/missing/malformed/AAD-mismatched secrets to oauthStatus:"unknown" without breaking healthy rows or leaking secrets
    const listH = makeHarness({
      onLoad: async (ref) => {
        if (ref === "remote-missing") throw new SecretNotFoundError();
        return undefined;
      },
    });
    const sMissing = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      rawCiphertext: "remote-missing",
    });
    const sBadRef = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      rawCiphertext: "v2:broken",
    });
    const sBadJson = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      material: undefined,
    });
    const badJsonStored = await listH.store.put(
      "not-json",
      {
        ...actor,
        operationId: "op",
        traceId: "tr",
        botId: "b",
        signal: new AbortController().signal,
      },
      { recordId: sBadJson.secretId! },
    );
    await prisma.secret.update({
      where: { id: sBadJson.secretId! },
      data: { ciphertext: badJsonStored.ciphertext },
    });
    const sStatic = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      material: { headers: { "X-Key": "fixture-secret-key" } },
    });
    const sOauth = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      material: { oauth: baseMaterial.oauth },
    });
    const sManaged = await seedPluginServer(listH.store, {
      stdio: true,
      enabled: true,
      withPlugin: false,
      material: { oauthClient },
    });
    const sNone = await seedPluginServer(listH.store, {
      enabled: true,
      withPlugin: false,
      material: null,
    });
    // Same-space decoy belonging to another user MUST NOT appear in actor's mcp.servers.list()
    const sForeignSameSpace = await prisma.mcpServer.create({
      data: {
        spaceId,
        userId: otherUserId,
        slug: nextId("foreign"),
        name: "ForeignSameSpace",
        transport: "streamable_http",
        endpoint: "https://foreign.example.test/mcp",
        enabled: true,
      },
    });

    const listed = await listH.client.mcp.servers.list();
    const byId = new Map(listed.map((r) => [r.id, r]));
    expect(byId.has(sForeignSameSpace.id)).toBe(false);
    expect(byId.get(sMissing.server.id)?.oauthStatus).toBe("unknown");
    expect(byId.get(sBadRef.server.id)?.oauthStatus).toBe("unknown");
    expect(byId.get(sBadJson.server.id)?.oauthStatus).toBe("unknown");
    expect(byId.get(sStatic.server.id)?.oauthStatus).toBe("none");
    expect(byId.get(sOauth.server.id)?.oauthStatus).toBe("connected");
    expect(byId.get(sManaged.server.id)).toMatchObject({
      oauthStatus: "none",
      stdioOAuthConfigured: true,
    });
    expect(byId.get(sNone.server.id)?.oauthStatus).toBe("none");
    expect(JSON.stringify(listed)).not.toMatch(
      /fixture-secret-key|fixture-oauth|fixture-client-secret/,
    );

    // 4. Patch oauthStatus agrees with list for both unknown ({} tokens) and connected tokens
    for (const [tokens, expected] of [
      [{}, "unknown"],
      [{ access_token: "tok", token_type: "bearer" }, "connected"],
    ] as const) {
      const sAgree = await seedPluginServer(listH.store, {
        withPlugin: false,
        material: { headers: { "X-Static": "v1" }, oauth: { tokens } },
      });
      const saved = await listH.client.mcp.servers.update({
        id: sAgree.server.id,
        connection: { revision: 1, enabled: false, headerUpdates: { "X-New": "v2" } },
      });
      const listedAgain = (await listH.client.mcp.servers.list()).find(
        (r) => r.id === sAgree.server.id,
      )!;
      expect({ mutation: saved.oauthStatus, list: listedAgain.oauthStatus }).toEqual({
        mutation: expected,
        list: expected,
      });
    }
  });
});
