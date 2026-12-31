import { HOLDING_TRIGGER, SIGNAL_POOL_TRIGGER } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ActiveHoursConfig } from "./active-hours.js";
import {
  isWithinActiveHours,
  nextActiveWindowStart,
  normalizeActiveHoursConfig,
  readActiveHoursConfig,
} from "./active-hours.js";
import type { HoldingReconcilerDeps } from "./holding-reconciler.js";
import { DEFAULT_STANDING_CADENCE_MINUTES } from "./holding-tools.js";

export const DEFAULT_MAX_HOLDING_WAKES_PER_BOT_HOUR = 6;
export const DEFAULT_HOLDING_BURST_THRESHOLD = 3;
export const DEFAULT_HOLDING_BURST_WINDOW_MINUTES = 15;
export const DEFAULT_HOLDING_BURST_MIN_SPACING_MINUTES = 10;
export const SAME_BOT_COMPUTER_LEASE_DEFER_MS = 60_000;
const MIN_COMPUTER_LEASE_DEFER_MS = 5_000;

export type HoldingBudgetConfig = {
  maxWakesPerBotHour: number;
  burstThreshold: number;
  burstWindowMinutes: number;
  burstMinSpacingMinutes: number;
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
    burstThreshold: parsePositiveInt(env.HOLDING_BURST_THRESHOLD, DEFAULT_HOLDING_BURST_THRESHOLD),
    burstWindowMinutes: parsePositiveInt(
      env.HOLDING_BURST_WINDOW_MINUTES,
      DEFAULT_HOLDING_BURST_WINDOW_MINUTES,
    ),
    burstMinSpacingMinutes: parsePositiveInt(
      env.HOLDING_BURST_MIN_SPACING_MINUTES,
      DEFAULT_HOLDING_BURST_MIN_SPACING_MINUTES,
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
    nextWakeAt: Date | null;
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
 * 2. An explicit quiet standing check can expire without a wake if nothing changed.
 * 3. Per-bot hourly holding wake budget (default 6 wakes/hour, deferring overflow and reporting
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
  const burstThreshold = Math.max(1, deps.config?.burstThreshold ?? defaults.burstThreshold);
  const burstWindowMs =
    Math.max(1, deps.config?.burstWindowMinutes ?? defaults.burstWindowMinutes) * 60_000;
  const burstMinSpacingMs =
    Math.max(1, deps.config?.burstMinSpacingMinutes ?? defaults.burstMinSpacingMinutes) * 60_000;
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

      if (holding.quietIfNothingNew) {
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
          await deps.onSkipped?.({
            holdingId: holding.id,
            botId: holding.botId,
            spaceId: holding.spaceId,
            nextWakeAt: null,
            reason: "nothing_new",
          });
          return { decision: "skip", nextWakeAt: null };
        }
      }
    }

    // Defer background holding timer wakes while another in-flight run of this exact Bot holds
    // its computer execution lease (avoids self-inflicted ComputerBusyError churn on both team
    // and dedicated computers without blocking sibling bots on the same team computer).
    const activeComputerLease = await tx.computerExecutionLease.findFirst({
      where: {
        botId: holding.botId,
        expiresAt: { gt: now },
      },
      orderBy: [{ expiresAt: "asc" }],
      select: { runId: true, expiresAt: true },
    });
    if (activeComputerLease) {
      const retryAt = new Date(
        Math.max(
          now.getTime() + MIN_COMPUTER_LEASE_DEFER_MS,
          Math.min(
            activeComputerLease.expiresAt.getTime(),
            now.getTime() + SAME_BOT_COMPUTER_LEASE_DEFER_MS,
          ),
        ),
      );
      getLogger().info("holding.deferred_computer_busy", {
        holdingId: holding.id,
        botId: holding.botId,
        spaceId: holding.spaceId,
        blockingRunId: activeComputerLease.runId,
        retryAt: retryAt.toISOString(),
      });
      return { decision: "defer", retryAt };
    }

    const hourCutoffMs = now.getTime() - 60 * 60_000;
    const burstCutoffMs = now.getTime() - burstWindowMs;
    const queryCutoff = new Date(Math.min(hourCutoffMs, burstCutoffMs));
    const recentHoldingRuns = await tx.run.findMany({
      where: {
        spaceId: holding.spaceId,
        botId: holding.botId,
        trigger: { in: [HOLDING_TRIGGER, SIGNAL_POOL_TRIGGER] },
        createdAt: { gt: queryCutoff },
      },
      orderBy: [{ createdAt: "asc" }],
      select: { createdAt: true },
    });
    const hourlyRuns = recentHoldingRuns.filter((run) => run.createdAt.getTime() > hourCutoffMs);
    if (hourlyRuns.length >= maxWakesPerBotHour) {
      const oldest = hourlyRuns[0]!;
      deferredByBot.set(holding.botId, (deferredByBot.get(holding.botId) ?? 0) + 1);
      return {
        decision: "defer",
        retryAt: new Date(oldest.createdAt.getTime() + 60 * 60_000),
      };
    }

    const burstRuns = recentHoldingRuns.filter((run) => run.createdAt.getTime() > burstCutoffMs);
    const latestBurstRun = burstRuns.at(-1);
    if (burstRuns.length >= burstThreshold && latestBurstRun) {
      const nextAllowedMs = latestBurstRun.createdAt.getTime() + burstMinSpacingMs;
      if (nextAllowedMs > now.getTime()) {
        deferredByBot.set(holding.botId, (deferredByBot.get(holding.botId) ?? 0) + 1);
        getLogger().info("holding.deferred_burst", {
          holdingId: holding.id,
          botId: holding.botId,
          spaceId: holding.spaceId,
          burstCount: burstRuns.length,
          retryAt: new Date(nextAllowedMs).toISOString(),
        });
        return {
          decision: "defer",
          retryAt: new Date(nextAllowedMs),
        };
      }
    }

    const notes: string[] = [];
    const deferred = deferredByBot.get(holding.botId) ?? 0;
    if (deferred > 0) {
      deferredByBot.delete(holding.botId);
      notes.push(`wake budget reached; deferred ${deferred}`);
    }
    const wakeNumber = hourlyRuns.length + 1;
    if (maxWakesPerBotHour >= 4 && wakeNumber >= Math.max(3, maxWakesPerBotHour - 1)) {
      notes.push(
        `Holding wake ${wakeNumber} of ${maxWakesPerBotHour} this hour — converge, deliver a concise update, or park/close this item instead of scheduling another short retry.`,
      );
    }
    return notes.length > 0
      ? { decision: "wake", deferredNote: notes.join(" ") }
      : { decision: "wake" };
  };
}
