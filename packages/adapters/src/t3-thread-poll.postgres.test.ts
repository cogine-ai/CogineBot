import { randomUUID } from "node:crypto";
import type { BackgroundJob, ConnectorCall, JobPublisher } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { WORK_POOL_NO_WORK } from "@rakazo/core";
import { createDb, finalizeRun, type PrismaClient } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyT3Observation,
  beginT3Control,
  finishT3Control,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
  recordT3ThreadStop,
} from "./t3-thread-binding.js";
import {
  createT3ThreadReader,
  pollT3Thread,
  reconcileT3ThreadWatches,
  requestT3WatchRead,
  type T3ThreadReader,
} from "./t3-thread-poll.js";
import { T3_MAX_READ_ERRORS, T3_WAKE_MAX_ATTEMPTS } from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";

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
    }))!.id;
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

  async function dispatch(bindingId: string, issue: number, status = "completed") {
    const { threadId, botId, spaceId, userId } = await state(bindingId);
    const identity = { threadId, botId, spaceId, userId };
    const task = await prisma.task.create({
      data: { ...identity, prompt: "Fixture assignment", status },
    });
    return prisma.run.create({
      data: {
        ...identity,
        taskId: task.id,
        status,
        trigger: WORK_POOL_TRIGGER,
        origin: WORK_POOL_TRIGGER,
        workPoolItemUrl: `https://github.com/example-org/example-repo/issues/${issue}`,
        ...(status === "running" && { leaseOwner: "worker", leaseFence: 1 }),
      },
    });
  }

  const terminal = (runId: string, status: string) => ({
    source: "read" as const,
    status,
    latestRunId: runId,
    activeRunId: null,
    pending: null,
    latestMessage: null,
  });

  it("recovers a lost first send receipt after a shell event brings a read forward", async () => {
    let empty = true;
    const t = await setup(async () => ({
      ok: true,
      data: readResult(
        empty
          ? { status: "idle", activeRunId: null, latestRunId: null }
          : { status: "completed", activeRunId: null },
      ),
    }));
    const binding = await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { status: "idle", watching: false, runId: null, nextCheckAt: null },
    });
    await beginT3Control(prisma, binding, "t3_thread_send");
    const due = () =>
      requestT3WatchRead(t.deps, [binding.serverId], binding.t3ThreadId, new Date());
    await due();
    await pollT3Thread(t.deps, binding.id);
    expect(await state(binding.id)).toMatchObject({
      watching: true,
      nextCheckAt: expect.any(Date),
    });
    expect(await wakes(t.id)).toHaveLength(0);
    empty = false;
    await due();
    await pollT3Thread(t.deps, binding.id);
    expect(await state(binding.id)).toMatchObject({ terminalRunId: "run-1", errorCount: 0 });
    expect(await wakes(t.id)).toHaveLength(1);
  });

  it("does not exhaust first-send recovery on healthy idle reads before a late start", async () => {
    let pending = true;
    const t = await setup(async () => ({
      ok: true,
      data: readResult(
        pending
          ? { status: "idle", activeRunId: null, latestRunId: null }
          : { status: "completed", activeRunId: null },
      ),
    }));
    const where = { id: t.bindingId };
    await prisma.t3ThreadBinding.update({
      where,
      data: { status: "idle", runId: null, controlSequence: 1, errorCount: T3_MAX_READ_ERRORS - 1 },
    });
    for (let i = 0; i < 2; i++) {
      await pollT3Thread(t.deps, t.bindingId);
      const binding = await state(t.bindingId);
      expect(binding).toMatchObject({
        watching: true,
        status: "idle",
        errorCount: 0,
        wakeKey: null,
      });
      expect(binding.nextCheckAt!.getTime()).toBeGreaterThan(Date.now() + 60_000);
      expect(await wakes(t.id)).toHaveLength(0);
      await prisma.t3ThreadBinding.update({ where, data: { nextCheckAt: new Date(0) } });
    }
    pending = false;
    await pollT3Thread(t.deps, t.bindingId);
    expect(await state(t.bindingId)).toMatchObject({ terminalRunId: "run-1", errorCount: 0 });
    expect(await wakes(t.id)).toHaveLength(1);
  });

  it("reports an unknown outcome after exhausting first-send recovery", async () => {
    const t = await setup(async () => ({ ok: false, reason: "Read unavailable" }));
    const where = { id: t.bindingId };
    await prisma.t3ThreadBinding.update({
      where,
      data: { status: "idle", runId: null, controlSequence: 1, errorCount: T3_MAX_READ_ERRORS - 1 },
    });
    await pollT3Thread(t.deps, t.bindingId);
    const binding = await state(t.bindingId);
    expect(binding).toMatchObject({ status: "unverified", wakeKey: "unreadable:unknown:1" });
    const wake = await prisma.run.findUniqueOrThrow({
      where: { id: binding.wakeRunId! },
      include: { task: true },
    });
    expect(wake.task.prompt).toContain("never confirmed a run");
    await prisma.run.update({ where: { id: wake.id }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, t.bindingId);
    expect(await state(t.bindingId)).toMatchObject({ watching: false, nextCheckAt: null });

    const send = () =>
      beginT3Control(prisma, { ...binding, ownerBindingId: binding.id }, "t3_thread_send");
    const refused = await send();
    expect(refused).toMatchObject({ armed: true });
    await finishT3Control(prisma, refused!, true);
    expect(await state(t.bindingId)).toMatchObject({
      status: "unverified",
      watching: false,
      nextCheckAt: null,
      controlLeaseUntil: null,
    });
    const retry = await send();
    expect(retry).toMatchObject({ armed: true });
    expect(await state(t.bindingId)).toMatchObject({
      watching: true,
      nextCheckAt: expect.any(Date),
      errorCount: 0,
    });
    await applyT3Observation(t.deps, t.bindingId, terminal("retry", "completed"));
    expect(await state(t.bindingId)).toMatchObject({ runId: "retry", terminalRunId: "retry" });
    expect(await wakes(t.id)).toHaveLength(2);
  });

  it("delivers one unknown outcome for each exhausted first-send attempt", async () => {
    const t = await setup(async () => ({ ok: false, reason: "Read unavailable" }));
    const where = { id: t.bindingId };
    const binding = await prisma.t3ThreadBinding.update({
      where,
      data: { status: "idle", watching: false, runId: null, nextCheckAt: null },
    });
    for (const attempt of [1, 2]) {
      expect(await beginT3Control(prisma, binding, "t3_thread_send")).toMatchObject({
        armed: true,
        controlSequence: attempt,
      });
      await prisma.t3ThreadBinding.update({
        where,
        data: {
          controlLeaseUntil: new Date(0),
          nextCheckAt: new Date(0),
          errorCount: T3_MAX_READ_ERRORS - 1,
        },
      });
      await pollT3Thread(t.deps, t.bindingId);
      const current = await state(t.bindingId);
      expect(current.wakeRunId).toBeTruthy();
      expect(await wakes(t.id)).toHaveLength(attempt);
      await expect(beginT3Control(prisma, binding, "t3_thread_send")).rejects.toThrow(
        "in progress",
      );
      await prisma.run.update({ where: { id: current.wakeRunId! }, data: { status: "completed" } });
      await settleT3WakeDelivery(t.deps, t.bindingId);
      expect(await state(t.bindingId)).toMatchObject({
        status: "unverified",
        watching: false,
        wakeKey: null,
      });
    }
  });

  it("delays an interrupted push read even when a check is already due sooner", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const binding = await state(t.bindingId);
    const due = new Date(Date.now() + 15_000);
    await requestT3WatchRead(t.deps, [binding.serverId], binding.t3ThreadId, due, true);
    expect((await state(t.bindingId)).nextCheckAt).toEqual(due);
    expect(t.enqueued).toContainEqual(expect.objectContaining({ availableAt: due }));
  });

  it.each(["same", "page", "chunk"])(
    "keeps one MCP revision across wake reads (%s)",
    async (changed) => {
      const reply = (position: number, text: string) => ({
        position,
        itemId: `item-${position}`,
        messageId: `message-${position}`,
        type: "assistant_message",
        status: "completed",
        createdBy: "assistant",
        text,
      });
      const read = readResult({ status: "completed", activeRunId: null });
      const t = await setup(async (_binding, page) => ({
        ok: true,
        serverRevision:
          (changed === "page" && page?.afterPosition === 0) || (changed === "chunk" && page?.item)
            ? 8
            : 7,
        data: !page
          ? read
          : page.item
            ? { ...read, items: [reply(0, " tail")] }
            : page.afterPosition === -1
              ? {
                  ...read,
                  items: [
                    { ...reply(0, "x".repeat(2400)), textTruncated: true, nextTextOffset: 2400 },
                  ],
                  hasMore: true,
                  nextPosition: 0,
                }
              : { ...read, items: [reply(7, "second page")] },
      }));
      await pollT3Thread(t.deps, t.bindingId);
      const binding = await state(t.bindingId);
      const wake = await prisma.run.findUniqueOrThrow({
        where: { id: binding.wakeRunId! },
        include: { task: true },
      });
      expect(wake.t3WakeServerRevision).toBe(7);
      if (changed !== "same") {
        expect(wake.task.prompt).not.toContain(" tail");
        expect(wake.task.prompt).not.toContain("second page");
        return;
      }
      expect(wake.task.prompt).toContain(`${"x".repeat(2400)} tail`);
      expect(wake.task.prompt).toContain("second page");
    },
  );

  it("wakes the Bot when it gives up reading T3", async () => {
    const t = await setup(async () => ({ ok: false, reason: "Unavailable" }));
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { errorCount: 199 },
    });
    await pollT3Thread(t.deps, t.bindingId);
    const binding = await state(t.bindingId);
    expect(binding).toMatchObject({ status: "unverified", wakeKey: "unreadable:run-1" });
    const wake = await prisma.run.findUniqueOrThrow({
      where: { id: binding.wakeRunId! },
      include: { task: true },
    });
    expect(wake.task.prompt).toContain("Its outcome is unknown.");
    await prisma.run.update({ where: { id: wake.id }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, t.bindingId);
    expect(await state(t.bindingId)).toMatchObject({ watching: false, wakeKey: null });
  });

  it("does not withdraw a real delivery failure when its binding has moved on", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const { spaceId, userId, botId, threadId, serverId } = await state(t.bindingId);
    const current = await dispatch(t.bindingId, 1, "running");
    const where = { id: current.id };
    await prisma.run.update({ where, data: { workPoolDeliveryOutcome: "failed" } });
    const started = await recordT3ThreadBinding(t.deps, {
      spaceId,
      userId,
      botId,
      threadId,
      serverId,
      workPoolRunId: current.id,
      sourceRunId: current.id,
      toolName: "t3_thread_send",
      args: { threadId: "next" },
      result: { structuredContent: { threadId: "next", runId: "real" } },
    });
    expect(started?.id).toBeTruthy();
    expect(await prisma.run.findUniqueOrThrow({ where })).toMatchObject({
      workPoolDeliveryOutcome: "failed",
      workPoolDeliveryText: null,
    });
  });

  it.each([
    { status: null, retry: false },
    { status: "idle", retry: false },
    { status: "idle", retry: false, omitRunId: true },
    { status: "idle", retry: false, finalText: WORK_POOL_NO_WORK },
    { status: undefined, retry: false },
    { status: null, retry: true },
    { status: "idle", retry: true, finalText: WORK_POOL_NO_WORK },
    { status: "idle", retry: true, deliveryText: WORK_POOL_NO_WORK },
  ])(
    "counts only started Work Pool deliveries (status $status, retry $retry, case %#)",
    async ({ status, retry, omitRunId, finalText, deliveryText }) => {
      const t = await setup(async () => ({ ok: true, data: readResult() }));
      const { spaceId, userId, botId, threadId, serverId } = await state(t.bindingId);
      const current = await dispatch(t.bindingId, 1, "running");
      const prepared = {
        spaceId,
        userId,
        botId,
        threadId,
        serverId,
        workPoolRunId: current.id,
        sourceRunId: current.id,
        toolName: "t3_thread_launch",
        args: { title: "Prepare" },
        result: {
          structuredContent: { threadId: "prepared", ...(!omitRunId && { runId: null }), status },
        },
      };
      expect(await recordT3ThreadBinding(t.deps, prepared)).toBeUndefined();
      expect(
        await prisma.t3ThreadBinding.count({ where: { spaceId, workPoolRunId: current.id } }),
      ).toBe(0);
      expect(t.enqueued).toHaveLength(0);
      // A worker that only understands delivery outcomes must honor failure even for NO_WORK.
      expect(await prisma.run.findUniqueOrThrow({ where: { id: current.id } })).toMatchObject({
        workPoolDeliveryOutcome: "failed",
        workPoolDeliveryText: "Board task failed.",
        workPoolConclusionMessageId: null,
      });
      const retried = retry
        ? await recordT3ThreadBinding(t.deps, {
            ...prepared,
            toolName: "t3_thread_send",
            args: { threadId: "prepared" },
            result: { structuredContent: { threadId: "prepared", runId: "real" } },
          })
        : undefined;
      const retryId = retried?.id;
      if (retryId) {
        // A late empty launch cannot overwrite a real delivery.
        expect(await recordT3ThreadBinding(t.deps, prepared)).toBeUndefined();
        expect(await prisma.run.findUniqueOrThrow({ where: { id: current.id } })).toMatchObject({
          workPoolDeliveryOutcome: null,
          workPoolDeliveryText: null,
          workPoolConclusionMessageId: null,
        });
      }
      const attempt = await prisma.attempt.create({
        data: { runId: current.id, fence: 1, status: "running" },
      });
      await finalizeRun(prisma, {
        spaceId,
        botId,
        threadId,
        runId: current.id,
        taskId: current.taskId,
        attemptId: attempt.id,
        leaseOwner: "worker",
        leaseFence: 1,
        outcome: "completed",
        blocks: [],
        workPoolFinalText: finalText ?? "Finished.",
      });
      if (retry) {
        expect(retryId).toBeTruthy();
        expect(
          (await prisma.run.findUniqueOrThrow({ where: { id: current.id } }))
            .workPoolConclusionMessageId,
        ).toBeNull();
        await applyT3Observation(t.deps, retryId!, terminal("real", "completed"));
        const { wakeRunId } = await state(retryId!);
        await prisma.run.update({
          where: { id: wakeRunId! },
          data: { status: "completed", workPoolFinalText: deliveryText ?? "Delivered." },
        });
        await settleT3WakeDelivery(t.deps, retryId!);
      }
      const root = await prisma.run.findUniqueOrThrow({ where: { id: current.id } });
      if (deliveryText === WORK_POOL_NO_WORK) {
        expect(root.workPoolDeliveryOutcome).toBe("no_work");
        expect(root.workPoolConclusionMessageId).toBeNull();
        return;
      }
      expect(root.workPoolDeliveryOutcome).toBe(retry ? "completed" : "failed");
      const notice = await prisma.message.findUniqueOrThrow({
        where: { id: root.workPoolConclusionMessageId! },
      });
      expect(notice.blocks).toEqual([
        {
          kind: "text",
          text: `${retry ? "Delivered." : "Board task failed."}\n${current.workPoolItemUrl}`,
        },
      ]);
    },
  );

  it("rebinds a reused executor to the new assignment and ignores the old terminal observation", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const binding = await state(t.bindingId);
    const previous = await dispatch(t.bindingId, 1);
    const current = await dispatch(t.bindingId, 2, "running");
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: {
        workPoolRunId: previous.id,
        sourceRunId: previous.id,
        ownerMessageIds: ["old-owner-input"],
      },
    });
    await applyT3Observation(t.deps, binding.id, terminal("run-1", "completed"));
    const { wakeRunId: obsoleteWakeId } = await state(binding.id);
    expect(obsoleteWakeId).toBeTruthy();
    const { spaceId, userId, botId, threadId, serverId } = binding;
    const send = {
      spaceId,
      userId,
      botId,
      threadId,
      serverId,
      workPoolRunId: current.id,
      sourceRunId: current.id,
      ownerMessageIds: ["current-owner-input"],
      toolName: "t3_thread_send",
      args: { threadId: "t3-a" },
      result: { structuredContent: { threadId: "t3-a", runId: "run-2" } },
    };
    expect(await recordT3ThreadBinding(t.deps, send)).toEqual({
      id: binding.id,
      status: "registered",
    });
    expect(
      await recordT3ThreadBinding(t.deps, {
        ...send,
        workPoolRunId: previous.id,
        workPoolWakeBindingId: binding.id,
      }),
    ).toBeUndefined();
    expect(await state(binding.id)).toMatchObject({
      workPoolRunId: current.id,
      sourceRunId: current.id,
      ownerMessageIds: ["current-owner-input"],
      wakeRunId: null,
    });
    const obsoleteWake = await prisma.run.findUniqueOrThrow({ where: { id: obsoleteWakeId! } });
    await expect(loadT3ContinuationContext(prisma, obsoleteWake)).resolves.toBeUndefined();
    await recordT3ThreadBinding(t.deps, { ...send, ownerMessageIds: ["follow-up-input"] });
    expect(await state(binding.id)).toMatchObject({
      ownerMessageIds: ["current-owner-input", "follow-up-input"],
    });
    expect(
      await applyT3Observation(t.deps, binding.id, terminal("run-1", "completed")),
    ).toBeUndefined();

    const attempt = await prisma.attempt.create({
      data: { runId: current.id, fence: 1, status: "running" },
    });
    await finalizeRun(prisma, {
      spaceId,
      botId,
      threadId,
      runId: current.id,
      taskId: current.taskId,
      attemptId: attempt.id,
      leaseOwner: "worker",
      leaseFence: 1,
      outcome: "completed",
      blocks: [],
    });
    await expect(prisma.run.findUnique({ where: { id: current.id } })).resolves.toMatchObject({
      workPoolConclusionMessageId: null,
    });

    await applyT3Observation(t.deps, binding.id, terminal("run-2", "failed"));
    const { wakeRunId } = await state(binding.id);
    await prisma.run.update({ where: { id: wakeRunId! }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, binding.id);
    const settled = await prisma.run.findUniqueOrThrow({ where: { id: current.id } });
    expect(settled.workPoolDeliveryOutcome).toBe("failed");
    const notice = await prisma.message.findUniqueOrThrow({
      where: { id: settled.workPoolConclusionMessageId! },
    });
    expect(notice.blocks).toEqual([
      { kind: "text", text: `Board task failed.\n${settled.workPoolItemUrl}` },
    ]);
  });

  it("blocks an ordinary T3 wake from reading the board assignment that superseded it", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const binding = await state(t.bindingId);
    await applyT3Observation(t.deps, binding.id, terminal("run-1", "completed"));
    const current = await state(binding.id);
    const wake = await prisma.run.findUniqueOrThrow({ where: { id: current.wakeRunId! } });
    expect(wake.workPoolSourceRunId).toBeNull();
    await expect(loadT3ContinuationContext(prisma, wake)).resolves.toMatchObject({
      bindingId: binding.id,
    });

    const next = await dispatch(binding.id, 12, "running");
    const { spaceId, userId, botId, threadId, serverId } = binding;
    expect(
      await recordT3ThreadBinding(t.deps, {
        spaceId,
        userId,
        botId,
        threadId,
        serverId,
        workPoolRunId: next.id,
        ownerMessageIds: ["successor-owner-input"],
        toolName: "t3_thread_send",
        args: { threadId: "t3-a" },
        result: { structuredContent: { threadId: "t3-a", runId: "run-2" } },
      }),
    ).toEqual({ id: binding.id, status: "registered" });
    await expect(loadT3ContinuationContext(prisma, wake)).resolves.toBeUndefined();
  });

  it("waits for a second T3 thread delegated by the first terminal wake", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const binding = await state(t.bindingId);
    const root = await dispatch(binding.id, 11);
    await prisma.t3ThreadBinding.update({
      where: { id: binding.id },
      data: { workPoolRunId: root.id },
    });
    await applyT3Observation(t.deps, binding.id, terminal("run-1", "completed"));
    const { wakeRunId } = await state(binding.id);
    const { spaceId, userId, botId, threadId, serverId } = binding;
    const second = {
      spaceId,
      userId,
      botId,
      threadId,
      serverId,
      workPoolRunId: root.id,
      workPoolWakeBindingId: binding.id,
      toolName: "t3_thread_launch",
      args: {},
      result: { structuredContent: { threadId: "t3-second", runId: "second-run" } },
    };
    const secondId = (await recordT3ThreadBinding(t.deps, second))?.id;
    expect(secondId).toBeTruthy();
    await expect(state(secondId!)).resolves.toMatchObject({
      workPoolRunId: root.id,
      runId: "second-run",
      watching: true,
    });
    await prisma.run.update({ where: { id: wakeRunId! }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, binding.id);
    await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
      workPoolConclusionMessageId: null,
    });

    await applyT3Observation(t.deps, secondId!, terminal("second-run", "failed"));
    const { wakeRunId: secondWakeId } = await state(secondId!);
    await prisma.run.update({ where: { id: secondWakeId! }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, secondId!);
    await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
      workPoolDeliveryOutcome: "failed",
      workPoolConclusionMessageId: expect.any(String),
    });
    expect(await prisma.message.count({ where: { threadId } })).toBe(1);
  });

  it.each([false, true])(
    "rejects the oldest terminal after three assignments (previous failure observed: %s)",
    async (observedFailure) => {
      const t = await setup(async () => ({ ok: true, data: readResult() }));
      const { spaceId, userId, botId, threadId, serverId } = await state(t.bindingId);
      const first = await dispatch(t.bindingId, 21);
      const second = await dispatch(t.bindingId, 22);
      const third = await dispatch(t.bindingId, 23);
      const send = (workPoolRunId: string, runId: string) =>
        recordT3ThreadBinding(t.deps, {
          spaceId,
          userId,
          botId,
          threadId,
          serverId,
          workPoolRunId,
          toolName: "t3_thread_send",
          args: { threadId: "t3-a" },
          result: { structuredContent: { threadId: "t3-a", runId } },
        });
      await send(first.id, "run-1");
      if (observedFailure) {
        await applyT3Observation(t.deps, t.bindingId, terminal("run-1", "failed"));
      }
      await send(second.id, "run-2");
      const old = await prisma.run.findUniqueOrThrow({ where: { id: first.id } });
      expect(old.workPoolDeliveryOutcome).toBe(observedFailure ? "failed" : "cancelled");
      expect(old.workPoolConclusionMessageId).toEqual(expect.any(String));
      await send(third.id, "run-3");
      for (const runId of ["run-1", "run-2"]) {
        expect(
          await applyT3Observation(t.deps, t.bindingId, {
            ...terminal(runId, "failed"),
            source: "push",
          }),
        ).toBeUndefined();
      }
      await expect(state(t.bindingId)).resolves.toMatchObject({
        workPoolRunId: third.id,
        runId: "run-3",
        wakeRunId: null,
      });
      expect(await prisma.run.count({ where: { workPoolSourceRunId: third.id } })).toBe(0);
    },
  );

  it("keeps the read failure when the same T3 run subsequently goes idle", async () => {
    const t = await setup(async () => ({ ok: true, data: readResult() }));
    const root = await dispatch(t.bindingId, 31);
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { workPoolRunId: root.id },
    });
    await applyT3Observation(t.deps, t.bindingId, terminal("run-1", "failed"));
    await applyT3Observation(t.deps, t.bindingId, { ...terminal("run-1", "idle"), source: "push" });
    const { wakeRunId } = await state(t.bindingId);
    await prisma.run.update({ where: { id: wakeRunId! }, data: { status: "completed" } });
    await settleT3WakeDelivery(t.deps, t.bindingId);
    await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
      workPoolDeliveryOutcome: "failed",
      workPoolConclusionMessageId: expect.any(String),
    });
  });

  it("recovers an outstanding terminal wake after the last failed read commits", async () => {
    const readThread = vi.fn<T3ThreadReader>(async () => ({
      ok: false,
      reason: "Fixture read failed",
    }));
    const t = await setup(readThread);
    const root = await dispatch(t.bindingId, 41);
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { workPoolRunId: root.id },
    });
    await applyT3Observation(t.deps, t.bindingId, terminal("run-1", "failed"));
    const { wakeRunId } = await state(t.bindingId);
    await prisma.run.update({ where: { id: wakeRunId! }, data: { status: "completed" } });
    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { errorCount: 199, nextCheckAt: new Date(Date.now() - 1000) },
    });
    const transaction = prisma.$transaction.bind(prisma);
    const crash = vi
      .spyOn(prisma, "$transaction")
      .mockImplementationOnce(transaction)
      .mockRejectedValueOnce(new Error("Fixture worker exited before settlement"));
    try {
      await pollT3Thread(t.deps, t.bindingId);
    } finally {
      crash.mockRestore();
    }
    await expect(state(t.bindingId)).resolves.toMatchObject({
      errorCount: 200,
      watching: true,
      nextCheckAt: expect.any(Date),
      wakeRunId,
    });
    await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
      workPoolConclusionMessageId: null,
    });

    await prisma.t3ThreadBinding.update({
      where: { id: t.bindingId },
      data: { nextCheckAt: new Date(Date.now() - 120_000) },
    });
    t.enqueued.length = 0;
    await reconcileT3ThreadWatches(t.deps);
    expect(t.enqueued).toContainEqual(
      expect.objectContaining({ name: "t3.thread.watch", payload: { bindingId: t.bindingId } }),
    );
    await pollT3Thread(t.deps, t.bindingId);
    await settleT3WakeDelivery(t.deps, t.bindingId);
    await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
      workPoolDeliveryOutcome: "failed",
      workPoolConclusionMessageId: expect.any(String),
    });
    expect(await prisma.message.count({ where: { threadId: root.threadId } })).toBe(1);
    expect(readThread).toHaveBeenCalledOnce();
    await expect(state(t.bindingId)).resolves.toMatchObject({
      watching: false,
      nextCheckAt: null,
      wakeKey: null,
    });
  });

  it.each(["interrupted", "unverified"])(
    "closes one pool dispatch when its final watch is %s",
    async (reason) => {
      const t = await setup(async () => ({ ok: false, reason: "Fixture read failed" }));
      const run = await dispatch(t.bindingId, 3);
      const binding = await prisma.t3ThreadBinding.update({
        where: { id: t.bindingId },
        data: { workPoolRunId: run.id, errorCount: 199 },
      });
      const stop =
        reason === "interrupted"
          ? () =>
              recordT3ThreadStop(t.deps, {
                spaceId: binding.spaceId,
                botId: binding.botId,
                serverId: binding.serverId,
                toolName: "t3_thread_interrupt",
                args: { threadId: "t3-a" },
                result: { structuredContent: { threadId: "t3-a" } },
              })
          : () => pollT3Thread(t.deps, binding.id);
      await Promise.all([stop(), stop()]);
      if (reason === "unverified") {
        const unverified = await state(binding.id);
        await prisma.run.update({
          where: { id: unverified.wakeRunId! },
          data: { status: "completed" },
        });
        await settleT3WakeDelivery(t.deps, binding.id);
      }
      expect(await prisma.run.findUnique({ where: { id: run.id } })).toMatchObject({
        workPoolDeliveryOutcome: reason === "unverified" ? "unverified" : "cancelled",
      });
      const messages = await prisma.message.findMany({
        where: { threadId: run.threadId },
        select: { blocks: true },
      });
      expect(messages).toEqual(
        reason === "unverified"
          ? []
          : [
              {
                blocks: [
                  { kind: "text", text: `Board task was cancelled.\n${run.workPoolItemUrl}` },
                ],
              },
            ],
      );
      expect((await state(binding.id)).watching).toBe(false);
    },
  );

  it.each(["cancelled", "failed"])(
    "settles an unreadable board wake when the last attempt is %s",
    async (status) => {
      const t = await setup(async () => ({ ok: false, reason: "Fixture read failed" }));
      const root = await dispatch(t.bindingId, 19);
      await prisma.t3ThreadBinding.update({
        where: { id: t.bindingId },
        data: { workPoolRunId: root.id, errorCount: 199 },
      });
      await pollT3Thread(t.deps, t.bindingId);
      const { wakeRunId } = await state(t.bindingId);
      await prisma.run.update({
        where: { id: wakeRunId! },
        data: { status, error: status === "cancelled" ? "cancelled_by_owner" : "fixture failure" },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: t.bindingId },
        data: { wakeAttempts: T3_WAKE_MAX_ATTEMPTS },
      });
      await settleT3WakeDelivery(t.deps, t.bindingId);
      await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
        workPoolDeliveryOutcome: status === "cancelled" ? "cancelled" : "unverified",
      });
      await expect(state(t.bindingId)).resolves.toMatchObject({ watching: false, wakeKey: null });
      const messages = await prisma.message.findMany({
        where: { threadId: root.threadId },
        select: { blocks: true },
      });
      expect(messages).toEqual(
        status === "cancelled"
          ? [
              {
                blocks: [
                  { kind: "text", text: `Board task was cancelled.\n${root.workPoolItemUrl}` },
                ],
              },
            ]
          : [],
      );
    },
  );

  it.each(["The checks could not be verified.", "NO_RESPONSE"])(
    "retains an unreadable sibling's authored report until the last binding settles (%s)",
    async (report) => {
      const t = await setup(async () => ({ ok: false, reason: "Fixture read failed" }));
      const root = await dispatch(t.bindingId, 17);
      const binding = await prisma.t3ThreadBinding.update({
        where: { id: t.bindingId },
        data: { workPoolRunId: root.id, errorCount: 199 },
      });
      const { spaceId, userId, botId, threadId, serverId } = binding;
      const sibling = (await recordT3ThreadBinding(t.deps, {
        spaceId,
        userId,
        botId,
        threadId,
        serverId,
        workPoolRunId: root.id,
        toolName: "t3_thread_launch",
        args: {},
        result: { structuredContent: { threadId: "t3-sibling", runId: "sibling-run" } },
      }))!.id;
      await pollT3Thread(t.deps, binding.id);
      const { wakeRunId } = await state(binding.id);
      await prisma.run.update({
        where: { id: wakeRunId! },
        data: { status: "completed", workPoolFinalText: report },
      });
      await settleT3WakeDelivery(t.deps, binding.id);
      expect(await prisma.message.count({ where: { threadId } })).toBe(0);

      await applyT3Observation(t.deps, sibling, terminal("sibling-run", "completed"));
      const { wakeRunId: siblingWake } = await state(sibling);
      await prisma.run.update({
        where: { id: siblingWake! },
        data: { status: "completed", workPoolFinalText: "NO_RESPONSE" },
      });
      await settleT3WakeDelivery(t.deps, sibling);
      await settleT3WakeDelivery(t.deps, sibling);
      await expect(prisma.run.findUnique({ where: { id: root.id } })).resolves.toMatchObject({
        workPoolDeliveryOutcome: "unverified",
      });
      expect(
        await prisma.message.findMany({ where: { threadId }, select: { blocks: true } }),
      ).toEqual(
        report === "NO_RESPONSE"
          ? []
          : [
              {
                blocks: [
                  {
                    kind: "text",
                    text: `${report}\n${root.workPoolItemUrl}`,
                  },
                ],
              },
            ],
      );
    },
  );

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
    expect(await state(t.bindingId)).toMatchObject({ watching: true, status: "unverified" });
    expect(await wakes(t.id)).toHaveLength(1);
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
      expect(result).toEqual({ ok: true, data: readResult(), serverRevision: server.revision });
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
      expect(calls[0]?.args).toEqual({ threadId: "t3-a", environmentId: "mac" });

      await read(binding, { afterPosition: -1 });
      expect(calls[1]?.args).toMatchObject({
        threadId: "t3-a",
        view: "activity",
        afterPosition: -1,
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
