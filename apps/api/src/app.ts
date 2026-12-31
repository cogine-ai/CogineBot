import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { ORPCError, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type {
  AgentContextStrategy,
  AgentRuntime,
  BillingProvider,
  JobPublisher,
  ManagedConnectorProvider,
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingSurface,
  RealtimeFanout,
  SandboxProvider,
  SecretStore,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import type {
  CodexLiveCatalog,
  ComposioProvider,
  ConnectorRegistry,
  DeploymentTransferPeer,
  DestinationEmulator,
  EmulatorCloudAgentProvider,
  PluginRead,
  RemoteConnectorDependencies,
  WorkPoolAssignmentReader,
  WorkPoolProvider,
} from "@rakazo/adapters";
import {
  applyMessagingOutboundStatus,
  CodexCatalogCache,
  ComposioConnector,
  canRetireMemberComputer,
  canRunDynamicMessagingSurface,
  connectorBatchApprovalFromEffect,
  createAbandonedBootRecovery,
  createBackgroundJobHandlers,
  createCloudAgentConnection,
  createComputerActiveLimitRecovery,
  createConnectorStack,
  createDeploymentTransferPeer,
  createGroupRunTeardownRecovery,
  createJobReconciler,
  createMessagingContextLoader,
  createMessagingTeamChatSender,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createSecretStore,
  createT3AttachmentSource,
  createT3SessionController,
  createT3ThreadReader,
  createTicketChangeNotifier,
  createUsageCheckReconciler,
  createWebProvider,
  createWorkPoolTools,
  DynamicMessagingSurface,
  deletePushToken,
  destroyBot,
  EmailEmulator,
  ExpoPushProvider,
  editOutgoingDraft,
  endSessionPushToken,
  enqueueDuePrivateReminders,
  GitHubWorkPool,
  GraphileJobPublisher,
  InMemoryJobQueue,
  InMemoryRealtimeFanout,
  InstalledConnectorProvider,
  IntegrationProviderSettings,
  isComposioEnabled,
  isPipedreamEnabled,
  LarkMessagingSettings,
  LocalAgentHomeStore,
  LocalArtifactStore,
  loadWorkPoolConfig,
  McpConnector,
  McpOAuthBroker,
  MessagingInstallations,
  ModelOAuthSessions,
  messagingPlatformsFromEnv,
  NativeConnectorProvider,
  NativeRoutineEventService,
  PiAgentRuntime,
  PipedreamConnector,
  PostgresRealtimeFanout,
  ProviderCatalogSelections,
  pipedreamConfigFromEnv,
  piSessionsRoot,
  RunJobPublisher,
  RunStarter,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  reconcileMemberComputers,
  reconcilePendingSignals,
  removePiUserSessions,
  ScriptedAgentRuntime,
  SlackInstallProvider,
  SmtpEmailProvider,
  SpaceMemoryProviderResolver,
  StripeBillingProvider,
  sandboxProviderOptionsFromEnv,
  startT3ModelCatalog,
  startWorkPoolAssignmentPolling,
  stripeBillingConfigFromEnv,
  toTeamChatInbound,
  withAbort,
  withSecretPersistence,
} from "@rakazo/adapters";
import { createAuth, isBlockedAuthPath, loopbackTwinOrigins } from "@rakazo/auth";
import type { Actor, AuthCapabilities } from "@rakazo/contracts";
import {
  COMPUTER_DISK_USAGE_TIMEOUT_MS,
  COMPUTER_STORAGE_SELECTION_HEADER,
  GITHUB_APP_SETUP_PATH,
  isSlackInstallStart,
  SLACK_INSTALL_START,
  WEBSITE_LOGIN_CARD_HEADER,
} from "@rakazo/contracts";
import { signupAllowlistBootUpdate, signupPolicyFromEnv } from "@rakazo/core";
import type { Pool, PrismaClient } from "@rakazo/db";
import {
  auditEventRetentionDays,
  createBoardEvents,
  createDb,
  createPool,
  createReadinessProbe,
  createThreadEvents,
  IsolationError,
  parsePositiveInteger,
  provisionMessagingIdentity,
  pushSessionExpiresAt,
  requireMembership,
  runAsSystem,
  soleOrganizationMember,
  verifyRealtimeDatabase,
  verifyRuntimeDatabase,
} from "@rakazo/db";
import type { Logger } from "@rakazo/logging";
import {
  createServiceLogger,
  enrichLogContext,
  getLogger,
  installLogger,
  SERVICE_NAMES,
} from "@rakazo/logging";
import { requestLogging } from "@rakazo/logging/hono";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { beginMemberChatErasure, eraseMemberChats } from "./artifacts.js";
import { createBillingService } from "./billing.js";
import { mountBillingRoutes } from "./billing-webhook.js";
import { createAuditRequestIpReader } from "./client-ip.js";
import { createDeploymentTransferService } from "./deployment-transfer.js";
import { mountDeploymentTransferHttp } from "./deployment-transfer-http.js";
import { mountDiagramScript } from "./diagram-script.js";
import type { AppEnv } from "./env.js";
import { loadEnv } from "./env.js";
import { githubConnectPage } from "./github-connect.js";
import { healthRoutes } from "./health.js";
import { mountLocalSettings } from "./local-settings.js";
import { createMessagingInboundHandler } from "./messaging-inbound.js";
import { createMessagingReceipts } from "./messaging-receipts.js";
import { mountMessagingWebhookRoutes } from "./messaging-webhook.js";
import { ModelOAuth } from "./model-oauth.js";
import { registerNativeEnterpriseWebhooks } from "./native-enterprise-webhooks.js";
import { registerNativeEventWebhooks } from "./native-event-webhooks.js";
import { mountPageRuntime } from "./page-runtime.js";
import { mountApiRequestBodyLimits } from "./request-body-limit.js";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";
import { mountScreenTarget } from "./screen-proxy.js";
import { mountSharedPages, sharedPageLogRoute } from "./shared-pages.js";
import {
  SLACK_INSTALL_CALLBACK,
  SLACK_INSTALL_EVENTS,
  SlackWorkspaceMessaging,
} from "./slack-workspace-messaging.js";
import { TeamChatBridge } from "./team-chat-bridge.js";
import { routeTeamChatMessage } from "./team-chat-inbound.js";
import { ModelTeamChatEngagementJudge } from "./team-chat-judge.js";
import {
  PendingTeamChatInbound,
  prefersTeamChatSurface,
  settleWithTimeout,
  TEAM_CHAT_STARTUP_SHUTDOWN_MS,
} from "./team-chat-startup.js";
import { mountVoiceHttpRoutes } from "./voice.js";
import { mountWebhookHttpRoutes } from "./webhook.js";

/**
 * Native clients always send the app scheme, including in Expo Go, so no
 * exp:// origin is trusted: it would accept any Expo host as a redirect target.
 * The loopback entries are the Expo web dev server.
 */
export const MOBILE_AUTH_ORIGINS = [
  "coginebot://",
  "http://localhost:8081",
  "http://127.0.0.1:8081",
  "http://localhost:19006",
  "http://127.0.0.1:19006",
];

export interface AppHandles {
  app: Hono;
  prisma: PrismaClient;
  jobs: JobPublisher;
  sandbox: SandboxProvider;
  connector: DestinationEmulator;
  composio?: ComposioProvider;
  connectors: ConnectorRegistry;
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  executor: ReturnType<typeof createRunExecutor>;
  runtime: AgentRuntime;
  awaitIdle?: () => Promise<void>;
  backgroundFailures?: () => Array<{ name: string; count: number }>;
  stop: () => Promise<void>;
}

export function createApp(...args: Parameters<typeof buildApp>): Promise<AppHandles> {
  return runAsSystem("api startup and background work", () => buildApp(...args));
}

async function buildApp(
  overrides: Partial<AppEnv> & {
    prisma?: PrismaClient;
    realtime?: RealtimeFanout;
    sandbox?: SandboxProvider;
    composio?: ComposioProvider;
    pipedream?: ManagedConnectorProvider;
    messaging?: MessagingSurface;
    email?: TransactionalEmailProvider;
    billing?: BillingProvider;
    remoteConnectors?: RemoteConnectorDependencies;
    logger?: Logger;
    runtime?: AgentRuntime;
    contextStrategy?: AgentContextStrategy;
    routineClock?: () => Date;
    cloudAgentEmulator?: EmulatorCloudAgentProvider;
    readinessCheck?: () => Promise<unknown>;
    secretStore?: SecretStore;
    codexCatalog?: CodexLiveCatalog;
    catalogProbe?: RouterDeps["catalogProbe"];
    localT3Probe?: RouterDeps["localT3Probe"];
    openApiNow?: () => number;
    pluginRead?: PluginRead;
    deploymentTransferPeer?: DeploymentTransferPeer;
    workPoolProvider?: WorkPoolProvider & Partial<WorkPoolAssignmentReader>;
  } = {},
): Promise<AppHandles> {
  const {
    prisma: prismaOverride,
    realtime: realtimeOverride,
    sandbox: sandboxOverride,
    composio: composioOverride,
    pipedream: pipedreamOverride,
    messaging: messagingOverride,
    email: emailOverride,
    billing: billingOverride,
    remoteConnectors,
    logger: loggerOverride,
    runtime: runtimeOverride,
    contextStrategy,
    routineClock,
    cloudAgentEmulator,
    readinessCheck: readinessCheckOverride,
    secretStore: secretStoreOverride,
    codexCatalog: codexCatalogOverride,
    catalogProbe,
    localT3Probe,
    openApiNow,
    pluginRead,
    deploymentTransferPeer,
    workPoolProvider: workPoolProviderOverride,
    ...envOverrides
  } = overrides;
  const env = { ...loadEnv(process.env), ...envOverrides };
  const workPoolConfig = await loadWorkPoolConfig(process.env);
  const logger = loggerOverride ?? createServiceLogger({ service: SERVICE_NAMES.api });
  installLogger(logger);
  const created = prismaOverride
    ? { prisma: prismaOverride, pool: undefined }
    : createDb(env.databaseUrl, {
        poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
        applicationName: "rakazo-api",
        rowSecurity: true,
      });
  if (created.pool) {
    try {
      const status = await verifyRuntimeDatabase(created.prisma);
      if (!realtimeOverride && env.realtimeDatabaseUrl !== env.databaseUrl)
        await verifyRealtimeDatabase(
          env.realtimeDatabaseUrl,
          status.connectionEnforced,
          !status.problems.includes("runtime-not-prepared"),
        );
    } catch (error) {
      try {
        await created.prisma.$disconnect();
      } finally {
        await created.pool.end();
      }
      throw error;
    }
  } else if (env.wakeupDriver !== "memory") {
    await verifyRealtimeDatabase(env.databaseUrl, false, true);
  }
  // Injected database callers can supply their own check without opening another pool.
  const readiness =
    prismaOverride || readinessCheckOverride ? undefined : createReadinessProbe(env.databaseUrl);
  let { prisma } = created;
  const realtime =
    realtimeOverride ??
    (created.pool
      ? new PostgresRealtimeFanout({
          connectionString: env.realtimeDatabaseUrl,
          publisher: created.pool,
        })
      : new InMemoryRealtimeFanout());
  const secrets =
    secretStoreOverride ?? createSecretStore(env.encryptionKey, process.env, realtime);
  await secrets.start();
  if (secrets.describe().capabilities.degraded)
    logger.warn("Secret storage degraded; encrypted credentials remain available");
  prisma = withSecretPersistence(prisma, secrets);
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    resolveApprovalBatch: connectorBatchApprovalFromEffect,
    editOutgoingDraft,
  });
  const ticketBoardEnabled = env.ticketBoardEnabled;
  const boardEvents = createBoardEvents(realtime);
  const environmentSignupPolicy = signupPolicyFromEnv(env);
  const deploymentSettings = await prisma.deploymentSettings.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      signupsEnabled: environmentSignupPolicy.enabled,
      signupAllowlist: environmentSignupPolicy.allowlist.join(","),
      signupPolicyInitialized: true,
    },
    update: {},
  });
  if (!deploymentSettings.signupPolicyInitialized) {
    // Older versions created this row with schema defaults even though auth
    // still enforced the environment policy. Copy that effective policy once
    // so upgrades preserve behavior. Later starts reapply a non-empty
    // SIGNUP_ALLOWLIST; a blank value leaves the stored list alone.
    await prisma.deploymentSettings.updateMany({
      where: { id: "default", signupPolicyInitialized: false },
      data: {
        signupsEnabled: environmentSignupPolicy.enabled,
        signupAllowlist: environmentSignupPolicy.allowlist.join(","),
        signupPolicyInitialized: true,
      },
    });
  } else {
    const signupAllowlist = signupAllowlistBootUpdate(
      deploymentSettings.signupAllowlist,
      env.signupAllowlist,
      true,
    );
    if (signupAllowlist !== null) {
      await prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { signupAllowlist },
      });
      logger.info("applied SIGNUP_ALLOWLIST from the environment");
    }
  }

  const jobKind = env.wakeupDriver;
  const inMemoryJobs = jobKind === "memory" ? new InMemoryJobQueue(routineClock) : undefined;
  // prismaOverride skips createDb, so there is no shared pool. The previous
  // GraphileJobPublisher(databaseUrl) path opened its own connections; keep a
  // bounded pool for that override path instead of passing undefined.
  let ownedJobPool: Pool | undefined;
  if (!inMemoryJobs && !created.pool) {
    ownedJobPool = createPool(env.databaseUrl, {
      poolMax: parsePositiveInteger(process.env.DB_POOL_MAX, 4),
      applicationName: "rakazo-api-jobs",
      rowSecurity: true,
    });
  }
  const jobPool = created.pool ?? ownedJobPool;
  const shutdown = new AbortController();
  // Start chat where it arrives; recovery in the worker repairs a lost handoff.
  const runs = inMemoryJobs ? undefined : new RunStarter(realtime, { signal: shutdown.signal });
  const jobs =
    inMemoryJobs ??
    new RunJobPublisher(
      prisma,
      new GraphileJobPublisher(
        jobPool ??
          (() => {
            throw new Error("Graphile job publisher requires a PostgreSQL pool");
          })(),
        prisma,
      ),
      runs!,
    );
  const ticketChanges = createTicketChangeNotifier({
    boardEvents,
    jobs,
    prisma,
    ticketBoardEnabled,
  });
  const sandbox: SandboxProvider =
    sandboxOverride ??
    createRunSandbox(env.sandboxProvider, {
      ...sandboxProviderOptionsFromEnv(),
      supervisorUrl: env.sandboxSupervisorUrl,
      supervisorToken: env.sandboxSupervisorToken,
      e2bApiKey: env.e2bApiKey,
      daytonaApiKey: env.daytonaApiKey,
      daytonaApiUrl: env.daytonaApiUrl,
      daytonaTarget: env.daytonaTarget,
      boxApiKey: env.boxApiKey,
      boxApiUrl: env.boxApiUrl,
      dataDir: env.dataDir,
      prisma,
    });
  const mcpOAuth = new McpOAuthBroker(
    prisma,
    secrets,
    remoteConnectors,
    env.mcpAllowPrivateEndpoint,
    {
      enabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      databaseUrl: env.databaseUrl,
    },
  );
  const memoryProviders = new SpaceMemoryProviderResolver(prisma, secrets);
  const oauthLogins = new ModelOAuth(new ModelOAuthSessions(prisma), secrets);
  const home = new LocalAgentHomeStore(env.dataDir, prisma);
  await home.removeStaleStaging().catch((error) => {
    logger.warn("workspace staging cleanup", { error });
  });
  const artifacts = new LocalArtifactStore(env.dataDir);
  const slackRedirect = URL.parse(SLACK_INSTALL_CALLBACK, env.apiUrl);
  const slackProvider =
    env.slackInstallClientId &&
    env.slackInstallClientSecret &&
    env.slackInstallSigningSecret &&
    slackRedirect?.protocol === "https:" &&
    !slackRedirect.username &&
    !slackRedirect.password &&
    secrets.prepareWrite
      ? new SlackInstallProvider({
          clientId: env.slackInstallClientId,
          clientSecret: env.slackInstallClientSecret,
          signingSecret: env.slackInstallSigningSecret,
          redirectUri: slackRedirect.toString(),
        })
      : undefined;
  const messagingInstallations = new MessagingInstallations(prisma, secrets, slackProvider);
  const groupRunTeardowns = createGroupRunTeardownRecovery({ prisma, sandbox });
  const slackMessaging = new SlackWorkspaceMessaging(messagingInstallations, slackProvider, {
    prisma,
    artifacts,
    events,
    jobs,
    settleComputerTeardown: groupRunTeardowns.settle,
  });
  const memory = new MarkdownMemoryStore(prisma);
  const cloudT3 = { mode: process.env.CLOUD_T3_MODE };
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      cloud: { sandbox, ...cloudT3 },
      stdioEnabled: env.mcpStdioEnabled,
      allowedCommands: env.mcpStdioAllowedCommands,
      network: remoteConnectors,
      events,
      allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv(env);
  const pipedream =
    pipedreamOverride ??
    (isPipedreamEnabled(pipedreamConfig) ? new PipedreamConnector(pipedreamConfig) : undefined);
  // This process registers the inbound sink (messaging.onInbound below),
  // so it's the one that must hold Telegram's live getUpdates connection and
  // Feishu/Lark's live WebSocket connection — see messagingPlatformsFromEnv's
  // docstring for why a second poller elsewhere (e.g. the worker) would break this.
  const messagingPlatforms = messagingPlatformsFromEnv(env, { pollInboundMessages: true });
  let dynamicMessaging: DynamicMessagingSurface | undefined;
  const larkMessagingSettings = new LarkMessagingSettings(prisma, secrets, {
    envFallback: env,
    onChanged: async () => {
      await dynamicMessaging?.reload();
    },
  });
  const canRunDynamicMessaging = canRunDynamicMessagingSurface({
    deploymentModelConfigured: env.deploymentModelConfigured,
    openSignup: env.messagingOpenSignup,
  });
  if (!messagingOverride && canRunDynamicMessaging) {
    dynamicMessaging = new DynamicMessagingSurface({
      staticPlatforms: messagingPlatforms,
      larkSettings: larkMessagingSettings,
      pollInboundMessages: true,
    });
  }
  const messaging: MessagingSurface | undefined = messagingOverride ?? dynamicMessaging;
  const localEmailEmulator =
    !emailOverride && !env.smtpUrl && env.emailEmulator
      ? new EmailEmulator((message) => {
          getLogger().info("email emulator captured message", {
            "email.subject": message.subject,
          });
        })
      : undefined;
  if (localEmailEmulator && !isLoopbackHost(env.apiHost)) {
    throw new Error("EMAIL_EMULATOR requires API_HOST to be a loopback host");
  }
  const email: TransactionalEmailProvider | undefined =
    emailOverride ??
    (env.smtpUrl
      ? new SmtpEmailProvider({ url: env.smtpUrl, from: env.emailFrom ?? "" })
      : localEmailEmulator);
  const stripeBilling = stripeBillingConfigFromEnv(env);
  const billingProvider: BillingProvider | undefined =
    billingOverride ?? (stripeBilling ? new StripeBillingProvider(stripeBilling) : undefined);
  const billing = billingProvider
    ? createBillingService({ prisma, provider: billingProvider, webOrigin: env.webOrigin })
    : undefined;
  const installed = new InstalledConnectorProvider(
    prisma,
    secrets,
    remoteConnectors,
    env.mcpAllowPrivateEndpoint,
  );
  const integrationSettings = new IntegrationProviderSettings(prisma, secrets, env.encryptionKey, {
    composio:
      composioOverride ??
      (isComposioEnabled(env.composioApiKey)
        ? new ComposioConnector(env.composioApiKey)
        : undefined),
    pipedream,
  });
  const native = new NativeConnectorProvider(prisma, secrets, env.apiUrl, {
    network: remoteConnectors,
    allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    artifacts,
  });
  const stack = createConnectorStack(false, composioOverride, [
    native,
    installed,
    ...integrationSettings
      .providers()
      .filter((provider) => !composioOverride || provider.describe().id !== "composio"),
    mcp,
  ]);
  const connector = stack.destination;
  await connector.start();
  integrationSettings.warmDirectories();
  const runtime =
    runtimeOverride ??
    (env.agentRuntime === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiAgentRuntime({
          sessionRoot: env.piSessionRecording ? piSessionsRoot(env.dataDir) : undefined,
        }));
  const notifications = new ExpoPushProvider(env.dataDir, (sessionId) =>
    pushSessionExpiresAt(prisma, sessionId),
  );
  const workPoolProvider =
    workPoolConfig &&
    (workPoolProviderOverride ?? new GitHubWorkPool(workPoolConfig.config, workPoolConfig.token));
  const workPool =
    workPoolConfig &&
    workPoolProvider &&
    createWorkPoolTools({
      config: workPoolConfig.config,
      provider: workPoolProvider,
      prisma,
      events,
      notifications,
    });
  const auth = createAuth(prisma, {
    passwordAuth: env.passwordAuth,
    oidc: env.oidc,
    secret: env.authSecret,
    baseURL: env.authUrl,
    webOrigin: env.webOrigin,
    signupsEnabled: env.signupsEnabled,
    signupAllowlist: env.signupAllowlist,
    email,
    onEmailError: (error) => getLogger().error("transactional email delivery failed", error),
    extraOrigins: [...MOBILE_AUTH_ORIGINS, ...env.extraWebOrigins],
    beforeDeleteUser: async (userId) => {
      // Only a last member's deletion cascades through the Space. A bot handoff
      // can leave them with an attached computer as well as prior retirements.
      const where = {
        scope: "member",
        space: { organization: { members: soleOrganizationMember(userId) } },
      };
      const machines = await prisma.computer.findMany({ where });
      if (machines.some((m) => m.userId !== userId || !canRetireMemberComputer(sandbox, m)))
        return "cleanup-pending";

      await billing?.cancelForDeletedUser(userId);
      await beginMemberChatErasure(prisma, userId);
      if (machines.length)
        await reconcileMemberComputers(
          { prisma, sandbox, home, jobs, events },
          machines.map((m) => m.id),
        );
      // Recheck the full scope in case a computer appeared before revocation.
      if (await prisma.computer.findFirst({ where, select: { id: true } }))
        return "cleanup-pending";
      await eraseMemberChats({ prisma, artifacts }, userId);
      const bots = await prisma.bot.findMany({
        where: { userId },
        select: { id: true, userId: true, spaceId: true, name: true, archivedAt: true },
      });
      await Promise.all(
        bots.map((bot) =>
          destroyBot(
            { prisma, sandbox, home, jobs, artifacts, dataDir: env.dataDir },
            bot,
            {
              operationId: `account-delete:${userId}`,
              traceId: `account-delete:${userId}`,
              spaceId: bot.spaceId,
              userId,
              botId: bot.id,
              signal: new AbortController().signal,
            },
            { deleteMemories: true, erasingAccount: true },
          ),
        ),
      );
      await removePiUserSessions(env.dataDir, userId);
      await deletePushToken(env.dataDir, userId).catch((error) =>
        getLogger().error("push token removal failed", error),
      );
    },
    // The session change already happened, so a token file failure must not fail sign-out.
    afterDeleteSession: async (session) => {
      await endSessionPushToken(env.dataDir, session.userId, session.id).catch((error) =>
        getLogger().error("push token removal failed", error),
      );
    },
    afterReplaceSession: async (previous, session) => {
      await endSessionPushToken(env.dataDir, session.userId, previous.id, session.id).catch(
        (error) => getLogger().error("push token session update failed", error),
      );
    },
  });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection(
    {
      CLOUD_AGENT_PROVIDER: env.cloudAgentProvider,
      CURSOR_API_KEY: env.cursorApiKey,
      CLOUD_AGENT_SPACE_ID: env.cloudAgentSpaceId,
    },
    cloudAgentEmulator,
  );
  // One cache serves models.list, selection validation, and run-time model
  // resolution alike, so a list call warms the run path in this process.
  const codexCatalog = codexCatalogOverride ?? new CodexCatalogCache();
  const providerCatalogSelections = new ProviderCatalogSelections(env.encryptionKey);
  const t3Catalog = startT3ModelCatalog({
    prisma,
    connector: mcp,
    tokenFile: process.env.T3_EVENTS_TOKEN_FILE?.trim() || undefined,
    catalogOrigin: process.env.T3_EVENTS_ORIGIN?.trim(),
    defaultEffort: process.env.T3_DEFAULT_THINKING_EFFORT,
    allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
  });
  const readT3Thread = createT3ThreadReader({
    prisma,
    connector: mcp,
    cloudMode: cloudT3?.mode,
  });
  const t3SessionController = createT3SessionController({
    prisma,
    jobs,
    events,
    connector: mcp,
    cloudMode: cloudT3?.mode,
  });
  const executor = createRunExecutor({
    contextStrategy,
    routineClock,
    prisma,
    runtime,
    codexCatalog,
    modelLiveCatalogEnabled: env.modelLiveCatalogEnabled,
    sandbox,
    memory,
    memoryProviders,
    home,
    artifacts,
    connector: stack.connector,
    t3ModelContext: (context) => t3Catalog.modelContext(mcp.offeredMcpOrigins(context)),
    t3Attachments: createT3AttachmentSource({
      prisma,
      readThread: readT3Thread,
      tokenFile: process.env.T3_EVENTS_TOKEN_FILE?.trim(),
      origin: process.env.T3_EVENTS_ORIGIN?.trim(),
      allowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      network: remoteConnectors,
    }),
    projectGitAuth: native.oauth,
    cloudT3,
    connectors: stack.connector,
    listConnectedPluginSlugs: async (userId) => {
      const provider = await integrationSettings.resolve("composio");
      if (!provider) return [];
      return provider.listConnectedExternalIds({
        userId,
        spaceId: "",
        operationId: "connections.sync",
        traceId: "connections.sync",
        signal: AbortSignal.timeout(15_000),
      });
    },
    secrets: [
      env.deploymentModelKey ?? "",
      env.composioApiKey ?? "",
      env.cursorApiKey ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    secretStore: secrets,
    providerCatalogSelections,
    secretHttp: remoteConnectors,
    mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
    platformModelAllowlist: env.platformModelAllowlist,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    dataDir: env.dataDir,
    notifications,
    jobs,
    events,
    onTicketChange: ticketChanges,
    workPool,
    processName: SERVICE_NAMES.api,
    ticketBoardEnabled,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: createWebProvider(),
    cloudAgent,
    shutdownSignal: shutdown.signal,
  });

  const nativeEvents = new NativeRoutineEventService(
    prisma,
    native.oauth,
    native.eventHooks,
    jobs,
    events,
    env.apiUrl,
    remoteConnectors,
    native.slackEventHooks,
  );
  const jobHandlers = createBackgroundJobHandlers({
    reminderProvider: native,
    nativeEvents,
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    workerId: `${hostname()}:${process.pid}`,
    runtime,
    secretStore: secrets,
    memoryProviders,
    platformModelAllowlist: env.platformModelAllowlist,
    deploymentModelKey: env.deploymentModelKey,
    deploymentModelConfigured: env.deploymentModelConfigured,
    messaging,
    artifacts,
    cloudAgent,
  });
  if (inMemoryJobs) {
    await inMemoryJobs.start(jobHandlers);
  }
  runs?.attach(jobHandlers);
  const reconciler = inMemoryJobs
    ? createJobReconciler({
        prisma,
        jobs,
        events,
        notifications,
        reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
        reconcileUsageChecks: createUsageCheckReconciler({ prisma, events }),
        reconcilePrivateReminders: () => enqueueDuePrivateReminders(prisma, jobs),
        reconcileSignalPools: async () => {
          await reconcilePendingSignals({ prisma, jobs });
        },
        reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
        reconcileMemberComputers: () =>
          reconcileMemberComputers({ prisma, sandbox, home, jobs, events }),
        reconcileAbandonedBoots: createAbandonedBootRecovery({ prisma, events }),
        reconcileComputerActiveLimits: createComputerActiveLimitRecovery({ prisma, sandbox, jobs }),
        reconcileGroupRunTeardowns: groupRunTeardowns.reconcile,
        reconcileNativeEvents: () => nativeEvents.reconcile(),
        auditRetentionDays: auditEventRetentionDays(process.env.AUDIT_EVENT_RETENTION_DAYS),
      })
    : undefined;
  reconciler?.start();
  const stopAssignmentPolling =
    inMemoryJobs && workPoolConfig && workPoolProvider?.listAssignments
      ? startWorkPoolAssignmentPolling({
          config: workPoolConfig.config,
          provider: {
            listAssignments: workPoolProvider.listAssignments.bind(workPoolProvider),
            verifyComment: workPoolProvider.verifyComment.bind(workPoolProvider),
            read: workPoolProvider.read.bind(workPoolProvider),
            hasComment: workPoolProvider.hasComment.bind(workPoolProvider),
            comment: workPoolProvider.comment.bind(workPoolProvider),
            setStage: workPoolProvider.setStage.bind(workPoolProvider),
            setOwner: workPoolProvider.setOwner.bind(workPoolProvider),
            ...(workPoolProvider.readLinkedPullRequest && {
              readLinkedPullRequest: workPoolProvider.readLinkedPullRequest.bind(workPoolProvider),
            }),
          },
          prisma,
          jobs,
          events,
          notifications,
        })
      : undefined;

  const deploymentTransfer = createDeploymentTransferService({
    prisma,
    secrets,
    origin: env.webOrigin,
    peer: deploymentTransferPeer ?? createDeploymentTransferPeer(),
  });
  const router = createRouter({
    email,
    routineClock,
    deploymentTransfer,
    pageSharingEnabled: env.pageSharingEnabled,
    pluginRead,
    openApiPreviewKey: env.encryptionKey,
    botPackageBindingKey: env.encryptionKey,
    openApiNow,
    cloudAgent,
    codexCatalog,
    scriptedRuntime: runtime.describe().capabilities.scripted,
    catalogProbe,
    providerCatalogSelections,
    prisma,
    events,
    ticketChanges,
    boardEvents,
    realtime,
    auth,
    jobs,
    sandbox,
    memory,
    memoryProviders,
    home,
    secrets,
    oauthLogins,
    integrationSettings,
    nativeConnectors: native,
    mcpOAuth,
    localT3Probe,
    mcpConnector: mcp,
    readT3Thread,
    t3SessionController,
    composio: stack.composio,
    connectors: stack.connector,
    remoteConnectors,
    artifacts,
    dataDir: env.dataDir,
    billing,
    messagingInstallations,
    larkMessagingSettings: dynamicMessaging ? larkMessagingSettings : undefined,
    messaging: {
      get enabled() {
        return Boolean((messaging?.platforms().length ?? 0) > 0 || slackProvider);
      },
      get providers() {
        return messaging?.platforms().map((platform) => platform.provider) ?? [];
      },
      openSignup: env.messagingOpenSignup,
    },
    env: {
      ticketBoardEnabled,
      agentRuntime: env.agentRuntime,
      containerized:
        Boolean(env.desktopStackToken) ||
        existsSync("/.dockerenv") ||
        existsSync("/run/.containerenv"),
      modelLiveCatalogEnabled: env.modelLiveCatalogEnabled,
      platformModelAllowlist: env.platformModelAllowlist,
      defaultProvider: env.defaultProvider,
      defaultModel: env.defaultModel,
      teamChatJudgeProvider: env.teamChatJudgeProvider,
      teamChatJudgeModel: env.teamChatJudgeModel,
      deploymentModelConfigured: env.deploymentModelConfigured,
      deploymentModelHostCredentials: env.deploymentModelHostCredentials,
      webOrigin: env.webOrigin,
      privacyPolicyUrl: env.privacyPolicyUrl,
      screenProxySecret: env.screenProxySecret,
      sandboxProvider: env.sandboxProvider,
      gitSha: env.gitSha,
      updaterUrl: env.updaterUrl,
      updaterToken: env.updaterToken,
      imageTag: env.imageTag,
      integrationsCatalogUrl: env.integrationsCatalogUrl,
      mcpAllowPrivateEndpoint: env.mcpAllowPrivateEndpoint,
      mcpStdioEnabled: env.mcpStdioEnabled,
      mcpStdioAllowedCommands: env.mcpStdioAllowedCommands,
    },
  });
  const rpc = new RPCHandler(router, {
    clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
  });
  const app = new Hono();
  app.use(
    "*",
    requestLogging(logger, {
      sensitiveRoute: sharedPageLogRoute,
    }),
  );
  // This fixed asset is fetched without credentials by sandboxed viewers.
  mountPageRuntime(app);
  mountSharedPages(app, prisma, {
    enabled: env.pageSharingEnabled,
    trustedProxies: env.trustedProxies,
  });
  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (!origin) return env.webOrigin;
        return isTrustedOrigin(origin, env) ? origin : "";
      },
      credentials: true,
    }),
  );
  // Session and account replies must never be stored by a client or an HTTP cache.
  for (const path of ["/api/auth/*", "/rpc/*", "/api/connectors/oauth/*"]) {
    app.use(path, async (c, next) => {
      await next();
      c.header("cache-control", "no-store");
    });
  }
  for (const [path, reason] of [
    ["/api/auth/*", "authentication"],
    ["/api/connectors/oauth/*", "connector authorization callback"],
    ["/api/connectors/events/*", "native event webhook"],
    ["/api/connectors/enterprise/*", "native enterprise webhook"],
    ["/api/deployment-transfer/v1/*", "deployment transfer peer protocol"],
    ["/api/v1/bots/*", "bot webhook"],
    ["/api/v1/messaging/*", "messaging webhook"],
    ["/api/v1/phone/*", "messaging webhook"],
  ] as const) {
    app.use(path, (_c, next) => runAsSystem(reason, next));
  }
  slackMessaging.start();
  if (slackProvider) {
    app.post(SLACK_INSTALL_EVENTS, (c) => slackMessaging.webhook(c.req.raw));
    app.get(SLACK_INSTALL_START, async (c) => {
      c.header("cache-control", "no-store");
      c.header("referrer-policy", "no-referrer");
      const url = new URL(c.req.url);
      const next = `${SLACK_INSTALL_START}${url.search}`;
      if (!isSlackInstallStart(next)) return c.body(null, 400);
      try {
        const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
        if (!session?.user.id) {
          const signIn = new URL("/sign-in", env.webOrigin);
          signIn.searchParams.set("next", next);
          return c.redirect(signIn.toString(), 303);
        }
        const destination = await slackMessaging.installations.browserDestination(
          session.user.id,
          url.searchParams.get("state")!,
        );
        return c.redirect(destination, 303);
      } catch {
        return c.redirect(new URL("/app?slackInstallation=failed", env.webOrigin).toString(), 303);
      }
    });
    app.get(SLACK_INSTALL_CALLBACK, async (c) => {
      c.header("cache-control", "no-store");
      c.header("referrer-policy", "no-referrer");
      const returnUrl = new URL("/app", env.webOrigin);
      let outcome = "failed";
      try {
        const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
        if (session?.user.id) {
          const completed = await slackMessaging.installations.complete(
            session.user.id,
            c.req.query("state") ?? "",
            c.req.query("error") ? undefined : c.req.query("code"),
          );
          outcome = completed ? "connected" : "cancelled";
        }
      } catch {
        // Slack authorization codes, state and provider payloads never enter logs.
      }
      returnUrl.searchParams.set("slackInstallation", outcome);
      return c.redirect(returnUrl.toString(), 303);
    });
  }
  registerNativeEventWebhooks(app, nativeEvents);
  registerNativeEnterpriseWebhooks(app, native.enterpriseHooks);
  app.get("/api/connectors/oauth/start", async (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      const state = c.req.query("state") ?? "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error("Invalid authorization attempt");
      const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
      if (!session?.user.id) {
        const signIn = new URL("/sign-in", env.webOrigin);
        signIn.searchParams.set("next", `/api/connectors/oauth/start?state=${state}`);
        const signInUrl = signIn.toString().replaceAll("&", "&amp;").replaceAll('"', "&quot;");
        return c.html(
          `<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign in to connect</title><body><p>Sign in to continue connecting this account.</p><p><a href="${signInUrl}">Sign in</a></p></body></html>`,
          401,
        );
      }
      const destination = await native.oauth.launchDestination(
        state,
        session.user.id,
        c.req.raw.signal,
      );
      if (typeof destination !== "string") {
        const nonce = randomBytes(16).toString("base64");
        c.header(
          "content-security-policy",
          `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'`,
        );
        const zh = /^zh/i.test(c.req.header("accept-language") ?? "");
        return c.html(githubConnectPage(destination.githubInstall, state, nonce, zh));
      }
      return c.redirect(destination);
    } catch {
      return c.text(
        "This connection attempt is unavailable. Return to CogineBot and connect again.",
        400,
      );
    }
  });
  app.get(GITHUB_APP_SETUP_PATH, async (c) => {
    c.header("referrer-policy", "no-referrer");

    try {
      const session = await auth.api.getSession({
        headers: sessionHeaders(c.req.raw),
      });
      if (!session?.user.id || c.req.query("error")) throw new Error("Invalid GitHub setup");
      if (c.req.query("setup_action") === "request")
        return c.text(
          "Installation requested. Connect the existing installation once approved.",
          202,
        );
      const redirect = await native.oauth.githubSetup(
        c.req.query("state") ?? "",
        session.user.id,
        c.req.query("installation_id"),
        c.req.query("account"),
      );
      return c.redirect(redirect, 303);
    } catch {
      return c.text("GitHub setup unavailable. Return to CogineBot and connect again.", 400);
    }
  });
  app.get("/api/connectors/oauth/callback", async (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      const session = await auth.api.getSession({ headers: sessionHeaders(c.req.raw) });
      if (!session?.user.id) throw new Error("An authenticated initiating user is required");
      await native.oauth.callback(
        {
          state: c.req.query("state") ?? "",
          code: c.req.query("code"),
          enterpriseCode: c.req.query("auth_code"),
          denied: Boolean(c.req.query("error")),
          pickedFileIds: c.req.query("picked_file_ids"),
        },
        c.req.raw.signal,
        session.user.id,
      );
      return c.html(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Account connected</title><body><p>Account connected. You can close this window and return to CogineBot.</p></body></html>',
      );
    } catch {
      return c.html(
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorization not completed</title><body><p>Authorization did not complete. Return to CogineBot and connect the account again.</p></body></html>',
        400,
      );
    }
  });
  app.get("/api/auth/capabilities", (c) => {
    return c.json({
      sso: env.oidc
        ? { name: env.oidc.name, availability: auth.ssoAvailability() ?? "checking" }
        : null,
      passwordAuth: env.passwordAuth !== false,
      passwordReset: env.passwordAuth !== false && Boolean(email),
      resetUrl:
        env.passwordAuth !== false && email ? new URL("/reset-password", env.webOrigin).href : null,
      billing: Boolean(billing),
    } satisfies AuthCapabilities);
  });
  if (localEmailEmulator && env.nodeEnv === "development") {
    app.get(
      "/api/dev/emails",
      () =>
        new Response(JSON.stringify(localEmailEmulator.sent), {
          headers: { "cache-control": "no-store", "content-type": "application/json" },
        }),
    );
  }
  const diskUsageDeadlines = new WeakMap<object, number>();
  app.use("/rpc/*", async (c, next) => {
    const path = new URL(c.req.raw.url).pathname.replace(/\/$/, "");
    if (
      path !== "/rpc/computer/diskUsage" &&
      path !== "/rpc/computer/planCleanup" &&
      path !== "/rpc/computer/confirmCleanup"
    )
      return next();
    const request = c.req.raw;
    const timeout = AbortSignal.timeout(COMPUTER_DISK_USAGE_TIMEOUT_MS);
    const signal = AbortSignal.any([request.signal, timeout]);
    diskUsageDeadlines.set(c, performance.now() + COMPUTER_DISK_USAGE_TIMEOUT_MS);
    c.req.raw = new Request(request, { signal });
    try {
      await withAbort(next(), signal);
    } catch (error) {
      if (timeout.aborted && !request.signal.aborted) return c.body(null, 504);
      throw error;
    }
  });
  mountApiRequestBodyLimits(app);
  mountDeploymentTransferHttp(app, deploymentTransfer);
  mountScreenTarget(app, prisma, env.screenProxySecret);
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const path = new URL(c.req.url).pathname.replace("/api/auth", "");
    if (isBlockedAuthPath(path)) {
      return c.json({ error: "Not available in version 1" }, 404);
    }
    return auth.handler(emptyAuthBodyAsJson(c.req.raw));
  });
  mountLocalSettings(app, { token: env.desktopStackToken, prisma, rpc });
  const requestSession = async (request: Request, signal?: AbortSignal) =>
    runAsSystem("authenticate the request session", async () => {
      signal?.throwIfAborted();
      const session = await auth.api.getSession({ headers: sessionHeaders(request) });
      signal?.throwIfAborted();
      if (!session?.user) return null;
      const actor = await actorFromMembership(
        requireMembership(prisma, session.user.id, request.headers.get("x-rakazo-space-id")),
      );
      return { actor, sessionId: session.session.id, sessionUserId: session.user.id };
    });
  const sessionActor = async (request: Request, signal?: AbortSignal) =>
    (await requestSession(request, signal))?.actor ?? null;
  const bindAuditRequestIp = createAuditRequestIpReader(env.trustedProxies);
  app.use("/rpc/*", async (c, next) => {
    const diskUsageDeadline = diskUsageDeadlines.get(c);
    const authSignal = diskUsageDeadline === undefined ? undefined : c.req.raw.signal;
    const session = await requestSession(c.req.raw, authSignal);
    const actor = session?.actor ?? null;
    if (actor) {
      enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    }
    authSignal?.throwIfAborted();
    const { matched, response } = await rpc.handle(c.req.raw, {
      prefix: "/rpc",
      context: {
        actor,
        sessionId: session?.sessionId,
        sessionAuthenticated: Boolean(session),
        sessionUserId: session?.sessionUserId,
        auditRequestIp: actor ? bindAuditRequestIp(c) : undefined,
        supportsWebsiteLoginCard: c.req.header(WEBSITE_LOGIN_CARD_HEADER) === "1",
        acceptLanguage: c.req.header("Accept-Language"),
        signal: c.req.raw.signal,
        diskUsageDeadline,
        supportsStorageSelection: c.req.header(COMPUTER_STORAGE_SELECTION_HEADER) === "1",
        // Same user in the same space, so leaving the space also ends a stream.
        // A database failure rejects this check; only a missing membership is unauthorized.
        stillAuthorized: async () => {
          const current = await sessionActor(c.req.raw, authSignal);
          return Boolean(
            actor && current?.userId === actor.userId && current.spaceId === actor.spaceId,
          );
        },
      },
    });
    if (matched) return c.newResponse(response.body, response);
    await next();
  });
  mountVoiceHttpRoutes(
    app,
    { prisma, secrets, assertAccess: (actor) => billing?.assertAccess(actor) ?? Promise.resolve() },
    async (c) => {
      const session = await requestSession(c.req.raw);
      if (session && !session.actor)
        throw new ORPCError("FORBIDDEN", { data: { reason: "space_forbidden" } });
      const actor = session?.actor ?? null;
      if (actor) enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
      return actor;
    },
  );
  mountWebhookHttpRoutes(app, { prisma, secrets, events, jobs });
  if (billing && billingProvider) {
    mountBillingRoutes(app, {
      billing,
      provider: billingProvider,
      webOrigin: env.webOrigin,
      authenticate: (request, spaceId) => {
        if (!spaceId) return sessionActor(request);
        const headers = new Headers(request.headers);
        headers.set("x-rakazo-space-id", spaceId);
        return sessionActor(new Request(request, { headers }));
      },
    });
  }
  // Shared with stop so a shutdown during retry delays does not restart polling.
  let messagingStopped = false;
  let clearMessagingRetryDelay: (() => void) | undefined;
  let messagingInitTask: Promise<void> | undefined;
  let clearTeamChatRetryDelay: (() => void) | undefined;
  let teamChatInitTask: Promise<void> | undefined;
  // Messaging webhooks only exist when the surface is enabled.
  let teamChatBridge: TeamChatBridge | undefined;
  /** Constructed even before start() succeeds so stop() can cancel in-flight startup. */
  let teamChatBridgeInstance: TeamChatBridge | undefined;
  const pendingTeamChatInbound = new PendingTeamChatInbound();
  const messagingReceipts = messaging ? createMessagingReceipts(messaging) : undefined;
  if (messaging) {
    const inboundDeps = {
      prisma,
      events,
      jobs,
      provision: (request, policyEnv) => provisionMessagingIdentity(prisma, request, policyEnv),
      openSignup: env.messagingOpenSignup,
      signupPolicy: {
        signupsEnabled: env.signupsEnabled,
        signupAllowlist: env.signupAllowlist,
      },
      artifacts,
      acknowledge: (event, runId) =>
        messagingReceipts?.acknowledge(event.threadId, event.handle, () =>
          runAsSystem("check for a channel reply before acknowledging", async () => {
            const messages = await prisma.message.findMany({
              where: { runId, role: "bot" },
              select: { id: true },
            });
            if (!messages.length) return false;
            return Boolean(
              await prisma.messagingOutbound.findFirst({
                where: {
                  sourceMessageId: { in: messages.map(({ id }) => id) },
                  OR: [
                    { deliveryState: { in: ["accepted", "delivered"] } },
                    { deliveryState: null, status: "sent", providerHandle: { not: null } },
                  ],
                },
                select: { id: true },
              }),
            );
          }),
        ),
    } satisfies Parameters<typeof createMessagingInboundHandler>[0];
    const inbound = createMessagingInboundHandler(inboundDeps);
    const handleTeamChatInbound = async (
      bridge: TeamChatBridge,
      event: MessagingInboundMessage,
    ) => {
      const mapped = toTeamChatInbound(event);
      if (!mapped) {
        await inbound(event);
        return;
      }
      await routeTeamChatMessage(inboundDeps, bridge, event, mapped);
    };
    const flushPendingTeamChatInbound = (bridge: TeamChatBridge) => {
      pendingTeamChatInbound.flush((event) => handleTeamChatInbound(bridge, event));
    };
    if (env.teamChatBotId) {
      const judge =
        env.teamChatJudgeProvider && env.teamChatJudgeModel
          ? new ModelTeamChatEngagementJudge({
              prisma,
              runtime,
              secrets,
              deploymentProvider: env.defaultProvider,
              deploymentModel: env.defaultModel,
              platformModelAllowlist: env.platformModelAllowlist,
              deploymentModelKey: env.deploymentModelKey,
              providerOverride: env.teamChatJudgeProvider,
              modelOverride: env.teamChatJudgeModel,
            })
          : new ModelTeamChatEngagementJudge({
              prisma,
              runtime,
              secrets,
              deploymentProvider: env.defaultProvider,
              deploymentModel: env.defaultModel,
              platformModelAllowlist: env.platformModelAllowlist,
              deploymentModelKey: env.deploymentModelKey,
            });
      const bridge = new TeamChatBridge({
        prisma,
        events,
        jobs,
        send: createMessagingTeamChatSender(messaging),
        providerId: "slack",
        botId: env.teamChatBotId,
        judge,
      });
      teamChatBridgeInstance = bridge;
      try {
        await bridge.start();
        teamChatBridge = bridge;
      } catch (error) {
        getLogger().error("team chat bridge failed to start; retrying", error);
        teamChatInitTask = (async () => {
          let delayMs = 2_000;
          while (!messagingStopped) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              clearTeamChatRetryDelay = () => {
                clearTimeout(timer);
                clearTeamChatRetryDelay = undefined;
                resolve();
              };
            });
            clearTeamChatRetryDelay = undefined;
            if (messagingStopped) return;
            try {
              await bridge.start();
              if (messagingStopped) {
                await bridge.stop();
                return;
              }
              teamChatBridge = bridge;
              flushPendingTeamChatInbound(bridge);
              return;
            } catch (retryError) {
              if (
                retryError instanceof Error &&
                retryError.message === "Team chat bridge start cancelled"
              ) {
                return;
              }
              getLogger().error("team chat bridge failed to start; retrying", retryError);
              delayMs = Math.min(delayMs * 5, 30_000);
            }
          }
        })();
      }
    }
    const handleInbound = async (event: MessagingInboundEvent) => {
      if (event.type !== "message") {
        await applyMessagingOutboundStatus(prisma, event, events);
        return;
      }
      if (prefersTeamChatSurface(event, env.teamChatBotId)) {
        const bridge = teamChatBridge;
        if (bridge) {
          await handleTeamChatInbound(bridge, event);
          return;
        }
        // Bridge is still starting (or retrying). Do not fall through to the
        // personal-line inbound path — that bypasses externalMessage ownership
        // and can wake routines for unlinked TeamChat senders.
        if (teamChatInitTask) {
          const pending = pendingTeamChatInbound.enqueue(event);
          if (!pending) {
            throw new Error("Team chat inbound buffer is full");
          }
          await pending;
          return;
        }
        throw new Error("Team chat bridge is unavailable");
      }
      await inbound(event);
    };
    messaging.onInbound((event) => runAsSystem("messaging inbound", () => handleInbound(event)));
    mountMessagingWebhookRoutes(app, { messaging });
    // Start polling-mode adapters (e.g. Telegram with no public webhook URL
    // registered) immediately rather than waiting for the first webhook
    // POST or outbound send to lazily trigger it. This is the process that
    // owns the inbound sink registered just above, so it must be the one
    // holding the live connection — a second poller elsewhere (e.g. the
    // worker) would only fight this one for Telegram's single getUpdates
    // slot without ever seeing the messages itself.
    // Bounded retries cover transient Telegram startup failures; polling-only
    // bots otherwise stay dark until an unrelated outbound send re-inits.
    messagingInitTask = (async () => {
      const delayMs = [0, 2_000, 10_000];
      for (let attempt = 0; attempt < delayMs.length; attempt += 1) {
        if (messagingStopped) return;
        if (delayMs[attempt]! > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs[attempt]);
            clearMessagingRetryDelay = () => {
              clearTimeout(timer);
              clearMessagingRetryDelay = undefined;
              resolve();
            };
          });
          clearMessagingRetryDelay = undefined;
        }
        if (messagingStopped) return;
        try {
          await messaging.initialize?.();
          return;
        } catch (error) {
          getLogger().error(
            attempt === delayMs.length - 1
              ? "messaging surface initialize failed"
              : "messaging surface initialize failed; retrying",
            error,
          );
        }
      }
    })();
  }

  mountDiagramScript(app);
  app.route(
    "/",
    healthRoutes(
      () => ({
        runtime: env.agentRuntime,
        sandbox: env.sandboxProvider,
        composio: Boolean(stack.composio),
        pipedream: Boolean(pipedream),
        messaging: (messaging?.platforms().length ?? 0) > 0,
        email: email?.describe().id ?? null,
        billing: billingProvider?.describe().id ?? null,
        jobs: jobKind,
        realtime: realtime.describe().id,
        secrets: secrets.describe(),
        degraded: secrets.describe().capabilities.degraded ?? false,
        revision: env.gitSha ?? null,
      }),
      readinessCheckOverride ?? readiness?.check,
    ),
  );

  oauthLogins.startCleanup();
  let stopPromise: Promise<void> | undefined;
  return {
    app,
    prisma,
    jobs,
    sandbox,
    connector,
    composio: stack.composio,
    connectors: stack.connector,
    messaging,
    email,
    executor,
    runtime,
    awaitIdle: inMemoryJobs ? () => inMemoryJobs.awaitIdle() : undefined,
    backgroundFailures: inMemoryJobs ? () => inMemoryJobs.failureCounts() : undefined,
    stop: () =>
      (stopPromise ??= runAsSystem("api shutdown", async () => {
        // Abort in-flight continueRun boot waits before draining jobs so stop() cannot sit
        // on waitForComputerReady for the full boot-wait window during shared Postgres journeys.
        auth.disposeOidcDiscovery();
        shutdown.abort();
        // Hand runs back while the database and realtime publisher are still open.
        const runsStopped = runs?.stop();
        const assignmentPollingStopped = stopAssignmentPolling?.();
        await readiness?.close().catch(() => undefined);
        await oauthLogins.stop();
        messagingStopped = true;
        await slackMessaging.stop();
        messagingReceipts?.stop();
        clearMessagingRetryDelay?.();
        clearTeamChatRetryDelay?.();
        pendingTeamChatInbound.reject(new Error("Team chat bridge stopped before startup"));
        // Cancel in-flight start() before awaiting the retry task so stop() cannot
        // sit on DB/reconcile work that bridge.start() is still running.
        await settleWithTimeout(
          teamChatBridgeInstance ? teamChatBridgeInstance.stop().catch(() => undefined) : undefined,
          TEAM_CHAT_STARTUP_SHUTDOWN_MS,
        );
        await messagingInitTask?.catch(() => undefined);
        await settleWithTimeout(teamChatInitTask, TEAM_CHAT_STARTUP_SHUTDOWN_MS);
        await messaging?.shutdown?.();
        await teamChatBridge?.stop();
        await email?.drain?.();
        await assignmentPollingStopped;
        await reconciler?.stop();
        await runsStopped;
        await executor.closeRemoteMcpSessions();
        await jobs.close();
        await deploymentTransfer.close();
        await t3Catalog.stop();
        await mcp.close();
        await mcpOAuth.close();
        await secrets.close();
        await realtime.close();
        await connector.stop();
        await nativeEvents.close();
        await native.close();
        await prisma.$disconnect().catch(() => undefined);
        await created.pool?.end().catch(() => undefined);
        await ownedJobPool?.end().catch(() => undefined);
        await logger.flush({ timeoutMs: 2_000 });
      })),
  };
}

export function isTrustedOrigin(
  origin: string,
  env: Pick<AppEnv, "webOrigin" | "apiUrl" | "authUrl"> & Partial<Pick<AppEnv, "extraWebOrigins">>,
) {
  if (!origin) return true;
  if (origin.startsWith("coginebot://")) return true;
  const allowed = new Set(
    [
      env.webOrigin,
      env.apiUrl,
      env.authUrl,
      ...(env.extraWebOrigins ?? []),
      ...MOBILE_AUTH_ORIGINS,
    ].flatMap(originVariants),
  );
  return allowed.has(origin);
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function originVariants(origin: string): string[] {
  if (!origin || origin === "coginebot://") return [];
  const variants = [origin, ...loopbackTwinOrigins(origin)];
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" || url.protocol === "https:") {
      variants.push(url.origin);
    }
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      const v6 = new URL(origin);
      v6.hostname = "[::1]";
      variants.push(v6.origin);
    }
  } catch {
    return variants;
  }
  return variants;
}

/**
 * No membership is no actor; a separately verified session lets the RPC layer
 * distinguish membership recovery from a rejected login. A database failure,
 * including the deployment-settings lookup, must stay a server error
 * so a blip does not look like a rejected session.
 */
export async function actorFromMembership(membership: Promise<Actor>): Promise<Actor | null> {
  try {
    return await membership;
  } catch (error) {
    if (error instanceof IsolationError) return null;
    throw error;
  }
}

/**
 * Some clients POST auth actions with an empty body (older phone sign-out, the web deletion code);
 * Better Auth rejects that before the endpoint runs.
 */
function emptyAuthBodyAsJson(request: Request) {
  if (
    request.method !== "POST" ||
    request.headers.get("content-length") !== "0" ||
    request.headers.has("transfer-encoding")
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Request(request, { headers, body: "{}" });
}

function sessionHeaders(request: Request) {
  const headers = new Headers(request.headers);
  const authz = headers.get("authorization");
  if (authz?.toLowerCase().startsWith("bearer ") && !headers.get("cookie")) {
    headers.set("cookie", `better-auth.session_token=${authz.slice(7).trim()}`);
  }
  return headers;
}

/**
 * An ORPCError is a decision the router made (BAD_REQUEST, UNAUTHORIZED, ...) and reaches the
 * caller intact. Everything else is flattened into an opaque "Internal server error", so
 * unless it is logged here the only record of what actually broke is gone.
 *
 * The cause chain matters as much as the message: undici and most SDKs report a bare
 * "fetch failed" and keep the host and errno one level down.
 */
export function logUnexpectedRpcError(error: unknown, path: readonly string[]): void {
  if (error instanceof ORPCError) return;
  const where = `rpc ${path.join("/")} failed`;
  getLogger().error(where, error);
}

/** Preserve diagnostics while exposing a provider quota rejection as a safe retryable status. */
export function handleRpcError(error: unknown, path: readonly string[]): void {
  logUnexpectedRpcError(error, path);
  if (error instanceof SandboxRateLimitError) {
    throw new ORPCError("TOO_MANY_REQUESTS", { message: error.message, cause: error });
  }
}
