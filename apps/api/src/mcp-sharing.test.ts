import { createRouterClient } from "@orpc/server";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type * as db from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter } from "./router.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1 })),
  recordMcpApprovalAudit: vi.fn(async () => undefined),
  recordMcpToolPolicyAudit: vi.fn(async () => undefined),
}));

const actor: Actor = {
  spaceId: "space",
  userId: "user",
  email: "test@example.test",
  isDeploymentOwner: true,
};

function fixture() {
  const server = {
    id: "server",
    ...actor,
    slug: "demo",
    name: "Demo",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    args: [],
    env: {},
    headers: {},
    secretId: null,
    enabled: true,
    verbatimResults: false,
    allowServerGuidance: false,
    approvedGuidanceHash: null as string | null,
    observedGuidanceHash: null as string | null,
    botScope: "all" as "all" | "selected",
    assignments: [] as Array<{ botId: string }>,
    allowAllTools: false,
    allowedTools: [] as string[],
    revision: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const bots = ["bot-1", "bot-2", "future-bot"].map((id) => ({ id, ...actor, archivedAt: null }));
  const threads = bots.map((bot) => ({
    id: `thread-${bot.id}`,
    botId: bot.id,
    spaceId: actor.spaceId,
    userId: actor.userId,
  }));
  const messages = threads.map((thread) => ({
    id: `card-${thread.botId}`,
    botId: thread.botId,
    threadId: thread.id,
    thread,
    blocks: [
      {
        kind: "mcp_approval",
        serverId: server.id,
        serverRevision: 1,
        name: "Demo",
        transport: "streamable_http",
        endpoint: server.endpoint,
        needsOAuth: false,
        status: "pending",
      },
    ] as MessageBlock[],
  }));
  const owned = (where: Record<string, unknown>) =>
    where.spaceId === actor.spaceId && where.userId === actor.userId;
  const matchesServer = (where: Record<string, unknown>) =>
    owned(where) &&
    (where.id === undefined || where.id === server.id) &&
    (where.enabled === undefined || where.enabled === server.enabled) &&
    (where.revision === undefined || where.revision === server.revision);
  let markFirstTransaction!: () => void;
  const firstTransaction = new Promise<void>((resolve) => {
    markFirstTransaction = resolve;
  });
  const prisma = {
    mcpServer: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        matchesServer(where) ? { ...server } : null,
      ),
      findFirstOrThrow: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!matchesServer(where)) throw new Error("not found");
        return { ...server };
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        owned(where) ? [{ ...server }] : [],
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: { allowAllTools: boolean; allowedTools: string[]; revision: { increment: number } };
        }) => {
          if (!matchesServer(where)) return { count: 0 };
          Object.assign(server, data, { revision: server.revision + data.revision.increment });
          return { count: 1 };
        },
      ),
      update: vi.fn(
        async ({
          data,
        }: {
          data: { allowAllTools: boolean; allowedTools: string[]; revision: { increment: number } };
        }) => {
          Object.assign(server, data, { revision: server.revision + data.revision.increment });
          return { ...server };
        },
      ),
    },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        owned(where) ? (bots.find((bot) => bot.id === where.id) ?? null) : null,
      ),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!owned(where)) return [];
        const idFilter = where.id as { in?: string[] } | undefined;
        return idFilter?.in ? bots.filter((bot) => idFilter.in!.includes(bot.id)) : bots;
      }),
    },
    thread: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!owned(where)) return [];
        return where.id ? threads.filter((thread) => thread.id === where.id) : threads;
      }),
    },
    message: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            threadId?: string;
            botId?: string;
            thread: Record<string, unknown>;
            blocks: { array_contains: Array<{ serverId: string }> };
          };
        }) => {
          if (!owned(where.thread)) return [];
          return messages.filter(
            (message) =>
              (!where.threadId || message.threadId === where.threadId) &&
              (!where.botId || message.botId === where.botId) &&
              message.blocks.some(
                (block) =>
                  block.kind === "mcp_approval" &&
                  block.serverId === where.blocks.array_contains[0]?.serverId,
              ),
          );
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: { blocks: MessageBlock[] } }) => {
          const message = messages.find((entry) => entry.id === where.id)!;
          message.blocks = data.blocks;
          return message;
        },
      ),
    },
    botMcpServer: {
      createMany: vi.fn(async ({ data }: { data: Array<{ botId: string }> }) => {
        server.assignments = data.map((row) => ({ botId: row.botId }));
        return { count: data.length };
      }),
      deleteMany: vi.fn(async () => {
        server.assignments = [];
        return { count: 1 };
      }),
      upsert: vi.fn(),
      findMany: vi.fn(),
    },
    async $transaction<T>(effect: (tx: typeof prisma) => Promise<T>): Promise<T> {
      // Serialize commits and roll back snapshots to exercise either deterministic race winner.
      markFirstTransaction();
      const prior = transaction;
      let release!: () => void;
      transaction = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prior;
      const snapshot = structuredClone({
        server,
        blocks: messages.map((message) => message.blocks),
      });
      try {
        return await effect(prisma);
      } catch (error) {
        Object.assign(server, snapshot.server);
        messages.forEach((message, index) => {
          message.blocks = snapshot.blocks[index]!;
        });
        throw error;
      } finally {
        release();
      }
    },
  };
  let transaction = Promise.resolve();
  const deps = {
    prisma,
    events: { notify: vi.fn() },
    secrets: {},
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "test",
      sandboxProvider: "fake",
    },
    dataDir: "/tmp/mcp-sharing-test",
  } as unknown as RouterDeps;
  const clientFor = (currentActor = actor) =>
    createRouterClient(createRouter(deps), { context: { actor: currentActor } as never });
  return { server, messages, prisma, client: clientFor(), clientFor, firstTransaction };
}

function statuses(messages: ReturnType<typeof fixture>["messages"]) {
  return messages.map(
    (message) => (message.blocks[0] as Extract<MessageBlock, { kind: "mcp_approval" }>).status,
  );
}

describe("shared registered MCP settings", () => {
  it("saves whole-result retention independently of tool access and preserves omitted updates", async () => {
    const f = fixture();
    expect((await f.client.mcp.servers.list())[0]?.verbatimResults).toBe(false);
    const saved = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 1,
      allowAllTools: false,
      allowedTools: [],
      verbatimResults: true,
    });
    expect(saved).toMatchObject({
      verbatimResults: true,
      allowAllTools: false,
      allowedTools: [],
      revision: 2,
    });
    expect(f.server).toMatchObject({ t3PolicyFrom: 1, t3PolicyThrough: 2 });
    const kept = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 2,
      allowAllTools: false,
      allowedTools: [],
    });
    expect(kept).toMatchObject({ verbatimResults: true, revision: 3 });
    const cleared = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 3,
      allowAllTools: false,
      allowedTools: [],
      verbatimResults: false,
    });
    expect(cleared).toMatchObject({
      verbatimResults: false,
      allowAllTools: false,
      allowedTools: [],
      revision: 4,
    });
    expect(statuses(f.messages)).toEqual(["pending", "pending", "pending"]);
    expect(f.prisma.botMcpServer.createMany).not.toHaveBeenCalled();
    expect(
      f.prisma.mcpServer.updateMany.mock.calls.every(([call]) => !("secretId" in call.data)),
    ).toBe(true);
  });

  it("pins and re-approves server guidance hashes and flags rug-pull drift", async () => {
    const f = fixture();
    expect((await f.client.mcp.servers.list())[0]).toMatchObject({
      allowServerGuidance: false,
      guidanceChanged: false,
    });

    // Reject enabling server guidance without a pinned hash or clearing hash while enabled.
    await expect(
      f.client.mcp.servers.setTools({
        id: f.server.id,
        revision: 1,
        allowAllTools: false,
        allowedTools: [],
        allowServerGuidance: true,
      }),
    ).rejects.toThrow(/Refresh tools from the server/);

    const hash1 = "1".repeat(64);
    const enabled = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 1,
      allowAllTools: false,
      allowedTools: [],
      allowServerGuidance: true,
      approvedGuidanceHash: hash1,
    });
    expect(enabled).toMatchObject({
      allowServerGuidance: true,
      guidanceChanged: false,
      revision: 2,
    });
    await expect(
      f.client.mcp.servers.setTools({
        id: f.server.id,
        revision: 2,
        allowAllTools: false,
        allowedTools: [],
        allowServerGuidance: true,
        approvedGuidanceHash: null,
      }),
    ).rejects.toThrow(/cannot be cleared/);

    // Simulate remote drift observed during background refresh.
    const hash2 = "2".repeat(64);
    f.server.observedGuidanceHash = hash2;
    expect((await f.client.mcp.servers.list())[0]).toMatchObject({
      allowServerGuidance: true,
      guidanceChanged: true,
    });

    // Re-approving with the new hash clears guidanceChanged immediately.
    const reapproved = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 2,
      allowAllTools: false,
      allowedTools: [],
      allowServerGuidance: true,
      approvedGuidanceHash: hash2,
    });
    expect(reapproved).toMatchObject({
      allowServerGuidance: true,
      guidanceChanged: false,
      revision: 3,
    });

    // Turning off clears approvedGuidanceHash.
    const disabled = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 3,
      allowAllTools: false,
      allowedTools: [],
      allowServerGuidance: false,
    });
    expect(disabled).toMatchObject({
      allowServerGuidance: false,
      guidanceChanged: false,
      revision: 4,
    });
    expect(f.server.approvedGuidanceHash).toBeNull();
  });

  it("persists per-bot MCP visibility, rejects foreign botIds, and filters assignments", async () => {
    const f = fixture();
    // Reject unknown/foreign bot IDs.
    await expect(
      f.client.mcp.servers.setTools({
        id: f.server.id,
        revision: 1,
        allowAllTools: true,
        allowedTools: [],
        botScope: "selected",
        botIds: ["bot-1", "foreign-bot"],
      }),
    ).rejects.toThrow(/not available in this space/);

    const scoped = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 1,
      allowAllTools: true,
      allowedTools: [],
      botScope: "selected",
      botIds: ["bot-1"],
    });
    expect(scoped).toMatchObject({
      botScope: "selected",
      botIds: ["bot-1"],
      revision: 2,
    });
    expect(await f.client.mcp.assignments.list({ botId: "bot-1" })).toHaveLength(1);
    expect(await f.client.mcp.assignments.list({ botId: "bot-2" })).toHaveLength(0);

    // Switching back to "all" clears bot_mcp_servers rows and restores visibility.
    const restored = await f.client.mcp.servers.setTools({
      id: f.server.id,
      revision: 2,
      allowAllTools: true,
      allowedTools: [],
      botScope: "all",
    });
    expect(restored).toMatchObject({
      botScope: "all",
      botIds: [],
      revision: 3,
    });
    expect(await f.client.mcp.assignments.list({ botId: "bot-2" })).toHaveLength(1);
  });

  it("cannot change retention with a stale revision or another user or Space", async () => {
    const f = fixture();
    const input = {
      id: f.server.id,
      revision: 1,
      allowAllTools: false,
      allowedTools: [],
      verbatimResults: true,
    };
    for (const client of [
      f.clientFor({ ...actor, userId: "other-user" }),
      f.clientFor({ ...actor, spaceId: "other-space" }),
    ]) {
      await expect(client.mcp.servers.setTools(input)).rejects.toThrow();
    }
    await expect(f.client.mcp.servers.setTools({ ...input, revision: 2 })).rejects.toThrow(
      "changed",
    );
    expect(f.server).toMatchObject({
      verbatimResults: false,
      allowAllTools: false,
      allowedTools: [],
      revision: 1,
    });
  });

  it("saves one explicit allowlist for existing and future bots and paints their pending cards", async () => {
    const { client, server, messages, prisma } = fixture();
    const saved = await client.mcp.servers.setTools({
      id: "server",
      revision: 1,
      allowAllTools: false,
      allowedTools: ["read", "read"],
    });
    expect(saved).toMatchObject({ allowAllTools: false, allowedTools: ["read"], revision: 2 });
    expect(server.allowedTools).toEqual(["read"]);
    expect(statuses(messages)).toEqual(["connected", "connected", "connected"]);
    for (const botId of ["bot-1", "bot-2", "future-bot"]) {
      expect(await client.mcp.assignments.list({ botId })).toMatchObject([
        { botId, serverId: "server", allowAllTools: false, allowedTools: ["read"] },
      ]);
    }
    expect(prisma.botMcpServer.createMany).not.toHaveBeenCalled();
    expect(prisma.botMcpServer.upsert).not.toHaveBeenCalled();
    expect(prisma.botMcpServer.findMany).not.toHaveBeenCalled();
  });

  it("rejects stale settings and old per-Bot replacement without changing the shared policy", async () => {
    const { client, server } = fixture();
    await client.mcp.servers.setTools({
      id: "server",
      revision: 1,
      allowAllTools: false,
      allowedTools: ["read"],
    });
    await expect(
      client.mcp.servers.setTools({
        id: "server",
        revision: 1,
        allowAllTools: true,
        allowedTools: [],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      client.mcp.assignments.replace({ botId: "bot-1", assignments: [] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(server).toMatchObject({ revision: 2, allowAllTools: false, allowedTools: ["read"] });
  });

  it("requires the original card revision and rejects missing, dismissed, or superseded cards", async () => {
    const { client, server, messages } = fixture();
    const approve = { botId: "bot-1", serverId: "server", threadId: "thread-bot-1" };
    await expect(client.mcp.assignments.approve(approve)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(client.mcp.assignments.approve({ ...approve, revision: 2 })).rejects.toMatchObject(
      { code: "CONFLICT" },
    );
    await client.mcp.assignments.dismiss(approve);
    await expect(client.mcp.assignments.approve({ ...approve, revision: 1 })).rejects.toMatchObject(
      { code: "CONFLICT" },
    );
    expect(server).toMatchObject({ allowAllTools: false, allowedTools: [], revision: 1 });
    expect(statuses(messages)).toEqual(["dismissed", "pending", "pending"]);
  });

  it("keeps a dismissed approval closed when a revisioned request omits the thread", async () => {
    const { client, server, messages } = fixture();
    await client.mcp.assignments.dismiss({
      botId: "bot-1",
      serverId: "server",
      threadId: "thread-bot-1",
    });
    await expect(
      client.mcp.assignments.approve({
        botId: "bot-1",
        serverId: "server",
        revision: 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(server).toMatchObject({ revision: 1, allowAllTools: false });
    expect(statuses(messages)).toEqual(["dismissed", "pending", "pending"]);
  });

  it("does not widen an existing restricted policy through another Bot's old approval card", async () => {
    const { client, server, messages } = fixture();
    await client.mcp.servers.setTools({
      id: "server",
      revision: 1,
      allowAllTools: false,
      allowedTools: ["read"],
    });
    const card = messages[1]!.blocks[0] as Extract<MessageBlock, { kind: "mcp_approval" }>;
    card.status = "pending";
    card.serverRevision = 2;
    await client.mcp.assignments.approve({
      botId: "bot-2",
      serverId: "server",
      threadId: "thread-bot-2",
      revision: 2,
    });
    expect(server).toMatchObject({ allowAllTools: false, allowedTools: ["read"], revision: 2 });
    expect(statuses(messages)).toEqual(["connected", "connected", "connected"]);
  });

  it("enables all tools only after an explicit current card approval and rejects its replay", async () => {
    const { client, server, messages } = fixture();
    const approve = { botId: "bot-1", serverId: "server", threadId: "thread-bot-1", revision: 1 };
    await client.mcp.assignments.approve(approve);
    expect(server).toMatchObject({
      allowAllTools: true,
      allowedTools: [],
      revision: 2,
      t3PolicyFrom: 1,
      t3PolicyThrough: 2,
    });
    expect(statuses(messages)).toEqual(["connected", "connected", "connected"]);
    await expect(client.mcp.assignments.approve(approve)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await client.mcp.assignments.dismiss(approve);
    expect(server).toMatchObject({ allowAllTools: true, revision: 2 });
  });

  it.each(["settings", "card"])(
    "keeps policy, revision and all Bot cards consistent when %s wins",
    async (winner) => {
      const { client, server, messages, firstTransaction } = fixture();
      const settings = () =>
        client.mcp.servers.setTools({
          id: "server",
          revision: 1,
          allowAllTools: false,
          allowedTools: ["read"],
        });
      const card = () =>
        client.mcp.assignments.approve({
          botId: "bot-1",
          serverId: "server",
          threadId: "thread-bot-1",
          revision: 1,
        });
      const leading = winner === "settings" ? settings() : card();
      await firstTransaction;
      const trailing = winner === "settings" ? card() : settings();
      const outcomes = await Promise.allSettled([leading, trailing]);
      expect(outcomes[0]?.status).toBe("fulfilled");
      expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });
      expect(server).toMatchObject({
        revision: 2,
        allowAllTools: winner === "card",
        allowedTools: winner === "card" ? [] : ["read"],
      });
      expect(statuses(messages)).toEqual(["connected", "connected", "connected"]);
    },
  );

  it("keeps server policy changes isolated by both user and Space", async () => {
    const { clientFor, server } = fixture();
    for (const foreign of [
      { ...actor, userId: "other-user" },
      { ...actor, spaceId: "other-space" },
    ]) {
      const client = clientFor(foreign);
      await expect(
        client.mcp.servers.setTools({
          id: "server",
          revision: 1,
          allowAllTools: true,
          allowedTools: [],
        }),
      ).rejects.toThrow();
      await expect(
        client.mcp.assignments.approve({ botId: "bot-1", serverId: "server", revision: 1 }),
      ).rejects.toThrow();
    }
    expect(server).toMatchObject({ revision: 1, allowAllTools: false });
  });
});
