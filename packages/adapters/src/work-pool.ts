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
  lockWorkPoolAssignment,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
  workPoolDecisionCanBeAnswered,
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
  isNotifyOwnerKind,
  mapNotifyOwnerKind,
  NOTIFY_OWNER_PUSH_NONCE_PREFIX,
  NOTIFY_OWNER_TEXT_MAX,
  notifyOwnerFromTool,
  ownerNoticeBlock,
} from "./notify-owner.js";
import { readHoldingBudgetConfig } from "./standing-precheck.js";
import { t3WakeBindingId, t3WakeNonce } from "./t3-thread-wake.js";
import {
  createOutboxWakeRun,
  NO_WAKE_DELIVERY,
  WAKE_MAX_ATTEMPTS,
  wakeRetryDelayMs,
} from "./wake-outbox.js";
import type { WorkPoolCard } from "./work-pool-card.js";
import { legacyRoutineCard, parseWorkPoolCard } from "./work-pool-card.js";
import type { WorkPoolBotStage, WorkPoolConfig } from "./work-pool-config.js";
import { workPoolBotStages } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
  WORK_POOL_COMMENT_SUFFIX,
  WorkPoolCommentTargetInvalid,
  WorkPoolRequestError,
} from "./work-pool-provider.js";
import type { WorkPoolTool } from "./work-pool-tools.js";
import type { PendingWorkPoolWrite } from "./work-pool-writes.js";
import {
  confirmedOwnerClear,
  NEEDS_VERIFICATION,
  parsePendingWorkPoolWrite,
  pendingHandoffRetry,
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
  placementVersion?: string;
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
      itemId?: string;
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
      ...(input.itemId && { workPoolCard: { poolId, itemId: input.itemId } }),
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

  async function publishCardNotice(
    tx: Prisma.TransactionClient,
    item: Pick<WorkPoolItem, "id" | "stage" | "stageVersion" | "reopenId">,
    notice: WorkPoolOwnerNotice,
  ) {
    const kind =
      item.stage === config.stages.acceptance
        ? "ready"
        : item.stage === config.stages.decision
          ? "decide"
          : notice.kind;
    if (!(await reserveCardNotice(tx, item, notice, kind))) return;
    const blocks = [ownerNoticeBlock(kind, notice.text)];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: notice.threadId,
      botId: notice.botId,
      role: "bot",
      blocks,
      markUnread: true,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: notice.spaceId,
      threadId: notice.threadId,
      botId: notice.botId,
      type: "thread.message.created",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
    });
    return { kind, seq: event.seq, messageId: message.id };
  }

  async function reserveCardNotice(
    tx: Prisma.TransactionClient,
    item: Pick<WorkPoolItem, "id" | "stage" | "stageVersion" | "reopenId">,
    recipient: { spaceId: string; userId: string },
    purpose: string,
  ) {
    const receipt = await tx.workPoolNoticeReceipt.createMany({
      data: {
        spaceId: recipient.spaceId,
        userId: recipient.userId,
        poolId,
        itemId: item.id,
        version: digest([item.stage, item.stageVersion, item.reopenId, purpose]),
      },
      skipDuplicates: true,
    });
    return receipt.count === 1;
  }

  async function deliverCardNotice(
    notice: WorkPoolOwnerNotice & { itemId: string },
    run?: WorkPoolRun,
    bindingId?: string,
    stopping?: AbortSignal,
  ) {
    if (notice.spaceId !== config.spaceId) return { error: "Work pool item unavailable." };
    const committed = await locked(TOOL_MS, stopping, async (tx, signal) => {
      const item = await provider.read(notice.itemId, signal);
      if (!item?.stageVersion || item.stage === config.stages.done) return null;
      if (notice.placementVersion && item.stageVersion !== notice.placementVersion) return null;
      const entry = await tx.workPoolDispatch.findUnique({
        where: { poolId_itemId: { poolId, itemId: item.id } },
      });
      const bot = (await loadEligibleBots(tx)).get(notice.botName);
      if (
        !entry ||
        entry.botId !== notice.botId ||
        entry.spaceId !== notice.spaceId ||
        entry.userId !== notice.userId ||
        !assignedStage(entry, item) ||
        (item.owner && item.owner !== entry.botName) ||
        bot?.id !== notice.botId ||
        bot.thread.id !== notice.threadId ||
        bot.userId !== notice.userId
      )
        return null;
      if (run) {
        const role = await eligibleRoleBot(tx, run);
        if (!role || (await isSupersededT3Wake(tx, run, role.current, bindingId))) return null;
        const bound = await boundCard(tx, run, role.current, bindingId);
        if (bound && (bound.poolId !== poolId || bound.itemId !== item.id)) return null;
      }
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${notice.threadId} FOR UPDATE`;
      if (
        !(await lockWorkPoolAssignment(
          tx,
          {
            ...notice,
            poolId,
            stageVersion: item.stageVersion,
          },
          "notify_owner",
        ))
      )
        return null;
      return { result: await publishCardNotice(tx, item, notice) };
    });
    if (!committed) return { error: "This Bot cannot notify the owner for this work pool item." };
    if (!committed.result) return { ok: true, notified: false, deduplicated: true };
    const { kind, seq, messageId } = committed.result;
    // Commit the chat and receipt before requesting an external push. With no provider
    // idempotency contract, retrying a lost acknowledgement could deliver twice.
    const notified = await runAsSystem("deliver one work pool push", async () => {
      const bot = await prisma.bot.findFirst({
        where: {
          id: notice.botId,
          spaceId: notice.spaceId,
          userId: notice.userId,
          archivedAt: null,
        },
        select: { notifyOnFinish: true },
      });
      if (!bot?.notifyOnFinish || !deps.notifications) return false;
      await deps.notifications.send(
        {
          kind: mapNotifyOwnerKind(kind),
          title: notice.botName,
          body: notice.text,
          botId: notice.botId,
          threadId: notice.threadId,
        },
        {
          operationId: `work-pool-notify:${messageId}`,
          traceId: notice.botId,
          spaceId: notice.spaceId,
          userId: notice.userId,
          botId: notice.botId,
          signal: AbortSignal.timeout(POLL_MS),
        },
      );
      return true;
    }).catch(() => false);
    await deps.events.notify(notice.threadId, seq).catch(() => undefined);
    return { ok: true, notified };
  }

  async function deliverOwnerNotification(notice: WorkPoolOwnerNotice): Promise<void> {
    if (notice.itemId) {
      await deliverCardNotice({ ...notice, itemId: notice.itemId }).catch((error) => {
        logger.warn("Work pool owner notification delivery failed", error);
      });
      return;
    }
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
            placementVersion: movedItem.stageVersion,
            dedupeId: `${entry.itemId}:${movedItem.stageVersion}:${destination}`,
          },
        };
      }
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
      stageVersion: item.stageVersion,
      owner: item.owner,
      comments: item.comments.map((comment) => ({
        author: comment.author,
        at: comment.at || null,
        body: comment.body.replace(WORK_POOL_COMMENT_SUFFIX, "").slice(0, 3000),
      })),
      checkoutDirectory: checkoutFor(item),
    };
  }

  function completedCardRead(item: WorkPoolItem, card: WorkPoolCard | undefined) {
    if (
      card?.itemId === item.id &&
      card.observation &&
      card.observation.stageVersion === item.stageVersion &&
      card.observation.reopenId === item.reopenId &&
      Date.parse(card.observation.until) > currentNow().getTime()
    ) {
      return { ...facts(item), moveTargets: [] };
    }
    return { itemId: item.id, stage: item.stage, stageVersion: item.stageVersion, moveTargets: [] };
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
      const activeRunItems = new Set<string>();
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
        const hasPendingRetry = Boolean(
          entry &&
            matchesScope(entry) &&
            !(item.reopenId && item.reopenId !== entry.reopenId) &&
            pendingHandoffRetry(entry),
        );
        if (hasActiveRunOrT3) {
          activeRunItems.add(item.id);
        }
        if (hasActiveRunOrT3 || hasLiveHoldingWait) {
          active.add(item.id);
          reserve(item.id, entry!.botName);
        } else if (hasPendingRetry) {
          reserve(item.id, entry!.botName);
        }
        if (item.owner && holds.get(item.id) !== item.owner) {
          reserve(item.id, item.owner);
        }
      }

      const queued: QueuedWorkPoolDispatch[] = [];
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
        if (item.stage === config.stages.done && !entry?.pendingWrite) {
          if (entry?.holdingId) {
            await closeHoldingInTransaction(
              tx,
              entry.holdingId,
              entry.botId,
              "done: work pool item completed",
            );
          }
          continue;
        }
        if (entry?.pendingWrite && !(item.reopenId && item.reopenId !== entry.reopenId)) {
          const retryPending = pendingHandoffRetry(entry);
          if (retryPending) {
            if (activeRunItems.has(item.id)) continue;
            const dueAt = retryPending.nextRetryAt ? new Date(retryPending.nextRetryAt) : null;
            if (dueAt && dueAt.getTime() > now.getTime()) continue;

            const escalateConflict = async (detail: string, latestWrite: PendingWorkPoolWrite) => {
              await tx.workPoolDispatch.update({
                where: { poolId_itemId: { poolId, itemId: item.id } },
                data: {
                  pendingWrite: { ...latestWrite, conflict: true },
                  manualReviewRevision: entry.revision,
                },
              });
              await markHoldingAttentionInTransaction(tx, entry.holdingId, entry.botId, now);
              const recipient = noticeRecipient(entry);
              if (recipient) {
                notices.push(await recordNotice(tx, recipient, `${detail}\n${item.url}`));
                ownerNotices.push({
                  kind: "stuck",
                  text: `${item.title}: ${detail}`.slice(0, NOTIFY_OWNER_TEXT_MAX),
                  spaceId: recipient.spaceId,
                  userId: recipient.userId,
                  botId: recipient.botId,
                  botName: recipient.botName,
                  threadId: recipient.threadId,
                  holdingId: entry.holdingId ?? undefined,
                  dedupeId: `handoff-conflict:${entry.itemId}:${entry.revision}`,
                });
              }
            };

            const recordRetryFailure = async (latestWrite: PendingWorkPoolWrite) => {
              const nextAttempts = (retryPending.retryAttempts ?? 1) + 1;
              if (nextAttempts >= WAKE_MAX_ATTEMPTS) {
                await tx.workPoolDispatch.update({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  data: {
                    pendingWrite: {
                      ...latestWrite,
                      handoffSummary: retryPending.handoffSummary,
                      retryAttempts: nextAttempts,
                      nextRetryAt: undefined,
                      retryExhausted: true,
                    },
                  },
                });
                await markHoldingAttentionInTransaction(tx, entry.holdingId, entry.botId, now);
                const recipient = noticeRecipient(entry);
                const text =
                  "Work pool handoff failed after repeated retries. Check the comment, owner and stage on the board before continuing.";
                if (recipient) {
                  notices.push(await recordNotice(tx, recipient, `${text}\n${item.url}`));
                  ownerNotices.push({
                    kind: "stuck",
                    text: `${item.title}: handoff to ${retryPending.target} failed after ${WAKE_MAX_ATTEMPTS} attempts.`
                      .trim()
                      .slice(0, NOTIFY_OWNER_TEXT_MAX),
                    spaceId: recipient.spaceId,
                    userId: recipient.userId,
                    botId: recipient.botId,
                    botName: recipient.botName,
                    threadId: recipient.threadId,
                    holdingId: entry.holdingId ?? undefined,
                    dedupeId: `handoff-exhausted:${entry.itemId}:${entry.revision}`,
                  });
                }
              } else {
                const nextRetryAt = new Date(
                  now.getTime() + wakeRetryDelayMs(nextAttempts),
                ).toISOString();
                await tx.workPoolDispatch.update({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  data: {
                    pendingWrite: {
                      ...latestWrite,
                      handoffSummary: retryPending.handoffSummary,
                      retryAttempts: nextAttempts,
                      nextRetryAt,
                    },
                  },
                });
              }
            };

            if (!sameWorkPoolStage(entry, item)) {
              const reconciled = await writes(entry, signal).reconcile();
              if (reconciled === true) {
                const movedItem =
                  (await provider.read(entry.itemId, signal).catch(() => null)) ?? item;
                const completed = await completeConfirmedHandoffInTransaction(tx, {
                  entry,
                  movedItem,
                  target: retryPending.target!,
                  summary: retryPending.handoffSummary ?? "",
                  sourceStage: entry.stage,
                });
                if (completed.ownerNotice) ownerNotices.push(completed.ownerNotice);
              } else if (item.stage !== retryPending.target) {
                await escalateConflict(
                  "Work pool placement requires manual review. Check the owner and stage on the board.",
                  retryPending,
                );
              } else {
                logger.warn("Work pool write needs verification", { "run.id": entry.runId });
                await recordRetryFailure(retryPending);
              }
              continue;
            }

            const ownerAlreadyCleared =
              retryPending.step === "stage" ||
              Boolean(confirmedOwnerClear(entry)) ||
              (retryPending.step === "clear_owner" && retryPending.receipt?.owner === null);
            if (item.owner !== null && ownerAlreadyCleared) {
              await escalateConflict(
                "Work pool placement requires manual review. Check the owner and stage on the board.",
                retryPending,
              );
              continue;
            }
            if (item.owner !== null && item.owner !== entry.botName) {
              await escalateConflict(
                "Work pool placement requires manual review. Check the owner and stage on the board.",
                retryPending,
              );
              continue;
            }

            let ownerClearVerified =
              retryPending.step === "stage" ||
              Boolean(confirmedOwnerClear(entry)) ||
              (isHumanStage(entry.stage) &&
                retryPending.step === "comment" &&
                retryPending.ready?.owner === null);
            if (
              item.owner === null &&
              !ownerClearVerified &&
              retryPending.step === "clear_owner" &&
              retryPending.receipt
            ) {
              if (!matchesWorkPoolPlacement(retryPending.receipt, item)) {
                await escalateConflict(
                  "Work pool placement requires manual review. Check the owner and stage on the board.",
                  retryPending,
                );
                continue;
              }
              const markerPresent = await provider
                .hasComment(entry.itemId, retryPending.key, signal)
                .catch(() => null);
              if (markerPresent === false) {
                await escalateConflict(
                  "The handoff comment is missing. Check the comment, owner and stage before continuing.",
                  retryPending,
                );
                continue;
              }
              if (markerPresent === null) {
                await recordRetryFailure(retryPending);
                continue;
              }
              ownerClearVerified = true;
            }
            if (item.owner === null && !ownerClearVerified) {
              if (retryPending.step === "comment") {
                await escalateConflict(
                  "Work pool placement requires manual review. Check the owner and stage on the board.",
                  retryPending,
                );
                continue;
              }
              logger.warn("Work pool write needs verification", { "run.id": entry.runId });
              await recordRetryFailure(retryPending);
              continue;
            }

            const effects = writes(entry, signal);
            const stillSameStage = async (latest: WorkPoolItem) => sameWorkPoolStage(entry, latest);
            let stageInput: WorkPoolItem = item;
            if (item.owner === entry.botName) {
              const cleared = await effects.step(
                {
                  step: "clear_owner",
                  key: retryPending.key,
                  target: retryPending.target,
                  runId: retryPending.runId,
                },
                item,
                (guard) => provider.setOwner(item.id, null, guard, signal),
                stillSameStage,
              );
              if (cleared === "conflict" || cleared === "manual" || cleared === "comment_missing") {
                await escalateConflict(
                  cleared === "comment_missing"
                    ? "The handoff comment is missing. Check the comment, owner and stage before continuing."
                    : "Work pool placement requires manual review. Check the owner and stage on the board.",
                  retryPending,
                );
                continue;
              }
              if (!cleared || typeof cleared === "string") {
                const latestRow = await tx.workPoolDispatch.findUnique({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  select: { pendingWrite: true },
                });
                const latestWrite =
                  parsePendingWorkPoolWrite(latestRow?.pendingWrite) ?? retryPending;
                await recordRetryFailure(latestWrite);
                continue;
              }
              stageInput = cleared;
            }

            const moved = await effects.step(
              {
                step: "stage",
                key: retryPending.key,
                target: retryPending.target,
                runId: retryPending.runId,
              },
              stageInput,
              (guard) => provider.setStage(item.id, retryPending.target!, guard, signal),
              stillSameStage,
            );
            if (moved === "conflict" || moved === "manual" || moved === "comment_missing") {
              await escalateConflict(
                moved === "comment_missing"
                  ? "The handoff comment is missing. Check the comment, owner and stage before continuing."
                  : "Work pool placement requires manual review. Check the owner and stage on the board.",
                retryPending,
              );
              continue;
            }
            if (!moved || typeof moved === "string") {
              const latestRow = await tx.workPoolDispatch.findUnique({
                where: { poolId_itemId: { poolId, itemId: item.id } },
                select: { pendingWrite: true },
              });
              const latestWrite =
                parsePendingWorkPoolWrite(latestRow?.pendingWrite) ?? retryPending;
              await recordRetryFailure(latestWrite);
              continue;
            }

            const completed = await completeConfirmedHandoffInTransaction(tx, {
              entry,
              movedItem: moved,
              target: retryPending.target!,
              summary: retryPending.handoffSummary ?? "",
              sourceStage: entry.stage,
            });
            if (completed.ownerNotice) ownerNotices.push(completed.ownerNotice);
            continue;
          }

          const cleared = confirmedOwnerClear(entry);
          if (cleared && !active.has(item.id)) {
            if (!cleared.partialHandoffNoticed) {
              const recipient = noticeRecipient(entry);
              await markHoldingAttentionInTransaction(tx, entry.holdingId, entry.botId, now);
              if (recipient) {
                await tx.workPoolDispatch.update({
                  where: { poolId_itemId: { poolId, itemId: item.id } },
                  data: { pendingWrite: { ...cleared, partialHandoffNoticed: true } },
                });
                const text =
                  "Work pool handoff requires manual review. The owner field was cleared and verified. The stage change was not sent. Check the comment, owner and stage on the board before continuing.";
                notices.push(await recordNotice(tx, recipient, `${text}\n${item.url}`));
                ownerNotices.push({
                  kind: "stuck",
                  text: `${item.title}: handoff requires manual review.`
                    .trim()
                    .slice(0, NOTIFY_OWNER_TEXT_MAX),
                  spaceId: recipient.spaceId,
                  userId: recipient.userId,
                  botId: recipient.botId,
                  botName: recipient.botName,
                  threadId: recipient.threadId,
                  holdingId: entry.holdingId ?? undefined,
                  dedupeId: `partial-handoff:${entry.itemId}:${entry.revision}`,
                });
              } else {
                logger.warn("Work pool handoff has no verified notice recipient", {
                  "run.id": entry.runId,
                });
              }
            }
            continue;
          }
          const pendingBeforeReconcile = parsePendingWorkPoolWrite(entry.pendingWrite);
          const reconciled = await writes(entry, signal).reconcile();
          if (reconciled === true) {
            if (pendingBeforeReconcile?.step === "stage" && pendingBeforeReconcile.target) {
              const movedItem =
                (await provider.read(entry.itemId, signal).catch(() => null)) ?? item;
              const completed = await completeConfirmedHandoffInTransaction(tx, {
                entry,
                movedItem,
                target: pendingBeforeReconcile.target,
                summary: pendingBeforeReconcile.handoffSummary ?? "",
                sourceStage: entry.stage,
              });
              if (completed.ownerNotice) ownerNotices.push(completed.ownerNotice);
            }
          } else if (reconciled === "notice_fallback") {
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
            itemId: item.id,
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
          itemId: item.id,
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

      const items = await provider.list(signal);
      const dispatches = items.length
        ? await tx.workPoolDispatch.findMany({
            where: { poolId, itemId: { in: items.map(({ id }) => id) } },
            include: {
              run: {
                select: {
                  status: true,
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
          if (entry?.pendingWrite) continue;
          const holding = entry?.holdingId ? holdingById.get(entry.holdingId) : undefined;
          const hasLiveWait = Boolean(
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
          ...(signals.length === 1 && { itemId: signals[0]!.item.id }),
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
        workPoolCard: true,
        holdingId: true,
        createdAt: true,
        bot: { select: { name: true } },
        thread: { select: { externalConversationId: true } },
        sourceMessage: { select: { blocks: true, authorUserId: true, role: true } },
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
    if (!item) return "The work pool item has changed stages or is unavailable";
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
    const existing = await tx.workPoolDispatch.findUnique({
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
      return null;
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

  async function boundCard(
    tx: Prisma.TransactionClient,
    run: WorkPoolRun,
    current: { workPoolCard: unknown },
    bindingId?: string,
  ): Promise<WorkPoolCard | undefined> {
    const card = parseWorkPoolCard(current.workPoolCard);
    if (card) return card;
    const entry = await assignment(tx, run, bindingId);
    return entry && { poolId: entry.poolId, itemId: entry.itemId };
  }

  type CardActor = { botId: string; userId: string; spaceId: string; threadId: string | null };

  async function checkCardInTransaction(
    tx: Prisma.TransactionClient,
    signal: AbortSignal,
    card: WorkPoolCard,
    actor: CardActor,
  ): Promise<"open" | "stopped" | "unknown"> {
    if (card.poolId !== poolId || actor.spaceId !== config.spaceId) return "stopped";
    const observation = card.observation;
    if (observation && new Date(observation.until).getTime() <= currentNow().getTime()) {
      return "stopped";
    }
    const item = await provider.read(card.itemId, signal);
    if (!item || !stageByName.has(item.stage)) return "unknown";
    const bot = [...(await loadEligibleBots(tx)).values()].find(
      (bot) =>
        bot?.id === actor.botId && bot.userId === actor.userId && bot.thread.id === actor.threadId,
    );
    if (!bot) return "stopped";
    const entry = await tx.workPoolDispatch.findUnique({
      where: { poolId_itemId: { poolId, itemId: item.id } },
    });
    const currentAssignment =
      entry?.botId === actor.botId &&
      entry.spaceId === actor.spaceId &&
      entry.userId === actor.userId &&
      (!item.owner || item.owner === bot.name);
    if (observation) {
      return currentAssignment &&
        item.stageVersion === observation.stageVersion &&
        item.reopenId === observation.reopenId
        ? "open"
        : "stopped";
    }
    const stage = route(item);
    return (stage && config.bots[stage] === bot.name && (!item.owner || item.owner === bot.name)) ||
      (currentAssignment && isHumanStage(item.stage) && sameStage(entry, item))
      ? "open"
      : "stopped";
  }

  async function checkCard(card: WorkPoolCard, actor: CardActor) {
    if (actor.spaceId !== config.spaceId || card.poolId !== poolId) return "stopped";
    return (
      (await locked(POLL_MS, undefined, (tx, signal) =>
        checkCardInTransaction(tx, signal, card, actor),
      ).catch(() => undefined)) ?? "unknown"
    );
  }

  async function admitCard(tx: Prisma.TransactionClient, card: WorkPoolCard, actor: CardActor) {
    return runAsSystemInTransaction(tx, "admit a card-scoped schedule or timer", () =>
      checkCardAdmission(tx, card, actor),
    );
  }

  async function checkCardAdmission(
    tx: Prisma.TransactionClient,
    card: WorkPoolCard,
    actor: CardActor,
  ) {
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`work-pool:${poolId}`}, 0)) AS acquired
      `;
    return (
      Boolean(lock?.acquired) &&
      (await checkCardInTransaction(tx, AbortSignal.timeout(3500), card, actor).catch(
        () => "unknown",
      )) === "open"
    );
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

  function unconfirmed(result: "retryable" | "rejected" | null) {
    if (result === "retryable")
      return {
        error: "The work pool write was not sent. Retry the same operation.",
        status: "retryable",
      };
    return NEEDS_VERIFICATION;
  }

  /** Stop after a detected concurrent edit. The conversation hears about it once per revision. */
  async function manualReview(
    tx: Prisma.TransactionClient,
    run: WorkPoolRun,
    entry: WorkPoolDispatch,
    item: WorkPoolItem,
    detail?: string,
  ) {
    const notice =
      "Work pool placement requires manual review. Check the owner and stage on the board.";
    const result = { error: detail ?? notice, status: "manual_review" };
    await markHoldingAttentionInTransaction(tx, entry.holdingId, entry.botId, currentNow());
    if (entry.manualReviewRevision === entry.revision) return { ...result, notice: undefined };
    await tx.workPoolDispatch.update({
      where: { poolId_itemId: { poolId, itemId: entry.itemId } },
      data: { manualReviewRevision: entry.revision },
    });
    return {
      ...result,
      notice: await recordNotice(tx, run, `${notice}\n${item.url}`),
      ownerNotice: {
        kind: "stuck" as const,
        text: `${item.title}: ${detail ?? notice}`.slice(0, NOTIFY_OWNER_TEXT_MAX),
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        botName: entry.botName,
        threadId: run.threadId,
        holdingId: entry.holdingId ?? undefined,
        dedupeId: `manual-review:${entry.itemId}:${entry.revision}`,
      },
    };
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
                pendingHandoffRetry: Boolean(row && pendingHandoffRetry(row)),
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
                item?.stage === config.stages.done &&
                existingMatchesRole
              ) {
                const card = parseWorkPoolCard(role.current.workPoolCard);
                if (card && (card.itemId !== item.id || card.poolId !== poolId))
                  return { error: "This run belongs to another work pool item." };
                return completedCardRead(item, card);
              }
              if (
                name === "work_pool_read" &&
                item &&
                (existingMatchesRole || allowedForRole) &&
                existing?.pendingWrite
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
                if (existing?.pendingWrite) {
                  return NEEDS_VERIFICATION;
                }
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
        const resumed = savedHandoff(entry);
        if (!message && name === "work_pool_read" && item?.stage === config.stages.done) {
          const current = await liveRun(tx, run);
          return completedCardRead(item, parseWorkPoolCard(current?.workPoolCard));
        }
        if (name === "work_pool_read" && item && entry.pendingWrite)
          return { ...facts(item), moveTargets: [], status: "needs_verification" };
        if (!assignedStage(entry, item)) return { error: stageMismatchError(item, entry.botName) };
        if (name === "work_pool_read")
          return { ...facts(item), moveTargets: await moveTargets(item.stage, signal) };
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
            if (claim === "conflict" || claim === "manual" || claim === "comment_missing")
              return manualReview(tx, run, entry, item);
            if (claim === "rejected") return { error: "GitHub rejected the work pool claim" };
            if (!claim || typeof claim === "string") return unconfirmed(claim);
          }
          const rawUpdate = typeof args.update === "string" ? args.update.trim().slice(0, 500) : "";
          let claimNotice: { threadId: string; seq: number } | undefined;
          if (rawUpdate) {
            const link = workPoolItemLink(item.url);
            const claimText =
              link && !rawUpdate.includes(link) ? `${rawUpdate} ${link}` : rawUpdate;
            if (await reserveCardNotice(tx, item, run, "claim")) {
              const blocks = [{ kind: "text" as const, text: claimText }];
              const created = await createThreadMessageInTransaction(tx, {
                threadId: run.threadId,
                botId: run.botId,
                role: "bot",
                blocks,
                runId: run.id,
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
          let commented: Awaited<ReturnType<typeof effects.step>> | WorkPoolItem;
          try {
            commented =
              resumed || (pullRequest === undefined && (await effects.hasComment(key)))
                ? item
                : await effects.step(
                    { step: "comment", key, target, runId: run.id, ...onPullRequest },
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
          } catch (error) {
            if (error instanceof WorkPoolCommentTargetInvalid) return { error: error.message };
            throw error;
          }
          if (commented === "manual" || commented === "conflict") return undefined;
          if (commented === "comment_missing") return "comment_missing" as const;
          if (commented === "rejected" && !target)
            return { error: "GitHub rejected the work pool comment", status: "rejected" };
          if (!commented || typeof commented === "string") return unconfirmed(commented);
          if (!target) {
            if (!message && entry.runId)
              await tx.run.updateMany({
                where: { ...rootRun, workPoolResult: null },
                data: { workPoolResult: "commented" },
              });
            return { commented: true, ...(posted && { url: posted.url }) };
          }
          const scheduleTransientHandoffRetry = async (
            stepKind: "clear_owner" | "stage",
            stepResult: "retryable" | "rejected" | null,
          ): Promise<WorkPoolItem | undefined> => {
            if (stepResult === "rejected") return undefined;
            const latestRow = await tx.workPoolDispatch.findUnique({
              where: { poolId_itemId: { poolId, itemId: entry.itemId } },
              select: { pendingWrite: true },
            });
            const currentPending = parsePendingWorkPoolWrite(latestRow?.pendingWrite);
            if (!currentPending || currentPending.conflict) return undefined;
            if (stepResult !== "retryable") {
              const latestBoard = await provider.read(entry.itemId, signal).catch(() => null);
              if (latestBoard) {
                if (!sameWorkPoolStage(entry, latestBoard)) {
                  if (stepKind === "stage" && latestBoard.stage === target) {
                    const reconciled = await effects.reconcile();
                    if (reconciled === true) return latestBoard;
                  }
                  return undefined;
                }
                if (stepKind === "clear_owner" && latestBoard.owner !== entry.botName) {
                  return undefined;
                }
                if (stepKind === "stage" && latestBoard.owner !== null) return undefined;
              }
            }
            const nextRetryAt = new Date(
              currentNow().getTime() + wakeRetryDelayMs(1),
            ).toISOString();
            await tx.workPoolDispatch.update({
              where: { poolId_itemId: { poolId, itemId: entry.itemId } },
              data: {
                pendingWrite: {
                  ...currentPending,
                  handoffSummary: body.slice(0, CLOSE_SUMMARY_MAX),
                  retryAttempts: 1,
                  nextRetryAt,
                },
              },
            });
            return undefined;
          };
          const cleared =
            resumed?.step === "clear_owner" || commented.owner === null
              ? commented
              : await effects.step(
                  { step: "clear_owner", key, target, runId: run.id },
                  commented,
                  (guard) => provider.setOwner(item.id, null, guard, signal),
                  stillCurrent,
                );
          if (cleared === "manual" || cleared === "conflict") return undefined;
          if (cleared === "comment_missing") return "comment_missing" as const;
          if (!cleared || typeof cleared === "string") {
            await scheduleTransientHandoffRetry("clear_owner", cleared);
            return unconfirmed(cleared);
          }
          const moved = await effects.step(
            { step: "stage", key, target, runId: run.id },
            cleared,
            (guard) => provider.setStage(item.id, target, guard, signal),
            stillCurrent,
          );
          if (moved === "manual" || moved === "conflict") return undefined;
          if (moved === "comment_missing") return "comment_missing" as const;
          let confirmedMove: WorkPoolItem;
          if (!moved || typeof moved === "string") {
            const reconciledMove = await scheduleTransientHandoffRetry("stage", moved);
            if (!reconciledMove) return unconfirmed(moved);
            confirmedMove = reconciledMove;
          } else {
            confirmedMove = moved;
          }
          const completed = await completeConfirmedHandoffInTransaction(tx, {
            entry,
            movedItem: confirmedMove,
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
        const applied = await apply();
        if (applied && applied !== "comment_missing") return applied;
        // The board changed between the comparison and the write, or the handoff comment
        // disappeared. Stop instead of overwriting and let a person check the item.
        if (message)
          return {
            error:
              "The work pool item changed while posting this report. Ask the requester to check the board.",
            status: "manual_review",
          };
        return manualReview(
          tx,
          run,
          entry,
          item,
          applied === "comment_missing"
            ? "The handoff comment is missing. Check the comment, owner and stage before continuing."
            : undefined,
        );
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
    async decision(
      run: WorkPoolRun,
      input: { itemId?: string; point: string; ask: boolean; change: boolean },
      bindingId?: string,
      stopping?: AbortSignal,
    ) {
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(input.point))
        return { error: "Provide a stable decision point key." };
      return await locked(TOOL_MS, stopping, async (tx, signal) => {
        const role = await eligibleRoleBot(tx, run);
        if (!role || (await isSupersededT3Wake(tx, run, role.current, bindingId)))
          return { error: "Work pool decision unavailable." };
        const bound = await boundCard(tx, run, role.current, bindingId);
        const itemId = input.itemId || bound?.itemId;
        if (!itemId || (bound && (bound.poolId !== poolId || bound.itemId !== itemId)))
          return { error: "Work pool decision unavailable." };
        const item = await provider.read(itemId, signal);
        const entry = await tx.workPoolDispatch.findUnique({
          where: { poolId_itemId: { poolId, itemId } },
        });
        if (!entry || !assignedStage(entry, item) || (item.owner && item.owner !== role.botName))
          return { error: "Work pool decision unavailable." };
        const scope = {
          poolId,
          itemId,
          spaceId: run.spaceId,
          userId: run.userId,
          point: input.point,
        };
        const prompt = { ...scope, stageVersion: item.stageVersion };
        if (!(await lockWorkPoolAssignment(tx, { ...run, ...prompt }, "work_pool_decision")))
          return { error: "Work pool decision unavailable." };
        const existing = await tx.workPoolDecision.findUnique({
          where: { spaceId_userId_poolId_itemId_point: scope },
          select: { value: true, status: true, generation: true, askRunId: true },
        });
        if (
          input.change &&
          (!["user", "follow_up"].includes(role.current.trigger) ||
            role.current.sourceMessage?.authorUserId !== run.userId ||
            role.current.sourceMessage?.role !== "user")
        )
          return { error: "Only the owner can request a decision change from their chat." };
        if (!input.change && existing?.value)
          return { status: "shared" as const, decision: existing.value };
        const orphaned =
          existing?.status === "pending" &&
          !(await workPoolDecisionCanBeAnswered(tx, { ...scope, ...existing }));
        if (
          !input.ask ||
          (existing && !orphaned && (!input.change || existing.status === "pending"))
        )
          return { status: orphaned ? "unverified" : (existing?.status ?? "unverified") };
        return { prompt: { ...prompt, replaceGeneration: existing?.generation } };
      }).catch(() => ({ error: "Could not verify the work pool decision." }));
    },
    async runCard(run: WorkPoolRun, bindingId?: string) {
      if (run.spaceId !== config.spaceId) return undefined;
      return await runAsSystem("identify an explicitly linked work pool run", async () => {
        const current = await liveRun(prisma, run);
        return current ? boundCard(prisma, run, current, bindingId) : undefined;
      });
    },
    async linkedRunCard(run: {
      id: string;
      spaceId: string;
      userId: string;
      botId: string;
      threadId: string;
      workPoolSourceRunId: string | null;
      workPoolMessageRootId: string | null;
    }): Promise<WorkPoolCard | undefined> {
      if (run.spaceId !== config.spaceId) return;
      const sourceId = run.workPoolSourceRunId ?? run.workPoolMessageRootId ?? run.id;
      return runAsSystem("identify a previously dispatched card", async () => {
        const root = await prisma.run.findFirst({
          where: { id: sourceId, spaceId: run.spaceId, userId: run.userId },
          select: {
            workPoolCard: true,
            workPoolDispatch: { select: { poolId: true, itemId: true } },
          },
        });
        return parseWorkPoolCard(root?.workPoolCard) ?? root?.workPoolDispatch ?? undefined;
      });
    },
    async scheduleCard(
      run: WorkPoolRun,
      explicitItemId: string | undefined,
      bindingId: string | undefined,
      observationUntil?: string,
      observationStageVersion?: string,
    ) {
      if (run.spaceId !== config.spaceId) {
        return explicitItemId ? { error: "Work pool item unavailable." } : undefined;
      }
      const result = await locked(TOOL_MS, undefined, async (tx, signal) => {
        const role = await eligibleRoleBot(tx, run);
        if (!role) return explicitItemId ? { error: "Work pool item unavailable." } : undefined;
        const bound = await boundCard(tx, run, role.current, bindingId);
        const itemId = explicitItemId || bound?.itemId;
        if (!itemId) return undefined;
        if (bound && (bound.poolId !== poolId || bound.itemId !== itemId)) {
          return { error: "This run belongs to another work pool item." };
        }
        const item = await provider.read(itemId, signal);
        if (!item || !stageByName.has(item.stage)) return { error: "Work pool item unavailable." };
        const entry = await tx.workPoolDispatch.findUnique({
          where: { poolId_itemId: { poolId, itemId } },
        });
        const routed = route(item);
        const ownsPlacement =
          entry?.botId === run.botId &&
          entry.userId === run.userId &&
          entry.spaceId === run.spaceId &&
          (!item.owner || item.owner === role.botName);
        if (observationUntil !== undefined) {
          const expiry = Date.parse(observationUntil);
          if (
            !ownsPlacement ||
            !item.stageVersion ||
            item.stageVersion !== observationStageVersion ||
            !Number.isFinite(expiry) ||
            expiry <= currentNow().getTime()
          ) {
            return { error: "A current assignment and future observation expiry are required." };
          }
          return {
            poolId,
            itemId,
            observation: {
              until: new Date(expiry).toISOString(),
              stageVersion: item.stageVersion,
              reopenId: item.reopenId,
            },
          };
        }
        if (item.stage === config.stages.done) {
          return { error: "Completed work pool items require an approved observation." };
        }
        if (!(routed && config.bots[routed] === role.botName) && !ownsPlacement) {
          return { error: "This Bot cannot schedule this work pool item." };
        }
        return { poolId, itemId };
      }).catch(() => null);
      return result === undefined || result === null
        ? { error: "Could not verify the work pool item." }
        : result;
    },
    checkCard,
    admitCard,
    async admitRoutineUpdate(
      tx: Prisma.TransactionClient,
      routine: CardActor & {
        workPoolCard: unknown;
        t3ThreadId: string | null;
      },
    ) {
      return runAsSystemInTransaction(tx, "admit an update to an existing card check", async () => {
        const card =
          parseWorkPoolCard(routine.workPoolCard) ??
          (routine.spaceId === config.spaceId ? await legacyRoutineCard(tx, routine) : undefined);
        return card ? checkCardAdmission(tx, card, routine) : !routine.workPoolCard;
      });
    },
    async mayCheckT3Card(id: string) {
      return runAsSystem("check the card linked to an executor watch", async () => {
        const binding = await prisma.t3ThreadBinding.findUnique({ where: { id } });
        if (!binding || binding.spaceId !== config.spaceId) return true;
        const card =
          parseWorkPoolCard(binding.workPoolCard) ??
          (await legacyRoutineCard(prisma, binding)) ??
          (binding.holdingId ? await holdingCard(binding, binding.holdingId) : undefined);
        return !card || (await checkCard(card, binding)) === "open";
      });
    },
    holdingCard,
    async scheduledCardState(routineId: string) {
      return await runAsSystem(
        "check an existing routine before scheduling a board check",
        async () => {
          const routine = await prisma.routine.findUnique({ where: { id: routineId } });
          if (!routine?.active || !routine.nextRunAt) return "stopped";
          if (routine.spaceId !== config.spaceId) return routine.workPoolCard ? "stopped" : "open";
          const card =
            parseWorkPoolCard(routine.workPoolCard) ?? (await legacyRoutineCard(prisma, routine));
          const state = card
            ? await checkCard(card, routine)
            : routine.workPoolCard
              ? "stopped"
              : "open";
          if (state === "unknown" && card?.observation && routine.nextRunAt <= currentNow()) {
            await observationBlocked(card, routine);
          }
          return state;
        },
      );
    },
    observationBlocked,
    async routineCard(routine: {
      workPoolCard?: unknown;
      spaceId: string;
      userId: string;
      botId: string;
      threadId: string | null;
      t3ThreadId: string | null;
    }) {
      if (routine.workPoolCard != null) return parseWorkPoolCard(routine.workPoolCard);
      if (routine.spaceId !== config.spaceId || !routine.t3ThreadId) return undefined;
      return await runAsSystem("resolve a legacy work pool check", () =>
        legacyRoutineCard(prisma, routine),
      );
    },
    async notifyCard(
      run: WorkPoolRun,
      input: { itemId: string; kind: string; text: string },
      bindingId?: string,
      stopping?: AbortSignal,
    ) {
      if (
        !isNotifyOwnerKind(input.kind) ||
        !input.text.trim() ||
        input.text.length > NOTIFY_OWNER_TEXT_MAX
      )
        return { error: "Provide a valid notification kind and short message." };
      const bot = await runAsSystem("read work pool notice sender", () =>
        prisma.bot.findFirst({
          where: { id: run.botId, userId: run.userId, spaceId: run.spaceId, archivedAt: null },
          select: { name: true },
        }),
      );
      if (!bot) return { error: "Work pool item unavailable." };
      return await deliverCardNotice(
        {
          ...input,
          kind: input.kind,
          dedupeId: "",
          spaceId: run.spaceId,
          userId: run.userId,
          threadId: run.threadId,
          botId: run.botId,
          botName: bot.name,
        },
        run,
        bindingId,
        stopping,
      ).catch(() => ({ error: "Could not verify the work pool item." }));
    },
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
        if (existing?.pendingWrite) return false;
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

  async function holdingCard(
    { spaceId, botId, userId }: { spaceId: string; botId: string; userId: string },
    holdingId: string,
  ): Promise<WorkPoolCard | undefined> {
    if (spaceId !== config.spaceId) return;
    return runAsSystem("identify a card-linked holding", async () => {
      const scope = { spaceId, botId, userId };
      const holding = await prisma.scratchpadItem.findFirst({
        where: { id: holdingId, ...scope },
        select: { workPoolCard: true, kind: true },
      });
      if (holding?.kind === "standing") return;
      if (holding?.workPoolCard) return parseWorkPoolCard(holding.workPoolCard);
      return (
        (await prisma.workPoolDispatch.findFirst({
          where: { poolId, holdingId, ...scope },
          select: { poolId: true, itemId: true },
        })) ?? undefined
      );
    });
  }

  async function observationBlocked(
    card: WorkPoolCard,
    routine: {
      id: string;
      spaceId: string;
      botId: string;
      userId: string;
      threadId: string | null;
    },
  ) {
    const { observation } = card;
    if (
      !observation ||
      card.poolId !== poolId ||
      routine.spaceId !== config.spaceId ||
      Date.parse(observation.until) <= currentNow().getTime()
    )
      return;
    const saved = await locked(POLL_MS, undefined, async (tx) => {
      const current = await tx.routine.findFirst({
        where: {
          id: routine.id,
          spaceId: routine.spaceId,
          botId: routine.botId,
          userId: routine.userId,
          active: true,
        },
        select: { workPoolCard: true },
      });
      if (
        !current ||
        parseWorkPoolCard(current.workPoolCard)?.observation?.until !== observation.until
      )
        return;
      const bot = [...(await loadEligibleBots(tx)).values()].find(
        (bot) =>
          bot?.id === routine.botId &&
          bot.userId === routine.userId &&
          bot.thread.id === routine.threadId,
      );
      if (!bot) return;
      const sent = await publishCardNotice(
        tx,
        {
          id: card.itemId,
          stage: "",
          stageVersion: observation.stageVersion,
          reopenId: observation.reopenId,
        },
        {
          kind: "stuck",
          text: "I couldn't verify the work pool card for the scheduled observation.",
          spaceId: routine.spaceId,
          botId: bot.id,
          botName: bot.name,
          userId: bot.userId,
          threadId: bot.thread.id,
          dedupeId: "",
        },
      );
      return sent && { threadId: bot.thread.id, seq: sent.seq };
    }).catch(() => undefined);
    if (saved) await deps.events.notify(saved.threadId, saved.seq).catch(() => undefined);
  }
}

export type WorkPool = ReturnType<typeof createWorkPool>;
