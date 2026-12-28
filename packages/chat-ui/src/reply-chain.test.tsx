// @vitest-environment jsdom

import type { ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useReplyChain } from "./reply-chain.js";

function message(seq: number): ThreadMessage {
  return {
    id: String(seq),
    seq,
    threadId: "thread",
    createdAt: "",
    role: "bot",
    blocks: [{ kind: "text", text: "answer" }],
  };
}
const page = (seqs: number[], olderCursor: number | null = null): ThreadMessagePage => ({
  threadId: "thread",
  messages: seqs.map(message),
  olderCursor,
});
let view: ReturnType<typeof useReplyChain>;
const read = vi.fn<Parameters<typeof useReplyChain>[3]>();
let root: ReturnType<typeof createRoot>;
function Chat({ scope, rows }: { scope: string; rows: ThreadMessage[] }) {
  view = useReplyChain(scope, "thread", rows, read);
  return null;
}
const render = (rows: ThreadMessage[], scope = "space") =>
  act(async () => root.render(<Chat scope={scope} rows={rows} />));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  read.mockReset();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
it("preserves older pages through live updates without including unrelated rows", async () => {
  read
    .mockResolvedValueOnce(page([3, 5], 3))
    .mockResolvedValueOnce(page([1, 2]))
    .mockResolvedValueOnce(page([5, 7], 5));
  await render([message(5), message(6)]);
  expect(read).not.toHaveBeenCalled();
  await act(async () => view.open("3"));
  expect(view.target?.id).toBe("5");
  await act(async () => {
    await view.loadOlder();
  });
  expect(read.mock.calls[1]?.slice(0, 2)).toEqual(["3", 3]);
  await render([message(5), message(6), message(7)]);
  expect(view.messages.map((m) => m.id)).toEqual(["1", "2", "3", "5", "7"]);
  expect(view.hasOlder).toBe(false);
  expect(view.target?.id).toBe("7");
  await render([
    message(5),
    message(6),
    { ...message(7), blocks: [{ kind: "text", text: "complete" }] },
  ]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(view.target?.blocks).toEqual([{ kind: "text", text: "complete" }]);
});
it("drops stale reads and does not restore the old selection after a scope change", async () => {
  let resolve!: (page: ThreadMessagePage) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await render([message(1)]);
  await act(async () => view.open("1"));
  expect(view.loading).toBe(true);
  await render([], "another");
  expect(read.mock.calls[0]?.[2].aborted).toBe(true);
  await act(async () => resolve(page([1])));
  await render([message(1)]);
  expect(view.active).toBe(false);
  expect(view.messages).toEqual([]);
});
it("cancels pagination when returning to the chat", async () => {
  read
    .mockResolvedValueOnce(page([4], 4))
    .mockImplementationOnce(
      (_id, _before, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("closed"))),
        ),
    );
  await render([message(4)]);
  await act(async () => view.open("4"));
  await act(async () => {
    void view.loadOlder();
  });
  await act(async () => view.close());
  expect(read.mock.calls[1]?.[2].aborted).toBe(true);
  expect(view.failed).toBe(false);
});
it("never enables implicit replies with a missing anchor or a mismatched thread", async () => {
  read
    .mockResolvedValueOnce(page([]))
    .mockResolvedValueOnce({ ...page([1]), threadId: "other" })
    .mockResolvedValueOnce(page([1]));
  await render([message(1)]);
  await act(async () => view.open("1"));
  expect(view.failed).toBe(true);
  await act(async () => view.retry());
  expect(view.target).toBeUndefined();
  await act(async () => view.retry());
  expect(view.target?.id).toBe("1");
  await act(async () => view.close());
  expect(view.target).toBeUndefined();
});
