import { randomUUID } from "node:crypto";
import { enqueueExternalT3Signal } from "@rakazo/adapters";
import { type Actor, CatchUpBriefSchema } from "@rakazo/contracts";
import { createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routineTimerNonce } from "../../../packages/adapters/src/routine-coalescing.js";
import {
  pauseRoutineAfterRepeatedFailures,
  ROUTINE_BILLING_FAILURE,
} from "../../../packages/adapters/src/routine-failure-pause.js";
import { acknowledgeCatchUp, getCatchUp, prepareCatchUp } from "./catch-up.js";

const url = process.env.DATABASE_URL;
const postgres = url && process.env.VERIFY_DATABASE === "1" ? describe.sequential : describe.skip;

postgres("private catch-up snapshots", () => {
  const organizationId = randomUUID();
  const spaceId = randomUUID();
  const second = randomUUID();
  const actor = {
    userId: randomUUID(),
    spaceId,
    email: `${randomUUID()}@example.test`,
    isDeploymentOwner: false,
  };
  const other = { ...actor, userId: randomUUID(), email: `${randomUUID()}@example.test` };
  const all = { scope: { mode: "all" as const } };
  const one = { scope: { mode: "space" as const, spaceId } };
  let db: ReturnType<typeof createDb>;
  const get = (who: Actor, input: typeof one | typeof all = one) =>
    runAsTenant(who, async () => CatchUpBriefSchema.parse(await getCatchUp(db.prisma, who, input)));
  const confirm = (token: string, input: typeof one | typeof all = one, itemKey?: string) =>
    runAsTenant(actor, () =>
      acknowledgeCatchUp(db.prisma, actor, { ...input, snapshotToken: token }, itemKey),
    );

  async function fixture(who: Actor) {
    const scope = { spaceId: who.spaceId, userId: who.userId };
    const bot = await db.prisma.bot.create({ data: { ...scope, name: "Finance", color: "blue" } });
    const thread = await db.prisma.thread.create({ data: { ...scope, botId: bot.id } });
    const target = { ...scope, botId: bot.id, threadId: thread.id };
    const task = await db.prisma.task.create({
      data: { ...target, prompt: "Never include this prompt", status: "completed" },
    });
    return { ...target, taskId: task.id, trigger: "routine" };
  }
  beforeAll(async () => {
    db = createDb(url!);
    const createdAt = new Date();
    await db.prisma.organization.create({
      data: { id: organizationId, slug: organizationId, name: "Fixture", createdAt },
    });
    for (const user of [actor, other]) {
      await db.prisma.user.create({
        data: { id: user.userId, email: user.email, name: "Reader", emailVerified: false },
      });
    }
    for (const id of [spaceId, second]) {
      await db.prisma.space.create({
        data: {
          id,
          organizationId,
          name: id,
          isDefault: id === spaceId,
          createdByUserId: actor.userId,
        },
      });
    }
    for (const user of [actor, other]) {
      await db.prisma.member.create({
        data: { id: randomUUID(), userId: user.userId, organizationId, role: "member", createdAt },
      });
    }
    await db.prisma.spaceMember.create({
      data: {
        id: randomUUID(),
        userId: actor.userId,
        organizationId,
        spaceId: second,
        role: "member",
        createdAt,
      },
    });
  });
  afterAll(async () => {
    if (!db) return;
    await db.prisma.organization.deleteMany({ where: { id: organizationId } });
    await db.prisma.user.deleteMany({ where: { id: { in: [actor.userId, other.userId] } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("keeps a report behind 20 silent runs and does not hide an unanswered question", async () => {
    const scope = await fixture(actor);
    const completedAt = new Date(Date.now() - 3600000);
    const report = await db.prisma.run.create({
      data: { ...scope, status: "completed", completedAt },
    });
    const artifact = await db.prisma.artifact.create({
      data: {
        spaceId,
        userId: actor.userId,
        botId: scope.botId,
        runId: report.id,
        name: "report.pdf",
        mimeType: "application/pdf",
        size: 1,
        hash: "fixture",
        storageKey: "never expose",
        createdAt: completedAt,
      },
    });
    const waiting = await db.prisma.run.create({ data: { ...scope, status: "waiting_input" } });
    await db.prisma.run.createMany({
      data: Array.from({ length: 20 }, () => ({
        ...scope,
        status: "completed",
        completedAt: new Date(),
        confirmedSilent: true,
      })),
    });
    const blank = await db.prisma.run.create({
      data: { ...scope, status: "completed", completedAt },
    });
    const visible = await db.prisma.run.create({
      data: { ...scope, status: "completed", completedAt, confirmedSilent: true },
    });
    const message = await db.prisma.message.create({
      data: {
        threadId: scope.threadId,
        runId: visible.id,
        role: "bot",
        botId: scope.botId,
        seq: 1,
        blocks: [{ kind: "text", text: "Visible" }],
      },
    });
    const result = await get(actor);
    expect(result.quietSummary.count).toBe(20);
    expect(result.delivered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceId: artifact.id, version: 1 }),
        expect.objectContaining({ resourceId: message.id }),
      ]),
    );
    expect(result.records.map((x) => x.runId)).toEqual([blank.id]);
    expect(JSON.stringify(result)).not.toMatch(/never expose|never include/i);
    await confirm(result.snapshotToken!);
    expect(await get(actor)).toMatchObject({
      isSeen: true,
      isQuiet: false,
      needsYou: [{ runId: waiting.id }],
      quietSummary: { count: 0 },
    });
    const day = await runAsTenant(actor, () =>
      getCatchUp(db.prisma, actor, { ...one, windowMode: "last_24h" }),
    );
    expect(day.quietSummary.count).toBe(20);
    await db.prisma.run.create({
      data: { ...scope, status: "completed", confirmedSilent: true, completedAt },
    });
    expect((await get(actor)).quietSummary.count).toBe(1);
    expect(await get(other)).toMatchObject({ needsYou: [], delivered: [], isQuiet: true });
    await expect(get(other, { scope: { mode: "space", spaceId: second } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("rejects stale all-space writes and keeps late arrivals, other readers and replays independent", async () => {
    const who = { ...actor, spaceId: second };
    const scope = await fixture(who);
    const add = () =>
      db.prisma.run.create({
        data: { ...scope, status: "failed", completedAt: new Date(Date.now() - 7200000) },
      });
    await add();
    const before = await get(actor, all);
    expect(before.isSeen).toBe(false);
    await expect(confirm(before.snapshotToken!, one)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      runAsTenant(other, () =>
        acknowledgeCatchUp(db.prisma, other, { ...all, snapshotToken: before.snapshotToken! }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await confirm(before.snapshotToken!, all);
    expect((await get(who, { scope: { mode: "space", spaceId: second } })).isSeen).toBe(true);
    const late = await add();
    await expect(confirm(before.snapshotToken!, all)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await get(actor)).isSeen).toBe(true);
    const current = await get(actor, all);
    expect(current.isSeen).toBe(false);
    const item = current.needsYou.find((x) => x.runId === late.id)!;
    await confirm(current.snapshotToken!, all, item.itemKey);
    const reviewed = await get(actor, all);
    expect(reviewed.handled.map((x) => x.runId)).toContain(late.id);
    expect(reviewed.needsYou.map((x) => x.runId)).not.toContain(late.id);
    expect(reviewed.isSeen).toBe(false);
  });

  it("warns about an uncertain operation during a decision without flagging live execution", async () => {
    const scope = await fixture(actor);
    const run = await db.prisma.run.create({ data: { ...scope, status: "waiting_input" } });
    const create = (status: string) =>
      db.prisma.externalEffect.create({
        data: {
          spaceId,
          runId: run.id,
          kind: "test",
          status,
          idempotencyKey: randomUUID(),
          request: {},
        },
      });
    const unknown = await create("uncertain");
    await create("executing");
    const pending = async () => (await get(actor)).needsYou.filter((x) => x.runId === run.id);
    expect(await pending()).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "waiting_input" })]),
    );
    expect(
      (await pending()).filter((x) => x.kind === "uncertain_effect").map((x) => x.resourceId),
    ).toEqual([unknown.id]);
    await db.prisma.run.update({ where: { id: run.id }, data: { status: "running" } });
    expect((await pending()).map((x) => x.resourceId)).toEqual([unknown.id]);
  });

  it("enriches a duplicate terminal observation without a second signal or drain", async () => {
    const { botId, userId } = await fixture(actor);
    const targetBot = { id: botId, spaceId, userId };
    let drains = 0;
    const send = (threadId?: string) =>
      enqueueExternalT3Signal(
        {
          prisma: db.prisma,
          jobs: {
            async enqueue() {
              drains++;
            },
          },
        },
        {
          targetBot,
          serverId: "server",
          threadId: "thread",
          observation: {
            source: "read",
            status: "completed",
            latestRunId: "r",
            activeRunId: null,
            pending: null,
            latestMessage: null,
            ...(threadId && { completedResult: { threadId, runId: "r" } }),
          },
        },
      );
    await send();
    await send("wrong");
    const delivered = async () => (await get(actor)).delivered.filter((x) => x.botId === botId);
    expect(await delivered()).toEqual([]);
    await send("thread");
    await send();
    expect(await delivered()).toHaveLength(1);
    expect(await db.prisma.botSignal.count({ where: { botId } })).toBe(1);
    expect(drains).toBe(1);
  });

  it.each([
    ["waiting", "prior", 1, 1],
    ["waiting", "new", 1, 0],
    ["completed", "new", 0, 1],
  ] as const)(
    "keeps %s when a late signal belongs to the %s run",
    async (current, lateRun, waits, deliveries) => {
      const { botId, userId } = await fixture(actor);
      const at = Date.now() - 10000;
      const send = (status: string, runId: string, second: number) =>
        enqueueExternalT3Signal(
          {
            prisma: db.prisma,
            jobs: { async enqueue() {} },
          },
          {
            targetBot: { id: botId, spaceId, userId },
            serverId: "server",
            threadId: "thread",
            now: new Date(at + second * 1000),
            observation: {
              source: "read",
              status,
              latestRunId: runId,
              activeRunId: status === "completed" ? null : runId,
              pending: null,
              latestMessage: null,
              ...(status === "completed" ? { completedResult: { threadId: "thread", runId } } : {}),
            },
          },
        );
      await send(current, "new", 1);
      await send(current, "new", 3);
      await send(current === "waiting" ? "completed" : "waiting", lateRun, 2);
      const brief = await get(actor);
      expect(brief.delivered.filter((x) => x.botId === botId)).toHaveLength(deliveries);
      expect(brief.needsYou.filter((x) => x.botId === botId)).toHaveLength(waits);
      if (current === "waiting") {
        await send("running", "new", 4);
        expect((await get(actor)).inProgress.filter((x) => x.botId === botId)).toHaveLength(1);
      }
    },
  );

  it("accepts verified completion after a blocked terminal signal resumes, including long keys", async () => {
    const { botId, userId } = await fixture(actor);
    let drains = 0;
    const threadId = "segment-".repeat(24);
    const serverId = "server-".repeat(10);
    const send = (step: number) =>
      enqueueExternalT3Signal(
        {
          prisma: db.prisma,
          jobs: {
            async enqueue() {
              drains++;
            },
          },
        },
        {
          targetBot: { id: botId, spaceId, userId },
          serverId,
          threadId,
          now: new Date(Date.now() + step * 1000),
          observation: {
            source: "read",
            status: step === 2 ? "running" : "completed",
            latestRunId: "run",
            activeRunId: null,
            pending:
              step === 1 || step === 4
                ? { id: "ask", kind: "input", blocking: true, userOnly: true }
                : null,
            latestMessage: null,
            ...(step === 3 || step === 5 ? { completedResult: { threadId, runId: "run" } } : {}),
          },
        },
      );
    await send(1);
    await send(2);
    expect((await get(actor)).inProgress.filter((x) => x.botId === botId)).toHaveLength(1);
    await send(3);
    expect((await get(actor)).delivered.filter((x) => x.botId === botId)).toHaveLength(1);
    await send(4);
    const blocked = await get(actor);
    expect(blocked.needsYou.filter((x) => x.botId === botId)).toHaveLength(1);
    expect(blocked.delivered.filter((x) => x.botId === botId)).toHaveLength(0);
    await send(5);
    expect((await get(actor)).delivered.filter((x) => x.botId === botId)).toHaveLength(1);
    expect(drains).toBe(1);
  });

  it.each([true, false])(
    "rechecks a lost observation write before applying the newest wait: %s",
    async (waiting) => {
      const { botId, userId } = await fixture(actor);
      const at = Date.now() - 10000;
      let drains = 0;
      const send = (blocked: boolean, step: number, prisma = db.prisma) =>
        enqueueExternalT3Signal(
          {
            prisma,
            jobs: {
              async enqueue() {
                drains++;
              },
            },
          },
          {
            targetBot: { id: botId, spaceId, userId },
            serverId: "server",
            threadId: "thread",
            now: new Date(at + step * 1000),
            observation: {
              source: "read",
              status: "running",
              activeRunId: "run",
              latestRunId: "run",
              latestMessage: null,
              pending: blocked ? { id: null, kind: "input", blocking: true, userOnly: true } : null,
            },
          },
        );
      await send(true, 1);
      let raced = false;
      const racing = db.prisma.$extends({
        query: {
          botSignal: {
            async updateMany({ args, query }) {
              if (!raced) {
                raced = true;
                await send(!waiting, 2);
              }
              return query(args);
            },
          },
        },
      });
      await send(waiting, 4, racing as unknown as typeof db.prisma);
      expect(raced).toBe(true);
      await send(!waiting, 3);
      const brief = await get(actor);
      expect(brief.needsYou.filter((x) => x.botId === botId)).toHaveLength(waiting ? 1 : 0);
      expect(brief.inProgress.filter((x) => x.botId === botId)).toHaveLength(waiting ? 0 : 1);
      expect(drains).toBe(1);
    },
  );

  it("retires a resumed external wait without enqueueing work or disturbing other sessions", async () => {
    const { botId, userId } = await fixture(actor);
    let drains = 0;
    const send = (threadId: string, waiting: boolean, now = new Date()) =>
      enqueueExternalT3Signal(
        {
          prisma: db.prisma,
          jobs: {
            async enqueue() {
              drains++;
            },
          },
        },
        {
          targetBot: { id: botId, spaceId, userId },
          serverId: "server",
          threadId,
          now,
          observation: {
            source: "read",
            status: waiting ? "waiting" : "running",
            latestRunId: "r",
            activeRunId: "r",
            pending: waiting ? { id: "ask", kind: "input", blocking: true, userOnly: true } : null,
            latestMessage: null,
          },
        },
      );
    await send("thread", true);
    await send("other", true);
    const needs = async () => (await get(actor)).needsYou.filter((x) => x.botId === botId);
    await send("thread", false, new Date(0));
    expect(await needs()).toHaveLength(2);
    await send("thread", false, new Date(Date.now() + 1000));
    expect(await needs()).toHaveLength(1);
    expect((await get(actor)).inProgress.filter((x) => x.botId === botId)).toHaveLength(1);
    expect(await db.prisma.botSignal.count({ where: { botId } })).toBe(2);
    expect(drains).toBe(2);
  });

  it("waits for the linked retry and its external receipt before clearing a failure", async () => {
    const scope = await fixture(actor);
    const completedAt = new Date(Date.now() - 1000);
    const original = await db.prisma.run.create({
      data: { ...scope, status: "failed", completedAt },
    });
    await db.prisma.run.create({
      data: { ...scope, status: "completed", completedAt: new Date() },
    });
    const pending = async () => (await get(actor)).needsYou.map((x) => x.runId);
    expect(await pending()).toContain(original.id);
    const retry = await db.prisma.run.create({
      data: { ...scope, status: "completed", completedAt: new Date(), retryOfRunId: original.id },
    });
    const effect = await db.prisma.externalEffect.create({
      data: {
        spaceId,
        runId: retry.id,
        kind: "test",
        status: "uncertain",
        idempotencyKey: randomUUID(),
        request: { text: "never expose" },
      },
    });
    const during = await get(actor);
    expect(during.needsYou).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runId: original.id }),
        expect.objectContaining({ kind: "uncertain_effect", runId: retry.id }),
      ]),
    );
    const uncertain = during.needsYou.find((x) => x.resourceId === effect.id)!;
    await expect(confirm(during.snapshotToken!, one, uncertain.itemKey)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await confirm(during.snapshotToken!);
    expect(await pending()).toContain(retry.id);
    await db.prisma.externalEffect.update({
      where: { id: effect.id },
      data: { status: "completed" },
    });
    expect(await pending()).not.toContain(original.id);
    expect(await pending()).not.toContain(retry.id);
  });

  it("never uses the signal queue, summary or connection name as proof of success", async () => {
    const scope = await fixture(actor);
    const { botId, userId } = scope;
    await db.prisma.botSignal.createMany({
      data: ["completed", "running", "blocked", "failed", "rolled_back", "completed"].map(
        (status, i) => ({
          spaceId,
          userId,
          botId,
          source: "t3",
          status: "processed",
          dedupeKey: randomUUID(),
          title: "never expose",
          summary: "never expose",
          metadata: {
            origin: "external",
            serverId: "fixture",
            t3ThreadId: `thread-${i % 5}`,
            latestRunId: String(i % 5),
            status,
          },
        }),
      ),
    });
    await db.prisma.run.createMany({
      data: [1, 2].map(() => ({
        ...scope,
        status: "failed",
        routineFailureCause: "provider:insufficient_balance",
        completedAt: new Date(),
      })),
    });
    const result = await get(actor);
    const sessions = [...result.needsYou, ...result.records, ...result.inProgress].filter(
      (x) => x.botId === botId && x.kind === "external_session",
    );
    expect(sessions.map((s) => s.status).sort()).toEqual([
      "failed",
      "in_progress",
      "needs_input",
      "stopped",
      "unverified",
    ]);
    expect(result.delivered.filter((x) => x.botId === botId)).toEqual([]);
    expect(
      result.needsYou.filter((x) => x.botId === botId && x.kind === "failure_cluster"),
    ).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("never expose");
  });

  it("keeps old pending external sessions and supersedes them without losing recent deliveries", async () => {
    const { botId, userId } = await fixture(actor);
    const observe = (threadId: string, runId: string, status: string, hours: number) =>
      db.prisma.botSignal.create({
        data: {
          spaceId,
          userId,
          botId,
          source: "t3",
          dedupeKey: randomUUID(),
          title: "ignored",
          summary: "ignored",
          createdAt: new Date(Date.now() - hours * 3600000),
          metadata: {
            origin: "external",
            serverId: "server",
            t3ThreadId: threadId,
            status,
            latestRunId: runId,
            activeRunId: null,
            blocking: status === "waiting",
            result: status === "completed" ? { serverId: "server", threadId, runId } : null,
          },
        },
      });
    const pending = await observe("pending", "a", "waiting", 26);
    const resolved = await observe("old", "a", "waiting", 28);
    const old = await observe("old", "b", "completed", 27);
    const first = await observe("active", "a", "completed", 4);
    const waiting = await observe("active", "b", "waiting", 3);
    const last = await observe("active", "c", "completed", 2);
    const brief = await get(actor);
    const needs = brief.needsYou.filter((x) => x.botId === botId).map((x) => x.resourceId);
    expect(needs).not.toContain(waiting.id);
    expect(needs).not.toContain(resolved.id);
    expect(needs).toEqual([pending.id]);
    const delivered = brief.delivered.filter((x) => x.botId === botId).map((x) => x.resourceId);
    expect(delivered).not.toContain(old.id);
    expect(delivered).toEqual([last.id, first.id]);
  });

  it("only delivers an unblocked T3 result with matching server, thread and run", async () => {
    const { botId, userId } = await fixture(actor);
    const result = { serverId: "server", threadId: "thread", runId: "r" };
    for (const delta of [
      {},
      { blocking: true },
      { activeRunId: "new" },
      { result: { ...result, runId: "old" } },
      { result: { ...result, serverId: "other" } },
    ]) {
      const signal = await db.prisma.botSignal.create({
        data: {
          spaceId,
          userId,
          botId,
          source: "t3",
          dedupeKey: randomUUID(),
          title: "ignored",
          summary: "ignored",
          metadata: {
            origin: "external",
            serverId: "server",
            t3ThreadId: "thread",
            status: "completed",
            activeRunId: null,
            blocking: false,
            latestRunId: "r",
            result,
            ...delta,
          },
        },
      });
      const brief = await get(actor);
      const expected = !Object.keys(delta).length;
      expect(
        brief.delivered.some((x) => x.resourceId === signal.id && x.kind === "delivered_external"),
      ).toBe(expected);
      if (!expected)
        expect(
          [...brief.needsYou, ...brief.inProgress].some((x) => x.resourceId === signal.id),
        ).toBe(true);
      await db.prisma.botSignal.delete({ where: { id: signal.id } });
    }
  });

  it("stops counting an automatic pause after reactivation even when the failure boundary remains", async () => {
    const target = await fixture(actor);
    const routine = await db.prisma.routine.create({
      data: {
        spaceId,
        userId: actor.userId,
        botId: target.botId,
        threadId: target.threadId,
        name: "Scheduled check",
        active: true,
        prompt: "check",
        crons: ["0 * * * *"],
      },
    });
    const where = { id: routine.id };
    const prisma = db.prisma;
    const record = async (ago: number) => {
      const createdAt = new Date(Date.now() - ago);
      return prisma.run.create({
        data: {
          ...target,
          routineId: routine.id,
          status: "failed",
          createdAt,
          completedAt: createdAt,
          clientNonce: routineTimerNonce(routine.id, createdAt.toISOString()),
          error: "Insufficient balance",
          routineFailureCause: ROUTINE_BILLING_FAILURE,
        },
      });
    };
    await record(120000);
    const newest = await record(60000);
    await pauseRoutineAfterRepeatedFailures(
      { prisma, events: createThreadEvents(prisma) },
      { ...target, id: newest.id, routineId: routine.id, retryOfRunId: null },
    );
    expect(await prisma.routine.findUniqueOrThrow({ where })).toMatchObject({
      failurePaused: true,
      latestRunId: null,
    });
    await prisma.run.create({
      data: {
        ...target,
        routineId: routine.id,
        status: "failed",
        trigger: "user",
        completedAt: new Date(),
      },
    });
    const paused = async () =>
      (await get(actor)).needsYou.filter(
        (item) => item.botId === target.botId && item.pausedRoutineCount,
      );
    expect(await paused()).toMatchObject([{ runId: newest.id, pausedRoutineCount: 1 }]);
    await prisma.routine.update({ where, data: { active: true, failurePaused: false } });
    expect(await paused()).toEqual([]);
  });
  it("groups only a linked retry on the verified attempt connection and reviews exactly its members", async () => {
    const scope = await fixture(actor);
    const routine = await db.prisma.routine.create({
      data: {
        spaceId,
        userId: actor.userId,
        botId: scope.botId,
        threadId: scope.threadId,
        name: "Check",
        prompt: "check",
        crons: ["0 * * * *"],
      },
    });
    const fail = (modelCredentialId: string, retryOfRunId?: string, fence = 1) =>
      db.prisma.run.create({
        data: {
          ...scope,
          routineId: routine.id,
          status: "failed",
          completedAt: new Date(),
          routineFailureCause: "provider:insufficient_balance",
          leaseFence: 1,
          modelCredentialId: "configured",
          attemptModel: {
            provider: "fixture",
            modelId: "test",
            modelCredentialId,
            leaseFence: fence,
          },
          retryOfRunId,
        },
      });
    const first = await fail("actual");
    const secondAttempt = await fail("actual", first.id);
    const separate = await fail("actual");
    await fail("backup", separate.id);
    const stale = await fail("actual");
    await fail("actual", stale.id, 0);
    const before = await get(actor);
    const related = before.needsYou.filter((x) => x.botId === scope.botId);
    expect(related).toHaveLength(5);
    const pair = related.find((x) => x.totalFailedRuns === 2)!;
    expect(pair.affectedRunIds?.sort()).toEqual([first.id, secondAttempt.id].sort());
    expect(JSON.stringify(pair)).not.toMatch(/actual|configured|backup/);
    await confirm(before.snapshotToken!, one, pair.itemKey);
    const next = await fail("actual");
    const latest = await get(actor);
    expect(latest.handled.find((x) => x.itemKey === pair.itemKey)?.totalFailedRuns).toBe(2);
    expect(latest.needsYou.map((x) => x.runId)).toContain(next.id);
  });
  it("only one concurrent writer may advance the same snapshot", async () => {
    const scope = await fixture(actor);
    await db.prisma.run.create({ data: { ...scope, status: "waiting_takeover" } });
    const first = await get(actor, all);
    const results = await Promise.allSettled([
      confirm(first.snapshotToken!, all),
      confirm(first.snapshotToken!, all),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "CONFLICT" },
    });
    expect(await get(actor, all)).toMatchObject({ isSeen: true, isQuiet: false });
  });

  it("walks past a full history page without hiding pending work", async () => {
    const scope = await fixture(other);
    const wait = await db.prisma.run.create({
      data: { ...scope, status: "waiting_input", updatedAt: new Date(Date.now() - 10 * 86400000) },
    });
    await db.prisma.run.createMany({
      data: Array.from({ length: 501 }, () => ({
        ...scope,
        status: "completed",
        completedAt: new Date(),
        confirmedSilent: true,
      })),
    });
    expect(await get(other)).toMatchObject({
      needsYou: [{ runId: wait.id }],
      snapshotToken: expect.any(String),
      isQuiet: false,
      quietSummary: { count: 501 },
      partialErrors: [],
    });
  });

  it("only prepares selected references for the private assistant of the same space", async () => {
    const source = await fixture(actor);
    const target = await fixture(actor);
    const foreign = await fixture({ ...actor, spaceId: second });
    await db.prisma.bot.update({ where: { id: target.botId }, data: { name: "Chief" } });
    for (const data of [source, foreign])
      await db.prisma.run.create({ data: { ...data, status: "waiting_input" } });
    const before = await get(actor, all);
    const key = before.needsYou.find((x) => x.botId === source.botId)!.itemKey;
    const otherKey = before.needsYou.find((x) => x.botId === foreign.botId)!.itemKey;
    const prepare = (itemKeys: string[]) =>
      runAsTenant(actor, () =>
        prepareCatchUp(db.prisma, actor, {
          ...all,
          snapshotToken: before.snapshotToken!,
          itemKeys,
        }),
      );
    expect(await prepare([key])).toMatchObject({
      botId: target.botId,
      threadId: target.threadId,
      items: [{ itemKey: key }],
    });
    await expect(prepare([key, otherKey])).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(prepare([key, "missing"])).rejects.toMatchObject({ code: "CONFLICT" });
    await db.prisma.bot.update({ where: { id: target.botId }, data: { sharedChat: true } });
    await expect(prepare([key])).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await db.prisma.message.count({ where: { threadId: target.threadId } })).toBe(0);
  });

  it("does not advance any space on a partial read, and rechecks membership on confirmation", async () => {
    const scope = await fixture(actor);
    await db.prisma.run.create({ data: { ...scope, status: "waiting_input" } });
    const first = await get(actor, all);
    const faulty = db.prisma.$extends({
      query: {
        artifact: {
          async findMany({ args, query }) {
            if (args.where?.spaceId === second)
              throw Object.assign(new Error("Timeout"), { code: "P2024" });
            return query(args);
          },
        },
      },
    });
    const incomplete = await runAsTenant(actor, () =>
      getCatchUp(faulty as unknown as typeof db.prisma, actor, all),
    );
    expect(incomplete).toMatchObject({
      isQuiet: false,
      snapshotToken: null,
      partialErrors: [{ spaceId: second, source: "files" }],
    });
    expect(incomplete.needsYou.some((x) => x.botId === scope.botId)).toBe(true);
    await expect(
      runAsTenant(actor, () =>
        acknowledgeCatchUp(faulty as unknown as typeof db.prisma, actor, {
          ...all,
          snapshotToken: first.snapshotToken!,
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await get(actor, all)).snapshotToken).toEqual(first.snapshotToken);
    await db.prisma.spaceMember.delete({
      where: { spaceId_userId: { spaceId: second, userId: actor.userId } },
    });
    await expect(confirm(first.snapshotToken!, all)).rejects.toMatchObject({ code: "CONFLICT" });
    const after = await get(actor, all);
    expect(after.window.spaces.map((s) => s.spaceId)).toEqual([spaceId]);
    expect(after.isSeen).toBe(false);
  });
});
