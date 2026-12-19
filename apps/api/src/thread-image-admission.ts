import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { CodexLiveCatalog, ModelChoice } from "@rakazo/adapters";
import {
  CHATGPT_OAUTH_PROVIDER,
  CHATGPT_PLAN_PROVIDER_ID,
  codexLiveModel,
  connectionModelImageInput,
  enabledOpenAiCompatibleModelIds,
  findConnectedModelCredential,
  knownModelImageInput,
  loadStoredModelSecret,
  modelAcceptsImageInput,
  parseModelSecret,
  runModelChoice,
  selectConfiguredModel,
} from "@rakazo/adapters";
import type { Actor, ImageInputStatus } from "@rakazo/contracts";
import {
  BotSettingsRunSnapshot,
  runAttemptModelSchema,
  runQuotaWaitStateSchema,
} from "@rakazo/contracts";
import { MODEL_IMAGE_INPUT_ERROR, MODEL_IMAGE_INPUT_UNKNOWN } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  findAuthorizedSpaceModelCredential,
  findEffectiveModelDefault,
  runAsSystem,
} from "@rakazo/db";

export type ImageAdmissionRun = ModelChoice & {
  id: string;
  status: string;
  trigger: string;
  modelPinned?: boolean;
  requiresSpaceModelBinding?: boolean;
  leaseFence?: number;
  attemptModel?: unknown;
  botSettingsSnapshot?: unknown;
  quotaWait?: unknown;
  sourceMessage?: { blocks: unknown } | null;
};

export type ImageAdmissionConfiguration = {
  secrets: Pick<SecretStore, "load">;
  deployment: { provider: string; model: string } | null;
  scripted?: boolean;
  codexCatalog?: CodexLiveCatalog;
};

/** Read the same model/connection as execution without refreshing credentials or probing a model. */
export async function resolveThreadImageInput(
  prisma: Prisma.TransactionClient,
  actor: Actor,
  botId: string,
  run?: ImageAdmissionRun,
  configuration?: ImageAdmissionConfiguration,
  lockConnection = false,
) {
  let bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      userId: actor.userId,
      spaceId: actor.spaceId,
      NOT: { sharedChat: true, teamAccessKey: { not: null } },
    },
    select: { modelProvider: true, modelId: true, modelCredentialId: true, thinkingLevel: true },
  });
  if (!bot) {
    const member = await prisma.thread.findFirst({
      where: {
        spaceId: actor.spaceId,
        OR: [
          { memberBotId: botId, userId: actor.userId, memberGrant: { not: null } },
          { teamBotId: botId, teamReaders: { some: { userId: actor.userId } } },
        ],
      },
      select: { id: true },
    });
    if (!member) throw new ORPCError("NOT_FOUND");
    bot = { modelProvider: null, modelId: null, modelCredentialId: null, thinkingLevel: null };
  }
  const quota = runQuotaWaitStateSchema.safeParse(run?.quotaWait).data?.target;
  const attempt =
    run?.status === "running" ? runAttemptModelSchema.safeParse(run.attemptModel).data : undefined;
  const activeAttempt = attempt?.leaseFence === run?.leaseFence ? attempt : undefined;
  const snapshot = quota
    ? undefined
    : BotSettingsRunSnapshot.safeParse(run?.botSettingsSnapshot).data;
  // An unpinned Run in setup can still carry the last lease's model columns.
  if (
    run?.status === "running" &&
    !run.modelPinned &&
    !activeAttempt &&
    !quota &&
    !configuration?.scripted
  ) {
    return { status: "unknown" as const };
  }
  const pinned = run ? runModelChoice(run, bot) : bot;
  const override = activeAttempt
    ? {
        modelProvider: activeAttempt.provider,
        modelId: activeAttempt.modelId,
        modelCredentialId: activeAttempt.modelCredentialId,
        thinkingLevel: null,
      }
    : quota
      ? {
          modelProvider: quota.provider,
          modelId: quota.modelId,
          modelCredentialId: quota.modelCredentialId,
          thinkingLevel: null,
        }
      : pinned;
  const inheritsPinnedConnection =
    run?.requiresSpaceModelBinding &&
    override.modelProvider === pinned.modelProvider &&
    override.modelId === pinned.modelId &&
    override.modelCredentialId === pinned.modelCredentialId;
  const readSelection = async () => {
    const hasOverride = Boolean(override.modelProvider && override.modelId);
    let overrideCredential: Awaited<ReturnType<typeof findConnectedModelCredential>> = null;
    if (override.modelProvider && override.modelId) {
      overrideCredential = inheritsPinnedConnection
        ? await findAuthorizedSpaceModelCredential(
            prisma,
            actor,
            override.modelProvider,
            override.modelCredentialId,
          )
        : await findConnectedModelCredential(
            prisma,
            actor,
            override.modelProvider,
            override.modelId,
            override.modelCredentialId ?? null,
          );
    }
    const chosen = hasOverride ? null : await findEffectiveModelDefault(prisma, actor);
    const selection = selectConfiguredModel({
      override,
      overrideCredential,
      defaultCredential: chosen?.credential ?? null,
      defaultUnavailable: Boolean(chosen?.unavailable),
      settings: await runAsSystem("read deployment defaults for image admission", () =>
        prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      ),
      deployment: configuration?.deployment ?? null,
    });
    return {
      ...selection,
      inheritsAccountModel: chosen?.source === "account",
      blocked:
        Boolean(chosen?.unavailable) || (Boolean(inheritsPinnedConnection) && !overrideCredential),
    };
  };
  let selected = await readSelection();
  if (lockConnection && selected.credential) {
    const { id, provider } = selected.credential;
    const locked = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM user_model_credentials
      WHERE id = ${id} AND "userId" = ${actor.userId} AND provider = ${provider}
      FOR SHARE
    `;
    if (locked.length !== 1) return { status: "unknown" as const };
    // A connection edit also updates the Space preference in the same commit.
    // Resolve it again after the lock so the capability and selected model agree.
    selected = await readSelection();
    if (selected.credential?.id !== id) return { status: "unknown" as const };
  }
  if (selected.blocked) return { status: "unknown" as const };
  if (
    snapshot &&
    snapshot.modelCredentialId === selected.credential?.id &&
    snapshot.connectionRevision !== selected.credential.connectionRevision
  )
    return { status: "unknown" as const };
  if (snapshot?.modelCredentialId && !selected.credential) return { status: "unknown" as const };
  const provider = selected.provider;
  const id = selected.id;
  if (!provider || !id) {
    const status: ImageInputStatus = configuration?.scripted ? "supported" : "unknown";
    return { status };
  }
  let supportsImages =
    configuration?.scripted && provider === "scripted" ? true : knownModelImageInput(provider, id);
  const credential = selected.credential;
  if (provider === "openai-compatible" && !credential && modelAcceptsImageInput(provider, id))
    supportsImages = true;
  if (
    (supportsImages === undefined ||
      selected.inheritsAccountModel ||
      inheritsPinnedConnection ||
      [CHATGPT_PLAN_PROVIDER_ID, CHATGPT_OAUTH_PROVIDER].includes(provider)) &&
    credential &&
    configuration
  ) {
    let stored: Awaited<ReturnType<typeof loadStoredModelSecret>>;
    try {
      stored = await loadStoredModelSecret(
        prisma,
        configuration.secrets,
        actor.userId,
        credential.secretId,
      );
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError)
        throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
      throw error;
    }
    if (stored.status !== "loaded") return { status: "unknown" as const };
    let secret: ReturnType<typeof parseModelSecret>;
    try {
      secret = parseModelSecret(stored.plaintext);
      if (
        provider === "openai-compatible" &&
        (secret.kind !== "openai_compatible" ||
          !enabledOpenAiCompatibleModelIds(secret, credential.defaultModel).includes(id.trim()))
      )
        return { status: "unknown" as const };
      supportsImages =
        connectionModelImageInput(provider, id, credential, secret) ?? supportsImages;
    } catch {
      return { status: "unknown" as const };
    }
    if (provider === CHATGPT_OAUTH_PROVIDER && configuration.codexCatalog) {
      const live = await codexLiveModel(configuration.codexCatalog, actor.userId, secret, id, {
        connection: credential,
        waitMs: lockConnection ? 0 : undefined,
      });
      if (live?.supportsImages !== undefined) supportsImages = live.supportsImages;
    }
  }
  const status: ImageInputStatus =
    supportsImages === undefined ? "unknown" : supportsImages ? "supported" : "unsupported";
  return {
    status,
    modelPin:
      !run && credential
        ? {
            modelProvider: provider,
            modelId: id,
            modelCredentialId: credential.id,
            thinkingLevel: selected.thinkingLevel,
            ...(selected.thinkingLevel &&
              !override.thinkingLevel && {
                usesDefaultThinkingLevel: true as const,
              }),
            ...(selected.inheritsAccountModel && { requiresSpaceModelBinding: true as const }),
          }
        : undefined,
  };
}

export async function threadModelImageInput(
  ...args: Parameters<typeof resolveThreadImageInput>
): Promise<ImageInputStatus> {
  return (await resolveThreadImageInput(...args)).status;
}

export function assertImageInputStatus(status: ImageInputStatus, botId: string): void {
  if (status === "supported") return;
  throw new ORPCError("CONFLICT", {
    message: status === "unknown" ? MODEL_IMAGE_INPUT_UNKNOWN : MODEL_IMAGE_INPUT_ERROR,
    data: { reason: "model_image_input_unsupported", imageInputStatus: status, botId },
  });
}
