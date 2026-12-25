import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { IsolationError, postUsageCheck, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { isWithinActiveHours, readActiveHoursConfig } from "./active-hours.js";

const PAGE_SIZE = 25;
const CHECK_INTERVAL_MS = 15 * 60_000;

interface Candidate {
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
  timezone: string | null;
}

// One bounded page per leader pass. The next scan also picks up chats that
// were busy or outside their owner's active hours during this one.
export function createUsageCheckReconciler({
  prisma,
  events,
}: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify">;
}) {
  let cursor = "";
  let nextAt = 0;
  return async (now = new Date()) => {
    if (now.getTime() < nextAt) return;
    const since = new Date(now.getTime() - 86_400_000);
    const candidates = await prisma.$queryRaw<Candidate[]>`
      SELECT r."spaceId", r."userId", r."threadId", r."botId", u.timezone
      FROM runs r
      JOIN threads t ON t.id = r."threadId" AND t."botId" = r."botId"
        AND t."userId" = r."userId" AND t."spaceId" = r."spaceId"
      JOIN bots b ON b.id = t."botId" AND b."spaceId" = t."spaceId" AND b."userId" = t."userId"
      JOIN "user" u ON u.id = r."userId"
      WHERE r.status IN ('completed', 'failed') AND r."updatedAt" >= ${since}
        AND r."completedAt" BETWEEN ${since} AND ${now} AND r."memberGrant" IS NULL
        AND b."archivedAt" IS NULL AND NOT b."deletionPending" AND b."notifyOnFinish"
        AND (b."teamAccessKey" IS NULL OR NOT b."sharedChat") AND r."threadId" > ${cursor}
      GROUP BY r."threadId", r."botId", r."userId", r."spaceId", u.timezone
      HAVING COUNT(*) >= 3
      ORDER BY r."threadId" LIMIT ${PAGE_SIZE}
    `;
    const hours = readActiveHoursConfig();
    for (const { timezone, ...scope } of candidates) {
      if (!isWithinActiveHours(now, timezone, hours)) continue;
      try {
        const notice = await runAsTenant(scope, () =>
          postUsageCheck(prisma, scope, { kind: "automatic" }, now),
        );
        if (notice) await events.notify(scope.threadId, notice.cursor);
      } catch (error) {
        // The chat may have been archived or shared since candidate selection.
        if (!(error instanceof IsolationError)) getLogger().error("usage check", error);
      }
    }
    cursor = candidates.length === PAGE_SIZE ? candidates[PAGE_SIZE - 1]!.threadId : "";
    if (!cursor) nextAt = now.getTime() + CHECK_INTERVAL_MS;
  };
}
