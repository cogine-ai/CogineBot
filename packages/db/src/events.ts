import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ProductEvent } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { cancelRunsInTransaction } from "./cancel-runs.js";
import type { Prisma, PrismaClient } from "./client.js";
import { expireComputerExecutionLeases } from "./computers.js";
import type { AnswerDelegatedApprovalInput } from "./delegated-approvals.js";
import type { FinalizeRunInput, FinalizeRunResult } from "./events/finalize.js";
import { finalizeRun } from "./events/finalize.js";
import type {
  AnswerRunInput,
  EditOutgoingDraft,
  FinalizeComputerControlReleaseInput,
  FinalizeComputerControlReleaseResult,
  PauseRunForInput,
  PauseRunForTakeover,
  ResolveApprovalBatch,
  RunSecretWriter,
} from "./events/run-input.js";
import {
  answerDelegatedApproval,
  answerRunInput,
  finalizeComputerControlRelease,
  pauseRunForInput,
  pauseRunForTakeover,
} from "./events/run-input.js";
import type { AppendEventInput } from "./events/stream.js";
import {
  appendEvent,
  appendEventInTransaction,
  followThreadEvents,
  mapProductEvent,
  notifyCommittedEvent,
  notifyDelegatedApprovalParent,
  notifyRealtime,
} from "./events/stream.js";
import type {
  ClaimedSteeringMessage,
  ClaimSteeringInput,
  SendUserMessageInput,
  SendUserMessageResult,
} from "./events/user-message.js";
import { claimSteering, sendUserMessage } from "./events/user-message.js";
import type { MemoryCleanupIntent } from "./memory-cleanup.js";
import { hasPendingMemoryCleanup, memoryCleanupIntents } from "./memory-cleanup.js";
import { lockRoutineRetryThread, revokePendingRoutineRetries } from "./routine-retry.js";
import { withTransactionRetry } from "./transaction-retry.js";

export {
  beginRoutineRetryExecution,
  completedRunBlocks,
  type FinalizeRunInput,
  type FinalizeRunResult,
  finalizeRun,
} from "./events/finalize.js";
export {
  type AnswerRunInput,
  type ApprovalBatchResolutionContext,
  answerDelegatedApproval,
  answerRunInput,
  answerWaitingRunWithTextInTransaction,
  type BindWaitingTakeoverControlInput,
  bindWaitingTakeoverControl,
  eligibleWaitingTextAnswer,
  type FinalizeComputerControlReleaseInput,
  type FinalizeComputerControlReleaseResult,
  finalizeComputerControlRelease,
  type PauseRunForInput,
  type PauseRunForTakeover,
  pauseRunForInput,
  pauseRunForTakeover,
  type RunSecretWriter,
  settleReleasedTakeoverCards,
} from "./events/run-input.js";
export {
  type AppendEventInput,
  appendEvent,
  appendEventInTransaction,
  ChangeLatch,
  eventsAfter,
  followThreadEvents,
  notifyRealtime,
  threadTopic,
} from "./events/stream.js";
export {
  type ClaimedSteeringMessage,
  type ClaimSteeringInput,
  claimSteering,
  createPendingSteeringRun,
  installedSlackProviderId,
  MESSAGE_ROUTING_REARMED_REASON,
  MESSAGE_ROUTING_REASON,
  MessageRoutineSelectionChanged,
  MessagingRouteAlreadyChosen,
  type SendUserMessageInput,
  type SendUserMessageResult,
  sendUserMessage,
  TEAMCHAT_AGENT_OWNERSHIP_REASON,
  type TeamChatInstallationGrant,
  type TeamChatMessageClaim,
} from "./events/user-message.js";

export interface ThreadEvents {
  answerDelegatedApproval(
    input: AnswerDelegatedApprovalInput,
  ): Promise<"accepted" | "already_answered" | "conflict">;
  answerRunInput(input: AnswerRunInput): Promise<boolean>;
  append(input: AppendEventInput): Promise<ProductEvent>;
  claimSteering(input: ClaimSteeringInput): Promise<ClaimedSteeringMessage[]>;
  clearThread(input: ClearThreadInput): Promise<ClearThreadResult>;
  beginMemorySave(input: MemorySaveIntentInput): Promise<boolean>;
  finishMemorySave(input: MemorySaveIntentInput): Promise<boolean>;
  settleMemoryCleanup(input: MemoryCleanupSettlement): Promise<MemoryCleanupState>;
  finalizeComputerControlRelease(
    input: FinalizeComputerControlReleaseInput,
  ): Promise<FinalizeComputerControlReleaseResult | false>;
  finalizeRun(input: FinalizeRunInput): Promise<FinalizeRunResult | false>;
  notify(
    threadId: string,
    seq: number,
    firstResponseRunId?: string,
    cancelledRunIds?: string[],
  ): Promise<void>;
  notifyDelegatedApprovalParent(runId: string): Promise<void>;
  pauseRunForInput(input: PauseRunForInput): Promise<boolean>;
  pauseRunForTakeover(input: PauseRunForTakeover): Promise<boolean>;
  sendUserMessage(input: SendUserMessageInput): Promise<SendUserMessageResult>;
  follow(
    threadId: string,
    cursor: number,
    signal?: AbortSignal,
    delegatedApprovalTarget?: { spaceId: string; botId: string },
  ): AsyncGenerator<ProductEvent>;
}

export interface ClearThreadInput {
  spaceId: string;
  threadId: string;
  /** Event author and the bot-scoped target for one-to-one chats. */
  botId: string;
  groupId?: string;
  memoryCleanupExpected?: true;
}

export interface MemorySaveIntentInput {
  spaceId: string;
  threadId: string;
  botId: string;
  token: string;
  generation: number;
}

export interface MemoryCleanupSettlement extends Omit<MemorySaveIntentInput, "generation"> {
  unconfirmed: boolean;
}

export interface MemoryCleanupState {
  memoryCleanupCursor?: number;
  memoryCleanupUnconfirmed?: true;
  memoryCleanupPending: boolean;
}

export interface ClearThreadResult {
  event: ProductEvent;
  cancelledRunIds: string[];
  historyCompactionGeneration: number;
  memoryCleanupUnconfirmed?: true;
  memoryCleanupPending?: boolean;
  cleanup?: MemoryCleanupIntent;
}

export function createThreadEvents(
  prisma: PrismaClient,
  realtime?: RealtimeFanout,
  options: {
    catchUpMs?: number;
    runSecretWriter?: RunSecretWriter;
    resolveApprovalBatch?: ResolveApprovalBatch;
    editOutgoingDraft?: EditOutgoingDraft;
  } = {},
): ThreadEvents {
  return {
    answerDelegatedApproval: (input) =>
      answerDelegatedApproval(prisma, input, realtime, options.resolveApprovalBatch),
    answerRunInput: (input) =>
      answerRunInput(
        prisma,
        input,
        realtime,
        options.runSecretWriter,
        options.resolveApprovalBatch,
        options.editOutgoingDraft,
      ),
    append: (input) => appendEvent(prisma, input, realtime),
    claimSteering: (input) => claimSteering(prisma, input),
    clearThread: (input) => clearThread(prisma, input, realtime),
    beginMemorySave: (input) => beginMemorySave(prisma, input, realtime),
    finishMemorySave: (input) => finishMemorySave(prisma, input, realtime),
    settleMemoryCleanup: (input) => settleMemoryCleanup(prisma, input, realtime),
    finalizeComputerControlRelease: (input) =>
      finalizeComputerControlRelease(prisma, input, realtime),
    finalizeRun: (input) => finalizeRun(prisma, input, realtime),
    notify: async (threadId, seq, firstResponseRunId, cancelledRunIds = []) => {
      await notifyCommittedEvent(prisma, realtime, threadId, seq, firstResponseRunId);
      await Promise.all(
        cancelledRunIds.map((runId) => notifyDelegatedApprovalParent(prisma, realtime, runId)),
      );
    },
    notifyDelegatedApprovalParent: (runId) =>
      notifyDelegatedApprovalParent(prisma, realtime, runId),
    pauseRunForInput: (input) => pauseRunForInput(prisma, input, realtime),
    pauseRunForTakeover: (input) => pauseRunForTakeover(prisma, input, realtime),
    sendUserMessage: (input) => sendUserMessage(prisma, input, realtime),
    follow: (threadId, cursor, signal, delegatedApprovalTarget) =>
      followThreadEvents(
        prisma,
        threadId,
        cursor,
        realtime,
        signal,
        options.catchUpMs,
        delegatedApprovalTarget,
      ),
  };
}

export async function clearThread(
  prisma: PrismaClient,
  input: ClearThreadInput,
  realtime?: RealtimeFanout,
): Promise<ClearThreadResult> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockRoutineRetryThread(tx, input.threadId);
    const thread = await tx.thread.update({
      where: {
        id: input.threadId,
        spaceId: input.spaceId,
        ...(input.groupId ? { groupId: input.groupId } : { botId: input.botId }),
      },
      data: { unread: false },
      select: {
        nextMessageSeq: true,
        historyCompactionGeneration: true,
        memoryCleanupUnconfirmed: true,
        memoryCleanupIntents: true,
      },
    });
    const [memoryConfig] = input.groupId
      ? []
      : await tx.$queryRaw<Array<{ secretId: string }>>`
      SELECT "secretId" FROM space_memory_configs WHERE "spaceId" = ${input.spaceId} FOR SHARE
    `;

    const activeRuns = await tx.run.findMany({
      where: {
        spaceId: input.spaceId,
        threadId: input.threadId,
        ...(input.groupId ? {} : { botId: input.botId }),
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
      select: { id: true, taskId: true },
    });
    const now = new Date();
    const runIds = activeRuns.map((run) => run.id);
    const cleanup: MemoryCleanupIntent | undefined =
      (memoryConfig || input.memoryCleanupExpected) && !input.groupId
        ? {
            token: `clear:${thread.historyCompactionGeneration + 1}`,
            ...(memoryConfig ? { connectionId: memoryConfig.secretId } : {}),
            kind: "clear",
            generations: [
              Math.max(0, thread.historyCompactionGeneration - 1),
              thread.historyCompactionGeneration,
            ],
          }
        : undefined;
    const intents = memoryCleanupIntents(thread.memoryCleanupIntents);
    if (cleanup) intents.push(cleanup);
    const cleanupPending = hasPendingMemoryCleanup(
      intents as unknown as Prisma.JsonValue,
      thread.historyCompactionGeneration + 1,
    );
    await cancelRunsInTransaction(tx, activeRuns, now);
    await revokePendingRoutineRetries(tx, input);
    // Expire as tombstones so a still-open provider screen claim cannot reset fencing to 1.
    await expireComputerExecutionLeases(tx, { runId: { in: runIds } });
    await tx.computer.updateMany({
      where: { executionRunId: { in: runIds } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
    await tx.message.deleteMany({ where: { threadId: input.threadId } });
    await tx.event.deleteMany({ where: { threadId: input.threadId } });
    // nextMessageSeq stays monotonic. Skip deleted history and clear its retry marker.
    await tx.thread.update({
      where: { id: input.threadId },
      data: {
        ...(thread.nextMessageSeq > 0
          ? { historyCompactedUpToSeq: thread.nextMessageSeq - 1 }
          : {}),
        historyCompactionSummary: null,
        historyCompactionGeneration: { increment: 1 },
        historyCompactionRetryAfterSeq: null,
        ...(cleanup ? { memoryCleanupIntents: intents as unknown as Prisma.InputJsonArray } : {}),
      },
    });
    if (input.groupId) {
      await tx.chatGroup.update({ where: { id: input.groupId }, data: { updatedAt: now } });
    } else {
      await tx.bot.update({
        where: { id: input.botId, spaceId: input.spaceId },
        data: { updatedAt: now },
      });
    }
    const event = await appendEventInTransaction(tx, {
      ...input,
      type: "thread.cleared",
      payload: {
        cancelledRunIds: runIds,
        ...(thread.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true } : {}),
        ...(cleanupPending ? { memoryCleanupPending: true } : {}),
      },
    });
    return {
      event,
      cancelledRunIds: runIds,
      historyCompactionGeneration: thread.historyCompactionGeneration,
      ...(thread.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
      memoryCleanupPending: cleanupPending,
      ...(cleanup ? { cleanup } : {}),
    };
  });
  await notifyRealtime(realtime, committed.event.threadId, committed.event.seq);
  await Promise.all(
    committed.cancelledRunIds.map((runId) =>
      notifyDelegatedApprovalParent(prisma, realtime, runId),
    ),
  );
  return {
    event: mapProductEvent(committed.event),
    cancelledRunIds: committed.cancelledRunIds,
    historyCompactionGeneration: committed.historyCompactionGeneration,
    ...(committed.memoryCleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
    memoryCleanupPending: committed.memoryCleanupPending,
    ...(committed.cleanup ? { cleanup: committed.cleanup } : {}),
  };
}

async function changeMemoryCleanup<T>(
  prisma: PrismaClient,
  input: Pick<ClearThreadInput, "spaceId" | "threadId" | "botId">,
  change: (state: { generation: number; intents: MemoryCleanupIntent[]; unconfirmed: boolean }) => {
    intents: MemoryCleanupIntent[];
    unconfirmed?: true;
    result: T;
  },
  realtime?: RealtimeFanout,
): Promise<{ result: T; cursor: number }> {
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const [thread] = await tx.$queryRaw<
        Array<{
          historyCompactionGeneration: number;
          nextEventSeq: number;
          memoryCleanupIntents: Prisma.JsonValue;
          memoryCleanupUnconfirmed: boolean;
        }>
      >`SELECT "historyCompactionGeneration", "nextEventSeq", "memoryCleanupIntents", "memoryCleanupUnconfirmed"
      FROM threads WHERE id = ${input.threadId} AND "spaceId" = ${input.spaceId}
      AND "botId" = ${input.botId} FOR UPDATE`;
      if (!thread) throw new Error("Memory cleanup target is unavailable.");
      const wasPending = hasPendingMemoryCleanup(
        thread.memoryCleanupIntents,
        thread.historyCompactionGeneration,
      );
      const changed = change({
        generation: thread.historyCompactionGeneration,
        intents: memoryCleanupIntents(thread.memoryCleanupIntents),
        unconfirmed: thread.memoryCleanupUnconfirmed,
      });
      const pending = hasPendingMemoryCleanup(
        changed.intents as unknown as Prisma.JsonValue,
        thread.historyCompactionGeneration,
      );
      await tx.thread.update({
        where: { id: input.threadId },
        data: {
          memoryCleanupIntents: changed.intents as unknown as Prisma.InputJsonArray,
          ...(changed.unconfirmed ? { memoryCleanupUnconfirmed: true } : {}),
        },
      });
      const event =
        pending !== wasPending || (changed.unconfirmed && !thread.memoryCleanupUnconfirmed)
          ? await appendEventInTransaction(tx, {
              ...input,
              type: "thread.meta",
              payload: {
                memoryCleanupPending: pending,
                ...(thread.memoryCleanupUnconfirmed || changed.unconfirmed
                  ? { memoryCleanupUnconfirmed: true }
                  : {}),
              },
            })
          : null;
      return { result: changed.result, cursor: event?.seq ?? thread.nextEventSeq - 1, event };
    }),
  );
  if (committed.event)
    await notifyRealtime(realtime, committed.event.threadId, committed.event.seq);
  return { result: committed.result, cursor: committed.cursor };
}

export function beginMemorySave(
  prisma: PrismaClient,
  input: MemorySaveIntentInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  return changeMemoryCleanup(
    prisma,
    input,
    ({ generation, intents }) => ({
      intents:
        generation === input.generation && !intents.some((item) => item.token === input.token)
          ? [...intents, { token: input.token, kind: "save", generations: [input.generation] }]
          : intents,
      result: generation === input.generation,
    }),
    realtime,
  ).then(({ result }) => result);
}

/** A completed save and a concurrent clear decide ownership under the same row lock. */
export function finishMemorySave(
  prisma: PrismaClient,
  input: MemorySaveIntentInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  return changeMemoryCleanup(
    prisma,
    input,
    ({ generation, intents }) => ({
      intents:
        generation === input.generation
          ? intents.filter((item) => item.token !== input.token)
          : intents,
      result: generation !== input.generation && intents.some((item) => item.token === input.token),
    }),
    realtime,
  ).then(({ result }) => result);
}

export function settleMemoryCleanup(
  prisma: PrismaClient,
  input: MemoryCleanupSettlement,
  realtime?: RealtimeFanout,
): Promise<MemoryCleanupState> {
  return changeMemoryCleanup(
    prisma,
    input,
    ({ generation, intents, unconfirmed }) => {
      const ownsIntent = intents.some((item) => item.token === input.token);
      const failed = ownsIntent && input.unconfirmed;
      const remaining = intents.filter((item) => item.token !== input.token);
      return {
        intents: remaining,
        ...(failed ? { unconfirmed: true as const } : {}),
        result: {
          ...(unconfirmed || failed ? { memoryCleanupUnconfirmed: true as const } : {}),
          memoryCleanupPending: hasPendingMemoryCleanup(
            remaining as unknown as Prisma.JsonValue,
            generation,
          ),
        },
      };
    },
    realtime,
  ).then(({ result, cursor }) => ({ ...result, memoryCleanupCursor: cursor }));
}
