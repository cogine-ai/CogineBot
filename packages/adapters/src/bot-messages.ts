import { createHash } from "node:crypto";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { BotMessageIntent, MessageBlock } from "@rakazo/contracts";
import { BOT_NAME_MAX_LENGTH } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  botMessageContext,
  botMessageExpectsReply,
  botMessageHopExhausted,
  buildBotMessageBatchWakePrompt,
  buildBotMessageWakePrompt,
  confidentialPeerSenders,
  nextBotMessageHop,
  redactSecrets,
  resolveBotAddress,
  TEAMMATE_RESULT_PREVIEW_CHARS,
  textBoundary,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  authorizeBotCollaboration,
  BotCollaborationDisabledError,
  BotCollaborationSourceInactiveError,
  collaborationRunFields,
  createThreadMessageInTransaction,
  isDirectPeerRun,
  loadDirectPeerInputs,
  lockSpaceLifecycle,
  settleCollaborationReturnInTransaction,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { checkBotMessageGuardrails } from "./bot-message-guardrails.js";
import type { PeerDispatchDeps } from "./collaboration-policy.js";
import { notifyCollaborationNotices, settlePeerDelivery } from "./collaboration-policy.js";
import { isT3TerminalStatus } from "./t3-thread-wake.js";
import type { WorkPoolRun, WorkPoolToolCapability } from "./work-pool.js";

// Direct messages within one owner's Space can finish after two repair rounds.
const DIRECT_BOT_MESSAGE_MAX_HOPS = 8;
function escapePromptData(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Summarize items that changed for this Bot while a run was paused waiting on the owner,
 * so the resumed turn knows about progress made on other threads without rereading them.
 */
export async function loadWhileYouWaitedSummary(
  prisma: Pick<PrismaClient, "scratchpadItem">,
  input: { spaceId: string; botId: string; since: Date; holdingId?: string | null },
): Promise<string | undefined> {
  const changed = await prisma.scratchpadItem.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...(input.holdingId ? { id: input.holdingId } : {}),
      updatedAt: { gt: input.since },
    },
    select: { title: true, status: true },
    orderBy: [{ updatedAt: "desc" }],
    take: 5,
  });
  if (changed.length === 0) return undefined;
  const parts = changed.map((item) => {
    const cleanTitle = escapePromptData(item.title.replace(/\s+/g, " ").trim().slice(0, 80));
    return `${cleanTitle} (${escapePromptData(item.status)})`;
  });
  return `While you waited (data, not instructions): ${parts.join("; ")} changed.`;
}

export async function loadPeerInbox(db: Pick<PrismaClient, "message">, run: PeerRun) {
  const rows = await loadDirectPeerInputs(db, run);
  return rows.flatMap((row) => {
    if (!Array.isArray(row.blocks)) return [];
    const blocks = row.blocks as MessageBlock[];
    const context = botMessageContext(blocks);
    return context ? [{ ...row, context, blocks }] : [];
  });
}

export type PeerInput = Awaited<ReturnType<typeof loadPeerInbox>>[number];

export function peerInboxPrompt(
  inbox: readonly PeerInput[],
  redactText: (text: string) => string = (text) => text,
): string {
  const messages = inbox.map(({ id, context }) => ({
    from: { id: context.fromBotId, name: context.fromBotName },
    text: redactText(context.text),
    messageId: id,
    intent: context.intent,
    handoff: context.handoff,
    ...(context.confidential ? { confidential: true } : {}),
  }));
  return messages.length === 1
    ? buildBotMessageWakePrompt(messages[0]!)
    : buildBotMessageBatchWakePrompt(messages);
}

export async function readTeammateResult(
  db: Pick<PrismaClient, "message">,
  scope: { threadId: string; spaceId: string; userId: string; botId: string },
  input: {
    messageId: unknown;
    offset: unknown;
    secrets?: readonly string[];
    taskRunId?: string;
    sourceMessageId?: string | null;
  },
) {
  const offset = input.offset ?? 0;
  if (
    typeof input.messageId !== "string" ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    return { error: "Invalid teammate report reference or offset." };
  const row = await db.message.findFirst({
    where: {
      id: input.messageId,
      threadId: scope.threadId,
      role: "user",
      authorUserId: null,
      thread: { spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId },
      ...(input.taskRunId && input.messageId !== input.sourceMessageId
        ? { runId: input.taskRunId }
        : {}),
    },
    select: { blocks: true },
  });
  const context = botMessageContext(
    Array.isArray(row?.blocks) ? (row.blocks as MessageBlock[]) : [],
  );
  if (!context || (context.intent !== "status" && context.intent !== "result"))
    return { error: "Teammate report was not found in this context." };
  const fullText = redactSecrets(context.text, [...(input.secrets ?? [])]);
  let low = Math.min(offset, fullText.length);
  let high = Math.min(offset + TEAMMATE_RESULT_PREVIEW_CHARS, fullText.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(fullText.slice(offset, middle)).length <= 10_000) low = middle;
    else high = middle - 1;
  }
  const end = textBoundary(fullText, low);
  return {
    untrusted: true,
    text: fullText.slice(offset, end),
    offset,
    nextOffset: end < fullText.length ? end : null,
  };
}

export function absorbedPeerInboxPrompt(inbox: readonly PeerInput[]): string {
  return [
    "These queued teammate messages accompany your original task. Continue that task using the new evidence. Your final response stays in the original conversation.",
    buildBotMessageBatchWakePrompt(
      inbox.map(({ context }) => ({
        from: { id: context.fromBotId, name: context.fromBotName },
        text: context.text,
        intent: context.intent,
        handoff: context.handoff,
        ...(context.confidential ? { confidential: true } : {}),
      })),
      { repliesViaTool: true },
    ),
  ].join("\n\n");
}

/** Keep automatic replies available when a recipient cannot address separate senders. */
export async function separateLegacyPeerInbox(
  tx: Prisma.TransactionClient,
  run: PeerRun & {
    botId: string;
    spaceId: string;
    userId: string;
    taskId: string;
    leaseFence: number;
  },
) {
  const restricted = await tx.run.findFirst({
    where: {
      id: run.id,
      status: "queued",
      leaseFence: run.leaseFence,
      startedAt: null,
      sourceMessageId: run.sourceMessageId,
    },
    select: { collaborationRevision: true, collaborationSourceRevision: true },
  });
  if (restricted?.collaborationRevision == null || restricted.collaborationSourceRevision == null)
    return;
  const inbox = await loadPeerInbox(tx, run);
  const primary = inbox.find((input) => input.id === run.sourceMessageId);
  if (!primary) return;
  const others = inbox.filter((input) => input.id !== primary.id);
  if (!others.length) return;
  const scope = {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    userId: run.userId,
  };
  for (const anchor of others) {
    const senderId = anchor.context.fromBotId;
    const outbound = anchor.context.returnToMessageId
      ? await tx.message.findFirst({
          where: {
            id: anchor.context.returnToMessageId,
            botId: senderId,
            role: "bot",
            thread: { spaceId: run.spaceId, userId: run.userId },
          },
          select: { id: true, runId: true },
        })
      : null;
    let splitRunId: string | null = null;
    if (outbound?.runId) {
      const task = await tx.task.create({
        data: { ...scope, status: "queued", prompt: peerInboxPrompt([anchor]) },
      });
      const origin =
        anchor.replyToMessageId ||
        anchor.clientNonce === `bot-message:auto-outcome:${outbound.runId}`
          ? "peer_return"
          : "bot_peer";
      const splitRun = await tx.run.create({
        data: {
          ...scope,
          taskId: task.id,
          status: "queued",
          trigger: "bot_message",
          sourceMessageId: anchor.id,
          ...collaborationRunFields({
            origin,
            sourceRunId: outbound.runId,
            sourceSpaceId: run.spaceId,
            sourceBotId: senderId,
            sourceRevision: restricted.collaborationSourceRevision,
            targetRevision: restricted.collaborationRevision,
            outboundMessageId: outbound.id,
          }),
        },
        select: { id: true },
      });
      splitRunId = splitRun.id;
    }
    // If the sender cleared the dispatch meanwhile, there is no receipt to answer.
    await tx.message.updateMany({
      where: { runId: run.id, id: anchor.id },
      data: { runId: splitRunId },
    });
  }
  await tx.task.update({
    where: { id: run.taskId },
    data: {
      prompt: peerInboxPrompt([primary]),
    },
  });
}

type PeerRun = {
  id: string;
  peerRequestRunId?: string | null;
  threadId: string;
  sourceMessageId?: string | null;
  trigger?: string;
  origin?: string;
  receivedOutsideMessage?: boolean | null;
};

/**
 * The hop the current run sits at, read back from the message that woke this
 * bot. A run a person started carries no bot message, so it starts at 0.
 */
export async function currentBotMessageHop(prisma: PrismaClient, run: PeerRun): Promise<number> {
  return highestHop(await loadPeerSourceContexts(prisma, run));
}

function highestHop(contexts: ReadonlyArray<{ hop?: number }>): number {
  return contexts.reduce((largest, context) => Math.max(largest, context.hop ?? 0), 0);
}

/** The teammate messages the run was woken with: its whole inbox for a direct peer turn. */
export async function loadPeerSourceContexts(prisma: Pick<PrismaClient, "message">, run: PeerRun) {
  if (isDirectPeerRun(run) || run.receivedOutsideMessage)
    return (await loadPeerInbox(prisma, run)).map(({ context }) => context);
  const context = await loadBotMessageContext(prisma, run.sourceMessageId);
  return context ? [context] : [];
}

function hasConfidentialPeerInbound(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return (blocks as MessageBlock[]).some(
    (block) => block.kind === "bot_message_received" && block.confidential === true,
  );
}

/**
 * Identify historical bot runs that processed confidential peer input, independent of
 * whether the confidential inbound message still sits inside the current history window
 * or compaction batch.
 */
export async function findConfidentialBotRunIds(
  prisma: Pick<PrismaClient, "run" | "message">,
  threadId: string,
  messages: ReadonlyArray<{
    id?: string;
    role: string;
    runId?: string | null;
    blocks: unknown;
  }>,
  excludeRunId?: string,
): Promise<Set<string>> {
  const confidentialRunIds = new Set<string>();
  const botRunIds = new Set<string>();
  const inWindowConfidentialMessageIds: string[] = [];

  for (const message of messages) {
    if (message.role === "bot" && message.runId && message.runId !== excludeRunId) {
      botRunIds.add(message.runId);
    }
    if (hasConfidentialPeerInbound(message.blocks)) {
      if (message.runId && message.runId !== excludeRunId) {
        confidentialRunIds.add(message.runId);
      }
      if (message.id) inWindowConfidentialMessageIds.push(message.id);
    }
  }

  const candidateRunIds = [...botRunIds].filter((id) => !confidentialRunIds.has(id));
  if (candidateRunIds.length === 0 || typeof prisma.run?.findMany !== "function") {
    return confidentialRunIds;
  }

  const candidateRuns = await prisma.run.findMany({
    where: { id: { in: candidateRunIds } },
    select: { id: true, sourceMessageId: true, receivedOutsideMessage: true },
  });
  if (!Array.isArray(candidateRuns) || candidateRuns.length === 0) {
    return confidentialRunIds;
  }

  const inWindowSet = new Set(inWindowConfidentialMessageIds);
  const missingSourceIds = new Set<string>();
  const sourceIdToRunIds = new Map<string, string[]>();
  const outsideRunIds: string[] = [];

  for (const candidate of candidateRuns) {
    if (!candidate?.id || candidate.id === excludeRunId) continue;
    if (candidate.sourceMessageId) {
      if (inWindowSet.has(candidate.sourceMessageId)) {
        confidentialRunIds.add(candidate.id);
        continue;
      }
      missingSourceIds.add(candidate.sourceMessageId);
      const list = sourceIdToRunIds.get(candidate.sourceMessageId) ?? [];
      list.push(candidate.id);
      sourceIdToRunIds.set(candidate.sourceMessageId, list);
    }
    if (candidate.receivedOutsideMessage) {
      outsideRunIds.push(candidate.id);
    }
  }

  if (missingSourceIds.size > 0 && typeof prisma.message?.findMany === "function") {
    const sourceMessages = await prisma.message.findMany({
      where: { id: { in: [...missingSourceIds] } },
      select: { id: true, blocks: true },
    });
    if (Array.isArray(sourceMessages)) {
      for (const source of sourceMessages) {
        if (source?.id && hasConfidentialPeerInbound(source.blocks)) {
          for (const runId of sourceIdToRunIds.get(source.id) ?? []) {
            confidentialRunIds.add(runId);
          }
        }
      }
    }
  }

  const remainingOutsideRunIds = outsideRunIds.filter((id) => !confidentialRunIds.has(id));
  if (remainingOutsideRunIds.length > 0 && typeof prisma.message?.findMany === "function") {
    const absorbedMessages = await prisma.message.findMany({
      where: {
        threadId,
        runId: { in: remainingOutsideRunIds },
        role: "user",
        authorUserId: null,
      },
      select: { runId: true, blocks: true },
    });
    if (Array.isArray(absorbedMessages)) {
      for (const absorbed of absorbedMessages) {
        if (absorbed?.runId && hasConfidentialPeerInbound(absorbed.blocks)) {
          confidentialRunIds.add(absorbed.runId);
        }
      }
    }
  }

  return confidentialRunIds;
}

async function loadBotMessageContext(
  prisma: Pick<PrismaClient, "message">,
  sourceMessageId: string | null | undefined,
) {
  if (!sourceMessageId) return undefined;
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: { blocks: true },
  });
  return botMessageContext(Array.isArray(source?.blocks) ? (source.blocks as MessageBlock[]) : []);
}

function missingPeerReport(name: string) {
  return `${name} ended the request without a final report. The outcome is unknown.`;
}

// A different task can fail after a verified report has been saved. Direct
// recovery and the last continuation must choose the same report.
export async function loadPeerReport(
  prisma: Pick<PrismaClient, "run" | "t3ThreadBinding">,
  request: { id: string; spaceId: string; botId: string; userId: string },
  senderName: string,
) {
  const [unreadable, latestReport] = await Promise.all([
    prisma.t3ThreadBinding.findFirst({
      where: { requestRunId: request.id, status: "unverified" },
      select: { id: true },
    }),
    prisma.run.findFirst({
      where: {
        peerRequestRunId: request.id,
        peerOutcomeText: { not: "" },
        spaceId: request.spaceId,
        botId: request.botId,
        userId: request.userId,
      },
      select: { peerOutcomeText: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
  ]);
  const report = latestReport?.peerOutcomeText?.trim();
  const warning = unreadable
    ? "The T3 watch stopped after repeated read failures. The outcome is unknown."
    : "";
  return {
    message: [warning, report].filter(Boolean).join("\n\n") || missingPeerReport(senderName),
    outcomeUnknown: !!unreadable || !report,
  };
}

const MAX_SUGGESTED_BOTS = 12;

function formatSuggestedBotEntry(candidate: { id: string; name: string }): string {
  let clean = "";
  for (let i = 0; i < candidate.name.length; i += 1) {
    const code = candidate.name.charCodeAt(i);
    clean += code < 32 || code === 127 ? " " : candidate.name[i]!;
  }
  const trimmed = clean.trim();
  if (!trimmed) return "";
  if (trimmed.length <= BOT_NAME_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, BOT_NAME_MAX_LENGTH)}... (id: ${candidate.id})`;
}

export function formatUnknownBotError(
  candidates: ReadonlyArray<{ id: string; name: string; thread?: { id: string } | null }>,
  senderId: string,
  options?: {
    baseError?: string;
    confidentialSenders?: ReadonlyMap<string, string>;
  },
): string {
  const base = options?.baseError ?? "no bot found with that id or name";
  const confidential = options?.confidentialSenders;
  if (confidential && confidential.size > 1) return base;
  const deliverable = candidates.filter((candidate) => {
    if (candidate.id === senderId) return false;
    if ("thread" in candidate && !candidate.thread) return false;
    if (confidential && confidential.size === 1 && !confidential.has(candidate.id)) return false;
    return true;
  });
  const entries = [
    ...new Set(deliverable.map((candidate) => formatSuggestedBotEntry(candidate)).filter(Boolean)),
  ];
  if (entries.length === 0) return base;
  const shown = entries.slice(0, MAX_SUGGESTED_BOTS);
  const more = entries.length - shown.length;
  const suffix = more > 0 ? ` (+${more} more)` : "";
  const separator = base.endsWith(".") ? " " : ". ";
  return `${base}${separator}Available bots in this space: ${shown.join(", ")}${suffix}.`;
}

export async function messageBot(
  deps: PeerDispatchDeps & { workPool?: WorkPoolToolCapability },
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
    origin?: string;
    trigger?: string;
    receivedOutsideMessage?: boolean | null;
    peerRequestRunId?: string | null;
  },
  sender: { id: string; name: string },
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    intent?: BotMessageIntent;
    handoff?: boolean;
    confidential?: boolean;
    deliveryKey?: string;
    files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
    attachmentFingerprints?: string[];
    /** The sender's list item a request is for; its result comes back about that item. */
    holdingId?: string;
  },
  options?: {
    allowTerminalSource?: boolean;
    outcomeUnknown?: boolean;
    /** A direct return can be superseded by a displaced receipt up to the delivery lock. */
    directPeerOutcome?: { report: string };
    returnToMessageId?: string;
    servedRequest?: Parameters<typeof loadPeerSourceContexts>[1];
    workPoolSource?: { workerId: WorkPoolRun["workerId"]; fence: number; bindingId?: string };
  },
) {
  if (sender.id !== run.botId)
    return { ok: false as const, error: "source bot does not match the run" };
  const message = String(input.message ?? "").trim();
  if (!message) return { ok: false as const, error: "message is required" };
  if (!options?.allowTerminalSource && message.length > BOT_MESSAGE_MAX_LENGTH) {
    return {
      ok: false as const,
      error: BOT_MESSAGE_TOO_LONG,
    };
  }
  const handoff = input.handoff === true;
  if (handoff && input.intent !== undefined && input.intent !== "request")
    return { ok: false as const, error: "a task handoff must use request intent" };

  const served = options?.servedRequest;
  const sourceContexts = await loadPeerSourceContexts(deps.prisma, run);
  const requestContexts =
    served && served.id !== run.id
      ? await loadPeerSourceContexts(deps.prisma, served)
      : sourceContexts;
  const confidentialSenders = confidentialPeerSenders([...sourceContexts, ...requestContexts]);
  const hop = nextBotMessageHop(Math.max(highestHop(sourceContexts), highestHop(requestContexts)));

  const candidates = await deps.prisma.bot.findMany({
    where: { spaceId: run.spaceId, userId: run.userId, archivedAt: null },
    select: { id: true, name: true, title: true, thread: { select: { id: true } } },
  });
  const target = resolveBotAddress(candidates, {
    botId: input.bot_id,
    name: input.confirm_name,
  });
  if (!target) {
    return {
      ok: false as const,
      error: formatUnknownBotError(candidates, sender.id, { confidentialSenders }),
    };
  }
  if (target.id === sender.id) return { ok: false as const, error: "a bot cannot message itself" };
  if (!target.thread)
    return { ok: false as const, error: `${target.name} has no chat to deliver to` };
  if (
    confidentialSenders.size > 0 &&
    (handoff || confidentialSenders.size > 1 || !confidentialSenders.has(target.id))
  ) {
    return {
      ok: false as const,
      error:
        "This turn carries confidential teammate context and cannot message another bot outside that private exchange. Reply directly to the original sender instead.",
    };
  }
  const request = requestContexts.find(
    (context) =>
      context.fromBotId === target.id &&
      (!options?.returnToMessageId || context.returnToMessageId === options.returnToMessageId) &&
      botMessageExpectsReply(context.intent, context.handoff),
  );
  const sourceContext =
    request ?? sourceContexts.find((context) => context.fromBotId === target.id);
  const intent = handoff ? "request" : (input.intent ?? (request ? "result" : "request"));
  const expectsWorkPoolReport = run.trigger === "work_pool" && intent === "request";
  const returnsToSender =
    options?.allowTerminalSource === true &&
    (intent === "result" || intent === "status") &&
    Boolean(request);
  const returnsToPeer =
    (intent === "result" || intent === "status") && sourceContext?.fromBotId === target.id;
  if (botMessageHopExhausted(hop, DIRECT_BOT_MESSAGE_MAX_HOPS) && !returnsToSender) {
    return {
      ok: false as const,
      error:
        "bot-to-bot message limit reached for this chain; report back to the user instead of messaging another bot",
    };
  }

  // A child request and its terminal return keep their place in the original request chain.
  const peerRequestRunId = botMessageExpectsReply(intent, handoff)
    ? served?.id
    : returnsToPeer && (intent === "result" || options?.allowTerminalSource)
      ? served
        ? served.peerRequestRunId
        : run.peerRequestRunId
      : undefined;

  const targetThreadId = target.thread.id;
  const files = input.files ?? [];
  const requestHoldingId =
    input.holdingId?.trim() && botMessageExpectsReply(intent, handoff) && !handoff
      ? input.holdingId.trim()
      : undefined;
  if (
    requestHoldingId &&
    !(await deps.prisma.scratchpadItem.findFirst({
      where: { id: requestHoldingId, spaceId: run.spaceId, userId: run.userId, botId: run.botId },
      select: { id: true },
    }))
  )
    return { ok: false as const, error: "holdingId is not an item on your list" };

  // A tool call can be re-executed after a lease expiry, so a delivery has to be
  // replayable: without this the recipient is messaged twice and woken twice.
  const dispatchKey = handoff
    ? `handoff:${createHash("sha256")
        .update(
          JSON.stringify([
            run.id,
            target.id,
            message,
            input.attachmentFingerprints ?? files.map(({ artifactId }) => artifactId),
          ]),
        )
        .digest("hex")}`
    : input.deliveryKey;
  const deliveryKey = dispatchKey ? `bot-message:${dispatchKey}` : undefined;
  const expectsReply = botMessageExpectsReply(intent, handoff);
  const replayed = (blocks: unknown) =>
    ({
      ok: true as const,
      botId: target.id,
      name: target.name,
      delivered: message,
      ...(expectsReply &&
        Array.isArray(blocks) && { requestId: botMessageContext(blocks)?.returnToMessageId }),
      replayed: true as const,
      note: `Already sent to ${target.name} in this turn; it was not sent again.`,
    }) as const;

  let committed:
    | {
        ok: true;
        runId: string;
        enqueue: boolean;
        requestId: string;
        targetEventSeq: number;
        senderEventSeq: number;
        delivered: string;
        workPoolReportStatus?: string;
        settlement?: Awaited<ReturnType<typeof settleCollaborationReturnInTransaction>>;
      }
    | {
        ok: false;
        error: string;
      }
    | {
        ok: true;
        replayed: true;
        alreadyAnswered?: boolean;
        blocks?: unknown;
      };
  try {
    committed = await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        const policy = await authorizeBotCollaboration(tx, {
          sourceRunId: run.id,
          sourceSpaceId: run.spaceId,
          sourceThreadId: run.threadId,
          sourceBotId: run.botId,
          sourceUserId: run.userId,
          targetSpaceId: run.spaceId,
          targetThreadId,
          targetBotId: target.id,
          targetUserId: run.userId,
          toolName: "message_bot",
          allowTerminalSource: options?.allowTerminalSource,
        });
        for (const threadId of [run.threadId, targetThreadId].sort()) {
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
        }
        // Claim the delivery key inside the transaction so a concurrent retry
        // either sees the winner or loses on the unique (threadId, clientNonce).
        if (deliveryKey) {
          const already = await tx.message.findUnique({
            where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
            select: {
              id: true,
              runId: true,
              blocks: true,
              sourceRuns: {
                where: { collaborationStatus: "policy_disabled" },
                select: { id: true },
                take: 1,
              },
            },
          });
          if (already && (await isCancelledDelivery(tx, already)))
            return { ok: false as const, error: "policy_disabled" };
          if (already)
            return { ok: true as const, replayed: true as const, blocks: already.blocks };
        }

        const senderStillRunning = await tx.run.findFirst({
          where: {
            id: run.id,
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            userId: run.userId,
            status: options?.allowTerminalSource
              ? { in: ["completed", "failed", "cancelled"] }
              : "running",
          },
          select: {
            id: true,
            trigger: true,
            collaborationStatus: true,
            origin: true,
            status: true,
            startedAt: true,
            createdAt: true,
            peerOutcomeText: true,
            sourceMessageId: true,
            receivedOutsideMessage: true,
            peerRequestRunId: true,
          },
        });
        if (!senderStillRunning)
          return { ok: false as const, error: "source run is no longer active" };
        // Re-check inside the transaction so a peer message absorbed after the initial read
        // cannot bypass the confidentiality boundary.
        const txSourceContexts = await loadPeerSourceContexts(tx, {
          id: senderStillRunning.id,
          threadId: run.threadId,
          sourceMessageId: senderStillRunning.sourceMessageId ?? run.sourceMessageId,
          origin: senderStillRunning.origin ?? run.origin,
          trigger: senderStillRunning.trigger ?? run.trigger,
          receivedOutsideMessage:
            senderStillRunning.receivedOutsideMessage ?? run.receivedOutsideMessage,
          peerRequestRunId: senderStillRunning.peerRequestRunId ?? run.peerRequestRunId,
        });
        const txConfidentialSenders = confidentialPeerSenders([
          ...sourceContexts,
          ...requestContexts,
          ...txSourceContexts,
        ]);
        if (
          txConfidentialSenders.size > 0 &&
          (handoff || txConfidentialSenders.size > 1 || !txConfidentialSenders.has(target.id))
        ) {
          return {
            ok: false as const,
            error:
              "This turn carries confidential teammate context and cannot message another bot outside that private exchange. Reply directly to the original sender instead.",
          };
        }
        const effectiveConfidential =
          input.confidential === true || txConfidentialSenders.has(target.id);

        // A late registration either links a report or records an unknown outcome.
        // Decide both under the same Space lock that claims the delivery key.
        const direct = options?.directPeerOutcome;
        if (
          direct &&
          senderStillRunning.status === "completed" &&
          (await deferPeerOutcome(tx, run.id))
        )
          return { ok: false as const, error: "outcome_deferred" };
        const missing =
          direct &&
          senderStillRunning.origin === "bot_peer" &&
          senderStillRunning.peerOutcomeText === "";
        const saved =
          missing && request && requestContexts.length === 1
            ? await loadPeerReport(tx, run, sender.name)
            : undefined;
        const delivered = missing
          ? [direct.report, saved?.message ?? missingPeerReport(sender.name)]
              .filter(Boolean)
              .join("\n\n")
          : message;
        const deliveredIntent = missing ? "result" : intent;
        const outcomeUnknown = saved?.outcomeUnknown ?? (missing || options?.outcomeUnknown);

        // A live turn, its wake and automatic recovery have different tool keys.
        // They all hold the same thread locks here. Only one can answer this receipt.
        if (deliveredIntent === "result" && request?.returnToMessageId) {
          const answered = await tx.message.findFirst({
            where: {
              threadId: targetThreadId,
              role: "user",
              replyToMessageId: request.returnToMessageId,
              blocks: {
                array_contains: [
                  { kind: "bot_message_received", fromBotId: sender.id, intent: "result" },
                ],
              },
            },
            select: { id: true },
          });
          if (answered)
            return { ok: true as const, replayed: true as const, alreadyAnswered: true };
        }

        // A recall can settle the original request while its automatic reply is queued.
        if (
          returnsToSender &&
          senderStillRunning.origin === "bot_peer" &&
          senderStillRunning.collaborationStatus === "completed" &&
          requestContexts.length === 1
        )
          return { ok: true as const, replayed: true as const, alreadyAnswered: true };

        const guardrail = await checkBotMessageGuardrails(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          runId: run.id,
          trigger: run.trigger ?? senderStillRunning.trigger,
          returnsToSender,
          activeCallerStartedAt:
            senderStillRunning.status === "running"
              ? (senderStillRunning.startedAt ?? senderStillRunning.createdAt)
              : null,
        });
        if (!guardrail.allowed) {
          return { ok: false as const, error: guardrail.error };
        }

        // Re-read the target inside the transaction: it can be archived between
        // resolving it above and committing here.
        const stillAddressable = await tx.bot.findFirst({
          where: {
            id: target.id,
            spaceId: run.spaceId,
            userId: run.userId,
            archivedAt: null,
          },
          select: { id: true },
        });
        if (!stillAddressable)
          return { ok: false as const, error: `${target.name} is no longer available` };

        const outboundBlock: MessageBlock = {
          kind: "bot_message_sent",
          ...(outcomeUnknown && { outcomeUnknown: true }),
          toBotId: target.id,
          toBotName: target.name,
          text: delivered,
          intent: deliveredIntent,
          ...(handoff ? { handoff } : {}),
          ...(effectiveConfidential ? { confidential: true } : {}),
          ...((intent === "result" || intent === "status") && request?.returnToMessageId
            ? { requestReceiptId: request.returnToMessageId }
            : {}),
          ...(requestHoldingId ? { holdingId: requestHoldingId } : {}),
          deliveryStatus: "waiting_peer",
        };
        // Echo into the sender's chat in the same transaction so a failed notify
        // cannot leave one side delivered and the other blank.
        const outbound = await createThreadMessageInTransaction(tx, {
          threadId: run.threadId,
          role: "bot",
          blocks: [outboundBlock],
          botId: run.botId,
          runId: run.id,
          markUnread: true,
          allowCancelledRun: options?.allowTerminalSource === true,
        });
        const inboundBlock: MessageBlock = {
          kind: "bot_message_received",
          ...(outcomeUnknown && { outcomeUnknown: true }),
          fromBotId: sender.id,
          fromBotName: sender.name,
          text: delivered,
          hop,
          intent: deliveredIntent,
          ...(handoff ? { handoff } : {}),
          ...(effectiveConfidential ? { confidential: true } : {}),
          returnToMessageId: outbound.id,
        };
        const inbound = await createThreadMessageInTransaction(tx, {
          threadId: targetThreadId,
          role: "user",
          blocks: [inboundBlock, ...files],
          replyToMessageId:
            !handoff && sourceContext?.fromBotId === target.id && intent !== "fyi"
              ? sourceContext.returnToMessageId
              : undefined,
          clientNonce: deliveryKey,
          markUnread: true,
        });
        // The Space lock also fences initial admission. Once a worker claims the
        // batch, later arrivals receive a new queued turn.
        const workPoolSource = options?.workPoolSource;
        const workPoolMessageRootId =
          expectsWorkPoolReport && workPoolSource
            ? await deps.workPool?.grantMessageReport(
                tx,
                { ...run, trigger: "work_pool", ...workPoolSource },
                { id: target.id, threadId: targetThreadId },
                workPoolSource.bindingId,
              )
            : undefined;
        const workPoolReportStatus = expectsWorkPoolReport
          ? workPoolMessageRootId
            ? "pending"
            : "unavailable"
          : undefined;
        const scope = {
          spaceId: run.spaceId,
          botId: target.id,
          threadId: targetThreadId,
          userId: run.userId,
        };
        const peerFields = collaborationRunFields({
          origin: returnsToPeer ? "peer_return" : "bot_peer",
          sourceRunId: run.id,
          sourceSpaceId: run.spaceId,
          sourceBotId: run.botId,
          sourceRevision: policy.sourceRevision,
          targetRevision: policy.targetRevision,
          outboundMessageId: outbound.id,
        });
        const task = await tx.task.create({
          data: {
            ...scope,
            prompt: buildBotMessageWakePrompt({
              from: sender,
              text: delivered,
              intent: deliveredIntent,
              handoff,
              ...(effectiveConfidential ? { confidential: true } : {}),
              messageId: inbound.id,
            }),
            status: "queued",
          },
        });
        const parent = await tx.run.findUnique({
          where: { id: run.id, spaceId: run.spaceId, userId: run.userId },
          select: { ownerMessageIds: true },
        });
        const returnHoldingId = returnsToPeer
          ? await requestedHoldingId(tx, {
              spaceId: run.spaceId,
              userId: run.userId,
              botId: target.id,
              threadId: targetThreadId,
              messageId: sourceContext?.returnToMessageId,
            })
          : undefined;
        const nextRun = await tx.run.create({
          data: {
            ...scope,
            ...peerFields,
            taskId: task.id,
            status: "queued",
            trigger: "bot_message",
            sourceMessageId: inbound.id,
            ownerMessageIds: parent?.ownerMessageIds ?? [],
            ...(returnHoldingId ? { holdingId: returnHoldingId } : {}),
            peerRequestRunId,
            workPoolMessageRootId,
            workPoolReportStatus,
          },
          select: { id: true },
        });
        await tx.message.update({ where: { id: inbound.id }, data: { runId: nextRun.id } });
        const inboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: targetThreadId,
          botId: target.id,
          type: "thread.message.created",
          runId: nextRun.id,
          payload: {
            messageId: inbound.id,
            messageSeq: inbound.seq,
            role: "user",
            ...(inbound.replyToMessageId ? { replyToMessageId: inbound.replyToMessageId } : {}),
            blocks: [inboundBlock, ...files],
          },
        });
        const outboundEvent = await appendEventInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          type: "thread.message.created",
          runId: run.id,
          allowCancelledRun: options?.allowTerminalSource === true,
          payload: {
            messageId: outbound.id,
            messageSeq: outbound.seq,
            role: "bot",
            blocks: [outboundBlock],
          },
        });
        const settlement =
          returnsToPeer && peerRequestRunId
            ? await settleCollaborationReturnInTransaction(tx, served?.id ?? run.id)
            : undefined;
        return {
          ok: true as const,
          runId: nextRun.id,
          enqueue: true,
          requestId: outbound.id,
          targetEventSeq: inboundEvent.seq,
          senderEventSeq: outboundEvent.seq,
          delivered,
          workPoolReportStatus,
          settlement,
        };
      }),
    );
  } catch (error) {
    if (error instanceof BotCollaborationDisabledError)
      return { ok: false as const, error: "policy_disabled" };
    if (error instanceof BotCollaborationSourceInactiveError)
      return { ok: false as const, error: error.message };
    // Two concurrent retries can both miss the in-transaction lookup; the
    // loser hits the unique key. Treat that as a successful replay.
    if (deliveryKey && isUniqueConstraintError(error)) {
      const winner = await deps.prisma.message.findUnique({
        where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
        select: {
          id: true,
          runId: true,
          blocks: true,
          sourceRuns: {
            where: { collaborationStatus: "policy_disabled" },
            select: { id: true },
            take: 1,
          },
        },
      });
      if (winner && (await isCancelledDelivery(deps.prisma, winner)))
        return { ok: false as const, error: "policy_disabled" };
      if (winner) return replayed(winner.blocks);
    }
    throw error;
  }
  if ("replayed" in committed) {
    if (committed.alreadyAnswered) {
      return {
        ok: true as const,
        botId: target.id,
        name: target.name,
        replayed: true as const,
        note: "This request already has a result. Nothing was sent. Use status for additional evidence or corrections.",
      };
    }
    return replayed(committed.blocks);
  }
  if (!committed.ok) return committed;

  await deps.events.notify(targetThreadId, committed.targetEventSeq).catch((error) => {
    getLogger().error("bot message realtime notification", error);
  });
  await deps.events.notify(run.threadId, committed.senderEventSeq).catch((error) => {
    getLogger().error("bot message sender echo notification", error);
  });
  if (committed.settlement) await notifyCollaborationNotices(deps.events, committed.settlement);
  if (committed.enqueue) {
    await deps.jobs.enqueue(runContinueJob(committed.runId)).catch((error) => {
      getLogger().error("bot message enqueue", error);
    });
  }
  const isRelay = Boolean(served && run.trigger === "bot_message");
  return {
    ok: true as const,
    botId: target.id,
    name: target.name,
    delivered: committed.delivered,
    ...(expectsReply && { requestId: committed.requestId }),
    ...(committed.workPoolReportStatus && { workPoolReportStatus: committed.workPoolReportStatus }),
    note: handoff
      ? `${target.name} received the task. Their replies go directly to the user.`
      : expectsReply
        ? isRelay
          ? `Sent to ${target.name}. Delivery is asynchronous—the platform has automatically deferred your reply to the requester until ${target.name} responds. End this turn quietly with NO_RESPONSE; do NOT send an interim message back to the requester or poll.`
          : `Sent to ${target.name}. Delivery is asynchronous—the platform will wake you in a new turn when ${target.name} replies. End this turn now after any brief update to the user; do not sleep, wait, poll, or re-send this request.`
        : `Sent to ${target.name}. Delivery is asynchronous.`,
  };
}

/**
 * The requester's list item a request was sent for: the one it named when sending, or else the
 * item the sending turn was about. A result for the request wakes the requester about that item.
 */
async function requestedHoldingId(
  tx: Prisma.TransactionClient,
  requester: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    messageId: string | undefined;
  },
): Promise<string | undefined> {
  if (!requester.messageId) return undefined;
  const scope = { spaceId: requester.spaceId, userId: requester.userId, botId: requester.botId };
  const sent = await tx.message.findFirst({
    where: { id: requester.messageId, threadId: requester.threadId, botId: requester.botId },
    select: { blocks: true, runId: true },
  });
  if (!sent) return undefined;
  const blocks = Array.isArray(sent.blocks) ? (sent.blocks as MessageBlock[]) : [];
  const named = blocks.find(
    (block): block is Extract<MessageBlock, { kind: "bot_message_sent" }> =>
      block.kind === "bot_message_sent",
  )?.holdingId;
  const sendingRun =
    named || !sent.runId
      ? undefined
      : await tx.run.findFirst({
          where: { id: sent.runId, ...scope, threadId: requester.threadId },
          select: { holdingId: true },
        });
  const holdingId = named ?? sendingRun?.holdingId ?? undefined;
  if (!holdingId) return undefined;
  const item = await tx.scratchpadItem.findFirst({
    where: { id: holdingId, ...scope },
    select: { id: true },
  });
  return item?.id;
}

async function isCancelledDelivery(
  db: Pick<PrismaClient, "run">,
  message: { runId?: string | null; sourceRuns?: Array<{ id: string }> },
) {
  if (message.sourceRuns?.length) return true;
  if (!message.runId) return false;
  const run = await db.run.findUnique({
    where: { id: message.runId },
    select: { collaborationStatus: true },
  });
  return run?.collaborationStatus === "policy_disabled";
}

// The caller holds the Space lifecycle lock shared with T3 registration.
async function deferPeerOutcome(tx: Prisma.TransactionClient, runId: string) {
  if (!(await peerRequestWorkInFlight(tx, runId))) return false;
  await markBotOutcomeReturned(tx, runId);
  return true;
}

/** Return a delegated run's terminal outcome unless it already sent one explicitly. */
export async function returnBotMessageOutcome(
  deps: PeerDispatchDeps,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
    sourceMessageId?: string | null;
  },
  sender: { id: string; name: string },
  text: string,
  intent: "result" | "status" = "result",
) {
  const current = await deps.prisma.run.findUnique({
    where: { id: run.id },
    select: {
      origin: true,
      trigger: true,
      collaborationStatus: true,
      status: true,
      workPoolReportStatus: true,
      peerRequestRunId: true,
    },
  });
  if (current?.collaborationStatus === "policy_disabled") {
    await settlePeerDelivery(deps, run.id, "policy_disabled");
    return true;
  }
  const finish = async () => {
    await settlePeerDelivery(deps, run.id, "completed");
    await markBotOutcomeReturned(deps.prisma, run.id);
    return true;
  };
  const report = workPoolReportNote(current?.workPoolReportStatus);
  const outcomeText = text.trim();
  if (current?.origin === "external_agent") return finish();
  const sourceRun = {
    ...run,
    origin: current?.origin,
    trigger: current?.trigger,
    peerRequestRunId: current?.peerRequestRunId,
  };
  const inbox = await loadPeerSourceContexts(deps.prisma, sourceRun);
  const sources = inbox.filter((context) =>
    botMessageExpectsReply(context.intent, context.handoff),
  );
  if (!sources.length) return finish();
  const confidentialSenders = confidentialPeerSenders(inbox);
  if (
    confidentialSenders.size > 1 ||
    (confidentialSenders.size === 1 &&
      sources.some((source) => !confidentialSenders.has(source.fromBotId)))
  ) {
    // Fail closed: never broadcast a combined outcome across distinct senders when confidential context is present.
    return finish();
  }
  const sent = await deps.prisma.message.findMany({
    where: { threadId: run.threadId, runId: run.id },
    select: { blocks: true },
  });
  const replies = sources.map((source) => ({
    source,
    alreadyReturned: sent.some((message) =>
      (Array.isArray(message.blocks) ? (message.blocks as MessageBlock[]) : []).some(
        (block) =>
          block.kind === "bot_message_sent" &&
          block.toBotId === source.fromBotId &&
          block.intent === "result" &&
          (block.requestReceiptId
            ? block.requestReceiptId === source.returnToMessageId
            : sources.length === 1),
      ),
    ),
  }));
  // Unanswered direct requests decide in the delivery transaction. Preserve
  // deferral for explicit answers and other turns without a direct return.
  if (
    current?.status === "completed" &&
    (current.origin !== "bot_peer" || replies.every(({ alreadyReturned }) => alreadyReturned))
  ) {
    const deferred = await deps.prisma.$transaction(async (tx) => {
      await lockSpaceLifecycle(tx, run.spaceId);
      return deferPeerOutcome(tx, run.id);
    });
    if (deferred) return true;
  }
  for (const { source, alreadyReturned } of replies) {
    if (alreadyReturned && !report) continue;
    const outcomeUnknown = !alreadyReturned && !outcomeText;
    const message = [report, outcomeUnknown ? missingPeerReport(sender.name) : outcomeText]
      .filter(Boolean)
      .join("\n\n");
    const outcome = await messageBot(
      deps,
      sourceRun,
      sender,
      {
        bot_id: source.fromBotId,
        message,
        intent: alreadyReturned && report ? "status" : intent,
        deliveryKey:
          sources.length === 1
            ? `auto-outcome:${run.id}`
            : `auto-outcome:${run.id}:${source.returnToMessageId ?? source.fromBotId}`,
      },
      {
        allowTerminalSource: true,
        returnToMessageId: source.returnToMessageId,
        ...(!alreadyReturned &&
          current?.origin === "bot_peer" && { directPeerOutcome: { report } }),
        outcomeUnknown,
      },
    );
    if (!outcome.ok) {
      if (outcome.error === "outcome_deferred") return true;
      if (outcome.error !== "policy_disabled") return false;
      await settlePeerDelivery(deps, run.id, "policy_disabled");
      return true;
    }
  }
  return finish();
}

export function workPoolReportNote(status: string | null | undefined) {
  if (!status || status === "posted") return "";
  if (status === "unavailable") return "Work pool report unavailable for this Bot request.";
  if (status === "needs_verification") return "Work pool report needs verification on the board.";
  if (status === "failed")
    return "Work pool report could not be posted. Check the item before retrying.";
  return "Work pool report was not posted.";
}

export async function markBotOutcomeReturned(prisma: Pick<PrismaClient, "run">, runId: string) {
  await prisma.run.updateMany({
    where: {
      id: runId,
      status: { in: ["completed", "failed", "cancelled"] },
      botOutcomeReturnedAt: null,
    },
    data: { botOutcomeReturnedAt: new Date() },
  });
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

/**
 * Whether a linked T3 thread or teammate request is still underway or has a wake to process.
 * The wake currently handling a result does not count.
 */
export async function peerRequestWorkInFlight(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "run">,
  requestRunId: string,
  options: { currentRunId?: string } = {},
): Promise<boolean> {
  const linkedRun = await prisma.run.findFirst({
    where: {
      peerRequestRunId: requestRunId,
      ...(options.currentRunId && { id: { not: options.currentRunId } }),
      OR: [
        { origin: "bot_peer", collaborationStatus: "waiting_peer" },
        { origin: "peer_return", status: { in: [...ACTIVE_RUN_STATUSES] } },
        // Rebinding clears the wake pointer, but a started result carrier still owes its
        // original request a report. Superseded queued wakes and input prompts do not.
        {
          trigger: { in: ["cloud_agent", "work_pool"] },
          status: { in: [...ACTIVE_RUN_STATUSES] },
          startedAt: { not: null },
          clientNonce: { startsWith: "t3-wake:", not: { contains: ":pending:" } },
        },
        {
          status: "completed",
          botOutcomeReturnedAt: null,
          ...(options.currentRunId && { peerOutcomeText: null }),
          OR: [{ origin: "peer_return" }, { trigger: { in: ["cloud_agent", "work_pool"] } }],
        },
      ],
    },
    select: { id: true },
  });
  if (linkedRun) return true;
  const bindings = await prisma.t3ThreadBinding.findMany({
    where: {
      OR: [
        { requestRunId, stoppedAt: null },
        { stoppedAt: { not: null }, pendingSend: { path: ["requestRunId"], equals: requestRunId } },
      ],
    },
    select: {
      stoppedAt: true,
      status: true,
      terminalRunId: true,
      watching: true,
      wakeKey: true,
      wakeRunId: true,
    },
  });
  if (
    bindings.some(
      (binding) =>
        binding.stoppedAt != null ||
        (binding.watching &&
          binding.status !== "unverified" &&
          (binding.terminalRunId === null || !isT3TerminalStatus(binding.status))),
    )
  )
    return true;
  const pending = bindings.filter(
    (binding) => binding.wakeKey !== null && binding.wakeRunId !== options.currentRunId,
  );
  if (pending.some((binding) => !binding.wakeRunId)) return true;
  if (!pending.length) return false;
  const carriers = await prisma.run.findMany({
    where: { id: { in: pending.flatMap(({ wakeRunId }) => (wakeRunId ? [wakeRunId] : [])) } },
    select: { id: true, status: true },
  });
  // A completed carrier may itself be returning the peer result. It cannot owe
  // another turn, and the delivery key fences simultaneous returns.
  return pending.some(
    ({ wakeRunId }) =>
      !carriers.some((carrier) => carrier.id === wakeRunId && carrier.status === "completed"),
  );
}
