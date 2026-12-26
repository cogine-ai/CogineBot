import type {
  HoldingListItem,
  HoldingPullRequest,
  MessageBlock,
  ThreadMessage,
} from "@rakazo/contracts";
import type { HoldingProgress } from "@rakazo/core";
import {
  holdingProgress,
  peerReceiptId,
  peerReceiptReplyTimes,
  t3SessionPhase,
} from "@rakazo/core";
import type { MobileMessage } from "./api";
import { t } from "./i18n";

export function sessionStatus(status: ReturnType<typeof t3SessionPhase>) {
  return {
    idle: t("Created"),
    stopped: t("Stopped"),
    running: t("Running"),
    blocked: t("Blocked"),
    completed: t("Completed"),
    failed: t("Failed"),
  }[status];
}

export function pullRequestStatus(status: HoldingPullRequest["status"]) {
  if (!status) return undefined;
  return {
    checks_running: t("Checks running"),
    checks_passed: t("Checks passed"),
    checks_failed: t("Checks failed"),
    merged: t("Merged"),
  }[status];
}

export function progressDetail(item: HoldingListItem, row?: HoldingProgress) {
  if (item.status !== "open" || item.kind === "standing") return undefined;
  // Only the chat can reconcile a delayed wait flag against the current receipts.
  const parts: string[] = [];
  if (item.waitKinds.includes("owner")) parts.push(t("Waiting for you"));
  else if (item.attentionAt) parts.push(t("Needs you"));
  else if (row?.waitingOnPeer) {
    const name = row.peers.map((peer) => peer.name).join(", ");
    parts.push(name ? t("Waiting for {name}", { name }) : t("Waiting for a teammate"));
  } else if (item.t3Session) {
    parts.push(`T3 · ${sessionStatus(t3SessionPhase(item.t3Session))}`);
  } else if (item.waitKinds.includes("running")) parts.push(t("Running"));

  if (item.pullRequest) {
    parts.push(`PR #${item.pullRequest.number}`);
    const status = pullRequestStatus(item.pullRequest.status);
    if (status) parts.push(status);
  } else if (item.stageNote) parts.push(item.stageNote);
  return parts.join(" · ") || undefined;
}

export function threadPeerReplies(
  botId: string,
  threadId: string,
  messages: readonly MobileMessage[],
) {
  const receipts = messages.filter(
    (message): message is ThreadMessage =>
      message.threadId === threadId &&
      (!message.botId || message.botId === botId) &&
      !!message.createdAt &&
      message.seq !== undefined &&
      message.blocks.some(
        (block) => block.kind === "bot_message_sent" || block.kind === "bot_message_received",
      ),
  );
  const replyTimes = peerReceiptReplyTimes(receipts, botId);
  const byMessage = new Map<string, ReadonlySet<MessageBlock>>();
  for (const message of receipts) {
    const replied = message.blocks.filter(
      (block, index) =>
        block.kind === "bot_message_sent" && replyTimes.has(peerReceiptId(message, index)),
    );
    if (replied.length) byMessage.set(message.id, new Set(replied));
  }
  return { receipts, replyTimes, byMessage };
}

export type ThreadPeerReplies = ReturnType<typeof threadPeerReplies>;

export function chatProgress(
  botId: string,
  items: readonly HoldingListItem[],
  peers?: ThreadPeerReplies,
) {
  // Servers predating openOnly return the full list.
  const open = items.filter(
    (item) => item.botId === botId && item.status === "open" && item.kind !== "standing",
  );
  const count = open.length;
  if (!count) return { count };
  const rows = holdingProgress(open, [], peers?.receipts ?? [], peers?.replyTimes);
  const item =
    rows.find((row) => row.waitingOnOwner)?.item ??
    open.find((task) => task.attentionAt) ??
    rows[0]?.item;
  if (!item) return { count };
  return {
    count,
    title: item.title,
    detail: progressDetail(
      item,
      rows.find((row) => row.item.id === item.id),
    ),
  };
}
