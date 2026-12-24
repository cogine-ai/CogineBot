import type { Prisma, PrismaClient } from "@rakazo/db";

/** Maximum outbound peer dispatches from a single autonomous (non-user) run. */
export const BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN = 2;

/** Maximum bot_message runs across a Space within an unattended 60-minute window. */
export const BOT_MESSAGE_SPACE_UNATTENDED_BUDGET = 30;

/** Sliding horizon for the unattended bot-to-bot budget so 24/7 routines never permanently deadlock. */
export const BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS = 60 * 60_000;

/** 24-hour unattended safety ceiling across a Space to bound broken multi-day loops. */
export const BOT_MESSAGE_SPACE_DAILY_UNATTENDED_BUDGET = 180;
export const BOT_MESSAGE_SPACE_DAILY_UNATTENDED_WINDOW_MS = 24 * 60 * 60_000;

/** Rolling safety ceiling across a Space even if multiple user turns arrive rapidly. */
export const BOT_MESSAGE_SPACE_ROLLING_LIMIT = 60;
export const BOT_MESSAGE_SPACE_ROLLING_WINDOW_MS = 15 * 60_000;

/** Window during which a billing/credit exhaustion failure trips the Space circuit breaker. */
export const BILLING_BREAKER_WINDOW_MS = 30 * 60_000;

/** Owner-initiated web/voice triggers that reset the unattended Space budget. */
export const HUMAN_BOT_MESSAGE_TRIGGERS = ["user", "follow_up", "call_end"] as const;

const AUTONOMOUS_BOT_MESSAGE_TRIGGERS = new Set([
  "bot_message",
  "holding",
  "cloud_agent",
  "routine",
]);

export const BILLING_PAUSE_NOTICE_MARKER = "model provider reported insufficient balance";

/**
 * Classify unrecoverable provider credit/balance exhaustion errors (such as HTTP 402
 * `insufficient_balance_error` or `insufficient_quota`) that must trip the Space breaker
 * instead of retrying autonomously.
 */
export function isBillingExhaustedError(error: string | null | undefined): boolean {
  if (!error) return false;
  const text = error.toLowerCase();
  if (
    text.includes("insufficient_balance_error") ||
    text.includes("insufficient balance") ||
    text.includes("insufficient_quota") ||
    text.includes("exceeded your current quota") ||
    text.includes("credit balance is too low") ||
    text.includes("credits depleted") ||
    text.includes("out of credits")
  ) {
    return true;
  }
  return /\b402\b/.test(text) && /(balance|credit|quota|payment|billing|insufficient)/.test(text);
}

export function isAutonomousBotMessageTrigger(trigger: string | null | undefined): boolean {
  return Boolean(trigger && AUTONOMOUS_BOT_MESSAGE_TRIGGERS.has(trigger));
}

export function formatBillingPauseNotice(title: string | null | undefined): string {
  const clean = title?.trim();
  const label = clean ? `“${clean}”` : "an item on my list";
  return `Paused follow-up on ${label} because the ${BILLING_PAUSE_NOTICE_MARKER}. Top up or switch models, then ask me to resume.`;
}

type GuardrailDb = Partial<Pick<PrismaClient, "run" | "message">> | Prisma.TransactionClient;

/**
 * Returns true when a Space has a recent billing/credit exhaustion failure within
 * `BILLING_BREAKER_WINDOW_MS` with no subsequent completed run in that Space.
 * Any completed run after the failure automatically resets the breaker.
 */
export async function hasRecentSpaceBillingExhaustion(
  db: GuardrailDb,
  spaceId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const runModel = db.run as
    | {
        findMany?: PrismaClient["run"]["findMany"];
        findFirst?: PrismaClient["run"]["findFirst"];
      }
    | undefined;
  if (typeof runModel?.findMany !== "function" || typeof runModel?.findFirst !== "function") {
    return false;
  }

  const windowStart = new Date(now.getTime() - BILLING_BREAKER_WINDOW_MS);
  const recentFailures = await runModel.findMany({
    where: {
      spaceId,
      status: "failed",
      updatedAt: { gte: windowStart },
    },
    orderBy: [{ updatedAt: "desc" }],
    take: 10,
    select: { error: true, updatedAt: true },
  });

  const latestBillingFailure = recentFailures.find((row) => isBillingExhaustedError(row.error));
  if (!latestBillingFailure) return false;

  const recovery = await runModel.findFirst({
    where: {
      spaceId,
      status: "completed",
      updatedAt: { gt: latestBillingFailure.updatedAt },
    },
    select: { id: true },
  });

  return recovery === null;
}

export type BotMessageGuardrailResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "billing_exhausted" | "autonomous_fanout" | "space_budget";
      error: string;
    };

/**
 * Enforce anti-storm and billing-breaker guardrails before committing a `message_bot` delivery.
 * Terminal replies back to the original requester (`returnsToSender`) bypass fanout and space
 * budgets so in-flight delegated tasks can still settle cleanly, unless the Space billing breaker
 * is tripped.
 */
export async function checkBotMessageGuardrails(
  tx: GuardrailDb,
  input: {
    spaceId: string;
    threadId: string;
    runId: string;
    trigger?: string | null;
    returnsToSender: boolean;
    now?: Date;
  },
): Promise<BotMessageGuardrailResult> {
  const now = input.now ?? new Date();

  // 1. Billing circuit breaker stops all peer dispatches (even replies) from hammering a 402 wall.
  if (await hasRecentSpaceBillingExhaustion(tx, input.spaceId, now)) {
    return {
      allowed: false,
      reason: "billing_exhausted",
      error:
        "bot-to-bot messaging is paused because the model provider recently reported insufficient balance; report back to the user after credits are restored or the model is changed",
    };
  }

  if (input.returnsToSender) return { allowed: true };

  // 2. Cap fan-out per autonomous run to prevent 1 -> N exponential amplification across bots.
  const messageModel = tx.message as { count?: PrismaClient["message"]["count"] } | undefined;
  if (isAutonomousBotMessageTrigger(input.trigger) && typeof messageModel?.count === "function") {
    const sentInRun = await messageModel.count({
      where: {
        threadId: input.threadId,
        runId: input.runId,
        role: "bot",
        blocks: {
          array_contains: [{ kind: "bot_message_sent" }],
        },
      },
    });
    if (sentInRun >= BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN) {
      return {
        allowed: false,
        reason: "autonomous_fanout",
        error: `autonomous turn limit reached (${BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN} teammate messages per autonomous turn); summarize progress or wait for replies instead of broadcasting to more bots`,
      };
    }
  }

  // 3. Enforce Space-level unattended budget (since latest user run) + rolling window safety cap.
  const runModel = tx.run as
    | {
        findFirst?: PrismaClient["run"]["findFirst"];
        count?: PrismaClient["run"]["count"];
      }
    | undefined;
  if (typeof runModel?.count === "function" && typeof runModel?.findFirst === "function") {
    const rollingWindowStart = new Date(now.getTime() - BOT_MESSAGE_SPACE_ROLLING_WINDOW_MS);
    const rollingCount = await runModel.count({
      where: {
        spaceId: input.spaceId,
        trigger: "bot_message",
        createdAt: { gte: rollingWindowStart },
      },
    });

    if (rollingCount >= BOT_MESSAGE_SPACE_ROLLING_LIMIT) {
      return {
        allowed: false,
        reason: "space_budget",
        error: `space bot-to-bot rate limit reached (${BOT_MESSAGE_SPACE_ROLLING_LIMIT} messages in 15 minutes); stop messaging other bots and report back to the user`,
      };
    }

    // Direct owner IM messages ("messaging" with no ExternalMessage from team-chat-bridge)
    // and owner web/voice turns (origin: "human", excluding autonomous group_handoff follow-ups)
    // reset the unattended budget; third-party bots and external senders cannot reset it.
    const latestHumanRun = await runModel.findFirst({
      where: {
        spaceId: input.spaceId,
        origin: "human",
        OR: [
          { trigger: { in: [...HUMAN_BOT_MESSAGE_TRIGGERS] } },
          { trigger: "messaging", externalMessage: { is: null } },
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      select: { createdAt: true },
    });

    // Clamp future timestamps (clock skew) so a skewed row cannot zero out counts.
    const latestHumanMs = latestHumanRun
      ? Math.min(latestHumanRun.createdAt.getTime(), now.getTime())
      : null;

    const unattendedWindowFloorMs = now.getTime() - BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS;
    const boundedByHumanRun = latestHumanMs !== null && latestHumanMs > unattendedWindowFloorMs;
    const unattendedSince = new Date(boundedByHumanRun ? latestHumanMs : unattendedWindowFloorMs);

    const unattendedCount = await runModel.count({
      where: {
        spaceId: input.spaceId,
        trigger: "bot_message",
        createdAt: { gte: unattendedSince },
      },
    });

    if (unattendedCount >= BOT_MESSAGE_SPACE_UNATTENDED_BUDGET) {
      const windowLabel = boundedByHumanRun
        ? "since the last user message"
        : `in the last ${Math.round(BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS / 60_000)} minutes`;
      return {
        allowed: false,
        reason: "space_budget",
        error: `space unattended bot-to-bot budget reached (${BOT_MESSAGE_SPACE_UNATTENDED_BUDGET} messages ${windowLabel}); stop messaging other bots and summarize status to the user`,
      };
    }

    // When unattended longer than 1 hour, enforce a 24-hour ceiling so broken multi-day loops
    // cannot burn tokens indefinitely while healthy 24/7 routines still run comfortably.
    if (!boundedByHumanRun) {
      const dailyWindowFloorMs = now.getTime() - BOT_MESSAGE_SPACE_DAILY_UNATTENDED_WINDOW_MS;
      const dailySince = new Date(
        latestHumanMs !== null && latestHumanMs > dailyWindowFloorMs
          ? latestHumanMs
          : dailyWindowFloorMs,
      );
      const dailyUnattendedCount = await runModel.count({
        where: {
          spaceId: input.spaceId,
          trigger: "bot_message",
          createdAt: { gte: dailySince },
        },
      });
      if (dailyUnattendedCount >= BOT_MESSAGE_SPACE_DAILY_UNATTENDED_BUDGET) {
        return {
          allowed: false,
          reason: "space_budget",
          error: `space 24-hour unattended bot-to-bot budget reached (${BOT_MESSAGE_SPACE_DAILY_UNATTENDED_BUDGET} messages); stop messaging other bots and summarize status to the user`,
        };
      }
    }
  }

  return { allowed: true };
}
