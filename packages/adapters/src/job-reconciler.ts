import { setImmediate } from "node:timers/promises";
import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import {
  messagingDeliverJob,
  routineRetryJob,
  routineWakeupJob,
  runContinueJob,
  runQuotaResumeJob,
  skillTeachingExpireJob,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { runQuotaWaitStateSchema } from "@rakazo/contracts";
import { normalizeRunError, stuckWorkStatusMessages } from "@rakazo/core";
import type { Pool, PrismaClient, ThreadEvents } from "@rakazo/db";
import { AUDIT_PRUNE_BATCH_SIZE, BOT_COLLABORATION_ORIGINS, pruneAuditEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { PoolClient } from "pg";
import { markBotOutcomeReturned, returnBotMessageOutcome } from "./bot-messages.js";
import { settlePeerDelivery } from "./collaboration-policy.js";
import { scheduleComputerControlExpiry } from "./computer-control.js";
import { MESSAGING_CLAIM_TTL_MS, MESSAGING_PENDING_STATUSES } from "./messaging-delivery.js";
import { returnDeferredPeerOutcome } from "./peer-delegations.js";
import { findQueuedThreadBlockers, findRunRecoveryBlockers } from "./run-recovery.js";
import { reconcileStuckWork } from "./stuck-work.js";
import { reconcileDisplacedWake } from "./t3-thread-binding.js";
import { T3_WAKE_MAX_ATTEMPTS, t3WakeBindingId } from "./t3-thread-wake.js";
import { isUserProgressClientNonce } from "./user-progress.js";

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 100;
const AUDIT_PRUNE_INTERVAL_MS = 60 * 60_000;
const ROUTINE_LOOKAHEAD_MS = 60_000;
const CONTROL_LOOKAHEAD_MS = 60_000;
/** A queued job lock older than a run lease belongs to an abandoned worker. */
const ABANDONED_QUEUED_LOCK_MS = 5 * 60_000;
// Two keys give Rakazo's lock a namespace without relying on a hash that might collide
// with an application using the one-key advisory-lock API.
const RECONCILIATION_LOCK_NAMESPACE = 1_380_019_075;
const RECONCILIATION_LOCK_ID = 1;

type Cursor = { at: Date; id: string };
type ControlCursor = { at: Date | null; id: string };

export interface ReconciliationLeadership {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Holds a session advisory lock for the lifetime of the elected reconciler. Followers
 * retry on every reconciliation interval, so a disconnected or stopped leader is
 * replaced without coordinating through application state.
 */
export function createPostgresReconciliationLeadership(
  pool: Pick<Pool, "connect">,
  options: { lockId?: number } = {},
): ReconciliationLeadership {
  const lockId = options.lockId ?? RECONCILIATION_LOCK_ID;
  let leaderClient: PoolClient | undefined;
  let leaderErrorListener: (() => void) | undefined;

  const loseClient = (client: PoolClient) => {
    if (leaderClient !== client) return;
    leaderClient = undefined;
    leaderErrorListener = undefined;
    client.release(true);
  };

  return {
    async tryAcquire() {
      if (leaderClient) return true;

      const candidate = await pool.connect();
      try {
        const result = await candidate.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired",
          [RECONCILIATION_LOCK_NAMESPACE, lockId],
        );
        if (!result.rows[0]?.acquired) {
          candidate.release();
          return false;
        }

        leaderClient = candidate;
        leaderErrorListener = () => loseClient(candidate);
        candidate.once("error", leaderErrorListener);
        return true;
      } catch (error) {
        candidate.release(true);
        throw error;
      }
    },

    async release() {
      const client = leaderClient;
      if (!client) return;
      leaderClient = undefined;
      if (leaderErrorListener) client.removeListener("error", leaderErrorListener);
      leaderErrorListener = undefined;

      let destroy = false;
      try {
        const result = await client.query<{ released: boolean }>(
          "SELECT pg_advisory_unlock($1::integer, $2::integer) AS released",
          [RECONCILIATION_LOCK_NAMESPACE, lockId],
        );
        destroy = result.rows[0]?.released !== true;
      } catch {
        // Never return a connection with an uncertain session lock to the pool.
        destroy = true;
      } finally {
        client.release(destroy);
      }
    },
  };
}

export function createJobReconciler(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events?: ThreadEvents;
    notifications?: NotificationProvider;
    leadership?: ReconciliationLeadership;
    reconcileComputerUpdates?: () => Promise<void>;
    reconcileMemberComputers?: () => Promise<void>;
    reconcileAbandonedBoots?: () => Promise<void>;
    reconcileComputerActiveLimits?: () => Promise<void>;
    reconcileGroupRunTeardowns?: () => Promise<void>;
    reconcileCloudAgents?: () => Promise<void>;
    reconcileT3Watches?: () => Promise<void>;
    reconcileCloudT3ExternalSessions?: () => Promise<void>;
    reconcileHoldings?: () => Promise<void>;
    reconcileHoldingPullRequests?: () => Promise<void>;
    reconcileSignalPools?: () => Promise<void>;
    reconcilePrivateReminders?: () => Promise<void>;
    reconcileUsageChecks?: () => Promise<void>;
    reconcileNativeEvents?: () => Promise<void>;
    auditRetentionDays?: number;
  },
  options: { intervalMs?: number; batchSize?: number; maxPagesPerPass?: number } = {},
) {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxPagesPerPass = options.maxPagesPerPass ?? 10;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("Invalid batch size");
  if (!Number.isSafeInteger(maxPagesPerPass) || maxPagesPerPass < 1) {
    throw new Error("Invalid page budget");
  }
  let stopping = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reconciling: Promise<void> | undefined;
  let reconcilingGroupRunTeardowns: Promise<void> | undefined;
  let reconcilingActiveLimits: Promise<void> | undefined;
  let reconcilingComputerUpdates: Promise<void> | undefined;
  let reconcilingMemberComputers: Promise<void> | undefined;
  let reconcilingCloudT3ExternalSessions: Promise<void> | undefined;
  let lastCompletedAt = Date.now();
  let nextAuditPruneAt = 0;
  let stuckCursor: Cursor | undefined;
  let runCursor: Cursor | undefined;
  let routineRetryCursor: Cursor | undefined;
  let routineRetryScanDeadline: Date | undefined;
  let routineCursor: Cursor | undefined;
  let controlCursor: ControlCursor | undefined;
  let controlScanDeadline: Date | undefined;
  let recordingCursor: string | undefined;

  const reconcileRoutineRetries = async (now: Date) => {
    // Finish the due cohort before admitting newly due work. A failed publication
    // stays in the database and will be tried again when the cursor wraps.
    routineRetryScanDeadline ??= now;
    const replaceLockedBefore = new Date(now.getTime() - ABANDONED_QUEUED_LOCK_MS);
    for (let page = 0; page < maxPagesPerPass; page += 1) {
      if (page > 0) await setImmediate();
      if (stopping) return false;
      if (page > 0 && deps.leadership && !(await deps.leadership.tryAcquire())) return false;
      const cursor = routineRetryCursor;
      const retries: Array<{ id: string; routineRetryAt: Date | null }> | undefined =
        await deps.prisma.run
          .findMany({
            where: {
              status: "failed",
              routineRetryAt: { lte: routineRetryScanDeadline },
              ...(cursor
                ? {
                    OR: [
                      { routineRetryAt: { gt: cursor.at } },
                      { routineRetryAt: cursor.at, id: { gt: cursor.id } },
                    ],
                  }
                : {}),
            },
            orderBy: [{ routineRetryAt: "asc" }, { id: "asc" }],
            take: batchSize,
            select: { id: true, routineRetryAt: true },
          })
          .catch((error) => {
            getLogger().error("routine retry scan reconciliation", error);
            return undefined;
          });
      if (!retries) return true;
      await publishAll(
        retries.flatMap(({ id, routineRetryAt }) =>
          routineRetryAt
            ? [deps.jobs.enqueue({ ...routineRetryJob(id, routineRetryAt), replaceLockedBefore })]
            : [],
        ),
      ).catch((error) => getLogger().error("routine retry publication reconciliation", error));

      const last = retries.at(-1);
      if (retries.length < batchSize || !last?.routineRetryAt) {
        routineRetryCursor = undefined;
        routineRetryScanDeadline = undefined;
        return true;
      }
      routineRetryCursor = { at: last.routineRetryAt, id: last.id };
    }
    return true;
  };

  const reconcileOnce = async () => {
    if (reconciling) return reconciling;
    if (stopping) return;
    reconciling = (async () => {
      if (deps.leadership && !(await deps.leadership.tryAcquire())) return;

      // Provider cleanup can take longer than a normal database reconciliation pass.
      if (!reconcilingGroupRunTeardowns && deps.reconcileGroupRunTeardowns) {
        reconcilingGroupRunTeardowns = Promise.resolve()
          .then(deps.reconcileGroupRunTeardowns)
          .catch((error) => getLogger().error("group run teardown reconciliation", error))
          .finally(() => {
            reconcilingGroupRunTeardowns = undefined;
          });
      }
      if (!reconcilingComputerUpdates && deps.reconcileComputerUpdates) {
        reconcilingComputerUpdates = Promise.resolve()
          .then(deps.reconcileComputerUpdates)
          .catch((error) => getLogger().error("computer maintenance reconciliation", error))
          .finally(() => {
            reconcilingComputerUpdates = undefined;
          });
      }
      if (!reconcilingMemberComputers && deps.reconcileMemberComputers) {
        reconcilingMemberComputers = Promise.resolve()
          .then(deps.reconcileMemberComputers)
          .catch((error) => getLogger().error("private computer cleanup", error))
          .finally(() => {
            reconcilingMemberComputers = undefined;
          });
      }
      if (!reconcilingActiveLimits && deps.reconcileComputerActiveLimits) {
        reconcilingActiveLimits = Promise.resolve()
          .then(deps.reconcileComputerActiveLimits)
          .catch((error) => getLogger().error("computer active limit reconciliation", error))
          .finally(() => {
            reconcilingActiveLimits = undefined;
          });
      }
      if (!reconcilingCloudT3ExternalSessions && deps.reconcileCloudT3ExternalSessions) {
        reconcilingCloudT3ExternalSessions = Promise.resolve()
          .then(deps.reconcileCloudT3ExternalSessions)
          .catch((error) => getLogger().error("Cloud T3 external session reconciliation", error))
          .finally(() => {
            reconcilingCloudT3ExternalSessions = undefined;
          });
      }
      const auxiliary = await Promise.allSettled(
        [
          deps.reconcileCloudAgents,
          deps.reconcileT3Watches,
          deps.reconcileHoldings,
          deps.reconcileHoldingPullRequests,
          deps.reconcileSignalPools,
          deps.reconcileUsageChecks,
          deps.reconcilePrivateReminders,
          deps.reconcileAbandonedBoots,
          deps.reconcileNativeEvents,
          async () => {
            const now = Date.now();
            if (deps.auditRetentionDays === undefined || now < nextAuditPruneAt) return;
            nextAuditPruneAt = now + AUDIT_PRUNE_INTERVAL_MS;
            const removed = await pruneAuditEvents(
              deps.prisma,
              deps.auditRetentionDays,
              new Date(now),
            );
            if (removed === AUDIT_PRUNE_BATCH_SIZE) nextAuditPruneAt = 0;
          },
        ].map(async (reconcile) => reconcile?.()),
      );
      for (const result of auxiliary) {
        if (result.status === "rejected")
          getLogger().error("auxiliary reconciliation", result.reason);
      }

      const now = new Date();
      try {
        stuckCursor = await reconcileStuckWork({
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          notifications: deps.notifications,
          now,
          batchSize,
          cursor: stuckCursor,
        });
      } catch (error) {
        getLogger().error("stuck work reconciliation", error);
      }
      if (!(await reconcileRoutineRetries(now))) return;
      // A recording can outlive the control lease if either expiry publication was lost.
      // Page independently so a stuck recording cannot starve later ones.
      try {
        const expired = await deps.prisma.taughtSkill.findMany({
          where: {
            status: "recording",
            expiresAt: { lte: now },
            ...(recordingCursor && { id: { gt: recordingCursor } }),
          },
          select: { id: true },
          orderBy: { id: "asc" },
          take: batchSize,
        });
        recordingCursor = expired.length === batchSize ? expired.at(-1)?.id : undefined;
        const replaceLockedBefore = new Date(now.getTime() - ABANDONED_QUEUED_LOCK_MS);
        await publishAll(
          expired.map(({ id }) =>
            deps.jobs.enqueue({
              ...skillTeachingExpireJob(id, now),
              keepExisting: true,
              replaceLockedBefore,
            }),
          ),
        );
      } catch (error) {
        getLogger().error("teaching expiry reconciliation", error);
      }
      const runCursorFilter = runCursor
        ? {
            OR: [
              { updatedAt: { gt: runCursor.at } },
              { updatedAt: runCursor.at, id: { gt: runCursor.id } },
            ],
          }
        : undefined;
      const [runs, dueOutbound, unmirroredMessagingRuns] = await Promise.all([
        deps.prisma.run.findMany({
          where: {
            AND: [
              {
                OR: [
                  { status: "queued" },
                  { status: "waiting_limit" },
                  {
                    status: { in: ["leased", "running"] },
                    leaseExpiresAt: { lte: now },
                  },
                ],
              },
              ...(runCursorFilter ? [runCursorFilter] : []),
            ],
          },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: {
            id: true,
            status: true,
            updatedAt: true,
            wakeAt: true,
            quotaWait: true,
            startedAt: true,
            leaseFence: true,
            botId: true,
            threadId: true,
            trigger: true,
            origin: true,
            holdingId: true,
            bot: { select: { computerId: true } },
          },
        }),
        deps.prisma.messagingOutbound.findFirst({
          where: {
            OR: [
              {
                status: { in: MESSAGING_PENDING_STATUSES },
                OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
              },
              {
                status: "sent",
                deliveryState: { in: ["sending", "unknown"] },
                claimStartedAt: { not: null },
                updatedAt: { lte: new Date(now.getTime() - MESSAGING_CLAIM_TTL_MS) },
              },
            ],
          },
          select: { id: true },
        }),
        deps.prisma.run.findMany({
          where: {
            OR: [
              { trigger: "messaging" },
              {
                trigger: "routine",
                routine: { deliverToMessaging: true, groupScoped: false },
              },
            ],
            status: { in: ["completed", "failed"] },
            messagingMirroredAt: null,
          },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: { id: true },
        }),
      ]);

      const events = deps.events;
      if (events) {
        const outcomes = await deps.prisma.run.findMany({
          where: {
            botOutcomeReturnedAt: null,
            OR: [
              {
                trigger: "bot_message",
                OR: [
                  { status: { in: ["completed", "failed"] } },
                  { status: "cancelled", error: { in: [...stuckWorkStatusMessages()] } },
                  {
                    origin: "bot_peer",
                    status: "cancelled",
                    collaborationStatus: "waiting_peer",
                    peerRequestRunId: { not: null },
                  },
                ],
              },
              {
                trigger: { in: ["cloud_agent", "work_pool"] },
                peerRequestRunId: { not: null },
                OR: [
                  { status: "completed" },
                  {
                    status: { in: ["failed", "cancelled"] },
                    startedAt: { not: null },
                    clientNonce: { startsWith: "t3-wake:", not: { contains: ":pending:" } },
                  },
                  {
                    status: "failed",
                    OR: [
                      {
                        clientNonce: {
                          contains: ":terminal:",
                          endsWith: `#${T3_WAKE_MAX_ATTEMPTS}`,
                        },
                      },
                      {
                        clientNonce: {
                          contains: ":unreadable:",
                          endsWith: `#${T3_WAKE_MAX_ATTEMPTS}`,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: {
            id: true,
            spaceId: true,
            threadId: true,
            botId: true,
            userId: true,
            sourceMessageId: true,
            origin: true,
            trigger: true,
            peerRequestRunId: true,
            clientNonce: true,
            status: true,
            error: true,
            bot: { select: { name: true } },
          },
        });
        await Promise.all(
          outcomes.map(async (run) => {
            const cancelled = run.status === "cancelled";
            const exhaustedT3Wake =
              run.status === "failed" &&
              run.trigger !== "bot_message" &&
              Boolean(run.peerRequestRunId);
            const transcript =
              run.status === "failed" || cancelled
                ? { text: "", progressOnly: false }
                : await botRunOutcomeText(deps.prisma, run.id);
            const text = exhaustedT3Wake
              ? run.clientNonce?.includes(":unreadable:")
                ? "The T3 watch stopped after repeated read failures. The outcome is unknown."
                : "T3 finished, but its result could not be delivered after retries."
              : cancelled
                ? run.error === "cancelled_by_owner" || !run.error
                  ? "The delegated request was cancelled."
                  : run.error
                : run.status === "failed"
                  ? `Could not complete the delegated request: ${run.error === "platform_model_forbidden" ? normalizeRunError(run.error).summary : (run.error ?? "unknown error")}`
                  : transcript.text;
            // Same stable delivery key as the executor path (auto-outcome:<runId>), so a
            // concurrent or earlier return is replayed instead of double-posted. Progress-only
            // transcripts (all mid-turn user-progress messages) return as status.
            const intent =
              run.status === "failed" || cancelled || transcript.progressOnly
                ? "status"
                : ("result" as const);
            const returned = await (async () => {
              const deliveryDeps = { prisma: deps.prisma, jobs: deps.jobs, events };
              const bot = { id: run.botId, name: run.bot.name };
              const bindingId = t3WakeBindingId(run.clientNonce);
              if (
                bindingId &&
                run.peerRequestRunId &&
                run.trigger !== "bot_message" &&
                (cancelled ||
                  (run.status === "failed" &&
                    !run.clientNonce?.endsWith(`#${T3_WAKE_MAX_ATTEMPTS}`)))
              ) {
                await reconcileDisplacedWake(
                  { prisma: deps.prisma, events },
                  run,
                  bindingId,
                  run.peerRequestRunId,
                );
                await markBotOutcomeReturned(deps.prisma, run.id);
                return true;
              }
              if (
                run.peerRequestRunId &&
                (run.origin === "peer_return" || run.trigger !== "bot_message")
              ) {
                if (
                  !(await returnDeferredPeerOutcome(deliveryDeps, run, bot, {
                    outcome: text
                      ? { text, intent: transcript.progressOnly ? "status" : "result" }
                      : null,
                    retryWhileInFlight: exhaustedT3Wake,
                  }))
                )
                  return false;
                if (run.trigger !== "bot_message") {
                  await markBotOutcomeReturned(deps.prisma, run.id);
                  return true;
                }
              }
              return returnBotMessageOutcome(deliveryDeps, run, bot, text, intent);
            })().catch((error) => {
              getLogger().error("bot message outcome reconciliation", error);
              return false;
            });
            if (!returned) {
              await deps.prisma.run.updateMany({
                where: { id: run.id, botOutcomeReturnedAt: null },
                data: { updatedAt: new Date() },
              });
            }
          }),
        );
        const terminalPeerDeliveries = await deps.prisma.run.findMany({
          where: {
            OR: [
              {
                origin: { in: [...BOT_COLLABORATION_ORIGINS] },
                OR: [
                  { trigger: { not: "bot_message" } },
                  {
                    trigger: "bot_message",
                    status: "cancelled",
                    peerRequestRunId: null,
                    OR: [{ error: null }, { error: { notIn: [...stuckWorkStatusMessages()] } }],
                  },
                ],
              },
              { origin: "human", receivedOutsideMessage: true },
            ],
            collaborationStatus: "waiting_peer",
            status: { in: ["completed", "failed", "cancelled"] },
          },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: batchSize,
          select: { id: true },
        });
        await Promise.all(
          terminalPeerDeliveries.map(async (run) => {
            try {
              await settlePeerDelivery({ prisma: deps.prisma, events }, run.id, "completed");
            } catch (error) {
              getLogger().error("collaboration result reconciliation", error);
              await deps.prisma.run
                .updateMany({
                  where: { id: run.id, collaborationStatus: "waiting_peer" },
                  data: { updatedAt: new Date() },
                })
                .catch((rotationError) =>
                  getLogger().error("collaboration settlement retry rotation", rotationError),
                );
            }
          }),
        );
      }

      // A queued run already has a job while it waits out failure backoff.
      // Default replace would zero that job's attempts and run it now. keepExisting
      // leaves the job while attempts remain, and still replaces one that is exhausted.
      // A locked job whose worker died is never unlocked, so it is replaced: any lock
      // for a run whose lease expired, and for a queued run only a lock older than
      // a lease, since a live worker finishing a failed attempt still holds it.
      const [blockers, threadBlockers] = await Promise.all([
        findRunRecoveryBlockers(deps.prisma, runs, now),
        findQueuedThreadBlockers(deps.prisma, runs, now),
      ]);
      const abandonedQueuedLockAt = new Date(now.getTime() - ABANDONED_QUEUED_LOCK_MS);
      await publishAll([
        ...runs
          .filter((run) => !blockers.has(run.id) && !threadBlockers.has(run.id))
          .flatMap((run) => {
            if (run.status === "waiting_limit") {
              const state = runQuotaWaitStateSchema.safeParse(run.quotaWait).data;
              if (state?.dispatchedFence !== null || !run.wakeAt) return [];
              // Scan waits from parking time so an updatedAt cursor cannot pass
              // a row that only becomes eligible when the clock reaches wakeAt.
              return [
                deps.jobs.enqueue({
                  ...runQuotaResumeJob(run.id, state.revision, run.wakeAt),
                  replaceLockedBefore: abandonedQueuedLockAt,
                }),
              ];
            }
            return [
              deps.jobs.enqueue({
                ...runContinueJob(run.id),
                keepExisting: true,
                replaceLockedBefore: run.status === "queued" ? abandonedQueuedLockAt : now,
              }),
            ];
          }),
        ...(dueOutbound ? [deps.jobs.enqueue(messagingDeliverJob())] : []),
        ...unmirroredMessagingRuns.map((run) => deps.jobs.enqueue(messagingDeliverJob(run.id))),
      ]);

      const lastRun = runs.at(-1);
      runCursor =
        runs.length === batchSize && lastRun
          ? { at: lastRun.updatedAt, id: lastRun.id }
          : undefined;

      // Scheduled work drains several pages per tick, yielding between pages.
      let routinesDone = false;
      let controlsDone = false;
      for (let page = 0; page < maxPagesPerPass; page += 1) {
        if (page > 0) await setImmediate();
        if (stopping) return;
        if (page > 0 && deps.leadership && !(await deps.leadership.tryAcquire())) return;
        controlScanDeadline ??= new Date(now.getTime() + CONTROL_LOOKAHEAD_MS);
        const routineCursorFilter = routineCursor
          ? {
              OR: [
                { nextRunAt: { gt: routineCursor.at } },
                { nextRunAt: routineCursor.at, id: { gt: routineCursor.id } },
              ],
            }
          : undefined;
        const controlCursorFilter = controlCursor
          ? controlCursor.at
            ? {
                OR: [
                  { controlLeaseExpiresAt: { gt: controlCursor.at } },
                  {
                    controlLeaseExpiresAt: controlCursor.at,
                    id: { gt: controlCursor.id },
                  },
                  { controlLeaseExpiresAt: null },
                ],
              }
            : { controlLeaseExpiresAt: null, id: { gt: controlCursor.id } }
          : undefined;
        // Annotated because the cursors carried across pages make inference circular.
        const [routines, controls]: [
          Array<{ id: string; nextRunAt: Date | null }>,
          Array<{
            id: string;
            controlBotId: string | null;
            controlLeaseId: string | null;
            controlLeaseExpiresAt: Date | null;
          }>,
        ] = await Promise.all([
          routinesDone
            ? []
            : deps.prisma.routine.findMany({
                where: {
                  AND: [
                    {
                      active: true,
                      nextRunAt: { lte: new Date(now.getTime() + ROUTINE_LOOKAHEAD_MS) },
                    },
                    ...(routineCursorFilter ? [routineCursorFilter] : []),
                  ],
                },
                orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
                take: batchSize,
                select: { id: true, nextRunAt: true },
              }),
          controlsDone
            ? []
            : deps.prisma.computer.findMany({
                where: {
                  AND: [
                    { controlLeaseId: { not: null } },
                    {
                      OR: [
                        { controlLeaseExpiresAt: null },
                        { controlLeaseExpiresAt: { lte: controlScanDeadline } },
                      ],
                    },
                    ...(controlCursorFilter ? [controlCursorFilter] : []),
                  ],
                },
                orderBy: [{ controlLeaseExpiresAt: "asc" }, { id: "asc" }],
                take: batchSize,
                select: {
                  id: true,
                  controlBotId: true,
                  controlLeaseId: true,
                  controlLeaseExpiresAt: true,
                },
              }),
        ]);
        await publishAll([
          ...routines.flatMap((routine) =>
            routine.nextRunAt
              ? [deps.jobs.enqueue(routineWakeupJob(routine.id, routine.nextRunAt))]
              : [],
          ),
          ...controls.flatMap((computer) =>
            computer.controlLeaseId
              ? [
                  scheduleComputerControlExpiry(
                    deps.jobs,
                    computer.id,
                    computer.controlLeaseId,
                    computer.controlLeaseExpiresAt ?? now,
                  ),
                ]
              : [],
          ),
        ]);

        const lastRoutine = routines.at(-1);
        routineCursor =
          routines.length === batchSize && lastRoutine?.nextRunAt
            ? { at: lastRoutine.nextRunAt, id: lastRoutine.id }
            : undefined;
        const lastControl = controls.at(-1);
        controlCursor =
          controls.length === batchSize && lastControl
            ? { at: lastControl.controlLeaseExpiresAt, id: lastControl.id }
            : undefined;
        if (!controlCursor) controlScanDeadline = undefined;
        routinesDone ||= !routineCursor;
        controlsDone ||= !controlCursor;
        if (routinesDone && controlsDone) break;
      }
    })()
      .then(() => {
        lastCompletedAt = Date.now();
      })
      .finally(() => {
        reconciling = undefined;
      });
    return reconciling;
  };
  const reconcileSafely = () => {
    void reconcileOnce().catch((error) =>
      getLogger().error("background job reconciliation", error),
    );
  };

  return {
    reconcileOnce,
    lastCompletedAt: () => lastCompletedAt,
    start() {
      if (timer) return;
      stopping = false;
      reconcileSafely();
      timer = setInterval(reconcileSafely, intervalMs);
      timer.unref?.();
    },
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await reconciling?.catch(() => undefined);
      await reconcilingGroupRunTeardowns;
      await reconcilingComputerUpdates;
      await reconcilingMemberComputers;
      await reconcilingActiveLimits;
      await reconcilingCloudT3ExternalSessions;
      await deps.leadership?.release();
    },
  };
}

/** Settles every publication before failing, so a retried page never overlaps one in flight. */
async function publishAll(publications: Array<Promise<unknown>>) {
  const failed = (await Promise.allSettled(publications)).find(
    (result) => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

/** Prefer the full bot transcript for a run so interim progress is not mistaken for the sole result. */
async function botRunOutcomeText(
  prisma: {
    message: {
      findMany: (args: {
        where: { runId: string; role: "bot" };
        orderBy: { seq: "asc" };
        select: { blocks: true; clientNonce: true };
      }) => Promise<Array<{ blocks: unknown; clientNonce: string | null }>>;
    };
  },
  runId: string,
): Promise<{ text: string; progressOnly: boolean }> {
  const messages = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { blocks: true, clientNonce: true },
  });
  const progressParts: string[] = [];
  const finalParts: string[] = [];
  for (const message of messages) {
    const text = messageText(message.blocks);
    if (!text) continue;
    if (isUserProgressClientNonce(message.clientNonce)) progressParts.push(text);
    else finalParts.push(text);
  }
  // Prefer the latest non-progress reply when present so earlier untagged mid-run
  // publishes (for example pre-takeover narration) do not contaminate the result.
  // Progress-only turns still join progress beats as status.
  if (finalParts.length > 0) {
    return { text: finalParts[finalParts.length - 1]!, progressOnly: false };
  }
  return { text: progressParts.join("\n\n"), progressOnly: progressParts.length > 0 };
}

function messageText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return (blocks as MessageBlock[])
    .filter((block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}
