import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  formatWorkPoolDecisionsPromptBlock,
  isDatabaseUnavailable,
  listActiveWorkPoolDecisions,
  Prisma,
  runAsSystem,
  workPoolItemLink,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { DatabaseError } from "pg";
import type { ReconciliationLeadership } from "./job-reconciler.js";
import type { WakeDeliveryTarget } from "./wake-outbox.js";
import { createOutboxWakeRun, lockReachableWakeTarget } from "./wake-outbox.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolAssignmentCard, WorkPoolAssignmentReader } from "./work-pool-provider.js";
import { WorkPoolRequestError } from "./work-pool-provider.js";

export type CommentReconcileCursor = { lastId?: string };

type AssignmentWakeDeps = {
  config: WorkPoolConfig;
  provider: WorkPoolAssignmentReader;
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  events?: Pick<ThreadEvents, "notify">;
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
  | "reconcile_comment_writes";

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
  card: Pick<WorkPoolAssignmentCard, "ownerVersion">,
): string {
  const raw = card.ownerVersion?.trim();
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

export async function reconcileWorkPoolAssignments(
  { config, provider, prisma, jobs, events, commentReconcileCursor }: AssignmentWakeDeps,
  signal: AbortSignal,
) {
  const poolId = workPoolId(config);
  const logger = getLogger();

  // When assignment wakes are not enabled, avoid scanning GitHub unless there is
  // actually a pending comment write that needs drift verification or >1h alerting.
  if (!config.assignmentWakesEnabled) {
    if (typeof prisma.workPoolCommentWrite?.findFirst !== "function") return;
    let pendingState: { hasPending: boolean; hasDriftCandidate: boolean };
    try {
      pendingState = await runAsSystem("check pending work pool comment writes", async () => {
        const anyPending = await prisma.workPoolCommentWrite.findFirst({
          where: {
            state: "pending",
            spaceId: config.spaceId,
            OR: [{ poolId }, { poolId: null }],
          },
          select: { id: true },
        });
        if (!anyPending) return { hasPending: false, hasDriftCandidate: false };
        if (!provider.verifyComment) return { hasPending: true, hasDriftCandidate: false };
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
        return { hasPending: true, hasDriftCandidate: Boolean(driftCandidate) };
      });
    } catch (error) {
      if (!signal.aborted) {
        logger.warn(
          "Work pool stale comment reconciliation failed; will retry",
          assignmentFailureFields("reconcile_comment_writes", error),
        );
      }
      return;
    }
    if (!pendingState.hasPending) return;
    let assignments: WorkPoolAssignmentCard[] | undefined;
    if (pendingState.hasDriftCandidate) {
      try {
        const snapshot = await provider.listAssignments(
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        assignments = snapshot.assignments;
      } catch (error) {
        if (signal.aborted) return;
        logger.warn(
          "Could not scan board assignments for pending comment drift; continuing stale alerts",
          assignmentFailureFields("list_assignments", error),
        );
      }
    }
    signal.throwIfAborted();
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
    return;
  }

  let projectId: string;
  let assignments: WorkPoolAssignmentCard[];
  try {
    const snapshot = await scanStep("list_assignments", () =>
      provider.listAssignments(AbortSignal.any([signal, AbortSignal.timeout(120_000)])),
    );
    projectId = snapshot.projectId;
    assignments = snapshot.assignments;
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
            select: { itemId: true, botId: true, assignmentVersion: true },
          });
        });

        const recordedByPair = new Map<string, Set<string>>();
        const itemHasNonLegacy = new Set<string>();
        for (const row of recorded) {
          const pairKey = JSON.stringify([row.itemId, row.botId]);
          let versions = recordedByPair.get(pairKey);
          if (!versions) {
            versions = new Set();
            recordedByPair.set(pairKey, versions);
          }
          versions.add(row.assignmentVersion);
          if (row.assignmentVersion !== LEGACY_ASSIGNMENT_VERSION) {
            itemHasNonLegacy.add(row.itemId);
          }
        }

        for (const card of batch) {
          const { itemId, owner, url } = card;
          signal.throwIfAborted();
          const target = targets.get(owner);
          if (!target) continue;

          const assignmentVersion = assignmentVersionForCard(card);
          const pairKey = JSON.stringify([itemId, target.botId]);
          const versions = recordedByPair.get(pairKey);
          if (versions?.has(assignmentVersion)) continue;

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
                SET "assignmentVersion" = ${assignmentVersion}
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
              if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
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
              return createOutboxWakeRun(tx, {
                ...target,
                clientNonce: `work-pool-assignment:${nonce}`,
                trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
                workPoolPoolId: poolId,
                workPoolItemId: itemId,
                prompt: `The work pool lists you as the assignee for this card: ${url}\nCard ID: ${JSON.stringify(itemId)}\nCheck the card's current state and decide whether to take it on.${decisionsBlock}`,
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
    });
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
