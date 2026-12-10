import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ReconciliationLeadership } from "./job-reconciler.js";
import type { WakeDeliveryTarget } from "./wake-outbox.js";
import { createOutboxWakeRun, lockReachableWakeTarget } from "./wake-outbox.js";
import { publishWorkPoolAssignmentWake } from "./work-pool-assignment-delivery.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolAssignmentReader } from "./work-pool-provider.js";

type AssignmentWakeDeps = {
  config: WorkPoolConfig;
  provider: WorkPoolAssignmentReader;
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  leadership?: ReconciliationLeadership;
};

export async function reconcileWorkPoolAssignments(
  { config, provider, prisma, jobs }: AssignmentWakeDeps,
  signal: AbortSignal,
) {
  if (!config.assignmentWakesEnabled) return;
  const { projectId, assignments } = await provider.listAssignments(
    AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  );
  signal.throwIfAborted();
  if (!assignments.length) return;
  const observedAt = new Date();

  await runAsSystem("queue work pool assignment wakes in the configured space", async () => {
    const { spaceId } = config;
    const bots = await prisma.bot.findMany({
      where: { spaceId, archivedAt: null, space: { deletingAt: null } },
      select: { id: true, userId: true, name: true, thread: { select: { id: true } } },
    });
    const targets = new Map<string, WakeDeliveryTarget | null>();
    for (const bot of bots) {
      const target = bot.thread && {
        spaceId,
        userId: bot.userId,
        botId: bot.id,
        threadId: bot.thread.id,
      };
      // A name shared by multiple active Bots cannot identify an assignee.
      targets.set(bot.name, targets.has(bot.name) ? null : target);
    }

    const logger = getLogger();
    // Avoid starting a transaction for each already-observed assignment on every scan.
    const batchSize = 100;
    for (let offset = 0; offset < assignments.length; offset += batchSize) {
      signal.throwIfAborted();
      const batch = assignments.slice(offset, offset + batchSize);
      const recorded = await prisma.workPoolAssignmentWake.findMany({
        where: { spaceId, projectId, itemId: { in: batch.map(({ itemId }) => itemId) } },
        select: { itemId: true, botId: true },
      });
      const seen = new Set(recorded.map(({ itemId, botId }) => JSON.stringify([itemId, botId])));
      for (const { itemId, owner, url } of batch) {
        signal.throwIfAborted();
        const target = targets.get(owner);
        if (!target || seen.has(JSON.stringify([itemId, target.botId]))) continue;
        const key = { spaceId, projectId, itemId, botId: target.botId };
        let runId: string | undefined;
        try {
          runId = await prisma.$transaction(async (tx) => {
            if (!(await lockReachableWakeTarget(tx, target))) return;
            signal.throwIfAborted();

            const observed = await tx.workPoolAssignmentWake.createMany({
              data: [{ ...key, observedAt }],
              skipDuplicates: true,
            });
            if (observed.count === 0) return;
            const nonce = createHash("sha256")
              .update(JSON.stringify([projectId, itemId, target.botId]))
              .digest("hex");
            const runId = await createOutboxWakeRun(tx, {
              ...target,
              clientNonce: `work-pool-assignment:${nonce}`,
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              prompt: `The work pool lists you as the assignee for this card: ${url}\nCard ID: ${JSON.stringify(itemId)}\nCheck the card's current state and decide whether to take it on.`,
            });
            if (!runId) throw new Error("Assignment wake run already exists without its receipt");
            await tx.workPoolAssignmentWake.update({
              where: { spaceId_projectId_itemId_botId: key },
              data: { runId },
            });
            return runId;
          });
        } catch {
          if (signal.aborted) return;
          logger.warn(
            "Could not queue a work pool assignment wake; the next scan will retry current assignments",
          );
        }
        if (!runId) continue;
        // The queued run is durable. The normal job reconciler republishes it if this process stops
        // or publication fails after commit.
        await publishWorkPoolAssignmentWake(prisma, jobs, runId, { keepExisting: true }).catch(
          () => {
            logger.warn("Could not publish a queued work pool assignment wake", {
              "run.id": runId,
            });
          },
        );
      }
    }
  });
}

export function startWorkPoolAssignmentPolling(deps: AssignmentWakeDeps) {
  if (!deps.config.assignmentWakesEnabled) return;
  const stopping = new AbortController();
  let inFlight: Promise<void> | undefined;
  let skippedTicks = 0;
  const intervalMs = (deps.config.intervalSeconds ?? 300) * 1000;
  const tick = () => {
    if (stopping.signal.aborted) return;
    if (inFlight) {
      skippedTicks++;
      return;
    }
    const startedAt = Date.now();
    inFlight = (async () => {
      if (deps.leadership && !(await deps.leadership.tryAcquire())) return;
      await reconcileWorkPoolAssignments(deps, stopping.signal);
    })()
      .catch(() => {
        if (!stopping.signal.aborted)
          getLogger().warn("Work pool assignment scan failed; will retry");
      })
      .finally(() => {
        const elapsedMs = Date.now() - startedAt;
        if (!stopping.signal.aborted && (skippedTicks > 0 || elapsedMs >= intervalMs)) {
          getLogger().warn("work_pool.assignment_scan_delayed", {
            elapsedMs,
            intervalMs,
            skippedTicks,
          });
        }
        skippedTicks = 0;
        inFlight = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    stopping.abort();
    clearInterval(timer);
    await inFlight;
    await deps.leadership?.release();
  };
}
