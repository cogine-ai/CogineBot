import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isMessagingChannelRun } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
  workPoolItemLink,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { t3WakeBindingId, t3WakeNonce } from "./t3-thread-wake.js";
import type { WorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider, WorkPoolWriteGuard } from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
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
};

export function createWorkPoolTools({ config, provider, prisma, events }: WorkPoolToolsDeps) {
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const logger = getLogger();
  const stages = async (item: WorkPoolItem, signal: AbortSignal) =>
    (await provider.stages(signal)).filter((stage) => stage !== item.stage);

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

  async function publishClaim(
    tx: Prisma.TransactionClient,
    run: WorkPoolRun,
    item: WorkPoolItem,
    update: unknown,
  ) {
    const text = typeof update === "string" ? update.trim().slice(0, 500) : "";
    if (!text) return;
    const clientNonce = `work-pool-claim:${item.id}:${item.stageVersion}:${run.id}`;
    if (
      await tx.message.findUnique({
        where: { threadId_clientNonce: { threadId: run.threadId, clientNonce } },
      })
    )
      return;
    const link = workPoolItemLink(item.url);
    const blocks = [
      { kind: "text" as const, text: link && !text.includes(link) ? `${text} ${link}` : text },
    ];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: run.threadId,
      botId: run.botId,
      role: "bot",
      blocks,
      runId: run.id,
      clientNonce,
      markUnread: false,
    });
    return appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "thread.message.created",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
    });
  }

  async function tool(
    run: WorkPoolRun,
    name: WorkPoolTool,
    args: Record<string, unknown>,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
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
        const itemId = requested || assigned?.itemId;
        if (!itemId) return { error: "Provide itemId from work_pool_list" };
        const entry = standaloneComment && assigned?.itemId !== itemId ? undefined : assigned;
        const check = async (store: Prisma.TransactionClient) => {
          if (report) {
            const current = await messageAssignment(store, run);
            if (current?.entry.itemId !== entry?.itemId || current?.entry.runId !== entry?.runId)
              throw new WorkPoolPlacementChanged();
            return;
          }
          const current = await authorizedBoardRun(store, run);
          if (!current) throw new WorkPoolPlacementChanged();
          if (bindingId || (standaloneComment && entry)) {
            const currentEntry = await assignment(store, run, bindingId, current);
            if (
              currentEntry?.itemId !== assigned?.itemId ||
              (standaloneComment &&
                (currentEntry?.runId !== assigned?.runId ||
                  (bindingId &&
                    (await isSupersededT3Wake(store, run, current.current, bindingId)))))
            )
              throw new WorkPoolPlacementChanged();
          }
        };
        const commentBody = () => {
          const body = typeof args.body === "string" ? args.body.trim() : "";
          return body &&
            body.length <= 4000 &&
            !body.includes("<!-- work-pool-comment:") &&
            !body.includes("<!-- /work-pool-comment")
            ? body
            : undefined;
        };
        const invalidBody = { error: "Provide a work pool comment of 1 to 4000 characters" };
        const author = report?.author ?? actor!.botName;
        if (standaloneComment) {
          const body = commentBody();
          if (!body) return invalidBody;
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
            await store.workPoolCommentWrite.update({ where, data: { state: "confirmed" } });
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
          if (!saved)
            await tx.workPoolCommentWrite.create({
              data: { id, runId, subjectId, repository, marker },
            });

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
                  data: { state: "pending" },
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
                  return await reconcile(store, signal, current);
                });

              const release = () =>
                runAsSystem("release an unsent work pool comment", () =>
                  prisma.workPoolCommentWrite.updateMany({
                    where: { id, state: "pending" },
                    data: { state: "reserved" },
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
        }

        const item = await provider.read(itemId, signal);
        if (!item) return { error: "This work pool item is unavailable" };
        if (name === "work_pool_read") {
          return { ...facts(item), moveTargets: await stages(item, signal) };
        }
        const guard = (
          expected: WorkPoolWriteGuard["expected"],
          commentKey?: string,
        ): WorkPoolWriteGuard => ({ expected, commentKey, check: () => check(tx) });
        if (name === "work_pool_claim") {
          if (item.owner !== author) {
            const receipt = await provider.setOwner(itemId, author, guard(item), signal);
            const latest = await provider.read(itemId, signal);
            if (!latest || latest.owner !== author || !matchesWorkPoolPlacement(receipt, latest))
              throw new WorkPoolPlacementChanged();
          }
          const notice = await publishClaim(tx, run, item, args.update);
          return { owner: author, notice };
        }

        const body = commentBody();
        if (!body) return invalidBody;
        const target = typeof args.stage === "string" ? args.stage : undefined;
        const legacyKey = digest([item.id, item.stageVersion, run.botId, body]);
        const stableKey = digest([
          item.id,
          run.botId,
          entry?.runId ?? run.id,
          name,
          target ?? null,
          body,
        ]);
        if (name === "work_pool_move") {
          if (
            target === item.stage &&
            item.owner === null &&
            (await provider.hasComment(itemId, stableKey, signal))
          )
            return { stage: item.stage, owner: null };
          const targets = await stages(item, signal);
          if (!target || !targets.includes(target))
            return { error: "Choose an available work pool stage", stages: targets };
        }
        const key = (await provider.hasComment(itemId, legacyKey, signal)) ? legacyKey : stableKey;
        let posted: { url: string } | undefined;
        if (!(await provider.hasComment(itemId, key, signal))) {
          posted = await provider.comment(itemId, { author, body, key }, guard(item), signal);
        }
        if (!(await provider.hasComment(itemId, key, signal)))
          return { error: "Could not verify the comment on GitHub", status: "needs_verification" };
        if (!target) return { commented: true, ...(posted && { url: posted.url }) };
        const cleared =
          item.owner === null
            ? item
            : await provider.setOwner(itemId, null, guard(item, key), signal);
        if (
          cleared.owner !== null ||
          cleared.stage !== item.stage ||
          cleared.stageVersion !== item.stageVersion
        )
          throw new WorkPoolPlacementChanged();
        const receipt = await provider.setStage(itemId, target, guard(cleared, key), signal);
        const latest = await provider.read(itemId, signal);
        if (
          !latest ||
          latest.stage !== target ||
          latest.owner !== null ||
          !matchesWorkPoolPlacement(receipt, latest)
        )
          throw new WorkPoolPlacementChanged();
        if (entry?.itemId === itemId && entry.runId) {
          const result = Object.entries(config.stages).find(([, stage]) => stage === target)?.[0];
          await tx.run.updateMany({
            where: { id: entry.runId },
            data: { workPoolResult: result },
          });
        }
        return { stage: latest.stage, owner: latest.owner };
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
      if ("notice" in result) {
        const { notice, ...response } = result;
        if (notice) await events.notify(notice.threadId, notice.seq).catch(() => undefined);
        return response;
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
          const scopedLink = await tx.workPoolDispatch.updateMany({
            where: {
              poolId,
              itemId: itemId.trim(),
              botId: run.botId,
              OR: [
                { spaceId: run.spaceId, userId: run.userId },
                { run: { spaceId: run.spaceId, userId: run.userId } },
              ],
            },
            data: { holdingId },
          });
          if (scopedLink.count) return true;
          const item = await provider.read(itemId.trim(), signal);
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
  };
}

export type WorkPoolToolCapability = ReturnType<typeof createWorkPoolTools>;
