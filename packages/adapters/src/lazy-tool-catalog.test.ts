import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { partitionTools } from "./builtin-tool-bridge.js";
import { sanitizeConnectorError } from "./connector-safety.js";
import {
  assertConnectorToolArgs,
  catalogEntries,
  catalogGroupLabel,
  DIRECT_TOOL_LIMIT,
  DIRECT_TOOL_SCHEMA_MAX_BYTES,
  disambiguateInstalledToolNames,
  executeLazyCatalogControl,
  fitsDirectToolBudget,
  formatNameIndexText,
  lazyCatalogTools,
  loadCatalogEntry,
  loadCatalogTools,
  NAME_INDEX_MAX_NAMES,
  rankCatalogEntries,
  resolveCatalogCall,
  SELECTED_SCHEMA_MAX_BYTES,
  searchCatalog,
  TOOL_SEARCH_LIMIT,
  uniquifyInstalledToolName,
} from "./lazy-tool-catalog.js";

function tools(count: number, group = "source"): ConnectorTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `tool_${String(index).padStart(2, "0")}`,
    description: "Shared catalog result",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    route: {
      connectorId: "test",
      resourceId: `source-${index}`,
      toolName: `tool-${index}`,
      catalogGroup: group,
    },
  }));
}

function multiGroupTools(): ConnectorTool[] {
  return [
    {
      name: "mcp__gmail__send",
      description: "Send mail",
      inputSchema: { type: "object", properties: { to: { type: "string" } } },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "send",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__read",
      description: "Read mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "read",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__list",
      description: "List mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "list",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__hubspot__list_contacts",
      description: "List contacts",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "list_contacts",
        catalogGroup: "hubspot",
      },
    },
    {
      name: "mcp__hubspot__get_deal",
      description: "Get deal",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "get_deal",
        catalogGroup: "hubspot",
      },
    },
  ];
}

function serverTools(slug: string, tools: Array<[string, string]>): ConnectorTool[] {
  return tools.map(([toolName, description]) => ({
    name: `mcp__${slug}__${toolName}`,
    description,
    inputSchema: { type: "object", properties: {} },
    route: { connectorId: "mcp", resourceId: `srv-${slug}`, toolName, catalogGroup: slug },
  }));
}

const linearTools = serverTools("linear", [
  ["create_attachment", "Create an attachment on an issue"],
  ["create_document", "Create a document"],
  ["delete_attachment", "Delete an attachment"],
  ["get_document", "Retrieve a document"],
  ["get_issue", "Retrieve an issue by id"],
  ["get_project", "Retrieve a project"],
  ["get_team", "Retrieve a team"],
  ["list_comments", "List comments on an issue"],
  ["list_issues", "List issues in the workspace"],
  ["list_projects", "List projects in the workspace"],
  ["list_teams", "List teams"],
  ["save_comment", "Create or update a comment on an issue"],
  ["save_issue", "Create or update an issue"],
]);

const githubTools = serverTools("github", [
  ["create_pull_request", "Create a new pull request in a GitHub repository"],
  ["get_file_contents", "Get the contents of a file or directory"],
  ["issue_read", "Get information about a specific issue"],
  ["list_pull_requests", "List pull requests in a GitHub repository"],
  ["merge_pull_request", "Merge a pull request"],
  ["pull_request_read", "Get information on a specific pull request"],
  ["search_code", "Search code across repositories"],
]);

describe("lazy tool catalog", () => {
  it("exposes tools directly at the limit and switches to lazy wrappers above it", () => {
    expect(tools(DIRECT_TOOL_LIMIT)).toHaveLength(20);
    expect(tools(DIRECT_TOOL_LIMIT + 1)).toHaveLength(21);
    expect(lazyCatalogTools("connectors", "mcp", "MCP")).toHaveLength(3);
    expect(lazyCatalogTools("installed", "installed", "API").map((tool) => tool.name)).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
    expect(lazyCatalogTools("connectors", "mcp", "MCP").map((tool) => tool.name)).toEqual([
      "connectors_search_tools",
      "connectors_load_tool",
      "connectors_execute_tool",
    ]);
    expect(lazyCatalogTools("connectors", "mcp", "MCP")[0]?.description).toContain(
      "Empty query lists sources",
    );
    expect(lazyCatalogTools("connectors", "mcp", "MCP")[0]?.inputSchema).not.toMatchObject({
      required: expect.arrayContaining(["query"]),
    });
  });

  it("defers fat schemas exceeding DIRECT_TOOL_SCHEMA_MAX_BYTES even when tool count is <= DIRECT_TOOL_LIMIT", () => {
    const fatTools = Array.from({ length: 19 }, (_, index) => ({
      name: `mcp__feishu__tool_${index}`,
      description: `Feishu tool ${index}`,
      inputSchema: {
        type: "object",
        properties: {
          payload: { type: "string", description: "x".repeat(4_000) },
        },
      },
      route: {
        connectorId: "mcp",
        resourceId: "srv-1",
        toolName: `tool_${index}`,
        catalogGroup: "feishu",
      },
    }));
    expect(fatTools.length).toBeLessThanOrEqual(DIRECT_TOOL_LIMIT);
    expect(fitsDirectToolBudget(fatTools)).toBe(false);
    const partitioned = partitionTools(fatTools);
    expect(partitioned.deferred).toHaveLength(19);
    expect(partitioned.listed.map((tool) => tool.name)).toEqual(["find_tool", "use_tool"]);

    // Selecting only 4 compact tools keeps them within DIRECT_TOOL_SCHEMA_MAX_BYTES and direct.
    const compactSelection = fatTools.slice(0, 4).map((tool) => ({
      ...tool,
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    }));
    expect(DIRECT_TOOL_SCHEMA_MAX_BYTES).toBeGreaterThan(0);
    expect(fitsDirectToolBudget(compactSelection)).toBe(true);
    const directPartitioned = partitionTools(compactSelection);
    expect(directPartitioned.deferred).toHaveLength(0);
    expect(directPartitioned.listed).toHaveLength(4);

    // Empty arrays fit; circular/unserializable schemas fail closed into lazy deferral.
    expect(fitsDirectToolBudget([])).toBe(true);
    const circular: Record<string, unknown> = { type: "object" };
    circular.self = circular;
    expect(
      fitsDirectToolBudget([
        { name: "mcp__bad__circular", description: "", inputSchema: circular },
      ]),
    ).toBe(false);
  });

  it("embeds a compact name index in the search description when it fits", () => {
    const entries = catalogEntries(multiGroupTools());
    const [search] = lazyCatalogTools("connectors", "mcp", "MCP", entries);
    expect(search?.description).toContain("gmail:");
    expect(search?.description).toContain("list, read, send");
    expect(search?.description).toContain("hubspot:");
    expect(search?.description).toContain("get_deal, list_contacts");
    expect(search?.description).not.toContain("inputSchema");
    expect(search?.description).not.toContain("Send mail");
  });

  it("returns an empty catalog as an empty tool list", () => {
    expect(catalogEntries([])).toEqual([]);
    expect(searchCatalog([], { query: "anything" })).toEqual({ tools: [] });
  });

  it("matches query words separately and keeps an exact name first", () => {
    const entries = catalogEntries([...githubTools, ...linearTools]);
    const names = (query: string) => {
      const result = searchCatalog(entries, { query });
      return "tools" in result ? result.tools.map((tool) => tool.name) : [];
    };
    expect(names("github pull request get")[0]).toBe("mcp__github__pull_request_read");
    expect(names("linear project")).toEqual([
      "mcp__linear__get_project",
      "mcp__linear__list_projects",
    ]);
    expect(names("linear save issue")[0]).toBe("mcp__linear__save_issue");
    expect(names("save_issue")[0]).toBe("mcp__linear__save_issue");
    expect(names("issue_read")[0]).toBe("mcp__github__issue_read");
  });

  const insideWordNames = (query: string) => {
    const entries = catalogEntries([
      ...serverTools("gmail", [["send_message", "Send a message"]]),
      ...serverTools("jira", [
        ["getJiraIssue", "Fetch one issue"],
        ["searchJiraIssuesUsingJql", "Search issues"],
      ]),
    ]);
    const result = searchCatalog(entries, { query });
    return "tools" in result ? result.tools.map((tool) => tool.name) : [];
  };

  it("falls back to a match inside a source name when no word start matches", () => {
    expect(insideWordNames("mail")).toEqual(["mcp__gmail__send_message"]);
  });

  it("falls back to a match inside a camelCase tool name when no word start matches", () => {
    expect(insideWordNames("JiraIssue")[0]).toBe("mcp__jira__getJiraIssue");
  });

  it("keeps all-word matches ahead of partial matches before applying the limit", () => {
    const partial = serverTools(
      "records",
      Array.from({ length: 30 }, (_, index): [string, string] => [
        `read_${index}`,
        "Read a record",
      ]),
    );
    const complete = serverTools("records", [["z_invoice", "Read invoice"]]);
    const entries = catalogEntries([...partial, ...complete]);
    const ranked = rankCatalogEntries(entries, "read invoice", 1);
    expect(ranked).toEqual({ hits: [entries.at(-1)!], complete: true });
    expect(rankCatalogEntries([...entries].reverse(), "read invoice", 1)).toEqual(ranked);
    expect(searchCatalog(entries, { query: "read invoice", limit: 1 })).toEqual({
      tools: [
        {
          id: entries.at(-1)!.id,
          name: "mcp__records__z_invoice",
          description: "Read invoice",
          readOnly: false,
        },
      ],
    });
  });

  it("returns only caller-scoped entries with stable tie order and an explicit completeness result", () => {
    const entries = catalogEntries(
      serverTools("records", [
        ["z_read", "Read a record"],
        ["a_read", "Read a record"],
      ]),
    );
    const result = rankCatalogEntries(entries, "read missing", 3);
    expect(result).toEqual({ hits: [entries[1]!, entries[0]!], complete: false });
    expect(rankCatalogEntries([...entries].reverse(), "read missing", 3)).toEqual(result);
    expect(rankCatalogEntries([], "read", 3)).toEqual({ hits: [], complete: false });
    expect(rankCatalogEntries(entries, "unknown", 3)).toEqual({ hits: [], complete: false });
    expect(searchCatalog(entries, { group: "missing", query: "read" })).toEqual({ tools: [] });
  });

  it("lists grouped names for an empty query without dumping schemas", () => {
    const result = searchCatalog(catalogEntries(multiGroupTools()), {});
    expect(result).toEqual({
      index: [
        { group: "gmail", names: ["list", "read", "send"] },
        { group: "hubspot", names: ["get_deal", "list_contacts"] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("inputSchema");
    expect(JSON.stringify(result)).not.toContain("Send mail");
  });

  it("expands one group to its names", () => {
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["list", "read", "send"],
    });
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "missing" })).toEqual({
      group: "missing",
      names: [],
      error: "Unknown or empty group",
    });
  });

  it("keeps case-distinct group labels separate when filtering", () => {
    const mixed = [
      ...tools(2, "Gmail").map((tool, index) => ({
        ...tool,
        name: `Upper_${index}`,
        route: { ...tool.route!, toolName: `Upper_${index}` },
      })),
      ...tools(2, "gmail").map((tool, index) => ({
        ...tool,
        name: `lower_${index}`,
        route: { ...tool.route!, toolName: `lower_${index}` },
      })),
    ];
    const entries = catalogEntries(mixed);
    expect(searchCatalog(entries, { group: "Gmail" })).toEqual({
      group: "Gmail",
      names: ["Upper_0", "Upper_1"],
    });
    expect(searchCatalog(entries, { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["lower_0", "lower_1"],
    });
    const listed = searchCatalog(entries, {});
    expect("index" in listed && listed.index).toEqual(
      [
        { group: "Gmail", names: ["Upper_0", "Upper_1"] },
        { group: "gmail", names: ["lower_0", "lower_1"] },
      ].sort((left, right) => left.group.localeCompare(right.group)),
    );
  });

  it("returns a group count when expanding an over-budget source", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: "big",
        toolName: `tool_${index}`,
        catalogGroup: "huge",
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, { group: "huge" });
    expect(result).toEqual({
      group: "huge",
      count: NAME_INDEX_MAX_NAMES + 5,
      hint: "Pass query to search within this source.",
    });
    expect(JSON.stringify(result)).not.toContain("secretShape");
    expect(JSON.stringify(result)).not.toContain("tool_0");
    const searched = searchCatalog(entries, { group: "huge", query: "tool_0" });
    expect("tools" in searched && searched.tools.map((item) => item.name)).toEqual(["tool_0"]);
  });

  it("returns groups with counts when the name index exceeds budget", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: `src-${index}`,
        toolName: `tool_${index}`,
        catalogGroup: `group_${Math.floor(index / 50)}`,
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, {});
    expect(result).toMatchObject({
      hint: "Pass group to list names in one source.",
    });
    expect("groups" in result && result.groups.every((item) => item.count > 0)).toBe(true);
    expect("index" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secretShape");
    const [search] = lazyCatalogTools("connectors", "mcp", "MCP", entries);
    expect(search?.description).toContain("Empty query lists sources");
    expect(search?.description).not.toContain("tool_0");
  });

  it("filters query search by group and keeps schema-free hits", () => {
    const catalog = tools(25, "alpha").concat(tools(5, "beta"));
    const first = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });
    const second = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });

    expect(first).toEqual(second);
    expect("tools" in first && first.tools).toHaveLength(5);
    expect("tools" in first && first.tools.every((item) => item.name.startsWith("tool_"))).toBe(
      true,
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("caps and stably orders schema-free search results", () => {
    const catalog = tools(25);
    const first = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });
    const second = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });

    expect("tools" in first && first.tools).toHaveLength(TOOL_SEARCH_LIMIT);
    expect(first).toEqual(second);
    expect("tools" in first && first.tools.map((item) => item.name)).toEqual(
      [...(("tools" in first && first.tools.map((item) => item.name)) || [])].sort((left, right) =>
        left.localeCompare(right),
      ),
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("rejects an untrusted selected schema above the byte ceiling", () => {
    const entries = catalogEntries([
      {
        name: "oversized",
        description: "Oversized schema",
        inputSchema: { type: "object", description: "x".repeat(SELECTED_SCHEMA_MAX_BYTES) },
      },
    ]);

    expect(() => loadCatalogEntry(entries, { id: "oversized" })).toThrow("schema is too large");
  });

  it("caps load descriptions like search", () => {
    const long = "d".repeat(600);
    const entries = catalogEntries([
      {
        name: "verbose",
        description: long,
        inputSchema: { type: "object", properties: {} },
        route: { connectorId: "test", resourceId: "src", toolName: "verbose" },
      },
    ]);
    const entry = loadCatalogEntry(entries, { id: "src:verbose" });
    expect(entry.tool.description).toHaveLength(600);
    const hits = searchCatalog(entries, { query: "verbose" });
    expect("tools" in hits && hits.tools[0]?.description).toHaveLength(500);
  });

  it("loads by exposed tool name as well as catalog id", () => {
    const entries = catalogEntries(multiGroupTools());
    expect(loadCatalogEntry(entries, { id: "mcp__gmail__send" }).tool.name).toBe(
      "mcp__gmail__send",
    );
    expect(loadCatalogEntry(entries, { id: "srv-gmail:send" }).tool.name).toBe("mcp__gmail__send");
    expect(() => loadCatalogEntry(entries, { id: "send" })).toThrow(/unknown/i);
    expect(() => loadCatalogEntry(entries, { id: "missing" })).toThrow(/unknown/i);
  });

  it("does not execute args when JSON Schema is unsupported", async () => {
    const entries = catalogEntries([
      {
        name: "exotic",
        description: "Unsupported schema",
        // unevaluatedProperties is rejected by z.fromJSONSchema
        inputSchema: {
          type: "object",
          properties: { payload: { type: "string" } },
          unevaluatedProperties: false,
        },
        route: { connectorId: "test", resourceId: "src", toolName: "exotic" },
      },
    ]);

    const executeResolved = vi.fn(async function* () {
      yield { type: "result" as const, data: "executed" };
    });
    const execute = async () => {
      for await (const _event of executeLazyCatalogControl(
        {
          tool: "wrapper",
          args: { id: "src:exotic", arguments: { payload: "raw-bytes", extra: true } },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
        executeResolved,
      )) {
        // Consume the catalog execution path.
      }
    };

    await expect(execute()).rejects.toThrow();
    expect(executeResolved).not.toHaveBeenCalled();
  });

  it("still rejects non-object args and unknown ids", () => {
    const entries = catalogEntries(tools(1));
    expect(() =>
      resolveCatalogCall(
        {
          tool: "wrapper",
          args: { id: "missing", arguments: {} },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
      ),
    ).toThrow("unknown or not authorized");
    expect(() =>
      resolveCatalogCall(
        {
          tool: "wrapper",
          args: { id: "source-0:tool-0", arguments: ["not-an-object"] },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
      ),
    ).toThrow("must be an object");
  });

  it("rejects persisted bound args that no longer match the live schema", () => {
    const schema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { value: "ok" })).not.toThrow();
    expect(() => assertConnectorToolArgs(schema, { value: 1 })).toThrow(/invalid/i);
    expect(() => assertConnectorToolArgs(schema, {})).toThrow(/invalid/i);
  });

  it("rejects schemas that combine patternProperties with additionalProperties false", () => {
    const schema = {
      type: "object",
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { "x-a": "ok" })).toThrow(
      /patternProperties with additionalProperties false/,
    );
  });

  it("uniquifies installed tool names across installs", () => {
    expect(uniquifyInstalledToolName("install-A", "delete_item")).toBe(
      "installed__install-A__delete_item",
    );
    expect(uniquifyInstalledToolName("install-B", "delete_item")).toBe(
      "installed__install-B__delete_item",
    );
  });

  it("only prefixes installed names when they collide across installs", () => {
    const tools = disambiguateInstalledToolNames([
      {
        name: "unique_op",
        description: "Only on A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "unique_op" },
      },
      {
        name: "delete_item",
        description: "On A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "delete_item" },
      },
      {
        name: "delete_item",
        description: "On B",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-B", toolName: "delete_item" },
      },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "unique_op",
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);
  });

  it("labels nameless installs with kind and a short id", () => {
    expect(catalogGroupLabel("Gmail", "api", "abcdefghij")).toBe("Gmail");
    expect(catalogGroupLabel("  ", "api", "abcdefghij")).toBe("api-abcdefgh");
    expect(catalogGroupLabel(undefined, "mcp", "xyz")).toBe("mcp-xyz");
  });

  it("formats a compact text index for descriptions", () => {
    expect(
      formatNameIndexText([
        { group: "gmail", names: ["list", "read", "send"] },
        { group: "hubspot", names: ["get_deal", "list_contacts"] },
      ]),
    ).toBe("gmail:\n  list, read, send\nhubspot:\n  get_deal, list_contacts");
  });
});

describe("loading catalog tools by id", () => {
  it("returns the tools whose exact id is named, in catalog order", () => {
    const entries = catalogEntries(tools(5));
    expect(
      loadCatalogTools(entries, ["source-3:tool-3", "source-1:tool-1", "source-9:tool-9"]).map(
        (tool) => tool.name,
      ),
    ).toEqual(["tool_01", "tool_03"]);
  });

  it("does not match by name, so only an id the catalog handed out works", () => {
    expect(loadCatalogTools(catalogEntries(tools(3)), ["tool_01", "source-1"])).toEqual([]);
  });

  it("leaves out a tool whose schema is too large to load", () => {
    const [small, large] = tools(2);
    const oversized = {
      ...large!,
      inputSchema: { type: "object", description: "x".repeat(SELECTED_SCHEMA_MAX_BYTES) },
    };
    expect(
      loadCatalogTools(catalogEntries([small!, oversized]), ["source-0:tool-0", "source-1:tool-1"]),
    ).toEqual([small]);
  });
});

describe("catalog aliases and account identity", () => {
  function entryTool(
    name = "mcp__source__read/file",
    group = "資料 / Ops__Team",
    resourceId = "source",
  ): ConnectorTool {
    return {
      name,
      description: "Read a record",
      inputSchema: { type: "object", properties: {} },
      route: { connectorId: "mcp", resourceId, toolName: "read:file", catalogGroup: group },
    };
  }

  it("uses native account identity while preserving other provider and accountless IDs", () => {
    const base = entryTool();
    const tools = [
      ...["account:a", "account:b"].map((connectionId) => ({
        ...base,
        name: `native_${connectionId}`,
        route: { ...base.route!, connectorId: "native", connectionId },
      })),
      {
        ...base,
        name: "pipedream",
        route: { ...base.route!, connectorId: "pipedream", connectionId: "account:a" },
      },
      { ...base, name: "accountless", route: { ...base.route!, connectorId: "native" } },
    ];
    expect(catalogEntries(tools).map((entry) => entry.id)).toEqual([
      "source:account%3Aa:read%3Afile",
      "source:account%3Ab:read%3Afile",
      "source:read%3Afile",
      "source:read%3Afile",
    ]);
  });

  it("fails closed for duplicate exact IDs before considering names", () => {
    const entries = catalogEntries([entryTool("first"), entryTool("second")]);
    expect(() => loadCatalogEntry(entries, { id: "source:read%3Afile" })).toThrow(/ambiguous/i);
  });

  it("gives a unique exact ID priority over an exposed-name collision", () => {
    const first = entryTool("first");
    const second = entryTool("source:read%3Afile", "other", "second");
    expect(
      loadCatalogEntry(catalogEntries([first, second]), { id: "source:read%3Afile" }).tool,
    ).toBe(first);
  });

  it.each([":", "/", "__"])("loads qualified short and full names with %s", (separator) => {
    const tool = entryTool();
    const entries = catalogEntries([tool]);
    for (const suffix of ["read:file", encodeURIComponent("read:file"), tool.name]) {
      expect(
        loadCatalogEntry(entries, { id: `  資料 / oPS__tEAM${separator}${suffix}  ` }).tool,
      ).toBe(tool);
    }
    expect(() =>
      loadCatalogEntry(entries, {
        id: `${entries[0]!.group}${separator}${encodeURIComponent(tool.name)}`,
      }),
    ).toThrow(/unknown/i);
  });

  it("does not add bare short names, dot qualification, or direct-name normalization", () => {
    const tool = entryTool();
    const entries = catalogEntries([tool]);
    for (const id of [
      "read:file",
      `${entries[0]!.group}.read:file`,
      ` ${tool.name} `,
      `${entries[0]!.group}:read%ZZ`,
    ]) {
      expect(() => loadCatalogEntry(entries, { id })).toThrow(/unknown/i);
    }
    const literal = entryTool("literal.name", "literal");
    expect(loadCatalogEntry(catalogEntries([literal]), { id: "literal.name" }).tool).toBe(literal);
    expect(() =>
      loadCatalogEntry(catalogEntries([entryTool("accented", "Café")]), {
        id: "Cafe\u0301:read:file",
      }),
    ).toThrow(/unknown/i);
  });

  it("combines exposed-name and qualified-name matches instead of preferring one", () => {
    const entries = catalogEntries([
      entryTool("Source:read:file", "other", "one"),
      entryTool("second", "Source", "two"),
    ]);
    expect(() => loadCatalogEntry(entries, { id: "Source:read:file" })).toThrow(/ambiguous/i);
  });

  it("treats case-folded qualified group matches as one ambiguous candidate set", () => {
    const entries = catalogEntries([
      entryTool("first", "Source", "one"),
      entryTool("second", "source", "two"),
    ]);
    expect(() => loadCatalogEntry(entries, { id: "SOURCE:read:file" })).toThrow(/ambiguous/i);
    expect(searchCatalog(entries, { group: "Source" })).toEqual({
      group: "Source",
      names: ["read:file"],
    });
  });

  it("combines literal and decoded short-name aliases before deciding uniqueness", () => {
    const literal = entryTool("literal", "Source", "one");
    literal.route!.toolName = "read%2Ffile";
    const decoded = entryTool("decoded", "Source", "two");
    decoded.route!.toolName = "read/file";
    expect(() =>
      loadCatalogEntry(catalogEntries([literal, decoded]), { id: "Source:read%2Ffile" }),
    ).toThrow(/ambiguous/i);
    const same = entryTool("read:file", "Source");
    expect(loadCatalogEntry(catalogEntries([same]), { id: "Source:read:file" }).tool).toBe(same);
  });

  it("returns canonical identity when loading through a qualified alias", async () => {
    const entries = catalogEntries([entryTool()]);
    const events = [];
    for await (const event of executeLazyCatalogControl(
      {
        tool: "connectors_load_tool",
        route: { connectorId: "mcp", toolName: "__catalog_load" },
        args: { id: "資料 / Ops__Team/read:file" },
        executionId: "load",
      },
      entries,
      async function* () {},
    ))
      events.push(event);
    expect(events).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ id: "source:read%3Afile" }) }),
    ]);
  });

  it("keeps authorized ambiguity IDs complete through the final error sanitizer", () => {
    const entries = catalogEntries(
      Array.from({ length: 7 }, (_, index) =>
        entryTool(`tool_${index}`, "Shared", `resource-${index}-${"r".repeat(450)}`),
      ),
    );
    let error: unknown;
    try {
      loadCatalogEntry(entries, { id: "Shared:read:file" });
    } catch (caught) {
      error = caught;
    }
    const message = sanitizeConnectorError(error);
    expect(message).toMatch(/ambiguous/i);
    const ids = message.split("ids: ")[1]!.split(", ");
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(entries.map((entry) => entry.id)).toContain(id);
    expect(message.length).toBeLessThan(2000);
  });
});
