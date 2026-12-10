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

it("keeps an owner question visible ahead of holdings with only pull request data", () => {
  const prs = [1, 2, 3].map((number) => ({
    ...work,
    id: `pr-${number}`,
    waitKinds: [],
    pullRequest: { url: `https://github.com/fixture-owner/fixture-repo/pull/${number}`, number },
  }));
  const question: HoldingListItem = { ...work, id: "question", waitKinds: ["owner"] };
  expect(holdingProgress([...prs, question], [], [], undefined).map(({ item }) => item.id)).toEqual(
    [question.id, "pr-1", "pr-2", "pr-3"],
  );
});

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
