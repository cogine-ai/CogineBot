import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { JobPublisher, NotificationProvider } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { HOLDING_TRIGGER, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isMessagingChannelRun } from "@rakazo/core";
import type { PrismaClient, ThreadEvents, WorkPoolDispatch } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
  workPoolItemLink,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ActiveHoursConfig } from "./active-hours.js";
import {
  isWithinActiveHours,
  normalizeActiveHoursConfig,
  readActiveHoursConfig,
} from "./active-hours.js";
import { buildBoardFactWakePrompt } from "./holding-promise.js";
import { CLOSE_SUMMARY_MAX, ensureStandingHolding } from "./holding-tools.js";
import type { NotifyOwnerKind } from "./notify-owner.js";
import {
  NOTIFY_OWNER_PUSH_NONCE_PREFIX,
  notifyOwnerFromTool,
  ownerNoticeBlock,
} from "./notify-owner.js";
import { readHoldingBudgetConfig } from "./standing-precheck.js";
import { t3WakeBindingId, t3WakeNonce } from "./t3-thread-wake.js";
import { createOutboxWakeRun, NO_WAKE_DELIVERY, wakeRetryDelayMs } from "./wake-outbox.js";
import type { WorkPoolBotStage, WorkPoolConfig } from "./work-pool-config.js";
import { workPoolBotStages } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolRequestError,
} from "./work-pool-provider.js";
import type { WorkPoolTool } from "./work-pool-tools.js";
import type { PendingWorkPoolWrite, WorkPoolWriteFailure } from "./work-pool-writes.js";
import {
  blocksWorkPoolWrite,
  confirmedOwnerClear,
  describeWorkPoolWriteFailure,
  NEEDS_VERIFICATION,
  parsePendingWorkPoolWrite,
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
const WRITE_VERIFICATION_ATTEMPTS = 3;
const WRITE_BLOCK_ALERT_MS = 60 * 60_000;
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
type EligibleWorkPoolBot = {
  id: string;
  name: string;
  userId: string;
  thread: { id: string; userId: string; spaceId: string };
};
type QueuedWorkPoolDispatch = { runId: string; threadId: string; seq: number };
export type WorkPoolOwnerNotice = {
  kind: NotifyOwnerKind;
  text: string;
  spaceId: string;
  userId: string;
  botId: string;
  botName: string;
  threadId: string;
  holdingId?: string;
  itemId?: string;
  itemTitle?: string;
  itemUrl?: string;
  dedupeId: string;
};

export function workPoolNoticeCoveredByTurnNotification(
  notice: Pick<WorkPoolOwnerNotice, "kind" | "holdingId" | "itemId" | "itemTitle" | "itemUrl">,
  sent: readonly { kind: string; holdingId?: string; text: string }[],
): boolean {
  return sent.some((entry) => {
    if (entry.kind !== notice.kind) return false;
    if (notice.holdingId && entry.holdingId) {
      return entry.holdingId === notice.holdingId;
    }
    const lowerText = entry.text.toLowerCase();
    if (notice.itemUrl && lowerText.includes(notice.itemUrl.toLowerCase())) return true;
    const trimmedTitle = notice.itemTitle?.trim();
    if (
      trimmedTitle &&
      trimmedTitle.length >= 3 &&
      lowerText.includes(trimmedTitle.toLowerCase())
    ) {
      return true;
    }
    if (notice.itemId) {
      const escapedId = notice.itemId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^\\w])${escapedId}([^\\w]|$)`).test(entry.text)) return true;
    }
    return false;
  });
}

export type WorkPoolToolHooks = {
  onHumanStageMove?: (notice: WorkPoolOwnerNotice) => void;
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

function parseStageEnteredAt(stageVersion: string): Date | null {
  const colonIdx = stageVersion.indexOf(":");
  const candidate = colonIdx >= 0 ? stageVersion.slice(colonIdx + 1).trim() : stageVersion.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(candidate)) return null;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function createWorkPool(deps: {
  config: WorkPoolConfig;
  provider: WorkPoolProvider;
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
  notifications?: Pick<NotificationProvider, "send">;
  activeHours?: Partial<ActiveHoursConfig>;
  now?: () => Date;
}) {
  const { config, provider, prisma, jobs } = deps;
  const currentNow = () => (deps.now ? deps.now() : new Date());
  const activeHours = deps.activeHours
    ? normalizeActiveHoursConfig(deps.activeHours)
    : readActiveHoursConfig();
  const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
  const stageByName = new Map(Object.entries(config.stages).map(([key, value]) => [value, key]));
  const moveTargets = async (stage: string, signal: AbortSignal) =>
    (await provider.stages(signal)).filter((name) => name !== stage);
  const botNames = new Set(Object.values(config.bots));
  const logger = getLogger();
  // First-seen observation timestamps and last fallback timestamps per (itemId, stage, stageVersion).
  const firstSeenByStageKey = new Map<string, Date>();
  const lastFallbackAtByKey = new Map<string, Date>();

  async function loadEligibleBots(
    tx: Prisma.TransactionClient,
  ): Promise<Map<string, EligibleWorkPoolBot | undefined>> {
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
    const botByName = new Map<string, EligibleWorkPoolBot | undefined>();
    for (const bot of bots) {
      const eligible =
        !botByName.has(bot.name) &&
        bot.thread !== null &&
        bot.thread.spaceId === config.spaceId &&
        bot.thread.userId === bot.userId &&
        memberIds.has(bot.userId);
      botByName.set(bot.name, eligible && bot.thread ? { ...bot, thread: bot.thread } : undefined);
    }
    return botByName;
  }

  async function closeHoldingInTransaction(
    tx: Prisma.TransactionClient,
    holdingId: string,
    botId: string,
    closedOutcome: string,
  ): Promise<boolean> {
    const updated = await tx.scratchpadItem.updateMany({
      where: {
        id: holdingId,
        spaceId: config.spaceId,
        botId,
        status: { not: "done" },
      },
      data: {
        status: "done",
        closedOutcome: closedOutcome.slice(0, 600),
        nextWakeAt: null,
        missedPlans: 0,
        attentionAt: null,
        ...NO_WAKE_DELIVERY,
      },
    });
    return updated.count > 0;
  }

  async function markHoldingAttentionInTransaction(
    tx: Prisma.TransactionClient,
    holdingId: string | null | undefined,
    botId: string,
    now: Date,
  ): Promise<void> {
    if (!holdingId) return;
    await tx.scratchpadItem.updateMany({
      where: {
        id: holdingId,
        spaceId: config.spaceId,
        botId,
        status: "open",
      },
      data: { attentionAt: now },
    });
  }

  function safeBoardLink(url: string): string {
    const validated = workPoolItemLink(url);
    return validated ? `, ${validated}` : "";
  }

  async function queueDeskFactWakeInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      bot: EligibleWorkPoolBot;
      clientNonce: string;
      headline: string;
      facts: readonly string[];
      timeZone?: string | null;
      now: Date;
    },
  ): Promise<QueuedWorkPoolDispatch | null> {
    const { bot, clientNonce, headline, facts: factLines, timeZone, now } = input;
    const activeRun = await tx.run.findFirst({
      where: {
        spaceId: config.spaceId,
        botId: bot.id,
        threadId: bot.thread.id,
        status: { in: ["queued", "leased", "running"] },
      },
      select: { id: true },
    });
    if (activeRun) return null;

    const hourCutoff = new Date(now.getTime() - 60 * 60_000);
    const recentHoldingWakes = await tx.run.count({
      where: {
        spaceId: config.spaceId,
        botId: bot.id,
        trigger: HOLDING_TRIGGER,
        createdAt: { gt: hourCutoff },
      },
    });
    const { maxWakesPerBotHour } = readHoldingBudgetConfig();
    if (recentHoldingWakes >= maxWakesPerBotHour) return null;

    const standing = await ensureStandingHolding(
      { prisma: tx as unknown as PrismaClient, now: () => now },
      {
        spaceId: config.spaceId,
        userId: bot.userId,
        botId: bot.id,
        stageNames: botStagesFor(bot.name),
      },
    );
    const prompt = buildBoardFactWakePrompt({
      now,
      timeZone,
      headline,
      facts: factLines,
    });
    const runId = await createOutboxWakeRun(tx, {
      spaceId: config.spaceId,
      userId: bot.userId,
      botId: bot.id,
      threadId: bot.thread.id,
      clientNonce,
      prompt,
      trigger: HOLDING_TRIGGER,
      holdingId: standing.id,
    });
    if (!runId) return null;
    const event = await appendEventInTransaction(tx, {
      spaceId: config.spaceId,
      botId: bot.id,
      threadId: bot.thread.id,
      runId,
      type: "run.queued",
      payload: { trigger: HOLDING_TRIGGER },
    });
    return { runId, threadId: event.threadId, seq: event.seq };
  }

  async function deliverOwnerNotification(notice: WorkPoolOwnerNotice): Promise<void> {
    await runAsSystem("deliver a work pool owner notification", async () => {
      await notifyOwnerFromTool(
        {
          now: () => currentNow().getTime(),
          hasRecentPush: async (dedupeScope, cutoff) => {
            const recent = await prisma.message.findFirst({
              where: {
                botId: notice.botId,
                role: "bot",
                createdAt: { gt: cutoff },
                clientNonce: {
                  startsWith: `${NOTIFY_OWNER_PUSH_NONCE_PREFIX}${dedupeScope}:`,
                },
              },
              select: { id: true },
            });
            return recent !== null;
          },
          sendNotification: async (mappedKind, text) => {
            if (!deps.notifications) return false;
            return deps.notifications
              .send(
                {
                  kind: mappedKind,
                  title: notice.botName,
                  body: text,
                  botId: notice.botId,
                  threadId: notice.threadId,
                },
                {
                  operationId: `work-pool-notify:${notice.dedupeId}`,
                  traceId: notice.botId,
                  spaceId: notice.spaceId,
                  userId: notice.userId,
                  botId: notice.botId,
                  signal: new AbortController().signal,
                },
              )
              .then(() => true)
              .catch((error) => {
                logger.warn("Work pool owner notification failed", error);
                return false;
              });
          },
          publishChatLine: async (kind, text, meta) => {
            const nonce = meta.pushed
              ? `${NOTIFY_OWNER_PUSH_NONCE_PREFIX}${meta.dedupeScope}:${notice.dedupeId}`
              : `notify-owner-chat:${notice.dedupeId}`;
            const seq = await prisma.$transaction(async (tx) => {
              const existing = await tx.message.findFirst({
                where: { threadId: notice.threadId, clientNonce: nonce },
                select: { id: true },
              });
              if (existing) return undefined;
              const blocks = [ownerNoticeBlock(kind, text)];
              const message = await createThreadMessageInTransaction(tx, {
                threadId: notice.threadId,
                botId: notice.botId,
                role: "bot",
                blocks,
                clientNonce: nonce,
                markUnread: true,
              });
              const event = await appendEventInTransaction(tx, {
                spaceId: notice.spaceId,
                threadId: notice.threadId,
                botId: notice.botId,
                type: "thread.message.created",
                payload: {
                  messageId: message.id,
                  messageSeq: message.seq,
                  role: "bot",
                  blocks,
                },
              });
              return event.seq;
            });
            if (seq !== undefined) {
              await deps.events.notify(notice.threadId, seq).catch(() => undefined);
            }
          },
        },
        {
          spaceId: notice.spaceId,
          botId: notice.botId,
          kind: notice.kind,
          text: notice.text,
          holdingId: notice.holdingId,
        },
      );
    }).catch((error) => {
      logger.warn("Work pool owner notification delivery failed", error);
    });
  }

  async function completeConfirmedHandoffInTransaction(
    tx: Prisma.TransactionClient,
    input: {
      entry: WorkPoolDispatch;
      movedItem: WorkPoolItem;
      target: string;
      summary: string;
      sourceStage: string;
      sourceUserId?: string;
      sourceThreadId?: string;
    },
  ): Promise<{
    ownerNotice?: WorkPoolOwnerNotice;
    holdingClosed?: boolean;
  }> {
    const { entry, movedItem, target, summary, sourceStage } = input;
    const destination = stageByName.get(target);
    if (entry.runId) {
      await tx.run.updateMany({
        where: {
          id: entry.runId,
          spaceId: config.spaceId,
          botId: entry.botId,
          ...(input.sourceUserId ? { userId: input.sourceUserId } : {}),
          ...(input.sourceThreadId ? { threadId: input.sourceThreadId } : {}),
        },
        data: {
          workPoolResult:
            destination === "development" &&
            (sourceStage === config.stages.review || sourceStage === config.stages.testing)
              ? "changes_requested"
              : destination,
        },
      });
    }

    const trimmedSummary = summary.trim().slice(0, CLOSE_SUMMARY_MAX);
    let holdingClosed = false;
    if (entry.holdingId) {
      const detail = trimmedSummary
        ? `handed_off: moved to ${target} — ${trimmedSummary}`
        : `handed_off: moved to ${target}`;
      holdingClosed = await closeHoldingInTransaction(tx, entry.holdingId, entry.botId, detail);
    }

    if (destination === "acceptance" || destination === "decision") {
      await tx.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: entry.itemId } },
        data: {
          stage: movedItem.stage,
          stageVersion: movedItem.stageVersion,
          revision: revision(movedItem),
          reopenId: movedItem.reopenId,
          claimed: false,
          progressed: true,
          noticed: false,
          redispatches: 0,
          pendingWrite: Prisma.DbNull,
          manualReviewRevision: null,
          spaceId: config.spaceId,
          userId: entry.userId ?? input.sourceUserId ?? null,
          holdingId: null,
        },
      });
      const sourceBot =
        input.sourceThreadId && input.sourceUserId
          ? { userId: input.sourceUserId, threadId: input.sourceThreadId }
          : await tx.bot
              .findFirst({
                where: { id: entry.botId, spaceId: config.spaceId },
                select: { userId: true, thread: { select: { id: true } } },
              })
              .then((bot) =>
                bot?.thread ? { userId: bot.userId, threadId: bot.thread.id } : undefined,
              );
      if (sourceBot) {
        return {
          ...(holdingClosed ? { holdingClosed: true } : {}),
          ownerNotice: {
            kind: destination === "acceptance" ? "ready" : "decide",
            text: movedItem.url,
            spaceId: config.spaceId,
            userId: sourceBot.userId,
            botId: entry.botId,
            botName: entry.botName,
            threadId: sourceBot.threadId,
            holdingId: entry.holdingId ?? undefined,
            itemId: entry.itemId,
            itemTitle: movedItem.title,
            itemUrl: movedItem.url,
            dedupeId: `${entry.itemId}:${movedItem.stageVersion}:${destination}`,
          },
        };
      }
    } else {
      await tx.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: entry.itemId } },
        data: { progressed: true, pendingWrite: Prisma.DbNull },
      });
    }

    return holdingClosed ? { holdingClosed: true } : {};
  }

  const checkoutFor = (item: WorkPoolItem) =>
    item.repository ? (config.repositories[item.repository.toLowerCase()] ?? null) : null;

  function route(item: WorkPoolItem): WorkPoolBotStage | undefined {
    const stage = workPoolBotStages.find((key) => config.stages[key] === item.stage);
    if (stage) return checkoutFor(item) ? stage : "product";
  }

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
      currentNow,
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
      async (guard) => {
        await provider.comment(
          item.id,
          { key, author: entry.botName, body: EXHAUSTION_NOTICE },
          guard,
          signal,
        );
        return undefined;
      },
      async (latest) => revision(latest) === entry.revision,
    );
    if (receipt && "error" in receipt) return item;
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

  async function retireMovedWrite(
    tx: Prisma.TransactionClient,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
  ) {
    if (!entry.pendingWrite || sameStage(entry, item)) return;
    const write = parsePendingWorkPoolWrite(entry.pendingWrite);
    const retired = new Set(entry.retiredWriteRunIds);
    if (entry.runId) retired.add(entry.runId);
    if (write?.runId) retired.add(write.runId);
    await tx.workPoolDispatch.update({
      where: { poolId_itemId: { poolId, itemId: entry.itemId } },
      data: { pendingWrite: Prisma.DbNull, retiredWriteRunIds: [...retired] },
    });
    const outcome = `done: work pool item moved to ${item.stage}`;
    if (write?.blockedAlertedAt) {
      await closeHoldingInTransaction(tx, writeReminderId(entry, write), entry.botId, outcome);
    }
    if (
      write?.step === "stage" &&
      write.target === item.stage &&
      write.receipt &&
      matchesWorkPoolPlacement(write.receipt, item)
    ) {
      // The persisted mutation receipt identifies our move. Its guard verified the comment.
      const completed = await completeConfirmedHandoffInTransaction(tx, {
        entry,
        movedItem: item,
        target: item.stage,
        summary: write.handoffSummary ?? "",
        sourceStage: entry.stage,
      });
      return completed.ownerNotice;
    }
    if (entry.holdingId) {
      await closeHoldingInTransaction(tx, entry.holdingId, entry.botId, outcome);
    }
  }

  function writeReminderId(entry: WorkPoolDispatch, write: PendingWorkPoolWrite) {
    return digest(["work-pool-blocked", poolId, entry.itemId, entry.stageVersion, write.key]);
  }

  function writeLog(entry: WorkPoolDispatch, write: PendingWorkPoolWrite) {
    return {
      poolId,
      spaceId: config.spaceId,
      itemId: entry.itemId,
      stage: entry.stage,
      stageVersion: entry.stageVersion,
      "run.id": write.runId ?? entry.runId,
      writeKey: write.key,
      step: write.step,
      blockedSince: write.blockedSince,
    };
  }

  async function alertBlockedWrite(
    tx: Prisma.TransactionClient,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
    write: PendingWorkPoolWrite,
    bot: EligibleWorkPoolBot | undefined,
    now: Date,
  ) {
    if (!write.blockedSince || write.blockedAlertedAt) return write;
    if (now.getTime() - Date.parse(write.blockedSince) <= WRITE_BLOCK_ALERT_MS) return write;
    const updated = { ...write, blockedAlertedAt: now.toISOString() };
    await tx.workPoolDispatch.update({
      where: { poolId_itemId: { poolId, itemId: entry.itemId } },
      data: { pendingWrite: updated },
    });
    if (bot) {
      // A durable reminder independent of the originating Run and its optional holding.
      const id = writeReminderId(entry, write);
      await tx.scratchpadItem.upsert({
        where: { id },
        create: {
          id,
          spaceId: config.spaceId,
          userId: bot.userId,
          botId: bot.id,
          threadId: bot.thread.id,
          title: `Work pool write needs verification: ${item.title.slice(0, 100)}`,
          notes: `A write has blocked this item for over an hour. Check the board before writing again.${safeBoardLink(item.url)}`,
          attentionAt: now,
          planRequired: false,
        },
        update: {},
      });
    }
    logger.warn("Work pool write blocked for over an hour", {
      ...writeLog(entry, updated),
      audience: bot ? "bot" : "administrator",
    });
    return updated;
  }

  async function pendingWriteOutcome(
    tx: Prisma.TransactionClient,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
    bot: EligibleWorkPoolBot | undefined,
    text: string,
  ) {
    if (!bot) return;
    await markHoldingAttentionInTransaction(tx, entry.holdingId, bot.id, currentNow());
    return recordNotice(
      tx,
      { spaceId: config.spaceId, threadId: bot.thread.id, botId: bot.id },
      `${text}${safeBoardLink(item.url)}`,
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
    const ownerNotices: WorkPoolOwnerNotice[] = [];
    const now = currentNow();
    const ids = await locked(POLL_MS, stopping, async (tx, signal) => {
      const botByName = await loadEligibleBots(tx);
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
                select: { watching: true, wakeKey: true },
              },
            },
          },
        },
      });
      const roots = previous.flatMap(({ runId }) => runId ?? []);
      const holdingIds = previous.flatMap(({ holdingId }) => (holdingId ? [holdingId] : []));
      // A T3 wake or holding wake can still be acting for its dispatch after the initial run ended.
      const activeWakeRows = roots.length
        ? await tx.run.findMany({
            where: {
              workPoolSourceRunId: { in: roots },
              origin: WORK_POOL_TRIGGER,
              status: { in: [...ACTIVE_RUN_STATUSES] },
            },
            select: { workPoolSourceRunId: true },
          })
        : [];
      const activeReportRows = roots.length
        ? await tx.run.findMany({
            where: {
              workPoolMessageRootId: { in: roots },
              origin: "bot_peer",
              status: { in: [...ACTIVE_RUN_STATUSES] },
            },
            select: { workPoolMessageRootId: true },
          })
        : [];
      const linkedHoldings = holdingIds.length
        ? await tx.scratchpadItem.findMany({
            where: { id: { in: holdingIds }, spaceId: config.spaceId },
            select: {
              id: true,
              botId: true,
              status: true,
              nextWakeAt: true,
              wakeKey: true,
              attentionAt: true,
            },
          })
        : [];
      const activeHoldingT3Rows = holdingIds.length
        ? await tx.t3ThreadBinding.findMany({
            where: {
              holdingId: { in: holdingIds },
              OR: [{ watching: true, stoppedAt: null }, { wakeKey: { not: null } }],
            },
            select: { holdingId: true },
          })
        : [];
      const activeWakes = new Set(
        activeWakeRows.map(({ workPoolSourceRunId }) => workPoolSourceRunId),
      );
      const activeReports = new Set(
        activeReportRows.map(({ workPoolMessageRootId }) => workPoolMessageRootId),
      );
      const holdingById = new Map(linkedHoldings.map((holding) => [holding.id, holding]));
      const activeHoldingT3s = new Set(
        activeHoldingT3Rows.flatMap(({ holdingId }) => (holdingId ? [holdingId] : [])),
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
          return {
            spaceId: config.spaceId,
            userId: bot.userId,
            botId: bot.id,
            botName: bot.name,
            threadId: bot.thread.id,
          };
        }
      };
      const reserve = (itemId: string, botName: string) => {
        holds.set(itemId, botName);
        slots.set(botName, (slots.get(botName) ?? 0) + 1);
      };
      for (const item of items) {
        const entry = byItem.get(item.id);
        const holding = entry?.holdingId ? holdingById.get(entry.holdingId) : undefined;
        const hasActiveRunOrT3 = Boolean(
          entry?.run &&
            !isHumanStage(item.stage) &&
            matchesScope(entry) &&
            sameStage(entry, item) &&
            (activeReports.has(entry.runId) ||
              activeWakes.has(entry.runId) ||
              entry.run.workPoolBindings.some((binding) => binding.watching || binding.wakeKey) ||
              ACTIVE_RUN_STATUSES.some((status) => status === entry.run?.status)),
        );
        const hasLiveHoldingWait = Boolean(
          entry &&
            !isHumanStage(item.stage) &&
            matchesScope(entry) &&
            sameStage(entry, item) &&
            holding &&
            holding.botId === entry.botId &&
            holding.status === "open" &&
            holding.attentionAt === null &&
            (holding.nextWakeAt !== null ||
              holding.wakeKey !== null ||
              activeHoldingT3s.has(holding.id)),
        );
        if (hasActiveRunOrT3 || hasLiveHoldingWait) {
          active.add(item.id);
          reserve(item.id, entry!.botName);
        }
        if (item.owner && holds.get(item.id) !== item.owner) {
          reserve(item.id, item.owner);
        }
      }

      const queued: QueuedWorkPoolDispatch[] = [];
      for (const listed of items) {
        signal.throwIfAborted();
        const entry = byItem.get(listed.id);
        if (entry && !matchesScope(entry)) continue;
        const item =
          entry?.pendingWrite && !sameStage(entry, listed)
            ? await provider.read(listed.id, signal).catch(() => null)
            : listed;
        if (!item) continue;
        const stage = route(item);
        const bot = stage && botByName.get(config.bots[stage]);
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
        if (entry?.pendingWrite && !sameStage(entry, item)) {
          const notice = await retireMovedWrite(tx, entry, item);
          if (notice) ownerNotices.push(notice);
        }
        if (
          entry &&
          blocksWorkPoolWrite(entry, item) &&
          !(item.reopenId && item.reopenId !== entry.reopenId)
        ) {
          const parsed = parsePendingWorkPoolWrite(entry.pendingWrite);
          if (!parsed) {
            logger.warn("Work pool write journal is invalid", { poolId, itemId: item.id });
            continue;
          }
          const candidate = legacyBot(entry);
          const recipient = candidate && noticeRecipient(entry) ? candidate : undefined;
          // Old journals carry no start time. Measure their continuous block from first observation.
          const initial = { ...parsed, blockedSince: parsed.blockedSince ?? now.toISOString() };
          const effects = writes(entry, signal);
          if (initial.ready) {
            const cleared = confirmedOwnerClear(entry);
            const updated = await alertBlockedWrite(tx, entry, item, initial, recipient, now);
            if (cleared && !active.has(item.id) && !updated.partialHandoffNoticed) {
              const notice = await pendingWriteOutcome(
                tx,
                entry,
                item,
                recipient,
                "The handoff owner field was cleared and verified. The stage change was not sent. Check the item before continuing.",
              );
              if (notice) notices.push(notice);
              logger.warn(
                "Work pool handoff stopped after clearing its owner",
                writeLog(entry, updated),
              );
              updated.partialHandoffNoticed = true;
            }
            if (
              !parsed.blockedSince ||
              updated.partialHandoffNoticed !== parsed.partialHandoffNoticed
            ) {
              await tx.workPoolDispatch.update({
                where: { poolId_itemId: { poolId, itemId: item.id } },
                data: { pendingWrite: updated },
              });
            }
            continue;
          }

          let write = initial;
          const elapsed = !write.nextCheckAt || Date.parse(write.nextCheckAt) <= now.getTime();
          const attempts = write.verificationAttempts ?? 0;
          if (!write.verificationExhausted && attempts < WRITE_VERIFICATION_ATTEMPTS && elapsed) {
            write = {
              ...write,
              verificationAttempts: attempts + 1,
              nextCheckAt: new Date(now.getTime() + wakeRetryDelayMs(attempts + 1)).toISOString(),
            };
            // Debit before reading so repeated worker crashes cannot reset the verification budget.
            await prisma.workPoolDispatch.update({
              where: { poolId_itemId: { poolId, itemId: item.id } },
              data: { pendingWrite: write },
            });
            const reconciled = await effects.reconcile(write);
            if (reconciled === "notice_fallback") {
              const target = noticeRecipient(entry);
              if (target && fingerprint === entry.revision)
                notices.push(await recordExhaustionFallback(tx, entry, item, target));
              else
                await tx.workPoolDispatch.update({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  data: { pendingWrite: Prisma.DbNull },
                });
              continue;
            }
            if (reconciled) {
              if (reconciled !== "rejected" && write.step === "stage") {
                const notice = await retireMovedWrite(tx, entry, reconciled);
                if (notice) ownerNotices.push(notice);
              }
              continue;
            }
          }
          if (
            !write.verificationExhausted &&
            (write.verificationAttempts ?? 0) >= WRITE_VERIFICATION_ATTEMPTS
          ) {
            write = { ...write, verificationExhausted: true, nextCheckAt: undefined };
            await tx.workPoolDispatch.update({
              where: { poolId_itemId: { poolId, itemId: item.id } },
              data: { pendingWrite: write },
            });
            const notice = await pendingWriteOutcome(
              tx,
              entry,
              item,
              recipient,
              "The work pool write could not be confirmed after repeated checks. Check the original target and the board before writing again.",
            );
            if (notice) notices.push(notice);
            logger.warn("Work pool write verification exhausted", {
              ...writeLog(entry, write),
              audience: recipient ? "bot" : "administrator",
            });
          }
          await alertBlockedWrite(tx, entry, item, write, recipient, now);
          continue;
        }
        if (entry?.holdingId && !sameStage(entry, item) && !bot?.thread) {
          await closeHoldingInTransaction(
            tx,
            entry.holdingId,
            entry.botId,
            `done: work pool item moved to ${item.stage}`,
          );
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
        const ownerRecord = await tx.user.findUnique({
          where: { id: bot.userId },
          select: { timezone: true },
        });
        const ownerTz = ownerRecord?.timezone ?? "UTC";
        if (!isWithinActiveHours(now, ownerTz, activeHours)) continue;

        // 1. Legacy dispatched item with no recorded progress: wake original Bot with fact, do NOT redispatch.
        const isLegacyUnprogressed = Boolean(
          entry?.runId && entry.revision === fingerprint && !entry.progressed && !entry.noticed,
        );
        if (isLegacyUnprogressed && entry) {
          if (!entry.run || !["completed", "failed", "cancelled"].includes(entry.run.status)) {
            continue;
          }
          if (entry.redispatches >= MAX_REDISPATCHES) {
            const fallback = await sendExhaustionNotice(entry, signal).catch(() => {
              logger.warn("Work pool exhaustion notice deferred", { "run.id": entry.runId });
            });
            const recipient = fallback && noticeRecipient(entry);
            if (fallback && recipient)
              notices.push(await recordExhaustionFallback(tx, entry, fallback, recipient));
            continue;
          }
          const hasSlot = holds.get(item.id) === bot.name;
          if (!hasSlot && (slots.get(bot.name) ?? 0) >= config.maxItemsPerBot) continue;
          const nextAttempt = entry.redispatches + 1;
          const wake = await queueDeskFactWakeInTransaction(tx, {
            bot,
            clientNonce: `work-pool-stale:${poolId}:${item.id}:${entry.revision}:${nextAttempt}`,
            headline: `Board fallback (${item.stage})`,
            facts: [
              `1 item in ${item.stage} (itemId: ${item.id}${safeBoardLink(item.url)}) still has no recorded progress since its earlier run. Call work_pool_read with itemId to inspect it.`,
            ],
            timeZone: ownerTz,
            now,
          });
          if (wake) {
            await tx.workPoolDispatch.update({
              where: { poolId_itemId: { poolId, itemId: item.id } },
              data: { redispatches: nextAttempt },
            });
            if (!hasSlot) reserve(item.id, bot.name);
            queued.push(wake);
          }
          continue;
        }

        // 2. Unclaimed item safety net: wait unclaimedFallbackMinutes (default 30m) before reminding the stage Bot.
        if (item.owner !== null) continue;
        const stageKey = `${item.id}:${item.stage}:${item.stageVersion}:${fingerprint}`;
        const parsedStageAt = parseStageEnteredAt(item.stageVersion);
        let observedAt =
          parsedStageAt && parsedStageAt.getTime() <= now.getTime()
            ? parsedStageAt
            : firstSeenByStageKey.get(stageKey);
        if (!observedAt) {
          observedAt = now;
          firstSeenByStageKey.set(stageKey, now);
        }
        const fallbackDelayMs = config.unclaimedFallbackMinutes * 60_000;
        const elapsedMs = now.getTime() - observedAt.getTime();
        if (elapsedMs < fallbackDelayMs) continue;

        const lastFallback = lastFallbackAtByKey.get(stageKey);
        if (lastFallback && now.getTime() - lastFallback.getTime() < fallbackDelayMs) continue;

        const sameBotAndStage = Boolean(
          entry &&
            sameStage(entry, item) &&
            entry.botId === bot.id &&
            (entry.spaceId ?? config.spaceId) === config.spaceId &&
            (entry.userId ?? bot.userId) === bot.userId,
        );
        const sameRevisionFallback = Boolean(sameBotAndStage && entry?.revision === fingerprint);
        const priorReminders = sameRevisionFallback ? (entry?.redispatches ?? 0) : 0;
        if (priorReminders >= MAX_REDISPATCHES) {
          if (entry && sameRevisionFallback && !entry.noticed) {
            const fallback = await sendExhaustionNotice(entry, signal).catch(() => {
              logger.warn("Work pool exhaustion notice deferred", { "run.id": entry.runId });
            });
            const recipient = fallback && noticeRecipient(entry);
            if (fallback && recipient)
              notices.push(await recordExhaustionFallback(tx, entry, fallback, recipient));
          }
          continue;
        }

        const hasSlot = holds.get(item.id) === bot.name;
        if (!hasSlot && (slots.get(bot.name) ?? 0) >= config.maxItemsPerBot) continue;

        const nextReminder = priorReminders + 1;
        const elapsedMinutes = Math.max(1, Math.round(elapsedMs / 60_000));
        const wake = await queueDeskFactWakeInTransaction(tx, {
          bot,
          clientNonce: `work-pool-fallback:${poolId}:${item.id}:${item.stageVersion}:${fingerprint.slice(0, 12)}:${nextReminder}`,
          headline: `Board fallback (${item.stage})`,
          facts: [
            `1 unclaimed item in ${item.stage} (itemId: ${item.id}${safeBoardLink(item.url)}) has been unclaimed for ${elapsedMinutes} minutes. Call work_pool_read with itemId to inspect it.`,
          ],
          timeZone: ownerTz,
          now,
        });
        if (!wake) continue;

        if (!sameBotAndStage && entry?.holdingId) {
          await closeHoldingInTransaction(
            tx,
            entry.holdingId,
            entry.botId,
            `done: work pool item moved or reassigned to ${bot.name}`,
          );
        }
        const passiveDispatch = {
          revision: fingerprint,
          stage: item.stage,
          stageVersion: item.stageVersion,
          botId: bot.id,
          botName: bot.name,
          spaceId: config.spaceId,
          userId: bot.userId,
          redispatches: nextReminder,
          progressed: false,
          claimed: false,
          noticed: false,
          pendingWrite: Prisma.DbNull,
          reopenId: item.reopenId,
          runId: sameBotAndStage ? (entry?.runId ?? null) : null,
          holdingId: sameBotAndStage ? (entry?.holdingId ?? null) : null,
        };
        await tx.workPoolDispatch.upsert({
          where: { poolId_itemId: { poolId, itemId: item.id } },
          create: { poolId, itemId: item.id, ...passiveDispatch },
          update: passiveDispatch,
        });
        lastFallbackAtByKey.set(stageKey, now);
        if (!hasSlot) reserve(item.id, bot.name);
        queued.push(wake);
      }
      return queued;
    });
    if (!ids) return 0;
    for (const notice of notices) {
      await deps.events.notify(notice.threadId, notice.seq).catch(() => {
        logger.warn("Work pool notice deferred to catch-up");
      });
    }
    for (const ownerNotice of ownerNotices) {
      await deliverOwnerNotification(ownerNotice);
    }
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

  /**
   * Track 1 zero-model board glance (~10m during owner working hours): reads the board once,
   * checks only each role Bot's responsible stage(s) for unclaimed items or owned-item updates,
   * and wakes the Bot with objective desk-view facts when something needs attention.
   */
  async function scanStages(stopping?: AbortSignal): Promise<number> {
    const now = currentNow();
    const ownerNotices: WorkPoolOwnerNotice[] = [];
    const wakes = await locked(POLL_MS, stopping, async (tx, signal) => {
      const botByName = await loadEligibleBots(tx);
      const uniqueBots = new Map<string, EligibleWorkPoolBot>();
      for (const bot of botByName.values()) {
        if (bot) uniqueBots.set(bot.id, bot);
      }
      if (uniqueBots.size === 0) return [];

      const userIds = [...new Set([...uniqueBots.values()].map((b) => b.userId))];
      const users = await tx.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, timezone: true },
      });
      const tzByUserId = new Map(users.map((u) => [u.id, u.timezone ?? "UTC"]));
      const activeBots = [...uniqueBots.values()].filter((bot) =>
        isWithinActiveHours(now, tzByUserId.get(bot.userId) ?? "UTC", activeHours),
      );
      if (activeBots.length === 0) return [];

      const listed = await provider.list(signal);
      const dispatches = listed.length
        ? await tx.workPoolDispatch.findMany({
            where: { poolId, itemId: { in: listed.map(({ id }) => id) } },
            include: {
              run: {
                select: {
                  status: true,
                  spaceId: true,
                  workPoolBindings: {
                    where: { stoppedAt: null },
                    select: { watching: true, wakeKey: true },
                  },
                },
              },
            },
          })
        : [];
      const byItem = new Map(dispatches.map((row) => [row.itemId, row]));
      const items: WorkPoolItem[] = [];
      for (const item of listed) {
        const entry = byItem.get(item.id);
        if (!entry?.pendingWrite || sameStage(entry, item)) {
          items.push(item);
          continue;
        }
        const legacyBot = botByName.get(entry.botName);
        const spaceId =
          entry.spaceId ??
          entry.run?.spaceId ??
          (legacyBot?.id === entry.botId ? legacyBot.thread.spaceId : null);
        if (spaceId !== config.spaceId) continue;
        const observed = await provider.read(item.id, signal).catch(() => null);
        if (!observed) continue;
        if (!sameStage(entry, observed)) {
          const notice = await retireMovedWrite(tx, entry, observed);
          if (notice) ownerNotices.push(notice);
        }
        items.push(observed);
      }
      const holdingIds = dispatches.flatMap(({ holdingId }) => (holdingId ? [holdingId] : []));
      const linkedHoldings = holdingIds.length
        ? await tx.scratchpadItem.findMany({
            where: { id: { in: holdingIds }, spaceId: config.spaceId },
            select: {
              id: true,
              botId: true,
              status: true,
              nextWakeAt: true,
              wakeKey: true,
              attentionAt: true,
            },
          })
        : [];
      const holdingById = new Map(linkedHoldings.map((h) => [h.id, h]));

      // Count active owned/held items per bot name to respect maxItemsPerBot on unclaimed alerts.
      const ownedCountByBot = new Map<string, number>();
      for (const item of items) {
        if (item.owner) {
          ownedCountByBot.set(item.owner, (ownedCountByBot.get(item.owner) ?? 0) + 1);
        }
      }

      const queued: QueuedWorkPoolDispatch[] = [];
      for (const bot of activeBots) {
        signal.throwIfAborted();
        const ownerTz = tzByUserId.get(bot.userId) ?? "UTC";

        const ownStages = botStagesFor(bot.name);
        await ensureStandingHolding(
          { prisma: tx as unknown as PrismaClient, now: () => now },
          { spaceId: config.spaceId, userId: bot.userId, botId: bot.id, stageNames: ownStages },
        );

        const usedSlots = ownedCountByBot.get(bot.name) ?? 0;
        const signals: Array<{ item: WorkPoolItem; fingerprint: string; reason: string }> = [];
        for (const item of items) {
          const entry = byItem.get(item.id);
          if (blocksWorkPoolWrite(entry, item)) continue;
          const holding = entry?.holdingId ? holdingById.get(entry.holdingId) : undefined;
          const hasLiveWait = Boolean(
            sameStage(entry, item) &&
              holding &&
              holding.botId === bot.id &&
              holding.status === "open" &&
              holding.attentionAt === null &&
              (holding.nextWakeAt !== null || holding.wakeKey !== null),
          );
          const hasActiveRun = Boolean(
            entry?.run &&
              sameStage(entry, item) &&
              entry.botId === bot.id &&
              (ACTIVE_RUN_STATUSES.some((s) => s === entry.run?.status) ||
                entry.run.workPoolBindings.some((b) => b.watching || b.wakeKey)),
          );
          if (hasLiveWait || hasActiveRun) continue;

          const routed = route(item);
          const inMyStage = routed !== undefined && config.bots[routed] === bot.name;
          const fingerprint = revision(item);

          if (item.owner === bot.name && entry && entry.revision !== fingerprint) {
            signals.push({ item, fingerprint, reason: "owned_updated" });
          } else if (item.owner === null && inMyStage && usedSlots < config.maxItemsPerBot) {
            signals.push({ item, fingerprint, reason: "unclaimed" });
          }
        }
        if (signals.length === 0) continue;

        const nonce = `board-scan:${poolId}:${bot.id}:${digest(
          signals.map((s) => [s.item.id, s.fingerprint, s.reason]),
        )}`;
        const unclaimedCount = signals.filter((s) => s.reason === "unclaimed").length;
        const ownedUpdatedCount = signals.length - unclaimedCount;
        const summaryParts: string[] = [];
        if (unclaimedCount > 0) summaryParts.push(`${unclaimedCount} unclaimed`);
        if (ownedUpdatedCount > 0) summaryParts.push(`${ownedUpdatedCount} owned updated`);
        const factLines = [
          `${signals.length} board item(s) to check (${summaryParts.join(", ")}). Call work_pool_read with itemId to inspect details:`,
          ...signals.map((s) =>
            s.reason === "owned_updated"
              ? `- Updated item you own in ${s.item.stage} (itemId: ${s.item.id}${safeBoardLink(s.item.url)})`
              : `- Unclaimed item in ${s.item.stage} (itemId: ${s.item.id}${safeBoardLink(s.item.url)})`,
          ),
        ];
        const wake = await queueDeskFactWakeInTransaction(tx, {
          bot,
          clientNonce: nonce,
          headline: `Board glance (${ownStages.join(", ")})`,
          facts: factLines,
          timeZone: ownerTz,
          now,
        });
        if (wake) queued.push(wake);
      }
      return queued;
    });
    if (!wakes) return 0;
    for (const notice of ownerNotices) await deliverOwnerNotification(notice);
    for (const { runId, threadId, seq } of wakes) {
      await deps.events.notify(threadId, seq).catch(() => {
        logger.warn("Work pool scan wake notification deferred to catch-up");
      });
      await runAsSystem("publish a work pool scan wake", () =>
        jobs.enqueue(runContinueJob(runId)),
      ).catch(() => {
        logger.warn("Work pool scan wake deferred to run recovery");
      });
    }
    return wakes.length;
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
        bot: { archivedAt: null, userId: run.userId, name: { in: [...botNames] } },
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

  async function eligibleRoleBot(
    store: Pick<Prisma.TransactionClient, "run" | "spaceMember" | "bot">,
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
    const sameNameCount = await store.bot.count({
      where: {
        spaceId: config.spaceId,
        archivedAt: null,
        name: current.bot.name,
      },
    });
    if (sameNameCount !== 1) return undefined;
    return { current, botName: current.bot.name };
  }

  async function explainIneligibleRoleBot(
    store: Pick<Prisma.TransactionClient, "run" | "spaceMember" | "bot">,
    run: WorkPoolRun,
  ): Promise<string> {
    if (run.spaceId !== config.spaceId) {
      return "This Bot is not in the configured work pool Space.";
    }
    const current = await store.run.findFirst({
      where: {
        id: run.id,
        spaceId: config.spaceId,
        botId: run.botId,
        threadId: run.threadId,
      },
      select: {
        trigger: true,
        status: true,
        leaseOwner: true,
        leaseFence: true,
        leaseExpiresAt: true,
        workPoolMessageRootId: true,
        bot: { select: { name: true, archivedAt: true, userId: true } },
        thread: { select: { externalConversationId: true } },
        sourceMessage: { select: { blocks: true } },
        space: { select: { deletingAt: true } },
      },
    });
    if (!current || current.space.deletingAt) {
      return "This run has no work pool access";
    }
    if (
      current.thread.externalConversationId ||
      isMessagingChannelRun(
        current.trigger,
        current.sourceMessage?.blocks as MessageBlock[] | undefined,
      )
    ) {
      return "This run has no work pool access";
    }
    if (current.workPoolMessageRootId) {
      return "This Bot request can only comment on its work pool item";
    }
    if (current.bot.archivedAt || !botNames.has(current.bot.name)) {
      return "This run has no work pool access";
    }
    if (current.bot.userId !== run.userId) {
      return "This run user does not own the configured work pool Bot.";
    }
    if (
      current.status !== "running" ||
      current.leaseOwner !== run.workerId ||
      current.leaseFence !== run.fence ||
      !current.leaseExpiresAt ||
      current.leaseExpiresAt.getTime() <= Date.now()
    ) {
      return "This run no longer holds an active execution lease for the work pool.";
    }
    const member = await store.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
      select: { id: true },
    });
    if (!member) {
      return "The run owner is no longer a member of this Space.";
    }
    const sameNameCount = await store.bot.count({
      where: {
        spaceId: config.spaceId,
        archivedAt: null,
        name: current.bot.name,
      },
    });
    if (sameNameCount !== 1) {
      return `Multiple active Bots are named "${current.bot.name}" in this Space; keep each work pool role Bot name unique.`;
    }
    return "This run has no work pool access";
  }

  function stageMismatchError(item: WorkPoolItem | null, botName: string): string {
    if (!item) return "The work pool item was not found or is unavailable.";
    const ownStages = botStagesFor(botName);
    return ownStages.length
      ? `The work pool item has changed stages or is unavailable (item ${item.id} is currently in "${item.stage}"; ${botName} handles ${ownStages.join(", ")}).`
      : "The work pool item has changed stages or is unavailable";
  }

  function botStagesFor(botName: string): string[] {
    return workPoolBotStages
      .filter((stageKey) => config.bots[stageKey] === botName)
      .map((stageKey) => config.stages[stageKey]);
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
      "workPoolDispatch" | "t3ThreadBinding" | "scratchpadItem" | "run" | "spaceMember" | "bot"
    >,
    run: WorkPoolRun,
    bindingId?: string,
  ) {
    const role = await eligibleRoleBot(store, run);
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

  async function ensureDispatchForItem(
    tx: Prisma.TransactionClient,
    roleBot: { botId: string; botName: string; userId: string },
    item: WorkPoolItem,
  ): Promise<WorkPoolDispatch | null> {
    const existing = await prisma.workPoolDispatch.findUnique({
      where: { poolId_itemId: { poolId, itemId: item.id } },
    });
    if (
      existing &&
      existing.botId === roleBot.botId &&
      sameStage(existing, item) &&
      (existing.spaceId ?? config.spaceId) === config.spaceId &&
      (existing.userId ?? roleBot.userId) === roleBot.userId
    ) {
      return existing;
    }
    if (existing?.pendingWrite) {
      if (sameStage(existing, item)) return null;
      const source =
        existing.spaceId === null && existing.runId
          ? await tx.run.findUnique({ where: { id: existing.runId }, select: { spaceId: true } })
          : undefined;
      const legacyBot =
        existing.spaceId === null && !source
          ? (await loadEligibleBots(tx)).get(existing.botName)
          : undefined;
      const spaceId =
        existing.spaceId ??
        source?.spaceId ??
        (legacyBot?.id === existing.botId ? legacyBot.thread.spaceId : null);
      if (spaceId !== config.spaceId) return null;
      await prisma.$transaction((store) => retireMovedWrite(store, existing, item));
    }
    if (existing?.holdingId) {
      await closeHoldingInTransaction(
        tx,
        existing.holdingId,
        existing.botId,
        `done: work pool item moved or reassigned to ${roleBot.botName}`,
      );
    }
    const data = {
      revision: revision(item),
      stage: item.stage,
      stageVersion: item.stageVersion,
      botId: roleBot.botId,
      botName: roleBot.botName,
      spaceId: config.spaceId,
      userId: roleBot.userId,
      redispatches: 0,
      progressed: false,
      claimed: item.owner === roleBot.botName,
      noticed: false,
      pendingWrite: Prisma.DbNull,
      reopenId: item.reopenId,
      runId: null,
      holdingId: null,
    };
    // Write via outer prisma so effects.step() (which commits pendingWrite on outer prisma)
    // never deadlocks against an uncommitted tx row lock on work_pool_dispatches.
    return prisma.workPoolDispatch.upsert({
      where: { poolId_itemId: { poolId, itemId: item.id } },
      create: { poolId, itemId: item.id, ...data },
      update: data,
    });
  }

  function isHumanStage(stage: string): boolean {
    return stage === config.stages.decision || stage === config.stages.acceptance;
  }

  function isOwnedHumanStagePlacement(
    entry: WorkPoolDispatch | null | undefined,
    item: WorkPoolItem | null,
    actor: { botId: string; botName: string; userId: string },
  ): boolean {
    return Boolean(
      entry &&
        item &&
        isHumanStage(item.stage) &&
        sameStage(entry, item) &&
        entry.botId === actor.botId &&
        entry.botName === actor.botName &&
        (entry.spaceId ?? config.spaceId) === config.spaceId &&
        (entry.userId ?? actor.userId) === actor.userId,
    );
  }

  function assignedStage(entry: WorkPoolDispatch, item: WorkPoolItem | null): item is WorkPoolItem {
    if (!item || !sameStage(entry, item)) return false;
    const stage = route(item);
    if (stage && config.bots[stage] === entry.botName) return true;
    return isHumanStage(item.stage);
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
    hooks?: WorkPoolToolHooks,
  ) {
    let outcome = "error";
    try {
      const result = await locked(TOOL_MS, stopping, async (tx, signal) => {
        const message = await messageAssignment(tx, run);
        if (name === "work_pool_list") {
          if (message) {
            return { error: "This Bot request can only comment on its work pool item" };
          }
          const role = await eligibleRoleBot(tx, run);
          if (!role) return { error: await explainIneligibleRoleBot(tx, run) };
          if (await isSupersededT3Wake(tx, run, role.current, bindingId)) {
            return {
              error: "This T3 wake was superseded by a newer update for the same work pool item.",
            };
          }
          const scope = args.scope === "all" ? "all" : "my_stage";
          const allItems = await provider.list(signal);
          const dispatches = allItems.length
            ? await tx.workPoolDispatch.findMany({
                where: { poolId, itemId: { in: allItems.map(({ id }) => id) } },
              })
            : [];
          const dispatchByItem = new Map(dispatches.map((row) => [row.itemId, row]));
          const actor = { botId: run.botId, botName: role.botName, userId: run.userId };
          const visible =
            scope === "all"
              ? allItems
              : allItems.filter((candidate) => {
                  const routed = route(candidate);
                  return (
                    (routed !== undefined && config.bots[routed] === role.botName) ||
                    candidate.owner === role.botName ||
                    isOwnedHumanStagePlacement(dispatchByItem.get(candidate.id), candidate, actor)
                  );
                });
          return {
            stages: botStagesFor(role.botName),
            items: visible.map((candidate) => {
              const row = dispatchByItem.get(candidate.id);
              return {
                itemId: candidate.id,
                title: candidate.title.slice(0, 512),
                url: candidate.url,
                stage: candidate.stage,
                owner: candidate.owner,
                ownedByMe: candidate.owner === role.botName,
                pendingHandoffRetry: false,
                ...(blocksWorkPoolWrite(row, candidate) ? { needsVerification: true } : {}),
              };
            }),
          };
        }

        const explicitItemId = typeof args.itemId === "string" ? args.itemId.trim() : "";
        let entry: WorkPoolDispatch | undefined;
        let item: WorkPoolItem | null = null;
        let usedExplicitUnbound = false;

        if (message) {
          if (name !== "work_pool_comment") {
            return { error: "This Bot request can only comment on its work pool item" };
          }
          if (explicitItemId && explicitItemId !== message.entry.itemId) {
            return { error: "This Bot request can only comment on its work pool item" };
          }
          entry = message.entry;
          item = await provider.read(entry.itemId, signal);
        } else {
          const role = await eligibleRoleBot(tx, run);
          if (!role) return { error: await explainIneligibleRoleBot(tx, run) };
          if (await isSupersededT3Wake(tx, run, role.current, bindingId)) {
            return {
              error: "This T3 wake was superseded by a newer update for the same work pool item.",
            };
          }
          const boundEntry = await assignment(tx, run, bindingId);
          if (!explicitItemId) {
            if (!boundEntry) {
              return { error: "Provide itemId from work_pool_list to choose a work pool item." };
            }
            entry = boundEntry;
            item = await provider.read(entry.itemId, signal);
          } else {
            item = await provider.read(explicitItemId, signal);
            const routed = item && route(item);
            const allowedForRole = Boolean(item && routed && config.bots[routed] === role.botName);
            if (boundEntry && boundEntry.itemId === explicitItemId) {
              entry = boundEntry;
            } else {
              const existing = await tx.workPoolDispatch.findUnique({
                where: { poolId_itemId: { poolId, itemId: explicitItemId } },
              });
              const source = role.current.workPoolSourceRunId;
              if (
                name !== "work_pool_read" &&
                (existing?.retiredWriteRunIds.includes(run.id) ||
                  (source && existing?.retiredWriteRunIds.includes(source)) ||
                  (existing?.pendingWrite &&
                    item &&
                    !sameStage(existing, item) &&
                    (existing.runId === run.id ||
                      (source && existing.runId === source) ||
                      parsePendingWorkPoolWrite(existing.pendingWrite)?.runId === run.id)))
              )
                return { error: "This run's work pool assignment ended when the item moved." };
              const existingMatchesRole = Boolean(
                existing &&
                  existing.botId === run.botId &&
                  (existing.spaceId ?? config.spaceId) === config.spaceId &&
                  (existing.userId ?? run.userId) === run.userId,
              );
              const placedHumanStage = isOwnedHumanStagePlacement(existing, item, {
                botId: run.botId,
                botName: role.botName,
                userId: run.userId,
              });
              if (
                name === "work_pool_read" &&
                item &&
                (existingMatchesRole || allowedForRole) &&
                blocksWorkPoolWrite(existing, item)
              ) {
                return { ...facts(item), moveTargets: [], status: "needs_verification" };
              }
              if (!item || (!allowedForRole && !placedHumanStage)) {
                return { error: stageMismatchError(item, role.botName) };
              }
              if (name === "work_pool_read") {
                return { ...facts(item), moveTargets: await moveTargets(item.stage, signal) };
              }
              if (placedHumanStage && existing) {
                entry = existing;
                usedExplicitUnbound = true;
              } else {
                if (item.owner && item.owner !== role.botName)
                  return { error: "The work pool item already has an owner" };
                const ensured = await ensureDispatchForItem(
                  tx,
                  { botId: run.botId, botName: role.botName, userId: run.userId },
                  item,
                );
                if (!ensured) {
                  return NEEDS_VERIFICATION;
                }
                entry = ensured;
                usedExplicitUnbound = true;
              }
            }
          }
        }

        if (!entry) return { error: "This run has no current work pool assignment" };
        if (!assignedStage(entry, item)) return { error: stageMismatchError(item, entry.botName) };
        const resumed = savedHandoff(entry);
        if (name === "work_pool_read") {
          if (blocksWorkPoolWrite(entry, item))
            return { ...facts(item), moveTargets: [], status: "needs_verification" };
          return { ...facts(item), moveTargets: await moveTargets(item.stage, signal) };
        }
        if (entry.retiredWriteRunIds.includes(run.id))
          return { error: "This run's work pool assignment ended when the item moved." };
        if (
          entry.pendingWrite &&
          (!resumed || resumed.runId !== run.id || name !== "work_pool_move")
        )
          return NEEDS_VERIFICATION;
        if (item.owner && item.owner !== entry.botName)
          return { error: "The work pool item already has an owner" };
        const stillCurrent = async () => {
          if (message) {
            return (await messageAssignment(tx, run))?.entry?.runId === entry.runId;
          }
          if (usedExplicitUnbound) {
            const currentRole = await eligibleRoleBot(tx, run);
            if (!currentRole || (await isSupersededT3Wake(tx, run, currentRole.current, bindingId)))
              return false;
            const currentRow = await tx.workPoolDispatch.findUnique({
              where: { poolId_itemId: { poolId, itemId: entry.itemId } },
              select: { botId: true, stage: true, stageVersion: true, runId: true },
            });
            return Boolean(
              currentRow &&
                currentRow.botId === entry.botId &&
                currentRow.stage === entry.stage &&
                currentRow.stageVersion === entry.stageVersion &&
                currentRow.runId === entry.runId,
            );
          }
          return (await assignment(tx, run, bindingId))?.runId === entry.runId;
        };
        const effects = writes(entry, signal);
        const reportFailure = async (failure: WorkPoolWriteFailure) => {
          if (failure.status !== "retry_exhausted") return failure;
          const candidate = (await loadEligibleBots(tx)).get(entry.botName);
          const ownerUserId = entry.userId ?? (entry.botId === run.botId ? run.userId : null);
          const bot =
            candidate?.id === entry.botId && candidate.userId === ownerUserId
              ? candidate
              : undefined;
          const notice = await pendingWriteOutcome(tx, entry, item, bot, failure.error);
          if (!notice)
            logger.warn("Work pool write retry budget exhausted", {
              poolId,
              itemId: item.id,
              "run.id": run.id,
              tool: name,
              audience: "administrator",
            });
          return { ...failure, notice };
        };
        if (name === "work_pool_claim") {
          if (!item.owner) {
            const claim = await effects.step(
              {
                step: "claim",
                key: digest([poolId, item.id, entry.stageVersion, "claim"]),
                runId: run.id,
                target: null,
              },
              item,
              (guard) => provider.setOwner(item.id, entry.botName, guard, signal),
              stillCurrent,
            );
            if (!claim) return NEEDS_VERIFICATION;
            if ("error" in claim) return reportFailure(claim);
          }
          const rawUpdate = typeof args.update === "string" ? args.update.trim().slice(0, 500) : "";
          let claimNotice: { threadId: string; seq: number } | undefined;
          if (rawUpdate) {
            const link = workPoolItemLink(item.url);
            const claimText =
              link && !rawUpdate.includes(link) ? `${rawUpdate} ${link}` : rawUpdate;
            const nonce = `work-pool-claim:${entry.itemId}:${entry.stageVersion}:${run.id}`;
            const existing = await tx.message.findFirst({
              where: { threadId: run.threadId, clientNonce: nonce },
              select: { id: true },
            });
            if (!existing) {
              const blocks = [{ kind: "text" as const, text: claimText }];
              const created = await createThreadMessageInTransaction(tx, {
                threadId: run.threadId,
                botId: run.botId,
                role: "bot",
                blocks,
                runId: run.id,
                clientNonce: nonce,
                markUnread: false,
              });
              const event = await appendEventInTransaction(tx, {
                spaceId: run.spaceId,
                threadId: run.threadId,
                botId: run.botId,
                runId: run.id,
                type: "thread.message.created",
                payload: {
                  messageId: created.id,
                  messageSeq: created.seq,
                  role: "bot",
                  blocks,
                },
              });
              claimNotice = { threadId: event.threadId, seq: event.seq };
            }
          }
          return { owner: entry.botName, ...(claimNotice ? { notice: claimNotice } : {}) };
        }
        if (!item.owner && !message && resumed?.step !== "clear_owner" && !isHumanStage(item.stage))
          return { error: "Claim this work pool item first" };
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (
          !body ||
          body.length > 4000 ||
          body.includes("<!-- work-pool-comment:") ||
          body.includes("<!-- /work-pool-comment")
        )
          return { error: "Provide a work pool comment of 1 to 4000 characters" };
        const pullRequest = name === "work_pool_comment" ? args.pullRequest : undefined;
        if (pullRequest !== undefined) {
          if (typeof pullRequest !== "string" && typeof pullRequest !== "number")
            return { error: "Provide a GitHub pull request URL or a positive pull request number" };
          if (message) return { error: "This Bot request can only comment on its work pool item" };
        }
        const target =
          name === "work_pool_move" && typeof args.stage === "string" ? args.stage : null;
        if (name === "work_pool_move") {
          const targets = await moveTargets(item.stage, signal);
          if (!target || !targets.includes(target))
            return {
              error:
                target === item.stage
                  ? `Item ${item.id} is already in stage "${item.stage}". Choose a different target stage.`
                  : "Choose an available work pool stage",
              stages: targets,
            };
        }
        // Keep the marker identity compatible with comments posted before recovery was added.
        const author = message ? run.botId : entry.botId;
        const key =
          pullRequest === undefined
            ? digest([item.id, entry.stageVersion, author, body])
            : digest([item.id, entry.stageVersion, author, body, "pull_request"]);
        if (
          resumed &&
          (resumed.key !== key ||
            resumed.target !== target ||
            !matchesWorkPoolPlacement(resumed.ready, item))
        )
          return NEEDS_VERIFICATION;
        const rootRun = {
          id: entry.runId ?? "",
          spaceId: run.spaceId,
          userId: run.userId,
          threadId: run.threadId,
          botId: run.botId,
        };
        const apply = async () => {
          let posted: { url: string } | undefined;
          const onPullRequest = pullRequest === undefined ? {} : { pullRequest };
          const summary = target ? { handoffSummary: body.slice(0, CLOSE_SUMMARY_MAX) } : {};
          const commented =
            resumed || (pullRequest === undefined && (await effects.hasComment(key)))
              ? item
              : await effects.step(
                  { step: "comment", key, target, runId: run.id, ...onPullRequest, ...summary },
                  item,
                  async (guard) => {
                    posted = await provider.comment(
                      item.id,
                      { author: message?.author ?? entry.botName, body, key, ...onPullRequest },
                      guard,
                      signal,
                    );
                    return undefined;
                  },
                  stillCurrent,
                );
          if (!commented) return NEEDS_VERIFICATION;
          if ("error" in commented) return reportFailure(commented);
          if (!target) {
            if (!message && entry.runId)
              await tx.run.updateMany({
                where: { ...rootRun, workPoolResult: null },
                data: { workPoolResult: "commented" },
              });
            return { commented: true, ...(posted && { url: posted.url }) };
          }
          const cleared =
            resumed?.step === "clear_owner" || commented.owner === null
              ? commented
              : await effects.step(
                  { step: "clear_owner", key, target, runId: run.id, ...summary },
                  commented,
                  (guard) => provider.setOwner(item.id, null, guard, signal),
                  stillCurrent,
                );
          if (!cleared) return NEEDS_VERIFICATION;
          if ("error" in cleared) return reportFailure(cleared);
          const moved = await effects.step(
            { step: "stage", key, target, runId: run.id, ...summary },
            cleared,
            (guard) => provider.setStage(item.id, target, guard, signal),
            stillCurrent,
          );
          if (!moved) return NEEDS_VERIFICATION;
          if ("error" in moved) return reportFailure(moved);
          const completed = await completeConfirmedHandoffInTransaction(tx, {
            entry,
            movedItem: moved,
            target,
            summary: body,
            sourceStage: item.stage,
            sourceUserId: run.userId,
            sourceThreadId: run.threadId,
          });
          return {
            stage: target,
            owner: null,
            ...(completed.holdingClosed ? { holdingClosed: true } : {}),
            ...(completed.ownerNotice ? { ownerNotice: completed.ownerNotice } : {}),
          };
        };
        return apply();
      });
      if (!result) {
        outcome = "busy";
        return { error: "The work pool is busy. Try again shortly", status: "busy" };
      }
      outcome =
        "status" in result ? String(result.status) : "error" in result ? "rejected" : "confirmed";
      const { notice, ownerNotice, ...response } = result as typeof result & {
        notice?: { threadId: string; seq: number };
        ownerNotice?: WorkPoolOwnerNotice;
      };
      if (notice) {
        await deps.events.notify(notice.threadId, notice.seq).catch(() => undefined);
      }
      if (ownerNotice) {
        if (
          hooks?.onHumanStageMove &&
          (ownerNotice.kind === "ready" || ownerNotice.kind === "decide")
        ) {
          hooks.onHumanStageMove(ownerNotice);
        } else {
          await deliverOwnerNotification(ownerNotice);
        }
      }
      return response;
    } catch (error) {
      outcome = stopping?.aborted ? "cancelled" : diagnostic(error);
      if (error instanceof WorkPoolRequestError && error.rejected)
        return describeWorkPoolWriteFailure(error);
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
  let scanTask: Promise<void> | undefined;
  const stopping = new AbortController();
  return {
    tick,
    scanStages,
    tool,
    async hasStageUpdatesForBot(botId: string, spaceId: string): Promise<boolean> {
      if (spaceId !== config.spaceId) return false;
      const bot = await runAsSystem("check bot board scope updates", () =>
        prisma.bot.findFirst({
          where: { id: botId, spaceId: config.spaceId, archivedAt: null },
          select: { name: true },
        }),
      );
      if (!bot || !botNames.has(bot.name)) return false;
      const items = await provider.list(AbortSignal.timeout(POLL_MS)).catch(() => []);
      return items.some((item) => {
        const routed = route(item);
        return item.owner === null && routed !== undefined && config.bots[routed] === bot.name;
      });
    },
    deliverOwnerFallback: deliverOwnerNotification,
    async linkHolding(
      run: WorkPoolRun,
      itemId: string,
      holdingId: string,
      abortSignal?: AbortSignal,
    ): Promise<boolean> {
      const trimmedItemId = itemId.trim();
      if (!trimmedItemId) return false;
      const linked = await locked(POLL_MS, abortSignal, async (tx, signal) => {
        const role = await eligibleRoleBot(tx, run);
        if (!role) return false;
        const holding = await tx.scratchpadItem.findFirst({
          where: {
            id: holdingId,
            spaceId: run.spaceId,
            botId: run.botId,
            userId: run.userId,
          },
          select: { id: true },
        });
        if (!holding) return false;
        const existing = await tx.workPoolDispatch.findUnique({
          where: { poolId_itemId: { poolId, itemId: trimmedItemId } },
        });
        if (
          existing &&
          existing.botId === run.botId &&
          (existing.spaceId ?? config.spaceId) === config.spaceId &&
          (existing.userId ?? run.userId) === run.userId
        ) {
          await tx.workPoolDispatch.update({
            where: { poolId_itemId: { poolId, itemId: trimmedItemId } },
            data: { holdingId },
          });
          return true;
        }
        const liveItem = await provider.read(trimmedItemId, signal);
        const routed = liveItem && route(liveItem);
        if (!liveItem || !routed || config.bots[routed] !== role.botName) return false;
        const ensured = await ensureDispatchForItem(
          tx,
          { botId: run.botId, botName: role.botName, userId: run.userId },
          liveItem,
        );
        if (!ensured) return false;
        await tx.workPoolDispatch.update({
          where: { poolId_itemId: { poolId, itemId: trimmedItemId } },
          data: { holdingId },
        });
        return true;
      });
      return Boolean(linked);
    },
    /** The dispatch a T3 wake still acts for, checked again right before an executor call. */
    continuationRunId(run: WorkPoolRun, bindingId: string) {
      return runAsSystem("read the work pool assignment linked to a T3 wake", async () => {
        const entry = await assignment(prisma, run, bindingId);
        return entry?.runId ?? undefined;
      });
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
    async describeAssignment(run: WorkPoolRun, bindingId?: string, _stopping?: AbortSignal) {
      if (run.spaceId !== config.spaceId) return undefined;
      try {
        return await runAsSystem("read the current work pool role capability", async () => {
          const [bot, current] = await Promise.all([
            prisma.bot.findFirst({
              where: { id: run.botId, spaceId: config.spaceId, archivedAt: null },
              select: { name: true },
            }),
            prisma.run.findFirst({
              where: {
                id: run.id,
                spaceId: config.spaceId,
                botId: run.botId,
                threadId: run.threadId,
              },
              select: {
                trigger: true,
                workPoolMessageRootId: true,
                thread: { select: { externalConversationId: true } },
                sourceMessage: { select: { blocks: true } },
              },
            }),
          ]);
          if (!bot || !botNames.has(bot.name)) return undefined;
          if (current?.workPoolMessageRootId) return undefined;
          if (
            current?.thread.externalConversationId ||
            (current &&
              isMessagingChannelRun(
                current.trigger,
                current.sourceMessage?.blocks as MessageBlock[] | undefined,
              ))
          ) {
            return undefined;
          }
          const role = await eligibleRoleBot(prisma, run);
          const entry =
            role && !(await isSupersededT3Wake(prisma, run, role.current, bindingId))
              ? await assignment(prisma, run, bindingId)
              : undefined;
          return {
            ...(entry?.runId ? { runId: entry.runId } : {}),
            moveTargets: Object.values(config.stages),
          };
        });
      } catch (error) {
        logger.warn("Work pool tool discovery failed", {
          "run.id": run.id,
          outcome: diagnostic(error),
        });
        return undefined;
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
      scanTask ??= (async () => {
        const intervalMs = config.scanIntervalMinutes * 60_000;
        while (!stopping.signal.aborted) {
          const started = Date.now();
          try {
            await scanStages(stopping.signal);
          } catch (error) {
            if (!stopping.signal.aborted)
              logger.warn("Work pool stage scan failed", { outcome: diagnostic(error) });
          }
          await sleep(Math.max(1, intervalMs - (Date.now() - started)), undefined, {
            signal: stopping.signal,
          }).catch(() => undefined);
        }
      })();
    },
    async stop() {
      stopping.abort();
      await Promise.all([task, scanTask]);
    },
  };
}

export type WorkPool = ReturnType<typeof createWorkPool>;
