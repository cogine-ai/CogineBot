// @vitest-environment jsdom
import { GROUP_PEER_REPLY_BATCH_SIZE } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileMessage } from "./api";
import { useGroupReplyTimes } from "./use-group-reply-times";

const mocks = vi.hoisted(() => ({ active: true, rpc: vi.fn(), watch: vi.fn() }));
vi.mock("./api", () => ({ rpc: mocks.rpc, subscribeGroupReplies: mocks.watch }));
vi.mock("./app-active", () => ({ useAppActive: () => mocks.active }));
vi.mock("./mobile-scope", () => ({ isMobileScopeCurrent: () => true }));
vi.mock("./space-request-context", () => ({ spaceRequestContext: async () => ({ headers: {} }) }));

const scope = {
  spaceId: "space",
  sessionGeneration: 0,
  spaceGeneration: 0,
  selectionSeq: 0,
  apiGeneration: 0,
  apiBase: "https://example.test",
};
function send(id: string, botId = "sender"): MobileMessage {
  return {
    id,
    botId,
    role: "bot",
    threadId: "thread",
    blocks: [
      {
        kind: "bot_message_sent",
        toBotId: "peer",
        toBotName: "Other",
        text: "",
        deliveryStatus: "waiting_peer",
      },
    ],
  };
}
const timestamp = "2026-11-02T01:00:00Z";
const reply = { messageId: "one", peerBotId: "peer", repliedAt: timestamp };
function Fixture({ group, messages }: { group: string; messages: MobileMessage[] }) {
  const times = useGroupReplyTimes(scope, group, "thread", messages);
  return <div>{times?.get("one")?.get("peer")}</div>;
}
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const render = async (group = "a", messages = [send("one")]) =>
  act(async () => root.render(<Fixture group={group} messages={messages} />));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container);
  mocks.active = true;
  mocks.rpc
    .mockReset()
    .mockImplementation(async (name) => (name === "threads/head" ? { cursor: 9 } : [reply]));
  mocks.watch
    .mockReset()
    .mockImplementation(
      async (_context, _target, signal: AbortSignal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        ),
    );
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("stops in the background and refreshes on return, clear and subsequent reply", async () => {
  vi.useFakeTimers();
  await render();
  expect(container.textContent).toBe(timestamp);
  expect(mocks.watch.mock.calls[0]?.[1]).toEqual({
    groupId: "a",
    sources: [{ botId: "sender", cursor: 9 }],
  });
  mocks.active = false;
  await render();
  expect(container.textContent).toBe("");
  expect(mocks.watch.mock.calls[0]?.[2].aborted).toBe(true);
  mocks.active = true;
  await render();
  expect(container.textContent).toBe(timestamp);
  mocks.rpc.mockImplementation(async (name) => (name === "threads/head" ? { cursor: 10 } : []));
  await act(async () =>
    mocks.watch.mock.calls[1]?.[3]({ type: "thread.cleared", botId: "sender" }),
  );
  expect(container.textContent).toBe("");
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(container.textContent).toBe("");
  mocks.rpc.mockImplementation(async (name) =>
    name === "threads/head" ? { cursor: 11 } : [reply],
  );
  await act(async () =>
    mocks.watch.mock.calls[2]?.[3]({
      type: "thread.message.created",
      botId: "sender",
      payload: { replyToMessageId: "one" },
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(200));
  expect(container.textContent).toBe(timestamp);
});
it("drops a late response after a group switch and ignores invalid dates", async () => {
  let resolveLate!: (result: unknown) => void;
  const late = new Promise<unknown>((resolve) => {
    resolveLate = resolve;
  });
  mocks.rpc.mockImplementation(async (name, input) =>
    name === "threads/head"
      ? { cursor: 9 }
      : input.groupId === "a"
        ? late
        : [{ ...reply, repliedAt: "invalid" }],
  );
  await render();
  await render("b");
  await act(async () => resolveLate([reply]));
  expect(container.textContent).toBe("");
  expect(mocks.watch).toHaveBeenCalledTimes(1);
});
it("batches by sender and ignores any reply for a message outside the requested batch", async () => {
  const messages = Array.from({ length: GROUP_PEER_REPLY_BATCH_SIZE + 1 }, (_, i) =>
    send(String(i)),
  );
  await render("a", [...messages, send("other", "sender-b")]);
  expect(
    mocks.rpc.mock.calls
      .filter(([name]) => name === "threads/groupPeerReplies")
      .map(([, input]) => [input.botId, input.messageIds.length]),
  ).toEqual([
    ["sender", GROUP_PEER_REPLY_BATCH_SIZE],
    ["sender", 1],
    ["sender-b", 1],
  ]);
  expect(container.textContent).toBe("");
});

it.each([true, false])(
  "retains successful reply batches when the first batch fails (%s)",
  async (firstFails) => {
    const others = Array.from({ length: GROUP_PEER_REPLY_BATCH_SIZE }, (_, i) => send(String(i)));
    const messages = firstFails ? [...others, send("one")] : [send("one"), ...others];
    mocks.rpc.mockImplementation(async (name, input) => {
      if (name === "threads/head") return { cursor: 9 };
      if (input.messageIds.includes("one")) return [reply];
      throw Object.assign(new Error("Temporary failure"), { status: 503 });
    });
    await render("a", messages);
    expect(container.textContent).toBe(timestamp);
    expect(
      mocks.rpc.mock.calls.filter(([name]) => name === "threads/groupPeerReplies"),
    ).toHaveLength(2);
  },
);
