import type { Actor } from "@rakazo/contracts";
import { MessageBlock } from "@rakazo/contracts";
import { askUserBatchQuestions, isOrdinaryTextAnswerableAsk } from "@rakazo/core";
import { Prisma } from "@rakazo/db";

// The read and the locked stop must agree about the latest pending card.
export async function readWorkbenchQuestions(
  tx: Prisma.TransactionClient,
  scope: Pick<Actor, "userId" | "spaceId">,
  target?: { threadId: string; runId: string; botId: string },
) {
  const rows = await tx.$queryRaw<
    Array<{
      messageId: string;
      botId: string;
      itemId: string | null;
      runId: string;
      blocks: unknown;
      privateRun: boolean;
    }>
  >`
    SELECT DISTINCT ON (r.id) m.id AS "messageId",r.id AS "runId",r."botId",i.id AS "itemId",m.blocks,
      (r."memberGrant" IS NULL AND (b."teamAccessKey" IS NULL OR NOT b."sharedChat")) AS "privateRun"
    FROM runs r JOIN bots b ON b.id=r."botId" AND b."archivedAt" IS NULL
      AND b."userId"=r."userId" AND b."spaceId"=r."spaceId"
    JOIN threads t ON t.id=r."threadId" AND t."botId"=b.id AND t."userId"=b."userId" AND t."spaceId"=b."spaceId"
    JOIN messages m ON m."threadId"=t.id AND m."runId"=r.id AND m.role='bot'
    LEFT JOIN scratchpad_items i ON i.id=r."holdingId" AND i."botId"=b.id
      AND i."userId"=b."userId" AND i."spaceId"=b."spaceId" AND i.kind='held' AND i.status<>'done'
    WHERE r."userId"=${scope.userId} AND r."spaceId"=${scope.spaceId} AND r.status='waiting_input'
      AND m.blocks @> '[{"kind":"ask","status":"pending"}]'::jsonb
      ${target ? Prisma.sql`AND r.id=${target.runId} AND r."threadId"=${target.threadId} AND r."botId"=${target.botId}` : Prisma.empty}
    ORDER BY r.id,m.seq DESC
  `;
  return rows.flatMap(({ blocks, privateRun, ...row }) => {
    const parsed = MessageBlock.array().safeParse(blocks);
    if (!parsed.success) return [];
    const questions = parsed.data.filter(
      (block) => block.kind === "ask" && block.status === "pending",
    );
    if (!questions.length) return [];
    const canStop =
      privateRun &&
      parsed.data.every(
        (block) =>
          block.kind === "ask" &&
          block.status === "pending" &&
          !block.backgroundConfirmation &&
          isOrdinaryTextAnswerableAsk(block),
      ) &&
      (questions.length === 1 || !!askUserBatchQuestions(questions));
    return [{ ...row, blocks: questions, canStop }];
  });
}
