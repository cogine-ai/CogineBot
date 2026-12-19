import type { ConnectorTool } from "@rakazo/adapter-kit";
import { BUILTIN_AGENT_TOOL_NAMES } from "./builtin-tools.js";
import type { CatalogEntry } from "./lazy-tool-catalog.js";
import {
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  fitsNameIndexBudget,
  formatNameIndexText,
  groupedNames,
  isLazyCatalogControlRoute,
  rankCatalogEntries,
} from "./lazy-tool-catalog.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

export const FIND_TOOL = "find_tool";
export const USE_TOOL = "use_tool";
const FIND_TOOL_LIMIT = 5;

const BOT_COMPUTER_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "user_computer_shell",
  "read_file",
  "write_file",
  "list_files",
  "attach_file",
]);

/** Saved turns may still contain direct calls to these now-deferred built-ins. */
export const LEGACY_DIRECT_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "request_secret",
  "schedule_create",
  "update_bot",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "connect_app",
  "notify_owner",
  "update_preferences",
  "holding_list",
  "holding_add",
  "holding_close",
  ...BOT_COMPUTER_TOOLS,
]);

/**
 * Built-in tools the model always sees with full schemas: everyday work, interactive pause/resume
 * tools (`ask_user`, `request_takeover`), and core history/skill/update tools. Heavy low-frequency
 * built-ins (`browser_*`, `holding_list/add/close`, `connect_app`, `notify_owner`,
 * `update_preferences`, etc.) stay behind `find_tool` + `use_tool` so listed tools stay slim
 * and never change mid-run.
 */
export const CORE_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...BOT_COMPUTER_TOOLS,
  "web_search",
  "web_fetch",
  "computer_observe",
  "computer_act",
  "ask_user",
  "request_takeover",
  "message_user",
  "message_bot",
  "skill_read",
  "schedule_list",
  "holding_update",
  "search_history",
  "read_history",
  "remember",
  "save_memory",
  "recall_memory",
  "run_subagent",
  "end_call",
]);

const AREAS: Array<[area: string, matches: (name: string) => boolean]> = [
  ["computer", (name) => BOT_COMPUTER_TOOLS.has(name) || name === "request_takeover"],
  ["browser", (name) => name.startsWith("browser_")],
  ["history", (name) => name === "search_history" || name === "read_history"],
  ["secrets", (name) => name.includes("secret")],
  [
    "bots",
    (name) =>
      name.endsWith("_bot") || name === "read_teammate_result" || name === "recall_bot_request",
  ],
  [
    "tasks",
    (name) =>
      /^(holding_|scratchpad_|ticket_)/.test(name) ||
      ["board_tickets", "task_catalog"].includes(name),
  ],
  ["skills", (name) => name.startsWith("skill_")],
  ["schedules", (name) => name.startsWith("schedule_")],
  ["memory", (name) => name.includes("memory")],
  ["media", (name) => name.startsWith("generate_") || name === "render_plot"],
  ["cloud agents", (name) => name.startsWith("cloud_agent_")],
  ["purchases", (name) => name.includes("purchase") || name === "paid_request"],
];

export function isDeferredTool(name: string, deferComputerTools = false): boolean {
  return (
    BUILTIN_AGENT_TOOL_NAMES.has(name) &&
    (!CORE_BUILTIN_TOOL_NAMES.has(name) || (deferComputerTools && BOT_COMPUTER_TOOLS.has(name))) &&
    !isWorkPoolTool(name)
  );
}

/**
 * Unified ToolRegistry partition: splits a run's offered tools into hot wire-listed tools and
 * deferred tools reached through the single `find_tool` + `use_tool` pair.
 *
 * - Built-in non-core tools are always deferred.
 * - External/connector tools exceeding `DIRECT_TOOL_LIMIT` are also deferred into the exact same
 *   `find_tool` + `use_tool` registry so even 150+ connected tools keep wire schemas compact
 *   with only 2 meta-tools and 2-step discovery->execution.
 */
export function partitionTools(
  tools: readonly ConnectorTool[],
  deferComputerTools = false,
): {
  listed: ConnectorTool[];
  deferred: ConnectorTool[];
} {
  const isDeferrableExternal = (tool: ConnectorTool) =>
    !BUILTIN_AGENT_TOOL_NAMES.has(tool.name) &&
    !isWorkPoolTool(tool.name) &&
    !isLazyCatalogControlRoute(tool.route);
  const externalCount = tools.filter(isDeferrableExternal).length;
  const deferExternal = externalCount > DIRECT_TOOL_LIMIT;
  const shouldDefer = (tool: ConnectorTool) =>
    isDeferredTool(tool.name, deferComputerTools) || (deferExternal && isDeferrableExternal(tool));
  const deferred = tools.filter(shouldDefer);
  const listed = tools.filter((tool) => !shouldDefer(tool));
  return { listed: deferred.length ? [...listed, ...bridgeTools(deferred)] : listed, deferred };
}

function externalCatalogGroup(tool: ConnectorTool): string {
  if (tool.route?.catalogGroup) return tool.route.catalogGroup;
  const mcpMatch = /^mcp__([^_]+)__/.exec(tool.name);
  if (mcpMatch?.[1]) return mcpMatch[1];
  return tool.route?.connectorId ?? "external";
}

function searchEntries(deferred: readonly ConnectorTool[]): CatalogEntry[] {
  return catalogEntries(
    deferred.map((tool) => {
      const isBuiltin = BUILTIN_AGENT_TOOL_NAMES.has(tool.name);
      return {
        ...tool,
        // Parameter names rank like description words.
        description: `${tool.description} ${Object.keys(
          (tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
        ).join(" ")}`,
        route: isBuiltin
          ? {
              connectorId: "builtin",
              toolName: tool.name,
              catalogGroup: AREAS.find(([, matches]) => matches(tool.name))?.[0] ?? "other",
            }
          : {
              ...(tool.route ?? { connectorId: "external", toolName: tool.name }),
              catalogGroup: externalCatalogGroup(tool),
            },
      };
    }),
  );
}

function formatDeferredIndex(groups: Array<{ group: string; names: string[] }>): string {
  if (fitsNameIndexBudget(groups)) return formatNameIndexText(groups);
  const summary = groups.map(({ group, names }) => `${group} (${names.length})`).join(", ");
  return `Tool groups (${groups.reduce((sum, g) => sum + g.names.length, 0)} tools): ${summary}. Pass query to search and retrieve schemas.`;
}

function bridgeTools(deferred: readonly ConnectorTool[]): ConnectorTool[] {
  const indexText = formatDeferredIndex(groupedNames(searchEntries(deferred)));
  return [
    {
      name: FIND_TOOL,
      description: `Get the parameters of tools not in your tool list, including built-in and connected tools. Call this before use_tool. Pass names for exact tools or query to search.\n${indexText}`,
      inputSchema: {
        type: "object",
        properties: {
          names: { type: "array", items: { type: "string" }, maxItems: 5 },
          query: { type: "string", maxLength: 200, description: "Words describing the task" },
        },
      },
      readOnly: true,
    },
    {
      name: USE_TOOL,
      description: "Run a tool whose parameters find_tool returned in this turn.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object", description: "Arguments matching its parameters" },
        },
        required: ["name", "arguments"],
      },
    },
  ];
}

/** Full definitions of the deferred tools named, or the best matches for a query. */
export function findTools(deferred: readonly ConnectorTool[], args: Record<string, unknown>) {
  const names = Array.isArray(args.names) ? args.names.map(String) : [];
  const query = String(args.query ?? "")
    .trim()
    .toLowerCase();
  const byName = new Map(deferred.map((tool) => [tool.name, tool]));
  const found = names.length
    ? deferred.filter((tool) => names.includes(tool.name))
    : query
      ? rankCatalogEntries(searchEntries(deferred), query, FIND_TOOL_LIMIT)
          .hits.map((entry) => byName.get(entry.tool.name))
          .filter((tool): tool is ConnectorTool => tool !== undefined)
      : [];
  const unknown = names.filter((name) => !found.some((tool) => tool.name === name));
  return {
    tools: found.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ...(unknown.length ? { unknown } : {}),
    ...(found.length ? {} : { hint: "Pass names from this tool's list or other words." }),
  };
}
