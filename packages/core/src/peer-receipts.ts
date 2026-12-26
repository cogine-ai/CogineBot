import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { botMessageExpectsReply } from "./bot-messages.js";

type PeerBlock = Extract<MessageBlock, { kind: "bot_message_sent" | "bot_message_received" }>;
type SentBlock = Extract<PeerBlock, { kind: "bot_message_sent" }>;

export interface PeerMessage {
  id: string;
  messageId: string;
  direction: "sent" | "received";
  peerBotId: string;
  peerBotName: string;
  text: string;
  createdAt: string;
  confidential?: boolean;
  replyToMessageId?: string;
  replyDeliveryStatus?: SentBlock["deliveryStatus"];
}

export interface PeerConversation {
  peerBotId: string;
  peerBotName: string;
  messages: PeerMessage[];
  lastText: string;
  lastAt: string;
}

export type PeerReceiptTarget = {
  receiptId: string;
  botId?: string;
  peerBotId: string;
  peerBotName: string;
};

export function peerReceiptId(message: ThreadMessage, blockIndex: number): string {
  return `${message.threadId}:${message.id}:${blockIndex}`;
}

function isPeerBlock(block: MessageBlock): block is PeerBlock {
  return block.kind === "bot_message_sent" || block.kind === "bot_message_received";
}

export function withoutPeerReceipts<T extends Pick<ThreadMessage, "id" | "blocks">>(
  messages: readonly T[],
  retain?: ReadonlySet<string>,
): T[] {
  return messages.flatMap((message) => {
    const blocks = message.blocks.filter((block) => !isPeerBlock(block));
    if (blocks.length === 0 && !retain?.has(message.id)) return [];
    return [blocks.length === message.blocks.length ? message : { ...message, blocks }];
  });
}

export function peerSentDeliveryStatus(block: SentBlock): SentBlock["deliveryStatus"] {
  return block.deliveryStatus === "waiting_peer" &&
    !botMessageExpectsReply(block.intent, block.handoff)
    ? undefined
    : block.deliveryStatus;
}

/** Delivery can finish even when the responding Bot has no verified result. */
export function peerReceiptStatus(block: PeerBlock) {
  if (block.kind === "bot_message_sent" && block.deliveryStatus === "policy_disabled") {
    return block.deliveryStatus;
  }
  if (block.outcomeUnknown) return "outcome_unknown";
  if (block.kind === "bot_message_received" || !block.deliveryStatus) return undefined;
  // A notification can be delivered without ever expecting a reply.
  return peerSentDeliveryStatus(block) ?? "completed";
}

export function peerMessagesFrom(
  messages: readonly ThreadMessage[],
  botId?: string,
): PeerMessage[] {
  const collected: PeerMessage[] = [];
  for (const message of messages) {
    // A group thread can contain receipts from several Bots to the same peer.
    if (botId && message.botId && message.botId !== botId) continue;
    for (const [index, block] of message.blocks.entries()) {
      if (!isPeerBlock(block)) continue;
      collected.push(
        block.kind === "bot_message_sent"
          ? {
              id: peerReceiptId(message, index),
              messageId: message.id,
              direction: "sent",
              peerBotId: block.toBotId,
              peerBotName: block.toBotName,
              text: block.text,
              createdAt: message.createdAt,
              ...(block.confidential ? { confidential: true } : {}),
              ...(block.deliveryStatus && {
                replyDeliveryStatus: peerSentDeliveryStatus(block),
              }),
            }
          : {
              id: peerReceiptId(message, index),
              messageId: message.id,
              direction: "received",
              peerBotId: block.fromBotId,
              peerBotName: block.fromBotName,
              text: block.text,
              createdAt: message.createdAt,
              ...(block.confidential ? { confidential: true } : {}),
              ...(message.replyToMessageId && { replyToMessageId: message.replyToMessageId }),
            },
      );
    }
  }
  return collected;
}

export function peerReplyStatus(messages: readonly PeerMessage[]) {
  const latest = messages.at(-1);
  const lastReply = messages.findLast((message) => message.direction === "received");
  return {
    repliedAt: lastReply?.createdAt,
    waiting: latest?.replyDeliveryStatus === "waiting_peer",
    delivery: latest?.replyDeliveryStatus,
  };
}

/** Match replies within each send's window, using an explicit target when present. */
export function peerReceiptReplyTimes(
  messages: readonly ThreadMessage[],
  botId: string,
): ReadonlyMap<string, string> {
  const latestSend = new Map<string, PeerMessage>();
  const replies = new Map<string, string>();
  for (const receipt of peerMessagesFrom(messages, botId)) {
    if (receipt.direction === "sent") {
      latestSend.set(receipt.peerBotId, receipt);
    } else {
      const send = latestSend.get(receipt.peerBotId);
      if (send && (!receipt.replyToMessageId || receipt.replyToMessageId === send.messageId)) {
        replies.set(send.id, receipt.createdAt);
      }
    }
  }
  return replies;
}

/** One conversation per peer, most recently active first. */
export function peerConversations(
  messages: readonly ThreadMessage[],
  botId?: string,
): PeerConversation[] {
  const byPeer = new Map<string, PeerConversation>();
  for (const peerMessage of peerMessagesFrom(messages, botId)) {
    const existing = byPeer.get(peerMessage.peerBotId);
    if (existing) {
      existing.messages.push(peerMessage);
      // Names can change; the newest one wins.
      existing.peerBotName = peerMessage.peerBotName;
      existing.lastText = peerMessage.text;
      existing.lastAt = peerMessage.createdAt;
      continue;
    }
    byPeer.set(peerMessage.peerBotId, {
      peerBotId: peerMessage.peerBotId,
      peerBotName: peerMessage.peerBotName,
      messages: [peerMessage],
      lastText: peerMessage.text,
      lastAt: peerMessage.createdAt,
    });
  }
  return [...byPeer.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/** A live update wins a slower historical copy; history and SSE can cover the same row. */
export function mergePeerHistory(
  history: readonly ThreadMessage[],
  incoming: readonly ThreadMessage[],
): ThreadMessage[] {
  const messages = new Map<string, ThreadMessage>();
  for (const message of [...history, ...incoming]) {
    const key = `${message.threadId}:${message.id}`;
    const previous = messages.get(key);
    if (!previous || message.seq >= previous.seq) messages.set(key, message);
  }
  return [...messages.values()].sort(
    (a, b) =>
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
      a.seq - b.seq ||
      a.id.localeCompare(b.id),
  );
}
