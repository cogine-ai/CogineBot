import type { HoldingActivity, HoldingListItem, ThreadMessage } from "@rakazo/contracts";
import { peerReceiptId, peerSentDeliveryStatus } from "./peer-receipts.js";

export function holdingProgress(
  items: readonly HoldingListItem[],
  activity: readonly HoldingActivity[],
  messages: readonly ThreadMessage[],
  replyTimes: ReadonlyMap<string, string> | undefined,
) {
  const runs = new Map(activity.map((event) => [event.runId, event]));
  const runningSince = new Map<string, string>();
  for (const run of activity) {
    if (run.status === "running" && run.itemId) {
      const known = runningSince.get(run.itemId);
      if (!known || run.at > known) runningSince.set(run.itemId, run.at);
    }
  }
  const itemsWithPeerReceipts = new Set<string>();
  const waitingPeers = new Map<string, Map<string, { name: string; at: string }>>();
  for (const message of messages) {
    for (const [index, block] of message.blocks.entries()) {
      if (block.kind !== "bot_message_sent" || peerSentDeliveryStatus(block) !== "waiting_peer")
        continue;
      const itemId = block.holdingId ?? runs.get(message.runId)?.itemId;
      if (!itemId) continue;
      itemsWithPeerReceipts.add(itemId);
      if (replyTimes?.has(peerReceiptId(message, index))) continue;
      const peers = waitingPeers.get(itemId) ?? new Map();
      peers.set(block.toBotId, { name: block.toBotName, at: message.createdAt });
      waitingPeers.set(itemId, peers);
    }
  }
  const rows = items.flatMap((item) => {
    if (item.status !== "open" || item.kind === "standing") return [];
    const running = item.waitKinds.includes("running");
    const waitingOnOwner = item.waitKinds.includes("owner");
    const waitingOnPeer =
      item.waitKinds.includes("teammate") &&
      (!itemsWithPeerReceipts.has(item.id) || waitingPeers.has(item.id));
    if (
      !running &&
      !waitingOnOwner &&
      !waitingOnPeer &&
      !item.t3Session &&
      !item.stageNote &&
      !item.pullRequest
    )
      return [];
    return [
      {
        item,
        running,
        runningSince: runningSince.get(item.id),
        waitingOnOwner,
        waitingOnPeer,
        peers: waitingOnPeer ? [...(waitingPeers.get(item.id)?.values() ?? [])] : [],
      },
    ];
  });
  const hasPlatformActivity = (row: (typeof rows)[number]) =>
    row.running || row.waitingOnOwner || row.waitingOnPeer || Boolean(row.item.t3Session);
  return rows.sort(
    (left, right) => Number(hasPlatformActivity(right)) - Number(hasPlatformActivity(left)),
  );
}

export type HoldingProgress = ReturnType<typeof holdingProgress>[number];
