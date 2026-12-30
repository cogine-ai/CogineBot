import type { MessageBlock, RunActivity, RunActivityKind } from "@rakazo/contracts";
import { HISTORY_LOOKUP_STATUS } from "@rakazo/contracts";
import { liveNarrationStatusLine, progressMessageId } from "./events.js";

/** Fixed action codes travel in the existing optional tool object. Older clients show the generic status. */
export const toolActivityLabels = {
  memorySearch: "Searching memory",
  memorySave: "Saving a memory",
  memoryDelete: "Removing a memory",
  routineDraft: "Drafting a routine",
  routineRead: "Checking routines",
  routineUpdate: "Updating routines",
  usageCheck: "Checking usage",
  workRead: "Checking tasks",
  workUpdate: "Updating tasks",
  connect: "Setting up a connection",
  secret: "Managing secrets",
  imageCreate: "Generating an image",
  imageEdit: "Editing an image",
  chart: "Rendering a chart",
  page: "Working on a page",
  screenshot: "Taking a screenshot",
  skillsRead: "Reading a skill",
  skillsUpdate: "Updating skills",
  collaborate: "Coordinating with teammates",
  botSettings: "Managing bots",
  settings: "Updating preferences",
  spaceCreate: "Creating a space",
  messaging: "Sending a message",
  inputRequest: "Requesting input",
  endCall: "Ending the call",
  cloudWork: "Managing a cloud task",
  openApp: "Opening an app",
} as const;

export type ToolAction = keyof typeof toolActivityLabels;

export function isToolAction(object?: string): object is ToolAction {
  return !!object && Object.hasOwn(toolActivityLabels, object);
}

type StatusRun = { id: string; status: string };

export type WorkingStatus<Run extends StatusRun> = {
  run: Run;
  generatedKiB?: number;
  kind: RunActivityKind | ToolAction | "queued" | "working" | "replying";
};

export function selectRunStatus<Run extends StatusRun>(
  snapshot: {
    messages: readonly { id: string; seq?: number; blocks: readonly MessageBlock[] }[];
    runActivities?: RunActivity[];
  } | null,
  runs: Run[],
  recovering: boolean,
): WorkingStatus<Run> | undefined {
  if (!snapshot) return;
  let latestStep = -1;
  let selected: WorkingStatus<Run> | undefined;
  for (const run of runs) {
    if (run.status !== "running" && run.status !== "queued" && run.status !== "leased") continue;
    const activity = snapshot.runActivities?.find((entry) => entry.runId === run.id);
    const lastStart = activity?.lastStartedSeq ?? -1;
    const progress = snapshot.messages.find(
      ({ id }) => id === progressMessageId({ runId: run.id }),
    );
    const hasStreamingReply =
      progress &&
      (progress.seq ?? -1) >= lastStart &&
      progress.blocks.some(
        (block) =>
          (block.kind === "text" || (block.kind === "progress" && !block.activity)) &&
          Boolean(block.text.trim()),
      );
    if (activity?.lastReplySeq !== undefined && activity.lastReplySeq >= lastStart) {
      continue;
    }
    const step = run.status === "running" && !recovering ? activity?.steps.at(-1) : undefined;
    const replying = !recovering && hasStreamingReply;
    const seq = replying ? (progress.seq ?? -1) : (step?.seq ?? -1);
    if (
      selected &&
      (seq < latestStep ||
        (seq === latestStep && (selected.run.status === "running" || run.status !== "running")))
    )
      continue;
    const legacyHistory =
      !recovering &&
      !snapshot.runActivities &&
      run.status === "running" &&
      liveNarrationStatusLine(snapshot.messages, [run.id]) === HISTORY_LOOKUP_STATUS;
    const kind = step?.kind === "tool" && isToolAction(step.object) ? step.object : step?.kind;
    const draft =
      !replying && step?.kind === "file" && /^draft-[1-9]\d{0,7}$/.test(step.object ?? "")
        ? Number(step.object?.slice(6))
        : undefined;
    latestStep = seq;
    selected = {
      run,
      ...(draft ? { generatedKiB: draft } : {}),
      kind: replying
        ? "replying"
        : (kind ?? (legacyHistory ? "history" : run.status === "running" ? "working" : "queued")),
    };
  }
  return selected;
}
