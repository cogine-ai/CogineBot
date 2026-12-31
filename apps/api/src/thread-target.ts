import { ORPCError } from "@orpc/server";
import type { ArtifactStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import {
  cancelComputerRunWork,
  emitTimingTraceRecord,
  isRunTimingTraceEnabled,
  refreshStaleBoot,
  returnBotMessageOutcome,
  screenLeaseIdForRun,
  toComputerRef,
} from "@rakazo/adapters";
import type {
  Actor,
  GroupMember,
  ImageEdit,
  ImageHandling,
  ImageInputStatus,
  MessageBlock,
  MessageReaction,
  PageReplyContext,
  PageTextContext,
  ReplyPreview,
  RunActivity,
  RunStatus,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  GROUP_MEMBER_MIN,
  isAttachmentImageMimeType,
  MessageBlock as MessageBlockSchema,
  PageTitleSchema,
  runQuotaWaitStateSchema,
  supportsImageEdits,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  callIdFromClientNonce,
  imageEditInstructions,
  isActive,
  isCallClientNonce,
  isConversationalRun,
  isMessagingChannelRun,
  messageBypassesQuotaWait,
  messageBypassesTakeoverWait,
  modelConnectionBlocks,
  pageReplyTaskPrompt,
  projectMessages,
  reduceRunActivities,
  resolveGroupTargetBotIds,
  runFailureError,
  runReadsThreadHistory,
  sanitizeRunErrorDetails,
  THREAD_HIDDEN_RUN_TRIGGERS,
  withPageReplyContext,
} from "@rakazo/core";
import { deriveMessageQuote, messageReplyPreview } from "@rakazo/core/message-quote";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  answerWaitingRunWithTextInTransaction,
  appendEventInTransaction,
  clearEndedRunState,
  createGroupRepos,
  createRepos,
  createThreadMessageInTransaction,
  eligibleWaitingTextAnswer,
  ensureMemberChat,
  expireComputerExecutionLeases,
  findLiveMemberChat,
  groupMemberOrderBy,
  hasPendingMemoryCleanup,
  IsolationError,
  linkOwnerMessageToWork,
  loadThreadAttention,
  lockMemberGrant,
  lockOwnedGroup,
  lockRoutineRetryThread,
  lockSpaceModelSelection,
  Prisma,
  resolveOwnerMessageWork,
  revokePendingRoutineRetries,
  runAsSystem,
  runAsSystemInTransaction,
  sendSubagentReply,
  touchGroupUpdatedAt,
  updateTaskConnectionSelection,
  writeWorkPoolConclusionInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  buildSendPrompt,
  buildUserMessageBlocks,
  resolveGroupSendAttachments,
  resolveSendAttachments,
  stageScreenSelection,
} from "./artifacts.js";
import { lockBotModelSetting } from "./bot-update.js";
import { resolveBusyBotName, toComputerStatus } from "./computer-status.js";
import { withSerializableRetry } from "./serializable-retry.js";
import type { ImageAdmissionConfiguration, ImageAdmissionRun } from "./thread-image-admission.js";
import { assertImageInputStatus, resolveThreadImageInput } from "./thread-image-admission.js";
import { loadMessagePage } from "./thread-message-pages.js";
import { readWorkbenchQuestions } from "./workbench-questions.js";

export type ThreadTarget =
  | {
      kind: "bot";
      botId: string;
      threadId: string;
      bot: Pick<
        Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>,
        "id" | "name" | "computer"
      > & { sharedChat?: boolean; teamAccessKey?: string | null };
      memberGrant?: string;
      sharedChat?: boolean;
      viewerId?: string;
      checkMode?: boolean;
    }
  | {
      kind: "group";
      groupId: string;
      threadId: string;
      groupName: string;
      members: GroupMember[];
      memberBotIds: string[];
    };

const THREAD_MESSAGE_PAGE_SIZE = 100;
const RUNS_NEEDING_CONTINUE = new Set(["queued", "waiting_takeover"]);

const STEERABLE_RUN_STATUSES = new Set(["queued", "leased", "running", "waiting_takeover"]);
export function steersUserMessage(run: { status: string; trigger?: string | null }) {
  return STEERABLE_RUN_STATUSES.has(run.status) && isConversationalRun(run.trigger);
}

function holdsThreadMessage(run: { status: string; trigger?: string | null }): boolean {
  if (run.status === "waiting_limit") return !messageBypassesQuotaWait(run);
  return STEERABLE_RUN_STATUSES.has(run.status) && !messageBypassesTakeoverWait(run);
}

function selectHeldRun<Run extends { status: string; trigger?: string | null }>(
  runs: Run[],
  directChat: boolean,
): Run | undefined {
  const held = runs.filter(
    (run) =>
      holdsThreadMessage(run) &&
      (!directChat || isConversationalRun(run.trigger) || run.trigger === "created"),
  );
  return held.find(steersUserMessage) ?? held[0];
}

type MentionTargetInput = string | { kind: "bot" | "group" | "routine" | "connector"; id: string };

function splitMentionTargets(mentions: MentionTargetInput[] | undefined) {
  const botMentionIds = new Set<string>();
  const groupMentionIds = new Set<string>();
  const routineMentionIds = new Set<string>();
  const connectorMentionIds = new Set<string>();
  for (const mention of mentions ?? []) {
    if (typeof mention === "string") {
      botMentionIds.add(mention);
      continue;
    }
    if (mention.kind === "bot") botMentionIds.add(mention.id);
    if (mention.kind === "group") groupMentionIds.add(mention.id);
    if (mention.kind === "routine") routineMentionIds.add(mention.id);
    if (mention.kind === "connector") connectorMentionIds.add(mention.id);
  }
  return {
    botMentionIds: [...botMentionIds],
    groupMentionIds: [...groupMentionIds],
    routineMentionIds: [...routineMentionIds],
    connectorMentionIds: [...connectorMentionIds],
  };
}

async function resolveOwnedConnectorDisplayNames(
  tx: Prisma.TransactionClient,
  actor: Actor,
  connectionIds: string[],
) {
  if (!connectionIds.length) return [];
  const rows = await tx.connection.findMany({
    where: {
      id: { in: connectionIds },
      spaceId: actor.spaceId,
      userId: actor.userId,
      status: "connected",
    },
    select: { id: true, displayName: true },
  });
  if (rows.length !== connectionIds.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row.displayName]));
  return connectionIds.map((id) => byId.get(id) ?? "connector");
}

function sendRunClientNonce(
  clientNonce: string | undefined,
  messageId: string,
  botId?: string,
): string | undefined {
  if (!clientNonce) return undefined;
  return botId ? `send:${messageId}:${botId}` : `send:${messageId}`;
}

async function enqueueRunsNeedingContinue(
  jobs: JobPublisher,
  runs: Array<{ id: string; status: string }>,
) {
  await Promise.all(
    runs
      .filter((run) => RUNS_NEEDING_CONTINUE.has(run.status))
      .map((run) =>
        jobs.enqueue(runContinueJob(run.id)).catch((error) => {
          // The queued run is durable; the reconciler repairs a missed immediate wake.
          getLogger().error("thread send enqueue", error);
        }),
      ),
  );
}

async function findSendReceipt(prisma: PrismaClient, threadId: string, clientNonce: string) {
  return prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce } },
    include: { sourceRuns: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
}

async function replayExistingSend(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  threadId: string,
  clientNonce: string | undefined,
) {
  if (!clientNonce) return null;
  const message = await findSendReceipt(deps.prisma, threadId, clientNonce);
  if (!message) return null;
  const receiptEvent = await deps.prisma.event.findFirst({
    where: {
      threadId,
      type: "thread.message.created",
      payload: { path: ["messageId"], equals: message.id },
    },
    orderBy: { seq: "desc" },
    select: { payload: true, seq: true },
  });
  const receiptRunIds = sendEventRunIds(receiptEvent?.payload);
  const receiptRuns = receiptRunIds.length
    ? await deps.prisma.run.findMany({ where: { id: { in: receiptRunIds } } })
    : [];
  const receiptRunById = new Map(receiptRuns.map((run) => [run.id, run]));
  const orderedReceiptRuns = receiptRunIds.flatMap((id) => {
    const run = receiptRunById.get(id);
    return run ? [run] : [];
  });
  const linkedRun =
    message.sourceRuns[0] ??
    (message.runId ? await deps.prisma.run.findUnique({ where: { id: message.runId } }) : null);
  const payload = receiptEvent?.payload;
  const modelRequired =
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.modelRequired === true;
  if (!linkedRun && orderedReceiptRuns.length === 0 && !modelRequired) return null;
  const runs = orderedReceiptRuns.length
    ? orderedReceiptRuns
    : message.sourceRuns.length
      ? message.sourceRuns
      : linkedRun
        ? [linkedRun]
        : [];
  await enqueueRunsNeedingContinue(deps.jobs, runs);
  const latestEvent = await deps.prisma.event.findFirst({
    where: { threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  if (latestEvent) {
    await deps.events.notify(threadId, latestEvent.seq).catch((error) => {
      // Subscribers catch up from the durable event cursor after a missed realtime wake.
      getLogger().error("thread send realtime notification", error);
    });
  }
  return sendResult(message, runs, receiptEvent?.seq, modelRequired);
}

function sendEventRunIds(payload: Prisma.JsonValue | undefined): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const runIds = (payload as { runIds?: unknown }).runIds;
  return Array.isArray(runIds) ? runIds.filter((id): id is string => typeof id === "string") : [];
}

function sendResult(
  message: { seq: number; blocks?: Prisma.JsonValue },
  runs: Array<{ id: string; taskId: string }>,
  eventSeq?: number,
  modelRequired = false,
) {
  const first = runs[0];
  if (!first && !modelRequired) throw new IsolationError("Send did not create a run");
  const blocks = Array.isArray(message.blocks) ? (message.blocks as MessageBlock[]) : [];
  // A replay describes the message already committed under this nonce.
  const deliveredImageHandling = blocks.some((block) => block.kind === "image")
    ? ("confirm" as const)
    : blocks.some((block) => block.kind === "file" && isAttachmentImageMimeType(block.mimeType))
      ? ("file" as const)
      : undefined;
  return {
    ...(first ? { taskId: first.taskId, runId: first.id } : { modelRequired: true as const }),
    seq: message.seq,
    ...(eventSeq !== undefined ? { eventSeq } : {}),
    runIds: runs.map((run) => run.id),
    ...(deliveredImageHandling ? { deliveredImageHandling } : {}),
  };
}

export async function cancelSupersededQueuedRuns(
  tx: Prisma.TransactionClient,
  input: { threadId: string; botIds: string[]; keepRunIds: string[] },
) {
  const superseded = await tx.run.findMany({
    where: {
      threadId: input.threadId,
      botId: { in: input.botIds },
      status: "queued",
      OR: [{ trigger: "user", sourceMessage: { role: "user" } }, { trigger: "reaction" }],
      id: { notIn: input.keepRunIds },
    },
    select: { id: true, taskId: true },
  });
  if (superseded.length === 0) return;
  const now = new Date();
  const cancelled = await tx.run.updateManyAndReturn({
    where: { id: { in: superseded.map((run) => run.id) }, status: "queued" },
    data: { status: "cancelled", completedAt: now },
    select: { id: true, userId: true, spaceId: true, taskId: true },
  });
  if (cancelled.length === 0) return;
  await clearEndedRunState(tx, cancelled);
  await tx.task.updateMany({
    where: { id: { in: cancelled.map((run) => run.taskId) } },
    data: { status: "cancelled" },
  });
}

async function lockAndLoadGroupMembers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "group" }>,
) {
  await lockOwnedGroup(tx, actor, target.groupId);
  const group = await tx.chatGroup.findFirst({
    where: {
      id: target.groupId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      archivedAt: null,
      thread: { id: target.threadId },
    },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: { bot: { select: { id: true, name: true, color: true } } },
        orderBy: groupMemberOrderBy,
      },
    },
  });
  if (!group || group.members.length < GROUP_MEMBER_MIN) throw new IsolationError();
  return group.members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
  }));
}

/** Reads and reconnects cannot grant access. Only explicit chat entry points may do so. */
export async function resolveChatTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string },
  options: { includeArchived?: boolean; openMember?: "private" | "any" } = {},
): Promise<ThreadTarget> {
  try {
    const original = await resolveThreadTarget(prisma, actor, input, options);
    if (original.kind === "bot") {
      if (original.bot.teamAccessKey && original.bot.sharedChat) throw new IsolationError();
      // Sharing can start or resume between resolving the private chat and committing.
      original.checkMode = true;
    }
    return original;
  } catch (error) {
    if (!(error instanceof IsolationError) || !input.botId) throw error;
    const live = await findLiveMemberChat(prisma, actor, input.botId);
    if (!live && !options.openMember) throw error;
    const { bot, thread, memberGrant } =
      live ??
      (await ensureMemberChat(prisma, actor, input.botId, {
        allowShared: options.openMember === "any",
      }));
    return {
      kind: "bot",
      botId: bot.id,
      threadId: thread.id,
      memberGrant,
      viewerId: actor.userId,
      sharedChat: bot.sharedChat,
      bot: { id: bot.id, name: bot.name, computer: null },
    };
  }
}

/** A grantless draft may have been composed privately before a switch to shared chat. */
export async function resolveChatAction(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; memberGrant?: string },
  options: { includeArchived?: boolean; allowPrivateOpen?: boolean } = {},
) {
  const implicitPrivate = options.allowPrivateOpen && !input.memberGrant;
  const target = await resolveChatTarget(prisma, actor, input, {
    includeArchived: options.includeArchived,
    openMember: implicitPrivate ? "private" : undefined,
  }).catch((error) => {
    if (error instanceof IsolationError) throw new ORPCError("FORBIDDEN");
    throw error;
  });
  if (
    target.kind === "bot" &&
    input.memberGrant !== target.memberGrant &&
    !(implicitPrivate && !target.sharedChat)
  )
    throw new ORPCError("FORBIDDEN");
  return target;
}

export async function resolveThreadTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string },
  options: { includeArchived?: boolean } = {},
): Promise<ThreadTarget> {
  const repos = createRepos(prisma);
  const groupRepos = createGroupRepos(prisma);
  if (input.botId) {
    const bot = await repos.getBot(actor, input.botId, options);
    if (!bot.thread) throw new IsolationError();
    return {
      kind: "bot",
      botId: bot.id,
      threadId: bot.thread.id,
      viewerId: actor.userId,
      bot,
    };
  }
  if (input.groupId) {
    const group = await groupRepos.getGroupTarget(actor, input.groupId);
    if (!group.thread) throw new IsolationError();
    const members = group.members.map((member) => ({
      botId: member.bot.id,
      name: member.bot.name,
      color: member.bot.color,
      status: member.bot.runs[0]?.status ?? "idle",
    }));
    return {
      kind: "group",
      groupId: group.id,
      threadId: group.thread.id,
      groupName: group.name,
      members,
      memberBotIds: members.map((member) => member.botId),
    };
  }
  throw new IsolationError();
}

export async function threadHead(prisma: PrismaClient, target: ThreadTarget) {
  const latest = await prisma.event.findFirst({
    where: { threadId: target.threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return { threadId: target.threadId, cursor: latest?.seq ?? -1 };
}

export async function threadSnapshot(
  deps: { prisma: PrismaClient; sandbox?: SandboxProvider; events?: ThreadEvents },
  target: ThreadTarget,
  {
    includeRunActivity,
    includeWaitingQuestions,
  }: {
    includeRunActivity?: boolean;
    includeWaitingQuestions?: boolean;
  } = {},
): Promise<ThreadSnapshot> {
  const eventTypes = [
    "thread.progress",
    "thread.subagent",
    "agent.tool.called",
    "agent.tool.completed",
    ...(includeRunActivity ? ["run.started", "run.activity", "thread.message.created"] : []),
  ];
  // Lock the thread row so messages, the event cursor, active runs, and live
  // progress are read from one consistent commit. A torn Promise.all can
  // otherwise advance the client cursor past thread.message.created while the
  // ask message page still omits it — leaving waiting_input with no AskCard.
  if (target.kind === "bot") {
    let computer = target.bot.computer;
    if (!target.memberGrant && computer && (await refreshStaleBoot(deps, computer))) {
      // Recovery can race a switch. Follow the bot's current assignment within the same Space.
      computer = await deps.prisma.computer.findFirst({
        where: {
          spaceId: computer.spaceId,
          bots: { some: { id: target.botId, archivedAt: null } },
        },
      });
    }
    const [busyBotName, core] = await Promise.all([
      resolveBusyBotName(deps.prisma, {
        computerId: computer?.id,
        botId: target.botId,
        botName: target.bot.name,
      }),
      deps.prisma.$transaction(
        async (tx) => {
          const [cleanupState] = await tx.$queryRaw<
            Array<{
              memberGrant: string | null;
              memoryCleanupUnconfirmed: boolean;
              memoryCleanupIntents: Prisma.JsonValue;
              historyCompactionGeneration: number;
            }>
          >`
            SELECT id, "memberGrant", "memoryCleanupUnconfirmed", "memoryCleanupIntents", "historyCompactionGeneration" FROM threads WHERE id = ${target.threadId} FOR SHARE
          `;
          if (target.sharedChat) {
            if (
              !cleanupState ||
              !(await tx.teamReader.findFirst({
                where: {
                  threadId: target.threadId,
                  userId: target.viewerId,
                  grant: target.memberGrant,
                },
              }))
            )
              throw new IsolationError();
          } else if (target.memberGrant && cleanupState?.memberGrant !== target.memberGrant)
            throw new IsolationError();
          // Sender names require a scoped system read. Do it outside the parallel tenant queries.
          const page = loadMessagePage(
            tx,
            target.threadId,
            undefined,
            THREAD_MESSAGE_PAGE_SIZE,
            undefined,
            false,
            false,
            target,
          );
          if (target.sharedChat) await page;
          const [messagePage, last, waitingRuns, busyOrFailed, quotaRuns, poolRuns, attention] =
            await Promise.all([
              page,
              tx.event.findFirst({
                where: { threadId: target.threadId },
                orderBy: { seq: "desc" },
                select: { seq: true },
              }),
              // Waiting asks win over a concurrent busy run, including peer bot_message
              // and ticket runs. Busy ticket work stays off the transcript below.
              tx.run.findMany({
                where: {
                  botId: target.botId,
                  threadId: target.threadId,
                  status: { in: ["waiting_input", "waiting_takeover"] },
                },
                // Single-prompt clients use activeRuns to choose their answer target.
                take: includeWaitingQuestions ? undefined : 1,
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              }),
              tx.run.findFirst({
                where: {
                  botId: target.botId,
                  threadId: target.threadId,
                  trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
                  status: { in: [...ACTIVE_RUN_STATUSES, "failed"] },
                },
                // The id tiebreak keeps ordering deterministic under equal
                // timestamps, matching the supersession probe below.
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              }),
              tx.run.findMany({
                where: {
                  botId: target.botId,
                  threadId: target.threadId,
                  trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
                  status: "waiting_limit",
                },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              }),
              tx.run.findMany({
                where: {
                  botId: target.botId,
                  threadId: target.threadId,
                  trigger: WORK_POOL_TRIGGER,
                  status: { in: [...ACTIVE_RUN_STATUSES] },
                },
                orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              }),
              loadThreadAttention(tx, [target.threadId]),
            ]);
          const poolRun = poolRuns.find((run) => run.status === "running") ?? poolRuns[0];
          const run =
            waitingRuns[0] ??
            (busyOrFailed && busyOrFailed.status !== "failed"
              ? busyOrFailed
              : (poolRun ?? busyOrFailed));
          // A failed run is only the thread's word while it is still the newest
          // terminal run; otherwise a stale failure would resurface in the
          // composer error strip on every load, forever. Instead of comparing
          // timestamps (equal createdAt values reverse under gt/gte), ask for
          // the newest terminal run under the same deterministic ordering and
          // check whether it is this failure.
          const newestTerminal =
            run?.status === "failed"
              ? await tx.run.findFirst({
                  where: {
                    botId: target.botId,
                    threadId: target.threadId,
                    // Peer bot_message and background failures must not bury a user-visible failure.
                    trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
                    status: { in: ["failed", "completed", "cancelled"] },
                  },
                  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                  select: { id: true },
                })
              : null;
          const currentRun = run?.status === "failed" && newestTerminal?.id !== run.id ? null : run;
          const concurrentRuns =
            currentRun?.trigger === WORK_POOL_TRIGGER &&
            (currentRun.status === "waiting_input" || currentRun.status === "waiting_takeover")
              ? await tx.run.findMany({
                  where: {
                    botId: target.botId,
                    threadId: target.threadId,
                    trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
                    status: { in: ["queued", "leased", "running"] },
                  },
                  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                })
              : [];
          const liveRun =
            concurrentRuns.find(({ status }) => status === "running") ??
            concurrentRuns[0] ??
            currentRun;
          const liveEvents =
            liveRun &&
            liveRun.trigger !== WORK_POOL_TRIGGER &&
            liveRun.status !== "waiting_limit" &&
            isActive(liveRun.status as RunStatus)
              ? await tx.event.findMany({
                  where: {
                    threadId: target.threadId,
                    runId: liveRun.id,
                    type: { in: eventTypes },
                  },
                  orderBy: { seq: "asc" },
                })
              : [];
          return {
            messagePage,
            last,
            clearGeneration: cleanupState?.historyCompactionGeneration ?? 0,
            run: currentRun,
            supplementalRuns: [
              ...concurrentRuns,
              // Each waiting task can have its own question. Pool runs are already included below.
              ...waitingRuns.filter(
                (row) => row.status === "waiting_input" && row.trigger !== WORK_POOL_TRIGGER,
              ),
              ...quotaRuns,
              ...poolRuns,
            ],
            liveRun,
            liveEvents,
            attention,
            cleanupUnconfirmed: cleanupState?.memoryCleanupUnconfirmed === true,
            cleanupPending: hasPendingMemoryCleanup(
              cleanupState?.memoryCleanupIntents ?? [],
              cleanupState?.historyCompactionGeneration ?? 0,
            ),
          };
        },
        { timeout: 15_000, maxWait: 5_000 },
      ),
    ]);
    const run = core.run ? mapRun(core.run) : null;
    // Keep the action/error primary while exposing other waits the user can still stop.
    const supplementalRuns = core.supplementalRuns
      .filter((waiting) => waiting.id !== run?.id)
      .map(mapRun);
    const activeRuns = run && isActive(run.status) ? [run, ...supplementalRuns] : supplementalRuns;
    return {
      botId: target.botId,
      threadId: target.threadId,
      ...(target.memberGrant && { memberGrant: target.memberGrant }),
      ...(target.sharedChat && { sharedChat: true as const }),
      ...(core.cleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
      memoryCleanupPending: core.cleanupPending,
      clearGeneration: core.clearGeneration,
      cursor: core.last?.seq ?? -1,
      messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents),
      olderCursor: core.messagePage.olderCursor,
      run,
      ...(includeRunActivity
        ? {
            runActivities: projectRunActivities(
              core.liveEvents,
              core.liveRun ? [core.liveRun] : [],
            ),
          }
        : {}),
      ...(supplementalRuns.length ? { activeRuns } : {}),
      attentionMessageId: core.attention.get(target.threadId)?.attentionMessageId ?? null,
      answerableApprovalMessageIds:
        core.attention.get(target.threadId)?.answerableApprovalMessageIds ?? [],
      ...(!target.memberGrant && {
        computer: toComputerStatus(target.botId, computer, busyBotName, deps.sandbox),
      }),
    };
  }

  const core = await deps.prisma.$transaction(
    async (tx) => {
      const [cleanupState] = await tx.$queryRaw<
        Array<{
          memoryCleanupUnconfirmed: boolean;
          memoryCleanupIntents: Prisma.JsonValue;
          historyCompactionGeneration: number;
        }>
      >`
            SELECT id, "memoryCleanupUnconfirmed", "memoryCleanupIntents", "historyCompactionGeneration" FROM threads WHERE id = ${target.threadId} FOR SHARE
          `;
      const [messagePage, last, activeRuns, recentTerminals, attention] = await Promise.all([
        loadMessagePage(tx, target.threadId, undefined, THREAD_MESSAGE_PAGE_SIZE),
        tx.event.findFirst({
          where: { threadId: target.threadId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        }),
        tx.run.findMany({
          where: {
            threadId: target.threadId,
            status: { in: [...ACTIVE_RUN_STATUSES] },
            // Waiting peer and ticket asks stay answerable. Busy ticket runs stay off
            // the transcript; only their waiting_input / waiting_takeover states surface.
            OR: [
              { trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] } },
              { status: { in: ["waiting_input", "waiting_takeover"] } },
            ],
          },
          orderBy: { createdAt: "desc" },
        }),
        // Recently updated terminals (completion bumps updatedAt). pickLatestTerminalRun then
        // ranks by completedAt ?? createdAt so null timestamps cannot revive a stale failure.
        tx.run.findMany({
          where: {
            threadId: target.threadId,
            trigger: { notIn: [...THREAD_HIDDEN_RUN_TRIGGERS] },
            status: { in: ["failed", "completed", "cancelled"] },
          },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: 50,
        }),
        loadThreadAttention(tx, [target.threadId]),
      ]);
      const liveRunIds = activeRuns
        .filter((run) => run.status !== "waiting_limit")
        .map((run) => run.id);
      const liveEvents =
        liveRunIds.length > 0
          ? await tx.event.findMany({
              where: {
                threadId: target.threadId,
                runId: { in: liveRunIds },
                type: { in: eventTypes },
              },
              orderBy: { seq: "asc" },
            })
          : [];
      return {
        messagePage,
        last,
        activeRuns,
        terminalRun: pickLatestTerminalRun(recentTerminals),
        liveEvents,
        attention,
        cleanupUnconfirmed: cleanupState?.memoryCleanupUnconfirmed === true,
        cleanupPending: hasPendingMemoryCleanup(
          cleanupState?.memoryCleanupIntents ?? [],
          cleanupState?.historyCompactionGeneration ?? 0,
        ),
      };
    },
    { timeout: 15_000, maxWait: 5_000 },
  );
  const primaryActiveRun = pickPrimaryActiveRun(core.activeRuns);
  return {
    groupId: target.groupId,
    groupName: target.groupName,
    members: target.members,
    threadId: target.threadId,
    ...(core.cleanupUnconfirmed ? { memoryCleanupUnconfirmed: true as const } : {}),
    memoryCleanupPending: core.cleanupPending,
    cursor: core.last?.seq ?? -1,
    messages: messagesWithLiveEvents(core.messagePage.messages, core.liveEvents),
    olderCursor: core.messagePage.olderCursor,
    // Match the live reducer: a failed latest terminal stays in run even while siblings are
    // still active or start late. A newer completed/cancelled terminal clears it.
    run:
      core.terminalRun?.status === "failed"
        ? mapRun(core.terminalRun)
        : primaryActiveRun
          ? mapRun(primaryActiveRun)
          : null,
    activeRuns: core.activeRuns.map(mapRun),
    ...(includeRunActivity
      ? {
          runActivities: projectRunActivities(core.liveEvents, core.activeRuns),
        }
      : {}),
    attentionMessageId: core.attention.get(target.threadId)?.attentionMessageId ?? null,
    answerableApprovalMessageIds:
      core.attention.get(target.threadId)?.answerableApprovalMessageIds ?? [],
  };
}

/**
 * Prefer a waiting ask/takeover over a merely-busy run for the group's headline
 * `run` field, even when the busy run started more recently — createdAt-desc
 * ordering alone would let a fresh busy run for one bot bury an older waiting
 * card for another. `activeRuns` still carries every active run regardless of
 * which one is picked here, so nothing is hidden from the client, only the
 * single-run summary field.
 */
function pickPrimaryActiveRun<T extends { status: string }>(runs: readonly T[]): T | undefined {
  return (
    runs.find((run) => run.status === "waiting_input" || run.status === "waiting_takeover") ??
    runs[0]
  );
}

/** Latest terminal by end time (completedAt, else createdAt), then createdAt, then id. */
function pickLatestTerminalRun<T extends { id: string; createdAt: Date; completedAt: Date | null }>(
  runs: T[],
): T | null {
  if (runs.length === 0) return null;
  return runs.reduce((best, run) => {
    const bestEnd = (best.completedAt ?? best.createdAt).getTime();
    const runEnd = (run.completedAt ?? run.createdAt).getTime();
    if (runEnd !== bestEnd) return runEnd > bestEnd ? run : best;
    if (run.createdAt.getTime() !== best.createdAt.getTime()) {
      return run.createdAt > best.createdAt ? run : best;
    }
    return run.id > best.id ? run : best;
  });
}

function messagesWithLiveEvents(
  persisted: ThreadSnapshot["messages"],
  liveEvents: Parameters<typeof projectMessages>[0],
) {
  const live = projectMessages(
    liveEvents.filter((event) => event.type !== "thread.message.created"),
  ).filter((message) => {
    if (message.blocks.some((block) => block.kind === "progress" || block.kind === "steps")) {
      return true;
    }
    if (!message.id.startsWith("subagent:")) return false;
    return !persisted.some((row) =>
      row.blocks.some(
        (block) => block.kind === "subagent" && message.id === `subagent:${block.agentId}`,
      ),
    );
  });
  return [...persisted, ...live];
}

function projectRunActivities(
  events: Parameters<typeof projectMessages>[0],
  runs: { id: string; status: string; leaseFence: number }[],
): RunActivity[] {
  const attempts = new Map(
    runs.filter((run) => run.status === "running").map((run) => [run.id, run.leaseFence]),
  );
  let activities: RunActivity[] = [];
  for (const event of events) {
    if (event.runId && attempts.has(event.runId)) {
      activities = reduceRunActivities(activities, event, attempts.get(event.runId));
    }
  }
  return activities;
}

function mapRun(run: {
  id: string;
  botId: string;
  threadId: string;
  taskId: string;
  status: string;
  trigger: string;
  routineId: string | null;
  modelProvider: string | null;
  modelId: string | null;
  modelCredentialId?: string | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  quotaWait: Prisma.JsonValue;
}) {
  const diagnostic =
    run.trigger === WORK_POOL_TRIGGER
      ? null
      : run.status === "failed"
        ? runFailureError(
            { type: "run.failed", payload: { error: run.error } },
            { preserveDetails: true },
          )
        : run.error;
  const quotaWait =
    run.status === "waiting_limit"
      ? runQuotaWaitStateSchema.safeParse(run.quotaWait).data
      : undefined;
  return {
    id: run.id,
    botId: run.botId,
    threadId: run.threadId,
    taskId: run.taskId,
    status: run.status as never,
    trigger: run.trigger as never,
    routineId: run.routineId ?? null,
    modelProvider: run.modelProvider,
    modelId: run.modelId,
    modelCredentialId: run.modelCredentialId ?? null,
    // Clean the complete diagnostic before applying the same budget as live events.
    error: diagnostic == null ? null : sanitizeRunErrorDetails(diagnostic),
    startedAt: run.startedAt?.toISOString() ?? null,
    completedAt: run.completedAt?.toISOString() ?? null,
    createdAt: run.createdAt.toISOString(),
    ...(quotaWait ? { quotaWaitUntil: quotaWait.until } : {}),
    ...(quotaWait?.waitingForComputer ? { quotaWaitForComputer: true as const } : {}),
  };
}

/** Serialize admission with a model switch on an already-selected recipient Run. */
async function lockImageRecipients(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threadId: string,
  botIds: string[],
) {
  // Do not hold a Bot row while waiting for a finalizer that updates it after locking the thread.
  for (const botId of [...botIds].sort()) await lockBotModelSetting(tx, botId);
  await lockSpaceModelSelection(tx, actor, "read");
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM runs WHERE "threadId" = ${threadId} AND status IN (${Prisma.join([...ACTIVE_RUN_STATUSES])}) FOR UPDATE`;
}

function waitingReplyRuns<Run extends { id: string; status: string }>(
  runs: Run[],
  replyQuestionRunId?: string | null,
  linkedRunIds?: ReadonlySet<string>,
) {
  return runs.filter(
    (run) =>
      run.status === "waiting_input" &&
      (replyQuestionRunId ? run.id === replyQuestionRunId : (linkedRunIds?.has(run.id) ?? true)),
  );
}

function namedWaitingRun(runs: ImageAdmissionRun[], text: string): string | undefined {
  const tokens = new Set(text.toLowerCase().split(/[^\p{L}\p{N}_-]+/u));
  const matches = runs.filter(
    (run) =>
      (run.status === "waiting_input" ||
        run.status === "waiting_takeover" ||
        run.status === "waiting_limit") &&
      tokens.has(run.id.toLowerCase()),
  );
  return matches.length === 1 ? matches[0]?.id : undefined;
}

/** Use exactly the waiting answers, steering recipient, or next turn selected by send. */
async function imageRecipientAdmission(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threadId: string,
  text: string | undefined,
  botId: string,
  runs: ImageAdmissionRun[],
  configuration: ImageAdmissionConfiguration | undefined,
  options: {
    directChat?: boolean;
    lockConnection?: boolean;
    replyQuestion?: { runId: string; messageId: string };
    linkedWork?: Awaited<ReturnType<typeof resolveOwnerMessageWork>>;
  },
) {
  const { directChat = false, lockConnection, replyQuestion, linkedWork } = options;
  const answered: ImageAdmissionRun[] = [];
  for (const run of waitingReplyRuns(runs, replyQuestion?.runId, linkedWork?.runIds)) {
    if (
      await eligibleWaitingTextAnswer(tx, {
        spaceId: actor.spaceId,
        threadId,
        runId: run.id,
        answeredByUserId: actor.userId,
        answer: text ?? "",
        replyToMessageId: replyQuestion?.messageId,
        targetsWaitingRun: linkedWork?.namedWaitingRunId === run.id,
      })
    )
      answered.push(run);
  }
  const active = selectHeldRun(
    linkedWork ? runs.filter((run) => linkedWork.runIds.has(run.id)) : runs,
    directChat,
  );
  const receivesPrivateInput =
    active &&
    (steersUserMessage(active) ||
      (active.status === "waiting_limit" &&
        active.trigger !== "messaging" &&
        isConversationalRun(active.trigger))) &&
    !isMessagingChannelRun(
      active.trigger,
      active.sourceMessage?.blocks as MessageBlock[] | undefined,
    );
  const recipients = answered.length ? answered : [receivesPrivateInput ? active : undefined];
  let status: ImageInputStatus = "supported";
  let modelPin: Awaited<ReturnType<typeof resolveThreadImageInput>>["modelPin"];
  for (const run of recipients) {
    const result = await resolveThreadImageInput(
      tx,
      actor,
      botId,
      run,
      configuration,
      lockConnection,
    );
    if (result.status === "unsupported") return result;
    if (result.status === "unknown") status = result.status;
    modelPin = result.modelPin;
  }
  return { status, modelPin };
}

/** A waiting reply must deliver its images, and history-free Runs need its files too. */
function answerSteersRun(
  run: ImageAdmissionRun,
  blocks: readonly MessageBlock[],
  scripted: boolean | undefined,
) {
  // The scripted runtime resumes directly from the stored answer and cannot
  // consume the same attachment as live input. A steering row would replay it.
  if (scripted) return false;
  return (
    blocks.some((block) => block.kind === "image") ||
    (!runReadsThreadHistory(run.trigger) && blocks.some((block) => block.kind === "file"))
  );
}

function sendAttachmentBlocks(
  blocks: Extract<MessageBlock, { kind: "image" | "file" }>[],
  artifacts: Array<{ id: string; size: number }>,
  handling?: ImageHandling,
  imageEdits?: ImageEdit[],
): Extract<MessageBlock, { kind: "image" | "file" }>[] {
  if (
    imageEdits &&
    (blocks.length !== 1 || blocks[0]?.kind !== "image" || !supportsImageEdits(blocks[0].mimeType))
  ) {
    throw new ORPCError("BAD_REQUEST", { message: "The original image is unavailable." });
  }
  return blocks.map((block) => {
    if (block.kind !== "image") return block;
    if (handling === "file")
      return {
        ...block,
        kind: "file",
        size: artifacts.find((item) => item.id === block.artifactId)!.size,
      };
    return { ...block, imageHandling: "confirm", ...(imageEdits && { imageEdits }) };
  });
}

const imageAdmissionRunSelect = {
  id: true,
  taskId: true,
  botId: true,
  status: true,
  trigger: true,
  modelProvider: true,
  modelId: true,
  modelCredentialId: true,
  thinkingLevel: true,
  modelPinned: true,
  requiresSpaceModelBinding: true,
  leaseFence: true,
  attemptModel: true,
  botSettingsSnapshot: true,
  quotaWait: true,
  sourceMessage: { select: { blocks: true } },
} as const;

async function resolveSendPageContext(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: ThreadTarget,
  context: PageReplyContext | undefined,
): Promise<PageTextContext | undefined> {
  if (!context) return undefined;
  const page = await tx.page.findFirst({
    where: {
      id: context.pageId,
      userId: actor.userId,
      spaceId: actor.spaceId,
      ...(target.kind === "group"
        ? { groupId: target.groupId }
        : { botId: target.botId, groupId: null }),
    },
    select: { id: true, title: true },
  });
  if (!page)
    throw new ORPCError("NOT_FOUND", {
      message: "This page isn't available",
      data: { reason: "page_context_unavailable" },
    });
  return { pageId: page.id, title: PageTitleSchema.parse(page.title) };
}

function pendingQuestionReply(
  message: { id: string; runId: string | null },
  blocks: readonly MessageBlock[],
) {
  if (message.runId && blocks.some((block) => block.kind === "ask" && block.status === "pending"))
    return { runId: message.runId, messageId: message.id };
}

export async function threadImageInputStatus(
  deps: { prisma: PrismaClient; imageAdmission?: ImageAdmissionConfiguration },
  actor: Actor,
  target: ThreadTarget | { kind: "draftGroup"; members: Array<{ botId: string; name: string }> },
  input: {
    text?: string;
    mentions?: MentionTargetInput[];
    pageContext?: PageReplyContext;
    replyToMessageId?: string;
  },
): Promise<{ status: ImageInputStatus; botId?: string }> {
  const pageContext =
    target.kind === "draftGroup"
      ? undefined
      : await resolveSendPageContext(deps.prisma, actor, target, input.pageContext);
  const answerText = pageContext
    ? withPageReplyContext(input.text ?? "", pageContext).trim()
    : input.text;
  const botIds =
    target.kind === "bot"
      ? [target.botId]
      : resolveGroupTargetBotIds({
          text: input.text ?? "",
          members: target.members.map((member) => ({ id: member.botId, name: member.name })),
          explicitMentions: splitMentionTargets(input.mentions).botMentionIds,
        });
  const runs =
    target.kind === "draftGroup" || (target.kind === "bot" && target.memberGrant)
      ? []
      : await deps.prisma.run.findMany({
          where: {
            threadId: target.threadId,
            botId: { in: botIds },
            status: { in: [...ACTIVE_RUN_STATUSES] },
          },
          select: imageAdmissionRunSelect,
        });
  const reply =
    target.kind !== "draftGroup" && input.replyToMessageId
      ? await deps.prisma.message.findFirst({
          where: { id: input.replyToMessageId, threadId: target.threadId },
          select: { id: true, runId: true, blocks: true },
        })
      : null;
  const parsed = MessageBlockSchema.array().safeParse(reply?.blocks);
  const replyQuestion =
    reply && parsed.success ? pendingQuestionReply(reply, parsed.data) : undefined;
  const linkedWork =
    target.kind === "bot" && !target.memberGrant && !replyQuestion && input.text?.trim()
      ? await resolveOwnerMessageWork(
          deps.prisma,
          { spaceId: actor.spaceId, userId: actor.userId },
          {
            text: input.text,
            replyRunId: reply?.runId,
            namedWaitingRunId: reply ? undefined : namedWaitingRun(runs, input.text),
          },
        )
      : undefined;
  let unknownBotId: string | undefined;
  for (const botId of botIds) {
    const result =
      target.kind === "draftGroup"
        ? await resolveThreadImageInput(deps.prisma, actor, botId, undefined, deps.imageAdmission)
        : await imageRecipientAdmission(
            deps.prisma,
            actor,
            target.threadId,
            answerText,
            botId,
            runs.filter((run) => run.botId === botId),
            deps.imageAdmission,
            { directChat: target.kind === "bot", replyQuestion, linkedWork },
          );
    if (result.status === "unsupported") return { status: result.status, botId };
    if (result.status === "unknown") unknownBotId ??= botId;
  }
  return unknownBotId ? { status: "unknown", botId: unknownBotId } : { status: "supported" };
}

async function sharedSender(
  tx: Prisma.TransactionClient,
  userId: string,
  replyAuthorId?: string | null,
) {
  const read = () =>
    tx.user.findMany({
      where: { id: { in: replyAuthorId ? [userId, replyAuthorId] : [userId] } },
      select: { id: true, name: true },
    });
  const names =
    replyAuthorId && replyAuthorId !== userId
      ? await runAsSystemInTransaction(tx, "label the quoted teammate in a shared chat", read)
      : await read();
  return {
    authorUserId: userId,
    authorName: names.find((person) => person.id === userId)?.name,
    ...(replyAuthorId && {
      replyAuthorId,
      replyAuthorName: names.find((person) => person.id === replyAuthorId)?.name,
    }),
  };
}

// Call while holding the thread row lock that serializes sends and Stop with mode changes.
export async function assertPrivateBotMode(tx: Prisma.TransactionClient, botId: string) {
  if (
    await tx.bot.findFirst({
      where: { id: botId, sharedChat: true, teamAccessKey: { not: null } },
      select: { id: true },
    })
  )
    throw new IsolationError();
}

export async function sendThreadMessage(
  deps: {
    prisma: PrismaClient;
    events: ThreadEvents;
    jobs: JobPublisher;
    imageAdmission?: ImageAdmissionConfiguration;
    /** New sends are admitted after an existing nonce receipt has been returned. */
    beforeSend?: () => Promise<"model_required" | undefined>;
    prepareRoutines?: () => Promise<
      (tx: Prisma.TransactionClient) => Promise<Array<{ id: string; status: string }>>
    >;
  },
  actor: Actor,
  target: ThreadTarget,
  input: {
    text?: string;
    artifactIds?: string[];
    imageEdit?: { artifactId: string; marks: ImageEdit[] };
    screenSelection?: { threadId: string; contentBase64: string; store: ArtifactStore };
    imageHandling?: ImageHandling;
    mentions?: MentionTargetInput[];
    replyToMessageId?: string;
    replyQuote?: string;
    fromPage?: true;
    pageContext?: PageReplyContext;
    clientNonce?: string;
  },
) {
  const sendStartedPerf = isRunTimingTraceEnabled() ? performance.now() : 0;
  // Live helper IDs are projections, never foreign keys. A stale reply must not
  // enter the missing-parent fallback, ordinary steering, or routine dispatch.
  if (input.replyToMessageId?.startsWith("subagent:")) {
    if (target.kind !== "bot" || target.memberGrant || target.sharedChat)
      throw new ORPCError("FORBIDDEN");
    const text = input.text?.trim();
    if (
      !text ||
      input.artifactIds?.length ||
      input.imageEdit ||
      input.screenSelection ||
      input.mentions?.length ||
      input.replyQuote ||
      input.fromPage ||
      input.pageContext ||
      deps.prepareRoutines ||
      isCallClientNonce(input.clientNonce)
    ) {
      throw new ORPCError("BAD_REQUEST", { data: { reason: "subagent_text_only" } });
    }
    const receipt = await sendSubagentReply(
      deps.prisma,
      {
        spaceId: actor.spaceId,
        userId: actor.userId,
        threadId: target.threadId,
        botId: target.botId,
      },
      {
        agentId: input.replyToMessageId.slice("subagent:".length),
        text,
        clientNonce: input.clientNonce,
      },
    );
    if (!receipt) throw new ORPCError("CONFLICT", { data: { reason: "subagent_unavailable" } });
    if (receipt.eventSeq !== undefined) {
      await deps.events
        .notify(target.threadId, receipt.eventSeq)
        .catch((error) => getLogger().error("subagent reply notification", error));
    }
    return { ...receipt, runIds: [receipt.runId] };
  }
  const selection = input.screenSelection;
  if (
    selection &&
    (target.kind !== "bot" ||
      !target.checkMode ||
      target.memberGrant ||
      target.sharedChat ||
      target.threadId !== selection.threadId)
  )
    throw new ORPCError("FORBIDDEN");
  if (target.kind === "bot" && target.sharedChat && input.clientNonce)
    input = {
      ...input,
      clientNonce: JSON.stringify([actor.userId, target.memberGrant, input.clientNonce]),
    };
  const existing = await replayExistingSend(deps, target.threadId, input.clientNonce);
  if (existing) return existing;
  const beforeSendPerf = isRunTimingTraceEnabled() ? performance.now() : 0;
  const modelRequired = (await deps.beforeSend?.()) === "model_required";
  const edit = input.imageEdit;
  const artifactIds = edit ? [edit.artifactId] : input.artifactIds;
  const editNotes = edit?.marks.map((mark, index) => `${index + 1}. ${mark.note}`).join("\n");
  const taskText = edit
    ? `Edit the attached image with generate_image using latest_attached. A numbered reference guide is supplied automatically. Return the edited image. Keep the framing and all unmarked areas unchanged.\n${imageEditInstructions(edit.marks)}`
    : input.text;
  // An edit needs its own source image. Steering another turn could edit that
  // turn's attachment or consume the notes as an answer to an unrelated question.
  function requireEditTurn(runs: ImageAdmissionRun[]) {
    if (
      edit &&
      (selectHeldRun(runs, target.kind === "bot") || runs.some((r) => r.status === "waiting_input"))
    ) {
      throw new ORPCError("CONFLICT", {
        message: "Wait for the current task to finish, then resend your edits.",
        data: { reason: "image_edit_busy" },
      });
    }
  }
  const beforeSendMs = isRunTimingTraceEnabled() ? performance.now() - beforeSendPerf : 0;
  const createRoutineRuns = await deps.prepareRoutines?.();
  // Live events carry the call id so a spoken turn joins the call card on first
  // paint; without it the bubble shows loose until a refetch reads the nonce.
  const callId = callIdFromClientNonce(input.clientNonce);
  const requestedReplyQuote = input.replyQuote?.trim() || undefined;
  if (requestedReplyQuote && !input.replyToMessageId) {
    throw new ORPCError("BAD_REQUEST", { message: "replyQuote requires replyToMessageId." });
  }

  if (input.pageContext && input.replyToMessageId) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Page context is only valid without a reply target.",
    });
  }

  const screen =
    selection && target.kind === "bot"
      ? await stageScreenSelection(selection.store, actor, target.botId, selection.contentBase64)
      : undefined;

  const commit = () =>
    deps.prisma.$transaction(async (tx) => {
      if (target.kind === "bot" && target.memberGrant) {
        await lockMemberGrant(tx, actor, target.threadId, target.memberGrant);
        if (
          edit ||
          input.mentions?.length ||
          input.pageContext ||
          input.fromPage ||
          callId ||
          createRoutineRuns
        )
          throw new IsolationError();
      }
      const pageContext = await resolveSendPageContext(tx, actor, target, input.pageContext);
      const ownerText = input.text ?? "";
      const composedText =
        editNotes ??
        (pageContext ? withPageReplyContext(ownerText, pageContext).trim() : input.text);
      const waitingAnswer = composedText ?? "";
      let answeredPageContext = pageContext;
      let replyToMessageId: string | undefined;
      let replyQuote: string | undefined;
      let replyQuestionRunId: string | null = null;
      let replyRunId: string | null = null;
      let replyPreview: ReplyPreview | null | undefined;
      let replyAuthorId: string | null | undefined;
      let editSourceFound = false;
      if (input.replyToMessageId) {
        const reply = await tx.message.findFirst({
          where: { id: input.replyToMessageId, threadId: target.threadId },
          select: {
            id: true,
            blocks: true,
            role: true,
            botId: true,
            runId: true,
            ...(target.kind === "bot" && target.sharedChat && { authorUserId: true }),
          },
        });
        // A missing target must not lose the send or retain an unverified id.
        // The empty server-owned quote preserves the unavailable state after reload.
        if (!reply) {
          replyQuote = "";
          replyPreview = null;
        } else {
          replyToMessageId = input.replyToMessageId;
          replyRunId = reply.runId;
          replyAuthorId = reply.authorUserId;
          const parsed = MessageBlockSchema.array().safeParse(reply.blocks);
          replyPreview = null;
          if (parsed.success) {
            if (edit) {
              editSourceFound = parsed.data.some(
                (block) =>
                  block.kind === "image" &&
                  block.artifactId === edit.artifactId &&
                  supportsImageEdits(block.mimeType),
              );
            }
            replyQuestionRunId = pendingQuestionReply(reply, parsed.data)?.runId ?? null;
            replyPreview = messageReplyPreview(
              parsed.data,
              reply.role as ReplyPreview["role"],
              reply.botId ?? undefined,
            );
            // Attachment labels stay in the preview; only selected text is persisted as a quote.
            if (
              !requestedReplyQuote &&
              !replyPreview.attachment &&
              !(input.fromPage && replyPreview.page)
            ) {
              replyQuote = replyPreview.text || undefined;
            }
          }
          // Persist only text derived from the authoritative parent. A
          // mismatch or a derivation failure still sends a plain reply so
          // quote verification cannot lose a message.
          if (requestedReplyQuote && parsed.success) {
            try {
              replyQuote = deriveMessageQuote(
                parsed.data,
                requestedReplyQuote,
                reply.role === "user" ? "plain-text" : "markdown",
              );
            } catch (error) {
              getLogger().error("thread send quote derivation", error);
              replyQuote = undefined;
            }
          }
          // A resumed tool answer uses its stored task prompt, even if the
          // parent is outside the fresh history or the restored session.
          if (reply.role === "bot" && replyPreview?.page && parsed.success) {
            const card = parsed.data.find((block) => block.kind === "page");
            if (card) {
              const title = PageTitleSchema.safeParse(card.title);
              if (title.success) answeredPageContext = { pageId: card.pageId, title: title.data };
            }
          }
        }
      }
      if (edit && !editSourceFound) {
        throw new ORPCError("BAD_REQUEST", { message: "The original image is unavailable." });
      }
      const answerContext = answeredPageContext
        ? {
            taskPrompt: pageReplyTaskPrompt(ownerText, answeredPageContext),
            choiceAnswer: ownerText,
          }
        : {};

      // Routine writers acquire the routine before any thread lock.
      const routineRuns = (await createRoutineRuns?.(tx)) ?? [];
      if (target.kind === "bot") {
        const mentionTargets = splitMentionTargets(input.mentions);
        const crop = screen
          ? await tx.artifact.create({ data: screen.data, select: { id: true } })
          : undefined;
        const { blocks: attachmentBlocks, artifacts } = await resolveSendAttachments(
          { prisma: tx },
          actor,
          target.botId,
          crop ? [crop.id] : artifactIds,
          target.memberGrant ? target.threadId : undefined,
        );
        const connectorNames = await resolveOwnedConnectorDisplayNames(
          tx,
          actor,
          mentionTargets.connectorMentionIds,
        );
        // A private member send always starts a new turn. An earlier run cannot
        // receive steering, answer a question or lend this turn its model pin.
        const loadActiveRuns = () =>
          target.memberGrant
            ? Promise.resolve([])
            : tx.run.findMany({
                where: {
                  threadId: target.threadId,
                  botId: target.botId,
                  status: { in: [...ACTIVE_RUN_STATUSES] },
                },
                select: imageAdmissionRunSelect,
              });
        const needsImageAdmission =
          !modelRequired &&
          input.imageHandling !== "file" &&
          attachmentBlocks.some((block) => block.kind === "image");
        if (needsImageAdmission)
          await lockImageRecipients(tx, actor, target.threadId, [target.botId]);
        const imageRuns = needsImageAdmission ? await loadActiveRuns() : undefined;
        if (imageRuns) requireEditTurn(imageRuns);
        // A crop is a new question, never an answer or a steering message for other work.
        if (screen && imageRuns?.length) {
          throw new ORPCError("CONFLICT", { data: { reason: "screen_chat_busy" } });
        }
        const workScope = { spaceId: actor.spaceId, userId: actor.userId };
        const selectWork = (runs: ImageAdmissionRun[]) =>
          !screen && !target.memberGrant && ownerText.trim()
            ? resolveOwnerMessageWork(tx, workScope, {
                text: ownerText,
                replyRunId,
                namedWaitingRunId: replyToMessageId ? undefined : namedWaitingRun(runs, ownerText),
              })
            : undefined;
        const imageWork = imageRuns ? await selectWork(imageRuns) : undefined;
        const admission = imageRuns
          ? await imageRecipientAdmission(
              tx,
              actor,
              target.threadId,
              waitingAnswer,
              target.botId,
              imageRuns,
              deps.imageAdmission,
              {
                directChat: true,
                lockConnection: true,
                replyQuestion:
                  replyQuestionRunId && replyToMessageId
                    ? { runId: replyQuestionRunId, messageId: replyToMessageId }
                    : undefined,
                linkedWork: imageWork,
              },
            )
          : undefined;
        if (admission) assertImageInputStatus(admission.status, target.botId);
        const modelPin = admission?.modelPin;
        const blocks = buildUserMessageBlocks(
          composedText,
          sendAttachmentBlocks(attachmentBlocks, artifacts, input.imageHandling, edit?.marks),
          pageContext,
        );
        const message = await createThreadMessageInTransaction(tx, {
          threadId: target.threadId,
          role: "user",
          authorUserId: actor.userId,
          blocks,
          replyToMessageId,
          replyQuote,
          clientNonce: input.clientNonce,
        });
        // The nextMessageSeq update holds the thread lock through commit.
        // A mode change rolls back both the message and its sequence number.
        if (target.checkMode) await assertPrivateBotMode(tx, target.botId);
        const userEvent = {
          messageId: message.id,
          messageSeq: message.seq,
          role: "user",
          ...(target.sharedChat && (await sharedSender(tx, actor.userId, replyAuthorId))),
          blocks,
          callId,
          replyToMessageId,
          replyQuote,
          replyPreview,
        };
        if (modelRequired) {
          const receipt = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            payload: { ...userEvent, modelRequired: true },
          });
          const guidance = await createThreadMessageInTransaction(tx, {
            threadId: target.threadId,
            role: "bot",
            blocks: modelConnectionBlocks,
          });
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            payload: {
              messageId: guidance.id,
              messageSeq: guidance.seq,
              role: "bot",
              blocks: modelConnectionBlocks,
            },
          });
          return { message, runs: [], eventSeq: receipt.seq, notifySeq: event.seq, routineRuns };
        }
        const activeRuns = imageRuns ?? (await loadActiveRuns());
        const linkedWork = imageRuns ? imageWork : await selectWork(activeRuns);
        if (linkedWork) await linkOwnerMessageToWork(tx, workScope, message.id, linkedWork);
        const answered: typeof activeRuns = [];
        const eligible = waitingReplyRuns(activeRuns, replyQuestionRunId, linkedWork?.runIds);
        for (const run of eligible) {
          if (
            await answerWaitingRunWithTextInTransaction(tx, {
              spaceId: actor.spaceId,
              threadId: target.threadId,
              runId: run.id,
              answeredByUserId: actor.userId,
              answer: waitingAnswer,
              ...answerContext,
              ...(callId ? { fromCall: true } : {}),
              answerSourceMessageId: message.id,
              beforeMessageSeq: message.seq,
              replyToMessageId: replyQuestionRunId ? replyToMessageId : undefined,
              targetsWaitingRun: linkedWork?.namedWaitingRunId === run.id,
            })
          ) {
            answered.push({ ...run, status: "queued" });
            await updateTaskConnectionSelection(tx, actor, run.taskId, [
              mentionTargets.connectorMentionIds,
            ]);
            // An implicit answer can match only the latest ordinary question card.
            break;
          }
        }
        if (answered.length) {
          for (const run of answered.filter((item) =>
            answerSteersRun(item, blocks, deps.imageAdmission?.scripted),
          ))
            await tx.steeringMessage.create({
              data: {
                messageId: message.id,
                botId: target.botId,
                userId: actor.userId,
                runId: run.id,
              },
            });
          const primary = answered[0];
          if (!primary) throw new IsolationError();
          await tx.message.update({ where: { id: message.id }, data: { runId: primary.id } });
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: primary.id,
            payload: { ...userEvent, runIds: answered.map((run) => run.id) },
          });
          return { message, runs: answered, eventSeq: event.seq, routineRuns };
        }
        const active = target.memberGrant
          ? undefined
          : selectHeldRun(
              linkedWork ? activeRuns.filter((run) => linkedWork.runIds.has(run.id)) : activeRuns,
              true,
            );
        if (active) {
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId: target.botId,
              userId: actor.userId,
              runId: !modelPin && steersUserMessage(active) ? active.id : null,
              ...modelPin,
              ...(mentionTargets.connectorMentionIds.length
                ? { connectionIds: mentionTargets.connectorMentionIds }
                : {}),
            },
          });
          if (
            active.status === "waiting_takeover" ||
            (active.status === "queued" && steersUserMessage(active))
          ) {
            await tx.run.updateMany({
              where: { id: active.id, status: active.status },
              data: { wakeAt: new Date() },
            });
          }
          await tx.message.update({ where: { id: message.id }, data: { runId: active.id } });
          const event = await appendEventInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            type: "thread.message.created",
            runId: active.id,
            payload: userEvent,
          });
          return { message, runs: [active], eventSeq: event.seq, routineRuns };
        }
        const prompt = buildSendPrompt(taskText, artifacts, connectorNames);
        const task = await tx.task.create({
          data: {
            spaceId: actor.spaceId,
            botId: target.botId,
            threadId: target.threadId,
            userId: actor.userId,
            prompt: pageContext ? pageReplyTaskPrompt(prompt, pageContext) : prompt,
            ...(mentionTargets.connectorMentionIds.length
              ? { connectionIds: mentionTargets.connectorMentionIds }
              : {}),
            status: "queued",
          },
        });
        const run = await tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId: target.botId,
            threadId: target.threadId,
            taskId: task.id,
            userId: actor.userId,
            status: "queued",
            trigger: "user",
            ...(target.memberGrant && { memberGrant: target.memberGrant }),
            clientNonce: sendRunClientNonce(input.clientNonce, message.id),
            sourceMessageId: message.id,
            ...(modelPin ? { ...modelPin, modelPinned: true } : {}),
          },
        });
        await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
        if (!target.sharedChat)
          await cancelSupersededQueuedRuns(tx, {
            threadId: target.threadId,
            botIds: [target.botId],
            keepRunIds: [run.id],
          });
        const event = await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          botId: target.botId,
          type: "thread.message.created",
          runId: run.id,
          payload: { ...userEvent, runIds: [run.id] },
        });
        return { message, runs: [run], eventSeq: event.seq, routineRuns };
      }

      const members = await lockAndLoadGroupMembers(tx, actor, target);
      const memberBotIds = members.map((member) => member.botId);
      const mentionTargets = splitMentionTargets(input.mentions);
      const targetBotIds = resolveGroupTargetBotIds({
        text: input.text ?? "",
        members: members.map((member) => ({ id: member.botId, name: member.name })),
        explicitMentions: mentionTargets.botMentionIds,
      });
      const { blocks: attachmentBlocks, artifacts } = await resolveGroupSendAttachments(
        { prisma: tx },
        actor,
        target.groupId,
        memberBotIds,
        artifactIds,
      );
      const connectorNames = await resolveOwnedConnectorDisplayNames(
        tx,
        actor,
        mentionTargets.connectorMentionIds,
      );
      const loadActiveRuns = () =>
        tx.run.findMany({
          where: {
            threadId: target.threadId,
            botId: { in: targetBotIds },
            status: { in: [...ACTIVE_RUN_STATUSES] },
          },
          select: imageAdmissionRunSelect,
        });
      const needsImageAdmission =
        input.imageHandling !== "file" && attachmentBlocks.some((block) => block.kind === "image");
      if (needsImageAdmission) await lockImageRecipients(tx, actor, target.threadId, targetBotIds);
      const imageRuns = needsImageAdmission ? await loadActiveRuns() : undefined;
      const modelPins = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof resolveThreadImageInput>>["modelPin"]>
      >();
      if (imageRuns) {
        requireEditTurn(imageRuns);
        for (const botId of targetBotIds) {
          const admission = await imageRecipientAdmission(
            tx,
            actor,
            target.threadId,
            waitingAnswer,
            botId,
            imageRuns.filter((run) => run.botId === botId),
            deps.imageAdmission,
            {
              lockConnection: true,
              replyQuestion:
                replyQuestionRunId && replyToMessageId
                  ? { runId: replyQuestionRunId, messageId: replyToMessageId }
                  : undefined,
            },
          );
          assertImageInputStatus(admission.status, botId);
          if (admission.modelPin) modelPins.set(botId, admission.modelPin);
        }
      }
      const blocks = buildUserMessageBlocks(
        composedText,
        sendAttachmentBlocks(attachmentBlocks, artifacts, input.imageHandling, edit?.marks),
        pageContext,
      );
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "user",
        authorUserId: actor.userId,
        blocks,
        replyToMessageId,
        replyQuote,
        clientNonce: input.clientNonce,
      });
      const activeRuns = imageRuns ?? (await loadActiveRuns());
      const activeByBotId = new Map<string, (typeof activeRuns)[number]>();
      const answeredByBotId = new Map<string, Array<(typeof activeRuns)[number]>>();
      for (const run of activeRuns) {
        if (run.status === "waiting_input") {
          const answered = await answerWaitingRunWithTextInTransaction(tx, {
            spaceId: actor.spaceId,
            threadId: target.threadId,
            runId: run.id,
            answeredByUserId: actor.userId,
            answer: waitingAnswer,
            ...answerContext,
            ...(callId ? { fromCall: true } : {}),
            answerSourceMessageId: message.id,
            beforeMessageSeq: message.seq,
            replyToMessageId: replyQuestionRunId === run.id ? replyToMessageId : undefined,
          });
          if (answered) {
            await updateTaskConnectionSelection(tx, actor, run.taskId, [
              mentionTargets.connectorMentionIds,
            ]);
            const queuedForBot = answeredByBotId.get(run.botId) ?? [];
            queuedForBot.push({ ...run, status: "queued" });
            answeredByBotId.set(run.botId, queuedForBot);
          }
          continue;
        }
        if (!holdsThreadMessage(run)) continue;
        const current = activeByBotId.get(run.botId);
        if (!current || (!steersUserMessage(current) && steersUserMessage(run)))
          activeByBotId.set(run.botId, run);
      }
      const runs: Array<{ id: string; taskId: string; botId: string; status: string }> = [];
      for (const botId of targetBotIds) {
        const answered = answeredByBotId.get(botId);
        if (answered) {
          for (const run of answered.filter((item) =>
            answerSteersRun(item, blocks, deps.imageAdmission?.scripted),
          ))
            await tx.steeringMessage.create({
              data: {
                messageId: message.id,
                botId,
                userId: actor.userId,
                runId: run.id,
              },
            });
          runs.push(...answered);
          continue;
        }
        const modelPin = modelPins.get(botId);
        const active = activeByBotId.get(botId);
        if (active) {
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId,
              userId: actor.userId,
              runId: !modelPin && steersUserMessage(active) ? active.id : null,
              ...modelPin,
              ...(mentionTargets.connectorMentionIds.length
                ? { connectionIds: mentionTargets.connectorMentionIds }
                : {}),
            },
          });
          if (
            active.status === "waiting_takeover" ||
            (active.status === "queued" && steersUserMessage(active))
          ) {
            await tx.run.updateMany({
              where: { id: active.id, status: active.status },
              data: { wakeAt: new Date() },
            });
          }
          runs.push(active);
          continue;
        }
        const prompt = buildSendPrompt(taskText, artifacts, connectorNames);
        const task = await tx.task.create({
          data: {
            spaceId: actor.spaceId,
            botId,
            threadId: target.threadId,
            userId: actor.userId,
            prompt: pageContext ? pageReplyTaskPrompt(prompt, pageContext) : prompt,
            ...(mentionTargets.connectorMentionIds.length
              ? { connectionIds: mentionTargets.connectorMentionIds }
              : {}),
            status: "queued",
          },
        });
        const run = await tx.run.create({
          data: {
            spaceId: actor.spaceId,
            botId,
            threadId: target.threadId,
            taskId: task.id,
            userId: actor.userId,
            status: "queued",
            trigger: "user",
            clientNonce: sendRunClientNonce(input.clientNonce, message.id, botId),
            sourceMessageId: message.id,
            ...(modelPin ? { ...modelPin, modelPinned: true } : {}),
          },
        });
        runs.push(run);
      }
      const firstRun = runs[0];
      const eventBotId = firstRun?.botId ?? targetBotIds[0];
      if (!eventBotId) throw new IsolationError("Group send did not resolve a target");
      if (firstRun) {
        await tx.message.update({ where: { id: message.id }, data: { runId: firstRun.id } });
        const createdRuns = runs.filter(
          (run) => !activeByBotId.has(run.botId) && !answeredByBotId.has(run.botId),
        );
        if (createdRuns.length) {
          await cancelSupersededQueuedRuns(tx, {
            threadId: target.threadId,
            botIds: createdRuns.map((run) => run.botId),
            keepRunIds: createdRuns.map((run) => run.id),
          });
        }
      }
      await touchGroupUpdatedAt(tx, target.groupId);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: eventBotId,
        type: "thread.message.created",
        runId: firstRun?.id ?? activeRuns[0]?.id,
        payload: {
          messageId: message.id,
          messageSeq: message.seq,
          role: "user",
          blocks,
          callId,
          runIds: runs.map((run) => run.id),
          replyToMessageId,
          replyQuote,
          replyPreview,
        },
      });
      return { message, runs, eventSeq: event.seq, routineRuns };
    });

  const dbCommitPerf = isRunTimingTraceEnabled() ? performance.now() : 0;
  const committed = await withSerializableRetry(commit).catch(async (error) => {
    if (screen) {
      await screen.discardIfUncommitted(deps.prisma).catch(() => {
        getLogger().error("Failed to clean up a screen selection");
      });
    }
    const winner = await replayExistingSend(deps, target.threadId, input.clientNonce);
    if (winner) return { replay: winner } as const;
    throw error;
  });
  const dbCommitMs = isRunTimingTraceEnabled() ? performance.now() - dbCommitPerf : 0;
  if ("replay" in committed) return committed.replay;
  const notifyPerf = isRunTimingTraceEnabled() ? performance.now() : 0;
  await deps.events
    .notify(target.threadId, committed.notifySeq ?? committed.eventSeq)
    .catch((error) => {
      // Subscribers catch up from the durable event cursor after a missed realtime wake.
      getLogger().error("thread send realtime notification", error);
    });
  const notifyMs = isRunTimingTraceEnabled() ? performance.now() - notifyPerf : 0;
  const enqueuePerf = isRunTimingTraceEnabled() ? performance.now() : 0;
  const runsToWake = new Map(committed.routineRuns.map((run) => [run.id, run]));
  for (const run of committed.runs) runsToWake.set(run.id, run);
  await enqueueRunsNeedingContinue(deps.jobs, [...runsToWake.values()]);
  const enqueueMs = isRunTimingTraceEnabled() ? performance.now() - enqueuePerf : 0;
  if (isRunTimingTraceEnabled()) {
    emitTimingTraceRecord({
      kind: "api.send",
      thread_id: target.threadId,
      target_kind: target.kind,
      message_id: committed.message.id,
      run_ids: committed.runs.map((run) => run.id),
      total_ms: Math.round((performance.now() - sendStartedPerf) * 10) / 10,
      before_send_ms: Math.round(beforeSendMs * 10) / 10,
      db_commit_ms: Math.round(dbCommitMs * 10) / 10,
      notify_ms: Math.round(notifyMs * 10) / 10,
      enqueue_ms: Math.round(enqueueMs * 10) / 10,
    });
  }
  return sendResult(committed.message, committed.runs, committed.eventSeq, modelRequired);
}

/**
 * Append an emoji reply to the conversation so the next AI turn sees its target.
 * Clients render it beneath that message; the reaction itself does not start an AI turn.
 */
export async function reactToThreadMessage(
  deps: { prisma: PrismaClient },
  actor: Actor,
  target: ThreadTarget,
  input: {
    messageId: string;
    reaction: MessageReaction;
    clientNonce: string;
  },
) {
  return deps.prisma.$transaction(async (tx) => {
    if (target.kind === "bot" && target.memberGrant)
      await lockMemberGrant(tx, actor, target.threadId, target.memberGrant);
    else await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const shared = target.kind === "bot" && target.sharedChat;
    const parent = await tx.message.findFirst({
      where: { id: input.messageId, threadId: target.threadId },
      select: {
        id: true,
        ...(shared && { authorUserId: true, role: true, blocks: true, botId: true }),
      },
    });
    if (!parent) throw new IsolationError();
    const existing = await tx.message.findUnique({
      where: {
        threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
      },
      select: { id: true },
    });
    if (existing) return { eventSeq: null };
    const botId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
    if (!botId) throw new IsolationError();
    const parsed = shared ? MessageBlockSchema.array().safeParse(parent.blocks) : undefined;
    const blocks: MessageBlock[] = [{ kind: "text", text: input.reaction }];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: target.threadId,
      role: "user",
      ...(shared && { authorUserId: actor.userId }),
      blocks,
      replyToMessageId: parent.id,
      clientNonce: input.clientNonce,
    });
    if (target.kind === "group") await touchGroupUpdatedAt(tx, target.groupId);
    const event = await appendEventInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: target.threadId,
      botId,
      type: "thread.message.created",
      payload: {
        messageId: message.id,
        messageSeq: message.seq,
        role: "user",
        ...(shared && (await sharedSender(tx, actor.userId, parent.authorUserId))),
        ...(parsed?.success && {
          replyPreview: messageReplyPreview(
            parsed.data,
            parent.role as ReplyPreview["role"],
            parent.botId ?? undefined,
          ),
        }),
        blocks,
        replyToMessageId: parent.id,
      },
    });
    return { eventSeq: event.seq };
  });
}

export async function stopThreadRuns(
  deps: {
    prisma: PrismaClient;
    sandbox?: SandboxProvider;
    events: ThreadEvents;
    jobs?: JobPublisher;
  },
  actor: Actor,
  target: ThreadTarget,
  question?: { runId: string; messageId: string },
) {
  const stopped = await deps.prisma.$transaction(async (tx) => {
    await lockRoutineRetryThread(tx, target.threadId);
    if (target.kind === "bot" && target.memberGrant) {
      await lockMemberGrant(tx, actor, target.threadId, target.memberGrant);
    } else {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
      if (target.kind === "bot" && target.checkMode) await assertPrivateBotMode(tx, target.botId);
    }
    // Answers and new pauses take the same thread lock. An old card cannot
    // stop a resumed run or a different question from its next pause.
    if (question) {
      if (target.kind !== "bot" || target.memberGrant) throw new IsolationError();
      const [current] = await readWorkbenchQuestions(tx, actor, {
        threadId: target.threadId,
        botId: target.botId,
        runId: question.runId,
      });
      if (!current?.canStop || current.messageId !== question.messageId)
        throw new ORPCError("CONFLICT");
    } else {
      await revokePendingRoutineRetries(tx, { spaceId: actor.spaceId, threadId: target.threadId });
    }
    const cancelled = await tx.run.updateManyAndReturn({
      where: {
        threadId: target.threadId,
        ...(target.kind === "bot" &&
          target.sharedChat && { userId: actor.userId, memberGrant: target.memberGrant }),
        ...(question
          ? {
              id: question.runId,
              userId: actor.userId,
              spaceId: actor.spaceId,
              status: "waiting_input",
            }
          : { status: { in: [...ACTIVE_RUN_STATUSES] } }),
      },
      data: { status: "cancelled", completedAt: new Date() },
      select: {
        id: true,
        taskId: true,
        userId: true,
        botId: true,
        spaceId: true,
        origin: true,
        trigger: true,
        sourceMessageId: true,
      },
    });
    if (question && !cancelled.length) throw new ORPCError("CONFLICT");
    await clearEndedRunState(tx, cancelled);
    if (cancelled.length) {
      // Only settle tasks whose last active run was stopped by this transaction.
      // A targeted stop can leave another run of the same task active.
      await tx.task.updateMany({
        where: {
          spaceId: actor.spaceId,
          threadId: target.threadId,
          id: { in: cancelled.map((run) => run.taskId) },
          status: { in: [...ACTIVE_RUN_STATUSES] },
          runs: { none: { status: { in: [...ACTIVE_RUN_STATUSES] } } },
        },
        data: { status: "cancelled" },
      });
    }
    const ids = cancelled.map((run) => run.id);
    await tx.steeringMessage.deleteMany({
      where: {
        botId: { in: target.kind === "bot" ? [target.botId] : target.memberBotIds },
        message: { threadId: target.threadId },
        ...(question && { runId: question.runId }),
      },
    });
    // Snapshot teardown coordinates before commit. Once cancellation becomes
    // visible, a worker can release its lease / execution columns immediately; a
    // later lookup would then miss the sandbox work this request must stop.
    // Team ownership lives on ComputerExecutionLease; Computer.executionRunId is
    // only a legacy secondary path and is not written by current acquisition.
    const leases = ids.length
      ? await tx.computerExecutionLease.findMany({
          where: { runId: { in: ids } },
          select: { computerId: true, botId: true, runId: true, fence: true },
        })
      : [];
    const leaseComputerIds = [...new Set(leases.map((lease) => lease.computerId))];
    const computers = ids.length
      ? await tx.computer.findMany({
          where:
            leaseComputerIds.length > 0
              ? {
                  OR: [{ id: { in: leaseComputerIds } }, { executionRunId: { in: ids } }],
                }
              : { executionRunId: { in: ids } },
          select: {
            id: true,
            homeKey: true,
            kind: true,
            providerRef: true,
            executionBotId: true,
            executionRunId: true,
          },
        })
      : [];
    // One terminal event per cancelled run, in the same commit as the status
    // flip and the progress purge below. Other clients learn the run ended, and
    // the fresh seq keeps max(seq) above every deleted progress row so a client
    // whose cursor pointed at one never discards later refreshes as stale.
    let eventSeq: number | null = null;
    for (const run of cancelled) {
      if (run.origin === WORK_POOL_TRIGGER) {
        await tx.run.update({ where: { id: run.id }, data: { error: "cancelled_by_owner" } });
        await writeWorkPoolConclusionInTransaction(tx, {
          spaceId: run.spaceId,
          threadId: target.threadId,
          botId: run.botId,
          runId: run.id,
        });
      }
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId: run.botId,
        type: "run.cancelled",
        runId: run.id,
        payload: {},
      });
      eventSeq = event.seq;
    }
    if (ids.length) {
      await tx.event.deleteMany({
        where: {
          type: { in: ["thread.progress", "run.activity"] },
          runId: { in: ids },
        },
      });
    }
    const delegatedCancelledRuns = cancelled.filter(
      (run) => run.origin === "bot_peer" && run.trigger === "bot_message",
    );
    const delegatedRunIds = cancelled
      .filter((run) => run.origin === "bot_peer")
      .map((run) => run.id);
    return { runIds: ids, delegatedRunIds, delegatedCancelledRuns, computers, leases, eventSeq };
  });
  const { runIds, delegatedRunIds, delegatedCancelledRuns, computers, leases, eventSeq } = stopped;
  if (eventSeq !== null) {
    // The events are durable; subscribers refetch from their persisted cursor.
    const notice = delegatedRunIds.length
      ? deps.events.notify(target.threadId, eventSeq, undefined, delegatedRunIds)
      : deps.events.notify(target.threadId, eventSeq);
    await notice.catch((error) => {
      getLogger().error("thread stop realtime notification", error);
    });
  }
  // Keep the DB lease until after teardown so a replacement run cannot claim the
  // screen while we still need the cancelled run's screenLeaseId to release it.
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const teardownTargets: Array<{
    computer: (typeof computers)[number];
    botId: string;
    runId: string;
    lease: (typeof leases)[number] | null;
  }> = [];
  const seenTargets = new Set<string>();
  for (const lease of leases) {
    const computer = computerById.get(lease.computerId);
    if (!computer) continue;
    const key = `${computer.id}:${lease.runId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: lease.botId,
      runId: lease.runId,
      lease,
    });
  }
  const cancelledRunIds = new Set(runIds);
  for (const computer of computers) {
    if (!computer.executionBotId || !computer.executionRunId) continue;
    // Computers may enter the snapshot via a cancelled lease while
    // Computer.executionRunId still points at an unrelated live run. Only treat
    // the legacy columns as a teardown target when they belong to a run we
    // cancelled in this transaction.
    if (!cancelledRunIds.has(computer.executionRunId)) continue;
    const key = `${computer.id}:${computer.executionRunId}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    teardownTargets.push({
      computer,
      botId: computer.executionBotId,
      runId: computer.executionRunId,
      lease: null,
    });
  }
  await Promise.all(
    teardownTargets.map(async ({ computer, botId, runId, lease }) => {
      if (!computer.providerRef) return;
      const context = {
        operationId: "stop",
        traceId: "stop",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        runId,
        screenLeaseId: screenLeaseIdForRun(lease, runId),
        cancelRunWork: true,
        signal: new AbortController().signal,
      };
      const ref = toComputerRef(computer);
      if (deps.sandbox) {
        await cancelComputerRunWork(deps.sandbox, ref, computer.id, runId, context);
        await deps.sandbox.releaseScreen?.(ref, context).catch(() => undefined);
      }
    }),
  );
  await expireComputerExecutionLeases(deps.prisma, { runId: { in: runIds } });
  await deps.prisma.computer.updateMany({
    where: { executionRunId: { in: runIds } },
    data: {
      executionRunId: null,
      executionBotId: null,
      executionLeaseExpiresAt: null,
    },
  });
  if (delegatedCancelledRuns.length && deps.jobs) {
    const jobs = deps.jobs;
    await runAsSystem("notify requesters of cancelled peer runs", async () => {
      const cancelledBotIds = [...new Set(delegatedCancelledRuns.map((r) => r.botId))];
      const cancelledBots = await deps.prisma.bot
        .findMany({
          where: { id: { in: cancelledBotIds }, spaceId: actor.spaceId },
          select: { id: true, name: true },
        })
        .catch(() => []);
      const botNameMap = new Map(cancelledBots.map((b) => [b.id, b.name]));
      await Promise.all(
        delegatedCancelledRuns.map((cancelledRun) =>
          returnBotMessageOutcome(
            { prisma: deps.prisma, events: deps.events, jobs },
            {
              id: cancelledRun.id,
              spaceId: cancelledRun.spaceId,
              threadId: target.threadId,
              botId: cancelledRun.botId,
              userId: cancelledRun.userId,
              sourceMessageId: cancelledRun.sourceMessageId,
            },
            { id: cancelledRun.botId, name: botNameMap.get(cancelledRun.botId) ?? "" },
            "The delegated request was cancelled before completing.",
            "status",
          ).catch((error) => {
            getLogger().error("cancelled peer run outcome return", error);
          }),
        ),
      );
    });
  }
}

export async function setThreadUnreadState(
  prisma: PrismaClient,
  actor: Actor,
  target: ThreadTarget,
  unread: boolean,
) {
  if (target.kind === "bot" && target.sharedChat) {
    await prisma.teamReader.updateMany({
      where: { threadId: target.threadId, userId: actor.userId, grant: target.memberGrant },
      data: { unread },
    });
    return;
  }
  const result = await prisma.thread.updateMany({
    where: {
      id: target.threadId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(target.kind === "bot" && target.memberGrant && { memberGrant: target.memberGrant }),
      unread: { not: unread },
    },
    data: { unread },
  });
  if (result.count > 1) throw new IsolationError();
}
