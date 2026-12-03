import { readFile, stat } from "node:fs/promises";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { Agent, WebSocket } from "undici";
import { z } from "zod";
import { assertSafeRemoteUrl, createSafeLookup } from "./remote-mcp.js";
import { applyT3PushObservation } from "./t3-thread-binding.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import { normalizeT3Read } from "./t3-thread-poll.js";
import type { T3Observation } from "./t3-thread-wake.js";
import { readT3ThreadObservation } from "./t3-thread-wake.js";

const REQUEST_ID = "1";
const MAX_FRAME_BYTES = 64_000_000;
const MAX_BACKOFF_MS = 30_000;
const REFRESH_MS = 15_000;
/** A Bot watches a handful of threads; this bounds a runaway table, not normal use. */
const MAX_WATCHED = 5000;

/** The T3 servers (by endpoint origin) that have watched threads, with those threads. */
export type T3ShellTarget = { origin: string; serverIds: string[]; threadIds: string[] };

export type T3ShellStreamDeps = {
  /** Path of a 0600 file holding an `orchestration:read` session token. Unset disables push. */
  tokenFile: string | undefined;
  listTargets(): Promise<T3ShellTarget[]>;
  onThread(
    target: Pick<T3ShellTarget, "serverIds">,
    threadId: string,
    observation: T3Observation,
  ): Promise<void>;
  allowPrivateEndpoint?: boolean;
  refreshMs?: number;
};

const chunk = z.object({
  _tag: z.literal("Chunk"),
  requestId: z.literal(REQUEST_ID),
  values: z.array(z.unknown()),
});
const exit = z.object({ _tag: z.literal("Exit"), requestId: z.literal(REQUEST_ID) });
const item = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("synchronized") }),
  z.object({
    kind: z.literal("snapshot"),
    snapshot: z.object({
      snapshotSequence: z.number().optional(),
      threads: z.array(z.unknown()),
    }),
  }),
  z.object({ kind: z.literal("thread.updated"), sequence: z.number(), thread: z.unknown() }),
]);

class TokenUnavailable extends Error {}

async function readToken(file: string): Promise<string> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new TokenUnavailable("The T3 events token file is missing.");
  if (info.mode & 0o077) throw new TokenUnavailable("The T3 events token file must be mode 0600.");
  const token = (await readFile(file, "utf8")).trim();
  if (!token) throw new TokenUnavailable("The T3 events token file is empty.");
  return token;
}

function signature(observation: T3Observation): string {
  const { status, latestRunId, activeRunId, pending, pullRequests, latestMessage, backgroundWork } =
    observation;
  return JSON.stringify([
    status,
    latestRunId,
    activeRunId,
    pending,
    pullRequests,
    backgroundWork,
    activeRunId === null ? latestMessage : null,
  ]);
}

/** One long-lived subscription to a T3 server's thread list, re-established when it drops. */
class ShellConnection {
  private serverIds: string[] = [];
  private watched = new Set<string>();
  private lastSignature = new Map<string, string>();
  private lastSequence: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private socket: WebSocket | undefined;
  private synced = false;
  private readonly abort = new AbortController();
  readonly done: Promise<void>;

  constructor(
    readonly origin: string,
    private readonly deps: T3ShellStreamDeps,
  ) {
    this.done = this.loop();
  }

  update(target: T3ShellTarget) {
    this.serverIds = target.serverIds;
    this.watched = new Set(target.threadIds);
    for (const id of this.lastSignature.keys())
      if (!this.watched.has(id)) this.lastSignature.delete(id);
  }

  get healthy(): boolean {
    return this.synced && this.socket?.readyState === WebSocket.OPEN;
  }

  async close() {
    this.abort.abort();
    this.socket?.close();
    await this.done;
  }

  private async loop() {
    let failures = 0;
    while (!this.abort.signal.aborted) {
      const startedAt = Date.now();
      try {
        await this.connectOnce();
        if (Date.now() - startedAt > 60_000) failures = 0;
      } catch (error) {
        if (this.abort.signal.aborted) return;
        if (!(error instanceof TokenUnavailable) || failures === 0) {
          getLogger().warn("T3 push stream is not connected", {
            reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
          });
        }
      }
      this.synced = false;
      failures += 1;
      const wait = Math.min(1000 * 2 ** Math.min(failures - 1, 5), MAX_BACKOFF_MS);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait * (0.75 + Math.random() * 0.5));
        this.abort.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  private async connectOnce(): Promise<void> {
    if (!this.deps.tokenFile) throw new TokenUnavailable("No T3 events token file is configured.");
    const token = await readToken(this.deps.tokenFile);
    const policy = { allowPrivateEndpoint: this.deps.allowPrivateEndpoint };
    const endpoint = await assertSafeRemoteUrl(this.origin, undefined, policy);
    const url = new URL("/ws", endpoint.origin);
    url.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", "2");
    const dispatcher = new Agent({ connect: { lookup: createSafeLookup(undefined, policy) } });
    try {
      const socket = new WebSocket(url.href, {
        headers: { Authorization: `Bearer ${token}` },
        dispatcher,
      });
      this.socket = socket;
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error("The T3 push stream disconnected."));
        socket.addEventListener("error", fail, { once: true });
        socket.addEventListener("close", () => resolve(), { once: true });
        socket.addEventListener(
          "open",
          () => {
            socket.send(
              JSON.stringify({
                _tag: "Request",
                id: REQUEST_ID,
                tag: "orchestration.subscribeShell",
                payload:
                  this.lastSequence === undefined ? {} : { afterSequence: this.lastSequence },
                headers: [],
              }),
            );
          },
          { once: true },
        );
        socket.addEventListener("message", (event) => {
          if (typeof event.data !== "string" || Buffer.byteLength(event.data) > MAX_FRAME_BYTES) {
            socket.close();
            return;
          }
          let frame: unknown;
          try {
            frame = JSON.parse(event.data);
          } catch {
            socket.close();
            return;
          }
          const values = chunk.safeParse(frame);
          if (values.success) {
            socket.send(JSON.stringify({ _tag: "Ack", requestId: REQUEST_ID }));
            for (const value of values.data.values) this.handle(value);
            return;
          }
          if (exit.safeParse(frame).success) socket.close();
        });
        // A server that never answers the closing handshake must not hold up shutdown.
        this.abort.signal.addEventListener(
          "abort",
          () => {
            socket.close();
            resolve();
          },
          { once: true },
        );
      });
    } finally {
      this.socket = undefined;
      this.synced = false;
      await dispatcher.destroy().catch(() => undefined);
    }
  }

  private handle(value: unknown) {
    const parsed = item.safeParse(value);
    if (!parsed.success) return;
    const entry = parsed.data;
    if (entry.kind === "synchronized") {
      this.synced = true;
      return;
    }
    if (entry.kind === "snapshot") {
      this.synced = true;
      if (entry.snapshot.snapshotSequence !== undefined)
        this.lastSequence = entry.snapshot.snapshotSequence;
      for (const thread of entry.snapshot.threads) this.dispatch(thread);
      return;
    }
    this.lastSequence = Math.max(this.lastSequence ?? 0, entry.sequence);
    this.dispatch(entry.thread);
  }

  private dispatch(thread: unknown) {
    const observation = readT3ThreadObservation({ source: "push", shell: thread });
    const id = z.object({ id: z.string() }).safeParse(thread);
    if (!observation || !id.success || !this.watched.has(id.data.id)) return;
    // Ignore streaming messages, but re-read when a finished run's final reply or PR facts change.
    const next = signature(observation);
    if (this.lastSignature.get(id.data.id) === next) return;
    this.lastSignature.set(id.data.id, next);
    const target = { serverIds: this.serverIds };
    this.queue = this.queue
      .then(() => this.deps.onThread(target, id.data.id, observation))
      .catch((error) => {
        // Let the next update or the reconciling read deliver it.
        this.lastSignature.delete(id.data.id);
        getLogger().warn("T3 push update was not applied", {
          reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        });
      });
  }
}

export type T3ShellStream = { healthy(): boolean; stop(): Promise<void> };

/** Keep one push subscription per T3 server that has watched threads. */
export function startT3ShellStream(deps: T3ShellStreamDeps): T3ShellStream {
  const connections = new Map<string, ShellConnection>();
  const stopping = new AbortController();
  let refreshing: Promise<void> | undefined;
  const refresh = async () => {
    const targets = await deps.listTargets();
    if (stopping.signal.aborted) return;
    const wanted = new Set(targets.map((target) => target.origin));
    for (const target of targets) {
      let connection = connections.get(target.origin);
      if (!connection) {
        connection = new ShellConnection(target.origin, deps);
        connections.set(target.origin, connection);
      }
      connection.update(target);
    }
    for (const [origin, connection] of connections) {
      if (wanted.has(origin)) continue;
      connections.delete(origin);
      await connection.close();
    }
  };
  const tick = () => {
    refreshing ??= refresh()
      .catch((error) =>
        getLogger().warn("T3 push stream targets were not refreshed", {
          reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        }),
      )
      .finally(() => {
        refreshing = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, deps.refreshMs ?? REFRESH_MS);
  timer.unref();
  return {
    healthy: () => connections.size > 0 && [...connections.values()].every((c) => c.healthy),
    stop: async () => {
      stopping.abort();
      clearInterval(timer);
      await refreshing;
      await Promise.allSettled([...connections.values()].map((connection) => connection.close()));
      connections.clear();
    },
  };
}

/** Targets for the worker: every watched thread, grouped by the origin of its T3 server. */
export async function listT3ShellTargets(prisma: PrismaClient): Promise<T3ShellTarget[]> {
  return runAsSystem("list the T3 threads being watched", async () => {
    const bindings = await prisma.t3ThreadBinding.findMany({
      where: { watching: true },
      select: { serverId: true, t3ThreadId: true },
      take: MAX_WATCHED,
    });
    if (bindings.length === 0) return [];
    const servers = await prisma.mcpServer.findMany({
      where: {
        id: { in: [...new Set(bindings.map((binding) => binding.serverId))] },
        enabled: true,
        transport: { not: "stdio" },
        endpoint: { not: null },
      },
      select: { id: true, endpoint: true },
    });
    const origins = new Map<string, { serverIds: Set<string>; threadIds: Set<string> }>();
    const originOf = new Map<string, string>();
    for (const server of servers) {
      const origin = URL.parse(server.endpoint ?? "")?.origin;
      if (!origin || origin === "null") continue;
      originOf.set(server.id, origin);
      const group = origins.get(origin) ?? { serverIds: new Set(), threadIds: new Set() };
      group.serverIds.add(server.id);
      origins.set(origin, group);
    }
    for (const binding of bindings) {
      const origin = originOf.get(binding.serverId);
      if (origin) origins.get(origin)?.threadIds.add(binding.t3ThreadId);
    }
    return [...origins].map(([origin, group]) => ({
      origin,
      serverIds: [...group.serverIds],
      threadIds: [...group.threadIds],
    }));
  });
}

/** The worker's push watcher: stream updates go through the same wake logic as the poll. */
export function startT3PushWatcher(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "append" | "notify">;
  tokenFile: string | undefined;
  allowPrivateEndpoint?: boolean;
  readThread: T3ThreadReader;
}): T3ShellStream {
  const stream: T3ShellStream = startT3ShellStream({
    tokenFile: deps.tokenFile,
    allowPrivateEndpoint: deps.allowPrivateEndpoint,
    listTargets: () => listT3ShellTargets(deps.prisma),
    onThread: async (target, threadId, observation) => {
      await applyT3PushObservation(deps, target.serverIds, threadId, observation, {
        pushHealthy: stream.healthy(),
        readObservation: async (binding, push) => {
          // A restart can briefly publish an interruption before starting the next run.
          if (
            push.status === "interrupted" ||
            (push.activeRunId && !push.pending && !push.pullRequests?.length)
          )
            return push;
          return normalizeT3Read(await deps.readThread(binding, push), push) ?? push;
        },
      });
    },
  });
  return stream;
}
