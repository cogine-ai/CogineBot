import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

function fixture() {
  const actor = {
    userId: "user-1",
    spaceId: "space-1",
    email: "fixture@example.test",
    isDeploymentOwner: false,
  } satisfies Actor;
  const bot = {
    id: "bot-1",
    userId: actor.userId,
    spaceId: actor.spaceId,
    archivedAt: new Date(),
    thread: { id: "thread-1" },
    computer: null,
  };
  const findBot = vi.fn(
    async ({
      where,
    }: {
      where: { id: string; userId: string; spaceId: string; archivedAt?: null };
    }) => {
      return where.id === bot.id &&
        where.userId === bot.userId &&
        where.spaceId === bot.spaceId &&
        where.archivedAt === undefined
        ? bot
        : null;
    },
  );
  const findMessages = vi.fn(async () => [
    {
      id: "message-1",
      seq: 1,
      threadId: "thread-1",
      role: "user",
      botId: "bot-1",
      blocks: [{ kind: "text", text: "Saved conversation" }],
      createdAt: new Date(),
      runId: null,
    },
  ]);
  const prisma = {
    bot: { findFirst: findBot },
    spaceMember: { findUnique: vi.fn(async () => null) },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
    deploymentSettings: { findUnique: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => []),
    message: { findMany: findMessages },
    thread: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    event: { findFirst: vi.fn(async () => null) },
    run: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(prisma)),
  };
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    env: { webOrigin: "http://127.0.0.1", sandboxProvider: "fake", agentRuntime: "scripted" },
  } as RouterDeps;
  const handler = new RPCHandler(createRouter(deps));
  async function call(proc: string, input: unknown, requestActor = actor) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/${proc}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor: requestActor } },
    );
    return { status: response.status, body: await response.json() };
  }
  return { actor, call, findBot, findMessages };
}

// Routes that don't map IsolationError return an opaque 500 at the RPC boundary.
describe("archived thread read authorization", () => {
  it.each(["threads/get", "threads/messages"])(
    "%s reads the owned archived history",
    async (proc) => {
      const { call, findBot } = fixture();
      const result = await call(proc, { botId: "bot-1" });
      expect(result.status).toBe(200);
      expect(result.body.json.messages).toEqual([expect.objectContaining({ id: "message-1" })]);
      expect(findBot).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "bot-1", userId: "user-1", spaceId: "space-1" } }),
      );
    },
  );
  it.each([
    ["threads/get", { botId: "bot-1" }, 404],
    ["threads/messages", { botId: "bot-1" }, 500],
    ["routines/list", { botId: "bot-1" }, 404],
    ["skills/list", { botId: "bot-1" }, 404],
    ["computer/status", { botId: "bot-1" }, 404],
    ["holdings/timeline", { botId: "bot-1" }, 404],
    ["threads/delegatedApprovals", { botId: "bot-1", dispatchMessageIds: ["message-1"] }, 404],
  ] as const)("%s keeps user and space isolation", async (proc, input, status) => {
    const { actor, call, findMessages } = fixture();
    for (const other of [
      { ...actor, userId: "other-user" },
      { ...actor, spaceId: "other-space" },
    ]) {
      const denied = await call(proc, input, other);
      expect(denied.status).toBe(status);
    }
    expect(findMessages).not.toHaveBeenCalled();
  });
  it.each([
    ["threads/send", { botId: "bot-1", text: "Cannot send" }, 403],
    [
      "threads/react",
      { botId: "bot-1", messageId: "message-1", reaction: "👍", clientNonce: "fixture" },
      403,
    ],
    [
      "threads/answer",
      { botId: "bot-1", runId: "run-1", messageId: "message-1", answer: "Cannot answer" },
      500,
    ],
    ["threads/clear", { botId: "bot-1" }, 500],
    ["threads/stop", { botId: "bot-1" }, 403],
    ["threads/followUp", { botId: "bot-1", text: "Cannot run" }, 500],
    ["threads/markRead", { botId: "bot-1" }, 500],
    ["computer/boot", { botId: "bot-1" }, 500],
  ] as const)("%s still rejects an archived bot", async (proc, input, status) => {
    const { call, findBot, findMessages } = fixture();
    expect((await call(proc, input)).status).toBe(status);
    expect(findBot).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ archivedAt: null }) }),
    );
    expect(findMessages).not.toHaveBeenCalled();
  });
});
