import { ORPCError } from "@orpc/server";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type {
  ApiKeyModelCatalog,
  ModelDirectoryFailure,
  probeModelInference,
} from "@rakazo/adapters";
import {
  applyCodexLiveCatalog,
  buildModelConnectPlaintext,
  CHATGPT_OAUTH_PROVIDER,
  CHATGPT_PLAN_PROVIDER_ID,
  CODEX_MODEL_CHECK_WAIT_MS,
  codexConnectionDirectory,
  codexDirectoryModel,
  codexLiveCatalogsForSpace,
  codexLiveListsModel,
  compatibleThinkingLevels,
  confirmedCodexModelIds,
  defaultCatalogModelId,
  enabledOpenAiCompatibleModelIds,
  isCatalogModelChoice,
  isLegacyConfiguredOpenRouterModel,
  isOpenCodeOAuthProvider,
  listAvailablePiCatalog,
  listImageModelOptionsForCredentials,
  listPiCatalog,
  loadStoredModelSecret,
  lockModelOAuthProvider,
  ModelReleaseCache,
  modelConnectionErrorMessage,
  modelCredentialAuthKindsForSpace,
  modelCredentialDto,
  oauthCredentialAccountId,
  parseModelSecret,
  probeCatalogProviderModels,
  probeOpenAiCompatibleModels,
  providerCatalogModel,
  readChatGPTPlanModels,
  readCodexLiveModels,
  revokeOpenCodeOAuthToken,
  SUBSCRIPTION_SIGN_IN_PROVIDERS,
  scriptedCatalogEntry,
  serializeModelSecret,
  supportsProviderCatalogModels,
  updateStoredModelSecret,
  validateExplicitImageChoice,
  waitForModelOAuthSave,
  withCatalogModelAliases,
  withModelSettings,
} from "@rakazo/adapters";
import type {
  Actor,
  ModelCatalogProbeInput,
  ModelInferenceProbeStatus,
  SetAccountDefaultModelInput,
} from "@rakazo/contracts";
import {
  isModelInferenceRefusal,
  MAX_MODEL_SETTINGS_PER_CONNECTION,
  modelOutputLeavesInputRoom,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  ThinkingLevelSchema,
  usableModelId,
} from "@rakazo/contracts";
import {
  catalogEntryFor,
  clampCatalogThinkingLevel,
  MODEL_INFERENCE_PROBE_MESSAGES,
  modelSettingsDefaults,
} from "@rakazo/core";
import {
  deleteUnreferencedCredentialSecret,
  findEffectiveModelDefault,
  findNewestUserModelCredential,
  listSpaceBackupModels,
  lockAccountModelSelection,
  lockSpaceModelSelection,
  newestModelCredentialOrder,
  Prisma,
  readModelDefaults,
  readThinkingDefaults,
  recordCredentialAudit,
  recordSpaceModelChoice,
  recordSpaceThinkingEdit,
  replaceSpaceBackupModels,
  runAsSystemInTransaction,
  selectSpaceModelPreference,
  setAccountDefaultModel,
  syncSpaceThinkingDefault,
  updateModelDefaults,
  updateThinkingDefaults,
} from "@rakazo/db";
import {
  applyChatGPTPlanCatalog,
  createChatGPTPlanLogin,
  disconnectChatGPTPlan,
  isLocalChatGPTPlanOrigin,
  listChatGPTPlanProfiles,
} from "../chatgpt-plan.js";
import {
  assertConnectionRevision,
  listModelConnectionReferences,
  loadConnectionSecret,
  modelCatalogConnectionCurrent,
  refuseAccountModelReferences,
  validateModelBinding,
} from "../model-bindings.js";
import { withSerializableRetry } from "../serializable-retry.js";
import { prepareThinkingModel } from "../thinking-defaults.js";
import type { RouterBindings } from "./context.js";
import type { CatalogSelectionOwner, RouterDeps } from "./shared.js";
import {
  modelConnectionChanged,
  persistModelCredential,
  prepareBoundModelAuth,
  signProviderCatalogChoice,
  throwIfAborted,
} from "./shared.js";

function dynamicProviderCatalogModel(provider: string, modelId: string) {
  return (
    Boolean(providerCatalogModel(provider, modelId)) && !isCatalogModelChoice(provider, modelId)
  );
}

function modelInferenceRejection(inferenceStatus: Exclude<ModelInferenceProbeStatus, "accepted">) {
  return new ORPCError("BAD_REQUEST", {
    data: { inferenceStatus },
    message: MODEL_INFERENCE_PROBE_MESSAGES[inferenceStatus].replace(
      "{provider}",
      "Your model provider",
    ),
  });
}

async function confirmDraftCatalogChoice(
  deps: Pick<RouterDeps, "providerCatalogSelections">,
  catalog: ApiKeyModelCatalog | undefined,
  selection: { provider: string; modelId: string; apiKey: string },
  ensureCurrent: () => Promise<void>,
  signal?: AbortSignal,
): Promise<true | "model" | "unavailable" | ModelDirectoryFailure> {
  if (!catalog || !deps.providerCatalogSelections) return "unavailable";
  await ensureCurrent();
  const { models, failure } = await catalog.observeDraft(
    selection.provider,
    selection.apiKey,
    signal,
  );
  await ensureCurrent();
  if (failure) return failure;
  if (!models) return "unavailable";
  return models.includes(selection.modelId) ? true : "model";
}

async function confirmProviderCatalogChoice(
  deps: RouterDeps,
  catalog: ApiKeyModelCatalog | undefined,
  snapshot: (Parameters<ApiKeyModelCatalog["read"]>[0] & CatalogSelectionOwner) | undefined,
  context: { signal?: AbortSignal; stillAuthorized?: () => Promise<boolean> },
  modelId: string,
  plaintext: string,
  previousPlaintext?: string,
  checkingInference = false,
): Promise<boolean | "model" | "unavailable" | ModelDirectoryFailure> {
  const secret = parseModelSecret(plaintext);
  const selections = deps.providerCatalogSelections;
  if (snapshot && selections?.read(snapshot, secret).includes(modelId)) return false;
  const previousKey = plaintextApiKey(previousPlaintext);
  if (!catalog || !selections || !snapshot || secret.kind !== "api_key" || !previousKey) {
    if (checkingInference) return "unavailable";
    throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that provider." });
  }
  const connection = {
    id: snapshot.id,
    userId: snapshot.userId,
    provider: snapshot.provider,
    secretId: snapshot.secretId,
    connectionRevision: snapshot.connectionRevision,
    ciphertext: snapshot.ciphertext,
  };
  const checkCurrent = async () => {
    if (context.signal?.aborted || (context.stillAuthorized && !(await context.stillAuthorized())))
      return false;
    return modelCatalogKeyCurrent(deps, connection, previousKey);
  };
  const {
    models: listed,
    fresh,
    failure,
  } = await catalog.observe(connection, secret.key.trim(), checkCurrent, {
    waitForRefresh: checkingInference,
  });
  if (!(await checkCurrent()))
    throw new ORPCError("CONFLICT", { message: "Model connection changed. Reload and try again." });
  if (checkingInference && failure) return failure;
  if (!listed?.includes(modelId)) {
    if (checkingInference) return fresh ? "model" : "unavailable";
    throw new ORPCError("BAD_REQUEST", {
      message: fresh
        ? "This model is missing from the provider’s list. You can choose another model."
        : "Confirm this model for the current API key, or choose another.",
    });
  }
  return true;
}

function plaintextApiKey(plaintext?: string) {
  if (plaintext === undefined) return undefined;
  try {
    const secret = parseModelSecret(plaintext);
    return secret.kind === "api_key" ? secret.key.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function modelCatalogKeyCurrent(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  snapshot: Parameters<ApiKeyModelCatalog["read"]>[0],
  apiKey: string,
) {
  if (!(await modelCatalogConnectionCurrent(deps.prisma, snapshot))) return false;
  const latest = parseModelSecret(await deps.secrets.load(snapshot.ciphertext, snapshot.secretId));
  return latest.kind === "api_key" && latest.key.trim() === apiKey;
}

type ModelProbeContext = {
  actor: Actor;
  signal?: AbortSignal;
  stillAuthorized?: () => Promise<boolean>;
};

async function ensureModelProbeAuthorized({ signal, stillAuthorized }: ModelProbeContext) {
  signal?.throwIfAborted();
  if (stillAuthorized && !(await stillAuthorized())) throw new ORPCError("FORBIDDEN");
  signal?.throwIfAborted();
}

async function ensureNewModelProbeTarget(
  deps: Pick<RouterDeps, "prisma">,
  context: ModelProbeContext,
  provider: string,
) {
  await ensureModelProbeAuthorized(context);
  if (await findNewestUserModelCredential(deps.prisma, context.actor.userId, provider))
    throw modelConnectionChanged();
  context.signal?.throwIfAborted();
}

async function loadSavedModelProbeKey(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  context: ModelProbeContext,
  input: Extract<ModelCatalogProbeInput, { credentialId: string }>,
) {
  const target = await loadSavedModelProbeConnection(deps, context, input);
  const key = plaintextApiKey(target.plaintext);
  if (!key) throw new ORPCError("BAD_REQUEST", { message: "Model connection is unavailable." });
  return {
    key,
    ...target,
    async ensureCurrent() {
      await ensureModelProbeAuthorized(context);
      if (!(await modelCatalogKeyCurrent(deps, target.snapshot, key)))
        throw modelConnectionChanged();
      context.signal?.throwIfAborted();
    },
  };
}

async function loadSavedModelProbeConnection(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  context: ModelProbeContext,
  input: Extract<ModelCatalogProbeInput, { credentialId: string }>,
) {
  await ensureModelProbeAuthorized(context);
  const owner = { id: input.credentialId, userId: context.actor.userId, provider: input.provider };
  const credential = await deps.prisma.userModelCredential.findFirst({
    where: owner,
    select: { secretId: true, connectionRevision: true, providerCatalogSelection: true },
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  assertConnectionRevision(credential, input.expectedRevision);
  const { secretId, connectionRevision } = credential;
  const { plaintext, ciphertext } = await loadConnectionSecret(
    deps.prisma,
    deps.secrets,
    owner.userId,
    secretId,
  ).catch(async (error: unknown) => {
    const current = await deps.prisma.userModelCredential.findFirst({
      where: { ...owner, connectionRevision, secretId },
      select: { id: true },
    });
    if (!current) throw modelConnectionChanged();
    throw error;
  });
  const snapshot = {
    ...owner,
    connectionRevision,
    secretId,
    ciphertext,
    providerCatalogSelection: credential.providerCatalogSelection,
  };
  return {
    plaintext,
    snapshot,
    async ensureCurrent() {
      await ensureModelProbeAuthorized(context);
      if (
        !(await modelCatalogConnectionCurrent(deps.prisma, snapshot)) ||
        (await deps.secrets.load(ciphertext, secretId)) !== plaintext ||
        !(await modelCatalogConnectionCurrent(deps.prisma, snapshot))
      )
        throw modelConnectionChanged();
      context.signal?.throwIfAborted();
    },
  };
}

export function createModelRoutes({
  apiKeyCatalog,
  canProbeInference,
  codexCatalog,
  deps,
  inferenceProbesEnabled,
  probeInference,
  refreshExpiredCredential,
  saveSubscription,
  procedures: { authed },
}: RouterBindings) {
  const releases =
    deps.env.modelLiveCatalogEnabled && inferenceProbesEnabled && deps.dataDir
      ? new ModelReleaseCache(deps.dataDir)
      : undefined;

  async function writeDefault<T>(
    context: ModelProbeContext,
    input: Pick<
      SetAccountDefaultModelInput,
      "provider" | "modelId" | "modelCredentialId" | "expectedRevision"
    > & {
      updateThinkingLevelOnly?: true;
    },
    account: boolean,
    apply: (
      tx: Prisma.TransactionClient,
      checked: NonNullable<Awaited<ReturnType<typeof validateModelBinding>>>,
      catalogThinkingLevels: readonly string[] | undefined,
    ) => Promise<T>,
    proofMayBeSaved: (result: T) => boolean = () => true,
  ) {
    const auth = await prepareBoundModelAuth(
      deps,
      context.actor,
      {
        modelProvider: input.provider,
        modelId: input.modelId,
        modelCredentialId: input.modelCredentialId,
        expectedRevision: input.expectedRevision,
      },
      codexCatalog,
      (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
    );
    try {
      const confirmNewModel =
        auth &&
        !input.updateThinkingLevelOnly &&
        !auth.legacyOpenRouterModel &&
        dynamicProviderCatalogModel(input.provider, input.modelId) &&
        auth.catalogModelId !== input.modelId &&
        (await confirmProviderCatalogChoice(
          deps,
          apiKeyCatalog,
          {
            id: auth.modelCredentialId,
            userId: context.actor.userId,
            provider: input.provider,
            secretId: auth.secretId,
            connectionRevision: auth.connectionRevision,
            ciphertext: auth.ciphertext,
          },
          context,
          input.modelId,
          auth.plaintext,
          auth.plaintext,
        )) === true;
      const prepared = confirmNewModel && auth ? { ...auth, catalogModelId: input.modelId } : auth;
      return await withSerializableRetry(() =>
        deps.prisma.$transaction(
          async (tx) => {
            if (account) await lockAccountModelSelection(tx, context.actor.userId, "write");
            else await lockSpaceModelSelection(tx, context.actor, "write");
            const checked = await validateModelBinding(
              tx,
              deps.secrets,
              context.actor,
              {
                modelProvider: input.provider,
                modelId: input.modelId,
                modelCredentialId: input.modelCredentialId,
                expectedRevision: input.expectedRevision,
              },
              prepared,
              account ? { lockConnection: true } : undefined,
            );
            if (
              !checked ||
              checked.credential.secretId !== prepared?.secretId ||
              checked.ciphertext !== prepared?.ciphertext
            )
              throw new ORPCError("CONFLICT", {
                message: "Model connection changed. Reload and try again.",
              });
            const result = await apply(tx, checked, prepared?.catalogThinkingLevels);
            if (confirmNewModel && proofMayBeSaved(result)) {
              // Choosing a model must never rewrite key material. In-place
              // rotation leaves the proof unusable with a different key.
              await tx.userModelCredential.update({
                where: { id: checked.credential.id },
                data: {
                  providerCatalogSelection: signProviderCatalogChoice(
                    deps,
                    checked.credential,
                    checked.secret,
                    input.modelId,
                  ),
                  updatedAt: checked.credential.updatedAt,
                },
              });
            }
            return result;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError)
        throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
      throw error;
    }
  }

  return {
    thinkingDefaults: authed.models.thinkingDefaults.handler(async ({ context }) => {
      const model = await prepareThinkingModel(
        deps.prisma,
        deps.secrets,
        context.actor,
        codexCatalog,
      );
      return readThinkingDefaults(deps.prisma, context.actor, model);
    }),
    updateThinkingDefaults: authed.models.updateThinkingDefaults.handler(
      async ({ context, input }) => {
        const model = await prepareThinkingModel(
          deps.prisma,
          deps.secrets,
          context.actor,
          codexCatalog,
        );
        return updateThinkingDefaults(deps.prisma, context.actor, input, model);
      },
    ),
    defaults: authed.models.defaults.handler(async ({ context }) =>
      readModelDefaults(deps.prisma, context.actor),
    ),
    updateDefaults: authed.models.updateDefaults.handler(async ({ context, input }) => {
      const { actor } = context;
      if (input.scope !== "space") return updateModelDefaults(deps.prisma, actor, input);
      const prepared =
        input.enabled && input.syncThinking
          ? await prepareThinkingModel(deps.prisma, deps.secrets, actor, codexCatalog)
          : null;
      return updateModelDefaults(deps.prisma, actor, input, {
        syncThinking: input.syncThinking
          ? (tx, settings) =>
              syncSpaceThinkingDefault(
                tx,
                actor,
                input.enabled
                  ? { mode: "fixed", prepared }
                  : { mode: "inherit", model: settings.account.value ?? settings.effective.choice },
              )
          : undefined,
        async canRestoreBinding(tx, choice, credential) {
          try {
            await validateModelBinding(
              tx,
              deps.secrets,
              actor,
              {
                modelProvider: choice.provider,
                modelId: choice.modelId,
                modelCredentialId: credential.id,
                expectedRevision: credential.connectionRevision,
              },
              undefined,
              { lockConnection: true, catalogSelections: deps.providerCatalogSelections },
            );
            return true;
          } catch (error) {
            if (error instanceof ORPCError && ["BAD_REQUEST", "NOT_FOUND"].includes(error.code))
              return false;
            throw error;
          }
        },
      });
    }),
    list: authed.models.list.handler(async ({ context }) => {
      const auth = await modelCredentialAuthKindsForSpace(deps.prisma, deps.secrets, context.actor);
      const available = listAvailablePiCatalog(auth.byProvider, auth.byModel);
      const live = await codexLiveCatalogsForSpace(
        deps.prisma,
        deps.secrets,
        context.actor,
        auth,
        codexCatalog,
        {
          // An expired bearer yields no catalog this round; kick the runtime's
          // locked refresh so the next read can see the account's real list.
          onExpiredToken: (secretId) =>
            refreshExpiredCredential(context.actor, secretId, CHATGPT_OAUTH_PROVIDER),
        },
      );
      const codexAvailable =
        live.size > 0 ? applyCodexLiveCatalog(available, auth, live) : available;
      const catalog =
        auth.byProvider[CHATGPT_PLAN_PROVIDER_ID] === "oauth"
          ? await applyChatGPTPlanCatalog(deps, context.actor, codexAvailable)
          : codexAvailable;
      // The scripted fixture only exists to drive the scripted runtime; a real
      // runtime cannot execute it, so it stays out of the user-facing catalog.
      if (inferenceProbesEnabled) return releases ? releases.annotate(catalog) : catalog;
      const catalogWithoutInference = catalog.map(
        ({ inferenceProbe: _inference, ...entry }) => entry,
      );
      return deps.env.agentRuntime === "scripted"
        ? [...catalogWithoutInference, scriptedCatalogEntry]
        : catalogWithoutInference;
    }),
    credentials: authed.models.credentials.handler(async ({ context, input }) => {
      const { actor, signal, stillAuthorized } = context;
      const { userId, spaceId } = actor;
      const catalogCache = input?.includeProviderCatalog ? apiKeyCatalog : undefined;
      const unavailableBotModels = deps.env.modelLiveCatalogEnabled === false ? [] : null;
      const rows = await deps.prisma.userModelCredential.findMany({
        where: { userId },
        include: {
          preferences: {
            where: { userId, spaceId },
          },
        },
        orderBy: newestModelCredentialOrder,
      });
      const secrets = rows.length
        ? await deps.prisma.secret.findMany({
            where: {
              id: { in: rows.map((row) => row.secretId) },
              userId,
              spaceId: null,
            },
            select: { id: true, ciphertext: true },
          })
        : [];
      const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
      let probeAuthorization: Promise<boolean> | undefined;
      const readback = await Promise.all(
        rows.map(async (row) => {
          const preference = row.preferences[0];
          const selected = {
            ...row,
            isDefault: preference?.isDefault ?? false,
            defaultModel: preference?.modelId ?? null,
            thinkingLevel: preference?.thinkingLevel ?? null,
          };
          const botDirectory = input?.includeBotModels && row.provider === CHATGPT_OAUTH_PROVIDER;
          const fallback = () => ({
            ...modelCredentialDto(selected),
            ...(botDirectory && { botModelIds: unavailableBotModels }),
          });
          const ciphertext = ciphertextById.get(row.secretId);
          if (!ciphertext) return { credential: fallback() };
          let plaintext: string;
          let credential: ReturnType<typeof modelCredentialDto>;
          let legacyOpenRouter = false;
          try {
            plaintext = await deps.secrets.load(ciphertext, row.secretId);
            credential = modelCredentialDto(selected, plaintext);
            const secret = parseModelSecret(plaintext);
            const saved = deps.providerCatalogSelections?.read(row, secret);
            legacyOpenRouter = Boolean(
              credential.modelId &&
                isLegacyConfiguredOpenRouterModel(row, secret, credential.modelId),
            );
            if (saved?.length) credential.savedProviderCatalogModelIds = saved;
            if (
              inferenceProbesEnabled &&
              deps.providerCatalogSelections &&
              supportsProviderCatalogModels(row.provider) &&
              credential.authKind === "api_key" &&
              (apiKeyCatalog || saved?.length)
            )
              credential.providerCatalogInferenceProbe = apiKeyCatalog ? "replacement" : "saved";
            if (
              credential.authKind === "api_key" &&
              credential.modelId &&
              dynamicProviderCatalogModel(row.provider, credential.modelId) &&
              !legacyOpenRouter &&
              !saved?.includes(credential.modelId)
            )
              credential.savedModelDirectory = {
                confirmationRequired: true,
                ...(!apiKeyCatalog ? { confirmationUnavailable: true } : {}),
              };
          } catch (error) {
            if (error instanceof SecretStoreUnavailableError)
              throw new ORPCError("SERVICE_UNAVAILABLE", {
                message: "Model connection is unavailable.",
              });
            return { credential: fallback() };
          }
          if (botDirectory) {
            credential.botModelIds =
              credential.authKind === "api_key"
                ? listAvailablePiCatalog({ [row.provider]: "api_key" })
                    .filter((entry) => entry.provider === row.provider)
                    .map((entry) => entry.id)
                : unavailableBotModels;
          }
          if ((!input?.includeProviderCatalog && !botDirectory) || signal?.aborted)
            return { credential };
          const secret = parseModelSecret(plaintext);
          const snapshot = {
            id: row.id,
            userId,
            provider: row.provider,
            secretId: row.secretId,
            connectionRevision: row.connectionRevision,
            ciphertext,
          };
          if (row.provider === CHATGPT_OAUTH_PROVIDER && secret.kind === "oauth") {
            probeAuthorization ??= stillAuthorized?.() ?? Promise.resolve(true);
            const current = () => modelCatalogConnectionCurrent(deps.prisma, snapshot);
            if (
              !(await probeAuthorization) ||
              signal?.aborted ||
              !(await current()) ||
              signal?.aborted
            )
              return { credential };
            const models =
              deps.env.modelLiveCatalogEnabled === false
                ? undefined
                : await readCodexLiveModels(codexCatalog, userId, secret, {
                    connection: snapshot,
                    freshOnly: true,
                    ...(botDirectory && { waitMs: CODEX_MODEL_CHECK_WAIT_MS, waitIfMissing: true }),
                    onExpiredToken: () =>
                      refreshExpiredCredential(actor, row.secretId, row.provider),
                  });
            return {
              credential,
              codexDirectory: { models, current },
            };
          }
          if (!catalogCache || secret.kind !== "api_key") return { credential };
          const apiKey = secret.key.trim();
          const current = () => modelCatalogKeyCurrent(deps, snapshot, apiKey);
          const { models: listed, fresh } = await catalogCache.observe(
            snapshot,
            apiKey,
            async () => {
              probeAuthorization ??= stillAuthorized?.() ?? Promise.resolve(true);
              return (
                (await probeAuthorization) &&
                !signal?.aborted &&
                (await current()) &&
                !signal?.aborted
              );
            },
          );
          return listed
            ? { credential, catalog: { current, listed, fresh, legacyOpenRouter } }
            : { credential };
        }),
      );
      const credentials = readback.map(({ credential }) => credential);
      if (!readback.some((entry) => entry.catalog || entry.codexDirectory) || signal?.aborted)
        return credentials;
      try {
        if (stillAuthorized && !(await stillAuthorized())) return credentials;
        const verified = await Promise.all(
          readback.map(async ({ credential, catalog, codexDirectory }) => {
            if (codexDirectory && (await codexDirectory.current())) {
              const botModels = input?.includeBotModels
                ? {
                    botModelIds:
                      confirmedCodexModelIds(codexDirectory.models) ?? unavailableBotModels,
                  }
                : {};
              if (!input?.includeProviderCatalog) return { ...credential, ...botModels };
              const directory = codexConnectionDirectory(
                codexDirectory.models,
                credential.modelId,
                inferenceProbesEnabled,
              );
              return {
                ...credential,
                ...botModels,
                ...(directory.models.length ? { connectionCatalogModels: directory.models } : {}),
                connectionCatalogImages: directory.images,
                savedModelDirectory: directory.savedModelDirectory,
              };
            }
            if (!catalog || !(await catalog.current())) return credential;
            const savedModel = credential.modelId;
            const listed = withCatalogModelAliases(credential.provider, catalog.listed);
            const notListed =
              catalog.fresh &&
              !catalog.legacyOpenRouter &&
              savedModel !== undefined &&
              providerCatalogModel(credential.provider, savedModel) !== undefined &&
              !listed.includes(savedModel);
            return {
              ...credential,
              providerListedModelIds: listed,
              ...(notListed
                ? {
                    savedModelDirectory: {
                      ...credential.savedModelDirectory,
                      notListed: true as const,
                    },
                  }
                : {}),
            };
          }),
        );
        return signal?.aborted ? credentials : verified;
      } catch {
        // Directory observations are optional. Preserve the completed credential readback.
        return credentials;
      }
    }),
    backups: authed.models.backups.handler(async ({ context }) =>
      listSpaceBackupModels(deps.prisma, context.actor),
    ),
    references: authed.models.references.handler(async ({ context, input }) => {
      if (input.credentialId) {
        const credential = await deps.prisma.userModelCredential.findFirst({
          where: { id: input.credentialId, userId: context.actor.userId },
          select: { id: true },
        });
        if (!credential) throw new ORPCError("NOT_FOUND");
      }
      const [references, memberships] = await Promise.all([
        listModelConnectionReferences(deps.prisma, context.actor.userId, input.credentialId, {
          includeQuotaWaits: false,
        }),
        deps.prisma.spaceMember.findMany({
          where: { userId: context.actor.userId },
          select: { spaceId: true },
        }),
      ]);
      const visible = new Set(memberships.map((membership) => membership.spaceId));
      return { references: references.filter((reference) => visible.has(reference.spaceId)) };
    }),
    setBackups: authed.models.setBackups.handler(async ({ context, input }) => {
      const prepared = await Promise.all(
        input.map((choice) =>
          prepareBoundModelAuth(
            deps,
            context.actor,
            {
              modelProvider: choice.provider,
              modelId: choice.modelId,
              modelCredentialId: choice.modelCredentialId,
              expectedRevision: choice.expectedRevision,
            },
            codexCatalog,
            (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
          ),
        ),
      );
      await replaceSpaceBackupModels(deps.prisma, context.actor, input, async (tx) => {
        for (const [index, choice] of input.entries())
          await validateModelBinding(
            tx,
            deps.secrets,
            context.actor,
            {
              modelProvider: choice.provider,
              modelId: choice.modelId,
              modelCredentialId: choice.modelCredentialId,
              expectedRevision: choice.expectedRevision,
            },
            prepared[index],
          );
      });
      return { ok: true as const };
    }),
    saveModelSettings: authed.models.saveModelSettings.handler(async ({ context, input }) => {
      const credential = await deps.prisma.userModelCredential.findFirst({
        where: { id: input.credentialId, userId: context.actor.userId },
        include: {
          preferences: {
            where: { userId: context.actor.userId, spaceId: context.actor.spaceId },
          },
        },
      });
      if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
      const defaultModel = credential.preferences[0]?.modelId;
      const saved = await updateStoredModelSecret(
        deps.prisma,
        deps.secrets,
        context.actor,
        credential.secretId,
        credential.provider,
        (secret) => {
          if (
            Object.keys(input.settings).length > 0 &&
            secret.kind === "openai_compatible" &&
            secret.enabledModelIds !== undefined &&
            !enabledOpenAiCompatibleModelIds(secret, defaultModel).includes(input.modelId)
          )
            throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that connection" });
          const entry =
            credential.provider === CHATGPT_PLAN_PROVIDER_ID && secret.kind === "oauth"
              ? readChatGPTPlanModels(secret.credential).find((model) => model.id === input.modelId)
              : catalogEntryFor(listPiCatalog(), credential.provider, input.modelId);
          const discovered =
            !entry && dynamicProviderCatalogModel(credential.provider, input.modelId)
              ? providerCatalogModel(credential.provider, input.modelId)
              : undefined;
          const defaults = modelSettingsDefaults(credential.provider, entry ?? discovered);
          if (
            (input.settings.maxTokens !== undefined ||
              input.settings.contextWindow !== undefined) &&
            !modelOutputLeavesInputRoom(
              input.settings.maxTokens ?? defaults.maxTokens,
              input.settings.contextWindow ?? defaults.contextWindow,
            )
          )
            throw new ORPCError("BAD_REQUEST", {
              message: "Maximum output tokens must be below the context limit.",
            });
          const next = withModelSettings(secret, input.modelId, input.settings);
          const count = (value: typeof secret) => Object.keys(value.models ?? {}).length;
          if (count(next) > MAX_MODEL_SETTINGS_PER_CONNECTION && count(next) > count(secret))
            throw new ORPCError("BAD_REQUEST", {
              message: "Too many models on this connection have their own settings",
            });
          return next;
        },
      );
      if (!saved) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
      return { ok: true as const };
    }),
    imageModelSettings: authed.models.imageModelSettings.handler(async ({ context }) => {
      const { userId, spaceId } = context.actor;
      const [rows, member] = await Promise.all([
        deps.prisma.userModelCredential.findMany({
          where: { userId },
          include: {
            preferences: {
              where: { userId, spaceId },
            },
          },
          orderBy: newestModelCredentialOrder,
        }),
        deps.prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId, userId } },
          select: {
            imageModelProvider: true,
            imageModelId: true,
            imageModelCredentialId: true,
          },
        }),
      ]);
      const secrets = rows.length
        ? await deps.prisma.secret.findMany({
            where: {
              id: { in: rows.map((row) => row.secretId) },
              userId,
              spaceId: null,
            },
            select: { id: true, ciphertext: true },
          })
        : [];
      const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
      const credentials = await Promise.all(
        rows.map(async (row) => {
          const preference = row.preferences[0];
          const selected = {
            ...row,
            isDefault: preference?.isDefault ?? false,
            defaultModel: preference?.modelId ?? null,
            thinkingLevel: preference?.thinkingLevel ?? null,
          };
          const ciphertext = ciphertextById.get(row.secretId);
          if (!ciphertext) return modelCredentialDto(selected);
          try {
            const plaintext = await deps.secrets.load(ciphertext, row.secretId);
            return modelCredentialDto(selected, plaintext);
          } catch (error) {
            if (error instanceof SecretStoreUnavailableError)
              throw new ORPCError("SERVICE_UNAVAILABLE", {
                message: "Model connection is unavailable.",
              });
            return modelCredentialDto(selected);
          }
        }),
      );
      const options = listImageModelOptionsForCredentials(credentials);
      const hasChoice = Boolean(
        member?.imageModelProvider && member.imageModelId && member.imageModelCredentialId,
      );
      const choice = hasChoice
        ? {
            provider: member!.imageModelProvider!,
            modelId: member!.imageModelId!,
            modelCredentialId: member!.imageModelCredentialId!,
          }
        : null;
      const unresolved =
        choice !== null && validateExplicitImageChoice(choice, options) === undefined;
      return {
        choice,
        options: releases && options.length ? await releases.annotateImages(options) : options,
        ...(unresolved ? { unresolved: true } : {}),
      };
    }),
    setImageModel: authed.models.setImageModel.handler(async ({ context, input }) => {
      const { userId, spaceId } = context.actor;
      if (!input.choice) {
        const cleared = await deps.prisma.spaceMember.updateMany({
          where: { spaceId, userId },
          data: {
            imageModelProvider: null,
            imageModelId: null,
            imageModelCredentialId: null,
          },
        });
        if (cleared.count === 0) throw new ORPCError("FORBIDDEN");
        return { ok: true as const };
      }
      const { choice } = input;
      const credential = await deps.prisma.userModelCredential.findFirst({
        where: { id: choice.modelCredentialId, userId },
        include: {
          preferences: {
            where: { userId, spaceId },
          },
        },
      });
      if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
      assertConnectionRevision(credential, choice.expectedRevision);
      const loaded = await loadConnectionSecret(
        deps.prisma,
        deps.secrets,
        userId,
        credential.secretId,
      );
      const dto = modelCredentialDto(
        {
          ...credential,
          isDefault: credential.preferences[0]?.isDefault ?? false,
          defaultModel: credential.preferences[0]?.modelId ?? null,
          thinkingLevel: credential.preferences[0]?.thinkingLevel ?? null,
        },
        loaded.plaintext,
      );
      const valid = validateExplicitImageChoice(
        {
          provider: choice.provider,
          modelId: choice.modelId,
          modelCredentialId: choice.modelCredentialId,
        },
        listImageModelOptionsForCredentials([dto]),
      );
      if (!valid) {
        throw new ORPCError("BAD_REQUEST", {
          message: "That model connection does not support image generation.",
        });
      }
      await withSerializableRetry(() =>
        deps.prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw(Prisma.sql`
              SELECT id FROM user_model_credentials
              WHERE "userId" = ${userId} AND id = ${choice.modelCredentialId}
              FOR UPDATE
            `);
            const current = await tx.userModelCredential.findFirst({
              where: { id: choice.modelCredentialId, userId },
              select: { connectionRevision: true, secretId: true },
            });
            if (!current) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
            assertConnectionRevision(current, choice.expectedRevision);
            if (typeof tx.secret?.findFirst === "function") {
              const currentSecret = await tx.secret.findFirst({
                where: { id: current.secretId, userId },
                select: { ciphertext: true },
              });
              if (!currentSecret || currentSecret.ciphertext !== loaded.ciphertext) {
                throw modelConnectionChanged();
              }
            }
            const updated = await tx.spaceMember.updateMany({
              where: { spaceId, userId },
              data: {
                imageModelProvider: valid.provider,
                imageModelId: valid.modelId,
                imageModelCredentialId: valid.credentialId,
              },
            });
            if (updated.count === 0) throw new ORPCError("FORBIDDEN");
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
      return { ok: true as const };
    }),
    connect: authed.models.connect.handler(async ({ context, input }) => {
      if (input.provider === CHATGPT_PLAN_PROVIDER_ID) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Connect ChatGPT through Continue with ChatGPT.",
        });
      }
      const compatible = input.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
      const requested = usableModelId(input.modelId);
      const catalogCandidate =
        requested && dynamicProviderCatalogModel(input.provider, requested) ? requested : undefined;
      const existing = input.credentialId
        ? await deps.prisma.userModelCredential.findFirst({
            where: {
              id: input.credentialId,
              userId: context.actor.userId,
              provider: input.provider,
            },
          })
        : compatible
          ? null
          : await findNewestUserModelCredential(deps.prisma, context.actor.userId, input.provider);
      if (input.credentialId && !existing) throw new ORPCError("NOT_FOUND");
      if (catalogCandidate && !input.credentialId && existing && input.provider !== "openrouter")
        throw modelConnectionChanged();
      if (existing && input.credentialId)
        assertConnectionRevision(existing, input.expectedRevision);
      let previousPlaintext: string | undefined;
      let expectedCiphertext: string | null | undefined;
      let omitVisionModelIds = false;
      if (existing) {
        let loaded: Awaited<ReturnType<typeof loadStoredModelSecret>>;
        try {
          loaded = await loadStoredModelSecret(
            deps.prisma,
            deps.secrets,
            context.actor.userId,
            existing.secretId,
          );
        } catch (error) {
          if (error instanceof SecretStoreUnavailableError)
            throw new ORPCError("SERVICE_UNAVAILABLE", {
              message: "Model connection is unavailable.",
            });
          throw error;
        }
        expectedCiphertext = loaded.status === "missing" ? null : loaded.ciphertext;
        if (loaded.status === "loaded") previousPlaintext = loaded.plaintext;
        else if (input.apiKey === undefined)
          throw new ORPCError("BAD_REQUEST", {
            message: "Model connection is unavailable. Enter a replacement key.",
          });
        else omitVisionModelIds = compatible;
      }
      let plaintext: string;
      try {
        plaintext = buildModelConnectPlaintext(input, previousPlaintext, { omitVisionModelIds });
      } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
          message: modelConnectionErrorMessage(error, input),
        });
      }
      try {
        const legacyModelId =
          input.provider === "openrouter" &&
          catalogCandidate &&
          existing &&
          previousPlaintext &&
          plaintextApiKey(previousPlaintext) !== undefined &&
          isLegacyConfiguredOpenRouterModel(
            existing,
            parseModelSecret(previousPlaintext),
            catalogCandidate,
          ) &&
          (await deps.prisma.spaceModelPreference.findFirst({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              credentialId: existing.id,
              modelId: catalogCandidate,
            },
            select: { modelId: true },
          }))
            ? catalogCandidate
            : undefined;
        const discoveredModelId = legacyModelId ? undefined : catalogCandidate;
        const firstCatalogConnection = discoveredModelId !== undefined && !input.credentialId;
        if (firstCatalogConnection && existing) throw modelConnectionChanged();
        const draftKey = input.apiKey?.trim();
        if (discoveredModelId && !draftKey)
          throw new ORPCError("BAD_REQUEST", {
            message: "Enter a replacement key to update this connection.",
          });
        const catalogConnection =
          discoveredModelId && input.credentialId && existing && expectedCiphertext
            ? { ...existing, ciphertext: expectedCiphertext }
            : undefined;
        const ensureNew = () => ensureNewModelProbeTarget(deps, context, input.provider);
        const confirmNewModel = discoveredModelId
          ? firstCatalogConnection && draftKey
            ? await confirmDraftCatalogChoice(
                deps,
                apiKeyCatalog,
                {
                  provider: input.provider,
                  modelId: discoveredModelId,
                  apiKey: draftKey,
                },
                ensureNew,
                context.signal,
              )
            : await confirmProviderCatalogChoice(
                deps,
                apiKeyCatalog,
                catalogConnection,
                context,
                discoveredModelId,
                plaintext,
                previousPlaintext,
                inferenceProbesEnabled && input.verifyInference === true,
              )
          : false;
        if (typeof confirmNewModel === "string") throw modelInferenceRejection(confirmNewModel);
        const probeModelId =
          input.verifyInference && input.apiKey?.trim()
            ? (requested ?? defaultCatalogModelId(input.provider, plaintext))
            : undefined;
        let inferenceStatus: Awaited<ReturnType<typeof probeModelInference>> | undefined;
        if (
          probeModelId &&
          ((input.provider !== CHATGPT_OAUTH_PROVIDER &&
            canProbeInference(input.provider, probeModelId)) ||
            (inferenceProbesEnabled && probeModelId === discoveredModelId))
        ) {
          const saved = parseModelSecret(plaintext);
          if (saved.kind === "api_key") {
            const previousKey = catalogConnection && plaintextApiKey(previousPlaintext);
            const ensureCurrent = async () => {
              if (firstCatalogConnection) return ensureNew();
              await ensureModelProbeAuthorized(context);
              if (
                catalogConnection &&
                previousKey &&
                !(await modelCatalogKeyCurrent(deps, catalogConnection, previousKey))
              )
                throw new ORPCError("CONFLICT", {
                  message: "Model connection changed. Reload and try again.",
                });
              context.signal?.throwIfAborted();
            };
            await ensureCurrent();
            inferenceStatus = await probeInference(
              {
                provider: input.provider,
                modelId: probeModelId,
                apiKey: saved.key,
                ...(discoveredModelId ? { providerCatalogModel: true } : {}),
              },
              { signal: context.signal },
            );
            await ensureCurrent();
            if (isModelInferenceRefusal(inferenceStatus))
              throw modelInferenceRejection(inferenceStatus);
          }
        }
        const saved = await persistModelCredential(
          deps,
          context.actor,
          {
            provider: input.provider,
            plaintext,
            label: input.label,
            modelId: input.modelId,
            credentialId: existing?.id ?? input.credentialId,
            expectedRevision: existing?.connectionRevision ?? input.expectedRevision,
            ...(existing ? { expectedCiphertext } : {}),
            expectNewConnection: !existing,
            thinkingLevel: compatible ? undefined : input.thinkingLevel,
            supportsImages: input.supportsImages,
            legacyModelId,
            catalogModelId: confirmNewModel ? discoveredModelId : undefined,
            clearCatalogSelection:
              input.apiKey !== undefined &&
              plaintextApiKey(previousPlaintext) !== plaintextApiKey(plaintext),
            signal: context.signal,
          },
          codexCatalog,
        );
        return inferenceStatus === undefined ? saved : { ...saved, inferenceStatus };
      } catch (error) {
        if (context.signal?.aborted || (error instanceof Error && error.name === "AbortError"))
          throw error;
        if (error instanceof ORPCError) throw error;
        if (error instanceof SecretStoreUnavailableError)
          throw new ORPCError("SERVICE_UNAVAILABLE", {
            message: "Model connection is unavailable.",
          });
        // Unknown persistence failures can carry the encrypted input or driver details.
        throw new ORPCError("INTERNAL_SERVER_ERROR");
      }
    }),
    probeOpenAiCompatible: authed.models.probeOpenAiCompatible.handler(
      async ({ context, input }) => {
        let apiKey = input.apiKey;
        let headers = input.headers;
        let apiProtocol = input.apiProtocol;
        if (input.credentialId) {
          const credential = await deps.prisma.userModelCredential.findFirst({
            where: {
              id: input.credentialId,
              userId: context.actor.userId,
              provider: OPENAI_COMPATIBLE_PROVIDER_ID,
            },
          });
          if (!credential) throw new ORPCError("NOT_FOUND");
          if (apiKey === undefined || headers === undefined || apiProtocol === undefined) {
            let requested: string;
            let expected: string | undefined;
            try {
              requested = normalizeOpenAiCompatibleBaseUrl(input.baseUrl);
              expected =
                input.expectedBaseUrl === undefined
                  ? undefined
                  : normalizeOpenAiCompatibleBaseUrl(input.expectedBaseUrl);
            } catch {
              throw new ORPCError("BAD_REQUEST", {
                message: "Reload the saved connection before discovering models.",
              });
            }
            const freshEndpoint =
              apiKey !== undefined && expected !== undefined && requested !== expected;
            if (!freshEndpoint) {
              if (expected === undefined)
                throw new ORPCError("BAD_REQUEST", {
                  message: "Reload the saved connection before discovering models.",
                });
              let loaded: Awaited<ReturnType<typeof loadConnectionSecret>>;
              try {
                loaded = await loadConnectionSecret(
                  deps.prisma,
                  deps.secrets,
                  context.actor.userId,
                  credential.secretId,
                );
              } catch (error) {
                if (error instanceof ORPCError && error.code === "SERVICE_UNAVAILABLE")
                  throw new ORPCError("SERVICE_UNAVAILABLE", {
                    message: "Model connection is unavailable.",
                  });
                throw error;
              }
              let secret: ReturnType<typeof parseModelSecret>;
              try {
                secret = parseModelSecret(loaded.plaintext);
              } catch {
                throw new ORPCError("BAD_REQUEST", {
                  message: "Model connection is unavailable.",
                });
              }
              if (secret.kind !== "openai_compatible")
                throw new ORPCError("BAD_REQUEST", {
                  message: "Model connection is unavailable.",
                });
              let stored: string;
              try {
                stored = normalizeOpenAiCompatibleBaseUrl(secret.baseUrl);
              } catch {
                throw new ORPCError("BAD_REQUEST", {
                  message: "Model connection is unavailable.",
                });
              }
              if (requested !== stored || expected !== stored)
                throw new ORPCError("BAD_REQUEST", {
                  message: "Connection address changed. Enter a key for the new address.",
                });
              if (apiKey === undefined) apiKey = secret.apiKey;
              if (headers === undefined) headers = secret.headers;
              if (apiProtocol === undefined) apiProtocol = secret.apiProtocol;
            }
          }
        }
        try {
          const models = await probeOpenAiCompatibleModels(
            { ...input, apiKey, headers, apiProtocol },
            undefined,
            context.signal,
          );
          return { models };
        } catch (error) {
          if (context.signal?.aborted || (error instanceof Error && error.name === "AbortError"))
            throw error;
          throw new ORPCError("BAD_REQUEST", {
            message: modelConnectionErrorMessage(error, { apiKey, headers }),
          });
        }
      },
    ),
    probeCatalog: authed.models.probeCatalog.handler(async ({ context, input }) => {
      const { signal } = context;
      const probe = deps.catalogProbe ?? probeCatalogProviderModels;

      async function listModels(apiKey: string) {
        try {
          signal?.throwIfAborted();
          const models = await probe({ provider: input.provider, apiKey }, undefined, signal);
          signal?.throwIfAborted();
          // The catalog response is external data and can reflect the active key.
          return models.filter((id) => !id.includes(apiKey.trim()));
        } catch (error) {
          if (signal?.aborted) throw error;
          throw new ORPCError("BAD_REQUEST", {
            message: modelConnectionErrorMessage(error, { apiKey }),
          });
        }
      }

      if ("apiKey" in input) {
        await ensureModelProbeAuthorized(context);
        const models = await listModels(input.apiKey);
        await ensureModelProbeAuthorized(context);
        const draftModelIds =
          deps.providerCatalogSelections &&
          apiKeyCatalog
            ?.draftModels(input.provider, input.apiKey, models)
            ?.filter((id) => dynamicProviderCatalogModel(input.provider, id));
        return {
          models: withCatalogModelAliases(input.provider, models),
          ...(draftModelIds?.length ? { draftModelIds } : {}),
        };
      }

      const { key, snapshot, ensureCurrent } = await loadSavedModelProbeKey(deps, context, input);
      await ensureCurrent();
      let models: string[];
      let observationOrder: number | undefined;
      try {
        models = await listModels(key);
        observationOrder = apiKeyCatalog?.nextManualObservationOrder();
      } finally {
        await ensureCurrent();
      }
      const updated =
        observationOrder !== undefined &&
        apiKeyCatalog?.record(snapshot, key, models, observationOrder);
      return {
        models: withCatalogModelAliases(input.provider, models),
        ...(updated ? { catalogUpdated: true as const } : {}),
      };
    }),
    probeInference: authed.models.probeInference.handler(async ({ context, input }) => {
      if (input.provider === CHATGPT_OAUTH_PROVIDER) {
        const canProbeBuiltIn = canProbeInference(input.provider, input.modelId);
        const canProbeDirectoryModel =
          inferenceProbesEnabled &&
          deps.env.modelLiveCatalogEnabled !== false &&
          !isCatalogModelChoice(input.provider, input.modelId) &&
          Boolean(codexDirectoryModel(input.modelId));
        if (
          !("credentialId" in input) ||
          "apiKey" in input ||
          (!canProbeBuiltIn && !canProbeDirectoryModel)
        )
          return { status: "unavailable" as const };
        const target = await loadSavedModelProbeConnection(deps, context, input);
        const secret = parseModelSecret(target.plaintext);
        if (secret.kind !== "oauth") return { status: "unavailable" as const };
        const { access, expires } = secret.credential;
        const accountId = oauthCredentialAccountId(secret.credential);
        if (!accountId) return { status: "unavailable" as const };
        await target.ensureCurrent();
        let listed = true;
        let directoryFailure: ModelDirectoryFailure | undefined;
        if (canProbeDirectoryModel && expires > Date.now()) {
          listed = await codexLiveListsModel(
            codexCatalog,
            context.actor.userId,
            secret,
            input.modelId,
            {
              connection: {
                secretId: target.snapshot.secretId,
                connectionRevision: target.snapshot.connectionRevision,
              },
              freshOnly: true,
              onFailure: (failure) => {
                directoryFailure = failure;
              },
            },
          );
          await target.ensureCurrent();
        }
        if (expires <= Date.now()) {
          // The ordinary credential refresh also handles expiry during a directory check.
          refreshExpiredCredential(context.actor, target.snapshot.secretId, input.provider);
          return { status: "unavailable" as const };
        }
        if (!listed) return { status: directoryFailure ?? ("unavailable" as const) };
        try {
          return {
            status: await probeInference(
              {
                provider: input.provider,
                modelId: input.modelId,
                codex: {
                  accountId,
                  accessToken: access,
                  ...(canProbeDirectoryModel ? { directoryModel: true } : {}),
                },
              },
              { signal: context.signal },
            ),
          };
        } finally {
          await target.ensureCurrent();
        }
      }

      const discovered =
        inferenceProbesEnabled && dynamicProviderCatalogModel(input.provider, input.modelId);
      if (!discovered && !canProbeInference(input.provider, input.modelId))
        return { status: "unavailable" as const };

      const target =
        "credentialId" in input
          ? await loadSavedModelProbeKey(deps, context, input)
          : {
              key: input.apiKey,
              ensureCurrent: () =>
                discovered && apiKeyCatalog && deps.providerCatalogSelections
                  ? ensureNewModelProbeTarget(deps, context, input.provider)
                  : ensureModelProbeAuthorized(context),
            };
      const apiKey = "apiKey" in input ? input.apiKey : target.key;
      try {
        if (discovered && "snapshot" in target) {
          await target.ensureCurrent();
          const confirmation = await confirmProviderCatalogChoice(
            deps,
            apiKeyCatalog,
            target.snapshot,
            context,
            input.modelId,
            serializeModelSecret({ kind: "api_key", key: apiKey }),
            target.plaintext,
            true,
          );
          if (typeof confirmation === "string") return { status: confirmation };
        } else if (discovered && !("credentialId" in input)) {
          const confirmation = await confirmDraftCatalogChoice(
            deps,
            apiKeyCatalog,
            input,
            target.ensureCurrent,
            context.signal,
          );
          if (typeof confirmation === "string") return { status: confirmation };
        } else {
          await target.ensureCurrent();
        }
        return {
          status: await probeInference(
            {
              provider: input.provider,
              modelId: input.modelId,
              apiKey,
              ...(discovered ? { providerCatalogModel: true } : {}),
            },
            { signal: context.signal },
          ),
        };
      } finally {
        await target.ensureCurrent();
      }
    }),
    beginOAuth: authed.models.beginOAuth.handler(async ({ context, input }) => {
      const isChatGPTPlan = input.provider === CHATGPT_PLAN_PROVIDER_ID;
      if (isChatGPTPlan && (!isLocalChatGPTPlanOrigin(deps.env.webOrigin) || deps.billing)) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Connect a ChatGPT plan from a local desktop or local web installation.",
        });
      }
      const result = await deps.oauthLogins.begin(
        {
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          provider: input.provider,
          modelId: input.modelId,
          thinkingLevel: input.thinkingLevel,
          label: input.label,
          signal: context.signal,
          ...(isChatGPTPlan
            ? {
                login: (interaction, assertActive) =>
                  createChatGPTPlanLogin(deps, context.actor, input, assertActive)(interaction),
              }
            : {}),
        },
        saveSubscription(context.actor),
      );
      return isChatGPTPlan && result.mode === "auth-url"
        ? { ...result, callbackTransport: input.callbackTransport ?? "loopback" }
        : result;
    }),
    chatgptProfiles: authed.models.chatgptProfiles.handler(async ({ context }) =>
      listChatGPTPlanProfiles(deps, context.actor),
    ),
    submitOAuthCode: authed.models.submitOAuthCode.handler(async ({ context, input }) => {
      return deps.oauthLogins.submit(
        input.loginId,
        context.actor,
        input.code,
        saveSubscription(context.actor),
      );
    }),
    completeOAuth: authed.models.completeOAuth.handler(async ({ context, input }) => {
      return deps.oauthLogins.complete(input.loginId, {
        userId: context.actor.userId,
        spaceId: context.actor.spaceId,
      });
    }),
    finishOAuth: authed.models.finishOAuth.handler(async ({ context, input }) => {
      throwIfAborted(context.signal);
      const result = await deps.oauthLogins.finish(input.loginId, context.actor);
      if (result.status === "pending") {
        throw new ORPCError("CONFLICT", { message: "Sign-in has not finished yet." });
      }
      if (result.status === "error") {
        throw new ORPCError("NOT_FOUND", { message: result.error });
      }
      return result.value;
    }),
    cancelOAuth: authed.models.cancelOAuth.handler(async ({ context, input }) => {
      await deps.oauthLogins.cancel(input.loginId, context.actor, context.signal);
      return { ok: true as const };
    }),
    setDefault: authed.models.setDefault.handler(async ({ context, input }) => {
      await writeDefault(context, input, false, async (tx, checked, catalogThinkingLevels) => {
        if (input.expectedSpaceOverrideRevision !== undefined) {
          const current = await findEffectiveModelDefault(tx, context.actor);
          if (
            current.source !== "space" ||
            current.revisions.space !== input.expectedSpaceOverrideRevision
          )
            throw new ORPCError("CONFLICT", {
              message: "Model selection changed. Reload and try again.",
            });
        }
        let thinkingLevel =
          input.thinkingLevel === undefined
            ? checked.credential.defaultModel === input.modelId
              ? checked.credential.thinkingLevel
              : null
            : input.thinkingLevel;
        if (thinkingLevel) {
          const allowed =
            input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
              ? compatibleThinkingLevels(checked.credential, checked.plaintext, input.modelId)
                  .allowed
              : (catalogThinkingLevels ??
                listPiCatalog().find(
                  (entry) => entry.provider === input.provider && entry.id === input.modelId,
                )?.thinkingLevels);
          const dormant =
            input.thinkingLevel === undefined &&
            checked.credential.defaultModel === input.modelId &&
            input.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
            allowed?.every((level) => level === "off") === true;
          if (!dormant) thinkingLevel = clampCatalogThinkingLevel(thinkingLevel, allowed);
        }
        if (input.updateThinkingLevelOnly) {
          const current = await findEffectiveModelDefault(tx, context.actor);
          if (
            input.thinkingLevel === undefined ||
            current.credential?.id !== checked.credential.id ||
            current.credential.defaultModel !== input.modelId
          )
            throw new ORPCError("CONFLICT", {
              message: "Model selection changed. Reload and try again.",
            });
          await tx.spaceModelPreference.update({
            where: {
              spaceId_userId_credentialId: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                credentialId: checked.credential.id,
              },
            },
            data: { thinkingLevel },
          });
          await recordSpaceThinkingEdit(
            tx,
            context.actor,
            { provider: input.provider, modelId: input.modelId },
            ThinkingLevelSchema.nullable().parse(thinkingLevel),
          );
          return;
        }
        await selectSpaceModelPreference(
          tx,
          context.actor,
          checked.credential.id,
          input.modelId,
          thinkingLevel,
        );
        await recordSpaceModelChoice(tx, context.actor, {
          provider: input.provider,
          modelId: input.modelId.trim(),
        });
        if (input.expectedSpaceOverrideRevision !== undefined)
          await recordSpaceThinkingEdit(
            tx,
            context.actor,
            { provider: input.provider, modelId: input.modelId.trim() },
            ThinkingLevelSchema.nullable().parse(thinkingLevel),
            true,
          );
      });
      return { ok: true as const };
    }),
    setAccountDefault: authed.models.setAccountDefault.handler(({ context, input }) =>
      writeDefault(
        context,
        input,
        true,
        (tx, { credential }) =>
          setAccountDefaultModel(
            tx,
            context.actor,
            input,
            credential.defaultModel === input.modelId ? credential.thinkingLevel : null,
          ),
        (result) => result.status === "updated",
      ),
    ),
    disconnect: authed.models.disconnect.handler(async ({ context, input }) => {
      if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID && !input.credentialId)
        throw new ORPCError("BAD_REQUEST", { message: "Choose a model connection." });
      const slot = { userId: context.actor.userId, provider: input.provider };
      const openCodeRevokeCandidates = new Map<
        string,
        {
          secretId: string;
          credential: Extract<ReturnType<typeof parseModelSecret>, { kind: "oauth" }>["credential"];
        }
      >();
      if (isOpenCodeOAuthProvider(input.provider)) {
        const candidates = await deps.prisma.userModelCredential.findMany({
          where: {
            userId: context.actor.userId,
            provider: input.provider,
            ...(input.credentialId ? { id: input.credentialId } : {}),
          },
          select: { id: true, secretId: true },
        });
        if (candidates.length > 0) {
          const secrets = await deps.prisma.secret.findMany({
            where: {
              userId: context.actor.userId,
              spaceId: null,
              id: { in: candidates.map((row) => row.secretId) },
            },
            select: { id: true, ciphertext: true },
          });
          const ciphertextById = new Map(secrets.map((row) => [row.id, row.ciphertext]));
          for (const candidate of candidates) {
            const ciphertext = ciphertextById.get(candidate.secretId);
            if (!ciphertext) continue;
            try {
              const parsed = parseModelSecret(
                await deps.secrets.load(ciphertext, candidate.secretId),
              );
              if (parsed.kind === "oauth") {
                openCodeRevokeCandidates.set(candidate.id, {
                  secretId: candidate.secretId,
                  credential: parsed.credential,
                });
              }
            } catch {
              // Best-effort revocation must never block local disconnect.
            }
          }
        }
      }
      let prepared:
        | Awaited<ReturnType<typeof deps.prisma.userModelCredential.findMany>>
        | undefined;
      let removedIds: string[] = [];
      let removedSecrets: Array<{ id: string; secretId: string }> = [];
      const validateRemoval = async (tx: Prisma.TransactionClient) => {
        const subscription = Object.hasOwn(SUBSCRIPTION_SIGN_IN_PROVIDERS, input.provider);
        if (subscription) await lockModelOAuthProvider(tx, slot);
        // The quota admission also locks the exact credential before spending the wait.
        await tx.$queryRaw(Prisma.sql`
            SELECT id FROM user_model_credentials
            WHERE "userId" = ${context.actor.userId} AND provider = ${input.provider}
              ${input.credentialId ? Prisma.sql`AND id = ${input.credentialId}` : Prisma.empty}
            ORDER BY id FOR UPDATE
          `);
        const existing = await tx.userModelCredential.findMany({
          where: {
            userId: context.actor.userId,
            provider: input.provider,
            ...(input.credentialId ? { id: input.credentialId } : {}),
          },
        });
        if (input.credentialId && existing.length === 0) throw new ORPCError("NOT_FOUND");
        if (input.credentialId) assertConnectionRevision(existing[0]!, input.expectedRevision);
        for (const credential of existing) {
          const readReferences = () =>
            listModelConnectionReferences(tx, context.actor.userId, credential.id, {
              includeQuotaWaits: false,
            });
          const references = subscription
            ? await runAsSystemInTransaction(
                tx,
                "check all Spaces for references to the account's model connection",
                readReferences,
              )
            : await readReferences();
          await refuseAccountModelReferences(
            tx,
            context.actor.userId,
            references.filter(
              (reference) =>
                reference.kind !== "space-default" && reference.kind !== "image-default",
            ),
          );
        }
        if (subscription)
          await runAsSystemInTransaction(
            tx,
            "retire the account's disconnected model sign-ins",
            () =>
              deps.oauthLogins.sessions.cancelBeforeSave(tx, {
                ...slot,
                ...(input.credentialId
                  ? { OR: [{ credentialId: input.credentialId }, { credentialId: null }] }
                  : {}),
              }),
          );

        prepared = existing;
      };
      const removeCredentials = async (tx: Prisma.TransactionClient) => {
        if (!prepared) await validateRemoval(tx);
        const existing = prepared!;
        const ids = existing.map((row) => row.id);
        await tx.spaceModelPreference.deleteMany({
          where: { userId: context.actor.userId, credentialId: { in: ids } },
        });
        await tx.spaceMember?.updateMany?.({
          where: { userId: context.actor.userId, imageModelCredentialId: { in: ids } },
          data: {
            imageModelProvider: null,
            imageModelId: null,
            imageModelCredentialId: null,
          },
        });
        const removed = await tx.userModelCredential.deleteMany({
          where: { userId: context.actor.userId, id: { in: ids } },
        });
        // Only attribute a bulk deletion to known IDs when its receipt covers the full set.
        removedIds = removed.count === ids.length ? ids : [];
        removedSecrets =
          removed.count === ids.length
            ? existing.map((row) => ({ id: row.id, secretId: row.secretId }))
            : [];
        for (const row of existing)
          await deleteUnreferencedCredentialSecret(tx, {
            credentialKind: "model",
            credentialId: row.id,
            secretId: row.secretId,
          });
      };
      const remoteRevocation = await waitForModelOAuthSave(
        () =>
          input.provider === CHATGPT_PLAN_PROVIDER_ID
            ? disconnectChatGPTPlan(deps, context.actor, removeCredentials, {
                credentialId: input.credentialId,
                validateRemoval,
              })
            : Promise.resolve(undefined),
        context.signal,
      );
      if (!remoteRevocation) {
        await waitForModelOAuthSave(
          () =>
            withSerializableRetry(() =>
              deps.prisma.$transaction(
                async (tx) => {
                  prepared = undefined;
                  await validateRemoval(tx);
                  await removeCredentials(tx);
                },
                {
                  isolationLevel: Object.hasOwn(SUBSCRIPTION_SIGN_IN_PROVIDERS, input.provider)
                    ? Prisma.TransactionIsolationLevel.ReadCommitted
                    : Prisma.TransactionIsolationLevel.Serializable,
                },
              ),
            ),
          context.signal,
        );
      }
      if (openCodeRevokeCandidates.size > 0 && removedSecrets.length > 0) {
        const toRevoke = removedSecrets.flatMap((removed) => {
          const candidate = openCodeRevokeCandidates.get(removed.id);
          return candidate && candidate.secretId === removed.secretId ? [candidate.credential] : [];
        });
        if (toRevoke.length > 0) {
          await Promise.allSettled(
            toRevoke.map((credential) =>
              revokeOpenCodeOAuthToken(credential, {
                fetch: deps.opencodeOAuthFetch,
                signal: context.signal,
              }),
            ),
          );
        }
      }
      await recordCredentialAudit(
        deps.prisma,
        context.actor,
        { type: "model_credential", ids: removedIds },
        "credential.deleted",
        new Date(),
      );
      return {
        ok: true as const,
        ...(remoteRevocation ? { remoteRevocationConfirmed: remoteRevocation.confirmed } : {}),
      };
    }),
  };
}
