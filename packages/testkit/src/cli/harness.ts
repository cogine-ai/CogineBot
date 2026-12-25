import { execSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { loadRootEnv } from "@rakazo/core/node/load-root-env";
import type { runAsSystem as RunAsSystem } from "@rakazo/db";
import type { createApp } from "../../../../apps/api/src/app.ts";
import { startT3AttachmentFixture } from "../t3-attachment-fixture.js";
import { t3SessionFixture } from "../t3-session-fixture.js";
import { startHarnessDatabase } from "./harness-database.js";
import { runProcess } from "./process.js";
import {
  parseIntegrationConcurrency,
  parseShard,
  runWithConcurrency,
  selectIntegrationSuites,
} from "./shard.js";

// Validate sharding before loading the environment or starting test services.
const shard = parseShard(process.argv.slice(2));
const ci = Boolean(process.env.CI);
loadRootEnv();

const integration = process.argv.includes("--integration");
const e2e = process.argv.includes("--e2e");
const sandboxArg = process.argv.find((arg) => arg.startsWith("--sandbox="));
const specArg = process.argv.find((arg) => arg.startsWith("--spec="));
const grepArg = process.argv.find((arg) => arg.startsWith("--grep="));
const runtimeArg = process.argv.find((arg) => arg.startsWith("--runtime="));
const sandboxProvider = sandboxArg?.slice("--sandbox=".length) ?? "fake";
const e2eSpec = specArg?.slice("--spec=".length);
const e2eGrep = grepArg?.slice("--grep=".length);
const agentRuntime = runtimeArg?.slice("--runtime=".length) ?? "scripted";

if (Number(integration) + Number(e2e) !== 1) {
  throw new Error("Pass exactly one of --integration or --e2e");
}
if (!["fake", "e2b", "daytona", "box"].includes(sandboxProvider)) {
  throw new Error('Sandbox must be "fake", "e2b", "daytona", or "box"');
}
if (integration && sandboxProvider !== "fake") {
  throw new Error("Integration tests only support the fake sandbox");
}
if (agentRuntime !== "pi" && agentRuntime !== "scripted") {
  throw new Error('Runtime must be "pi" or "scripted"');
}
if (sandboxProvider === "e2b" && !process.env.E2B_API_KEY) {
  throw new Error("E2B_API_KEY is required when --sandbox=e2b");
}
if (sandboxProvider === "daytona" && !process.env.DAYTONA_API_KEY) {
  throw new Error("DAYTONA_API_KEY is required when --sandbox=daytona");
}
if (sandboxProvider === "box" && !process.env.BOX_API_KEY) {
  throw new Error("BOX_API_KEY is required when --sandbox=box");
}

async function main() {
  const remainingLifecycleSuite =
    "packages/adapters/src/native-connectors/remaining-lifecycle.postgres.test.ts";
  const serviceStartupSuite = "packages/adapters/src/service-startup.postgres.test.ts";
  const databaseRestoreSuite = "packages/testkit/src/database-restore.postgres.test.ts";
  const privatePagesMigrationSuite =
    "packages/testkit/src/private-pages-migration.postgres.test.ts";
  const privatePagesSuite = "packages/testkit/src/pages.postgres.test.ts";
  const pageTransferSuite = "packages/testkit/src/page-transfer.postgres.test.ts";
  const pageShareSuite = "apps/api/src/page-shares.postgres.test.ts";
  const pageDeletionSuite = "packages/testkit/src/page-deletion.postgres.test.ts";
  const suites = [
    "packages/testkit/src/pi-offline.postgres.test.ts",
    "packages/testkit/src/pi-lazy-computer.postgres.test.ts",
    "packages/testkit/src/reply-announcements.postgres.test.ts",
    "packages/testkit/src/usage-accounting.postgres.test.ts",
    "packages/db/src/history-retrieval.postgres.test.ts",
    "packages/db/src/tool-result-history.postgres.test.ts",
    "packages/db/src/run-turn-checkpoint.postgres.test.ts",
    "packages/db/src/memory-cleanup.postgres.test.ts",
    "packages/testkit/src/agent-turn-checkpoint.postgres.test.ts",
    "packages/testkit/src/history-retrieval.postgres.test.ts",
    "packages/testkit/src/tool-result-history.postgres.test.ts",
    "packages/testkit/src/catalog-alias-approval.postgres.test.ts",
    "packages/testkit/src/openapi-import.postgres.test.ts",
    "packages/adapters/src/mcp-server-health.postgres.test.ts",
    "packages/adapters/src/mcp-oauth.postgres.test.ts",
    "packages/adapters/src/connect-app.postgres.test.ts",
    "apps/api/src/bot-packages.postgres.test.ts",
    "apps/api/src/deployment-transfer.postgres.test.ts",
    "apps/api/src/plugin-installs.postgres.test.ts",
    "apps/api/src/plugin-uninstall.postgres.test.ts",
    "apps/api/src/plugin-uninstall-worker.postgres.test.ts",
    "packages/testkit/src/takeover-release.postgres.test.ts",
    "packages/testkit/src/scoped-tool-writes.postgres.test.ts",
    "packages/testkit/src/question-routing.postgres.test.ts",
    "packages/testkit/src/history-short-product.postgres.test.ts",
    "packages/testkit/src/history-cache-default.postgres.test.ts",
    "packages/testkit/src/history-followup-product.postgres.test.ts",
    "packages/testkit/src/history-search-continuation.postgres.test.ts",
    "packages/testkit/src/history-product-loop.postgres.test.ts",
    "packages/testkit/src/history-clarification.postgres.test.ts",
    "packages/testkit/src/computer-approval.postgres.test.ts",
    "packages/testkit/src/eval-history.postgres.test.ts",
    "packages/testkit/src/eval-customer-support.postgres.test.ts",
    "packages/testkit/src/eval-ci-sandbox.postgres.test.ts",
    "packages/testkit/src/journeys.test.ts",
    "packages/testkit/src/authorization.test.ts",
    "packages/testkit/src/attachments.test.ts",
    "packages/testkit/src/group-creation.postgres.test.ts",
    "packages/testkit/src/account-profile.postgres.test.ts",
    "apps/api/src/bot-profile.postgres.test.ts",
    "apps/api/src/bot-creation.postgres.test.ts",
    "apps/api/src/router-computer-heartbeat.postgres.test.ts",
    "apps/api/src/router-gone-sandbox.postgres.test.ts",
    "packages/adapters/src/computer-idle.postgres.test.ts",
    "packages/adapters/src/scripted-file.postgres.test.ts",
    "apps/api/src/routine-runs.postgres.test.ts",
    "apps/api/src/routine-silence.postgres.test.ts",
    "apps/api/src/quota-wait.postgres.test.ts",
    "packages/testkit/src/thread-message-sequence.postgres.test.ts",
    "apps/api/src/artifacts.postgres.test.ts",
    "apps/api/src/board-app.postgres.test.ts",
    "apps/api/src/workbench.postgres.test.ts",
    "apps/api/src/health-app.postgres.test.ts",
    "apps/api/src/model-connections.postgres.test.ts",
    "apps/api/src/tenant-database-context.postgres.test.ts",
    "apps/api/src/model-bindings.postgres.test.ts",
    "apps/api/src/platform-model-app.postgres.test.ts",
    "apps/api/src/t3-model-context.postgres.test.ts",
    "apps/api/src/space-collaboration.postgres.test.ts",
    "packages/db/src/space-collaboration.postgres.test.ts",
    "packages/db/src/space-collaboration-migration.postgres.test.ts",
    "packages/db/src/member-team-computers-migration.postgres.test.ts",
    "packages/adapters/src/space-collaboration-adapters.postgres.test.ts",
    "apps/api/src/chatgpt-plan-finalization.postgres.test.ts",
    "apps/api/src/chatgpt-plan-registration.postgres.test.ts",
    "packages/adapters/src/chatgpt-plan-credential-lock.postgres.test.ts",
    "packages/db/src/readiness.postgres.test.ts",
    "packages/db/src/row-security.postgres.test.ts",
    "apps/api/src/row-security-policies.postgres.test.ts",
    "apps/api/src/control-plane-metadata.postgres.test.ts",
    serviceStartupSuite,
    databaseRestoreSuite,
    privatePagesMigrationSuite,
    privatePagesSuite,
    pageTransferSuite,
    pageShareSuite,
    pageDeletionSuite,
    "packages/db/src/scripted-state-failure.postgres.test.ts",
    "packages/db/src/model-connection-migration.postgres.test.ts",
    "packages/db/src/board.postgres.test.ts",
    "packages/db/src/bot-sections.postgres.test.ts",
    "packages/db/src/read-aloud.postgres.test.ts",
    "packages/db/src/model-defaults.postgres.test.ts",
    "packages/testkit/src/voice.test.ts",
    "packages/testkit/src/search.test.ts",
    "packages/testkit/src/executor-lifecycle.test.ts",
    "packages/testkit/src/connections.test.ts",
    "packages/adapters/src/native-connectors/config.postgres.test.ts",
    "packages/adapters/src/native-connectors/mixed-context.postgres.test.ts",
    "packages/adapters/src/native-connectors/oauth.postgres.test.ts",
    remainingLifecycleSuite,
    "packages/adapters/src/native-connectors/mcp.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/events.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/hooks.postgres.test.ts",
    "packages/adapters/src/native-connectors/collaboration-oauth.postgres.test.ts",
    "packages/adapters/src/native-connectors/google-watch-config.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/slack-hooks.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/batch2-events.postgres.test.ts",
    "packages/adapters/src/native-connectors/drive-picker.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/slack-lifecycle.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/gmail-push-service.postgres.test.ts",
    "packages/adapters/src/native-connectors/events/slack-delivery.postgres.test.ts",
    "packages/testkit/src/bot-secrets.test.ts",
    "packages/db/src/space-membership.postgres.test.ts",
    "packages/db/src/messaging.postgres.test.ts",
    "packages/db/src/billing.postgres.test.ts",
    "packages/db/src/billing-timezone.postgres.test.ts",
    "apps/api/src/billing.postgres.test.ts",
    "apps/api/src/billing-status-refresh.postgres.test.ts",
    "packages/memory/src/commit.postgres.test.ts",
    "packages/adapters/src/database-access.postgres.test.ts",
    "packages/adapters/src/wakeup.postgres.test.ts",
    "packages/adapters/src/run-wakeup.postgres.test.ts",
    "packages/adapters/src/routine-coalescing.postgres.test.ts",
    "packages/adapters/src/legacy-run-queue.postgres.test.ts",
    "packages/adapters/src/run-messages.postgres.test.ts",
    "packages/adapters/src/computer-execution-leases.postgres.test.ts",
    "packages/testkit/src/run-dispatch-runtime.postgres.test.ts",
    "packages/adapters/src/realtime.postgres.test.ts",
    "packages/adapters/src/job-reconciler.postgres.test.ts",
    "packages/adapters/src/messaging-recovery.postgres.test.ts",
    "packages/adapters/src/cloud-agent.postgres.test.ts",
    "packages/adapters/src/bot-secret-generation.postgres.test.ts",
    "packages/adapters/src/messaging-installations.postgres.test.ts",
    "apps/api/src/slack-workspace-messaging.postgres.test.ts",
    "packages/testkit/src/history-fresh-check.postgres.test.ts",
    "apps/api/src/model-oauth.postgres.test.ts",
    "apps/api/src/search.postgres.test.ts",
    "packages/adapters/src/work-pool.postgres.test.ts",
    "packages/adapters/src/work-pool-assignment-wakes.postgres.test.ts",
    "packages/adapters/src/holding-tools.postgres.test.ts",
    "packages/adapters/src/holding-reconciler.postgres.test.ts",
    "packages/adapters/src/t3-progress.postgres.test.ts",
    "packages/adapters/src/github-pr-autonomy.postgres.test.ts",
    "packages/adapters/src/bot-messages.postgres.test.ts",
    "packages/adapters/src/standing-precheck.postgres.test.ts",
  ];
  const selectedSuites = integration ? selectIntegrationSuites(suites, e2eSpec, shard) : [];
  const mode = integration ? "integration" : "e2e";
  const reportDir = path.resolve("test-report", mode);
  await mkdir(reportDir, { recursive: true });
  execSync("pnpm --filter @rakazo/db generate", { stdio: "inherit", env: process.env });
  const shutdown =
    e2e && !ci && process.env.E2E_POSTGRES !== "container" ? new AbortController() : undefined;
  const signal = shutdown?.signal;
  const interrupt = (exitCode: number) => {
    if (!shutdown || shutdown.signal.aborted) return;
    process.exitCode = exitCode;
    shutdown.abort(new Error("Browser E2E interrupted"));
  };
  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  if (shutdown) {
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
  }
  let database: Awaited<ReturnType<typeof startHarnessDatabase>> | undefined;
  let t3Attachments: Awaited<ReturnType<typeof startT3AttachmentFixture>> | undefined;
  try {
    database = await startHarnessDatabase(e2e, ci, process.env, signal);
    signal?.throwIfAborted();
    const { container, migrationUrl, runtimeUrl: databaseUrl } = database;
    const apiPort = Number(process.env.API_PORT ?? 3110);
    const webPort = Number(process.env.WEB_PORT ?? 5180);
    const webOrigin = `http://127.0.0.1:${webPort}`;

    process.env.DATABASE_URL = databaseUrl;
    process.env.DATABASE_MIGRATION_URL = migrationUrl;
    process.env.REALTIME_DATABASE_URL = databaseUrl;
    process.env.VERIFY_DATABASE = "1";
    process.env.WAKEUP_DRIVER = "memory";
    process.env.SANDBOX_PROVIDER = sandboxProvider;
    process.env.AGENT_RUNTIME = agentRuntime;
    // Playwright/E2E force the offline cloud-agent emulator; clear Cursor keys so cards never hit a live VM.
    process.env.CLOUD_AGENT_PROVIDER = "emulator";
    delete process.env.CURSOR_API_KEY;
    process.env.COMPOSIO_API_KEY = "";
    process.env.BETTER_AUTH_SECRET = "test-secret-test-secret-32chars!";
    process.env.ENCRYPTION_KEY = "test-encryption-key-test-encryption-key";
    process.env.SANDBOX_SUPERVISOR_TOKEN = "test-supervisor-token-test-32chars";
    process.env.SCREEN_PROXY_SECRET = "test-screen-proxy-secret-test-32chars";
    process.env.BETTER_AUTH_URL = webOrigin;
    process.env.WEB_ORIGIN = webOrigin;
    process.env.API_PORT = String(apiPort);
    process.env.API_URL = `http://127.0.0.1:${apiPort}`;
    process.env.API_PROXY_TARGET = `http://127.0.0.1:${apiPort}`;
    process.env.WEB_PORT = String(webPort);
    process.env.PLAYWRIGHT_BASE_URL = webOrigin;
    process.env.DATA_DIR = path.join(reportDir, "data");
    process.env.SIGNUPS_ENABLED = "true";
    process.env.SIGNUP_ALLOWLIST = "";
    process.env.CI = "1";

    if (container) {
      execSync(
        integration ? "pnpm --filter @rakazo/db exec prisma migrate deploy" : "pnpm db:migrate",
        {
          stdio: "inherit",
          env: process.env,
          cwd: integration ? path.resolve("packages/db") : undefined,
        },
      );
    } else {
      // Prisma prints the datasource address during migrations.
      await runProcess("pnpm", ["db:migrate"], process.env, { signal, quiet: true });
    }

    if (integration && container) {
      // Each app reconciles all durable work in its database, including intentionally
      // unfinished fixture runs. Clone the pristine migrated schema so one suite
      // cannot execute another suite's backlog or wait for it during shutdown.
      const template = container.getDatabase().replaceAll('"', '""');
      // PostgreSQL locks the template database during CREATE DATABASE ... TEMPLATE,
      // so serialize admin DDL while executing the isolated Vitest suites concurrently.
      let databaseQueue = Promise.resolve();
      const databaseCommand = (statement: string) => {
        const next = databaseQueue.then(async () => {
          const result = await container.exec([
            "psql",
            "-U",
            container.getUsername(),
            "-d",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            statement,
          ]);
          if (result.exitCode !== 0)
            throw new Error("Isolated integration database operation failed");
        });
        databaseQueue = next.catch(() => undefined);
        return next;
      };
      // Suites that snapshot and clean up cluster-wide pg_roles must not overlap
      // with peer suites creating or dropping database-scoped coginebot_app_* roles.
      const clusterExclusiveSuites = new Set([
        "packages/adapters/src/database-access.postgres.test.ts",
      ]);
      const indexedSuites = selectedSuites.map((suite, index) => ({ suite, index }));
      const concurrentSuites = indexedSuites.filter(
        ({ suite }) => !clusterExclusiveSuites.has(suite),
      );
      const exclusiveSuites = indexedSuites.filter(({ suite }) =>
        clusterExclusiveSuites.has(suite),
      );
      const concurrency = parseIntegrationConcurrency(
        process.env.INTEGRATION_CONCURRENCY,
        concurrentSuites.length,
      );
      const runSuite = async (
        { suite, index }: { suite: string; index: number },
        buffered: boolean,
      ) => {
        const database = `integration_${index}`;
        const suiteDataDir = path.join(reportDir, "data", database);
        await mkdir(suiteDataDir, { recursive: true });
        const suiteUrl = new URL(databaseUrl);
        suiteUrl.pathname = `/${database}`;
        const peerDatabase = `${database}_transfer_peer`;
        const peerUrl = new URL(databaseUrl);
        peerUrl.pathname = `/${peerDatabase}`;
        const dualDeployment = suite === "apps/api/src/deployment-transfer.postgres.test.ts";
        const completeRowPolicies =
          suite === "apps/api/src/row-security-policies.postgres.test.ts" ||
          suite === "apps/api/src/control-plane-metadata.postgres.test.ts" ||
          suite === databaseRestoreSuite ||
          suite === privatePagesMigrationSuite ||
          suite === privatePagesSuite ||
          suite === pageTransferSuite ||
          suite === pageShareSuite ||
          suite === pageDeletionSuite ||
          suite === serviceStartupSuite ||
          suite === "apps/api/src/health-app.postgres.test.ts";
        let createdDatabase = false;
        let createdPeer = false;
        let suiteFailed = false;
        try {
          await databaseCommand(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
          createdDatabase = true;
          if (dualDeployment) {
            await databaseCommand(`CREATE DATABASE "${peerDatabase}" TEMPLATE "${template}"`);
            createdPeer = true;
          }
          await runProcess(
            "pnpm",
            ["exec", "vitest", "run", suite, ...(e2eGrep ? ["--testNamePattern", e2eGrep] : [])],
            {
              ...process.env,
              DATA_DIR: suiteDataDir,
              DATABASE_URL: suiteUrl.toString(),
              DATABASE_MIGRATION_URL: suiteUrl.toString(),
              REALTIME_DATABASE_URL: suiteUrl.toString(),
              VERIFY_ISOLATED_DATABASE: database,
              VERIFY_POSTGRES_CONTAINER_ID: suite === databaseRestoreSuite ? container.getId() : "",
              DEPLOYMENT_TRANSFER_PEER_DATABASE_URL: dualDeployment ? peerUrl.toString() : "",
              VERIFY_NATIVE_REMAINING_LIFECYCLE:
                suite === remainingLifecycleSuite ? "harness_isolated" : "",
              VERIFY_NATIVE_REMAINING_LIFECYCLE_DATABASE:
                suite === remainingLifecycleSuite ? database : "",
              VERIFY_ROW_SECURITY_POLICIES: completeRowPolicies ? "harness_isolated" : "",
              VERIFY_ROW_SECURITY_POLICIES_DATABASE: completeRowPolicies ? database : "",
              OPENROUTER_API_KEY: "",
              MODEL_API_KEY: "",
            },
            { buffered },
          );
        } catch (error) {
          suiteFailed = true;
          throw error;
        } finally {
          const drop = async (name: string) => {
            try {
              await databaseCommand(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
            } catch (cleanupError) {
              if (!suiteFailed) throw cleanupError;
              console.error(cleanupError);
            }
          };
          if (createdPeer) await drop(peerDatabase);
          if (createdDatabase) await drop(database);
        }
      };
      await runWithConcurrency(concurrentSuites, concurrency, (entry) =>
        runSuite(entry, concurrency > 1),
      );
      for (const entry of exclusiveSuites) {
        await runSuite(entry, false);
      }
      await writeSummary(reportDir, {
        ok: true,
        mode,
        sandbox: process.env.SANDBOX_PROVIDER,
        runtime: process.env.AGENT_RUNTIME,
      });
      return;
    }

    const { applyRowSecurityPolicies, drainUnscopedDatabaseAccess, runAsSystem } = await import(
      "@rakazo/db"
    );
    const rowSecurity = await applyRowSecurityPolicies(migrationUrl, databaseUrl);
    signal?.throwIfAborted();
    const [
      { ComposioEmulator, EmailEmulator, PipedreamConnector, ThirdPartyConnectorEmulator },
      { createApp },
    ] = await Promise.all([import("@rakazo/adapters"), import("../../../../apps/api/src/app.ts")]);
    const { serve } = await import("@hono/node-server");
    const thirdParties = new ThirdPartyConnectorEmulator();
    const pipedream = new PipedreamConnector(
      {
        clientId: "fake-client-id",
        clientSecret: "fake-client-secret",
        projectId: "fake-project-id",
        environment: "development",
        identitySecret: process.env.ENCRYPTION_KEY,
      },
      { fetch: thirdParties.fetch, resolveHostname: thirdParties.resolveHostname },
    );
    const email = new EmailEmulator();
    const scriptedFixture =
      sandboxProvider === "fake" && agentRuntime === "scripted"
        ? (await import("../run-status-fixture.js")).runStatusFixture()
        : undefined;
    if (
      scriptedFixture &&
      (!e2eSpec || new RegExp(e2eSpec).test(path.resolve("apps/web/e2e/t3-session.spec.ts")))
    ) {
      t3Attachments = await startT3AttachmentFixture();
      process.env.T3_EVENTS_ORIGIN = t3Attachments.origin;
      process.env.T3_EVENTS_TOKEN_FILE = t3Attachments.tokenFile;
    }
    const t3Fixture = t3SessionFixture(t3Attachments?.origin);
    const handles = await createApp({
      ...scriptedFixture,
      mcpAllowPrivateEndpoint: true,
      localT3Probe: async () => true,
      databaseUrl,
      prisma: undefined,
      pageSharingEnabled: true,
      composio: new ComposioEmulator(),
      pipedream,
      email,
      remoteConnectors: {
        fetch: async (input, init) => t3Fixture(input, init) ?? thirdParties.fetch(input, init),
        resolveHostname: thirdParties.resolveHostname,
      },
      integrationsCatalogUrl: "https://catalog.example.test/",
    });
    let activeRequests = 0;
    const requestWaiters = new Set<() => void>();
    const server = serve({
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/__e2e/emails") {
          return Response.json(email.sent, { headers: { "cache-control": "no-store" } });
        }
        activeRequests += 1;
        try {
          return await handles.app.fetch(request);
        } finally {
          activeRequests -= 1;
          if (activeRequests === 0) {
            for (const resolve of requestWaiters) resolve();
            requestWaiters.clear();
          }
        }
      },
      port: apiPort,
      hostname: "127.0.0.1",
    });
    let failed = false;
    let cleanupFailure: AggregateError | undefined;
    try {
      signal?.throwIfAborted();
      await waitForHealth(`http://127.0.0.1:${apiPort}/health`, 15_000);
      try {
        const args = [
          "test",
          ...(e2eSpec ? [e2eSpec] : []),
          ...(e2eGrep ? ["--grep", e2eGrep] : []),
          ...(shard ? [`--shard=${shard.current}/${shard.total}`] : []),
        ];
        const playwrightEnv = {
          ...process.env,
          CI: "1",
          // Browser fixtures seed and inspect rows as the owner; the API keeps its runtime pool.
          DATABASE_URL: migrationUrl,
          VERIFY_ISOLATED_DATABASE: database.name,
          // Pin English so e2e selectors match source messages regardless of runner locale.
          VITE_DEFAULT_UI_LOCALE: "en",
          E2E_T3_ATTACHMENT_ORIGIN: t3Attachments?.origin,
        };
        if (container) {
          await runProcess(
            "pnpm",
            ["--filter", "@rakazo/web", "exec", "playwright", ...args],
            playwrightEnv,
            { signal },
          );
        } else {
          // Wait for Playwright itself to tear down its server before dropping the database.
          const cwd = path.resolve("apps/web");
          const cli = createRequire(path.join(cwd, "package.json")).resolve("@playwright/test/cli");
          await runProcess(process.execPath, [cli, ...args], playwrightEnv, { cwd, signal });
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        const failedRuns = await runAsSystem("inspect failed end-to-end test runs", () =>
          handles.prisma.run.findMany({
            where: { status: "failed" },
            select: { id: true, error: true },
          }),
        );
        if (failedRuns.length) console.error("Failed agent runs:", failedRuns);
        throw error;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      const computers = await managedComputers(handles, runAsSystem).catch((error) => {
        cleanupErrors.push(error);
        return [];
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (activeRequests > 0) {
        await new Promise<void>((resolve) => requestWaiters.add(resolve));
      }
      await handles.stop().catch((error) => cleanupErrors.push(error));
      for (let index = 0; index < computers.length; index += 4) {
        const results = await Promise.allSettled(
          computers.slice(index, index + 4).map((computer) =>
            handles.sandbox.destroy(
              {
                id: computer.providerRef!,
                botId: computer.homeKey,
                kind: computer.kind as "e2b" | "daytona" | "box",
                providerRef: computer.providerRef!,
              },
              {
                operationId: "e2e-cleanup",
                traceId: "e2e-cleanup",
                spaceId: computer.spaceId,
                userId: computer.userId,
                signal: new AbortController().signal,
              },
            ),
          ),
        );
        for (const result of results) {
          if (result.status === "rejected") cleanupErrors.push(result.reason);
        }
      }
      const unscoped = drainUnscopedDatabaseAccess();
      if (unscoped.length) {
        cleanupErrors.push(
          new Error(
            `Database access without a tenant or system context:\n\n${unscoped.join("\n\n")}`,
          ),
        );
      }
      if (cleanupErrors.length) {
        cleanupFailure = new AggregateError(
          cleanupErrors,
          "End-to-end test cleanup or database context failed",
        );
        if (failed) console.error(cleanupFailure);
      }
    }
    if (cleanupFailure) throw cleanupFailure;
    signal?.throwIfAborted();
    await writeSummary(reportDir, {
      ok: true,
      mode,
      sandbox: process.env.SANDBOX_PROVIDER,
      runtime: process.env.AGENT_RUNTIME,
      databaseSource: container ? "container" : "local",
      databaseRole: "runtime",
      connectionEnforced: rowSecurity.connectionEnforced,
      apiPort,
      webPort,
    });
  } finally {
    try {
      await t3Attachments?.stop();
    } finally {
      try {
        await database?.stop();
      } finally {
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onTerminate);
      }
    }
  }
}

type AppHandles = Awaited<ReturnType<typeof createApp>>;

async function managedComputers(handles: AppHandles, runAsSystem: typeof RunAsSystem) {
  if (!["e2b", "daytona", "box"].includes(sandboxProvider)) return [];
  return runAsSystem("clean up managed end-to-end test sandboxes", () =>
    handles.prisma.computer.findMany({
      where: { providerRef: { not: null } },
      select: { homeKey: true, kind: true, providerRef: true, userId: true, spaceId: true },
    }),
  );
}

async function writeSummary(reportDir: string, summary: Record<string, unknown>) {
  await writeFile(
    path.join(reportDir, "summary.json"),
    JSON.stringify({ ...summary, at: new Date().toISOString() }, null, 2),
  );
}

async function waitForHealth(url: string, ms: number) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < ms) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `${res.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`API health check failed for ${url}: ${last}`);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(error);
    process.exit(process.exitCode ?? 1);
  },
);
