import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AgentHomeStore,
  AgentRunRequest,
  AgentRuntime,
  CommandRequest,
  ComputerRef,
  ConnectorProvider,
  JobPublisher,
  MemoryStore,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { messageBot } from "./bot-messages.js";
import { cloudIdentity, ensureCloudServer } from "./cloud-t3-mcp.js";
import { createRunExecutor } from "./executor.js";
import { FakeBrowserProvider } from "./fake-browser.js";
import {
  createHoldingPullRequestSignalReconciler,
  holdingPullRequestSignalDedupeKey,
} from "./holding-pull-requests.js";
import { addHoldingFromTool } from "./holding-tools.js";
import { KeylessHttpWebProvider } from "./keyless-http-web.js";
import { McpConnector } from "./mcp-connector.js";
import { processSignalPoolDrain } from "./signal-pool.js";
import { t3ProgressDedupeKey } from "./t3-progress.js";
import { recordT3ThreadBinding } from "./t3-thread-binding.js";
import { pollT3Thread } from "./t3-thread-poll.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres("GitHub PR autonomy end-to-end journeys (PostgreSQL + local HTTP)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const cleanupUsers: string[] = [];
  const cleanupOrgs: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });

  afterAll(async () => {
    if (!db) return;
    await prisma.botSignal.deleteMany({ where: { userId: { in: cleanupUsers } } });
    await prisma.t3ThreadBinding.deleteMany({ where: { userId: { in: cleanupUsers } } });
    await prisma.mcpServer.deleteMany({ where: { userId: { in: cleanupUsers } } });
    await prisma.organization.deleteMany({ where: { id: { in: cleanupOrgs } } });
    await prisma.user.deleteMany({ where: { id: { in: cleanupUsers } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const noopMemory = {
    describe: () => ({
      id: "noop-memory",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {},
    }),
    read: async () => ({ documents: [] }),
    commit: async () => 1,
    commitWithOutcome: async () => ({ revision: 1, written: false }),
    readCommitReceipt: async () => undefined,
  } as unknown as MemoryStore;

  const noopHome = {
    describe: () => ({
      id: "noop-home",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { revisions: false },
    }),
    checkout: async () => "rev-0",
    commit: async () => "rev-1",
    restore: async () => undefined,
    exportHome: async () => [],
  } as unknown as AgentHomeStore;

  const noopSecrets = {
    describe: () => ({
      id: "noop",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { rotate: false },
    }),
    put: async () => "ref",
    get: async () => "",
    load: async (value: string) => value,
    delete: async () => undefined,
  } as unknown as SecretStore;

  const noopSandbox = {
    describe: () => ({
      id: "docker",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: false,
        pty: false,
        snapshots: false,
        takeover: false,
        persistentHome: false,
      },
    }),
    provisionKind: async () => "docker",
    supportsCloudT3: async () => false,
    async *execute() {
      yield { type: "exit" as const, code: 0 };
    },
    destroy: async () => undefined,
    readFile: async () => new Uint8Array(),
    writeFile: async () => undefined,
    listFiles: async () => [],
  } as unknown as SandboxProvider;

  async function attachRunningComputer(spaceId: string, userId: string, botId: string) {
    const computer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scope: "dedicated",
        scopeKey: botId,
        homeKey: botId,
        kind: "docker",
        state: "running",
        providerRef: `container-${botId}`,
        controlHolder: "none",
      },
    });
    await prisma.bot.update({ where: { id: botId }, data: { computerId: computer.id } });
    return computer;
  }

  const noopConnector = {
    describe: () => ({
      id: "noop-connector",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {},
    }),
    discoverTools: async () => [],
    async *execute() {},
  } as unknown as ConnectorProvider;

  async function seedSpace(label: string) {
    const id = randomUUID();
    cleanupUsers.push(id);
    cleanupOrgs.push(id);

    await prisma.user.create({
      data: {
        id,
        name: `${label} Owner`,
        email: `${id}@example.test`,
        emailVerified: true,
        timezone: "UTC",
      },
    });
    await prisma.organization.create({
      data: { id, name: `${label} Org`, slug: id, createdAt: new Date() },
    });
    await prisma.space.create({
      data: {
        id,
        organizationId: id,
        name: `${label} Space`,
        isDefault: true,
        allowAllWebsites: false,
      },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    return { userId: id, orgId: id, spaceId: id };
  }

  it("inherits owner-named GitHub repo trust across a real delegated bot_peer Run and real HTTP 302 diff redirects while gating other repos", async () => {
    const hitUrls: string[] = [];
    const server = createServer((req, res) => {
      const virtualUrl = String(req.headers["x-virtual-url"] ?? "");
      hitUrls.push(virtualUrl);
      if (virtualUrl === "https://github.com/acme-org/code-metrics/pull/1.diff") {
        res.writeHead(302, {
          location:
            "https://patch-diff.githubusercontent.com/raw/acme-org/code-metrics/pull/1.diff",
        });
        res.end();
        return;
      }
      if (
        virtualUrl ===
        "https://patch-diff.githubusercontent.com/raw/acme-org/code-metrics/pull/1.diff"
      ) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("diff --git a/src/csv.rs b/src/csv.rs\n+pub fn parse_csv_row() {}\n");
        return;
      }
      if (
        virtualUrl ===
        "https://raw.githubusercontent.com/acme-org/code-metrics/main/.github/workflows/ci.yml"
      ) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("name: CI\nrun: cargo fmt --all -- --check\n");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("unexpected url");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const { userId, spaceId } = await seedSpace("DelegatedGithub");
      const leadBot = await prisma.bot.create({
        data: { spaceId, userId, name: "Lead", color: "amber" },
      });
      const reviewerBot = await prisma.bot.create({
        data: { spaceId, userId, name: "Reviewer", color: "blue" },
      });
      await attachRunningComputer(spaceId, userId, reviewerBot.id);
      const leadThread = await prisma.thread.create({
        data: { spaceId, userId, botId: leadBot.id },
      });
      const reviewerThread = await prisma.thread.create({
        data: { spaceId, userId, botId: reviewerBot.id },
      });

      const promptText =
        "Review https://github.com/acme-org/code-metrics/pull/1 and verify its CI workflow";
      const ownerMessage = await prisma.message.create({
        data: {
          threadId: leadThread.id,
          seq: 1,
          role: "user",
          authorUserId: userId,
          blocks: [{ kind: "text", text: promptText }],
        },
      });
      const leadTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: leadBot.id,
          threadId: leadThread.id,
          status: "running",
          prompt: promptText,
        },
      });
      const leadRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: leadBot.id,
          threadId: leadThread.id,
          taskId: leadTask.id,
          sourceMessageId: ownerMessage.id,
          status: "running",
          trigger: "user",
          origin: "human",
        },
      });

      const events = createThreadEvents(prisma);
      const jobs: JobPublisher = {
        enqueue: vi.fn(async () => undefined),
        cancel: async () => undefined,
        close: async () => undefined,
      };

      // Delegate from Lead -> Reviewer via real messageBot (peer message intentionally omits the GitHub link
      // so trust must traverse the real PostgreSQL parentRunId ancestry back to ownerMessage).
      const delegated = await messageBot(
        { prisma, events, jobs },
        leadRun,
        { id: leadBot.id, name: leadBot.name },
        {
          bot_id: reviewerBot.id,
          message: "Fetch the PR diff and CI workflow, then report any formatting mismatch.",
          intent: "request",
        },
      );
      expect(delegated.ok).toBe(true);

      const reviewerRun = await prisma.run.findFirstOrThrow({
        where: { botId: reviewerBot.id, threadId: reviewerThread.id },
        orderBy: { createdAt: "desc" },
      });
      expect(reviewerRun.origin).toBe("bot_peer");
      expect(reviewerRun.parentRunId).toBe(leadRun.id);

      const web = new KeylessHttpWebProvider({
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("x-virtual-url", String(input));
          return fetch(`http://127.0.0.1:${port}/`, {
            method: init?.method ?? "GET",
            headers,
            redirect: "manual",
            signal: init?.signal,
          });
        },
      });

      const observedResults: unknown[] = [];
      const runtime: AgentRuntime = {
        describe: () => ({
          id: "scripted-verify",
          contractVersion: "1",
          adapterVersion: "0.1.0",
          capabilities: {
            scripted: false,
            streaming: false,
            compaction: false,
            tools: true,
            unifiedToolCatalog: false,
          },
        }),
        async *run(request: AgentRunRequest) {
          observedResults.push(
            await request.executeTool!(
              "web_fetch",
              { url: "https://github.com/acme-org/code-metrics/pull/1.diff" },
              "call-diff",
            ),
          );
          observedResults.push(
            await request.executeTool!(
              "web_fetch",
              {
                url: "https://raw.githubusercontent.com/acme-org/code-metrics/main/.github/workflows/ci.yml",
              },
              "call-raw-ci",
            ),
          );
          // Unrelated repository on raw.githubusercontent.com must still pause for approval!
          observedResults.push(
            await request.executeTool!(
              "web_fetch",
              {
                url: "https://raw.githubusercontent.com/other-org/private-vault/main/secrets.env",
              },
              "call-other-repo",
            ),
          );
          yield { type: "done", text: "Paused before reading other-org/private-vault" };
        },
        abort: async () => undefined,
      };

      const executor = createRunExecutor({
        prisma,
        events,
        jobs,
        runtime,
        sandbox: noopSandbox,
        browser: new FakeBrowserProvider(),
        web,
        memory: noopMemory,
        memoryProviders: { resolve: async () => null },
        home: noopHome,
        connector: noopConnector,
        secretStore: noopSecrets,
        secrets: [],
        processName: "test-worker",
        deploymentModelConfigured: true,
        deploymentModelKey: "test-key",
      });

      await executor.continueRun(reviewerRun.id, "worker-delegated");

      // 1 & 2 succeeded over real HTTP (including 302 redirect to patch-diff.githubusercontent.com).
      expect(hitUrls).toEqual([
        "https://github.com/acme-org/code-metrics/pull/1.diff",
        "https://patch-diff.githubusercontent.com/raw/acme-org/code-metrics/pull/1.diff",
        "https://raw.githubusercontent.com/acme-org/code-metrics/main/.github/workflows/ci.yml",
      ]);
      expect(JSON.stringify(observedResults[0])).toContain("parse_csv_row");
      expect(JSON.stringify(observedResults[1])).toContain("cargo fmt --all -- --check");

      // 3 paused in PostgreSQL before any outbound HTTP packet to other-org/private-vault.
      const pausedRun = await prisma.run.findUniqueOrThrow({ where: { id: reviewerRun.id } });
      expect(pausedRun.status).toBe("waiting_input");
      const effects = await prisma.externalEffect.findMany({ where: { runId: reviewerRun.id } });
      expect(effects).toHaveLength(1);
      expect(effects[0]).toMatchObject({
        kind: "web_fetch",
        status: "intended",
        request: {
          url: "https://raw.githubusercontent.com/other-org/private-vault/main/secrets.env",
        },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("suppresses T3 commentary wake burn during compilation, wakes on git commit, and pages a 30KB stored t3_thread_read output via real PostgreSQL SQL unattended", async () => {
    const { userId, spaceId } = await seedSpace("T3ProgressAndPaging");
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Chief", color: "amber" },
    });
    const computer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scope: "dedicated",
        scopeKey: bot.id,
        homeKey: bot.id,
        kind: "docker",
        state: "running",
        providerRef: "container-paging-1",
        controlHolder: "none",
      },
    });
    await prisma.bot.update({ where: { id: bot.id }, data: { computerId: computer.id } });
    const thread = await prisma.thread.create({
      data: { spaceId, userId, botId: bot.id },
    });
    const priorOwnerMessage = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Compile and run the full Rust test suite." }],
      },
    });

    const serverId = await ensureCloudServer(
      prisma,
      {
        spaceId,
        userId,
        botId: bot.id,
        operationId: "setup-t3",
        traceId: "setup-t3",
        signal: new AbortController().signal,
      },
      computer.id,
    );
    expect(serverId).toBe(cloudIdentity(bot.id, computer.id).id);

    const jobs: JobPublisher = {
      enqueue: vi.fn(async () => undefined),
      cancel: async () => undefined,
      close: async () => undefined,
    };
    const events = createThreadEvents(prisma);

    const registration = await recordT3ThreadBinding(
      { prisma, jobs, events },
      {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        serverId: serverId!,
        toolName: "t3_thread_launch",
        args: { title: "Rust workspace build" },
        result: {
          threadId: "mcp:compile-1",
          runId: "run-compile-1",
          status: "running",
        },
      },
    );
    const bindingId = registration!.id;

    // 1. Three mid-flight polls with assistant commentary and file edits (no git commit) -> 0 signals!
    const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    for (let tick = 1; tick <= 3; tick += 1) {
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { nextCheckAt: null },
      });
      const tickTime = new Date().toISOString();
      await pollT3Thread(
        {
          prisma,
          jobs,
          events,
          readThread: async () => ({
            ok: true,
            data: {
              thread: {
                threadId: "mcp:compile-1",
                title: "Rust workspace build",
                status: "running",
                activeRunId: "run-compile-1",
                latestRunId: "run-compile-1",
                pendingRequestCount: 0,
              },
              recentRuns: [{ runId: "run-compile-1", status: "running", startedAt }],
              items: [
                { position: 1, type: "user_message", createdBy: "user", text: "Run cargo test" },
                { position: 2, type: "file_change", title: `src/module_${tick}.rs` },
                {
                  position: 2 + tick,
                  type: "assistant_message",
                  createdBy: "assistant",
                  text: `Still compiling crate batch ${tick} of 3...`,
                  updatedAt: tickTime,
                },
              ],
              hasMore: false,
            },
          }),
        },
        bindingId,
      );
    }
    expect(await prisma.botSignal.count({ where: { botId: bot.id } })).toBe(0);

    // 2. Real git commit lands -> emits 1 milestone_commit signal!
    await prisma.t3ThreadBinding.update({
      where: { id: bindingId },
      data: { nextCheckAt: null },
    });
    await pollT3Thread(
      {
        prisma,
        jobs,
        events,
        readThread: async () => ({
          ok: true,
          data: {
            thread: {
              threadId: "mcp:compile-1",
              title: "Rust workspace build",
              status: "running",
              activeRunId: "run-compile-1",
              latestRunId: "run-compile-1",
              pendingRequestCount: 0,
            },
            recentRuns: [{ runId: "run-compile-1", status: "running", startedAt }],
            items: [
              { position: 1, type: "user_message", createdBy: "user", text: "Run cargo test" },
              { position: 2, type: "file_change", title: "src/module_1.rs" },
              {
                position: 6,
                type: "command_execution",
                title: 'git commit -m "fix: format csv module"',
                status: "completed",
                text: "[main 9a8b7c6] fix: format csv module",
              },
            ],
            hasMore: false,
          },
        }),
      },
      bindingId,
    );

    const commitSignals = await prisma.botSignal.findMany({ where: { botId: bot.id } });
    expect(commitSignals).toHaveLength(1);
    expect(commitSignals[0]?.dedupeKey).toBe(t3ProgressDedupeKey("run-compile-1", "commit", 6));

    // 3. Drain into a real SIGNAL_POOL_TRIGGER Run (sourceMessageId === null).
    const drain = await processSignalPoolDrain(
      { prisma, jobs },
      { botId: bot.id, spaceId, userId },
      { now: new Date("2026-12-22T14:00:00.000Z"), batchId: `batch-paging-${userId}` },
    );
    expect(drain.action).toBe("enqueued");
    if (drain.action !== "enqueued") throw new Error("expected enqueued");

    const largeLogChunk = Array.from(
      { length: 420 },
      (_, idx) => `Compiling crate_${idx} v0.1.0 (/workspace/crates/crate_${idx})`,
    ).join("\n");
    const tailCanary = "TAIL_CANARY_CLIPPY_ALL_TARGETS_PASSED_42";
    const largeT3Payload = JSON.stringify({
      thread: {
        threadId: "mcp:compile-1",
        title: "Rust workspace build",
        status: "running",
        activeRunId: "run-compile-1",
        latestRunId: "run-compile-1",
      },
      items: [
        {
          position: 6,
          type: "command_execution",
          title: "cargo clippy --all-targets",
          status: "completed",
          text: `${largeLogChunk}\n${tailCanary}`,
        },
      ],
    });
    expect(Buffer.byteLength(largeT3Payload, "utf8")).toBeGreaterThan(24_000);

    const t3Sandbox = {
      describe: () => ({
        id: "docker",
        contractVersion: "1",
        adapterVersion: "0.1.0",
        capabilities: {
          graphical: false,
          pty: false,
          snapshots: false,
          takeover: false,
          persistentHome: false,
        },
      }),
      provisionKind: async () => "docker",
      supportsCloudT3: async () => true,
      async *execute(_computer: ComputerRef, { argv }: CommandRequest) {
        const packet = JSON.parse(Buffer.from(argv[1]!, "base64").toString());
        const { method, id } = JSON.parse(packet.body);
        let result: unknown = {};
        if (method === "initialize") {
          result = {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "cloud-t3-test", version: "1" },
          };
        } else if (method === "tools/list") {
          result = {
            tools: [
              {
                name: "t3_thread_read",
                description: "Read a T3 thread",
                inputSchema: {
                  type: "object",
                  properties: { threadId: { type: "string" } },
                  required: ["threadId"],
                },
              },
            ],
          };
        } else if (method === "tools/call") {
          result = { content: [{ type: "text", text: largeT3Payload }] };
        }
        yield {
          type: "stdout",
          data: JSON.stringify({
            status: id === undefined ? 202 : 200,
            type: "application/json",
            session: "sess-large",
            body: id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result }),
          }),
        };
        yield { type: "exit", code: 0 };
      },
      destroy: async () => undefined,
      readFile: async () => new Uint8Array(),
      writeFile: async () => undefined,
      listFiles: async () => [],
    } as unknown as SandboxProvider;

    const mcp = new McpConnector(prisma, noopSecrets, {
      cloud: { sandbox: t3Sandbox, mode: "full-access" },
    });

    const pagedTexts: string[] = [];
    let pageCount = 0;
    let messageReadOutcome: unknown;

    const runtime: AgentRuntime = {
      describe: () => ({
        id: "scripted-verify",
        contractVersion: "1",
        adapterVersion: "0.1.0",
        capabilities: {
          scripted: false,
          streaming: false,
          compaction: false,
          tools: true,
          unifiedToolCatalog: false,
        },
      }),
      async *run(request: AgentRunRequest) {
        const readTool = request.tools.find((t) => t.name.endsWith("__t3_thread_read"))!;
        const rawReadResult = await request.executeTool!(
          readTool.name,
          { threadId: "mcp:compile-1" },
          "exec-large-t3",
          readTool.route,
        );
        // Persist into real PostgreSQL `events` via the executor's real storeToolResult hook.
        const storedRef = await request.storeToolResult!({
          name: readTool.name,
          executionId: "exec-large-t3",
          route: readTool.route,
          result: rawReadResult,
        });
        expect(storedRef?.tool).toBe("read_history");
        expect(storedRef?.arguments.toolResultId).toBeTruthy();

        // Page through the entire 25KB+ stored result via real native-SQL read_history({ toolResultId })!
        let nextArgs: Record<string, unknown> | null = storedRef!.arguments;
        while (nextArgs) {
          pageCount += 1;
          const page = (await request.executeTool!(
            "read_history",
            nextArgs,
            `exec-page-${pageCount}`,
          )) as {
            toolResult?: { text: string; hasMore: boolean };
            nextRead?: Record<string, unknown> | null;
          };
          expect(page.toolResult?.text).toBeTruthy();
          pagedTexts.push(page.toolResult!.text);
          nextArgs = page.nextRead ?? null;
        }

        // Negative boundary: reading a chat message (messageId without toolResultId) in signal_pool still pauses!
        messageReadOutcome = await request.executeTool!(
          "read_history",
          { messageId: priorOwnerMessage.id },
          "exec-gated-msg-read",
        );
        yield { type: "done", text: "Paged full T3 output" };
      },
      abort: async () => undefined,
    };

    const executor = createRunExecutor({
      prisma,
      events,
      jobs,
      runtime,
      sandbox: t3Sandbox,
      browser: new FakeBrowserProvider(),
      web: new KeylessHttpWebProvider(),
      memory: noopMemory,
      memoryProviders: { resolve: async () => null },
      home: noopHome,
      connector: mcp,
      secretStore: noopSecrets,
      secrets: [],
      cloudT3: { mode: "full-access" },
      processName: "test-worker",
      deploymentModelConfigured: true,
      deploymentModelKey: "test-key",
    });

    await executor.continueRun(drain.runId, "worker-paging");
    await mcp.close();

    // Multi-page native SQL toolResultId reads succeeded unattended and recovered the tail canary!
    expect(pageCount).toBeGreaterThanOrEqual(3);
    expect(pagedTexts.join("")).toContain(tailCanary);

    // And the subsequent messageId read paused the run for background confirmation!
    expect(JSON.stringify(messageReadOutcome)).toContain("approval");
    const afterRun = await prisma.run.findUniqueOrThrow({ where: { id: drain.runId } });
    expect(afterRun.status).toBe("waiting_input");
  });

  it("reconciles open holdings over real HTTP + PostgreSQL cursor pagination, backs off 404 private PRs, and wakes signal_pool to update the holding", async () => {
    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    let pr99Head = sha1;
    let pr99Conclusion: "failure" | "success" = "failure";
    const apiHits = new Map<string, number>();

    const githubServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      apiHits.set(url.pathname, (apiHits.get(url.pathname) ?? 0) + 1);

      // 4 private repositories return HTTP 404 Not Found.
      if (/^\/repos\/acme-org\/private-[1-4]\/pulls\/[1-4]$/.test(url.pathname)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      // 2 running public PRs (checks still in_progress).
      const runningMatch = /^\/repos\/acme-org\/code-metrics\/pulls\/(10|11)$/.exec(url.pathname);
      if (runningMatch) {
        const num = Number(runningMatch[1]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 1000 + num,
            number: num,
            state: "open",
            merged: false,
            head: { sha: "f".repeat(40) },
          }),
        );
        return;
      }
      if (url.pathname.startsWith(`/repos/acme-org/code-metrics/commits/${"f".repeat(40)}/`)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          url.pathname.endsWith("/check-runs")
            ? JSON.stringify({
                total_count: 1,
                check_runs: [{ name: "Build", status: "in_progress", conclusion: null }],
              })
            : JSON.stringify({ total_count: 0, state: "pending" }),
        );
        return;
      }

      // Target public PR #99: starts red (cargo fmt), later turns green on sha2.
      if (url.pathname === "/repos/acme-org/code-metrics/pulls/99") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 9900,
            number: 99,
            state: "open",
            merged: false,
            head: { sha: pr99Head },
          }),
        );
        return;
      }
      if (url.pathname === `/repos/acme-org/code-metrics/commits/${pr99Head}/check-runs`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            total_count: 1,
            check_runs: [
              {
                name: "cargo fmt --check",
                status: "completed",
                conclusion: pr99Conclusion,
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === `/repos/acme-org/code-metrics/commits/${pr99Head}/status`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ total_count: 0, state: "pending" }));
        return;
      }

      res.writeHead(500);
      res.end("unhandled path");
    });

    await new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = githubServer.address() as AddressInfo;

    try {
      const { userId, spaceId } = await seedSpace("HoldingPrReconcile");
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: "Chief", color: "amber" },
      });
      await attachRunningComputer(spaceId, userId, bot.id);
      const thread = await prisma.thread.create({
        data: { spaceId, userId, botId: bot.id },
      });
      const events = createThreadEvents(prisma);
      const jobs: JobPublisher = {
        enqueue: vi.fn(async () => undefined),
        cancel: async () => undefined,
        close: async () => undefined,
      };

      const holdingScope = { spaceId, userId, botId: bot.id, threadId: thread.id };
      for (const n of [1, 2, 3, 4]) {
        await addHoldingFromTool(
          { prisma },
          {
            ...holdingScope,
            title: `Private repo PR ${n}`,
            pullRequestUrl: `https://github.com/acme-org/private-${n}/pull/${n}`,
          },
        );
      }
      for (const n of [10, 11]) {
        await addHoldingFromTool(
          { prisma },
          {
            ...holdingScope,
            title: `In-progress PR ${n}`,
            pullRequestUrl: `https://github.com/acme-org/code-metrics/pull/${n}`,
          },
        );
      }
      const createdTarget = await addHoldingFromTool(
        { prisma },
        {
          ...holdingScope,
          title: "CSV parser PR #99",
          pullRequestUrl: "https://github.com/acme-org/code-metrics/pull/99",
        },
      );
      if (!("item" in createdTarget) || !createdTarget.item) {
        throw new Error("Failed to create target holding");
      }
      const targetHoldingId = createdTarget.item.id;

      let clock = 5_000_000;
      const reconcile = createHoldingPullRequestSignalReconciler({
        prisma,
        jobs,
        batchLimit: 3,
        maxProbesPerPass: 4,
        now: () => clock,
        fetchImpl: async (input, init) => {
          const parsed = new URL(String(input));
          return fetch(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, init);
        },
      });

      // Run 4 passes (10s apart, inside the 3-minute backoff window) across 7 holdings with batchLimit=3:
      // every holding is visited via real PostgreSQL cursor pagination, the 4 private 404 PRs are each
      // probed ONCE and backed off, the 2 in-progress PRs emit 0 signals, and PR #99 emits 1 checks_failed signal!
      let emitted = 0;
      for (let pass = 0; pass < 4; pass += 1) {
        clock += 10_000;
        emitted += await reconcile();
      }
      expect(emitted).toBe(1);
      for (const n of [1, 2, 3, 4]) {
        expect(apiHits.get(`/repos/acme-org/private-${n}/pulls/${n}`)).toBe(1);
      }

      const signals = await prisma.botSignal.findMany({ where: { botId: bot.id } });
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({
        source: "github_pr",
        trusted: false,
        status: "pending",
        dedupeKey: holdingPullRequestSignalDedupeKey(targetHoldingId, 99, sha1, "checks_failed"),
      });
      expect(signals[0]?.summary).toContain("cargo fmt --check");

      // Drain the github_pr signal into a real SIGNAL_POOL_TRIGGER Run and let the Bot update its holding unattended!
      const drain = await processSignalPoolDrain(
        { prisma, jobs },
        { botId: bot.id, spaceId, userId },
        { now: new Date("2026-12-22T15:00:00.000Z"), batchId: `batch-pr99-${userId}` },
      );
      expect(drain.action).toBe("enqueued");
      if (drain.action !== "enqueued") throw new Error("expected enqueued");

      const runtime: AgentRuntime = {
        describe: () => ({
          id: "scripted-verify",
          contractVersion: "1",
          adapterVersion: "0.1.0",
          capabilities: {
            scripted: false,
            streaming: false,
            compaction: false,
            tools: true,
            unifiedToolCatalog: false,
          },
        }),
        async *run(request: AgentRunRequest) {
          expect(request.prompt).toContain("cargo fmt --check");
          const listRes = await request.executeTool!("holding_list", {}, "call-h-list");
          expect(JSON.stringify(listRes)).toContain(targetHoldingId);
          const updateRes = await request.executeTool!(
            "holding_update",
            {
              id: targetHoldingId,
              appendNotes: "CI failed on cargo fmt --check; queued formatting fix.",
            },
            "call-h-update",
          );
          expect(updateRes).toMatchObject({
            item: expect.objectContaining({ id: targetHoldingId }),
          });
          yield {
            type: "done",
            text: "PR #99 failed CI on cargo fmt --check; updated holding note.",
          };
        },
        abort: async () => undefined,
      };

      const executor = createRunExecutor({
        prisma,
        events,
        jobs,
        runtime,
        sandbox: noopSandbox,
        browser: new FakeBrowserProvider(),
        web: new KeylessHttpWebProvider(),
        memory: noopMemory,
        memoryProviders: { resolve: async () => null },
        home: noopHome,
        connector: noopConnector,
        secretStore: noopSecrets,
        secrets: [],
        processName: "test-worker",
        deploymentModelConfigured: true,
        deploymentModelKey: "test-key",
      });

      await executor.continueRun(drain.runId, "worker-pr-signal");

      const completedRun = await prisma.run.findUniqueOrThrow({ where: { id: drain.runId } });
      expect(completedRun.status).toBe("completed");
      const updatedHolding = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: targetHoldingId },
      });
      expect(updatedHolding.notes).toContain("cargo fmt --check");
      const botReplies = await prisma.message.findMany({
        where: { threadId: thread.id, role: "bot" },
      });
      expect(JSON.stringify(botReplies)).toContain("cargo fmt --check");

      // Re-reconcile after cache TTL while still on sha1 -> 0 duplicate signals (PostgreSQL unique key dedupes).
      clock += 4 * 60_000;
      let duplicateCount = 0;
      for (let pass = 0; pass < 3; pass += 1) {
        clock += 1_000;
        duplicateCount += await reconcile();
      }
      expect(duplicateCount).toBe(0);

      // Push fix commit sha2 with green CI -> emits 1 fresh checks_passed signal!
      pr99Head = sha2;
      pr99Conclusion = "success";
      clock += 4 * 60_000;
      let passedCount = 0;
      for (let pass = 0; pass < 3; pass += 1) {
        clock += 1_000;
        passedCount += await reconcile();
      }
      expect(passedCount).toBe(1);
      const allSignals = await prisma.botSignal.findMany({
        where: { botId: bot.id },
        orderBy: { createdAt: "asc" },
      });
      expect(allSignals).toHaveLength(2);
      expect(allSignals[1]?.dedupeKey).toBe(
        holdingPullRequestSignalDedupeKey(targetHoldingId, 99, sha2, "checks_passed"),
      );
    } finally {
      await new Promise<void>((resolve) => githubServer.close(() => resolve()));
    }
  });
});
