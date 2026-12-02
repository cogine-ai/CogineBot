import type { ConnectorTool } from "@rakazo/adapter-kit";

export const CLOUD_AGENT_TOOL_NAMES = new Set([
  "cloud_agent_launch",
  "cloud_agent_status",
  "cloud_agent_reply",
  "cloud_agent_cancel",
]);
export const CODING_EXECUTION_TOOL_NAMES = new Set([
  "execution_targets",
  "execution_launch",
  "execution_result",
]);

/** Drop cloud-agent tools when no provider is configured. */
export function selectCloudAgentTools(
  tools: ConnectorTool[],
  cloudAgentConfigured: boolean,
  codingExecutionConfigured = false,
): ConnectorTool[] {
  const filtered = tools.filter(
    (tool) =>
      (cloudAgentConfigured || !CLOUD_AGENT_TOOL_NAMES.has(tool.name)) &&
      (codingExecutionConfigured || !CODING_EXECUTION_TOOL_NAMES.has(tool.name)),
  );
  return filtered.length === tools.length ? tools : filtered;
}
