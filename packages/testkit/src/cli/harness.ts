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
import { integrationSuites } from "./integration-suites.js";
import { runProcess } from "./process.js";
import { parseIntegrationConcurrency, parseShard, selectIntegrationSuites } from "./shard.js";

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
  const selectedSuites = integration
    ? selectIntegrationSuites(integrationSuites(), e2eSpec, shard)
    : [];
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

    if (integration) {
      execSync("pnpm --filter @rakazo/db exec prisma migrate deploy", {
        stdio: "inherit",
        env: process.env,
        cwd: path.resolve("packages/db"),
      });
    } else {
      // The client was generated before opening the database. Run just the API migration
      // and keep local datasource addresses out of the output.
      await runProcess("pnpm", ["--filter", "@rakazo/api", "db:migrate"], process.env, {
        signal,
        quiet: !container,
      });
    }

    if (integration && container) {
      // Pre-clone one template database per Vitest worker over direct TCP so
      // workers clone isolated databases in parallel with zero template lock contention.
      const template = container.getDatabase().replaceAll('"', '""');
      const adminUrl = new URL(databaseUrl);
      adminUrl.pathname = "/postgres";
      const { createPool } = await import("@rakazo/db");
      const adminPool = createPool(adminUrl.toString(), { poolMax: 1 });
      const clusterExclusiveSuites = new Set([
        "packages/adapters/src/database-access.postgres.test.ts",
      ]);
      const concurrentSuites = selectedSuites.filter((suite) => !clusterExclusiveSuites.has(suite));
      const exclusiveSuites = selectedSuites.filter((suite) => clusterExclusiveSuites.has(suite));
      const concurrency = parseIntegrationConcurrency(
        process.env.INTEGRATION_CONCURRENCY,
        Math.max(1, concurrentSuites.length),
      );
      const templateCount = Math.max(1, concurrency);
      try {
        for (let slot = 1; slot <= templateCount; slot += 1) {
          await adminPool.query(`CREATE DATABASE "template_w${slot}" TEMPLATE "${template}"`);
        }
      } finally {
        await adminPool.end();
      }
      const vitest = path.resolve("node_modules/vitest/vitest.mjs");
      const runBatch = async (suites: readonly string[], maxWorkers: number) => {
        if (suites.length === 0) return;
        await runProcess(
          process.execPath,
          [
            vitest,
            "run",
            "--maxWorkers",
            String(maxWorkers),
            ...(e2eGrep ? ["--testNamePattern", e2eGrep] : []),
            ...suites,
          ],
          {
            ...process.env,
            HARNESS_PG_ADMIN_URL: adminUrl.toString(),
            HARNESS_PG_BASE_URL: databaseUrl,
            HARNESS_PG_TEMPLATE_COUNT: String(templateCount),
            HARNESS_REPORT_DATA_DIR: path.join(reportDir, "data"),
            HARNESS_POSTGRES_CONTAINER_ID: container.getId(),
            OPENROUTER_API_KEY: "",
            MODEL_API_KEY: "",
          },
        );
      };
      await runBatch(concurrentSuites, concurrency);
      await runBatch(exclusiveSuites, 1);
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
