import { randomUUID } from "node:crypto";
import type {
  AgentHomeStore,
  AgentRunRequest,
  AgentRuntime,
  BackgroundJob,
  CommandRequest,
  ComputerRef,
  JobPublisher,
  MemoryStore,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { SIGNAL_POOL_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cloudIdentity, ensureCloudServer } from "./cloud-t3-mcp.js";
import { createRunExecutor } from "./executor.js";
import { FakeBrowserProvider } from "./fake-browser.js";
import { KeylessHttpWebProvider } from "./keyless-http-web.js";
import { McpConnector } from "./mcp-connector.js";
import { processSignalPoolDrain } from "./signal-pool.js";
import { t3ProgressDedupeKey } from "./t3-progress.js";
import { recordT3ThreadBinding } from "./t3-thread-binding.js";
import { pollT3Thread } from "./t3-thread-poll.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres(
  "T3 mid-flight progress -> signal_pool -> read-only t3_thread_read (PostgreSQL)",
  () => {
    let db: ReturnType<typeof createDb>;
    let prisma: PrismaClient;
    const owners: string[] = [];

    beforeAll(() => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
    });

    afterAll(async () => {
      if (!db) return;
      await prisma.botSignal.deleteMany({ where: { userId: { in: owners } } });
      await prisma.t3ThreadBinding.deleteMany({ where: { userId: { in: owners } } });
      await prisma.mcpServer.deleteMany({ where: { userId: { in: owners } } });
      await prisma.organization.deleteMany({ where: { id: { in: owners } } });
      await prisma.user.deleteMany({ where: { id: { in: owners } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    });

    function makeCloudT3Sandbox() {
      const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];
      const provisionCalls: string[] = [];
      const sandbox = {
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
        provision: async (input: { botId: string }) => {
          provisionCalls.push(input.botId);
          return {
            id: "container-live-1",
            botId: input.botId,
            kind: "docker",
            providerRef: "container-live-1",
          };
        },
        async *execute(_computer: ComputerRef, { argv }: CommandRequest) {
          if (argv[0] !== "/usr/local/bin/rakazo-t3-mcp") {
            yield { type: "exit", code: 1 };
            return;
          }
          const packet = JSON.parse(Buffer.from(argv[1]!, "base64").toString());
          const { method, id, params } = JSON.parse(packet.body);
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
                  annotations: {
                    title: "Read a T3 thread",
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: true,
                  },
                  inputSchema: {
                    type: "object",
                    properties: {
                      threadId: { type: "string" },
                      environmentId: { type: "string" },
                    },
                    required: ["threadId"],
                  },
                },
                {
                  name: "t3_thread_send",
                  description: "Send a message to a T3 thread",
                  inputSchema: {
                    type: "object",
                    properties: {
                      threadId: { type: "string" },
                      message: { type: "string" },
                    },
                    required: ["threadId", "message"],
                  },
                },
                {
                  name: "t3_project_list",
                  description: "List T3 projects",
                  inputSchema: { type: "object", properties: {} },
                },
                {
                  name: "t3_thread_launch",
                  description: "Launch a new T3 thread",
                  inputSchema: {
                    type: "object",
                    properties: {
                      projectId: { type: "string" },
                      title: { type: "string" },
                      message: { type: "string" },
                    },
                    required: ["message"],
                  },
                },
              ],
            };
          } else if (method === "tools/call") {
            calledTools.push({
              name: String(params.name),
              args: (params.arguments ?? {}) as Record<string, unknown>,
            });
            const payload =
              params.name === "t3_project_list"
                ? {
                    projects: [
                      {
                        id: "proj-pulseops",
                        title: "PulseOps",
                        workspaceRoot: "/home/rakazo/t3-projects/pulseops",
                        hasGit: true,
                      },
                    ],
                  }
                : params.name === "t3_thread_launch"
                  ? {
                      threadId: "mcp:routine-1",
                      runId: "run-routine-1",
                      status: "running",
                      title: params.arguments?.title ?? "Routine coding task",
                    }
                  : {
                      thread: {
                        threadId: params.arguments.threadId,
                        title: "PulseOps M1-M4",
                        status: "running",
                        activeRunId: "run-live-1",
                        latestRunId: "run-live-1",
                      },
                      items: [
                        {
                          position: 3,
                          type: "command_execution",
                          title: "node --test",
                          status: "completed",
                          text: "74/74 passed",
                        },
                      ],
                    };
            result = {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(payload),
                },
              ],
            };
          }
          yield {
            type: "stdout",
            data: JSON.stringify({
              status: id === undefined ? 202 : 200,
              type: "application/json",
              session: "sess-1",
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
      return { sandbox, calledTools, provisionCalls };
    }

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
        capabilities: {},
      }),
      snapshot: async () => undefined,
      restore: async () => undefined,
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
      delete: async () => undefined,
    } as unknown as SecretStore;

    it("flows pollT3Thread -> bot_signals -> signal_pool Run -> scoped read-only t3_thread_read cleanly", async () => {
      const id = randomUUID();
      owners.push(id);

      await prisma.user.create({
        data: {
          id,
          name: "Signal Owner",
          email: `${id}@example.test`,
          emailVerified: true,
          timezone: "UTC",
        },
      });
      await prisma.organization.create({
        data: { id, name: "Signal Org", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Signal Space", isDefault: true },
      });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });

      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Chief", color: "amber" },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId: id,
          userId: id,
          scope: "dedicated",
          scopeKey: bot.id,
          homeKey: bot.id,
          kind: "docker",
          state: "running",
          providerRef: "container-live-1",
          controlHolder: "none",
        },
      });
      await prisma.bot.update({ where: { id: bot.id }, data: { computerId: computer.id } });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });

      const serverId = await ensureCloudServer(
        prisma,
        {
          spaceId: id,
          userId: id,
          botId: bot.id,
          operationId: "setup",
          traceId: "setup",
          signal: new AbortController().signal,
        },
        computer.id,
      );
      expect(serverId).toBe(cloudIdentity(bot.id, computer.id).id);

      const enqueuedJobs: BackgroundJob[] = [];
      const jobs: JobPublisher = {
        enqueue: vi.fn(async (job: BackgroundJob) => {
          enqueuedJobs.push(job);
        }),
        cancel: async () => undefined,
        close: async () => undefined,
      };
      const events = createThreadEvents(prisma);

      const registration = await recordT3ThreadBinding(
        { prisma, jobs, events },
        {
          spaceId: id,
          userId: id,
          botId: bot.id,
          threadId: thread.id,
          serverId: serverId!,
          toolName: "t3_thread_launch",
          args: { title: "PulseOps M1-M4" },
          result: {
            threadId: "mcp:live-1",
            environmentId: "env-live-1",
            runId: "run-live-1",
            status: "running",
          },
        },
      );
      const bindingId = registration?.id;
      expect(bindingId).toBeTruthy();
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId! },
        data: { nextCheckAt: null },
      });

      // Step 1: pollT3Thread observes a mid-flight git commit and enqueues a real bot_signals row.
      await pollT3Thread(
        {
          prisma,
          jobs,
          events,
          readThread: async () => ({
            ok: true,
            data: {
              thread: {
                threadId: "mcp:live-1",
                title: "PulseOps M1-M4",
                status: "running",
                activeRunId: "run-live-1",
                latestRunId: "run-live-1",
                pendingRequestCount: 0,
              },
              recentRuns: [
                { runId: "run-live-1", status: "running", startedAt: new Date().toISOString() },
              ],
              items: [
                { position: 1, type: "user_message", createdBy: "user", text: "Build M1-M4" },
                { position: 2, type: "file_change", title: "src/probe.mjs" },
                {
                  position: 3,
                  type: "command_execution",
                  title: 'git commit -m "feat: M1 probe engine"',
                  status: "completed",
                  text: "[main 7e0d4b8] feat: M1 probe engine",
                },
              ],
              hasMore: false,
            },
          }),
        },
        bindingId!,
      );

      const storedSignals = await prisma.botSignal.findMany({ where: { botId: bot.id } });
      expect(storedSignals).toHaveLength(1);
      expect(storedSignals[0]).toMatchObject({
        source: "t3",
        trusted: false,
        status: "pending",
        dedupeKey: t3ProgressDedupeKey("run-live-1", "commit", 3),
      });

      // Step 2: Drain the real signal into a SIGNAL_POOL_TRIGGER run during UTC active hours.
      const drain = await processSignalPoolDrain(
        { prisma, jobs },
        { botId: bot.id, spaceId: id, userId: id },
        { now: new Date("2026-12-22T14:00:00.000Z"), batchId: `batch-${id}` },
      );
      if (drain.action !== "enqueued") throw new Error("expected enqueued");

      const runRow = await prisma.run.findUniqueOrThrow({ where: { id: drain.runId } });
      expect(runRow.trigger).toBe(SIGNAL_POOL_TRIGGER);

      // Step 3: Execute the real SIGNAL_POOL_TRIGGER run with a real McpConnector.
      const { sandbox, calledTools, provisionCalls } = makeCloudT3Sandbox();
      const mcp = new McpConnector(prisma, noopSecrets, {
        cloud: { sandbox, mode: "full-access" },
      });

      let runtimeRan = false;
      let offeredToolNames: string[] = [];
      let observedSystemPrompt = "";
      let allowedReadResult: unknown;
      let blockedWrongEnvResult: unknown;
      let blockedReadResult: unknown;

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
          runtimeRan = true;
          offeredToolNames = request.tools.map((t) => t.name);
          observedSystemPrompt = request.instructions ?? "";
          const readTool = request.tools.find((t) => t.name.endsWith("__t3_thread_read"));
          expect(readTool).toBeDefined();
          // Omitting optional environmentId auto-fills the bound thread's DB environmentId.
          allowedReadResult = await request.executeTool!(
            readTool!.name,
            { threadId: "mcp:live-1" },
            "exec-1",
            readTool!.route,
          );
          // Explicitly passing a mismatched environmentId must never be overwritten.
          blockedWrongEnvResult = await request.executeTool!(
            readTool!.name,
            { threadId: "mcp:live-1", environmentId: "env-wrong" },
            "exec-2",
            readTool!.route,
          );
          blockedReadResult = await request.executeTool!(
            readTool!.name,
            { threadId: "mcp:injected-other" },
            "exec-3",
            readTool!.route,
          );
          yield {
            type: "done",
            text: "PulseOps M1 已提交 (7e0d4b8)，已通过 t3_thread_read 核实单测 74/74 通过。",
          };
        },
        abort: async () => undefined,
      };

      const executor = createRunExecutor({
        prisma,
        events,
        jobs,
        runtime,
        sandbox,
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

      await executor.continueRun(drain.runId, "worker-test");
      await mcp.close();

      expect(runtimeRan).toBe(true);
      // Only read-only t3_thread_read was offered — never t3_thread_send or t3_thread_launch.
      expect(offeredToolNames.some((n) => n.endsWith("__t3_thread_read"))).toBe(true);
      expect(offeredToolNames.some((n) => n.endsWith("__t3_thread_send"))).toBe(false);
      expect(offeredToolNames.some((n) => n.endsWith("__t3_thread_launch"))).toBe(false);
      expect(observedSystemPrompt).toContain("mcp:live-1");

      // Bound thread read succeeded cleanly without approval pause; wrong env & injected thread were blocked.
      expect(JSON.stringify(allowedReadResult)).toContain("74/74 passed");
      expect(JSON.stringify(blockedWrongEnvResult)).toContain("error");
      expect(JSON.stringify(blockedReadResult)).toContain("error");
      expect(calledTools).toEqual([
        { name: "t3_thread_read", args: { threadId: "mcp:live-1", environmentId: "env-live-1" } },
      ]);
      expect(provisionCalls).toHaveLength(0);

      // Final bot message was persisted cleanly.
      const botMessages = await prisma.message.findMany({
        where: { threadId: thread.id, role: "bot" },
        orderBy: { seq: "asc" },
      });
      expect(botMessages.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(botMessages.at(-1)?.blocks)).toContain("74/74");

      // Step 4: When the dedicated computer is stopped, signal_pool must NOT cold-boot it or expose Cloud T3 tools.
      await prisma.computer.update({ where: { id: computer.id }, data: { state: "stopped" } });
      await prisma.botSignal.create({
        data: {
          spaceId: id,
          userId: id,
          botId: bot.id,
          source: "email",
          dedupeKey: `stopped-${id}`,
          trusted: false,
          title: "Unrelated newsletter",
          summary: "Noise while computer is stopped",
          metadata: {},
          status: "pending",
        },
      });

      const drainStopped = await processSignalPoolDrain(
        { prisma, jobs },
        { botId: bot.id, spaceId: id, userId: id },
        { now: new Date("2026-12-22T14:05:00.000Z"), batchId: `batch-stopped-${id}` },
      );
      if (drainStopped.action !== "enqueued") throw new Error("expected enqueued");

      const { sandbox: stoppedSandbox, provisionCalls: stoppedProvisionCalls } =
        makeCloudT3Sandbox();
      const stoppedMcp = new McpConnector(prisma, noopSecrets, {
        cloud: { sandbox: stoppedSandbox, mode: "full-access" },
      });
      let stoppedRuntimeRan = false;
      let stoppedTools: string[] = [];
      const stoppedRuntime: AgentRuntime = {
        describe: () => ({
          id: "scripted-verify-stopped",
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
          stoppedRuntimeRan = true;
          stoppedTools = request.tools.map((t) => t.name);
          yield { type: "done", text: "NO_RESPONSE" };
        },
        abort: async () => undefined,
      };
      const stoppedExecutor = createRunExecutor({
        prisma,
        events,
        jobs,
        runtime: stoppedRuntime,
        sandbox: stoppedSandbox,
        browser: new FakeBrowserProvider(),
        web: new KeylessHttpWebProvider(),
        memory: noopMemory,
        memoryProviders: { resolve: async () => null },
        home: noopHome,
        connector: stoppedMcp,
        secretStore: noopSecrets,
        secrets: [],
        cloudT3: { mode: "full-access" },
        processName: "test-worker",
        deploymentModelConfigured: true,
        deploymentModelKey: "test-key",
      });
      await stoppedExecutor.continueRun(drainStopped.runId, "worker-test");
      await stoppedMcp.close();

      expect(stoppedRuntimeRan).toBe(true);
      expect(stoppedProvisionCalls).toHaveLength(0);
      expect(stoppedTools.some((n) => n.endsWith("__t3_thread_read"))).toBe(false);
    });

    it("mounts dedicated Cloud T3 for owner-authored private routines and denies bot-created or native-event routines", async () => {
      const id = randomUUID();
      owners.push(id);

      await prisma.user.create({
        data: {
          id,
          name: "Routine Owner",
          email: `${id}@example.test`,
          emailVerified: true,
          timezone: "UTC",
        },
      });
      await prisma.organization.create({
        data: { id, name: "Routine Org", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Routine Space", isDefault: true },
      });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });

      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Chief", color: "amber" },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId: id,
          userId: id,
          scope: "dedicated",
          scopeKey: bot.id,
          homeKey: bot.id,
          kind: "docker",
          state: "running",
          providerRef: "container-routine-1",
          controlHolder: "none",
        },
      });
      await prisma.bot.update({ where: { id: bot.id }, data: { computerId: computer.id } });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });
      const ownerRoutine = await prisma.routine.create({
        data: {
          spaceId: id,
          userId: id,
          botId: bot.id,
          threadId: thread.id,
          name: "Hourly PulseOps T3",
          prompt: "Run hourly PulseOps coding milestone with Cloud T3.",
          authorizedInstructions: "Run hourly PulseOps coding milestone with Cloud T3.",
          crons: ["20 * * * *"],
          timezone: "UTC",
          active: true,
        },
      });

      const jobs: JobPublisher = {
        enqueue: vi.fn(async () => undefined),
        cancel: async () => undefined,
        close: async () => undefined,
      };
      const events = createThreadEvents(prisma);

      const executeRoutineRun = async (input: {
        routineInstructions: string | null;
        connectionIds?: string[];
        clientNonce?: string | null;
        launchIfAvailable?: boolean;
      }) => {
        const task = await prisma.task.create({
          data: {
            spaceId: id,
            userId: id,
            botId: bot.id,
            threadId: thread.id,
            prompt: "Run hourly PulseOps coding milestone with Cloud T3.",
            routineInstructions: input.routineInstructions,
            connectionIds: input.connectionIds ?? [],
            status: "queued",
          },
        });
        const run = await prisma.run.create({
          data: {
            spaceId: id,
            userId: id,
            botId: bot.id,
            threadId: thread.id,
            taskId: task.id,
            routineId: ownerRoutine.id,
            trigger: "routine",
            status: "queued",
            clientNonce: input.clientNonce ?? null,
          },
        });
        const { sandbox, calledTools } = makeCloudT3Sandbox();
        const mcp = new McpConnector(prisma, noopSecrets, {
          cloud: { sandbox, mode: "full-access" },
        });
        let offeredTools: string[] = [];
        let listResult: unknown;
        let launchResult: unknown;
        const runtime: AgentRuntime = {
          describe: () => ({
            id: "scripted-routine-t3",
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
            offeredTools = request.tools.map((tool) => tool.name);
            const listTool = offeredTools.find((name) => name.endsWith("__t3_project_list"));
            const launchTool = offeredTools.find((name) => name.endsWith("__t3_thread_launch"));
            if (listTool && request.executeTool) {
              listResult = await request.executeTool(listTool, {}, `${run.id}:list`);
            }
            if (input.launchIfAvailable && launchTool && request.executeTool) {
              launchResult = await request.executeTool(
                launchTool,
                {
                  projectId: "proj-pulseops",
                  title: "Hourly PulseOps milestone",
                  message: "Add edge-case tests and run npm test.",
                },
                `${run.id}:launch`,
              );
            }
            yield { type: "done", text: "Routine checked T3." };
          },
          abort: async () => undefined,
        };
        const executor = createRunExecutor({
          prisma,
          events,
          jobs,
          runtime,
          sandbox,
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
        await executor.continueRun(run.id, "worker-test");
        await mcp.close();
        const settled = await prisma.run.findUniqueOrThrow({
          where: { id: run.id },
          select: { status: true },
        });
        return {
          runId: run.id,
          status: settled.status,
          offeredTools,
          calledTools,
          listResult,
          launchResult,
        };
      };

      // 1. Owner-authored private routine mounts dedicated Cloud T3, reads projects, launches T3 with verbatim routineInstructions, and binds the thread.
      const launched = await executeRoutineRun({
        routineInstructions: ownerRoutine.authorizedInstructions,
        clientNonce: `routine-timer:${ownerRoutine.id}:2026-12-29T02:20:00.000Z`,
        launchIfAvailable: true,
      });
      expect(launched.status).toBe("completed");
      expect(launched.offeredTools.some((n) => n.endsWith("__t3_project_list"))).toBe(true);
      expect(launched.offeredTools.some((n) => n.endsWith("__t3_thread_launch"))).toBe(true);
      expect(launched.offeredTools).toContain("t3_project_inspect");
      expect(JSON.stringify(launched.listResult)).toContain("proj-pulseops");
      const launchCall = launched.calledTools.find((call) => call.name === "t3_thread_launch");
      expect(launchCall).toBeTruthy();
      expect(String(launchCall?.args.message)).toContain(
        "Run hourly PulseOps coding milestone with Cloud T3.",
      );
      const binding = await prisma.t3ThreadBinding.findFirst({
        where: { botId: bot.id, t3ThreadId: "mcp:routine-1" },
      });
      expect(binding?.status).toBe("running");

      // 2. An explicit owner deny rule on t3_thread_launch still blocks launches while keeping read-only inspection working.
      await prisma.actionApprovalRule.create({
        data: {
          spaceId: id,
          createdByUserId: id,
          effect: "deny",
          matchKind: "tool",
          matchValue: "t3_thread_launch",
        },
      });
      const blocked = await executeRoutineRun({
        routineInstructions: ownerRoutine.authorizedInstructions,
        clientNonce: `routine-test:${id}`,
        launchIfAvailable: true,
      });
      expect(JSON.stringify(blocked.listResult)).toContain("proj-pulseops");
      expect(blocked.calledTools.some((call) => call.name === "t3_thread_launch")).toBe(false);
      expect(JSON.stringify(blocked.launchResult)).toContain("blocked by an action rule");

      // 3. Bot-created routines (routineInstructions: null) and native-event routines MUST NOT mount Cloud T3.
      const botCreated = await executeRoutineRun({
        routineInstructions: null,
        clientNonce: `routine-timer:${ownerRoutine.id}:2026-12-29T03:20:00.000Z`,
        launchIfAvailable: true,
      });
      expect(botCreated.offeredTools.some((n) => n.includes("t3_"))).toBe(false);

      const nativeConn = await prisma.connection.create({
        data: {
          spaceId: id,
          userId: id,
          connectorId: "native",
          provider: "github",
          displayName: "GitHub Trigger",
          status: "connected",
        },
      });
      const nativeEvent = await executeRoutineRun({
        routineInstructions: ownerRoutine.authorizedInstructions,
        connectionIds: [nativeConn.id],
        clientNonce:
          "native-event:trig-1:1:0000000000000000000000000000000000000000000000000000000000000000",
        launchIfAvailable: true,
      });
      expect(nativeEvent.offeredTools.some((n) => n.includes("t3_"))).toBe(false);

      const nativeEventRetry = await executeRoutineRun({
        routineInstructions: ownerRoutine.authorizedInstructions,
        connectionIds: [nativeConn.id],
        clientNonce: null,
        launchIfAvailable: true,
      });
      expect(nativeEventRetry.offeredTools.some((n) => n.includes("t3_"))).toBe(false);
    });
  },
);
