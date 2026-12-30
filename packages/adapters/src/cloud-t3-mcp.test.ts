import type {
  AdapterContext,
  CommandRequest,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { expect, it } from "vitest";
import {
  CLOUD_WAKE_MAX_AUTO_SENDS,
  cloudAccess,
  cloudDeliveryReader,
  cloudEndpoint,
  cloudIdentity,
  cloudModeSetting,
  cloudWakeAllowedTools,
  desktopMcpFetch,
  eligibleCloudComputer,
  ensureCloudServer,
  isOwnerDedicatedCloudRoutine,
  permitsCloud,
  readCloudProjectFile,
  resolveCloudWakeAutoSendBudget,
} from "./cloud-t3-mcp.js";
import { McpSession } from "./mcp-transport.js";

const registration = {
  serverId: "server",
  botId: "bot",
  computerId: "computer",
  mode: "full-access",
  sandbox: {} as SandboxProvider,
};
const server = { id: "server", endpoint: cloudEndpoint, transport: "streamable_http" };
const base: AdapterContext = {
  botId: "bot",
  userId: "owner",
  spaceId: "space",
  operationId: "op",
  traceId: "op",
  signal: new AbortController().signal,
};

it("requires a trusted owner context and the configured dedicated registration", () => {
  const owner = { ...base, [cloudAccess]: "owner" as const };
  expect(permitsCloud(registration, server, owner)).toBe(true);
  expect(permitsCloud(undefined, server, owner)).toBe(false);
  expect(permitsCloud(registration, server, base)).toBe(false);
  expect(permitsCloud(registration, server, { ...owner, botId: "other" })).toBe(false);
  const inspect = { ...registration, mode: "inspect" };
  expect(permitsCloud(inspect, server, owner, { name: "t3_thread_list", args: {} })).toBe(true);
  expect(permitsCloud(inspect, server, owner, { name: "t3_thread_launch", args: {} })).toBe(false);
  expect(permitsCloud(registration, { ...server, id: "other" }, owner)).toBe(false);
  expect(
    permitsCloud(registration, { ...server, endpoint: "https://example.org/mcp" }, owner),
  ).toBe(false);
  expect(
    permitsCloud(
      registration,
      { ...server, id: "normal", endpoint: "https://example.org/mcp" },
      base,
    ),
  ).toBe(true);
});

it("limits a background reader to its bound thread", () => {
  const watcher = { ...base, [cloudAccess]: { threadId: "bound" } };
  const call = { name: "t3_thread_read", args: { threadId: "bound" } };
  expect(permitsCloud(registration, server, watcher, call)).toBe(true);
  const scoped = { ...base, [cloudAccess]: { threadId: "bound", environmentId: "desktop" } };
  for (const environmentId of ["desktop", "other", undefined]) {
    expect(
      permitsCloud(registration, server, scoped, {
        ...call,
        args: { ...call.args, environmentId },
      }),
    ).toBe(environmentId === "desktop");
  }
  expect(
    permitsCloud(registration, server, watcher, { ...call, args: { threadId: "other" } }),
  ).toBe(false);
  expect(permitsCloud(registration, server, watcher, { ...call, name: "t3_thread_send" })).toBe(
    false,
  );
  expect(
    permitsCloud(registration, server, watcher, {
      ...call,
      args: { threadId: "bound", environmentId: "other" },
    }),
  ).toBe(false);
});

it("permits scoped t3_thread_send on holding-backed wakes with strict thread, mode, and per-run caps", () => {
  const wakeAccess = {
    threadId: "bound",
    environmentId: "desktop",
    allowSend: true,
    sendsUsed: 0,
    maxSendsInRun: 1,
  };
  const wakeCtx = { ...base, [cloudAccess]: wakeAccess };
  const sendCall = {
    name: "t3_thread_send",
    args: { threadId: "bound", environmentId: "desktop", message: "Proceed to M3" },
  };
  expect(permitsCloud(registration, server, wakeCtx, sendCall)).toBe(true);
  expect(cloudWakeAllowedTools(wakeAccess, "full-access")).toEqual(
    new Set(["t3_thread_read", "t3_thread_send"]),
  );
  // Read-only inspect mode never allows t3_thread_send.
  expect(permitsCloud({ ...registration, mode: "inspect" }, server, wakeCtx, sendCall)).toBe(false);
  expect(cloudWakeAllowedTools(wakeAccess, "inspect")).toEqual(new Set(["t3_thread_read"]));
  // Strict threadId and environmentId pinning.
  expect(
    permitsCloud(registration, server, wakeCtx, {
      ...sendCall,
      args: { ...sendCall.args, threadId: "other" },
    }),
  ).toBe(false);
  expect(
    permitsCloud(registration, server, wakeCtx, {
      ...sendCall,
      args: { ...sendCall.args, environmentId: "other" },
    }),
  ).toBe(false);
  expect(
    permitsCloud(registration, server, wakeCtx, {
      ...sendCall,
      args: { threadId: "bound", message: "missing env" },
    }),
  ).toBe(false);
  // Other write/discovery tools remain forbidden on wake runs.
  for (const forbidden of [
    "t3_thread_launch",
    "t3_thread_interrupt",
    "t3_pending_request",
    "t3_project_list",
  ]) {
    expect(
      permitsCloud(registration, server, wakeCtx, {
        name: forbidden,
        args: { threadId: "bound", environmentId: "desktop" },
      }),
    ).toBe(false);
  }
  // Once the per-run cap is reached, further t3_thread_send calls are rejected while reads stay allowed.
  wakeAccess.sendsUsed = 1;
  expect(permitsCloud(registration, server, wakeCtx, sendCall)).toBe(false);
  expect(
    permitsCloud(registration, server, wakeCtx, {
      name: "t3_thread_read",
      args: { threadId: "bound", environmentId: "desktop" },
    }),
  ).toBe(true);
});

it("scopes signal_pool readTargets strictly to DB-verified bindings for t3_thread_read only", () => {
  const signalAccess = {
    threadId: "bound-primary",
    environmentId: "desktop",
    readTargets: [{ threadId: "bound-secondary", environmentId: undefined }],
  };
  const signalCtx = { ...base, [cloudAccess]: signalAccess };

  expect(cloudWakeAllowedTools(signalAccess, "full-access")).toEqual(new Set(["t3_thread_read"]));
  // Primary and secondary DB-verified bindings are readable with exact environmentId matching.
  expect(
    permitsCloud(registration, server, signalCtx, {
      name: "t3_thread_read",
      args: { threadId: "bound-primary", environmentId: "desktop" },
    }),
  ).toBe(true);
  expect(
    permitsCloud(registration, server, signalCtx, {
      name: "t3_thread_read",
      args: { threadId: "bound-secondary" },
    }),
  ).toBe(true);
  // Unlisted threadId or mismatched environmentId are rejected.
  expect(
    permitsCloud(registration, server, signalCtx, {
      name: "t3_thread_read",
      args: { threadId: "injected-from-signal", environmentId: "desktop" },
    }),
  ).toBe(false);
  expect(
    permitsCloud(registration, server, signalCtx, {
      name: "t3_thread_read",
      args: { threadId: "bound-secondary", environmentId: "desktop" },
    }),
  ).toBe(false);
  // Write tools remain strictly forbidden on signal_pool read-only access (including readTargets).
  for (const forbidden of ["t3_thread_send", "t3_thread_launch", "t3_thread_interrupt"]) {
    expect(
      permitsCloud(registration, server, signalCtx, {
        name: forbidden,
        args: { threadId: "bound-primary", environmentId: "desktop" },
      }),
    ).toBe(false);
    expect(
      permitsCloud(registration, server, signalCtx, {
        name: forbidden,
        args: { threadId: "bound-secondary" },
      }),
    ).toBe(false);
  }
  // Even if allowSend were enabled on primary, readTargets never allow t3_thread_send.
  const mixedCtx = {
    ...base,
    [cloudAccess]: { ...signalAccess, allowSend: true, sendsUsed: 0, maxSendsInRun: 1 },
  };
  expect(
    permitsCloud(registration, server, mixedCtx, {
      name: "t3_thread_send",
      args: { threadId: "bound-secondary", message: "sneaky send" },
    }),
  ).toBe(false);
});

it("enables read-only fleet tools on signal_pool T3 triage while blocking all writes and unlisted thread reads", () => {
  const fleetAccess = {
    threadId: "ext-thread-1",
    environmentId: "desktop",
    readTargets: [{ threadId: "bound-thread-1", environmentId: undefined }],
    readOnlyFleet: true,
    allowSend: false,
  };
  const fleetCtx = { ...base, [cloudAccess]: fleetAccess };

  expect(cloudWakeAllowedTools(fleetAccess, "full-access")).toEqual(
    new Set(["t3_thread_list", "t3_thread_read", "list_thread_pull_requests"]),
  );
  expect(
    permitsCloud(registration, server, fleetCtx, { name: "t3_thread_list", args: { limit: 20 } }),
  ).toBe(true);
  expect(
    permitsCloud(registration, server, fleetCtx, {
      name: "t3_thread_read",
      args: { threadId: "ext-thread-1", environmentId: "desktop" },
    }),
  ).toBe(true);
  expect(
    permitsCloud(registration, server, fleetCtx, {
      name: "list_thread_pull_requests",
      args: { threadId: "bound-thread-1" },
    }),
  ).toBe(true);
  expect(
    permitsCloud(registration, server, fleetCtx, {
      name: "list_thread_pull_requests",
      args: { threadId: "unlisted-thread" },
    }),
  ).toBe(false);
  expect(
    permitsCloud(registration, server, fleetCtx, {
      name: "t3_thread_read",
      args: { threadId: "unlisted-thread", environmentId: "desktop" },
    }),
  ).toBe(false);
  for (const forbidden of [
    "t3_thread_send",
    "t3_thread_launch",
    "t3_thread_interrupt",
    "t3_pending_request",
  ]) {
    expect(
      permitsCloud(registration, server, fleetCtx, {
        name: forbidden,
        args: { threadId: "ext-thread-1", environmentId: "desktop" },
      }),
    ).toBe(false);
  }
  // If allowSend were ever set alongside readOnlyFleet, fleet tools stay hidden and blocked.
  const contradictory = { ...fleetAccess, allowSend: true, sendsUsed: 0, maxSendsInRun: 1 };
  expect(cloudWakeAllowedTools(contradictory, "full-access")).toEqual(
    new Set(["t3_thread_read", "t3_thread_send"]),
  );
  expect(
    permitsCloud(
      registration,
      { ...server },
      { ...base, [cloudAccess]: contradictory },
      {
        name: "t3_thread_list",
        args: {},
      },
    ),
  ).toBe(false);
});

it("enforces open non-standing holding and consecutive auto-send budget since latest owner message", async () => {
  const holdingCreatedAt = new Date("2026-12-21T10:00:00Z");
  const ownerMessageAt = new Date("2026-12-21T10:30:00Z");
  let holdingRow: { id: string; createdAt: Date } | null = {
    id: "hold-1",
    createdAt: holdingCreatedAt,
  };
  let ownerMsgRow: { createdAt: Date } | null = { createdAt: ownerMessageAt };
  let chainCount = 2;
  let runCount = 0;
  let lastChainWhere: Record<string, unknown> | undefined;
  let shouldThrow = false;

  const prisma = {
    scratchpadItem: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        if (shouldThrow) throw new Error("db down");
        expect(where).toMatchObject({ status: "open", kind: "held" });
        return holdingRow;
      },
    },
    message: {
      findFirst: async () => ownerMsgRow,
    },
    externalEffect: {
      count: async ({ where }: { where: Record<string, unknown> }) => {
        if ("runId" in where) return runCount;
        lastChainWhere = where;
        return chainCount;
      },
    },
  } as unknown as Pick<PrismaClient, "scratchpadItem" | "message" | "externalEffect">;

  const input = {
    spaceId: "space",
    userId: "owner",
    botId: "bot",
    threadId: "chat-1",
    runId: "run-wake-3",
    holdingId: "hold-1",
  };

  // Allowed when open holding exists and chain count is below limit.
  const ok = await resolveCloudWakeAutoSendBudget(prisma, input);
  expect(ok).toEqual({
    allowSend: true,
    budgetExhausted: false,
    usedInChain: 2,
    usedInRun: 0,
    remaining: CLOUD_WAKE_MAX_AUTO_SENDS - 2,
    limit: CLOUD_WAKE_MAX_AUTO_SENDS,
  });
  expect(lastChainWhere?.createdAt).toEqual({ gt: ownerMessageAt });
  expect(lastChainWhere?.status).toEqual({ in: ["executing", "completed", "uncertain"] });

  // Falls back to holding.createdAt when no newer owner message exists.
  ownerMsgRow = null;
  await resolveCloudWakeAutoSendBudget(prisma, input);
  expect(lastChainWhere?.createdAt).toEqual({ gt: holdingCreatedAt });

  // Blocks when consecutive unattended send limit is reached.
  chainCount = 5;
  const exhausted = await resolveCloudWakeAutoSendBudget(prisma, { ...input, limit: 5 });
  expect(exhausted).toMatchObject({ allowSend: false, budgetExhausted: true, remaining: 0 });

  // Blocks when this wake run already sent once (crash/resume safety).
  chainCount = 1;
  runCount = 1;
  const alreadySent = await resolveCloudWakeAutoSendBudget(prisma, { ...input, limit: 5 });
  expect(alreadySent).toMatchObject({
    allowSend: false,
    budgetExhausted: false,
    usedInRun: 1,
    remaining: 4,
  });

  // Blocks when holding is missing/closed/standing or holdingId omitted.
  runCount = 0;
  holdingRow = null;
  expect((await resolveCloudWakeAutoSendBudget(prisma, input)).allowSend).toBe(false);
  expect(
    (await resolveCloudWakeAutoSendBudget(prisma, { ...input, holdingId: undefined })).allowSend,
  ).toBe(false);

  // Fails closed on DB error.
  holdingRow = { id: "hold-1", createdAt: holdingCreatedAt };
  shouldThrow = true;
  expect((await resolveCloudWakeAutoSendBudget(prisma, input)).allowSend).toBe(false);
});

it("uses the MCP SDK handshake and call over the pinned desktop without a host network request", async () => {
  const methods: string[] = [];
  const sandbox = {
    supportsCloudT3: async () => true,
    async *execute(computer: ComputerRef, { argv }: CommandRequest) {
      expect(computer.id).toBe("container");
      expect(argv[0]).toBe("/usr/local/bin/rakazo-t3-mcp");
      const packet = JSON.parse(Buffer.from(argv[1]!, "base64").toString());
      const { method, id, params } = JSON.parse(packet.body);
      expect(packet.grant).toBe("full-access");
      methods.push(method);
      if (method !== "initialize") expect(packet.session).toBe("session");
      if (method === "tools/call") expect(params.name).toBe("t3_thread_read");
      const result =
        method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            }
          : { content: [{ type: "text", text: "done" }] };
      yield {
        type: "stdout",
        data: JSON.stringify({
          status: id === undefined ? 202 : 200,
          type: "application/json",
          session: "session",
          body:
            id === undefined
              ? ""
              : JSON.stringify({ jsonrpc: "2.0", id, result: method === "ping" ? {} : result }),
        }),
      };
      yield { type: "exit", code: 0 };
    },
  } as unknown as SandboxProvider;
  let active = true;
  const prisma = {
    bot: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        expect(where).toMatchObject({
          id: "bot",
          userId: "owner",
          spaceId: "space",
          computerId: "computer",
          computer: { kind: "docker", scope: "dedicated", controlHolder: { not: "user" } },
        });
        return active ? { computer: { providerRef: "container", homeKey: "bot" } } : null;
      },
    },
  } as unknown as PrismaClient;
  const transport = desktopMcpFetch(prisma, { ...registration, sandbox }, base);
  const client = new McpSession();
  try {
    await client.connectComputer(cloudEndpoint, transport, base.signal);
    await client.ping(base.signal);
    await expect(
      client.callTool(
        "t3_thread_read",
        { threadId: "bound" },
        {
          beforeDispatch: async () => {
            throw new Error("policy changed");
          },
        },
      ),
    ).rejects.toThrow();
    expect(await client.callTool("t3_thread_read", { threadId: "bound" })).toMatchObject({
      content: [{ text: "done" }],
    });
    active = false;
    await expect(client.callTool("t3_thread_read", {})).rejects.toThrow();
    await expect(transport("https://other.invalid/mcp")).rejects.toThrow();
    expect(methods).toEqual(["initialize", "notifications/initialized", "ping", "tools/call"]);
  } finally {
    await client.close();
  }
});

it("refuses traversal, inspection-only delivery and a switched computer before file reads", async () => {
  let lookups = 0;
  const prisma = {
    bot: {
      findFirst: async () => {
        lookups++;
        return null;
      },
    },
  } as unknown as PrismaClient;
  for (const path of ["repo/../file", "repo/.git/config", "/tmp/file", "repo//file", "repo/./a"]) {
    await expect(readCloudProjectFile(prisma, registration, base, path)).rejects.toThrow(
      "Invalid T3",
    );
  }
  await expect(
    readCloudProjectFile(prisma, { ...registration, mode: "inspect" }, base, "repo/src/main.rs"),
  ).rejects.toThrow("Invalid T3");
  expect(lookups).toBe(0);
  await expect(
    readCloudProjectFile(prisma, registration, base, "repo/src/main.rs"),
  ).rejects.toThrow("unavailable");
  expect(lookups).toBe(1);
});

it("binds each Bot and computer separately, never the team or a different owner", async () => {
  const computer = {
    id: "one",
    scope: "dedicated",
    kind: "docker",
    homeKey: "bot",
    userId: "owner",
    spaceId: "space",
    controlHolder: "none",
    stopRequestedAt: null,
    state: "running",
  };
  expect(eligibleCloudComputer(computer, base)).toBe(true);
  expect(eligibleCloudComputer({ ...computer, state: "suspended" }, base)).toBe(true);
  // A freshly switched dedicated computer starts as a stopped `fake` placeholder before first boot.
  const freshPlaceholder = { ...computer, kind: "fake", state: "stopped", providerRef: null };
  expect(eligibleCloudComputer(freshPlaceholder, base)).toBe(false);
  expect(eligibleCloudComputer(freshPlaceholder, base, { sandboxKind: "fake" })).toBe(false);
  expect(eligibleCloudComputer(freshPlaceholder, base, { sandboxKind: "docker" })).toBe(true);
  expect(
    eligibleCloudComputer({ ...freshPlaceholder, state: "running" }, base, {
      sandboxKind: "docker",
    }),
  ).toBe(false);
  expect(
    eligibleCloudComputer({ ...freshPlaceholder, providerRef: "existing" }, base, {
      sandboxKind: "docker",
    }),
  ).toBe(false);
  // Fail closed when providerRef is omitted (undefined) or empty string.
  expect(
    eligibleCloudComputer({ ...freshPlaceholder, providerRef: undefined }, base, {
      sandboxKind: "docker",
    }),
  ).toBe(false);
  expect(
    eligibleCloudComputer({ ...freshPlaceholder, providerRef: "" }, base, {
      sandboxKind: "docker",
    }),
  ).toBe(false);
  for (const diff of [
    { scope: "team" },
    { controlHolder: "user" },
    { userId: "other" },
    { homeKey: "else" },
    { kind: "desktop" },
    { spaceId: "other" },
    { stopRequestedAt: new Date() },
  ])
    expect(eligibleCloudComputer({ ...computer, ...diff }, base)).toBe(false);
  expect(cloudIdentity("bot", "one")).toEqual(cloudIdentity("bot", "one"));
  expect(cloudIdentity("bot", "two").id).not.toBe(cloudIdentity("bot", "one").id);
  expect(cloudIdentity("other", "one").id).not.toBe(cloudIdentity("bot", "one").id);
  expect(cloudModeSetting("")).toBe("full-access");
  expect(cloudModeSetting("inspect")).toBe("inspect");
  expect(cloudModeSetting("off")).toBeUndefined();
  expect(cloudModeSetting("invalid")).toBeUndefined();
});

it("allows Cloud T3 only on owner-authored private non-event routines", () => {
  const valid = {
    voiceCall: false,
    messagingChannelRun: false,
    channelId: null,
    thread: {
      userId: "owner",
      botId: "bot-1",
      groupId: null,
      externalConversationId: null,
      memberBotId: null,
      teamBotId: null,
    },
    bot: {
      id: "bot-1",
      userId: "owner",
      teamAccessKey: null,
      sharedChat: false,
    },
    run: {
      userId: "owner",
      trigger: "routine",
      origin: "human",
      routineId: "routine-1",
      sourceMessageId: null,
      parentRunId: null,
      memberGrant: null,
      clientNonce: "routine-timer:routine-1:2026-12-29T02:20:00.000Z",
    },
    task: {
      routineInstructions: "Run hourly PulseOps coding milestone with Cloud T3.",
      connectionIds: [],
    },
  };
  expect(isOwnerDedicatedCloudRoutine(valid)).toBe(true);
  expect(
    isOwnerDedicatedCloudRoutine({
      ...valid,
      run: { ...valid.run, clientNonce: "routine-test:abc" },
    }),
  ).toBe(true);
  expect(
    isOwnerDedicatedCloudRoutine({
      ...valid,
      run: { ...valid.run, clientNonce: null },
    }),
  ).toBe(true);

  const deniedCases = [
    { ...valid, voiceCall: true },
    { ...valid, messagingChannelRun: true },
    { ...valid, channelId: "chan-1" },
    { ...valid, thread: { ...valid.thread, groupId: "group-1" } },
    { ...valid, thread: { ...valid.thread, externalConversationId: "ext-1" } },
    { ...valid, thread: { ...valid.thread, memberBotId: "member-1" } },
    { ...valid, thread: { ...valid.thread, teamBotId: "team-1" } },
    { ...valid, thread: { ...valid.thread, userId: "other" } },
    { ...valid, thread: { ...valid.thread, botId: "other-bot" } },
    { ...valid, bot: { ...valid.bot, userId: "other" } },
    { ...valid, bot: { ...valid.bot, teamAccessKey: "k", sharedChat: true } },
    { ...valid, run: { ...valid.run, trigger: "webhook" } },
    { ...valid, run: { ...valid.run, trigger: "messaging" } },
    { ...valid, run: { ...valid.run, trigger: "bot_message" } },
    { ...valid, run: { ...valid.run, origin: "bot_message" } },
    { ...valid, run: { ...valid.run, parentRunId: "parent-1" } },
    { ...valid, run: { ...valid.run, memberGrant: { spaceId: "space" } } },
    { ...valid, run: { ...valid.run, routineId: null } },
    { ...valid, run: { ...valid.run, sourceMessageId: "msg-1" } },
    {
      ...valid,
      run: { ...valid.run, clientNonce: "native-event:trig-1:1:deadbeef" },
    },
    { ...valid, task: { ...valid.task, connectionIds: ["conn-1"] } },
    { ...valid, task: { ...valid.task, routineInstructions: null } },
    { ...valid, task: { ...valid.task, routineInstructions: "   " } },
  ];
  for (const denied of deniedCases) {
    expect(isOwnerDedicatedCloudRoutine(denied)).toBe(false);
  }
});

it("reuses the desktop registration without enabling a disabled or altered server", async () => {
  const identity = cloudIdentity("bot", "computer");
  let overrides: Record<string, unknown> = {};
  const prisma = {
    mcpServer: {
      async upsert({
        where,
        create,
        update,
      }: {
        where: unknown;
        create: Record<string, unknown>;
        update: unknown;
      }) {
        expect(where).toEqual({ id: identity.id });
        expect(update).toEqual({});
        expect(create).toMatchObject({
          ...identity,
          userId: "owner",
          spaceId: "space",
          endpoint: cloudEndpoint,
        });
        return { ...create, enabled: true, ...overrides };
      },
    },
  } as unknown as PrismaClient;
  const ensure = () => ensureCloudServer(prisma, base, "computer");
  expect(await ensure()).toBe(identity.id);
  for (overrides of [
    { enabled: false },
    { userId: "other" },
    { spaceId: "other" },
    { endpoint: "https://example.org/mcp" },
    { secretId: "other" },
    { installId: "other" },
    { slug: "other" },
    { transport: "stdio" },
  ]) {
    expect(await ensure()).toBeUndefined();
  }
});

it("pins delivery to the watched worktree and never falls back on a failed lookup", async () => {
  const path = "/home/rakazo/.rakazo-t3/worktrees/demo/t3-test";
  const ctx = { ...base, [cloudAccess]: { threadId: "bound", environmentId: "local" } };
  const binding = { t3ThreadId: "bound", environmentId: "local" };
  const db = {
    t3ThreadBinding: { findFirst: async () => binding },
    bot: { findFirst: async () => ({ computer: { providerRef: "container", homeKey: "bot" } }) },
  } as unknown as PrismaClient;
  const calls: string[][] = [];
  const sandbox = {
    supportsCloudT3: async () => true,
    async *execute(_: ComputerRef, { argv }: CommandRequest) {
      calls.push(argv.slice(-4));
      yield { type: "stdout", data: "b2s=" };
      yield { type: "exit", code: 0 };
    },
  } as unknown as SandboxProvider;
  const reader = (worktreePath: unknown, threadId = "bound") =>
    cloudDeliveryReader(db, { ...registration, sandbox }, ctx, async () => ({
      ok: true,
      data: { thread: { threadId, status: "completed", worktreePath } },
    }));
  const read = reader(path);
  await read("demo/file", undefined, "org/demo");
  await expect(read("demo/file", "other", "org/demo")).rejects.toThrow();
  for (const bad of [
    undefined,
    "",
    "/tmp",
    "/home/rakazo/.rakazo-t3/worktrees/other/t3-test",
    `${path}/../etc`,
    `${path}/file`,
  ]) {
    await expect(reader(bad)("demo/file", undefined, "org/demo")).rejects.toThrow();
  }
  await expect(reader(path, "other")("demo/file", undefined, "org/demo")).rejects.toThrow();
  await expect(reader(null)("demo/file", undefined, "org/demo")).rejects.toThrow();
  binding.environmentId = "another";
  await expect(reader(path)("demo/file", undefined, "org/demo")).rejects.toThrow();
  expect(calls).toEqual([["demo/file", path, "local", "org/demo"]]);
});
