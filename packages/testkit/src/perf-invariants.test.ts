import { randomUUID } from "node:crypto";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { PiAgentRuntime, selectBuiltinToolsForRun } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { renderBotDirectory } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIND_TOOL, partitionTools, USE_TOOL } from "../../adapters/src/builtin-tool-bridge.js";
import { compileRunContext } from "../../adapters/src/executor/context-compiler.js";
import { executeMemberTurn } from "../../adapters/src/executor/member-chat.js";
import { botRoleOf, runIdentityInstruction } from "../../adapters/src/executor/model-request.js";
import type { ExecutorDeps } from "../../adapters/src/executor.js";
import { formatHoldingContext } from "../../adapters/src/holding-context.js";
import {
  decideT3Wake,
  type T3BindingState,
  type T3Observation,
  t3WakeNonce,
} from "../../adapters/src/t3-thread-wake.js";
import { advanceToolCallLoopGuard, toolResultFingerprint } from "../../adapters/src/tool-loop.js";
import { startModelEmulator } from "./model-emulator.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function firstDiffOffset(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : len;
}

const ownerChatTools = selectBuiltinToolsForRun({
  ticketBoardEnabled: false,
  workPoolEnabled: false,
  workPoolMessageReport: false,
  historyRetrievalEnabled: true,
  toolResultHistoryEnabled: true,
  graphicalToolsAllowed: false,
  pageBrowserAllowed: true,
  groupId: null,
  trigger: "user",
  semanticMemoryEnabled: false,
  semanticMemoryForgets: false,
  cloudAgentEnabled: false,
  messagingChannelRun: false,
  voiceCall: false,
  appConnectionsEnabled: true,
  t3ConnectionEnabled: true,
});

function buildOwnerCompiledContext(opts: {
  teammates: Array<{ id: string; name: string; title: string; description: string; load: number }>;
  holdings: Array<{
    id: string;
    title: string;
    status: string;
    kind: string;
    notes: string;
    nextWakeAt: Date | null;
    wakeNote: string;
    attentionAt: Date | null;
    updatedAt: Date;
  }>;
}) {
  const botDirectory = renderBotDirectory(opts.teammates);
  return compileRunContext({
    stable: {
      role: botRoleOf("general"),
      silentReplyAllowed: false,
      botInstructions: runIdentityInstruction(
        {
          name: "Alpha",
          title: "Alpha",
          description: "Lead bot",
          instructions: "Be concise.",
        },
        "user",
      ),
      groupContext: undefined,
      messagingContext: undefined,
      redactedMemoryContext: "## Bot memory (MEMORY.md)\n# Alpha\n- Prefers short answers",
      hasHistoricalContext: false,
      historyRetrievalEnabled: true,
      crossChatHistory: true,
      computerInstruction: "You have a persistent computer filesystem and shell.",
      workspaceInstruction: "Workspace files persist.",
      agentEnvironmentInstruction: undefined,
      pluginLine: "No plugins are connected yet.",
      agentSkillsLine: undefined,
      taughtSkillsLine: undefined,
      websiteAccessInstruction: "Space setting “Allow access to all websites” is off.",
      replyGuidance: undefined,
    },
    volatile: {
      botDirectory,
      redactedScratchpadContext: formatHoldingContext(opts.holdings, {
        now: new Date("2026-12-18T06:00:00.000Z"),
        timeZone: "Asia/Shanghai",
      }),
    },
  });
}

describe("M1–M6 Architectural Invariant Suite (Offline)", () => {
  // -------------------------------------------------------------------------
  // M1: Dynamic Perturbation Prefix Stability (Layer 1: ContextCompiler)
  // -------------------------------------------------------------------------
  describe("M1: Dynamic perturbation cache-prefix stability", () => {
    const baseHoldings = [
      {
        id: "h-1",
        title: "Track CI migration",
        status: "open",
        kind: "held",
        notes: "Waiting on review",
        nextWakeAt: null,
        wakeNote: "",
        attentionAt: null,
        updatedAt: new Date("2026-12-18T00:00:00.000Z"),
      },
    ];

    it("M1.1: teammate load flip (0 -> 1) should NOT mutate systemPrompt prefix", () => {
      const cIdle = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 0 },
        ],
        holdings: baseHoldings,
      });
      const cBusy = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 1 },
        ],
        holdings: baseHoldings,
      });
      const diffAt = firstDiffOffset(cIdle.instructions, cBusy.instructions);
      console.log(
        `[M1.1] bot.load 0->1: totalChars=${cIdle.instructions.length}, diffAt=${diffAt}`,
      );
      expect(cBusy.instructions).toBe(cIdle.instructions);
      expect(cBusy.volatileContext).toContain("in progress: 1");
    });

    it("M1.2: adding an unrelated bot in Space should NOT mutate systemPrompt prefix", () => {
      const cBefore = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 0 },
        ],
        holdings: baseHoldings,
      });
      const cAfter = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 0 },
          { id: "b3", name: "NewBotC", title: "NewBotC", description: "Brand new bot", load: 0 },
        ],
        holdings: baseHoldings,
      });
      const diffAt = firstDiffOffset(cBefore.instructions, cAfter.instructions);
      console.log(
        `[M1.2] add sibling bot: totalChars=${cBefore.instructions.length}, diffAt=${diffAt}`,
      );
      expect(cAfter.instructions).toBe(cBefore.instructions);
      expect(cAfter.volatileContext).toContain("NewBotC");
    });

    it("M1.3: updating a Holding note should NOT mutate systemPrompt prefix", () => {
      const cBefore = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 0 },
        ],
        holdings: baseHoldings,
      });
      const cAfter = buildOwnerCompiledContext({
        teammates: [
          { id: "b2", name: "WorkerB", title: "WorkerB", description: "Helper bot", load: 0 },
        ],
        holdings: [{ ...baseHoldings[0]!, notes: "Review approved, deploying now" }],
      });
      const diffAt = firstDiffOffset(cBefore.instructions, cAfter.instructions);
      console.log(
        `[M1.3] holding note update: totalChars=${cBefore.instructions.length}, diffAt=${diffAt}`,
      );
      expect(cAfter.instructions).toBe(cBefore.instructions);
      expect(cAfter.volatileContext).toContain("Review approved, deploying now");
    });
  });

  // -------------------------------------------------------------------------
  // M5: Async External Executor / T3 Wait-Set & Non-Polling Yield
  // -------------------------------------------------------------------------
  describe("M5: T3 async wait-set decision & non-polling handoff", () => {
    it("M5.1: T3 wake state machine deduplicates completion events and wakes exactly once on terminal transition", () => {
      const baseBinding: T3BindingState = {
        runId: "t3-run-1",
        status: "running",
        title: "Build report",
        terminalRunId: null,
        pendingKey: null,
        watching: true,
      };
      const runningObs: T3Observation = {
        source: "read",
        title: "Build report",
        status: "running",
        latestRunId: "t3-run-1",
        activeRunId: "t3-run-1",
        pending: null,
        latestMessage: null,
      };
      const stillRunning = decideT3Wake(baseBinding, runningObs);
      expect(stillRunning.wake).toBeNull();

      const completedObs: T3Observation = {
        source: "read",
        title: "Build report",
        status: "completed",
        latestRunId: "t3-run-1",
        activeRunId: null,
        pending: null,
        latestMessage: { role: "assistant", text: "Done: 42 rows matched." },
      };
      const firstWake = decideT3Wake(baseBinding, completedObs);
      expect(firstWake.wake?.reason).toBe("terminal");
      expect(firstWake.wake?.key).toBe("terminal:t3-run-1");

      // Duplicate observation of the same terminal run must NOT produce a second wake
      const duplicateWake = decideT3Wake(
        {
          ...baseBinding,
          ...firstWake.patch,
        },
        completedObs,
      );
      expect(duplicateWake.wake).toBeNull();
      expect(t3WakeNonce("bind-1", firstWake.wake!.key)).toBe("t3-wake:bind-1:terminal:t3-run-1");
      console.log(
        `[M5.1] T3 wait-set state machine: running->no-wake, completed->1 wake (${firstWake.wake?.key}), dup->suppressed, settledWatching=${duplicateWake.patch.watching}`,
      );
    });

    it("M5.2: Pi runtime yields in 2 LLM calls on T3 launch without polling loop and keeps wire tools stable", async () => {
      const t3LaunchTool: ConnectorTool = {
        name: "mcp__t3__t3_thread_launch",
        description: "Launch an async T3 coding session.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            title: { type: "string" },
            message: { type: "string" },
          },
          required: ["projectId", "message"],
        },
      };
      const t3ReadTool: ConnectorTool = {
        name: "mcp__t3__t3_thread_read",
        description: "Read a T3 session status.",
        inputSchema: {
          type: "object",
          properties: { threadId: { type: "string" } },
          required: ["threadId"],
        },
        readOnly: true,
      };
      const emulator = await startModelEmulator({
        steps: [
          {
            expect: () => {},
            response: {
              type: "tool",
              id: "t3-c1",
              name: "mcp__t3__t3_thread_launch",
              arguments: { projectId: "proj-1", title: "Import check", message: "Verify counts" },
            },
          },
          {
            expect: () => {},
            response: {
              type: "text",
              text: "已派发 T3 任务，完成后会自动回报。",
            },
          },
        ],
      });
      cleanups.push(() => emulator.close());

      const executed: string[] = [];
      const runtime = new PiAgentRuntime();
      for await (const _ of runtime.run(
        {
          botId: "b1",
          threadId: "t1",
          runId: randomUUID(),
          prompt: "Run the import report in T3.",
          instructions: "Launch T3 and yield; do not poll.",
          history: [],
          tools: [...ownerChatTools, t3LaunchTool, t3ReadTool],
          model: emulator.model,
          executeTool: async (name) => {
            executed.push(name);
            return { threadId: "mcp:t3-123", runId: "t3-run-1", status: "running" };
          },
        },
        {
          spaceId: "s1",
          userId: "u1",
          botId: "b1",
          operationId: "m5-op",
          traceId: "m5-tr",
          signal: new AbortController().signal,
        },
      )) {
        // drain
      }
      emulator.assertComplete();
      expect(executed).toEqual(["mcp__t3__t3_thread_launch"]);
      expect(emulator.requests).toHaveLength(2);
      expect(JSON.stringify(emulator.requests[0]?.tools)).toBe(
        JSON.stringify(emulator.requests[1]?.tools),
      );
      console.log(
        `[M5.2] T3 launch yield: llmCalls=${emulator.requests.length}, toolsCalled=${executed.join(",")}, wireToolsIdentical=true`,
      );
    });
  });

  // -------------------------------------------------------------------------
  // M6a: 150-Tool Scale Stress (Layer 3: Unified ToolRegistry)
  // -------------------------------------------------------------------------
  describe("M6a: 150 external tools scale stress & dual meta-tool overhead", () => {
    function make150McpTools(): ConnectorTool[] {
      const servers = [
        "github",
        "slack",
        "linear",
        "notion",
        "jira",
        "sentry",
        "datadog",
        "stripe",
        "postgres",
        "cloudflare",
      ];
      const verbs = [
        "list",
        "get",
        "create",
        "update",
        "delete",
        "search",
        "export",
        "sync",
        "archive",
        "comment",
        "assign",
        "label",
        "status",
        "metrics",
        "audit",
      ];
      const out: ConnectorTool[] = [];
      for (const server of servers) {
        for (const verb of verbs) {
          out.push({
            name: `mcp__${server}__${verb}_item`,
            description: `${verb} records in ${server} workspace for operational workflows.`,
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: `Target ${server} item identifier` },
                filter: { type: "string", description: "Optional filter expression" },
                limit: { type: "integer", description: "Maximum results to return" },
              },
              required: ["id"],
            },
            readOnly: verb === "list" || verb === "get" || verb === "search" || verb === "metrics",
            route: { connectorId: "mcp", toolName: `${verb}_item`, resourceId: `srv-${server}` },
          });
        }
      }
      return out;
    }

    it("M6a.1: keeps wire schema compact and exposes only 2 unified meta-tools (find_tool + use_tool) at 150 MCP tools", () => {
      const mcp150 = make150McpTools();
      expect(mcp150).toHaveLength(150);

      const { listed: allWireTools, deferred } = partitionTools(
        [...ownerChatTools, ...mcp150],
        false,
      );

      const wireBytes = Buffer.byteLength(
        JSON.stringify(
          allWireTools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        ),
      );
      const raw150Bytes = Buffer.byteLength(
        JSON.stringify(
          mcp150.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        ),
      );

      const metaTools = allWireTools
        .map((t) => t.name)
        .filter(
          (n) =>
            n === FIND_TOOL ||
            n === USE_TOOL ||
            n.includes("_search_tools") ||
            n.includes("_load_tool") ||
            n.includes("_execute_tool"),
        );

      console.log(
        `[M6a.1] 150 MCP tools unified: raw150Bytes=${raw150Bytes}, wireTools=${allWireTools.length}, deferred=${deferred.length}, wireBytes=${wireBytes} (~${Math.round(wireBytes / 4)} tok), metaTools=${JSON.stringify(metaTools)}`,
      );

      // Invariant 1: wire payload stays strictly under 18KB even at 150 tools (18 core + L0 domain cards)
      expect(wireBytes).toBeLessThan(18_000);
      // Invariant 1b (L0 Capability Map): exposes semantic domain cards instead of opaque count-only black box
      const findToolDef = allWireTools.find((t) => t.name === FIND_TOOL)!;
      expect(findToolDef.description).toContain("stripe (15):");
      // Invariant 2 (Layer 3): unified ToolRegistry exposes at most 2 meta-tools (find_tool + use_tool)
      expect(metaTools.length).toBeLessThanOrEqual(2);
      expect(deferred.length).toBeGreaterThanOrEqual(150);
    });

    it("M6a.2: calling 1 target tool out of 150 via unified find_tool -> use_tool takes <= 2 tool calls and keeps wire tools byte-identical", async () => {
      const mcp150 = make150McpTools();

      const emulator = await startModelEmulator({
        steps: [
          {
            expect: () => {},
            response: {
              type: "tool",
              id: "c1",
              name: FIND_TOOL,
              arguments: { query: "stripe audit" },
            },
          },
          {
            expect: () => {},
            response: {
              type: "tool",
              id: "c2",
              name: USE_TOOL,
              arguments: { name: "mcp__stripe__audit_item", arguments: { id: "acct_123" } },
            },
          },
          {
            expect: () => {},
            response: { type: "text", text: "Stripe audit fetched." },
          },
        ],
      });
      cleanups.push(() => emulator.close());

      const executedExternal: string[] = [];
      const runtime = new PiAgentRuntime();
      for await (const _ of runtime.run(
        {
          botId: "b1",
          threadId: "t1",
          runId: randomUUID(),
          prompt: "Audit stripe acct_123",
          instructions: "Use connected tools.",
          history: [],
          tools: [...ownerChatTools, ...mcp150],
          model: emulator.model,
          executeTool: async (name, args) => {
            executedExternal.push(name);
            return { ok: true, name, id: args.id, audit: "clean" };
          },
        },
        {
          spaceId: "s1",
          userId: "u1",
          botId: "b1",
          operationId: "m6a-op",
          traceId: "m6a-tr",
          signal: new AbortController().signal,
        },
      )) {
        // drain
      }
      emulator.assertComplete();
      const t0 = JSON.stringify(emulator.requests[0]?.tools);
      const wireStable = emulator.requests.every((r) => JSON.stringify(r.tools) === t0);
      const toolCallsMade = emulator.requests.length - 1;
      console.log(
        `[M6a.2] 150-tool unified find_tool->use_tool: executed=${executedExternal.join(",")}, toolCallTurns=${toolCallsMade}, llmTurns=${emulator.requests.length}, wireToolsStable=${wireStable}`,
      );
      expect(wireStable).toBe(true);
      expect(executedExternal).toEqual(["mcp__stripe__audit_item"]);
      expect(toolCallsMade).toBeLessThanOrEqual(2);
    });
  });

  // -------------------------------------------------------------------------
  // M6b: Variable-Argument Read-Only Loop Guard Stress (Layer 3)
  // -------------------------------------------------------------------------
  describe("M6b: Query-variant fruitless search loop guard", () => {
    it("M6b.1: trips loop guard within <= 6 empty search_history calls even when query wording varies", () => {
      const queries = [
        "生产域名",
        "域名",
        "prod domain",
        "production domain",
        "api domain",
        "内部域名",
        "线上地址",
        "service url",
        "hostname",
        "endpoint",
        "生产环境",
        "domain",
      ];
      let streak: { key: string; count: number } = { key: "", count: 0 };
      let trippedAt = -1;
      for (let i = 0; i < queries.length; i += 1) {
        const prevFp =
          i === 0
            ? undefined
            : toolResultFingerprint({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ query: queries[i - 1], matches: [] }),
                  },
                ],
              });
        const res = advanceToolCallLoopGuard(
          streak,
          "search_history",
          { query: queries[i] },
          prevFp,
          i + 1,
        );
        streak = res.streak;
        if (res.stuck) {
          trippedAt = i + 1;
          break;
        }
      }
      console.log(
        `[M6b.1] 12 varied empty search_history calls: trippedAt=${trippedAt} (final streak=${JSON.stringify(streak)})`,
      );
      expect(trippedAt).toBeGreaterThan(0);
      expect(trippedAt).toBeLessThanOrEqual(6);
    });
  });

  // -------------------------------------------------------------------------
  // M6c: #505 Member Private Chat Cache Stability & Isolation
  // -------------------------------------------------------------------------
  describe("M6c: #505 Member Private Chat cache stability & tool isolation", () => {
    it("M6c.1: limits tools to private chat actions, revokes on grant drop, and keeps the system prompt stable across turns", async () => {
      const emulator = await startModelEmulator({
        steps: [
          { expect: () => {}, response: { type: "text", text: "你好，我是共享助手机器人。" } },
          { expect: () => {}, response: { type: "text", text: "好的，已收到第二轮问题。" } },
        ],
      });
      cleanups.push(() => emulator.close());

      const runtime = new PiAgentRuntime();
      let grantActive = true;
      const runMemberTurn = async (
        turnIdx: number,
        priorMessages: Array<{ role: string; blocks: MessageBlock[] }>,
        userText: string,
      ) => {
        const deps = {
          secrets: [],
          prisma: {
            thread: {
              findFirst: async () => (grantActive ? { memberBotId: "shared-bot-1" } : null),
            },
            bot: {
              findFirstOrThrow: async () => ({
                name: "SharedSupport",
                title: "SharedSupport",
                role: "general",
                description: "Answers member questions.",
                instructions: "Be concise and helpful.",
                disabledBuiltinTools: [],
              }),
            },
            message: {
              findFirstOrThrow: async () => ({
                seq: priorMessages.length,
                blocks: [{ kind: "text", text: userText }],
              }),
              findMany: async () => [...priorMessages].reverse(),
            },
            artifact: {
              findFirstOrThrow: async () => ({ storageKey: "k1", size: 4 }),
              findMany: async () => [],
            },
            usageRecord: { createMany: async () => ({ count: 0 }), create: async () => ({}) },
          },
          artifacts: { get: async () => Buffer.from("note") },
          memory: {
            read: async () => ({
              documents: [
                { path: "MEMORY.md", content: "# SharedSupport\n- Policy v1", revision: 1 },
              ],
            }),
            commit: async () => ({ revision: 2 }),
          },
          runtime,
        } as unknown as ExecutorDeps;

        return executeMemberTurn(
          deps,
          {
            id: `member-run-${turnIdx}`,
            userId: "member-user-2",
            spaceId: "space-1",
            botId: "shared-bot-1",
            threadId: "private-thread-1",
            sourceMessageId: `msg-${turnIdx}`,
            memberGrant: "grant-token-1",
          },
          async () => emulator.model,
          { owner: "worker", fence: 1 },
          new AbortController().signal,
          { beforeDispatch: async () => true, onWork: vi.fn(), registerScreen: vi.fn() },
        );
      };

      await runMemberTurn(1, [], "第一轮：你好");
      await runMemberTurn(
        2,
        [
          { role: "user", blocks: [{ kind: "text", text: "第一轮：你好" }] },
          { role: "bot", blocks: [{ kind: "text", text: "你好，我是共享助手机器人。" }] },
        ],
        "第二轮：继续",
      );
      emulator.assertComplete();

      const [req1, req2] = emulator.requests;
      const sys1 = String(req1?.messages[0]?.content ?? "");
      const sys2 = String(req2?.messages[0]?.content ?? "");
      const diffAt = firstDiffOffset(sys1, sys2);
      const toolNames = (req1?.tools ?? []).map((t) => t.function.name).sort();
      const wireBytes = Buffer.byteLength(JSON.stringify(req1?.tools ?? []));

      console.log(
        `[M6c.1] Member chat: tools=${JSON.stringify(toolNames)} (${wireBytes}B), sys1Chars=${sys1.length}, sys2Chars=${sys2.length}, diffAt=${diffAt}`,
      );

      expect(toolNames).toEqual(["read_file", "remember", "suggest_team_learning"]);
      expect(req2?.tools).toEqual(req1?.tools);

      // Revoked grant must immediately throw IsolationError
      grantActive = false;
      await expect(runMemberTurn(3, [], "第三轮：权限撤销后")).rejects.toThrow(IsolationError);

      // Cache stability invariant: Turn 1 -> Turn 2 systemPrompt should be byte-identical!
      expect(sys2).toBe(sys1);
    });
  });
});
