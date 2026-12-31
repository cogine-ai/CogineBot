import { ORPCError } from "@orpc/server";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  MemoryStore,
  RealtimeFanout,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError, WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import type {
  CloudAgentConnection,
  CodexLiveCatalog,
  ComposioProvider,
  ConnectorRegistry,
  FaviconResolver,
  IntegrationProviderSettings,
  LarkMessagingSettings,
  McpConnector,
  McpOAuthBroker,
  MemoryProviderResolver,
  MessagingInstallations,
  NativeConnectorProvider,
  PluginRead,
  ProviderCatalogSelections,
  probeCatalogProviderModels,
  probeModelInference,
  RemoteConnectorDependencies,
  T3SessionController,
  T3ThreadReader,
  TicketChangeNotifier,
} from "@rakazo/adapters";
import {
  approvalConnectionThinkingLevels,
  assertSafeRemoteUrl,
  CHATGPT_OAUTH_PROVIDER,
  CHATGPT_PLAN_PROVIDER_ID,
  ComputerCheckpointChangedError,
  ComputerRecoveryRequiredError,
  canUsePlatformModel,
  codexDirectoryModel,
  codexLiveListsModel,
  codexLiveModel,
  compatibleThinkingLevels,
  defaultCatalogModelId,
  hostCredentialSource,
  isCatalogModelChoice,
  isLegacyConfiguredOpenRouterModel,
  isNamedBotLogin,
  isSandboxUnsafeStop,
  LOCAL_PROVIDER_ID,
  listNativeRoutineTriggersBatch,
  listPiCatalog,
  liveThinkingLevels,
  lockModelOAuthProvider,
  modelCredentialDto,
  normalizeSecretDestination,
  parseModelSecret,
  persistPreparedSecret,
  prepareStoredModelAuth,
  readChatGPTPlanModels,
  retainedProviderCatalogRequirements,
  SUBSCRIPTION_SIGN_IN_PROVIDERS,
  validateModelAuthAvailability,
} from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type {
  Actor,
  BotSecretMetadata,
  Me,
  NativeRoutineTrigger,
  Routine,
} from "@rakazo/contracts";
import {
  BotSecretAuth,
  MAX_ENABLED_MODEL_IDS,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
  WebhookFilterSchema,
} from "@rakazo/contracts";
import type { PlatformModelAllowlist } from "@rakazo/core";
import { clampCatalogThinkingLevel } from "@rakazo/core";
import type { BoardEvents, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  deleteUnreferencedCredentialSecret,
  findBoundModelCredential,
  findEffectiveModelDefault,
  findModelCredential,
  lockSpaceModelSelection,
  newestModelCredentialOrder,
  Prisma,
  recordCredentialAudit,
  runAsSystem,
  selectSpaceModelPreference,
  sharingPending,
} from "@rakazo/db";
import type { BillingService } from "../billing.js";
import { lockChatGPTPlanConnection } from "../chatgpt-plan.js";
import type { createDeploymentTransferService } from "../deployment-transfer.js";
import type { PreparedModelBindingSecret, validateModelBinding } from "../model-bindings.js";
import {
  assertConnectionRevision,
  listModelConnectionReferences,
  refuseAccountModelReferences,
} from "../model-bindings.js";
import type { ModelOAuth, SaveSubscription } from "../model-oauth.js";
import { withSerializableRetry } from "../serializable-retry.js";

/** Silence longer than this on a thread stream is indistinguishable from a dead socket. */
export const HEARTBEAT_MS = 20_000;

/** A thread stream re-checks its session at least this often while it delivers. */
export const SESSION_RECHECK_MS = 10_000;

export function computerContext(actor: Actor, botId: string, operationId: string): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

export function computerSuspensionClaim(computer: {
  id: string;
  state: string;
  kind: string;
  providerRef: string | null;
  screenGeneration: number;
  restorePending: boolean;
  stopRequestedAt: Date | null;
  updatedAt: Date;
}) {
  const now = new Date();
  const previous = {
    id: computer.id,
    state: computer.state,
    kind: computer.kind,
    providerRef: computer.providerRef,
    screenGeneration: computer.screenGeneration,
    restorePending: computer.restorePending,
    stopRequestedAt: computer.stopRequestedAt,
    updatedAt: computer.updatedAt,
    maintenanceId: null,
  };
  const claimStamp = new Date(Math.max(now.getTime(), computer.updatedAt.getTime() + 1));
  return {
    now,
    previous,
    suspension: {
      ...previous,
      state: "suspending",
      screenGeneration: previous.screenGeneration + 1,
      updatedAt: claimStamp,
    },
  };
}

export function mapComputerCheckpointError(error: unknown): unknown {
  if (error instanceof ComputerRecoveryRequiredError)
    return new ORPCError("CONFLICT", { message: error.message });
  if (isSandboxUnsafeStop(error))
    return new ORPCError("CONFLICT", { message: "The computer's stop could not be confirmed." });
  if (error instanceof WorkspaceTooLargeError)
    return new ORPCError("BAD_REQUEST", { message: error.message });
  if (error instanceof ComputerCheckpointChangedError)
    return new ORPCError("CONFLICT", { message: error.message });
  return error;
}

export function connectionContext(
  actor: Pick<Actor, "spaceId" | "userId">,
  operationId: string,
  signal?: AbortSignal,
): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: signal ?? new AbortController().signal,
  };
}

/** Loopback / LAN / Docker-network endpoints: the deployment owner, or everyone under the flag. */
export function mayUsePrivateEndpoint(actor: Actor, deps: Pick<RouterDeps, "env">): boolean {
  return actor.isDeploymentOwner || deps.env.mcpAllowPrivateEndpoint === true;
}

export async function assertMcpRemoteEndpoint(
  endpoint: string | null | undefined,
  actor: Actor,
  deps: Pick<RouterDeps, "remoteConnectors" | "env">,
): Promise<void> {
  if (!endpoint) return;
  try {
    await assertSafeRemoteUrl(endpoint, deps.remoteConnectors?.resolveHostname, {
      allowPrivateEndpoint: mayUsePrivateEndpoint(actor, deps),
    });
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", {
      message: error instanceof Error ? error.message : "MCP endpoint is invalid",
    });
  }
}

export interface RouterDeps {
  email?: TransactionalEmailProvider;
  routineClock?: () => Date;
  deploymentTransfer?: ReturnType<typeof createDeploymentTransferService>;
  /** Supplied only when this deployment can serve links and guard every Page writer. */
  pageSharingEnabled?: boolean;
  /** Offline public GitHub acquisition boundary for repositories and fixed registries. */
  pluginRead?: PluginRead;
  openApiPreviewKey?: string;
  botPackageBindingKey?: string;
  openApiNow?: () => number;
  cloudAgent?: CloudAgentConnection | null;
  prisma: PrismaClient;
  events: ThreadEvents;
  boardEvents: BoardEvents;
  realtime?: RealtimeFanout;
  ticketChanges: TicketChangeNotifier;
  auth: Auth;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  memoryProviders: MemoryProviderResolver;
  home: AgentHomeStore;
  secrets: SecretStore;
  oauthLogins: ModelOAuth;
  localT3Probe?: (endpoint: string) => Promise<boolean>;
  /** Offline test seam for the optional ChatGPT plan protocol. */
  chatgptPlanFetch?: typeof fetch;
  /** Offline test seam for OpenCode OAuth revocation on disconnect. */
  opencodeOAuthFetch?: typeof fetch;
  /** Live Codex catalog seam; defaults to the shared per-process cache. */
  codexCatalog?: CodexLiveCatalog;
  /** The pinned models-list transport can be replaced in offline tests. */
  catalogProbe?: typeof probeCatalogProviderModels;
  modelInferenceProbe?: typeof probeModelInference;
  providerCatalogSelections?: ProviderCatalogSelections;
  /** Capability of the composed runtime, including an explicit override. */
  scriptedRuntime?: boolean;
  /** Site icons for links; defaults to the per-process cache that fetches them. */
  favicons?: FaviconResolver;
  /**
   * Detached refresh for a stored credential whose bearer expired — the live
   * catalog path calls it instead of refreshing inline. Defaults to the
   * runtime's locked `kickModelCredentialRefresh`; injectable for tests so a
   * catalog read never reaches the real OAuth refresh endpoint.
   */
  refreshExpiredModelCredential?: (
    scope: { userId: string; spaceId: string },
    secretId: string,
    provider: string,
  ) => void;
  integrationSettings?: IntegrationProviderSettings;
  nativeConnectors?: NativeConnectorProvider;
  composio?: ComposioProvider;
  mcpOAuth?: McpOAuthBroker;
  mcpConnector?: Pick<McpConnector, "check" | "listServerTools">;
  readT3Thread?: T3ThreadReader;
  t3SessionController?: T3SessionController;
  connectors: ConnectorRegistry;
  remoteConnectors?: RemoteConnectorDependencies;
  artifacts: ArtifactStore;
  dataDir: string;
  /** Present when the external messaging surface is enabled. */
  messagingInstallations?: MessagingInstallations;
  larkMessagingSettings?: LarkMessagingSettings;
  messaging?: { enabled: boolean; providers: string[]; openSignup: boolean };
  /** Present only when the deployment bills; self-hosted installs leave it unset. */
  billing?: BillingService;
  env: {
    ticketBoardEnabled?: boolean;
    agentRuntime: string;
    containerized?: boolean;
    modelLiveCatalogEnabled?: boolean;
    teamChatJudgeProvider?: string;
    teamChatJudgeModel?: string;
    defaultProvider: string;
    defaultModel: string;
    platformModelAllowlist: PlatformModelAllowlist;
    deploymentModelConfigured?: boolean;
    deploymentModelHostCredentials?: boolean;
    webOrigin: string;
    privacyPolicyUrl?: string;
    screenProxySecret: string;
    sandboxProvider: string;
    gitSha?: string;
    updaterUrl?: string;
    updaterToken?: string;
    imageTag?: string;
    integrationsCatalogUrl?: string;
    mcpAllowPrivateEndpoint?: boolean;
    mcpStdioEnabled?: boolean;
    mcpStdioAllowedCommands?: readonly string[];
  };
}

export function botSecretMetadataDto(row: {
  name: string;
  origin: string;
  auth: unknown;
  createdAt: Date;
  updatedAt: Date;
  revision: string;
}): BotSecretMetadata & { revision: string } {
  // Unreadable or no-longer-storable destinations become auth:null so the owner UI stays remove-only.
  const parsed = BotSecretAuth.safeParse(row.auth);
  let auth: BotSecretMetadata["auth"] = null;
  if (parsed.success) {
    try {
      normalizeSecretDestination({ name: row.name, origin: row.origin, auth: parsed.data });
      auth = parsed.data;
    } catch {
      auth = null;
    }
  }
  return {
    name: row.name,
    origin: row.origin,
    auth,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    revision: row.revision,
    ...(isNamedBotLogin(row.auth) && { namedLogin: true as const }),
  };
}

function hostCredentials(active: boolean, provider: string) {
  return active
    ? { hostCredentialProvider: provider, hostCredentialSource: hostCredentialSource(provider) }
    : { hostCredentialProvider: null, hostCredentialSource: null };
}

export async function meDto(deps: RouterDeps, actor: Actor): Promise<Me> {
  const [user, setup, canCreateTeamBots] = await Promise.all([
    deps.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } }),
    modelSetup(deps, actor),
    runAsSystem("check for a second member before offering team bot creation", async () => {
      const other = await deps.prisma.spaceMember.findFirst({
        where: { spaceId: actor.spaceId, userId: { not: actor.userId } },
        select: { id: true },
      });
      return Boolean(other) && !(await sharingPending(deps.prisma));
    }),
  ]);
  return {
    canCreateTeamBots,
    ticketBoardEnabled: deps.env.ticketBoardEnabled === true,
    userId: actor.userId,
    email: user.email,
    name: user.name,
    spaceId: actor.spaceId,
    isDeploymentOwner: actor.isDeploymentOwner,
    needsModel: setup.needsModel,
    defaultModelCredentialId: setup.credential?.id ?? null,
    defaultModelUnavailable: setup.defaultUnavailable,
    thinkingDefaultsAvailable: true,
    defaultProvider:
      !setup.defaultUnavailable && (setup.credential || setup.platformAllowed || setup.hasLocal)
        ? (setup.credential?.provider ??
          setup.settings?.defaultModelProvider ??
          deps.env.defaultProvider)
        : null,
    defaultModel:
      !setup.defaultUnavailable && (setup.credential || setup.platformAllowed || setup.hasLocal)
        ? (setup.credential?.defaultModel ??
          setup.settings?.defaultModelId ??
          deps.env.defaultModel)
        : null,
    // Set only while the active default is the deployment's own, running on host credentials.
    ...hostCredentials(
      !setup.credential &&
        !setup.defaultUnavailable &&
        !setup.settings?.defaultModelProvider &&
        setup.hasDeployment &&
        Boolean(deps.env.deploymentModelHostCredentials),
      deps.env.defaultProvider,
    ),
    computerHost: computerHostFor(setup.settings?.computerHost, deps.env.sandboxProvider),
    canChooseHostComputer: actor.isDeploymentOwner && deps.env.sandboxProvider === "docker",
    sandboxProvider: deps.env.sandboxProvider,
    avatarStyle: user.avatarStyle === "organic" ? "organic" : "robot",
    timezone: user.timezone ?? null,
    billingEnabled: Boolean(deps.billing) && !actor.isDeploymentOwner,
  };
}

export async function modelSetup(deps: RouterDeps, actor: Actor) {
  const [chosen, settings] = await Promise.all([
    findEffectiveModelDefault(deps.prisma, actor),
    runAsSystem("read deployment model settings", () =>
      deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
    ),
  ]);
  const platformAllowed = await canUsePlatformModel(
    deps.prisma,
    deps.env.platformModelAllowlist,
    actor.userId,
  );
  const hasDeployment = Boolean(deps.env.deploymentModelConfigured) && platformAllowed;
  const hasLocal =
    (settings?.defaultModelProvider ?? deps.env.defaultProvider) === LOCAL_PROVIDER_ID;
  const hasSystemModel =
    deps.env.agentRuntime === "scripted" ||
    hasDeployment ||
    (hasLocal && Boolean(deps.env.deploymentModelConfigured));
  return {
    credential: chosen.credential,
    defaultSource: chosen.source,
    defaultUnavailable: chosen.unavailable,
    settings,
    platformAllowed,
    hasDeployment,
    hasLocal,
    hasSystemModel,
    // An unavailable account default does not block explicit Bots or an existing Run.
    needsModel: !chosen.credential && !chosen.unavailable && !hasSystemModel,
  };
}

/**
 * Thinking levels a caller may set for a provider/model. Catalog models answer from
 * `thinkingLevels`; unknown catalog ids return undefined (no check). OpenAI-compatible
 * connections only advertise levels when the stored endpoint's saved model matches.
 */
async function prepareAllowedThinkingLevels(
  deps: RouterDeps,
  actor: Actor,
  provider: string,
  modelId: string,
): Promise<{ allowed: string[] | undefined; secret?: { id: string; ciphertext: string } }> {
  if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
    return {
      allowed: listPiCatalog().find((item) => item.provider === provider && item.id === modelId)
        ?.thinkingLevels,
    };
  }
  let allowed: string[] | undefined = ["off"];
  let savedSecret: { id: string; ciphertext: string } | undefined;
  const credential = await findModelCredential(deps.prisma, actor, provider);
  if (credential && credential.defaultModel === modelId) {
    const secret = await deps.prisma.secret.findFirst({
      where: { id: credential.secretId, userId: actor.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (secret) {
      savedSecret = { id: credential.secretId, ciphertext: secret.ciphertext };
      try {
        allowed =
          modelCredentialDto(
            credential,
            await deps.secrets.load(secret.ciphertext, credential.secretId),
          ).thinkingLevels ?? allowed;
      } catch {
        // Unreadable connections must not advertise reasoning support.
      }
    }
  }
  return { allowed, secret: savedSecret };
}

async function allowedThinkingLevels(
  ...args: Parameters<typeof prepareAllowedThinkingLevels>
): Promise<string[] | undefined> {
  return (await prepareAllowedThinkingLevels(...args)).allowed;
}

export function computerHostFor(
  stored: string | null | undefined,
  sandboxProvider: string,
): "docker" | "this-mac" | null {
  if (sandboxProvider === "desktop") return "this-mac";
  if (sandboxProvider !== "docker") return null;
  if (stored === "this-mac" || stored === "docker") return stored;
  return null;
}

export async function prepareExistingModelAuth(
  deps: RouterDeps,
  actor: Actor,
  binding: {
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
  },
  catalog: CodexLiveCatalog,
) {
  if (!binding.modelProvider && !binding.modelId && !binding.modelCredentialId) return undefined;
  const row = binding.modelCredentialId
    ? await deps.prisma.userModelCredential.findFirst({
        where: { id: binding.modelCredentialId, userId: actor.userId },
        select: { connectionRevision: true },
      })
    : null;
  return prepareBoundModelAuth(
    deps,
    actor,
    { ...binding, expectedRevision: row?.connectionRevision },
    catalog,
  );
}

export async function prepareBoundModelAuth(
  deps: RouterDeps,
  actor: Actor,
  binding: {
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    expectedRevision?: number;
    checkApprovalThinking?: boolean;
  },
  codexCatalog: CodexLiveCatalog,
  onExpiredToken?: (secretId: string, provider: string) => void,
) {
  if (!binding.modelProvider && !binding.modelId && !binding.modelCredentialId) return undefined;
  if (!binding.modelProvider || !binding.modelId || !binding.modelCredentialId)
    throw new ORPCError("BAD_REQUEST", { message: "Choose a model connection." });
  const credential = await findBoundModelCredential(deps.prisma, actor, {
    provider: binding.modelProvider,
    modelId: binding.modelId,
    modelCredentialId: binding.modelCredentialId,
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Model connection not found." });
  assertConnectionRevision(credential, binding.expectedRevision);
  return prepareModelCredentialAuth(deps, actor, credential, binding.modelId, codexCatalog, {
    onExpiredToken,
    checkApprovalThinking: binding.checkApprovalThinking,
  });
}

export async function prepareModelCredentialAuth(
  deps: RouterDeps,
  actor: Actor,
  credential: NonNullable<Awaited<ReturnType<typeof findBoundModelCredential>>>,
  modelId: string,
  codexCatalog: CodexLiveCatalog,
  options: {
    onExpiredToken?: (secretId: string, provider: string) => void;
    waitMs?: number;
    checkApprovalThinking?: boolean;
  },
) {
  const { provider } = credential;
  const directoryModel =
    provider === CHATGPT_OAUTH_PROVIDER && !isCatalogModelChoice(provider, modelId);
  if (
    directoryModel &&
    deps.env.modelLiveCatalogEnabled === false &&
    credential.defaultModel !== modelId
  )
    throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that provider." });
  try {
    let plaintext: string | undefined;
    const prepared = await prepareStoredModelAuth(
      deps.prisma,
      {
        load: async (ciphertext, context) => {
          plaintext = await deps.secrets.load(ciphertext, context);
          return plaintext;
        },
      },
      actor.userId,
      credential.secretId,
      provider,
      modelId,
      codexCatalog,
      {
        connection: credential,
        freshOnly: directoryModel,
        waitMs: options.waitMs,
        onExpiredToken: () =>
          options.onExpiredToken?.(credential.secretId, provider) ?? Promise.resolve(),
      },
    );
    if (prepared.auth.status === "unreadable")
      throw new ORPCError("BAD_REQUEST", { message: "Model connection is unavailable." });
    if (prepared.auth.status === "rejected")
      throw new ORPCError("BAD_REQUEST", { message: prepared.auth.message });
    if (plaintext === undefined || prepared.ref === null)
      throw new ORPCError("BAD_REQUEST", { message: "Model connection is unavailable." });
    const secret = parseModelSecret(plaintext);
    let approvalThinkingLevels: ReturnType<typeof approvalConnectionThinkingLevels> | undefined;
    if (options.checkApprovalThinking) {
      const accountModel =
        provider === CHATGPT_PLAN_PROVIDER_ID && secret.kind === "oauth"
          ? readChatGPTPlanModels(secret.credential).find(({ id }) => id === modelId)
          : (prepared.codexModel ??
            (provider === CHATGPT_OAUTH_PROVIDER && deps.env.modelLiveCatalogEnabled !== false
              ? await codexLiveModel(codexCatalog, actor.userId, secret, modelId, {
                  connection: credential,
                  freshOnly: true,
                })
              : undefined));
      approvalThinkingLevels = approvalConnectionThinkingLevels(
        provider,
        modelId,
        secret,
        credential,
        accountModel,
      );
    }
    return {
      modelCredentialId: credential.id,
      connectionRevision: credential.connectionRevision,
      secretId: credential.secretId,
      ciphertext: prepared.ref,
      plaintext,
      secret,
      approvalThinkingLevels,
      legacyOpenRouterModel:
        credential.defaultModel === modelId &&
        isLegacyConfiguredOpenRouterModel(credential, secret, modelId),
      catalogModelId:
        prepared.codexModel ||
        deps.providerCatalogSelections?.read(credential, secret).includes(modelId)
          ? modelId
          : undefined,
      catalogThinkingLevels:
        prepared.codexModel &&
        (liveThinkingLevels(prepared.codexModel) ?? (directoryModel ? ["off"] : undefined)),
    };
  } catch (error) {
    if (error instanceof SecretStoreUnavailableError)
      throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
    throw error;
  }
}

export function assertPreparedModelAuth(
  checked: Awaited<ReturnType<typeof validateModelBinding>>,
  prepared: PreparedModelBindingSecret | undefined,
) {
  if (
    prepared &&
    (!checked ||
      checked.credential.secretId !== prepared.secretId ||
      checked.ciphertext !== prepared.ciphertext)
  )
    throw new ORPCError("CONFLICT", { message: "Model connection changed. Reload and try again." });
}

export type CatalogSelectionOwner = Parameters<ProviderCatalogSelections["read"]>[0];

export function signProviderCatalogChoice(
  deps: RouterDeps,
  owner: CatalogSelectionOwner,
  secret: ReturnType<typeof parseModelSecret>,
  modelId: string,
) {
  const selections = deps.providerCatalogSelections;
  if (!selections || secret.kind !== "api_key")
    throw new ORPCError("BAD_REQUEST", { message: "Unknown model for that provider." });
  const modelIds = [...new Set([...selections.read(owner, secret), modelId])];
  if (modelIds.length > MAX_ENABLED_MODEL_IDS)
    throw new ORPCError("BAD_REQUEST", { message: "Too many models for this connection." });
  return selections.sign(owner, secret, modelIds);
}

export function modelConnectionChanged() {
  return new ORPCError("CONFLICT", { message: "Model connection changed. Reload and try again." });
}

export async function persistModelCredential(
  deps: RouterDeps,
  actor: Actor,
  input: {
    provider: string;
    plaintext: string;
    label?: string;
    modelId?: string;
    credentialId?: string;
    expectedRevision?: number;
    expectedCiphertext?: string | null;
    expectNewConnection?: boolean;
    thinkingLevel?: string | null;
    supportsImages?: boolean;
    signal?: AbortSignal;
    oauthSession?: Parameters<SaveSubscription>[1];
    catalogModelId?: string;
    legacyModelId?: string;
    clearCatalogSelection?: boolean;
  },
  codexCatalog: CodexLiveCatalog,
) {
  throwIfAborted(input.signal);
  const requestedModelId = usableModelId(input.modelId);
  const modelAuthError = async (modelId: string) => {
    const error = validateModelAuthAvailability(input.provider, modelId, input.plaintext);
    // The account's live catalog may clear a static OAuth exclusion.
    if (!error || input.provider !== CHATGPT_OAUTH_PROVIDER) return error;
    return !(await codexLiveListsModel(
      codexCatalog,
      actor.userId,
      parseModelSecret(input.plaintext),
      modelId,
    ))
      ? error
      : undefined;
  };
  const authError = requestedModelId ? await modelAuthError(requestedModelId) : undefined;
  if (authError) throw new ORPCError("BAD_REQUEST", { message: authError });
  const fallbackModel =
    requestedModelId ??
    defaultCatalogModelId(input.provider, input.plaintext) ??
    usableModelId(deps.env.defaultModel);
  const stored = await deps.secrets.put(input.plaintext, {
    operationId: "cred",
    traceId: "cred",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: input.signal ?? new AbortController().signal,
  });
  const commit = await persistPreparedSecret(deps.prisma, deps.secrets, stored, async () => {
    throwIfAborted(input.signal);
    return withSerializableRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          throwIfAborted(input.signal);
          await lockSpaceModelSelection(tx, actor, "write");
          if (input.provider === CHATGPT_PLAN_PROVIDER_ID)
            await lockChatGPTPlanConnection(tx, actor.userId);
          if (Object.hasOwn(SUBSCRIPTION_SIGN_IN_PROVIDERS, input.provider))
            await lockModelOAuthProvider(tx, { userId: actor.userId, provider: input.provider });
          if (input.oauthSession)
            await deps.oauthLogins.sessions.assertSaving(tx, input.oauthSession);
          const existing = input.credentialId
            ? await tx.userModelCredential.findFirst({
                where: { id: input.credentialId, userId: actor.userId, provider: input.provider },
              })
            : input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
              ? null
              : await tx.userModelCredential.findFirst({
                  where: { userId: actor.userId, provider: input.provider },
                  orderBy: newestModelCredentialOrder,
                });
          if (input.credentialId && !existing) throw new ORPCError("NOT_FOUND");
          if (input.expectNewConnection && existing) throw modelConnectionChanged();
          if (
            input.oauthSession &&
            ((existing?.id ?? null) !== input.oauthSession.credentialId ||
              (existing?.connectionRevision ?? null) !== input.oauthSession.credentialRevision)
          )
            throw new ORPCError("CONFLICT", {
              message: "Model connection changed. Reload and try again.",
            });
          if (existing && input.credentialId) {
            assertConnectionRevision(existing, input.expectedRevision);
            if (input.expectedCiphertext !== undefined) {
              const secret = await tx.secret.findFirst({
                where: { id: existing.secretId, userId: actor.userId, spaceId: null },
                select: { ciphertext: true },
              });
              if ((secret?.ciphertext ?? null) !== input.expectedCiphertext)
                throw new ORPCError("CONFLICT", {
                  message: "Model connection changed. Reload and try again.",
                });
            }
          }
          const previous = existing
            ? await tx.spaceModelPreference.findFirst({
                where: { spaceId: actor.spaceId, userId: actor.userId, credentialId: existing.id },
                select: { modelId: true, thinkingLevel: true },
              })
            : null;
          if (
            input.legacyModelId &&
            (!existing ||
              previous?.modelId !== input.legacyModelId ||
              retainedProviderCatalogRequirements(existing)?.requiredModelIds.includes(
                input.legacyModelId,
              ))
          )
            throw modelConnectionChanged();
          const retainedModel =
            input.oauthSession && !requestedModelId ? usableModelId(previous?.modelId) : undefined;
          const retainedDirectoryModel = Boolean(
            retainedModel &&
              input.provider === CHATGPT_OAUTH_PROVIDER &&
              !isCatalogModelChoice(input.provider, retainedModel) &&
              codexDirectoryModel(retainedModel),
          );
          const defaultModel =
            retainedModel && (retainedDirectoryModel || !(await modelAuthError(retainedModel)))
              ? retainedModel
              : fallbackModel;
          const allowedThinking = !defaultModel
            ? undefined
            : input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
              ? compatibleThinkingLevels(
                  {
                    id: input.credentialId ?? "",
                    provider: input.provider,
                    label: input.label ?? "",
                    isDefault: true,
                    defaultModel,
                  },
                  input.plaintext,
                  defaultModel,
                ).allowed
              : await allowedThinkingLevels(deps, actor, input.provider, defaultModel);
          if (existing && input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
            const thinking = compatibleThinkingLevels(
              { ...existing, isDefault: true, defaultModel },
              input.plaintext,
              defaultModel ?? "",
            );
            const allowed = new Set(thinking.enabledModelIds);
            const references = await listModelConnectionReferences(tx, actor.userId, existing.id);
            await refuseAccountModelReferences(
              tx,
              actor.userId,
              references.filter(
                (reference) =>
                  !(reference.kind === "space-default" && reference.spaceId === actor.spaceId) &&
                  reference.modelId !== null &&
                  !allowed.has(reference.modelId),
              ),
            );
            await tx.spaceModelPreference.updateMany({
              where: {
                userId: actor.userId,
                credentialId: existing.id,
                isDefault: false,
                modelId: { notIn: [...allowed] },
              },
              data: { modelId: null, thinkingLevel: null },
            });
          }
          throwIfAborted(input.signal);
          const secret = await tx.secret.create({
            data: {
              id: stored.id,
              userId: actor.userId,
              spaceId: null,
              kind: "model",
              ciphertext: stored.ciphertext,
            },
          });
          throwIfAborted(input.signal);
          let credential = !existing
            ? await tx.userModelCredential.create({
                data: {
                  userId: actor.userId,
                  provider: input.provider,
                  label: input.label ?? input.provider,
                  secretId: secret.id,
                  supportsImages: input.supportsImages ?? false,
                },
              })
            : await tx.userModelCredential
                .update({
                  where: { id: existing.id, connectionRevision: existing.connectionRevision },
                  data: {
                    label: input.label ?? input.provider,
                    secretId: secret.id,
                    connectionRevision: { increment: 1 },
                    ...(input.catalogModelId
                      ? {
                          providerCatalogSelection: signProviderCatalogChoice(
                            deps,
                            existing,
                            parseModelSecret(input.plaintext),
                            input.catalogModelId,
                          ),
                        }
                      : input.clearCatalogSelection
                        ? {
                            providerCatalogSelection:
                              retainedProviderCatalogRequirements(existing) ?? Prisma.DbNull,
                          }
                        : {}),
                    ...(input.supportsImages !== undefined
                      ? { supportsImages: input.supportsImages }
                      : {}),
                  },
                })
                .catch((error: unknown) => {
                  if (isRecordNotFound(error))
                    throw new ORPCError("CONFLICT", {
                      message: "Model connection changed. Reload and try again.",
                    });
                  throw error;
                });
          if (!existing && input.catalogModelId) {
            credential = await tx.userModelCredential.update({
              where: { id: credential.id },
              data: {
                providerCatalogSelection: signProviderCatalogChoice(
                  deps,
                  credential,
                  parseModelSecret(input.plaintext),
                  input.catalogModelId,
                ),
              },
            });
          }
          throwIfAborted(input.signal);
          let thinkingLevel = input.thinkingLevel;
          let preserveDormantThinking = false;
          if (thinkingLevel === undefined) {
            // A stored effort only carries over while it still names this model.
            thinkingLevel =
              previous?.modelId === usableModelId(defaultModel) ? previous.thinkingLevel : null;
            preserveDormantThinking =
              previous?.modelId === usableModelId(defaultModel) &&
              (retainedDirectoryModel ||
                (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
                  allowedThinking?.every((level) => level === "off") === true));
          }
          // Connect and limit saves can still carry an effort chosen for the previous
          // model. Preserve an untouched dormant choice only for the same model.
          if (!preserveDormantThinking)
            thinkingLevel = defaultModel
              ? clampCatalogThinkingLevel(thinkingLevel, allowedThinking)
              : null;
          await selectSpaceModelPreference(tx, actor, credential.id, defaultModel, thinkingLevel);
          throwIfAborted(input.signal);
          if (existing) {
            await deleteUnreferencedCredentialSecret(tx, {
              credentialKind: "model",
              credentialId: existing.id,
              secretId: existing.secretId,
            });
            throwIfAborted(input.signal);
          }
          const saved = { ...credential, isDefault: true, defaultModel };
          if (input.oauthSession)
            await deps.oauthLogins.sessions.recordConnected(
              tx,
              input.oauthSession,
              modelCredentialDto(saved, input.plaintext),
            );
          return { credential: saved, created: !existing };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  });
  const { credential, created } = commit;
  await recordCredentialAudit(
    deps.prisma,
    actor,
    { type: "model_credential", ids: [credential.id] },
    created ? "credential.created" : "credential.changed",
    credential.updatedAt,
  );
  const dto = modelCredentialDto(credential, input.plaintext);
  if (input.catalogModelId) {
    const saved = deps.providerCatalogSelections?.read(
      credential,
      parseModelSecret(input.plaintext),
    );
    if (saved?.length) dto.savedProviderCatalogModelIds = saved;
  }
  return dto;
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

export function mapRoutine(
  row: {
    watchUrl?: string | null;
    watchCheckedAt?: Date | null;
    watchFailed?: boolean;
    id: string;
    botId: string;
    name: string;
    prompt: string;
    crons: string[];
    timezone: string;
    active: boolean;
    notify: boolean;
    deliverToMessaging?: boolean;
    webhookEnabled: boolean;
    webhookFilter?: unknown;
    githubEnabled: boolean;
    messageProvider: string | null;
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId?: string | null;
    thinkingLevel: string | null;
    lastRunAt: Date | null;
    nextRunAt: Date | null;
    failurePausedAt?: Date | null;
    failurePaused?: boolean;
    startAt?: Date | null;
    intervalBased?: boolean;
    groupScoped?: boolean;
    createdAt: Date;
  },
  nativeTriggers: NativeRoutineTrigger[] = [],
): Routine {
  return {
    nativeTriggers,
    ...(row.watchUrl
      ? {
          watchUrl: row.watchUrl,
          watchCheckedAt: row.watchCheckedAt?.toISOString() ?? null,
          watchFailed: row.watchFailed ?? false,
        }
      : {}),
    id: row.id,
    botId: row.botId,
    name: row.name,
    prompt: row.prompt,
    crons: row.crons,
    timezone: row.timezone,
    active: row.active,
    notify: row.notify,
    deliverToMessaging: row.deliverToMessaging ?? false,
    webhookEnabled: row.webhookEnabled,
    webhookFilter: row.webhookFilter == null ? null : WebhookFilterSchema.parse(row.webhookFilter),
    githubEnabled: row.githubEnabled,
    messageProvider: row.messageProvider,
    modelProvider: row.modelProvider ?? null,
    modelId: row.modelId ?? null,
    modelCredentialId: row.modelCredentialId ?? null,
    thinkingLevel: (row.thinkingLevel as Routine["thinkingLevel"]) ?? null,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    failurePausedAt: row.failurePausedAt?.toISOString() ?? null,
    failurePaused: row.failurePaused ?? false,
    startAt: row.startAt?.toISOString() ?? null,
    intervalBased: row.intervalBased ?? false,
    groupScoped: row.groupScoped ?? false,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listRoutinesDto(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  options: { includeArchived?: boolean; memberThreadId?: string; memberGrant?: string } = {},
) {
  const rows = await deps.prisma.routine.findMany({
    where: {
      botId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      memberThreadId: options.memberThreadId ?? null,
      ...(options.memberGrant && { memberThread: { memberGrant: options.memberGrant } }),
    },
  });
  if (options.memberThreadId) return rows.map((row) => mapRoutine(row, []));
  const nativeByRoutine = await listNativeRoutineTriggersBatch(
    deps.prisma,
    actor,
    rows.map((row) => row.id),
    options,
  );
  return rows.map((row) => mapRoutine(row, nativeByRoutine.get(row.id) ?? []));
}

export function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export function isRecordNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2025");
}
