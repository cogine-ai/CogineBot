import { HOLDING_TRIGGER } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ActiveHoursConfig } from "./active-hours.js";
import {
  isWithinActiveHours,
  nextActiveWindowStart,
  normalizeActiveHoursConfig,
  readActiveHoursConfig,
  sameLocalWorkday,
} from "./active-hours.js";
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
  activeHours?: Partial<ActiveHoursConfig>;
  /** Optional zero-model probe checking only this Bot's responsible external scope (e.g. its board stage). */
  hasScopeUpdate?: (input: {
    botId: string;
    spaceId: string;
    since: Date;
    now: Date;
  }) => Promise<boolean>;
  onSkipped?: (info: {
    holdingId: string;
    botId: string;
    spaceId: string;
    nextWakeAt: Date;
    reason?: "night_sleep" | "nothing_new";
  }) => void | Promise<void>;
};

async function hasUnrespondedAmbientGroupMessage(
  tx: Prisma.TransactionClient,
  input: { botId: string; since: Date },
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
          thread: {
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
    const latest = membership.group.thread?.messages[0];
    if (!latest) continue;
    if (latest.createdAt > input.since && latest.botId !== input.botId) {
      return true;
    }
  }
  return false;
}

/**
 * Creates the `beforeTimerWake` hook for `reconcileHoldings` / `processHoldingWake`:
 * 1. Owner-timezone active-hours gate for standing duties (sleeps overnight / on non-workdays with
 *    zero model calls and defers to next active window start + deterministic per-bot jitter).
 *    Held-item timers are never blocked by night sleep.
 * 2. Zero-model quiet skip when `quietIfNothingNew=true` on standing duties, checking only this
 *    bot's responsible scope while guaranteeing at least one real look per configured workday.
 * 3. Standing minimum interval guardrail (default 30 min) and fixed 60 min default cadence (no
 *    automatic empty-turn backoff stretching).
 * 4. Per-bot hourly holding wake budget (default 6 wakes/hour, deferring overflow and reporting
 *    `wake budget reached; deferred N` on the next wake).
 */
export function createHoldingTimerPrecheck(
  deps: HoldingTimerPrecheckDeps = {},
): NonNullable<HoldingReconcilerDeps["beforeTimerWake"]> {
  const defaults = readHoldingBudgetConfig();
  const activeHours = deps.activeHours
    ? normalizeActiveHoursConfig(deps.activeHours)
    : readActiveHoursConfig();
  const maxWakesPerBotHour = Math.max(
    1,
    deps.config?.maxWakesPerBotHour ?? defaults.maxWakesPerBotHour,
  );
  const standingMinIntervalMs =
    Math.max(1, deps.config?.standingMinIntervalMinutes ?? defaults.standingMinIntervalMinutes) *
    60_000;
  const deferredByBot = new Map<string, number>();

  return async ({ tx, holding, now }) => {
    const cadenceMinutes = Math.max(1, holding.cadenceMinutes ?? DEFAULT_STANDING_CADENCE_MINUTES);

    if (holding.kind === "standing") {
      const owner = await tx.user.findUnique({
        where: { id: holding.userId },
        select: { timezone: true },
      });
      const timeZone = owner?.timezone ?? "UTC";

      if (!isWithinActiveHours(now, timeZone, activeHours)) {
        const nextWakeAt = nextActiveWindowStart(now, timeZone, activeHours, holding.botId);
        getLogger().info("holding.skipped", {
          holdingId: holding.id,
          botId: holding.botId,
          spaceId: holding.spaceId,
          reason: "night_sleep",
          nextWakeAt: nextWakeAt.toISOString(),
        });
        await deps.onSkipped?.({
          holdingId: holding.id,
          botId: holding.botId,
          spaceId: holding.spaceId,
          nextWakeAt,
          reason: "night_sleep",
        });
        return { decision: "skip", nextWakeAt };
      }

      // Zero-model quiet skip applies only when quietIfNothingNew=true AND at least one real look
      // has already occurred on the current workday in the owner's timezone.
      if (holding.quietIfNothingNew && sameLocalWorkday(holding.lastLookAt, now, timeZone)) {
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
        const since = holding.lastLookAt ?? new Date(now.getTime() - cadenceMinutes * 60_000);
        const scopeChanged = deps.hasScopeUpdate
          ? await deps
              .hasScopeUpdate({ botId: holding.botId, spaceId: holding.spaceId, since, now })
              .catch(() => false)
          : false;
        const hasSomethingNew =
          Boolean(otherActionable) ||
          scopeChanged ||
          (await hasUnrespondedAmbientGroupMessage(tx, { botId: holding.botId, since }));

        if (!hasSomethingNew) {
          const candidateNext = new Date(now.getTime() + cadenceMinutes * 60_000);
          const nextWakeAt = isWithinActiveHours(candidateNext, timeZone, activeHours)
            ? candidateNext
            : nextActiveWindowStart(now, timeZone, activeHours, holding.botId);
          getLogger().info("holding.skipped", {
            holdingId: holding.id,
            botId: holding.botId,
            spaceId: holding.spaceId,
            reason: "nothing_new",
            nextWakeAt: nextWakeAt.toISOString(),
          });
          await deps.onSkipped?.({
            holdingId: holding.id,
            botId: holding.botId,
            spaceId: holding.spaceId,
            nextWakeAt,
            reason: "nothing_new",
          });
          return { decision: "skip", nextWakeAt };
        }
      }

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
