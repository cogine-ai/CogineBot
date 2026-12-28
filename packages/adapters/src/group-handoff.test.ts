import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { handoffToGroupBot } from "./group-handoff.js";

const run = {
  id: "run-a",
  spaceId: "workspace-1",
  threadId: "thread-1",
  botId: "bot-a",
  userId: "user-1",
};

function harness(
  sourceBlocks: unknown,
  existing?: { sourceRuns: { id: string; botId: string }[] },
) {
  const runCreate = vi.fn(async () => ({ id: "run-b" }));
  const messageCreate = vi.fn(async (_input: { data: { blocks: unknown } }) => ({
    id: "message-1",
    seq: 1,
  }));
  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "group-1" }]),
    space: {
      findUnique: vi.fn(async () => ({
        id: run.spaceId,
        allowBotCollaboration: true,
        collaborationRevision: 0,
        deletingAt: null,
      })),
    },
    spaceMember: { findUnique: vi.fn(async () => ({ spaceId: run.spaceId, userId: run.userId })) },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        spaceId: run.spaceId,
        userId: run.userId,
        disabledBuiltinTools: [],
      })),
    },
    chatGroup: {
      findFirst: vi.fn(async () => ({
        id: "group-1",
        name: "Team",
        thread: { id: run.threadId },
        members: ["bot-a", "bot-b", "bot-c"].map((id) => ({
          bot: { id, name: id.toUpperCase() },
        })),
      })),
      update: vi.fn(async () => ({ id: "group-1" })),
    },
    run: {
      findFirst: vi.fn(async () => ({
        id: run.id,
        thread: { groupId: "group-1" },
        sourceMessage: { blocks: sourceBlocks },
      })),
      findUnique: vi.fn(async () => ({ status: "running" })),
      create: runCreate,
    },
    message: {
      findUnique: vi.fn(async () => (existing ? { id: "message-1", ...existing } : null)),
      create: messageCreate,
    },
    thread: {
      findFirst: vi.fn(async () => ({ id: run.threadId, spaceId: run.spaceId })),
      update: vi.fn(async (args: { select: { nextMessageSeq?: boolean } }) =>
        args.select.nextMessageSeq ? { nextMessageSeq: 2 } : { nextEventSeq: 2 },
      ),
    },
    task: { create: vi.fn(async () => ({ id: "task-b" })) },
    event: {
      findFirst: vi.fn(async () => ({ seq: 1 })),
      create: vi.fn(async () => ({ seq: 1 })),
    },
  };
  const prisma = {
    chatGroup: {
      findFirst: vi.fn(async () => ({
        thread: { id: run.threadId },
        members: ["bot-a", "bot-b", "bot-c"].map((id) => ({ bot: { id, name: id.toUpperCase() } })),
      })),
    },
    $transaction: vi.fn(async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx)),
  } as unknown as PrismaClient;
  return {
    deps: {
      prisma,
      events: { notify: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined) },
    },
    messageCreate,
    runCreate,
    eventCreate: tx.event.create,
  };
}

describe("group handoff ownership", () => {
  it("carries the same selected files in its durable message and live event", async () => {
    const { deps, messageCreate, eventCreate } = harness([]);
    const files = [
      {
        kind: "file" as const,
        artifactId: "selected-file",
        name: "review.zip",
        mimeType: "application/zip",
        size: 12,
      },
    ];
    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-b",
        message: "Review the selected material",
        files,
      }),
    ).resolves.toMatchObject({ ok: true });
    const blocks = messageCreate.mock.calls[0]?.[0].data.blocks;
    expect(blocks).toEqual([expect.objectContaining({ kind: "handoff" }), ...files]);
    expect(eventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          payload: expect.objectContaining({
            messageId: "message-1",
            messageSeq: 1,
            role: "bot",
            blocks,
          }),
        }),
      }),
    );
  });
  it("marks a new ownership transfer as a follow-up with a chain hop", async () => {
    const { deps, messageCreate, runCreate } = harness([{ kind: "text", text: "user request" }]);

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-b",
        message: "Do the distinct next stage",
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b" });

    expect(messageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          blocks: [
            expect.objectContaining({
              kind: "handoff",
              fromBotId: "bot-a",
              toBotId: "bot-b",
              hop: 1,
            }),
          ],
        }),
      }),
    );
    expect(runCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ trigger: "follow_up" }) }),
    );
  });

  it("refuses to bounce a handed-off stage straight back to its sender", async () => {
    const { deps, runCreate } = harness([
      { kind: "handoff", fromBotId: "bot-b", toBotId: "bot-a", text: "Investigate", hop: 1 },
    ]);

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-b",
        message: "You investigate it",
      }),
    ).resolves.toEqual({
      error:
        "do not hand this stage back to its sender; post the result in the shared thread instead",
    });
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("caps longer multi-agent handoff chains", async () => {
    const { deps, runCreate } = harness([
      { kind: "handoff", fromBotId: "bot-b", toBotId: "bot-a", text: "Stage six", hop: 6 },
    ]);

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-c",
        message: "Stage seven",
      }),
    ).resolves.toEqual({
      error:
        "group handoff limit reached for this chain; finish the current stage in the shared thread instead",
    });
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("reuses the recorded transfer when a source run is retried", async () => {
    const { deps, messageCreate, runCreate } = harness([], {
      sourceRuns: [{ id: "run-b", botId: "bot-b" }],
    });

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-c",
        message: "A duplicate stage",
        files: [
          {
            kind: "file",
            artifactId: "selected-file",
            name: "review.zip",
            mimeType: "application/zip",
            size: 12,
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: true, botId: "bot-b", runId: "run-b" });
    expect(messageCreate).not.toHaveBeenCalled();
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("rejects malformed source ancestry instead of restarting its hop count", async () => {
    const { deps, runCreate } = harness({ kind: "not-an-array" });

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-b",
        message: "Continue",
      }),
    ).resolves.toEqual({ error: "cannot verify the group handoff chain" });
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("blocks handing off into a group when the source message carries confidential peer context", async () => {
    const { deps, messageCreate, runCreate, eventCreate } = harness([
      {
        kind: "bot_message_received",
        fromBotId: "bot-origin",
        fromBotName: "Origin",
        text: "Private constraint",
        confidential: true,
      },
    ]);

    await expect(
      handoffToGroupBot(deps as never, run, "group-1", {
        bot_id: "bot-b",
        message: "Sharing with group",
      }),
    ).resolves.toEqual({
      error:
        "This turn carries confidential teammate context and cannot hand off into a group chat.",
    });
    expect(messageCreate).not.toHaveBeenCalled();
    expect(runCreate).not.toHaveBeenCalled();
    expect(eventCreate).not.toHaveBeenCalled();
  });
});
