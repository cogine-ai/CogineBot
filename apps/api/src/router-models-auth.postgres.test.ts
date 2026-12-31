import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import {
  CHATGPT_PLAN_ISSUER,
  CHATGPT_PLAN_PROVIDER_ID,
  CHATGPT_PLAN_SCOPE,
  CodexCatalogCache,
  EncryptedSecretStore,
  listPiCatalog,
  serializeModelSecret,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { REPLY_QUOTE_MAX_LENGTH } from "@rakazo/contracts";
import { parsePlatformModelAllowlist } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { modelSetup } from "./router/shared.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const SPARK_MODEL = "gpt-5.3-codex-spark";
const LUNA_MODEL = "gpt-6-luna";

describe
  .skipIf(!enabled)
  .sequential("router model setup gate, target send auth & codex auth (PostgreSQL)", () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const organizationId = `rma-org-${suffix}`;
    const spaceId = `rma-space-${suffix}`;
    const userId = `rma-user-${suffix}`;
    const otherUserId = `rma-other-${suffix}`;
    const memberId = `rma-mem-${suffix}`;
    const otherMemberId = `rma-mem2-${suffix}`;
    const spaceMemberId = `rma-sm-${suffix}`;
    const otherSpaceMemberId = `rma-sm2-${suffix}`;

    const baseActor: Actor = {
      spaceId,
      userId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: true,
    };

    const secretStore = new EncryptedSecretStore("offline-router-models-auth-fixture");
    async function sealSecret(plaintext: string, recordId: string) {
      const record = await secretStore.put(
        plaintext,
        {
          ...baseActor,
          operationId: "fixture",
          traceId: "fixture",
          signal: AbortSignal.timeout(5_000),
        },
        { recordId },
      );
      return record.ciphertext;
    }
    let prisma: PrismaClient;
    let close: () => Promise<void>;
    let priorDeploymentSettings: Awaited<
      ReturnType<PrismaClient["deploymentSettings"]["findUnique"]>
    > = null;
    let seq = 0;
    const nextId = (prefix: string) => `${prefix}-${suffix}-${++seq}`;

    function makeDeps(opts?: {
      agentRuntime?: string;
      defaultProvider?: string;
      defaultModel?: string;
      deploymentModelConfigured?: boolean;
      deploymentModelHostCredentials?: boolean;
      platformModelAllowlist?: ReturnType<typeof parsePlatformModelAllowlist>;
      secrets?: RouterDeps["secrets"];
    }) {
      const notify = vi.fn(async () => undefined);
      const enqueue = vi.fn(async () => undefined);
      const deps = {
        prisma,
        secrets: opts?.secrets ?? secretStore,
        events: { notify },
        jobs: { enqueue },
        env: {
          agentRuntime: opts?.agentRuntime ?? "pi",
          defaultProvider: opts?.defaultProvider ?? "openrouter",
          defaultModel: opts?.defaultModel ?? "test-model",
          deploymentModelConfigured: opts?.deploymentModelConfigured,
          deploymentModelHostCredentials: opts?.deploymentModelHostCredentials,
          platformModelAllowlist: opts?.platformModelAllowlist,
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
        dataDir: "/tmp/rakazo-router-models-auth-test",
      } as unknown as RouterDeps;
      const handler = new RPCHandler(createRouter(deps));
      const clientFor = (actor: Actor = baseActor) =>
        createRouterClient(createRouter(deps), { context: { actor } as never });
      const callRpc = async (actor: Actor, path: string, body: unknown) => {
        const { response } = await handler.handle(
          new Request(`http://127.0.0.1/rpc/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ json: body }),
          }),
          { prefix: "/rpc", context: { actor } },
        );
        return response!;
      };
      return { deps, notify, enqueue, handler, clientFor, callRpc };
    }

    async function seedModelCredential(opts: {
      ownerUserId?: string;
      provider: string;
      label: string;
      plaintext?: string;
      rawCiphertext?: string;
      createdAt?: Date;
      updatedAt?: Date;
    }) {
      const ownerId = opts.ownerUserId ?? userId;
      const secretId = nextId("sec");
      const ciphertext =
        opts.rawCiphertext ?? (await sealSecret(opts.plaintext ?? "sk-test-key", secretId));
      await prisma.secret.create({
        data: {
          id: secretId,
          userId: ownerId,
          spaceId: null,
          kind: "model",
          ciphertext,
        },
      });
      const credential = await prisma.userModelCredential.create({
        data: {
          id: nextId("cred"),
          userId: ownerId,
          provider: opts.provider,
          label: opts.label,
          secretId,
          ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
          ...(opts.updatedAt ? { updatedAt: opts.updatedAt } : {}),
        },
      });
      return { secretId, credential };
    }

    async function resetDeploymentSettings(data?: {
      ownerUserId?: string | null;
      defaultModelProvider?: string | null;
      defaultModelId?: string | null;
      deploymentModelCredentialCipher?: string | null;
    }) {
      if (!data) {
        await prisma.deploymentSettings.deleteMany({ where: { id: "default" } });
        return;
      }
      await prisma.deploymentSettings.upsert({
        where: { id: "default" },
        create: {
          id: "default",
          ownerUserId: data.ownerUserId ?? null,
          defaultModelProvider: data.defaultModelProvider ?? null,
          defaultModelId: data.defaultModelId ?? null,
          deploymentModelCredentialCipher: data.deploymentModelCredentialCipher ?? null,
        },
        update: {
          ownerUserId: data.ownerUserId ?? null,
          defaultModelProvider: data.defaultModelProvider ?? null,
          defaultModelId: data.defaultModelId ?? null,
          deploymentModelCredentialCipher: data.deploymentModelCredentialCipher ?? null,
        },
      });
    }

    async function clearModelCredentialsAndPrefs() {
      await prisma.spaceModelPreference.deleteMany({ where: { spaceId } });
      await prisma.userModelCredential.deleteMany({
        where: { userId: { in: [userId, otherUserId] } },
      });
      await prisma.secret.deleteMany({
        where: { userId: { in: [userId, otherUserId] } },
      });
      await prisma.actionAutoReviewPreference.deleteMany({ where: { spaceId } });
      await prisma.spaceMember.update({
        where: { spaceId_userId: { spaceId, userId } },
        data: {
          approvalModelProvider: null,
          approvalModelId: null,
          approvalModelCredentialId: null,
          approvalModelBackups: [],
          approvalModelRevision: 0,
          modelOverrideHistory: [],
          thinkingOverrideHistory: [],
        },
      });
      await prisma.user.update({
        where: { id: userId },
        data: {
          email: `${userId}@rakazo.test`,
          emailVerified: false,
          modelDefaultHistory: [],
          thinkingDefaultHistory: [],
        },
      });
    }

    beforeAll(async () => {
      const db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
      close = async () => {
        await prisma.$disconnect();
        await db.pool.end();
      };
      priorDeploymentSettings = await prisma.deploymentSettings.findUnique({
        where: { id: "default" },
      });
      const now = new Date();
      await prisma.user.createMany({
        data: [
          {
            id: userId,
            name: "Owner",
            email: `${userId}@rakazo.test`,
            emailVerified: false,
            avatarStyle: "robot",
          },
          {
            id: otherUserId,
            name: "Other Member",
            email: `${otherUserId}@rakazo.test`,
            emailVerified: true,
            avatarStyle: "robot",
          },
        ],
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "RMA Org", slug: `rma-org-${suffix}`, createdAt: now },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Primary", isDefault: true },
      });
      await prisma.member.createMany({
        data: [
          { id: memberId, organizationId, userId, role: "owner", createdAt: now },
          {
            id: otherMemberId,
            organizationId,
            userId: otherUserId,
            role: "member",
            createdAt: now,
          },
        ],
      });
      await prisma.spaceMember.createMany({
        data: [
          { id: spaceMemberId, spaceId, organizationId, userId, role: "owner", createdAt: now },
          {
            id: otherSpaceMemberId,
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

    afterAll(async () => {
      try {
        if (priorDeploymentSettings) {
          const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = priorDeploymentSettings;
          await prisma.deploymentSettings.upsert({
            where: { id: "default" },
            create: { id: "default", ...rest },
            update: rest,
          });
        } else {
          await prisma.deploymentSettings.deleteMany({ where: { id: "default" } });
        }
        await prisma.chatGroupMember.deleteMany({ where: { group: { spaceId } } });
        await prisma.chatGroup.deleteMany({ where: { spaceId } });
        await prisma.auditEvent.deleteMany({ where: { organizationId } });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      } finally {
        await close();
      }
    });

    it("enforces model setup gate across autoReview readiness, me allowlist/owner/local rules, bot settingsHistory, and replyQuote validation", async () => {
      await clearModelCredentialsAndPrefs();
      await resetDeploymentSettings();

      // 1. autoReview.get ChatGPT Plan approval model readiness without contacting provider
      const reviewModelId = "fixture-review-model";
      const { secretId: reviewSecretId, credential: reviewCred } = await seedModelCredential({
        provider: CHATGPT_PLAN_PROVIDER_ID,
        label: "ChatGPT Plan",
      });
      await prisma.actionAutoReviewPreference.create({
        data: { spaceId, userId, enabled: true },
      });
      const readinessCases = [
        {
          expiryOffset: -1,
          refreshOffset: 60_000,
          checkerAvailable: false,
          listsModel: true,
          backup: false,
        },
        {
          expiryOffset: -1,
          refreshOffset: -1,
          checkerAvailable: true,
          listsModel: true,
          backup: false,
        },
        {
          expiryOffset: 60_000,
          refreshOffset: 30_000,
          checkerAvailable: true,
          listsModel: true,
          backup: false,
        },
        {
          expiryOffset: 60_000,
          refreshOffset: 30_000,
          checkerAvailable: false,
          listsModel: false,
          backup: false,
        },
        {
          expiryOffset: 60_000,
          refreshOffset: 30_000,
          checkerAvailable: true,
          listsModel: true,
          backup: true,
        },
      ];
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Settings must not contact the provider"));
      try {
        const client = makeDeps({ agentRuntime: "pi" }).clientFor();
        for (const c of readinessCases) {
          const now = Date.now();
          const serialized = serializeModelSecret({
            kind: "oauth",
            credential: {
              type: "oauth",
              access: "fake-access",
              refresh: "fake-refresh",
              expires: now + c.expiryOffset,
              earliestRefreshAt: now + c.refreshOffset,
              issuer: CHATGPT_PLAN_ISSUER,
              clientId: "oaiapp_fake",
              hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
              subject: "fake-subject",
              idToken: "fake-id-token",
              scopes: [CHATGPT_PLAN_SCOPE],
              chatgptPlanModels: c.listsModel
                ? [{ id: reviewModelId, name: "Fixture review model" }]
                : [],
            },
          });
          await prisma.secret.update({
            where: { id: reviewSecretId },
            data: { ciphertext: await sealSecret(serialized, reviewSecretId) },
          });
          await prisma.spaceMember.update({
            where: { spaceId_userId: { spaceId, userId } },
            data: {
              approvalModelProvider: CHATGPT_PLAN_PROVIDER_ID,
              approvalModelId: reviewModelId,
              approvalModelCredentialId: c.backup ? "missing-primary" : reviewCred.id,
              approvalModelBackups: c.backup
                ? [
                    {
                      provider: CHATGPT_PLAN_PROVIDER_ID,
                      modelId: reviewModelId,
                      modelCredentialId: reviewCred.id,
                    },
                  ]
                : [],
              approvalModelRevision: 1,
            },
          });
          await expect(client.autoReview.get()).resolves.toEqual({
            enabled: true,
            checkerAvailable: c.checkerAvailable,
          });
        }
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }

      // 2. me: scripted runtime, configured deployment model, host credentials, unusable stored cipher
      await expect(makeDeps({ agentRuntime: "scripted" }).clientFor().me()).resolves.toMatchObject({
        needsModel: false,
      });
      await expect(
        makeDeps({ agentRuntime: "pi", deploymentModelConfigured: true }).clientFor().me(),
      ).resolves.toMatchObject({
        needsModel: false,
        hostCredentialProvider: null,
        hostCredentialSource: null,
      });
      await expect(
        makeDeps({
          agentRuntime: "pi",
          deploymentModelConfigured: true,
          deploymentModelHostCredentials: true,
        })
          .clientFor()
          .me(),
      ).resolves.toMatchObject({
        needsModel: false,
        hostCredentialProvider: "openrouter",
        hostCredentialSource: "host",
      });
      await resetDeploymentSettings({ deploymentModelCredentialCipher: "legacy-ciphertext" });
      await expect(makeDeps({ agentRuntime: "pi" }).clientFor().me()).resolves.toMatchObject({
        needsModel: true,
      });
      await resetDeploymentSettings();

      // 3. me: live mailbox emailVerified overrides cached caller email & owner flag
      await prisma.user.update({
        where: { id: userId },
        data: { email: `member-${suffix}@allowed.test`, emailVerified: true },
      });
      const allowlistDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        deploymentModelHostCredentials: true,
        platformModelAllowlist: parsePlatformModelAllowlist("@allowed.test"),
      });
      await expect(
        allowlistDeps
          .clientFor({ ...baseActor, email: "cached@outside.test", isDeploymentOwner: false })
          .me(),
      ).resolves.toMatchObject({
        needsModel: false,
        defaultProvider: "openrouter",
        defaultModel: "test-model",
        hostCredentialProvider: "openrouter",
      });
      await prisma.user.update({ where: { id: userId }, data: { emailVerified: false } });
      await expect(
        allowlistDeps
          .clientFor({ ...baseActor, email: "cached@allowed.test", isDeploymentOwner: true })
          .me(),
      ).resolves.toMatchObject({
        needsModel: true,
        defaultProvider: null,
        defaultModel: null,
        hostCredentialProvider: null,
        hostCredentialSource: null,
      });

      // 4. me & modelSetup: owner_only trusts stored DeploymentSettings.ownerUserId and rejects missing accounts
      const ownerOnlyDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        platformModelAllowlist: "owner_only",
      });
      await resetDeploymentSettings({ ownerUserId: userId });
      await expect(
        ownerOnlyDeps.clientFor({ ...baseActor, isDeploymentOwner: false }).me(),
      ).resolves.toMatchObject({ needsModel: false, defaultProvider: "openrouter" });
      await resetDeploymentSettings({ ownerUserId: otherUserId });
      await expect(
        ownerOnlyDeps.clientFor({ ...baseActor, isDeploymentOwner: true }).me(),
      ).resolves.toMatchObject({ needsModel: true, defaultProvider: null });

      const missingUserId = `missing-user-${suffix}`;
      await resetDeploymentSettings({ ownerUserId: missingUserId });
      const ghostSetup = await modelSetup(ownerOnlyDeps.deps, {
        ...baseActor,
        userId: missingUserId,
        isDeploymentOwner: true,
      });
      expect(ghostSetup).toMatchObject({
        platformAllowed: false,
        hasDeployment: false,
        needsModel: true,
      });
      await resetDeploymentSettings();

      // 5. me: local default usable with policy "none" / undefined when configured, unusable when unconfigured
      for (const policy of ["none", undefined] as const) {
        const localRes = await makeDeps({
          agentRuntime: "pi",
          deploymentModelConfigured: true,
          defaultProvider: "local",
          defaultModel: "local-model",
          platformModelAllowlist: parsePlatformModelAllowlist(policy),
        })
          .clientFor()
          .me();
        expect(localRes).toMatchObject({
          needsModel: false,
          defaultProvider: "local",
          defaultModel: "local-model",
        });
      }
      await expect(
        makeDeps({
          agentRuntime: "pi",
          deploymentModelConfigured: false,
          defaultProvider: "local",
          defaultModel: "fixture-local-model",
          platformModelAllowlist: "owner_only",
        })
          .clientFor()
          .me(),
      ).resolves.toMatchObject({ needsModel: true });

      // 6. bots.settingsHistory: system model label & live CodexCatalogCache thinking level
      const systemBot = await prisma.bot.create({
        data: { spaceId, userId, name: "History Bot", color: "#3b82f6" },
      });
      for (const [configured, label] of [
        [false, "Unavailable"],
        [true, "openrouter/test-model"],
      ] as const) {
        const hist = await makeDeps({
          agentRuntime: "pi",
          deploymentModelConfigured: configured,
        })
          .clientFor()
          .bots.settingsHistory({ botId: systemBot.id });
        expect(hist.current).toEqual(
          expect.arrayContaining([{ field: "model", source: "system", after: label }]),
        );
      }

      const liveChoice = { provider: "openai-codex", modelId: "live-only-thinking-fixture" };
      const { credential: codexLiveCred } = await seedModelCredential({
        provider: liveChoice.provider,
        label: "Codex Live",
        plaintext: serializeModelSecret({
          kind: "oauth",
          credential: {
            type: "oauth",
            access: "fake-oauth-access",
            refresh: "fake-oauth-refresh",
            expires: Date.now() + 3_600_000,
            accountId: "fixture-account",
          },
        }),
      });
      await prisma.user.update({
        where: { id: userId },
        data: {
          thinkingDefaultHistory: [
            {
              value: { model: liveChoice, level: "minimal" },
              revision: 1,
              receipt: { clientNonce: "fixture", requestHash: "fixture" },
            },
          ],
        },
      });
      const liveBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Live Thinking Bot",
          color: "#3b82f6",
          modelProvider: liveChoice.provider,
          modelId: liveChoice.modelId,
          modelCredentialId: codexLiveCred.id,
        },
      });
      const known = listPiCatalog().filter(({ provider }) => provider === liveChoice.provider);
      const anchors = known.slice(0, Math.ceil(known.length / 4)).map(({ id }) => ({
        slug: id,
        reasoningEfforts: [],
        supportsImages: false,
        supportsFastTier: false,
      }));
      const readSpy = vi.spyOn(CodexCatalogCache.prototype, "read").mockResolvedValue([
        {
          slug: liveChoice.modelId,
          reasoningEfforts: ["minimal", "medium"],
          supportsImages: false,
          supportsFastTier: false,
        },
        ...anchors,
      ]);
      try {
        const hist = await makeDeps({ agentRuntime: "pi" })
          .clientFor()
          .bots.settingsHistory({ botId: liveBot.id });
        expect(hist.current).toEqual(
          expect.arrayContaining([{ field: "thinkingLevel", source: "account", after: "minimal" }]),
        );
      } finally {
        readSpy.mockRestore();
      }

      // 7. threads.send replyQuote validation (HTTP 400 + issue path)
      const scripted = makeDeps({ agentRuntime: "scripted" });
      const missingTargetRes = await scripted.callRpc(baseActor, "threads/send", {
        botId: systemBot.id,
        text: "hello",
        replyQuote: "just this span",
      });
      expect(missingTargetRes.status).toBe(400);
      await expect(missingTargetRes.json()).resolves.toMatchObject({
        json: {
          data: {
            issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
          },
        },
      });
      const tooLongRes = await scripted.callRpc(baseActor, "threads/send", {
        botId: systemBot.id,
        text: "hello",
        replyToMessageId: "parent-1",
        replyQuote: "x".repeat(REPLY_QUOTE_MAX_LENGTH + 1),
      });
      expect(tooLongRes.status).toBe(400);
      await expect(tooLongRes.json()).resolves.toMatchObject({
        json: {
          data: {
            issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
          },
        },
      });
    });

    it("enforces target BYOK send authorization, shared-bot sender default, attachment pre-checks, idempotent receipts, and group mention scoping", async () => {
      await clearModelCredentialsAndPrefs();
      await resetDeploymentSettings({ ownerUserId: otherUserId });
      await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });

      const memberActor: Actor = {
        spaceId,
        userId,
        email: `${userId}@rakazo.test`,
        isDeploymentOwner: false,
      };
      const { secretId: ownedSecretId, credential: ownedCred } = await seedModelCredential({
        ownerUserId: userId,
        provider: "openai",
        label: "Member OpenAI",
        plaintext: "sk-member-key",
      });
      const { credential: foreignCred } = await seedModelCredential({
        ownerUserId: otherUserId,
        provider: "openai",
        label: "Other OpenAI",
        plaintext: "sk-other-key",
      });
      const { secretId: deletedSecretId, credential: missingSecretCred } =
        await seedModelCredential({
          ownerUserId: userId,
          provider: "openai",
          label: "Dangling OpenAI",
          plaintext: "sk-dangling-key",
        });
      await prisma.secret.delete({ where: { id: deletedSecretId } });

      async function createBotWithActiveRun(name: string, modelCredentialId: string | null) {
        const bot = await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name,
            color: "#3b82f6",
            modelProvider: modelCredentialId ? "openai" : null,
            modelId: modelCredentialId ? "user-model" : null,
            modelCredentialId,
          },
        });
        const thread = await prisma.thread.create({
          data: { spaceId, userId, botId: bot.id },
        });
        const task = await prisma.task.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: thread.id,
            prompt: "initial",
            status: "running",
          },
        });
        const run = await prisma.run.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: thread.id,
            taskId: task.id,
            status: "running",
            trigger: "user",
            startedAt: new Date(),
          },
        });
        return { bot, thread, task, run };
      }

      // 1. Owned BYOK succeeds without deployment model AND under owner_only (non-owner actor)
      const owned = await createBotWithActiveRun("Owned Bot", ownedCred.id);
      const noDeploy = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: false,
        defaultProvider: "openai",
        defaultModel: "host-model",
        platformModelAllowlist: [],
      });
      const firstSend = await noDeploy.clientFor(memberActor).threads.send({
        botId: owned.bot.id,
        text: "hello no deploy",
      });
      expect(firstSend).toMatchObject({ runId: owned.run.id, taskId: owned.task.id });
      expect(noDeploy.notify).toHaveBeenCalledWith(owned.thread.id, expect.any(Number));

      const ownerOnly = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "host-model",
        platformModelAllowlist: "owner_only",
      });
      const secondSend = await ownerOnly.clientFor(memberActor).threads.send({
        botId: owned.bot.id,
        text: "hello owner_only",
        clientNonce: "accepted-nonce-1",
      });
      expect(secondSend).toMatchObject({ runId: owned.run.id, taskId: owned.task.id });
      const persistedOwnedMsgs = await prisma.message.findMany({
        where: { threadId: owned.thread.id },
        orderBy: { seq: "asc" },
      });
      expect(persistedOwnedMsgs).toHaveLength(2);
      expect(persistedOwnedMsgs[1]?.clientNonce).toBe("accepted-nonce-1");

      // 2. Accepted clientNonce receipt returns BEFORE checking newly revoked model access
      await prisma.secret.delete({ where: { id: ownedSecretId } });
      const replay = await ownerOnly.clientFor(memberActor).threads.send({
        botId: owned.bot.id,
        text: "hello owner_only",
        clientNonce: "accepted-nonce-1",
      });
      expect(replay).toMatchObject({
        runId: owned.run.id,
        taskId: owned.task.id,
        seq: secondSend.seq,
        runIds: [owned.run.id],
      });
      expect(await prisma.message.count({ where: { threadId: owned.thread.id } })).toBe(2);

      // Restore owned secret for subsequent group/shared checks
      await prisma.secret.create({
        data: {
          id: ownedSecretId,
          userId,
          spaceId: null,
          kind: "model",
          ciphertext: await sealSecret("sk-member-key", ownedSecretId),
        },
      });

      // 3. Foreign & missing-secret BYOK post connect_model guidance and do NOT start/steer runs
      for (const [label, credId] of [
        ["Foreign Bot", foreignCred.id],
        ["Missing Secret Bot", missingSecretCred.id],
      ] as const) {
        const target = await createBotWithActiveRun(label, credId);
        const envDeps = makeDeps({
          agentRuntime: "pi",
          deploymentModelConfigured: false,
          defaultProvider: "openai",
          defaultModel: "host-model",
          platformModelAllowlist: label === "Foreign Bot" ? "owner_only" : [],
        });
        const res = await envDeps.clientFor(memberActor).threads.send({
          botId: target.bot.id,
          text: "hello blocked",
        });
        expect(res).toMatchObject({ modelRequired: true, runIds: [] });
        const msgs = await prisma.message.findMany({
          where: { threadId: target.thread.id },
          orderBy: { seq: "asc" },
        });
        expect(msgs).toHaveLength(2);
        expect(msgs[1]?.role).toBe("bot");
        expect(msgs[1]?.blocks).toEqual(
          expect.arrayContaining([{ kind: "first_run_action", action: "connect_model" }]),
        );
        expect(await prisma.steeringMessage.count({ where: { runId: target.run.id } })).toBe(0);
        expect(await prisma.run.count({ where: { threadId: target.thread.id } })).toBe(1);
        expect(envDeps.enqueue).not.toHaveBeenCalled();
      }

      // 4. askAboutScreen & imageEdit reject BEFORE accepting attachments when no usable model exists
      const noModelTarget = await createBotWithActiveRun(
        "Attachment Gate Bot",
        missingSecretCred.id,
      );
      const noModelDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: false,
        platformModelAllowlist: [],
      });
      await expect(
        noModelDeps.clientFor(memberActor).threads.askAboutScreen({
          botId: noModelTarget.bot.id,
          threadId: noModelTarget.thread.id,
          question: "What is this?",
          contentBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          clientNonce: "screen-crop",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Connect a model to start a run.",
      });
      await expect(
        noModelDeps.clientFor(memberActor).threads.send({
          botId: noModelTarget.bot.id,
          replyToMessageId: "original",
          imageHandling: "confirm",
          imageEdit: {
            artifactId: "original-image",
            marks: [{ kind: "pin", points: [{ x: 200, y: 300 }], note: "Make it larger" }],
          },
          clientNonce: "marked-image",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Connect a model to start a run.",
      });
      expect(await prisma.message.count({ where: { threadId: noModelTarget.thread.id } })).toBe(0);
      expect(noModelDeps.enqueue).not.toHaveBeenCalled();

      // 5. Shared team bot uses sender's default (never creator's private BYOK)
      const sharedBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Shared Team Bot",
          color: "#3b82f6",
          modelProvider: "openai",
          modelId: "user-model",
          modelCredentialId: ownedCred.id,
          sharedChat: true,
          teamAccessKey: `pub-${suffix}`,
        },
      });
      await prisma.thread.create({ data: { spaceId, userId, botId: sharedBot.id } });
      const memberGrant = `grant-${suffix}`;
      const sharedThread = await prisma.thread.create({
        data: { spaceId, userId, teamBotId: sharedBot.id },
      });
      await prisma.teamReader.create({
        data: { threadId: sharedThread.id, spaceId, userId, grant: memberGrant },
      });
      // source = "none": no deployment model -> modelRequired (does not use creator's private BYOK)
      const sharedNoneDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: false,
        platformModelAllowlist: [],
      });
      await expect(
        sharedNoneDeps.clientFor(memberActor).threads.send({
          botId: sharedBot.id,
          memberGrant,
          text: "hello shared none",
        }),
      ).resolves.toMatchObject({ modelRequired: true, runIds: [] });
      expect(await prisma.run.count({ where: { threadId: sharedThread.id } })).toBe(0);
      expect(sharedNoneDeps.enqueue).not.toHaveBeenCalled();

      // source = "unavailable": sender's modelDefaultHistory points to missing credential -> modelRequired
      await prisma.user.update({
        where: { id: userId },
        data: {
          modelDefaultHistory: [
            {
              value: { provider: "openai", modelId: "missing" },
              revision: 1,
              receipt: { clientNonce: "fixture", requestHash: "fixture" },
            },
          ],
        },
      });
      const sharedDeployDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "host-model",
        platformModelAllowlist: [],
      });
      await expect(
        sharedDeployDeps.clientFor(memberActor).threads.send({
          botId: sharedBot.id,
          memberGrant,
          text: "hello shared unavailable",
        }),
      ).resolves.toMatchObject({ modelRequired: true, runIds: [] });
      expect(await prisma.run.count({ where: { threadId: sharedThread.id } })).toBe(0);

      // source = "deployment": clear unavailable history -> starts new run via deployment model
      await prisma.user.update({ where: { id: userId }, data: { modelDefaultHistory: [] } });
      const sharedOk = await sharedDeployDeps.clientFor(memberActor).threads.send({
        botId: sharedBot.id,
        memberGrant,
        text: "hello shared deploy",
      });
      expect(sharedOk.runIds).toHaveLength(1);
      expect(await prisma.run.count({ where: { threadId: sharedThread.id } })).toBe(1);

      // 6. Group send authorizes ONLY the mentioned/targeted bots
      const configuredGroupBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Configured",
          color: "blue",
          modelProvider: "openai",
          modelId: "user-model",
          modelCredentialId: ownedCred.id,
        },
      });
      const unconfiguredGroupBot = await prisma.bot.create({
        data: { spaceId, userId, name: "Unconfigured", color: "red" },
      });
      const group = await prisma.chatGroup.create({
        data: {
          spaceId,
          userId,
          name: "Team",
          members: {
            create: [{ botId: configuredGroupBot.id }, { botId: unconfiguredGroupBot.id }],
          },
        },
      });
      const groupThread = await prisma.thread.create({
        data: { spaceId, userId, groupId: group.id },
      });
      const groupTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: configuredGroupBot.id,
          threadId: groupThread.id,
          prompt: "initial",
          status: "running",
        },
      });
      const groupRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: configuredGroupBot.id,
          threadId: groupThread.id,
          taskId: groupTask.id,
          status: "running",
          trigger: "user",
          startedAt: new Date(),
        },
      });

      const groupDeps = makeDeps({
        agentRuntime: "pi",
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "host-model",
        platformModelAllowlist: "owner_only",
      });
      // Explicit mention of configured bot succeeds & steers only configured bot
      const groupAllowed = await groupDeps.clientFor(memberActor).threads.send({
        groupId: group.id,
        text: "hello",
        mentions: [{ kind: "bot", id: configuredGroupBot.id }],
        clientNonce: "group-accepted-nonce-1",
      });
      expect(groupAllowed).toMatchObject({ runIds: [groupRun.id] });
      const steers = await prisma.steeringMessage.findMany({ where: { runId: groupRun.id } });
      expect(steers).toHaveLength(1);
      expect(steers[0]?.botId).toBe(configuredGroupBot.id);
      expect(await prisma.message.count({ where: { threadId: groupThread.id } })).toBe(1);

      // @Unconfigured and @everyone fail with 403 platform_model_forbidden without creating messages/runs
      for (const blockedText of ["@Unconfigured hello", "@everyone hello"]) {
        const res = await groupDeps.callRpc(memberActor, "threads/send", {
          groupId: group.id,
          text: blockedText,
          mentions: [],
        });
        expect(res.status).toBe(403);
        await expect(res.json()).resolves.toMatchObject({
          json: { message: "platform_model_forbidden" },
        });
      }
      expect(await prisma.message.count({ where: { threadId: groupThread.id } })).toBe(1);
      expect(await prisma.run.count({ where: { threadId: groupThread.id } })).toBe(1);

      // Replaying an already-accepted group clientNonce succeeds even after model access is revoked
      await prisma.secret.delete({ where: { id: ownedSecretId } });
      const groupReplay = await groupDeps.clientFor(memberActor).threads.send({
        groupId: group.id,
        text: "hello",
        mentions: [{ kind: "bot", id: configuredGroupBot.id }],
        clientNonce: "group-accepted-nonce-1",
      });
      expect(groupReplay).toMatchObject({
        runIds: [groupRun.id],
        seq: groupAllowed.seq,
      });
      expect(await prisma.message.count({ where: { threadId: groupThread.id } })).toBe(1);
    });

    it("isolates Codex OAuth vs API-key auth across models.list, models.setDefault, and bots.update", async () => {
      await clearModelCredentialsAndPrefs();
      await resetDeploymentSettings();

      const older = new Date("2026-01-01T00:00:00.000Z");
      const newer = new Date("2026-02-01T00:00:00.000Z");
      const oauthPlaintext = JSON.stringify({
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      });
      const apiPlaintext = "sk-test-api-key-12345678";

      const { secretId: apiSecretId, credential: apiCred } = await seedModelCredential({
        provider: "openai-codex",
        label: "API key",
        plaintext: apiPlaintext,
        createdAt: older,
        updatedAt: older,
      });
      const { secretId: oauthSecretId, credential: oauthCred } = await seedModelCredential({
        provider: "openai-codex",
        label: "ChatGPT",
        plaintext: oauthPlaintext,
        createdAt: newer,
        updatedAt: newer,
      });

      // 1. models.list hides Codex Spark when the space's preference uses ChatGPT OAuth even if a newer API key exists
      await prisma.spaceModelPreference.create({
        data: {
          spaceId,
          userId,
          credentialId: oauthCred.id,
          modelId: LUNA_MODEL,
          isDefault: true,
        },
      });
      const loadSpy = vi.spyOn(secretStore, "load");
      try {
        const listed = await makeDeps({ defaultProvider: "fake", defaultModel: "fake-model" })
          .clientFor()
          .models.list();
        expect(
          listed.some((entry) => entry.provider === "openai-codex" && entry.id === SPARK_MODEL),
        ).toBe(false);
        expect(
          listed.some((entry) => entry.provider === "openai-codex" && entry.id === LUNA_MODEL),
        ).toBe(true);
        expect(loadSpy).toHaveBeenCalledWith(expect.any(String), oauthSecretId);
        expect(loadSpy).not.toHaveBeenCalledWith(expect.any(String), apiSecretId);
      } finally {
        loadSpy.mockRestore();
      }

      // 2. models.setDefault selects Spark from API-key cred when newer OAuth cred is default
      await prisma.spaceModelPreference.create({
        data: {
          spaceId,
          userId,
          credentialId: apiCred.id,
          modelId: SPARK_MODEL,
          isDefault: false,
        },
      });
      const client = makeDeps({ defaultProvider: "fake", defaultModel: "fake-model" }).clientFor();
      await expect(
        client.models.setDefault({
          provider: "openai-codex",
          modelId: SPARK_MODEL,
          modelCredentialId: apiCred.id,
          expectedRevision: 1,
        }),
      ).resolves.toEqual({ ok: true });
      const afterSparkDefault = await prisma.spaceModelPreference.findMany({
        where: { spaceId, userId },
      });
      expect(afterSparkDefault.find((p) => p.credentialId === apiCred.id)).toMatchObject({
        modelId: SPARK_MODEL,
        isDefault: true,
        thinkingLevel: null,
      });
      expect(afterSparkDefault.find((p) => p.credentialId === oauthCred.id)?.isDefault).toBe(false);

      // 3. models.setDefault to Luna on OAuth cred does NOT overwrite the API-key Spark preference
      await prisma.spaceModelPreference.delete({
        where: { spaceId_userId_credentialId: { spaceId, userId, credentialId: oauthCred.id } },
      });
      await expect(
        client.models.setDefault({
          provider: "openai-codex",
          modelId: LUNA_MODEL,
          modelCredentialId: oauthCred.id,
          expectedRevision: 1,
        }),
      ).resolves.toEqual({ ok: true });
      const afterLunaDefault = await prisma.spaceModelPreference.findMany({
        where: { spaceId, userId },
      });
      expect(afterLunaDefault.find((p) => p.credentialId === oauthCred.id)).toMatchObject({
        modelId: LUNA_MODEL,
        isDefault: true,
        thinkingLevel: null,
      });
      expect(afterLunaDefault.find((p) => p.credentialId === apiCred.id)).toMatchObject({
        modelId: SPARK_MODEL,
        isDefault: false,
      });

      // 4. models.setDefault keeps the working API-key credential even when the other Codex secret is unreadable
      await prisma.secret.update({
        where: { id: oauthSecretId },
        data: { ciphertext: "corrupted-unreadable-ciphertext" },
      });
      await expect(
        client.models.setDefault({
          provider: "openai-codex",
          modelId: LUNA_MODEL,
          modelCredentialId: apiCred.id,
          expectedRevision: 1,
        }),
      ).resolves.toEqual({ ok: true });
      const afterCorruptFallback = await prisma.spaceModelPreference.findUniqueOrThrow({
        where: { spaceId_userId_credentialId: { spaceId, userId, credentialId: apiCred.id } },
      });
      expect(afterCorruptFallback).toMatchObject({
        modelId: LUNA_MODEL,
        isDefault: true,
        thinkingLevel: null,
      });

      // Restore OAuth secret for bots.update tests
      await prisma.secret.update({
        where: { id: oauthSecretId },
        data: { ciphertext: await sealSecret(oauthPlaintext, oauthSecretId) },
      });

      // 5. bots.update rename preserves unchanged Spark override without revalidating
      const renameBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Ada",
          color: "ink",
          modelProvider: "openai-codex",
          modelId: SPARK_MODEL,
          modelCredentialId: null,
        },
      });
      await prisma.thread.create({ data: { spaceId, userId, botId: renameBot.id } });
      await prisma.spaceModelPreference.deleteMany({ where: { spaceId, userId } });
      const renameRes = await client.bots.update({ botId: renameBot.id, name: "Ada renamed" });
      expect(renameRes).toMatchObject({
        id: renameBot.id,
        name: "Ada renamed",
        modelId: SPARK_MODEL,
      });

      // 6. bots.update rejects setting Spark on ChatGPT OAuth credential
      const authBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Codex Bot",
          color: "ink",
          modelProvider: "openai-codex",
          modelId: LUNA_MODEL,
          modelCredentialId: null,
        },
      });
      await prisma.thread.create({ data: { spaceId, userId, botId: authBot.id } });
      await expect(
        client.bots.update({
          botId: authBot.id,
          modelProvider: "openai-codex",
          modelId: SPARK_MODEL,
          modelCredentialId: oauthCred.id,
          expectedRevision: 1,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringMatching(/not available with your current sign-in/i),
      });
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: authBot.id } })).modelId).toBe(
        LUNA_MODEL,
      );

      // 7. bots.update accepts setting Spark on API-key credential
      await expect(
        client.bots.update({
          botId: authBot.id,
          modelProvider: "openai-codex",
          modelId: SPARK_MODEL,
          modelCredentialId: apiCred.id,
          expectedRevision: 1,
        }),
      ).resolves.toMatchObject({ id: authBot.id, modelId: SPARK_MODEL });
      expect(
        await prisma.bot.findUniqueOrThrow({
          where: { id: authBot.id },
          select: { modelId: true, modelCredentialId: true },
        }),
      ).toEqual({ modelId: SPARK_MODEL, modelCredentialId: apiCred.id });
    });
  });
