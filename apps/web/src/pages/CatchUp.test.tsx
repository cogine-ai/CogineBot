// @vitest-environment jsdom
import { useCatchUp } from "@rakazo/chat-ui/catch-up";
import type { CatchUpBrief, CatchUpDraft, CatchUpItem } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const item: CatchUpItem = {
  itemKey: "a".repeat(64),
  spaceId: "home",
  kind: "delivered_artifact",
  title: "Daily report",
  resourceId: "file",
  occurredAt: "2026-01-01T08:00:00Z",
};
const brief: CatchUpBrief = {
  scope: { mode: "space", spaceId: "home" },
  window: { mode: "since_last_seen", to: item.occurredAt, spaces: [] },
  snapshotToken: "b".repeat(64),
  isQuiet: false,
  isSeen: false,
  needsYou: [],
  inProgress: [],
  delivered: [item],
  handled: [],
  records: [],
  partialErrors: [],
  quietSummary: { count: 0, timestamps: [] },
};
const target: CatchUpDraft = { botId: "chief", threadId: "chat", name: "Chief", items: [item] };
const client = {
  get: vi.fn(async () => brief),
  markItemReviewed: vi.fn(async () => ({})),
  markSeen: vi.fn(async () => ({})),
  prepare: vi.fn(async () => target),
};
let model: ReturnType<typeof useCatchUp>;
function Harness() {
  model = useCatchUp(client, "home");
  return null;
}
let root: ReturnType<typeof createRoot>;
async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness />));
}
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
async function pick() {
  await act(async () => model.start());
  await act(async () => model.toggle(item.itemKey));
  await act(async () => {
    await model.perform("preview");
  });
}
it("isolates a malformed response from the rest of the chat shell", async () => {
  client.get.mockResolvedValueOnce({} as CatchUpBrief);
  await mount();
  expect(model.brief).toBeNull();
  expect(model.error).toBe("load");
  await act(async () => model.load());
  expect(model.brief).toEqual(brief);
});
it("blocks acknowledgements and drafts for partial results", async () => {
  client.get.mockResolvedValueOnce({
    ...brief,
    snapshotToken: null,
    partialErrors: [{ spaceId: "home", source: "files" }],
  });
  await mount();
  await act(async () => {
    await model.perform("seen");
    await model.perform("preview");
  });
  expect(client.prepare).not.toHaveBeenCalled();
  expect(client.markSeen).not.toHaveBeenCalled();
});
it("requires another preview if the assistant changed", async () => {
  await mount();
  await pick();
  client.prepare.mockResolvedValueOnce({ ...target, threadId: "different" });
  await act(async () => {
    expect(await model.perform("draft")).toBeUndefined();
  });
  expect(model.draft?.threadId).toBe("different");
});
it("drops a late result after the sheet is dismissed", async () => {
  await mount();
  await pick();
  let finish!: (result: CatchUpDraft) => void;
  client.prepare.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () => {
    const result = model.perform("draft");
    model.dismiss();
    finish(target);
    expect(await result).toBeUndefined();
  });
  expect(model.picking).toBe(false);
  expect(model.draft).toBeNull();
});
it("never writes references returned for another space", async () => {
  await mount();
  await pick();
  client.prepare.mockResolvedValueOnce({ ...target, items: [{ ...item, spaceId: "other" }] });
  await act(async () => {
    expect(await model.perform("draft")).toBeUndefined();
  });
  expect(model.error).toBe("changed");
  expect(model.draft).toBeNull();
});
it("refreshes on a stale acknowledgement without implicitly retrying it", async () => {
  await mount();
  client.markSeen.mockRejectedValueOnce({ code: "CONFLICT" });
  client.get.mockResolvedValueOnce({ ...brief, snapshotToken: "c".repeat(64) });
  await act(async () => {
    await model.perform("seen");
  });
  expect(client.markSeen).toHaveBeenCalledTimes(1);
  expect(model.brief?.snapshotToken).toBe("c".repeat(64));
  expect(model.error).toBe("changed");
});

it.each(["seen", "review"] as const)(
  "refreshes after %s even if the panel closed during the write",
  async (op) => {
    await mount();
    let finish!: (value: object) => void;
    const write = op === "seen" ? client.markSeen : client.markItemReviewed;
    write.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let pending!: ReturnType<typeof model.perform>;
    await act(async () => {
      pending = model.perform(op, item.itemKey);
      model.dismiss();
      await model.load();
    });
    expect(model.busy).toBe(true);
    await act(async () => {
      client.get.mockResolvedValueOnce({ ...brief, isSeen: true });
      finish({});
      await pending;
    });
    expect(model.brief?.isSeen).toBe(true);
    expect(model.busy).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  },
);
