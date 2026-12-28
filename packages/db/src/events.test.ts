import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { encodeLoginSecret } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, THREAD_HIDDEN_RUN_TRIGGERS } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import {
  answerRunInput,
  answerWaitingRunWithTextInTransaction,
  appendEvent,
  appendEventInTransaction,
  bindWaitingTakeoverControl,
  claimSteering,
  clearThread,
  completedRunBlocks,
  createPendingSteeringRun,
  createThreadEvents,
  finalizeComputerControlRelease,
  finalizeRun,
  followThreadEvents,
  pauseRunForInput,
  pauseRunForTakeover,
  sendUserMessage,
  settleReleasedTakeoverCards,
} from "./events.js";
import { RunHistoryWriteError } from "./messages.js";
import { IsolationError } from "./scope.js";

class TestFanout implements RealtimeFanout {
  subscriber: ((payload: string) => void) | undefined;
  unsubscribed = false;

  describe() {
    return {
      id: "test",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { distributed: false, push: true },
    };
  }

  async publish(_topic: string, payload: string) {
    this.subscriber?.(payload);
  }

  async subscribe(_topic: string, subscriber: (payload: string) => void) {
    this.subscriber = subscriber;
    return async () => {
      this.unsubscribed = true;
      this.subscriber = undefined;
    };
  }

  async close() {}
}

function event(seq: number) {
  return {
    id: `event-${seq}`,
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    seq,
    type: "run.started",
    payload: {},
    runId: null,
    createdAt: new Date("2026-08-15T12:00:00.000Z"),
  };
}

describe("finalizeRun", () => {
  it("stamps the final steps block with wall-clock run duration", () => {
    const blocks = [
      { kind: "steps" as const, steps: [{ label: "Read file", count: 1 }] },
      { kind: "text" as const, text: "Then I checked it." },
      { kind: "steps" as const, steps: [{ label: "Run tests", count: 1 }] },
    ];

    expect(
      completedRunBlocks(
        blocks,
        new Date("2026-09-01T12:00:00.000Z"),
        new Date("2026-09-01T12:01:43.000Z"),
      ),
    ).toEqual([blocks[0], blocks[1], { ...blocks[2], durationMs: 103_000 }]);
    expect(completedRunBlocks(blocks, null, new Date())).toBe(blocks);
  });

  it("retries a transaction conflict without duplicating the terminal event or notification", async () => {
    const conflict = Object.assign(new Error("serialization conflict"), { code: "P2034" });
    const createEvent = vi.fn(async () => ({ threadId: "thread-1", seq: 0 }));
    const tx = {
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findUnique: vi.fn(async () => ({ status: "running", userId: "user-1" })),
        findUniqueOrThrow: vi.fn(async () => ({ sourceMessage: null })),
        findFirst: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      attempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      task: { updateMany: vi.fn(async () => ({ count: 1 })) },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
      event: { create: createEvent, deleteMany: vi.fn(async () => ({ count: 0 })) },
      steeringMessage: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      bot: { update: vi.fn(async () => ({})) },
    };
    const transaction = vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockImplementation(async (operation: (client: typeof tx) => unknown) => operation(tx));
    const publish = vi.fn(async () => undefined);

    await expect(
      finalizeRun(
        { $transaction: transaction } as unknown as PrismaClient,
        {
          spaceId: "space-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          taskId: "task-1",
          attemptId: "attempt-1",
          leaseOwner: "worker-1",
          leaseFence: 1,
          outcome: "failed",
          error: "failed",
        },
        { publish } as never,
      ),
    ).resolves.toEqual({ continuationRunId: null });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(createEvent).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it("resumes a held messaging inbound as a messaging run", async () => {
    const tx = {
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findUnique: vi.fn(async () => ({ status: "running", startedAt: null, userId: "user-1" })),
        findUniqueOrThrow: vi.fn(async () => ({ sourceMessage: null })),
        findFirst: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async () => ({ id: "run-reply" })),
      },
      attempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      task: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async () => ({ id: "task-reply" })),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
      event: {
        create: vi.fn(async () => ({ threadId: "thread-1", seq: 0 })),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      steeringMessage: {
        findMany: vi.fn(async () => [
          {
            id: "steer-1",
            userId: "user-1",
            originTrigger: "messaging",
            message: {
              id: "message-slack",
              seq: 4,
              blocks: [{ kind: "text", text: "Check the inbox" }],
            },
          },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      bot: { update: vi.fn(async () => ({})) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeRun(prisma, {
        spaceId: "space-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "intro-run",
        taskId: "intro-task",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 1,
        outcome: "failed",
        error: "intro failed",
      }),
    ).resolves.toEqual({ continuationRunId: "run-reply" });

    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        trigger: "messaging",
        sourceMessageId: "message-slack",
        status: "queued",
      }),
    });
  });

  it.each([
    ["same connection", "credential-a", true],
    ["different connections", "credential-b", false],
  ])(
    "compares connection identity before pinning a continuation: %s",
    async (_, secondId, pinned) => {
      const tx = {
        externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
        secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
        $queryRaw: vi.fn(async () => []),
        run: {
          findUnique: vi.fn(async () => ({ status: "running", startedAt: null, userId: "user-1" })),
          findUniqueOrThrow: vi.fn(async () => ({ sourceMessage: null })),
          findFirst: vi.fn(async () => null),
          updateMany: vi.fn(async () => ({ count: 1 })),
          create: vi.fn(async () => ({ id: "run-reply" })),
        },
        attempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
        task: {
          updateMany: vi.fn(async () => ({ count: 1 })),
          create: vi.fn(async () => ({ id: "task-reply" })),
        },
        thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
        event: {
          create: vi.fn(async () => ({ threadId: "thread-1", seq: 0 })),
          deleteMany: vi.fn(async () => ({ count: 0 })),
        },
        steeringMessage: {
          findMany: vi.fn(async () => [
            {
              id: "steer-1",
              userId: "user-1",
              originTrigger: null,
              modelProvider: "openai-compatible",
              modelId: "private-model",
              modelCredentialId: "credential-a",
              thinkingLevel: "low",
              message: {
                id: "message-hook",
                seq: 4,
                blocks: [{ kind: "text", text: "Run the routine" }],
              },
            },
            {
              id: "steer-2",
              userId: "user-1",
              originTrigger: null,
              modelProvider: "openai-compatible",
              modelId: "private-model",
              modelCredentialId: secondId,
              thinkingLevel: "low",
              message: {
                id: "message-hook-2",
                seq: 5,
                blocks: [{ kind: "text", text: "Check the result too" }],
              },
            },
          ]),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        bot: { update: vi.fn(async () => ({})) },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await finalizeRun(prisma, {
        spaceId: "space-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "routine-run",
        taskId: "routine-task",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 1,
        outcome: "failed",
        error: "stopped",
      });

      const [{ data }] = tx.run.create.mock.calls[0] as unknown as [
        { data: Record<string, unknown> },
      ];
      expect(data).toMatchObject({ trigger: "follow_up", sourceMessageId: "message-hook-2" });
      if (pinned) {
        expect(data).toMatchObject({
          modelProvider: "openai-compatible",
          modelId: "private-model",
          modelCredentialId: "credential-a",
          thinkingLevel: "low",
          modelPinned: true,
        });
      } else {
        expect(data).not.toHaveProperty("modelPinned");
        expect(data).not.toHaveProperty("modelCredentialId");
      }
    },
  );

  it("resumes a held group-channel message without taking a later direct message", async () => {
    const channel = {
      kind: "channel_message" as const,
      provider: "slack",
      channelId: "channel-1",
      fromAddress: "U1",
      fromLabel: "Pat",
      text: "What is the status?",
    };
    const tx = {
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findUnique: vi.fn(async () => ({ status: "running", startedAt: null, userId: "user-1" })),
        findUniqueOrThrow: vi.fn(async () => ({ sourceMessage: null })),
        findFirst: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async () => ({ id: "run-reply" })),
      },
      attempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      task: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async () => ({ id: "task-reply" })),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
      event: {
        create: vi.fn(async () => ({ threadId: "thread-1", seq: 0 })),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      steeringMessage: {
        findMany: vi.fn(async () => [
          {
            id: "steer-channel",
            userId: "user-1",
            originTrigger: "messaging",
            message: { id: "message-channel", seq: 4, blocks: [channel] },
          },
          {
            id: "steer-dm",
            userId: "user-1",
            originTrigger: "messaging",
            message: {
              id: "message-dm",
              seq: 5,
              blocks: [{ kind: "text", text: "And privately?" }],
            },
          },
          {
            id: "steer-app",
            userId: "user-2",
            originTrigger: null,
            message: {
              id: "message-app",
              seq: 6,
              blocks: [{ kind: "text", text: "From the app" }],
            },
          },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      bot: { update: vi.fn(async () => ({})) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeRun(prisma, {
        spaceId: "space-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "routine-run",
        taskId: "routine-task",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 1,
        outcome: "failed",
        error: "routine failed",
      }),
    ).resolves.toEqual({ continuationRunId: "run-reply" });

    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        trigger: "messaging",
        sourceMessageId: "message-channel",
        userId: "user-1",
        status: "queued",
      }),
    });
    expect(tx.steeringMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["steer-channel"] }, runId: null },
      data: { runId: "run-reply", claimedAt: null },
    });
  });
});

describe("followThreadEvents", () => {
  it("does not lose a notification that arrives while querying", async () => {
    const fanout = new TestFanout();
    const findMany = vi
      .fn()
      .mockImplementationOnce(async () => {
        await fanout.publish("thread:thread-1", "wake");
        return [];
      })
      .mockResolvedValueOnce([event(0)])
      .mockResolvedValue([]);
    const prisma = { event: { findMany } } as unknown as PrismaClient;
    const abort = new AbortController();
    const stream = followThreadEvents(prisma, "thread-1", -1, fanout, abort.signal, 10_000);

    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 0 }, done: false });
    expect(findMany).toHaveBeenCalledTimes(2);
    abort.abort();
    await stream.return(undefined);
    expect(fanout.unsubscribed).toBe(true);
  });

  it("periodically catches up when a signal is missed", async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([event(0)]);
    const prisma = { event: { findMany } } as unknown as PrismaClient;
    const abort = new AbortController();
    const stream = followThreadEvents(prisma, "thread-1", -1, undefined, abort.signal, 1);

    await expect(stream.next()).resolves.toMatchObject({ value: { seq: 0 }, done: false });
    abort.abort();
    await stream.return(undefined);
  });
});

describe("finalizeComputerControlRelease", () => {
  it("ignores a duplicate or replaced lease without reading or notifying history", async () => {
    const tx = {
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      run: { findFirst: vi.fn().mockResolvedValue(null) },
      bot: { findFirst: vi.fn().mockResolvedValue(null) },
      message: { findMany: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback) => callback(tx)),
    } as unknown as PrismaClient;
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    await expect(
      finalizeComputerControlRelease(
        prisma,
        {
          spaceId: "workspace-1",
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          leaseId: "old-lease",
          holder: "bot",
          reason: "done",
        },
        fanout,
      ),
    ).resolves.toBe(false);
    expect(tx.message.findMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("settles cards and publishes the release to the run's group thread only after commit", async () => {
    let committed = false;
    let nextSeq = 6;
    const lockOrder: string[] = [];
    const blocks = [{ kind: "computer", state: "Needs you", text: "Protected input" }];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        lockOrder.push(strings.join("").includes("FROM threads") ? "thread" : "run");
        return [{ id: "group-thread" }];
      }),
      computer: {
        updateMany: vi.fn(async () => {
          lockOrder.push("computer");
          return { count: 1 };
        }),
      },
      bot: { findFirst: vi.fn().mockResolvedValue({ thread: { id: "private-thread" } }) },
      run: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: "run-1", threadId: "group-thread", status: "waiting_takeover" }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([{ id: "card-1", seq: 2, blocks }]),
        update: vi.fn().mockResolvedValue({}),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: ++nextSeq })) },
      event: { create: vi.fn(async ({ data }) => ({ ...event(data.seq), ...data })) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => {
        const result = await callback(tx);
        committed = true;
        return result;
      }),
    } as unknown as PrismaClient;
    const fanout = new TestFanout();
    const notificationCommitStates: boolean[] = [];
    const publish = vi.spyOn(fanout, "publish").mockImplementation(async () => {
      notificationCommitStates.push(committed);
    });
    await expect(
      finalizeComputerControlRelease(
        prisma,
        {
          spaceId: "workspace-1",
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          leaseId: "lease-1",
          holder: "bot",
          reason: "done",
        },
        fanout,
      ),
    ).resolves.toEqual({ runId: "run-1" });
    expect(lockOrder.slice(0, 3)).toEqual(["thread", "run", "computer"]);
    expect(notificationCommitStates).toEqual([true]);
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "card-1" },
      data: { blocks: [{ kind: "computer", state: "Done", text: "Protected input" }] },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "thread.message.updated",
          payload: expect.objectContaining({ messageId: "card-1", messageSeq: 2 }),
        }),
      }),
    );
    expect(
      tx.event.create.mock.calls.map(([{ data }]) => [data.threadId, data.type, data.runId]),
    ).toEqual([
      ["group-thread", "thread.message.updated", "run-1"],
      ["group-thread", "computer.takeover.released", "run-1"],
    ]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "thread:group-thread",
      JSON.stringify({ cursor: 7 }),
    );
  });

  it("clears the matching lease and appends its release event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          computerId: "computer-1",
          thread: { id: "thread-1" },
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ threadId: "thread-1", status: "waiting_takeover" }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      message: { findMany: vi.fn().mockResolvedValue([]) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn().mockResolvedValue({
          ...event(7),
          type: "computer.takeover.released",
          payload: { holder: "none", leaseId: "lease-1", reason: "expired" },
        }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(
        prisma,
        {
          spaceId: "workspace-1",
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          leaseId: "lease-1",
          holder: "none",
          reason: "expired",
        },
        fanout,
      ),
    ).resolves.toEqual({ runId: "run-1" });

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        controlBotId: "bot-1",
        controlLeaseId: "lease-1",
        controlRunId: "run-1",
        state: { notIn: ["suspending", "restoring", "quarantined", "needs_recovery"] },
        stopRequestedAt: null,
      },
      data: {
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
      },
    });
    expect(tx.run.updateMany).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: "waiting_takeover",
      },
      data: { status: "queued", wakeAt: expect.any(Date), checkpoint: "takeover-skipped" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.released",
          runId: "run-1",
          payload: { holder: "none", leaseId: "lease-1", reason: "expired" },
        }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("stamps a takeover checkpoint on a steered running run without clearing its lease", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          computerId: "computer-1",
          thread: { id: "thread-1" },
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ threadId: "thread-1", status: "running" }),
        findUnique: vi.fn().mockResolvedValue({ status: "running" }),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }),
      },
      message: { findMany: vi.fn().mockResolvedValue([]) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn().mockResolvedValue({
          ...event(7),
          type: "computer.takeover.released",
          payload: { holder: "bot", leaseId: "lease-1", reason: "released" },
        }),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(prisma, {
        spaceId: "workspace-1",
        computerId: "computer-1",
        botId: "bot-1",
        runId: "run-1",
        leaseId: "lease-1",
        holder: "bot",
        reason: "released",
      }),
    ).resolves.toEqual({ runId: "run-1" });

    expect(tx.run.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: "waiting_takeover",
      },
      data: { status: "queued", wakeAt: expect.any(Date), checkpoint: "takeover" },
    });
    expect(tx.run.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        status: { in: ["leased", "running"] },
      },
      data: { checkpoint: "takeover" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.released",
          runId: "run-1",
        }),
      }),
    );
  });

  it("clears the lease even if its controlling bot was deleted", async () => {
    const tx = {
      computer: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bot: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      finalizeComputerControlRelease(prisma, {
        spaceId: "workspace-1",
        computerId: "computer-1",
        botId: "deleted-bot",
        runId: null,
        leaseId: "lease-1",
        holder: "none",
        reason: "expired",
      }),
    ).resolves.toEqual({ runId: null });

    expect(tx.computer.updateMany).toHaveBeenCalledOnce();
  });
});

describe("takeover atomic transaction retry", () => {
  const input = {
    spaceId: "workspace-1",
    botId: "bot-1",
    computerId: "computer-1",
    runId: "run-1",
    threadId: "thread-1",
    leaseId: "lease-1",
    holder: "bot" as const,
    reason: "done" as const,
  };
  function operation(
    kind: string,
    prisma: PrismaClient,
    notify: (threadId: string, seq: number) => Promise<void>,
  ) {
    if (kind === "repair") return settleReleasedTakeoverCards(prisma, input, notify);
    if (kind === "binder")
      return bindWaitingTakeoverControl(
        prisma,
        { ...input, controlLeaseId: input.leaseId, controlRunId: null },
        notify,
      );
    return finalizeComputerControlRelease(prisma, input, {
      publish: async () => notify("thread-1", 4),
    } as unknown as RealtimeFanout);
  }
  it.each(["release", "repair", "binder"])(
    "retries a %s transaction conflict once and notifies once after commit",
    async (kind) => {
      const conflict = Object.assign(new Error("transaction conflict"), { code: "P2034" });
      const transaction = vi
        .fn()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValue(
          kind === "repair" ? 4 : { threadId: "thread-1", seq: 4, runId: "run-1" },
        );
      const notify = vi.fn().mockResolvedValue(undefined);
      await operation(kind, { $transaction: transaction } as unknown as PrismaClient, notify);
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenCalledExactlyOnceWith("thread-1", 4);
    },
  );
  it.each(["release", "repair", "binder"])(
    "bounds repeated %s conflicts at three attempts without notification",
    async (kind) => {
      const conflict = Object.assign(new Error("deadlock"), {
        code: "P2010",
        meta: { driverAdapterError: { cause: { originalCode: "40P01" } } },
      });
      const transaction = vi.fn().mockRejectedValue(conflict);
      const notify = vi.fn();
      await expect(
        operation(kind, { $transaction: transaction } as unknown as PrismaClient, notify),
      ).rejects.toBe(conflict);
      expect(transaction).toHaveBeenCalledTimes(3);
      expect(notify).not.toHaveBeenCalled();
    },
  );
  it.each(["release", "repair", "binder"])(
    "does not retry a non-conflict %s failure",
    async (kind) => {
      const failed = new Error("write failed");
      const transaction = vi.fn().mockRejectedValue(failed);
      const notify = vi.fn();
      await expect(
        operation(kind, { $transaction: transaction } as unknown as PrismaClient, notify),
      ).rejects.toBe(failed);
      expect(transaction).toHaveBeenCalledOnce();
      expect(notify).not.toHaveBeenCalled();
    },
  );
});

describe("bindWaitingTakeoverControl", () => {
  const input = {
    spaceId: "workspace-1",
    botId: "bot-1",
    computerId: "computer-1",
    controlLeaseId: "lease-1",
    controlRunId: null,
  };
  function fixture(count = 1, lockedFence = 7) {
    const order: string[] = [];
    let committed = false;
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join("");
        if (sql.includes("computer_execution_leases")) {
          order.push("execution-lease");
          return [{ runId: "run-1", fence: lockedFence }];
        }
        order.push(sql.includes("FROM threads") ? "thread" : "run");
        return [{ id: "row" }];
      }),
      computerExecutionLease: {
        findUnique: vi.fn().mockResolvedValue({ runId: "run-1", fence: 7 }),
      },
      run: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ threadId: "group-thread", status: "waiting_takeover" }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      computer: {
        updateMany: vi.fn(async () => {
          order.push("computer");
          return { count };
        }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 4 }) },
      event: { create: vi.fn(async ({ data }) => ({ ...event(data.seq), ...data })) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback) => {
        const result = await callback(tx);
        committed = true;
        return result;
      }),
    } as unknown as PrismaClient;
    const observed: unknown[] = [];
    const notify = vi.fn(async (threadId: string, seq: number) => {
      observed.push({ threadId, seq, committed });
    });
    return { tx, prisma, order, notify, observed };
  }
  it("binds and records its own run thread in one transaction before notifying", async () => {
    const h = fixture();
    await expect(bindWaitingTakeoverControl(h.prisma, input, h.notify)).resolves.toBe(true);
    expect(h.order).toEqual(["thread", "run", "execution-lease", "computer"]);
    expect(h.tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        controlBotId: "bot-1",
        controlLeaseId: "lease-1",
        controlRunId: null,
      },
      data: { controlRunId: "run-1" },
    });
    expect(h.tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          threadId: "group-thread",
          runId: "run-1",
          type: "computer.takeover.granted",
        }),
      }),
    );
    expect(h.observed).toEqual([{ threadId: "group-thread", seq: 3, committed: true }]);
  });
  it.each(["cas", "fence", "cancelled", "foreign"])(
    "does not create an orphan grant after a %s failure",
    async (kind) => {
      const h = fixture(kind === "cas" ? 0 : 1, kind === "fence" ? 8 : 7);
      if (kind === "cancelled")
        h.tx.run.findFirst.mockResolvedValue({ threadId: "group-thread", status: "cancelled" });
      if (kind === "foreign") h.tx.run.findFirst.mockResolvedValue(null as never);
      await expect(bindWaitingTakeoverControl(h.prisma, input, h.notify)).resolves.toBe(false);
      expect(h.tx.event.create).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      if (kind !== "cas") expect(h.tx.computer.updateMany).not.toHaveBeenCalled();
    },
  );
});

describe("settleReleasedTakeoverCards", () => {
  const input = {
    spaceId: "workspace-1",
    threadId: "group-thread",
    botId: "bot-1",
    runId: "run-1",
    reason: "takeover-skipped",
  };
  function fixture(status: string | null = "running") {
    let blocks: unknown = [{ kind: "computer", state: "Needs you", text: "Protected input" }];
    let seq = 9;
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "group-thread" }]),
      run: {
        findFirst: vi.fn().mockResolvedValue(status ? { status } : null),
        findUnique: vi.fn().mockResolvedValue({ status }),
      },
      message: {
        findMany: vi.fn(async () => [
          { id: "card-1", seq: 2, blocks },
          { id: "bad-card", seq: 3, blocks: { invalid: true } },
        ]),
        update: vi.fn(async ({ data }) => {
          blocks = data.blocks;
        }),
      },
      thread: { update: vi.fn(async () => ({ nextEventSeq: ++seq })) },
      event: { create: vi.fn(async ({ data }) => ({ ...event(data.seq), ...data })) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback) => callback(tx)),
    } as unknown as PrismaClient;
    return { tx, prisma };
  }

  it("repairs the current run once and skips malformed messages without notifying on replay", async () => {
    const { tx, prisma } = fixture();
    const notify = vi.fn().mockResolvedValue(undefined);
    await settleReleasedTakeoverCards(prisma, input, notify);
    await settleReleasedTakeoverCards(prisma, input, notify);
    expect(tx.message.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "card-1" },
      data: { blocks: [{ kind: "computer", state: "Skipped", text: "Protected input" }] },
    });
    expect(tx.run.findFirst).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        botId: "bot-1",
        threadId: "group-thread",
        thread: {
          spaceId: "workspace-1",
          OR: [
            { botId: "bot-1" },
            { groupId: { not: null } },
            { externalConversationId: { not: null } },
          ],
        },
      },
      select: { status: true },
    });
    expect(tx.message.findMany).toHaveBeenCalledWith({
      where: { threadId: "group-thread", botId: "bot-1", runId: "run-1", role: "bot" },
      select: { id: true, seq: true, blocks: true },
    });
    expect(tx.event.create).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith("group-thread", 9);
  });

  it.each(["cancelled", null])(
    "does not touch history for a %s or foreign scoped run",
    async (status) => {
      const { tx, prisma } = fixture(status);
      const notify = vi.fn();
      await settleReleasedTakeoverCards(prisma, input, notify);
      expect(tx.message.findMany).not.toHaveBeenCalled();
      expect(tx.message.update).not.toHaveBeenCalled();
      expect(tx.thread.update).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("does not notify if its transaction fails after the card event", async () => {
    const { tx } = fixture();
    const failed = new Error("commit failed");
    const prisma = {
      $transaction: vi.fn(async (callback) => {
        await callback(tx);
        throw failed;
      }),
    } as unknown as PrismaClient;
    const notify = vi.fn();
    await expect(settleReleasedTakeoverCards(prisma, input, notify)).rejects.toBe(failed);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("pauseRunForInput", () => {
  it("stores the paused run, prompt, and status event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "running",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      attempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 4 })
          .mockResolvedValueOnce({ nextEventSeq: 8 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: { create: vi.fn().mockResolvedValue({ id: "message-1" }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      pauseRunForInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          attemptId: "attempt-1",
          leaseOwner: "worker-1",
          leaseFence: 3,
          blocks: [{ kind: "ask", text: "Which city?" }],
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          botId: "bot-1",
          runId: "run-1",
          role: "bot",
        }),
      }),
    );
    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "running", leaseFence: 3 }),
        data: { status: "waiting_input", leaseOwner: null, leaseExpiresAt: null },
      }),
    );
    expect(tx.event.create.mock.calls.map(([input]) => input.data.type)).toEqual([
      "thread.message.created",
      "run.waiting_input",
    ]);
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 8 }));
  });

  it("stores offered choice actions on the run checkpoint for resume", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "running",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      attempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computerExecutionLease: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 4 })
          .mockResolvedValueOnce({ nextEventSeq: 8 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: { create: vi.fn().mockResolvedValue({ id: "message-1" }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      pauseRunForInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          attemptId: "attempt-1",
          leaseOwner: "worker-1",
          leaseFence: 3,
          blocks: [
            {
              kind: "ask",
              text: "Which token?",
              status: "pending",
              actions: [
                { id: "choice-1", label: "use [redacted]" },
                { id: "choice-2", label: "use plain" },
              ],
            },
          ],
          offeredActions: [
            { id: "choice-1", label: "use sk-live-choice-secret" },
            { id: "choice-2", label: "use plain" },
          ],
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          status: "waiting_input",
          leaseOwner: null,
          leaseExpiresAt: null,
          checkpoint: JSON.stringify({
            kind: "choice_ask_v1",
            actions: [
              { id: "choice-1", label: "use sk-live-choice-secret" },
              { id: "choice-2", label: "use plain" },
            ],
          }),
        },
      }),
    );
  });
});

describe("pauseRunForTakeover", () => {
  it("stores the paused run, attempt, computer takeover mark, and event in one transaction", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      attempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "none",
          controlBotId: null,
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      pauseRunForTakeover(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-1",
          attemptId: "attempt-1",
          leaseOwner: "worker-1",
          leaseFence: 3,
          reason: "Sign in",
          computerId: "computer-1",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "running", leaseFence: 3 }),
        data: {
          status: "waiting_takeover",
          leaseOwner: null,
          leaseExpiresAt: null,
          checkpoint: null,
        },
      }),
    );
    expect(tx.attempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "waiting_takeover" }) }),
    );
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        state: "running",
        restorePending: false,
        stopRequestedAt: null,
      },
      data: {
        state: "running",
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: "run-1",
      },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "computer.takeover.requested",
          payload: {
            reason: "Sign in",
            takeoverRequested: true,
            retainedControl: false,
          },
        }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("keeps an active user control lease and only binds controlRunId", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      attempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "user",
          controlBotId: "bot-1",
          controlLeaseId: "lease-1",
          controlLeaseExpiresAt: expiresAt,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      pauseRunForTakeover(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 3,
        reason: "Sign in",
        computerId: "computer-1",
      }),
    ).resolves.toBe(true);

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        state: "running",
        restorePending: false,
        stopRequestedAt: null,
      },
      data: { state: "running", controlRunId: "run-1" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          payload: expect.objectContaining({ retainedControl: true, takeoverRequested: true }),
        }),
      }),
    );
  });

  it("preserves another bot's active user lease without binding this run to it", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "computer-1" }]),
      run: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "waiting_takeover" }),
      },
      attempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      computer: {
        findFirst: vi.fn().mockResolvedValue({
          controlHolder: "user",
          controlBotId: "other-bot",
          controlLeaseId: "lease-other",
          controlLeaseExpiresAt: expiresAt,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      pauseRunForTakeover(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 3,
        reason: "Sign in",
        computerId: "computer-1",
      }),
    ).resolves.toBe(true);

    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        spaceId: "workspace-1",
        state: "running",
        restorePending: false,
        stopRequestedAt: null,
      },
      data: { state: "running" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          payload: expect.objectContaining({ retainedControl: false, takeoverRequested: true }),
        }),
      }),
    );
  });
});

describe("answerRunInput", () => {
  it("answers only the selected pending prompt and publishes its update", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    publish.mockRejectedValueOnce(new Error("realtime unavailable"));
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "Which city?",
              status: "pending",
              actions: [
                { id: "choice-1", label: "Berlin" },
                { id: "choice-2", label: "Paris" },
              ],
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-2" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "queued",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "choice-2",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "waiting_input" }),
        data: { status: "queued", wakeAt: expect.any(Date), checkpoint: null },
      }),
    );
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Which city?",
            status: "answered",
            answer: "choice-2",
            actions: [
              { id: "choice-1", label: "Berlin" },
              { id: "choice-2", label: "Paris" },
            ],
          },
        ],
      },
    });
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-1" } } },
      data: { prompt: "Selected choice choice-2: Paris" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "thread.message.updated", botId: "bot-2" }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 9 }));
  });

  it("records a spoken call answer as a user utterance with the call identity", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          seq: 1,
          blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
        }),
        create: vi.fn().mockResolvedValue({ id: "user-answer", seq: 2 }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-2", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "queued",
          startedAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: { update: vi.fn().mockResolvedValue({ nextMessageSeq: 3, nextEventSeq: 5 }) },
      event: {
        create: vi.fn(
          async ({ data }: { data: { seq: number; type: string; payload: unknown } }) => ({
            ...event(data.seq),
            type: data.type,
            payload: data.payload,
          }),
        ),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "Toronto",
          clientNonce: "call:call-1:answer-1",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        threadId: "thread-1",
        role: "user",
        botId: "bot-2",
        runId: "run-1",
        clientNonce: "call:call-1:answer-1",
        blocks: [{ kind: "text", text: "Toronto" }],
      }),
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "thread.message.created",
          payload: expect.objectContaining({
            messageId: "user-answer",
            messageSeq: 2,
            role: "user",
            callId: "call-1",
          }),
        }),
      }),
    );
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "thread.message.updated",
          payload: expect.objectContaining({ messageId: "message-1", messageSeq: 1 }),
        }),
      }),
    );
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-1" } } },
      data: { prompt: "Toronto" },
    });
  });

  it.each([undefined, "call:call-1:choice-1"])(
    "resumes with the full offered choice label (call nonce: %s)",
    async (clientNonce) => {
      const fanout = new TestFanout();
      const secret = "sk-live-choice-secret";
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                text: "Which token?",
                status: "pending",
                actions: [
                  { id: "choice-1", label: `use [redacted]` },
                  { id: "choice-2", label: "use plain" },
                ],
              },
            ],
          }),
          create: vi.fn().mockResolvedValue({ id: "spoken-choice" }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        run: {
          findFirst: vi.fn().mockResolvedValue({
            botId: "bot-2",
            userId: "user-1",
            checkpoint: JSON.stringify({
              kind: "choice_ask_v1",
              actions: [
                { id: "choice-1", label: `use ${secret}` },
                { id: "choice-2", label: "use plain" },
              ],
            }),
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({
            status: "queued",
            createdAt: new Date("2026-08-16T12:00:00.000Z"),
            threadId: "thread-1",
          }),
        },
        task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 11 }) },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
          findFirst: vi.fn().mockResolvedValue(null),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        answerRunInput(
          prisma,
          {
            spaceId: "workspace-1",
            threadId: "thread-1",
            runId: "run-1",
            messageId: "message-1",
            answeredByUserId: "user-1",
            answer: "choice-1",
            clientNonce,
          },
          fanout,
        ),
      ).resolves.toBe(true);

      expect(tx.task.updateMany).toHaveBeenCalledWith({
        where: { runs: { some: { id: "run-1" } } },
        data: { prompt: `Selected choice choice-1: use ${secret}` },
      });
      expect(tx.message.update).toHaveBeenCalledWith({
        where: { id: "message-1" },
        data: {
          blocks: [
            {
              kind: "ask",
              text: "Which token?",
              status: "answered",
              answer: "choice-1",
              actions: [
                { id: "choice-1", label: "use [redacted]" },
                { id: "choice-2", label: "use plain" },
              ],
            },
          ],
        },
      });
      expect(tx.run.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: "queued", wakeAt: expect.any(Date), checkpoint: null },
        }),
      );
    },
  );

  it("answers a custom free-text reply that is not an offered choice", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "Which city?",
              status: "pending",
              actions: [
                { id: "choice-1", label: "Berlin" },
                { id: "choice-2", label: "Seoul" },
              ],
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-2", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "queued",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 12 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "Toronto",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "queued", wakeAt: expect.any(Date), checkpoint: null },
      }),
    );
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-1" } } },
      data: { prompt: "Toronto" },
    });
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Which city?",
            status: "answered",
            answer: "Toronto",
            actions: [
              { id: "choice-1", label: "Berlin" },
              { id: "choice-2", label: "Seoul" },
            ],
          },
        ],
      },
    });
  });

  it("treats a typed choice label as selecting that option", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "Which city?",
              status: "pending",
              actions: [
                { id: "choice-1", label: "Berlin" },
                { id: "choice-2", label: "Seoul" },
              ],
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-2", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          status: "queued",
          createdAt: new Date("2026-08-16T12:00:00.000Z"),
          threadId: "thread-1",
        }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 13 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "Seoul",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-1" } } },
      data: { prompt: "Selected choice choice-2: Seoul" },
    });
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Which city?",
            status: "answered",
            answer: "choice-2",
            actions: [
              { id: "choice-1", label: "Berlin" },
              { id: "choice-2", label: "Seoul" },
            ],
          },
        ],
      },
    });
  });
});

describe("answerWaitingRunWithTextInTransaction", () => {
  it("answers a pending question ask with composer text", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "message-1",
            blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
          },
        ]),
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-2", userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 4 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };

    await expect(
      answerWaitingRunWithTextInTransaction(tx as never, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        answeredByUserId: "user-1",
        answer: "Paris",
        replyToMessageId: "message-1",
      }),
    ).resolves.toMatchObject({ threadId: "thread-1" });
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-1" } } },
      data: { prompt: "Paris" },
    });
    expect(tx.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "queued", wakeAt: expect.any(Date) },
      }),
    );
  });

  it("leaves approval and secret cards on the dedicated answer path", async () => {
    const tx = {
      message: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                approvalEffectId: "effect-1",
                text: "Review before writing",
                status: "pending",
                actions: [
                  { id: "allow", label: "Allow once" },
                  { id: "deny", label: "Deny" },
                ],
              },
            ],
          },
        ]),
      },
      run: { findFirst: vi.fn(), updateMany: vi.fn() },
      task: { updateMany: vi.fn() },
    };

    await expect(
      answerWaitingRunWithTextInTransaction(tx as never, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        answeredByUserId: "user-1",
        answer: "allow",
      }),
    ).resolves.toBeNull();
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });
});

describe("answerRunInput", () => {
  const sharedPageDetail = "- <Text>Before</Text>\n+ <Text>After</Text>";
  const sharedPageRequest = {
    requestKind: "shared_page_update",
    args: { pageId: "page-1", edits: [{ find: "Before", replace: "After" }] },
    page: {
      id: "page-1",
      version: 1,
      generation: "a".repeat(64),
      candidateDigest: "b".repeat(64),
      title: "Report",
    },
    detail: sharedPageDetail,
  };

  it.each([
    { scenario: "owner allows once", decision: "allow", status: "approved" },
    { scenario: "owner denies", decision: "deny", status: "denied" },
    { scenario: "another user tries to approve", userId: "another-user" },
    { scenario: "voice approval", clientNonce: "call:call-1:turn-1" },
    { scenario: "forged always action", decision: "always" },
    { scenario: "missing visual mode", askOverride: { reviewMode: undefined } },
    { scenario: "different title", askOverride: { text: "Update a different page?" } },
    { scenario: "different diff", askOverride: { detail: "Another diff" } },
    { scenario: "malformed stored request", requestOverride: { page: {} } },
    { scenario: "mismatched stored page", requestOverride: { args: { pageId: "page-2" } } },
    { scenario: "unbound visual card", kind: "destination.write" },
  ])(
    "requires an exact, on-screen shared Page decision when $scenario",
    async ({
      decision = "allow",
      status,
      userId = "user-1",
      clientNonce,
      askOverride,
      requestOverride,
      kind = "save_page",
    }) => {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                approvalEffectId: "effect-1",
                reviewMode: "screen",
                text: "Update shared page “Report”?",
                detail: sharedPageDetail,
                status: "pending",
                actions: [
                  { id: "allow", label: "Allow once" },
                  { id: "deny", label: "Deny" },
                  ...(decision === "always" ? [{ id: "always", label: "Always" }] : []),
                ],
                ...askOverride,
              },
            ],
          }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        run: {
          findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({ userId: "user-1", status: "queued" }),
        },
        externalEffect: {
          findFirst: vi.fn().mockResolvedValue({
            id: "effect-1",
            kind,
            status: "intended",
            request: { ...sharedPageRequest, ...requestOverride },
          }),
          update: vi.fn().mockResolvedValue({ id: "effect-1" }),
        },
        actionApprovalRule: { createManyAndReturn: vi.fn() },
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        answerRunInput(prisma, {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: userId,
          answer: decision,
          clientNonce,
        }),
      ).resolves.toBe(Boolean(status));

      expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
      if (status) {
        expect(tx.externalEffect.update).toHaveBeenCalledExactlyOnceWith({
          where: { id: "effect-1" },
          data: { status },
        });
      } else {
        expect(tx.run.updateMany).not.toHaveBeenCalled();
        expect(tx.externalEffect.update).not.toHaveBeenCalled();
        expect(tx.message.update).not.toHaveBeenCalled();
        expect(tx.event.create).not.toHaveBeenCalled();
      }
    },
  );

  it("approves consequential actions without overwriting the task prompt", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "effect-1",
              text: "Review before writing",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      task: { updateMany: vi.fn() },
      externalEffect: {
        findFirst: vi.fn().mockResolvedValue({ id: "effect-1", status: "intended" }),
        update: vi.fn().mockResolvedValue({ id: "effect-1" }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "allow",
        },
        fanout,
      ),
    ).resolves.toBe(true);

    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.externalEffect.findFirst).toHaveBeenCalledWith({
      where: {
        id: "effect-1",
        spaceId: "workspace-1",
        runId: "run-1",
        status: "intended",
      },
    });
    expect(tx.externalEffect.update).toHaveBeenCalledWith({
      where: { id: "effect-1" },
      data: { status: "approved" },
    });
  });

  it.each([
    {
      scenario: "a tool allowance",
      kind: "destination.write",
      request: {},
      matchKind: "tool",
      matchValue: "destination.write",
    },
    {
      scenario: "a routed batch allowance for the displayed inner actions",
      kind: "mail__batch",
      request: { fixture: "persisted batch" },
      batch: {
        actions: ["GMAIL_ARCHIVE_THREAD", "gmail_send_email", "GMAIL_SEND_EMAIL"],
        complete: true,
      },
      approvalScope: "connector_batch",
      detail: "GMAIL_ARCHIVE_THREAD, gmail_send_email, GMAIL_SEND_EMAIL",
      matchKind: "tool",
      matchValues: ["GMAIL_ARCHIVE_THREAD", "GMAIL_SEND_EMAIL"],
    },
    {
      scenario: "a legacy batch card whose review reason resembles the action list",
      kind: "legacy-batch",
      request: { fixture: "persisted batch" },
      batch: { actions: ["GMAIL_SEND_EMAIL"], complete: true },
      detail: "GMAIL_SEND_EMAIL",
      matchKind: null,
      blocked: true,
    },
    {
      scenario: "a batch card missing the complete scope",
      kind: "batch-fixture",
      request: { fixture: "persisted batch" },
      batch: { actions: ["GMAIL_SEND_EMAIL", "GMAIL_ARCHIVE_THREAD"], complete: true },
      approvalScope: "connector_batch",
      detail: "GMAIL_SEND_EMAIL",
      matchKind: null,
      blocked: true,
    },
    {
      scenario: "an incomplete batch with a stale Always choice",
      kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
      request: { fixture: "persisted batch" },
      batch: { actions: ["GMAIL_SEND_EMAIL"], complete: false },
      approvalScope: "connector_batch",
      detail: "GMAIL_SEND_EMAIL",
      matchKind: null,
      blocked: true,
    },
    {
      scenario: "one-time approval for a legacy batch card",
      kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
      request: { fixture: "persisted batch" },
      batch: { actions: ["GMAIL_SEND_EMAIL"], complete: true },
      answer: "allow",
      matchKind: null,
    },
    {
      scenario: "a site allowance using the persisted destination",
      kind: "web_fetch",
      request: { url: "https://docs.EXAMPLE.com:443/submit?canary=private" },
      matchKind: "site",
      matchValue: "example.com",
      requiredSite: "unrelated.example",
    },
    {
      scenario: "a legacy malformed fetch",
      kind: "web_fetch",
      request: { url: "file:///private/canary" },
      matchKind: null,
      matchValue: null,
    },
    {
      scenario: "a legacy credential-bearing fetch",
      kind: "web_fetch",
      request: { url: "https://fixture-user:fixture-secret@docs.example.com/" },
      matchKind: null,
      matchValue: null,
    },
    {
      scenario: "a stale Always choice under a current site require rule",
      kind: "web_fetch",
      request: { url: "https://docs.example.com/report" },
      matchKind: null,
      matchValue: null,
      requiredSite: "example.com",
      blocked: true,
    },
    {
      scenario: "a stale Always choice under a legacy spelling of a site require rule",
      kind: "web_fetch",
      request: { url: "https://docs.example.com/report" },
      matchKind: null,
      matchValue: null,
      requiredSite: "https://www.EXAMPLE.com/legacy",
      blocked: true,
    },
    {
      scenario: "a one-time approval under a current site require rule",
      kind: "web_fetch",
      request: { url: "https://docs.example.com/report" },
      matchKind: null,
      matchValue: null,
      requiredSite: "example.com",
      answer: "allow",
    },
    {
      scenario: "a denial under a current site require rule",
      kind: "web_fetch",
      request: { url: "https://docs.example.com/report" },
      matchKind: null,
      matchValue: null,
      requiredSite: "example.com",
      answer: "deny",
    },
  ])(
    "honors $scenario without overwriting the task prompt",
    async ({
      kind,
      request,
      detail,
      batch,
      approvalScope,
      matchKind,
      matchValue,
      matchValues,
      requiredSite,
      answer = "always",
      blocked,
    }) => {
      const fanout = new TestFanout();
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                approvalEffectId: "effect-1",
                text: "Review before writing",
                status: "pending",
                site: "unrelated.example",
                detail,
                approvalScope,
                actions: [
                  { id: "allow", label: "Allow once" },
                  { id: "always", label: "Always allow" },
                  { id: "deny", label: "Deny" },
                ],
              },
            ],
          }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        run: {
          findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue({ userId: "user-1", status: "queued" }),
        },
        task: { updateMany: vi.fn() },
        externalEffect: {
          findFirst: vi
            .fn()
            .mockResolvedValue({ id: "effect-1", status: "intended", kind, request }),
          update: vi.fn().mockResolvedValue({ id: "effect-1" }),
        },
        actionApprovalRule: {
          findMany: vi.fn().mockResolvedValue(requiredSite ? [{ matchValue: requiredSite }] : []),
          createManyAndReturn: vi.fn().mockResolvedValue([]),
        },
        space: { findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
        auditEvent: { createMany: vi.fn() },
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        answerRunInput(
          prisma,
          {
            spaceId: "workspace-1",
            threadId: "thread-1",
            runId: "run-1",
            messageId: "message-1",
            answeredByUserId: "user-1",
            answer,
          },
          fanout,
          undefined,
          (effect) => {
            expect(effect.kind).toBe(kind);
            expect(effect.request).toEqual(request);
            return batch;
          },
        ),
      ).resolves.toBe(!blocked);

      expect(tx.task.updateMany).not.toHaveBeenCalled();
      expect(tx.externalEffect.findFirst).toHaveBeenCalledWith({
        where: {
          id: "effect-1",
          spaceId: "workspace-1",
          runId: "run-1",
          status: "intended",
        },
      });
      if (requiredSite && answer === "always") {
        expect(tx.actionApprovalRule.findMany).toHaveBeenCalledExactlyOnceWith({
          where: {
            spaceId: "workspace-1",
            createdByUserId: "user-1",
            matchKind: "site",
            effect: "require_approval",
          },
          select: { matchValue: true },
        });
      } else {
        expect(tx.actionApprovalRule.findMany).not.toHaveBeenCalled();
      }
      if (blocked) {
        expect(tx.run.updateMany).not.toHaveBeenCalled();
        expect(tx.externalEffect.update).not.toHaveBeenCalled();
        expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
        expect(tx.message.update).not.toHaveBeenCalled();
        expect(tx.event.create).not.toHaveBeenCalled();
        expect(tx.auditEvent.createMany).not.toHaveBeenCalled();
        return;
      }
      expect(tx.externalEffect.update).toHaveBeenCalledWith({
        where: { id: "effect-1" },
        data: { status: answer === "deny" ? "denied" : "approved" },
      });
      expect(tx.auditEvent.createMany).toHaveBeenCalledExactlyOnceWith({
        skipDuplicates: true,
        data: [
          expect.objectContaining({
            id: "approval.decided:effect-1",
            outcome: answer === "deny" ? "denied" : "success",
            metadata: { decision: answer },
          }),
        ],
      });
      if (matchKind === null) {
        expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
        return;
      }
      const values = matchValues ?? [matchValue];
      expect(tx.actionApprovalRule.createManyAndReturn).toHaveBeenCalledExactlyOnceWith({
        data: values.map((matchValue) => ({
          spaceId: "workspace-1",
          createdByUserId: "user-1",
          effect: "always_allow",
          matchKind,
          matchValue,
        })),
        skipDuplicates: true,
        select: { id: true, createdAt: true, effect: true, matchKind: true },
      });
    },
  );

  it("does not let another workspace member create an always-allow rule for the run owner", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "effect-1",
              text: "Review before writing",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "always", label: "Always allow" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "run-owner" }),
        findUnique: vi.fn().mockResolvedValue({ userId: "run-owner" }),
        updateMany: vi.fn(),
      },
      externalEffect: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: "effect-1", status: "intended", kind: "destination.write" }),
      },
      actionApprovalRule: { createManyAndReturn: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "other-member",
        answer: "always",
      }),
    ).resolves.toBe(false);

    expect(tx.run.updateMany).not.toHaveBeenCalled();
    expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("persists allow_run_web_read on the current run without creating an approval rule", async () => {
    const historyEvidence = {
      search: [{ threadId: "other-chat", messageId: "other-message" }],
      originals: [],
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          seq: 2,
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "effect-1",
              approvalReason: "cross_chat_history",
              text: "Review before web_search",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "allow_run_web_read", label: "Allow web lookups for this run" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({
          botId: "bot-1",
          userId: "user-1",
          origin: "human",
          trigger: "user",
          historySourceReferences: historyEvidence,
        }),
        findUnique: vi.fn().mockResolvedValue({ userId: "user-1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      externalEffect: {
        findFirst: vi.fn().mockResolvedValue({
          id: "effect-1",
          status: "intended",
          kind: "web_search",
          request: { query: "weather" },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      actionApprovalRule: {
        findMany: vi.fn().mockResolvedValue([]),
        createManyAndReturn: vi.fn(),
      },
      space: { findUniqueOrThrow: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      task: { updateMany: vi.fn() },
      thread: { update: vi.fn().mockResolvedValue({ nextMessageSeq: 3 }) },
      event: {
        create: vi.fn().mockResolvedValue({ seq: 3, threadId: "thread-1", createdAt: new Date() }),
      },
      auditEvent: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "allow_run_web_read",
      }),
    ).resolves.toBe(true);

    expect(tx.run.updateMany).toHaveBeenCalledWith({
      where: {
        id: "run-1",
        spaceId: "workspace-1",
        threadId: "thread-1",
        status: "waiting_input",
      },
      data: expect.objectContaining({
        status: "queued",
        historySourceReferences: { ...historyEvidence, webReadApproved: true },
      }),
    });
    expect(tx.externalEffect.update).toHaveBeenCalledWith({
      where: { id: "effect-1" },
      data: { status: "approved" },
    });
    expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.auditEvent.createMany).toHaveBeenCalledExactlyOnceWith({
      skipDuplicates: true,
      data: [
        expect.objectContaining({
          id: "approval.decided:effect-1",
          outcome: "success",
          metadata: { decision: "allow_run_web_read" },
        }),
      ],
    });
  });

  it.each([
    { label: "wrong user", answeredByUserId: "other-user" },
    { label: "non-cross-chat card", approvalReason: "new_website" as const },
    { label: "non-web tool", kind: "shell", request: { command: "ls" } },
    { label: "connector envelope request", request: ["__catalog__", "web_search", {}] },
    { label: "missing history evidence", historySourceReferences: null },
    { label: "non-human origin", origin: "bot_peer" },
    { label: "routine trigger", trigger: "routine" },
    { label: "voice call answer", clientNonce: "call:abc:1" },
    {
      label: "matching require_approval rule",
      rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "web_search" }],
    },
  ])("rejects allow_run_web_read when $label", async (scenario) => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          seq: 2,
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "effect-1",
              approvalReason: scenario.approvalReason ?? "cross_chat_history",
              text: "Review before action",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "allow_run_web_read", label: "Allow web lookups for this run" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({
          botId: "bot-1",
          userId: "user-1",
          origin: scenario.origin ?? "human",
          trigger: scenario.trigger ?? "user",
          historySourceReferences:
            "historySourceReferences" in scenario
              ? scenario.historySourceReferences
              : {
                  search: [{ threadId: "other-chat", messageId: "other-message" }],
                  originals: [],
                },
        }),
        updateMany: vi.fn(),
      },
      externalEffect: {
        findFirst: vi.fn().mockResolvedValue({
          id: "effect-1",
          status: "intended",
          kind: scenario.kind ?? "web_search",
          request: scenario.request ?? { query: "weather" },
        }),
        update: vi.fn(),
      },
      actionApprovalRule: {
        findMany: vi.fn().mockResolvedValue(scenario.rules ?? []),
        createManyAndReturn: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: scenario.answeredByUserId ?? "user-1",
        answer: "allow_run_web_read",
        ...(scenario.clientNonce ? { clientNonce: scenario.clientNonce } : {}),
      }),
    ).resolves.toBe(false);

    expect(tx.run.updateMany).not.toHaveBeenCalled();
    expect(tx.externalEffect.update).not.toHaveBeenCalled();
    expect(tx.actionApprovalRule.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("does not queue a run when an approval card has no matching effect", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "missing-effect",
              text: "Review before writing",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1" }),
        updateMany: vi.fn(),
      },
      externalEffect: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "allow",
      }),
    ).resolves.toBe(false);
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });

  it("does not queue a run for an action that the approval card did not offer", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              approvalEffectId: "effect-1",
              text: "Review before writing",
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1" }),
        updateMany: vi.fn(),
      },
      externalEffect: { findFirst: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "always",
      }),
    ).resolves.toBe(false);
    expect(tx.externalEffect.findFirst).not.toHaveBeenCalled();
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });

  it("rejects an already answered prompt without queuing the run", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [{ kind: "ask", text: "Which city?", status: "answered", answer: "Paris" }],
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1" }),
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "Rome",
      }),
    ).resolves.toBe(false);
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { name: "example_api", origin: "https://api.example.test", auth: { type: "bearer" } },
  ])("stores secret asks without writing plaintext to the task prompt (%j)", async (credential) => {
    const fanout = new TestFanout();
    const store = vi.fn().mockResolvedValue(undefined);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "Enter your code",
              input: "secret",
              purpose: "api_key",
              ...(credential ? { credential } : {}),
              status: "pending",
            },
          ],
        }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      task: { updateMany: vi.fn() },
      externalEffect: {
        findUnique: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "user-1",
          answer: "123456",
        },
        fanout,
        { store },
      ),
    ).resolves.toBe(true);

    expect(store).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        plaintext: "123456",
        botId: "bot-1",
        userId: "user-1",
        spaceId: "workspace-1",
        credential,
      }),
    );
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(JSON.stringify(tx.event.create.mock.calls)).not.toContain("123456");
    expect(tx.externalEffect.updateMany).toHaveBeenCalledWith({
      where: {
        runId: "run-1",
        spaceId: "workspace-1",
        kind: "request_secret",
        status: "intended",
      },
      data: {
        status: "approved",
        ...(credential ? { result: { credentialSaved: credential } } : {}),
      },
    });
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Enter your code",
            input: "secret",
            purpose: "api_key",
            ...(credential ? { credential } : {}),
            status: "answered",
            answer: "",
          },
        ],
      },
    });
  });

  describe("private checkpoint secret binding", () => {
    const scope = {
      runId: "run-1",
      spaceId: "workspace-1",
      kind: "runtime_checkpoint",
      status: "runtime_checkpoint",
    };
    const binding = {
      ...scope,
      request: { pendingSecretEffectId: "selected-secret-effect" },
      result: "saved-private-turn",
    };
    const credential = {
      name: "selected_api",
      origin: "https://api.example.test",
      auth: { type: "bearer" },
    };
    function boundAnswerFixture(checkpoint: unknown = binding, count = 1) {
      const store = vi.fn().mockResolvedValue(undefined);
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        run: {
          findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
          findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                text: "Selected key",
                input: "secret",
                purpose: "api_key",
                credential,
                status: "pending",
              },
            ],
          }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        task: { updateMany: vi.fn() },
        externalEffect: {
          findUnique: vi.fn().mockResolvedValue(checkpoint),
          updateMany: vi.fn().mockResolvedValue({ count }),
        },
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const answer = () =>
        answerRunInput(
          prisma,
          {
            spaceId: "workspace-1",
            threadId: "thread-1",
            runId: "run-1",
            messageId: "message-1",
            answeredByUserId: "user-1",
            answer: "synthetic-selected-value",
          },
          new TestFanout(),
          { store },
        );
      return { tx, store, answer };
    }

    it("authorizes only the server-bound intended effect in the same Run and Space", async () => {
      const f = boundAnswerFixture();
      await expect(f.answer()).resolves.toBe(true);
      expect(f.tx.externalEffect.updateMany).toHaveBeenCalledWith({
        where: {
          id: "selected-secret-effect",
          runId: "run-1",
          spaceId: "workspace-1",
          kind: "request_secret",
          status: "intended",
        },
        data: { status: "approved", result: { credentialSaved: credential } },
      });
      expect(f.tx.externalEffect.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
        f.store.mock.invocationCallOrder[0]!,
      );
      expect(f.tx.task.updateMany).not.toHaveBeenCalled();
      expect(JSON.stringify(f.tx.event.create.mock.calls)).not.toContain(
        "synthetic-selected-value",
      );
    });

    it.each([
      { ...binding, runId: "other-run" },
      { ...binding, spaceId: "other-space" },
      { ...binding, kind: "request_secret" },
      { ...binding, status: "completed" },
      { ...binding, request: {} },
      { ...binding, request: { pendingSecretEffectId: "" } },
      { ...binding, request: { pendingSecretEffectId: 1 } },
      { ...binding, request: { ...binding.request, capture: "unknown" }, result: null },
      { ...binding, request: { ...binding.request, capture: "none" } },
      {
        ...binding,
        request: { ...binding.request, capture: "none", unexpected: true },
        result: null,
      },
      { ...binding, result: null },
      { ...binding, request: { ...binding.request, unexpected: true } },
    ])(
      "refuses present invalid binding before storing or authorizing the value (%j)",
      async (row) => {
        const f = boundAnswerFixture(row);
        await expect(f.answer()).rejects.toThrow("secret binding");
        expect(f.store).not.toHaveBeenCalled();
        expect(f.tx.externalEffect.updateMany).not.toHaveBeenCalled();
        expect(f.tx.message.update).not.toHaveBeenCalled();
        expect(f.tx.event.create).not.toHaveBeenCalled();
      },
    );

    it("propagates binding storage failure before secret storage rather than approving every intended effect", async () => {
      const f = boundAnswerFixture();
      const failure = new Error("fixture binding read failed");
      f.tx.externalEffect.findUnique.mockRejectedValueOnce(failure);
      await expect(f.answer()).rejects.toBe(failure);
      expect(f.store).not.toHaveBeenCalled();
      expect(f.tx.externalEffect.updateMany).not.toHaveBeenCalled();
    });

    it.each([0, 2])(
      "throws when the exact bound intended effect update count is %s",
      async (count) => {
        const f = boundAnswerFixture(binding, count);
        await expect(f.answer()).rejects.toThrow("Protected input request changed");
        expect(f.store).toHaveBeenCalledOnce();
        expect(f.tx.message.update).not.toHaveBeenCalled();
        expect(f.tx.event.create).not.toHaveBeenCalled();
      },
    );

    it("preserves the existing bulk secret-answer contract only when no checkpoint exists", async () => {
      const f = boundAnswerFixture(null, 2);
      await expect(f.answer()).resolves.toBe(true);
      expect(f.tx.externalEffect.updateMany).toHaveBeenCalledWith({
        where: {
          runId: "run-1",
          spaceId: "workspace-1",
          kind: "request_secret",
          status: "intended",
        },
        data: { status: "approved", result: { credentialSaved: credential } },
      });
    });
  });

  it("does not let another workspace member save a credential as the run owner", async () => {
    const store = vi.fn();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "owner" }),
        updateMany: vi.fn(),
      },
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "API key",
              input: "secret",
              status: "pending",
              credential: {
                name: "example_api",
                origin: "https://api.example.test",
                auth: { type: "bearer" },
              },
            },
          ],
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          runId: "run-1",
          messageId: "message-1",
          answeredByUserId: "other-member",
          answer: "fake-key",
        },
        new TestFanout(),
        { store },
      ),
    ).toBe(false);
    expect(store).not.toHaveBeenCalled();
    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });

  describe("login cards", () => {
    const login = {
      name: "site_login",
      origin: "https://login.example.test",
      auth: { type: "login" },
    };
    function loginFixture(credential: object = login) {
      const store = vi.fn().mockResolvedValue(undefined);
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
        message: {
          findFirst: vi.fn().mockResolvedValue({
            id: "message-1",
            blocks: [
              {
                kind: "ask",
                text: "Sign in",
                input: "secret",
                purpose: "password",
                credential,
                status: "pending",
              },
            ],
          }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        run: {
          findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
          findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        task: { updateMany: vi.fn() },
        externalEffect: {
          findUnique: vi.fn().mockResolvedValue(null),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 10 }) },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const answer = (username?: string, password = "fake-password-1") =>
        answerRunInput(
          prisma,
          {
            spaceId: "workspace-1",
            threadId: "thread-1",
            runId: "run-1",
            messageId: "message-1",
            answeredByUserId: "user-1",
            answer: password,
            ...(username !== undefined ? { username } : {}),
          },
          new TestFanout(),
          { store },
        );
      return { store, tx, answer };
    }

    it("stores the username and password together and records neither", async () => {
      const { store, tx, answer } = loginFixture();
      await expect(answer("  fake-user@example.test ")).resolves.toBe(true);
      expect(store).toHaveBeenCalledWith(
        expect.objectContaining({
          credential: login,
          plaintext: encodeLoginSecret({
            username: "fake-user@example.test",
            password: "fake-password-1",
          }),
        }),
      );
      const recorded = JSON.stringify([tx.event.create.mock.calls, tx.message.update.mock.calls]);
      expect(recorded).not.toContain("fake-user@example.test");
      expect(recorded).not.toContain("fake-password-1");
    });

    it.each(["", "   "])("requires a username (%j)", async (username) => {
      const { store, tx, answer } = loginFixture();
      await expect(answer(username)).resolves.toBe(false);
      await expect(answer()).resolves.toBe(false);
      expect(store).not.toHaveBeenCalled();
      expect(tx.run.updateMany).not.toHaveBeenCalled();
    });

    it("rejects an oversized password before queueing, not with an internal error", async () => {
      const { store, tx, answer } = loginFixture();
      await expect(answer("fake-user", "x".repeat(4097))).resolves.toBe(false);
      expect(store).not.toHaveBeenCalled();
      expect(tx.run.updateMany).not.toHaveBeenCalled();
    });

    it("rejects a username on a card that is not a login", async () => {
      const { store, answer } = loginFixture({ ...login, auth: { type: "bearer" } });
      await expect(answer("fake-user")).resolves.toBe(false);
      expect(store).not.toHaveBeenCalled();
    });
  });

  it("rejects secret asks when no run secret writer is configured", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "thread-1" }]),
      message: {
        findFirst: vi.fn().mockResolvedValue({
          id: "message-1",
          blocks: [
            {
              kind: "ask",
              text: "Enter your code",
              input: "secret",
              status: "pending",
            },
          ],
        }),
      },
      run: {
        findFirst: vi.fn().mockResolvedValue({ botId: "bot-1", userId: "user-1" }),
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      answerRunInput(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        runId: "run-1",
        messageId: "message-1",
        answeredByUserId: "user-1",
        answer: "123456",
      }),
    ).resolves.toBe(false);

    expect(tx.run.updateMany).not.toHaveBeenCalled();
  });
});

describe("sendUserMessage", () => {
  it("creates the message, run, and event in one transaction and publishes once", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn(),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      run: {
        create: vi.fn().mockResolvedValue({ id: "run-1" }),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
          runId: "run-1",
        })),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          userId: "user-1",
          blocks: [{ kind: "text", text: "hello" }],
          prompt: "hello",
          trigger: "user",
          clientNonce: "nonce-1",
          linkMessageToRun: true,
        },
        fanout,
      ),
    ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: "task-1", runId: "run-1" });

    expect(tx.run.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          trigger: "user",
          clientNonce: "send:message-1",
          sourceMessageId: "message-1",
        }),
      }),
    );
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: { runId: "run-1" },
    });
    expect(tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "thread.message.created", runId: "run-1" }),
      }),
    );
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 8 }));
  });

  it.each(["credential-webhook", null])(
    "pins the captured inbound model without replacing its connection: %s",
    async (modelCredentialId) => {
      const tx = {
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: "routine-1",
              modelProvider: "openai-compatible",
              modelId: "private-model",
              modelCredentialId,
              thinkingLevel: "low",
            },
          ])
          .mockResolvedValueOnce([{ id: "credential-webhook" }]),
        thread: {
          update: vi
            .fn()
            .mockResolvedValueOnce({ nextMessageSeq: 5 })
            .mockResolvedValueOnce({ nextEventSeq: 9 }),
        },
        message: {
          create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
          update: vi.fn(),
        },
        task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
        run: {
          create: vi.fn().mockResolvedValue({ id: "run-1" }),
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
        },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
            runId: "run-1",
          })),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "ping" }],
        prompt: "ping",
        trigger: "webhook",
        modelPin: {
          routineIds: ["routine-1"],
          modelProvider: "openai-compatible",
          modelId: "private-model",
          modelCredentialId,
          thinkingLevel: "low",
        },
      });

      expect(tx.$queryRaw).toHaveBeenCalledTimes(modelCredentialId ? 2 : 1);
      expect(tx.run.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            trigger: "webhook",
            modelProvider: "openai-compatible",
            modelId: "private-model",
            modelCredentialId,
            thinkingLevel: "low",
            modelPinned: true,
          }),
        }),
      );
    },
  );

  it.each([
    "second connection",
    "second model",
    "second provider",
    "second thinking",
    "missing routine",
    "retired credential",
  ])("rejects stale inbound capture before any message/Run writes: %s", async (change) => {
    const original = {
      modelProvider: "openai-compatible",
      modelId: "private-model",
      modelCredentialId: "credential-webhook",
      thinkingLevel: "low",
    };
    const rows = [
      { id: "routine-1", ...original },
      {
        id: "routine-2",
        ...original,
        ...(change === "second connection" ? { modelCredentialId: "replacement" } : {}),
        ...(change === "second model" ? { modelId: "other-model" } : {}),
        ...(change === "second provider" ? { modelProvider: "other-provider" } : {}),
        ...(change === "second thinking" ? { thinkingLevel: "high" } : {}),
      },
    ].slice(0, change === "missing routine" ? 1 : 2);
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce(
          change === "retired credential" ? [] : [{ id: "credential-webhook" }],
        ),
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn(),
      },
      task: { create: vi.fn().mockResolvedValue({ id: "task-1" }) },
      run: {
        create: vi.fn().mockResolvedValue({ id: "run-1" }),
        findMany: vi.fn().mockResolvedValue([]),
        findUnique: vi.fn().mockResolvedValue({ status: "queued" }),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
          runId: "run-1",
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    await expect(
      sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "ping" }],
        prompt: "ping",
        trigger: "webhook",
        modelPin: { ...original, routineIds: ["routine-2", "routine-1"] },
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(tx.message.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
  });

  it("persists steering instead of starting a parallel run when the bot is busy", async () => {
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      steeringMessage: { create: vi.fn() },
      task: { create: vi.fn() },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-0", taskId: "task-0", trigger: "user" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "running" }),
        create: vi.fn(),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "hello" }],
        prompt: "hello",
        trigger: "follow_up",
      }),
    ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: null, runId: "run-0" });

    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "message-1" },
      data: { runId: "run-0" },
    });
    expect(tx.steeringMessage.create).toHaveBeenCalledWith({
      data: { messageId: "message-1", botId: "bot-1", userId: "user-1", runId: "run-0" },
    });
  });

  it("keeps an agreed inbound model on steering while a routine run is busy", async () => {
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: "routine-1",
            modelProvider: "openai-compatible",
            modelId: "private-model",
            modelCredentialId: "credential-webhook",
            thinkingLevel: "low",
          },
        ])
        .mockResolvedValueOnce([{ id: "credential-webhook" }]),
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn().mockResolvedValue({ id: "message-1" }),
      },
      steeringMessage: { create: vi.fn() },
      task: { create: vi.fn() },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "run-routine", taskId: "task-routine", trigger: "routine" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "running" }),
        create: vi.fn(),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await sendUserMessage(prisma, {
      spaceId: "workspace-1",
      threadId: "thread-1",
      botId: "bot-1",
      userId: "user-1",
      blocks: [{ kind: "text", text: "ping" }],
      prompt: "ping",
      trigger: "webhook",
      modelPin: {
        routineIds: ["routine-1"],
        modelProvider: "openai-compatible",
        modelId: "private-model",
        modelCredentialId: "credential-webhook",
        thinkingLevel: "low",
      },
    });

    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.create).toHaveBeenCalledWith({
      data: {
        messageId: "message-1",
        botId: "bot-1",
        userId: "user-1",
        runId: null,
        modelProvider: "openai-compatible",
        modelId: "private-model",
        modelCredentialId: "credential-webhook",
        thinkingLevel: "low",
      },
    });
  });

  it("keeps an inbound message pending while the creation intro is active", async () => {
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn(),
      },
      steeringMessage: { create: vi.fn() },
      task: { create: vi.fn() },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "intro-run", taskId: "intro-task", trigger: "created" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "running", startedAt: new Date() }),
        create: vi.fn(),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "Check the inbox" }],
        prompt: "Check the inbox",
        trigger: "user",
      }),
    ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: null, runId: "intro-run" });

    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.create).toHaveBeenCalledWith({
      data: { messageId: "message-1", botId: "bot-1", userId: "user-1", runId: null },
    });
  });

  it("keeps a messaging inbound's origin on the hold behind the creation intro", async () => {
    const tx = {
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 9 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
        update: vi.fn(),
      },
      steeringMessage: { create: vi.fn() },
      task: { create: vi.fn() },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "intro-run", taskId: "intro-task", trigger: "created" }]),
        findUnique: vi.fn().mockResolvedValue({ status: "running", startedAt: new Date() }),
        create: vi.fn(),
      },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "Check the inbox" }],
        prompt: "Check the inbox",
        trigger: "messaging",
        clientNonce: "messaging:slack:handle-1",
      }),
    ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: null, runId: "intro-run" });

    expect(tx.run.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.create).toHaveBeenCalledWith({
      data: {
        messageId: "message-1",
        botId: "bot-1",
        userId: "user-1",
        runId: null,
        originTrigger: "messaging",
      },
    });
  });

  it.each([
    ...(["routine", "webhook", "created", "bot_message", "tickets"] as const).flatMap((trigger) =>
      (["messaging", "follow_up", "webhook"] as const).map((incoming) => ({
        trigger,
        incoming,
        status: "waiting_takeover",
        newRun: true,
      })),
    ),
    ...(["messaging", "follow_up"] as const).map((incoming) => ({
      trigger: "user",
      incoming,
      status: "waiting_takeover",
      newRun: false,
    })),
    { trigger: "user", incoming: "webhook" as const, status: "waiting_takeover", newRun: true },
    { trigger: "user", incoming: "webhook" as const, status: "running", newRun: false },
    { trigger: "user", incoming: "messaging" as const, status: "waiting_input", newRun: false },
    { trigger: "user", incoming: "messaging" as const, status: "waiting_limit", newRun: false },
    { trigger: "user", incoming: "webhook" as const, status: "waiting_limit", newRun: false },
    {
      trigger: "bot_message",
      incoming: "messaging" as const,
      status: "waiting_limit",
      newRun: true,
    },
    { trigger: "tickets", incoming: "webhook" as const, status: "waiting_limit", newRun: true },
    ...(
      [
        "routine",
        "webhook",
        "created",
        "bot_message",
        "tickets",
        "user",
        "follow_up",
        "messaging",
      ] as const
    ).map((trigger) => ({
      trigger,
      incoming: "messaging" as const,
      status: "queued",
      newRun: false,
    })),
  ])(
    "routes message producers around paused work ($trigger/$status <- $incoming)",
    async ({ trigger, incoming, status, newRun }) => {
      const held =
        status === "waiting_limit" ||
        ["routine", "webhook", "created", "bot_message", "tickets"].some(
          (value) => value === trigger,
        );
      const waiting = { id: "old-run", taskId: "old-task", trigger, status };
      const tx = {
        thread: {
          update: vi.fn().mockResolvedValue({ nextMessageSeq: 5, nextEventSeq: 9 }),
        },
        message: {
          create: vi
            .fn()
            .mockResolvedValue({ id: "message-1", seq: 4, clientNonce: "inbound-nonce" }),
          update: vi.fn(),
        },
        steeringMessage: { create: vi.fn() },
        task: { create: vi.fn().mockResolvedValue({ id: "new-task" }), update: vi.fn() },
        run: {
          findMany: vi.fn().mockResolvedValue([waiting]),
          findUnique: vi.fn().mockResolvedValue({ status: newRun ? "queued" : status }),
          create: vi.fn().mockResolvedValue({ id: "new-run", status: "queued" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;
      const result = await sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "What is the status?" }],
        prompt: "What is the status?",
        trigger: incoming,
        clientNonce: "inbound-nonce",
        linkMessageToRun: true,
      });
      expect(result).toEqual({
        messageId: "message-1",
        seq: 4,
        taskId: newRun ? "new-task" : null,
        runId: newRun ? "new-run" : waiting.id,
      });
      if (newRun) {
        expect(tx.task.create).toHaveBeenCalledOnce();
        expect(tx.run.create).toHaveBeenCalledExactlyOnceWith({
          data: {
            spaceId: "workspace-1",
            threadId: "thread-1",
            botId: "bot-1",
            userId: "user-1",
            taskId: "new-task",
            status: "queued",
            trigger: incoming,
            clientNonce: "send:message-1",
            sourceMessageId: "message-1",
          },
        });
        expect(tx.steeringMessage.create).not.toHaveBeenCalled();
        expect(tx.run.updateMany).not.toHaveBeenCalled();
      } else {
        expect(tx.task.create).not.toHaveBeenCalled();
        expect(tx.run.create).not.toHaveBeenCalled();
        expect(tx.steeringMessage.create).toHaveBeenCalledExactlyOnceWith({
          data: {
            messageId: "message-1",
            botId: "bot-1",
            userId: "user-1",
            runId: held ? null : waiting.id,
            ...(held && incoming === "messaging" ? { originTrigger: "messaging" } : {}),
          },
        });
        if (status === "waiting_takeover" || (status === "queued" && !held)) {
          expect(tx.run.updateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: waiting.id, status },
            data: { wakeAt: expect.any(Date) },
          });
        } else {
          expect(tx.run.updateMany).not.toHaveBeenCalled();
        }
      }
      expect(tx.task.update).not.toHaveBeenCalled();
      expect(tx.message.update).toHaveBeenCalledWith({
        where: { id: "message-1" },
        data: { runId: newRun ? "new-run" : waiting.id },
      });
      if (status === "waiting_takeover") {
        expect(tx.run.findMany).toHaveBeenCalledExactlyOnceWith({
          where: {
            threadId: "thread-1",
            botId: "bot-1",
            status: { in: [...ACTIVE_RUN_STATUSES] },
          },
          select: { id: true, taskId: true, trigger: true, status: true },
        });
      }
      expect(waiting).toEqual({ id: "old-run", taskId: "old-task", trigger, status });
    },
  );

  it.each(["routine", "bot_message"])(
    "keeps the message pending behind a %s turn",
    async (trigger) => {
      const tx = {
        thread: {
          update: vi
            .fn()
            .mockResolvedValueOnce({ nextMessageSeq: 5 })
            .mockResolvedValueOnce({ nextEventSeq: 9 }),
        },
        message: {
          create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        steeringMessage: { create: vi.fn() },
        task: { create: vi.fn() },
        run: {
          findMany: vi
            .fn()
            .mockResolvedValue([{ id: "run-routine", taskId: "task-routine", trigger }]),
          findUnique: vi.fn().mockResolvedValue({ status: "running" }),
          create: vi.fn(),
        },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        sendUserMessage(prisma, {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          userId: "user-1",
          blocks: [{ kind: "text", text: "hello" }],
          prompt: "hello",
          trigger: "messaging",
        }),
      ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: null, runId: "run-routine" });

      expect(tx.run.create).not.toHaveBeenCalled();
      // No run on the steering row: background work never claims it; its continuation does.
      // The inbound stays messaging so that continuation is mirrored back to the app.
      expect(tx.steeringMessage.create).toHaveBeenCalledWith({
        data: {
          messageId: "message-1",
          botId: "bot-1",
          userId: "user-1",
          runId: null,
          originTrigger: "messaging",
        },
      });
    },
  );

  it.each(["webhook", "bot_message"])(
    "steers the conversation beside a parallel %s turn",
    async (trigger) => {
      const tx = {
        thread: {
          update: vi
            .fn()
            .mockResolvedValueOnce({ nextMessageSeq: 5 })
            .mockResolvedValueOnce({ nextEventSeq: 9 }),
        },
        message: {
          create: vi.fn().mockResolvedValue({ id: "message-1", seq: 4 }),
          update: vi.fn().mockResolvedValue({ id: "message-1" }),
        },
        steeringMessage: { create: vi.fn() },
        task: { create: vi.fn() },
        run: {
          findMany: vi.fn().mockResolvedValue([
            { id: "run-webhook", taskId: "task-webhook", trigger },
            { id: "run-user", taskId: "task-user", trigger: "user" },
          ]),
          findUnique: vi.fn().mockResolvedValue({ status: "running" }),
          create: vi.fn(),
        },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        sendUserMessage(prisma, {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          userId: "user-1",
          blocks: [{ kind: "text", text: "hello" }],
          prompt: "hello",
          trigger: "messaging",
        }),
      ).resolves.toEqual({ messageId: "message-1", seq: 4, taskId: null, runId: "run-user" });

      expect(tx.steeringMessage.create).toHaveBeenCalledWith({
        data: { messageId: "message-1", botId: "bot-1", userId: "user-1", runId: "run-user" },
      });
    },
  );

  it("answers an ordinary waiting_input ask_user card from a verified owner IM DM and resumes the run", async () => {
    const pendingAskMessage = {
      id: "msg-ask-1",
      seq: 3,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          status: "pending",
          text: "Which approach should I use?",
          actions: [
            { id: "choice-1", label: "Plan A" },
            { id: "choice-2", label: "Plan B" },
          ],
        },
      ],
      replyToMessageId: null,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "row-1" }]),
      messagingOutbound: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 10 })
          .mockResolvedValueOnce({ nextEventSeq: 11 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "msg-user-4", seq: 4 }),
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([pendingAskMessage]),
        findFirst: vi.fn().mockResolvedValue(pendingAskMessage),
      },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "run-wait", taskId: "task-wait", trigger: "messaging", status: "waiting_input" },
          ]),
        findUnique: vi
          .fn()
          .mockResolvedValue({ sourceMessage: { blocks: [{ kind: "text", text: "start" }] } }),
        findFirst: vi.fn().mockResolvedValue({
          botId: "bot-1",
          userId: "user-1",
          origin: "human",
          workPoolScope: null,
          parentRunId: null,
          memberGrant: null,
          collaborationMessageId: null,
          collaborationSourceBotId: null,
          collaborationSourceSpaceId: null,
          checkpoint: null,
          quotaWait: false,
          trigger: "messaging",
          holdingId: null,
          peerRequestRunId: null,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      task: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      steeringMessage: { create: vi.fn() },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const prisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "2" }],
        prompt: '{"provider":"feishu","text":"2"}',
        trigger: "messaging",
        clientNonce: "messaging:feishu:m-2",
        messagingReceiptKey: "inbound:feishu:m-2",
        messagingOwnerIdentityId: "mi-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-user-4",
      seq: 4,
      taskId: "task-wait",
      runId: "run-wait",
    });

    expect(tx.steeringMessage.create).not.toHaveBeenCalled();
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-wait" } } },
      data: { prompt: expect.stringContaining("Selected choice choice-2: Plan B") },
    });
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "msg-ask-1" },
      data: {
        blocks: [
          expect.objectContaining({
            kind: "ask",
            status: "answered",
            answer: "choice-2",
          }),
        ],
      },
    });
    expect(tx.message.update).toHaveBeenCalledWith({
      where: { id: "msg-user-4" },
      data: { runId: "run-wait" },
    });
  });

  it("refuses to answer approval, secret, or group channel_message waiting runs from IM DM and falls back to steering", async () => {
    for (const scenario of ["approval", "secret", "group_channel"] as const) {
      const pendingBlock =
        scenario === "approval"
          ? {
              kind: "ask",
              status: "pending",
              text: "Approve email send?",
              approvalEffectId: "eff-1",
              actions: [
                { id: "allow", label: "Allow" },
                { id: "deny", label: "Deny" },
              ],
            }
          : scenario === "secret"
            ? { kind: "ask", status: "pending", text: "Enter API key", input: "secret" }
            : { kind: "ask", status: "pending", text: "Which option?" };
      const pendingAskMessage = {
        id: "msg-ask-1",
        seq: 3,
        role: "bot",
        blocks: [pendingBlock],
        replyToMessageId: null,
      };
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "row-1" }]),
        messagingOutbound: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        thread: {
          update: vi
            .fn()
            .mockResolvedValueOnce({ nextMessageSeq: 5 })
            .mockResolvedValueOnce({ nextEventSeq: 10 }),
        },
        message: {
          create: vi.fn().mockResolvedValue({ id: "msg-user-4", seq: 4 }),
          update: vi.fn().mockResolvedValue({}),
          findMany: vi.fn().mockResolvedValue([pendingAskMessage]),
          findFirst: vi.fn().mockResolvedValue(pendingAskMessage),
        },
        run: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "run-wait",
              taskId: "task-wait",
              trigger: "messaging",
              status: "waiting_input",
            },
          ]),
          findUnique: vi.fn().mockResolvedValue({
            sourceMessage: {
              blocks:
                scenario === "group_channel"
                  ? [{ kind: "channel_message", channelId: "ch-1", text: "group" }]
                  : [{ kind: "text", text: "dm" }],
            },
          }),
          updateMany: vi.fn(),
        },
        task: { updateMany: vi.fn() },
        steeringMessage: { create: vi.fn() },
        event: {
          create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
            ...event(data.seq),
            type: data.type,
          })),
        },
      };
      const prisma = {
        message: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        sendUserMessage(prisma, {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          userId: "user-1",
          blocks: [{ kind: "text", text: "allow" }],
          prompt: '{"provider":"feishu","text":"allow"}',
          trigger: "messaging",
          clientNonce: `messaging:feishu:${scenario}`,
          messagingReceiptKey: `inbound:feishu:${scenario}`,
          messagingOwnerIdentityId: "mi-1",
        }),
      ).resolves.toEqual({
        messageId: "msg-user-4",
        seq: 4,
        taskId: null,
        runId: "run-wait",
      });

      expect(tx.task.updateMany).not.toHaveBeenCalled();
      expect(tx.steeringMessage.create).toHaveBeenCalledOnce();
    }
  });

  it("answers multi-select asks with canonical choice IDs, supports attachment-only answers, refuses in-app user waiting runs, and replays accurately via durable update events", async () => {
    // 1. Multi-select IM DM answer ("1, 3") stores canonical choice-multiple IDs and restores unredacted checkpoint labels.
    const multiAskMsg = {
      id: "msg-multi-1",
      seq: 3,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          status: "pending",
          text: "Pick environments",
          actions: [
            { id: "choice-multiple-1", label: "Staging" },
            { id: "choice-multiple-2", label: "QA" },
            { id: "choice-multiple-3", label: "Prod" },
          ],
        },
      ],
      replyToMessageId: null,
    };
    const multiTx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "row-1" }]),
      messagingOutbound: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 10 })
          .mockResolvedValueOnce({ nextEventSeq: 11 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "msg-user-4", seq: 4 }),
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([multiAskMsg]),
        findFirst: vi.fn().mockResolvedValue(multiAskMsg),
      },
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "run-wait", taskId: "task-wait", trigger: "messaging", status: "waiting_input" },
          ]),
        findUnique: vi
          .fn()
          .mockResolvedValue({ sourceMessage: { blocks: [{ kind: "text", text: "dm" }] } }),
        findFirst: vi.fn().mockResolvedValue({
          botId: "bot-1",
          userId: "user-1",
          origin: "human",
          workPoolScope: null,
          parentRunId: null,
          memberGrant: null,
          collaborationMessageId: null,
          collaborationSourceBotId: null,
          collaborationSourceSpaceId: null,
          checkpoint: JSON.stringify({
            kind: "choice_ask_v1",
            actions: [
              { id: "choice-multiple-1", label: "Staging (full)" },
              { id: "choice-multiple-2", label: "QA" },
              { id: "choice-multiple-3", label: "Prod (full)" },
            ],
          }),
          quotaWait: false,
          trigger: "messaging",
          holdingId: null,
          peerRequestRunId: null,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      task: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      steeringMessage: { create: vi.fn() },
      event: {
        create: vi.fn(async ({ data }: { data: { seq: number; type: string } }) => ({
          ...event(data.seq),
          type: data.type,
        })),
      },
    };
    const multiPrisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof multiTx) => unknown) =>
        callback(multiTx),
      ),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(multiPrisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "1, 3" }],
        prompt: '{"provider":"feishu","text":"1, 3"}',
        trigger: "messaging",
        clientNonce: "messaging:feishu:multi-1",
        messagingReceiptKey: "inbound:feishu:multi-1",
        messagingOwnerIdentityId: "mi-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-user-4",
      seq: 4,
      taskId: "task-wait",
      runId: "run-wait",
    });

    expect(multiTx.message.update).toHaveBeenCalledWith({
      where: { id: "msg-multi-1" },
      data: {
        blocks: [
          expect.objectContaining({
            kind: "ask",
            status: "answered",
            answer: "choice-multiple-1,choice-multiple-3",
          }),
        ],
      },
    });
    expect(multiTx.task.updateMany).toHaveBeenCalledWith({
      where: { runs: { some: { id: "run-wait" } } },
      data: {
        prompt: expect.stringContaining('Selected choices: ["Staging (full)","Prod (full)"]'),
      },
    });

    // 2. Attachment-only IM DM answer resumes the run AND adds a steeringMessage for the image.
    const freeAskMsg = {
      id: "msg-free-1",
      seq: 3,
      role: "bot",
      blocks: [{ kind: "ask", status: "pending", text: "Share the screenshot" }],
      replyToMessageId: null,
    };
    const attachTx = {
      ...multiTx,
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 10 })
          .mockResolvedValueOnce({ nextEventSeq: 11 }),
      },
      message: {
        create: vi.fn().mockResolvedValue({ id: "msg-img-4", seq: 4 }),
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([freeAskMsg]),
        findFirst: vi.fn().mockResolvedValue(freeAskMsg),
      },
      steeringMessage: { create: vi.fn() },
    };
    const attachPrisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof attachTx) => unknown) =>
        callback(attachTx),
      ),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(attachPrisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [
          {
            kind: "image",
            artifactId: "art-1",
            name: "screen.png",
            mimeType: "image/png",
          },
        ],
        prompt: '{"provider":"feishu","text":"[image: screen.png]"}',
        trigger: "messaging",
        clientNonce: "messaging:feishu:img-1",
        messagingReceiptKey: "inbound:feishu:img-1",
        messagingOwnerIdentityId: "mi-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-img-4",
      seq: 4,
      taskId: "task-wait",
      runId: "run-wait",
    });
    expect(attachTx.steeringMessage.create).toHaveBeenCalledOnce();

    // 3. In-app `user` waiting run is NOT answered from IM DM (falls back to steering).
    const inAppTx = {
      ...multiTx,
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({ nextMessageSeq: 5 })
          .mockResolvedValueOnce({ nextEventSeq: 10 }),
      },
      run: {
        ...multiTx.run,
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "run-inapp", taskId: "task-inapp", trigger: "user", status: "waiting_input" },
          ]),
      },
      task: { updateMany: vi.fn() },
      steeringMessage: { create: vi.fn() },
    };
    const inAppPrisma = {
      message: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (callback: (client: typeof inAppTx) => unknown) =>
        callback(inAppTx),
      ),
    } as unknown as PrismaClient;

    await expect(
      sendUserMessage(inAppPrisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "yes" }],
        prompt: '{"provider":"feishu","text":"yes"}',
        trigger: "messaging",
        clientNonce: "messaging:feishu:inapp-1",
        messagingReceiptKey: "inbound:feishu:inapp-1",
        messagingOwnerIdentityId: "mi-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-user-4",
      seq: 4,
      taskId: null,
      runId: "run-inapp",
    });
    expect(inAppTx.task.updateMany).not.toHaveBeenCalled();
    expect(inAppTx.steeringMessage.create).toHaveBeenCalledOnce();

    // 4. replay() distinguishes answered replies (including attachment answers) from steered/cancelled replies via durable event.
    const answeredReplayPrisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          id: "msg-img-4",
          seq: 4,
          runId: "run-wait",
          sourceRuns: [],
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ id: "run-wait", taskId: "task-wait" }) },
      event: { findFirst: vi.fn().mockResolvedValue({ id: "ev-updated" }) },
    } as unknown as PrismaClient;
    await expect(
      sendUserMessage(answeredReplayPrisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "1" }],
        prompt: "1",
        trigger: "messaging",
        clientNonce: "messaging:feishu:img-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-img-4",
      seq: 4,
      taskId: "task-wait",
      runId: "run-wait",
    });

    const steeredReplayPrisma = {
      message: {
        findUnique: vi.fn().mockResolvedValue({
          id: "msg-steered-5",
          seq: 5,
          runId: "run-wait",
          sourceRuns: [],
        }),
      },
      run: { findUnique: vi.fn().mockResolvedValue({ id: "run-wait", taskId: "task-wait" }) },
      event: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    await expect(
      sendUserMessage(steeredReplayPrisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        userId: "user-1",
        blocks: [{ kind: "text", text: "steered" }],
        prompt: "steered",
        trigger: "messaging",
        clientNonce: "messaging:feishu:steered-1",
      }),
    ).resolves.toEqual({
      messageId: "msg-steered-5",
      seq: 5,
      taskId: null,
      runId: "run-wait",
    });
  });
});

describe("claimSteering", () => {
  it("claims pending messages for the fenced run in message order", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      run: { findFirst: vi.fn().mockResolvedValue({ id: "run-1" }) },
      steeringMessage: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "steer-1",
            messageId: "message-1",
            message: {
              seq: 5,
              blocks: [
                { kind: "text", text: "First" },
                {
                  kind: "image",
                  artifactId: "artifact-1",
                  name: "chart.png",
                  mimeType: "image/png",
                },
              ],
            },
          },
          {
            id: "steer-2",
            messageId: "message-2",
            message: { seq: 6, blocks: [{ kind: "text", text: "Second" }] },
          },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      claimSteering(prisma, {
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        leaseOwner: "worker-1",
        leaseFence: 2,
        seenIds: [],
      }),
    ).resolves.toEqual([
      {
        id: "steer-1",
        messageId: "message-1",
        text: "First\n[image: chart.png]",
        blocks: [
          { kind: "text", text: "First" },
          {
            kind: "image",
            artifactId: "artifact-1",
            name: "chart.png",
            mimeType: "image/png",
          },
        ],
      },
      {
        id: "steer-2",
        messageId: "message-2",
        text: "Second",
        blocks: [{ kind: "text", text: "Second" }],
      },
    ]);
    expect(tx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ leaseOwner: "worker-1", leaseFence: 2 }),
      }),
    );
    expect(tx.steeringMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["steer-1", "steer-2"] }, OR: [{ claimedAt: null }, { runId: null }] },
      data: { runId: "run-1", claimedAt: expect.any(Date) },
    });
  });

  it("keeps only authenticated owner steering in the fenced task context", async () => {
    const row = (
      id: string,
      userId = "owner",
      clientNonce: string | null = null,
      originTrigger: string | null = null,
    ) => ({
      id,
      messageId: id,
      userId,
      originTrigger,
      message: {
        role: "user",
        authorUserId: clientNonce ? null : userId,
        clientNonce,
        blocks: [{ kind: "text", text: id }],
      },
    });
    const rows = [
      row("owner-text"),
      row("already-linked"),
      row("other-user", "other"),
      row("direct-message", "owner", "messaging:external"),
      row("held-message", "owner", null, "messaging"),
      { ...row("webhook"), message: { ...row("webhook").message, authorUserId: null } },
      {
        ...row("mismatched-author"),
        message: { ...row("mismatched-author").message, authorUserId: "other" },
      },
      {
        ...row("channel"),
        message: { ...row("channel").message, blocks: [{ kind: "channel_message" }] },
      },
      { ...row("bot"), message: { ...row("bot").message, role: "bot" } },
    ];
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run", ownerMessageIds: ["already-linked"] }]),
      run: {
        findFirst: vi.fn().mockResolvedValue({ id: "run", trigger: "user", userId: "owner" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      steeringMessage: {
        findMany: vi.fn().mockResolvedValue(rows),
        updateMany: vi.fn().mockResolvedValue({ count: rows.length }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const claimed = await claimSteering(prisma, {
      threadId: "thread",
      botId: "bot",
      runId: "run",
      leaseOwner: "worker",
      leaseFence: 2,
      seenIds: ["already-read"],
    });
    expect(claimed.filter((item) => item.ownerInput).map((item) => item.id)).toEqual([
      "owner-text",
      "already-linked",
    ]);
    expect(tx.run.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "run", status: "running", leaseOwner: "worker", leaseFence: 2 },
      data: { ownerMessageIds: { push: ["owner-text"] } },
    });
    expect(tx.steeringMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          botId: "bot",
          id: { notIn: ["already-read"] },
          OR: [{ runId: null, originTrigger: null }, { runId: "run" }],
          message: { threadId: "thread" },
        }),
      }),
    );
  });

  it("does not claim steering into a tool-free creation intro", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ groupId: null }]),
      run: { findFirst: vi.fn().mockResolvedValue({ id: "intro-run", trigger: "created" }) },
      steeringMessage: {
        findMany: vi.fn(),
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      claimSteering(prisma, {
        threadId: "thread-1",
        botId: "bot-1",
        runId: "intro-run",
        leaseOwner: "worker-1",
        leaseFence: 2,
        seenIds: [],
      }),
    ).resolves.toEqual([]);
    expect(tx.steeringMessage.findMany).not.toHaveBeenCalled();
    expect(tx.steeringMessage.updateMany).not.toHaveBeenCalled();
  });

  it.each(["routine", "bot_message"])(
    "leaves pending user messages alone during %s",
    async (trigger) => {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([{ groupId: null }]),
        run: { findFirst: vi.fn().mockResolvedValue({ id: "run-routine", trigger }) },
        steeringMessage: {
          findMany: vi.fn().mockResolvedValue([]),
          updateMany: vi.fn(),
        },
      };
      const prisma = {
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      } as unknown as PrismaClient;

      await expect(
        claimSteering(prisma, {
          threadId: "thread-1",
          botId: "bot-1",
          runId: "run-routine",
          leaseOwner: "worker-1",
          leaseFence: 1,
          seenIds: [],
        }),
      ).resolves.toEqual([]);
      // Only steering addressed to this run; unassigned (pending) rows wait for the continuation.
      expect(tx.steeringMessage.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ runId: "run-routine" }] }),
        }),
      );
    },
  );

  it("leaves channel and in-app pending rows for a direct-message run", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ groupId: null }]),
      run: {
        findFirst: vi.fn().mockResolvedValue({
          id: "run-dm",
          trigger: "messaging",
          sourceMessage: { blocks: [{ kind: "text", text: "And privately?" }] },
        }),
      },
      steeringMessage: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await claimSteering(prisma, {
      threadId: "thread-1",
      botId: "bot-1",
      runId: "run-dm",
      leaseOwner: "worker-1",
      leaseFence: 1,
      seenIds: [],
    });

    expect(tx.steeringMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ runId: null, originTrigger: "messaging" }, { runId: "run-dm" }],
          message: {
            threadId: "thread-1",
            NOT: { blocks: { array_contains: [{ kind: "channel_message" }] } },
          },
        }),
      }),
    );
  });
});

describe("clearThread", () => {
  it.each([0, 42])("clears history at sequence %i", async (nextMessageSeq) => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      spaceMemoryConfig: { findUnique: vi.fn(async () => null) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({
            nextMessageSeq,
            historyCompactionGeneration: 0,
            memoryCleanupUnconfirmed: false,
            memoryCleanupIntents: [],
          })
          .mockResolvedValue({ nextEventSeq: 1 }),
      },
      run: {
        findMany: vi.fn().mockResolvedValue([{ id: "run-1", taskId: "task-1" }]),
        updateMany: vi.fn(),
        updateManyAndReturn: vi
          .fn()
          .mockResolvedValue([{ id: "run-1", spaceId: "workspace-1", userId: "user-1" }]),
      },
      attempt: { updateMany: vi.fn() },
      task: { updateMany: vi.fn() },
      computerExecutionLease: { updateMany: vi.fn() },
      computer: { updateMany: vi.fn() },
      message: { deleteMany: vi.fn() },
      event: {
        deleteMany: vi.fn(),
        create: vi.fn().mockResolvedValue({
          ...event(0),
          type: "thread.cleared",
        }),
      },
      bot: { update: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      clearThread(prisma, { spaceId: "workspace-1", threadId: "thread-1", botId: "bot-1" }, fanout),
    ).resolves.toMatchObject({
      event: { type: "thread.cleared" },
      cancelledRunIds: ["run-1"],
    });
    expect(tx.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(tx.run.updateMany).toHaveBeenCalledWith({
      where: {
        spaceId: "workspace-1",
        threadId: "thread-1",
        status: "failed",
        routineRetryAt: { not: null },
      },
      data: { routineRetryAt: null },
    });
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["run-1"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
    // Every deleted message counts as compacted, so compaction cannot summarize cleared history.
    expect(tx.thread.update).toHaveBeenCalledWith({
      where: { id: "thread-1" },
      data: {
        ...(nextMessageSeq > 0 ? { historyCompactedUpToSeq: nextMessageSeq - 1 } : {}),
        historyCompactionSummary: null,
        historyCompactionRetryAfterSeq: null,
        historyCompactionGeneration: { increment: 1 },
      },
    });
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 0 }));
  });

  it("scopes group clear lease cleanup to cancelled run ids", async () => {
    const fanout = new TestFanout();
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      spaceMemoryConfig: { findUnique: vi.fn(async () => null) },
      thread: {
        update: vi
          .fn()
          .mockResolvedValueOnce({
            nextMessageSeq: 3,
            historyCompactionGeneration: 0,
            memoryCleanupUnconfirmed: false,
            memoryCleanupIntents: [],
          })
          .mockResolvedValue({ nextEventSeq: 1 }),
      },
      run: {
        updateMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([
          { id: "group-run-1", taskId: "task-1" },
          { id: "group-run-2", taskId: "task-2" },
        ]),
        updateManyAndReturn: vi.fn().mockResolvedValue([
          { id: "group-run-1", spaceId: "workspace-1", userId: "user-1" },
          { id: "group-run-2", spaceId: "workspace-1", userId: "user-1" },
        ]),
      },
      attempt: { updateMany: vi.fn() },
      task: { updateMany: vi.fn() },
      computerExecutionLease: { updateMany: vi.fn() },
      computer: { updateMany: vi.fn() },
      message: { deleteMany: vi.fn() },
      event: {
        deleteMany: vi.fn(),
        create: vi.fn().mockResolvedValue({
          ...event(0),
          type: "thread.cleared",
        }),
      },
      chatGroup: { update: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      clearThread(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-group",
          botId: "bot-1",
          groupId: "group-1",
        },
        fanout,
      ),
    ).resolves.toMatchObject({ cancelledRunIds: ["group-run-1", "group-run-2"] });

    expect(tx.run.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          threadId: "thread-group",
          spaceId: "workspace-1",
        }),
      }),
    );
    expect(tx.computerExecutionLease.updateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["group-run-1", "group-run-2"] } },
      data: { expiresAt: new Date(0) },
    });
    expect(tx.computer.updateMany).toHaveBeenCalledWith({
      where: { executionRunId: { in: ["group-run-1", "group-run-2"] } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
    expect(tx.computerExecutionLease.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ botId: expect.anything() }) }),
    );
  });
});

describe("appendEvent", () => {
  it("does not persist output from a cancelled run after history was cleared", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-1",
          payload: { text: "stale" },
        },
        fanout,
      ),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.event.create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("reruns the whole transaction after a mid-write deadlock and publishes once", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const deadlock = Object.assign(new Error("write conflict or a deadlock"), { code: "P2034" });
    const created = { ...event(4), type: "thread.progress", runId: "run-1" };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 5 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      // The sequence already advanced when the insert deadlocks; Postgres rolls both back.
      event: { create: vi.fn().mockRejectedValueOnce(deadlock).mockResolvedValue(created) },
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      appendEvent(
        { $transaction: transaction } as unknown as PrismaClient,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-1",
          payload: { text: "progress" },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-1" });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(tx.thread.update).toHaveBeenCalledTimes(2);
    expect(tx.event.create).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("does not retry a run that can no longer write history", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 5 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn() },
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));

    await expect(
      appendEvent({ $transaction: transaction } as unknown as PrismaClient, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "thread.progress",
        runId: "run-1",
        payload: { text: "stale" },
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("lets a new active run write after the thread was cleared", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const created = {
      ...event(8),
      type: "thread.progress",
      runId: "run-2",
    };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 9 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-2",
          payload: { text: "fresh" },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-2" });
    expect(tx.event.create).toHaveBeenCalled();
    expect(publish).toHaveBeenCalled();
  });

  it("does not persist a split-emoji high surrogate that would crash JSON insert", async () => {
    const fanout = new TestFanout();
    const created = {
      ...event(3),
      type: "thread.progress",
      runId: "run-3",
      payload: { delta: "hello \uFFFD", streaming: true },
    };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 4 }) },
      run: {
        findUnique: vi.fn().mockResolvedValue({ status: "running" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    // Orphaned UTF-16 high surrogate (e.g. 😀 split across stream chunks as \uD83D alone).
    const orphanedHigh = "hello \uD83D";
    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "thread.progress",
          runId: "run-3",
          payload: { delta: orphanedHigh, streaming: true },
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "thread.progress", runId: "run-3" });

    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        payload: { delta: "hello \uFFFD", streaming: true },
      }),
    });
    const persisted = tx.event.create.mock.calls[0]![0].data.payload as { delta: string };
    // Postgres rejects unpaired surrogates in json; the sanitized form must not contain any.
    expect(persisted.delta).not.toMatch(/[\uD800-\uDFFF]/);
    expect(() => JSON.stringify(persisted)).not.toThrow();
  });

  it("persists run.cancelled for a run that is already cancelled", async () => {
    const fanout = new TestFanout();
    const publish = vi.spyOn(fanout, "publish");
    const created = { ...event(7), type: "run.cancelled", runId: "run-1" };
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "cancelled" }) },
      event: { create: vi.fn().mockResolvedValue(created) },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      appendEvent(
        prisma,
        {
          spaceId: "workspace-1",
          threadId: "thread-1",
          botId: "bot-1",
          type: "run.cancelled",
          runId: "run-1",
          payload: {},
        },
        fanout,
      ),
    ).resolves.toMatchObject({ type: "run.cancelled", runId: "run-1" });
    expect(tx.event.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "run.cancelled", runId: "run-1", seq: 7 }),
    });
    expect(publish).toHaveBeenCalledWith("thread:thread-1", JSON.stringify({ cursor: 7 }));
  });

  it("rejects run.cancelled while the run is not cancelled", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn().mockResolvedValue({ status: "running" }) },
      event: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      appendEvent(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "run.cancelled",
        runId: "run-1",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.event.create).not.toHaveBeenCalled();
  });

  it("rejects run.cancelled without a run", async () => {
    const tx = {
      thread: { update: vi.fn().mockResolvedValue({ nextEventSeq: 8 }) },
      run: { findUnique: vi.fn() },
      event: { create: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    await expect(
      appendEvent(prisma, {
        spaceId: "workspace-1",
        threadId: "thread-1",
        botId: "bot-1",
        type: "run.cancelled",
        payload: {},
      }),
    ).rejects.toThrow(RunHistoryWriteError);
    expect(tx.run.findUnique).not.toHaveBeenCalled();
    expect(tx.event.create).not.toHaveBeenCalled();
  });
});

// Account mentions are execution metadata. They must follow the existing steering
// claim and continuation boundaries without rewriting prompt or scheduling state.
describe("steering connection selection metadata", () => {
  const scope = { spaceId: "space-1", userId: "user-1" };
  const references = [
    { id: "gmail-1", connectorId: "pipedream", provider: "gmail" },
    { id: "gmail-2", connectorId: "composio", provider: "gmail" },
    { id: "gmail-3", connectorId: "pipedream", provider: "gmail" },
    { id: "calendar-1", connectorId: "pipedream", provider: "googlecalendar" },
    { id: "slack-1", connectorId: "composio", provider: "slack" },
  ];
  const claim = {
    threadId: "thread-1",
    botId: "bot-1",
    runId: "run-1",
    leaseOwner: "worker-1",
    leaseFence: 2,
    seenIds: [] as string[],
  };
  function steering(id: string, seq: number, connectionIds: string[] = []) {
    return {
      id,
      userId: scope.userId,
      messageId: `message-${id}`,
      originTrigger: null as string | null,
      runId: "run-1" as string | null,
      connectionIds,
      message: {
        id: `message-${id}`,
        seq,
        blocks: [{ kind: "text", text: `Question ${seq}` }] as MessageBlock[],
      },
    };
  }
  function claimFixture(
    rows = [steering("first", 1, ["gmail-2"]), steering("second", 2, ["slack-1", "gmail-3"])],
  ) {
    const task = {
      connectionIds: ["gmail-1", "calendar-1"],
      prompt: "Original user question",
      status: "running",
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "run-1" }]),
      run: {
        findFirst: vi.fn(async ({ where }: { where: { leaseFence: number } }) =>
          where.leaseFence === 2
            ? { id: "run-1", taskId: "task-1", trigger: "user", ...scope }
            : null,
        ),
      },
      task: {
        findFirst: vi.fn(async () => ({ connectionIds: task.connectionIds })),
        updateMany: vi.fn(async ({ data }: { data: { connectionIds: string[] } }) => {
          task.connectionIds = data.connectionIds;
          return { count: 1 };
        }),
      },
      connection: { findMany: vi.fn(async () => references) },
      steeringMessage: {
        findMany: vi.fn(async () => rows),
        updateMany: vi.fn(async () => ({ count: rows.length })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (effect: (client: typeof tx) => unknown) => effect(tx)),
    } as unknown as PrismaClient;
    return { tx, prisma, task };
  }
  function continuationFixture(rows: ReturnType<typeof steering>[]) {
    const pending = rows.map((row) => ({ ...row, runId: null }));
    const tx = {
      run: {
        findFirst: vi.fn(async () => null as { id: string } | null),
        create: vi.fn(async () => ({ id: "continuation-run" })),
      },
      task: { create: vi.fn(async () => ({ id: "continuation-task" })) },
      connection: { findMany: vi.fn(async () => references) },
      steeringMessage: {
        findMany: vi.fn(async () => pending),
        updateMany: vi.fn(async () => ({ count: rows.length })),
      },
    };
    return { tx, client: tx as unknown as Parameters<typeof createPendingSteeringRun>[0] };
  }

  it("leaves pending steering and account choices untouched when the run fence changes after reading", async () => {
    const { tx, prisma } = claimFixture();
    tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(claimSteering(prisma, claim)).resolves.toEqual([]);
    expect(tx.steeringMessage.findMany).toHaveBeenCalledOnce();
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.steeringMessage.updateMany).not.toHaveBeenCalled();
  });

  it("waits for the thread lock and valid run fence before consuming account choices", async () => {
    const { tx, prisma, task } = claimFixture();
    let release!: () => void;
    let lockStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lockStarted = resolve;
    });
    const held = new Promise<never[]>((resolve) => {
      release = () => resolve([]);
    });
    tx.$queryRaw.mockImplementationOnce(() => {
      lockStarted();
      return held;
    });
    const consuming = claimSteering(prisma, claim);
    await started;
    expect(task.connectionIds).toEqual(["gmail-1", "calendar-1"]);
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.steeringMessage.findMany).not.toHaveBeenCalled();
    release();
    const result = await consuming;
    expect(task).toEqual({
      connectionIds: ["calendar-1", "slack-1", "gmail-3"],
      prompt: "Original user question",
      status: "running",
    });
    expect(result.map((item) => item.text)).toEqual(["Question 1", "Question 2"]);
    expect(tx.task.findFirst).toHaveBeenCalledWith({
      where: { id: "task-1", ...scope },
      select: { connectionIds: true },
    });
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { id: "task-1", ...scope },
      data: { connectionIds: ["calendar-1", "slack-1", "gmail-3"] },
    });
    expect(tx.connection.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["gmail-1", "calendar-1", "gmail-2", "slack-1", "gmail-3"] }, ...scope },
      select: { id: true, connectorId: true, provider: true },
    });
    expect(tx.steeringMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ message: { seq: "asc" } }, { id: "asc" }] }),
    );
    expect(tx.task.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.steeringMessage.updateMany.mock.invocationCallOrder[0]!,
    );
  });

  it("does not alter metadata or consume pending rows for a stale run fence", async () => {
    const { tx, prisma, task } = claimFixture();
    expect(await claimSteering(prisma, { ...claim, leaseFence: 1 })).toEqual([]);
    expect(task.connectionIds).toEqual(["gmail-1", "calendar-1"]);
    expect(tx.steeringMessage.findMany).not.toHaveBeenCalled();
    expect(tx.task.findFirst).not.toHaveBeenCalled();
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.connection.findMany).not.toHaveBeenCalled();
  });

  it("returns ordinary steering unchanged without clearing selections or querying account metadata", async () => {
    const row = steering("question", 1);
    const { tx, prisma, task } = claimFixture([row]);
    expect(await claimSteering(prisma, claim)).toEqual([
      { id: row.id, messageId: row.messageId, text: "Question 1", blocks: row.message.blocks },
    ]);
    expect(task.connectionIds).toEqual(["gmail-1", "calendar-1"]);
    expect(tx.task.findFirst).not.toHaveBeenCalled();
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.connection.findMany).not.toHaveBeenCalled();
    expect(tx.steeringMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["question"] }, OR: [{ claimedAt: null }, { runId: null }] },
      data: { runId: "run-1", claimedAt: expect.any(Date) },
    });
  });

  it("retains an unavailable explicitly mentioned ID while claiming, instead of selecting its sibling", async () => {
    const { tx, prisma, task } = claimFixture([steering("missing", 1, ["deleted-target"])]);
    await claimSteering(prisma, claim);
    expect(task.connectionIds).toEqual(["gmail-1", "calendar-1", "deleted-target"]);
    expect(task.connectionIds).not.toContain("gmail-2");
    expect(tx.connection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["gmail-1", "calendar-1", "deleted-target"] }, ...scope },
      }),
    );
  });

  it("builds a continuation from ordered selections in the same origin batch without changing its prompt or trigger", async () => {
    const first = steering("first", 1, ["gmail-1", "calendar-1"]);
    const second = steering("second", 2, ["slack-1", "gmail-2"]);
    const otherOrigin = steering("channel", 3, ["gmail-3"]);
    otherOrigin.originTrigger = "messaging";
    const { tx, client } = continuationFixture([first, second, otherOrigin]);
    expect(
      await createPendingSteeringRun(client, {
        spaceId: scope.spaceId,
        threadId: "thread-1",
        botId: "bot-1",
      }),
    ).toBe("continuation-run");
    expect(tx.run.findFirst).toHaveBeenCalledWith({
      where: {
        threadId: "thread-1",
        botId: "bot-1",
        status: { in: [...ACTIVE_RUN_STATUSES] },
        trigger: { not: "cloud_agent" },
        NOT: { status: "waiting_limit", trigger: { in: [...THREAD_HIDDEN_RUN_TRIGGERS] } },
      },
      select: { id: true },
    });
    expect(tx.task.create).toHaveBeenCalledWith({
      data: {
        ...scope,
        botId: "bot-1",
        threadId: "thread-1",
        connectionIds: ["calendar-1", "slack-1", "gmail-2"],
        prompt: "Respond to the user's steering context.",
        status: "queued",
      },
    });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: {
        ...scope,
        botId: "bot-1",
        threadId: "thread-1",
        taskId: "continuation-task",
        status: "queued",
        trigger: "follow_up",
        sourceMessageId: second.message.id,
      },
    });
    expect(tx.steeringMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [first.id, second.id] }, runId: null },
      data: { runId: "continuation-run", claimedAt: null },
    });
    expect(tx.connection.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["gmail-1", "calendar-1", "slack-1", "gmail-2"] }, ...scope },
      select: { id: true, connectorId: true, provider: true },
    });
  });

  it("keeps the admitted image model when a later text message shares the continuation", async () => {
    const image = steering("image", 1);
    image.message.blocks = [
      {
        kind: "image",
        imageHandling: "confirm",
        name: "photo.png",
        mimeType: "image/png",
        artifactId: "image-1",
      },
    ];
    const model = {
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
      modelCredentialId: "vision-credential",
      thinkingLevel: null,
      requiresSpaceModelBinding: true,
      usesDefaultThinkingLevel: true,
    };
    const text = steering("text", 2);
    const { tx, client } = continuationFixture([Object.assign(image, model), text]);
    await createPendingSteeringRun(client, {
      spaceId: scope.spaceId,
      threadId: "thread-1",
      botId: "bot-1",
    });
    expect(tx.run.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ...model,
        modelPinned: true,
        sourceMessageId: text.message.id,
      }),
    });
    expect(tx.steeringMessage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [image.id, text.id] }, runId: null },
      data: { runId: "continuation-run", claimedAt: null },
    });
  });

  it("does not read references or attach a metadata override for a continuation without account mentions", async () => {
    const { tx, client } = continuationFixture([steering("plain", 1)]);
    await createPendingSteeringRun(client, {
      spaceId: scope.spaceId,
      threadId: "thread-1",
      botId: "bot-1",
    });
    expect(tx.connection.findMany).not.toHaveBeenCalled();
    expect(tx.task.create).toHaveBeenCalledWith({
      data: {
        ...scope,
        botId: "bot-1",
        threadId: "thread-1",
        prompt: "Respond to the user's steering context.",
        status: "queued",
      },
    });
  });

  it("keeps missing targets in a queued continuation and leaves every held selection untouched while a run is active", async () => {
    const { tx, client } = continuationFixture([steering("missing", 1, ["deleted-target"])]);
    tx.run.findFirst.mockResolvedValueOnce({ id: "active-run" });
    expect(
      await createPendingSteeringRun(client, {
        spaceId: scope.spaceId,
        threadId: "thread-1",
        botId: "bot-1",
      }),
    ).toBeNull();
    expect(tx.task.create).not.toHaveBeenCalled();
    expect(tx.steeringMessage.findMany).not.toHaveBeenCalled();
    expect(tx.connection.findMany).not.toHaveBeenCalled();
    expect(
      await createPendingSteeringRun(client, {
        spaceId: scope.spaceId,
        threadId: "thread-1",
        botId: "bot-1",
      }),
    ).toBe("continuation-run");
    expect(tx.task.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ connectionIds: ["deleted-target"] }),
    });
  });
});

describe("first reply transaction metadata", () => {
  const input = {
    spaceId: "workspace-1",
    threadId: "thread-1",
    botId: "bot-1",
    runId: "run-1",
    type: "thread.progress" as const,
    payload: { streaming: true, delta: "Reply" },
    lease: { owner: "worker-1", fence: 2 },
  };

  function fixture(options: { firstResponseAt?: Date; stampCount?: number } = {}) {
    const createdAt = new Date("2026-01-01T00:00:02Z");
    const order: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async () => []),
      thread: { update: vi.fn(async () => ({ nextEventSeq: 6 })) },
      run: {
        findUnique: vi.fn(async () => ({
          status: "running",
          startedAt: new Date("2026-01-01T00:00:01Z"),
          firstResponseAt: options.firstResponseAt ?? null,
          userId: "user-1",
          leaseOwner: input.lease.owner,
          leaseFence: input.lease.fence,
        })),
        updateMany: vi.fn(async (..._args: unknown[]) => {
          order.push("first-response");
          return { count: options.stampCount ?? 1 };
        }),
      },
      event: {
        create: vi.fn(async (..._args: unknown[]) => {
          order.push("event");
          return {
            ...event(5),
            type: input.type,
            runId: input.runId,
            payload: input.payload,
            createdAt,
          };
        }),
      },
    };
    const readTiming = vi.fn(async () => ({
      trigger: "user",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      startedAt: new Date("2026-01-01T00:00:01Z"),
      firstResponseAt: createdAt,
      completedAt: null,
      sourceMessage: null,
    }));
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      run: { findUnique: readTiming },
    };
    const realtime = new TestFanout();
    const publish = vi.spyOn(realtime, "publish");
    return { tx, prisma, createdAt, order, realtime, publish, readTiming };
  }

  it("records event timestamp in the same transaction and preserves the supplied event ID", async () => {
    const f = fixture();
    const committed = await appendEventInTransaction(
      f.tx as unknown as Parameters<typeof appendEventInTransaction>[0],
      input,
      "stable-event-id",
    );
    expect(committed.firstResponse).toBe(true);
    expect(f.order).toEqual(["event", "first-response"]);
    expect(f.tx.run.updateMany).toHaveBeenCalledWith({
      where: { id: input.runId, firstResponseAt: null },
      data: { firstResponseAt: f.createdAt },
    });
    expect(f.tx.event.create).toHaveBeenCalledWith({
      data: {
        id: "stable-event-id",
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        seq: 5,
        type: input.type,
        payload: input.payload,
        runId: input.runId,
      },
    });
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("publishes and logs only a committed first reply without exposing lease or private metadata", async () => {
    const f = fixture();
    const log = vi.spyOn(getLogger(), "info");
    try {
      const result = await appendEvent(f.prisma as unknown as PrismaClient, input, f.realtime);
      expect(f.publish).toHaveBeenCalledExactlyOnceWith(
        "thread:thread-1",
        JSON.stringify({ cursor: 5 }),
      );
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "run.first_response",
        expect.objectContaining({
          "run.id": input.runId,
          "run.first_response_ms": 2_000,
        }),
      );
      expect(result).not.toHaveProperty("firstResponse");
      expect(result).not.toHaveProperty("lease");
      expect(result.payload).toEqual(input.payload);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["already-stamped", "lost-CAS"] as const)(
    "does not announce a second first reply after %s",
    async (scenario) => {
      const f = fixture(
        scenario === "already-stamped"
          ? { firstResponseAt: new Date("2026-01-01T00:00:01Z") }
          : { stampCount: 0 },
      );
      const log = vi.spyOn(getLogger(), "info");
      try {
        await appendEvent(f.prisma as unknown as PrismaClient, input, f.realtime);
        expect(log).not.toHaveBeenCalled();
        expect(f.readTiming).not.toHaveBeenCalled();
        expect(f.tx.run.updateMany).toHaveBeenCalledTimes(scenario === "already-stamped" ? 0 : 1);
        expect(f.publish).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    },
  );

  it("does not publish or log when the output transaction fails after its writes", async () => {
    const f = fixture();
    f.prisma.$transaction.mockImplementation(async (callback) => {
      await callback(f.tx);
      throw new Error("fixture commit rejected");
    });
    const log = vi.spyOn(getLogger(), "info");
    try {
      await expect(
        appendEvent(f.prisma as unknown as PrismaClient, input, f.realtime),
      ).rejects.toThrow("fixture commit rejected");
      expect(f.tx.event.create).toHaveBeenCalledTimes(1);
      expect(f.tx.run.updateMany).toHaveBeenCalledTimes(1);
      expect(f.publish).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("keeps a committed reply successful when the timing read fails", async () => {
    const f = fixture();
    f.readTiming.mockRejectedValueOnce(new Error("fixture timing read failed"));
    await expect(
      appendEvent(f.prisma as unknown as PrismaClient, input, f.realtime),
    ).resolves.toMatchObject({ runId: input.runId });
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it("rejects a superseded attempt before creating its event or timestamp", async () => {
    const f = fixture();
    f.tx.run.findUnique.mockResolvedValueOnce({
      status: "running",
      startedAt: new Date("2026-01-01T00:00:01Z"),
      firstResponseAt: null,
      userId: "user-1",
      leaseOwner: "worker-new",
      leaseFence: 3,
    });
    await expect(
      appendEvent(f.prisma as unknown as PrismaClient, input, f.realtime),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    expect(f.tx.event.create).not.toHaveBeenCalled();
    expect(f.tx.run.updateMany).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("uses the committed transaction flag for explicit durable-message notifications", async () => {
    const f = fixture();
    const log = vi.spyOn(getLogger(), "info");
    try {
      const events = createThreadEvents(f.prisma as unknown as PrismaClient, f.realtime);
      await events.notify(input.threadId, 5);
      expect(log).not.toHaveBeenCalled();
      await events.notify(input.threadId, 5, input.runId);
      expect(log).toHaveBeenCalledTimes(1);
      expect(f.readTiming).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});
