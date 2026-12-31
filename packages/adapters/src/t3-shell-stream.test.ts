import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { T3ExternalThreadMeta, T3ShellStreamDeps, T3ShellTarget } from "./t3-shell-stream.js";
import { listT3ShellTargets, startT3ShellStream } from "./t3-shell-stream.js";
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
    options: Pick<T3ShellStreamDeps, "readModelContext" | "onExternalThread"> & {
      mode?: number;
      catalogOnly?: boolean;
      catalogOrigin?: string | null;
      extraTargets?: T3ShellTarget[];
    } = {},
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
              socket.write(frame(JSON.stringify({ _tag: "Chunk", requestId: message.id, values }))),
            message,
            n,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const seen: Array<{ serverIds: string[]; threadId: string; observation: T3Observation }> = [];
    const targets: T3ShellTarget[] = [
      ...(options.catalogOnly ? [] : [{ origin, serverIds: ["s1"], threadIds: ["t-a"] }]),
      ...(options.extraTargets ?? []),
    ];
    const catalogOrigin = options.catalogOrigin === undefined ? origin : options.catalogOrigin;
    stream = startT3ShellStream({
      tokenFile,
      allowPrivateEndpoint: true,
      refreshMs: 50,
      ...(catalogOrigin !== null ? { catalogOrigin } : {}),
      ...(options.catalogOnly
        ? {}
        : {
            listTargets: async () => targets,
            onThread: async (
              target: Pick<T3ShellTarget, "serverIds">,
              threadId: string,
              observation: T3Observation,
            ) => {
              seen.push({ serverIds: target.serverIds, threadId, observation });
            },
          }),
      ...(options.readModelContext ? { readModelContext: options.readModelContext } : {}),
      ...(options.onExternalThread ? { onExternalThread: options.onExternalThread } : {}),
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

  it("refreshes the in-memory catalog on the same socket for connect, changes, and reconnect", async () => {
    const readModelContext = vi
      .fn<NonNullable<T3ShellStreamDeps["readModelContext"]>>()
      .mockResolvedValueOnce("initial")
      .mockResolvedValueOnce("models changed")
      .mockRejectedValueOnce(new Error("catalog unavailable"))
      .mockResolvedValueOnce("reconnected");
    const provider = { instanceId: "test", models: ["one"] };
    const sendConfig = vi.fn<(values: unknown[]) => void>();
    const t = await setup(
      (send, request) => {
        if (request.tag === "subscribeServerConfig") {
          sendConfig.mockImplementation(send);
          send([{ version: 1, type: "snapshot", config: { providers: [provider] } }]);
        }
      },
      { catalogOnly: true, readModelContext },
    );
    const origins = new Set([t.origin]);
    const context = () => stream?.modelContext(origins);
    await vi.waitFor(() => expect(context()).toBe("initial"));
    expect(stream?.modelContext(new Set(["https://other.example"]))).toBeUndefined();
    expect(readModelContext).toHaveBeenCalledTimes(1);
    expect(t.requests.map(({ tag }) => tag)).toEqual(["subscribeServerConfig"]);
    expect(t.upgrades).toHaveLength(1);

    sendConfig([
      { version: 1, type: "keybindingsUpdated" },
      {
        version: 1,
        type: "providerStatuses",
        payload: { providers: [{ ...provider, checkedAt: "later" }] },
      },
      {
        version: 1,
        type: "providerStatuses",
        payload: { providers: [{ ...provider, models: ["two"] }] },
      },
    ]);
    await vi.waitFor(() => expect(context()).toBe("models changed"));
    expect(readModelContext).toHaveBeenCalledTimes(2);

    sendConfig([{ version: 1, type: "settingsUpdated", payload: { settings: {} } }]);
    await vi.waitFor(() => expect(context()).toBeUndefined());
    expect(readModelContext).toHaveBeenCalledTimes(3);

    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() => expect(context()).toBe("reconnected"), { timeout: 5_000 });
    expect(readModelContext).toHaveBeenCalledTimes(4);
    expect(t.upgrades).toHaveLength(2);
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
      catalogOrigin: "http://127.0.0.1:9",
      allowPrivateEndpoint: true,
      refreshMs: 50,
      listTargets: async () => targets,
      onThread: async () => undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stream.healthy()).toBe(false);
  });

  it("never connects or sends the token to origins other than the configured T3 events origin", async () => {
    const untrustedUpgrades: IncomingMessage[] = [];
    const untrustedServer = createServer();
    untrustedServer.on("upgrade", (req, socket: Socket) => {
      untrustedUpgrades.push(req);
      socket.destroy();
    });
    await new Promise<void>((resolve) => untrustedServer.listen(0, "127.0.0.1", resolve));
    const untrustedOrigin = `http://127.0.0.1:${(untrustedServer.address() as AddressInfo).port}`;
    try {
      const t = await setup(
        (send) => {
          send([
            { kind: "snapshot", snapshot: { snapshotSequence: 1, threads: [thread("t-a")] } },
            { kind: "synchronized" },
          ]);
        },
        {
          extraTargets: [{ origin: untrustedOrigin, serverIds: ["s-user"], threadIds: ["t-user"] }],
        },
      );
      await vi.waitFor(() => expect(t.seen).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(t.upgrades[0]?.headers.authorization).toBe("Bearer test-events-token");
      expect(untrustedUpgrades).toHaveLength(0);
      // Because an untrusted origin still has watched threads on MCP polling, push is not covering all targets.
      expect(stream?.healthy()).toBe(false);
    } finally {
      await new Promise<void>((resolve) => untrustedServer.close(() => resolve()));
    }
  });

  it("refuses to connect or send the token when no T3 events origin is configured", async () => {
    const t = await setup(() => undefined, { catalogOrigin: null });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(t.upgrades).toHaveLength(0);
    expect(stream?.healthy()).toBe(false);
  });

  it("refuses to connect when the configured T3 events origin is malformed", async () => {
    const t = await setup(() => undefined, { catalogOrigin: "http://127.0.0.1:9/mcp" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(t.upgrades).toHaveLength(0);
    expect(stream?.healthy()).toBe(false);
  });

  it("delivers unbound threads strictly to onExternalThread with snapshot metadata while keeping watched threads on onThread", async () => {
    const externalSeen: Array<{
      serverIds: string[];
      threadId: string;
      status: string;
      meta: T3ExternalThreadMeta;
    }> = [];
    const t = await setup(
      (send) => {
        send([
          {
            kind: "snapshot",
            snapshot: {
              snapshotSequence: 10,
              threads: [
                thread("t-a"),
                thread("t-ext-snap", {
                  status: "completed",
                  activeRunId: null,
                  updatedAt: "2026-12-30T10:05:00.000Z",
                }),
              ],
            },
          },
          { kind: "synchronized" },
          {
            kind: "thread.updated",
            sequence: 11,
            location: "active",
            thread: thread("t-ext-live", {
              status: "completed",
              activeRunId: null,
              latestCommitTitle: "fix: demo commit",
            }),
          },
        ]);
      },
      {
        onExternalThread: async (target, threadId, observation, meta) => {
          externalSeen.push({
            serverIds: target.serverIds,
            threadId,
            status: observation.status,
            meta,
          });
        },
      },
    );
    await vi.waitFor(() => {
      expect(t.seen).toHaveLength(1);
      expect(externalSeen).toHaveLength(2);
    });
    expect(t.seen.map((entry) => entry.threadId)).toEqual(["t-a"]);
    expect(externalSeen[0]).toMatchObject({
      serverIds: ["s1"],
      threadId: "t-ext-snap",
      status: "completed",
      meta: { isSnapshot: true },
    });
    expect(externalSeen[1]).toMatchObject({
      serverIds: ["s1"],
      threadId: "t-ext-live",
      status: "completed",
      meta: { isSnapshot: false, latestCommitTitle: "fix: demo commit" },
    });
  });

  it("includes enabled trusted-origin MCP servers case-insensitively in listT3ShellTargets even without bot bindings", async () => {
    const findMany = vi.fn(async () => [
      { id: "srv-trusted", endpoint: "https://t3.example.test/mcp" },
      { id: "srv-upper", endpoint: "https://T3.EXAMPLE.TEST/mcp" },
      { id: "srv-other", endpoint: "https://other.example.test/mcp" },
    ]);
    const prisma = {
      t3ThreadBinding: { findMany: vi.fn(async () => []) },
      mcpServer: { findMany },
    } as unknown as PrismaClient;
    const targets = await listT3ShellTargets(prisma, "https://t3.example.test");
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { endpoint: { startsWith: "https://t3.example.test", mode: "insensitive" } },
          ]),
        }),
      }),
    );
    expect(targets).toEqual([
      {
        origin: "https://t3.example.test",
        serverIds: ["srv-trusted", "srv-upper"],
        threadIds: [],
      },
    ]);
  });

  it("does not let a snapshot without updatedAt suppress a subsequent live update for the same external thread", async () => {
    const externalSeen: Array<{ threadId: string; isSnapshot: boolean; updatedAt: Date | null }> =
      [];
    await setup(
      (send) => {
        send([
          {
            kind: "snapshot",
            snapshot: {
              snapshotSequence: 20,
              threads: [
                thread("t-ext-retry", {
                  status: "completed",
                  activeRunId: null,
                  latestRunId: "r-same",
                }),
              ],
            },
          },
          { kind: "synchronized" },
          {
            kind: "thread.updated",
            sequence: 21,
            location: "active",
            thread: thread("t-ext-retry", {
              status: "completed",
              activeRunId: null,
              latestRunId: "r-same",
              updatedAt: "2026-12-30T10:15:00.000Z",
            }),
          },
        ]);
      },
      {
        onExternalThread: async (_target, threadId, _obs, meta) => {
          externalSeen.push({
            threadId,
            isSnapshot: meta.isSnapshot,
            updatedAt: meta.updatedAt,
          });
        },
      },
    );
    await vi.waitFor(() => expect(externalSeen).toHaveLength(2));
    expect(externalSeen[0]).toEqual({
      threadId: "t-ext-retry",
      isSnapshot: true,
      updatedAt: null,
    });
    expect(externalSeen[1]?.isSnapshot).toBe(false);
    expect(externalSeen[1]?.updatedAt?.toISOString()).toBe("2026-12-30T10:15:00.000Z");
  });

  it("retries an identical external push event after a transient retryable read failure and dedupes once settled", async () => {
    let attempts = 0;
    let settledSignals = 0;
    let pushFrame: ((values: unknown[]) => void) | undefined;
    const sameEvent = {
      kind: "thread.updated",
      sequence: 30,
      location: "active",
      thread: thread("t-ext-transient", {
        status: "completed",
        activeRunId: null,
        latestRunId: "r-transient",
        updatedAt: "2026-12-30T10:30:01.000Z",
      }),
    };
    await setup(
      (send) => {
        pushFrame = send;
        send([{ kind: "synchronized" }, sameEvent]);
      },
      {
        onExternalThread: async () => {
          attempts += 1;
          if (attempts === 1) return "retryable";
          settledSignals += 1;
          return "settled";
        },
      },
    );

    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(settledSignals).toBe(0);

    // Network recovers and T3 redelivers the EXACT SAME event (same updatedAt, status, runId).
    pushFrame!([sameEvent]);
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(settledSignals).toBe(1);

    // A third identical delivery after settlement is deduplicated cleanly.
    pushFrame!([sameEvent]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(attempts).toBe(2);
    expect(settledSignals).toBe(1);
  });

  it("bounds repeated retryable external push failures so a broken server cannot loop forever", async () => {
    let attempts = 0;
    let pushFrame: ((values: unknown[]) => void) | undefined;
    const sameEvent = {
      kind: "thread.updated",
      sequence: 40,
      location: "active",
      thread: thread("t-ext-cap", {
        status: "completed",
        activeRunId: null,
        latestRunId: "r-cap",
        updatedAt: "2026-12-30T10:40:00.000Z",
      }),
    };
    await setup(
      (send) => {
        pushFrame = send;
        send([{ kind: "synchronized" }, sameEvent]);
      },
      {
        onExternalThread: async () => {
          attempts += 1;
          return "retryable";
        },
      },
    );

    for (let expected = 1; expected <= 5; expected += 1) {
      await vi.waitFor(() => expect(attempts).toBe(expected));
      pushFrame!([sameEvent]);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(attempts).toBe(5);
  });
});
