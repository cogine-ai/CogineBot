import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient, ThreadEvents, WorkPoolDispatch } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { t3WakeBindingId } from "./t3-thread-wake.js";
import { inheritedWorkPoolAnswers } from "./work-pool-answers.js";
import type { WorkPoolBotStage, WorkPoolConfig } from "./work-pool-config.js";
import { workPoolBotStages } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolExclusiveWriteRequired,
  WorkPoolRequestError,
} from "./work-pool-provider.js";
import type { WorkPoolTool } from "./work-pool-tools.js";
import {
  confirmedOwnerClear,
  NEEDS_VERIFICATION,
  sameWorkPoolStage,
  savedHandoff,
  workPoolWrites,
} from "./work-pool-writes.js";

const POLL_MS = 90_000;
// A handoff has separate guarded comment, owner and stage writes plus readback.
const TOOL_MS = 12 * 60_000;
const LOCK_WAIT_MS = 15_000;
const LOCK_RETRY_MS = 250;
const MAX_REDISPATCHES = 2;
const EXHAUSTION_NOTICE =
  "I stopped after two retries without progress. Update the item or reopen it to resume.";

export type WorkPoolRun = {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  trigger: string;
  workerId: string;
  fence: number;
};

type WorkPoolNoticeRecipient = Pick<WorkPoolRun, "threadId" | "spaceId" | "botId">;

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
  events?: Pick<ThreadEvents, "notify">;
}) {
  const { config, provider, prisma, jobs } = deps;
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const moveTargets = async (stage: string, signal: AbortSignal) =>
    provider.withExclusivePlacement
      ? (await provider.stages(signal)).filter((name) => name !== stage)
      : [];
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
            body: EXHAUSTION_NOTICE,
          },
          guard,
          signal,
        ),
      async (latest) => revision(latest) === entry.revision,
    );
    if (receipt === "manual") return item;
    if (!receipt) logger.warn("Work pool notice needs verification", { "run.id": entry.runId });
  }

  async function recordExhaustionFallback(
    tx: Prisma.TransactionClient,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
    recipient: WorkPoolNoticeRecipient,
  ) {
    await tx.workPoolDispatch.update({
      where: { poolId_itemId: { poolId, itemId: entry.itemId } },
      data: { noticed: true, pendingWrite: Prisma.DbNull },
    });
    return await recordNotice(
      tx,
      recipient,
      `${EXHAUSTION_NOTICE}\nThe notice could not be posted safely on the board.\n${item.url}`,
    );
  }

  async function locked<T>(
    budgetMs: number,
    stopping: AbortSignal | undefined,
    operation: (tx: Prisma.TransactionClient, signal: AbortSignal) => Promise<T>,
  ) {
    const deadline = performance.now() + LOCK_WAIT_MS;
    return runAsSystem("coordinate the configured work pool", async () => {
      while (performance.now() < deadline) {
        stopping?.throwIfAborted();
        let entered = false;
        const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
        const result = await prisma
          .$transaction(
            async (tx) => {
              entered = true;
              stopping?.throwIfAborted();
              const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtextextended(${`work-pool:${poolId}`}, 0)) AS acquired
            `;
              if (!lock?.acquired || performance.now() >= deadline) return undefined;
              const timeout = AbortSignal.timeout(budgetMs);
              const signal = stopping ? AbortSignal.any([timeout, stopping]) : timeout;
              signal.throwIfAborted();
              return { value: await operation(tx, signal) };
            },
            { maxWait: Math.min(remaining, LOCK_RETRY_MS), timeout: budgetMs + 5000 },
          )
          .catch((error: unknown) => {
            if (
              !entered &&
              error instanceof Prisma.PrismaClientKnownRequestError &&
              ["P2024", "P2028"].includes(error.code)
            )
              return undefined;
            throw error;
          });
        if (result) return result.value;
        const delay = Math.min(LOCK_RETRY_MS, deadline - performance.now());
        if (delay > 0) await sleep(delay, undefined, { signal: stopping });
      }
      return undefined;
    });
  }

  async function tick(stopping?: AbortSignal): Promise<number> {
    const notices: { threadId: string; seq: number }[] = [];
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
      const roots = previous.flatMap(({ runId }) => runId ?? []);
      const activeReports = new Set(
        roots.length
          ? (
              await tx.run.findMany({
                where: {
                  workPoolMessageRootId: { in: roots },
                  origin: "bot_peer",
                  status: { in: [...ACTIVE_RUN_STATUSES] },
                },
                select: { workPoolMessageRootId: true },
              })
            ).map(({ workPoolMessageRootId }) => workPoolMessageRootId)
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
      const noticeRecipient = (entry: (typeof previous)[number]) => {
        const bot = legacyBot(entry);
        if (
          bot?.thread &&
          (entry.spaceId ?? entry.run?.spaceId) === config.spaceId &&
          bot.userId === (entry.userId ?? entry.run?.userId)
        ) {
          return { spaceId: config.spaceId, botId: bot.id, threadId: bot.thread.id };
        }
      };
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
          (activeReports.has(entry.runId) ||
            entry.run.workPoolBindings.some(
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
          const cleared = confirmedOwnerClear(entry);
          if (cleared && !active.has(item.id)) {
            if (!cleared.partialHandoffNoticed) {
              const recipient = noticeRecipient(entry);
              if (recipient) {
                await tx.workPoolDispatch.update({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  data: { pendingWrite: { ...cleared, partialHandoffNoticed: true } },
                });
                const text =
                  "Work pool handoff requires manual review. The owner field was cleared and verified. The stage change was not sent. Check the comment, owner and stage on the board before continuing.";
                notices.push(await recordNotice(tx, recipient, `${text}\n${item.url}`));
              } else {
                logger.warn("Work pool handoff has no verified notice recipient", {
                  "run.id": entry.runId,
                });
              }
            }
            continue;
          }
          const reconciled = await writes(entry, signal).reconcile();
          if (reconciled === "notice_fallback") {
            if (fingerprint !== entry.revision) {
              await tx.workPoolDispatch.update({
                where: { poolId_itemId: { poolId, itemId: item.id } },
                data: { pendingWrite: Prisma.DbNull },
              });
            } else {
              const recipient = noticeRecipient(entry);
              if (recipient)
                notices.push(await recordExhaustionFallback(tx, entry, item, recipient));
              else
                logger.warn("Work pool exhaustion notice has no verified recipient", {
                  "run.id": entry.runId,
                });
            }
          } else if (!reconciled) {
            logger.warn("Work pool write needs verification", { "run.id": entry.runId });
          }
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
            const fallback = await sendExhaustionNotice(entry, signal).catch(() => {
              logger.warn("Work pool exhaustion notice deferred", { "run.id": entry.runId });
            });
            const recipient = fallback && noticeRecipient(entry);
            if (fallback && recipient)
              notices.push(await recordExhaustionFallback(tx, entry, fallback, recipient));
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
    for (const notice of notices)
      await deps.events?.notify(notice.threadId, notice.seq).catch(() => undefined);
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

  async function messageAssignment(
    store: Pick<
      Prisma.TransactionClient,
      "workPoolDispatch" | "run" | "spaceMember" | "message" | "t3ThreadBinding"
    >,
    run: WorkPoolRun,
  ) {
    if (run.trigger !== "bot_message" || run.spaceId !== config.spaceId) return;
    const peer = await store.run.findFirst({
      where: {
        id: run.id,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        threadId: run.threadId,
        trigger: "bot_message",
        origin: "bot_peer",
        collaborationSourceSpaceId: run.spaceId,
        collaborationStatus: "waiting_peer",
        workPoolMessageRootId: { not: null },
        status: "running",
        leaseOwner: run.workerId,
        leaseFence: run.fence,
        leaseExpiresAt: { gt: new Date() },
        space: { allowBotCollaboration: true, deletingAt: null },
        bot: {
          archivedAt: null,
          spaceId: run.spaceId,
          userId: run.userId,
          name: { in: [...botNames] },
          thread: { id: run.threadId, userId: run.userId, spaceId: run.spaceId },
          NOT: { disabledBuiltinTools: { has: "work_pool_comment" } },
        },
      },
      select: {
        workPoolMessageRootId: true,
        parentRunId: true,
        collaborationSourceBotId: true,
        collaborationMessageId: true,
        sourceMessageId: true,
        collaborationRevision: true,
        collaborationSourceRevision: true,
        space: { select: { collaborationRevision: true } },
        bot: { select: { name: true } },
      },
    });
    if (
      !peer?.workPoolMessageRootId ||
      !peer.parentRunId ||
      !peer.collaborationSourceBotId ||
      !peer.collaborationMessageId ||
      !peer.sourceMessageId ||
      peer.collaborationRevision !== peer.space.collaborationRevision ||
      peer.collaborationSourceRevision !== peer.space.collaborationRevision
    )
      return;
    const member = await store.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
      select: { id: true },
    });
    if (!member) return;
    const source = await store.run.findFirst({
      where: {
        id: peer.parentRunId,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: peer.collaborationSourceBotId,
        origin: WORK_POOL_TRIGGER,
        trigger: WORK_POOL_TRIGGER,
        status: { notIn: ["failed", "cancelled"] },
        bot: {
          archivedAt: null,
          userId: run.userId,
          NOT: { disabledBuiltinTools: { has: "message_bot" } },
        },
      },
      select: { id: true, clientNonce: true, threadId: true, botId: true },
    });
    if (!source) return;
    if (source.id !== peer.workPoolMessageRootId) {
      const id = t3WakeBindingId(source.clientNonce);
      if (
        !id ||
        !(await store.t3ThreadBinding.findFirst({
          where: {
            id,
            workPoolRunId: peer.workPoolMessageRootId,
            stoppedAt: null,
            spaceId: run.spaceId,
            userId: run.userId,
            botId: source.botId,
            threadId: source.threadId,
          },
          select: { id: true },
        }))
      )
        return;
    }
    const outbound = await store.message.findFirst({
      where: {
        id: peer.collaborationMessageId,
        role: "bot",
        runId: source.id,
        threadId: source.threadId,
        botId: source.botId,
      },
      select: { id: true },
    });
    const inbound = await store.message.findFirst({
      where: {
        id: peer.sourceMessageId,
        role: "user",
        runId: run.id,
        threadId: run.threadId,
        authorUserId: null,
      },
      select: { id: true },
    });
    if (!inbound || !outbound) return;
    const entry = await store.workPoolDispatch.findFirst({
      where: {
        poolId,
        runId: peer.workPoolMessageRootId,
        botId: source.botId,
        run: {
          spaceId: run.spaceId,
          userId: run.userId,
          origin: WORK_POOL_TRIGGER,
          threadId: source.threadId,
        },
      },
    });
    return entry ? { entry, author: peer.bot.name } : undefined;
  }

  function diagnostic(error: unknown) {
    if (error instanceof WorkPoolRequestError)
      return error.status ? `${error.reason}:${error.status}` : error.reason;
    return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unavailable";
  }

  function unconfirmed(result: "retryable" | "rejected" | "comment_missing" | "manual" | null) {
    if (result === "retryable")
      return {
        error: "The work pool write was not sent. Retry the same operation.",
        status: "retryable",
      };
    if (result === "comment_missing")
      return {
        ...NEEDS_VERIFICATION,
        error:
          "The handoff comment is missing. Check the comment, owner and stage before continuing.",
      };
    return NEEDS_VERIFICATION;
  }

  async function manualReview(
    tx: Prisma.TransactionClient,
    run: WorkPoolRun,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
  ) {
    const result = {
      error: "Work pool placement requires manual review. Check the owner and stage on the board.",
      status: "manual_review",
    };
    if (entry.manualReviewRevision === entry.revision) return { ...result, notice: undefined };
    await tx.workPoolDispatch.update({
      where: { poolId_itemId: { poolId, itemId: entry.itemId } },
      data: { manualReviewRevision: entry.revision },
    });
    return { ...result, notice: await recordNotice(tx, run, `${result.error}\n${item.url}`) };
  }

  async function recordNotice(
    tx: Prisma.TransactionClient,
    recipient: WorkPoolNoticeRecipient,
    text: string,
  ) {
    const blocks = [{ kind: "text" as const, text }];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: recipient.threadId,
      botId: recipient.botId,
      role: "system",
      blocks,
      markUnread: true,
    });
    const event = await appendEventInTransaction(tx, {
      ...recipient,
      type: "thread.message.created",
      payload: { messageId: message.id, messageSeq: message.seq, role: "system", blocks },
    });
    return { threadId: event.threadId, seq: event.seq };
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
      const result = await locked(TOOL_MS, stopping, async (tx, signal) => {
        const message = await messageAssignment(tx, run);
        const entry = message?.entry ?? (await assignment(tx, run, bindingId));
        if (!entry) return { error: "This run has no current work pool assignment" };
        if (message && name !== "work_pool_comment")
          return { error: "This Bot request can only comment on its work pool item" };
        const item = await provider.read(entry.itemId, signal);
        const resumed = savedHandoff(entry);
        if (name === "work_pool_read" && item && entry.pendingWrite)
          return { ...facts(item), moveTargets: [], status: "needs_verification" };
        if (!assignedStage(entry, item))
          return { error: "The work pool item has changed stages or is unavailable" };
        if (name === "work_pool_read") {
          const review = provider.withExclusivePlacement
            ? undefined
            : await manualReview(tx, run, entry, item);
          return {
            ...facts(item),
            moveTargets: await moveTargets(item.stage, signal),
            ...(review && {
              status: review.status,
              placementNote: review.error,
              notice: review.notice,
            }),
          };
        }
        if (
          !message &&
          !provider.withExclusivePlacement &&
          (name === "work_pool_move" || (name === "work_pool_claim" && !item.owner))
        )
          return manualReview(tx, run, entry, item);
        if (
          entry.pendingWrite &&
          (!resumed || resumed.runId !== run.id || name !== "work_pool_move")
        )
          return NEEDS_VERIFICATION;
        if (item.owner && item.owner !== entry.botName)
          return { error: "The work pool item already has an owner" };
        const stillCurrent = async () => {
          const current = message
            ? (await messageAssignment(tx, run))?.entry
            : await assignment(tx, run, bindingId);
          return current?.runId === entry.runId;
        };
        const effects = writes(entry, signal);
        const underWriter = async <T>(action: (check: () => Promise<void>) => Promise<T>) => {
          try {
            return await provider.withExclusivePlacement?.(item.id, signal, action);
          } catch (error) {
            if (error instanceof WorkPoolExclusiveWriteRequired) return undefined;
            throw error;
          }
        };
        if (name === "work_pool_claim") {
          if (!item.owner) {
            const claim = await underWriter((check) =>
              effects.step(
                {
                  step: "claim",
                  key: digest([poolId, item.id, entry.stageVersion, "claim"]),
                  target: null,
                },
                item,
                (guard) => provider.setOwner(item.id, entry.botName, guard, signal),
                stillCurrent,
                check,
              ),
            );
            if (claim === undefined || claim === "manual")
              return manualReview(tx, run, entry, item);
            if (claim === "rejected") return { error: "GitHub rejected the work pool claim" };
            if (!claim || typeof claim === "string") return unconfirmed(claim);
          }
          return { owner: entry.botName };
        }
        if (
          !item.owner &&
          !message &&
          resumed?.step !== "clear_owner" &&
          (name === "work_pool_move" || provider.withExclusivePlacement)
        )
          return { error: "Claim this work pool item first" };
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
        const key = digest([item.id, entry.stageVersion, message ? run.botId : entry.botId, body]);
        if (
          resumed &&
          (resumed.key !== key ||
            resumed.target !== target ||
            !matchesWorkPoolPlacement(resumed.ready, item))
        )
          return NEEDS_VERIFICATION;
        const apply = async (check?: () => Promise<void>) => {
          const commented =
            resumed || (await effects.hasComment(key))
              ? item
              : await effects.step(
                  { step: "comment", key, target, runId: run.id },
                  item,
                  (guard) =>
                    provider.comment(
                      item.id,
                      {
                        author: message?.author ?? entry.botName,
                        body,
                        key,
                      },
                      guard,
                      signal,
                    ),
                  stillCurrent,
                  check,
                );
          if (commented === "manual") return undefined;
          if (commented === "rejected" && !target)
            return { error: "GitHub rejected the work pool comment", status: "rejected" };
          if (!commented || typeof commented === "string") return unconfirmed(commented);
          if (!target) return { commented: true };
          const cleared =
            resumed?.step === "clear_owner"
              ? item
              : await effects.step(
                  { step: "clear_owner", key, target, runId: run.id },
                  commented,
                  (guard) => provider.setOwner(item.id, null, guard, signal),
                  stillCurrent,
                  check,
                );
          if (cleared === "manual") return undefined;
          if (!cleared || typeof cleared === "string") return unconfirmed(cleared);
          const moved = await effects.step(
            { step: "stage", key, target, runId: run.id },
            cleared,
            (guard) => provider.setStage(item.id, target, guard, signal),
            stillCurrent,
            check,
          );
          if (moved === "manual") return undefined;
          return moved && typeof moved !== "string"
            ? { stage: target, owner: null }
            : unconfirmed(moved);
        };
        const applied = provider.withExclusivePlacement ? await underWriter(apply) : await apply();
        if (applied) return applied;
        return message
          ? {
              error:
                "This work pool comment requires a verified writer. Ask the requester to post it.",
              status: "manual_review",
            }
          : manualReview(tx, run, entry, item);
      });
      if (!result) {
        outcome = "busy";
        return { error: "The work pool is busy. Try again shortly", status: "busy" };
      }
      outcome =
        "status" in result ? String(result.status) : "error" in result ? "rejected" : "confirmed";
      const { notice, ...response } = result as typeof result & {
        notice?: { threadId: string; seq: number };
      };
      if (notice) {
        await deps.events?.notify(notice.threadId, notice.seq).catch(() => undefined);
      }
      return response;
    } catch (error) {
      outcome = stopping?.aborted ? "cancelled" : diagnostic(error);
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
    async grantMessageReport(
      tx: Prisma.TransactionClient,
      run: WorkPoolRun,
      target: { id: string; threadId: string },
      bindingId?: string,
    ) {
      return await runAsSystemInTransaction(
        tx,
        "bind a direct Bot report to its current work pool item",
        async () => {
          const root = await assignment(tx, run, bindingId);
          if (!root?.runId) return;
          const bot = await tx.bot.findFirst({
            where: {
              id: target.id,
              spaceId: run.spaceId,
              userId: run.userId,
              archivedAt: null,
              name: { in: [...botNames] },
              thread: { id: target.threadId, spaceId: run.spaceId, userId: run.userId },
              NOT: { disabledBuiltinTools: { has: "work_pool_comment" } },
            },
            select: { id: true },
          });
          if (bot) return root.runId;
        },
      );
    },
    async canReportMessage(run: WorkPoolRun) {
      return await runAsSystem(
        "read the work pool authorization for a direct Bot report",
        async () => Boolean(await messageAssignment(prisma, run)),
      );
    },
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
              moveTargets:
                entry.pendingWrite && savedHandoff(entry)?.runId !== run.id
                  ? []
                  : await moveTargets(item.stage, signal),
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
