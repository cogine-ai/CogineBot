import { describe, expect, it } from "vitest";
import {
  BUILTIN_APP_BUNDLES,
  BUILTIN_FEISHU_MCP_COMMAND,
  type BundleMcpServerInput,
  deriveAppBundleState,
  filterAppBundleStates,
  findAppBundleManifest,
} from "./app-bundles.js";

function makeServer(overrides: Partial<BundleMcpServerInput> = {}): BundleMcpServerInput {
  return {
    id: "srv-1",
    slug: "demo",
    name: "Demo",
    endpoint: "https://example.test/mcp",
    enabled: true,
    allowAllTools: false,
    allowedTools: [],
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "all",
    botIds: [],
    health: { status: "ok", message: null, code: null, toolCount: 5, checkedAt: null },
    ...overrides,
  };
}

describe("app-bundles", () => {
  it("derives orthogonal Feishu messaging, MCP tools, guidance drift, and skills without coupling", () => {
    const feishu = findAppBundleManifest("feishu")!;
    const servers = [
      makeServer({
        id: "srv-feishu",
        slug: "mcp",
        name: "飞书 MCP",
        endpoint: "http://127.0.0.1:3005/mcp",
        allowAllTools: true,
        guidanceChanged: true,
        health: { status: "ok", message: null, code: null, toolCount: 19, checkedAt: null },
      }),
      // Unrelated localhost server must NOT match Feishu just because it uses 127.0.0.1.
      makeServer({
        id: "srv-other-local",
        slug: "local-notes",
        name: "Local Notes",
        endpoint: "http://127.0.0.1:4000/mcp",
      }),
    ];
    const skills = [
      {
        id: "sk-1",
        name: "飞书多维表格助手",
        description: "操作飞书表格",
        source: "plugin" as const,
      },
      {
        id: "sk-2",
        name: "Git PR Checklist",
        description: "Review PRs",
        source: "builtin" as const,
      },
    ];

    const state = deriveAppBundleState(feishu, {
      mcpServers: servers,
      messagingConnectedProviders: new Set(["lark"]),
      skills,
    });
    expect(state.connected).toBe(true);
    expect(state.messagingConnected).toBe(true);
    expect(state.mcpServers.map((s) => s.id)).toEqual(["srv-feishu"]);
    expect(state.activeToolCount).toBe(19);
    expect(state.hasGuidanceDrift).toBe(true);
    expect(state.skills.map((s) => s.id)).toEqual(["sk-1"]);
  });

  it("matches remote MCP servers by canonical hostname even with custom Chinese display names", () => {
    const deepwiki = findAppBundleManifest("deepwiki")!;
    const servers = [
      makeServer({
        id: "srv-dw",
        slug: "docs-a1b2c3",
        name: "仓库文档助手",
        endpoint: "https://mcp.deepwiki.com/mcp",
        allowAllTools: false,
        allowedTools: ["read_wiki_structure"],
      }),
    ];
    const state = deriveAppBundleState(deepwiki, { mcpServers: servers, skills: [] });
    expect(state.connected).toBe(true);
    expect(state.mcpServers.map((s) => s.id)).toEqual(["srv-dw"]);
    expect(state.activeToolCount).toBe(1);
  });

  it("filters bundles cleanly by search query (English/Chinese) and connectedOnly", () => {
    const states = BUILTIN_APP_BUNDLES.map((bundle) =>
      deriveAppBundleState(bundle, {
        mcpServers: [
          makeServer({
            id: "srv-cf",
            slug: "cloudflare-1",
            name: "Cloudflare 文档",
            endpoint: "https://docs.mcp.cloudflare.com/mcp",
          }),
        ],
        messagingConnectedProviders: new Set(["lark"]),
        skills: [],
      }),
    );

    expect(
      filterAppBundleStates(states, { connectedOnly: true }).map((s) => s.manifest.appKey),
    ).toEqual(["feishu", "cloudflare"]);
    expect(filterAppBundleStates(states, { query: "飞书" }).map((s) => s.manifest.appKey)).toEqual([
      "feishu",
    ]);
    expect(
      filterAppBundleStates(states, { query: "workers" }).map((s) => s.manifest.appKey),
    ).toEqual(["cloudflare"]);
  });

  it("avoids substring false positives, non-HTTP URLs, and cross-bundle host hijacking", () => {
    const feishu = findAppBundleManifest("feishu")!;
    const linear = findAppBundleManifest("linear")!;
    const cloudflare = findAppBundleManifest("cloudflare")!;
    const notion = findAppBundleManifest("notion")!;

    const trickyServers = [
      makeServer({
        id: "srv-clark",
        slug: "clark-db",
        name: "Clark Analytics",
        endpoint: "https://clark.example.com/mcp",
      }),
      makeServer({
        id: "srv-nonlinear",
        slug: "nonlinear-opt",
        name: "Nonlinear Solver",
        endpoint: "https://solver.example.com/mcp",
      }),
      makeServer({
        id: "srv-coworkers",
        slug: "coworkers-dir",
        name: "Coworkers Directory",
        endpoint: "https://dir.example.com/mcp",
      }),
      makeServer({
        id: "srv-ftp-notion",
        slug: "files",
        name: "Files",
        endpoint: "ftp://mcp.notion.com/mcp",
      }),
      // Server pointing at Notion's canonical host with "Lark" in display name belongs ONLY to Notion.
      makeServer({
        id: "srv-notion-named-lark",
        slug: "lark-bridge",
        name: "Lark Notion Sync",
        endpoint: "https://mcp.notion.com/mcp",
      }),
    ];
    const trickySkills = [
      {
        id: "sk-clark",
        name: "Clark Notes",
        description: "Notes for Clark",
        source: "user" as const,
      },
      {
        id: "sk-nonlinear",
        name: "Nonlinear Math",
        description: "Solver",
        source: "user" as const,
      },
      { id: "sk-coworkers", name: "Coworkers Guide", description: "Team", source: "user" as const },
    ];

    expect(
      deriveAppBundleState(feishu, { mcpServers: trickyServers, skills: trickySkills }).mcpServers,
    ).toEqual([]);
    expect(
      deriveAppBundleState(feishu, { mcpServers: trickyServers, skills: trickySkills }).skills,
    ).toEqual([]);
    expect(
      deriveAppBundleState(linear, { mcpServers: trickyServers, skills: trickySkills }).mcpServers,
    ).toEqual([]);
    expect(
      deriveAppBundleState(cloudflare, { mcpServers: trickyServers, skills: trickySkills })
        .mcpServers,
    ).toEqual([]);
    expect(
      deriveAppBundleState(notion, {
        mcpServers: trickyServers,
        skills: trickySkills,
      }).mcpServers.map((s) => s.id),
    ).toEqual(["srv-notion-named-lark"]);
  });

  it("only marks a bundle connected when at least one operational capability is active", () => {
    const deepwiki = findAppBundleManifest("deepwiki")!;
    const disabledServer = makeServer({
      id: "srv-disabled",
      slug: "deepwiki",
      name: "DeepWiki",
      endpoint: "https://mcp.deepwiki.com/mcp",
      enabled: false,
      allowAllTools: true,
    });
    const erroredServer = makeServer({
      id: "srv-err",
      slug: "deepwiki-2",
      name: "DeepWiki Broken",
      endpoint: "https://mcp.deepwiki.com/mcp",
      enabled: true,
      allowAllTools: true,
      health: {
        status: "error",
        message: "timeout",
        code: null,
        toolCount: 0,
        checkedAt: null,
      },
    });

    const uncertain = makeServer({
      ...disabledServer,
      id: "srv-unknown",
      enabled: true,
      oauthStatus: "unknown",
      health: { status: "ok", message: null, code: null, toolCount: 3, checkedAt: null },
    });
    const state = deriveAppBundleState(deepwiki, {
      mcpServers: [disabledServer, erroredServer, uncertain],
      skills: [],
    });
    expect(state.mcpServers).toHaveLength(3);
    expect(state.connected).toBe(false);
    expect(state.activeToolCount).toBe(0);
  });

  it("matches built-in Feishu sentinel command exclusively to Feishu and keeps all 11 bundles distinct", () => {
    expect(BUILTIN_APP_BUNDLES.length).toBeGreaterThanOrEqual(11);
    const builtinFeishu = makeServer({
      id: "srv-builtin-feishu",
      slug: "feishu-mcp",
      name: "My Custom Server",
      endpoint: null,
      command: BUILTIN_FEISHU_MCP_COMMAND,
      allowAllTools: true,
      health: { status: "ok", message: null, code: null, toolCount: 19, checkedAt: null },
    });
    const githubServer = makeServer({
      id: "srv-github",
      slug: "github",
      name: "GitHub",
      endpoint: "https://api.githubcopilot.com/mcp/",
    });
    const feishuState = deriveAppBundleState(findAppBundleManifest("feishu")!, {
      mcpServers: [builtinFeishu, githubServer],
      skills: [],
    });
    const githubState = deriveAppBundleState(findAppBundleManifest("github")!, {
      mcpServers: [builtinFeishu, githubServer],
      skills: [],
    });
    const deepwikiState = deriveAppBundleState(findAppBundleManifest("deepwiki")!, {
      mcpServers: [builtinFeishu, githubServer],
      skills: [],
    });

    expect(feishuState.mcpServers.map((s) => s.id)).toEqual(["srv-builtin-feishu"]);
    expect(githubState.mcpServers.map((s) => s.id)).toEqual(["srv-github"]);
    expect(deepwikiState.mcpServers).toEqual([]);
  });
});
