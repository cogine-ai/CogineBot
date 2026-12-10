import type { HoldingActivity, ThreadMessage } from "@rakazo/contracts";
import type { ThreadItem } from "@rakazo/core";
import { timeSeparatorIds } from "@rakazo/core";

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

export function projectRunTimeline(
  items: ThreadItem<ThreadMessage>[],
  holdingRuns: ReadonlyMap<string, HoldingActivity>,
  direct: boolean,
) {
  const groups: {
    at: string;
    runId?: string;
    rows: (MessageRow | Extract<ThreadItem<ThreadMessage>, { kind: "voiceChat" }>)[];
    receipts?: MessageRow[];
    failure?: HoldingActivity;
  }[] = [];
  const byRun = new Map<string, (typeof groups)[number]>();
  // Compute gaps in message order, before moving the send receipts to the run footer.
  const separators = timeSeparatorIds(
    items.flatMap((item) => (item.kind === "message" ? [item.message] : item.messages)),
  );
  for (const item of items) {
    const first = item.kind === "message" ? item.message : item.messages[0];
    if (!first) continue;
    const runId =
      direct && item.kind === "message" && first.role === "bot" ? first.runId : undefined;
    if (!runId) {
      groups.push({ at: first.createdAt, rows: [item] });
      continue;
    }
    let group = byRun.get(runId);
    if (!group) {
      group = { at: first.createdAt, runId, rows: [], receipts: [] };
      byRun.set(runId, group);
      groups.push(group);
    }
    const hasSend = first.blocks.some((block) => block.kind === "bot_message_sent");
    const hasBody = first.blocks.some((block) => block.kind !== "bot_message_sent");
    if (hasBody) {
      group.rows.push({
        kind: "message",
        message: first,
        ...(hasSend && { receiptPlacement: "body" }),
      });
    }
    if (hasSend) {
      group.receipts?.push({
        kind: "message",
        message: first,
        receiptPlacement: "footer",
        duplicate: hasBody,
      });
    }
  }

  const failures: (typeof groups)[number][] = [];
  for (const [runId, event] of holdingRuns) {
    if (event.status !== "failed") continue;
    const group = byRun.get(runId);
    if (group) group.failure = event;
    else failures.push({ at: event.at, runId, rows: [], failure: event });
  }
  failures.sort((a, b) => a.at.localeCompare(b.at));

  let failureIndex = 0;
  const timeline = groups.flatMap((group) => {
    const start = failureIndex;
    while (failures[failureIndex] && failures[failureIndex]!.at <= group.at) failureIndex++;
    return [...failures.slice(start, failureIndex), group];
  });
  timeline.push(...failures.slice(failureIndex));

  let previousItemId: string | undefined;
  return timeline.flatMap(({ rows, receipts, runId, at, failure }) => {
    const itemId = runId ? holdingRuns.get(runId)?.itemId : undefined;
    const headingItemId = itemId === previousItemId ? undefined : itemId;
    if (runId || rows.some((row) => row.kind === "message" && row.message.role === "bot")) {
      previousItemId = itemId;
    }
    const messages = [...rows, ...(receipts ?? [])];
    const separatorAt = messages.some((row) =>
      row.kind === "message" ? separators.has(row.message.id) : separators.has(row.messages[0]!.id),
    )
      ? at
      : undefined;
    const ordered: TimelineRow[] = failure
      ? [...messages, { kind: "failure", event: failure }]
      : messages;
    return ordered.map((row, index) => ({
      ...row,
      runId,
      groupStart: index === 0,
      headingItemId: index === 0 ? headingItemId : undefined,
      separatorAt: index === 0 ? separatorAt : undefined,
      groupAt: at,
    }));
  });
}
