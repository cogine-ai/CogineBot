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
    expect(reader).toHaveBeenCalledWith(binding, { afterPosition: -1, signal: undefined });
    expect(
      await readT3SessionPage(reader, binding, "Developer", { ...input, environmentId: "other" }),
    ).toBe("not-found");
    reader.mockResolvedValue({ ok: true, data: { thread: { ...thread, link: null } } });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toBe("not-found");
  });

  it("projects only transcript messages and rejects a cursor that does not advance", async () => {
    const data = {
      thread,
      hasMore: true,
      nextPosition: 2,
      items: [
        { position: 0, text: "Dispatch prompt", type: "user_message" },
        { position: 1, text: "Internal command input", type: "tool_call" },
        { position: 2, text: "Progress", type: "assistant_message" },
      ],
    };
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({ ok: true, data });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toMatchObject({
      nextPosition: 2,
      messages: [
        { position: 0, role: "bot", text: "Dispatch prompt" },
        { position: 2, role: "executor", text: "Progress" },
      ],
    });
    expect(
      await readT3SessionPage(reader, binding, "Developer", { ...input, afterPosition: 2 }),
    ).toBe("unavailable");
  });

  it.each([
    [{ pendingRequestCount: 1 }, "running", "blocked"],
    [{ activeRunId: null, status: "idle" }, "completed", "completed"],
    [{ activeRunId: null, status: "idle" }, "interrupted", "failed"],
  ])("maps the thread and latest run to the panel status", async (patch, runStatus, status) => {
    const reader = vi.fn<T3ThreadReader>().mockResolvedValue({
      ok: true,
      data: { thread: { ...thread, ...patch }, recentRuns: [{ runId: "run", status: runStatus }] },
    });
    expect(await readT3SessionPage(reader, binding, "Developer", input)).toMatchObject({ status });
  });
});
