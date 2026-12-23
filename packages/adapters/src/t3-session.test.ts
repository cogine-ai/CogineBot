import { describe, expect, it, vi } from "vitest";
import { readT3SessionPage } from "./t3-session.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";

const binding = {
  id: "binding",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  serverId: "server",
  t3ThreadId: "thread",
  environmentId: null,
  title: "Stored title",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};
const input = { threadId: "thread", environmentId: "env", afterPosition: -1 };

const thread = {
  threadId: "thread",
  status: "running",
  latestRunId: "run",
  activeRunId: "run",
  link: "https://app.t3.codes/threads/env/thread",
};

describe("T3 session reads", () => {
  it("reads a legacy binding on its default environment and checks its canonical link", async () => {
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({ ok: true, data: { thread } });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toMatchObject({
      title: "Stored title",
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "running",
    });
    expect(reader).toHaveBeenCalledWith(binding, {
      afterPosition: -1,
      signal: expect.any(AbortSignal),
    });
    expect(
      await readT3SessionPage(reader, binding, "Developer", { ...input, environmentId: "other" }),
    ).toBe("not-found");
    reader.mockResolvedValue({ ok: true, data: { thread: { ...thread, link: null } } });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toBe("not-found");
  });

  it("retries a provider read once within the same request", async () => {
    vi.useFakeTimers();
    try {
      const reader = vi
        .fn<T3ThreadReader>()
        .mockResolvedValueOnce({ ok: false, reason: "Temporary connection failure" })
        .mockResolvedValue({ ok: true, data: { thread } });
      const result = readT3SessionPage(reader, binding, "Developer", input);
      await vi.advanceTimersByTimeAsync(500);
      expect(await result).toMatchObject({ status: "running" });
      expect(reader).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending provider retry when the request ends", async () => {
    const controller = new AbortController();
    const reader = vi
      .fn<T3ThreadReader>()
      .mockResolvedValue({ ok: false, reason: "Read interrupted" });
    const result = readT3SessionPage(reader, binding, "Developer", input, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(await result).toBe("unavailable");
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("projects activity without exposing credential-request or raw tool payloads", async () => {
    const data = {
      thread,
      hasMore: true,
      nextPosition: 12,
      items: [
        { position: 0, text: "Dispatch prompt", type: "user_message" },
        { position: 2, text: "Progress", type: "assistant_message" },
        {
          position: 3,
          text: "$ wc -l report.txt\n240 report.txt",
          type: "command_execution",
          status: "running",
        },
        { position: 4, text: "report.txt\n+1 -0\n+Checked", type: "file_change" },
        { position: 5, text: "Missing input", type: "error" },
        { position: 6, text: "Raw tool data", title: "Read record", type: "dynamic_tool" },
        { position: 7, text: "Authorization request", type: "secret_request" },
        { position: 8, text: "Pairing link", type: "link_request" },
        { position: 9, text: "[pending] Check totals", type: "todo_list" },
        { position: 10, text: "Compare the original report before deciding.", type: "reasoning" },
        { position: 11, text: "Find report.txt", type: "file_search" },
        { position: 12, text: "Check row totals, then report exceptions.", type: "proposed_plan" },
      ],
    };
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({ ok: true, data });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toMatchObject({
      nextPosition: 12,
      entries: [
        { position: 0, kind: "bot", text: "Dispatch prompt" },
        { position: 2, kind: "executor", text: "Progress" },
        { position: 3, kind: "command", text: "$ wc -l report.txt\n240 report.txt", active: true },
        { position: 4, kind: "file", text: "report.txt\n+1 -0\n+Checked" },
        { position: 5, kind: "error", text: "Missing input" },
        { position: 6, kind: "event", title: "Read record", text: "" },
        { position: 9, kind: "todo", text: "[pending] Check totals" },
        { position: 10, kind: "reasoning" },
        { position: 11, kind: "search" },
        { position: 12, kind: "plan" },
      ],
    });
    expect(
      await readT3SessionPage(reader, binding, "Developer", { ...input, afterPosition: 12 }),
    ).toBe("unavailable");
  });

  it("reads an activity text continuation and rejects a different item in the response", async () => {
    const item = { id: "file", position: 2, offset: 50 };
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({
      ok: true,
      data: {
        thread,
        items: [
          {
            itemId: "file",
            position: 2,
            type: "file_change",
            text: "+Checked",
            nextTextOffset: 58,
            textTruncated: true,
          },
          { itemId: "other", position: 3, type: "file_change", text: "Another file" },
        ],
      },
    });
    expect(await readT3SessionPage(reader, binding, "Developer", { ...input, item })).toMatchObject(
      {
        nextPosition: null,
        entries: [
          { position: 2, kind: "file", text: "+Checked", more: { id: "file", offset: 58 } },
        ],
      },
    );
    expect(reader).toHaveBeenCalledWith(binding, {
      afterPosition: -1,
      item,
      signal: expect.any(AbortSignal),
    });
  });

  it("distinguishes an empty thread from an active turn", async () => {
    const empty = { ...thread, status: "idle", activeRunId: null, latestRunId: null };
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({ ok: true, data: { thread: empty } });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toMatchObject({
      notStarted: true,
    });
  });

  it.each([
    [{ pendingRequestCount: 1 }, "running", "blocked"],
    [{ activeRunId: null, status: "idle" }, "completed", "completed"],
    [{ activeRunId: null, status: "idle" }, "interrupted", "failed"],
    [{ activeRunId: null, status: "idle" }, "failed", "failed"],
  ])("maps the thread and latest run to the panel status", async (patch, runStatus, status) => {
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({
      ok: true,
      data: { thread: { ...thread, ...patch }, recentRuns: [{ runId: "run", status: runStatus }] },
    });
    const page = await readT3SessionPage(reader, binding, "Developer", input);
    expect(page).toMatchObject({ status });
    if (typeof page !== "string") expect(Boolean(page.stopped)).toBe(runStatus === "interrupted");
  });
});
