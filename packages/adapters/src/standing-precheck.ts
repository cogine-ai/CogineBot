import { HOLDING_TRIGGER } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { HoldingReconcilerDeps } from "./holding-reconciler.js";
import { DEFAULT_STANDING_CADENCE_MINUTES } from "./holding-tools.js";

export const DEFAULT_MAX_HOLDING_WAKES_PER_BOT_HOUR = 6;
export const DEFAULT_STANDING_MIN_INTERVAL_MINUTES = 30;

export type HoldingBudgetConfig = {
  maxWakesPerBotHour: number;
  standingMinIntervalMinutes: number;
};

export function readHoldingBudgetConfig(
  env: Record<string, string | undefined> = process.env,
): HoldingBudgetConfig {
  const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
    if (!raw?.trim()) return fallback;
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    maxWakesPerBotHour: parsePositiveInt(
      env.HOLDING_MAX_WAKES_PER_BOT_HOUR,
      DEFAULT_MAX_HOLDING_WAKES_PER_BOT_HOUR,
    ),
    standingMinIntervalMinutes: parsePositiveInt(
      env.HOLDING_STANDING_MIN_INTERVAL_MINUTES,
      DEFAULT_STANDING_MIN_INTERVAL_MINUTES,
    ),
  };
}

export type HoldingTimerPrecheckDeps = {
  config?: Partial<HoldingBudgetConfig>;
  onSkipped?: (info: {
    holdingId: string;
    botId: string;
    spaceId: string;
    nextWakeAt: Date;
  }) => void | Promise<void>;
};

async function hasUnrespondedAmbientGroupMessage(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; botId: string; since: Date },
): Promise<boolean> {
  const bot = await tx.bot.findUnique({
    where: { id: input.botId },
    select: { teamChatAmbientEnabled: true },
  });
  if (!bot?.teamChatAmbientEnabled) return false;

  const memberships = await tx.chatGroupMember.findMany({
    where: { botId: input.botId },
    select: {
      group: {
        select: {
          threads: {
            select: {
              messages: {
                orderBy: [{ seq: "desc" }],
                take: 1,
                select: { botId: true, createdAt: true },
              },
            },
          },
        },
      },
    },
  });

  for (const membership of memberships) {
    for (const thread of membership.group.threads) {
      const latest = thread.messages[0];
      if (!latest) continue;
      if (latest.createdAt > input.since && latest.botId !== input.botId) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Creates the `beforeTimerWake` hook for `reconcileHoldings` / `processHoldingWake`:
 * 1. Zero-model precheck for `quietIfNothingNew=true` holdings (skips model call and advances
 *    `nextWakeAt` by `cadenceMinutes` when no events, due/stuck holdings, or ambient group
 *    messages arrived since `lastLookAt`).
 * 2. Standing minimum interval guardrail (default 30 min between real standing wakes).
 * 3. Per-bot hourly holding wake budget (default 6 wakes/hour, deferring overflow and reporting
 *    `wake budget reached; deferred N` on the next wake).
 */
export function createHoldingTimerPrecheck(
  deps: HoldingTimerPrecheckDeps = {},
): NonNullable<HoldingReconcilerDeps["beforeTimerWake"]> {
  const defaults = readHoldingBudgetConfig();
  const maxWakesPerBotHour = Math.max(
    1,
    deps.config?.maxWakesPerBotHour ?? defaults.maxWakesPerBotHour,
  );
  const standingMinIntervalMs =
    Math.max(1, deps.config?.standingMinIntervalMinutes ?? defaults.standingMinIntervalMinutes) *
    60_000;
  const deferredByBot = new Map<string, number>();

  return async ({ tx, holding, hasUndeliveredEvents, now }) => {
    const cadenceMinutes = Math.max(1, holding.cadenceMinutes ?? DEFAULT_STANDING_CADENCE_MINUTES);

    if (holding.quietIfNothingNew) {
      let hasSomethingNew = hasUndeliveredEvents;
      if (!hasSomethingNew) {
        const otherActionable = await tx.scratchpadItem.findFirst({
          where: {
            spaceId: holding.spaceId,
            botId: holding.botId,
            id: { not: holding.id },
            status: "open",
            OR: [{ nextWakeAt: { lte: now } }, { attentionAt: { not: null } }],
          },
          select: { id: true },
        });
        hasSomethingNew = Boolean(otherActionable);
      }
      if (!hasSomethingNew) {
        const since = holding.lastLookAt ?? new Date(now.getTime() - cadenceMinutes * 60_000);
        hasSomethingNew = await hasUnrespondedAmbientGroupMessage(tx, {
          spaceId: holding.spaceId,
          botId: holding.botId,
          since,
        });
      }
      if (!hasSomethingNew) {
        const nextWakeAt = new Date(now.getTime() + cadenceMinutes * 60_000);
        const skipKey = `holding.skipped:${now.toISOString()}`;
        await tx.holdingEvent
          .create({
            data: {
              spaceId: holding.spaceId,
              userId: holding.userId,
              botId: holding.botId,
              holdingId: holding.id,
              key: skipKey,
              facts: { kind: "holding.skipped", nextWakeAt: nextWakeAt.toISOString() },
              deliveredRunId: "skipped",
            },
          })
          .catch(() => undefined);
        getLogger().info("holding.skipped", {
          holdingId: holding.id,
          botId: holding.botId,
          spaceId: holding.spaceId,
          nextWakeAt: nextWakeAt.toISOString(),
        });
        await deps.onSkipped?.({
          holdingId: holding.id,
          botId: holding.botId,
          spaceId: holding.spaceId,
          nextWakeAt,
        });
        return { decision: "skip", nextWakeAt };
      }
    }

    if (holding.kind === "standing") {
      const intervalCutoff = new Date(now.getTime() - standingMinIntervalMs);
      const recentStanding = await tx.run.findFirst({
        where: {
          spaceId: holding.spaceId,
          botId: holding.botId,
          holdingId: holding.id,
          trigger: HOLDING_TRIGGER,
          createdAt: { gt: intervalCutoff },
        },
        orderBy: [{ createdAt: "desc" }],
        select: { createdAt: true },
      });
      if (recentStanding) {
        deferredByBot.set(holding.botId, (deferredByBot.get(holding.botId) ?? 0) + 1);
        return {
          decision: "defer",
          retryAt: new Date(recentStanding.createdAt.getTime() + standingMinIntervalMs),
        };
      }
    }

    const hourCutoff = new Date(now.getTime() - 60 * 60_000);
    const recentHoldingRuns = await tx.run.findMany({
      where: {
        spaceId: holding.spaceId,
        botId: holding.botId,
        trigger: HOLDING_TRIGGER,
        createdAt: { gt: hourCutoff },
      },
      orderBy: [{ createdAt: "asc" }],
      select: { createdAt: true },
      take: maxWakesPerBotHour,
    });
    if (recentHoldingRuns.length >= maxWakesPerBotHour) {
      const oldest = recentHoldingRuns[0]!;
      deferredByBot.set(holding.botId, (deferredByBot.get(holding.botId) ?? 0) + 1);
      return {
        decision: "defer",
        retryAt: new Date(oldest.createdAt.getTime() + 60 * 60_000),
      };
    }

    const deferred = deferredByBot.get(holding.botId) ?? 0;
    if (deferred > 0) {
      deferredByBot.delete(holding.botId);
      return {
        decision: "wake",
        deferredNote: `wake budget reached; deferred ${deferred}`,
      };
    }
    return { decision: "wake" };
  };
}
