/**
 * Adjustments the platform makes to a Bot's T3 tool call just before it is sent. The Bot's own
 * request is what gets approved and recorded; these only shape what reaches the T3 server.
 */

import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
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

export function t3LaunchArgs(args: Json, schema: unknown, options?: { hasGit?: boolean }): Json {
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
const MAX_ROOT_BOT_MEMORY_BYTES = 1536;
const MAX_PRIOR_OWNER_BYTES = 4 * 1024;

export type T3EnvelopeMemoryDoc = {
  scope: "bot" | "user";
  path: string;
  content: string;
};

function redactSecretStrings(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4 && out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

function isRootBotMemoryPath(doc: Pick<T3EnvelopeMemoryDoc, "scope" | "path">): boolean {
  return doc.scope === "bot" && doc.path.trim().replaceAll("\\", "/").toLowerCase() === "memory.md";
}

/**
 * Select durable user preferences, project-scoped bot memory, and root bot MEMORY.md relevant to
 * a T3 launch, ordered by priority so user/project docs are never starved by general bot memory.
 * Never includes arbitrary unrelated or nested project MEMORY.md notes.
 */
export function selectRelevantT3Memory(
  documents: readonly T3EnvelopeMemoryDoc[],
  projectHints: readonly string[],
): T3EnvelopeMemoryDoc[] {
  const hints = projectHints
    .map((hint) => hint.trim().toLowerCase())
    .filter((hint) => hint.length >= 2);
  const userDocs: T3EnvelopeMemoryDoc[] = [];
  const projectDocs: T3EnvelopeMemoryDoc[] = [];
  const preferenceDocs: T3EnvelopeMemoryDoc[] = [];
  const rootBotMemoryDocs: T3EnvelopeMemoryDoc[] = [];

  for (const doc of documents) {
    if (!doc.content.trim()) continue;
    if (doc.scope === "user") {
      userDocs.push(doc);
      continue;
    }
    const normalized = doc.path.trim().replaceAll("\\", "/").toLowerCase();
    if (normalized === "memory.md") {
      rootBotMemoryDocs.push(doc);
      continue;
    }
    if (hints.some((hint) => normalized.includes(hint))) {
      projectDocs.push(doc);
      continue;
    }
    if (normalized.includes("preference") || normalized.includes("convention")) {
      preferenceDocs.push(doc);
    }
  }
  return [...userDocs, ...projectDocs, ...preferenceDocs, ...rootBotMemoryDocs];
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
  secrets?: readonly string[];
  maxBytes?: number;
}): string {
  const agentPrompt = input.agentPrompt.trim();
  if (agentPrompt.includes(LOSSLESS_ENVELOPE_MARKER)) return input.agentPrompt;
  const secrets = input.secrets ?? [];
  const ownerRaw = redactSecretStrings(input.ownerVerbatim.trim(), secrets);
  if (!ownerRaw) return input.agentPrompt;

  const maxBytes = Math.min(input.maxBytes ?? MAX_T3_ENVELOPE_BYTES, MAX_T3_ENVELOPE_BYTES);
  const safeAgent = redactSecretStrings(agentPrompt, secrets);

  // Build memory block (strictly bounded).
  let memoryBlock = "";
  if (input.memoryDocs?.length) {
    const pieces: string[] = [];
    let remainingMem = MAX_MEMORY_EXCERPT_BYTES;
    for (const doc of input.memoryDocs) {
      const header = `[${doc.scope}:${doc.path}]\n`;
      const body = redactSecretStrings(doc.content.trim(), secrets);
      const isRootBotMemory = isRootBotMemoryPath(doc);
      const docBudget = isRootBotMemory
        ? Math.min(remainingMem, MAX_ROOT_BOT_MEMORY_BYTES)
        : remainingMem;
      const entry = `${header}${body}`;
      const size = byteLength(entry);
      if (size <= docBudget) {
        pieces.push(entry);
        remainingMem -= size + 2;
      } else if (docBudget > byteLength(header) + 64) {
        const truncatedBody = truncateUtf8(
          body,
          docBudget - byteLength(header),
          isRootBotMemory ? "end" : "start",
        );
        const truncatedEntry = `${header}${truncatedBody}`;
        pieces.push(truncatedEntry);
        remainingMem -= byteLength(truncatedEntry) + 2;
        if (!isRootBotMemory) break;
      } else if (!isRootBotMemory) {
        break;
      }
    }
    if (pieces.length > 0) {
      memoryBlock = `<durable_preferences_and_project_memory>\n${pieces.join("\n\n")}\n</durable_preferences_and_project_memory>\n\n`;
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
