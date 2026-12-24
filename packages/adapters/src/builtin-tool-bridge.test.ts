import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  CORE_BUILTIN_TOOL_NAMES,
  FIND_TOOL,
  findTools,
  isDeferredTool,
  partitionTools,
  USE_TOOL,
} from "./builtin-tool-bridge.js";
import { agentConnectionTools, BUILTIN_AGENT_TOOL_NAMES } from "./builtin-tools.js";
import { selectBuiltinToolsForRun } from "./executor.js";
import { lazyCatalogTools, parseConnectorToolArgs } from "./lazy-tool-catalog.js";
import { describeToolActivity } from "./pi-runtime.js";

const ownerOptions = {
  graphicalToolsAllowed: false,
  groupId: null,
  trigger: "user",
  semanticMemoryEnabled: false,
  historyRetrievalEnabled: true,
  messagingChannelRun: false,
};
const ownerChat = selectBuiltinToolsForRun(ownerOptions);

const definitionBytes = (tools: readonly ConnectorTool[]) =>
  Buffer.byteLength(
    JSON.stringify(
      tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ),
  );

describe("built-in tool bridge", () => {
  it("lists a pinned smaller tool set on an owner chat run", () => {
    const { listed, deferred } = partitionTools(ownerChat, true);
    expect(listed.map((tool) => tool.name).sort()).toEqual([
      "ask_user",
      "find_tool",
      "holding_update",
      "message_bot",
      "message_user",
      "read_history",
      "remember",
      "request_takeover",
      "run_subagent",
      "schedule_list",
      "search_history",
      "skill_read",
      "use_tool",
      "web_fetch",
      "web_search",
    ]);
    expect(definitionBytes(listed)).toBeLessThanOrEqual(16_000);
    expect(definitionBytes(listed)).toBeLessThan(definitionBytes(ownerChat));
    expect(deferred.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "render_plot",
        "create_space",
        "list_secrets",
        "request_secret",
        "schedule_create",
        "schedule_update",
        "update_bot",
      ]),
    );
  });

  it("lists only core tools the run actually offered", () => {
    const search = ownerChat.find((tool) => tool.name === "web_search")!;
    const chart = ownerChat.find((tool) => tool.name === "render_plot")!;
    expect(partitionTools([search, chart]).listed.map((tool) => tool.name)).toEqual([
      "web_search",
      FIND_TOOL,
      USE_TOOL,
    ]);
    const offered = new Set(ownerChat.map((tool) => tool.name));
    for (const tool of partitionTools(ownerChat).listed) {
      if (tool.name !== FIND_TOOL && tool.name !== USE_TOOL)
        expect(offered.has(tool.name)).toBe(true);
    }
    expect(offered.has("connect_app")).toBe(false);
    expect(partitionTools(ownerChat).listed.some((tool) => tool.name === "connect_app")).toBe(
      false,
    );
  });

  it("lists app connection cards only when the runtime offers them and the bot permits them", () => {
    const options = { ...ownerOptions, appConnectionsEnabled: true };
    const partitioned = partitionTools(selectBuiltinToolsForRun(options));
    expect([...partitioned.listed, ...partitioned.deferred]).toContainEqual(
      expect.objectContaining({ name: "connect_app" }),
    );
    expect(
      selectBuiltinToolsForRun({ ...options, disabledBuiltinTools: ["connect_app"] }),
    ).not.toContainEqual(expect.objectContaining({ name: "connect_app" }));
  });

  it("exports an app-name pattern compatible with the runtime tool schema", () => {
    const options = { ...ownerOptions, appConnectionsEnabled: true };
    const definition = selectBuiltinToolsForRun(options).find(({ name }) => name === "connect_app");
    const properties = definition?.inputSchema.properties as { app: { pattern: string } };
    const pattern = new RegExp(properties.app.pattern);
    expect(pattern.test("Google Calendar")).toBe(true);
    expect(pattern.test("https://example.test/oauth")).toBe(false);
  });

  it("classifies only real built-ins and includes separately registered connection tools", () => {
    expect(isDeferredTool("ticket_create")).toBe(true);
    expect(isDeferredTool("holding_add")).toBe(true);
    expect(isDeferredTool("remember")).toBe(false);
    expect(isDeferredTool("holding_unknown")).toBe(false);
    expect(isDeferredTool("mcp__memory__save")).toBe(false);
    expect(isDeferredTool("shell", true)).toBe(true);
    for (const tool of agentConnectionTools) {
      expect(BUILTIN_AGENT_TOOL_NAMES.has(tool.name)).toBe(true);
      expect(isDeferredTool(tool.name)).toBe(true);
    }
    expect(partitionTools(agentConnectionTools).deferred).toEqual(agentConnectionTools);
  });

  it("lists every tool when none is deferred and adds no empty bridge", () => {
    const core = ownerChat.filter((tool) => CORE_BUILTIN_TOOL_NAMES.has(tool.name));
    expect(partitionTools(core)).toEqual({ listed: core, deferred: [] });
    expect(partitionTools([])).toEqual({ listed: [], deferred: [] });
    const external = lazyCatalogTools("connectors", "mcp", "MCP");
    expect(partitionTools(external)).toEqual({ listed: external, deferred: [] });
  });

  it("names deferred tools by area in find_tool without schemas", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const description = listed.find((tool) => tool.name === FIND_TOOL)!.description;
    for (const tool of deferred) expect(description).toContain(tool.name);
    expect(description).toContain("secrets:\n");
    expect(description).not.toContain("inputSchema");
    expect(listed.some((tool) => tool.name === USE_TOOL)).toBe(true);
  });

  it("finds exact names and ranks a query over names, descriptions and parameters", () => {
    const { deferred } = partitionTools(ownerChat);
    const plot = findTools(deferred, { names: ["render_plot", "shell", "nope"] });
    expect(plot.tools.map((tool) => tool.name)).toEqual(["render_plot"]);
    expect(plot.tools[0]).toEqual(
      expect.objectContaining({
        name: "render_plot",
        inputSchema: deferred.find((tool) => tool.name === "render_plot")!.inputSchema,
      }),
    );
    expect(plot.unknown).toEqual(["shell", "nope"]);

    const names = (query: string) => findTools(deferred, { query }).tools.map((tool) => tool.name);
    expect(names("chart")).toContain("render_plot");
    expect(names("new space")[0]).toBe("create_space");
    expect(names("saved credential names")[0]).toBe("list_secrets");
    expect(names("generate password")[0]).toBe("generate_secret");
    expect(names("update schedule")[0]).toBe("schedule_update");
    expect(names("schedule").length).toBeGreaterThanOrEqual(2);
    expect(findTools(deferred, { query: "zzzz" })).toEqual({
      tools: [],
      hint: expect.any(String),
    });
    expect(findTools(deferred, {})).toEqual({ tools: [], hint: expect.any(String) });
  });

  it("indexes parameter names but returns the original schema and description", () => {
    const tool: ConnectorTool = {
      name: "ticket_create",
      description: "Keep work",
      inputSchema: {
        type: "object",
        properties: { unique_payload: { type: "string", description: "Exact content" } },
        required: ["unique_payload"],
      },
    };
    const result = findTools(partitionTools([tool]).deferred, { query: "unique payload" });
    expect(result).toEqual({ tools: [tool] });
    expect(result.tools[0]!.inputSchema).toBe(tool.inputSchema);
  });

  it("keeps matches and index order stable across offered registration order", () => {
    const first = partitionTools(ownerChat);
    const second = partitionTools([...ownerChat].reverse());
    expect(findTools(first.deferred, { query: "schedule" })).toEqual(
      findTools(second.deferred, { query: "schedule" }),
    );
    expect(first.listed.find((tool) => tool.name === FIND_TOOL)).toEqual(
      second.listed.find((tool) => tool.name === FIND_TOOL),
    );
  });

  it("declares and validates discovery input limits", () => {
    const tool = partitionTools(ownerChat).listed.find((entry) => entry.name === FIND_TOOL)!;
    expect(tool.inputSchema.properties).toEqual({
      names: { type: "array", items: { type: "string", maxLength: 500 }, maxItems: 5 },
      group: { type: "string", maxLength: 200, description: "Domain/group name to browse" },
      query: { type: "string", maxLength: 200, description: "Words describing the task" },
    });
    const names = Array.from({ length: 5 }, () => "render_plot");
    expect(
      parseConnectorToolArgs(tool.inputSchema, {
        names,
        group: "g".repeat(200),
        query: "x".repeat(200),
      }),
    ).toEqual({
      names,
      group: "g".repeat(200),
      query: "x".repeat(200),
    });
    expect(() =>
      parseConnectorToolArgs(tool.inputSchema, { names: [...names, "extra"] }),
    ).toThrow();
    expect(() => parseConnectorToolArgs(tool.inputSchema, { names: ["n".repeat(501)] })).toThrow();
    expect(() => parseConnectorToolArgs(tool.inputSchema, { group: "g".repeat(201) })).toThrow();
    expect(() => parseConnectorToolArgs(tool.inputSchema, { query: "x".repeat(201) })).toThrow();
  });

  it("keeps external catalog tools listed and out of built-in discovery", () => {
    const external = lazyCatalogTools("connectors", "mcp", "MCP");
    const { listed, deferred } = partitionTools([...ownerChat, ...external]);
    for (const tool of external) expect(listed).toContain(tool);
    expect(findTools(deferred, { names: external.map((tool) => tool.name) })).toEqual({
      tools: [],
      unknown: external.map((tool) => tool.name),
      hint: expect.any(String),
    });
  });

  it("never finds a tool the bot turned off", () => {
    const { listed, deferred } = partitionTools(
      selectBuiltinToolsForRun({ ...ownerOptions, disabledBuiltinTools: ["render_plot"] }),
    );
    expect(findTools(deferred, { names: ["render_plot"] })).toEqual({
      tools: [],
      unknown: ["render_plot"],
      hint: expect.any(String),
    });
    expect(listed.find((tool) => tool.name === FIND_TOOL)!.description).not.toContain(
      "render_plot",
    );
  });

  it("keeps current group, background and memory selection in the offered set", () => {
    const offered = selectBuiltinToolsForRun({
      ...ownerOptions,
      groupId: "group-test",
      trigger: "routine",
      messagingChannelRun: true,
    });
    const { listed, deferred } = partitionTools(offered);
    const absent = [
      "message_bot",
      "schedule_create",
      "holding_add",
      "scratchpad_add",
      "remember",
      "generate_secret",
    ];
    expect(listed.some((tool) => tool.name === "message_user")).toBe(true);
    for (const name of absent) {
      expect(listed.some((tool) => tool.name === name)).toBe(false);
      expect(findTools(deferred, { names: [name] }).tools).toEqual([]);
    }
  });

  it("leaves the listed schemas unchanged after discovery", () => {
    const { listed, deferred } = partitionTools(ownerChat);
    const before = JSON.stringify(listed);
    findTools(deferred, { names: ["render_plot"] });
    findTools(deferred, { query: "schedule" });
    expect(JSON.stringify(listed)).toBe(before);
  });

  it("shows the real tool as activity", () => {
    expect(
      describeToolActivity(USE_TOOL, { name: "create_space", arguments: { name: "Finance" } }),
    ).toBe("Creating space: Finance");
  });

  it("discovers matching skills alongside deferred tools via findTools (CJK + group='skills')", () => {
    const { deferred } = partitionTools(ownerChat);
    const skills = [
      {
        id: "skill-feishu",
        name: "飞书多维表格指南",
        description: "如何创建和更新飞书多维表格记录与字段",
        source: "plugin",
      },
      {
        id: "skill-k8s",
        name: "Kubernetes Rollout",
        description: "Safe canary deployment steps for production clusters",
        source: "user",
      },
    ];
    const queried = findTools(deferred, { query: "飞书 多维表格" }, skills) as {
      tools: unknown[];
      skills?: Array<{ skillId: string; name: string; invoke: string }>;
    };
    expect(queried.skills?.[0]).toMatchObject({
      skillId: "skill-feishu",
      name: "飞书多维表格指南",
    });
    expect(queried.skills?.[0]?.invoke).toContain("skill_read");

    const browsed = findTools(deferred, { group: "skills" }, skills) as {
      tools: Array<{ name: string }>;
      group?: string;
      skillsTotalCount?: number;
      skills?: Array<{ skillId: string }>;
    };
    expect(browsed.group).toBe("skills");
    expect(browsed.tools.map((item) => item.name)).toContain("skill_create");
    expect(browsed.skillsTotalCount).toBe(2);
    expect(browsed.skills?.map((item) => item.skillId)).toEqual(["skill-feishu", "skill-k8s"]);

    // Scoped group="skills" + query filters skills instead of dumping unfiltered catalog.
    const filtered = findTools(deferred, { group: "skills", query: "Kubernetes" }, skills) as {
      skills?: Array<{ skillId: string }>;
    };
    expect(filtered.skills?.map((item) => item.skillId)).toEqual(["skill-k8s"]);

    // Unrelated group queries do not leak skills.
    const otherGroup = findTools(deferred, { group: "schedules", query: "Kubernetes" }, skills) as {
      skills?: unknown;
    };
    expect(otherGroup.skills).toBeUndefined();

    // Catalogs larger than 200 skills remain fully searchable before results are capped.
    const largeCatalog = Array.from({ length: 225 }, (_, index) => ({
      id: `skill-${index}`,
      name: index === 215 ? "Needle Deployment Runbook" : `Routine Skill ${index}`,
      description: index === 215 ? "Unique marker alpha-215-zeta" : `Standard procedure ${index}`,
      source: "user",
    }));
    const deepMatch = findTools(
      deferred,
      { group: "skills", query: "alpha-215-zeta" },
      largeCatalog,
    ) as { skills?: Array<{ skillId: string }> };
    expect(deepMatch.skills?.map((item) => item.skillId)).toEqual(["skill-215"]);
  });
});
