import { createHash, randomBytes, randomUUID } from "node:crypto";
import { implement, ORPCError } from "@orpc/server";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  ConnectorCatalogItem,
  JobPublisher,
  MemoryStore,
  SandboxProvider,
  SecretStore,
  UsageOperationKind,
} from "@rakazo/adapter-kit";
import {
  ComputerStorageFullError,
  computerControlExpireJobKey,
  MEMORY_REVISION_CONFLICT_ERROR,
  messagingDeliverJob,
  routineJobKey,
  runContinueJob,
  runJobKey,
  SecretStoreUnavailableError,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import type {
  CloudAgentConnection,
  CodexLiveCatalog,
  ComposioProvider,
  ComputerExecutionLease,
  ConnectorRegistry,
  FaviconResolver,
  IntegrationProviderSettings,
  McpConnector,
  MemoryProviderResolver,
  MessagingInstallations,
  ModelDirectoryFailure,
  NativeConnectorProvider,
  PluginRead,
  ProviderCatalogSelections,
  RemoteConnectorDependencies,
  TicketChangeNotifier,
} from "@rakazo/adapters";
import {
  ApiKeyModelCatalog,
  acquireComputerExecutionLease,
  applyCodexLiveCatalog,
  applyTeachingDesktopInput,
  approvalConnectionThinkingLevels,
  archiveBot,
  assertSafeRemoteUrl,
  BotSecretConflictError,
  buildMcpCredentialBlob,
  buildModelConnectPlaintext,
  CHATGPT_OAUTH_PROVIDER,
  CHATGPT_PLAN_PROVIDER_ID,
  CODEX_MODEL_CHECK_WAIT_MS,
  CodexCatalogCache,
  ComputerBusyError,
  ComputerCheckpointChangedError,
  ComputerRecoveryRequiredError,
  canTrustComputerGoneError,
  canUsePlatformModel,
  chatGPTPlanRefreshDeferred,
  clearInactiveUserComputerControl,
  codexConnectionDirectory,
  codexDirectoryModel,
  codexLiveCatalogsForSpace,
  codexLiveListsModel,
  codexLiveModel,
  commentTicket,
  compatibleThinkingLevels,
  computerActiveDeadline,
  computerActiveEpoch,
  computerSupportsTerminal,
  computerSupportsUpdate,
  computerUpdateView,
  createDeploymentTransferPeer,
  createFaviconResolver,
  createGroupRunTeardownRecovery,
  createPluginMarketplace,
  createTicket,
  createVoiceProvider,
  defaultCatalogModelId,
  deletePushToken,
  deploymentAutoReviewDefault,
  destroyBot,
  displayBotWorkspacePath,
  enabledOpenAiCompatibleModelIds,
  enqueueTakeoverContinuation,
  ensureComputerWorkspaceLayout,
  expireComputerControl,
  forgetBotSecret,
  hasActiveComputerControl,
  hostCredentialSource,
  isAutoReviewCheckerConfigured,
  isCatalogModelChoice,
  isComputerScreenUnavailable,
  isLegacyConfiguredOpenRouterModel,
  isNamedBotLogin,
  isSandboxGoneError,
  isSandboxUnsafeStop,
  isScratchpadStatus,
  keptModelSettings,
  kickModelCredentialRefresh,
  LOCAL_PROVIDER_ID,
  LocalAgentHomeStore,
  lacksProviderAuthorization,
  listAvailablePiCatalog,
  listBotSecretMetadata,
  listNativeRoutineTriggers,
  listNativeRoutineTriggersBatch,
  listOwnedModelConnections,
  listPiCatalog,
  listScratchpadItems,
  listSpaceBotCredentialMetadata,
  liveThinkingLevels,
  loadStoredModelSecret,
  lockModelOAuthProvider,
  McpOAuthBroker,
  mapScratchpadItem,
  matchesComputerProvisionRoute,
  mcpServerHealthDto,
  modelConnectionErrorMessage,
  modelCredentialAuthKindsForSpace,
  modelCredentialDto,
  nativeSourceJob,
  needsMcpOAuthClient,
  needsProviderIdentityProof,
  normalizeSecretDestination,
  oauthCredentialAccountId,
  PluginMarketplaceCursorError,
  PushSessionEndedError,
  parseModelSecret,
  patchRoutineTiming,
  persistPreparedSecret,
  planLiveConnectionSync,
  powerProvider,
  prepareApiInstall,
  prepareGraphqlInstall,
  prepareManagedConnectorForTransaction,
  prepareStoredModelAuth,
  probeCatalogProviderModels,
  probeModelInference,
  probeOpenAiCompatibleModels,
  providerCatalogModel,
  provisionComputer,
  publishComputerPowerStatus,
  queueComputerUpdate,
  RoutineTimingError,
  readChatGPTPlanCredential,
  readChatGPTPlanModels,
  readCodexLiveModels,
  releaseComputerExecutionLease,
  repeatStartAt,
  replaceComputer,
  replaceNativeRoutineTriggersTx,
  requestClaimedComputerStop,
  requireComputerRecoveryProvider,
  requireRoutineTrigger,
  resolveAutoReviewChecker,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  resolveCodexOAuthDefaultModel,
  retainedProviderCatalogRequirements,
  revokeScreenControl,
  routineAdmissionError,
  routineIntervalMode,
  routineNextRepeat,
  routineRunModelPin,
  SUBSCRIPTION_SIGN_IN_PROVIDERS,
  sanitizeComposioError,
  saveComputerBeforeStop,
  savePushToken,
  scheduleComputerControlExpiry,
  scheduleComputerSleep,
  screenLeaseIdForRun,
  scriptedCatalogEntry,
  serializeModelSecret,
  spaceApprovalModelChoiceReader,
  stopCancelledGroupComputer,
  stoppedComputerControl,
  storeBotSecret,
  supportsProviderCatalogModels,
  syncRoutineWakeup,
  takeoverLeaseMs,
  toComputerRef,
  touchInteractiveComputer,
  touchRunningComputer,
  updateStoredModelSecret,
  updateTicket,
  validateModelAuthAvailability,
  verifyMcpInstall,
  waitForModelOAuthSave,
  withCatalogModelAliases,
  withModelSettings,
} from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type {
  ActionApprovalRule,
  Actor,
  ApprovalModelChoice,
  BoardEvent,
  Bot,
  BotCredentialRevisionInput,
  BotSecretMetadata,
  BotSecretPutInput,
  BotSecretRemoveInput,
  ComputerReleaseReason,
  ComputerStatus,
  ExportManifest,
  McpServer,
  McpServerUpdateConfigInput,
  McpStdioOAuthClient,
  Me,
  ModelCatalogProbeInput,
  ModelInferenceProbeStatus,
  NativeRoutineTrigger,
  ProductEvent,
  Routine,
  SpaceNavigation,
} from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  appContract,
  BOT_CREATION_NOT_WRITTEN_REASON,
  BOT_INSTRUCTIONS_CONFLICT_REASON,
  BotSecretAuth,
  backupChoiceKey,
  ComputerCommandSchema,
  DelegatedApprovalAction,
  decodeLoginSecret,
  foldComputerCommands,
  IDENTITY_CONFIRMATION_REQUIRED,
  IntegrationProviderIdSchema,
  isBotCreationSpawnKey,
  isModelInferenceRefusal,
  loginSecretFields,
  MAX_ENABLED_MODEL_IDS,
  MAX_MODEL_SETTINGS_PER_CONNECTION,
  MCP_OAUTH_CLIENT_REQUIRED,
  modelOutputLeavesInputRoom,
  normalizeCreateBotProfile,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  parseTicketRef,
  resolveThinkingDefault,
  sameMcpEndpoint,
  ThinkingLevelSchema,
  UsagePricingSnapshotSchema,
  usableModelId,
  validateMcpStdioCredentials,
} from "@rakazo/contracts";
import type { PlatformModelAllowlist } from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  AttachmentValidationError,
  CALL_CLIENT_NONCE_PREFIX,
  COMPUTER_ACTIVE_RUN_STATUSES,
  callClientNonce,
  canonicalApprovalSite,
  catalogEntryFor,
  clampCatalogThinkingLevel,
  containsSecret,
  expandSkillReferencesInPrompt,
  hasMixedOneShotSchedule,
  intervalUsesAnchor,
  isOneShotRoutineCrons,
  MODEL_INFERENCE_PROBE_MESSAGES,
  modelSettingsDefaults,
  resolveGroupTargetBotIds,
  THREAD_HIDDEN_RUN_TRIGGERS,
} from "@rakazo/core";
import type {
  BoardEvents,
  Board as BoardRow,
  BotSettingsRow,
  ConnectionRevocationRemoteOutcome,
  PrismaClient,
  ThreadEvents,
} from "@rakazo/db";
import {
  appendEventInTransaction,
  assertManagedPluginActive,
  BotSectionNameConflictError,
  bindWaitingTakeoverControl,
  botSettingsVersions,
  CannotChangeCollaborationError,
  CannotDeleteDefaultSpaceError,
  CannotDeleteLastSpaceError,
  CannotDeleteSpaceAsNonOwnerError,
  CannotRenameSpaceAsNonOwnerError,
  CollaborationRevisionConflictError,
  ComputerLimitError,
  claimEmptySpaceDeletionForMember,
  createExternalConversationRepos,
  createGroupRepos,
  createRepos,
  createSpaceForMember,
  createThreadMessageInTransaction,
  deleteEmptySpaceForMember,
  deleteUnreferencedCredentialSecret,
  ensureBoard,
  findAuthorizedSpaceModelCredential,
  findBoundModelCredential,
  findDefaultVoiceCredential,
  findEffectiveApprovalModels,
  findEffectiveModelDefault,
  findModelCredential,
  findNewestUserModelCredential,
  findSpaceMemoryConfig,
  findTicket,
  formatMessagingLinkCode,
  GroupCreationConflictError,
  GroupMembershipConflictError,
  groupMemberOrderBy,
  hasPeerApprovalDecision,
  InvalidSpaceNameError,
  IsolationError,
  issueMessagingLinkCode,
  listBoards,
  listHistorySources,
  listSpaceBackupModels,
  listTicketComments,
  loadDelegatedApprovals,
  lockActiveRoutineGroup,
  lockBotCreationIntro,
  lockDefaultVoiceCredential,
  lockOwnedGroup,
  lockPersonalSettings,
  lockPluginInstall,
  lockSpaceModelSelection,
  newestModelCredentialOrder,
  newestVoiceCredentialOrder,
  PluginInstallInactiveError,
  Prisma,
  parseComputerMode,
  pushSessionExpiresAt,
  readAloudForBot,
  readAloudSettings,
  readApprovalModelDefaults,
  readLocalApprovalModelForEdit,
  readModelDefaults,
  readPluginCleanupRefs,
  readSpaceApprovalModel,
  readThinkingDefaults,
  readThinkingPreferences,
  readVoiceDefaults,
  recordApprovalRuleAudit,
  recordAutoReviewPreferenceAudit,
  recordConnectionActivationAudit,
  recordConnectionRevocationAudit,
  recordCredentialAudit,
  recordMcpToolPolicyAudit,
  recordSpaceModelChoice,
  recordSpaceThinkingEdit,
  recordSpaceVoiceChoice,
  releaseSpaceDeletionClaim,
  renameSpaceForMember,
  renewSpaceDeletionClaim,
  replaceSpaceBackupModels,
  restoreBotUnderComputerQuota,
  runAsSystem,
  runAsSystemInTransaction,
  runAsTenant,
  SPACE_DELETION_CLAIM_TIMEOUT_MS,
  SpaceDeletionInProgressError,
  SpaceLimitError,
  SpaceNotEmptyError,
  SpaceNotFoundError,
  selectSpaceModelPreference,
  selectSpaceVoicePreference,
  toBoardDto,
  toTicketCommentDto,
  toTicketDto,
  touchActionApprovalPolicy,
  touchGroupUpdatedAt,
  updateApprovalModelDefaults,
  updateModelDefaults,
  updateReadAloud,
  updateSpaceCollaborationForMember,
  updateThinkingDefaults,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { lockActiveMembership } from "./active-membership.js";
import { deleteAgentSecret, listAgentSecrets, putAgentSecret } from "./agent-secrets.js";
import { createAgentSkillsService } from "./agent-skills.js";
import { aiConsentStatus, allowAiConsent } from "./ai-consent.js";
import {
  ArtifactListCursorError,
  createOwnedArtifact,
  deleteArtifactFamily,
  getOwnedArtifact,
  getSpaceArtifact,
  getSpaceArtifactById,
  listArtifactVersions,
  listSpaceArtifacts,
} from "./artifacts.js";
import type { BillingService } from "./billing.js";
import { createBotPackagesService } from "./bot-packages.js";
import {
  botSettingsHistory,
  getOwnedBotSettings,
  undoBotSettings,
} from "./bot-settings-history.js";
import {
  BotInstructionsConflictError,
  BotReadAloudConflictError,
  botProfileChanged,
  commitBotUpdate,
} from "./bot-update.js";
import {
  applyChatGPTPlanCatalog,
  createChatGPTPlanLogin,
  disconnectChatGPTPlan,
  isLocalChatGPTPlanOrigin,
  listChatGPTPlanProfiles,
  lockChatGPTPlanConnection,
} from "./chatgpt-plan.js";
import {
  cancelComputerCleanup,
  confirmComputerCleanup,
  planComputerCleanup,
} from "./computer-cleanup.js";
import {
  executionBlocksUserTakeover,
  resolveBusyBotName,
  toComputerStatus,
} from "./computer-status.js";
import { readComputerDiskUsage, workspaceFullRecovery } from "./computer-storage.js";
import { createDeploymentTransferService } from "./deployment-transfer.js";
import { searchIntegrationCatalog } from "./integration-catalog.js";
import {
  connectPendingMcpApprovals,
  dismissMcpServerApprovals,
  resolveMcpApprovalCards,
  revertConnectedMcpApprovals,
} from "./mcp-approval.js";
import type { McpMaterialUpdate, McpSecretMaterial } from "./mcp-material.js";
import {
  buildMcpConnectionMaterial,
  buildMcpStdioMaterial,
  buildMcpUpdateMaterial,
  parseMcpConnectionMaterial,
  parseMcpRemoteMaterial,
  parseMcpStdioMaterial,
  remoteStaticCredentialChange,
} from "./mcp-material.js";
import {
  disconnectMemoryProvider,
  persistMemoryProviderConfig,
  serializeSpaceMemoryConfig,
  updateMemoryProviderDefaultScope,
} from "./memory-provider-config.js";
import type { PreparedModelBindingSecret } from "./model-bindings.js";
import {
  assertBoundModelChoice,
  assertConnectionRevision,
  listModelConnectionReferences,
  loadConnectionSecret,
  modelCatalogConnectionCurrent,
  refuseAccountModelReferences,
  validateModelBinding,
} from "./model-bindings.js";
import type { ModelOAuth, SaveSubscription } from "./model-oauth.js";
import { rethrowNativeRoutineError } from "./native-routine-errors.js";
import {
  chooseFocus,
  dismissFocus,
  markAppConnected,
  promptFocus,
  startOnboarding,
} from "./onboarding.js";
import { createOpenApiImportService } from "./openapi-import.js";
import { getPageShare, setPageShare } from "./page-shares.js";
import {
  getPage,
  listPages,
  PageListCursorError,
  pinPage,
  removePage,
  renamePage,
} from "./pages.js";
import { createPluginInstallsService } from "./plugin-installs.js";
import { createPluginUninstaller } from "./plugin-uninstall.js";
import { listRoutineRuns } from "./routine-runs.js";
import { listSpaceRuns } from "./runs.js";
import { addScreenProxyCapability } from "./screen-proxy.js";
import { querySpaceSearch } from "./search.js";
import { withSerializableRetry } from "./serializable-retry.js";
import type { UpdaterProxyConfig } from "./server-update.js";
import {
  applyServerUpdate,
  checkServerUpdate,
  readServerUpdateStatus,
  UpdaterProxyError,
} from "./server-update.js";
import { mapSpaceLifecycleError } from "./space-lifecycle-error.js";
import { assertTeachingSendAllowed, createTaughtSkillsService } from "./taught-skills.js";
import { asTenant } from "./tenant-context.js";
import { prepareThinkingModel, readThinkingCapabilities } from "./thinking-defaults.js";
import { clearThreadConversation } from "./thread-clear.js";
import {
  isBackgroundRun,
  isPeerRun,
  loadAllMessages,
  loadMessagePage,
  projectPeerThreadEvent,
  projectThreadEventPageFallback,
  projectThreadPageFallbacks,
  shouldForwardBackgroundThreadEvent,
} from "./thread-message-pages.js";
import type { ThreadTarget } from "./thread-target.js";
import {
  reactToThreadMessage,
  resolveThreadTarget,
  sendThreadMessage,
  setThreadUnreadState,
  steersUserMessage,
  stopThreadRuns,
  threadHead,
  threadImageInputStatus,
  threadSnapshot,
} from "./thread-target.js";
import {
  disconnectVoiceCredential,
  listVoiceCatalog,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  persistVoiceCredential,
  prepareVoice,
  readVoiceStatus,
  saveVoiceDefaults,
  toVoiceCredential,
  toVoiceStatus,
  updateVoiceSpeechModel,
  voiceContext,
} from "./voice.js";

const MAX_COMPUTER_TEXT_FILE_BYTES = 2 * 1024 * 1024;
/** Each command writes a running and a done event, so this keeps about 100 commands. */
const COMPUTER_COMMAND_HISTORY_EVENTS = 200;
const THREAD_MESSAGE_PAGE_SIZE = 100;
/** Silence longer than this on a thread stream is indistinguishable from a dead socket. */
export const HEARTBEAT_MS = 20_000;
/** A thread stream re-checks its session at least this often while it delivers. */
export const SESSION_RECHECK_MS = 10_000;
const EXPORT_MESSAGE_PAGE_SIZE = 500;

async function reconcilePendingConnections(
  prisma: PrismaClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  connectedProviders: string[],
): Promise<void> {
  const connectedProviderKeys = new Set(
    connectedProviders.map((provider) => provider.trim().toLowerCase()),
  );
  const rows = (
    await prisma.connection.findMany({
      where: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        connectorId,
        status: { in: ["pending", "connected", "error", "revoked"] },
      },
      select: { id: true, provider: true, displayName: true, status: true, metadata: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
  ).filter((row: { provider: string }) =>
    connectedProviderKeys.has(row.provider.trim().toLowerCase()),
  );
  const sync = planLiveConnectionSync(rows, connectedProviders);
  if (sync.connectIds.length === 0 && sync.revokeIds.length === 0) return;
  const connected = await prisma.$transaction(async (tx) => {
    const activated =
      sync.connectIds.length > 0
        ? await tx.connection.updateManyAndReturn({
            where: {
              id: { in: sync.connectIds },
              spaceId: owner.spaceId,
              userId: owner.userId,
              status: "pending",
            },
            data: { status: "connected" },
            select: { id: true },
          })
        : [];
    if (sync.revokeIds.length > 0)
      await tx.connection.updateMany({
        where: {
          id: { in: sync.revokeIds },
          spaceId: owner.spaceId,
          userId: owner.userId,
          status: "pending",
        },
        data: { status: "revoked" },
      });
    return activated;
  });
  if (connected.length > 0) {
    await recordConnectionActivationAudit(
      prisma,
      owner,
      connected.map(({ id }) => id),
      new Date(),
    );
  }
}

/** Serialize begin/revoke for one user+provider so slug-wide remote deletes cannot race a new connect. */

function isAmbiguousRemoteRevokeFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|network|ECONNRESET|ECONNREFUSED|fetch failed/i.test(message);
}

/** True when a connector failed before issuing any remote DELETE. */
function isRemoteRevokePreDeleteFailure(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "remoteRevokePreDelete" in error &&
      (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete === true,
  );
}

function shouldRestoreLocalAfterRemoteRevokeFailure(error: unknown): boolean {
  // Pre-delete list/network failures never reached DELETE — always keep retry state.
  // Post-delete timeouts stay ambiguous and leave the row revoked.
  return isRemoteRevokePreDeleteFailure(error) || !isAmbiguousRemoteRevokeFailure(error);
}

/**
 * Concrete account ids still referenced by active local rows. When any row still
 * only has the provider slug (or no ref), orphan cleanup must not run — a sibling
 * may have created its remote account before persisting the concrete id.
 */
function concreteKeepAccountIds(
  refs: Array<string | null | undefined>,
  provider: string,
): { keepIds: string[]; canRevokeUnreferenced: boolean } {
  const keepIds: string[] = [];
  let canRevokeUnreferenced = true;
  for (const ref of refs) {
    const value = ref?.trim();
    if (!value || value === provider) {
      canRevokeUnreferenced = false;
      continue;
    }
    keepIds.push(value);
  }
  return { keepIds, canRevokeUnreferenced };
}

async function lockProviderConnectionScope(
  tx: Prisma.TransactionClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  provider: string,
): Promise<void> {
  // Avoid NUL separators in the lock key; text params may truncate at a zero byte and break begin.
  const scope = `space:${owner.spaceId}|user:${owner.userId}|connector:${connectorId}|provider:${provider.trim().toLowerCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('connection-provider'), hashtext(${scope}))`;
}

function computerContext(actor: Actor, botId: string, operationId: string): AdapterContext {
  return {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId,
    signal: new AbortController().signal,
  };
}

function computerSuspensionClaim(computer: {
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

function mapComputerCheckpointError(error: unknown): unknown {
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

function mcpServerDto(
  row: {
    id: string;
    spaceId: string;
    slug: string;
    name: string;
    description: string;
    transport: string;
    endpoint: string | null;
    command: string | null;
    args: unknown;
    env: unknown;
    headers: unknown;
    secretId: string | null;
    enabled: boolean;
    verbatimResults?: boolean;
    allowAllTools: boolean;
    allowedTools: unknown;
    revision: number;
    healthRevision?: number | null;
    healthStatus?: string;
    healthMessage?: string | null;
    healthCode?: string | null;
    healthToolCount?: number | null;
    healthCheckedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  oauthStatus: McpServer["oauthStatus"] = "none",
  stdioOAuthConfigured?: boolean,
): McpServer {
  const args = Array.isArray(row.args)
    ? row.args.filter((item): item is string => typeof item === "string")
    : [];
  const envKeys =
    row.env && typeof row.env === "object" && !Array.isArray(row.env) ? Object.keys(row.env) : [];
  const headerKeys =
    row.headers && typeof row.headers === "object" && !Array.isArray(row.headers)
      ? Object.keys(row.headers)
      : [];
  return {
    id: row.id,
    spaceId: row.spaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: row.transport as McpServer["transport"],
    endpoint: row.endpoint,
    command: row.command,
    args,
    envKeys,
    headerKeys,
    hasSecret: row.secretId !== null,
    oauthStatus,
    ...(stdioOAuthConfigured === undefined ? {} : { stdioOAuthConfigured }),
    health: mcpServerHealthDto(row),
    enabled: row.enabled,
    verbatimResults: row.verbatimResults ?? false,
    allowAllTools: row.allowAllTools,
    allowedTools: mcpToolNames(row.allowedTools),
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function connectionContext(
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
function mayUsePrivateEndpoint(actor: Actor, deps: Pick<RouterDeps, "env">): boolean {
  return actor.isDeploymentOwner || deps.env.mcpAllowPrivateEndpoint === true;
}

async function assertMcpRemoteEndpoint(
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

function assertMcpStdioOwner(actor: Actor): void {
  if (!actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
}

function assertMcpStdioCommand(command: string, env: RouterDeps["env"]): void {
  if (!env.mcpStdioEnabled)
    throw new ORPCError("BAD_REQUEST", { message: "MCP stdio is disabled" });
  if (!env.mcpStdioAllowedCommands?.includes(command.trim()))
    throw new ORPCError("BAD_REQUEST", { message: "MCP stdio command is not allowed" });
}

async function assertMcpStdioMaterial(
  material: Parameters<typeof validateMcpStdioCredentials>[0],
  deps: Pick<RouterDeps, "remoteConnectors">,
  previousClient?: McpStdioOAuthClient,
): Promise<void> {
  const message = validateMcpStdioCredentials(material);
  if (message) throw new ORPCError("BAD_REQUEST", { message });
  const issuer = material.oauthClient?.authorizationServer;
  if (!issuer || issuer === previousClient?.authorizationServer) return;
  try {
    await assertSafeRemoteUrl(issuer, deps.remoteConnectors?.resolveHostname, {});
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "MCP OAuth issuer is not reachable securely" });
  }
}

function hasMcpTools(row: { allowAllTools: boolean; allowedTools: unknown }): boolean {
  return (
    row.allowAllTools ||
    (Array.isArray(row.allowedTools) && row.allowedTools.some((name) => typeof name === "string"))
  );
}

function mcpToolNames(allowedTools: unknown): string[] {
  return Array.isArray(allowedTools)
    ? allowedTools.filter((item): item is string => typeof item === "string")
    : [];
}

function sharedMcpAssignmentDto(
  row: {
    id: string;
    allowAllTools: boolean;
    allowedTools: unknown;
    createdAt: Date;
    updatedAt: Date;
  },
  botId: string,
) {
  return mcpAssignmentDto({ ...row, id: `shared:${row.id}:${botId}`, botId, serverId: row.id });
}

function mcpAssignmentDto(row: {
  id: string;
  botId: string;
  serverId: string;
  allowAllTools: boolean;
  allowedTools: unknown;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    botId: row.botId,
    serverId: row.serverId,
    allowAllTools: row.allowAllTools,
    allowedTools: mcpToolNames(row.allowedTools),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface RouterDeps {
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
  ticketChanges: TicketChangeNotifier;
  auth: Auth;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  memory: MemoryStore;
  memoryProviders: MemoryProviderResolver;
  home: AgentHomeStore;
  secrets: SecretStore;
  oauthLogins: ModelOAuth;
  /** Offline test seam for the optional ChatGPT plan protocol. */
  chatgptPlanFetch?: typeof fetch;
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
  mcpConnector?: Pick<McpConnector, "check">;
  connectors: ConnectorRegistry;
  remoteConnectors?: RemoteConnectorDependencies;
  artifacts: ArtifactStore;
  dataDir: string;
  /** Present when the external messaging surface is enabled. */
  messagingInstallations?: MessagingInstallations;
  messaging?: { enabled: boolean; providers: string[]; openSignup: boolean };
  /** Present only when the deployment bills; self-hosted installs leave it unset. */
  billing?: BillingService;
  env: {
    ticketBoardEnabled?: boolean;
    agentRuntime: string;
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

/** Bound for one provider sandbox destroy during Space deletion. Providers may
 * ignore the request abort signal, so without a deadline a hung destroy would
 * keep the deletion claim renewed forever and block stale-claim recovery. */
const SPACE_TEARDOWN_TIMEOUT_MS = 120_000;

/** The card is closed by a marker; the run that follows finishes whatever the call left open. */
/** Deterministic nonce for a call's marker message. The unique (threadId, clientNonce)
 * index makes it the hang-up idempotency key, and the "call:" prefix lets clients derive
 * the marker's callId. User turns carry a uuid suffix, so they never collide. */
export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

const HANG_UP_PROMPT =
  "The voice call just ended because the user hung up. First call end_call with a short title for the call (leave farewell empty). Then, if anything the user asked for during the call is still unfinished, complete it now as a normal chat reply with full formatting. If nothing is pending, reply with one short sentence.";

function spaceTeardownTimeoutMs(): number {
  const override = Number(process.env.SPACE_TEARDOWN_TIMEOUT_MS ?? "");
  return Number.isFinite(override) && override > 0 ? override : SPACE_TEARDOWN_TIMEOUT_MS;
}

const BOT_SECRET_INPUT_ERRORS = [
  "Invalid credential destination",
  "Invalid credential length",
  "Credential cannot be used with this authentication method",
  "Remove the existing credential before changing its destination",
  "Credential limit reached",
];

/** Map credential validation failures to a bad request without echoing the submitted value. */
function mapBotSecretStoreError(error: unknown): unknown {
  if (error instanceof ORPCError) return error;
  if (error instanceof BotSecretConflictError) {
    return new ORPCError("CONFLICT", { message: error.message });
  }
  if (
    error instanceof Error &&
    BOT_SECRET_INPUT_ERRORS.some((prefix) => error.message.startsWith(prefix))
  ) {
    return new ORPCError("BAD_REQUEST", { message: error.message });
  }
  // Login decoding failures: a JSON parse message can quote the submitted value, so never forward it.
  if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
    return new ORPCError("BAD_REQUEST", {
      message: "Enter valid website login fields",
    });
  }
  return error;
}

function botSecretScope(actor: Actor, botId: string) {
  return { userId: actor.userId, spaceId: actor.spaceId, botId };
}

function botSecretMetadataDto(row: {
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

function isIntroNonceConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const meta = (
    error as {
      meta?: {
        driverAdapterError?: { cause?: { originalCode?: string; constraint?: { index?: string } } };
      };
    }
  ).meta;
  const cause = meta?.driverAdapterError?.cause;
  return (
    cause?.originalCode === "23505" && cause.constraint?.index === "runs_spaceId_clientNonce_key"
  );
}

const BOT_INTRO_PROMPT =
  "You were just created. In one reply, say what you understood your role to be from your title, description and instructions, and ask for anything you need to get started.";

/**
 * A freshly created bot otherwise sits silent until someone hands it real work,
 * so a misunderstood role goes unnoticed until it costs a run. Queue one
 * invisible-prompt turn (like a routine or skill test run) so its first
 * message states how it read its own instructions. The executor gives the
 * "created" trigger no tools (see executor.ts), so this turn can only speak.
 */
export async function enqueueBotIntroRun(deps: RouterDeps, actor: Actor, bot: Bot): Promise<void> {
  const threadId = bot.threadId;
  if (!threadId) return;
  const clientNonce = isBotCreationSpawnKey(bot.spawnKey)
    ? `bot-intro:${bot.id}:${bot.spawnKey}`
    : undefined;
  if (clientNonce && bot.archivedAt) return;
  // Scripted is the deterministic test/eval runtime, not a real deployment: an
  // extra automatic run there competes with whatever response a test or eval
  // harness queued next, for a bot it doesn't otherwise get to opt out of.
  if (deps.env.agentRuntime === "scripted") return;
  const setup = await modelSetup(deps, actor);
  if (
    setup.needsModel ||
    (setup.defaultUnavailable && !(bot.modelProvider && usableModelId(bot.modelId)))
  )
    return;
  const select = {
    id: true,
    status: true,
    spaceId: true,
    userId: true,
    botId: true,
    threadId: true,
    trigger: true,
  } as const;
  const where = clientNonce
    ? { spaceId_clientNonce: { spaceId: actor.spaceId, clientNonce } }
    : undefined;
  const requireSameIntent = <
    T extends {
      spaceId: string;
      userId: string;
      botId: string;
      threadId: string;
      trigger: string;
    },
  >(
    run: T,
  ): T => {
    if (
      run.spaceId !== actor.spaceId ||
      run.userId !== actor.userId ||
      run.botId !== bot.id ||
      run.threadId !== threadId ||
      run.trigger !== "created"
    )
      throw new IsolationError();
    return run;
  };
  let run: { id: string; status: string } | null;
  try {
    run = await deps.prisma.$transaction(async (tx) => {
      if (where) {
        // Serialize this intent with archive without adding a Bot row lock
        // ahead of the Computer/Run locks used by other lifecycle operations.
        await lockBotCreationIntro(tx, bot.id);
        const current = await tx.bot.findFirst({
          where: {
            id: bot.id,
            spaceId: actor.spaceId,
            userId: actor.userId,
            spawnKey: bot.spawnKey,
            archivedAt: null,
          },
          select: { thread: { select: { id: true } } },
        });
        if (!current || current.thread?.id !== threadId) return null;
        const existing = await tx.run.findUnique({ where, select });
        if (existing) return requireSameIntent(existing);
      }
      const task = await tx.task.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          threadId,
          userId: actor.userId,
          prompt: BOT_INTRO_PROMPT,
          status: "queued",
        },
      });
      return tx.run.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          threadId,
          taskId: task.id,
          userId: actor.userId,
          status: "queued",
          trigger: "created",
          ...(clientNonce ? { clientNonce } : {}),
        },
        select,
      });
    });
  } catch (error) {
    if (!where || !isIntroNonceConflict(error)) throw error;
    const existing = await deps.prisma.run.findUnique({ where, select });
    if (!existing) throw error;
    run = requireSameIntent(existing);
  }
  if (run && (!clientNonce || run.status === "queued"))
    await deps.jobs.enqueue(runContinueJob(run.id));
}

async function resolveSpaceBoard(
  prisma: PrismaClient,
  spaceId: string,
  boardId?: string,
): Promise<BoardRow> {
  const board = await ensureBoard(prisma, spaceId);
  if (boardId === undefined || boardId === board.id) return board;
  const found = await prisma.board.findFirst({ where: { id: boardId, spaceId } });
  if (!found) throw new ORPCError("BAD_REQUEST", { message: "Unknown board." });
  return found;
}

interface RouterRequestContext {
  actor: Actor | null;
  /** The signed-in session, so a push token ends with the session that registered it. */
  sessionId?: string;
  /** A verified session without a Space still needs membership recovery, not sign-out. */
  sessionAuthenticated?: boolean;
  /** Server-authenticated user, independent of the currently selected Space. */
  sessionUserId?: string;
  supportsWebsiteLoginCard?: boolean;
  signal?: AbortSignal;
  diskUsageDeadline?: number;
  supportsStorageSelection?: boolean;
  /** Server-owned transport evidence for a successfully committed synchronous action. */
  auditRequestIp?: () => Promise<string | undefined>;
  /** Re-runs the request's auth so a long-lived stream notices sign-out and revocation. */
  stillAuthorized?: () => Promise<boolean>;
}

export function createRouter(deps: RouterDeps) {
  const os = implement(appContract).$context<RouterRequestContext>();
  const repos = createRepos(deps.prisma);
  const computerStorageDeps = { getBot: repos.getBot, sandbox: deps.sandbox, prisma: deps.prisma };
  async function listOwnedBotCredentials(actor: Actor, botId: string) {
    const bot = await repos.getBot(actor, botId);
    const rows = await listBotSecretMetadata(deps.prisma, botSecretScope(actor, bot.id));
    return rows.map(botSecretMetadataDto);
  }
  async function putOwnedBotCredential(actor: Actor, input: BotSecretPutInput) {
    const bot = await repos.getBot(actor, input.botId);
    let row: Awaited<ReturnType<typeof storeBotSecret>>;
    try {
      row = await storeBotSecret({
        prisma: deps.prisma,
        secretStore: deps.secrets,
        scope: botSecretScope(actor, bot.id),
        destination: input.destination,
        plaintext: input.value,
        expectedRevision: input.expectedRevision,
      });
    } catch (error) {
      throw mapBotSecretStoreError(error);
    }
    if (!row) throw new ORPCError("CONFLICT", { message: "Credential was not saved" });
    await recordCredentialAudit(
      deps.prisma,
      actor,
      { type: "bot_secret", ids: [row.credentialId] },
      row.created ? "credential.created" : "credential.changed",
      row.updatedAt,
    );
    return botSecretMetadataDto(row);
  }
  async function removeOwnedBotCredential(actor: Actor, input: BotSecretRemoveInput) {
    const bot = await repos.getBot(actor, input.botId);
    let result: Awaited<ReturnType<typeof forgetBotSecret>>;
    try {
      result = await forgetBotSecret(deps.prisma, botSecretScope(actor, bot.id), input.name, {
        expectedRevision: input.expectedRevision,
        requireBotOwner: true,
      });
    } catch (error) {
      throw mapBotSecretStoreError(error);
    }
    if (result.removed)
      await recordCredentialAudit(
        deps.prisma,
        actor,
        { type: "bot_secret", ids: [result.credentialId] },
        "credential.deleted",
        new Date(),
      );
    return { ok: true as const };
  }
  async function readOwnedBotCredential(
    actor: Actor,
    input: BotCredentialRevisionInput,
    loginOnly: boolean,
    stillAuthorized?: () => Promise<boolean>,
  ) {
    const scope = botSecretScope(actor, input.botId);
    const where = {
      ...scope,
      name: input.name,
      revision: input.expectedRevision,
      bot: { spaceId: scope.spaceId, userId: scope.userId, archivedAt: null },
    };
    const row = await deps.prisma.botSecret.findFirst({
      where,
      select: { id: true, ciphertext: true, auth: true, origin: true, name: true },
    });
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    const destination = BotSecretAuth.safeParse(row.auth).data;
    if (!destination || (loginOnly && destination.type !== "login"))
      throw new ORPCError("BAD_REQUEST", { message: "Credential is unavailable" });
    let credential: { value: string } | { fields: ReturnType<typeof loginSecretFields> };
    try {
      normalizeSecretDestination({ name: row.name, origin: row.origin, auth: destination });
      const plaintext = await deps.secrets.load(row.ciphertext, row.id);
      credential =
        destination.type === "login"
          ? { fields: loginSecretFields(decodeLoginSecret(plaintext)) }
          : { value: plaintext };
    } catch {
      // Storage and parse diagnostics can include protected material.
      throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Credential is unavailable" });
    }
    if (
      (stillAuthorized && !(await stillAuthorized())) ||
      !(await deps.prisma.botSecret.findFirst({
        where: { ...where, id: row.id },
        select: { id: true },
      }))
    )
      throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    return credential;
  }
  const onboardingDeps = { prisma: deps.prisma, events: deps.events, connectors: deps.connectors };
  const mcpOAuth =
    deps.mcpOAuth ??
    new McpOAuthBroker(
      deps.prisma,
      deps.secrets,
      deps.remoteConnectors,
      deps.env.mcpAllowPrivateEndpoint,
      {
        enabled: deps.env.mcpStdioEnabled === true,
        allowedCommands: deps.env.mcpStdioAllowedCommands ?? [],
      },
    );
  const codexCatalog = deps.codexCatalog ?? new CodexCatalogCache();
  const inferenceProbesEnabled = deps.env.agentRuntime === "pi" && !deps.scriptedRuntime;
  const probeInference = deps.modelInferenceProbe ?? probeModelInference;
  const canProbeInference = (provider: string, modelId: string) =>
    inferenceProbesEnabled &&
    listPiCatalog().some(
      (model) => model.inferenceProbe && model.provider === provider && model.id === modelId,
    );
  const apiKeyCatalog =
    deps.env.modelLiveCatalogEnabled &&
    deps.env.agentRuntime !== "scripted" &&
    !deps.scriptedRuntime
      ? new ApiKeyModelCatalog({ probe: deps.catalogProbe })
      : undefined;
  const saveSubscription =
    (actor: Actor): SaveSubscription =>
    async (login, session) => {
      const existing = session.credentialId
        ? await deps.prisma.userModelCredential.findFirst({
            where: { id: session.credentialId, userId: actor.userId, provider: login.provider },
          })
        : null;
      if (session.credentialId && !existing)
        throw new ORPCError("CONFLICT", {
          message: "Model connection changed. Reload and try again.",
        });
      let settings: ReturnType<typeof keptModelSettings> = {};
      let expectedCiphertext: string | null | undefined;
      if (existing) {
        const loaded = await loadStoredModelSecret(
          deps.prisma,
          deps.secrets,
          actor.userId,
          existing.secretId,
        );
        expectedCiphertext = loaded.status === "missing" ? null : loaded.ciphertext;
        if (loaded.status === "loaded") {
          try {
            settings = keptModelSettings(parseModelSecret(loaded.plaintext));
          } catch {
            /* A corrupt copy has no readable settings to retain. */
          }
        }
      }
      const secret = { kind: "oauth" as const, credential: login.credential, ...settings };
      // Directory picks are saved against an established connection. A sign-in
      // for a staged pick must not validate the new bearer with the old cache.
      const requestedModel =
        login.provider === CHATGPT_OAUTH_PROVIDER &&
        login.modelId &&
        !isCatalogModelChoice(login.provider, login.modelId)
          ? undefined
          : login.modelId;
      const modelId =
        login.provider === CHATGPT_OAUTH_PROVIDER && !existing
          ? await resolveCodexOAuthDefaultModel(codexCatalog, actor.userId, secret, requestedModel)
          : requestedModel;
      return persistModelCredential(
        deps,
        actor,
        {
          provider: login.provider,
          credentialId: existing?.id,
          expectedRevision: session.credentialRevision ?? undefined,
          expectedCiphertext,
          plaintext: serializeModelSecret(secret),
          label:
            login.label ??
            listPiCatalog().find((entry) => entry.provider === login.provider)?.providerName,
          modelId,
          thinkingLevel: modelId === login.modelId ? login.thinkingLevel : undefined,
          signal: login.signal,
          oauthSession: session,
        },
        codexCatalog,
      );
    };
  const imageAdmission = {
    secrets: deps.secrets,
    deployment: deps.env.deploymentModelConfigured
      ? { provider: deps.env.defaultProvider, model: deps.env.defaultModel }
      : null,
    scripted: deps.scriptedRuntime ?? deps.env.agentRuntime === "scripted",
    codexCatalog,
  };
  const favicons = deps.favicons ?? createFaviconResolver();
  const refreshExpiredCredential =
    deps.refreshExpiredModelCredential ??
    ((scope: { userId: string; spaceId: string }, secretId: string, provider: string) =>
      kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider));
  const groupRepos = createGroupRepos(deps.prisma);
  const groupRunTeardown = createGroupRunTeardownRecovery(deps);
  async function stopCancelledGroupRuns(
    actor: Actor,
    teardown: Awaited<ReturnType<typeof groupRepos.archiveGroup>>,
  ) {
    await Promise.all(
      teardown.cancelledRunIds.map((runId) =>
        deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
      ),
    );
    await Promise.all(
      teardown.computers.map((computer) =>
        stopCancelledGroupComputer(deps.sandbox, actor, computer).catch(() => undefined),
      ),
    );
    // Keep the old leases until teardown finishes so another run cannot claim these screens.
    await groupRepos.releaseCancelledRunLeases(teardown.cancelledRunIds);
  }
  const taughtSkills = createTaughtSkillsService({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    sandbox: deps.sandbox,
    home: deps.home,
    dataDir: deps.dataDir,
  });
  const agentSkills = createAgentSkillsService(deps.prisma);
  const botPackages = createBotPackagesService({ ...deps, codexCatalog });
  const transfer =
    deps.deploymentTransfer ??
    createDeploymentTransferService({
      prisma: deps.prisma,
      secrets: deps.secrets,
      origin: deps.env.webOrigin,
      peer: createDeploymentTransferPeer(),
    });
  const openApiImports = createOpenApiImportService(deps);
  const pluginUninstaller = createPluginUninstaller({ ...deps, mcpOAuth });
  const pluginInstalls = createPluginInstallsService({
    ...deps,
    cleanupFailedInstall: pluginUninstaller.cleanupFailedInstall,
    assertEndpoint: (endpoint, actor) => assertMcpRemoteEndpoint(endpoint, actor, deps),
  });
  const pluginMarketplace = createPluginMarketplace(deps.pluginRead);

  async function lockActivePluginChild(
    tx: Prisma.TransactionClient,
    server: { installId: string | null },
    actor: Actor,
  ) {
    if (!server.installId) return undefined;
    await lockPluginInstall(tx, server.installId);
    try {
      return await assertManagedPluginActive(tx, server.installId, actor);
    } catch (error) {
      if (error instanceof PluginInstallInactiveError)
        throw new ORPCError("CONFLICT", { message: "This plugin is no longer installed." });
      throw error;
    }
  }

  function authenticatedActor(context: {
    actor: Actor | null;
    sessionAuthenticated?: boolean;
  }): Actor {
    if (context.actor) return context.actor;
    if (context.sessionAuthenticated)
      throw new ORPCError("FORBIDDEN", { data: { reason: "space_forbidden" } });
    throw new ORPCError("UNAUTHORIZED");
  }
  const authed = os.use(async ({ context, next }) => {
    const actor = authenticatedActor(context);
    return asTenant(actor, () => next({ context: { ...context, actor } }));
  });
  const transferProtocol = os.use(({ next }) =>
    runAsSystem("deployment transfer RPC", () => next()),
  );

  const newWork = authed.use(async ({ context, next }) => {
    await deps.billing?.assertAccess(context.actor);
    return next();
  });

  async function routineTestTarget(actor: Actor, routineId: string) {
    const routine = await deps.prisma.routine.findFirst({
      where: {
        id: routineId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
    });
    if (!routine) throw new IsolationError();
    const bot = await repos.getBot(actor, routine.botId);
    if (!bot.thread) throw new IsolationError();
    const threadId = routine.groupScoped ? routine.threadId : bot.thread.id;
    if (!threadId) throw new IsolationError("The original conversation is no longer available.");
    return { routineId: routine.id, botId: bot.id, threadId, groupScoped: routine.groupScoped };
  }

  async function createRoutineTestRun(
    tx: Prisma.TransactionClient,
    actor: Actor,
    { routineId, botId, threadId, groupScoped }: Awaited<ReturnType<typeof routineTestTarget>>,
    skillRecords: Awaited<ReturnType<typeof agentSkills.listWithContent>>,
    nonce?: string,
  ) {
    if (groupScoped && !(await lockActiveRoutineGroup(tx, { ...actor, botId, threadId }))) {
      throw new IsolationError("The original conversation is no longer available.");
    }
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM routines
      WHERE id=${routineId} AND "userId"=${actor.userId}
        AND "spaceId"=${actor.spaceId} AND "botId"=${botId} FOR UPDATE`;
    if (locked.length !== 1) throw new IsolationError();
    if (nonce) {
      const existing = await tx.run.findFirst({
        where: { threadId, clientNonce: nonce },
        select: { id: true, status: true },
      });
      if (existing) return existing;
    }
    const current = await tx.routine.findUnique({
      where: { id: routineId },
      select: {
        prompt: true,
        authorizedInstructions: true,
        authorizedSites: true,
        modelProvider: true,
        modelId: true,
        modelCredentialId: true,
        thinkingLevel: true,
      },
    });
    if (!current) throw new IsolationError();
    if (current.modelProvider && current.modelId && current.modelCredentialId) {
      const credential = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM user_model_credentials
        WHERE id=${current.modelCredentialId} AND "userId"=${actor.userId}
          AND provider=${current.modelProvider} FOR KEY SHARE`;
      if (credential.length !== 1) throw new IsolationError("Model connection is unavailable.");
    }
    const nativeTriggers = await listNativeRoutineTriggers(tx, actor, routineId);
    const connectionIds = [...new Set(nativeTriggers.map((trigger) => trigger.connectionId))];
    const task = await tx.task.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        userId: actor.userId,
        prompt: expandSkillReferencesInPrompt(current.prompt, skillRecords),
        routineInstructions: current.authorizedInstructions ?? null,
        routineSites: current.authorizedSites,
        status: "queued",
        connectionIds,
      },
    });
    const created = await tx.run.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        threadId,
        taskId: task.id,
        userId: actor.userId,
        status: "queued",
        trigger: "routine",
        routineId,
        ...routineRunModelPin(current),
        clientNonce: nonce,
      },
      select: { id: true, status: true },
    });
    await tx.routine.updateMany({
      where: { id: routineId },
      data: { latestRunId: created.id, autoCompletedRunId: null },
    });
    return created;
  }

  async function sendComposerMessage(
    actor: Actor,
    input: Parameters<typeof sendThreadMessage>[3] & { botId?: string; groupId?: string },
    prepareRoutines?: Parameters<typeof sendThreadMessage>[0]["prepareRoutines"],
  ) {
    const policy = deps.env.platformModelAllowlist;
    const restricted = policy === "owner_only" || Boolean(policy?.length);
    if (!restricted && (await modelSetup(deps, actor)).needsModel)
      throw new ORPCError("BAD_REQUEST", { message: "Connect a model to start a run." });
    const target = await resolveThreadTarget(deps.prisma, actor, input);
    if (target.kind === "bot") {
      await assertTeachingSendAllowed(deps.prisma, actor.spaceId, target.botId);
    }
    return sendThreadMessage(
      {
        ...deps,
        imageAdmission,
        prepareRoutines,
        beforeSend: restricted
          ? () => requireTargetModelAccess(deps, actor, target, input)
          : undefined,
      },
      actor,
      target,
      input,
    );
  }

  const boardEnabled = os
    .use(async ({ next }) => {
      if (!deps.env?.ticketBoardEnabled) throw new ORPCError("NOT_FOUND");
      return next();
    })
    .use(async ({ context, next }) => {
      const actor = authenticatedActor(context);
      return asTenant(actor, () => next({ context: { ...context, actor } }));
    });
  const ticketDeps = {
    prisma: deps.prisma,
    ticketBoardEnabled: deps.env?.ticketBoardEnabled,
    onTicketChange: deps.ticketChanges,
  };

  return os.router({
    aiConsent: {
      status: authed.aiConsent.status.handler(({ context, input }) =>
        aiConsentStatus(deps, context.actor, input),
      ),
      allow: authed.aiConsent.allow.handler(({ context, input }) =>
        allowAiConsent(deps, context.actor, input),
      ),
      revoke: authed.aiConsent.revoke.handler(async ({ context, input }) => {
        await deps.prisma.aiDataConsent.deleteMany({
          where: {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            recipientKey: input.key ?? undefined,
          },
        });
        return aiConsentStatus(deps, context.actor);
      }),
    },
    health: os.health.handler(async () => ({ ok: true as const, version: "0.1.0" })),
    me: authed.me.handler(async ({ context }): Promise<Me> => meDto(deps, context.actor)),
    billing: {
      status: authed.billing.status.handler(async ({ context, input }) =>
        requireBilling(deps).status(context.actor, input),
      ),
      checkout: authed.billing.checkout.handler(async ({ context }) =>
        requireBilling(deps).checkout(context.actor),
      ),
      portal: authed.billing.portal.handler(async ({ context }) =>
        requireBilling(deps).portal(context.actor),
      ),
    },
    preferences: {
      readAloud: authed.preferences.readAloud.handler(({ context }) =>
        readAloudSettings(deps.prisma, context.actor),
      ),
      readAloudForBot: authed.preferences.readAloudForBot.handler(({ context, input }) =>
        readAloudForBot(deps.prisma, context.actor, input.botId, input.previewSpaceDefault),
      ),
      updateReadAloud: authed.preferences.updateReadAloud.handler(({ context, input }) =>
        updateReadAloud(deps.prisma, context.actor, input),
      ),
      adoptTimezone: authed.preferences.adoptTimezone.handler(
        async ({ context, input }): Promise<Me> => {
          await deps.prisma.user.updateMany({
            where: { id: context.actor.userId, timezone: null },
            data: { timezone: input.timezone },
          });
          return meDto(deps, context.actor);
        },
      ),
      update: authed.preferences.update.handler(async ({ context, input }): Promise<Me> => {
        await deps.prisma.user.update({
          where: { id: context.actor.userId },
          data: { avatarStyle: input.avatarStyle, timezone: input.timezone },
        });
        return meDto(deps, context.actor);
      }),
    },
    spaces: {
      list: authed.spaces.list.handler(async ({ context }) =>
        spaceNavigationDto(deps, context.actor, repos, groupRepos),
      ),
      create: authed.spaces.create.handler(({ context, input }) =>
        runAsSystem("create a Space for its member", async () => {
          let space: { id: string; name: string };
          try {
            space = await createSpaceForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof SpaceLimitError || error instanceof InvalidSpaceNameError) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            throw error;
          }
          return {
            id: space.id,
            name: space.name,
            isDefault: false,
            hasContent: false,
            canRename: true,
            canDelete: true,
            allowBotCollaboration: true,
            collaborationRevision: 0,
            canManageCollaboration: true,
            bots: [],
            groups: [],
            externalConversations: [],
            botSections: [],
          };
        }),
      ),
      update: authed.spaces.update.handler(({ context, input }) =>
        runAsSystem("update collaboration policy for verified Space memberships", async () => {
          // Policy changes are a person/session setting, never an agent tool capability.
          if (!context.sessionId) throw new ORPCError("FORBIDDEN");
          try {
            const committed = await updateSpaceCollaborationForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              ...input,
            });
            for (const notice of committed.notices)
              await deps.events.notify(notice.threadId, notice.seq).catch(() => undefined);
            return committed.policy;
          } catch (error) {
            if (error instanceof CannotChangeCollaborationError)
              throw new ORPCError("FORBIDDEN", { message: error.message });
            if (error instanceof SpaceNotFoundError)
              throw new ORPCError("NOT_FOUND", { message: error.message });
            if (
              error instanceof CollaborationRevisionConflictError ||
              error instanceof SpaceDeletionInProgressError
            )
              throw new ORPCError("CONFLICT", { message: error.message });
            throw error;
          }
        }),
      ),
      rename: authed.spaces.rename.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          try {
            return await renameSpaceForMember(deps.prisma, {
              currentSpaceId: context.actor.spaceId,
              userId: context.actor.userId,
              spaceId: input.spaceId,
              name: input.name,
            });
          } catch (error) {
            if (error instanceof SpaceNotFoundError) {
              throw new ORPCError("NOT_FOUND", { message: error.message });
            }
            if (error instanceof CannotRenameSpaceAsNonOwnerError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            if (error instanceof InvalidSpaceNameError) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            if (error instanceof SpaceDeletionInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            throw error;
          }
        }),
      ),
      remove: authed.spaces.remove.handler(({ context, input }) =>
        asMemberOf(deps.prisma, context.actor, input.spaceId, async () => {
          let claimId: string | null = null;
          let claimActive = false;
          let claimHealthy = true;
          let claimReleasable = false;
          let claimRenewal: ReturnType<typeof setInterval> | null = null;
          const deleteInput = {
            currentSpaceId: context.actor.spaceId,
            userId: context.actor.userId,
            spaceId: input.spaceId,
          };
          try {
            // Claim emptiness before external teardown. Bot and group creation
            // take the same lifecycle lock and reject the Space until deletion
            // finishes or this claim is released.
            const claim = await claimEmptySpaceDeletionForMember(deps.prisma, deleteInput);
            claimId = claim.claimId;
            claimActive = true;
            // A recovered worker can safely finish deletion, but cannot know
            // whether the previous worker still has provider teardown in flight.
            // Keep the Space claimed on failure so content cannot reuse it.
            claimReleasable = !claim.recovered;
            const claimedInput = { ...deleteInput, claimId };
            const assertClaim = async () => {
              if (!claimHealthy) throw new SpaceDeletionInProgressError();
              try {
                const renewed = await renewSpaceDeletionClaim(deps.prisma, claimedInput);
                if (!renewed) {
                  claimHealthy = false;
                  claimReleasable = false;
                  throw new SpaceDeletionInProgressError();
                }
              } catch (error) {
                claimHealthy = false;
                claimReleasable = false;
                throw error;
              }
            };
            claimRenewal = setInterval(() => {
              void assertClaim().catch((renewalError) => {
                if (claimActive) {
                  getLogger().error("space deletion claim renewal failed", renewalError);
                }
              });
            }, SPACE_DELETION_CLAIM_TIMEOUT_MS / 5);
            const adapterContext = connectionContext(
              context.actor,
              "spaces.remove",
              context.signal,
            );
            for (const computer of claim.computers) {
              await assertClaim();
              // Provider errors are ambiguous: teardown may have reached the
              // remote service. From this point, only successful deletion may
              // unblock content creation; a stale recovery must finish it.
              claimReleasable = false;
              let teardownTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  deps.sandbox.destroy(toComputerRef(computer), {
                    ...adapterContext,
                    botId: computer.homeKey,
                  }),
                  new Promise<never>((_, reject) => {
                    teardownTimer = setTimeout(() => {
                      // Stop renewal so the claim goes stale and a later
                      // worker can recover; never release after teardown
                      // started, since the hung destroy may still complete.
                      claimHealthy = false;
                      claimReleasable = false;
                      reject(new Error("Space sandbox teardown timed out"));
                    }, spaceTeardownTimeoutMs());
                  }),
                ]);
              } finally {
                if (teardownTimer !== undefined) clearTimeout(teardownTimer);
              }
              // Never clear a provider handle after this worker loses its claim.
              await assertClaim();
              await deps.prisma.computer.updateMany({
                where: {
                  spaceId: input.spaceId,
                  homeKey: computer.homeKey,
                  providerRef: computer.providerRef,
                  space: { deletionClaimId: claimId },
                },
                data: {
                  state: "stopped",
                  providerRef: null,
                  runningSince: null,
                  runningObservedAt: null,
                  suspensionReason: null,
                },
              });
            }
            await assertClaim();
            claimActive = false;
            if (claimRenewal) {
              clearInterval(claimRenewal);
              claimRenewal = null;
            }
            const fallback = await deleteEmptySpaceForMember(deps.prisma, claimedInput);
            return { ok: true as const, activeSpaceId: fallback.id };
          } catch (error) {
            if (context.signal?.aborted) claimReleasable = false;
            if (claimId && claimReleasable) {
              await releaseSpaceDeletionClaim(deps.prisma, { ...deleteInput, claimId }).catch(
                (releaseError) => {
                  getLogger().error("space deletion claim release failed", releaseError);
                },
              );
            }
            if (error instanceof SpaceNotFoundError) {
              throw new ORPCError("NOT_FOUND", { message: error.message });
            }
            if (error instanceof CannotDeleteSpaceAsNonOwnerError) {
              throw new ORPCError("FORBIDDEN", { message: error.message });
            }
            if (error instanceof SpaceDeletionInProgressError) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            if (
              error instanceof CannotDeleteDefaultSpaceError ||
              error instanceof CannotDeleteLastSpaceError ||
              error instanceof SpaceNotEmptyError
            ) {
              throw new ORPCError("BAD_REQUEST", { message: error.message });
            }
            throw error;
          } finally {
            claimActive = false;
            if (claimRenewal) clearInterval(claimRenewal);
          }
        }),
      ),
    },
    bootstrap: authed.bootstrap.handler(async ({ context, input }) => {
      const actor = context.actor;
      const [me, navigation, archivedBots, archivedGroups] = await Promise.all([
        meDto(deps, actor),
        spaceNavigationDto(deps, actor, repos, groupRepos),
        repos.listBots(actor, { archived: true }),
        groupRepos.listGroups(actor, { archived: true }),
      ]);
      const { bots, groups, botSections } = navigation.current;
      const active = bots.find((bot) => bot.id === input.botId) ?? bots[0];
      const [thread, routines] = active
        ? await Promise.all([
            resolveThreadTarget(deps.prisma, actor, { botId: active.id }).then((target) =>
              threadSnapshot(deps, target),
            ),
            listRoutinesDto(deps, actor, active.id),
          ])
        : [null, []];
      return {
        me,
        bots,
        groups,
        botSections,
        archivedBots,
        archivedGroups,
        thread: thread
          ? projectThreadPageFallbacks(thread, context.supportsWebsiteLoginCard)
          : null,
        routines,
        spaces: navigation.spaces,
      };
    }),
    deployment: {
      get: authed.deployment.get.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return deploymentDto(deps.prisma, deps.env.sandboxProvider);
      }),
      update: authed.deployment.update.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (input.computerHost === "this-mac" && deps.env.sandboxProvider !== "docker") {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "This Mac mode is only available when SANDBOX_PROVIDER=docker on a personal local app.",
          });
        }
        await runAsSystem("update deployment settings for the verified owner", () =>
          deps.prisma.deploymentSettings.upsert({
            where: { id: "default" },
            create: {
              id: "default",
              ownerUserId: context.actor.userId,
              signupsEnabled: input.signupsEnabled ?? true,
              signupAllowlist: (input.signupAllowlist ?? []).join(","),
              signupPolicyInitialized: true,
              computerHost: input.computerHost ?? undefined,
            },
            update: {
              ...(input.signupsEnabled === undefined
                ? {}
                : { signupsEnabled: input.signupsEnabled }),
              ...(input.signupAllowlist
                ? { signupAllowlist: input.signupAllowlist.join(",") }
                : {}),
              ...(input.signupsEnabled === undefined && input.signupAllowlist === undefined
                ? {}
                : { signupPolicyInitialized: true }),
              ...(input.computerHost === undefined ? {} : { computerHost: input.computerHost }),
            },
          }),
        );
        return deploymentDto(deps.prisma, deps.env.sandboxProvider);
      }),
    },
    updater: {
      status: authed.updater.status.handler(async ({ context }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        return readServerUpdateStatus(updaterConfig(deps));
      }),
      check: authed.updater.check.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await checkServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          mapUpdaterError(error);
        }
      }),
      apply: authed.updater.apply.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        try {
          return await applyServerUpdate(updaterConfig(deps), input);
        } catch (error) {
          mapUpdaterError(error);
        }
      }),
    },
    models: {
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
      updateDefaults: authed.models.updateDefaults.handler(async ({ context, input }) =>
        updateModelDefaults(deps.prisma, context.actor, input),
      ),
      list: authed.models.list.handler(async ({ context }) => {
        const auth = await modelCredentialAuthKindsForSpace(
          deps.prisma,
          deps.secrets,
          context.actor,
        );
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
        if (inferenceProbesEnabled) return catalog;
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
            const ciphertext = ciphertextById.get(row.secretId);
            if (!ciphertext) return { credential: modelCredentialDto(selected) };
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
              return { credential: modelCredentialDto(selected) };
            }
            if (!input?.includeProviderCatalog || signal?.aborted) return { credential };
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
                const directory = codexConnectionDirectory(
                  codexDirectory.models,
                  credential.modelId,
                  inferenceProbesEnabled,
                );
                return {
                  ...credential,
                  ...(directory.models.length ? { connectionCatalogModels: directory.models } : {}),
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
                ? readChatGPTPlanModels(secret.credential).find(
                    (model) => model.id === input.modelId,
                  )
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
      connect: authed.models.connect.handler(async ({ context, input }) => {
        if (input.provider === CHATGPT_PLAN_PROVIDER_ID) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Connect ChatGPT through Continue with ChatGPT.",
          });
        }
        const compatible = input.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
        const requested = usableModelId(input.modelId);
        const catalogCandidate =
          requested && dynamicProviderCatalogModel(input.provider, requested)
            ? requested
            : undefined;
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
            : await findNewestUserModelCredential(
                deps.prisma,
                context.actor.userId,
                input.provider,
              );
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
          const prepared =
            confirmNewModel && auth ? { ...auth, catalogModelId: input.modelId } : auth;
          await withSerializableRetry(() =>
            deps.prisma.$transaction(
              async (tx) => {
                await lockSpaceModelSelection(tx, context.actor, "write");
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
                );
                if (
                  !checked ||
                  checked.credential.secretId !== prepared?.secretId ||
                  checked.ciphertext !== prepared?.ciphertext
                )
                  throw new ORPCError("CONFLICT", {
                    message: "Model connection changed. Reload and try again.",
                  });
                let thinkingLevel =
                  input.thinkingLevel === undefined
                    ? checked.credential.defaultModel === input.modelId
                      ? checked.credential.thinkingLevel
                      : null
                    : input.thinkingLevel;
                if (thinkingLevel) {
                  const allowed =
                    input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
                      ? compatibleThinkingLevels(
                          checked.credential,
                          checked.plaintext,
                          input.modelId,
                        ).allowed
                      : (prepared?.catalogThinkingLevels ??
                        listPiCatalog().find(
                          (entry) =>
                            entry.provider === input.provider && entry.id === input.modelId,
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
                if (confirmNewModel) {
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
              },
              { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
            ),
          );
        } catch (error) {
          if (error instanceof SecretStoreUnavailableError)
            throw new ORPCError("SERVICE_UNAVAILABLE", { cause: error });
          throw error;
        }
        return { ok: true as const };
      }),
      disconnect: authed.models.disconnect.handler(async ({ context, input }) => {
        if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID && !input.credentialId)
          throw new ORPCError("BAD_REQUEST", { message: "Choose a model connection." });
        const slot = { userId: context.actor.userId, provider: input.provider };
        let prepared:
          | Awaited<ReturnType<typeof deps.prisma.userModelCredential.findMany>>
          | undefined;
        let removedIds: string[] = [];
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
              references.filter((reference) => reference.kind !== "space-default"),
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
          const removed = await tx.userModelCredential.deleteMany({
            where: { userId: context.actor.userId, id: { in: ids } },
          });
          // Only attribute a bulk deletion to known IDs when its receipt covers the full set.
          removedIds = removed.count === ids.length ? ids : [];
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
    },
    bots: {
      list: authed.bots.list.handler(async ({ context }) => repos.listBots(context.actor)),
      listArchived: authed.bots.listArchived.handler(async ({ context }) =>
        repos.listBots(context.actor, { archived: true }),
      ),
      get: authed.bots.get.handler(async ({ context, input }) => {
        const found = (await repos.listBots(context.actor)).find((bot) => bot.id === input.botId);
        if (!found) throw new IsolationError();
        return found;
      }),
      create: newWork.bots.create.handler(async ({ context, input }) => {
        let bot: Bot;
        try {
          bot = await repos.createBot(context.actor, {
            ...input,
            ...normalizeCreateBotProfile(input),
          });
        } catch (error) {
          if (error instanceof ComputerLimitError && isBotCreationSpawnKey(input.spawnKey))
            throw new ORPCError("BAD_REQUEST", {
              message: error.message,
              data: { reason: BOT_CREATION_NOT_WRITTEN_REASON },
            });
          throw mapSpaceLifecycleError(error);
        }
        await enqueueBotIntroRun(deps, context.actor, bot).catch((error) => {
          getLogger().error("bot intro run enqueue", error);
        });
        return bot;
      }),
      duplicate: newWork.bots.duplicate.handler(async ({ context, input }) => {
        const source = await repos.getBot(context.actor, input.botId);
        const preparedSource = await prepareExistingModelAuth(
          deps,
          context.actor,
          source,
          codexCatalog,
        );
        const duplicate = await repos
          .createBot(context.actor, {
            name: duplicateBotName(source.name),
            title: source.title,
            description: source.description,
            instructions: source.instructions,
            notifyOnFinish: source.notifyOnFinish,
            color: source.color,
            computerMode: source.computer?.scope === "dedicated" ? "dedicated" : "team",
            modelProvider: source.modelProvider,
            modelId: source.modelId,
            modelCredentialId: source.modelCredentialId,
            thinkingLevel: source.thinkingLevel,
            validateModel: async (tx, binding) => {
              const credential = await tx.userModelCredential.findFirst({
                where: {
                  id: binding.modelCredentialId,
                  userId: context.actor.userId,
                  provider: binding.modelProvider,
                },
                select: { connectionRevision: true },
              });
              await validateModelBinding(
                tx,
                deps.secrets,
                context.actor,
                {
                  ...binding,
                  expectedRevision: credential?.connectionRevision,
                },
                preparedSource,
              );
            },
            disabledBuiltinTools: source.disabledBuiltinTools,
          })
          .catch((error: unknown) => {
            throw mapSpaceLifecycleError(error);
          });
        return duplicate;
      }),
      reorder: authed.bots.reorder.handler(async ({ context, input }) => {
        await repos.reorderBots(context.actor, input.botIds);
        return { ok: true as const };
      }),
      settingsHistory: authed.bots.settingsHistory.handler(async ({ context, input }) =>
        effectiveBotSettingsHistory(
          deps,
          context.actor,
          await getOwnedBotSettings(deps.prisma, context.actor, input.botId),
          codexCatalog,
        ),
      ),
      undoSettings: authed.bots.undoSettings.handler(async ({ context, input }) => {
        const actor = context.actor;
        const bot = await getOwnedBotSettings(deps.prisma, actor, input.botId);
        if (!bot.thread) throw new IsolationError();
        const versions = botSettingsVersions(bot);
        const replay = versions.some((version) => version.undo?.clientNonce === input.clientNonce);
        const version = replay ? undefined : versions.find(({ id }) => id === input.versionId);
        const previous = version?.before;
        const target = previous && {
          modelProvider:
            previous.modelProvider === undefined ? bot.modelProvider : previous.modelProvider,
          modelId: previous.modelId === undefined ? bot.modelId : previous.modelId,
          modelCredentialId:
            previous.modelCredentialId === undefined
              ? bot.modelCredentialId
              : previous.modelCredentialId,
        };
        const model =
          target?.modelProvider && (previous?.modelProvider || previous?.thinkingLevel)
            ? await prepareExistingModelAuth(deps, actor, target, codexCatalog).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE") return null;
                throw error;
              })
            : undefined;
        const voice = previous?.voiceId ? await loadDefaultVoiceCredential(deps, actor) : undefined;
        const inherited =
          !target?.modelProvider && previous?.thinkingLevel
            ? (await findEffectiveModelDefault(deps.prisma, actor)).credential
            : null;
        const inheritedModel =
          inherited?.provider === CHATGPT_OAUTH_PROVIDER &&
          inherited.defaultModel &&
          !isCatalogModelChoice(inherited.provider, inherited.defaultModel)
            ? await prepareExistingModelAuth(
                deps,
                actor,
                {
                  modelProvider: inherited.provider,
                  modelId: inherited.defaultModel,
                  modelCredentialId: inherited.id,
                },
                codexCatalog,
              ).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE") return null;
                throw error;
              })
            : undefined;
        const restoreVoiceId = previous?.voiceId === undefined ? bot.voiceId : previous.voiceId;
        const availableVoice =
          voice &&
          (await createVoiceProvider(voice.cred.provider)
            .listVoices(voice.apiKey, voiceContext(actor, context.signal))
            .then((choices) =>
              choices.some(({ id }) => id === (restoreVoiceId ?? voice.cred.voiceId)),
            )
            .catch(() => false));
        const result = await undoBotSettings({
          prisma: deps.prisma,
          actor,
          threadId: bot.thread.id,
          request: input,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          validate: async (tx, patch) => {
            if (target?.modelProvider && (patch.modelProvider || patch.thinkingLevel)) {
              if (!model || !target.modelCredentialId) return false;
              await tx.$queryRaw`SELECT id FROM user_model_credentials
                WHERE id = ${target.modelCredentialId} AND "userId" = ${actor.userId} FOR SHARE`;
              const checked = await validateModelBinding(
                tx,
                deps.secrets,
                actor,
                { ...target, expectedRevision: model.connectionRevision },
                model,
              ).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE")
                  return undefined;
                throw error;
              });
              if (!checked) return false;
              if (patch.thinkingLevel && target.modelId) {
                const allowed =
                  checked.credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID
                    ? compatibleThinkingLevels(
                        checked.credential,
                        checked.plaintext,
                        target.modelId,
                      ).allowed
                    : (model.catalogThinkingLevels ??
                      listPiCatalog().find(
                        ({ provider, id }) =>
                          provider === target.modelProvider && id === target.modelId,
                      )?.thinkingLevels ?? ["off"]);
                if (!allowed.includes(patch.thinkingLevel)) return false;
              }
            } else if (patch.thinkingLevel) {
              if (inheritedModel) await lockSpaceModelSelection(tx, actor, "read");
              const defaultConnection = (await findEffectiveModelDefault(tx, actor)).credential;
              if (defaultConnection) {
                const [locked] = await tx.$queryRaw<{ id: string }[]>`
                  SELECT id FROM user_model_credentials WHERE id = ${defaultConnection.id}
                    AND "userId" = ${actor.userId}
                    AND "connectionRevision" = ${defaultConnection.connectionRevision} FOR SHARE`;
                if (!locked) return false;
              }
              const provider = defaultConnection?.provider ?? deps.env.defaultProvider;
              const id = defaultConnection
                ? (defaultConnection.defaultModel ??
                  defaultCatalogModelId(defaultConnection.provider))
                : deps.env.defaultModel;
              if (!id) return false;
              if (provider === CHATGPT_OAUTH_PROVIDER && !isCatalogModelChoice(provider, id)) {
                if (
                  !inheritedModel?.catalogThinkingLevels?.includes(patch.thinkingLevel) ||
                  !defaultConnection ||
                  inheritedModel.catalogModelId !== id ||
                  inheritedModel.modelCredentialId !== defaultConnection.id ||
                  inheritedModel.connectionRevision !== defaultConnection.connectionRevision
                )
                  return false;
                const secret = await tx.secret.findFirst({
                  where: {
                    id: defaultConnection.secretId,
                    userId: actor.userId,
                    spaceId: null,
                    ciphertext: inheritedModel.ciphertext,
                  },
                  select: { id: true },
                });
                if (!secret || inheritedModel.secretId !== defaultConnection.secretId) return false;
              } else if (provider === OPENAI_COMPATIBLE_PROVIDER_ID && defaultConnection) {
                const loaded = await loadStoredModelSecret(
                  tx,
                  deps.secrets,
                  actor.userId,
                  defaultConnection.secretId,
                );
                if (
                  loaded.status !== "loaded" ||
                  !compatibleThinkingLevels(
                    defaultConnection,
                    loaded.plaintext,
                    id,
                  ).allowed.includes(patch.thinkingLevel)
                )
                  return false;
              } else if (
                !(
                  listPiCatalog().find((entry) => entry.provider === provider && entry.id === id)
                    ?.thinkingLevels ?? ["off"]
                ).includes(patch.thinkingLevel)
              )
                return false;
            }
            if (patch.voiceId) {
              const currentVoice =
                voice && (await lockDefaultVoiceCredential(tx, actor, voice.cred.id));
              if (
                !voice ||
                !availableVoice ||
                currentVoice?.id !== voice.cred.id ||
                currentVoice.updatedAt.getTime() !== voice.cred.updatedAt.getTime() ||
                currentVoice.voiceId !== voice.cred.voiceId
              )
                return false;
            }
            return true;
          },
        });
        if (result.status === "updated") return result;
        return {
          ...result,
          history: await effectiveBotSettingsHistory(
            deps,
            actor,
            await getOwnedBotSettings(deps.prisma, actor, input.botId),
            codexCatalog,
          ),
        };
      }),
      update: authed.bots.update.handler(async ({ context, input }) => {
        const existing = await repos.getBot(context.actor, input.botId);
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const settingModel =
          input.modelProvider !== undefined ||
          input.modelId !== undefined ||
          input.modelCredentialId !== undefined;
        const preparedAuth = settingModel
          ? await prepareBoundModelAuth(
              deps,
              context.actor,
              input,
              codexCatalog,
              (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
            )
          : input.thinkingLevel
            ? await prepareExistingModelAuth(deps, context.actor, existing, codexCatalog)
            : undefined;
        const thinkingLevel = input.thinkingLevel;
        const defaultCredential =
          thinkingLevel && (settingModel ? !input.modelProvider : !existing.modelProvider)
            ? (await findEffectiveModelDefault(deps.prisma, context.actor)).credential
            : null;
        const preparedDefault = defaultCredential?.defaultModel
          ? await prepareExistingModelAuth(
              deps,
              context.actor,
              {
                modelProvider: defaultCredential.provider,
                modelId: defaultCredential.defaultModel,
                modelCredentialId: defaultCredential.id,
              },
              codexCatalog,
            )
          : undefined;
        const defaultChoice = thinkingLevel ? await meDto(deps, context.actor) : undefined;
        const validate =
          settingModel || thinkingLevel
            ? async (tx: Prisma.TransactionClient) => {
                const current = await tx.bot.findFirst({
                  where: {
                    id: existing.id,
                    userId: context.actor.userId,
                    spaceId: context.actor.spaceId,
                  },
                });
                if (!current) throw new IsolationError();
                const binding = settingModel
                  ? input
                  : {
                      modelProvider: current.modelProvider,
                      modelId: current.modelId,
                      modelCredentialId: current.modelCredentialId,
                      expectedRevision: input.expectedRevision,
                    };
                if (!settingModel && binding.modelCredentialId) {
                  const credential = await tx.userModelCredential.findFirst({
                    where: { id: binding.modelCredentialId, userId: context.actor.userId },
                    select: { connectionRevision: true },
                  });
                  binding.expectedRevision ??= credential?.connectionRevision;
                }
                const checked = await validateModelBinding(
                  tx,
                  deps.secrets,
                  context.actor,
                  binding,
                  preparedAuth,
                );
                assertPreparedModelAuth(checked, preparedAuth);
                if (thinkingLevel) {
                  if (!checked && defaultCredential?.provider === CHATGPT_OAUTH_PROVIDER)
                    await lockSpaceModelSelection(tx, context.actor, "read");
                  const selected =
                    checked?.credential ??
                    (await findEffectiveModelDefault(tx, context.actor)).credential;
                  let provider = binding.modelProvider ?? selected?.provider;
                  let modelId = binding.modelId ?? selected?.defaultModel;
                  if (!provider || !modelId) {
                    provider = defaultChoice?.defaultProvider ?? undefined;
                    modelId = defaultChoice?.defaultModel ?? undefined;
                  }
                  const prepared = checked ? preparedAuth : preparedDefault;
                  const directoryModel =
                    provider === CHATGPT_OAUTH_PROVIDER &&
                    modelId &&
                    !isCatalogModelChoice(provider, modelId);
                  if (
                    (directoryModel && !prepared?.catalogThinkingLevels) ||
                    (prepared?.catalogThinkingLevels &&
                      (prepared.catalogModelId !== modelId ||
                        prepared.modelCredentialId !== selected?.id ||
                        prepared.connectionRevision !== selected?.connectionRevision))
                  )
                    throw new ORPCError("CONFLICT", {
                      message: "Model selection changed. Reload and try again.",
                    });
                  let allowed: string[] | undefined =
                    prepared?.catalogThinkingLevels ??
                    listPiCatalog().find(
                      (entry) => entry.provider === provider && entry.id === modelId,
                    )?.thinkingLevels;
                  if (
                    selected &&
                    modelId &&
                    (provider === OPENAI_COMPATIBLE_PROVIDER_ID || prepared?.catalogThinkingLevels)
                  ) {
                    const loaded =
                      checked ??
                      (await validateModelBinding(
                        tx,
                        deps.secrets,
                        context.actor,
                        {
                          modelProvider: selected.provider,
                          modelId,
                          modelCredentialId: selected.id,
                          expectedRevision: selected.connectionRevision,
                        },
                        prepared,
                      ));
                    if (loaded && provider === OPENAI_COMPATIBLE_PROVIDER_ID)
                      allowed = compatibleThinkingLevels(
                        selected,
                        loaded.plaintext,
                        modelId,
                      ).allowed;
                  }
                  if (allowed && !allowed.includes(thinkingLevel))
                    throw new ORPCError("BAD_REQUEST", {
                      message: `Thinking level must be one of: ${allowed.join(", ")}`,
                    });
                }
              }
            : undefined;
        if (!existing.thread) throw new IsolationError();
        await commitBotUpdate({
          prisma: deps.prisma,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          spaceId: context.actor.spaceId,
          threadId: existing.thread.id,
          botId: input.botId,
          expectedInstructions: input.expectedInstructions,
          expectedReadAloudRevision: input.expectedReadAloudRevision,
          settingsOwnerId: context.actor.userId,
          emitBotUpdated: botProfileChanged(input),
          // A Space default may commit while this write waits for its selection lock.
          // Read it after the lock, alongside the guarded current Bot and credential.
          isolationLevel: preparedDefault?.catalogThinkingLevels ? "ReadCommitted" : undefined,
          validate,
          data: {
            name: input.name,
            title: input.title,
            description: input.description,
            instructions: input.instructions,
            notifyOnFinish: input.notifyOnFinish,
            color: input.color,
            pinned: input.pinned,
            memoryScope: input.memoryScope,
            sectionId: input.sectionId,
            voiceId: input.voiceId,
            autoSpeak: input.autoSpeakInherited ? false : input.autoSpeak,
            autoSpeakInherited:
              input.autoSpeakInherited ?? (input.autoSpeak !== undefined ? false : undefined),
            ...(input.modelProvider !== undefined
              ? {
                  modelProvider: input.modelProvider,
                  modelId: input.modelId ?? null,
                  modelCredentialId: input.modelCredentialId ?? null,
                }
              : {}),
            ...(input.thinkingLevel !== undefined ? { thinkingLevel } : {}),
            ...(input.teamChatAmbientEnabled !== undefined
              ? { teamChatAmbientEnabled: input.teamChatAmbientEnabled }
              : {}),
            ...(input.teamChatRules !== undefined ? { teamChatRules: input.teamChatRules } : {}),
            ...(input.disabledBuiltinTools !== undefined
              ? { disabledBuiltinTools: input.disabledBuiltinTools }
              : {}),
          },
        }).catch((error: unknown) => {
          if (error instanceof BotReadAloudConflictError)
            throw new ORPCError("CONFLICT", {
              message: "Read-aloud settings changed. Refresh and try again.",
              data: { reason: "read_aloud_changed" },
            });
          if (error instanceof BotInstructionsConflictError)
            throw new ORPCError("CONFLICT", {
              message: "Instructions changed. Refresh and try again.",
              data: { reason: BOT_INSTRUCTIONS_CONFLICT_REASON },
            });
          throw error;
        });
        const bots = await repos.listBots(context.actor);
        const bot = bots.find((b) => b.id === input.botId);
        if (!bot) throw new IsolationError();
        return bot;
      }),
      setComputer: authed.bots.setComputer.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const currentMode = bot.computer.scope === "dedicated" ? "dedicated" : "team";
        if (currentMode === input.mode) {
          try {
            return await repos.setBotComputer(context.actor, bot.id, input.mode);
          } catch (error) {
            throw mapSpaceLifecycleError(error);
          }
        }
        const claimed = await deps.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM computers WHERE id = ${bot.computerId} FOR UPDATE`;
          return tx.bot.updateMany({
            where: { id: bot.id, computerSwitching: false, computer: { maintenanceId: null } },
            data: { computerSwitching: true },
          });
        });
        if (claimed.count !== 1) throw new ORPCError("CONFLICT");
        try {
          const active = await deps.prisma.run.findFirst({
            where: { botId: bot.id, status: { in: [...COMPUTER_ACTIVE_RUN_STATUSES] } },
            select: { id: true },
          });
          if (active) {
            throw new ORPCError("BAD_REQUEST", { message: "Stop the bot first" });
          }
          if (bot.computer.controlBotId === bot.id && hasActiveComputerControl(bot.computer)) {
            throw new ORPCError("BAD_REQUEST", { message: "Release the computer first" });
          }
          if (bot.computer.scope === "dedicated" && bot.computer.providerRef) {
            const ctx = computerContext(context.actor, bot.id, "computer.switch");
            const ref = toComputerRef(bot.computer);
            const { now, previous, suspension } = computerSuspensionClaim(bot.computer);
            if (
              previous.stopRequestedAt ||
              ["booting", "suspending", "restoring", "quarantined", "needs_recovery"].includes(
                previous.state,
              )
            ) {
              throw new ComputerCheckpointChangedError();
            }
            const needsStop =
              previous.state === "running" ||
              (previous.state === "error" && previous.restorePending);
            let claimedStop = false;
            let stopStarted = false;
            let gone = false;
            let damaged = false;
            try {
              if (needsStop) {
                const claimed = await deps.prisma.computer.updateMany({
                  where: {
                    ...previous,
                    executionLeases: { none: { expiresAt: { gt: now } } },
                  },
                  data: { state: suspension.state, updatedAt: suspension.updatedAt },
                });
                if (claimed.count !== 1) throw new ComputerCheckpointChangedError();
                claimedStop = true;
                const evidence = await saveComputerBeforeStop(
                  deps,
                  bot.computer,
                  ref,
                  ctx,
                  suspension,
                );
                gone = evidence === "gone";
                damaged = evidence === "damaged";
                if (evidence !== "gone" && evidence !== "stopped") {
                  const result = await requestClaimedComputerStop(
                    deps,
                    { ...suspension, executionLeases: { none: { expiresAt: { gt: new Date() } } } },
                    ref,
                    ctx,
                  );
                  gone = result === "gone";
                  stopStarted = true;
                }
              }
              const stopped = await deps.prisma.computer.updateMany({
                where: claimedStop
                  ? { ...suspension, stopRequestedAt: stopStarted ? { not: null } : null }
                  : previous,
                data: {
                  state: damaged && !gone ? "needs_recovery" : "stopped",
                  ...(bot.computer.runningSince ? { runningSince: null } : {}),
                  ...(bot.computer.runningObservedAt ? { runningObservedAt: null } : {}),
                  ...(bot.computer.suspensionReason ? { suspensionReason: null } : {}),
                  stopRequestedAt: null,
                  ...(gone ? { providerRef: null } : {}),
                  ...(damaged || gone ? { restorePending: true } : {}),
                  ...stoppedComputerControl,
                  executionRunId: null,
                  executionBotId: null,
                  executionLeaseExpiresAt: null,
                },
              });
              if (stopped.count !== 1) throw new ComputerCheckpointChangedError();
              await deps.prisma.computerExecutionLease.deleteMany({
                where: { computerId: bot.computer.id, botId: bot.id },
              });
            } catch (error) {
              if (claimedStop) {
                const uncertain = stopStarted || isSandboxUnsafeStop(error);
                await deps.prisma.computer
                  .updateMany({
                    where: { ...suspension, stopRequestedAt: uncertain ? { not: null } : null },
                    data: uncertain
                      ? { state: "quarantined", stopRequestedAt: null, ...stoppedComputerControl }
                      : { state: previous.state },
                  })
                  .catch(() => undefined);
              }
              throw error;
            }
          }
          return await repos.setBotComputer(context.actor, bot.id, input.mode);
        } catch (error) {
          throw mapComputerCheckpointError(mapSpaceLifecycleError(error));
        } finally {
          await deps.prisma.bot.updateMany({
            where: { id: bot.id },
            data: { computerSwitching: false },
          });
        }
      }),
      archive: authed.bots.archive.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await archiveBot(
          {
            prisma: deps.prisma,
            sandbox: deps.sandbox,
            home: deps.home,
            jobs: deps.jobs,
            artifacts: deps.artifacts,
            dataDir: deps.dataDir,
          },
          bot,
          computerContext(context.actor, bot.id, "archive"),
        );
        return { ok: true as const };
      }),
      restore: authed.bots.restore.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        if (!bot.archivedAt) return { ok: true as const };
        try {
          if (bot.computer) {
            await restoreBotUnderComputerQuota(deps.prisma, {
              userId: context.actor.userId,
              botId: bot.id,
              computerId: bot.computer.id,
            });
          } else {
            await deps.prisma.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
          }
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
        return { ok: true as const };
      }),
      remove: authed.bots.remove.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await destroyBot(
          {
            prisma: deps.prisma,
            sandbox: deps.sandbox,
            home: deps.home,
            jobs: deps.jobs,
            artifacts: deps.artifacts,
            dataDir: deps.dataDir,
          },
          bot,
          {
            operationId: "destroy",
            traceId: "destroy",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: bot.id,
            signal: new AbortController().signal,
          },
          { deleteMemories: input.deleteMemories },
        );
        return { ok: true as const };
      }),
      rotateWebhookSecret: authed.bots.rotateWebhookSecret.handler(async ({ context, input }) => {
        const { actor } = context;
        const bot = await repos.getBot(actor, input.botId);
        const plaintext = randomBytes(32).toString("base64url");
        const stored = await deps.secrets.put(plaintext, {
          operationId: "bots.rotateWebhookSecret",
          traceId: "bots.rotateWebhookSecret",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: context.signal ?? new AbortController().signal,
        });
        const changed = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
          deps.prisma.$transaction(async (tx) => {
            // Use the actual predecessor so concurrent rotations retire each superseded key.
            const [current] = await tx.$queryRaw<Array<{ webhookSecretId: string | null }>>`
                SELECT "webhookSecretId" FROM bots
                WHERE id = ${bot.id} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
                  AND "archivedAt" IS NULL FOR NO KEY UPDATE`;
            if (!current) throw new IsolationError();
            await tx.secret.create({
              data: {
                id: stored.id,
                userId: actor.userId,
                spaceId: actor.spaceId,
                kind: "webhook",
                ciphertext: stored.ciphertext,
              },
            });
            const { updatedAt } = await tx.bot.update({
              where: { id: bot.id },
              data: { webhookSecretId: stored.id },
              select: { updatedAt: true },
            });
            if (current.webhookSecretId) {
              await tx.secret.deleteMany({
                where: {
                  id: current.webhookSecretId,
                  spaceId: actor.spaceId,
                  userId: actor.userId,
                  kind: "webhook",
                },
              });
            }
            return { replaced: current.webhookSecretId !== null, updatedAt };
          }),
        );
        await recordCredentialAudit(
          deps.prisma,
          actor,
          { type: "webhook", ids: [bot.id] },
          changed.replaced ? "credential.changed" : "credential.created",
          changed.updatedAt,
        );
        return {
          secret: plaintext,
          path: `/api/v1/bots/${bot.id}/webhook`,
          webhookConfigured: true as const,
        };
      }),
    },
    groups: {
      create: authed.groups.create.handler(async ({ context, input }) => {
        try {
          return await groupRepos.createGroup(context.actor, input);
        } catch (error) {
          if (error instanceof GroupCreationConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw mapSpaceLifecycleError(error);
        }
      }),
      list: authed.groups.list.handler(async ({ context }) => groupRepos.listGroups(context.actor)),
      listArchived: authed.groups.listArchived.handler(async ({ context }) =>
        groupRepos.listGroups(context.actor, { archived: true }),
      ),
      get: authed.groups.get.handler(async ({ context, input }) => {
        const group = await groupRepos.getGroup(context.actor, input.groupId);
        const page = await loadMessagePage(
          deps.prisma,
          group.thread!.id,
          undefined,
          THREAD_MESSAGE_PAGE_SIZE,
        );
        return {
          ...groupRepos.mapGroup(group),
          messages: projectThreadPageFallbacks(page, context.supportsWebsiteLoginCard).messages,
        };
      }),
      duplicate: authed.groups.duplicate.handler(async ({ context, input }) => {
        const source = await groupRepos.getGroup(context.actor, input.groupId);
        try {
          return await groupRepos.createGroup(context.actor, {
            name: duplicateBotName(source.name),
            botIds: source.members.map((member) => member.bot.id),
          });
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
      }),
      update: authed.groups.update.handler(async ({ context, input }) => {
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const updated = await groupRepos.updateGroup(context.actor, input).catch((error) => {
          if (error instanceof GroupMembershipConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        });
        await Promise.all(
          updated.cancelledRunIds.map((runId) =>
            deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
          ),
        );
        return updated.group;
      }),
      archive: authed.groups.archive.handler(async ({ context, input }) => {
        const archived = await groupRepos.archiveGroup(context.actor, input.groupId);
        await stopCancelledGroupRuns(context.actor, archived);
        return { ok: true as const };
      }),
      restore: authed.groups.restore.handler(async ({ context, input }) => {
        await groupRepos.restoreGroup(context.actor, input.groupId);
        return { ok: true as const };
      }),
      remove: authed.groups.remove.handler(async ({ context, input }) => {
        const removed = await groupRepos.removeGroup(context.actor, input.groupId);
        try {
          await Promise.all(
            removed.cancelledRunIds.map((runId) =>
              deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
            ),
          );
          let failure: { error: unknown } | undefined;
          for (const key of removed.teardowns) {
            try {
              await groupRunTeardown.settle(key);
            } catch (error) {
              failure ??= { error };
            }
          }
          if (failure) throw failure.error;
        } finally {
          // The group is already deleted. Sweep the captured objects even if lease teardown fails.
          const cleanup = await Promise.allSettled(
            removed.artifactStorageKeys.map(async (storageKey) =>
              deps.artifacts.remove(
                storageKey,
                computerContext(
                  context.actor,
                  removed.contextBotId,
                  `group-remove:${input.groupId}`,
                ),
              ),
            ),
          );
          for (const result of cleanup) {
            if (result.status === "rejected")
              getLogger().error("group artifact cleanup", result.reason);
          }
        }
        return { ok: true as const };
      }),
    },
    botSections: {
      list: authed.botSections.list.handler(async ({ context }) =>
        repos.listBotSections(context.actor),
      ),
      create: authed.botSections.create.handler(async ({ context, input }) => {
        try {
          return await repos.createBotSection(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      update: authed.botSections.update.handler(async ({ context, input }) => {
        try {
          return await repos.updateBotSection(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      restoreName: authed.botSections.restoreName.handler(async ({ context, input }) => {
        try {
          return await repos.restoreBotSectionName(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      reorder: authed.botSections.reorder.handler(async ({ context, input }) =>
        repos.reorderBotSections(context.actor, input.sectionIds),
      ),
      remove: authed.botSections.remove.handler(async ({ context, input }) =>
        repos.removeBotSection(context.actor, input.sectionId),
      ),
      restore: authed.botSections.restore.handler(async ({ context, input }) =>
        repos.restoreBotSection(context.actor, input),
      ),
    },
    threads: {
      head: authed.threads.head.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return threadHead(deps.prisma, target);
      }),
      get: authed.threads.get.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return projectThreadPageFallbacks(
          await threadSnapshot(deps, target),
          context.supportsWebsiteLoginCard,
        );
      }),
      messages: authed.threads.messages.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          includeArchived: true,
        });
        return projectThreadPageFallbacks(
          await loadMessagePage(
            deps.prisma,
            target.threadId,
            input.before,
            THREAD_MESSAGE_PAGE_SIZE,
            input.around,
            input.includePeerRuns,
            input.includePeerReceipts,
          ),
          context.supportsWebsiteLoginCard,
        );
      }),
      historySources: authed.threads.historySources.handler(({ context, input }) =>
        listHistorySources(deps.prisma, context.actor, input.references),
      ),
      subscribe: authed.threads.subscribe.handler(async function* ({ context, input }) {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const peerRunCache = new Map<string, Promise<boolean>>();
        const backgroundRunCache = new Map<string, Promise<boolean>>();
        const follow = deps.events.follow(
          target.threadId,
          input.cursor,
          context.signal,
          target.kind === "bot"
            ? { spaceId: context.actor.spaceId, botId: target.botId }
            : undefined,
        );
        // A half-open stream looks identical to an idle one, so punctuate silence:
        // the client treats any frame as liveness and reconnects once they stop.
        let pending: Promise<IteratorResult<ProductEvent>> | undefined;
        // Auth ran once when the stream opened. Re-check before delivering more, so a signed-out
        // or revoked session stops within SESSION_RECHECK_MS, or at the next heartbeat when idle.
        let authorizedAt = Date.now();
        const assertStillAuthorized = async () => {
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        };
        try {
          while (!context.signal?.aborted) {
            pending ??= follow.next();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([
              pending,
              new Promise<"silent">((resolve) => {
                timer = setTimeout(() => resolve("silent"), HEARTBEAT_MS);
              }),
            ]).finally(() => clearTimeout(timer));
            if (next === "silent") {
              await assertStillAuthorized();
              // Keep `pending` so the in-flight read stays the next event in order.
              yield {
                id: "heartbeat",
                spaceId: context.actor.spaceId,
                threadId: target.threadId,
                // A bot thread's id is not the bot. Groups have no single bot, so the thread id stands in.
                botId: target.kind === "bot" ? target.botId : target.threadId,
                seq: 0,
                type: "heartbeat",
                createdAt: new Date().toISOString(),
                payload: {},
              };
              continue;
            }
            pending = undefined;
            if (next.done) return;
            const event = next.value;
            // Filtered peer events also restart the heartbeat, so check before skipping them.
            await assertStillAuthorized();
            let sourceRunId = event.runId;
            if (
              !sourceRunId &&
              (event.type === "thread.message.created" ||
                event.type === "thread.message.updated") &&
              typeof event.payload.messageId === "string"
            ) {
              // Approval repaints can outlive their Run; classify without reopening history writes.
              const source = await deps.prisma.message.findFirst({
                where: { id: event.payload.messageId, threadId: target.threadId },
                select: { runId: true },
              });
              sourceRunId = source?.runId ?? undefined;
            }
            if (await isPeerRun(deps.prisma, sourceRunId, peerRunCache)) {
              const visible = projectPeerThreadEvent(event);
              if (!visible) continue;
              yield projectThreadEventPageFallback(visible, context.supportsWebsiteLoginCard);
              continue;
            } else if (await isBackgroundRun(deps.prisma, sourceRunId, backgroundRunCache)) {
              if (!shouldForwardBackgroundThreadEvent(event)) continue;
            }
            yield projectThreadEventPageFallback(event, context.supportsWebsiteLoginCard);
          }
        } finally {
          // Not awaited: closing can queue behind a read that the abort has not landed on yet.
          void follow.return(undefined).catch(() => {});
        }
      }),
      imageInput: authed.threads.imageInput.handler(async ({ context, input }) => {
        const { actor } = context;
        const target =
          "draftGroupBotIds" in input
            ? {
                kind: "draftGroup" as const,
                members: await Promise.all(
                  input.draftGroupBotIds.map(async (id) => {
                    const bot = await repos.getBot(actor, id);
                    return { botId: bot.id, name: bot.name };
                  }),
                ),
              }
            : await resolveThreadTarget(deps.prisma, actor, input);
        return threadImageInputStatus(
          { prisma: deps.prisma, imageAdmission },
          actor,
          target,
          input,
        );
      }),
      send: newWork.threads.send.handler(({ context, input }) =>
        sendComposerMessage(context.actor, input),
      ),
      sendWithRoutines: newWork.threads.sendWithRoutines.handler(({ context, input }) => {
        const { actor } = context;
        return sendComposerMessage(actor, input, async () => {
          const [skillRecords, targets] = await Promise.all([
            agentSkills.listWithContent(actor),
            Promise.all(
              [...new Set(input.routineIds)].sort().map((id) => routineTestTarget(actor, id)),
            ),
          ]);
          return async (tx) => {
            const runs = [];
            for (const target of targets) {
              runs.push(
                await createRoutineTestRun(
                  tx,
                  actor,
                  target,
                  skillRecords,
                  `routine-test:routine-mention:${input.clientNonce}:${target.routineId}`,
                ),
              );
            }
            return runs;
          };
        });
      }),
      react: authed.threads.react.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const result = await reactToThreadMessage(deps, context.actor, target, input);
        if (result.eventSeq != null) {
          await deps.events.notify(target.threadId, result.eventSeq).catch((error) => {
            getLogger().error("thread reaction realtime notification", error);
          });
        }
        return { ok: true as const };
      }),
      stop: authed.threads.stop.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await stopThreadRuns(deps, context.actor, target);
        return { ok: true as const };
      }),
      clear: authed.threads.clear.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const contextBotId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
        if (!contextBotId) throw new IsolationError();
        return clearThreadConversation(
          deps,
          {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: contextBotId,
            ...(target.kind === "group" ? { groupId: target.groupId } : {}),
          },
          computerContext(context.actor, contextBotId, `thread-clear:${target.threadId}`),
        );
      }),
      followUp: newWork.threads.followUp.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind === "bot") {
          await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId);
          const sent = await deps.events.sendUserMessage({
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            userId: context.actor.userId,
            blocks: [{ kind: "text", text: input.text }],
            prompt: input.text,
            trigger: "follow_up",
            clientNonce: input.clientNonce,
          });
          if (sent.taskId && sent.runId) {
            await deps.jobs.enqueue(runContinueJob(sent.runId)).catch((error) => {
              getLogger().error("follow-up enqueue", error);
            });
          }
          return { ok: true as const };
        }
        const committed = await deps.prisma.$transaction(async (tx) => {
          if (input.clientNonce) {
            const existing = await tx.message.findUnique({
              where: {
                threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
              },
            });
            if (existing) return null;
          }
          await lockOwnedGroup(tx, context.actor, target.groupId);
          const group = await tx.chatGroup.findFirst({
            where: {
              id: target.groupId,
              archivedAt: null,
              thread: { id: target.threadId },
            },
            include: { members: { orderBy: groupMemberOrderBy } },
          });
          const botId = group?.members[0]?.botId;
          if (!botId) throw new IsolationError();
          const blocks = [{ kind: "text" as const, text: input.text }];
          const message = await createThreadMessageInTransaction(tx, {
            threadId: target.threadId,
            role: "user",
            authorUserId: context.actor.userId,
            blocks,
            clientNonce: input.clientNonce,
          });
          const activeRuns = await tx.run.findMany({
            where: {
              threadId: target.threadId,
              botId,
              status: { in: [...ACTIVE_RUN_STATUSES] },
              NOT: { status: "waiting_limit", trigger: { in: [...THREAD_HIDDEN_RUN_TRIGGERS] } },
            },
            select: { id: true, status: true, trigger: true },
          });
          const active =
            activeRuns.find(steersUserMessage) ??
            activeRuns.find((candidate) => candidate.status !== "waiting_limit") ??
            activeRuns[0];
          let run: { id: string } | null = null;
          if (!active) {
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                userId: context.actor.userId,
                prompt: input.text,
                status: "queued",
              },
            });
            run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "follow_up",
                sourceMessageId: message.id,
              },
              select: { id: true },
            });
            await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
          } else {
            await tx.steeringMessage.create({
              data: {
                messageId: message.id,
                botId,
                userId: context.actor.userId,
                runId: active.status === "waiting_limit" ? null : active.id,
              },
            });
            await tx.message.update({ where: { id: message.id }, data: { runId: active.id } });
          }
          const event = await appendEventInTransaction(tx, {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId,
            type: "thread.message.created",
            runId: run?.id ?? active?.id,
            payload: { messageId: message.id, messageSeq: message.seq, role: "user", blocks },
          });
          await touchGroupUpdatedAt(tx, target.groupId);
          return { runId: run?.id, eventSeq: event.seq };
        });
        if (committed) {
          await deps.events.notify(target.threadId, committed.eventSeq).catch((error) => {
            getLogger().error("group follow-up realtime notification", error);
          });
          if (committed.runId) {
            await deps.jobs.enqueue(runContinueJob(committed.runId)).catch((error) => {
              getLogger().error("group follow-up enqueue", error);
            });
          }
        }
        return { ok: true as const };
      }),
      endCall: authed.threads.endCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId);
        const { botId, threadId } = target;
        const blocks = [
          { kind: "voice_call" as const, callId: input.callId, title: "", farewell: "" },
        ];
        const committed = await deps.prisma
          .$transaction(async (tx) => {
            // A late provider hang-up is harmless when the call never produced a
            // user utterance; do not create a phantom marker or follow-up run.
            const userUtterance = await tx.message.findFirst({
              where: {
                threadId,
                role: "user",
                clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:` },
              },
              select: { id: true },
            });
            if (!userUtterance) return null;
            // The marker's deterministic nonce is the idempotency key: the unique
            // (threadId, clientNonce) index rejects a second hang-up, concurrent or not.
            const message = await createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              blocks,
              clientNonce: callMarkerClientNonce(input.callId),
            });
            await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.message.created",
              payload: {
                messageId: message.id,
                messageSeq: message.seq,
                role: "bot",
                blocks,
                callId: input.callId,
              },
            });
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                userId: context.actor.userId,
                prompt: HANG_UP_PROMPT,
                status: "queued",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "call_end",
                clientNonce: callClientNonce(input.callId),
              },
              select: { id: true },
            });
            const ended = await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.call.ended",
              runId: run.id,
              payload: {
                botId,
                threadId,
                callId: input.callId,
                title: "",
                farewell: "",
                messageId: message.id,
              },
            });
            return { runId: run.id, eventSeq: ended.seq };
          })
          .catch((error) => {
            if (!isUniqueViolation(error)) throw error;
            return null;
          });
        if (!committed) return { ok: true as const };
        await deps.events.notify(threadId, committed.eventSeq).catch((error) => {
          getLogger().error("call end realtime notification", error);
        });
        // The queued run is durable; a missed wake is repaired by the reconciler.
        await deps.jobs.enqueue(runContinueJob(committed.runId)).catch((error) => {
          getLogger().error("call end enqueue", error);
        });
        return { ok: true as const };
      }),
      delegatedApprovals: authed.threads.delegatedApprovals.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        return deps.prisma.$transaction(
          (tx) =>
            loadDelegatedApprovals(
              tx,
              {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                botId: input.botId,
                threadId: target.threadId,
              },
              input.dispatchMessageIds,
            ),
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        );
      }),
      answerDelegatedApproval: newWork.threads.answerDelegatedApproval.handler(
        async ({ context, input }) => {
          const target = await resolveThreadTarget(deps.prisma, context.actor, input);
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          const outcome = await deps.events.answerDelegatedApproval({
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: input.botId,
            threadId: target.threadId,
            dispatchMessageId: input.dispatchMessageId,
            runId: input.runId,
            messageId: input.messageId,
            effectId: input.effectId,
            action: input.action,
            clientNonce: input.clientNonce,
            sessionId: context.sessionId,
          });
          if (outcome === "conflict")
            throw new ORPCError("CONFLICT", {
              message: "This prompt is no longer awaiting an answer",
            });
          if (outcome === "accepted")
            await deps.jobs.enqueue(runContinueJob(input.runId)).catch((error) => {
              getLogger().error("delegated approval enqueue", error);
            });
          return { ok: true as const };
        },
      ),
      answer: newWork.threads.answer.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const answered = await deps.events.answerRunInput({
          spaceId: context.actor.spaceId,
          threadId: target.threadId,
          runId: input.runId,
          messageId: input.messageId,
          answeredByUserId: context.actor.userId,
          answer: input.answer,
          clientNonce: input.clientNonce,
          username: input.username,
          login: input.login,
        });
        if (!answered) {
          const action = DelegatedApprovalAction.safeParse(input.answer);
          if (
            target.kind === "bot" &&
            !input.username &&
            !input.login &&
            action.success &&
            (await hasPeerApprovalDecision(deps.prisma, {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              botId: target.botId,
              threadId: target.threadId,
              runId: input.runId,
              messageId: input.messageId,
              action: action.data,
            }))
          )
            return { ok: true as const };
          throw new ORPCError("CONFLICT", {
            message: "This prompt is no longer awaiting an answer",
          });
        }
        await deps.jobs.enqueue(runContinueJob(input.runId)).catch((error) => {
          // The answer and queued run are durable; the reconciler repairs a missed immediate wake.
          getLogger().error("thread answer enqueue", error);
        });
        return { ok: true as const };
      }),
      markRead: authed.threads.markRead.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, false);
        return { ok: true as const };
      }),
      markUnread: authed.threads.markUnread.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, true);
        return { ok: true as const };
      }),
    },
    computer: {
      diskUsage: authed.computer.diskUsage.handler(async ({ context, input }) => {
        const result = await readComputerDiskUsage(input, context, computerStorageDeps);
        if (context.supportsStorageSelection || result.outcome.status !== "available")
          return result;
        const { data } = result.outcome;
        const candidates = data.candidates.map(({ path, logicalBytes }) => ({
          path,
          logicalBytes,
        }));
        return {
          ...result,
          outcome: { status: "available" as const, data: { ...data, candidates } },
        };
      }),
      planCleanup: authed.computer.planCleanup.handler(({ context, input }) =>
        planComputerCleanup(input, context, computerStorageDeps),
      ),
      confirmCleanup: authed.computer.confirmCleanup.handler(({ context, input }) =>
        confirmComputerCleanup(input, context, computerStorageDeps),
      ),
      cancelCleanup: authed.computer.cancelCleanup.handler(({ context, input }) =>
        cancelComputerCleanup(input, context, computerStorageDeps),
      ),
      status: authed.computer.status.handler(async ({ context, input }) =>
        computerStatus(deps, context.actor, input.botId),
      ),
      boot: newWork.computer.boot.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const ref = bot.computer.providerRef ? toComputerRef(bot.computer) : undefined;
        const billable = ref && powerProvider(deps.sandbox, ref)?.billsWhileRunning?.(ref) === true;
        if (input.onlyIfRunning && (billable || bot.computer.state !== "running" || !ref)) {
          return computerStatus(deps, context.actor, input.botId);
        }
        if (
          bot.computer.state === "running" &&
          !bot.computer.restorePending &&
          !bot.computer.stopRequestedAt &&
          bot.computer.kind !== "desktop" &&
          ref &&
          !billable &&
          !needsProviderIdentityProof(deps.sandbox, ref) &&
          (await matchesComputerProvisionRoute(deps.sandbox, ref))
        ) {
          try {
            await ensureComputerWorkspaceLayout(
              deps.sandbox,
              ref,
              parseComputerMode(bot.computer.scope),
              bot.id,
              computerContext(context.actor, bot.id, "boot"),
            );
            scheduleComputerSleep(deps.jobs, bot.computer.id);
            return computerStatus(deps, context.actor, input.botId);
          } catch (error) {
            await clearGoneSandbox(deps, bot.computer, error);
          }
        }
        if (input.onlyIfRunning) return computerStatus(deps, context.actor, input.botId);
        const ctx = computerContext(context.actor, bot.id, "boot");
        const manualRunId = `boot:${randomUUID()}`;
        let lease: ComputerExecutionLease | null;
        try {
          lease = await acquireComputerExecutionLease(deps.prisma, {
            computerId: bot.computer.id,
            runId: manualRunId,
            botId: bot.id,
          });
        } catch (error) {
          if (error instanceof ComputerBusyError) {
            throw new ORPCError("CONFLICT", { message: "Computer is busy" });
          }
          throw error;
        }
        try {
          await provisionComputer(deps, bot.computer.id, {
            ...ctx,
            screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
          });
          scheduleComputerSleep(deps.jobs, bot.computer.id);
        } catch (error) {
          if (error instanceof ComputerBusyError) {
            throw new ORPCError("CONFLICT", { message: "Computer is busy" });
          }
          throw mapComputerCheckpointError(error);
        } finally {
          await releaseComputerExecutionLease(deps.prisma, lease);
        }
        return computerStatus(deps, context.actor, input.botId);
      }),
      stop: authed.computer.stop.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        if (
          bot.computer.stopRequestedAt ||
          bot.computer.state === "quarantined" ||
          bot.computer.state === "needs_recovery"
        ) {
          throw mapComputerCheckpointError(new ComputerRecoveryRequiredError());
        }
        const controlLeaseId = bot.computer.controlLeaseId;
        const {
          now,
          previous,
          suspension: suspensionClaim,
        } = computerSuspensionClaim(bot.computer);
        const claimed = await deps.prisma.computer.updateMany({
          where: {
            ...previous,
            state: {
              equals: previous.state,
              notIn: ["booting", "suspending", "restoring", "quarantined"],
            },
            executionLeases: {
              none: { botId: { not: bot.id }, expiresAt: { gt: now } },
            },
          },
          data: { state: suspensionClaim.state, updatedAt: suspensionClaim.updatedAt },
        });
        if (claimed.count !== 1) {
          const foreignLease = await deps.prisma.computerExecutionLease.findFirst({
            where: {
              computerId: bot.computer.id,
              botId: { not: bot.id },
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          });
          if (foreignLease) {
            throw new ORPCError("CONFLICT", {
              message: "Other Team bots are still using this computer",
            });
          }
          throw mapComputerCheckpointError(new ComputerCheckpointChangedError());
        }
        let stopRequested = false;
        let state: "stopped" | "needs_recovery" = "stopped";
        try {
          const otherRun = await deps.prisma.run.findFirst({
            where: {
              botId: { not: bot.id },
              status: { in: [...COMPUTER_ACTIVE_RUN_STATUSES] },
              bot: { computerId: bot.computer.id },
            },
            select: { id: true },
          });
          if (otherRun) {
            throw new ORPCError("CONFLICT", {
              message: "Other Team bots are still using this computer",
            });
          }
          await deps.prisma.computerExecutionLease.deleteMany({
            where: { computerId: bot.computer.id, botId: bot.id },
          });
          let stopped: "stopped" | "gone" = "stopped";
          if (bot.computer.providerRef) {
            const ctx = computerContext(context.actor, bot.id, "stop");
            const ref = toComputerRef(bot.computer);
            const evidence = await saveComputerBeforeStop(
              deps,
              bot.computer,
              ref,
              ctx,
              suspensionClaim,
            );
            if (evidence === "stopped" || evidence === "gone") stopped = evidence;
            else {
              stopped = await requestClaimedComputerStop(
                deps,
                {
                  ...suspensionClaim,
                  executionLeases: { none: { expiresAt: { gt: new Date() } } },
                },
                ref,
                ctx,
              );
              stopRequested = true;
            }
            if (evidence === "damaged" && stopped !== "gone") state = "needs_recovery";
          }
          await deps.prisma.computer.update({
            where: { ...suspensionClaim, stopRequestedAt: stopRequested ? { not: null } : null },
            data: {
              state,
              ...(bot.computer.runningSince ? { runningSince: null } : {}),
              ...(bot.computer.runningObservedAt ? { runningObservedAt: null } : {}),
              ...(bot.computer.suspensionReason ? { suspensionReason: null } : {}),
              stopRequestedAt: null,
              ...(state === "needs_recovery" || stopped === "gone" ? { restorePending: true } : {}),
              ...(stopped === "gone" ? { providerRef: null } : {}),
              ...stoppedComputerControl,
            },
          });
        } catch (error) {
          const uncertain = stopRequested || isSandboxUnsafeStop(error);
          const settled = await deps.prisma.computer
            .updateMany({
              where: { ...suspensionClaim, stopRequestedAt: uncertain ? { not: null } : null },
              data: uncertain
                ? { state: "quarantined", stopRequestedAt: null, ...stoppedComputerControl }
                : { state: bot.computer.state },
            })
            .catch(() => undefined);
          if (uncertain && settled?.count === 1) {
            await publishComputerPowerStatus(deps, bot.computer, "quarantined").catch(
              (eventError) => {
                getLogger().error("publish computer stop status", eventError);
              },
            );
          }
          throw mapComputerCheckpointError(error);
        }
        await publishComputerPowerStatus(deps, bot.computer, state).catch((error) => {
          getLogger().error("publish computer stop status", error);
        });
        await deps.jobs.cancel(
          computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined),
        );
        return computerStatus(deps, context.actor, input.botId);
      }),
      recover: newWork.computer.recover.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        try {
          return await queueComputerUpdate(deps, bot.computer.id, bot.id, "recover");
        } catch (error) {
          if (error instanceof ComputerBusyError)
            throw new ORPCError("CONFLICT", { message: "Computer is busy" });
          throw mapComputerCheckpointError(error);
        }
      }),
      reset: newWork.computer.reset.handler(async ({ context, input }) =>
        runComputerReplace(deps, context, input.botId, "reset", "reset"),
      ),
      update: newWork.computer.update.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        if (!computerSupportsUpdate(bot.computer.kind))
          throw new ORPCError("BAD_REQUEST", {
            message: "Computer update is not available on this device",
          });
        try {
          return await queueComputerUpdate(deps, bot.computer.id, bot.id);
        } catch (error) {
          if (error instanceof ComputerBusyError)
            throw new ORPCError("CONFLICT", { message: "Computer is busy" });
          throw mapComputerCheckpointError(error);
        }
      }),
      updates: authed.computer.updates.handler(async ({ context }) => {
        const rows = await deps.prisma.computerUpdate.findMany({
          where: {
            status: { in: ["queued", "running", "interrupted", "failed"] },
            computer: {
              spaceId: context.actor.spaceId,
              bots: { some: { userId: context.actor.userId, archivedAt: null } },
            },
          },
          include: {
            computer: {
              include: {
                bots: {
                  where: { userId: context.actor.userId, archivedAt: null },
                  select: { id: true, name: true },
                },
              },
            },
          },
          orderBy: { createdAt: "desc" },
        });
        return rows.map((row) => computerUpdateView(row, context.actor.isDeploymentOwner));
      }),
      releaseInterrupted: authed.computer.releaseInterrupted.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        // This is an attended lock release, never a heartbeat-based takeover.
        // The contract requires the operator's explicit workersStopped assertion.
        await deps.prisma.$transaction(async (tx) => {
          const update = await tx.computerUpdate.findFirst({
            where: {
              id: input.id,
              status: "interrupted",
              computer: {
                spaceId: context.actor.spaceId,
                bots: { some: { userId: context.actor.userId, archivedAt: null } },
              },
            },
            include: { computer: { select: { state: true, stopRequestedAt: true } } },
          });
          if (!update) throw new ORPCError("CONFLICT");
          const failed = await tx.computerUpdate.updateMany({
            where: { id: update.id, status: "interrupted" },
            data: { status: "failed" },
          });
          if (failed.count !== 1) throw new ORPCError("CONFLICT");
          const { state, stopRequestedAt } = update.computer;
          const quarantine = stopRequestedAt || state === "restoring" || state === "quarantined";
          const released = await tx.computer.updateMany({
            where: { id: update.computerId, maintenanceId: update.id, state, stopRequestedAt },
            data: {
              maintenanceId: null,
              state: quarantine ? "quarantined" : state === "needs_recovery" ? state : "error",
              ...(state === "restoring" ? { restorePending: true } : {}),
              ...(quarantine ? { stopRequestedAt: null, ...stoppedComputerControl } : {}),
            },
          });
          if (released.count !== 1) throw new ORPCError("CONFLICT");
        });
        return { ok: true as const };
      }),
      dismissUpdate: authed.computer.dismissUpdate.handler(async ({ context, input }) => {
        await deps.prisma.computerUpdate.updateMany({
          where: {
            id: input.id,
            status: "failed",
            computer: {
              spaceId: context.actor.spaceId,
              bots: { some: { userId: context.actor.userId, archivedAt: null } },
            },
          },
          data: { status: "dismissed" },
        });
        return { ok: true as const };
      }),
      takeover: newWork.computer.takeover.handler(async ({ context, input }) => {
        let bot = await repos.getBot(context.actor, input.botId);
        if (
          !bot.computer?.providerRef ||
          bot.computer.state !== "running" ||
          bot.computer.restorePending
        ) {
          throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
        }
        if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId === bot.id) {
          await bindWaitingTakeoverToControl(deps, {
            spaceId: context.actor.spaceId,
            threadId: bot.thread?.id,
            botId: bot.id,
            computerId: bot.computer.id,
            controlLeaseId: bot.computer.controlLeaseId!,
            controlRunId: bot.computer.controlRunId,
          });
          await scheduleComputerControlExpiry(
            deps.jobs,
            bot.computer.id,
            bot.computer.controlLeaseId!,
            bot.computer.controlLeaseExpiresAt!,
          );
          return {
            leaseId: bot.computer.controlLeaseId!,
            expiresAt: bot.computer.controlLeaseExpiresAt!.toISOString(),
          };
        }
        if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId !== bot.id) {
          const previousBotId = bot.computer.controlBotId!;
          await revokeScreenControl(
            deps,
            bot.computer,
            computerContext(context.actor, previousBotId, "screen.release"),
            bot.computer.controlLeaseId ?? undefined,
          );
          await deps.prisma.computer.updateMany({
            where: { id: bot.computer.id, controlLeaseId: bot.computer.controlLeaseId },
            data: {
              controlHolder: "none",
              controlLeaseId: null,
              controlLeaseExpiresAt: null,
              controlBotId: null,
              controlRunId: null,
            },
          });
          bot = await repos.getBot(context.actor, input.botId);
          if (!bot.computer) throw new IsolationError();
        }
        if (bot.computer.controlLeaseId) {
          await expireComputerControl(deps, bot.computer.id, bot.computer.controlLeaseId);
          bot = await repos.getBot(context.actor, input.botId);
        }
        if (!bot.computer) throw new IsolationError();
        // Gone-sandbox revoke may have marked the row stopped; do not fall through to the
        // running-state grant and return a confusing "control changed" conflict.
        if (
          !bot.computer.providerRef ||
          bot.computer.state !== "running" ||
          bot.computer.restorePending
        ) {
          throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
        }

        const executionLease = await deps.prisma.computerExecutionLease.findUnique({
          where: { computerId_botId: { computerId: bot.computer.id, botId: bot.id } },
        });
        const executionRun = executionLease
          ? await deps.prisma.run.findUnique({
              where: { id: executionLease.runId },
              select: { botId: true, status: true },
            })
          : null;
        // Dedicated computers do not hold Team execution leases. Preserve the pending
        // request recorded by pauseRunForTakeover instead of clearing its run binding.
        const dedicatedTakeoverRun =
          bot.computer.scope !== "team" && bot.computer.controlRunId
            ? await deps.prisma.run.findFirst({
                where: {
                  id: bot.computer.controlRunId,
                  spaceId: context.actor.spaceId,
                  botId: bot.id,
                  status: "waiting_takeover",
                },
                select: { id: true },
              })
            : null;
        const waitingForTakeover =
          Boolean(dedicatedTakeoverRun) ||
          (executionRun?.botId === bot.id &&
            (executionRun.status === "waiting_takeover" ||
              bot.computer.controlRunId === executionLease?.runId));
        if (
          executionBlocksUserTakeover({
            hasLease: Boolean(executionLease),
            leaseExpiresAt: executionLease?.expiresAt,
            runStatus: executionRun?.status,
            takeoverRequested: waitingForTakeover,
          })
        ) {
          throw new ORPCError("CONFLICT", { message: "Stop the bot first" });
        }
        // Keep an inactive lease as a fencing tombstone. The next run reclaims it
        // with a higher fence, even if this user's screen remains connected.

        const leaseId = randomUUID();
        const expiresAt = new Date(Date.now() + takeoverLeaseMs());
        const granted = await deps.prisma.computer.updateMany({
          where: {
            id: bot.computer.id,
            state: "running",
            restorePending: false,
            maintenanceId: null,
            controlHolder: { not: "user" },
            controlLeaseId: null,
            // A Dedicated run may request takeover after the snapshot above.
            // Retry rather than overwrite that newly recorded pending binding.
            ...(bot.computer.scope !== "team" ? { controlRunId: bot.computer.controlRunId } : {}),
          },
          data: {
            controlHolder: "user",
            controlLeaseId: leaseId,
            controlLeaseExpiresAt: expiresAt,
            controlBotId: bot.id,
            controlRunId:
              dedicatedTakeoverRun?.id ?? (waitingForTakeover ? executionLease?.runId : null),
            state: "running",
          },
        });
        if (granted.count !== 1) {
          const current = await deps.prisma.computer.findUniqueOrThrow({
            where: { id: bot.computer.id },
          });
          if (
            current.restorePending ||
            !hasActiveComputerControl(current) ||
            current.controlBotId !== bot.id
          ) {
            throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
          }
          await bindWaitingTakeoverToControl(deps, {
            spaceId: context.actor.spaceId,
            threadId: bot.thread?.id,
            botId: bot.id,
            computerId: current.id,
            controlLeaseId: current.controlLeaseId!,
            controlRunId: current.controlRunId,
          });
          await scheduleComputerControlExpiry(
            deps.jobs,
            current.id,
            current.controlLeaseId!,
            current.controlLeaseExpiresAt!,
          );
          return {
            leaseId: current.controlLeaseId!,
            expiresAt: current.controlLeaseExpiresAt!.toISOString(),
          };
        }
        try {
          await scheduleComputerControlExpiry(deps.jobs, bot.computer.id, leaseId, expiresAt);
        } catch (error) {
          await deps.prisma.computer.updateMany({
            where: { id: bot.computer.id, controlLeaseId: leaseId },
            data: {
              controlHolder: "none",
              controlLeaseId: null,
              controlLeaseExpiresAt: null,
              controlBotId: null,
              controlRunId: null,
            },
          });
          throw error;
        }
        if (bot.thread) {
          await deps.events.append({
            spaceId: context.actor.spaceId,
            threadId: bot.thread.id,
            botId: bot.id,
            type: "computer.takeover.granted",
            payload: { leaseId, takeoverRequested: waitingForTakeover },
          });
        }
        scheduleComputerSleep(deps.jobs, bot.computer.id);
        return { leaseId, expiresAt: expiresAt.toISOString() };
      }),
      release: authed.computer.release.handler(async ({ context, input }) => {
        await releaseComputerControl(deps, context.actor, input.botId, input.reason);
        return { ok: true as const };
      }),
      input: newWork.computer.input.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        const computer = bot.computer;
        if (
          computer?.state !== "running" ||
          computer.restorePending ||
          !hasActiveComputerControl(computer) ||
          computer.controlBotId !== bot.id
        ) {
          await expireStaleComputerControl(deps, computer);
          throw new ORPCError("FORBIDDEN");
        }
        if (!computer.providerRef) return { ok: true as const };
        const sensitive = input.payload.sensitive === true;
        const skillId =
          sensitive && typeof input.payload.skillId === "string" && input.payload.skillId
            ? input.payload.skillId
            : undefined;
        const mapped = {
          ...(input.kind === "key"
            ? { kind: "key" as const, key: String(input.payload.key ?? ""), sensitive }
            : input.kind === "clipboard"
              ? {
                  kind: "clipboard" as const,
                  text: String(input.payload.text ?? ""),
                  sensitive,
                }
              : input.kind === "scroll"
                ? {
                    kind: "scroll" as const,
                    direction:
                      input.payload.direction === "up" ? ("up" as const) : ("down" as const),
                    amount: Number(input.payload.amount ?? 3),
                    sensitive,
                  }
                : {
                    kind: "pointer" as const,
                    x: Number(input.payload.x ?? 0),
                    y: Number(input.payload.y ?? 0),
                    button: (input.payload.button as "left" | "right" | undefined) ?? "left",
                    type:
                      (input.payload.type as "move" | "down" | "up" | "click" | undefined) ??
                      "click",
                    sensitive,
                  }),
          ...(skillId ? { skillId } : {}),
        };
        const outcome = await taughtSkills.recordInput(context.actor, bot.id, mapped, computer);
        if (outcome === "stale") return { ok: true as const };
        if (outcome !== "recorded") {
          if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) {
            throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
          }
          await applyTeachingDesktopInput(
            deps.sandbox,
            computer,
            mapped,
            computerContext(context.actor, bot.id, "input"),
          );
        }
        scheduleComputerSleep(deps.jobs, computer.id);
        return { ok: true as const };
      }),
      files: authed.computer.files.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const computer = bot.computer;
        const computerMode = parseComputerMode(computer.scope);
        const ctx = computerContext(context.actor, bot.id, "files");
        const storedPath = resolveBotWorkspacePath(computerMode, bot.id, input.path);
        let entries: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
        if (
          input.source !== "saved" &&
          computer.state === "running" &&
          !computer.restorePending &&
          !computer.stopRequestedAt &&
          computer.providerRef
        ) {
          await deps.prisma.computer.updateMany({
            where: { id: computer.id, state: "running" },
            data: { updatedAt: new Date() },
          });
          scheduleComputerSleep(deps.jobs, computer.id);
          const ref = toComputerRef(computer);
          await ensureComputerWorkspaceLayout(deps.sandbox, ref, computerMode, bot.id, ctx);
          entries = await deps.sandbox.listFiles(ref, storedPath, ctx);
        } else {
          entries = await deps.home.list(computer.homeKey, storedPath, ctx);
        }
        return entries.map((entry) => ({
          ...entry,
          path: displayBotWorkspacePath(computerMode, bot.id, input.path, entry.path),
        }));
      }),
      readFile: authed.computer.readFile.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        const computerMode = parseComputerMode(bot.computer.scope);
        const ctx = computerContext(context.actor, bot.id, "read");
        const storedPath = resolveBotWorkspacePath(computerMode, bot.id, input.path);
        let content: string;
        if (
          input.source !== "saved" &&
          bot.computer.state === "running" &&
          !bot.computer.stopRequestedAt &&
          !bot.computer.restorePending &&
          bot.computer.providerRef
        ) {
          await deps.prisma.computer.updateMany({
            where: { id: bot.computer.id, state: "running" },
            data: { updatedAt: new Date() },
          });
          scheduleComputerSleep(deps.jobs, bot.computer.id);
          const bytes = await deps.sandbox.readFile(toComputerRef(bot.computer), storedPath, ctx, {
            maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
          });
          content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } else {
          try {
            content = await deps.home.readFile(bot.computer.homeKey, storedPath, ctx, {
              maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
            });
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("agent home file exceeds ")) {
              throw new ORPCError("BAD_REQUEST", { message: "file is too large to preview" });
            }
            throw error;
          }
        }
        return { path: input.path, content };
      }),
      downloadFile: authed.computer.downloadFile.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        const storedPath = resolveBotWorkspacePath(
          parseComputerMode(computer.scope),
          bot.id,
          input.path,
        );
        const ctx = computerContext(context.actor, bot.id, "download");
        const live =
          input.source !== "saved" &&
          computer.state === "running" &&
          !computer.restorePending &&
          !computer.stopRequestedAt &&
          computer.providerRef;
        let bytes: Uint8Array;
        try {
          if (live) {
            await keepComputerAwake(deps, computer.id);
            bytes = await deps.sandbox.readFile(toComputerRef(computer), storedPath, ctx, {
              maxBytes: ATTACHMENT_MAX_BYTES,
            });
          } else if (deps.home instanceof LocalAgentHomeStore) {
            bytes = await deps.home.readFileBytes(
              computer.homeKey,
              storedPath,
              ATTACHMENT_MAX_BYTES,
            );
          } else {
            throw new ORPCError("CONFLICT", { message: "Start the computer first." });
          }
        } catch (error) {
          if (error instanceof Error && /exceeds|too large/i.test(error.message)) {
            throw new ORPCError("BAD_REQUEST", { message: "File is too large to download." });
          }
          throw error;
        }
        return { path: input.path, contentBase64: Buffer.from(bytes).toString("base64") };
      }),
      uploadFile: newWork.computer.uploadFile.handler(async ({ context, input }) => {
        let bot = await repos.getBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await repos.getBot(context.actor, input.botId);
        }
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        if (computer.state !== "running" || computer.restorePending || !computer.providerRef) {
          throw new ORPCError("CONFLICT", { message: "Start the computer first." });
        }
        if (!hasActiveComputerControl(computer) || computer.controlBotId !== bot.id) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        const content = Buffer.from(input.contentBase64, "base64");
        if (content.byteLength > ATTACHMENT_MAX_BYTES) {
          throw new ORPCError("BAD_REQUEST", { message: "File is too large to upload." });
        }
        let storedPath: string;
        try {
          storedPath = resolveBotUploadPath(parseComputerMode(computer.scope), bot.id, input.path);
        } catch (error) {
          if (error instanceof Error && /escapes/i.test(error.message)) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
        if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) {
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
        }
        scheduleComputerSleep(deps.jobs, computer.id);
        const ref = toComputerRef(computer);
        try {
          await deps.sandbox.writeFile(
            ref,
            { path: storedPath, content },
            computerContext(context.actor, bot.id, "upload"),
          );
        } catch (error) {
          if (error instanceof ComputerStorageFullError && error.computer === ref) {
            const recovery = workspaceFullRecovery(context.actor, bot);
            if (recovery)
              throw new ORPCError("COMPUTER_STORAGE_FULL", {
                status: 507,
                message: "Not enough storage to upload this file.",
                data: recovery,
              });
          }
          throw error;
        }
        return { ok: true as const };
      }),
      commands: authed.computer.commands.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        const events = await deps.prisma.event.findMany({
          where: { spaceId: context.actor.spaceId, botId: bot.id, type: "computer.command" },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: COMPUTER_COMMAND_HISTORY_EVENTS,
          select: { payload: true, createdAt: true },
        });
        return foldComputerCommands(
          events.reverse().flatMap((event) => {
            const parsed = ComputerCommandSchema.safeParse(event.payload);
            return parsed.success
              ? [{ ...parsed.data, createdAt: event.createdAt.toISOString() }]
              : [];
          }),
        );
      }),
      terminalUrl: newWork.computer.terminalUrl.handler(async ({ context, input }) => {
        let bot = await repos.getBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await repos.getBot(context.actor, input.botId);
        }
        const computer = bot.computer;
        if (
          !computer?.providerRef ||
          computer.state !== "running" ||
          computer.restorePending ||
          !deps.sandbox.connectTerminal ||
          !computerSupportsTerminal(computer.kind)
        ) {
          return { url: null };
        }
        // Same rule as the interactive screen: only the user holding this bot's control lease.
        if (
          !hasActiveComputerControl(computer) ||
          computer.controlBotId !== bot.id ||
          !computer.controlLeaseId
        ) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) {
          return { url: null };
        }
        const session = await deps.sandbox
          .connectTerminal(
            toComputerRef(computer),
            {
              controlToken: computer.controlLeaseId,
              cwd: resolveBotWorkspaceCwd(parseComputerMode(computer.scope), bot.id, undefined),
            },
            await computerScreenContext(
              deps.prisma,
              context.actor,
              computer.id,
              bot.id,
              "terminal",
            ),
          )
          .catch((error: unknown) => clearGoneSandbox(deps, computer, error));
        if (!session) return { url: null };
        scheduleComputerSleep(deps.jobs, computer.id);
        return {
          url: addScreenProxyCapability(
            withViewOnly(session.url, false),
            deps.env.screenProxySecret,
            deps.env.webOrigin,
            {
              botId: bot.id,
              computerId: computer.id,
              botGeneration: bot.screenGeneration,
              computerGeneration: computer.screenGeneration,
              controlLeaseId: computer.controlLeaseId,
            },
          ),
        };
      }),
      screenUrl: authed.computer.screenUrl.handler(async ({ context, input }) => {
        let bot = await repos.getBot(context.actor, input.botId);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await repos.getBot(context.actor, input.botId);
        }
        if (
          !bot.computer?.providerRef ||
          bot.computer.stopRequestedAt ||
          (bot.computer.state !== "running" && bot.computer.state !== "booting")
        ) {
          return { url: null };
        }
        const computer = bot.computer;
        const ref = toComputerRef(computer);
        const provider = powerProvider(deps.sandbox, ref);
        if (!provider) return { url: null };
        const interactive =
          computer.state === "running" &&
          !computer.restorePending &&
          hasActiveComputerControl(computer) &&
          computer.controlBotId === bot.id;
        if (interactive) await deps.billing?.assertAccess(context.actor);
        const screenContext = await computerScreenContext(
          deps.prisma,
          context.actor,
          computer.id,
          bot.id,
          "screen",
        );
        const session = await provider
          .connectScreen(
            ref,
            {
              view: "stream",
              interactive,
              ...(provider.billsWhileRunning?.(ref) === true ? { onlyIfRunning: true } : {}),
              controlToken:
                computer.state === "running" &&
                !computer.restorePending &&
                computer.controlBotId === bot.id
                  ? (computer.controlLeaseId ?? undefined)
                  : undefined,
            },
            screenContext,
          )
          .catch(async (error: unknown) => {
            if (isComputerScreenUnavailable(error)) {
              throw new ORPCError("CONFLICT", { message: error.message });
            }
            return clearGoneSandbox(deps, computer, error);
          });
        if (!session?.url) return { url: null };
        const current = await repos.getBot(context.actor, input.botId);
        const sameComputer =
          current.computer?.id === computer.id &&
          current.computer.providerRef === computer.providerRef &&
          current.computer.kind === computer.kind &&
          current.computer.homeKey === computer.homeKey &&
          !current.computer.stopRequestedAt &&
          ["running", "booting"].includes(current.computer.state);
        const sameHumanControl =
          sameComputer &&
          current.computer?.state === "running" &&
          !current.computer?.restorePending &&
          hasActiveComputerControl(current.computer) &&
          current.computer?.controlBotId === bot.id &&
          current.computer.controlLeaseId === computer.controlLeaseId;
        if (
          !sameComputer ||
          current.screenGeneration !== bot.screenGeneration ||
          current.computer?.screenGeneration !== computer.screenGeneration ||
          (interactive && !sameHumanControl)
        ) {
          if (interactive && !sameHumanControl)
            await revokeScreenControl(
              deps,
              computer,
              screenContext,
              computer.controlLeaseId ?? undefined,
              { clearGoneRef: false },
            );
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
        }
        scheduleComputerSleep(deps.jobs, bot.computer.id);
        const viewUrl = withViewOnly(session.url, !interactive);
        return {
          url: addScreenProxyCapability(viewUrl, deps.env.screenProxySecret, deps.env.webOrigin, {
            botId: bot.id,
            computerId: computer.id,
            botGeneration: bot.screenGeneration,
            computerGeneration: computer.screenGeneration,
            controlLeaseId: computer.controlLeaseId,
          }),
        };
      }),
      heartbeat: authed.computer.heartbeat.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (bot.computer?.state === "running" && bot.computer.providerRef) {
          const ref = toComputerRef(bot.computer);
          const deadline = computerActiveDeadline(
            deps.sandbox,
            ref,
            computerActiveEpoch(bot.computer),
          );
          if (
            deadline &&
            deadline.getTime() <= Date.now() &&
            !hasActiveComputerControl(bot.computer)
          ) {
            return { ok: true as const };
          }
          const touched = await deps.prisma.computer.updateMany({
            where: {
              id: bot.computer.id,
              spaceId: bot.computer.spaceId,
              userId: bot.computer.userId,
              homeKey: bot.computer.homeKey,
              providerRef: bot.computer.providerRef,
              kind: bot.computer.kind,
              state: "running",
              maintenanceId: null,
              screenGeneration: bot.computer.screenGeneration,
              bots: {
                some: {
                  id: bot.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  archivedAt: null,
                  computerSwitching: false,
                  screenGeneration: bot.screenGeneration,
                },
              },
            },
            data: { updatedAt: new Date() },
          });
          if (touched.count !== 1) return { ok: true as const };
          await touchRunningComputer(
            { sandbox: deps.sandbox, jobs: deps.jobs },
            {
              ...bot.computer,
              providerRef: bot.computer.providerRef,
            },
          ).catch(() => undefined);
        }
        return { ok: true as const };
      }),
    },
    memory: {
      list: authed.memory.list.handler(async ({ context, input }) => {
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            ...(input.botId ? { botId: input.botId } : {}),
            ...(input.scope ? { scope: input.scope } : {}),
          },
        });
        return docs.map((doc) => ({
          id: doc.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: doc.path,
          content: doc.content,
          revision: doc.revision,
          updatedAt: doc.updatedAt.toISOString(),
        }));
      }),
      update: authed.memory.update.handler(async ({ context, input }) => {
        const doc = await deps.prisma.memoryDocument.findFirst({
          where: {
            id: input.documentId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!doc) throw new IsolationError();
        if (doc.scope === "bot" && input.expectedRevision === undefined)
          throw new ORPCError("CONFLICT", { message: "Open the latest Bot memory before saving." });
        const updated = await deps.memory
          .commit(
            {
              scope: doc.scope as "bot" | "user",
              botId: doc.botId ?? undefined,
              path: doc.path,
              content: input.content,
              expectedRevision: input.expectedRevision,
            },
            {
              operationId: "mem",
              traceId: "mem",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: new AbortController().signal,
            },
          )
          .catch((error: unknown) => {
            if (error instanceof Error && error.message === MEMORY_REVISION_CONFLICT_ERROR)
              throw new ORPCError("CONFLICT", { message: "Memory changed since it was opened." });
            throw error;
          });
        return {
          id: updated.id,
          scope: doc.scope as "bot" | "user",
          botId: doc.botId,
          path: updated.path,
          content: updated.content,
          revision: updated.revision,
          updatedAt: new Date().toISOString(),
        };
      }),
      exportMarkdown: authed.memory.exportMarkdown.handler(async ({ context, input }) => {
        const docs = await deps.prisma.memoryDocument.findMany({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            ...(input.botId ? { botId: input.botId } : {}),
          },
        });
        return docs.map((d) => `# ${d.path}\n\n${d.content}`).join("\n\n");
      }),
      providerConfig: authed.memory.providerConfig.handler(async ({ context }) => {
        const config = await findSpaceMemoryConfig(deps.prisma, context.actor.spaceId);
        return config ? serializeSpaceMemoryConfig(config) : null;
      }),
      connectProvider: authed.memory.connectProvider.handler(async ({ context, input }) =>
        persistMemoryProviderConfig(deps, context.actor, input),
      ),
      setDefaultScope: authed.memory.setDefaultScope.handler(async ({ context, input }) =>
        updateMemoryProviderDefaultScope(deps, context.actor, input.defaultMemoryScope),
      ),
      disconnectProvider: authed.memory.disconnectProvider.handler(async ({ context }) =>
        disconnectMemoryProvider(deps, context.actor),
      ),
    },
    routines: {
      history: authed.routines.history.handler(async ({ context, input }) =>
        listRoutineRuns(deps.prisma, context.actor, input.routineId, input.before),
      ),
      list: authed.routines.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId, { includeArchived: true });
        return listRoutinesDto(deps, context.actor, input.botId, { includeArchived: true });
      }),
      create: authed.routines.create.handler(async ({ context, input }) => {
        if (input.active) await deps.billing?.assertAccess(context.actor);
        if (hasMixedOneShotSchedule(input.crons)) {
          throw new ORPCError("BAD_REQUEST", {
            message: "A one-time schedule can't be combined with other schedules.",
          });
        }
        if (input.active && isOneShotRoutineCrons(input.crons)) {
          throw new ORPCError("BAD_REQUEST", {
            message: "One-shot schedules must be created from chat.",
          });
        }
        const bot = await repos.getBot(context.actor, input.botId);
        const now = new Date();
        const repeating = input.crons.length > 0 && !isOneShotRoutineCrons(input.crons);
        if (input.startAt && !repeating) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Start time is only for repeating schedules.",
          });
        }
        const { startAt, nextRunAt, intervalBased, intervalAnchorAt } = validateRoutineTiming(
          () => {
            const startAt = input.startAt
              ? repeatStartAt(input.startAt, input.timezone, now)
              : null;
            const next = repeating
              ? routineNextRepeat(input.crons, input.timezone, now, startAt)
              : null;
            const intervalBased = routineIntervalMode(input.crons, input.intervalBased);
            return {
              startAt,
              nextRunAt: input.active ? next : null,
              intervalBased,
              intervalAnchorAt: intervalUsesAnchor(input.crons, intervalBased) ? next : null,
            };
          },
        );
        const preparedNative = await prepareNativeRoutineInputs(
          deps,
          context.actor,
          input.nativeTriggers,
          context.signal ?? new AbortController().signal,
        );
        const preparedAuth = await prepareBoundModelAuth(
          deps,
          context.actor,
          input,
          codexCatalog,
          (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
        );
        const { row, nativeTriggers } = await withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const checked = await validateModelBinding(
                tx,
                deps.secrets,
                context.actor,
                input,
                preparedAuth,
              );
              assertPreparedModelAuth(checked, preparedAuth);
              assertBoundThinkingLevel(checked, input.thinkingLevel, preparedAuth);
              if (input.active) {
                const error = await routineAdmissionError(tx, {
                  ...context.actor,
                  botId: input.botId,
                  threadId: null,
                  directThreadId: bot.thread?.id,
                  name: input.name,
                });
                if (error) throw new ORPCError("CONFLICT", { message: error });
              }
              const row = await tx.routine.create({
                data: {
                  spaceId: context.actor.spaceId,
                  botId: input.botId,
                  userId: context.actor.userId,
                  name: input.name,
                  prompt: input.prompt,
                  authorizedInstructions: input.prompt,
                  crons: input.crons,
                  timezone: input.timezone,
                  notify: input.notify,
                  active: input.active,
                  webhookEnabled: input.webhookEnabled,
                  githubEnabled: input.githubEnabled,
                  messageProvider: input.messageProvider,
                  modelProvider: input.modelProvider ?? null,
                  modelId: input.modelId ?? null,
                  modelCredentialId: input.modelCredentialId ?? null,
                  thinkingLevel: input.thinkingLevel ?? null,
                  nextRunAt,
                  startAt,
                  intervalBased,
                  intervalAnchorAt,
                },
              });
              const nativeTriggers = await replaceNativeRoutineTriggersTx(
                tx,
                context.actor,
                row.id,
                preparedNative ?? [],
              );
              return { row, nativeTriggers };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        ).catch(rethrowNativeRoutineError);
        if (bot.thread) {
          await deps.events
            .append({
              spaceId: context.actor.spaceId,
              threadId: bot.thread.id,
              botId: bot.id,
              type: "routine.created",
              payload: { name: row.name },
            })
            .catch(() => undefined);
        }
        if (row.active && row.nextRunAt) await syncRoutineWakeup(deps.jobs, row);
        if (row.active)
          for (const trigger of nativeTriggers)
            await deps.jobs
              .enqueue(nativeSourceJob(trigger.id, trigger.version))
              .catch(() => undefined);
        return mapRoutine(row, nativeTriggers);
      }),
      update: authed.routines.update.handler(async ({ context, input }) => {
        // Archived bots keep their routines paused, so resolve an active parent before any write.
        const existing = await deps.prisma.routine.findFirst({
          where: {
            id: input.routineId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            bot: { archivedAt: null },
          },
        });
        if (!existing) throw new ORPCError("NOT_FOUND");
        const needsBillingAdmission = input.active ?? existing.active;
        if (needsBillingAdmission) await deps.billing?.assertAccess(context.actor);
        const bot = await repos.getBot(context.actor, existing.botId);
        const crons = input.crons ?? existing.crons;
        const webhookEnabled = input.webhookEnabled ?? existing.webhookEnabled;
        const githubEnabled = input.githubEnabled ?? existing.githubEnabled;
        const messageProvider =
          input.messageProvider === undefined ? existing.messageProvider : input.messageProvider;
        const preparedNative = await prepareNativeRoutineInputs(
          deps,
          context.actor,
          input.nativeTriggers,
          context.signal ?? new AbortController().signal,
        );
        const existingNative = await listNativeRoutineTriggers(
          deps.prisma,
          context.actor,
          existing.id,
        ).catch(rethrowNativeRoutineError);
        const hasNative =
          preparedNative === undefined ? existingNative.length > 0 : preparedNative.length > 0;
        if (
          crons.length === 0 &&
          !webhookEnabled &&
          !githubEnabled &&
          !messageProvider &&
          !hasNative
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Add a schedule, webhook, GitHub, message, or native event trigger",
          });
        }
        if (hasMixedOneShotSchedule(crons)) {
          throw new ORPCError("BAD_REQUEST", {
            message: "A one-time schedule can't be combined with other schedules.",
          });
        }
        const settingModel =
          input.modelProvider !== undefined ||
          input.modelId !== undefined ||
          input.modelCredentialId !== undefined;
        const preparedAuth = settingModel
          ? await prepareBoundModelAuth(
              deps,
              context.actor,
              input,
              codexCatalog,
              (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
            )
          : input.thinkingLevel
            ? await prepareExistingModelAuth(deps, context.actor, existing, codexCatalog)
            : undefined;
        // Re-check the parent in the write itself so an archive that lands after the read wins.
        const { row, previous, scheduleChanged } = await withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const checkModel = settingModel || Boolean(input.thinkingLevel);
              const current = await tx.routine.findFirst({
                where: {
                  id: existing.id,
                  userId: context.actor.userId,
                  spaceId: context.actor.spaceId,
                },
              });
              if (!current) throw new ORPCError("NOT_FOUND");
              const active = input.active ?? current.active;
              if (active && current.groupScoped && !(await lockActiveRoutineGroup(tx, current))) {
                throw new ORPCError("BAD_REQUEST", {
                  message: "The original conversation is no longer available.",
                });
              }
              if (
                current.groupScoped &&
                ((input.webhookEnabled === true && !current.webhookEnabled) ||
                  (input.githubEnabled === true && !current.githubEnabled) ||
                  (input.messageProvider != null &&
                    input.messageProvider !== current.messageProvider))
              ) {
                throw new ORPCError("BAD_REQUEST", {
                  message: "This trigger requires a routine in the Bot's direct conversation.",
                });
              }
              if (deps.billing && active && !needsBillingAdmission) {
                throw new ORPCError("CONFLICT", {
                  message: "Routine changed. Reload and try again.",
                });
              }
              const oneShot = isOneShotRoutineCrons(input.crons ?? current.crons);
              const armingOneShot = active && oneShot && !current.nextRunAt && !current.lastRunAt;
              if (active && oneShot && !isOneShotRoutineCrons(current.crons)) {
                throw new ORPCError("BAD_REQUEST", {
                  message: "One-shot schedules must be created from chat.",
                });
              }
              if (active && oneShot && !current.nextRunAt && current.lastRunAt) {
                throw new ORPCError("BAD_REQUEST", { message: "This one-shot already ran." });
              }
              if (input.runAt !== undefined && !armingOneShot) {
                throw new ORPCError("BAD_REQUEST", {
                  message: "A run time is only for one-shots that have not run yet.",
                });
              }
              const timing = validateRoutineTiming(() =>
                patchRoutineTiming(
                  current,
                  {
                    crons: input.crons,
                    timezone: input.timezone,
                    active: input.active,
                    startAt: input.startAt,
                    intervalBased: input.intervalBased,
                    runAt: input.runAt ? new Date(input.runAt) : undefined,
                  },
                  new Date(),
                ),
              );
              if (active && (input.active !== undefined || input.name !== undefined)) {
                const error = await routineAdmissionError(
                  tx,
                  {
                    spaceId: current.spaceId,
                    userId: current.userId,
                    botId: current.botId,
                    threadId: current.threadId,
                    directThreadId: bot.thread?.id,
                    name: input.name ?? current.name,
                  },
                  current,
                );
                if (error) throw new ORPCError("CONFLICT", { message: error });
              }
              if (checkModel) {
                const binding = settingModel
                  ? input
                  : {
                      modelProvider: current.modelProvider,
                      modelId: current.modelId,
                      modelCredentialId: current.modelCredentialId,
                      expectedRevision: input.expectedRevision,
                    };
                if (!settingModel && binding.modelCredentialId) {
                  const credential = await tx.userModelCredential.findFirst({
                    where: { id: binding.modelCredentialId, userId: context.actor.userId },
                    select: { connectionRevision: true },
                  });
                  binding.expectedRevision ??= credential?.connectionRevision;
                }
                const checked = await validateModelBinding(
                  tx,
                  deps.secrets,
                  context.actor,
                  binding,
                  preparedAuth,
                );
                assertPreparedModelAuth(checked, preparedAuth);
                assertBoundThinkingLevel(checked, input.thinkingLevel, preparedAuth);
              }
              const promptChanged = input.prompt !== undefined && input.prompt !== current.prompt;
              const authorizationChanged =
                promptChanged ||
                (input.webhookEnabled ?? current.webhookEnabled) !== current.webhookEnabled ||
                (input.githubEnabled ?? current.githubEnabled) !== current.githubEnabled ||
                (input.messageProvider !== undefined &&
                  input.messageProvider !== current.messageProvider) ||
                (input.thinkingLevel !== undefined &&
                  input.thinkingLevel !== current.thinkingLevel) ||
                (settingModel &&
                  ((input.modelProvider !== undefined &&
                    input.modelProvider !== current.modelProvider) ||
                    (input.modelId ?? null) !== current.modelId ||
                    (input.modelCredentialId ?? null) !== current.modelCredentialId));
              const row = await tx.routine
                .update({
                  where: { id: existing.id, bot: { archivedAt: null } },
                  data: {
                    name: input.name,
                    prompt: input.prompt,
                    // Clients can submit the existing prompt on a metadata-only save.
                    ...(promptChanged
                      ? { authorizedInstructions: input.prompt, authorizedSites: [] }
                      : {}),
                    ...(timing.changed ? timing.data : {}),
                    notify: input.notify,
                    webhookEnabled: input.webhookEnabled,
                    githubEnabled: input.githubEnabled,
                    messageProvider: input.messageProvider,
                    ...(settingModel
                      ? {
                          modelProvider: input.modelProvider,
                          modelId: input.modelId ?? null,
                          modelCredentialId: input.modelCredentialId ?? null,
                        }
                      : {}),
                    ...(input.thinkingLevel !== undefined
                      ? { thinkingLevel: input.thinkingLevel }
                      : {}),
                    ...(input.active === false || timing.changed || authorizationChanged
                      ? { latestRunId: null, autoCompletedRunId: null }
                      : {}),
                  },
                })
                .catch((error: unknown) => {
                  if (isRecordNotFound(error)) throw new ORPCError("NOT_FOUND");
                  throw error;
                });
              if (preparedNative !== undefined)
                await replaceNativeRoutineTriggersTx(tx, context.actor, row.id, preparedNative);
              else await requireRoutineTrigger(tx, context.actor, row.id);
              return { row, previous: current, scheduleChanged: timing.changed };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        ).catch(rethrowNativeRoutineError);
        const savedNative = await listNativeRoutineTriggers(
          deps.prisma,
          context.actor,
          row.id,
        ).catch(rethrowNativeRoutineError);
        if (bot.thread) {
          await deps.events
            .append({
              spaceId: context.actor.spaceId,
              threadId: bot.thread.id,
              botId: bot.id,
              type: "routine.updated",
              payload: { routineId: row.id, active: row.active },
            })
            .catch(() => undefined);
        }
        if (scheduleChanged) await syncRoutineWakeup(deps.jobs, row);
        if (row.active && (preparedNative !== undefined || !previous.active))
          for (const trigger of savedNative)
            await deps.jobs
              .enqueue(nativeSourceJob(trigger.id, trigger.version))
              .catch(() => undefined);
        return mapRoutine(row, savedNative);
      }),
      remove: authed.routines.remove.handler(async ({ context, input }) => {
        const existing = await deps.prisma.routine.findFirst({
          where: { id: input.routineId, spaceId: context.actor.spaceId },
        });
        if (!existing) throw new IsolationError();
        await deps.prisma.routine.delete({ where: { id: existing.id } });
        await deps.jobs.cancel(routineJobKey(existing.id));
        return { ok: true as const };
      }),
      testRun: newWork.routines.testRun.handler(async ({ context, input }) => {
        const { actor } = context;
        const target = await routineTestTarget(actor, input.routineId);
        const { threadId } = target;
        const nonce = input.clientNonce ? `routine-test:${input.clientNonce}` : undefined;
        if (nonce) {
          const existing = await deps.prisma.run.findFirst({
            where: { threadId, clientNonce: nonce },
            select: { id: true },
          });
          if (existing) return { runId: existing.id };
        }
        const skillRecords = await agentSkills.listWithContent(actor);
        let run: { id: string };
        try {
          // The task and run commit together; an existing nonce cannot leave an orphan task.
          run = await deps.prisma.$transaction((tx) =>
            createRoutineTestRun(tx, actor, target, skillRecords, nonce),
          );
        } catch (error) {
          if (nonce) {
            const existing = await deps.prisma.run.findFirst({
              where: { threadId, clientNonce: nonce },
              select: { id: true },
            });
            if (existing) return { runId: existing.id };
          }
          throw error;
        }
        // The run is durable; the reconciler repairs a missed wake.
        await deps.jobs.enqueue(runContinueJob(run.id)).catch((error) => {
          getLogger().error("routine testRun enqueue", error);
        });
        return { runId: run.id };
      }),
    },
    scratchpad: {
      list: authed.scratchpad.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return listScratchpadItems(
          { prisma: deps.prisma },
          {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            status: input.status,
            includeDone: input.includeDone ?? false,
          },
        );
      }),
      create: authed.scratchpad.create.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const row = await deps.prisma.scratchpadItem.create({
          data: {
            spaceId: context.actor.spaceId,
            botId: input.botId,
            userId: context.actor.userId,
            title: input.title.trim(),
            status: input.status,
            notes: input.notes.trim(),
          },
        });
        return mapScratchpadItem(row);
      }),
      update: authed.scratchpad.update.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (input.status !== undefined && !isScratchpadStatus(input.status)) {
          throw new ORPCError("BAD_REQUEST", { message: "Invalid scratchpad status." });
        }
        const row = await deps.prisma.scratchpadItem.update({
          where: { id: existing.id },
          data: {
            ...(input.title !== undefined ? { title: input.title.trim() } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.notes !== undefined ? { notes: input.notes.trim() } : {}),
          },
        });
        return mapScratchpadItem(row);
      }),
      remove: authed.scratchpad.remove.handler(async ({ context, input }) => {
        const existing = await deps.prisma.scratchpadItem.findFirst({
          where: {
            id: input.itemId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        await deps.prisma.scratchpadItem.delete({ where: { id: existing.id } });
        return { ok: true as const };
      }),
    },
    boards: {
      list: boardEnabled.boards.list.handler(async ({ context }) => {
        await ensureBoard(deps.prisma, context.actor.spaceId);
        const rows = await listBoards(deps.prisma, context.actor.spaceId);
        return rows.map(toBoardDto);
      }),
      get: boardEnabled.boards.get.handler(async ({ context }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        return toBoardDto(board);
      }),
      rename: boardEnabled.boards.rename.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const nextPrefix = input.ticketPrefix?.toUpperCase();
        if (nextPrefix !== undefined && nextPrefix !== board.ticketPrefix) {
          const tickets = await deps.prisma.ticket.count({
            where: { boardId: board.id, spaceId: context.actor.spaceId },
          });
          if (tickets > 0) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Cannot change the ticket prefix once tickets exist.",
            });
          }
        }
        const row = await deps.prisma.board.update({
          where: { id: board.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(nextPrefix !== undefined ? { ticketPrefix: nextPrefix } : {}),
          },
        });
        return toBoardDto(row);
      }),
      subscribe: boardEnabled.boards.subscribe.handler(async function* ({ context }) {
        const spaceId = context.actor.spaceId;
        const follow = deps.boardEvents.follow(spaceId, context.signal);
        // Board signals are transient, so a heartbeat stands in for liveness and
        // gives the client a periodic catch-up reload if a push was missed.
        let pending: Promise<IteratorResult<BoardEvent>> | undefined;
        let authorizedAt = Date.now();
        const assertStillAuthorized = async () => {
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        };
        try {
          while (!context.signal?.aborted) {
            pending ??= follow.next();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([
              pending,
              new Promise<"silent">((resolve) => {
                timer = setTimeout(() => resolve("silent"), HEARTBEAT_MS);
              }),
            ]).finally(() => clearTimeout(timer));
            await assertStillAuthorized();
            if (next === "silent") {
              yield { spaceId, createdAt: new Date().toISOString() };
              continue;
            }
            pending = undefined;
            if (next.done) return;
            yield next.value;
          }
        } finally {
          void follow.return(undefined).catch(() => {});
        }
      }),
    },
    tickets: {
      list: boardEnabled.tickets.list.handler(async ({ context, input }) => {
        const board = await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        const q = input.q?.trim();
        const where: Prisma.TicketWhereInput = {
          spaceId: context.actor.spaceId,
          boardId: board.id,
          ...(input.status ? { status: input.status } : {}),
          ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
          ...(q
            ? {
                OR: [
                  { title: { contains: q, mode: "insensitive" } },
                  { description: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        };
        const rows = await deps.prisma.ticket.findMany({
          where,
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        });
        return { tickets: rows.map((row) => toTicketDto(row, board.ticketPrefix)) };
      }),
      get: boardEnabled.tickets.get.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const row = await findTicket(deps.prisma, context.actor.spaceId, board, input);
        if (!row) {
          if (input.ref && !parseTicketRef(input.ref, board.ticketPrefix)) {
            throw new ORPCError("BAD_REQUEST", { message: "Invalid ticket reference." });
          }
          throw new IsolationError();
        }
        return toTicketDto(row, board.ticketPrefix);
      }),
      create: boardEnabled.tickets.create.handler(async ({ context, input }) => {
        await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        await repos.getBot(context.actor, input.assigneeBotId);
        const result = await createTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ownerBotId: input.assigneeBotId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      update: boardEnabled.tickets.update.handler(async ({ context, input }) => {
        if (input.assigneeBotId) await repos.getBot(context.actor, input.assigneeBotId);
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ownerBotId: input.assigneeBotId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      move: boardEnabled.tickets.move.handler(async ({ context, input }) => {
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      comment: boardEnabled.tickets.comment.handler(async ({ context, input }) => {
        const result = await commentTicket(ticketDeps, {
          id: input.ticketId,
          body: input.body,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.comment;
      }),
      comments: boardEnabled.tickets.comments.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await deps.prisma.ticket.findFirst({
          where: { id: input.ticketId, spaceId: context.actor.spaceId, boardId: board.id },
        });
        if (!ticket) throw new IsolationError();
        const rows = await listTicketComments(deps.prisma, context.actor.spaceId, ticket.id);
        return rows.map(toTicketCommentDto);
      }),
    },
    skills: {
      list: authed.skills.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.list(context.actor, input.botId);
      }),
      get: authed.skills.get.handler(async ({ context, input }) =>
        taughtSkills.get(context.actor, input.skillId),
      ),
      start: newWork.skills.start.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return taughtSkills.start(context.actor, input.botId, input.goal);
      }),
      appendEvent: authed.skills.appendEvent.handler(async ({ context, input }) =>
        taughtSkills.appendEvent(context.actor, input.skillId, input.event),
      ),
      snapshot: authed.skills.snapshot.handler(async ({ context, input }) =>
        taughtSkills.snapshot(context.actor, input.skillId),
      ),
      stop: authed.skills.stop.handler(async ({ context, input }) =>
        taughtSkills.stop(context.actor, input.skillId),
      ),
      updateDraft: authed.skills.updateDraft.handler(async ({ context, input }) =>
        taughtSkills.updateDraft(context.actor, input.skillId, {
          name: input.name,
          playbook: input.playbook,
        }),
      ),
      save: authed.skills.save.handler(async ({ context, input }) =>
        taughtSkills.save(context.actor, input.skillId, input.name),
      ),
      testRun: newWork.skills.testRun.handler(async ({ context, input }) =>
        taughtSkills.testRun(context.actor, input.skillId, input.prompt),
      ),
      remove: authed.skills.remove.handler(async ({ context, input }) =>
        taughtSkills.remove(context.actor, input.skillId),
      ),
    },
    agentSkills: {
      list: authed.agentSkills.list.handler(async ({ context }) => agentSkills.list(context.actor)),
      get: authed.agentSkills.get.handler(async ({ context, input }) => {
        try {
          return await agentSkills.get(context.actor, input);
        } catch (error) {
          if (error instanceof IsolationError)
            throw new ORPCError("NOT_FOUND", { message: "Skill not found." });
          throw error;
        }
      }),
      create: authed.agentSkills.create.handler(async ({ context, input }) =>
        agentSkills.create(context.actor, input),
      ),
      update: authed.agentSkills.update.handler(async ({ context, input }) =>
        agentSkills.update(context.actor, input),
      ),
      remove: authed.agentSkills.remove.handler(async ({ context, input }) =>
        agentSkills.remove(context.actor, input.skillId),
      ),
    },
    transfer: {
      start: transferProtocol.transfer.start.handler(({ context, input }) =>
        transfer.start(context, input),
      ),
      preview: transferProtocol.transfer.preview.handler(({ context, input }) =>
        transfer.preview(context, input),
      ),
      propose: transferProtocol.transfer.propose.handler(({ context, input }) =>
        transfer.propose(context, input),
      ),
      approve: transferProtocol.transfer.approve.handler(({ context, input }) =>
        transfer.approve(context, input),
      ),
      commit: transferProtocol.transfer.commit.handler(({ context, input }) =>
        transfer.commit(context, input),
      ),
      status: transferProtocol.transfer.status.handler(({ context, input }) =>
        transfer.status(context, input),
      ),
      recent: transferProtocol.transfer.recent.handler(({ context, input }) =>
        transfer.recent(context, input),
      ),
      cancel: transferProtocol.transfer.cancel.handler(({ context, input }) =>
        transfer.cancel(context, input),
      ),
    },
    botPackages: {
      preview: authed.botPackages.preview.handler(({ context, input }) =>
        botPackages.preview(context, input),
      ),
      import: authed.botPackages.import.handler(({ context, input }) =>
        botPackages.import(context, input),
      ),
      status: authed.botPackages.status.handler(({ context, input }) =>
        botPackages.status(context, input),
      ),
      recent: authed.botPackages.recent.handler(({ context }) => botPackages.recent(context)),
      forBot: authed.botPackages.forBot.handler(({ context, input }) =>
        botPackages.forBot(context, input),
      ),
      resume: authed.botPackages.resume.handler(({ context, input }) =>
        botPackages.resume(context, input),
      ),
      cancel: authed.botPackages.cancel.handler(({ context, input }) =>
        botPackages.cancel(context, input),
      ),
      activateSkill: authed.botPackages.activateSkill.handler(({ context, input }) =>
        botPackages.activateSkill(context, input),
      ),
      export: authed.botPackages.export.handler(({ context, input }) =>
        botPackages.export(context, input),
      ),
    },
    plugins: {
      search: authed.plugins.search.handler(async ({ context, input }) => {
        context.signal?.throwIfAborted();
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("UNAUTHORIZED");
        try {
          const result = await pluginMarketplace.search(input, context.signal);
          context.signal?.throwIfAborted();
          if (context.stillAuthorized && !(await context.stillAuthorized()))
            throw new ORPCError("UNAUTHORIZED");
          return result;
        } catch (error) {
          if (error instanceof PluginMarketplaceCursorError)
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          throw error;
        }
      }),
      list: authed.plugins.list.handler(({ context }) => pluginInstalls.list(context)),
      preview: authed.plugins.preview.handler(({ context, input }) =>
        pluginInstalls.preview(context, input),
      ),
      install: authed.plugins.install.handler(({ context, input }) =>
        pluginInstalls.install(context, input),
      ),
      uninstall: authed.plugins.uninstall.handler(async ({ context, input }) => {
        context.signal?.throwIfAborted();
        if (context.stillAuthorized && !(await context.stillAuthorized()))
          throw new ORPCError("UNAUTHORIZED");
        try {
          return await pluginUninstaller.uninstall(context.actor, input);
        } catch (error) {
          if (error instanceof IsolationError)
            throw new ORPCError("NOT_FOUND", { message: "Plugin installation not found." });
          throw error;
        }
      }),
    },
    capabilities: {
      previewOpenApi: authed.capabilities.previewOpenApi.handler(({ context, input }) =>
        openApiImports.preview(context, input),
      ),
      confirmOpenApi: authed.capabilities.confirmOpenApi.handler(({ context, input }) =>
        openApiImports.confirm(context, input),
      ),
      openApiReceipt: authed.capabilities.openApiReceipt.handler(({ context, input }) =>
        openApiImports.receipt(context, input.reviewToken),
      ),
      list: authed.capabilities.list.handler(async ({ context }) => {
        const rows = await deps.prisma.capabilityInstall.findMany({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            NOT: { kind: "plugin", clientNonce: { not: null }, status: { not: "installed" } },
          },
        });
        return rows.map((row) => ({
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: row.config as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      catalogSearch: authed.capabilities.catalogSearch.handler(async ({ context, input }) => {
        const baseUrl =
          deps.env.integrationsCatalogUrl ??
          (input.usePublicCatalog ? "https://integrations.sh" : undefined);
        if (!baseUrl) return { enabled: false, results: [] };
        try {
          const results = await searchIntegrationCatalog({
            baseUrl,
            query: input.query,
            signal: context.signal ?? new AbortController().signal,
            fetch: deps.remoteConnectors?.fetch,
          });
          return { enabled: true, results };
        } catch (error) {
          throw new ORPCError("BAD_GATEWAY", {
            message: error instanceof Error ? error.message : "Integration catalog search failed",
          });
        }
      }),
      install: authed.capabilities.install.handler(async ({ context, input }) => {
        if (input.kind === "plugin")
          throw new ORPCError("BAD_REQUEST", {
            message: "Preview the GitHub plugin before installing.",
          });
        let source = input.source.trim();
        let config = input.config;
        const credential = input.credential?.trim() || undefined;
        if (
          credential &&
          credential.length >= 8 &&
          (source.includes(credential) || containsSecret(config, [credential]))
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Put credentials only in the encrypted credential field",
          });
        }
        if (JSON.stringify(config).length > 2_000_000) {
          throw new ORPCError("BAD_REQUEST", { message: "Capability configuration is too large" });
        }
        if (
          credential &&
          input.kind !== "mcp" &&
          input.kind !== "api" &&
          input.kind !== "graphql"
        ) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Credentials are only accepted for MCP, API, and GraphQL tool sources",
          });
        }
        try {
          if (input.kind === "mcp") {
            if (config.preset === "treg") {
              source = "https://treg.to/mcp/";
              config = { ...config, preset: "treg", auth: { type: "bearer" } };
            }
            const verified = await verifyMcpInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            config = verified.config;
          }
          if (input.kind === "api") {
            const prepared = await prepareApiInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
          if (input.kind === "graphql") {
            const prepared = await prepareGraphqlInstall({
              source,
              config,
              credential,
              signal: context.signal,
              remote: deps.remoteConnectors,
              allowPrivateEndpoint: mayUsePrivateEndpoint(context.actor, deps),
            });
            source = prepared.source;
            config = prepared.config;
          }
        } catch (error) {
          const message = sanitizeComposioError(error);
          throw new ORPCError("BAD_REQUEST", {
            message: credential ? message.split(credential).join("[redacted]") : message,
          });
        }
        const stored = credential
          ? await deps.secrets.put(credential, {
              operationId: "capabilities.install",
              traceId: "capabilities.install",
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              signal: context.signal ?? new AbortController().signal,
            })
          : undefined;
        const digest = `sha256:${createHash("sha256")
          .update(JSON.stringify({ kind: input.kind, source, config }))
          .digest("hex")}`;
        const row = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
          deps.prisma.$transaction(async (tx) => {
            if (stored) {
              await tx.secret.create({
                data: {
                  id: stored.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  kind: "connector",
                  ciphertext: stored.ciphertext,
                },
              });
            }
            return tx.capabilityInstall.create({
              data: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                kind: input.kind,
                name: input.name.trim(),
                source,
                secretId: stored?.id,
                config: config as Prisma.InputJsonValue,
                digest,
                version: "1.0.0",
              },
            });
          }),
        );
        if (row.secretId) {
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "capability_install", ids: [row.id] },
            "credential.created",
            row.createdAt,
          );
        }
        return {
          id: row.id,
          kind: row.kind as "skill" | "plugin" | "mcp" | "api" | "connection",
          name: row.name,
          source: row.source,
          version: row.version,
          digest: row.digest,
          secretConfigured: Boolean(row.secretId),
          config: row.config as Record<string, unknown>,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.capabilities.remove.handler(async ({ context, input }) => {
        const { spaceId, userId } = context.actor;
        const deletion = await deps.prisma.$transaction(
          async (tx) => {
            const where = { id: input.id, spaceId, userId };
            const existing = await tx.capabilityInstall.findFirst({
              where,
              select: { kind: true, clientNonce: true, secretId: true },
            });
            if (!existing) return null;
            if (existing.kind === "plugin" && existing.clientNonce !== null)
              throw new ORPCError("BAD_REQUEST", {
                message: "Use plugin uninstall to remove this installation.",
              });
            const { secretId } = existing;
            // Lock the credential before unlinking so shared removals and Space cleanup use the same order.
            if (secretId)
              await tx.$queryRaw`
                SELECT id FROM secrets WHERE id = ${secretId}
                  AND "spaceId" = ${spaceId} AND "userId" = ${userId} FOR UPDATE`;
            const unlinked = await tx.capabilityInstall.deleteMany({ where });
            if (unlinked.count !== 1 || !secretId) return null;
            const shared = await tx.capabilityInstall.count({ where: { secretId } });
            if (shared > 0) return null;
            const removed = await tx.secret.deleteMany({
              where: { id: secretId, spaceId, userId },
            });
            return removed.count === 1 ? { id: input.id, happenedAt: new Date() } : null;
          },
          // After waiting for the credential lock, count references against the latest commits.
          { isolationLevel: "ReadCommitted" },
        );
        if (deletion) {
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "capability_install", ids: [deletion.id] },
            "credential.deleted",
            deletion.happenedAt,
          );
        }
        return { ok: true as const };
      }),
    },
    mcp: {
      servers: {
        list: authed.mcp.servers.list.handler(async ({ context }) => {
          const rows = await deps.prisma.mcpServer.findMany({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
            orderBy: [{ name: "asc" }, { createdAt: "asc" }],
          });
          const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
          const secrets = secretIds.length
            ? await deps.prisma.secret.findMany({
                where: {
                  id: { in: secretIds },
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
                select: { id: true, ciphertext: true },
              })
            : [];
          const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
          return Promise.all(
            rows.map(async (row) => {
              let oauthStatus: McpServer["oauthStatus"] = "none";
              let stdioOAuthConfigured: boolean | undefined;
              if (row.secretId) {
                const ciphertext = ciphertextById.get(row.secretId);
                if (!ciphertext) oauthStatus = "unknown";
                else {
                  try {
                    if (row.transport === "stdio") {
                      ({ oauthStatus, stdioOAuthConfigured } = await mcpOAuth.summaryForCiphertext(
                        ciphertext,
                        row.secretId,
                      ));
                    } else {
                      oauthStatus = await mcpOAuth.statusForCiphertext(ciphertext, row.secretId);
                    }
                  } catch {
                    oauthStatus = "unknown";
                  }
                }
              }
              return mcpServerDto(row, oauthStatus, stdioOAuthConfigured);
            }),
          );
        }),
        check: authed.mcp.servers.check.handler(async ({ context, input }) => {
          if (!deps.mcpConnector) throw new ORPCError("NOT_IMPLEMENTED");
          const server = await deps.prisma.mcpServer.findFirst({
            where: {
              id: input.id,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              enabled: true,
            },
          });
          if (!server) throw new IsolationError();
          const health = await deps.mcpConnector.check(
            server,
            connectionContext(context.actor, "mcp.servers.check", context.signal),
          );
          const current = await deps.prisma.mcpServer.findFirst({
            where: {
              id: server.id,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              enabled: true,
              revision: server.revision,
            },
            select: { id: true },
          });
          if (!current)
            throw new ORPCError("CONFLICT", {
              message: "MCP server changed during the check; retry",
            });
          return health;
        }),
        create: authed.mcp.servers.create.handler(async ({ context, input }) => {
          let secretPayload: string | null;
          if (input.transport === "stdio") {
            assertMcpStdioOwner(context.actor);
            assertMcpStdioCommand(input.command, deps.env);
            await assertMcpStdioMaterial(input, deps);
            const material = buildMcpStdioMaterial({}, { ...input, clearCredential: false });
            secretPayload = Object.keys(material).length ? JSON.stringify(material) : null;
          } else {
            await assertMcpRemoteEndpoint(input.endpoint, context.actor, deps);
            secretPayload = buildMcpCredentialBlob(input);
          }
          const stored = secretPayload
            ? await deps.secrets.put(
                secretPayload,
                computerContext(context.actor, "mcp", "mcp.create"),
              )
            : null;
          const row = await persistPreparedSecret(
            deps.prisma,
            deps.secrets,
            stored ?? undefined,
            () =>
              deps.prisma.$transaction(async (tx) => {
                if (stored) {
                  await tx.secret.create({
                    data: {
                      id: stored.id,
                      userId: context.actor.userId,
                      spaceId: context.actor.spaceId,
                      kind: "mcp",
                      ciphertext: stored.ciphertext,
                    },
                  });
                }
                return tx.mcpServer.create({
                  data: {
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    slug: input.slug,
                    name: input.name,
                    description: input.description,
                    transport: input.transport,
                    endpoint: "endpoint" in input ? input.endpoint : null,
                    command: "command" in input ? input.command : null,
                    args: ("args" in input ? (input.args ?? []) : []) as Prisma.InputJsonValue,
                    env: ("env" in input
                      ? Object.fromEntries(Object.keys(input.env ?? {}).map((key) => [key, true]))
                      : {}) as Prisma.InputJsonValue,
                    headers: ("headers" in input
                      ? Object.fromEntries(Object.keys(input.headers).map((key) => [key, true]))
                      : {}) as Prisma.InputJsonValue,
                    secretId: stored?.id,
                    enabled: input.enabled,
                    verbatimResults: input.verbatimResults ?? false,
                    allowAllTools: false,
                    allowedTools: [],
                  },
                });
              }),
          );
          if (stored) {
            await recordCredentialAudit(
              deps.prisma,
              context.actor,
              { type: "mcp_server", ids: [row.id] },
              "credential.created",
              row.createdAt,
            );
          }
          return mcpServerDto(
            row,
            await mcpOAuth.statusFor(row, context.actor),
            input.transport === "stdio" ? Boolean(input.oauthClient) : undefined,
          );
        }),
        setTools: authed.mcp.servers.setTools.handler(async ({ context, input }) => {
          const { row, seqs, policyChange } = await withTransactionRetry(() =>
            deps.prisma.$transaction(
              async (tx) => {
                const existing = await tx.mcpServer.findFirst({
                  where: {
                    id: input.id,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                  },
                });
                if (!existing) throw new IsolationError();
                await lockActivePluginChild(tx, existing, context.actor);
                const updated = await tx.mcpServer.updateMany({
                  where: {
                    id: existing.id,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    revision: input.revision,
                  },
                  data: {
                    allowAllTools: input.allowAllTools,
                    allowedTools: [...new Set(input.allowedTools)],
                    ...(input.verbatimResults === undefined
                      ? {}
                      : { verbatimResults: input.verbatimResults }),
                    revision: { increment: 1 },
                  },
                });
                if (updated.count !== 1)
                  throw new ORPCError("CONFLICT", {
                    message: "MCP server changed; reload its tool settings",
                  });
                const row = await tx.mcpServer.findFirstOrThrow({
                  where: {
                    id: existing.id,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                  },
                });
                const seqs =
                  row.enabled && hasMcpTools(row)
                    ? await connectPendingMcpApprovals(tx, context.actor, { serverId: row.id })
                    : await revertConnectedMcpApprovals(
                        onboardingDeps,
                        context.actor,
                        { serverId: row.id, status: "pending" },
                        tx,
                      );
                const before = new Set(mcpToolNames(existing.allowedTools));
                const after = new Set(mcpToolNames(row.allowedTools));
                const policyChanged =
                  existing.allowAllTools !== row.allowAllTools ||
                  (!row.allowAllTools &&
                    (before.size !== after.size || [...before].some((name) => !after.has(name))));
                return {
                  row,
                  seqs,
                  policyChange: policyChanged
                    ? {
                        allowAllTools: row.allowAllTools,
                        allowlistCount: row.allowAllTools ? null : after.size,
                      }
                    : null,
                };
              },
              { isolationLevel: "Serializable" },
            ),
          );
          if (policyChange)
            await recordMcpToolPolicyAudit(
              deps.prisma,
              context.actor,
              { serverId: row.id, ...policyChange },
              row.updatedAt,
            );
          for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
          return mcpServerDto(row, await mcpOAuth.statusFor(row, context.actor));
        }),
        update: authed.mcp.servers.update.handler(async ({ context, input }) => {
          const connection = "connection" in input ? input.connection : undefined;
          const stdio =
            "config" in input && input.config.transport === "stdio" ? input.config : undefined;
          const expectedRevision =
            connection?.revision ?? ("config" in input ? input.revision : undefined);
          const clearAllStdioCredentials =
            stdio?.clearCredential === true && stdio.oauthClient === null;
          const editsStdioCredentials = Boolean(
            stdio &&
              (stdio.clearCredential ||
                stdio.oauthClient !== undefined ||
                stdio.env !== undefined ||
                stdio.files !== undefined ||
                stdio.secret !== undefined),
          );
          if (stdio) assertMcpStdioOwner(context.actor);
          const credentialActor = {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
          };
          const patchHeaders = Object.keys(connection?.headerUpdates ?? {}).length > 0;
          const assertAuthorized = async () => {
            context.signal?.throwIfAborted();
            if (context.stillAuthorized && !(await context.stillAuthorized()))
              throw new ORPCError("UNAUTHORIZED");
          };
          if (connection) await assertAuthorized();
          for (let attempt = 0; attempt < (connection ? 1 : 5); attempt++) {
            const {
              existing,
              existingSecret,
              nextArgs,
              replaceCredentials,
              endpointChanged,
              disableOnly,
              disableAndClear,
            } = await deps.prisma.$transaction(async (tx) => {
              if (connection) await lockActiveMembership(tx, context.actor, context.sessionId);
              const existing = await tx.mcpServer.findFirst({
                where: {
                  id: input.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (!existing) throw new IsolationError();
              if (existing.transport === "stdio" && "config" in input)
                assertMcpStdioOwner(context.actor);
              if (stdio && existing.installId)
                throw new ORPCError("BAD_REQUEST", {
                  message: "Plugin MCP servers require a remote endpoint",
                });
              const previousArgs = Array.isArray(existing.args) ? existing.args.map(String) : [];
              const sameCommand = Boolean(
                stdio &&
                  existing.transport === "stdio" &&
                  existing.command?.trim() === stdio.command.trim(),
              );
              const nextArgs = stdio?.args ?? (sameCommand ? previousArgs : []);
              const endpointChanged =
                "config" in input &&
                !sameMcpEndpoint(
                  existing.endpoint,
                  "endpoint" in input.config ? input.config.endpoint : null,
                );
              const replaceCredentials =
                (existing.transport === "stdio") !== Boolean(stdio) ||
                Boolean(
                  stdio &&
                    (!sameCommand || JSON.stringify(nextArgs) !== JSON.stringify(previousArgs)),
                );
              if (
                "config" in input &&
                expectedRevision === undefined &&
                (replaceCredentials ||
                  editsStdioCredentials ||
                  (stdio?.enabled && !existing.enabled))
              ) {
                throw new ORPCError("BAD_REQUEST", {
                  message: "Reload the MCP server before changing its connection settings.",
                });
              }
              const deactivating = Boolean(
                stdio &&
                  !stdio.enabled &&
                  !replaceCredentials &&
                  (stdio.oauthClient === undefined || clearAllStdioCredentials) &&
                  (stdio.clearCredential ||
                    (stdio.files === undefined &&
                      stdio.env === undefined &&
                      stdio.secret === undefined)),
              );
              const disableOnly = deactivating && !stdio?.clearCredential;
              const disableAndClear = deactivating && stdio?.clearCredential === true;
              if (
                stdio &&
                (stdio.enabled ||
                  replaceCredentials ||
                  stdio.oauthClient ||
                  (!stdio.clearCredential &&
                    (Object.keys(stdio.env ?? {}).length ||
                      Object.keys(stdio.files ?? {}).length ||
                      stdio.secret)))
              ) {
                assertMcpStdioCommand(stdio.command, deps.env);
              }
              await lockActivePluginChild(tx, existing, context.actor);
              if (expectedRevision !== undefined && existing.revision !== expectedRevision)
                throw new ORPCError("CONFLICT", {
                  message: "MCP server changed; reload its connection settings",
                });
              if (connection && existing.transport === "stdio")
                throw new ORPCError("BAD_REQUEST", {
                  message: "A remote MCP server is required",
                });
              const existingSecret =
                existing.secretId && (!connection || patchHeaders)
                  ? await tx.secret.findFirst({
                      where: {
                        id: existing.secretId,
                        spaceId: context.actor.spaceId,
                        userId: context.actor.userId,
                      },
                    })
                  : null;
              return {
                existing,
                existingSecret,
                nextArgs,
                replaceCredentials,
                endpointChanged,
                disableOnly,
                disableAndClear,
              };
            });
            let existingMaterial: McpSecretMaterial = {};
            let clearFailure: "unavailable" | "unreadable" | undefined;
            const remoteEndpointMoved = existing.transport !== "stdio" && endpointChanged;
            const clearsRemoteCredentials =
              "config" in input && input.config.clearCredential === true;
            const editsRemoteCredentials =
              "secret" in input ||
              ("config" in input &&
                input.config.transport !== "stdio" &&
                (Boolean(input.config.secret?.trim()) || input.config.headers !== undefined));
            const requireStoredMaterial =
              (connection && patchHeaders) ||
              (existing.transport !== "stdio" &&
                !clearsRemoteCredentials &&
                (remoteEndpointMoved || editsRemoteCredentials)) ||
              (existing.transport === "stdio" &&
                !disableOnly &&
                !replaceCredentials &&
                !clearAllStdioCredentials);
            const credentialReadFailed = (failure: "unavailable" | "unreadable") => {
              if (disableAndClear) clearFailure = failure;
              else if (requireStoredMaterial)
                throw new ORPCError("SERVICE_UNAVAILABLE", {
                  message:
                    stdio && failure === "unreadable"
                      ? "Stored MCP credentials are missing or unreadable. Remove and add the server again to replace its credentials."
                      : "Stored MCP credentials are unavailable. Retry this setting.",
                });
            };
            if (existing.secretId && !existingSecret && !clearAllStdioCredentials)
              credentialReadFailed("unreadable");
            if (
              existingSecret &&
              !disableOnly &&
              (!replaceCredentials || remoteEndpointMoved) &&
              !clearAllStdioCredentials
            ) {
              let plaintext: string | undefined;
              try {
                plaintext = await deps.secrets.load(existingSecret.ciphertext, existingSecret.id);
              } catch (error) {
                credentialReadFailed(
                  error instanceof SecretStoreUnavailableError ? "unavailable" : "unreadable",
                );
              }
              if (plaintext !== undefined) {
                try {
                  if (connection) existingMaterial = parseMcpConnectionMaterial(plaintext);
                  else if (existing.transport === "stdio")
                    existingMaterial = parseMcpStdioMaterial(plaintext);
                  else existingMaterial = parseMcpRemoteMaterial(plaintext);
                } catch {
                  // Misformatted plaintext cannot follow a move. A failed load
                  // above remains a storage failure, even on a move.
                  if (!remoteEndpointMoved) credentialReadFailed("unreadable");
                }
              }
            }
            const config: McpServerUpdateConfigInput =
              "config" in input
                ? input.config
                : {
                    slug: existing.slug,
                    name: existing.name,
                    description: existing.description,
                    enabled: connection?.enabled ?? existing.enabled,
                    verbatimResults: existing.verbatimResults,
                    transport: existing.transport as "streamable_http" | "sse",
                    endpoint: existing.endpoint!,
                    ...("secret" in input ? { secret: input.secret } : {}),
                  };
            if (!("config" in input) && existing.transport === "stdio") {
              throw new ORPCError("BAD_REQUEST", { message: "A remote MCP server is required" });
            }
            const nextEndpoint = "endpoint" in config ? config.endpoint : null;
            if (endpointChanged) {
              await assertMcpRemoteEndpoint(nextEndpoint, context.actor, deps);
            }
            let update: McpMaterialUpdate;
            if (
              disableOnly ||
              clearFailure ||
              (stdio && !replaceCredentials && !editsStdioCredentials)
            ) {
              update = { action: "keep" };
            } else if (connection) {
              try {
                update = buildMcpConnectionMaterial(existingMaterial, connection.headerUpdates);
              } catch {
                throw new ORPCError("BAD_REQUEST", { message: "Invalid MCP connection headers" });
              }
            } else {
              update = buildMcpUpdateMaterial(existingMaterial, config, {
                replaceCredentials: replaceCredentials || endpointChanged,
              });
            }
            const nextMaterial = update.action === "store" ? update.material : existingMaterial;
            const writeRevision = expectedRevision ?? (stdio ? existing.revision : undefined);
            if (stdio && !disableOnly && !disableAndClear)
              await assertMcpStdioMaterial(
                { ...nextMaterial, args: nextArgs },
                deps,
                replaceCredentials ? undefined : existingMaterial.oauthClient,
              );
            if (connection) await assertAuthorized();
            const hasPreparedMaterial =
              update.action === "store" && Object.keys(update.material).length > 0;
            const reservation =
              hasPreparedMaterial && existing.installId
                ? await mcpOAuth.reservePluginCredential(existing.installId, credentialActor)
                : undefined;
            let retired: string | undefined;
            try {
              const stored =
                update.action === "store" && Object.keys(update.material).length > 0
                  ? await deps.secrets
                      .put(
                        JSON.stringify(update.material),
                        computerContext(context.actor, "mcp", "mcp.update"),
                        reservation
                          ? { recordId: reservation.id, recoveryRef: reservation.recoveryRef }
                          : undefined,
                      )
                      .catch((error: unknown) => {
                        if (!disableAndClear) throw error;
                        clearFailure = "unavailable";
                        return null;
                      })
                  : null;
              const clearing =
                !clearFailure &&
                update.action === "store" &&
                Object.keys(update.material).length === 0;
              const row = await persistPreparedSecret(
                deps.prisma,
                deps.secrets,
                stored ?? undefined,
                async () => {
                  if (reservation && stored && existing.installId) {
                    if (stored.id !== reservation.id)
                      throw new ORPCError("CONFLICT", {
                        message: "Could not prepare MCP credentials. Reload this setting.",
                      });
                    await mcpOAuth.resolvePluginCredential(
                      existing.installId,
                      credentialActor,
                      stored,
                    );
                  }
                  if (connection) await assertAuthorized();
                  return deps.prisma.$transaction(async (tx) => {
                    if (connection)
                      await lockActiveMembership(tx, context.actor, context.sessionId);
                    const parent = await lockActivePluginChild(tx, existing, context.actor);
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${input.id}))`;
                    const current = await tx.mcpServer.findFirst({
                      where: {
                        id: input.id,
                        spaceId: context.actor.spaceId,
                        userId: context.actor.userId,
                      },
                    });
                    if (!current) throw new IsolationError();
                    if (
                      current.revision !== existing.revision ||
                      current.secretId !== existing.secretId ||
                      current.endpoint !== existing.endpoint
                    )
                      return null;
                    if (current.secretId)
                      await tx.$queryRaw`SELECT id FROM secrets WHERE id = ${current.secretId} FOR UPDATE`;
                    const secret = current.secretId
                      ? await tx.secret.findFirst({
                          where: {
                            id: current.secretId,
                            spaceId: context.actor.spaceId,
                            userId: context.actor.userId,
                          },
                        })
                      : null;
                    if (
                      (!connection || patchHeaders) &&
                      secret?.ciphertext !== existingSecret?.ciphertext
                    )
                      return null;
                    if (stored) {
                      await tx.secret.create({
                        data: {
                          id: stored.id,
                          userId: context.actor.userId,
                          spaceId: context.actor.spaceId,
                          kind: "mcp",
                          ciphertext: stored.ciphertext,
                        },
                      });
                    }
                    const updated = await tx.mcpServer
                      .update({
                        where: {
                          id: existing.id,
                          ...(writeRevision === undefined ? {} : { revision: writeRevision }),
                        },
                        data: {
                          ...(clearFailure
                            ? {}
                            : connection
                              ? {
                                  ...(patchHeaders && update.action === "store"
                                    ? {
                                        headers: Object.fromEntries(
                                          Object.keys(update.material.headers ?? {}).map((key) => [
                                            key,
                                            true,
                                          ]),
                                        ) as Prisma.InputJsonValue,
                                      }
                                    : {}),
                                }
                              : {
                                  slug: config.slug,
                                  name: config.name,
                                  description: config.description,
                                  transport: config.transport,
                                  endpoint: nextEndpoint,
                                  command: "command" in config ? config.command : null,
                                  args: nextArgs as Prisma.InputJsonValue,
                                  env: (disableOnly
                                    ? current.env
                                    : stdio
                                      ? Object.fromEntries(
                                          Object.keys(nextMaterial.env ?? {}).map((key) => [
                                            key,
                                            true,
                                          ]),
                                        )
                                      : {}) as Prisma.InputJsonValue,
                                  headers: (config.transport === "stdio"
                                    ? {}
                                    : update.action === "store" || config.headers !== undefined
                                      ? Object.fromEntries(
                                          Object.keys(nextMaterial.headers ?? {}).map((key) => [
                                            key,
                                            true,
                                          ]),
                                        )
                                      : current.headers) as Prisma.InputJsonValue,
                                }),
                          enabled: config.enabled,
                          ...(replaceCredentials ? { allowAllTools: false, allowedTools: [] } : {}),
                          ...(clearFailure || config.verbatimResults === undefined
                            ? {}
                            : { verbatimResults: config.verbatimResults }),
                          revision: { increment: 1 },
                          ...(stored
                            ? { secretId: stored.id }
                            : clearing
                              ? { secretId: null }
                              : {}),
                        },
                      })
                      .catch((error: unknown) => {
                        if (
                          writeRevision !== undefined &&
                          error instanceof Prisma.PrismaClientKnownRequestError &&
                          error.code === "P2025"
                        ) {
                          throw new ORPCError("CONFLICT", {
                            message: "MCP server changed; reload its connection settings",
                          });
                        }
                        throw error;
                      });
                    if (parent?.kind === "plugin" && parent.clientNonce !== null) {
                      const entries = readPluginCleanupRefs(parent.cleanupRefs).filter(
                        (entry) => entry.id !== reservation?.id,
                      );
                      if ((stored || clearing) && secret && secret.id !== stored?.id) {
                        retired = secret.id;
                        if (!entries.some((entry) => entry.id === secret.id))
                          entries.push({ id: secret.id, ref: secret.ciphertext });
                      }
                      await tx.capabilityInstall.update({
                        where: { id: parent.id },
                        data: { cleanupRefs: entries as Prisma.InputJsonArray },
                      });
                    } else if ((stored || clearing) && existing.secretId)
                      await tx.secret.deleteMany({
                        where: {
                          id: existing.secretId,
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                        },
                      });
                    if (endpointChanged)
                      await tx.mcpOAuthSession.deleteMany({
                        where: {
                          serverId: current.id,
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                        },
                      });
                    const seqs = replaceCredentials
                      ? await dismissMcpServerApprovals(
                          onboardingDeps,
                          context.actor,
                          updated.id,
                          tx,
                        )
                      : current.enabled === updated.enabled
                        ? []
                        : updated.enabled && hasMcpTools(updated)
                          ? await connectPendingMcpApprovals(tx, context.actor, {
                              serverId: updated.id,
                            })
                          : await revertConnectedMcpApprovals(
                              onboardingDeps,
                              context.actor,
                              { serverId: updated.id, status: "pending" },
                              tx,
                            );
                    let credentialAction: ReturnType<typeof remoteStaticCredentialChange>;
                    if (
                      current.endpoint !== null &&
                      updated.endpoint !== null &&
                      current.secretId !== updated.secretId
                    ) {
                      if (updated.secretId === null && secret) {
                        credentialAction = "credential.deleted";
                      } else if (remoteEndpointMoved && updated.secretId !== null) {
                        credentialAction = secret ? "credential.changed" : "credential.created";
                      } else {
                        credentialAction = remoteStaticCredentialChange(
                          existingMaterial,
                          nextMaterial,
                        );
                      }
                    }
                    return { server: updated, seqs, credentialAction };
                  });
                },
              );
              if (row) {
                if (row.credentialAction) {
                  await recordCredentialAudit(
                    deps.prisma,
                    context.actor,
                    { type: "mcp_server", ids: [row.server.id] },
                    row.credentialAction,
                    row.server.updatedAt,
                  );
                }
                for (const event of row.seqs) await deps.events.notify(event.threadId, event.seq);
                if (clearFailure)
                  throw new ORPCError("SERVICE_UNAVAILABLE", {
                    message:
                      clearFailure === "unreadable"
                        ? "MCP server was disabled. Its stored credentials are missing or unreadable. Remove and add the server again to replace its credentials."
                        : "MCP server was disabled. Its credentials could not be cleared. Reload the server and try again.",
                  });
                let oauthStatus: McpServer["oauthStatus"];
                if (disableOnly || disableAndClear)
                  oauthStatus = row.server.secretId ? "unknown" : "none";
                else if (!connection)
                  oauthStatus = await mcpOAuth.statusFor(row.server, context.actor);
                else {
                  oauthStatus = row.server.secretId ? "unknown" : "none";
                  if (patchHeaders && update.action === "store") {
                    try {
                      oauthStatus = mcpOAuth.statusForMaterial(update.material);
                    } catch {
                      // Saving succeeded; unreadable OAuth state is not a failed write.
                      oauthStatus = "unknown";
                    }
                  }
                }
                return mcpServerDto(
                  row.server,
                  oauthStatus,
                  stdio && !disableOnly && !disableAndClear
                    ? Boolean(nextMaterial.oauthClient)
                    : undefined,
                );
              }
            } finally {
              if (existing.installId) {
                if (reservation)
                  await mcpOAuth.releasePluginCredential(
                    existing.installId,
                    credentialActor,
                    reservation.id,
                  );
                if (retired)
                  await mcpOAuth.releasePluginCredential(
                    existing.installId,
                    credentialActor,
                    retired,
                  );
              }
            }
          }
          throw new ORPCError("CONFLICT", { message: "MCP credentials changed; retry" });
        }),
        remove: authed.mcp.servers.remove.handler(async ({ context, input }) => {
          const { spaceId, userId } = context.actor;
          const where = { id: input.id, spaceId, userId };
          const server = await deps.prisma.mcpServer.findFirst({
            where,
            select: { installId: true },
          });
          if (!server) throw new IsolationError();
          if (server.installId) {
            const parent = await deps.prisma.capabilityInstall.findFirst({
              where: { id: server.installId, kind: "plugin", clientNonce: { not: null } },
              select: { id: true },
            });
            if (parent)
              throw new ORPCError("BAD_REQUEST", {
                message: "Uninstall the plugin to remove its servers.",
              });
          }
          // Assignments cascade; the encrypted credential must go with the server.
          // Cards are closed first, including ones that were never assigned.
          const { seqs, deletedCredential } = await deps.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${input.id}))`;
            const seqs = await dismissMcpServerApprovals(
              onboardingDeps,
              context.actor,
              input.id,
              tx,
            );
            const { secretId } = await tx.mcpServer.delete({
              where,
              select: { secretId: true },
            });
            const deleted = secretId
              ? await tx.secret.deleteMany({ where: { id: secretId, spaceId, userId } })
              : null;
            return { seqs, deletedCredential: deleted?.count === 1 };
          });
          if (deletedCredential)
            await recordCredentialAudit(
              deps.prisma,
              context.actor,
              { type: "mcp_server", ids: [input.id] },
              "credential.deleted",
              new Date(),
            );
          for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
          return { ok: true as const };
        }),
      },
      assignments: {
        // Compatibility reads project the one server policy; no Bot assignment is persisted.
        all: authed.mcp.assignments.all.handler(async ({ context }) => {
          const [bots, servers] = await Promise.all([
            deps.prisma.bot.findMany({
              where: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                archivedAt: null,
              },
              select: { id: true },
            }),
            deps.prisma.mcpServer.findMany({
              where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
              orderBy: { createdAt: "asc" },
            }),
          ]);
          return bots.flatMap((bot) =>
            servers.filter(hasMcpTools).map((server) => sharedMcpAssignmentDto(server, bot.id)),
          );
        }),
        list: authed.mcp.assignments.list.handler(async ({ context, input }) => {
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!bot) throw new IsolationError();
          const servers = await deps.prisma.mcpServer.findMany({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
            orderBy: { createdAt: "asc" },
          });
          return servers
            .filter(hasMcpTools)
            .map((server) => sharedMcpAssignmentDto(server, bot.id));
        }),
        approve: authed.mcp.assignments.approve.handler(async ({ context, input }) => {
          if (input.revision === undefined)
            throw new ORPCError("CONFLICT", {
              message: "Open shared MCP server settings to confirm its current tools",
            });
          const row = await resolveMcpApprovalCards(
            onboardingDeps,
            context.actor,
            {
              botId: input.botId,
              serverId: input.serverId,
              status: "connected",
              threadId: input.threadId,
              serverRevision: input.revision,
            },
            async (tx, decision) => {
              if (!decision.assign)
                throw new ORPCError("CONFLICT", {
                  message: "MCP approval is no longer current; open its shared settings",
                });
              const [bot, server] = await Promise.all([
                tx.bot.findFirst({
                  where: {
                    id: input.botId,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                  },
                  select: { id: true },
                }),
                tx.mcpServer.findFirst({
                  where: {
                    id: input.serverId,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    enabled: true,
                  },
                }),
              ]);
              if (!bot || !server) throw new IsolationError();
              if (server.revision !== input.revision)
                throw new ORPCError("CONFLICT", {
                  message: "MCP server changed; open its shared settings",
                });
              // An old card must never widen an already configured shared allowlist.
              if (hasMcpTools(server)) return { value: server, sharedPolicyChanged: false };
              const value = await tx.mcpServer.update({
                where: { id: server.id },
                data: { allowAllTools: true, allowedTools: [], revision: { increment: 1 } },
              });
              return { value, sharedPolicyChanged: true };
            },
            async (tx) => {
              const server = await tx.mcpServer.findFirst({
                where: {
                  id: input.serverId,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (server) await lockActivePluginChild(tx, server, context.actor);
            },
          );
          if (!row) throw new IsolationError();
          return sharedMcpAssignmentDto(row, input.botId);
        }),
        dismiss: authed.mcp.assignments.dismiss.handler(async ({ context, input }) => {
          // A stale card dismissal never revokes an enabled shared server.
          await resolveMcpApprovalCards(onboardingDeps, context.actor, {
            botId: input.botId,
            serverId: input.serverId,
            status: "dismissed",
            threadId: input.threadId,
          });
          return { ok: true as const };
        }),
        replace: authed.mcp.assignments.replace.handler(async () => {
          // A stale per-Bot snapshot cannot safely replace a shared server policy.
          throw new ORPCError("BAD_REQUEST", { message: "Use shared MCP server tool settings" });
        }),
      },
      oauth: {
        begin: authed.mcp.oauth.begin.handler(async ({ context, input }) => {
          try {
            const expectedRedirect = new URL("/mcp/oauth/callback", deps.env.webOrigin).toString();
            if (new URL(input.redirectUri).toString() !== expectedRedirect) {
              throw new Error("MCP OAuth redirect URI is not allowed");
            }
            return await mcpOAuth.begin({
              ...input,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            });
          } catch (error) {
            throw new ORPCError("BAD_REQUEST", {
              message: error instanceof Error ? error.message : "Could not start MCP OAuth",
              ...(needsMcpOAuthClient(error) ? { data: { code: MCP_OAUTH_CLIENT_REQUIRED } } : {}),
            });
          }
        }),
        complete: authed.mcp.oauth.complete.handler(async ({ context, input }) => {
          try {
            const completed = await mcpOAuth.complete({
              ...input,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            });
            if (completed)
              await recordCredentialAudit(
                deps.prisma,
                context.actor,
                { type: "mcp_oauth", ids: [completed.serverId] },
                completed.action,
                new Date(),
              );
            return { ok: true as const };
          } catch (error) {
            throw new ORPCError("BAD_REQUEST", {
              message: error instanceof Error ? error.message : "Could not complete MCP OAuth",
            });
          }
        }),
        disconnect: authed.mcp.oauth.disconnect.handler(async ({ context, input }) => {
          const removed = await mcpOAuth.disconnect({
            ...input,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          });
          if (removed)
            await recordCredentialAudit(
              deps.prisma,
              context.actor,
              { type: "mcp_oauth", ids: [input.serverId] },
              "credential.deleted",
              new Date(),
            );
          return { ok: true as const };
        }),
      },
    },
    onboarding: {
      start: authed.onboarding.start.handler(async ({ context, input }) => {
        await startOnboarding(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      promptFocus: authed.onboarding.promptFocus.handler(async ({ context, input }) => {
        await promptFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      choose: authed.onboarding.choose.handler(async ({ context, input }) => {
        await chooseFocus(onboardingDeps, context.actor, input.botId, input.optionId);
        return { ok: true as const };
      }),
      dismissFocus: authed.onboarding.dismissFocus.handler(async ({ context, input }) => {
        await dismissFocus(onboardingDeps, context.actor, input.botId);
        return { ok: true as const };
      }),
      appConnected: authed.onboarding.appConnected.handler(async ({ context, input }) => {
        const card = await markAppConnected(
          onboardingDeps,
          context.actor,
          input.botId,
          input.provider,
          input.connectorId,
          input.messageId,
        );
        return { ok: true as const, ...card };
      }),
    },
    integrationSetup: {
      get: authed.integrationSetup.get.handler(async ({ context }) => {
        const canConfigure = context.actor.isDeploymentOwner;
        const providers = canConfigure
          ? await Promise.all(
              IntegrationProviderIdSchema.options.map(async (id) => ({
                id,
                configured: deps.integrationSettings
                  ? await deps.integrationSettings.configured(id)
                  : Boolean(deps.connectors.managed(id)),
              })),
            )
          : [];
        return {
          canConfigure,
          needsSetup: canConfigure && !providers.some((provider) => provider.configured),
          webUrl: new URL("/integrations/setup", deps.env.webOrigin).toString(),
          providers,
        };
      }),
      save: authed.integrationSetup.save.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.integrationSettings) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          await deps.integrationSettings.save(
            input,
            connectionContext(context.actor, "integrationSetup.save", context.signal),
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", {
            message: "Could not verify or save these credentials",
          });
        }
        return { ok: true as const };
      }),
    },
    nativeConnectors: {
      slackWebhookStatus: authed.nativeConnectors.slackWebhookStatus.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .status(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.slackWebhookStatus",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      saveSlackWebhook: authed.nativeConnectors.saveSlackWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .save(
              input,
              connectionContext(context.actor, "nativeConnectors.saveSlackWebhook", context.signal),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      disableSlackWebhook: authed.nativeConnectors.disableSlackWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .disable(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.disableSlackWebhook",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      notionWebhookStatus: authed.nativeConnectors.notionWebhookStatus.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .status(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.notionWebhookStatus",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      beginNotionWebhookSetup: authed.nativeConnectors.beginNotionWebhookSetup.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .begin(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.beginNotionWebhookSetup",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      revealNotionWebhookToken: authed.nativeConnectors.revealNotionWebhookToken.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .reveal(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.revealNotionWebhookToken",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      confirmNotionWebhookSetup: authed.nativeConnectors.confirmNotionWebhookSetup.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .confirm(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.confirmNotionWebhookSetup",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      disableNotionWebhook: authed.nativeConnectors.disableNotionWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .disable(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.disableNotionWebhook",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      status: authed.nativeConnectors.status.handler(async ({ context }) => {
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        return {
          canConfigure: context.actor.isDeploymentOwner ?? false,
          callbackUri: deps.nativeConnectors.configurations.callbackUri,
          configurations: await deps.nativeConnectors.configurations.statuses(
            context.actor.spaceId,
          ),
        };
      }),
      configuration: authed.nativeConnectors.configuration.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.configurations.configuration(
            input.id,
            true,
            context.actor.spaceId,
          );
        } catch {
          throw new ORPCError("NOT_FOUND");
        }
      }),
      save: authed.nativeConnectors.save.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.configurations.save(
            input,
            connectionContext(context.actor, "nativeConnectors.save", context.signal),
            true,
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "Could not save this application configuration. Check the fields and current revision.",
          });
        }
      }),
      begin: authed.nativeConnectors.begin.handler(async ({ context, input }) => {
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.connect(
            input,
            connectionContext(context.actor, "nativeConnectors.begin", context.signal),
          );
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message:
              error instanceof Error
                ? sanitizeComposioError(error)
                : "Could not begin this connection.",
          });
        }
      }),
    },
    connections: {
      catalog: authed.connections.catalog.handler(async ({ context, input }) => {
        const adapterContext = connectionContext(
          context.actor,
          "connections.catalog",
          context.signal,
        );
        const providers = input.connectorId
          ? [deps.connectors.managed(input.connectorId)].filter(
              (provider): provider is NonNullable<typeof provider> => Boolean(provider),
            )
          : deps.connectors.managedProviders();
        const catalogs = await Promise.all(
          providers.map(async (provider): Promise<ConnectorCatalogItem[]> => {
            try {
              const items = await provider.catalog(adapterContext, input.query);
              const nowConnected = items.filter((item) => item.connected).map((item) => item.slug);
              if (nowConnected.length > 0 && provider.describe().id !== "native") {
                await reconcilePendingConnections(
                  deps.prisma,
                  context.actor,
                  provider.describe().id,
                  nowConnected,
                ).catch((error) => {
                  getLogger().error(
                    `${provider.describe().id} pending-connection reconciliation failed`,
                    error,
                  );
                });
              }
              return items;
            } catch {
              return [];
            }
          }),
        );
        return catalogs.flat();
      }),
      list: authed.connections.list.handler(async ({ context }) => {
        await deps.nativeConnectors?.oauth.expireSessions(
          connectionContext(context.actor, "connections.list", context.signal),
        );
        const rows = await deps.prisma.connection.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
        });
        return rows.map((row) => ({
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      begin: authed.connections.begin.handler(async ({ context, input }) => {
        if (input.connectorId === "native")
          throw new ORPCError("BAD_REQUEST", {
            message: "Choose the native application's connection source first.",
          });
        const authRevision = randomUUID();
        const metadata = { authRevision, ...(input.reuseAppGrant && { chatAppGrant: true }) };
        const connector =
          deps.integrationSettings &&
          (input.connectorId === "composio" || input.connectorId === "pipedream")
            ? await deps.integrationSettings.resolve(input.connectorId)
            : deps.connectors.managed(input.connectorId);
        if (!connector) {
          throw new ORPCError("BAD_REQUEST", {
            message: `Connector ${input.connectorId} is not configured`,
          });
        }
        // Share the revoke scope lock so a slug-wide remote delete cannot miss a
        // row that is inserted after SELECT FOR UPDATE and before remote revoke.
        const row = await deps.prisma.$transaction(async (tx) => {
          await lockProviderConnectionScope(tx, context.actor, input.connectorId, input.provider);
          const existing = await tx.connection.findMany({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: input.connectorId,
              provider:
                input.reuseAppGrant && !input.connectionId
                  ? { equals: input.provider, mode: "insensitive" }
                  : input.provider,
            },
            select: { id: true, status: true, metadata: true },
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          });
          const target = input.connectionId
            ? existing.find((entry) => entry.id === input.connectionId)
            : undefined;
          const reusable =
            input.reuseAppGrant && !input.connectionId
              ? (existing.find((entry) => entry.status === "connected") ??
                existing.find(
                  (entry) =>
                    entry.status === "pending" &&
                    entry.metadata &&
                    typeof entry.metadata === "object" &&
                    !Array.isArray(entry.metadata) &&
                    entry.metadata.chatAppGrant === true,
                ))
              : undefined;
          if (reusable) return { id: reusable.id, reused: true };
          if (input.connectionId && !target) throw new IsolationError();
          if (target && target.status !== "error" && target.status !== "revoked") {
            throw new ORPCError("CONFLICT", {
              message: "Connection status changed; refresh and retry",
            });
          }
          // Reauthorization is a new grant. Old account references and queued work
          // must keep pointing to the original connection, even if login changes identity.
          const created = await tx.connection.create({
            data: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: input.connectorId,
              provider: input.provider,
              displayName: input.displayName,
              status: "pending",
              metadata,
            },
          });
          return { id: created.id, reused: false };
        });
        if (row.reused) {
          return { connectionId: row.id, authorizationUrl: null };
        }
        try {
          const auth = await connector.begin(
            { provider: input.provider, redirectUrl: `${deps.env.webOrigin}/app` },
            connectionContext(context.actor, "connections.begin", context.signal),
          );
          // Re-take the provider lock and only advance still-pending rows so a
          // concurrent revoke cannot be overwritten back to pending/connected.
          const applied = await deps.prisma.$transaction(async (tx) => {
            await lockProviderConnectionScope(tx, context.actor, input.connectorId, input.provider);
            const updated = await tx.connection.updateMany({
              where: {
                id: row.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                status: "pending",
              },
              data: {
                status: auth.authorizationUrl ? "pending" : "connected",
                providerRef: auth.state || null,
                metadata: { ...metadata, state: auth.state },
              },
            });
            return updated.count > 0;
          });
          if (!applied) {
            // Revoke won the race. Clean up without a provider-wide slug delete.
            const state = auth.state?.trim();
            const adapterContext = connectionContext(
              context.actor,
              "connections.begin",
              context.signal,
            );
            if (state && state !== input.provider) {
              // Composio browser OAuth stores an authorization-request id in
              // auth.state. Prefer canceling that pending request by id so the
              // authorization URL cannot later create an untracked remote. The
              // request id is the connected-account nanoid (INITIATED until OAuth
              // finishes). Fall back to resolving an ACTIVE account id only when
              // cancel is unavailable.
              const cancelAuthorizationRequest = (
                connector as {
                  cancelAuthorizationRequest?: (
                    requestId: string,
                    context: typeof adapterContext,
                  ) => Promise<void>;
                }
              ).cancelAuthorizationRequest;
              if (cancelAuthorizationRequest) {
                await cancelAuthorizationRequest(state, adapterContext).catch(() => undefined);
              } else {
                const resolveAccountId = (
                  connector as {
                    resolveConnectedAccountId?: (
                      userId: string,
                      slug: string,
                      currentRef: string | null | undefined,
                      excludeIds?: string[],
                      spaceId?: string,
                    ) => Promise<string | undefined>;
                  }
                ).resolveConnectedAccountId;
                let revokeRef = state;
                if (resolveAccountId) {
                  const resolved = await resolveAccountId(
                    context.actor.userId,
                    input.provider,
                    state,
                    [],
                    context.actor.spaceId,
                  ).catch(() => undefined);
                  if (!resolved) {
                    revokeRef = "";
                  } else {
                    revokeRef = resolved;
                  }
                }
                if (revokeRef) {
                  await connector.revoke(revokeRef, adapterContext).catch(() => undefined);
                }
              }
            } else if (state === input.provider) {
              // Pipedream begin only returns the app slug. Drop remotes that no
              // remaining local row still references so a lost race cannot leave
              // an orphan authorization, without wiping sibling accounts.
              const revokeUnreferenced = (
                connector as {
                  revokeUnreferencedAccounts?: (
                    slug: string,
                    keepAccountIds: string[],
                    context: ReturnType<typeof connectionContext>,
                  ) => Promise<void>;
                }
              ).revokeUnreferencedAccounts;
              if (revokeUnreferenced) {
                // Hold the provider lock across the keep-id snapshot and remote
                // cleanup so a concurrent complete cannot persist a providerRef
                // that this cleanup then deletes as unreferenced.
                await deps.prisma
                  .$transaction(
                    async (tx) => {
                      await lockProviderConnectionScope(
                        tx,
                        context.actor,
                        input.connectorId,
                        input.provider,
                      );
                      const kept = await tx.connection.findMany({
                        where: {
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                          connectorId: input.connectorId,
                          provider: input.provider,
                          status: { in: ["connected", "pending", "error"] },
                        },
                        select: { providerRef: true },
                      });
                      const { keepIds, canRevokeUnreferenced } = concreteKeepAccountIds(
                        kept.map((entry) => entry.providerRef),
                        input.provider,
                      );
                      // Skip while any sibling still lacks a concrete account id —
                      // otherwise slug-only pending refs are dropped from keepIds and
                      // revokeUnreferencedAccounts deletes that sibling's remote auth.
                      if (!canRevokeUnreferenced) return;
                      await revokeUnreferenced(input.provider, keepIds, adapterContext);
                    },
                    { timeout: 60_000 },
                  )
                  .catch(() => undefined);
              }
            }
            throw new IsolationError();
          }
          if (!auth.authorizationUrl) {
            await recordConnectionActivationAudit(deps.prisma, context.actor, [row.id], new Date());
          }
          return { connectionId: row.id, authorizationUrl: auth.authorizationUrl };
        } catch (error) {
          if (error instanceof IsolationError) throw error;
          await deps.prisma.connection.updateMany({
            where: {
              id: row.id,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              status: "pending",
            },
            data: { status: "error" },
          });
          throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
        }
      }),
      complete: authed.connections.complete.handler(async ({ context, input }) => {
        const existing = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (existing.connectorId === "native")
          return {
            id: existing.id,
            connectorId: existing.connectorId,
            provider: existing.provider,
            displayName: existing.displayName,
            remoteAccountId: existing.status === "connected" ? existing.providerRef : null,
            status: existing.status as "pending" | "connected" | "revoked" | "error",
            capabilities: [],
            createdAt: existing.createdAt.toISOString(),
          };
        const connector = deps.connectors.managed(existing.connectorId);
        if (!connector) {
          throw new ORPCError("BAD_REQUEST", {
            message: `Connector ${existing.connectorId} is not configured`,
          });
        }
        const prepared =
          existing.status !== "connected"
            ? await prepareManagedConnectorForTransaction(connector)
            : { provider: connector, resolveConnectedAccountId: undefined, recheck: undefined };
        const transactionConnector = prepared.provider;
        if (!transactionConnector)
          throw new ORPCError("BAD_REQUEST", { message: "Integration provider is not configured" });
        let row = existing;
        let connectedNow = false;
        if (existing.status !== "connected" && existing.status !== "error") {
          // Hold the provider lock across remote completion, account-id resolution,
          // providerRef persistence, and any overlapping revokeUnreferenced cleanup
          // so a concurrent begin-loss cleanup cannot delete the account we are about
          // to persist.
          row = await deps.prisma.$transaction(
            async (tx) => {
              await lockProviderConnectionScope(
                tx,
                context.actor,
                existing.connectorId,
                existing.provider,
              );
              const current = await tx.connection.findFirst({
                where: {
                  id: existing.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (!current) throw new IsolationError();
              if (prepared.recheck && !(await prepared.recheck(tx))) {
                throw new ORPCError("CONFLICT", {
                  message: "Integration credentials changed; retry.",
                });
              }
              if (current.status === "connected" || current.status === "error") return current;
              const settleRevokedGrant = async (revoked: NonNullable<typeof current>) => {
                if (lacksProviderAuthorization(revoked)) {
                  if (input.card) return revoked;
                  throw new IsolationError();
                }
                // Authorization URLs from a revoke-win begin can still finish
                // remotely. Cancel leftover Composio request ids / drop Pipedream
                // remotes no active local row still references before rejecting.
                const revokedContext = connectionContext(
                  context.actor,
                  "connections.complete",
                  context.signal,
                );
                const pendingRef = revoked.providerRef?.trim();
                try {
                  if (pendingRef && pendingRef !== revoked.provider) {
                    const cancelAuthorizationRequest = (
                      transactionConnector as {
                        cancelAuthorizationRequest?: (
                          requestId: string,
                          context: typeof revokedContext,
                        ) => Promise<void>;
                      }
                    ).cancelAuthorizationRequest;
                    if (cancelAuthorizationRequest) {
                      await cancelAuthorizationRequest(pendingRef, revokedContext);
                    } else {
                      const resolveAccountId = (
                        transactionConnector as {
                          resolveConnectedAccountId?: (
                            userId: string,
                            slug: string,
                            currentRef: string | null | undefined,
                            excludeIds?: string[],
                            spaceId?: string,
                          ) => Promise<string | undefined>;
                        }
                      ).resolveConnectedAccountId;
                      let revokeRef = pendingRef;
                      if (resolveAccountId) {
                        const resolved = await resolveAccountId(
                          context.actor.userId,
                          revoked.provider,
                          pendingRef,
                          [],
                          context.actor.spaceId,
                        );
                        revokeRef = resolved ?? "";
                      }
                      if (revokeRef) {
                        await transactionConnector.revoke(revokeRef, revokedContext);
                      }
                    }
                  } else {
                    const revokeUnreferenced = (
                      transactionConnector as {
                        revokeUnreferencedAccounts?: (
                          slug: string,
                          keepAccountIds: string[],
                          context: typeof revokedContext,
                        ) => Promise<void>;
                      }
                    ).revokeUnreferencedAccounts;
                    if (revokeUnreferenced) {
                      const kept = await tx.connection.findMany({
                        where: {
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                          connectorId: existing.connectorId,
                          provider: existing.provider,
                          status: { in: ["connected", "pending", "error"] },
                        },
                        select: { providerRef: true },
                      });
                      const { keepIds, canRevokeUnreferenced } = concreteKeepAccountIds(
                        kept.map((entry) => entry.providerRef),
                        existing.provider,
                      );
                      if (canRevokeUnreferenced) {
                        await revokeUnreferenced(existing.provider, keepIds, revokedContext);
                      }
                    }
                  }
                } catch {
                  getLogger().error("connections.complete remote cleanup failed for revoked row", {
                    connectionId: revoked.id,
                  });
                }
                if (input.card) return revoked;
                throw new IsolationError();
              };

              if (current.status === "revoked") return settleRevokedGrant(current);
              // App-level readiness cannot vouch for an account while its own
              // provider authorization is still being created.
              if (lacksProviderAuthorization(current)) return current;

              const adapterContext = connectionContext(
                context.actor,
                "connections.complete",
                context.signal,
              );
              if (input.code) {
                const state = current.providerRef ?? current.provider;
                try {
                  await transactionConnector.complete({ state, code: input.code }, adapterContext);
                } catch (error) {
                  throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
                }
              }
              const ready = await transactionConnector.connectionReady(
                adapterContext,
                current.provider,
              );
              if (!ready) return current;

              // Browser OAuth stores a connection-request id in providerRef from
              // begin. Resolve it to the connected-account id so revoke deletes the
              // right remote authorization. Prefer an account id not already used
              // by a sibling row for the same provider.
              const resolveAccountId = prepared.resolveConnectedAccountId;
              const fallbackAccountId = (
                transactionConnector as {
                  connectedAccountId?: (
                    userId: string,
                    slug: string,
                  ) => Promise<string | undefined>;
                }
              ).connectedAccountId?.bind(transactionConnector);
              const siblingScope = {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                connectorId: existing.connectorId,
                id: { not: existing.id },
                status: { in: ["connected", "pending", "error"] },
              };
              const app = existing.provider.trim().toLowerCase();
              const matchesApp = (row: { provider: string }) =>
                row.provider.trim().toLowerCase() === app;
              let resolvedAccountId: string | undefined;
              if (resolveAccountId || fallbackAccountId) {
                const siblings = (
                  await tx.connection.findMany({
                    where: siblingScope,
                    select: { provider: true, providerRef: true, status: true },
                  })
                ).filter(matchesApp);
                // Exclude concrete account ids only. A pending sibling may still
                // store a slug or authorization-request id; passing those raw refs
                // would not match remote account ids and can let this row adopt the
                // sibling's account. If a sibling ref cannot be resolved yet, leave
                // this row pending so a later complete can re-resolve safely.
                const excludeIds: string[] = [];
                const currentRef = current.providerRef?.trim();
                const needsAccountChoice =
                  !resolveAccountId || !currentRef || currentRef.toLowerCase() === app;
                let unresolvedSibling = false;
                for (const sibling of siblings) {
                  const ref = sibling.providerRef?.trim();
                  if (!ref || ref.toLowerCase() === app) {
                    // A live sibling with only an app reference could own any candidate.
                    if (needsAccountChoice && sibling.status !== "error") unresolvedSibling = true;
                    continue;
                  }
                  if (resolveAccountId) {
                    const resolvedSiblingId = await resolveAccountId(
                      context.actor.userId,
                      existing.provider,
                      ref,
                      [],
                      context.actor.spaceId,
                    ).catch(() => undefined);
                    if (resolvedSiblingId) {
                      excludeIds.push(resolvedSiblingId);
                    } else if (sibling.status === "error") {
                      // A failed request must not block a fresh grant forever. Its
                      // own ref stays excluded; never adopt it as the new account.
                      excludeIds.push(ref);
                    } else {
                      unresolvedSibling = true;
                    }
                  } else {
                    excludeIds.push(ref);
                  }
                }
                if (unresolvedSibling) {
                  return current;
                }
                resolvedAccountId = resolveAccountId
                  ? await resolveAccountId(
                      context.actor.userId,
                      existing.provider,
                      current.providerRef,
                      excludeIds,
                      context.actor.spaceId,
                    ).catch(() => undefined)
                  : await fallbackAccountId!(context.actor.userId, existing.provider).catch(
                      () => undefined,
                    );
              }

              // An account-aware provider must identify this grant before it can
              // become usable; a slug cannot safely identify an account to revoke.
              if (resolveAccountId && !resolvedAccountId) {
                return current;
              }

              const providerRef = resolvedAccountId ?? current.providerRef;
              if (providerRef) {
                const referringRows = await tx.connection.findMany({
                  where: { ...siblingScope, providerRef },
                  select: { provider: true },
                });
                if (referringRows.some(matchesApp)) {
                  // Do not mark connected with a request-scoped or shared ref —
                  // leave pending so a later complete can re-resolve an unused id.
                  return current;
                }
              }
              // Catalog reconciliation can commit while completion awaits the provider.
              const [activated] = await tx.connection.updateManyAndReturn({
                where: { id: current.id, status: current.status },
                data: {
                  status: "connected",
                  ...(providerRef ? { providerRef } : {}),
                },
              });
              if (activated) {
                connectedNow = current.status === "pending";
                return activated;
              }
              if (providerRef) {
                // Reconciliation changes status only. Keep the exact account for later revoke.
                await tx.connection.updateMany({
                  where: { id: current.id, status: "connected" },
                  data: { providerRef },
                });
              }
              const latest = await tx.connection.findFirst({
                where: {
                  id: current.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (!latest) throw new IsolationError();
              return latest.status === "revoked" ? settleRevokedGrant(latest) : latest;
            },
            { timeout: 60_000 },
          );
        }
        if (connectedNow) {
          await recordConnectionActivationAudit(deps.prisma, context.actor, [row.id], new Date());
        }
        if (row.status === "connected" && input.card) {
          const card = await markAppConnected(
            onboardingDeps,
            context.actor,
            input.card.botId,
            row.provider,
            row.connectorId,
            input.card.messageId,
          );
          if (!card.connected) throw new ORPCError("CONFLICT");
        }
        return {
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        };
      }),
      rename: authed.connections.rename.handler(async ({ context, input }) => {
        const existing = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        const row = await deps.prisma.connection.update({
          where: { id: existing.id },
          data: { displayName: input.displayName },
        });
        return {
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        };
      }),
      revoke: authed.connections.revoke.handler(async ({ context, input }) => {
        type Revocation =
          | { kind: "unchanged" }
          | { kind: "settled"; remoteOutcome: ConnectionRevocationRemoteOutcome }
          | {
              kind: "account";
              connectorId: string;
              connectionRef: string;
              previousStatus: string;
              revokedAt: Date;
              revokedVersion: string;
            };
        const snapshot = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (snapshot?.connectorId === "native") {
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          await deps.nativeConnectors.revoke(
            snapshot.id,
            connectionContext(context.actor, "connections.revoke", context.signal),
          );
          return { ok: true as const };
        }
        const needsProvider =
          snapshot &&
          ["connected", "pending", "error"].includes(snapshot.status) &&
          !lacksProviderAuthorization(snapshot) &&
          (!snapshot.providerRef || snapshot.providerRef === snapshot.provider) &&
          (await deps.prisma.connection.count({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: snapshot.connectorId,
              provider: snapshot.provider,
              id: { not: snapshot.id },
              status: { in: ["connected", "pending"] },
            },
          })) === 0;
        const configured = needsProvider
          ? deps.connectors.managed(snapshot.connectorId)
          : undefined;
        const prepared = configured
          ? await prepareManagedConnectorForTransaction(configured)
          : undefined;
        const outcome = await deps.prisma.$transaction(
          async (tx): Promise<Revocation> => {
            if (!snapshot) return { kind: "unchanged" };

            // Advisory lock covers inserts as well as existing rows. SELECT FOR UPDATE
            // alone misses a concurrent begin that inserts after the lock query.
            await lockProviderConnectionScope(
              tx,
              context.actor,
              snapshot.connectorId,
              snapshot.provider,
            );
            await tx.$queryRaw`
              SELECT id
              FROM connections
              WHERE "spaceId" = ${context.actor.spaceId}
                AND "userId" = ${context.actor.userId}
                AND "connectorId" = ${snapshot.connectorId}
                AND provider = ${snapshot.provider}
                AND status IN ('connected', 'pending', 'error')
              FOR UPDATE`;
            const row = await tx.connection.findFirst({
              where: {
                id: input.connectionId,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
            });
            if (!row) return { kind: "unchanged" };

            // A failed compensation needs the row version, including across same-tick revokes.
            const revokedAt = new Date();
            const [revoked] = await tx.$queryRaw<Array<{ version: string }>>`
              UPDATE connections
              SET status = 'revoked', "updatedAt" = ${revokedAt}
              WHERE id = ${row.id}
                AND "spaceId" = ${context.actor.spaceId}
                AND "userId" = ${context.actor.userId}
                AND status IN ('connected', 'pending', 'error')
              RETURNING xmin::text AS version`;
            // Before provider begin assigns a ref, disconnect is local. A
            // late begin result is handled by the existing begin-race cleanup.
            if (!revoked) return { kind: "unchanged" };
            if (lacksProviderAuthorization(row))
              return { kind: "settled", remoteOutcome: "not_requested" };

            const remaining = await tx.connection.count({
              where: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                connectorId: row.connectorId,
                provider: row.provider,
                status: { in: ["connected", "pending"] },
              },
            });
            const connectionRef = row.providerRef || row.provider;
            const accountSpecific = Boolean(row.providerRef && row.providerRef !== row.provider);
            // Account-scoped refs can disconnect one remote authorization while
            // siblings remain. Slug-only legacy rows must wait until they are last,
            // or a provider-wide revoke would drop every account for that app.
            if (!accountSpecific && remaining > 0) {
              return { kind: "settled", remoteOutcome: "not_requested" };
            }

            // Slug-only remote delete is provider-wide. Run it before commit while
            // still holding the begin/revoke lock so a new authorization cannot be
            // created and then wiped by Pipedream's slug-scoped DELETE.
            if (!accountSpecific) {
              if (!needsProvider && lacksProviderAuthorization(snapshot)) {
                throw new ORPCError("CONFLICT", {
                  message: "Connection status changed; refresh and retry",
                });
              }
              if (
                !needsProvider ||
                row.connectorId !== snapshot?.connectorId ||
                row.provider !== snapshot?.provider ||
                (prepared?.recheck && !(await prepared.recheck(tx)))
              ) {
                throw new ORPCError("CONFLICT", {
                  message: "Integration credentials changed; retry.",
                });
              }
              const connector = prepared?.provider;
              if (!connector) {
                throw new ORPCError("BAD_REQUEST", {
                  message: `Connector ${row.connectorId} is not configured`,
                });
              }
              try {
                // Abort before the 60s Prisma transaction timeout so a late remote
                // delete cannot succeed after local status has already rolled back.
                const signals = [AbortSignal.timeout(45_000)];
                if (context.signal) signals.unshift(context.signal);
                const revokeSignal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
                await connector.revoke(
                  connectionRef,
                  connectionContext(context.actor, "connections.revoke", revokeSignal),
                );
              } catch (error) {
                if (error instanceof ORPCError) throw error;
                throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
              }
              // An app-scoped call cannot establish which account belonged to this row.
              return { kind: "settled", remoteOutcome: "unconfirmed" };
            }

            return {
              kind: "account",
              connectorId: row.connectorId,
              connectionRef,
              previousStatus: row.status,
              revokedAt,
              revokedVersion: revoked.version,
            };
          },
          { timeout: 60_000 },
        );

        if (outcome.kind === "unchanged") return { ok: true as const };
        let remoteOutcome: ConnectionRevocationRemoteOutcome =
          outcome.kind === "settled" ? outcome.remoteOutcome : "unconfirmed";
        if (outcome.kind === "account") {
          try {
            const connector = deps.connectors.managed(outcome.connectorId);
            if (!connector) {
              throw new ORPCError("BAD_REQUEST", {
                message: `Connector ${outcome.connectorId} is not configured`,
              });
            }
            const receipt = await connector.revoke(
              outcome.connectionRef,
              connectionContext(context.actor, "connections.revoke", context.signal),
            );
            if (receipt === "account_deleted") remoteOutcome = receipt;
          } catch (error) {
            // Restore when DELETE clearly did not run (including pre-delete list
            // timeouts). Post-delete timeouts stay ambiguous — leave revoked.
            if (shouldRestoreLocalAfterRemoteRevokeFailure(error)) {
              try {
                await deps.prisma.connection.updateMany({
                  where: {
                    id: input.connectionId,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    status: "revoked",
                  },
                  data: { status: outcome.previousStatus },
                });
              } catch {
                getLogger().warn("connections.revoke compensation failed", {
                  connectionId: input.connectionId,
                });
                await recordConnectionRevocationAudit(
                  deps.prisma,
                  context.actor,
                  input.connectionId,
                  isRemoteRevokePreDeleteFailure(error) ? "not_requested" : "unconfirmed",
                  outcome.revokedAt,
                  outcome.revokedVersion,
                );
              }
            } else {
              getLogger().error(
                "connections.revoke remote outcome uncertain; leaving local revoked",
                {
                  connectionId: input.connectionId,
                },
              );
              await recordConnectionRevocationAudit(
                deps.prisma,
                context.actor,
                input.connectionId,
                "unconfirmed",
                new Date(),
              );
            }
            if (error instanceof ORPCError) throw error;
            throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
          }
        }
        await recordConnectionRevocationAudit(
          deps.prisma,
          context.actor,
          input.connectionId,
          remoteOutcome,
          new Date(),
        );
        return { ok: true as const };
      }),
      tools: authed.connections.tools.handler(async ({ context, input }) => {
        const connector = deps.connectors.managed(input.connectorId);
        if (!connector) return [];
        const row = await deps.prisma.connection.findFirst({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            connectorId: input.connectorId,
            provider: input.provider,
            status: "connected",
          },
        });
        if (!row) return [];
        try {
          const tools = await connector.discoverTools({
            ...connectionContext(context.actor, "connections.tools", context.signal),
            connectedConnections: [
              {
                id: row.id,
                connectorId: input.connectorId,
                externalId: input.provider,
                displayName: row.displayName,
                providerRef: row.providerRef ?? undefined,
              },
            ],
            connectedProviders: [input.provider],
          });
          return tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
          }));
        } catch (error) {
          getLogger().error("connections.tools failed", error, {
            connectorId: input.connectorId,
            provider: input.provider,
          });
          return [];
        }
      }),
    },
    messaging: {
      installations: {
        list: authed.messaging.installations.list.handler(async ({ context }) => ({
          available: deps.messagingInstallations?.available ?? false,
          ...(deps.messagingInstallations && {
            managementUrl: new URL(
              `/sign-in?${new URLSearchParams({
                next: `/app?${new URLSearchParams({
                  slackInstallation: "settings",
                  spaceId: context.actor.spaceId,
                })}`,
              })}`,
              deps.env.webOrigin,
            ).toString(),
          }),
          workspaces: ((await deps.messagingInstallations?.list(context.actor)) ?? []).flatMap(
            (row) => {
              const status = row.status;
              return status === "active" ||
                status === "paused" ||
                status === "revoked" ||
                status === "unavailable"
                ? [{ ...row, status }]
                : [];
            },
          ),
        })),
        start: authed.messaging.installations.start.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations?.available) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            return await deps.messagingInstallations.start(
              context.actor,
              input.botId,
              input.reconnect,
            );
          } catch {
            throw new ORPCError("BAD_REQUEST", { message: "Slack authorization could not start." });
          }
        }),
        attempt: authed.messaging.installations.attempt.handler(async ({ context, input }) => ({
          status:
            (await deps.messagingInstallations?.attempt(context.actor, input.attemptId)) ??
            "expired",
        })),
        cancel: authed.messaging.installations.cancel.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          await deps.messagingInstallations.cancel(context.actor, input.attemptId);
          return { ok: true as const };
        }),
        pause: authed.messaging.installations.pause.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            await deps.messagingInstallations.pause(context.actor, input);
          } catch {
            throw new ORPCError("CONFLICT", { message: "Slack connection changed." });
          }
          return { ok: true as const };
        }),
        remove: authed.messaging.installations.remove.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new ORPCError("SERVICE_UNAVAILABLE");
          try {
            await deps.messagingInstallations.remove(context.actor, input);
          } catch {
            throw new ORPCError("CONFLICT", { message: "Slack connection changed." });
          }
          return { ok: true as const };
        }),
      },
      status: authed.messaging.status.handler(async ({ context }) => {
        const identities = await runAsSystem(
          "list the authenticated user messaging identities",
          () =>
            deps.prisma.messagingIdentity.findMany({
              where: { userId: context.actor.userId },
              orderBy: { createdAt: "asc" },
            }),
        );
        return {
          enabled: Boolean(
            deps.messaging?.enabled || (await deps.messagingInstallations?.hasOwned(context.actor)),
          ),
          providers: deps.messaging?.providers ?? [],
          openSignup: deps.messaging?.openSignup ?? false,
          identities: await Promise.all(
            identities.map((identity) => messagingIdentityDto(deps.prisma, identity)),
          ),
        };
      }),
      link: {
        start: authed.messaging.link.start.handler(async ({ context, input }) => {
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (!bot) throw new ORPCError("NOT_FOUND");
          // One chat identity per bot: delivery mirrors a bot's replies to
          // exactly one conversation.
          const linked = await runAsSystem("check the verified bot messaging link", () =>
            deps.prisma.messagingIdentity.findUnique({
              where: { botId: bot.id },
              select: { id: true },
            }),
          );
          if (linked) {
            throw new ORPCError("BAD_REQUEST", {
              message: "That bot is already linked to a chat app; unlink it first.",
            });
          }
          const issued = await issueMessagingLinkCode(deps.prisma, {
            userId: context.actor.userId,
            spaceId: context.actor.spaceId,
            botId: bot.id,
          });
          return {
            code: formatMessagingLinkCode(issued.code),
            expiresAt: issued.expiresAt.toISOString(),
          };
        }),
      },
      identities: {
        setBot: authed.messaging.identities.setBot.handler(async ({ context, input }) => {
          const identity = await runAsSystem(
            "move an owned messaging identity to the verified bot",
            () =>
              deps.prisma.messagingIdentity.findFirst({
                where: { id: input.identityId, userId: context.actor.userId },
              }),
          );
          if (!identity) throw new ORPCError("NOT_FOUND");
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (!bot) throw new ORPCError("NOT_FOUND");
          try {
            const updated = await runAsSystem(
              "move an owned messaging identity to the verified bot",
              () =>
                deps.prisma.messagingIdentity.update({
                  where: { id: identity.id },
                  // The identity must live in the bot's space: runs resolve
                  // credentials, memory, and approval rules from run.spaceId.
                  data: { botId: bot.id, spaceId: context.actor.spaceId },
                }),
            );
            return messagingIdentityDto(deps.prisma, updated);
          } catch (error) {
            // botId is unique: the target bot is already linked elsewhere.
            if (isUniqueViolation(error)) {
              throw new ORPCError("BAD_REQUEST", {
                message: "That bot is already linked to a chat app.",
              });
            }
            throw error;
          }
        }),
        unlink: authed.messaging.identities.unlink.handler(async ({ context, input }) => {
          const { count } = await runAsSystem("unlink an owned messaging identity", () =>
            deps.prisma.messagingIdentity.deleteMany({
              where: { id: input.identityId, userId: context.actor.userId },
            }),
          );
          if (count === 0) throw new ORPCError("NOT_FOUND");
          return { ok: true as const };
        }),
      },
      channels: {
        list: authed.messaging.channels.list.handler(async ({ context }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          if (identities.length === 0) return [];
          const memberships = await runAsSystem(
            "list channels for owned messaging identities",
            () =>
              deps.prisma.messagingChannelMember.findMany({
                where: { identityId: { in: identities.map((identity) => identity.id) } },
                include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
                orderBy: { updatedAt: "desc" },
              }),
          );
          return memberships.map((membership) => messagingChannelDto(membership));
        }),
        respond: authed.messaging.channels.respond.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await runAsSystem("respond to a verified messaging channel invitation", () =>
                deps.prisma.messagingChannelMember.findFirst({
                  where: {
                    id: input.membershipId,
                    identityId: { in: identities.map((identity) => identity.id) },
                  },
                  include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
                }),
              )
            : null;
          if (membership?.status !== "invited") {
            throw new ORPCError("NOT_FOUND");
          }
          const { count } = await runAsSystem(
            "respond to a verified messaging channel invitation",
            () =>
              deps.prisma.messagingChannelMember.updateMany({
                where: { id: membership.id, status: "invited" },
                data: { status: input.accept ? "approved" : "declined" },
              }),
          );
          if (count === 0) {
            // Lost a race with leave/sweep: approval must not resurrect a
            // departed member.
            throw new ORPCError("NOT_FOUND");
          }
          const updated = await runAsSystem(
            "respond to a verified messaging channel invitation",
            () =>
              deps.prisma.messagingChannelMember.findUniqueOrThrow({
                where: { id: membership.id },
                include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
              }),
          );
          return messagingChannelDto(updated);
        }),
        leave: authed.messaging.channels.leave.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await runAsSystem("leave a verified messaging channel membership", () =>
                deps.prisma.messagingChannelMember.findFirst({
                  where: {
                    id: input.membershipId,
                    identityId: { in: identities.map((identity) => identity.id) },
                  },
                }),
              )
            : null;
          if (!membership) throw new ORPCError("NOT_FOUND");
          await runAsSystem("leave a verified messaging channel membership", () =>
            deps.prisma.messagingChannelMember.update({
              where: { id: membership.id },
              data: { status: "left" },
            }),
          );
          return { ok: true as const };
        }),
      },
      connections: {
        list: authed.messaging.connections.list.handler(async ({ context }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          if (identities.length === 0) return [];
          const botIds = identities.map((identity) => identity.botId);
          const connections = await runAsSystem("list connections for owned messaging bots", () =>
            deps.prisma.agentConnection.findMany({
              where: {
                OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
              },
              orderBy: { updatedAt: "desc" },
            }),
          );
          const myBotIds = new Set(botIds);
          return Promise.all(
            connections.map((connection) =>
              messagingConnectionDto(deps.prisma, myBotIds, connection),
            ),
          );
        }),
        respond: authed.messaging.connections.respond.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const myBotIds = new Set(identities.map((identity) => identity.botId));
          const connection = identities.length
            ? await runAsSystem("respond atomically to an authorized messaging connection", () =>
                deps.prisma.agentConnection.findFirst({
                  where: {
                    id: input.connectionId,
                    requestVersion: input.requestVersion,
                    targetBotId: { in: [...myBotIds] },
                    status: "pending",
                  },
                }),
              )
            : null;
          if (!connection) throw new ORPCError("NOT_FOUND");
          const { updated, notifyRequester } = await runAsSystem(
            "respond atomically to an authorized messaging connection",
            () =>
              deps.prisma.$transaction(async (tx) => {
                // The claim holds the connection row lock through commit, so a
                // revoke either beats it or waits — it can never interleave with
                // the confirmation write below.
                const { count } = await tx.agentConnection.updateMany({
                  where: {
                    id: connection.id,
                    targetBotId: connection.targetBotId,
                    status: "pending",
                    requestVersion: input.requestVersion,
                  },
                  data: {
                    status: input.accept ? "approved" : "declined",
                    responseVersion: input.requestVersion,
                  },
                });
                if (count === 0) {
                  // The observed request was closed or reopened.
                  throw new ORPCError("NOT_FOUND");
                }
                const row = await tx.agentConnection.findUniqueOrThrow({
                  where: { id: connection.id },
                });
                if (!input.accept) return { updated: row, notifyRequester: false };
                // Parity with the text-command path: the requester hears about it.
                const requesterIdentity = await tx.messagingIdentity.findUnique({
                  where: { botId: connection.requesterBotId },
                });
                if (!requesterIdentity) return { updated: row, notifyRequester: false };
                const key = `command:connected:${connection.id}`;
                // A re-approved pair starts a fresh cycle; clear the stale row or
                // skipDuplicates would swallow the new confirmation.
                await tx.messagingOutbound.deleteMany({ where: { idempotencyKey: key } });
                await tx.messagingOutbound.createMany({
                  data: [
                    {
                      idempotencyKey: key,
                      kind: "dm",
                      identityId: requesterIdentity.id,
                      body: "Your connection request was accepted. Your agents can now message each other.",
                    },
                  ],
                  skipDuplicates: true,
                });
                return { updated: row, notifyRequester: true };
              }),
          );
          if (notifyRequester) {
            await deps.jobs.enqueue(messagingDeliverJob()).catch((error) => {
              getLogger().error("messaging connection confirmation enqueue error", error);
            });
          }
          return messagingConnectionDto(deps.prisma, myBotIds, updated);
        }),
        revoke: authed.messaging.connections.revoke.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const botIds = identities.map((identity) => identity.botId);
          const connection = identities.length
            ? await runAsSystem(
                "revoke an authorized messaging connection and its pending invitation",
                () =>
                  deps.prisma.agentConnection.findFirst({
                    where: {
                      id: input.connectionId,
                      requestVersion: input.requestVersion,
                      OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
                    },
                  }),
              )
            : null;
          if (!connection) throw new ORPCError("NOT_FOUND");
          // Claim + invite cancel in one transaction. The status update holds
          // the connection row lock through commit, so a concurrent reconnect
          // (FOR UPDATE) waits until both the revoke and the invite delete
          // finish — otherwise it could reopen and create a fresh invite that
          // a post-commit deleteMany would then wipe while leaving the row
          // pending with no approval prompt.
          await runAsSystem(
            "revoke an authorized messaging connection and its pending invitation",
            () =>
              deps.prisma.$transaction(async (tx) => {
                const { count } = await tx.agentConnection.updateMany({
                  where: {
                    id: connection.id,
                    status: connection.status,
                    requestVersion: input.requestVersion,
                  },
                  data: { status: "revoked", revocationVersion: input.requestVersion },
                });
                if (count === 0) throw new ORPCError("NOT_FOUND");
                // Cancel undelivered invites, including rows the drain already
                // claimed (status sent, no providerHandle yet). Connect-invite
                // delivery holds this connection row FOR UPDATE through
                // sendDirect, so revoke either waits until the DM is sent or
                // deletes the claim before send starts.
                await tx.messagingOutbound.deleteMany({
                  where: {
                    idempotencyKey: `connect:${connection.requesterBotId}:${connection.targetBotId}`,
                    OR: [{ status: "pending" }, { status: "sent", providerHandle: null }],
                  },
                });
              }),
          );
          return { ok: true as const };
        }),
      },
    },
    externalConversations: {
      updatePolicy: authed.externalConversations.updatePolicy.handler(
        async ({ context, input }) => {
          const { externalConversationId, ...policy } = input;
          return createExternalConversationRepos(deps.prisma).updatePolicy(
            context.actor,
            externalConversationId,
            policy,
          );
        },
      ),
    },
    agentSecrets: {
      list: authed.agentSecrets.list.handler(async ({ context }) =>
        listAgentSecrets({ prisma: deps.prisma, secrets: deps.secrets }, context.actor),
      ),
      put: authed.agentSecrets.put.handler(async ({ context, input, signal }) =>
        putAgentSecret(
          { prisma: deps.prisma, secrets: deps.secrets },
          context.actor,
          input,
          signal,
        ),
      ),
      remove: authed.agentSecrets.remove.handler(async ({ context, input }) =>
        deleteAgentSecret({ prisma: deps.prisma, secrets: deps.secrets }, context.actor, input.id),
      ),
    },
    botSecrets: {
      listForSpace: authed.botSecrets.listForSpace.handler(async ({ context }) => {
        const { userId, spaceId } = context.actor;
        const bots = await listSpaceBotCredentialMetadata(deps.prisma, { userId, spaceId });
        return bots.map(({ id, name, botSecrets }) => ({
          botId: id,
          botName: name,
          credentials: botSecrets.map(botSecretMetadataDto),
        }));
      }),
      loginFieldsForEdit: authed.botSecrets.loginFieldsForEdit.handler(
        async ({ context, input }) => {
          const result = await readOwnedBotCredential(
            context.actor,
            input,
            true,
            context.stillAuthorized,
          );
          return "fields" in result
            ? result.fields.map(({ label, hidden }) => ({ label, hidden }))
            : [];
        },
      ),
      reveal: authed.botSecrets.reveal.handler(async ({ context, input }) => {
        const { sessionId, actor } = context;
        const expiry = sessionId
          ? await runAsSystem("read identity confirmation for a protected credential", () =>
              deps.auth.identityConfirmationExpiry({ sessionId, userId: actor.userId }),
            )
          : null;
        const requireConfirmation = () => {
          if (!expiry || expiry <= Date.now())
            throw new ORPCError(IDENTITY_CONFIRMATION_REQUIRED, {
              status: 403,
              message: "Confirm it's you",
            });
        };
        requireConfirmation();
        const credential = await readOwnedBotCredential(
          actor,
          input,
          false,
          context.stillAuthorized,
        );
        requireConfirmation();
        return "fields" in credential ? { fields: [...credential.fields] } : credential;
      }),
      list: authed.botSecrets.list.handler(async ({ context, input }) => {
        const rows = await listOwnedBotCredentials(context.actor, input.botId);
        // Legacy editors treat null auth as unavailable and never request a replacement.
        return rows.map((row) => (row.namedLogin ? { ...row, auth: null } : row));
      }),
      listForEdit: authed.botSecrets.listForEdit.handler(({ context, input }) =>
        listOwnedBotCredentials(context.actor, input.botId),
      ),
      put: authed.botSecrets.put.handler(({ context, input }) =>
        putOwnedBotCredential(context.actor, input),
      ),
      putForEdit: authed.botSecrets.putForEdit.handler(({ context, input }) =>
        putOwnedBotCredential(context.actor, input),
      ),
      remove: authed.botSecrets.remove.handler(({ context, input }) =>
        removeOwnedBotCredential(context.actor, input),
      ),
      removeForEdit: authed.botSecrets.removeForEdit.handler(({ context, input }) =>
        removeOwnedBotCredential(context.actor, input),
      ),
    },
    approvalRules: {
      list: authed.approvalRules.list.handler(async ({ context }) => {
        const rows = await deps.prisma.actionApprovalRule.findMany({
          where: {
            spaceId: context.actor.spaceId,
            createdByUserId: context.actor.userId,
          },
          orderBy: { createdAt: "asc" },
        });
        return rows.map((row) => ({
          id: row.id,
          effect: row.effect as ActionApprovalRule["effect"],
          matchKind: row.matchKind as "tool" | "connector" | "category" | "site",
          matchValue: row.matchValue,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      set: authed.approvalRules.set.handler(async ({ context, input }) => {
        const matchValue =
          input.matchKind === "site" ? canonicalApprovalSite(input.matchValue) : input.matchValue;
        if (!matchValue)
          throw new ORPCError("BAD_REQUEST", { message: "Enter an HTTP(S) site or hostname." });
        const { actor } = context;
        const data = {
          spaceId: actor.spaceId,
          createdByUserId: actor.userId,
          effect: input.effect,
          matchKind: input.matchKind,
          matchValue,
        };
        const { row, created } = await deps.prisma.$transaction(async (tx) => {
          await touchActionApprovalPolicy(tx, actor.spaceId, actor.userId);
          const [inserted] = await tx.actionApprovalRule.createManyAndReturn({
            data,
            skipDuplicates: true,
          });
          if (inserted) return { row: inserted, created: true };
          const existing = await tx.actionApprovalRule.findUniqueOrThrow({
            where: { spaceId_createdByUserId_effect_matchKind_matchValue: data },
          });
          return { row: existing, created: false };
        });
        if (created)
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            row.id,
            row.createdAt,
            { action: "approval.rule.created", effect: input.effect, matchKind: input.matchKind },
            await context.auditRequestIp?.(),
          );
        return {
          id: row.id,
          effect: row.effect as ActionApprovalRule["effect"],
          matchKind: row.matchKind as "tool" | "connector" | "category" | "site",
          matchValue: row.matchValue,
          createdAt: row.createdAt.toISOString(),
        };
      }),
      remove: authed.approvalRules.remove.handler(async ({ context, input }) => {
        const { actor } = context;
        const removed = await deps.prisma.$transaction(async (tx) => {
          await touchActionApprovalPolicy(tx, actor.spaceId, actor.userId);
          const row = await tx.actionApprovalRule
            .delete({
              where: { id: input.id, spaceId: actor.spaceId, createdByUserId: actor.userId },
              select: { effect: true, matchKind: true },
            })
            .catch((error: unknown) => {
              if (isRecordNotFound(error)) return null;
              throw error;
            });
          return row && { ...row, happenedAt: new Date() };
        });
        if (removed)
          await recordApprovalRuleAudit(
            deps.prisma,
            actor,
            input.id,
            removed.happenedAt,
            {
              action: "approval.rule.deleted",
              effect: removed.effect,
              matchKind: removed.matchKind,
            },
            await context.auditRequestIp?.(),
          );
        return { ok: true as const };
      }),
    },
    autoReview: {
      get: authed.autoReview.get.handler(async ({ context }) => {
        return loadAutoReviewSettings(deps, context.actor, codexCatalog);
      }),
      getModel: authed.autoReview.getModel.handler(async ({ context }) => {
        const { model, backups, revision } = await effectiveApprovalModels(
          deps,
          context.actor,
          codexCatalog,
        );
        return { model, ...(backups ? { backups } : {}), revision };
      }),
      modelDefaults: authed.autoReview.modelDefaults.handler(async ({ context }) => {
        const choices = approvalChoicesReader(deps, codexCatalog);
        await choices(deps.prisma, context.actor, undefined, true);
        return readApprovalModelDefaults(deps.prisma, context.actor, choices);
      }),
      updateModelDefaults: authed.autoReview.updateModelDefaults.handler(
        async ({ context, input }) => {
          const choices = approvalChoicesReader(deps, codexCatalog);
          await choices(deps.prisma, context.actor, undefined, true);
          return updateApprovalModelDefaults(deps.prisma, context.actor, input, choices);
        },
      ),
      modelOptions: authed.autoReview.modelOptions.handler(async ({ context }) => {
        const connections = await listOwnedModelConnections(
          deps.prisma,
          deps.secrets,
          context.actor,
          deps.env.modelLiveCatalogEnabled === false ? undefined : codexCatalog,
          { providerSelections: deps.providerCatalogSelections },
        );
        const labels = new Map(
          listPiCatalog().map((entry) => [JSON.stringify([entry.provider, entry.id]), entry.label]),
        );
        return connections.flatMap((connection) =>
          connection.modelIds.map((modelId) => {
            const thinkingLevels = connection.thinkingLevels?.get(modelId);
            return {
              provider: connection.provider,
              modelId,
              modelCredentialId: connection.modelCredentialId,
              expectedConnectionRevision: connection.connectionRevision,
              availableInSpace: connection.availableInSpace,
              modelLabel: labels.get(JSON.stringify([connection.provider, modelId])) ?? modelId,
              connectionLabel: connection.label,
              ...(thinkingLevels?.length ? { thinkingLevels } : {}),
            };
          }),
        );
      }),
      setModel: authed.autoReview.setModel.handler(async ({ context, input }) => {
        const { actor } = context;
        const conflict = () =>
          new ORPCError("CONFLICT", { message: "Model settings changed. Reload and try again." });
        const choices = input.overrideBaseline
          ? approvalChoicesReader(deps, codexCatalog)
          : undefined;
        if (choices) await choices(deps.prisma, actor, undefined, true);
        const assertCurrentRevision = async (
          prisma: Pick<PrismaClient, "spaceMember" | "userModelCredential" | "secret">,
        ) => {
          const { space, accountRevision, effectiveVersion } = await readLocalApprovalModelForEdit(
            prisma,
            actor,
            choices,
          );
          if (space.revision !== input.expectedRevision) throw conflict();
          if (
            input.overrideBaseline &&
            (input.overrideBaseline.accountRevision !== accountRevision ||
              input.overrideBaseline.effectiveVersion !== effectiveVersion)
          )
            throw conflict();
          if (space.requiresExplicitOverride && !input.enableSpaceOverride)
            throw new ORPCError("CONFLICT", {
              message: "Enable this Space's override to edit its models.",
            });
          return space.requiresExplicitOverride
            ? { model: null, backups: [], revision: space.revision }
            : space;
        };
        const current = await assertCurrentRevision(deps.prisma);
        const primary = input.model === undefined ? current.model : input.model;
        const finalChoices = [
          ...(primary ? [primary] : []),
          ...(input.backups ?? current.backups ?? []),
        ];
        if (new Set(finalChoices.map(backupChoiceKey)).size !== finalChoices.length)
          throw new ORPCError("BAD_REQUEST", { message: "Choose each approval model once." });
        const updates = [...(input.model ? [input.model] : []), ...(input.backups ?? [])];
        const bindings = updates.map(
          ({
            provider,
            modelId,
            modelCredentialId,
            expectedConnectionRevision,
            thinkingLevel,
          }) => ({
            modelProvider: provider,
            modelId,
            modelCredentialId,
            expectedRevision: expectedConnectionRevision,
            checkApprovalThinking: Boolean(thinkingLevel),
          }),
        );
        const prepared = await Promise.all(
          bindings.map((binding) =>
            prepareBoundModelAuth(deps, actor, binding, codexCatalog, (secretId, provider) =>
              refreshExpiredCredential(actor, secretId, provider),
            ),
          ),
        ).catch(async (error: unknown) => {
          // Another save can commit while the connections are being prepared.
          if (error instanceof ORPCError) await assertCurrentRevision(deps.prisma);
          throw error;
        });
        const savedChoices = [
          ...(current.model ? [current.model] : []),
          ...(current.backups ?? []),
        ];
        const savedThinking = new Map(
          savedChoices.map((choice) => [backupChoiceKey(choice), choice.thinkingLevel]),
        );
        const thinkingFor = (choice: (typeof updates)[number]) =>
          choice.thinkingLevel === undefined
            ? (savedThinking.get(backupChoiceKey(choice)) ?? null)
            : choice.thinkingLevel;
        return withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              await lockSpaceModelSelection(tx, actor, "write");
              await assertCurrentRevision(tx);
              for (const [index, binding] of bindings.entries()) {
                const auth = prepared[index];
                await validateModelBinding(tx, deps.secrets, actor, binding, auth, {
                  lockConnection: true,
                });
                if (
                  input.enableSpaceOverride &&
                  !(await findAuthorizedSpaceModelCredential(
                    tx,
                    actor,
                    binding.modelProvider,
                    binding.modelCredentialId,
                  ))
                )
                  throw new ORPCError("CONFLICT", {
                    message: "Model connection is unavailable in this Space.",
                  });
                const level = updates[index]?.thinkingLevel;
                if (level && !auth?.approvalThinkingLevels?.includes(level))
                  throw new ORPCError("BAD_REQUEST", {
                    message: "Thinking level is unavailable for this model.",
                  });
              }
              const scope = { spaceId: actor.spaceId, userId: actor.userId };
              const { count } = await tx.spaceMember.updateMany({
                where: { ...scope, approvalModelRevision: input.expectedRevision },
                data: {
                  ...(input.model !== undefined && {
                    approvalModelProvider: input.model?.provider ?? null,
                    approvalModelId: input.model?.modelId ?? null,
                    approvalModelCredentialId: input.model?.modelCredentialId ?? null,
                    approvalModelThinkingLevel: input.model && thinkingFor(input.model),
                  }),
                  ...(input.backups !== undefined && {
                    approvalModelBackups: input.backups.map((choice) => {
                      const { provider, modelId, modelCredentialId } = choice;
                      const thinkingLevel = thinkingFor(choice);
                      return {
                        provider,
                        modelId,
                        modelCredentialId,
                        ...(thinkingLevel ? { thinkingLevel } : {}),
                      };
                    }),
                  }),
                  approvalModelRevision: { increment: 1 },
                  approvalModelOverride: true,
                },
              });
              if (count !== 1) throw conflict();
              return readSpaceApprovalModel(tx, scope);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      }),
      set: authed.autoReview.set.handler(async ({ context, input }) => {
        const { actor } = context;
        const { enabled } = input;
        const scope = { spaceId: actor.spaceId, userId: actor.userId };
        const saved = await deps.prisma.$transaction(async (tx) => {
          await lockSpaceModelSelection(tx, scope, "write");
          const select = { id: true, enabled: true } as const;
          // An explicit first save pins the preference, including the inherited value.
          const [created] = await tx.actionAutoReviewPreference.createManyAndReturn({
            data: { ...scope, enabled },
            skipDuplicates: true,
            select,
          });
          const changed =
            created ??
            (
              await tx.actionAutoReviewPreference.updateManyAndReturn({
                where: { ...scope, enabled: { not: enabled } },
                data: { enabled },
                select,
              })
            )[0];
          if (changed) {
            // A previous review must not regain authority after an off/on sequence.
            await tx.spaceMember.updateMany({
              where: scope,
              data: { approvalModelRevision: { increment: 1 } },
            });
          }
          return changed;
        });
        if (saved)
          await recordAutoReviewPreferenceAudit(
            deps.prisma,
            actor,
            saved,
            new Date(),
            await context.auditRequestIp?.(),
          );
        return loadAutoReviewSettings(deps, actor, codexCatalog);
      }),
    },
    artifacts: {
      list: authed.artifacts.list.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const rows = await deps.prisma.artifact.findMany({
          where: {
            botId: input.botId,
            groupId: null,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          groupId: row.groupId,
          runId: row.runId,
          name: row.name,
          description: row.description,
          mimeType: row.mimeType,
          size: row.size,
          version: row.version,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      listSpace: authed.artifacts.listSpace.handler(async ({ context, input }) => {
        if (input.botId) await repos.getBot(context.actor, input.botId, { includeArchived: true });
        try {
          return await listSpaceArtifacts(deps, context.actor, input);
        } catch (error) {
          if (error instanceof ArtifactListCursorError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
      }),
      listVersions: authed.artifacts.listVersions.handler(async ({ context, input }) => {
        return listArtifactVersions(deps, context.actor, input);
      }),
      create: authed.artifacts.create.handler(async ({ context, input }) => {
        const botId = input.botId
          ? (await repos.getBot(context.actor, input.botId)).id
          : (await groupRepos.getGroupTarget(context.actor, input.groupId!)).members[0]?.bot.id;
        if (!botId) throw new IsolationError();
        try {
          return await createOwnedArtifact(deps, context.actor, { ...input, botId });
        } catch (error) {
          if (error instanceof AttachmentValidationError) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
      }),
      get: authed.artifacts.get.handler(async ({ context, input }) => {
        if (input.groupId) {
          const group = await groupRepos.getGroupTarget(context.actor, input.groupId);
          const contextBotId = group.members[0]?.bot.id;
          if (!contextBotId) throw new IsolationError();
          return getSpaceArtifact(deps, context.actor, {
            artifactId: input.artifactId,
            groupId: input.groupId,
            contextBotId,
          });
        }
        await repos.getBot(context.actor, input.botId!, { includeArchived: true });
        try {
          return await getOwnedArtifact(deps, context.actor, {
            botId: input.botId!,
            artifactId: input.artifactId,
          });
        } catch (error) {
          if (error instanceof IsolationError) throw error;
          throw error;
        }
      }),
      getById: authed.artifacts.getById.handler(async ({ context, input }) => {
        return getSpaceArtifactById(deps, context.actor, input);
      }),
      remove: authed.artifacts.remove.handler(async ({ context, input }) => {
        return deleteArtifactFamily(deps, context.actor, { familyId: input.artifactId });
      }),
    },
    pages: {
      list: authed.pages.list.handler(async ({ context, input }) => {
        try {
          return await listPages(deps.prisma, context.actor, input);
        } catch (error) {
          if (error instanceof PageListCursorError)
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          throw error;
        }
      }),
      get: authed.pages.get.handler(({ context, input }) =>
        getPage(deps.prisma, context.actor, input),
      ),
      getShare: authed.pages.getShare.handler(({ context, input, signal }) =>
        getPageShare(deps, context.actor, input.pageId, signal),
      ),
      setShare: authed.pages.setShare.handler(({ context, input, signal }) =>
        setPageShare(deps, context.actor, input, signal),
      ),
      rename: authed.pages.rename.handler(({ context, input }) =>
        renamePage(deps.prisma, context.actor, input.pageId, input.title),
      ),
      pin: authed.pages.pin.handler(({ context, input }) =>
        pinPage(deps.prisma, context.actor, input.pageId, input.pinned),
      ),
      remove: authed.pages.remove.handler(({ context, input }) =>
        removePage(deps.prisma, context.actor, input.pageId),
      ),
    },
    usage: {
      list: authed.usage.list.handler(async ({ context }) => {
        const rows = await deps.prisma.usageRecord.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          runId: row.runId,
          provider: row.provider,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          cacheWrite1hTokens: row.cacheWrite1hTokens,
          reasoningTokens: row.reasoningTokens,
          totalTokens: row.totalTokens,
          costUsd: row.costUsd,
          costSource: row.costSource,
          providerRequestId: row.providerRequestId,
          pricingSnapshot: UsagePricingSnapshotSchema.safeParse(row.pricingSnapshot).data ?? null,
          openRouterFeeUsd: row.openRouterFeeUsd,
          upstreamInferenceCostUsd: row.upstreamInferenceCostUsd,
          costOwner:
            row.costOwner === "deployment" || row.costOwner === "user" ? row.costOwner : null,
          pricingVersion: row.pricingVersion,
          usageSource: row.usageSource,
          callId: row.callId,
          operationId: row.operationId,
          operationKind: row.operationKind as UsageOperationKind,
          parentRunId: row.parentRunId,
          agentId: row.agentId,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      summary: authed.usage.summary.handler(async ({ context }) => {
        const [result, runGroups] = await Promise.all([
          deps.prisma.usageRecord.aggregate({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
            _sum: { inputTokens: true, outputTokens: true, totalTokens: true },
            _count: { _all: true, inputTokens: true, outputTokens: true, totalTokens: true },
          }),
          deps.prisma.usageRecord.groupBy({
            by: ["runId", "parentRunId"],
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          }),
        ]);
        const runs = new Set(runGroups.map((row) => row.parentRunId ?? row.runId).filter(Boolean))
          .size;
        const completeSum = (field: "inputTokens" | "outputTokens" | "totalTokens") =>
          result._count[field] === result._count._all ? (result._sum[field] ?? 0) : null;
        return {
          inputTokens: completeSum("inputTokens"),
          outputTokens: completeSum("outputTokens"),
          totalTokens: completeSum("totalTokens"),
          modelCalls: result._count._all,
          runs,
        };
      }),
    },
    export: {
      bot: authed.export.bot.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.thread || !bot.computer) throw new IsolationError();
        const homeKey = bot.computer.homeKey;
        const computerMode = parseComputerMode(bot.computer.scope);
        const exportContext = {
          operationId: "export",
          traceId: "export",
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          signal: new AbortController().signal,
        };
        const [memory, routines, files, history] = await Promise.all([
          deps.prisma.memoryDocument.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          deps.prisma.routine.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          (async () => {
            const exported: ExportManifest["files"] = [];
            const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
            // Root dotfiles contain computer state rather than portable bot files.
            for await (const file of deps.home.exportHome(homeKey, exportContext, {
              directory,
              skipHidden: true,
            })) {
              exported.push(exportFile(file.path, file.content));
            }
            return exported;
          })(),
          loadAllMessages(deps.prisma, bot.thread.id, EXPORT_MESSAGE_PAGE_SIZE),
        ]);
        return {
          version: 1 as const,
          exportedAt: new Date().toISOString(),
          bot: {
            name: bot.name,
            title: bot.title,
            description: bot.description,
            instructions: bot.instructions,
          },
          memory: memory.map((m) => ({ path: m.path, content: m.content })),
          routines: routines.map((r) => ({
            name: r.name,
            prompt: r.prompt,
            crons: r.crons,
            timezone: r.timezone,
          })),
          files,
          history,
        };
      }),
    },
    notifications: {
      registerPush: authed.notifications.registerPush.handler(async ({ context, input }) => {
        const sessionId = context.sessionId;
        if (!sessionId) throw new ORPCError("UNAUTHORIZED");
        try {
          await savePushToken(deps.dataDir, context.actor.userId, input.token, sessionId, {
            sessionActive: async () => {
              const expiresAt = await pushSessionExpiresAt(deps.prisma, sessionId);
              return expiresAt !== null && expiresAt.getTime() > Date.now();
            },
          });
        } catch (error) {
          if (error instanceof PushSessionEndedError) throw new ORPCError("UNAUTHORIZED");
          throw error;
        }
        return { ok: true as const };
      }),
      unregisterPush: authed.notifications.unregisterPush.handler(async ({ context }) => {
        await deletePushToken(deps.dataDir, context.actor.userId);
        return { ok: true as const };
      }),
    },
    search: {
      query: authed.search.query.handler(async ({ context, input }) => ({
        hits: await querySpaceSearch(deps.prisma, context.actor, input.q),
      })),
    },
    links: {
      favicon: authed.links.favicon.handler(async ({ input }) => favicons.favicon(input.origin)),
    },
    runs: {
      list: authed.runs.list.handler(async ({ context, input }) => ({
        runs: await listSpaceRuns(deps.prisma, context.actor, input.filter),
      })),
    },
    voice: {
      catalog: authed.voice.catalog.handler(async () => listVoiceCatalog()),
      status: authed.voice.status.handler(async ({ context }) =>
        readVoiceStatus(deps, context.actor, context.signal),
      ),
      defaults: authed.voice.defaults.handler(async ({ context }) =>
        readVoiceDefaults(deps.prisma, context.actor),
      ),
      updateDefaults: authed.voice.updateDefaults.handler(async ({ context, input }) =>
        saveVoiceDefaults(deps, context.actor, input, context.signal),
      ),
      credentials: authed.voice.credentials.handler(async ({ context }) => {
        const rows = await deps.prisma.userVoiceCredential.findMany({
          where: { userId: context.actor.userId },
          include: {
            preferences: {
              where: { userId: context.actor.userId, spaceId: context.actor.spaceId },
            },
          },
          orderBy: newestVoiceCredentialOrder,
        });
        return rows.map((row) => {
          const preference = row.preferences[0];
          return toVoiceCredential({
            ...row,
            isDefault: preference?.isDefault ?? false,
            voiceId: preference?.voiceId ?? "",
            speechModel: preference?.speechModel ?? "",
          });
        });
      }),
      connect: authed.voice.connect.handler(async ({ context, input }) =>
        persistVoiceCredential(deps, context.actor, {
          provider: input.provider,
          plaintext: input.apiKey,
          voiceId: input.voiceId,
          speechModel: input.speechModel,
          signal: context.signal,
        }),
      ),
      disconnect: authed.voice.disconnect.handler(async ({ context, input }) =>
        disconnectVoiceCredential(deps, context.actor, { provider: input.provider }),
      ),
      setVoice: authed.voice.setVoice.handler(async ({ context, input }) => {
        const cred = await withSerializableRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              await lockPersonalSettings(tx, context.actor);
              const found = input.provider
                ? await tx.userVoiceCredential.findFirst({
                    where: { userId: context.actor.userId, provider: input.provider },
                    orderBy: newestVoiceCredentialOrder,
                  })
                : (
                    await tx.spaceVoicePreference.findFirst({
                      where: {
                        userId: context.actor.userId,
                        spaceId: context.actor.spaceId,
                        isDefault: true,
                      },
                      include: { credential: true },
                      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
                    })
                  )?.credential;
              if (!found) {
                throw new ORPCError("BAD_REQUEST", { message: "Connect a voice provider first." });
              }
              // Picking a voice also makes its provider the one speak/transcribe use.
              await selectSpaceVoicePreference(tx, context.actor, found.id, input.voiceId);
              await recordSpaceVoiceChoice(tx, context.actor, {
                provider: found.provider,
                voiceId: input.voiceId,
              });
              return { ...found, voiceId: input.voiceId, isDefault: true };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        return toVoiceStatus(cred);
      }),
      setSpeechModel: authed.voice.setSpeechModel.handler(async ({ context, input }) =>
        updateVoiceSpeechModel(deps, context.actor, input),
      ),
      voices: authed.voice.voices.handler(async ({ context, input }) => {
        const loaded = await loadDefaultVoiceCredential(deps, context.actor);
        if (!loaded) return [];
        const providerId = input.provider ?? loaded.cred.provider;
        const row =
          providerId === loaded.cred.provider
            ? loaded
            : await loadVoiceCredential(deps, context.actor, providerId);
        if (!row) return [];
        return createVoiceProvider(row.cred.provider).listVoices(
          row.apiKey,
          voiceContext(context.actor, context.signal),
        );
      }),
      prepare: authed.voice.prepare.handler(async ({ context, input }) =>
        prepareVoice(deps, context.actor, { ...input, signal: context.signal }),
      ),
    },
  });
}

function updaterConfig(deps: RouterDeps): UpdaterProxyConfig {
  return {
    url: deps.env.updaterUrl ?? null,
    token: deps.env.updaterToken ?? null,
    gitSha: deps.env.gitSha,
    imageTag: deps.env.imageTag ?? null,
  };
}

function mapUpdaterError(error: unknown): never {
  if (error instanceof UpdaterProxyError) {
    if (error.status === 401 || error.status === 403) {
      throw new ORPCError("FORBIDDEN", { message: error.message });
    }
    if (error.status >= 500) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: error.message });
    }
    throw new ORPCError("BAD_REQUEST", { message: error.message });
  }
  throw new ORPCError("INTERNAL_SERVER_ERROR", {
    message: error instanceof Error ? error.message : "Update failed.",
  });
}

/** Select another Space only after verifying the same actor's persisted membership. */
async function asMemberOf<T>(
  prisma: PrismaClient,
  actor: Actor,
  spaceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const member = await runAsSystem("verify membership before switching Spaces", () =>
    prisma.spaceMember.findFirst({
      where: { spaceId, userId: actor.userId },
      select: { id: true },
    }),
  );
  if (!member) throw new ORPCError("NOT_FOUND", { message: new SpaceNotFoundError().message });
  return runAsTenant({ spaceId, userId: actor.userId }, fn);
}

function spaceNavigationDto(
  ...args: Parameters<typeof memberSpaceNavigation>
): Promise<SpaceNavigation> {
  return runAsSystem("space navigation across the member's Spaces", () =>
    memberSpaceNavigation(...args),
  );
}

async function memberSpaceNavigation(
  deps: RouterDeps,
  actor: Actor,
  repos: ReturnType<typeof createRepos>,
  groupRepos: ReturnType<typeof createGroupRepos>,
): Promise<SpaceNavigation> {
  const currentSpace = await deps.prisma.space.findUnique({
    where: { id: actor.spaceId },
    select: { organizationId: true },
  });
  if (!currentSpace) throw new IsolationError();
  const memberships = await deps.prisma.spaceMember.findMany({
    where: { userId: actor.userId, organizationId: currentSpace.organizationId },
    select: {
      spaceId: true,
      role: true,
      space: {
        select: {
          name: true,
          isDefault: true,
          deletingAt: true,
          allowBotCollaboration: true,
          collaborationRevision: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const spaceIds = memberships.map((membership) => membership.spaceId);
  const inactiveSpaceIds = spaceIds.filter((spaceId) => spaceId !== actor.spaceId);
  const [
    currentBots,
    currentGroups,
    inactiveBots,
    inactiveGroups,
    botSections,
    externalConversations,
    contentBots,
    contentGroups,
  ] = await Promise.all([
    repos.listBots(actor),
    groupRepos.listGroups(actor),
    repos.listSpaceBotsForSpaces(actor, inactiveSpaceIds),
    groupRepos.listSpaceGroupsForSpaces(actor, inactiveSpaceIds),
    repos.listBotSectionsForSpaces(actor, spaceIds),
    createExternalConversationRepos(deps.prisma).listForSpaces(actor, spaceIds),
    // Active-only navigation lists miss archived content in other spaces; count any
    // bot/group in the actor's spaces (including another member's) so a shared
    // non-empty space cannot look empty for onboarding redirects.
    deps.prisma.bot.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
    deps.prisma.chatGroup.findMany({
      where: { spaceId: { in: spaceIds } },
      select: { spaceId: true },
      distinct: ["spaceId"],
    }),
  ]);
  const spacesWithContent = new Set([
    ...contentBots.map((row) => row.spaceId),
    ...contentGroups.map((row) => row.spaceId),
  ]);
  const currentMembership = memberships.find((membership) => membership.spaceId === actor.spaceId);
  if (!currentMembership) throw new IsolationError();
  const botsBySpace = partitionBySpace([...currentBots, ...inactiveBots]);
  const groupsBySpace = partitionBySpace([...currentGroups, ...inactiveGroups]);
  const sectionsBySpace = partitionBySpace(botSections);
  const botsFor = (spaceId: string) => botsBySpace.get(spaceId) ?? [];
  const groupsFor = (spaceId: string) => groupsBySpace.get(spaceId) ?? [];
  const sectionsFor = (spaceId: string) => sectionsBySpace.get(spaceId) ?? [];
  const staleClaimBefore = new Date(Date.now() - SPACE_DELETION_CLAIM_TIMEOUT_MS);

  return {
    current: {
      id: actor.spaceId,
      name: currentMembership.space.name,
      bots: currentBots,
      groups: currentGroups,
      externalConversations: externalConversations.filter(
        (conversation) => conversation.spaceId === actor.spaceId,
      ),
      botSections: sectionsFor(actor.spaceId),
    },
    spaces: memberships.map((membership) => {
      const spaceBots = botsFor(membership.spaceId);
      const spaceGroups = groupsFor(membership.spaceId);
      return {
        id: membership.spaceId,
        name: membership.space.name,
        isDefault: membership.space.isDefault,
        hasContent: spacesWithContent.has(membership.spaceId),
        canRename: membership.role === "owner" && membership.space.deletingAt === null,
        allowBotCollaboration: membership.space.allowBotCollaboration,
        collaborationRevision: membership.space.collaborationRevision,
        canManageCollaboration: membership.role === "owner" && membership.space.deletingAt === null,
        canDelete:
          membership.role === "owner" &&
          !membership.space.isDefault &&
          memberships.length > 1 &&
          !spacesWithContent.has(membership.spaceId) &&
          (membership.space.deletingAt === null || membership.space.deletingAt < staleClaimBefore),
        bots: spaceBots.map((bot) => ({
          id: bot.id,
          parentBotId: bot.parentBotId,
          spaceId: bot.spaceId,
          name: bot.name,
          title: bot.title,
          color: bot.color,
          notifyOnFinish: bot.notifyOnFinish,
          pinned: bot.pinned,
          sectionId: bot.sectionId,
          unread: bot.unread,
          attentionMessageId: bot.attentionMessageId ?? null,
          preview: bot.preview,
          status: bot.status,
          runErrorId: bot.runErrorId,
          updatedAt: bot.updatedAt,
        })),
        groups: spaceGroups.map((group) => ({
          id: group.id,
          spaceId: group.spaceId,
          name: group.name,
          pinned: group.pinned,
          sectionId: group.sectionId,
          members: group.members,
          preview: group.preview,
          unread: group.unread,
          attentionMessageId: group.attentionMessageId ?? null,
          updatedAt: group.updatedAt,
        })),
        externalConversations: externalConversations.filter(
          (conversation) => conversation.spaceId === membership.spaceId,
        ),
        botSections: sectionsFor(membership.spaceId),
      };
    }),
  };
}

function partitionBySpace<T extends { spaceId: string }>(rows: T[]): Map<string, T[]> {
  const partitioned = new Map<string, T[]>();
  for (const row of rows) {
    const spaceRows = partitioned.get(row.spaceId) ?? [];
    spaceRows.push(row);
    partitioned.set(row.spaceId, spaceRows);
  }
  return partitioned;
}

function approvalChoicesReader(deps: RouterDeps, codexCatalog: CodexLiveCatalog) {
  return spaceApprovalModelChoiceReader(deps.secrets, {
    catalog: deps.env.modelLiveCatalogEnabled === false ? undefined : codexCatalog,
    providerSelections: deps.providerCatalogSelections,
    refreshExpired:
      deps.refreshExpiredModelCredential ??
      ((scope, secretId, provider) =>
        kickModelCredentialRefresh(deps.prisma, deps.secrets, scope, secretId, provider)),
  });
}

function effectiveApprovalModels(deps: RouterDeps, actor: Actor, codexCatalog: CodexLiveCatalog) {
  const choices = approvalChoicesReader(deps, codexCatalog);
  return findEffectiveApprovalModels(deps.prisma, actor, (store, scope, providers) =>
    choices(store, scope, providers, true),
  );
}

async function loadAutoReviewSettings(
  deps: RouterDeps,
  actor: Actor,
  codexCatalog: CodexLiveCatalog,
) {
  const [preference, approval] = await Promise.all([
    deps.prisma.actionAutoReviewPreference.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { enabled: true },
    }),
    effectiveApprovalModels(deps, actor, codexCatalog),
  ]);
  const enabled = preference?.enabled ?? deploymentAutoReviewDefault(process.env);
  const boundCheckerAvailable = async (model: ApprovalModelChoice) => {
    const credential = await findBoundModelCredential(deps.prisma, actor, model);
    if (!credential) return false;
    try {
      const { secret, catalogModelId } = await prepareModelCredentialAuth(
        deps,
        actor,
        credential,
        model.modelId,
        codexCatalog,
        { waitMs: CODEX_MODEL_CHECK_WAIT_MS },
      );
      if (credential.provider !== CHATGPT_PLAN_PROVIDER_ID) {
        assertBoundModelChoice(credential, model.modelId, secret, catalogModelId);
      } else if (secret.kind === "oauth") {
        // Preparation already checked that the subscription lists the selected model.
        const plan = readChatGPTPlanCredential(secret.credential);
        const now = Date.now();
        if (plan && plan.expires <= now && chatGPTPlanRefreshDeferred(plan, now)) return false;
      }
      return true;
    } catch (error) {
      if (
        error instanceof ORPCError &&
        (error.code === "BAD_REQUEST" || error.code === "SERVICE_UNAVAILABLE")
      )
        return false;
      throw error;
    }
  };
  if (approval.model) {
    if (await boundCheckerAvailable(approval.model)) return { enabled, checkerAvailable: true };
  } else if (!approval.missing.some(({ position }) => position === 0)) {
    const environmentAvailable = isAutoReviewCheckerConfigured({
      env: process.env,
      platformModelAllowed: await canUsePlatformModel(
        deps.prisma,
        deps.env.platformModelAllowlist,
        actor.userId,
      ),
    });
    const checker = environmentAvailable ? null : resolveAutoReviewChecker(process.env);
    const requiredUserProvider = checker?.provider === "scripted" ? null : checker?.provider;
    const credential = requiredUserProvider
      ? await deps.prisma.userModelCredential.findFirst({
          where: { userId: actor.userId, provider: requiredUserProvider },
          select: { id: true },
        })
      : null;
    if (environmentAvailable || credential) return { enabled, checkerAvailable: true };
  }
  for (const backup of approval.backups ?? []) {
    if (await boundCheckerAvailable(backup)) return { enabled, checkerAvailable: true };
  }
  return { enabled, checkerAvailable: false };
}

function hostCredentials(active: boolean, provider: string) {
  return active
    ? { hostCredentialProvider: provider, hostCredentialSource: hostCredentialSource(provider) }
    : { hostCredentialProvider: null, hostCredentialSource: null };
}

async function meDto(deps: RouterDeps, actor: Actor): Promise<Me> {
  const [user, setup] = await Promise.all([
    deps.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } }),
    modelSetup(deps, actor),
  ]);
  return {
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

function requireBilling(deps: RouterDeps): BillingService {
  if (!deps.billing) throw new ORPCError("NOT_FOUND", { message: "Billing is not enabled" });
  return deps.billing;
}

/** Admission is advisory; the worker revalidates the actual credential before each request. */
async function requireTargetModelAccess(
  deps: RouterDeps,
  actor: Actor,
  target: ThreadTarget,
  input: { text?: string; mentions?: Array<string | { kind: string; id: string }> },
): Promise<void> {
  const setup = await modelSetup(deps, actor);
  if (!setup.needsModel) return;
  const botIds =
    target.kind === "bot"
      ? [target.botId]
      : resolveGroupTargetBotIds({
          text: input.text ?? "",
          members: target.members.map((member) => ({ id: member.botId, name: member.name })),
          explicitMentions: (input.mentions ?? []).flatMap((mention) =>
            typeof mention === "string" ? [mention] : mention.kind === "bot" ? [mention.id] : [],
          ),
        });
  for (const botId of botIds) {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: botId, userId: actor.userId, spaceId: actor.spaceId, archivedAt: null },
      select: { modelProvider: true, modelId: true, modelCredentialId: true },
    });
    const provider = bot?.modelProvider;
    const modelId = usableModelId(bot?.modelId);
    const credential =
      provider && modelId && bot?.modelCredentialId
        ? await findBoundModelCredential(deps.prisma, actor, {
            provider,
            modelId,
            modelCredentialId: bot.modelCredentialId,
          })
        : null;
    const secret = credential
      ? await deps.prisma.secret.findFirst({
          where: { id: credential.secretId, userId: actor.userId, spaceId: null },
          select: { id: true },
        })
      : null;
    if (!secret) {
      if (!setup.platformAllowed)
        throw new ORPCError("FORBIDDEN", {
          message: "platform_model_forbidden",
          data: { reason: "platform_model_forbidden", action: "add_key" },
        });
      throw new ORPCError("BAD_REQUEST", { message: "Connect a model to start a run." });
    }
  }
}

async function modelSetup(deps: RouterDeps, actor: Actor) {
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

async function effectiveBotSettingsHistory(
  deps: RouterDeps,
  actor: Actor,
  bot: BotSettingsRow,
  catalog: CodexLiveCatalog,
) {
  const [setup, voice, bound, readAloud] = await Promise.all([
    modelSetup(deps, actor),
    findDefaultVoiceCredential(deps.prisma, actor),
    bot.modelProvider && bot.modelId && bot.modelCredentialId
      ? findBoundModelCredential(deps.prisma, actor, {
          provider: bot.modelProvider,
          modelId: bot.modelId,
          modelCredentialId: bot.modelCredentialId,
        })
      : null,
    bot.autoSpeakInherited ? readAloudForBot(deps.prisma, actor, bot.id) : null,
  ]);
  const defaultProvider =
    setup.credential?.provider ??
    (setup.hasSystemModel && !setup.defaultUnavailable
      ? (setup.settings?.defaultModelProvider ?? deps.env.defaultProvider)
      : null);
  const defaultModel =
    setup.credential?.defaultModel ??
    (setup.credential
      ? defaultCatalogModelId(setup.credential.provider)
      : setup.hasSystemModel && !setup.defaultUnavailable
        ? (setup.settings?.defaultModelId ?? deps.env.defaultModel)
        : null);
  const provider = bot.modelProvider ?? defaultProvider;
  const modelId = bot.modelId ?? defaultModel;
  const label = (bot.modelId ? bound : setup.credential)?.label;
  const inherited = bot.modelId ? bound : setup.credential;
  const resolvedThinking = async () => {
    if (bot.thinkingLevel || !provider || !modelId || !inherited) return null;
    const preferences = await readThinkingPreferences(deps.prisma, actor);
    if (!preferences.account && !preferences.space) return null;
    const model = { provider, modelId };
    const capability = await readThinkingCapabilities(
      deps.prisma,
      deps.secrets,
      actor,
      model,
      inherited,
      catalog,
    );
    if (!capability) return null;
    const legacy =
      inherited.defaultModel === modelId
        ? ThinkingLevelSchema.safeParse(inherited.thinkingLevel).data
        : null;
    return resolveThinkingDefault({
      model,
      allowed: capability.levels,
      explicit: null,
      legacy: legacy ?? capability.connectionLevel,
      ...preferences,
    });
  };
  const effort = await resolvedThinking();
  return botSettingsHistory(bot, {
    ...(readAloud && {
      readAloud: { after: readAloud.enabled ? "On" : "Off", source: readAloud.source },
    }),
    model: {
      after:
        provider && modelId ? `${provider}/${modelId}${label ? ` · ${label}` : ""}` : "Unavailable",
      source: bot.modelId ? "bot" : setup.defaultSource,
    },
    thinkingLevel: {
      after: effort
        ? (effort.level ?? "Model default")
        : (bot.thinkingLevel ??
          (inherited?.defaultModel === modelId ? inherited?.thinkingLevel : null) ??
          "Model default"),
      source: effort
        ? effort.source === "system"
          ? "model"
          : effort.source
        : bot.thinkingLevel
          ? "bot"
          : inherited?.defaultModel === modelId && inherited?.thinkingLevel
            ? "space"
            : "model",
    },
    voice: {
      after: bot.voiceId ?? voice?.effectiveVoice.choice?.voiceId ?? "Unavailable",
      source: bot.voiceId ? "bot" : (voice?.effectiveVoice.source ?? "system"),
    },
  });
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

async function computerStatus(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  let bot = await repos.getBot(actor, botId);
  if (await expireStaleComputerControl(deps, bot.computer)) {
    bot = await repos.getBot(actor, botId);
  }
  const busyBotName = await resolveBusyBotName(deps.prisma, {
    computerId: bot.computer?.id,
    botId,
    botName: bot.name,
  });
  return toComputerStatus(botId, bot.computer, busyBotName, deps.sandbox);
}

/** Hand the user's screen control for this bot back, continuing any run waiting on it. */
async function releaseComputerControl(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  reason?: ComputerReleaseReason,
): Promise<void> {
  const bot = await createRepos(deps.prisma).getBot(actor, botId);
  if (!bot.computer) throw new IsolationError();
  const controlBotId = bot.computer.controlBotId;
  const controlLeaseId = bot.computer.controlLeaseId;
  if (bot.computer.controlHolder !== "user" || !controlBotId || controlBotId !== bot.id) return;
  if (!hasActiveComputerControl(bot.computer) || !controlLeaseId) {
    // Stale controlHolder=user. Prefer expiry (revokes provider control). If a lease id
    // remains after a failed revoke, keep it so reconciliation can retry.
    if (controlLeaseId) {
      await expireComputerControl(deps, bot.computer.id, controlLeaseId).catch(() => undefined);
    } else {
      await clearInactiveUserComputerControl(deps.prisma, bot.computer.id);
    }
    return;
  }
  await revokeScreenControl(
    deps,
    bot.computer,
    computerContext(actor, controlBotId, "screen.release"),
    controlLeaseId,
  );

  const released = await deps.events.finalizeComputerControlRelease({
    spaceId: actor.spaceId,
    computerId: bot.computer.id,
    botId: controlBotId,
    runId: bot.computer.controlRunId,
    leaseId: controlLeaseId,
    holder: "bot",
    reason: reason ?? "released",
  });
  if (!released) return;
  // The lease-specific key makes this cancellation safe after a replacement takeover.
  await deps.jobs
    .cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId))
    .catch((error) => {
      // The expired job is harmless after the lease is cleared, so do not report a
      // failed release after the transaction has committed.
      getLogger().error("computer control expiry cancellation", error);
    });

  await enqueueTakeoverContinuation(deps.jobs, released.runId);
  scheduleComputerSleep(deps.jobs, bot.computer.id);
}

async function runComputerReplace(
  deps: RouterDeps,
  context: { actor: Actor },
  botId: string,
  mode: "recover" | "reset" | "update",
  operationId: string,
): Promise<ComputerStatus> {
  const repos = createRepos(deps.prisma);
  const bot = await repos.getBot(context.actor, botId);
  if (!bot.computer) throw new IsolationError();
  if (mode === "update" && !computerSupportsUpdate(bot.computer.kind)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Computer update is not available on this device",
    });
  }
  const manualRunId = `${mode}:${randomUUID()}`;
  let lease: ComputerExecutionLease | null;
  try {
    requireComputerRecoveryProvider(deps.sandbox, bot.computer);
    lease = await acquireComputerExecutionLease(deps.prisma, {
      computerId: bot.computer.id,
      runId: manualRunId,
      botId: bot.id,
    });
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    }
    throw mapComputerCheckpointError(error);
  }
  try {
    await replaceComputer(
      deps,
      bot.computer.id,
      mode,
      {
        ...computerContext(context.actor, bot.id, operationId),
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      },
      "none",
      undefined,
      { handBackIdleTakeover: true },
    );
    scheduleComputerSleep(deps.jobs, bot.computer.id);
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    }
    throw mapComputerCheckpointError(error);
  } finally {
    await releaseComputerExecutionLease(deps.prisma, lease);
  }
  return computerStatus(deps, context.actor, botId);
}

async function expireStaleComputerControl(
  deps: RouterDeps,
  computer:
    | (NonNullable<Parameters<typeof hasActiveComputerControl>[0]> & {
        id: string;
        controlHolder?: string;
        state?: string;
        stopRequestedAt?: Date | null;
      })
    | null
    | undefined,
): Promise<boolean> {
  if (
    !computer ||
    computer.stopRequestedAt ||
    computer.state === "suspending" ||
    computer.state === "restoring" ||
    computer.state === "quarantined" ||
    computer.state === "needs_recovery" ||
    hasActiveComputerControl(computer)
  )
    return false;
  if (computer.controlHolder !== "user") {
    // Holder "none" with a surviving lease id is a revoke that failed mid-expiry;
    // retry it so the row does not sit busy forever.
    if (computer.controlLeaseId) {
      await expireComputerControl(deps, computer.id, computer.controlLeaseId).catch(
        () => undefined,
      );
      return true;
    }
    return false;
  }
  const leaseId = computer.controlLeaseId;
  // Keep a failed revoke's lease id so reconciliation can retry provider shutdown.
  if (leaseId) {
    await expireComputerControl(deps, computer.id, leaseId).catch(() => undefined);
    return true;
  }
  return clearInactiveUserComputerControl(deps.prisma, computer.id).catch(() => false);
}

/** When the user already holds control during waiting_takeover, bind controlRunId so
 * takeoverRequested becomes true and release can resume the waiting run. */
async function bindWaitingTakeoverToControl(
  deps: RouterDeps,
  input: {
    spaceId: string;
    threadId: string | null | undefined;
    botId: string;
    computerId: string;
    controlLeaseId: string;
    controlRunId: string | null;
  },
): Promise<void> {
  await bindWaitingTakeoverControl(deps.prisma, input, (threadId, seq) =>
    deps.events.notify(threadId, seq),
  );
}

async function computerScreenContext(
  prisma: PrismaClient,
  actor: Actor,
  computerId: string,
  botId: string,
  operationId: string,
): Promise<AdapterContext> {
  const context = computerContext(actor, botId, operationId);
  const lease = await prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId, botId } },
    select: { runId: true, fence: true, expiresAt: true },
  });
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return context;
  return { ...context, screenLeaseId: screenLeaseIdForRun(lease, lease.runId) };
}

async function deploymentDto(prisma: PrismaClient, sandboxProvider: string) {
  const settings = await runAsSystem("read deployment settings", () =>
    prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
  );
  return {
    ownerUserId: settings?.ownerUserId ?? null,
    signupsEnabled: settings?.signupsEnabled ?? true,
    signupAllowlist: settings?.signupAllowlist
      ? settings.signupAllowlist.split(",").filter(Boolean)
      : [],
    hasDeploymentModelCredential: Boolean(settings?.deploymentModelCredentialCipher),
    defaultProvider: settings?.defaultModelProvider ?? null,
    defaultModel: settings?.defaultModelId ?? null,
    computerHost: computerHostFor(settings?.computerHost, sandboxProvider),
    canChooseHostComputer: sandboxProvider === "docker",
    sandboxProvider,
  };
}

function computerHostFor(
  stored: string | null | undefined,
  sandboxProvider: string,
): "docker" | "this-mac" | null {
  if (sandboxProvider === "desktop") return "this-mac";
  if (sandboxProvider !== "docker") return null;
  if (stored === "this-mac" || stored === "docker") return stored;
  return null;
}

function assertBoundThinkingLevel(
  checked: Awaited<ReturnType<typeof validateModelBinding>>,
  thinkingLevel: string | null | undefined,
  prepared: Awaited<ReturnType<typeof prepareBoundModelAuth>>,
) {
  if (!checked || !thinkingLevel) return;
  const provider = checked.credential.provider;
  const directoryOnly =
    provider === CHATGPT_OAUTH_PROVIDER && !isCatalogModelChoice(provider, checked.modelId);
  if (
    (directoryOnly && !prepared?.catalogThinkingLevels) ||
    (prepared?.catalogThinkingLevels &&
      (prepared.catalogModelId !== checked.modelId ||
        prepared.connectionRevision !== checked.credential.connectionRevision))
  )
    throw new ORPCError("CONFLICT", { message: "Model selection changed. Reload and try again." });
  const allowed =
    provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? compatibleThinkingLevels(checked.credential, checked.plaintext, checked.modelId).allowed
      : (prepared?.catalogThinkingLevels ??
        listPiCatalog().find((entry) => entry.provider === provider && entry.id === checked.modelId)
          ?.thinkingLevels);
  if (allowed && !allowed.includes(thinkingLevel))
    throw new ORPCError("BAD_REQUEST", {
      message: `Thinking level must be one of: ${allowed.join(", ")}`,
    });
}

async function prepareExistingModelAuth(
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

async function prepareBoundModelAuth(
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

async function prepareModelCredentialAuth(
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

function assertPreparedModelAuth(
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

function dynamicProviderCatalogModel(provider: string, modelId: string) {
  return (
    Boolean(providerCatalogModel(provider, modelId)) && !isCatalogModelChoice(provider, modelId)
  );
}

type CatalogSelectionOwner = Parameters<ProviderCatalogSelections["read"]>[0];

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

function signProviderCatalogChoice(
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

function modelConnectionChanged() {
  return new ORPCError("CONFLICT", { message: "Model connection changed. Reload and try again." });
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

async function persistModelCredential(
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

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

function validateRoutineTiming<T>(compute: () => T): T {
  try {
    return compute();
  } catch (error) {
    if (error instanceof RoutineTimingError) {
      throw new ORPCError("BAD_REQUEST", { message: error.message });
    }
    throw error;
  }
}

function mapRoutine(
  row: {
    id: string;
    botId: string;
    name: string;
    prompt: string;
    crons: string[];
    timezone: string;
    active: boolean;
    notify: boolean;
    webhookEnabled: boolean;
    githubEnabled: boolean;
    messageProvider: string | null;
    modelProvider: string | null;
    modelId: string | null;
    modelCredentialId?: string | null;
    thinkingLevel: string | null;
    lastRunAt: Date | null;
    nextRunAt: Date | null;
    startAt?: Date | null;
    intervalBased?: boolean;
    groupScoped?: boolean;
    createdAt: Date;
  },
  nativeTriggers: NativeRoutineTrigger[] = [],
): Routine {
  return {
    nativeTriggers,
    id: row.id,
    botId: row.botId,
    name: row.name,
    prompt: row.prompt,
    crons: row.crons,
    timezone: row.timezone,
    active: row.active,
    notify: row.notify,
    webhookEnabled: row.webhookEnabled,
    githubEnabled: row.githubEnabled,
    messageProvider: row.messageProvider,
    modelProvider: row.modelProvider ?? null,
    modelId: row.modelId ?? null,
    modelCredentialId: row.modelCredentialId ?? null,
    thinkingLevel: (row.thinkingLevel as Routine["thinkingLevel"]) ?? null,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    startAt: row.startAt?.toISOString() ?? null,
    intervalBased: row.intervalBased ?? false,
    groupScoped: row.groupScoped ?? false,
    createdAt: row.createdAt.toISOString(),
  };
}

async function listRoutinesDto(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  options: { includeArchived?: boolean } = {},
) {
  const rows = await deps.prisma.routine.findMany({
    where: { botId, spaceId: actor.spaceId },
  });
  const nativeByRoutine = await listNativeRoutineTriggersBatch(
    deps.prisma,
    actor,
    rows.map((row) => row.id),
    options,
  );
  return rows.map((row) => mapRoutine(row, nativeByRoutine.get(row.id) ?? []));
}

/**
 * The provider killed this sandbox (idle timeout) while the row still says running. Clear the
 * dead ref so the UI offers a boot instead of 500ing, and rethrow anything else. Leave any
 * active control lease alone: expireComputerControl owns that release (provider screen-control,
 * events, takeover continuation).
 */
async function clearGoneSandbox(
  deps: RouterDeps,
  computer: {
    id: string;
    spaceId: string;
    userId: string;
    homeKey: string;
    kind: string;
    state: string;
    screenGeneration: number;
    providerRef: string | null;
    providerAuthority?: string | null;
  },
  error: unknown,
): Promise<null> {
  if (
    !computer.providerRef ||
    computer.kind !== "e2b" ||
    !canTrustComputerGoneError(deps.sandbox, toComputerRef(computer)) ||
    !isSandboxGoneError(error) ||
    !(await matchesComputerProvisionRoute(deps.sandbox, toComputerRef(computer)))
  )
    throw error;
  getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
  await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      spaceId: computer.spaceId,
      userId: computer.userId,
      homeKey: computer.homeKey,
      kind: computer.kind,
      state: computer.state,
      screenGeneration: computer.screenGeneration,
      providerRef: computer.providerRef,
      maintenanceId: null,
      stopRequestedAt: null,
    },
    data: {
      state: "stopped",
      providerRef: null,
      runningSince: null,
      runningObservedAt: null,
      suspensionReason: null,
    },
  });
  return null;
}

async function keepComputerAwake(deps: RouterDeps, computerId: string) {
  await deps.prisma.computer.updateMany({
    where: { id: computerId, state: "running" },
    data: { updatedAt: new Date() },
  });
  scheduleComputerSleep(deps.jobs, computerId);
}

function withViewOnly(url: string, viewOnly: boolean) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("view_only", viewOnly ? "true" : "false");
    return parsed.toString();
  } catch {
    const join = url.includes("?") ? "&" : "?";
    return `${url}${join}view_only=${viewOnly ? "true" : "false"}`;
  }
}

/** Valid UTF-8 stays readable text; anything else is base64 so the bytes survive the JSON. */
function exportFile(path: string, content: Uint8Array): ExportManifest["files"][number] {
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    };
  } catch {
    return { path, content: Buffer.from(content).toString("base64"), encoding: "base64" };
  }
}

function duplicateBotName(name: string) {
  return `${name.slice(0, 75)} copy`;
}

const ACTIVE_CHANNEL_MEMBERS = {
  where: { status: { in: ["invited", "approved"] } },
  select: { id: true },
};

type MessagingIdentityRecord = {
  id: string;
  botId: string;
};

/** Every linked chat app counts: channels and connections span identities. */
async function messagingIdentitiesFor(
  prisma: PrismaClient,
  userId: string,
): Promise<MessagingIdentityRecord[]> {
  return runAsSystem("resolve the authenticated user messaging identity IDs", () =>
    prisma.messagingIdentity.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: { id: true, botId: true },
    }),
  );
}

async function messagingIdentityDto(
  prisma: PrismaClient,
  identity: { id: string; provider: string; address: string; botId: string },
) {
  const bot = await runAsSystem("resolve the bot label for an owned messaging identity", () =>
    prisma.bot.findUnique({
      where: { id: identity.botId },
      select: { name: true },
    }),
  );
  return {
    id: identity.id,
    provider: identity.provider,
    address: identity.address,
    botId: identity.botId,
    botName: bot?.name ?? "Assistant",
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function isRecordNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2025");
}

function messagingChannelDto(membership: {
  id: string;
  channelId: string;
  // Never null here: every membership reaching this DTO was matched by one of
  // the caller's identity ids.
  identityId: string | null;
  status: string;
  channel: { provider: string; name: string | null; members: Array<{ id: string }> };
}) {
  return {
    id: membership.id,
    channelId: membership.channelId,
    identityId: membership.identityId!,
    provider: membership.channel.provider,
    name: membership.channel.name,
    status: membership.status as "invited" | "approved" | "declined" | "left",
    memberCount: membership.channel.members.length,
  };
}

async function messagingConnectionDto(
  prisma: PrismaClient,
  myBotIds: ReadonlySet<string>,
  connection: {
    id: string;
    requesterBotId: string;
    targetBotId: string;
    status: string;
    requestVersion: number;
  },
) {
  const incoming = myBotIds.has(connection.targetBotId);
  // The target's identity stays opaque until they approve (mirrors connect_agent).
  if (!incoming && connection.status !== "approved") {
    return {
      id: connection.id,
      requestVersion: connection.requestVersion,
      peerBotName: "agent",
      peerOwnerLabel: "owner",
      status: connection.status as "pending" | "approved" | "declined" | "revoked",
      incoming,
    };
  }
  const peerBotId = incoming ? connection.requesterBotId : connection.targetBotId;
  const peerBot = await runAsSystem("resolve the permitted messaging connection peer label", () =>
    prisma.bot.findUnique({
      where: { id: peerBotId },
      select: { name: true },
    }),
  );
  const peerIdentity = await runAsSystem(
    "resolve the permitted messaging connection peer label",
    () =>
      prisma.messagingIdentity.findUnique({
        where: { botId: peerBotId },
        select: { userId: true },
      }),
  );
  const peerOwner = peerIdentity
    ? await runAsSystem("resolve the permitted messaging connection peer label", () =>
        prisma.user.findUnique({
          where: { id: peerIdentity.userId },
          select: { name: true },
        }),
      )
    : null;
  return {
    id: connection.id,
    requestVersion: connection.requestVersion,
    peerBotName: peerBot?.name ?? "agent",
    peerOwnerLabel: peerOwner?.name.trim().split(/\s+/)[0] || "owner",
    status: connection.status as "pending" | "approved" | "declined" | "revoked",
    incoming,
  };
}

async function prepareNativeRoutineInputs(
  deps: RouterDeps,
  actor: Actor,
  input: unknown,
  signal: AbortSignal,
) {
  if (input === undefined) return undefined;
  if (Array.isArray(input) && input.length === 0) return [];
  if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
  return deps.nativeConnectors.routineEvents
    .prepareForRoutineMutation(actor, input, signal)
    .catch(rethrowNativeRoutineError);
}
