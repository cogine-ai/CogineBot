import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { holdingWakeJob, runContinueJob } from "@rakazo/adapter-kit";
import { HOLDING_TRIGGER } from "@rakazo/contracts";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  clearEndedRunState,
  hasActiveWorkPoolObservationGrant,
  isWorkPoolItemTerminalInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  BILLING_BREAKER_WINDOW_MS,
  BILLING_PAUSE_NOTICE_MARKER,
  formatBillingPauseNotice,
  hasRecentSpaceBillingExhaustion,
  isBillingExhaustedError,
} from "./bot-message-guardrails.js";
import {
  buildHoldingWakePrompt,
  decideHoldingWake,
  formatSilentWakePauseNotice,
  holdingWakeNonce,
  readMaxConsecutiveSilentWakes,
  silentWakeMinCooldownMs,
} from "./holding-promise.js";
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

export type HoldingReconcilerDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
  notifications?: Pick<NotificationProvider, "send">;
  /** Max consecutive silent (no-message, no-side-effect) timer wakes for a held item before auto-pausing. */
  maxConsecutiveSilentWakes?: number;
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
    | { decision: "skip"; nextWakeAt: Date | null }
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

const SILENT_WAKE_BOOKKEEPING_EFFECT_KINDS = [
  "holding_update",
  "holding_close",
  "scratchpad_update",
  "scratchpad_complete",
] as const;

function isSubstantiveCompletedEffect(effect: { kind: string; result: unknown }): boolean {
  const result = effect.result;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    if (typeof record.error === "string" && record.error.trim().length > 0) return false;
    if (record.ok === false) return false;
    if (effect.kind === "manage_computer" && record.action === "inspect") return false;
  }
  return true;
}

async function wasSilentTimerWakeRun(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; runId: string },
): Promise<boolean> {
  const [emittedMessage, childRun, effects, t3Binding] = await Promise.all([
    tx.message.findFirst({
      where: { threadId: input.threadId, runId: input.runId },
      select: { id: true },
    }),
    tx.run.findFirst({
      where: { parentRunId: input.runId },
      select: { id: true },
    }),
    tx.externalEffect.findMany({
      where: {
        spaceId: input.spaceId,
        runId: input.runId,
        status: "completed",
        kind: { notIn: [...SILENT_WAKE_BOOKKEEPING_EFFECT_KINDS] },
      },
      select: { kind: true, result: true },
    }),
    tx.t3ThreadBinding.findFirst({
      where: { spaceId: input.spaceId, requestRunId: input.runId },
      select: { id: true },
    }),
  ]);
  const hasSubstantiveEffect = effects.some(isSubstantiveCompletedEffect);
  return !emittedMessage && !childRun && !hasSubstantiveEffect && !t3Binding;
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
      include: {
        bot: { select: { name: true, archivedAt: true } },
      },
    });
    if (!holding) return null;

    if (holding.wakeKey?.startsWith("missing:")) {
      await tx.scratchpadItem.update({
        where: { id: holding.id },
        data: { ...NO_WAKE_DELIVERY, updatedAt: holding.updatedAt },
      });
      return {};
    }

    const decision = decideHoldingWake(holding, holding.bot.archivedAt !== null, now);
    if (decision.action === "none") return null;

    if (
      holding.status === "open" &&
      holding.workPoolPoolId &&
      holding.workPoolItemId &&
      !hasActiveWorkPoolObservationGrant(holding.workPoolObservationGrant, now) &&
      (await isWorkPoolItemTerminalInTransaction(tx, {
        spaceId: holding.spaceId,
        poolId: holding.workPoolPoolId,
        itemId: holding.workPoolItemId,
      }))
    ) {
      await tx.scratchpadItem.updateMany({
        where: { id: holding.id, status: "open" },
        data: {
          status: "done",
          closedOutcome: "work_pool_done",
          nextWakeAt: null,
          ...NO_WAKE_DELIVERY,
          handoffWakePrompt: null,
          missedPlans: 0,
          consecutiveSilentWakes: 0,
          attentionAt: null,
          workPoolAutoClosedAt: now,
        },
      });
      const queued = await tx.run.updateManyAndReturn({
        where: { spaceId: holding.spaceId, holdingId: holding.id, status: "queued" },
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
      return {};
    }

    const targetThreadId = await resolveTargetThreadId(tx, holding);
    if (!targetThreadId) return null;
    const target = {
      spaceId: holding.spaceId,
      userId: holding.userId,
      botId: holding.botId,
      threadId: targetThreadId,
    };
    const wakeRunMetadata = {
      trigger: HOLDING_TRIGGER,
      ...(holding.workPoolPoolId && holding.workPoolItemId
        ? {
            workPoolPoolId: holding.workPoolPoolId,
            workPoolItemId: holding.workPoolItemId,
          }
        : {}),
    };

    if (decision.action === "settle_delivery") {
      const wakeKey = holding.wakeKey!;
      if (wakeKey === "handoff" && holding.handoffWakePrompt) {
        if (!(await lockReachableWakeTarget(tx, target))) return null;
        const clientNonce = holdingWakeNonce(holding.id, wakeKey);
        const createdRunId = await createOutboxWakeRun(tx, {
          ...target,
          clientNonce,
          prompt: holding.handoffWakePrompt,
          ...wakeRunMetadata,
          holdingId: holding.id,
          ownerMessageIds: holding.ownerMessageIds,
        });
        const runId =
          createdRunId ??
          (
            await tx.run.findUniqueOrThrow({
              where: { spaceId_clientNonce: { spaceId: holding.spaceId, clientNonce } },
              select: { id: true },
            })
          ).id;
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: {
            handoffWakePrompt: null,
            wakeRunId: runId,
            wakeAttempts: 1,
            lastLookAt: now,
            updatedAt: holding.updatedAt,
          },
        });
        return { enqueuedRunId: createdRunId };
      }
      const carrier = holding.wakeRunId
        ? await tx.run.findUnique({
            where: { id: holding.wakeRunId },
            select: {
              status: true,
              error: true,
              completedAt: true,
              updatedAt: true,
              task: { select: { prompt: true } },
            },
          })
        : null;

      if (!carrier || WAKE_DELIVERED_STATUSES.has(carrier.status)) {
        if (
          carrier?.status === "completed" &&
          wakeKey.startsWith("timer:") &&
          holding.kind !== "standing" &&
          holding.wakeRunId
        ) {
          const silent = await wasSilentTimerWakeRun(tx, {
            spaceId: holding.spaceId,
            threadId: target.threadId,
            runId: holding.wakeRunId,
          });
          if (!silent) {
            await tx.scratchpadItem.update({
              where: { id: holding.id },
              data: {
                ...NO_WAKE_DELIVERY,
                consecutiveSilentWakes: 0,
                updatedAt: holding.updatedAt,
              },
            });
            return {};
          }

          const nextSilentStreak = holding.consecutiveSilentWakes + 1;
          const maxSilentWakes = Math.max(
            1,
            deps.maxConsecutiveSilentWakes ?? readMaxConsecutiveSilentWakes(),
          );
          if (
            nextSilentStreak >= maxSilentWakes &&
            holding.status === "open" &&
            holding.nextWakeAt !== null
          ) {
            const reachable = await lockReachableWakeTarget(tx, target);
            const noticeText = formatSilentWakePauseNotice(holding.title, nextSilentStreak);
            const noticeSeq = reachable
              ? await postStallNoticeInTransaction(
                  tx,
                  target,
                  noticeText,
                  `holding-silent-pause:${holding.id}:${wakeKey}`,
                )
              : undefined;
            await tx.scratchpadItem.update({
              where: { id: holding.id },
              data: {
                ...NO_WAKE_DELIVERY,
                nextWakeAt: null,
                cadenceMinutes: null,
                consecutiveSilentWakes: nextSilentStreak,
                attentionAt: now,
              },
            });
            getLogger().info("holding.silent_wake_paused", {
              holdingId: holding.id,
              botId: holding.botId,
              spaceId: holding.spaceId,
              consecutiveSilentWakes: nextSilentStreak,
              maxSilentWakes,
            });
            return noticeSeq
              ? {
                  noticeSeq,
                  stuckNotification: { ...target, botName: holding.bot.name, body: noticeText },
                }
              : {};
          }

          let backedOffWakeAt: Date | null = null;
          if (holding.status === "open" && holding.nextWakeAt !== null) {
            const minCooldownMs = silentWakeMinCooldownMs(nextSilentStreak);
            if (minCooldownMs > 0) {
              const floorWakeAt = new Date(now.getTime() + minCooldownMs);
              if (holding.nextWakeAt.getTime() < floorWakeAt.getTime()) {
                backedOffWakeAt = floorWakeAt;
              }
            }
          }

          await tx.scratchpadItem.update({
            where: { id: holding.id },
            data: {
              ...NO_WAKE_DELIVERY,
              consecutiveSilentWakes: nextSilentStreak,
              ...(backedOffWakeAt ? { nextWakeAt: backedOffWakeAt } : {}),
              updatedAt: holding.updatedAt,
            },
          });
          if (backedOffWakeAt) {
            getLogger().info("holding.silent_wake_backed_off", {
              holdingId: holding.id,
              botId: holding.botId,
              spaceId: holding.spaceId,
              consecutiveSilentWakes: nextSilentStreak,
              nextWakeAt: backedOffWakeAt.toISOString(),
            });
            return { scheduleRetryAt: backedOffWakeAt };
          }
          return {};
        }

        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: {
            ...NO_WAKE_DELIVERY,
            updatedAt: holding.updatedAt,
          },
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

      if (isBillingExhaustedError(carrier.error)) {
        const noticeWindowStart = new Date(now.getTime() - BILLING_BREAKER_WINDOW_MS);
        const recentBotMessages = await tx.message.findMany({
          where: {
            threadId: target.threadId,
            role: "bot",
            createdAt: { gte: noticeWindowStart },
          },
          orderBy: [{ createdAt: "desc" }],
          take: 5,
          select: { blocks: true },
        });
        const alreadyNoticed = recentBotMessages.some((row) =>
          JSON.stringify(row.blocks).includes(BILLING_PAUSE_NOTICE_MARKER),
        );
        const noticeText = formatBillingPauseNotice(holding.title);
        const noticeSeq = alreadyNoticed
          ? undefined
          : await postStallNoticeInTransaction(tx, target, noticeText);
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: { ...NO_WAKE_DELIVERY, attentionAt: now },
        });
        return noticeSeq
          ? {
              noticeSeq,
              stuckNotification: { ...target, botName: holding.bot.name, body: noticeText },
            }
          : {};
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
        ownerMessageIds: holding.ownerMessageIds,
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
      if (await hasRecentSpaceBillingExhaustion(tx, holding.spaceId, now)) {
        return { scheduleRetryAt: new Date(now.getTime() + BILLING_BREAKER_WINDOW_MS) };
      }

      const maxSilentWakes = Math.max(
        1,
        deps.maxConsecutiveSilentWakes ?? readMaxConsecutiveSilentWakes(),
      );
      if (holding.kind !== "standing" && holding.consecutiveSilentWakes >= maxSilentWakes) {
        const noticeText = formatSilentWakePauseNotice(
          holding.title,
          holding.consecutiveSilentWakes,
        );
        const noticeSeq = await postStallNoticeInTransaction(
          tx,
          target,
          noticeText,
          `holding-silent-pause:${holding.id}:${decision.scheduledFor.toISOString()}`,
        );
        await tx.scratchpadItem.update({
          where: { id: holding.id },
          data: {
            nextWakeAt: null,
            cadenceMinutes: null,
            attentionAt: now,
          },
        });
        return {
          noticeSeq,
          stuckNotification: { ...target, botName: holding.bot.name, body: noticeText },
        };
      }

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
          return precheck.nextWakeAt ? { scheduleRetryAt: precheck.nextWakeAt } : null;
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
        why: `a holding wake was scheduled for ${decision.scheduledFor.toISOString()}`,
        wakeNote: holding.wakeNote,
        quietIfNothingNew: holding.quietIfNothingNew,
        budgetDeferredNote: deferredNote,
        consecutiveSilentWakes: holding.consecutiveSilentWakes,
        maxConsecutiveSilentWakes: maxSilentWakes,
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
        ownerMessageIds: holding.ownerMessageIds,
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
 */
export async function reconcileHoldings(
  deps: HoldingReconcilerDeps,
  now: Date = new Date(),
): Promise<number> {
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

  await backfillStandingHoldings(deps.prisma).catch((error) => {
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
        },
      });
      created += 1;
    } catch {
      // Unique partial index (botId WHERE kind='standing') guards against races.
    }
  }

  return created;
}
