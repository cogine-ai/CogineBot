import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import { resolveChatAction, sendThreadMessage } from "./thread-target.js";

const actor = { spaceId: "space", userId: "user" } as Actor;
const owner = {
  kind: "bot",
  botId: "bot",
  threadId: "private",
  checkMode: true,
  bot: { id: "bot", name: "Bot", computer: null },
} as const;
function setup() {
  const put = vi.fn(async () => ({ id: "object" }));
  const remove = vi.fn(async () => {});
  const input = {
    clientNonce: "screen:once",
    text: "What is this?",
    imageHandling: "confirm" as const,
    screenSelection: {
      store: { put, remove } as unknown as ArtifactStore,
      threadId: "private",
      contentBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    },
  };

  const findUnique = vi.fn().mockResolvedValue(null);
  const findFirst = vi.fn().mockResolvedValue(null);
  const transaction = vi.fn().mockRejectedValue(new Error("rolled back"));
  const deps = {
    prisma: { message: { findUnique }, artifact: { findFirst }, $transaction: transaction },
  } as unknown as Parameters<typeof sendThreadMessage>[0];
  return { deps, input, put, remove, findUnique, findFirst, transaction };
}

describe("screen question sends", () => {
  it("rejects a private draft when the owner bot is now shared", async () => {
    const prisma = {
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          ...owner.bot,
          thread: { id: owner.threadId },
          sharedChat: true,
          teamAccessKey: "team",
        }),
      },
      thread: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as Parameters<typeof resolveChatAction>[0];
    await expect(resolveChatAction(prisma, actor, { botId: owner.botId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it.each([
    { ...owner, threadId: "different" },
    { ...owner, memberGrant: "grant" },
    { ...owner, sharedChat: true },
    { ...owner, checkMode: false },
    { kind: "group", groupId: "group", threadId: "private" },
  ])(
    "rejects non-private or stale targets before reading a receipt or writing bytes",
    async (target) => {
      const { deps, input, put, findUnique } = setup();
      await expect(
        sendThreadMessage(deps, actor, target as ThreadTarget, input),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(findUnique).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    },
  );

  it("does not upload when model admission is blocked", async () => {
    const { deps, input, put } = setup();
    deps.beforeSend = async () => {
      throw new Error("missing model");
    };
    await expect(sendThreadMessage(deps, actor, owner, input)).rejects.toThrow("missing model");
    expect(put).not.toHaveBeenCalled();
  });

  it("rejects damaged images without staging a file or starting a transaction", async () => {
    const { deps, input, put, transaction } = setup();
    await expect(
      sendThreadMessage(deps, actor, owner, {
        ...input,
        screenSelection: { ...input.screenSelection, contentBase64: "iVBORw0KGgo=" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(put).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "waiting_input"])(
    "does not send a crop into %s work",
    async (status) => {
      const { deps, input, remove, transaction } = setup();
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        artifact: {
          create: vi.fn().mockResolvedValue({ id: "crop" }),
          findMany: vi
            .fn()
            .mockResolvedValue([{ id: "crop", name: "crop.png", mimeType: "image/png", size: 30 }]),
        },
        run: { findMany: vi.fn().mockResolvedValue([{ status, botId: "bot", trigger: "chat" }]) },
        message: { create: vi.fn() },
      };
      transaction.mockImplementation((work) => work(tx));
      await expect(sendThreadMessage(deps, actor, owner, input)).rejects.toMatchObject({
        code: "CONFLICT",
        data: { reason: "screen_chat_busy" },
      });
      expect(tx.message.create).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledOnce();
    },
  );

  it("removes only the uncommitted blob after a transaction failure", async () => {
    const { deps, input, put, remove } = setup();
    await expect(sendThreadMessage(deps, actor, owner, input)).rejects.toThrow("rolled back");
    expect(put).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(
      "object",
      expect.objectContaining({ botId: "bot", userId: "user" }),
    );
  });

  it("does not delete an attachment when the commit succeeded but its response was lost", async () => {
    const { deps, input, put, remove, findFirst } = setup();
    findFirst.mockResolvedValue({ id: "committed" });
    await expect(sendThreadMessage(deps, actor, owner, input)).rejects.toThrow("rolled back");
    expect(put).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });
});
