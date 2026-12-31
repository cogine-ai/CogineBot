import { ORPCError } from "@orpc/server";
import type { Actor, RoutineHistory, RoutineRun, RoutineRunCursor } from "@rakazo/contracts";
import { runFailureError, sanitizeRunErrorDetails } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, privateToolScope } from "@rakazo/db";

export async function listRoutineRuns(
  prisma: PrismaClient,
  actor: Actor,
  routineId: string,
  before?: RoutineRunCursor,
  memberGrant?: string,
): Promise<RoutineHistory> {
  const where = {
    id: routineId,
    ...privateToolScope(actor, memberGrant),
    spaceId: actor.spaceId,
    userId: actor.userId,
    bot: {
      archivedAt: null,
      ...(memberGrant && { sharedChat: false, teamAccessKey: { not: null } }),
    },
  };
  const routine = await prisma.routine.findFirst({
    where,
    select: { botId: true, memberThreadId: true },
  });
  if (!routine) throw new ORPCError("NOT_FOUND");

  const rows = await prisma.run.findMany({
    where: {
      OR: [{ routineId }, { inboundRoutineIds: { has: routineId } }],
      botId: routine.botId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(routine.memberThreadId && { threadId: routine.memberThreadId }),
      ...(before
        ? {
            AND: {
              OR: [
                { createdAt: { lt: new Date(before.createdAt) } },
                { createdAt: new Date(before.createdAt), id: { lt: before.id } },
              ],
            },
          }
        : {}),
    },
    select: {
      id: true,
      botId: true,
      threadId: true,
      thread: { select: { groupId: true } },
      status: true,
      error: true,
      createdAt: true,
      startedAt: true,
      completedAt: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 21,
  });
  const runs = rows.slice(0, 20);
  const last = runs.at(-1);
  const nextCursor =
    rows.length > 20 && last ? { id: last.id, createdAt: last.createdAt.toISOString() } : null;
  // Routine runs can finish silently. A chat link is offered only when a message exists.
  const messages = runs.length
    ? await prisma.$queryRaw<Array<{ id: string; runId: string; threadId: string }>>(Prisma.sql`
        SELECT DISTINCT ON (m."runId") m.id, m."runId", m."threadId"
        FROM messages m
        INNER JOIN runs r ON r.id = m."runId" AND r."threadId" = m."threadId"
        INNER JOIN threads t ON t.id = m."threadId"
        WHERE r.id IN (${Prisma.join(runs.map((run) => run.id))})
          AND r."spaceId" = ${actor.spaceId} AND r."userId" = ${actor.userId}
          AND t."spaceId" = ${actor.spaceId} AND t."userId" = ${actor.userId}
          AND m.role = 'bot'
        ORDER BY m."runId", m."createdAt" DESC, m.id DESC
      `)
    : [];
  // Attribute child calls once to their parent. A partial count must not look complete.
  type ModelUsage = NonNullable<RoutineRun["usage"]>[number];
  const usageByRun = new Map<string, ModelUsage[]>();
  if (runs.length) {
    const usage = await prisma.$queryRaw<Array<ModelUsage & { ownerRun: string }>>(Prisma.sql`
      SELECT COALESCE("parentRunId", "runId") AS "ownerRun", provider, model,
        CASE WHEN COUNT("inputTokens") = COUNT(*) THEN SUM("inputTokens")::float8 END AS "inputTokens",
        CASE WHEN COUNT("cacheReadTokens") = COUNT(*) THEN SUM("cacheReadTokens")::float8 END AS "cacheReadTokens",
        CASE WHEN COUNT("outputTokens") = COUNT(*) THEN SUM("outputTokens")::float8 END AS "outputTokens"
      FROM usage_records
      WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
        AND COALESCE("parentRunId", "runId") IN (${Prisma.join(runs.map((run) => run.id))})
      GROUP BY 1, provider, model
      ORDER BY provider, model
    `);
    for (const { ownerRun, ...counts } of usage) {
      const group = usageByRun.get(ownerRun) ?? [];
      group.push(counts);
      usageByRun.set(ownerRun, group);
    }
  }
  if (memberGrant) {
    const current = await prisma.routine.findFirst({
      where,
      select: { id: true },
    });
    if (!current) throw new ORPCError("NOT_FOUND");
  }
  const replyByRun = new Map(messages.map((message) => [message.runId, message.id]));
  return {
    nextCursor,
    runs: runs.map((run) => {
      const failure = runFailureError(
        { type: `run.${run.status}`, payload: { error: run.error } },
        { preserveDetails: true },
      );
      return {
        id: run.id,
        botId: run.botId,
        groupId: run.thread.groupId,
        status: run.status as RoutineRun["status"],
        error: failure === null ? null : sanitizeRunErrorDetails(failure),
        createdAt: run.createdAt.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        completedAt: run.completedAt?.toISOString() ?? null,
        usage: usageByRun.get(run.id) ?? [],
        messageId: replyByRun.get(run.id) ?? null,
      };
    }),
  };
}
