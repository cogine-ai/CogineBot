import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ORPCError } from "@orpc/server";
import { routineJobKey, runContinueJob } from "@rakazo/adapter-kit";
import {
  CHATGPT_OAUTH_PROVIDER,
  commentTicket,
  compatibleThinkingLevels,
  createTicket,
  InvalidRoutineCronError,
  isCatalogModelChoice,
  listNativeRoutineTriggers,
  listPiCatalog,
  nativeSourceJob,
  patchRoutineTiming,
  RoutineTimingError,
  repeatStartAt,
  replaceNativeRoutineTriggersTx,
  requireRoutineTrigger,
  routineAdmissionError,
  routineIntervalMode,
  routineNextRepeat,
  routineWatchPatch,
  syncRoutineWakeup,
  updateTicket,
  withRoutineCreationRetry,
} from "@rakazo/adapters";
import type {
  Actor,
  BoardEvent,
  CreateRoutineInput,
  PageRoutinePreview,
  PageRoutineRef,
  PageRoutineRun,
} from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID, parseTicketRef } from "@rakazo/contracts";
import { hasMixedOneShotSchedule, intervalUsesAnchor, isOneShotRoutineCrons } from "@rakazo/core";
import type { Board as BoardRow, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  ensureBoard,
  findTicket,
  IsolationError,
  isRetryableTransactionConflict,
  listBoards,
  listTicketComments,
  lockActiveRoutineGroup,
  lockMemberGrant,
  Prisma,
  privateOwnerThread,
  privateToolScope,
  privateToolThread,
  toBoardDto,
  toTicketCommentDto,
  toTicketDto,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { validateModelBinding } from "../model-bindings.js";
import { rethrowNativeRoutineError } from "../native-routine-errors.js";
import { readRoutineOffer, resolveRoutineOffer } from "../routine-offer.js";
import { listRoutineRuns } from "../routine-runs.js";
import { withSerializableRetry } from "../serializable-retry.js";
import { type RouterBindings, withIsolationNotFound } from "./context.js";
import type { RouterDeps } from "./shared.js";
import {
  assertPreparedModelAuth,
  HEARTBEAT_MS,
  isRecordNotFound,
  listRoutinesDto,
  mapRoutine,
  prepareBoundModelAuth,
  prepareExistingModelAuth,
  SESSION_RECHECK_MS,
} from "./shared.js";

async function resolveSpaceBoard(
  prisma: PrismaClient,
  spaceId: string,
  boardId?: string,
): Promise<BoardRow> {
  const board = await ensureBoard(prisma, spaceId);
  if (boardId === undefined || boardId === board.id) return board;
  const found = await prisma.board.findFirst({ where: { id: boardId, spaceId } });
  if (!found) throw new ORPCError("BAD_REQUEST", { message: "Unknown board." });
  return found;
}

function assertBoundThinkingLevel(
  checked: Awaited<ReturnType<typeof validateModelBinding>>,
  thinkingLevel: string | null | undefined,
  prepared: Awaited<ReturnType<typeof prepareBoundModelAuth>>,
) {
  if (!checked || !thinkingLevel) return;
  const provider = checked.credential.provider;
  const directoryOnly =
    provider === CHATGPT_OAUTH_PROVIDER && !isCatalogModelChoice(provider, checked.modelId);
  if (
    (directoryOnly && !prepared?.catalogThinkingLevels) ||
    (prepared?.catalogThinkingLevels &&
      (prepared.catalogModelId !== checked.modelId ||
        prepared.connectionRevision !== checked.credential.connectionRevision))
  )
    throw new ORPCError("CONFLICT", { message: "Model selection changed. Reload and try again." });
  const allowed =
    provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? compatibleThinkingLevels(checked.credential, checked.plaintext, checked.modelId).allowed
      : (prepared?.catalogThinkingLevels ??
        listPiCatalog().find((entry) => entry.provider === provider && entry.id === checked.modelId)
          ?.thinkingLevels);
  if (allowed && !allowed.includes(thinkingLevel))
    throw new ORPCError("BAD_REQUEST", {
      message: `Thinking level must be one of: ${allowed.join(", ")}`,
    });
}

function validateRoutineTiming<T>(compute: () => T): T {
  try {
    return compute();
  } catch (error) {
    if (error instanceof RoutineTimingError) {
      throw new ORPCError("BAD_REQUEST", {
        message: error.message,
        data:
          error instanceof InvalidRoutineCronError ? { reason: "invalid_routine_cron" } : undefined,
      });
    }
    throw error;
  }
}

async function prepareNativeRoutineInputs(
  deps: RouterDeps,
  actor: Actor,
  input: unknown,
  signal: AbortSignal,
) {
  if (input === undefined) return undefined;
  if (Array.isArray(input) && input.length === 0) return [];
  if (!deps.nativeConnectors) throw new ORPCError("NOT_IMPLEMENTED");
  return deps.nativeConnectors.routineEvents
    .prepareForRoutineMutation(actor, input, signal)
    .catch(rethrowNativeRoutineError);
}

function checkPrivateSchedule(input: {
  memberGrant?: string;
  watchUrl?: string | null;
  deliverToMessaging?: boolean;
  offerMessageId?: string;
  nativeTriggers?: unknown[];
  webhookEnabled?: boolean;
  githubEnabled?: boolean;
  messageProvider?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  modelCredentialId?: string | null;
  thinkingLevel?: string | null;
}) {
  if (
    input.memberGrant &&
    (input.watchUrl ||
      input.deliverToMessaging ||
      input.offerMessageId ||
      input.nativeTriggers?.length ||
      input.webhookEnabled ||
      input.githubEnabled ||
      input.messageProvider ||
      input.modelProvider ||
      input.modelCredentialId ||
      input.modelId ||
      input.thinkingLevel)
  )
    throw new ORPCError("FORBIDDEN");
}

export function createRoutineRoutes({
  agentSkills,
  codexCatalog,
  createRoutineTestRun,
  deps,
  refreshExpiredCredential,
  repos,
  routineTestTarget,
  procedures,
}: RouterBindings) {
  const authed = withIsolationNotFound(procedures.authed);
  const newWork = withIsolationNotFound(procedures.newWork);

  async function pagePreview(
    db: Prisma.TransactionClient,
    actor: Actor,
    { pageId, version, routineId }: PageRoutineRef,
    { botId, threadId }: Awaited<ReturnType<typeof routineTestTarget>>,
  ): Promise<PageRoutinePreview> {
    const owner = { spaceId: actor.spaceId, userId: actor.userId };
    const row = await db.routine.findFirst({
      where: {
        ...owner,
        id: routineId,
        botId,
        active: true,
        groupScoped: false,
        t3ThreadId: null,
        OR: [{ threadId: null }, { threadId }],
        bot: {
          ...owner,
          archivedAt: null,
          deletionPending: false,
          thread: { id: threadId, ...owner },
          pages: { some: { id: pageId, ...owner, groupId: null, currentVersion: version } },
        },
      },
      select: {
        name: true,
        prompt: true,
        bot: { select: { name: true } },
        updatedAt: true,
        latestRunId: true,
      },
    });
    if (!row) throw new IsolationError();
    const { name, prompt, bot } = row;
    // Two confirmations of the same snapshot are a retry. A new run advances latestRunId.
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          pageId,
          version,
          routineId,
          botId,
          threadId,
          name,
          prompt,
          bot.name,
          row.updatedAt,
          row.latestRunId,
        ]),
      )
      .digest("hex");
    return { name, prompt, botName: bot.name, revision };
  }

  async function queueManualRun(
    actor: Actor,
    routineId: string,
    nonce?: string,
    page?: PageRoutineRun,
    memberGrant?: string,
  ) {
    const target = await routineTestTarget(actor, routineId, memberGrant);
    const { threadId } = target;
    const existing = () =>
      nonce
        ? deps.prisma.run.findFirst({
            where: { threadId, clientNonce: nonce },
            select: { id: true },
          })
        : null;
    const prior = await existing();
    if (prior) return { runId: prior.id };
    const skillRecords = await agentSkills.listWithContent(actor);
    const create = (tx: Prisma.TransactionClient) =>
      createRoutineTestRun(tx, actor, target, skillRecords, nonce);
    let run: { id: string };
    try {
      run = page
        ? await withSerializableRetry(() =>
            deps.prisma.$transaction(
              async (tx) => {
                const current = await pagePreview(tx, actor, page, target);
                if (current.revision !== page.revision) throw new ORPCError("CONFLICT");
                return create(tx);
              },
              { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
            ),
          )
        : await deps.prisma.$transaction(create);
    } catch (error) {
      const concurrent = await existing();
      if (concurrent) return { runId: concurrent.id };
      throw error;
    }
    // The run is durable; the reconciler repairs a missed wake.
    await deps.jobs.enqueue(runContinueJob(run.id)).catch((error) => {
      getLogger().error("manual routine enqueue", error);
    });
    return { runId: run.id };
  }

  async function createRoutine({
    context,
    input,
  }: {
    context: { actor: Actor; signal?: AbortSignal };
    input: CreateRoutineInput & { offerMessageId?: string };
  }) {
    if (input.active) await deps.billing?.assertAccess(context.actor);
    if (hasMixedOneShotSchedule(input.crons)) {
      throw new ORPCError("BAD_REQUEST", {
        message: "A one-time schedule can't be combined with other schedules.",
      });
    }
    if (input.active && isOneShotRoutineCrons(input.crons)) {
      throw new ORPCError("BAD_REQUEST", {
        message: "One-shot schedules must be created from chat.",
      });
    }
    checkPrivateSchedule(input);
    const bot = input.memberGrant
      ? {
          id: input.botId,
          thread: await privateToolThread(
            deps.prisma,
            context.actor,
            input.botId,
            input.memberGrant,
          ),
        }
      : await repos.getBot(context.actor, input.botId);
    // A retry is scoped to the original owner, thread, offer and complete reviewed input.
    // Omit default/false deliverToMessaging so pre-upgrade offer retries preserve their key.
    const { deliverToMessaging, ...offerBaseInput } = input;
    const offerHashInput = deliverToMessaging ? input : offerBaseInput;
    const id = input.offerMessageId
      ? "offer_" +
        createHash("sha256")
          .update(
            JSON.stringify([
              context.actor.spaceId,
              context.actor.userId,
              bot.thread?.id,
              offerHashInput,
            ]),
          )
          .digest("hex")
      : undefined;
    async function savedOffer() {
      if (!id || !bot.thread) return;
      const row = await deps.prisma.routine.findFirst({
        where: {
          id,
          botId: bot.id,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          bot: {
            thread: privateOwnerThread({
              ...context.actor,
              botId: bot.id,
              threadId: bot.thread.id,
            }),
          },
        },
      });
      if (row)
        return mapRoutine(row, await listNativeRoutineTriggers(deps.prisma, context.actor, row.id));
    }
    const prior = await savedOffer();
    if (prior) return prior;
    const now = deps.routineClock?.() ?? new Date();
    const repeating = input.crons.length > 0 && !isOneShotRoutineCrons(input.crons);
    const watch = validateRoutineTiming(() => routineWatchPatch(null, input.watchUrl, input.crons));
    if (input.startAt && !repeating) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Start time is only for repeating schedules.",
      });
    }
    const { startAt, nextRunAt, intervalBased, intervalAnchorAt } = validateRoutineTiming(() => {
      const startAt = input.startAt ? repeatStartAt(input.startAt, input.timezone, now) : null;
      const next = repeating ? routineNextRepeat(input.crons, input.timezone, now, startAt) : null;
      const intervalBased = routineIntervalMode(input.crons, input.intervalBased);
      return {
        startAt,
        nextRunAt: input.active ? next : null,
        intervalBased,
        intervalAnchorAt: intervalUsesAnchor(input.crons, intervalBased) ? next : null,
      };
    });
    const preparedNative = await prepareNativeRoutineInputs(
      deps,
      context.actor,
      input.nativeTriggers,
      context.signal ?? new AbortController().signal,
    );
    const preparedAuth = await prepareBoundModelAuth(
      deps,
      context.actor,
      input,
      codexCatalog,
      (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
    );
    const result = await withRoutineCreationRetry(() =>
      deps.prisma.$transaction(
        async (tx) => {
          if (input.memberGrant && bot.thread)
            await lockMemberGrant(tx, context.actor, bot.thread.id, input.memberGrant);
          const checked = await validateModelBinding(
            tx,
            deps.secrets,
            context.actor,
            input,
            preparedAuth,
          );
          assertPreparedModelAuth(checked, preparedAuth);
          assertBoundThinkingLevel(checked, input.thinkingLevel, preparedAuth);
          if (input.active) {
            const error = await routineAdmissionError(tx, {
              ...context.actor,
              botId: input.botId,
              threadId: null,
              directThreadId: bot.thread?.id,
              name: input.name,
            });
            if (error) throw new ORPCError("CONFLICT", { message: error });
          }
          if (input.offerMessageId)
            await resolveRoutineOffer(
              tx,
              {
                actor: context.actor,
                botId: bot.id,
                threadId: bot.thread?.id,
                messageId: input.offerMessageId,
              },
              "created",
            );
          const row = await tx.routine.create({
            data: {
              id,
              spaceId: context.actor.spaceId,
              botId: input.botId,
              memberThreadId: input.memberGrant ? bot.thread?.id : null,
              userId: context.actor.userId,
              name: input.name,
              prompt: input.prompt,
              authorizedInstructions: input.prompt,
              ...watch,
              crons: input.crons,
              timezone: input.timezone,
              notify: input.notify,
              deliverToMessaging: input.deliverToMessaging ?? false,
              active: input.active,
              webhookEnabled: input.webhookEnabled,
              webhookFilter: input.webhookFilter ?? undefined,
              githubEnabled: input.githubEnabled,
              messageProvider: input.messageProvider,
              modelProvider: input.modelProvider ?? null,
              modelId: input.modelId ?? null,
              modelCredentialId: input.modelCredentialId ?? null,
              thinkingLevel: input.thinkingLevel ?? null,
              nextRunAt,
              startAt,
              intervalBased,
              intervalAnchorAt,
            },
          });
          const nativeTriggers = input.memberGrant
            ? []
            : await replaceNativeRoutineTriggersTx(tx, context.actor, row.id, preparedNative ?? []);
          const event =
            bot.thread &&
            (await appendEventInTransaction(tx, {
              spaceId: context.actor.spaceId,
              threadId: bot.thread.id,
              botId: bot.id,
              type: "routine.created",
              payload: { name: row.name },
            }));
          return { row, nativeTriggers, event };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    ).catch(async (error) => {
      const concurrent = await savedOffer();
      if (concurrent) return { replay: concurrent };
      if (isRetryableTransactionConflict(error)) {
        throw new ORPCError("CONFLICT", { message: "Could not save routine. Try again." });
      }
      return rethrowNativeRoutineError(error);
    });
    if ("replay" in result) return result.replay;
    const { row, nativeTriggers, event } = result;
    // The last sequence also wakes readers for any preceding offer event.
    if (event) await deps.events.notify(event.threadId, event.seq).catch(() => undefined);
    if (row.active && row.nextRunAt) await syncRoutineWakeup(deps.jobs, row);
    if (row.active)
      for (const trigger of nativeTriggers)
        await deps.jobs
          .enqueue(nativeSourceJob(trigger.id, trigger.version))
          .catch(() => undefined);
    if (input.memberGrant)
      await privateToolThread(deps.prisma, context.actor, bot.id, input.memberGrant);
    return mapRoutine(row, nativeTriggers);
  }

  return {
    history: authed.routines.history.handler(async ({ context, input }) =>
      listRoutineRuns(deps.prisma, context.actor, input.routineId, input.before, input.memberGrant),
    ),
    offer: authed.routines.offer.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      const { draft } = await readRoutineOffer(deps.prisma, {
        ...input,
        actor: context.actor,
        threadId: bot.thread?.id,
      });
      return draft;
    }),
    dismissOffer: authed.routines.dismissOffer.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      const event = await deps.prisma.$transaction((tx) =>
        resolveRoutineOffer(
          tx,
          { ...input, actor: context.actor, threadId: bot.thread?.id },
          "dismissed",
        ),
      );
      await deps.events.notify(event.threadId, event.seq);
      return { ok: true as const };
    }),
    list: authed.routines.list.handler(async ({ context, input }) => {
      if (input.memberGrant) {
        const thread = await privateToolThread(
          deps.prisma,
          context.actor,
          input.botId,
          input.memberGrant,
        );
        const routines = await listRoutinesDto(deps, context.actor, input.botId, {
          memberThreadId: thread.id,
          memberGrant: input.memberGrant,
        });
        // A revoked grant can also produce an empty list. Don't report it as an authorized read.
        await privateToolThread(deps.prisma, context.actor, input.botId, input.memberGrant);
        return routines;
      }
      await repos.getBot(context.actor, input.botId, { includeArchived: true });
      return listRoutinesDto(deps, context.actor, input.botId, { includeArchived: true });
    }),
    create: authed.routines.create.handler(createRoutine),
    createFromOffer: authed.routines.createFromOffer.handler(createRoutine),
    update: authed.routines.update.handler(async ({ context, input }) => {
      // Archived bots keep their routines paused, so resolve an active parent before any write.
      const existing = await deps.prisma.routine.findFirst({
        where: {
          id: input.routineId,
          ...privateToolScope(context.actor, input.memberGrant),
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          bot: { archivedAt: null },
        },
      });
      if (!existing) throw new ORPCError("NOT_FOUND");
      const needsBillingAdmission = input.active ?? existing.active;
      if (needsBillingAdmission) await deps.billing?.assertAccess(context.actor);
      checkPrivateSchedule(input);
      const bot = input.memberGrant
        ? {
            id: existing.botId,
            thread: await privateToolThread(
              deps.prisma,
              context.actor,
              existing.botId,
              input.memberGrant,
            ),
          }
        : await repos.getBot(context.actor, existing.botId);
      const crons = input.crons ?? existing.crons;
      const webhookEnabled = input.webhookEnabled ?? existing.webhookEnabled;
      const githubEnabled = input.githubEnabled ?? existing.githubEnabled;
      const messageProvider =
        input.messageProvider === undefined ? existing.messageProvider : input.messageProvider;
      const preparedNative = await prepareNativeRoutineInputs(
        deps,
        context.actor,
        input.nativeTriggers,
        context.signal ?? new AbortController().signal,
      );
      const existingNative = input.memberGrant
        ? []
        : await listNativeRoutineTriggers(deps.prisma, context.actor, existing.id).catch(
            rethrowNativeRoutineError,
          );
      const hasNative =
        preparedNative === undefined ? existingNative.length > 0 : preparedNative.length > 0;
      if (
        crons.length === 0 &&
        !webhookEnabled &&
        !githubEnabled &&
        !messageProvider &&
        !hasNative
      ) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Add a schedule, webhook, GitHub, message, or native event trigger",
        });
      }
      if (hasMixedOneShotSchedule(crons)) {
        throw new ORPCError("BAD_REQUEST", {
          message: "A one-time schedule can't be combined with other schedules.",
        });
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
      // Re-check the parent in the write itself so an archive that lands after the read wins.
      const { row, previous, scheduleChanged, event } = await withSerializableRetry(() =>
        deps.prisma.$transaction(
          async (tx) => {
            if (input.memberGrant && bot.thread)
              await lockMemberGrant(tx, context.actor, bot.thread.id, input.memberGrant);
            const checkModel = settingModel || Boolean(input.thinkingLevel);
            const current = await tx.routine.findFirst({
              where: {
                id: existing.id,
                userId: context.actor.userId,
                spaceId: context.actor.spaceId,
              },
            });
            if (!current) throw new ORPCError("NOT_FOUND");
            const active = input.active ?? current.active;
            if (input.webhookFilter && !(input.webhookEnabled ?? current.webhookEnabled)) {
              throw new ORPCError("BAD_REQUEST", {
                message: "Webhook conditions require a webhook trigger.",
              });
            }
            const webhookFilter = input.webhookEnabled === false ? null : input.webhookFilter;
            if (active && current.groupScoped && !(await lockActiveRoutineGroup(tx, current))) {
              throw new ORPCError("BAD_REQUEST", {
                message: "The original conversation is no longer available.",
              });
            }
            if (
              current.groupScoped &&
              ((input.webhookEnabled === true && !current.webhookEnabled) ||
                (input.githubEnabled === true && !current.githubEnabled) ||
                (input.messageProvider != null &&
                  input.messageProvider !== current.messageProvider) ||
                (input.deliverToMessaging === true && !current.deliverToMessaging))
            ) {
              throw new ORPCError("BAD_REQUEST", {
                message:
                  input.deliverToMessaging === true && !current.deliverToMessaging
                    ? "Messaging delivery requires a routine in the Bot's direct conversation."
                    : "This trigger requires a routine in the Bot's direct conversation.",
              });
            }
            if (deps.billing && active && !needsBillingAdmission) {
              throw new ORPCError("CONFLICT", {
                message: "Routine changed. Reload and try again.",
              });
            }
            const oneShot = isOneShotRoutineCrons(input.crons ?? current.crons);
            const watch = validateRoutineTiming(() =>
              routineWatchPatch(current.watchUrl, input.watchUrl, input.crons ?? current.crons),
            );
            const armingOneShot = active && oneShot && !current.nextRunAt && !current.lastRunAt;
            if (active && oneShot && !isOneShotRoutineCrons(current.crons)) {
              throw new ORPCError("BAD_REQUEST", {
                message: "One-shot schedules must be created from chat.",
              });
            }
            if (active && oneShot && !current.nextRunAt && current.lastRunAt) {
              throw new ORPCError("BAD_REQUEST", { message: "This one-shot already ran." });
            }
            if (input.runAt !== undefined && !armingOneShot) {
              throw new ORPCError("BAD_REQUEST", {
                message: "A run time is only for one-shots that have not run yet.",
              });
            }
            const timing = validateRoutineTiming(() =>
              patchRoutineTiming(
                current,
                {
                  crons: input.crons,
                  timezone: input.timezone,
                  active: input.active,
                  startAt: input.startAt,
                  intervalBased: input.intervalBased,
                  runAt: input.runAt ? new Date(input.runAt) : undefined,
                },
                new Date(),
              ),
            );
            if (active && (input.active !== undefined || input.name !== undefined)) {
              const error = await routineAdmissionError(
                tx,
                {
                  spaceId: current.spaceId,
                  userId: current.userId,
                  botId: current.botId,
                  threadId: current.threadId,
                  directThreadId: bot.thread?.id,
                  name: input.name ?? current.name,
                },
                current,
              );
              if (error) throw new ORPCError("CONFLICT", { message: error });
            }
            if (checkModel) {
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
              assertBoundThinkingLevel(checked, input.thinkingLevel, preparedAuth);
            }
            const promptChanged = input.prompt !== undefined && input.prompt !== current.prompt;
            const authorizationChanged =
              watch.watchUrl !== undefined ||
              promptChanged ||
              (input.webhookEnabled ?? current.webhookEnabled) !== current.webhookEnabled ||
              (webhookFilter !== undefined &&
                !isDeepStrictEqual(webhookFilter, current.webhookFilter)) ||
              (input.githubEnabled ?? current.githubEnabled) !== current.githubEnabled ||
              (input.messageProvider !== undefined &&
                input.messageProvider !== current.messageProvider) ||
              (input.thinkingLevel !== undefined &&
                input.thinkingLevel !== current.thinkingLevel) ||
              (settingModel &&
                ((input.modelProvider !== undefined &&
                  input.modelProvider !== current.modelProvider) ||
                  (input.modelId ?? null) !== current.modelId ||
                  (input.modelCredentialId ?? null) !== current.modelCredentialId));
            const row = await tx.routine
              .update({
                where: { id: existing.id, bot: { archivedAt: null } },
                data: {
                  name: input.name,
                  prompt: input.prompt,
                  // Clients can submit the existing prompt on a metadata-only save.
                  ...(promptChanged
                    ? { authorizedInstructions: input.prompt, authorizedSites: [] }
                    : {}),
                  ...(timing.changed ? timing.data : {}),
                  ...watch,
                  ...(input.active !== undefined ? { workPoolAutoPausedAt: null } : {}),
                  notify: input.notify,
                  deliverToMessaging: input.deliverToMessaging,
                  webhookEnabled: input.webhookEnabled,
                  webhookFilter: webhookFilter === null ? Prisma.DbNull : webhookFilter,
                  githubEnabled: input.githubEnabled,
                  messageProvider: input.messageProvider,
                  ...(settingModel
                    ? {
                        modelProvider: input.modelProvider,
                        modelId: input.modelId ?? null,
                        modelCredentialId: input.modelCredentialId ?? null,
                      }
                    : {}),
                  ...(input.thinkingLevel !== undefined
                    ? { thinkingLevel: input.thinkingLevel }
                    : {}),
                  ...(!timing.awaitingRun &&
                  (input.active === false || timing.changed || authorizationChanged)
                    ? { latestRunId: null, autoCompletedRunId: null }
                    : {}),
                },
              })
              .catch((error: unknown) => {
                if (isRecordNotFound(error)) throw new ORPCError("NOT_FOUND");
                throw error;
              });
            if (!current.deliverToMessaging && input.deliverToMessaging === true) {
              // Mark already-finished runs before opt-in as mirrored so recovery never replays history.
              await tx.run.updateMany({
                where: {
                  routineId: row.id,
                  trigger: "routine",
                  status: { in: ["completed", "failed"] },
                  messagingMirroredAt: null,
                },
                data: { messagingMirroredAt: new Date() },
              });
            }
            if (preparedNative !== undefined && !input.memberGrant)
              await replaceNativeRoutineTriggersTx(tx, context.actor, row.id, preparedNative);
            else await requireRoutineTrigger(tx, context.actor, row.id);
            const event =
              bot.thread &&
              (await appendEventInTransaction(tx, {
                spaceId: context.actor.spaceId,
                threadId: bot.thread.id,
                botId: bot.id,
                type: "routine.updated",
                payload: { routineId: row.id, active: row.active },
              }));
            return { row, previous: current, scheduleChanged: timing.changed, event };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      ).catch(rethrowNativeRoutineError);
      const savedNative = input.memberGrant
        ? []
        : await listNativeRoutineTriggers(deps.prisma, context.actor, row.id).catch(
            rethrowNativeRoutineError,
          );
      if (event) await deps.events.notify(event.threadId, event.seq).catch(() => undefined);
      if (scheduleChanged) await syncRoutineWakeup(deps.jobs, row);
      if (row.active && (preparedNative !== undefined || !previous.active))
        for (const trigger of savedNative)
          await deps.jobs
            .enqueue(nativeSourceJob(trigger.id, trigger.version))
            .catch(() => undefined);
      if (input.memberGrant)
        await privateToolThread(deps.prisma, context.actor, bot.id, input.memberGrant);
      return mapRoutine(row, savedNative);
    }),
    remove: authed.routines.remove.handler(async ({ context, input }) => {
      const removed = await deps.prisma.routine.deleteMany({
        where: {
          id: input.routineId,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ...privateToolScope(context.actor, input.memberGrant),
        },
      });
      if (!removed.count) throw new IsolationError();
      await deps.jobs.cancel(routineJobKey(input.routineId));
      return { ok: true as const };
    }),
    previewPageRun: authed.routines.previewPageRun.handler(({ context, input }) =>
      routineTestTarget(context.actor, input.routineId).then((target) =>
        pagePreview(deps.prisma, context.actor, input, target),
      ),
    ),
    runFromPage: newWork.routines.runFromPage.handler(({ context, input }) =>
      queueManualRun(
        context.actor,
        input.routineId,
        `page-routine:${input.pageId}:${input.version}:${input.routineId}:${input.revision}`,
        input,
      ),
    ),
    testRun: newWork.routines.testRun.handler(({ context, input }) =>
      queueManualRun(
        context.actor,
        input.routineId,
        input.clientNonce ? `routine-test:${input.clientNonce}` : undefined,
        undefined,
        input.memberGrant,
      ),
    ),
  };
}

export function createBoardAndTicketRoutes({
  deps,
  repos,
  ticketDeps,
  procedures: { boardEnabled },
}: RouterBindings) {
  return {
    boards: {
      list: boardEnabled.boards.list.handler(async ({ context }) => {
        await ensureBoard(deps.prisma, context.actor.spaceId);
        const rows = await listBoards(deps.prisma, context.actor.spaceId);
        return rows.map(toBoardDto);
      }),
      get: boardEnabled.boards.get.handler(async ({ context }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        return toBoardDto(board);
      }),
      rename: boardEnabled.boards.rename.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const nextPrefix = input.ticketPrefix?.toUpperCase();
        if (nextPrefix !== undefined && nextPrefix !== board.ticketPrefix) {
          const tickets = await deps.prisma.ticket.count({
            where: { boardId: board.id, spaceId: context.actor.spaceId },
          });
          if (tickets > 0) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Cannot change the ticket prefix once tickets exist.",
            });
          }
        }
        const row = await deps.prisma.board.update({
          where: { id: board.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(nextPrefix !== undefined ? { ticketPrefix: nextPrefix } : {}),
          },
        });
        return toBoardDto(row);
      }),
      subscribe: boardEnabled.boards.subscribe.handler(async function* ({ context }) {
        const spaceId = context.actor.spaceId;
        const follow = deps.boardEvents.follow(spaceId, context.signal);
        // Board signals are transient, so a heartbeat stands in for liveness and
        // gives the client a periodic catch-up reload if a push was missed.
        let pending: Promise<IteratorResult<BoardEvent>> | undefined;
        let authorizedAt = Date.now();
        const assertStillAuthorized = async () => {
          if (!context.stillAuthorized || Date.now() - authorizedAt < SESSION_RECHECK_MS) return;
          if (!(await context.stillAuthorized())) throw new ORPCError("UNAUTHORIZED");
          authorizedAt = Date.now();
        };
        try {
          while (!context.signal?.aborted) {
            pending ??= follow.next();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await Promise.race([
              pending,
              new Promise<"silent">((resolve) => {
                timer = setTimeout(() => resolve("silent"), HEARTBEAT_MS);
              }),
            ]).finally(() => clearTimeout(timer));
            await assertStillAuthorized();
            if (next === "silent") {
              yield { spaceId, createdAt: new Date().toISOString() };
              continue;
            }
            pending = undefined;
            if (next.done) return;
            yield next.value;
          }
        } finally {
          void follow.return(undefined).catch(() => {});
        }
      }),
    },
    tickets: {
      list: boardEnabled.tickets.list.handler(async ({ context, input }) => {
        const board = await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        const q = input.q?.trim();
        const where: Prisma.TicketWhereInput = {
          spaceId: context.actor.spaceId,
          boardId: board.id,
          ...(input.status ? { status: input.status } : {}),
          ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
          ...(q
            ? {
                OR: [
                  { title: { contains: q, mode: "insensitive" } },
                  { description: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
        };
        const rows = await deps.prisma.ticket.findMany({
          where,
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        });
        return { tickets: rows.map((row) => toTicketDto(row, board.ticketPrefix)) };
      }),
      get: boardEnabled.tickets.get.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const row = await findTicket(deps.prisma, context.actor.spaceId, board, input);
        if (!row) {
          if (input.ref && !parseTicketRef(input.ref, board.ticketPrefix)) {
            throw new ORPCError("BAD_REQUEST", { message: "Invalid ticket reference." });
          }
          throw new IsolationError();
        }
        return toTicketDto(row, board.ticketPrefix);
      }),
      create: boardEnabled.tickets.create.handler(async ({ context, input }) => {
        await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        await repos.getBot(context.actor, input.assigneeBotId);
        const result = await createTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ownerBotId: input.assigneeBotId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      update: boardEnabled.tickets.update.handler(async ({ context, input }) => {
        if (input.assigneeBotId) await repos.getBot(context.actor, input.assigneeBotId);
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ownerBotId: input.assigneeBotId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      move: boardEnabled.tickets.move.handler(async ({ context, input }) => {
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      comment: boardEnabled.tickets.comment.handler(async ({ context, input }) => {
        const result = await commentTicket(ticketDeps, {
          id: input.ticketId,
          body: input.body,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.comment;
      }),
      comments: boardEnabled.tickets.comments.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await deps.prisma.ticket.findFirst({
          where: { id: input.ticketId, spaceId: context.actor.spaceId, boardId: board.id },
        });
        if (!ticket) throw new IsolationError();
        const rows = await listTicketComments(deps.prisma, context.actor.spaceId, ticket.id);
        return rows.map(toTicketCommentDto);
      }),
    },
  };
}
