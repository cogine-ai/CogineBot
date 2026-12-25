import { createHash } from "node:crypto";
import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob, runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import { isOneShotRoutineCrons } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  clearEndedRunState,
  createThreadMessageInTransaction,
  formatWorkPoolDecisionsPromptBlock,
  hasActiveWorkPoolObservationGrant,
  isDatabaseUnavailable,
  listActiveWorkPoolDecisions,
  Prisma,
  runAsSystem,
  workPoolItemLink,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { DatabaseError } from "pg";
import type { ReconciliationLeadership } from "./job-reconciler.js";
import { patchRoutineTiming } from "./routine-timing.js";
import type { WakeDeliveryTarget } from "./wake-outbox.js";
import { createOutboxWakeRun, lockReachableWakeTarget } from "./wake-outbox.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import { reconcilePendingVerificationTransitions } from "./work-pool-merge-gate.js";
import {
  isPrivilegedWorkPoolRole,
  parseWorkPoolOwners,
  resolveParallelVerifyRoles,
} from "./work-pool-parallel.js";
import type {
  WorkPoolAssignmentCard,
  WorkPoolAssignmentReader,
  WorkPoolBoardItemState,
} from "./work-pool-provider.js";
import { WorkPoolRequestError } from "./work-pool-provider.js";

export type CommentReconcileCursor = { lastId?: string };

type AssignmentWakeDeps = {
  config: WorkPoolConfig;
  provider: WorkPoolAssignmentReader;
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue"> & Partial<Pick<JobPublisher, "cancel">>;
  events?: Pick<ThreadEvents, "notify">;
  notifications?: NotificationProvider;
  leadership?: ReconciliationLeadership;
  commentReconcileCursor?: CommentReconcileCursor;
};

const SCAN_FAILURE = "Work pool assignment scan failed; will retry";
const LEGACY_ASSIGNMENT_VERSION = "legacy";
const COMMENT_INVALIDATION_GRACE_MS = 2 * 60_000;
const COMMENT_STALE_ALERT_MS = 60 * 60_000;
const COMMENT_VERIFY_TIMEOUT_MS = 10_000;
const COMMENT_RECONCILE_PAGE_SIZE = 200;
const COMMENT_RECONCILE_MAX_SCANNED = 600;
const COMMENT_VERIFY_BUDGET_PER_SCAN = 10;
const COMMENT_STALE_ALERT_BATCH_SIZE = 25;

type ScanStage = "leadership" | "list_assignments" | "read_bots" | "read_assignment_wakes";
type FailureStage =
  | ScanStage
  | "scan"
  | "adopt_legacy_wake"
  | "queue_wake"
  | "publish_wake"
  | "verify_comment"
  | "reconcile_comment_writes"
  | "reconcile_item_states"
  | "reconcile_verification_transitions";

class AssignmentScanError extends Error {
  constructor(
    readonly stage: ScanStage,
    cause: unknown,
  ) {
    super("Assignment scan step failed", { cause });
  }
}

class OutdatedAssignmentWakeClient extends Error {}

function workPoolId(config: WorkPoolConfig) {
  return `${config.organization.toLowerCase()}/${config.projectNumber}`;
}

export function assignmentVersionForCard(
  card: Pick<WorkPoolAssignmentCard, "ownerVersion" | "stageVersion" | "stage">,
  options?: { parallelVerifyStage?: string; stageScoped?: boolean },
): string {
  const stageScoped = Boolean(
    options?.stageScoped ||
      (options?.parallelVerifyStage && card.stage === options.parallelVerifyStage),
  );
  const raw =
    (stageScoped && card.stageVersion?.trim() ? `stage:${card.stageVersion.trim()}` : "") ||
    card.ownerVersion?.trim() ||
    "";
  if (!raw) return LEGACY_ASSIGNMENT_VERSION;
  if (raw === LEGACY_ASSIGNMENT_VERSION || raw.length > 256) {
    return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  }
  return raw;
}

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
    stage !== "verify_comment" &&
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

export async function reconcileStaleWorkPoolCommentWrites(
  {
    config,
    provider,
    prisma,
    events,
    assignments,
    cursorRef,
  }: Pick<AssignmentWakeDeps, "config" | "provider" | "prisma" | "events"> & {
    assignments?: WorkPoolAssignmentCard[];
    cursorRef?: CommentReconcileCursor;
  },
  signal: AbortSignal,
) {
  if (
    typeof prisma.workPoolCommentWrite?.findMany !== "function" ||
    typeof prisma.$queryRaw !== "function" ||
    typeof prisma.$transaction !== "function"
  ) {
    return;
  }

  const logger = getLogger();
  const poolId = workPoolId(config);
  const now = Date.now();
  const cardByItemId = assignments
    ? new Map(assignments.map((card) => [card.itemId, card]))
    : undefined;

  await runAsSystem("reconcile stale work pool comment writes", async () => {
    // 1. Verify-before-invalidate pending writes whose card stage or owner moved on.
    // Advance a persistent cursor by immutable id (`id > lastId`) so undrifted or
    // repeatedly failing older rows can never starve newer pending writes across passes.
    if (provider.verifyComment && cardByItemId) {
      const graceCutoff = new Date(now - COMMENT_INVALIDATION_GRACE_MS);
      let cursorId = cursorRef?.lastId;
      let scanned = 0;
      let verifiedCalls = 0;
      let exhausted = false;

      while (
        scanned < COMMENT_RECONCILE_MAX_SCANNED &&
        verifiedCalls < COMMENT_VERIFY_BUDGET_PER_SCAN
      ) {
        signal.throwIfAborted();
        const candidates = await prisma.workPoolCommentWrite.findMany({
          where: {
            state: "pending",
            poolId,
            spaceId: config.spaceId,
            itemId: { not: null },
            stageVersion: { not: null },
            updatedAt: { lte: graceCutoff },
            ...(cursorId ? { id: { gt: cursorId } } : {}),
          },
          select: {
            id: true,
            runId: true,
            itemId: true,
            subjectId: true,
            marker: true,
            stageVersion: true,
            ownerVersion: true,
            updatedAt: true,
          },
          orderBy: { id: "asc" },
          take: COMMENT_RECONCILE_PAGE_SIZE,
        });
        if (!candidates.length) {
          exhausted = true;
          break;
        }

        let stoppedMidPage = false;
        for (const row of candidates) {
          if (
            scanned >= COMMENT_RECONCILE_MAX_SCANNED ||
            verifiedCalls >= COMMENT_VERIFY_BUDGET_PER_SCAN
          ) {
            stoppedMidPage = true;
            break;
          }
          signal.throwIfAborted();
          scanned += 1;
          cursorId = row.id;
          if (!row.itemId) continue;

          const card = cardByItemId.get(row.itemId);
          let drifted = false;
          if (card) {
            const stageChanged =
              row.stageVersion !== null &&
              card.stageVersion !== undefined &&
              row.stageVersion !== card.stageVersion;
            const ownerChanged =
              card.ownerVersion !== undefined && row.ownerVersion !== card.ownerVersion;
            drifted = stageChanged || ownerChanged;
          } else if (row.ownerVersion !== null) {
            // The card had an owner when the comment was reserved, and is no longer among
            // active open assigned cards (owner cleared, moved to done, closed, or archived).
            drifted = true;
          }
          if (!drifted) continue;

          verifiedCalls += 1;
          let receipt: { url?: string } | undefined;
          try {
            receipt = await provider.verifyComment(
              row.subjectId,
              row.marker,
              AbortSignal.any([signal, AbortSignal.timeout(COMMENT_VERIFY_TIMEOUT_MS)]),
            );
          } catch (error) {
            if (signal.aborted) return;
            logger.warn(
              "Could not verify a stale pending work pool comment write; leaving pending for retry",
              assignmentFailureFields("verify_comment", error),
            );
            continue;
          }

          const settledAt = new Date();
          if (receipt) {
            await prisma.workPoolCommentWrite.updateMany({
              where: { id: row.id, state: "pending" },
              data: { state: "confirmed", invalidatedAt: null, updatedAt: settledAt },
            });
          } else {
            // Match row.updatedAt to avoid an ABA race if a stalled attempt released
            // and a fresh attempt re-claimed this row while verifyComment was in flight.
            const updated = await prisma.workPoolCommentWrite.updateMany({
              where: { id: row.id, state: "pending", updatedAt: row.updatedAt },
              data: { state: "invalidated", invalidatedAt: settledAt, updatedAt: settledAt },
            });
            if (updated.count > 0) {
              logger.warn("work_pool.comment_write_invalidated", {
                commentWriteId: row.id,
                runId: row.runId,
                poolId,
                itemId: row.itemId,
              });
            }
          }
        }

        if (!stoppedMidPage && candidates.length < COMMENT_RECONCILE_PAGE_SIZE) {
          exhausted = true;
          break;
        }
      }

      if (cursorRef) {
        cursorRef.lastId = exhausted ? undefined : cursorId;
      }
    }

    // 2. Atomically claim pending writes older than 1 hour AND persist their durable
    // owner thread notice in the same transaction (one row per tx with FOR UPDATE SKIP LOCKED)
    // so a transient failure or worker crash rolls back the claim and keeps delivery retryable
    // without risking duplicates or multi-thread lock deadlocks.
    const staleCutoff = new Date(now - COMMENT_STALE_ALERT_MS);
    const notifiedAt = new Date(now);
    for (let index = 0; index < COMMENT_STALE_ALERT_BATCH_SIZE; index += 1) {
      signal.throwIfAborted();
      let outcome:
        | {
            row: {
              id: string;
              runId: string;
              poolId: string | null;
              itemId: string | null;
              updatedAt: Date;
            };
            notice?: { threadId: string; seq: number };
          }
        | undefined;
      try {
        outcome = await prisma.$transaction(async (tx) => {
          const [row] = await tx.$queryRaw<
            {
              id: string;
              runId: string;
              poolId: string | null;
              itemId: string | null;
              updatedAt: Date;
            }[]
          >`
            UPDATE "public"."work_pool_comment_writes"
            SET "staleNotifiedAt" = ${notifiedAt}
            WHERE "id" IN (
              SELECT "id"
              FROM "public"."work_pool_comment_writes"
              WHERE "state" = 'pending'
                AND "staleNotifiedAt" IS NULL
                AND "updatedAt" <= ${staleCutoff}
                AND "spaceId" = ${config.spaceId}
                AND ("poolId" = ${poolId} OR "poolId" IS NULL)
              ORDER BY "updatedAt" ASC
              LIMIT 1
              FOR UPDATE SKIP LOCKED
            )
              AND "state" = 'pending'
              AND "staleNotifiedAt" IS NULL
            RETURNING "id", "runId", "poolId", "itemId", "updatedAt"
          `;
          if (!row) return undefined;
          if (!events) return { row };

          const run = await tx.run.findFirst({
            where: {
              id: row.runId,
              spaceId: config.spaceId,
              bot: { archivedAt: null },
              space: { deletingAt: null },
            },
            select: { botId: true, threadId: true, workPoolItemUrl: true },
          });
          if (!run) return { row };
          const safeUrl = run.workPoolItemUrl ? workPoolItemLink(run.workPoolItemUrl) : null;
          const target = safeUrl ? ` (${safeUrl})` : "";
          const blocks = [
            {
              kind: "meta" as const,
              text: `A work pool comment write has remained unconfirmed for over 1 hour${target}. Please check GitHub to confirm whether the comment landed.`,
            },
          ];
          const message = await createThreadMessageInTransaction(tx, {
            threadId: run.threadId,
            botId: run.botId,
            role: "system",
            markUnread: true,
            blocks,
          });
          const event = await appendEventInTransaction(tx, {
            spaceId: config.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            type: "thread.message.created",
            payload: {
              messageId: message.id,
              messageSeq: message.seq,
              role: "system",
              blocks,
            },
          });
          return { row, notice: { threadId: run.threadId, seq: event.seq } };
        });
      } catch (error) {
        if (signal.aborted) return;
        logger.warn(
          "Could not commit stale work pool comment write alert; will retry",
          assignmentFailureFields("reconcile_comment_writes", error),
        );
        break;
      }
      if (!outcome) break;
      logger.warn("work_pool.comment_write_stale", {
        commentWriteId: outcome.row.id,
        runId: outcome.row.runId,
        poolId: outcome.row.poolId ?? poolId,
        itemId: outcome.row.itemId,
        ageMs: Math.max(0, now - outcome.row.updatedAt.getTime()),
      });
      if (outcome.notice && events) {
        await events.notify(outcome.notice.threadId, outcome.notice.seq).catch(() => undefined);
      }
    }
  });
}

export async function reconcileWorkPoolItemStates(
  {
    config,
    prisma,
    jobs,
    itemStates,
  }: Pick<AssignmentWakeDeps, "config" | "prisma" | "jobs"> & {
    itemStates?: WorkPoolBoardItemState[];
  },
  signal: AbortSignal,
) {
  if (!itemStates?.length || typeof prisma.workPoolItemState?.findMany !== "function") return;
  const logger = getLogger();
  const poolId = workPoolId(config);
  const { spaceId } = config;
  const now = new Date();
  const parallelRoles = resolveParallelVerifyRoles(config);

  await runAsSystem("reconcile mirrored work pool item states and done auto-stop", async () => {
    const batchSize = 100;
    for (let offset = 0; offset < itemStates.length; offset += batchSize) {
      signal.throwIfAborted();
      const batch = itemStates.slice(offset, offset + batchSize);

      for (const item of batch) {
        signal.throwIfAborted();
        const parsedDevOwners =
          item.stage === config.stages.development && item.owner?.trim()
            ? parseWorkPoolOwners(item.owner, new Set())
            : [];
        const singleDevOwner =
          parsedDevOwners.length === 1 &&
          parsedDevOwners[0] !== parallelRoles?.review &&
          parsedDevOwners[0] !== parallelRoles?.testing
            ? parsedDevOwners[0]
            : undefined;
        await prisma.workPoolItemState.upsert({
          where: {
            spaceId_poolId_itemId: {
              spaceId,
              poolId,
              itemId: item.itemId,
            },
          },
          create: {
            spaceId,
            poolId,
            itemId: item.itemId,
            stage: item.stage,
            stageVersion: item.stageVersion ?? null,
            owner: item.owner,
            ownerVersion: item.ownerVersion ?? null,
            ...(singleDevOwner ? { lastDevelopmentOwner: singleDevOwner } : {}),
            isTerminal: item.isTerminal,
            reopenId: item.reopenId ?? null,
            syncedAt: now,
          },
          update: {
            stage: item.stage,
            stageVersion: item.stageVersion ?? null,
            owner: item.owner,
            ownerVersion: item.ownerVersion ?? null,
            ...(singleDevOwner ? { lastDevelopmentOwner: singleDevOwner } : {}),
            isTerminal: item.isTerminal,
            ...(item.reopenId !== undefined ? { reopenId: item.reopenId } : {}),
            syncedAt: now,
          },
        });

        if (item.isTerminal) {
          // 1. Auto-pause bound active routines (and clean up queued runs for routines already
          // paused by Layer 2 terminal guards) unless an active owner observation grant exists.
          const routines = await prisma.routine.findMany({
            where: {
              spaceId,
              workPoolPoolId: poolId,
              workPoolItemId: item.itemId,
              OR: [{ active: true }, { workPoolAutoPausedAt: { not: null } }],
            },
            select: { id: true, active: true, workPoolObservationGrant: true },
          });
          for (const routine of routines) {
            if (hasActiveWorkPoolObservationGrant(routine.workPoolObservationGrant, now)) continue;
            const cleaned = await prisma.$transaction(async (tx) => {
              let pausedNow = false;
              if (routine.active) {
                const res = await tx.routine.updateMany({
                  where: { id: routine.id, active: true },
                  data: {
                    active: false,
                    nextRunAt: null,
                    latestRunId: null,
                    autoCompletedRunId: null,
                    workPoolAutoPausedAt: now,
                  },
                });
                pausedNow = res.count > 0;
              }
              const queued = await tx.run.updateManyAndReturn({
                where: { spaceId, routineId: routine.id, status: "queued" },
                data: {
                  status: "cancelled",
                  error: "work_pool_done",
                  completedAt: now,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                },
                select: { id: true, taskId: true, spaceId: true, userId: true },
              });
              if (queued.length) {
                await clearEndedRunState(tx, queued);
                await tx.task.updateMany({
                  where: { id: { in: queued.map((run) => run.taskId) } },
                  data: { status: "cancelled" },
                });
              }
              const clearedRetries = await tx.run.updateMany({
                where: {
                  spaceId,
                  routineId: routine.id,
                  status: "failed",
                  routineRetryAt: { not: null },
                },
                data: { routineRetryAt: null },
              });
              return { pausedNow, hadStragglers: queued.length > 0 || clearedRetries.count > 0 };
            });
            if (cleaned.pausedNow || cleaned.hadStragglers) {
              await jobs.cancel?.(routineJobKey(routine.id)).catch(() => undefined);
              if (cleaned.pausedNow) {
                logger.info("work_pool.routine_auto_paused", {
                  routineId: routine.id,
                  poolId,
                  itemId: item.itemId,
                });
              }
            }
          }

          // 2. Auto-close bound open holdings (canonical status: "done") unless an active owner grant exists.
          const holdings = await prisma.scratchpadItem.findMany({
            where: {
              spaceId,
              workPoolPoolId: poolId,
              workPoolItemId: item.itemId,
              status: "open",
            },
            select: { id: true, workPoolObservationGrant: true },
          });
          for (const holding of holdings) {
            if (hasActiveWorkPoolObservationGrant(holding.workPoolObservationGrant, now)) continue;
            const closed = await prisma.$transaction(async (tx) => {
              const res = await tx.scratchpadItem.updateMany({
                where: { id: holding.id, status: "open" },
                data: {
                  status: "done",
                  closedOutcome: "work_pool_done",
                  nextWakeAt: null,
                  wakeKey: null,
                  wakeRunId: null,
                  wakeAttempts: 0,
                  handoffWakePrompt: null,
                  missedPlans: 0,
                  attentionAt: null,
                  workPoolAutoClosedAt: now,
                },
              });
              if (res.count === 0) return false;
              const queued = await tx.run.updateManyAndReturn({
                where: { spaceId, holdingId: holding.id, status: "queued" },
                data: {
                  status: "cancelled",
                  error: "work_pool_done",
                  completedAt: now,
                  leaseOwner: null,
                  leaseExpiresAt: null,
                },
                select: { id: true, taskId: true, spaceId: true, userId: true },
              });
              if (queued.length) {
                await clearEndedRunState(tx, queued);
                await tx.task.updateMany({
                  where: { id: { in: queued.map((run) => run.taskId) } },
                  data: { status: "cancelled" },
                });
              }
              return true;
            });
            if (closed) {
              logger.info("work_pool.holding_auto_closed", {
                holdingId: holding.id,
                poolId,
                itemId: item.itemId,
              });
            }
          }
          continue;
        }

        // Level-triggered reopen: whenever an item is non-terminal, resume ONLY routines/holdings
        // still marked as auto-stopped by work-pool done (manual edits clear these timestamps).
        // Resume ONLY routines auto-paused by work-pool done (never manually paused ones).
        const autoPausedRoutines = await prisma.routine.findMany({
          where: {
            spaceId,
            workPoolPoolId: poolId,
            workPoolItemId: item.itemId,
            active: false,
            workPoolAutoPausedAt: { not: null },
            bot: { archivedAt: null },
          },
          select: {
            id: true,
            crons: true,
            timezone: true,
            active: true,
            nextRunAt: true,
            startAt: true,
            intervalBased: true,
            intervalAnchorAt: true,
            failurePausedAt: true,
            autoCompletedRunId: true,
          },
        });
        for (const routine of autoPausedRoutines) {
          if (isOneShotRoutineCrons(routine.crons)) continue;
          let timing: ReturnType<typeof patchRoutineTiming>;
          try {
            timing = patchRoutineTiming(routine, { active: true }, now);
          } catch {
            continue;
          }
          if (routine.crons.length > 0 && !timing.data.nextRunAt) continue;
          const resumed = await prisma.routine.updateMany({
            where: { id: routine.id, active: false, workPoolAutoPausedAt: { not: null } },
            data: {
              active: true,
              nextRunAt: timing.data.nextRunAt,
              startAt: timing.data.startAt,
              intervalAnchorAt: timing.data.intervalAnchorAt,
              workPoolAutoPausedAt: null,
            },
          });
          if (resumed.count > 0) {
            if (timing.data.nextRunAt) {
              await jobs
                .enqueue(routineWakeupJob(routine.id, timing.data.nextRunAt))
                .catch(() => undefined);
            }
            logger.info("work_pool.routine_auto_resumed", {
              routineId: routine.id,
              poolId,
              itemId: item.itemId,
            });
          }
        }

        // Reopen ONLY holdings auto-closed by work-pool done (never manually closed ones).
        const autoClosedHoldings = await prisma.scratchpadItem.findMany({
          where: {
            spaceId,
            workPoolPoolId: poolId,
            workPoolItemId: item.itemId,
            status: "done",
            closedOutcome: "work_pool_done",
            workPoolAutoClosedAt: { not: null },
            bot: { archivedAt: null },
          },
          select: { id: true },
        });
        for (const holding of autoClosedHoldings) {
          const reopenedRow = await prisma.scratchpadItem.updateMany({
            where: {
              id: holding.id,
              status: "done",
              closedOutcome: "work_pool_done",
              workPoolAutoClosedAt: { not: null },
            },
            data: {
              status: "open",
              closedOutcome: null,
              nextWakeAt: now,
              workPoolAutoClosedAt: null,
            },
          });
          if (reopenedRow.count > 0) {
            logger.info("work_pool.holding_auto_reopened", {
              holdingId: holding.id,
              poolId,
              itemId: item.itemId,
            });
          }
        }
      }
    }
  });
}

export async function reconcileWorkPoolAssignments(
  {
    config,
    provider,
    prisma,
    jobs,
    events,
    notifications,
    commentReconcileCursor,
  }: AssignmentWakeDeps,
  signal: AbortSignal,
) {
  const poolId = workPoolId(config);
  const logger = getLogger();

  // When assignment wakes are not enabled, avoid scanning GitHub unless there is
  // actually a pending comment write, bound follow-up, or verification transition to reconcile.
  if (!config.assignmentWakesEnabled) {
    const canCheckComments = typeof prisma.workPoolCommentWrite?.findFirst === "function";
    const canCheckRoutines = typeof prisma.routine?.findFirst === "function";
    const canCheckHoldings = typeof prisma.scratchpadItem?.findFirst === "function";
    const canCheckRounds = typeof prisma.workPoolVerificationRound?.findFirst === "function";
    if (!canCheckComments && !canCheckRoutines && !canCheckHoldings && !canCheckRounds) return;
    let workNeeded: {
      hasPending: boolean;
      hasDriftCandidate: boolean;
      hasBoundFollowUps: boolean;
      hasPendingTransitions: boolean;
    };
    try {
      workNeeded = await runAsSystem("check pending work pool maintenance work", async () => {
        const anyPending = canCheckComments
          ? await prisma.workPoolCommentWrite.findFirst({
              where: {
                state: "pending",
                spaceId: config.spaceId,
                OR: [{ poolId }, { poolId: null }],
              },
              select: { id: true },
            })
          : null;
        let hasDriftCandidate = false;
        if (anyPending && canCheckComments && provider.verifyComment) {
          const graceCutoff = new Date(Date.now() - COMMENT_INVALIDATION_GRACE_MS);
          const driftCandidate = await prisma.workPoolCommentWrite.findFirst({
            where: {
              state: "pending",
              poolId,
              spaceId: config.spaceId,
              itemId: { not: null },
              stageVersion: { not: null },
              updatedAt: { lte: graceCutoff },
            },
            select: { id: true },
          });
          hasDriftCandidate = Boolean(driftCandidate);
        }
        const boundRoutine = canCheckRoutines
          ? await prisma.routine.findFirst({
              where: {
                spaceId: config.spaceId,
                workPoolPoolId: poolId,
                workPoolItemId: { not: null },
                OR: [{ active: true }, { workPoolAutoPausedAt: { not: null } }],
              },
              select: { id: true },
            })
          : null;
        const boundHolding =
          !boundRoutine && canCheckHoldings
            ? await prisma.scratchpadItem.findFirst({
                where: {
                  spaceId: config.spaceId,
                  workPoolPoolId: poolId,
                  workPoolItemId: { not: null },
                  OR: [{ status: "open" }, { workPoolAutoClosedAt: { not: null } }],
                },
                select: { id: true },
              })
            : null;
        const pendingTransition = canCheckRounds
          ? await prisma.workPoolVerificationRound.findFirst({
              where: {
                spaceId: config.spaceId,
                poolId,
                transitionStatus: { in: ["pending", "comment_posted", "stage_updated"] },
              },
              select: { id: true },
            })
          : null;
        return {
          hasPending: Boolean(anyPending),
          hasDriftCandidate,
          hasBoundFollowUps: Boolean(boundRoutine || boundHolding),
          hasPendingTransitions: Boolean(pendingTransition),
        };
      });
    } catch (error) {
      if (!signal.aborted) {
        logger.warn(
          "Work pool maintenance check failed; will retry",
          assignmentFailureFields("reconcile_comment_writes", error),
        );
      }
      return;
    }
    if (
      !workNeeded.hasPending &&
      !workNeeded.hasBoundFollowUps &&
      !workNeeded.hasPendingTransitions
    ) {
      return;
    }
    let assignments: WorkPoolAssignmentCard[] | undefined;
    let itemStates: WorkPoolBoardItemState[] | undefined;
    if (workNeeded.hasDriftCandidate || workNeeded.hasBoundFollowUps) {
      try {
        const snapshot = await provider.listAssignments(
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        assignments = snapshot.assignments;
        itemStates = snapshot.itemStates;
      } catch (error) {
        if (signal.aborted) return;
        logger.warn(
          "Could not scan board assignments for work pool maintenance; continuing stale alerts",
          assignmentFailureFields("list_assignments", error),
        );
      }
    }
    signal.throwIfAborted();
    if (itemStates?.length) {
      try {
        await reconcileWorkPoolItemStates({ config, prisma, jobs, itemStates }, signal);
      } catch (error) {
        if (!signal.aborted) {
          logger.warn(
            "Work pool item state reconciliation failed; will retry",
            assignmentFailureFields("reconcile_item_states", error),
          );
        }
      }
    }
    if (workNeeded.hasPending) {
      try {
        await reconcileStaleWorkPoolCommentWrites(
          { config, provider, prisma, events, assignments, cursorRef: commentReconcileCursor },
          signal,
        );
      } catch (error) {
        if (!signal.aborted) {
          logger.warn(
            "Work pool stale comment reconciliation failed; will retry",
            assignmentFailureFields("reconcile_comment_writes", error),
          );
        }
      }
    }
    if (workNeeded.hasPendingTransitions) {
      try {
        await reconcilePendingVerificationTransitions(
          { config, provider, prisma, events, notifications },
          signal,
        );
      } catch (error) {
        if (!signal.aborted) {
          logger.warn(
            "Work pool verification transition reconciliation failed; will retry",
            assignmentFailureFields("reconcile_verification_transitions", error),
          );
        }
      }
    }
    return;
  }

  let projectId: string;
  let assignments: WorkPoolAssignmentCard[];
  let itemStates: WorkPoolBoardItemState[] | undefined;
  try {
    const snapshot = await scanStep("list_assignments", () =>
      provider.listAssignments(AbortSignal.any([signal, AbortSignal.timeout(120_000)])),
    );
    projectId = snapshot.projectId;
    assignments = snapshot.assignments;
    itemStates = snapshot.itemStates;
  } catch (error) {
    // Keep >1h stale comment alerts firing even when GitHub assignment scans fail.
    if (!signal.aborted) {
      await reconcileStaleWorkPoolCommentWrites(
        { config, provider, prisma, events, cursorRef: commentReconcileCursor },
        signal,
      ).catch((reconcileError) => {
        if (!signal.aborted) {
          logger.warn(
            "Work pool stale comment reconciliation failed; will retry",
            assignmentFailureFields("reconcile_comment_writes", reconcileError),
          );
        }
      });
    }
    throw error;
  }
  signal.throwIfAborted();

  // Reconcile mirrored item states BEFORE queuing assignment wakes so newly reopened
  // cards update WorkPoolItemState.isTerminal=false before any wake run launches.
  if (itemStates?.length) {
    try {
      await reconcileWorkPoolItemStates({ config, prisma, jobs, itemStates }, signal);
    } catch (error) {
      if (!signal.aborted) {
        logger.warn(
          "Work pool item state reconciliation failed; will retry",
          assignmentFailureFields("reconcile_item_states", error),
        );
      }
    }
  }

  if (assignments.length) {
    await runAsSystem("queue work pool assignment wakes in the configured space", async () => {
      const { spaceId } = config;
      const bots = await scanStep("read_bots", () =>
        prisma.bot.findMany({
          where: { spaceId, archivedAt: null, space: { deletingAt: null } },
          select: { id: true, userId: true, name: true, thread: { select: { id: true } } },
        }),
      );
      const targets = new Map<string, WakeDeliveryTarget | null>();
      const targetsById = new Map<string, WakeDeliveryTarget>();
      const privilegedUserIds = new Set<string>();
      if (
        config.stages.parallelVerify &&
        !config.parallelVerifyRoleBotIds &&
        typeof prisma.spaceMember?.findMany === "function"
      ) {
        const memberships = await prisma.spaceMember.findMany({
          where: { spaceId },
          select: { userId: true, role: true, member: { select: { role: true } } },
        });
        for (const m of memberships) {
          if (isPrivilegedWorkPoolRole(m.role) || isPrivilegedWorkPoolRole(m.member.role)) {
            privilegedUserIds.add(m.userId);
          }
        }
      }
      for (const bot of bots) {
        const target = bot.thread && {
          spaceId,
          userId: bot.userId,
          botId: bot.id,
          threadId: bot.thread.id,
        };
        if (target) targetsById.set(bot.id, target);
        // A name shared by multiple active Bots cannot identify an assignee.
        targets.set(bot.name, targets.has(bot.name) ? null : target);
      }
      const knownBotNames = new Set(targets.keys());
      const parallelRoles = resolveParallelVerifyRoles(config);
      const parallelRoleBotIds = config.parallelVerifyRoleBotIds;

      // Avoid starting a transaction for each already-observed assignment on every scan.
      const batchSize = 100;
      for (let offset = 0; offset < assignments.length; offset += batchSize) {
        signal.throwIfAborted();
        const batch = assignments.slice(offset, offset + batchSize);
        const recorded = await scanStep("read_assignment_wakes", () => {
          const wakes = prisma.workPoolAssignmentWake;
          if (typeof wakes?.findMany !== "function")
            throw new OutdatedAssignmentWakeClient(
              "Regenerate the Prisma client from this checkout",
            );
          return wakes.findMany({
            where: { spaceId, projectId, itemId: { in: batch.map(({ itemId }) => itemId) } },
            select: { itemId: true, botId: true, assignmentVersion: true, stageVersion: true },
          });
        });

        const recordedByPair = new Map<string, Set<string>>();
        const recordedStagesByPair = new Map<string, Set<string>>();
        const itemHasNonLegacy = new Set<string>();
        for (const row of recorded) {
          const pairKey = JSON.stringify([row.itemId, row.botId]);
          let versions = recordedByPair.get(pairKey);
          if (!versions) {
            versions = new Set();
            recordedByPair.set(pairKey, versions);
          }
          versions.add(row.assignmentVersion);
          if (row.stageVersion) {
            let stages = recordedStagesByPair.get(pairKey);
            if (!stages) {
              stages = new Set();
              recordedStagesByPair.set(pairKey, stages);
            }
            stages.add(row.stageVersion);
          }
          if (row.assignmentVersion !== LEGACY_ASSIGNMENT_VERSION) {
            itemHasNonLegacy.add(row.itemId);
          }
        }

        for (const card of batch) {
          const { itemId, owner, url } = card;
          signal.throwIfAborted();
          const inParallelVerify = Boolean(
            config.stages.parallelVerify && card.stage === config.stages.parallelVerify,
          );
          const resolvedTargets: WakeDeliveryTarget[] = [];
          const seenTargetBots = new Set<string>();
          if (inParallelVerify && parallelRoleBotIds) {
            for (const botId of [parallelRoleBotIds.review, parallelRoleBotIds.testing]) {
              const candidate = targetsById.get(botId);
              if (!candidate || seenTargetBots.has(candidate.botId)) continue;
              seenTargetBots.add(candidate.botId);
              resolvedTargets.push(candidate);
            }
          } else {
            const candidateNames =
              inParallelVerify && parallelRoles
                ? new Set<string>([parallelRoles.review, parallelRoles.testing])
                : new Set<string>(parseWorkPoolOwners(owner, knownBotNames));
            for (const botName of candidateNames) {
              const candidate = targets.get(botName);
              if (!candidate || seenTargetBots.has(candidate.botId)) continue;
              if (inParallelVerify && !privilegedUserIds.has(candidate.userId)) continue;
              seenTargetBots.add(candidate.botId);
              resolvedTargets.push(candidate);
            }
          }
          if (!resolvedTargets.length) continue;

          const isMultiTarget = resolvedTargets.length > 1 || inParallelVerify;
          const inVerifyStage = Boolean(
            inParallelVerify ||
              (card.stage &&
                (card.stage === config.stages.review || card.stage === config.stages.testing)),
          );
          const assignmentVersion = assignmentVersionForCard(card, {
            parallelVerifyStage: config.stages.parallelVerify,
            stageScoped: inParallelVerify || (isMultiTarget && inVerifyStage),
          });

          for (const target of resolvedTargets) {
            signal.throwIfAborted();
            const pairKey = JSON.stringify([itemId, target.botId]);
            const versions = recordedByPair.get(pairKey);
            if (versions?.has(assignmentVersion)) continue;

            // Multi-owner expansion guard: when expanding "Review" -> "Review, Testing"
            // on the same stageVersion, do NOT double-wake the Bot already woken on that stageVersion.
            if (
              isMultiTarget &&
              card.stageVersion &&
              recordedStagesByPair.get(pairKey)?.has(card.stageVersion)
            ) {
              continue;
            }

            // Zero-storm upgrade path: atomically adopt a pre-upgrade "legacy" baseline row
            // in-place ONLY while no non-legacy handoff exists for this card in the DB.
            if (
              assignmentVersion !== LEGACY_ASSIGNMENT_VERSION &&
              versions?.has(LEGACY_ASSIGNMENT_VERSION) &&
              !itemHasNonLegacy.has(itemId)
            ) {
              let adopted = false;
              try {
                const updatedCount = await prisma.$executeRaw`
                  UPDATE "public"."work_pool_assignment_wakes"
                  SET "assignmentVersion" = ${assignmentVersion},
                      "stageVersion" = ${card.stageVersion ?? null}
                  WHERE "spaceId" = ${spaceId}
                    AND "projectId" = ${projectId}
                    AND "itemId" = ${itemId}
                    AND "botId" = ${target.botId}
                    AND "assignmentVersion" = ${LEGACY_ASSIGNMENT_VERSION}
                    AND NOT EXISTS (
                      SELECT 1
                      FROM "public"."work_pool_assignment_wakes" AS w2
                      WHERE w2."spaceId" = ${spaceId}
                        AND w2."projectId" = ${projectId}
                        AND w2."itemId" = ${itemId}
                        AND w2."assignmentVersion" <> ${LEGACY_ASSIGNMENT_VERSION}
                    )
                `;
                if (updatedCount > 0) {
                  adopted = true;
                } else {
                  const alreadyExists = await prisma.workPoolAssignmentWake.findUnique({
                    where: {
                      spaceId_projectId_itemId_botId_assignmentVersion: {
                        spaceId,
                        projectId,
                        itemId,
                        botId: target.botId,
                        assignmentVersion,
                      },
                    },
                    select: { assignmentVersion: true },
                  });
                  adopted = Boolean(alreadyExists);
                }
              } catch (error) {
                if (signal.aborted) return;
                if (
                  error instanceof Prisma.PrismaClientKnownRequestError &&
                  error.code === "P2002"
                ) {
                  adopted = true;
                } else {
                  logger.warn(
                    "Could not adopt legacy work pool assignment wake baseline; will retry",
                    assignmentFailureFields("adopt_legacy_wake", error),
                  );
                  continue;
                }
              }
              if (adopted) {
                versions.delete(LEGACY_ASSIGNMENT_VERSION);
                versions.add(assignmentVersion);
                itemHasNonLegacy.add(itemId);
                continue;
              }
              // Another scan recorded a non-legacy handoff for this item concurrently;
              // fall through and queue a fresh wake for this version.
              itemHasNonLegacy.add(itemId);
            }

            const key = {
              spaceId,
              projectId,
              itemId,
              botId: target.botId,
              assignmentVersion,
              stageVersion: card.stageVersion ?? null,
            };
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
                const nonceInput =
                  assignmentVersion === LEGACY_ASSIGNMENT_VERSION
                    ? [projectId, itemId, target.botId]
                    : [projectId, itemId, target.botId, assignmentVersion];
                const nonce = createHash("sha256").update(JSON.stringify(nonceInput)).digest("hex");
                const decisions = await listActiveWorkPoolDecisions(tx, {
                  spaceId,
                  poolId,
                  itemId,
                  limit: 12,
                });
                const decisionsBlock = formatWorkPoolDecisionsPromptBlock(decisions);
                const parallelHint = inParallelVerify
                  ? "\nNote: This card is in the parallel verification stage. You are responsible for independent verification regardless of the card's owner text field. Call work_pool_read to inspect the card and linkedPullRequest.headSha, then submit your independent verdict via work_pool_submit_verdict rather than moving the board stage manually."
                  : isMultiTarget
                    ? "\nNote: Multiple roles are assigned in parallel on this card. Call work_pool_read to inspect the card and linkedPullRequest.headSha, then submit your independent verdict via work_pool_submit_verdict rather than moving the board stage manually."
                    : "";
                return createOutboxWakeRun(tx, {
                  ...target,
                  clientNonce: `work-pool-assignment:${nonce}`,
                  trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
                  workPoolPoolId: poolId,
                  workPoolItemId: itemId,
                  prompt: `The work pool lists you as the assignee for this card: ${url}\nCard ID: ${JSON.stringify(itemId)}\nCheck the card's current state and decide whether to take it on.${parallelHint}${decisionsBlock}`,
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
            if (!versions) {
              recordedByPair.set(pairKey, new Set([assignmentVersion]));
            } else {
              versions.add(assignmentVersion);
            }
            if (card.stageVersion) {
              let stages = recordedStagesByPair.get(pairKey);
              if (!stages) {
                stages = new Set();
                recordedStagesByPair.set(pairKey, stages);
              }
              stages.add(card.stageVersion);
            }
            if (assignmentVersion !== LEGACY_ASSIGNMENT_VERSION) {
              itemHasNonLegacy.add(itemId);
            }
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
      }
    });
  }

  try {
    await reconcilePendingVerificationTransitions(
      { config, provider, prisma, jobs, events, notifications, projectId, assignments },
      signal,
    );
  } catch (error) {
    if (!signal.aborted) {
      logger.warn(
        "Work pool verification transition reconciliation failed; will retry",
        assignmentFailureFields("reconcile_verification_transitions", error),
      );
    }
  }

  try {
    await reconcileStaleWorkPoolCommentWrites(
      { config, provider, prisma, events, assignments, cursorRef: commentReconcileCursor },
      signal,
    );
  } catch (error) {
    if (!signal.aborted) {
      logger.warn(
        "Work pool stale comment reconciliation failed; will retry",
        assignmentFailureFields("reconcile_comment_writes", error),
      );
    }
  }
}

export function startWorkPoolAssignmentPolling(deps: AssignmentWakeDeps) {
  const stopping = new AbortController();
  const commentReconcileCursor: CommentReconcileCursor = deps.commentReconcileCursor ?? {};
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
      await reconcileWorkPoolAssignments({ ...deps, commentReconcileCursor }, stopping.signal);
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
