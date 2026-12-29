import type { RunActivityEvent, RunActivityKind } from "@rakazo/contracts";
import type { ToolAction } from "@rakazo/core";
import { redactSecrets } from "@rakazo/core";
import type { AppendEventInput, ThreadEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

const executables = new Set([
  "cat",
  "echo",
  "git",
  "ls",
  "node",
  "npm",
  "pnpm",
  "pytest",
  "python",
  "python3",
  "rg",
]);
const plainCommand = /^[A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.@%-]+)*$/;
const workspaceFile = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*$/;
const sensitivePath =
  /password|passwd|secret|credential|token|private|id_rsa|id_ed25519|api[-_]?key|[.](?:env|key|pem|p12|pfx|kdbx)(?:[./]|$)/i;
const safeFileName =
  /^[A-Za-z0-9][A-Za-z0-9_-]*[.](?:[cm]?[jt]sx?|py|go|rs|java|md|txt|csv|html|css|sql)$/i;

const builtinActions: Record<string, ToolAction> = {
  recall_memory: "memorySearch",
  save_memory: "memorySave",
  remember: "memorySave",
  save_shared_memory: "memorySave",
  forget_memory: "memoryDelete",
  suggest_routine: "routineDraft",
  schedule_list: "routineRead",
  schedule_create: "routineUpdate",
  schedule_update: "routineUpdate",
  schedule_cancel: "routineUpdate",
  inspect_usage: "usageCheck",
  work_pool_list: "workRead",
  work_pool_read: "workRead",
  task_catalog: "workRead",
  holding_list: "workRead",
  board_tickets: "workRead",
  ticket_get: "workRead",
  work_pool_comment: "workUpdate",
  work_pool_submit_verdict: "workUpdate",
  holding_add: "workUpdate",
  holding_update: "workUpdate",
  holding_close: "workUpdate",
  ticket_create: "workUpdate",
  ticket_update: "workUpdate",
  ticket_comment: "workUpdate",
  request_t3_connection: "connect",
  connect_app: "connect",
  add_mcp_server: "connect",
  connect_agent: "connect",
  respond_agent_connection: "connect",
  request_secret: "secret",
  generate_secret: "secret",
  list_secrets: "secret",
  secret_request: "secret",
  forget_secret: "secret",
  generate_image: "imageCreate",
  render_plot: "chart",
  save_page: "page",
  browser_screenshot: "screenshot",
  skill_read: "skillsRead",
  skill_create: "skillsUpdate",
  skill_update: "skillsUpdate",
  skill_delete: "skillsUpdate",
  message_bot: "collaborate",
  read_teammate_result: "collaborate",
  recall_bot_request: "collaborate",
  handoff_to_bot: "collaborate",
  message_agent: "collaborate",
  spawn_bot: "botSettings",
  update_bot: "botSettings",
  archive_bot: "botSettings",
  update_preferences: "settings",
  create_space: "spaceCreate",
  message_user: "messaging",
  notify_owner: "messaging",
  ask_user: "inputRequest",
  request_takeover: "inputRequest",
  end_call: "endCall",
  cloud_agent_launch: "cloudWork",
  cloud_agent_status: "cloudWork",
  cloud_agent_reply: "cloudWork",
  cloud_agent_cancel: "cloudWork",
  t3_project_inspect: "cloudWork",
  launch_app: "openApp",
};

export function builtinToolAction(
  name: string,
  args: Record<string, unknown>,
): ToolAction | undefined {
  if (name === "generate_image" && Array.isArray(args.references) && args.references.length) {
    return "imageEdit";
  }
  return Object.hasOwn(builtinActions, name) ? builtinActions[name] : undefined;
}

/** Only static tool categories and display-safe objects are sent to a conversation. */
export function toolRunActivity(
  name: string,
  args: Record<string, unknown>,
  builtin: boolean,
  secrets: string[],
): { kind: RunActivityKind; object?: string } {
  if (!builtin) return { kind: "tool" };
  switch (name) {
    case "shell": {
      const command = args.command ?? args.cmd;
      const executable =
        typeof command === "string" && plainCommand.test(command.trim())
          ? command.trim().split(/[ \t]+/, 1)[0]
          : undefined;
      return {
        kind: "shell",
        ...(executable && executables.has(executable) && isSafeObject(executable, secrets)
          ? { object: executable }
          : {}),
      };
    }
    case "read_file":
    case "write_file": {
      const path = args.path;
      const basename =
        typeof path === "string" &&
        workspaceFile.test(path) &&
        !path.startsWith("bots/") &&
        !sensitivePath.test(path) &&
        isSafeObject(path, secrets)
          ? path.split("/").at(-1)
          : undefined;
      return {
        kind: name,
        ...(basename && basename.length <= 40 && safeFileName.test(basename)
          ? { object: basename }
          : {}),
      };
    }
    case "list_files":
      return { kind: "list_files" };
    case "open_path":
      return {
        kind: typeof args.path === "string" && /^https?:\/\//i.test(args.path) ? "browser" : "file",
      };
    case "attach_file":
      return { kind: "file" };
    case "run_subagent":
      return { kind: "subagent" };
    case "read_history":
    case "search_history":
      return { kind: "history" };
    case "web_search":
      return { kind: "web_search" };
    case "web_fetch":
    case "browser_navigate":
    case "browser_snapshot":
    case "browser_act":
      return { kind: "browser" };
    case "manage_computer":
    case "computer_observe":
    case "computer_act":
      return { kind: "computer" };
    default: {
      const object = builtinToolAction(name, args);
      return object ? { kind: "tool", object } : { kind: "tool" };
    }
  }
}

function isSafeObject(value: string, secrets: string[]): boolean {
  // Also reject names containing a known secret shorter than the ordinary transcript threshold.
  return (
    redactSecrets(value, secrets) === value &&
    !secrets.some((secret) => secret !== "" && value.includes(secret))
  );
}

export function createRunActivityWriter(
  events: Pick<ThreadEvents, "append">,
  target: Omit<AppendEventInput, "type" | "payload" | "lease"> & {
    lease: NonNullable<AppendEventInput["lease"]>;
  },
) {
  const active = new Map<string, number>();
  let nextStep = 0;
  let pending = Promise.resolve();
  const publish = (payload: RunActivityEvent) => {
    pending = pending.then(async () => {
      try {
        await events.append({ ...target, type: "run.activity", payload });
      } catch {
        // Status is auxiliary. A failed event write must not affect the running tool.
        getLogger().debug("run activity event unavailable");
      }
    });
    return pending;
  };
  return {
    async start(key: string, activity: { kind: RunActivityKind; object?: string }) {
      if (active.has(key)) return;
      const stepId = ++nextStep;
      active.set(key, stepId);
      await publish({ ...activity, attempt: target.lease.fence, phase: "start", stepId });
    },
    async end(key: string) {
      const stepId = active.get(key);
      if (stepId === undefined) return;
      active.delete(key);
      await publish({ attempt: target.lease.fence, phase: "end", stepId });
    },
  };
}
