import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents, WorkPoolDispatch } from "@rakazo/db";
import { appendEventInTransaction, runAsSystem, workPoolItemLink } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { WorkPoolBotStage, WorkPoolConfig } from "./work-pool-config.js";
import { workPoolBotStages } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";

import type { WorkPoolTool } from "./work-pool-tools.js";

const OPERATION_MS = 25_000;

type WorkPoolRun = {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  trigger: string;
  workPoolSourceRunId?: string | null;
  workerId: string;
  fence: number;
};

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function revision(item: WorkPoolItem) {
  return digest([
    item.stage,
    item.stageVersion,
    item.title,
    item.body,
    item.repository,
    item.commentCount,
    item.comments,
  ]);
}

function sameStage(dispatch: WorkPoolDispatch | undefined, item: WorkPoolItem) {
  return dispatch?.stage === item.stage && dispatch.stageVersion === item.stageVersion;
}

export function createWorkPool(deps: {
  config: WorkPoolConfig;
  provider: WorkPoolProvider;
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
}) {
  const { config, provider, prisma, jobs } = deps;
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const stageByName = new Map(Object.entries(config.stages).map(([key, value]) => [value, key]));
  const botNames = new Set(Object.values(config.bots));
  const logger = getLogger();

  const checkoutFor = (item: WorkPoolItem) =>
    item.repository ? (config.repositories[item.repository.toLowerCase()] ?? null) : null;

  function route(item: WorkPoolItem): WorkPoolBotStage | undefined {
    const stage = workPoolBotStages.find((key) => config.stages[key] === item.stage);
    if (stage) return checkoutFor(item) ? stage : "product";
  }

  function facts(item: WorkPoolItem) {
    return {
      title: item.title.slice(0, 512),
      body: item.body.slice(0, 16_000),
      repository: item.repository,
      url: item.url,
      stage: item.stage,
      owner: item.owner,
      comments: item.comments.map((comment) => ({
        author: comment.author,
        at: comment.at || null,
        body: comment.body
          .replace(/\n\n<!-- work-pool-comment:[a-f0-9]{64} -->$/, "")
          .slice(0, 3000),
      })),
      checkoutDirectory: checkoutFor(item),
    };
  }

  async function locked<T>(
    operation: (tx: Prisma.TransactionClient, signal: AbortSignal) => Promise<T>,
    stopping?: AbortSignal,
  ) {
    return runAsSystem("coordinate the configured work pool", () =>
      prisma.$transaction(
        async (tx) => {
          const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${`work-pool:${poolId}`}, 0)) AS acquired
          `;
          if (!lock?.acquired) return undefined;
          const timeout = AbortSignal.timeout(OPERATION_MS);
          const signal = stopping ? AbortSignal.any([timeout, stopping]) : timeout;
          return await operation(tx, signal);
        },
        { timeout: OPERATION_MS + 5000 },
      ),
    );
  }

  async function tick(stopping?: AbortSignal): Promise<number> {
    const ids = await locked(async (tx, signal) => {
      const bots = await tx.bot.findMany({
        where: {
          spaceId: config.spaceId,
          archivedAt: null,
          name: { in: [...botNames] },
          space: { deletingAt: null },
        },
        select: {
          id: true,
          name: true,
          userId: true,
          thread: { select: { id: true, userId: true, spaceId: true } },
        },
      });
      const members = await tx.spaceMember.findMany({
        where: { spaceId: config.spaceId, userId: { in: bots.map((bot) => bot.userId) } },
        select: { userId: true },
      });
      const memberIds = new Set(members.map((member) => member.userId));
      const botByName = new Map<string, (typeof bots)[number] | undefined>();
      for (const bot of bots) {
        const eligible =
          !botByName.has(bot.name) &&
          bot.thread?.spaceId === config.spaceId &&
          bot.thread.userId === bot.userId &&
          memberIds.has(bot.userId);
        botByName.set(bot.name, eligible ? bot : undefined);
      }
      const items = await provider.list(signal);
      if (!items.length) return [];
      const previous = await tx.workPoolDispatch.findMany({
        where: { poolId, itemId: { in: items.map(({ id }) => id) } },
        include: {
          run: {
            select: {
              status: true,
              workPoolBindings: {
                where: { watching: true, stoppedAt: null },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      });
      const byItem = new Map(previous.map((entry) => [entry.itemId, entry]));
      const slots = new Map<string, number>();
      const holds = new Map<string, string>();
      const active = new Set<string>();
      const reserve = (itemId: string, botName: string) => {
        holds.set(itemId, botName);
        slots.set(botName, (slots.get(botName) ?? 0) + 1);
      };
      for (const item of items) {
        const entry = byItem.get(item.id);
        if (
          entry?.run &&
          sameStage(entry, item) &&
          (entry.run.workPoolBindings.length > 0 ||
            ACTIVE_RUN_STATUSES.some((status) => status === entry.run?.status))
        ) {
          active.add(item.id);
          reserve(item.id, entry.botName);
        }
        if (item.owner && holds.get(item.id) !== item.owner) {
          reserve(item.id, item.owner);
        }
      }

      const queued: Array<{ runId: string; threadId: string; seq: number }> = [];
      for (const item of items) {
        signal.throwIfAborted();
        const stage = route(item);
        const bot = stage && botByName.get(config.bots[stage]);
        if (!bot?.thread || active.has(item.id)) continue;
        const entry = byItem.get(item.id);
        if (
          item.owner &&
          !(entry?.botId === bot.id && entry.botName === item.owner && sameStage(entry, item))
        )
          continue;
        const fingerprint = revision(item);
        if (entry?.revision === fingerprint) continue;
        const hasSlot = holds.get(item.id) === bot.name;
        if (!hasSlot && (slots.get(bot.name) ?? 0) >= config.maxItemsPerBot) continue;

        const labels = Object.entries(config.stages)
          .map(([key, name]) => `${key}: ${name}`)
          .join(", ");
        const itemFacts = JSON.stringify(facts(item), null, 2).replaceAll("<", "\\u003c");
        const identity = {
          spaceId: config.spaceId,
          botId: bot.id,
          userId: bot.userId,
          threadId: bot.thread.id,
        };
        const task = await tx.task.create({
          data: {
            ...identity,
            status: "queued",
            prompt: `Work pool stages: ${labels}.\n<work_pool_item>\n${itemFacts}\n</work_pool_item>`,
          },
        });
        const run = await tx.run.create({
          data: {
            ...identity,
            taskId: task.id,
            status: "queued",
            trigger: WORK_POOL_TRIGGER,
            origin: WORK_POOL_TRIGGER,
            workPoolItemUrl: workPoolItemLink(item.url),
            wakeAt: new Date(),
          },
        });
        const dispatch = {
          revision: fingerprint,
          stage: item.stage,
          stageVersion: item.stageVersion,
          botId: bot.id,
          botName: bot.name,
          runId: run.id,
        };
        await tx.workPoolDispatch.upsert({
          where: { poolId_itemId: { poolId, itemId: item.id } },
          create: { poolId, itemId: item.id, ...dispatch },
          update: dispatch,
        });
        if (!hasSlot) reserve(item.id, bot.name);
        const event = await appendEventInTransaction(tx, {
          ...identity,
          runId: run.id,
          type: "run.queued",
          payload: { trigger: WORK_POOL_TRIGGER },
        });
        queued.push({ runId: run.id, threadId: event.threadId, seq: event.seq });
      }
      return queued;
    }, stopping);
    if (!ids) return 0;
    for (const { runId, threadId, seq } of ids) {
      await deps.events.notify(threadId, seq).catch(() => {
        logger.warn("Work pool dispatch notification deferred to catch-up");
      });
      await runAsSystem("publish a work pool wake", () =>
        jobs.enqueue(runContinueJob(runId)),
      ).catch(() => {
        logger.warn("Work pool wake deferred to run recovery");
      });
    }
    return ids.length;
  }

  async function assignmentRunId(
    store: Pick<Prisma.TransactionClient, "workPoolDispatch" | "t3ThreadBinding">,
    run: Pick<
      WorkPoolRun,
      "id" | "spaceId" | "botId" | "userId" | "threadId" | "trigger" | "workPoolSourceRunId"
    >,
    bindingId?: string,
  ): Promise<string | undefined> {
    if (run.spaceId !== config.spaceId || run.trigger !== WORK_POOL_TRIGGER) return undefined;
    if (!bindingId) return run.id;
    const binding = await store.t3ThreadBinding.findFirst({
      where: {
        id: bindingId,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        threadId: run.threadId,
        watching: true,
        stoppedAt: null,
        ...(run.workPoolSourceRunId
          ? { workPoolRunId: run.workPoolSourceRunId }
          : { wakeRunId: run.id }),
      },
      select: { workPoolRunId: true },
    });
    if (!binding?.workPoolRunId) return undefined;
    const assignment = await store.workPoolDispatch.findFirst({
      where: { poolId, runId: binding.workPoolRunId, botId: run.botId },
      select: { runId: true },
    });
    return assignment?.runId ?? undefined;
  }

  async function tool(
    run: WorkPoolRun,
    name: WorkPoolTool,
    args: Record<string, unknown>,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
    return (
      (await locked(async (tx, signal) => {
        const current = await tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: config.spaceId,
            botId: run.botId,
            userId: run.userId,
            threadId: run.threadId,
            ...(bindingId && { clientNonce: { startsWith: `t3-wake:${bindingId}:` } }),
            trigger: run.trigger,
            status: "running",
            leaseOwner: run.workerId,
            leaseFence: run.fence,
            leaseExpiresAt: { gt: new Date() },
            bot: { archivedAt: null, name: { in: [...botNames] } },
          },
          select: { id: true },
        });
        const root = current && (await assignmentRunId(tx, run, bindingId));
        const entry =
          root &&
          (await tx.workPoolDispatch.findFirst({
            where: {
              poolId,
              runId: root,
              botId: run.botId,
              run: { spaceId: run.spaceId, userId: run.userId, origin: WORK_POOL_TRIGGER },
            },
          }));
        if (!root || !entry) return { error: "This run has no current work pool assignment" };
        const member = await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
          select: { id: true },
        });
        if (!member) return { error: "The Bot owner no longer has access to the work pool Space" };
        const item = await provider.read(entry.itemId, signal);
        const stage = item && route(item);
        if (!item || !stage || config.bots[stage] !== entry.botName || !sameStage(entry, item))
          return { error: "The work pool item has changed stages or is unavailable" };
        if (name === "work_pool_read") return facts(item);
        if (item.owner && item.owner !== entry.botName)
          return { error: "The work pool item already has an owner" };
        if (name === "work_pool_claim") {
          if (!item.owner) await provider.setOwner(item.id, entry.botName, signal);
          return { owner: entry.botName };
        }
        if (!item.owner) return { error: "Claim this work pool item first" };
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (
          !body ||
          body.length > 4000 ||
          body.includes("<!-- work-pool-comment:") ||
          body.includes("<!-- /work-pool-comment")
        )
          return { error: "Provide a work pool comment of 1 to 4000 characters" };
        const next = args.stage;
        if (
          name === "work_pool_move" &&
          (typeof next !== "string" || !stageByName.has(next) || item.stage === next)
        )
          return { error: "Choose a different configured work pool stage", stages: config.stages };
        const pullRequest = name === "work_pool_comment" ? args.pullRequest : undefined;
        if (
          pullRequest !== undefined &&
          typeof pullRequest !== "string" &&
          typeof pullRequest !== "number"
        )
          return { error: "Provide a GitHub pull request URL or a positive pull request number" };
        const posted = await provider.comment(
          item.id,
          {
            author: entry.botName,
            body,
            key: digest([item.id, entry.stageVersion, entry.botId, body]),
            ...(pullRequest !== undefined && { pullRequest }),
          },
          signal,
        );
        if (posted && "error" in posted) return posted;
        if (name === "work_pool_move" && typeof next === "string") {
          const sourceStage = item.stage;
          // Publish the handoff before making the next stage visible. If the last
          // write fails the item stays in its current stage and can be reclaimed.
          await provider.setOwner(item.id, null, signal);
          await provider.setStage(item.id, next, signal);
          const destination = stageByName.get(next);
          const result =
            destination === "development" &&
            (sourceStage === config.stages.review || sourceStage === config.stages.testing)
              ? "changes_requested"
              : destination;
          await tx.run.updateMany({
            where: {
              id: root,
              spaceId: run.spaceId,
              userId: run.userId,
              threadId: run.threadId,
              botId: run.botId,
            },
            data: { workPoolResult: result },
          });
          return { stage: next, owner: null };
        }
        await tx.run.updateMany({
          where: {
            id: root,
            spaceId: run.spaceId,
            userId: run.userId,
            threadId: run.threadId,
            botId: run.botId,
            workPoolResult: null,
          },
          data: { workPoolResult: "commented" },
        });
        return { commented: true, ...posted };
      }, stopping)) ?? { error: "The work pool is busy. Try again shortly" }
    );
  }

  let task: Promise<void> | undefined;
  const stopping = new AbortController();
  return {
    tick,
    tool,
    continuationRunId(run: WorkPoolRun, bindingId: string) {
      return runAsSystem("read the work pool assignment linked to a T3 wake", () =>
        assignmentRunId(prisma, run, bindingId),
      );
    },
    start() {
      task ??= (async () => {
        while (!stopping.signal.aborted) {
          const started = Date.now();
          try {
            await tick(stopping.signal);
          } catch {
            if (!stopping.signal.aborted) logger.warn("Work pool heartbeat failed");
          }
          await sleep(
            Math.max(1, config.intervalSeconds * 1000 - (Date.now() - started)),
            undefined,
            {
              signal: stopping.signal,
            },
          ).catch(() => undefined);
        }
      })();
    },
    async stop() {
      stopping.abort();
      await task;
    },
  };
}

export type WorkPool = ReturnType<typeof createWorkPool>;
