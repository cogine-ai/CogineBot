import { isDeepStrictEqual } from "node:util";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  blocksToAgentHistoryText,
  callIdFromClientNonce,
  isConversationalRun,
  messageBypassesQuotaWait,
  messageBypassesTakeoverWait,
  messagingChannelId,
  resolveMessagingAskReply,
  STEERING_CONTINUATION_PROMPT,
  THREAD_HIDDEN_RUN_TRIGGERS,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { PrismaClient } from "../client.js";
import { Prisma } from "../client.js";
import {
  ownedConnectionSelection,
  updateTaskConnectionSelection,
} from "../connection-selection.js";
import { createThreadMessageInTransaction } from "../messages.js";
import { lockBotCreationIntro } from "../repos.js";
import { reserveRunProgressResetInTransaction } from "../run-progress.js";
import { IsolationError } from "../scope.js";
import { withTransactionRetry } from "../transaction-retry.js";
import { answerWaitingRunWithTextInTransaction } from "./run-input.js";
import { appendEventInTransaction, notifyRealtime } from "./stream.js";

export interface ClaimSteeringInput {
  threadId: string;
  botId: string;
  runId: string;
  leaseOwner: string;
  leaseFence: number;
  seenIds: string[];
  /** Only a Pi turn that is already running may grant a fresh owner progress budget. */
  liveProgressReset?: true;
}

export interface ClaimedSteeringMessage {
  id: string;
  messageId: string;
  text: string;
  blocks: MessageBlock[];
  /** This claimed message was authored by the authenticated owner of this run. */
  ownerInput?: true;
  /** A new progress window was committed atomically with this live claim. */
  progressResetAt?: Date;
}

export class MessagingRouteAlreadyChosen extends Error {}

export class MessageRoutineSelectionChanged extends Error {}

/** Durable claim while wakeMessageRoutines may still be writing its wake nonce. */
export const MESSAGE_ROUTING_REASON = "message_routine_routing";

/** One-shot grace claim; a second expiry promotes to agent delivery. */
export const MESSAGE_ROUTING_REARMED_REASON = "message_routine_routing_rearmed";

/** Exclusive claim while TeamChat is creating the fallback agent run. */
export const TEAMCHAT_AGENT_OWNERSHIP_REASON = "message_teamchat_agent";

export function installedSlackProviderId(installationId: string): string {
  return `slack~${installationId}`;
}

export type TeamChatInstallationGrant = {
  id: string;
  workspaceId: string;
  clientId: string;
  revision: number;
  installerId: string;
};

export type TeamChatMessageClaim = {
  id: string;
  competingNonce: string;
  installation?: TeamChatInstallationGrant;
} & (
  | { route: "routine"; verifySender: (tx: Prisma.TransactionClient) => Promise<boolean> }
  | { route: "agent" }
);

export interface SendUserMessageInput {
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  blocks: MessageBlock[];
  prompt: string;
  trigger: "user" | "follow_up" | "webhook" | "messaging";
  clientNonce?: string;
  /** Server-owned receipt for a verified messaging delivery. */
  messagingReceiptKey?: string;
  /** Identity of the authenticated sender of a direct delivery; absent for group fan-out. */
  messagingOwnerIdentityId?: string;
  /** Server-owned route reservation checked in the Run creation transaction. */
  teamChatClaim?: TeamChatMessageClaim;
  linkMessageToRun?: boolean;
  /** When false, persist the user message without starting a run (team-chat transcript). */
  createRun?: boolean;
  /** When true, start a new run even if the bot is already busy (team-chat delivery). */
  allowParallelRun?: boolean;
  /** Exact Routine prompts used to compose an inbound delivery. */
  routineSources?: {
    trigger: "webhook" | "github" | "messaging";
    messageProvider?: string;
    routines: Array<{ id: string; prompt: string; name?: string; webhookFilter?: unknown }>;
  };
  /** Model every routine in an inbound delivery agreed on. */
  modelPin?: {
    /** Trusted Routine rows which produced this server-side capture. */
    routineIds: string[];
    modelProvider: string;
    modelId: string;
    modelCredentialId?: string | null;
    thinkingLevel: string | null;
  };
}

export interface SendUserMessageResult {
  messageId: string;
  seq: number;
  taskId: string | null;
  runId: string | null;
}

async function lockInboundRoutines(tx: Prisma.TransactionClient, input: SendUserMessageInput) {
  const pin = input.modelPin;
  const source = input.trigger === "webhook" ? input.routineSources : undefined;
  const sourceRoutines = source?.routines ?? [];
  if (pin?.routineIds.length === 0) throw new IsolationError("Routine model selection changed.");
  const ids = [
    ...new Set([...(pin?.routineIds ?? []), ...sourceRoutines.map(({ id }) => id)]),
  ].sort();
  if (ids.length === 0) return undefined;
  const routines = await tx.$queryRaw<
    Array<{
      id: string;
      prompt: string;
      name: string;
      active: boolean;
      webhookEnabled: boolean;
      webhookFilter: Prisma.JsonValue;
      githubEnabled: boolean;
      messageProvider: string | null;
      groupScoped: boolean;
      authorizedInstructions: string | null;
      authorizedSites: string[];
      modelProvider: string | null;
      modelId: string | null;
      modelCredentialId: string | null;
      thinkingLevel: string | null;
    }>
  >(Prisma.sql`
    SELECT id, prompt, name, active, "webhookEnabled", "webhookFilter", "githubEnabled", "messageProvider", "groupScoped",
      "authorizedInstructions", "authorizedSites",
      "modelProvider", "modelId", "modelCredentialId", "thinkingLevel"
    FROM routines
    WHERE id IN (${Prisma.join(ids)}) AND "userId"=${input.userId}
      AND "spaceId"=${input.spaceId} AND "botId"=${input.botId}
    ORDER BY id FOR UPDATE`);
  const byId = new Map(routines.map((routine) => [routine.id, routine]));
  if (sourceRoutines.some(({ id }) => byId.get(id)?.groupScoped)) {
    if (input.teamChatClaim?.route === "routine") throw new MessageRoutineSelectionChanged();
    throw new IsolationError("Routine source conversation changed.");
  }
  if (
    pin?.routineIds.some((id) => {
      const routine = byId.get(id);
      return (
        !routine ||
        routine.modelProvider !== pin.modelProvider ||
        routine.modelId !== pin.modelId ||
        routine.modelCredentialId !== (pin.modelCredentialId ?? null) ||
        routine.thinkingLevel !== pin.thinkingLevel
      );
    })
  ) {
    if (input.teamChatClaim?.route === "routine") throw new MessageRoutineSelectionChanged();
    throw new IsolationError("Routine model selection changed.");
  }
  if (pin?.modelCredentialId) {
    const credential = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM user_model_credentials WHERE id=${pin.modelCredentialId}
        AND "userId"=${input.userId} AND provider=${pin.modelProvider} FOR KEY SHARE`);
    if (credential.length !== 1) throw new IsolationError("Model connection is unavailable.");
  }
  if (!source || sourceRoutines.length === 0) return undefined;
  const instructions: string[] = [];
  const sites = new Set<string>();
  const inboundRoutineIds = new Set<string>();
  for (const captured of sourceRoutines) {
    const routine = byId.get(captured.id);
    const enabled =
      routine &&
      (source.trigger === "webhook"
        ? routine.webhookEnabled
        : source.trigger === "github"
          ? routine.githubEnabled
          : Boolean(source.messageProvider && routine.messageProvider === source.messageProvider));
    if (
      !routine?.active ||
      !enabled ||
      captured.prompt !== routine.prompt ||
      (source.trigger === "webhook" &&
        !isDeepStrictEqual(captured.webhookFilter ?? null, routine.webhookFilter ?? null)) ||
      (captured.name !== undefined && captured.name !== routine.name)
    ) {
      // Edited filters can change whether the delivery should exist at all.
      if (
        input.teamChatClaim?.route === "routine" ||
        (source.trigger === "webhook" &&
          (captured.webhookFilter != null || routine?.webhookFilter != null))
      )
        throw new MessageRoutineSelectionChanged();
      continue;
    }
    inboundRoutineIds.add(routine.id);
    if (routine.authorizedInstructions) instructions.push(routine.authorizedInstructions);
    for (const site of routine.authorizedSites) sites.add(site);
  }
  return {
    inboundRoutineIds: [...inboundRoutineIds],
    task: { routineInstructions: instructions.join("\n\n") || null, routineSites: [...sites] },
  };
}

function steeredRoutineIds(rows: readonly { inboundRoutineIds: string[] }[]) {
  return [...new Set(rows.flatMap((row) => row.inboundRoutineIds ?? []))];
}

async function lockTeamChatClaim(
  tx: Prisma.TransactionClient,
  input: SendUserMessageInput,
  claim: TeamChatMessageClaim,
) {
  const routine = claim.route === "routine";
  const installation = claim.installation;
  if (
    (routine && (input.trigger !== "webhook" || input.routineSources?.trigger !== "messaging")) ||
    (!routine && input.trigger !== "messaging")
  )
    throw new MessagingRouteAlreadyChosen();

  // Pause, removal, credential rotation and membership changes serialize with admission.
  const grant = installation
    ? (
        await tx.$queryRaw<Array<{ acceptAfter: Date }>>`
        SELECT i."acceptAfter"
        FROM messaging_installations i
        JOIN bots b ON b.id = i."botId" AND b."spaceId" = i."spaceId" AND b."userId" = i."userId"
        JOIN space_members m ON m."spaceId" = i."spaceId" AND m."userId" = i."userId"
        WHERE i.id = ${installation.id} AND i.provider = 'slack' AND i.status = 'active'
          AND i."clientId" = ${installation.clientId} AND i.revision = ${installation.revision}
          AND i."workspaceId" = ${installation.workspaceId} AND i."installerId" = ${installation.installerId}
          AND i."spaceId" = ${input.spaceId} AND i."userId" = ${input.userId} AND i."botId" = ${input.botId}
          AND i.ciphertext IS NOT NULL AND b."archivedAt" IS NULL
        FOR SHARE OF i, b, m
      `
      )[0]
    : undefined;
  if (installation && !grant) throw new MessagingRouteAlreadyChosen();

  // Lock the same row that the reconciler and deferred heartbeat update.
  const ownership = routine
    ? Prisma.sql`em.status IN ('deferred', 'received', 'observed')
        AND em."engagementReason" IN (${MESSAGE_ROUTING_REASON}, ${MESSAGE_ROUTING_REARMED_REASON})
        AND NOT em."senderIsBot"`
    : Prisma.sql`em.status = 'queueing' AND em."engagementReason" = ${TEAMCHAT_AGENT_OWNERSHIP_REASON}`;
  const installed =
    installation && grant
      ? Prisma.sql`AND ec.provider = ${installedSlackProviderId(installation.id)}
        AND ec."workspaceId" = ${installation.workspaceId} AND em."senderId" = ${installation.installerId}
        AND coalesce(em."slackGrantRevision", 1) = ${installation.revision}
        AND em."createdAt" > ${grant.acceptAfter}`
      : Prisma.empty;
  const [message] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT em.id FROM external_messages em
    JOIN external_conversations ec ON ec.id = em."externalConversationId"
    JOIN threads t ON t."externalConversationId" = ec.id
    WHERE em.id = ${claim.id} AND t.id = ${input.threadId}
      AND ec."spaceId" = ${input.spaceId} AND ec."userId" = ${input.userId} AND ec."botId" = ${input.botId}
      AND ${ownership} ${installed}
    FOR UPDATE OF em
  `);
  if (!message || (claim.route === "routine" && !(await claim.verifySender(tx)))) {
    throw new MessagingRouteAlreadyChosen();
  }
  // A replica may have observed the old lease before the competing receipt
  // committed. Read the receipt after locking the reservation row.
  const competing = await tx.message.findUnique({
    where: {
      threadId_clientNonce: { threadId: input.threadId, clientNonce: claim.competingNonce },
    },
    select: { id: true },
  });
  if (competing) throw new MessagingRouteAlreadyChosen();
}

export async function sendUserMessage(
  prisma: PrismaClient,
  input: SendUserMessageInput,
  realtime?: RealtimeFanout,
): Promise<SendUserMessageResult> {
  const replay = async (): Promise<SendUserMessageResult | null> => {
    if (!input.clientNonce) return null;
    const message = await prisma.message.findUnique({
      where: {
        threadId_clientNonce: {
          threadId: input.threadId,
          clientNonce: input.clientNonce,
        },
      },
      include: { sourceRuns: { orderBy: { createdAt: "asc" }, take: 1 } },
    });
    if (!message) return null;
    const created = message.sourceRuns[0];
    const run =
      created ??
      (message.runId ? await prisma.run.findUnique({ where: { id: message.runId } }) : null);
    let answeredTaskId: string | null = null;
    if (!created && run && typeof prisma.event?.findFirst === "function") {
      const answered = await prisma.event.findFirst({
        where: {
          threadId: input.threadId,
          runId: run.id,
          type: "thread.message.updated",
          payload: { path: ["answerSourceMessageId"], equals: message.id },
        },
        select: { id: true },
      });
      if (answered) answeredTaskId = run.taskId;
    }
    return {
      messageId: message.id,
      seq: message.seq,
      taskId: created?.taskId ?? answeredTaskId,
      runId: run?.id ?? null,
    };
  };
  const existing = await replay();
  if (existing) return existing;

  const commit = () =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Keep the selected model and authorized Routine snapshot consistent with enqueue.
      if (input.messagingOwnerIdentityId) await lockBotCreationIntro(tx, input.botId);
      if (input.teamChatClaim) await lockTeamChatClaim(tx, input, input.teamChatClaim);
      const routineProvenance = await lockInboundRoutines(tx, input);
      if (input.messagingReceiptKey) {
        if (
          input.trigger !== "messaging" &&
          (input.trigger !== "webhook" || input.routineSources?.trigger !== "messaging")
        ) {
          throw new IsolationError("Messaging receipt is unavailable.");
        }
        const status = input.trigger === "messaging" ? "inbound_message" : "inbound_routine";
        const claim = await tx.messagingOutbound.updateMany({
          where: {
            idempotencyKey: input.messagingReceiptKey,
            threadId: input.threadId,
            kind: "inbound",
            ...(input.messagingOwnerIdentityId && { identityId: input.messagingOwnerIdentityId }),
            status: { in: ["inbound", status] },
          },
          data: { status },
        });
        if (claim.count !== 1) throw new MessagingRouteAlreadyChosen();
      }
      let ownerMessage = input.trigger === "user" || input.trigger === "follow_up";
      if (input.messagingOwnerIdentityId) {
        if (
          input.trigger !== "messaging" ||
          !input.messagingReceiptKey ||
          input.teamChatClaim ||
          input.blocks.some((block) => block.kind === "channel_message")
        )
          throw new IsolationError("Messaging owner is unavailable.");
        // Preserve receipt → Thread order, then take Bot after Thread as settings do.
        // Lock threads FOR UPDATE upfront so an in-transaction waiting_input answer never
        // needs to upgrade FOR NO KEY UPDATE after taking FOR SHARE on identity/bot/member rows.
        const [thread] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM threads WHERE id = ${input.threadId}
            AND "spaceId" = ${input.spaceId} AND "botId" = ${input.botId}
            AND "userId" = ${input.userId} AND "groupId" IS NULL
            AND "externalConversationId" IS NULL
          FOR UPDATE
        `;
        if (!thread) throw new MessagingRouteAlreadyChosen();
        const [identity] = await tx.$queryRaw<{ id: string }[]>`
          SELECT i.id FROM messaging_identities i
          JOIN bots b ON b.id = i."botId" AND b."spaceId" = i."spaceId" AND b."userId" = i."userId"
          JOIN space_members m ON m."spaceId" = i."spaceId" AND m."userId" = i."userId"
          WHERE i.id = ${input.messagingOwnerIdentityId} AND i."spaceId" = ${input.spaceId}
            AND i."userId" = ${input.userId} AND i."botId" = ${input.botId} AND b."archivedAt" IS NULL
          FOR SHARE OF i, b, m
        `;
        if (!identity) throw new MessagingRouteAlreadyChosen();
        ownerMessage = true;
      }
      // Message first: its thread-row lock serializes the whole send against clearThread, so a
      // concurrent clear either sees the committed run and cancels it, or strictly precedes this
      // transaction. Created in separate transactions, the run could land inside the clear's
      // window and later repopulate the cleared conversation, and a clear could strand the
      // message without its event.
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "user",
        authorUserId: ownerMessage ? input.userId : undefined,
        blocks: input.blocks,
        clientNonce: input.clientNonce,
      });
      const createRun = input.createRun !== false;
      // Include the creation intro. It has no tools, so it must not absorb the message, and a
      // second run would overlap it on a dedicated computer. Pending steering waits for the
      // continuation that starts when the intro finishes.
      const activeRuns =
        createRun && !input.allowParallelRun
          ? await tx.run.findMany({
              where: {
                threadId: input.threadId,
                botId: input.botId,
                status: { in: [...ACTIVE_RUN_STATUSES] },
              },
              select: { id: true, taskId: true, trigger: true, status: true },
            })
          : [];
      const holdingRuns = activeRuns.filter(
        (run) =>
          (input.trigger !== "follow_up" ||
            isConversationalRun(run.trigger) ||
            run.trigger === "created") &&
          !messageBypassesQuotaWait(run) &&
          !messageBypassesTakeoverWait(run, input.trigger !== "webhook"),
      );
      // Steer a conversational run when there is one; a routine, webhook, or intro turn only holds the queue.
      const busy =
        holdingRuns.find(
          (run) => run.status !== "waiting_limit" && isConversationalRun(run.trigger),
        ) ??
        holdingRuns[0] ??
        null;
      let task = null;
      let run = null;
      let answeredTaskId: string | null = null;
      if (createRun && !busy) {
        task = await tx.task.create({
          data: {
            spaceId: input.spaceId,
            botId: input.botId,
            threadId: input.threadId,
            userId: input.userId,
            prompt: input.prompt,
            ...routineProvenance?.task,
            status: "queued",
          },
        });
        run = await tx.run.create({
          data: {
            spaceId: input.spaceId,
            botId: input.botId,
            threadId: input.threadId,
            taskId: task.id,
            userId: input.userId,
            status: "queued",
            trigger: input.trigger,
            inboundRoutineIds: routineProvenance?.inboundRoutineIds,
            clientNonce: input.clientNonce ? `send:${message.id}` : undefined,
            sourceMessageId: message.id,
            ...(input.modelPin
              ? {
                  modelProvider: input.modelPin.modelProvider,
                  modelId: input.modelPin.modelId,
                  modelCredentialId: input.modelPin.modelCredentialId ?? null,
                  thinkingLevel: input.modelPin.thinkingLevel,
                  modelPinned: true,
                }
              : {}),
          },
        });
        if (input.teamChatClaim?.installation) {
          // Commit the admitted Run and its installed-channel receipt together.
          // The caller may stop before its routing/status update is persisted.
          await tx.externalMessage.update({
            where: { id: input.teamChatClaim.id },
            data: { runId: run.id },
          });
        }
        if (input.linkMessageToRun) {
          await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
        }
      } else if (createRun && busy) {
        let answeredWaitingRun = false;
        if (
          input.messagingOwnerIdentityId &&
          input.trigger === "messaging" &&
          busy.status === "waiting_input" &&
          busy.trigger === "messaging"
        ) {
          const busyOrigin = await tx.run.findUnique({
            where: { id: busy.id },
            select: { sourceMessage: { select: { blocks: true } } },
          });
          const busyIsGroupChannelRun =
            Array.isArray(busyOrigin?.sourceMessage?.blocks) &&
            (busyOrigin.sourceMessage.blocks as MessageBlock[]).some(
              (block) => block.kind === "channel_message",
            );
          const rawText = input.blocks
            .filter(
              (block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text",
            )
            .map((block) => block.text)
            .join("\n")
            .trim();
          const fallbackAnswer = rawText || blocksToAgentHistoryText(input.blocks).trim();
          if (!busyIsGroupChannelRun && fallbackAnswer) {
            const answered = await answerWaitingRunWithTextInTransaction(
              tx,
              {
                spaceId: input.spaceId,
                threadId: input.threadId,
                runId: busy.id,
                answeredByUserId: input.userId,
                answer: fallbackAnswer,
                taskPrompt: input.prompt,
                answerSourceMessageId: message.id,
                beforeMessageSeq: message.seq,
                singlePendingAsk: true,
              },
              (pendingAsk) => {
                const resolved = rawText
                  ? resolveMessagingAskReply(rawText, pendingAsk.actions)
                  : { answer: fallbackAnswer };
                return {
                  answer: resolved.answer,
                  choiceAnswer: resolved.choiceAnswer,
                  taskPrompt: input.prompt,
                };
              },
            );
            if (answered) {
              answeredWaitingRun = true;
              answeredTaskId = busy.taskId;
              // Mirror attached images/files via steering so the resumed turn inspects them.
              if (input.blocks.some((block) => block.kind !== "text")) {
                await tx.steeringMessage.create({
                  data: {
                    messageId: message.id,
                    botId: input.botId,
                    userId: input.userId,
                    runId: busy.id,
                  },
                });
              }
              await tx.message.update({ where: { id: message.id }, data: { runId: busy.id } });
            }
          }
        }
        if (!answeredWaitingRun) {
          const held = busy.status === "waiting_limit" || !isConversationalRun(busy.trigger);
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId: input.botId,
              userId: input.userId,
              // Keep messaging on the hold so the later run is mirrored back to that app.
              runId: held ? null : busy.id,
              inboundRoutineIds: routineProvenance?.inboundRoutineIds,
              ...(held && input.trigger === "messaging" ? { originTrigger: "messaging" } : {}),
              ...(input.modelPin
                ? {
                    modelProvider: input.modelPin.modelProvider,
                    modelId: input.modelPin.modelId,
                    modelCredentialId: input.modelPin.modelCredentialId ?? null,
                    thinkingLevel: input.modelPin.thinkingLevel,
                  }
                : {}),
            },
          });
          if (busy.status === "waiting_takeover" || (busy.status === "queued" && !held)) {
            await tx.run.updateMany({
              where: { id: busy.id, status: busy.status },
              data: { wakeAt: new Date() },
            });
          }
          await tx.message.update({ where: { id: message.id }, data: { runId: busy.id } });
        }
      }
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        runId: run?.id ?? busy?.id,
        payload: {
          messageId: message.id,
          messageSeq: message.seq,
          role: "user",
          blocks: input.blocks,
          // Carries the call id on the live event so a spoken turn groups into the
          // call card immediately, instead of after a refetch reads the nonce.
          callId: callIdFromClientNonce(message.clientNonce),
        },
      });
      return { message, task, run, busy, answeredTaskId, event };
    });
  const committed = await commit().catch(async (error) => {
    const winner = await replay();
    if (winner) return { replay: winner } as const;
    throw error;
  });
  if ("replay" in committed) return committed.replay;
  await notifyRealtime(realtime, input.threadId, committed.event.seq).catch((error) => {
    // The event is durable; subscribers recover it from their persisted cursor.
    getLogger().error("user message realtime notification", error);
  });
  return {
    messageId: committed.message.id,
    seq: committed.message.seq,
    taskId: committed.task?.id ?? committed.answeredTaskId ?? null,
    runId: committed.run?.id ?? committed.busy?.id ?? null,
  };
}

export async function claimSteering(
  prisma: PrismaClient,
  input: ClaimSteeringInput,
): Promise<ClaimedSteeringMessage[]> {
  const claim = () =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const [thread] = await tx.$queryRaw<Array<{ groupId: string | null }>>`
        SELECT "groupId" FROM threads WHERE id = ${input.threadId} FOR UPDATE
      `;
      const run = await tx.run.findFirst({
        where: {
          id: input.runId,
          threadId: input.threadId,
          botId: input.botId,
          status: "running",
          leaseOwner: input.leaseOwner,
          leaseFence: input.leaseFence,
        },
        select: {
          id: true,
          trigger: true,
          taskId: true,
          spaceId: true,
          userId: true,
          sourceMessageId: true,
          receivedOutsideMessage: true,
          sourceMessage: { select: { blocks: true } },
        },
      });
      if (!run || run.trigger === "created") return [];
      const channelId =
        run.trigger === "messaging"
          ? messagingChannelId(run.sourceMessage?.blocks as MessageBlock[] | undefined)
          : undefined;
      const directMessage = run.trigger === "messaging" && !channelId;
      // Pending rows from another chat stay for their own continuation.
      const pendingWhere = directMessage
        ? { runId: null, originTrigger: "messaging" }
        : channelId
          ? { runId: null }
          : { runId: null, originTrigger: null };
      let steering = await tx.steeringMessage.findMany({
        where: {
          botId: input.botId,
          id: input.seenIds.length ? { notIn: input.seenIds } : undefined,
          // A routine or webhook turn only takes steering addressed to it; pending user messages
          // wait for the conversational continuation that starts once it finishes.
          OR: isConversationalRun(run.trigger)
            ? [pendingWhere, { runId: input.runId }]
            : [{ runId: input.runId }],
          message: {
            threadId: input.threadId,
            // Private follow-ups remain unclaimed for the existing private continuation.
            ...(channelId
              ? { blocks: { array_contains: [{ kind: "channel_message", channelId }] } }
              : directMessage
                ? { NOT: { blocks: { array_contains: [{ kind: "channel_message" }] } } }
                : {}),
          },
        },
        include: {
          message: {
            select: {
              blocks: true,
              role: true,
              authorUserId: true,
              clientNonce: true,
              runId: true,
            },
          },
        },
        orderBy: [{ message: { seq: "asc" } }, { id: "asc" }],
      });
      const linkedRunIds = thread?.groupId
        ? steering.flatMap(({ runId, message }) =>
            runId === null && message.runId && message.runId !== input.runId ? [message.runId] : [],
          )
        : [];
      if (linkedRunIds.length) {
        // A group quota wait retains its held input until it resumes or ends.
        const quotaRuns = await tx.run.findMany({
          where: {
            id: { in: linkedRunIds },
            threadId: input.threadId,
            botId: input.botId,
            status: { in: [...ACTIVE_RUN_STATUSES] },
            quotaWait: { not: Prisma.AnyNull },
          },
          select: { id: true, trigger: true },
        });
        const reserved = new Set(
          quotaRuns.filter(({ trigger }) => isConversationalRun(trigger)).map(({ id }) => id),
        );
        steering = steering.filter(
          ({ runId, message }) => runId !== null || !message.runId || !reserved.has(message.runId),
        );
      }
      if (steering.length === 0) return [];
      const claimed: ClaimedSteeringMessage[] = steering.map((item) => {
        const blocks = item.message.blocks as MessageBlock[];
        return {
          id: item.id,
          messageId: item.messageId,
          text: blocksToAgentHistoryText(blocks),
          blocks,
          ...(item.userId === run.userId &&
          item.message.role === "user" &&
          item.message.authorUserId === run.userId &&
          item.originTrigger === null &&
          !item.message.clientNonce?.startsWith("messaging:") &&
          !blocks.some((block) => block.kind === "channel_message")
            ? { ownerInput: true as const }
            : {}),
        };
      });
      const resetIndex = input.liveProgressReset
        ? steering.findLastIndex(
            (item, index) =>
              claimed[index]?.ownerInput &&
              (item.claimedAt === null || item.runId === null) &&
              item.messageId !== run.sourceMessageId &&
              !item.message.clientNonce?.startsWith("messaging:"),
          )
        : -1;
      const resetCandidate = claimed[resetIndex];
      // Fence the claim before task writes, in the same order as cancellation.
      const [locked] = await tx.$queryRaw<
        Array<{ id: string; ownerMessageIds: string[]; inboundRoutineIds: string[] }>
      >`
        SELECT id, "ownerMessageIds", "inboundRoutineIds" FROM public.runs
        WHERE id = ${input.runId} AND status = 'running'
          AND "leaseOwner" = ${input.leaseOwner} AND "leaseFence" = ${input.leaseFence}
        FOR UPDATE
      `;
      if (!locked) return [];
      const selections = steering.map((item) => item.connectionIds ?? []);
      await updateTaskConnectionSelection(tx, run, run.taskId, selections);
      const now = new Date();
      // A failed run can release a row without clearing its old claim timestamp.
      await tx.steeringMessage.updateMany({
        where: {
          id: { in: steering.map((item) => item.id) },
          OR: [{ claimedAt: null }, { runId: null }],
        },
        data: { runId: input.runId, claimedAt: now },
      });
      const ownerMessages = [
        ...new Set(
          claimed.filter(({ ownerInput }) => ownerInput).map(({ messageId }) => messageId),
        ),
      ].filter((id) => !locked.ownerMessageIds?.includes(id));
      const outsideInput =
        run.receivedOutsideMessage === false &&
        (run.trigger === "user" || run.trigger === "follow_up") &&
        claimed.some((item) => !item.ownerInput);
      // A busy run can release unclaimed steering to another run. Attribute it only on claim.
      const inboundRoutineIds = steeredRoutineIds(steering).filter(
        (id) => !locked.inboundRoutineIds.includes(id),
      );
      if (ownerMessages.length || outsideInput || inboundRoutineIds.length) {
        await tx.run.updateMany({
          where: {
            id: run.id,
            status: "running",
            leaseOwner: input.leaseOwner,
            leaseFence: input.leaseFence,
          },
          data: {
            ...(outsideInput && { receivedOutsideMessage: true }),
            ...(ownerMessages.length && { ownerMessageIds: { push: ownerMessages } }),
            ...(inboundRoutineIds.length && { inboundRoutineIds: { push: inboundRoutineIds } }),
          },
        });
      }
      if (resetCandidate) {
        const reset = await reserveRunProgressResetInTransaction(tx, {
          ...input,
          spaceId: run.spaceId,
          steeringId: resetCandidate.id,
          now,
        });
        if (reset) resetCandidate.progressResetAt = reset.startedAt;
      }
      return claimed;
    });
  return withTransactionRetry(claim);
}

/** Queue one follow-up when this bot still has unclaimed steering and no live run. */
export async function createPendingSteeringRun(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; threadId: string; botId: string },
): Promise<string | null> {
  const active = await tx.run.findFirst({
    where: {
      threadId: input.threadId,
      botId: input.botId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      trigger: { not: "cloud_agent" },
      NOT: { status: "waiting_limit", trigger: { in: [...THREAD_HIDDEN_RUN_TRIGGERS] } },
    },
    select: { id: true },
  });
  if (active) return null;
  const pending = await tx.steeringMessage.findMany({
    where: {
      botId: input.botId,
      runId: null,
      message: { threadId: input.threadId },
    },
    include: { message: { select: { id: true, blocks: true, seq: true } } },
    orderBy: [{ message: { seq: "asc" } }, { id: "asc" }],
  });
  if (pending.length === 0) return null;
  // One origin per continuation so a group channel and a direct chat are not answered together.
  const origin = steeringOrigin(pending[0]!);
  const batch = pending.filter((item) => steeringOrigin(item) === origin);
  const source = batch.at(-1)!;
  const inboundRoutineIds = steeredRoutineIds(batch);
  // A later text message does not replace the model selected for an admitted image.
  const newestAdmittedImage =
    origin === "app"
      ? batch.findLast(
          (item) =>
            item.modelProvider &&
            item.modelId &&
            (item.message.blocks as MessageBlock[]).some(
              (block) => block.kind === "image" && block.imageHandling === "confirm",
            ),
        )
      : undefined;
  const modelPin = continuationModelPin(newestAdmittedImage ? [newestAdmittedImage] : batch);
  const selections = batch.map((item) => item.connectionIds ?? []);
  const connectionIds = selections.some((ids) => ids.length)
    ? await ownedConnectionSelection(
        tx,
        {
          spaceId: input.spaceId,
          userId: batch[0]!.userId,
        },
        [],
        selections,
      )
    : [];
  const task = await tx.task.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      userId: batch[0]!.userId,
      ...(connectionIds.length ? { connectionIds } : {}),
      prompt: STEERING_CONTINUATION_PROMPT,
      status: "queued",
    },
  });
  const run = await tx.run.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      taskId: task.id,
      userId: batch[0]!.userId,
      status: "queued",
      trigger: origin === "app" ? "follow_up" : "messaging",
      ...(inboundRoutineIds.length && { inboundRoutineIds }),
      sourceMessageId: source.message.id,
      ...(modelPin ?? {}),
    },
  });
  await tx.steeringMessage.updateMany({
    where: { id: { in: batch.map((item) => item.id) }, runId: null },
    data: { runId: run.id, claimedAt: null },
  });
  return run.id;
}

function continuationModelPin(
  batch: ReadonlyArray<{
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    requiresSpaceModelBinding?: boolean;
    usesDefaultThinkingLevel?: boolean;
    thinkingLevel?: string | null;
  }>,
) {
  const first = batch[0];
  if (!first?.modelProvider || !first.modelId) return null;
  const agreed = batch.every(
    (item) =>
      item.modelProvider === first.modelProvider &&
      item.modelId === first.modelId &&
      (item.modelCredentialId ?? null) === (first.modelCredentialId ?? null) &&
      (item.thinkingLevel ?? null) === (first.thinkingLevel ?? null),
  );
  if (!agreed) return null;
  return {
    modelProvider: first.modelProvider,
    modelId: first.modelId,
    modelCredentialId: first.modelCredentialId ?? null,
    thinkingLevel: first.thinkingLevel ?? null,
    modelPinned: true,
    ...(batch.every((item) => item.usesDefaultThinkingLevel) && {
      usesDefaultThinkingLevel: true,
    }),
    ...(batch.some((item) => item.requiresSpaceModelBinding) && {
      requiresSpaceModelBinding: true,
    }),
  };
}

function steeringOrigin(item: {
  originTrigger: string | null;
  message: { blocks: unknown };
}): string {
  if (item.originTrigger !== "messaging") return "app";
  const channelId = messagingChannelId(item.message.blocks as MessageBlock[] | undefined);
  return channelId ? `channel:${channelId}` : "dm";
}
