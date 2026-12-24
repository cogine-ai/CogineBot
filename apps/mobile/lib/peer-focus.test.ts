import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { exchangeHistory, history, updateHistory } from "./peer-history";

function sent(seq: number, toBotId = "peer"): ThreadMessage {
  return {
    id: String(seq),
    threadId: "thread",
    seq,
    role: "bot",
    botId: "sender",
    createdAt: new Date(2026, 1, 10, 9, seq).toISOString(),
    blocks: [{ kind: "bot_message_sent", toBotId, toBotName: "Peer", text: "Same text" }],
  };
}
const page = (numbers: number[], olderCursor: number | null) => ({
  threadId: "thread",
  messages: numbers.map((n) => sent(n)),
  olderCursor,
});

it("opens the exact tapped receipt even with repeated text and keeps the newer replies", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page([5, 6, 7], null))
    .mockResolvedValueOnce(page([5], null))
    .mockResolvedValueOnce(page([5, 6, 7, 8], null));
  const first = await exchangeHistory(call, "sender", "peer", "6");
  expect(first.jump).toBe(false);
  expect(first.latest.rows.map((m) => m.seq)).toEqual([6, 7]);
  expect(first.latest.cursors).toEqual([{ target: { botId: "sender" }, before: 6 }]);
  expect(call).toHaveBeenCalledTimes(1);
  const older = await history(call, "sender", "peer", first.latest.cursors);
  const fresh = await exchangeHistory(call, "sender", "peer", "6");
  const combined = updateHistory(updateHistory(first.latest, older), fresh.latest);
  expect(combined.rows.map((m) => m.seq)).toEqual([5, 6, 7, 8]);
  expect(combined.cursors).toEqual([]);
});

it("opens a distant message in a bounded window and offers a jump across a gap", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page([400, 401], 400))
    .mockResolvedValueOnce(page([1, 2, 3], null));
  const opened = await exchangeHistory(call, "sender", "peer", "2");
  expect(call).toHaveBeenLastCalledWith("threads/messages", {
    botId: "sender",
    includePeerRuns: true,
    around: { messageId: "2" },
  });
  expect(opened.jump).toBe(true);
  expect(opened.latest.rows.map((m) => m.seq)).toEqual([2, 3]);
  expect(opened.latest.cursors[0]?.before).toBe(2);
});

it("joins overlapping windows without duplicating the matching row", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page([3, 4, 5], 3))
    .mockResolvedValueOnce(page([1, 2, 3, 4], null));
  const opened = await exchangeHistory(call, "sender", "peer", "2");
  expect(opened.jump).toBe(false);
  expect(opened.latest.rows.map((m) => m.seq)).toEqual([2, 3, 4, 5]);
});

it("keeps a later reply when ordinary messages bridge the two pages", async () => {
  const other = { ...sent(3), blocks: [{ kind: "text", text: "Update" }] };
  const reply = {
    ...sent(4),
    role: "user",
    blocks: [
      { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Peer", text: "Ready" },
    ],
  };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...page([], 4), messages: [reply] })
    .mockResolvedValueOnce({ ...page([], null), messages: [sent(2), other] });
  const opened = await exchangeHistory(call, "sender", "peer", "2");
  expect(opened.jump).toBe(false);
  expect(opened.latest.rows.map((m) => m.seq)).toEqual([2, 4]);
  expect(opened.latest.cursors).toEqual([]);
});

it("does not request a missing target twice on a complete page", async () => {
  const call = vi.fn().mockResolvedValueOnce(page([1, 3], null));
  const opened = await exchangeHistory(call, "sender", "peer", "2");
  expect(opened.latest.rows).toEqual([]);
  expect(opened.jump).toBe(true);
  expect(call).toHaveBeenCalledTimes(1);
});

it.each([
  page([11, 12], 11),
  { ...page([], null), messages: [{ ...sent(2), role: "user" }] },
  { ...page([], null), messages: [sent(2, "other")] },
  { ...page([2], null), threadId: "changed" },
  { ...page([], null), messages: [{ ...sent(2), botId: "other" }] },
])("never substitutes a recent or unrelated receipt for an unavailable event", async (around) => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page([11, 12], 11))
    .mockResolvedValueOnce(around);
  const opened = await exchangeHistory(call, "sender", "peer", "2");
  expect(opened.jump).toBe(true);
  expect(opened.latest.rows).toEqual([]);
  expect(opened.latest.cursors).toEqual([]);
});

it("discards a late backfill when a workbench receipt disappears during a burst", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page([6, 7], 6))
    .mockResolvedValueOnce(page([5], null))
    .mockResolvedValueOnce(page([130, 131], 130))
    .mockResolvedValueOnce(page([130, 131], 130));
  const original = await exchangeHistory(call, "sender", "peer", "6");
  const earlier = await history(call, "sender", "peer", original.latest.cursors);
  const refreshed = await exchangeHistory(call, "sender", "peer", "6");
  const cleared = updateHistory(original.latest, refreshed.latest);
  expect(refreshed.jump).toBe(true);
  expect(updateHistory(cleared, earlier)).toEqual({ pages: [], rows: [], cursors: [] });
  expect(updateHistory(updateHistory(original.latest, earlier), refreshed.latest)).toEqual(cleared);
});
