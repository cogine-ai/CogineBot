import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { ProviderCatalogSelections, StoredModelSecret } from "@rakazo/adapters";
import {
  CHATGPT_PLAN_PROVIDER_ID,
  enabledOpenAiCompatibleModelIds,
  isCatalogModelChoice,
  isLegacyConfiguredOpenRouterModel,
  loadStoredModelSecret,
  parseModelSecret,
  providerCatalogModel,
  readChatGPTPlanCredential,
  readChatGPTPlanModels,
  SUBSCRIPTION_SIGN_IN_PROVIDERS,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  ApprovalModelBackupListSchema,
  backupChoiceKey,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { findBoundModelCredential, Prisma } from "@rakazo/db";

type BindingClient = Pick<PrismaClient, "userModelCredential" | "secret" | "$queryRaw">;
type ReferenceClient = Pick<
  PrismaClient,
  | "bot"
  | "routine"
  | "run"
  | "steeringMessage"
  | "spaceBackupModel"
  | "spaceMember"
  | "spaceModelPreference"
  | "userModelCredential"
>;

export type ModelBindingInput = {
  modelProvider?: string | null;
  modelId?: string | null;
  modelCredentialId?: string | null;
  expectedRevision?: number;
};

export function assertConnectionRevision(
  credential: { connectionRevision: number },
  expectedRevision: number | undefined,
) {
  if (!Number.isInteger(expectedRevision) || !expectedRevision || expectedRevision < 1) {
    throw new ORPCError("BAD_REQUEST", { message: "Choose the model connection again." });
  }
  if (credential.connectionRevision !== expectedRevision) {
    throw new ORPCError("CONFLICT", { message: "Model connection changed. Reload and try again." });
  }
}

export async function loadConnectionSecret(
  prisma: Pick<PrismaClient, "secret">,
  secrets: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
) {
  try {
    const loaded = await loadStoredModelSecret(prisma, secrets, userId, secretId);
    if (loaded.status !== "loaded") {
      throw new ORPCError("BAD_REQUEST", { message: "Model connection is unavailable." });
    }
    return loaded;
  } catch (error) {
    if (error instanceof SecretStoreUnavailableError)
      throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
    throw error;
  }
}

export async function modelCatalogConnectionCurrent(
  prisma: Pick<PrismaClient, "userModelCredential" | "secret">,
  snapshot: {
    id: string;
    userId: string;
    provider: string;
    secretId: string;
    connectionRevision: number;
    ciphertext: string;
  },
): Promise<boolean> {
  const { id, userId, provider, secretId, connectionRevision, ciphertext } = snapshot;
  const [row, secret] = await Promise.all([
    prisma.userModelCredential.findFirst({
      where: { id, userId, provider, secretId, connectionRevision },
      select: { id: true },
    }),
    prisma.secret.findFirst({
      where: { id: secretId, userId, spaceId: null, ciphertext },
      select: { id: true },
    }),
  ]);
  return Boolean(row && secret);
}

export type PreparedModelBindingSecret = {
  modelCredentialId: string;
  secretId: string;
  ciphertext: string;
  plaintext: string;
  catalogModelId?: string;
};

/** Call inside the transaction which writes a pin or preference. */
export async function validateModelBinding(
  prisma: BindingClient,
  secrets: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  binding: ModelBindingInput,
  prepared?: PreparedModelBindingSecret,
  options?: { lockConnection: true; catalogSelections?: ProviderCatalogSelections },
) {
  if (!binding.modelProvider && !binding.modelId && !binding.modelCredentialId) return null;
  if (!binding.modelProvider || !binding.modelId || !binding.modelCredentialId) {
    throw new ORPCError("BAD_REQUEST", { message: "Choose a model connection." });
  }
  if (
    options?.lockConnection ||
    Object.hasOwn(SUBSCRIPTION_SIGN_IN_PROVIDERS, binding.modelProvider)
  ) {
    // Hold the selected connection through the pin write, including changes
    // made by another Space that uses the same account-owned connection.
    const locked = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM user_model_credentials
      WHERE id=${binding.modelCredentialId} AND "userId"=${actor.userId}
        AND provider=${binding.modelProvider} FOR SHARE
    `);
    if (locked.length !== 1)
      throw new ORPCError("NOT_FOUND", { message: "Model connection not found." });
  }
  const credential = await findBoundModelCredential(prisma, actor, {
    provider: binding.modelProvider,
    modelId: binding.modelId,
    modelCredentialId: binding.modelCredentialId,
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Model connection not found." });
  assertConnectionRevision(credential, binding.expectedRevision);
  let loaded: { plaintext: string; ciphertext: string };
  if (prepared) {
    const row = await prisma.secret.findFirst({
      where: { id: credential.secretId, userId: actor.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (
      credential.id !== prepared.modelCredentialId ||
      credential.secretId !== prepared.secretId ||
      row?.ciphertext !== prepared.ciphertext
    )
      throw new ORPCError("CONFLICT", {
        message: "Model connection changed. Reload and try again.",
      });
    loaded = prepared;
  } else loaded = await loadConnectionSecret(prisma, secrets, actor.userId, credential.secretId);
  let secret: ReturnType<typeof parseModelSecret>;
  try {
    secret = parseModelSecret(loaded.plaintext);
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Model connection is unavailable." });
  }
  const confirmed =
    prepared?.catalogModelId ??
    options?.catalogSelections?.read(credential, secret).find((id) => id === binding.modelId);
  assertBoundModelChoice(credential, binding.modelId, secret, confirmed);
  return {
    credential,
    secret,
    modelId: binding.modelId,
    plaintext: loaded.plaintext,
    ciphertext: loaded.ciphertext,
  };
}

export function assertBoundModelChoice(
  credential: NonNullable<Awaited<ReturnType<typeof findBoundModelCredential>>>,
  modelId: string,
  secret: StoredModelSecret,
  confirmedCatalogModelId?: string,
) {
  const { provider, defaultModel } = credential;
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (
      secret.kind !== "openai_compatible" ||
      !enabledOpenAiCompatibleModelIds(secret, defaultModel).includes(modelId)
    ) {
      throw new ORPCError("BAD_REQUEST", {
        message: "That model is not enabled for this connection.",
      });
    }
  } else if (provider === CHATGPT_PLAN_PROVIDER_ID) {
    if (
      secret.kind !== "oauth" ||
      !readChatGPTPlanCredential(secret.credential) ||
      !readChatGPTPlanModels(secret.credential).some((model) => model.id === modelId)
    ) {
      throw new ORPCError("BAD_REQUEST", {
        message: "That model is not available for this ChatGPT connection.",
      });
    }
  } else if (
    !isCatalogModelChoice(provider, modelId) &&
    confirmedCatalogModelId !== modelId &&
    (defaultModel !== modelId ||
      (providerCatalogModel(provider, modelId) !== undefined &&
        !isLegacyConfiguredOpenRouterModel(credential, secret, modelId)))
  ) {
    throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that provider." });
  }
}

export type ModelConnectionReference = {
  kind: "bot" | "routine" | "backup" | "space-default" | "image-default" | "run" | "steering";
  id: string;
  name: string;
  spaceId: string;
  provider: string;
  modelId: string | null;
  modelCredentialId: string | null;
  unresolved: boolean;
};

/** Account ownership scopes every query; the caller filters names by current membership. */
export async function listModelConnectionReferences(
  prisma: ReferenceClient,
  userId: string,
  credentialId?: string,
  options?: { includeQuotaWaits: boolean },
): Promise<ModelConnectionReference[]> {
  const liveStatuses = ACTIVE_RUN_STATUSES.filter(
    (status) => options?.includeQuotaWaits !== false || status !== "waiting_limit",
  );
  const pin = { spaceId: true, modelId: true, modelCredentialId: true } as const;
  const where = {
    userId,
    modelProvider: { not: null },
    modelId: { not: null },
    ...(credentialId ? { modelCredentialId: credentialId } : {}),
  };
  const [bots, routines, backups, members, preferences, runs, steering, credentials] =
    await Promise.all([
      prisma.bot.findMany({ where, select: { ...pin, id: true, name: true, modelProvider: true } }),
      prisma.routine.findMany({
        where,
        select: { ...pin, id: true, name: true, modelProvider: true },
      }),
      prisma.spaceBackupModel.findMany({
        where: { userId, ...(credentialId ? { modelCredentialId: credentialId } : {}) },
        select: { ...pin, provider: true, position: true },
      }),
      prisma.spaceMember.findMany({
        where: { userId },
        select: {
          spaceId: true,
          approvalModelOverride: true,
          approvalModelBackups: true,
          imageModelProvider: true,
          imageModelId: true,
          imageModelCredentialId: true,
        },
      }),
      prisma.spaceModelPreference.findMany({
        where: { userId, isDefault: true, ...(credentialId ? { credentialId } : {}) },
        select: { spaceId: true, id: true, modelId: true, credentialId: true },
      }),
      prisma.run.findMany({
        where: { ...where, status: { in: liveStatuses } },
        select: { ...pin, id: true, modelProvider: true, bot: { select: { name: true } } },
      }),
      prisma.steeringMessage.findMany({
        where: {
          userId,
          modelProvider: { not: null },
          modelId: { not: null },
          ...(credentialId ? { modelCredentialId: credentialId } : {}),
          // Claimed context can be released after recovery until the run finishes.
          OR: [{ runId: null }, { run: { status: { in: liveStatuses } } }],
        },
        select: {
          id: true,
          modelProvider: true,
          modelId: true,
          modelCredentialId: true,
          bot: { select: { name: true } },
          message: { select: { thread: { select: { spaceId: true } } } },
        },
      }),
      prisma.userModelCredential.findMany({
        where: { userId },
        select: { id: true, provider: true },
      }),
    ]);
  const providers = new Map(credentials.map((row) => [row.id, row.provider]));
  const bound = (id: string | null, provider: string) =>
    Boolean(id && providers.get(id) === provider);
  const named = (
    kind: "bot" | "routine" | "run" | "steering",
    row: {
      id: string;
      spaceId: string;
      modelId: string | null;
      modelCredentialId: string | null;
      modelProvider: string | null;
    },
    name: string,
  ): ModelConnectionReference => ({
    kind,
    id: row.id,
    name,
    spaceId: row.spaceId,
    provider: row.modelProvider ?? "",
    modelId: row.modelId,
    modelCredentialId: row.modelCredentialId,
    unresolved: !bound(row.modelCredentialId, row.modelProvider ?? ""),
  });
  return [
    ...bots.map((row) => named("bot", row, row.name)),
    ...routines.map((row) => named("routine", row, row.name)),
    ...backups.map((row) => ({
      kind: "backup" as const,
      id: JSON.stringify([row.spaceId, row.position]),
      name: "Backup models",
      spaceId: row.spaceId,
      provider: row.provider,
      modelId: row.modelId,
      modelCredentialId: row.modelCredentialId,
      unresolved: !bound(row.modelCredentialId, row.provider),
    })),
    ...members.flatMap(({ spaceId, approvalModelOverride, approvalModelBackups }) =>
      approvalModelOverride === false
        ? []
        : (ApprovalModelBackupListSchema.safeParse(approvalModelBackups).data ?? [])
            .filter((choice) => !credentialId || choice.modelCredentialId === credentialId)
            .map((choice) => ({
              kind: "backup" as const,
              id: JSON.stringify(["approval", spaceId, backupChoiceKey(choice)]),
              name: "Approval model backups",
              spaceId,
              ...choice,
              unresolved: !bound(choice.modelCredentialId, choice.provider),
            })),
    ),
    ...members
      .filter(
        (row) =>
          row.imageModelCredentialId &&
          (!credentialId || row.imageModelCredentialId === credentialId),
      )
      .map((row) => ({
        kind: "image-default" as const,
        id: `image:${row.spaceId}`,
        name: "Image generation model",
        spaceId: row.spaceId,
        provider: row.imageModelProvider ?? "",
        modelId: row.imageModelId,
        modelCredentialId: row.imageModelCredentialId,
        unresolved: !bound(row.imageModelCredentialId, row.imageModelProvider ?? ""),
      })),
    ...preferences.map((row) => ({
      kind: "space-default" as const,
      id: row.id,
      name: "Space default",
      spaceId: row.spaceId,
      provider: providers.get(row.credentialId) ?? "",
      modelId: row.modelId,
      modelCredentialId: row.credentialId,
      unresolved: !providers.has(row.credentialId),
    })),
    ...runs.map((row) => named("run", row, row.bot.name)),
    ...steering.map((row) =>
      named("steering", { ...row, spaceId: row.message.thread.spaceId }, row.bot.name),
    ),
  ];
}

export function refuseModelReferences(references: ModelConnectionReference[]) {
  if (references.length === 0) return;
  const names = [...new Set(references.map((row) => row.name))];
  throw new ORPCError("BAD_REQUEST", {
    message: `In use by ${names.join(", ")}. Pick another model for them first.`,
  });
}

export async function refuseAccountModelReferences(
  prisma: Pick<PrismaClient, "spaceMember">,
  userId: string,
  references: ModelConnectionReference[],
) {
  if (references.length === 0) return;
  const memberships = await prisma.spaceMember.findMany({
    where: { userId },
    select: { spaceId: true },
  });
  const visible = new Set(memberships.map((membership) => membership.spaceId));
  refuseModelReferences(
    references.map((reference) => ({
      ...reference,
      name: visible.has(reference.spaceId) ? reference.name : "Models in another space",
    })),
  );
}
