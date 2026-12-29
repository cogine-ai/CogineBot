import type { ConnectorTool } from "@rakazo/adapter-kit";
import { BUILTIN_AGENT_TOOL_NAMES } from "./builtin-tools.js";
import { fitsDirectToolBudget, isLazyCatalogControlRoute } from "./lazy-tool-catalog.js";
import {
  buildCapabilityMap,
  buildRegistryEntries,
  queryToolRegistry,
  REGISTRY_MAX_GROUP_LENGTH,
  REGISTRY_MAX_NAMES_LOOKUP,
  REGISTRY_MAX_QUERY_LENGTH,
  REGISTRY_MAX_SCHEMA_BYTES,
  REGISTRY_MAX_TOOL_ID_LENGTH,
} from "./tool-registry.js";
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
  [
    "computer",
    (name) =>
      BOT_COMPUTER_TOOLS.has(name) || name === "request_takeover" || name === "manage_computer",
  ],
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
  ["schedules", (name) => name.startsWith("schedule_") || name === "suggest_routine"],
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

function isDeferrableExternal(tool: ConnectorTool) {
  return (
    !BUILTIN_AGENT_TOOL_NAMES.has(tool.name) &&
    !isWorkPoolTool(tool.name) &&
    !isLazyCatalogControlRoute(tool.route) &&
    tool.name !== FIND_TOOL &&
    tool.name !== USE_TOOL
  );
}

function isOversizedDeferredExternal(tool: ConnectorTool) {
  return (
    !BUILTIN_AGENT_TOOL_NAMES.has(tool.name) &&
    Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8") > REGISTRY_MAX_SCHEMA_BYTES
  );
}

export function canDeferConnectorTool(tool: ConnectorTool) {
  return isDeferrableExternal(tool) && !isOversizedDeferredExternal(tool);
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
  deferConnectors = false,
): {
  listed: ConnectorTool[];
  deferred: ConnectorTool[];
} {
  const deferExternal =
    deferConnectors || !fitsDirectToolBudget(tools.filter(isDeferrableExternal));
  const shouldDefer = (tool: ConnectorTool) =>
    isDeferredTool(tool.name, deferComputerTools) || (deferExternal && isDeferrableExternal(tool));
  // Enforce the 100KB L2 schema ceiling ONCE at partition time for deferred external tools so
  // L0 capability map, L1 find_tool, checkpoint state, and use_tool all share one exact view.
  const deferred = tools.filter((tool) => shouldDefer(tool) && !isOversizedDeferredExternal(tool));
  // A background turn can start with no deferred built-ins and discover connectors later.
  if (deferred.length === 0 && !deferConnectors) {
    // No bridge is emitted when nothing is deferred, so an ordinary connector tool named
    // `use_tool` / `find_tool` remains intact without being treated as the built-in bridge,
    // while still excluding any >100KB external schemas that would have been deferred.
    return {
      listed: tools.filter((tool) => !(shouldDefer(tool) && isOversizedDeferredExternal(tool))),
      deferred: [],
    };
  }
  // When the bridge IS active, never allow external tools to shadow `find_tool` or `use_tool`.
  const listed = tools.filter(
    (tool) => !shouldDefer(tool) && tool.name !== FIND_TOOL && tool.name !== USE_TOOL,
  );
  return { listed: [...listed, ...bridgeTools(deferred)], deferred };
}

function resolveBuiltinDomain(toolName: string): string | undefined {
  if (!BUILTIN_AGENT_TOOL_NAMES.has(toolName)) return undefined;
  return AREAS.find(([, matches]) => matches(toolName))?.[0] ?? "other";
}

function registryEntries(deferred: readonly ConnectorTool[]) {
  return buildRegistryEntries(deferred, resolveBuiltinDomain);
}

function bridgeTools(deferred: readonly ConnectorTool[]): ConnectorTool[] {
  const capabilityMap = buildCapabilityMap(registryEntries(deferred));
  const apps = deferred.some((tool) => tool.name === "connect_app")
    ? " For app tasks, query by app or capability before browsing. Prefer connected tools. Offer connectable_apps only as options. Use connect_app only on request and wait for authorization."
    : "";
  return [
    {
      name: FIND_TOOL,
      description: `Get the parameters of tools not in your tool list, including built-in and connected tools. Call this before use_tool. Pass names for exact tools, group to browse a domain, or query to search.${apps}\n${capabilityMap.text}`,
      inputSchema: {
        type: "object",
        properties: {
          names: {
            type: "array",
            items: { type: "string", maxLength: REGISTRY_MAX_TOOL_ID_LENGTH },
            maxItems: REGISTRY_MAX_NAMES_LOOKUP,
          },
          group: {
            type: "string",
            maxLength: REGISTRY_MAX_GROUP_LENGTH,
            description: "Domain/group name to browse",
          },
          query: {
            type: "string",
            maxLength: REGISTRY_MAX_QUERY_LENGTH,
            description: "Words describing the task",
          },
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

export interface DiscoverableSkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
}

export interface FindToolSkillMatch {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly invoke: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII and C1 controls in untrusted skill labels
const SKILL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const MAX_BROWSE_SKILLS = 20;

function sanitizeSkillLabel(value: string, maxChars: number): string {
  const cleaned = value.replace(SKILL_CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function toSkillMatch(skill: DiscoverableSkillSummary): FindToolSkillMatch {
  return {
    skillId: skill.id,
    name: sanitizeSkillLabel(skill.name, 80),
    description: sanitizeSkillLabel(skill.description, 180),
    source: skill.source,
    invoke: `Call skill_read({ skillId: ${JSON.stringify(skill.id)} })`,
  };
}

function buildSkillDiscoveryEntries(skills: readonly DiscoverableSkillSummary[]) {
  const skillByWireName = new Map<string, DiscoverableSkillSummary>();
  const pseudoTools: ConnectorTool[] = skills.map((skill, index) => {
    const cleanName = sanitizeSkillLabel(skill.name, 80);
    const cleanDesc = sanitizeSkillLabel(skill.description, 280);
    const wireName = `skill__${index}__${cleanName}`;
    skillByWireName.set(wireName, skill);
    return {
      name: wireName,
      description: `${cleanName}: ${cleanDesc}`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      route: {
        connectorId: "skills",
        toolName: cleanName,
        catalogGroup: "skills",
      },
    };
  });
  return {
    entries: buildRegistryEntries(pseudoTools, () => "skills"),
    skillByWireName,
  };
}

/** Full definitions of the deferred tools (and matching skills) named, browsed by group, or ranked by IDF query. */
export function findTools(
  deferred: readonly ConnectorTool[],
  args: Record<string, unknown>,
  skills?: readonly DiscoverableSkillSummary[],
) {
  const group = typeof args.group === "string" ? args.group.trim().toLowerCase() : "";
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const requestedNames = Array.isArray(args.names)
    ? args.names.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];

  // Always evaluate deferred tools first so built-in skill_* tools remain discoverable.
  const result = queryToolRegistry(registryEntries(deferred), args, {
    limit: FIND_TOOL_LIMIT,
    isTrustedTool: (name) => BUILTIN_AGENT_TOOL_NAMES.has(name),
  });

  if (!skills?.length) return result;

  // Browse group="skills" without query/names: attach bounded skill catalog alongside built-in skill tools.
  if (group === "skills" && !query && requestedNames.length === 0) {
    return {
      ...result,
      skills: skills.slice(0, MAX_BROWSE_SKILLS).map(toSkillMatch),
      skillsTotalCount: skills.length,
    };
  }

  // Search skills only on global query (no group) or group="skills" with query.
  if (!query || (group && group !== "skills")) {
    return result;
  }

  const { entries, skillByWireName } = buildSkillDiscoveryEntries(skills);
  const skillSearch = queryToolRegistry(
    entries,
    { query },
    {
      limit: FIND_TOOL_LIMIT,
      isTrustedTool: (name) => skillByWireName.get(name)?.source === "builtin",
    },
  );
  const matchedSkills: FindToolSkillMatch[] = [];
  const seenIds = new Set<string>();
  const addSkill = (wireName: string) => {
    const skill = skillByWireName.get(wireName);
    if (!skill || seenIds.has(skill.id)) return;
    seenIds.add(skill.id);
    matchedSkills.push(toSkillMatch(skill));
  };
  for (const item of skillSearch.tools) addSkill(item.name);
  for (const item of skillSearch.also_matched ?? []) {
    if (matchedSkills.length >= FIND_TOOL_LIMIT) break;
    addSkill(item.name);
  }
  if (matchedSkills.length === 0) return result;
  return {
    ...result,
    skills: matchedSkills,
  };
}
