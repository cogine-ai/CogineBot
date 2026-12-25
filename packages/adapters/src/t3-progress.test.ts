import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_T3_PROGRESS_POLICY,
  evaluateMidFlightT3Progress,
  extractT3ProgressSnapshot,
  feedT3ProgressSignal,
  t3ProgressDedupeKey,
} from "./t3-progress.js";
import { pollT3Thread } from "./t3-thread-poll.js";

describe("mid-flight T3 progress signals", () => {
  it("emits a milestone_commit signal on completed git commit, redacts secrets, and ignores failed/dry-run/prior-turn commits", () => {
    const start = new Date("2026-12-22T10:00:00.000Z");
    const now = new Date("2026-12-22T10:06:00.000Z");
    const secret = ["sk", "or", "v1", "0123456789abcdef".repeat(4)].join("-");

    const rawRead = {
      thread: {
        threadId: "t3-pulseops-1",
        title: "PulseOps M1-M4",
        status: "running",
        activeRunId: "run-2",
        latestRunId: "run-2",
      },
      recentRuns: [
        {
          runId: "run-2",
          status: "running",
          startedAt: start.toISOString(),
        },
      ],
      items: [
        // Prior turn commit (before latest user_message) must be ignored.
        {
          position: 1,
          type: "command_execution",
          title: 'git commit -m "old turn"',
          status: "completed",
          text: "[main 1111111] old turn",
        },
        {
          position: 2,
          type: "user_message",
          createdBy: "user",
          text: "Build M1 to M4",
        },
        // Dry-run and failed commits must be ignored.
        {
          position: 3,
          type: "command_execution",
          title: 'git commit --dry-run -m "preview"',
          status: "completed",
          text: "Changes to be committed",
        },
        {
          position: 4,
          type: "command_execution",
          title: 'git commit -m "broken"',
          status: "failed",
          exitCode: 1,
          text: "nothing to commit",
        },
        {
          position: 5,
          type: "file_change",
          title: "src/probe.mjs",
          updatedAt: "2026-12-22T10:03:00.000Z",
        },
        {
          position: 6,
          type: "command_execution",
          title: "node --test test/probe.test.mjs",
          status: "completed",
          text: "ok 12/12",
          updatedAt: "2026-12-22T10:04:00.000Z",
        },
        {
          position: 7,
          type: "command_execution",
          title: `git commit -m "feat: M1 probe engine ${secret}"`,
          status: "completed",
          text: `[main 7e0d4b8] feat: M1 probe engine ${secret}\n 5 files changed, 420 insertions(+)`,
          updatedAt: "2026-12-22T10:05:00.000Z",
        },
      ],
    };

    const snapshot = extractT3ProgressSnapshot(rawRead, {
      t3ThreadId: "t3-pulseops-1",
      environmentId: "env-1",
      serverId: "ct30123456789abcdef0123456789abcd",
      runId: "run-2",
      status: "running",
      now,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.commits).toHaveLength(1);
    expect(snapshot?.commits[0]?.position).toBe(7);
    expect(snapshot?.commits[0]?.commitLine).toContain("[main 7e0d4b8]");
    expect(snapshot?.commits[0]?.commitLine).not.toContain(secret);
    expect(snapshot?.completedTestCommands).toHaveLength(1);

    const evaluated = evaluateMidFlightT3Progress(null, snapshot!);
    expect(evaluated.signal).not.toBeNull();
    expect(evaluated.signal?.reason).toBe("milestone_commit");
    expect(evaluated.signal?.dedupeKey).toBe(t3ProgressDedupeKey("run-2", "commit", 7));
    expect(evaluated.signal?.summary).toContain("[main 7e0d4b8]");
    expect(evaluated.signal?.summary).toContain("node --test test/probe.test.mjs");
    expect(evaluated.signal?.summary).not.toContain(secret);
    expect(evaluated.signal?.metadata).toMatchObject({
      reason: "milestone_commit",
      runId: "run-2",
      t3ThreadId: "t3-pulseops-1",
      environmentId: "env-1",
      newCommits: 1,
      totalReportedCommits: 1,
    });
  });

  it("coalesces commits during cooldown across sliding windows and emits once cooldown expires", () => {
    const t0 = new Date("2026-12-22T10:00:00.000Z");
    const first = evaluateMidFlightT3Progress(null, {
      runId: "run-coal",
      t3ThreadId: "t3-coal",
      title: "PulseOps",
      status: "running",
      now: t0,
      runStartedAt: t0,
      lastPosition: 10,
      lastUpdatedAt: t0,
      commits: [
        {
          position: 10,
          command: "git commit -m M1",
          commitLine: "[main a111111] M1",
          updatedAt: t0,
        },
      ],
      assistantMessages: [],
      completedTestCommands: [],
      fileChangePositions: [8, 9],
      recentFiles: ["src/a.ts"],
      completedCommandPositions: [10],
    });
    expect(first.signal?.reason).toBe("milestone_commit");

    // 1 minute later (inside 3m cooldown): a second commit lands at pos 15.
    const t1 = new Date(t0.getTime() + 60_000);
    const duringCooldown = evaluateMidFlightT3Progress(first.nextState, {
      runId: "run-coal",
      t3ThreadId: "t3-coal",
      title: "PulseOps",
      status: "running",
      now: t1,
      runStartedAt: t0,
      lastPosition: 16,
      lastUpdatedAt: t1,
      commits: [
        {
          position: 10,
          command: "git commit -m M1",
          commitLine: "[main a111111] M1",
          updatedAt: t0,
        },
        {
          position: 15,
          command: "git commit -m M2",
          commitLine: "[main b222222] M2",
          updatedAt: t1,
        },
      ],
      assistantMessages: [],
      completedTestCommands: [],
      fileChangePositions: [12, 13, 14],
      recentFiles: ["src/b.ts"],
      completedCommandPositions: [15],
    });
    expect(duringCooldown.signal).toBeNull();
    expect(duringCooldown.nextState?.pendingCommits).toHaveLength(1);

    // 3m05s after first report: activity window has slid past pos 15 (only pos 40..45 visible).
    // The accumulated commit at pos 15 must NOT be lost!
    const t2 = new Date(t0.getTime() + DEFAULT_T3_PROGRESS_POLICY.milestoneCooldownMs + 5_000);
    const afterCooldown = evaluateMidFlightT3Progress(duringCooldown.nextState, {
      runId: "run-coal",
      t3ThreadId: "t3-coal",
      title: "PulseOps",
      status: "running",
      now: t2,
      runStartedAt: t0,
      lastPosition: 45,
      lastUpdatedAt: t2,
      commits: [],
      assistantMessages: [],
      completedTestCommands: [],
      fileChangePositions: [41, 42],
      recentFiles: ["src/c.ts"],
      completedCommandPositions: [44],
    });
    expect(afterCooldown.signal?.reason).toBe("milestone_commit");
    expect(afterCooldown.signal?.dedupeKey).toBe(t3ProgressDedupeKey("run-coal", "commit", 15));
    expect(afterCooldown.signal?.summary).toContain("[main b222222] M2");
    expect(afterCooldown.signal?.metadata.fileChangesSinceLastReport).toBe(5);
    expect(afterCooldown.nextState?.pendingCommits).toHaveLength(0);
  });

  it("stays silent by default during long compilations without commits, and supports opt-in periodic_progress", () => {
    const start = new Date("2026-12-22T10:00:00.000Z");

    // 12 minutes of active Rust compilation + commentary messages without git commits -> silent by default!
    const defaultCompile = evaluateMidFlightT3Progress(null, {
      runId: "run-compile",
      t3ThreadId: "t3-compile",
      title: "Workspace CI diagnosis",
      status: "running",
      now: new Date(start.getTime() + 12 * 60_000),
      runStartedAt: start,
      lastPosition: 14,
      lastUpdatedAt: new Date(start.getTime() + 12 * 60_000),
      commits: [],
      assistantMessages: [
        { position: 9, excerpt: "Checking Rust 1.100.0 clippy diagnostics now", updatedAt: null },
      ],
      completedTestCommands: [
        { position: 12, command: "cargo test", excerpt: "18 passed", updatedAt: null },
      ],
      fileChangePositions: [3, 4, 11],
      recentFiles: ["src/lib.rs", "tests/cli_csv.rs"],
      completedCommandPositions: [12],
    });
    expect(defaultCompile.signal).toBeNull();

    // 5 minutes with 4 file edits (opt-in periodic) -> below 10m interval, no signal yet.
    const optInPeriodic = { emitPeriodicCheckpoints: true };
    const tick1 = evaluateMidFlightT3Progress(
      null,
      {
        runId: "run-periodic",
        t3ThreadId: "t3-periodic",
        title: "Refactor engine",
        status: "running",
        now: new Date(start.getTime() + 5 * 60_000),
        runStartedAt: start,
        lastPosition: 10,
        lastUpdatedAt: new Date(start.getTime() + 5 * 60_000),
        commits: [],
        assistantMessages: [],
        completedTestCommands: [],
        fileChangePositions: [3, 4],
        recentFiles: ["src/a.ts", "src/b.ts"],
        completedCommandPositions: [],
      },
      optInPeriodic,
    );
    expect(tick1.signal).toBeNull();

    // 10m00s with only 2 total edits and 0 tests -> below threshold (3), stays silent.
    const trivial = evaluateMidFlightT3Progress(
      tick1.nextState,
      {
        runId: "run-periodic",
        t3ThreadId: "t3-periodic",
        title: "Refactor engine",
        status: "running",
        now: new Date(start.getTime() + DEFAULT_T3_PROGRESS_POLICY.periodicIntervalMs),
        runStartedAt: start,
        lastPosition: 10,
        lastUpdatedAt: new Date(start.getTime() + 5 * 60_000),
        commits: [],
        assistantMessages: [],
        completedTestCommands: [],
        fileChangePositions: [3, 4],
        recentFiles: ["src/a.ts", "src/b.ts"],
        completedCommandPositions: [],
      },
      optInPeriodic,
    );
    expect(trivial.signal).toBeNull();

    // 1 more file edit + passing test at 10m30s -> emits periodic_progress when opted in.
    const checkpoint = evaluateMidFlightT3Progress(
      trivial.nextState,
      {
        runId: "run-periodic",
        t3ThreadId: "t3-periodic",
        title: "Refactor engine",
        status: "running",
        now: new Date(start.getTime() + DEFAULT_T3_PROGRESS_POLICY.periodicIntervalMs + 30_000),
        runStartedAt: start,
        lastPosition: 12,
        lastUpdatedAt: new Date(start.getTime() + 10 * 60_000 + 25_000),
        commits: [],
        assistantMessages: [],
        completedTestCommands: [
          { position: 12, command: "pnpm test", excerpt: "40 passed", updatedAt: null },
        ],
        fileChangePositions: [11],
        recentFiles: ["src/c.ts"],
        completedCommandPositions: [12],
      },
      optInPeriodic,
    );
    expect(checkpoint.signal?.reason).toBe("periodic_progress");
    expect(checkpoint.signal?.summary).toContain("3 file edits");
    expect(checkpoint.signal?.summary).toContain("pnpm test");

    // Terminal status clears state.
    const done = evaluateMidFlightT3Progress(
      checkpoint.nextState,
      {
        runId: "run-periodic",
        t3ThreadId: "t3-periodic",
        status: "completed",
        now: new Date(start.getTime() + 15 * 60_000),
        lastPosition: 13,
        lastUpdatedAt: null,
        commits: [],
        assistantMessages: [],
        completedTestCommands: [],
        fileChangePositions: [],
        recentFiles: [],
        completedCommandPositions: [],
      },
      optInPeriodic,
    );
    expect(done).toEqual({ nextState: null, signal: null });
  });

  it("wires into pollT3Thread with zero extra MCP calls and skips work-pool bindings", async () => {
    const enqueuedRows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const makePrisma = (workPoolRunId: string | null) =>
      ({
        t3ThreadBinding: {
          findUnique: vi.fn(async () => ({
            id: workPoolRunId ? "binding-wp-1" : "binding-prog-1",
            spaceId: "space-1",
            userId: "user-1",
            botId: "bot-1",
            threadId: "thread-1",
            serverId: "ct30123456789abcdef0123456789abcd",
            t3ThreadId: workPoolRunId ? "t3-wp-1" : "t3-prog-1",
            environmentId: null,
            title: "PulseOps",
            status: "running",
            runId: "run-live-1",
            terminalRunId: null,
            pendingKey: null,
            pendingRequestId: null,
            pendingSequence: 0,
            watching: true,
            nextCheckAt: null,
            errorCount: 0,
            wakeKey: null,
            wakeRunId: null,
            wakeAttempts: 0,
            workPoolRunId,
            messagePosition: null,
            messageId: null,
            updatedAt: new Date("2026-12-22T10:00:00.000Z"),
          })),
          update: vi.fn(async () => undefined),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        bot: { findFirst: vi.fn(async () => ({ id: "bot-1" })) },
        thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
        spaceMember: { findUnique: vi.fn(async () => ({ id: "sm-1" })) },
        task: { create: vi.fn(async () => ({ id: "task-1" })) },
        run: {
          findUnique: vi.fn(async () => null),
          create: vi.fn(async () => ({ id: "run-1" })),
        },
        botSignal: {
          createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
            let count = 0;
            for (const row of data) {
              const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
              if (!seen.has(key)) {
                seen.add(key);
                enqueuedRows.push(row);
                count += 1;
              }
            }
            return { count };
          }),
        },
        $transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) =>
          fn(makePrisma(workPoolRunId)),
        ),
        $queryRaw: vi.fn(async () => []),
      }) as unknown as PrismaClient;

    const jobs = { enqueue: vi.fn(async () => undefined) };
    const events = {
      append: vi.fn(async () => ({ seq: 1 })),
      notify: vi.fn(async () => undefined),
    };

    const readCalls: Array<unknown> = [];
    const readThread = vi.fn(async (_binding: unknown, page?: unknown) => {
      readCalls.push(page ?? "summary");
      return {
        ok: true as const,
        data: {
          thread: {
            threadId: "t3-prog-1",
            title: "PulseOps",
            status: "running",
            activeRunId: "run-live-1",
            latestRunId: "run-live-1",
            pendingRequestCount: 0,
          },
          recentRuns: [
            { runId: "run-live-1", status: "running", startedAt: new Date().toISOString() },
          ],
          items: [
            { position: 1, type: "user_message", createdBy: "user", text: "Build M1" },
            { position: 2, type: "file_change", title: "src/app.mjs" },
            {
              position: 3,
              type: "command_execution",
              title: 'git commit -m "feat: M1"',
              status: "completed",
              text: "[main c333333] feat: M1",
            },
          ],
          hasMore: false,
        },
      };
    });

    // 1. Personal owner binding: emits 1 deduped progress signal using only the existing 2 reads (summary + activity).
    await pollT3Thread(
      {
        prisma: makePrisma(null),
        jobs: jobs as never,
        events: events as never,
        readThread,
      },
      "binding-prog-1",
    );
    expect(readCalls).toHaveLength(2);
    expect(enqueuedRows).toHaveLength(1);
    expect(enqueuedRows[0]).toMatchObject({
      source: "t3",
      trusted: false,
      dedupeKey: t3ProgressDedupeKey("run-live-1", "commit", 3),
    });

    // 2. Work-pool binding: never emits a progress signal into the owner's signal pool.
    enqueuedRows.length = 0;
    await pollT3Thread(
      {
        prisma: makePrisma("wp-run-1"),
        jobs: jobs as never,
        events: events as never,
        readThread,
      },
      "binding-wp-1",
    );
    expect(enqueuedRows).toHaveLength(0);
  });

  it("deduplicates repeated feedT3ProgressSignal calls cleanly", async () => {
    const now = new Date("2026-12-22T10:10:00.000Z");
    const seen = new Set<string>();
    const prisma = {
      bot: { findFirst: vi.fn(async () => ({ id: "bot-1" })) },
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

    const snapshot = {
      runId: "run-dedupe",
      t3ThreadId: "t3-dedupe",
      title: "Dedupe test",
      status: "running",
      now,
      runStartedAt: new Date("2026-12-22T10:05:00.000Z"),
      lastPosition: 5,
      lastUpdatedAt: now,
      commits: [
        {
          position: 5,
          command: "git commit -m ok",
          commitLine: "[main d444444] ok",
          updatedAt: now,
        },
      ],
      assistantMessages: [],
      completedTestCommands: [],
      fileChangePositions: [4],
      recentFiles: ["src/index.ts"],
      completedCommandPositions: [5],
    };

    const first = await feedT3ProgressSignal(
      { prisma, jobs },
      { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
      null,
      snapshot,
    );
    // Simulate a worker restart (prev = null) seeing the exact same commit position.
    const restartDuplicate = await feedT3ProgressSignal(
      { prisma, jobs },
      { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
      null,
      snapshot,
    );

    expect(first.enqueued).toBe(true);
    expect(restartDuplicate.enqueued).toBe(false);
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("ignores echo git commit, skips terminal activity reads, and preserves out-of-order completions", () => {
    const t0 = new Date("2026-12-22T10:00:00.000Z");

    // 1. `echo 'git commit -m fake'` is not a real git commit command.
    const echoSnap = extractT3ProgressSnapshot(
      {
        thread: {
          threadId: "t3-echo",
          status: "running",
          activeRunId: "run-echo",
          latestRunId: "run-echo",
        },
        items: [
          {
            position: 1,
            type: "command_execution",
            title: "echo 'git commit -m fake'",
            status: "completed",
            text: "git commit -m fake",
          },
        ],
      },
      { t3ThreadId: "t3-echo", runId: "run-echo", status: "running", now: t0 },
    );
    expect(echoSnap?.commits).toHaveLength(0);

    // 2. Activity payload showing a terminal run returns null even if summary fallback said "running".
    const terminalSnap = extractT3ProgressSnapshot(
      {
        thread: {
          threadId: "t3-done",
          status: "idle",
          activeRunId: null,
          latestRunId: "run-done",
        },
        recentRuns: [{ runId: "run-done", status: "completed" }],
        items: [
          {
            position: 1,
            type: "command_execution",
            title: 'git commit -m "done"',
            status: "completed",
            text: "[main e555555] done",
          },
        ],
      },
      { t3ThreadId: "t3-done", runId: "run-done", status: "running", now: t0 },
    );
    expect(terminalSnap).toBeNull();

    // 3. Running commit at pos 5 while assistant_message at pos 6 completes first:
    // reporting pos 6 (when commentary updates are opted in) must NOT drop pos 5 when it finishes after cooldown.
    const step1 = evaluateMidFlightT3Progress(
      null,
      {
        runId: "run-ooo",
        t3ThreadId: "t3-ooo",
        title: "Out of order",
        status: "running",
        now: new Date(t0.getTime() + 2 * 60_000),
        runStartedAt: t0,
        lastPosition: 6,
        lastUpdatedAt: new Date(t0.getTime() + 2 * 60_000),
        commits: [],
        assistantMessages: [{ position: 6, excerpt: "Finishing commit now", updatedAt: null }],
        completedTestCommands: [],
        fileChangePositions: [4],
        recentFiles: ["src/x.ts"],
        completedCommandPositions: [],
      },
      { emitCommentaryUpdates: true },
    );
    expect(step1.signal?.reason).toBe("milestone_message");

    // 3m05s later, pos 5 completes (below pos 6) -> still detected and reported!
    const step2 = evaluateMidFlightT3Progress(step1.nextState, {
      runId: "run-ooo",
      t3ThreadId: "t3-ooo",
      title: "Out of order",
      status: "running",
      now: new Date(t0.getTime() + 6 * 60_000),
      runStartedAt: t0,
      lastPosition: 6,
      lastUpdatedAt: new Date(t0.getTime() + 6 * 60_000),
      commits: [
        {
          position: 5,
          command: 'git commit -m "feat: real"',
          commitLine: "[main f666666] feat: real",
          updatedAt: null,
        },
      ],
      assistantMessages: [{ position: 6, excerpt: "Finishing commit now", updatedAt: null }],
      completedTestCommands: [],
      fileChangePositions: [4],
      recentFiles: ["src/x.ts"],
      completedCommandPositions: [5],
    });
    expect(step2.signal?.reason).toBe("milestone_commit");
    expect(step2.signal?.dedupeKey).toBe(t3ProgressDedupeKey("run-ooo", "commit", 5));
    expect(step2.signal?.metadata.commandsSinceLastReport).toBe(1);
  });

  it("extracts commands and file changes from real opencode activity items where title is null and text starts with '$ '", () => {
    const now = new Date("2026-12-22T06:50:00.000Z");
    const rawRead = {
      thread: {
        threadId: "mcp:bcd0ec73-6ce8-45f3-8cbd-1540b1fa8e62",
        title: "PulseOps M5->M6",
        status: "running",
        activeRunId: "run:thread:mcp%3Abcd0ec73-6ce8-45f3-8cbd-1540b1fa8e62:ordinal:4",
        latestRunId: "run:thread:mcp%3Abcd0ec73-6ce8-45f3-8cbd-1540b1fa8e62:ordinal:4",
      },
      items: [
        {
          position: 98,
          type: "file_change",
          status: "completed",
          title: null,
          text: "/home/rakazo/.rakazo-t3/scratch/pulseops/src/reports.js",
          updatedAt: "2026-12-22T06:48:00.000Z",
        },
        {
          position: 109,
          type: "command_execution",
          status: "completed",
          title: null,
          text: "$ npm test 2>&1 | tail -10; git status --short\n1..78\n# tests 78\n# pass 78\n# fail 0\n",
          updatedAt: "2026-12-22T06:49:51.518Z",
        },
        {
          position: 110,
          type: "command_execution",
          status: "completed",
          title: null,
          text: '$ git add src/reports.js test/reports.test.js && git commit -m "feat(m5): add SLA report API and CSV export" && git log --oneline -3\n[main e97e08d] feat(m5): add SLA report API and CSV export\n 6 files changed, 935 insertions(+), 5 deletions(-)\n',
          updatedAt: "2026-12-22T06:49:54.046Z",
        },
      ],
    };

    const snapshot = extractT3ProgressSnapshot(rawRead, {
      t3ThreadId: "mcp:bcd0ec73-6ce8-45f3-8cbd-1540b1fa8e62",
      runId: "run:thread:mcp%3Abcd0ec73-6ce8-45f3-8cbd-1540b1fa8e62:ordinal:4",
      status: "running",
      now,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.recentFiles).toEqual([
      "/home/rakazo/.rakazo-t3/scratch/pulseops/src/reports.js",
    ]);
    expect(snapshot?.completedTestCommands).toHaveLength(1);
    expect(snapshot?.completedTestCommands[0]?.command).toContain("npm test");
    expect(snapshot?.commits).toHaveLength(1);
    expect(snapshot?.commits[0]?.position).toBe(110);
    expect(snapshot?.commits[0]?.commitLine).toBe(
      "[main e97e08d] feat(m5): add SLA report API and CSV export",
    );

    const evaluated = evaluateMidFlightT3Progress(null, snapshot!);
    expect(evaluated.signal?.reason).toBe("milestone_commit");
    expect(evaluated.signal?.summary).toContain(
      "[main e97e08d] feat(m5): add SLA report API and CSV export",
    );
    expect(evaluated.signal?.summary).toContain("npm test");
  });

  it("paginates through long (>6 page) activity timelines in pollT3Thread and still emits mid-flight commit signals", async () => {
    const enqueuedRows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const makePrisma = () =>
      ({
        t3ThreadBinding: {
          findUnique: vi.fn(async () => ({
            id: "binding-long-1",
            spaceId: "space-1",
            userId: "user-1",
            botId: "bot-1",
            threadId: "thread-1",
            serverId: "ct30123456789abcdef0123456789abcd",
            t3ThreadId: "t3-long-1",
            environmentId: null,
            title: "PulseOps Long",
            status: "running",
            runId: "run-long-1",
            terminalRunId: null,
            pendingKey: null,
            pendingRequestId: null,
            pendingSequence: 0,
            watching: true,
            nextCheckAt: null,
            errorCount: 0,
            wakeKey: null,
            wakeRunId: null,
            wakeAttempts: 0,
            workPoolRunId: null,
            messagePosition: null,
            messageId: null,
            updatedAt: new Date("2026-12-22T10:00:00.000Z"),
          })),
          update: vi.fn(async () => undefined),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        bot: { findFirst: vi.fn(async () => ({ id: "bot-1" })) },
        thread: { updateMany: vi.fn(async () => ({ count: 1 })) },
        spaceMember: { findUnique: vi.fn(async () => ({ id: "sm-1" })) },
        task: { create: vi.fn(async () => ({ id: "task-1" })) },
        run: {
          findUnique: vi.fn(async () => null),
          create: vi.fn(async () => ({ id: "run-1" })),
        },
        botSignal: {
          createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
            let count = 0;
            for (const row of data) {
              const key = `${row.botId}:${row.source}:${row.dedupeKey}`;
              if (!seen.has(key)) {
                seen.add(key);
                enqueuedRows.push(row);
                count += 1;
              }
            }
            return { count };
          }),
        },
        $transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn(makePrisma())),
        $queryRaw: vi.fn(async () => []),
      }) as unknown as PrismaClient;

    // 220 activity items (~8 pages of 30 items each), with a git commit at position 215.
    const allItems = Array.from({ length: 220 }, (_, i) => {
      const pos = i + 1;
      if (pos === 215) {
        return {
          position: pos,
          type: "command_execution",
          status: "completed",
          title: null,
          text: '$ git commit -m "feat(m5): long run commit"\n[main 999aaaa] feat(m5): long run commit\n',
        };
      }
      return {
        position: pos,
        type: "file_change",
        status: "completed",
        title: null,
        text: `src/file-${pos}.js`,
      };
    });

    const readThread = vi.fn(async (_binding: unknown, page?: { afterPosition?: number }) => {
      if (!page) {
        return {
          ok: true as const,
          data: {
            thread: {
              threadId: "t3-long-1",
              title: "PulseOps Long",
              status: "running",
              activeRunId: "run-long-1",
              latestRunId: "run-long-1",
              pendingRequestCount: 0,
            },
            recentRuns: [
              { runId: "run-long-1", status: "running", startedAt: new Date().toISOString() },
            ],
            items: [{ position: 1, type: "user_message", createdBy: "agent", status: "completed" }],
          },
        };
      }
      const after = page.afterPosition ?? 0;
      const slice = allItems.filter((item) => item.position > after).slice(0, 30);
      const hasMore = slice.length > 0 && slice[slice.length - 1]!.position < 220;
      return {
        ok: true as const,
        data: {
          thread: {
            threadId: "t3-long-1",
            title: "PulseOps Long",
            status: "running",
            activeRunId: "run-long-1",
            latestRunId: "run-long-1",
            pendingRequestCount: 0,
          },
          recentRuns: [
            { runId: "run-long-1", status: "running", startedAt: new Date().toISOString() },
          ],
          items: slice,
          hasMore,
        },
      };
    });

    await pollT3Thread(
      {
        prisma: makePrisma(),
        jobs: { enqueue: vi.fn(async () => undefined) } as never,
        events: {
          append: vi.fn(async () => ({ seq: 1 })),
          notify: vi.fn(async () => undefined),
        } as never,
        readThread,
      },
      "binding-long-1",
    );

    expect(enqueuedRows).toHaveLength(1);
    expect(enqueuedRows[0]).toMatchObject({
      source: "t3",
      dedupeKey: t3ProgressDedupeKey("run-long-1", "commit", 215),
    });
  });
});
