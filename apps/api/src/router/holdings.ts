import { ORPCError } from "@orpc/server";
import {
  closeHoldingFromTool,
  isT3TerminalStatus,
  loadHoldingWaitKinds,
  mapScratchpadItem,
  processHoldingWake,
} from "@rakazo/adapters";
import type { BotT3Session, HoldingActivity } from "@rakazo/contracts";
import { T3SessionRefSchema } from "@rakazo/contracts";
import { THREAD_HIDDEN_RUN_TRIGGERS } from "@rakazo/core";
import { IsolationError } from "@rakazo/db";
import type { RouterBindings } from "./context.js";

const sessionFields = {
  id: true,
  title: true,
  status: true,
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

export function createBotT3SessionsRoute({ deps, repos, procedures: { authed } }: RouterBindings) {
  return authed.bots.t3Sessions.handler(async ({ input, context: { actor } }) => {
    await repos.getBot(actor, input.botId);
    const rows = await deps.prisma.t3ThreadBinding.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId },
      select: sessionFields,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
    });
    const now = Date.now();
    return rows.map((row) => sessionDto(row, now));
  });
}

export function createHoldingRoutes({
  deps,
  repos,
  procedures: { authed, newWork },
}: RouterBindings) {
  const { prisma } = deps;
  return {
    list: authed.holdings.list.handler(async ({ input, context: { actor } }) => {
      await repos.getBot(actor, input.botId);
      const scope = { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId };
      const rows = await prisma.scratchpadItem.findMany({
        where: scope,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      const holdingIds = rows.filter((row) => row.status === "open").map((row) => row.id);
      const waits = await loadHoldingWaitKinds(prisma, actor, holdingIds);
      return rows.map((row) => ({
        ...mapScratchpadItem(row),
        waitKinds: [...(waits.get(row.id) ?? [])],
      }));
    }),
    timeline: authed.holdings.timeline.handler(async ({ input, context: { actor } }) => {
      const bot = await repos.getBot(actor, input.botId);
      const scope = { spaceId: actor.spaceId, userId: actor.userId, botId: input.botId };
      if (!input.itemId && input.conversation) {
        const threadId = bot.thread?.id;
        if (!threadId) return { events: [], sessions: [], waitingRunId: null };
        const { before: requestedBefore, activeRunId } = input.conversation;
        return prisma.$transaction(async (tx) => {
          // Clear takes the thread lock before replacing its events. Read the boundary
          // and the retained runs together, as the transcript snapshot does.
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR SHARE`;
          const cleared = await tx.event.findFirst({
            where: { threadId, type: "thread.cleared" },
            orderBy: { seq: "desc" },
            select: { createdAt: true, seq: true },
          });
          const clearEventSeq = cleared?.seq ?? -1;
          const before =
            requestedBefore?.clearEventSeq === clearEventSeq ? requestedBefore.id : undefined;
          // Runs and the clear event can share a stored millisecond. For
          // that tie, only keep runs with evidence in the post-clear event log.
          const tiedRuns = cleared
            ? await tx.$queryRaw<{ id: string }[]>`
                SELECT r.id FROM runs r
                WHERE r."threadId" = ${threadId} AND r."spaceId" = ${scope.spaceId}
                  AND r."userId" = ${scope.userId} AND r."botId" = ${scope.botId}
                  AND r."createdAt" = ${cleared.createdAt}
                  AND EXISTS (SELECT 1 FROM events e
                    WHERE e."threadId" = r."threadId" AND e."runId" = r.id AND e.seq > ${cleared.seq}
                      AND (e.type IN ('run.queued', 'run.started')
                        OR (e.type = 'thread.message.created'
                          AND e.payload->>'messageId' = r."sourceMessageId")))
              `
            : [];
          const conversationScope = {
            ...scope,
            threadId,
            ...(cleared && {
              OR: [
                { createdAt: { gt: cleared.createdAt } },
                { id: { in: tiedRuns.map(({ id }) => id) } },
              ],
            }),
          };
          const [runs, activeRun] = await Promise.all([
            tx.run.findMany({
              where: {
                ...conversationScope,
                AND: [
                  {
                    OR: [
                      { holdingId: { not: null } },
                      { status: "failed", trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] } },
                    ],
                  },
                ],
              },
              ...(before && { cursor: { id: before }, skip: 1 }),
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: CONVERSATION_RUN_PAGE_SIZE + 1,
              select: runFields,
            }),
            activeRunId && !before
              ? tx.run.findFirst({
                  where: { ...conversationScope, id: activeRunId, holdingId: { not: null } },
                  select: runFields,
                })
              : null,
          ]);
          const page = runs.slice(0, CONVERSATION_RUN_PAGE_SIZE);
          const olderRunCursor =
            runs.length > CONVERSATION_RUN_PAGE_SIZE ? (page.at(-1)?.id ?? null) : null;
          if (activeRun && !page.some(({ id }) => id === activeRun.id)) page.push(activeRun);
          return {
            events: page.map(holdingRunActivity),
            sessions: [],
            waitingRunId: null,
            olderRunCursor,
            clearEventSeq,
          };
        });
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
      if (input.itemId && !rows.length) throw new IsolationError();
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
