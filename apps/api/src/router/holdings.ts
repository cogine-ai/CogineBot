import { ORPCError } from "@orpc/server";
import {
  closeHoldingFromTool,
  createHoldingPullRequestReader,
  isT3TerminalStatus,
  loadHoldingWaitKinds,
  mapScratchpadItem,
  processHoldingWake,
} from "@rakazo/adapters";
import type { BotT3Session, HoldingActivity } from "@rakazo/contracts";
import { T3SessionRefSchema } from "@rakazo/contracts";
import { THREAD_HIDDEN_RUN_TRIGGERS } from "@rakazo/core";
import { ChangeLatch, IsolationError, Prisma, threadTopic } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RouterBindings } from "./context.js";
import { SESSION_RECHECK_MS } from "./shared.js";
import { readWorkbench } from "./workbench.js";

const sessionFields = {
  id: true,
  title: true,
  status: true,
  runId: true,
  t3ThreadId: true,
  environmentId: true,
  createdAt: true,
  updatedAt: true,
  stoppedAt: true,
  pendingKey: true,
} as const;

const CONVERSATION_RUN_PAGE_SIZE = 60;

const runFields = {
  id: true,
  holdingId: true,
  trigger: true,
  status: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  updatedAt: true,
  clientNonce: true,
} as const;

function holdingRunActivity(run: {
  id: string;
  holdingId: string | null;
  trigger: string;
  status: string;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
}): HoldingActivity {
  return {
    id: run.id,
    ...(run.holdingId ? { itemId: run.holdingId } : {}),
    runId: run.id,
    kind: "run",
    at: (run.completedAt ?? run.startedAt ?? run.createdAt).toISOString(),
    status: run.status,
    updatedAt: run.updatedAt.toISOString(),
    label: run.trigger,
    ...(run.startedAt && run.completedAt
      ? { durationMs: Math.max(0, run.completedAt.getTime() - run.startedAt.getTime()) }
      : {}),
  };
}

function sessionDto(
  row: {
    id: string;
    title: string;
    status: string;
    runId: string | null;
    t3ThreadId: string;
    environmentId: string | null;
    createdAt: Date;
    updatedAt: Date;
    stoppedAt: Date | null;
    pendingKey: string | null;
  },
  now: number,
): BotT3Session {
  const terminal = isT3TerminalStatus(row.status) || row.stoppedAt !== null;
  const ref = T3SessionRefSchema.safeParse({
    threadId: row.t3ThreadId,
    environmentId: row.environmentId,
  });
  return {
    id: row.id,
    title: row.title,
    ...(!terminal && !row.pendingKey && row.status === "idle" && !row.runId
      ? { notStarted: true }
      : {}),
    ...(row.stoppedAt || row.status === "interrupted" ? { stopped: true } : {}),
    status: terminal
      ? row.status === "completed"
        ? "completed"
        : "failed"
      : row.pendingKey || row.status === "blocked" || row.status === "waiting"
        ? "blocked"
        : "running",
    startedAt: row.createdAt.toISOString(),
    durationMs: Math.max(
      0,
      (terminal ? (row.stoppedAt ?? row.updatedAt).getTime() : now) - row.createdAt.getTime(),
    ),
    session: ref.success ? ref.data : null,
  };
}

export function createHoldingRoutes({
  deps,
  repos,
  procedures: { authed, newWork },
}: RouterBindings) {
  const { prisma } = deps;
  const readHoldingPullRequests = createHoldingPullRequestReader();
  return {
    workbench: authed.holdings.workbench.handler(({ input, context }) =>
      readWorkbench(prisma, context.actor, input.timezone),
    ),
    watchWorkbench: authed.holdings.watchWorkbench.handler(async function* ({ context }) {
      const { actor, signal } = context;
      const scope = { spaceId: actor.spaceId, userId: actor.userId };
      const threads = await prisma.thread.findMany({
        where: { ...scope, bot: { ...scope, archivedAt: null } },
        select: { id: true },
      });
      const latch = new ChangeLatch();
      const subscriptions = await Promise.all(
        threads.map(({ id }) =>
          deps.realtime?.subscribe(threadTopic(id), () => latch.notify()).catch(() => undefined),
        ),
      );
      let authorizedAt = Date.now();
      try {
        while (!signal?.aborted) {
          if (context.stillAuthorized && Date.now() - authorizedAt >= SESSION_RECHECK_MS) {
            if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
            authorizedAt = Date.now();
          }
          const generation = latch.generation;
          yield "refresh" as const;
          // Coalesce streaming text. Periodic reads also cover edits without thread events.
          await latch.waitForChange(generation, 5000, signal);
          if (latch.generation !== generation)
            await new Promise((resolve) => setTimeout(resolve, 350));
        }
      } finally {
        await Promise.all(subscriptions.map((stop) => stop?.()));
      }
    }),
    list: authed.holdings.list.handler(async ({ input, context: { actor } }) => {
      await repos.getBot(actor, input.botId);
      const scope = { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId };
      const rows = await prisma.scratchpadItem.findMany({
        where: input.openOnly ? { ...scope, status: "open", kind: "held" } : scope,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      const holdingIds = rows.filter((row) => row.status === "open").map((row) => row.id);
      const [waits, bindings] = await Promise.all([
        loadHoldingWaitKinds(prisma, actor, holdingIds),
        prisma.$queryRaw<Array<Parameters<typeof sessionDto>[0] & { holdingId: string }>>`
          SELECT t.id, i.id AS "holdingId", t.title, t.status, t."runId", t."t3ThreadId", t."environmentId",
            t."createdAt", t."updatedAt", t."stoppedAt", t."pendingKey"
          FROM scratchpad_items i
          JOIN LATERAL (
            SELECT t.* FROM t3_thread_bindings t
            WHERE t."holdingId" = i.id AND t."spaceId" = i."spaceId"
              AND t."userId" = i."userId" AND t."botId" = i."botId"
            ORDER BY t."createdAt" DESC, t.id DESC LIMIT 1
          ) t ON TRUE
          WHERE i."spaceId" = ${scope.spaceId} AND i."userId" = ${scope.userId}
            AND i."botId" = ${scope.botId} AND i.status = 'open' AND i.kind <> 'standing'
        `.catch((error) => {
          getLogger().warn("Could not load holding T3 sessions", error);
          return [];
        }),
      ]);
      const now = Date.now();
      const sessions = new Map(bindings.map((row) => [row.holdingId, sessionDto(row, now)]));
      const linked = new Map(
        rows.flatMap((row) =>
          row.status === "open" && row.kind !== "standing" && row.pullRequestUrl
            ? [[row.id, row.pullRequestUrl] as const]
            : [],
        ),
      );
      const pullRequests = readHoldingPullRequests([...linked.values()], actor.spaceId);
      return rows.map((row) => ({
        ...mapScratchpadItem(row),
        waitKinds: [...(waits.get(row.id) ?? [])],
        t3Session: sessions.get(row.id),
        pullRequest: pullRequests.get(linked.get(row.id) ?? ""),
      }));
    }),
    unattachedSessions: authed.holdings.unattachedSessions.handler(
      async ({ input, context: { actor } }) => {
        await repos.getBot(actor, input.botId);
        const rows = await prisma.$queryRaw<Array<Parameters<typeof sessionDto>[0]>>`
        SELECT t.id, t.title, t.status, t."runId", t."t3ThreadId", t."environmentId",
          t."createdAt", t."updatedAt", t."stoppedAt", t."pendingKey"
        FROM t3_thread_bindings t
        WHERE t."spaceId" = ${actor.spaceId} AND t."userId" = ${actor.userId}
          AND t."botId" = ${input.botId} AND t."environmentId" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM scratchpad_items i
            WHERE i.id = t."holdingId" AND i."spaceId" = t."spaceId"
              AND i."userId" = t."userId" AND i."botId" = t."botId"
          )
        ORDER BY t."createdAt" DESC, t.id DESC LIMIT 50
      `;
        const now = Date.now();
        return rows.map((row) => sessionDto(row, now)).filter(({ session }) => session !== null);
      },
    ),
    timeline: authed.holdings.timeline.handler(async ({ input, context: { actor } }) => {
      let bot: Awaited<ReturnType<typeof repos.getBot>>;
      try {
        bot = await repos.getBot(actor, input.botId);
      } catch (error) {
        if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
        throw error;
      }
      const scope = { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId };
      if (!input.itemId && input.conversation) {
        const threadId = bot.thread?.id;
        if (!threadId) return { events: [], sessions: [], waitingRunId: null };
        const { before: requestedBefore, activeRunId, afterFailureSeq } = input.conversation;
        // Read the clear boundary and retained runs from one snapshot so timeline
        // pagination does not take a lock that blocks conversation writes.
        return prisma.$transaction(
          async (tx) => {
            const thread = await tx.thread.findUnique({
              where: { id: threadId },
              select: { nextEventSeq: true, historyCompactionGeneration: true },
            });
            // Keep the event type literal so a prepared plan can use the partial index.
            const [cleared] = await tx.$queryRaw<{ seq: number }[]>`
              SELECT seq FROM events WHERE "threadId" = ${threadId} AND type = 'thread.cleared'
              ORDER BY seq DESC LIMIT 1
            `;
            const clearEventSeq = cleared?.seq ?? -1;
            const cursor = requestedBefore?.cursor;
            const before =
              requestedBefore?.clearEventSeq === clearEventSeq &&
              (cleared ? typeof cursor === "number" : typeof cursor === "string")
                ? cursor
                : undefined;
            const scopedRuns = Prisma.sql`
              r."threadId" = ${threadId} AND r."spaceId" = ${scope.spaceId}
              AND r."userId" = ${scope.userId} AND r."botId" = ${scope.botId}
            `;
            const candidateRun = Prisma.sql`(r."holdingId" IS NOT NULL OR r.status = 'failed')`;
            const visibleTrigger = Prisma.sql`
              (r."holdingId" IS NOT NULL OR r.trigger NOT IN (${Prisma.join(THREAD_HIDDEN_RUN_TRIGGERS)}))
            `;
            // A run admitted after a clear can have a creation timestamp from
            // before it. Use subsequent events to exclude retained old runs.
            const postClearEvents = Prisma.sql`
              e."threadId" = ${threadId} AND e.seq > ${clearEventSeq}
              AND e.type IN ('run.queued', 'run.started', 'run.completed', 'run.failed', 'thread.message.created')
            `;
            const matchesRun = Prisma.sql`
              e.type <> 'thread.message.created' OR e.payload->>'messageId' = r."sourceMessageId"
            `;
            // Page the surviving event range before joining it to runs. A page
            // can have repeat events or no visible runs and still advance.
            const history = cleared
              ? tx.$queryRaw<{ id: string | null; cursor: number }[]>`
                  WITH event_page AS MATERIALIZED (
                    SELECT e."runId", e.type, e.payload, e.seq FROM events e
                    WHERE ${postClearEvents} AND e."runId" IS NOT NULL
                      ${typeof before === "number" ? Prisma.sql`AND e.seq < ${before}` : Prisma.empty}
                    ORDER BY e.seq DESC
                    LIMIT ${CONVERSATION_RUN_PAGE_SIZE + 1}
                  )
                  SELECT r.id, e.seq AS cursor FROM event_page e LEFT JOIN runs r
                    ON r.id = e."runId" AND (${matchesRun})
                      AND ${scopedRuns} AND ${candidateRun} AND ${visibleTrigger}
                  ORDER BY e.seq DESC
                `
              : tx.$queryRaw<{ id: string | null; cursor: string }[]>`
                  WITH run_page AS MATERIALIZED (
                    SELECT r.id, r."createdAt", r."holdingId", r.trigger FROM runs r
                    WHERE ${scopedRuns} AND ${candidateRun}
                      ${
                        typeof before === "string"
                          ? Prisma.sql`AND (r."createdAt", r.id) < (
                              SELECT cursor_run."createdAt", cursor_run.id FROM runs cursor_run
                              WHERE cursor_run."threadId" = ${threadId} AND cursor_run.id = ${before}
                            )`
                          : Prisma.empty
                      }
                    ORDER BY r."createdAt" DESC, r.id DESC
                    LIMIT ${CONVERSATION_RUN_PAGE_SIZE + 1}
                  )
                  SELECT CASE WHEN ${visibleTrigger} THEN r.id END AS id, r.id AS cursor
                  FROM run_page r ORDER BY r."createdAt" DESC, r.id DESC
                `;
            const [rows, active, failures] = await Promise.all([
              history,
              activeRunId && before === undefined
                ? tx.$queryRaw<{ id: string }[]>`
                  SELECT r.id FROM runs r WHERE ${scopedRuns}
                    AND r.id = ${activeRunId} AND ${candidateRun} AND ${visibleTrigger}
                    ${
                      cleared
                        ? Prisma.sql`AND EXISTS (
                      SELECT 1 FROM events e WHERE ${postClearEvents}
                        AND e."runId" = r.id AND (${matchesRun})
                    )`
                        : Prisma.empty
                    }
                `
                : [],
              !requestedBefore && afterFailureSeq !== undefined
                ? tx.$queryRaw<{ id: string | null; seq: number }[]>`
                    WITH failure_page AS MATERIALIZED (
                      SELECT e."runId", e.seq FROM events e
                      WHERE e."threadId" = ${threadId} AND e.type = 'run.failed'
                        AND e.seq > ${Math.max(afterFailureSeq, clearEventSeq)}
                      ORDER BY e.seq
                      LIMIT ${CONVERSATION_RUN_PAGE_SIZE + 1}
                    )
                    SELECT r.id, e.seq FROM failure_page e LEFT JOIN runs r
                      ON r.id = e."runId" AND ${scopedRuns} AND ${visibleTrigger} AND r.status = 'failed'
                    ORDER BY e.seq
                  `
                : [],
            ]);
            const historyPage = rows.slice(0, CONVERSATION_RUN_PAGE_SIZE);
            const pageIds = historyPage.flatMap(({ id }) => (id ? [id] : []));
            const olderRunCursor =
              rows.length > CONVERSATION_RUN_PAGE_SIZE
                ? (historyPage.at(-1)?.cursor ?? null)
                : null;
            // A failed run can appear behind a page the reader already loaded.
            // Track live failures by event order, independently of run history.
            const failurePage = failures.slice(0, CONVERSATION_RUN_PAGE_SIZE);
            const moreFailures = failures.length > CONVERSATION_RUN_PAGE_SIZE;
            const failureEventSeq = moreFailures
              ? failurePage.at(-1)?.seq
              : (thread?.nextEventSeq ?? 0) - 1;
            const ids = [
              ...new Set([
                ...pageIds,
                ...active.map(({ id }) => id),
                ...failurePage.flatMap(({ id }) => (id ? [id] : [])),
              ]),
            ];
            const runs = ids.length
              ? await tx.run.findMany({
                  where: { ...scope, threadId, id: { in: ids } },
                  select: runFields,
                })
              : [];
            const byId = new Map(runs.map((run) => [run.id, run]));
            const page = ids.flatMap((id) => {
              const run = byId.get(id);
              return run ? [run] : [];
            });
            return {
              events: page.map(holdingRunActivity),
              sessions: [],
              waitingRunId: null,
              olderRunCursor,
              clearEventSeq,
              clearGeneration: thread?.historyCompactionGeneration ?? 0,
              ...(before === undefined && {
                latestHistoryEventSeq: (thread?.nextEventSeq ?? 0) - 1,
                ...(!cleared && {
                  latestHistoryRunIds: historyPage.flatMap(({ cursor }) =>
                    typeof cursor === "string" ? [cursor] : [],
                  ),
                }),
              }),
              ...(!requestedBefore && { failureEventSeq, moreFailures }),
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        );
      }
      const rows = await prisma.scratchpadItem.findMany({
        where: {
          ...scope,
          ...(input.itemId
            ? { id: input.itemId }
            : { OR: [{ threadId: bot.thread?.id ?? null }, { threadId: null }] }),
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: input.itemId ? 1 : 30,
        select: {
          id: true,
          kind: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          closedOutcome: true,
          lastLookAt: true,
        },
      });
      if (input.itemId && !rows.length) throw new ORPCError("NOT_FOUND");
      const holdingId = { in: rows.map((row) => row.id) };
      const [runs, bindings] = rows.length
        ? await Promise.all([
            prisma.run.findMany({
              where: { spaceId: scope.spaceId, userId: scope.userId, holdingId },
              select: runFields,
              orderBy: { createdAt: "desc" },
              take: 60,
            }),
            prisma.t3ThreadBinding.findMany({
              where: { ...scope, holdingId },
              select: { ...sessionFields, holdingId: true },
              orderBy: { createdAt: "desc" },
              take: 60,
            }),
          ])
        : [[], []];
      const events: HoldingActivity[] = [];
      for (const row of rows) {
        if (row.kind !== "standing")
          events.push({
            id: `added-${row.id}`,
            itemId: row.id,
            kind: "added",
            at: row.createdAt.toISOString(),
          });
        if (row.status !== "open")
          events.push({
            id: `state-${row.id}`,
            itemId: row.id,
            kind: row.status === "done" ? "closed" : "paused",
            at: row.updatedAt.toISOString(),
            ...(row.closedOutcome ? { label: row.closedOutcome } : {}),
          });
        if (row.lastLookAt && row.kind === "standing")
          events.push({
            id: `looked-${row.id}`,
            itemId: row.id,
            kind: "looked",
            at: row.lastLookAt.toISOString(),
          });
      }
      const now = Date.now();
      const sessions = bindings.map((row) => sessionDto(row, now));
      for (const row of bindings) {
        if (!row.holdingId) continue;
        events.push({
          id: `started-${row.id}`,
          itemId: row.holdingId,
          kind: "t3_started",
          at: row.createdAt.toISOString(),
          label: row.title,
        });
        if (isT3TerminalStatus(row.status) || row.stoppedAt)
          events.push({
            id: `ended-${row.id}`,
            itemId: row.holdingId,
            kind: "t3_ended",
            at: (row.stoppedAt ?? row.updatedAt).toISOString(),
            label: row.title,
            status: row.status,
          });
      }
      for (const run of runs) {
        if (!run.holdingId) continue;
        if (run.startedAt && run.clientNonce?.startsWith(`holding:${run.holdingId}:timer:`)) {
          events.push({
            id: `wake-${run.id}`,
            itemId: run.holdingId,
            kind: "wake",
            at: run.startedAt.toISOString(),
          });
        }
        events.push(holdingRunActivity(run));
      }
      const waitingRun = input.itemId && runs.find((run) => run.status === "waiting_input");
      return {
        events: events.sort((a, b) => a.at.localeCompare(b.at)),
        sessions,
        waitingRunId: waitingRun ? waitingRun.id : null,
      };
    }),
    reassign: newWork.holdings.reassign.handler(async ({ input, context: { actor } }) => {
      await Promise.all([repos.getBot(actor, input.botId), repos.getBot(actor, input.toBotId)]);
      const result = await closeHoldingFromTool(
        {
          prisma,
          onHandoffCreated: async (handoff) => {
            await processHoldingWake(deps, handoff.newHoldingId);
          },
        },
        {
          ...actor,
          botId: input.botId,
          id: input.itemId,
          toBotId: input.toBotId,
          outcome: "handed_off",
          summary: "Reassigned by Owner to",
          initiatedByOwner: true,
        },
      );
      if (!("item" in result)) throw new ORPCError("BAD_REQUEST", { message: result.error });
      return result.item;
    }),
  };
}
