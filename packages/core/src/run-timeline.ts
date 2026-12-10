import type { HoldingActivity, ThreadMessage } from "@rakazo/contracts";
import { timeSeparatorIds } from "./time-separators.js";
import type { ThreadItem } from "./voice-chat-groups.js";

type MessageRow = {
  kind: "message";
  message: ThreadMessage;
  receiptPlacement?: "body" | "footer";
  duplicate?: boolean;
};
type TimelineRow =
  | MessageRow
  | Extract<ThreadItem<ThreadMessage>, { kind: "voiceChat" }>
  | { kind: "failure"; event: HoldingActivity };

interface RunGroup {
  at: string;
  lastIndex: number;
  showSeparator: boolean;
  receipts: MessageRow[];
  started: boolean;
}

export function projectRunTimeline(
  items: ThreadItem<ThreadMessage>[],
  holdingRuns: ReadonlyMap<string, HoldingActivity>,
  direct: boolean,
) {
  // Calculate gaps in message order before moving sends to their run footer.
  const separators = timeSeparatorIds(
    items.flatMap((item) => (item.kind === "message" ? [item.message] : item.messages)),
  );
  const groups = new Map<string, RunGroup>();
  for (const [index, item] of items.entries()) {
    if (!direct || item.kind !== "message" || item.message.role !== "bot" || !item.message.runId)
      continue;
    const { id, runId, createdAt } = item.message;
    let group = groups.get(runId);
    if (!group) {
      group = {
        at: createdAt,
        lastIndex: index,
        showSeparator: false,
        receipts: [],
        started: false,
      };
      groups.set(runId, group);
    }
    group.lastIndex = index;
    if (separators.has(id)) group.showSeparator = true;
  }

  const failures = [...holdingRuns.entries()]
    .filter(([runId, event]) => event.status === "failed" && !groups.has(runId))
    .sort(([, a], [, b]) => a.at.localeCompare(b.at));
  const timeline: (TimelineRow & {
    runId?: string;
    groupStart: boolean;
    headingItemId?: string;
    separatorAt?: string;
    groupAt: string;
  })[] = [];
  let previousItemId: string | undefined;
  function append(row: TimelineRow, at: string, showSeparator: boolean, runId?: string) {
    const group = runId ? groups.get(runId) : undefined;
    const groupStart = !group?.started;
    const itemId = runId ? holdingRuns.get(runId)?.itemId : undefined;
    const headingItemId = groupStart && itemId !== previousItemId ? itemId : undefined;
    if (groupStart && (runId || (row.kind === "message" && row.message.role === "bot"))) {
      previousItemId = itemId;
    }
    if (group) group.started = true;
    timeline.push({
      ...row,
      runId,
      groupStart,
      headingItemId,
      separatorAt: groupStart && showSeparator ? at : undefined,
      groupAt: at,
    });
  }

  let failureIndex = 0;
  function appendFailures(before?: string) {
    while (failureIndex < failures.length) {
      const [runId, event] = failures[failureIndex]!;
      if (before && event.at > before) break;
      append({ kind: "failure", event }, event.at, false, runId);
      failureIndex++;
    }
  }

  for (const [index, item] of items.entries()) {
    const first = item.kind === "message" ? item.message : item.messages[0];
    if (!first) continue;
    appendFailures(first.createdAt);
    const runId =
      direct && item.kind === "message" && first.role === "bot" ? first.runId : undefined;
    const group = runId ? groups.get(runId) : undefined;
    if (!group || !runId) {
      append(item, first.createdAt, separators.has(first.id));
      continue;
    }

    // Keep owner follow-ups and other runs in sequence with the Bot's body.
    const hasSend = first.blocks.some((block) => block.kind === "bot_message_sent");
    const hasBody = first.blocks.some((block) => block.kind !== "bot_message_sent");
    if (hasBody) {
      append(
        {
          kind: "message",
          message: first,
          ...(hasSend && { receiptPlacement: "body" }),
        },
        group.at,
        group.showSeparator,
        runId,
      );
    }
    if (hasSend) {
      group.receipts.push({
        kind: "message",
        message: first,
        receiptPlacement: "footer",
        duplicate: hasBody,
      });
    }
    if (index === group.lastIndex) {
      for (const receipt of group.receipts) append(receipt, group.at, group.showSeparator, runId);
      const failure = holdingRuns.get(runId);
      if (failure?.status === "failed") {
        append({ kind: "failure", event: failure }, group.at, group.showSeparator, runId);
      }
    }
  }
  appendFailures();
  return timeline;
}
