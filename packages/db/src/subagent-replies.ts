import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import type { RunLease } from "./messages.js";
import { createThreadMessageInTransaction } from "./messages.js";
import { withTransactionRetry } from "./transaction-retry.js";

type Scope = { spaceId: string; threadId: string; botId: string; userId: string };

function latestCard(tx: Prisma.TransactionClient, runIds: string[], agentId: string) {
  return tx.event.findFirst({
    where: {
      runId: { in: runIds },
      type: "thread.subagent",
      payload: { path: ["agentId"], equals: agentId },
    },
    orderBy: { seq: "desc" },
    select: { runId: true, payload: true },
  });
}

// A running card is a projection of events. Serialize replies with the helper's final read
// on the same thread lock used for ordinary sends, cancellation and sharing changes.
export function sendSubagentReply(
  prisma: PrismaClient,
  scope: Scope,
  input: { agentId: string; text: string; clientNonce?: string },
) {
  const { threadId, botId, spaceId, userId } = scope;
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const [thread] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM threads WHERE id = ${threadId} AND "spaceId" = ${spaceId}
        AND "userId" = ${userId} AND "botId" = ${botId} AND "groupId" IS NULL
        AND "memberGrant" IS NULL AND "memberBotId" IS NULL AND "teamBotId" IS NULL
        AND "externalConversationId" IS NULL FOR UPDATE`;
      if (!thread) return;
      const owned = await tx.bot.findFirst({
        where: {
          id: botId,
          spaceId,
          userId,
          archivedAt: null,
          deletionPending: false,
          OR: [{ teamAccessKey: null }, { sharedChat: false }],
        },
        select: { id: true },
      });
      if (!owned) return;
      if (input.clientNonce) {
        const previous = await tx.message.findUnique({
          where: { threadId_clientNonce: { threadId, clientNonce: input.clientNonce } },
          select: { role: true, authorUserId: true, runId: true, blocks: true, seq: true },
        });
        if (previous) {
          const block = (previous.blocks as MessageBlock[])?.[0];
          if (
            previous.role !== "user" ||
            previous.authorUserId !== userId ||
            !previous.runId ||
            block?.kind !== "text" ||
            block.subagentReply?.agentId !== input.agentId ||
            block.text !== input.text
          )
            return;
          const run = await tx.run.findFirst({
            where: { ...scope, id: previous.runId },
            select: { taskId: true },
          });
          if (run) return { taskId: run.taskId, runId: previous.runId, seq: previous.seq };
          return;
        }
      }

      const runs = await tx.$queryRaw<{ id: string; taskId: string; leaseFence: number }[]>`
      SELECT id, "taskId", "leaseFence" FROM runs
      WHERE "threadId" = ${threadId} AND "botId" = ${botId} AND "spaceId" = ${spaceId}
        AND "userId" = ${userId} AND "memberGrant" IS NULL AND "parentRunId" IS NULL
        AND status = 'running' AND origin = 'human' AND trigger IN ('user', 'follow_up')
        AND "leaseOwner" IS NOT NULL AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
      if (!runs.length) return;
      const card = await latestCard(
        tx,
        runs.map((run) => run.id),
        input.agentId,
      );
      const run = runs.find((candidate) => candidate.id === card?.runId);
      const payload = card?.payload as Prisma.JsonObject | undefined;
      if (
        !run ||
        payload?.status !== "running" ||
        payload.replyAttempt !== run.leaseFence ||
        typeof payload.name !== "string"
      )
        return;

      const blocks: MessageBlock[] = [
        {
          kind: "text",
          text: input.text,
          subagentReply: { agentId: input.agentId, name: payload.name },
        },
      ];
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: userId,
        runId: run.id,
        blocks,
        clientNonce: input.clientNonce,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId,
        threadId,
        botId,
        runId: run.id,
        type: "thread.message.created",
        payload: { messageId: message.id, messageSeq: message.seq, role: "user", blocks },
      });
      return { taskId: run.taskId, runId: run.id, seq: message.seq, eventSeq: event.seq };
    }),
  );
}

export function readSubagentReplies(
  prisma: PrismaClient,
  scope: Scope & { runId: string; lease: RunLease },
  agentId: string,
  afterSeq: number,
  closeIfEmpty: boolean,
) {
  const { threadId, botId, spaceId, userId, runId, lease } = scope;
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      if (closeIfEmpty)
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
      const run = await tx.run.findFirst({
        where: {
          id: runId,
          spaceId,
          threadId,
          botId,
          userId,
          status: "running",
          leaseFence: lease.fence,
          leaseOwner: lease.owner,
          leaseExpiresAt: { gt: new Date() },
        },
        select: { sourceMessage: { select: { seq: true } } },
      });
      if (!run) return [];
      const replies = await tx.message.findMany({
        where: {
          threadId,
          runId,
          authorUserId: userId,
          role: "user",
          seq: { gt: Math.max(afterSeq, run.sourceMessage?.seq ?? -1) },
          blocks: { path: ["0", "subagentReply", "agentId"], equals: agentId },
        },
        select: { seq: true, blocks: true },
        orderBy: { seq: "asc" },
      });
      if (!replies.length && closeIfEmpty) {
        const card = await latestCard(tx, [runId], agentId);
        const payload = card?.payload as Prisma.JsonObject | undefined;
        if (payload?.status === "running" && payload.replyAttempt === lease.fence) {
          // Seal admission before returning control to the model loop. The terminal result
          // follows on the normal event stream after the parent consumes the tool result.
          await appendEventInTransaction(tx, {
            threadId,
            spaceId,
            botId,
            runId,
            lease,
            type: "thread.subagent",
            payload: { ...payload, replyAttempt: null },
          });
        }
      }
      return replies.map(({ seq, blocks }) => ({
        seq,
        text: (blocks as { text: string }[])[0]!.text,
      }));
    }),
  );
}
