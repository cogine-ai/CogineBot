import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { NotificationProvider } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isMessagingChannelRun } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  listActiveWorkPoolDecisions,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { t3WakeBindingId, t3WakeNonce } from "./t3-thread-wake.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import { executeVerificationRoundTransition } from "./work-pool-merge-gate.js";
import {
  computeVerificationMergeDecision,
  isPrivilegedWorkPoolRole,
  parseStoredVerdictFindings,
  parseWorkPoolOwners,
  resolveParallelVerifyRoleForIdentity,
  sanitizeVerdictFindings,
  sanitizeVerdictText,
  WorkPoolSubmitVerdictArgsSchema,
} from "./work-pool-parallel.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import {
  pullRequestTarget,
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolCommentTargetInvalid,
  WorkPoolCommentUnverified,
  WorkPoolCooldown,
  WorkPoolPlacementChanged,
  WorkPoolRequestError,
} from "./work-pool-provider.js";
import type { WorkPoolTool } from "./work-pool-tools.js";

export type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";

const TOOL_MS = 12 * 60_000;
const COMMENT_TOOL_MS = 45_000;
const LOCK_WAIT_MS = 15_000;
const LOCK_RETRY_MS = 250;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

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

export type WorkPoolToolsDeps = {
  config: WorkPoolConfig;
  provider: WorkPoolProvider;
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify">;
  notifications?: NotificationProvider;
};

export function createWorkPoolTools({
  config,
  provider,
  prisma,
  events,
  notifications,
}: WorkPoolToolsDeps) {
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const logger = getLogger();
  const checkoutFor = (item: WorkPoolItem) =>
    item.repository ? (config.repositories[item.repository.toLowerCase()] ?? null) : null;

  function facts(item: WorkPoolItem) {
    return {
      itemId: item.id,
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

  function liveRun(store: Pick<Prisma.TransactionClient, "run">, run: WorkPoolRun) {
    return store.run.findFirst({
      where: {
        id: run.id,
        spaceId: config.spaceId,
        botId: run.botId,
        userId: run.userId,
        threadId: run.threadId,
        status: "running",
        leaseOwner: run.workerId,
        leaseFence: run.fence,
        leaseExpiresAt: { gt: new Date() },
        bot: { archivedAt: null, userId: run.userId },
        space: { deletingAt: null },
      },
      select: {
        trigger: true,
        origin: true,
        clientNonce: true,
        workPoolSourceRunId: true,
        workPoolMessageRootId: true,
        holdingId: true,
        createdAt: true,
        bot: { select: { name: true } },
        thread: { select: { externalConversationId: true } },
        sourceMessage: { select: { blocks: true } },
      },
    });
  }

  async function authorizedBoardRun(
    store: Pick<Prisma.TransactionClient, "run" | "spaceMember">,
    run: WorkPoolRun,
  ) {
    if (run.spaceId !== config.spaceId) return undefined;
    const current = await liveRun(store, run);
    if (!current || current.workPoolMessageRootId) return undefined;
    if (
      current.thread.externalConversationId ||
      isMessagingChannelRun(
        current.trigger,
        current.sourceMessage?.blocks as MessageBlock[] | undefined,
      )
    ) {
      return undefined;
    }
    const member = await store.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
      select: { id: true },
    });
    if (!member) return undefined;
    return { current, botName: current.bot.name };
  }

  async function isSupersededT3Wake(
    store: Pick<Prisma.TransactionClient, "run">,
    run: WorkPoolRun,
    current: { workPoolSourceRunId: string | null; createdAt: Date },
    bindingId?: string,
  ): Promise<boolean> {
    if (!bindingId || !current.workPoolSourceRunId) return false;
    return Boolean(
      await store.run.findFirst({
        where: {
          spaceId: run.spaceId,
          workPoolSourceRunId: current.workPoolSourceRunId,
          clientNonce: { startsWith: t3WakeNonce(bindingId, "") },
          createdAt: { gt: current.createdAt },
        },
        select: { id: true },
      }),
    );
  }

  async function assignment(
    store: Pick<
      Prisma.TransactionClient,
      "workPoolDispatch" | "t3ThreadBinding" | "scratchpadItem" | "run" | "spaceMember"
    >,
    run: WorkPoolRun,
    bindingId?: string,
    actor?: NonNullable<Awaited<ReturnType<typeof authorizedBoardRun>>>,
  ) {
    const role = actor ?? (await authorizedBoardRun(store, run));
    if (!role) return undefined;
    const { current } = role;
    if (run.trigger === WORK_POOL_TRIGGER && t3WakeBindingId(current.clientNonce) !== bindingId) {
      return undefined;
    }
    const identity = {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      threadId: run.threadId,
    };
    // A T3 wake acts for the dispatch it was queued for, while its binding still belongs to that
    // dispatch. Wakes queued before the source was recorded fall back to the binding's delivery.
    if (bindingId) {
      const binding = await store.t3ThreadBinding.findFirst({
        where: {
          ...identity,
          id: bindingId,
          watching: true,
          stoppedAt: null,
          ...(current.workPoolSourceRunId
            ? { workPoolRunId: current.workPoolSourceRunId }
            : { wakeRunId: run.id }),
        },
        select: { workPoolRunId: true },
      });
      const id = binding?.workPoolRunId;
      if (!id) return undefined;
      // Only the latest wake for this binding and dispatch acts. A redelivery or a newer event
      // replaced any earlier one, which may still hold a lease.
      if (
        await store.run.findFirst({
          where: {
            spaceId: run.spaceId,
            workPoolSourceRunId: id,
            clientNonce: { startsWith: t3WakeNonce(bindingId, "") },
            createdAt: { gt: current.createdAt },
          },
          select: { id: true },
        })
      )
        return undefined;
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
    if (current.holdingId) {
      const holding = await store.scratchpadItem.findFirst({
        where: {
          id: current.holdingId,
          spaceId: run.spaceId,
          userId: run.userId,
          botId: run.botId,
          status: "open",
        },
        select: { id: true },
      });
      if (holding) {
        const linked = await store.workPoolDispatch.findFirst({
          where: {
            poolId,
            holdingId: current.holdingId,
            botId: run.botId,
            OR: [{ spaceId: run.spaceId }, { run: { spaceId: run.spaceId } }],
          },
        });
        if (linked) return linked;
      }
    }
    if (run.trigger !== WORK_POOL_TRIGGER) return undefined;
    return (
      (await store.workPoolDispatch.findFirst({
        where: {
          poolId,
          runId: run.id,
          botId: run.botId,
          run: { ...identity, origin: WORK_POOL_TRIGGER },
        },
      })) ?? undefined
    );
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
      select: {
        id: true,
        clientNonce: true,
        threadId: true,
        botId: true,
        holdingId: true,
        workPoolSourceRunId: true,
      },
    });
    if (!source) return;
    if (source.id !== peer.workPoolMessageRootId) {
      const id = t3WakeBindingId(source.clientNonce);
      const validHoldingWake =
        !id &&
        Boolean(source.holdingId) &&
        source.workPoolSourceRunId === peer.workPoolMessageRootId;
      if (
        !validHoldingWake &&
        (!id ||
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
          })))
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

  async function tool(
    run: WorkPoolRun,
    name: WorkPoolTool,
    args: Record<string, unknown>,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
    if (name === "work_pool_submit_verdict") {
      return await submitVerdict(run, args, bindingId, stopping);
    }
    const standaloneComment = name === "work_pool_comment";
    const budget = standaloneComment ? COMMENT_TOOL_MS : TOOL_MS;
    let reservedComment = false;
    try {
      const result = await locked(budget, stopping, async (tx, signal) => {
        const report = await messageAssignment(tx, run);
        const actor = report ? undefined : await authorizedBoardRun(tx, run);
        if (!actor && !report) return { error: "This run has no work pool access" };
        if (actor && (await isSupersededT3Wake(tx, run, actor.current, bindingId))) {
          return { error: "A newer T3 wake is handling this work pool item" };
        }
        const requested = typeof args.itemId === "string" ? args.itemId.trim() : "";
        if (
          report &&
          (name !== "work_pool_comment" ||
            args.pullRequest !== undefined ||
            (requested && requested !== report.entry.itemId))
        ) {
          return { error: "This Bot request can only comment on its work pool item" };
        }
        if (name === "work_pool_list") {
          return {
            items: (await provider.list(signal)).map(({ id, title, url, stage, owner }) => ({
              itemId: id,
              title: title.slice(0, 512),
              url,
              stage,
              owner,
            })),
          };
        }
        const assigned =
          report?.entry ??
          (standaloneComment || !requested || bindingId || run.trigger === WORK_POOL_TRIGGER
            ? await assignment(tx, run, bindingId, actor)
            : undefined);
        if (bindingId && !assigned)
          return { error: "This T3 wake no longer has a board assignment" };
        const boundRun =
          !requested && !assigned
            ? await tx.run.findFirst({
                where: { id: run.id, spaceId: run.spaceId },
                select: { workPoolPoolId: true, workPoolItemId: true },
              })
            : null;
        const itemId =
          requested ||
          assigned?.itemId ||
          (boundRun?.workPoolPoolId === poolId ? (boundRun.workPoolItemId ?? "") : "");
        if (!itemId) return { error: "Provide itemId from work_pool_list" };
        if (name === "work_pool_read") {
          const item = await provider.read(itemId, signal);
          if (!item) return { error: "This work pool item is unavailable" };
          const decisions = await listActiveWorkPoolDecisions(tx, {
            spaceId: run.spaceId,
            poolId,
            itemId: item.id,
            limit: 20,
          });
          const verifyStages = new Set(
            [config.stages.parallelVerify, config.stages.review, config.stages.testing].filter(
              (stage): stage is string => Boolean(stage),
            ),
          );
          const linkedPr =
            provider.readLinkedPullRequest && verifyStages.has(item.stage)
              ? await provider.readLinkedPullRequest(item.id, undefined, signal).catch(() => null)
              : null;
          return {
            ...facts(item),
            decisions,
            ...(linkedPr && {
              linkedPullRequest: {
                number: linkedPr.number,
                url: linkedPr.url,
                state: linkedPr.state,
                isDraft: linkedPr.isDraft,
                headSha: linkedPr.headSha,
                statusCheckState: linkedPr.statusCheckState,
              },
            }),
          };
        }
        const entry = assigned?.itemId === itemId ? assigned : undefined;
        const check = async (store: Prisma.TransactionClient) => {
          if (report) {
            const current = await messageAssignment(store, run);
            if (current?.entry.itemId !== entry?.itemId || current?.entry.runId !== entry?.runId)
              throw new WorkPoolPlacementChanged();
            return;
          }
          const current = await authorizedBoardRun(store, run);
          if (!current) throw new WorkPoolPlacementChanged();
          if (bindingId || entry) {
            const currentEntry = await assignment(store, run, bindingId, current);
            if (
              currentEntry?.itemId !== assigned?.itemId ||
              currentEntry?.runId !== assigned?.runId ||
              (bindingId && (await isSupersededT3Wake(store, run, current.current, bindingId)))
            )
              throw new WorkPoolPlacementChanged();
          }
        };
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (
          !body ||
          body.length > 4000 ||
          body.includes("<!-- work-pool-comment:") ||
          body.includes("<!-- /work-pool-comment")
        )
          return { error: "Provide a work pool comment of 1 to 4000 characters" };
        const author = report?.author ?? actor!.botName;
        const value = args.pullRequest;
        const pullRequest =
          typeof value === "string" || typeof value === "number" ? value : undefined;
        const target = pullRequest === undefined ? null : pullRequestTarget(pullRequest);
        if (value !== undefined && !target)
          return { error: "Provide a GitHub pull request URL or number", status: "not_sent" };

        const runId = entry?.runId ?? run.id;
        // A replay within the same assignment/Bot is the same operation, including PR URL
        // and number aliases. Other bodies, cards, PR numbers or assignments are independent.
        const id = digest([
          poolId,
          run.spaceId,
          runId,
          run.botId,
          itemId,
          target?.number ?? null,
          body,
        ]);
        const where = { id };
        const settle = async (store: Prisma.TransactionClient, url?: string) => {
          await store.workPoolCommentWrite.update({
            where,
            data: { state: "confirmed", invalidatedAt: null, updatedAt: new Date() },
          });
          if (!report && entry?.itemId === itemId && entry.runId)
            await store.run.updateMany({
              where: { id: entry.runId, workPoolResult: null },
              data: { workPoolResult: "commented" },
            });
          return { commented: true, ...(url && { url }) };
        };
        const reconcile = async (
          store: Prisma.TransactionClient,
          signal: AbortSignal,
          saved: { subjectId: string; marker: string },
        ) => {
          reservedComment = true;
          const receipt = await provider
            .verifyComment(saved.subjectId, saved.marker, signal)
            .catch((error: unknown) => {
              throw new WorkPoolCommentUnverified(undefined, { cause: error });
            });
          if (!receipt) throw new WorkPoolCommentUnverified();
          return await settle(store, receipt.url);
        };
        const saved = await tx.workPoolCommentWrite.findUnique({ where });
        if (saved && target?.repository && target.repository !== saved.repository)
          return {
            error: "Choose a linked pull request in the work pool item's repository",
            status: "not_sent",
          };
        if (saved?.state === "confirmed") return { commented: true };
        if (saved?.state === "invalidated")
          return {
            error:
              "This comment write was superseded after the work pool item changed stage or assignee. Read the item before deciding whether to post a new comment.",
            status: "not_sent",
          };
        if (saved?.state === "pending") return await reconcile(tx, signal, saved);

        const item = await provider.read(itemId, signal);
        if (!item) return { error: "This work pool item is unavailable", status: "not_sent" };
        const { id: subjectId, repository } = await provider.commentSubject(
          itemId,
          pullRequest,
          signal,
        );
        if (saved && saved.subjectId !== subjectId) throw new WorkPoolPlacementChanged();
        const legacyKey = digest([
          itemId,
          item.stageVersion,
          run.botId,
          body,
          ...(pullRequest === undefined ? [] : ["pull_request"]),
        ]);
        // Keep the previously shipped marker for operations whose successful write predates
        // the journal. The journal itself distinguishes different PR targets.
        const stableKey = digest([itemId, run.botId, runId, name, null, body]);
        const marker =
          saved?.marker ??
          ((await provider.hasComment(itemId, legacyKey, signal, pullRequest))
            ? legacyKey
            : stableKey);
        if (!saved) {
          await tx.workPoolCommentWrite.create({
            data: {
              id,
              runId,
              spaceId: run.spaceId,
              poolId,
              itemId,
              subjectId,
              repository,
              marker,
              stageVersion: item.stageVersion,
              ownerVersion: item.ownerVersion,
            },
          });
        } else {
          await tx.workPoolCommentWrite.update({
            where,
            data: {
              spaceId: run.spaceId,
              poolId,
              itemId,
              stageVersion: item.stageVersion,
              ownerVersion: item.ownerVersion,
              updatedAt: new Date(),
            },
          });
        }

        return {
          sendComment: async () => {
            const busy = { error: "The work pool is busy. Try again shortly", status: "busy" };
            // A reservation is safe for another invocation to take over. Only a committed
            // promotion to pending grants one invocation permission to send.
            const claimed = await locked(budget, stopping, async (store, signal) => {
              await check(store);
              signal.throwIfAborted();
              const result = await store.workPoolCommentWrite.updateMany({
                where: { id, state: "reserved" },
                data: { state: "pending", updatedAt: new Date() },
              });
              return result.count === 1;
            }).catch((error: unknown) => {
              if (stopping?.aborted || error instanceof WorkPoolPlacementChanged)
                return { rejected: error };
              throw error;
            });
            if (typeof claimed === "object") return claimed;
            if (claimed === undefined) return busy;
            if (!claimed)
              return await locked(budget, stopping, async (store, signal) => {
                await check(store);
                const current = await store.workPoolCommentWrite.findUnique({ where });
                if (!current || current.state === "reserved") return busy;
                if (current.state === "confirmed") return { commented: true };
                if (current.state === "invalidated")
                  return {
                    error:
                      "This comment write was superseded after the work pool item changed stage or assignee. Read the item before deciding whether to post a new comment.",
                    status: "not_sent",
                  };
                return await reconcile(store, signal, current);
              });

            const release = () =>
              runAsSystem("release an unsent work pool comment", () =>
                prisma.workPoolCommentWrite.updateMany({
                  where: { id, state: "pending" },
                  data: { state: "reserved", updatedAt: new Date() },
                }),
              );
            let safeToRelease = true;
            let outcome: Awaited<ReturnType<typeof settle>> | undefined;
            try {
              outcome = await locked(budget, stopping, async (store, sendSignal) => {
                await check(store);
                safeToRelease = false;
                const posted = await provider
                  .comment(
                    itemId,
                    { author, body, key: marker, pullRequest, recover: true, subjectId },
                    { expected: item, check: () => check(store) },
                    sendSignal,
                  )
                  .catch((error: unknown) => {
                    // The provider wraps any uncertain mutation outcome separately from rejections
                    // and preflight failures. A rollback after success also leaves pending intact.
                    safeToRelease = !(error instanceof WorkPoolCommentUnverified);
                    throw error;
                  });
                return await settle(store, posted?.url);
              });
            } catch (error) {
              if (!safeToRelease) throw error;
              await release();
              return { rejected: error };
            }
            if (outcome) return outcome;
            await release();
            return busy;
          },
        };
      });
      if (!result) return { error: "The work pool is busy. Try again shortly", status: "busy" };
      if ("sendComment" in result && result.sendComment) {
        reservedComment = true;
        const outcome = await result.sendComment();
        if (!outcome) throw new WorkPoolCommentUnverified();
        if ("rejected" in outcome) {
          reservedComment = false;
          throw outcome.rejected;
        }
        return outcome;
      }
      return result;
    } catch (error) {
      if (error instanceof WorkPoolCommentTargetInvalid)
        return { error: error.message, ...(standaloneComment && { status: "not_sent" }) };
      logger.warn("Work pool tool failed", {
        "run.id": run.id,
        tool: name,
        outcome: diagnostic(error instanceof WorkPoolCommentUnverified ? error.cause : error),
      });
      const cooldown =
        error instanceof WorkPoolCooldown
          ? error
          : error instanceof WorkPoolCommentUnverified && error.cause instanceof WorkPoolCooldown
            ? error.cause
            : undefined;
      if (cooldown) {
        return {
          error: reservedComment
            ? "GitHub rate limited verification. Check the original comment target after the rate limit resets."
            : "GitHub is rate limiting work pool requests. Try after the rate limit resets.",
          status: reservedComment ? "needs_verification" : "rate_limited",
          retryAfterSeconds: Math.max(0, Math.ceil((cooldown.retryAt - Date.now()) / 1000)),
        };
      }
      if (standaloneComment) {
        const rejection = error instanceof WorkPoolRequestError ? error.rejection : undefined;
        const notSent = (message: string) => ({ error: message, status: "not_sent" });
        switch (rejection) {
          case "permission":
            return notSent(
              "GitHub denied permission to comment. Check the work pool connection's access to the target.",
            );
          case "unavailable":
            return notSent(
              "The GitHub comment target is unavailable. Check its link and the work pool connection's access.",
            );
          case "conflict":
            return notSent(
              "GitHub rejected the comment due to a conflict. Read the work pool item and check the target.",
            );
          case "invalid":
            return notSent("GitHub rejected the comment. Check the comment and target.");
          case "rate_limited":
            return notSent(
              "GitHub rate limited the comment. The retry budget ended. Try after the rate limit resets.",
            );
        }
        if (error instanceof WorkPoolPlacementChanged)
          return notSent(
            "The work pool item or run changed before posting. Read the item and check the current assignment.",
          );
        if (!reservedComment && !(error instanceof WorkPoolCommentUnverified))
          return notSent(
            "Could not check the GitHub comment target. Read the work pool item before submitting a comment.",
          );
        return {
          error:
            "Could not verify whether GitHub posted the comment. Check the original target before deciding what to do next.",
          status: "needs_verification",
        };
      }
      return {
        error: "Could not confirm the work pool operation. Read the board for its current state.",
        status: "needs_verification",
      };
    }
  }

  async function submitVerdict(
    run: WorkPoolRun,
    args: Record<string, unknown>,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
    const parsedArgs = WorkPoolSubmitVerdictArgsSchema.safeParse(args);
    if (!parsedArgs.success) {
      const issue = parsedArgs.error.issues[0];
      return {
        error: issue
          ? `Invalid verdict input (${issue.path.join(".") || "args"}): ${issue.message}`
          : "Invalid verdict input.",
      };
    }
    if (!provider.readLinkedPullRequest) {
      return {
        error: "Structured pull request verdicts are not supported by this work pool provider.",
      };
    }

    const summary = sanitizeVerdictText(parsedArgs.data.summary, 2000);
    if (!summary) return { error: "Provide a non-empty summary for your verdict." };
    const findings = sanitizeVerdictFindings(parsedArgs.data.findings);

    const auth = await runAsSystem("authorize work pool verdict submission", async () => {
      const actor = await authorizedBoardRun(prisma, run);
      if (!actor) return { error: "This run has no work pool access" } as const;
      if (await isSupersededT3Wake(prisma, run, actor.current, bindingId)) {
        return { error: "A newer T3 wake is handling this work pool item" } as const;
      }
      const role = resolveParallelVerifyRoleForIdentity(config, {
        botId: run.botId,
        botName: actor.botName,
      });
      if (!role) {
        return {
          error: "This bot is not configured as a review or testing verifier for this work pool.",
        } as const;
      }
      const activeBots = await prisma.bot.findMany({
        where: { spaceId: config.spaceId, archivedAt: null },
        select: { id: true, name: true },
      });
      if (!config.parallelVerifyRoleBotIds) {
        const matchingBots = activeBots.filter((bot) => bot.name === actor.botName);
        if (matchingBots.length !== 1 || matchingBots[0]!.id !== run.botId) {
          return {
            error:
              "Verifier role name is ambiguous in this space; rename duplicate active bots before submitting a verdict.",
          } as const;
        }
        const membership = await prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: config.spaceId, userId: run.userId } },
          select: { role: true, member: { select: { role: true } } },
        });
        if (
          !membership ||
          (!isPrivilegedWorkPoolRole(membership.role) &&
            !isPrivilegedWorkPoolRole(membership.member.role))
        ) {
          return {
            error:
              "Name-based verifier roles require an owner or admin bot; bind parallelVerifyRoleBotIds to authorize a specific bot ID.",
          } as const;
        }
      }
      const knownBotNames = new Set(activeBots.map((bot) => bot.name));
      const requested = parsedArgs.data.itemId?.trim() ?? "";
      const assigned =
        !requested || bindingId || run.trigger === WORK_POOL_TRIGGER
          ? await assignment(prisma, run, bindingId, actor)
          : undefined;
      if (bindingId && !assigned) {
        return { error: "This T3 wake no longer has a board assignment" } as const;
      }
      const boundRun =
        !requested && !assigned
          ? await prisma.run.findFirst({
              where: { id: run.id, spaceId: run.spaceId },
              select: { workPoolPoolId: true, workPoolItemId: true },
            })
          : null;
      const itemId =
        requested ||
        assigned?.itemId ||
        (boundRun?.workPoolPoolId === poolId ? (boundRun.workPoolItemId ?? "") : "");
      if (!itemId) return { error: "Provide itemId from work_pool_list" } as const;
      const initialRound = await prisma.workPoolVerificationRound.findFirst({
        where: { spaceId: run.spaceId, poolId, itemId },
        orderBy: { roundNumber: "desc" },
        select: { id: true, headSha: true, transitionStatus: true },
      });
      return { actor, role, itemId, knownBotNames, initialRound } as const;
    });
    if ("error" in auth) return auth;

    // Fetch live board card & authenticated linked PR head OUTSIDE any DB lock/transaction.
    const timeout = AbortSignal.timeout(COMMENT_TOOL_MS);
    const signal = stopping ? AbortSignal.any([timeout, stopping]) : timeout;
    let item: WorkPoolItem | null;
    let pr: Awaited<ReturnType<NonNullable<WorkPoolProvider["readLinkedPullRequest"]>>>;
    try {
      item = await provider.read(auth.itemId, signal);
      if (!item) return { error: "This work pool item is unavailable" };
      const verifyStages = new Set(
        [config.stages.parallelVerify, config.stages.review, config.stages.testing].filter(
          (stage): stage is string => Boolean(stage),
        ),
      );
      if (!verifyStages.has(item.stage)) {
        return {
          error: `Work pool item is in stage "${item.stage}", not an active verification stage.`,
        };
      }
      const inParallelVerify = Boolean(
        config.stages.parallelVerify && item.stage === config.stages.parallelVerify,
      );
      const liveOwners = parseWorkPoolOwners(item.owner, auth.knownBotNames);
      if (!inParallelVerify && !liveOwners.includes(auth.actor.botName)) {
        return {
          error: "This bot is not currently assigned to verify this work pool item on the board.",
        };
      }
      pr = await provider.readLinkedPullRequest(item.id, parsedArgs.data.pullRequest, signal);
    } catch (error) {
      if (error instanceof WorkPoolCommentTargetInvalid) return { error: error.message };
      if (error instanceof WorkPoolPlacementChanged) {
        return { error: "The work pool item is no longer available on the board." };
      }
      if (error instanceof WorkPoolCooldown) {
        return {
          error: "GitHub is rate limiting work pool requests. Try after the rate limit resets.",
          status: "rate_limited",
          retryAfterSeconds: Math.max(0, Math.ceil((error.retryAt - Date.now()) / 1000)),
        };
      }
      logger.warn("Work pool verdict preflight failed", {
        "run.id": run.id,
        tool: "work_pool_submit_verdict",
        outcome: diagnostic(error),
      });
      return { error: "Could not read the linked pull request for this work pool item." };
    }

    if (pr.state !== "OPEN") {
      return {
        error: `Pull request #${pr.number} is ${pr.state}, not OPEN. Cannot record a verification verdict.`,
      };
    }
    const inspectedSha = parsedArgs.data.headSha.toLowerCase();
    const liveSha = pr.headSha.toLowerCase();
    if (inspectedSha !== liveSha) {
      return {
        error: `Pull request #${pr.number} head moved from ${inspectedSha} to ${liveSha}; inspect the latest commit before submitting your verdict.`,
        status: "head_changed",
        currentHeadSha: liveSha,
      };
    }
    if (pr.isDraft && parsedArgs.data.verdict === "pass") {
      return {
        error: `Pull request #${pr.number} is still a draft. Cannot record a pass verdict on a draft pull request.`,
      };
    }

    // Short pure-DB transaction under item-scoped advisory lock (never holds lock across network I/O).
    const recorded = await runAsSystem("record work pool verification verdict", () =>
      prisma.$transaction(async (tx) => {
        const rechecked = await authorizedBoardRun(tx, run);
        if (!rechecked) return { error: "This run has no work pool access" } as const;
        if (
          rechecked.botName !== auth.actor.botName ||
          resolveParallelVerifyRoleForIdentity(config, {
            botId: run.botId,
            botName: rechecked.botName,
          }) !== auth.role
        ) {
          return { error: "Bot verifier identity changed during verdict submission." } as const;
        }
        if (!config.parallelVerifyRoleBotIds) {
          const matchingBotCount = await tx.bot.count({
            where: { spaceId: config.spaceId, name: rechecked.botName, archivedAt: null },
          });
          if (matchingBotCount !== 1) {
            return {
              error:
                "Verifier role name is ambiguous in this space; rename duplicate active bots before submitting a verdict.",
            } as const;
          }
          const membership = await tx.spaceMember.findUnique({
            where: { spaceId_userId: { spaceId: config.spaceId, userId: run.userId } },
            select: { role: true, member: { select: { role: true } } },
          });
          if (
            !membership ||
            (!isPrivilegedWorkPoolRole(membership.role) &&
              !isPrivilegedWorkPoolRole(membership.member.role))
          ) {
            return {
              error:
                "Name-based verifier roles require an owner or admin bot; bind parallelVerifyRoleBotIds to authorize a specific bot ID.",
            } as const;
          }
        }
        if (await isSupersededT3Wake(tx, run, rechecked.current, bindingId)) {
          return { error: "A newer T3 wake is handling this work pool item" } as const;
        }
        if (bindingId && !(await assignment(tx, run, bindingId, rechecked))) {
          return { error: "This T3 wake no longer has a board assignment" } as const;
        }

        const lockKey = `work-pool-item:${run.spaceId}:${poolId}:${item!.id}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

        const latestRound = await tx.workPoolVerificationRound.findFirst({
          where: { spaceId: run.spaceId, poolId, itemId: item!.id },
          orderBy: { roundNumber: "desc" },
        });
        if (
          latestRound &&
          (latestRound.transitionStatus === "pending" ||
            latestRound.transitionStatus === "comment_posted" ||
            latestRound.transitionStatus === "stage_updated")
        ) {
          return {
            error:
              "A verification round transition is already in progress for this item; retry shortly.",
            status: "retryable",
          } as const;
        }
        if (
          latestRound &&
          latestRound.transitionStatus !== "none" &&
          (!auth.initialRound ||
            latestRound.id !== auth.initialRound.id ||
            latestRound.transitionStatus !== auth.initialRound.transitionStatus)
        ) {
          return {
            error:
              "A verification round completed or changed while verifying; re-read the board card and retry if verification is still needed.",
            status: "retryable",
          } as const;
        }

        const activeRound =
          latestRound && latestRound.transitionStatus === "none" ? latestRound : null;
        if (
          activeRound &&
          ((activeRound.prNumber !== null && activeRound.prNumber !== pr.number) ||
            (activeRound.prUrl && activeRound.prUrl !== pr.url))
        ) {
          return {
            error: `Active verification round ${activeRound.roundNumber} is bound to pull request #${activeRound.prNumber}; cannot mix verdicts from pull request #${pr.number} in the same round.`,
          };
        }
        if (activeRound && activeRound.headSha !== pr.headSha) {
          const movedConcurrently =
            !auth.initialRound ||
            auth.initialRound.id !== activeRound.id ||
            auth.initialRound.headSha !== activeRound.headSha;
          if (movedConcurrently) {
            return {
              error:
                "Pull request head changed concurrently while verifying; re-read the PR and retry on the latest head.",
              status: "retryable",
            } as const;
          }
          const supersededVerdict = await tx.workPoolRoleVerdict.findFirst({
            where: { roundId: activeRound.id, headSha: pr.headSha },
            select: { id: true },
          });
          if (supersededVerdict) {
            return {
              error:
                "Pull request head has already moved past this commit; re-read the PR and re-verify the latest head.",
            } as const;
          }
        }

        const mirroredState = await tx.workPoolItemState.findUnique({
          where: {
            spaceId_poolId_itemId: {
              spaceId: run.spaceId,
              poolId,
              itemId: item!.id,
            },
          },
          select: { lastDevelopmentOwner: true },
        });
        const devOwner =
          mirroredState?.lastDevelopmentOwner ??
          latestRound?.lastDevelopmentOwner ??
          config.bots?.development ??
          null;

        const round = activeRound
          ? await tx.workPoolVerificationRound.update({
              where: { id: activeRound.id },
              data: {
                prNumber: pr.number,
                prUrl: pr.url,
                headSha: pr.headSha,
                ...(devOwner && !activeRound.lastDevelopmentOwner
                  ? { lastDevelopmentOwner: devOwner }
                  : {}),
                updatedAt: new Date(),
              },
            })
          : await tx.workPoolVerificationRound.create({
              data: {
                spaceId: run.spaceId,
                poolId,
                itemId: item!.id,
                roundNumber: (latestRound?.roundNumber ?? 0) + 1,
                prNumber: pr.number,
                prUrl: pr.url,
                headSha: pr.headSha,
                lastDevelopmentOwner: devOwner,
              },
            });

        await tx.workPoolRoleVerdict.upsert({
          where: {
            roundId_headSha_role: {
              roundId: round.id,
              headSha: pr.headSha,
              role: auth.role,
            },
          },
          create: {
            roundId: round.id,
            spaceId: run.spaceId,
            poolId,
            itemId: item!.id,
            headSha: pr.headSha,
            role: auth.role,
            botId: run.botId,
            botName: auth.actor.botName,
            runId: run.id,
            verdict: parsedArgs.data.verdict,
            summary,
            findings,
          },
          update: {
            botId: run.botId,
            botName: auth.actor.botName,
            runId: run.id,
            verdict: parsedArgs.data.verdict,
            summary,
            findings,
            updatedAt: new Date(),
          },
        });

        const sameHeadVerdicts = await tx.workPoolRoleVerdict.findMany({
          where: { roundId: round.id, headSha: pr.headSha },
          select: { role: true, verdict: true, botName: true, summary: true, findings: true },
        });
        const reviewRow = sameHeadVerdicts.find((row) => row.role === "review") ?? null;
        const testingRow = sameHeadVerdicts.find((row) => row.role === "testing") ?? null;
        const peer = auth.role === "review" ? testingRow : reviewRow;

        let scheduledTransition:
          | {
              roundId: string;
              outcome: string;
              targetStage: string;
              targetOwner: string | null;
            }
          | undefined;

        if (reviewRow && testingRow && round.transitionStatus === "none") {
          const completedReworkRounds = await tx.workPoolVerificationRound.count({
            where: {
              spaceId: run.spaceId,
              poolId,
              itemId: item!.id,
              transitionStatus: "completed",
              transitionTargetStage: config.stages.development,
            },
          });
          const effectiveRoundNumber = completedReworkRounds + 1;
          const decision = computeVerificationMergeDecision({
            poolId,
            itemId: item!.id,
            roundNumber: effectiveRoundNumber,
            commentRoundKey: round.id,
            maxRounds: config.parallelVerifyMaxRounds,
            prNumber: pr.number,
            prUrl: pr.url,
            headSha: pr.headSha,
            review: {
              role: "review",
              verdict: reviewRow.verdict,
              botName: reviewRow.botName,
              summary: reviewRow.summary,
              findings: parseStoredVerdictFindings(reviewRow.findings),
            },
            testing: {
              role: "testing",
              verdict: testingRow.verdict,
              botName: testingRow.botName,
              summary: testingRow.summary,
              findings: parseStoredVerdictFindings(testingRow.findings),
            },
            lastDevelopmentOwner: round.lastDevelopmentOwner ?? devOwner,
            stages: config.stages,
            bots: config.bots,
          });

          await tx.workPoolVerificationRound.update({
            where: { id: round.id },
            data: {
              transitionStatus: "pending",
              transitionTargetStage: decision.targetStage,
              transitionTargetOwner: decision.targetOwner,
              transitionCommentKey: decision.commentKey,
              transitionCommentBody: decision.commentBody,
              transitionExpectedStage: item!.stage,
              transitionExpectedStageVersion: item!.stageVersion,
              transitionExpectedOwner: item!.owner,
              transitionExpectedOwnerVersion: item!.ownerVersion,
              transitionError: null,
              updatedAt: new Date(),
            },
          });

          scheduledTransition = {
            roundId: round.id,
            outcome: decision.outcome,
            targetStage: decision.targetStage,
            targetOwner: decision.targetOwner,
          };
        }

        return {
          recorded: true as const,
          itemId: item!.id,
          roundNumber: round.roundNumber,
          role: auth.role,
          verdict: parsedArgs.data.verdict,
          headSha: pr.headSha,
          prNumber: pr.number,
          prUrl: pr.url,
          statusCheckState: pr.statusCheckState,
          peerStatus: peer
            ? { role: peer.role, verdict: peer.verdict, botName: peer.botName }
            : ("pending" as const),
          bothSubmittedOnHead: Boolean(reviewRow && testingRow),
          scheduledTransition,
        };
      }),
    );

    if ("error" in recorded) return recorded;

    if (recorded.scheduledTransition) {
      const execution = await executeVerificationRoundTransition(
        { config, provider, prisma, events, notifications },
        recorded.scheduledTransition.roundId,
        stopping,
      ).catch((error) => {
        logger.warn("Immediate verification merge-gate transition deferred to reconciler", {
          "run.id": run.id,
          roundId: recorded.scheduledTransition!.roundId,
          outcome: diagnostic(error),
        });
        return {
          roundId: recorded.scheduledTransition!.roundId,
          status: "pending" as const,
        };
      });
      const { scheduledTransition, ...base } = recorded;
      return {
        ...base,
        transition: {
          outcome: scheduledTransition.outcome,
          targetStage: scheduledTransition.targetStage,
          targetOwner: scheduledTransition.targetOwner,
          status: execution.status,
        },
      };
    }

    const { scheduledTransition: _unused, ...base } = recorded;
    return base;
  }

  return {
    tool,
    async linkHolding(
      run: WorkPoolRun,
      itemId: string,
      holdingId: string,
      abortSignal?: AbortSignal,
    ) {
      if (!itemId.trim()) return false;
      return Boolean(
        await locked(TOOL_MS, abortSignal, async (tx, signal) => {
          const actor = await authorizedBoardRun(tx, run);
          if (!actor) return false;
          const holding = await tx.scratchpadItem.findFirst({
            where: { id: holdingId, spaceId: run.spaceId, botId: run.botId, userId: run.userId },
            select: { id: true },
          });
          if (!holding) return false;
          const trimmedItemId = itemId.trim();
          const scopedLink = await tx.workPoolDispatch.updateMany({
            where: {
              poolId,
              itemId: trimmedItemId,
              botId: run.botId,
              OR: [
                { spaceId: run.spaceId, userId: run.userId },
                { run: { spaceId: run.spaceId, userId: run.userId } },
              ],
            },
            data: { holdingId },
          });
          if (scopedLink.count) {
            await tx.scratchpadItem.updateMany({
              where: { id: holdingId, spaceId: run.spaceId, botId: run.botId, userId: run.userId },
              data: { workPoolPoolId: poolId, workPoolItemId: trimmedItemId },
            });
            return true;
          }
          const item = await provider.read(trimmedItemId, signal);
          if (!item) return false;
          const key = { poolId, itemId: item.id };
          const data = {
            botId: run.botId,
            botName: actor.botName,
            spaceId: run.spaceId,
            userId: run.userId,
            holdingId,
            stage: item.stage,
            stageVersion: item.stageVersion,
            revision: digest([item.stage, item.stageVersion]),
            reopenId: item.reopenId,
          };
          const existing = await tx.workPoolDispatch.findUnique({ where: { poolId_itemId: key } });
          await tx.workPoolDispatch.upsert({
            where: { poolId_itemId: key },
            create: { ...key, ...data },
            update: { ...data, ...(existing?.botId !== run.botId && { runId: null }) },
          });
          await tx.scratchpadItem.updateMany({
            where: { id: holdingId, spaceId: run.spaceId, botId: run.botId, userId: run.userId },
            data: { workPoolPoolId: poolId, workPoolItemId: item.id },
          });
          return true;
        }),
      );
    },
    continuationRunId(run: WorkPoolRun, bindingId: string) {
      return runAsSystem(
        "read the work pool assignment linked to a T3 wake",
        async () => (await assignment(prisma, run, bindingId))?.runId ?? undefined,
      );
    },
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
    async describeAssignment(run: WorkPoolRun, bindingId?: string) {
      if (run.spaceId !== config.spaceId) return undefined;
      return runAsSystem("read work pool access", async () => {
        const actor = await authorizedBoardRun(prisma, run);
        if (!actor) return undefined;
        const entry = await assignment(prisma, run, bindingId, actor);
        return { runId: entry?.runId ?? undefined };
      }).catch((error: unknown) => {
        logger.warn("Could not load work pool access", {
          "run.id": run.id,
          outcome: diagnostic(error),
        });
        return undefined;
      });
    },
    async resolveConclusionHeadSha(itemId: string, abortSignal?: AbortSignal) {
      const trimmed = itemId.trim();
      if (!trimmed) return null;
      const reader = (
        provider as WorkPoolProvider & {
          readLinkedPullRequest?: (
            id: string,
            pr: string | number | undefined,
            signal: AbortSignal,
          ) => Promise<{ headSha?: string | null }>;
        }
      ).readLinkedPullRequest;
      if (typeof reader !== "function") return null;
      const timeout = AbortSignal.timeout(5_000);
      const signal = abortSignal ? AbortSignal.any([timeout, abortSignal]) : timeout;
      try {
        const pr = await reader.call(provider, trimmed, undefined, signal);
        return typeof pr?.headSha === "string" && pr.headSha.trim() ? pr.headSha.trim() : null;
      } catch {
        return null;
      }
    },
  };
}

export type WorkPoolToolCapability = ReturnType<typeof createWorkPoolTools>;
