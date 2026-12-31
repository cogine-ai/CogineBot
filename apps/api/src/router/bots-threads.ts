import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { runContinueJob, runJobKey } from "@rakazo/adapter-kit";
import type { CodexLiveCatalog } from "@rakazo/adapters";
import {
  archiveBot,
  CHATGPT_OAUTH_PROVIDER,
  ComputerCheckpointChangedError,
  changePrivateReminders,
  compatibleThinkingLevels,
  createVoiceProvider,
  defaultCatalogModelId,
  destroyBot,
  hasActiveComputerControl,
  isCatalogModelChoice,
  isSandboxUnsafeStop,
  listPiCatalog,
  loadStoredModelSecret,
  persistPreparedSecret,
  readPrivateReminders,
  requestClaimedComputerStop,
  saveComputerBeforeStop,
  stoppedComputerControl,
  summarizeBotHoldings,
  toComputerRef,
} from "@rakazo/adapters";
import type { Actor, Bot } from "@rakazo/contracts";
import {
  BOT_CREATION_NOT_WRITTEN_REASON,
  BOT_INSTRUCTIONS_CONFLICT_REASON,
  BotRoleSchema,
  DelegatedApprovalAction,
  isBotCreationSpawnKey,
  normalizeCreateBotProfile,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  resolveThinkingDefault,
  ThinkingLevelSchema,
  usableModelId,
  WORK_POOL_TRIGGER,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  CALL_CLIENT_NONCE_PREFIX,
  COMPUTER_ACTIVE_RUN_STATUSES,
  callClientNonce,
  callIdFromClientNonce,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isConversationalRun,
  isUsageCommand,
  modelConnectionBlocks,
} from "@rakazo/core";
import type { BotSettingsRow } from "@rakazo/db";
import {
  appendEventInTransaction,
  BotSectionNameConflictError,
  botAudience,
  botSettingsVersions,
  ChatRevisionConflict,
  ComputerLimitError,
  createThreadMessageInTransaction,
  findBoundModelCredential,
  findDefaultVoiceCredential,
  findEffectiveModelDefault,
  GroupArchiveConflictError,
  GroupCreationConflictError,
  GroupMembershipConflictError,
  groupMemberOrderBy,
  hasPeerApprovalDecision,
  IsolationError,
  listHistorySources,
  loadDelegatedApprovals,
  lockBotCreationIntro,
  lockDedicatedComputer,
  lockDefaultVoiceCredential,
  lockOwnedGroup,
  lockSpaceModelSelection,
  lockTeamBotManager,
  Prisma,
  postUsageCheck,
  RetainedChatError,
  readAloudForBot,
  readThinkingPreferences,
  recordCredentialAudit,
  requestSubagentStop,
  requireMemberGrant,
  restoreBotUnderComputerQuota,
  runAsSystem,
  setTeamAccess,
  teamMemory,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  botSettingsHistory,
  getOwnedBotSettings,
  undoBotSettings,
} from "../bot-settings-history.js";
import {
  BotInstructionsConflictError,
  BotReadAloudConflictError,
  botProfileChanged,
  commitBotUpdate,
} from "../bot-update.js";
import { validateModelBinding } from "../model-bindings.js";
import { chiefWelcomeBlocks } from "../onboarding.js";
import { mapSpaceLifecycleError } from "../space-lifecycle-error.js";
import { assertTeachingSendAllowed } from "../taught-skills.js";
import { readThinkingCapabilities } from "../thinking-defaults.js";
import { clearThreadConversation } from "../thread-clear.js";
import { streamThreadFrames } from "../thread-frame-stream.js";
import {
  loadGroupPeerReplies,
  loadMessagePage,
  projectBackgroundThreadEvent,
  projectPeerThreadEvent,
  projectThreadEventPageFallback,
  projectThreadPageFallbacks,
  projectWorkPoolThreadEvent,
  readCancelledActions,
  threadEventRunTrigger,
} from "../thread-message-pages.js";
import type { ThreadTarget } from "../thread-target.js";
import {
  reactToThreadMessage,
  resolveChatAction,
  resolveChatTarget,
  resolveThreadTarget,
  setThreadUnreadState,
  steersUserMessage,
  stopThreadRuns,
  threadHead,
  threadImageInputStatus,
  threadSnapshot,
} from "../thread-target.js";
import { loadDefaultVoiceCredential, voiceContext } from "../voice.js";
import type { RouterBindings, RouterRequestContext } from "./context.js";
import { membershipAction } from "./members.js";
import type { RouterDeps } from "./shared.js";
import {
  assertPreparedModelAuth,
  computerContext,
  computerSuspensionClaim,
  HEARTBEAT_MS,
  isUniqueViolation,
  mapComputerCheckpointError,
  meDto,
  modelSetup,
  prepareBoundModelAuth,
  prepareExistingModelAuth,
  SESSION_RECHECK_MS,
} from "./shared.js";

const THREAD_MESSAGE_PAGE_SIZE = 100;
const GROUP_PEER_REPLY_LOOKUP_CONCURRENCY = 4;

/** The card is closed by a marker; the run that follows finishes whatever the call left open. */
/** Deterministic nonce for a call's marker message. The unique (threadId, clientNonce)
 * index makes it the hang-up idempotency key, and the "call:" prefix lets clients derive
 * the marker's callId. User turns carry a uuid suffix, so they never collide. */
export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

const HANG_UP_PROMPT =
  "The voice call just ended because the user hung up. First call end_call with a short title for the call (leave farewell empty). Then, if anything the user asked for during the call is still unfinished, complete it now as a normal chat reply with full formatting. If nothing is pending, reply with one short sentence.";

function isIntroNonceConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const meta = (
    error as {
      meta?: {
        driverAdapterError?: { cause?: { originalCode?: string; constraint?: { index?: string } } };
      };
    }
  ).meta;
  const cause = meta?.driverAdapterError?.cause;
  return (
    cause?.originalCode === "23505" && cause.constraint?.index === "runs_spaceId_clientNonce_key"
  );
}

const BOT_INTRO_PROMPT =
  "You were just created. In one reply, say what you understood your role to be from your title, description and instructions, and ask for anything you need to get started.";

/**
 * A freshly created bot otherwise sits silent until someone hands it real work,
 * so a misunderstood role goes unnoticed until it costs a run. Queue one
 * invisible-prompt turn (like a routine or skill test run) so its first
 * message states how it read its own instructions. The executor gives the
 * "created" trigger no tools (see executor.ts), so this turn can only speak.
 */
export async function enqueueBotIntroRun(
  deps: RouterDeps,
  actor: Actor,
  bot: Bot,
  acceptLanguage?: string,
): Promise<void> {
  const threadId = bot.threadId;
  if (!threadId) return;
  const clientNonce = isBotCreationSpawnKey(bot.spawnKey)
    ? `bot-intro:${bot.id}:${bot.spawnKey}`
    : undefined;
  if (clientNonce && bot.archivedAt) return;
  // Scripted is the deterministic test/eval runtime, not a real deployment: an
  // extra automatic run there competes with whatever response a test or eval
  // harness queued next, for a bot it doesn't otherwise get to opt out of.
  if (deps.env.agentRuntime === "scripted") return;
  const setup = await modelSetup(deps, actor);
  if (
    setup.needsModel ||
    (setup.defaultUnavailable && !(bot.modelProvider && usableModelId(bot.modelId)))
  )
    return;
  const select = {
    id: true,
    status: true,
    spaceId: true,
    userId: true,
    botId: true,
    threadId: true,
    trigger: true,
  } as const;
  const where = clientNonce
    ? { spaceId_clientNonce: { spaceId: actor.spaceId, clientNonce } }
    : undefined;
  const requireSameIntent = <
    T extends {
      spaceId: string;
      userId: string;
      botId: string;
      threadId: string;
      trigger: string;
    },
  >(
    run: T,
  ): T => {
    if (
      run.spaceId !== actor.spaceId ||
      run.userId !== actor.userId ||
      run.botId !== bot.id ||
      run.threadId !== threadId ||
      run.trigger !== "created"
    )
      throw new IsolationError();
    return run;
  };
  let run: { id: string; status: string } | null;
  try {
    run = await deps.prisma.$transaction(async (tx) => {
      if (where) {
        // Serialize this intent with archive without adding a Bot row lock
        // ahead of the Computer/Run locks used by other lifecycle operations.
        await lockBotCreationIntro(tx, bot.id);
        const current = await tx.bot.findFirst({
          where: {
            id: bot.id,
            spaceId: actor.spaceId,
            userId: actor.userId,
            spawnKey: bot.spawnKey,
            archivedAt: null,
          },
          select: { thread: { select: { id: true } } },
        });
        if (!current || current.thread?.id !== threadId) return null;
        const existing = await tx.run.findUnique({ where, select });
        if (existing) return requireSameIntent(existing);
      }
      const language = acceptLanguage?.split(/[,;]/, 1)[0]?.trim();
      const prompt =
        language && /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(language)
          ? `${BOT_INTRO_PROMPT} Write this first reply in the user's interface language (${language}).`
          : BOT_INTRO_PROMPT;
      const task = await tx.task.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          threadId,
          userId: actor.userId,
          prompt,
          status: "queued",
        },
      });
      return tx.run.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          threadId,
          taskId: task.id,
          userId: actor.userId,
          status: "queued",
          trigger: "created",
          ...(clientNonce ? { clientNonce } : {}),
        },
        select,
      });
    });
  } catch (error) {
    if (!where || !isIntroNonceConflict(error)) throw error;
    const existing = await deps.prisma.run.findUnique({ where, select });
    if (!existing) throw error;
    run = requireSameIntent(existing);
  }
  if (run && (!clientNonce || run.status === "queued"))
    await deps.jobs.enqueue(runContinueJob(run.id));
}

async function effectiveBotSettingsHistory(
  deps: RouterDeps,
  actor: Actor,
  bot: BotSettingsRow,
  catalog: CodexLiveCatalog,
) {
  const [setup, voice, bound, readAloud] = await Promise.all([
    modelSetup(deps, actor),
    findDefaultVoiceCredential(deps.prisma, actor),
    bot.modelProvider && bot.modelId && bot.modelCredentialId
      ? findBoundModelCredential(deps.prisma, actor, {
          provider: bot.modelProvider,
          modelId: bot.modelId,
          modelCredentialId: bot.modelCredentialId,
        })
      : null,
    bot.autoSpeakInherited ? readAloudForBot(deps.prisma, actor, bot.id) : null,
  ]);
  const defaultProvider =
    setup.credential?.provider ??
    (setup.hasSystemModel && !setup.defaultUnavailable
      ? (setup.settings?.defaultModelProvider ?? deps.env.defaultProvider)
      : null);
  const defaultModel =
    setup.credential?.defaultModel ??
    (setup.credential
      ? defaultCatalogModelId(setup.credential.provider)
      : setup.hasSystemModel && !setup.defaultUnavailable
        ? (setup.settings?.defaultModelId ?? deps.env.defaultModel)
        : null);
  const provider = bot.modelProvider ?? defaultProvider;
  const modelId = bot.modelId ?? defaultModel;
  const label = (bot.modelId ? bound : setup.credential)?.label;
  const inherited = bot.modelId ? bound : setup.credential;
  const resolvedThinking = async () => {
    if (bot.thinkingLevel || !provider || !modelId || !inherited) return null;
    const preferences = await readThinkingPreferences(deps.prisma, actor);
    if (!preferences.account && !preferences.space) return null;
    const model = { provider, modelId };
    const capability = await readThinkingCapabilities(
      deps.prisma,
      deps.secrets,
      actor,
      model,
      inherited,
      catalog,
    );
    if (!capability) return null;
    const legacy =
      inherited.defaultModel === modelId
        ? ThinkingLevelSchema.safeParse(inherited.thinkingLevel).data
        : null;
    return resolveThinkingDefault({
      model,
      allowed: capability.levels,
      explicit: null,
      legacy: legacy ?? capability.connectionLevel,
      ...preferences,
    });
  };
  const effort = await resolvedThinking();
  return botSettingsHistory(bot, {
    ...(readAloud && {
      readAloud: { after: readAloud.enabled ? "On" : "Off", source: readAloud.source },
    }),
    model: {
      after:
        provider && modelId ? `${provider}/${modelId}${label ? ` · ${label}` : ""}` : "Unavailable",
      source: bot.modelId ? "bot" : setup.defaultSource,
    },
    thinkingLevel: {
      after: effort
        ? (effort.level ?? "Model default")
        : (bot.thinkingLevel ??
          (inherited?.defaultModel === modelId ? inherited?.thinkingLevel : null) ??
          "Model default"),
      source: effort
        ? effort.source === "system"
          ? "model"
          : effort.source
        : bot.thinkingLevel
          ? "bot"
          : inherited?.defaultModel === modelId && inherited?.thinkingLevel
            ? "space"
            : "model",
    },
    voice: {
      after: bot.voiceId ?? voice?.effectiveVoice.choice?.voiceId ?? "Unavailable",
      source: bot.voiceId ? "bot" : (voice?.effectiveVoice.source ?? "system"),
    },
  });
}

function duplicateBotName(name: string) {
  return `${name.slice(0, 75)} copy`;
}

export function createBotAndThreadRoutes(bindings: RouterBindings) {
  const {
    agentSkills,
    codexCatalog,
    createRoutineTestRun,
    deps,
    groupRepos,
    groupRunTeardown,
    imageAdmission,
    refreshExpiredCredential,
    repos,
    routineTestTarget,
    sendComposerMessage,
    stopCancelledGroupRuns,
    procedures: { authed, newWork },
  } = bindings;

  async function readPage(
    context: { actor: Actor; supportsWebsiteLoginCard?: boolean },
    input: {
      botId?: string;
      groupId?: string;
      before?: number;
      around?: Parameters<typeof loadMessagePage>[4];
      includePeerRuns?: boolean;
      includePeerReceipts?: boolean;
    },
  ) {
    const target = await resolveChatTarget(deps.prisma, context.actor, input, {
      includeArchived: true,
    });
    const page = await loadMessagePage(
      deps.prisma,
      target.threadId,
      input.before,
      THREAD_MESSAGE_PAGE_SIZE,
      input.around,
      input.includePeerRuns,
      input.includePeerReceipts,
      target.kind === "bot" ? target : undefined,
    );
    if (target.kind === "bot" && target.memberGrant)
      await requireMemberGrant(deps.prisma, context.actor, target.threadId, target.memberGrant);
    return projectThreadPageFallbacks(page, context.supportsWebsiteLoginCard);
  }

  // A manager can stop a team bot without loading the creator's thread, settings or computer.
  async function lifecycleBot(context: { actor: Actor; sessionId?: string | null }, botId: string) {
    const { spaceId, userId } = context.actor;
    const bot = await deps.prisma.bot.findFirst({
      where: {
        id: botId,
        spaceId,
        deletionPending: false,
        OR: [
          { userId, teamMaintainerId: null },
          { teamMaintainerId: userId },
          {
            teamMaintainerId: { not: null },
            space: { memberships: { some: { userId, role: "owner" } } },
          },
        ],
      },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        teamMaintainerId: true,
        archivedAt: true,
        computerId: true,
        name: true,
      },
    });
    if (!bot || (bot.userId !== userId && !context.sessionId)) throw new ORPCError("FORBIDDEN");
    return bot;
  }

  async function* followFrames(
    context: Pick<
      RouterRequestContext,
      "signal" | "stillAuthorized" | "supportsWebsiteLoginCard"
    > & { actor: Actor },
    anchor: ThreadTarget,
    targets: { target: ThreadTarget; cursor: number }[],
    {
      receiptChangesOnly,
      includeRunActivity,
    }: { receiptChangesOnly?: boolean; includeRunActivity?: boolean },
  ) {
    const abort = new AbortController();
    const signal = AbortSignal.any(
      context.signal ? [abort.signal, context.signal] : [abort.signal],
    );
    const runTriggerCache = new Map<string, Promise<string | undefined>>();
    let authorizedAt = Date.now();
    try {
      yield* streamThreadFrames({
        signal,
        heartbeatMs:
          anchor.kind === "bot" && (anchor.memberGrant || anchor.bot.teamAccessKey)
            ? 2000
            : HEARTBEAT_MS,
        sources: targets.map(({ target, cursor }) =>
          deps.events.follow(
            target.threadId,
            cursor,
            signal,
            !receiptChangesOnly && target.kind === "bot" && !target.memberGrant
              ? { spaceId: context.actor.spaceId, botId: target.botId }
              : undefined,
          ),
        ),
        heartbeat: () => ({
          id: "heartbeat",
          spaceId: context.actor.spaceId,
          threadId: anchor.threadId,
          botId: anchor.kind === "bot" ? anchor.botId : anchor.threadId,
          seq: 0,
          type: "heartbeat",
          createdAt: new Date().toISOString(),
          payload: {},
        }),
        authorize: async () => {
          if (anchor.kind === "bot" && anchor.memberGrant)
            await requireMemberGrant(
              deps.prisma,
              context.actor,
              anchor.threadId,
              anchor.memberGrant,
            );
          // A second manager can switch the creator's open private chat into shared mode.
          if (
            anchor.kind === "bot" &&
            anchor.bot.teamAccessKey &&
            (await deps.prisma.bot.findFirst({
              where: {
                id: anchor.botId,
                spaceId: context.actor.spaceId,
                sharedChat: true,
                teamAccessKey: { not: null },
              },
              select: { id: true },
            }))
          )
            throw new ORPCError("FORBIDDEN");
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        },
        project: async (event) => {
          if (
            receiptChangesOnly &&
            event.type !== "thread.cleared" &&
            (event.type !== "thread.message.created" ||
              typeof event.payload.replyToMessageId !== "string" ||
              !Array.isArray(event.payload.blocks) ||
              !event.payload.blocks.some((block) => block?.kind === "bot_message_received"))
          )
            return null;
          if (event.type === "run.activity" && !includeRunActivity) return null;
          // Stop can follow a completed dispatch or precede its late result.
          // Both update just the original row, even outside the latest page.
          const changed =
            event.type === "thread.meta" && typeof event.payload.cancelledActionRunId === "string";
          const actionRunId = changed
            ? event.payload.cancelledActionRunId
            : event.type === "run.cancelled"
              ? event.runId
              : undefined;
          if (
            typeof actionRunId === "string" &&
            anchor.kind === "bot" &&
            !anchor.sharedChat &&
            !anchor.memberGrant &&
            anchor.threadId === event.threadId &&
            anchor.viewerId === context.actor.userId
          ) {
            const actions = await readCancelledActions(
              deps.prisma,
              anchor.threadId,
              anchor.botId,
              anchor.viewerId,
              { runId: actionRunId },
            );
            for (const [messageId, cancelledActions] of actions) {
              if (changed || cancelledActions.length)
                return {
                  ...event,
                  payload: { ...(!changed && event.payload), messageId, cancelledActions },
                };
            }
          }
          if (changed) return null;
          let sourceRunId = event.runId;
          if (
            !sourceRunId &&
            (event.type === "thread.message.created" || event.type === "thread.message.updated") &&
            typeof event.payload.messageId === "string"
          ) {
            // Approval repaints can outlive their Run.
            const source = await deps.prisma.message.findFirst({
              where: {
                id: event.payload.messageId,
                threadId: receiptChangesOnly ? event.threadId : anchor.threadId,
              },
              select: { runId: true },
            });
            sourceRunId = source?.runId ?? undefined;
          }
          const trigger = await threadEventRunTrigger(deps.prisma, sourceRunId, runTriggerCache);
          const background = isBackgroundRunTrigger(trigger);
          const visible =
            trigger === "bot_message"
              ? projectPeerThreadEvent(event)
              : trigger === WORK_POOL_TRIGGER
                ? projectWorkPoolThreadEvent(event)
                : background
                  ? projectBackgroundThreadEvent(event)
                  : event;
          if (!visible) return null;
          if (
            anchor.kind === "bot" &&
            anchor.sharedChat &&
            visible.type === "thread.message.created" &&
            visible.payload.authorUserId
          ) {
            const { authorUserId, authorName, replyAuthorId, replyAuthorName, ...payload } =
              visible.payload;
            if (authorUserId !== context.actor.userId) payload.teammate = authorName || "Teammate";
            if (
              replyAuthorId &&
              replyAuthorId !== context.actor.userId &&
              payload.replyPreview &&
              typeof payload.replyPreview === "object"
            ) {
              payload.replyPreview = {
                ...payload.replyPreview,
                teammate: replyAuthorName || "Teammate",
              };
            }
            return { ...visible, payload };
          }
          if (!receiptChangesOnly)
            return projectThreadEventPageFallback(visible, context.supportsWebsiteLoginCard);
          // Ticket text is visible in the conversation but does not qualify as receipt evidence.
          if (
            background &&
            trigger !== WORK_POOL_TRIGGER &&
            (event.type !== "thread.message.created" ||
              !Array.isArray(visible.payload.blocks) ||
              !visible.payload.blocks.some(isBackgroundInputBlock))
          )
            return null;
          const replyToMessageId = visible.payload.replyToMessageId;
          return {
            ...visible,
            payload: typeof replyToMessageId === "string" ? { replyToMessageId } : {},
          };
        },
      });
    } finally {
      abort.abort();
    }
  }

  async function removeGroup(actor: Actor, groupId: string, expectedArchivedAt?: string) {
    const removed = await groupRepos
      .removeGroup(actor, groupId, expectedArchivedAt)
      .catch((error) => {
        if (error instanceof GroupArchiveConflictError) {
          throw new ORPCError("CONFLICT", { message: error.message });
        }
        throw error;
      });
    try {
      await Promise.all(
        removed.cancelledRunIds.map((runId) =>
          deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
        ),
      );
      let failure: { error: unknown } | undefined;
      for (const key of removed.teardowns) {
        try {
          await groupRunTeardown.settle(key);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    } finally {
      // The group is already deleted. Sweep the captured objects even if lease teardown fails.
      const cleanup = await Promise.allSettled(
        removed.artifactStorageKeys.map(async (storageKey) =>
          deps.artifacts.remove(
            storageKey,
            computerContext(actor, removed.contextBotId, `group-remove:${groupId}`),
          ),
        ),
      );
      for (const result of cleanup) {
        if (result.status === "rejected")
          getLogger().error("group artifact cleanup", result.reason);
      }
    }
    return { ok: true as const };
  }

  return {
    bots: {
      list: authed.bots.list.handler(async ({ context }) =>
        repos.listBots(context.actor, { includeMembers: true }),
      ),
      teamMemory: authed.bots.teamMemory.handler(({ context, input }) =>
        membershipAction(context, (actor) => teamMemory(deps.prisma, actor, input)),
      ),
      changeTeamMemory: authed.bots.changeTeamMemory.handler(({ context, input }) =>
        membershipAction(context, (actor) => teamMemory(deps.prisma, actor, input)),
      ),
      audience: authed.bots.audience.handler(({ context, input }) =>
        membershipAction(context, (actor) => botAudience(deps.prisma, actor, input)),
      ),
      changeAudience: authed.bots.changeAudience.handler(({ context, input }) =>
        membershipAction(context, (actor) => botAudience(deps.prisma, actor, input)),
      ),
      setTeamAccess: authed.bots.setTeamAccess.handler(async ({ context, input }) => {
        try {
          return await setTeamAccess(deps.prisma, context.actor, input);
        } catch (error) {
          if (error instanceof ChatRevisionConflict)
            throw new ORPCError("CONFLICT", { message: error.message });
          throw error;
        }
      }),
      listArchived: authed.bots.listArchived.handler(async ({ context }) =>
        repos.listBots(context.actor, { archived: true }),
      ),
      privateReminders: authed.bots.privateReminders.handler(({ context, input }) =>
        readPrivateReminders(deps.prisma, context.actor, input.botId),
      ),
      setPrivateReminders: authed.bots.setPrivateReminders.handler(async ({ context, input }) => {
        try {
          return await changePrivateReminders(deps.prisma, context.actor, input);
        } catch (error) {
          if (error instanceof ChatRevisionConflict)
            throw new ORPCError("CONFLICT", { message: error.message });
          throw error;
        }
      }),
      holdingSummary: authed.bots.holdingSummary.handler(async ({ context }) =>
        summarizeBotHoldings(deps.prisma, context.actor),
      ),
      get: authed.bots.get.handler(async ({ context, input }) => {
        const [found] = await repos.listBots(context.actor, {
          includeMembers: true,
          botId: input.botId,
        });
        if (!found) throw new ORPCError("NOT_FOUND");
        return found;
      }),
      create: newWork.bots.create.handler(async ({ context, input }) => {
        const firstChief = input.spawnKey === "onboarding:first";
        const needsModel = firstChief && (await modelSetup(deps, context.actor)).needsModel;
        let bot: Bot;
        try {
          bot = await repos.createBot(context.actor, {
            ...input,
            ...normalizeCreateBotProfile(input),
            ...(firstChief && {
              initialMessage: {
                role: "bot" as const,
                blocks: needsModel
                  ? [...chiefWelcomeBlocks, ...modelConnectionBlocks]
                  : chiefWelcomeBlocks,
              },
            }),
          });
        } catch (error) {
          if (error instanceof ComputerLimitError && isBotCreationSpawnKey(input.spawnKey))
            throw new ORPCError("BAD_REQUEST", {
              message: error.message,
              data: { reason: BOT_CREATION_NOT_WRITTEN_REASON },
            });
          throw mapSpaceLifecycleError(error);
        }
        if (input.audience === "everyone" || input.audience === "selected") {
          const [team] = await repos.listBots(context.actor, {
            includeMembers: true,
            botId: bot.id,
          });
          if (!team) throw new IsolationError();
          return team;
        }
        if (!firstChief)
          await enqueueBotIntroRun(deps, context.actor, bot, context.acceptLanguage).catch(
            (error) => {
              getLogger().error("bot intro run enqueue", error);
            },
          );
        return bot;
      }),
      duplicate: newWork.bots.duplicate.handler(async ({ context, input }) => {
        const source = await repos.getBot(context.actor, input.botId);
        const preparedSource = await prepareExistingModelAuth(
          deps,
          context.actor,
          source,
          codexCatalog,
        );
        const duplicate = await repos
          .createBot(context.actor, {
            name: duplicateBotName(source.name),
            title: source.title,
            description: source.description,
            instructions: source.instructions,
            notifyOnFinish: source.notifyOnFinish,
            color: source.color,
            computerMode: source.computer?.scope === "dedicated" ? "dedicated" : "team",
            role: BotRoleSchema.catch("general").parse(source.role),
            modelProvider: source.modelProvider,
            modelId: source.modelId,
            modelCredentialId: source.modelCredentialId,
            thinkingLevel: source.thinkingLevel,
            validateModel: async (tx, binding) => {
              const credential = await tx.userModelCredential.findFirst({
                where: {
                  id: binding.modelCredentialId,
                  userId: context.actor.userId,
                  provider: binding.modelProvider,
                },
                select: { connectionRevision: true },
              });
              await validateModelBinding(
                tx,
                deps.secrets,
                context.actor,
                {
                  ...binding,
                  expectedRevision: credential?.connectionRevision,
                },
                preparedSource,
              );
            },
            useAllSkills: source.useAllSkills,
            selectedSkillIds: source.selectedSkillIds,
            disabledBuiltinTools: source.disabledBuiltinTools,
          })
          .catch((error: unknown) => {
            throw mapSpaceLifecycleError(error);
          });
        return duplicate;
      }),
      reorder: authed.bots.reorder.handler(async ({ context, input }) => {
        await repos.reorderBots(context.actor, input.botIds);
        return { ok: true as const };
      }),
      settingsHistory: authed.bots.settingsHistory.handler(async ({ context, input }) =>
        effectiveBotSettingsHistory(
          deps,
          context.actor,
          await getOwnedBotSettings(deps.prisma, context.actor, input.botId),
          codexCatalog,
        ),
      ),
      undoSettings: authed.bots.undoSettings.handler(async ({ context, input }) => {
        const actor = context.actor;
        const bot = await getOwnedBotSettings(deps.prisma, actor, input.botId);
        if (!bot.thread) throw new IsolationError();
        const versions = botSettingsVersions(bot);
        const replay = versions.some((version) => version.undo?.clientNonce === input.clientNonce);
        const version = replay ? undefined : versions.find(({ id }) => id === input.versionId);
        const previous = version?.before;
        const target = previous && {
          modelProvider:
            previous.modelProvider === undefined ? bot.modelProvider : previous.modelProvider,
          modelId: previous.modelId === undefined ? bot.modelId : previous.modelId,
          modelCredentialId:
            previous.modelCredentialId === undefined
              ? bot.modelCredentialId
              : previous.modelCredentialId,
        };
        const model =
          target?.modelProvider && (previous?.modelProvider || previous?.thinkingLevel)
            ? await prepareExistingModelAuth(deps, actor, target, codexCatalog).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE") return null;
                throw error;
              })
            : undefined;
        const voice = previous?.voiceId ? await loadDefaultVoiceCredential(deps, actor) : undefined;
        const inherited =
          !target?.modelProvider && previous?.thinkingLevel
            ? (await findEffectiveModelDefault(deps.prisma, actor)).credential
            : null;
        const inheritedModel =
          inherited?.provider === CHATGPT_OAUTH_PROVIDER &&
          inherited.defaultModel &&
          !isCatalogModelChoice(inherited.provider, inherited.defaultModel)
            ? await prepareExistingModelAuth(
                deps,
                actor,
                {
                  modelProvider: inherited.provider,
                  modelId: inherited.defaultModel,
                  modelCredentialId: inherited.id,
                },
                codexCatalog,
              ).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE") return null;
                throw error;
              })
            : undefined;
        const restoreVoiceId = previous?.voiceId === undefined ? bot.voiceId : previous.voiceId;
        const availableVoice =
          voice &&
          (await createVoiceProvider(voice.cred.provider)
            .listVoices(voice.apiKey, voiceContext(actor, context.signal))
            .then((choices) =>
              choices.some(({ id }) => id === (restoreVoiceId ?? voice.cred.voiceId)),
            )
            .catch(() => false));
        const result = await undoBotSettings({
          prisma: deps.prisma,
          actor,
          threadId: bot.thread.id,
          request: input,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          validate: async (tx, patch) => {
            if (target?.modelProvider && (patch.modelProvider || patch.thinkingLevel)) {
              if (!model || !target.modelCredentialId) return false;
              await tx.$queryRaw`SELECT id FROM user_model_credentials
                WHERE id = ${target.modelCredentialId} AND "userId" = ${actor.userId} FOR SHARE`;
              const checked = await validateModelBinding(
                tx,
                deps.secrets,
                actor,
                { ...target, expectedRevision: model.connectionRevision },
                model,
              ).catch((error) => {
                if (error instanceof ORPCError && error.code !== "SERVICE_UNAVAILABLE")
                  return undefined;
                throw error;
              });
              if (!checked) return false;
              if (patch.thinkingLevel && target.modelId) {
                const allowed =
                  checked.credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID
                    ? compatibleThinkingLevels(
                        checked.credential,
                        checked.plaintext,
                        target.modelId,
                      ).allowed
                    : (model.catalogThinkingLevels ??
                      listPiCatalog().find(
                        ({ provider, id }) =>
                          provider === target.modelProvider && id === target.modelId,
                      )?.thinkingLevels ?? ["off"]);
                if (!allowed.includes(patch.thinkingLevel)) return false;
              }
            } else if (patch.thinkingLevel) {
              if (inheritedModel) await lockSpaceModelSelection(tx, actor, "read");
              const defaultConnection = (await findEffectiveModelDefault(tx, actor)).credential;
              if (defaultConnection) {
                const [locked] = await tx.$queryRaw<{ id: string }[]>`
                  SELECT id FROM user_model_credentials WHERE id = ${defaultConnection.id}
                    AND "userId" = ${actor.userId}
                    AND "connectionRevision" = ${defaultConnection.connectionRevision} FOR SHARE`;
                if (!locked) return false;
              }
              const provider = defaultConnection?.provider ?? deps.env.defaultProvider;
              const id = defaultConnection
                ? (defaultConnection.defaultModel ??
                  defaultCatalogModelId(defaultConnection.provider))
                : deps.env.defaultModel;
              if (!id) return false;
              if (provider === CHATGPT_OAUTH_PROVIDER && !isCatalogModelChoice(provider, id)) {
                if (
                  !inheritedModel?.catalogThinkingLevels?.includes(patch.thinkingLevel) ||
                  !defaultConnection ||
                  inheritedModel.catalogModelId !== id ||
                  inheritedModel.modelCredentialId !== defaultConnection.id ||
                  inheritedModel.connectionRevision !== defaultConnection.connectionRevision
                )
                  return false;
                const secret = await tx.secret.findFirst({
                  where: {
                    id: defaultConnection.secretId,
                    userId: actor.userId,
                    spaceId: null,
                    ciphertext: inheritedModel.ciphertext,
                  },
                  select: { id: true },
                });
                if (!secret || inheritedModel.secretId !== defaultConnection.secretId) return false;
              } else if (provider === OPENAI_COMPATIBLE_PROVIDER_ID && defaultConnection) {
                const loaded = await loadStoredModelSecret(
                  tx,
                  deps.secrets,
                  actor.userId,
                  defaultConnection.secretId,
                );
                if (
                  loaded.status !== "loaded" ||
                  !compatibleThinkingLevels(
                    defaultConnection,
                    loaded.plaintext,
                    id,
                  ).allowed.includes(patch.thinkingLevel)
                )
                  return false;
              } else if (
                !(
                  listPiCatalog().find((entry) => entry.provider === provider && entry.id === id)
                    ?.thinkingLevels ?? ["off"]
                ).includes(patch.thinkingLevel)
              )
                return false;
            }
            if (patch.voiceId) {
              const currentVoice =
                voice && (await lockDefaultVoiceCredential(tx, actor, voice.cred.id));
              if (
                !voice ||
                !availableVoice ||
                currentVoice?.id !== voice.cred.id ||
                currentVoice.updatedAt.getTime() !== voice.cred.updatedAt.getTime() ||
                currentVoice.voiceId !== voice.cred.voiceId
              )
                return false;
            }
            return true;
          },
        });
        if (result.status === "updated") return result;
        return {
          ...result,
          history: await effectiveBotSettingsHistory(
            deps,
            actor,
            await getOwnedBotSettings(deps.prisma, actor, input.botId),
            codexCatalog,
          ),
        };
      }),
      update: authed.bots.update.handler(async ({ context, input }) => {
        const existing = await repos.getBot(context.actor, input.botId);
        if (input.skillIds?.length) {
          const catalog = await agentSkills.list(context.actor);
          const allowed = new Set(catalog.map((skill) => skill.id));
          if (
            input.skillIds.some((id) => !allowed.has(id) && !existing.selectedSkillIds.includes(id))
          )
            throw new IsolationError();
        }
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const settingModel =
          input.modelProvider !== undefined ||
          input.modelId !== undefined ||
          input.modelCredentialId !== undefined;
        const preparedAuth = settingModel
          ? await prepareBoundModelAuth(
              deps,
              context.actor,
              input,
              codexCatalog,
              (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
            )
          : input.thinkingLevel
            ? await prepareExistingModelAuth(deps, context.actor, existing, codexCatalog)
            : undefined;
        const thinkingLevel = input.thinkingLevel;
        const defaultCredential =
          thinkingLevel && (settingModel ? !input.modelProvider : !existing.modelProvider)
            ? (await findEffectiveModelDefault(deps.prisma, context.actor)).credential
            : null;
        const preparedDefault = defaultCredential?.defaultModel
          ? await prepareExistingModelAuth(
              deps,
              context.actor,
              {
                modelProvider: defaultCredential.provider,
                modelId: defaultCredential.defaultModel,
                modelCredentialId: defaultCredential.id,
              },
              codexCatalog,
            )
          : undefined;
        const defaultChoice = thinkingLevel ? await meDto(deps, context.actor) : undefined;
        const validate =
          settingModel || thinkingLevel
            ? async (tx: Prisma.TransactionClient) => {
                const current = await tx.bot.findFirst({
                  where: {
                    id: existing.id,
                    userId: context.actor.userId,
                    spaceId: context.actor.spaceId,
                  },
                });
                if (!current) throw new IsolationError();
                const binding = settingModel
                  ? input
                  : {
                      modelProvider: current.modelProvider,
                      modelId: current.modelId,
                      modelCredentialId: current.modelCredentialId,
                      expectedRevision: input.expectedRevision,
                    };
                if (!settingModel && binding.modelCredentialId) {
                  const credential = await tx.userModelCredential.findFirst({
                    where: { id: binding.modelCredentialId, userId: context.actor.userId },
                    select: { connectionRevision: true },
                  });
                  binding.expectedRevision ??= credential?.connectionRevision;
                }
                const checked = await validateModelBinding(
                  tx,
                  deps.secrets,
                  context.actor,
                  binding,
                  preparedAuth,
                );
                assertPreparedModelAuth(checked, preparedAuth);
                if (thinkingLevel) {
                  if (!checked && defaultCredential?.provider === CHATGPT_OAUTH_PROVIDER)
                    await lockSpaceModelSelection(tx, context.actor, "read");
                  const selected =
                    checked?.credential ??
                    (await findEffectiveModelDefault(tx, context.actor)).credential;
                  let provider = binding.modelProvider ?? selected?.provider;
                  let modelId = binding.modelId ?? selected?.defaultModel;
                  if (!provider || !modelId) {
                    provider = defaultChoice?.defaultProvider ?? undefined;
                    modelId = defaultChoice?.defaultModel ?? undefined;
                  }
                  const prepared = checked ? preparedAuth : preparedDefault;
                  const directoryModel =
                    provider === CHATGPT_OAUTH_PROVIDER &&
                    modelId &&
                    !isCatalogModelChoice(provider, modelId);
                  if (
                    (directoryModel && !prepared?.catalogThinkingLevels) ||
                    (prepared?.catalogThinkingLevels &&
                      (prepared.catalogModelId !== modelId ||
                        prepared.modelCredentialId !== selected?.id ||
                        prepared.connectionRevision !== selected?.connectionRevision))
                  )
                    throw new ORPCError("CONFLICT", {
                      message: "Model selection changed. Reload and try again.",
                    });
                  let allowed: string[] | undefined =
                    prepared?.catalogThinkingLevels ??
                    listPiCatalog().find(
                      (entry) => entry.provider === provider && entry.id === modelId,
                    )?.thinkingLevels;
                  if (
                    selected &&
                    modelId &&
                    (provider === OPENAI_COMPATIBLE_PROVIDER_ID || prepared?.catalogThinkingLevels)
                  ) {
                    const loaded =
                      checked ??
                      (await validateModelBinding(
                        tx,
                        deps.secrets,
                        context.actor,
                        {
                          modelProvider: selected.provider,
                          modelId,
                          modelCredentialId: selected.id,
                          expectedRevision: selected.connectionRevision,
                        },
                        prepared,
                      ));
                    if (loaded && provider === OPENAI_COMPATIBLE_PROVIDER_ID)
                      allowed = compatibleThinkingLevels(
                        selected,
                        loaded.plaintext,
                        modelId,
                      ).allowed;
                  }
                  if (allowed && !allowed.includes(thinkingLevel))
                    throw new ORPCError("BAD_REQUEST", {
                      message: `Thinking level must be one of: ${allowed.join(", ")}`,
                    });
                }
              }
            : undefined;
        if (!existing.thread) throw new IsolationError();
        await commitBotUpdate({
          prisma: deps.prisma,
          notify: (threadId, seq) => deps.events.notify(threadId, seq),
          spaceId: context.actor.spaceId,
          threadId: existing.thread.id,
          botId: input.botId,
          expectedInstructions: input.expectedInstructions,
          requirePrivate: input.requirePrivate,
          expectedReadAloudRevision: input.expectedReadAloudRevision,
          settingsOwnerId: context.actor.userId,
          emitBotUpdated: botProfileChanged(input) || input.skillIds !== undefined,
          // A Space default may commit while this write waits for its selection lock.
          // Read it after the lock, alongside the guarded current Bot and credential.
          isolationLevel: preparedDefault?.catalogThinkingLevels ? "ReadCommitted" : undefined,
          validate,
          data: {
            name: input.name,
            title: input.title,
            description: input.description,
            instructions: input.instructions,
            notifyOnFinish: input.notifyOnFinish,
            color: input.color,
            pinned: input.pinned,
            memoryScope: input.memoryScope,
            sectionId: input.sectionId,
            voiceId: input.voiceId,
            autoSpeak: input.autoSpeakInherited ? false : input.autoSpeak,
            autoSpeakInherited:
              input.autoSpeakInherited ?? (input.autoSpeak !== undefined ? false : undefined),
            ...(input.modelProvider !== undefined
              ? {
                  modelProvider: input.modelProvider,
                  modelId: input.modelId ?? null,
                  modelCredentialId: input.modelCredentialId ?? null,
                }
              : {}),
            ...(input.thinkingLevel !== undefined ? { thinkingLevel } : {}),
            ...(input.teamChatAmbientEnabled !== undefined
              ? { teamChatAmbientEnabled: input.teamChatAmbientEnabled }
              : {}),
            ...(input.teamChatRules !== undefined ? { teamChatRules: input.teamChatRules } : {}),
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.skillIds !== undefined
              ? {
                  useAllSkills: input.skillIds === null,
                  selectedSkillIds: [...new Set(input.skillIds ?? [])],
                }
              : {}),
            ...(input.disabledBuiltinTools !== undefined
              ? { disabledBuiltinTools: input.disabledBuiltinTools }
              : {}),
          },
        }).catch((error: unknown) => {
          if (error instanceof BotReadAloudConflictError)
            throw new ORPCError("CONFLICT", {
              message: "Read-aloud settings changed. Refresh and try again.",
              data: { reason: "read_aloud_changed" },
            });
          if (error instanceof BotInstructionsConflictError)
            throw new ORPCError("CONFLICT", {
              message: "Instructions changed. Refresh and try again.",
              data: { reason: BOT_INSTRUCTIONS_CONFLICT_REASON },
            });
          throw error;
        });
        const [bot] = await repos.listBots(context.actor, {
          includeMembers: true,
          botId: input.botId,
        });
        if (!bot) throw new IsolationError();
        return bot;
      }),
      setComputer: authed.bots.setComputer.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.computer) throw new IsolationError();
        if (bot.teamRestricted && input.mode === "team")
          throw new ORPCError("CONFLICT", {
            message: "Selected people requires a private computer.",
          });
        const currentMode = bot.computer.scope === "dedicated" ? "dedicated" : "team";
        if (currentMode === input.mode) {
          try {
            return await repos.setBotComputer(context.actor, bot.id, input.mode);
          } catch (error) {
            throw mapSpaceLifecycleError(error);
          }
        }
        const claimed = await deps.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM computers WHERE id = ${bot.computerId} FOR UPDATE`;
          return tx.bot.updateMany({
            where: { id: bot.id, computerSwitching: false, computer: { maintenanceId: null } },
            data: { computerSwitching: true },
          });
        });
        if (claimed.count !== 1) throw new ORPCError("CONFLICT");
        try {
          const active = await deps.prisma.run.findFirst({
            where: {
              botId: bot.id,
              thread: { memberBotId: null },
              status: { in: [...COMPUTER_ACTIVE_RUN_STATUSES] },
            },
            select: { id: true },
          });
          if (active) {
            throw new ORPCError("BAD_REQUEST", { message: "Stop the bot first" });
          }
          if (bot.computer.controlBotId === bot.id && hasActiveComputerControl(bot.computer)) {
            throw new ORPCError("BAD_REQUEST", { message: "Release the computer first" });
          }
          if (bot.computer.scope === "dedicated" && bot.computer.providerRef) {
            const ctx = computerContext(context.actor, bot.id, "computer.switch");
            const ref = toComputerRef(bot.computer);
            const { now, previous, suspension } = computerSuspensionClaim(bot.computer);
            if (
              previous.stopRequestedAt ||
              ["booting", "suspending", "restoring", "quarantined", "needs_recovery"].includes(
                previous.state,
              )
            ) {
              throw new ComputerCheckpointChangedError();
            }
            const needsStop =
              previous.state === "running" ||
              (previous.state === "error" && previous.restorePending);
            let claimedStop = false;
            let stopStarted = false;
            let gone = false;
            let damaged = false;
            try {
              if (needsStop) {
                const claimed = await deps.prisma.computer.updateMany({
                  where: {
                    ...previous,
                    executionLeases: { none: { expiresAt: { gt: now } } },
                  },
                  data: { state: suspension.state, updatedAt: suspension.updatedAt },
                });
                if (claimed.count !== 1) throw new ComputerCheckpointChangedError();
                claimedStop = true;
                const evidence = await saveComputerBeforeStop(
                  deps,
                  bot.computer,
                  ref,
                  ctx,
                  suspension,
                );
                gone = evidence === "gone";
                damaged = evidence === "damaged";
                if (evidence !== "gone" && evidence !== "stopped") {
                  const result = await requestClaimedComputerStop(
                    deps,
                    { ...suspension, executionLeases: { none: { expiresAt: { gt: new Date() } } } },
                    ref,
                    ctx,
                  );
                  gone = result.outcome === "gone";
                  stopStarted = true;
                }
              }
              const stopped = await deps.prisma.computer.updateMany({
                where: claimedStop
                  ? { ...suspension, stopRequestedAt: stopStarted ? { not: null } : null }
                  : previous,
                data: {
                  state: damaged && !gone ? "needs_recovery" : "stopped",
                  ...(bot.computer.runningSince ? { runningSince: null } : {}),
                  ...(bot.computer.runningObservedAt ? { runningObservedAt: null } : {}),
                  ...(bot.computer.suspensionReason ? { suspensionReason: null } : {}),
                  stopRequestedAt: null,
                  ...(gone ? { providerRef: null } : {}),
                  ...(damaged || gone ? { restorePending: true } : {}),
                  ...stoppedComputerControl,
                  executionRunId: null,
                  executionBotId: null,
                  executionLeaseExpiresAt: null,
                },
              });
              if (stopped.count !== 1) throw new ComputerCheckpointChangedError();
              await deps.prisma.computerExecutionLease.deleteMany({
                where: { computerId: bot.computer.id, botId: bot.id },
              });
            } catch (error) {
              if (claimedStop) {
                const uncertain = stopStarted || isSandboxUnsafeStop(error);
                await deps.prisma.computer
                  .updateMany({
                    where: { ...suspension, stopRequestedAt: uncertain ? { not: null } : null },
                    data: uncertain
                      ? { state: "quarantined", stopRequestedAt: null, ...stoppedComputerControl }
                      : { state: previous.state },
                  })
                  .catch(() => undefined);
              }
              throw error;
            }
          }
          return await repos.setBotComputer(context.actor, bot.id, input.mode);
        } catch (error) {
          throw mapComputerCheckpointError(mapSpaceLifecycleError(error));
        } finally {
          await deps.prisma.bot.updateMany({
            where: { id: bot.id },
            data: { computerSwitching: false },
          });
        }
      }),
      archive: authed.bots.archive.handler(async ({ context, input }) => {
        const bot = await lifecycleBot(context, input.botId);
        const archive = () =>
          archiveBot(
            {
              prisma: deps.prisma,
              sandbox: deps.sandbox,
              home: deps.home,
              jobs: deps.jobs,
              artifacts: deps.artifacts,
              dataDir: deps.dataDir,
            },
            bot,
            computerContext(context.actor, bot.id, "archive"),
          );
        if (bot.teamMaintainerId)
          await runAsSystem("stop all work for a team bot after verifying its manager", archive);
        else await archive();
        return { ok: true as const };
      }),
      restore: authed.bots.restore.handler(async ({ context, input }) => {
        const bot = await lifecycleBot(context, input.botId);
        if (!bot.archivedAt) return { ok: true as const };
        try {
          await withTransactionRetry(() =>
            deps.prisma.$transaction(async (tx) => {
              if (bot.teamMaintainerId) await lockTeamBotManager(tx, context.actor, bot.id);
              if (bot.computerId) {
                const dedicated = await lockDedicatedComputer(tx, bot.computerId);
                if (dedicated?.state === "suspending" || dedicated?.stopRequestedAt)
                  throw new ORPCError("CONFLICT", {
                    message: "The computer is stopping. Try again shortly.",
                  });
                await restoreBotUnderComputerQuota(tx, {
                  userId: bot.userId,
                  botId: bot.id,
                  computerId: bot.computerId,
                });
              } else {
                await tx.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
              }
            }),
          );
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
        return { ok: true as const };
      }),
      remove: authed.bots.remove.handler(async ({ context, input }) => {
        const bot = await repos.getBot(context.actor, input.botId, { includeArchived: true });
        await destroyBot(
          {
            prisma: deps.prisma,
            sandbox: deps.sandbox,
            home: deps.home,
            jobs: deps.jobs,
            artifacts: deps.artifacts,
            dataDir: deps.dataDir,
          },
          bot,
          {
            operationId: "destroy",
            traceId: "destroy",
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: bot.id,
            signal: new AbortController().signal,
          },
          { deleteMemories: input.deleteMemories },
        ).catch((error: unknown) => {
          if (error instanceof RetainedChatError)
            throw new ORPCError("CONFLICT", { message: error.message });
          throw error;
        });
        return { ok: true as const };
      }),
      rotateWebhookSecret: authed.bots.rotateWebhookSecret.handler(async ({ context, input }) => {
        const { actor } = context;
        const bot = await repos.getBot(actor, input.botId);
        const plaintext = randomBytes(32).toString("base64url");
        const stored = await deps.secrets.put(plaintext, {
          operationId: "bots.rotateWebhookSecret",
          traceId: "bots.rotateWebhookSecret",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: context.signal ?? new AbortController().signal,
        });
        const changed = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
          deps.prisma.$transaction(async (tx) => {
            // Use the actual predecessor so concurrent rotations retire each superseded key.
            const [current] = await tx.$queryRaw<Array<{ webhookSecretId: string | null }>>`
                SELECT "webhookSecretId" FROM bots
                WHERE id = ${bot.id} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
                  AND "archivedAt" IS NULL FOR NO KEY UPDATE`;
            if (!current) throw new IsolationError();
            await tx.secret.create({
              data: {
                id: stored.id,
                userId: actor.userId,
                spaceId: actor.spaceId,
                kind: "webhook",
                ciphertext: stored.ciphertext,
              },
            });
            const { updatedAt } = await tx.bot.update({
              where: { id: bot.id },
              data: { webhookSecretId: stored.id },
              select: { updatedAt: true },
            });
            if (current.webhookSecretId) {
              await tx.secret.deleteMany({
                where: {
                  id: current.webhookSecretId,
                  spaceId: actor.spaceId,
                  userId: actor.userId,
                  kind: "webhook",
                },
              });
            }
            return { replaced: current.webhookSecretId !== null, updatedAt };
          }),
        );
        await recordCredentialAudit(
          deps.prisma,
          actor,
          { type: "webhook", ids: [bot.id] },
          changed.replaced ? "credential.changed" : "credential.created",
          changed.updatedAt,
        );
        return {
          secret: plaintext,
          path: `/api/v1/bots/${bot.id}/webhook`,
          webhookConfigured: true as const,
        };
      }),
    },
    groups: {
      create: authed.groups.create.handler(async ({ context, input }) => {
        try {
          return await groupRepos.createGroup(context.actor, input);
        } catch (error) {
          if (error instanceof GroupCreationConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw mapSpaceLifecycleError(error);
        }
      }),
      list: authed.groups.list.handler(async ({ context }) => groupRepos.listGroups(context.actor)),
      listArchived: authed.groups.listArchived.handler(async ({ context }) =>
        groupRepos.listGroups(context.actor, { archived: true }),
      ),
      get: authed.groups.get.handler(async ({ context, input }) => {
        const group = await groupRepos.getGroup(context.actor, input.groupId);
        const page = await loadMessagePage(
          deps.prisma,
          group.thread!.id,
          undefined,
          THREAD_MESSAGE_PAGE_SIZE,
        );
        return {
          ...groupRepos.mapGroup(group),
          messages: projectThreadPageFallbacks(page, context.supportsWebsiteLoginCard).messages,
        };
      }),
      duplicate: authed.groups.duplicate.handler(async ({ context, input }) => {
        const source = await groupRepos.getGroup(context.actor, input.groupId);
        try {
          return await groupRepos.createGroup(context.actor, {
            name: duplicateBotName(source.name),
            botIds: source.members.map((member) => member.bot.id),
          });
        } catch (error) {
          throw mapSpaceLifecycleError(error);
        }
      }),
      update: authed.groups.update.handler(async ({ context, input }) => {
        if (input.sectionId) {
          const section = await deps.prisma.botSection.findFirst({
            where: {
              id: input.sectionId,
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
            },
            select: { id: true },
          });
          if (!section) throw new IsolationError();
        }
        const updated = await groupRepos.updateGroup(context.actor, input).catch((error) => {
          if (error instanceof GroupMembershipConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        });
        await Promise.all(
          updated.cancelledRunIds.map((runId) =>
            deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
          ),
        );
        return updated.group;
      }),
      archive: authed.groups.archive.handler(async ({ context, input }) => {
        const archived = await groupRepos.archiveGroup(context.actor, input.groupId);
        await stopCancelledGroupRuns(context.actor, archived);
        return { ok: true as const };
      }),
      restore: authed.groups.restore.handler(async ({ context, input }) => {
        await groupRepos.restoreGroup(context.actor, input.groupId);
        return { ok: true as const };
      }),
      remove: authed.groups.remove.handler(({ context, input }) =>
        removeGroup(context.actor, input.groupId),
      ),
      removeArchived: authed.groups.removeArchived.handler(({ context, input }) =>
        removeGroup(context.actor, input.groupId, input.expectedArchivedAt),
      ),
    },
    botSections: {
      list: authed.botSections.list.handler(async ({ context }) =>
        repos.listBotSections(context.actor),
      ),
      create: authed.botSections.create.handler(async ({ context, input }) => {
        try {
          return await repos.createBotSection(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      update: authed.botSections.update.handler(async ({ context, input }) => {
        try {
          return await repos.updateBotSection(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      restoreName: authed.botSections.restoreName.handler(async ({ context, input }) => {
        try {
          return await repos.restoreBotSectionName(context.actor, input);
        } catch (error) {
          if (error instanceof BotSectionNameConflictError) {
            throw new ORPCError("CONFLICT", { message: error.message });
          }
          throw error;
        }
      }),
      reorder: authed.botSections.reorder.handler(async ({ context, input }) =>
        repos.reorderBotSections(context.actor, input.sectionIds),
      ),
      remove: authed.botSections.remove.handler(async ({ context, input }) =>
        repos.removeBotSection(context.actor, input.sectionId),
      ),
      restore: authed.botSections.restore.handler(async ({ context, input }) =>
        repos.restoreBotSection(context.actor, input),
      ),
    },
    threads: {
      head: authed.threads.head.handler(async ({ context, input }) => {
        const target = await resolveChatTarget(deps.prisma, context.actor, input, {
          includeArchived: input.peerReceiptChangesOnly,
        });
        return threadHead(deps.prisma, target);
      }),
      get: authed.threads.get.handler(async ({ context, input }) => {
        try {
          const target = await resolveChatTarget(deps.prisma, context.actor, input, {
            openMember: "any",
            includeArchived: true,
          });
          return projectThreadPageFallbacks(
            await threadSnapshot(deps, target, input),
            context.supportsWebsiteLoginCard,
          );
        } catch (error) {
          if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
          throw error;
        }
      }),
      messages: authed.threads.messages.handler(({ context, input }) => readPage(context, input)),
      replyChain: authed.threads.replyChain.handler(({ context, input }) =>
        readPage(context, { ...input, around: { replyChainId: input.messageId } }),
      ),
      groupPeerReplies: authed.threads.groupPeerReplies.handler(async ({ context, input }) => {
        const [group, bot] = await Promise.all([
          resolveThreadTarget(deps.prisma, context.actor, { groupId: input.groupId }),
          resolveThreadTarget(
            deps.prisma,
            context.actor,
            { botId: input.botId },
            { includeArchived: true },
          ),
        ]);
        return loadGroupPeerReplies(
          deps.prisma,
          group.threadId,
          bot.threadId,
          input.botId,
          input.messageIds,
        );
      }),
      historySources: authed.threads.historySources.handler(({ context, input }) =>
        listHistorySources(deps.prisma, context.actor, input.references),
      ),
      subscribe: authed.threads.subscribe.handler(async function* ({ context, input }) {
        try {
          const target = await resolveChatAction(deps.prisma, context.actor, input, {
            includeArchived: input.peerReceiptChangesOnly,
          });
          yield* followFrames(context, target, [{ target, cursor: input.cursor }], {
            includeRunActivity: input.includeRunActivity,
            receiptChangesOnly: input.peerReceiptChangesOnly,
          });
        } catch (error) {
          if (input.memberGrant && error instanceof IsolationError)
            throw new ORPCError("FORBIDDEN");
          throw error;
        }
      }),
      subscribeGroupPeerReplies: authed.threads.subscribeGroupPeerReplies.handler(async function* ({
        context,
        input,
      }) {
        if (context.signal?.aborted) return;
        const group = await resolveThreadTarget(deps.prisma, context.actor, {
          groupId: input.groupId,
        });
        const targets: { target: ThreadTarget; cursor: number }[] = [];
        for (
          let offset = 0;
          offset < input.sources.length;
          offset += GROUP_PEER_REPLY_LOOKUP_CONCURRENCY
        ) {
          if (context.signal?.aborted) return;
          const batch = input.sources.slice(offset, offset + GROUP_PEER_REPLY_LOOKUP_CONCURRENCY);
          const resolved = await Promise.all(
            batch.map(async ({ botId, cursor }) => {
              try {
                const target = await resolveThreadTarget(
                  deps.prisma,
                  context.actor,
                  { botId },
                  { includeArchived: true },
                );
                return { target, cursor };
              } catch (error) {
                if (error instanceof IsolationError) return undefined;
                throw error;
              }
            }),
          );
          for (const target of resolved) if (target) targets.push(target);
        }
        if (context.signal?.aborted) return;
        yield* followFrames(context, group, targets, { receiptChangesOnly: true });
      }),
      imageInput: authed.threads.imageInput.handler(async ({ context, input }) => {
        const { actor } = context;
        const target =
          "draftGroupBotIds" in input
            ? {
                kind: "draftGroup" as const,
                members: await Promise.all(
                  input.draftGroupBotIds.map(async (id) => {
                    const bot = await repos.getBot(actor, id);
                    return { botId: bot.id, name: bot.name };
                  }),
                ),
              }
            : await resolveChatTarget(deps.prisma, actor, input);
        return threadImageInputStatus(
          { prisma: deps.prisma, imageAdmission },
          actor,
          target,
          input,
        );
      }),
      send: newWork.threads.send.handler(async ({ context, input }) => {
        if (!isUsageCommand(input)) return sendComposerMessage(context.actor, input);
        const actor = context.actor;
        const target = await resolveChatAction(deps.prisma, actor, input);
        if (target.kind !== "bot" || target.memberGrant || target.sharedChat) {
          throw new ORPCError("FORBIDDEN");
        }
        await assertTeachingSendAllowed(deps.prisma, actor.spaceId, target.botId, null);
        const { botId, threadId } = target;
        const receipt = await postUsageCheck(
          deps.prisma,
          { spaceId: actor.spaceId, userId: actor.userId, botId, threadId },
          { kind: "command", clientNonce: input.clientNonce },
        );
        if (!receipt) throw new IsolationError();
        await deps.events.notify(threadId, receipt.cursor).catch((error) => {
          getLogger().error("usage check notification", error);
        });
        return { usageChecked: true as const, runIds: [], seq: receipt.seq };
      }),
      askAboutScreen: newWork.threads.askAboutScreen.handler(({ context, input }) =>
        sendComposerMessage(context.actor, {
          botId: input.botId,
          text: input.question,
          imageHandling: "confirm",
          clientNonce: `screen:${input.clientNonce}`,
          screenSelection: {
            threadId: input.threadId,
            contentBase64: input.contentBase64,
            store: deps.artifacts,
          },
        }),
      ),
      sendWithRoutines: newWork.threads.sendWithRoutines.handler(({ context, input }) => {
        const { actor } = context;
        return sendComposerMessage(actor, input, async () => {
          const [skillRecords, targets] = await Promise.all([
            agentSkills.listWithContent(actor),
            Promise.all(
              [...new Set(input.routineIds)].sort().map((id) => routineTestTarget(actor, id)),
            ),
          ]);
          return async (tx) => {
            const runs = [];
            for (const target of targets) {
              runs.push(
                await createRoutineTestRun(
                  tx,
                  actor,
                  target,
                  skillRecords,
                  `routine-test:routine-mention:${input.clientNonce}:${target.routineId}`,
                ),
              );
            }
            return runs;
          };
        });
      }),
      react: authed.threads.react.handler(async ({ context, input }) => {
        const target = await resolveChatAction(deps.prisma, context.actor, input);
        const result = await reactToThreadMessage(deps, context.actor, target, input);
        if (result.eventSeq != null) {
          await deps.events.notify(target.threadId, result.eventSeq).catch((error) => {
            getLogger().error("thread reaction realtime notification", error);
          });
        }
        return { ok: true as const };
      }),
      stopQuestion: authed.threads.stopQuestion.handler(async ({ context, input }) => {
        const target = await resolveChatAction(deps.prisma, context.actor, input);
        await stopThreadRuns(deps, context.actor, target, input);
        return { ok: true as const };
      }),
      stopSubagent: authed.threads.stopSubagent.handler(async ({ context, input }) => {
        const target = await resolveChatAction(
          deps.prisma,
          context.actor,
          input.groupId ? { groupId: input.groupId } : { botId: input.botId },
        );
        if (
          target.threadId !== input.threadId ||
          (target.kind === "group"
            ? !target.memberBotIds.includes(input.botId)
            : target.memberGrant || target.sharedChat)
        )
          throw new ORPCError("FORBIDDEN");
        const seq = await requestSubagentStop(
          deps.prisma,
          {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: input.botId,
            threadId: target.threadId,
          },
          input,
        );
        if (seq === undefined)
          throw new ORPCError("CONFLICT", { data: { reason: "subagent_unavailable" } });
        await deps.events
          .notify(target.threadId, seq)
          .catch((error) => getLogger().error("subagent stop notification", error));
        return { ok: true as const };
      }),
      stop: authed.threads.stop.handler(async ({ context, input }) => {
        const target = await resolveChatAction(deps.prisma, context.actor, input);
        // A bot ID alone names a stable conversation only for personal bots.
        if (input.threadId !== undefined && input.threadId !== target.threadId)
          throw new ORPCError("FORBIDDEN");
        if (
          target.kind === "bot" &&
          !input.threadId &&
          (target.bot.teamAccessKey || target.memberGrant)
        )
          throw new ORPCError("FORBIDDEN");
        await stopThreadRuns(deps, context.actor, target);
        return { ok: true as const };
      }),
      clear: authed.threads.clear.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const contextBotId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
        if (!contextBotId) throw new IsolationError();
        return clearThreadConversation(
          deps,
          {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: contextBotId,
            ...(target.kind === "group" ? { groupId: target.groupId } : {}),
          },
          computerContext(context.actor, contextBotId, `thread-clear:${target.threadId}`),
        );
      }),
      followUp: newWork.threads.followUp.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind === "bot") {
          await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId, null);
          const sent = await deps.events.sendUserMessage({
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId: target.botId,
            userId: context.actor.userId,
            blocks: [{ kind: "text", text: input.text }],
            prompt: input.text,
            trigger: "follow_up",
            allowParallelRun: true,
            // Reloaded call transcripts need the same run link as the live message event.
            linkMessageToRun: Boolean(callIdFromClientNonce(input.clientNonce)),
            clientNonce: input.clientNonce,
          });
          if (sent.taskId && sent.runId) {
            await deps.jobs.enqueue(runContinueJob(sent.runId)).catch((error) => {
              getLogger().error("follow-up enqueue", error);
            });
          }
          return { ok: true as const };
        }
        const committed = await deps.prisma.$transaction(async (tx) => {
          await lockOwnedGroup(tx, context.actor, target.groupId);
          if (input.clientNonce) {
            const existing = await tx.message.findUnique({
              where: {
                threadId_clientNonce: { threadId: target.threadId, clientNonce: input.clientNonce },
              },
            });
            if (existing) return null;
          }
          const group = await tx.chatGroup.findFirst({
            where: {
              id: target.groupId,
              archivedAt: null,
              thread: { id: target.threadId },
            },
            include: { members: { orderBy: groupMemberOrderBy } },
          });
          const botId = group?.members[0]?.botId;
          if (!botId) throw new IsolationError();
          const blocks = [{ kind: "text" as const, text: input.text }];
          const message = await createThreadMessageInTransaction(tx, {
            threadId: target.threadId,
            role: "user",
            authorUserId: context.actor.userId,
            blocks,
            clientNonce: input.clientNonce,
          });
          const activeRuns = await tx.run.findMany({
            where: {
              threadId: target.threadId,
              botId,
              status: { in: [...ACTIVE_RUN_STATUSES] },
            },
            select: { id: true, status: true, trigger: true },
          });
          const active =
            activeRuns.find(steersUserMessage) ??
            activeRuns.find(
              (run) => run.status === "waiting_limit" && isConversationalRun(run.trigger),
            );
          const shouldWake =
            !active || active.status === "queued" || active.status === "waiting_takeover";
          let runId: string;
          if (active) {
            await tx.steeringMessage.create({
              data: {
                messageId: message.id,
                botId,
                userId: context.actor.userId,
                runId: active.status === "waiting_limit" ? null : active.id,
              },
            });
            if (shouldWake) {
              await tx.run.updateMany({
                where: { id: active.id, status: active.status },
                data: { wakeAt: new Date() },
              });
            }
            runId = active.id;
          } else {
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                userId: context.actor.userId,
                prompt: input.text,
                status: "queued",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId: target.threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "follow_up",
                sourceMessageId: message.id,
              },
              select: { id: true },
            });
            runId = run.id;
          }
          await tx.message.update({ where: { id: message.id }, data: { runId } });
          const event = await appendEventInTransaction(tx, {
            spaceId: context.actor.spaceId,
            threadId: target.threadId,
            botId,
            type: "thread.message.created",
            runId,
            payload: { messageId: message.id, messageSeq: message.seq, role: "user", blocks },
          });
          await touchGroupUpdatedAt(tx, target.groupId);
          return { runIdToWake: shouldWake ? runId : null, eventSeq: event.seq };
        });
        if (committed) {
          await deps.events.notify(target.threadId, committed.eventSeq).catch((error) => {
            getLogger().error("group follow-up realtime notification", error);
          });
          if (committed.runIdToWake) {
            await deps.jobs.enqueue(runContinueJob(committed.runIdToWake)).catch((error) => {
              getLogger().error("group follow-up enqueue", error);
            });
          }
        }
        return { ok: true as const };
      }),
      endCall: authed.threads.endCall.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        if (target.kind !== "bot") throw new IsolationError();
        await assertTeachingSendAllowed(deps.prisma, context.actor.spaceId, target.botId, null);
        const { botId, threadId } = target;
        const blocks = [
          { kind: "voice_call" as const, callId: input.callId, title: "", farewell: "" },
        ];
        const committed = await deps.prisma
          .$transaction(async (tx) => {
            // A late provider hang-up is harmless when the call never produced a
            // user utterance; do not create a phantom marker or follow-up run.
            const userUtterance = await tx.message.findFirst({
              where: {
                threadId,
                role: "user",
                clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:` },
              },
              select: { id: true },
            });
            if (!userUtterance) return null;
            // The marker's deterministic nonce is the idempotency key: the unique
            // (threadId, clientNonce) index rejects a second hang-up, concurrent or not.
            const message = await createThreadMessageInTransaction(tx, {
              threadId,
              role: "bot",
              botId,
              blocks,
              clientNonce: callMarkerClientNonce(input.callId),
            });
            await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.message.created",
              payload: {
                messageId: message.id,
                messageSeq: message.seq,
                role: "bot",
                blocks,
                callId: input.callId,
              },
            });
            const task = await tx.task.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                userId: context.actor.userId,
                prompt: HANG_UP_PROMPT,
                status: "queued",
              },
            });
            const run = await tx.run.create({
              data: {
                spaceId: context.actor.spaceId,
                botId,
                threadId,
                taskId: task.id,
                userId: context.actor.userId,
                status: "queued",
                trigger: "call_end",
                clientNonce: callClientNonce(input.callId),
              },
              select: { id: true },
            });
            const ended = await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId,
              botId,
              type: "thread.call.ended",
              runId: run.id,
              payload: {
                botId,
                threadId,
                callId: input.callId,
                title: "",
                farewell: "",
                messageId: message.id,
              },
            });
            return { runId: run.id, eventSeq: ended.seq };
          })
          .catch((error) => {
            if (!isUniqueViolation(error)) throw error;
            return null;
          });
        if (!committed) return { ok: true as const };
        await deps.events.notify(threadId, committed.eventSeq).catch((error) => {
          getLogger().error("call end realtime notification", error);
        });
        // The queued run is durable; a missed wake is repaired by the reconciler.
        await deps.jobs.enqueue(runContinueJob(committed.runId)).catch((error) => {
          getLogger().error("call end enqueue", error);
        });
        return { ok: true as const };
      }),
      delegatedApprovals: authed.threads.delegatedApprovals.handler(async ({ context, input }) => {
        let target: Awaited<ReturnType<typeof resolveThreadTarget>>;
        try {
          target = await resolveThreadTarget(deps.prisma, context.actor, input);
        } catch (error) {
          if (error instanceof IsolationError) throw new ORPCError("NOT_FOUND");
          throw error;
        }
        return deps.prisma.$transaction(
          (tx) =>
            loadDelegatedApprovals(
              tx,
              {
                spaceId: context.actor.spaceId,
                userId: context.actor.userId,
                botId: input.botId,
                threadId: target.threadId,
              },
              input.dispatchMessageIds,
            ),
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        );
      }),
      answerDelegatedApproval: newWork.threads.answerDelegatedApproval.handler(
        async ({ context, input }) => {
          const target = await resolveThreadTarget(deps.prisma, context.actor, input);
          if (!context.sessionId) throw new ORPCError("UNAUTHORIZED");
          const outcome = await deps.events.answerDelegatedApproval({
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            botId: input.botId,
            threadId: target.threadId,
            dispatchMessageId: input.dispatchMessageId,
            runId: input.runId,
            messageId: input.messageId,
            effectId: input.effectId,
            action: input.action,
            clientNonce: input.clientNonce,
            sessionId: context.sessionId,
          });
          if (outcome === "conflict")
            throw new ORPCError("CONFLICT", {
              message: "This prompt is no longer awaiting an answer",
            });
          if (outcome === "accepted")
            await deps.jobs.enqueue(runContinueJob(input.runId)).catch((error) => {
              getLogger().error("delegated approval enqueue", error);
            });
          return { ok: true as const };
        },
      ),
      answer: newWork.threads.answer.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const answered = await deps.events.answerRunInput({
          spaceId: context.actor.spaceId,
          threadId: target.threadId,
          runId: input.runId,
          messageId: input.messageId,
          answeredByUserId: context.actor.userId,
          answer: input.answer,
          clientNonce: input.clientNonce,
          username: input.username,
          login: input.login,
        });
        if (!answered) {
          const action = DelegatedApprovalAction.safeParse(input.answer);
          if (
            target.kind === "bot" &&
            !input.username &&
            !input.login &&
            action.success &&
            (await hasPeerApprovalDecision(deps.prisma, {
              spaceId: context.actor.spaceId,
              userId: context.actor.userId,
              botId: target.botId,
              threadId: target.threadId,
              runId: input.runId,
              messageId: input.messageId,
              action: action.data,
            }))
          )
            return { ok: true as const };
          throw new ORPCError("CONFLICT", {
            message: "This prompt is no longer awaiting an answer",
          });
        }
        await deps.jobs.enqueue(runContinueJob(input.runId)).catch((error) => {
          // The answer and queued run are durable; the reconciler repairs a missed immediate wake.
          getLogger().error("thread answer enqueue", error);
        });
        return { ok: true as const };
      }),
      markRead: authed.threads.markRead.handler(async ({ context, input }) => {
        const target = await resolveChatTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, false);
        return { ok: true as const };
      }),
      markUnread: authed.threads.markUnread.handler(async ({ context, input }) => {
        const target = await resolveChatTarget(deps.prisma, context.actor, input);
        await setThreadUnreadState(deps.prisma, context.actor, target, true);
        return { ok: true as const };
      }),
    },
  };
}
