import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { t3ThreadWatchJob } from "@rakazo/adapter-kit";
import type { T3SessionInput } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  applyT3Observation,
  observesDifferentWorkPoolRun,
  t3ToolPayload,
} from "./t3-thread-binding.js";
import {
  readT3ThreadObservation,
  T3_MAX_READ_ERRORS,
  T3_WAKE_SETTLE_MS,
} from "./t3-thread-wake.js";
import {
  concludeWorkPoolDelivery,
  lockReachableBinding,
  NO_DELIVERY,
  settleT3WakeDelivery,
} from "./t3-wake-delivery.js";

/** Longest wait between failed reads of one thread. */
const MAX_BACKOFF_MS = 10 * 60_000;
const BASE_BACKOFF_MS = 60_000;
const READ_TIMEOUT_MS = 30_000;

export type T3ReadBinding = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  serverId: string;
  t3ThreadId: string;
  environmentId: string | null;
};

export type T3ThreadReader = (
  binding: T3ReadBinding,
  page?: Pick<T3SessionInput, "afterPosition" | "item"> & { signal?: AbortSignal },
) => Promise<{ ok: true; data: unknown } | { ok: false; reason: string }>;

/** Read a watched thread through the user's own MCP server, the same path the Bot's tools take. */
export function createT3ThreadReader(deps: {
  prisma: PrismaClient;
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  };
}): T3ThreadReader {
  return async (binding, page) => {
    const server = await deps.prisma.mcpServer.findFirst({
      where: {
        id: binding.serverId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        enabled: true,
      },
      select: { id: true, slug: true, revision: true },
    });
    if (!server) return { ok: false, reason: "The T3 server is not registered or is disabled." };
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const signal = page?.signal ? AbortSignal.any([timeout, page.signal]) : timeout;
    const operation = `t3-watch:${binding.id}:${Date.now()}`;
    let outcome: { ok: true; data: unknown } | { ok: false; reason: string } = {
      ok: false,
      reason: "The T3 server returned nothing.",
    };
    try {
      for await (const event of deps.connector.execute(
        {
          tool: `mcp__${server.slug}__t3_thread_read`,
          args: {
            threadId: binding.t3ThreadId,
            ...(binding.environmentId ? { environmentId: binding.environmentId } : {}),
            ...(page
              ? {
                  view: "activity",
                  ...(page.item
                    ? {
                        itemId: page.item.id,
                        textOffset: page.item.offset,
                        afterPosition: page.item.position - 1,
                        limit: 1,
                      }
                    : { afterPosition: page.afterPosition, limit: 50 }),
                  maxCharsPerItem: 20_000,
                }
              : {}),
          },
          executionId: operation,
          route: {
            connectorId: "mcp",
            toolName: "t3_thread_read",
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
}

export type T3PollDeps = {
  mayCheckCard?: (bindingId: string) => Promise<boolean>;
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
  if (deps.mayCheckCard && !(await deps.mayCheckCard(bindingId))) return;
  const now = Date.now();
  if (binding.nextCheckAt && binding.nextCheckAt.getTime() > now + 1000) {
    // Woken early, for instance by a replaced job; the row says when the next look is due.
    await deps.jobs
      .enqueue(t3ThreadWatchJob({ bindingId }, binding.nextCheckAt))
      .catch(() => undefined);
    return;
  }
  if (!terminalWakeAwaitingDelivery(binding) || binding.errorCount < T3_MAX_READ_ERRORS) {
    const read = await deps.readThread(binding);
    const observation = read.ok
      ? readT3ThreadObservation({
          source: "read",
          read: read.data,
          ...(binding.workPoolRunId && binding.runId && { workPoolT3RunId: binding.runId }),
        })
      : undefined;
    if (observation && !observesDifferentWorkPoolRun(binding, observation)) {
      await applyT3Observation(deps, bindingId, observation, {
        pushHealthy: deps.pushHealthy?.() ?? false,
        observedBindingAt: binding.updatedAt,
      });
    } else {
      await recordFailedRead(deps, binding, read, now);
    }
  }
  // After the read, so an event it just found replaces one still undelivered instead of racing it.
  await settleT3WakeDelivery(deps, bindingId).catch((error) => {
    getLogger().warn("T3 wake delivery was not settled", {
      bindingId,
      reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  });
}

function terminalWakeAwaitingDelivery(binding: {
  workPoolRunId: string | null;
  terminalRunId: string | null;
  wakeKey: string | null;
}): boolean {
  return Boolean(
    binding.workPoolRunId &&
      binding.terminalRunId &&
      binding.wakeKey === `terminal:${binding.terminalRunId}`,
  );
}

async function recordFailedRead(
  deps: T3PollDeps,
  binding: { id: string; errorCount: number; updatedAt: Date },
  read: { ok: true; data: unknown } | { ok: false; reason: string },
  now: number,
): Promise<void> {
  const bindingId = binding.id;
  const errorCount = Math.min(binding.errorCount + 1, T3_MAX_READ_ERRORS);
  const giveUp = errorCount >= T3_MAX_READ_ERRORS;
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** Math.min(errorCount - 1, 6), MAX_BACKOFF_MS);
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE id = ${bindingId} FOR UPDATE`;
    const current = await tx.t3ThreadBinding.findUnique({ where: { id: bindingId } });
    if (!current?.watching || current.updatedAt.getTime() !== binding.updatedAt.getTime()) return;
    // The recovery scan must still find a terminal wake if the worker exits before settlement.
    const terminalWake = terminalWakeAwaitingDelivery(current);
    const nextCheckAt = !giveUp
      ? new Date(now + delay)
      : terminalWake
        ? new Date(now + T3_WAKE_SETTLE_MS)
        : null;
    const abandon =
      giveUp &&
      current.workPoolRunId &&
      !terminalWake &&
      (current.terminalRunId === null || current.wakeKey);
    const reachable = abandon && (await lockReachableBinding(tx, current));
    await tx.t3ThreadBinding.update({
      where: { id: bindingId },
      data: {
        errorCount,
        watching: nextCheckAt !== null,
        nextCheckAt,
        ...(abandon && NO_DELIVERY),
      },
    });
    return {
      nextCheckAt,
      notice: reachable ? await concludeWorkPoolDelivery(tx, current, "unverified") : undefined,
    };
  });
  if (!committed) return;
  if (committed.notice) {
    await deps.events.notify(committed.notice.threadId, committed.notice.seq).catch(() => {
      getLogger().warn("Work pool poll exhaustion notice deferred to catch-up");
    });
  }
  getLogger().warn(committed.nextCheckAt ? "T3 thread read failed" : "T3 thread watch given up", {
    bindingId,
    errorCount,
    reason: read.ok ? "No current executor observation was available." : read.reason.slice(0, 200),
  });
  if (committed.nextCheckAt) {
    await deps.jobs
      .enqueue(t3ThreadWatchJob({ bindingId }, committed.nextCheckAt))
      .catch(() => undefined);
  }
}

/** Queue a look for every watched thread that is due and has no job waiting. */
export async function reconcileT3ThreadWatches(
  deps: Pick<T3PollDeps, "prisma" | "jobs" | "mayCheckCard">,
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
    if (deps.mayCheckCard && !(await deps.mayCheckCard(binding.id))) continue;
    // The replace key makes this safe when a job is already waiting.
    await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId: binding.id })).catch(() => undefined);
  }
}
