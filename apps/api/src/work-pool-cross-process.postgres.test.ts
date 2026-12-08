import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  MemoryStore,
} from "@rakazo/adapter-kit";
import type { WorkPoolItem, WorkPoolProvider } from "@rakazo/adapters";
import {
  createRunExecutor,
  createWorkPoolForProcess,
  EncryptedSecretStore,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  migrateJobQueue,
  parseWorkPoolConfig,
} from "@rakazo/adapters";
import { HOLDING_TRIGGER } from "@rakazo/contracts";
import { createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { createLogger, createTestSink, installLogger, SERVICE_NAMES } from "@rakazo/logging";
import { expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import type { AppHandles } from "./app.js";
import { createApp } from "./app.js";

const itPostgres = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? it : it.skip;

const EXPECTED_WORK_POOL_TOOLS = [
  "work_pool_list",
  "work_pool_read",
  "work_pool_claim",
  "work_pool_comment",
  "work_pool_move",
];

itPostgres(
  "shares board tools across worker and API without starting polling in the API process",
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "api-work-pool-cross-process-"));
    const webOrigin = "http://127.0.0.1:39021";
    const apiLogs = createTestSink();
    const workerLogs = createTestSink();
    let handles: AppHandles | undefined;
    let spaceId = "";
    let userId = "";
    let cookie = "";
    let poolId = "";

    try {
      await migrateJobQueue(process.env.DATABASE_URL!);

      // 1. Bootstrap an authenticated owner and Space before writing WORK_POOL_CONFIG_FILE.
      const bootstrap = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        dataDir,
        sandboxProvider: "fake",
        wakeupDriver: "memory",
        signupsEnabled: "true",
        signupAllowlist: "",
        defaultProvider: "openai",
        defaultModel: "fixture-bot-model",
        deploymentModelConfigured: true,
        deploymentModelKey: "fixture-bot-key",
        authUrl: webOrigin,
        webOrigin,
      });
      try {
        const signup = await bootstrap.app.request("/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: webOrigin },
          body: JSON.stringify({
            email: `wp-cross-${randomUUID()}@example.test`,
            name: "Owner",
            password: "offline-password-123",
          }),
        });
        expect(signup.status).toBe(200);
        cookie = sessionCookieHeader(signup);
        const me = await bootstrap.app.request("/rpc/me", {
          method: "POST",
          headers: { "content-type": "application/json", origin: webOrigin, cookie },
          body: JSON.stringify({ json: {} }),
        });
        expect(me.status).toBe(200);
        ({ userId, spaceId } = (await me.json()).json);
      } finally {
        await bootstrap.stop();
      }

      const rawConfig = {
        organization: `fixture-cross-${spaceId.slice(0, 8)}`,
        projectNumber: 21,
        spaceId,
        bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
        intervalSeconds: 1,
        scanIntervalMinutes: 1,
        repositories: { "example-org/example-repo": dataDir },
      };
      const config = parseWorkPoolConfig(rawConfig);
      poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
      const allConfiguredStages = Object.values(config.stages);
      const configFile = join(dataDir, "work-pool.json");
      const tokenFile = join(dataDir, "work-pool.token");
      await writeFile(configFile, JSON.stringify(rawConfig), { mode: 0o600 });
      await writeFile(tokenFile, "fixture-work-pool-token\n", { mode: 0o600 });

      // Shared board state accessed by both worker and API process runtimes.
      let stageSeq = 1;
      let ownerSeq = 1;
      let providerListCalls = 0;
      let item700: WorkPoolItem = {
        id: "700",
        title: "Cross-process handoff fixture",
        body: "Move to decision, ask owner, then resume in API and move to development",
        repository: "example-org/example-repo",
        url: "https://github.com/example-org/example-repo/issues/700",
        stage: config.stages.product,
        stageVersion: `sv-700:${stageSeq}`,
        owner: null,
        ownerVersion: null,
        reopenId: null,
        comments: [],
        revisionComments: [],
      };
      const comments: string[] = [];
      const provider: WorkPoolProvider = {
        list: async () => {
          providerListCalls += 1;
          return [item700];
        },
        read: async (id) => (id === "700" ? item700 : null),
        stages: async () => allConfiguredStages,
        hasComment: async (_id, key) => comments.some((body) => body.includes(key)),
        comment: async (_id, input) => {
          comments.push(`${input.body}\n<!-- ${input.key} -->`);
        },
        setOwner: async (_id, owner) => {
          ownerSeq += 1;
          item700 = {
            ...item700,
            owner,
            ownerVersion: owner ? `ov-700:${ownerSeq}` : null,
          };
          return item700;
        },
        setStage: async (_id, stage) => {
          stageSeq += 1;
          item700 = {
            ...item700,
            stage,
            stageVersion: `sv-700:${stageSeq}`,
          };
          return item700;
        },
      };

      const apiOfferedByRun = new Map<string, { tools: string[]; moveTargets: string[] }>();
      const apiToolResults: Array<{ runId: string; name: string; result: unknown }> = [];
      let apiTurnCount = 0;
      const apiRuntime: AgentRuntime = {
        describe: () => ({
          id: "pi-api-fixture",
          contractVersion: "1",
          adapterVersion: "0.1.0",
          capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
        }),
        abort: async () => undefined,
        async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
          apiTurnCount += 1;
          const wpTools = request.tools
            .map((tool) => tool.name)
            .filter((name) => name.startsWith("work_pool_"));
          const moveTool = request.tools.find((tool) => tool.name === "work_pool_move");
          const moveTargets =
            (moveTool?.inputSchema as { properties?: { stage?: { enum?: string[] } } } | undefined)
              ?.properties?.stage?.enum ?? [];
          apiOfferedByRun.set(request.runId, { tools: wpTools, moveTargets });
          const callTool = async (
            name: string,
            args: Record<string, unknown>,
            executionId: string,
          ) => {
            const result = await (
              request.executeTool as unknown as (
                toolName: string,
                toolArgs: Record<string, unknown>,
                id: string,
              ) => Promise<unknown>
            )(name, args, executionId);
            apiToolResults.push({ runId: request.runId, name, result });
            return result;
          };

          if (apiTurnCount === 1) {
            // Resumed ask_user run inside the API process: move #700 from decision to development.
            await callTool(
              "work_pool_move",
              {
                itemId: "700",
                stage: config.stages.development,
                body: "Owner confirmed option A; moving to development.",
              },
              "api-resume-move",
            );
            yield { type: "text", text: "Moved #700 to development." };
            yield { type: "done" };
            return;
          }
          // Subsequent direct API turns (user, bot_message, holding): call work_pool_list.
          await callTool("work_pool_list", { scope: "all" }, `api-list-${apiTurnCount}`);
          yield { type: "text", text: `API turn ${apiTurnCount} checked board.` };
          yield { type: "done" };
        },
      };

      // 2. Start the API process in split (graphile) mode with work pool env configured.
      vi.stubEnv("WORK_POOL_CONFIG_FILE", configFile);
      vi.stubEnv("WORK_POOL_GITHUB_TOKEN_FILE", tokenFile);
      handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        dataDir,
        sandboxProvider: "fake",
        wakeupDriver: "graphile",
        runtime: apiRuntime,
        workPoolProvider: provider,
        logger: createLogger({ service: SERVICE_NAMES.api, sinks: [apiLogs] }),
        defaultProvider: "openai",
        defaultModel: "fixture-bot-model",
        deploymentModelConfigured: true,
        deploymentModelKey: "fixture-bot-key",
        authUrl: webOrigin,
        webOrigin,
      });

      // Verify the API process does NOT start background polling loops even with intervalSeconds: 1.
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(providerListCalls).toBe(0);

      const { app, prisma } = handles;
      const owner = { userId, spaceId };
      const bot = await runAsTenant(owner, async () => {
        const computer = await prisma.computer.create({
          data: { ...owner, scopeKey: spaceId, homeKey: spaceId, kind: "fake", state: "running" },
        });
        return prisma.bot.create({
          data: {
            ...owner,
            computerId: computer.id,
            role: "product",
            name: "Product",
            color: "blue",
            thread: { create: owner },
          },
          include: { thread: true },
        });
      });
      const threadId = bot.thread!.id;
      const holding = await runAsTenant(owner, () =>
        prisma.scratchpadItem.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId,
            kind: "standing",
            title: "Product board duty",
            status: "open",
            cadenceMinutes: 60,
          },
        }),
      );

      // 3. Construct a separate worker runtime (poll: true, processName: SERVICE_NAMES.worker)
      //    using the same shared createWorkPoolForProcess helper.
      const toolsOnlyWorkPool = createWorkPoolForProcess({
        config,
        provider,
        poll: false,
        prisma,
        jobs: {
          enqueue: vi.fn(async () => undefined),
          cancel: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        events: createThreadEvents(prisma),
      });
      expect(toolsOnlyWorkPool.poller).toBeUndefined();
      expect("start" in toolsOnlyWorkPool.tools).toBe(false);
      await toolsOnlyWorkPool.stop();

      const workerWorkPool = createWorkPoolForProcess({
        config,
        provider,
        poll: true,
        prisma,
        jobs: {
          enqueue: vi.fn(async () => undefined),
          cancel: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        events: createThreadEvents(prisma),
      });
      expect(workerWorkPool.poller).toBeDefined();

      const workerRuntime: AgentRuntime = {
        describe: () => ({
          id: "pi-worker-fixture",
          contractVersion: "1",
          adapterVersion: "0.1.0",
          capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
        }),
        abort: async () => undefined,
        async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
          const callTool = async (
            name: string,
            args: Record<string, unknown>,
            executionId: string,
          ) =>
            (
              request.executeTool as unknown as (
                toolName: string,
                toolArgs: Record<string, unknown>,
                id: string,
              ) => Promise<unknown>
            )(name, args, executionId);
          await callTool("work_pool_claim", { itemId: "700" }, "w1-claim");
          await callTool(
            "work_pool_move",
            {
              itemId: "700",
              stage: config.stages.decision,
              body: "Need owner decision before development.",
            },
            "w1-move-decision",
          );
          yield {
            type: "ask",
            text: "Approve Option A?",
            actions: [{ id: "a", label: "Approve A" }],
            executionId: "w1-ask",
          };
        },
      };

      const workerExecutor = createRunExecutor({
        prisma,
        events: createThreadEvents(prisma),
        jobs: {
          enqueue: vi.fn(async () => undefined),
          cancel: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        workPool: workerWorkPool.tools,
        processName: SERVICE_NAMES.worker,
        dataDir,
        secrets: [],
        deploymentModelKey: "fixture-bot-key",
        deploymentModelConfigured: true,
        sandbox: new FakeSandboxProvider(),
        memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
        memoryProviders: { resolve: async () => null },
        home: new LocalAgentHomeStore(dataDir, prisma),
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        connector: {
          describe: () => ({
            id: "test-empty",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { discover: false, oauth: false, secretsBrokered: false },
          }),
          discoverTools: async () => [],
          async *execute() {},
        },
        runtime: workerRuntime,
      });

      // Turn 1 runs in the worker process: claims #700, moves to decision, pauses on ask_user.
      const task1 = await runAsTenant(owner, () =>
        prisma.task.create({
          data: { ...owner, botId: bot.id, threadId, status: "queued", prompt: "Handle #700" },
        }),
      );
      const run1 = await runAsTenant(owner, () =>
        prisma.run.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId,
            taskId: task1.id,
            status: "queued",
            trigger: HOLDING_TRIGGER,
            origin: "human",
            holdingId: holding.id,
          },
        }),
      );
      installLogger(createLogger({ service: SERVICE_NAMES.worker, sinks: [workerLogs] }));
      await runAsTenant(owner, () => workerExecutor.continueRun(run1.id, "worker-proc:1"));
      await workerWorkPool.stop();

      expect(item700.stage).toBe(config.stages.decision);
      expect(item700.owner).toBeNull();
      expect(
        await runAsTenant(owner, () =>
          prisma.run.findUniqueOrThrow({
            where: { id: run1.id },
            select: { status: true, leaseFence: true },
          }),
        ),
      ).toEqual({ status: "waiting_input", leaseFence: 1 });
      expect(workerLogs.events).toContainEqual(
        expect.objectContaining({
          message: "run.work_pool_tools",
          "run.id": run1.id,
          process: SERVICE_NAMES.worker,
          fence: 1,
          workPoolConfigured: true,
          workPoolTools: EXPECTED_WORK_POOL_TOOLS,
        }),
      );

      // 4. Switch active logger back to API and answer the ask_user card through the real API RPC.
      //    RunStarter resumes run1 in-process inside the API (fence: 2) and moves #700 to development.
      installLogger(createLogger({ service: SERVICE_NAMES.api, sinks: [apiLogs] }));
      const askMessage = await runAsTenant(owner, () =>
        prisma.message.findFirstOrThrow({
          where: { threadId, runId: run1.id, role: "bot" },
          orderBy: { seq: "desc" },
        }),
      );
      const call = (procedure: string, input: unknown) =>
        app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: webOrigin, cookie },
          body: JSON.stringify({ json: input }),
        });
      const answered = await call("threads/answer", {
        botId: bot.id,
        runId: run1.id,
        messageId: askMessage.id,
        answer: "a",
      });
      expect(answered.status).toBe(200);

      await vi.waitFor(
        async () => {
          const resumed = await runAsTenant(owner, () =>
            prisma.run.findUniqueOrThrow({
              where: { id: run1.id },
              select: { status: true, leaseFence: true },
            }),
          );
          expect(resumed).toEqual({ status: "completed", leaseFence: 2 });
        },
        { timeout: 10_000 },
      );
      expect(apiOfferedByRun.get(run1.id)).toEqual({
        tools: EXPECTED_WORK_POOL_TOOLS,
        moveTargets: allConfiguredStages,
      });
      expect(item700.stage).toBe(config.stages.development);
      expect(item700.owner).toBeNull();
      expect(
        apiToolResults.find((entry) => entry.runId === run1.id && entry.name === "work_pool_move")
          ?.result,
      ).toEqual({ stage: config.stages.development, owner: null });
      expect(apiLogs.events).toContainEqual(
        expect.objectContaining({
          message: "run.work_pool_tools",
          "run.id": run1.id,
          process: SERVICE_NAMES.api,
          fence: 2,
          workPoolConfigured: true,
          workPoolTools: EXPECTED_WORK_POOL_TOOLS,
        }),
      );

      // 5. Verify other triggers executed directly in the API process also get full board tools:
      //    (a) user message via /rpc/threads/send
      const sentUser = await call("threads/send", {
        botId: bot.id,
        text: "Check board items now.",
      });
      expect(sentUser.status).toBe(200);
      const { runId: userRunId } = (await sentUser.json()).json;
      await vi.waitFor(
        async () => {
          const row = await runAsTenant(owner, () =>
            prisma.run.findUniqueOrThrow({
              where: { id: userRunId },
              select: { status: true },
            }),
          );
          expect(row.status).toBe("completed");
        },
        { timeout: 10_000 },
      );
      expect(apiOfferedByRun.get(userRunId)).toEqual({
        tools: EXPECTED_WORK_POOL_TOOLS,
        moveTargets: allConfiguredStages,
      });
      expect(apiLogs.events).toContainEqual(
        expect.objectContaining({
          message: "run.work_pool_tools",
          "run.id": userRunId,
          process: SERVICE_NAMES.api,
          trigger: "user",
          workPoolConfigured: true,
          workPoolTools: EXPECTED_WORK_POOL_TOOLS,
        }),
      );

      //    (b) bot_message run executed directly in the API executor
      const botMsgTask = await runAsTenant(owner, () =>
        prisma.task.create({
          data: { ...owner, botId: bot.id, threadId, status: "queued", prompt: "Teammate ping" },
        }),
      );
      const botMsgRun = await runAsTenant(owner, () =>
        prisma.run.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId,
            taskId: botMsgTask.id,
            status: "queued",
            trigger: "bot_message",
            origin: "human",
          },
        }),
      );
      await runAsTenant(owner, () => handles!.executor.continueRun(botMsgRun.id, "api-proc:1"));
      expect(apiOfferedByRun.get(botMsgRun.id)).toEqual({
        tools: EXPECTED_WORK_POOL_TOOLS,
        moveTargets: allConfiguredStages,
      });
      expect(apiLogs.events).toContainEqual(
        expect.objectContaining({
          message: "run.work_pool_tools",
          "run.id": botMsgRun.id,
          process: SERVICE_NAMES.api,
          trigger: "bot_message",
          workPoolConfigured: true,
          workPoolTools: EXPECTED_WORK_POOL_TOOLS,
        }),
      );

      //    (c) holding run executed directly in the API executor
      const holdingTask = await runAsTenant(owner, () =>
        prisma.task.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId,
            status: "queued",
            prompt: "Holding follow-up",
          },
        }),
      );
      const holdingRun = await runAsTenant(owner, () =>
        prisma.run.create({
          data: {
            ...owner,
            botId: bot.id,
            threadId,
            taskId: holdingTask.id,
            status: "queued",
            trigger: HOLDING_TRIGGER,
            origin: "human",
            holdingId: holding.id,
          },
        }),
      );
      await runAsTenant(owner, () => handles!.executor.continueRun(holdingRun.id, "api-proc:1"));
      expect(apiOfferedByRun.get(holdingRun.id)).toEqual({
        tools: EXPECTED_WORK_POOL_TOOLS,
        moveTargets: allConfiguredStages,
      });
      expect(apiLogs.events).toContainEqual(
        expect.objectContaining({
          message: "run.work_pool_tools",
          "run.id": holdingRun.id,
          process: SERVICE_NAMES.api,
          trigger: HOLDING_TRIGGER,
          workPoolConfigured: true,
          workPoolTools: EXPECTED_WORK_POOL_TOOLS,
        }),
      );

      // Only the 3 explicit work_pool_list tool calls ran provider.list(); zero background API polling.
      expect(providerListCalls).toBe(3);
    } finally {
      vi.unstubAllEnvs();
      if (handles) {
        if (poolId) {
          await runAsSystem("cleanup work pool dispatches", () =>
            handles!.prisma.workPoolDispatch.deleteMany({ where: { poolId } }),
          ).catch(() => undefined);
        }
        if (spaceId) {
          await runAsSystem("cleanup test space", async () => {
            await handles!.prisma.space.deleteMany({ where: { id: spaceId } });
          }).catch(() => undefined);
        }
        if (userId) {
          await runAsSystem("cleanup test user", async () => {
            await handles!.prisma.user.deleteMany({ where: { id: userId } });
          }).catch(() => undefined);
        }
        await handles.stop();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);
