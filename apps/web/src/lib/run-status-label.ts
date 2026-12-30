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
      return status.generatedKiB
        ? `${t`Working with a file`} · ${status.generatedKiB} KiB`
        : t`Working with a file`;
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
    case "memorySearch":
      return t`Searching memory`;
    case "memorySave":
      return t`Saving a memory`;
    case "memoryDelete":
      return t`Removing a memory`;
    case "routineDraft":
      return t`Drafting a routine`;
    case "routineRead":
      return t`Checking routines`;
    case "routineUpdate":
      return t`Updating routines`;
    case "usageCheck":
      return t`Checking usage`;
    case "workRead":
      return t`Checking tasks`;
    case "workUpdate":
      return t`Updating tasks`;
    case "connect":
      return t`Setting up a connection`;
    case "secret":
      return t`Managing secrets`;
    case "imageCreate":
      return t`Generating an image`;
    case "imageEdit":
      return t`Editing an image`;
    case "chart":
      return t`Rendering a chart`;
    case "page":
      return t`Working on a page`;
    case "screenshot":
      return t`Taking a screenshot`;
    case "skillsRead":
      return t`Reading a skill`;
    case "skillsUpdate":
      return t`Updating skills`;
    case "collaborate":
      return t`Coordinating with teammates`;
    case "botSettings":
      return t`Managing bots`;
    case "settings":
      return t`Updating preferences`;
    case "spaceCreate":
      return t`Creating a space`;
    case "messaging":
      return t`Sending a message`;
    case "inputRequest":
      return t`Requesting input`;
    case "endCall":
      return t`Ending the call`;
    case "cloudWork":
      return t`Managing a cloud task`;
    case "openApp":
      return t`Opening an app`;
    case "tool":
      return t`Using a tool`;
  }
}
