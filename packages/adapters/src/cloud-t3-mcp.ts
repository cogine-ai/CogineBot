import { createHash } from "node:crypto";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import type { Computer, McpServer, PrismaClient } from "@rakazo/db";
import { checkComputerDispatch } from "./mcp-transport.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import { T3ThreadReadResult } from "./t3-thread-wake.js";

// Reserved registration address. Never resolve it or take a destination from tool arguments.
export const cloudEndpoint = "https://cloud-t3.invalid/mcp";
export const cloudComputer = Symbol("cloud computer ID");
export const cloudAccess = Symbol("dedicated T3 access");
export const cloudProjectFile = Symbol("dedicated T3 project file");
/** Maximum consecutive unattended `t3_thread_send` continuations on a holding-backed Cloud T3 wake without an owner message. */
export const CLOUD_WAKE_MAX_AUTO_SENDS = 10;

export type CloudReadTarget = {
  threadId: string;
  environmentId?: string;
};

export type CloudWakeAccess = {
  threadId: string;
  environmentId?: string;
  /** Optional additional DB-verified read-only targets (used for signal_pool triage). */
  readTargets?: readonly CloudReadTarget[];
  /** Permits read-only fleet inspection (`t3_thread_list`, `t3_thread_read`, `list_thread_pull_requests`) when `allowSend` is not true. */
  readOnlyFleet?: boolean;
  /** Permits scoped auto-continuation via `t3_thread_send` to this exact bound thread. */
  allowSend?: boolean;
  /** Number of `t3_thread_send` calls already reserved/used in this wake run. */
  sendsUsed?: number;
  /** Hard per-wake cap on `t3_thread_send` calls (defaults to 1 when `allowSend` is true). */
  maxSendsInRun?: number;
};

export type CloudContext = AdapterContext & {
  [cloudProjectFile]?: (
    path: string,
    threadId?: string,
    repository?: string,
  ) => Promise<Uint8Array>;
  [cloudComputer]?: string;
  [cloudAccess]?: "owner" | CloudWakeAccess;
};

export type CloudWakeAutoSendBudget = {
  allowSend: boolean;
  budgetExhausted: boolean;
  usedInChain: number;
  usedInRun: number;
  remaining: number;
  limit: number;
};

const SIGNAL_FLEET_READ_TOOLS = new Set([
  "t3_thread_list",
  "t3_thread_read",
  "list_thread_pull_requests",
]);

export function cloudWakeAllowedTools(
  access: CloudContext[typeof cloudAccess],
  mode?: string,
): ReadonlySet<string> {
  if (access && access !== "owner") {
    if (access.allowSend === true && cloudModeSetting(mode) === "full-access") {
      return new Set(["t3_thread_read", "t3_thread_send"]);
    }
    if (access.readOnlyFleet === true && access.allowSend !== true) {
      return SIGNAL_FLEET_READ_TOOLS;
    }
  }
  return new Set(["t3_thread_read"]);
}

const NO_WAKE_AUTO_SEND: CloudWakeAutoSendBudget = {
  allowSend: false,
  budgetExhausted: false,
  usedInChain: 0,
  usedInRun: 0,
  remaining: 0,
  limit: CLOUD_WAKE_MAX_AUTO_SENDS,
};

/**
 * Determine whether a holding-backed Cloud T3 terminal wake may issue one scoped
 * `t3_thread_send` to continue the next milestone, enforcing an open non-standing holding
 * and a hard consecutive unattended send cap since the latest owner message.
 * Fails closed on any lookup error.
 */
export async function resolveCloudWakeAutoSendBudget(
  prisma: Pick<PrismaClient, "scratchpadItem" | "message" | "externalEffect">,
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    runId: string;
    holdingId?: string;
    limit?: number;
  },
): Promise<CloudWakeAutoSendBudget> {
  const limit = Math.max(0, Math.floor(input.limit ?? CLOUD_WAKE_MAX_AUTO_SENDS));
  if (!input.holdingId || limit === 0) {
    return { ...NO_WAKE_AUTO_SEND, limit };
  }
  try {
    const holding = await prisma.scratchpadItem.findFirst({
      where: {
        id: input.holdingId,
        spaceId: input.spaceId,
        botId: input.botId,
        status: "open",
        kind: "held",
      },
      select: { id: true, createdAt: true },
    });
    if (!holding) return { ...NO_WAKE_AUTO_SEND, limit };

    const latestOwnerMessage = await prisma.message.findFirst({
      where: {
        threadId: input.threadId,
        role: "user",
        authorUserId: input.userId,
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const since =
      latestOwnerMessage && latestOwnerMessage.createdAt > holding.createdAt
        ? latestOwnerMessage.createdAt
        : holding.createdAt;

    const [usedInChain, usedInRun] = await Promise.all([
      prisma.externalEffect.count({
        where: {
          spaceId: input.spaceId,
          status: { in: ["executing", "completed", "uncertain"] },
          createdAt: { gt: since },
          kind: { endsWith: "__t3_thread_send" },
          run: {
            id: { not: input.runId },
            botId: input.botId,
            threadId: input.threadId,
            trigger: "cloud_agent",
            holdingId: input.holdingId,
          },
        },
      }),
      prisma.externalEffect.count({
        where: {
          spaceId: input.spaceId,
          runId: input.runId,
          status: { in: ["executing", "completed", "uncertain"] },
          kind: { endsWith: "__t3_thread_send" },
        },
      }),
    ]);

    const remaining = Math.max(0, limit - usedInChain);
    const budgetExhausted = remaining === 0;
    const allowSend = remaining > 0 && usedInRun < 1;
    return { allowSend, budgetExhausted, usedInChain, usedInRun, remaining, limit };
  } catch {
    return { ...NO_WAKE_AUTO_SEND, limit };
  }
}
export type CloudRegistration = {
  serverId?: string;
  botId?: string;
  computerId?: string;
  mode?: string;
  sandbox: SandboxProvider;
};

export const inspectTools = new Set([
  "orchestrator_capabilities",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_worktree_list",
  "list_thread_pull_requests",
]);

const managedTools = [
  ...inspectTools,
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_interrupt",
  "t3_pending_request",
];

export function cloudModeSetting(value?: string) {
  if (!value || value === "full-access") return "full-access";
  if (value === "inspect") return "inspect";
}

/**
 * Whether a routine run is strictly an owner-authored, non-event-driven scheduled/test run on
 * the owner's private dedicated Bot thread and may therefore mount the Bot's dedicated Cloud T3
 * MCP server under the owner's normal action-approval rules.
 *
 * Excludes group chats, external/messaging threads, shared team bots, member grants, bot-created
 * schedules (`routineInstructions == null`), webhooks (`trigger === "webhook"`), and untrusted
 * native resource event deliveries (`native-event:*` / non-empty `task.connectionIds`).
 */
export function isOwnerDedicatedCloudRoutine(input: {
  voiceCall: boolean;
  messagingChannelRun: boolean;
  channelId?: string | null;
  thread: {
    userId: string;
    botId?: string | null;
    groupId?: string | null;
    externalConversationId?: string | null;
    memberBotId?: string | null;
    teamBotId?: string | null;
  };
  bot: {
    id: string;
    userId: string;
    teamAccessKey?: string | null;
    sharedChat?: boolean | null;
  };
  run: {
    userId: string;
    trigger: string;
    origin?: string | null;
    routineId?: string | null;
    sourceMessageId?: string | null;
    parentRunId?: string | null;
    memberGrant?: unknown;
    clientNonce?: string | null;
  };
  task: {
    routineInstructions?: string | null;
    connectionIds?: readonly string[];
  };
}): boolean {
  return (
    !input.voiceCall &&
    !input.messagingChannelRun &&
    !input.channelId &&
    !input.thread.groupId &&
    !input.thread.externalConversationId &&
    !input.thread.memberBotId &&
    !input.thread.teamBotId &&
    input.thread.userId === input.run.userId &&
    input.thread.botId === input.bot.id &&
    input.bot.userId === input.run.userId &&
    !(input.bot.teamAccessKey && input.bot.sharedChat) &&
    input.run.trigger === "routine" &&
    input.run.origin === "human" &&
    !input.run.parentRunId &&
    !input.run.memberGrant &&
    Boolean(input.run.routineId) &&
    !input.run.sourceMessageId &&
    !input.run.clientNonce?.startsWith("native-event:") &&
    (input.task.connectionIds?.length ?? 0) === 0 &&
    typeof input.task.routineInstructions === "string" &&
    input.task.routineInstructions.trim().length > 0
  );
}

export function eligibleCloudComputer(
  computer: Pick<
    Computer,
    | "kind"
    | "scope"
    | "homeKey"
    | "userId"
    | "spaceId"
    | "controlHolder"
    | "stopRequestedAt"
    | "state"
  > & { providerRef?: string | null },
  context: Pick<AdapterContext, "botId" | "spaceId" | "userId">,
  options?: { sandboxKind?: string },
) {
  const supportedKind =
    computer.kind === "docker" ||
    (options?.sandboxKind === "docker" &&
      computer.kind === "fake" &&
      computer.state === "stopped" &&
      computer.providerRef === null);
  return (
    supportedKind &&
    computer.scope === "dedicated" &&
    computer.homeKey === context.botId &&
    computer.userId === context.userId &&
    computer.spaceId === context.spaceId &&
    computer.controlHolder !== "user" &&
    !computer.stopRequestedAt &&
    ["running", "suspended", "stopped"].includes(computer.state)
  );
}

export function cloudIdentity(botId: string, computerId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([botId, computerId]))
    .digest("hex");
  return { id: `ct3${digest.slice(0, 30)}`, slug: `cloud-t3-${digest.slice(0, 10)}` };
}

export function cloudRegistration(
  options: Pick<CloudRegistration, "sandbox" | "mode"> | undefined,
  context: CloudContext,
): CloudRegistration | undefined {
  const computerId = context[cloudComputer];
  const botId = context.botId;
  const mode = cloudModeSetting(options?.mode);
  if (!options || !computerId || !botId || !mode) return;
  return {
    botId,
    computerId,
    mode,
    sandbox: options.sandbox,
    serverId: cloudIdentity(botId, computerId).id,
  };
}

export async function ensureCloudServer(
  prisma: PrismaClient,
  context: AdapterContext,
  computerId: string,
) {
  if (!context.botId) return;
  const identity = cloudIdentity(context.botId, computerId);
  const server = await prisma.mcpServer.upsert({
    where: { id: identity.id },
    create: {
      ...identity,
      spaceId: context.spaceId,
      userId: context.userId,
      name: "Cloud T3",
      description: "T3 Code on the dedicated computer",
      endpoint: cloudEndpoint,
      transport: "streamable_http",
      allowedTools: managedTools,
    },
    update: {},
  });
  if (
    server.enabled &&
    server.userId === context.userId &&
    server.spaceId === context.spaceId &&
    server.slug === identity.slug &&
    server.endpoint === cloudEndpoint &&
    server.transport === "streamable_http" &&
    !server.secretId &&
    !server.installId
  )
    return server.id;
}

export function permitsCloud(
  config: CloudRegistration | undefined,
  server: Pick<McpServer, "id" | "endpoint" | "transport">,
  context: CloudContext,
  call?: { name: string; args: Record<string, unknown> },
) {
  if (
    server.endpoint !== cloudEndpoint &&
    server.id !== config?.serverId &&
    !/^ct3[a-f0-9]{30}$/.test(server.id)
  )
    return true;
  const access = context[cloudAccess];
  if (
    !config?.computerId ||
    !config.botId ||
    (config.mode !== "full-access" && config.mode !== "inspect") ||
    server.id !== config.serverId ||
    server.endpoint !== cloudEndpoint ||
    server.transport !== "streamable_http" ||
    context.botId !== config.botId
  )
    return false;
  if (access === "owner")
    return (
      !call ||
      (managedTools.includes(call.name) &&
        (config.mode === "full-access" || inspectTools.has(call.name)))
    );
  if (!access) return false;
  if (!call) return true;
  const matchesPrimaryTarget =
    call.args.threadId === access.threadId && call.args.environmentId === access.environmentId;
  const matchesReadTarget =
    matchesPrimaryTarget ||
    Boolean(
      access.readTargets?.some(
        (target) =>
          call.args.threadId === target.threadId &&
          call.args.environmentId === target.environmentId,
      ),
    );
  if (call.name === "t3_thread_read") {
    return matchesReadTarget;
  }
  if (access.readOnlyFleet === true && access.allowSend !== true) {
    if (call.name === "t3_thread_list") return true;
    if (call.name === "list_thread_pull_requests") return matchesReadTarget;
    return false;
  }
  if (!matchesPrimaryTarget) return false;
  if (call.name === "t3_thread_send") {
    const maxSends = access.maxSendsInRun ?? 1;
    const sendsUsed = access.sendsUsed ?? 0;
    return config.mode === "full-access" && access.allowSend === true && sendsUsed < maxSends;
  }
  return false;
}

export function desktopMcpFetch(
  prisma: PrismaClient,
  config: CloudRegistration,
  { spaceId, userId }: AdapterContext,
): typeof fetch {
  const { botId, computerId, sandbox } = config;
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== cloudEndpoint || !botId || !computerId)
      throw new Error("Invalid dedicated T3 destination");
    // The SDK optionally opens a background GET stream. Only request/response POSTs are supported.
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.text();
    const message = JSON.parse(body);
    if (
      !["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"].includes(
        message.method,
      )
    )
      throw new Error("Unsupported dedicated MCP method");
    const id = await dedicatedComputer(prisma, botId, computerId, spaceId, userId);
    const packet = Buffer.from(
      JSON.stringify({
        body,
        grant: config.mode === "full-access" ? "full-access" : "read-only",
        session: request.headers.get("mcp-session-id"),
        version: request.headers.get("mcp-protocol-version"),
      }),
    ).toString("base64");
    if (packet.length > 120000) throw new Error("Dedicated T3 request too large");
    const operationId = crypto.randomUUID();
    let output = "";
    let ok = false;
    if (!(await sandbox.supportsCloudT3?.(request.signal, { id, botId, spaceId })))
      throw new Error("Dedicated T3 computer unavailable");
    if (message.method === "tools/call") await checkComputerDispatch();
    for await (const event of sandbox.execute(
      { id, botId, kind: "docker", providerRef: id },
      { argv: ["/usr/local/bin/rakazo-t3-mcp", packet], timeoutMs: 25000 },
      {
        operationId,
        traceId: operationId,
        spaceId,
        userId,
        botId,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(26000)]),
      },
    )) {
      if (event.type === "stdout") output += event.data;
      if (output.length > 8 * 1024 * 1024) throw new Error("Dedicated T3 response too large");
      if (event.type === "exit") ok = event.code === 0;
    }
    if (!ok) throw new Error("Dedicated T3 MCP request failed");
    const reply = JSON.parse(output);
    if (![200, 202, 204].includes(reply.status)) throw new Error("Invalid T3 MCP response");
    const headers = new Headers({ "content-type": reply.type });
    if (reply.session) headers.set("mcp-session-id", reply.session);
    return new Response(reply.body || null, { status: reply.status, headers });
  };
}

async function dedicatedComputer(
  prisma: PrismaClient,
  botId: string,
  computerId: string,
  spaceId: string,
  userId: string,
) {
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId,
      userId,
      computerId,
      deletionPending: false,
      computerSwitching: false,
      computer: {
        spaceId,
        userId,
        scope: "dedicated",
        kind: "docker",
        state: "running",
        controlHolder: { not: "user" },
        stopRequestedAt: null,
      },
    },
    select: { computer: { select: { providerRef: true, homeKey: true } } },
  });
  const id = bot?.computer?.providerRef;
  if (!id || bot?.computer?.homeKey !== botId) throw new Error("Dedicated T3 computer unavailable");

  return id;
}

// Resolve the workspace from the bound MCP server, never from a caller-supplied path.
export function cloudDeliveryReader(
  prisma: PrismaClient,
  config: CloudRegistration,
  context: CloudContext,
  read: T3ThreadReader,
) {
  const access = context[cloudAccess];
  const resolve = async (threadId: string) => {
    if (!config.botId || !config.serverId) throw new Error("Missing T3 registration.");
    const binding = await prisma.t3ThreadBinding.findFirst({
      where: {
        botId: config.botId,
        serverId: config.serverId,
        t3ThreadId: threadId,
        spaceId: context.spaceId,
        userId: context.userId,
      },
      select: {
        id: true,
        botId: true,
        serverId: true,
        spaceId: true,
        userId: true,
        t3ThreadId: true,
        environmentId: true,
      },
    });
    if (
      !binding ||
      !access ||
      (access !== "owner" && access.environmentId !== (binding.environmentId ?? undefined))
    )
      throw new Error("T3 delivery binding changed.");
    const result = await read(binding);
    const parsed = result.ok ? T3ThreadReadResult.safeParse(result.data) : undefined;
    if (!parsed?.success || parsed.data.thread.threadId !== threadId)
      throw new Error("Cannot verify T3 delivery thread.");
    const path = parsed.data.thread.worktreePath;
    if (typeof path !== "string" || !path) throw new Error("Cannot verify T3 worktree.");
    return { path, environmentId: binding.environmentId };
  };
  const workspaces = new Map<string, Awaited<ReturnType<typeof resolve>>>();
  return async (path: string, requested?: string, repository?: string) => {
    if (
      !repository ||
      !/^[a-z0-9-]+\/[a-z0-9_][a-z0-9_.-]*$/.test(repository) ||
      repository.split("/")[1] !== path.split("/")[0]?.toLowerCase()
    )
      throw new Error("Invalid T3 repository.");
    if (!access || (access !== "owner" && requested !== undefined && requested !== access.threadId))
      throw new Error("Unexpected T3 delivery thread.");
    const threadId = access === "owner" ? requested : access.threadId;
    if (!threadId)
      return readCloudProjectFile(prisma, config, context, path, undefined, repository);
    const workspace = workspaces.get(threadId) ?? (await resolve(threadId));
    workspaces.set(threadId, workspace);
    return readCloudProjectFile(prisma, config, context, path, workspace, repository);
  };
}

// Traverse by directory descriptor. Never follow a link out of the reviewed checkout.
const readTextFile = String.raw`import os, sys, stat, base64
parts = sys.argv[1].split("/")
root = os.open("/home/rakazo", os.O_DIRECTORY | os.O_NOFOLLOW)
def directory(fd, *names):
    for name in names:
        fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    return fd

def metadata(fd, name):
    entry = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    if not stat.S_ISREG(os.fstat(entry).st_mode): sys.exit(1)
    return os.read(entry, 4096).decode().rstrip("\n")

repo = directory(root, "t3-projects", parts[0])
worktree, environment, repository = sys.argv[2:]
if not repository or metadata(directory(repo, ".git"), "rakazo-source") != repository:
    sys.exit(1)
if environment and metadata(directory(root, ".rakazo-t3", "userdata"), "environment-id") != environment:
    sys.exit(1)
fd = repo
if worktree:
    name = worktree.split("/")[-1]
    fd = directory(root, ".rakazo-t3", "worktrees", parts[0], name)
    link = metadata(fd, ".git")
    entry = link.split("/")[-1]
    if entry in ("", ".", "..") or link != f"gitdir: /home/rakazo/t3-projects/{parts[0]}/.git/worktrees/{entry}":
        sys.exit(1)
    if metadata(directory(repo, ".git", "worktrees", entry), "gitdir") != worktree + "/.git":
        sys.exit(1)
fd = directory(fd, *parts[1:-1])
file = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
info = os.fstat(file)
if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1: sys.exit(1)
data = os.fdopen(file, "rb").read(262145)
if len(data) > 262144: sys.exit(1)
print(base64.b64encode(data).decode("ascii"), end="")`;

export async function readCloudProjectFile(
  prisma: PrismaClient,
  config: CloudRegistration,
  context: AdapterContext,
  path: string,
  workspace?: { path: string; environmentId: string | null },
  repository?: string,
) {
  const worktree = workspace?.path ?? "";
  const prefix = `/home/rakazo/.rakazo-t3/worktrees/${path.split("/")[0]}/`;
  if (
    worktree &&
    (!worktree.startsWith(prefix) ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(worktree.slice(prefix.length)))
  )
    throw new Error("Invalid T3 worktree.");
  const { botId, computerId, sandbox } = config;
  if (
    !botId ||
    !computerId ||
    config.mode !== "full-access" ||
    !path.includes("/") ||
    path.split("/").some((part) => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part))
  )
    throw new Error("Invalid T3 delivery path.");
  const id = await dedicatedComputer(prisma, botId, computerId, context.spaceId, context.userId);
  if (!(await sandbox.supportsCloudT3?.(context.signal, { id, botId, spaceId: context.spaceId })))
    throw new Error("Dedicated T3 computer unavailable");
  let output = "";
  let ok = false;
  for await (const event of sandbox.execute(
    { id, botId, kind: "docker", providerRef: id },
    {
      argv: [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        readTextFile,
        path,
        worktree,
        workspace?.environmentId ?? "",
        repository ?? "",
      ],
      timeoutMs: 10000,
    },
    {
      ...context,
      botId,
      operationId: crypto.randomUUID(),
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(11000)]),
    },
  )) {
    if (event.type === "stdout") output += event.data;
    if (output.length > 350000) throw new Error("T3 file too large.");
    if (event.type === "exit") ok = event.code === 0;
  }
  if (!ok) throw new Error("Unable to read a regular T3 project file.");
  return Buffer.from(output, "base64");
}
