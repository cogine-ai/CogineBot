import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { history } from "./peer-history";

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
    .mockResolvedValueOnce({ messages: [receipt], olderCursor: 10 })
    .mockResolvedValueOnce({ messages: [{ ...later, botId: "another" }], olderCursor: 12 })
    .mockResolvedValueOnce({ messages: [later], olderCursor: 8 });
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
  const call = vi.fn().mockImplementation(async () => ({ messages: [], olderCursor: --before }));
  expect(await history(call, "source", "peer", [{ target: direct }])).toEqual({
    rows: [],
    cursors: [{ target: direct, before: 5 }],
  });
});
