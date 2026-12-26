import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  peerConversations,
  peerMessagesFrom,
  peerReceiptReplyTimes,
  peerReceiptStatus,
} from "./peer-receipts.js";

function message(id: string, createdAt: string, blocks: ThreadMessage["blocks"]): ThreadMessage {
  return { id, threadId: "t_1", seq: 1, role: "bot", blocks, createdAt };
}

const sentToAnalyst = message("m_1", "2026-08-25T10:00:00.000Z", [
  { kind: "bot_message_sent", toBotId: "b_2", toBotName: "Analyst", text: "chart q3" },
]);
const replyFromAnalyst = message("m_2", "2026-08-25T10:01:00.000Z", [
  { kind: "bot_message_received", fromBotId: "b_2", fromBotName: "Analyst", text: "done" },
]);
const plainText = message("m_3", "2026-08-25T10:02:00.000Z", [{ kind: "text", text: "hello" }]);

it("distinguishes a result from its delivery and preserves a policy stop", () => {
  const sent = {
    kind: "bot_message_sent",
    toBotId: "b_2",
    toBotName: "Analyst",
    text: "Report",
    intent: "result",
    deliveryStatus: "completed",
  } as const;
  expect(peerReceiptStatus(sent)).toBe("completed");
  expect(peerReceiptStatus({ ...sent, outcomeUnknown: true })).toBe("outcome_unknown");
  expect(
    peerReceiptStatus({ ...sent, outcomeUnknown: true, deliveryStatus: "policy_disabled" }),
  ).toBe("policy_disabled");
  expect(peerReceiptStatus({ ...sent, deliveryStatus: "waiting_peer" })).toBe("completed");
  expect(peerReceiptStatus({ ...sent, intent: "request", deliveryStatus: "waiting_peer" })).toBe(
    "waiting_peer",
  );
});

describe("peer conversations", () => {
  const messages = [sentToAnalyst, replyFromAnalyst, plainText];

  it("reads both directions out of the thread", () => {
    expect(peerMessagesFrom(messages)).toEqual([
      expect.objectContaining({ direction: "sent", peerBotName: "Analyst", text: "chart q3" }),
      expect.objectContaining({ direction: "received", peerBotName: "Analyst", text: "done" }),
    ]);
  });

  it("groups an exchange with one peer into a single conversation", () => {
    const conversations = peerConversations(messages);
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.peerBotName).toBe("Analyst");
    expect(conversations[0]?.messages).toHaveLength(2);
    expect(conversations[0]?.lastText).toBe("done");
  });

  it("orders conversations by most recent activity", () => {
    const older = message("m_0", "2026-08-24T09:00:00.000Z", [
      { kind: "bot_message_sent", toBotId: "b_3", toBotName: "Scout", text: "look into it" },
    ]);
    expect(peerConversations([older, ...messages]).map((c) => c.peerBotName)).toEqual([
      "Analyst",
      "Scout",
    ]);
  });

  it("finds nothing in a thread with no peer traffic", () => {
    expect(peerConversations([plainText])).toEqual([]);
  });

  it("keeps multiple exchanges in one row distinct, including two sends to the same peer", () => {
    const row = message("multi", "2026-08-25T10:01:00.000Z", [
      { kind: "text", text: "not a receipt" },
      { kind: "bot_message_sent", toBotId: "b_2", toBotName: "Analyst", text: "first" },
      { kind: "bot_message_sent", toBotId: "b_2", toBotName: "Analyst", text: "second" },
    ]);
    const peer = peerConversations([row])[0]!;
    expect(peer.messages.map(({ id }) => id)).toEqual(["t_1:multi:1", "t_1:multi:2"]);
    expect(peer.messages.map(({ text }) => text)).toEqual(["first", "second"]);
  });

  it("filters a group exchange by its originating Bot without dropping an untagged direct reply", () => {
    const own = { ...sentToAnalyst, botId: "origin" };
    const other = { ...sentToAnalyst, id: "other", botId: "another-member" };
    expect(peerConversations([own, other, replyFromAnalyst], "origin")[0]?.messages).toHaveLength(
      2,
    );
    expect(peerMessagesFrom([other], "origin")).toEqual([]);
  });

  it("preserves confidential markers on sent and received peer messages", () => {
    const confidentialSent = message("c_1", "2026-08-25T10:03:00.000Z", [
      {
        kind: "bot_message_sent",
        toBotId: "b_2",
        toBotName: "Analyst",
        text: "secret ask",
        confidential: true,
      },
    ]);
    const confidentialReply = message("c_2", "2026-08-25T10:04:00.000Z", [
      {
        kind: "bot_message_received",
        fromBotId: "b_2",
        fromBotName: "Analyst",
        text: "secret reply",
        confidential: true,
      },
    ]);
    const items = peerConversations([sentToAnalyst, confidentialSent, confidentialReply])[0]!
      .messages;
    expect(items[0]).not.toHaveProperty("confidential");
    expect(items[1]).toMatchObject({ direction: "sent", confidential: true });
    expect(items[2]).toMatchObject({ direction: "received", confidential: true });
  });
});

it("attributes each reply only to the send immediately before it to that peer", () => {
  const nextSend = { ...sentToAnalyst, id: "next" };
  const receivedBeforeAnySend = { ...replyFromAnalyst, id: "older" };
  const otherBotSend = { ...sentToAnalyst, id: "other", botId: "another-bot" };
  const laterSend = { ...sentToAnalyst, id: "later" };
  expect([
    ...peerReceiptReplyTimes(
      [receivedBeforeAnySend, sentToAnalyst, nextSend, otherBotSend, replyFromAnalyst, laterSend],
      "origin",
    ),
  ]).toEqual([["t_1:next:0", replyFromAnalyst.createdAt]]);
});

it("does not attribute a reply addressed to an earlier send to a later request", () => {
  const nextSend = { ...sentToAnalyst, id: "next" };
  const lateReply = { ...replyFromAnalyst, replyToMessageId: sentToAnalyst.id };
  const matchingReply = { ...replyFromAnalyst, id: "matching", replyToMessageId: nextSend.id };

  expect(peerReceiptReplyTimes([sentToAnalyst, nextSend, lateReply], "origin")).toEqual(new Map());
  expect(
    peerReceiptReplyTimes([sentToAnalyst, nextSend, lateReply, matchingReply], "origin"),
  ).toEqual(new Map([["t_1:next:0", matchingReply.createdAt]]));
});
