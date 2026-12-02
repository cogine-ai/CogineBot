import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  compatibleThinkingLevels,
  defaultCatalogModelId,
  enabledOpenAiCompatibleModelIds,
  helperModelChoicesDescription,
  inboundRoutineModelPin,
  listHelperModelConnections,
  listOwnedModelConnections,
  loadStoredModelSecret,
  modelCredentialAuthKindsForSpace,
  pinnedModelCredentialError,
  readStoredModelAuth,
  routineRunModelPin,
  runModelChoice,
  selectConfiguredModel,
  selectDefaultCredentialId,
  spaceApprovalModelChoiceReader,
  validateConnectedModelChoice,
  validateModelAuthAvailability,
} from "./model-selection.js";
import { listAvailablePiCatalog } from "./pi-catalog-availability.js";
import { CodexCatalogCache } from "./pi-codex-catalog.js";
import { listPiCatalog } from "./pi-models.js";
import { ProviderCatalogSelections } from "./pi-provider-catalog.js";

type SelectionInput = Parameters<typeof selectConfiguredModel>[0];

function credential(
  provider: string,
  defaultModel: string | null,
  thinkingLevel: string | null = null,
) {
  return {
    id: `credential-${provider}`,
    userId: "user-1",
    provider,
    label: provider,
    secretId: `secret-${provider}`,
    connectionRevision: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    isDefault: false,
    defaultModel,
    thinkingLevel,
  };
}

const spaceCredential = credential("space-provider", "space-model");
const overrideCredential = credential("bot-provider", "stored-model");
const bot = {
  modelProvider: "bot-provider",
  modelId: "bot-model",
  modelCredentialId: "credential-bot-provider",
  thinkingLevel: "high",
};
const defaults: SelectionInput = {
  override: null,
  overrideCredential: null,
  defaultCredential: spaceCredential,
  settings: { defaultModelProvider: "settings-provider", defaultModelId: "settings-model" },
  deployment: { provider: "deployment-provider", model: "deployment-model" },
};

function chatGPTPlaintext(modelIds = ["account-model"]) {
  return JSON.stringify({
    type: "oauth",
    access: "fake-plan-token",
    refresh: "fake-refresh-token",
    expires: Date.now() + 60_000,
    clientId: "oaiapp_fixture",
    issuer: "https://auth.openai.com",
    subject: "fixture-subject",
    hostId: "urn:uuid:8d497bea-75d5-4b56-9bed-401ec51007a3",
    idToken: "fake-id-token",
    scopes: ["chatgpt.tokens.use.direct"],
    chatgptPlanModels: modelIds.map((id) => ({ id, name: id })),
  });
}

describe("configured model selection", () => {
  it.each<{
    name: string;
    input: Partial<SelectionInput>;
    expected: ReturnType<typeof selectConfiguredModel>;
  }>([
    {
      name: "uses the bot's model with its own credential",
      input: { override: bot, overrideCredential },
      expected: {
        provider: "bot-provider",
        id: "bot-model",
        credential: overrideCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "keeps an unavailable explicit override for the caller to reject",
      input: { override: bot },
      expected: {
        provider: "bot-provider",
        id: "bot-model",
        credential: null,
        thinkingLevel: "high",
      },
    },
    {
      name: "keeps bot thinking with the Space default",
      input: { override: { modelProvider: null, modelId: null, thinkingLevel: "high" } },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "does not select an incomplete bot override",
      input: { override: { ...bot, modelId: null }, overrideCredential },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "uses settings before deployment defaults without inventing a credential",
      input: { defaultCredential: null },
      expected: {
        provider: "settings-provider",
        id: "settings-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "uses deployment defaults when no stored configuration exists",
      input: { defaultCredential: null, settings: null },
      expected: {
        provider: "deployment-provider",
        id: "deployment-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "leaves missing configuration for the caller's runtime fallback or failure path",
      input: { defaultCredential: null, settings: null, deployment: null },
      expected: {
        provider: undefined,
        id: null,
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "skips a literal null model id and uses the provider catalog instead",
      input: {
        defaultCredential: credential("anthropic", "null"),
        settings: null,
        deployment: null,
      },
      expected: {
        provider: "anthropic",
        id: defaultCatalogModelId("anthropic"),
        credential: credential("anthropic", "null"),
        thinkingLevel: null,
      },
    },
    {
      name: "applies the preference thinking level to the space default model",
      input: { defaultCredential: credential("space-provider", "space-model", "low") },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: credential("space-provider", "space-model", "low"),
        thinkingLevel: "low",
      },
    },
    {
      name: "bot override thinking beats the preference level",
      input: {
        override: { modelProvider: null, modelId: null, thinkingLevel: "high" },
        defaultCredential: credential("space-provider", "space-model", "low"),
      },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: credential("space-provider", "space-model", "low"),
        thinkingLevel: "high",
      },
    },
    {
      name: "does not leak a preference level onto a different override model",
      input: {
        override: { modelProvider: "bot-provider", modelId: "other-model", thinkingLevel: null },
        overrideCredential: credential("bot-provider", "stored-model", "xhigh"),
      },
      expected: {
        provider: "bot-provider",
        id: "other-model",
        credential: credential("bot-provider", "stored-model", "xhigh"),
        thinkingLevel: null,
      },
    },
    {
      name: "does not treat a sentinel bot override as a selected model",
      input: { override: { ...bot, modelId: "null" }, overrideCredential },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "inherits the preference level when the override names its model",
      input: {
        override: { modelProvider: "bot-provider", modelId: "stored-model", thinkingLevel: null },
        overrideCredential: credential("bot-provider", "stored-model", "xhigh"),
      },
      expected: {
        provider: "bot-provider",
        id: "stored-model",
        credential: credential("bot-provider", "stored-model", "xhigh"),
        thinkingLevel: "xhigh",
      },
    },
  ])("$name", ({ input, expected }) => {
    expect(selectConfiguredModel({ ...defaults, ...input })).toEqual(expected);
  });
});

describe("routine model pin", () => {
  const routine = {
    modelProvider: "routine-provider",
    modelId: "routine-model",
    modelCredentialId: "credential-routine-provider",
    thinkingLevel: "low",
  };

  it("pins the routine's own model onto its run", () => {
    expect(routineRunModelPin(routine)).toEqual({
      modelProvider: "routine-provider",
      modelId: "routine-model",
      modelCredentialId: "credential-routine-provider",
      thinkingLevel: "low",
      modelPinned: true,
    });
  });

  it("pins nothing when the routine follows the bot", () => {
    expect(routineRunModelPin({ modelProvider: null, modelId: null, thinkingLevel: null })).toEqual(
      {},
    );
    expect(
      routineRunModelPin({ modelProvider: "routine-provider", modelId: null, thinkingLevel: null }),
    ).toEqual({});
  });

  it("runs a routine turn on the model pinned to its run", () => {
    const choice = runModelChoice({ modelPinned: true, ...routine }, bot);
    expect(choice).toEqual(routine);
    expect(
      selectConfiguredModel({
        ...defaults,
        override: choice,
        overrideCredential: credential("routine-provider", "stored-model"),
      }),
    ).toMatchObject({ provider: "routine-provider", id: "routine-model", thinkingLevel: "low" });
  });

  it("keeps a pinned run on its model after the routine is edited or deleted", () => {
    // The routine row is gone or changed; the run still carries what it fired with.
    expect(runModelChoice({ modelPinned: true, ...routine }, bot)).toEqual(routine);
  });

  it("falls back to the bot for a routine run without a pinned model", () => {
    expect(
      runModelChoice(
        { modelPinned: false, modelProvider: null, modelId: null, thinkingLevel: null },
        bot,
      ),
    ).toEqual(bot);
  });

  it("follows the bot when a routine run only recorded the model an attempt used", () => {
    expect(runModelChoice({ modelPinned: false, ...routine }, bot)).toEqual(bot);
  });

  it("ignores run model columns that belong to an ordinary run", () => {
    // Ordinary runs record the model they used; that record is not an override.
    expect(runModelChoice(routine, bot)).toEqual(bot);
  });

  it("pins an inbound delivery only when every routine chose the same model", () => {
    expect(inboundRoutineModelPin([routine, routine])).toEqual({
      ...routine,
      modelPinned: true,
    });
    expect(
      inboundRoutineModelPin([
        routine,
        { modelProvider: null, modelId: null, thinkingLevel: null },
      ]),
    ).toEqual({});
    expect(
      inboundRoutineModelPin([
        routine,
        { modelProvider: "other", modelId: "other-model", thinkingLevel: null },
      ]),
    ).toEqual({});
  });

  it("keeps same-name models on different connections distinct in grouped inbound pins", () => {
    expect(
      inboundRoutineModelPin([routine, { ...routine, modelCredentialId: "another-connection" }]),
    ).toEqual({});
    expect(inboundRoutineModelPin([routine, routine])).toMatchObject({
      modelCredentialId: routine.modelCredentialId,
    });
  });

  it("rejects missing, retired and mismatched explicit ids without choosing another credential", () => {
    expect(
      pinnedModelCredentialError(
        { ...routine, modelCredentialId: null },
        { id: "another-connection", defaultModel: routine.modelId },
      ),
    ).toBe("Connect that model provider first");
    expect(
      pinnedModelCredentialError(routine, {
        id: "another-connection",
        defaultModel: routine.modelId,
      }),
    ).toBe("Connect that model provider first");
    expect(
      runModelChoice(
        { ...routine, modelPinned: true },
        { ...bot, modelCredentialId: "new-bot-connection" },
      ),
    ).toMatchObject({ modelCredentialId: routine.modelCredentialId });
  });

  it("keeps a non-default ChatGPT model bound to the selected registration", () => {
    const choice = {
      modelProvider: "chatgpt-plan",
      modelId: "account-model",
      modelCredentialId: "credential-chatgpt-plan",
      thinkingLevel: null,
    };
    expect(
      pinnedModelCredentialError(choice, {
        id: choice.modelCredentialId,
        defaultModel: "another-account-model",
      }),
    ).toBeUndefined();
    expect(
      pinnedModelCredentialError(choice, {
        id: "another-registration",
        defaultModel: choice.modelId,
      }),
    ).toBe("Connect that model provider first");
  });

  it("rejects a pinned model whose credential is missing or belongs to another free-form model", () => {
    expect(pinnedModelCredentialError(routine, null)).toBe("Connect that model provider first");
    expect(
      pinnedModelCredentialError(routine, {
        id: routine.modelCredentialId,
        defaultModel: "other-model",
      }),
    ).toBe("Unknown model for that provider");
    expect(
      pinnedModelCredentialError(routine, {
        id: routine.modelCredentialId,
        defaultModel: routine.modelId,
      }),
    ).toBeUndefined();
    expect(
      pinnedModelCredentialError(
        {
          modelProvider: "xai",
          modelId: "grok-4.6",
          modelCredentialId: "credential-xai",
          thinkingLevel: null,
        },
        { id: "credential-xai", defaultModel: "other-model" },
      ),
    ).toBeUndefined();
  });
});

describe("defaultCatalogModelId", () => {
  it("uses the first discovered ChatGPT model and never defaults to its connect placeholder", () => {
    expect(defaultCatalogModelId("chatgpt-plan", chatGPTPlaintext(["first", "second"]))).toBe(
      "first",
    );
    expect(defaultCatalogModelId("chatgpt-plan", chatGPTPlaintext([]))).toBeNull();
    expect(defaultCatalogModelId("chatgpt-plan")).toBeNull();
    expect(defaultCatalogModelId("chatgpt-plan", "fake-api-key")).toBeNull();
  });
  it("skips Codex Spark as the default for ChatGPT subscription credentials", () => {
    const oauth = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });
    expect(defaultCatalogModelId("openai-codex", oauth)).not.toBe("gpt-5.3-codex-spark");
    expect(defaultCatalogModelId("openai-codex", oauth)).toBeTruthy();
  });
});

describe("space catalog auth", () => {
  const scope = { userId: "user-1", spaceId: "space-1" };
  const oauth = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
  const apiKey = "sk-test-api-key-12345678";
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";

  function stamp(iso: string) {
    return new Date(iso);
  }

  function storedCredential(id: string, secretId: string, iso: string) {
    return {
      id,
      provider: "openai-codex",
      secretId,
      connectionRevision: 1,
      updatedAt: stamp(iso),
      createdAt: stamp(iso),
    };
  }

  function storedPreference(input: {
    id: string;
    modelId: string | null;
    isDefault: boolean;
    credentialId: string;
    secretId: string;
    iso: string;
  }) {
    return {
      id: input.id,
      modelId: input.modelId,
      isDefault: input.isDefault,
      updatedAt: stamp(input.iso),
      credential: storedCredential(input.credentialId, input.secretId, input.iso),
    };
  }

  function authPrisma(options: {
    credentials: ReturnType<typeof storedCredential>[];
    preferences: ReturnType<typeof storedPreference>[];
    secrets: Array<{ id: string; ciphertext: string }>;
  }) {
    const credentialFindMany = vi.fn().mockResolvedValue(options.credentials);
    const preferenceFindMany = vi.fn().mockResolvedValue(options.preferences);
    const secretFindMany = vi.fn().mockResolvedValue(options.secrets);
    const prisma = {
      userModelCredential: { findMany: credentialFindMany },
      spaceModelPreference: { findMany: preferenceFindMany },
      secret: { findMany: secretFindMany },
    } as unknown as PrismaClient;
    return { prisma, credentialFindMany, preferenceFindMany, secretFindMany };
  }

  function listsSpark(auth: Awaited<ReturnType<typeof modelCredentialAuthKindsForSpace>>) {
    return listAvailablePiCatalog(auth.byProvider, auth.byModel).some(
      (entry) => entry.provider === "openai-codex" && entry.id === spark,
    );
  }

  it("uses the revision paired with the secret in the selected preference snapshot", async () => {
    const afterReconnect = storedPreference({
      id: "pref-oauth",
      modelId: luna,
      isDefault: true,
      credentialId: "credential",
      secretId: "secret-reconnected",
      iso: "2026-01-02T00:00:00.000Z",
    });
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("credential", "secret-before-reconnect", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        { ...afterReconnect, credential: { ...afterReconnect.credential, connectionRevision: 2 } },
      ],
      secrets: [{ id: "secret-reconnected", ciphertext: "cipher-reconnected" }],
    });
    const auth = await modelCredentialAuthKindsForSpace(prisma, { load: async () => oauth }, scope);
    expect(auth.secretIdByProvider["openai-codex"]).toBe("secret-reconnected");
    expect(auth.connectionRevisionBySecretId?.get("secret-reconnected")).toBe(2);
  });

  it("uses the space preference instead of a newer account credential", async () => {
    const { prisma, preferenceFindMany } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-03-01T00:00:00.000Z"),
        storedCredential("cred-oauth", "secret-oauth", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-oauth",
          modelId: luna,
          isDefault: true,
          credentialId: "cred-oauth",
          secretId: "secret-oauth",
          iso: "2026-01-02T00:00:00.000Z",
        }),
      ],
      secrets: [{ id: "secret-oauth", ciphertext: "cipher-oauth" }],
    });
    const load = vi.fn(async (ciphertext: string) =>
      ciphertext === "cipher-oauth" ? oauth : apiKey,
    );

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byProvider["openai-codex"]).toBe("oauth");
    expect(preferenceFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: scope.userId, spaceId: scope.spaceId },
      }),
    );
    expect(listsSpark(auth)).toBe(false);
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });

  it("shows Spark from the preference that owns that model when the default is ChatGPT sign-in", async () => {
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-02-01T00:00:00.000Z"),
        storedCredential("cred-oauth", "secret-oauth", "2026-03-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-oauth",
          modelId: luna,
          isDefault: true,
          credentialId: "cred-oauth",
          secretId: "secret-oauth",
          iso: "2026-03-02T00:00:00.000Z",
        }),
        storedPreference({
          id: "pref-spark",
          modelId: spark,
          isDefault: false,
          credentialId: "cred-api",
          secretId: "secret-api",
          iso: "2026-02-02T00:00:00.000Z",
        }),
      ],
      secrets: [
        { id: "secret-oauth", ciphertext: "cipher-oauth" },
        { id: "secret-api", ciphertext: "cipher-api" },
      ],
    });
    const load = vi.fn(async (_ciphertext: string, secretId: unknown) =>
      secretId === "secret-oauth" ? oauth : apiKey,
    );

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byModel["openai-codex"]?.[spark]).toBe("api_key");
    expect(auth.byProvider["openai-codex"]).toBe("oauth");
    expect(auth.secretIdByModel["openai-codex"]?.[spark]).toBe("secret-api");
    expect(auth.secretIdByProvider["openai-codex"]).toBe("secret-oauth");
    expect(listsSpark(auth)).toBe(true);
    expect(
      listAvailablePiCatalog(auth.byProvider, auth.byModel).some(
        (entry) => entry.provider === "openai-codex" && entry.id === luna,
      ),
    ).toBe(true);
  });

  it("hides Spark when the preference that owns it is ChatGPT sign-in", async () => {
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-03-01T00:00:00.000Z"),
        storedCredential("cred-oauth", "secret-oauth", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-api",
          modelId: luna,
          isDefault: true,
          credentialId: "cred-api",
          secretId: "secret-api",
          iso: "2026-03-02T00:00:00.000Z",
        }),
        storedPreference({
          id: "pref-spark",
          modelId: spark,
          isDefault: false,
          credentialId: "cred-oauth",
          secretId: "secret-oauth",
          iso: "2026-02-02T00:00:00.000Z",
        }),
      ],
      secrets: [
        { id: "secret-api", ciphertext: "cipher-api" },
        { id: "secret-oauth", ciphertext: "cipher-oauth" },
      ],
    });

    const auth = await modelCredentialAuthKindsForSpace(
      prisma,
      {
        load: async (_ciphertext: string, secretId: unknown) =>
          secretId === "secret-oauth" ? oauth : apiKey,
      },
      scope,
    );

    expect(auth.byModel["openai-codex"]?.[spark]).toBe("oauth");
    expect(auth.secretIdByModel["openai-codex"]?.[spark]).toBe("secret-oauth");
    expect(auth.secretIdByProvider["openai-codex"]).toBe("secret-api");
    expect(listsSpark(auth)).toBe(false);
  });

  it("does not replace an unreadable newest credential with an older API key", async () => {
    const { prisma, secretFindMany } = authPrisma({
      credentials: [
        storedCredential("cred-older", "secret-api", "2026-01-01T00:00:00.000Z"),
        storedCredential("cred-newest", "secret-broken", "2026-03-01T00:00:00.000Z"),
      ],
      preferences: [],
      secrets: [
        { id: "secret-broken", ciphertext: "cipher-broken" },
        { id: "secret-api", ciphertext: "cipher-api" },
      ],
    });
    const load = vi.fn(async (ciphertext: string) => {
      if (ciphertext === "cipher-broken") throw new Error("unreadable");
      return apiKey;
    });

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(secretFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["secret-broken"] } }),
      }),
    );
    expect(auth.byProvider).toEqual({});
    expect(auth.byModel).toEqual({});
    expect(listsSpark(auth)).toBe(false);
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });

  it("does not replace an unreadable model preference with the provider default", async () => {
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-03-01T00:00:00.000Z"),
        storedCredential("cred-oauth", "secret-oauth", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-api",
          modelId: luna,
          isDefault: true,
          credentialId: "cred-api",
          secretId: "secret-api",
          iso: "2026-03-02T00:00:00.000Z",
        }),
        storedPreference({
          id: "pref-spark",
          modelId: spark,
          isDefault: false,
          credentialId: "cred-oauth",
          secretId: "secret-oauth",
          iso: "2026-02-02T00:00:00.000Z",
        }),
      ],
      secrets: [
        { id: "secret-api", ciphertext: "cipher-api" },
        { id: "secret-oauth", ciphertext: "cipher-oauth" },
      ],
    });
    const load = vi.fn(async (_ciphertext: string, secretId: unknown) => {
      if (secretId === "secret-oauth") throw new Error("unreadable");
      return apiKey;
    });

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byModel["openai-codex"]?.[spark]).toBe("disconnected");
    expect(listsSpark(auth)).toBe(false);
  });

  it("decrypts a provider credential once, not once per catalog model", async () => {
    const { prisma } = authPrisma({
      credentials: [
        {
          ...storedCredential("cred-or", "secret-or", "2026-03-01T00:00:00.000Z"),
          provider: "openrouter",
        },
      ],
      preferences: [],
      secrets: [{ id: "secret-or", ciphertext: "cipher-or" }],
    });
    const load = vi.fn(async () => apiKey);

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byProvider.openrouter).toBe("api_key");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("default credential selection", () => {
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";

  it("keeps the space preference when another account is also ready", () => {
    expect(
      selectDefaultCredentialId({
        provider: "openai-codex",
        modelId: luna,
        orderedIds: ["older", "newer"],
        readyIds: ["older", "newer"],
        savedModelId: (id) => (id === "older" ? "gpt-5.4" : null),
      }),
    ).toBe("older");
  });

  it("moves the default off an auth-restricted model when another credential can call it", () => {
    expect(
      selectDefaultCredentialId({
        provider: "openai-codex",
        modelId: luna,
        orderedIds: ["api", "oauth"],
        readyIds: ["api", "oauth"],
        savedModelId: (id) => (id === "api" ? spark : null),
      }),
    ).toBe("oauth");
  });

  it("keeps the restricted binding when no other credential is ready", () => {
    expect(
      selectDefaultCredentialId({
        provider: "openai-codex",
        modelId: luna,
        orderedIds: ["api", "oauth"],
        readyIds: ["api"],
        savedModelId: (id) => (id === "api" ? spark : null),
      }),
    ).toBe("api");
  });
});

describe("stored model auth", () => {
  const userId = "user-1";

  it("rejects an unreadable secret and a model the credential cannot call", async () => {
    const findFirst = vi.fn(async (args: { where: { id?: string } }) => {
      if (args.where.id === "secret-broken") {
        return { id: "secret-broken", ciphertext: "cipher-broken" };
      }
      if (args.where.id === "secret-oauth") {
        return { id: "secret-oauth", ciphertext: "cipher-oauth" };
      }
      return null;
    });
    const prisma = { secret: { findFirst } } as unknown as PrismaClient;
    const load = vi.fn(async (ciphertext: string) => {
      if (ciphertext === "cipher-broken") throw new Error("unreadable");
      return JSON.stringify({
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      });
    });

    await expect(
      readStoredModelAuth(prisma, { load }, userId, "secret-missing", "openai-codex", "gpt-6-luna"),
    ).resolves.toEqual({ status: "unreadable" });
    await expect(
      readStoredModelAuth(prisma, { load }, userId, "secret-broken", "openai-codex", "gpt-6-luna"),
    ).resolves.toEqual({ status: "unreadable" });
    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
      ),
    ).resolves.toEqual({
      status: "rejected",
      message: expect.stringMatching(/not available with your current sign-in/i),
    });
    await expect(
      readStoredModelAuth(prisma, { load }, userId, "secret-oauth", "openai-codex", "gpt-6-luna"),
    ).resolves.toEqual({ status: "ready" });
  });

  it("keeps a decryptable-but-corrupt secret unreadable even when the live catalog lists the model", async () => {
    const prisma = {
      secret: {
        findFirst: vi.fn(async () => ({
          id: "secret-corrupt",
          ciphertext: "cipher-corrupt",
        })),
      },
    } as unknown as PrismaClient;
    // Decrypts fine, but the stored JSON claims oauth without a credential.
    const load = vi.fn(async () => JSON.stringify({ kind: "oauth" }));
    const live = {
      read: vi.fn(async () => [
        {
          slug: "gpt-5.3-codex-spark",
          reasoningEfforts: [],
          supportsImages: false,
          supportsFastTier: true,
        },
      ]),
    };

    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-corrupt",
        "openai-codex",
        "gpt-5.3-codex-spark",
        live,
      ),
    ).resolves.toEqual({ status: "unreadable" });
    expect(live.read).not.toHaveBeenCalled();
  });

  it("accepts a statically excluded model when its own account's live catalog lists it", async () => {
    const prisma = {
      secret: {
        findFirst: vi.fn(async () => ({
          id: "secret-oauth",
          ciphertext: "cipher-oauth",
        })),
      },
    } as unknown as PrismaClient;
    const oauthWithAccount = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      accountId: "acct-live",
    });
    const load = vi.fn(async () => oauthWithAccount);
    const live = {
      read: vi.fn(async (_userId: string, account: { accountId: string }) =>
        account.accountId === "acct-live"
          ? [
              {
                slug: "gpt-5.3-codex-spark",
                reasoningEfforts: [],
                supportsImages: false,
                supportsFastTier: true,
              },
            ]
          : undefined,
      ),
    };

    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        live,
      ),
    ).resolves.toEqual({ status: "ready" });
    expect(live.read).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ accountId: "acct-live" }),
      undefined,
    );

    // A catalog that does not list the model keeps the static rejection.
    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        { read: vi.fn(async () => []) },
      ),
    ).resolves.toEqual({
      status: "rejected",
      message: expect.stringMatching(/not available with your current sign-in/i),
    });
  });

  it("does not consult the live catalog for an expired credential", async () => {
    const prisma = {
      secret: {
        findFirst: vi.fn(async () => ({
          id: "secret-oauth",
          ciphertext: "cipher-oauth",
        })),
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async () =>
      JSON.stringify({
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() - 1_000,
        accountId: "acct-live",
      }),
    );
    const read = vi.fn(
      async (
        _userId: string,
        account: { accountId: string; accessToken: () => Promise<string | null> },
      ) => {
        // The catalog path must see an expired credential as "no usable token".
        return (await account.accessToken()) === null ? undefined : [];
      },
    );

    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        { read },
      ),
    ).resolves.toEqual({
      status: "rejected",
      message: expect.stringMatching(/not available with your current sign-in/i),
    });
  });

  it("fires the expired-token hook so the caller can kick a detached refresh", async () => {
    const prisma = {
      secret: {
        findFirst: vi.fn(async () => ({
          id: "secret-oauth",
          ciphertext: "cipher-oauth",
        })),
      },
    } as unknown as PrismaClient;
    let plaintext = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() - 1_000,
      accountId: "acct-live",
    });
    const load = vi.fn(async () => plaintext);
    const read = vi.fn(
      async (
        _userId: string,
        account: { accountId: string; accessToken: () => Promise<string | null> },
      ) =>
        (await account.accessToken()) === null
          ? undefined
          : [
              {
                slug: "gpt-5.3-codex-spark",
                reasoningEfforts: [],
                supportsImages: false,
                supportsFastTier: true,
              },
            ],
    );
    const onExpiredToken = vi.fn();

    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        { read },
        { onExpiredToken },
      ),
    ).resolves.toEqual({
      status: "rejected",
      message: expect.stringMatching(/not available with your current sign-in/i),
    });
    expect(onExpiredToken).toHaveBeenCalledTimes(1);

    // A valid bearer never fires the hook — and the live answer flows through.
    plaintext = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      accountId: "acct-live",
    });
    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        { read },
        { onExpiredToken },
      ),
    ).resolves.toEqual({ status: "ready" });
    expect(onExpiredToken).toHaveBeenCalledTimes(1);
  });

  it("passes a zero wait bound through to the catalog read", async () => {
    const prisma = {
      secret: {
        findFirst: vi.fn(async () => ({
          id: "secret-oauth",
          ciphertext: "cipher-oauth",
        })),
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async () =>
      JSON.stringify({
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
        accountId: "acct-live",
      }),
    );
    const read = vi.fn(async () => [
      {
        slug: "gpt-5.3-codex-spark",
        reasoningEfforts: [],
        supportsImages: false,
        supportsFastTier: true,
      },
    ]);

    await expect(
      readStoredModelAuth(
        prisma,
        { load },
        userId,
        "secret-oauth",
        "openai-codex",
        "gpt-5.3-codex-spark",
        { read },
        { waitMs: 0 },
      ),
    ).resolves.toEqual({ status: "ready" });
    expect(read).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ accountId: "acct-live" }),
      expect.objectContaining({ waitMs: 0 }),
    );
  });
});

describe("model auth availability", () => {
  it("accepts only models in the selected ChatGPT registration and rejects legacy/API-key credentials", () => {
    expect(
      validateModelAuthAvailability("chatgpt-plan", "account-model", chatGPTPlaintext()),
    ).toBeUndefined();
    for (const id of ["other-account-model", "connect", "gpt-6-luna"]) {
      expect(validateModelAuthAvailability("chatgpt-plan", id, chatGPTPlaintext())).toMatch(
        /not available/,
      );
    }
    expect(validateModelAuthAvailability("chatgpt-plan", "account-model", "fake-api-key")).toMatch(
      /not available/,
    );
    expect(validateModelAuthAvailability("chatgpt-plan", "account-model")).toMatch(/not available/);
    const legacy = JSON.stringify({
      type: "oauth",
      access: "fake-token",
      refresh: "fake-refresh",
      expires: Date.now() + 60000,
    });
    expect(validateModelAuthAvailability("chatgpt-plan", "account-model", legacy)).toMatch(
      /not available/,
    );
  });
  it("rejects Codex Spark for oauth credentials and keeps other catalog models", () => {
    const oauth = JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });
    expect(validateModelAuthAvailability("openai-codex", "gpt-5.3-codex-spark", oauth)).toMatch(
      /not available with your current sign-in/i,
    );
    expect(validateModelAuthAvailability("openai-codex", "gpt-6-luna", oauth)).toBeUndefined();
    expect(
      validateModelAuthAvailability("openai-codex", "gpt-5.3-codex-spark", "sk-test-api-key"),
    ).toBeUndefined();
  });
});

describe("connected model validation", () => {
  const actor: Pick<Actor, "userId" | "spaceId"> = { userId: "user-1", spaceId: "space-1" };
  it("validates non-default ChatGPT models on the exact owned credential without substituting another", async () => {
    const findCredential = vi.fn(async ({ where }: { where: { id?: string; userId: string } }) =>
      where.id === "credential-chatgpt-plan" && where.userId === actor.userId
        ? {
            ...credential("chatgpt-plan", null),
            preferences: [{ modelId: "different-default", thinkingLevel: null, isDefault: true }],
          }
        : null,
    );
    const prisma = {
      userModelCredential: { findFirst: findCredential },
      secret: {
        findFirst: async () => ({ id: "secret-chatgpt-plan", ciphertext: "encrypted-fixture" }),
      },
    } as unknown as PrismaClient;
    const store = { load: async () => chatGPTPlaintext() };
    await expect(
      validateConnectedModelChoice(
        prisma,
        store,
        actor,
        "chatgpt-plan",
        "account-model",
        "credential-chatgpt-plan",
      ),
    ).resolves.toBeUndefined();
    for (const id of [null, "another-registration"]) {
      await expect(
        validateConnectedModelChoice(prisma, store, actor, "chatgpt-plan", "account-model", id),
      ).resolves.toBe("Connect that model provider first");
    }
    await expect(
      validateConnectedModelChoice(
        prisma,
        store,
        { ...actor, userId: "another-user" },
        "chatgpt-plan",
        "account-model",
        "credential-chatgpt-plan",
      ),
    ).resolves.toBe("Connect that model provider first");
    expect(findCredential).toHaveBeenCalledTimes(3);
  });
  it("validates dynamic ChatGPT choices against the selected user-owned encrypted credential", async () => {
    const findSecret = vi.fn(async () => ({
      id: "secret-chatgpt-plan",
      ciphertext: "encrypted-fixture",
    }));
    const prisma = {
      spaceModelPreference: { findFirst: async () => null },
      userModelCredential: { findFirst: async () => credential("chatgpt-plan", null) },
      secret: { findFirst: findSecret },
    } as unknown as PrismaClient;
    const load = vi.fn(async () => chatGPTPlaintext());
    await expect(
      validateConnectedModelChoice(prisma, { load }, actor, "chatgpt-plan", "account-model"),
    ).resolves.toBeUndefined();
    expect(findSecret).toHaveBeenCalledWith({
      where: { id: "secret-chatgpt-plan", userId: actor.userId, spaceId: null },
      select: { id: true, ciphertext: true },
    });
    expect(load).toHaveBeenCalledWith("encrypted-fixture", "secret-chatgpt-plan");
    await expect(
      validateConnectedModelChoice(prisma, { load }, actor, "chatgpt-plan", "other-account-model"),
    ).resolves.toMatch(/not available/);
    await expect(
      validateConnectedModelChoice(prisma, { load }, actor, "chatgpt-plan", "connect"),
    ).resolves.toMatch(/not available/);
    await expect(
      validateConnectedModelChoice(
        prisma,
        { load: async () => "fake-api-key" },
        actor,
        "chatgpt-plan",
        "account-model",
      ),
    ).resolves.toMatch(/not available/);
  });

  const secretStore = { load: async (ciphertext: string) => ciphertext };
  const rows = [
    { ...credential("openai-compatible", "same-model"), id: "connection-a", secretId: "secret-a" },
    { ...credential("openai-compatible", "same-model"), id: "connection-b", secretId: "secret-b" },
    credential("xai", "grok-4.6"),
  ];
  function fixture() {
    const findFirst = vi.fn(
      async ({ where }: { where: { id?: string; provider: string; userId: string } }) => {
        const row = rows.find(
          (candidate) =>
            candidate.id === where.id &&
            candidate.provider === where.provider &&
            candidate.userId === where.userId,
        );
        return row
          ? {
              ...row,
              preferences: [{ modelId: row.defaultModel, thinkingLevel: null, isDefault: true }],
            }
          : null;
      },
    );
    const secretFindFirst = vi.fn(
      async ({ where }: { where: { id: string; userId: string; spaceId: null } }) => ({
        id: where.id,
        ciphertext: JSON.stringify({
          kind: "openai_compatible",
          baseUrl:
            where.id === "secret-a" ? "http://127.0.0.1:4111/v1" : "http://127.0.0.1:4222/v1",
          enabledModelIds: ["same-model", where.id === "secret-a" ? "only-a" : "only-b"],
        }),
      }),
    );
    const prisma = {
      userModelCredential: { findFirst },
      spaceModelPreference: { findFirst: vi.fn(async () => null) },
      secret: { findFirst: secretFindFirst },
    } as unknown as PrismaClient;
    return { prisma, findFirst, secretFindFirst };
  }

  it("keeps a model on its explicitly selected connection even when another connection enables the same id", async () => {
    const { prisma, findFirst } = fixture();
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        actor,
        "openai-compatible",
        "same-model",
        "connection-b",
      ),
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { id: "connection-b", userId: actor.userId, provider: "openai-compatible" },
      }),
    );
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        actor,
        "openai-compatible",
        "only-a",
        "connection-b",
      ),
    ).resolves.toBe("Unknown model for that provider");
  });

  it.each([null, "missing", "credential-xai"])(
    "rejects an unavailable compatible binding %s without scanning other connections",
    async (id) => {
      const { prisma, findFirst } = fixture();
      await expect(
        validateConnectedModelChoice(
          prisma,
          secretStore,
          actor,
          "openai-compatible",
          "same-model",
          id,
        ),
      ).resolves.toBe("Connect that model provider first");
      expect(findFirst).toHaveBeenCalledTimes(id === null ? 0 : 1);
    },
  );

  it("rejects another account's binding and checks catalog models on the selected connection", async () => {
    const { prisma } = fixture();
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        { ...actor, userId: "other-user" },
        "openai-compatible",
        "same-model",
        "connection-a",
      ),
    ).resolves.toBe("Connect that model provider first");
    await expect(
      validateConnectedModelChoice(prisma, secretStore, actor, "xai", "grok-4.6", "credential-xai"),
    ).resolves.toBeUndefined();
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        actor,
        "xai",
        "missing-model",
        "credential-xai",
      ),
    ).resolves.toBe("Unknown model for that provider");
  });

  it("treats old compatible secrets as one enabled default rather than enabling arbitrary ids", async () => {
    const { prisma, secretFindFirst } = fixture();
    secretFindFirst.mockImplementation(async ({ where }) => ({
      id: where.id,
      ciphertext: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "http://127.0.0.1:4111/v1",
      }),
    }));
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        actor,
        "openai-compatible",
        "same-model",
        "connection-a",
      ),
    ).resolves.toBeUndefined();
    await expect(
      validateConnectedModelChoice(
        prisma,
        secretStore,
        actor,
        "openai-compatible",
        "unlisted-model",
        "connection-a",
      ),
    ).resolves.toBe("Unknown model for that provider");
  });

  it("does not turn secret-store outages into keyless or other-connection success", async () => {
    const { prisma } = fixture();
    const outage = new SecretStoreUnavailableError(503, "unavailable");
    const store = {
      load: vi.fn(async () => {
        throw outage;
      }),
    };
    await expect(
      validateConnectedModelChoice(
        prisma,
        store,
        actor,
        "openai-compatible",
        "same-model",
        "connection-a",
      ),
    ).rejects.toBe(outage);
    expect(store.load).toHaveBeenCalledOnce();
  });

  it("reports missing and undecryptable selected secrets separately from storage outages", async () => {
    const { prisma, secretFindFirst } = fixture();
    secretFindFirst.mockResolvedValueOnce(null as never);
    await expect(
      loadStoredModelSecret(prisma, secretStore, actor.userId, "secret-a"),
    ).resolves.toEqual({ status: "missing" });
    const store = {
      load: async () => {
        throw new Error("bad ciphertext");
      },
    };
    await expect(
      loadStoredModelSecret(prisma, store, actor.userId, "secret-a"),
    ).resolves.toMatchObject({ status: "unreadable" });
    await expect(
      validateConnectedModelChoice(
        prisma,
        store,
        actor,
        "openai-compatible",
        "same-model",
        "connection-a",
      ),
    ).resolves.toBe("Model connection is unavailable");
  });

  it("normalizes effective ids and limits reasoning to enabled models", () => {
    const secret = {
      kind: "openai_compatible" as const,
      baseUrl: "http://127.0.0.1/v1",
      enabledModelIds: [" extra ", "extra", "EXTRA", " "],
    };
    expect(enabledOpenAiCompatibleModelIds(secret, " default ")).toEqual([
      "default",
      "extra",
      "EXTRA",
    ]);
    const row = {
      id: "connection-a",
      provider: "openai-compatible",
      label: "Local",
      isDefault: true,
      defaultModel: "default",
    };
    expect(
      compatibleThinkingLevels(row, JSON.stringify({ ...secret, reasoning: true }), "extra")
        .allowed,
    ).toContain("high");
    expect(
      compatibleThinkingLevels(row, JSON.stringify({ ...secret, reasoning: true }), "disabled")
        .allowed,
    ).toEqual(["off"]);
  });
});

describe("helper model connections", () => {
  it("prepares approval-only Codex choices in a cold worker and rechecks without external reads", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" };
    const provider = "openai-codex";
    const dynamicModel = "gpt-fixture-review";
    const known = listPiCatalog().filter((item) => item.provider === provider);
    const anchors = known.slice(0, Math.ceil(known.length / 4)).map(({ id }) => id);
    const bundled = listAvailablePiCatalog({ [provider]: "oauth" }).find(
      (entry) => entry.provider === provider,
    )!;
    const codex = { ...credential(provider, null), preferences: [{ modelId: bundled.id }] };
    const remote = { ...credential("openrouter", null), preferences: [{ modelId: "remote" }] };
    const local = { ...credential("openai-compatible", null), preferences: [{ modelId: "local" }] };
    const rows = [codex, remote, local];
    let rotate = false;
    let workerVersion = 0;
    const findMany = vi.fn(async () => rows);
    const prisma = {
      userModelCredential: { findMany },
      secret: {
        findMany: async () =>
          rows.map(({ secretId }) => ({
            id: secretId,
            ciphertext:
              secretId === codex.secretId
                ? `${secretId}:${rotate ? "rotated" : workerVersion}`
                : secretId,
          })),
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async (value: string) => {
      if (value === remote.secretId) throw new SecretStoreUnavailableError();
      return JSON.stringify(
        value.startsWith(codex.secretId)
          ? {
              type: "oauth",
              access: "fixture-access",
              refresh: "fixture-refresh",
              expires: Date.now() + (value.endsWith(":1") ? -60_000 : 60_000),
              accountId: "fixture-oauth-account",
            }
          : {
              kind: "openai_compatible",
              apiKey: "fixture-key",
              baseUrl: "https://models.example.test/v1",
              enabledModelIds: ["local"],
            },
      );
    });
    const directoryFetch = () =>
      vi.fn<typeof fetch>(async () =>
        Response.json({
          models: [...anchors, dynamicModel].map((slug) => ({
            slug,
            visibility: "list",
            supported_in_api: true,
          })),
        }),
      );
    const settingsFetch = directoryFetch();
    const workerFetch = directoryFetch();
    const refreshExpired = vi.fn(() => workerVersion++);
    const settings = spaceApprovalModelChoiceReader(
      { load },
      {
        catalog: new CodexCatalogCache({ fetch: settingsFetch }),
      },
    );
    const worker = spaceApprovalModelChoiceReader(
      { load },
      {
        catalog: new CodexCatalogCache({ fetch: workerFetch }),
        refreshExpired,
      },
    );
    const desired = {
      provider,
      modelId: dynamicModel,
      modelCredentialId: codex.id,
      connectionRevision: codex.connectionRevision,
    };
    const preparedSettings = await settings(prisma, actor, undefined, true);
    expect(preparedSettings.choices).toContainEqual(expect.objectContaining(desired));
    expect(settingsFetch).toHaveBeenCalledOnce();
    expect(workerFetch).not.toHaveBeenCalled();
    workerVersion = 1;
    const expired = await worker(prisma, actor, undefined, true);
    expect(expired.uncertainProviders).toEqual(
      new Map([
        ["openrouter", "connection"],
        [provider, "connection"],
      ]),
    );
    expect(expired.choices).not.toContainEqual(expect.objectContaining(desired));
    expect(refreshExpired).toHaveBeenCalledExactlyOnceWith(actor, codex.secretId, provider);
    expect(workerFetch).not.toHaveBeenCalled();
    const preparedWorker = await worker(prisma, actor, undefined, true);
    expect(workerFetch).toHaveBeenCalledOnce();
    expect(preparedWorker.choices).toContainEqual(expect.objectContaining(desired));
    expect(preparedWorker.uncertainProviders).toEqual(new Map([["openrouter", "connection"]]));
    expect(preparedWorker.choices).toContainEqual(
      expect.objectContaining({
        modelId: "local",
        modelCredentialId: local.id,
      }),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId, preferences: { some: actor } },
      }),
    );

    load.mockClear();
    expect(await worker(prisma, actor)).toEqual(preparedWorker);
    rotate = true;
    const moved = await worker(prisma, actor);
    expect(moved.uncertainProviders).toEqual(
      new Map([
        ["openrouter", "connection"],
        [provider, "connection"],
      ]),
    );
    expect(moved.choices).not.toContainEqual(expect.objectContaining(desired));
    expect(load).not.toHaveBeenCalled();
    expect(workerFetch).toHaveBeenCalledOnce();
    rotate = false;
    for (const slugs of [undefined, [], anchors.slice(1), anchors]) {
      const directory = new CodexCatalogCache({
        fetch: vi.fn<typeof fetch>(async () =>
          slugs
            ? Response.json({
                models: slugs.map((slug) => ({ slug, visibility: "list", supported_in_api: true })),
              })
            : new Response(null, { status: 503 }),
        ),
      });
      const read = spaceApprovalModelChoiceReader({ load }, { catalog: directory });
      const result = await read(prisma, actor, undefined, true);
      expect(result.uncertainProviders.get(provider)).toBe(
        slugs === anchors ? undefined : "directory",
      );
      expect(result.choices).not.toContainEqual(expect.objectContaining(desired));
      if (slugs !== anchors)
        expect(result.choices).toContainEqual(
          expect.objectContaining({ provider, modelId: bundled.id, modelCredentialId: codex.id }),
        );
    }
    const disabled = await spaceApprovalModelChoiceReader({ load }, {})(
      prisma,
      actor,
      undefined,
      true,
    );
    expect(disabled.uncertainProviders.get(provider)).toBe("directory");
    expect(disabled.choices).not.toContainEqual(expect.objectContaining(desired));
    expect(disabled.choices).toContainEqual(
      expect.objectContaining({ provider, modelId: bundled.id, modelCredentialId: codex.id }),
    );
  });

  it("keeps duplicate settings labels aligned when a legacy connection has no selectable model", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" };
    const baseUrl = "https://models.example.test/v1";
    const rows = ["c", "b", "a"].map((key) => ({
      ...credential("openai-compatible", null),
      id: `fixture-connection-${key}`,
      secretId: `fixture-secret-${key}`,
      label: "Model server",
      preferences: [],
    }));
    const prisma = {
      userModelCredential: { findMany: async () => rows },
      secret: {
        findMany: async () => rows.map(({ secretId }) => ({ id: secretId, ciphertext: secretId })),
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async (key: string) =>
      JSON.stringify({
        kind: "openai_compatible",
        baseUrl,
        ...(key.endsWith("-a") ? {} : { enabledModelIds: ["fixture-review"] }),
      }),
    );
    const options = await listOwnedModelConnections(prisma, { load }, actor, undefined, {});
    expect(options.map(({ modelCredentialId, label }) => [modelCredentialId, label])).toEqual([
      ["fixture-connection-c", `Model server · ${baseUrl} · #3`],
      ["fixture-connection-b", `Model server · ${baseUrl} · #2`],
    ]);
  });

  it("admits a saved API-key directory choice only on the connection and key that confirmed it", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" };
    const provider = "openai";
    const savedModel = "gpt-fixture-new-reasoning";
    const providerSelections = new ProviderCatalogSelections("fixture-selection-key");
    const secret = { kind: "api_key" as const, key: "fixture-confirmed-key" };
    const owner = { ...credential(provider, null), preferences: [{ modelId: savedModel }] };
    const confirmed = {
      ...owner,
      providerCatalogSelection: providerSelections.sign(owner, secret, [savedModel]),
    };
    const other = {
      ...confirmed,
      id: "fixture-other-connection",
      secretId: "fixture-replacement-secret",
      connectionRevision: 2,
    };
    const findMany = vi.fn(async () => [confirmed, other]);
    const prisma = {
      userModelCredential: { findMany },
      secret: {
        findMany: async () =>
          [confirmed, other].map(({ secretId }) => ({
            id: secretId,
            ciphertext: secretId,
          })),
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async () => JSON.stringify(secret));
    const options = await listOwnedModelConnections(prisma, { load }, actor, undefined, {
      providerSelections,
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: actor.userId } }),
    );
    expect(
      options.find(({ modelCredentialId }) => modelCredentialId === confirmed.id),
    ).toMatchObject({ connectionRevision: 1, modelIds: expect.arrayContaining([savedModel]) });
    expect(
      options.find(({ modelCredentialId }) => modelCredentialId === other.id)?.modelIds,
    ).not.toContain(savedModel);
    load.mockResolvedValue(JSON.stringify({ ...secret, key: "fixture-rotated-key" }));
    const afterRotation = await listOwnedModelConnections(prisma, { load }, actor, undefined, {
      providerSelections,
    });
    const sameConnection = afterRotation.find(
      ({ modelCredentialId }) => modelCredentialId === confirmed.id,
    );
    expect(sameConnection).toBeDefined();
    expect(sameConnection?.modelIds).not.toContain(savedModel);
  });

  it("lists directory-only choices for the exact subscription connection that offers them", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" };
    const provider = "openai-codex";
    const model = "gpt-fixture-bot-choice";
    const first = { ...credential(provider, null), label: "First", preferences: [] };
    const second = {
      ...first,
      id: "connection-second",
      label: "Second",
      secretId: "secret-second",
      connectionRevision: 2,
    };
    const rows = [first, second];
    const prisma = {
      userModelCredential: { findMany: async () => rows },
      secret: {
        findMany: async () => rows.map(({ secretId }) => ({ id: secretId, ciphertext: secretId })),
      },
    } as unknown as PrismaClient;
    const load = async (value: string) =>
      JSON.stringify({
        type: "oauth",
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + 60_000,
        accountId: value === first.secretId ? "fixture-a" : "fixture-b",
      });
    const known = listPiCatalog().filter((item) => item.provider === provider);
    const anchors = known.slice(0, Math.ceil(known.length / 4)).map(({ id }) => id);
    const read = vi.fn<NonNullable<Parameters<typeof listOwnedModelConnections>[3]>["read"]>(
      async (_, account) =>
        [...anchors, ...(account.accountId === "fixture-a" ? [model] : [])].map((slug) => ({
          slug,
          reasoningEfforts: account.accountId === "fixture-a" ? ["low"] : ["high"],
          supportsImages: false,
          supportsFastTier: false,
        })),
    );
    const choices = await listOwnedModelConnections(prisma, { load }, actor, { read }, {});
    expect(
      choices.find(({ modelCredentialId }) => modelCredentialId === first.id)?.modelIds,
    ).toContain(model);
    expect(
      choices.find(({ modelCredentialId }) => modelCredentialId === second.id)?.modelIds,
    ).not.toContain(model);
    expect(
      choices
        .find(({ modelCredentialId }) => modelCredentialId === first.id)
        ?.thinkingLevels?.get(model),
    ).toEqual(["low"]);
    expect(
      choices
        .find(({ modelCredentialId }) => modelCredentialId === second.id)
        ?.thinkingLevels?.get(anchors[0]!),
    ).toEqual(["high"]);
    const botChoices = await listOwnedModelConnections(
      prisma,
      { load },
      actor,
      { read },
      { bot: true },
    );
    expect(botChoices.find((choice) => choice.modelCredentialId === first.id)?.modelIds).toContain(
      model,
    );
    expect(
      botChoices.find((choice) => choice.modelCredentialId === second.id)?.modelIds,
    ).not.toContain(model);
    read.mockClear();
    const scoped = await listOwnedModelConnections(
      prisma,
      { load },
      actor,
      { read },
      {
        bot: true,
        connectionLabel: "sEcOnD",
      },
    );
    expect(scoped.map((choice) => choice.modelCredentialId)).toEqual([second.id]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[1].accountId).toBe("fixture-b");
    read.mockResolvedValue(undefined);
    await expect(
      listOwnedModelConnections(prisma, { load }, actor, { read }, { bot: true }),
    ).resolves.toEqual([]);
    expect(read).toHaveBeenCalledWith(
      actor.userId,
      expect.objectContaining({
        connection: expect.objectContaining({ secretId: second.secretId, connectionRevision: 2 }),
      }),
      expect.objectContaining({ freshOnly: true }),
    );
  });

  it("lists only the owned registration's discovered ChatGPT models with its explicit credential id", async () => {
    const actor = { userId: "user-1", spaceId: "space-1" };
    const findMany = vi.fn(async () => [
      { ...credential("chatgpt-plan", "account-model"), preferences: [] },
    ]);
    const prisma = {
      userModelCredential: { findMany },
      secret: {
        findMany: async () => [{ id: "secret-chatgpt-plan", ciphertext: "encrypted-fixture" }],
      },
    } as unknown as PrismaClient;
    const load = vi.fn(async () => chatGPTPlaintext(["account-model", "another-account-model"]));
    await expect(listHelperModelConnections(prisma, { load }, actor)).resolves.toEqual([
      {
        modelCredentialId: "credential-chatgpt-plan",
        provider: "chatgpt-plan",
        modelIds: ["account-model", "another-account-model"],
        baseUrl: undefined,
      },
    ]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: actor.userId } }),
    );
    expect(load).toHaveBeenCalledWith("encrypted-fixture", "secret-chatgpt-plan");
  });
});

describe("helper model discovery metadata", () => {
  it("bounds legal large Unicode model lists and keeps usable complete tuples", () => {
    const choices = Array.from({ length: 50 }, (_, connection) => ({
      modelCredentialId: `connection-${connection}`,
      provider: "openai-compatible",
      modelIds: Array.from(
        { length: 500 },
        (_, model) => `${String(model).padStart(3, "0")}-${"界".repeat(508)}`,
      ),
    }));
    const description = helperModelChoicesDescription(choices);
    expect(new TextEncoder().encode(description).byteLength).toBeLessThanOrEqual(12_000);
    const payload = JSON.parse(
      description.slice(description.indexOf("{"), description.lastIndexOf("}") + 1),
    ) as {
      connections: Array<{
        model_credential_id: string;
        model_provider: string;
        model_ids: string[];
      }>;
      truncated: boolean;
    };
    expect(payload.truncated).toBe(true);
    expect(payload.connections.length).toBeGreaterThan(0);
    expect(payload.connections.length).toBeLessThanOrEqual(20);
    for (const entry of payload.connections) {
      const original = choices.find(
        (choice) => choice.modelCredentialId === entry.model_credential_id,
      )!;
      expect(entry.model_provider).toBe(original.provider);
      expect(entry.model_ids.length).toBeGreaterThan(0);
      expect(entry.model_ids.length).toBeLessThanOrEqual(8);
      expect(entry.model_ids.every((id) => original.modelIds.includes(id))).toBe(true);
    }
    expect(description).toContain("inherit the active model");
  });
});
