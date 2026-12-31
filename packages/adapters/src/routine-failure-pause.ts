import {
  intervalUsesAnchor,
  isOneShotRoutineCrons,
  normalizeRunError,
  sanitizeRunErrorDetails,
} from "@rakazo/core";
import type { PrismaClient, Routine, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  lockActiveRoutineGroup,
  lockMemberGrant,
  Prisma,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { routineTimerNonce } from "./routine-coalescing.js";
import { publishRoutineTiming, routineTimingEvent } from "./routine-timing.js";

const PAUSE_AFTER = 5;
const BILLING_PAUSE_AFTER = 2;
export const ROUTINE_MODEL_CONNECTION_FAILURE = "setup:model-connection";
export const ROUTINE_MODEL_MISSING = "setup:model-missing";
export const ROUTINE_BILLING_FAILURE = "provider:insufficient_balance";

function pauseAfterForCause(cause: string): number {
  return cause === ROUTINE_BILLING_FAILURE ? BILLING_PAUSE_AFTER : PAUSE_AFTER;
}

type RunScope = {
  id: string;
  routineId: string;
  userId: string;
  spaceId: string;
  botId: string;
  threadId: string;
  memberGrant?: string | null;
  retryOfRunId: string | null;
};

type FailurePauseDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify">;
};

const routineSelect = {
  id: true,
  spaceId: true,
  userId: true,
  botId: true,
  threadId: true,
  memberThreadId: true,
  name: true,
  crons: true,
  intervalBased: true,
  intervalAnchorAt: true,
  nextRunAt: true,
  failurePausedAt: true,
};
type FailureRoutine = Pick<Routine, keyof typeof routineSelect>;

async function failingStreak(
  db: Pick<PrismaClient, "run" | "$queryRaw">,
  routine: FailureRoutine,
  sourceId: string,
  memberGrant?: string | null,
): Promise<{ reason: string; failedRuns: number } | null> {
  const prefix = routineTimerNonce(routine.id, "");
  const since = routine.failurePausedAt;
  const source = await db.run.findFirst({
    where: {
      id: sourceId,
      routineId: routine.id,
      userId: routine.userId,
      spaceId: routine.spaceId,
      botId: routine.botId,
      ...(memberGrant && { threadId: routine.memberThreadId!, memberGrant }),
      trigger: "routine",
      status: "failed",
      retryOfRunId: null,
      clientNonce: { startsWith: prefix },
      ...(since && { createdAt: { gt: since } }),
    },
    select: { id: true },
  });
  if (!source) return null;

  // Read roots and retries in one snapshot. A retry replaces its parent's
  // outcome without moving the occurrence forward in the schedule's history.
  const rounds = await db.$queryRaw<
    Array<{ status: string; cause: string | null; error: string | null; retryAt: Date | null }>
  >`
    SELECT COALESCE(retry.status, root.status) AS status,
           CASE WHEN retry.id IS NULL THEN root."routineFailureCause"
                ELSE retry."routineFailureCause" END AS cause,
           CASE WHEN retry.id IS NULL THEN root.error ELSE retry.error END AS error,
           root."routineRetryAt" AS "retryAt"
    FROM runs root
    LEFT JOIN runs retry ON retry."retryOfRunId" = root.id
      AND retry."routineId" = root."routineId" AND retry."spaceId" = root."spaceId"
      AND retry."userId" = root."userId" AND retry."botId" = root."botId"
      AND retry."threadId" = root."threadId" AND retry.trigger = 'routine'
      AND retry."memberGrant" IS NOT DISTINCT FROM root."memberGrant"
      AND NOT retry."routineRetrySkipped"
    WHERE root."routineId" = ${routine.id} AND root."userId" = ${routine.userId}
      AND root."spaceId" = ${routine.spaceId} AND root."botId" = ${routine.botId}
      ${memberGrant ? Prisma.sql`AND root."threadId" = ${routine.memberThreadId} AND root."memberGrant" = ${memberGrant}` : Prisma.empty}
      AND root.trigger = 'routine' AND root."retryOfRunId" IS NULL
      AND starts_with(root."clientNonce", ${prefix})
      AND root.status <> 'cancelled' AND retry.status IS DISTINCT FROM 'cancelled'
      ${since ? Prisma.sql`AND root."createdAt" > ${since}` : Prisma.empty}
    ORDER BY root."createdAt" DESC, root.id DESC
    LIMIT ${PAUSE_AFTER}
  `;
  const newest = rounds[0];
  if (!newest?.cause || !newest.error) return null;
  const failedRuns = pauseAfterForCause(newest.cause);
  const window = rounds.slice(0, failedRuns);
  if (
    window.length < failedRuns ||
    !window.every(
      (round) =>
        round.status === "failed" && round.retryAt === null && round.cause === newest.cause,
    )
  )
    return null;
  if (newest.cause === ROUTINE_MODEL_CONNECTION_FAILURE)
    return { reason: "Check or reconnect the selected model in Settings.", failedRuns };
  if (newest.cause === ROUTINE_MODEL_MISSING)
    return { reason: "Connect a model in Settings.", failedRuns };
  if (newest.cause === ROUTINE_BILLING_FAILURE)
    return {
      reason: memberGrant
        ? "Top up your account or switch models in Settings."
        : `${normalizeRunError(newest.error).summary} Top up your account or switch models in Settings.`,
      failedRuns,
    };
  return { reason: normalizeRunError(newest.error).summary, failedRuns };
}

export async function pauseRoutineAfterRepeatedFailures(
  deps: FailurePauseDeps,
  run: RunScope,
  now?: Date,
): Promise<void> {
  const where = {
    id: run.routineId,
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    active: true,
    memberThreadId: run.memberGrant ? run.threadId : null,
    bot: {
      spaceId: run.spaceId,
      archivedAt: null,
      ...(run.memberGrant
        ? { sharedChat: false, teamAccessKey: { not: null } }
        : { userId: run.userId }),
    },
  };
  const source = run.retryOfRunId ?? run.id;
  const repeating = (row: FailureRoutine | null): row is FailureRoutine =>
    Boolean(row?.crons.length && !isOneShotRoutineCrons(row.crons));
  try {
    const routine = await deps.prisma.routine.findFirst({ where, select: routineSelect });
    if (
      !repeating(routine) ||
      !(await failingStreak(deps.prisma, routine, source, run.memberGrant))
    )
      return;

    const paused = await deps.prisma.$transaction(async (tx) => {
      if (run.memberGrant) await lockMemberGrant(tx, run, run.threadId, run.memberGrant);
      await tx.$queryRaw`SELECT id FROM routines WHERE id = ${routine.id} FOR UPDATE`;
      const current = await tx.routine.findFirst({ where, select: routineSelect });
      if (!repeating(current)) return null;
      const streak = await failingStreak(tx, current, source, run.memberGrant);
      if (!streak) return null;
      const updated = await tx.routine.updateMany({
        where,
        data: {
          active: false,
          nextRunAt: null,
          ...(intervalUsesAnchor(current.crons, current.intervalBased) && {
            intervalAnchorAt: current.nextRunAt ?? current.intervalAnchorAt,
          }),
          latestRunId: null,
          autoCompletedRunId: null,
          failurePausedAt: now ?? new Date(),
          failurePaused: true,
        },
      });
      if (updated.count !== 1) return null;
      const event = run.memberGrant
        ? await appendEventInTransaction(tx, routineTimingEvent(current, run.threadId, false))
        : null;
      return { routine: current, ...streak, event };
    });
    if (paused?.event)
      await deps.events.notify(paused.event.threadId, paused.event.seq).catch(() => undefined);
    if (paused)
      await tellRoutineOwner(
        deps,
        paused.routine,
        paused.reason,
        paused.failedRuns,
        run.memberGrant,
      );
  } catch {
    getLogger().warn("routine.failure_pause_failed", { routineId: run.routineId });
  }
}

async function tellRoutineOwner(
  deps: FailurePauseDeps,
  routine: FailureRoutine,
  reason: string,
  failedRuns: number,
  memberGrant?: string | null,
) {
  const direct = routine.memberThreadId
    ? { id: routine.memberThreadId, spaceId: routine.spaceId, userId: routine.userId }
    : await deps.prisma.thread.findFirst({
        where: {
          botId: routine.botId,
          spaceId: routine.spaceId,
          userId: routine.userId,
          groupId: null,
        },
        select: { id: true, spaceId: true, userId: true },
      });
  const notice = deps.prisma
    .$transaction(async (tx) => {
      if (memberGrant && direct) await lockMemberGrant(tx, routine, direct.id, memberGrant);
      const threadId =
        !memberGrant && (await lockActiveRoutineGroup(tx, routine)) ? routine.threadId : direct?.id;
      if (!threadId) return null;
      const name = sanitizeRunErrorDetails(routine.name)
        .replace(/[\r\n]/g, " ")
        .replace(/[\\`*_{}[\]<>()#!]/g, "\\$&");
      const blocks = [
        {
          kind: "text" as const,
          text: `I paused “${name}” after ${failedRuns} scheduled runs failed for the same reason. ${reason}\n\nAfter fixing it, resume in Routines or ask me in the original chat.`,
        },
      ];
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        botId: routine.botId,
        role: "bot",
        blocks,
      });
      return appendEventInTransaction(tx, {
        spaceId: routine.spaceId,
        threadId,
        botId: routine.botId,
        type: "thread.message.created",
        payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
      });
    })
    .then(async (event) => {
      if (event) await deps.events.notify(event.threadId, event.seq);
    })
    .catch(() => {
      getLogger().warn("routine.failure_pause_notice_failed", { routineId: routine.id });
    });
  await Promise.all([
    notice,
    !memberGrant && direct && publishRoutineTiming(deps.events, routine, direct, false),
  ]);
}
