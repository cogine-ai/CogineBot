import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterContext,
  AgentRunRequest,
  BackgroundJobHandlers,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  cancelRunsInTransaction,
  createDb,
  createThreadEvents,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { LocalAgentHomeStore } from "./home.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { InMemoryRealtimeFanout } from "./realtime.js";
import {
  drainRuns,
  RUN_DRAIN_MS,
  RunJobPublisher,
  RunStarter,
  RunWorkerHost,
} from "./run-wakeup.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;
type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
};
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describePostgres("a stopping process and the runs it is executing (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let dataDir: string;
  const organizations: string[] = [];
  let defaultModelBefore: {
    defaultModelProvider: string | null;
    defaultModelId: string | null;
  } | null;
  type Turn = { runId: string; signal: AbortSignal; finish: Deferred };
  const processes: Array<{ turns: Turn[]; exit: () => Promise<void> }> = [];
  const wait = (assertion: () => Promise<void> | void) =>
    vi.waitFor(assertion, { timeout: 10_000, interval: 20 });

  beforeAll(async () => {
    db = createDb(url!);
    prisma = db.prisma;
    system = asSystem(prisma);
    dataDir = await mkdtemp(join(tmpdir(), "coginebot-run-drain-"));
    defaultModelBefore = await system.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { defaultModelProvider: true, defaultModelId: true },
    });
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        defaultModelProvider: "openrouter",
        defaultModelId: "openai/gpt-4o",
      },
      update: { defaultModelProvider: "openrouter", defaultModelId: "openai/gpt-4o" },
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // A turn still held open would keep its process from stopping.
    for (const { turns } of processes) for (const turn of turns) turn.finish.resolve();
    await Promise.all(processes.splice(0).map(({ exit }) => exit()));
    // Every process scans the whole database, so nothing a test here left may stay runnable.
    const ours = { space: { organizationId: { in: organizations } } };
    await system.run.updateMany({
      where: { ...ours, status: { in: ["queued", "leased", "running"] } },
      data: { status: "cancelled", leaseOwner: null, leaseExpiresAt: null },
    });
    await system.computerExecutionLease.deleteMany({ where: { computer: ours } });
  });

  afterAll(async () => {
    if (!prisma) return;
    // The row may be another file's by now, so only the two columns set here are put back.
    await system.deploymentSettings.update({
      where: { id: "default" },
      data: defaultModelBefore ?? { defaultModelProvider: null, defaultModelId: null },
    });
    await system.organization.deleteMany({ where: { id: { in: organizations } } });
    await system.user.deleteMany({ where: { id: { in: organizations } } });
    await prisma.$disconnect();
    await db.pool.end();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** One person's bot with a computer, and a way to give it runs. */
  async function seedBot() {
    const id = randomUUID();
    organizations.push(id);
    await system.user.create({
      data: { id, name: "Drain fixture", email: `${id}@example.test`, emailVerified: true },
    });
    await system.organization.create({
      data: { id, name: "Drain fixture", slug: id, createdAt: new Date() },
    });
    await system.space.create({ data: { id, organizationId: id, name: "Fixture" } });
    await system.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    await system.spaceMember.create({
      data: {
        id,
        spaceId: id,
        organizationId: id,
        userId: id,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const computer = await system.computer.create({
      data: { spaceId: id, userId: id, scopeKey: id, homeKey: id, kind: "fake", state: "running" },
    });
    const bot = await system.bot.create({
      data: { spaceId: id, userId: id, name: "Fixture", color: "test", computerId: computer.id },
    });
    const thread = await system.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const createRun = async (groupThreadId?: string) => {
      const owner = {
        spaceId: id,
        userId: id,
        botId: bot.id,
        threadId: groupThreadId ?? thread.id,
      };
      const task = await system.task.create({
        data: { ...owner, prompt: "Say hello.", status: "queued" },
      });
      return system.run.create({
        data: {
          ...owner,
          taskId: task.id,
          trigger: groupThreadId ? "user" : "routine",
          status: "queued",
        },
      });
    };
    return { createRun, computer, bot };
  }

  /**
   * A process as the worker composes one: its own run starter, recovery scan and executor on
   * the shared database. Each model call it makes is held open until the test ends the turn.
   */
  function startProcess(
    workerId: string,
    options: {
      drains: boolean;
      database?: PrismaClient;
      writePrefix?: boolean;
      modelFetch?: typeof fetch;
    },
  ) {
    const processDb = options.database ?? prisma;
    const stopping = new AbortController();
    const drain = options.drains ? drainRuns(stopping.signal) : undefined;
    const starter = new RunStarter(realtime, { signal: stopping.signal });
    const jobs = new RunJobPublisher(
      processDb,
      {
        enqueue: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn(),
      } as unknown as JobPublisher,
      starter,
    );
    const turns: Turn[] = [];
    const runtime = {
      describe: () => ({
        ...new ScriptedAgentRuntime().describe(),
        capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
      }),
      abort: async () => undefined,
      async *run(request: AgentRunRequest, context: AdapterContext) {
        await request.executeTool!("list_files", { path: "drain-fixture" }, "drain-computer-use");
        if (options.writePrefix)
          await request.executeTool!(
            "write_file",
            { path: "notes/drain-prefix.txt", content: "Saved before shutdown." },
            "drain-prefix-write",
          );
        const turn = { runId: context.runId!, signal: context.signal, finish: deferred() };
        turns.push(turn);
        const aborted = deferred();
        const onAbort = () => aborted.reject(context.signal.reason);
        context.signal.addEventListener("abort", onAbort, { once: true });
        if (context.signal.aborted) onAbort();
        try {
          await Promise.race([turn.finish.promise, aborted.promise]);
        } finally {
          context.signal.removeEventListener("abort", onAbort);
        }
        yield { type: "done" as const, text: `Hello from ${workerId}.` };
      },
    };
    const executor = createRunExecutor({
      prisma: processDb,
      events: createThreadEvents(processDb, realtime),
      jobs,
      sandbox,
      runtime: options.modelFetch
        ? new PiAgentRuntime({ modelFetch: options.modelFetch })
        : runtime,
      home: new LocalAgentHomeStore(dataDir, processDb),
      memory: { read: async () => ({ documents: [] }) },
      memoryProviders: { resolve: async () => null },
      secretStore: new EncryptedSecretStore("fake-fixture-encryption-key"),
      secrets: [],
      deploymentModelKey: "fake-fixture-model-key",
      deploymentModelConfigured: true,
      dataDir,
      ...(drain
        ? { stoppingSignal: stopping.signal, shutdownSignal: drain.signal }
        : { shutdownSignal: stopping.signal }),
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    const continueRun = async (runId: string, onRunStarted?: () => void) => {
      const owner = await system.run.findUniqueOrThrow({
        where: { id: runId },
        select: { spaceId: true, userId: true },
      });
      await runAsTenant(owner, () => executor.continueRun(runId, workerId, onRunStarted));
    };
    const host = new RunWorkerHost(processDb, realtime, starter, { intervalMs: 25 });
    let stopped: Promise<void> | undefined;
    const stop = () => {
      stopping.abort();
      stopped ??= host.stop();
      return stopped;
    };
    const exit = async () => {
      drain?.end();
      await stop();
    };
    processes.push({ turns, exit });
    return {
      jobs,
      continueRun,
      start: () =>
        host.start({
          "run.continue": ({ runId }, execution) => continueRun(runId, execution?.onRunStarted),
        } as BackgroundJobHandlers),
      /** The stop signal arrives: the worker aborts its shutdown signal first. */
      signalStop: () => stopping.abort(),
      /** Then it stops its hosts, which wait for the runs it is executing. */
      stop,
      stopNow: exit,
      turnsOf: (runId: string) => turns.filter((turn) => turn.runId === runId),
    };
  }

  const realtime = new InMemoryRealtimeFanout();
  const sandbox = new FakeSandboxProvider();
  const runRow = (runId: string) => system.run.findUniqueOrThrow({ where: { id: runId } });
  const attemptsOf = async (runId: string) =>
    (await system.attempt.findMany({ where: { runId }, orderBy: { fence: "asc" } })).map(
      ({ fence, status }) => ({ fence, status }),
    );
  const repliesOf = (runId: string) => system.message.count({ where: { runId, role: "bot" } });
  /**
   * Lets a test say a minute has passed for the lease heartbeats started from here on. Each
   * beat runs as the run that started it, as a real timer's callback does.
   */
  function leaseHeartbeats() {
    const beats: Array<() => void> = [];
    const start = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      beat: () => void,
      everyMs?: number,
    ) => {
      if (everyMs === 60_000) beats.push(AsyncResource.bind(beat));
      return start(beat, everyMs);
    }) as typeof setInterval);
    return () => {
      for (const beat of beats) beat();
    };
  }
  /** Makes a run due in a process, as the code that committed it there would. */
  const wake = (on: ReturnType<typeof startProcess>, run: { id: string }) =>
    runAsSystem("run drain fixture", () => on.jobs.enqueue(runContinueJob(run.id)));
  /** Starts a run on a process and waits until its model call is open. */
  async function runInFlight(on: ReturnType<typeof startProcess>, run: { id: string }) {
    await wake(on, run);
    await wait(() => expect(on.turnsOf(run.id)).toHaveLength(1));
    return on.turnsOf(run.id)[0]!;
  }

  it("lets a turn in flight end on the stopping process, which keeps its lease meanwhile", async () => {
    const aMinutePasses = leaseHeartbeats();
    const { createRun } = await seedBot();
    const run = await createRun();
    const leaving = startProcess("leaving", { drains: true });
    const replacement = startProcess("replacement", { drains: false });
    await leaving.start();
    const turn = await runInFlight(leaving, run);
    await replacement.start();

    let stopped = false;
    const stop = leaving.stop().then(() => {
      stopped = true;
    });
    // Both leases are about to run out, and the heartbeat is all that keeps them.
    const soon = new Date(Date.now() + 1_000);
    await system.run.update({ where: { id: run.id }, data: { leaseExpiresAt: soon } });
    await system.computerExecutionLease.updateMany({
      where: { runId: run.id },
      data: { expiresAt: soon },
    });
    aMinutePasses();
    const renewed = Date.now() + 4 * 60_000;
    await wait(async () => {
      expect((await runRow(run.id)).leaseExpiresAt!.getTime()).toBeGreaterThan(renewed);
      const computerLease = await system.computerExecutionLease.findFirstOrThrow({
        where: { runId: run.id },
      });
      expect(computerLease.expiresAt.getTime()).toBeGreaterThan(renewed);
    });
    // The replacement is told the run is ready, as a handoff or its recovery scan would.
    await replacement.continueRun(run.id);
    expect(turn.signal.aborted).toBe(false);
    expect(stopped).toBe(false);
    expect(await runRow(run.id)).toMatchObject({ status: "running", leaseOwner: "leaving" });
    expect(replacement.turnsOf(run.id)).toHaveLength(0);

    turn.finish.resolve();
    await stop;

    expect(await runRow(run.id)).toMatchObject({ status: "completed", error: null, leaseFence: 1 });
    expect(await attemptsOf(run.id)).toEqual([{ fence: 1, status: "completed" }]);
    expect(await repliesOf(run.id)).toBe(1);
    // The model was called once, by the process that was stopping.
    expect(leaving.turnsOf(run.id)).toHaveLength(1);
    expect(replacement.turnsOf(run.id)).toHaveLength(0);
  });

  it("starts and claims nothing once it is stopping", async () => {
    const busy = await seedBot();
    const other = await seedBot();
    const leaving = startProcess("leaving", { drains: true });
    const replacement = startProcess("replacement", { drains: false });
    await leaving.start();
    await runInFlight(leaving, await busy.createRun());
    leaving.signalStop();

    // A delivery that reaches the executor directly, as a queued job would.
    const delivered = await other.createRun();
    await leaving.continueRun(delivered.id);
    expect(await runRow(delivered.id)).toMatchObject({ status: "queued", leaseOwner: null });
    expect(await attemptsOf(delivered.id)).toEqual([]);

    // A run made due in the stopping process goes to one that is staying.
    await wake(leaving, delivered);
    await replacement.start();
    await wait(() => expect(replacement.turnsOf(delivered.id)).toHaveLength(1));
    expect(await runRow(delivered.id)).toMatchObject({
      status: "running",
      leaseOwner: "replacement",
    });
    expect(leaving.turnsOf(delivered.id)).toHaveLength(0);
  });

  it("hands a turn still running at the drain limit back, and another process resumes it", async () => {
    const { createRun } = await seedBot();
    const run = await createRun();
    const leaving = startProcess("leaving", { drains: true });
    const replacement = startProcess("replacement", { drains: false });
    await leaving.start();
    const turn = await runInFlight(leaving, run);
    await replacement.start();

    // Only the drain limit is on the fake clock; nothing else starts a timer in between.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    leaving.signalStop();
    vi.advanceTimersByTime(RUN_DRAIN_MS - 1);
    expect(turn.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(turn.signal.aborted).toBe(true);
    vi.useRealTimers();
    await leaving.stop();

    await wait(() => expect(replacement.turnsOf(run.id)).toHaveLength(1));
    expect(await attemptsOf(run.id)).toEqual([
      { fence: 1, status: "interrupted" },
      { fence: 2, status: "running" },
    ]);
    replacement.turnsOf(run.id)[0]!.finish.resolve();
    await wait(async () => expect((await runRow(run.id)).status).toBe("completed"));

    expect(await runRow(run.id)).toMatchObject({ status: "completed", error: null, leaseFence: 2 });
    expect(await attemptsOf(run.id)).toEqual([
      { fence: 1, status: "interrupted" },
      { fence: 2, status: "completed" },
    ]);
    expect(await repliesOf(run.id)).toBe(1);
    expect(leaving.turnsOf(run.id)).toHaveLength(1);
  });

  it("leaves the run of a process killed while draining to lease expiry, and refuses its late result", async () => {
    const { createRun } = await seedBot();
    const run = await createRun();
    const killed = startProcess("killed", { drains: true });
    const replacement = startProcess("replacement", { drains: false });
    await killed.start();
    const turn = await runInFlight(killed, run);
    killed.signalStop();
    await replacement.start();

    // While the leases last, the run stays with the process that claimed it.
    await replacement.continueRun(run.id);
    expect(await runRow(run.id)).toMatchObject({ status: "running", leaseOwner: "killed" });

    // A killed process renews nothing, so in time both leases run out.
    const expired = new Date(Date.now() - 1_000);
    await system.run.update({ where: { id: run.id }, data: { leaseExpiresAt: expired } });
    await system.computerExecutionLease.updateMany({
      where: { runId: run.id },
      data: { expiresAt: expired },
    });
    await wait(() => expect(replacement.turnsOf(run.id)).toHaveLength(1));
    replacement.turnsOf(run.id)[0]!.finish.resolve();
    await wait(async () => expect((await runRow(run.id)).status).toBe("completed"));

    // Had the process only stalled, its turn ending now must not complete the run again.
    turn.finish.resolve();
    await killed.stop();
    expect(await runRow(run.id)).toMatchObject({ status: "completed", error: null, leaseFence: 2 });
    expect(await attemptsOf(run.id)).toEqual([
      { fence: 1, status: "interrupted" },
      { fence: 2, status: "completed" },
    ]);
    expect(await repliesOf(run.id)).toBe(1);
  });

  function piBatchResponse(results: number, call?: { name: string; arguments: string }) {
    const delta = call
      ? {
          role: "assistant",
          tool_calls: [{ index: 0, type: "function", id: `step-${results}`, function: call }],
        }
      : { role: "assistant", content: "Draft saved." };
    const chunk = {
      id: "step-fixture",
      choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }

  it("keeps a completed group handoff terminal across Pi worker replacement", async () => {
    const { createRun, bot, computer } = await seedBot();
    const { userId, spaceId } = bot;
    const peer = await system.bot.create({
      data: { userId, spaceId, name: "Peer", color: "test", computerId: computer.id },
    });
    const group = await system.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: "Review",
        members: { create: [{ botId: bot.id }, { botId: peer.id }] },
      },
    });
    const thread = await system.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const run = await createRun(thread.id);
    const reads = vi.spyOn(sandbox, "listFiles");
    const requests: number[] = [];
    const held = deferred();
    const resultsByRequest: string[] = [];
    const calls = [
      {
        name: "use_tool",
        arguments: JSON.stringify({
          name: "handoff_to_bot",
          arguments: { bot_id: peer.id, message: "Review the draft." },
        }),
      },
      { name: "list_files", arguments: JSON.stringify({ path: "notes" }) },
    ];
    const modelFetch: typeof fetch = async (_input, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string }[] };
      const results = messages.filter((item) => item.role === "tool").length;
      requests.push(results);
      resultsByRequest.push(JSON.stringify(messages.filter((item) => item.role === "tool")));
      if (requests.length === 2) await held.promise;
      return piBatchResponse(results, calls[results]);
    };
    const original = startProcess("original", { drains: false, modelFetch });
    const next = startProcess("next", { drains: false, modelFetch });
    const inFlight = original.continueRun(run.id);
    try {
      await wait(() => expect(requests).toEqual([0, 1]));
      expect(resultsByRequest[1]).toContain("Handoff recorded");
      expect(await system.run.count({ where: { threadId: thread.id, botId: peer.id } })).toBe(1);
      original.signalStop();
    } finally {
      held.resolve();
      await inFlight;
    }
    await next.continueRun(run.id);
    expect(await runRow(run.id)).toMatchObject({ status: "completed", leaseFence: 2 });
    expect(requests).toEqual([0, 1, 1, 2]);
    expect(resultsByRequest[3]).toContain("already handed off");
    expect.soft(reads).not.toHaveBeenCalled();
    expect(await system.run.count({ where: { threadId: thread.id, botId: peer.id } })).toBe(1);
    const replies = await system.message.findMany({
      where: { threadId: thread.id, runId: run.id, role: "bot" },
      select: { blocks: true },
    });
    expect(replies).toMatchObject([{ blocks: [{ kind: "handoff", toBotId: peer.id }] }]);
  });

  it.each(["shutdown", "lease expiry"])(
    "continues from the last completed Pi batch after %s without replaying tools",
    async (interruption) => {
      const { createRun, computer } = await seedBot();
      const run = await createRun();
      const writes = vi.spyOn(sandbox, "writeFile");
      const reads = vi.spyOn(sandbox, "listFiles");
      const saves = vi.spyOn(sandbox, "exportWorkspace");
      const requests: number[] = [];
      const answer = deferred();
      const calls = [
        {
          name: "write_file",
          arguments: JSON.stringify({ path: "notes/draft.txt", content: "first draft" }),
        },
        { name: "list_files", arguments: JSON.stringify({ path: "notes" }) },
      ];
      const modelFetch: typeof fetch = async (_input, init) => {
        const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string }[] };
        const results = messages.filter((item) => item.role === "tool").length;
        requests.push(results);
        // Hold the first attempt inside the model request following two completed batches.
        if (requests.length === 3) await answer.promise;
        const call = calls[results];
        return piBatchResponse(results, call);
      };
      const original = startProcess("original", { drains: false, modelFetch });
      const next = startProcess("next", { drains: false, modelFetch });
      const inFlight = original.continueRun(run.id);
      try {
        await wait(() => expect(requests).toEqual([0, 1, 2]));
        expect(saves).not.toHaveBeenCalled();
        if (interruption === "shutdown") {
          original.signalStop();
          answer.resolve();
          await inFlight;
        } else {
          const past = new Date(Date.now() - 1_000);
          await system.run.update({ where: { id: run.id }, data: { leaseExpiresAt: past } });
          await system.computerExecutionLease.updateMany({
            where: { runId: run.id },
            data: { expiresAt: past },
          });
        }
        await next.continueRun(run.id);
        // A killed worker will never reach its finally block to close the old attempt.
        expect(await attemptsOf(run.id)).toEqual([
          { fence: 1, status: "interrupted" },
          { fence: 2, status: "completed" },
        ]);
      } finally {
        answer.resolve();
        await inFlight;
      }
      expect.soft(requests).toEqual([0, 1, 2, 2]);
      expect(writes).toHaveBeenCalledOnce();
      expect(reads).toHaveBeenCalledOnce();
      expect(saves).toHaveBeenCalledOnce();
      const [, file, context] = writes.mock.calls[0]!;
      const home = new LocalAgentHomeStore(dataDir, prisma);
      expect(await home.readFile(computer.homeKey, file.path, context)).toBe("first draft");
      expect(await repliesOf(run.id)).toBe(1);
      const reply = await system.message.findFirstOrThrow({
        where: { runId: run.id, role: "bot" },
        select: { blocks: true },
      });
      expect(reply.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "steps",
            steps: [
              expect.objectContaining({ count: 1, outcomes: { succeeded: 1 } }),
              expect.objectContaining({ count: 1, outcomes: { succeeded: 1 } }),
            ],
          }),
          expect.objectContaining({ kind: "text", text: "Draft saved." }),
        ]),
      );
      expect(
        await system.externalEffect.count({ where: { runId: run.id, kind: "runtime_checkpoint" } }),
      ).toBe(0);
    },
  );

  it("retains a committed file effect when a drain deadline hands the Run back", async () => {
    const { createRun } = await seedBot();
    const run = await createRun();
    const write = vi.spyOn(sandbox, "writeFile");
    const leaving = startProcess("leaving", { drains: true, writePrefix: true });
    const replacement = startProcess("replacement", { drains: false, writePrefix: true });
    await leaving.start();
    await runInFlight(leaving, run);
    expect(write.mock.calls.filter(([, , context]) => context.runId === run.id)).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    leaving.signalStop();
    vi.advanceTimersByTime(RUN_DRAIN_MS);
    vi.useRealTimers();
    await leaving.stop();
    await replacement.start();
    await wait(() => expect(replacement.turnsOf(run.id)).toHaveLength(1));
    expect(write.mock.calls.filter(([, , context]) => context.runId === run.id)).toHaveLength(1);
    replacement.turnsOf(run.id)[0]!.finish.resolve();
    await wait(async () => expect((await runRow(run.id)).status).toBe("completed"));
    expect(await repliesOf(run.id)).toBe(1);
    expect(await attemptsOf(run.id)).toEqual([
      { fence: 1, status: "interrupted" },
      { fence: 2, status: "completed" },
    ]);
  });

  it.each([false, true])(
    "hands work back at once on a fatal stop (already draining: %s)",
    async (draining) => {
      const { createRun } = await seedBot();
      const run = await createRun();
      const leaving = startProcess("leaving", { drains: true });
      await leaving.start();
      const turn = await runInFlight(leaving, run);
      if (draining) leaving.signalStop();
      expect(turn.signal.aborted).toBe(false);
      const stopped = leaving.stopNow();
      expect(turn.signal.aborted).toBe(true);
      await stopped;
      expect(await runRow(run.id)).toMatchObject({ status: "queued", leaseOwner: null });
      expect(await attemptsOf(run.id)).toEqual([{ fence: 1, status: "interrupted" }]);
    },
  );

  it("does not claim a successful handback when the stopping process loses its database", async () => {
    const { createRun } = await seedBot();
    const run = await createRun();
    let databaseDown = false;
    const unavailable = prisma.$extends({
      query: {
        $allModels: {
          async $allOperations({ args, query }) {
            if (databaseDown)
              throw Object.assign(new Error("synthetic stopping database unavailable"), {
                code: "P1001",
              });
            return query(args);
          },
        },
      },
    });
    const leaving = startProcess("leaving", {
      drains: true,
      database: unavailable as unknown as PrismaClient,
    });
    const replacement = startProcess("replacement", { drains: false });
    await leaving.start();
    await runInFlight(leaving, run);
    databaseDown = true;
    await leaving.stopNow();
    expect(await runRow(run.id)).toMatchObject({
      status: "running",
      leaseOwner: "leaving",
      leaseFence: 1,
    });
    await replacement.continueRun(run.id);
    expect(replacement.turnsOf(run.id)).toHaveLength(0);
    const expired = new Date(0);
    await system.run.update({ where: { id: run.id }, data: { leaseExpiresAt: expired } });
    await system.computerExecutionLease.updateMany({
      where: { runId: run.id },
      data: { expiresAt: expired },
    });
    databaseDown = false;
    await replacement.start();
    await wait(() => expect(replacement.turnsOf(run.id)).toHaveLength(1));
    replacement.turnsOf(run.id)[0]!.finish.resolve();
    await wait(async () => expect((await runRow(run.id)).status).toBe("completed"));
    expect(await repliesOf(run.id)).toBe(1);
    expect((await runRow(run.id)).leaseFence).toBe(2);
  });

  describe.each([
    { state: "running normally", stopping: false },
    { state: "draining", stopping: true },
  ])("a turn that is interrupted while its process is $state", ({ stopping }) => {
    async function turnInFlight() {
      const aMinutePasses = leaseHeartbeats();
      const { createRun } = await seedBot();
      const run = await createRun();
      const first = startProcess("first", { drains: true });
      const second = startProcess("second", { drains: false });
      await first.start();
      const turn = await runInFlight(first, run);
      if (stopping) first.signalStop();
      return { run, first, second, turn, aMinutePasses };
    }

    it("stops when another process has taken its lease, leaving the run to that process", async () => {
      const { run, turn, aMinutePasses } = await turnInFlight();
      await system.run.update({
        where: { id: run.id },
        data: { leaseOwner: "usurper", leaseFence: 2 },
      });
      aMinutePasses();

      await wait(async () =>
        expect(await attemptsOf(run.id)).toEqual([{ fence: 1, status: "interrupted" }]),
      );
      expect(turn.signal.aborted).toBe(true);
      expect(await runRow(run.id)).toMatchObject({
        status: "running",
        leaseOwner: "usurper",
        leaseFence: 2,
      });
      expect(await repliesOf(run.id)).toBe(0);
    });

    it("stops when its run is cancelled, and the run stays cancelled", async () => {
      const { run, turn, aMinutePasses } = await turnInFlight();
      await system.$transaction((tx) => cancelRunsInTransaction(tx, [run], new Date()));
      expect(await runRow(run.id)).toMatchObject({ status: "cancelled", leaseOwner: null });
      // The existing heartbeat observes cancellation; drain adds no wait to that boundary.
      aMinutePasses();

      await wait(() => expect(turn.signal.aborted).toBe(true));
      await wait(async () =>
        expect(await system.attempt.count({ where: { runId: run.id, status: "running" } })).toBe(0),
      );
      expect(await runRow(run.id)).toMatchObject({ status: "cancelled", leaseOwner: null });
      expect(await repliesOf(run.id)).toBe(0);
    });
  });
});
