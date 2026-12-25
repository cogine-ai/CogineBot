import * as z from "zod";

/** Built-in tool names a bot may disable. Kept aligned with the adapter tool list. */
export const BUILTIN_TOOL_NAMES = [
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_screenshot",
  "list_files",
  "read_file",
  "write_file",
  "attach_file",
  "shell",
  "open_path",
  "launch_app",
  "manage_computer",
  "request_takeover",
  "ask_user",
  "message_user",
  "notify_owner",
  "request_secret",
  "connect_app",
  "request_t3_connection",
  "t3_project_inspect",
  "generate_secret",
  "list_secrets",
  "secret_request",
  "forget_secret",
  "generate_image",
  "render_plot",
  "save_page",
  "add_mcp_server",
  "remember",
  "save_shared_memory",
  "web_search",
  "web_fetch",
  "cloud_agent_launch",
  "cloud_agent_status",
  "cloud_agent_reply",
  "cloud_agent_cancel",
  "search_history",
  "read_history",
  "inspect_usage",
  "suggest_routine",
  "save_memory",
  "recall_memory",
  "forget_memory",
  "task_catalog",
  "holding_list",
  "holding_add",
  "holding_update",
  "holding_close",
  "board_tickets",
  "ticket_get",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
  "work_pool_list",
  "work_pool_read",
  "work_pool_comment",
  "work_pool_submit_verdict",
  "schedule_create",
  "schedule_list",
  "schedule_update",
  "schedule_cancel",
  "end_call",
  "skill_read",
  "skill_create",
  "skill_update",
  "skill_delete",
  "run_subagent",
  "create_space",
  "spawn_bot",
  "update_bot",
  "update_preferences",
  "archive_bot",
  "message_bot",
  "read_teammate_result",
  "recall_bot_request",
  "handoff_to_bot",
  "connect_agent",
  "respond_agent_connection",
  "message_agent",
] as const;

export const BuiltinToolNameSchema = z.enum(BUILTIN_TOOL_NAMES);
export type BuiltinToolName = z.infer<typeof BuiltinToolNameSchema>;

const builtinToolNameSet: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return builtinToolNameSet.has(name);
}

/** Legacy scratchpad tool names map to their holding equivalents without a data migration. */
const LEGACY_BUILTIN_TOOL_ALIASES: Readonly<Record<string, BuiltinToolName>> = {
  scratchpad_list: "holding_list",
  scratchpad_add: "holding_add",
  scratchpad_update: "holding_update",
  scratchpad_complete: "holding_close",
};

/** Retired tool names still accepted in stored bot configs without disabling active replacements. */
const RETIRED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "scratchpad_remove",
  "work_pool_claim",
  "work_pool_move",
]);

function isKnownOrLegacyBuiltinToolName(name: string): boolean {
  return (
    isBuiltinToolName(name) ||
    Object.hasOwn(LEGACY_BUILTIN_TOOL_ALIASES, name) ||
    RETIRED_BUILTIN_TOOL_NAMES.has(name)
  );
}

export function disabledBuiltinToolSet(names: readonly string[] | undefined): Set<string> {
  const disabled = new Set<string>();
  if (!names) return disabled;
  for (const raw of names) {
    const name = raw.trim();
    const mapped = LEGACY_BUILTIN_TOOL_ALIASES[name];
    if (mapped) {
      disabled.add(name);
      disabled.add(mapped);
      continue;
    }
    if (!isBuiltinToolName(name)) continue;
    disabled.add(name);
  }
  return disabled;
}

export const DisabledBuiltinToolsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(
    BUILTIN_TOOL_NAMES.length +
      Object.keys(LEGACY_BUILTIN_TOOL_ALIASES).length +
      RETIRED_BUILTIN_TOOL_NAMES.size,
  )
  .superRefine((names, ctx) => {
    names.forEach((name, index) => {
      if (!isKnownOrLegacyBuiltinToolName(name)) {
        ctx.addIssue({
          code: "custom",
          message: `Unknown built-in tool: ${name}`,
          path: [index],
        });
      }
    });
  })
  .transform((names) => [...new Set(names)]);
