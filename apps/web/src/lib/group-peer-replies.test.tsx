// @vitest-environment jsdom
import type { ProductEvent, ThreadMessage } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGroupPeerReplies } from "./group-peer-replies";

const { head, groupPeerReplies, subscribeGroupPeerReplies, subscriptions } = vi.hoisted(() => ({
  head: vi.fn(),
  groupPeerReplies: vi.fn(),
  subscribeGroupPeerReplies: vi.fn(),
  subscriptions: vi.fn(),
}));

vi.mock("./rpc", () => ({
  rpc: { threads: { head, groupPeerReplies, subscribeGroupPeerReplies } },
}));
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

function Probe({
  messages,
  memberIds,
  group = scope,
}: {
  messages: ThreadMessage[];
  memberIds?: string[];
  group?: typeof scope;
}) {
  current = useGroupPeerReplies(group, messages, memberIds);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  head.mockReset().mockImplementation(async ({ botId }) => ({ threadId: botId, cursor: 0 }));
  groupPeerReplies.mockReset().mockResolvedValue([]);
  subscribeGroupPeerReplies.mockReset();
  subscriptions.mockReset().mockImplementation(async ({ loadInitial, subscribe }) => {
    await loadInitial();
    await subscribe();
  });
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const unavailable = Object.assign(new Error("Temporarily unavailable"), { status: 503 });

function receiptEvent(seq: number, replyToMessageId?: string): ProductEvent {
  return {
    id: `event-${seq}`,
    spaceId: scope.spaceId,
    threadId: "chief",
    botId: "chief",
    seq,
    createdAt: time,
    type: replyToMessageId ? "thread.message.created" : "thread.cleared",
    payload: replyToMessageId ? { replyToMessageId } : {},
  };
}

function rotatingGroup() {
  const members = Array.from({ length: 10 }, (_, index) => `member-${index}`);
  const history = Array.from({ length: 11 }, (_, index) => `history-${index}`);
  const messages = [...history, ...members].map((botId) => groupSend(`send-${botId}`, botId));
  return { members, history, messages };
}

describe("group peer receipt lookups", () => {
  it("retries a transient failure without waiting for the event stream to refresh", async () => {
    vi.useFakeTimers();
    groupPeerReplies.mockRejectedValueOnce(unavailable).mockResolvedValueOnce([reply("send-1")]);
    await act(async () => root.render(<Probe messages={[groupSend("send-1", "chief")]} />));
    expect(current.has("send-1")).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(groupPeerReplies).toHaveBeenCalledTimes(2);
    expect(subscriptions).toHaveBeenCalledTimes(1);
    expect(current.get("send-1")?.get("peer")).toBe(time);
  });

  it.each([
    { status: 503, attempts: 3 },
    { status: 403, attempts: 1 },
  ])("limits retries for HTTP $status to $attempts attempts", async ({ status, attempts }) => {
    vi.useFakeTimers();
    groupPeerReplies.mockRejectedValue(Object.assign(new Error("Lookup failed"), { status }));
    await act(async () => root.render(<Probe messages={[groupSend("send-1", "chief")]} />));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(groupPeerReplies).toHaveBeenCalledTimes(attempts);
  });

  it.each(["clear", "unmount"])("cancels a scheduled retry on %s", async (action) => {
    vi.useFakeTimers();
    groupPeerReplies.mockRejectedValue(unavailable);
    await act(async () => root.render(<Probe messages={[groupSend("send-1", "chief")]} />));
    expect(groupPeerReplies).toHaveBeenCalledTimes(1);
    await act(async () => {
      if (action === "clear") subscriptions.mock.calls[0]![0].onEvent(receiptEvent(1));
      else root.render(null);
    });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(groupPeerReplies).toHaveBeenCalledTimes(1);
    expect(groupPeerReplies.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it("retries only receipts that a newer read has not superseded", async () => {
    vi.useFakeTimers();
    groupPeerReplies
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce([reply("send-2")])
      .mockResolvedValueOnce([reply("send-1")]);
    await act(async () =>
      root.render(
        <Probe messages={[groupSend("send-1", "chief"), groupSend("send-2", "chief")]} />,
      ),
    );
    await act(async () => subscriptions.mock.calls[0]![0].onEvent(receiptEvent(1, "send-2")));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(groupPeerReplies.mock.calls.map(([input]) => input.messageIds)).toEqual([
      ["send-1", "send-2"],
      ["send-2"],
      ["send-1"],
    ]);
    expect(current.get("send-2")?.get("peer")).toBe(time);
    expect(current.get("send-1")?.get("peer")).toBe(time);
  });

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
    expect(subscriptions).toHaveBeenCalledTimes(1);
    expect(subscribeGroupPeerReplies.mock.calls[0]?.[0]).toEqual({
      groupId: scope.groupId,
      sources: [
        { botId: "chief", cursor: 0 },
        { botId: "scout", cursor: 0 },
      ],
    });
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
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    await act(async () => resolveScout([reply(scout.id)]));
    expect(current.get(scout.id)?.get("peer")).toBe(time);
  });

  it("replaces a subscription when senders change and closes it when the group is left", async () => {
    const chief = groupSend("chief-1", "chief");
    const scout = groupSend("scout-1", "scout");
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    const initialSignal = subscribeGroupPeerReplies.mock.calls[0]?.[1].signal;
    await act(async () => subscriptions.mock.calls[0]![0].onEvent(receiptEvent(4)));
    await act(async () => root.render(<Probe messages={[chief]} />));
    expect(initialSignal.aborted).toBe(true);
    expect(subscribeGroupPeerReplies.mock.calls[1]?.[0].sources).toEqual([
      { botId: "chief", cursor: 4 },
    ]);
    const remainingSignal = subscribeGroupPeerReplies.mock.calls[1]?.[1].signal;
    await act(async () => root.render(null));
    expect(remainingSignal.aborted).toBe(true);
  });

  it("keeps current members and rotates older senders without losing their receipt or cursor", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    const cleared = new Set<string>();
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      messageIds.filter((id: string) => !cleared.has(id)).map(reply),
    );
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    subscriptions.mock.calls[0]![0].onHeartbeat?.();
    const sources = (index: number) => subscribeGroupPeerReplies.mock.calls[index]![0].sources;
    expect(sources(0)).toHaveLength(20);
    expect(current.get("send-history-10")?.get("peer")).toBe(time);
    const initial = subscribeGroupPeerReplies.mock.calls[0]![1].signal;
    cleared.add("send-history-10");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(initial.aborted).toBe(true);
    expect(sources(1)).toEqual([
      ...members.map((botId) => ({ botId, cursor: 0 })),
      { botId: "history-10", cursor: 0 },
    ]);
    expect(current.has("send-history-10")).toBe(false);
    const applyClear = subscriptions.mock.calls[1]![0].onEvent;
    await act(async () =>
      applyClear({ ...receiptEvent(3), botId: "history-10", threadId: "history-10" }),
    );
    expect(current.has("send-history-10")).toBe(false);
    expect(current.get("send-member-0")?.get("peer")).toBe(time);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    subscriptions.mock.calls[2]![0].onHeartbeat?.();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(sources(3).at(-1)).toEqual({ botId: "history-10", cursor: 3 });
    expect(current.has("send-history-10")).toBe(false);
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(4);
  });

  it("rotates after the replay grace when the last source emits just past the deadline", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    const { onEvent } = subscriptions.mock.calls[0]![0];
    const sources: { botId: string }[] = subscribeGroupPeerReplies.mock.calls[0]![0].sources;
    const frame = (botId: string) => ({ ...receiptEvent(1, "other-send"), botId, threadId: botId });
    for (const { botId } of sources.slice(1)) onEvent(frame(botId));
    await act(async () => vi.advanceTimersByTimeAsync(21_000));
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    expect(groupPeerReplies.mock.calls.slice(21).map(([input]) => input.botId)).toEqual([
      members[0],
    ]);
    await act(async () => onEvent(frame(members[0]!)));
    await act(async () => vi.advanceTimersByTimeAsync(4_999));
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(2);
  });

  it.each([21_000, null])(
    "recovers a 21-sender group when the first frame is %s",
    async (frameMs) => {
      vi.useFakeTimers();
      const { members, messages } = rotatingGroup();
      let received = false;
      let inFlight = 0;
      let peak = 0;
      const connections: AbortSignal[] = [];
      const stored = new Set(["send-member-0", "send-history-10"]);
      const delivered: string[] = [];
      subscribeGroupPeerReplies.mockImplementation((_request, { signal }) => {
        expect(connections.every((connection) => connection.aborted)).toBe(true);
        connections.push(signal);
      });
      groupPeerReplies.mockImplementation(async ({ messageIds }) => {
        if (!received) return [];
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return messageIds.filter((id: string) => stored.has(id)).map(reply);
      });
      subscriptions.mockImplementation(async ({ loadInitial, subscribe, onEvent, signal }) => {
        await loadInitial();
        await subscribe();
        const sources = subscribeGroupPeerReplies.mock.calls.at(-1)?.[0].sources;
        if (frameMs === null) return;
        setTimeout(() => {
          if (signal.aborted) return;
          for (const { botId } of sources) {
            if (botId !== "member-0" && botId !== "history-10") continue;
            delivered.push(botId);
            onEvent({ ...receiptEvent(3, `send-${botId}`), botId, threadId: botId });
          }
        }, frameMs);
      });
      await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
      expect(current.size).toBe(0);
      received = true;
      await act(async () => vi.advanceTimersByTimeAsync(59_000));
      expect(current.get("send-member-0")?.get("peer")).toBe(time);
      expect(current.get("send-history-10")?.get("peer")).toBe(time);
      expect(peak).toBeLessThanOrEqual(4);
      const second = subscribeGroupPeerReplies.mock.calls[1]![0].sources;
      expect(second).toContainEqual({ botId: "member-0", cursor: frameMs ? 3 : 0 });
      expect(second).toContainEqual({ botId: "history-10", cursor: 0 });
      expect(delivered).toEqual(frameMs ? ["member-0", "member-0", "history-10"] : []);
      const readCount = groupPeerReplies.mock.calls.length;
      await act(async () => root.render(null));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(groupPeerReplies).toHaveBeenCalledTimes(readCount);
      expect(connections.every((connection) => connection.aborted)).toBe(true);
    },
  );

  it("catches up silent sources across rotations while a fixed source keeps streaming", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    const fast = "member-0";
    const slow = "member-1";
    const connections: AbortSignal[] = [];
    const recovered: string[] = [];
    const stored = new Set<string>();
    let fastCursor = 0;
    let inFlight = 0;
    let peak = 0;
    groupPeerReplies.mockImplementation(async ({ botId, messageIds }) => {
      if (stored.size === 0) return [];
      recovered.push(botId);
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 800));
      inFlight--;
      return messageIds.filter((id: string) => stored.has(id)).map(reply);
    });
    subscribeGroupPeerReplies.mockImplementation((_request, { signal }) => {
      expect(connections.every((connection) => connection.aborted)).toBe(true);
      connections.push(signal);
    });
    subscriptions.mockImplementation(async ({ loadInitial, subscribe, signal, onEvent }) => {
      await loadInitial();
      await subscribe();
      const fastFrames = setInterval(() => {
        onEvent({ ...receiptEvent(++fastCursor, "other-send"), botId: fast, threadId: fast });
      }, 2_000);
      const slowFrame = setTimeout(() => {
        onEvent({ ...receiptEvent(3, "other-send"), botId: slow, threadId: slow });
      }, 21_000);
      signal.addEventListener("abort", () => {
        clearInterval(fastFrames);
        clearTimeout(slowFrame);
      });
    });
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    expect(current.size).toBe(0);
    stored.add(`send-${slow}`);
    stored.add("send-member-9");
    stored.add("send-history-9");
    stored.add("send-history-10");
    await act(async () => vi.advanceTimersByTimeAsync(89_000));

    for (const id of stored) expect(current.get(id)?.get("peer"), id).toBe(time);
    expect(peak).toBe(4);
    expect(recovered).not.toContain(fast);
    expect(recovered.filter((botId) => botId === slow)).toHaveLength(3);
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(3);
    const lastSources = subscribeGroupPeerReplies.mock.calls[2]![0].sources;
    expect(lastSources).toContainEqual({ botId: slow, cursor: 3 });
    expect(lastSources).toContainEqual({ botId: "history-9", cursor: 0 });
    expect(current.size).toBe(4);
  });

  it("keeps queued recovery unique and serves older waiting senders across a rotation", async () => {
    vi.useFakeTimers();
    const { members, history, messages } = rotatingGroup();
    const starts: string[] = [];
    const active = new Set<string>();
    let recovering = false;
    groupPeerReplies.mockImplementation(async ({ botId, messageIds }) => {
      if (!recovering) return [];
      expect(active.has(botId)).toBe(false);
      starts.push(botId);
      active.add(botId);
      expect(active.size).toBeLessThanOrEqual(4);
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      active.delete(botId);
      return messageIds.map(reply);
    });
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    recovering = true;
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    const inFlight = groupPeerReplies.mock.calls.slice(21, 25).map(([, options]) => options.signal);
    const roster = [...members.slice(0, -1), history[10]!];
    await act(async () => root.render(<Probe messages={messages} memberIds={roster} />));
    expect(inFlight).toHaveLength(4);
    expect(inFlight.every((signal) => !signal.aborted)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(67_000));
    expect(starts.slice(0, 21)).toEqual([...members, ...history]);
    expect(current.size).toBe(21);
    expect(current.get("send-history-10")?.get("peer")).toBe(time);
  });

  it("ignores a replaced window's frames and cancels recovery for the previous group", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    const botId = members[0]!;
    const id = `send-${botId}`;
    let finishLookup!: (replies: ReturnType<typeof reply>[]) => void;
    const lookup = new Promise<ReturnType<typeof reply>[]>((resolve) => {
      finishLookup = resolve;
    });
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    groupPeerReplies.mockImplementation(({ groupId, botId: sender }) =>
      groupId === scope.groupId && sender === botId ? lookup : Promise.resolve([]),
    );
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    const previous = subscriptions.mock.calls[0]![0];
    const active = subscriptions.mock.calls[1]![0];
    const recovery = groupPeerReplies.mock.calls[21]![1].signal;
    expect(previous.signal.aborted).toBe(true);
    expect(recovery.aborted).toBe(false);
    const count = groupPeerReplies.mock.calls.length;
    await act(async () => {
      previous.onEvent({ ...receiptEvent(99, id), botId, threadId: botId });
      active.onEvent({ ...receiptEvent(3), botId, threadId: botId });
      active.onEvent({ ...receiptEvent(2, id), botId, threadId: botId });
    });
    expect(recovery.aborted).toBe(true);
    expect(groupPeerReplies).toHaveBeenCalledTimes(count);
    await act(async () =>
      root.render(
        <Probe messages={[groupSend(id, botId)]} group={{ ...scope, groupId: "next" }} />,
      ),
    );
    expect(active.signal.aborted).toBe(true);
    await act(async () => finishLookup([reply(id)]));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current.size).toBe(0);
    expect(
      groupPeerReplies.mock.calls.slice(count).every(([input]) => input.groupId === "next"),
    ).toBe(true);
  });

  it.each([400, 404])(
    "does not retry a shared subscription rejected with HTTP %s",
    async (status) => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      let stored = false;
      groupPeerReplies.mockImplementation(async () => (stored ? [reply("send-1")] : []));
      subscribeGroupPeerReplies.mockRejectedValue(
        Object.assign(new Error("Unsupported"), { status }),
      );
      subscriptions.mockImplementation(async ({ loadInitial, subscribe, signal: lifetime }) => {
        signal = lifetime;
        await loadInitial();
        await expect(subscribe()).rejects.toMatchObject({ status });
      });
      await act(async () => root.render(<Probe messages={[groupSend("send-1", "chief")]} />));
      expect(signal?.aborted).toBe(true);
      stored = true;
      await act(async () => vi.advanceTimersByTimeAsync(59_000));
      expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
      expect(current.get("send-1")?.get("peer")).toBe(time);
    },
  );

  it("checks again at the first recovery deadline when a rotating group gets HTTP 404", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    const id = "send-member-0";
    let stored = false;
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      stored && messageIds.includes(id) ? [reply(id)] : [],
    );
    subscribeGroupPeerReplies.mockRejectedValue(
      Object.assign(new Error("Unsupported"), { status: 404 }),
    );
    subscriptions.mockImplementation(async ({ loadInitial, subscribe }) => {
      await loadInitial();
      await expect(subscribe()).rejects.toMatchObject({ status: 404 });
    });
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    expect(current.size).toBe(0);
    stored = true;
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    expect(current.get(id)?.get("peer")).toBe(time);
  });

  it("keeps delayed recovery snapshots from restoring a cleared receipt", async () => {
    vi.useFakeTimers();
    let resolveDelayed!: (replies: ReturnType<typeof reply>[]) => void;
    const delayed = new Promise<ReturnType<typeof reply>[]>((resolve) => {
      resolveDelayed = resolve;
    });
    groupPeerReplies.mockResolvedValueOnce([]).mockImplementationOnce(() => delayed);
    await act(async () => root.render(<Probe messages={[groupSend("send-1", "chief")]} />));
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(groupPeerReplies).toHaveBeenCalledTimes(2);
    await act(async () => subscriptions.mock.calls[0]![0].onEvent(receiptEvent(7)));
    expect(groupPeerReplies.mock.calls[1]![1].signal.aborted).toBe(true);
    await act(async () => resolveDelayed([reply("send-1")]));
    expect(current.has("send-1")).toBe(false);
  });

  it.each([
    { stream: "connected", change: "stored" },
    { stream: "connected", change: "cleared" },
    { stream: "404", change: "stored" },
    { stream: "404", change: "cleared" },
  ])(
    "reconciles a $change receipt during roster changes with stream $stream",
    async ({ stream, change }) => {
      vi.useFakeTimers();
      const { members, messages } = rotatingGroup();
      const retained = "send-member-0";
      const replaced = members.at(-1)!;
      const initial = change === "cleared";
      let stored = initial;
      groupPeerReplies.mockImplementation(async ({ messageIds }) =>
        stored && messageIds.includes(retained) ? [reply(retained)] : [],
      );
      if (stream === "404") {
        subscribeGroupPeerReplies.mockRejectedValue(
          Object.assign(new Error("Unsupported"), { status: 404 }),
        );
      }
      subscriptions.mockImplementation(async ({ loadInitial, subscribe, onHeartbeat }) => {
        await loadInitial();
        if (stream === "404") await expect(subscribe()).rejects.toMatchObject({ status: 404 });
        else {
          await subscribe();
          onHeartbeat();
        }
      });
      const render = async (member: string) => {
        const currentMembers = [...members.slice(0, -1), member];
        const currentMessages = messages.map((message) =>
          message.botId === replaced ? groupSend(`send-${member}`, member) : message,
        );
        await act(async () =>
          root.render(<Probe messages={currentMessages} memberIds={currentMembers} />),
        );
      };
      await render(replaced);
      expect(current.has(retained)).toBe(initial);
      stored = !initial;
      const receiptStates: boolean[] = [];
      for (let index = 0; index < 6; index++) {
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        await render(`replacement-${index}`);
        receiptStates.push(current.has(retained));
        if (index === 2) stored = initial;
      }
      expect(receiptStates).toEqual([
        initial,
        !initial,
        !initial,
        stream === "404" ? !initial : initial,
        initial,
        initial,
      ]);
      if (stream === "404") expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { restore: "before", status: 200 },
    { restore: "after", status: 200 },
    { restore: "after", status: 404 },
  ])(
    "checks a retained source when the roster returns $restore the deadline (HTTP $status)",
    async ({ restore, status }) => {
      vi.useFakeTimers();
      const { members, messages } = rotatingGroup();
      const fast = members[0]!;
      const slow = members[1]!;
      const id = `send-${slow}`;
      let stored = false;
      let seq = 0;
      let elapsed = 0;
      groupPeerReplies.mockImplementation(async ({ messageIds }) =>
        stored && messageIds.includes(id) ? [reply(id)] : [],
      );
      if (status === 404) {
        subscribeGroupPeerReplies.mockRejectedValue(
          Object.assign(new Error("Unsupported"), { status }),
        );
      }
      subscriptions.mockImplementation(async ({ loadInitial, subscribe, onEvent }) => {
        await loadInitial();
        if (status === 404) await expect(subscribe()).rejects.toMatchObject({ status });
        else {
          await subscribe();
          onEvent({ ...receiptEvent(++seq, "other-send"), botId: fast, threadId: fast });
        }
      });
      const renderAt = async (at: number, count = 21) => {
        await act(async () => vi.advanceTimersByTimeAsync(at - elapsed));
        elapsed = at;
        // Temporarily remove historical senders. All current members remain observed.
        await act(async () =>
          root.render(<Probe messages={messages.slice(21 - count)} memberIds={members} />),
        );
      };
      await renderAt(0);
      expect(current.size).toBe(0);
      stored = true;
      const observed: (string | undefined)[] = [];
      for (const deadline of [20_000, 41_000, 62_000]) {
        await renderAt(deadline - 10, 20);
        await renderAt(deadline - 5, 19);
        if (restore === "before") await renderAt(deadline - 1);
        await renderAt(deadline + 5, restore === "before" ? 21 : 19);
        observed.push(current.get(id)?.get("peer"));
        await renderAt(deadline + 1_000);
      }
      await renderAt(83_000);
      expect(current.get(id)?.get("peer")).toBe(time);
      expect(observed).toEqual([time, time, time]);
      if (status === 404) expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "stops polling a healthy single page after catching up (retry: %s)",
    async (retry) => {
      vi.useFakeTimers();
      const chief = groupSend("send-1", "chief");
      const scout = groupSend("send-2", "scout");
      await act(async () => root.render(<Probe messages={[chief, scout]} />));
      const { onEvent } = subscriptions.mock.calls[0]![0];
      onEvent(receiptEvent(1, "other-send"));
      if (retry) {
        for (let attempt = 0; attempt < 3; attempt++) {
          groupPeerReplies.mockRejectedValueOnce(unavailable);
        }
      }
      groupPeerReplies.mockResolvedValueOnce([reply(scout.id)]);
      await act(async () => vi.advanceTimersByTimeAsync(19_999));
      expect(groupPeerReplies).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(retry ? 21_251 : 1));
      expect(current.get(scout.id)?.get("peer")).toBe(time);
      onEvent(receiptEvent(2, "other-send"));
      await act(async () => vi.advanceTimersByTimeAsync(100_000));
      expect(groupPeerReplies.mock.calls.slice(2).map(([input]) => input.botId)).toEqual(
        Array.from({ length: retry ? 4 : 1 }, () => "scout"),
      );
    },
  );

  it("uses a retained source's clear as evidence across a threshold change", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    const botId = members[0]!;
    const id = `send-${botId}`;
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      messageIds.includes(id) ? [reply(id)] : [],
    );
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    expect(current.get(id)?.get("peer")).toBe(time);
    const oldTransport = subscriptions.mock.calls[0]![0];
    await act(async () => vi.advanceTimersByTimeAsync(19_995));
    await act(async () => root.render(<Probe messages={messages.slice(2)} memberIds={members} />));
    const { onEvent } = subscriptions.mock.calls[1]![0];
    await act(async () => onEvent({ ...receiptEvent(2), botId, threadId: botId }));
    await act(async () => oldTransport.onEvent({ ...receiptEvent(3, id), botId, threadId: botId }));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(current.has(id)).toBe(false);
    expect(groupPeerReplies.mock.calls.filter(([input]) => input.botId === botId)).toHaveLength(1);
  });

  it("keeps the original catch-up deadline across a transport reconnect", async () => {
    vi.useFakeTimers();
    const chief = groupSend("send-1", "chief");
    const scout = groupSend("send-2", "scout");
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    const { onEvent, refresh, subscribe } = subscriptions.mock.calls[0]![0];
    onEvent(receiptEvent(1, "other-send"));
    await act(async () => vi.advanceTimersByTimeAsync(19_995));
    await act(async () => {
      await refresh();
      await subscribe();
      onEvent(receiptEvent(2, "other-send"));
    });
    expect(subscribeGroupPeerReplies.mock.calls[0]![1].signal.aborted).toBe(true);
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      messageIds.includes(scout.id) ? [reply(scout.id)] : [],
    );
    await act(async () => vi.advanceTimersByTimeAsync(5));
    expect(current.get(scout.id)?.get("peer")).toBe(time);
  });

  it("discards recovery from a source removed and readded with the same send", async () => {
    vi.useFakeTimers();
    const chief = groupSend("send-1", "chief");
    const scout = groupSend("send-2", "scout");
    let resolveStale!: (replies: ReturnType<typeof reply>[]) => void;
    const stale = new Promise<ReturnType<typeof reply>[]>((resolve) => {
      resolveStale = resolve;
    });
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    groupPeerReplies.mockImplementationOnce(() => stale);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    const [lookup, options] = groupPeerReplies.mock.calls[2]!;
    expect(lookup.botId).toBe("chief");
    await act(async () => root.render(<Probe messages={[scout]} />));
    expect(options.signal.aborted).toBe(true);
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    await act(async () => resolveStale([reply(chief.id)]));
    expect(current.has(chief.id)).toBe(false);
  });

  it("releases recovery slots after bounded timeouts without moving the next sender back", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const abort = new AbortController();
      const error = Object.assign(new Error("Timed out"), { name: "TimeoutError" });
      setTimeout(() => abort.abort(error), ms);
      return abort.signal;
    });
    try {
      const { members, messages } = rotatingGroup();
      const delayed = members.slice(0, 4);
      const queued = members[4]!;
      const attempts: string[] = [];
      await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
      groupPeerReplies.mockImplementation(async ({ botId, messageIds }, { signal }) => {
        attempts.push(botId);
        if (delayed.includes(botId)) {
          return new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return messageIds.map(reply);
      });
      await act(async () => vi.advanceTimersByTimeAsync(34_999));
      expect(attempts).toEqual(delayed);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(attempts[4]).toBe(queued);
      expect(current.has(`send-${queued}`)).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(31_250));
      for (const botId of delayed)
        expect(attempts.filter((attempt) => attempt === botId)).toHaveLength(3);
    } finally {
      timeout.mockRestore();
    }
  });

  it("rechecks a retained source after its proven connection is replaced repeatedly", async () => {
    vi.useFakeTimers();
    const chief = groupSend("send-1", "chief");
    const scout = groupSend("send-2", "scout");
    const extra = groupSend("send-3", "extra");
    let stored = false;
    let fastSeq = 0;
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      stored && messageIds.includes(scout.id) ? [reply(scout.id)] : [],
    );
    subscriptions.mockImplementation(async ({ loadInitial, subscribe, onEvent, signal }) => {
      await loadInitial();
      await subscribe();
      onEvent(receiptEvent(++fastSeq, "other-send"));
      if (fastSeq === 1) {
        onEvent({ ...receiptEvent(1, "other-send"), botId: "scout", threadId: "scout" });
      } else {
        const slowFrame = setTimeout(() => {
          onEvent({ ...receiptEvent(2, scout.id), botId: "scout", threadId: "scout" });
        }, 21_000);
        signal.addEventListener("abort", () => clearTimeout(slowFrame), { once: true });
      }
    });
    await act(async () => root.render(<Probe messages={[chief, scout]} />));
    stored = true;
    await act(async () => root.render(<Probe messages={[chief, scout, extra]} />));
    const observed = [];
    for (let second = 1; second <= 60; second++) {
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      if (second % 20 === 0) observed.push(current.get(scout.id)?.get("peer"));
      const messages = second % 2 ? [chief, scout] : [chief, scout, extra];
      await act(async () => root.render(<Probe messages={messages} />));
    }
    await act(async () => vi.advanceTimersByTimeAsync(21_001));
    expect(current.get(scout.id)?.get("peer")).toBe(time);
    expect(observed).toEqual([time, time, time]);
  });

  it("retains a failed first receipt page after the last page succeeds", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 101 }, (_, index) => `send-${index}`);
    let rejectFirst = false;
    let stored = false;
    groupPeerReplies.mockImplementation(async ({ messageIds }) => {
      if (rejectFirst && messageIds.includes(ids[0])) throw unavailable;
      return stored ? messageIds.filter((id: string) => id === ids[0]).map(reply) : [];
    });
    await act(async () =>
      root.render(<Probe messages={ids.map((id) => groupSend(id, "chief"))} />),
    );
    rejectFirst = true;
    await act(async () => vi.advanceTimersByTimeAsync(21_250));
    subscriptions.mock.calls[0]![0].onHeartbeat();
    await act(async () => vi.advanceTimersByTimeAsync(18_750));
    const firstRound = groupPeerReplies.mock.calls
      .slice(2)
      .map(([query]) => query.messageIds.length);
    expect(firstRound).toEqual([100, 100, 100, 1]);
    rejectFirst = false;
    stored = true;
    await act(async () => vi.advanceTimersByTimeAsync(92_000));
    expect(current.get(ids[0]!)?.get("peer")).toBe(time);
  });

  it("recovers an event receipt after its fast retries are exhausted", async () => {
    vi.useFakeTimers();
    const send = groupSend("send-1", "chief");
    await act(async () => root.render(<Probe messages={[send]} />));
    const { onEvent } = subscriptions.mock.calls[0]![0];
    groupPeerReplies
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValue([reply(send.id)]);
    await act(async () => onEvent(receiptEvent(1, send.id)));
    await act(async () => vi.advanceTimersByTimeAsync(1_250));
    expect(current.has(send.id)).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current.get(send.id)?.get("peer")).toBe(time);
    expect(groupPeerReplies).toHaveBeenCalledTimes(5);
  });

  it("waits for the reconnected page's own frames even when the previous page delivered all twenty", async () => {
    vi.useFakeTimers();
    const { members, messages } = rotatingGroup();
    await act(async () => root.render(<Probe messages={messages} memberIds={members} />));
    const { onEvent, refresh, subscribe } = subscriptions.mock.calls[0]![0];
    const first = subscribeGroupPeerReplies.mock.calls[0]![0].sources;
    expect(first).toHaveLength(20);
    for (const { botId } of first) {
      onEvent({ ...receiptEvent(1, "other-send"), botId, threadId: botId });
    }
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await act(async () => {
      await refresh();
      for (const { botId } of first) {
        onEvent({ ...receiptEvent(2, "other-send"), botId, threadId: botId });
      }
      await subscribe();
    });
    const replaced = subscribeGroupPeerReplies.mock.calls[0]![1].signal;
    const reconnect = subscribeGroupPeerReplies.mock.calls[1]![1].signal;
    expect(replaced.aborted).toBe(true);
    expect(subscribeGroupPeerReplies.mock.calls[1]![0].sources).toEqual(
      first.map(({ botId }: { botId: string }) => ({ botId, cursor: 1 })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(reconnect.aborted).toBe(false);
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(reconnect.aborted).toBe(true);
    expect(subscribeGroupPeerReplies).toHaveBeenCalledTimes(3);
  });

  it("retries a persistently failed page without starving healthy pages or other senders", async () => {
    vi.useFakeTimers();
    const sends = Array.from({ length: 101 }, (_, index) => groupSend(`chief-${index}`, "chief"));
    const scout = groupSend("scout-1", "scout");
    groupPeerReplies.mockImplementation(async ({ messageIds }) => {
      if (messageIds.includes("chief-0")) throw unavailable;
      return messageIds.map(reply);
    });
    await act(async () => root.render(<Probe messages={[...sends, scout]} />));
    const { onHeartbeat } = subscriptions.mock.calls[0]![0];
    onHeartbeat();
    expect(current.get("chief-100")?.get("peer")).toBe(time);
    expect(current.get(scout.id)?.get("peer")).toBe(time);
    await act(async () => vi.advanceTimersByTimeAsync(100_000));
    const failed = groupPeerReplies.mock.calls.filter(([input]) =>
      input.messageIds.includes("chief-0"),
    );
    expect(failed).toHaveLength(7);
    expect(failed.every(([input]) => input.messageIds.length === 100)).toBe(true);
    expect(current.has("chief-0")).toBe(false);
    expect(current.size).toBe(2);
  });

  it.each(["clear", "remove"])("discards a late shared retry after %s", async (action) => {
    vi.useFakeTimers();
    const send = groupSend("send-1", "chief");
    const other = groupSend("send-other", "scout");
    await act(async () => root.render(<Probe messages={[send, other]} />));
    const { onEvent, onHeartbeat } = subscriptions.mock.calls[0]![0];
    onHeartbeat();
    let finish!: (result: ReturnType<typeof reply>[]) => void;
    const late = new Promise<ReturnType<typeof reply>[]>((resolve) => {
      finish = resolve;
    });
    groupPeerReplies
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockImplementationOnce(() => late);
    await act(async () => onEvent(receiptEvent(1, send.id)));
    await act(async () => vi.advanceTimersByTimeAsync(21_250));
    const retrySignal = groupPeerReplies.mock.calls.at(-1)![1].signal;
    expect(retrySignal.aborted).toBe(false);
    if (action === "clear") await act(async () => onEvent(receiptEvent(2)));
    else {
      await act(async () => root.render(<Probe messages={[other]} />));
      await act(async () => root.render(<Probe messages={[send, other]} />));
    }
    expect(retrySignal.aborted).toBe(true);
    await act(async () => finish([reply(send.id)]));
    expect(current.has(send.id)).toBe(false);
  });

  it("checks one bounded batch at a time for a sender with multiple receipt pages", async () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 101 }, (_, index) => `send-${index}`);
    await act(async () =>
      root.render(<Probe messages={ids.map((id) => groupSend(id, "chief"))} />),
    );
    groupPeerReplies.mockImplementation(async ({ messageIds }) =>
      messageIds.includes("send-100") ? [reply("send-100")] : [],
    );
    await act(async () => vi.advanceTimersByTimeAsync(40_000));
    expect(groupPeerReplies.mock.calls.slice(2).map(([input]) => input.messageIds.length)).toEqual([
      100, 1,
    ]);
    expect(current.get("send-100")?.get("peer")).toBe(time);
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
    const { onEvent: applyEvent } = subscriptions.mock.calls[0]![0];
    let seq = 0;
    const changed = (id: string) => applyEvent(receiptEvent(++seq, id));
    await act(async () => changed("another-conversation"));
    expect(groupPeerReplies).toHaveBeenCalledTimes(1);
    await act(async () => changed("send-2"));
    expect(groupPeerReplies.mock.calls[1]?.[0].messageIds).toEqual(["send-2"]);
    await act(async () => applyEvent(receiptEvent(++seq)));
    expect(groupPeerReplies.mock.calls[1]?.[1].signal.aborted).toBe(true);
    await act(async () => resolveLate([reply("send-2")]));
    expect(current.size).toBe(0);
    groupPeerReplies.mockResolvedValueOnce([reply("send-2")]);
    await act(async () => changed("send-2"));
    expect(current.get("send-2")?.get("peer")).toBe(time);
    await act(async () => applyEvent(receiptEvent(seq - 1)));
    expect(current.get("send-2")?.get("peer")).toBe(time);
  });
});
