import type { AgentSkillCatalogEntry, McpServer } from "@rakazo/contracts";

export type AppBundleCategory = "collaboration" | "knowledge" | "engineering" | "docs";

/** Server-owned sentinel command for the bundled first-party Feishu/Lark MCP runtime. */
export const BUILTIN_FEISHU_MCP_COMMAND = "builtin:feishu-mcp";

export interface AppBundleMcpFacet {
  readonly presetId: string;
  /** Exact lowercase hostnames for remote MCP servers belonging to this app. */
  readonly matchHostnames?: readonly string[];
  /** Case-insensitive tokens matched against server slug or display name. */
  readonly matchTokens: readonly string[];
  /** True when the official MCP currently runs as a local/self-hosted bridge. */
  readonly localBridge?: boolean;
}

export interface AppBundleMessagingFacet {
  readonly provider: "lark";
}

export interface AppBundleManifest {
  readonly appKey: string;
  readonly displayName: string;
  readonly iconId: string;
  /** Canonical connection-catalog app ID when this bundle represents the same app as a catalog tile. */
  readonly catalogAppId?: string;
  readonly category: AppBundleCategory;
  readonly summary: string;
  readonly facets: {
    readonly messaging?: AppBundleMessagingFacet;
    readonly mcp?: AppBundleMcpFacet;
    readonly skillKeywords: readonly string[];
  };
}

/**
 * Declarative open-source registry grouping orthogonal runtime capabilities
 * (IM Channel, MCP Server, Skills) into a single user-facing App view.
 *
 * Adding a new external app requires only a declarative entry here (and an optional
 * MCP preset / public GitHub Skill plugin) — zero changes to CogineBot core routing.
 */
export const BUILTIN_APP_BUNDLES: readonly AppBundleManifest[] = [
  {
    appKey: "feishu",
    displayName: "Feishu / Lark",
    iconId: "feishulark",
    catalogAppId: "feishulark",
    category: "collaboration",
    summary: "Chat channel, group bots, docs, sheets, and bitable tools",
    facets: {
      messaging: { provider: "lark" },
      mcp: {
        presetId: "feishu",
        matchTokens: ["feishu", "lark", "飞书"],
        localBridge: true,
      },
      skillKeywords: ["feishu", "lark", "飞书", "多维表格"],
    },
  },
  {
    appKey: "github",
    displayName: "GitHub",
    iconId: "github",
    catalogAppId: "github",
    category: "engineering",
    summary: "Repositories, pull requests, issues, and CI workflows via MCP",
    facets: {
      mcp: {
        presetId: "github",
        matchHostnames: ["api.githubcopilot.com"],
        matchTokens: ["github"],
      },
      skillKeywords: ["github", "pull request"],
    },
  },
  {
    appKey: "notion",
    displayName: "Notion",
    iconId: "notion",
    catalogAppId: "notion",
    category: "knowledge",
    summary: "Pages, databases, and workspace knowledge search via MCP",
    facets: {
      mcp: {
        presetId: "notion",
        matchHostnames: ["mcp.notion.com"],
        matchTokens: ["notion"],
      },
      skillKeywords: ["notion"],
    },
  },
  {
    appKey: "linear",
    displayName: "Linear",
    iconId: "linear",
    catalogAppId: "linear",
    category: "engineering",
    summary: "Issue tracking, cycles, and project workflows via MCP",
    facets: {
      mcp: {
        presetId: "linear",
        matchHostnames: ["mcp.linear.app"],
        matchTokens: ["linear"],
      },
      skillKeywords: ["linear"],
    },
  },
  {
    appKey: "figma",
    displayName: "Figma",
    iconId: "figma",
    catalogAppId: "figma",
    category: "engineering",
    summary: "Design files, components, tokens, and canvas inspection via MCP",
    facets: {
      mcp: {
        presetId: "figma",
        matchHostnames: ["mcp.figma.com"],
        matchTokens: ["figma"],
      },
      skillKeywords: ["figma"],
    },
  },
  {
    appKey: "atlassian",
    displayName: "Jira & Confluence",
    iconId: "jira",
    catalogAppId: "jira",
    category: "engineering",
    summary: "Jira issues, sprints, and Confluence pages via Atlassian MCP",
    facets: {
      mcp: {
        presetId: "atlassian",
        matchHostnames: ["mcp.atlassian.com"],
        matchTokens: ["atlassian", "jira", "confluence"],
      },
      skillKeywords: ["jira", "confluence", "atlassian"],
    },
  },
  {
    appKey: "asana",
    displayName: "Asana",
    iconId: "asana",
    catalogAppId: "asana",
    category: "collaboration",
    summary: "Projects, tasks, timelines, and team goals via MCP",
    facets: {
      mcp: {
        presetId: "asana",
        matchHostnames: ["mcp.asana.com"],
        matchTokens: ["asana"],
      },
      skillKeywords: ["asana"],
    },
  },
  {
    appKey: "sentry",
    displayName: "Sentry",
    iconId: "sentry",
    category: "engineering",
    summary: "Error triage, stack traces, and performance issues via MCP",
    facets: {
      mcp: {
        presetId: "sentry",
        matchHostnames: ["mcp.sentry.dev"],
        matchTokens: ["sentry"],
      },
      skillKeywords: ["sentry"],
    },
  },
  {
    appKey: "cloudflare",
    displayName: "Cloudflare Docs",
    iconId: "cloudflare",
    category: "docs",
    summary: "Cloudflare developer docs and Workers workflow prompts",
    facets: {
      mcp: {
        presetId: "cloudflare",
        matchHostnames: ["docs.mcp.cloudflare.com"],
        matchTokens: ["cloudflare"],
      },
      skillKeywords: ["cloudflare", "wrangler", "cloudflare workers"],
    },
  },
  {
    appKey: "deepwiki",
    displayName: "DeepWiki",
    iconId: "deepwiki",
    category: "docs",
    summary: "AI-indexed GitHub repository documentation and Q&A",
    facets: {
      mcp: {
        presetId: "deepwiki",
        matchHostnames: ["mcp.deepwiki.com"],
        matchTokens: ["deepwiki"],
      },
      skillKeywords: ["deepwiki"],
    },
  },
  {
    appKey: "context7",
    displayName: "Context7",
    iconId: "context7",
    category: "docs",
    summary: "Up-to-date library documentation lookup via MCP",
    facets: {
      mcp: {
        presetId: "context7",
        matchHostnames: ["mcp.context7.com"],
        matchTokens: ["context7"],
      },
      skillKeywords: ["context7"],
    },
  },
];

export type BundleMcpServerInput = Pick<
  McpServer,
  | "id"
  | "slug"
  | "name"
  | "endpoint"
  | "enabled"
  | "allowAllTools"
  | "allowedTools"
  | "allowServerGuidance"
  | "guidanceChanged"
  | "botScope"
  | "botIds"
  | "health"
> &
  Partial<Pick<McpServer, "oauthStatus" | "command">>;

export type BundleSkillInput = Pick<
  AgentSkillCatalogEntry,
  "id" | "name" | "description" | "source"
>;

export interface DerivedAppBundleState<
  TServer extends BundleMcpServerInput = BundleMcpServerInput,
  TSkill extends BundleSkillInput = BundleSkillInput,
> {
  readonly manifest: AppBundleManifest;
  readonly connected: boolean;
  readonly messagingConnected: boolean;
  readonly mcpServers: readonly TServer[];
  readonly activeToolCount: number;
  readonly hasGuidanceDrift: boolean;
  readonly skills: readonly TSkill[];
}

const ASCII_TOKEN_RE = /^[a-z0-9][a-z0-9 ._-]*$/i;

const KNOWN_BUNDLE_HOSTS = new Map<string, string>(
  BUILTIN_APP_BUNDLES.flatMap((bundle) =>
    (bundle.facets.mcp?.matchHostnames ?? []).map(
      (host) => [host.toLowerCase(), bundle.appKey] as const,
    ),
  ),
);

function parseHttpHostname(endpoint: string | null | undefined): string | null {
  if (!endpoint || !URL.canParse(endpoint)) return null;
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.hostname.toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesToken(haystack: string, tokens: readonly string[]): boolean {
  const lower = haystack.toLowerCase();
  return tokens.some((token) => {
    const normalized = token.trim().toLowerCase();
    if (!normalized) return false;
    if (ASCII_TOKEN_RE.test(normalized)) {
      const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(normalized)}(?![a-z0-9])`, "i");
      return pattern.test(lower);
    }
    return lower.includes(normalized);
  });
}

export function matchMcpServersForBundle<TServer extends BundleMcpServerInput>(
  manifest: AppBundleManifest,
  servers: readonly TServer[],
): TServer[] {
  const mcp = manifest.facets.mcp;
  if (!mcp) return [];
  const hostSet = new Set((mcp.matchHostnames ?? []).map((host) => host.toLowerCase()));
  return servers.filter((server) => {
    if (server.command?.trim() === BUILTIN_FEISHU_MCP_COMMAND) {
      return manifest.appKey === "feishu";
    }
    const host = parseHttpHostname(server.endpoint);
    if (host) {
      if (hostSet.has(host)) return true;
      const hostOwner = KNOWN_BUNDLE_HOSTS.get(host);
      if (hostOwner && hostOwner !== manifest.appKey) return false;
    }
    return matchesToken(`${server.slug} ${server.name}`, mcp.matchTokens);
  });
}

export function matchSkillsForBundle<TSkill extends BundleSkillInput>(
  manifest: AppBundleManifest,
  skills: readonly TSkill[],
): TSkill[] {
  const keywords = manifest.facets.skillKeywords;
  if (keywords.length === 0) return [];
  return skills.filter((skill) => matchesToken(`${skill.name} ${skill.description}`, keywords));
}

function isServerOperational(server: BundleMcpServerInput): boolean {
  if (!server.enabled) return false;
  if (server.health?.status === "error") return false;
  if (server.oauthStatus === "reconnect" || server.oauthStatus === "unknown") return false;
  return true;
}

export function deriveAppBundleState<
  TServer extends BundleMcpServerInput,
  TSkill extends BundleSkillInput,
>(
  manifest: AppBundleManifest,
  sources: {
    mcpServers: readonly TServer[];
    messagingConnectedProviders?: ReadonlySet<string>;
    skills: readonly TSkill[];
  },
): DerivedAppBundleState<TServer, TSkill> {
  const mcpServers = matchMcpServersForBundle(manifest, sources.mcpServers);
  const skills = matchSkillsForBundle(manifest, sources.skills);
  const messagingProvider = manifest.facets.messaging?.provider;
  const messagingConnected = Boolean(
    messagingProvider && sources.messagingConnectedProviders?.has(messagingProvider),
  );
  const activeToolCount = mcpServers.reduce((total, server) => {
    if (!isServerOperational(server)) return total;
    if (server.allowAllTools) return total + (server.health?.toolCount ?? 0);
    return total + server.allowedTools.length;
  }, 0);
  const hasGuidanceDrift = mcpServers.some(
    (server) => server.enabled && Boolean(server.guidanceChanged),
  );
  const connected = messagingConnected || mcpServers.some(isServerOperational);
  return {
    manifest,
    connected,
    messagingConnected,
    mcpServers,
    activeToolCount,
    hasGuidanceDrift,
    skills,
  };
}

export function filterAppBundleStates<T extends DerivedAppBundleState>(
  states: readonly T[],
  options: { query?: string; connectedOnly?: boolean } = {},
): T[] {
  const needle = (options.query ?? "").trim().toLowerCase();
  return states.filter((state) => {
    if (options.connectedOnly && !state.connected) return false;
    if (!needle) return true;
    const haystack = [
      state.manifest.appKey,
      state.manifest.displayName,
      state.manifest.summary,
      ...(state.manifest.facets.mcp?.matchTokens ?? []),
      ...state.manifest.facets.skillKeywords,
      ...state.mcpServers.map((server) => `${server.name} ${server.slug}`),
      ...state.skills.map((skill) => skill.name),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function findAppBundleManifest(appKey: string): AppBundleManifest | undefined {
  return BUILTIN_APP_BUNDLES.find((bundle) => bundle.appKey === appKey);
}
