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
