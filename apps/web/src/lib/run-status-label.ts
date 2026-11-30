import { useLingui } from "@lingui/react/macro";
import type { WorkingStatus } from "./run-status";

export function useRunStatusLabel(status?: WorkingStatus): string | undefined {
  const { t } = useLingui();
  if (!status) return;
  const { kind, object } = status;
  switch (kind) {
    case "queued":
      return t({ message: "Queued", context: "Live run status" });
    case "working":
      return t`Working`;
    case "model":
      return t`Waiting for the model`;
    case "thinking":
      return t({ message: "Thinking", context: "Live run status" });
    case "shell":
      return object ? t`Running ${object}` : t`Running a command`;
    case "read_file":
      return object ? t`Reading ${object}` : t`Reading a file`;
    case "write_file":
      return object ? t`Writing ${object}` : t`Writing a file`;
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
