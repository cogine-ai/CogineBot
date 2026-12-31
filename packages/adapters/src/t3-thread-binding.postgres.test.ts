import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { createDb, requiresT3ControlRecovery } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { peerRequestWorkInFlight } from "./bot-messages.js";
import { createScheduleFromTool } from "./schedule-tools.js";
import {
  applyT3Observation,
  applyT3PushObservation,
  beginT3Control,
  finishT3Control,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
  recordT3ThreadStop,
  runIsT3Check,
} from "./t3-thread-binding.js";
import { pollT3Thread } from "./t3-thread-poll.js";
import {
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
      }).then((binding) => binding?.id);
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

    it("watches a thread-only receipt unless the provider explicitly reports idle", async () => {
      const t = await setup();
      const legacyId = await t.bind("legacy", { structuredContent: { threadId: "legacy" } });
      expect(await t.state(legacyId!)).toMatchObject({
        watching: true,
        nextCheckAt: expect.any(Date),
      });
      const idleId = await t.bind("empty", {
        structuredContent: { threadId: "empty", status: "idle" },
      });
      expect(await t.state(idleId!)).toMatchObject({
        status: "idle",
        watching: false,
        nextCheckAt: null,
      });
      const activeId = await t.bind("active", {
        structuredContent: { threadId: "active", status: "idle", runId: "first" },
      });
      expect(await t.state(activeId!)).toMatchObject({ watching: true, runId: "first" });
      expect(
        await recordT3ThreadBinding(t.deps, {
          spaceId: t.id,
          userId: t.id,
          botId: t.bot.id,
          threadId: t.thread.id,
          serverId: t.serverId,
          requestRunId: "delegated",
          toolName: "t3_thread_launch",
          args: {},
          result: { structuredContent: { threadId: "peer", status: "idle" } },
        }),
      ).toBeUndefined();
      expect(t.enqueued).toHaveLength(2);
      expect(await prisma.t3ThreadBinding.count({ where: { spaceId: t.id } })).toBe(3);
    });

    it("requires compatible rollback writers until T3 recovery and empty dispatches settle", async () => {
      const t = await setup();
      // Other tests may have their own prepared sessions on the same database.
      const scoped = prisma.$extends({
        query: {
          t3ThreadBinding: {
            findFirst({ args, query }) {
              return query({ ...args, where: { ...args.where, spaceId: t.id } });
            },
          },
          run: {
            findFirst({ args, query }) {
              return query({ ...args, where: { ...args.where, spaceId: t.id } });
            },
          },
        },
      });
      const needsRecovery = () => requiresT3ControlRecovery(scoped as unknown as PrismaClient);
      expect(await needsRecovery()).toBe(false);
      const id = await t.bind("prepared", { threadId: "prepared", status: "idle" });
      const change = (data: Prisma.T3ThreadBindingUpdateInput) =>
        prisma.t3ThreadBinding.update({ where: { id: id! }, data });
      expect(await needsRecovery()).toBe(true);
      await change({ status: "unverified" });
      expect(await needsRecovery()).toBe(true);
      await change({ status: "interrupted", stoppedAt: new Date() });
      expect(await needsRecovery()).toBe(false);
      await change({
        status: "running",
        runId: "started",
        stoppedAt: null,
        controlLeaseUntil: new Date(Date.now() + 120_000),
      });
      expect(await needsRecovery()).toBe(true);
      await change({ controlLeaseUntil: new Date(0) });
      expect(await needsRecovery()).toBe(false);

      const scope = { spaceId: t.id, userId: t.id, botId: t.bot.id, threadId: t.thread.id };
      const task = await prisma.task.create({
        data: { ...scope, prompt: "Dispatch", status: "running" },
      });
      const request = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          trigger: "bot_message",
          origin: "bot_peer",
          status: "completed",
          collaborationStatus: "waiting_peer",
          botOutcomeReturnedAt: new Date(),
        },
      });
      expect(await needsRecovery()).toBe(false);
      const updateRequest = (data: Prisma.RunUpdateInput) =>
        prisma.run.update({ where: { id: request.id }, data });
      await updateRequest({ peerOutcomeText: "" });
      expect(await needsRecovery()).toBe(true);
      await updateRequest({ botOutcomeReturnedAt: null });
      expect(await needsRecovery()).toBe(true);
      await updateRequest({ collaborationStatus: "completed" });
      expect(await needsRecovery()).toBe(false);
      const run = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
          status: "running",
          workPoolItemUrl: "https://github.com/example-org/example-repo/issues/1",
        },
      });
      expect(await needsRecovery()).toBe(false);
      await recordT3ThreadBinding(t.deps, {
        ...scope,
        serverId: t.serverId,
        workPoolRunId: run.id,
        toolName: "t3_thread_launch",
        args: {},
        result: { threadId: "empty-pool", status: "idle" },
      });
      expect(await needsRecovery()).toBe(true);
      await prisma.run.update({
        where: { id: run.id },
        data: { status: "completed", workPoolDeliveryOutcome: "failed" },
      });
      expect(await needsRecovery()).toBe(false);
    });

    it("keeps a launch receipt before the first message starts a run", async () => {
      const t = await setup();
      const bindingId = await t.bind("idle-thread", {
        structuredContent: { threadId: "idle-thread", runId: null, status: null },
      });
      expect(bindingId).toBeDefined();
      expect(await t.state(bindingId!)).toMatchObject({
        t3ThreadId: "idle-thread",
        runId: null,
        status: "idle",
        watching: false,
        nextCheckAt: null,
      });
      expect(t.enqueued).toHaveLength(0);
      const started = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "idle-thread" },
        result: { runId: "first", status: "running" },
      });
      expect(started).toEqual({ id: bindingId, status: "registered" });
      expect(await t.state(bindingId!)).toMatchObject({ watching: true, runId: "first" });
      expect(t.enqueued).toHaveLength(1);
    });

    it.each(["t3_thread_send", "t3_thread_interrupt"] as const)(
      "rejects %s from a different chat before sending a control",
      async (tool) => {
        const t = await setup();
        const id = (await t.bind())!;
        const binding = await t.state(id);
        await expect(
          beginT3Control(prisma, { ...binding, threadId: "different-chat" }, tool),
        ).rejects.toThrow("original chat");
        expect(await t.state(id)).toEqual(binding);
      },
    );

    it("serializes requests through the connector and releases a refused first send", async () => {
      const t = await setup();
      const id = (await t.bind("prepared", {
        structuredContent: { threadId: "prepared", runId: null, status: null },
      }))!;
      const binding = await t.state(id);
      const attempts = await Promise.allSettled([
        beginT3Control(prisma, binding, "t3_thread_send"),
        beginT3Control(prisma, binding, "t3_thread_send"),
      ]);
      const accepted = attempts.filter((a) => a.status === "fulfilled");
      expect(accepted).toHaveLength(1);
      await expect(beginT3Control(prisma, binding, "t3_thread_interrupt")).rejects.toThrow(
        "in progress",
      );
      await finishT3Control(prisma, accepted[0]!.value!, true);
      const retry = await beginT3Control(prisma, binding, "t3_thread_send");
      await finishT3Control(prisma, retry!, true);
      expect(await t.state(id)).toMatchObject({
        watching: false,
        nextCheckAt: null,
        controlSequence: 2,
      });
    });

    it("does not skip recovery if the first send is refused between reservation attempts", async () => {
      const t = await setup();
      const id = (await t.bind("prepared", {
        structuredContent: { threadId: "prepared", runId: null, status: null },
      }))!;
      const binding = await t.state(id);
      const first = await beginT3Control(prisma, binding, "t3_thread_send");
      let released = false;
      const competing = prisma.$extends({
        query: {
          t3ThreadBinding: {
            async updateManyAndReturn({ args, query }) {
              const result = await query(args);
              if (!released) {
                expect(result).toHaveLength(0);
                await finishT3Control(prisma, first!, true);
                released = true;
              }
              return result;
            },
          },
        },
      });
      await expect(
        beginT3Control(competing as unknown as PrismaClient, binding, "t3_thread_send"),
      ).rejects.toThrow("in progress");
      expect(released).toBe(true);
      expect(await t.state(id)).toMatchObject({
        watching: false,
        controlLeaseUntil: null,
        controlSequence: 1,
      });
      const retry = await beginT3Control(prisma, binding, "t3_thread_send");
      expect(retry).toMatchObject({ armed: true, controlSequence: 2 });
      expect(await t.state(id)).toMatchObject({ watching: true, nextCheckAt: expect.any(Date) });
    });

    it("retires a rejected first send without disarming a later attempt", async () => {
      const t = await setup();
      const id = (await t.bind("prepared", {
        structuredContent: { threadId: "prepared", runId: null, status: null },
      }))!;
      const binding = await t.state(id);
      const start = () => beginT3Control(prisma, binding, "t3_thread_send");
      await finishT3Control(prisma, (await start())!, true);
      expect(await t.state(id)).toMatchObject({ watching: false, nextCheckAt: null });
      const refused = (await start())!;
      await prisma.t3ThreadBinding.update({
        where: { id },
        data: { controlLeaseUntil: new Date(0) },
      });
      const retry = (await start())!;
      await finishT3Control(prisma, refused, true);
      await expect(start()).rejects.toThrow("in progress");
      await finishT3Control(prisma, retry, false);
      expect(await t.state(id)).toMatchObject({ watching: true, nextCheckAt: expect.any(Date) });
    });

    it("keeps recovery through an early empty read and recovers a lost receipt", async () => {
      const t = await setup();
      const id = await t.bind("prepared", {
        structuredContent: { threadId: "prepared", runId: null, status: null },
      });
      const binding = await t.state(id!);
      expect((await t.state(id!)).watching).toBe(false);
      await beginT3Control(prisma, binding, "t3_thread_send");
      const armed = await t.state(id!);
      expect(armed).toMatchObject({ watching: true, nextCheckAt: expect.any(Date) });
      const idle = observation({ status: "idle", latestRunId: null, activeRunId: null });
      await applyT3Observation(t.deps, id!, idle);
      expect(await t.state(id!)).toMatchObject({ watching: true, nextCheckAt: armed.nextCheckAt });
      await applyT3Observation(t.deps, id!, { ...idle, source: "read" });
      expect(await t.state(id!)).toMatchObject({
        watching: true,
        stoppedAt: null,
        nextCheckAt: expect.any(Date),
      });
      const completion = observation({ status: "completed", activeRunId: null });
      expect(await applyT3PushObservation(t.deps, [t.serverId], "prepared", completion)).toBe(1);
      expect(await applyT3PushObservation(t.deps, [t.serverId], "prepared", completion)).toBe(0);
      expect(await t.wakes()).toHaveLength(1);
    });

    it.each(["completed", "waiting"])(
      "preserves a %s wake observed before the first send receipt",
      async (status) => {
        const t = await setup();
        const id = (await t.bind("prepared", {
          structuredContent: { threadId: "prepared", runId: null, status: null },
        }))!;
        const binding = await t.state(id);
        await beginT3Control(prisma, binding, "t3_thread_send");
        const event = observation(
          status === "completed"
            ? { status, activeRunId: null }
            : {
                status,
                pending: { id: "first", kind: "command_approval", blocking: true, userOnly: false },
              },
        );
        await applyT3Observation(t.deps, id, event);
        const before = await t.state(id);
        const [first] = await t.wakes();
        expect(first?.id).toBe(before.wakeRunId);
        const receipt = (runId: string) =>
          recordT3ThreadBinding(t.deps, {
            spaceId: t.id,
            userId: t.id,
            botId: t.bot.id,
            threadId: t.thread.id,
            serverId: t.serverId,
            toolName: "t3_thread_send",
            args: { threadId: "prepared" },
            result: { structuredContent: { runId, status: "queued", messageId: "sent" } },
            ownerMessageIds: ["answer"],
          });
        expect(await receipt("run-1")).toEqual({ id, status: "registered" });
        expect(await t.state(id)).toMatchObject({
          status,
          wakeKey: before.wakeKey,
          wakeRunId: first!.id,
          wakeAttempts: 1,
          pendingKey: before.pendingKey,
          terminalRunId: before.terminalRunId,
          nextCheckAt: before.nextCheckAt,
          ownerMessageIds: ["answer"],
        });
        expect(await loadT3ContinuationContext(prisma, first!)).toMatchObject({ bindingId: id });
        await applyT3Observation(t.deps, id, event);
        expect(await t.wakes()).toHaveLength(1);
        await prisma.run.update({
          where: { id: first!.id },
          data: { status: "failed", completedAt: new Date() },
        });
        await settleT3WakeDelivery(t.deps, id, new Date(Date.now() + 60 * 60_000));
        expect(await t.state(id)).toMatchObject({ wakeAttempts: 2, wakeKey: before.wakeKey });
        expect(await receipt("run-2")).toEqual({ id, status: "registered" });
        expect(await t.state(id)).toMatchObject({
          status: "queued",
          runId: "run-2",
          wakeRunId: null,
          wakeKey: null,
          pendingKey: null,
          terminalRunId: null,
        });
      },
    );

    describe("control ordering", () => {
      async function prepare() {
        const t = await setup();
        const id = (await t.bind("prepared", {
          structuredContent: { threadId: "prepared", runId: null, status: null },
        }))!;
        const binding = await t.state(id);
        const send = async (
          confirmActiveRun?: (runId: string) => Promise<boolean | undefined>,
          sourceRunId?: string,
          persistReceipt?: (tx: Prisma.TransactionClient) => Promise<void>,
        ) => {
          const dispatch = await beginT3Control(prisma, binding, "t3_thread_send");
          expect(dispatch).toBeDefined();
          // T3 has replied. Delay the local receipt registration to exercise ordering.
          await finishT3Control(prisma, dispatch!, false);
          return (runId: string, messageId = `sent-${runId}`, requestRunId?: string) =>
            recordT3ThreadBinding(
              {
                ...t.deps,
                verifySend: confirmActiveRun ? (_, runId) => confirmActiveRun(runId) : undefined,
                persistReceipt,
                serverRevision: 7,
              },
              {
                spaceId: t.id,
                userId: t.id,
                botId: t.bot.id,
                threadId: t.thread.id,
                serverId: t.serverId,
                toolName: "t3_thread_send",
                args: { threadId: "prepared" },
                result: { runId, status: "running", messageId },
                sourceRunId,
                requestRunId,
                dispatch,
              },
            );
        };
        const stop = async () => {
          const dispatch = await beginT3Control(prisma, binding, "t3_thread_interrupt");
          expect(dispatch).toBeDefined();
          // T3 has replied. Delay the local receipt registration to exercise ordering.
          await finishT3Control(prisma, dispatch!, false);
          return (runId?: string) =>
            recordT3ThreadStop(t.deps, {
              spaceId: t.id,
              botId: t.bot.id,
              serverId: t.serverId,
              toolName: "t3_thread_interrupt",
              args: { threadId: "prepared" },
              result: { threadId: "prepared", status: "interrupted", runId },
              dispatch,
            });
        };
        const finish = async () => {
          await applyT3Observation(
            t.deps,
            id,
            observation({
              status: "completed",
              latestRunId: "second",
              activeRunId: null,
            }),
          );
          const current = await t.state(id);
          expect(current.wakeRunId).toBeTruthy();
          return current;
        };
        return { ...t, id, send, stop, finish };
      }

      it.each([true, false])(
        "protects a successor wake when the newer receipt arrived first: %s",
        async (registered) => {
          const t = await prepare();
          const first = await t.send();
          const second = await t.send();
          if (registered) await second("second");
          const carrier = await t.finish();
          const enqueued = t.enqueued.length;
          await first("first");
          expect(await t.state(t.id)).toEqual(carrier);
          expect(t.enqueued).toHaveLength(enqueued);
          if (!registered) await second("second");
          expect(await t.state(t.id)).toMatchObject({
            runId: "second",
            wakeRunId: carrier.wakeRunId,
            messageId: "sent-second",
          });
        },
      );

      it.each(["active", "gone", "changed"] as const)(
        "acknowledges a send overtaken by a stop only for the confirmed successor (%s)",
        async (outcome) => {
          const t = await prepare();
          await (await t.send())("previous");
          const late = await t.send(async (runId) => {
            expect(runId).toBe("successor");
            if (outcome === "changed") expect(await (await t.stop())("successor")).toBe(true);
            return outcome !== "gone";
          });
          expect(await (await t.stop())("previous")).toBe(true);
          const stopped = await t.state(t.id);
          const registered = await late("successor");
          expect(registered).toEqual(
            outcome === "active" ? { id: t.id, status: "registered" } : undefined,
          );
          const current = await t.state(t.id);
          if (outcome === "gone")
            expect(current).toEqual({ ...stopped, updatedAt: current.updatedAt });
          else if (outcome === "changed")
            expect(current).toMatchObject({
              watching: false,
              stoppedAt: expect.any(Date),
              runId: "successor",
              nextCheckAt: null,
              pendingSend: null,
              appliedControlSequence: 4,
            });
          else
            expect(current).toMatchObject({
              watching: true,
              stoppedAt: null,
              runId: "successor",
              nextCheckAt: expect.any(Date),
              appliedControlSequence: 3,
            });
        },
      );

      it.each([true, false])(
        "protects a delayed owner receipt until verification finishes (confirmed: %s)",
        async (confirmed) => {
          const t = await prepare();
          await (await t.send())("prior");
          const late = await t.send(async () => undefined);
          await (await t.stop())("prior");
          expect(await late("accepted")).toEqual({ id: t.id, status: "pending" });
          const pending = await t.state(t.id);
          expect(pending).toMatchObject({
            watching: false,
            stoppedAt: expect.any(Date),
            runId: "prior",
            nextCheckAt: expect.any(Date),
            pendingSend: { runId: "accepted", serverRevision: 7, messageId: "sent-accepted" },
          });
          expect(await requiresT3ControlRecovery(prisma)).toBe(true);
          await expect(t.send()).rejects.toThrow("A T3 request is in progress");
          expect(await t.state(t.id)).toEqual(pending);
          const readThread = vi.fn();
          const verifySend = vi
            .fn()
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(confirmed);
          for (let i = 0; i < 2; i++) {
            await prisma.t3ThreadBinding.update({
              where: { id: t.id },
              data: { nextCheckAt: new Date(0) },
            });
            await pollT3Thread({ ...t.deps, readThread, verifySend }, t.id);
            if (i === 0) {
              await expect(t.send()).rejects.toThrow("A T3 request is in progress");
              expect(await t.state(t.id)).toMatchObject({
                watching: false,
                pendingSend: pending.pendingSend,
                nextCheckAt: expect.any(Date),
              });
            }
          }
          expect(readThread).not.toHaveBeenCalled();
          expect(verifySend).toHaveBeenCalledTimes(2);
          expect(await t.state(t.id)).toMatchObject({
            pendingSend: null,
            watching: confirmed,
            stoppedAt: confirmed ? null : expect.any(Date),
            runId: confirmed ? "accepted" : "prior",
            messageId: confirmed ? "sent-accepted" : "sent-prior",
          });
          await (await t.send())("replacement");
          expect(await t.state(t.id)).toMatchObject({ runId: "replacement", watching: true });
          expect(await t.wakes()).toHaveLength(0);
        },
      );

      it.each(["interrupted", "newer"] as const)(
        "only suppresses the named interrupt when the local run is behind (%s)",
        async (outcome) => {
          const t = await prepare();
          await (await t.send())("prior");
          const delayed = await t.send();
          expect(await (await t.stop())("actual")).toBe(false);
          expect(await t.state(t.id)).toMatchObject({
            watching: true,
            runId: "prior",
            interruptedRunId: "actual",
          });
          expect(await requiresT3ControlRecovery(prisma)).toBe(true);
          expect(await delayed("actual")).toBeUndefined();
          if (outcome === "newer") await (await t.send())("newer");
          await applyT3Observation(
            t.deps,
            t.id,
            observation({
              source: "read",
              status: outcome === "newer" ? "completed" : "interrupted",
              latestRunId: outcome === "newer" ? "newer" : "actual",
              activeRunId: null,
            }),
          );
          expect(await t.state(t.id)).toMatchObject(
            outcome === "newer"
              ? { runId: "newer", terminalRunId: "newer", interruptedRunId: null }
              : {
                  runId: "actual",
                  watching: false,
                  nextCheckAt: null,
                  stoppedAt: expect.any(Date),
                  interruptedRunId: null,
                },
          );
          expect(await t.wakes()).toHaveLength(outcome === "newer" ? 1 : 0);
        },
      );

      it.each(["late", "pending"] as const)(
        "stops the named successor after a prior stop with a %s receipt",
        async (receipt) => {
          const t = await prepare();
          await (await t.send())("prior");
          if (receipt === "late") await (await t.stop())("prior");
          const delayed = await t.send(async () => undefined);
          if (receipt === "pending") {
            await (await t.stop())("prior");
            await delayed("actual");
            expect((await t.state(t.id)).pendingSend).toMatchObject({ runId: "actual" });
          }
          const stopped = await (await t.stop())("actual");
          if (receipt === "late") await delayed("actual");
          const current = await t.state(t.id);
          expect(current).toMatchObject({
            runId: "actual",
            watching: false,
            stoppedAt: expect.any(Date),
            pendingSend: null,
            nextCheckAt: null,
            interruptedRunId: null,
            appliedControlSequence: current.controlSequence,
          });
          expect(stopped).toBe(true);
          expect(await t.wakes()).toHaveLength(0);
          await (await t.send())("newer");
          expect(await t.state(t.id)).toMatchObject({ runId: "newer", watching: true });
        },
      );

      it.each(["prior", undefined])(
        "keeps an accepted successor pending after a stop for %s",
        async (stoppedRunId) => {
          const t = await prepare();
          await (await t.send())("prior");
          const delayed = await t.send(async () => undefined);
          await (await t.stop())("prior");
          await delayed("actual");
          const before = await t.state(t.id);
          expect(await (await t.stop())(stoppedRunId)).toBe(false);
          expect(await t.state(t.id)).toMatchObject({
            watching: false,
            pendingSend: before.pendingSend,
            nextCheckAt: before.nextCheckAt,
          });
        },
      );

      it("retains an overtaking interrupt even when a later control was refused", async () => {
        const t = await prepare();
        await (await t.send())("prior");
        const stop = await t.stop();
        const declined = await beginT3Control(prisma, await t.state(t.id), "t3_thread_send");
        await finishT3Control(prisma, declined!, true);
        await stop("interrupted");
        expect(await t.state(t.id)).toMatchObject({
          watching: true,
          interruptedRunId: "interrupted",
        });
        await applyT3Observation(
          t.deps,
          t.id,
          observation({
            source: "read",
            latestRunId: "interrupted",
            activeRunId: null,
            status: "interrupted",
          }),
        );
        expect((await t.state(t.id)).watching).toBe(false);
        expect(await t.wakes()).toHaveLength(0);
      });

      it("retains a delayed peer return address until its accepted run is verified", async () => {
        const t = await prepare();
        const { spaceId, userId, botId, threadId } = await t.state(t.id);
        const scope = { spaceId, userId, botId, threadId };
        const task = await prisma.task.create({
          data: { ...scope, prompt: "Peer", status: "running" },
        });
        const peer = await prisma.run.create({
          data: {
            ...scope,
            taskId: task.id,
            trigger: "bot_message",
            origin: "bot_peer",
            collaborationStatus: "waiting_peer",
            status: "running",
          },
        });
        await (await t.send())("prior");
        const delayed = await t.send(undefined, peer.id);
        await (await t.stop())("prior");
        await delayed("actual", "sent", peer.id);
        expect(await t.state(t.id)).toMatchObject({
          watching: false,
          requestRunId: null,
          pendingSend: { requestRunId: peer.id },
        });
        expect(await peerRequestWorkInFlight(prisma, peer.id)).toBe(true);
        await prisma.t3ThreadBinding.update({
          where: { id: t.id },
          data: { nextCheckAt: new Date(0) },
        });
        await pollT3Thread(
          { ...t.deps, readThread: vi.fn(), verifySend: vi.fn().mockResolvedValue(true) },
          t.id,
        );
        await applyT3Observation(
          t.deps,
          t.id,
          observation({
            source: "read",
            latestRunId: "actual",
            activeRunId: null,
            status: "completed",
          }),
        );
        expect((await t.wakes())[0]?.peerRequestRunId).toBe(peer.id);
      });

      it("does not report an interrupted send as displaced by a pending successor", async () => {
        const t = await prepare();
        const late = await t.send(async () => undefined);
        const successor = await t.send(async () => undefined);
        expect(await (await t.stop())("prior")).toBe(true);
        expect(await successor("next")).toMatchObject({ status: "pending" });
        const pending = await t.state(t.id);
        expect(await late("prior")).toBeUndefined();
        expect(await t.state(t.id)).toEqual(pending);
        expect(
          await prisma.message.count({ where: { threadId: pending.threadId, role: "bot" } }),
        ).toBe(0);
      });

      it.each(["registered", "pending"])(
        "reports displacement by a %s send once",
        async (status) => {
          const t = await prepare();
          const scope = await t.state(t.id);
          const dispatch = await beginT3Control(prisma, scope, "t3_thread_send");
          expect(dispatch).toBeDefined();
          await prisma.t3ThreadBinding.update({
            where: { id: t.id },
            data: { controlLeaseUntil: new Date(0) },
          });
          const successor = await t.send(async () => undefined);
          if (status === "pending") await (await t.stop())("prior");
          expect(await successor("newer")).toMatchObject({ status });
          const newer = await t.state(t.id);
          const record = () =>
            recordT3ThreadBinding(t.deps, {
              spaceId: scope.spaceId,
              botId: scope.botId,
              userId: scope.userId,
              threadId: scope.threadId,
              serverId: scope.serverId,
              dispatch,
              toolName: "t3_thread_send",
              args: { threadId: scope.t3ThreadId },
              result: { runId: "older", messageId: "old-message" },
            });
          await Promise.all([record(), record()]);
          expect(await t.state(t.id)).toEqual(newer);
          expect(await t.wakes()).toEqual([]);
          const messages = await prisma.message.findMany({
            where: { threadId: scope.threadId, role: "bot" },
            select: { blocks: true },
          });
          expect(messages).toHaveLength(1);
          expect(JSON.stringify(messages)).toContain("earlier message");
          expect(t.deps.events.notify).toHaveBeenCalledWith(scope.threadId, expect.any(Number));
          if (status === "pending") {
            await expect(t.send()).rejects.toThrow("A T3 request is in progress");
            expect(await (await t.stop())("newer")).toBe(true);
          }
          await (await t.send())("later");
          expect(await t.state(t.id)).toMatchObject({ runId: "later", watching: true });
        },
      );

      it("rolls back a live binding if committing the tool receipt fails", async () => {
        const t = await prepare();
        const persist = vi
          .fn()
          .mockRejectedValueOnce(new Error("Replay write failed"))
          .mockResolvedValue(undefined);
        const send = await t.send(undefined, "bot-run", persist);
        const before = await t.state(t.id);
        await expect(send("accepted")).rejects.toThrow("Replay write failed");
        expect(await t.state(t.id)).toEqual(before);
        expect(await send("accepted")).toEqual({ id: t.id, status: "registered" });
        expect(persist).toHaveBeenCalledTimes(2);
        expect(await t.state(t.id)).toMatchObject({ runId: "accepted", watching: true });
      });

      it("commits a pending watch and the Bot replay result together", async () => {
        const t = await prepare();
        await (await t.send())("prior");
        let attempts = 0;
        const late = await t.send(undefined, "bot-run", async (tx) => {
          const row = await tx.t3ThreadBinding.findUniqueOrThrow({ where: { id: t.id } });
          expect(row.pendingSend).toMatchObject({ runId: "accepted" });
          if (++attempts === 1) throw new Error("Replay write failed");
        });
        await (await t.stop())("prior");
        const stopped = await t.state(t.id);
        const enqueued = t.enqueued.length;
        await expect(late("accepted")).rejects.toThrow("Replay write failed");
        expect(await t.state(t.id)).toEqual(stopped);
        expect(t.enqueued).toHaveLength(enqueued);
        expect(await late("accepted")).toEqual({ id: t.id, status: "pending" });
        expect(attempts).toBe(2);
        expect(t.enqueued).toHaveLength(enqueued + 1);
      });

      it("stores a late Bot send for worker verification without a foreground reader", async () => {
        const t = await prepare();
        await (await t.send())("prior");
        const delayed = await t.send(undefined, "bot-run");
        await (await t.stop())("prior");
        expect(await delayed("actual")).toEqual({ id: t.id, status: "pending" });
        const saved = await t.state(t.id);
        expect(await delayed("actual")).toEqual({ id: t.id, status: "pending" });
        expect(await delayed("other")).toBeUndefined();
        expect(await t.state(t.id)).toEqual(saved);
        expect(saved).toMatchObject({
          watching: false,
          nextCheckAt: expect.any(Date),
          pendingSend: { runId: "actual", serverRevision: 7 },
        });
        const verifySend = vi.fn().mockResolvedValue(true);
        await prisma.t3ThreadBinding.update({
          where: { id: t.id },
          data: { nextCheckAt: new Date(0) },
        });
        await pollT3Thread({ ...t.deps, readThread: vi.fn(), verifySend }, t.id);
        expect(verifySend).toHaveBeenCalledWith(expect.anything(), "actual", 7);
        expect(await t.state(t.id)).toMatchObject({
          runId: "actual",
          watching: true,
          pendingSend: null,
        });
      });

      it.each([true, false])(
        "keeps the verifier timestamp only for its own failed retry (other write: %s)",
        async (concurrent) => {
          const t = await prepare();
          await (await t.send())("first");
          const before = await t.state(t.id);
          const version = new Date(Date.now() - 5000);
          await prisma.t3ThreadBinding.update({
            where: { id: t.id },
            data: { updatedAt: version },
          });
          const retry = await beginT3Control(
            prisma,
            { ...before, retryUpdatedAt: version },
            "t3_thread_send",
          );
          if (concurrent)
            await prisma.t3ThreadBinding.update({
              where: { id: t.id },
              data: { title: "Another writer" },
            });
          await finishT3Control(prisma, retry!, true);
          expect((await t.state(t.id)).controlLeaseUntil).toBeNull();
          await applyT3Observation(
            t.deps,
            t.id,
            observation({
              source: "read",
              latestRunId: "first",
              activeRunId: null,
              status: "completed",
            }),
            { observedBindingAt: version },
          );
          expect(await t.wakes()).toHaveLength(concurrent ? 0 : 1);
        },
      );

      it("declines a retry after a different writer has changed the claim", async () => {
        const t = await prepare();
        await (await t.send())("first");
        const before = await t.state(t.id);
        await expect(
          beginT3Control(prisma, { ...before, retryUpdatedAt: new Date(0) }, "t3_thread_send"),
        ).rejects.toThrow("in progress");
        expect(await t.state(t.id)).toEqual(before);
      });

      it("keeps an interruption quiet until a new send is issued", async () => {
        const t = await prepare();
        const first = await t.send();
        expect(await (await t.stop())()).toBe(true);
        expect(await first("first")).toBeUndefined();
        expect(await t.state(t.id)).toMatchObject({
          watching: false,
          nextCheckAt: null,
          stoppedAt: expect.any(Date),
        });
        expect(t.enqueued).toHaveLength(0);
        await (await t.send())("second");
        expect(await t.state(t.id)).toMatchObject({
          runId: "second",
          watching: true,
          stoppedAt: null,
        });
      });

      it.each([true, false])(
        "ignores a late interrupt when the successor is registered: %s",
        async (registered) => {
          const t = await prepare();
          await (await t.send())("first");
          const stop = await t.stop();
          const second = await t.send();
          if (registered) await second("second");
          const carrier = await t.finish();
          expect(await stop()).toBe(false);
          expect(await t.state(t.id)).toEqual(carrier);
        },
      );

      it("does not retire an unrelated run named by an interrupt response", async () => {
        const t = await prepare();
        await (await t.send())("second");
        expect(await (await t.stop())("first")).toBe(false);
        expect((await t.state(t.id)).watching).toBe(true);
      });

      it("leaves the latest cursor in place when two sends continue one run", async () => {
        const t = await prepare();
        const first = await t.send();
        const second = await t.send();
        await second("second");
        const current = await t.state(t.id);
        await first("second", "older");
        expect(await t.state(t.id)).toEqual(current);
      });

      it.each(["earlier-request", undefined])(
        "does not report a watch for displaced work with request %s",
        async (requestRunId) => {
          const t = await prepare();
          const peer = await t.send();
          const owner = await t.send();
          await owner("second");
          const current = await t.finish();
          expect(await peer("first", "older", requestRunId)).toBeUndefined();
          expect(await t.state(t.id)).toEqual(current);
        },
      );

      it("declines a late peer handoff after the result was already delivered", async () => {
        const t = await prepare();
        const peer = await t.send();
        const owner = await t.send();
        await owner("second");
        const carrier = await t.finish();
        await t.deliverWakes(t.id);
        const settled = await t.state(t.id);
        expect(settled).toMatchObject({
          watching: true,
          terminalRunId: carrier.terminalRunId,
          wakeRunId: null,
        });
        expect(await peer("second", "older", "request")).toBeUndefined();
        expect(await t.state(t.id)).toEqual(settled);
      });

      it("accepts an earlier success when the later send failed", async () => {
        const t = await prepare();
        const first = await t.send();
        await t.send();
        await first("first");
        expect(await t.state(t.id)).toMatchObject({ runId: "first", watching: true });
      });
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
      const registration = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-from-args", message: "continue" },
        result: { structuredContent: { runId: "run-5", status: "queued" } },
      });
      const bindingId = registration?.id;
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
      expect(again).toEqual({ id: bindingId, status: "registered" });
      expect(await t.state(bindingId!)).toMatchObject({
        watching: true,
        terminalRunId: null,
        runId: "run-2",
        title: "Fix the parser",
      });
      expect(await prisma.t3ThreadBinding.count({ where: { spaceId: t.id } })).toBe(1);
    });

    it("re-arms a settled binding when t3_thread_send returns non-JSON text, but ignores isError results", async () => {
      const t = await setup();
      const registration = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_launch",
        args: { title: "Fix the parser" },
        result: {
          structuredContent: { threadId: "t3-thread-plain", runId: "run-1", status: "running" },
        },
      });
      const bindingId = registration?.id;
      expect(bindingId).toBeTruthy();

      await applyT3Observation(
        t.deps,
        bindingId!,
        observation({ source: "push", status: "completed", activeRunId: null }),
      );
      await t.deliverWakes(bindingId!);
      await applyT3Observation(
        t.deps,
        bindingId!,
        observation({ source: "read", status: "completed", activeRunId: null }),
      );
      expect(await t.state(bindingId!)).toMatchObject({ watching: false, terminalRunId: "run-1" });

      // Failed send must NOT re-arm a settled binding.
      const failed = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-thread-plain", message: "Retry" },
        result: { isError: true, content: [{ type: "text", text: "Thread not reachable" }] },
      });
      expect(failed).toBeUndefined();
      expect(await t.state(bindingId!)).toMatchObject({ watching: false, terminalRunId: "run-1" });

      // Successful plain-text send re-arms watching using args.threadId.
      const rearmed = await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-thread-plain", message: "Continue with the fix" },
        result: { content: [{ type: "text", text: "Message queued" }] },
      });
      expect(rearmed).toEqual({ id: bindingId, status: "registered" });
      expect(await t.state(bindingId!)).toMatchObject({
        watching: true,
        stoppedAt: null,
        terminalRunId: null,
        status: "running",
      });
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

    it("finishing one task preserves existing timers", async () => {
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
      expect(remaining).toContain(own);
      expect(remaining).toContain(sameId);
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

    it("keeps waiting one-off checks after the thread ends", async () => {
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
      expect(ids).toContain(mine);
      expect(ids).toContain(mineToo);
      expect(ids).toEqual(expect.arrayContaining([otherThread, unrelated, repeating]));
      expect(t.cancelled).toEqual([]);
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

    it("keeps independently scheduled checks for the same T3 task", async () => {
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

      const nextId = idOf(
        await linked(t, "t3-a", "Parser fix: review output", { delayMinutes: 30 }),
      );
      const ids = (
        await prisma.routine.findMany({ where: { spaceId: t.id }, select: { id: true } })
      ).map((row) => row.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          first,
          nextId,
          otherTask,
          "routineId" in legacy ? legacy.routineId : "none",
          "routineId" in unrelated ? unrelated.routineId : "none",
        ]),
      );
      expect(t.cancelled).not.toContain(`routine:${first}`);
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

    it("keeps the waiting check when another check is refused", async () => {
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

    it("keeps the linked check after the task ends", async () => {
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
      expect(await prisma.routine.findUnique({ where: { id: mine } })).not.toBeNull();
      expect(await prisma.routine.findUnique({ where: { id: other } })).not.toBeNull();
    });
  });

  describe("continuing a delegated task", () => {
    const launch = (t: Awaited<ReturnType<typeof setup>>, t3ThreadId: string) =>
      recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_launch",
        args: { title: "Fix the parser" },
        result: { structuredContent: { threadId: t3ThreadId, runId: "run-1" } },
      }).then((binding) => binding?.id);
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

    it("gives a wake run its own task only", async () => {
      const t = await setup();
      const a = (await launch(t, "t3-a"))!;
      const b = (await launch(t, "t3-b"))!;
      const wakeA = await firstWake(t, a);
      expect(await loadT3ContinuationContext(prisma, wakeA)).toMatchObject({ bindingId: a });
      await applyT3Observation(t.deps, b, observation({ status: "completed", activeRunId: null }));
      const wakeB = (await t.wakes()).find((run) => run.clientNonce?.includes(b))!;
      expect(await loadT3ContinuationContext(prisma, wakeB)).toMatchObject({ bindingId: b });
    });

    it("gives a one-off check the thread its name points at", async () => {
      const t = await setup();
      const bindingA = await launch(t, "t3-a");
      await launch(t, "t3-ab");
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
      ).toMatchObject({ bindingId: bindingA });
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
      ).toEqual({
        tasks: [
          { title: "Fix the parser", t3ThreadId: "t3-a", status: "running" },
          { title: "Fix the parser", t3ThreadId: "t3-ab", status: "running" },
        ],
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

    it("never hands one Bot another Bot's task", async () => {
      const t = await setup();
      const other = await setup();
      const mine = (await launch(t, "t3-a"))!;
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
      }).then((binding) => binding?.id);
    };
    const run = (t: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown> = {}) => ({
      trigger: "user",
      botId: t.bot.id,
      spaceId: t.id,
      userId: t.id,
      threadId: t.thread.id,
      ...extra,
    });

    it("names the one task in flight for a run in the conversation", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser");
      for (const trigger of ["user", "follow_up"]) {
        expect(await loadT3ContinuationContext(prisma, run(t, { trigger }))).toEqual({
          // A person's run continues no task in particular.
          tasks: [{ title: "Fix the parser", t3ThreadId: "t3-a", status: "running" }],
        });
      }
    });

    it("names several tasks, oldest first, and continues none of them", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser");
      await launch(t, "t3-b", "Add the tests");
      const context = await loadT3ContinuationContext(prisma, run(t));
      expect(context).toEqual({
        tasks: [
          { title: "Fix the parser", t3ThreadId: "t3-a", status: "running" },
          { title: "Add the tests", t3ThreadId: "t3-b", status: "running" },
        ],
      });
      expect(context).not.toHaveProperty("bindingId");
    });

    it("includes every task when many are in flight", async () => {
      const t = await setup();
      for (let index = 0; index < 7; index += 1) {
        await launch(t, `t3-${index}`, `Task ${index}`);
      }
      const context = (await loadT3ContinuationContext(prisma, run(t)))!;
      expect(context.tasks).toHaveLength(7);
      expect(context.tasks!.map((task) => task.t3ThreadId)).toEqual([
        "t3-0",
        "t3-1",
        "t3-2",
        "t3-3",
        "t3-4",
        "t3-5",
        "t3-6",
      ]);
    });

    it("leaves out tasks that are finished, stopped, elsewhere or another Bot's", async () => {
      const t = await setup();
      const other = await setup();
      // A Bot has one direct chat; another chat is only a different thread id here.
      const otherChat = { id: `other-chat-${t.id}` };
      const settled = (await launch(t, "t3-settled", "Settled"))!;
      const stopped = (await launch(t, "t3-stopped", "Stopped"))!;
      await launch(t, "t3-elsewhere", "Elsewhere", otherChat.id);
      await launch(other, "t3-theirs", "Theirs");
      await launch(t, "t3-live", "Live");
      await prisma.t3ThreadBinding.update({ where: { id: settled }, data: { watching: false } });
      await prisma.t3ThreadBinding.update({
        where: { id: stopped },
        data: { stoppedAt: new Date() },
      });
      expect(await loadT3ContinuationContext(prisma, run(t))).toEqual({
        tasks: [{ title: "Live", t3ThreadId: "t3-live", status: "running" }],
      });
      expect(
        await loadT3ContinuationContext(prisma, run(t, { botId: other.bot.id })),
      ).toBeUndefined();
    });

    it("answers nothing for runs that are not part of the conversation", async () => {
      const t = await setup();
      await launch(t, "t3-a", "Fix the parser");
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
        spaceId: t.id,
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
          spaceId: t.id,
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
      at: new Date(),
      ...overrides,
    });
    const read = (messages: T3TimelineMessage[], overrides: Partial<T3Observation> = {}) =>
      observation({ source: "read", messages, ...overrides });
    const ended = { status: "completed", activeRunId: null } as const;

    it("advances the send cursor while retaining an early wake for the same run", async () => {
      const t = await setup();
      const id = (await t.bind())!;
      await applyT3Observation(
        t.deps,
        id,
        observation({
          status: "waiting",
          pending: { id: "first", kind: "command_approval", blocking: true, userOnly: false },
        }),
      );
      await recordT3ThreadBinding(t.deps, {
        spaceId: t.id,
        userId: t.id,
        botId: t.bot.id,
        threadId: t.thread.id,
        serverId: t.serverId,
        toolName: "t3_thread_send",
        args: { threadId: "t3-thread-1" },
        result: { runId: "run-1", messageId: "m-2" },
      });
      expect(await t.state(id)).toMatchObject({
        wakeKey: "pending:first",
        messagePosition: null,
        messageId: "m-2",
      });
      await applyT3Observation(
        t.deps,
        id,
        read(
          [
            said(1, "Earlier output"),
            said(2, "Follow up", { fromExecutor: false }),
            said(3, "New output"),
          ],
          ended,
        ),
      );
      const result = (await t.wakes()).find(
        (run) => run.clientNonce === t3WakeNonce(id, "terminal:run-1"),
      );
      expect(result?.task.prompt).toContain("New output");
      expect(result?.task.prompt).not.toContain("Earlier output");
    });

    it("never wakes for a message alone, and carries it with the terminal wake, once", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(t.deps, bindingId, read([said(2, "Tests pass")]));
      expect(await t.wakes()).toHaveLength(0);
      const finished = read(
        [said(2, "Tests pass"), said(5, "Opened PR #9, all criteria met")],
        ended,
      );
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
      expect(await t.state(bindingId)).toMatchObject({
        watching: false,
        messagePosition: 5,
        messageId: "m-5",
      });
    });

    it("does not repeat in the terminal wake what a blocked wake already delivered", async () => {
      const t = await setup();
      const bindingId = (await t.bind())!;
      await applyT3Observation(
        t.deps,
        bindingId,
        read([said(2, "Opened PR #9")], {
          status: "waiting",
          pending: { id: "req-1", kind: "command_approval", blocking: true, userOnly: false },
        }),
      );
      await t.deliverWakes(bindingId);
      await applyT3Observation(
        t.deps,
        bindingId,
        observation({
          ...ended,
          latestMessage: { id: "m-2", role: "assistant", text: "Opened PR #9" },
        }),
      );
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(2);
      expect(wakes[0]!.task.prompt).toContain("Opened PR #9");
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
      // The first status read need not include the sent message or any activity.
      await applyT3Observation(
        t.deps,
        bindingId,
        read([], { latestRunId: "run-2", activeRunId: "run-2" }),
      );
      await applyT3Observation(
        t.deps,
        bindingId,
        read(
          [
            said(2, "Old news"),
            said(3, "Fix the failing test", { id: "m-sent", fromExecutor: false }),
            said(6, "Fixed it"),
          ],
          { ...ended, latestRunId: "run-2" },
        ),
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
      await applyT3Observation(t.deps, bindingId, read([said(3, "b"), said(4, "c")], ended));
      const wakes = await t.wakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.task.prompt).toContain('"c"');
      expect(wakes[0]!.task.prompt).not.toContain('"b"');
    });

    it("never wakes for messages on a thread the Bot stopped", async () => {
      const t = await setup();
      const bindingId = (await t.bind("t3-a"))!;
      await recordT3ThreadStop(t.deps, {
        spaceId: t.id,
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

    it("does not read sooner because a push shows a new executor message", async () => {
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
      expect(state.nextCheckAt!.getTime()).toBeGreaterThan(Date.now() + T3_POLL_MS);
    });
  });
});
