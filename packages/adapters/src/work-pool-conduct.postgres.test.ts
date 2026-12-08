import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRunRequest,
  AgentRuntimeEvent,
  BackgroundJob,
  MemoryStore,
  NotificationMessage,
} from "@rakazo/adapter-kit";
import { askUserActions, ONCE_ROUTINE_CRON } from "@rakazo/core";
import { createDb, createThreadEvents, createThreadMessage } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { LocalAgentHomeStore } from "./home.js";
import { cancelScheduleFromTool } from "./schedule-tools.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import { createWorkPool } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";

const database = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

async function fixture() {
  const { prisma, pool } = createDb(database!);
  const userId = randomUUID();
  const organizationId = randomUUID();
  const spaceId = randomUUID();
  const config = parseWorkPoolConfig({
    organization: `fixture-${spaceId.slice(0, 8)}`,
    projectNumber: 7,
    spaceId,
    bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
    repositories: { "fixture/conduct": "/fixture" },
  });
  const poolId = `${config.organization}/7`;
  const fixedTime = new Date("2026-12-07T02:00:00.000Z");
  let now = fixedTime;
  let boardAvailable = true;
  let card: WorkPoolItem = {
    id: "card-17",
    title: "Fixture card 17",
    body: "Linked PR: https://github.com/fixture/conduct/pull/29",
    repository: "fixture/conduct",
    url: "https://github.com/fixture/conduct/issues/17",
    stage: config.stages.acceptance,
    stageVersion: "acceptance-v1",
    owner: null,
    ownerVersion: null,
    reopenId: null,
    comments: [],
    revisionComments: [],
  };
  const provider: WorkPoolProvider = {
    list: async () => [card],
    read: async (id) => {
      if (!boardAvailable) throw new Error("Synthetic board unavailable");
      return id === card.id ? card : null;
    },
    stages: async () => Object.values(config.stages),
    hasComment: async () => false,
    setOwner: vi.fn(),
    setStage: vi.fn(),
    comment: vi.fn(),
  };
  const pushes: NotificationMessage[] = [];
  const publishedJobs: BackgroundJob[] = [];
  const jobs = {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      publishedJobs.push(job);
    }),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const events = createThreadEvents(prisma);
  const dataDir = await mkdtemp(join(tmpdir(), "work-pool-conduct-"));
  const modelStarts: string[] = [];
  const worker = () =>
    createWorkPool({
      config,
      provider,
      prisma,
      events,
      jobs,
      now: () => now,
      notifications: {
        send: async (notice) => {
          pushes.push(notice);
          if (pushes.length === 1) throw new Error("fixture acknowledgement lost");
        },
      },
    });
  try {
    await prisma.user.create({
      data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: fixedTime },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: fixedTime },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
    await prisma.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId,
        spaceId,
        userId,
        role: "owner",
        createdAt: fixedTime,
      },
    });
    const computer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        state: "running",
        scope: "team",
        kind: "sandbox",
        scopeKey: `team:${spaceId}`,
        homeKey: `home:${spaceId}`,
      },
    });
    const bots = await Promise.all(
      ["Testing", "Review", "Coding"].map(async (name) => {
        const bot = await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name,
            color: "slate",
            computerId: computer.id,
            thread: { create: { spaceId, userId } },
          },
          include: { thread: true },
        });
        return { botName: name, botId: bot.id, threadId: bot.thread!.id };
      }),
    );
    const [tester, reviewer, coder] = bots as [
      (typeof bots)[number],
      (typeof bots)[number],
      (typeof bots)[number],
    ];
    const dispatch = await prisma.workPoolDispatch.create({
      data: {
        poolId,
        itemId: card.id,
        stage: card.stage,
        stageVersion: card.stageVersion,
        revision: "fixture",
        spaceId,
        userId,
        botId: tester!.botId,
        botName: tester!.botName,
      },
    });
    const freshExecutor = (turn?: (request: AgentRunRequest) => AsyncIterable<AgentRuntimeEvent>) =>
      createRunExecutor({
        prisma,
        events,
        jobs,
        workPool: worker(),
        dataDir,
        secrets: [],
        routineClock: () => now,
        deploymentModelKey: "fixture-key",
        deploymentModelConfigured: true,
        sandbox: new FakeSandboxProvider(),
        memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
        memoryProviders: { resolve: async () => null },
        home: new LocalAgentHomeStore(dataDir, prisma),
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        connector: {
          describe: () => ({
            id: "fixture",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { discover: false, oauth: false, secretsBrokered: false },
          }),
          discoverTools: async () => [],
          async *execute() {},
        },
        runtime: {
          describe: () => {
            const info = new ScriptedAgentRuntime().describe();
            return { ...info, capabilities: { ...info.capabilities, scripted: false } };
          },
          abort: async () => undefined,
          async *run(request) {
            modelStarts.push(request.runId);
            if (turn) yield* turn(request);
            else yield { type: "done", text: "Fixture check completed." };
          },
        },
      });
    const identity = (bot: typeof tester) => ({
      botId: bot.botId,
      threadId: bot.threadId,
      userId,
      spaceId,
    });
    const queue = async (
      bot: typeof tester,
      trigger = "routine",
      extra: { routineId?: string } = {},
    ) => {
      const task = await prisma.task.create({
        data: { ...identity(bot), status: "queued", prompt: "Evaluate fixture PR 29 on card 17." },
      });
      return await prisma.run.create({
        data: { ...identity(bot), taskId: task.id, status: "queued", trigger, ...extra },
      });
    };
    const place = async (update: Partial<WorkPoolItem>, bot = tester) => {
      card = { ...card, ...update };
      await prisma.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: card.id } },
        data: {
          stage: card.stage,
          stageVersion: card.stageVersion,
          botId: bot.botId,
          botName: bot.botName,
        },
      });
    };
    return {
      prisma,
      worker,
      freshExecutor,
      bots,
      tester,
      reviewer,
      coder,
      dispatch,
      events,
      jobs,
      publishedJobs,
      modelStarts,
      pushes,
      fixedTime,
      identity,
      queue,
      place,
      config,
      poolId,
      spaceId,
      userId,
      card: () => card,
      now: (value: Date) => {
        now = value;
      },
      setBoardAvailable: (value: boolean) => {
        boardAvailable = value;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
  async function close() {
    await prisma.t3ThreadBinding.deleteMany({ where: { spaceId } });
    await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
    await pool.end();
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function withFixture(test: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const value = await fixture();
  try {
    await test(value);
  } finally {
    await value.close();
  }
}

describe.skipIf(!database)("card-scoped work pool conduct", () => {
  it.each([1, 2, 3])(
    "publishes one conclusion per recipient and placement (round %s)",
    async (round) => {
      await withFixture(
        async ({
          prisma,
          worker,
          bots,
          tester,
          reviewer,
          coder,
          fixedTime,
          card,
          now,
          config,
          pushes,
          spaceId,
          userId,
          place,
        }) => {
          const send = (
            pool: ReturnType<typeof worker>,
            bot: (typeof bots)[number],
            text: string,
          ) =>
            pool.deliverOwnerFallback({
              ...bot,
              spaceId,
              userId,
              kind: card().stage === config.stages.acceptance ? "ready" : "decide",
              text,
              itemId: card().id,
              itemUrl: card().url,
              itemTitle: card().title,
              dedupeId: `${card().id}:${card().stageVersion}:fixture`,
            });
          const sample = async () => {
            const messages = await prisma.message.findMany({
              where: { role: "bot", thread: { spaceId, userId } },
              select: { botId: true },
            });
            const sender = (id: string | null | undefined) =>
              bots.find(({ botId }) => botId === id)?.botName;
            return {
              messages: messages.length,
              pushes: pushes.length,
              messageSenders: messages.map(({ botId }) => sender(botId)).sort(),
              pushSenders: pushes.map(({ botId }) => sender(botId)).sort(),
            };
          };
          const first = worker();
          await Promise.all([
            send(first, reviewer!, "The checks all passed."),
            send(first, tester!, "The card is ready."),
            send(worker(), coder!, "Testing is complete."),
            send(worker(), tester!, "Ready for acceptance."),
          ]);
          now(new Date(fixedTime.getTime() + 11 * 60_000));
          await send(worker(), tester, "The owner can accept this card.");
          const firstVersion = await sample();
          await place(
            {
              stage: config.stages.decision,
              stageVersion: "decision-v2",
              body: "PR 29 now needs a rollout decision.",
            },
            reviewer,
          );
          await Promise.all([
            send(worker(), tester!, "Need to decide next step."),
            send(worker(), reviewer!, "A decision is needed."),
          ]);
          const nextVersion = await sample();
          process.stdout.write(
            `${JSON.stringify({ round, scenario: "conclusion", firstVersion, nextVersion })}\n`,
          );
          expect(firstVersion).toEqual({
            messages: 1,
            pushes: 1,
            messageSenders: ["Testing"],
            pushSenders: ["Testing"],
          });
          expect(nextVersion).toEqual({
            messages: 2,
            pushes: 2,
            messageSenders: ["Review", "Testing"],
            pushSenders: ["Review", "Testing"],
          });
        },
      );
    },
  );
  it.each([1, 2, 3])("stops due and queued work on a completed card (round %s)", async (round) => {
    await withFixture(
      async ({
        prisma,
        freshExecutor,
        tester,
        bots,
        config,
        place,
        card,
        fixedTime,
        queue,
        identity,
        now,
        poolId,
        spaceId,
        modelStarts,
        publishedJobs,
        pushes,
        setBoardAvailable,
      }) => {
        const root = await queue(tester, "work_pool");
        await prisma.workPoolDispatch.update({
          where: { poolId_itemId: { poolId, itemId: card().id } },
          data: { runId: root.id },
        });
        const timers = await Promise.all(
          bots.map(async (bot, index) => {
            const t3ThreadId = `fixture-executor-${index}`;
            await prisma.t3ThreadBinding.create({
              data: { ...identity(bot), serverId: "fixture", t3ThreadId, workPoolRunId: root.id },
            });
            const timer = await prisma.routine.create({
              data: {
                ...identity(bot),
                t3ThreadId,
                active: true,
                name: "Check PR 29",
                prompt: "Evaluate fixture PR 29 on card 17.",
                crons: ["0 * * * *"],
                nextRunAt: fixedTime,
              },
            });
            return { timer, queued: await queue(bot, "routine", { routineId: timer.id }) };
          }),
        );
        const counts = async () => ({
          messages: await prisma.message.count({ where: { role: "bot", thread: { spaceId } } }),
          pushes: pushes.length,
          questions: 0,
          plans: publishedJobs.filter(
            ({ name }) => name === "run.continue" || name === "routine.wakeup",
          ).length,
          executions: modelStarts.length,
        });
        const firstWorker = freshExecutor();
        await place({ stage: config.stages.done, stageVersion: "done-v2", owner: tester.botName });
        await Promise.all(
          timers.map(({ queued }) => firstWorker.continueRun(queued.id, "queued-worker")),
        );
        const cycles = [];
        for (let cycle = 0; cycle < 2; cycle++) {
          const due = new Date(fixedTime.getTime() + cycle * 60 * 60_000);
          now(due);
          const restarted = freshExecutor();
          await Promise.all(
            timers.flatMap(({ timer }) => [
              firstWorker.wakeRoutine(timer.id, due.toISOString()),
              restarted.wakeRoutine(timer.id, due.toISOString()),
            ]),
          );
          const pending = await prisma.run.findMany({
            where: {
              spaceId,
              status: "queued",
              routineId: { in: timers.map(({ timer }) => timer.id) },
            },
            select: { id: true },
          });
          await Promise.all(
            pending.map(({ id }) => restarted.continueRun(id, "replacement-worker")),
          );
          cycles.push(await counts());
        }
        // An unknown read is a deferral. It must preserve the timer for recovery.
        setBoardAvailable(false);
        const timer = timers[0]!.timer;
        const due = (await prisma.routine.findUniqueOrThrow({ where: { id: timer.id } }))
          .nextRunAt!;
        now(new Date(fixedTime.getTime() + 2 * 60 * 60_000));
        await firstWorker.wakeRoutine(timer.id, due.toISOString());
        const unknownRetained =
          (
            await prisma.routine.findUniqueOrThrow({ where: { id: timer.id } })
          ).nextRunAt?.getTime() === due.getTime();
        setBoardAvailable(true);
        await place({
          stage: config.stages.testing,
          stageVersion: "testing-v3",
          reopenId: "reopened-v3",
          owner: null,
        });
        const current = await prisma.routine.findUniqueOrThrow({ where: { id: timer.id } });
        now(new Date(fixedTime.getTime() + 3 * 60 * 60_000));
        const beforeReopen = modelStarts.length;
        const restarted = freshExecutor();
        await restarted.wakeRoutine(timer.id, current.nextRunAt!.toISOString());
        const reopened = await prisma.run.findFirstOrThrow({
          where: { routineId: timer.id, status: "queued" },
          orderBy: { createdAt: "desc" },
        });
        await restarted.continueRun(reopened.id, "reopened-worker");
        const reopenedExecutions = modelStarts.length - beforeReopen;
        process.stdout.write(
          `${JSON.stringify({ round, scenario: "completed", cycles, unknownRetained, reopenedExecutions })}\n`,
        );
        expect(cycles).toEqual(
          Array.from({ length: 2 }, () => ({
            messages: 0,
            pushes: 0,
            questions: 0,
            plans: 0,
            executions: 0,
          })),
        );
        expect(unknownRetained).toBe(true);
        expect(reopenedExecutions).toBe(1);
      },
    );
  });
  it.each([1, 2, 3])(
    "runs an authorized observation once and honors expiry and revocation (round %s)",
    async (round) => {
      await withFixture(
        async ({
          prisma,
          freshExecutor,
          tester,
          config,
          place,
          card,
          fixedTime,
          identity,
          jobs,
          events,
          now,
          setBoardAvailable,
          poolId,
          spaceId,
          modelStarts,
          publishedJobs,
          pushes,
        }) => {
          await place({ stage: config.stages.done, stageVersion: "done-observation" });
          const createGrant = async (name: string, at: Date, until: Date) => {
            // Fixtures stand in for an authorization that already passed the owner approval path.
            const stored = await prisma.routine.create({
              data: {
                ...identity(tester),
                active: true,
                name,
                prompt: "Check fixture deployment for card 17.",
                crons: [ONCE_ROUTINE_CRON],
                nextRunAt: at,
              },
            });
            // The same fixture is replayed on a schema that predates the dedicated grant column.
            const [schema] = await prisma.$queryRaw<{ supports: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'routines' AND column_name = 'workPoolCard') AS supports
        `;
            if (schema?.supports) {
              const data = {
                poolId,
                itemId: card().id,
                observation: {
                  until: until.toISOString(),
                  stageVersion: card().stageVersion,
                  reopenId: card().reopenId,
                },
              };
              await prisma.$executeRaw`UPDATE routines SET "workPoolCard" = ${JSON.stringify(data)}::jsonb WHERE id = ${stored.id}`;
            }
            return stored.id;
          };
          const after = (minutes: number) => new Date(fixedTime.getTime() + minutes * 60_000);
          const snapshot = async () => ({
            plans: publishedJobs.filter(
              ({ name }) => name === "run.continue" || name === "routine.wakeup",
            ).length,
            executions: modelStarts.length,
            messages: await prisma.message.count({ where: { role: "bot", thread: { spaceId } } }),
            questions: 0,
            pushes: pushes.length,
          });
          const deliver = async (id: string, at: Date) => {
            const first = freshExecutor();
            const second = freshExecutor();
            await Promise.all([
              first.wakeRoutine(id, at.toISOString()),
              second.wakeRoutine(id, at.toISOString()),
            ]);
          };
          const executeQueued = async (id: string) => {
            const run = await prisma.run.findFirst({ where: { routineId: id, status: "queued" } });
            if (run) await freshExecutor().continueRun(run.id, "observation");
          };

          const allowedId = await createGrant("Authorized check", after(0), after(5));
          await deliver(allowedId, after(0));
          await executeQueued(allowedId);
          await deliver(allowedId, after(0));
          const allowed = await snapshot();

          now(after(10));
          const revokedId = await createGrant("Revoked check", after(10), after(15));
          await deliver(revokedId, after(10));
          const revokedRun = await prisma.run.findFirstOrThrow({ where: { routineId: revokedId } });
          await cancelScheduleFromTool(
            { prisma, jobs, events },
            {
              ...identity(tester),
              directThread: true,
              routineId: revokedId,
            },
          );
          const beforeRevoked = await snapshot();
          await freshExecutor().continueRun(revokedRun.id, "revoked-worker");
          await deliver(revokedId, after(10));
          const revoked = await snapshot();

          const expiredId = await createGrant("Expired check", after(20), after(21));
          now(after(22));
          await deliver(expiredId, after(20));
          await executeQueued(expiredId);
          const expired = await snapshot();

          const blockedId = await createGrant("Blocked check", after(30), after(35));
          now(after(30));
          setBoardAvailable(false);
          await deliver(blockedId, after(30));
          await executeQueued(blockedId);
          const blocked = await snapshot();

          process.stdout.write(
            `${JSON.stringify({ round, scenario: "observation", allowed, beforeRevoked, revoked, expired, blocked })}\n`,
          );
          expect(allowed).toEqual({
            plans: 1,
            executions: 1,
            messages: 0,
            questions: 0,
            pushes: 0,
          });
          expect(revoked).toEqual(beforeRevoked);
          expect(expired).toEqual(revoked);
          expect(blocked).toEqual({ ...expired, messages: expired.messages + 1 });
        },
      );
    },
  );

  it.each([1, 2, 3])(
    "shares, revises and revokes an authenticated card decision (round %s)",
    async (round) => {
      await withFixture(
        async ({
          prisma,
          freshExecutor,
          tester,
          reviewer,
          coder,
          queue,
          place,
          config,
          card,
          userId,
          events,
          spaceId,
          now,
          fixedTime,
          pushes,
        }) => {
          const decision = {
            point: "rollout-mode",
            question: "How should PR 29 roll out?",
            options: ["Batch", "Gradual"],
          };
          const results: Array<{ run: string; value: unknown }> = [];
          const ask = async (
            bot: typeof tester,
            request: typeof decision & { itemId?: string; change?: boolean },
            byOwner = false,
          ) => {
            const run = await queue(bot, byOwner ? "user" : "holding");
            if (byOwner) {
              const source = await createThreadMessage(prisma, {
                threadId: bot.threadId,
                authorUserId: userId,
                role: "user",
                blocks: [{ kind: "text", text: "Change the rollout decision for card 17." }],
              });
              await prisma.run.update({
                where: { id: run.id },
                data: { sourceMessageId: source.id },
              });
            }
            await freshExecutor(async function* (turn) {
              if (!turn.tools.some(({ name }) => name === "work_pool_decision")) {
                // The pre-change model has only the ordinary ask surface available.
                if (!request.itemId || request.itemId === card().id) {
                  yield {
                    type: "ask",
                    text: request.question,
                    actions: askUserActions(request.options, false),
                  };
                }
                return;
              }
              const value = await turn.executeTool!(
                "work_pool_decision",
                {
                  itemId: card().id,
                  ...request,
                },
                "rollout-question",
              );
              results.push({ run: run.id, value });
              yield { type: "done", text: "NO_RESPONSE" };
            }).continueRun(run.id, "decision-worker");
            return run.id;
          };
          const answer = async (runId: string, index: number) => {
            const message = await prisma.message.findFirst({
              where: { runId, role: "bot" },
            });
            if (!message) return false;
            const [block] = message.blocks as Array<{ actions: Array<{ id: string }> }>;
            const action = block?.actions.at(index);
            if (!action) return false;
            return events.answerRunInput({
              spaceId,
              threadId: message.threadId,
              answeredByUserId: userId,
              runId,
              messageId: message.id,
              answer: action.id,
            });
          };
          const questions = async () => {
            const rows = await prisma.message.findMany({
              where: { role: "bot", thread: { spaceId } },
              select: { blocks: true },
            });
            return rows.filter(({ blocks }) =>
              (blocks as Array<{ kind: string }>).some(({ kind }) => kind === "ask"),
            ).length;
          };
          await place({ stage: config.stages.decision, stageVersion: "decision-1" });
          const [initial] = await Promise.all([
            ask(tester, decision),
            ask(reviewer, decision),
            ask(coder, decision),
          ]);
          const first = await questions();
          const initialAnswered = await answer(initial, 0);
          now(new Date(fixedTime.getTime() + 11 * 60_000));
          await place(
            { stage: config.stages.review, stageVersion: "review-2", owner: reviewer.botName },
            reviewer,
          );
          const afterRestart = await ask(reviewer, decision);
          const read = (run: string) => results.find((entry) => entry.run === run)?.value;
          const shared = read(afterRestart);
          const otherCard = read(await ask(reviewer, { ...decision, itemId: "card-18" }));
          const previousBot = read(await ask(tester, decision));
          const changed = await ask(reviewer, { ...decision, change: true }, true);
          const revisionAnswered = await answer(changed, 1);
          const latest = read(await ask(reviewer, decision));
          const revoke = await ask(reviewer, { ...decision, change: true }, true);
          const revokeAnswered = await answer(revoke, 2);
          const revoked = read(await ask(reviewer, decision));
          const newPoint = {
            ...decision,
            point: "release-window",
            question: "When should rollout begin?",
          };
          await Promise.all([ask(reviewer, newPoint), ask(coder, newPoint)]);
          const final = await questions();
          process.stdout.write(
            `${JSON.stringify({ round, scenario: "decision", first, final, pushes: pushes.length, shared, latest, revoked, otherCard, previousBot })}\n`,
          );
          expect(initialAnswered).toBe(true);
          expect(revisionAnswered).toBe(true);
          expect(revokeAnswered).toBe(true);
          expect(first).toBe(1);
          expect(shared).toEqual({ status: "shared", decision: "Batch" });
          expect(latest).toEqual({ status: "shared", decision: "Gradual" });
          expect(revoked).toEqual({ status: "revoked" });
          expect(otherCard).not.toHaveProperty("decision");
          expect(previousBot).not.toHaveProperty("decision");
          expect(final).toBe(4);
        },
      );
    },
  );
  it("persists an observation only after the owner approves its precise scope", async (context) => {
    await withFixture(
      async ({
        prisma,
        worker,
        freshExecutor,
        tester,
        queue,
        place,
        config,
        card,
        identity,
        spaceId,
        events,
        poolId,
      }) => {
        if (!("scheduleCard" in worker()))
          context.skip("The baseline predates card observation approval.");
        await place({ stage: config.stages.done, stageVersion: "done-approval" });
        const run = await queue(tester, "user");
        const args = {
          name: "Verify test result",
          prompt: "Check whether the fixture PR still has the expected result.",
          workPoolItemId: card().id,
          observationStageVersion: card().stageVersion,
          observationUntil: "2036-12-08T04:00:00.000Z",
          runAt: "2036-12-08T03:00:00.000Z",
        };
        const attempt = () =>
          freshExecutor(async function* (turn) {
            await turn.executeTool!("schedule_create", args, "observe-once");
            yield { type: "done", text: "NO_RESPONSE" };
          }).continueRun(run.id, "owner-approval");
        await attempt();
        expect(await prisma.routine.count({ where: { spaceId } })).toBe(0);
        const cardMessage = await prisma.message.findFirstOrThrow({
          where: { runId: run.id, role: "bot" },
        });
        const [approval] = cardMessage.blocks as Array<{ actions: Array<{ id: string }> }>;
        expect(approval?.actions.map(({ id }) => id)).not.toContain("always");
        expect(
          await events.answerRunInput({
            ...identity(tester),
            runId: run.id,
            messageId: cardMessage.id,
            answeredByUserId: run.userId,
            answer: "allow",
          }),
        ).toBe(true);
        await attempt();
        const routine = await prisma.routine.findFirstOrThrow({ where: { spaceId } });
        expect(routine).toMatchObject({
          botId: tester.botId,
          threadId: tester.threadId,
          prompt: args.prompt,
          nextRunAt: new Date(args.runAt),
          workPoolCard: {
            poolId,
            itemId: args.workPoolItemId,
            observation: {
              until: args.observationUntil,
              stageVersion: args.observationStageVersion,
              reopenId: null,
            },
          },
        });
      },
    );
  });
  it("recovers a decision point after its unanswered card is cleared", async (context) => {
    await withFixture(
      async ({
        prisma,
        worker,
        freshExecutor,
        tester,
        queue,
        place,
        config,
        card,
        events,
        spaceId,
      }) => {
        if (!("decision" in worker())) context.skip("The baseline predates card decisions.");
        await place({ stage: config.stages.decision, stageVersion: "decision-orphan" });
        const ask = async () => {
          const run = await queue(tester, "holding");
          await freshExecutor(async function* (turn) {
            await turn.executeTool!(
              "work_pool_decision",
              {
                itemId: card().id,
                point: "rollout-mode",
                question: "How should PR 29 roll out?",
                options: ["Batch", "Gradual"],
              },
              "rollout-question",
            );
            yield { type: "done", text: "NO_RESPONSE" };
          }).continueRun(run.id, "decision-worker");
          return run.id;
        };
        const first = await ask();
        expect(await prisma.run.findUniqueOrThrow({ where: { id: first } })).toHaveProperty(
          "status",
          "waiting_input",
        );
        await events.clearThread({ spaceId, threadId: tester.threadId, botId: tester.botId });
        expect(await prisma.run.findUniqueOrThrow({ where: { id: first } })).toHaveProperty(
          "status",
          "cancelled",
        );
        const replacement = await ask();
        expect(await prisma.run.findUniqueOrThrow({ where: { id: replacement } })).toHaveProperty(
          "status",
          "waiting_input",
        );
        expect(
          await prisma.message.count({
            where: { threadId: tester.threadId, role: "bot", runId: replacement },
          }),
        ).toBe(1);
      },
    );
  });
});
