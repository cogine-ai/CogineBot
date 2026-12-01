import { randomUUID } from "node:crypto";
import { createRouterClient, ORPCError } from "@orpc/server";
import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  CodexCatalogCache,
  EncryptedSecretStore,
  listPiCatalog,
  ModelOAuthSessions,
  PiOAuthLogins,
  parseModelSecret,
  refreshStoredModelCredential,
  resolveStoredModelAuth,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ModelOAuth } from "./model-oauth.js";
import { createRouter, type RouterDeps } from "./router.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);
const key = "offline-model-oauth-recovery-only";
const token = {
  type: "oauth" as const,
  access: "synthetic-access",
  refresh: "synthetic-refresh",
  expires: Date.now() + 3_600_000,
};

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe.skipIf(!enabled)("durable model subscription sign-in (PostgreSQL)", () => {
  let a: ReturnType<typeof createDb>;
  let b: ReturnType<typeof createDb>;
  const lifetimes: ModelOAuth[] = [];
  const actors: { userId: string; organizationId: string }[] = [];

  beforeAll(() => {
    a = createDb(databaseUrl!, { applicationName: "model-sign-in-a" });
    b = createDb(databaseUrl!, { applicationName: "model-sign-in-b" });
  });

  afterEach(async () => {
    for (const instance of lifetimes.splice(0)) await instance.stop();
  });

  afterAll(async () => {
    try {
      for (const { userId, organizationId } of actors) {
        await a.prisma.organization.delete({ where: { id: organizationId } });
        await a.prisma.user.delete({ where: { id: userId } });
      }
    } finally {
      for (const db of [a, b]) {
        await db?.prisma.$disconnect();
        await db?.pool.end();
      }
    }
  });

  async function member(): Promise<Actor> {
    const userId = randomUUID();
    const organizationId = randomUUID();
    const spaceId = randomUUID();
    const email = `${userId}@example.test`;
    await a.prisma.user.create({ data: { id: userId, name: "Sign-in fixture", email } });
    await a.prisma.organization.create({
      data: {
        id: organizationId,
        name: "Sign-in fixture",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await a.prisma.space.create({
      data: { id: spaceId, organizationId, name: "Space", isDefault: true },
    });
    await a.prisma.member.create({
      data: { id: randomUUID(), userId, organizationId, role: "owner", createdAt: new Date() },
    });
    actors.push({ userId, organizationId });
    return { userId, spaceId, email, isDeploymentOwner: false };
  }

  function process(
    db: ReturnType<typeof createDb>,
    actor: Actor,
    exchange = vi.fn(async () => token),
    secrets = new EncryptedSecretStore(key),
    codexCatalog?: CodexLiveCatalog,
  ) {
    const providerResult = gate<typeof token>();
    const providerStarted = vi.fn();
    const login = new PiOAuthLogins(async (_provider, _type, interaction) => {
      providerStarted();
      interaction.notify({
        type: "device_code",
        userCode: "TEST-CODE",
        verificationUri: "https://sign-in.example.test/device",
        expiresInSeconds: 300,
      });
      return providerResult.promise;
    });
    const oauth = new ModelOAuth(new ModelOAuthSessions(db.prisma), secrets, login, exchange);
    lifetimes.push(oauth);
    const deps = {
      prisma: db.prisma,
      oauthLogins: oauth,
      codexCatalog,
      secrets,
      env: {
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-6",
        webOrigin: "http://localhost:5180",
      },
    } as unknown as RouterDeps;
    const client = createRouterClient(createRouter(deps), {
      context: { actor, signal: new AbortController().signal },
    });
    return { oauth, client, providerResult, providerStarted, exchange };
  }

  async function expectLateProviderSave(first: ReturnType<typeof process>) {
    const witness = vi.spyOn(first.oauth.sessions, "markSaving");
    try {
      first.providerResult.resolve(token);
      await vi.waitFor(() => expect(witness).toHaveBeenCalledOnce());
      await expect(witness.mock.results[0]!.value).resolves.toBe(false);
    } finally {
      witness.mockRestore();
    }
  }

  function credentialAudit(actor: Actor) {
    return a.prisma.auditEvent.findMany({
      where: { actorId: actor.userId, targetType: "model_credential" },
      orderBy: { action: "asc" },
      select: { action: true, targetId: true, spaceId: true, metadata: true },
    });
  }

  it.each([
    { requested: undefined, expected: "gpt-6.2-sol", models: ["gpt-6.1-sol", "gpt-6.2-sol"] },
    { requested: "gpt-6.1-sol", expected: "gpt-6.1-sol", models: ["gpt-6.1-sol", "gpt-6.2-sol"] },
    { requested: "gpt-6.1-sol", expected: "gpt-6.2-sol", models: ["gpt-6.2-astra", "gpt-6.2-sol"] },
    {
      requested: "gpt-6.2-astra",
      expected: "gpt-6.2-astra",
      models: ["gpt-6.2-astra", "gpt-6.2-sol"],
    },
    { requested: "gpt-6.1-sol", expected: "gpt-6.1-sol", models: undefined },
  ])(
    "starts a new Codex sign-in on $expected for $requested (account models $models)",
    async ({ requested, expected, models }) => {
      const actor = await member();
      const accountId = "fixture-codex-account";
      const read = vi.fn<CodexLiveCatalog["read"]>(async () =>
        models?.map((slug) => ({
          slug,
          reasoningEfforts: ["low"],
          supportsImages: true,
          supportsFastTier: false,
        })),
      );
      const local = process(a, actor, undefined, undefined, { read });
      const { loginId } = await local.client.models.beginOAuth({
        provider: "openai-codex",
        modelId: requested,
        thinkingLevel: "low",
      });
      const issued = { ...token, accountId };
      local.providerResult.resolve(issued);
      await vi.waitFor(async () =>
        expect(await local.client.models.completeOAuth({ loginId })).toEqual({ status: "ready" }),
      );
      const saved = await local.client.models.finishOAuth({ loginId });
      expect(saved).toMatchObject({
        modelId: expected,
        provider: "openai-codex",
        authKind: "oauth",
      });
      expect(read).toHaveBeenCalledWith(
        actor.userId,
        expect.objectContaining({ accountId }),
        undefined,
      );
      expect(
        await a.prisma.spaceModelPreference.findUnique({
          where: {
            spaceId_userId_credentialId: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              credentialId: saved.id,
            },
          },
        }),
      ).toMatchObject({ modelId: expected, thinkingLevel: requested === expected ? "low" : null });
    },
  );

  it("uses the new grant's model list when connecting the same account again", async () => {
    const actor = await member();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      const bearer = new Headers(init?.headers).get("authorization");
      const slug = bearer === "Bearer fixture-first-grant" ? "gpt-6.2-sol" : "gpt-6.2-astra";
      return Response.json({ models: [{ slug, visibility: "list", supported_in_api: true }] });
    });
    const catalog = new CodexCatalogCache({ fetch });
    const connect = async (access: string) => {
      const local = process(a, actor, undefined, undefined, catalog);
      const { loginId } = await local.client.models.beginOAuth({ provider: "openai-codex" });
      local.providerResult.resolve({ ...token, access, accountId: "fixture-codex-account" });
      await vi.waitFor(async () =>
        expect(await local.client.models.completeOAuth({ loginId })).toEqual({ status: "ready" }),
      );
      return { client: local.client, saved: await local.client.models.finishOAuth({ loginId }) };
    };

    const { client, saved: first } = await connect("fixture-first-grant");
    expect(first.modelId).toBe("gpt-6.2-sol");
    await client.models.disconnect({
      provider: first.provider,
      credentialId: first.id,
      expectedRevision: first.connectionRevision,
    });

    const { saved: next } = await connect("fixture-next-grant");
    expect(next).toMatchObject({ modelId: "gpt-6.2-astra", provider: "openai-codex" });
    expect(next.id).not.toBe(first.id);
    expect(
      fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(["Bearer fixture-first-grant", "Bearer fixture-next-grant"]);
    expect(
      await a.prisma.spaceModelPreference.findUnique({
        where: {
          spaceId_userId_credentialId: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            credentialId: next.id,
          },
        },
        select: { modelId: true },
      }),
    ).toEqual({ modelId: "gpt-6.2-astra" });
  });

  it("keeps a saved directory model when the same account reconnects with different availability", async () => {
    const actor = await member();
    const provider = "openai-codex";
    const modelId = "gpt-fixture-reconnected-directory-model";
    const accountId = "fixture-reconnected-account";
    const rotated = { ...token, access: "synthetic-reconnected-access", accountId };
    const known = listPiCatalog()
      .filter((entry) => entry.provider === provider)
      .map(({ id }) => id);
    const read: CodexLiveCatalog["read"] = async (_user, scope) => {
      const supportsModel = (await scope.accessToken()) !== rotated.access;
      return [...known, ...(supportsModel ? [modelId] : [])].map((slug) => ({
        slug,
        reasoningEfforts: ["low"],
        supportsImages: false,
        supportsFastTier: false,
      }));
    };
    const finish = async (
      local: ReturnType<typeof process>,
      credential: typeof rotated,
      requested?: string,
    ) => {
      const { loginId } = await local.client.models.beginOAuth({ provider, modelId: requested });
      local.providerResult.resolve(credential);
      await vi.waitFor(async () =>
        expect(await local.client.models.completeOAuth({ loginId })).toEqual({ status: "ready" }),
      );
      return local.client.models.finishOAuth({ loginId });
    };
    const first = process(a, actor, undefined, undefined, { read });
    const connected = await finish(first, { ...token, accountId });
    await first.client.models.setDefault({
      provider,
      modelId,
      modelCredentialId: connected.id,
      expectedRevision: connected.connectionRevision!,
      thinkingLevel: "low",
    });
    const again = process(b, actor, undefined, undefined, { read });
    const reconnected = await finish(again, rotated, modelId);
    expect(reconnected).toMatchObject({
      id: connected.id,
      connectionRevision: connected.connectionRevision! + 1,
      modelId,
    });
    await expect(
      again.client.models.credentials({ includeProviderCatalog: true }),
    ).resolves.toContainEqual(
      expect.objectContaining({
        id: connected.id,
        modelId,
        savedModelDirectory: { confirmationRequired: true, notListed: true },
      }),
    );
  });

  it.each([
    ["anthropic", false],
    ["chatgpt-plan", false],
    ["chatgpt-plan", true],
  ] as const)(
    "coordinates %s settings with an independently connected token writer (pending %s)",
    async (provider, pending) => {
      const actor = await member();
      const secrets = new EncryptedSecretStore(key);
      const secretId = randomUUID();
      const startingCredential = {
        ...token,
        expires: pending ? Date.now() + 3_600_000 : 1,
        ...(pending
          ? {
              clientId: "synthetic-client",
              issuer: "https://auth.openai.com",
              subject: "synthetic-subject",
              hostId: `urn:uuid:${randomUUID()}`,
              idToken: "synthetic-id-token",
              scopes: ["chatgpt.tokens.use.direct"],
              pendingRotation: {
                receivedAt: Date.now(),
                response: {
                  access_token: "pending-access",
                  refresh_token: "pending-refresh",
                  id_token: "pending-id",
                  expires_in: 3600,
                  scope: "chatgpt.tokens.use.direct",
                },
              },
            }
          : {}),
      };
      const plaintext = serializeModelSecret({
        kind: "oauth",
        credential: startingCredential,
        maxTokens: 1024,
      });
      const stored = await secrets.put(
        plaintext,
        {
          ...actor,
          operationId: "model-settings-test",
          traceId: "model-settings-test",
          signal: new AbortController().signal,
        },
        { recordId: secretId },
      );
      await a.prisma.secret.create({
        data: {
          id: secretId,
          userId: actor.userId,
          spaceId: null,
          kind: "model",
          ciphertext: stored.ciphertext,
        },
      });
      const credential = await a.prisma.userModelCredential.create({
        data: { userId: actor.userId, provider, label: "Settings fixture", secretId },
      });
      const second = process(b, actor);
      const entered = gate<void>();
      const release = gate<void>();
      const { pendingRotation: _pending, ...verified } = startingCredential;
      const next = {
        ...verified,
        access: "synthetic-rotated",
        refresh: "synthetic-rotated-refresh",
        expires: Date.now() + 3_600_000,
      };
      const oauth = {
        refresh: vi.fn(async () => {
          entered.resolve();
          await release.promise;
          return next;
        }),
        toAuth: vi.fn(async (value: typeof token) => ({ apiKey: value.access })),
      };
      const refreshing = resolveStoredModelAuth(
        a.prisma,
        secrets,
        actor,
        secretId,
        plaintext,
        provider,
        { oauth },
      );
      let settingsSaved = false;
      let saving: Promise<unknown> | undefined;
      try {
        await entered.promise;
        saving = second.client.models
          .saveModelSettings({
            credentialId: credential.id,
            modelId: "claude-sonnet-4-6",
            settings: { contextWindow: 64000, maxTokens: 2048 },
          })
          .then((value) => {
            settingsSaved = true;
            return value;
          });
        void saving.catch(() => undefined);
        await vi.waitFor(async () => {
          const waiting = await a.pool.query<{ blocked: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'model-sign-in-b' AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0) AS blocked",
          );
          expect(waiting.rows[0]?.blocked).toBe(true);
        });
        expect(settingsSaved).toBe(false);
      } finally {
        release.resolve();
      }
      await expect(refreshing).resolves.toMatchObject({ apiKey: next.access });
      await expect(saving).resolves.toEqual({ ok: true });
      const row = await a.prisma.secret.findUniqueOrThrow({ where: { id: secretId } });
      const current = parseModelSecret(await secrets.load(row.ciphertext, secretId));
      expect(current).toMatchObject({
        kind: "oauth",
        credential: next,
        maxTokens: 1024,
        models: { "claude-sonnet-4-6": { contextWindow: 64000, maxTokens: 2048 } },
      });
      // A stale runtime store adopts the fresh credential rather than spending the rotated token.
      const runtimeOperation = vi.fn(async () => next);
      const refresh = refreshStoredModelCredential(b.prisma, secrets, actor, secretId, provider, {
        oauth,
      });
      await expect(refresh({ ...token, expires: 1 }, runtimeOperation)).resolves.toMatchObject(
        next,
      );
      expect(runtimeOperation).not.toHaveBeenCalled();
      expect(oauth.refresh).toHaveBeenCalledOnce();
    },
  );

  it.each(["start", "exchange", "save"] as const)(
    "records safe %s diagnostics while preserving the failed result",
    async (phase) => {
      const actor = await member();
      const sensitive = "synthetic-unstructured-secret";
      const secrets = new EncryptedSecretStore(key);
      const exchange = vi.fn(async () => {
        if (phase === "exchange") throw new SyntaxError(sensitive);
        return token;
      });
      if (phase === "start") vi.spyOn(secrets, "put").mockRejectedValueOnce(new Error(sensitive));
      const first = process(a, actor, exchange, secrets);
      if (phase === "save")
        vi.spyOn(first.oauth.sessions, "markSaving").mockRejectedValueOnce(
          new ORPCError("CONFLICT", { message: sensitive }),
        );
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        if (phase === "start") {
          await expect(
            first.client.models.beginOAuth({ provider: "anthropic" }),
          ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringMatching(/interrupted/i),
          });
        } else {
          const started = await first.client.models.beginOAuth({ provider: "anthropic" });
          await first.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" });
          await vi.waitFor(async () =>
            expect(
              await first.client.models.completeOAuth({ loginId: started.loginId }),
            ).toMatchObject({
              status: "error",
              error: "Subscription sign-in failed. Start sign-in again.",
            }),
          );
        }
        expect(warn).toHaveBeenCalledWith("Subscription sign-in failed", {
          phase,
          failure:
            phase === "save"
              ? "connection_changed"
              : phase === "exchange"
                ? "invalid_response"
                : "operation_failed",
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain(sensitive);
        expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(
          0,
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("bounds shutdown when the session table blocks cleanup and pending login retirement", async () => {
    const actor = await member();
    const first = process(a, actor);
    const { loginId } = await first.client.models.beginOAuth({ provider: "github-copilot" });
    const blocker = await b.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "LOCK TABLE cogine_model_auth.model_oauth_sessions IN ACCESS EXCLUSIVE MODE",
      );
      const sweep = vi.spyOn(first.oauth.sessions, "clearExpired");
      const retire = vi.spyOn(first.oauth.sessions, "fail");
      first.oauth.startCleanup();
      const shutdown = first.oauth.stop();
      try {
        let stopped = false;
        void shutdown.then(() => {
          stopped = true;
        });
        await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 5_000 });
        expect(sweep).toHaveBeenCalledOnce();
        expect(retire).toHaveBeenCalledOnce();
        await expect(sweep.mock.results[0]!.value).rejects.toThrow(/statement timeout/);
        await expect(retire.mock.results[0]!.value).rejects.toThrow(/statement timeout/);
      } finally {
        await blocker.query("ROLLBACK");
        await shutdown;
      }
    } finally {
      blocker.release(true);
    }
    expect(await first.oauth.sessions.read({ ...actor, id: loginId })).toMatchObject({
      status: "pending",
    });
    await a.prisma.modelOAuthSession.update({
      where: { id: loginId },
      data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
    });
    await expect(first.oauth.complete(loginId, actor)).resolves.toMatchObject({
      status: "error",
      error: expect.stringMatching(/interrupted/i),
    });
  }, 10_000);

  it("times out a lease renewal blocked by a concurrent session write", async () => {
    const actor = await member();
    const first = process(a, actor);
    const { loginId } = await first.client.models.beginOAuth({ provider: "github-copilot" });
    const original = await first.oauth.sessions.read({ ...actor, id: loginId });
    const blocker = await b.pool.connect();
    let renewal: Promise<boolean> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT id FROM cogine_model_auth.model_oauth_sessions WHERE id = $1 FOR UPDATE",
        [loginId],
      );
      renewal = first.oauth.sessions.renew({
        ...actor,
        id: loginId,
        leaseOwner: original!.leaseOwner!,
      });
      let settled = false;
      void renewal.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5_000 });
      await expect(renewal).rejects.toThrow(/statement timeout/);
    } finally {
      blocker.release(true);
      await renewal?.catch(() => undefined);
    }
    expect(await first.oauth.sessions.read({ ...actor, id: loginId })).toMatchObject({
      leaseExpiresAt: original!.leaseExpiresAt,
    });
  }, 10_000);

  it.each(["renew", "markSaving"] as const)(
    "does not %s a lease that expires while waiting for its row",
    async (operation) => {
      const actor = await member();
      const first = process(a, actor);
      const second = process(b, actor);
      const { loginId } = await first.client.models.beginOAuth({ provider: "github-copilot" });
      const original = await first.oauth.sessions.read({ ...actor, id: loginId });
      const expiresAt = new Date(Date.now() + 900);
      await a.prisma.modelOAuthSession.update({
        where: { id: loginId },
        data: { leaseExpiresAt: expiresAt },
      });
      const blocker = await b.pool.connect();
      let renewal: Promise<boolean> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT id FROM cogine_model_auth.model_oauth_sessions WHERE id = $1 FOR UPDATE",
          [loginId],
        );
        renewal = first.oauth.sessions[operation]({
          ...actor,
          id: loginId,
          leaseOwner: original!.leaseOwner!,
          provider: "github-copilot",
        });
        void renewal.catch(() => undefined);
        await vi.waitFor(
          async () => {
            const waiting = await b.pool.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'model-sign-in-a' AND wait_event_type = 'Lock'
              AND cardinality(pg_blocking_pids(pid)) > 0
          ) AS blocked
        `);
            expect(waiting.rows[0]?.blocked).toBe(true);
            expect(Date.now()).toBeLessThan(expiresAt.getTime());
          },
          { timeout: 650 },
        );
        await vi.waitFor(
          async () =>
            expect(await second.client.models.completeOAuth({ loginId })).toMatchObject({
              status: "error",
              error: expect.stringMatching(/interrupted/i),
            }),
          { timeout: 1_200 },
        );
      } finally {
        blocker.release(true);
        await renewal?.catch(() => undefined);
      }
      await expect(renewal).resolves.toBe(false);
      expect(await first.oauth.sessions.read({ ...actor, id: loginId })).toMatchObject({
        leaseExpiresAt: expiresAt,
      });
    },
  );

  it.each([
    ["assertPending", "pending", "leaseExpiresAt"],
    ["assertSaving", "saving", "expiresAt"],
  ] as const)("checks %s after acquiring the row lock", async (method, status, deadlineField) => {
    const actor = await member();
    const sessions = new ModelOAuthSessions(a.prisma);
    const ref = {
      userId: actor.userId,
      spaceId: actor.spaceId,
      id: randomUUID(),
      leaseOwner: randomUUID(),
    };
    await sessions.register({
      ...ref,
      provider: "github-copilot",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await a.prisma.modelOAuthSession.update({ where: { id: ref.id }, data: { status } });
    await runAsTenant(ref, () => a.prisma.$transaction((tx) => sessions[method](tx, ref)));
    const deadline = new Date(Date.now() + 1_200);
    await a.prisma.modelOAuthSession.update({
      where: { id: ref.id },
      data: { [deadlineField]: deadline },
    });
    const blocker = await b.pool.connect();
    let guarded: Promise<void> | undefined;
    const write = vi.fn();
    try {
      await blocker.query("BEGIN");
      const {
        rows: [row],
      } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await blocker.query(
        "SELECT id FROM cogine_model_auth.model_oauth_sessions WHERE id = $1 FOR UPDATE",
        [ref.id],
      );
      guarded = runAsTenant(ref, () =>
        a.prisma.$transaction(async (tx) => {
          await sessions[method](tx, ref);
          write();
        }),
      );
      void guarded.catch(() => undefined);
      await vi.waitFor(
        async () => {
          const { rows } = await b.pool.query<{ beforeDeadline: boolean; blocked: boolean }>(
            `SELECT clock_timestamp() < $1::timestamptz AS "beforeDeadline",
                  EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'model-sign-in-a'
                    AND $2 = ANY(pg_blocking_pids(pid))) AS blocked`,
            [deadline, row!.pid],
          );
          expect(rows[0]).toEqual({ beforeDeadline: true, blocked: true });
        },
        { timeout: 900 },
      );
      await vi.waitFor(
        async () => {
          const { rows } = await b.pool.query<{ expired: boolean }>(
            "SELECT clock_timestamp() >= $1::timestamptz AS expired",
            [deadline],
          );
          expect(rows[0]?.expired).toBe(true);
        },
        { timeout: 1_500 },
      );
      await blocker.query("COMMIT");
    } finally {
      blocker.release(true);
      await guarded?.catch(() => undefined);
    }
    await expect(guarded).rejects.toThrow(/interrupted/i);
    expect(write).not.toHaveBeenCalled();
  });

  it("redeems a handed-off code once and persists without a finish request", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({
      provider: "anthropic",
      label: "Manual",
    });
    const id = started.loginId;
    if (started.mode !== "auth-url") throw new Error("Expected manual authorization");
    const verifier = new URL(started.verificationUri).searchParams.get("state");
    expect(verifier).toBeTruthy();
    const stored = await first.oauth.sessions.read({ ...actor, id });
    expect(stored?.handoffCiphertext).toBeTruthy();
    expect(stored?.handoffCiphertext).not.toContain(verifier);
    expect(first.providerStarted).not.toHaveBeenCalled();
    expect(await credentialAudit(actor)).toEqual([]);
    const stranger = process(b, await member());
    await expect(
      stranger.client.models.submitOAuthCode({ loginId: id, code: "fixture-code" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      first.client.models.submitOAuthCode({ loginId: id, code: "fixture-code#wrong-state" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const code = `fixture-code#${verifier}`;
    await Promise.all([
      second.client.models.submitOAuthCode({ loginId: id, code }),
      first.client.models.submitOAuthCode({ loginId: id, code }),
    ]);
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: id })).toEqual({
        status: "ready",
      }),
    );
    const existing = await a.prisma.userModelCredential.findMany({
      where: { userId: actor.userId },
    });
    expect(existing).toHaveLength(1);
    const issued = {
      action: "credential.created",
      targetId: existing[0]!.id,
      spaceId: actor.spaceId,
      metadata: {},
    };
    await vi.waitFor(async () => expect(await credentialAudit(actor)).toEqual([issued]));
    expect(existing[0]).toMatchObject({ label: "Manual", connectionRevision: 1 });
    expect(first.exchange.mock.calls.length + second.exchange.mock.calls.length).toBe(1);
    const ready = await first.oauth.sessions.read({ ...actor, id });
    expect(ready).toMatchObject({ status: "connected", handoffCiphertext: null, leaseOwner: null });
    expect(JSON.stringify(ready?.result)).not.toContain(token.access);
    const result = await second.client.models.finishOAuth({ loginId: id });
    expect(result).toMatchObject({ id: existing[0]!.id, label: "Manual", authKind: "oauth" });
    await expect(first.client.models.finishOAuth({ loginId: id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await credentialAudit(actor)).toEqual([issued]);
    await second.client.models.disconnect({ provider: "anthropic" });
    await second.client.models.disconnect({ provider: "anthropic" });
    expect(await credentialAudit(actor)).toEqual([
      issued,
      { ...issued, action: "credential.deleted" },
    ]);
  });

  it("makes a device login result visible across processes without transferring the exchange", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({ provider: "github-copilot" });
    await expect(second.client.models.completeOAuth({ loginId: started.loginId })).resolves.toEqual(
      { status: "pending" },
    );
    first.providerResult.resolve(token);
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: started.loginId })).toEqual({
        status: "ready",
      }),
    );
    expect(second.providerStarted).not.toHaveBeenCalled();
    await expect(
      second.client.models.finishOAuth({ loginId: started.loginId }),
    ).resolves.toMatchObject({ provider: "github-copilot", authKind: "oauth" });
  });

  it.each([false, true])(
    "retains a reconnect model only while the replacement account lists it (available %s)",
    async (available) => {
      const actor = await member();
      const secrets = new EncryptedSecretStore(key);
      const secretId = randomUUID();
      const old = {
        ...token,
        clientId: "synthetic-client",
        issuer: "https://auth.openai.com",
        subject: "synthetic-subject",
        hostId: `urn:uuid:${randomUUID()}`,
        idToken: "synthetic-id",
        scopes: ["chatgpt.tokens.use.direct"],
        chatgptPlanModels: [
          { id: "model-a", name: "Model A" },
          { id: "model-b", name: "Model B" },
        ],
      };
      const stored = await secrets.put(
        serializeModelSecret({ kind: "oauth", credential: old }),
        {
          ...actor,
          operationId: "fixture",
          traceId: "fixture",
          signal: new AbortController().signal,
        },
        { recordId: secretId },
      );
      await a.prisma.secret.create({
        data: {
          id: secretId,
          userId: actor.userId,
          spaceId: null,
          kind: "model",
          ciphertext: stored.ciphertext,
        },
      });
      const connected = await a.prisma.userModelCredential.create({
        data: { userId: actor.userId, provider: "chatgpt-plan", label: "Fixture", secretId },
      });
      await a.prisma.spaceModelPreference.create({
        data: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          credentialId: connected.id,
          modelId: "model-a",
          isDefault: true,
        },
      });
      const first = process(a, actor, undefined, secrets);
      const begin = first.oauth.begin.bind(first.oauth);
      vi.spyOn(first.oauth, "begin").mockImplementation((input, persist) =>
        begin({ ...input, login: undefined }, persist),
      );
      const started = await first.client.models.beginOAuth({ provider: "chatgpt-plan" });
      const replacement = {
        ...old,
        access: "replacement-access",
        refresh: "replacement-refresh",
        chatgptPlanModels: available ? old.chatgptPlanModels : [{ id: "model-b", name: "Model B" }],
      };
      first.providerResult.resolve(replacement);
      await vi.waitFor(async () =>
        expect(await first.client.models.completeOAuth({ loginId: started.loginId })).toEqual({
          status: "ready",
        }),
      );
      await first.client.models.finishOAuth({ loginId: started.loginId });
      expect(await first.client.models.credentials()).toEqual([
        expect.objectContaining({ id: connected.id, modelId: available ? "model-a" : "model-b" }),
      ]);
    },
  );

  it("retains a newer model selection while reconnect prepares the replacement secret", async () => {
    const actor = await member();
    const entered = gate<void>();
    const release = gate<void>();
    const secrets = new EncryptedSecretStore(key);
    const first = process(a, actor, undefined, secrets);
    const second = process(b, actor);
    const connected = await second.client.models.connect({
      provider: "anthropic",
      apiKey: "synthetic-key",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "low",
    });
    const put = secrets.put.bind(secrets);
    vi.spyOn(secrets, "put").mockImplementation(async (...args) => {
      if (args[1].operationId === "cred") {
        entered.resolve();
        await release.promise;
      }
      return put(...args);
    });
    const start = await first.client.models.beginOAuth({ provider: "anthropic" });
    await first.client.models.submitOAuthCode({ loginId: start.loginId, code: "fixture" });
    await entered.promise;
    try {
      await second.client.models.setDefault({
        provider: "anthropic",
        modelId: "claude-opus-4-8",
        modelCredentialId: connected.id,
        expectedRevision: connected.connectionRevision,
        thinkingLevel: "high",
      });
    } finally {
      release.resolve();
    }
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: start.loginId })).toEqual({
        status: "ready",
      }),
    );
    await second.client.models.finishOAuth({ loginId: start.loginId });
    expect(await second.client.models.credentials()).toEqual([
      expect.objectContaining({
        id: connected.id,
        modelId: "claude-opus-4-8",
        thinkingLevel: "high",
        authKind: "oauth",
      }),
    ]);
  });

  it("keeps model settings saved after a reconnect begins and preserves connection effort", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const connected = await second.client.models.connect({
      provider: "anthropic",
      apiKey: "synthetic-before-reconnect",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "low",
      maxTokens: 1024,
    });
    expect(await second.client.models.credentials()).toEqual([
      expect.objectContaining({
        id: connected.id,
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "low",
      }),
    ]);
    const started = await first.client.models.beginOAuth({ provider: "anthropic" });
    await second.client.models.saveModelSettings({
      credentialId: connected.id,
      modelId: "claude-sonnet-4-6",
      settings: { contextWindow: 64000, maxTokens: 2048 },
    });
    await first.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: started.loginId })).toEqual({
        status: "ready",
      }),
    );
    const result = await second.client.models.finishOAuth({ loginId: started.loginId });
    expect(result).toMatchObject({
      id: connected.id,
      authKind: "oauth",
      maxTokens: 1024,
      modelSettings: { "claude-sonnet-4-6": { contextWindow: 64000, maxTokens: 2048 } },
    });
    expect(await second.client.models.credentials()).toEqual([
      expect.objectContaining({
        id: connected.id,
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "low",
        modelSettings: result.modelSettings,
      }),
    ]);
    const row = await a.prisma.userModelCredential.findUniqueOrThrow({
      where: { id: connected.id },
    });
    const secret = await a.prisma.secret.findUniqueOrThrow({ where: { id: row.secretId } });
    expect(
      parseModelSecret(await new EncryptedSecretStore(key).load(secret.ciphertext, secret.id)),
    ).toMatchObject({ kind: "oauth", credential: token, models: result.modelSettings });
  });

  it("keeps a desktop callback on the original process and shares the committed result", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const callback = "http://127.0.0.1:1455/auth/callback?code=fixture&state=fixture";
    const credential = {
      id: randomUUID(),
      provider: "chatgpt-plan",
      label: "Desktop fixture",
      hasKey: true,
      isDefault: false,
    };
    const exchanged = vi.fn();
    const save = gate<void>();
    const persist = vi.fn<Parameters<ModelOAuth["begin"]>[1]>(async (_result, lease) => {
      await save.promise;
      await a.prisma.$transaction(async (tx) => {
        await first.oauth.sessions.assertSaving(tx, lease);
        await first.oauth.sessions.recordConnected(tx, lease, credential);
      });
      return credential;
    });
    const started = await first.oauth.begin(
      {
        ...actor,
        provider: "chatgpt-plan",
        login: async (interaction) => {
          interaction.notify({
            type: "auth_url",
            url: "https://sign-in.example.test/authorize?state=fixture",
          });
          exchanged(
            await interaction.prompt({
              type: "manual_code",
              message: "Callback",
            }),
          );
          return token;
        },
      },
      persist,
    );
    const { loginId } = started;
    try {
      await expect(
        second.client.models.submitOAuthCode({ loginId, code: callback }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "Finish sign-in on the local installation where it started.",
      });
      await expect(
        second.client.models.submitOAuthCode({
          loginId: randomUUID(),
          code: callback,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(second.client.models.completeOAuth({ loginId })).resolves.toEqual({
        status: "pending",
      });
      expect(exchanged).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
      expect(
        (await first.oauth.sessions.read({ ...actor, id: loginId }))?.handoffCiphertext,
      ).toBeNull();

      await expect(
        first.client.models.submitOAuthCode({ loginId, code: callback }),
      ).resolves.toEqual({ ok: true });
      await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
      await expect(
        second.client.models.submitOAuthCode({ loginId, code: callback }),
      ).resolves.toEqual({ ok: true });
    } finally {
      save.resolve(undefined);
    }
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId })).toEqual({
        status: "ready",
      }),
    );
    await expect(
      second.client.models.submitOAuthCode({ loginId, code: callback }),
    ).resolves.toEqual({ ok: true });
    await expect(second.client.models.finishOAuth({ loginId })).resolves.toMatchObject(credential);
    expect(exchanged).toHaveBeenCalledExactlyOnceWith(callback);
    expect(persist).toHaveBeenCalledOnce();
  });

  it("does not save a pending first login after another process disconnects", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({ provider: "github-copilot" });
    await expect(second.client.models.disconnect({ provider: "github-copilot" })).resolves.toEqual({
      ok: true,
    });
    await expectLateProviderSave(first);
    await expect(
      second.client.models.completeOAuth({ loginId: started.loginId }),
    ).resolves.toMatchObject({ status: "error", error: expect.stringMatching(/interrupted/i) });
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("continues an unclaimed manual code after shutdown but never after expiry", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const expired = await first.client.models.beginOAuth({ provider: "anthropic" });
    await runAsSystem("expire synthetic model sign-in", () =>
      a.prisma.modelOAuthSession.update({
        where: { id: expired.loginId },
        data: { expiresAt: new Date(Date.now() - 5000) },
      }),
    );
    await expect(
      second.client.models.submitOAuthCode({ loginId: expired.loginId, code: "fixture" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const started = await first.client.models.beginOAuth({ provider: "anthropic" });
    await first.oauth.stop();
    await second.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: started.loginId })).toEqual({
        status: "ready",
      }),
    );
    expect(second.exchange).toHaveBeenCalledOnce();
    await first.oauth.sessions.clearExpired();
    expect(await a.prisma.modelOAuthSession.count({ where: { id: expired.loginId } })).toBe(0);
  });

  it("does not allow a second Space of the same account to observe or redeem another Space's code", async () => {
    const actor = await member();
    const otherSpaceId = randomUUID();
    const organizationId = actors.find((entry) => entry.userId === actor.userId)!.organizationId;
    await a.prisma.space.create({
      data: { id: otherSpaceId, organizationId, name: "Other Space" },
    });
    await a.prisma.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: otherSpaceId,
        userId: actor.userId,
        organizationId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const first = process(a, actor);
    const second = process(b, { ...actor, spaceId: otherSpaceId });
    const start = await first.client.models.beginOAuth({ provider: "anthropic" });
    await expect(
      second.client.models.completeOAuth({ loginId: start.loginId }),
    ).resolves.toMatchObject({ status: "error" });
    await expect(
      second.client.models.submitOAuthCode({ loginId: start.loginId, code: "fixture" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await second.client.models.cancelOAuth({ loginId: start.loginId });
    await first.client.models.submitOAuthCode({ loginId: start.loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await first.client.models.completeOAuth({ loginId: start.loginId })).toEqual({
        status: "ready",
      }),
    );
    expect(second.exchange).not.toHaveBeenCalled();
  });

  it("does not publish an authorization URL if disconnect lands during verifier encryption", async () => {
    const actor = await member();
    const entered = gate<void>();
    const release = gate<void>();
    const secrets = new EncryptedSecretStore(key);
    const put = secrets.put.bind(secrets);
    vi.spyOn(secrets, "put").mockImplementation(async (...args) => {
      if (args[1].operationId === "model.oauth.session") {
        entered.resolve();
        await release.promise;
      }
      return put(...args);
    });
    const first = process(a, actor, undefined, secrets);
    const second = process(b, actor);
    const begin = first.client.models.beginOAuth({ provider: "anthropic" });
    const finished = expect(begin).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await entered.promise;
    try {
      await expect(second.client.models.disconnect({ provider: "anthropic" })).resolves.toEqual({
        ok: true,
      });
    } finally {
      release.resolve();
    }
    await finished;
    expect(first.exchange).not.toHaveBeenCalled();
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("allows a new registration when disconnect acquires the provider lock first", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const beforeRegister = gate<void>();
    const release = gate<void>();
    const register = first.oauth.sessions.register.bind(first.oauth.sessions);
    vi.spyOn(first.oauth.sessions, "register").mockImplementationOnce(async (input) => {
      beforeRegister.resolve();
      await release.promise;
      return register(input);
    });
    const begin = first.client.models.beginOAuth({ provider: "anthropic" });
    await beforeRegister.promise;
    try {
      expect(await a.prisma.modelOAuthSession.count({ where: { userId: actor.userId } })).toBe(0);
      await expect(second.client.models.disconnect({ provider: "anthropic" })).resolves.toEqual({
        ok: true,
      });
    } finally {
      release.resolve();
    }
    const { loginId } = await begin;
    await first.client.models.submitOAuthCode({ loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId })).toEqual({ status: "ready" }),
    );
    expect(first.exchange).toHaveBeenCalledOnce();
  });

  it("preserves a login bound to a different credential after an exact disconnect", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const old = await second.client.models.connect({
      provider: "anthropic",
      apiKey: "synthetic-old-key",
    });
    const newer = await a.prisma.userModelCredential.create({
      data: {
        userId: actor.userId,
        provider: "anthropic",
        label: "Other account",
        secretId: randomUUID(),
        updatedAt: new Date(Date.now() + 1000),
      },
    });
    const { loginId } = await first.client.models.beginOAuth({
      provider: "anthropic",
      label: "Reconnected",
    });
    await second.client.models.disconnect({
      provider: "anthropic",
      credentialId: old.id,
      expectedRevision: old.connectionRevision,
    });
    await first.client.models.submitOAuthCode({ loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId })).toEqual({ status: "ready" }),
    );
    expect(
      await a.prisma.userModelCredential.findMany({ where: { userId: actor.userId } }),
    ).toMatchObject([{ id: newer.id, connectionRevision: 2, label: "Reconnected" }]);
    await vi.waitFor(async () =>
      expect(await credentialAudit(actor)).toEqual(
        [
          { action: "credential.changed", targetId: newer.id },
          { action: "credential.created", targetId: old.id },
          { action: "credential.deleted", targetId: old.id },
        ].map((event) => ({ ...event, spaceId: actor.spaceId, metadata: {} })),
      ),
    );
  });

  it("retires a first login after an intervening credential is created and explicitly disconnected", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({ provider: "anthropic" });
    const linked = await second.client.models.connect({
      provider: "anthropic",
      apiKey: "synthetic-intermediate-key",
    });
    await second.client.models.disconnect({
      provider: "anthropic",
      credentialId: linked.id,
      expectedRevision: linked.connectionRevision,
    });
    await expect(
      first.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(first.exchange).not.toHaveBeenCalled();
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("cannot save after the original Space membership is removed", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({ provider: "github-copilot" });
    await runAsTenant(actor, () =>
      a.prisma.spaceMember.delete({
        where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      }),
    );
    await expectLateProviderSave(first);
    await expect(second.oauth.sessions.read({ ...actor, id: started.loginId })).resolves.toBeNull();
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("does not persist a credential when Space deletion has already been claimed", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const { loginId } = await first.client.models.beginOAuth({ provider: "anthropic" });
    await a.prisma.space.update({ where: { id: actor.spaceId }, data: { deletingAt: new Date() } });
    await first.client.models.submitOAuthCode({ loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId })).toMatchObject({
        status: "error",
      }),
    );
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("does not overwrite a different connection revision saved while the provider was open", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({
      provider: "anthropic",
      label: "Older sign-in",
    });
    const latest = await second.client.models.connect({
      provider: "anthropic",
      label: "Newer connection",
      apiKey: "synthetic-new-key",
    });
    await first.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" });
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: started.loginId })).toMatchObject({
        status: "error",
      }),
    );
    expect(
      await a.prisma.userModelCredential.findMany({ where: { userId: actor.userId } }),
    ).toMatchObject([{ id: latest.id, label: "Newer connection", connectionRevision: 1 }]);
    expect(await a.prisma.secret.count({ where: { userId: actor.userId, kind: "model" } })).toBe(1);
  });

  it("waits for a claimed save and clears its result when another process disconnects", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const entered = gate<void>();
    const release = gate<void>();
    const instrumented = a.prisma.$extends({
      query: {
        secret: {
          async create({ args, query }) {
            const stored = await query(args);
            if (args.data.userId === actor.userId) {
              entered.resolve();
              await release.promise;
            }
            return stored;
          },
        },
      },
    });
    const writer = process({ ...a, prisma: instrumented as unknown as typeof a.prisma }, actor);
    const started = await writer.client.models.beginOAuth({ provider: "anthropic" });
    await writer.client.models.submitOAuthCode({ loginId: started.loginId, code: "fixture" });
    await entered.promise;
    let disconnected = false;
    const disconnect = second.client.models.disconnect({ provider: "anthropic" }).then((value) => {
      disconnected = true;
      return value;
    });
    void disconnect.catch(() => undefined);
    try {
      await expect(
        second.client.models.completeOAuth({ loginId: started.loginId }),
      ).resolves.toEqual({ status: "pending" });
      await vi.waitFor(async () => {
        const { rows } = await b.pool.query<{ blocked: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity AS waiter
            JOIN pg_stat_activity AS writer
              ON writer.pid = ANY(pg_blocking_pids(waiter.pid))
            WHERE waiter.application_name = 'model-sign-in-b'
              AND writer.application_name = 'model-sign-in-a'
              AND waiter.wait_event_type = 'Lock'
          ) AS blocked
        `);
        expect(rows[0]?.blocked).toBe(true);
      });
      expect(disconnected).toBe(false);
      let stopped = false;
      const stop = writer.oauth.stop().then(() => {
        stopped = true;
      });
      await new Promise<void>((done) => setImmediate(done));
      expect(stopped).toBe(false);
      release.resolve();
      await stop;
      expect(stopped).toBe(true);
    } finally {
      release.resolve();
      await disconnect.catch(() => undefined);
    }
    await expect(disconnect).resolves.toEqual({ ok: true });
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
    expect(await a.prisma.secret.count({ where: { userId: actor.userId, kind: "model" } })).toBe(0);
    await expect(
      first.client.models.completeOAuth({ loginId: started.loginId }),
    ).resolves.toMatchObject({ status: "error" });
  });

  it("reports an expired lease and refuses a provider response that returns late", async () => {
    const actor = await member();
    const first = process(a, actor);
    const second = process(b, actor);
    const started = await first.client.models.beginOAuth({ provider: "github-copilot" });
    const original = await first.oauth.sessions.read({ id: started.loginId, ...actor });
    expect(original!.expiresAt.getTime() - original!.createdAt.getTime()).toBeLessThan(310_000);
    await a.prisma.modelOAuthSession.update({
      where: { id: started.loginId },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });
    await expect(
      second.client.models.completeOAuth({ loginId: started.loginId }),
    ).resolves.toMatchObject({
      status: "error",
      error: expect.stringMatching(/interrupted/i),
    });
    await expectLateProviderSave(first);
    expect(await a.prisma.userModelCredential.count({ where: { userId: actor.userId } })).toBe(0);
  });

  it("rejects a competing begin while the prior sign-in has claimed its save", async () => {
    const actor = await member();
    const entered = gate<void>();
    const release = gate<void>();
    const secrets = new EncryptedSecretStore(key);
    const put = secrets.put.bind(secrets);
    vi.spyOn(secrets, "put").mockImplementation(async (...args) => {
      if (args[1].operationId === "cred") {
        entered.resolve();
        await release.promise;
      }
      return put(...args);
    });
    const first = process(a, actor, undefined, secrets);
    const second = process(b, actor);
    const start = await first.client.models.beginOAuth({ provider: "anthropic" });
    await first.client.models.submitOAuthCode({ loginId: start.loginId, code: "fixture" });
    await entered.promise;
    try {
      const saving = await first.oauth.sessions.read({ ...actor, id: start.loginId });
      expect(saving!.expiresAt.getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
      await expect(
        second.client.models.beginOAuth({ provider: "anthropic" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      release.resolve();
    }
    await vi.waitFor(async () =>
      expect(await second.client.models.completeOAuth({ loginId: start.loginId })).toEqual({
        status: "ready",
      }),
    );
    expect(await a.prisma.modelOAuthSession.count({ where: { userId: actor.userId } })).toBe(1);
  });
});
