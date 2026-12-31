import { createHash } from "node:crypto";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type {
  BotSecretDestination,
  MessageBlock,
  OutgoingDraft,
  SharedPageUpdateRequest,
  WebsiteLoginAnswer,
} from "@rakazo/contracts";
import {
  loginCardAnswer,
  MessageBlock as MessageBlockSchema,
  RunHistoryEvidenceSchema,
  readOutgoingDraftAnswer,
  runQuotaWaitStateSchema,
  SHARED_PAGE_UPDATE_REQUEST_KIND,
  SharedPageUpdateRequestSchema,
  sharedPageUpdateApprovalTitle,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import type { ActionApprovalRule, ConnectorBatchActionNames } from "@rakazo/core";
import {
  ACTIVE_RUN_STATUSES,
  ALLOW_RUN_WEB_READ_ACTION,
  askUserBatchQuestions,
  CROSS_CHAT_RUN_WEB_READ_TOOLS,
  callIdFromClientNonce,
  canonicalApprovalSite,
  customAskChoiceAnswer,
  displayedBatchApprovalRuleNames,
  formatBotSecretHttpApprovalDetail,
  isApprovalAskBlock,
  isCallClientNonce,
  isOrdinaryTextAnswerableAsk,
  isSecretAskBlock,
  messageReaction,
  readBotSecretHttpEffect,
  releasedTakeoverComputerBlocks,
  resolveActionApprovalDetail,
  resolveAskChoice,
  resolveAskUserBatchAnswer,
  resolveAskUserCardAnswer,
  SITE_SENDING_TOOLS,
} from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import type { CommittedApprovalDecision } from "../audit-events.js";
import { recordManualApprovalAudit } from "../audit-events.js";
import type { Prisma, PrismaClient } from "../client.js";
import { expireComputerExecutionLeases } from "../computers.js";
import type { AnswerDelegatedApprovalInput } from "../delegated-approvals.js";
import {
  lockDelegatedApproval,
  ordinaryApprovalCard,
  PROTECTED_APPROVAL_TOOLS,
} from "../delegated-approvals.js";
import { lockRunHistoryGrant } from "../history-retrieval.js";
import type { RunLease } from "../messages.js";
import { createThreadMessageInTransaction, findPendingAsk } from "../messages.js";
import { clearEndedRunState, runLoginGenerationKind } from "../run-secrets.js";
import { loadRunTurnCheckpointSecretEffectId } from "../run-turn-checkpoint.js";
import { withTransactionRetry } from "../transaction-retry.js";
import { writeWorkPoolConclusionInTransaction } from "../work-pool-conclusion.js";
import { recordWorkPoolDecisionsInTransaction } from "../work-pool-decisions.js";
import {
  appendEventInTransaction,
  notifyCommittedEvent,
  notifyDelegatedApprovalParent,
  notifyRealtime,
} from "./stream.js";

export interface FinalizeComputerControlReleaseInput {
  memberThreadId?: string | null;
  spaceId: string;
  computerId: string;
  botId: string;
  runId: string | null;
  leaseId: string;
  holder: "bot" | "none";
  reason: "done" | "expired" | "released" | "skipped";
}

export interface FinalizeComputerControlReleaseResult {
  runId: string | null;
}

export interface PauseRunForInput {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  blocks: MessageBlock[];
  historyGrant?: { userId: string; sourceMessageId: string | null };
  /**
   * Unredacted choice actions for resume. Persisted only on the run checkpoint
   * (not in message blocks) so clients still see redacted labels.
   */
  offeredActions?: Array<{ id: string; label: string }>;
  /** Internal scripted progress; associated with the new card in this transaction. */
  scriptedState?: Prisma.InputJsonObject;
}

const CHOICE_ASK_CHECKPOINT_KIND = "choice_ask_v1";

function choiceAskCheckpoint(actions: Array<{ id: string; label: string }>): string {
  return JSON.stringify({ kind: CHOICE_ASK_CHECKPOINT_KIND, actions });
}

function resumeChoiceLabel(
  selected: { id: string; label: string },
  checkpoint: string | null | undefined,
): string {
  if (!checkpoint) return selected.label;
  try {
    const parsed = JSON.parse(checkpoint) as {
      kind?: string;
      actions?: Array<{ id?: unknown; label?: unknown }>;
    };
    if (parsed.kind !== CHOICE_ASK_CHECKPOINT_KIND || !Array.isArray(parsed.actions)) {
      return selected.label;
    }
    const offered = parsed.actions.find((action) => action.id === selected.id);
    return typeof offered?.label === "string" && offered.label.length > 0
      ? offered.label
      : selected.label;
  } catch {
    return selected.label;
  }
}

export interface PauseRunForTakeover {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  reason: string;
  /** Computer that should expose the pending takeover to the UI via controlRunId. */
  computerId: string;
  /** Internal scripted progress; associated with the takeover pause atomically. */
  scriptedState?: Prisma.InputJsonObject;
  /** Executor-authorized local effect; its receipt commits with the actual pause. */
  effect?: { id: string; expectedStatus: "intended" | "approved" };
}

export interface AnswerRunInput {
  spaceId: string;
  threadId: string;
  runId: string;
  messageId: string;
  answeredByUserId: string;
  answer: string;
  /** Internal model prompt with generated context separated from owner instructions. */
  taskPrompt?: string;
  /** Raw owner answer for choice matching when `answer` includes generated context. */
  choiceAnswer?: string;
  /** Server-owned composer message carrying the original answer and its provenance. */
  answerSourceMessageId?: string;
  /** Identifies a spoken answer as part of a live voice call. */
  clientNonce?: string;
  /** Explicit call provenance forwarded from threads.send without duplicating the call message. */
  fromCall?: boolean;
  /** Only for a login card; `answer` carries its password. */
  username?: string;
  login?: WebsiteLoginAnswer;
}

export interface RunSecretWriter {
  withPrepared?<T>(
    prisma: PrismaClient,
    input: AnswerRunInput,
    commit: (writer: RunSecretWriter) => Promise<T>,
  ): Promise<T>;
  store(input: {
    botId: string;
    credential?: BotSecretDestination;
    runId: string;
    userId: string;
    spaceId: string;
    plaintext: string;
    remember?: boolean;
    effectId?: string;
    expectedRevision?: string | null;
    tx: Prisma.TransactionClient;
  }): Promise<void>;
}

export type ApprovalBatchResolutionContext = {
  batchCard: boolean;
  loadInstalledKind(resourceId: string): Promise<string | undefined>;
};

export type ResolveApprovalBatch = (
  effect: { kind: string; request: unknown },
  context: ApprovalBatchResolutionContext,
) => ConnectorBatchActionNames | undefined | Promise<ConnectorBatchActionNames | undefined>;

export type EditOutgoingDraft = (
  effect: { id: string; request: unknown },
  draft: OutgoingDraft,
  body: string,
) => unknown[] | undefined;

function matchesSharedPageApprovalCard(
  card: Extract<MessageBlock, { kind: "ask" }>,
  request: SharedPageUpdateRequest,
): boolean {
  return (
    card.reviewMode === "screen" &&
    card.text === sharedPageUpdateApprovalTitle(request.page.title) &&
    card.detail === request.detail &&
    card.actions?.length === 2 &&
    isApprovalAskBlock(card)
  );
}

async function commitAnswerRunInput(
  tx: Prisma.TransactionClient,
  input: AnswerRunInput,
  runSecretWriter?: RunSecretWriter,
  {
    resolveApprovalBatch,
    editOutgoingDraft,
  }: {
    resolveApprovalBatch?: ResolveApprovalBatch;
    editOutgoingDraft?: EditOutgoingDraft;
  } = {},
  delegation?: { effectId: string; nonceDigest: string },
): Promise<{
  threadId: string;
  seq: number;
  ordinaryApproval?: true;
  approvalDecision?: CommittedApprovalDecision;
} | null> {
  // Thread row first, then run rows — the same order as clearThread and finalizeRun, so a
  // concurrent clear cannot deadlock against this transaction.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
  const run = await tx.run.findFirst({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      threadId: input.threadId,
      status: "waiting_input",
    },
    select: {
      botId: true,
      userId: true,
      origin: true,
      workPoolPoolId: true,
      workPoolItemId: true,
      workPoolSourceRunId: true,
      parentRunId: true,
      memberGrant: true,
      collaborationMessageId: true,
      collaborationSourceBotId: true,
      collaborationSourceSpaceId: true,
      checkpoint: true,
      quotaWait: true,
      trigger: true,
      holdingId: true,
      peerRequestRunId: true,
      historySourceReferences: true,
    },
  });
  if (!run) return null;
  const message = await tx.message.findFirst({
    where: {
      id: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      role: "bot",
    },
  });
  const parsed = MessageBlockSchema.array().safeParse(message?.blocks);
  if (!message || !parsed.success) return null;
  const pendingAsk = parsed.data.find(
    (block) => block.kind === "ask" && block.status !== "answered",
  );
  if (pendingAsk?.kind !== "ask") return null;
  if (
    delegation &&
    (!ordinaryApprovalCard(pendingAsk) || pendingAsk.approvalEffectId !== delegation.effectId)
  )
    return null;
  const approvalAsk = isApprovalAskBlock(pendingAsk);
  if ((pendingAsk.approvalEffectId || pendingAsk.reviewMode) && !approvalAsk) return null;
  const secretAsk = isSecretAskBlock(pendingAsk);
  const choiceAsk = !approvalAsk && !secretAsk && Boolean(pendingAsk.actions?.length);
  const batch = askUserBatchQuestions(parsed.data);
  const fromCard = !input.answerSourceMessageId && !isCallClientNonce(input.clientNonce);
  const draft = pendingAsk.outgoingDraft;
  let editedRequest: unknown[] | undefined;
  let editedBody: string | undefined;
  if (draft) {
    if (
      !approvalAsk ||
      pendingAsk.reviewMode !== "screen" ||
      pendingAsk.status !== "pending" ||
      !fromCard ||
      delegation ||
      run.origin !== "human" ||
      run.parentRunId ||
      run.memberGrant ||
      input.answeredByUserId !== run.userId ||
      !["user", "follow_up"].includes(run.trigger) ||
      !(await tx.thread.findFirst({
        where: {
          id: input.threadId,
          spaceId: input.spaceId,
          userId: run.userId,
          botId: run.botId,
          bot: { userId: run.userId, OR: [{ teamAccessKey: null }, { sharedChat: false }] },
          groupId: null,
          externalConversationId: null,
          memberBotId: null,
          teamBotId: null,
          memberGrant: null,
        },
        select: { id: true },
      }))
    )
      return null;
    if (input.answer !== "deny") {
      editedBody = readOutgoingDraftAnswer(draft, input.answer);
      if (!editedBody) return null;
      // The card stores the reviewed body. Approval history records only the decision.
      input = { ...input, answer: "allow" };
    }
  }
  const batchAnswer = batch && fromCard ? resolveAskUserBatchAnswer(input.answer, batch) : null;
  if (batch && (!batchAnswer || batch.some(({ status }) => status === "answered"))) return null;
  const cardAnswer =
    choiceAsk && !batch
      ? fromCard
        ? resolveAskUserCardAnswer(input.answer, pendingAsk.actions)
        : input.choiceAnswer
          ? (() => {
              const resolved = resolveAskUserCardAnswer(input.choiceAnswer, pendingAsk.actions);
              return resolved?.kind === "multiple" ? resolved : undefined;
            })()
          : undefined
      : undefined;
  if (cardAnswer?.kind === "invalid") return null;
  const selectedChoice =
    choiceAsk && !batch && !cardAnswer
      ? resolveAskChoice(input.choiceAnswer ?? input.answer, pendingAsk.actions)
      : undefined;
  if (secretAsk && !runSecretWriter) return null;
  if (secretAsk && pendingAsk.credential && run.userId !== input.answeredByUserId) return null;
  const loginAsk = secretAsk && pendingAsk.credential?.auth.type === "login";
  const login = loginAsk ? loginCardAnswer(pendingAsk.loginFields, input) : undefined;
  if (loginAsk ? !login : input.login !== undefined || input.username !== undefined) return null;
  const pendingSecretEffectId = secretAsk
    ? await loadRunTurnCheckpointSecretEffectId(tx, { id: input.runId, spaceId: input.spaceId })
    : undefined;
  const namedLogin = Boolean(login && pendingAsk.loginFields);
  if (
    namedLogin &&
    (!pendingSecretEffectId ||
      pendingSecretEffectId !== pendingAsk.loginRequestEffectId ||
      pendingAsk.loginExpectedRevision === undefined)
  )
    return null;
  let approvalEffect: {
    id: string;
    kind: string;
    request: Prisma.JsonValue;
    idempotencyKey: string;
  } | null = null;
  let approvalSite: string | undefined;
  let approvalTools: string[] = [];
  let grantRunWebRead:
    | {
        search: Array<{ threadId: string; messageId: string }>;
        originals: Array<{ threadId: string; messageId: string }>;
        webReadApproved: true;
      }
    | undefined;

  if (approvalAsk) {
    if (!pendingAsk.actions?.some((action) => action.id === input.answer)) return null;
    if (run.origin === "bot_peer") {
      if (run.userId !== input.answeredByUserId) return null;
      const current = await findPendingAsk(tx, input);
      if (
        current?.messageId !== input.messageId ||
        current.pendingAsk.approvalEffectId !== pendingAsk.approvalEffectId
      )
        return null;
    }
    approvalEffect = await tx.externalEffect.findFirst({
      where: {
        id: pendingAsk.approvalEffectId,
        spaceId: input.spaceId,
        runId: input.runId,
        status: "intended",
      },
    });
    if (!approvalEffect || (delegation && PROTECTED_APPROVAL_TOOLS.includes(approvalEffect.kind)))
      return null;
    if (approvalEffect.kind === "schedule_update" && run.userId !== input.answeredByUserId)
      return null;
    const request = approvalEffect.request;
    const sharedPageRequest =
      approvalEffect.kind === "save_page" &&
      request !== null &&
      typeof request === "object" &&
      Object.hasOwn(request, "requestKind");
    const authenticated = approvalEffect.kind === "secret_request";
    if (sharedPageRequest || authenticated || pendingAsk.reviewMode === "screen") {
      if (
        run.userId !== input.answeredByUserId ||
        (input.answer !== "allow" && input.answer !== "deny") ||
        isCallClientNonce(input.clientNonce) ||
        delegation
      )
        return null;
      if (draft) {
        if (
          authenticated ||
          sharedPageRequest ||
          pendingAsk.botSettings ||
          pendingAsk.approvalScope
        )
          return null;
        if (editedBody !== undefined) {
          editedRequest = editOutgoingDraft?.(approvalEffect, draft, editedBody);
          if (!editedRequest) return null;
        }
      } else if (authenticated) {
        if (input.answer === "allow") {
          const bound = readBotSecretHttpEffect(request);
          const detail = bound && formatBotSecretHttpApprovalDetail(bound.args);
          if (pendingAsk.reviewMode !== "screen" || !detail || pendingAsk.detail !== detail)
            return null;
        }
      } else if (pendingAsk.botSettings) {
        if (
          approvalEffect.kind !== "update_bot" ||
          !request ||
          typeof request !== "object" ||
          Array.isArray(request) ||
          request.kind !== "own-bot-settings" ||
          request.botId !== pendingAsk.botSettings.botId ||
          request.botId !== run.botId ||
          request.userId !== run.userId ||
          request.spaceId !== input.spaceId ||
          request.runId !== input.runId
        )
          return null;
      } else {
        const bound = SharedPageUpdateRequestSchema.safeParse(request);
        if (
          !sharedPageRequest ||
          !bound.success ||
          !matchesSharedPageApprovalCard(pendingAsk, bound.data)
        )
          return null;
      }
    }
    if (input.answer === "always") {
      if (run.userId !== input.answeredByUserId) return null;
      approvalSite = alwaysAllowedSite(approvalEffect);
      const batchCard = pendingAsk.approvalScope === "connector_batch";
      const batch = await resolveApprovalBatch?.(approvalEffect, {
        batchCard,
        loadInstalledKind: async (id) =>
          (
            await tx.capabilityInstall.findFirst({
              where: { id, spaceId: input.spaceId, userId: run.userId },
              select: { kind: true },
            })
          )?.kind,
      });
      if (batch || batchCard) {
        if (!batch || !batchCard) return null;
        const names = displayedBatchApprovalRuleNames(batch, pendingAsk.detail);
        if (!names) return null;
        approvalTools = names;
      } else if (!SITE_SENDING_TOOLS.has(approvalEffect.kind)) {
        approvalTools = [approvalEffect.kind];
      }
      if (approvalSite) {
        // An older card can still offer Always after the owner added a site rule.
        const requiredSites = await tx.actionApprovalRule.findMany({
          where: {
            spaceId: input.spaceId,
            createdByUserId: input.answeredByUserId,
            matchKind: "site",
            effect: "require_approval",
          },
          select: { matchValue: true },
        });
        if (requiredSites.some((rule) => canonicalApprovalSite(rule.matchValue) === approvalSite))
          return null;
      }
    }
    if (input.answer === ALLOW_RUN_WEB_READ_ACTION) {
      if (
        run.userId !== input.answeredByUserId ||
        delegation ||
        isCallClientNonce(input.clientNonce) ||
        pendingAsk.approvalReason !== "cross_chat_history" ||
        pendingAsk.approvalScope !== undefined ||
        !CROSS_CHAT_RUN_WEB_READ_TOOLS.has(approvalEffect.kind) ||
        run.origin !== "human" ||
        (run.trigger !== "user" && run.trigger !== "follow_up") ||
        approvalEffect.request === null ||
        typeof approvalEffect.request !== "object" ||
        Array.isArray(approvalEffect.request)
      )
        return null;
      const evidence = RunHistoryEvidenceSchema.safeParse(run.historySourceReferences);
      if (!evidence.success) return null;
      const fetchSite =
        approvalEffect.kind === "web_fetch" ? alwaysAllowedSite(approvalEffect) : undefined;
      if (approvalEffect.kind === "web_fetch" && !fetchSite) return null;
      const requiredRules = (
        await tx.actionApprovalRule.findMany({
          where: {
            spaceId: input.spaceId,
            createdByUserId: input.answeredByUserId,
            effect: "require_approval",
          },
          select: { effect: true, matchKind: true, matchValue: true },
        })
      ).flatMap((rule): ActionApprovalRule[] =>
        rule.effect === "require_approval" &&
        (rule.matchKind === "site" ||
          rule.matchKind === "tool" ||
          rule.matchKind === "connector" ||
          rule.matchKind === "category")
          ? [{ effect: rule.effect, matchKind: rule.matchKind, matchValue: rule.matchValue }]
          : [],
      );
      const resolved = resolveActionApprovalDetail({
        toolName: approvalEffect.kind,
        site: fetchSite,
        rules: requiredRules,
      });
      if (resolved.matchingRules.some((rule) => rule.effect === "require_approval")) return null;
      grantRunWebRead = { ...evidence.data, webReadApproved: true };
    }
  }

  const quotaWait =
    run.quotaWait == null ? undefined : runQuotaWaitStateSchema.safeParse(run.quotaWait).data;
  const queued = await tx.run.updateMany({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      threadId: input.threadId,
      status: "waiting_input",
    },
    data: {
      status: "queued",
      wakeAt: new Date(),
      ...(choiceAsk ? { checkpoint: null } : {}),
      ...(quotaWait && quotaWait.dispatchedFence !== null
        ? { quotaWait: { ...quotaWait, humanResume: "input" } }
        : {}),
      ...(grantRunWebRead
        ? { historySourceReferences: grantRunWebRead as Prisma.InputJsonObject }
        : {}),
    },
  });
  if (queued.count !== 1) return null;

  const batchDecisions =
    batchAnswer && batch
      ? batchAnswer.map((answer, index) => ({
          question: batch[index]!.text,
          answer: answer.selected
            ? answer.selected.map((action) => resumeChoiceLabel(action, run.checkpoint))
            : answer.text,
        }))
      : null;
  const recordedAnswer = secretAsk
    ? ""
    : cardAnswer?.kind === "multiple"
      ? cardAnswer.selected.map(({ id }) => id).join(",")
      : cardAnswer?.kind === "text"
        ? customAskChoiceAnswer(cardAnswer.text)
        : (selectedChoice?.id ?? input.answer);
  const callId = callIdFromClientNonce(input.clientNonce);
  const recordsCallUtterance = Boolean(callId && !secretAsk);

  // Give spoken answers the same durable, call-scoped user utterance as other voice turns.
  // Secret asks stay out of message history; the call UI requires those answers on screen.
  if (recordsCallUtterance) {
    const blocks = [{ kind: "text" as const, text: input.answer }];
    const utterance = await createThreadMessageInTransaction(tx, {
      threadId: input.threadId,
      role: "user",
      authorUserId: input.answeredByUserId,
      blocks,
      botId: run.botId,
      runId: input.runId,
      clientNonce: input.clientNonce,
    });
    await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: run.botId,
      type: "thread.message.created",
      runId: input.runId,
      payload: { messageId: utterance.id, messageSeq: utterance.seq, role: "user", blocks, callId },
    });
  }

  const ordinaryApproval =
    approvalEffect &&
    ordinaryApprovalCard(pendingAsk) &&
    !PROTECTED_APPROVAL_TOOLS.includes(approvalEffect.kind);
  let createdRules: CommittedApprovalDecision["createdRules"] = [];
  if (approvalEffect) {
    const allowed =
      input.answer === "allow" ||
      input.answer === "always" ||
      input.answer === ALLOW_RUN_WEB_READ_ACTION;
    const requiresPeerApprovalRecheck =
      allowed &&
      ordinaryApproval &&
      Boolean(
        delegation ||
          (run.origin === "bot_peer" &&
            run.parentRunId &&
            run.collaborationMessageId &&
            run.collaborationSourceBotId &&
            run.collaborationSourceSpaceId === input.spaceId &&
            (await tx.run.findFirst({
              where: {
                id: run.parentRunId,
                parentRunId: null,
                spaceId: input.spaceId,
                userId: run.userId,
                botId: run.collaborationSourceBotId,
                thread: {
                  botId: run.collaborationSourceBotId,
                  groupId: null,
                  externalConversationId: null,
                },
              },
              select: { id: true },
            }))),
      );
    await tx.externalEffect.update({
      where: {
        id: approvalEffect.id,
        ...(draft && {
          status: "intended",
          request: { equals: approvalEffect.request as Prisma.InputJsonValue },
        }),
      },
      data: {
        status: allowed ? "approved" : "denied",
        ...(editedRequest && { request: editedRequest as Prisma.InputJsonArray }),
        ...(delegation ? { delegatedApprovalNonce: delegation.nonceDigest } : {}),
        ...(requiresPeerApprovalRecheck ? { requiresPeerApprovalRecheck } : {}),
      },
    });
    if (!allowed && approvalEffect.kind === "generate_secret") {
      const request = approvalEffect.request;
      if (
        request &&
        typeof request === "object" &&
        !Array.isArray(request) &&
        request.type === "login" &&
        typeof request.inputId === "string"
      ) {
        await tx.secret.deleteMany({
          where: {
            id: request.inputId,
            userId: run.userId,
            spaceId: input.spaceId,
            kind: runLoginGenerationKind(input.runId, approvalEffect.idempotencyKey),
          },
        });
      }
    }
    // Save the approved destination or individual actions in the same transaction.
    const ruleValues = approvalSite ? [approvalSite] : approvalTools;
    if (ruleValues.length > 0) {
      createdRules = await tx.actionApprovalRule.createManyAndReturn({
        data: ruleValues.map((matchValue) => ({
          spaceId: input.spaceId,
          createdByUserId: input.answeredByUserId,
          effect: "always_allow",
          matchKind: approvalSite ? "site" : "tool",
          matchValue,
        })),
        skipDuplicates: true,
        select: { id: true, createdAt: true, effect: true, matchKind: true },
      });
    }
  } else if (secretAsk) {
    await runSecretWriter!.store({
      botId: run.botId,
      credential: pendingAsk.credential,
      runId: input.runId,
      userId: run.userId,
      spaceId: input.spaceId,
      plaintext: login?.plaintext ?? input.answer,
      ...(namedLogin
        ? {
            remember: login!.remember,
            effectId: pendingSecretEffectId,
            expectedRevision: pendingAsk.loginExpectedRevision,
          }
        : {}),
      tx,
    });
    const approved = await tx.externalEffect.updateMany({
      where: {
        ...(pendingSecretEffectId === undefined ? {} : { id: pendingSecretEffectId }),
        runId: input.runId,
        spaceId: input.spaceId,
        kind: "request_secret",
        status: "intended",
      },
      data: {
        status: "approved",
        ...(pendingAsk.credential
          ? {
              result:
                login?.remember === false
                  ? { loginProvided: pendingAsk.credential, remember: false }
                  : { credentialSaved: pendingAsk.credential },
            }
          : {}),
      },
    });
    if (pendingSecretEffectId !== undefined && approved.count !== 1)
      throw new Error("Protected input request changed; retry");
  } else {
    let prompt = input.taskPrompt ?? input.answer;
    if (batchDecisions) {
      prompt = `Answers: ${JSON.stringify(batchDecisions)}`;
    } else if (cardAnswer?.kind === "text") {
      prompt = cardAnswer.text;
    } else if (cardAnswer?.kind === "multiple") {
      const labels = cardAnswer.selected.map((action) => resumeChoiceLabel(action, run.checkpoint));
      prompt = `Selected choices: ${JSON.stringify(labels)}`;
      if (!fromCard && input.taskPrompt !== undefined) prompt += `\n\n${input.taskPrompt}`;
    } else if (selectedChoice) {
      prompt = `Selected choice ${selectedChoice.id}: ${resumeChoiceLabel(selectedChoice, run.checkpoint)}`;
      if (input.choiceAnswer !== undefined && input.taskPrompt !== undefined)
        prompt += `\n\n${input.taskPrompt}`;
    }
    const task = await tx.task.updateMany({
      where: { runs: { some: { id: input.runId } } },
      data: { prompt },
    });
    if (task.count !== 1) throw new Error("Run task was not available to answer");
  }

  const blocks = parsed.data.map((block, index) =>
    block.kind === "ask" && (block === pendingAsk || batchAnswer)
      ? {
          ...block,
          status: "answered" as const,
          answer: batchAnswer?.[index]?.recorded ?? recordedAnswer,
          ...(draft &&
            editedBody !== undefined && { outgoingDraft: { ...draft, body: editedBody } }),
        }
      : block,
  );
  await tx.message.update({ where: { id: message.id }, data: { blocks } });
  const fromCall =
    Boolean(input.fromCall) || recordsCallUtterance || isCallClientNonce(input.clientNonce);
  const taskOwnerAnswer =
    !secretAsk && !approvalAsk && !fromCall && input.answeredByUserId === run.userId
      ? cardAnswer?.kind === "multiple"
        ? cardAnswer.selected
            .map(({ id }) => pendingAsk.actions?.find((action) => action.id === id)?.label ?? id)
            .join(", ")
        : cardAnswer?.kind === "text"
          ? cardAnswer.text
          : (selectedChoice?.label ?? input.choiceAnswer ?? input.answer)
      : undefined;
  const updated = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: run.botId,
    type: "thread.message.updated",
    runId: input.runId,
    payload: {
      messageId: message.id,
      messageSeq: message.seq,
      role: "bot",
      blocks,
      ...(taskOwnerAnswer && {
        taskOwnerAnswer,
        taskOwnerQuestion: pendingAsk.text,
        taskOwnerAnswerUserId: input.answeredByUserId,
        ...(batchAnswer &&
          batch && {
            taskOwnerBatchDecisions: batchAnswer.map((answer, index) => ({
              question: batch[index]!.text,
              answer: answer.selected ? answer.selected.map(({ label }) => label) : answer.text,
            })),
          }),
      }),
      ...(input.answerSourceMessageId
        ? { answerSourceMessageId: input.answerSourceMessageId }
        : {}),
    },
  });
  if (
    input.answeredByUserId === run.userId &&
    !run.memberGrant &&
    !secretAsk &&
    !approvalAsk &&
    !fromCall
  ) {
    let workPoolPoolId = run.workPoolPoolId ?? null;
    let workPoolItemId = run.workPoolItemId ?? null;
    if ((!workPoolPoolId || !workPoolItemId) && run.workPoolSourceRunId) {
      const sourceRun = await tx.run.findFirst({
        where: {
          id: run.workPoolSourceRunId,
          spaceId: input.spaceId,
          userId: run.userId,
          botId: run.botId,
          threadId: input.threadId,
        },
        select: { workPoolPoolId: true, workPoolItemId: true },
      });
      workPoolPoolId = sourceRun?.workPoolPoolId ?? null;
      workPoolItemId = sourceRun?.workPoolItemId ?? null;
    }
    if (workPoolPoolId && workPoolItemId) {
      const decisionEntries =
        batchAnswer && batch
          ? batchAnswer.flatMap((answer, index) => {
              const questionBlock = batch[index];
              if (
                !questionBlock ||
                questionBlock.input === "secret" ||
                questionBlock.credential ||
                questionBlock.loginRequestEffectId ||
                questionBlock.approvalEffectId ||
                questionBlock.reviewMode ||
                questionBlock.botSettings
              ) {
                return [];
              }
              const resolved = answer.selected
                ? answer.selected.map(({ label }) => label).join(", ")
                : answer.text;
              return resolved ? [{ question: questionBlock.text, answer: resolved }] : [];
            })
          : !pendingAsk.botSettings &&
              !pendingAsk.loginRequestEffectId &&
              !pendingAsk.credential &&
              !pendingAsk.reviewMode &&
              taskOwnerAnswer
            ? [{ question: pendingAsk.text, answer: taskOwnerAnswer }]
            : [];
      if (decisionEntries.length) {
        await recordWorkPoolDecisionsInTransaction(tx, {
          spaceId: input.spaceId,
          poolId: workPoolPoolId,
          itemId: workPoolItemId,
          answeredByUserId: input.answeredByUserId,
          sourceMessageId: message.id,
          sourceEventSeq: updated.seq,
          sourceRunId: input.runId,
          entries: decisionEntries,
        });
      }
    }
  }
  if (taskOwnerAnswer) {
    const ownerReference = `answer:${updated.id}`;
    await tx.run.updateMany({
      where: { id: input.runId, spaceId: input.spaceId },
      data: { ownerMessageIds: { push: ownerReference } },
    });
    const scope = { spaceId: input.spaceId, userId: run.userId, botId: run.botId };
    const data = { ownerMessageIds: { push: ownerReference } };
    if (run.holdingId) {
      await tx.scratchpadItem.updateMany({ where: { ...scope, id: run.holdingId }, data });
    }
    if (tx.t3ThreadBinding) {
      const wake = await tx.t3ThreadBinding.findFirst({
        where: { ...scope, wakeRunId: input.runId },
        select: { id: true },
      });
      const bindings = wake
        ? [wake]
        : await tx.t3ThreadBinding.findMany({
            where: {
              ...scope,
              OR: [{ sourceRunId: input.runId }, { requestRunId: input.runId }],
            },
            select: { id: true },
            take: 2,
          });
      if (bindings.length === 1) {
        await tx.t3ThreadBinding.updateMany({
          where: { ...scope, id: bindings[0]!.id },
          data,
        });
      }
    }
  }
  const stateEvent =
    run.trigger === WORK_POOL_TRIGGER
      ? await appendEventInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          botId: run.botId,
          runId: input.runId,
          type: "run.queued",
          payload: { trigger: WORK_POOL_TRIGGER },
        })
      : updated;
  return {
    threadId: updated.threadId,
    seq: stateEvent.seq,
    ...(ordinaryApproval ? { ordinaryApproval: true } : {}),
    ...(approvalEffect
      ? {
          approvalDecision: {
            effectId: approvalEffect.id,
            decision:
              input.answer === "always"
                ? "always"
                : input.answer === ALLOW_RUN_WEB_READ_ACTION
                  ? ALLOW_RUN_WEB_READ_ACTION
                  : input.answer === "allow"
                    ? "allow"
                    : "deny",
            happenedAt: updated.createdAt,
            createdRules,
          },
        }
      : {}),
  };
}

export async function answerRunInput(
  prisma: PrismaClient,
  input: AnswerRunInput,
  realtime?: RealtimeFanout,
  runSecretWriter?: RunSecretWriter,
  resolveApprovalBatch?: ResolveApprovalBatch,
  editOutgoingDraft?: EditOutgoingDraft,
): Promise<boolean> {
  const commit = (writer = runSecretWriter) =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) =>
      commitAnswerRunInput(tx, input, writer, { resolveApprovalBatch, editOutgoingDraft }),
    );
  const committed = runSecretWriter?.withPrepared
    ? await runSecretWriter.withPrepared(prisma, input, commit)
    : await commit();

  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  if (committed.ordinaryApproval)
    await notifyDelegatedApprovalParent(prisma, realtime, input.runId);
  if (committed.approvalDecision) {
    await recordManualApprovalAudit(
      prisma,
      { spaceId: input.spaceId, userId: input.answeredByUserId },
      { runId: input.runId, threadId: committed.threadId },
      committed.approvalDecision,
    );
  }
  return true;
}

export async function answerDelegatedApproval(
  prisma: PrismaClient,
  input: AnswerDelegatedApprovalInput,
  realtime?: RealtimeFanout,
  resolveApprovalBatch?: ResolveApprovalBatch,
): Promise<"accepted" | "already_answered" | "conflict"> {
  const result = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const run = await lockDelegatedApproval(tx, input);
      if (!run) return "conflict" as const;
      const [message, effect] = await Promise.all([
        tx.message.findFirst({
          where: {
            id: input.messageId,
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            role: "bot",
          },
          select: { blocks: true },
        }),
        tx.externalEffect.findFirst({
          where: {
            id: input.effectId,
            spaceId: input.spaceId,
            runId: run.id,
            kind: { notIn: PROTECTED_APPROVAL_TOOLS },
          },
          select: { status: true },
        }),
      ]);
      const parsed = MessageBlockSchema.array().safeParse(message?.blocks);
      const ask = parsed.data
        ?.filter(ordinaryApprovalCard)
        .find((block) => block.approvalEffectId === input.effectId);
      if (!ask || !effect) return "conflict" as const;
      if (ask.status === "answered")
        return ask.answer === input.action ? ("already_answered" as const) : ("conflict" as const);
      if (
        ask.status !== "pending" ||
        effect.status !== "intended" ||
        run.status !== "waiting_input"
      )
        return "conflict" as const;
      const nonceDigest = createHash("sha256").update(input.clientNonce).digest("hex");
      const priorNonce = await tx.externalEffect.findFirst({
        where: { id: { not: input.effectId }, runId: run.id, delegatedApprovalNonce: nonceDigest },
        select: { id: true },
      });
      if (priorNonce) return "conflict" as const;
      return (
        (await commitAnswerRunInput(
          tx,
          {
            spaceId: input.spaceId,
            threadId: run.threadId,
            runId: run.id,
            messageId: input.messageId,
            answeredByUserId: input.userId,
            answer: input.action,
          },
          undefined,
          { resolveApprovalBatch },
          { effectId: input.effectId, nonceDigest },
        )) ?? "conflict"
      );
    }),
  );
  if (typeof result === "string") return result;
  await notifyRealtime(realtime, result.threadId, result.seq);
  await notifyDelegatedApprovalParent(prisma, realtime, input.runId);
  if (result.approvalDecision) {
    await recordManualApprovalAudit(
      prisma,
      { spaceId: input.spaceId, userId: input.userId },
      { runId: input.runId, threadId: result.threadId },
      result.approvalDecision,
    );
  }
  return "accepted";
}

/** Read-only eligibility for a targeted or immediately preceding ordinary question. */
export async function findEligibleWaitingTextAsk(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    runId: string;
    answeredByUserId: string;
    answer: string;
    taskPrompt?: string;
    choiceAnswer?: string;
    answerSourceMessageId?: string;
    fromCall?: boolean;
    beforeMessageSeq?: number;
    targetsWaitingRun?: boolean;
    replyToMessageId?: string;
    singlePendingAsk?: boolean;
  },
): Promise<{ messageId: string; pendingAsk: Extract<MessageBlock, { kind: "ask" }> } | null> {
  if (!input.answer.trim()) return null;
  const found = await findPendingAsk(tx, input);
  if (
    !found ||
    found.grouped ||
    !isOrdinaryTextAnswerableAsk(found.pendingAsk, found.blocks, {
      singlePendingAsk: input.singlePendingAsk,
    })
  )
    return null;
  const matched = { messageId: found.messageId, pendingAsk: found.pendingAsk };
  if (input.replyToMessageId) return input.replyToMessageId === found.messageId ? matched : null;
  if (input.targetsWaitingRun) return matched;
  let beforeSeq = input.beforeMessageSeq;
  while (true) {
    const latest = await tx.message.findFirst({
      where: {
        threadId: input.threadId,
        ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }),
      },
      orderBy: { seq: "desc" },
      select: { id: true, seq: true, role: true, blocks: true, replyToMessageId: true },
    });
    if (!latest) return null;
    if (!messageReaction({ ...latest, blocks: latest.blocks as MessageBlock[] }))
      return latest.id === found.messageId ? matched : null;
    beforeSeq = latest.seq;
  }
}

/** Read-only eligibility for a targeted or immediately preceding ordinary question. */
export async function eligibleWaitingTextAnswer(
  tx: Prisma.TransactionClient,
  input: Parameters<typeof findEligibleWaitingTextAsk>[1],
): Promise<string | null> {
  const found = await findEligibleWaitingTextAsk(tx, input);
  return found?.messageId ?? null;
}

/** Commit only ordinary answers that pass the read-only composer eligibility check. */
export async function answerWaitingRunWithTextInTransaction(
  tx: Prisma.TransactionClient,
  input: Parameters<typeof findEligibleWaitingTextAsk>[1],
  resolveAnswer?: (pendingAsk: Extract<MessageBlock, { kind: "ask" }>) => {
    answer: string;
    choiceAnswer?: string;
    taskPrompt?: string;
  },
): Promise<{ threadId: string; seq: number } | null> {
  const found = await findEligibleWaitingTextAsk(tx, input);
  if (!found) return null;
  const resolved = resolveAnswer ? resolveAnswer(found.pendingAsk) : undefined;
  const answer = (resolved?.answer ?? input.answer).trim();
  if (!answer) return null;
  return commitAnswerRunInput(tx, {
    ...input,
    ...(resolved ? { choiceAnswer: resolved.choiceAnswer, taskPrompt: resolved.taskPrompt } : {}),
    messageId: found.messageId,
    answer,
  });
}

async function bindScriptedPause(
  tx: Prisma.TransactionClient,
  input: {
    runId: string;
    spaceId: string;
    attemptId: string;
    leaseFence: number;
    scriptedState?: Prisma.InputJsonObject;
    blocks?: MessageBlock[];
  },
  pause: { kind: "input"; messageId: string } | { kind: "takeover"; eventSeq: number },
): Promise<void> {
  if (!input.scriptedState) return;
  const stored = input.scriptedState;
  if (
    stored.kind !== "scripted-state" ||
    (stored.version !== 2 && stored.version !== 4) ||
    stored.runId !== input.runId ||
    stored.attemptId !== input.attemptId ||
    stored.fence !== input.leaseFence
  )
    throw new Error("Scripted pause does not belong to this attempt");
  if (stored.version === 4) {
    const pending = stored.pendingEffect;
    const [card, otherAsk] = input.blocks?.filter((block) => block.kind === "ask") ?? [];
    if (
      pause.kind !== "input" ||
      !pending ||
      typeof pending !== "object" ||
      Array.isArray(pending) ||
      !("id" in pending) ||
      typeof pending.id !== "string" ||
      pending.kind !== "save_page" ||
      pending.requestKind !== SHARED_PAGE_UPDATE_REQUEST_KIND ||
      typeof pending.idempotencyKey !== "string" ||
      typeof pending.requestDigest !== "string" ||
      !card ||
      otherAsk ||
      card.status !== "pending" ||
      card.approvalEffectId !== pending.id
    ) {
      throw new Error("Scripted Page approval does not match this pause");
    }
    const effect = await tx.externalEffect.findFirst({
      where: {
        id: pending.id,
        runId: input.runId,
        spaceId: input.spaceId,
        kind: "save_page",
        idempotencyKey: pending.idempotencyKey,
        status: "intended",
      },
      select: { request: true },
    });
    const request = SharedPageUpdateRequestSchema.safeParse(effect?.request);
    if (
      !request.success ||
      !matchesSharedPageApprovalCard(card, request.data) ||
      createHash("sha256").update(stableJsonValue(effect?.request)).digest("hex") !==
        pending.requestDigest
    ) {
      throw new Error("Scripted Page approval does not match this pause");
    }
  }
  const updated = await tx.run.updateMany({
    where: {
      id: input.runId,
      leaseFence: input.leaseFence,
      status: pause.kind === "input" ? "waiting_input" : "waiting_takeover",
    },
    data: {
      scriptedState: {
        ...stored,
        pause: { ...pause, attemptId: input.attemptId, fence: input.leaseFence },
      },
    },
  });
  if (updated.count !== 1) throw new Error("Scripted pause lost its run fence");
}

export async function pauseRunForInput(
  prisma: PrismaClient,
  input: PauseRunForInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Thread row first, then run rows — the same order as clearThread and finalizeRun, so a
    // concurrent clear cannot deadlock against this transaction.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    if (
      input.historyGrant &&
      !(await lockRunHistoryGrant(tx, {
        ...input.historyGrant,
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      }))
    )
      return null;
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: "waiting_input",
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(input.offeredActions?.length
          ? { checkpoint: choiceAskCheckpoint(input.offeredActions) }
          : {}),
      },
    });
    if (paused.count !== 1) return null;
    await expireComputerExecutionLeases(tx, { runId: input.runId });

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: "waiting_input", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");

    const message = await createThreadMessageInTransaction(tx, {
      threadId: input.threadId,
      role: "bot",
      blocks: input.blocks,
      botId: input.botId,
      runId: input.runId,
    });
    await bindScriptedPause(tx, input, { kind: "input", messageId: message.id });
    const response = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.created",
      runId: input.runId,
      payload: {
        messageId: message.id,
        messageSeq: message.seq,
        role: "bot",
        blocks: input.blocks,
      },
    });
    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "run.waiting_input",
      runId: input.runId,
      payload: {},
    });
    await tx.event.deleteMany({
      where: { runId: input.runId, type: { in: ["thread.progress", "run.activity"] } },
    });
    return {
      threadId: waitingEvent.threadId,
      seq: waitingEvent.seq,
      firstResponseRunId: response.firstResponse ? input.runId : undefined,
    };
  });

  if (!committed) return false;
  await notifyCommittedEvent(
    prisma,
    realtime,
    committed.threadId,
    committed.seq,
    committed.firstResponseRunId,
  );
  if (input.blocks.some(ordinaryApprovalCard))
    await notifyDelegatedApprovalParent(prisma, realtime, input.runId);
  return true;
}

export async function pauseRunForTakeover(
  prisma: PrismaClient,
  input: PauseRunForTakeover,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: "waiting_takeover",
        leaseOwner: null,
        leaseExpiresAt: null,
        checkpoint: null,
      },
    });
    if (paused.count !== 1) return null;

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: "waiting_takeover", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");

    // Serialize with concurrent computer/takeover grants that mutate the same row.
    await tx.$queryRaw`
      SELECT id FROM computers WHERE id = ${input.computerId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const computer = await tx.computer.findFirst({
      where: { id: input.computerId, spaceId: input.spaceId },
      select: {
        controlHolder: true,
        controlBotId: true,
        controlLeaseId: true,
        controlLeaseExpiresAt: true,
      },
    });
    const now = new Date();
    const activeUserLease = Boolean(
      computer?.controlHolder === "user" &&
        computer.controlLeaseId &&
        computer.controlLeaseExpiresAt &&
        computer.controlLeaseExpiresAt.getTime() > now.getTime(),
    );
    // Keep an active same-bot user lease so Skip / I'm done appear immediately.
    // Preserve another bot's active lease — computer/takeover owns revocation. Do not attach
    // this run to that lease: release validates controlBotId and could clear the binding without
    // resuming the waiting run. The requesting bot's takeover flow binds it after revocation.
    // Otherwise clear stale control, but bind controlRunId so takeoverRequested is true.
    const retainControl = Boolean(activeUserLease && computer?.controlBotId === input.botId);
    const preserveForeignLease = Boolean(
      activeUserLease && computer?.controlBotId && computer.controlBotId !== input.botId,
    );
    const marked = await tx.computer.updateMany({
      where: {
        id: input.computerId,
        spaceId: input.spaceId,
        state: "running",
        restorePending: false,
        stopRequestedAt: null,
      },
      data: retainControl
        ? { state: "running", controlRunId: input.runId }
        : preserveForeignLease
          ? { state: "running" }
          : {
              state: "running",
              controlHolder: "none",
              controlLeaseId: null,
              controlLeaseExpiresAt: null,
              controlBotId: null,
              controlRunId: input.runId,
            },
    });
    if (marked.count !== 1) throw new Error("Computer was not available to mark for takeover");

    if (input.effect) {
      const completed = await tx.externalEffect.updateMany({
        where: {
          id: input.effect.id,
          spaceId: input.spaceId,
          runId: input.runId,
          kind: "request_takeover",
          status: { equals: input.effect.expectedStatus, in: ["intended", "approved"] },
        },
        data: { status: "completed", result: { takeover: "requested" } },
      });
      if (completed.count !== 1) throw new Error("Takeover approval effect was not available");
    }

    let firstResponse = false;
    if (input.scriptedState || input.effect) {
      // Durable cards commit with the receipt that makes their pause resumable.
      const blocks: MessageBlock[] = [{ kind: "computer", state: "Needs you", text: input.reason }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "bot",
        blocks,
        botId: input.botId,
        runId: input.runId,
        markUnread: true,
      });
      const response = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: input.runId,
        payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
      });
      firstResponse = response.firstResponse;
    }

    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "computer.takeover.requested",
      runId: input.runId,
      payload: {
        reason: input.reason,
        takeoverRequested: true,
        retainedControl: retainControl,
      },
    });
    await bindScriptedPause(tx, input, { kind: "takeover", eventSeq: waitingEvent.seq });
    await tx.event.deleteMany({
      where: { runId: input.runId, type: { in: ["thread.progress", "run.activity"] } },
    });
    return {
      threadId: waitingEvent.threadId,
      seq: waitingEvent.seq,
      firstResponseRunId: firstResponse ? input.runId : undefined,
    };
  });

  if (!committed) return false;
  await notifyCommittedEvent(
    prisma,
    realtime,
    committed.threadId,
    committed.seq,
    committed.firstResponseRunId,
  );
  return true;
}

export async function finalizeComputerControlRelease(
  prisma: PrismaClient,
  input: FinalizeComputerControlReleaseInput,
  realtime?: RealtimeFanout,
): Promise<FinalizeComputerControlReleaseResult | false> {
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const runScope = input.runId
        ? {
            id: input.runId,
            spaceId: input.spaceId,
            botId: input.botId,
            thread: takeoverThreadScope(input),
          }
        : null;
      const controlledRun = runScope
        ? await tx.run.findFirst({
            where: runScope,
            select: { threadId: true, status: true },
          })
        : null;
      const bot = await tx.bot.findFirst({
        where: { id: input.botId, spaceId: input.spaceId },
        select: { thread: { select: { id: true } } },
      });
      const threadId = input.memberThreadId ?? controlledRun?.threadId ?? bot?.thread?.id;
      if (threadId) {
        // Match pause, clear and Stop: Thread, then Run, then Computer.
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      }

      const lockedRun =
        controlledRun && input.runId
          ? await lockTakeoverRunInTransaction(tx, {
              ...input,
              runId: input.runId,
              threadId: controlledRun.threadId,
            })
          : null;

      const cleared = await tx.computer.updateMany({
        where: {
          id: input.computerId,
          spaceId: input.spaceId,
          controlBotId: input.botId,
          controlLeaseId: input.leaseId,
          ...(input.memberThreadId && { memberThreadId: input.memberThreadId }),
          controlRunId: input.runId,
          state: { notIn: ["suspending", "restoring", "quarantined", "needs_recovery"] },
          stopRequestedAt: null,
        },
        data: {
          controlHolder: input.holder,
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlBotId: null,
          controlRunId: null,
        },
      });
      if (cleared.count !== 1) return null;

      const checkpoint =
        input.reason === "skipped" || input.reason === "expired" ? "takeover-skipped" : "takeover";
      const resumed =
        lockedRun && input.runId
          ? await tx.run.updateMany({
              where: {
                id: input.runId,
                spaceId: input.spaceId,
                botId: input.botId,
                status: "waiting_takeover",
              },
              data: {
                status: "queued",
                wakeAt: new Date(),
                checkpoint,
              },
            })
          : { count: 0 };
      // A steered continue may already hold the run as leased/running. Stamp the
      // checkpoint without stealing the lease so the worker can restore tools.
      const stamped =
        lockedRun && input.runId && resumed.count !== 1
          ? await tx.run.updateMany({
              where: {
                id: input.runId,
                spaceId: input.spaceId,
                botId: input.botId,
                status: { in: ["leased", "running"] },
              },
              data: { checkpoint },
            })
          : { count: 0 };
      const runId = resumed.count === 1 || stamped.count === 1 ? input.runId : null;

      if (!threadId) return { threadId: null, seq: null, runId };
      if (lockedRun && input.runId) {
        await settleReleasedTakeoverCardsInTransaction(tx, {
          spaceId: input.spaceId,
          threadId,
          botId: input.botId,
          runId: input.runId,
          reason: input.reason,
        });
      }
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId,
        botId: input.botId,
        runId: runId ?? undefined,
        type: "computer.takeover.released",
        payload: {
          holder: input.holder,
          leaseId: input.leaseId,
          reason: input.reason,
        },
      });
      return { threadId: event.threadId, seq: event.seq, runId };
    }),
  );

  if (!committed) return false;
  if (committed.threadId && committed.seq !== null) {
    await notifyRealtime(realtime, committed.threadId, committed.seq);
  }
  return { runId: committed.runId };
}

/** A Run may own a private thread, a group, or an external conversation. */
function takeoverThreadScope(input: { spaceId: string; botId: string }): Prisma.ThreadWhereInput {
  return {
    spaceId: input.spaceId,
    OR: [
      { botId: input.botId },
      { groupId: { not: null } },
      { externalConversationId: { not: null } },
    ],
  };
}

async function lockTakeoverRunInTransaction(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string; runId: string },
) {
  await tx.$queryRaw`SELECT id FROM runs WHERE id = ${input.runId} AND "spaceId" = ${input.spaceId}
    AND "botId" = ${input.botId} AND "threadId" = ${input.threadId} FOR UPDATE`;
  return tx.run.findFirst({
    where: {
      id: input.runId,
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      thread: takeoverThreadScope(input),
    },
    select: { status: true },
  });
}

export interface BindWaitingTakeoverControlInput {
  spaceId: string;
  botId: string;
  computerId: string;
  controlLeaseId: string;
  controlRunId: string | null;
}

/** Bind the current execution fence and its grant event in one commit. */
export async function bindWaitingTakeoverControl(
  prisma: PrismaClient,
  input: BindWaitingTakeoverControlInput,
  notify?: (threadId: string, seq: number) => Promise<void>,
): Promise<boolean> {
  const committed = await withTransactionRetry(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const observedLease = await tx.computerExecutionLease.findUnique({
        where: { computerId_botId: { computerId: input.computerId, botId: input.botId } },
        select: { runId: true, fence: true },
      });
      if (!observedLease || observedLease.runId === input.controlRunId) return null;
      const candidate = await tx.run.findFirst({
        where: {
          id: observedLease.runId,
          spaceId: input.spaceId,
          botId: input.botId,
          thread: takeoverThreadScope(input),
        },
        select: { threadId: true, status: true },
      });
      if (candidate?.status !== "waiting_takeover") return null;
      const threadId = candidate.threadId;
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      const run = await lockTakeoverRunInTransaction(tx, {
        ...input,
        threadId,
        runId: observedLease.runId,
      });
      if (run?.status !== "waiting_takeover") return null;
      const [currentLease] = await tx.$queryRaw<Array<{ runId: string; fence: number }>>`
      SELECT "runId", fence FROM computer_execution_leases
      WHERE "computerId" = ${input.computerId} AND "botId" = ${input.botId} FOR UPDATE`;
      if (
        !currentLease ||
        currentLease.runId !== observedLease.runId ||
        currentLease.fence !== observedLease.fence
      )
        return null;
      const bound = await tx.computer.updateMany({
        where: {
          id: input.computerId,
          spaceId: input.spaceId,
          controlLeaseId: input.controlLeaseId,
          controlBotId: input.botId,
          controlRunId: input.controlRunId,
        },
        data: { controlRunId: currentLease.runId },
      });
      if (bound.count !== 1) return null;
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId,
        botId: input.botId,
        runId: currentLease.runId,
        type: "computer.takeover.granted",
        payload: { leaseId: input.controlLeaseId, takeoverRequested: true },
      });
      return { threadId, seq: event.seq };
    }),
  );
  if (!committed) return false;
  await notify?.(committed.threadId, committed.seq);
  return true;
}

interface SettleReleasedTakeoverCardsInput {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  reason: unknown;
  lease?: RunLease;
}

/** Resume repairs a missed settlement without rewriting an already settled card. */
export async function settleReleasedTakeoverCards(
  prisma: PrismaClient,
  input: SettleReleasedTakeoverCardsInput,
  notify?: (threadId: string, seq: number) => Promise<void>,
): Promise<void> {
  const seq = await withTransactionRetry(() =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      return settleReleasedTakeoverCardsInTransaction(tx, input);
    }),
  );
  if (seq !== null) await notify?.(input.threadId, seq);
}

async function settleReleasedTakeoverCardsInTransaction(
  tx: Prisma.TransactionClient,
  input: SettleReleasedTakeoverCardsInput,
): Promise<number | null> {
  const run = await lockTakeoverRunInTransaction(tx, input);
  if (!run || run.status === "cancelled") return null;
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, botId: input.botId, role: "bot" },
    select: { id: true, seq: true, blocks: true },
  });
  let lastSeq: number | null = null;
  for (const message of messages) {
    const parsed = MessageBlockSchema.array().safeParse(message.blocks);
    if (!parsed.success) continue;
    const blocks = releasedTakeoverComputerBlocks(parsed.data, input.reason);
    if (!blocks) continue;
    await tx.message.update({
      where: { id: message.id },
      data: { blocks: blocks as Prisma.InputJsonValue },
    });
    const updated = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.updated",
      runId: input.runId,
      lease: input.lease,
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
    });
    lastSeq = updated.seq;
  }
  return lastSeq;
}

function alwaysAllowedSite(effect: {
  kind: string;
  request: Prisma.JsonValue;
}): string | undefined {
  if (!SITE_SENDING_TOOLS.has(effect.kind)) return undefined;
  const request = effect.request as { url?: unknown } | null;
  return typeof request?.url === "string" ? urlSite(request.url) : undefined;
}
