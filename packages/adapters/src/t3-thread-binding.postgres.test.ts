import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { createDb, type PrismaClient } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_CONTEXT_TASKS,
  MAX_CONTEXT_TOOLS,
  readRunContextUsage,
} from "./continuation-context.js";
import { createScheduleFromTool } from "./schedule-tools.js";
import {
  addT3BindingUsage,
  applyT3Observation,
  applyT3PushObservation,
  cancelT3CheckSchedules,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
  recordT3ThreadStop,
  runIsT3Check,
} from "./t3-thread-binding.js";
import {
  T3_MESSAGE_COALESCE_MS,
  T3_POLL_MS,
  type T3Observation,
  type T3TimelineMessage,
  t3CheckScheduleName,
  t3WakeNonce,
} from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

function observation(overrides: Partial<T3Observation> = {}): T3Observation {
  return {
    source: "push",
    title: "Fix the parser",
    status: "running",
    latestRunId: "run-1",
    activeRunId: "run-1",
    pending: null,
    latestMessage: null,
    ...overrides,
  };
}

describePostgres("T3 thread bindings and wakes (PostgreSQL)", () => {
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
      data: { id, name: "T3 test", email: `${id}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id, name: "T3 test", slug: id, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id, organizationId: id, name: "T3 test", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    const bot = await prisma.bot.create({
      data: { spaceId: id, userId: id, name: "Coding", color: "test-color" },
    });
    const thread = await prisma.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const enqueued: BackgroundJob[] = [];
    const cancelled: string[] = [];
    const jobs: JobPublisher = {
      enqueue: vi.fn(async (job: BackgroundJob) => {
        enqueued.push(job);
      }),
      cancel: vi.fn(async (key: string) => {
        cancelled.push(key);
      }),
      close: async () => undefined,
    };
    const deps = {
      prisma,
      jobs,
      events: {
        append: vi.fn(async () => ({}) as never),
        notify: vi.fn(async () => undefined),
      },
    };
    const serverId = `server-${id}`;
    const bind = async (t3ThreadId = "t3-thread-1", result: unknown = undefined) =>
      recordT3ThreadBinding(deps, {
        spaceId: id,
        userId: id,
        botId: bot.id,
        threadId: thread.id,
        serverId,
        toolName: "t3_thread_launch",
        args: { title: "Fix the parser", environmentId: "mac" },
        result: result ?? {
          structuredContent: { threadId: t3ThreadId, runId: "run-1", status: "running" },
          content: [],
        },
      });
    const wakes = () =>
      prisma.run.findMany({
        where: { spaceId: id, trigger: "cloud_agent" },
        include: { task: true },
        orderBy: { createdAt: "asc" },
      });
    const state = (bindingId: string) =>
      prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
    // The Bot's runs finish, so what the binding owed it has been delivered.
    const deliverWakes = async (bindingId: string) => {
      await prisma.run.updateMany({
        where: { spaceId: id, trigger: "cloud_agent", status: "queued" },
        data: { status: "completed", completedAt: new Date() },
      });
      return settleT3WakeDelivery(deps, bindingId);
    };
    return {
      id,
      bot,
      thread,
      deps,
      jobs,
      enqueued,
      cancelled,
      serverId,
      bind,
      wakes,
      state,
      deliverWakes,
    };
  }

  describe("recording", () => {
    it("binds the thread a launch names to the Bot and chat", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      expect(bindingId).toBeDefined();
      expect(await t.state(bindingId!)).toMatchObject({
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        t3ThreadId: "t3-thread-1",
        environmentId: "mac",
        title: "Fix the parser",
        runId: "run-1",
        watching: true,
      });
      expect(t.enqueued.map((job) => job.name)).toContain("t3.thread.watch");
    });

    it("reads a result delivered as JSON text", async () => {
      const t = await setup();
      const bindingId = await t.bind("t3-thread-2", {
        content: [{ type: "text", text: JSON.stringify({ threadId: "t3-thread-2", runId: "r9" }) }],
      });
      expect(await t.state(bindingId!)).toMatchObject({ t3ThreadId: "t3-thread-2", runId: "r9" });
    });

    it("ignores other tools, failed calls and results without a thread", async () => {
      const t = await setup();
      const common = {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        args: {},
      };
      expect(
        await recordT3ThreadBinding(t.deps, {
          ...common,
          toolName: "t3_thread_read",
          result: { structuredContent: { threadId: "x" } },
        }),
      ).toBeUndefined();
      expect(
        await recordT3ThreadBinding(t.deps, {
          ...common,
          toolName: "t3_thread_send",
          result: { isError: true, content: [{ type: "text", text: "{}" }] },
        }),
      ).toBeUndefined();
      expect(
        await recordT3ThreadBinding(t.deps, {
          ...common,
          toolName: "t3_thread_send",
          result: { structuredContent: { nothing: true } },
        }),
      ).toBeUndefined();
      expect(
        await recordT3ThreadBinding(t.deps, {
          ...common,
          toolName: "t3_thread_launch",
          result: { structuredContent: { nothing: true } },
        }),
      ).toBeUndefined();
      expect(await prisma.t3ThreadBinding.count({ where: { spaceId: t.id } })).toBe(0);
    });

    it("takes the thread of a send from the call when the receipt omits it", async () => {
      const t = await setup();
      const bindingId = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-from-args", message: "continue" },
        result: { structuredContent: { runId: "run-5", status: "queued" } },
      });
      expect(await t.state(bindingId!)).toMatchObject({
        t3ThreadId: "t3-from-args",
        runId: "run-5",
      });
    });

    it("keeps one binding per thread and re-arms a settled one on send", async () => {
      const t = await setup();
      const bindingId = await t.bind();
      await applyT3Observation(
        t.deps,
        bindingId!,
        observation({ status: "completed", activeRunId: null }),
      );
      await t.deliverWakes(bindingId!);
      await applyT3Observation(
        t.deps,
        bindingId!,
        observation({ source: "read", status: "completed", activeRunId: null }),
      );
      expect(await t.state(bindingId!)).toMatchObject({ watching: false, terminalRunId: "run-1" });

      const again = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-thread-1", message: "Fix the failing test" },
        result: {
          structuredContent: { threadId: "t3-thread-1", runId: "run-2", status: "queued" },
        },
      });
      expect(again).toBe(bindingId);
      expect(await t.state(bindingId!)).toMatchObject({
        watching: true,
        terminalRunId: null,
        runId: "run-2",
        title: "Fix the parser",
      });
      expect(await prisma.t3ThreadBinding.count({ where: { spaceId: t.id } })).toBe(1);
    });
  });

  describe("waking the Bot", () => {
    it("wakes once when the run completes, however often it is observed", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const done = observation({
        status: "completed",
        activeRunId: null,
        latestMessage: { role: "assistant", text: "All criteria pass." },
      });
      const first = await applyT3Observation(t.deps, bindingId, done);
      expect(first?.woke).toBe(true);
      expect(await applyT3Observation(t.deps, bindingId, done)).toMatchObject({ woke: false });
      // The watch does not end while the wake is still on its way to the Bot.
      expect(
        await applyT3Observation(t.deps, bindingId, { ...done, source: "read" }),
      ).toMatchObject({ woke: false, watching: true });
      const runs = await t.wakes();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: "queued",
        botId: t.bot.id,
        threadId: t.thread.id,
        clientNonce: `t3-wake:${bindingId}:terminal:run-1`,
      });
      expect(runs[0]?.task.prompt).toContain("Fix the parser");
      expect(runs[0]?.task.prompt).toContain("All criteria pass.");
      const continues = t.enqueued.filter((job) => job.name === "run.continue");
      expect(continues).toHaveLength(1);

      await t.deliverWakes(bindingId);
      expect(
        await applyT3Observation(t.deps, bindingId, { ...done, source: "read" }),
      ).toMatchObject({ woke: false, watching: false });
      expect(await t.wakes()).toHaveLength(1);
    });

    it("does not wake again for a thread that settled", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const done = observation({ status: "failed", activeRunId: null });
      await applyT3Observation(t.deps, bindingId, done);
      await t.deliverWakes(bindingId);
      await applyT3Observation(t.deps, bindingId, { ...done, source: "read" });
      expect(await applyT3Observation(t.deps, bindingId, done)).toBeUndefined();
      expect(await t.wakes()).toHaveLength(1);
    });

    it("never double-wakes when the same event arrives concurrently", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const done = observation({ status: "completed", activeRunId: null });
      await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          applyT3Observation(t.deps, bindingId, { ...done, source: index % 2 ? "read" : "push" }),
        ),
      );
      expect(await t.wakes()).toHaveLength(1);
    });

    it("wakes immediately when blocked, once per request", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const waiting = (id: string) =>
        observation({
          status: "waiting",
          pending: { id, kind: "command_approval", blocking: true, userOnly: false },
        });
      expect(await applyT3Observation(t.deps, bindingId, waiting("req-1"))).toMatchObject({
        woke: true,
      });
      expect(await applyT3Observation(t.deps, bindingId, waiting("req-1"))).toMatchObject({
        woke: false,
      });
      await applyT3Observation(t.deps, bindingId, observation({ status: "running" }));
      expect(await applyT3Observation(t.deps, bindingId, waiting("req-2"))).toMatchObject({
        woke: true,
      });
      const runs = await t.wakes();
      expect(runs.map((run) => run.clientNonce)).toEqual([
        `t3-wake:${bindingId}:pending:req-1`,
        `t3-wake:${bindingId}:pending:req-2`,
      ]);
      expect(runs[0]?.task.prompt).toMatch(/only be given in T3/);
    });

    it("stays silent for ordinary progress", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      for (const text of ["Reading files", "Running tests", "Tests are green so far"]) {
        await applyT3Observation(
          t.deps,
          bindingId,
          observation({ latestMessage: { role: "assistant", text } }),
        );
      }
      expect(await t.wakes()).toHaveLength(0);
    });

    it("waits for a read before reporting an interruption and skips a restart", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const interrupted = observation({ status: "interrupted", activeRunId: null });
      expect(await applyT3Observation(t.deps, bindingId, interrupted)).toMatchObject({
        woke: false,
      });
      // The read shows a newer run: the executor was restarted, not stopped.
      expect(
        await applyT3Observation(t.deps, bindingId, {
          ...interrupted,
          source: "read",
          activeRunId: "run-2",
        }),
      ).toMatchObject({ woke: false, watching: true });
      expect(await t.state(bindingId)).toMatchObject({ runId: "run-2" });
      expect(await t.wakes()).toHaveLength(0);

      // A confirmed interruption with nothing newer does wake.
      await applyT3Observation(t.deps, bindingId, {
        ...interrupted,
        source: "read",
        latestRunId: "run-2",
      });
      expect(await t.wakes()).toHaveLength(1);
    });

    it("follows the next run after the Bot sent the executor back", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "failed", activeRunId: null }),
      );
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({
          source: "read",
          status: "running",
          latestRunId: "run-2",
          activeRunId: "run-2",
        }),
      );
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "completed", latestRunId: "run-2", activeRunId: null }),
      );
      expect((await t.wakes()).map((run) => run.clientNonce)).toEqual([
        `t3-wake:${bindingId}:terminal:run-1`,
        `t3-wake:${bindingId}:terminal:run-2`,
      ]);
    });

    it("stops watching when the Bot or chat is gone", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await prisma.bot.update({ where: { id: t.bot.id }, data: { archivedAt: new Date() } });
      const result = await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "completed", activeRunId: null }),
      );
      expect(result).toMatchObject({ woke: false, watching: false });
      expect(await t.wakes()).toHaveLength(0);
    });

    it("applies a push update to the bindings of that thread only", async () => {
      const t = await setup();
      const watched = (await t.bind("t3-a"))!;
      const other = (await t.bind("t3-b"))!;
      const woken = await applyT3PushObservation(
        t.deps,
        [t.serverId],
        "t3-a",
        observation({ status: "completed", activeRunId: null }),
      );
      expect(woken).toBe(1);
      expect((await t.state(watched)).terminalRunId).toBe("run-1");
      expect((await t.state(other)).terminalRunId).toBeNull();
    });
  });

  describe("several tasks for one Bot", () => {
    it("keeps each task's binding, wake and state apart", async () => {
      const t = await setup();
      const first = (await t.bind("t3-a"))!;
      const second = (await t.bind("t3-b", {
        structuredContent: { threadId: "t3-b", runId: "run-b", status: "running" },
      }))!;
      await prisma.t3ThreadBinding.update({
        where: { id: second },
        data: { title: "Add the docs" },
      });
      expect(second).not.toBe(first);

      await applyT3PushObservation(
        t.deps,
        [t.serverId],
        "t3-a",
        observation({ status: "completed", activeRunId: null }),
      );
      expect(await t.state(first)).toMatchObject({ terminalRunId: "run-1" });
      expect(await t.state(second)).toMatchObject({ terminalRunId: null, watching: true });

      await applyT3PushObservation(
        t.deps,
        [t.serverId],
        "t3-b",
        observation({
          title: "Add the docs",
          status: "waiting",
          latestRunId: "run-b",
          activeRunId: "run-b",
          pending: { id: "req-b", kind: "user_input", blocking: true, userOnly: false },
        }),
      );

      const runs = await t.wakes();
      expect(runs.map((run) => run.clientNonce)).toEqual([
        `t3-wake:${first}:terminal:run-1`,
        `t3-wake:${second}:pending:req-b`,
      ]);
      expect(runs[0]?.task.prompt.split("\n")[0]).toBe(
        'Task "Fix the parser" (T3 thread t3-a) needs a look.',
      );
      expect(runs[0]?.task.prompt).not.toContain("t3-b");
      expect(runs[1]?.task.prompt.split("\n")[0]).toBe(
        'Task "Add the docs" (T3 thread t3-b) needs a look.',
      );
      expect(runs[1]?.task.prompt).not.toContain("t3-a");
    });

    it("finishing one task cancels only that task's timers", async () => {
      const t = await setup();
      const first = (await t.bind("t3-a"))!;
      await t.bind("t3-ab");
      await t.bind("t3-b");
      const create = async (name: string) => {
        const created = await createScheduleFromTool(t.deps, {
          spaceId: t.id,
          botId: t.bot.id,
          userId: t.id,
          threadId: t.thread.id,
          name,
          prompt: "Look at the thread again.",
          schedule: { delayMinutes: 10 },
        });
        if (!("routineId" in created)) throw new Error("schedule failed");
        return created.routineId;
      };
      const own = await create(t3CheckScheduleName("t3-a", "1"));
      const sameId = await create(t3CheckScheduleName("t3-a"));
      const longerId = await create(t3CheckScheduleName("t3-ab", "1"));
      const sibling = await create(t3CheckScheduleName("t3-b", "1"));

      await applyT3Observation(
        t.deps,
        first,
        observation({ status: "completed", activeRunId: null }),
      );

      const remaining = (await prisma.routine.findMany({ where: { spaceId: t.id } })).map(
        (row) => row.id,
      );
      expect(remaining).not.toContain(own);
      expect(remaining).not.toContain(sameId);
      expect(remaining).toEqual(expect.arrayContaining([longerId, sibling]));
    });
  });

  describe("check schedules", () => {
    async function check(
      t: Awaited<ReturnType<typeof setup>>,
      name: string,
      schedule: Record<string, unknown> = { delayMinutes: 10 },
    ) {
      const created = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name,
        prompt: "Look at the thread again.",
        schedule,
      });
      if (!("routineId" in created)) throw new Error(`schedule failed: ${JSON.stringify(created)}`);
      return created.routineId;
    }

    it("cancels waiting one-off checks for the thread when it ends", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      const mine = await check(t, t3CheckScheduleName("t3-a", "1"));
      const mineToo = await check(t, t3CheckScheduleName("t3-a", "2"));
      const otherThread = await check(t, t3CheckScheduleName("t3-b", "1"));
      const unrelated = await check(t, "Remind me tomorrow", { delayMinutes: 600 });
      const repeating = await check(t, t3CheckScheduleName("t3-a", "repeat"), {
        every: 30,
        unit: "minutes",
      });

      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "completed", activeRunId: null }),
      );

      const left = await prisma.routine.findMany({
        where: { spaceId: t.id },
        select: { id: true },
      });
      const ids = left.map((row) => row.id);
      expect(ids).not.toContain(mine);
      expect(ids).not.toContain(mineToo);
      expect(ids).toEqual(expect.arrayContaining([otherThread, unrelated, repeating]));
      expect(t.cancelled).toEqual(
        expect.arrayContaining([`routine:${mine}`, `routine:${mineToo}`]),
      );
    });

    it("leaves checks alone for a wake that is not the end of the work", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      const pending = await check(t, t3CheckScheduleName("t3-a", "1"));
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({
          status: "waiting",
          pending: { id: "req-1", kind: "user_input", blocking: true, userOnly: false },
        }),
      );
      expect(await prisma.routine.findUnique({ where: { id: pending } })).not.toBeNull();
    });

    it("recognizes a run started by a one-off check and fails closed otherwise", async () => {
      const t = await setup();
      const routineId = await check(t, t3CheckScheduleName("t3-a", "1"));
      const other = await check(t, "Remind me tomorrow", { delayMinutes: 600 });
      expect(await runIsT3Check(prisma, { trigger: "routine", routineId })).toBe(true);
      expect(await runIsT3Check(prisma, { trigger: "user", routineId })).toBe(false);
      expect(await runIsT3Check(prisma, { trigger: "routine", routineId: other })).toBe(false);
      expect(await runIsT3Check(prisma, { trigger: "routine", routineId: "missing" })).toBe(false);
      expect(await runIsT3Check(prisma, { trigger: "routine" })).toBe(false);
      expect(await runIsT3Check({} as never, { trigger: "routine", routineId })).toBe(false);
    });

    it("can be cancelled directly", async () => {
      const t = await setup();
      await t.bind("t3-a");
      await check(t, t3CheckScheduleName("t3-a", "1"));
      const binding = await prisma.t3ThreadBinding.findFirstOrThrow({ where: { spaceId: t.id } });
      expect(await cancelT3CheckSchedules(t.deps, binding)).toBe(1);
      expect(await cancelT3CheckSchedules(t.deps, binding)).toBe(0);
    });
  });
  describe("check timers linked to their task", () => {
    async function linked(
      t: Awaited<ReturnType<typeof setup>>,
      t3ThreadId: string,
      name: string,
      schedule: Record<string, unknown> = { delayMinutes: 10 },
    ) {
      return createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name,
        prompt: "Look at the thread again.",
        schedule,
        t3ThreadId,
      });
    }
    const idOf = (created: Awaited<ReturnType<typeof linked>>) => {
      if (!("routineId" in created)) throw new Error(`schedule failed: ${JSON.stringify(created)}`);
      return created.routineId;
    };

    it("records the task on the check, whatever the Bot named it", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      const routineId = idOf(await linked(t, "t3-a", "Parser fix: look again"));
      expect(await prisma.routine.findUnique({ where: { id: routineId } })).toMatchObject({
        t3ThreadId: "t3-a",
      });
      const run = { trigger: "routine", routineId };
      expect(await runIsT3Check(prisma, run)).toBe(true);
      expect(
        await loadT3ContinuationContext(prisma, {
          ...run,
          botId: t.bot.id,
          spaceId: t.id,
          userId: t.id,
          threadId: t.thread.id,
        }),
      ).toMatchObject({ bindingId });
    });

    it("keeps one waiting check per task, replacing the earlier ones", async () => {
      const t = await setup();
      await t.bind("t3-a");
      await t.bind("t3-b");
      const first = idOf(await linked(t, "t3-a", "Parser fix: look again"));
      const legacy = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: t3CheckScheduleName("t3-a", "2"),
        prompt: "Look at the thread again.",
        schedule: { delayMinutes: 20 },
      });
      const otherTask = idOf(await linked(t, "t3-b", "Docs: look again"));
      const unrelated = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: "Remind me tomorrow",
        prompt: "Remind me.",
        schedule: { delayMinutes: 600 },
      });

      // The same name again is a replacement, not a clash.
      const next = await linked(t, "t3-a", "Parser fix: look again", { delayMinutes: 30 });
      const nextId = idOf(next);
      expect(next).toMatchObject({ replaced: expect.arrayContaining([first]) });

      const ids = (
        await prisma.routine.findMany({ where: { spaceId: t.id }, select: { id: true } })
      ).map((row) => row.id);
      expect(ids).not.toContain(first);
      expect(ids).not.toContain("routineId" in legacy ? legacy.routineId : "none");
      expect(ids).toEqual(
        expect.arrayContaining([
          nextId,
          otherTask,
          "routineId" in unrelated ? unrelated.routineId : "none",
        ]),
      );
      expect(t.cancelled).toEqual(expect.arrayContaining([`routine:${first}`]));
    });

    it("refuses a link to a repeating schedule or to a task this chat does not have", async () => {
      const t = await setup();
      await t.bind("t3-a");
      expect(
        await linked(t, "t3-a", "Parser fix: every half hour", { every: 30, unit: "minutes" }),
      ).toMatchObject({ error: expect.stringMatching(/one-time/i) });
      expect(await linked(t, "t3-unknown", "Unknown task")).toMatchObject({
        error: expect.stringMatching(/T3 task/i),
      });
      expect(await prisma.routine.count({ where: { spaceId: t.id } })).toBe(0);
    });

    it("keeps the waiting check when its replacement is refused", async () => {
      const t = await setup();
      await t.bind("t3-a");
      const waiting = idOf(await linked(t, "t3-a", "Parser fix: look again"));
      await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: "Taken name",
        prompt: "Something else.",
        schedule: { delayMinutes: 600 },
      });

      expect(await linked(t, "t3-a", "Taken name", { delayMinutes: 30 })).toMatchObject({
        error: expect.stringMatching(/already has that name/i),
      });
      expect(await prisma.routine.findUnique({ where: { id: waiting } })).not.toBeNull();
      expect(t.cancelled).not.toContain(`routine:${waiting}`);
    });

    it("cancels the task's check when the task ends, whatever its name", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await t.bind("t3-b");
      const mine = idOf(await linked(t, "t3-a", "Parser fix: look again"));
      const other = idOf(await linked(t, "t3-b", "Docs: look again"));
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "completed", activeRunId: null }),
      );
      expect(await prisma.routine.findUnique({ where: { id: mine } })).toBeNull();
      expect(await prisma.routine.findUnique({ where: { id: other } })).not.toBeNull();
    });
  });

  describe("continuing a delegated task", () => {
    const send = (
      t: Awaited<ReturnType<typeof setup>>,
      t3ThreadId: string,
      used?: { skills: string[]; tools: string[] },
    ) =>
      recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: t3ThreadId, message: "continue" },
        result: { structuredContent: { threadId: t3ThreadId, runId: "run-2", status: "queued" } },
        ...(used ? { used } : {}),
      });
    const launch = (
      t: Awaited<ReturnType<typeof setup>>,
      t3ThreadId: string,
      used?: { skills: string[]; tools: string[] },
    ) =>
      recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_launch",
        args: { title: "Fix the parser" },
        result: { structuredContent: { threadId: t3ThreadId, runId: "run-1" } },
        ...(used ? { used } : {}),
      });
    const runOf = (t: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown>) => ({
      trigger: "user",
      botId: t.bot.id,
      spaceId: t.id,
      userId: t.id,
      threadId: t.thread.id,
      ...extra,
    });
    const firstWake = async (t: Awaited<ReturnType<typeof setup>>, bindingId: string) => {
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ status: "completed", activeRunId: null }),
      );
      return (await t.wakes())[0]!;
    };

    it("records the skill and tools the launching run used", async () => {
      const t = await setup();
      const bindingId = await launch(t, "t3-a", {
        skills: ["Dispatch"],
        tools: ["server-1:t3_thread_read", "server-1:t3_thread_send"],
      });
      expect(await t.state(bindingId!)).toMatchObject({
        skillNames: ["Dispatch"],
        toolIds: ["server-1:t3_thread_read", "server-1:t3_thread_send"],
      });
    });

    it("adds what a later send used and keeps what came before", async () => {
      const t = await setup();
      const bindingId = await launch(t, "t3-a", {
        skills: ["Dispatch"],
        tools: ["server-1:a", "server-1:b"],
      });
      await send(t, "t3-a", {
        skills: ["Dispatch", "Review"],
        tools: ["server-1:b", "server-1:c"],
      });
      expect(await t.state(bindingId!)).toMatchObject({
        skillNames: ["Dispatch", "Review"],
        toolIds: ["server-1:a", "server-1:b", "server-1:c"],
      });
      // The same send again changes nothing.
      await send(t, "t3-a", {
        skills: ["Dispatch", "Review"],
        tools: ["server-1:b", "server-1:c"],
      });
      expect(await t.state(bindingId!)).toMatchObject({
        skillNames: ["Dispatch", "Review"],
        toolIds: ["server-1:a", "server-1:b", "server-1:c"],
      });
    });

    it("keeps the record when a send brings no usage", async () => {
      const t = await setup();
      const bindingId = await launch(t, "t3-a", { skills: ["Dispatch"], tools: ["server-1:a"] });
      await send(t, "t3-a");
      expect(await t.state(bindingId!)).toMatchObject({
        skillNames: ["Dispatch"],
        toolIds: ["server-1:a"],
      });
    });

    it("gives a wake run the context of its own task only", async () => {
      const t = await setup();
      const a = (await launch(t, "t3-a", { skills: ["Dispatch"], tools: ["server-1:a"] }))!;
      const b = (await launch(t, "t3-b", { skills: ["Audit"], tools: ["server-1:b"] }))!;
      const wakeA = await firstWake(t, a);
      expect(await loadT3ContinuationContext(prisma, wakeA)).toEqual({
        bindingId: a,
        skillNames: ["Dispatch"],
        toolIds: ["server-1:a"],
      });
      await applyT3Observation(t.deps, b, observation({ status: "completed", activeRunId: null }));
      const wakeB = (await t.wakes()).find((run) => run.clientNonce?.includes(b))!;
      expect(await loadT3ContinuationContext(prisma, wakeB)).toEqual({
        bindingId: b,
        skillNames: ["Audit"],
        toolIds: ["server-1:b"],
      });
    });

    it("gives a one-off check the context of the thread its name points at", async () => {
      const t = await setup();
      const bindingA = await launch(t, "t3-a", { skills: ["Dispatch"], tools: ["server-1:a"] });
      await launch(t, "t3-ab", { skills: ["Audit"], tools: ["server-1:ab"] });
      const created = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: t3CheckScheduleName("t3-a", "2"),
        prompt: "Look at the thread again.",
        schedule: { delayMinutes: 10 },
      });
      if (!("routineId" in created)) throw new Error("schedule failed");
      const plain = await createScheduleFromTool(t.deps, {
        spaceId: t.id,
        botId: t.bot.id,
        userId: t.id,
        threadId: t.thread.id,
        name: "Remind me tomorrow",
        prompt: "Remind me.",
        schedule: { delayMinutes: 600 },
      });
      if (!("routineId" in plain)) throw new Error("schedule failed");

      expect(
        await loadT3ContinuationContext(
          prisma,
          runOf(t, { trigger: "routine", routineId: created.routineId }),
        ),
      ).toEqual({ bindingId: bindingA, skillNames: ["Dispatch"], toolIds: ["server-1:a"] });
      // Only a T3 check continues a task.
      expect(
        await loadT3ContinuationContext(
          prisma,
          runOf(t, { trigger: "routine", routineId: plain.routineId }),
        ),
      ).toBeUndefined();
      // A run that serves a person is not a check: it gets every task in flight, not one.
      expect(
        await loadT3ContinuationContext(
          prisma,
          runOf(t, { trigger: "user", routineId: created.routineId }),
        ),
      ).toMatchObject({
        skillNames: ["Dispatch", "Audit"],
        toolIds: ["server-1:a", "server-1:ab"],
        tasks: [
          { title: "Fix the parser", t3ThreadId: "t3-a" },
          { title: "Fix the parser", t3ThreadId: "t3-ab" },
        ],
      });
    });

    it("stores what a run used on the run, and reads it back", async () => {
      const t = await setup();
      const bindingId = (await launch(t, "t3-a"))!;
      const wake = await firstWake(t, bindingId);
      expect(readRunContextUsage(wake.contextUsage)).toEqual({ skills: [], tools: [] });
      const used = { skills: ["Dispatch"], tools: ["server-1:t3_thread_read"] };
      await prisma.run.updateMany({ where: { id: wake.id }, data: { contextUsage: used } });
      const stored = await prisma.run.findUniqueOrThrow({ where: { id: wake.id } });
      expect(stored.contextUsage).toEqual(used);
      expect(readRunContextUsage(stored.contextUsage)).toEqual(used);
    });

    it("names the task even before anything was recorded for it", async () => {
      const t = await setup();
      const quiet = (await launch(t, "t3-quiet"))!;
      const wake = await firstWake(t, quiet);
      expect(await loadT3ContinuationContext(prisma, wake)).toEqual({
        bindingId: quiet,
        skillNames: [],
        toolIds: [],
      });
    });

    it("answers nothing for other runs or any doubt", async () => {
      const t = await setup();
      const quiet = (await launch(t, "t3-quiet"))!;
      const wake = await firstWake(t, quiet);
      // A Bot has one direct chat; another chat is only a different thread id here.
      const otherChat = { id: `other-chat-${t.id}` };
      expect(
        await loadT3ContinuationContext(prisma, runOf(t, { threadId: otherChat.id })),
      ).toBeUndefined();
      expect(
        await loadT3ContinuationContext(
          prisma,
          runOf(t, { trigger: "cloud_agent", clientNonce: "t3-wake:missing:terminal:x" }),
        ),
      ).toBeUndefined();
      expect(await loadT3ContinuationContext({} as never, wake)).toBeUndefined();
    });

    it("adds what a continuing run used to its task, without losing what was there", async () => {
      const t = await setup();
      const bindingId = (await launch(t, "t3-a", {
        skills: ["Dispatch"],
        tools: ["server-1:a"],
      }))!;
      const scope = { botId: t.bot.id, spaceId: t.id, userId: t.id };
      await addT3BindingUsage(prisma, scope, bindingId, {
        skills: [],
        tools: ["server-1:t3_thread_read"],
      });
      await addT3BindingUsage(prisma, scope, bindingId, {
        skills: [],
        tools: ["server-1:t3_thread_read", "server-1:t3_thread_send"],
      });
      expect(await t.state(bindingId)).toMatchObject({
        skillNames: ["Dispatch"],
        toolIds: ["server-1:a", "server-1:t3_thread_read", "server-1:t3_thread_send"],
      });
    });

    it("adds usage only to the Bot's own task", async () => {
      const t = await setup();
      const other = await setup();
      const bindingId = (await launch(t, "t3-a", { skills: ["Dispatch"], tools: [] }))!;
      await addT3BindingUsage(
        prisma,
        { botId: other.bot.id, spaceId: other.id, userId: other.id },
        bindingId,
        { skills: ["Intruder"], tools: ["server-1:x"] },
      );
      await addT3BindingUsage(prisma, { botId: t.bot.id, spaceId: t.id, userId: t.id }, "missing", {
        skills: ["Ghost"],
        tools: [],
      });
      expect(await t.state(bindingId)).toMatchObject({ skillNames: ["Dispatch"], toolIds: [] });
    });

    it("never hands one Bot another Bot's task", async () => {
      const t = await setup();
      const other = await setup();
      const mine = (await launch(t, "t3-a", { skills: ["Dispatch"], tools: ["server-1:a"] }))!;
      const wake = await firstWake(t, mine);
      expect(
        await loadT3ContinuationContext(prisma, { ...wake, botId: other.bot.id }),
      ).toBeUndefined();
    });
  });

  describe("a run that serves a person while delegated work is in flight", () => {
    const launch = async (
      t: Awaited<ReturnType<typeof setup>>,
      t3ThreadId: string,
      title: string,
      used?: { skills: string[]; tools: string[] },
      threadId = t.thread.id,
    ) => {
      // Tasks are ordered by when they last changed; keep their timestamps apart.
      await new Promise((resolve) => setTimeout(resolve, 3));
      return recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId,
        serverId: t.serverId,
        toolName: "t3_thread_launch",
        args: { title },
        result: { structuredContent: { threadId: t3ThreadId, runId: "run-1" } },
        ...(used ? { used } : {}),
      });
    };
    const run = (t: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown> = {}) => ({
      trigger: "user",
      botId: t.bot.id,
      spaceId: t.id,
      userId: t.id,
      threadId: t.thread.id,
      ...extra,
    });

    it("hands a user-triggered run the one task in flight, with what it used", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser", {
        skills: ["Dispatch"],
        tools: ["server-1:t3_thread_read"],
      });
      for (const trigger of ["user", "follow_up", "cloud_agent"]) {
        expect(await loadT3ContinuationContext(prisma, run(t, { trigger }))).toEqual({
          // A person's run continues no task in particular, so it has no binding to add to.
          skillNames: ["Dispatch"],
          toolIds: ["server-1:t3_thread_read"],
          tasks: [{ title: "Fix the parser", t3ThreadId: "t3-a" }],
        });
      }
    });

    it("names the task even before anything was recorded for it", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser");
      expect(await loadT3ContinuationContext(prisma, run(t))).toEqual({
        skillNames: [],
        toolIds: [],
        tasks: [{ title: "Fix the parser", t3ThreadId: "t3-a" }],
      });
    });

    it("merges several tasks and attributes what the run uses to none of them", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser", { skills: ["Dispatch"], tools: ["server-1:a"] });
      await launch(t, "t3-b", "Add the tests", {
        skills: ["Audit", "Dispatch"],
        tools: ["server-1:b"],
      });
      const context = await loadT3ContinuationContext(prisma, run(t));
      expect(context).toEqual({
        skillNames: ["Audit", "Dispatch"],
        toolIds: ["server-1:a", "server-1:b"],
        tasks: [
          { title: "Fix the parser", t3ThreadId: "t3-a" },
          { title: "Add the tests", t3ThreadId: "t3-b" },
        ],
      });
      expect(context).not.toHaveProperty("bindingId");
    });

    it("keeps the caps when many tasks are in flight", async () => {
      const t = await setup();
      for (let index = 0; index < 7; index += 1) {
        await launch(t, `t3-${index}`, `Task ${index}`, {
          skills: [`Skill ${index}`],
          tools: Array.from({ length: 10 }, (_unused, tool) => `server-1:${index}-${tool}`),
        });
      }
      const context = (await loadT3ContinuationContext(prisma, run(t)))!;
      // The newest tasks are named and their skills and tools survive the caps.
      expect(context.tasks).toHaveLength(MAX_CONTEXT_TASKS);
      expect(context.tasks!.map((task) => task.t3ThreadId)).toEqual([
        "t3-2",
        "t3-3",
        "t3-4",
        "t3-5",
        "t3-6",
      ]);
      expect(context.skillNames).toEqual(["Skill 3", "Skill 4", "Skill 5", "Skill 6"]);
      expect(context.toolIds).toHaveLength(MAX_CONTEXT_TOOLS);
      expect(context.toolIds.at(-1)).toBe("server-1:6-9");
    });

    it("leaves out tasks that are finished, stopped, elsewhere or another Bot's", async () => {
      const t = await setup();
      const other = await setup();
      // A Bot has one direct chat; another chat is only a different thread id here.
      const otherChat = { id: `other-chat-${t.id}` };
      const settled = (await launch(t, "t3-settled", "Settled", { skills: ["S"], tools: [] }))!;
      const stopped = (await launch(t, "t3-stopped", "Stopped", { skills: ["P"], tools: [] }))!;
      await launch(t, "t3-elsewhere", "Elsewhere", { skills: ["E"], tools: [] }, otherChat.id);
      await launch(other, "t3-theirs", "Theirs", { skills: ["T"], tools: [] });
      await launch(t, "t3-live", "Live", { skills: ["L"], tools: [] });
      await prisma.t3ThreadBinding.update({ where: { id: settled }, data: { watching: false } });
      await prisma.t3ThreadBinding.update({
        where: { id: stopped },
        data: { stoppedAt: new Date() },
      });
      expect(await loadT3ContinuationContext(prisma, run(t))).toMatchObject({
        skillNames: ["L"],
        tasks: [{ title: "Live", t3ThreadId: "t3-live" }],
      });
      expect(
        await loadT3ContinuationContext(prisma, run(t, { botId: other.bot.id })),
      ).toBeUndefined();
    });

    it("answers nothing for runs that are not part of the conversation", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser", { skills: ["Dispatch"], tools: [] });
      for (const trigger of ["routine", "webhook", "created", "tickets", "bot_message"]) {
        expect(await loadT3ContinuationContext(prisma, run(t, { trigger }))).toBeUndefined();
      }
    });

    it("answers nothing when the lookup fails", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser");
      const broken = {
        t3ThreadBinding: {
          findMany: async () => {
            throw new Error("database offline");
          },
        },
        routine: {},
      };
      expect(await loadT3ContinuationContext(broken as never, run(t))).toBeUndefined();
    });
  });

  describe("a thread the Bot stopped itself", () => {
    const interrupt = (
      t: Awaited<ReturnType<typeof setup>>,
      result: unknown = { structuredContent: { threadId: "t3-a", status: "interrupted" } },
      args: Record<string, unknown> = { threadId: "t3-a", runId: "run-1" },
      botId = t.bot.id,
    ) =>
      recordT3ThreadStop(t.deps, {
        botId,
        serverId: t.serverId,
        toolName: "t3_thread_interrupt",
        args,
        result,
      });
    const stopped = { status: "interrupted", activeRunId: null };

    it("stops watching the thread and marks who stopped it", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      expect(await interrupt(t)).toBe(true);
      expect(await t.state(bindingId)).toMatchObject({ watching: false, nextCheckAt: null });
      expect((await t.state(bindingId)).stoppedAt).toBeInstanceOf(Date);
    });

    it("does not wake the Bot for the interrupted state it caused", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await interrupt(t);
      expect(
        await applyT3Observation(t.deps, bindingId, observation({ ...stopped, source: "push" })),
      ).toBeUndefined();
      expect(
        await applyT3Observation(t.deps, bindingId, observation({ ...stopped, source: "read" })),
      ).toBeUndefined();
      expect(
        await applyT3PushObservation(
          t.deps,
          [t.serverId],
          "t3-a",
          observation({ ...stopped, source: "push" }),
        ),
      ).toBe(0);
      expect(await t.wakes()).toHaveLength(0);
    });

    it("never wakes a binding that is marked stopped, whatever its watching flag says", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { stoppedAt: new Date(), watching: true },
      });
      expect(
        await applyT3Observation(
          t.deps,
          bindingId,
          observation({ status: "completed", activeRunId: null, source: "read" }),
        ),
      ).toBeUndefined();
      expect(await t.wakes()).toHaveLength(0);
    });

    it("is re-armed by a later send, and the new run wakes the Bot", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await interrupt(t);
      await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-a", message: "Try the other approach" },
        result: { structuredContent: { threadId: "t3-a", runId: "run-2", status: "queued" } },
      });
      expect(await t.state(bindingId)).toMatchObject({
        watching: true,
        stoppedAt: null,
        runId: "run-2",
      });
      const done = observation({
        status: "completed",
        latestRunId: "run-2",
        activeRunId: null,
      });
      expect(await applyT3Observation(t.deps, bindingId, done)).toMatchObject({ woke: true });
      expect(await t.wakes()).toHaveLength(1);
    });

    it("leaves the watch alone when the interrupt failed or names no bound thread", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      expect(await interrupt(t, { isError: true, content: [{ type: "text", text: "{}" }] })).toBe(
        false,
      );
      expect(await interrupt(t, { structuredContent: { error: "thread not found" } })).toBe(false);
      expect(await interrupt(t, { structuredContent: { threadId: "t3-unknown" } })).toBe(false);
      expect(await interrupt(t, { structuredContent: {} }, {})).toBe(false);
      await expect(
        recordT3ThreadStop(t.deps, {
          botId: t.bot.id,
          serverId: t.serverId,
          toolName: "t3_thread_read",
          args: { threadId: "t3-a" },
          result: { structuredContent: {} },
        }),
      ).resolves.toBe(false);
      expect(await t.state(bindingId)).toMatchObject({ watching: true, stoppedAt: null });
    });

    it("takes the thread from the call when the receipt omits it", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      expect(await interrupt(t, { structuredContent: { ok: true } })).toBe(true);
      expect(await t.state(bindingId)).toMatchObject({ watching: false });
    });

    it("only stops the Bot's own binding of a thread", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      const other = await setup();
      expect(await interrupt(t, undefined, undefined, other.bot.id)).toBe(false);
      expect(await t.state(bindingId)).toMatchObject({ watching: true, stoppedAt: null });
    });
  });
  describe("executor messages while the work runs", () => {
    const long = T3_MESSAGE_COALESCE_MS + 60_000;
    const said = (
      position: number,
      text: string,
      overrides: Partial<T3TimelineMessage> = {},
    ): T3TimelineMessage => ({
      id: `m-${position}`,
      position,
      fromExecutor: true,
      completed: true,
      text,
      truncated: false,
      at: new Date(Date.now() - long),
      ...overrides,
    });
    const read = (messages: T3TimelineMessage[], overrides: Partial<T3Observation> = {}) =>
      observation({ source: "read", messages, ...overrides });
    const dueNow = (bindingId: string) =>
      prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { messagesDueAt: new Date(Date.now() - 1000) },
      });
    const busyRun = async (t: Awaited<ReturnType<typeof setup>>, status: string) => {
      const task = await prisma.task.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          prompt: "Something else",
          status: "running",
        },
      });
      return prisma.run.create({
        data: {
          spaceId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          userId: t.id,
          taskId: task.id,
          status,
          trigger: "user",
        },
      });
    };

    it("waits a short window after a new message, then wakes once with every message since", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const before = Date.now();
      await applyT3Observation(
        t.deps,
        bindingId,
        read([said(2, "Opened PR #7", { at: new Date() })]),
      );
      expect(await t.wakes()).toHaveLength(0);
      const waiting = await t.state(bindingId);
      expect(waiting.messagesDueAt!.getTime()).toBeGreaterThanOrEqual(
        before + T3_MESSAGE_COALESCE_MS - 1000,
      );
      expect(waiting.nextCheckAt!.getTime()).toBeLessThanOrEqual(waiting.messagesDueAt!.getTime());

      await dueNow(bindingId);
      const both = read([said(2, "Opened PR #7"), said(4, "CI is running")]);
      await applyT3Observation(t.deps, bindingId, both);
      await applyT3Observation(t.deps, bindingId, both);
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.clientNonce).toBe(t3WakeNonce(bindingId, "messages:m-4"));
      expect(wakes[0]!.task.prompt).toContain("Opened PR #7");
      expect(wakes[0]!.task.prompt).toContain("CI is running");
      expect(wakes[0]!.task.prompt).not.toContain("NO_RESPONSE");
      expect(await t.state(bindingId)).toMatchObject({
        status: "running",
        messagePosition: 4,
        messageId: "m-4",
        messagesDueAt: null,
        wakeKey: "messages:m-4",
        watching: true,
      });
    });

    it("holds messages while the Bot has a run in progress in the chat, then hands them over", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      const run = await busyRun(t, "waiting_input");
      await applyT3Observation(t.deps, bindingId, read([said(2, "first")]));
      expect(await t.wakes()).toHaveLength(0);
      const held = await t.state(bindingId);
      expect(held.messagesDueAt).not.toBeNull();
      expect(held.nextCheckAt!.getTime()).toBeLessThanOrEqual(Date.now() + T3_POLL_MS);

      await prisma.run.update({ where: { id: run.id }, data: { status: "completed" } });
      await applyT3Observation(t.deps, bindingId, read([said(2, "first"), said(3, "second")]));
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.task.prompt).toContain("first");
      expect(wakes[0]!.task.prompt).toContain("second");
    });

    it("delivers the final message with the terminal wake, once", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(
        t.deps,
        bindingId,
        read([said(2, "Tests pass", { at: new Date() })]),
      );
      const finished = read([said(2, "Tests pass"), said(5, "Opened PR #9, all criteria met")], {
        status: "completed",
        activeRunId: null,
      });
      await applyT3Observation(t.deps, bindingId, finished);
      const wakes = await t.wakes();
      expect(wakes.map((wake) => wake.clientNonce)).toEqual([
        t3WakeNonce(bindingId, "terminal:run-1"),
      ]);
      expect(wakes[0]!.task.prompt).toContain("Tests pass");
      expect(wakes[0]!.task.prompt).toContain("Opened PR #9");

      await t.deliverWakes(bindingId);
      await applyT3Observation(t.deps, bindingId, finished);
      expect(await t.wakes()).toHaveLength(1);
      expect(await t.state(bindingId)).toMatchObject({ watching: false, messagesDueAt: null });
    });

    it("does not repeat in the terminal wake what a message wake already delivered", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(t.deps, bindingId, read([said(2, "Opened PR #9")]));
      await t.deliverWakes(bindingId);
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({
          status: "completed",
          activeRunId: null,
          latestMessage: { id: "m-2", role: "assistant", text: "Opened PR #9" },
        }),
      );
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(2);
      expect(wakes[1]!.task.prompt).toContain("finished");
      expect(wakes[1]!.task.prompt).not.toContain("Opened PR #9");
    });

    it("counts only what follows the Bot's own message after it sent the executor back", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-thread-1", message: "Fix the failing test" },
        result: {
          structuredContent: {
            threadId: "t3-thread-1",
            runId: "run-2",
            messageId: "m-sent",
            status: "queued",
          },
        },
      });
      expect(await t.state(bindingId)).toMatchObject({
        messagePosition: null,
        messageId: "m-sent",
      });
      await applyT3Observation(
        t.deps,
        bindingId,
        read([
          said(2, "Old news"),
          said(3, "Fix the failing test", { id: "m-sent", fromExecutor: false }),
          said(6, "Fixed it"),
        ]),
      );
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.task.prompt).toContain("Fixed it");
      expect(wakes[0]!.task.prompt).not.toContain("Old news");
    });

    it("starts silently on a thread watched before messages were tracked", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { messagePosition: null, messageId: null },
      });
      await applyT3Observation(t.deps, bindingId, read([said(2, "a"), said(3, "b")]));
      expect(await t.wakes()).toHaveLength(0);
      expect(await t.state(bindingId)).toMatchObject({ messagePosition: 3, messageId: "m-3" });
      await applyT3Observation(t.deps, bindingId, read([said(3, "b"), said(4, "c")]));
      expect(await t.wakes()).toHaveLength(1);
    });

    it("never wakes for messages on a thread the Bot stopped", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await recordT3ThreadStop(t.deps, {
        botId: t.bot.id,
        serverId: t.serverId,
        toolName: "t3_thread_interrupt",
        args: { threadId: "t3-a" },
        result: { structuredContent: { threadId: "t3-a", status: "interrupted" } },
      });
      await prisma.t3ThreadBinding.update({ where: { id: bindingId }, data: { watching: true } });
      await applyT3Observation(t.deps, bindingId, read([said(2, "still here")]));
      expect(await t.wakes()).toHaveLength(0);
    });

    it("keeps each task's message wake its own, one run at a time in the chat", async () => {
      const t = await setup();
      const bindingA = (await t.bind("t3-a"))!;
      const bindingB = (await t.bind("t3-b"))!;
      await applyT3Observation(t.deps, bindingA, read([said(2, "A news")]));
      await applyT3Observation(t.deps, bindingB, read([said(2, "B news")]));
      expect((await t.wakes()).map((wake) => wake.clientNonce)).toEqual([
        t3WakeNonce(bindingA, "messages:m-2"),
      ]);
      await t.deliverWakes(bindingA);
      await applyT3Observation(t.deps, bindingB, read([said(2, "B news")]));
      const wakes = await t.wakes();
      expect(wakes.map((wake) => wake.clientNonce)).toEqual([
        t3WakeNonce(bindingA, "messages:m-2"),
        t3WakeNonce(bindingB, "messages:m-2"),
      ]);
      expect(wakes[1]!.task.prompt).toContain("B news");
      expect(wakes[1]!.task.prompt).not.toContain("A news");
    });

    it("re-delivers a message wake whose run failed", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(t.deps, bindingId, read([said(2, "Opened PR #7")]));
      const [first] = await t.wakes();
      await prisma.run.update({
        where: { id: first!.id },
        data: { status: "failed", completedAt: new Date(Date.now() - 2 * 60_000) },
      });
      expect(await settleT3WakeDelivery(t.deps, bindingId)).toBe("waiting");
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(2);
      expect(wakes[1]!.task.prompt).toContain("Opened PR #7");
    });

    it("asks for a read when a push shows a new executor message, even with a healthy stream", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({ latestMessage: { id: "m-2", role: "assistant", text: "Openi" } }),
        { pushHealthy: true },
      );
      const state = await t.state(bindingId);
      expect(await t.wakes()).toHaveLength(0);
      expect(state.nextCheckAt!.getTime()).toBeLessThanOrEqual(Date.now() + T3_MESSAGE_COALESCE_MS);
    });
  });
});
