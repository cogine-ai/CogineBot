import type { Prisma } from "./client.js";
import { findPendingAsk } from "./messages.js";
import { runAsSystemInTransaction } from "./row-security.js";

export type WorkPoolDecisionPrompt = {
  poolId: string;
  itemId: string;
  point: string;
  userId: string;
  stageVersion: string;
  replaceGeneration?: number;
};

export const WORK_POOL_SHARE_CHOICE = "Share with work pool: ";
export const WORK_POOL_REVOKE_CHOICE = "Revoke the shared decision";

export async function workPoolDecisionCanBeAnswered(
  tx: Prisma.TransactionClient,
  decision: { askRunId: string; spaceId: string; userId: string; status: string },
) {
  if (decision.status !== "pending") return false;
  const run = await tx.run.findFirst({
    where: {
      id: decision.askRunId,
      spaceId: decision.spaceId,
      userId: decision.userId,
      status: "waiting_input",
    },
    select: { id: true, threadId: true },
  });
  return Boolean(run && (await findPendingAsk(tx, { runId: run.id, threadId: run.threadId })));
}

export function lockWorkPoolAssignment(
  tx: Prisma.TransactionClient,
  input: {
    poolId: string;
    itemId: string;
    stageVersion: string;
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
  },
  tool: "work_pool_decision" | "notify_owner",
) {
  return tx.$queryRaw<{ ok: boolean }[]>`
    SELECT true AS ok FROM public.work_pool_dispatches d
      JOIN public.space_members m ON m."spaceId" = d."spaceId" AND m."userId" = d."userId"
      JOIN public.bots b ON b.id = d."botId" AND b."spaceId" = d."spaceId" AND b."userId" = d."userId"
      JOIN public.threads t ON t."botId" = b.id AND t."spaceId" = b."spaceId" AND t."userId" = b."userId"
    WHERE d."poolId" = ${input.poolId} AND d."itemId" = ${input.itemId}
      AND d."spaceId" = ${input.spaceId} AND d."userId" = ${input.userId}
      AND d."botId" = ${input.botId} AND t.id = ${input.threadId}
      AND d."stageVersion" = ${input.stageVersion} AND d."botName" = b.name
      AND b."archivedAt" IS NULL AND NOT (${tool} = ANY(b."disabledBuiltinTools"))
    FOR SHARE OF d, m, b
  `.then((rows) => rows.length === 1);
}

export async function reserveWorkPoolDecision(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; botId: string; threadId: string; runId: string },
  prompt: WorkPoolDecisionPrompt,
) {
  return await runAsSystemInTransaction(
    tx,
    "reserve an owner decision for the assigned card",
    async () => {
      if (!(await lockWorkPoolAssignment(tx, { ...input, ...prompt }, "work_pool_decision")))
        return null;
      const { poolId, itemId, point, userId, replaceGeneration } = prompt;
      const scope = { poolId, itemId, point, userId, spaceId: input.spaceId };
      const data = { askRunId: input.runId, status: "pending", value: null };
      if (replaceGeneration !== undefined) {
        const previous = await tx.workPoolDecision.findFirst({
          where: { ...scope, generation: replaceGeneration },
          select: { askRunId: true, status: true },
        });
        if (!previous || (await workPoolDecisionCanBeAnswered(tx, { ...scope, ...previous })))
          return null;
        const [decision] = await tx.workPoolDecision.updateManyAndReturn({
          where: { ...scope, generation: replaceGeneration, ...previous },
          data: { askRunId: data.askRunId, status: data.status, generation: { increment: 1 } },
          select: { id: true, generation: true },
        });
        return decision ?? null;
      }
      const [decision] = await tx.workPoolDecision.createManyAndReturn({
        data: { ...scope, ...data },
        skipDuplicates: true,
        select: { id: true, generation: true },
      });
      return decision ?? null;
    },
  );
}

export async function settleWorkPoolDecision(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    runId: string;
    messageId: string;
  },
  choice: { id: string; label: string } | undefined,
) {
  const event = await tx.event.findFirst({
    where: {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      runId: input.runId,
      type: "thread.message.created",
      payload: { path: ["messageId"], equals: input.messageId },
    },
    select: { payload: true },
  });
  const prompt = (
    event?.payload as
      | {
          workPoolDecision?: {
            id: string;
            generation: number;
            stageVersion: string;
          };
        }
      | undefined
  )?.workPoolDecision;
  if (!prompt) return;
  await runAsSystemInTransaction(
    tx,
    "settle the authenticated response to a card decision",
    async () => {
      const scope = {
        id: prompt.id,
        generation: prompt.generation,
        spaceId: input.spaceId,
        userId: input.userId,
        askRunId: input.runId,
        status: "pending",
      };
      const row = await tx.workPoolDecision.findFirst({
        where: scope,
        select: { poolId: true, itemId: true, value: true },
      });
      if (!row) return;
      const allowed = await lockWorkPoolAssignment(
        tx,
        { ...input, ...row, stageVersion: prompt.stageVersion },
        "work_pool_decision",
      );
      const label = choice?.label;
      const revoked = allowed && label === WORK_POOL_REVOKE_CHOICE;
      const value = revoked
        ? null
        : allowed && label?.startsWith(WORK_POOL_SHARE_CHOICE)
          ? label.slice(WORK_POOL_SHARE_CHOICE.length)
          : row.value;
      await tx.workPoolDecision.updateMany({
        where: scope,
        data: { value, status: value ? "shared" : revoked ? "revoked" : "private" },
      });
    },
  );
}
