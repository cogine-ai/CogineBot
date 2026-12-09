/**
 * Adjustments the platform makes to a Bot's T3 tool call just before it is sent. The Bot's own
 * request is what gets approved and recorded; these only shape what reaches the T3 server.
 */

import type { ConnectorRoute, ConnectorTool } from "@rakazo/adapter-kit";
import { T3_BINDING_TOOLS } from "./t3-thread-binding.js";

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

export function t3LaunchArgs(args: Json, schema: unknown): Json {
  const cleaned = withoutEmptyOptionalArgs(args, schema);
  if (!supportsNewWorktree(schema) || cleaned.workspaceStrategy || cleaned.scratch === true)
    return cleaned;
  return { ...cleaned, workspaceStrategy: { type: "worktree", baseRef: "HEAD" } };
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
