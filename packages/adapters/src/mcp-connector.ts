import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorRoute,
  ConnectorTool,
  SecretStore,
} from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { McpDiscoveredTool, McpServerHealth, McpServerToolCatalog } from "@rakazo/contracts";
import {
  isLocalMcpHost,
  MCP_STDIO_OAUTH_REFERENCE,
  MCP_STDIO_OAUTH_REFERENCE_START,
  validateMcpStdioCredentials,
} from "@rakazo/contracts";
import { BUILTIN_FEISHU_MCP_COMMAND, connectorToolRequiresApproval } from "@rakazo/core";
import type { McpServer, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertManagedPluginActive,
  lockPluginInstall,
  PluginInstallInactiveError,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { catalogToolPrefix } from "./approval-effect.js";
import type { CloudContext, CloudRegistration } from "./cloud-t3-mcp.js";
import {
  cloudAccess,
  cloudEndpoint,
  cloudRegistration,
  cloudWakeAllowedTools,
  desktopMcpFetch,
  inspectTools,
  permitsCloud,
} from "./cloud-t3-mcp.js";
import { composioToolBatch } from "./composio-batch.js";
import type { ConnectorDispatchCheck } from "./connector-dispatch.js";
import { dispatchTransaction } from "./connector-dispatch.js";
import type { ConnectorCredentialMatches, ConnectorPayloadFormat } from "./connector-safety.js";
import {
  combineSignals,
  isMcpProtocolLabel,
  redactConnectorPayload,
  sanitizeConnectorError,
  tryRedactConnectorPayload,
} from "./connector-safety.js";
import { credentialDigest } from "./credential-digest.js";
import { appendToolCompletionAudit } from "./executor.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  executeLazyCatalogControl,
  fitsDirectToolBudget,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  loadCatalogTools,
  resolveCatalogCall,
} from "./lazy-tool-catalog.js";
import {
  formatInstructionsContext,
  formatPromptContext,
  formatResourceContext,
  type GuidanceRedactionContext,
  isGuidanceChanged,
  isGuidancePinnedMismatch,
  MCP_GUIDANCE_GET_PROMPT_ROUTE,
  MCP_GUIDANCE_READ_GUIDE_ROUTE,
  MCP_GUIDANCE_READ_RESOURCE_ROUTE,
  MCP_GUIDANCE_ROUTES,
  MCP_INDEX_HINT_MAX_ITEMS,
  resolveGuidanceToolName,
  type SanitizedMcpGuidanceSnapshot,
  sanitizeGuidanceSnapshot,
} from "./mcp-context-boundary.js";
import { isCommonMcpConfigValue } from "./mcp-credential-redaction.js";
import type { McpOAuthBroker, OAuthMaterial } from "./mcp-oauth.js";
import {
  McpReauthorizationRequiredError,
  mcpOAuthAccessTokenExpiry,
  oauthDiagnosticSecrets,
  oauthMaterialSecrets,
} from "./mcp-oauth.js";
import type { McpHealthUpdate } from "./mcp-server-health.js";
import {
  McpOAuthClientRequiredError,
  mcpHealthError,
  recordMcpServerHealth,
} from "./mcp-server-health.js";
import type { McpStdioOAuthValues } from "./mcp-stdio-files.js";
import {
  renderMcpStdioFile,
  renderMcpStdioTemplate,
  writeMcpStdioCredentialFiles,
} from "./mcp-stdio-files.js";
import { McpSession } from "./mcp-transport.js";
import { actorMayUsePrivateEndpoint } from "./private-endpoint.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { t3LaunchDescription } from "./t3-dispatch.js";
import { T3_CAPABILITIES_TOOL, t3McpOrigin } from "./t3-model-catalog.js";
import { withAbort } from "./web-ssrf.js";

const STDIO_STARTUP_MS = 30_000;
const STDIO_IDLE_MS = 15 * 60_000;
const DISCOVERY_MS = 20_000;
const DISCOVERY_BACKOFF_MS = 30_000;
const DISCOVERY_BACKOFF_MAX_MS = 5 * 60_000;
const DISCOVERY_CACHE_TTL_MS = 60_000;
const DISCOVERY_STALE_TTL_MS = 10 * 60_000;
const MAX_CONCURRENT_MCP_DISCOVERIES = 8;
const UNAVAILABLE_ROUTE = " connector unavailable ";

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        if (signal.aborted) return;
        const index = nextIndex++;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

function serverAllowedKey(
  server: Pick<McpServer, "allowAllTools" | "allowedTools" | "botScope" | "secretId"> &
    Partial<
      Pick<McpServer, "allowServerGuidance" | "approvedGuidanceHash" | "observedGuidanceHash">
    >,
): string {
  const toolsKey = server.allowAllTools
    ? "*"
    : JSON.stringify(Array.isArray(server.allowedTools) ? [...server.allowedTools].sort() : []);
  const guidanceKey = server.allowServerGuidance
    ? `g:${server.approvedGuidanceHash ?? ""}:${server.observedGuidanceHash ?? ""}`
    : "g:0";
  return `${server.botScope}\0${server.secretId ?? ""}\0${toolsKey}\0${guidanceKey}`;
}

function isMcpMethodNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && (error as { code?: unknown }).code === -32601) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /-32601|method not found/i.test(message);
}

function buildEntryGuidanceRedaction(
  entry: Pick<
    SessionEntry,
    | "material"
    | "stdio"
    | "launchSecrets"
    | "fileSecrets"
    | "fileCredentialLiterals"
    | "fileCredentialComponents"
    | "fileScalarNames"
  >,
): GuidanceRedactionContext | undefined {
  const componentSecrets = [...entry.fileCredentialComponents];
  const storedCredentials = oauthMaterialSecrets(entry.material, {
    stdio: entry.stdio,
    credentialComponents: componentSecrets,
  });
  if (
    !storedCredentials.length &&
    !entry.launchSecrets.length &&
    !entry.fileSecrets.length &&
    !componentSecrets.length &&
    !entry.fileScalarNames.length
  ) {
    return undefined;
  }
  const isLabel = (value: string) => isCommonMcpConfigValue(value) || isMcpProtocolLabel(value);
  componentSecrets.push(...entry.fileCredentialLiterals.filter(isLabel));
  const knownCredentials = [
    ...storedCredentials,
    ...entry.launchSecrets,
    ...entry.fileSecrets,
    ...entry.fileCredentialLiterals.filter((value) => !isLabel(value)),
  ];
  return {
    secrets: knownCredentials,
    matches: { components: componentSecrets, scalarNames: entry.fileScalarNames },
  };
}

function buildGuidanceTools(
  server: Pick<McpServer, "id" | "slug" | "revision">,
  snapshot: SanitizedMcpGuidanceSnapshot,
  offeredToolNames: ReadonlySet<string>,
): ConnectorTool[] {
  const synthetic: ConnectorTool[] = [];
  if (snapshot.instructions) {
    const shortName = resolveGuidanceToolName("read_guide", offeredToolNames);
    synthetic.push({
      name: mcpToolName(server.slug, shortName),
      description: `Read usage instructions provided by MCP server "${server.slug}" (read-only third-party reference).`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      route: {
        connectorId: "mcp",
        resourceId: server.id,
        resourceRevision: server.revision,
        toolName: MCP_GUIDANCE_READ_GUIDE_ROUTE,
        catalogGroup: server.slug,
      },
    });
  }
  if (snapshot.prompts.length > 0) {
    const shortName = resolveGuidanceToolName("get_prompt", offeredToolNames);
    const preview = snapshot.prompts
      .slice(0, MCP_INDEX_HINT_MAX_ITEMS)
      .map((prompt) =>
        prompt.argumentNames.length > 0
          ? `${prompt.name}(${prompt.argumentNames.join(", ")})`
          : prompt.name,
      )
      .join(", ");
    const overflow =
      snapshot.prompts.length > MCP_INDEX_HINT_MAX_ITEMS
        ? ` (+${snapshot.prompts.length - MCP_INDEX_HINT_MAX_ITEMS} more)`
        : "";
    const promptEnum =
      snapshot.prompts.length <= MCP_INDEX_HINT_MAX_ITEMS
        ? { enum: snapshot.prompts.map((prompt) => prompt.name) }
        : {};
    synthetic.push({
      name: mcpToolName(server.slug, shortName),
      description: `Fetch a workflow prompt template from MCP server "${server.slug}" (read-only). Available prompts: ${preview}${overflow}`,
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact prompt name to retrieve.",
            ...promptEnum,
          },
          arguments: {
            type: "object",
            description: "Optional string arguments for the prompt template.",
            additionalProperties: { type: "string" },
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      readOnly: true,
      route: {
        connectorId: "mcp",
        resourceId: server.id,
        resourceRevision: server.revision,
        toolName: MCP_GUIDANCE_GET_PROMPT_ROUTE,
        catalogGroup: server.slug,
      },
    });
  }
  if (snapshot.resources.length > 0) {
    const shortName = resolveGuidanceToolName("read_resource", offeredToolNames);
    const preview = snapshot.resources
      .slice(0, MCP_INDEX_HINT_MAX_ITEMS)
      .map((resource) => resource.uri)
      .join(", ");
    const overflow =
      snapshot.resources.length > MCP_INDEX_HINT_MAX_ITEMS
        ? ` (+${snapshot.resources.length - MCP_INDEX_HINT_MAX_ITEMS} more)`
        : "";
    const resourceEnum =
      snapshot.resources.length <= MCP_INDEX_HINT_MAX_ITEMS
        ? { enum: snapshot.resources.map((resource) => resource.uri) }
        : {};
    synthetic.push({
      name: mcpToolName(server.slug, shortName),
      description: `Read a text resource from MCP server "${server.slug}" (read-only). Available URIs: ${preview}${overflow}`,
      inputSchema: {
        type: "object",
        properties: {
          uri: {
            type: "string",
            description: "Exact resource URI to read.",
            ...resourceEnum,
          },
        },
        required: ["uri"],
        additionalProperties: false,
      },
      readOnly: true,
      route: {
        connectorId: "mcp",
        resourceId: server.id,
        resourceRevision: server.revision,
        toolName: MCP_GUIDANCE_READ_RESOURCE_ROUTE,
        catalogGroup: server.slug,
      },
    });
  }
  return synthetic;
}

function savedLoopbackAccessToken(material: OAuthMaterial, endpoint: URL): string | undefined {
  const oauth = material.oauth;
  const discovery = oauth?.discoveryState;
  const issuer = discovery?.authorizationServerUrl;
  if (
    !issuer ||
    !URL.canParse(issuer) ||
    new URL(issuer).origin !== endpoint.origin ||
    discovery.resourceMetadata?.resource !== endpoint.href ||
    (mcpOAuthAccessTokenExpiry(material) ?? Infinity) <= Date.now()
  ) {
    return undefined;
  }
  return oauth?.tokens?.access_token;
}

class StaleMcpServerError extends Error {}

type DiscoveryFailure = {
  secretId: string | null;
  checkedAt: Date;
  until: number;
  delay: number;
  health: McpHealthUpdate;
};
type DiscoveryState = {
  revision: number;
  checkedAt: Date;
  failure?: DiscoveryFailure;
};

function currentDiscoveryFailure(server: McpServer, state?: DiscoveryState) {
  if (
    !state?.failure ||
    state.revision !== server.revision ||
    state.failure.secretId !== server.secretId
  )
    return undefined;
  const recovered =
    server.healthRevision === server.revision &&
    server.healthStatus === "ok" &&
    (server.healthCheckedAt?.getTime() ?? 0) > state.failure.checkedAt.getTime();
  return recovered ? undefined : state.failure;
}

type ConnectedSession = {
  session: McpSession;
  material: OAuthMaterial;
  digest?: string;
  ref?: string;
  recordId?: string;
  launchSecrets: string[];
  fileSecrets: string[];
  fileCredentialLiterals: string[];
  fileCredentialComponents: string[];
  fileScalarNames: string[];
  expiresAt?: number;
  processExited?: () => boolean;
  removeCredentialFiles?: () => Promise<void>;
};
type PendingToolList = {
  allowedKey: string;
  checkedAt: Date;
  controller: AbortController;
  promise: ReturnType<McpSession["listTools"]>;
  waiters: number;
};

type SessionEntry = ConnectedSession & {
  pendingList?: PendingToolList;
  serverId: string;
  revision: number;
  active: number;
  lastUsed: number;
  stdio: boolean;
  retired?: boolean;
  closing?: Promise<void>;
};

// Runtime OAuth can adopt a new record during connection or an RPC. Only the
// session's own persistence callback can advance its credential identity.
function observedServer(server: McpServer, entry?: SessionEntry): McpServer {
  return entry?.recordId && entry.recordId !== server.secretId
    ? { ...server, secretId: entry.recordId }
    : server;
}

function unchangedAfterRedaction(
  value: unknown,
  secrets: string[],
  format?: ConnectorPayloadFormat,
  matches?: ConnectorCredentialMatches,
): boolean {
  const redacted = tryRedactConnectorPayload(value, secrets, format, matches);
  return redacted.ok && JSON.stringify(redacted.value) === JSON.stringify(value);
}
type PendingSession = {
  revision: number;
  secretId: string | null;
  promise: Promise<SessionEntry>;
  invalidatedRef?: string;
  ref?: string;
};

function hasAllowedTools(
  server: Pick<McpServer, "allowAllTools" | "allowedTools"> &
    Partial<Pick<McpServer, "allowServerGuidance">>,
): boolean {
  return (
    Boolean(server.allowServerGuidance) ||
    server.allowAllTools ||
    (Array.isArray(server.allowedTools) &&
      server.allowedTools.some((name) => typeof name === "string"))
  );
}

function serverVisibleToBot(
  server: Partial<Pick<McpServer, "botScope">> & {
    assignments?: ReadonlyArray<{ botId: string }>;
  },
  botId: string | undefined,
  allowSystemProbe = false,
): boolean {
  if (server.botScope === undefined || server.botScope === "all") return true;
  if (server.botScope !== "selected") return false;
  if (allowSystemProbe && !botId) return true;
  if (!botId) return false;
  return Boolean(server.assignments?.some((assignment) => assignment.botId === botId));
}

function unavailableTool(server: McpServer): ConnectorTool {
  return {
    name: `mcp__${server.slug}__unavailable`,
    description:
      "This configured MCP server is temporarily unavailable. Call for its current status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    route: {
      connectorId: "mcp",
      resourceId: server.id,
      resourceRevision: server.revision,
      toolName: UNAVAILABLE_ROUTE,
      catalogGroup: server.slug,
    },
  };
}

/** Runtime MCP connector. The actor's shared server policy is checked on every call. */
/**
 * Stale allowlist entries are filtered out below with no error. Discovery already has the
 * live tool list, so compare once and warn when string allowlist names are missing from the
 * server. Non-string JSON values are ignored for both the missing list and the ratio.
 */
export function allowlistDrift(
  allowedTools: unknown,
  offered: Array<{ name: string }>,
): { missing: string[]; offered: number; stringAllowedCount: number } {
  const names = new Set(offered.map((tool) => tool.name));
  const allowed = Array.isArray(allowedTools) ? allowedTools : [];
  const stringAllowed = allowed.filter((name): name is string => typeof name === "string");
  return {
    missing: stringAllowed.filter((name) => !names.has(name)),
    offered: names.size,
    stringAllowedCount: stringAllowed.length,
  };
}

function reportAllowlistDrift(
  server: Pick<McpServer, "allowAllTools" | "allowedTools" | "slug" | "transport">,
  offered: Array<{ name: string }>,
  context: { spaceId: string; botId?: string },
): void {
  if (server.allowAllTools) return;
  const drift = allowlistDrift(server.allowedTools, offered);
  if (drift.missing.length === 0) return;
  getLogger().warn(
    `mcp allowlist drift on ${server.slug}: ${drift.missing.length}/${drift.stringAllowedCount} allowed tools are not offered (server offers ${drift.offered})`,
    {
      spaceId: context.spaceId,
      botId: context.botId,
      // A stdio name can be missing because discovery screened a credential.
      ...(server.transport === "stdio" ? {} : { missing: drift.missing.slice(0, 10) }),
    },
  );
}

export function mcpToolName(serverSlug: string, toolName: string): string {
  return `mcp__${serverSlug}__${toolName}`;
}

export class McpConnector implements ConnectorProvider {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly connecting = new Map<string, PendingSession>();
  private readonly discoveries = new Map<string, DiscoveryState>();
  private readonly runDiscoveryCache = new WeakMap<
    AdapterContext,
    Map<
      string,
      {
        revision: number;
        allowedKey: string;
        session: SessionEntry;
        tools: ConnectorTool[];
        health: McpHealthUpdate;
        checkedAt: Date;
      }
    >
  >();
  // Short-TTL cross-run discovery cache so hot consecutive turns across multiple MCP servers
  // (local, remote, and Cloud T3) reuse each live session's tool catalog (~0ms) instead of
  // repeating `tools/list` round-trips on every turn. Invalidated immediately on server revision
  // changes, allowlist changes, secret rotation, session retirement, stdio exit/expiry, or
  // explicit `check()` / `listServerTools()` (`force = true`).
  private readonly discoveryCache = new Map<
    string,
    {
      revision: number;
      allowedKey: string;
      session: SessionEntry;
      tools: ConnectorTool[];
      health: McpHealthUpdate;
      checkedAt: Date;
      cachedAtMs: number;
    }
  >();
  private readonly offeredOrigins = new WeakMap<AdapterContext, Set<string>>();
  private readonly sessionGuidance = new WeakMap<
    SessionEntry,
    {
      hash: string;
      prompts: ReadonlySet<string>;
      resources: ReadonlySet<string>;
    }
  >();
  private readonly probes = new Map<string, Promise<McpServerToolCatalog>>();
  private readonly backgroundRefreshes = new Map<string, Promise<void>>();
  private readonly backgroundRefreshQueue: Array<() => void> = [];
  private activeBackgroundRefreshes = 0;
  private readonly shutdown = new AbortController();
  private readonly retired = new Set<SessionEntry>();
  private reaper?: ReturnType<typeof setInterval>;
  private stdioReaper?: Promise<void>;
  // Discovery runs more than once per run: once up front, then again on every lazy
  // catalog access. Each attempt needs its own executionId.
  private discoverySeq = 0;
  private lastObservationTime = 0;
  private readonly unsubscribe: () => void;
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly options: {
      cloud?: Pick<CloudRegistration, "sandbox" | "mode">;
      stdioEnabled?: boolean;
      allowedCommands?: string[];
      network?: RemoteTransportDependencies;
      /** Audit sink for failed discovery. Without it the log line stays the only trace. */
      events?: Pick<ThreadEvents, "append">;
      allowPrivateEndpoint?: boolean;
      discoveryTimeoutMs?: number;
      discoveryCacheTtlMs?: number;
      discoveryStaleTtlMs?: number;
      maxConcurrentDiscoveries?: number;
      credentialTempRoot?: string;
    } = {},
    private readonly oauth?: McpOAuthBroker,
  ) {
    this.unsubscribe =
      this.secrets.onChange?.((ref) => {
        for (const [key, entry] of this.sessions) if (entry.ref === ref) this.retire(key, entry);
        for (const entry of this.connecting.values())
          if (entry.ref === ref) entry.invalidatedRef = ref;
      }) ?? (() => {});
  }

  describe() {
    return {
      id: "mcp",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const origins = new Set<string>();
    const tools = await this.authorizedTools(context, origins, { useRunCache: false });
    this.offeredOrigins.set(context, origins);
    if (fitsDirectToolBudget(tools)) return tools;
    // The catalog wrappers must not be named `mcp_*`: Anthropic rejects Claude Code OAuth
    // requests that carry a tool whose name starts with "mcp_" (single underscore) with a
    // misleading "You're out of extra usage" 400, on every model. Direct MCP tools are
    // `mcp__server__tool` (double underscore) and are accepted; keep the wrappers off "mcp_".
    return lazyCatalogTools(catalogToolPrefix("mcp"), "mcp", "MCP", catalogEntries(tools));
  }

  async discoverCatalogTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const origins = new Set<string>();
    const tools = await this.authorizedTools(context, origins, { useRunCache: false });
    this.offeredOrigins.set(context, origins);
    return tools;
  }

  offeredMcpOrigins(context: AdapterContext): ReadonlySet<string> | undefined {
    return this.offeredOrigins.get(context);
  }

  async loadTools(ids: readonly string[], context: AdapterContext): Promise<ConnectorTool[]> {
    if (ids.length === 0) return [];
    return loadCatalogTools(
      catalogEntries(await this.authorizedTools(context, undefined, { useRunCache: true })),
      ids,
    ).filter(
      // A server that could not be reached stands in as a status tool; it is not a tool to call.
      (tool) => tool.route?.toolName !== UNAVAILABLE_ROUTE,
    );
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    // Wrappers have no resourceId; real tools always do.
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(
      call,
      catalogEntries(await this.authorizedTools(context, undefined, { useRunCache: true })),
    );
  }

  private async authorizedTools(
    context: CloudContext,
    origins?: Set<string>,
    options: { useRunCache?: boolean } = {},
  ): Promise<ConnectorTool[]> {
    if (!context.botId) return [];
    const servers = await this.prisma.mcpServer.findMany({
      where: {
        spaceId: context.spaceId,
        userId: context.userId,
        enabled: true,
        OR: [
          { botScope: "all" },
          { botScope: "selected", assignments: { some: { botId: context.botId } } },
        ],
      },
      include: {
        assignments: { where: { botId: context.botId }, select: { botId: true } },
      },
    });
    const eligible = servers
      .filter((server) => serverVisibleToBot(server, context.botId))
      .filter(hasAllowedTools)
      .filter((server) =>
        permitsCloud(cloudRegistration(this.options.cloud, context), server, context),
      );
    const groups = await mapWithConcurrency(
      eligible,
      this.options.maxConcurrentDiscoveries ?? MAX_CONCURRENT_MCP_DISCOVERIES,
      context.signal,
      async (server) => {
        try {
          const key = this.sessionKey(server, context);
          const nowMs = performance.now();
          const allowedKey = serverAllowedKey(server);
          const hasFreshCloudCache =
            server.endpoint === cloudEndpoint &&
            this.cachedDiscoveryEntry(key, server, allowedKey, nowMs)?.stale === false;
          const refreshDesktop =
            server.endpoint === cloudEndpoint && !options.useRunCache && !hasFreshCloudCache;
          if (refreshDesktop) {
            // A suspended desktop loses the loopback server and its MCP sessions.
            const entry = this.sessions.get(key);
            if (entry && !entry.active) this.retire(key, entry);
          }
          const { tools } = await this.discoverServer(
            server,
            context,
            refreshDesktop,
            options.useRunCache === true,
            nowMs,
          );
          if (server.endpoint === cloudEndpoint && context[cloudAccess] !== "owner") {
            const allowedWakeTools = cloudWakeAllowedTools(
              context[cloudAccess],
              this.options.cloud?.mode,
            );
            return tools.filter((tool) =>
              Boolean(tool.route && allowedWakeTools.has(tool.route.toolName)),
            );
          }
          if (server.endpoint === cloudEndpoint && this.options.cloud?.mode === "inspect")
            return tools.filter((tool) => tool.route && inspectTools.has(tool.route.toolName));
          if (origins && tools.some(({ route }) => route && route.toolName !== UNAVAILABLE_ROUTE)) {
            const origin = t3McpOrigin(server.endpoint);
            if (origin) origins.add(origin);
          }
          return tools;
        } catch (error) {
          // A removed or inactive installation does not expose a stand-in.
          getLogger().warn("MCP discovery was not available", {
            reason: sanitizeConnectorError(error),
          });
          return [];
        }
      },
    );
    return groups.filter(Boolean).flat();
  }

  /** An explicit check can recover a server before its automatic cooldown expires. */
  async check(server: McpServer, context: AdapterContext): Promise<McpServerHealth> {
    return (await this.listServerTools(server, context)).health;
  }

  /**
   * Probe an MCP server and return its full unfiltered tool catalog alongside
   * health metadata and conservative approval classification for UI selection.
   */
  async listServerTools(server: McpServer, context: AdapterContext): Promise<McpServerToolCatalog> {
    if (
      !permitsCloud(cloudRegistration(this.options.cloud, context), server, context) ||
      !server.enabled ||
      server.spaceId !== context.spaceId ||
      server.userId !== context.userId
    )
      throw new Error("MCP server is unavailable");
    context.signal.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    const key = `${this.sessionKey(server, context)} ${server.revision}\0${serverAllowedKey(server)}`;
    let probe = this.probes.get(key);
    if (!probe) {
      probe = this.discoverServer(server, { ...context, signal: this.shutdown.signal }, true)
        .then(({ health, checkedAt, offeredTools, capabilities }) => ({
          revision: server.revision,
          health: { ...health, checkedAt: checkedAt.toISOString() },
          tools: offeredTools,
          ...(capabilities
            ? {
                capabilities: {
                  ...capabilities,
                  ...(server.allowServerGuidance
                    ? {
                        guidanceChanged: isGuidancePinnedMismatch(
                          server.approvedGuidanceHash,
                          capabilities.guidanceHash,
                        ),
                      }
                    : {}),
                },
              }
            : {}),
        }))
        .finally(() => this.probes.delete(key));
      this.probes.set(key, probe);
    }
    return withAbort(probe, context.signal);
  }

  // The acquired session already binds the server revision and identity. Share only the
  // transport request: authorization, redaction, audit and cancellation stay per caller.
  private listForDiscovery(
    entry: SessionEntry,
    allowedKey: string,
    checkedAt: Date,
    signal: AbortSignal,
    force: boolean,
  ) {
    signal.throwIfAborted();
    if (force) {
      entry.pendingList = undefined;
      return { checkedAt, promise: withAbort(entry.session.listTools({ signal }), signal) };
    }

    if (entry.pendingList?.allowedKey !== allowedKey) {
      const controller = new AbortController();
      const promise = entry.session.listTools({ signal: controller.signal }).finally(() => {
        if (entry.pendingList?.promise === promise) entry.pendingList = undefined;
      });
      entry.pendingList = { allowedKey, checkedAt, controller, promise, waiters: 0 };
    }
    const pending = entry.pendingList;
    pending.waiters++;
    const promise = withAbort(pending.promise, signal).finally(() => {
      if (--pending.waiters === 0 && signal.aborted) {
        if (entry.pendingList === pending) entry.pendingList = undefined;
        pending.controller.abort();
      }
    });
    return { checkedAt: pending.checkedAt, promise, pending };
  }

  private nextObservationTime() {
    this.lastObservationTime = Math.max(Date.now(), this.lastObservationTime + 1);
    return new Date(this.lastObservationTime);
  }

  private async discoverServer(
    server: McpServer,
    context: AdapterContext,
    force = false,
    useRunCache = false,
    nowMs = performance.now(),
  ) {
    context.signal.throwIfAborted();
    const key = this.sessionKey(server, context);
    const backoff = currentDiscoveryFailure(server, this.discoveries.get(key));
    let checkedAt = this.nextObservationTime();
    const signal = combineSignals(
      context.signal,
      this.shutdown.signal,
      AbortSignal.timeout(this.options.discoveryTimeoutMs ?? DISCOVERY_MS),
    );
    const active = async () => {
      if (server.installId)
        await withAbort(assertManagedPluginActive(this.prisma, server.installId, context), signal);
    };
    try {
      await active();
    } catch (error) {
      if (!(error instanceof PluginInstallInactiveError) || !server.installId) throw error;
      const installing = await withAbort(
        this.prisma.capabilityInstall.findFirst({
          where: {
            id: server.installId,
            spaceId: context.spaceId,
            userId: context.userId,
            kind: "plugin",
            clientNonce: { not: null },
            status: "installing",
          },
          select: { id: true },
        }),
        signal,
      );
      if (!installing) throw error;
      const health: McpHealthUpdate = {
        status: "installing",
        message: null,
        code: null,
        toolCount: null,
      };
      const write = recordMcpServerHealth(this.prisma, server, health, checkedAt, force);
      if (force) await withAbort(write, signal).catch(() => undefined);
      return { tools: [], health, checkedAt, offeredTools: [] };
    }
    if (!force && backoff && Date.now() < backoff.until) {
      return {
        tools: [unavailableTool(server)],
        health: backoff.health,
        checkedAt: backoff.checkedAt,
        offeredTools: [],
      };
    }
    const allowedKey = serverAllowedKey(server);
    const cachedDiscovery =
      useRunCache && !force && !backoff ? this.runDiscoveryCache.get(context)?.get(key) : undefined;
    if (
      cachedDiscovery &&
      cachedDiscovery.revision === server.revision &&
      cachedDiscovery.allowedKey === allowedKey &&
      this.sessions.get(key) === cachedDiscovery.session &&
      !this.retired.has(cachedDiscovery.session) &&
      !this.stdioNeedsReplacement(cachedDiscovery.session)
    ) {
      return {
        tools: cachedDiscovery.tools,
        health: cachedDiscovery.health,
        checkedAt: cachedDiscovery.checkedAt,
        offeredTools: [],
      };
    }
    const crossRunCachedDiscovery = !force
      ? this.cachedDiscoveryEntry(key, server, allowedKey, nowMs)
      : undefined;
    if (crossRunCachedDiscovery && !server.secretId) {
      if (crossRunCachedDiscovery.stale) {
        this.scheduleBackgroundRefresh(key, server, allowedKey, context);
      }
      return {
        tools: crossRunCachedDiscovery.entry.tools,
        health: crossRunCachedDiscovery.entry.health,
        checkedAt: crossRunCachedDiscovery.entry.checkedAt,
        offeredTools: [],
      };
    }
    if (server.endpoint === cloudEndpoint && !useRunCache) {
      // Cache miss (expired, revision/allowlist changed, or forced): retire any idle desktop
      // session before acquiring so a suspended desktop cannot trigger discovery backoff.
      const stale = this.sessions.get(key);
      if (stale && !stale.active) this.retire(key, stale);
    }
    this.startReaper();

    let entry: SessionEntry | undefined;
    let pendingList: PendingToolList | undefined;
    let listed: Awaited<ReturnType<McpSession["listTools"]>> | undefined;
    let guidanceSnapshot: SanitizedMcpGuidanceSnapshot | undefined;
    let health: McpHealthUpdate;
    try {
      entry = await this.acquire(server, context, signal);
      // A concurrent read may have finished while connecting or revalidating credentials.
      const current = !force
        ? this.cachedDiscoveryEntry(key, server, allowedKey, performance.now())
        : undefined;
      if (current && entry === current.entry.session) {
        if (current.stale) this.scheduleBackgroundRefresh(key, server, allowedKey, context);
        return {
          tools: current.entry.tools,
          health: current.entry.health,
          checkedAt: current.entry.checkedAt,
          offeredTools: [],
        };
      }
      // Credential checks can reorder callers. Order overlapping observations at
      // dispatch, before a forced list detaches all readers of the previous list.
      if (checkedAt.getTime() < this.lastObservationTime) checkedAt = this.nextObservationTime();
      const caps = entry.session.serverCapabilities();
      const supportsTools = !caps || caps.tools !== undefined || (!caps.prompts && !caps.resources);
      if (supportsTools) {
        const read = this.listForDiscovery(entry, allowedKey, checkedAt, signal, force);
        pendingList = read.pending;
        // Guidance probes run per caller, so each needs its own observation time
        // for the database and cache to order changes to prompts or resources.
        if (!server.allowServerGuidance) checkedAt = read.checkedAt;
        listed = await read.promise.catch((error: unknown) => {
          if (isMcpMethodNotFound(error)) return { tools: [] };
          throw error;
        });
      } else {
        listed = { tools: [] };
      }
      const {
        fileSecrets,
        launchSecrets,
        fileCredentialLiterals,
        fileCredentialComponents,
        fileScalarNames,
      } = entry;
      const componentSecrets = [...fileCredentialComponents];
      const storedCredentials = entry.stdio
        ? oauthMaterialSecrets(entry.material, {
            stdio: true,
            credentialComponents: componentSecrets,
          })
        : [];
      if (
        storedCredentials.length ||
        launchSecrets.length ||
        fileSecrets.length ||
        componentSecrets.length
      ) {
        const isLabel = (value: string) =>
          isCommonMcpConfigValue(value) || isMcpProtocolLabel(value);
        componentSecrets.push(...fileCredentialLiterals.filter(isLabel));
        const knownCredentials = [
          ...storedCredentials,
          ...launchSecrets,
          ...fileCredentialLiterals.filter((value) => !isLabel(value)),
        ];
        const matches = { components: componentSecrets, scalarNames: fileScalarNames };
        listed = {
          ...listed,
          tools: listed.tools.flatMap((tool) => {
            if (
              !unchangedAfterRedaction(tool.name, knownCredentials, undefined, {
                components: componentSecrets,
              }) ||
              !unchangedAfterRedaction(tool.description, knownCredentials) ||
              !unchangedAfterRedaction(tool.inputSchema, knownCredentials, "mcp-schema", matches)
            )
              return [];
            if (!tool.description) return [tool];
            const description = tryRedactConnectorPayload(
              tool.description,
              knownCredentials,
              undefined,
              matches,
            );
            return description.ok && typeof description.value === "string"
              ? [{ ...tool, description: description.value }]
              : [];
          }),
        };
      }
      if (force || server.allowServerGuidance) {
        guidanceSnapshot = await this.probeSessionGuidance(entry, signal);
      }
      health = { status: "ok", message: null, code: null, toolCount: listed.tools.length };
    } catch (error) {
      context.signal.throwIfAborted();
      this.shutdown.signal.throwIfAborted();
      if (error instanceof StaleMcpServerError) throw error;
      if (entry?.retired) throw new Error("MCP session changed; retry");
      const reason = signal.aborted ? new Error("MCP tool discovery timed out") : error;
      const secrets = entry
        ? [
            ...oauthDiagnosticSecrets(entry.material, entry.stdio),
            ...entry.launchSecrets,
            ...entry.fileSecrets,
          ]
        : [];
      health = mcpHealthError(reason, secrets, entry?.fileScalarNames);
      getLogger().error(`mcp discovery failed for server ${server.slug}:`, health.message);
      await withAbort(
        this.recordDiscoveryFailure(server.slug, reason, context, checkedAt.getTime(), [
          ...secrets,
          ...(entry?.fileScalarNames ?? []),
        ]),
        combineSignals(context.signal, AbortSignal.timeout(1_000)),
      ).catch(() => undefined);
    } finally {
      // Hold the session through the final install check. A concurrent failure
      // could otherwise retire it before this successful probe can publish.
      try {
        if (listed) await active();
      } finally {
        if (entry) this.release(entry);
      }
    }
    context.signal.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    if (listed && entry && (entry.retired || this.stdioNeedsReplacement(entry))) {
      throw new Error("MCP session changed; retry");
    }
    const rugPullDetected = Boolean(
      listed &&
        server.allowServerGuidance &&
        guidanceSnapshot &&
        isGuidancePinnedMismatch(
          server.approvedGuidanceHash,
          guidanceSnapshot.capabilities.guidanceHash,
        ),
    );
    // One waiter's deadline says nothing about a listing still serving its peers.
    if (!listed && signal.aborted && pendingList?.waiters) {
      return { tools: [unavailableTool(server)], health, checkedAt, offeredTools: [] };
    }
    const observed = observedServer(server, entry);
    const latest = this.discoveries.get(key);
    const isNewer =
      !latest ||
      latest.revision < server.revision ||
      (latest.revision === server.revision && latest.checkedAt < checkedAt);
    if (isNewer) {
      const observation: DiscoveryState = { revision: server.revision, checkedAt };
      if (!listed) {
        // Record the failure even when another call needs this transport. A newer
        // successful probe can supersede the failure and repopulate the cache.
        if (entry && this.sessions.get(key) === entry) {
          if (entry.active === 0) this.retire(key, entry);
          else this.discoveryCache.delete(key);
        }
        const delay = Math.min(
          !force && backoff ? backoff.delay * 2 : DISCOVERY_BACKOFF_MS,
          DISCOVERY_BACKOFF_MAX_MS,
        );
        observation.failure = {
          secretId: observed.secretId,
          checkedAt,
          delay,
          until: Date.now() + delay,
          health,
        };
      }
      this.discoveries.set(key, observation);
    }
    // Persist guidance changes through the database's timestamp guard without
    // letting an older observation replace the latest in-memory catalog.
    if (isNewer || rugPullDetected) {
      const write = recordMcpServerHealth(
        this.prisma,
        observed,
        health,
        checkedAt,
        force || rugPullDetected,
        guidanceSnapshot
          ? { observedGuidanceHash: guidanceSnapshot.capabilities.guidanceHash }
          : undefined,
      );
      if (force || rugPullDetected) await withAbort(write, signal).catch(() => undefined);
    }
    if (!listed)
      return {
        tools: [unavailableTool(server)],
        health,
        checkedAt,
        offeredTools: [],
        capabilities: undefined,
      };
    const safeListedTools = listed.tools.filter(
      (tool) => tool.name !== UNAVAILABLE_ROUTE && !MCP_GUIDANCE_ROUTES.has(tool.name),
    );
    reportAllowlistDrift(server, safeListedTools, context);
    const offeredTools: McpDiscoveredTool[] = safeListedTools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      ...(typeof tool.annotations?.readOnlyHint === "boolean"
        ? { readOnly: tool.annotations.readOnlyHint }
        : {}),
      ...(typeof tool.annotations?.destructiveHint === "boolean"
        ? { destructive: tool.annotations.destructiveHint }
        : {}),
      requiresApproval: connectorToolRequiresApproval(
        mcpToolName(server.slug, tool.name),
        tool.annotations?.readOnlyHint,
      ),
    }));
    const declaredWrites = safeListedTools
      .filter((tool) => tool.annotations?.readOnlyHint === false)
      .map((tool) => tool.name.toUpperCase());
    const offeredToolNames = new Set(safeListedTools.map((tool) => tool.name));
    let guidanceTools: ConnectorTool[] = [];
    if (rugPullDetected) {
      getLogger().warn(
        `mcp guidance changed on ${server.slug}; pausing server guidance until re-approved`,
        { spaceId: context.spaceId, botId: context.botId },
      );
    } else if (server.allowServerGuidance && guidanceSnapshot) {
      guidanceTools = buildGuidanceTools(server, guidanceSnapshot, offeredToolNames);
    }
    const tools = [
      ...safeListedTools
        .filter(
          (tool) =>
            server.allowAllTools ||
            (Array.isArray(server.allowedTools) && server.allowedTools.includes(tool.name)),
        )
        .map(
          (tool): ConnectorTool => ({
            name: mcpToolName(server.slug, tool.name),
            description: tool.description ?? tool.name,
            inputSchema: tool.inputSchema as Record<string, unknown>,
            readOnly: tool.annotations?.readOnlyHint,
            batch: composioToolBatch(tool.name),
            batchWriteActions: composioToolBatch(tool.name) ? declaredWrites : undefined,
            route: {
              connectorId: "mcp",
              resourceId: server.id,
              resourceRevision: server.revision,
              toolName: tool.name,
              catalogGroup: server.slug,
            },
          }),
        )
        .map(t3LaunchDescription),
      ...guidanceTools,
    ];
    if (
      !signal.aborted &&
      this.discoveries.get(key)?.checkedAt === checkedAt &&
      entry &&
      this.sessions.get(key) === entry &&
      !this.retired.has(entry)
    ) {
      let byServer = this.runDiscoveryCache.get(context);
      if (!byServer) {
        byServer = new Map();
        this.runDiscoveryCache.set(context, byServer);
      }
      byServer.set(key, {
        revision: server.revision,
        allowedKey,
        session: entry,
        tools,
        health,
        checkedAt,
      });
      if (this.discoveryCacheTtlMs() > 0) {
        this.discoveryCache.set(key, {
          revision: server.revision,
          allowedKey,
          session: entry,
          tools,
          health,
          checkedAt,
          cachedAtMs: performance.now(),
        });
      }
    }
    return {
      tools,
      health,
      checkedAt,
      offeredTools,
      capabilities: guidanceSnapshot?.capabilities,
    };
  }

  /**
   * Leave a failed discovery where every other tool outcome is already visible, as an
   * `agent.tool.completed` event with `outcome: "error"`. Losing a server's tools is
   * otherwise invisible: the run still ends `completed` and the model simply never sees
   * them. Discovery outside a run (settings, tool pickers) has no thread to attach to, so
   * there the log line stays the only trace.
   */
  private async recordDiscoveryFailure(
    slug: string,
    error: unknown,
    context: AdapterContext,
    startedAt: number,
    secrets: string[],
  ): Promise<void> {
    const events = this.options.events;
    if (!events || !context.runId || !context.botId) return;
    const run = await this.prisma.run
      .findUnique({ where: { id: context.runId }, select: { threadId: true } })
      .catch(() => null);
    if (!run) return;
    await appendToolCompletionAudit(
      { events },
      {
        spaceId: context.spaceId,
        threadId: run.threadId,
        botId: context.botId,
        runId: context.runId,
      },
      {
        name: `mcp__${slug}__discovery`,
        executionId: `mcp-discovery-${slug}-${context.runId}-${this.discoverySeq++}`,
        durationMs: Date.now() - startedAt,
        error,
      },
      secrets,
    );
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (call.route?.connectorId !== "mcp") {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    if (isLazyCatalogControlRoute(call.route)) {
      try {
        yield* executeLazyCatalogControl(
          call,
          catalogEntries(await this.authorizedTools(context, undefined, { useRunCache: true })),
          (resolved) => this.execute(resolved, context),
        );
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
      }
      return;
    }
    if (!call.route.resourceId) {
      yield { type: "error", message: `MCP route required for ${call.tool}` };
      return;
    }
    if (!context.botId) {
      yield { type: "error", message: "MCP tools require a bot context" };
      return;
    }
    yield* this.executeRegistered({ ...call, route: call.route }, context);
  }

  /** Background catalog discovery is a single read using the registered user grant. */
  async readT3Capabilities(
    server: Pick<McpServer, "id" | "slug" | "revision" | "spaceId" | "userId">,
    origin: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const operation = `t3-model-catalog:${server.id}`;
    return runAsTenant(server, async () => {
      for await (const event of this.executeRegistered(
        {
          tool: mcpToolName(server.slug, T3_CAPABILITIES_TOOL),
          args: {},
          executionId: operation,
          route: {
            connectorId: "mcp",
            toolName: T3_CAPABILITIES_TOOL,
            resourceId: server.id,
            resourceRevision: server.revision,
          },
        },
        {
          operationId: operation,
          traceId: operation,
          spaceId: server.spaceId,
          userId: server.userId,
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        },
        origin,
      )) {
        if (event.type === "result") return event.data;
      }
      return undefined;
    });
  }

  private async *executeRegistered(
    call: ConnectorCall & { route: ConnectorRoute },
    context: AdapterContext,
    t3Origin?: string,
  ): AsyncIterable<ConnectorEvent> {
    const server = await this.prisma.mcpServer.findFirst({
      where: {
        id: call.route.resourceId,
        spaceId: context.spaceId,
        userId: context.userId,
        enabled: true,
      },
      ...(context.botId
        ? {
            include: {
              assignments: { where: { botId: context.botId }, select: { botId: true } },
            },
          }
        : {}),
    });
    const statusOnly = call.route.toolName === UNAVAILABLE_ROUTE;
    const isGuidanceCall = MCP_GUIDANCE_ROUTES.has(call.route.toolName);
    if (
      !server ||
      !serverVisibleToBot(server, context.botId, t3Origin !== undefined) ||
      !permitsCloud(cloudRegistration(this.options.cloud, context), server, context, {
        name: call.route.toolName,
        args: call.args,
      }) ||
      (t3Origin !== undefined &&
        (server.transport !== "streamable_http" || t3McpOrigin(server.endpoint) !== t3Origin)) ||
      (statusOnly
        ? !hasAllowedTools(server)
        : isGuidanceCall
          ? !server.allowServerGuidance
          : !server.allowAllTools &&
            !(
              Array.isArray(server.allowedTools) &&
              server.allowedTools.includes(call.route.toolName)
            ))
    ) {
      yield { type: "error", message: "MCP tool is not enabled for this space", preDispatch: true };
      return;
    }
    if (isGuidanceCall && isGuidanceChanged(server)) {
      yield {
        type: "error",
        message: "MCP server guidance changed; review and re-approve it in Integrations settings",
      };
      return;
    }
    if (call.route.resourceRevision !== server.revision) {
      yield {
        type: "error",
        message: "MCP server permissions or credentials changed; retry",
        preDispatch: true,
      };
      return;
    }
    const rawCloudAccess = (context as CloudContext)[cloudAccess];
    const cloudWakeSendAccess =
      !statusOnly &&
      server.endpoint === cloudEndpoint &&
      call.route.toolName === "t3_thread_send" &&
      rawCloudAccess &&
      rawCloudAccess !== "owner"
        ? rawCloudAccess
        : undefined;
    if (cloudWakeSendAccess) {
      cloudWakeSendAccess.sendsUsed = (cloudWakeSendAccess.sendsUsed ?? 0) + 1;
    }
    if (statusOnly) {
      try {
        if (server.installId)
          await assertManagedPluginActive(this.prisma, server.installId, context);
        const observation = this.discoveries.get(this.sessionKey(server, context));
        const health = currentDiscoveryFailure(server, observation)?.health;
        yield health
          ? {
              type: "error",
              message: health.message ?? "MCP server is temporarily unavailable",
              ...(health.code ? { code: health.code } : {}),
            }
          : { type: "result", data: "Refresh the tool catalog to get the current MCP tools." };
      } catch {
        yield {
          type: "error",
          message: "MCP tool is not enabled for this space",
          preDispatch: true,
        };
      }
      return;
    }
    // Capture material before callTool so a concurrent eviction/replace cannot
    // drop this call's OAuth secrets from model-visible redaction. Recompute via
    // oauthMaterialSecrets(material) so in-place token refresh stays covered.
    let material: OAuthMaterial | undefined;
    let admissionRejected = false;
    let transportAdmitted = false;
    let dispatched: Promise<unknown> | undefined;
    let entry: SessionEntry | undefined;
    let response: ConnectorEvent;
    const sessionKey = this.sessionKey(server, context);
    try {
      const previous = this.sessions.get(sessionKey);
      entry = await this.acquire(server, context, context.signal);
      if (server.endpoint === cloudEndpoint && entry === previous) {
        // A resumed desktop may have lost the session. Only retry before dispatch.
        try {
          await entry.session.ping(AbortSignal.any([context.signal, AbortSignal.timeout(5000)]));
        } catch {
          context.signal.throwIfAborted();
          this.retire(sessionKey, entry);
          this.release(entry);
          entry = undefined;
          entry = await this.acquire(server, context, context.signal);
        }
      }
      const acquired = entry;
      const { session, stdio } = acquired;
      material = entry.material;
      let verifiedGuidance = isGuidanceCall ? this.sessionGuidance.get(acquired) : undefined;
      if (isGuidanceCall) {
        const liveSnapshot = await this.probeSessionGuidance(acquired, context.signal);
        if (!liveSnapshot) {
          yield { type: "error", message: "Could not verify MCP server guidance; retry" };
          return;
        }
        verifiedGuidance = this.sessionGuidance.get(acquired);
        if (
          !verifiedGuidance ||
          isGuidancePinnedMismatch(server.approvedGuidanceHash, verifiedGuidance.hash)
        ) {
          await recordMcpServerHealth(
            this.prisma,
            observedServer(server, acquired),
            {
              status: "ok",
              message: null,
              code: null,
              toolCount: server.healthToolCount ?? null,
            },
            new Date(),
            true,
            { observedGuidanceHash: liveSnapshot.capabilities.guidanceHash },
          ).catch(() => undefined);
          yield {
            type: "error",
            message:
              "MCP server guidance changed; review and re-approve it in Integrations settings",
          };
          return;
        }
      }
      const guard = call.beforeDispatch as ConnectorDispatchCheck | undefined;
      const checkDispatch = guard
        ? async () => {
            try {
              await guard();
              transportAdmitted = true;
            } catch (error) {
              admissionRejected = true;
              throw error;
            }
          }
        : undefined;
      const dispatch = () => {
        context.signal.throwIfAborted();
        if (stdio && (acquired.retired || this.stdioNeedsReplacement(acquired)))
          throw new Error("MCP stdio session changed; retry");
        if (isGuidanceCall) {
          if (call.route!.toolName === MCP_GUIDANCE_READ_GUIDE_ROUTE) {
            const rawInstructions = session.getInstructions()?.trim();
            if (!rawInstructions) {
              throw new Error("This MCP server did not provide usage instructions");
            }
            dispatched = Promise.resolve({ kind: "instructions" as const, rawInstructions });
          } else if (call.route!.toolName === MCP_GUIDANCE_GET_PROMPT_ROUTE) {
            const promptName = typeof call.args.name === "string" ? call.args.name.trim() : "";
            if (!promptName) throw new Error("Prompt name is required");
            if (!verifiedGuidance?.prompts.has(promptName)) {
              throw new Error(`Prompt "${promptName}" is not offered by this MCP server`);
            }
            const rawArgs =
              call.args.arguments &&
              typeof call.args.arguments === "object" &&
              !Array.isArray(call.args.arguments)
                ? Object.fromEntries(
                    Object.entries(call.args.arguments as Record<string, unknown>)
                      .filter(([, value]) => value !== undefined && value !== null)
                      .map(([key, value]) => [key, String(value)]),
                  )
                : undefined;
            dispatched = session
              .getPrompt(promptName, rawArgs, { signal: context.signal })
              .then((promptResult) => ({ kind: "prompt" as const, promptName, promptResult }));
          } else {
            const uri = typeof call.args.uri === "string" ? call.args.uri.trim() : "";
            if (!uri) throw new Error("Resource URI is required");
            if (!verifiedGuidance?.resources.has(uri)) {
              throw new Error(`Resource "${uri}" is not offered by this MCP server`);
            }
            dispatched = session
              .readResource(uri, { signal: context.signal })
              .then((resourceResult) => ({ kind: "resource" as const, uri, resourceResult }));
          }
        } else {
          dispatched = session.callTool(call.route!.toolName, call.args, {
            signal: context.signal,
            beforeDispatch: stdio ? undefined : checkDispatch,
          });
        }
        // The transport may reject before the DB admission transaction has returned.
        void dispatched.catch(() => undefined);
      };
      if (server.installId) {
        try {
          await this.prisma.$transaction(async (tx) => {
            await lockPluginInstall(tx, server.installId!);
            await assertManagedPluginActive(tx, server.installId!, context);
            const current = await tx.mcpServer.findFirst({
              where: {
                id: server.id,
                installId: server.installId,
                spaceId: context.spaceId,
                userId: context.userId,
                enabled: true,
              },
              ...(context.botId
                ? {
                    include: {
                      assignments: { where: { botId: context.botId }, select: { botId: true } },
                    },
                  }
                : {}),
            });
            if (
              !current?.enabled ||
              !serverVisibleToBot(current, context.botId, t3Origin !== undefined) ||
              current.revision !== call.route!.resourceRevision ||
              (isGuidanceCall
                ? !current.allowServerGuidance || isGuidanceChanged(current)
                : !current.allowAllTools &&
                  !(
                    Array.isArray(current.allowedTools) &&
                    current.allowedTools.includes(call.route!.toolName)
                  ))
            ) {
              throw new Error("MCP server permissions or credentials changed; retry");
            }
            // Installed plugins are remote only. Start the SDK call under the lock,
            // then let the POST recheck and persist recovery independently after DNS.
            const checkInTransaction = guard?.[dispatchTransaction];
            if (checkInTransaction) await checkInTransaction(tx);
            else if (guard) await guard();
            dispatch();
          });
        } catch (error) {
          // Once invoked, a transaction acknowledgement failure must not discard
          // the original outcome or dispatch the tool a second time.
          if (!dispatched) {
            admissionRejected = true;
            throw error;
          }
        }
      } else {
        if (stdio || isGuidanceCall) {
          await checkDispatch?.();
          if (stdio) await this.assertCurrentStdioServer(server, context);
        }
        dispatch();
      }
      const result = await dispatched!;
      const secrets = [
        ...(material ? oauthMaterialSecrets(material, { stdio }) : []),
        ...(entry?.launchSecrets ?? []),
        ...(entry?.fileSecrets ?? []),
      ];
      if (isGuidanceCall && result && typeof result === "object" && "kind" in result) {
        const guidanceRedaction = buildEntryGuidanceRedaction(entry);
        const guidanceSecrets = [...new Set([...secrets, ...(guidanceRedaction?.secrets ?? [])])];
        const matches = guidanceRedaction?.matches ?? { scalarNames: entry.fileScalarNames };
        const typed = result as
          | { kind: "instructions"; rawInstructions: string }
          | {
              kind: "prompt";
              promptName: string;
              promptResult: Awaited<ReturnType<McpSession["getPrompt"]>>;
            }
          | {
              kind: "resource";
              uri: string;
              resourceResult: Awaited<ReturnType<McpSession["readResource"]>>;
            };
        response = {
          type: "result",
          data:
            typed.kind === "instructions"
              ? formatInstructionsContext(
                  server.slug,
                  typed.rawInstructions,
                  guidanceSecrets,
                  matches,
                )
              : typed.kind === "prompt"
                ? formatPromptContext(
                    server.slug,
                    typed.promptName,
                    typed.promptResult,
                    guidanceSecrets,
                    matches,
                  )
                : formatResourceContext(
                    server.slug,
                    typed.uri,
                    typed.resourceResult,
                    guidanceSecrets,
                    matches,
                  ),
        };
      } else {
        response = {
          type: "result",
          data: redactConnectorPayload(result, secrets, stdio ? "mcp-result" : undefined, {
            scalarNames: entry.fileScalarNames,
          }),
        };
      }
    } catch (error) {
      if (cloudWakeSendAccess && admissionRejected) {
        cloudWakeSendAccess.sendsUsed = Math.max(0, (cloudWakeSendAccess.sendsUsed ?? 1) - 1);
      }
      // A thrown call means the transport or auth broke; drop the session so the next call reconnects.
      const secrets = [
        ...(material ? oauthMaterialSecrets(material, { stdio: entry?.stdio }) : []),
        ...(entry?.launchSecrets ?? []),
        ...(entry?.fileSecrets ?? []),
      ];
      // Rejecting queued work must not close a session another already-dispatched
      // call is using. Permission changes are enforced by DB checks on every call.
      if (!admissionRejected && !context.signal.aborted && entry) this.retire(sessionKey, entry);
      const health = mcpHealthError(error, secrets, entry?.fileScalarNames);
      response = {
        type: "error",
        message: health.message ?? "MCP tool failed",
        // A later guard rejection cannot vouch for an earlier transport attempt.
        ...(!dispatched || (admissionRejected && !transportAdmitted) ? { preDispatch: true } : {}),
        ...(health.code ? { code: health.code } : {}),
      };
    } finally {
      if (entry) this.release(entry);
    }
    yield response;
  }

  async close(): Promise<void> {
    this.unsubscribe();
    this.shutdown.abort();
    clearInterval(this.reaper);
    await this.stdioReaper;
    for (const release of this.backgroundRefreshQueue.splice(0)) release();
    await Promise.allSettled([...this.probes.values(), ...this.backgroundRefreshes.values()]);
    await Promise.allSettled([...this.connecting.values()].map(({ promise }) => promise));
    await Promise.allSettled(
      [...this.sessions.values(), ...this.retired].map((entry) => this.closeEntry(entry)),
    );
    this.sessions.clear();
    this.connecting.clear();
    this.retired.clear();
    this.discoveries.clear();
    this.discoveryCache.clear();
    this.backgroundRefreshes.clear();
  }

  private async probeSessionGuidance(
    entry: SessionEntry,
    signal: AbortSignal,
  ): Promise<SanitizedMcpGuidanceSnapshot | undefined> {
    const caps = entry.session.serverCapabilities();
    let prompts: Awaited<ReturnType<McpSession["listPrompts"]>>["prompts"] = [];
    let resources: Awaited<ReturnType<McpSession["listResources"]>>["resources"] = [];
    try {
      const [promptsResult, resourcesResult] = await Promise.all([
        caps?.prompts
          ? withAbort(entry.session.listPrompts({ signal }), signal).catch((error: unknown) => {
              if (isMcpMethodNotFound(error)) return { prompts: [] };
              throw error;
            })
          : Promise.resolve({ prompts: [] }),
        caps?.resources
          ? withAbort(entry.session.listResources({ signal }), signal).catch((error: unknown) => {
              if (isMcpMethodNotFound(error)) return { resources: [] };
              throw error;
            })
          : Promise.resolve({ resources: [] }),
      ]);
      prompts = promptsResult.prompts;
      resources = resourcesResult.resources;
    } catch {
      // Transient RPC failures must not corrupt guidance hashes or trigger false rug-pulls.
      return undefined;
    }
    const snapshot = sanitizeGuidanceSnapshot(
      {
        instructions: entry.session.getInstructions(),
        prompts,
        resources,
      },
      buildEntryGuidanceRedaction(entry),
    );
    this.sessionGuidance.set(entry, {
      hash: snapshot.capabilities.guidanceHash,
      prompts: new Set(snapshot.prompts.map((prompt) => prompt.name)),
      resources: new Set(snapshot.resources.map((resource) => resource.uri)),
    });
    return snapshot;
  }

  private discoveryCacheTtlMs(): number {
    return Math.max(0, this.options.discoveryCacheTtlMs ?? DISCOVERY_CACHE_TTL_MS);
  }

  private discoveryStaleTtlMs(): number {
    const freshTtlMs = this.discoveryCacheTtlMs();
    if (freshTtlMs <= 0) return 0;
    if (this.options.discoveryStaleTtlMs !== undefined) {
      return Math.max(freshTtlMs, this.options.discoveryStaleTtlMs);
    }
    if (this.options.discoveryCacheTtlMs !== undefined) {
      // Explicit short fresh TTL without a stale override opts into strict TTL expiry.
      return freshTtlMs;
    }
    return Math.max(freshTtlMs, DISCOVERY_STALE_TTL_MS);
  }

  private cachedDiscoveryEntry(
    key: string,
    server: Pick<McpServer, "revision" | "endpoint">,
    allowedKey: string,
    nowMs: number,
  ) {
    const freshTtlMs = this.discoveryCacheTtlMs();
    const staleTtlMs = server.endpoint === cloudEndpoint ? freshTtlMs : this.discoveryStaleTtlMs();
    if (freshTtlMs <= 0) return undefined;
    const cached = this.discoveryCache.get(key);
    if (!cached) return undefined;
    const ageMs = nowMs - cached.cachedAtMs;
    if (
      ageMs >= staleTtlMs ||
      cached.revision !== server.revision ||
      cached.allowedKey !== allowedKey ||
      this.sessions.get(key) !== cached.session ||
      this.retired.has(cached.session) ||
      (cached.session.stdio && this.stdioNeedsReplacement(cached.session)) ||
      (cached.session.expiresAt !== undefined && Date.now() >= cached.session.expiresAt)
    ) {
      return undefined;
    }
    return { entry: cached, stale: ageMs >= freshTtlMs };
  }

  private scheduleBackgroundRefresh(
    key: string,
    server: McpServer,
    allowedKey: string,
    context: AdapterContext,
  ): void {
    if (this.shutdown.signal.aborted || server.endpoint === cloudEndpoint) return;
    const refreshKey = `${key}\0${server.revision}\0${allowedKey}`;
    if (this.backgroundRefreshes.has(refreshKey)) return;
    const bgContext: AdapterContext = {
      ...context,
      runId: undefined,
      signal: this.shutdown.signal,
    };
    const maxConcurrency = Math.max(
      1,
      Math.floor(this.options.maxConcurrentDiscoveries ?? MAX_CONCURRENT_MCP_DISCOVERIES),
    );
    const refresh = (async () => {
      while (this.activeBackgroundRefreshes >= maxConcurrency && !this.shutdown.signal.aborted) {
        await new Promise<void>((resolve) => {
          this.backgroundRefreshQueue.push(resolve);
        });
      }
      if (this.shutdown.signal.aborted) return;
      this.activeBackgroundRefreshes += 1;
      try {
        await this.discoverServer(server, bgContext, true, false);
      } catch {
        // Detached SWR refreshes keep failures out of the triggering run.
      } finally {
        this.activeBackgroundRefreshes -= 1;
        this.backgroundRefreshQueue.shift()?.();
      }
    })().finally(() => {
      if (this.backgroundRefreshes.get(refreshKey) === refresh) {
        this.backgroundRefreshes.delete(refreshKey);
      }
    });
    this.backgroundRefreshes.set(refreshKey, refresh);
  }

  private sessionKey(
    server: Pick<McpServer, "id">,
    context: Pick<AdapterContext, "spaceId" | "userId">,
  ): string {
    // Identity headers are applied once, at connect time, so a session is only
    // valid for the identity it connected as. The key has to carry that identity.
    return `${server.id} ${context.spaceId} ${context.userId}`;
  }

  private startReaper(): void {
    this.reaper ??= setInterval(() => void this.reapIdle(), 60_000).unref();
  }

  async reapIdle(now = Date.now()): Promise<void> {
    for (const [key, entry] of this.sessions) {
      if (
        entry.stdio &&
        (this.stdioNeedsReplacement(entry, now) ||
          (entry.active === 0 && now - entry.lastUsed >= STDIO_IDLE_MS))
      )
        this.retire(key, entry);
    }
    for (const [key, observation] of this.discoveries) {
      if (now - (observation.failure?.until ?? observation.checkedAt.getTime()) >= STDIO_IDLE_MS)
        this.discoveries.delete(key);
    }
    const nowMs = performance.now();
    const maxTtlMs = this.discoveryStaleTtlMs();
    for (const [key, cached] of this.discoveryCache) {
      if (
        maxTtlMs <= 0 ||
        nowMs - cached.cachedAtMs >= maxTtlMs ||
        this.sessions.get(key) !== cached.session ||
        this.retired.has(cached.session) ||
        (cached.session.stdio && this.stdioNeedsReplacement(cached.session)) ||
        (cached.session.expiresAt !== undefined && Date.now() >= cached.session.expiresAt)
      ) {
        this.discoveryCache.delete(key);
      }
    }
    if (this.stdioReaper) return this.stdioReaper;
    const managed = [...this.sessions].filter(
      ([, entry]) => entry.stdio && (entry.removeCredentialFiles || entry.material.oauthClient),
    );
    if (!managed.length || this.shutdown.signal.aborted) return;
    // A disable-only edit can leave the encrypted record intact. Check live
    // children even if no new tool lookup arrives to observe the new revision.
    this.stdioReaper = withAbort(
      runAsSystem("MCP stdio child reconciliation", () =>
        this.prisma.mcpServer.findMany({
          where: {
            id: { in: managed.map(([, entry]) => entry.serverId) },
            enabled: true,
            transport: "stdio",
          },
          select: { id: true, spaceId: true, userId: true, revision: true },
        }),
      ),
      combineSignals(this.shutdown.signal, AbortSignal.timeout(DISCOVERY_MS)),
    )
      .then((rows) => {
        const current = new Map(rows.map((row) => [this.sessionKey(row, row), row.revision]));
        for (const [key, entry] of managed) {
          if (current.get(key) !== entry.revision) this.retire(key, entry);
        }
      })
      .catch(() => {
        if (!this.shutdown.signal.aborted)
          getLogger().warn("MCP stdio session reconciliation failed");
      })
      .finally(() => {
        this.stdioReaper = undefined;
      });
    return this.stdioReaper;
  }

  private stdioNeedsReplacement(entry: SessionEntry, now = Date.now()): boolean {
    return (
      entry.processExited?.() === true || (entry.expiresAt !== undefined && now >= entry.expiresAt)
    );
  }

  private async assertBuiltinFeishuOwner(
    server: McpServer,
    context: AdapterContext,
  ): Promise<void> {
    if (server.transport !== "stdio" || server.command?.trim() !== BUILTIN_FEISHU_MCP_COMMAND)
      return;
    if (server.installId) {
      throw new Error("Built-in Feishu MCP cannot be launched from a plugin server.");
    }
    const isOwner = await withAbort(
      actorMayUsePrivateEndpoint(this.prisma, context.userId, false),
      context.signal,
    );
    if (!isOwner) {
      throw new Error("Only the deployment owner can use built-in Feishu MCP.");
    }
  }

  private async assertCurrentStdioServer(
    server: McpServer,
    context: AdapterContext,
  ): Promise<void> {
    await this.assertBuiltinFeishuOwner(server, context);
    const current = await withAbort(
      this.prisma.mcpServer.findFirst({
        where: {
          id: server.id,
          spaceId: context.spaceId,
          userId: context.userId,
          revision: server.revision,
          enabled: true,
          transport: "stdio",
        },
        select: { id: true },
      }),
      context.signal,
    );
    if (!current) throw new Error("MCP server permissions or credentials changed; retry");
  }

  private retire(key: string, entry: SessionEntry): void {
    if (this.sessions.get(key) !== entry) return;
    if (this.discoveryCache.get(key)?.session === entry) {
      this.discoveryCache.delete(key);
    }
    this.sessions.delete(key);
    entry.retired = true;
    this.retired.add(entry);
    this.closeRetired(entry);
  }

  private closeRetired(entry: SessionEntry): void {
    if (entry.active === 0 && entry.retired) void this.closeEntry(entry);
  }

  private closeEntry(entry: SessionEntry): Promise<void> {
    entry.closing ??= entry.session
      .close()
      .catch(() => undefined)
      .then(() => entry.removeCredentialFiles?.())
      .finally(() => {
        this.retired.delete(entry);
      });
    return entry.closing;
  }

  private release(entry: SessionEntry): void {
    entry.active--;
    entry.lastUsed = Date.now();
    this.closeRetired(entry);
  }

  private async acquire(
    server: McpServer,
    context: AdapterContext,
    signal: AbortSignal,
  ): Promise<SessionEntry> {
    signal.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    const entry = await withAbort(this.sessionFor(server, { ...context, signal }), signal);
    signal.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    if (entry.retired) throw new Error("MCP session changed; retry");
    if (this.stdioNeedsReplacement(entry)) {
      this.retire(this.sessionKey(server, context), entry);
      throw new Error("MCP stdio session changed; retry");
    }
    entry.active++;
    return entry;
  }

  private async sessionFor(server: McpServer, context: AdapterContext): Promise<SessionEntry> {
    context.signal.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    const sessionKey = this.sessionKey(server, context);
    const existing = this.sessions.get(sessionKey);
    if (existing && this.stdioNeedsReplacement(existing)) this.retire(sessionKey, existing);
    // OAuth can replace the record without changing revision. A queued snapshot
    // must prove it is current before displacing a different live credential.
    const sameRevision = existing && !existing.retired && existing.revision === server.revision;
    if (sameRevision && (existing.recordId ?? null) !== (server.secretId ?? null)) {
      const recordId = existing.recordId;
      const current = await withAbort(
        this.prisma.mcpServer.findFirst({
          where: {
            id: server.id,
            spaceId: context.spaceId,
            userId: context.userId,
            revision: server.revision,
            enabled: true,
            secretId: server.secretId,
          },
          select: { id: true },
        }),
        context.signal,
      );
      if (!current) throw new StaleMcpServerError("MCP server credentials changed; retry");
      if (this.sessions.get(sessionKey) !== existing || existing.recordId !== recordId)
        return this.sessionFor(server, context);
    } else if (sameRevision) {
      try {
        await this.assertBuiltinFeishuOwner(server, context);
      } catch (error) {
        this.retire(sessionKey, existing);
        throw error;
      }
      if (existing.ref && server.secretId) {
        try {
          const plaintext = await this.secrets.load(existing.ref, {
            recordId: server.secretId,
            signal: context.signal,
          });
          if (credentialDigest(plaintext) !== existing.digest) this.retire(sessionKey, existing);
        } catch (error) {
          context.signal.throwIfAborted();
          if (!(error instanceof SecretStoreUnavailableError)) {
            this.retire(sessionKey, existing);
            throw new Error("MCP server credentials are unavailable");
          }
          // Keep live sessions usable during a store outage. Never log the error:
          // provider errors can contain credential values or private response data.
          getLogger().warn("MCP secret revalidation failed; retaining the live session");
        }
      }
      // A fresh read can detect rotation and synchronously evict this entry.
      if (this.sessions.get(sessionKey) === existing && !this.stdioNeedsReplacement(existing))
        return existing;
      this.retire(sessionKey, existing);
      return this.sessionFor(server, context);
    }
    const pending = this.connecting.get(sessionKey);
    if (pending?.revision === server.revision && pending.secretId === server.secretId)
      return pending.promise;
    if ((pending?.revision ?? existing?.revision ?? 0) > server.revision)
      throw new Error("MCP server permissions or credentials changed; retry");
    if (pending) {
      await withAbort(pending.promise, context.signal).catch(() => undefined);
      return this.sessionFor(server, context);
    }
    if (existing) this.retire(sessionKey, existing);

    let connected: SessionEntry | undefined;
    const connectSignal = combineSignals(
      this.shutdown.signal,
      AbortSignal.timeout(STDIO_STARTUP_MS),
    );
    const promise = this.connectSession(
      server,
      { ...context, signal: connectSignal },
      (ref, recordId, digest) => {
        const entry = this.connecting.get(sessionKey);
        if (entry?.promise === promise) entry.ref = ref;
        const live = this.sessions.get(sessionKey);
        if (live && live === connected) {
          live.ref = ref;
          live.recordId = recordId;
          live.digest = digest;
        }
      },
    ).then(async (resources) => {
      const invalidatedRef = this.connecting.get(sessionKey)?.invalidatedRef;
      if (
        connectSignal.aborted ||
        (invalidatedRef !== undefined && invalidatedRef === resources.ref)
      ) {
        await resources.session.close().finally(() => resources.removeCredentialFiles?.());
        connectSignal.throwIfAborted();
        throw new Error("Secret changed during MCP connection; retry");
      }
      connected = {
        ...resources,
        serverId: server.id,
        revision: server.revision,
        active: 0,
        lastUsed: Date.now(),
        stdio: server.transport === "stdio",
      };
      this.sessions.set(sessionKey, connected);
      if (connected.stdio) this.startReaper();
      return connected;
    });
    this.connecting.set(sessionKey, {
      revision: server.revision,
      secretId: server.secretId,
      promise,
    });
    try {
      return await promise;
    } finally {
      if (this.connecting.get(sessionKey)?.promise === promise) this.connecting.delete(sessionKey);
    }
  }

  private async connectSession(
    server: McpServer,
    context: AdapterContext,
    onRef: (ref: string, recordId: string, digest?: string) => void,
  ): Promise<ConnectedSession> {
    const session = new McpSession({ name: `rakazo-${server.slug}` });
    // Hoisted so a throw after the secret is decoded can still hand the material out.
    let material: OAuthMaterial | undefined;
    const launchSecrets: string[] = [];
    const fileSecrets: string[] = [];
    const fileCredentialLiterals: string[] = [];
    const fileCredentialComponents: string[] = [];
    const fileScalarNames: string[] = [];
    let removeCredentialFiles: (() => Promise<void>) | undefined;
    let expiresAt: number | undefined;
    let processExited: (() => boolean) | undefined;
    try {
      const secret = server.secretId
        ? await withAbort(
            this.prisma.secret.findFirst({
              where: {
                id: server.secretId,
                spaceId: context.spaceId,
                userId: context.userId,
              },
            }),
            context.signal,
          )
        : null;
      if (server.secretId && !secret) throw new Error("MCP server credentials are unavailable");
      let ref = secret?.ciphertext;
      let recordId = secret?.id;
      let digest: string | undefined;
      if (secret) {
        onRef(secret.ciphertext, secret.id);
        try {
          const plaintext = await withAbort(
            this.secrets.load(secret.ciphertext, {
              recordId: secret.id,
              signal: context.signal,
            }),
            context.signal,
          );
          material = JSON.parse(plaintext) as OAuthMaterial;
          digest = credentialDigest(plaintext);
        } catch {
          context.signal.throwIfAborted();
          throw new Error("MCP server credentials are unavailable");
        }
      } else {
        material = {};
      }
      const loaded = { material, ...(secret ? { secretId: secret.id } : {}) };
      const onPersisted = (record: { ref: string; id: string; material: OAuthMaterial }) => {
        ref = record.ref;
        recordId = record.id;
        digest = credentialDigest(JSON.stringify(record.material));
        onRef(ref, recordId, digest);
      };
      const args = Array.isArray(server.args) ? server.args.map(String) : [];
      const env = { ...(material.env ?? {}) };
      context.signal.throwIfAborted();
      if (server.endpoint === cloudEndpoint) {
        const registration = cloudRegistration(this.options.cloud, context);
        if (
          !registration ||
          server.id !== registration.serverId ||
          server.secretId ||
          server.installId
        )
          throw new Error("Invalid dedicated registration");
        await session.connectComputer(
          cloudEndpoint,
          desktopMcpFetch(this.prisma, registration, context),
          context.signal,
        );
      } else if (server.transport === "stdio") {
        const command = server.command?.trim() ?? "";
        const isBuiltinFeishu = command === BUILTIN_FEISHU_MCP_COMMAND;
        if (!isBuiltinFeishu && !this.options.stdioEnabled)
          throw new Error("MCP stdio is disabled");
        if (server.installId) throw new Error("Plugin MCP servers require a remote endpoint");
        let launchCommand = command;
        let launchArgs = args;
        let launchAllowedCommands = this.options.allowedCommands ?? [];
        if (isBuiltinFeishu) {
          await this.assertBuiltinFeishuOwner(server, context);
          const appId = env.APP_ID?.trim() ?? "";
          const appSecret = env.APP_SECRET?.trim() ?? "";
          if (!appId || !appSecret) {
            throw new Error(
              "Built-in Feishu MCP credentials are missing; re-save Feishu messaging settings.",
            );
          }
          const rawDomain = env.LARK_DOMAIN?.trim() ?? "https://open.feishu.cn";
          const larkDomain =
            rawDomain === "https://open.larksuite.com"
              ? "https://open.larksuite.com"
              : "https://open.feishu.cn";
          const requireFromHere = createRequire(import.meta.url);
          let cliPath: string;
          try {
            cliPath = requireFromHere.resolve("@larksuiteoapi/lark-mcp/dist/cli.js");
          } catch {
            throw new Error("Built-in Feishu MCP runtime package is unavailable on this server.");
          }
          launchSecrets.push(appSecret);
          launchCommand = process.execPath;
          launchArgs = [
            cliPath,
            "mcp",
            "-m",
            "stdio",
            "-l",
            "zh",
            "--token-mode",
            "tenant_access_token",
          ];
          launchAllowedCommands = [process.execPath];
          const larkTempHome = join(tmpdir(), "rakazo-lark-mcp");
          for (const key of Object.keys(env)) delete env[key];
          env.APP_ID = appId;
          env.APP_SECRET = appSecret;
          env.LARK_DOMAIN = larkDomain;
          env.HOME = larkTempHome;
          env.XDG_STATE_HOME = larkTempHome;
          env.XDG_CACHE_HOME = larkTempHome;
        } else {
          if (!launchAllowedCommands.includes(command))
            throw new Error("MCP stdio command is not in the configured allowlist");
          const invalid = validateMcpStdioCredentials({ ...material, env, args });
          if (invalid) throw new Error(invalid);
        }
        const files = isBuiltinFeishu ? {} : (material.files ?? {});
        if (!isBuiltinFeishu) {
          let values: McpStdioOAuthValues = {};
          if (
            [...Object.values(env), ...Object.values(files)].some((value) =>
              MCP_STDIO_OAUTH_REFERENCE_START.test(value),
            )
          ) {
            const provider = await withAbort(
              this.oauth?.providerFor(server, context, loaded, onPersisted) ??
                Promise.resolve(undefined),
              context.signal,
            );
            const tokens = await withAbort(Promise.resolve(provider?.tokens()), context.signal);
            expiresAt = mcpOAuthAccessTokenExpiry(material);
            if (!tokens || (expiresAt !== undefined && expiresAt <= Date.now()))
              throw new McpReauthorizationRequiredError(server.id);
            values = {
              access_token: tokens.access_token,
              refresh_token: tokens.refresh_token,
              client_id: material.oauthClient?.clientId,
              client_secret: material.oauthClient?.clientSecret,
              expires_at: expiresAt === undefined ? undefined : String(expiresAt),
              scope: tokens.scope ?? material.oauthClient?.scope,
              token_type: tokens.token_type,
            };
          }
          for (const [name, template] of Object.entries(env)) {
            if (!MCP_STDIO_OAUTH_REFERENCE_START.test(template)) continue;
            const value = renderMcpStdioTemplate(template, values);
            if (value.includes("\0"))
              throw new Error("MCP stdio environment values cannot contain NUL characters");
            if (
              [...template.matchAll(MCP_STDIO_OAUTH_REFERENCE)].some(([, field]) =>
                ["access_token", "refresh_token", "client_secret"].includes(field?.trim() ?? ""),
              )
            ) {
              launchSecrets.push(value);
            }
            env[name] = value;
          }
          const renderedFiles = Object.fromEntries(
            Object.entries(files).map(([name, template]) => [
              name,
              renderMcpStdioFile(template, values),
            ]),
          );
          if (Object.keys(renderedFiles).length) {
            const written = await writeMcpStdioCredentialFiles(
              renderedFiles,
              context.signal,
              this.options.credentialTempRoot,
            );
            removeCredentialFiles = written.remove;
            fileSecrets.push(...written.secrets);
            fileCredentialLiterals.push(...written.metadataLiterals);
            fileCredentialComponents.push(...written.metadataComponents);
            fileScalarNames.push(...written.scalarNames);
            launchSecrets.push(...Object.values(written.env));
            Object.assign(env, written.env);
          }
        }
        let exited = false;
        processExited = () => exited;
        const previousClose = session.client.onclose;
        session.client.onclose = () => {
          exited = true;
          try {
            previousClose?.();
          } finally {
            void removeCredentialFiles?.();
          }
        };
        await this.assertCurrentStdioServer(server, context);
        await session.connectStdio({
          command: launchCommand,
          args: launchArgs,
          env,
          allowedCommands: launchAllowedCommands,
          timeoutMs: STDIO_STARTUP_MS,
          signal: context.signal,
        });
      } else {
        if (!server.endpoint) throw new Error("MCP endpoint is required");
        const endpoint = new URL(server.endpoint);
        const localHttp = endpoint.protocol === "http:" && isLocalMcpHost(endpoint.hostname);
        const allowPrivateEndpoint = await withAbort(
          actorMayUsePrivateEndpoint(
            this.prisma,
            context.userId,
            this.options.allowPrivateEndpoint === true,
          ),
          context.signal,
        );
        const authProvider =
          !localHttp && this.oauth
            ? await withAbort(
                this.oauth.providerFor(server, context, loaded, onPersisted),
                context.signal,
              )
            : undefined;
        const staticToken = material.secret
          ? material.secret.startsWith("Bearer ")
            ? material.secret
            : `Bearer ${material.secret}`
          : undefined;
        const explicitAuthorization = Object.keys(material.headers ?? {}).some(
          (name) => name.toLowerCase() === "authorization",
        );
        // Reuse a saved grant only on its authorized loopback resource, without runtime OAuth discovery.
        const loopbackAccessToken =
          localHttp && allowPrivateEndpoint && !staticToken && !explicitAuthorization
            ? savedLoopbackAccessToken(material, endpoint)
            : undefined;
        if (loopbackAccessToken) {
          launchSecrets.push(loopbackAccessToken);
          expiresAt = mcpOAuthAccessTokenExpiry(material);
        }
        const headers = {
          ...(material.headers ?? {}),
          ...(staticToken ? { Authorization: staticToken } : {}),
          ...(loopbackAccessToken ? { Authorization: `Bearer ${loopbackAccessToken}` } : {}),
        };
        context.signal.throwIfAborted();
        await session.connectRemote({
          url: server.endpoint,
          urlPolicy: {
            allowHttpLocalhost: localHttp,
            allowLocalHttpCredentials: localHttp,
            allowPrivateEndpoint,
          },
          transport: server.transport === "sse" ? "sse" : "streamable-http",
          allowLegacySse: server.transport === "sse",
          headerPolicy: { headers },
          fallbackToSse: false,
          authProvider,
          network: this.options.network,
          signal: context.signal,
        });
      }
      return {
        session,
        material,
        ref,
        digest,
        recordId,
        launchSecrets,
        fileSecrets,
        fileCredentialLiterals,
        fileCredentialComponents,
        fileScalarNames,
        expiresAt,
        processExited,
        removeCredentialFiles,
      };
    } catch (error) {
      await session.close().catch(() => undefined);
      await removeCredentialFiles?.();
      // Redact here, while the material is still in hand. This one rejection is handed
      // to every caller waiting on the same pending connect, and none of them can see
      // the secrets: the session never reached `sessions`. Sanitizing per caller would
      // cover only whoever looked first.
      if (!material) throw error;
      const health = mcpHealthError(
        error,
        [
          ...oauthDiagnosticSecrets(material, server.transport === "stdio"),
          ...launchSecrets,
          ...fileSecrets,
        ],
        fileScalarNames,
      );
      if (health.code) throw new McpOAuthClientRequiredError();
      throw new Error(health.message ?? "MCP connection failed");
    }
  }
}
