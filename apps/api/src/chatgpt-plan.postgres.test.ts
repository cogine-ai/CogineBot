import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_SCOPE,
  EncryptedSecretStore,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyChatGPTPlanCatalog,
  chatGPTPlanHostId,
  createChatGPTPlanLogin,
  createChatGPTPlanLoopback,
  disconnectChatGPTPlan,
  isLocalChatGPTPlanOrigin,
  listChatGPTPlanProfiles,
} from "./chatgpt-plan.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };

const placeholder = {
  provider: CHATGPT_PLAN_PROVIDER_ID,
  providerName: "ChatGPT",
  id: "connect",
  label: "ChatGPT",
  billing: "ChatGPT plan",
  auth: "oauth" as const,
  placeholder: true,
};

function signIdToken(params: { clientId: string; nonce: string; subject: string; email?: string }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: CHATGPT_PLAN_ISSUER,
      sub: params.subject,
      aud: params.clientId,
      exp: nowSec + 3600,
      iat: nowSec - 5,
      nonce: params.nonce,
      email: params.email ?? "shared@example.test",
    }),
  ).toString("base64url");
  const body = `${header}.${payload}`;
  const sig = sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
  return `${body}.${sig}`;
}

describe
  .skipIf(!enabled)
  .sequential("ChatGPT Plan OAuth, registrations, catalog & router (PostgreSQL)", () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const organizationId = `cgp-org-${suffix}`;
    const spaceId = `cgp-space-${suffix}`;
    const userId = `cgp-user-${suffix}`;
    const otherUserId = `cgp-other-${suffix}`;
    const actor: Actor = {
      userId,
      spaceId,
      email: `${userId}@example.test`,
      isDeploymentOwner: true,
    };
    const otherActor: Actor = {
      userId: otherUserId,
      spaceId,
      email: `${otherUserId}@example.test`,
      isDeploymentOwner: false,
    };

    let prisma: PrismaClient;
    let close: () => Promise<void>;
    const dirs: string[] = [];
    const controllers: AbortController[] = [];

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
          { id: userId, name: "Plan Owner", email: actor.email, avatarStyle: "robot" },
          { id: otherUserId, name: "Other User", email: otherActor.email, avatarStyle: "robot" },
        ],
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "CGP Org", slug: `cgp-org-${suffix}`, createdAt: now },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Primary", isDefault: true },
      });
      await prisma.member.createMany({
        data: [
          { id: `cgp-m1-${suffix}`, organizationId, userId, role: "owner", createdAt: now },
          {
            id: `cgp-m2-${suffix}`,
            organizationId,
            userId: otherUserId,
            role: "member",
            createdAt: now,
          },
        ],
      });
      await prisma.spaceMember.createMany({
        data: [
          {
            id: `cgp-sm1-${suffix}`,
            spaceId,
            organizationId,
            userId,
            role: "owner",
            createdAt: now,
          },
          {
            id: `cgp-sm2-${suffix}`,
            spaceId,
            organizationId,
            userId: otherUserId,
            role: "member",
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });
    });

    afterEach(async () => {
      for (const controller of controllers.splice(0)) controller.abort();
      await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    });

    afterAll(async () => {
      try {
        await prisma.auditEvent.deleteMany({ where: { organizationId } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      } finally {
        await close();
      }
    });

    async function cleanUserRows() {
      await prisma.spaceModelPreference.deleteMany({ where: { spaceId } });
      await prisma.userModelCredential.deleteMany({
        where: { userId: { in: [userId, otherUserId] } },
      });
      await prisma.secret.deleteMany({ where: { userId: { in: [userId, otherUserId] } } });
      await prisma.auditEvent.deleteMany({ where: { organizationId } });
    }

    async function createHarness() {
      await cleanUserRows();
      const dataDir = await mkdtemp(path.join(tmpdir(), "chatgpt-plan-pg-"));
      dirs.push(dataDir);
      const secrets = new EncryptedSecretStore("offline-chatgpt-pg-fixture-key");

      let issuedCounter = 0;
      const noncesByCode = new Map<string, string>();
      const subjectsQueue: string[] = [];
      const state = {
        failTokenExchange: false,
        revokeStatus: 200,
        revokeCalls: 0,
        tokenCalls: 0,
        modelsOverride: null as null | (() => Promise<Response> | Response),
        authUrls: [] as string[],
        modelRequests: [] as Array<{ url: string; authHeader: string | null }>,
      };

      const chatgptPlanFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            issuer: CHATGPT_PLAN_ISSUER,
            jwks_uri: `${CHATGPT_PLAN_ISSUER}/.well-known/jwks.json`,
            revocation_endpoint: `${CHATGPT_PLAN_ISSUER}/oauth/revoke`,
          });
        }
        if (url.endsWith("/.well-known/jwks.json")) {
          return Response.json({ keys: [JWK] });
        }
        if (url.endsWith("/api/accounts/oauth/token")) {
          state.tokenCalls += 1;
          if (state.failTokenExchange) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          const form = new URLSearchParams(String(init?.body ?? ""));
          const clientId = form.get("client_id") ?? "oaiapp_missing";
          const code = form.get("code") ?? "code";
          const nonce = noncesByCode.get(code) ?? "missing-nonce";
          const subject = subjectsQueue.shift() ?? `subject-${clientId}`;
          return Response.json({
            access_token: `access-${clientId}`,
            refresh_token: `refresh-${clientId}`,
            expires_in: 3600,
            token_type: "Bearer",
            scope: SCOPES,
            id_token: signIdToken({ clientId, nonce, subject }),
          });
        }
        if (url.endsWith("/oauth/revoke")) {
          state.revokeCalls += 1;
          return new Response(null, { status: state.revokeStatus });
        }
        if (url === "https://api.openai.com/v1/models") {
          const authHeader = new Headers(init?.headers).get("authorization");
          state.modelRequests.push({ url, authHeader });
          if (state.modelsOverride) {
            const fn = state.modelsOverride;
            state.modelsOverride = null;
            return await fn();
          }
          const token = authHeader?.replace("Bearer ", "") ?? "missing";
          return Response.json({
            models: [
              {
                slug: `model-${token}`,
                display_name: `Model ${token}`,
                visibility: "list",
                context_window: 128_000,
              },
              { slug: "hidden", display_name: "Hidden", visibility: "hide" },
            ],
          });
        }
        throw new Error(`Unexpected ChatGPT Plan fetch URL: ${url}`);
      }) as unknown as typeof fetch;

      const deps = { prisma, secrets, dataDir, chatgptPlanFetch };

      async function runDesktopLogin(
        input: Parameters<typeof createChatGPTPlanLogin>[2] = {},
        owner: Actor = actor,
        opts?: { beforePrompt?: () => Promise<void> },
      ) {
        const controller = new AbortController();
        controllers.push(controller);
        let authUrl = "";
        return createChatGPTPlanLogin(deps, owner, { callbackTransport: "desktop", ...input })({
          signal: controller.signal,
          notify(event) {
            if (event.type === "auth_url") {
              authUrl = event.url;
              state.authUrls.push(event.url);
            }
          },
          async prompt() {
            if (opts?.beforePrompt) await opts.beforePrompt();
            const parsed = new URL(authUrl);
            const authState = parsed.searchParams.get("state")!;
            const nonce = parsed.searchParams.get("nonce")!;
            const requestedClientId = parsed.searchParams.get("client_id")!;
            const clientId =
              requestedClientId === "dynamic_agent_client"
                ? `oaiapp_${++issuedCounter}`
                : requestedClientId;
            const code = `code-${randomUUID()}`;
            noncesByCode.set(code, nonce);
            const callback = new URL(parsed.searchParams.get("redirect_uri")!);
            callback.search = new URLSearchParams({
              state: authState,
              code,
              client_id: clientId,
            }).toString();
            return callback.href;
          },
        });
      }

      async function activateCredential(credential: unknown, owner: Actor = actor) {
        const stored = await secrets.put(
          serializeModelSecret({ kind: "oauth", credential: credential as never }),
          {
            ...owner,
            operationId: "fixture",
            traceId: "fixture",
            signal: AbortSignal.timeout(5_000),
          },
        );
        await prisma.secret.create({
          data: {
            id: stored.id,
            userId: owner.userId,
            spaceId: null,
            kind: "model",
            ciphertext: stored.ciphertext,
          },
        });
        const existing = await prisma.userModelCredential.findFirst({
          where: { userId: owner.userId, provider: CHATGPT_PLAN_PROVIDER_ID },
        });
        if (existing) {
          return prisma.userModelCredential.update({
            where: { id: existing.id },
            data: {
              secretId: stored.id,
              connectionRevision: { increment: 1 },
            },
          });
        }
        return prisma.userModelCredential.create({
          data: {
            userId: owner.userId,
            provider: CHATGPT_PLAN_PROVIDER_ID,
            label: "ChatGPT",
            secretId: stored.id,
          },
        });
      }

      function makeRouterClient(opts?: { webOrigin?: string; billed?: boolean; actor?: Actor }) {
        const cancelBeforeSave = vi.fn(async () => undefined);
        const oauthBegin = vi.fn(
          async (
            input: { provider: string; login?: (i: object, f: object) => Promise<unknown> },
            _persist: unknown,
          ) => ({
            loginId: "login-one",
            provider: input.provider,
            mode: "auth-url" as const,
            verificationUri: "https://auth.openai.com/api/accounts/authorize?state=fixture-state",
            expiresInSeconds: 600,
          }),
        );
        const routerDeps = {
          prisma,
          secrets,
          dataDir,
          chatgptPlanFetch,
          oauthLogins: { begin: oauthBegin, sessions: { cancelBeforeSave } },
          ...(opts?.billed ? { billing: {} } : {}),
          env: {
            webOrigin: opts?.webOrigin ?? "http://127.0.0.1:5180",
            defaultProvider: "scripted",
            defaultModel: "scripted-test-model",
            sandboxProvider: "fake",
            agentRuntime: "pi",
          },
        } as unknown as RouterDeps;
        const signal = new AbortController().signal;
        const client = createRouterClient(createRouter(routerDeps), {
          context: { actor: opts?.actor ?? actor, signal } as never,
        });
        return { client, oauthBegin, cancelBeforeSave, routerDeps, signal };
      }

      return {
        deps,
        secrets,
        dataDir,
        state,
        subjectsQueue,
        noncesByCode,
        nextClientId: () => `oaiapp_${++issuedCounter}`,
        runDesktopLogin,
        activateCredential,
        makeRouterClient,
      };
    }

    it("enforces host-ID permissions, loopback callback validation, origin gates, and router beginOAuth/connect contracts", async () => {
      const h = await createHarness();

      // 1. Host ID stability, owner-only permissions (0600), and concurrent serialization
      const hostIds = await Promise.all(
        Array.from({ length: 12 }, () => chatGPTPlanHostId(h.dataDir)),
      );
      expect(new Set(hostIds).size).toBe(1);
      expect(hostIds[0]).toMatch(/^urn:uuid:/);
      expect(await chatGPTPlanHostId(h.dataDir)).toBe(hostIds[0]);
      expect((await stat(path.join(h.dataDir, "chatgpt-plan-host-id"))).mode & 0o777).toBe(0o600);

      // 2. Loopback listener validates state & rejects token params, closes on success or abort
      const controller = new AbortController();
      controllers.push(controller);
      const listener = await createChatGPTPlanLoopback(controller.signal);
      listener.setAuthorizationUrl("https://auth.openai.com/api/accounts/authorize?state=expected");
      expect(new URL(listener.redirectUri).hostname).toBe("127.0.0.1");
      for (const query of [
        "state=wrong&code=x",
        "state=expected&state=wrong&code=x",
        "state=expected&code=x&access_token=secret",
      ]) {
        expect((await fetch(`${listener.redirectUri}?${query}`)).status).toBe(400);
      }
      const goodCb = `${listener.redirectUri}?state=expected&code=x&client_id=oaiapp_fixture&scope=openid`;
      const cbRes = await fetch(goodCb);
      expect(cbRes.status).toBe(200);
      expect(await cbRes.text()).not.toContain("oaiapp_fixture");
      await expect(listener.result).resolves.toBe(goodCb);
      await expect(fetch(goodCb)).rejects.toThrow();

      const abortCtrl = new AbortController();
      controllers.push(abortCtrl);
      const aborted = await createChatGPTPlanLoopback(abortCtrl.signal);
      const abortPromise = expect(aborted.result).rejects.toThrow("cancelled");
      abortCtrl.abort();
      await abortPromise;
      await expect(fetch(aborted.redirectUri)).rejects.toThrow();

      // 3. Local origin predicate
      expect(isLocalChatGPTPlanOrigin("http://127.0.0.1:5180")).toBe(true);
      expect(isLocalChatGPTPlanOrigin("https://app.example.com")).toBe(false);
      expect(isLocalChatGPTPlanOrigin("http://localhost.example.com")).toBe(false);

      // 4. Router: rejects API key for chatgpt-plan before persistence
      const localRouter = h.makeRouterClient();
      await expect(
        localRouter.client.models.connect({
          provider: CHATGPT_PLAN_PROVIDER_ID,
          apiKey: "fake-key-value",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Connect ChatGPT through Continue with ChatGPT.",
      });
      expect(await prisma.secret.count({ where: { userId } })).toBe(0);
      expect(await prisma.userModelCredential.count({ where: { userId } })).toBe(0);

      // 5. Router: rejects beginOAuth for hosted or billed deployments
      for (const opts of [
        { webOrigin: "https://app.example.test" },
        { webOrigin: "http://127.0.0.1:5180", billed: true },
      ]) {
        const blocked = h.makeRouterClient(opts);
        await expect(
          blocked.client.models.beginOAuth({
            provider: CHATGPT_PLAN_PROVIDER_ID,
            callbackTransport: "desktop",
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: expect.stringContaining("local desktop or local web"),
        });
        expect(blocked.oauthBegin).not.toHaveBeenCalled();
      }

      // 6. Router: reports desktop/loopback/default callbackTransport and keeps ordinary providers unchanged
      for (const transport of ["desktop", "loopback", undefined] as const) {
        const r = h.makeRouterClient();
        await expect(
          r.client.models.beginOAuth({
            provider: CHATGPT_PLAN_PROVIDER_ID,
            registrationId: "profile-one",
            newRegistration: false,
            callbackTransport: transport,
          }),
        ).resolves.toMatchObject({
          provider: CHATGPT_PLAN_PROVIDER_ID,
          callbackTransport: transport ?? "loopback",
        });
        expect(r.oauthBegin).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: actor.userId,
            spaceId: actor.spaceId,
            provider: CHATGPT_PLAN_PROVIDER_ID,
            signal: r.signal,
            login: expect.any(Function),
          }),
          expect.any(Function),
        );
      }

      const hostedAnthropic = h.makeRouterClient({ webOrigin: "https://app.example.test" });
      const anthropicRes = await hostedAnthropic.client.models.beginOAuth({
        provider: "anthropic",
      });
      expect(anthropicRes).not.toHaveProperty("callbackTransport");
      expect(hostedAnthropic.oauthBegin.mock.calls[0]?.[0]).not.toHaveProperty("login");
    });

    it("completes real OAuth logins, protects encrypted registrations under races/corruption/outages, and isolates account catalogs", async () => {
      const h = await createHarness();

      // 1. Local-web loopback login completes without calling manual prompt
      const loopCtrl = new AbortController();
      controllers.push(loopCtrl);
      const promptSpy = vi.fn(async () => "should-not-be-used");
      let browserReturn: Promise<Response> | undefined;
      const loopbackCred = await createChatGPTPlanLogin(h.deps, actor, {
        callbackTransport: "loopback",
        newRegistration: true,
        label: "Loopback",
      })({
        signal: loopCtrl.signal,
        prompt: promptSpy,
        notify(event) {
          if (event.type !== "auth_url") return;
          const parsed = new URL(event.url);
          const clientId = h.nextClientId();
          const code = `loop-code-${randomUUID()}`;
          h.noncesByCode.set(code, parsed.searchParams.get("nonce")!);
          const cb = new URL(parsed.searchParams.get("redirect_uri")!);
          cb.search = new URLSearchParams({
            state: parsed.searchParams.get("state")!,
            code,
            client_id: clientId,
          }).toString();
          browserReturn = fetch(cb);
        },
      });
      expect((await browserReturn)?.status).toBe(200);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(loopbackCred).toMatchObject({
        registrationId: expect.any(String),
        chatgptPlanModels: [expect.objectContaining({ id: "model-access-oaiapp_1" })],
      });

      // 2. Same-email registrations remain distinct with unique labels, and other users cannot see or select them
      await h.runDesktopLogin({ newRegistration: true, label: "Second" });
      const ownProfiles = await h.makeRouterClient().client.models.chatgptProfiles();
      expect(ownProfiles).toHaveLength(2);
      expect(new Set(ownProfiles.map((p) => p.id)).size).toBe(2);
      expect(new Set(ownProfiles.map((p) => p.label)).size).toBe(2);
      expect(ownProfiles.every((p) => p.status === "registered")).toBe(true);
      expect(JSON.stringify(ownProfiles)).not.toMatch(/clientId|idToken|subject|access|refresh/);

      expect(
        await h.makeRouterClient({ actor: otherActor }).client.models.chatgptProfiles(),
      ).toEqual([]);
      const tokenCallsBeforeCrossUser = h.state.tokenCalls;
      await expect(
        h.runDesktopLogin({ registrationId: ownProfiles[0]!.id }, otherActor),
      ).rejects.toThrow("not found");
      expect(h.state.tokenCalls).toBe(tokenCallsBeforeCrossUser);

      // 3. Exchange failure retains incomplete encrypted registration; concurrent subject mismatch is rejected
      h.state.failTokenExchange = true;
      await expect(
        h.runDesktopLogin({ newRegistration: true, label: "Retained" }),
      ).rejects.toThrow();
      h.state.failTokenExchange = false;

      const profilesWithIncomplete = await listChatGPTPlanProfiles(h.deps, actor);
      const incomplete = profilesWithIncomplete.find((p) => p.status === "incomplete")!;
      expect(incomplete).toMatchObject({
        label: expect.stringMatching(/^Retained/),
        status: "incomplete",
      });
      const rawSecretRow = await prisma.secret.findUniqueOrThrow({ where: { id: incomplete.id } });
      expect(rawSecretRow.ciphertext).not.toContain("oaiapp_");

      function gate() {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      }
      const ready = [gate(), gate()];
      const proceed = [gate(), gate()];
      h.subjectsQueue.push("verified-first", "different-second");
      const firstLogin = h.runDesktopLogin({ registrationId: incomplete.id }, actor, {
        beforePrompt: async () => {
          ready[0]!.release();
          await proceed[0]!.promise;
        },
      });
      const secondLogin = h.runDesktopLogin({ registrationId: incomplete.id }, actor, {
        beforePrompt: async () => {
          ready[1]!.release();
          await proceed[1]!.promise;
        },
      });
      const secondOutcome = secondLogin.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.all(ready.map((g) => g.promise));
        proceed[0]!.release();
        const completedFirst = await firstLogin;
        expect(completedFirst.registrationId).toBe(incomplete.id);
        proceed[1]!.release();
        expect(await secondOutcome).toMatchObject({
          error: expect.objectContaining({
            message: "ChatGPT account changed. Connect the intended account again.",
          }),
        });
        const persisted = await prisma.secret.findUniqueOrThrow({ where: { id: incomplete.id } });
        expect(JSON.parse(await h.secrets.load(persisted.ciphertext, persisted.id))).toMatchObject({
          label: "Retained",
          registration: {
            issuer: CHATGPT_PLAN_ISSUER,
            subject: "verified-first",
            email: "shared@example.test",
          },
        });
      } finally {
        for (const g of proceed) g.release();
        await Promise.allSettled([firstLogin, secondLogin]);
      }

      // 4. Corrupt registration ciphertext is skipped intact while other accounts still work; SecretStoreUnavailableError propagates
      const corruptId = ownProfiles[0]!.id;
      await prisma.secret.update({
        where: { id: corruptId },
        data: { ciphertext: "unreadable-fixture-ciphertext" },
      });
      const afterCorrupt = await listChatGPTPlanProfiles(h.deps, actor);
      expect(afterCorrupt.some((p) => p.id === corruptId)).toBe(false);
      await expect(h.runDesktopLogin({ registrationId: corruptId })).rejects.toThrow("not found");
      expect((await prisma.secret.findUniqueOrThrow({ where: { id: corruptId } })).ciphertext).toBe(
        "unreadable-fixture-ciphertext",
      );

      const loadSpy = vi
        .spyOn(h.secrets, "load")
        .mockRejectedValue(new SecretStoreUnavailableError());
      try {
        await expect(listChatGPTPlanProfiles(h.deps, actor)).rejects.toBeInstanceOf(
          SecretStoreUnavailableError,
        );
        await expect(h.runDesktopLogin({ newRegistration: true })).rejects.toBeInstanceOf(
          SecretStoreUnavailableError,
        );
      } finally {
        loadSpy.mockRestore();
      }

      // 5. Failed replacement (token failure or 403 model discovery) preserves active connection
      const firstActiveCred = await h.runDesktopLogin({ newRegistration: true, label: "Active1" });
      const activeRow = await h.activateCredential(firstActiveCred);
      const activeCipher = (
        await prisma.secret.findUniqueOrThrow({ where: { id: activeRow.secretId } })
      ).ciphertext;

      h.state.failTokenExchange = true;
      await expect(h.runDesktopLogin({ newRegistration: true })).rejects.toThrow();
      h.state.failTokenExchange = false;
      expect(
        (await prisma.userModelCredential.findUniqueOrThrow({ where: { id: activeRow.id } }))
          .secretId,
      ).toBe(activeRow.secretId);
      expect(
        (await prisma.secret.findUniqueOrThrow({ where: { id: activeRow.secretId } })).ciphertext,
      ).toBe(activeCipher);
      expect(
        (await listChatGPTPlanProfiles(h.deps, actor)).filter((p) => p.status === "connected"),
      ).toHaveLength(1);

      h.state.modelsOverride = () => Response.json({ error: "access_denied" }, { status: 403 });
      await expect(h.runDesktopLogin({ newRegistration: true })).rejects.toThrow(
        "model discovery failed",
      );
      expect(
        (await prisma.userModelCredential.findUniqueOrThrow({ where: { id: activeRow.id } }))
          .secretId,
      ).toBe(activeRow.secretId);

      // 6. Catalog discovery: separates account bearer tokens, degrades safely on 503/empty, discards stale in-flight catalog
      const firstCatalog = await applyChatGPTPlanCatalog(h.deps, actor, [placeholder]);
      const firstModelId = firstCatalog.find((e) => e.provider === CHATGPT_PLAN_PROVIDER_ID)!.id;
      expect(firstModelId).toBe(`model-${firstActiveCred.access}`);

      const unrelated = {
        provider: "other",
        id: "other-model",
        label: "Other",
        billing: "API key",
        auth: "api-key" as const,
      };
      for (const mode of ["unavailable", "empty"] as const) {
        // Use a fresh active secret so in-memory 60s catalogCache misses
        const fresh = await h.activateCredential(firstActiveCred);
        expect(fresh.id).toBe(activeRow.id);
        h.state.modelsOverride = () =>
          mode === "empty"
            ? Response.json({ models: [] })
            : Response.json({ error: "unavailable" }, { status: 503 });
        const degraded = await applyChatGPTPlanCatalog(h.deps, actor, [placeholder, unrelated]);
        expect(degraded).toContainEqual(unrelated);
        expect(degraded.filter((e) => e.provider === CHATGPT_PLAN_PROVIDER_ID)).toEqual([
          expect.objectContaining({ id: "connect", placeholder: true }),
        ]);
      }

      // Stale catalog returned after active account switched mid-flight is discarded
      await h.activateCredential(firstActiveCred);
      let discoveryStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        discoveryStarted = resolve;
      });
      let finishDiscovery!: (res: Response) => void;
      const delayed = new Promise<Response>((resolve) => {
        finishDiscovery = resolve;
      });
      h.state.modelsOverride = () => {
        discoveryStarted();
        return delayed;
      };
      const stalePromise = applyChatGPTPlanCatalog(h.deps, actor, [placeholder]);
      await started;
      const secondActiveCred = await h.runDesktopLogin({ newRegistration: true, label: "Active2" });
      await h.activateCredential(secondActiveCred);
      finishDiscovery(
        Response.json({
          models: [
            { slug: "old-account-model", display_name: "Old account model", visibility: "list" },
          ],
        }),
      );
      const staleResult = await stalePromise;
      expect(staleResult.some((m) => m.id === "old-account-model")).toBe(false);
      expect(
        staleResult
          .filter((e) => e.provider === CHATGPT_PLAN_PROVIDER_ID)
          .every((e) => e.placeholder),
      ).toBe(true);

      const secondCatalog = await applyChatGPTPlanCatalog(h.deps, actor, [placeholder]);
      expect(secondCatalog.map((m) => m.id)).toEqual([`model-${secondActiveCred.access}`]);
      expect(h.state.modelRequests.at(-1)).toEqual({
        url: "https://api.openai.com/v1/models",
        authHeader: `Bearer ${secondActiveCred.access}`,
      });
    });

    it("enforces disconnect concurrency, selective sign-out, corrupt recovery, revocation safety, and router disconnect DB/audit cascades", async () => {
      const h = await createHarness();

      // 1. Corrupt active credential allows reconnect (without idTokenHint) and disconnect recovery
      const regCred = await h.runDesktopLogin({ newRegistration: true, label: "Corruptable" });
      await h.activateCredential({ type: "oauth", access: "broken" });
      const corruptProfiles = await listChatGPTPlanProfiles(h.deps, actor);
      expect(corruptProfiles).toEqual([expect.objectContaining({ status: "registered" })]);
      const repaired = await h.runDesktopLogin({ registrationId: corruptProfiles[0]!.id });
      expect(repaired.registrationId).toBe(regCred.registrationId);
      expect(h.state.authUrls.at(-1)).not.toContain("id_token_hint");
      await expect(disconnectChatGPTPlan(h.deps, actor)).resolves.toEqual({ confirmed: false });

      // 2. Empty-snapshot race & reconnected-successor race reject with CONFLICT without revoking or deleting
      await cleanUserRows();
      const racedCred = await h.runDesktopLogin({ newRegistration: true, label: "Raced" });
      const removeSpy = vi.fn(async () => undefined);
      await expect(
        disconnectChatGPTPlan(h.deps, actor, removeSpy, {
          validateRemoval: async () => {
            // Simulate concurrent finalization inserting first credential after snapshot was null
            await h.activateCredential(racedCred);
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(removeSpy).not.toHaveBeenCalled();
      expect(h.state.revokeCalls).toBe(0);
      expect(await prisma.userModelCredential.count({ where: { userId } })).toBe(1);

      const replacementCred = await h.runDesktopLogin({
        newRegistration: true,
        label: "Replacement",
      });
      await expect(
        disconnectChatGPTPlan(h.deps, actor, removeSpy, {
          validateRemoval: async () => {
            // Simulate concurrent reconnect rotating secretId & connectionRevision
            await h.activateCredential(replacementCred);
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(removeSpy).not.toHaveBeenCalled();
      expect(h.state.revokeCalls).toBe(0);

      // 3. Exact disconnect (credentialId) signs out ONLY selected registration; cleanup failure aborts before revocation
      await cleanUserRows();
      const first = await h.runDesktopLogin({ newRegistration: true, label: "First" });
      const firstActive = await h.activateCredential(first);
      const second = await h.runDesktopLogin({ newRegistration: true, label: "Second" });

      const putFailSpy = vi
        .spyOn(h.secrets, "put")
        .mockRejectedValueOnce(new Error("Fixture storage unavailable"));
      await expect(
        disconnectChatGPTPlan(h.deps, actor, removeSpy, { credentialId: firstActive.id }),
      ).rejects.toThrow("Fixture storage unavailable");
      putFailSpy.mockRestore();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(h.state.revokeCalls).toBe(0);

      h.state.revokeStatus = 500;
      await expect(
        disconnectChatGPTPlan(h.deps, actor, undefined, { credentialId: firstActive.id }),
      ).resolves.toEqual({ confirmed: false });
      expect(h.state.revokeCalls).toBeGreaterThan(0);
      const firstRegRow = await prisma.secret.findUniqueOrThrow({
        where: { id: first.registrationId },
      });
      const secondRegRow = await prisma.secret.findUniqueOrThrow({
        where: { id: second.registrationId },
      });
      const firstRegData = JSON.parse(await h.secrets.load(firstRegRow.ciphertext, firstRegRow.id));
      expect(firstRegData).toMatchObject({
        signedOut: true,
        registration: { clientId: first.clientId },
      });
      expect(firstRegData.idTokenHint).toBeUndefined();
      expect(await h.secrets.load(secondRegRow.ciphertext, secondRegRow.id)).not.toContain(
        '"signedOut":true',
      );
      expect(await readFile(path.join(h.dataDir, "chatgpt-plan-host-id"), "utf8")).toBe(
        first.hostId,
      );

      // 4. Router models.disconnect: revision conflict checked BEFORE revocation; unconfirmed remote logout; full DB/audit cascade
      await cleanUserRows();
      h.state.revokeCalls = 0;
      h.state.revokeStatus = 500;
      const routerCred = await h.runDesktopLogin({ newRegistration: true, label: "RouterPlan" });
      const activeCred = await h.activateCredential(routerCred);
      await prisma.spaceModelPreference.create({
        data: {
          spaceId,
          userId,
          credentialId: activeCred.id,
          modelId: `model-${routerCred.access}`,
          isDefault: true,
        },
      });
      const router = h.makeRouterClient();
      await expect(
        router.client.models.disconnect({
          provider: CHATGPT_PLAN_PROVIDER_ID,
          credentialId: activeCred.id,
          expectedRevision: activeCred.connectionRevision + 1,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(h.state.revokeCalls).toBe(0);
      expect(router.cancelBeforeSave).not.toHaveBeenCalled();
      expect(await prisma.userModelCredential.count({ where: { id: activeCred.id } })).toBe(1);

      await expect(
        router.client.models.disconnect({ provider: CHATGPT_PLAN_PROVIDER_ID }),
      ).resolves.toEqual({ ok: true, remoteRevocationConfirmed: false });
      expect(h.state.revokeCalls).toBeGreaterThan(0);
      expect(router.cancelBeforeSave).toHaveBeenCalledWith(expect.anything(), {
        userId,
        provider: CHATGPT_PLAN_PROVIDER_ID,
      });
      expect(await prisma.userModelCredential.count({ where: { id: activeCred.id } })).toBe(0);
      expect(await prisma.spaceModelPreference.count({ where: { spaceId, userId } })).toBe(0);
      expect(await prisma.secret.count({ where: { id: activeCred.secretId } })).toBe(0);
      const planAudits = await prisma.auditEvent.findMany({
        where: { organizationId, targetId: activeCred.id },
      });
      expect(planAudits).toEqual([
        expect.objectContaining({
          action: "credential.deleted",
          targetType: "model_credential",
          targetId: activeCred.id,
        }),
      ]);

      // 5. Ordinary provider disconnect returns { ok: true } without remoteRevocationConfirmed and deletes DB rows + audits
      const anthSecret = await h.secrets.put("sk-ant-fixture", {
        ...actor,
        operationId: "fixture",
        traceId: "fixture",
        signal: AbortSignal.timeout(5_000),
      });
      await prisma.secret.create({
        data: {
          id: anthSecret.id,
          userId,
          spaceId: null,
          kind: "model",
          ciphertext: anthSecret.ciphertext,
        },
      });
      const anthCred = await prisma.userModelCredential.create({
        data: { userId, provider: "anthropic", label: "Anthropic", secretId: anthSecret.id },
      });
      await prisma.spaceModelPreference.create({
        data: {
          spaceId,
          userId,
          credentialId: anthCred.id,
          modelId: "claude-sonnet-4-5",
          isDefault: true,
        },
      });
      const revokeCallsBeforeAnth = h.state.revokeCalls;
      await expect(router.client.models.disconnect({ provider: "anthropic" })).resolves.toEqual({
        ok: true,
      });
      expect(h.state.revokeCalls).toBe(revokeCallsBeforeAnth);
      expect(await prisma.userModelCredential.count({ where: { id: anthCred.id } })).toBe(0);
      expect(await prisma.secret.count({ where: { id: anthSecret.id } })).toBe(0);
      expect(
        await prisma.auditEvent.count({
          where: { organizationId, targetId: anthCred.id, action: "credential.deleted" },
        }),
      ).toBe(1);
    });
  });
