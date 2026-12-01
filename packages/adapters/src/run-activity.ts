import type { RunActivityEvent, RunActivityKind } from "@rakazo/contracts";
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
    case "computer_observe":
    case "computer_act":
      return { kind: "computer" };
    default:
      return { kind: "tool" };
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
