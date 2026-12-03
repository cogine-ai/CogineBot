import type { MessageBlock, RunActivity, RunActivityKind } from "@rakazo/contracts";
import { HISTORY_LOOKUP_STATUS } from "@rakazo/contracts";
import { liveNarrationStatusLine, progressMessageId } from "./events.js";

type StatusRun = { id: string; status: string };

export type WorkingStatus<Run extends StatusRun> = {
  run: Run;
  kind: RunActivityKind | "queued" | "working" | "replying";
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
    latestStep = seq;
    selected = {
      run,
      kind: replying
        ? "replying"
        : (step?.kind ??
          (legacyHistory ? "history" : run.status === "running" ? "working" : "queued")),
    };
  }
  return selected;
}
