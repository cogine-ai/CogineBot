import { randomUUID } from "node:crypto";
import type { BackgroundJob, ConnectorCall, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyT3PushObservation, recordT3ThreadBinding } from "./t3-thread-binding.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import {
  createT3ThreadReader,
  normalizeT3Read,
  pollT3Thread,
  reconcileT3ThreadWatches,
} from "./t3-thread-poll.js";
import { readT3ThreadObservation } from "./t3-thread-wake.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

const readResult = (overrides: Record<string, unknown> = {}) => ({
  thread: {
    threadId: "t3-a",
    title: "Fix the parser",
    status: "running",
    latestRunId: "run-1",
    activeRunId: "run-1",
    pendingRequestCount: 0,
    ...overrides,
  },
  recentRuns: [],
  items: [],
});

describePostgres("T3 thread polling (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const owners: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    await prisma.t3ThreadBinding.deleteMany({ where: { userId: { in: owners } } });
    await prisma.organization.deleteMany({ where: { id: { in: owners } } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function setup(readThread: T3ThreadReader) {
    const id = randomUUID();
    owners.push(id);
    await prisma.user.create({
      data: { id, name: "T3 poll", email: `${id}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id, name: "T3 poll", slug: id, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id, organizationId: id, name: "T3 poll", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    const bot = await prisma.bot.create({
      data: { spaceId: id, userId: id, name: "Coding", color: "test-color" },
    });
    const thread = await prisma.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const enqueued: BackgroundJob[] = [];
    const jobs: JobPublisher = {
      enqueue: vi.fn(async (job: BackgroundJob) => {
        enqueued.push(job);
      }),
      cancel: async () => undefined,
      close: async () => undefined,
    };
    const deps = {
      prisma,
      jobs,
      events: {
        append: vi.fn(async () => ({}) as never),
        notify: vi.fn(async () => undefined),
      },
      readThread,
    };
    const bindingId = (await recordT3ThreadBinding(deps, {
      spaceId: id,
      userId: id,
      botId: bot.id,
      threadId: thread.id,
      serverId: `server-${id}`,
      toolName: "t3_thread_launch",
      args: { title: "Fix the parser", environmentId: "mac" },
      result: { structuredContent: { threadId: "t3-a", runId: "run-1" } },
    }))!;
    // The launch scheduled the first look a minute out; make it due.
    await prisma.t3ThreadBinding.update({
      where: { id: bindingId },
      data: { nextCheckAt: new Date(Date.now() - 1000) },
    });
    enqueued.length = 0;
    return { id, deps, bindingId, enqueued };
  }

  const state = (bindingId: string) =>
    prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
  const wakes = (id: string) =>
    prisma.run.findMany({ where: { spaceId: id, trigger: "cloud_agent" } });

  it("wakes the Bot when a read shows the run finished, and settles on the next read", async () => {
    const reads = [
      readResult({ status: "completed", activeRunId: null }),
      readResult({ status: "completed", activeRunId: null }),
    ];
    const readThread = vi.fn<T3ThreadReader>(async () => ({ ok: true, data: reads.shift() }));
    const t = await setup(readThread);

    await pollT3Thread(t.deps, t.bindingId);
    expect(await wakes(t.id)).toHaveLength(1);
    expect(readThread).toHaveBeenCalledWith(
      expect.objectContaining({ t3ThreadId: "t3-a", environmentId: "mac" }),
    );
    expect((await state(t.bindingId)).watching).toBe(true);
    expect(t.enqueued.map((job) => job.name)).toEqual(
      expect.arrayContaining(["run.continue", "t3.thread.watch"]),
    );

    // The Bot's wake run finishes, so the watch can end on the next read.
    await prisma.run.updateMany({
      where: { spaceId: t.id, trigger: "cloud_agent" },
      data: { status: "completed", completedAt: new Date() },
    });
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { nextCheckAt: new Date(Date.now() - 1000) },
    });
    await pollT3Thread(t.deps, t.bindingId);
    expect(await wakes(t.id)).toHaveLength(1);
    // That look still saw the wake open; delivering it is settled right after the read.
    expect(await state(t.bindingId)).toMatchObject({ watching: true, wakeKey: null });
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { nextCheckAt: new Date(Date.now() - 1000) },
    });
    reads.push(readResult({ status: "completed", activeRunId: null }));
    await pollT3Thread(t.deps, t.bindingId);
    expect(await wakes(t.id)).toHaveLength(1);
    expect(await state(t.bindingId)).toMatchObject({ watching: false, nextCheckAt: null });
  });

  it.each([
    { first: "push", allowAllTools: false },
    { first: "poll", allowAllTools: true },
  ] as const)(
    "wakes on the finished turn and independently on CI completion with $first first and allowAllTools=$allowAllTools",
    async ({ first, allowAllTools }) => {
      const pr = {
        number: 42,
        repository: "example/parser",
        host: "github.com",
        url: "https://github.com/example/parser/pull/42",
        state: "open",
      };
      const headSha = "abc123";
      let pending = true;
      const read = () => ({
        ...readResult({
          status: pending ? "waiting" : "idle",
          activeRunId: null,
          pullRequests: [pr],
        }),
        recentRuns: [{ runId: "run-1", status: "completed" }],
        items: [
          {
            runId: "run-1",
            messageId: "final-1",
            position: 4,
            type: "assistant_message",
            createdBy: "agent",
            status: "completed",
            text: "The parser fix is in the PR.",
          },
        ],
      });
      const t = await setup(async () => ({ ok: false, reason: "unused" }));
      const binding = await state(t.bindingId);
      await prisma.mcpServer.create({
        data: {
          id: binding.serverId,
          spaceId: t.id,
          userId: t.id,
          slug: "t3",
          name: "T3",
          transport: "streamable_http",
          endpoint: "http://127.0.0.1:3773/mcp",
          allowAllTools,
          allowedTools: allowAllTools ? [] : ["t3_thread_read", "pull_request_read"],
        },
      });
      const readThread = createT3ThreadReader({
        prisma,
        connector: {
          async *execute(call) {
            const data =
              call.route?.toolName === "t3_thread_read"
                ? read()
                : {
                    ...pr,
                    headSha,
                    isDraft: false,
                    checks: {
                      passed: pending ? 9 : 20,
                      pending: pending ? 11 : 0,
                      failed: ["lint"],
                    },
                  };
            yield { type: "result", data: { structuredContent: data } };
          },
        },
      });
      const push = async () => {
        const observation = readT3ThreadObservation({
          source: "push",
          shell: {
            id: "t3-a",
            status: pending ? "waiting" : "idle",
            activeRunId: null,
            latestRunId: "run-1",
            pullRequests: [
              {
                ...pr,
                snapshot: { state: "open", isDraft: false },
                watch: { headSha, checksPending: pending, passed: false, failedChecks: ["lint"] },
              },
            ],
          },
        })!;
        await applyT3PushObservation(t.deps, [binding.serverId], "t3-a", observation, {
          pushHealthy: true,
          readObservation: async (current, shell) =>
            normalizeT3Read(await readThread(current, shell), shell)!,
        });
      };
      const poll = async () => {
        await prisma.t3ThreadBinding.update({
          where: { id: t.bindingId },
          data: { nextCheckAt: new Date(0) },
        });
        await pollT3Thread({ ...t.deps, readThread }, t.bindingId);
      };
      const visit = first === "push" ? push : poll;
      const repeat = first === "push" ? poll : push;
      const prompts = () =>
        prisma.run.findMany({
          where: { spaceId: t.id, trigger: "cloud_agent" },
          orderBy: { createdAt: "asc" },
          include: { task: true },
        });

      await visit();
      await repeat();
      const firstWakes = await prompts();
      expect(firstWakes).toHaveLength(1);
      expect(firstWakes[0]?.task.prompt).toContain('state: "completed"');
      expect(firstWakes[0]?.task.prompt).toContain("The parser fix is in the PR.");
      expect(firstWakes[0]?.task.prompt).toContain("CI pending");
      expect((await state(t.bindingId)).watching).toBe(true);

      pending = false;
      await visit();
      await repeat();
      const allWakes = await prompts();
      expect(allWakes).toHaveLength(2);
      expect(allWakes[1]?.task.prompt).toContain("CI finished (failed)");
      expect(allWakes[1]?.task.prompt).not.toContain("The parser fix is in the PR.");
      expect(t.enqueued.filter((job) => job.name === "run.continue")).toHaveLength(2);
    },
  );

  it("schedules a quiet poll while the run is still going", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    await pollT3Thread(t.deps, t.bindingId);
    expect(await wakes(t.id)).toHaveLength(0);
    const watch = t.enqueued.find((job) => job.name === "t3.thread.watch");
    expect(watch?.availableAt?.getTime()).toBeGreaterThan(Date.now() + 30_000);
  });

  it("defers a look that arrives before it is due", async () => {
    const readThread = vi.fn<T3ThreadReader>(async () => ({ ok: true, data: readResult() }));
    const t = await setup(readThread);
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { nextCheckAt: new Date(Date.now() + 120_000) },
    });
    await pollT3Thread(t.deps, t.bindingId);
    expect(readThread).not.toHaveBeenCalled();
    expect(t.enqueued.map((job) => job.name)).toEqual(["t3.thread.watch"]);
  });

  it("backs off after a failed read and gives up after many", async () => {
    const t = await setup(async () => ({ ok: false, reason: "T3 is down" }));
    await pollT3Thread(t.deps, t.bindingId);
    const first = await state(t.bindingId);
    expect(first).toMatchObject({ errorCount: 1, watching: true });
    expect(first.nextCheckAt!.getTime()).toBeGreaterThan(Date.now() + 30_000);

    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { errorCount: 199, nextCheckAt: new Date(Date.now() - 1000) },
    });
    await pollT3Thread(t.deps, t.bindingId);
    expect(await state(t.bindingId)).toMatchObject({ watching: false, nextCheckAt: null });
    expect(await wakes(t.id)).toHaveLength(0);
  });

  it("treats an unrecognized payload as a failed read", async () => {
    const t = await setup(async () => ({ ok: true, data: { nothing: true } }));
    await pollT3Thread(t.deps, t.bindingId);
    expect(await state(t.bindingId)).toMatchObject({ errorCount: 1, watching: true });
  });

  it("re-queues a watch whose job was lost", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    // A look only counts as lost once it is well past due.
    await reconcileT3ThreadWatches(t.deps);
    expect(t.enqueued.map((job) => job.name)).not.toContain("t3.thread.watch");
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { nextCheckAt: new Date(Date.now() - 120_000) },
    });
    await reconcileT3ThreadWatches(t.deps);
    expect(t.enqueued.map((job) => job.name)).toContain("t3.thread.watch");
  });

  describe("reading through the user's MCP server", () => {
    it("calls t3_thread_read on the registered server and unwraps the result", async () => {
      const t = await setup(async () => ({ ok: false, reason: "unused" }));
      const binding = await state(t.bindingId);
      const server = await prisma.mcpServer.create({
        data: {
          id: binding.serverId,
          spaceId: t.id,
          userId: t.id,
          slug: "t3",
          name: "T3",
          transport: "streamable_http",
          endpoint: "http://127.0.0.1:3773/mcp",
          allowedTools: ["t3_thread_read"],
        },
      });
      const calls: ConnectorCall[] = [];
      const read = createT3ThreadReader({
        prisma,
        connector: {
          async *execute(call) {
            calls.push(call);
            yield {
              type: "result" as const,
              data: { structuredContent: readResult(), content: [] },
            };
          },
        },
      });
      const result = await read(binding);
      expect(result).toEqual({ ok: true, data: readResult() });
      expect(calls[0]).toMatchObject({
        tool: "mcp__t3__t3_thread_read",
        args: { threadId: "t3-a", environmentId: "mac" },
        route: {
          connectorId: "mcp",
          toolName: "t3_thread_read",
          resourceId: server.id,
          resourceRevision: server.revision,
        },
      });
    });

    it("reports an error result and a missing server", async () => {
      const t = await setup(async () => ({ ok: false, reason: "unused" }));
      const binding = await state(t.bindingId);
      const failing = createT3ThreadReader({
        prisma,
        connector: {
          async *execute() {
            yield { type: "error" as const, message: "MCP tool is not enabled for this space" };
          },
        },
      });
      expect(await failing(binding)).toEqual({
        ok: false,
        reason: "The T3 server is not registered or is disabled.",
      });
      await prisma.mcpServer.create({
        data: {
          id: binding.serverId,
          spaceId: t.id,
          userId: t.id,
          slug: "t3",
          name: "T3",
          transport: "streamable_http",
          endpoint: "http://127.0.0.1:3773/mcp",
          allowedTools: [],
        },
      });
      expect(await failing(binding)).toEqual({
        ok: false,
        reason: "MCP tool is not enabled for this space",
      });
    });
  });
});
