import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient, WorkPoolDispatch } from "@rakazo/db";
import { Prisma, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { t3WakeBindingId } from "./t3-thread-wake.js";
import { inheritedWorkPoolAnswers } from "./work-pool-answers.js";
import type { WorkPoolBotStage, WorkPoolConfig } from "./work-pool-config.js";
import { workPoolBotStages } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import { WORK_POOL_COMMENT_SUFFIX, WorkPoolRequestError } from "./work-pool-provider.js";
import type { WorkPoolTool } from "./work-pool-tools.js";
import { NEEDS_VERIFICATION, sameWorkPoolStage, workPoolWrites } from "./work-pool-writes.js";

const POLL_MS = 90_000;
// A handoff has separate guarded comment, owner and stage writes plus readback.
const TOOL_MS = 8 * 60_000;
const MAX_REDISPATCHES = 2;

type WorkPoolRun = {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  trigger: string;
  workerId: string;
  fence: number;
};

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function itemScope(
  poolId: string,
  itemId: string,
  identity: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
  },
  revision?: string,
) {
  const { spaceId, botId, userId, threadId } = identity;
  const scope = [poolId, itemId, { spaceId, botId, userId, threadId }];
  // The first recovery workers included the item's revision in this digest.
  return digest(revision === undefined ? ["work-pool-item", ...scope] : [...scope, revision]);
}

function revision(item: WorkPoolItem) {
  return digest([
    item.stage,
    item.stageVersion,
    item.title,
    item.body,
    item.repository,
    item.reopenId,
    item.revisionComments,
  ]);
}

function sameStage(dispatch: WorkPoolDispatch | undefined, item: WorkPoolItem) {
  return dispatch !== undefined && sameWorkPoolStage(dispatch, item);
}

export function createWorkPool(deps: {
  config: WorkPoolConfig;
  provider: WorkPoolProvider;
  prisma: PrismaClient;
  jobs: JobPublisher;
}) {
  const { config, provider, prisma, jobs } = deps;
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const moveTargets = async (stage: string, signal: AbortSignal) =>
    (await provider.stages(signal)).filter((name) => name !== stage);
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
        body: comment.body.replace(WORK_POOL_COMMENT_SUFFIX, "").slice(0, 3000),
      })),
      checkoutDirectory: checkoutFor(item),
    };
  }

  function writes(entry: WorkPoolDispatch, signal: AbortSignal) {
    return workPoolWrites(
      provider,
      entry,
      async (data) => {
        await prisma.workPoolDispatch.update({
          where: { poolId_itemId: { poolId, itemId: entry.itemId } },
          data,
        });
      },
      signal,
    );
  }

  async function sendExhaustionNotice(entry: WorkPoolDispatch, signal: AbortSignal) {
    const item = await provider.read(entry.itemId, signal);
    if (!item || revision(item) !== entry.revision || (item.owner && item.owner !== entry.botName))
      return;
    const key = digest(["work-pool-exhausted", poolId, item.id, entry.revision]);
    if (await provider.hasComment(item.id, key, signal)) {
      await prisma.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: item.id } },
        data: { noticed: true },
      });
      return;
    }
    const receipt = await writes(entry, signal).step(
      { step: "notice", key, target: null },
      item,
      (guard) =>
        provider.comment(
          item.id,
          {
            key,
            author: entry.botName,
            body: "I stopped after two retries without progress. Update the item or reopen it to resume.",
          },
          guard,
          signal,
        ),
      async (latest) => revision(latest) === entry.revision,
    );
    if (!receipt) logger.warn("Work pool notice needs verification", { "run.id": entry.runId });
  }

  async function locked<T>(
    budgetMs: number,
    stopping: AbortSignal | undefined,
    operation: (tx: Prisma.TransactionClient, signal: AbortSignal) => Promise<T>,
  ) {
    return runAsSystem("coordinate the configured work pool", () =>
      prisma.$transaction(
        async (tx) => {
          const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${`work-pool:${poolId}`}, 0)) AS acquired
          `;
          if (!lock?.acquired) return undefined;
          const timeout = AbortSignal.timeout(budgetMs);
          const signal = stopping ? AbortSignal.any([timeout, stopping]) : timeout;
          return await operation(tx, signal);
        },
        { timeout: budgetMs + 5000 },
      ),
    );
  }

  async function tick(stopping?: AbortSignal): Promise<number> {
    const ids = await locked(POLL_MS, stopping, async (tx, signal) => {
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
              spaceId: true,
              botId: true,
              userId: true,
              threadId: true,
              origin: true,
              workPoolScope: true,
              workPoolBindings: {
                where: { stoppedAt: null },
                select: {
                  watching: true,
                  wakeKey: true,
                  wakeRunId: true,
                  workPoolWakeRunId: true,
                },
              },
            },
          },
        },
      });
      const carrierIds = previous.flatMap(({ run }) =>
        (run?.workPoolBindings ?? []).flatMap(
          (binding) => binding.workPoolWakeRunId ?? binding.wakeRunId ?? [],
        ),
      );
      const activeCarriers = new Set(
        carrierIds.length
          ? (
              await tx.run.findMany({
                where: {
                  id: { in: carrierIds },
                  origin: WORK_POOL_TRIGGER,
                  status: { in: [...ACTIVE_RUN_STATUSES] },
                },
                select: { id: true },
              })
            ).map(({ id }) => id)
          : [],
      );
      const byItem = new Map(previous.map((entry) => [entry.itemId, entry]));
      const eligibleById = new Map(
        [...botByName.values()].flatMap((bot) => (bot ? [[bot.id, bot] as const] : [])),
      );
      const slots = new Map<string, number>();
      const holds = new Map<string, string>();
      const active = new Set<string>();
      const legacyBot = (entry: (typeof previous)[number]) => {
        const bot = eligibleById.get(entry.botId);
        return bot?.name === entry.botName ? bot : undefined;
      };
      const matchesScope = (entry: (typeof previous)[number]) =>
        (entry.spaceId ?? entry.run?.spaceId ?? legacyBot(entry)?.thread?.spaceId) ===
        config.spaceId;
      const reserve = (itemId: string, botName: string) => {
        holds.set(itemId, botName);
        slots.set(botName, (slots.get(botName) ?? 0) + 1);
      };
      for (const item of items) {
        const entry = byItem.get(item.id);
        if (
          entry?.run &&
          matchesScope(entry) &&
          sameStage(entry, item) &&
          (entry.run.workPoolBindings.some(
            (binding) =>
              binding.watching ||
              binding.wakeKey ||
              activeCarriers.has(binding.workPoolWakeRunId ?? binding.wakeRunId ?? ""),
          ) ||
            ACTIVE_RUN_STATUSES.some((status) => status === entry.run?.status))
        ) {
          active.add(item.id);
          reserve(item.id, entry.botName);
        }
        if (item.owner && holds.get(item.id) !== item.owner) {
          reserve(item.id, item.owner);
        }
      }

      const queued: string[] = [];
      for (const item of items) {
        signal.throwIfAborted();
        const stage = route(item);
        const bot = stage && botByName.get(config.bots[stage]);
        const entry = byItem.get(item.id);
        if (entry && !matchesScope(entry)) continue;
        if (entry?.run?.origin === WORK_POOL_TRIGGER && entry.run.workPoolScope) {
          const identity = entry.run;
          const oldScope = itemScope(poolId, item.id, identity, entry.revision);
          if (identity.workPoolScope === oldScope) {
            await tx.run.updateMany({
              where: {
                spaceId: identity.spaceId,
                botId: identity.botId,
                userId: identity.userId,
                threadId: identity.threadId,
                origin: WORK_POOL_TRIGGER,
                workPoolScope: oldScope,
              },
              data: { workPoolScope: itemScope(poolId, item.id, identity) },
            });
          }
        }
        const fingerprint = revision(item);
        if (entry?.pendingWrite && !(item.reopenId && item.reopenId !== entry.reopenId)) {
          if (!(await writes(entry, signal).reconcile()))
            logger.warn("Work pool write needs verification", { "run.id": entry.runId });
          continue;
        }
        if (!bot?.thread || active.has(item.id)) continue;
        if (
          item.owner &&
          !(
            entry?.botId === bot.id &&
            (entry.userId ?? entry.run?.userId ?? legacyBot(entry)?.userId) === bot.userId &&
            entry.botName === item.owner &&
            sameStage(entry, item)
          )
        )
          continue;
        if (entry && !entry.spaceId && sameStage(entry, item)) {
          // Historical assignments have no confirmed progress or answer receipts. Keep
          // their current revision dormant until a new revision is observed.
          await tx.workPoolDispatch.update({
            where: { poolId_itemId: { poolId, itemId: item.id } },
            data: {
              spaceId: config.spaceId,
              userId: entry.run?.userId ?? legacyBot(entry)?.userId,
              revision: `legacy:${fingerprint}`,
              reopenId: item.reopenId,
              claimed: entry.claimed || item.owner === entry.botName,
            },
          });
          continue;
        }
        if (entry?.revision === `legacy:${fingerprint}`) continue;
        const retry = entry?.revision === fingerprint;
        if (retry) {
          if (
            !entry.run ||
            entry.progressed ||
            entry.noticed ||
            !["completed", "failed", "cancelled"].includes(entry.run.status)
          )
            continue;
          if (entry.redispatches >= MAX_REDISPATCHES) {
            await sendExhaustionNotice(entry, signal).catch(() => {
              logger.warn("Work pool exhaustion notice deferred", { "run.id": entry.runId });
            });
            continue;
          }
        }
        const hasSlot = holds.get(item.id) === bot.name;
        if (!hasSlot && (slots.get(bot.name) ?? 0) >= config.maxItemsPerBot) continue;

        const itemFacts = JSON.stringify(facts(item), null, 2).replaceAll("<", "\\u003c");
        const identity = {
          spaceId: config.spaceId,
          botId: bot.id,
          userId: bot.userId,
          threadId: bot.thread.id,
        };
        const workPoolScope = itemScope(poolId, item.id, identity);
        const answers = await inheritedWorkPoolAnswers(tx, identity, workPoolScope);
        const task = await tx.task.create({
          data: {
            ...identity,
            status: "queued",
            prompt: `<work_pool_item>\n${itemFacts}\n</work_pool_item>${answers}`,
          },
        });
        const run = await tx.run.create({
          data: {
            ...identity,
            taskId: task.id,
            status: "queued",
            trigger: WORK_POOL_TRIGGER,
            origin: WORK_POOL_TRIGGER,
            workPoolScope,
            wakeAt: new Date(),
          },
        });
        const dispatch = {
          revision: fingerprint,
          stage: item.stage,
          stageVersion: item.stageVersion,
          botId: bot.id,
          botName: bot.name,
          spaceId: config.spaceId,
          userId: bot.userId,
          redispatches: retry ? entry.redispatches + 1 : 0,
          progressed: false,
          claimed: sameStage(entry, item) ? (entry?.claimed ?? false) : false,
          noticed: false,
          pendingWrite: Prisma.DbNull,
          reopenId: item.reopenId,
          runId: run.id,
        };
        await tx.workPoolDispatch.upsert({
          where: { poolId_itemId: { poolId, itemId: item.id } },
          create: { poolId, itemId: item.id, ...dispatch },
          update: dispatch,
        });
        if (!hasSlot) reserve(item.id, bot.name);
        queued.push(run.id);
      }
      return queued;
    });
    if (!ids) return 0;
    for (const id of ids) {
      await runAsSystem("publish a work pool wake", () => jobs.enqueue(runContinueJob(id))).catch(
        () => {
          logger.warn("Work pool wake deferred to run recovery");
        },
      );
    }
    return ids.length;
  }

  function liveRun(store: Pick<Prisma.TransactionClient, "run">, run: WorkPoolRun) {
    return store.run.findFirst({
      where: {
        id: run.id,
        spaceId: config.spaceId,
        botId: run.botId,
        userId: run.userId,
        threadId: run.threadId,
        trigger: WORK_POOL_TRIGGER,
        origin: WORK_POOL_TRIGGER,
        status: "running",
        leaseOwner: run.workerId,
        leaseFence: run.fence,
        leaseExpiresAt: { gt: new Date() },
        bot: { archivedAt: null, userId: run.userId, name: { in: [...botNames] } },
        space: { deletingAt: null },
      },
      select: { clientNonce: true },
    });
  }

  async function assignment(
    store: Pick<
      Prisma.TransactionClient,
      "workPoolDispatch" | "t3ThreadBinding" | "run" | "spaceMember"
    >,
    run: WorkPoolRun,
    bindingId?: string,
  ) {
    if (run.spaceId !== config.spaceId || run.trigger !== WORK_POOL_TRIGGER) return undefined;
    const current = await liveRun(store, run);
    if (!current || t3WakeBindingId(current.clientNonce) !== bindingId) return undefined;
    const identity = {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      threadId: run.threadId,
    };
    const member = await store.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
      select: { id: true },
    });
    if (!member) return undefined;
    const binding = bindingId
      ? await store.t3ThreadBinding.findFirst({
          where: { ...identity, id: bindingId, stoppedAt: null },
          select: { workPoolRunId: true, workPoolWakeRunId: true, wakeRunId: true },
        })
      : undefined;
    const id = bindingId
      ? (binding?.workPoolWakeRunId ?? binding?.wakeRunId) === run.id
        ? binding?.workPoolRunId
        : undefined
      : run.id;
    if (!id) return undefined;
    return (
      (await store.workPoolDispatch.findFirst({
        where: {
          poolId,
          runId: id,
          botId: run.botId,
          run: { ...identity, origin: WORK_POOL_TRIGGER },
        },
      })) ?? undefined
    );
  }

  function assignedStage(entry: WorkPoolDispatch, item: WorkPoolItem | null): item is WorkPoolItem {
    const stage = item && route(item);
    return Boolean(item && stage && config.bots[stage] === entry.botName && sameStage(entry, item));
  }

  function diagnostic(error: unknown) {
    if (error instanceof WorkPoolRequestError)
      return error.status ? `${error.reason}:${error.status}` : error.reason;
    return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unavailable";
  }

  async function tool(
    run: WorkPoolRun,
    name: WorkPoolTool,
    args: Record<string, unknown>,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
    let outcome = "error";
    try {
      const result = (await locked(TOOL_MS, stopping, async (tx, signal) => {
        const entry = await assignment(tx, run, bindingId);
        if (!entry) return { error: "This run has no current work pool assignment" };
        const item = await provider.read(entry.itemId, signal);
        if (name === "work_pool_read" && item && entry.pendingWrite)
          return { ...facts(item), moveTargets: [], status: "needs_verification" };
        if (!assignedStage(entry, item))
          return { error: "The work pool item has changed stages or is unavailable" };
        if (name === "work_pool_read")
          return {
            ...facts(item),
            moveTargets: entry.pendingWrite ? [] : await moveTargets(item.stage, signal),
            ...(entry.pendingWrite && { status: "needs_verification" }),
          };
        if (entry.pendingWrite) return NEEDS_VERIFICATION;
        if (item.owner && item.owner !== entry.botName)
          return { error: "The work pool item already has an owner" };
        const stillCurrent = async () => Boolean(await assignment(tx, run, bindingId));
        const effects = writes(entry, signal);
        if (name === "work_pool_claim") {
          if (!item.owner) {
            const claim = await effects.step(
              {
                step: "claim",
                key: digest([poolId, item.id, entry.stageVersion, "claim"]),
                target: null,
              },
              item,
              (guard) => provider.setOwner(item.id, entry.botName, guard, signal),
              stillCurrent,
            );
            if (claim === "rejected") return { error: "GitHub rejected the work pool claim" };
            if (!claim) return NEEDS_VERIFICATION;
          }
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
        const target =
          name === "work_pool_move" && typeof args.stage === "string" ? args.stage : null;
        if (name === "work_pool_move") {
          const targets = await moveTargets(item.stage, signal);
          if (!target || !targets.includes(target))
            return { error: "Choose an available work pool stage", stages: targets };
        }
        // Keep the marker identity compatible with comments posted before recovery was added.
        const key = digest([item.id, entry.stageVersion, entry.botId, body]);
        const commented = (await effects.hasComment(key))
          ? item
          : await effects.step(
              { step: "comment", key, target },
              item,
              (guard) =>
                provider.comment(
                  item.id,
                  {
                    author: entry.botName,
                    body,
                    key,
                  },
                  guard,
                  signal,
                ),
              stillCurrent,
            );
        if (!commented || commented === "rejected") return NEEDS_VERIFICATION;
        if (!target) return { commented: true };
        const cleared = await effects.step(
          { step: "clear_owner", key, target },
          commented,
          (guard) => provider.setOwner(item.id, null, guard, signal),
          stillCurrent,
        );
        if (!cleared || cleared === "rejected") return NEEDS_VERIFICATION;
        const moved = await effects.step(
          { step: "stage", key, target },
          cleared,
          (guard) => provider.setStage(item.id, target, guard, signal),
          stillCurrent,
        );
        return moved && moved !== "rejected" ? { stage: target, owner: null } : NEEDS_VERIFICATION;
      })) ?? { error: "The work pool is busy. Try again shortly" };
      outcome =
        "status" in result ? String(result.status) : "error" in result ? "rejected" : "confirmed";
      return result;
    } catch (error) {
      outcome = diagnostic(error);
      return {
        error: "Could not verify the current work pool item. Try again after checking the board.",
      };
    } finally {
      const stageKey =
        name === "work_pool_move" &&
        Object.entries(config.stages).find(([, value]) => value === args.stage)?.[0];
      logger.info("Work pool tool", {
        "run.id": run.id,
        tool: name,
        ...(name === "work_pool_move" && { stage: stageKey || "[invalid]" }),
        outcome,
      });
    }
  }

  let task: Promise<void> | undefined;
  const stopping = new AbortController();
  return {
    tick,
    tool,
    async describeAssignment(run: WorkPoolRun, bindingId?: string, stopping?: AbortSignal) {
      let assignedRunId: string | undefined;
      try {
        const entry = await runAsSystem("read the current work pool assignment", () =>
          assignment(prisma, run, bindingId),
        );
        if (!entry?.runId) return undefined;
        assignedRunId = entry.runId;
        const deadline = AbortSignal.timeout(POLL_MS);
        const signal = stopping ? AbortSignal.any([deadline, stopping]) : deadline;
        const item = await provider.read(entry.itemId, signal);
        return assignedStage(entry, item)
          ? {
              runId: entry.runId,
              moveTargets: entry.pendingWrite ? [] : await moveTargets(item.stage, signal),
            }
          : undefined;
      } catch (error) {
        logger.warn("Work pool tool discovery failed", {
          "run.id": run.id,
          outcome: diagnostic(error),
        });
        // Delegated work still belongs to this assignment during a board outage.
        // Each invocation rechecks the live item, and no move target is offered.
        if (assignedRunId) return { runId: assignedRunId, moveTargets: [] };
      }
    },
    start() {
      task ??= (async () => {
        while (!stopping.signal.aborted) {
          const started = Date.now();
          try {
            await tick(stopping.signal);
          } catch (error) {
            if (!stopping.signal.aborted)
              logger.warn("Work pool heartbeat failed", { outcome: diagnostic(error) });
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
