import type { UsageCheck } from "@rakazo/contracts";
import { UsageCheck as UsageCheckSchema } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, USAGE_COMMAND, usageAlert } from "@rakazo/core";
import type { Prisma, PrismaClient } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import { createThreadMessageInTransaction } from "./messages.js";
import { IsolationError } from "./scope.js";

const DAY = 86_400_000;
type Scope = { spaceId: string; userId: string; botId: string; threadId: string };
type Reader = Pick<Prisma.TransactionClient, "$queryRaw" | "thread">;

function privateChat({ spaceId, userId, botId, threadId }: Scope) {
  return {
    id: threadId,
    spaceId,
    userId,
    botId,
    memberGrant: null,
    memberBotId: null,
    space: { memberships: { some: { userId } } },
    groupId: null,
    teamBotId: null,
    externalConversationId: null,
    bot: {
      id: botId,
      spaceId,
      userId,
      archivedAt: null,
      deletionPending: false,
      OR: [{ teamAccessKey: null }, { sharedChat: false }],
    },
  };
}

/** Count runs once, separately from the many metering events they can generate. */
export async function readUsageCheck(
  db: Reader,
  scope: Scope,
  now = new Date(),
): Promise<UsageCheck> {
  const chat = await db.thread.findFirst({ where: privateChat(scope), select: { id: true } });
  if (!chat) throw new IsolationError();
  const since = new Date(now.getTime() - 7 * DAY);
  const recent = new Date(now.getTime() - DAY);
  const { spaceId, userId, botId, threadId } = scope;
  const [row] = await db.$queryRaw<UsageCheck[]>`
    WITH settled AS (
      SELECT r.status, r."completedAt",
        CASE WHEN r.trigger IN ('user', 'follow_up') AND r."startedAt" IS NOT NULL
          THEN GREATEST(0, EXTRACT(EPOCH FROM (r."startedAt" - r."createdAt")) * 1000) END AS queue_ms,
        CASE WHEN r.trigger IN ('user', 'follow_up') AND r."firstResponseAt" IS NOT NULL
          THEN GREATEST(0, EXTRACT(EPOCH FROM (r."firstResponseAt" - COALESCE(m."createdAt", r."createdAt"))) * 1000) END AS first_ms,
        GREATEST(0, EXTRACT(EPOCH FROM (r."completedAt" - COALESCE(m."createdAt", r."createdAt"))) * 1000) AS wall_ms
      FROM runs r
      LEFT JOIN messages m ON m.id = r."sourceMessageId" AND m."threadId" = r."threadId"
      WHERE r."spaceId" = ${spaceId} AND r."userId" = ${userId}
        AND r."botId" = ${botId} AND r."threadId" = ${threadId} AND r."memberGrant" IS NULL
        AND r.status IN ('completed', 'failed') AND r."completedAt" BETWEEN ${since} AND ${now}
    ), performance AS (
      SELECT COUNT(*)::int AS runs, COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
        ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY queue_ms))::float8 AS "queueMs",
        ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY first_ms))::float8 AS "firstReplyMs",
        ROUND(MAX(wall_ms))::float8 AS "longestMs",
        COUNT(*) FILTER (WHERE "completedAt" >= ${recent})::int AS "recentRuns",
        COUNT(*) FILTER (WHERE "completedAt" >= ${recent} AND status = 'failed')::int AS "recentFailed",
        COUNT(first_ms) FILTER (WHERE "completedAt" >= ${recent})::int AS "recentReplies",
        COUNT(*) FILTER (WHERE "completedAt" >= ${recent} AND first_ms >= 30000)::int AS "recentSlow"
      FROM settled
    ), daily AS (
      SELECT FLOOR(EXTRACT(EPOCH FROM (u."createdAt" - ${since}::timestamp)) / 86400) AS bucket,
        SUM(u."totalTokens") AS tokens,
        SUM(u."totalTokens") FILTER (WHERE r.trigger = 'routine') AS routine_tokens,
        COUNT(*) FILTER (WHERE u."totalTokens" IS NULL) AS missing
      FROM usage_records u
      JOIN runs r ON r.id = COALESCE(u."runId", u."parentRunId")
        AND r."threadId" = ${threadId} AND r."memberGrant" IS NULL
        AND r."spaceId" = u."spaceId" AND r."userId" = u."userId" AND r."botId" = u."botId"
      WHERE u."spaceId" = ${spaceId} AND u."userId" = ${userId} AND u."botId" = ${botId}
        AND u."createdAt" BETWEEN ${since} AND ${now}
      GROUP BY 1
    ), metering AS (
      SELECT SUM(tokens)::float8 AS tokens, SUM(routine_tokens)::float8 AS "routineTokens",
        COALESCE(SUM(missing), 0)::int AS "missingTokens",
        SUM(tokens) FILTER (WHERE bucket >= 6)::float8 AS "recentTokens",
        CASE WHEN COUNT(tokens) FILTER (WHERE bucket < 6 AND tokens > 0) >= 3
          THEN ROUND(AVG(tokens) FILTER (WHERE bucket < 6 AND tokens > 0))::float8 END AS "typicalTokens"
      FROM daily
    )
    SELECT * FROM performance CROSS JOIN metering
  `;
  const check = UsageCheckSchema.parse(row);
  const alert = usageAlert(check);
  return alert ? { ...check, alert } : check;
}

function usageText(check: UsageCheck) {
  const {
    tokens,
    missingTokens,
    runs,
    failed,
    firstReplyMs,
    recentRuns,
    recentFailed,
    recentSlow,
    recentReplies,
    recentTokens,
    typicalTokens,
  } = check;
  const warning =
    check.alert === "failures"
      ? `Last 24 hours: ${recentFailed} of ${recentRuns} runs failed.`
      : check.alert === "slow"
        ? `Last 24 hours: ${recentSlow} of ${recentReplies} first replies took at least 30 seconds.`
        : check.alert === "tokens"
          ? `Last 24 hours: ${recentTokens} tokens vs ${typicalTokens} per active day.`
          : "";
  return [
    warning,
    `Last 7 days in this chat: ${runs} finished runs, ${failed} failed.`,
    tokens === null ? "Token usage not recorded." : `${tokens} recorded tokens.`,
    missingTokens ? `Missing totals: ${missingTokens}.` : "",
    firstReplyMs !== null ? `Median first reply: ${firstReplyMs} ms.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export async function postUsageCheck(
  prisma: PrismaClient,
  scope: Scope,
  request: { kind: "command"; clientNonce?: string } | { kind: "automatic" },
  now = new Date(),
) {
  const { threadId, spaceId, botId, userId } = scope;
  const automatic = request.kind === "automatic";
  // Do the aggregate before taking a chat lock. Recheck the audience, pending work
  // and delivery receipt under the same lock used for sends and sharing changes.
  const check = await readUsageCheck(prisma, scope, now);
  if (automatic && !check.alert) return;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} AND "spaceId" = ${spaceId}
      AND "userId" = ${userId} AND "botId" = ${botId} FOR UPDATE`;
    const thread = await tx.thread.findFirst({
      where: privateChat(scope),
      select: { nextEventSeq: true, bot: { select: { notifyOnFinish: true } } },
    });
    if (!thread) throw new IsolationError();
    if (automatic) {
      if (
        !thread.bot?.notifyOnFinish ||
        (await tx.run.findFirst({
          where: { threadId, status: { in: [...ACTIVE_RUN_STATUSES] } },
          select: { id: true },
        }))
      )
        return;
      // Also suppress an automatic follow-up when the owner just requested the report.
      const previous = await tx.message.findFirst({
        where: {
          threadId,
          role: "bot",
          botId,
          createdAt: { gt: new Date(now.getTime() - DAY) },
          OR: [
            { blocks: { path: ["0", "usageCheck", "automatic"], equals: true } },
            { blocks: { path: ["0", "usageCheck", "alert"], equals: check.alert } },
          ],
        },
        select: { id: true },
      });
      if (previous) return;
    } else if (request.clientNonce) {
      const sent = await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId, clientNonce: request.clientNonce } },
        select: { seq: true, role: true, authorUserId: true, blocks: true },
      });
      if (sent) {
        if (
          sent.role !== "user" ||
          sent.authorUserId !== userId ||
          !Array.isArray(sent.blocks) ||
          sent.blocks.length !== 1 ||
          (sent.blocks[0] as { text?: string } | null)?.text !== USAGE_COMMAND
        )
          throw new IsolationError();
        return { seq: sent.seq, cursor: thread.nextEventSeq - 1 };
      }
    }
    const add = async (role: "user" | "bot") => {
      const blocks =
        role === "user"
          ? [{ kind: "text" as const, text: USAGE_COMMAND }]
          : [
              {
                kind: "text" as const,
                text: usageText(check),
                usageCheck: automatic ? { ...check, automatic: true as const } : check,
              },
            ];
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        role,
        blocks,
        ...(role === "user" && !automatic
          ? { authorUserId: userId, clientNonce: request.clientNonce }
          : { botId }),
      });
      const event = await appendEventInTransaction(tx, {
        threadId,
        spaceId,
        botId,
        type: "thread.message.created",
        payload: { messageId: message.id, messageSeq: message.seq, role, blocks },
      });
      return { seq: message.seq, cursor: event.seq };
    };
    const command = automatic ? undefined : await add("user");
    const answer = await add("bot");
    return { seq: command?.seq ?? answer.seq, cursor: answer.cursor };
  });
}
