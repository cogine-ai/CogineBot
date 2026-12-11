import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { isDatabaseUnavailable, Prisma, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { DatabaseError } from "pg";
import type { ReconciliationLeadership } from "./job-reconciler.js";
import type { WakeDeliveryTarget } from "./wake-outbox.js";
import { createOutboxWakeRun, lockReachableWakeTarget } from "./wake-outbox.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolAssignmentReader } from "./work-pool-provider.js";
import { WorkPoolRequestError } from "./work-pool-provider.js";

type AssignmentWakeDeps = {
  config: WorkPoolConfig;
  provider: WorkPoolAssignmentReader;
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  leadership?: ReconciliationLeadership;
};

const SCAN_FAILURE = "Work pool assignment scan failed; will retry";
type ScanStage = "leadership" | "list_assignments" | "read_bots" | "read_assignment_wakes";
type FailureStage = ScanStage | "scan" | "queue_wake" | "publish_wake";

class AssignmentScanError extends Error {
  constructor(
    readonly stage: ScanStage,
    cause: unknown,
  ) {
    super("Assignment scan step failed", { cause });
  }
}

class OutdatedAssignmentWakeClient extends Error {}

function assignmentFailureFields(stage: FailureStage, error: unknown) {
  if (error instanceof OutdatedAssignmentWakeClient)
    return { stage, errorKind: "outdated_prisma_client" };
  if (error instanceof WorkPoolRequestError)
    return {
      stage,
      errorKind: "work_pool_request",
      reason: error.reason,
      ...(error.status !== undefined && { httpStatus: error.status }),
    };
  const code =
    error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)
      ? error.code
      : error instanceof DatabaseError && /^[0-9A-Z]{5}$/.test(error.code ?? "")
        ? error.code
        : undefined;
  if (
    stage !== "list_assignments" &&
    isDatabaseUnavailable(error, { fromDatabaseConnection: true })
  )
    return { stage, errorKind: "database_unavailable", ...(code && { errorCode: code }) };
  if (code) return { stage, errorKind: "database_error", errorCode: code };
  if (error instanceof DOMException && error.name === "TimeoutError")
    return { stage, errorKind: "timeout" };
  return { stage, errorKind: error instanceof TypeError ? "type_error" : "unexpected" };
}

async function scanStep<T>(stage: ScanStage, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    throw new AssignmentScanError(stage, error);
  }
}

export async function reconcileWorkPoolAssignments(
  { config, provider, prisma, jobs }: AssignmentWakeDeps,
  signal: AbortSignal,
) {
  if (!config.assignmentWakesEnabled) return;
  const { projectId, assignments } = await scanStep("list_assignments", () =>
    provider.listAssignments(AbortSignal.any([signal, AbortSignal.timeout(120_000)])),
  );
  signal.throwIfAborted();
  if (!assignments.length) return;

  await runAsSystem("queue work pool assignment wakes in the configured space", async () => {
    const { spaceId } = config;
    const bots = await scanStep("read_bots", () =>
      prisma.bot.findMany({
        where: { spaceId, archivedAt: null, space: { deletingAt: null } },
        select: { id: true, userId: true, name: true, thread: { select: { id: true } } },
      }),
    );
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
      const recorded = await scanStep("read_assignment_wakes", () => {
        const wakes = prisma.workPoolAssignmentWake;
        if (typeof wakes?.findMany !== "function")
          throw new OutdatedAssignmentWakeClient("Regenerate the Prisma client from this checkout");
        return wakes.findMany({
          where: { spaceId, projectId, itemId: { in: batch.map(({ itemId }) => itemId) } },
          select: { itemId: true, botId: true },
        });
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
              data: [key],
              skipDuplicates: true,
            });
            if (observed.count === 0) return;
            const nonce = createHash("sha256")
              .update(JSON.stringify([projectId, itemId, target.botId]))
              .digest("hex");
            return createOutboxWakeRun(tx, {
              ...target,
              clientNonce: `work-pool-assignment:${nonce}`,
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              prompt: `The work pool lists you as the assignee for this card: ${url}\nCard ID: ${JSON.stringify(itemId)}\nCheck the card's current state and decide whether to take it on.`,
            });
          });
        } catch (error) {
          if (signal.aborted) return;
          logger.warn(
            "Could not queue a work pool assignment wake; the next scan will retry current assignments",
            assignmentFailureFields("queue_wake", error),
          );
        }
        if (!runId) continue;
        // The queued run is durable. The normal job reconciler republishes it if this process stops
        // or publication fails after commit.
        await jobs.enqueue({ ...runContinueJob(runId), keepExisting: true }).catch((error) => {
          if (!signal.aborted)
            logger.warn(
              "Could not publish a queued work pool assignment wake",
              assignmentFailureFields("publish_wake", error),
            );
        });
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
      const leadership = deps.leadership;
      if (leadership && !(await scanStep("leadership", () => leadership.tryAcquire()))) return;
      await reconcileWorkPoolAssignments(deps, stopping.signal);
    })()
      .catch((error: unknown) => {
        if (stopping.signal.aborted) return;
        // Driver and provider errors can contain SQL, identifiers or credentials.
        const fields =
          error instanceof AssignmentScanError
            ? assignmentFailureFields(error.stage, error.cause)
            : assignmentFailureFields("scan", error);
        getLogger().warn(SCAN_FAILURE, fields);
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
