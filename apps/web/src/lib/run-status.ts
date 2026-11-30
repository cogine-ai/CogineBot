import type { Run, RunActivityKind, ThreadSnapshot } from "@rakazo/contracts";
import { HISTORY_LOOKUP_STATUS } from "@rakazo/contracts";
import { liveNarrationStatusLine, progressMessageId } from "@rakazo/core";

export type WorkingStatus = {
  run: Run;
  kind: RunActivityKind | "queued" | "working";
  object?: string;
};

export function selectRunStatus(
  snapshot: ThreadSnapshot | null,
  runs: Run[],
  recovering: boolean,
): WorkingStatus | undefined {
  if (!snapshot) return;
  let latestStep = -1;
  let selected: WorkingStatus | undefined;
  for (const run of runs) {
    if (run.status !== "running" && run.status !== "queued" && run.status !== "leased") continue;
    const activity = snapshot.runActivities?.find((entry) => entry.runId === run.id);
    const lastStart = activity?.lastStartedSeq ?? -1;
    const progress = snapshot.messages.find(
      ({ id }) => id === progressMessageId({ runId: run.id }),
    );
    const hasStreamingReply =
      progress &&
      progress.seq >= lastStart &&
      progress.blocks.some(
        (block) =>
          (block.kind === "text" || (block.kind === "progress" && !block.activity)) &&
          Boolean(block.text.trim()),
      );
    if (
      hasStreamingReply ||
      (activity?.lastReplySeq !== undefined && activity.lastReplySeq >= lastStart)
    ) {
      continue;
    }
    const step = run.status === "running" && !recovering ? activity?.steps.at(-1) : undefined;
    const seq = step?.seq ?? -1;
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
      kind:
        step?.kind ?? (legacyHistory ? "history" : run.status === "running" ? "working" : "queued"),
      object: step?.object,
    };
  }
  return selected;
}
