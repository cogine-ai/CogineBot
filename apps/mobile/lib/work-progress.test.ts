import type { HoldingActivity, HoldingListItem, ThreadMessage } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import {
  chatProgress,
  progressDetail,
  pullRequestStatus,
  readChatWork,
  threadPeerReplies,
} from "./work-progress";

const createdAt = "2025-03-10T00:00:00.000Z";
const task: HoldingListItem = {
  id: "review",
  botId: "owner",
  title: "Review notes",
  notes: "",
  status: "open",
  createdAt,
  updatedAt: createdAt,
  waitKinds: [],
};
const pr = { number: 12, url: "https://github.com/example/project/pull/12" };
const request: ThreadMessage = {
  id: "sent",
  threadId: "thread",
  botId: task.botId,
  role: "bot",
  seq: 1,
  createdAt,
  blocks: [
    {
      kind: "bot_message_sent",
      holdingId: task.id,
      intent: "request",
      deliveryStatus: "waiting_peer",
      toBotId: "peer",
      toBotName: "Reviewer",
      text: "Check this.",
    },
  ],
};

const reply: ThreadMessage = {
  id: "reply",
  threadId: "thread",
  role: "user",
  seq: 2,
  createdAt,
  replyToMessageId: request.id,
  blocks: [
    { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Reviewer", text: "OK" },
  ],
};
const run: HoldingActivity = {
  id: "sending",
  runId: "sending",
  itemId: task.id,
  kind: "run",
  at: createdAt,
};

it("filters history from older servers, standing duties and responses for a different bot", () => {
  expect(
    chatProgress(task.botId, [
      { ...task, botId: "other" },
      { ...task, kind: "standing" },
      { ...task, status: "done" },
      { ...task, status: "parked" },
    ]),
  ).toEqual({ count: 0 });
  expect(chatProgress(task.botId, [task])).toEqual({ count: 1 });
});

it("shows owner input ahead of other activity without mixing two tasks", () => {
  const question: HoldingListItem = {
    ...task,
    id: "question",
    title: "Ship?",
    waitKinds: ["owner"],
  };
  expect(
    chatProgress(task.botId, [
      { ...task, waitKinds: ["running"], pullRequest: { ...pr, status: "checks_failed" } },
      question,
    ]),
  ).toMatchObject({ count: 2, title: "Ship?", detail: "Waiting for you" });
  expect(chatProgress(task.botId, [{ ...task, attentionAt: createdAt }])).toMatchObject({
    title: task.title,
    detail: "Needs you",
  });
});

it("names only outstanding teammates and drops a wait as soon as its reply arrives", () => {
  const pending: HoldingListItem = { ...task, waitKinds: ["teammate"] };
  const late = { ...reply, replyToMessageId: "earlier" };
  const other = { ...reply, threadId: "other" };
  const differentSender = { ...reply, botId: "other" };
  const unmatched = threadPeerReplies(task.botId, "thread", [
    request,
    late,
    other,
    differentSender,
  ]);
  expect(unmatched.byMessage.size).toBe(0);
  expect(chatProgress(task.botId, [pending], unmatched)?.detail).toBe("Waiting for Reviewer");
  expect(chatProgress(task.botId, [pending])).toMatchObject({
    detail: "Waiting for a teammate",
  });
  expect(
    chatProgress(task.botId, [pending], threadPeerReplies(task.botId, "thread", [request])),
  ).toMatchObject({
    detail: "Waiting for Reviewer",
  });
  expect(
    chatProgress(task.botId, [pending], threadPeerReplies(task.botId, "thread", [request, reply])),
  ).toEqual({ count: 1 });
});

it("resolves a waiting peer through the sending run and clears it on reply", () => {
  const pending: HoldingListItem = { ...task, waitKinds: ["teammate"] };
  const sent: ThreadMessage = {
    ...request,
    runId: "sending",
    blocks: request.blocks.map((block) => ({ ...block, holdingId: undefined })),
  };
  const events = [run];
  const peers = threadPeerReplies(task.botId, "thread", [sent]);
  expect(peers.needsRunLookup).toBe(true);
  expect(
    threadPeerReplies(task.botId, "thread", [{ ...sent, runId: undefined }]).needsRunLookup,
  ).toBe(false);
  expect(chatProgress(task.botId, [pending], peers, events).detail).toBe("Waiting for Reviewer");
  expect(chatProgress(task.botId, [pending], peers, []).detail).toBe("Waiting for a teammate");
  const answered = threadPeerReplies(task.botId, "thread", [sent, reply]);
  expect(chatProgress(task.botId, [pending], answered, events)).toEqual({ count: 1 });
  const explicit = threadPeerReplies(task.botId, "thread", [{ ...request, runId: "sending" }]);
  expect(explicit.needsRunLookup).toBe(false);
  expect(chatProgress(task.botId, [pending], explicit, [{ ...run, itemId: "other" }]).detail).toBe(
    "Waiting for Reviewer",
  );
});

it("loads a conversation timeline only for a peer wait that needs the run link", async () => {
  const pending: HoldingListItem = { ...task, waitKinds: ["teammate"] };
  const call = vi.fn();
  for (const item of [task, { ...pending, status: "done" }, { ...pending, botId: "other" }]) {
    call.mockResolvedValueOnce([item]);
    expect(await readChatWork(call, task.botId, true)).toEqual({ items: [item], activity: [] });
  }
  call.mockResolvedValueOnce([pending]);
  expect(await readChatWork(call, task.botId, false)).toEqual({ items: [pending], activity: [] });
  expect(call).toHaveBeenCalledTimes(4);
  expect(call).toHaveBeenCalledWith("holdings/list", { botId: task.botId, openOnly: true });

  call.mockResolvedValueOnce([pending]).mockResolvedValueOnce({ events: [run] });
  expect(await readChatWork(call, task.botId, true)).toEqual({ items: [pending], activity: [run] });
  expect(call).toHaveBeenLastCalledWith("holdings/timeline", {
    botId: task.botId,
    conversation: {},
  });

  call.mockResolvedValueOnce([pending]).mockRejectedValueOnce(new Error("unavailable"));
  expect(await readChatWork(call, task.botId, true)).toEqual({ items: [pending], activity: [] });
});

it("does not repeat a stale teammate flag in a list without the chat's receipts", () => {
  const item: HoldingListItem = { ...task, waitKinds: ["teammate"], stageNote: "Review received" };
  expect(progressDetail(item)).toBe("Review received");
  expect(progressDetail({ ...item, stageNote: null })).toBeUndefined();
});

it("keeps pull request numbers visible with missing checks and translates every known state", () => {
  expect(progressDetail({ ...task, pullRequest: pr })).toBe("PR #12");
  expect(pullRequestStatus("checks_running")).toBe("Checks running");
  expect(pullRequestStatus("checks_passed")).toBe("Checks passed");
  expect(pullRequestStatus("checks_failed")).toBe("Checks failed");
  expect(pullRequestStatus("merged")).toBe("Merged");
  const linked: HoldingListItem = {
    ...task,
    pullRequest: { ...pr, status: "checks_failed" },
    stageNote: "Ready",
  };
  expect(chatProgress(task.botId, [linked])).toMatchObject({
    title: task.title,
    detail: "PR #12 · Checks failed",
  });
  expect(progressDetail({ ...task, stageNote: "Reviewing" })).toBe("Reviewing");
  expect(progressDetail({ ...linked, status: "parked" })).toBeUndefined();
});
