import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { t3ThreadWatchJob } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { T3PullRequestFact } from "./t3-pull-request-facts.js";
import {
  mergeT3PullRequestFacts,
  readT3PullRequestDetail,
  storedT3PullRequests,
  T3_MAX_PULL_REQUESTS,
  t3PullRequestKey,
} from "./t3-pull-request-facts.js";
import { applyT3Observation, t3ToolPayload } from "./t3-thread-binding.js";
import type { T3Observation } from "./t3-thread-wake.js";
import { readT3ThreadObservation } from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";

/** Longest wait between failed reads of one thread. */
const MAX_BACKOFF_MS = 10 * 60_000;
const BASE_BACKOFF_MS = 60_000;
/** About a day and a half of failed reads at the longest wait; then the watch is given up. */
const MAX_READ_ERRORS = 200;
const READ_TIMEOUT_MS = 30_000;

export type T3ReadBinding = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  serverId: string;
  t3ThreadId: string;
  environmentId: string | null;
  pullRequests?: unknown;
};

type T3ReadResult =
  | { ok: true; data: unknown; pullRequests?: T3PullRequestFact[] }
  | { ok: false; reason: string };

export type T3ThreadReader = (
  binding: T3ReadBinding,
  push?: T3Observation,
) => Promise<T3ReadResult>;

export function normalizeT3Read(
  read: T3ReadResult,
  push?: T3Observation,
): T3Observation | undefined {
  if (!read.ok) return push;
  const detail = readT3ThreadObservation({ source: "read", read: read.data });
  if (!detail) return push;
  const sameRun =
    push?.activeRunId === detail.activeRunId && push?.latestRunId === detail.latestRunId;
  const pending = sameRun && detail.pending && push?.pending ? push.pending : detail.pending;
  return {
    ...detail,
    source: push ? "push" : "read",
    pending,
    pullRequests: mergeT3PullRequestFacts(
      push?.pullRequests ?? [],
      read.pullRequests ?? detail.pullRequests ?? [],
    ),
  };
}

/** Read a watched thread through the user's own MCP server, the same path the Bot's tools take. */
export function createT3ThreadReader(deps: {
  prisma: PrismaClient;
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  };
}): T3ThreadReader {
  return async (binding, push) => {
    const server = await deps.prisma.mcpServer.findFirst({
      where: {
        id: binding.serverId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        enabled: true,
      },
      select: { id: true, slug: true, revision: true, allowAllTools: true, allowedTools: true },
    });
    if (!server) return { ok: false, reason: "The T3 server is not registered or is disabled." };
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const target = binding.environmentId ? { environmentId: binding.environmentId } : {};
    const callTool = async (
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<T3ReadResult> => {
      const operation = `t3-watch:${binding.id}:${randomUUID()}`;
      let outcome: T3ReadResult = { ok: false, reason: "The T3 server returned nothing." };
      try {
        for await (const event of deps.connector.execute(
          {
            tool: `mcp__${server.slug}__${toolName}`,
            args: { ...target, ...args },
            executionId: operation,
            route: {
              connectorId: "mcp",
              toolName,
              resourceId: server.id,
              resourceRevision: server.revision,
            },
          },
          {
            operationId: operation,
            traceId: operation,
            spaceId: binding.spaceId,
            userId: binding.userId,
            botId: binding.botId,
            signal,
          },
        )) {
          if (event.type === "error") outcome = { ok: false, reason: event.message };
          if (event.type === "result") {
            const data = t3ToolPayload(event.data);
            outcome =
              data === undefined
                ? { ok: false, reason: "The T3 server returned an error." }
                : { ok: true, data };
          }
        }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : "Read failed." };
      }
      return outcome;
    };
    const read = await callTool("t3_thread_read", { threadId: binding.t3ThreadId });
    if (!read.ok) return read;
    const observation = normalizeT3Read(read, push);
    const canReadPullRequests =
      server.allowAllTools ||
      (Array.isArray(server.allowedTools) && server.allowedTools.includes("pull_request_read"));
    if (!observation || !canReadPullRequests) return read;

    const linked = observation.pullRequests ?? [];
    // The MCP thread read lists only open PRs. Revisit known open links once they go
    // missing to see whether they closed or merged, without inferring a PR state.
    const candidates = mergeT3PullRequestFacts(
      storedT3PullRequests(binding.pullRequests).filter(
        (pr) => pr.state !== "closed" && pr.state !== "merged",
      ),
      linked,
    ).slice(0, T3_MAX_PULL_REQUESTS);
    const pullRequests = new Map(linked.map((pr) => [t3PullRequestKey(pr), pr]));
    for (const pr of candidates) {
      if (signal.aborted) break;
      const result = await callTool("pull_request_read", {
        number: pr.number,
        repository: pr.repository,
        include: ["checks"],
      });
      const detail = result.ok ? readT3PullRequestDetail(result.data, pr) : undefined;
      if (detail) pullRequests.set(t3PullRequestKey(pr), detail);
    }
    return { ...read, pullRequests: [...pullRequests.values()] };
  };
}

export type T3PollDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "append" | "notify">;
  readThread: T3ThreadReader;
  /** True while the push stream is delivering changes, so reads only reconcile. */
  pushHealthy?: () => boolean;
};

/**
 * One scheduled look at a watched thread: read it, apply what it shows, then check how the wake
 * it may owe the Bot is going, and schedule the next look. The two are independent: a thread that
 * cannot be read still has its wake delivered, and a wake still being delivered does not stop the
 * thread being read.
 */
export async function pollT3Thread(deps: T3PollDeps, bindingId: string): Promise<void> {
  const binding = await deps.prisma.t3ThreadBinding.findUnique({ where: { id: bindingId } });
  if (!binding?.watching) return;
  const now = Date.now();
  if (binding.nextCheckAt && binding.nextCheckAt.getTime() > now + 1000) {
    // Woken early, for instance by a replaced job; the row says when the next look is due.
    await deps.jobs
      .enqueue(t3ThreadWatchJob({ bindingId }, binding.nextCheckAt))
      .catch(() => undefined);
    return;
  }
  const read = await deps.readThread(binding);
  const observation = normalizeT3Read(read);
  if (observation) {
    await applyT3Observation(deps, bindingId, observation, {
      pushHealthy: deps.pushHealthy?.() ?? false,
      expectedUpdatedAt: binding.updatedAt,
    });
  } else {
    await recordFailedRead(deps, binding, read, now);
  }
  // After the read, so an event it just found replaces one still undelivered instead of racing it.
  await settleT3WakeDelivery(deps, bindingId).catch((error) => {
    getLogger().warn("T3 wake delivery was not settled", {
      bindingId,
      reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  });
}

async function recordFailedRead(
  deps: T3PollDeps,
  binding: { id: string; errorCount: number; updatedAt: Date },
  read: { ok: true; data: unknown } | { ok: false; reason: string },
  now: number,
): Promise<void> {
  const bindingId = binding.id;
  const errorCount = binding.errorCount + 1;
  const giveUp = errorCount >= MAX_READ_ERRORS;
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** Math.min(errorCount - 1, 6), MAX_BACKOFF_MS);
  const nextCheckAt = giveUp ? null : new Date(now + delay);
  const updated = await deps.prisma.t3ThreadBinding.updateMany({
    where: { id: bindingId, watching: true, updatedAt: binding.updatedAt },
    data: { errorCount, watching: !giveUp, nextCheckAt },
  });
  if (updated.count === 0) return;
  getLogger().warn(giveUp ? "T3 thread watch given up" : "T3 thread read failed", {
    bindingId,
    errorCount,
    reason: read.ok ? "The thread payload was not recognized." : read.reason.slice(0, 200),
  });
  if (nextCheckAt) {
    await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId }, nextCheckAt)).catch(() => undefined);
  }
}

/** Queue a look for every watched thread that is due and has no job waiting. */
export async function reconcileT3ThreadWatches(
  deps: Pick<T3PollDeps, "prisma" | "jobs">,
): Promise<void> {
  const due = await runAsSystem("find T3 thread watches that are due", () =>
    deps.prisma.t3ThreadBinding.findMany({
      where: { watching: true, nextCheckAt: { lte: new Date(Date.now() - 30_000) } },
      orderBy: { nextCheckAt: "asc" },
      take: 100,
      select: { id: true },
    }),
  );
  for (const binding of due) {
    // The replace key makes this safe when a job is already waiting.
    await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId: binding.id })).catch(() => undefined);
  }
}
