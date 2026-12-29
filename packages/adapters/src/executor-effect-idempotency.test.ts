import type {
  AdapterContext,
  AgentContextStrategy,
  AgentRunRequest,
  MemoryCommitReceiptRequest,
  MemoryCommitRequest,
  MemoryReadRequest,
  MemoryRevision,
  SemanticMemoryProvider,
} from "@rakazo/adapter-kit";
import { MEMORY_REVISION_CONFLICT_ERROR } from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  approvalEffectKey,
  legacyScopedToolEffectIdempotencyKey,
  toolEffectIdempotencyKey,
} from "@rakazo/core/node/approval-effect-key";
import { describe, expect, it, vi } from "vitest";
import type * as AutoReviewModule from "./auto-review.js";
import type * as ComputerLifecycleModule from "./computer-lifecycle.js";
import { createRunExecutor } from "./executor.js";
import { preparePageToolRequest, preparePageToolScriptArguments } from "./page-tool-request.js";

vi.mock("./computer-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerLifecycleModule>()),
  acquireComputerExecutionLease: async () => null,
  acquireDedicatedScreenLeaseFence: async () => null,
  provisionComputer: async () => ({ id: "computer-1", kind: "desktop" }),
}));

vi.mock("./auto-review.js", async (importOriginal) => ({
  ...(await importOriginal<typeof AutoReviewModule>()),
  resolveAutoReviewChecker: () => ({ provider: "scripted", model: "checker" }),
  isAutoReviewCheckerConfigured: () => true,
  runAutoReviewJudge: vi.fn(),
}));

type Effect = {
  id: string;
  spaceId: string;
  runId?: string;
  kind: string;
  idempotencyKey: string;
  status: string;
  request: unknown;
  result?: unknown;
  reviewDecision?: string;
};

type ToolCall = {
  name: string;
  args: Record<string, unknown>;
  executionId: string;
};
type MemoryDocuments = Map<string, { id: string; path: string; content: string; revision: number }>;

function fixture(
  runId = "run-1",
  options: {
    catchToolErrors?: boolean;
    contextStrategy?: AgentContextStrategy;
    toolResultHistory?: boolean;
    ticketBoard?: boolean;
    secrets?: string[];
    semanticMemory?: SemanticMemoryProvider;
    memoryDocuments?: MemoryDocuments;
  } = {},
) {
  const effects: Effect[] = [];
  const results: unknown[] = [];
  const scratchpadRows: Array<{
    id: string;
    spaceId: string;
    botId: string;
    userId: string;
    title: string;
    status: string;
    notes: string;
    createdAt: Date;
    updatedAt: Date;
  }> = [];
  const run = {
    id: runId,
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger: "user",
    leaseFence: 0,
  };
  const now = new Date("2026-01-01T00:00:00.000Z");
  const ticketRow = {
    id: "ticket-1",
    boardId: "board-1",
    spaceId: run.spaceId,
    number: 1,
    title: "Original",
    description: null,
    status: "todo",
    priority: "normal",
    assigneeBotId: run.botId,
    createdByBotId: null,
    createdByUserId: "other-member",
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  const ticketChanges: unknown[] = [];
  const memoryDocuments = options.memoryDocuments ?? new Map();
  const memoryHistory: MemoryCommitRequest[] = [];
  const memoryReceipts = new Map<string, MemoryRevision>();
  const memoryKey = (request: MemoryReadRequest, context: AdapterContext) =>
    JSON.stringify([context.spaceId, context.userId, request.scope, request.botId, request.path]);
  const memoryRead = vi.fn(async (request: MemoryReadRequest, context: AdapterContext) => {
    if (request.path === undefined) {
      const scoped = JSON.stringify([
        context.spaceId,
        context.userId,
        request.scope,
        request.botId,
      ]);
      return {
        documents: [...memoryDocuments]
          .filter(([key]) => key.startsWith(`${scoped.slice(0, -1)},`))
          .map(([, document]) => ({ ...document })),
      };
    }
    const document = memoryDocuments.get(memoryKey(request, context));
    return { documents: document ? [{ ...document }] : [] };
  });
  const receiptKey = (request: MemoryCommitReceiptRequest, context: AdapterContext) =>
    JSON.stringify([
      memoryKey(request, context),
      request.idempotencyKey,
      request.sourceRunId,
      request.sourceThreadId,
    ]);
  const readCommitReceipt = vi.fn(
    async (request: MemoryCommitReceiptRequest, context: AdapterContext) =>
      memoryReceipts.get(receiptKey(request, context)),
  );
  const persistMemory = async (request: MemoryCommitRequest, context: AdapterContext) => {
    const key = memoryKey(request, context);
    const previous = memoryDocuments.get(key);
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== (previous?.revision ?? 0)
    )
      throw new Error(MEMORY_REVISION_CONFLICT_ERROR);
    const document = {
      id: previous?.id ?? `document-${memoryDocuments.size + 1}`,
      path: request.path,
      content: request.content,
      revision: (previous?.revision ?? 0) + 1,
    };
    memoryDocuments.set(key, document);
    memoryHistory.push({ ...request });
    if (request.idempotencyKey) {
      memoryReceipts.set(
        receiptKey({ ...request, idempotencyKey: request.idempotencyKey }, context),
        { ...document },
      );
    }
    return { ...document };
  };
  const memoryCommit = vi.fn(persistMemory);
  const externalEffect = {
    findMany: vi.fn(
      async ({
        where,
      }: {
        where?: { id?: string; spaceId?: string; runId?: string; status?: string; kind?: string };
      } = {}) =>
        effects.filter((effect) => {
          if (where?.status && effect.status !== where.status) return false;
          if (where?.kind && effect.kind !== where.kind) return false;
          if (where?.spaceId && effect.spaceId !== where.spaceId) return false;
          if (where?.runId && effect.runId && effect.runId !== where.runId) return false;
          if (where?.id && effect.id !== where.id) return false;
          return true;
        }),
    ),
    findUnique: vi.fn(
      async ({ where }: { where: { id?: string; idempotencyKey?: string } }) =>
        effects.find((effect) =>
          where.id ? effect.id === where.id : effect.idempotencyKey === where.idempotencyKey,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Omit<Effect, "id"> & { id?: string } }) => {
      const effect = { ...data, id: data.id ?? `effect-${effects.length + 1}` };
      effects.push(effect);
      return { ...effect };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Effect> }) => {
      Object.assign(effects.find((effect) => effect.id === where.id)!, data);
    }),
    deleteMany: vi.fn(async () => ({ count: 0 })),
    updateMany: vi.fn(
      async ({ where, data }: { where: { id: string; status: string }; data: Partial<Effect> }) => {
        const effect = effects.find(
          (effect) => effect.id === where.id && effect.status === where.status,
        );
        if (!effect) return { count: 0 };
        Object.assign(effect, data);
        return { count: 1 };
      },
    ),
  };
  const prisma = {
    chatGroup: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
    run: {
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async () => run),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const bots = [
          { id: "bot-2", spaceId: run.spaceId, userId: run.userId, archivedAt: null },
          { id: "foreign-bot", spaceId: run.spaceId, userId: "other-member", archivedAt: null },
        ];
        return (
          bots.find((bot) =>
            Object.entries(where).every(
              ([key, value]) => value === undefined || bot[key as keyof typeof bot] === value,
            ),
          ) ?? null
        );
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === run.botId ? { spaceId: run.spaceId, disabledBuiltinTools: [] } : null,
      ),
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: "Assistant",
        title: "Assistant",
        description: "Test assistant",
        computerId: "computer-1",
        computer: { id: "computer-1", scope: "dedicated" },
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      count: vi.fn(async () => 1),
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: { findUniqueOrThrow: vi.fn(async () => ({ id: run.threadId, groupId: null })) },
    message: { findMany: vi.fn(async () => []) },
    event: { findMany: vi.fn(async () => []) },
    steeringMessage: { findFirst: vi.fn(async () => null) },
    task: {
      findUniqueOrThrow: vi.fn(async () => ({ id: run.taskId, prompt: "Update shared state" })),
    },
    connection: { findMany: vi.fn(async () => []) },
    spaceMember: { findUnique: vi.fn(async () => null) },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
    userModelCredential: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    secret: { findMany: vi.fn(async () => []) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "scripted",
        defaultModelId: "scripted",
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []) },
    agentSecret: { findMany: vi.fn(async () => []) },
    botSecret: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: {
      findMany: vi.fn(async () => scratchpadRows),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            spaceId: string;
            botId: string;
            userId: string;
            title: string;
            status: string;
            notes: string;
          };
        }) => {
          const now = new Date("2026-09-14T00:00:00.000Z");
          const row = {
            id: `scratch-${scratchpadRows.length + 1}`,
            ...data,
            createdAt: now,
            updatedAt: now,
          };
          scratchpadRows.push(row);
          return row;
        },
      ),
    },
    actionApprovalRule: { findMany: vi.fn(async (): Promise<ActionApprovalRule[]> => []) },
    actionAutoReviewPreference: { findUnique: vi.fn(async () => ({ enabled: false })) },
    externalEffect,
    board: {
      findUnique: vi.fn(async () => ({
        id: "board-1",
        spaceId: run.spaceId,
        ticketPrefix: "WORK",
      })),
    },
    ticket: {
      findFirst: vi.fn(async () => ({ ...ticketRow })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(ticketRow, data);
        return { ...ticketRow };
      }),
    },
    $transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => callback(prisma),
  };
  const pauseRunForInput = vi.fn(async () => {
    run.status = "waiting_input";
    return true;
  });
  const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
  const shutdown = new AbortController();
  let calls: ToolCall[] = [];
  let beforeTool: (() => void) | undefined;
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest) {
    for (const call of calls) {
      beforeTool?.();
      try {
        const result = await request.executeTool!(call.name, call.args, call.executionId);
        results.push(result);
      } catch (error) {
        if (!options.catchToolErrors) throw error;
        results.push({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    yield { type: "done" as const, text: "Done" };
  });
  const executor = createRunExecutor({
    prisma,
    ticketBoardEnabled: options.ticketBoard,
    onTicketChange: async (change: unknown) => {
      ticketChanges.push(change);
    },
    contextStrategy: options.contextStrategy,
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run: runtimeRun },
    connector: {
      discoverTools: async () =>
        options.toolResultHistory
          ? [
              {
                name: "evidence_read",
                description: "Read a stored connector result",
                inputSchema: { type: "object" },
                readOnly: true,
                route: { connectorId: "evidence", toolName: "read" },
              },
            ]
          : [],
      resolveCall: async () => undefined,
      execute: async function* () {},
    },
    sandbox: { describe: () => ({ capabilities: { graphical: false } }) },
    memory: {
      describe: () => ({ capabilities: {} }),
      read: memoryRead,
      search: async () => [],
      commit: memoryCommit,
      commitWithOutcome: async (request: MemoryCommitRequest, context: AdapterContext) => {
        const before = memoryHistory.length;
        const revision = await memoryCommit(request, context);
        return { revision, written: memoryHistory.length !== before };
      },
      readCommitReceipt,
      exportMarkdown: async function* () {},
    },
    memoryProviders: {
      resolve: async () =>
        options.semanticMemory
          ? { provider: options.semanticMemory, defaultScope: "isolated" }
          : null,
    },
    events: { append: vi.fn(async () => undefined), pauseRunForInput, finalizeRun },
    jobs: { enqueue: vi.fn(async () => undefined) },
    secrets: options.secrets ?? [],
    shutdownSignal: shutdown.signal,
  } as unknown as Parameters<typeof createRunExecutor>[0]);

  return {
    prisma,
    effects,
    results,
    scratchpadRows,
    ticketRow,
    ticketChanges,
    memoryCommit,
    memoryRead,
    memoryDocuments,
    memoryHistory,
    readCommitReceipt,
    persistMemory,
    externalEffect,
    runtimeRun,
    pauseRunForInput,
    shutdown,
    setBeforeTool(callback: () => void) {
      beforeTool = callback;
    },
    setCalls(next: ToolCall[]) {
      calls = next;
    },
    async run() {
      run.status = "queued";
      await executor.continueRun(run.id, "worker-1");
      expect(runtimeRun).toHaveBeenCalled();
      expect(prisma.attempt.update).not.toHaveBeenCalled();
      expect(finalizeRun).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
    },
  };
}

describe("ticket tool caller identity", () => {
  it("uses the Run caller for a ticket edit despite a forged model user", async () => {
    const f = fixture("run-ticket-caller", { ticketBoard: true });
    f.setCalls([
      {
        name: "ticket_update",
        args: {
          id: "ticket-1",
          title: "Updated",
          ownerBotId: "bot-2",
          userId: "other-member",
        },
        executionId: "ticket-edit",
      },
    ]);
    await f.run();
    expect(f.results).toEqual([
      expect.objectContaining({
        ticket: expect.objectContaining({
          id: "ticket-1",
          title: "Updated",
          assigneeBotId: "bot-2",
        }),
      }),
    ]);
    expect(f.ticketChanges).toEqual([
      expect.objectContaining({ ticketId: "ticket-1", wakeAssignee: true }),
    ]);
  });

  it("rejects a forged model caller selecting another member's bot", async () => {
    const f = fixture("run-ticket-foreign-owner", { ticketBoard: true });
    f.setCalls([
      {
        name: "ticket_update",
        args: {
          id: "ticket-1",
          title: "Must not land",
          ownerBotId: "foreign-bot",
          userId: "other-member",
        },
        executionId: "ticket-edit",
      },
    ]);
    await f.run();
    expect(f.results).toEqual([{ error: "Unknown bot." }]);
    expect(f.ticketRow.title).toBe("Original");
    expect(f.ticketChanges).toEqual([]);
    expect(f.effects).toEqual([
      expect.objectContaining({
        status: "completed",
        result: { error: "Unknown bot." },
      }),
    ]);
  });
});

describe("Page tool execution boundary", () => {
  it("rejects malformed Unicode and measures source in UTF-8 bytes", () => {
    for (const invalid of ["\ud800", "\udc00"]) {
      for (const args of [
        { title: "Plan", source: invalid },
        { title: invalid, source: "src" },
        { pageId: invalid },
        { pageId: "page-1", edits: [{ find: "before", replace: invalid }] },
      ]) {
        expect(preparePageToolRequest(args, [])).toMatchObject({ ok: false });
      }
    }
    expect(
      preparePageToolRequest({ title: "Page", source: "中".repeat(90_000) }, []),
    ).toMatchObject({ ok: false });
    expect(
      preparePageToolRequest({ pageId: "page-1", edits: [{ find: "before", replace: "😀" }] }, []),
    ).toMatchObject({ ok: true, mode: "write" });
  });

  it("does not treat raw help objects as a safe scripted rejection marker", () => {
    const secret = "fixture-page-script-credential";
    const raw = { help: { credential: secret }, source: secret };
    for (const revalidate of [true, false]) {
      const safe = preparePageToolScriptArguments(raw, [secret], revalidate);
      expect(safe).toEqual({ help: {} });
      expect(JSON.stringify(safe)).not.toContain(secret);
    }
  });

  it.each(["before-receipt-read", "before-finalize"] as const)(
    "replays the same committed Page if an older worker settles it %s",
    async (timing) => {
      const runId = "run-page-race";
      const f = fixture(runId, { catchToolErrors: true });
      const args = { title: "Inventory", source: "valid fixture" };
      const result = { pageId: "page-1", version: 1, title: "Inventory" };
      const effect: Effect = {
        id: "effect-page",
        spaceId: "space-1",
        runId,
        kind: "save_page",
        idempotencyKey: toolEffectIdempotencyKey(runId, "save_page", args),
        status: "intended",
        request: args,
      };
      f.effects.push(effect);
      const findFirst = vi.fn(async ({ where }: { where: { status?: string } }) => {
        if (where.status === "completed")
          return effect.status === "completed" ? { ...effect } : null;
        const receipt = { kind: "page_save", saved: result, cardEventSeq: null };
        effect.status = "completed";
        effect.result = result;
        return { ...effect, result: timing === "before-finalize" ? receipt : result };
      });
      Object.assign(f.externalEffect, { findFirst });
      f.setCalls([{ name: "save_page", args, executionId: "recovered" }]);

      await f.run();

      expect(f.results).toEqual([result]);
      expect(f.effects).toHaveLength(1);
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: effect.id, runId, status: "completed" }),
        }),
      );
    },
  );

  it("keeps help and ordinary reads effectless and rejects known secrets before persistence", async () => {
    const secret = "fixture-page-key-unique";
    const f = fixture("run-private-pages", { secrets: [secret] });
    const source = vi.fn(async () => ({
      id: "page-1",
      title: "Page title",
      currentVersion: 2,
      versions: [{ source: `read ${secret}` }],
    }));
    Object.assign(f.prisma, { page: { findFirst: source } });
    f.setCalls([
      { name: "save_page", args: { help: true }, executionId: "guide" },
      { name: "save_page", args: { pageId: "page-1", source: "", edits: [] }, executionId: "read" },
      {
        name: "save_page",
        args: { title: "Plan", source: `source ${secret}` },
        executionId: "secret",
      },
      {
        name: "save_page",
        args: { pageId: "page-1", edits: [{ find: "old", replace: secret }] },
        executionId: "edit",
      },
      { name: "save_page", args: { title: "Plan", source: "bad\0source" }, executionId: "nul" },
    ]);
    await f.run();

    expect(f.results[0]).toHaveProperty("guide", expect.stringContaining("Page"));
    expect(f.results[1]).toMatchObject({ pageId: "page-1", source: "read [redacted]" });
    expect(f.results[2]).toMatchObject({
      unchanged: true,
      error: expect.stringContaining("secret"),
    });
    expect(f.results[3]).toMatchObject({
      unchanged: true,
      error: expect.stringContaining("secret"),
    });
    expect(f.results[4]).toMatchObject({
      unchanged: true,
      error: expect.stringContaining("Invalid"),
    });
    expect(source).toHaveBeenCalledTimes(1);
    expect(f.effects).toEqual([]);
    expect(JSON.stringify(f.results)).not.toContain(secret);
  });
});

describe("history context capabilities", () => {
  it.each([
    ["holding_list", "items", "notes"],
    ["list_files", "entries", "path"],
    ["schedule_list", "routines", "prompt"],
  ] as const)(
    "pages %s without a connector or message history",
    async (name, collection, field) => {
      const f = fixture("list", { contextStrategy: "current", secrets: ["private-value"] });
      const pages: string[] = [];
      const rows = Array.from({ length: 25 }, (_, index) => ({
        [field]: index === 0 ? "private-value" : `Item ${index}: ${"details ".repeat(100)}`,
      }));
      const result = { [collection]: rows };
      const offered: string[] = [];
      f.runtimeRun.mockImplementationOnce(async function* (request) {
        offered.push(...request.tools.map((tool) => tool.name));
        const ref = await request.storeToolResult!({ name, executionId: "list", result });
        let next: Record<string, unknown> | undefined = ref?.arguments;
        while (next && pages.length < 16) {
          const page = (await request.executeTool!(
            "read_history",
            next,
            `page-${pages.length}`,
          )) as {
            toolResult: { text: string };
            nextRead?: Record<string, unknown>;
          };
          pages.push(page.toolResult.text);
          next = page.nextRead;
        }
        await request.executeTool!("read_history", { toolResultId: "unrelated" }, "other");
        yield { type: "done", text: "Done" };
      });
      await f.run();
      expect(offered).toContain("read_history");
      expect(offered).not.toContain("search_history");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.join("")).not.toContain("private-value");
      expect(JSON.parse(pages.join(""))[collection].slice(1)).toEqual(rows.slice(1));
      expect(f.prisma.$queryRaw).not.toHaveBeenCalled();
    },
  );

  it("rejects current-strategy message reads before querying stored history", async () => {
    const f = fixture("run-current-history", {
      contextStrategy: "current",
      catchToolErrors: true,
      toolResultHistory: true,
    });
    f.setCalls([
      {
        name: "read_history",
        args: { messageId: "earlier", direction: "older", linkedRunId: "linked" },
        executionId: "message",
      },
      {
        name: "read_history",
        args: { messageId: "earlier", contextStrategy: "cache-aware" },
        executionId: "untrusted-strategy",
      },
      {
        name: "read_history",
        args: { messageId: "earlier", toolResultId: "stored" },
        executionId: "mixed-reference",
      },
      {
        name: "read_history",
        args: { toolResultId: "stored", direction: "older" },
        executionId: "invalid-result-pagination",
      },
      {
        name: "read_history",
        args: { historyReference: { tool: "read_history", arguments: { toolResultId: "stored" } } },
        executionId: "nested-reference",
      },
    ]);
    await f.run();
    expect(f.results.slice(0, 2)).toEqual([
      { untrusted: true, error: "Use toolResultId to read a stored tool result." },
      { untrusted: true, error: "Use toolResultId to read a stored tool result." },
    ]);
    for (const result of f.results.slice(2)) {
      expect(result).toHaveProperty("error", expect.stringContaining("Choose one source"));
    }
    expect(f.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(["retrieval", "snapshots", "cache-aware"] as const)(
    "retains message history reads for the %s strategy",
    async (contextStrategy) => {
      const f = fixture(`run-${contextStrategy}-history`, { contextStrategy });
      f.setCalls([
        {
          name: "read_history",
          args: { messageId: "earlier", direction: "older", linkedRunId: "linked" },
          executionId: "message",
        },
      ]);
      await f.run();
      expect(f.prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(f.results).toEqual([expect.objectContaining({ untrusted: true, messages: [] })]);
    },
  );
});

describe("mutating tool effect idempotency keys", () => {
  it("appends facts with normalized paths, revisions and run provenance", async () => {
    const f = fixture("run-append");
    f.setCalls([
      { name: "remember", args: { path: "   ", content: "first fact" }, executionId: "first" },
      {
        name: "remember",
        args: { path: " MEMORY.md ", content: "second fact" },
        executionId: "second",
      },
    ]);

    await f.run();

    expect([...f.memoryDocuments.values()]).toEqual([
      { id: "document-1", path: "MEMORY.md", content: "first fact\nsecond fact\n", revision: 2 },
    ]);
    expect(f.memoryHistory).toEqual([
      expect.objectContaining({
        expectedRevision: 0,
        sourceRunId: "run-append",
        sourceThreadId: "thread-1",
      }),
      expect.objectContaining({
        expectedRevision: 1,
        sourceRunId: "run-append",
        sourceThreadId: "thread-1",
      }),
    ]);
    expect(
      f.memoryCommit.mock.calls.every(
        ([, context]) => context.spaceId === "space-1" && context.userId === "user-1",
      ),
    ).toBe(true);
    expect(f.effects.every((effect) => effect.status === "completed")).toBe(true);
  });

  it("finishes an empty fact without creating a memory document or revision", async () => {
    const f = fixture();
    f.setCalls([{ name: "remember", args: { content: " \r\n " }, executionId: "empty" }]);
    await f.run();
    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.memoryHistory).toHaveLength(0);
    expect(f.memoryDocuments.size).toBe(0);
    expect(f.results).toEqual([{ ok: true }]);
    expect(f.effects[0]?.status).toBe("completed");
  });

  it("redacts saved memory before escaping and budgeting the model context", async () => {
    const secret = "fixture-<A&B>";
    const shortSecret = "X!";
    const path = `Preferences ${secret}.md`;
    const content = `${"x".repeat(33_000)}\nUse ${secret} and ${shortSecret}.`;
    const f = fixture("run-memory-redaction", { secrets: [secret, shortSecret] });
    await f.persistMemory({ scope: "bot", botId: "bot-1", path, content, expectedRevision: 0 }, {
      spaceId: "space-1",
      userId: "user-1",
    } as AdapterContext);

    await f.run();

    const instructions = f.runtimeRun.mock.lastCall?.[0].instructions ?? "";
    const block =
      instructions.match(
        /Durable memory saved by this user or bot follows\.[\s\S]+?<\/durable_memory>/,
      )?.[0] ?? "";
    expect.soft(block.includes("## bot: Preferences [redacted].md (revision 1)")).toBe(true);
    expect.soft(block.includes("Use [redacted] and [redacted].")).toBe(true);
    expect.soft(Buffer.byteLength(block, "utf8")).toBe(32 * 1024);
    expect(f.memoryHistory[0]).toMatchObject({ path, content });
  });

  describe("explicit Bot memory correction", () => {
    const correction = {
      name: "remember",
      args: {
        path: "Preferences.md",
        content: "Use metric units",
        correction: { original: "Use imperial units", expectedRevision: 1 },
      },
      executionId: "correct-fact",
    };
    const original = "  Keep this section\r\nUse imperial units\r\nFollow up  ";
    const updated = "  Keep this section\r\nUse metric units\r\nFollow up  ";

    async function fixtureWithMemory(content = original, path = correction.args.path) {
      const f = fixture("run-correct");
      await f.persistMemory({ scope: "bot", botId: "bot-1", path, content, expectedRevision: 0 }, {
        spaceId: "space-1",
        userId: "user-1",
      } as AdapterContext);
      return f;
    }

    it("replaces the exact old text and injects the corrected revision into a later run", async () => {
      const path = "Preferences & <units &lt;>.md";
      const exactOld = "Use <imperial> units &lt;";
      const content = "Use <metric> units & distances";
      const source = original.replace(correction.args.correction.original, exactOld);
      const corrected = source.replace(exactOld, content);
      const f = await fixtureWithMemory(source, path);
      f.setCalls([
        {
          ...correction,
          args: { path, content, correction: { original: exactOld, expectedRevision: 1 } },
        },
      ]);
      await f.run();
      const before = f.runtimeRun.mock.lastCall?.[0].instructions;
      expect(before).toContain("Use &lt;imperial&gt; units &amp;lt;");
      expect(f.results).toEqual([{ ok: true, path, revision: 2 }]);
      expect(f.memoryHistory.map((entry) => entry.content)).toEqual([source, corrected]);

      const later = fixture("run-after-correction", { memoryDocuments: f.memoryDocuments });
      await later.run();
      const request = later.runtimeRun.mock.lastCall?.[0];
      expect(request?.instructions).toContain(
        "## bot: Preferences &amp; &lt;units &amp;lt;&gt;.md (revision 2)\n" +
          "  Keep this section\r\nUse &lt;metric&gt; units &amp; distances\r\nFollow up  ",
      );
      expect(request?.instructions).not.toContain("(revision 1)");
      expect(request?.instructions).not.toContain("Use &lt;imperial&gt; units &amp;lt;");
    });

    it("reports a missing correction path without changing memory", async () => {
      const f = await fixtureWithMemory(original, "Preferences & units.md");
      f.setCalls([
        { ...correction, args: { ...correction.args, path: "Preferences &amp; units.md" } },
      ]);
      await f.run();

      expect(f.results).toEqual([
        { error: "Bot memory document not found. Check the exact path before correcting it." },
      ]);
      expect(f.memoryCommit).not.toHaveBeenCalled();
    });

    it.each([
      ["missing original", { correction: { original: "Missing", expectedRevision: 1 } }],
      ["stale revision", { correction: { original: "Use imperial units", expectedRevision: 2 } }],
      ["blank replacement", { content: " \r\n" }],
      ["NUL in replacement", { content: "new\0text" }],
      ["invalid Unicode", { content: "\ud800" }],
      ["no target path", { path: undefined }],
      ["outside Bot", { botId: "other-bot" }],
      ["outside user", { userId: "other-user" }],
      ["outside Space", { spaceId: "other-space" }],
      ["invalid correction", { correction: null }],
    ] as const)("does not write or append with %s", async (_case, args) => {
      const f = await fixtureWithMemory();
      f.setCalls([{ ...correction, args: { ...correction.args, ...args } }]);
      await f.run();
      expect(f.results).toEqual([expect.objectContaining({ error: expect.any(String) })]);
      expect(f.memoryCommit).not.toHaveBeenCalled();
      expect(f.memoryHistory.map((entry) => entry.content)).toEqual([original]);
    });

    it("does not create a new revision for an identical replacement", async () => {
      const f = await fixtureWithMemory();
      f.setCalls([{ ...correction, args: { ...correction.args, content: "Use imperial units" } }]);
      await f.run();
      expect(f.memoryCommit).not.toHaveBeenCalled();
      expect(f.results).toEqual([
        { ok: true, path: "Preferences.md", revision: 1, unchanged: true },
      ]);
    });

    it("does not retry a correction against a concurrent edit", async () => {
      const f = await fixtureWithMemory();
      const competing = `${original}\r\nNew detail from another writer`;
      f.memoryCommit.mockImplementationOnce(async (request, context) => {
        await f.persistMemory(
          { ...request, content: competing, idempotencyKey: undefined },
          context,
        );
        throw new Error(MEMORY_REVISION_CONFLICT_ERROR);
      });
      f.setCalls([correction]);
      await f.run();
      expect(f.results).toEqual([
        {
          error: expect.stringContaining("Read the latest version"),
          currentRevision: 2,
        },
      ]);
      expect(f.memoryCommit).toHaveBeenCalledOnce();
      expect(f.memoryHistory.map((entry) => entry.content)).toEqual([original, competing]);
    });

    it("recovers the original correction receipt without overwriting a later edit", async () => {
      const f = await fixtureWithMemory();
      const update = f.externalEffect.updateMany.getMockImplementation()!;
      f.externalEffect.updateMany.mockImplementation(async (request) =>
        request.data.status === "completed" ? { count: 0 } : update(request),
      );
      f.setCalls([correction]);
      await f.run();
      expect(f.results[0]).toMatchObject({ uncertain: true });
      expect(f.memoryHistory.map((entry) => entry.content)).toEqual([original, updated]);

      const [request, context] = f.memoryCommit.mock.calls[0]!;
      await f.persistMemory(
        { ...request, content: "Later edit", expectedRevision: 2, idempotencyKey: undefined },
        context,
      );
      f.externalEffect.updateMany.mockImplementation(update);
      f.setCalls([{ ...correction, executionId: "after-restart" }]);
      await f.run();

      expect(f.memoryCommit).toHaveBeenCalledOnce();
      expect(f.memoryHistory.map((entry) => entry.content)).toEqual([
        original,
        updated,
        "Later edit",
      ]);
      expect(f.results.at(-1)).toEqual({ ok: true, path: "Preferences.md", revision: 2 });
    });
  });

  it.each([1, 2])(
    "re-reads after %i conflicts and preserves competing facts",
    async (conflicts) => {
      const f = fixture();
      for (let i = 0; i < conflicts; i += 1) {
        f.memoryCommit.mockImplementationOnce(async (request, context) => {
          await f.persistMemory({ ...request, content: `competing fact ${i}\n` }, context);
          throw new Error(MEMORY_REVISION_CONFLICT_ERROR);
        });
      }
      f.setCalls([{ name: "remember", args: { content: "new fact" }, executionId: "append" }]);
      await f.run();
      expect(f.memoryCommit).toHaveBeenCalledTimes(conflicts + 1);
      expect(f.memoryCommit.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          content: `competing fact ${conflicts - 1}\nnew fact\n`,
          expectedRevision: conflicts,
        }),
      );
      expect(f.results).toEqual([{ ok: true }]);
    },
  );

  it("surfaces the third conflict without a fourth read or commit", async () => {
    const f = fixture("run-conflicts", { catchToolErrors: true });
    f.memoryCommit.mockRejectedValue(new Error(MEMORY_REVISION_CONFLICT_ERROR));
    f.setCalls([{ name: "remember", args: { content: "fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryCommit).toHaveBeenCalledTimes(3);
    expect(
      f.memoryRead.mock.calls.filter(([request]) => request.path === "MEMORY.md"),
    ).toHaveLength(3);
    expect(f.results).toEqual([{ error: MEMORY_REVISION_CONFLICT_ERROR }]);
    expect(f.memoryHistory).toHaveLength(0);
    expect(f.effects.every((effect) => effect.status !== "completed")).toBe(true);
  });

  it("does not retry unrelated storage errors", async () => {
    const f = fixture("run-storage-error", { catchToolErrors: true });
    f.memoryCommit.mockRejectedValue(new Error("storage unavailable"));
    f.setCalls([{ name: "remember", args: { content: "fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.results).toEqual([{ error: "storage unavailable" }]);
  });

  it("does not commit or retry when reading memory fails", async () => {
    const f = fixture("run-read-error", { catchToolErrors: true });
    const read = f.memoryRead.getMockImplementation()!;
    f.memoryRead.mockImplementation(async (request, context) => {
      if (request.path) throw new Error("read unavailable");
      return read(request, context);
    });
    f.setCalls([{ name: "remember", args: { content: "fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryRead.mock.calls.filter(([request]) => request.path)).toHaveLength(1);
    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.results).toEqual([{ error: "read unavailable" }]);
  });

  it("preserves facts from concurrent runs by re-reading their shared document", async () => {
    const first = fixture("run-race-first");
    const second = fixture("run-race-second");
    const read = first.memoryRead.getMockImplementation()!;
    let snapshots = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.memoryRead.mockImplementation(async (request, context) => {
      const snapshot = await read(request, context);
      if (request.path) {
        snapshots += 1;
        if (snapshots === 2) release();
        if (snapshots <= 2) await bothRead;
      }
      return snapshot;
    });
    second.memoryRead.mockImplementation((request, context) => first.memoryRead(request, context));
    second.memoryCommit.mockImplementation((request, context) =>
      first.memoryCommit(request, context),
    );
    first.setCalls([{ name: "remember", args: { content: "first fact" }, executionId: "first" }]);
    second.setCalls([
      { name: "remember", args: { content: "second fact" }, executionId: "second" },
    ]);

    await Promise.all([first.run(), second.run()]);

    expect(snapshots).toBe(3);
    expect(first.memoryCommit).toHaveBeenCalledTimes(3);
    expect(first.memoryHistory).toHaveLength(2);
    expect([...first.memoryDocuments.values()]).toEqual([
      expect.objectContaining({ revision: 2, content: "first fact\nsecond fact\n" }),
    ]);
    expect(first.memoryHistory.map((request) => request.sourceRunId)).toEqual([
      "run-race-first",
      "run-race-second",
    ]);
    expect(
      [...first.effects, ...second.effects].every((effect) => effect.status === "completed"),
    ).toBe(true);
  });

  it("stops before a tool entry when cancellation has arrived", async () => {
    const f = fixture("run-cancel-entry", { catchToolErrors: true });
    f.setBeforeTool(() => f.shutdown.abort());
    f.setCalls([{ name: "remember", args: { content: "fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryRead.mock.calls.filter(([request]) => request.path)).toHaveLength(0);
    expect(f.memoryCommit).not.toHaveBeenCalled();
  });

  it.each(["remember", "save_shared_memory"])(
    "stops %s after an awaited read when cancellation arrives before commit",
    async (name) => {
      const f = fixture("run-cancel-read", { catchToolErrors: true });
      const read = f.memoryRead.getMockImplementation()!;
      f.memoryRead.mockImplementation(async (request, context) => {
        const snapshot = await read(request, context);
        if (request.path) {
          f.shutdown.abort();
          expect(context.signal.aborted).toBe(true);
        }
        return snapshot;
      });
      f.setCalls([{ name, args: { path: "MEMORY.md", content: "fact" }, executionId: "append" }]);
      await f.run();
      expect(f.memoryCommit).not.toHaveBeenCalled();
      expect(f.memoryHistory).toHaveLength(0);
      expect(f.effects.every((effect) => effect.status !== "completed")).toBe(true);
    },
  );

  it("retains a commit already started when cancellation arrives", async () => {
    const f = fixture("run-cancel-commit", { catchToolErrors: true });
    f.memoryCommit.mockImplementationOnce(async (request, context) => {
      const document = await f.persistMemory(request, context);
      f.shutdown.abort();
      return document;
    });
    f.setCalls([{ name: "remember", args: { content: "fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryHistory).toHaveLength(1);
    expect([...f.memoryDocuments.values()][0]?.content).toBe("fact\n");
  });

  it("deduplicates a persisted write with a lost response on a later permitted invocation", async () => {
    const first = fixture("run-lost-response", { catchToolErrors: true });
    first.memoryCommit.mockImplementationOnce(async (request, context) => {
      await first.persistMemory(request, context);
      throw new Error("response lost after commit");
    });
    const call = { name: "remember", args: { content: "durable fact" }, executionId: "append" };
    first.setCalls([call]);
    await first.run();
    expect(first.results).toEqual([{ error: "response lost after commit" }]);
    expect(first.memoryHistory).toHaveLength(1);
    expect(first.memoryCommit).toHaveBeenCalledOnce();

    const later = fixture("run-later-permitted");
    for (const [key, document] of first.memoryDocuments) later.memoryDocuments.set(key, document);
    later.setCalls([call]);
    await later.run();
    expect(later.memoryRead.mock.calls.some(([request]) => request.path === "MEMORY.md")).toBe(
      true,
    );
    expect(later.memoryCommit).not.toHaveBeenCalled();
    expect([...later.memoryDocuments.values()][0]?.revision).toBe(1);
    expect(later.results).toEqual([{ ok: true }]);
  });

  it("returns uncertainty if the effect result cannot be persisted after the memory commit", async () => {
    const f = fixture("run-effect-result");
    const update = f.externalEffect.updateMany.getMockImplementation()!;
    f.externalEffect.updateMany.mockImplementation(async (request) =>
      request.data.status === "completed" ? { count: 0 } : update(request),
    );
    f.setCalls([{ name: "remember", args: { content: "durable fact" }, executionId: "append" }]);
    await f.run();
    expect(f.memoryHistory).toHaveLength(1);
    expect(f.results).toEqual([expect.objectContaining({ uncertain: true })]);
    expect(f.effects.every((effect) => effect.status !== "completed")).toBe(true);
  });

  it.each([
    ["remember", "executing"],
    ["save_shared_memory", "executing"],
    ["save_shared_memory", "uncertain"],
  ])(
    "recovers a %s revision from a %s effect without replacing a later edit",
    async (name, status) => {
      const f = fixture("run-recover-memory");
      const call = {
        name,
        args: { path: "MEMORY.md", content: "original" },
        executionId: "first-save",
      };
      const update = f.externalEffect.updateMany.getMockImplementation()!;
      f.externalEffect.updateMany.mockImplementation(async (request) =>
        request.data.status === "completed" ? { count: 0 } : update(request),
      );
      f.setCalls([call]);
      await f.run();
      expect(f.memoryHistory).toHaveLength(1);
      expect(f.results[0]).toMatchObject({ uncertain: true });
      f.effects[0]!.status = status;

      const [request, context] = f.memoryCommit.mock.calls[0]!;
      await f.persistMemory(
        { ...request, content: "later edit", expectedRevision: 1, idempotencyKey: undefined },
        context,
      );
      f.externalEffect.updateMany.mockImplementation(update);
      f.setCalls([{ ...call, executionId: "after-restart" }]);
      await f.run();

      expect(f.memoryCommit).toHaveBeenCalledOnce();
      expect(f.readCommitReceipt).toHaveBeenCalledOnce();
      expect(f.memoryHistory).toHaveLength(2);
      expect([...f.memoryDocuments.values()][0]).toMatchObject({
        content: "later edit",
        revision: 2,
      });
      const expected =
        name === "remember" ? { ok: true } : { ok: true, path: "MEMORY.md", revision: 1 };
      expect(f.results.at(-1)).toEqual(expected);
      expect(f.effects[0]).toMatchObject({ status: "completed", result: expected });
    },
  );

  it("does not re-execute a legacy intended save with no bound receipt", async () => {
    const f = fixture("run-legacy-shared-memory");
    const args = { path: "MEMORY.md", content: "old text" };
    f.effects.push({
      id: "old-write",
      spaceId: "space-1",
      runId: "run-legacy-shared-memory",
      kind: "save_shared_memory",
      idempotencyKey: toolEffectIdempotencyKey(
        "run-legacy-shared-memory",
        "save_shared_memory",
        args,
      ),
      status: "intended",
      request: args,
    });
    f.setCalls([{ name: "save_shared_memory", args, executionId: "retry" }]);
    await f.run();
    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.results).toEqual([expect.objectContaining({ uncertain: true })]);
  });

  it("replays a new memory intent that was recorded before any dispatch", async () => {
    const f = fixture("run-undispatched-memory");
    const args = { path: "MEMORY.md", content: "new fact" };
    f.effects.push({
      id: "memory-write:pre-dispatch",
      spaceId: "space-1",
      runId: "run-undispatched-memory",
      kind: "remember",
      idempotencyKey: toolEffectIdempotencyKey("run-undispatched-memory", "remember", args),
      status: "intended",
      request: args,
    });
    f.setCalls([{ name: "remember", args, executionId: "after-restart" }]);
    await f.run();
    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects[0]).toMatchObject({ status: "completed", result: { ok: true } });
  });

  it("passes the actual Run Bot and configured scope to semantic forgetting", async () => {
    const forget = vi
      .fn<NonNullable<SemanticMemoryProvider["forget"]>>()
      .mockResolvedValue({ ok: true, value: { id: "fact-1", expired: true, reason: null } });
    const f = fixture("run-scoped-forget", {
      semanticMemory: {
        describe: () => ({
          id: "fixture",
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { recall: true, save: true, purgeHistory: true, sharedScope: true },
        }),
        recall: async () => ({ ok: true, value: [] }),
        save: async () => ({ ok: true, value: undefined }),
        purgeHistory: async () => ({ ok: true, value: undefined }),
        forget,
      },
    });
    f.setCalls([
      {
        name: "forget_memory",
        args: { id: "fact-1", entity: "bot/synthetic", scope: "shared", botId: "another-bot" },
        executionId: "forget-once",
      },
    ]);
    await f.run();
    expect(forget).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledWith(
      { id: "fact-1", entity: "bot/synthetic", scope: "isolated", botId: "bot-1" },
      expect.objectContaining({ userId: "user-1", spaceId: "space-1", botId: "bot-1" }),
    );
  });

  it("settles a legacy forget intent without a bound destination or provider call", async () => {
    const forget = vi
      .fn<NonNullable<SemanticMemoryProvider["forget"]>>()
      .mockResolvedValue({ ok: true, value: { id: "fact-1", expired: true, reason: null } });
    const runId = "run-legacy-forget-memory";
    const f = fixture(runId, {
      semanticMemory: {
        describe: () => ({
          id: "fixture",
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { recall: true, save: true, purgeHistory: true, sharedScope: true },
        }),
        recall: async () => ({ ok: true, value: [] }),
        save: async () => ({ ok: true, value: undefined }),
        purgeHistory: async () => ({ ok: true, value: undefined }),
        forget,
      },
    });
    const args = { id: "fact-1" };
    f.prisma.actionApprovalRule.findMany.mockResolvedValue([
      { effect: "require_approval", matchKind: "tool", matchValue: "forget_memory" },
    ]);
    f.effects.push({
      id: "legacy-forget",
      spaceId: "space-1",
      runId,
      kind: "forget_memory",
      idempotencyKey: approvalEffectKey(runId, "forget_memory", args),
      status: "intended",
      request: args,
    });
    f.setCalls([{ name: "forget_memory", args, executionId: "after-restart" }]);
    await f.run();
    expect(f.pauseRunForInput).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(1);
    expect(f.effects[0]).toMatchObject({ status: "completed", result: { unchanged: true } });
  });

  it.each(["intended", "executing"])(
    "does not repeat a semantic save whose %s effect has an unknown outcome",
    async (status) => {
      const save = vi
        .fn<SemanticMemoryProvider["save"]>()
        .mockResolvedValue({ ok: true, value: undefined });
      const f = fixture("run-semantic-memory", {
        semanticMemory: {
          describe: () => ({
            id: "fixture",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { recall: true, save: true, purgeHistory: true, sharedScope: true },
          }),
          recall: async () => ({ ok: true, value: [] }),
          save,
          purgeHistory: async () => ({ ok: true, value: undefined }),
        },
      });
      const args = { content: "synthetic fact" };
      const call = { name: "save_memory", args, executionId: "first-save" };
      const update = f.externalEffect.updateMany.getMockImplementation()!;
      if (status === "intended") {
        f.effects.push({
          id: "legacy-semantic-save",
          spaceId: "space-1",
          runId: "run-semantic-memory",
          kind: "save_memory",
          idempotencyKey: toolEffectIdempotencyKey("run-semantic-memory", "save_memory", args),
          status,
          request: args,
        });
      } else {
        f.externalEffect.updateMany.mockImplementation(async (request) =>
          request.data.status === "completed" ? { count: 0 } : update(request),
        );
        f.setCalls([call]);
        await f.run();
        expect(save).toHaveBeenCalledOnce();
        expect(f.effects[0]?.status).toBe("executing");
        f.externalEffect.updateMany.mockImplementation(update);
      }
      f.setCalls([{ ...call, executionId: "after-restart" }]);
      await f.run();
      expect(save).toHaveBeenCalledTimes(status === "intended" ? 0 : 1);
      expect(f.results.at(-1)).toMatchObject({ uncertain: true });
    },
  );

  it("does not replay an existing uncertain memory effect", async () => {
    const f = fixture("run-uncertain");
    const args = { content: "durable fact" };
    f.effects.push({
      id: "uncertain-1",
      spaceId: "space-1",
      runId: "run-uncertain",
      kind: "remember",
      idempotencyKey: toolEffectIdempotencyKey("run-uncertain", "remember", args),
      status: "uncertain",
      request: args,
    });
    f.setCalls([{ name: "remember", args, executionId: "retry" }]);
    await f.run();
    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.memoryRead.mock.calls.filter(([request]) => request.path)).toHaveLength(0);
    expect(f.results).toEqual([expect.objectContaining({ uncertain: true })]);
  });

  it("executes different tools that share a reused provider tool-call id", async () => {
    const f = fixture("run-a");
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "team preference" },
        executionId: "call_0",
      },
      {
        name: "scratchpad_add",
        args: { title: "follow up with design" },
        executionId: "call_0",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.scratchpadRows).toHaveLength(1);
    expect(f.effects.map((effect) => effect.idempotencyKey)).toEqual([
      toolEffectIdempotencyKey("run-a", "remember", {
        path: "MEMORY.md",
        content: "team preference",
      }),
      toolEffectIdempotencyKey("run-a", "scratchpad_add", {
        title: "follow up with design",
      }),
    ]);
    expect(f.effects.every((effect) => effect.status === "completed")).toBe(true);
    expect(f.results[0]).toEqual({ ok: true });
    expect(f.results[1]).toEqual(
      expect.objectContaining({
        item: expect.objectContaining({ title: "follow up with design" }),
      }),
    );
  });

  it("executes the same provider tool-call id on different runs", async () => {
    const first = fixture("run-1");
    first.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "first bot note" },
        executionId: "call_0",
      },
    ]);
    await first.run();

    const second = fixture("run-2");
    // Shared ExternalEffect table: prior completed rows remain visible by idempotency key.
    second.effects.push(...first.effects);
    second.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "second bot note" },
        executionId: "call_0",
      },
    ]);
    await second.run();

    expect(second.memoryCommit).toHaveBeenCalledOnce();
    expect(second.effects.map((effect) => effect.idempotencyKey)).toEqual([
      toolEffectIdempotencyKey("run-1", "remember", {
        path: "MEMORY.md",
        content: "first bot note",
      }),
      toolEffectIdempotencyKey("run-2", "remember", {
        path: "MEMORY.md",
        content: "second bot note",
      }),
    ]);
    expect(second.results[0]).toEqual({ ok: true });
  });

  it("replays a true retry of the same effect without re-executing", async () => {
    const f = fixture("run-retry");
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "durable fact" },
        executionId: "call_0",
      },
    ]);
    await f.run();
    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects).toHaveLength(1);

    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "durable fact" },
        executionId: "call_0",
      },
    ]);
    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects).toHaveLength(1);
    expect(f.effects[0]?.idempotencyKey).toBe(
      toolEffectIdempotencyKey("run-retry", "remember", {
        path: "MEMORY.md",
        content: "durable fact",
      }),
    );
    expect(f.results[1]).toEqual({ ok: true });
  });

  it("replays the same logical effect when restart assigns a new tool-call id", async () => {
    const f = fixture("run-replay-id");
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "durable fact" },
        executionId: "toolu_abc",
      },
    ]);
    await f.run();
    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects).toHaveLength(1);

    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "durable fact" },
        executionId: "toolu_xyz",
      },
    ]);
    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects).toHaveLength(1);
    expect(f.effects[0]?.idempotencyKey).toBe(
      toolEffectIdempotencyKey("run-replay-id", "remember", {
        path: "MEMORY.md",
        content: "durable fact",
      }),
    );
    expect(f.results[1]).toEqual({ ok: true });
  });

  it("executes the same tool twice in one run when args differ but the provider id is reused", async () => {
    const f = fixture("run-args");
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "first fact" },
        executionId: "call_0",
      },
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "second fact" },
        executionId: "call_0",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledTimes(2);
    expect(f.effects).toHaveLength(2);
    expect(f.effects[0]?.idempotencyKey).not.toBe(f.effects[1]?.idempotencyKey);
    expect(f.results).toEqual([{ ok: true }, { ok: true }]);
  });

  it("replays a legacy bare provider idempotency key for the same run and tool", async () => {
    const f = fixture("run-legacy");
    f.effects.push({
      id: "legacy-1",
      spaceId: "space-1",
      runId: "run-legacy",
      kind: "remember",
      idempotencyKey: "call_0",
      status: "completed",
      request: { path: "MEMORY.md", content: "legacy fact" },
      result: { ok: true, legacy: true },
    });
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "legacy fact" },
        executionId: "call_0",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(1);
    expect(f.results[0]).toEqual({ ok: true, legacy: true });
  });

  it("replays a legacy scoped key that included the provider tool-call id", async () => {
    const args = { path: "MEMORY.md", content: "legacy scoped fact" };
    const f = fixture("run-legacy-scoped");
    f.effects.push({
      id: "legacy-scoped-1",
      spaceId: "space-1",
      runId: "run-legacy-scoped",
      kind: "remember",
      idempotencyKey: legacyScopedToolEffectIdempotencyKey(
        "run-legacy-scoped",
        "remember",
        "call_0",
        args,
      ),
      status: "completed",
      request: args,
      result: { ok: true, legacy: true },
    });
    f.setCalls([
      {
        name: "remember",
        args,
        executionId: "call_0",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(1);
    expect(f.results[0]).toEqual({ ok: true, legacy: true });
  });

  it("does not reuse an incomplete legacy effect when the request differs", async () => {
    const f = fixture("run-legacy-mismatch");
    f.effects.push({
      id: "legacy-open",
      spaceId: "space-1",
      runId: "run-legacy-mismatch",
      kind: "remember",
      idempotencyKey: "call_0",
      status: "intended",
      request: { path: "MEMORY.md", content: "old fact" },
    });
    f.setCalls([
      {
        name: "remember",
        args: { path: "MEMORY.md", content: "new fact" },
        executionId: "call_0",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.effects).toHaveLength(2);
    expect(f.effects[1]?.idempotencyKey).toBe(
      toolEffectIdempotencyKey("run-legacy-mismatch", "remember", {
        path: "MEMORY.md",
        content: "new fact",
      }),
    );
    expect(f.results[0]).toEqual({ ok: true });
  });

  it("records two identical live calls but commits a remembered fact only once", async () => {
    const args = { path: "MEMORY.md", content: "same fact" };
    const f = fixture("run-live-repeat");
    f.setCalls([
      { name: "remember", args, executionId: "call_a" },
      { name: "remember", args, executionId: "call_b" },
    ]);

    await f.run();

    expect(f.memoryCommit).toHaveBeenCalledOnce();
    expect(f.memoryHistory).toHaveLength(1);
    expect(f.effects).toHaveLength(2);
    expect(f.effects[0]?.idempotencyKey).toBe(
      toolEffectIdempotencyKey("run-live-repeat", "remember", args),
    );
    expect(f.effects[1]?.idempotencyKey).toBe(
      toolEffectIdempotencyKey("run-live-repeat", "remember", args, 1),
    );
    expect(f.results).toEqual([{ ok: true }, { ok: true }]);
  });

  it("replays a legacy scoped key when restart assigns a new tool-call id", async () => {
    const args = { path: "MEMORY.md", content: "legacy scoped fact" };
    const f = fixture("run-legacy-new-id");
    f.effects.push({
      id: "legacy-scoped-old-id",
      spaceId: "space-1",
      runId: "run-legacy-new-id",
      kind: "remember",
      idempotencyKey: legacyScopedToolEffectIdempotencyKey(
        "run-legacy-new-id",
        "remember",
        "call_old",
        args,
      ),
      status: "completed",
      request: args,
      result: { ok: true, legacy: true },
    });
    f.setCalls([
      {
        name: "remember",
        args,
        executionId: "call_new",
      },
    ]);

    await f.run();

    expect(f.memoryCommit).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(1);
    expect(f.results[0]).toEqual({ ok: true, legacy: true });
  });
});
