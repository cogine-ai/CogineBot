import { createHash } from "node:crypto";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import type { Computer, McpServer, PrismaClient } from "@rakazo/db";

// Reserved registration address. Never resolve it or take a destination from tool arguments.
export const cloudEndpoint = "https://cloud-t3.invalid/mcp";
export const cloudComputer = Symbol("cloud computer ID");
export const cloudAccess = Symbol("dedicated T3 access");
export const cloudProjectFile = Symbol("dedicated T3 project file");
export type CloudContext = AdapterContext & {
  [cloudProjectFile]?: (path: string) => Promise<Uint8Array>;
  [cloudComputer]?: string;
  [cloudAccess]?: "owner" | { threadId: string };
};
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
  >,
  context: AdapterContext,
) {
  return (
    computer.kind === "docker" &&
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
  return Boolean(
    access &&
      (!call ||
        (call.name === "t3_thread_read" &&
          call.args.threadId === access.threadId &&
          call.args.environmentId === undefined)),
  );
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
      !["initialize", "notifications/initialized", "tools/list", "tools/call"].includes(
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

// Traverse by directory descriptor. Never follow a link out of the reviewed checkout.
const readTextFile = `import os, sys, stat, base64
parts = sys.argv[1].split("/")
fd = os.open("/home/rakazo", os.O_DIRECTORY | os.O_NOFOLLOW)
for part in ["t3-projects", *parts[:-1]]:
    fd = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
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
) {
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
  let output = "";
  let ok = false;
  for await (const event of sandbox.execute(
    { id, botId, kind: "docker", providerRef: id },
    { argv: ["/usr/bin/python3", "-I", "-S", "-c", readTextFile, path], timeoutMs: 10000 },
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
