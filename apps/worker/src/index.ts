import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher, JobWorkerHost } from "@rakazo/adapter-kit";
import {
  ComposioConnector,
  connectorBatchApprovalFromEffect,
  IntegrationProviderSettings,
  NativeConnectorProvider,
  NativeRoutineEventService,
  ProviderCatalogSelections,
} from "@rakazo/adapters";
import { parsePlatformModelAllowlist } from "@rakazo/core";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import { stopOnShutdownSignals } from "@rakazo/core/node/shutdown-signals";
import { createWorkerSecretStore } from "./secret-store.js";

loadRootEnv();

import {
  CodexCatalogCache,
  canRunDynamicMessagingSurface,
  createAbandonedBootRecovery,
  createBackgroundJobHandlers,
  createCloudAgentConnection,
  createCloudT3Verifier,
  createComputerActiveLimitRecovery,
  createConnectorStack,
  createGroupRunTeardownRecovery,
  createHoldingPullRequestSignalReconciler,
  createHoldingTimerPrecheck,
  createJobReconciler,
  createMessagingContextLoader,
  createPostgresReconciliationLeadership,
  createReservedGraphileJobWorkerHost,
  createRunExecutor,
  createRunSandbox,
  createRunSecretWriter,
  createRuntimeColdReviewJudge,
  createT3AttachmentSource,
  createT3SessionController,
  createT3ThreadReader,
  createTicketChangeNotifier,
  createUsageCheckReconciler,
  createWebProvider,
  createWorkPoolTools,
  DynamicMessagingSurface,
  databaseCapacityBackoffMs,
  drainRuns,
  ExpoPushProvider,
  enqueueDuePrivateReminders,
  GitHubWorkPool,
  GraphileJobPublisher,
  InMemoryJobQueue,
  InstalledConnectorProvider,
  isComposioEnabled,
  isPipedreamEnabled,
  LarkMessagingSettings,
  LocalAgentHomeStore,
  LocalArtifactStore,
  loadWorkPoolConfig,
  McpConnector,
  McpOAuthBroker,
  messagingEnvFromProcess,
  messagingPlatformsFromEnv,
  modelLiveCatalogEnabled,
  PiAgentRuntime,
  PipedreamConnector,
  PostgresRealtimeFanout,
  pipedreamConfigFromEnv,
  RUN_DRAIN_MS,
  RunJobPublisher,
  RunStarter,
  RunWorkerHost,
  reconcileCloudAgents,
  reconcileComputerUpdates,
  reconcileHoldings,
  reconcileMemberComputers,
  reconcilePendingSignals,
  reconcileT3ThreadWatches,
  resolveDeploymentModel,
  resolvePiSessionRoot,
  resolveSandboxProvider,
  ScriptedAgentRuntime,
  SpaceMemoryProviderResolver,
  sandboxProviderOptionsFromEnv,
  scanCloudT3ExternalSessions,
  startT3PushWatcher,
  startWorkPoolAssignmentPolling,
  withRunWorker,
  withSecretPersistence,
} from "@rakazo/adapters";
import { resolveEncryptionKey, resolveSupervisorToken } from "@rakazo/core";
import {
  auditEventRetentionDays,
  createBoardEvents,
  createDb,
  createThreadEvents,
  isTooManyDatabaseConnections,
  parsePositiveInteger,
  pushSessionExpiresAt,
  recordUsage,
  runAsSystem,
  verifyRealtimeDatabase,
  verifyRuntimeDatabase,
} from "@rakazo/db";
import { SERVICE_NAMES } from "@rakazo/logging";
import { createRootLogger } from "@rakazo/logging/axiom";
import { MarkdownMemoryStore } from "@rakazo/memory";

const logger = createRootLogger(SERVICE_NAMES.worker);

async function main() {
  const workPoolConfig = await loadWorkPoolConfig(process.env);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const poolMax = parsePositiveInteger(process.env.DB_POOL_MAX, 8);
  // Three queue listeners and reconciliation leadership hold connections. Leave
  // room for job queries and transactions instead of starting a stalled worker.
  const minimumPoolSize = workPoolConfig ? 7 : 6;
  if (process.env.WAKEUP_DRIVER !== "memory" && poolMax < minimumPoolSize)
    throw new Error(`DB_POOL_MAX must be at least ${minimumPoolSize} for the Graphile worker`);
  // Prisma, queue publishing, the three queue listeners and reconciliation
  // leadership share one bounded pool rather than opening a pool per component.
  // A larger max competes for Postgres max_connections (53300).
  const created = createDb(databaseUrl, {
    poolMax,
    applicationName: "rakazo-worker",
    rowSecurity: true,
  });
  const { pool } = created;
  let { prisma } = created;
  const realtimeUrl = process.env.REALTIME_DATABASE_URL?.trim() || databaseUrl;
  const status = await verifyRuntimeDatabase(prisma);
  if (realtimeUrl !== databaseUrl)
    await verifyRealtimeDatabase(
      realtimeUrl,
      status.connectionEnforced,
      !status.problems.includes("runtime-not-prepared"),
    );
  const realtime = new PostgresRealtimeFanout({
    connectionString: realtimeUrl,
    publisher: pool,
  });
  const secrets = await createWorkerSecretStore(process.env, realtime);
  if (secrets.describe().capabilities.degraded)
    logger.warn("Secret storage degraded; encrypted credentials remain available");
  prisma = withSecretPersistence(prisma, secrets);
  const events = createThreadEvents(prisma, realtime, {
    runSecretWriter: createRunSecretWriter(secrets),
    resolveApprovalBatch: connectorBatchApprovalFromEffect,
  });
  const ticketBoardEnabled = process.env.TICKET_BOARD_ENABLED === "true";
  const boardEvents = createBoardEvents(realtime);
  const dataDir = process.env.DATA_DIR ?? "./data";
  const runtime =
    process.env.AGENT_RUNTIME === "scripted"
      ? new ScriptedAgentRuntime()
      : new PiAgentRuntime({ sessionRoot: resolvePiSessionRoot(dataDir) });
  // Same resolver the API uses, so both processes agree on provider, model and key.
  const platformModelAllowlist = parsePlatformModelAllowlist(process.env.PLATFORM_MODEL_ALLOWLIST);
  const { key: deploymentModelKey, configured: deploymentModelConfigured } =
    resolveDeploymentModel();
  const sandboxProvider = resolveSandboxProvider(process.env);
  const sandbox = createRunSandbox(sandboxProvider, {
    ...sandboxProviderOptionsFromEnv(process.env),
    supervisorUrl: process.env.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    supervisorToken:
      sandboxProvider === "docker"
        ? resolveSupervisorToken(process.env)
        : process.env.SANDBOX_SUPERVISOR_TOKEN?.trim() || undefined,
    dataDir,
    prisma,
  });
  const allowPrivateEndpoint = process.env.MCP_ALLOW_PRIVATE_ENDPOINT === "true";
  const stdio = {
    enabled: process.env.MCP_STDIO_ENABLED === "true",
    allowedCommands: (process.env.MCP_STDIO_ALLOWED_COMMANDS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    databaseUrl,
  };
  const mcpOAuth = new McpOAuthBroker(prisma, secrets, {}, allowPrivateEndpoint, stdio);
  const cloudT3 = { mode: process.env.CLOUD_T3_MODE };
  const mcp = new McpConnector(
    prisma,
    secrets,
    {
      cloud: { sandbox, ...cloudT3 },
      stdioEnabled: stdio.enabled,
      allowedCommands: stdio.allowedCommands,
      events,
      allowPrivateEndpoint,
    },
    mcpOAuth,
  );
  const pipedreamConfig = pipedreamConfigFromEnv({
    pipedreamClientId: process.env.PIPEDREAM_CLIENT_ID,
    pipedreamClientSecret: process.env.PIPEDREAM_CLIENT_SECRET,
    pipedreamProjectId: process.env.PIPEDREAM_PROJECT_ID,
    pipedreamEnvironment: process.env.PIPEDREAM_ENVIRONMENT,
    encryptionKey: resolveEncryptionKey(process.env),
  });
  const pipedream = isPipedreamEnabled(pipedreamConfig)
    ? new PipedreamConnector(pipedreamConfig)
    : undefined;
  // pollInboundMessages stays false (the default) here: this process
  // only ever sends outbound (messaging.deliver jobs). It must never poll
  // Telegram or open a Feishu/Lark WebSocket — that would compete with the
  // API process, which is the one with the inbound sink actually wired up.
  const messagingEnv = messagingEnvFromProcess(process.env);
  const messagingPlatforms = messagingPlatformsFromEnv(messagingEnv);
  const larkMessagingSettings = new LarkMessagingSettings(prisma, secrets, {
    envFallback: messagingEnv,
  });
  const messaging = canRunDynamicMessagingSurface({
    deploymentModelConfigured,
    openSignup: process.env.MESSAGING_OPEN_SIGNUP === "true",
  })
    ? new DynamicMessagingSurface({
        staticPlatforms: messagingPlatforms,
        larkSettings: larkMessagingSettings,
        pollInboundMessages: false,
      })
    : undefined;
  const integrationSettings = new IntegrationProviderSettings(
    prisma,
    secrets,
    resolveEncryptionKey(process.env),
    {
      composio: isComposioEnabled(process.env.COMPOSIO_API_KEY)
        ? new ComposioConnector(process.env.COMPOSIO_API_KEY)
        : undefined,
      pipedream,
    },
  );
  const artifacts = new LocalArtifactStore(dataDir);
  const native = new NativeConnectorProvider(
    prisma,
    secrets,
    process.env.API_URL ?? "http://127.0.0.1:3100",
    { artifacts, allowPrivateEndpoint },
  );
  const stack = createConnectorStack(false, undefined, [
    native,
    new InstalledConnectorProvider(prisma, secrets, {}, allowPrivateEndpoint),
    ...integrationSettings.providers(),
    mcp,
  ]);
  const connector = stack.destination;
  await connector.start();
  integrationSettings.warmDirectories();
  const memoryProviders = new SpaceMemoryProviderResolver(prisma, secrets);
  const home = new LocalAgentHomeStore(dataDir, prisma);
  await home.removeStaleStaging().catch((error) => {
    logger.warn("workspace staging cleanup", { error });
  });
  const shutdown = new AbortController();
  const runDrain = drainRuns(
    shutdown.signal,
    process.env.RUN_DRAIN_ENABLED === "true" ? RUN_DRAIN_MS : 0,
  );
  const inMemoryJobs = process.env.WAKEUP_DRIVER === "memory" ? new InMemoryJobQueue() : undefined;
  const runs = new RunStarter(realtime, { signal: shutdown.signal });
  const jobs: JobPublisher =
    inMemoryJobs ?? new RunJobPublisher(prisma, new GraphileJobPublisher(pool, prisma), runs);
  const notifications = new ExpoPushProvider(dataDir, (sessionId) =>
    pushSessionExpiresAt(prisma, sessionId),
  );
  const workPoolProvider =
    workPoolConfig && new GitHubWorkPool(workPoolConfig.config, workPoolConfig.token);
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
  const ticketChanges = createTicketChangeNotifier({
    boardEvents,
    jobs,
    prisma,
    ticketBoardEnabled,
  });
  // One provider instance so emulator launches and polls share the same Map.
  const cloudAgent = createCloudAgentConnection();
  // Watched T3 threads use push when an events session is configured.
  const t3ExternalReadyCutoff = new Date();
  const readT3Thread = createT3ThreadReader({
    prisma,
    connector: mcp,
    cloudMode: cloudT3.mode,
    signal: shutdown.signal,
  });
  const t3Push = startT3PushWatcher({
    prisma,
    jobs,
    events,
    readThread: readT3Thread,
    processReadyCutoff: t3ExternalReadyCutoff,
    tokenFile: process.env.T3_EVENTS_TOKEN_FILE?.trim() || undefined,
    catalogOrigin: process.env.T3_EVENTS_ORIGIN?.trim(),
    defaultEffort: process.env.T3_DEFAULT_THINKING_EFFORT,
    connector: mcp,
    allowPrivateEndpoint,
  });
  const memoryStore = new MarkdownMemoryStore(prisma);
  const t3SessionController = createT3SessionController({
    prisma,
    jobs,
    events,
    connector: mcp,
    cloudMode: cloudT3.mode,
  });
  const executor = createRunExecutor({
    prisma,
    runtime,
    // Live per-account Codex catalog; never refreshes or writes credentials.
    codexCatalog: new CodexCatalogCache(),
    modelLiveCatalogEnabled: modelLiveCatalogEnabled(process.env, (message) =>
      logger.warn(`${message}. Live model discovery is disabled.`),
    ),
    sandbox,
    memory: memoryStore,
    memoryProviders,
    home,
    artifacts,
    connector: stack.connector,
    t3ModelContext: (context) => t3Push.modelContext(mcp.offeredMcpOrigins(context)),
    t3Attachments: createT3AttachmentSource({
      prisma,
      readThread: readT3Thread,
      tokenFile: process.env.T3_EVENTS_TOKEN_FILE?.trim(),
      origin: process.env.T3_EVENTS_ORIGIN?.trim(),
      allowPrivateEndpoint,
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
      deploymentModelKey ?? "",
      process.env.COMPOSIO_API_KEY ?? "",
      process.env.CURSOR_API_KEY ?? "",
      process.env.TYPESAFE_API_KEY ?? "",
    ].filter(Boolean),
    secretStore: secrets,
    providerCatalogSelections: new ProviderCatalogSelections(resolveEncryptionKey(process.env)),
    mcpAllowPrivateEndpoint: process.env.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    platformModelAllowlist,
    deploymentModelKey,
    deploymentModelConfigured,
    dataDir,
    notifications,
    jobs,
    events,
    onTicketChange: ticketChanges,
    workPool,
    processName: SERVICE_NAMES.worker,
    ticketBoardEnabled,
    messaging: messaging ? createMessagingContextLoader(prisma) : undefined,
    web: createWebProvider(),
    cloudAgent,
    stoppingSignal: shutdown.signal,
    shutdownSignal: runDrain.signal,
  });

  const nativeEvents = new NativeRoutineEventService(
    prisma,
    native.oauth,
    native.eventHooks,
    jobs,
    events,
    process.env.API_URL ?? "http://127.0.0.1:3100",
    undefined,
    native.slackEventHooks,
  );
  const jobHost: JobWorkerHost =
    inMemoryJobs ??
    withRunWorker(
      new RunWorkerHost(prisma, realtime, runs, { pool }),
      createReservedGraphileJobWorkerHost(pool, {
        concurrency: parsePositiveInteger(process.env.GRAPHILE_WORKER_CONCURRENCY, 4),
      }),
      () => {
        runDrain.end();
        shutdown.abort();
      },
    );
  const holdingBeforeTimerWake = createHoldingTimerPrecheck();
  const reconcileHoldingPullRequests = createHoldingPullRequestSignalReconciler({ prisma, jobs });
  const jobHandlers = createBackgroundJobHandlers({
    reminderProvider: native,
    nativeEvents,
    executor,
    prisma,
    sandbox,
    home,
    jobs,
    events,
    // Containers share Node's pid, including during rolling deploys.
    workerId: `${hostname()}:${process.pid}`,
    runtime,
    secretStore: secrets,
    memoryProviders,
    platformModelAllowlist,
    deploymentModelKey,
    deploymentModelConfigured,
    messaging,
    artifacts,
    cloudAgent,
    notifications,
    holdingBeforeTimerWake,
    t3Watch: {
      readThread: readT3Thread,
      verifySend: t3SessionController.verifySend,
      pushHealthy: () => t3Push.healthy(),
      verifyCompletedCloudT3: createCloudT3Verifier({
        prisma,
        sandbox,
        readThread: readT3Thread,
        controller: t3SessionController,
        events,
        memory: memoryStore,
        coldReviewJudge: createRuntimeColdReviewJudge({
          runtime,
          resolveModel: (scope) => executor.resolveModel(scope).catch(() => undefined),
          onUsage: async (event, scope) => {
            await recordUsage(prisma, event, { ...scope, operationKind: "setup" });
          },
        }),
      }),
    },
  });
  const reconciler = createJobReconciler({
    prisma,
    jobs,
    events,
    notifications,
    leadership: createPostgresReconciliationLeadership(pool),
    reconcileCloudAgents: () => reconcileCloudAgents({ prisma, jobs, cloudAgent }),
    reconcileT3Watches: () => reconcileT3ThreadWatches({ prisma, jobs }),
    reconcileCloudT3ExternalSessions: async () => {
      await scanCloudT3ExternalSessions({
        prisma,
        jobs,
        connector: mcp,
        sandbox,
        mode: cloudT3.mode,
        processReadyCutoff: t3ExternalReadyCutoff,
        signal: shutdown.signal,
      }).catch((error) => {
        logger.warn("Cloud T3 external session reconciliation failed", error);
      });
    },
    reconcileHoldings: async () => {
      await reconcileHoldings({
        prisma,
        jobs,
        events,
        notifications,
        beforeTimerWake: holdingBeforeTimerWake,
      });
    },
    reconcileHoldingPullRequests: async () => {
      await reconcileHoldingPullRequests();
    },
    reconcileSignalPools: async () => {
      await reconcilePendingSignals({ prisma, jobs });
    },
    reconcileUsageChecks: createUsageCheckReconciler({ prisma, events }),
    reconcilePrivateReminders: () => enqueueDuePrivateReminders(prisma, jobs),
    reconcileComputerUpdates: () => reconcileComputerUpdates({ prisma, jobs }),
    reconcileMemberComputers: () =>
      reconcileMemberComputers({ prisma, sandbox, home, jobs, events }),
    reconcileAbandonedBoots: createAbandonedBootRecovery({ prisma, events }),
    reconcileComputerActiveLimits: createComputerActiveLimitRecovery({ prisma, sandbox, jobs }),
    reconcileGroupRunTeardowns: createGroupRunTeardownRecovery({ prisma, sandbox }).reconcile,
    reconcileNativeEvents: () => nativeEvents.reconcile(),
    auditRetentionDays: auditEventRetentionDays(process.env.AUDIT_EVENT_RETENTION_DAYS),
  });
  let stopAssignmentPolling: ReturnType<typeof startWorkPoolAssignmentPolling>;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    shutdown.abort();
    stopPromise = (async () => {
      try {
        await stopAssignmentPolling?.();
        await reconciler.stop();
        await t3Push.stop();
        await jobHost.stop();
        runDrain.end();
        await executor.closeRemoteMcpSessions();
        await jobs.close();
        await mcp.close();
        await mcpOAuth.close();
        await secrets.close();
        await realtime.close();
        await connector.stop();
        await nativeEvents.close();
        await native.close();
        await prisma.$disconnect().catch(() => undefined);
        await pool.end().catch(() => undefined);
      } finally {
        await logger.flush({ timeoutMs: 2_000 });
      }
    })();
    return stopPromise;
  };
  const stopNow = () => {
    runDrain.end();
    return stop();
  };
  stopOnShutdownSignals(() =>
    stop().then(
      () => process.exit(),
      async (error) => {
        logger.error("worker shutdown failed", error);
        await logger.flush({ timeoutMs: 2_000 });
        process.exit(1);
      },
    ),
  );
  // graphile-worker fires completeJob() without awaiting it. When pool.connect()
  // then hits Postgres 53300, that rejection is unhandled. Exiting here is the
  // crash loop: Docker restarts the process before Postgres has reaped the old
  // backends, so the next boot cannot connect either. Stay up on that rejection
  // only — do not resume after uncaughtException (Node leaves the process in an
  // undefined state).
  process.on("uncaughtException", (error) => {
    logger.error("uncaughtException", error);
    process.exitCode = 1;
    void stopNow().finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandledRejection", reason);
    if (isTooManyDatabaseConnections(reason)) return;
    process.exitCode = 1;
    void stopNow().finally(() => process.exit(1));
  });

  // Direct runs can already be active while the scheduler waits for capacity.
  // Register shutdown first so those runs can drain even before Graphile starts.
  for (let attempt = 0; !stopping; attempt += 1) {
    try {
      await jobHost.start(jobHandlers);
      break;
    } catch (error) {
      if (stopping) return;
      if (!isTooManyDatabaseConnections(error)) {
        await stopNow();
        throw error;
      }
      logger.error("worker job host start waiting on database capacity", error);
      await sleep(databaseCapacityBackoffMs(attempt), undefined, { signal: shutdown.signal }).catch(
        () => undefined,
      );
    }
  }
  if (stopping) return;
  reconciler.start();
  if (!inMemoryJobs && workPoolConfig && workPoolProvider) {
    stopAssignmentPolling = startWorkPoolAssignmentPolling({
      config: workPoolConfig.config,
      provider: workPoolProvider,
      prisma,
      jobs,
      events,
      notifications,
      leadership: createPostgresReconciliationLeadership(pool, { lockId: 2 }),
    });
  }

  logger.info("worker ready", { degraded: secrets.describe().capabilities.degraded ?? false });
}

runAsSystem("worker process", main).catch(async (error) => {
  logger.error("worker startup failed", error);
  await logger.flush({ timeoutMs: 2_000 });
  // jobHost.start retries 53300 without bound above, so a saturated Postgres at
  // that step does not reach here. Other startup failures still exit.
  process.exit(1);
});
