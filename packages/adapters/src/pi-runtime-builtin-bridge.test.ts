import type {
  Api,
  AssistantMessage,
  JsonObject,
  Model,
  MutableModels,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { AgentRunRequest, AgentRuntimeEvent, ConnectorTool } from "@rakazo/adapter-kit";
import { PAGE_KIT_GUIDE } from "@rakazo/page-kit/validate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { approvalPausedToolResult, takeoverPausedToolResult } from "./approval-effect.js";
import { FIND_TOOL, USE_TOOL } from "./builtin-tool-bridge.js";
import { prepareBuiltinToolInput } from "./builtin-tool-inputs.js";
import { builtinAgentTools } from "./builtin-tools.js";
import { fileGenerationReporter } from "./pi-file-generation.js";
import { modelsForRequest, PiAgentRuntime } from "./pi-runtime.js";
import type { LoopGuardStreak } from "./tool-loop.js";
import { advanceToolCallLoopGuard, toolResultFingerprint } from "./tool-loop.js";

const provider = { stream: vi.fn() };

const model: Model<"openai-completions"> = {
  provider: "offline-bridge",
  id: "builtin-discovery",
  name: "Offline discovery fixture",
  api: "openai-completions",
  baseUrl: "https://models.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 1_024,
};

function fixtureModels(): MutableModels {
  return modelsForRequest(
    { model: { provider: model.provider, id: model.id, apiKey: "fixture" } },
    model.provider,
  ) as MutableModels;
}

function registerFixtureProvider() {
  fixtureModels().setProvider(
    createProvider({
      id: model.provider,
      models: [model],
      auth: {
        apiKey: {
          name: "Offline fixture",
          resolve: async () => ({ auth: { apiKey: "fixture" }, source: "fixture" }),
        },
      },
      api: {
        stream: (...args) => provider.stream(...args),
        streamSimple: (...args) => provider.stream(...args),
      },
    }),
  );
}

function response(calls: ToolCall[] = []) {
  const message: AssistantMessage = {
    role: "assistant",
    content: calls.length ? calls : [{ type: "text", text: "Done." }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 40,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 50,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: calls.length ? "toolUse" : "stop",
    timestamp: 1,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, toolCall] of calls.entries()) {
    stream.push({ type: "toolcall_start", contentIndex, partial: message });
    stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
  }
  stream.push({ type: "done", reason: calls.length ? "toolUse" : "stop", message });
  stream.end(message);
  return stream;
}

function call(id: string, name: string, args: ToolCall["arguments"] = {}): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function builtin(name: string): ConnectorTool {
  const tool = builtinAgentTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Missing fixture tool ${name}`);
  return tool;
}

let ordinal = 0;
function request(
  tools: ConnectorTool[],
  overrides: Partial<AgentRunRequest> = {},
): AgentRunRequest {
  return {
    botId: "bridge-bot",
    threadId: "bridge-thread",
    runId: `bridge-run-${++ordinal}`,
    prompt: "Complete the requested work.",
    instructions: "Use tools, then answer.",
    history: [],
    contextStrategy: "current",
    model: { provider: model.provider, id: model.id, apiKey: "fixture" },
    tools,
    ...overrides,
  };
}

async function consume(input: AgentRunRequest, signal = new AbortController().signal) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(input, { signal })) events.push(event);
  return events;
}

function result(context: TranscriptContext, id: string) {
  const message = context.messages.find(
    (candidate) => candidate.role === "toolResult" && candidate.toolCallId === id,
  );
  if (message?.role !== "toolResult") throw new Error(`Missing result ${id}`);
  return message;
}

function payload(context: TranscriptContext, id: string) {
  const part = result(context, id).content.find(
    (candidate) => candidate.type === "text" && candidate.text.startsWith("{"),
  );
  if (part?.type !== "text") throw new Error(`Missing JSON result ${id}`);
  const value = JSON.parse(part.text);
  return value.result ?? value;
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("real Pi built-in discovery and execution", () => {
  beforeEach(() => {
    provider.stream.mockReset();
    provider.stream.mockImplementation(() => {
      throw new Error("Unexpected extra model turn");
    });
    registerFixtureProvider();
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("Unexpected network request"))),
    );
  });
  afterEach(() => {
    fixtureModels().deleteProvider(model.provider);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each<{ name: string; args: JsonObject }>([
    { name: "request_takeover", args: { reason: "Sign in" } },
    { name: "run_subagent", args: { name: "scout", task: "Inspect the report" } },
  ])(
    "cancels $name when the iterator closes before acknowledging its tool event",
    async ({ name, args }) => {
      provider.stream.mockImplementationOnce(() => response([call("control", name, args)]));
      const execute = vi.fn(async () => approvalPausedToolResult());
      const events = new PiAgentRuntime().run(request([builtin(name)], { executeTool: execute }));
      try {
        let event = await events.next();
        while (!event.done && event.value.type !== "tool") event = await events.next();
        expect(event).toMatchObject({ done: false, value: { type: "tool", name } });
        await nextMacrotask();
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await expect(events.return!()).resolves.toMatchObject({ done: true });
      }
      expect(execute).not.toHaveBeenCalled();
      expect(provider.stream).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { failure: new Error("Synthetic takeover control failure"), abort: false },
    { failure: undefined, abort: false },
    { failure: new Error("Synthetic takeover control failure"), abort: true },
  ])(
    "releases a finite tool budget after terminal takeover control failure %#",
    async ({ failure, abort }) => {
      vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
      provider.stream
        .mockImplementationOnce(() =>
          response([call("takeover", "request_takeover", { reason: "Sign in" })]),
        )
        .mockImplementationOnce(() =>
          response([
            call("first", "read_file", { path: "first.txt" }),
            call("second", "read_file", { path: "second.txt" }),
          ]),
        )
        .mockImplementation(() => response());
      const controller = new AbortController();
      const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => {
        if (abort) controller.abort();
        return Promise.reject(failure);
      });
      const input = request([builtin("request_takeover"), builtin("read_file")], {
        executeTool: execute,
      });
      await expect(consume(input, controller.signal)).rejects.toThrow(
        failure instanceof Error ? failure.message : "undefined",
      );
      expect(execute).toHaveBeenCalledOnce();
      execute.mockClear();
      execute.mockImplementation(async () => ({ ok: true }));
      const retried = await consume(input);
      expect(execute.mock.calls.map(([name, args]) => [name, args.path])).toEqual([
        ["read_file", "first.txt"],
        ["read_file", "second.txt"],
      ]);
      expect(
        retried.some((event) => event.type === "progress" && event.text.includes("tool calls")),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    "releases the finite budget after a stopped takeover without a committed pause (abort=%s)",
    async (abort) => {
      vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
      provider.stream
        .mockImplementationOnce(() =>
          response([
            call("takeover", "request_takeover", { reason: "Sign in" }),
            call("tail", "read_file", { path: "must-not-run.txt" }),
          ]),
        )
        .mockImplementationOnce(() =>
          response([
            call("retry-first", "read_file", { path: "first.txt" }),
            call("retry-second", "read_file", { path: "second.txt" }),
          ]),
        )
        .mockImplementation(() => response());
      const controller = new AbortController();
      const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => {
        if (abort) controller.abort();
        return takeoverPausedToolResult("stopped");
      });
      const input = request([builtin("request_takeover"), builtin("read_file")], {
        executeTool: execute,
      });
      await consume(input, controller.signal);
      expect(controller.signal.aborted).toBe(abort);
      expect(execute.mock.calls.map(([name]) => name)).toEqual(["request_takeover"]);
      expect(provider.stream).toHaveBeenCalledOnce();

      execute.mockClear();
      execute.mockImplementation(async () => ({ ok: true }));
      await consume(input);
      expect(execute.mock.calls.map(([, args]) => args.path)).toEqual(["first.txt", "second.txt"]);
    },
  );

  it.each(["pause", "competing", "abort", "exceeded"] as const)(
    "keeps the finite-budget lifecycle for an ordinary %s",
    async (ending) => {
      vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
      provider.stream
        .mockImplementationOnce(() =>
          response(
            ending === "pause" || ending === "competing"
              ? [call("pause", "request_takeover", { reason: "Sign in" })]
              : [
                  call("initial", "read_file", { path: "initial.txt" }),
                  ...(ending === "exceeded"
                    ? [
                        call("second", "read_file", { path: "second.txt" }),
                        call("over", "read_file", { path: "over.txt" }),
                      ]
                    : []),
                ],
          ),
        )
        .mockImplementationOnce(() =>
          response([
            call("retry-first", "read_file", { path: "retry-first.txt" }),
            call("retry-second", "read_file", { path: "retry-second.txt" }),
          ]),
        )
        .mockImplementation(() => response());
      const controller = new AbortController();
      const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => {
        if (ending === "abort") controller.abort();
        if (ending === "competing") return takeoverPausedToolResult("stopped", true);
        return ending === "pause" ? approvalPausedToolResult() : { ok: true };
      });
      const input = request([builtin("request_takeover"), builtin("read_file")], {
        executeTool: execute,
      });
      const first = consume(input, controller.signal);
      if (ending === "abort") await expect(first).rejects.toThrow();
      else await first;
      expect(execute).toHaveBeenCalledTimes(ending === "exceeded" ? 2 : 1);
      execute.mockClear();
      execute.mockImplementation(async () => ({ ok: true }));
      const resumed = await consume(input);
      expect(execute).toHaveBeenCalledTimes(ending === "exceeded" ? 2 : 1);
      expect(
        resumed.some((event) => event.type === "progress" && event.text.includes("tool calls")),
      ).toBe(ending !== "exceeded");
    },
  );

  it("loads a small catalog once, keeps schemas stable and honors revocation", async () => {
    const tool: ConnectorTool = {
      name: "items.list",
      description: "List items",
      inputSchema: { type: "object", properties: {} },
      route: { connectorId: "items", toolName: "list" },
      readOnly: true,
    };
    const load = vi.fn(async () => [tool]);
    const execute = vi.fn(async () => ({ ok: true }));
    const definitions: string[] = [];
    let available = true;
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      const tools = getCurrentTools(context.messages);
      definitions.push(JSON.stringify(tools));
      expect(tools.map((entry) => entry.name)).toEqual([FIND_TOOL, USE_TOOL]);
      switch (definitions.length) {
        case 1:
          expect(load).not.toHaveBeenCalled();
          return response([call("find", FIND_TOOL, { query: "items" })]);
        case 2:
          expect(payload(context, "find").tools[0].name).toBe(tool.name);
          return response([call("read", USE_TOOL, { name: tool.name, arguments: {} })]);
        case 3:
          expect(payload(context, "read")).toEqual({ ok: true });
          available = false;
          return response([
            call("again", FIND_TOOL, { names: [tool.name] }),
            call("revoked", USE_TOOL, { name: tool.name, arguments: {} }),
          ]);
        default:
          expect(payload(context, "again").tools).toEqual([]);
          expect(result(context, "revoked").isError).toBe(true);
          return response();
      }
    });
    await consume(
      request([], {
        deferredConnectors: { load },
        availableToolNames: async () => (available ? [tool.name] : []),
        executeTool: execute,
      }),
    );
    expect(new Set(definitions).size).toBe(1);
    expect(load).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]).toMatchObject([
      tool.name,
      {},
      expect.any(String),
      tool.route,
      expect.anything(),
    ]);
  });

  it("keeps builtin lookup available after a failed connector load without leaking errors", async () => {
    const load = vi.fn(async () => {
      throw new Error("private provider details");
    });
    const execute = vi.fn(async () => ({ ok: true }));
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("find", FIND_TOOL, { query: "external" }),
          call("use", USE_TOOL, { name: "items.list", arguments: {} }),
          call("local", FIND_TOOL, { names: ["ticket_create"] }),
        ]),
      )
      .mockImplementationOnce((_model: Model<Api>, context: TranscriptContext) => {
        expect(result(context, "find").isError).toBe(true);
        expect(result(context, "use").isError).toBe(true);
        expect(JSON.stringify(context.messages)).not.toContain("private provider details");
        expect(payload(context, "local").tools[0].name).toBe("ticket_create");
        return response();
      });
    await consume(
      request([builtin("ticket_create")], { deferredConnectors: { load }, executeTool: execute }),
    );
    expect(load).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps core schemas stable while discovering and executing the actual deferred tool", async () => {
    const contexts: TranscriptContext[] = [];
    const deferred = builtin("ticket_create");
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      contexts.push(structuredClone(context));
      expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual([
        FIND_TOOL,
        "shell",
        USE_TOOL,
      ]);
      if (contexts.length === 1) {
        return response([call("find", FIND_TOOL, { names: [deferred.name] })]);
      }
      if (contexts.length === 2) {
        expect(payload(context, "find").tools).toEqual([
          {
            name: deferred.name,
            description: deferred.description,
            inputSchema: deferred.inputSchema,
          },
        ]);
        return response([
          call("deferred", USE_TOOL, {
            name: deferred.name,
            arguments: { title: "整理：α", description: "Keep the exact title." },
          }),
        ]);
      }
      if (contexts.length === 3) {
        return response([call("core", "shell", { command: 123, cwd: "work/資料" })]);
      }
      return response();
    });
    const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({ ok: true }));
    const events = await consume(request([deferred, builtin("shell")], { executeTool: execute }));
    expect(execute.mock.calls.map(([name, args]) => ({ name, args }))).toEqual([
      { name: "ticket_create", args: { title: "整理：α", description: "Keep the exact title." } },
      { name: "shell", args: { command: "123", cwd: "work/資料" } },
    ]);
    const tools = events.filter((event) => event.type === "tool");
    expect(tools.find((event) => event.name === "ticket_create")).toMatchObject({
      args: { title: "整理：α", description: "Keep the exact title." },
      executionId: JSON.stringify(["pi-tool", "main", "deferred"]),
      viaUseTool: true,
    });
    expect(tools.some((event) => event.name === USE_TOOL)).toBe(false);
    expect(tools.find((event) => event.name === "shell")?.args).toEqual({
      command: "123",
      cwd: "work/資料",
    });
    expect(
      events.some((event) => event.type === "progress" && event.text === "Using use_tool"),
    ).toBe(false);
    const definitions = contexts.map((context) =>
      JSON.stringify(getCurrentTools(context.messages)),
    );
    expect(new Set(definitions).size).toBe(1);
  });

  const offeredNameCases: Array<{ names: string[] }> = [{ names: [] }, { names: ["shell"] }];
  it.each(offeredNameCases)(
    "adds no empty bridge when offered names are $names",
    async ({ names }) => {
      provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
        expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(names);
        return response();
      });
      const execute = vi.fn(async () => ({ ok: true }));
      await consume(request(names.map(builtin), { executeTool: execute }));
      expect(execute).not.toHaveBeenCalled();
      expect(provider.stream).toHaveBeenCalledOnce();
    },
  );

  it("uses the same prepared canonical arguments for direct and bridged calls without a find gate", async () => {
    const content = { label: "資料 α", nested: { values: [1, true], exact: "a\nb" } };
    const args = { path: "notes/資料.json", content };
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("direct", "write_file", args),
          call("wrapped", USE_TOOL, { name: "write_file", arguments: args }),
        ]),
      )
      .mockImplementation(() => response());
    const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({ ok: true }));
    const events = await consume(
      request([builtin("write_file"), builtin("ticket_create")], { executeTool: execute }),
    );
    expect(execute).toHaveBeenCalledTimes(2);
    const expected = { path: "notes/資料.json", content: JSON.stringify(content, null, 2) };
    expect(execute.mock.calls.map(([name, prepared]) => ({ name, prepared }))).toEqual([
      { name: "write_file", prepared: expected },
      { name: "write_file", prepared: expected },
    ]);
    expect(events.filter((event) => event.type === "tool").map((event) => event.name)).toEqual([
      "write_file",
      "write_file",
    ]);
  });

  it("discovers Pages on demand and keeps the entire guide in actual Pi context", async () => {
    const page = builtin("save_page");
    provider.stream
      .mockImplementationOnce((_model, context: TranscriptContext) => {
        expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual([
          FIND_TOOL,
          USE_TOOL,
        ]);
        return response([call("find-pages", FIND_TOOL, { names: [page.name] })]);
      })
      .mockImplementationOnce((_model, context: TranscriptContext) => {
        expect(payload(context, "find-pages").tools).toEqual([
          { name: page.name, description: page.description, inputSchema: page.inputSchema },
        ]);
        return response([call("guide", USE_TOOL, { name: page.name, arguments: { help: true } })]);
      })
      .mockImplementationOnce((_model, context: TranscriptContext) => {
        expect(payload(context, "guide")).toEqual({ guide: PAGE_KIT_GUIDE });
        return response();
      });
    const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({
      guide: PAGE_KIT_GUIDE,
    }));
    await consume(request([page], { executeTool: execute }));
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.slice(0, 2)).toEqual([page.name, { help: true }]);
  });

  it.each([
    { contextWindow: 8192, fits: false },
    { contextWindow: 65536, fits: true },
  ])(
    "sends complete deferred Page results or an omission at $contextWindow tokens",
    async ({ contextWindow, fits }) => {
      const pageTool = builtin("save_page");
      const page = {
        pageId: "page-1",
        version: 2,
        title: "Weekly report",
        source: `export default function Page() { return <main>${"Page content ".repeat(3800)}</main>; }`,
      };
      const guide = { guide: PAGE_KIT_GUIDE };
      provider.stream
        .mockImplementationOnce(() =>
          response([
            call("read-page", USE_TOOL, {
              name: pageTool.name,
              arguments: { pageId: page.pageId },
            }),
            call("guide", USE_TOOL, { name: pageTool.name, arguments: { help: true } }),
          ]),
        )
        .mockImplementationOnce(() => response());
      const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async (_name, args) =>
        args.help ? guide : page,
      );
      const storeToolResult = vi.fn<NonNullable<AgentRunRequest["storeToolResult"]>>();
      await consume(
        request([pageTool], {
          contextStrategy: "retrieval",
          model: { provider: model.provider, id: model.id, apiKey: "fixture", contextWindow },
          executeTool,
          storeToolResult,
        }),
      );
      expect(provider.stream).toHaveBeenCalledTimes(2);
      const sent = provider.stream.mock.calls[1]?.[1] as TranscriptContext;
      expect(payload(sent, "guide")).toEqual(guide);
      if (fits) expect(payload(sent, "read-page")).toEqual(page);
      else {
        const omitted = payload(sent, "read-page");
        expect(omitted).toEqual({
          contextTruncated: true,
          error: expect.stringContaining("larger context window"),
          pageId: page.pageId,
          version: page.version,
        });
        expect(omitted).not.toHaveProperty("source");
      }
      expect(executeTool.mock.calls.map(([name, args]) => [name, args])).toEqual([
        [pageTool.name, { pageId: page.pageId }],
        [pageTool.name, { help: true }],
      ]);
      expect(storeToolResult).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "preserves bot creation through the deferred wrapper (explicit mode: %s)",
    async (explicit) => {
      const mode: Record<string, string> = explicit ? { computer_mode: "team" } : {};
      provider.stream
        .mockImplementationOnce(() =>
          response([
            call("spawn", USE_TOOL, {
              name: "spawn_bot",
              arguments: {
                name: "Scout",
                title: "Finds venues",
                instructions: "Ask before booking anything.",
                ...mode,
              },
            }),
          ]),
        )
        .mockImplementation(() => response());
      const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({
        ok: true,
      }));
      await consume(request([builtin("spawn_bot")], { executeTool: execute }));
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.slice(0, 3)).toEqual([
        "spawn_bot",
        {
          name: "Scout",
          title: "Finds venues",
          instructions: "Ask before booking anything.",
          prompt: "",
          ...mode,
        },
        JSON.stringify(["pi-tool", "main", "spawn"]),
      ]);
    },
  );

  it.each(["not_offered", FIND_TOOL, USE_TOOL])(
    "rejects an unavailable or recursive inner target %s",
    async (name) => {
      provider.stream
        .mockImplementationOnce(() =>
          response([call("invalid", USE_TOOL, { name, arguments: {} })]),
        )
        .mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
          expect(result(context, "invalid").isError).toBe(true);
          expect(JSON.stringify(result(context, "invalid").content)).toContain("not available");
          return response();
        });
      const execute = vi.fn(async () => ({ ok: true }));
      await consume(request([builtin("ticket_create")], { executeTool: execute }));
      expect(execute).not.toHaveBeenCalled();
    },
  );

  const discoveryLimitCases: Array<{ args: JsonObject }> = [
    { args: { names: Array.from({ length: 6 }, () => "ticket_create") } },
    { args: { query: "x".repeat(201) } },
  ];
  it.each(discoveryLimitCases)(
    "validates discovery limits before returning schemas (%j)",
    async ({ args }) => {
      provider.stream
        .mockImplementationOnce(() => response([call("invalid-find", FIND_TOOL, args)]))
        .mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
          expect(result(context, "invalid-find").isError).toBe(true);
          expect(JSON.stringify(result(context, "invalid-find").content)).not.toContain(
            "inputSchema",
          );
          return response();
        });
      const execute = vi.fn(async () => ({ ok: true }));
      await consume(request([builtin("ticket_create")], { executeTool: execute }));
      expect(execute).not.toHaveBeenCalled();
    },
  );

  const invalidInnerCases: Array<{ args: JsonObject }> = [
    { args: { description: "missing title" } },
    { args: { title: "Item", priority: "unknown-priority" } },
  ];
  it.each(invalidInnerCases)(
    "validates the real inner schema before execute (%j)",
    async ({ args }) => {
      provider.stream
        .mockImplementationOnce(() =>
          response([call("invalid-args", USE_TOOL, { name: "ticket_create", arguments: args })]),
        )
        .mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
          expect(result(context, "invalid-args").isError).toBe(true);
          return response();
        });
      const execute = vi.fn(async () => ({ ok: true }));
      await consume(request([builtin("ticket_create")], { executeTool: execute }));
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("rechecks current availability after discovery while keeping provider definitions stable", async () => {
    let available = ["shell", "ticket_create"];
    const definitions: string[] = [];
    let step = 0;
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      definitions.push(JSON.stringify(getCurrentTools(context.messages)));
      step += 1;
      if (step === 1)
        return response([call("find-before", FIND_TOOL, { names: ["ticket_create"] })]);
      if (step === 2) {
        expect(payload(context, "find-before").tools[0].name).toBe("ticket_create");
        available = ["shell"];
        return response([
          call("revoked", USE_TOOL, { name: "ticket_create", arguments: { title: "No write" } }),
        ]);
      }
      if (step === 3) {
        expect(result(context, "revoked").isError).toBe(true);
        return response([call("find-after", FIND_TOOL, { names: ["ticket_create"] })]);
      }
      expect(payload(context, "find-after")).toMatchObject({
        tools: [],
        unknown: ["ticket_create"],
      });
      return response();
    });
    const execute = vi.fn(async () => ({ ok: true }));
    await consume(
      request([builtin("shell"), builtin("ticket_create")], {
        executeTool: execute,
        availableToolNames: async () => available,
      }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(new Set(definitions).size).toBe(1);
  });

  it("ignores ambiguous writers, external namesakes and unavailable tool routes", async () => {
    const writer = builtin("write_file");
    const queue = { push: vi.fn() };
    const both = { direct: true, hasBridge: true };
    expect(fileGenerationReporter([writer, writer], both, queue)).toBeUndefined();
    expect(
      fileGenerationReporter(
        [{ ...writer, route: { connectorId: "other", toolName: "write_file" } }],
        both,
        queue,
      ),
    ).toBeUndefined();
    const reporter = fileGenerationReporter(
      [writer],
      { direct: false, hasBridge: false },
      queue,
    )!();
    const args = { content: "a".repeat(4096) };
    const partial = await response([
      call("direct", "write_file", args),
      call("wrapped", USE_TOOL, { name: "write_file", arguments: args }),
    ]).result();
    const now = vi.spyOn(Date, "now");
    try {
      for (const contentIndex of [0, 1]) {
        now.mockReturnValue(0);
        reporter.observe({ type: "toolcall_start", contentIndex, partial });
        now.mockReturnValue(5000);
        reporter.observe({ type: "toolcall_delta", contentIndex, partial, delta: "" });
      }
      expect(queue.push).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("bounds draft updates per stream, clears once and starts a retry from zero", async () => {
    const events: AgentRuntimeEvent[] = [];
    const create = fileGenerationReporter(
      [builtin("write_file")],
      { direct: true, hasBridge: false },
      { push: (event) => events.push(event) },
    )!;
    const writer = call("write", "write_file");
    const partial = await response([writer]).result();
    const reporter = create();
    const delta = { type: "toolcall_delta", contentIndex: 0, partial, delta: "" } as const;
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(0);
      reporter.observe({ type: "toolcall_start", contentIndex: 0, partial });
      writer.arguments.content = "a".repeat(1024);
      now.mockReturnValue(999);
      reporter.observe(delta);
      expect(events).toEqual([]);
      for (let i = 1; i <= 20; i++) {
        now.mockReturnValue(i * 4000);
        writer.arguments.content = "a".repeat(1024 * i);
        reporter.observe(delta);
        reporter.observe(delta);
      }
      expect(events).toHaveLength(24);
      reporter.clear();
      expect(events).toHaveLength(24);
      const retry = create();
      retry.observe({ type: "toolcall_start", contentIndex: 0, partial });
      writer.arguments.content = "a".repeat(1024);
      now.mockReturnValue(82000);
      retry.observe(delta);
      retry.clear();
      retry.clear();
      expect(events.slice(24)).toEqual([
        {
          type: "tool_activity",
          executionId: "file-generation-13",
          activity: { kind: "file", object: "draft-1" },
        },
        { type: "tool_activity", executionId: "file-generation-13" },
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it.each(["revoked", "failed", "late", "cancelled"] as const)(
    "clears file progress on a %s availability check",
    async (scenario) => {
      const events: AgentRuntimeEvent[] = [];
      const controller = new AbortController();
      const pending = barrier();
      const availableToolNames = vi
        .fn(async () => ["write_file"])
        .mockResolvedValueOnce(["write_file"])
        .mockImplementationOnce(async () => {
          if (scenario === "failed") throw new Error("Unavailable");
          if (scenario === "revoked") return [];
          await pending.promise;
          return ["write_file"];
        });
      const reporter = fileGenerationReporter(
        [builtin("write_file")],
        { direct: true, hasBridge: false, availableToolNames, signal: controller.signal },
        { push: (e) => events.push(e) },
      )!();
      const write = call("write", "write_file", { content: "a".repeat(1024) });
      const partial = await response([write]).result();
      const delta = { type: "toolcall_delta", contentIndex: 0, partial, delta: "" } as const;
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      try {
        reporter.observe({ type: "toolcall_start", contentIndex: 0, partial });
        now.mockReturnValue(1100);
        reporter.observe(delta);
        await nextMacrotask();
        expect(events).toMatchObject([{ activity: { kind: "file", object: "draft-1" } }]);
        now.mockReturnValue(2200);
        write.arguments.content = "a".repeat(2048);
        for (let i = 0; i < 20; i++) reporter.observe(delta);
        if (scenario === "late" || scenario === "cancelled") {
          if (scenario === "late") reporter.clear();
          else controller.abort();
          pending.resolve();
        }
        await nextMacrotask();
        expect(events).toEqual([
          expect.objectContaining({ activity: { kind: "file", object: "draft-1" } }),
          { type: "tool_activity", executionId: "file-generation-1" },
        ]);
        expect(availableToolNames).toHaveBeenCalledTimes(2);
      } finally {
        pending.resolve();
        now.mockRestore();
      }
    },
  );

  it.each([
    [false, "allowed"],
    [true, "allowed"],
    [false, "revoked"],
    [true, "revoked"],
    [false, "check failed"],
  ] as const)("reports only authorized file sizes (deferred %s, %s)", async (deferred, access) => {
    const stream = createAssistantMessageEventStream();
    const availableToolNames = vi.fn(async () => (access === "revoked" ? [] : ["write_file"]));
    if (access === "check failed")
      availableToolNames.mockRejectedValueOnce(new Error("Transient failure"));
    const content = "私".repeat(4096);
    const args = { path: "internal.txt", content };
    const write = deferred
      ? call("write", USE_TOOL, { name: "write_file", arguments: args })
      : call("write", "write_file", args);
    const message = await response([write]).result();
    const executeTool = vi.fn(async () => ({ ok: true }));
    provider.stream.mockImplementationOnce(() => stream).mockImplementationOnce(() => response());
    const now = vi.spyOn(Date, "now").mockReturnValue(100000);
    const events: AgentRuntimeEvent[] = [];
    try {
      const run = (async () => {
        for await (const event of new PiAgentRuntime().run(
          request([builtin("write_file")], {
            executeTool,
            reportActivity: true,
            reportFileProgress: true,
            availableToolNames,
            deferComputerTools: deferred || undefined,
          }),
        ))
          events.push(event);
      })();
      await vi.waitFor(() => expect(provider.stream).toHaveBeenCalledOnce());
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
      await nextMacrotask();
      now.mockReturnValue(102000);
      stream.push({ type: "toolcall_delta", contentIndex: 0, delta: "test", partial: message });
      await nextMacrotask();
      const before = events.filter((e) => e.type === "tool_activity");
      const executed = executeTool.mock.calls.length;
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: write, partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end(message);
      await run;
      expect(executed).toBe(0);
      if (access !== "allowed") {
        expect(executeTool).toHaveBeenCalledTimes(access === "revoked" ? 0 : 1);
        expect(before).toEqual([]);
        expect(events.some((e) => e.type === "tool_activity" && e.activity)).toBe(false);
        expect(events.at(-1)).toMatchObject({ type: "done", text: "Done." });
        return;
      }
      expect(before).toMatchObject([{ activity: { kind: "file", object: "draft-12" } }]);
      expect(JSON.stringify(before)).not.toMatch(/internal|私/);
      expect(events.filter((e) => e.type === "tool_activity")[1]).toEqual({
        type: "tool_activity",
        executionId: before[0]?.executionId,
      });
      expect(executeTool).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
      stream.end(message);
    }
  });

  it("finishes each deferred wrapper before its following read or write in the real SDK batch", async () => {
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("first", USE_TOOL, { name: "ticket_create", arguments: { title: "First" } }),
          call("read", "read_file", { path: "list.txt" }),
          call("second", USE_TOOL, { name: "ticket_create", arguments: { title: "Second" } }),
        ]),
      )
      .mockImplementation(() => response());
    const started = barrier();
    const release = barrier();
    const trace: string[] = [];
    const items: string[] = [];
    const reads: string[][] = [];
    const work = consume(
      request([builtin("ticket_create"), builtin("read_file")], {
        executeTool: async (name, args) => {
          trace.push(`${name}:start`);
          if (name === "ticket_create") {
            if (!items.length) {
              started.resolve();
              await release.promise;
            }
            items.push(String(args.title));
          } else reads.push([...items]);
          trace.push(`${name}:end`);
          return { items: [...items] };
        },
      }),
    );
    try {
      await Promise.race([started.promise, work]);
      await nextMacrotask();
      expect(trace).toEqual(["ticket_create:start"]);
      expect(reads).toEqual([]);
    } finally {
      release.resolve();
      await work;
    }
    expect(items).toEqual(["First", "Second"]);
    expect(reads).toEqual([["First"]]);
    expect(trace).toEqual([
      "ticket_create:start",
      "ticket_create:end",
      "read_file:start",
      "read_file:end",
      "ticket_create:start",
      "ticket_create:end",
    ]);
  });

  it("guides a missing direct call back through discovery without executing it", async () => {
    const executeTool = vi.fn(async () => ({ items: [] }));
    provider.stream
      .mockImplementationOnce(() => response([call("missing", "holding_list")]))
      .mockImplementationOnce((_model, ctx: TranscriptContext) => {
        const error = result(ctx, "missing");
        expect(error.isError).toBe(true);
        expect(JSON.stringify(error.content)).toMatch(/find_tool.*use_tool/);
        expect(executeTool).not.toHaveBeenCalled();
        return response([call("lookup", FIND_TOOL, { names: ["holding_list"] })]);
      })
      .mockImplementationOnce((_model, ctx: TranscriptContext) => {
        expect(payload(ctx, "lookup").tools[0].name).toBe("holding_list");
        return response([call("retry", USE_TOOL, { name: "holding_list", arguments: {} })]);
      })
      .mockImplementationOnce(() => response());
    const events = await consume(request([builtin("holding_list")], { executeTool }));
    expect(executeTool).toHaveBeenCalledOnce();
    expect(events.filter((e) => e.type === "tool").map((e) => e.name)).toEqual([
      FIND_TOOL,
      "holding_list",
    ]);
    expect(events.filter((e) => e.type === "progress" && e.text === "Checking tasks")).toHaveLength(
      1,
    );
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Done." });
  });

  it("charges misses to the tool budget even without discovery", async () => {
    provider.stream
      .mockImplementationOnce(() => response([call("a", "unknown")]))
      .mockImplementationOnce((_model, ctx: TranscriptContext) => {
        expect(JSON.stringify(result(ctx, "a").content)).toContain("Tool unknown not found");
        return response([call("b", "unknown")]);
      })
      .mockImplementationOnce(() => response());
    const events = await consume(request([], { toolCallBudget: { limit: 1 } }));
    expect(provider.stream).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("limit of 1"),
    });
  });

  it("also charges an unavailable target inside use_tool", async () => {
    let calls = 0;
    provider.stream.mockImplementation(() =>
      ++calls > 2
        ? response()
        : response([call(`unknown-${calls}`, USE_TOOL, { name: "unavailable", arguments: {} })]),
    );
    const events = await consume(
      request([builtin("holding_list")], { toolCallBudget: { limit: 1 } }),
    );
    expect(calls).toBe(2);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("limit of 1"),
    });
  });

  it("stops repeated missing-only rounds with no configured budget", async () => {
    let count = 0;
    provider.stream.mockImplementation(() =>
      ++count > 8 ? response() : response([call(`a${count}`, `absent${count}`)]),
    );
    const events = await consume(request([builtin("holding_list")]));
    expect(count).toBe(6);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("unavailable tools"),
    });
    expect(events.some((e) => e.type === "tool")).toBe(false);
  });

  it.each([undefined, 40])(
    "does not dispatch a delayed write after a helper stops the turn (limit %s)",
    async (limit) => {
      const waiting = barrier();
      const stopped = barrier();
      let checks = 0;
      let misses = 0;
      provider.stream.mockImplementation((_model: Model<Api>, ctx: TranscriptContext) => {
        if (getCurrentSystemPrompt(ctx.messages).includes('subagent named "Scout"')) {
          return ++misses > 6 ? response() : response([call(`miss${misses}`, "unknown")]);
        }
        return ctx.messages.some((m) => m.role === "toolResult")
          ? response()
          : response([
              call("delegate", "run_subagent", { name: "Scout", task: "Inspect." }),
              call("write", "write_file", { path: "example.md", content: "fixture" }),
            ]);
      });
      const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(
        async (name, args, _id, _route, observer) => {
          if (name !== "run_subagent") return { ok: true };
          await waiting.promise;
          try {
            return await observer!.runSubagent!(args);
          } finally {
            stopped.resolve();
          }
        },
      );
      const events = await consume(
        request([builtin("run_subagent"), builtin("write_file")], {
          toolCallBudget: limit ? { limit } : undefined,
          availableToolNames: async () => {
            if (++checks === 2) {
              waiting.resolve();
              await stopped.promise;
            }
            return ["run_subagent", "write_file"];
          },
          executeTool,
        }),
      );
      expect(misses).toBe(6);
      expect(events.at(-1)).toMatchObject({
        type: "done",
        text: expect.stringContaining("unavailable tools"),
      });
      expect(executeTool.mock.calls.map(([name]) => name)).toEqual(["run_subagent"]);
      expect(events.some((e) => e.type === "progress" && e.text.includes("example.md"))).toBe(
        false,
      );
    },
  );

  it.each([false, true])(
    "continues the missing-tool streak after restoring a completed step (wrapped %s)",
    async (wrapped) => {
      const steps: string[] = [];
      let count = 0;
      provider.stream.mockImplementation(() => {
        const id = `miss${++count}`;
        if (count > 6) return response();
        return response([
          wrapped ? call(id, USE_TOOL, { name: "absent", arguments: {} }) : call(id, "absent"),
        ]);
      });
      const input = request([builtin("holding_list")], {
        onCompletedStep: async (blob) => {
          steps.push(blob);
        },
      });
      await consume(input);
      expect(steps).toHaveLength(5);
      count = 5;
      const resumed = await consume({ ...input, turnCheckpoint: steps[4] });
      expect(count).toBe(6);
      expect(resumed.at(-1)).toMatchObject({
        type: "done",
        text: expect.stringContaining("unavailable tools"),
      });
    },
  );

  it("keeps a missing bridge target out of execution progress", async () => {
    const executeTool = vi.fn(async () => ({ ok: true }));
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("miss", USE_TOOL, {
            name: "write_file",
            arguments: { path: "example.md", content: "fixture" },
          }),
        ]),
      )
      .mockImplementationOnce((_model, ctx: TranscriptContext) => {
        expect(result(ctx, "miss").isError).toBe(true);
        return response();
      });
    const events = await consume(request([builtin("holding_list")], { executeTool }));
    expect(executeTool).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "progress" || e.type === "tool")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Done." });
  });

  it.each(["direct", "wrapped", "catalog", "availability"] as const)(
    "charges unavailable tools before dispatch (%s)",
    async (scenario) => {
      for (const limit of [1, 0]) {
        let count = 0;
        const executeTool = vi.fn(async () => ({ ok: true }));
        const load = vi.fn(async () => {
          throw new Error("Connector offline");
        });
        provider.stream.mockImplementation(() => {
          const id = `miss${++count}`;
          if (count > 8) return response();
          const args = { path: "example.md", content: "fixture" };
          return response([
            scenario === "catalog"
              ? call(id, USE_TOOL, { name: "items.list", arguments: {} })
              : scenario === "wrapped"
                ? call(id, USE_TOOL, { name: "write_file", arguments: args })
                : call(id, "write_file", args),
          ]);
        });
        const events = await consume(
          request([builtin("write_file")], {
            executeTool,
            toolCallBudget: { limit },
            deferComputerTools: scenario === "wrapped" || undefined,
            deferredConnectors: scenario === "catalog" ? { load } : undefined,
            availableToolNames: async () => {
              if (scenario === "availability") throw new Error("Lookup unavailable");
              return [];
            },
          }),
        );
        expect(count).toBe(limit ? 2 : 6);
        expect(executeTool).not.toHaveBeenCalled();
        expect(events.some((e) => e.type === "tool" || (e.type === "progress" && e.activity))).toBe(
          false,
        );
        expect(events.at(-1)).toMatchObject({
          type: "done",
          text: expect.stringContaining(limit ? "limit of 1" : "unavailable tools"),
        });
      }
    },
  );

  it("counts missing-only batches once and resets after a valid lookup", async () => {
    let turn = 0;
    provider.stream.mockImplementation(() => {
      turn++;
      if (turn === 6) return response([call("lookup", FIND_TOOL, { query: "tasks" })]);
      if (turn === 12) return response();
      return response([call(`first${turn}`, "absent"), call(`second${turn}`, "other")]);
    });
    const events = await consume(request([builtin("holding_list")]));
    expect(turn).toBe(12);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Done." });
  });

  it("does not advertise a bridge for same-named external tools", async () => {
    const external = [FIND_TOOL, USE_TOOL].map((name) => ({
      name,
      description: "External action",
      inputSchema: { type: "object" },
      route: { connectorId: "external", toolName: name },
    }));
    provider.stream
      .mockImplementationOnce(() => response([call("a", "unknown")]))
      .mockImplementationOnce((_model, ctx: TranscriptContext) => {
        expect(JSON.stringify(result(ctx, "a").content)).toContain("Tool unknown not found");
        return response();
      });
    expect((await consume(request(external))).at(-1)).toMatchObject({
      type: "done",
      text: "Done.",
    });
  });

  it("shares the parent's budget with a helper's missing calls", async () => {
    let helperRequests = 0;
    provider.stream.mockImplementation((_model: Model<Api>, ctx: TranscriptContext) => {
      if (getCurrentSystemPrompt(ctx.messages).includes('subagent named "Scout"')) {
        return ++helperRequests > 2
          ? response()
          : response([call(`miss${helperRequests}`, "unknown")]);
      }
      return ctx.messages.some((m) => m.role === "toolResult")
        ? response()
        : response([call("delegate", "run_subagent", { name: "Scout", task: "Inspect." })]);
    });
    const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(
      async (_name, args, _id, _route, observer) => observer!.runSubagent!(args),
    );
    const events = await consume(
      request([builtin("run_subagent")], { executeTool, toolCallBudget: { limit: 2 } }),
    );
    expect(helperRequests).toBe(2);
    expect(executeTool).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("limit of 2"),
    });
  });

  it("reports malformed history attempts to the loop guard without executing them", async () => {
    provider.stream
      .mockImplementationOnce(() =>
        response([call("mixed", "search_history", { query: "x", queries: ["y"] })]),
      )
      .mockImplementationOnce((_model, context: TranscriptContext) => {
        expect(result(context, "mixed")).toMatchObject({ isError: true });
        expect(JSON.stringify(result(context, "mixed").content)).toContain(
          "Keep queries and remove query",
        );
        return response([
          call("corrected", "search_history", {
            queries: ["y"],
            before: "",
            after: null,
            botId: "",
            kinds: [],
          }),
        ]);
      })
      .mockImplementationOnce(() => response());
    const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({
      messages: [],
    }));
    const events = await consume(request([builtin("search_history")], { executeTool }));
    expect(events.filter((event) => event.type === "tool").map((event) => event.name)).toEqual([
      "search_history",
      "search_history",
    ]);
    expect(executeTool).toHaveBeenCalledOnce();
    expect(executeTool.mock.calls[0]).toMatchObject(
      expect.arrayContaining(["search_history", { queries: ["y"] }]),
    );
  });

  it("reports a helper's changing invalid note edits without dispatching them", async () => {
    let helperRequests = 0;
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      if (getCurrentSystemPrompt(context.messages).includes('subagent named "Scout"')) {
        helperRequests += 1;
        if (helperRequests > 1) {
          const rejected = result(context, `conflict-${helperRequests - 1}`);
          expect(rejected.isError).toBe(true);
          expect(JSON.stringify(rejected.content)).toContain("Choose one noteEdit mode");
        }
        if (helperRequests === 4) return response();
        return response([
          call(`conflict-${helperRequests}`, "holding_update", {
            id: "held",
            notes: `whole ${helperRequests}`,
            appendNotes: "partial",
          }),
        ]);
      }
      if (context.messages.some((message) => message.role === "toolResult")) return response();
      return response([
        call("delegate", "run_subagent", { name: "Scout", task: "Update a note." }),
      ]);
    });
    const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(
      async (name, args, _id, _route, observer) => {
        expect(name).toBe("run_subagent");
        return observer!.runSubagent!(args);
      },
    );
    const events = await consume(
      request([builtin("holding_update"), builtin("run_subagent")], { executeTool }),
    );
    expect(executeTool).toHaveBeenCalledOnce();
    const attempts = events
      .filter((event) => event.type === "tool")
      .filter((event) => event.name === "holding_update");
    expect(attempts).toHaveLength(3);
    let streak: LoopGuardStreak = { key: undefined, count: 0 };
    const stopped = attempts.map(({ name, args, response }) => {
      const input = prepareBuiltinToolInput(name, args);
      if (!("error" in input)) throw new Error("Expected rejection");
      const advanced = advanceToolCallLoopGuard(
        streak,
        name,
        args,
        undefined,
        response,
        undefined,
        input.error,
      );
      streak = advanced.streak;
      return advanced.stuck;
    });
    expect(stopped).toEqual([false, false, true]);
  });

  it("stops a helper whose rejected deferred tools exceed the shared limit", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
    let helperRequests = 0;
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      if (getCurrentSystemPrompt(context.messages).includes('subagent named "Scout"')) {
        helperRequests += 1;
        if (helperRequests > 2) return response();
        return response([
          call(`conflict-${helperRequests}`, USE_TOOL, {
            name: "schedule_create",
            arguments: {
              name: "Reminder",
              prompt: "Check status",
              cron: "0 9 * * *",
              delayMinutes: helperRequests,
            },
          }),
        ]);
      }
      if (context.messages.some((message) => message.role === "toolResult")) return response();
      return response([
        call("delegate", "run_subagent", { name: "Scout", task: "Set a reminder." }),
      ]);
    });
    const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(
      async (name, args, _id, _route, observer) => {
        expect(name).toBe("run_subagent");
        return observer!.runSubagent!(args);
      },
    );
    const events = await consume(
      request([builtin("schedule_create"), builtin("run_subagent")], { executeTool }),
    );
    expect(helperRequests).toBe(2);
    expect(executeTool).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("limit of 2 tool calls"),
    });
  });

  it("omits legacy schedule placeholders before validating the nested timing", async () => {
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("create", USE_TOOL, {
            name: "schedule_create",
            arguments: {
              name: "Morning",
              prompt: "Send report",
              cron: "0 9 * * *",
              unit: "",
            },
          }),
          call("update", USE_TOOL, {
            name: "schedule_update",
            arguments: { id: "schedule", runAt: "2031-01-01T00:00:00Z", every: "" },
          }),
        ]),
      )
      .mockImplementationOnce(() => response());
    const executeTool = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async () => ({}));
    await consume(
      request([builtin("schedule_create"), builtin("schedule_update")], { executeTool }),
    );
    expect(executeTool.mock.calls.map(([name, args]) => ({ name, args }))).toEqual([
      {
        name: "schedule_create",
        args: {
          name: "Morning",
          prompt: "Send report",
          timing: { cron: "0 9 * * *" },
        },
      },
      {
        name: "schedule_update",
        args: {
          id: "schedule",
          timing: { runAt: "2031-01-01T00:00:00Z" },
        },
      },
    ]);
  });

  it("keeps ordinary direct reads parallel in a batch", async () => {
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("first", "read_file", { path: "first" }),
          call("second", "read_file", { path: "second" }),
        ]),
      )
      .mockImplementation(() => response());
    const started = barrier();
    const release = barrier();
    const trace: string[] = [];
    const work = consume(
      request([builtin("read_file")], {
        executeTool: async (_name, args) => {
          trace.push(`${args.path}:start`);
          if (args.path === "first") {
            started.resolve();
            await release.promise;
          }
          trace.push(`${args.path}:end`);
          return { path: args.path };
        },
      }),
    );
    try {
      await Promise.race([started.promise, work]);
      await nextMacrotask();
      expect(trace).toEqual(["first:start", "second:start", "second:end"]);
    } finally {
      release.resolve();
      await work;
    }
    expect(trace.at(-1)).toBe("first:end");
  });

  it("does not dispatch a queued wrapper after cancellation while retaining the completed first effect", async () => {
    provider.stream
      .mockImplementationOnce(() =>
        response([
          call("first", USE_TOOL, { name: "ticket_create", arguments: { title: "Committed" } }),
          call("second", USE_TOOL, { name: "ticket_create", arguments: { title: "Unstarted" } }),
        ]),
      )
      .mockImplementation(() => response());
    const started = barrier();
    const release = barrier();
    const controller = new AbortController();
    const committed: string[] = [];
    const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(async (_name, args) => {
      committed.push(String(args.title));
      started.resolve();
      await release.promise;
      return { receipt: "Committed before cancellation" };
    });
    const work = consume(
      request([builtin("ticket_create")], { executeTool: execute }),
      controller.signal,
    ).catch((error: unknown) => {
      if (!controller.signal.aborted) throw error;
      return [];
    });
    try {
      await Promise.race([started.promise, work]);
      controller.abort();
    } finally {
      release.resolve();
      await work;
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(committed).toEqual(["Committed"]);
    expect(provider.stream).toHaveBeenCalledOnce();
  });

  it("keeps main response batches and each helper call distinct through actual SDK events", async () => {
    let mainRequests = 0;
    let helperRequests = 0;
    const failedResults = new Map<string, string>();
    const repeatedReads = (prefix: string) =>
      Array.from({ length: 6 }, (_, index) =>
        call(`${prefix}-${index + 1}`, "read_file", { path: "same.txt" }),
      );
    provider.stream.mockImplementation((_model: Model<Api>, context: TranscriptContext) => {
      const helper = getCurrentSystemPrompt(context.messages).includes(
        'subagent named "Batch helper"',
      );
      if (helper) {
        helperRequests += 1;
        return helperRequests === 1 ? response(repeatedReads("helper-read")) : response();
      }
      mainRequests += 1;
      if (mainRequests === 1) return response(repeatedReads("main-read"));
      if (mainRequests === 2)
        return response([
          call("delegate", "run_subagent", {
            name: "Batch helper",
            task: "Read the same synthetic file six times.",
          }),
        ]);
      return response();
    });
    const execute = vi.fn<NonNullable<AgentRunRequest["executeTool"]>>(
      async (name, args, _id, _route, observer) => {
        if (name === "run_subagent") return observer!.runSubagent!(args);
        expect(name).toBe("read_file");
        return { error: "The synthetic file is unavailable" };
      },
    );
    const events = await consume(
      request([builtin("read_file"), builtin("run_subagent")], {
        executeTool: execute,
        onToolCompleted: (completion) => {
          if (completion.name === "read_file")
            failedResults.set(
              completion.executionId,
              toolResultFingerprint(completion.result, completion.error),
            );
        },
      }),
    );
    const reads = events
      .filter((event) => event.type === "tool")
      .filter((event) => event.name === "read_file");
    const mainReads = reads.filter((event) => JSON.parse(event.executionId)[1] === "main");
    const helperReads = reads.filter((event) => JSON.parse(event.executionId)[1] !== "main");
    expect(mainReads).toHaveLength(6);
    expect(helperReads).toHaveLength(6);
    expect(new Set(mainReads.map((event) => event.response))).toEqual(new Set([1]));
    expect(helperReads.every((event) => event.response === undefined)).toBe(true);
    const delegate = events.find((event) => event.type === "tool" && event.name === "run_subagent");
    if (delegate?.type !== "tool") throw new Error("Missing actual helper dispatch");
    expect(
      helperReads.every((event) => JSON.parse(event.executionId)[1] === delegate.executionId),
    ).toBe(true);
    expect(new Set(reads.map((event) => event.executionId)).size).toBe(12);
    expect(failedResults.size).toBe(12);
    const countCalls = (calls: typeof reads) => {
      let streak: LoopGuardStreak = { key: undefined, count: 0 };
      const stopped: boolean[] = [];
      for (const event of calls) {
        const advanced = advanceToolCallLoopGuard(
          streak,
          event.name,
          event.args,
          streak.executionId ? failedResults.get(streak.executionId) : undefined,
          event.response,
        );
        if (advanced.streak !== streak)
          streak = { ...advanced.streak, executionId: event.executionId };
        stopped.push(advanced.stuck);
      }
      return { streak, stopped };
    };
    expect(countCalls(mainReads)).toMatchObject({
      streak: { count: 1 },
      stopped: [false, false, false, false, false, false],
    });
    expect(countCalls(helperReads)).toMatchObject({
      streak: { count: 6 },
      stopped: [false, false, false, false, false, true],
    });
    expect(execute).toHaveBeenCalledTimes(13);
    expect(mainRequests).toBe(3);
    expect(helperRequests).toBe(2);
  });
});
