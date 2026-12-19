import { randomUUID } from "node:crypto";
import { PiAgentRuntime, selectBuiltinToolsForRun } from "@rakazo/adapters";
import { renderBotDirectory } from "@rakazo/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  FIND_TOOL,
  findTools,
  partitionTools,
  USE_TOOL,
} from "../../adapters/src/builtin-tool-bridge.js";
import {
  botRoleOf,
  runIdentityInstruction,
  userTurnInstructions,
} from "../../adapters/src/executor/model-request.js";
import { formatHoldingContext } from "../../adapters/src/holding-context.js";
import { advanceToolCallLoopGuard, toolResultFingerprint } from "../../adapters/src/tool-loop.js";
import { startModelEmulator } from "./model-emulator.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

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

describe("Track-1 performance, prompt-cache, and tool-tier guards", () => {
  it("Guard 1: keeps systemPrompt and tools byte-identical across separate runs (no volatile clock in prefix)", async () => {
    const holdingItems = [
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

    const buildInstructions = (now: Date) =>
      userTurnInstructions({
        role: botRoleOf("general"),
        silentReplyAllowed: false,
        botInstructions: runIdentityInstruction(
          {
            name: "CacheGuardBot",
            title: "CacheGuardBot",
            description: "Guard bot",
            instructions: "Be concise.",
          },
          "user",
        ),
        groupContext: undefined,
        messagingContext: undefined,
        redactedMemoryContext: "## Bot memory (MEMORY.md)\n# CacheGuardBot",
        redactedScratchpadContext: formatHoldingContext(holdingItems, {
          now,
          timeZone: "Asia/Shanghai",
        }),
        hasHistoricalContext: false,
        historyRetrievalEnabled: true,
        crossChatHistory: true,
        computerInstruction: "You have a persistent computer filesystem and shell.",
        workspaceInstruction: "Workspace files persist.",
        agentEnvironmentInstruction: undefined,
        botDirectory: undefined,
        pluginLine: "No plugins are connected yet.",
        agentSkillsLine: undefined,
        taughtSkillsLine: undefined,
        websiteAccessInstruction: "Space setting “Allow access to all websites” is off.",
        replyGuidance: undefined,
      })
        .filter((s): s is string => Boolean(s))
        .join("\n\n");

    const emulator = await startModelEmulator({
      steps: [
        { expect: () => {}, response: { type: "text", text: "2" } },
        { expect: () => {}, response: { type: "text", text: "4" } },
      ],
    });
    cleanups.push(() => emulator.close());

    const runtime = new PiAgentRuntime();
    const ctx = {
      spaceId: "s1",
      userId: "u1",
      botId: "b1",
      operationId: "op1",
      traceId: "tr1",
      signal: new AbortController().signal,
    };

    for await (const _ of runtime.run(
      {
        botId: "b1",
        threadId: "t1",
        runId: randomUUID(),
        prompt: "1+1?\n\nCurrent time: 2026-12-18 14:00:00 +08:00",
        instructions: buildInstructions(new Date("2026-12-18T06:00:00.000Z")),
        history: [{ id: "m1", role: "user", content: 'Owner (verified): "1+1?"' }],
        tools: ownerChatTools,
        model: emulator.model,
      },
      ctx,
    )) {
      // drain
    }

    for await (const _ of runtime.run(
      {
        botId: "b1",
        threadId: "t1",
        runId: randomUUID(),
        prompt: "+2?\n\nCurrent time: 2026-12-18 14:00:05 +08:00",
        instructions: buildInstructions(new Date("2026-12-18T06:00:05.123Z")),
        history: [
          { id: "m1", role: "user", content: 'Owner (verified): "1+1?"' },
          { id: "m2", role: "assistant", content: "2" },
          { id: "m3", role: "user", content: 'Owner (verified): "+2?"' },
        ],
        tools: ownerChatTools,
        model: emulator.model,
      },
      ctx,
    )) {
      // drain
    }

    emulator.assertComplete();
    const [req1, req2] = emulator.requests;
    expect(req1?.messages[0]?.content).toBe(req2?.messages[0]?.content);
    expect(JSON.stringify(req1?.tools)).toBe(JSON.stringify(req2?.tools));
  });

  it("Guard 2: omits untouched empty default Standing duties from system prompt", () => {
    const emptyStanding = [
      {
        id: "standing-default",
        title: "Standing duties",
        status: "open",
        kind: "standing",
        notes: "",
        nextWakeAt: null,
        wakeNote: "",
        attentionAt: null,
        updatedAt: new Date("2026-12-18T00:00:00.000Z"),
      },
    ];
    expect(
      formatHoldingContext(emptyStanding, { now: new Date("2026-12-18T06:00:00.000Z") }),
    ).toBeUndefined();
  });

  it("Guard 3: keeps hot wire tools slim (<= 18KB), puts file/shell/history/takeover in hot set, defers heavy low-freq tools with batch lookup", () => {
    const { listed, deferred } = partitionTools(ownerChatTools, false);
    const listedNames = new Set(listed.map((t) => t.name));
    const deferredNames = new Set(deferred.map((t) => t.name));

    // Everyday lightweight + interactive pause/history tools stay directly callable
    for (const hot of [
      "read_file",
      "write_file",
      "list_files",
      "shell",
      "remember",
      "ask_user",
      "request_takeover",
      "message_bot",
      "search_history",
      "read_history",
      "web_search",
      "web_fetch",
      FIND_TOOL,
      USE_TOOL,
    ]) {
      expect(listedNames.has(hot)).toBe(true);
    }

    // Heavy low-frequency schemas move behind find_tool's cached Name Index
    for (const cold of [
      "holding_list",
      "holding_add",
      "holding_close",
      "browser_navigate",
      "browser_snapshot",
      "browser_act",
      "connect_app",
      "notify_owner",
      "update_preferences",
    ]) {
      expect(deferredNames.has(cold)).toBe(true);
      expect(listedNames.has(cold)).toBe(false);
    }

    const wireBytes = Buffer.byteLength(
      JSON.stringify(
        listed.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      ),
    );
    expect(wireBytes).toBeLessThanOrEqual(18_000);

    // Batch lookup returns multiple schemas in 1 turn
    const batch = findTools(deferred, {
      names: ["holding_add", "holding_list", "browser_navigate", "connect_app"],
    });
    expect(batch.tools.map((t) => t.name).sort()).toEqual([
      "browser_navigate",
      "connect_app",
      "holding_add",
      "holding_list",
    ]);
  });

  it("Guard 4: never mutates wire tools[] mid-run when find_tool -> use_tool executes", async () => {
    const emulator = await startModelEmulator({
      steps: [
        {
          expect: () => {},
          response: {
            type: "tool",
            id: "c1",
            name: FIND_TOOL,
            arguments: { names: ["holding_list"] },
          },
        },
        {
          expect: () => {},
          response: {
            type: "tool",
            id: "c2",
            name: USE_TOOL,
            arguments: { name: "holding_list", arguments: {} },
          },
        },
        {
          expect: () => {},
          response: { type: "text", text: "Checked." },
        },
      ],
    });
    cleanups.push(() => emulator.close());

    const runtime = new PiAgentRuntime();
    for await (const _ of runtime.run(
      {
        botId: "b1",
        threadId: "t1",
        runId: randomUUID(),
        prompt: "Check holdings",
        instructions: "Be concise.",
        history: [],
        tools: ownerChatTools,
        model: emulator.model,
        executeTool: async (name) => {
          expect(name).toBe("holding_list");
          return { items: [] };
        },
      },
      {
        spaceId: "s1",
        userId: "u1",
        botId: "b1",
        operationId: "op2",
        traceId: "tr2",
        signal: new AbortController().signal,
      },
    )) {
      // drain
    }

    emulator.assertComplete();
    expect(emulator.requests).toHaveLength(3);
    const t0 = JSON.stringify(emulator.requests[0]?.tools);
    expect(JSON.stringify(emulator.requests[1]?.tools)).toBe(t0);
    expect(JSON.stringify(emulator.requests[2]?.tools)).toBe(t0);
  });

  it("Guard 5: compacts large bot directories (>8 bots) and preserves 6-failure identical loop guard", () => {
    const bots = Array.from({ length: 15 }, (_, i) => ({
      id: `bot_${i}`,
      name: `Worker-${i}`,
      title: `Worker ${i}`,
      description: `Long verbose description that should be omitted in compact roster ${"x".repeat(120)}`,
      role: "general",
    }));
    const directory = renderBotDirectory(bots) ?? "";
    expect(directory).toContain("Worker-0");
    expect(directory).toContain("Worker-14");
    expect(directory.length).toBeLessThan(5_600);

    const errFp = toolResultFingerprint(undefined, new Error("ENOENT"));
    let streak: { key?: string; count: number } = { count: 0 };
    let stoppedAt: number | undefined;
    for (let call = 1; call <= 10; call++) {
      const res = advanceToolCallLoopGuard(
        streak,
        "read_file",
        { path: "/missing.txt" },
        call === 1 ? undefined : errFp,
      );
      streak = res.streak;
      if (res.stuck) {
        stoppedAt = call;
        break;
      }
    }
    expect(stoppedAt).toBe(6);
  });
});
