import { getHeapStatistics } from "node:v8";
import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import {
  HISTORY_COMPACT_MAX_ATTEMPTS,
  historyCompactJob,
  messagingDeliverJob,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, installLogger, wrapJobPayload } from "@rakazo/logging";
import type { Runner } from "graphile-worker";
import { makeWorkerUtils } from "graphile-worker";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());

vi.mock("node:v8", () => ({
  getHeapStatistics: vi.fn(() => ({
    used_heap_size: 0,
    external_memory: 0,
    heap_size_limit: 1024 ** 3,
  })),
}));

vi.mock("graphile-worker", () => ({
  run: (...args: unknown[]) => run(...args),
  makeWorkerUtils: vi.fn(),
}));

import { InMemoryRealtimeFanout } from "./realtime.js";
import { RunExecutionHost } from "./run-execution.js";
import { RunStarter } from "./run-wakeup.js";
import {
  createReservedGraphileJobWorkerHost,
  databaseCapacityBackoffMs,
  GraphileJobPublisher,
  GraphileJobWorkerHost,
} from "./wakeup.js";

function handlers(): BackgroundJobHandlers {
  return {
    "native.source.poll": vi.fn(async () => undefined),
    "native.notion.signal": vi.fn(async () => undefined),
    "native.discord.signal": vi.fn(async () => undefined),
    "native.slack.signal": vi.fn(async () => undefined),
    "native.slack.lifecycle": vi.fn(async () => undefined),
    "run.continue": vi.fn(async () => undefined),
    "routine.wakeup": vi.fn(async () => undefined),
    "routine.retry": vi.fn(async () => undefined),
    "computer.update": vi.fn(async () => undefined),
    "computer.sleep": vi.fn(async () => undefined),
    "computer.control-expire": vi.fn(async () => undefined),
    "skill.teaching-expire": vi.fn(async () => undefined),
    "history.compact": vi.fn(async () => undefined),
    "messaging.deliver": vi.fn(async () => undefined),
    "cloud_agent.poll": vi.fn(async () => undefined),
    "t3.thread.watch": vi.fn(async () => undefined),
    "holding.wake": vi.fn(async () => undefined),
    "reminder.check": vi.fn(async () => undefined),
    "signal.pool.drain": vi.fn(async () => undefined),
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function mockRunner() {
  const life = deferred();
  // Keep a rejection handler so Node does not treat the mock lifecycle as an
  // unexpected unhandledRejection before the host attaches supervise().
  life.promise.catch(() => undefined);
  const runner = {
    promise: life.promise,
    stop: vi.fn(async () => {
      life.resolve();
    }),
    kill: vi.fn(async () => undefined),
    addJob: vi.fn(),
    events: { on: vi.fn(), off: vi.fn(), once: vi.fn(), emit: vi.fn() },
  } as unknown as Runner;
  return {
    runner,
    rejectLife: (error: unknown) => life.reject(error),
  };
}

const tooMany = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });

describe("databaseCapacityBackoffMs", () => {
  it("matches the worker startup backoff curve", () => {
    expect(databaseCapacityBackoffMs(0)).toBe(200);
    expect(databaseCapacityBackoffMs(3)).toBe(1_600);
    expect(databaseCapacityBackoffMs(8)).toBe(30_000);
    expect(databaseCapacityBackoffMs(20)).toBe(30_000);
  });
});

describe("GraphileJobPublisher.enqueue", () => {
  it.each([
    ["user", "run.interactive"],
    ["follow_up", "run.interactive"],
    ["messaging", "run.interactive"],
    ["created", "run.interactive"],
    ["routine", "run.continue"],
    ["bot_message", "run.continue"],
    ["tickets", "run.continue"],
    ["webhook", "run.continue"],
    ["cloud_agent", "run.continue"],
  ])("routes %s from the persisted trigger to %s", async (trigger, task) => {
    const addJob = vi.fn(async () => undefined);
    vi.mocked(makeWorkerUtils).mockResolvedValue({ addJob, release: vi.fn() } as never);
    const findUnique = vi.fn(async () => ({ trigger }));
    const prisma = { run: { findUnique } } as unknown as Pick<PrismaClient, "run">;
    const publisher = new GraphileJobPublisher({} as Pool, prisma);
    try {
      await publisher.enqueue({ name: "run.continue", payload: { runId: "fixture-run" } });
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: "fixture-run" },
        select: { trigger: true },
      });
      expect(addJob).toHaveBeenCalledWith(task, expect.anything(), expect.anything());
    } finally {
      await publisher.close();
    }
  });
  function publisherWith(addJob: ReturnType<typeof vi.fn>) {
    vi.mocked(makeWorkerUtils).mockResolvedValue({
      addJob,
      release: vi.fn(async () => undefined),
    } as never);
    return new GraphileJobPublisher({} as Pool);
  }

  it("forwards the job's maxAttempts cap to graphile", async () => {
    const addJob = vi.fn(async () => undefined);
    const publisher = publisherWith(addJob);
    await publisher.enqueue(historyCompactJob("thread-1"));
    expect(addJob).toHaveBeenCalledWith(
      "history.compact",
      expect.anything(),
      expect.objectContaining({ maxAttempts: HISTORY_COMPACT_MAX_ATTEMPTS }),
    );
    await publisher.close();
  });

  it("leaves the queue default when the job sets no cap", async () => {
    const addJob = vi.fn(async (..._args: unknown[]) => undefined);
    const publisher = publisherWith(addJob);
    await publisher.enqueue(messagingDeliverJob("run-1"));
    const options = addJob.mock.calls[0]?.[2] as { maxAttempts?: number } | undefined;
    expect(options?.maxAttempts).toBeUndefined();
    await publisher.close();
  });

  type KeyedJob = { attempts: number; maxAttempts: number; runAt: Date; lockedAt?: Date };

  // graphile-worker 0.17.3 add_job: unsafe_dedupe on conflict bumps revision only.
  // replace sets attempts = 0 and run_at = excluded.run_at, or detaches a locked
  // job and inserts a new one.
  function graphileJobs(jobs: Map<string, KeyedJob>) {
    const query = vi.fn(async (_sql: string, params?: readonly unknown[]) => {
      const job = jobs.get(String(params?.[0]));
      return {
        rows: job
          ? [
              {
                attempts: job.attempts,
                max_attempts: job.maxAttempts,
                locked_at: job.lockedAt ?? null,
              },
            ]
          : [],
      };
    });
    const addJob = vi.fn(
      async (
        _name: string,
        _payload: unknown,
        spec: { runAt?: Date; jobKey?: string; maxAttempts?: number; jobKeyMode?: string },
      ) => {
        const key = spec.jobKey;
        if (!key) return;
        const existing = jobs.get(key);
        if (spec.jobKeyMode === "unsafe_dedupe" && existing) return;
        jobs.set(key, {
          attempts: 0,
          maxAttempts: spec.maxAttempts ?? 25,
          runAt: spec.runAt ?? new Date(),
        });
      },
    );
    const withPgClient = vi.fn(
      async (callback: (client: { query: typeof query }) => Promise<unknown>) =>
        callback({ query }),
    );
    return { query, addJob, withPgClient };
  }

  function publisherOver(jobs: Map<string, KeyedJob>) {
    const graphile = graphileJobs(jobs);
    vi.mocked(makeWorkerUtils).mockResolvedValue({
      addJob: graphile.addJob,
      withPgClient: graphile.withPgClient,
      release: vi.fn(async () => undefined),
    } as never);
    return { publisher: new GraphileJobPublisher({} as Pool), ...graphile };
  }

  it("keeps attempts and run_at while a keyed job still has attempts left", async () => {
    const runAt = new Date("2030-01-01T00:00:00.000Z");
    const jobs = new Map([["run:run-1", { attempts: 2, maxAttempts: 25, runAt }]]);
    const { publisher, addJob, query } = publisherOver(jobs);
    const pulledForward = new Date("2030-01-01T00:00:01.000Z");
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "pulled-forward" },
      replaceKey: "run:run-1",
      availableAt: pulledForward,
      keepExisting: true,
    });
    expect(query).toHaveBeenCalledWith(
      "select attempts, max_attempts, locked_at from graphile_worker._private_jobs where key = $1",
      ["run:run-1"],
    );
    expect(addJob).toHaveBeenCalledWith(
      "run.continue",
      expect.anything(),
      expect.objectContaining({
        jobKey: "run:run-1",
        jobKeyMode: "unsafe_dedupe",
        runAt: pulledForward,
      }),
    );
    expect(jobs.get("run:run-1")).toEqual({ attempts: 2, maxAttempts: 25, runAt });
    await publisher.close();
  });

  it("replaces an exhausted job so it is re-enqueued with fresh attempts", async () => {
    const runAt = new Date("2030-01-01T00:00:00.000Z");
    const jobs = new Map([["run:run-1", { attempts: 3, maxAttempts: 3, runAt }]]);
    const { publisher, addJob } = publisherOver(jobs);
    const revivedAt = new Date("2030-01-02T00:00:00.000Z");
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "revived" },
      replaceKey: "run:run-1",
      availableAt: revivedAt,
      keepExisting: true,
    });
    const options = addJob.mock.calls[0]?.[2] as { jobKeyMode?: string } | undefined;
    expect(options?.jobKeyMode).toBeUndefined();
    expect(jobs.get("run:run-1")).toEqual({ attempts: 0, maxAttempts: 25, runAt: revivedAt });
    await publisher.close();
  });

  it("keeps a job locked after replaceLockedBefore", async () => {
    const runAt = new Date("2030-01-01T00:00:00.000Z");
    const lockedAt = new Date("2030-01-01T00:00:01.000Z");
    const jobs = new Map([["run:run-1", { attempts: 1, maxAttempts: 25, runAt, lockedAt }]]);
    const { publisher, addJob } = publisherOver(jobs);
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "retry-pending" },
      replaceKey: "run:run-1",
      availableAt: new Date("2030-01-01T00:00:02.000Z"),
      keepExisting: true,
      replaceLockedBefore: new Date("2030-01-01T00:00:00.000Z"),
    });
    const options = addJob.mock.calls[0]?.[2] as { jobKeyMode?: string } | undefined;
    expect(options?.jobKeyMode).toBe("unsafe_dedupe");
    expect(jobs.get("run:run-1")).toEqual({ attempts: 1, maxAttempts: 25, runAt, lockedAt });
    await publisher.close();
  });

  it("replaces a locked job so a worker that died mid-job cannot hold the key", async () => {
    const runAt = new Date("2030-01-01T00:00:00.000Z");
    const lockedAt = new Date("2030-01-01T00:00:01.000Z");
    const jobs = new Map([["run:run-1", { attempts: 1, maxAttempts: 25, runAt, lockedAt }]]);
    const { publisher, addJob } = publisherOver(jobs);
    const reclaimedAt = new Date("2030-01-01T04:00:00.000Z");
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "reclaimed" },
      replaceKey: "run:run-1",
      availableAt: reclaimedAt,
      keepExisting: true,
      replaceLockedBefore: lockedAt,
    });
    const options = addJob.mock.calls[0]?.[2] as { jobKeyMode?: string } | undefined;
    expect(options?.jobKeyMode).toBeUndefined();
    expect(jobs.get("run:run-1")).toEqual({ attempts: 0, maxAttempts: 25, runAt: reclaimedAt });
    await publisher.close();
  });

  it("enqueues a keepExisting job when no row has that key", async () => {
    const jobs = new Map<string, KeyedJob>();
    const { publisher, addJob } = publisherOver(jobs);
    const runAt = new Date("2030-01-03T00:00:00.000Z");
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "fresh" },
      replaceKey: "run:missing",
      availableAt: runAt,
      keepExisting: true,
    });
    const options = addJob.mock.calls[0]?.[2] as { jobKeyMode?: string } | undefined;
    expect(options?.jobKeyMode).toBeUndefined();
    expect(jobs.get("run:missing")).toEqual({ attempts: 0, maxAttempts: 25, runAt });
    await publisher.close();
  });
});

describe("reserved Graphile workloads", () => {
  afterEach(() => run.mockReset());

  it.each([
    [6, 1],
    [8, 3],
    [10, 5],
    [105, 100],
    [200, 100],
  ])("bounds maintenance for shared pool %s to %s jobs", async (poolMax, maintenance) => {
    for (let i = 0; i < 3; i++) run.mockResolvedValueOnce(mockRunner().runner);
    const pool = { options: { max: poolMax } } as Pool;
    const host = createReservedGraphileJobWorkerHost(pool, { concurrency: 4 });
    try {
      await host.start(handlers());
      const configurations = run.mock.calls.map(([options]) => options);
      expect(configurations.map(({ pgPool }) => pgPool)).toEqual([pool, pool, pool]);
      expect(configurations.map(({ concurrency }) => concurrency)).toEqual([4, 1, maintenance]);
      // Three listeners, reconciliation leadership and an interactive checkout stay outside this budget.
      expect(maintenance + 5).toBeLessThanOrEqual(poolMax);
    } finally {
      await host.stop();
    }
  });

  it("reserves disjoint task lists and stops every runner", async () => {
    const runners = [mockRunner(), mockRunner(), mockRunner()];
    for (const { runner } of runners) run.mockResolvedValueOnce(runner);
    const host = createReservedGraphileJobWorkerHost({ options: { max: 8 } } as Pool, {
      concurrency: 4,
    });
    await host.start(handlers());
    const configurations = run.mock.calls.map(([options]) => options);
    expect(configurations.map(({ concurrency }) => concurrency)).toEqual([4, 1, 3]);
    // The worker's own shutdown hands back runs first; Graphile must not kill the process.
    expect(configurations.map(({ noHandleSignals }) => noHandleSignals)).toEqual([
      true,
      true,
      true,
    ]);
    expect(configurations[2].preset.worker).toEqual({ localQueue: { size: 10 } });
    for (const { preset } of configurations)
      expect(preset.plugins).toContainEqual(
        expect.objectContaining({
          name: "CogineBotReadyQueueSchema",
          worker: {
            middleware: {
              bootstrap: expect.any(Function),
              migrate: expect.any(Function),
            },
          },
        }),
      );
    expect(Object.keys(configurations[0].taskList)).toEqual(["run.interactive"]);
    expect(Object.keys(configurations[1].taskList)).toEqual(["run.continue"]);
    expect(Object.keys(configurations[2].taskList)).not.toContain("run.continue");
    expect(Object.keys(configurations[2].taskList)).not.toContain("run.interactive");
    expect(Object.keys(configurations[2].taskList)).toContain("computer.sleep");
    await host.stop();
    for (const { runner } of runners) expect(runner.stop).toHaveBeenCalled();
  });

  it("stops runners already started if another workload cannot start", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner).mockRejectedValueOnce(tooMany);
    const host = createReservedGraphileJobWorkerHost({ options: { max: 8 } } as Pool);
    await expect(host.start(handlers())).rejects.toBe(tooMany);
    expect(first.runner.stop).toHaveBeenCalled();
  });

  it("does not start another workload after shutdown interrupts startup", async () => {
    const first = mockRunner();
    let release!: (runner: Runner) => void;
    run.mockReturnValueOnce(
      new Promise<Runner>((resolve) => {
        release = resolve;
      }),
    );
    const host = createReservedGraphileJobWorkerHost({ options: { max: 8 } } as Pool);
    const starting = host.start(handlers());
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await host.stop();
    release(first.runner);
    await starting;
    expect(run).toHaveBeenCalledOnce();
    expect(first.runner.stop).toHaveBeenCalledOnce();
  });

  it("dispatches legacy chat jobs after stopping and restarting", async () => {
    for (let i = 0; i < 6; i++) run.mockResolvedValueOnce(mockRunner().runner);
    const host = createReservedGraphileJobWorkerHost({ options: { max: 8 } } as Pool);
    const target = handlers();
    try {
      for (let cycle = 0; cycle < 2; cycle++) {
        await host.start(target);
        const background = run.mock.calls[cycle * 3 + 1]?.[0].taskList;
        await background["run.continue"](wrapJobPayload({ runId: "legacy-chat" }));
        await host.stop();
      }
      expect(target["run.continue"]).toHaveBeenCalledTimes(2);
      expect(target["run.continue"]).toHaveBeenLastCalledWith(
        { runId: "legacy-chat" },
        { onRunStarted: expect.any(Function) },
      );
    } finally {
      await host.stop();
    }
  });
});

describe("process admission across direct and legacy dispatch", () => {
  beforeEach(() => {
    run.mockReset();
    vi.mocked(getHeapStatistics).mockReturnValue({
      used_heap_size: 0,
      external_memory: 0,
      heap_size_limit: 1024 ** 3,
    } as ReturnType<typeof getHeapStatistics>);
    vi.spyOn(process, "availableMemory").mockReturnValue(8 * 1024 ** 3);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  });
  afterEach(() => {
    run.mockReset();
    vi.mocked(process.availableMemory).mockRestore();
    vi.mocked(process.constrainedMemory).mockRestore();
  });

  it.each(["direct", "interactive", "background"] as const)(
    "counts a %s resident before admitting work through another dispatcher",
    async (residentLane) => {
      for (let index = 0; index < 3; index++) run.mockResolvedValueOnce(mockRunner().runner);
      const graphile = createReservedGraphileJobWorkerHost({ options: { max: 8 } } as Pool);
      const realtime = new InMemoryRealtimeFanout();
      const publish = vi.spyOn(realtime, "publish");
      const direct = new RunStarter(realtime);
      const release = deferred();
      const target = handlers();
      const entered: string[] = [];
      target["run.continue"] = async ({ runId }, execution) => {
        entered.push(runId);
        execution!.onRunStarted();
        await release.promise;
      };
      const pending: Promise<void>[] = [];
      const residentId = `${residentLane}-resident`;
      try {
        await graphile.start(target);
        direct.attach(target);
        const [interactive, background, maintenance] = run.mock.calls.map(([options]) => options);
        if (residentLane === "direct") {
          direct.start(residentId);
          await vi.waitFor(() => expect(entered).toEqual([residentId]));
        } else {
          const task = residentLane === "interactive" ? "run.interactive" : "run.continue";
          const runner = residentLane === "interactive" ? interactive : background;
          await runner.taskList[task](wrapJobPayload({ runId: residentId }));
        }
        vi.mocked(process.availableMemory).mockReturnValue(1);
        pending.push(
          interactive.taskList["run.interactive"](
            wrapJobPayload({ runId: "interactive-candidate" }),
          ),
          background.taskList["run.continue"](wrapJobPayload({ runId: "background-candidate" })),
        );
        for (const waiting of pending) void waiting.catch(() => undefined);
        direct.start("direct-candidate");
        await maintenance.taskList["history.compact"](
          wrapJobPayload(historyCompactJob("maintenance-thread").payload),
        );
        expect(target["history.compact"]).toHaveBeenCalledOnce();
        expect(entered).toEqual([residentId]);
        expect(publish).toHaveBeenCalledExactlyOnceWith("runs:ready", "direct-candidate");

        release.resolve();
        await Promise.all(pending);
        expect([...entered].sort()).toEqual(
          [residentId, "interactive-candidate", "background-candidate"].sort(),
        );
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
        await Promise.all([direct.stop(), graphile.stop()]);
        await realtime.close();
      }
    },
  );
});

describe("GraphileJobWorkerHost runner lifecycle", () => {
  beforeEach(() => {
    vi.mocked(getHeapStatistics).mockReturnValue({
      used_heap_size: 0,
      external_memory: 0,
      heap_size_limit: 1024 ** 3,
    } as ReturnType<typeof getHeapStatistics>);
    vi.spyOn(process, "availableMemory").mockReturnValue(8 * 1024 ** 3);
    // Keep the host's real cgroup file cache out of admission.
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  });
  afterEach(() => {
    run.mockReset();
    vi.mocked(process.availableMemory).mockRestore();
    vi.mocked(process.constrainedMemory).mockRestore();
    vi.useRealTimers();
  });

  it("keeps native maintenance deliveries registered outside run dispatch", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool, { workload: "maintenance" });
    try {
      await host.start(handlers());
      const taskList = run.mock.calls[0]![0].taskList;
      expect(Object.keys(taskList).filter((name) => name.startsWith("native."))).toEqual([
        "native.source.poll",
        "native.notion.signal",
        "native.discord.signal",
        "native.slack.signal",
        "native.slack.lifecycle",
      ]);
      expect(taskList["run.continue"]).toBeUndefined();
      expect(taskList["run.interactive"]).toBeUndefined();
    } finally {
      await host.stop();
    }
  });

  it("releases dispatch slots after durable handoff and drains executions at shutdown", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool, { concurrency: 4 });
    const release = deferred();
    const target = handlers();
    let started = 0;
    target["run.continue"] = async (_payload, execution) => {
      started++;
      execution!.onRunStarted();
      await release.promise;
    };
    try {
      await host.start(target);
      const dispatch = run.mock.calls[0]![0].taskList["run.continue"];
      await Promise.all(
        Array.from({ length: 5 }, (_, index) => dispatch({ runId: `run-${index}` })),
      );
      expect(started).toBe(5);
      let stopped = false;
      const stopping = host.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      release.resolve();
      await stopping;
      expect(stopped).toBe(true);
    } finally {
      release.resolve();
      await host.stop();
    }
  });

  it("waits for memory headroom without imposing a resident run count", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool, { concurrency: 1 });
    const releases = [deferred(), deferred(), deferred()];
    const entered: string[] = [];
    const target = handlers();
    target["run.continue"] = async ({ runId }, execution) => {
      entered.push(runId);
      execution!.onRunStarted();
      await releases[Number(runId)]!.promise;
    };
    try {
      await host.start(target);
      const dispatch = run.mock.calls[0]![0].taskList["run.continue"];
      await dispatch({ runId: "0" });
      await dispatch({ runId: "1" });
      vi.mocked(process.availableMemory).mockReturnValue(40 * 1024 ** 2);
      const third = dispatch({ runId: "2" });
      expect(entered).toEqual(["0", "1"]);
      vi.mocked(process.availableMemory).mockReturnValue(64 * 1024 ** 2);
      releases[0]!.resolve();
      await third;
      expect(entered).toEqual(["0", "1", "2"]);
    } finally {
      for (const release of releases) release.resolve();
      await host.stop();
    }
  });

  it("admits many waiting runs without counting external buffers against V8 heap headroom", async () => {
    const host = new RunExecutionHost();
    const release = deferred();
    let entered = 0;
    const execute = async ({ onRunStarted }: { onRunStarted: () => void }) => {
      entered++;
      onRunStarted();
      await release.promise;
    };
    vi.mocked(process.availableMemory).mockReturnValue(64 * 1024 ** 2);
    vi.mocked(getHeapStatistics).mockReturnValue({
      used_heap_size: 16 * 1024 ** 2,
      external_memory: 2 * 1024 ** 3,
      heap_size_limit: 128 * 1024 ** 2,
    } as ReturnType<typeof getHeapStatistics>);
    try {
      for (let index = 0; index < 100; index++) {
        expect(await host.execute(execute, { waitForCapacity: false })).toBe(true);
      }
      expect(entered).toBe(100);
    } finally {
      release.resolve();
      await host.stop();
    }
  });

  it.each(["physical", "heap", "heap_and_physical"])(
    "logs %s pressure once and measures recovery without logging every poll",
    async (reason) => {
      vi.useFakeTimers();
      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      const host = new RunExecutionHost();
      const release = deferred();
      let entered = 0;
      const execute = async ({ onRunStarted }: { onRunStarted: () => void }) => {
        entered++;
        onRunStarted();
        await release.promise;
      };
      try {
        await host.execute(execute);
        vi.mocked(process.availableMemory).mockReturnValue(
          reason.includes("physical") ? 40 * 1024 ** 2 : 8 * 1024 ** 3,
        );
        vi.mocked(getHeapStatistics).mockReturnValue({
          used_heap_size: reason.includes("heap") ? 984 * 1024 ** 2 : 0,
          external_memory: 2 * 1024 ** 3,
          heap_size_limit: 1024 ** 3,
        } as ReturnType<typeof getHeapStatistics>);
        const second = host.execute(execute);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(entered).toBe(1);
        expect(sink.events).toEqual([
          expect.objectContaining({
            message: "run.admission_wait",
            "admission.reason": reason,
            "worker.active_runs": 1,
            "memory.available_bytes": reason.includes("physical") ? 40 * 1024 ** 2 : 8 * 1024 ** 3,
            "memory.heap_available_bytes": reason.includes("heap") ? 40 * 1024 ** 2 : 1024 ** 3,
            "memory.reserve_bytes": 40 * 1024 ** 2,
          }),
        ]);
        vi.mocked(process.availableMemory).mockReturnValue(64 * 1024 ** 2);
        vi.mocked(getHeapStatistics).mockReturnValue({
          used_heap_size: 0,
          external_memory: 2 * 1024 ** 3,
          heap_size_limit: 1024 ** 3,
        } as ReturnType<typeof getHeapStatistics>);
        await vi.advanceTimersByTimeAsync(1_000);
        await second;
        expect(entered).toBe(2);
        expect(sink.events).toHaveLength(2);
        expect(sink.events[1]).toMatchObject({
          message: "run.admission_resumed",
          "admission.reason": reason,
          "run.admission_wait_ms": 3_000,
          "memory.available_bytes": 64 * 1024 ** 2,
        });
      } finally {
        release.resolve();
        await host.stop();
        installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
      }
    },
  );

  it.each(["physical", "heap"])(
    "declines nonwaiting candidates under %s pressure without pinning dispatch or repeating logs",
    async (reason) => {
      vi.useFakeTimers();
      const sink = createTestSink();
      installLogger(createLogger({ service: "test", sinks: [sink] }));
      const host = new RunExecutionHost();
      const release = deferred();
      const resident = async ({ onRunStarted }: { onRunStarted: () => void }) => {
        onRunStarted();
        await release.promise;
      };
      const candidate = vi.fn(resident);
      try {
        expect(await host.execute(resident)).toBe(true);
        vi.mocked(process.availableMemory).mockReturnValue(
          reason === "physical" ? 1 : 8 * 1024 ** 3,
        );
        vi.mocked(getHeapStatistics).mockReturnValue({
          used_heap_size: reason === "heap" ? 984 * 1024 ** 2 : 0,
          external_memory: 0,
          heap_size_limit: 1024 ** 3,
        } as ReturnType<typeof getHeapStatistics>);
        for (let index = 0; index < 8; index++) {
          expect(await host.execute(candidate, { waitForCapacity: false })).toBe(false);
        }
        expect(candidate).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        expect(sink.events).toHaveLength(1);
        expect(sink.events[0]).toMatchObject({
          message: "run.admission_wait",
          "admission.reason": reason,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        vi.mocked(process.availableMemory).mockReturnValue(8 * 1024 ** 3);
        vi.mocked(getHeapStatistics).mockReturnValue({
          used_heap_size: 0,
          external_memory: 0,
          heap_size_limit: 1024 ** 3,
        } as ReturnType<typeof getHeapStatistics>);
        expect(await host.execute(candidate, { waitForCapacity: false })).toBe(true);
        expect(candidate).toHaveBeenCalledOnce();
        expect(sink.events).toHaveLength(2);
        expect(sink.events[1]).toMatchObject({
          message: "run.admission_resumed",
          "run.admission_wait_ms": 5_000,
        });
        vi.mocked(process.availableMemory).mockReturnValue(1);
        expect(await host.execute(candidate, { waitForCapacity: false })).toBe(false);
        expect(sink.events).toHaveLength(3);
        expect(sink.events[2]).toMatchObject({ message: "run.admission_wait" });
      } finally {
        release.resolve();
        await host.stop();
        installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
      }
    },
  );

  it("rejects physical-memory admission waiters and drains resident runs at shutdown", async () => {
    const host = new RunExecutionHost();
    const release = deferred();
    let entered = 0;
    const execute = async ({ onRunStarted }: { onRunStarted: () => void }) => {
      entered++;
      onRunStarted();
      await release.promise;
    };
    try {
      await host.execute(execute);
      vi.mocked(process.availableMemory).mockReturnValue(1);
      const second = host.execute(execute);
      const rejected = expect(second).rejects.toThrow("Worker is stopping");
      let stopped = false;
      const stopping = host.stop().then(() => {
        stopped = true;
      });
      await rejected;
      expect(entered).toBe(1);
      expect(stopped).toBe(false);
      release.resolve();
      await stopping;
      expect(stopped).toBe(true);
    } finally {
      release.resolve();
      await host.stop();
    }
  });

  it("rejects setup failures through the original queue delivery", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool);
    const error = new Error("fixture setup failure");
    const target = handlers();
    target["run.continue"] = async () => {
      throw error;
    };
    try {
      await host.start(target);
      await expect(
        run.mock.calls[0]![0].taskList["run.continue"]({ runId: "setup-failure" }),
      ).rejects.toBe(error);
    } finally {
      await host.stop();
    }
  });

  it("rechecks memory freed by GC while resident agents remain active", async () => {
    vi.useFakeTimers();
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool, { concurrency: 1 });
    const release = deferred();
    let entered = 0;
    const target = handlers();
    target["run.continue"] = async (_payload, execution) => {
      entered++;
      execution!.onRunStarted();
      await release.promise;
    };
    try {
      await host.start(target);
      const dispatch = run.mock.calls[0]![0].taskList["run.continue"];
      await dispatch({ runId: "first" });
      vi.mocked(process.availableMemory).mockReturnValue(40 * 1024 ** 2);
      const second = dispatch({ runId: "second" });
      expect(entered).toBe(1);
      vi.mocked(process.availableMemory).mockReturnValue(64 * 1024 ** 2);
      await vi.advanceTimersByTimeAsync(1_000);
      await second;
      expect(entered).toBe(2);
    } finally {
      release.resolve();
      await host.stop();
    }
  });

  it("observes a failure after handoff, reports it once and drains tracking", async () => {
    run.mockResolvedValueOnce(mockRunner().runner);
    const host = new GraphileJobWorkerHost({} as Pool);
    const lateFailure = deferred();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const target = handlers();
    target["run.continue"] = async (_payload, execution) => {
      execution!.onRunStarted();
      await lateFailure.promise;
    };
    try {
      await host.start(target);
      await run.mock.calls[0]![0].taskList["run.continue"]({ runId: "late-failure" });
      lateFailure.reject(new Error("fixture execution failure"));
      await host.stop();
      expect(sink.events.filter((event) => event.level === "error")).toEqual([
        expect.objectContaining({
          message: "job.completed",
          "run.id": "late-failure",
          "job.outcome": "error",
        }),
      ]);
    } finally {
      lateFailure.resolve();
      await host.stop();
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }
  });

  it("backs off then restarts when runner.promise rejects with 53300", async () => {
    const first = mockRunner();
    const second = mockRunner();
    run.mockResolvedValueOnce(first.runner).mockResolvedValueOnce(second.runner);
    const sleeps: number[] = [];
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await host.start(handlers());
    expect(run).toHaveBeenCalledTimes(1);

    first.rejectLife(tooMany);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(sleeps).toEqual([200]);

    await host.stop();
    expect(second.runner.stop).toHaveBeenCalled();
  });

  it("retries launch with escalating backoff when restart start hits 53300", async () => {
    const first = mockRunner();
    const recovered = mockRunner();
    run
      .mockResolvedValueOnce(first.runner)
      .mockRejectedValueOnce(tooMany)
      .mockResolvedValueOnce(recovered.runner);
    const sleeps: number[] = [];
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await host.start(handlers());
    first.rejectLife(tooMany);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    expect(sleeps).toEqual([200, 400]);

    await host.stop();
    expect(recovered.runner.stop).toHaveBeenCalled();
  });

  it("does not restart when runner.promise rejects for a non-53300 error", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async () => undefined,
    });
    await host.start(handlers());
    const superviseTask = (host as unknown as { superviseTask: Promise<void> }).superviseTask;

    first.rejectLife(new Error("runner exploded"));
    await expect(superviseTask).rejects.toThrow("runner exploded");
    expect(run).toHaveBeenCalledTimes(1);

    await host.stop();
  });

  it("logs when history compaction fails permanently", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: async () => undefined,
    });

    try {
      await host.start(handlers());
      const on = first.runner.events.on as ReturnType<typeof vi.fn>;
      const failed = on.mock.calls.find((call) => call[0] === "job:failed")?.[1] as
        | ((event: {
            job: {
              task_identifier: string;
              payload: unknown;
              attempts: number;
              max_attempts: number;
            };
            error: unknown;
          }) => void)
        | undefined;
      expect(failed).toBeTypeOf("function");
      failed?.({
        job: {
          task_identifier: "history.compact",
          payload: wrapJobPayload({ threadId: "thread-9" }),
          attempts: HISTORY_COMPACT_MAX_ATTEMPTS,
          max_attempts: HISTORY_COMPACT_MAX_ATTEMPTS,
        },
        error: new Error("The operation was aborted due to timeout"),
      });
      failed?.({
        job: {
          task_identifier: "run.continue",
          payload: wrapJobPayload({ runId: "run-1" }),
          attempts: 25,
          max_attempts: 25,
        },
        error: new Error("handler failed"),
      });
    } finally {
      await host.stop();
      installLogger(createLogger({ service: "rakazo-worker", level: "off", sinks: [] }));
    }

    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "error",
        message: "history.compact failed permanently",
        "thread.id": "thread-9",
        "history.compact.reason": "attempts_exhausted",
        "history.compact.retryable": false,
        "job.attempts": HISTORY_COMPACT_MAX_ATTEMPTS,
        "job.max_attempts": HISTORY_COMPACT_MAX_ATTEMPTS,
        error: expect.objectContaining({ message: "The operation was aborted due to timeout" }),
      }),
    ]);
  });

  it("wakes a pending restart delay when stop is called", async () => {
    const first = mockRunner();
    run.mockResolvedValueOnce(first.runner);
    const sleepStarted = deferred();
    const host = new GraphileJobWorkerHost({} as Pool, {
      sleep: () => {
        sleepStarted.resolve();
        return new Promise(() => undefined);
      },
    });
    await host.start(handlers());
    first.rejectLife(tooMany);
    await sleepStarted.promise;

    await host.stop();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
