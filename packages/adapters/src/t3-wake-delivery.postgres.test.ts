import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createScheduleFromTool } from "./schedule-tools.js";
import {
  applyT3Observation,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
  recordT3ThreadStop,
} from "./t3-thread-binding.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import { pollT3Thread } from "./t3-thread-poll.js";
import type { T3Observation } from "./t3-thread-wake.js";
import {
  T3_WAKE_MAX_ATTEMPTS,
  T3_WAKE_SETTLE_MS,
  t3CheckScheduleName,
  t3CheckWakeKey,
  t3WakeBindingId,
  t3WakeRetryDelayMs,
} from "./t3-thread-wake.js";
import { recordT3CheckFailure, settleT3WakeDelivery, t3StallNotice } from "./t3-wake-delivery.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

const MINUTE = 60_000;

function finished(overrides: Partial<T3Observation> = {}): T3Observation {
  return {
    source: "read",
    title: "Fix the parser",
    status: "completed",
    latestRunId: "run-1",
    activeRunId: null,
    pending: null,
    latestMessage: { role: "assistant", text: "All criteria pass." },
    ...overrides,
  };
}

describePostgres("delivering a T3 wake to the Bot (PostgreSQL)", () => {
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

  async function setup() {
    const id = randomUUID();
    owners.push(id);
    await prisma.user.create({
      data: { id, name: "T3 delivery", email: `${id}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id, name: "T3 delivery", slug: id, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id, organizationId: id, name: "T3 delivery", isDefault: true },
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
      cancel: vi.fn(async () => undefined),
      close: async () => undefined,
    };
    const notify = vi.fn(async () => undefined);
    const deps = { prisma, jobs, events: { append: vi.fn(async () => ({}) as never), notify } };
    const serverId = `server-${id}`;
    const bind = async (t3ThreadId = "t3-a") =>
      (await recordT3ThreadBinding(deps, {
        spaceId: id,
        userId: id,
        botId: bot.id,
        threadId: thread.id,
        serverId,
        toolName: "t3_thread_launch",
        args: { title: "Fix the parser" },
        result: { structuredContent: { threadId: t3ThreadId, runId: "run-1" } },
      }))!;
    const wakes = () =>
      prisma.run.findMany({
        where: { spaceId: id, trigger: "cloud_agent" },
        include: { task: true },
        orderBy: { createdAt: "asc" },
      });
    const state = (bindingId: string) =>
      prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
    /** A bound thread whose run finished, so the first wake exists. Returns it. */
    const woken = async () => {
      const bindingId = await bind();
      await applyT3Observation(deps, bindingId, finished());
      const [first] = await wakes();
      return { bindingId, first: first! };
    };
    const end = (runId: string, status: string, at: Date) =>
      prisma.run.update({
        where: { id: runId },
        data: {
          status,
          completedAt: at,
          ...(status === "failed" ? { error: "fetch failed" } : {}),
        },
      });
    const messages = () =>
      prisma.message.findMany({ where: { threadId: thread.id }, orderBy: { seq: "asc" } });
    return {
      id,
      bot,
      thread,
      deps,
      jobs,
      enqueued,
      notify,
      serverId,
      bind,
      wakes,
      state,
      woken,
      end,
      messages,
    };
  }

  describe("a wake that is on its way", () => {
    it("is kept as undelivered, with the run carrying it, until that run completes", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      expect(await t.state(bindingId)).toMatchObject({
        wakeKey: "terminal:run-1",
        wakeRunId: first.id,
        wakeAttempts: 1,
        watching: true,
      });

      // The run has not started yet: look again soon, change nothing.
      const before = Date.now();
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("waiting");
      const waiting = await t.state(bindingId);
      expect(waiting.wakeKey).toBe("terminal:run-1");
      expect(waiting.nextCheckAt!.getTime()).toBeLessThanOrEqual(before + T3_WAKE_SETTLE_MS + 1000);
      expect(await t.wakes()).toHaveLength(1);

      await t.end(first.id, "completed", new Date());
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
      expect(await t.state(bindingId)).toMatchObject({
        wakeKey: null,
        wakeRunId: null,
        wakeAttempts: 0,
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
    });

    it.each(["waiting_input", "waiting_takeover", "waiting_limit"])(
      "stays undelivered while the run is %s, and is retried when the resumed run fails",
      async (status) => {
        const t = await setup();
        const { bindingId, first } = await t.woken();
        await prisma.run.update({ where: { id: first.id }, data: { status } });
        expect(
          await settleT3WakeDelivery(t.deps, bindingId, new Date(Date.now() + 99 * MINUTE)),
        ).toBe("waiting");
        expect(await t.state(bindingId)).toMatchObject({
          wakeKey: "terminal:run-1",
          wakeRunId: first.id,
          watching: true,
        });
        // A later read of the settled thread does not end the watch while the run is parked.
        await applyT3Observation(t.deps, bindingId, finished());
        expect(await t.state(bindingId)).toMatchObject({ wakeKey: "terminal:run-1" });

        // The owner answered, the run resumed and then failed on the model.
        await prisma.run.update({ where: { id: first.id }, data: { status: "running" } });
        expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("waiting");
        const failedAt = new Date();
        await t.end(first.id, "failed", failedAt);
        const due = new Date(failedAt.getTime() + t3WakeRetryDelayMs(1) + 1000);
        expect(await settleT3WakeDelivery(t.deps, bindingId, due)).toBe("waiting");
        const runs = await t.wakes();
        expect(runs).toHaveLength(2);
        expect(await t.state(bindingId)).toMatchObject({
          wakeKey: "terminal:run-1",
          wakeRunId: runs[1]!.id,
          wakeAttempts: 2,
        });
        expect(await t.messages()).toHaveLength(0);
      },
    );

    it("is delivered when the owner stopped the run, and never retried", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "cancelled", new Date(Date.now() - 10 * MINUTE));
      expect(
        await settleT3WakeDelivery(t.deps, bindingId, new Date(Date.now() + 99 * MINUTE)),
      ).toBe("settled");
      expect(await t.wakes()).toHaveLength(1);
      expect(await t.messages()).toHaveLength(0);
    });

    it("keeps the thread's watch open while the Bot has not been reached", async () => {
      const t = await setup();
      const { bindingId } = await t.woken();
      const result = await applyT3Observation(t.deps, bindingId, finished());
      expect(result).toMatchObject({ woke: false, watching: true });
      expect(result!.nextCheckAt!.getTime()).toBeLessThanOrEqual(
        Date.now() + T3_WAKE_SETTLE_MS + 1000,
      );
    });
  });

  describe("a wake whose run failed", () => {
    it("is delivered again after a wait, as a new run with the same facts", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      const failedAt = new Date();
      await t.end(first.id, "failed", failedAt);

      // Not yet: the first wait has not passed. With nothing else due, the look moves to when it has.
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { nextCheckAt: null },
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId, failedAt)).toBe("waiting");
      expect(await t.wakes()).toHaveLength(1);
      expect((await t.state(bindingId)).nextCheckAt!.getTime()).toBe(
        failedAt.getTime() + t3WakeRetryDelayMs(1),
      );
      // A look of the thread's own that is due sooner is not pushed back by the wait.
      const sooner = new Date(failedAt.getTime() + 5000);
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { nextCheckAt: sooner },
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId, failedAt)).toBe("waiting");
      expect((await t.state(bindingId)).nextCheckAt!.getTime()).toBe(sooner.getTime());

      const due = new Date(failedAt.getTime() + t3WakeRetryDelayMs(1) + 1000);
      expect(await settleT3WakeDelivery(t.deps, bindingId, due)).toBe("waiting");
      const runs = await t.wakes();
      expect(runs).toHaveLength(2);
      const retry = runs[1]!;
      expect(retry).toMatchObject({ status: "queued", trigger: "cloud_agent", botId: t.bot.id });
      expect(retry.task.prompt.startsWith(first.task.prompt)).toBe(true);
      expect(retry.task.prompt).toMatch(/last seen as completed \(run run-1\)/);
      expect(retry.clientNonce).not.toBe(first.clientNonce);
      expect(t3WakeBindingId(retry.clientNonce)).toBe(bindingId);
      expect(await t.state(bindingId)).toMatchObject({
        wakeKey: "terminal:run-1",
        wakeRunId: retry.id,
        wakeAttempts: 2,
      });
      expect(t.enqueued.filter((job) => job.name === "run.continue")).toHaveLength(2);
      // The retry is a wake like any other: it starts with its task's context.
      expect(await loadT3ContinuationContext(prisma, retry)).toMatchObject({ bindingId });
    });

    it("never creates a second retry for one failure, however often it is looked at", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      const failedAt = new Date(Date.now() - 10 * MINUTE);
      await t.end(first.id, "failed", failedAt);
      await Promise.all(Array.from({ length: 6 }, () => settleT3WakeDelivery(t.deps, bindingId)));
      expect(await t.wakes()).toHaveLength(2);
      expect(new Set((await t.wakes()).map((run) => run.clientNonce)).size).toBe(2);
    });

    it("waits longer after each failure, stops at the cap, and then tells the owner once", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      let carrier = first;
      let clock = Date.now();
      for (let attempt = 1; attempt < T3_WAKE_MAX_ATTEMPTS; attempt += 1) {
        await t.end(carrier.id, "failed", new Date(clock));
        // Just before the wait is over nothing happens; just after it a new run exists.
        const wait = t3WakeRetryDelayMs(attempt);
        expect(await settleT3WakeDelivery(t.deps, bindingId, new Date(clock + wait - 1000))).toBe(
          "waiting",
        );
        expect(await t.wakes()).toHaveLength(attempt);
        clock += wait + 1000;
        expect(await settleT3WakeDelivery(t.deps, bindingId, new Date(clock))).toBe("waiting");
        const runs = await t.wakes();
        expect(runs).toHaveLength(attempt + 1);
        carrier = runs.at(-1)!;
        expect(await t.state(bindingId)).toMatchObject({ wakeAttempts: attempt + 1 });
      }
      expect(t3WakeRetryDelayMs(2)).toBeGreaterThan(t3WakeRetryDelayMs(1));

      // The last attempt fails too: no more runs, one plain message to the owner, no model call.
      await t.end(carrier.id, "failed", new Date(clock));
      expect(await t.messages()).toHaveLength(0);
      expect(await settleT3WakeDelivery(t.deps, bindingId, new Date(clock + 1000))).toBe("settled");
      expect(await settleT3WakeDelivery(t.deps, bindingId, new Date(clock + 2000))).toBe("settled");
      expect(await t.wakes()).toHaveLength(T3_WAKE_MAX_ATTEMPTS);

      const messages = await t.messages();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: "bot",
        botId: t.bot.id,
        runId: null,
        blocks: [{ kind: "text", text: t3StallNotice("Fix the parser") }],
      });
      expect(messages[0]!.blocks).not.toEqual([]);
      expect((await prisma.thread.findUniqueOrThrow({ where: { id: t.thread.id } })).unread).toBe(
        true,
      );
      const event = await prisma.event.findFirstOrThrow({
        where: { threadId: t.thread.id, type: "thread.message.created" },
      });
      expect(t.notify).toHaveBeenCalledTimes(1);
      expect(t.notify).toHaveBeenCalledWith(t.thread.id, event.seq);
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: null, wakeRunId: null });
    });

    it("says nothing and tries nothing when the Bot or chat is gone", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
      await prisma.bot.update({ where: { id: t.bot.id }, data: { archivedAt: new Date() } });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
      expect(await t.wakes()).toHaveLength(1);
      expect(await t.messages()).toHaveLength(0);
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: null });
    });

    it("is dropped when the Bot has acted on the thread since", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
      await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-a", message: "Fix the failing test" },
        result: { structuredContent: { threadId: "t3-a", runId: "run-2", status: "queued" } },
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
      expect(await t.wakes()).toHaveLength(1);
    });

    it("is dropped when the Bot stopped the thread itself", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
      await recordT3ThreadStop(t.deps, {
        botId: t.bot.id,
        serverId: t.serverId,
        toolName: "t3_thread_interrupt",
        args: { threadId: "t3-a" },
        result: { structuredContent: { threadId: "t3-a", status: "interrupted" } },
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
      expect(await t.wakes()).toHaveLength(1);
    });

    it("is dropped when the thread moved on and the old news is no longer news", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const blocked = (id: string): T3Observation => ({
        source: "push",
        title: "Fix the parser",
        status: "waiting",
        latestRunId: "run-1",
        activeRunId: "run-1",
        pending: { id, kind: "command_approval", blocking: true, userOnly: false },
        latestMessage: null,
      });
      await applyT3Observation(t.deps, bindingId, blocked("req-1"));
      const [first] = await t.wakes();
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: "pending:req-1" });
      await t.end(first!.id, "failed", new Date(Date.now() - 10 * MINUTE));
      // Someone answered the request in T3: it is running again and nothing is blocked.
      await applyT3Observation(t.deps, bindingId, {
        ...blocked("req-1"),
        status: "running",
        pending: null,
      });
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: null, wakeRunId: null });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("settled");
      expect(await t.wakes()).toHaveLength(1);
    });
  });

  describe("a retry after the failed run already acted", () => {
    const effect = (
      t: Awaited<ReturnType<typeof setup>>,
      runId: string,
      kind: string,
      status: string,
      request: unknown,
    ) =>
      prisma.externalEffect.create({
        data: {
          spaceId: t.id,
          runId,
          kind,
          idempotencyKey: `${runId}:${kind}:${randomUUID()}`,
          status,
          request: request as never,
        },
      });

    it("carries what earlier attempts did, so the Bot re-judges instead of repeating it", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      // The send reached the executor, then the run failed before it finished.
      await effect(t, first.id, "mcp__t3__t3_thread_send", "completed", {
        threadId: "t3-a",
        message: "Fix the failing test",
      });
      await effect(t, first.id, "post_update", "uncertain", { text: "Verification started" });
      await effect(t, first.id, "delete_branch", "denied", { branch: "main" });
      const failedAt = new Date(Date.now() - 10 * MINUTE);
      await t.end(first.id, "failed", failedAt);

      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("waiting");
      const second = (await t.wakes())[1]!;
      const prompt = second.task.prompt;
      expect(prompt.startsWith(first.task.prompt)).toBe(true);
      expect(prompt).toMatch(/mcp__t3__t3_thread_send.*Fix the failing test.*done/);
      expect(prompt).toMatch(/post_update.*Verification started.*outcome unknown/);
      expect(prompt).not.toContain("delete_branch");
      expect(prompt).not.toMatch(/do not repeat|read it again before acting/i);

      // The retry fails too, after doing something of its own: the next one carries both.
      await effect(t, second.id, "create_schedule", "completed", { name: "T3 check:t3-a 1" });
      await t.end(second.id, "failed", failedAt);
      const due = new Date(failedAt.getTime() + t3WakeRetryDelayMs(2) + 1000);
      expect(await settleT3WakeDelivery(t.deps, bindingId, due)).toBe("waiting");
      const third = (await t.wakes())[2]!.task.prompt;
      expect(third).toContain("mcp__t3__t3_thread_send");
      expect(third).toContain("create_schedule");
      // The original facts appear once; a retry never nests an earlier retry's text.
      expect(third.split(first.task.prompt)).toHaveLength(2);
      expect(third.split("This update is being delivered again")).toHaveLength(2);
      expect(third).not.toMatch(/do not repeat|read it again before acting/i);
    });

    it("carries what a failed one-off check did before it is delivered again", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const created = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: t3CheckScheduleName("t3-a", "1"),
        prompt: "Look at the thread again.",
        schedule: { delayMinutes: 5 },
      });
      if (!("routineId" in created)) throw new Error("schedule failed");
      const task = await prisma.task.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          prompt: "Look at the thread again.",
          status: "failed",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          taskId: task.id,
          status: "failed",
          trigger: "routine",
          routineId: created.routineId,
          error: "fetch failed",
          completedAt: new Date(),
        },
      });
      // The check sent the executor back, then failed before it finished.
      await effect(t, run.id, "mcp__t3__t3_thread_send", "completed", {
        threadId: "t3-a",
        message: "Rerun the suite",
      });
      expect(
        await recordT3CheckFailure(t.deps, {
          id: run.id,
          botId: t.bot.id,
          spaceId: t.id,
          userId: t.id,
          threadId: t.thread.id,
          routineId: run.routineId!,
          retryOfRunId: null,
        }),
      ).toBe(true);
      const due = new Date(Date.now() + t3WakeRetryDelayMs(1) + 5000);
      expect(await settleT3WakeDelivery(t.deps, bindingId, due)).toBe("waiting");
      const [retry] = await t.wakes();
      expect(retry!.task.prompt.startsWith("Look at the thread again.")).toBe(true);
      expect(retry!.task.prompt).toMatch(/mcp__t3__t3_thread_send.*Rerun the suite.*done/);
    });
  });

  describe("a new event while one is undelivered", () => {
    const blocked = (id: string): T3Observation => ({
      source: "push",
      title: "Fix the parser",
      status: "waiting",
      latestRunId: "run-2",
      activeRunId: "run-2",
      pending: { id, kind: "command_approval", blocking: true, userOnly: false },
      latestMessage: null,
    });

    it("replaces it, and the old event is never retried afterwards", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
      // The thread was resumed in T3 and now needs an answer: that is the news.
      await applyT3Observation(t.deps, bindingId, blocked("req-1"));
      const runs = await t.wakes();
      expect(runs).toHaveLength(2);
      expect(await t.state(bindingId)).toMatchObject({
        wakeKey: "pending:req-1",
        wakeRunId: runs[1]!.id,
        wakeAttempts: 1,
      });
      expect(
        await settleT3WakeDelivery(t.deps, bindingId, new Date(Date.now() + 60 * MINUTE)),
      ).toBe("waiting");
      expect(await t.wakes()).toHaveLength(2);
    });

    it("never wakes twice for one event or attempt when a retry and the event coincide", async () => {
      for (let round = 0; round < 4; round += 1) {
        const t = await setup();
        const { bindingId, first } = await t.woken();
        await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
        await Promise.all([
          settleT3WakeDelivery(t.deps, bindingId),
          applyT3Observation(t.deps, bindingId, blocked("req-1")),
          settleT3WakeDelivery(t.deps, bindingId),
          applyT3Observation(t.deps, bindingId, blocked("req-1")),
        ]);
        const nonces = (await t.wakes()).map((run) => run.clientNonce);
        expect(new Set(nonces).size).toBe(nonces.length);
        // One run for the new event; the old one has at most its single retry.
        expect(nonces.filter((nonce) => nonce?.includes("pending:req-1"))).toHaveLength(1);
        expect(
          nonces.filter((nonce) => nonce?.includes("terminal:run-1")).length,
        ).toBeLessThanOrEqual(2);
        expect(await t.state(bindingId)).toMatchObject({ wakeKey: "pending:req-1" });
      }
    });
  });

  describe("a one-off check that failed", () => {
    async function check(t: Awaited<ReturnType<typeof setup>>, name: string, delayMinutes = 5) {
      const created = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name,
        prompt: "Look at the thread again and tell me where it stands.",
        schedule: { delayMinutes },
      });
      if (!("routineId" in created)) throw new Error("schedule failed");
      const task = await prisma.task.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          prompt: "Look at the thread again and tell me where it stands.",
          status: "failed",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          taskId: task.id,
          status: "failed",
          trigger: "routine",
          routineId: created.routineId,
          error: "fetch failed",
          completedAt: new Date(),
        },
      });
      return { run, routineId: created.routineId };
    }
    const asFailed = (
      t: Awaited<ReturnType<typeof setup>>,
      run: { id: string; routineId: string | null; retryOfRunId: string | null },
    ) => ({
      id: run.id,
      botId: t.bot.id,
      spaceId: t.id,
      userId: t.id,
      threadId: t.thread.id,
      routineId: run.routineId!,
      retryOfRunId: run.retryOfRunId,
    });

    it("is delivered again like a wake, as a run of its own task", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const { run } = await check(t, t3CheckScheduleName("t3-a", "1"));
      expect(await recordT3CheckFailure(t.deps, asFailed(t, run))).toBe(true);
      expect(await t.state(bindingId)).toMatchObject({
        wakeKey: t3CheckWakeKey(run.id),
        wakeRunId: run.id,
        wakeAttempts: 1,
        watching: true,
      });

      const due = new Date(Date.now() + t3WakeRetryDelayMs(1) + 5000);
      expect(await settleT3WakeDelivery(t.deps, bindingId, due)).toBe("waiting");
      const [retry] = await t.wakes();
      expect(retry).toMatchObject({ status: "queued", trigger: "cloud_agent" });
      expect(
        retry!.task.prompt.startsWith("Look at the thread again and tell me where it stands."),
      ).toBe(true);
      expect(await loadT3ContinuationContext(prisma, retry!)).toMatchObject({ bindingId });
      expect(await t.state(bindingId)).toMatchObject({ wakeAttempts: 2, wakeRunId: retry!.id });
    });

    it("finds the task of a check linked to it by field, whatever its name", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const created = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: "Parser fix: look again",
        prompt: "Look at the thread again and tell me where it stands.",
        schedule: { delayMinutes: 10 },
        t3ThreadId: "t3-a",
      });
      if (!("routineId" in created)) throw new Error("schedule failed");
      const task = await prisma.task.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          prompt: "Look at the thread again and tell me where it stands.",
          status: "failed",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          taskId: task.id,
          status: "failed",
          trigger: "routine",
          routineId: created.routineId,
          completedAt: new Date(),
        },
      });
      expect(await recordT3CheckFailure(t.deps, asFailed(t, run))).toBe(true);
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: t3CheckWakeKey(run.id) });
    });

    it("counts the routine's own retry as an attempt already made", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const original = await check(t, t3CheckScheduleName("t3-a", "1"));
      const retried = await prisma.run.update({
        where: { id: original.run.id },
        data: { retryOfRunId: null },
      });
      const child = await prisma.run.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          taskId: retried.taskId,
          status: "failed",
          trigger: "routine",
          routineId: original.routineId,
          retryOfRunId: retried.id,
        },
      });
      expect(await recordT3CheckFailure(t.deps, asFailed(t, child))).toBe(true);
      expect(await t.state(bindingId)).toMatchObject({ wakeAttempts: 2 });
    });

    it("records nothing for other routines, settled or stopped tasks, or an open delivery", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      const plain = await check(t, "Remind me tomorrow", 600);
      expect(await recordT3CheckFailure(t.deps, asFailed(t, plain.run))).toBe(false);
      const missing = { ...asFailed(t, plain.run), routineId: "missing" };
      expect(await recordT3CheckFailure(t.deps, missing)).toBe(false);

      const named = await check(t, t3CheckScheduleName("t3-a", "2"));
      await prisma.t3ThreadBinding.update({ where: { id: bindingId }, data: { watching: false } });
      expect(await recordT3CheckFailure(t.deps, asFailed(t, named.run))).toBe(false);
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { watching: true, stoppedAt: new Date() },
      });
      expect(await recordT3CheckFailure(t.deps, asFailed(t, named.run))).toBe(false);
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { stoppedAt: null, wakeKey: "terminal:run-1", wakeRunId: "other", wakeAttempts: 1 },
      });
      expect(await recordT3CheckFailure(t.deps, asFailed(t, named.run))).toBe(false);
      expect(await t.state(bindingId)).toMatchObject({ wakeKey: "terminal:run-1" });
    });
  });

  describe("the thread's poll", () => {
    it("still delivers the wake when the thread cannot be read", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      await t.end(first.id, "failed", new Date(Date.now() - 10 * MINUTE));
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { nextCheckAt: new Date(Date.now() - 1000) },
      });
      const readThread = vi.fn<T3ThreadReader>(async () => ({
        ok: false,
        reason: "The T3 server is not registered or is disabled.",
      }));
      await pollT3Thread({ ...t.deps, readThread }, bindingId);
      expect(readThread).toHaveBeenCalledTimes(1);
      expect(await t.wakes()).toHaveLength(2);
      expect(await t.state(bindingId)).toMatchObject({ wakeAttempts: 2, errorCount: 1 });
    });

    it("keeps looking at the thread while a wake is being retried, and wakes for what it finds", async () => {
      const t = await setup();
      const { bindingId, first } = await t.woken();
      // The retry is not due for a minute, so only the thread read and the new event matter.
      await t.end(first.id, "failed", new Date());
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { nextCheckAt: new Date(Date.now() - 1000) },
      });
      const readThread = vi.fn<T3ThreadReader>(async () => ({
        ok: true,
        data: {
          thread: {
            threadId: "t3-a",
            title: "Fix the parser",
            status: "waiting",
            latestRunId: "run-2",
            activeRunId: "run-2",
            pendingRequestCount: 1,
          },
          recentRuns: [],
          items: [],
        },
      }));
      await pollT3Thread({ ...t.deps, readThread }, bindingId);
      expect(readThread).toHaveBeenCalledTimes(1);
      const runs = await t.wakes();
      expect(runs).toHaveLength(2);
      expect(runs[1]!.task.prompt).toContain("blocked");
      expect((await t.state(bindingId)).wakeRunId).toBe(runs[1]!.id);
    });
  });
});
