import type { McpServerConfigInput, McpTransport } from "@rakazo/contracts";

const MAX_MCP_SLUG_LENGTH = 64;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

export function deriveMcpSlug(name: string): string {
  const trimmed = name.trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, MAX_MCP_SLUG_LENGTH);
  // Names with non-ASCII characters (e.g. "飞书 MCP" vs "钉钉 MCP") otherwise
  // collapse to the same ASCII fragment ("mcp"). Append a deterministic short
  // hash of the full name so distinct non-ASCII names produce distinct slugs
  // while leaving pure-ASCII names unchanged.
  if (Array.from(trimmed).some((ch) => ch.charCodeAt(0) > 0x7f)) {
    const suffix = fnv1aHex(trimmed.toLowerCase());
    const prefix =
      (ascii || "mcp")
        .slice(0, MAX_MCP_SLUG_LENGTH - suffix.length - 1)
        .replace(/^[-_]+|[-_]+$/g, "") || "mcp";
    return `${prefix}-${suffix}`;
  }
  return ascii || `mcp-${Date.now()}`;
}

// Both clients send exactly the active transport's credentials. The legacy
// combined web form can provide both a bearer token and a custom header.
export function mcpServerConfig(input: {
  name: string;
  transport: McpTransport;
  endpoint: string;
  command: string;
  args: string;
  secret?: string;
  headerName?: string;
  headerValue?: string;
  verbatimResults: boolean;
}): McpServerConfigInput {
  const common = {
    name: input.name.trim(),
    slug: deriveMcpSlug(input.name),
    description: "",
    enabled: true,
    verbatimResults: input.verbatimResults,
    ...(input.secret ? { secret: input.secret } : {}),
  };
  if (input.transport === "stdio")
    return {
      ...common,
      transport: input.transport,
      command: input.command.trim(),
      args: input.args.split(/\s+/).filter(Boolean),
      env: {},
    };
  return {
    ...common,
    transport: input.transport,
    endpoint: input.endpoint.trim(),
    headers: input.headerValue?.trim()
      ? { [input.headerName?.trim() || "Authorization"]: input.headerValue.trim() }
      : {},
  };
}
