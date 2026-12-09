// @vitest-environment jsdom
import type { ProductEvent, ThreadMessage } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGroupPeerReplies } from "./group-peer-replies";

const { head, groupPeerReplies, subscriptions } = vi.hoisted(() => ({
  head: vi.fn(),
  groupPeerReplies: vi.fn(),
  subscriptions: vi.fn(),
}));

vi.mock("./rpc", () => ({ rpc: { threads: { head, groupPeerReplies, subscribe: vi.fn() } } }));
vi.mock("@rakazo/core", async (original) => ({
  ...(await original<typeof import("@rakazo/core")>()),
  runThreadSubscription: subscriptions,
}));

function groupSend(id: string, botId: string): ThreadMessage {
  return {
    id,
    threadId: "group-thread",
    seq: 1,
    role: "bot",
    botId,
    createdAt: "2026-10-11T09:00:00Z",
    blocks: [
      { kind: "bot_message_sent", toBotId: "peer", toBotName: "Researcher", text: "Check this" },
    ],
  };
}

const time = "2026-10-11T09:05:00Z";
const reply = (messageId: string) => ({ messageId, peerBotId: "peer", repliedAt: time });
const scope = { groupId: "group", spaceId: "space", sessionId: "session" };
let root: Root;
let current: ReturnType<typeof useGroupPeerReplies>;

function Probe({ messages }: { messages: ThreadMessage[] }) {
  current = useGroupPeerReplies(scope, messages);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  head.mockReset().mockImplementation(async ({ botId }) => ({ threadId: botId, cursor: 0 }));
  groupPeerReplies.mockReset().mockResolvedValue([]);
  subscriptions.mockReset().mockImplementation(({ loadInitial }) => loadInitial());
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("group peer receipt lookups", () => {
  it("publishes each sender independently and only reloads senders with changed receipt IDs", async () => {
    let resolveScout!: (result: ReturnType<typeof reply>[]) => void;
    groupPeerReplies.mockImplementation(async ({ botId, messageIds }) =>
      botId === "chief"
        ? messageIds.map(reply)
        : new Promise((resolve) => {
            resolveScout = resolve;
          }),
    );
    const chief = groupSend("chief-1", "chief");
    const scout = groupSend("scout-1", "scout");
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    expect(current.get(chief.id)?.get("peer")).toBe(time);
    expect(current.has(scout.id)).toBe(false);
    await act(async () =>
      root.render(<Probe messages={[chief, scout, groupSend("chief-2", "chief")]} />),
    );
    expect(
      groupPeerReplies.mock.calls.map(([{ botId, messageIds }]) => [botId, messageIds]),
    ).toEqual([
      ["chief", ["chief-1"]],
      ["scout", ["scout-1"]],
      ["chief", ["chief-2"]],
    ]);
    expect(current.get("chief-2")?.get("peer")).toBe(time);
    expect(head).toHaveBeenCalledTimes(2);
    await act(async () => resolveScout([reply(scout.id)]));
    expect(current.get(scout.id)?.get("peer")).toBe(time);
  });

  it("bounds each request by receipt count and publishes other batches while one is delayed", async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `send-${index}`);
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      messageIds[0] === ids[0] ? new Promise(() => {}) : messageIds.map(reply),
    );
    await act(async () =>
      root.render(<Probe messages={ids.map((id) => groupSend(id, "chief"))} />),
    );
    expect(groupPeerReplies.mock.calls.map(([{ messageIds }]) => messageIds.length)).toEqual([
      100, 100, 5,
    ]);
    expect(current.size).toBe(105);
    expect(current.get("send-204")?.get("peer")).toBe(time);
  });

  it("refreshes only the linked receipt, drops cleared replies, and ignores stale responses", async () => {
    groupPeerReplies.mockResolvedValueOnce([reply("send-1")]);
    let resolveLate!: (result: ReturnType<typeof reply>[]) => void;
    groupPeerReplies.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    await act(async () =>
      root.render(
        <Probe messages={[groupSend("send-1", "chief"), groupSend("send-2", "chief")]} />,
      ),
    );
    expect(current.get("send-1")?.get("peer")).toBe(time);
    const { applyEvent } = subscriptions.mock.calls[0]![0];
    const event = {
      id: "reply-event",
      botId: "chief",
      threadId: "chief",
      spaceId: scope.spaceId,
      seq: 1,
      createdAt: time,
    };
    let seq = 0;
    const changed = (id: string) =>
      applyEvent({
        ...event,
        seq: ++seq,
        type: "thread.message.created",
        payload: { replyToMessageId: id },
      } as ProductEvent);
    await act(async () => changed("another-conversation"));
    expect(groupPeerReplies).toHaveBeenCalledTimes(1);
    await act(async () => changed("send-2"));
    expect(groupPeerReplies.mock.calls[1]?.[0].messageIds).toEqual(["send-2"]);
    await act(async () =>
      applyEvent({ ...event, seq: ++seq, type: "thread.cleared", payload: {} } as ProductEvent),
    );
    expect(groupPeerReplies.mock.calls[1]?.[1].signal.aborted).toBe(true);
    await act(async () => resolveLate([reply("send-2")]));
    expect(current.size).toBe(0);
    groupPeerReplies.mockResolvedValueOnce([reply("send-2")]);
    await act(async () => changed("send-2"));
    expect(current.get("send-2")?.get("peer")).toBe(time);
    await act(async () =>
      applyEvent({ ...event, seq: seq - 1, type: "thread.cleared", payload: {} } as ProductEvent),
    );
    expect(current.get("send-2")?.get("peer")).toBe(time);
  });
});
