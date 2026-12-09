// @vitest-environment jsdom
import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGroupPeerReplies } from "./group-peer-replies";

function groupSend(
  id: string,
  botId: string,
  deliveryStatus?: "waiting_peer" | "completed",
): ThreadMessage {
  return {
    id,
    threadId: "group-thread",
    seq: 1,
    role: "bot",
    botId,
    createdAt: "2026-10-11T09:00:00Z",
    blocks: [
      {
        kind: "bot_message_sent",
        toBotId: "peer",
        toBotName: "Researcher",
        text: "Please check this",
        ...(deliveryStatus && { deliveryStatus }),
      },
    ],
  };
}

function directReply(id: string, createdAt: string): ThreadMessage {
  return {
    id,
    threadId: "direct-thread",
    seq: 2,
    role: "bot",
    createdAt,
    blocks: [
      { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Researcher", text: "Done" },
    ],
  };
}

function page(messages: ThreadMessage[], olderCursor: number | null = null): ThreadMessagePage {
  return { threadId: "direct-thread", messages, olderCursor };
}

let root: Root;
let current: readonly ThreadMessage[] = [];

function Probe({
  scope,
  messages,
  read,
}: {
  scope: string | undefined;
  messages: readonly ThreadMessage[];
  read: Parameters<typeof useGroupPeerReplies>[2];
}) {
  current = useGroupPeerReplies(scope, messages, read);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  current = [];
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("group peer replies", () => {
  it("reads each sending Bot's direct replies and reads again when a receipt settles", async () => {
    const read = vi.fn(async (botId: string) =>
      page(botId === "chief" ? [directReply("reply-1", "2026-10-11T09:05:00Z")] : []),
    );
    const waiting = [groupSend("send-1", "chief", "waiting_peer"), groupSend("send-2", "scout")];
    await act(async () => root.render(<Probe scope="group-1" messages={waiting} read={read} />));
    expect(read.mock.calls.map(([botId]) => botId).sort()).toEqual(["chief", "scout"]);
    expect(current.map(({ id, botId }) => [id, botId])).toEqual([["reply-1", "chief"]]);

    await act(async () => root.render(<Probe scope="group-1" messages={waiting} read={read} />));
    expect(read).toHaveBeenCalledTimes(2);

    read.mockImplementation(async (botId: string) =>
      page(
        botId === "chief"
          ? [
              directReply("reply-1", "2026-10-11T09:05:00Z"),
              directReply("reply-2", "2026-10-11T09:20:00Z"),
            ]
          : [],
      ),
    );
    const settled = [groupSend("send-1", "chief", "completed"), waiting[1]!];
    await act(async () => root.render(<Probe scope="group-1" messages={settled} read={read} />));
    expect(read).toHaveBeenCalledTimes(4);
    expect(current.map(({ id }) => id)).toEqual(["reply-1", "reply-2"]);
  });

  it("collects replies in order across pages and deduplicates overlapping messages", async () => {
    const older = directReply("older", "2026-10-11T09:05:00Z");
    const newer = { ...directReply("newer", "2026-10-11T09:20:00Z"), seq: 5 };
    const note: ThreadMessage = { ...newer, id: "note", blocks: [{ kind: "text", text: "Note" }] };
    const read = vi.fn(async (_botId: string, before: number | undefined) => {
      if (before === undefined) return page([note], 7);
      if (before === 7) return page([newer], 5);
      return page([older, newer]);
    });
    const messages = [groupSend("send-1", "chief", "completed")];
    await act(async () => root.render(<Probe scope="group-1" messages={messages} read={read} />));
    expect(current.map(({ id, botId }) => [id, botId])).toEqual([
      ["older", "chief"],
      ["newer", "chief"],
    ]);
  });

  it("keeps an already loaded reply if an older page fails", async () => {
    const reply = directReply("reply-1", "2026-10-11T09:05:00Z");
    const read = vi.fn(async (_botId: string, before: number | undefined) => {
      if (before !== undefined) throw new Error("offline");
      return page([reply], 2);
    });
    const messages = [groupSend("send-1", "chief", "completed")];
    await act(async () => root.render(<Probe scope="group-1" messages={messages} read={read} />));
    expect(current.map(({ id }) => id)).toEqual([reply.id]);
  });

  it("reads nothing without a group scope or a sending Bot", async () => {
    const read = vi.fn(async () => page([directReply("reply-1", "2026-10-11T09:05:00Z")]));
    await act(async () =>
      root.render(
        <Probe scope={undefined} messages={[groupSend("send-1", "chief")]} read={read} />,
      ),
    );
    await act(async () => root.render(<Probe scope="group-1" messages={[]} read={read} />));
    expect(read).not.toHaveBeenCalled();
    expect(current).toEqual([]);
  });

  it("keeps the replies that loaded when another Bot's read fails", async () => {
    const read = vi.fn(async (botId: string) => {
      if (botId === "scout") throw new Error("offline");
      return page([directReply("reply-1", "2026-10-11T09:05:00Z")]);
    });
    const messages = [groupSend("send-1", "chief"), groupSend("send-2", "scout")];
    await act(async () => root.render(<Probe scope="group-1" messages={messages} read={read} />));
    expect(current.map(({ id }) => id)).toEqual(["reply-1"]);
  });

  it("aborts a stale read and drops its replies when the group changes", async () => {
    let release!: (result: ThreadMessagePage) => void;
    const signals: AbortSignal[] = [];
    const read = vi.fn(
      (_botId: string, _before: number | undefined, signal: AbortSignal) =>
        new Promise<ThreadMessagePage>((resolve) => {
          signals.push(signal);
          release = resolve;
        }),
    );
    const messages = [groupSend("send-1", "chief")];
    await act(async () => root.render(<Probe scope="group-1" messages={messages} read={read} />));
    await act(async () =>
      root.render(<Probe scope="group-2" messages={[]} read={vi.fn(async () => page([]))} />),
    );
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => release(page([directReply("late", "2026-10-11T09:05:00Z")])));
    expect(current).toEqual([]);
  });
});
