/**
 * Adjustments the platform makes to a Bot's T3 tool call just before it is sent. The Bot's own
 * request is what gets approved and recorded; these only shape what reaches the T3 server.
 */

import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import type { MemoryPacketDoc } from "./memory-packet.js";
import {
  compileMemoryPacket,
  extractProjectDocSlug,
  selectMemoryPacketDocuments,
} from "./memory-packet.js";
import type { T3RunnableProvider } from "./t3-model-catalog.js";
import { T3_BINDING_TOOLS } from "./t3-thread-binding.js";
import { byteLength, truncateUtf8 } from "./utf8.js";

type Json = Record<string, unknown>;

export const T3_LAUNCH_TOOL = "t3_thread_launch";
export const T3_SEND_TOOL = "t3_thread_send";

/** The MCP server a call goes to, when that server is a T3 server: one that runs T3 threads. */
export function t3ServerOf(
  tools: readonly ConnectorTool[],
  route: ConnectorRoute | undefined,
): string | undefined {
  const serverId = route?.connectorId === "mcp" ? route.resourceId : undefined;
  if (!serverId) return undefined;
  return tools.some(
    (tool) =>
      tool.route?.connectorId === "mcp" &&
      tool.route.resourceId === serverId &&
      T3_BINDING_TOOLS.has(tool.route.toolName),
  )
    ? serverId
    : undefined;
}

const isPlainObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Drop optional arguments the model filled with an empty string or an empty object. T3 validates
 * optional fields strictly, so `environmentId: ""` is rejected rather than treated as absent.
 * Nested objects with their own schema are cleaned the same way. Without a schema nothing changes.
 */
export function withoutEmptyOptionalArgs(args: Json, schema: unknown): Json {
  if (!isPlainObject(schema)) return args;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [],
  );
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  let changed = false;
  const kept: Json = {};
  for (const [key, value] of Object.entries(args)) {
    const optional = !required.has(key);
    if (optional && (value === "" || (isPlainObject(value) && !Object.keys(value).length))) {
      changed = true;
      continue;
    }
    const nested = isPlainObject(value) ? withoutEmptyOptionalArgs(value, properties[key]) : value;
    if (nested !== value) changed = true;
    kept[key] = nested;
  }
  return changed ? kept : args;
}

export type T3LaunchArgsOptions = {
  hasGit?: boolean;
};

export type T3LaunchModelSelectionOptions = {
  runnableProviders?: readonly T3RunnableProvider[];
  preferredModel?: { provider?: string; model?: string };
  /**
   * Whether the target T3 project already has a default model configured (`defaultModelSelection`
   * non-null in `t3_project_list`). Autofill when `modelSelection` is omitted ONLY runs when this
   * is explicitly `false` (confirmed no default, or scratch launch), so a project's configured
   * default model is never silently overridden.
   */
  projectHasDefaultModel?: boolean;
};

function modelSelectionSchemaProperties(schema: unknown): Json | undefined {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return undefined;
  const selection = schema.properties.modelSelection;
  if (!isPlainObject(selection)) return undefined;
  if (isPlainObject(selection.properties)) return selection.properties;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = selection[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (isPlainObject(branch) && isPlainObject(branch.properties)) {
        return branch.properties;
      }
    }
  }
  return undefined;
}

function normalizeProviderField(
  currentProvider: unknown,
  matched: T3RunnableProvider,
  hasProviderProp: boolean,
): string | undefined {
  if (!hasProviderProp) return undefined;
  const requested = typeof currentProvider === "string" ? currentProvider.trim() : "";
  if (requested && (requested === matched.driverKind || requested === matched.providerInstanceId)) {
    return requested;
  }
  return matched.driverKind ?? matched.providerInstanceId;
}

/**
 * Normalize or autofill `t3_thread_launch` `modelSelection` BEFORE approval so the approval
 * request (`effectRequest`) records the exact provider, instanceId, and model that will run.
 *
 * Returns a replacement `modelSelection` object only when normalization/autofill applies; returns
 * `undefined` when the caller's arguments should stay untouched.
 */
export function resolveT3LaunchModelSelection(
  current: unknown,
  schema: unknown,
  options?: T3LaunchModelSelectionOptions,
): Json | undefined {
  const runnableProviders = options?.runnableProviders;
  if (!runnableProviders?.length) return undefined;
  const props = modelSelectionSchemaProperties(schema);
  if (!props) return undefined;
  const hasProviderProp = "provider" in props;
  const hasInstanceIdProp = "instanceId" in props;

  // Case 1: Caller passed non-empty modelSelection with a model, but omitted or mistyped
  // instanceId/provider (e.g. passing CogineBot's provider slug instead of T3's providerInstanceId).
  if (isPlainObject(current) && Object.keys(current).length > 0) {
    const requestedModel = typeof current.model === "string" ? current.model.trim() : "";
    if (!requestedModel) return undefined;
    const requestedInstance =
      typeof current.instanceId === "string" ? current.instanceId.trim() : "";
    const requestedProvider = typeof current.provider === "string" ? current.provider.trim() : "";
    const exactEnabled = requestedInstance
      ? runnableProviders.find(
          (provider) =>
            provider.providerInstanceId === requestedInstance &&
            provider.models.includes(requestedModel),
        )
      : undefined;
    if (exactEnabled) {
      const normalizedProvider = normalizeProviderField(
        current.provider,
        exactEnabled,
        hasProviderProp,
      );
      if (!normalizedProvider || normalizedProvider === current.provider) return undefined;
      return { ...current, provider: normalizedProvider };
    }

    const matchCandidates = (
      targets: Set<string>,
    ): Array<{ provider: T3RunnableProvider; model: string }> => {
      const out: Array<{ provider: T3RunnableProvider; model: string }> = [];
      for (const provider of runnableProviders) {
        for (const model of provider.models) {
          if (targets.has(model)) out.push({ provider, model });
        }
      }
      return out;
    };

    let matches = matchCandidates(new Set([requestedModel]));
    if (matches.length === 0 && !requestedModel.includes("/")) {
      const prefixed = new Set<string>();
      if (requestedInstance) prefixed.add(`${requestedInstance}/${requestedModel}`);
      if (requestedProvider) prefixed.add(`${requestedProvider}/${requestedModel}`);
      if (prefixed.size > 0) matches = matchCandidates(prefixed);
    }
    if (matches.length !== 1) return undefined;
    const { provider: matched, model: matchedModel } = matches[0]!;
    const next: Json = { ...current, model: matchedModel };
    if (hasInstanceIdProp) next.instanceId = matched.providerInstanceId;
    const normalizedProvider = normalizeProviderField(current.provider, matched, hasProviderProp);
    if (normalizedProvider) next.provider = normalizedProvider;
    return next;
  }

  // Case 2: Caller omitted modelSelection (or passed an empty object). Autofill ONLY when the
  // target project is confirmed to have no default model (`projectHasDefaultModel === false`),
  // and only when there is a single unambiguous catalog match.
  if (options?.projectHasDefaultModel !== false) return undefined;
  if (current !== undefined && !(isPlainObject(current) && Object.keys(current).length === 0)) {
    return undefined;
  }
  const candidates: Array<{ provider: T3RunnableProvider; model: string }> = [];
  const prefModel = options.preferredModel?.model?.trim() ?? "";
  const prefProvider = options.preferredModel?.provider?.trim() ?? "";
  if (prefModel) {
    const targets = new Set<string>([prefModel]);
    if (prefProvider && !prefModel.includes("/")) {
      targets.add(`${prefProvider}/${prefModel}`);
    }
    for (const provider of runnableProviders) {
      for (const model of provider.models) {
        if (targets.has(model)) candidates.push({ provider, model });
      }
    }
  }
  if (candidates.length === 0) {
    for (const provider of runnableProviders) {
      for (const model of provider.models) {
        candidates.push({ provider, model });
      }
    }
  }
  if (candidates.length !== 1) return undefined;
  const chosen = candidates[0]!;
  return {
    model: chosen.model,
    ...(hasInstanceIdProp ? { instanceId: chosen.provider.providerInstanceId } : {}),
    ...(hasProviderProp
      ? { provider: chosen.provider.driverKind ?? chosen.provider.providerInstanceId }
      : {}),
  };
}

export function t3LaunchArgs(args: Json, schema: unknown, options?: T3LaunchArgsOptions): Json {
  const cleaned = withoutEmptyOptionalArgs(args, schema);
  if (cleaned.workspaceStrategy || cleaned.scratch === true) return cleaned;
  if (options?.hasGit === false && supportsRootWorkspace(schema)) {
    return { ...cleaned, workspaceStrategy: { type: "root" } };
  }
  if (!supportsNewWorktree(schema)) return cleaned;
  return { ...cleaned, workspaceStrategy: { type: "worktree", baseRef: "HEAD" } };
}

function supportsRootWorkspace(schema: unknown): boolean {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return false;
  const strategy = schema.properties.workspaceStrategy;
  if (!isPlainObject(strategy) || !isPlainObject(strategy.properties)) return false;
  const type = strategy.properties.type;
  return isPlainObject(type) && Array.isArray(type.enum) && type.enum.includes("root");
}

const LOSSLESS_ENVELOPE_MARKER = "<owner_verbatim_request>";
const MAX_T3_ENVELOPE_BYTES = 28 * 1024;
const MAX_MEMORY_EXCERPT_BYTES = 4 * 1024;
const MAX_PRIOR_OWNER_BYTES = 4 * 1024;

export type T3EnvelopeMemoryDoc = MemoryPacketDoc;

function redactSecretStrings(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

function inferPreselectedProjectSlugs(documents: readonly T3EnvelopeMemoryDoc[]): string[] {
  const slugs: string[] = [];
  for (const doc of documents) {
    if (doc.scope !== "bot") continue;
    const slug = extractProjectDocSlug(doc.path);
    if (slug) slugs.push(slug);
  }
  return slugs;
}

/**
 * Select durable user preferences, exact-slug project bot memory, and root bot MEMORY.md relevant
 * to a T3 launch, ordered by priority so user/project docs are never starved by general bot memory.
 * Never includes arbitrary unrelated or nested project MEMORY.md notes.
 */
export function selectRelevantT3Memory(
  documents: readonly T3EnvelopeMemoryDoc[],
  projectHints: readonly string[],
): T3EnvelopeMemoryDoc[] {
  return selectMemoryPacketDocuments(documents, projectHints);
}

/**
 * Pre-approval lossless envelope for `t3_thread_launch` prompts:
 * preserves the owner's verbatim request and relevant durable preferences/project memory
 * alongside the Bot's concise task brief, strictly bounded and secret-redacted so approval
 * cards and T3 receive the exact same payload well under the 120 KB argv limit.
 */
export function buildT3LosslessEnvelopePrompt(input: {
  agentPrompt: string;
  ownerVerbatim: string;
  priorOwnerMessages?: readonly string[];
  memoryDocs?: readonly T3EnvelopeMemoryDoc[];
  projectSlugs?: readonly string[];
  secrets?: readonly string[];
  maxBytes?: number;
  now?: Date;
}): string {
  const agentPrompt = input.agentPrompt.trim();
  if (agentPrompt.includes(LOSSLESS_ENVELOPE_MARKER)) return input.agentPrompt;
  const secrets = input.secrets ?? [];
  const ownerRaw = redactSecretStrings(input.ownerVerbatim.trim(), secrets);
  if (!ownerRaw) return input.agentPrompt;

  const maxBytes = Math.min(input.maxBytes ?? MAX_T3_ENVELOPE_BYTES, MAX_T3_ENVELOPE_BYTES);
  const safeAgent = redactSecretStrings(agentPrompt, secrets);

  // Build memory block via unified compiler (strict priority, TTL filter, redaction & XML escape).
  let memoryBlock = "";
  if (input.memoryDocs?.length) {
    const projectSlugs = input.projectSlugs ?? inferPreselectedProjectSlugs(input.memoryDocs);
    const packet = compileMemoryPacket({
      documents: input.memoryDocs,
      target: "t3",
      projectSlugs,
      maxBytes: MAX_MEMORY_EXCERPT_BYTES,
      runSecrets: secrets,
      ...(input.now ? { now: input.now } : {}),
    });
    if (packet) {
      memoryBlock = `${packet}\n\n`;
    }
  }

  // Include recent verbatim owner messages when the current message is a short continuation.
  let priorBlock = "";
  if (input.priorOwnerMessages?.length && ownerRaw.length < 160) {
    const kept: string[] = [];
    let remainingPrior = MAX_PRIOR_OWNER_BYTES;
    for (const msg of input.priorOwnerMessages.slice(-3)) {
      const clean = redactSecretStrings(msg.trim(), secrets);
      if (!clean || clean === ownerRaw) continue;
      const line = `- ${clean}`;
      const size = byteLength(line);
      if (size <= remainingPrior) {
        kept.push(line);
        remainingPrior -= size + 1;
      }
    }
    if (kept.length > 0) {
      priorBlock = `<recent_owner_context>\n${kept.join("\n")}\n</recent_owner_context>\n\n`;
    }
  }

  const briefBlock = safeAgent ? `<task_brief>\n${safeAgent}\n</task_brief>` : "";
  const fixedOverhead =
    byteLength(`${LOSSLESS_ENVELOPE_MARKER}\n\n</owner_verbatim_request>\n\n`) +
    byteLength(priorBlock) +
    byteLength(memoryBlock) +
    byteLength(briefBlock);

  const ownerBudget = Math.max(1024, maxBytes - fixedOverhead);
  const ownerBounded =
    byteLength(ownerRaw) <= ownerBudget ? ownerRaw : truncateUtf8(ownerRaw, ownerBudget);
  const full = `${LOSSLESS_ENVELOPE_MARKER}\n${ownerBounded}\n</owner_verbatim_request>\n\n${priorBlock}${memoryBlock}${briefBlock}`;
  return byteLength(full) <= maxBytes ? full : truncateUtf8(full, maxBytes);
}

function supportsNewWorktree(schema: unknown): boolean {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return false;
  const strategy = schema.properties.workspaceStrategy;
  if (!isPlainObject(strategy) || !isPlainObject(strategy.properties)) return false;
  const type = strategy.properties.type;
  return isPlainObject(type) && Array.isArray(type.enum) && type.enum.includes("worktree");
}

export function t3LaunchDescription(tool: ConnectorTool): ConnectorTool {
  if (
    tool.route?.connectorId !== "mcp" ||
    tool.route.toolName !== T3_LAUNCH_TOOL ||
    !supportsNewWorktree(tool.inputSchema)
  )
    return tool;
  return {
    ...tool,
    description: [
      tool.description,
      "Project launches use a separate worktree by default. workspaceStrategy can select a base or an existing workspace. The platform tracks completion and requests for input.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}
