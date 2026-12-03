import { useLingui } from "@lingui/react/macro";
import type { Run } from "@rakazo/contracts";
import type { WorkingStatus } from "@rakazo/core";

export function useRunStatusLabel(status?: WorkingStatus<Run>): string | undefined {
  const { t } = useLingui();
  if (!status) return;
  const { kind } = status;
  switch (kind) {
    case "queued":
      return t({ message: "Queued", context: "Live run status" });
    case "replying":
      return t`Replying…`;
    case "working":
      return t`Working`;
    case "model":
      return t`Waiting for the model`;
    case "thinking":
      return t({ message: "Thinking", context: "Live run status" });
    case "shell":
      return t`Running a command`;
    case "read_file":
      return t`Reading a file`;
    case "write_file":
      return t`Writing a file`;
    case "list_files":
      return t`Listing files`;
    case "file":
      return t`Working with a file`;
    case "subagent":
      return t`Delegating to a subagent`;
    case "history":
      return t({ message: "Searching chat history", context: "Live run status" });
    case "web_search":
      return t`Searching the web`;
    case "browser":
      return t`Browsing the web`;
    case "computer":
      return t`Using the computer`;
    case "tool":
      return t`Using a tool`;
  }
}
