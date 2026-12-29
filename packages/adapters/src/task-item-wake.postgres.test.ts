import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterContext, AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { messageBot, returnBotMessageOutcome } from "./bot-messages.js";
import type { ExecutorDeps } from "./executor.js";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { processHoldingWake } from "./holding-reconciler.js";
import { addHoldingFromTool, updateHoldingFromTool } from "./holding-tools.js";
import { LocalAgentHomeStore } from "./home.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import { applyT3Observation, recordT3ThreadBinding } from "./t3-thread-binding.js";
import type { T3Observation } from "./t3-thread-wake.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

function finished(text: string): T3Observation {
  return {
    source: "read",
    title: "Read-only investigation",
    status: "completed",
    latestRunId: "t3-run-1",
    activeRunId: null,
    pending: null,
    latestMessage: { role: "assistant", text },
  };
}

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

describePostgres("Wakes about a list item (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const spaces: string[] = [];
  const dirs: string[] = [];

  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    try {
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId: { in: spaces } } });
      await prisma.organization.deleteMany({ where: { id: { in: spaces } } });
      await prisma.user.deleteMany({ where: { id: { in: spaces } } });
      await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    } finally {
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function fixture() {
    const spaceId = randomUUID();
    spaces.push(spaceId);
    const now = new Date();
    await prisma.user.create({
      data: { id: spaceId, name: "Owner", email: `${spaceId}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id: spaceId, name: "Fixture", slug: spaceId, createdAt: now },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId: spaceId, name: "Fixture", isDefault: true },
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: spaceId,
        userId: spaceId,
        role: "owner",
        createdAt: now,
      },
    });
    await prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId: spaceId } },
      update: { role: "owner" },
      create: {
        id: randomUUID(),
        spaceId,
        organizationId: spaceId,
        userId: spaceId,
        role: "owner",
        createdAt: now,
      },
    });
    const computer = await prisma.computer.create({
      data: {
        spaceId,
        userId: spaceId,
        scopeKey: spaceId,
        homeKey: spaceId,
        kind: "fake",
        state: "running",
      },
    });
    const addBot = async (name: string) => {
      const bot = await prisma.bot.create({
        data: { spaceId, userId: spaceId, name, color: "ink", computerId: computer.id },
      });
      const thread = await prisma.thread.create({
        data: { spaceId, userId: spaceId, botId: bot.id },
      });
      return { bot, thread };
    };
    const chief = await addBot("Chief");
    const deps = {
      prisma,
      jobs: {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      },
      events: {
        append: vi.fn(async () => ({}) as never),
        notify: vi.fn(async () => undefined),
      },
    };
    const scope = (who: typeof chief) => ({
      spaceId,
      userId: spaceId,
      botId: who.bot.id,
    });
    // A T3 session started in an owner chat, before any list item existed.
    const launchInChat = async (who: typeof chief, t3ThreadId: string) => {
      const registration = await recordT3ThreadBinding(deps, {
        ...scope(who),
        threadId: who.thread.id,
        serverId: "t3-server",
        toolName: "t3_thread_launch",
        args: { title: "Read-only investigation" },
        result: {
          structuredContent: { threadId: t3ThreadId, runId: "t3-run-0", status: "running" },
          content: [],
        },
        pullRequestKey: "github.com/acme/app#12",
      });
      const bindingId = registration?.id;
      if (!bindingId) throw new Error("expected a binding");
      return bindingId;
    };

    /**
     * The executor with a runtime the test drives; every model request is recorded. `before`
     * may yield events, such as tool calls, ahead of the turn's final reply.
     */
    async function executor(
      before: (request: AgentRunRequest) => AsyncGenerator<AgentRuntimeEvent> | undefined = () =>
        undefined,
    ) {
      const scripted = new ScriptedAgentRuntime();
      const requests: AgentRunRequest[] = [];
      const dataDir = await mkdtemp(join(tmpdir(), "task-item-wake-"));
      dirs.push(dataDir);
      const runtime = {
        describe: () => scripted.describe(),
        abort: async () => undefined,
        async *run(request: AgentRunRequest, context: AdapterContext) {
          requests.push(request);
          const prefix = before(request);
          if (prefix) yield* prefix;
          yield* scripted.run(
            { ...request, script: [{ assistant: "Noted.", complete: true }] },
            context,
          );
        },
      };
      const run = createRunExecutor({
        prisma,
        events: createThreadEvents(prisma),
        jobs: deps.jobs,
        runtime,
        sandbox: new FakeSandboxProvider(),
        home: new LocalAgentHomeStore(dataDir, prisma),
        memory: { read: async () => ({ documents: [] }) },
        memoryProviders: { resolve: async () => null },
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        secrets: [],
        dataDir,
      } as unknown as ExecutorDeps);
      return { run, requests };
    }
    return { spaceId, deps, chief, addBot, scope, launchInChat, executor };
  }

  it("names the item a Bot linked after launching T3 in a chat, with its record", async () => {
    const f = await fixture();
    const t3ThreadId = `t3-${randomUUID()}`;
    const bindingId = await f.launchInChat(f.chief, t3ThreadId);

    const added = await addHoldingFromTool(
      { prisma },
      {
        ...f.scope(f.chief),
        title: "Confirmation card states the real reason",
        notes: "Done when the card names the actual cause, not a generic error.",
        t3ThreadIds: [t3ThreadId],
      },
    );
    if (!("item" in added)) throw new Error(JSON.stringify(added));
    const itemId = added.item.id;
    expect(
      await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } }),
    ).toMatchObject({ holdingId: itemId });

    const applied = await applyT3Observation(f.deps, bindingId, finished("Fixed; PR #12 opened."));
    expect(applied?.woke).toBe(true);
    const wake = await prisma.run.findFirstOrThrow({
      where: { spaceId: f.spaceId, trigger: "cloud_agent" },
    });
    expect(wake.holdingId).toBe(itemId);

    const h = await f.executor();
    await h.run.continueRun(wake.id, "worker");
    const prompt = h.requests[0]?.prompt ?? "";
    expect(prompt.startsWith(`This wake is about your list item`)).toBe(true);
    expect(prompt).toContain(`"Confirmation card states the real reason" (id: ${itemId})`);
    expect(prompt).toContain("Status: open");
    expect(prompt).toContain("Done when the card names the actual cause, not a generic error.");
    expect(prompt).toContain(`"Read-only investigation" (T3 thread ${t3ThreadId}, completed`);
    expect(prompt).toContain("pull request github.com/acme/app#12");
    // The trigger follows the record, with the executor's words quoted as before.
    expect(prompt.indexOf("Status: open")).toBeLessThan(prompt.indexOf("needs a look"));
    expect(prompt).toContain('"Fixed; PR #12 opened."');
  });

  it("refuses to link a T3 thread the Bot never started", async () => {
    const f = await fixture();
    const other = await f.addBot("Reviewer");
    const t3ThreadId = `t3-${randomUUID()}`;
    await f.launchInChat(other, t3ThreadId);
    const added = await addHoldingFromTool(
      { prisma },
      { ...f.scope(f.chief), title: "Not mine", t3ThreadIds: [t3ThreadId] },
    );
    expect(added).toMatchObject({ error: expect.stringContaining(t3ThreadId) });
    expect(await prisma.scratchpadItem.count({ where: { botId: f.chief.bot.id } })).toBe(0);
  });

  it("runs a timer wake and a T3 wake for one item one after the other", async () => {
    const f = await fixture();
    const reviewer = await f.addBot("Reviewer");
    const t3ThreadId = `t3-${randomUUID()}`;
    const bindingId = await f.launchInChat(reviewer, t3ThreadId);
    const t0 = new Date();
    const added = await addHoldingFromTool(
      { prisma, now: () => t0 },
      {
        ...f.scope(reviewer),
        title: "Review PR 12",
        notes: "Send the verdict to Chief.",
        next: { afterMinutes: 3 },
      },
    );
    if (!("item" in added)) throw new Error(JSON.stringify(added));
    const itemId = added.item.id;
    const linked = await updateHoldingFromTool(
      { prisma },
      { ...f.scope(reviewer), id: itemId, t3ThreadIds: [t3ThreadId] },
    );
    expect(linked).toHaveProperty("item");

    // The timer comes due and the T3 session finishes at about the same time.
    expect(await processHoldingWake(f.deps, itemId, new Date(t0.getTime() + 4 * 60_000))).toBe(
      "acted",
    );
    const timerWake = await prisma.run.findFirstOrThrow({
      where: { botId: reviewer.bot.id, trigger: "holding" },
    });
    await applyT3Observation(f.deps, bindingId, finished("Verdict: approve."));
    const t3Wake = await prisma.run.findFirstOrThrow({
      where: { botId: reviewer.bot.id, trigger: "cloud_agent" },
    });

    const firstInside = deferred();
    const releaseFirst = deferred();
    const h = await f.executor((request) =>
      request.runId === timerWake.id
        ? (async function* () {
            yield {
              type: "tool",
              name: "holding_close",
              args: { id: itemId, outcome: "done", summary: "Verdict sent to Chief." },
              executionId: `${request.runId}:holding_close:0`,
            } satisfies AgentRuntimeEvent;
            // The close has been carried out; the turn is still going.
            firstInside.resolve();
            await releaseFirst.promise;
          })()
        : undefined,
    );

    const first = h.run.continueRun(timerWake.id, "worker-a");
    await firstInside.promise;
    await h.run.continueRun(t3Wake.id, "worker-b");
    expect(h.requests).toHaveLength(1);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: t3Wake.id } })).toMatchObject({
      status: "queued",
    });

    releaseFirst.resolve();
    await first;
    await h.run.continueRun(t3Wake.id, "worker-b");
    expect(h.requests).toHaveLength(2);
    const second = h.requests[1]?.prompt ?? "";
    expect(second).toContain(`"Review PR 12" (id: ${itemId})`);
    expect(second).toContain("Status: closed (done: Verdict sent to Chief.)");
  });

  it("brings a teammate's result back to the item the request was sent for", async () => {
    const f = await fixture();
    const reviewer = await f.addBot("Reviewer");
    const added = await addHoldingFromTool(
      { prisma },
      { ...f.scope(f.chief), title: "Ship the confirmation card", notes: "Needs a review." },
    );
    if (!("item" in added)) throw new Error(JSON.stringify(added));
    const itemId = added.item.id;
    // Chief sends the request from a turn about the item.
    const task = await prisma.task.create({
      data: { ...f.scope(f.chief), threadId: f.chief.thread.id, prompt: "Look", status: "running" },
    });
    const chiefRun = await prisma.run.create({
      data: {
        ...f.scope(f.chief),
        threadId: f.chief.thread.id,
        taskId: task.id,
        trigger: "holding",
        status: "running",
        startedAt: new Date(),
        holdingId: itemId,
      },
    });
    await expect(
      messageBot(f.deps, chiefRun, f.chief.bot, {
        bot_id: reviewer.bot.id,
        message: "Review PR 12",
        deliveryKey: randomUUID(),
      }),
    ).resolves.toMatchObject({ ok: true });
    await prisma.run.update({
      where: { id: chiefRun.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const delivery = await prisma.run.findFirstOrThrow({
      where: { botId: reviewer.bot.id, trigger: "bot_message" },
    });
    expect(delivery.holdingId).toBeNull();
    await prisma.run.update({
      where: { id: delivery.id },
      data: { status: "completed", startedAt: new Date(), completedAt: new Date() },
    });
    await returnBotMessageOutcome(f.deps, delivery, reviewer.bot, "Verdict: approve.");
    const result = await prisma.run.findFirstOrThrow({
      where: { botId: f.chief.bot.id, trigger: "bot_message" },
    });
    expect(result.holdingId).toBe(itemId);
  });
});
