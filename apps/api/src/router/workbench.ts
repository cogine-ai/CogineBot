import type { Actor, BotExchange, BotWorkbench } from "@rakazo/contracts";
import { MessageBlock } from "@rakazo/contracts";
import { parseRoutineDateTime, routineDateTimeLocal } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";

type Scope = Pick<Actor, "spaceId" | "userId">;

export async function readWorkbench(prisma: PrismaClient, actor: Scope, fallbackZone: string) {
  const scope = { spaceId: actor.spaceId, userId: actor.userId };
  return prisma.$transaction(
    async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: actor.userId },
        select: { timezone: true },
      });
      const timezone = user.timezone ?? fallbackZone;
      const now = new Date();
      const start = parseRoutineDateTime(
        `${routineDateTimeLocal(now, timezone).slice(0, 10)}T00:00`,
        timezone,
      )!;
      const bots = await tx.bot.findMany({
        where: { ...scope, archivedAt: null },
        select: { id: true, name: true, color: true },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });
      const visible = new Set(bots.map((bot) => bot.id));
      const rows = await tx.scratchpadItem.findMany({
        where: {
          ...scope,
          botId: { in: [...visible] },
          kind: "held",
          OR: [
            { status: { in: ["open", "parked"] } },
            { handoffFromItemId: { not: null }, createdAt: { gte: start } },
          ],
        },
        select: {
          id: true,
          botId: true,
          title: true,
          status: true,
          notes: true,
          stageNote: true,
          pullRequestUrl: true,
          handoffFromItemId: true,
          handoffFromBotId: true,
          handoffInitiator: true,
          createdAt: true,
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      const items: BotWorkbench["items"] = [];
      const exchanges = await readExchanges(tx, scope, start);
      for (const row of rows) {
        const {
          handoffFromItemId,
          handoffFromBotId,
          handoffInitiator,
          createdAt,
          status,
          ...item
        } = row;
        if (status === "open" || status === "parked") items.push({ ...item, status });
        if (
          createdAt >= start &&
          handoffFromItemId &&
          handoffFromBotId &&
          visible.has(handoffFromBotId) &&
          (handoffInitiator === "owner" || handoffInitiator === "bot")
        ) {
          exchanges.push({
            id: `handoff-${item.id}`,
            at: createdAt.toISOString(),
            kind: "handoff",
            initiator: handoffInitiator,
            from: handoffFromBotId,
            to: item.botId,
            itemId: item.id,
            sourceItemId: handoffFromItemId,
            text: item.title,
          });
        }
      }
      exchanges.sort((a, b) => a.at.localeCompare(b.at));
      const questions = await readQuestions(tx, scope);
      return { bots, items, questions, exchanges, timezone, dayStart: start.toISOString() };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// One outbound message per delivery. Restrict both ends before projecting any
// activity. An id on a reverse delivery only identifies a request on that pair.
async function readExchanges(tx: Prisma.TransactionClient, scope: Scope, start: Date) {
  const messages = await tx.$queryRaw<
    Array<{
      id: string;
      createdAt: Date;
      from: string;
      to: string;
      block: unknown;
      itemId: string | null;
      requestId: string | null;
    }>
  >`
    WITH mine AS (
      SELECT b.id,t.id AS thread FROM bots b JOIN threads t ON t."botId"=b.id
      WHERE b."userId"=${scope.userId} AND b."spaceId"=${scope.spaceId}
        AND t."userId"=b."userId" AND t."spaceId"=b."spaceId" AND b."archivedAt" IS NULL
    )
    SELECT m.id,m."createdAt",s.id AS "from",d.id AS "to",m.blocks->0 AS block,
      i.id AS "itemId",q.id AS "requestId"
    FROM mine s JOIN messages m ON m."threadId"=s.thread AND m."botId"=s.id
    JOIN mine d ON d.id=m.blocks->0->>'toBotId' AND d.id<>s.id
    LEFT JOIN messages q ON q.id=m.blocks->0->>'requestReceiptId'
      AND q."threadId"=d.thread AND q."botId"=d.id AND q.role='bot'
      AND q.blocks->0->>'kind'='bot_message_sent' AND q.blocks->0->>'toBotId'=s.id
      AND q.blocks->0->>'intent' IN ('request','question')
      AND q.blocks->0->>'handoff' IS DISTINCT FROM 'true'
    LEFT JOIN runs r ON r.id=COALESCE(q."runId",m."runId")
      AND r."threadId"=COALESCE(q."threadId",m."threadId")
      AND r."userId"=${scope.userId} AND r."spaceId"=${scope.spaceId}
      AND r."botId"=COALESCE(q."botId",s.id)
    LEFT JOIN scratchpad_items i ON i.id=COALESCE((COALESCE(q.blocks,m.blocks))->0->>'holdingId',r."holdingId")
      AND i."spaceId"=${scope.spaceId} AND i."userId"=${scope.userId}
      AND i."botId"=COALESCE(q."botId",s.id)
    WHERE m.role='bot' AND m.blocks->0->>'kind'='bot_message_sent'
      AND (m."createdAt">=${start} OR (m.blocks->0->>'deliveryStatus'='waiting_peer'
        AND m.blocks->0->>'intent' IN ('request','question') AND m.blocks->0->>'handoff' IS DISTINCT FROM 'true'
        AND NOT EXISTS (
          SELECT 1 FROM messages prior
          WHERE prior."threadId"=d.thread AND prior."botId"=d.id AND prior.role='bot'
            AND prior."createdAt"<${start} AND prior.blocks->0->>'kind'='bot_message_sent'
            AND prior.blocks->0->>'intent'='result' AND prior.blocks->0->>'toBotId'=s.id
            AND prior.blocks->0->>'handoff' IS DISTINCT FROM 'true'
            AND prior.blocks->0->>'requestReceiptId'=m.id
        )))
    ORDER BY m."createdAt",m.seq,m.id
  `;
  const exchanges: BotExchange[] = [];
  const settled = new Set<string>();
  for (const row of messages) {
    const parsed = MessageBlock.safeParse(row.block);
    if (!parsed.success || parsed.data.kind !== "bot_message_sent") continue;
    const block = parsed.data;
    const kind = block.handoff ? "dispatch" : (block.intent ?? "fyi");
    // A canceled return ends the wait without proving delivery. Keep the
    // linked item for history, but only a terminal return settles a request.
    const stopped = block.deliveryStatus === "policy_disabled" || block.outcomeUnknown;
    const reply = kind === "result" || kind === "status";
    const requestId = reply ? (row.requestId ?? undefined) : undefined;
    if (kind === "result" && requestId) settled.add(requestId);
    exchanges.push({
      id: row.id,
      at: row.createdAt.toISOString(),
      from: row.from,
      to: row.to,
      kind: stopped ? "stopped" : kind,
      text: block.text,
      itemId: reply && !requestId ? undefined : (row.itemId ?? undefined),
      requestId: stopped && kind !== "result" ? undefined : requestId,
      waiting:
        (kind === "request" || kind === "question") && block.deliveryStatus === "waiting_peer",
    });
  }
  for (const event of exchanges) if (settled.has(event.id)) event.waiting = false;
  return exchanges;
}

async function readQuestions(tx: Prisma.TransactionClient, scope: Scope) {
  const rows = await tx.$queryRaw<
    Array<{
      messageId: string;
      botId: string;
      itemId: string | null;
      runId: string;
      blocks: unknown;
    }>
  >`
    SELECT DISTINCT ON (r.id) m.id AS "messageId",r.id AS "runId",r."botId",i.id AS "itemId",m.blocks
    FROM runs r JOIN bots b ON b.id=r."botId" AND b."archivedAt" IS NULL
      AND b."userId"=r."userId" AND b."spaceId"=r."spaceId"
    JOIN threads t ON t.id=r."threadId" AND t."botId"=b.id AND t."userId"=b."userId" AND t."spaceId"=b."spaceId"
    JOIN messages m ON m."threadId"=t.id AND m."runId"=r.id AND m.role='bot'
    LEFT JOIN scratchpad_items i ON i.id=r."holdingId" AND i."botId"=b.id
      AND i."userId"=b."userId" AND i."spaceId"=b."spaceId" AND i.kind='held' AND i.status<>'done'
    WHERE r."userId"=${scope.userId} AND r."spaceId"=${scope.spaceId} AND r.status='waiting_input'
      AND m.blocks @> '[{"kind":"ask","status":"pending"}]'::jsonb
    ORDER BY r.id,m.seq DESC
  `;
  return rows.flatMap(({ blocks, ...row }) => {
    const parsed = MessageBlock.array().safeParse(blocks);
    if (!parsed.success) return [];
    const questions = parsed.data.filter(
      (block) => block.kind === "ask" && block.status === "pending",
    );
    return questions.length ? [{ ...row, blocks: questions }] : [];
  });
}
