import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { T3ShellTarget } from "./t3-shell-stream.js";
import { startT3ShellStream } from "./t3-shell-stream.js";
import type { T3Observation } from "./t3-thread-wake.js";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(text: string): Buffer {
  const body = Buffer.from(text);
  const header =
    body.length < 126
      ? Buffer.from([0x81, body.length])
      : body.length < 65536
        ? Buffer.from([0x81, 126, body.length >> 8, body.length & 255])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x81;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(body.length), 2);
            return h;
          })();
  return Buffer.concat([header, body]);
}

/** Text payloads of the masked client frames in a buffer. */
function clientTexts(data: Buffer): string[] {
  const texts: string[] = [];
  let offset = 0;
  while (offset + 2 <= data.length) {
    const opcode = data[offset]! & 0x0f;
    let length = data[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      length = data.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      length = Number(data.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const mask = data.subarray(cursor, cursor + 4);
    cursor += 4;
    const payload = Buffer.from(data.subarray(cursor, cursor + length));
    for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
    if (opcode === 1) texts.push(payload.toString("utf8"));
    offset = cursor + length;
  }
  return texts;
}

function thread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Task ${id}`,
    status: "running",
    latestRunId: `run-${id}`,
    activeRunId: `run-${id}`,
    pendingRuntimeRequest: null,
    latestVisibleMessage: { id: "m", role: "assistant", text: "working", updatedAt: "x" },
    ...overrides,
  };
}

describe("T3 push stream", () => {
  let server: Server | undefined;
  let dir: string | undefined;
  let stream: ReturnType<typeof startT3ShellStream> | undefined;
  const sockets = new Set<Socket>();

  afterEach(async () => {
    await stream?.stop();
    stream = undefined;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function setup(
    script: (send: (items: unknown[]) => void, request: Record<string, unknown>, n: number) => void,
    options: { mode?: number } = {},
  ) {
    dir = await mkdtemp(join(tmpdir(), "t3-stream-"));
    const tokenFile = join(dir, "events.token");
    await writeFile(tokenFile, "test-events-token\n", { mode: 0o600 });
    if (options.mode !== undefined) await chmod(tokenFile, options.mode);
    const upgrades: IncomingMessage[] = [];
    const requests: Array<Record<string, unknown>> = [];
    server = createServer();
    server.on("upgrade", (req, socket: Socket) => {
      upgrades.push(req);
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}${GUID}`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const n = upgrades.length;
      socket.on("data", (data) => {
        for (const text of clientTexts(data)) {
          const message = JSON.parse(text) as Record<string, unknown>;
          if (message._tag !== "Request") continue;
          requests.push(message);
          script(
            (values) =>
              socket.write(frame(JSON.stringify({ _tag: "Chunk", requestId: "1", values }))),
            message,
            n,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const seen: Array<{ serverIds: string[]; threadId: string; observation: T3Observation }> = [];
    const targets: T3ShellTarget[] = [{ origin, serverIds: ["s1"], threadIds: ["t-a"] }];
    stream = startT3ShellStream({
      tokenFile,
      allowPrivateEndpoint: true,
      refreshMs: 50,
      listTargets: async () => targets,
      onThread: async (target, threadId, observation) => {
        seen.push({ serverIds: target.serverIds, threadId, observation });
      },
    });
    return { seen, upgrades, requests, origin };
  }

  it("authenticates, subscribes and delivers only watched thread changes", async () => {
    const t = await setup((send) => {
      send([
        {
          kind: "snapshot",
          snapshot: { snapshotSequence: 10, threads: [thread("t-a"), thread("t-b")] },
        },
        { kind: "synchronized" },
      ]);
      send([
        {
          kind: "thread.updated",
          sequence: 11,
          location: "active",
          thread: thread("t-a", {
            latestVisibleMessage: { id: "m2", role: "assistant", text: "more", updatedAt: "x" },
          }),
        },
        { kind: "thread.updated", sequence: 12, location: "active", thread: thread("t-b") },
        {
          kind: "thread.updated",
          sequence: 13,
          location: "active",
          thread: thread("t-a", { status: "completed", activeRunId: null }),
        },
      ]);
    });
    await vi.waitFor(() => expect(t.seen).toHaveLength(2));
    expect(t.upgrades[0]?.headers.authorization).toBe("Bearer test-events-token");
    expect(t.upgrades[0]?.url).toBe("/ws?orchestrationProtocol=2");
    expect(t.requests[0]).toMatchObject({ tag: "orchestration.subscribeShell", id: "1" });
    // The snapshot's running state, then the completion; the message-only update and t-b are skipped.
    expect(t.seen.map((entry) => [entry.threadId, entry.observation.status])).toEqual([
      ["t-a", "running"],
      ["t-a", "completed"],
    ]);
    expect(t.seen[0]).toMatchObject({ serverIds: ["s1"] });
    expect(t.seen[1]?.observation).toMatchObject({
      source: "push",
      latestRunId: "run-t-a",
      activeRunId: null,
    });
    expect(stream?.healthy()).toBe(true);
  });

  it("dispatches CI completion even when thread and run status are unchanged", async () => {
    const t = await setup((send) => {
      const withChecks = (checksPending: boolean) =>
        thread("t-a", {
          status: "waiting",
          activeRunId: null,
          pullRequests: [
            {
              host: "github.com",
              repository: "example/parser",
              number: 42,
              url: "https://github.com/example/parser/pull/42",
              snapshot: { state: "open", isDraft: false },
              watch: { headSha: "abc123", checksPending, passed: !checksPending, failedChecks: [] },
            },
          ],
        });
      send([
        { kind: "snapshot", snapshot: { snapshotSequence: 5, threads: [withChecks(true)] } },
        { kind: "thread.updated", sequence: 6, thread: withChecks(false) },
        { kind: "thread.updated", sequence: 7, thread: withChecks(false) },
      ]);
    });
    await vi.waitFor(() => expect(t.seen).toHaveLength(2));
    expect(t.seen.map(({ observation }) => observation.pullRequests?.[0]?.checks)).toEqual([
      "pending",
      "passed",
    ]);
  });

  it("reconnects after a drop and resumes from the last sequence", async () => {
    const t = await setup((send, _request, n) => {
      if (n === 1) {
        send([
          { kind: "snapshot", snapshot: { snapshotSequence: 5, threads: [thread("t-a")] } },
          { kind: "synchronized" },
          { kind: "thread.updated", sequence: 6, location: "active", thread: thread("t-a") },
        ]);
        setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, 50);
      } else {
        send([
          { kind: "synchronized" },
          {
            kind: "thread.updated",
            sequence: 9,
            location: "active",
            thread: thread("t-a", { status: "failed", activeRunId: null }),
          },
        ]);
      }
    });
    await vi.waitFor(() => expect(t.seen.map((e) => e.observation.status)).toContain("failed"), {
      timeout: 10_000,
    });
    expect(t.upgrades.length).toBeGreaterThanOrEqual(2);
    expect(t.requests[1]?.payload).toEqual({ afterSequence: 6 });
  });

  it("reports unhealthy until the server has synchronized", async () => {
    const t = await setup(() => undefined);
    await vi.waitFor(() => expect(t.upgrades).toHaveLength(1));
    expect(stream?.healthy()).toBe(false);
  });

  it("does not connect with a token file others can read", async () => {
    const t = await setup(() => undefined, { mode: 0o644 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(t.upgrades).toHaveLength(0);
    expect(stream?.healthy()).toBe(false);
  });

  it("stays idle without a token file configured", async () => {
    const targets: T3ShellTarget[] = [
      { origin: "http://127.0.0.1:9", serverIds: ["s1"], threadIds: ["t-a"] },
    ];
    stream = startT3ShellStream({
      tokenFile: undefined,
      allowPrivateEndpoint: true,
      refreshMs: 50,
      listTargets: async () => targets,
      onThread: async () => undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stream.healthy()).toBe(false);
  });
});
