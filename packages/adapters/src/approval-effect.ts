import type { AgentToolExecutionResult } from "@rakazo/adapter-kit";
import type { ApprovalReceipt } from "@rakazo/contracts";
import { sanitizeJsonValue } from "@rakazo/core";
import type { ApprovalBatchResolutionContext } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { COMPOSIO_MULTI_EXECUTE_TOOL, connectorBatchActionNames } from "./composio-batch.js";
import { catalogIdForRoute } from "./lazy-tool-catalog.js";

export const ACTION_RULE_BLOCKED = "action_rule_blocked";
export const DENIED_ACTION_ERROR =
  "The user denied this action. Do not retry or rephrase it; tell the user and ask what they want instead.";

export type ApprovalPausedToolResult = AgentToolExecutionResult & { terminate: true };

export interface ApprovedEffectReplay {
  kind: string;
  request: unknown;
  /** Reuse the exact approved occurrence instead of creating a second effect. */
  idempotencyKey?: string;
}

export interface ApprovedEffectReplayQueue {
  nextToolName(): string | undefined;
  nextRequest(): unknown;
  nextIdempotencyKey(): string | undefined;
  take(toolName: string): unknown;
  assertDrained(): void;
}

export function createApprovedEffectReplayQueue(
  effects: readonly ApprovedEffectReplay[],
): ApprovedEffectReplayQueue {
  const pending = [...effects];

  return {
    nextToolName() {
      return pending[0]?.kind;
    },
    nextRequest() {
      return pending[0]?.request;
    },
    nextIdempotencyKey() {
      return pending[0]?.idempotencyKey;
    },
    take(toolName) {
      const next = pending[0];
      if (!next || next.kind !== toolName) return undefined;
      pending.shift();
      return next.request;
    },
    assertDrained() {
      if (pending.length > 0) {
        throw new Error("Approved tool requests were not fully replayed");
      }
    },
  };
}

/** Decode the occurrence already assigned to an approved canonical call. */
export function approvedEffectOccurrence(approvedKey: string, baseKey: string): number | undefined {
  if (approvedKey === baseKey) return 0;
  if (!approvedKey.startsWith(`${baseKey}:`)) return undefined;
  const suffix = approvedKey.slice(baseKey.length + 1);
  return /^[1-9]\d*$/.test(suffix) ? Number(suffix) : undefined;
}

export function approvedCatalogReplay(
  queue: ApprovedEffectReplayQueue,
  toolName: string,
  marker: string,
  onCatalogExecuteRoute = false,
): { args?: Record<string, unknown>; error?: string } {
  const pending = catalogApprovalDetails(queue.nextRequest(), marker);
  if (!pending) return {};
  // Only the catalog execute wrapper may consume the wrapper envelope. After a catalog
  // shrink, matching direct tools resume via the FIFO path with inner arguments.
  if (!onCatalogExecuteRoute) return {};
  // Persisted approvals can predate the MCP wrapper rename. The executor still
  // checks the resolved resource/revision and uses only these approved arguments.
  const renamedMcpWrapper =
    pending.toolName === "mcp_execute_tool" && toolName === catalogExecuteToolName("mcp");
  if (pending.toolName !== toolName && !renamedMcpWrapper) {
    return { error: `Approved request ${pending.toolName} must be replayed before ${toolName}.` };
  }
  return { args: catalogApprovalArguments(pending) };
}

/** A bound approval already names its account; labels are not replay identity. */
export function catalogApprovalArguments(catalog: {
  args: Record<string, unknown>;
  route?: BoundApprovalRoute;
}): Record<string, unknown> {
  return catalog.route ? { ...catalog.args, id: catalogIdForRoute(catalog.route) } : catalog.args;
}

export function approvedReplayArgs(
  approvedRequest: unknown,
  resolvedArgs: Record<string, unknown>,
  marker: string,
): Record<string, unknown> {
  // Catalog execute keeps resolveCall-parsed args (defaults/coercion). Shrink-to-direct
  // restores inner arguments in the executor when catalogRemapped is false.
  if (catalogApprovalDetails(approvedRequest, marker)) return resolvedArgs;
  const bound = boundDirectApprovalDetails(approvedRequest, marker);
  if (bound) return bound.args;
  if (!approvedRequest || typeof approvedRequest !== "object" || Array.isArray(approvedRequest)) {
    throw new TypeError("Approved tool request is not a JSON object");
  }
  return approvedRequest as Record<string, unknown>;
}

export const CATALOG_APPROVAL_TOOL = "__rakazoCatalogTool";
export const DIRECT_APPROVAL_TAG = "direct";

export type BoundApprovalRoute = {
  connectorId: string;
  resourceId: string;
  toolName: string;
  resourceRevision?: string | number;
  connectionId?: string;
};

export function catalogApprovalRequest(
  toolName: string,
  args: Record<string, unknown>,
  marker: string,
  route?: BoundApprovalRoute,
): unknown[] {
  return route ? [marker, toolName, args, route] : [marker, toolName, args];
}

export function catalogApprovalDetails(
  request: unknown,
  marker: string,
): { toolName: string; args: Record<string, unknown>; route?: BoundApprovalRoute } | undefined {
  if (
    !Array.isArray(request) ||
    (request.length !== 3 && request.length !== 4) ||
    request[0] !== marker ||
    typeof request[1] !== "string" ||
    !request[1].endsWith("_execute_tool") ||
    !request[2] ||
    typeof request[2] !== "object" ||
    Array.isArray(request[2])
  ) {
    return undefined;
  }
  if (request.length === 3) {
    return { toolName: request[1], args: request[2] as Record<string, unknown> };
  }
  const route = request[3];
  if (
    !route ||
    typeof route !== "object" ||
    Array.isArray(route) ||
    typeof (route as BoundApprovalRoute).connectorId !== "string" ||
    typeof (route as BoundApprovalRoute).resourceId !== "string" ||
    typeof (route as BoundApprovalRoute).toolName !== "string" ||
    ((route as BoundApprovalRoute).resourceRevision !== undefined &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "string" &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "number") ||
    ((route as BoundApprovalRoute).connectionId !== undefined &&
      typeof (route as BoundApprovalRoute).connectionId !== "string")
  ) {
    return undefined;
  }
  return {
    toolName: request[1],
    args: request[2] as Record<string, unknown>,
    route: route as BoundApprovalRoute,
  };
}

export function boundDirectApprovalRequest(
  route: BoundApprovalRoute,
  args: Record<string, unknown>,
  marker: string,
): unknown[] {
  return [marker, DIRECT_APPROVAL_TAG, { route, args }];
}

export function boundDirectApprovalDetails(
  request: unknown,
  marker: string,
): { route: BoundApprovalRoute; args: Record<string, unknown> } | undefined {
  if (
    !Array.isArray(request) ||
    request.length !== 3 ||
    request[0] !== marker ||
    request[1] !== DIRECT_APPROVAL_TAG ||
    !request[2] ||
    typeof request[2] !== "object" ||
    Array.isArray(request[2])
  ) {
    return undefined;
  }
  const payload = request[2] as { route?: unknown; args?: unknown };
  const route = payload.route;
  if (
    !route ||
    typeof route !== "object" ||
    Array.isArray(route) ||
    typeof (route as BoundApprovalRoute).connectorId !== "string" ||
    typeof (route as BoundApprovalRoute).resourceId !== "string" ||
    typeof (route as BoundApprovalRoute).toolName !== "string" ||
    ((route as BoundApprovalRoute).resourceRevision !== undefined &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "string" &&
      typeof (route as BoundApprovalRoute).resourceRevision !== "number") ||
    ((route as BoundApprovalRoute).connectionId !== undefined &&
      typeof (route as BoundApprovalRoute).connectionId !== "string") ||
    !payload.args ||
    typeof payload.args !== "object" ||
    Array.isArray(payload.args)
  ) {
    return undefined;
  }
  return {
    route: route as BoundApprovalRoute,
    args: payload.args as Record<string, unknown>,
  };
}

export function approvalRoutesMatch(
  left: BoundApprovalRoute | undefined,
  right: BoundApprovalRoute | undefined,
): boolean {
  // Match resourceRevision so OAuth reauthorization (which bumps mcpServer.revision)
  // cannot replay an approval against a newly authenticated account. Quiet token
  // refresh persists credentials without incrementing revision, so those stay valid.
  return Boolean(
    left &&
      right &&
      left.connectorId === right.connectorId &&
      left.resourceId === right.resourceId &&
      left.toolName === right.toolName &&
      left.connectionId === right.connectionId &&
      left.resourceRevision === right.resourceRevision,
  );
}

/** Reject draining a catalog approval from a non-catalog call unless the live route
 * matches the approved catalog target (catalog shrank back to direct tools). Direct
 * approvals may be replayed through a catalog wrapper after the catalog grows. */
export function approvalReplayPathError(
  toolName: string,
  catalogRemapped: boolean,
  approvedRequest: unknown,
  marker: string,
  liveRoute?: BoundApprovalRoute,
): string | undefined {
  if (!approvedRequest) return undefined;
  const catalog = catalogApprovalDetails(approvedRequest, marker);
  if (!catalogRemapped && catalog) {
    if (catalogApprovalMatchesLiveRoute(catalog, liveRoute)) return undefined;
    return `Approved catalog request ${toolName} must be replayed via its catalog execute tool.`;
  }
  return undefined;
}

/** Bound direct approvals must match the live connector resource on every replay.
 * Catalog approvals must match the approved target (and revision when persisted).
 * Legacy unbound direct approvals only fail closed when reached via catalog remap. */
export function approvalReplayResourceError(
  toolName: string,
  catalogRemapped: boolean,
  approvedRequest: unknown,
  liveRoute: BoundApprovalRoute | undefined,
  marker: string,
): string | undefined {
  const catalog = catalogApprovalDetails(approvedRequest, marker);
  if (catalog) {
    if (!liveRoute) return undefined;
    if (!catalogApprovalMatchesLiveRoute(catalog, liveRoute)) {
      return `Approved request ${toolName} was for a different connector resource.`;
    }
    return undefined;
  }
  const bound = boundDirectApprovalDetails(approvedRequest, marker);
  if (!bound) {
    if (catalogRemapped) {
      return `Approved direct request ${toolName} must be replayed as a direct tool call.`;
    }
    return undefined;
  }
  if (!approvalRoutesMatch(bound.route, liveRoute)) {
    return `Approved request ${toolName} was for a different connector resource.`;
  }
  return undefined;
}

/** Claude Code OAuth rejects tool names that start with `mcp_`; keep MCP wrappers on `connectors`. */
export function catalogToolPrefix(connectorId: string): string {
  return connectorId === "mcp" ? "connectors" : connectorId;
}

export function catalogExecuteToolName(connectorId: string): string {
  return `${catalogToolPrefix(connectorId)}_execute_tool`;
}

export function parseCatalogApprovalTarget(
  args: Record<string, unknown>,
): { resourceId: string; toolName: string } | undefined {
  const id = args.id;
  if (typeof id !== "string") return undefined;
  const separator = id.indexOf(":");
  if (separator <= 0 || separator === id.length - 1) return undefined;
  try {
    const resourceId = id.slice(0, separator);
    const toolName = decodeURIComponent(id.slice(separator + 1));
    if (!resourceId || !toolName) return undefined;
    return { resourceId, toolName };
  } catch {
    return undefined;
  }
}

export function catalogApprovalConnectorId(wrapperToolName: string): string {
  const prefix = wrapperToolName.endsWith("_execute_tool")
    ? wrapperToolName.slice(0, -"_execute_tool".length)
    : wrapperToolName;
  return prefix === "connectors" ? "mcp" : prefix;
}

export function catalogApprovalMatchesLiveRoute(
  catalog: { toolName: string; args: Record<string, unknown>; route?: BoundApprovalRoute },
  liveRoute: BoundApprovalRoute | undefined,
): boolean {
  if (catalog.route) return approvalRoutesMatch(catalog.route, liveRoute);
  // Legacy catalog approvals without a bound route cannot prove revision identity.
  // If the live tool carries a revision (MCP), fail closed rather than replaying
  // across an OAuth reauth that the old envelope could not name.
  if (liveRoute?.resourceRevision !== undefined) return false;
  const target = parseCatalogApprovalTarget(catalog.args);
  return Boolean(
    liveRoute &&
      target &&
      liveRoute.connectorId === catalogApprovalConnectorId(catalog.toolName) &&
      liveRoute.resourceId === target.resourceId &&
      liveRoute.toolName === target.toolName,
  );
}

export function catalogApprovalInnerArgs(catalog: {
  args: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const inner = catalog.args.arguments;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return undefined;
  return inner as Record<string, unknown>;
}

/** Recover the wire tool and arguments from the persisted connector approval envelope. */
export function connectorApprovalFromEffect(request: unknown) {
  const direct = boundDirectApprovalDetails(request, CATALOG_APPROVAL_TOOL);
  const catalog = catalogApprovalDetails(request, CATALOG_APPROVAL_TOOL);
  if (!direct && !catalog) return undefined;
  const route = direct?.route ?? catalog?.route;
  return {
    route,
    connectorId: route?.connectorId ?? (catalog && catalogApprovalConnectorId(catalog.toolName)),
    toolName: route?.toolName ?? (catalog && parseCatalogApprovalTarget(catalog.args)?.toolName),
    args: direct?.args ?? (catalog && catalogApprovalInnerArgs(catalog)),
  };
}

/** Derive the list from the persisted dispatch. A batch card comes from connector metadata. */
export async function connectorBatchApprovalFromEffect(
  effect: { kind: string; request: unknown },
  { batchCard, loadInstalledKind }: ApprovalBatchResolutionContext,
) {
  const connector = connectorApprovalFromEffect(effect.request);
  if (connector) {
    const { route, connectorId, toolName: name, args } = connector;
    if (!name || name.toUpperCase() !== COMPOSIO_MULTI_EXECUTE_TOOL) return undefined;
    if (!batchCard && connectorId === "installed") {
      const kind = route && (await loadInstalledKind(route.resourceId));
      if (kind && kind !== "mcp") return undefined;
    } else if (!batchCard && connectorId !== "mcp" && connectorId !== "composio") {
      return undefined;
    }
    return connectorBatchActionNames(name, args);
  }
  if (
    effect.kind.startsWith("mcp__") &&
    effect.kind.toUpperCase().endsWith(`__${COMPOSIO_MULTI_EXECUTE_TOOL}`)
  ) {
    return { actions: [], complete: false };
  }
  return connectorBatchActionNames(effect.kind, effect.request);
}

export function approvalPausedToolResult(): ApprovalPausedToolResult {
  return {
    kind: "agent_tool_result",
    content: [{ type: "text", text: "Waiting for approval." }],
    details: { approval: "paused" },
    terminate: true,
  };
}

export function takeoverPausedToolResult(
  state: "paused" | "stopped" = "paused",
  resumable = state === "paused",
): ApprovalPausedToolResult {
  return {
    kind: "agent_tool_result",
    content: [
      {
        type: "text",
        text: state === "paused" ? "Takeover requested." : "The takeover could not be started.",
      },
    ],
    details: { takeover: state, resumable },
    terminate: true,
  };
}

export function isToolPauseResult(result: unknown): result is ApprovalPausedToolResult {
  if (!result || typeof result !== "object") return false;
  const record = result as ApprovalPausedToolResult;
  if (record.kind !== "agent_tool_result") return false;
  const details = record.details;
  if (!details || typeof details !== "object") return false;
  const pause = details as { approval?: unknown; secret?: unknown; takeover?: unknown };
  return (
    pause.approval === "paused" ||
    pause.secret === "paused" ||
    pause.takeover === "paused" ||
    pause.takeover === "stopped"
  );
}

export function isApprovalPausedResult(result: unknown): result is ApprovalPausedToolResult {
  return isToolPauseResult(result);
}

export type DuplicateEffectGate =
  | { action: "execute" }
  | { action: "return"; result: unknown }
  | { action: "paused" }
  | { action: "uncertain"; toolName: string };

export type ExternalEffectStore = {
  externalEffect: {
    updateMany: (args: {
      where: { id: string; status: string };
      data: { status: string };
    }) => Promise<{ count: number }>;
  };
};

export function resolveDuplicateEffectGate(
  effect: { status: string; result?: unknown },
  toolName: string,
): DuplicateEffectGate {
  if (effect.status === "completed") {
    return { action: "return", result: effect.result ?? { duplicate: true } };
  }
  if (effect.status === "denied") {
    const result = effect.result as { refused?: unknown; error?: unknown } | null | undefined;
    return {
      action: "return",
      result: {
        error:
          result?.refused === "unattended" && typeof result.error === "string"
            ? result.error
            : DENIED_ACTION_ERROR,
      },
    };
  }
  if (effect.status === "executing") {
    return { action: "uncertain", toolName };
  }
  if (effect.status === "uncertain") {
    return { action: "return", result: effect.result ?? uncertainEffectResult(toolName) };
  }
  if (effect.status === "approved") {
    return { action: "execute" };
  }
  if (effect.status === "intended") {
    return { action: "paused" };
  }
  return { action: "uncertain", toolName };
}

export type UncertainEffectResult = {
  error: string;
  uncertain: true;
  recovery?: Record<string, unknown>;
};

export function uncertainEffectResult(toolName: string): UncertainEffectResult {
  return {
    error: `The earlier ${toolName} execution was interrupted, so its outcome is unknown. It was not replayed to avoid a duplicate side effect. Verify the destination before proposing another action.`,
    uncertain: true,
  };
}

export async function settleUncertainEffect(
  store: {
    externalEffect: {
      updateMany: (args: {
        where: { id: string; status: string };
        data: { status: string; result: Prisma.InputJsonValue };
      }) => Promise<{ count: number }>;
      findUnique: (args: {
        where: { id: string };
      }) => Promise<{ status: string; result?: unknown } | null>;
    };
  },
  effectId: string,
  toolName: string,
  recovery?: Record<string, unknown>,
): Promise<unknown> {
  const result = { ...uncertainEffectResult(toolName), ...(recovery ? { recovery } : {}) };
  const settled = await store.externalEffect.updateMany({
    where: { id: effectId, status: "executing" },
    data: {
      status: "uncertain",
      result: sanitizeJsonValue(JSON.parse(JSON.stringify(result))) as Prisma.InputJsonValue,
    },
  });
  if (settled.count === 1) return result;

  const current = await store.externalEffect.findUnique({ where: { id: effectId } });
  if (!current) return result;
  const gate = resolveDuplicateEffectGate(current, toolName);
  return gate.action === "return" ? gate.result : result;
}

export async function claimApprovedEffect(
  store: ExternalEffectStore,
  effectId: string,
): Promise<boolean> {
  const claimed = await store.externalEffect.updateMany({
    where: { id: effectId, status: "approved" },
    data: { status: "executing" },
  });
  return claimed.count === 1;
}

export async function claimIntendedEffect(
  store: ExternalEffectStore,
  effectId: string,
): Promise<boolean> {
  const claimed = await store.externalEffect.updateMany({
    where: { id: effectId, status: "intended" },
    data: { status: "executing" },
  });
  return claimed.count === 1;
}

export type EffectReceipt = ApprovalReceipt | typeof Prisma.DbNull;

export async function completeExternalEffect(
  store: {
    externalEffect: {
      updateMany: (args: {
        where: { id: string; status: string };
        data: { status: string; result: never; approvalReceipt?: EffectReceipt };
      }) => Promise<{ count: number }>;
    };
  },
  effectId: string,
  expectedStatus: "intended" | "approved" | "executing" | "uncertain",
  result: unknown,
  approvalReceipt?: EffectReceipt,
): Promise<boolean> {
  const safeResult = sanitizeJsonValue(result);
  // DbNull is a Prisma instruction, not a JSON payload. Sanitizing it would persist {}.
  const safeReceipt =
    approvalReceipt === Prisma.DbNull ? Prisma.DbNull : sanitizeJsonValue(approvalReceipt);
  const completed = await store.externalEffect.updateMany({
    where: { id: effectId, status: expectedStatus },
    data: {
      status: "completed",
      result: safeResult as never,
      ...(safeReceipt ? { approvalReceipt: safeReceipt } : {}),
    },
  });
  return completed.count === 1;
}

/** Translate the executed tool's receipt without changing the replayed tool result. */
export function approvedActionReceipt(
  result: unknown,
  outcome?: "result" | "error",
): ApprovalReceipt {
  const bodies: Record<string, unknown>[] = [];
  const pending = [result];
  for (const value of pending) {
    if (pending.length > 512) return { state: "unknown" };
    if (Array.isArray(value)) {
      if (value.length > 512 - pending.length) return { state: "unknown" };
      pending.push(...value);
    } else if (value && typeof value === "object") {
      const body = value as Record<string, unknown>;
      bodies.push(body);
      for (const key of [
        "data",
        "structuredContent",
        "results",
        "response",
        "issue",
        "comment",
        "link",
        "file",
        "event",
      ]) {
        if (body[key] && typeof body[key] === "object") pending.push(body[key]);
      }
    }
  }
  if (
    bodies.some(
      (body) =>
        body.uncertain === true ||
        body.deliveryVerified === false ||
        body.terminalStateVerified === false ||
        body.write_outcome === "accepted" ||
        body.write_outcome === "partial" ||
        body.outcome === "partial" ||
        (body.accepted === true && body.write_outcome !== "confirmed") ||
        body.status === 202,
    )
  )
    return { state: "unknown" };
  if (
    outcome === "error" ||
    bodies.some(
      (body) =>
        body.error ||
        body.isError === true ||
        body.ok === false ||
        body.success === false ||
        body.successful === false ||
        (Array.isArray(body.errors) && body.errors.length > 0),
    )
  )
    return { state: "failed" };
  if (bodies.some((body) => body.truncated === true)) return { state: "unknown" };
  const succeeded =
    outcome === "result" ||
    bodies.some((body) => body?.ok === true || body?.success === true || body?.successful === true);
  if (!succeeded) return { state: "unknown" };
  const links = new Set<string>();
  for (const body of bodies) {
    const href =
      body.permalink ??
      body.html_url ??
      body.htmlLink ??
      body.webUrl ??
      body.web_url ??
      body.webViewLink ??
      body.url;
    if (typeof href !== "string") continue;
    const url = URL.parse(href);
    // A receipt link may be shown in chat. Omit embedded auth and signed parameters.
    if (url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash)
      links.add(url.href);
  }
  return links.size === 1 ? { state: "succeeded", url: [...links][0] } : { state: "succeeded" };
}

// A transport error may follow a successful write. Only a provider result
// can confirm success or report failure. Never retain a link for this view.
export function directActionReceipt(result?: unknown, outcome?: "result" | "error") {
  const state =
    outcome === "result" && result != null
      ? approvedActionReceipt(result, outcome).state
      : "unknown";
  return { direct: true, state } as const;
}

export async function replaceCompletedExternalEffectResult(
  store: {
    externalEffect: {
      updateMany: (args: {
        where: { id: string; status: string };
        data: { result: never };
      }) => Promise<{ count: number }>;
    };
  },
  effectId: string,
  result: unknown,
): Promise<boolean> {
  const replaced = await store.externalEffect.updateMany({
    where: { id: effectId, status: "completed" },
    data: { result: sanitizeJsonValue(result) as never },
  });
  return replaced.count === 1;
}
