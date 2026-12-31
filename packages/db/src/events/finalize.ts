import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  HISTORY_SOURCE_UNAVAILABLE,
  RoutineOfferDraft,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import { isOneShotRoutineCrons, sanitizeJsonValue } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Prisma, PrismaClient } from "../client.js";
import { lockRunHistoryGrant } from "../history-retrieval.js";
import {
  assertRunCanWriteHistory,
  createThreadMessageInTransaction,
  RunHistoryWriteError,
} from "../messages.js";
import { canOfferRoutine } from "../routine-offer.js";
import type {
  RoutineRetryExecutionInput,
  VerifyRoutineRetryNativeSource,
} from "../routine-retry.js";
import {
  firstRoutineRetryExecutionFence,
  lockRoutineRetryExecution,
  planRoutineRetryInTransaction,
  routineRetrySteeringTargetIsCurrent,
} from "../routine-retry.js";
import { clearEndedRunState } from "../run-secrets.js";
import { readRunTimingFields } from "../run-timing.js";
import { withTransactionRetry } from "../transaction-retry.js";
import {
  workPoolDiagnostic,
  writeWorkPoolConclusionInTransaction,
} from "../work-pool-conclusion.js";
import {
  appendEventInTransaction,
  notifyDelegatedApprovalParent,
  notifyRealtime,
} from "./stream.js";
import { createPendingSteeringRun } from "./user-message.js";

export interface FinalizeRunResult {
  continuationRunId: string | null;
  routineRetryAt?: Date;
  historyRevoked?: true;
}

interface FinalizeRunBase {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  taskId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  workPoolFinalText?: string;
}

export type FinalizeRunInput = FinalizeRunBase &
  (
    | {
        outcome: "completed";
        blocks: MessageBlock[];
        confirmedSilent?: boolean;
        routineOffer?: RoutineOfferDraft;
        peerOutcomeText?: string;
        workPoolStopReason?: string;
        routineId?: string;
        markUnread?: boolean;
        /** Cross-chat evidence requires the same live human source under the thread lock. */
        historyGrantSourceId?: string | null;
      }
    | {
        outcome: "failed";
        error: string;
        partialText?: string;
        failureNotice?: string;
        retryRoutine?: boolean;
        unstartedComputerToolId?: string;
        unstartedComputerEffectId?: string;
        routineFailureCause?: string;
      }
  );

/** Fence the first retry start after computer admission and before any attempt work. */
export async function beginRoutineRetryExecution(
  prisma: PrismaClient,
  input: RoutineRetryExecutionInput,
  verifyNativeSource?: VerifyRoutineRetryNativeSource,
): Promise<{
  started: boolean;
  cancellationSeq?: number;
  continuationRunId?: string;
  settledOriginal?: true;
}> {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const decision = await lockRoutineRetryExecution(tx, input, verifyNativeSource);
      if (!decision) return { started: false };
      const fence = firstRoutineRetryExecutionFence(input);
      if (decision.disposition === "attempt") {
        const mark = await tx.run.updateMany({
          where: fence,
          data: { startedAt: input.startedAt },
        });
        return { started: mark.count === 1 };
      }
      const { child } = decision;
      const settledOriginal = decision.disposition === "settle";
      const canContinueSteering = await routineRetrySteeringTargetIsCurrent(tx, child);
      // History writers lock Thread before Run. The prior thread advisory also
      // excludes a concurrent Stop or clear from admitting a replacement.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${child.threadId} FOR UPDATE`;
      const cancelled = await tx.run.updateMany({
        where: fence,
        data: {
          status: "cancelled",
          ...(settledOriginal && { routineRetrySkipped: true }),
          completedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      });
      if (cancelled.count !== 1) return { started: false };
      await clearEndedRunState(tx, [child]);
      await tx.task.update({
        where: {
          id: child.taskId,
          spaceId: child.spaceId,
          userId: child.userId,
          botId: child.botId,
          threadId: child.threadId,
        },
        data: { status: "cancelled" },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: child.spaceId,
        threadId: child.threadId,
        botId: child.botId,
        runId: child.id,
        type: "run.cancelled",
        payload: {},
      });
      const continuationRunId = canContinueSteering
        ? await createPendingSteeringRun(tx, child)
        : null;
      return {
        started: false,
        cancellationSeq: event.seq,
        ...(settledOriginal && { settledOriginal: true as const }),
        ...(continuationRunId ? { continuationRunId } : {}),
      };
    }),
  );
}

export async function finalizeRun(
  prisma: PrismaClient,
  input: FinalizeRunInput,
  realtime?: RealtimeFanout,
): Promise<FinalizeRunResult | false> {
  const committed = await withTransactionRetry(() => finalizeRunOnce(prisma, input));
  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  await notifyDelegatedApprovalParent(prisma, realtime, input.runId);
  const timing = await readRunTimingFields(prisma, input.runId);
  if (committed.firstResponse) {
    getLogger().info("run.first_response", { "run.id": input.runId, ...timing });
  }
  getLogger().info("run.finished", {
    "run.id": input.runId,
    "run.outcome": input.outcome,
    ...timing,
    "space.id": input.spaceId,
    "thread.id": input.threadId,
    "bot.id": input.botId,
  });
  return {
    continuationRunId: committed.continuationRunId,
    ...(committed.routineRetryAt ? { routineRetryAt: committed.routineRetryAt } : {}),
    ...(committed.historyRevoked ? { historyRevoked: true } : {}),
  };
}

/** Stamps one turn-level wall-clock duration on the final tool block. */
export function completedRunBlocks(
  blocks: MessageBlock[],
  startedAt: Date | null,
  completedAt: Date,
): MessageBlock[] {
  if (!startedAt) return blocks;
  const durationMs = completedAt.getTime() - startedAt.getTime();
  if (!Number.isFinite(durationMs) || durationMs < 0) return blocks;
  const index = blocks.findLastIndex((block) => block.kind === "steps");
  if (index < 0) return blocks;
  return blocks.map((block, blockIndex) =>
    blockIndex === index && block.kind === "steps"
      ? { ...block, durationMs: Math.round(durationMs) }
      : block,
  );
}

async function finalizeRunOnce(
  prisma: PrismaClient,
  input: FinalizeRunInput,
): Promise<{
  threadId: string;
  seq: number;
  continuationRunId: string | null;
  firstResponse: boolean;
  routineRetryAt?: Date;
  historyRevoked: boolean;
} | null> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const candidate =
      input.outcome === "completed" && input.routineId
        ? await tx.routine.findFirst({
            where: {
              id: input.routineId,
              spaceId: input.spaceId,
              botId: input.botId,
              latestRunId: input.runId,
              active: true,
              nextRunAt: null,
              autoCompletedRunId: { not: null },
            },
            select: { id: true, crons: true, autoCompletedRunId: true },
          })
        : null;
    const oneShot = candidate && isOneShotRoutineCrons(candidate.crons) ? candidate : null;
    // Timer producers take the Routine row before writing Run or Thread.
    if (oneShot) await tx.$queryRaw`SELECT id FROM routines WHERE id = ${oneShot.id} FOR UPDATE`;
    const [target] = await tx.$queryRaw<
      {
        teamBotId: string | null;
        memberBotId: string | null;
        memberGrant: string | null;
        userId: string;
        retiredMemberBotId: string | null;
      }[]
    >`SELECT "teamBotId", "memberBotId", "memberGrant", "userId", "retiredMemberBotId" FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    if (
      target?.retiredMemberBotId ||
      (target?.memberBotId && (target.memberBotId !== input.botId || !target.memberGrant))
    )
      return null;
    if (target?.teamBotId) {
      if (target.teamBotId !== input.botId) return null;
      const readers = await tx.$queryRaw<
        unknown[]
      >`SELECT 1 FROM team_readers r JOIN runs w ON w."threadId"=r."threadId"
        AND w."userId"=r."userId" AND w."memberGrant"=r."grant" WHERE w.id=${input.runId} AND r."threadId"=${input.threadId} FOR SHARE OF r`;
      if (!readers.length) return null;
    }
    let writableRun: Awaited<ReturnType<typeof assertRunCanWriteHistory>>;
    try {
      writableRun = await assertRunCanWriteHistory(tx, input.runId);
    } catch (error) {
      if (error instanceof RunHistoryWriteError) return null;
      throw error;
    }
    if (!writableRun) return null;
    const historyRevoked =
      input.outcome === "completed" &&
      input.historyGrantSourceId !== undefined &&
      !(await lockRunHistoryGrant(tx, {
        id: input.runId,
        spaceId: input.spaceId,
        userId: writableRun.userId,
        threadId: input.threadId,
        sourceMessageId: input.historyGrantSourceId,
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      }));
    const pool = writableRun.trigger === WORK_POOL_TRIGGER;
    const error =
      input.outcome === "failed"
        ? pool
          ? workPoolDiagnostic(input.error)
          : input.error
        : pool && input.workPoolStopReason
          ? workPoolDiagnostic(input.workPoolStopReason)
          : null;
    const now = new Date();
    const terminal = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        taskId: input.taskId,
        ...(target?.memberBotId && { userId: target.userId, memberGrant: target.memberGrant }),
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: input.outcome,
        confirmedSilent:
          input.outcome === "completed" &&
          input.confirmedSilent === true &&
          !historyRevoked &&
          input.blocks.length === 0,
        error,
        ...(pool && {
          workPoolFinalText:
            !historyRevoked && input.workPoolFinalText
              ? workPoolDiagnostic(input.workPoolFinalText) || null
              : null,
        }),
        ...(input.outcome === "failed" &&
          input.routineFailureCause && { routineFailureCause: input.routineFailureCause }),
        ...(input.outcome === "completed" &&
          input.peerOutcomeText !== undefined && {
            peerOutcomeText: historyRevoked ? "" : input.peerOutcomeText,
          }),
        completedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    if (terminal.count !== 1) return null;
    await clearEndedRunState(tx, [
      { id: input.runId, userId: writableRun.userId, spaceId: input.spaceId },
    ]);

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: {
        status: input.outcome,
        error,
        finishedAt: now,
      },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to finalize");

    const task = await tx.task.updateMany({
      where: {
        id: input.taskId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
      },
      data: { status: input.outcome },
    });
    if (task.count !== 1) throw new Error("Run task was not available to finalize");

    let completedMessageId: string | undefined;
    let firstResponse = false;
    const partialText =
      input.outcome === "failed" && input.partialText?.trim() ? input.partialText : undefined;
    const failureNotice =
      input.outcome === "failed" && !partialText ? input.failureNotice?.trim() : undefined;
    const failureText = partialText || failureNotice;
    const blocks: MessageBlock[] = pool
      ? []
      : input.outcome === "completed"
        ? historyRevoked
          ? [{ kind: "text", text: HISTORY_SOURCE_UNAVAILABLE }]
          : completedRunBlocks(input.blocks, writableRun.startedAt, now).slice()
        : failureText
          ? [
              {
                kind: "text",
                text: sanitizeJsonValue(failureText.replaceAll("\0", "\uFFFD")),
              },
            ]
          : [];
    if (input.outcome === "completed" && input.routineOffer && !historyRevoked) {
      const offer = RoutineOfferDraft.safeParse(input.routineOffer);
      const last = blocks.findLastIndex(
        (block) => block.kind === "text" && !!block.text.trim() && !block.pageCardFallbackFor,
      );
      const answer = blocks[last];
      if (
        offer.success &&
        answer?.kind === "text" &&
        (await canOfferRoutine(tx, {
          userId: writableRun.userId,
          spaceId: input.spaceId,
          botId: input.botId,
          threadId: input.threadId,
        }))
      ) {
        blocks[last] = {
          ...answer,
          routineOffer: { status: "pending", draft: offer.data },
        };
      }
    }
    if (blocks.length > 0) {
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "bot",
        blocks,
        botId: input.botId,
        // A service notice is not work the model performed. It must not preclude a retry.
        runId: failureNotice ? undefined : input.runId,
        markUnread:
          Boolean(failureNotice) ||
          (input.outcome === "completed" && (historyRevoked || input.markUnread)),
      });
      if (input.outcome === "completed") completedMessageId = message.id;
      const response = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: failureNotice ? undefined : input.runId,
        payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
      });
      firstResponse = response.firstResponse;
    }
    if (oneShot && !historyRevoked) {
      const consumed = await tx.routine.updateMany({
        where: {
          id: oneShot.id,
          spaceId: input.spaceId,
          userId: writableRun.userId,
          botId: input.botId,
          latestRunId: input.runId,
          active: true,
          nextRunAt: null,
          crons: { equals: oneShot.crons },
          autoCompletedRunId: oneShot.autoCompletedRunId,
        },
        data: { active: false, lastRunAt: now },
      });
      if (consumed.count === 1) {
        await appendEventInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          botId: input.botId,
          runId: input.runId,
          type: "routine.updated",
          payload: { routineId: oneShot.id, active: false },
        });
      }
    }
    if (pool) await writeWorkPoolConclusionInTransaction(tx, input);
    const lastEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: input.outcome === "completed" ? "run.completed" : "run.failed",
      runId: input.runId,
      payload:
        input.outcome === "completed"
          ? completedMessageId
            ? { messageId: completedMessageId }
            : {}
          : {
              ...(pool ? {} : { error }),
              ...(input.retryRoutine && input.unstartedComputerToolId
                ? {
                    unstartedComputerToolId: input.unstartedComputerToolId,
                    ...(input.unstartedComputerEffectId && {
                      unstartedComputerEffectId: input.unstartedComputerEffectId,
                    }),
                  }
                : {}),
            },
    });
    let routineRetryAt =
      input.outcome === "failed" && input.retryRoutine
        ? await planRoutineRetryInTransaction(tx, input.runId, now)
        : undefined;
    await tx.event.deleteMany({
      where: { runId: input.runId, type: { in: ["thread.progress", "run.activity"] } },
    });
    if (input.outcome === "completed") {
      await tx.steeringMessage.deleteMany({
        where: { runId: input.runId, claimedAt: { not: null } },
      });
      await tx.steeringMessage.updateMany({
        where: { runId: input.runId },
        data: { runId: null },
      });
    } else {
      const { sourceMessage } = await tx.run.findUniqueOrThrow({
        where: { id: input.runId },
        select: { sourceMessage: { select: { seq: true } } },
      });
      // A continuation's source is the newest steering it was created for. Only newer
      // messages justify another run after failure, even if setup failed before claiming.
      await tx.steeringMessage.updateMany({
        where: {
          runId: input.runId,
          message: sourceMessage ? { seq: { gt: sourceMessage.seq } } : undefined,
        },
        data: { runId: null },
      });
    }
    const continuationRunId = await createPendingSteeringRun(tx, input);
    if (continuationRunId && routineRetryAt) {
      await tx.run.update({ where: { id: input.runId }, data: { routineRetryAt: null } });
      routineRetryAt = undefined;
    }
    if (target?.teamBotId)
      await tx.teamReader.updateMany({
        where: { threadId: input.threadId },
        data: { unread: true },
      });
    else if (!target?.memberBotId)
      await tx.bot.update({ where: { id: input.botId }, data: { updatedAt: now } });
    return {
      threadId: lastEvent.threadId,
      seq: lastEvent.seq,
      continuationRunId,
      firstResponse,
      routineRetryAt,
      historyRevoked,
    };
  });
}
