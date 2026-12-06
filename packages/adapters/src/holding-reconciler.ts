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
  HOLDING_PROMPT_EVENT_LIMIT,
  holdingWakeNonce,
  MISSING_PLAN_GRACE_MS,
} from "./holding-promise.js";
import type { HoldingHandoffCreated } from "./holding-tools.js";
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

const RECONCILE_BATCH_SIZE = 100;
const HOLDING_WAKE_SETTLE_MS = 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const RETENTION_DAYS = 30;

export type HoldingReconcilerDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
  notifications?: Pick<NotificationProvider, "send">;
  /** Optional hook (wired in PR-6) to evaluate zero-model precheck and hourly wake budgets before timer wakes. */
  beforeTimerWake?: (input: {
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
    hasUndeliveredEvents: boolean;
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
        kind: "help",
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
  now: Date,
) {
  const [activeWatch, activeT3, holdingRuns, threadActiveRun, undeliveredNowEvent] =
    await Promise.all([
      tx.holdingWatch.findFirst({
        where: {
          holdingId: holding.id,
          active: true,
          expiresAt: { gt: now },
        },
        select: { id: true },
      }),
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
      tx.holdingEvent.findFirst({
        where: {
          holdingId: holding.id,
          deliveredRunId: null,
          OR: [{ watchId: null }, { watch: { deliver: "now" } }],
        },
        select: { id: true },
      }),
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
    hasActiveWatch: activeWatch !== null,
    hasActiveT3: activeT3 !== null,
    hasActivePeerDelegation,
    hasWaitingOwnerRun,
    hasActiveRun,
    hasActiveThreadRun: threadActiveRun !== null,
    lastAssociatedRunEndedAt,
    hasUndeliveredNowEvents: undeliveredNowEvent !== null,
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
  const outcome = await deps.prisma.$transaction(async (tx): Promise<ProcessOutcome | null> => {
    await tx.$queryRaw`SELECT id FROM scratchpad_items WHERE id = ${holdingId} FOR UPDATE`;
    const holding = await tx.scratchpadItem.findUnique({
      where: { id: holdingId },
      include: { bot: { select: { name: true, archivedAt: true } } },
    });
    if (!holding) return null;

    const targetThreadId = await resolveTargetThreadId(tx, holding);
    const waits = await loadLiveWaits(
      tx,
      holding,
      targetThreadId,
      holding.bot.archivedAt !== null,
      now,
    );

    const decision = decideHoldingWake(holding, waits, now);
    if (decision.action === "none" || decision.action === "wait") return null;

    if (!targetThreadId) return null;
    const target = {
      spaceId: holding.spaceId,
      userId: holding.userId,
      botId: holding.botId,
      threadId: targetThreadId,
    };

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
        if (holding.wakeRunId) {
          await tx.holdingEvent.updateMany({
            where: { holdingId: holding.id, claimedRunId: holding.wakeRunId, deliveredRunId: null },
            data: { deliveredRunId: holding.wakeRunId },
          });
        }
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: { ...NO_WAKE_DELIVERY, updatedAt: holding.updatedAt },
        });
        return {};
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
        if (holding.wakeRunId) {
          await tx.holdingEvent.updateMany({
            where: { holdingId: holding.id, claimedRunId: holding.wakeRunId, deliveredRunId: null },
            data: { claimedRunId: null },
          });
        }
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
        trigger: HOLDING_TRIGGER,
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

      if (holding.wakeRunId) {
        await tx.holdingEvent.updateMany({
          where: { holdingId: holding.id, claimedRunId: holding.wakeRunId, deliveredRunId: null },
          data: { claimedRunId: retryRunId },
        });
      }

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

    if (decision.action === "deliver_events") {
      const rawEvents = await tx.holdingEvent.findMany({
        where: { holdingId: holding.id, deliveredRunId: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: HOLDING_PROMPT_EVENT_LIMIT + 1,
      });
      if (rawEvents.length === 0) return null;
      const events = rawEvents.slice(0, HOLDING_PROMPT_EVENT_LIMIT);
      const hasMoreEvents = rawEvents.length > HOLDING_PROMPT_EVENT_LIMIT;
      const maxEventId = events[events.length - 1]!.id;
      const wakeKey = `events:${maxEventId}`;
      const nonce = holdingWakeNonce(holding.id, wakeKey, 1);
      const prompt = buildHoldingWakePrompt({
        id: holding.id,
        title: holding.title,
        kind: holding.kind,
        why: "events arrived since your last look",
        wakeNote: holding.wakeNote,
        events,
        hasMoreEvents,
      });
      const createdRunId = await createOutboxWakeRun(tx, {
        ...target,
        clientNonce: nonce,
        prompt,
        trigger: HOLDING_TRIGGER,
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

      await tx.holdingEvent.updateMany({
        where: { id: { in: events.map((event) => event.id) }, deliveredRunId: null },
        data: { claimedRunId: runId },
      });
      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: {
          wakeKey,
          wakeRunId: runId,
          wakeAttempts: 1,
          lastLookAt: now,
        },
      });
      return { enqueuedRunId: createdRunId };
    }

    if (decision.action === "deliver_timer") {
      const rawPendingEvents = await tx.holdingEvent.findMany({
        where: { holdingId: holding.id, deliveredRunId: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: HOLDING_PROMPT_EVENT_LIMIT + 1,
      });
      const pendingEvents = rawPendingEvents.slice(0, HOLDING_PROMPT_EVENT_LIMIT);
      const hasMoreEvents = rawPendingEvents.length > HOLDING_PROMPT_EVENT_LIMIT;

      let deferredNote: string | undefined;
      if (deps.beforeTimerWake) {
        const precheck = await deps.beforeTimerWake({
          holding,
          hasUndeliveredEvents: pendingEvents.length > 0,
          now,
        });
        if (precheck.decision === "skip") {
          await tx.scratchpadItem.updateMany({
            where: { id: holding.id, nextWakeAt: decision.scheduledFor, wakeKey: null },
            data: { nextWakeAt: precheck.nextWakeAt, lastLookAt: now },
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

      const wakeKey = `timer:${decision.scheduledFor.toISOString()}`;
      const nonce = holdingWakeNonce(holding.id, wakeKey, 1);
      const prompt = buildHoldingWakePrompt({
        id: holding.id,
        title: holding.title,
        kind: holding.kind,
        why: `your planned look at ${decision.scheduledFor.toISOString()}`,
        wakeNote: holding.wakeNote,
        events: pendingEvents,
        hasMoreEvents,
        budgetDeferredNote: deferredNote,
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
        trigger: HOLDING_TRIGGER,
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
      if (pendingEvents.length > 0) {
        await tx.holdingEvent.updateMany({
          where: { id: { in: pendingEvents.map((event) => event.id) }, deliveredRunId: null },
          data: { claimedRunId: runId },
        });
      }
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
        trigger: HOLDING_TRIGGER,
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

let lastPrunedAtMs = 0;

/**
 * Periodic holding reconciliation (every 30s):
 * 1. Settle in-flight wake deliveries & retries.
 * 2. Deliver due timers and undelivered deliver=now events.
 * 3. Enforce missing-plan reminders and stuck escalation.
 * 4. Hourly prune of delivered events & expired inactive watches older than 30 days.
 */
export async function reconcileHoldings(
  deps: HoldingReconcilerDeps,
  now: Date = new Date(),
): Promise<number> {
  const graceCutoff = new Date(now.getTime() - MISSING_PLAN_GRACE_MS);
  const [inFlight, dueTimers, immediateEvents] = await Promise.all([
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
    deps.prisma.scratchpadItem.findMany({
      where: {
        status: "open",
        bot: { archivedAt: null },
        wakeKey: null,
        attentionAt: null,
        events: {
          some: {
            deliveredRunId: null,
            OR: [{ watchId: null }, { watch: { deliver: "now" } }],
          },
        },
      },
      select: { id: true },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: RECONCILE_BATCH_SIZE,
    }),
  ]);

  const seen = new Set<string>();
  const priorityIds: string[] = [];
  for (const row of [...inFlight, ...dueTimers, ...immediateEvents]) {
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

  // Paginate missing-plan candidates (excluding rows with active watches) so idle holdings waiting
  // on a bot run cannot starve newer actionable missing-plan items behind a fixed LIMIT.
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
        watches: { none: { active: true } },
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

  if (now.getTime() - lastPrunedAtMs >= PRUNE_INTERVAL_MS) {
    lastPrunedAtMs = now.getTime();
    await pruneHoldingHistory(deps.prisma, now).catch((error) => {
      getLogger().warn("holding history prune failed", error);
    });
  }

  return acted;
}

export async function pruneHoldingHistory(
  prisma: PrismaClient,
  now: Date = new Date(),
): Promise<{ eventsDeleted: number; watchesDeleted: number }> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60_000);
  const [events, watches] = await Promise.all([
    prisma.holdingEvent.deleteMany({
      where: {
        deliveredRunId: { not: null },
        createdAt: { lt: cutoff },
      },
    }),
    prisma.holdingWatch.deleteMany({
      where: {
        active: false,
        expiresAt: { lt: cutoff },
      },
    }),
  ]);
  return { eventsDeleted: events.count, watchesDeleted: watches.count };
}
