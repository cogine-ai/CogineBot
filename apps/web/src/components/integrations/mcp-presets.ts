import type { McpTransport } from "@rakazo/contracts";

export type McpServerPreset = {
  id: string;
  label: string;
  name: string;
  transport: McpTransport;
  endpoint: string;
  authentication: "none" | "bearer" | "header";
  hintKind: "public" | "oauth" | "feishu_local";
  localOnly?: boolean;
  commandHint?: string;
};

export const MCP_SERVER_PRESETS: readonly McpServerPreset[] = [
  {
    id: "feishu",
    label: "Feishu / Lark",
    name: "Feishu MCP",
    transport: "streamable_http",
    endpoint: "http://127.0.0.1:3005/mcp",
    authentication: "none",
    hintKind: "feishu_local",
    localOnly: true,
    commandHint:
      "npx -y @larksuiteoapi/lark-mcp mcp -a <APP_ID> -s <APP_SECRET> -m streamable --host 127.0.0.1 -p 3005",
  },
  {
    id: "github",
    label: "GitHub",
    name: "GitHub",
    transport: "streamable_http",
    endpoint: "https://api.githubcopilot.com/mcp/",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "notion",
    label: "Notion",
    name: "Notion",
    transport: "streamable_http",
    endpoint: "https://mcp.notion.com/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "linear",
    label: "Linear",
    name: "Linear",
    transport: "streamable_http",
    endpoint: "https://mcp.linear.app/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "figma",
    label: "Figma",
    name: "Figma",
    transport: "streamable_http",
    endpoint: "https://mcp.figma.com/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "atlassian",
    label: "Atlassian (Jira & Confluence)",
    name: "Atlassian",
    transport: "streamable_http",
    endpoint: "https://mcp.atlassian.com/v2/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "asana",
    label: "Asana",
    name: "Asana",
    transport: "streamable_http",
    endpoint: "https://mcp.asana.com/v2/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "sentry",
    label: "Sentry",
    name: "Sentry",
    transport: "streamable_http",
    endpoint: "https://mcp.sentry.dev/mcp",
    authentication: "none",
    hintKind: "oauth",
  },
  {
    id: "cloudflare",
    label: "Cloudflare Docs",
    name: "Cloudflare Docs",
    transport: "streamable_http",
    endpoint: "https://docs.mcp.cloudflare.com/mcp",
    authentication: "none",
    hintKind: "public",
  },
  {
    id: "deepwiki",
    label: "DeepWiki",
    name: "DeepWiki",
    transport: "streamable_http",
    endpoint: "https://mcp.deepwiki.com/mcp",
    authentication: "none",
    hintKind: "public",
  },
  {
    id: "context7",
    label: "Context7",
    name: "Context7",
    transport: "streamable_http",
    endpoint: "https://mcp.context7.com/mcp",
    authentication: "none",
    hintKind: "public",
  },
];
