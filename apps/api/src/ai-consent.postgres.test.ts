import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { parsePlatformModelAllowlist } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { aiConsentStatus, allowAiConsent } from "./ai-consent.js";
import type { RouterDeps } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("ai-consent disclosure & grants (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `aic-org-${suffix}`;
  const spaceId = `aic-space-${suffix}`;
  const otherSpaceId = `aic-space2-${suffix}`;
  const userId = `aic-user-${suffix}`;
  const peerUserId = `aic-peer-${suffix}`;
  const ownerActor: Actor = {
    userId,
    spaceId,
    email: "member@allowed.test",
    isDeploymentOwner: false,
  };

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let savedDeployment: {
    ownerUserId: string | null;
    defaultModelProvider: string | null;
    defaultModelId: string | null;
  } | null = null;
  let seq = 0;
  const nextId = (p: string) => `${p}-${suffix}-${++seq}`;

  function makeDeps(overrides?: {
    env?: Partial<RouterDeps["env"]>;
    loadSecret?: (ciphertext: string, secretId: string) => Promise<string>;
    cloudAgent?: RouterDeps["cloudAgent"];
  }): RouterDeps {
    return {
      prisma,
      secrets: {
        load: vi.fn(overrides?.loadSecret ?? (async (ciphertext: string) => ciphertext)),
      },
      cloudAgent: overrides?.cloudAgent,
      env: {
        agentRuntime: "pi",
        deploymentModelConfigured: false,
        defaultProvider: "openai",
        defaultModel: "shared-model",
        ...overrides?.env,
      },
    } as unknown as RouterDeps;
  }

  async function seedModelCred(opts: {
    ownerUserId?: string;
    provider: string;
    label: string;
    payload: string;
  }) {
    const uid = opts.ownerUserId ?? userId;
    const secret = await prisma.secret.create({
      data: {
        id: nextId("sec"),
        userId: uid,
        spaceId: null,
        kind: "model",
        ciphertext: opts.payload,
      },
    });
    const cred = await prisma.userModelCredential.create({
      data: {
        userId: uid,
        provider: opts.provider,
        label: opts.label,
        secretId: secret.id,
      },
    });
    return { secret, cred };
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
      select: { ownerUserId: true, defaultModelProvider: true, defaultModelId: true },
    });
    const now = new Date();
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Member", email: "member@allowed.test", emailVerified: false },
        { id: peerUserId, name: "Creator", email: "creator@allowed.test", emailVerified: true },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "AIC Org", slug: `aic-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: otherSpaceId, organizationId, name: "Other", isDefault: false },
      ],
    });
    await prisma.member.createMany({
      data: [
        { id: nextId("m"), organizationId, userId, role: "member", createdAt: now },
        { id: nextId("m"), organizationId, userId: peerUserId, role: "owner", createdAt: now },
      ],
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: nextId("sm"), organizationId, spaceId, userId, role: "member", createdAt: now },
        {
          id: nextId("sm"),
          organizationId,
          spaceId,
          userId: peerUserId,
          role: "owner",
          createdAt: now,
        },
        {
          id: nextId("sm"),
          organizationId,
          spaceId: otherSpaceId,
          userId,
          role: "owner",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await prisma.aiDataConsent.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.spaceBackupModel.deleteMany({
      where: { spaceId: { in: [spaceId, otherSpaceId] } },
    });
    await prisma.spaceModelPreference.deleteMany({
      where: { spaceId: { in: [spaceId, otherSpaceId] } },
    });
    await prisma.spaceVoicePreference.deleteMany({
      where: { spaceId: { in: [spaceId, otherSpaceId] } },
    });
    await prisma.spaceMemoryConfig.deleteMany({
      where: { spaceId: { in: [spaceId, otherSpaceId] } },
    });
    await prisma.routine.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.teamReader.deleteMany({
      where: { thread: { spaceId: { in: [spaceId, otherSpaceId] } } },
    });
    await prisma.bot.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.userModelCredential.deleteMany({
      where: { userId: { in: [userId, peerUserId] } },
    });
    await prisma.userVoiceCredential.deleteMany({
      where: { userId: { in: [userId, peerUserId] } },
    });
    await prisma.secret.deleteMany({ where: { userId: { in: [userId, peerUserId] } } });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ownerUserId: peerUserId },
      update: { ownerUserId: peerUserId, defaultModelProvider: null, defaultModelId: null },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    if (savedDeployment) {
      await prisma.deploymentSettings.upsert({
        where: { id: "default" },
        create: { id: "default", ...savedDeployment },
        update: savedDeployment,
      });
    } else {
      await prisma.deploymentSettings.deleteMany({ where: { id: "default" } });
    }
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, peerUserId] } } });
    await close();
  });

  it("discloses exact pinned bot/routine/backup connections, helper models (ignoring foreign/retired secrets), OAuth catalog, paused-routine scoping, voice/memory/cloud, and 503 outage", async () => {
    const selected = await seedModelCred({
      provider: "openai-compatible",
      label: "Selected",
      payload: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://selected.example/v1",
        apiKey: "k1",
        enabledModelIds: ["same-model"],
        discoveredModelIds: ["hidden-model"],
      }),
    });
    const newer = await seedModelCred({
      provider: "openai-compatible",
      label: "Newer",
      payload: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://newer.example/v1",
        apiKey: "k2",
        enabledModelIds: ["extra-model"],
      }),
    });
    // Second custom endpoint using the SAME non-helper modelId via SpaceModelPreference must NOT be deduplicated away!
    await prisma.spaceModelPreference.create({
      data: {
        spaceId,
        userId,
        credentialId: newer.cred.id,
        modelId: "pinned-only",
        isDefault: false,
      },
    });
    // Foreign user credential must NEVER leak into userId's disclosure.
    await seedModelCred({
      ownerUserId: peerUserId,
      provider: "openai-compatible",
      label: "Foreign",
      payload: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://foreign.example/v1",
        apiKey: "k3",
        enabledModelIds: ["foreign-model"],
      }),
    });
    const backupCred = await seedModelCred({
      provider: "anthropic",
      label: "Backup",
      payload: JSON.stringify({ kind: "api_key", apiKey: "ant-k" }),
    });
    const oauthCred = await seedModelCred({
      provider: "openai-codex",
      label: "Codex",
      payload: JSON.stringify({
        kind: "oauth",
        provider: "openai-codex",
        credential: { type: "oauth", access: "a", refresh: "r", expires: 9_999_999_999_999 },
      }),
    });

    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: "PinnedBot",
        color: "#3b82f6",
        modelProvider: "openai-compatible",
        modelId: "pinned-only",
        modelCredentialId: selected.cred.id,
      },
    });
    await prisma.thread.create({ data: { spaceId, userId, botId: bot.id } });
    const otherBot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: "OtherBot",
        color: "#3b82f6",
        modelProvider: "anthropic",
        modelId: "claude-other-bot",
        modelCredentialId: backupCred.cred.id,
      },
    });
    await prisma.thread.create({ data: { spaceId, userId, botId: otherBot.id } });

    const activeRoutine = await prisma.routine.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        name: "ActiveR",
        prompt: "p",
        crons: ["0 9 * * *"],
        timezone: "UTC",
        active: true,
        modelProvider: "anthropic",
        modelId: "claude-active-routine",
        modelCredentialId: backupCred.cred.id,
      },
    });
    const pausedRoutine = await prisma.routine.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        name: "PausedR",
        prompt: "p",
        crons: ["0 9 * * *"],
        timezone: "UTC",
        active: false,
        modelProvider: "anthropic",
        modelId: "claude-paused-routine",
        modelCredentialId: backupCred.cred.id,
      },
    });
    await prisma.spaceBackupModel.create({
      data: {
        spaceId,
        userId,
        position: 0,
        provider: "anthropic",
        modelId: "claude-backup",
        modelCredentialId: backupCred.cred.id,
      },
    });

    // Seed two voice preferences (only default openai should appear for explicit uses:["voice"]) + memory config
    const vSec1 = await prisma.secret.create({
      data: { id: nextId("vsec"), userId, spaceId: null, kind: "voice", ciphertext: "v1" },
    });
    const vSec2 = await prisma.secret.create({
      data: { id: nextId("vsec"), userId, spaceId: null, kind: "voice", ciphertext: "v2" },
    });
    const vc1 = await prisma.userVoiceCredential.create({
      data: { userId, provider: "openai", secretId: vSec1.id },
    });
    const vc2 = await prisma.userVoiceCredential.create({
      data: { userId, provider: "elevenlabs", secretId: vSec2.id },
    });
    await prisma.spaceVoicePreference.createMany({
      data: [
        { spaceId, userId, credentialId: vc1.id, voiceId: "alloy", isDefault: true },
        { spaceId, userId, credentialId: vc2.id, voiceId: "el", isDefault: false },
      ],
    });
    const memSec = await prisma.secret.create({
      data: { id: nextId("msec"), userId, spaceId, kind: "memory", ciphertext: "m1" },
    });
    await prisma.spaceMemoryConfig.create({
      data: {
        spaceId,
        userId,
        provider: "supermemory",
        settings: { baseUrl: "https://mem.example.test" },
        secretId: memSec.id,
      },
    });

    const deps = makeDeps({
      cloudAgent: {
        key: "test",
        spaceId,
        provider: { describe: () => ({ id: "cursor", capabilities: { offline: false } }) },
      } as RouterDeps["cloudAgent"],
    });

    // 1. Targeted bot check: includes selected pin, distinct same-model newer endpoint, active routine, backup, helper models, codex OAuth catalog, cloud agent;
    // excludes foreign user models, disabled/discovered-only models, otherBot's pin, and pausedRoutine!
    const status = await aiConsentStatus(deps, ownerActor, { botId: bot.id, uses: ["model"] });
    expect(status.recipients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "OpenAI-compatible (https://selected.example)",
          detail: "pinned-only",
        }),
        expect.objectContaining({
          name: "OpenAI-compatible (https://selected.example)",
          detail: "same-model",
        }),
        expect.objectContaining({
          name: "OpenAI-compatible (https://newer.example)",
          detail: "pinned-only",
        }),
        expect.objectContaining({
          name: "OpenAI-compatible (https://newer.example)",
          detail: "extra-model",
        }),
        expect.objectContaining({ name: "Anthropic", detail: "claude-active-routine" }),
        expect.objectContaining({ name: "Anthropic", detail: "claude-backup" }),
        expect.objectContaining({ name: "Cursor", use: "model" }),
      ]),
    );
    expect(status.recipients.some((r) => r.detail === "gpt-6.1-sol")).toBe(true);
    expect(status.recipients.some((r) => r.detail === "gpt-5.3-codex-spark")).toBe(false);
    expect(status.recipients.some((r) => r.detail === "foreign-model")).toBe(false);
    expect(status.recipients.some((r) => r.detail === "hidden-model")).toBe(false);
    expect(status.recipients.some((r) => r.detail === "claude-other-bot")).toBe(false);
    expect(status.recipients.some((r) => r.detail === "claude-paused-routine")).toBe(false);
    expect(status.recipients.some((r) => r.use === "voice")).toBe(false);
    expect(activeRoutine.id).toBeTruthy();
    expect(oauthCred.cred.id).toBeTruthy();

    // 2. Paused routine is included ONLY when routineId is passed!
    const withPaused = await aiConsentStatus(deps, ownerActor, {
      botId: bot.id,
      routineId: pausedRoutine.id,
      uses: ["model"],
    });
    expect(withPaused.recipients.some((r) => r.detail === "claude-paused-routine")).toBe(true);

    // 3. Explicit uses:["voice"] discloses ONLY default voice provider; default query discloses both voice & memory
    const voiceOnly = await aiConsentStatus(deps, ownerActor, { uses: ["voice"] });
    expect(voiceOnly.recipients.map((r) => r.name)).toEqual(["OpenAI"]);
    const fullStatus = await aiConsentStatus(deps, ownerActor);
    expect(
      fullStatus.recipients
        .filter((r) => r.use === "voice")
        .map((r) => r.name)
        .sort(),
    ).toEqual(["ElevenLabs", "OpenAI"]);
    expect(fullStatus.recipients.some((r) => r.use === "memory")).toBe(true);
    expect(fullStatus.privacyUrl).toBe(
      "https://github.com/cogine-ai/CogineBot/blob/main/PRIVACY.md",
    );
    expect(
      (
        await aiConsentStatus(
          makeDeps({ env: { privacyPolicyUrl: "https://example.com/privacy" } }),
          ownerActor,
        )
      ).privacyUrl,
    ).toBe("https://example.com/privacy");

    // 4. Stale consent version is NOT treated as allowed; allowAiConsent rejects stale version/wrong scope/unknown key without writing; persists valid grants in PG
    const targetKey = fullStatus.recipients[0]!.key;
    await prisma.aiDataConsent.create({
      data: { userId, spaceId, recipientKey: targetKey, version: "stale-prior-version" },
    });
    expect(
      (await aiConsentStatus(deps, ownerActor)).recipients.find((r) => r.key === targetKey)
        ?.allowed,
    ).toBe(false);
    await prisma.aiDataConsent.deleteMany({ where: { spaceId, userId } });
    for (const bad of [
      { scope: fullStatus.scope, version: "old", keys: [targetKey] },
      { scope: "wrong-scope", version: fullStatus.version, keys: [targetKey] },
      { scope: fullStatus.scope, version: fullStatus.version, keys: ["unknown-key"] },
    ]) {
      await expect(allowAiConsent(deps, ownerActor, bad)).rejects.toMatchObject({
        code: "CONFLICT",
      });
    }
    expect(await prisma.aiDataConsent.count({ where: { spaceId, userId } })).toBe(0);
    const granted = await allowAiConsent(deps, ownerActor, {
      scope: fullStatus.scope,
      version: fullStatus.version,
      keys: [targetKey],
    });
    expect(granted.recipients.find((r) => r.key === targetKey)?.allowed).toBe(true);
    expect(
      await prisma.aiDataConsent.findUniqueOrThrow({
        where: { userId_spaceId_recipientKey: { userId, spaceId, recipientKey: targetKey } },
      }),
    ).toMatchObject({ version: AI_DISCLOSURE_VERSION });

    // 5. SecretStoreUnavailableError surfaces as 503 SERVICE_UNAVAILABLE
    const outageDeps = makeDeps({
      loadSecret: async () => {
        throw new SecretStoreUnavailableError(503, "outage");
      },
    });
    await expect(
      aiConsentStatus(outageDeps, ownerActor, { botId: bot.id, uses: ["model"] }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });

  it("enforces platform model allowlist, stored owner grant, real TeamReader member-chat isolation, BYOK fallback, and local models", async () => {
    // 1. Platform model allowlist denies "none", unverified email, and spoofed domain suffix
    for (const [raw, email, verified] of [
      ["none", "member@allowed.test", true],
      ["@allowed.test", "member@allowed.test", false],
      ["@allowed.test", "member@allowed.test.attacker.invalid", true],
    ] as const) {
      await prisma.user.update({ where: { id: userId }, data: { email, emailVerified: verified } });
      const deps = makeDeps({
        env: {
          deploymentModelConfigured: true,
          defaultProvider: "openai",
          defaultModel: "shared-model",
          platformModelAllowlist: parsePlatformModelAllowlist(raw),
        },
      });
      // Even if caller spoofed isDeploymentOwner: true, stored DeploymentSettings.ownerUserId wins!
      const res = await aiConsentStatus(
        deps,
        { ...ownerActor, isDeploymentOwner: true },
        { uses: ["model"] },
      );
      expect(res.recipients).toEqual([]);
    }

    // 2. Stored owner grant allows platform model even when actor.isDeploymentOwner is false & allowlist is "none"
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ownerUserId: userId },
      update: { ownerUserId: userId },
    });
    const ownerDeps = makeDeps({
      env: {
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "shared-model",
        platformModelAllowlist: parsePlatformModelAllowlist("none"),
      },
    });
    const ownerRes = await aiConsentStatus(
      ownerDeps,
      { ...ownerActor, isDeploymentOwner: false },
      { uses: ["model"] },
    );
    expect(ownerRes.recipients).toEqual([
      expect.objectContaining({ name: "OpenAI", detail: "shared-model", use: "model" }),
    ]);

    // 3. Real TeamReader member chat: excludes creator's bot model/memory/cloud tools and uses member's default model
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { ownerUserId: peerUserId },
    });
    const creatorBot = await prisma.bot.create({
      data: {
        spaceId,
        userId: peerUserId,
        name: "SharedTeamBot",
        color: "#3b82f6",
        teamAccessKey: nextId("tak"),
        sharedChat: true,
      },
    });
    const teamThread = await prisma.thread.create({
      data: { spaceId, userId: peerUserId, teamBotId: creatorBot.id },
    });
    await prisma.teamReader.create({
      data: { threadId: teamThread.id, spaceId, userId, grant: nextId("grant") },
    });
    const memSec = await prisma.secret.create({
      data: { id: nextId("tmsec"), userId: peerUserId, spaceId, kind: "memory", ciphertext: "m" },
    });
    await prisma.spaceMemoryConfig.create({
      data: {
        spaceId,
        userId: peerUserId,
        provider: "supermemory",
        settings: {},
        secretId: memSec.id,
      },
    });
    const memberDeps = makeDeps({
      env: {
        deploymentModelConfigured: true,
        defaultProvider: "openai",
        defaultModel: "shared-model",
        platformModelAllowlist: parsePlatformModelAllowlist(undefined),
      },
      cloudAgent: {
        key: "c",
        spaceId,
        provider: { describe: () => ({ id: "cursor", capabilities: { offline: false } }) },
      } as RouterDeps["cloudAgent"],
    });
    const memberRes = await aiConsentStatus(memberDeps, ownerActor, {
      botId: creatorBot.id,
      uses: ["model", "memory"],
    });
    expect(memberRes.recipients).toEqual([
      expect.objectContaining({ detail: "shared-model", allowed: false, use: "model" }),
    ]);
    await allowAiConsent(memberDeps, ownerActor, {
      scope: memberRes.scope,
      version: memberRes.version,
      keys: [memberRes.recipients[0]!.key],
    });
    expect(
      (await aiConsentStatus(memberDeps, ownerActor, { botId: creatorBot.id, uses: ["model"] }))
        .recipients[0]?.allowed,
    ).toBe(true);
    await prisma.aiDataConsent.deleteMany({ where: { spaceId, userId } });
    expect(
      (await aiConsentStatus(memberDeps, ownerActor, { botId: creatorBot.id, uses: ["model"] }))
        .recipients[0]?.allowed,
    ).toBe(false);

    // 4. BYOK preserved when platform model denied + local model retained independently of "none" policy
    const byok = await seedModelCred({
      provider: "anthropic",
      label: "BYOK",
      payload: JSON.stringify({ kind: "api_key", apiKey: "k" }),
    });
    await prisma.spaceModelPreference.create({
      data: { spaceId, userId, credentialId: byok.cred.id, modelId: "user-model", isDefault: true },
    });
    const byokRes = await aiConsentStatus(
      makeDeps({
        env: {
          deploymentModelConfigured: true,
          defaultProvider: "openai",
          defaultModel: "shared-model",
          platformModelAllowlist: parsePlatformModelAllowlist("none"),
        },
      }),
      ownerActor,
      { uses: ["model"] },
    );
    expect(byokRes.recipients).toEqual([
      expect.objectContaining({ name: "Anthropic", detail: "user-model", use: "model" }),
    ]);

    await prisma.spaceModelPreference.deleteMany({ where: { spaceId, userId } });
    await prisma.userModelCredential.deleteMany({ where: { userId } });
    vi.stubEnv("RAKAZO_LOCAL_MODELS_URL", "https://models.example.test/v1");
    vi.stubEnv("RAKAZO_LOCAL_MODELS", "fixture-local-model");
    await prisma.deploymentSettings.update({
      where: { id: "default" },
      data: { defaultModelProvider: "local", defaultModelId: "fixture-local-model" },
    });
    const localRes = await aiConsentStatus(
      makeDeps({
        env: {
          deploymentModelConfigured: false,
          defaultProvider: "local",
          defaultModel: "fixture-local-model",
          platformModelAllowlist: parsePlatformModelAllowlist("none"),
        },
      }),
      ownerActor,
      { uses: ["model"] },
    );
    expect(localRes.recipients).toEqual([
      expect.objectContaining({
        name: expect.stringContaining("models.example.test"),
        detail: "fixture-local-model",
        allowed: false,
      }),
    ]);
  });
});
