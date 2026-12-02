import type * as Undici from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeT3TerminalRun, readT3PullRequestCi } from "./t3-run-events.js";

const wire = vi.hoisted(() => ({
  calls: [] as Array<{ tag: string; payload: Record<string, unknown> }>,
  chunks: [] as unknown[],
  replies: [] as unknown[],
}));

vi.mock("undici", async (load) => {
  const original = await load<typeof Undici>();
  return {
    ...original,
    Agent: class {
      async destroy() {}
    },
    WebSocket: class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(json: string) {
        const request = JSON.parse(json);
        if (request._tag !== "Request") return;
        wire.calls.push({ tag: request.tag, payload: request.payload });
        if (request.tag === "orchestration.subscribeThread") {
          this.emit({ _tag: "Chunk", requestId: request.id, values: wire.chunks });
          this.emit({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success" },
          });
        } else {
          this.emit({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success", value: wire.replies.shift() },
          });
        }
      }
      close() {}
      emit(frame: unknown) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      }
    },
  };
});

const connection = {
  endpoint: "http://127.0.0.1:7777/mcp",
  allowPrivateEndpoint: true,
  accessToken: "fixture-token",
};
const signal = new AbortController().signal;
const handle = { machineId: "workstation", sessionId: "thread", runId: "run" };
const candidate = {
  url: "https://github.com/example/docs/pull/12",
  baseBranch: "main",
  head: "a".repeat(40),
};
const project = { projectId: "docs", host: "github.com", repository: "example/docs" };

describe("T3 native reads", () => {
  afterEach(() => {
    wire.calls.length = 0;
    wire.chunks.length = 0;
    wire.replies.length = 0;
  });

  it("subscribes to one thread and accepts only the launch's terminal update", async () => {
    const update = {
      type: "run.updated",
      threadId: handle.sessionId,
      runId: handle.runId,
      payload: { id: handle.runId, status: "completed" },
    };
    wire.chunks.push({ kind: "event", event: { ...update, threadId: "another-thread" } });
    await expect(observeT3TerminalRun(connection, handle, signal)).rejects.toThrow("disconnected");
    wire.chunks.push({ kind: "event", event: update });
    await expect(observeT3TerminalRun(connection, handle, signal)).resolves.toBe(true);
    expect(wire.calls).toHaveLength(2);
    expect(wire.calls.every(({ payload }) => payload.threadId === handle.sessionId)).toBe(true);
  });

  it("does not report CI for a PR whose head changes during the check read", async () => {
    wire.replies.push(
      { ...candidate, headSha: candidate.head },
      { checks: [{ status: "success" }] },
      { ...candidate, headSha: "b".repeat(40) },
    );
    await expect(readT3PullRequestCi(connection, project, candidate, signal)).resolves.toBe(
      "unverified",
    );
    expect(wire.calls.map(({ tag }) => tag)).toEqual([
      "pullRequests.summary",
      "pullRequests.checks",
      "pullRequests.summary",
    ]);
  });

  it("keeps empty checks distinct from a pass and rejects unrelated repositories", async () => {
    const summary = { ...candidate, headSha: candidate.head };
    wire.replies.push(summary, { checks: [] }, summary);
    await expect(readT3PullRequestCi(connection, project, candidate, signal)).resolves.toBe(
      "not_run",
    );
    await expect(
      readT3PullRequestCi(
        connection,
        project,
        {
          ...candidate,
          url: "https://github.com/example/other/pull/1",
        },
        signal,
      ),
    ).resolves.toBe("unverified");
    expect(wire.calls).toHaveLength(3);
  });
});
