import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { Agent, WebSocket } from "undici";
import { z } from "zod";
import type { McpConnector } from "./mcp-connector.js";
import { assertSafeRemoteUrl, createSafeLookup } from "./remote-mcp.js";
import { parseT3EventsOrigin, readT3EventsToken, T3TokenUnavailable } from "./t3-environment.js";
import { handleExternalT3PushObservation, parseExternalTimestamp } from "./t3-external-signals.js";
import { createT3ModelContextReader } from "./t3-model-catalog.js";
import { applyT3PushObservation } from "./t3-thread-binding.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import { requestT3WatchRead } from "./t3-thread-poll.js";
import type { T3Observation } from "./t3-thread-wake.js";
import {
  isT3TerminalStatus,
  readT3ThreadObservation,
  T3_INTERRUPT_CONFIRM_MS,
} from "./t3-thread-wake.js";

const REQUEST_ID = "1";
const CONFIG_REQUEST_ID = "2";
const MAX_FRAME_BYTES = 64_000_000;
const MAX_BACKOFF_MS = 30_000;
const REFRESH_MS = 15_000;
/** A Bot watches a handful of threads; this bounds a runaway table, not normal use. */
const MAX_WATCHED = 5000;

/** The T3 servers (by endpoint origin) that have watched threads, with those threads. */
export type T3ShellTarget = { origin: string; serverIds: string[]; threadIds: string[] };

export type T3ExternalThreadMeta = {
  isSnapshot: boolean;
  updatedAt: Date | null;
  latestCommitTitle?: string | null;
  environmentId?: string | null;
};

export type T3ExternalThreadOutcome = "settled" | "retryable";

export type T3ShellStreamDeps = {
  /** Path of a 0600 file holding an `orchestration:read` session token. Unset disables push. */
  tokenFile: string | undefined;
  listTargets?(): Promise<T3ShellTarget[]>;
  onThread?(
    target: Pick<T3ShellTarget, "serverIds">,
    threadId: string,
    observation: T3Observation,
  ): Promise<void>;
  onExternalThread?(
    target: Pick<T3ShellTarget, "serverIds">,
    threadId: string,
    observation: T3Observation,
    meta: T3ExternalThreadMeta,
  ): Promise<void> | Promise<T3ExternalThreadOutcome>;
  allowPrivateEndpoint?: boolean;
  refreshMs?: number;
  catalogOrigin?: string;
  readModelContext?(origin: string, signal: AbortSignal): Promise<string | undefined>;
};

const chunk = z.object({
  _tag: z.literal("Chunk"),
  requestId: z.enum([REQUEST_ID, CONFIG_REQUEST_ID]),
  values: z.array(z.unknown()),
});
const exit = z.object({
  _tag: z.literal("Exit"),
  requestId: z.enum([REQUEST_ID, CONFIG_REQUEST_ID]),
});
const configEvent = z.object({ version: z.literal(1), type: z.string() });
const configProviders = z.object({
  providers: z.array(
    z.object({
      instanceId: z.string(),
      enabled: z.boolean().optional(),
      installed: z.boolean().optional(),
      availability: z.string().optional(),
      status: z.string().optional(),
      auth: z.object({ status: z.string() }).optional(),
      models: z.array(z.unknown()),
    }),
  ),
});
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

function signature(observation: T3Observation): string {
  const { status, latestRunId, activeRunId, pending } = observation;
  return JSON.stringify([status, latestRunId, activeRunId, pending?.id ?? null, pending?.blocking]);
}

const MAX_EXTERNAL_SIGNATURES = 2_000;
const MAX_EXTERNAL_RETRYABLE_ATTEMPTS = 5;

/** One long-lived subscription to a T3 server's thread list, re-established when it drops. */
class ShellConnection {
  private serverIds: string[] = [];
  private watched = new Set<string>();
  private lastSignature = new Map<string, string>();
  private lastExternalSignature = new Map<string, string>();
  private externalRetryCounts = new Map<string, { key: string; count: number }>();
  private lastSequence: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private externalQueue: Promise<void> = Promise.resolve();
  private socket: WebSocket | undefined;
  private synced = false;
  modelContext: string | undefined;
  private readonly abort = new AbortController();
  readonly done: Promise<void>;

  constructor(
    readonly origin: string,
    private readonly deps: T3ShellStreamDeps,
  ) {
    this.done = this.loop();
  }

  update(target: T3ShellTarget) {
    const prevKey = [...this.serverIds].sort().join(",");
    const nextKey = [...target.serverIds].sort().join(",");
    this.serverIds = target.serverIds;
    this.watched = new Set(target.threadIds);
    for (const id of this.lastSignature.keys())
      if (!this.watched.has(id)) this.lastSignature.delete(id);
    if (prevKey !== nextKey) {
      this.lastExternalSignature.clear();
      this.externalRetryCounts.clear();
    } else {
      for (const id of this.watched) {
        this.lastExternalSignature.delete(id);
        this.externalRetryCounts.delete(id);
      }
    }
  }

  get healthy(): boolean {
    return this.synced && this.socket?.readyState === WebSocket.OPEN;
  }

  get watchingThreads(): boolean {
    return this.watched.size > 0;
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
        if (!(error instanceof T3TokenUnavailable) || failures === 0) {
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
    if (!this.deps.tokenFile)
      throw new T3TokenUnavailable("No T3 events token file is configured.");
    const trustedOrigin = parseT3EventsOrigin(this.deps.catalogOrigin);
    if (!trustedOrigin || this.origin !== trustedOrigin) {
      throw new T3TokenUnavailable(
        "T3 push origin does not match the configured T3 events origin.",
      );
    }
    const token = await readT3EventsToken(this.deps.tokenFile);
    const policy = { allowPrivateEndpoint: this.deps.allowPrivateEndpoint };
    const endpoint = await assertSafeRemoteUrl(this.origin, undefined, policy);
    if (endpoint.origin !== trustedOrigin) {
      throw new T3TokenUnavailable(
        "T3 push origin does not match the configured T3 events origin.",
      );
    }
    const url = new URL("/ws", endpoint.origin);
    url.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", "2");
    const dispatcher = new Agent({ connect: { lookup: createSafeLookup(undefined, policy) } });
    const readModelContext = this.origin === trustedOrigin ? this.deps.readModelContext : undefined;
    const catalog = new AbortController();
    let modelRevision = 0;
    let providerSignature: string | undefined;
    const refreshModelContext = async () => {
      if (!readModelContext || catalog.signal.aborted) return;
      const revision = ++modelRevision;
      this.modelContext = undefined;
      const line = await readModelContext(this.origin, catalog.signal).catch(() => undefined);
      if (!catalog.signal.aborted && revision === modelRevision) this.modelContext = line;
    };
    const handleConfig = (value: unknown) => {
      const event = configEvent.safeParse(value);
      if (!event.success) return;
      if (event.data.type === "settingsUpdated") {
        void refreshModelContext();
        return;
      }
      const snapshot = event.data.type === "snapshot";
      if (!snapshot && event.data.type !== "providerStatuses") return;
      const key = snapshot ? "config" : "payload";
      const providers = configProviders.safeParse((value as Record<string, unknown>)[key]);
      if (!providers.success) return;
      const next = JSON.stringify(providers.data.providers);
      if (!snapshot && next !== providerSignature) void refreshModelContext();
      providerSignature = next;
    };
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
            if (this.deps.onThread || this.deps.onExternalThread) {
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
            }
            if (readModelContext) {
              socket.send(
                JSON.stringify({
                  _tag: "Request",
                  id: CONFIG_REQUEST_ID,
                  tag: "subscribeServerConfig",
                  payload: {},
                  headers: [],
                }),
              );
              void refreshModelContext();
            }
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
            const { requestId } = values.data;
            socket.send(JSON.stringify({ _tag: "Ack", requestId }));
            for (const value of values.data.values) {
              if (requestId === REQUEST_ID) this.handle(value);
              else if (readModelContext) handleConfig(value);
            }
            return;
          }
          const ended = exit.safeParse(frame);
          if (ended.success) {
            if (ended.data.requestId === REQUEST_ID) socket.close();
            else {
              catalog.abort();
              this.modelContext = undefined;
            }
          }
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
      catalog.abort();
      this.modelContext = undefined;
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
      for (const thread of entry.snapshot.threads) this.dispatch(thread, true);
      return;
    }
    this.lastSequence = Math.max(this.lastSequence ?? 0, entry.sequence);
    this.dispatch(entry.thread, false);
  }

  private dispatch(thread: unknown, isSnapshot: boolean) {
    const onThread = this.deps.onThread;
    const onExternalThread = this.deps.onExternalThread;
    if (!onThread && !onExternalThread) return;
    const observation = readT3ThreadObservation({ source: "push", shell: thread });
    const metaParsed = z
      .object({
        id: z.string(),
        updatedAt: z.string().nullish(),
        latestCommitTitle: z.string().nullish(),
        environmentId: z.string().nullish(),
      })
      .safeParse(thread);
    if (!observation || !metaParsed.success) return;
    const threadId = metaParsed.data.id;
    const next = signature(observation);
    const target = { serverIds: this.serverIds };
    if (this.watched.has(threadId)) {
      if (!onThread) return;
      // Message-only updates change nothing the Bot is woken for.
      if (this.lastSignature.get(threadId) === next) return;
      this.lastSignature.set(threadId, next);
      this.queue = this.queue
        .then(() => onThread(target, threadId, observation))
        .catch((error) => {
          // Let the next update or the reconciling read deliver it.
          this.lastSignature.delete(threadId);
          getLogger().warn("T3 push update was not applied", {
            reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
          });
        });
      return;
    }
    if (!onExternalThread || this.serverIds.length === 0) return;
    const externalKey = JSON.stringify([isSnapshot, metaParsed.data.updatedAt ?? null, next]);
    if (this.lastExternalSignature.get(threadId) === externalKey) return;
    if (this.lastExternalSignature.size >= MAX_EXTERNAL_SIGNATURES) {
      const oldest = this.lastExternalSignature.keys().next().value;
      if (oldest !== undefined) this.lastExternalSignature.delete(oldest);
    }
    this.lastExternalSignature.set(threadId, externalKey);
    const meta: T3ExternalThreadMeta = {
      isSnapshot,
      updatedAt: parseExternalTimestamp(metaParsed.data.updatedAt),
      latestCommitTitle: metaParsed.data.latestCommitTitle ?? null,
      environmentId: metaParsed.data.environmentId ?? null,
    };
    this.externalQueue = this.externalQueue
      .then(async () => {
        const outcome = await onExternalThread(target, threadId, observation, meta);
        if (outcome === "retryable") {
          this.releaseRetryableExternalSignature(threadId, externalKey);
          return;
        }
        this.externalRetryCounts.delete(threadId);
      })
      .catch((error) => {
        this.releaseRetryableExternalSignature(threadId, externalKey);
        getLogger().warn("T3 external push update was not applied", {
          reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        });
      });
  }

  private releaseRetryableExternalSignature(threadId: string, externalKey: string) {
    const prior = this.externalRetryCounts.get(threadId);
    const count = prior && prior.key === externalKey ? prior.count + 1 : 1;
    if (this.externalRetryCounts.size >= MAX_EXTERNAL_SIGNATURES && !prior) {
      const oldest = this.externalRetryCounts.keys().next().value;
      if (oldest !== undefined) this.externalRetryCounts.delete(oldest);
    }
    this.externalRetryCounts.set(threadId, { key: externalKey, count });
    if (
      count < MAX_EXTERNAL_RETRYABLE_ATTEMPTS &&
      this.lastExternalSignature.get(threadId) === externalKey
    ) {
      this.lastExternalSignature.delete(threadId);
    }
  }
}

export type T3ShellStream = {
  healthy(): boolean;
  modelContext(origins: ReadonlySet<string> | undefined): string | undefined;
  stop(): Promise<void>;
};

/** Keep one push connection to the administrator-configured T3 origin for thread events and the model catalog. */
export function startT3ShellStream(deps: T3ShellStreamDeps): T3ShellStream {
  const trustedOrigin = parseT3EventsOrigin(deps.catalogOrigin);
  const connections = new Map<string, ShellConnection>();
  const stopping = new AbortController();
  let hasUnwatchedTargets = false;
  let refreshing: Promise<void> | undefined;
  const refresh = async () => {
    const rawTargets = [...((await deps.listTargets?.()) ?? [])];
    if (stopping.signal.aborted) return;
    // Never send the deployment-wide T3 events token to user-registered MCP origins.
    // Watched threads on other origins stay on normal MCP polling.
    hasUnwatchedTargets = rawTargets.some(
      ({ origin, threadIds }) =>
        threadIds.length > 0 && (!trustedOrigin || origin !== trustedOrigin),
    );
    const targets =
      deps.tokenFile && trustedOrigin
        ? rawTargets.filter(({ origin }) => origin === trustedOrigin)
        : [];
    if (deps.tokenFile && trustedOrigin && !targets.some(({ origin }) => origin === trustedOrigin))
      targets.push({ origin: trustedOrigin, serverIds: [], threadIds: [] });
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
  const timer = deps.listTargets ? setInterval(tick, deps.refreshMs ?? REFRESH_MS) : undefined;
  timer?.unref();
  return {
    healthy: () => {
      if (hasUnwatchedTargets) return false;
      const watchers = [...connections.values()].filter((connection) => connection.watchingThreads);
      return watchers.length > 0 && watchers.every((connection) => connection.healthy);
    },
    modelContext: (origins) => {
      if (!origins || !trustedOrigin) return undefined;
      return origins.has(trustedOrigin) ? connections.get(trustedOrigin)?.modelContext : undefined;
    },
    stop: async () => {
      stopping.abort();
      clearInterval(timer);
      await refreshing;
      await Promise.allSettled([...connections.values()].map((connection) => connection.close()));
      connections.clear();
    },
  };
}

/**
 * Targets for the worker: every watched thread grouped by server origin, plus any enabled
 * non-stdio MCP server pointing at `trustedOrigin` so unbound human-opened sessions on the
 * trusted origin still receive push updates.
 */
export async function listT3ShellTargets(
  prisma: PrismaClient,
  trustedOrigin?: string,
): Promise<T3ShellTarget[]> {
  return runAsSystem("list the T3 threads being watched", async () => {
    const parsedTrustedOrigin = parseT3EventsOrigin(trustedOrigin);
    const bindings = await prisma.t3ThreadBinding.findMany({
      where: { watching: true },
      select: { serverId: true, t3ThreadId: true },
      take: MAX_WATCHED,
    });
    const boundServerIds = [...new Set(bindings.map((binding) => binding.serverId))];
    if (boundServerIds.length === 0 && !parsedTrustedOrigin) return [];
    const servers = await prisma.mcpServer.findMany({
      where: {
        enabled: true,
        transport: { not: "stdio" },
        endpoint: { not: null },
        ...(parsedTrustedOrigin
          ? {
              OR: [
                ...(boundServerIds.length > 0 ? [{ id: { in: boundServerIds } }] : []),
                { endpoint: { startsWith: parsedTrustedOrigin, mode: "insensitive" } },
              ],
            }
          : { id: { in: boundServerIds } }),
      },
      select: { id: true, endpoint: true },
    });
    const origins = new Map<string, { serverIds: Set<string>; threadIds: Set<string> }>();
    const originOf = new Map<string, string>();
    const boundServerIdSet = new Set(boundServerIds);
    for (const server of servers) {
      const origin = URL.parse(server.endpoint ?? "")?.origin;
      if (!origin || origin === "null") continue;
      if (!boundServerIdSet.has(server.id) && origin !== parsedTrustedOrigin) continue;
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

type T3ModelCatalogDeps = {
  prisma: PrismaClient;
  tokenFile: string | undefined;
  allowPrivateEndpoint?: boolean;
  catalogOrigin?: string | undefined;
  defaultEffort?: string | undefined;
  connector: Pick<McpConnector, "readT3Capabilities">;
};

function modelCatalogStreamOptions(deps: T3ModelCatalogDeps) {
  return {
    tokenFile: deps.tokenFile,
    allowPrivateEndpoint: deps.allowPrivateEndpoint,
    catalogOrigin: parseT3EventsOrigin(deps.catalogOrigin),
    readModelContext: createT3ModelContextReader(deps),
  };
}

/** The API needs the catalog for local runs. Thread wakes are handled by the worker. */
export function startT3ModelCatalog(deps: T3ModelCatalogDeps): T3ShellStream {
  return startT3ShellStream(modelCatalogStreamOptions(deps));
}

/** The worker's push watcher: stream updates go through the same wake logic as the poll. */
export function startT3PushWatcher(
  deps: T3ModelCatalogDeps & {
    jobs: JobPublisher;
    events: Pick<ThreadEvents, "append" | "notify">;
    readThread?: T3ThreadReader;
    processReadyCutoff?: Date;
  },
): T3ShellStream {
  const trustedOrigin = parseT3EventsOrigin(deps.catalogOrigin);
  const processReadyCutoff = deps.processReadyCutoff ?? new Date();
  const stream: T3ShellStream = startT3ShellStream({
    ...modelCatalogStreamOptions(deps),
    listTargets: () => listT3ShellTargets(deps.prisma, trustedOrigin),
    onThread: async (target, threadId, observation) => {
      if (isT3TerminalStatus(observation.status)) {
        const delay = observation.status === "interrupted" ? T3_INTERRUPT_CONFIRM_MS : 0;
        await requestT3WatchRead(
          deps,
          target.serverIds,
          threadId,
          new Date(Date.now() + delay),
          delay > 0,
        );
        return;
      }
      await applyT3PushObservation(deps, target.serverIds, threadId, observation, {
        pushHealthy: stream.healthy(),
      });
    },
    onExternalThread: async (target, threadId, observation, meta) => {
      const result = await handleExternalT3PushObservation(deps, target, threadId, observation, {
        trustedOrigin,
        processReadyCutoff,
        ...meta,
      });
      return result.retryableReadFailure ? "retryable" : "settled";
    },
  });
  return stream;
}
