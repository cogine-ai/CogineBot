import type { MessageBlock } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { askUserBatchQuestions } from "@rakazo/core";
import type { Prisma, PrismaClient } from "./client.js";
import { withTransactionRetry } from "./transaction-retry.js";

export async function findPendingAsk(
  tx: Pick<Prisma.TransactionClient, "message">,
  input: { threadId: string; runId: string },
) {
  const messages = await tx.message.findMany({
    where: {
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
    orderBy: { seq: "desc" },
    take: 50,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const parsed = MessageBlockSchema.array().safeParse(message.blocks);
    if (!parsed.success) continue;
    const pendingAsk = parsed.data.find(
      (block) => block.kind === "ask" && block.status !== "answered",
    );
    if (pendingAsk?.kind === "ask")
      return {
        messageId: message.id,
        pendingAsk,
        blocks: parsed.data,
        grouped: Boolean(askUserBatchQuestions(parsed.data)),
      };
  }
  return null;
}

/** Group turns use channel inputs and their own outputs, never private thread history. */
export function loadRunHistoryMessages(
  prisma: PrismaClient,
  run: {
    id: string;
    threadId: string;
    botId: string;
    trigger?: string;
    sourceMessageId?: string | null;
  },
  limit: number,
  channelId?: string,
  taskOnly = false,
) {
  return prisma.message.findMany({
    where: {
      threadId: run.threadId,
      // A private helper instruction must never become a new instruction to the parent on replay.
      NOT: { blocks: { array_contains: [{ subagentReply: {} }] } },
      AND: [
        ...(run.trigger === WORK_POOL_TRIGGER || taskOnly
          ? [
              {
                OR: [
                  { runId: run.id },
                  ...(run.sourceMessageId ? [{ id: run.sourceMessageId }] : []),
                ],
              },
            ]
          : []),
        ...(channelId
          ? [
              {
                OR: [
                  {
                    role: "user",
                    blocks: { array_contains: [{ kind: "channel_message", channelId }] },
                  },
                  { role: "bot", runId: run.id },
                ],
              },
            ]
          : []),
      ],
    },
    orderBy: { seq: "desc" },
    take: limit,
    select: {
      id: true,
      threadId: true,
      seq: true,
      role: true,
      botId: true,
      authorUserId: true,
      runId: true,
      blocks: true,
      createdAt: true,
      replyToMessageId: true,
      replyQuote: true,
      replyTo: { select: { id: true, threadId: true, role: true, botId: true, blocks: true } },
      steeringMessages: {
        where: { OR: [{ botId: run.botId }, { runId: null }, { claimedAt: null }] },
        select: { botId: true, runId: true, claimedAt: true },
      },
    },
  });
}

/** Inbound teammate messages linked to a delivery, including legacy source links. */
export function loadDirectPeerInputs(
  db: Pick<PrismaClient, "message">,
  run: { id: string; threadId: string; sourceMessageId?: string | null },
) {
  return db.message.findMany({
    where: {
      threadId: run.threadId,
      role: "user",
      authorUserId: null,
      OR: [{ runId: run.id }, ...(run.sourceMessageId ? [{ id: run.sourceMessageId }] : [])],
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true, clientNonce: true, replyToMessageId: true },
  });
}

export interface CreateThreadMessageInput {
  threadId: string;
  role: "user" | "bot" | "system";
  blocks: MessageBlock[];
  /** Set only by a server path that authenticated the author of a user message. */
  authorUserId?: string;
  botId?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  runId?: string;
  clientNonce?: string;
  markUnread?: boolean;
  /** Terminal echo after the run is already cancelled. Every other write stays rejected. */
  allowCancelledRun?: boolean;
  /** The executing attempt's lease; a superseded attempt cannot write. */
  lease?: RunLease;
}

export async function createThreadMessage(prisma: PrismaClient, input: CreateThreadMessageInput) {
  return withTransactionRetry(() =>
    prisma.$transaction((tx: Prisma.TransactionClient) =>
      createThreadMessageInTransaction(tx, input),
    ),
  );
}

export async function createThreadMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: CreateThreadMessageInput,
) {
  const thread = await tx.thread.update({
    where: { id: input.threadId },
    data: {
      nextMessageSeq: { increment: 1 },
      unread: (input.markUnread ?? input.role === "bot") ? true : undefined,
    },
    select: { nextMessageSeq: true },
  });
  await assertRunCanWriteHistory(tx, input.runId, {
    allowCancelled: input.allowCancelledRun,
    lease: input.lease,
  });
  return tx.message.create({
    data: {
      threadId: input.threadId,
      seq: thread.nextMessageSeq - 1,
      role: input.role,
      authorUserId: input.authorUserId,
      blocks: input.blocks as Prisma.InputJsonValue,
      botId: input.botId,
      replyToMessageId: input.replyToMessageId,
      replyQuote: input.replyQuote,
      runId: input.runId,
      clientNonce: input.clientNonce,
    },
  });
}

export class RunHistoryWriteError extends Error {
  constructor() {
    super("Run cannot write thread history");
    this.name = "RunHistoryWriteError";
  }
}

export interface RunLease {
  owner: string;
  fence: number;
}

/**
 * Writes from a run's executing attempt pass its lease. The row stays share-locked until the
 * write commits, so no worker can reclaim the run between this check and the write. Pausing
 * or finishing releases the owner but keeps the fence, so only a newer claim supersedes it.
 */
export async function assertRunCanWriteHistory(
  tx: Prisma.TransactionClient,
  runId?: string,
  options?: { allowCancelled?: boolean; lease?: RunLease },
): Promise<
  | {
      status: string;
      startedAt: Date | null;
      firstResponseAt: Date | null;
      trigger: string;
      userId: string;
      threadId: string;
      botId: string;
      memberGrant: string | null;
      leaseOwner: string | null;
    }
  | undefined
> {
  if (!runId) return;
  const lease = options?.lease;
  if (lease) await tx.$queryRaw`SELECT id FROM runs WHERE id = ${runId} FOR SHARE`;
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: {
      status: true,
      startedAt: true,
      firstResponseAt: true,
      trigger: true,
      userId: true,
      threadId: true,
      botId: true,
      memberGrant: true,
      leaseOwner: true,
      leaseFence: true,
    },
  });
  if (!run || (run.status === "cancelled" && !options?.allowCancelled)) {
    throw new RunHistoryWriteError();
  }
  if (
    lease &&
    (run.leaseFence !== lease.fence || (run.leaseOwner !== null && run.leaseOwner !== lease.owner))
  ) {
    throw new RunHistoryWriteError();
  }
  return run;
}

/**
 * run.cancelled is recorded by the path that cancelled the run, after the row
 * already reads cancelled — where the liveness assert above would reject it.
 * The event must name its run (clients key off it) and the row must already be
 * cancelled, so it can never announce a cancellation nothing committed.
 */
export async function assertRunIsCancelled(
  tx: Prisma.TransactionClient,
  runId?: string,
): Promise<void> {
  if (!runId) throw new RunHistoryWriteError();
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  if (run?.status !== "cancelled") {
    throw new RunHistoryWriteError();
  }
}
