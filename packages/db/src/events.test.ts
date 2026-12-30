import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { encodeLoginSecret } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import {
  answerRunInput,
  answerWaitingRunWithTextInTransaction,
  completedRunBlocks,
  followThreadEvents,
  sendUserMessage,
} from "./events.js";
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
