import type { HoldingListItem, ThreadMessage } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { holdingProgress } from "./holding-progress.js";
import { peerReceiptReplyTimes, withoutPeerReceipts } from "./peer-receipts.js";

const createdAt = "2026-01-01T12:00:00Z";
const work: HoldingListItem = {
  id: "review",
  botId: "chief",
  title: "Review checkout",
  status: "open",
  notes: "",
  createdAt,
  updatedAt: createdAt,
  waitKinds: ["teammate"],
};

it("keeps the Bot's body and resolves a holding wait from the individual receipt", () => {
  const send: ThreadMessage = {
    id: "send",
    threadId: "thread",
    botId: "chief",
    role: "bot",
    seq: 1,
    createdAt,
    blocks: [
      { kind: "text", text: "I asked for a review." },
      {
        kind: "bot_message_sent",
        toBotId: "reviewer",
        toBotName: "Reviewer",
        intent: "request",
        deliveryStatus: "waiting_peer",
        holdingId: work.id,
        text: "Check the checkout results.",
      },
    ],
  };
  const reply: ThreadMessage = {
    id: "reply",
    threadId: send.threadId,
    role: "user",
    seq: 2,
    createdAt: "2026-01-01T12:05:00Z",
    replyToMessageId: send.id,
    blocks: [
      {
        kind: "bot_message_received",
        fromBotId: "reviewer",
        fromBotName: "Reviewer",
        text: "Ready.",
      },
    ],
  };
  expect(withoutPeerReceipts([send, reply])).toEqual([{ ...send, blocks: [send.blocks[0]] }]);
  expect(holdingProgress([work], [], [send], new Map())[0]?.peers).toEqual([
    { name: "Reviewer", at: createdAt },
  ]);
  expect(
    holdingProgress([work], [], [send, reply], peerReceiptReplyTimes([send, reply], "chief")),
  ).toEqual([]);
  expect(holdingProgress([{ ...work, status: "parked" }], [], [send], new Map())).toEqual([]);
});

it("shows a stage note for open work before platform facts are available", () => {
  const item = { ...work, stageNote: "Checking the checkout.", waitKinds: [] };
  expect(holdingProgress([item], [], [], undefined)).toMatchObject([{ item }]);
  expect(holdingProgress([{ ...item, status: "parked" }], [], [], undefined)).toEqual([]);
});
