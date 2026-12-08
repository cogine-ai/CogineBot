import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { holdingWakeJob, runContinueJob } from "@rakazo/adapter-kit";
import { HOLDING_TRIGGER } from "@rakazo/contracts";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  buildHandoffWakePrompt,
  buildHoldingWakePrompt,
  buildMissingPlanPrompt,
  decideHoldingWake,
  holdingWakeNonce,
  MISSING_PLAN_GRACE_MS,
} from "./holding-promise.js";
import type { HoldingHandoffCreated } from "./holding-tools.js";
import {
  DEFAULT_STANDING_CADENCE_MINUTES,
  STANDING_STAGE_NOTES_PREFIX,
  standingInitialNextWakeAt,
} from "./holding-tools.js";
import {
  buildWakeRedeliveryPrompt,
  createOutboxWakeRun,
  formatWakeStallNotice,
  lockReachableWakeTarget,
  NO_WAKE_DELIVERY,
  postStallNoticeInTransaction,
  WAKE_DELIVERED_STATUSES,
  WAKE_MAX_ATTEMPTS,
  wakeRetryDelayMs,
} from "./wake-outbox.js";
import type { WorkPool } from "./work-pool.js";
import { parseWorkPoolCard } from "./work-pool-card.js";

const RECONCILE_BATCH_SIZE = 100;
const HOLDING_WAKE_SETTLE_MS = 60_000;
const WORK_POOL_MAX_REDISPATCHES = 2;

export type HoldingReconcilerDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
  notifications?: Pick<NotificationProvider, "send">;
  workPool?: Pick<WorkPool, "holdingCard" | "admitCard">;
  /** Optional hook (wired in PR-6) to evaluate zero-model precheck and hourly wake budgets before timer wakes. */
  beforeTimerWake?: (input: {
    tx: Prisma.TransactionClient;
    holding: {
      id: string;
      spaceId: string;
      userId: string;
      botId: string;
      kind: string;
      quietIfNothingNew: boolean;
      cadenceMinutes: number | null;
      lastLookAt: Date | null;
    };
    now: Date;
  }) => Promise<
    | { decision: "wake"; deferredNote?: string }
    | { decision: "skip"; nextWakeAt: Date }
    | { decision: "defer"; retryAt: Date }
  >;
};

async function resolveTargetThreadId(
  tx: Prisma.TransactionClient,
  holding: { spaceId: string; userId: string; botId: string; threadId: string | null },
): Promise<string | null> {
  if (holding.threadId) return holding.threadId;
  const thread = await tx.thread.findFirst({
    where: {
      spaceId: holding.spaceId,
      userId: holding.userId,
      botId: holding.botId,
      groupId: null,
    },
    select: { id: true },
  });
  return thread?.id ?? null;
}

async function sendStuckNotification(
  deps: Pick<HoldingReconcilerDeps, "notifications">,
  target: { spaceId: string; userId: string; botId: string; threadId: string; botName: string },
  body: string,
): Promise<void> {
  if (!deps.notifications) return;
  await deps.notifications
    .send(
      {
        kind: "stuck",
        title: target.botName,
        body,
        botId: target.botId,
        threadId: target.threadId,
      },
      {
        operationId: `holding-stuck:${target.botId}`,
        traceId: target.botId,
        spaceId: target.spaceId,
        userId: target.userId,
        botId: target.botId,
        signal: new AbortController().signal,
      },
    )
    .catch((error) => getLogger().warn("holding stuck notification failed", error));
}

async function workPoolHandlesMissingPlan(
  tx: Prisma.TransactionClient,
  holding: { id: string; spaceId: string; botId: string },
): Promise<boolean> {
  if (typeof tx.workPoolDispatch?.findFirst !== "function") return false;
  const dispatch = await tx.workPoolDispatch.findFirst({
    where: { holdingId: holding.id },
    select: {
      runId: true,
      botId: true,
      spaceId: true,
      progressed: true,
      noticed: true,
      redispatches: true,
      run: { select: { spaceId: true } },
    },
  });
  if (!dispatch?.runId) return false;
  const sameScope =
    (dispatch.spaceId ?? dispatch.run?.spaceId) === holding.spaceId &&
    dispatch.botId === holding.botId;
  // Once a Bot has progressed on the board (e.g. claimed or commented), work pool tick() stops
  // redispatching the revision, so holding-reconciler preserves missing-plan recovery for it.
  return (
    sameScope &&
    !dispatch.progressed &&
    !dispatch.noticed &&
    dispatch.redispatches < WORK_POOL_MAX_REDISPATCHES
  );
}

async function loadLiveWaits(
  tx: Prisma.TransactionClient,
  holding: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string | null;
  },
  targetThreadId: string | null,
  botArchived: boolean,
) {
  const [activeT3, holdingRuns, threadActiveRun] = await Promise.all([
    tx.t3ThreadBinding.findFirst({
      where: {
        holdingId: holding.id,
        OR: [{ watching: true, stoppedAt: null }, { wakeKey: { not: null } }],
      },
      select: { id: true },
    }),
    tx.run.findMany({
      where: { holdingId: holding.id },
      select: {
        id: true,
        status: true,
        trigger: true,
        collaborationStatus: true,
        completedAt: true,
        updatedAt: true,
      },
      orderBy: [{ updatedAt: "desc" }],
      take: 20,
    }),
    targetThreadId
      ? tx.run.findFirst({
          where: {
            botId: holding.botId,
            threadId: targetThreadId,
            status: { in: ["queued", "leased", "running"] },
          },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);

  let hasActivePeerDelegation = false;
  let hasWaitingOwnerRun = false;
  let hasActiveRun = false;
  let lastAssociatedRunEndedAt: Date | null = null;

  for (const run of holdingRuns) {
    if (run.status === "queued" || run.status === "leased" || run.status === "running") {
      hasActiveRun = true;
    } else if (run.status === "waiting_input" || run.status === "waiting_takeover") {
      hasWaitingOwnerRun = true;
    }
    if (run.trigger === "bot_message" && run.collaborationStatus === "waiting_peer") {
      hasActivePeerDelegation = true;
    }
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
      const endedAt = run.completedAt ?? run.updatedAt;
      if (!lastAssociatedRunEndedAt || endedAt > lastAssociatedRunEndedAt) {
        lastAssociatedRunEndedAt = endedAt;
      }
    }
  }

  return {
    botArchived,
    hasActiveT3: activeT3 !== null,
    hasActivePeerDelegation,
    hasWaitingOwnerRun,
    hasActiveRun,
    hasActiveThreadRun: threadActiveRun !== null,
    lastAssociatedRunEndedAt,
  };
}

type ProcessOutcome = {
  enqueuedRunId?: string;
  scheduleRetryAt?: Date;
  noticeSeq?: { threadId: string; seq: number };
  stuckNotification?: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    botName: string;
    body: string;
  };
};

/**
 * Immediately wakes a teammate bot after a transactional `holding_close(outcome:"handed_off", toBotId)`.
 * Uses outbox nonce `handoff:<newHoldingId>` so retries and missing-plan fallback work uniformly.
 */
export async function deliverHandoffWake(
  deps: Pick<HoldingReconcilerDeps, "prisma" | "jobs">,
  handoff: HoldingHandoffCreated,
  now: Date = new Date(),
): Promise<string | null> {
  const createdRunId = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM scratchpad_items WHERE id = ${handoff.newHoldingId} FOR UPDATE`;
    const holding = await tx.scratchpadItem.findUnique({
      where: { id: handoff.newHoldingId },
      include: {
        bot: { select: { archivedAt: true, thread: { select: { id: true } } } },
      },
    });
    if (holding?.status !== "open" || holding.bot.archivedAt !== null) return null;
    if (holding.wakeKey !== null) return null;

    const targetThreadId = holding.threadId ?? holding.bot.thread?.id;
    if (!targetThreadId) return null;

    const target = {
      spaceId: holding.spaceId,
      userId: holding.userId,
      botId: holding.botId,
      threadId: targetThreadId,
    };
    if (!(await lockReachableWakeTarget(tx, target))) return null;

    const wakeKey = "handoff";
    const nonce = holdingWakeNonce(holding.id, wakeKey, 1);
    const prompt = buildHandoffWakePrompt({
      id: holding.id,
      title: handoff.title,
      fromBotName: handoff.fromBotName,
      summary: handoff.summary,
      sourceHoldingId: handoff.sourceHoldingId,
    });
    const runIdCreated = await createOutboxWakeRun(tx, {
      ...target,
      clientNonce: nonce,
      prompt,
      trigger: HOLDING_TRIGGER,
      holdingId: holding.id,
    });
    const runId =
      runIdCreated ??
      (
        await tx.run.findUniqueOrThrow({
          where: { spaceId_clientNonce: { spaceId: holding.spaceId, clientNonce: nonce } },
          select: { id: true },
        })
      ).id;

    await tx.scratchpadItem.update({
      where: { id: holding.id },
      data: {
        wakeKey,
        wakeRunId: runId,
        wakeAttempts: 1,
        lastLookAt: now,
        updatedAt: holding.updatedAt,
      },
    });
    return runIdCreated ?? null;
  });

  if (createdRunId) {
    await deps.jobs.enqueue(runContinueJob(createdRunId)).catch(() => {
      getLogger().warn("Handoff wake run enqueue deferred to reconciliation");
    });
  }
  return createdRunId;
}

/**
 * Evaluate and advance one holding item under a row lock.
 * Safe to invoke from both the `holding.wake` job handler and the 30-second reconciler.
 */
export async function processHoldingWake(
  deps: HoldingReconcilerDeps,
  holdingId: string,
  now: Date = new Date(),
): Promise<"acted" | "idle"> {
  const scope = deps.workPool
    ? await deps.prisma.scratchpadItem.findUnique({
        where: { id: holdingId },
        select: { spaceId: true, userId: true, botId: true, workPoolCard: true },
      })
    : undefined;
  const legacyCard =
    scope && !scope.workPoolCard ? await deps.workPool?.holdingCard(scope, holdingId) : undefined;
  const outcome = await deps.prisma.$transaction(async (tx): Promise<ProcessOutcome | null> => {
    await tx.$queryRaw`SELECT id FROM scratchpad_items WHERE id = ${holdingId} FOR UPDATE`;
    const holding = await tx.scratchpadItem.findUnique({
      where: { id: holdingId },
      include: {
        bot: { select: { name: true, archivedAt: true } },
      },
    });
    if (!holding) return null;
    const card = parseWorkPoolCard(holding.workPoolCard) ?? legacyCard;
    if (
      (card && !(await deps.workPool?.admitCard(tx, card, holding))) ||
      (holding.workPoolCard && !card)
    )
      return null;

    const targetThreadId = await resolveTargetThreadId(tx, holding);
    const waits = await loadLiveWaits(tx, holding, targetThreadId, holding.bot.archivedAt !== null);
    const managedByWorkPool = await workPoolHandlesMissingPlan(tx, holding);
    const decision = decideHoldingWake(
      holding,
      { ...waits, isWorkPoolManaged: managedByWorkPool },
      now,
    );
    if (decision.action === "none" || decision.action === "wait") {
      return null;
    }

    if (!targetThreadId) return null;
    const target = {
      spaceId: holding.spaceId,
      userId: holding.userId,
      botId: holding.botId,
      threadId: targetThreadId,
    };
    const wakeRunMetadata = { trigger: HOLDING_TRIGGER, ...(card && { workPoolCard: card }) };

    if (decision.action === "settle_delivery") {
      const wakeKey = holding.wakeKey!;
      const carrier = holding.wakeRunId
        ? await tx.run.findUnique({
            where: { id: holding.wakeRunId },
            select: {
              status: true,
              completedAt: true,
              updatedAt: true,
              task: { select: { prompt: true } },
            },
          })
        : null;

      if (!carrier || WAKE_DELIVERED_STATUSES.has(carrier.status)) {
        // Standing duties stay scheduled even when the bot stays silent (NO_RESPONSE) without calling holding_update.
        const standingReschedule =
          holding.kind === "standing" && holding.status === "open" && holding.nextWakeAt === null
            ? new Date(
                now.getTime() +
                  Math.max(1, holding.cadenceMinutes ?? DEFAULT_STANDING_CADENCE_MINUTES) * 60_000,
              )
            : undefined;
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: {
            ...NO_WAKE_DELIVERY,
            ...(standingReschedule ? { nextWakeAt: standingReschedule } : {}),
            updatedAt: holding.updatedAt,
          },
        });
        return standingReschedule ? { scheduleRetryAt: standingReschedule } : {};
      }

      if (carrier.status !== "failed") {
        return { scheduleRetryAt: new Date(now.getTime() + HOLDING_WAKE_SETTLE_MS) };
      }

      if (!(await lockReachableWakeTarget(tx, target))) {
        await tx.scratchpadItem.update({ where: { id: holding.id }, data: NO_WAKE_DELIVERY });
        return {};
      }

      if (holding.wakeAttempts >= WAKE_MAX_ATTEMPTS) {
        const noticeText = formatWakeStallNotice(holding.title, "an item on my list");
        const noticeSeq = await postStallNoticeInTransaction(tx, target, noticeText);
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: { ...NO_WAKE_DELIVERY, attentionAt: now },
        });
        return {
          noticeSeq,
          stuckNotification: { ...target, botName: holding.bot.name, body: noticeText },
        };
      }

      const failedAt = carrier.completedAt ?? carrier.updatedAt;
      const dueAt = new Date(failedAt.getTime() + wakeRetryDelayMs(holding.wakeAttempts));
      if (dueAt > now) {
        return { scheduleRetryAt: dueAt };
      }

      const nextAttempt = holding.wakeAttempts + 1;
      const nonce = holdingWakeNonce(holding.id, wakeKey, nextAttempt);
      const nonces = Array.from({ length: holding.wakeAttempts }, (_, idx) =>
        holdingWakeNonce(holding.id, wakeKey, idx + 1),
      );
      const previousRuns = await tx.run.findMany({
        where: { spaceId: holding.spaceId, clientNonce: { in: nonces } },
        select: { id: true },
      });
      const runIds = new Set(previousRuns.map((row) => row.id));
      if (holding.wakeRunId) runIds.add(holding.wakeRunId);

      const prompt = await buildWakeRedeliveryPrompt(tx, {
        spaceId: holding.spaceId,
        runIds,
        carrierPrompt: carrier.task.prompt,
      });

      const createdRunId = await createOutboxWakeRun(tx, {
        ...target,
        clientNonce: nonce,
        prompt,
        ...wakeRunMetadata,
        holdingId: holding.id,
      });
      const retryRunId =
        createdRunId ??
        (
          await tx.run.findUniqueOrThrow({
            where: { spaceId_clientNonce: { spaceId: holding.spaceId, clientNonce: nonce } },
            select: { id: true },
          })
        ).id;

      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: { wakeRunId: retryRunId, wakeAttempts: nextAttempt },
      });
      return {
        enqueuedRunId: createdRunId,
        scheduleRetryAt: new Date(now.getTime() + HOLDING_WAKE_SETTLE_MS),
      };
    }

    if (!(await lockReachableWakeTarget(tx, target))) return null;

    if (decision.action === "deliver_timer") {
      let deferredNote: string | undefined;
      if (deps.beforeTimerWake) {
        const precheck = await deps.beforeTimerWake({
          tx,
          holding,
          now,
        });
        if (precheck.decision === "skip") {
          // Do not update lastLookAt on a zero-model skip so per-workday real-look tracking stays accurate.
          await tx.scratchpadItem.updateMany({
            where: { id: holding.id, nextWakeAt: decision.scheduledFor, wakeKey: null },
            data: { nextWakeAt: precheck.nextWakeAt },
          });
          return { scheduleRetryAt: precheck.nextWakeAt };
        }
        if (precheck.decision === "defer") {
          return { scheduleRetryAt: precheck.retryAt };
        }
        deferredNote = precheck.deferredNote;
      }

      if (decision.platformDelayed) {
        getLogger().warn("Holding timer wake recovered after platform delay", {
          holdingId: holding.id,
          scheduledFor: decision.scheduledFor.toISOString(),
        });
      }

      const owner = await tx.user.findUnique({
        where: { id: holding.userId },
        select: { timezone: true },
      });
      const wakeKey = `timer:${decision.scheduledFor.toISOString()}`;
      const nonce = holdingWakeNonce(holding.id, wakeKey, 1);
      const prompt = buildHoldingWakePrompt({
        id: holding.id,
        title: holding.title,
        kind: holding.kind,
        why: `your planned look at ${decision.scheduledFor.toISOString()}`,
        wakeNote: holding.wakeNote,
        budgetDeferredNote: deferredNote,
        now,
        timeZone: owner?.timezone,
      });

      // CAS clear nextWakeAt in the same transaction so a concurrent update from another run is never clobbered.
      const cleared = await tx.scratchpadItem.updateMany({
        where: {
          id: holding.id,
          status: "open",
          nextWakeAt: decision.scheduledFor,
          wakeKey: null,
        },
        data: {
          nextWakeAt: null,
          wakeKey,
          wakeAttempts: 1,
          lastLookAt: now,
        },
      });
      if (cleared.count !== 1) return null;

      const createdRunId = await createOutboxWakeRun(tx, {
        ...target,
        clientNonce: nonce,
        prompt,
        ...wakeRunMetadata,
        holdingId: holding.id,
      });
      const runId =
        createdRunId ??
        (
          await tx.run.findUniqueOrThrow({
            where: { spaceId_clientNonce: { spaceId: holding.spaceId, clientNonce: nonce } },
            select: { id: true },
          })
        ).id;

      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: { wakeRunId: runId },
      });
      return { enqueuedRunId: createdRunId };
    }

    if (decision.action === "remind_missing_plan") {
      const wakeKey = `missing:${decision.attempt}:${Math.floor(now.getTime() / MISSING_PLAN_GRACE_MS)}`;
      const nonce = holdingWakeNonce(holding.id, wakeKey, 1);
      const prompt = buildMissingPlanPrompt({
        id: holding.id,
        title: holding.title,
        attempt: decision.attempt,
      });
      const createdRunId = await createOutboxWakeRun(tx, {
        ...target,
        clientNonce: nonce,
        prompt,
        ...wakeRunMetadata,
        holdingId: holding.id,
      });
      const runId =
        createdRunId ??
        (
          await tx.run.findUniqueOrThrow({
            where: { spaceId_clientNonce: { spaceId: holding.spaceId, clientNonce: nonce } },
            select: { id: true },
          })
        ).id;

      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: {
          missedPlans: decision.attempt,
          wakeKey,
          wakeRunId: runId,
          wakeAttempts: 1,
          updatedAt: holding.updatedAt,
        },
      });
      return { enqueuedRunId: createdRunId };
    }

    if (decision.action === "notify_stuck") {
      const noticeText = formatWakeStallNotice(holding.title, "an item on my list");
      const noticeSeq = await postStallNoticeInTransaction(tx, target, noticeText);
      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: { attentionAt: now, ...NO_WAKE_DELIVERY },
      });
      return {
        noticeSeq,
        stuckNotification: { ...target, botName: holding.bot.name, body: noticeText },
      };
    }

    return null;
  });

  if (!outcome) return "idle";

  if (outcome.enqueuedRunId) {
    await deps.jobs.enqueue(runContinueJob(outcome.enqueuedRunId)).catch(() => {
      getLogger().warn("Holding wake run enqueue deferred to reconciliation");
    });
  }
  if (outcome.scheduleRetryAt) {
    await deps.jobs.enqueue(holdingWakeJob({ holdingId }, outcome.scheduleRetryAt)).catch(() => {
      getLogger().warn("Holding wake retry scheduling deferred to reconciliation");
    });
  }
  if (outcome.noticeSeq) {
    await deps.events.notify(outcome.noticeSeq.threadId, outcome.noticeSeq.seq).catch(() => {
      getLogger().warn("Holding stall notice committed but not announced");
    });
  }
  if (outcome.stuckNotification) {
    await sendStuckNotification(deps, outcome.stuckNotification, outcome.stuckNotification.body);
  }
  return "acted";
}

/**
 * Periodic holding reconciliation (every 30s):
 * 1. Settle in-flight wake deliveries & retries.
 * 2. Deliver due timers.
 * 3. Enforce missing-plan reminders and stuck escalation.
 */
export async function reconcileHoldings(
  deps: HoldingReconcilerDeps,
  now: Date = new Date(),
): Promise<number> {
  const graceCutoff = new Date(now.getTime() - MISSING_PLAN_GRACE_MS);
  const [inFlight, dueTimers] = await Promise.all([
    deps.prisma.scratchpadItem.findMany({
      where: { status: "open", bot: { archivedAt: null }, wakeKey: { not: null } },
      select: { id: true },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: RECONCILE_BATCH_SIZE,
    }),
    deps.prisma.scratchpadItem.findMany({
      where: {
        status: "open",
        bot: { archivedAt: null },
        wakeKey: null,
        attentionAt: null,
        nextWakeAt: { lte: now },
      },
      select: { id: true },
      orderBy: [{ nextWakeAt: "asc" }, { id: "asc" }],
      take: RECONCILE_BATCH_SIZE,
    }),
  ]);

  const seen = new Set<string>();
  const priorityIds: string[] = [];
  for (const row of [...inFlight, ...dueTimers]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    priorityIds.push(row.id);
  }

  let acted = 0;
  for (const id of priorityIds) {
    const result = await processHoldingWake(deps, id, now).catch((error) => {
      getLogger().error("holding reconciliation item failed", { holdingId: id, error });
      return "idle" as const;
    });
    if (result === "acted") acted += 1;
  }

  // Cursor-paginate missing-plan candidates so idle holdings waiting on active runs cannot starve newer items.
  let missingPlanCursor: string | undefined;
  let missingPlanActed = 0;
  const maxMissingPlanPages = 10;
  for (
    let page = 0;
    page < maxMissingPlanPages && missingPlanActed < RECONCILE_BATCH_SIZE;
    page++
  ) {
    const batch = await deps.prisma.scratchpadItem.findMany({
      where: {
        status: "open",
        bot: { archivedAt: null },
        wakeKey: null,
        planRequired: true,
        nextWakeAt: null,
        attentionAt: null,
        updatedAt: { lte: graceCutoff },
      },
      select: { id: true },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      ...(missingPlanCursor ? { cursor: { id: missingPlanCursor }, skip: 1 } : {}),
      take: RECONCILE_BATCH_SIZE,
    });
    if (batch.length === 0) break;
    missingPlanCursor = batch[batch.length - 1]!.id;
    for (const row of batch) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const result = await processHoldingWake(deps, row.id, now).catch((error) => {
        getLogger().error("holding reconciliation item failed", { holdingId: row.id, error });
        return "idle" as const;
      });
      if (result === "acted") {
        acted += 1;
        missingPlanActed += 1;
      }
    }
    if (batch.length < RECONCILE_BATCH_SIZE) break;
  }

  await backfillStandingHoldings(deps.prisma, now).catch((error) => {
    getLogger().warn("standing holding backfill failed", error);
  });

  return acted;
}

const STANDING_BACKFILL_BATCH_SIZE = 50;

/**
 * Lazily creates the singleton `standing` holding for unarchived bots created before standing
 * duties existed (up to 50 per reconcile pass).
 */
export async function backfillStandingHoldings(
  prisma: PrismaClient,
  now: Date = new Date(),
  limit = STANDING_BACKFILL_BATCH_SIZE,
): Promise<number> {
  const missing = await prisma.bot.findMany({
    where: {
      archivedAt: null,
      scratchpadItems: { none: { kind: "standing" } },
    },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      thread: { select: { id: true } },
    },
    orderBy: [{ createdAt: "asc" }],
    take: limit,
  });

  let created = 0;
  for (const bot of missing) {
    try {
      await prisma.scratchpadItem.create({
        data: {
          spaceId: bot.spaceId,
          userId: bot.userId,
          botId: bot.id,
          threadId: bot.thread?.id ?? null,
          title: "Standing duties",
          kind: "standing",
          status: "open",
          notes: "",
          planRequired: false,
          quietIfNothingNew: false,
          cadenceMinutes: DEFAULT_STANDING_CADENCE_MINUTES,
          nextWakeAt: standingInitialNextWakeAt(bot.id, now),
        },
      });
      created += 1;
    } catch {
      // Unique partial index (botId WHERE kind='standing') guards against races.
    }
  }

  // Safely upgrade untouched legacy platform-default 24h standing rows to the 60m cadence
  // without altering standing holdings customized by a Bot or owner or currently mid-wake.
  const legacyDefaults = await prisma.scratchpadItem.findMany({
    where: {
      kind: "standing",
      status: "open",
      title: "Standing duties",
      OR: [{ notes: "" }, { notes: { startsWith: STANDING_STAGE_NOTES_PREFIX } }],
      wakeNote: "",
      wakeKey: null,
      wakeRunId: null,
      cadenceMinutes: 24 * 60,
      quietIfNothingNew: true,
      bot: { archivedAt: null },
    },
    select: { id: true, botId: true, nextWakeAt: true },
    orderBy: [{ createdAt: "asc" }],
    take: limit,
  });
  for (const row of legacyDefaults) {
    const nextStanding = standingInitialNextWakeAt(row.botId, now);
    const tightenedWake =
      !row.nextWakeAt || row.nextWakeAt.getTime() > nextStanding.getTime()
        ? nextStanding
        : row.nextWakeAt;
    await prisma.scratchpadItem
      .updateMany({
        where: {
          id: row.id,
          kind: "standing",
          status: "open",
          title: "Standing duties",
          OR: [{ notes: "" }, { notes: { startsWith: STANDING_STAGE_NOTES_PREFIX } }],
          wakeNote: "",
          wakeKey: null,
          wakeRunId: null,
          cadenceMinutes: 24 * 60,
          quietIfNothingNew: true,
        },
        data: {
          cadenceMinutes: DEFAULT_STANDING_CADENCE_MINUTES,
          quietIfNothingNew: false,
          nextWakeAt: tightenedWake,
        },
      })
      .catch(() => undefined);
  }
  return created;
}
