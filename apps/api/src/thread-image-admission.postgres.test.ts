import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { listPiCatalog, parseCodexCatalog, resolveRuntimeModel } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { askUserActions } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertImageInputStatus,
  resolveThreadImageInput,
  threadModelImageInput,
} from "./thread-image-admission.js";
import type { ThreadTarget } from "./thread-target.js";
import { sendThreadMessage, threadImageInputStatus } from "./thread-target.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("thread-image-admission (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `tia-org-${suffix}`;
  const spaceId = `tia-space-${suffix}`;
  const secondSpaceId = `tia-space2-${suffix}`;
  const userId = `tia-user-${suffix}`;
  const peerUserId = `tia-peer-${suffix}`;
  const actor: Actor = { userId, spaceId, email: `${userId}@rakazo.test` };
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;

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
        { id: peerUserId, name: "Peer", email: `${peerUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "TIA Org", slug: `tia-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: secondSpaceId, organizationId, name: "Secondary", isDefault: false },
      ],
    });
    await prisma.member.createMany({
      data: [
        { id: `tia-m1-${suffix}`, organizationId, userId, role: "owner", createdAt: now },
        {
          id: `tia-m2-${suffix}`,
          organizationId,
          userId: peerUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: `tia-sm1-${suffix}`, organizationId, spaceId, userId, role: "owner", createdAt: now },
        {
          id: `tia-sm2-${suffix}`,
          organizationId,
          spaceId: secondSpaceId,
          userId: peerUserId,
          role: "owner",
          createdAt: now,
        },
        {
          id: `tia-sm3-${suffix}`,
          organizationId,
          spaceId,
          userId: peerUserId,
          role: "member",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        defaultModelProvider: "openrouter",
        defaultModelId: "deepseek/deepseek-v4-pro",
      },
      update: { defaultModelProvider: "openrouter", defaultModelId: "deepseek/deepseek-v4-pro" },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.spaceModelPreference.deleteMany({
      where: { spaceId: { in: [spaceId, secondSpaceId] } },
    });
    await prisma.userModelCredential.deleteMany({
      where: { userId: { in: [userId, peerUserId] } },
    });
    await prisma.secret.deleteMany({ where: { userId: { in: [userId, peerUserId] } } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, peerUserId] } } });
    await close();
  });

  async function seedBot(
    opts: {
      ownerUserId?: string;
      targetSpaceId?: string;
      modelProvider?: string | null;
      modelId?: string | null;
      modelCredentialId?: string | null;
      thinkingLevel?: string | null;
      sharedChat?: boolean;
      teamAccessKey?: string | null;
    } = {},
  ) {
    seq += 1;
    const owner = opts.ownerUserId ?? userId;
    const targetSpace = opts.targetSpaceId ?? spaceId;
    const bot = await prisma.bot.create({
      data: {
        spaceId: targetSpace,
        userId: owner,
        name: `Bot ${seq}`,
        color: "blue",
        modelProvider: opts.modelProvider === undefined ? "openrouter" : opts.modelProvider,
        modelId: opts.modelId === undefined ? "deepseek/deepseek-v4-pro" : opts.modelId,
        modelCredentialId: opts.modelCredentialId ?? null,
        thinkingLevel: opts.thinkingLevel ?? null,
        sharedChat: opts.sharedChat ?? false,
        teamAccessKey: opts.teamAccessKey ?? null,
      },
    });
    const thread = await prisma.thread.create({
      data: { spaceId: targetSpace, userId: owner, botId: bot.id },
    });
    return { bot, thread };
  }

  async function seedCredential(
    opts: {
      ownerUserId?: string;
      targetSpaceId?: string;
      provider?: string;
      ciphertext?: string;
      defaultModel?: string | null;
      supportsImages?: boolean;
      connectionRevision?: number;
      spaceDefaultModelId?: string | null;
      spaceThinkingLevel?: string | null;
    } = {},
  ) {
    seq += 1;
    const owner = opts.ownerUserId ?? userId;
    const targetSpace = opts.targetSpaceId ?? spaceId;
    const provider = opts.provider ?? "openai-compatible";
    const secret = await prisma.secret.create({
      data: {
        spaceId: null,
        userId: owner,
        kind: "model",
        ciphertext: opts.ciphertext ?? `cipher-${seq}-${suffix}`,
      },
    });
    const credential = await prisma.userModelCredential.create({
      data: {
        userId: owner,
        provider,
        label: `Conn ${seq}`,
        secretId: secret.id,
        supportsImages: opts.supportsImages ?? false,
        connectionRevision: opts.connectionRevision ?? 1,
      },
    });
    let pref = null;
    if (opts.spaceDefaultModelId !== undefined) {
      pref = await prisma.spaceModelPreference.create({
        data: {
          spaceId: targetSpace,
          userId: owner,
          credentialId: credential.id,
          modelId: opts.spaceDefaultModelId ?? opts.defaultModel ?? "openai/gpt-4o",
          isDefault: true,
          thinkingLevel: opts.spaceThinkingLevel ?? null,
        },
      });
    }
    return { secret, credential, pref };
  }

  async function seedImageArtifact(
    botId: string | null,
    opts: { mimeType?: string; name?: string; groupId?: string | null } = {},
  ) {
    seq += 1;
    return prisma.artifact.create({
      data: {
        spaceId,
        userId,
        botId,
        groupId: opts.groupId ?? null,
        name: opts.name ?? `picture-${seq}.png`,
        mimeType: opts.mimeType ?? "image/png",
        size: 4,
        hash: `hash-${seq}-${suffix}`,
        storageKey: `key-${seq}-${suffix}`,
      },
    });
  }

  it("enforces bot/member/team-reader access control, run/lease/quota/snapshot precedence, lockConnection FOR SHARE, and assertImageInputStatus", async () => {
    // 1. Access control: foreign user, foreign space, revoked memberGrant, cross-space member thread, and sharedChat team bot (even owned by actor!) without reader throw NOT_FOUND
    const foreignBot = await seedBot({ ownerUserId: peerUserId, targetSpaceId: secondSpaceId });
    const teamBot = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: spaceId,
      sharedChat: true,
      teamAccessKey: `tak-${suffix}`,
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    const ownSharedBot = await seedBot({
      ownerUserId: userId,
      targetSpaceId: spaceId,
      sharedChat: true,
      teamAccessKey: `own-tak-${suffix}`,
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
    });
    await expect(threadModelImageInput(prisma, actor, foreignBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(threadModelImageInput(prisma, actor, teamBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(threadModelImageInput(prisma, actor, ownSharedBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Revoked memberGrant (null) MUST still throw NOT_FOUND; cross-space member thread MUST also throw NOT_FOUND
    const revokedMemberThread = await prisma.thread.create({
      data: { spaceId, userId, memberBotId: teamBot.bot.id, memberGrant: null },
    });
    await expect(threadModelImageInput(prisma, actor, teamBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await prisma.thread.delete({ where: { id: revokedMemberThread.id } });

    const crossSpaceMemberThread = await prisma.thread.create({
      data: {
        spaceId: secondSpaceId,
        userId,
        memberBotId: foreignBot.bot.id,
        memberGrant: `xgrant-${suffix}`,
      },
    });
    await expect(threadModelImageInput(prisma, actor, foreignBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await prisma.thread.delete({ where: { id: crossSpaceMemberThread.id } });

    // Member grant thread (userId + memberBotId + memberGrant) resolves via Space/deployment default (ignoring bot's private model)
    const memberThread = await prisma.thread.create({
      data: { spaceId, userId, memberBotId: teamBot.bot.id, memberGrant: `grant-${suffix}` },
    });
    expect(await threadModelImageInput(prisma, actor, teamBot.bot.id)).toBe("unsupported");
    await prisma.thread.delete({ where: { id: memberThread.id } });

    // Team reader thread: another Space member's TeamReader row must NOT authorize actor; adding actor grants read access (isolating bot's private vision model)
    const teamThread = await prisma.thread.create({
      data: { spaceId, userId, teamBotId: ownSharedBot.bot.id },
    });
    await prisma.teamReader.create({
      data: { threadId: teamThread.id, spaceId, userId: peerUserId, grant: `tr-peer-${suffix}` },
    });
    await expect(threadModelImageInput(prisma, actor, ownSharedBot.bot.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await prisma.teamReader.create({
      data: { threadId: teamThread.id, spaceId, userId, grant: `tr-${suffix}` },
    });
    expect(await threadModelImageInput(prisma, actor, ownSharedBot.bot.id)).toBe("unsupported");
    await prisma.thread.delete({ where: { id: teamThread.id } });

    // 2. Lease fence, unpinned startup, scripted startup, quotaWait, snapshot revision, and lockConnection FOR SHARE
    const visionBot = await seedBot({ modelProvider: "openrouter", modelId: "openai/gpt-4o" });
    // Unpinned running run without active matching attemptModel returns unknown; scripted returns supported
    expect(
      await threadModelImageInput(prisma, actor, visionBot.bot.id, {
        id: "r-unpinned",
        status: "running",
        trigger: "user",
        modelPinned: false,
        leaseFence: 3,
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        attemptModel: {
          leaseFence: 2,
          provider: "openrouter",
          modelId: "openai/gpt-4o",
          modelCredentialId: null,
        },
      }),
    ).toBe("unknown");

    const noModelBot = await seedBot({ modelProvider: null, modelId: null });
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { defaultModelProvider: null, defaultModelId: null },
    });
    expect(
      await threadModelImageInput(
        prisma,
        actor,
        noModelBot.bot.id,
        {
          id: "r-scripted",
          status: "running",
          trigger: "user",
          modelProvider: null,
          modelId: null,
          leaseFence: 1,
        },
        { scripted: true, deployment: null, secrets: { load: vi.fn() } },
      ),
    ).toBe("supported");
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { defaultModelProvider: "openrouter", defaultModelId: "deepseek/deepseek-v4-pro" },
    });

    // Matching leaseFence attemptModel overrides pinned model; stale leaseFence falls back to pinned model
    for (const matching of [true, false]) {
      expect(
        await threadModelImageInput(prisma, actor, visionBot.bot.id, {
          id: `r-fence-${matching}`,
          status: "running",
          trigger: "user",
          modelPinned: true,
          leaseFence: 2,
          modelProvider: "openrouter",
          modelId: "openai/gpt-4o",
          attemptModel: {
            leaseFence: matching ? 2 : 1,
            provider: "openrouter",
            modelId: "deepseek/deepseek-v4-pro",
            modelCredentialId: null,
          },
        }),
      ).toBe(matching ? "unsupported" : "supported");
    }

    // quotaWait.target overrides botSettingsSnapshot and bot model
    expect(
      await threadModelImageInput(prisma, actor, visionBot.bot.id, {
        id: "r-quota",
        status: "waiting_limit",
        trigger: "user",
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        quotaWait: {
          revision: 1,
          beganAt: "2026-11-11T02:00:00.000Z",
          until: "2026-11-11T03:00:00.000Z",
          dispatchedFence: null,
          target: {
            provider: "openrouter",
            modelId: "deepseek/deepseek-v4-pro",
            modelCredentialId: null,
            connectionRevision: null,
            costOwner: "deployment",
            endpointDigest: "a".repeat(64),
          },
        },
      }),
    ).toBe("unsupported");

    // waiting_input snapshot: matching revision resolves snapshot model; mismatched revision or missing credential => unknown
    const snapCred = await seedCredential({ provider: "openai-compatible", connectionRevision: 2 });
    const snapBot = await seedBot({
      modelProvider: "openai-compatible",
      modelId: "text",
      modelCredentialId: snapCred.credential.id,
    });
    const snapConfig = {
      deployment: null,
      secrets: {
        load: async () =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "https://model.example.test/v1",
            enabledModelIds: ["vision", "text"],
            visionModelIds: ["vision"],
          }),
      },
    };
    for (const [runModel, rev, expected] of [
      ["text", 2, "unsupported"],
      ["vision", 2, "supported"],
      ["vision", 1, "unknown"],
    ] as const) {
      expect(
        await threadModelImageInput(
          prisma,
          actor,
          snapBot.bot.id,
          {
            id: "r-snap",
            status: "waiting_input",
            trigger: "user",
            modelProvider: null,
            modelId: null,
            botSettingsSnapshot: {
              instructions: "",
              revision: 1,
              modelProvider: "openai-compatible",
              modelId: runModel,
              modelCredentialId: snapCred.credential.id,
              connectionRevision: rev,
              thinkingLevel: null,
            },
          },
          snapConfig,
        ),
      ).toBe(expected);
    }

    // Snapshot referencing a deleted credential MUST return unknown (never fall back to static vision catalog)
    expect(
      await threadModelImageInput(prisma, actor, visionBot.bot.id, {
        id: "r-snap-del",
        status: "waiting_input",
        trigger: "user",
        modelProvider: null,
        modelId: null,
        botSettingsSnapshot: {
          instructions: "",
          revision: 1,
          modelProvider: "openrouter",
          modelId: "openai/gpt-4o",
          modelCredentialId: `deleted-cred-${suffix}`,
          connectionRevision: 1,
          thinkingLevel: null,
        },
      }),
    ).toBe("unknown");

    // lockConnection: true runs real PG FOR SHARE + detects concurrent Space preference switch under FOR UPDATE contention
    const lockCred1 = await seedCredential({
      provider: "openrouter",
      spaceDefaultModelId: "openai/gpt-4o",
      spaceThinkingLevel: "low",
    });
    const lockCred2 = await seedCredential({ provider: "openrouter" });
    const lockBot = await seedBot({ modelProvider: null, modelId: null });
    const resolvedLocked = await prisma.$transaction((tx) =>
      resolveThreadImageInput(tx, actor, lockBot.bot.id, undefined, undefined, true),
    );
    expect(resolvedLocked).toMatchObject({
      status: "supported",
      modelPin: {
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        modelCredentialId: lockCred1.credential.id,
        thinkingLevel: "low",
        usesDefaultThinkingLevel: true,
      },
    });

    // Real concurrent PG transaction race: tx1 holds FOR UPDATE on lockCred1 and switches Space default to lockCred2;
    // tx2 (lockConnection: true) MUST block on FOR SHARE until tx1 commits, then re-read selection and see credential mismatch => unknown
    let releaseLock!: () => void;
    let lockAcquired!: () => void;
    const lockedReady = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    const holdLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const tx1 = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM user_model_credentials WHERE id = ${lockCred1.credential.id} FOR UPDATE`;
      lockAcquired();
      await holdLock;
      await tx.spaceModelPreference.update({
        where: { id: lockCred1.pref!.id },
        data: { isDefault: false },
      });
      await tx.spaceModelPreference.create({
        data: {
          spaceId,
          userId,
          credentialId: lockCred2.credential.id,
          modelId: "deepseek/deepseek-v4-pro",
          isDefault: true,
        },
      });
    });
    await lockedReady;
    let tx2Settled = false;
    const tx2 = prisma
      .$transaction((tx) =>
        resolveThreadImageInput(tx, actor, lockBot.bot.id, undefined, undefined, true),
      )
      .then((res) => {
        tx2Settled = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 80));
    expect(tx2Settled).toBe(false);
    releaseLock();
    const [, tx2Result] = await Promise.all([tx1, tx2]);
    expect(tx2Result.status).toBe("unknown");

    // requiresSpaceModelBinding: true on inherited account default modelPin + blocked when Space revokes credential
    await prisma.spaceModelPreference.deleteMany({ where: { spaceId, userId } });
    await prisma.spaceModelPreference.create({
      data: {
        spaceId,
        userId,
        credentialId: lockCred1.credential.id,
        modelId: "openai/gpt-4o",
        isDefault: false,
      },
    });
    await prisma.user.update({
      where: { id: userId },
      data: {
        modelDefaultHistory: [
          {
            revision: 1,
            value: { provider: "openrouter", modelId: "openai/gpt-4o" },
            receipt: { clientNonce: "n1", requestHash: "h1" },
          },
        ],
      },
    });
    const inheritedResolved = await resolveThreadImageInput(prisma, actor, lockBot.bot.id);
    expect(inheritedResolved).toMatchObject({
      status: "supported",
      modelPin: {
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        modelCredentialId: lockCred1.credential.id,
        requiresSpaceModelBinding: true,
      },
    });
    // Inherited account default must still inspect stored secret even for a statically known vision model
    await expect(
      threadModelImageInput(prisma, actor, lockBot.bot.id, undefined, {
        deployment: null,
        secrets: { load: vi.fn().mockRejectedValue(new SecretStoreUnavailableError()) },
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await prisma.user.update({ where: { id: userId }, data: { modelDefaultHistory: [] } });
    await prisma.spaceModelPreference.deleteMany({ where: { spaceId, userId } });
    expect(
      await threadModelImageInput(prisma, actor, lockBot.bot.id, {
        id: "r-unbind",
        status: "queued",
        trigger: "user",
        modelPinned: true,
        requiresSpaceModelBinding: true,
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        modelCredentialId: lockCred1.credential.id,
      }),
    ).toBe("unknown");
    await prisma.userModelCredential.deleteMany({
      where: { id: { in: [lockCred1.credential.id, lockCred2.credential.id] } },
    });

    // assertImageInputStatus
    expect(() => assertImageInputStatus("supported", "b1")).not.toThrow();
    expect(() => assertImageInputStatus("unsupported", "b1")).toThrow(/cannot read images/i);
    expect(() => assertImageInputStatus("unknown", "b1")).toThrow(/not configured/i);
  });

  it("resolves connection-bound capabilities across openai-compatible, openrouter, anthropic, chatgpt-plan, openai-codex, and secret outages", async () => {
    // 1. openai-compatible: per-model images overrides legacy flags, disabled model => unknown, env default fallback, never borrows another connection
    const cVision = await seedCredential({
      provider: "openai-compatible",
      ciphertext: "vision-key",
      defaultModel: "shared-id",
      supportsImages: true,
    });
    const cText = await seedCredential({
      provider: "openai-compatible",
      ciphertext: "text-key",
      defaultModel: "shared-id",
      supportsImages: false,
    });
    const compatBot = await seedBot({
      modelProvider: "openai-compatible",
      modelId: "shared-id",
      modelCredentialId: cVision.credential.id,
    });
    const loadByKey = vi.fn(async (ct: string) =>
      JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://model.example.test/v1",
        enabledModelIds: ["shared-id"],
        visionModelIds: ct === "vision-key" ? ["shared-id"] : [],
      }),
    );
    expect(
      await threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
        secrets: { load: loadByKey },
        deployment: null,
      }),
    ).toBe("supported");
    expect(
      await threadModelImageInput(
        prisma,
        actor,
        compatBot.bot.id,
        {
          id: "r-fb",
          status: "running",
          trigger: "user",
          modelProvider: "openai-compatible",
          modelId: "shared-id",
          modelCredentialId: cText.credential.id,
          leaseFence: 2,
          attemptModel: {
            leaseFence: 2,
            provider: "openai-compatible",
            modelId: "shared-id",
            modelCredentialId: cText.credential.id,
          },
        },
        { secrets: { load: loadByKey }, deployment: null },
      ),
    ).toBe("unsupported");
    expect(loadByKey.mock.calls.map(([ct]) => ct)).toEqual(["vision-key", "text-key"]);

    // Per-model settings vs legacy flags & disabled model
    for (const [settings, expected] of [
      [{ images: true }, "supported"],
      [{ images: false }, "unsupported"],
      [{}, "unknown"],
    ] as const) {
      expect(
        await threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
          deployment: null,
          secrets: {
            load: async () =>
              JSON.stringify({
                kind: "openai_compatible",
                baseUrl: "http://127.0.0.1:8090/v1",
                enabledModelIds: ["shared-id", "other"],
                visionModelIds: ["shared-id"],
                models: { "shared-id": settings, other: { images: false } },
              }),
          },
        }),
      ).toBe(expected);
    }
    // Model not in enabledModelIds => unknown
    expect(
      await threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
        deployment: null,
        secrets: {
          load: async () =>
            JSON.stringify({
              kind: "openai_compatible",
              baseUrl: "http://127.0.0.1:8090/v1",
              enabledModelIds: ["only-other"],
              visionModelIds: ["shared-id"],
            }),
        },
      }),
    ).toBe("unknown");

    // Operator env vision fallback after reset
    vi.stubEnv("RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS", "shared-id");
    try {
      expect(
        await threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
          deployment: null,
          secrets: {
            load: async () =>
              JSON.stringify({
                kind: "openai_compatible",
                baseUrl: "http://127.0.0.1:8090/v1",
                enabledModelIds: ["shared-id"],
                visionModelIds: ["shared-id"],
                models: { "shared-id": {} },
              }),
          },
        }),
      ).toBe("supported");
    } finally {
      vi.unstubAllEnvs();
    }

    // Secret store outage => SERVICE_UNAVAILABLE; unreadable secret => unknown
    await expect(
      threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
        deployment: null,
        secrets: { load: vi.fn().mockRejectedValue(new SecretStoreUnavailableError()) },
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(
      await threadModelImageInput(prisma, actor, compatBot.bot.id, undefined, {
        deployment: null,
        secrets: { load: vi.fn().mockRejectedValue(new Error("corrupt")) },
      }),
    ).toBe("unknown");

    // 2. Unknown anthropic model cannot resolve runtime => unknown; OpenRouter unknown model aligns with contextWindow / PI_DEFAULT_MODEL
    const anthCred = await seedCredential({ provider: "anthropic" });
    const anthBot = await seedBot({
      modelProvider: "anthropic",
      modelId: "custom-receiver",
      modelCredentialId: anthCred.credential.id,
    });
    expect(
      resolveRuntimeModel({ provider: "anthropic", id: "custom-receiver" }).model,
    ).toBeUndefined();
    expect(
      await threadModelImageInput(prisma, actor, anthBot.bot.id, undefined, {
        deployment: null,
        secrets: {
          load: async () =>
            JSON.stringify({
              kind: "api_key",
              key: "k",
              models: { "custom-receiver": { images: true } },
            }),
        },
      }),
    ).toBe("unknown");

    const orCred = await seedCredential({ provider: "openrouter" });
    const orBot = await seedBot({
      modelProvider: "openrouter",
      modelId: "synthetic/future-receiver",
      modelCredentialId: orCred.credential.id,
    });
    for (const { contextWindow, legacy, deploymentDefault, expected } of [
      {
        contextWindow: undefined,
        legacy: undefined,
        deploymentDefault: false,
        expected: "unknown",
      },
      { contextWindow: 8192, legacy: undefined, deploymentDefault: false, expected: "supported" },
      { contextWindow: undefined, legacy: 16384, deploymentDefault: false, expected: "unknown" },
      {
        contextWindow: undefined,
        legacy: undefined,
        deploymentDefault: true,
        expected: "supported",
      },
    ] as const) {
      vi.stubEnv("PI_DEFAULT_PROVIDER", "openrouter");
      vi.stubEnv(
        "PI_DEFAULT_MODEL",
        deploymentDefault ? "synthetic/future-receiver" : "other-default",
      );
      try {
        expect(
          await threadModelImageInput(prisma, actor, orBot.bot.id, undefined, {
            deployment: null,
            secrets: {
              load: async () =>
                JSON.stringify({
                  kind: "api_key",
                  key: "k",
                  contextWindow: legacy,
                  models: { "synthetic/future-receiver": { images: true, contextWindow } },
                }),
            },
          }),
        ).toBe(expected);
      } finally {
        vi.unstubAllEnvs();
      }
    }

    // 3. Corrupt chatgpt-plan catalog => unknown
    const planCred = await seedCredential({ provider: "chatgpt-plan" });
    const planBot = await seedBot({
      modelProvider: "chatgpt-plan",
      modelId: "model-a",
      modelCredentialId: planCred.credential.id,
    });
    for (const badModel of [null, { id: "model-a", name: "Model A", input: "image" }]) {
      expect(
        await threadModelImageInput(prisma, actor, planBot.bot.id, undefined, {
          deployment: null,
          secrets: {
            load: async () =>
              JSON.stringify({
                kind: "oauth",
                credential: {
                  type: "oauth",
                  access: "a",
                  refresh: "r",
                  expires: 12345,
                  clientId: "c",
                  issuer: "https://auth.openai.com",
                  subject: "s",
                  hostId: "urn:uuid:13416834-2fa9-4a82-9b89-327b824534f6",
                  scopes: ["chatgpt.tokens.use.direct"],
                  idToken: "t",
                  chatgptPlanModels: [badModel],
                },
              }),
          },
        }),
      ).toBe("unknown");
    }

    // 4. openai-codex live catalog override & fallback when live omits modalities (waitMs: 0 on lockConnection)
    const codexCatalogBase = listPiCatalog().filter(({ provider }) => provider === "openai-codex");
    const anchors = codexCatalogBase
      .slice(0, Math.ceil(codexCatalogBase.length / 4))
      .map(({ id }) => ({
        slug: id,
        reasoningEfforts: [],
        supportsImages: false,
        supportsFastTier: false,
      }));
    const codexCred = await seedCredential({
      provider: "openai-codex",
      connectionRevision: 2,
      defaultModel: "gpt-6.1-terra",
    });
    const codexBot = await seedBot({
      modelProvider: "openai-codex",
      modelId: "gpt-6.1-terra",
      modelCredentialId: codexCred.credential.id,
    });
    const oauthJson = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 3_600_000,
      accountId: "acct-live",
    });
    for (const supportsImages of [true, false]) {
      const read = vi.fn(async () => [
        { slug: "gpt-6.1-terra", reasoningEfforts: [], supportsImages, supportsFastTier: false },
        ...anchors,
      ]);
      const res = await prisma.$transaction((tx) =>
        resolveThreadImageInput(
          tx,
          actor,
          codexBot.bot.id,
          undefined,
          { deployment: null, secrets: { load: async () => oauthJson }, codexCatalog: { read } },
          true,
        ),
      );
      expect(res.status).toBe(supportsImages ? "supported" : "unsupported");
      expect(read).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ accountId: "acct-live" }),
        expect.objectContaining({ waitMs: 0 }),
      );
    }
    for (const [modelId, expected] of [
      ["gpt-6.1-sol", "supported"],
      ["gpt-6.2-sol", "unknown"],
    ] as const) {
      await prisma.bot.update({ where: { id: codexBot.bot.id }, data: { modelId } });
      const read = vi.fn(async () =>
        parseCodexCatalog({
          models: [{ slug: modelId, visibility: "list", supported_in_api: true }],
        }),
      );
      expect(
        await threadModelImageInput(prisma, actor, codexBot.bot.id, undefined, {
          deployment: null,
          secrets: { load: async () => oauthJson },
          codexCatalog: { read },
        }),
      ).toBe(expected);
    }
  });

  it("enforces atomic image send admission, image edits, file intent, mixed-capability group rejection, nonce replay, and waiting recipient previews in real PG", async () => {
    const notify = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    const deps = { prisma, events: { notify } as never, jobs: { enqueue } as never };

    const textBot = await seedBot({
      modelProvider: "openrouter",
      modelId: "deepseek/deepseek-v4-pro",
    });
    const visionBot = await seedBot({ modelProvider: "openrouter", modelId: "openai/gpt-4o" });
    const imgArt = await seedImageArtifact(textBot.bot.id);
    const docArt = await seedImageArtifact(textBot.bot.id, {
      mimeType: "text/plain",
      name: "notes.txt",
    });

    const textTarget: ThreadTarget = {
      kind: "bot",
      botId: textBot.bot.id,
      threadId: textBot.thread.id,
      bot: {
        id: textBot.bot.id,
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
        computer: null,
      } as never,
    };
    const visionTarget: ThreadTarget = {
      kind: "bot",
      botId: visionBot.bot.id,
      threadId: visionBot.thread.id,
      bot: {
        id: visionBot.bot.id,
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        computer: null,
      } as never,
    };

    // 1. Text-only bot rejects image atomically (both confirm and omitted imageHandling); accepts file intent & plain text documents
    for (const imageHandling of ["confirm", undefined] as const) {
      await expect(
        sendThreadMessage(deps, actor, textTarget, {
          text: "Read this picture",
          artifactIds: [imgArt.id],
          clientNonce: `nonce-rej-${++seq}-${suffix}`,
          imageHandling,
        } as never),
      ).rejects.toMatchObject({ code: "CONFLICT", data: { imageInputStatus: "unsupported" } });
    }
    expect(await prisma.message.count({ where: { threadId: textBot.thread.id } })).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();

    const fileSend = await sendThreadMessage(deps, actor, textTarget, {
      text: "Save as file",
      artifactIds: [imgArt.id],
      clientNonce: `nonce-file-${++seq}-${suffix}`,
      imageHandling: "file",
    } as never);
    expect(fileSend.runId).toBeTruthy();
    const savedFileMsg = await prisma.message.findFirstOrThrow({
      where: { threadId: textBot.thread.id, seq: fileSend.seq },
    });
    expect(savedFileMsg.blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "file", artifactId: imgArt.id })]),
    );

    const docSend = await sendThreadMessage(deps, actor, textTarget, {
      text: "Read doc",
      artifactIds: [docArt.id],
      clientNonce: `nonce-doc-${++seq}-${suffix}`,
    } as never);
    expect(docSend.runId).toBeTruthy();

    // 2. Nonce replay succeeds even if bot switches to text-only afterward
    const visImg = await seedImageArtifact(visionBot.bot.id);
    const replayNonce = `nonce-replay-${++seq}-${suffix}`;
    const firstVis = await sendThreadMessage(deps, actor, visionTarget, {
      text: "Look",
      artifactIds: [visImg.id],
      clientNonce: replayNonce,
      imageHandling: "confirm",
    } as never);
    await prisma.bot.update({
      where: { id: visionBot.bot.id },
      data: { modelId: "deepseek/deepseek-v4-pro" },
    });
    const replayed = await sendThreadMessage(deps, actor, visionTarget, {
      text: "Look",
      artifactIds: [visImg.id],
      clientNonce: replayNonce,
      imageHandling: "confirm",
    } as never);
    expect(replayed.seq).toBe(firstVis.seq);
    expect(replayed.runId).toBe(firstVis.runId);
    await prisma.bot.update({
      where: { id: visionBot.bot.id },
      data: { modelId: "openai/gpt-4o" },
    });
    await prisma.run.updateMany({
      where: { threadId: visionBot.thread.id },
      data: { status: "completed" },
    });

    // 3. Image edit: ties edits to selected image, rejects busy runs, rejects mismatched/non-image reply
    const imageEdits = [
      {
        kind: "box" as const,
        points: [
          { x: 120, y: 200 },
          { x: 630, y: 500 },
        ],
        note: "Move label",
      },
      { kind: "pin" as const, points: [{ x: 840, y: 370 }], note: "Remove icon" },
    ];
    const origMsg = await prisma.message.create({
      data: {
        threadId: visionBot.thread.id,
        seq: 10,
        role: "bot",
        blocks: [
          { kind: "image", artifactId: visImg.id, name: visImg.name, mimeType: "image/png" },
        ] as never,
      },
    });
    await prisma.thread.update({
      where: { id: visionBot.thread.id },
      data: { nextMessageSeq: 11 },
    });
    const editRes = await sendThreadMessage(deps, actor, visionTarget, {
      replyToMessageId: origMsg.id,
      clientNonce: `nonce-edit-${++seq}-${suffix}`,
      imageHandling: "confirm",
      imageEdit: { artifactId: visImg.id, marks: imageEdits },
    } as never);
    const editTask = await prisma.task.findUniqueOrThrow({ where: { id: editRes.taskId! } });
    expect(editTask.prompt).toContain("generate_image");
    expect(editTask.prompt).toContain("2. pin (840,370): Remove icon");

    // Busy run blocks image edit with image_edit_busy
    await expect(
      sendThreadMessage(deps, actor, visionTarget, {
        replyToMessageId: origMsg.id,
        clientNonce: `nonce-edit-busy-${++seq}-${suffix}`,
        imageHandling: "confirm",
        imageEdit: { artifactId: visImg.id, marks: imageEdits },
      } as never),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "image_edit_busy" } });
    await prisma.run.updateMany({
      where: { threadId: visionBot.thread.id },
      data: { status: "completed" },
    });

    // Missing or mismatched replyToMessageId rejects with BAD_REQUEST
    await expect(
      sendThreadMessage(deps, actor, visionTarget, {
        replyToMessageId: "nonexistent-msg",
        clientNonce: `nonce-edit-bad-${++seq}-${suffix}`,
        imageHandling: "confirm",
        imageEdit: { artifactId: visImg.id, marks: imageEdits },
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 4. Mixed-capability group rejects atomically (zero messages/runs created)
    const group = await prisma.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: `MixGroup ${suffix}`,
        members: {
          create: [{ botId: visionBot.bot.id }, { botId: textBot.bot.id }],
        },
      },
    });
    const groupThread = await prisma.thread.create({
      data: { spaceId, userId, groupId: group.id },
    });
    const grpImg = await seedImageArtifact(null, { groupId: group.id });
    await expect(
      sendThreadMessage(
        deps,
        actor,
        { kind: "group", groupId: group.id, threadId: groupThread.id } as ThreadTarget,
        {
          text: "Both read this",
          artifactIds: [grpImg.id],
          mentions: [visionBot.bot.id, textBot.bot.id],
          clientNonce: `nonce-grp-${++seq}-${suffix}`,
          imageHandling: "confirm",
        } as never,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await prisma.message.count({ where: { threadId: groupThread.id } })).toBe(0);

    // 5. Waiting recipient preview: explicitly addressed ask card vs grouped ask card
    const askBot = await seedBot({ modelProvider: "openrouter", modelId: "openai/gpt-4o" });
    const tOld = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: askBot.bot.id,
        threadId: askBot.thread.id,
        prompt: "p1",
        status: "waiting_input",
      },
    });
    const rOld = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: askBot.bot.id,
        threadId: askBot.thread.id,
        taskId: tOld.id,
        status: "waiting_input",
        trigger: "user",
        modelPinned: true,
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
      },
    });
    const tNew = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: askBot.bot.id,
        threadId: askBot.thread.id,
        prompt: "p2",
        status: "waiting_input",
      },
    });
    const rNew = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: askBot.bot.id,
        threadId: askBot.thread.id,
        taskId: tNew.id,
        status: "waiting_input",
        trigger: "routine",
        modelPinned: true,
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
      },
    });
    const oldAsk = await prisma.message.create({
      data: {
        threadId: askBot.thread.id,
        seq: 1,
        role: "bot",
        runId: rOld.id,
        blocks: [{ kind: "ask", text: "Old Q", status: "pending" }] as never,
      },
    });
    const newAsk = await prisma.message.create({
      data: {
        threadId: askBot.thread.id,
        seq: 2,
        role: "bot",
        runId: rNew.id,
        blocks: [{ kind: "ask", text: "New Q", status: "pending" }] as never,
      },
    });
    const askTarget: ThreadTarget = {
      kind: "bot",
      botId: askBot.bot.id,
      threadId: askBot.thread.id,
      bot: {
        id: askBot.bot.id,
        modelProvider: "openrouter",
        modelId: "openai/gpt-4o",
        computer: null,
      } as never,
    };
    await expect(
      threadImageInputStatus({ prisma }, actor, askTarget, {
        text: "Use image",
        replyToMessageId: oldAsk.id,
      }),
    ).resolves.toEqual({ status: "supported" });
    await expect(
      threadImageInputStatus({ prisma }, actor, askTarget, {
        text: "Use image",
        replyToMessageId: newAsk.id,
      }),
    ).resolves.toEqual({ status: "unsupported", botId: askBot.bot.id });

    // Grouped multi-question ask card does not swallow composer text onto waiting_input run
    const grpAskBot = await seedBot({ modelProvider: "openrouter", modelId: "openai/gpt-4o" });
    const gTask = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: grpAskBot.bot.id,
        threadId: grpAskBot.thread.id,
        prompt: "q",
        status: "waiting_input",
      },
    });
    const gRun = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: grpAskBot.bot.id,
        threadId: grpAskBot.thread.id,
        taskId: gTask.id,
        status: "waiting_input",
        trigger: "user",
        modelPinned: true,
        modelProvider: "openrouter",
        modelId: "deepseek/deepseek-v4-pro",
      },
    });
    await prisma.message.create({
      data: {
        threadId: grpAskBot.thread.id,
        seq: 1,
        role: "bot",
        runId: gRun.id,
        blocks: [
          { kind: "ask", text: "City?", actions: askUserActions(["Seoul", "Berlin"], false, 0) },
          { kind: "ask", text: "Days?", actions: askUserActions(["Mon", "Fri"], true, 1) },
        ] as never,
      },
    });
    await expect(
      threadImageInputStatus(
        { prisma },
        actor,
        {
          kind: "bot",
          botId: grpAskBot.bot.id,
          threadId: grpAskBot.thread.id,
          bot: {
            id: grpAskBot.bot.id,
            modelProvider: "openrouter",
            modelId: "openai/gpt-4o",
            computer: null,
          } as never,
        },
        { text: "Start fresh with screenshot" },
      ),
    ).resolves.toEqual({ status: "supported" });
  });
});
