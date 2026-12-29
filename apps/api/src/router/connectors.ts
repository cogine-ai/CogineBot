import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { ORPCError } from "@orpc/server";
import type { ConnectorCatalogItem } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import {
  assertSafeRemoteUrl,
  buildMcpCredentialBlob,
  isGuidanceChanged,
  lacksProviderAuthorization,
  mcpServerHealthDto,
  needsMcpOAuthClient,
  persistPreparedSecret,
  planLiveConnectionSync,
  prepareManagedConnectorForTransaction,
  sanitizeComposioError,
} from "@rakazo/adapters";
import type {
  Actor,
  McpServer,
  McpServerUpdateConfigInput,
  McpStdioOAuthClient,
} from "@rakazo/contracts";
import {
  IntegrationProviderIdSchema,
  MCP_OAUTH_CLIENT_REQUIRED,
  sameMcpEndpoint,
  validateMcpStdioCredentials,
} from "@rakazo/contracts";
import { BUILTIN_FEISHU_MCP_COMMAND } from "@rakazo/core";
import type { ConnectionRevocationRemoteOutcome, PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  nextT3ToolPolicy,
  Prisma,
  readPluginCleanupRefs,
  recordConnectionActivationAudit,
  recordConnectionRevocationAudit,
  recordCredentialAudit,
  recordMcpToolPolicyAudit,
  runAsSystem,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { lockActiveMembership } from "../active-membership.js";
import {
  dismissMcpServerApprovals,
  reconcileMcpServerApprovals,
  resolveMcpApprovalCards,
} from "../mcp-approval.js";
import type { McpMaterialUpdate, McpSecretMaterial } from "../mcp-material.js";
import {
  buildMcpConnectionMaterial,
  buildMcpStdioMaterial,
  buildMcpUpdateMaterial,
  parseMcpConnectionMaterial,
  parseMcpRemoteMaterial,
  parseMcpStdioMaterial,
  remoteStaticCredentialChange,
} from "../mcp-material.js";
import { rethrowNativeRoutineError } from "../native-routine-errors.js";
import { markAppConnected, resumeLocalT3Work } from "../onboarding.js";
import { interruptT3Session, readT3Session, sendT3Session } from "../t3-session.js";
import type { RouterBindings } from "./context.js";
import type { RouterDeps } from "./shared.js";
import {
  assertMcpRemoteEndpoint,
  computerContext,
  connectionContext,
  isUniqueViolation,
  mayUsePrivateEndpoint,
} from "./shared.js";

const localT3Endpoints = [
  "http://127.0.0.1:3773/mcp",
  "http://localhost:3773/mcp",
  "http://[::1]:3773/mcp",
] as const;
const localT3Endpoint = localT3Endpoints[0];
const localT3CodingTools = [
  "orchestrator_capabilities",
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_read",
  "t3_thread_launch",
  "t3_thread_send",
];

function canonicalSecretMaterialJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSecretMaterialJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalSecretMaterialJson(v)}`)
    .join(",")}}`;
}

function secretMaterialChanged(
  existingMaterial: McpSecretMaterial,
  nextMaterial: McpSecretMaterial,
): boolean {
  return (
    canonicalSecretMaterialJson(existingMaterial) !== canonicalSecretMaterialJson(nextMaterial)
  );
}

function localT3Available(actor: Actor, deps: RouterDeps) {
  const origin = new URL(deps.env.webOrigin);
  // A container's loopback cannot reach applications running on the host.
  return (
    !deps.env.containerized &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) &&
    mayUsePrivateEndpoint(actor, deps)
  );
}

function findLocalT3(prisma: Pick<PrismaClient, "mcpServer">, actor: Actor) {
  return prisma.mcpServer.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      transport: "streamable_http",
      installId: null,
      nativeAppId: null,
      endpoint: { in: [...localT3Endpoints] },
    },
    orderBy: [{ enabled: "desc" }, { createdAt: "asc" }, { id: "asc" }],
  });
}

function localT3Reachable(endpoint: string): Promise<boolean> {
  const url = new URL(endpoint);
  // The caller only supplies endpoints from localT3Endpoints.
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(750, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => finish(true));
  });
}

async function reconcilePendingConnections(
  prisma: PrismaClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  connectedProviders: string[],
): Promise<void> {
  const connectedProviderKeys = new Set(
    connectedProviders.map((provider) => provider.trim().toLowerCase()),
  );
  const rows = (
    await prisma.connection.findMany({
      where: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        connectorId,
        status: { in: ["pending", "connected", "error", "revoked"] },
      },
      select: { id: true, provider: true, displayName: true, status: true, metadata: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
  ).filter((row: { provider: string }) =>
    connectedProviderKeys.has(row.provider.trim().toLowerCase()),
  );
  const sync = planLiveConnectionSync(rows, connectedProviders);
  if (sync.connectIds.length === 0 && sync.revokeIds.length === 0) return;
  const connected = await prisma.$transaction(async (tx) => {
    const activated =
      sync.connectIds.length > 0
        ? await tx.connection.updateManyAndReturn({
            where: {
              id: { in: sync.connectIds },
              spaceId: owner.spaceId,
              userId: owner.userId,
              status: "pending",
            },
            data: { status: "connected" },
            select: { id: true },
          })
        : [];
    if (sync.revokeIds.length > 0)
      await tx.connection.updateMany({
        where: {
          id: { in: sync.revokeIds },
          spaceId: owner.spaceId,
          userId: owner.userId,
          status: "pending",
        },
        data: { status: "revoked" },
      });
    return activated;
  });
  if (connected.length > 0) {
    await recordConnectionActivationAudit(
      prisma,
      owner,
      connected.map(({ id }) => id),
      new Date(),
    );
  }
}

/** Serialize begin/revoke for one user+provider so slug-wide remote deletes cannot race a new connect. */
function isAmbiguousRemoteRevokeFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|aborted|network|ECONNRESET|ECONNREFUSED|fetch failed/i.test(message);
}

/** True when a connector failed before issuing any remote DELETE. */
function isRemoteRevokePreDeleteFailure(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "remoteRevokePreDelete" in error &&
      (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete === true,
  );
}

function shouldRestoreLocalAfterRemoteRevokeFailure(error: unknown): boolean {
  // Pre-delete list/network failures never reached DELETE — always keep retry state.
  // Post-delete timeouts stay ambiguous and leave the row revoked.
  return isRemoteRevokePreDeleteFailure(error) || !isAmbiguousRemoteRevokeFailure(error);
}

/**
 * Concrete account ids still referenced by active local rows. When any row still
 * only has the provider slug (or no ref), orphan cleanup must not run — a sibling
 * may have created its remote account before persisting the concrete id.
 */
function concreteKeepAccountIds(
  refs: Array<string | null | undefined>,
  provider: string,
): { keepIds: string[]; canRevokeUnreferenced: boolean } {
  const keepIds: string[] = [];
  let canRevokeUnreferenced = true;
  for (const ref of refs) {
    const value = ref?.trim();
    if (!value || value === provider) {
      canRevokeUnreferenced = false;
      continue;
    }
    keepIds.push(value);
  }
  return { keepIds, canRevokeUnreferenced };
}

async function lockProviderConnectionScope(
  tx: Prisma.TransactionClient,
  owner: Pick<Actor, "spaceId" | "userId">,
  connectorId: string,
  provider: string,
): Promise<void> {
  // Avoid NUL separators in the lock key; text params may truncate at a zero byte and break begin.
  const scope = `space:${owner.spaceId}|user:${owner.userId}|connector:${connectorId}|provider:${provider.trim().toLowerCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('connection-provider'), hashtext(${scope}))`;
}

const MCP_TELEMETRY_WINDOW_MS = 24 * 60 * 60_000;
const MCP_TELEMETRY_PAGE_SIZE = 1_000;
const SYNTHETIC_MCP_TOOLS = new Set(["unavailable", "discovery"]);

function isFailedMcpEffectResult(status: string, result: unknown): boolean {
  if (status === "uncertain" || status === "failed") return true;
  if (status !== "completed" || !result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  const record = result as Record<string, unknown>;
  if (record.isError === true) return true;
  return typeof record.error === "string" && record.error.trim().length > 0;
}

type McpTelemetryAccumulator = {
  calls24h: number;
  succeeded24h: number;
  failed24h: number;
  latencySamples: number;
  totalLatencyMs: number;
  lastCalledAt: string | null;
};

type McpTelemetrySqlRow = {
  kind: string;
  calls: number;
  failed: number;
  latency_samples: number;
  total_latency_ms: number;
  last_called_at: Date | string | null;
};

export async function loadMcpServerTelemetry24h(
  prisma: Partial<Pick<PrismaClient, "externalEffect" | "$queryRaw">>,
  spaceId: string,
  userId: string,
  slugs: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, NonNullable<McpServer["telemetry"]>>> {
  const result = new Map<string, NonNullable<McpServer["telemetry"]>>();
  if (slugs.length === 0) return result;
  const since = new Date(now.getTime() - MCP_TELEMETRY_WINDOW_MS);
  // Match longest slugs first so prefixes or slugs containing underscores resolve unambiguously.
  const orderedPrefixes = [...new Set(slugs)]
    .sort((a, b) => b.length - a.length)
    .map((slug) => ({ slug, prefix: `mcp__${slug}__` }));
  const accumulators = new Map<string, McpTelemetryAccumulator>();
  const getAccumulator = (kind: string): McpTelemetryAccumulator | null => {
    const matched = orderedPrefixes.find((entry) => kind.startsWith(entry.prefix));
    if (!matched) return null;
    const toolName = kind.slice(matched.prefix.length);
    if (SYNTHETIC_MCP_TOOLS.has(toolName)) return null;
    let acc = accumulators.get(matched.slug);
    if (!acc) {
      acc = {
        calls24h: 0,
        succeeded24h: 0,
        failed24h: 0,
        latencySamples: 0,
        totalLatencyMs: 0,
        lastCalledAt: null,
      };
      accumulators.set(matched.slug, acc);
    }
    return acc;
  };

  if (typeof prisma.$queryRaw === "function") {
    // Aggregate the entire 24h window in Postgres so high-volume servers never truncate
    // other servers' telemetry and full JSON `result` payloads stay out of Node memory.
    const grouped = await prisma.$queryRaw<McpTelemetrySqlRow[]>`
      SELECT e.kind,
        COUNT(*)::int AS calls,
        COUNT(*) FILTER (
          WHERE e.status = 'uncertain'
            OR (
              e.status = 'completed'
              AND jsonb_typeof(e.result) = 'object'
              AND (
                e.result->>'isError' = 'true'
                OR (
                  jsonb_typeof(e.result->'error') = 'string'
                  AND length(btrim(e.result->>'error')) > 0
                )
              )
            )
        )::int AS failed,
        COUNT(*) FILTER (
          WHERE (e."approvalReceipt" IS NULL OR e."approvalReceipt"->>'direct' = 'true')
            AND COALESCE(e."reviewDecision", '') <> 'ask'
        )::int AS latency_samples,
        COALESCE(
          SUM(GREATEST(0, EXTRACT(EPOCH FROM (e."updatedAt" - e."createdAt")) * 1000))
            FILTER (
              WHERE (e."approvalReceipt" IS NULL OR e."approvalReceipt"->>'direct' = 'true')
                AND COALESCE(e."reviewDecision", '') <> 'ask'
            ),
          0
        )::double precision AS total_latency_ms,
        MAX(e."createdAt") AS last_called_at
      FROM public.external_effects e
      JOIN public.runs r ON r.id = e."runId"
      WHERE e."spaceId" = ${spaceId}
        AND r."userId" = ${userId}
        AND e.kind LIKE 'mcp\\_\\_%' ESCAPE '\\'
        AND e."createdAt" >= ${since}
        AND e.status IN ('completed', 'uncertain')
      GROUP BY e.kind
    `;
    for (const row of grouped) {
      const acc = getAccumulator(row.kind);
      if (!acc) continue;
      const calls = Number(row.calls) || 0;
      const failed = Math.min(calls, Math.max(0, Number(row.failed) || 0));
      acc.calls24h += calls;
      acc.failed24h += failed;
      acc.succeeded24h += calls - failed;
      acc.latencySamples += Math.max(0, Number(row.latency_samples) || 0);
      acc.totalLatencyMs += Math.max(0, Number(row.total_latency_ms) || 0);
      if (row.last_called_at) {
        const iso =
          row.last_called_at instanceof Date
            ? row.last_called_at.toISOString()
            : new Date(row.last_called_at).toISOString();
        if (!acc.lastCalledAt || iso > acc.lastCalledAt) acc.lastCalledAt = iso;
      }
    }
  } else if (typeof prisma.externalEffect?.findMany === "function") {
    // Cursor-paginate through the full 24h window when $queryRaw is unavailable (unit mocks).
    let cursorId: string | undefined;
    for (;;) {
      const rows = await prisma.externalEffect.findMany({
        where: {
          spaceId,
          kind: { startsWith: "mcp__" },
          createdAt: { gte: since },
          status: { in: ["completed", "uncertain"] },
          run: { userId },
        },
        orderBy: [{ id: "asc" }],
        take: MCP_TELEMETRY_PAGE_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        select: {
          id: true,
          kind: true,
          status: true,
          result: true,
          reviewDecision: true,
          approvalReceipt: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      for (const row of rows) {
        const acc = getAccumulator(row.kind);
        if (!acc) continue;
        acc.calls24h += 1;
        if (isFailedMcpEffectResult(row.status, row.result)) acc.failed24h += 1;
        else acc.succeeded24h += 1;
        const receipt = row.approvalReceipt;
        const direct =
          receipt && typeof receipt === "object" && "direct" in receipt && receipt.direct === true;
        const waitedForApproval = (receipt !== null && !direct) || row.reviewDecision === "ask";
        if (!waitedForApproval) {
          acc.latencySamples += 1;
          acc.totalLatencyMs += Math.max(0, row.updatedAt.getTime() - row.createdAt.getTime());
        }
        const iso = row.createdAt.toISOString();
        if (!acc.lastCalledAt || iso > acc.lastCalledAt) acc.lastCalledAt = iso;
      }
      if (rows.length < MCP_TELEMETRY_PAGE_SIZE) break;
      const nextCursor = rows[rows.length - 1]?.id;
      if (!nextCursor || nextCursor === cursorId) break;
      cursorId = nextCursor;
    }
  }

  for (const [slug, acc] of accumulators) {
    result.set(slug, {
      calls24h: acc.calls24h,
      succeeded24h: acc.succeeded24h,
      failed24h: acc.failed24h,
      avgLatencyMs:
        acc.latencySamples > 0 ? Math.round(acc.totalLatencyMs / acc.latencySamples) : null,
      lastCalledAt: acc.lastCalledAt,
    });
  }
  return result;
}

function mcpServerDto(
  row: {
    id: string;
    spaceId: string;
    slug: string;
    name: string;
    description: string;
    transport: string;
    endpoint: string | null;
    command: string | null;
    args: unknown;
    env: unknown;
    headers: unknown;
    secretId: string | null;
    enabled: boolean;
    verbatimResults?: boolean;
    allowServerGuidance?: boolean;
    approvedGuidanceHash?: string | null;
    observedGuidanceHash?: string | null;
    botScope?: string;
    assignments?: ReadonlyArray<{ botId: string }>;
    allowAllTools: boolean;
    allowedTools: unknown;
    revision: number;
    healthRevision?: number | null;
    healthStatus?: string;
    healthMessage?: string | null;
    healthCode?: string | null;
    healthToolCount?: number | null;
    healthCheckedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  oauthStatus: McpServer["oauthStatus"] = "none",
  stdioOAuthConfigured?: boolean,
  telemetry?: McpServer["telemetry"],
): McpServer {
  const args = Array.isArray(row.args)
    ? row.args.filter((item): item is string => typeof item === "string")
    : [];
  const envKeys =
    row.env && typeof row.env === "object" && !Array.isArray(row.env) ? Object.keys(row.env) : [];
  const headerKeys =
    row.headers && typeof row.headers === "object" && !Array.isArray(row.headers)
      ? Object.keys(row.headers)
      : [];
  return {
    id: row.id,
    spaceId: row.spaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: row.transport as McpServer["transport"],
    endpoint: row.endpoint,
    command: row.command,
    args,
    envKeys,
    headerKeys,
    hasSecret: row.secretId !== null,
    oauthStatus,
    ...(stdioOAuthConfigured === undefined ? {} : { stdioOAuthConfigured }),
    health: mcpServerHealthDto(row),
    ...(telemetry ? { telemetry } : {}),
    enabled: row.enabled,
    verbatimResults: row.verbatimResults ?? false,
    allowServerGuidance: row.allowServerGuidance ?? false,
    guidanceChanged: isGuidanceChanged(row),
    botScope: row.botScope === "selected" ? "selected" : "all",
    botIds:
      row.botScope === "selected"
        ? (row.assignments ?? []).map((assignment) => assignment.botId)
        : [],
    allowAllTools: row.allowAllTools,
    allowedTools: mcpToolNames(row.allowedTools),
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isBuiltinFeishuMcpServer(server: { transport: string; command: string | null }): boolean {
  return server.transport === "stdio" && server.command?.trim() === BUILTIN_FEISHU_MCP_COMMAND;
}

function builtinFeishuDomainUrl(domain: "feishu" | "lark"): string {
  return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function builtinFeishuSecretPayload(config: {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
}): string {
  return JSON.stringify({
    env: {
      APP_ID: config.appId,
      APP_SECRET: config.appSecret,
      LARK_DOMAIN: builtinFeishuDomainUrl(config.domain),
    },
  });
}

const BUILTIN_FEISHU_ENV_KEYS = {
  APP_ID: true,
  APP_SECRET: true,
  LARK_DOMAIN: true,
} as const;

const LARK_MESSAGING_PROVIDER_ID = "messaging-lark";

class StaleLarkSnapshotError extends Error {
  constructor() {
    super("Feishu / Lark messaging snapshot became stale before MCP credential sync");
  }
}

export async function syncBuiltinFeishuMcpServers(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "larkMessagingSettings" | "events">,
  actor: Actor,
): Promise<void> {
  if (!deps.larkMessagingSettings) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const resolved = await deps.larkMessagingSettings.resolve();
    const [rows, deployment] = await runAsSystem(
      "list built-in Feishu MCP servers for credential sync",
      () =>
        Promise.all([
          deps.prisma.mcpServer.findMany({
            where: {
              transport: "stdio",
              command: BUILTIN_FEISHU_MCP_COMMAND,
            },
            select: {
              id: true,
              spaceId: true,
              userId: true,
              secretId: true,
              enabled: true,
              revision: true,
            },
          }),
          deps.prisma.deploymentSettings?.findUnique
            ? deps.prisma.deploymentSettings.findUnique({
                where: { id: "default" },
                select: { ownerUserId: true },
              })
            : Promise.resolve(null),
        ]),
    );
    if (rows.length === 0) return;

    const currentOwnerUserId =
      deployment?.ownerUserId ?? (actor.isDeploymentOwner ? actor.userId : null);
    const config = resolved.config;
    const hasValidConfig = Boolean(config?.appId && config.appSecret);
    const ownerRows =
      hasValidConfig && currentOwnerUserId
        ? rows.filter((row) => row.userId === currentOwnerUserId)
        : [];
    const revokeRows =
      hasValidConfig && currentOwnerUserId
        ? rows.filter((row) => row.userId !== currentOwnerUserId)
        : rows;

    try {
      if (ownerRows.length > 0 && config?.appId && config.appSecret) {
        const payload = builtinFeishuSecretPayload(config);
        for (const row of ownerRows) {
          const stored = await deps.secrets.put(
            payload,
            computerContext(
              { ...actor, userId: row.userId, spaceId: row.spaceId },
              "mcp",
              "mcp.builtin_feishu.sync",
            ),
          );
          const rotated = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
            runAsSystem("rotate built-in Feishu MCP server credentials", () =>
              withTransactionRetry(() =>
                deps.prisma.$transaction(async (tx) => {
                  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('builtin-feishu-mcp'), 0)`;
                  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${row.id}))`;
                  if (resolved.source === "db" && tx.integrationProviderConfig?.findUnique) {
                    const liveProvider = await tx.integrationProviderConfig.findUnique({
                      where: { id: LARK_MESSAGING_PROVIDER_ID },
                      select: { ciphertext: true },
                    });
                    if (!liveProvider || liveProvider.ciphertext !== resolved.ciphertext) {
                      throw new StaleLarkSnapshotError();
                    }
                  }
                  if (tx.deploymentSettings?.findUnique) {
                    const liveDeployment = await tx.deploymentSettings.findUnique({
                      where: { id: "default" },
                      select: { ownerUserId: true },
                    });
                    if (liveDeployment?.ownerUserId && liveDeployment.ownerUserId !== row.userId) {
                      throw new StaleLarkSnapshotError();
                    }
                  }
                  const current = await tx.mcpServer.findFirst({
                    where: { id: row.id },
                    select: { id: true, secretId: true },
                  });
                  if (!current) return { updated: false as const, previousSecretId: null };
                  const retiredSecretId = current.secretId;
                  await tx.secret.create({
                    data: {
                      id: stored.id,
                      userId: row.userId,
                      spaceId: row.spaceId,
                      kind: "mcp",
                      ciphertext: stored.ciphertext,
                    },
                  });
                  await tx.mcpServer.update({
                    where: { id: row.id },
                    data: {
                      secretId: stored.id,
                      args: [] as Prisma.InputJsonValue,
                      env: BUILTIN_FEISHU_ENV_KEYS as Prisma.InputJsonValue,
                      headers: {} as Prisma.InputJsonValue,
                      allowServerGuidance: false,
                      approvedGuidanceHash: null,
                      observedGuidanceHash: null,
                      revision: { increment: 1 },
                    },
                  });
                  if (retiredSecretId && retiredSecretId !== stored.id) {
                    await tx.secret.deleteMany({
                      where: { id: retiredSecretId, spaceId: row.spaceId, userId: row.userId },
                    });
                  }
                  return { updated: true as const, previousSecretId: retiredSecretId };
                }),
              ),
            ),
          );
          if (rotated.updated) {
            await recordCredentialAudit(
              deps.prisma,
              { userId: row.userId, spaceId: row.spaceId },
              { type: "mcp_server", ids: [row.id] },
              rotated.previousSecretId ? "credential.changed" : "credential.created",
              new Date(),
            ).catch(() => undefined);
          }
        }
      }

      // Revoke built-in Feishu MCP servers when Feishu messaging is removed or ownership changed.
      for (const row of revokeRows) {
        const { deletedCredential, seqs } = await runAsSystem(
          "revoke built-in Feishu MCP server credentials",
          () =>
            withTransactionRetry(() =>
              deps.prisma.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('builtin-feishu-mcp'), 0)`;
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${row.id}))`;
                if (!hasValidConfig && tx.integrationProviderConfig?.findUnique) {
                  const liveProvider = await tx.integrationProviderConfig.findUnique({
                    where: { id: LARK_MESSAGING_PROVIDER_ID },
                    select: { ciphertext: true },
                  });
                  if (liveProvider) {
                    throw new StaleLarkSnapshotError();
                  }
                }
                const current = await tx.mcpServer.findFirst({
                  where: { id: row.id },
                  select: { id: true, secretId: true },
                });
                if (!current) return { deletedCredential: false, seqs: [] };
                const retiredSecretId = current.secretId;
                await tx.mcpServer.update({
                  where: { id: row.id },
                  data: {
                    enabled: false,
                    secretId: null,
                    allowServerGuidance: false,
                    approvedGuidanceHash: null,
                    observedGuidanceHash: null,
                    revision: { increment: 1 },
                  },
                });
                let deletedCredential = false;
                if (retiredSecretId) {
                  const deleted = await tx.secret.deleteMany({
                    where: { id: retiredSecretId, spaceId: row.spaceId, userId: row.userId },
                  });
                  deletedCredential = deleted.count === 1;
                }
                const seqs = await reconcileMcpServerApprovals(
                  tx,
                  { ...actor, spaceId: row.spaceId, userId: row.userId },
                  {
                    serverId: row.id,
                    enabled: false,
                    hasTools: false,
                    botScope: "all",
                    allowedBotIds: [],
                  },
                );
                return { deletedCredential, seqs };
              }),
            ),
        );
        for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
        if (deletedCredential) {
          await recordCredentialAudit(
            deps.prisma,
            { userId: row.userId, spaceId: row.spaceId },
            { type: "mcp_server", ids: [row.id] },
            "credential.deleted",
            new Date(),
          ).catch(() => undefined);
        }
      }
      if (revokeRows.length > 0) {
        getLogger().info("disabled built-in Feishu MCP servers after Feishu messaging sync", {
          actorUserId: actor.userId,
          count: revokeRows.length,
        });
      }
      return;
    } catch (error) {
      if (error instanceof StaleLarkSnapshotError && attempt < 2) {
        continue;
      }
      if (error instanceof StaleLarkSnapshotError) {
        throw new ORPCError("CONFLICT", {
          message: "Feishu / Lark messaging settings changed concurrently; retry.",
        });
      }
      throw error;
    }
  }
}

function assertMcpStdioOwner(actor: Actor): void {
  if (!actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
}

function assertMcpStdioCommand(command: string, env: RouterDeps["env"]): void {
  if (command.trim() === BUILTIN_FEISHU_MCP_COMMAND) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Built-in Feishu MCP must be enabled from the Feishu integration panel.",
    });
  }
  if (!env.mcpStdioEnabled)
    throw new ORPCError("BAD_REQUEST", { message: "MCP stdio is disabled" });
  if (!env.mcpStdioAllowedCommands?.includes(command.trim()))
    throw new ORPCError("BAD_REQUEST", { message: "MCP stdio command is not allowed" });
}

async function assertMcpStdioMaterial(
  material: Parameters<typeof validateMcpStdioCredentials>[0],
  deps: Pick<RouterDeps, "remoteConnectors">,
  previousClient?: McpStdioOAuthClient,
): Promise<void> {
  const message = validateMcpStdioCredentials(material);
  if (message) throw new ORPCError("BAD_REQUEST", { message });
  const issuer = material.oauthClient?.authorizationServer;
  if (!issuer || issuer === previousClient?.authorizationServer) return;
  try {
    await assertSafeRemoteUrl(issuer, deps.remoteConnectors?.resolveHostname, {});
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "MCP OAuth issuer is not reachable securely" });
  }
}

function hasMcpTools(row: {
  allowAllTools: boolean;
  allowedTools: unknown;
  allowServerGuidance?: boolean;
}): boolean {
  return (
    Boolean(row.allowServerGuidance) ||
    row.allowAllTools ||
    (Array.isArray(row.allowedTools) && row.allowedTools.some((name) => typeof name === "string"))
  );
}

function hasLocalT3CodingTools(server: { allowAllTools: boolean; allowedTools: unknown }) {
  const allowed = mcpToolNames(server.allowedTools);
  return server.allowAllTools || localT3CodingTools.every((tool) => allowed.includes(tool));
}

function mcpToolNames(allowedTools: unknown): string[] {
  return Array.isArray(allowedTools)
    ? allowedTools.filter((item): item is string => typeof item === "string")
    : [];
}

function sharedMcpAssignmentDto(
  row: {
    id: string;
    allowAllTools: boolean;
    allowedTools: unknown;
    createdAt: Date;
    updatedAt: Date;
  },
  botId: string,
) {
  return mcpAssignmentDto({ ...row, id: `shared:${row.id}:${botId}`, botId, serverId: row.id });
}

function mcpAssignmentDto(row: {
  id: string;
  botId: string;
  serverId: string;
  allowAllTools: boolean;
  allowedTools: unknown;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    botId: row.botId,
    serverId: row.serverId,
    allowAllTools: row.allowAllTools,
    allowedTools: mcpToolNames(row.allowedTools),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createMcpRoutes({
  deps,
  lockActivePluginChild,
  mcpOAuth,
  onboardingDeps,
  procedures: { authed, newWork },
}: RouterBindings) {
  async function localT3Status(actor: Actor, probe: boolean) {
    if (!localT3Available(actor, deps)) return null;
    const row = await findLocalT3(deps.prisma, actor);
    if (
      probe &&
      !(await (deps.localT3Probe ?? localT3Reachable)(row?.endpoint ?? localT3Endpoint))
    ) {
      return row?.secretId ? ("offline" as const) : ("missing" as const);
    }
    if (!row) return "ready" as const;
    if (!row.enabled) return "manage" as const;
    try {
      const status = await mcpOAuth.statusFor(row, actor);
      if (status === "connected" || (status === "none" && row.secretId))
        return probe && !hasLocalT3CodingTools(row) ? ("ready" as const) : ("connected" as const);
      return "ready" as const;
    } catch {
      return "manage" as const;
    }
  }

  return {
    t3Session: authed.mcp.t3Session.handler(({ context, input }) => {
      if (!deps.readT3Thread) throw new ORPCError("NOT_IMPLEMENTED");
      return readT3Session(deps.prisma, deps.readT3Thread, context.actor, input, context.signal);
    }),
    t3SessionSend: newWork.mcp.t3SessionSend.handler(({ context, input }) => {
      if (!deps.t3SessionController) throw new ORPCError("NOT_IMPLEMENTED");
      return sendT3Session(
        deps.prisma,
        deps.t3SessionController,
        context.actor,
        input,
        context.signal,
      );
    }),
    t3SessionInterrupt: newWork.mcp.t3SessionInterrupt.handler(({ context, input }) => {
      if (!deps.t3SessionController) throw new ORPCError("NOT_IMPLEMENTED");
      return interruptT3Session(
        deps.prisma,
        deps.t3SessionController,
        context.actor,
        input,
        context.signal,
      );
    }),
    servers: {
      localT3: authed.mcp.servers.localT3.handler(async ({ context }) => {
        const status = await localT3Status(context.actor, false);
        return status === "missing" || status === "offline" ? null : status;
      }),
      localT3Setup: authed.mcp.servers.localT3Setup.handler(async ({ context }) =>
        localT3Status(context.actor, true),
      ),
      resumeLocalT3: newWork.mcp.servers.resumeLocalT3.handler(async ({ context, input }) => {
        if ((await localT3Status(context.actor, true)) !== "connected") return "unavailable";
        return resumeLocalT3Work(deps, context.actor, input, context.sessionId);
      }),
      prepareLocalT3: authed.mcp.servers.prepareLocalT3.handler(async ({ context, input }) => {
        const { actor } = context;
        if (!localT3Available(actor, deps)) throw new ORPCError("FORBIDDEN");
        const owner = { spaceId: actor.spaceId, userId: actor.userId };
        const { id, policy } = await withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              await lockActiveMembership(tx, actor, context.sessionId);
              async function reuse(server: NonNullable<Awaited<ReturnType<typeof findLocalT3>>>) {
                if (!input?.shareCodingTools || !server.enabled || hasLocalT3CodingTools(server))
                  return { id: server.id };
                const allowedTools = [
                  ...new Set([...mcpToolNames(server.allowedTools), ...localT3CodingTools]),
                ];
                const row = await tx.mcpServer.update({
                  where: { id: server.id, revision: server.revision },
                  data: { allowedTools, ...nextT3ToolPolicy(server) },
                  select: { updatedAt: true },
                });
                return { id: server.id, policy: { count: allowedTools.length, at: row.updatedAt } };
              }
              const existing = await findLocalT3(tx, actor);
              if (existing) return reuse(existing);
              const taken = await tx.mcpServer.findUnique({
                where: { spaceId_userId_slug: { ...owner, slug: "t3" } },
                select: { id: true },
              });
              const [created] = await tx.mcpServer.createManyAndReturn({
                data: {
                  ...owner,
                  slug: taken ? `t3-local-${randomUUID().slice(0, 8)}` : "t3",
                  name: "T3",
                  transport: "streamable_http",
                  endpoint: localT3Endpoint,
                  ...(input?.shareCodingTools && { allowedTools: localT3CodingTools }),
                },
                skipDuplicates: true,
                select: { id: true, createdAt: true },
              });
              if (created)
                return {
                  id: created.id,
                  ...(input?.shareCodingTools && {
                    policy: { count: localT3CodingTools.length, at: created.createdAt },
                  }),
                };
              const concurrent = await findLocalT3(tx, actor);
              if (concurrent) return reuse(concurrent);
              throw new ORPCError("CONFLICT", { message: "MCP servers changed. Try again." });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        if (policy)
          await recordMcpToolPolicyAudit(
            deps.prisma,
            actor,
            { serverId: id, allowAllTools: false, allowlistCount: policy.count },
            policy.at,
          );
        return { id };
      }),
      list: authed.mcp.servers.list.handler(async ({ context }) => {
        const rows = await deps.prisma.mcpServer.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          include: {
            assignments: {
              where: { bot: { archivedAt: null } },
              select: { botId: true },
              orderBy: { botId: "asc" },
            },
          },
          orderBy: [{ name: "asc" }, { createdAt: "asc" }],
        });
        const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
        const secrets = secretIds.length
          ? await deps.prisma.secret.findMany({
              where: {
                id: { in: secretIds },
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
              select: { id: true, ciphertext: true },
            })
          : [];
        const ciphertextById = new Map(secrets.map((secret) => [secret.id, secret.ciphertext]));
        const telemetryBySlug = await loadMcpServerTelemetry24h(
          deps.prisma,
          context.actor.spaceId,
          context.actor.userId,
          rows.map((row) => row.slug),
        ).catch((error) => {
          getLogger().warn("mcp telemetry load failed", error);
          return new Map<string, NonNullable<McpServer["telemetry"]>>();
        });
        return Promise.all(
          rows.map(async (row) => {
            let oauthStatus: McpServer["oauthStatus"] = "none";
            let stdioOAuthConfigured: boolean | undefined;
            if (row.secretId) {
              const ciphertext = ciphertextById.get(row.secretId);
              if (!ciphertext) oauthStatus = "unknown";
              else {
                try {
                  if (row.transport === "stdio") {
                    ({ oauthStatus, stdioOAuthConfigured } = await mcpOAuth.summaryForCiphertext(
                      ciphertext,
                      row.secretId,
                    ));
                  } else {
                    oauthStatus = await mcpOAuth.statusForCiphertext(ciphertext, row.secretId);
                  }
                } catch {
                  oauthStatus = "unknown";
                }
              }
            }
            return mcpServerDto(
              row,
              oauthStatus,
              stdioOAuthConfigured,
              telemetryBySlug.get(row.slug),
            );
          }),
        );
      }),
      check: authed.mcp.servers.check.handler(async ({ context, input }) => {
        if (!deps.mcpConnector) throw new ORPCError("NOT_IMPLEMENTED");
        const server = await deps.prisma.mcpServer.findFirst({
          where: {
            id: input.id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            enabled: true,
          },
        });
        if (!server) throw new IsolationError();
        const health = await deps.mcpConnector.check(
          server,
          connectionContext(context.actor, "mcp.servers.check", context.signal),
        );
        const current = await deps.prisma.mcpServer.findFirst({
          where: {
            id: server.id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            enabled: true,
            revision: server.revision,
          },
          select: { id: true },
        });
        if (!current)
          throw new ORPCError("CONFLICT", {
            message: "MCP server changed during the check; retry",
          });
        return health;
      }),
      listTools: authed.mcp.servers.listTools.handler(async ({ context, input }) => {
        if (!deps.mcpConnector) throw new ORPCError("NOT_IMPLEMENTED");
        const server = await deps.prisma.mcpServer.findFirst({
          where: {
            id: input.id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            enabled: true,
          },
        });
        if (!server) throw new IsolationError();
        const catalog = await deps.mcpConnector.listServerTools(
          server,
          connectionContext(context.actor, "mcp.servers.listTools", context.signal),
        );
        const current = await deps.prisma.mcpServer.findFirst({
          where: {
            id: server.id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            enabled: true,
            revision: server.revision,
          },
          select: { id: true },
        });
        if (!current)
          throw new ORPCError("CONFLICT", {
            message: "MCP server changed during tool discovery; retry",
          });
        return catalog;
      }),
      create: authed.mcp.servers.create.handler(async ({ context, input }) => {
        let secretPayload: string | null;
        if (input.transport === "stdio") {
          assertMcpStdioOwner(context.actor);
          assertMcpStdioCommand(input.command, deps.env);
          await assertMcpStdioMaterial(input, deps);
          const material = buildMcpStdioMaterial({}, { ...input, clearCredential: false });
          secretPayload = Object.keys(material).length ? JSON.stringify(material) : null;
        } else {
          await assertMcpRemoteEndpoint(input.endpoint, context.actor, deps);
          secretPayload = buildMcpCredentialBlob(input);
        }
        const stored = secretPayload
          ? await deps.secrets.put(
              secretPayload,
              computerContext(context.actor, "mcp", "mcp.create"),
            )
          : null;
        const row = await persistPreparedSecret(
          deps.prisma,
          deps.secrets,
          stored ?? undefined,
          async () => {
            let pastSecretCreate = false;
            try {
              return await deps.prisma.$transaction(async (tx) => {
                if (stored) {
                  await tx.secret.create({
                    data: {
                      id: stored.id,
                      userId: context.actor.userId,
                      spaceId: context.actor.spaceId,
                      kind: "mcp",
                      ciphertext: stored.ciphertext,
                    },
                  });
                }
                pastSecretCreate = true;
                return tx.mcpServer.create({
                  data: {
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    slug: input.slug,
                    name: input.name,
                    description: input.description,
                    transport: input.transport,
                    endpoint: "endpoint" in input ? input.endpoint : null,
                    command: "command" in input ? input.command : null,
                    args: ("args" in input ? (input.args ?? []) : []) as Prisma.InputJsonValue,
                    env: ("env" in input
                      ? Object.fromEntries(Object.keys(input.env ?? {}).map((key) => [key, true]))
                      : {}) as Prisma.InputJsonValue,
                    headers: ("headers" in input
                      ? Object.fromEntries(Object.keys(input.headers).map((key) => [key, true]))
                      : {}) as Prisma.InputJsonValue,
                    secretId: stored?.id,
                    enabled: input.enabled,
                    verbatimResults: input.verbatimResults ?? false,
                    allowAllTools: false,
                    allowedTools: [],
                  },
                });
              });
            } catch (error) {
              if (pastSecretCreate && isUniqueViolation(error)) {
                throw new ORPCError("CONFLICT", {
                  message: "An MCP server with this name already exists.",
                });
              }
              throw error;
            }
          },
        );
        if (stored) {
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "mcp_server", ids: [row.id] },
            "credential.created",
            row.createdAt,
          );
        }
        return mcpServerDto(
          row,
          await mcpOAuth.statusFor(row, context.actor),
          input.transport === "stdio" ? Boolean(input.oauthClient) : undefined,
        );
      }),
      enableBuiltinFeishu: authed.mcp.servers.enableBuiltinFeishu.handler(async ({ context }) => {
        assertMcpStdioOwner(context.actor);
        if (!deps.larkMessagingSettings) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Feishu/Lark configuration is unavailable.",
          });
        }
        const resolved = await deps.larkMessagingSettings.resolve();
        const config = resolved.config;
        if (!config?.appId || !config.appSecret) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Connect Feishu / Lark messaging first before enabling built-in Feishu MCP.",
          });
        }
        const payload = builtinFeishuSecretPayload(config);
        const stored = await deps.secrets.put(
          payload,
          computerContext(context.actor, "mcp", "mcp.builtin_feishu"),
        );
        const owner = { spaceId: context.actor.spaceId, userId: context.actor.userId };
        const { row, created, hadPreviousSecret, seqs } = await persistPreparedSecret(
          deps.prisma,
          deps.secrets,
          stored,
          () =>
            withTransactionRetry(() =>
              deps.prisma.$transaction(
                async (tx) => {
                  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('builtin-feishu-mcp'), 0)`;
                  await lockActiveMembership(tx, context.actor, context.sessionId);
                  if (resolved.source === "db" && tx.integrationProviderConfig?.findUnique) {
                    const liveProvider = await runAsSystem(
                      "verify Lark messaging provider still active before enabling built-in MCP",
                      () =>
                        tx.integrationProviderConfig.findUnique({
                          where: { id: LARK_MESSAGING_PROVIDER_ID },
                          select: { ciphertext: true },
                        }),
                    );
                    if (!liveProvider || liveProvider.ciphertext !== resolved.ciphertext) {
                      throw new ORPCError("CONFLICT", {
                        message:
                          "Feishu / Lark messaging settings changed; retry enabling built-in Feishu MCP.",
                      });
                    }
                  }
                  const existing = await tx.mcpServer.findFirst({
                    where: {
                      ...owner,
                      transport: "stdio",
                      command: BUILTIN_FEISHU_MCP_COMMAND,
                    },
                    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
                  });
                  await tx.secret.create({
                    data: {
                      id: stored.id,
                      userId: context.actor.userId,
                      spaceId: context.actor.spaceId,
                      kind: "mcp",
                      ciphertext: stored.ciphertext,
                    },
                  });
                  if (existing) {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${existing.id}))`;
                    const updated = await tx.mcpServer.update({
                      where: { id: existing.id },
                      data: {
                        enabled: true,
                        args: [] as Prisma.InputJsonValue,
                        env: BUILTIN_FEISHU_ENV_KEYS as Prisma.InputJsonValue,
                        headers: {} as Prisma.InputJsonValue,
                        secretId: stored.id,
                        revision: { increment: 1 },
                      },
                      include: {
                        assignments: {
                          where: { bot: { archivedAt: null } },
                          select: { botId: true },
                          orderBy: { botId: "asc" },
                        },
                      },
                    });
                    if (existing.secretId && existing.secretId !== stored.id) {
                      await tx.secret.deleteMany({
                        where: { id: existing.secretId, ...owner },
                      });
                    }
                    const seqs = !existing.enabled
                      ? await reconcileMcpServerApprovals(tx, context.actor, {
                          serverId: updated.id,
                          enabled: updated.enabled,
                          hasTools: hasMcpTools(updated),
                          botScope: updated.botScope === "selected" ? "selected" : "all",
                          allowedBotIds: updated.assignments.map((assignment) => assignment.botId),
                        })
                      : [];
                    return {
                      row: updated,
                      created: false,
                      hadPreviousSecret: existing.secretId !== null,
                      seqs,
                    };
                  }
                  const slugTaken = await tx.mcpServer.findUnique({
                    where: { spaceId_userId_slug: { ...owner, slug: "feishu-mcp" } },
                    select: { id: true },
                  });
                  const createdRow = await tx.mcpServer.create({
                    data: {
                      ...owner,
                      slug: slugTaken ? `feishu-mcp-${randomUUID().slice(0, 8)}` : "feishu-mcp",
                      name: "Feishu MCP",
                      description: "Built-in Feishu / Lark MCP managed by server",
                      transport: "stdio",
                      endpoint: null,
                      command: BUILTIN_FEISHU_MCP_COMMAND,
                      args: [] as Prisma.InputJsonValue,
                      env: BUILTIN_FEISHU_ENV_KEYS as Prisma.InputJsonValue,
                      headers: {} as Prisma.InputJsonValue,
                      secretId: stored.id,
                      enabled: true,
                      verbatimResults: false,
                      allowAllTools: true,
                      allowedTools: [],
                    },
                    include: {
                      assignments: {
                        where: { bot: { archivedAt: null } },
                        select: { botId: true },
                        orderBy: { botId: "asc" },
                      },
                    },
                  });
                  return { row: createdRow, created: true, hadPreviousSecret: false, seqs: [] };
                },
                { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
              ),
            ),
        );
        for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
        await recordCredentialAudit(
          deps.prisma,
          context.actor,
          { type: "mcp_server", ids: [row.id] },
          hadPreviousSecret ? "credential.changed" : "credential.created",
          row.updatedAt,
        );
        if (created) {
          await recordMcpToolPolicyAudit(
            deps.prisma,
            context.actor,
            { serverId: row.id, allowAllTools: true, allowlistCount: null },
            row.createdAt,
          );
        }
        if (deps.mcpConnector) {
          try {
            await deps.mcpConnector.check(
              row,
              connectionContext(context.actor, "mcp.servers.enableBuiltinFeishu", context.signal),
            );
          } catch (error) {
            getLogger().warn("built-in Feishu MCP initial health check failed", {
              err: error,
              serverId: row.id,
            });
          }
        }
        const fresh =
          (await deps.prisma.mcpServer.findFirst({
            where: { id: row.id, ...owner },
            include: {
              assignments: {
                where: { bot: { archivedAt: null } },
                select: { botId: true },
                orderBy: { botId: "asc" },
              },
            },
          })) ?? row;
        return mcpServerDto(fresh, "none", false);
      }),
      setTools: authed.mcp.servers.setTools.handler(async ({ context, input }) => {
        const { row, seqs, policyChange } = await withTransactionRetry(() =>
          deps.prisma.$transaction(
            async (tx) => {
              const existing = await tx.mcpServer.findFirst({
                where: {
                  id: input.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
                include: {
                  assignments: {
                    where: { bot: { archivedAt: null } },
                    select: { botId: true },
                    orderBy: { botId: "asc" },
                  },
                },
              });
              if (!existing) throw new IsolationError();
              await lockActivePluginChild(tx, existing, context.actor);
              const nextAllowServerGuidance =
                input.allowServerGuidance ?? existing.allowServerGuidance;
              if (nextAllowServerGuidance && input.approvedGuidanceHash === null) {
                throw new ORPCError("BAD_REQUEST", {
                  message:
                    "approvedGuidanceHash cannot be cleared while server guidance is enabled",
                });
              }
              const nextApprovedGuidanceHash = !nextAllowServerGuidance
                ? null
                : (input.approvedGuidanceHash ?? existing.approvedGuidanceHash);
              if (nextAllowServerGuidance && !nextApprovedGuidanceHash) {
                throw new ORPCError("BAD_REQUEST", {
                  message:
                    "Refresh tools from the server before enabling server instructions & workflows",
                });
              }
              const existingBotScope = existing.botScope === "selected" ? "selected" : "all";
              const nextBotScope = input.botScope ?? existingBotScope;
              const existingBotIds = (existing.assignments ?? []).map((a) => a.botId).sort();
              let nextBotIds = existingBotIds;
              const botScopeInputProvided =
                input.botScope !== undefined || input.botIds !== undefined;
              if (botScopeInputProvided) {
                if (nextBotScope === "all") {
                  nextBotIds = [];
                } else {
                  const requestedIds = [...new Set(input.botIds ?? existingBotIds)].sort();
                  if (requestedIds.length > 0) {
                    const ownedBots = await tx.bot.findMany({
                      where: {
                        id: { in: requestedIds },
                        spaceId: context.actor.spaceId,
                        userId: context.actor.userId,
                        archivedAt: null,
                      },
                      select: { id: true },
                    });
                    if (ownedBots.length !== requestedIds.length) {
                      throw new ORPCError("BAD_REQUEST", {
                        message: "One or more selected Bots are not available in this space.",
                      });
                    }
                  }
                  nextBotIds = requestedIds;
                }
              }
              const updated = await tx.mcpServer.updateMany({
                where: {
                  id: existing.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  revision: input.revision,
                },
                data: {
                  allowAllTools: input.allowAllTools,
                  allowedTools: [...new Set(input.allowedTools)],
                  ...(input.verbatimResults === undefined
                    ? {}
                    : { verbatimResults: input.verbatimResults }),
                  allowServerGuidance: nextAllowServerGuidance,
                  approvedGuidanceHash: nextApprovedGuidanceHash,
                  ...(nextAllowServerGuidance && input.approvedGuidanceHash
                    ? { observedGuidanceHash: input.approvedGuidanceHash }
                    : !nextAllowServerGuidance
                      ? { observedGuidanceHash: null }
                      : {}),
                  ...(botScopeInputProvided ? { botScope: nextBotScope } : {}),
                  ...nextT3ToolPolicy(existing),
                },
              });
              if (updated.count !== 1)
                throw new ORPCError("CONFLICT", {
                  message: "MCP server changed; reload its tool settings",
                });
              if (botScopeInputProvided) {
                await tx.botMcpServer.deleteMany({
                  where: {
                    serverId: existing.id,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                  },
                });
                if (nextBotScope === "selected" && nextBotIds.length > 0) {
                  await tx.botMcpServer.createMany({
                    data: nextBotIds.map((botId) => ({
                      spaceId: context.actor.spaceId,
                      userId: context.actor.userId,
                      serverId: existing.id,
                      botId,
                    })),
                  });
                }
              }
              const row = await tx.mcpServer.findFirstOrThrow({
                where: {
                  id: existing.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
                include: {
                  assignments: {
                    where: { bot: { archivedAt: null } },
                    select: { botId: true },
                    orderBy: { botId: "asc" },
                  },
                },
              });
              const seqs = await reconcileMcpServerApprovals(tx, context.actor, {
                serverId: row.id,
                enabled: row.enabled,
                hasTools: hasMcpTools(row),
                botScope: row.botScope === "selected" ? "selected" : "all",
                allowedBotIds: row.assignments.map((assignment) => assignment.botId),
              });
              const before = new Set(mcpToolNames(existing.allowedTools));
              const after = new Set(mcpToolNames(row.allowedTools));
              const botScopeChanged =
                existingBotScope !== nextBotScope ||
                existingBotIds.length !== nextBotIds.length ||
                existingBotIds.some((id, index) => id !== nextBotIds[index]);
              const policyChanged =
                existing.allowAllTools !== row.allowAllTools ||
                existing.allowServerGuidance !== row.allowServerGuidance ||
                existing.approvedGuidanceHash !== row.approvedGuidanceHash ||
                botScopeChanged ||
                (!row.allowAllTools &&
                  (before.size !== after.size || [...before].some((name) => !after.has(name))));
              return {
                row,
                seqs,
                policyChange: policyChanged
                  ? {
                      allowAllTools: row.allowAllTools,
                      allowlistCount: row.allowAllTools ? null : after.size,
                    }
                  : null,
              };
            },
            { isolationLevel: "Serializable" },
          ),
        );
        if (policyChange)
          await recordMcpToolPolicyAudit(
            deps.prisma,
            context.actor,
            { serverId: row.id, ...policyChange },
            row.updatedAt,
          );
        for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
        return mcpServerDto(row, await mcpOAuth.statusFor(row, context.actor));
      }),
      update: authed.mcp.servers.update.handler(async ({ context, input }) => {
        const connection = "connection" in input ? input.connection : undefined;
        const stdio =
          "config" in input && input.config.transport === "stdio" ? input.config : undefined;
        const expectedRevision =
          connection?.revision ?? ("config" in input ? input.revision : undefined);
        const clearAllStdioCredentials =
          stdio?.clearCredential === true && stdio.oauthClient === null;
        const editsStdioCredentials = Boolean(
          stdio &&
            (stdio.clearCredential ||
              stdio.oauthClient !== undefined ||
              stdio.env !== undefined ||
              stdio.files !== undefined ||
              stdio.secret !== undefined),
        );
        if (stdio) assertMcpStdioOwner(context.actor);
        const credentialActor = {
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
        };
        const patchHeaders = Object.keys(connection?.headerUpdates ?? {}).length > 0;
        const assertAuthorized = async () => {
          context.signal?.throwIfAborted();
          if (context.stillAuthorized && !(await context.stillAuthorized()))
            throw new ORPCError("UNAUTHORIZED");
        };
        if (connection) await assertAuthorized();
        for (let attempt = 0; attempt < (connection ? 1 : 5); attempt++) {
          const {
            existing,
            existingSecret,
            nextArgs,
            replaceCredentials,
            endpointChanged,
            disableOnly,
            disableAndClear,
          } = await deps.prisma.$transaction(async (tx) => {
            if (connection) await lockActiveMembership(tx, context.actor, context.sessionId);
            const existing = await tx.mcpServer.findFirst({
              where: {
                id: input.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
            });
            if (!existing) throw new IsolationError();
            const existingIsBuiltinFeishu = isBuiltinFeishuMcpServer(existing);
            if (existingIsBuiltinFeishu) {
              assertMcpStdioOwner(context.actor);
              const allowedBuiltinToggle =
                stdio !== undefined &&
                !editsStdioCredentials &&
                stdio.command.trim() === BUILTIN_FEISHU_MCP_COMMAND &&
                (stdio.args === undefined || stdio.args.length === 0);
              if (!allowedBuiltinToggle) {
                throw new ORPCError("BAD_REQUEST", {
                  message:
                    "Built-in Feishu MCP credentials and command are managed from Feishu / Lark messaging settings.",
                });
              }
              if (stdio.enabled && !existing.secretId) {
                throw new ORPCError("BAD_REQUEST", {
                  message:
                    "Re-enable built-in Feishu MCP from the Feishu integration panel after connecting Feishu messaging.",
                });
              }
            }
            if (existing.transport === "stdio" && "config" in input)
              assertMcpStdioOwner(context.actor);
            if (stdio && existing.installId)
              throw new ORPCError("BAD_REQUEST", {
                message: "Plugin MCP servers require a remote endpoint",
              });
            const previousArgs = Array.isArray(existing.args) ? existing.args.map(String) : [];
            const sameCommand = Boolean(
              stdio &&
                existing.transport === "stdio" &&
                existing.command?.trim() === stdio.command.trim(),
            );
            const nextArgs = stdio?.args ?? (sameCommand ? previousArgs : []);
            const endpointChanged =
              "config" in input &&
              !sameMcpEndpoint(
                existing.endpoint,
                "endpoint" in input.config ? input.config.endpoint : null,
              );
            const replaceCredentials =
              (existing.transport === "stdio") !== Boolean(stdio) ||
              Boolean(
                stdio &&
                  (!sameCommand || JSON.stringify(nextArgs) !== JSON.stringify(previousArgs)),
              );
            if (
              "config" in input &&
              expectedRevision === undefined &&
              (replaceCredentials || editsStdioCredentials || (stdio?.enabled && !existing.enabled))
            ) {
              throw new ORPCError("BAD_REQUEST", {
                message: "Reload the MCP server before changing its connection settings.",
              });
            }
            const deactivating = Boolean(
              stdio &&
                !stdio.enabled &&
                !replaceCredentials &&
                (stdio.oauthClient === undefined || clearAllStdioCredentials) &&
                (stdio.clearCredential ||
                  (stdio.files === undefined &&
                    stdio.env === undefined &&
                    stdio.secret === undefined)),
            );
            const disableOnly = deactivating && !stdio?.clearCredential;
            const disableAndClear = deactivating && stdio?.clearCredential === true;
            if (
              !existingIsBuiltinFeishu &&
              stdio &&
              (stdio.enabled ||
                replaceCredentials ||
                stdio.oauthClient ||
                (!stdio.clearCredential &&
                  (Object.keys(stdio.env ?? {}).length ||
                    Object.keys(stdio.files ?? {}).length ||
                    stdio.secret)))
            ) {
              assertMcpStdioCommand(stdio.command, deps.env);
            }
            await lockActivePluginChild(tx, existing, context.actor);
            if (expectedRevision !== undefined && existing.revision !== expectedRevision)
              throw new ORPCError("CONFLICT", {
                message: "MCP server changed; reload its connection settings",
              });
            if (connection && existing.transport === "stdio")
              throw new ORPCError("BAD_REQUEST", {
                message: "A remote MCP server is required",
              });
            const existingSecret =
              existing.secretId && (!connection || patchHeaders)
                ? await tx.secret.findFirst({
                    where: {
                      id: existing.secretId,
                      spaceId: context.actor.spaceId,
                      userId: context.actor.userId,
                    },
                  })
                : null;
            return {
              existing,
              existingSecret,
              nextArgs,
              replaceCredentials,
              endpointChanged,
              disableOnly,
              disableAndClear,
            };
          });
          let existingMaterial: McpSecretMaterial = {};
          let clearFailure: "unavailable" | "unreadable" | undefined;
          const remoteEndpointMoved = existing.transport !== "stdio" && endpointChanged;
          const clearsRemoteCredentials =
            "config" in input && input.config.clearCredential === true;
          const editsRemoteCredentials =
            "secret" in input ||
            ("config" in input &&
              input.config.transport !== "stdio" &&
              (Boolean(input.config.secret?.trim()) || input.config.headers !== undefined));
          const requireStoredMaterial =
            (connection && patchHeaders) ||
            (existing.transport !== "stdio" &&
              !clearsRemoteCredentials &&
              (remoteEndpointMoved || editsRemoteCredentials)) ||
            (existing.transport === "stdio" &&
              !disableOnly &&
              !replaceCredentials &&
              !clearAllStdioCredentials);
          const credentialReadFailed = (failure: "unavailable" | "unreadable") => {
            if (disableAndClear) clearFailure = failure;
            else if (requireStoredMaterial)
              throw new ORPCError("SERVICE_UNAVAILABLE", {
                message:
                  stdio && failure === "unreadable"
                    ? "Stored MCP credentials are missing or unreadable. Remove and add the server again to replace its credentials."
                    : "Stored MCP credentials are unavailable. Retry this setting.",
              });
          };
          if (existing.secretId && !existingSecret && !clearAllStdioCredentials)
            credentialReadFailed("unreadable");
          if (
            existingSecret &&
            !disableOnly &&
            (!replaceCredentials || remoteEndpointMoved) &&
            !clearAllStdioCredentials
          ) {
            let plaintext: string | undefined;
            try {
              plaintext = await deps.secrets.load(existingSecret.ciphertext, existingSecret.id);
            } catch (error) {
              credentialReadFailed(
                error instanceof SecretStoreUnavailableError ? "unavailable" : "unreadable",
              );
            }
            if (plaintext !== undefined) {
              try {
                if (connection) existingMaterial = parseMcpConnectionMaterial(plaintext);
                else if (existing.transport === "stdio")
                  existingMaterial = parseMcpStdioMaterial(plaintext);
                else existingMaterial = parseMcpRemoteMaterial(plaintext);
              } catch {
                // Misformatted plaintext cannot follow a move. A failed load
                // above remains a storage failure, even on a move.
                if (!remoteEndpointMoved) credentialReadFailed("unreadable");
              }
            }
          }
          const config: McpServerUpdateConfigInput =
            "config" in input
              ? input.config
              : {
                  slug: existing.slug,
                  name: existing.name,
                  description: existing.description,
                  enabled: connection?.enabled ?? existing.enabled,
                  verbatimResults: existing.verbatimResults,
                  transport: existing.transport as "streamable_http" | "sse",
                  endpoint: existing.endpoint!,
                  ...("secret" in input ? { secret: input.secret } : {}),
                };
          if (!("config" in input) && existing.transport === "stdio") {
            throw new ORPCError("BAD_REQUEST", { message: "A remote MCP server is required" });
          }
          const nextEndpoint = "endpoint" in config ? config.endpoint : null;
          if (endpointChanged) {
            await assertMcpRemoteEndpoint(nextEndpoint, context.actor, deps);
          }
          let update: McpMaterialUpdate;
          if (
            disableOnly ||
            clearFailure ||
            (stdio && !replaceCredentials && !editsStdioCredentials)
          ) {
            update = { action: "keep" };
          } else if (connection) {
            try {
              update = buildMcpConnectionMaterial(existingMaterial, connection.headerUpdates);
            } catch {
              throw new ORPCError("BAD_REQUEST", { message: "Invalid MCP connection headers" });
            }
          } else {
            update = buildMcpUpdateMaterial(existingMaterial, config, {
              replaceCredentials: replaceCredentials || endpointChanged,
            });
          }
          const nextMaterial = update.action === "store" ? update.material : existingMaterial;
          const writeRevision = expectedRevision ?? (stdio ? existing.revision : undefined);
          if (stdio && !disableOnly && !disableAndClear)
            await assertMcpStdioMaterial(
              { ...nextMaterial, args: nextArgs },
              deps,
              replaceCredentials ? undefined : existingMaterial.oauthClient,
            );
          if (connection) await assertAuthorized();
          const hasPreparedMaterial =
            update.action === "store" && Object.keys(update.material).length > 0;
          const reservation =
            hasPreparedMaterial && existing.installId
              ? await mcpOAuth.reservePluginCredential(existing.installId, credentialActor)
              : undefined;
          let retired: string | undefined;
          try {
            const stored =
              update.action === "store" && Object.keys(update.material).length > 0
                ? await deps.secrets
                    .put(
                      JSON.stringify(update.material),
                      computerContext(context.actor, "mcp", "mcp.update"),
                      reservation
                        ? { recordId: reservation.id, recoveryRef: reservation.recoveryRef }
                        : undefined,
                    )
                    .catch((error: unknown) => {
                      if (!disableAndClear) throw error;
                      clearFailure = "unavailable";
                      return null;
                    })
                : null;
            const clearing =
              !clearFailure &&
              update.action === "store" &&
              Object.keys(update.material).length === 0;
            const row = await persistPreparedSecret(
              deps.prisma,
              deps.secrets,
              stored ?? undefined,
              async () => {
                if (reservation && stored && existing.installId) {
                  if (stored.id !== reservation.id)
                    throw new ORPCError("CONFLICT", {
                      message: "Could not prepare MCP credentials. Reload this setting.",
                    });
                  await mcpOAuth.resolvePluginCredential(
                    existing.installId,
                    credentialActor,
                    stored,
                  );
                }
                if (connection) await assertAuthorized();
                return deps.prisma.$transaction(async (tx) => {
                  if (connection) await lockActiveMembership(tx, context.actor, context.sessionId);
                  const parent = await lockActivePluginChild(tx, existing, context.actor);
                  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${input.id}))`;
                  const current = await tx.mcpServer.findFirst({
                    where: {
                      id: input.id,
                      spaceId: context.actor.spaceId,
                      userId: context.actor.userId,
                    },
                  });
                  if (!current) throw new IsolationError();
                  if (
                    current.revision !== existing.revision ||
                    current.secretId !== existing.secretId ||
                    current.endpoint !== existing.endpoint
                  )
                    return null;
                  if (current.secretId)
                    await tx.$queryRaw`SELECT id FROM secrets WHERE id = ${current.secretId} FOR UPDATE`;
                  const secret = current.secretId
                    ? await tx.secret.findFirst({
                        where: {
                          id: current.secretId,
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                        },
                      })
                    : null;
                  if (
                    (!connection || patchHeaders) &&
                    secret?.ciphertext !== existingSecret?.ciphertext
                  )
                    return null;
                  if (stored) {
                    await tx.secret.create({
                      data: {
                        id: stored.id,
                        userId: context.actor.userId,
                        spaceId: context.actor.spaceId,
                        kind: "mcp",
                        ciphertext: stored.ciphertext,
                      },
                    });
                  }
                  const updated = await tx.mcpServer
                    .update({
                      where: {
                        id: existing.id,
                        ...(writeRevision === undefined ? {} : { revision: writeRevision }),
                      },
                      data: {
                        ...(clearFailure
                          ? {}
                          : connection
                            ? {
                                ...(patchHeaders && update.action === "store"
                                  ? {
                                      headers: Object.fromEntries(
                                        Object.keys(update.material.headers ?? {}).map((key) => [
                                          key,
                                          true,
                                        ]),
                                      ) as Prisma.InputJsonValue,
                                    }
                                  : {}),
                              }
                            : {
                                slug: config.slug,
                                name: config.name,
                                description: config.description,
                                transport: config.transport,
                                endpoint: nextEndpoint,
                                command: "command" in config ? config.command : null,
                                args: nextArgs as Prisma.InputJsonValue,
                                env: (disableOnly
                                  ? current.env
                                  : stdio
                                    ? Object.fromEntries(
                                        Object.keys(nextMaterial.env ?? {}).map((key) => [
                                          key,
                                          true,
                                        ]),
                                      )
                                    : {}) as Prisma.InputJsonValue,
                                headers: (config.transport === "stdio"
                                  ? {}
                                  : update.action === "store" || config.headers !== undefined
                                    ? Object.fromEntries(
                                        Object.keys(nextMaterial.headers ?? {}).map((key) => [
                                          key,
                                          true,
                                        ]),
                                      )
                                    : current.headers) as Prisma.InputJsonValue,
                              }),
                        enabled: config.enabled,
                        ...(replaceCredentials ||
                        endpointChanged ||
                        (clearAllStdioCredentials && Boolean(existing.secretId)) ||
                        (update.action === "store" &&
                          secretMaterialChanged(existingMaterial, nextMaterial))
                          ? {
                              allowServerGuidance: false,
                              approvedGuidanceHash: null,
                              observedGuidanceHash: null,
                            }
                          : {}),
                        ...(replaceCredentials ? { allowAllTools: false, allowedTools: [] } : {}),
                        ...(clearFailure || config.verbatimResults === undefined
                          ? {}
                          : { verbatimResults: config.verbatimResults }),
                        revision: { increment: 1 },
                        ...(stored ? { secretId: stored.id } : clearing ? { secretId: null } : {}),
                      },
                      include: {
                        assignments: {
                          where: { bot: { archivedAt: null } },
                          select: { botId: true },
                          orderBy: { botId: "asc" },
                        },
                      },
                    })
                    .catch((error: unknown) => {
                      if (
                        writeRevision !== undefined &&
                        error instanceof Prisma.PrismaClientKnownRequestError &&
                        error.code === "P2025"
                      ) {
                        throw new ORPCError("CONFLICT", {
                          message: "MCP server changed; reload its connection settings",
                        });
                      }
                      throw error;
                    });
                  if (parent?.kind === "plugin" && parent.clientNonce !== null) {
                    const entries = readPluginCleanupRefs(parent.cleanupRefs).filter(
                      (entry) => entry.id !== reservation?.id,
                    );
                    if ((stored || clearing) && secret && secret.id !== stored?.id) {
                      retired = secret.id;
                      if (!entries.some((entry) => entry.id === secret.id))
                        entries.push({ id: secret.id, ref: secret.ciphertext });
                    }
                    await tx.capabilityInstall.update({
                      where: { id: parent.id },
                      data: { cleanupRefs: entries as Prisma.InputJsonArray },
                    });
                  } else if ((stored || clearing) && existing.secretId)
                    await tx.secret.deleteMany({
                      where: {
                        id: existing.secretId,
                        spaceId: context.actor.spaceId,
                        userId: context.actor.userId,
                      },
                    });
                  if (endpointChanged)
                    await tx.mcpOAuthSession.deleteMany({
                      where: {
                        serverId: current.id,
                        spaceId: context.actor.spaceId,
                        userId: context.actor.userId,
                      },
                    });
                  let seqs: Awaited<ReturnType<typeof dismissMcpServerApprovals>> = [];
                  if (replaceCredentials) {
                    seqs = await dismissMcpServerApprovals(
                      onboardingDeps,
                      context.actor,
                      updated.id,
                      tx,
                    );
                  } else if (current.enabled !== updated.enabled) {
                    const allowedAssignments =
                      updated.botScope === "selected"
                        ? await tx.botMcpServer.findMany({
                            where: {
                              serverId: updated.id,
                              spaceId: context.actor.spaceId,
                              userId: context.actor.userId,
                              bot: { archivedAt: null },
                            },
                            select: { botId: true },
                          })
                        : [];
                    seqs = await reconcileMcpServerApprovals(tx, context.actor, {
                      serverId: updated.id,
                      enabled: updated.enabled,
                      hasTools: hasMcpTools(updated),
                      botScope: updated.botScope === "selected" ? "selected" : "all",
                      allowedBotIds: allowedAssignments.map((assignment) => assignment.botId),
                    });
                  }
                  let credentialAction: ReturnType<typeof remoteStaticCredentialChange>;
                  if (
                    current.endpoint !== null &&
                    updated.endpoint !== null &&
                    current.secretId !== updated.secretId
                  ) {
                    if (updated.secretId === null && secret) {
                      credentialAction = "credential.deleted";
                    } else if (remoteEndpointMoved && updated.secretId !== null) {
                      credentialAction = secret ? "credential.changed" : "credential.created";
                    } else {
                      credentialAction = remoteStaticCredentialChange(
                        existingMaterial,
                        nextMaterial,
                      );
                    }
                  }
                  return { server: updated, seqs, credentialAction };
                });
              },
            );
            if (row) {
              if (row.credentialAction) {
                await recordCredentialAudit(
                  deps.prisma,
                  context.actor,
                  { type: "mcp_server", ids: [row.server.id] },
                  row.credentialAction,
                  row.server.updatedAt,
                );
              }
              for (const event of row.seqs) await deps.events.notify(event.threadId, event.seq);
              if (clearFailure)
                throw new ORPCError("SERVICE_UNAVAILABLE", {
                  message:
                    clearFailure === "unreadable"
                      ? "MCP server was disabled. Its stored credentials are missing or unreadable. Remove and add the server again to replace its credentials."
                      : "MCP server was disabled. Its credentials could not be cleared. Reload the server and try again.",
                });
              let oauthStatus: McpServer["oauthStatus"];
              if (disableOnly || disableAndClear)
                oauthStatus = row.server.secretId ? "unknown" : "none";
              else if (!connection)
                oauthStatus = await mcpOAuth.statusFor(row.server, context.actor);
              else {
                oauthStatus = row.server.secretId ? "unknown" : "none";
                if (patchHeaders && update.action === "store") {
                  try {
                    oauthStatus = mcpOAuth.statusForMaterial(update.material);
                  } catch {
                    // Saving succeeded; unreadable OAuth state is not a failed write.
                    oauthStatus = "unknown";
                  }
                }
              }
              return mcpServerDto(
                row.server,
                oauthStatus,
                stdio && !disableOnly && !disableAndClear
                  ? Boolean(nextMaterial.oauthClient)
                  : undefined,
              );
            }
          } finally {
            if (existing.installId) {
              if (reservation)
                await mcpOAuth.releasePluginCredential(
                  existing.installId,
                  credentialActor,
                  reservation.id,
                );
              if (retired)
                await mcpOAuth.releasePluginCredential(
                  existing.installId,
                  credentialActor,
                  retired,
                );
            }
          }
        }
        throw new ORPCError("CONFLICT", { message: "MCP credentials changed; retry" });
      }),
      remove: authed.mcp.servers.remove.handler(async ({ context, input }) => {
        const { spaceId, userId } = context.actor;
        const where = { id: input.id, spaceId, userId };
        const server = await deps.prisma.mcpServer.findFirst({
          where,
          select: { installId: true },
        });
        if (!server) throw new IsolationError();
        if (server.installId) {
          const parent = await deps.prisma.capabilityInstall.findFirst({
            where: { id: server.installId, kind: "plugin", clientNonce: { not: null } },
            select: { id: true },
          });
          if (parent)
            throw new ORPCError("BAD_REQUEST", {
              message: "Uninstall the plugin to remove its servers.",
            });
        }
        // Assignments cascade; the encrypted credential must go with the server.
        // Cards are closed first, including ones that were never assigned.
        const { seqs, deletedCredential } = await deps.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${input.id}))`;
          const seqs = await dismissMcpServerApprovals(onboardingDeps, context.actor, input.id, tx);
          const { secretId } = await tx.mcpServer.delete({
            where,
            select: { secretId: true },
          });
          const deleted = secretId
            ? await tx.secret.deleteMany({ where: { id: secretId, spaceId, userId } })
            : null;
          return { seqs, deletedCredential: deleted?.count === 1 };
        });
        if (deletedCredential)
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "mcp_server", ids: [input.id] },
            "credential.deleted",
            new Date(),
          );
        for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
        return { ok: true as const };
      }),
    },
    assignments: {
      // Compatibility reads project the one server policy; no Bot assignment is persisted.
      all: authed.mcp.assignments.all.handler(async ({ context }) => {
        const [bots, servers] = await Promise.all([
          deps.prisma.bot.findMany({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          }),
          deps.prisma.mcpServer.findMany({
            where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
            include: { assignments: { select: { botId: true } } },
            orderBy: { createdAt: "asc" },
          }),
        ]);
        return bots.flatMap((bot) =>
          servers
            .filter(hasMcpTools)
            .filter(
              (server) =>
                server.botScope !== "selected" ||
                (server.assignments ?? []).some((assignment) => assignment.botId === bot.id),
            )
            .map((server) => sharedMcpAssignmentDto(server, bot.id)),
        );
      }),
      list: authed.mcp.assignments.list.handler(async ({ context, input }) => {
        const bot = await deps.prisma.bot.findFirst({
          where: {
            id: input.botId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
          select: { id: true },
        });
        if (!bot) throw new IsolationError();
        const servers = await deps.prisma.mcpServer.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
          include: { assignments: { select: { botId: true } } },
          orderBy: { createdAt: "asc" },
        });
        return servers
          .filter(hasMcpTools)
          .filter(
            (server) =>
              server.botScope !== "selected" ||
              (server.assignments ?? []).some((assignment) => assignment.botId === bot.id),
          )
          .map((server) => sharedMcpAssignmentDto(server, bot.id));
      }),
      approve: authed.mcp.assignments.approve.handler(async ({ context, input }) => {
        if (input.revision === undefined)
          throw new ORPCError("CONFLICT", {
            message: "Open shared MCP server settings to confirm its current tools",
          });
        const row = await resolveMcpApprovalCards(
          onboardingDeps,
          context.actor,
          {
            botId: input.botId,
            serverId: input.serverId,
            status: "connected",
            threadId: input.threadId,
            serverRevision: input.revision,
          },
          async (tx, decision) => {
            if (!decision.assign)
              throw new ORPCError("CONFLICT", {
                message: "MCP approval is no longer current; open its shared settings",
              });
            const [bot, server] = await Promise.all([
              tx.bot.findFirst({
                where: {
                  id: input.botId,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
                select: { id: true },
              }),
              tx.mcpServer.findFirst({
                where: {
                  id: input.serverId,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                  enabled: true,
                },
                include: {
                  assignments: { where: { botId: input.botId }, select: { botId: true } },
                },
              }),
            ]);
            if (!bot || !server) throw new IsolationError();
            if (
              server.botScope === "selected" &&
              !(server.assignments ?? []).some((assignment) => assignment.botId === input.botId)
            ) {
              throw new ORPCError("FORBIDDEN", {
                message: "This MCP server is restricted to other Bots in this space.",
              });
            }
            if (server.revision !== input.revision)
              throw new ORPCError("CONFLICT", {
                message: "MCP server changed; open its shared settings",
              });
            // An old card must never widen an already configured shared allowlist.
            if (hasMcpTools(server)) return { value: server, sharedPolicyChanged: false };
            const value = await tx.mcpServer.update({
              where: { id: server.id, revision: server.revision },
              data: { allowAllTools: true, allowedTools: [], ...nextT3ToolPolicy(server) },
            });
            return { value, sharedPolicyChanged: true };
          },
          async (tx) => {
            const server = await tx.mcpServer.findFirst({
              where: {
                id: input.serverId,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
            });
            if (server) await lockActivePluginChild(tx, server, context.actor);
          },
        );
        if (!row) throw new IsolationError();
        return sharedMcpAssignmentDto(row, input.botId);
      }),
      dismiss: authed.mcp.assignments.dismiss.handler(async ({ context, input }) => {
        // A stale card dismissal never revokes an enabled shared server.
        await resolveMcpApprovalCards(onboardingDeps, context.actor, {
          botId: input.botId,
          serverId: input.serverId,
          status: "dismissed",
          threadId: input.threadId,
        });
        return { ok: true as const };
      }),
      replace: authed.mcp.assignments.replace.handler(async () => {
        // A stale per-Bot snapshot cannot safely replace a shared server policy.
        throw new ORPCError("BAD_REQUEST", { message: "Use shared MCP server tool settings" });
      }),
    },
    oauth: {
      begin: authed.mcp.oauth.begin.handler(async ({ context, input }) => {
        try {
          const expectedRedirect = new URL("/mcp/oauth/callback", deps.env.webOrigin).toString();
          if (
            "redirectUri" in input &&
            new URL(input.redirectUri).toString() !== expectedRedirect
          ) {
            throw new Error("MCP OAuth redirect URI is not allowed");
          }
          return await mcpOAuth.begin({
            ...input,
            redirectUri: expectedRedirect,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          });
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Could not start MCP OAuth",
            ...(needsMcpOAuthClient(error) ? { data: { code: MCP_OAUTH_CLIENT_REQUIRED } } : {}),
          });
        }
      }),
      cancel: authed.mcp.oauth.cancel.handler(async ({ context, input }) => {
        await mcpOAuth.cancel({
          sessionId: input.sessionId,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        return { ok: true as const };
      }),
      complete: authed.mcp.oauth.complete.handler(async ({ context, input }) => {
        try {
          const completed = await mcpOAuth.complete({
            ...input,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          });
          if (completed)
            await recordCredentialAudit(
              deps.prisma,
              context.actor,
              { type: "mcp_oauth", ids: [completed.serverId] },
              completed.action,
              new Date(),
            );
          return { ok: true as const };
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Could not complete MCP OAuth",
          });
        }
      }),
      disconnect: authed.mcp.oauth.disconnect.handler(async ({ context, input }) => {
        const removed = await mcpOAuth.disconnect({
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if (removed)
          await recordCredentialAudit(
            deps.prisma,
            context.actor,
            { type: "mcp_oauth", ids: [input.serverId] },
            "credential.deleted",
            new Date(),
          );
        return { ok: true as const };
      }),
    },
  };
}

export function createConnectionRoutes({
  deps,
  onboardingDeps,
  procedures: { authed },
}: RouterBindings) {
  return {
    integrationSetup: {
      get: authed.integrationSetup.get.handler(async ({ context }) => {
        const canConfigure = context.actor.isDeploymentOwner;
        const providers = canConfigure
          ? await Promise.all(
              IntegrationProviderIdSchema.options.map(async (id) => ({
                id,
                configured: deps.integrationSettings
                  ? await deps.integrationSettings.configured(id)
                  : Boolean(deps.connectors.managed(id)),
              })),
            )
          : [];
        return {
          canConfigure,
          needsSetup: canConfigure && !providers.some((provider) => provider.configured),
          webUrl: new URL("/integrations/setup", deps.env.webOrigin).toString(),
          providers,
        };
      }),
      save: authed.integrationSetup.save.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.integrationSettings) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          await deps.integrationSettings.save(
            input,
            connectionContext(context.actor, "integrationSetup.save", context.signal),
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", {
            message: "Could not verify or save these credentials",
          });
        }
        return { ok: true as const };
      }),
    },
    nativeConnectors: {
      slackWebhookStatus: authed.nativeConnectors.slackWebhookStatus.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .status(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.slackWebhookStatus",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      saveSlackWebhook: authed.nativeConnectors.saveSlackWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .save(
              input,
              connectionContext(context.actor, "nativeConnectors.saveSlackWebhook", context.signal),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      disableSlackWebhook: authed.nativeConnectors.disableSlackWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.slackEventHooks
            .disable(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.disableSlackWebhook",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      notionWebhookStatus: authed.nativeConnectors.notionWebhookStatus.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .status(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.notionWebhookStatus",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      beginNotionWebhookSetup: authed.nativeConnectors.beginNotionWebhookSetup.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .begin(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.beginNotionWebhookSetup",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      revealNotionWebhookToken: authed.nativeConnectors.revealNotionWebhookToken.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .reveal(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.revealNotionWebhookToken",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      confirmNotionWebhookSetup: authed.nativeConnectors.confirmNotionWebhookSetup.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .confirm(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.confirmNotionWebhookSetup",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      disableNotionWebhook: authed.nativeConnectors.disableNotionWebhook.handler(
        async ({ context, input }) => {
          if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          return deps.nativeConnectors.eventHooks
            .disable(
              input,
              connectionContext(
                context.actor,
                "nativeConnectors.disableNotionWebhook",
                context.signal,
              ),
              true,
            )
            .catch(rethrowNativeRoutineError);
        },
      ),
      status: authed.nativeConnectors.status.handler(async ({ context }) => {
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        return {
          canConfigure: context.actor.isDeploymentOwner ?? false,
          callbackUri: deps.nativeConnectors.configurations.callbackUri,
          configurations: await deps.nativeConnectors.configurations.statuses(
            context.actor.spaceId,
          ),
        };
      }),
      configuration: authed.nativeConnectors.configuration.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.configurations.configuration(
            input.id,
            true,
            context.actor.spaceId,
          );
        } catch {
          throw new ORPCError("NOT_FOUND");
        }
      }),
      save: authed.nativeConnectors.save.handler(async ({ context, input }) => {
        if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.configurations.save(
            input,
            connectionContext(context.actor, "nativeConnectors.save", context.signal),
            true,
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", {
            message:
              "Could not save this application configuration. Check the fields and current revision.",
          });
        }
      }),
      githubRepositories: authed.nativeConnectors.githubRepositories.handler(
        async ({ context, input }) => {
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          try {
            return await deps.nativeConnectors.oauth.githubRepositories(
              input.connectionId,
              connectionContext(
                context.actor,
                "nativeConnectors.githubRepositories",
                context.signal,
              ),
            );
          } catch {
            throw new ORPCError("BAD_REQUEST", {
              message: "Could not verify GitHub repository access.",
            });
          }
        },
      ),
      selectGithubRepository: authed.nativeConnectors.selectGithubRepository.handler(
        async ({ context, input }) => {
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          try {
            const result = await deps.nativeConnectors.oauth.githubRepositories(
              input.connectionId,
              connectionContext(
                context.actor,
                "nativeConnectors.selectGithubRepository",
                context.signal,
              ),
              input.repositoryId,
            );
            if (!result) throw new Error("Repository selection unavailable");
            return result;
          } catch {
            throw new ORPCError("BAD_REQUEST", {
              message: "Could not select this GitHub repository. Refresh access and try again.",
            });
          }
        },
      ),
      begin: authed.nativeConnectors.begin.handler(async ({ context, input }) => {
        if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
        try {
          return await deps.nativeConnectors.connect(
            input,
            connectionContext(context.actor, "nativeConnectors.begin", context.signal),
          );
        } catch (error) {
          throw new ORPCError("BAD_REQUEST", {
            message:
              error instanceof Error
                ? sanitizeComposioError(error)
                : "Could not begin this connection.",
          });
        }
      }),
    },
    connections: {
      catalog: authed.connections.catalog.handler(async ({ context, input }) => {
        const adapterContext = connectionContext(
          context.actor,
          "connections.catalog",
          context.signal,
        );
        const providers = input.connectorId
          ? [deps.connectors.managed(input.connectorId)].filter(
              (provider): provider is NonNullable<typeof provider> => Boolean(provider),
            )
          : deps.connectors.managedProviders();
        const catalogs = await Promise.all(
          providers.map(async (provider): Promise<ConnectorCatalogItem[]> => {
            try {
              const items = await provider.catalog(adapterContext, input.query);
              const nowConnected = items.filter((item) => item.connected).map((item) => item.slug);
              if (nowConnected.length > 0 && provider.describe().id !== "native") {
                await reconcilePendingConnections(
                  deps.prisma,
                  context.actor,
                  provider.describe().id,
                  nowConnected,
                ).catch((error) => {
                  getLogger().error(
                    `${provider.describe().id} pending-connection reconciliation failed`,
                    error,
                  );
                });
              }
              return items;
            } catch {
              return [];
            }
          }),
        );
        return catalogs.flat();
      }),
      list: authed.connections.list.handler(async ({ context }) => {
        await deps.nativeConnectors?.oauth.expireSessions(
          connectionContext(context.actor, "connections.list", context.signal),
        );
        const rows = await deps.prisma.connection.findMany({
          where: { spaceId: context.actor.spaceId, userId: context.actor.userId },
        });
        return rows.map((row) => ({
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      begin: authed.connections.begin.handler(async ({ context, input }) => {
        if (input.connectorId === "native")
          throw new ORPCError("BAD_REQUEST", {
            message: "Choose the native application's connection source first.",
          });
        const authRevision = randomUUID();
        const metadata = { authRevision, ...(input.reuseAppGrant && { chatAppGrant: true }) };
        const connector =
          deps.integrationSettings &&
          (input.connectorId === "composio" || input.connectorId === "pipedream")
            ? await deps.integrationSettings.resolve(input.connectorId)
            : deps.connectors.managed(input.connectorId);
        if (!connector) {
          throw new ORPCError("BAD_REQUEST", {
            message: `Connector ${input.connectorId} is not configured`,
          });
        }
        // Share the revoke scope lock so a slug-wide remote delete cannot miss a
        // row that is inserted after SELECT FOR UPDATE and before remote revoke.
        const row = await deps.prisma.$transaction(async (tx) => {
          await lockProviderConnectionScope(tx, context.actor, input.connectorId, input.provider);
          const existing = await tx.connection.findMany({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: input.connectorId,
              provider:
                input.reuseAppGrant && !input.connectionId
                  ? { equals: input.provider, mode: "insensitive" }
                  : input.provider,
            },
            select: { id: true, status: true, metadata: true },
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          });
          const target = input.connectionId
            ? existing.find((entry) => entry.id === input.connectionId)
            : undefined;
          const reusable =
            input.reuseAppGrant && !input.connectionId
              ? (existing.find((entry) => entry.status === "connected") ??
                existing.find(
                  (entry) =>
                    entry.status === "pending" &&
                    entry.metadata &&
                    typeof entry.metadata === "object" &&
                    !Array.isArray(entry.metadata) &&
                    entry.metadata.chatAppGrant === true,
                ))
              : undefined;
          if (reusable) return { id: reusable.id, reused: true };
          if (input.connectionId && !target) throw new IsolationError();
          if (target && target.status !== "error" && target.status !== "revoked") {
            throw new ORPCError("CONFLICT", {
              message: "Connection status changed; refresh and retry",
            });
          }
          // Reauthorization is a new grant. Old account references and queued work
          // must keep pointing to the original connection, even if login changes identity.
          const created = await tx.connection.create({
            data: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: input.connectorId,
              provider: input.provider,
              displayName: input.displayName,
              status: "pending",
              metadata,
            },
          });
          return { id: created.id, reused: false };
        });
        if (row.reused) {
          return { connectionId: row.id, authorizationUrl: null };
        }
        try {
          const auth = await connector.begin(
            { provider: input.provider, redirectUrl: `${deps.env.webOrigin}/app` },
            connectionContext(context.actor, "connections.begin", context.signal),
          );
          // Re-take the provider lock and only advance still-pending rows so a
          // concurrent revoke cannot be overwritten back to pending/connected.
          const applied = await deps.prisma.$transaction(async (tx) => {
            await lockProviderConnectionScope(tx, context.actor, input.connectorId, input.provider);
            const updated = await tx.connection.updateMany({
              where: {
                id: row.id,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                status: "pending",
              },
              data: {
                status: auth.authorizationUrl ? "pending" : "connected",
                providerRef: auth.state || null,
                metadata: { ...metadata, state: auth.state },
              },
            });
            return updated.count > 0;
          });
          if (!applied) {
            // Revoke won the race. Clean up without a provider-wide slug delete.
            const state = auth.state?.trim();
            const adapterContext = connectionContext(
              context.actor,
              "connections.begin",
              context.signal,
            );
            if (state && state !== input.provider) {
              // Composio browser OAuth stores an authorization-request id in
              // auth.state. Prefer canceling that pending request by id so the
              // authorization URL cannot later create an untracked remote. The
              // request id is the connected-account nanoid (INITIATED until OAuth
              // finishes). Fall back to resolving an ACTIVE account id only when
              // cancel is unavailable.
              const cancelAuthorizationRequest = (
                connector as {
                  cancelAuthorizationRequest?: (
                    requestId: string,
                    context: typeof adapterContext,
                  ) => Promise<void>;
                }
              ).cancelAuthorizationRequest;
              if (cancelAuthorizationRequest) {
                await cancelAuthorizationRequest(state, adapterContext).catch(() => undefined);
              } else {
                const resolveAccountId = (
                  connector as {
                    resolveConnectedAccountId?: (
                      userId: string,
                      slug: string,
                      currentRef: string | null | undefined,
                      excludeIds?: string[],
                      spaceId?: string,
                    ) => Promise<string | undefined>;
                  }
                ).resolveConnectedAccountId;
                let revokeRef = state;
                if (resolveAccountId) {
                  const resolved = await resolveAccountId(
                    context.actor.userId,
                    input.provider,
                    state,
                    [],
                    context.actor.spaceId,
                  ).catch(() => undefined);
                  if (!resolved) {
                    revokeRef = "";
                  } else {
                    revokeRef = resolved;
                  }
                }
                if (revokeRef) {
                  await connector.revoke(revokeRef, adapterContext).catch(() => undefined);
                }
              }
            } else if (state === input.provider) {
              // Pipedream begin only returns the app slug. Drop remotes that no
              // remaining local row still references so a lost race cannot leave
              // an orphan authorization, without wiping sibling accounts.
              const revokeUnreferenced = (
                connector as {
                  revokeUnreferencedAccounts?: (
                    slug: string,
                    keepAccountIds: string[],
                    context: ReturnType<typeof connectionContext>,
                  ) => Promise<void>;
                }
              ).revokeUnreferencedAccounts;
              if (revokeUnreferenced) {
                // Hold the provider lock across the keep-id snapshot and remote
                // cleanup so a concurrent complete cannot persist a providerRef
                // that this cleanup then deletes as unreferenced.
                await deps.prisma
                  .$transaction(
                    async (tx) => {
                      await lockProviderConnectionScope(
                        tx,
                        context.actor,
                        input.connectorId,
                        input.provider,
                      );
                      const kept = await tx.connection.findMany({
                        where: {
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                          connectorId: input.connectorId,
                          provider: input.provider,
                          status: { in: ["connected", "pending", "error"] },
                        },
                        select: { providerRef: true },
                      });
                      const { keepIds, canRevokeUnreferenced } = concreteKeepAccountIds(
                        kept.map((entry) => entry.providerRef),
                        input.provider,
                      );
                      // Skip while any sibling still lacks a concrete account id —
                      // otherwise slug-only pending refs are dropped from keepIds and
                      // revokeUnreferencedAccounts deletes that sibling's remote auth.
                      if (!canRevokeUnreferenced) return;
                      await revokeUnreferenced(input.provider, keepIds, adapterContext);
                    },
                    { timeout: 60_000 },
                  )
                  .catch(() => undefined);
              }
            }
            throw new IsolationError();
          }
          if (!auth.authorizationUrl) {
            await recordConnectionActivationAudit(deps.prisma, context.actor, [row.id], new Date());
          }
          return { connectionId: row.id, authorizationUrl: auth.authorizationUrl };
        } catch (error) {
          if (error instanceof IsolationError) throw error;
          await deps.prisma.connection.updateMany({
            where: {
              id: row.id,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              status: "pending",
            },
            data: { status: "error" },
          });
          throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
        }
      }),
      complete: authed.connections.complete.handler(async ({ context, input }) => {
        const existing = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        if (existing.connectorId === "native")
          return {
            id: existing.id,
            connectorId: existing.connectorId,
            provider: existing.provider,
            displayName: existing.displayName,
            remoteAccountId: existing.status === "connected" ? existing.providerRef : null,
            status: existing.status as "pending" | "connected" | "revoked" | "error",
            capabilities: [],
            createdAt: existing.createdAt.toISOString(),
          };
        const connector = deps.connectors.managed(existing.connectorId);
        if (!connector) {
          throw new ORPCError("BAD_REQUEST", {
            message: `Connector ${existing.connectorId} is not configured`,
          });
        }
        const prepared =
          existing.status !== "connected"
            ? await prepareManagedConnectorForTransaction(connector)
            : { provider: connector, resolveConnectedAccountId: undefined, recheck: undefined };
        const transactionConnector = prepared.provider;
        if (!transactionConnector)
          throw new ORPCError("BAD_REQUEST", { message: "Integration provider is not configured" });
        let row = existing;
        let connectedNow = false;
        if (existing.status !== "connected" && existing.status !== "error") {
          // Hold the provider lock across remote completion, account-id resolution,
          // providerRef persistence, and any overlapping revokeUnreferenced cleanup
          // so a concurrent begin-loss cleanup cannot delete the account we are about
          // to persist.
          row = await deps.prisma.$transaction(
            async (tx) => {
              await lockProviderConnectionScope(
                tx,
                context.actor,
                existing.connectorId,
                existing.provider,
              );
              const current = await tx.connection.findFirst({
                where: {
                  id: existing.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (!current) throw new IsolationError();
              if (prepared.recheck && !(await prepared.recheck(tx))) {
                throw new ORPCError("CONFLICT", {
                  message: "Integration credentials changed; retry.",
                });
              }
              if (current.status === "connected" || current.status === "error") return current;
              const settleRevokedGrant = async (revoked: NonNullable<typeof current>) => {
                if (lacksProviderAuthorization(revoked)) {
                  if (input.card) return revoked;
                  throw new IsolationError();
                }
                // Authorization URLs from a revoke-win begin can still finish
                // remotely. Cancel leftover Composio request ids / drop Pipedream
                // remotes no active local row still references before rejecting.
                const revokedContext = connectionContext(
                  context.actor,
                  "connections.complete",
                  context.signal,
                );
                const pendingRef = revoked.providerRef?.trim();
                try {
                  if (pendingRef && pendingRef !== revoked.provider) {
                    const cancelAuthorizationRequest = (
                      transactionConnector as {
                        cancelAuthorizationRequest?: (
                          requestId: string,
                          context: typeof revokedContext,
                        ) => Promise<void>;
                      }
                    ).cancelAuthorizationRequest;
                    if (cancelAuthorizationRequest) {
                      await cancelAuthorizationRequest(pendingRef, revokedContext);
                    } else {
                      const resolveAccountId = (
                        transactionConnector as {
                          resolveConnectedAccountId?: (
                            userId: string,
                            slug: string,
                            currentRef: string | null | undefined,
                            excludeIds?: string[],
                            spaceId?: string,
                          ) => Promise<string | undefined>;
                        }
                      ).resolveConnectedAccountId;
                      let revokeRef = pendingRef;
                      if (resolveAccountId) {
                        const resolved = await resolveAccountId(
                          context.actor.userId,
                          revoked.provider,
                          pendingRef,
                          [],
                          context.actor.spaceId,
                        );
                        revokeRef = resolved ?? "";
                      }
                      if (revokeRef) {
                        await transactionConnector.revoke(revokeRef, revokedContext);
                      }
                    }
                  } else {
                    const revokeUnreferenced = (
                      transactionConnector as {
                        revokeUnreferencedAccounts?: (
                          slug: string,
                          keepAccountIds: string[],
                          context: typeof revokedContext,
                        ) => Promise<void>;
                      }
                    ).revokeUnreferencedAccounts;
                    if (revokeUnreferenced) {
                      const kept = await tx.connection.findMany({
                        where: {
                          spaceId: context.actor.spaceId,
                          userId: context.actor.userId,
                          connectorId: existing.connectorId,
                          provider: existing.provider,
                          status: { in: ["connected", "pending", "error"] },
                        },
                        select: { providerRef: true },
                      });
                      const { keepIds, canRevokeUnreferenced } = concreteKeepAccountIds(
                        kept.map((entry) => entry.providerRef),
                        existing.provider,
                      );
                      if (canRevokeUnreferenced) {
                        await revokeUnreferenced(existing.provider, keepIds, revokedContext);
                      }
                    }
                  }
                } catch {
                  getLogger().error("connections.complete remote cleanup failed for revoked row", {
                    connectionId: revoked.id,
                  });
                }
                if (input.card) return revoked;
                throw new IsolationError();
              };

              if (current.status === "revoked") return settleRevokedGrant(current);
              // App-level readiness cannot vouch for an account while its own
              // provider authorization is still being created.
              if (lacksProviderAuthorization(current)) return current;

              const adapterContext = connectionContext(
                context.actor,
                "connections.complete",
                context.signal,
              );
              if (input.code) {
                const state = current.providerRef ?? current.provider;
                try {
                  await transactionConnector.complete({ state, code: input.code }, adapterContext);
                } catch (error) {
                  throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
                }
              }
              const ready = await transactionConnector.connectionReady(
                adapterContext,
                current.provider,
              );
              if (!ready) return current;

              // Browser OAuth stores a connection-request id in providerRef from
              // begin. Resolve it to the connected-account id so revoke deletes the
              // right remote authorization. Prefer an account id not already used
              // by a sibling row for the same provider.
              const resolveAccountId = prepared.resolveConnectedAccountId;
              const fallbackAccountId = (
                transactionConnector as {
                  connectedAccountId?: (
                    userId: string,
                    slug: string,
                  ) => Promise<string | undefined>;
                }
              ).connectedAccountId?.bind(transactionConnector);
              const siblingScope = {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                connectorId: existing.connectorId,
                id: { not: existing.id },
                status: { in: ["connected", "pending", "error"] },
              };
              const app = existing.provider.trim().toLowerCase();
              const matchesApp = (row: { provider: string }) =>
                row.provider.trim().toLowerCase() === app;
              let resolvedAccountId: string | undefined;
              if (resolveAccountId || fallbackAccountId) {
                const siblings = (
                  await tx.connection.findMany({
                    where: siblingScope,
                    select: { provider: true, providerRef: true, status: true },
                  })
                ).filter(matchesApp);
                // Exclude concrete account ids only. A pending sibling may still
                // store a slug or authorization-request id; passing those raw refs
                // would not match remote account ids and can let this row adopt the
                // sibling's account. If a sibling ref cannot be resolved yet, leave
                // this row pending so a later complete can re-resolve safely.
                const excludeIds: string[] = [];
                const currentRef = current.providerRef?.trim();
                const needsAccountChoice =
                  !resolveAccountId || !currentRef || currentRef.toLowerCase() === app;
                let unresolvedSibling = false;
                for (const sibling of siblings) {
                  const ref = sibling.providerRef?.trim();
                  if (!ref || ref.toLowerCase() === app) {
                    // A live sibling with only an app reference could own any candidate.
                    if (needsAccountChoice && sibling.status !== "error") unresolvedSibling = true;
                    continue;
                  }
                  if (resolveAccountId) {
                    const resolvedSiblingId = await resolveAccountId(
                      context.actor.userId,
                      existing.provider,
                      ref,
                      [],
                      context.actor.spaceId,
                    ).catch(() => undefined);
                    if (resolvedSiblingId) {
                      excludeIds.push(resolvedSiblingId);
                    } else if (sibling.status === "error") {
                      // A failed request must not block a fresh grant forever. Its
                      // own ref stays excluded; never adopt it as the new account.
                      excludeIds.push(ref);
                    } else {
                      unresolvedSibling = true;
                    }
                  } else {
                    excludeIds.push(ref);
                  }
                }
                if (unresolvedSibling) {
                  return current;
                }
                resolvedAccountId = resolveAccountId
                  ? await resolveAccountId(
                      context.actor.userId,
                      existing.provider,
                      current.providerRef,
                      excludeIds,
                      context.actor.spaceId,
                    ).catch(() => undefined)
                  : await fallbackAccountId!(context.actor.userId, existing.provider).catch(
                      () => undefined,
                    );
              }

              // An account-aware provider must identify this grant before it can
              // become usable; a slug cannot safely identify an account to revoke.
              if (resolveAccountId && !resolvedAccountId) {
                return current;
              }

              const providerRef = resolvedAccountId ?? current.providerRef;
              if (providerRef) {
                const referringRows = await tx.connection.findMany({
                  where: { ...siblingScope, providerRef },
                  select: { provider: true },
                });
                if (referringRows.some(matchesApp)) {
                  // Do not mark connected with a request-scoped or shared ref —
                  // leave pending so a later complete can re-resolve an unused id.
                  return current;
                }
              }
              // Catalog reconciliation can commit while completion awaits the provider.
              const [activated] = await tx.connection.updateManyAndReturn({
                where: { id: current.id, status: current.status },
                data: {
                  status: "connected",
                  ...(providerRef ? { providerRef } : {}),
                },
              });
              if (activated) {
                connectedNow = current.status === "pending";
                return activated;
              }
              if (providerRef) {
                // Reconciliation changes status only. Keep the exact account for later revoke.
                await tx.connection.updateMany({
                  where: { id: current.id, status: "connected" },
                  data: { providerRef },
                });
              }
              const latest = await tx.connection.findFirst({
                where: {
                  id: current.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                },
              });
              if (!latest) throw new IsolationError();
              return latest.status === "revoked" ? settleRevokedGrant(latest) : latest;
            },
            { timeout: 60_000 },
          );
        }
        if (connectedNow) {
          await recordConnectionActivationAudit(deps.prisma, context.actor, [row.id], new Date());
        }
        if (row.status === "connected" && input.card) {
          const card = await markAppConnected(
            onboardingDeps,
            context.actor,
            input.card.botId,
            row.provider,
            row.connectorId,
            input.card.messageId,
          );
          if (!card.connected) throw new ORPCError("CONFLICT");
        }
        return {
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        };
      }),
      rename: authed.connections.rename.handler(async ({ context, input }) => {
        const existing = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (!existing) throw new IsolationError();
        const row = await deps.prisma.connection.update({
          where: { id: existing.id },
          data: { displayName: input.displayName },
        });
        return {
          id: row.id,
          connectorId: row.connectorId,
          provider: row.provider,
          displayName: row.displayName,
          remoteAccountId:
            row.status === "connected" && row.providerRef && row.providerRef !== row.provider
              ? row.providerRef
              : null,
          status: row.status as "pending" | "connected" | "revoked" | "error",
          capabilities: [],
          createdAt: row.createdAt.toISOString(),
        };
      }),
      revoke: authed.connections.revoke.handler(async ({ context, input }) => {
        type Revocation =
          | { kind: "unchanged" }
          | { kind: "settled"; remoteOutcome: ConnectionRevocationRemoteOutcome }
          | {
              kind: "account";
              connectorId: string;
              connectionRef: string;
              previousStatus: string;
              revokedAt: Date;
              revokedVersion: string;
            };
        const snapshot = await deps.prisma.connection.findFirst({
          where: {
            id: input.connectionId,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
          },
        });
        if (snapshot?.connectorId === "native") {
          if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
          await deps.nativeConnectors.revoke(
            snapshot.id,
            connectionContext(context.actor, "connections.revoke", context.signal),
          );
          return { ok: true as const };
        }
        const needsProvider =
          snapshot &&
          ["connected", "pending", "error"].includes(snapshot.status) &&
          !lacksProviderAuthorization(snapshot) &&
          (!snapshot.providerRef || snapshot.providerRef === snapshot.provider) &&
          (await deps.prisma.connection.count({
            where: {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              connectorId: snapshot.connectorId,
              provider: snapshot.provider,
              id: { not: snapshot.id },
              status: { in: ["connected", "pending"] },
            },
          })) === 0;
        const configured = needsProvider
          ? deps.connectors.managed(snapshot.connectorId)
          : undefined;
        const prepared = configured
          ? await prepareManagedConnectorForTransaction(configured)
          : undefined;
        const outcome = await deps.prisma.$transaction(
          async (tx): Promise<Revocation> => {
            if (!snapshot) return { kind: "unchanged" };

            // Advisory lock covers inserts as well as existing rows. SELECT FOR UPDATE
            // alone misses a concurrent begin that inserts after the lock query.
            await lockProviderConnectionScope(
              tx,
              context.actor,
              snapshot.connectorId,
              snapshot.provider,
            );
            await tx.$queryRaw`
              SELECT id
              FROM connections
              WHERE "spaceId" = ${context.actor.spaceId}
                AND "userId" = ${context.actor.userId}
                AND "connectorId" = ${snapshot.connectorId}
                AND provider = ${snapshot.provider}
                AND status IN ('connected', 'pending', 'error')
              FOR UPDATE`;
            const row = await tx.connection.findFirst({
              where: {
                id: input.connectionId,
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
              },
            });
            if (!row) return { kind: "unchanged" };

            // A failed compensation needs the row version, including across same-tick revokes.
            const revokedAt = new Date();
            const [revoked] = await tx.$queryRaw<Array<{ version: string }>>`
              UPDATE connections
              SET status = 'revoked', "updatedAt" = ${revokedAt}
              WHERE id = ${row.id}
                AND "spaceId" = ${context.actor.spaceId}
                AND "userId" = ${context.actor.userId}
                AND status IN ('connected', 'pending', 'error')
              RETURNING xmin::text AS version`;
            // Before provider begin assigns a ref, disconnect is local. A
            // late begin result is handled by the existing begin-race cleanup.
            if (!revoked) return { kind: "unchanged" };
            if (lacksProviderAuthorization(row))
              return { kind: "settled", remoteOutcome: "not_requested" };

            const remaining = await tx.connection.count({
              where: {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                connectorId: row.connectorId,
                provider: row.provider,
                status: { in: ["connected", "pending"] },
              },
            });
            const connectionRef = row.providerRef || row.provider;
            const accountSpecific = Boolean(row.providerRef && row.providerRef !== row.provider);
            // Account-scoped refs can disconnect one remote authorization while
            // siblings remain. Slug-only legacy rows must wait until they are last,
            // or a provider-wide revoke would drop every account for that app.
            if (!accountSpecific && remaining > 0) {
              return { kind: "settled", remoteOutcome: "not_requested" };
            }

            // Slug-only remote delete is provider-wide. Run it before commit while
            // still holding the begin/revoke lock so a new authorization cannot be
            // created and then wiped by Pipedream's slug-scoped DELETE.
            if (!accountSpecific) {
              if (!needsProvider && lacksProviderAuthorization(snapshot)) {
                throw new ORPCError("CONFLICT", {
                  message: "Connection status changed; refresh and retry",
                });
              }
              if (
                !needsProvider ||
                row.connectorId !== snapshot?.connectorId ||
                row.provider !== snapshot?.provider ||
                (prepared?.recheck && !(await prepared.recheck(tx)))
              ) {
                throw new ORPCError("CONFLICT", {
                  message: "Integration credentials changed; retry.",
                });
              }
              const connector = prepared?.provider;
              if (!connector) {
                throw new ORPCError("BAD_REQUEST", {
                  message: `Connector ${row.connectorId} is not configured`,
                });
              }
              try {
                // Abort before the 60s Prisma transaction timeout so a late remote
                // delete cannot succeed after local status has already rolled back.
                const signals = [AbortSignal.timeout(45_000)];
                if (context.signal) signals.unshift(context.signal);
                const revokeSignal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
                await connector.revoke(
                  connectionRef,
                  connectionContext(context.actor, "connections.revoke", revokeSignal),
                );
              } catch (error) {
                if (error instanceof ORPCError) throw error;
                throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
              }
              // An app-scoped call cannot establish which account belonged to this row.
              return { kind: "settled", remoteOutcome: "unconfirmed" };
            }

            return {
              kind: "account",
              connectorId: row.connectorId,
              connectionRef,
              previousStatus: row.status,
              revokedAt,
              revokedVersion: revoked.version,
            };
          },
          { timeout: 60_000 },
        );

        if (outcome.kind === "unchanged") return { ok: true as const };
        let remoteOutcome: ConnectionRevocationRemoteOutcome =
          outcome.kind === "settled" ? outcome.remoteOutcome : "unconfirmed";
        if (outcome.kind === "account") {
          try {
            const connector = deps.connectors.managed(outcome.connectorId);
            if (!connector) {
              throw new ORPCError("BAD_REQUEST", {
                message: `Connector ${outcome.connectorId} is not configured`,
              });
            }
            const receipt = await connector.revoke(
              outcome.connectionRef,
              connectionContext(context.actor, "connections.revoke", context.signal),
            );
            if (receipt === "account_deleted") remoteOutcome = receipt;
          } catch (error) {
            // Restore when DELETE clearly did not run (including pre-delete list
            // timeouts). Post-delete timeouts stay ambiguous — leave revoked.
            if (shouldRestoreLocalAfterRemoteRevokeFailure(error)) {
              try {
                await deps.prisma.connection.updateMany({
                  where: {
                    id: input.connectionId,
                    spaceId: context.actor.spaceId,
                    userId: context.actor.userId,
                    status: "revoked",
                  },
                  data: { status: outcome.previousStatus },
                });
              } catch {
                getLogger().warn("connections.revoke compensation failed", {
                  connectionId: input.connectionId,
                });
                await recordConnectionRevocationAudit(
                  deps.prisma,
                  context.actor,
                  input.connectionId,
                  isRemoteRevokePreDeleteFailure(error) ? "not_requested" : "unconfirmed",
                  outcome.revokedAt,
                  outcome.revokedVersion,
                );
              }
            } else {
              getLogger().error(
                "connections.revoke remote outcome uncertain; leaving local revoked",
                {
                  connectionId: input.connectionId,
                },
              );
              await recordConnectionRevocationAudit(
                deps.prisma,
                context.actor,
                input.connectionId,
                "unconfirmed",
                new Date(),
              );
            }
            if (error instanceof ORPCError) throw error;
            throw new ORPCError("BAD_REQUEST", { message: sanitizeComposioError(error) });
          }
        }
        await recordConnectionRevocationAudit(
          deps.prisma,
          context.actor,
          input.connectionId,
          remoteOutcome,
          new Date(),
        );
        return { ok: true as const };
      }),
      tools: authed.connections.tools.handler(async ({ context, input }) => {
        const connector = deps.connectors.managed(input.connectorId);
        if (!connector) return [];
        const row = await deps.prisma.connection.findFirst({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            connectorId: input.connectorId,
            provider: input.provider,
            status: "connected",
          },
        });
        if (!row) return [];
        try {
          const tools = await connector.discoverTools({
            ...connectionContext(context.actor, "connections.tools", context.signal),
            connectedConnections: [
              {
                id: row.id,
                connectorId: input.connectorId,
                externalId: input.provider,
                displayName: row.displayName,
                providerRef: row.providerRef ?? undefined,
              },
            ],
            connectedProviders: [input.provider],
          });
          return tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
          }));
        } catch (error) {
          getLogger().error("connections.tools failed", error, {
            connectorId: input.connectorId,
            provider: input.provider,
          });
          return [];
        }
      }),
    },
  };
}
