import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { Cursor } from "./peer-history";
import { history, updateHistory } from "./peer-history";

const direct = { botId: "source" };
const group = { groupId: "group" };
const receipt: ThreadMessage = {
  id: "sent",
  threadId: "direct",
  seq: 10,
  role: "bot",
  botId: "source",
  createdAt: "2026-05-02T10:00:00Z",
  blocks: [{ kind: "bot_message_sent", toBotId: "peer", toBotName: "Peer", text: "ping" }],
};

it("scans a sparse group independently of a matching direct thread", async () => {
  const later = {
    ...receipt,
    threadId: "group",
    id: "group-sent",
    createdAt: "2026-05-02T10:30:00Z",
  };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({
      threadId: "group",
      messages: [{ ...later, botId: "another" }],
      olderCursor: 12,
    })
    .mockResolvedValueOnce({ threadId: "group", messages: [later], olderCursor: 8 });
  const result = await history(call, "source", "peer", [{ target: direct }, { target: group }]);
  expect(result.rows).toEqual([receipt, later]);
  expect(result.cursors).toEqual([
    { target: direct, before: 10 },
    { target: group, before: 8 },
  ]);
  expect(call).toHaveBeenCalledTimes(3);
});
it("bounds a sparse scan and retains the next cursor", async () => {
  let before = 10;
  const call = vi
    .fn()
    .mockImplementation(async () => ({ threadId: "direct", messages: [], olderCursor: --before }));
  const initial = await history(call, "source", "peer", [{ target: direct }]);
  expect(initial).toMatchObject({
    rows: [],
    cursors: [{ target: direct, before: 5 }],
  });
  expect(call).toHaveBeenCalledTimes(5);
  const refresh = await history(call, "source", "peer", [{ target: direct }], initial);
  expect(refresh.cursors).toEqual([{ target: direct, before: 4 }]);
  expect(call).toHaveBeenCalledTimes(6);
});

// A visible group conversation reads both threads. Their cursors advance independently.
it("keeps loaded history through refresh and a late earlier page without reopening an exhausted group", async () => {
  const groupSent = { ...receipt, id: "group-receipt", threadId: "group", seq: 15 };
  const earlier = { ...receipt, id: "old", seq: 5, createdAt: "2026-05-02T08:00:00Z" };
  const latest = { ...receipt, blocks: [{ ...receipt.blocks[0]!, text: "updated" }] };
  const reply: ThreadMessage = {
    ...receipt,
    id: "reply",
    seq: 11,
    createdAt: "2026-05-02T11:00:00Z",
    blocks: [
      { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Peer", text: "pong" },
    ],
  };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({ threadId: "group", messages: [groupSent], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [earlier], olderCursor: 5 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [latest, reply], olderCursor: 10 })
    .mockResolvedValueOnce({ threadId: "group", messages: [groupSent], olderCursor: 15 });
  const targets = [{ target: direct }, { target: group }];
  const initial = await history(call, "source", "peer", targets);
  const older = await history(call, "source", "peer", initial.cursors);
  const refresh = await history(call, "source", "peer", targets, initial);
  for (const result of [
    updateHistory(updateHistory(initial, older), refresh),
    updateHistory(updateHistory(initial, refresh), older),
  ]) {
    expect(result.rows).toEqual([earlier, latest, groupSent, reply]);
    expect(result.cursors).toEqual([{ target: direct, before: 5 }]);
  }
});

it("can page across a burst and discards obsolete rows after clearing a thread", async () => {
  const recent = { ...receipt, id: "burst", seq: 220 };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [recent], olderCursor: 220 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: null });
  const read = (targets: Cursor[] = [{ target: direct }]) =>
    history(call, "source", "peer", targets);
  const initial = await read();
  const live = updateHistory(
    initial,
    await history(call, "source", "peer", [{ target: direct }], initial),
  );
  expect(live.rows).toEqual([receipt, recent]);
  expect(live.cursors).toEqual([{ target: direct, before: 220 }]);
  const cleared = updateHistory(
    live,
    await history(call, "source", "peer", [{ target: direct }], live),
  );
  expect(updateHistory(cleared, await read(live.cursors)).rows).toEqual([]);
});

it("retains the requested earlier page if a simultaneous burst opens a newer gap", async () => {
  const earlier = { ...receipt, id: "older", seq: 5 };
  const recent = { ...receipt, id: "newest", seq: 3000 };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [earlier], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [recent], olderCursor: 3000 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [], olderCursor: null });
  const targets = [{ target: direct }];
  const initial = await history(call, "source", "peer", targets);
  const older = await history(call, "source", "peer", initial.cursors);
  const refresh = await history(call, "source", "peer", targets, initial);
  const late = updateHistory(updateHistory(initial, refresh), older);
  const early = updateHistory(updateHistory(initial, older), refresh);
  expect(late).toEqual(early);
  expect(late.rows.map((r) => r.id)).toEqual(["older", "sent", "newest"]);
  expect(late.cursors).toEqual([{ target: direct, before: 3000 }]);
  const cleared = await history(call, "source", "peer", targets, initial);
  expect(updateHistory(updateHistory(initial, cleared), older).rows).toEqual([]);
});

it("drops cleared history and a late page during a burst without resetting the other thread", async () => {
  const earlier = { ...receipt, id: "old", seq: 5 };
  const groupSent = { ...receipt, threadId: "group", id: "group-sent" };
  const after = { ...receipt, id: "fresh", seq: 210 };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({ threadId: "group", messages: [groupSent], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [earlier], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [after], olderCursor: 210 })
    .mockResolvedValueOnce({ threadId: "group", messages: [groupSent], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [], olderCursor: null });
  const targets = [{ target: direct }, { target: group }];
  const initial = await history(call, "source", "peer", targets);
  const older = await history(call, "source", "peer", initial.cursors);
  const fresh = await history(call, "source", "peer", targets, initial);
  for (const result of [
    updateHistory(updateHistory(initial, older), fresh),
    updateHistory(updateHistory(initial, fresh), older),
  ]) {
    expect(result.rows.map((m) => m.id).sort()).toEqual(["fresh", "group-sent"]);
    expect(result.cursors).toEqual([{ target: direct, before: 210 }]);
  }
  expect(call).toHaveBeenCalledTimes(6);
  expect(call).toHaveBeenLastCalledWith("threads/messages", {
    ...direct,
    includePeerRuns: true,
    before: 11,
  });
});

it("keeps a pre-clear page out after an empty refresh and another full page", async () => {
  const after = { ...receipt, id: "fresh", seq: 110 };
  const call = vi
    .fn()
    .mockResolvedValueOnce({ threadId: "direct", messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({
      threadId: "direct",
      messages: [{ ...receipt, id: "old", seq: 5 }],
      olderCursor: null,
    })
    .mockResolvedValueOnce({ threadId: "direct", messages: [], olderCursor: null })
    .mockResolvedValueOnce({ threadId: "direct", messages: [after], olderCursor: 110 })
    .mockResolvedValueOnce({ threadId: "direct", messages: [after], olderCursor: 110 });
  const targets = [{ target: direct }];
  const initial = await history(call, "source", "peer", targets);
  const older = await history(call, "source", "peer", initial.cursors);
  const cleared = await history(call, "source", "peer", targets, initial);
  const fresh = await history(call, "source", "peer", targets, cleared);
  const again = await history(call, "source", "peer", targets, fresh);
  const latest = updateHistory(updateHistory(updateHistory(initial, cleared), fresh), again);
  expect(updateHistory(latest, older).rows).toEqual([after]);
  expect(call).toHaveBeenCalledTimes(5);
});
