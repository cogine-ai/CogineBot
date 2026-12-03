/**
 * Replays Bot decisions at single recorded moments with the product's own prompt assembly and a
 * real model call. The recorded run's earlier model turns are fed back from the recording; the
 * first unrecorded model request goes to the real provider; whatever it asks for is captured and
 * never executed.
 *
 *   pnpm test:bot-replay --case D --runs 3
 *   pnpm test:bot-replay --checkout ../other-checkout --label pruned --case A,B,C,D
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  buildPrefix,
  CASES,
  type CaseSpec,
  type CheckoutModules,
  type Recordings,
} from "../replay/cases.js";
import {
  connectReadOnly,
  connectWritable,
  databaseName,
  type PgClient,
  readEnvFile,
} from "../replay/db.js";
import { startFakeMcpServer } from "../replay/fake-mcp.js";
import {
  createReplayFetch,
  createReplayRuntime,
  type RealCall,
  type ReplayCapture,
} from "../replay/replay-runtime.js";
import {
  exportMoment,
  groupIntoTurns,
  loadRecordedCalls,
  loadRun,
  type MomentRun,
  purgeMoment,
  type RecordedCall,
  restoreMoment,
  rewindMoment,
  type TableRows,
} from "../replay/snapshot.js";
import { decisionFrom, type Verdict } from "../replay/verdicts.js";

const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
/** Margin before an OAuth access token expires; below it the run is refused instead of refreshing. */
const OAUTH_MIN_REMAINING_MS = 3 * 60_000;

export interface RunResult {
  case: CaseSpec["id"];
  label: string;
  run: number;
  verdict: Verdict["kind"] | "ERROR";
  did: string;
  reason: string;
  /** Case-specific detail, for D the launch arguments and their check. */
  extra?: unknown;
  model: string | null;
  modelRequests: number;
  /** Requests that reached the provider, failed attempts included. */
  providerCalls: number;
  decisionCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  modelWallMs: number;
  totalWallMs: number;
  text: string;
  toolCalls: Array<{ name: string; arguments: string }>;
  notes: string[];
  error?: string;
}

function usage(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      checkout: { type: "string" },
      label: { type: "string" },
      case: { type: "string", default: "A,B,C,D" },
      runs: { type: "string", default: "3" },
      dry: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      out: { type: "string" },
      dump: { type: "string" },
      "source-env": { type: "string" },
      recordings: { type: "string" },
      "test-database-url": { type: "string" },
      "data-dir": { type: "string" },
    },
  });
  return values;
}

function loadToolCatalog(file: string): unknown[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(
      `The recorded T3 tool list is missing at ${file}. Put the MCP tools/list result of a T3 server there (REPLAY_DATA_DIR/t3-tools.json).`,
    );
  }
  const holder = raw as { result?: { tools?: unknown[] }; tools?: unknown[] };
  const tools = Array.isArray(raw) ? raw : (holder.result?.tools ?? holder.tools);
  if (!Array.isArray(tools) || tools.length === 0) throw new Error(`No tools in ${file}`);
  return tools;
}

function assertSafeTestDatabase(url: string): void {
  const parsed = new URL(url);
  const local = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  if (!local || (parsed.port || "5432") !== "5432")
    throw new Error("The replay writes only to the local PostgreSQL on port 5432");
  if (databaseName(url) !== "coginebot_multibot_test")
    throw new Error("The replay writes only to the coginebot_multibot_test database");
}

/** Make a copy that nothing in it can start work on its own, keeping what the Bot reads. */
function quiesce(
  tables: TableRows,
  run: MomentRun,
  mcpUrl: string,
): { routineDue: Map<string, unknown> } {
  for (const row of tables.runs ?? []) {
    if (row.id !== run.id && !TERMINAL_RUN_STATUSES.has(String(row.status)))
      row.status = "completed";
  }
  // The target run is queued only after the app has started and its job queue is closed to work.
  for (const row of tables.runs ?? []) if (row.id === run.id) row.status = "completed";
  const routineDue = new Map<string, unknown>();
  for (const routine of tables.routines ?? []) {
    routineDue.set(String(routine.id), routine.nextRunAt);
    routine.nextRunAt = null;
  }
  tables.cloud_agents = [];
  for (const server of tables.mcp_servers ?? []) {
    if (server.slug === "t3" || String(server.name).toLowerCase() === "t3") {
      server.transport = "streamable_http";
      server.endpoint = mcpUrl;
      server.secretId = null;
      server.headers = {};
    }
  }
  return { routineDue };
}

function summariseCalls(capture: ReplayCapture) {
  const real = capture.realCalls;
  const sum = (pick: (call: RealCall) => number | null) =>
    real.some((call) => pick(call) !== null)
      ? real.reduce((total, call) => total + (pick(call) ?? 0), 0)
      : null;
  return {
    inputTokens: sum((call) => call.response.inputTokens),
    outputTokens: sum((call) => call.response.outputTokens),
    cachedInputTokens: sum((call) => call.response.cachedInputTokens),
    modelWallMs: Math.round(real.reduce((total, call) => total + call.wallMs, 0)),
  };
}

async function main() {
  process.env.TZ = "UTC";
  const values = usage(process.argv.slice(2));
  const checkout = path.resolve(values.checkout ?? harnessRoot);
  const label = values.label ?? path.basename(checkout);
  const wanted = (values.case ?? "A,B,C,D").split(",").map((id) => id.trim().toUpperCase());
  for (const id of wanted) if (!(id in CASES)) throw new Error(`Unknown case ${id}`);
  const cases = wanted.map((id) => CASES[id as CaseSpec["id"]]);
  if (values.list) {
    for (const spec of cases) console.log(`${spec.id}  ${spec.title}`);
    return;
  }
  const runs = Math.max(1, Number.parseInt(values.runs ?? "3", 10));
  const dataDir =
    values["data-dir"] ??
    process.env.REPLAY_DATA_DIR ??
    path.join(homedir(), ".cache", "coginebot-replay");
  mkdirSync(path.join(dataDir, "results"), { recursive: true });
  const sourceEnvFile = values["source-env"] ?? process.env.REPLAY_SOURCE_ENV;
  if (!sourceEnvFile)
    throw new Error(
      "Set REPLAY_SOURCE_ENV (or --source-env) to the env file of the instance whose recorded runs are replayed",
    );
  const source = readEnvFile(sourceEnvFile);
  for (const key of ["DATABASE_URL", "ENCRYPTION_KEY"])
    if (!source[key]) throw new Error(`${key} is missing in ${sourceEnvFile}`);
  const testUrl = values["test-database-url"] ?? process.env.REPLAY_TEST_DATABASE_URL;
  if (!testUrl)
    throw new Error(
      "Set REPLAY_TEST_DATABASE_URL (or --test-database-url) to the local coginebot_multibot_test database",
    );
  assertSafeTestDatabase(testUrl);
  const tools = loadToolCatalog(process.env.REPLAY_T3_TOOLS ?? path.join(dataDir, "t3-tools.json"));

  const recordingsFile =
    values.recordings ?? process.env.REPLAY_RECORDINGS ?? path.join(dataDir, "recordings.json");
  let recordings: Recordings;
  try {
    recordings = JSON.parse(readFileSync(recordingsFile, "utf8")) as Recordings;
  } catch {
    throw new Error(
      `No recordings file at ${recordingsFile}; it maps each case to the recorded run id and names the testing teammate`,
    );
  }
  const src = await connectReadOnly(checkout, source.DATABASE_URL!);
  const target = await connectWritable(checkout, testUrl);
  const modulesAdapters = (await import(
    pathToFileURL(path.join(checkout, "packages/adapters/src/index.ts")).href
  )) as typeof import("@rakazo/adapters");
  const { createApp } = (await import(
    pathToFileURL(path.join(checkout, "apps/api/src/app.ts")).href
  )) as typeof import("../../../../apps/api/src/app.js");
  const { runAsSystem } = (await import(
    pathToFileURL(path.join(checkout, "packages/db/src/index.ts")).href
  )) as typeof import("@rakazo/db");
  const checkoutModules = modulesAdapters as unknown as CheckoutModules;

  // One live-model catalog for every app the replay boots, so the account's model list is read once.
  // A failed listing is not remembered and the first read may wait for it: a cold start reads the
  // list over the network, and the replay must not take that for a model the sign-in lacks.
  const codexCatalog = new modulesAdapters.CodexCatalogCache({ failureTtlMs: 0, waitMs: 20_000 });
  const results: RunResult[] = [];
  const fake = await startFakeMcpServer(tools);
  process.env.MCP_ALLOW_PRIVATE_ENDPOINT = "true";
  // The product reads its secrets from the environment before it applies overrides. They stay in
  // this process: the replay only needs to decrypt what the instance stored.
  process.env.ENCRYPTION_KEY = source.ENCRYPTION_KEY;
  process.env.BETTER_AUTH_SECRET = source.BETTER_AUTH_SECRET ?? source.ENCRYPTION_KEY;
  // The only database the app under test sees is the replay database.
  process.env.DATABASE_URL = testUrl;
  process.env.REALTIME_DATABASE_URL = testUrl;
  // Credentials of services the replay never starts; random, local to this process.
  process.env.SANDBOX_SUPERVISOR_TOKEN = `${randomUUID()}${randomUUID()}`;
  process.env.SCREEN_PROXY_SECRET = `${randomUUID()}${randomUUID()}`;
  try {
    for (const spec of cases) {
      const runId = recordings.runs[spec.id];
      if (!runId) throw new Error(`recordings.json has no run for case ${spec.id}`);
      const run = await loadRun(src, runId);
      const until = new Date((run.startedAt ?? run.createdAt).getTime() + 1000);
      const calls = await loadRecordedCalls(src, runId);
      const snapshot = await exportMoment(src, run, until);
      const exported = JSON.stringify(snapshot);
      const prefix = buildPrefix(spec, calls, (list) => groupIntoTurns(list));
      console.log(`\n== Case ${spec.id}: ${spec.title}`);
      console.log(`   moment: run ${runId}, replayed turns: ${prefix.listing.join(" | ")}`);
      for (let n = 1; n <= runs; n += 1) {
        results.push(
          await replayOnce({
            spec,
            run,
            until,
            calls,
            exported,
            prefix,
            n,
            label,
            dry: values.dry ?? false,
            dump: values.dump,
            checkout,
            testUrl,
            source,
            target,
            fakeUrl: fake.url,
            checkoutModules,
            recordings,
            createApp,
            adapters: modulesAdapters,
            runAsSystem,
            codexCatalog,
          }),
        );
        const last = results.at(-1)!;
        console.log(
          `   run ${n}: ${last.verdict}  ${last.did}\n      ${last.reason}\n      tokens in/out ${last.inputTokens ?? "?"}/${last.outputTokens ?? "?"}, model ${last.modelWallMs} ms, calls ${last.providerCalls}${last.error ? `\n      error: ${last.error}` : ""}`,
        );
      }
      // The copied rows carry the live instance's ids; none stay behind in the shared test database.
      await purgeMoment(target, run, snapshot);
    }
  } finally {
    await fake.close();
    await src.end();
    await target.end();
  }
  const outFile =
    values.out ??
    path.join(
      dataDir,
      "results",
      `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    );
  writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nResults written to ${outFile}`);
  if (fake.calls.length > 0)
    console.log(`WARNING: ${fake.calls.length} tool calls reached the stand-in MCP server`);
}

interface ReplayOnceInput {
  spec: CaseSpec;
  run: MomentRun;
  until: Date;
  calls: RecordedCall[];
  exported: string;
  prefix: ReturnType<typeof buildPrefix>;
  n: number;
  label: string;
  dry: boolean;
  dump: string | undefined;
  checkout: string;
  testUrl: string;
  source: Record<string, string>;
  target: PgClient;
  fakeUrl: string;
  checkoutModules: CheckoutModules;
  recordings: Recordings;
  createApp: typeof import("../../../../apps/api/src/app.js")["createApp"];
  adapters: typeof import("@rakazo/adapters");
  runAsSystem: typeof import("@rakazo/db")["runAsSystem"];
  codexCatalog: InstanceType<typeof import("@rakazo/adapters")["CodexCatalogCache"]>;
}

async function replayAttempt(input: ReplayOnceInput): Promise<RunResult> {
  const { spec, run, n, label } = input;
  const started = performance.now();
  const base: RunResult = {
    case: spec.id,
    label,
    run: n,
    verdict: "ERROR",
    did: "",
    reason: "",
    model: null,
    modelRequests: 0,
    providerCalls: 0,
    decisionCalls: 0,
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    modelWallMs: 0,
    totalWallMs: 0,
    text: "",
    toolCalls: [],
    notes: [],
  };
  const dataDir = mkdtempSync(path.join(tmpdir(), "bot-replay-"));
  let stop: (() => Promise<void>) | undefined;
  try {
    const tables = JSON.parse(input.exported) as TableRows;
    const roleOverrides: Record<string, string> = {};
    for (const bot of tables.bots ?? []) {
      const role =
        spec.roleOverrides?.[String(bot.name)] ??
        (bot.id === input.recordings.testingBot.id
          ? spec.roleOverrides?.["@testingBot"]
          : undefined);
      if (role) roleOverrides[String(bot.id)] = role;
    }
    rewindMoment(tables, run, input.until, roleOverrides);
    spec.prepare?.({
      runId: run.id,
      tables,
      calls: input.calls,
      modules: input.checkoutModules,
      notes: base.notes,
    });
    const { routineDue } = quiesce(tables, run, input.fakeUrl);
    await restoreMoment(input.target, run, tables);

    const replayFetch = createReplayFetch({
      upstream: input.adapters.dispatcherFetch,
      turns: input.prefix.turns,
      dry: input.dry,
      onRequest: (body, index) => {
        if (input.dump && body) {
          mkdirSync(input.dump, { recursive: true });
          writeFileSync(
            path.join(input.dump, `${label}-${spec.id}-${n}-request-${index + 1}.json`),
            JSON.stringify(body, null, 2),
          );
        }
      },
    });
    const inner = new input.adapters.PiAgentRuntime({ modelFetch: replayFetch.fetch });
    const runtime = createReplayRuntime({
      inner,
      replayFetch,
      turns: input.prefix.turns,
      guard: (request) => {
        base.model = `${request.model.provider}/${request.model.id}`;
        const sign = request.model.oauth?.credential as { expires?: number } | undefined;
        base.notes.push(
          `model sign-in: ${request.model.oauth ? "ChatGPT sign-in" : request.model.apiKey ? "API key" : "none"}${typeof sign?.expires === "number" ? `, expires in ${Math.round((sign.expires - Date.now()) / 60000)} min` : ""}`,
        );
        const expires = (request.model.oauth?.credential as { expires?: number } | undefined)
          ?.expires;
        if (
          request.model.oauth &&
          (typeof expires !== "number" || expires - Date.now() < OAUTH_MIN_REMAINING_MS)
        )
          throw new Error(
            "The stored model sign-in is expired or about to expire; refusing to refresh it from a replay copy",
          );
      },
    });
    const clockBase = (run.startedAt ?? run.createdAt).getTime();
    const clockStart = Date.now();
    const origin = input.source.WEB_ORIGIN ?? "http://127.0.0.1:5173";
    const handles = await input.createApp({
      databaseUrl: input.testUrl,
      realtimeDatabaseUrl: input.testUrl,
      dataDir,
      authUrl: input.source.BETTER_AUTH_URL ?? origin,
      webOrigin: origin,
      ...(input.source.API_URL ? { apiUrl: input.source.API_URL } : {}),
      sandboxProvider: "fake",
      agentRuntime: "pi",
      runtime,
      wakeupDriver: "memory",
      signupsEnabled: "false",
      encryptionKey: input.source.ENCRYPTION_KEY!,
      authSecret: input.source.BETTER_AUTH_SECRET ?? input.source.ENCRYPTION_KEY!,
      routineClock: () => new Date(clockBase + (Date.now() - clockStart)),
      codexCatalog: input.codexCatalog,
    });
    stop = handles.stop;
    // The replay drives the one run itself; nothing else may be started from here on.
    (handles.jobs as { enqueue: unknown }).enqueue = async () => undefined;
    for (const [id, nextRunAt] of routineDue)
      await input.target.query(`update routines set "nextRunAt" = $2 where id = $1`, [
        id,
        nextRunAt,
      ]);
    await input.target.query(
      `update runs set status = 'queued', "startedAt" = null, "completedAt" = null where id = $1`,
      [run.id],
    );
    await input.runAsSystem("bot replay", () =>
      handles.executor.continueRun(run.id, `bot-replay-${randomUUID().slice(0, 8)}`),
    );
    await replayFetch.settled();

    const capture = replayFetch.capture;
    Object.assign(base, summariseCalls(capture), {
      modelRequests: capture.modelRequests,
      providerCalls: capture.realCalls.length,
    });
    if (capture.sideRequests.length > 0)
      base.notes.push(
        `Refused ${capture.sideRequests.length} request(s) that were not agent turns.`,
      );
    const decision = capture.decision;
    if (!decision) {
      const row = (
        await input.target.query(`select status, error from runs where id = $1`, [run.id])
      ).rows[0];
      if (row)
        base.notes.push(
          `run row after the replay: ${row.status}${row.error ? `, ${row.error}` : ""}`,
        );
      const failed = capture.realCalls.at(-1)?.response.failure;
      base.error = failed
        ? `no decision: ${failed}`
        : capture.realCalls.length === 0
          ? "the run ended before a model request reached the provider"
          : "the model response was incomplete";
      base.reason = base.error;
    } else {
      base.decisionCalls = decision.calls.length;
      base.text = decision.text;
      base.toolCalls = decision.calls.map((call) => ({
        name: call.name,
        arguments: call.arguments,
      }));
      const judged = spec.judge(decisionFrom(decision.text, decision.calls), {
        calls: input.calls,
        tables,
        testingBot: input.recordings.testingBot,
      });
      base.verdict = input.dry ? "ERROR" : judged.verdict.kind;
      base.did = judged.verdict.did;
      base.reason = input.dry ? "dry run: the provider was not called" : judged.verdict.reason;
      base.extra = judged.extra;
    }
    const executed = capture.prefixExecuted.length;
    const planned = input.prefix.turns
      .flat()
      .filter((call) => call.toolName !== "find_tool").length;
    if (executed !== planned)
      base.notes.push(
        `Only ${executed} of ${planned} recorded calls were replayed before the decision.`,
      );
  } catch (error) {
    base.error = error instanceof Error ? error.message : String(error);
    base.reason = base.error;
  } finally {
    try {
      await stop?.();
    } catch {
      // The app is discarded either way.
    }
    rmSync(dataDir, { recursive: true, force: true });
    base.totalWallMs = Math.round(performance.now() - started);
  }
  return base;
}

/** The product checks the sign-in's live model list before the first request; a cold list can time out. */
const SETUP_RETRY = /not available with your current sign-in/;

async function replayOnce(input: ReplayOnceInput): Promise<RunResult> {
  let result = await replayAttempt(input);
  for (let retry = 1; retry <= 4; retry += 1) {
    const setupFailure = result.modelRequests === 0 && SETUP_RETRY.test(result.notes.join(" "));
    if (!setupFailure) break;
    // Nothing reached the model, so a second attempt spends nothing and changes nothing.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    result = await replayAttempt(input);
    result.notes.push(`setup retried ${retry} time(s) before the first model request`);
  }
  return result;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
