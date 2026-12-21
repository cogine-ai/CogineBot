import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { pollT3Thread } from "./t3-thread-poll.js";
import {
  DEFAULT_T3_WATCHDOG_POLICY,
  evaluateMidFlightT3Watchdog,
  extractT3WatchdogSnapshot,
  feedT3WatchdogSignal,
  t3WatchdogDedupeKey,
} from "./t3-watchdog.js";

describe("evaluateMidFlightT3Watchdog", () => {
  it("emits a silent_stall alert after >= 10 minutes with no position or updatedAt progress", () => {
    const start = new Date("2026-12-21T10:00:00.000Z");
    const first = evaluateMidFlightT3Watchdog(null, {
      runId: "run-stall-1",
      t3ThreadId: "t3-thread-1",
      title: "Fix build",
      status: "running",
      now: start,
      runStartedAt: start,
      lastPosition: 12,
      lastUpdatedAt: start,
    });
    expect(first.alert).toBeNull();
    expect(first.nextState).not.toBeNull();

    // 9m59s later: still below threshold -> no alert.
    const almost = evaluateMidFlightT3Watchdog(first.nextState, {
      runId: "run-stall-1",
      t3ThreadId: "t3-thread-1",
      title: "Fix build",
      status: "running",
      now: new Date(start.getTime() + DEFAULT_T3_WATCHDOG_POLICY.silentStallMs - 1_000),
      runStartedAt: start,
      lastPosition: 12,
      lastUpdatedAt: start,
    });
    expect(almost.alert).toBeNull();

    // 10m00s later with unchanged position and updatedAt -> silent_stall alert.
    const stalled = evaluateMidFlightT3Watchdog(almost.nextState, {
      runId: "run-stall-1",
      t3ThreadId: "t3-thread-1",
      title: "Fix build",
      status: "running",
      now: new Date(start.getTime() + DEFAULT_T3_WATCHDOG_POLICY.silentStallMs),
      runStartedAt: start,
      lastPosition: 12,
      lastUpdatedAt: start,
    });
    expect(stalled.alert).not.toBeNull();
    expect(stalled.alert?.reason).toBe("silent_stall");
    expect(stalled.alert?.dedupeKey).toBe(t3WatchdogDedupeKey("run-stall-1", "silent_stall"));
    expect(stalled.alert?.summary).toContain("10m");
  });

  it("does not fire a false silent_stall when Turn 2 starts after a long idle gap with stale Turn-1 lastUpdatedAt", () => {
    const turn1At = new Date("2026-12-21T10:00:00.000Z");
    const turn2Start = new Date("2026-12-21T10:30:00.000Z");
    const turn2Poll = new Date("2026-12-21T10:30:05.000Z");

    const prevTurn1 = evaluateMidFlightT3Watchdog(null, {
      runId: "run-turn-1",
      t3ThreadId: "t3-thread-1",
      status: "running",
      now: turn1At,
      runStartedAt: turn1At,
      lastPosition: 5,
      lastUpdatedAt: turn1At,
    }).nextState;

    // With runStartedAt present: baseline anchors to turn2Start (5s elapsed -> no alert).
    const withStart = evaluateMidFlightT3Watchdog(prevTurn1, {
      runId: "run-turn-2",
      t3ThreadId: "t3-thread-1",
      status: "running",
      now: turn2Poll,
      runStartedAt: turn2Start,
      lastPosition: 5,
      lastUpdatedAt: turn1At,
    });
    expect(withStart.alert).toBeNull();

    // Even when runStartedAt is absent: baseline anchors to now (0s elapsed -> no alert).
    const withoutStart = evaluateMidFlightT3Watchdog(prevTurn1, {
      runId: "run-turn-2",
      t3ThreadId: "t3-thread-1",
      status: "running",
      now: turn2Poll,
      runStartedAt: null,
      lastPosition: 5,
      lastUpdatedAt: turn1At,
    });
    expect(withoutStart.alert).toBeNull();
  });

  it("emits a command_loop alert after 4 consecutive identical failed commands with 0 file changes during the streak", () => {
    const now = new Date("2026-12-21T10:05:00.000Z");
    const secret = ["sk", "or", "v1", "0123456789abcdef".repeat(4)].join("-");
    const result = evaluateMidFlightT3Watchdog(null, {
      runId: "run-loop-1",
      t3ThreadId: "t3-thread-2",
      title: "Run tests",
      status: "running",
      now,
      lastPosition: 8,
      lastUpdatedAt: now,
      fileChanges: 0,
      recentCommands: [
        { command: "pnpm install", exitCode: 0 },
        { command: `pnpm test --token ${secret}`, exitCode: 1 },
        { command: `pnpm   test --token ${secret}`, exitCode: 1 },
        { command: `pnpm test --token ${secret}`, exitCode: 1 },
        { command: `pnpm test --token ${secret}`, exitCode: 1 },
      ],
    });

    expect(result.alert).not.toBeNull();
    expect(result.alert?.reason).toBe("command_loop");
    expect(result.alert?.dedupeKey).toBe(t3WatchdogDedupeKey("run-loop-1", "command_loop"));
    expect(result.alert?.metadata.consecutiveFailures).toBe(4);
    expect(result.alert?.summary).not.toContain(secret);
  });

  it("detects a 4x failing command loop even after an earlier file edit, while ignoring prior-turn commands", () => {
    const now = new Date("2026-12-21T12:00:00.000Z");
    // Out-of-order items with Turn-1 commands before user_message, then an edit at step 2
    // followed by 4 consecutive identical failed commands with 0 edits during the failing streak.
    const rawRead = {
      thread: {
        threadId: "t3-loop-after-edit",
        title: "Debug suite",
        status: "running",
        activeRunId: "run-turn-2",
        latestRunId: "run-turn-2",
      },
      items: [
        {
          position: 10,
          type: "user_message",
          createdBy: "user",
          text: "Please fix tests",
          updatedAt: "2026-12-21T11:55:00.000Z",
        },
        {
          position: 11,
          type: "file_edit",
          updatedAt: "2026-12-21T11:56:00.000Z",
        },
        {
          position: 15,
          type: "command_execution",
          command: "pnpm test",
          exitCode: 1,
          status: "failed",
          updatedAt: "2026-12-21T12:00:00.000Z",
        },
        {
          position: 12,
          type: "command_execution",
          command: "pnpm test",
          exitCode: 1,
          status: "failed",
          updatedAt: "2026-12-21T11:57:00.000Z",
        },
        {
          position: 13,
          type: "command_execution",
          command: "pnpm test",
          exitCode: 1,
          status: "failed",
          updatedAt: "2026-12-21T11:58:00.000Z",
        },
        {
          position: 14,
          type: "command_execution",
          command: "pnpm test",
          exitCode: 1,
          status: "failed",
          updatedAt: "2026-12-21T11:59:00.000Z",
        },
      ],
    };

    const snapshot = extractT3WatchdogSnapshot(rawRead, {
      t3ThreadId: "t3-loop-after-edit",
      runId: "run-turn-2",
      status: "running",
      now,
    });
    expect(snapshot).not.toBeNull();
    const evaluated = evaluateMidFlightT3Watchdog(null, snapshot!);
    expect(evaluated.alert?.reason).toBe("command_loop");
    expect(evaluated.alert?.metadata.consecutiveFailures).toBe(4);

    // Cross-turn isolation: 3 failures in Turn 1 + user_message + 1 failure in Turn 2 -> NO loop!
    const crossTurnSnapshot = extractT3WatchdogSnapshot(
      {
        thread: {
          threadId: "t3-cross-turn",
          status: "running",
          activeRunId: "run-turn-2",
          latestRunId: "run-turn-2",
        },
        items: [
          {
            position: 1,
            type: "command_execution",
            command: "pnpm test",
            exitCode: 1,
            status: "failed",
          },
          {
            position: 2,
            type: "command_execution",
            command: "pnpm test",
            exitCode: 1,
            status: "failed",
          },
          {
            position: 3,
            type: "command_execution",
            command: "pnpm test",
            exitCode: 1,
            status: "failed",
          },
          { position: 4, type: "user_message", createdBy: "user", text: "Try another approach" },
          {
            position: 5,
            type: "command_execution",
            command: "pnpm test",
            exitCode: 1,
            status: "failed",
          },
        ],
      },
      {
        t3ThreadId: "t3-cross-turn",
        runId: "run-turn-2",
        status: "running",
        now,
      },
    );
    expect(crossTurnSnapshot?.recentCommands).toHaveLength(1);
    expect(evaluateMidFlightT3Watchdog(null, crossTurnSnapshot!).alert).toBeNull();
  });

  it("does not trigger false alarms during healthy progress, edits between failures, or terminal status", () => {
    const start = new Date("2026-12-21T10:00:00.000Z");

    // 1. Healthy progress across 18 minutes (advancing every 6 minutes) -> 0 alerts.
    let state = evaluateMidFlightT3Watchdog(null, {
      runId: "run-healthy-1",
      t3ThreadId: "t3-thread-3",
      status: "running",
      now: start,
      runStartedAt: start,
      lastPosition: 1,
      lastUpdatedAt: start,
    }).nextState;
    for (let step = 1; step <= 3; step += 1) {
      const tick = new Date(start.getTime() + step * 6 * 60_000);
      const evaluation = evaluateMidFlightT3Watchdog(state, {
        runId: "run-healthy-1",
        t3ThreadId: "t3-thread-3",
        status: "running",
        now: tick,
        runStartedAt: start,
        lastPosition: 1 + step,
        lastUpdatedAt: tick,
      });
      expect(evaluation.alert).toBeNull();
      state = evaluation.nextState;
    }

    // 2. Only 3 identical failed commands -> no alert.
    const threeFailures = evaluateMidFlightT3Watchdog(null, {
      runId: "run-healthy-2",
      t3ThreadId: "t3-thread-3",
      status: "running",
      now: start,
      lastPosition: 5,
      lastUpdatedAt: start,
      fileChanges: 0,
      recentCommands: [
        { command: "pnpm test", exitCode: 1 },
        { command: "pnpm test", exitCode: 1 },
        { command: "pnpm test", exitCode: 1 },
      ],
    });
    expect(threeFailures.alert).toBeNull();

    // 3. 4 identical failed commands with file edits between them -> no alert (actively iterating).
    const iteratingWithEdits = evaluateMidFlightT3Watchdog(null, {
      runId: "run-healthy-3",
      t3ThreadId: "t3-thread-3",
      status: "running",
      now: start,
      lastPosition: 5,
      lastUpdatedAt: start,
      recentCommands: [
        { command: "pnpm test", exitCode: 1, fileChanges: 0 },
        { command: "pnpm test", exitCode: 1, fileChanges: 1 },
        { command: "pnpm test", exitCode: 1, fileChanges: 1 },
        { command: "pnpm test", exitCode: 1, fileChanges: 1 },
      ],
    });
    expect(iteratingWithEdits.alert).toBeNull();

    // 4. Terminal status -> clears state, never fires.
    const terminal = evaluateMidFlightT3Watchdog(state, {
      runId: "run-healthy-1",
      t3ThreadId: "t3-thread-3",
      status: "completed",
      now: new Date(start.getTime() + 60 * 60_000),
      lastPosition: 4,
      lastUpdatedAt: start,
    });
    expect(terminal).toEqual({ nextState: null, alert: null });
  });

  it("never triggers watchdog during pollT3Thread when waiting on human approval or idle", async () => {
    const createMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      t3ThreadBinding: {
        findUnique: vi.fn(async () => ({
          id: "binding-approval-1",
          spaceId: "space-1",
          userId: "user-1",
          botId: "bot-1",
          threadId: "thread-1",
          serverId: "server-1",
          t3ThreadId: "t3-approval-1",
          environmentId: null,
          title: "Needs human approval",
          status: "running",
          runId: "run-approval-1",
          terminalRunId: null,
          pendingKey: "pending:anonymous:1",
          pendingRequestId: null,
          pendingSequence: 1,
          watching: true,
          nextCheckAt: null,
          errorCount: 0,
          wakeKey: null,
          wakeRunId: null,
          wakeAttempts: 0,
          workPoolRunId: null,
          messagePosition: null,
          messageId: null,
          updatedAt: new Date("2026-12-21T10:00:00.000Z"),
        })),
        update: vi.fn(async () => undefined),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot-1" })),
      },
      thread: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      spaceMember: {
        findUnique: vi.fn(async () => ({ id: "sm-1" })),
      },
      task: {
        create: vi.fn(async () => ({ id: "task-1" })),
      },
      run: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "run-1" })),
      },
      botSignal: { createMany },
      $transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma)),
      $queryRaw: vi.fn(async () => []),
    } as unknown as PrismaClient;

    const jobs = { enqueue: vi.fn(async () => undefined) };
    const events = {
      append: vi.fn(async () => ({ seq: 1 })),
      notify: vi.fn(async () => undefined),
    };

    // Case 1: Thread is blocked on a pending human approval request (pendingRequestCount: 1) for >20 minutes.
    await pollT3Thread(
      {
        prisma,
        jobs: jobs as never,
        events: events as never,
        readThread: async () => ({
          ok: true,
          data: {
            thread: {
              threadId: "t3-approval-1",
              title: "Needs human approval",
              status: "running",
              activeRunId: "run-approval-1",
              latestRunId: "run-approval-1",
              pendingRequestCount: 1,
            },
            recentRuns: [
              {
                runId: "run-approval-1",
                status: "running",
                startedAt: "2026-12-21T09:00:00.000Z",
              },
            ],
            items: [
              {
                position: 1,
                type: "assistant_message",
                status: "completed",
                text: "Waiting for approval",
                updatedAt: "2026-12-21T09:05:00.000Z",
              },
            ],
          },
        }),
      },
      "binding-approval-1",
    );

    // Case 2: Thread is idle (activeRunId: null) for >20 minutes.
    await pollT3Thread(
      {
        prisma,
        jobs: jobs as never,
        events: events as never,
        readThread: async () => ({
          ok: true,
          data: {
            thread: {
              threadId: "t3-approval-1",
              title: "Idle thread",
              status: "idle",
              activeRunId: null,
              latestRunId: "run-approval-1",
              pendingRequestCount: 0,
            },
            items: [
              {
                position: 1,
                type: "assistant_message",
                status: "completed",
                text: "Done earlier",
                updatedAt: "2026-12-21T09:05:00.000Z",
              },
            ],
          },
        }),
      },
      "binding-approval-1",
    );

    expect(createMany).not.toHaveBeenCalled();
  });

  it("extracts snapshots from t3_thread_read payloads and feeds deduped bot_signals", async () => {
    const now = new Date("2026-12-21T12:00:00.000Z");
    const rawRead = {
      thread: {
        threadId: "t3-abc",
        title: "Compile worker",
        status: "running",
        activeRunId: "run-99",
        latestRunId: "run-99",
      },
      items: [
        {
          position: 1,
          type: "command_execution",
          command: "pnpm typecheck",
          exitCode: 2,
          status: "failed",
          updatedAt: "2026-12-21T11:57:00.000Z",
        },
        {
          position: 2,
          type: "command_execution",
          command: "pnpm typecheck",
          exitCode: 2,
          status: "failed",
          updatedAt: "2026-12-21T11:58:00.000Z",
        },
        {
          position: 3,
          type: "command_execution",
          command: "pnpm typecheck",
          exitCode: 2,
          status: "failed",
          updatedAt: "2026-12-21T11:59:00.000Z",
        },
        {
          position: 4,
          type: "command_execution",
          command: "pnpm typecheck",
          exitCode: 2,
          status: "failed",
          updatedAt: "2026-12-21T12:00:00.000Z",
        },
      ],
    };

    const snapshot = extractT3WatchdogSnapshot(rawRead, {
      t3ThreadId: "t3-abc",
      runId: "run-99",
      status: "running",
      now,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.lastPosition).toBe(4);
    expect(snapshot?.recentCommands).toHaveLength(4);

    const seen = new Set<string>();
    const prisma = {
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot-1" })),
      },
      botSignal: {
        createMany: vi.fn(
          async ({
            data,
          }: {
            data: Array<{ botId: string; source: string; dedupeKey: string }>;
          }) => {
            let count = 0;
            for (const row of data) {
              const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
              if (!seen.has(key)) {
                seen.add(key);
                count += 1;
              }
            }
            return { count };
          },
        ),
      },
    } as unknown as Pick<PrismaClient, "bot" | "botSignal">;
    const jobs = { enqueue: vi.fn(async () => undefined) };

    const first = await feedT3WatchdogSignal(
      { prisma, jobs },
      { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
      null,
      snapshot!,
    );
    const second = await feedT3WatchdogSignal(
      { prisma, jobs },
      { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
      first.nextState,
      snapshot!,
    );

    expect(first.alert?.reason).toBe("command_loop");
    expect(first.enqueued).toBe(true);
    expect(second.alert?.reason).toBe("command_loop");
    expect(second.enqueued).toBe(false);
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });
});
