import { lstat, realpath, rm, unlink } from "node:fs/promises";
import path from "node:path";
import type {
  AdapterContext,
  AgentHomeStore,
  ArtifactStore,
  JobPublisher,
  SandboxProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { routineJobKey, runContinueJob, runJobKey } from "@rakazo/adapter-kit";
import type { Actor, Bot, ComputerMode } from "@rakazo/contracts";
import { GROUP_MEMBER_MIN, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  authorizeBotCollaboration,
  BotCollaborationDisabledError,
  BotCollaborationSourceInactiveError,
  cancelRunsInTransaction,
  collaborationRunFields,
  computerScopeKey,
  createRepos,
  createThreadMessageInTransaction,
  deletePageShareSecrets,
  expireComputerExecutionLeases,
  lockBotCreationIntro,
  lockDedicatedComputer,
  lockTeamBotManager,
  memberTeamKey,
  pauseGroupRoutines,
  prepareMemberChatsForBotDeletion,
  retireMemberChatsForAccountDeletion,
  runAsSystemInTransaction,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  isSandboxUnsafeStop,
  requestClaimedComputerStop,
  saveComputerBeforeStop,
  stoppedComputerControl,
} from "./computer-power.js";
import { BrowserStoppedReleaseError } from "./computer-screens.js";
import { toComputerRef } from "./computer-support.js";
import {
  isTeamBotFolderName,
  removeComputerWorkspaceDirectories,
  teamBrowserProfileName,
  withCleanupDeadline,
} from "./computer-workspace.js";
import { LocalAgentHomeStore, resolveAgentHomePath } from "./home.js";
import {
  enabledOpenAiCompatibleModelIds,
  findConnectedModelCredential,
  isCatalogModelChoice,
  loadStoredModelSecret,
} from "./model-selection.js";
import { parseModelSecret } from "./pi-oauth.js";
import { removePiBotSessions } from "./pi-session.js";

export function confirmSpawnedBotName(confirmName: string, botName: string) {
  if (confirmName !== botName) {
    return {
      ok: false as const,
      error: "confirm_name must exactly match the bot's name. Refusing to archive.",
    };
  }
  return { ok: true as const };
}

export async function spawnBot(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    secretStore?: Pick<SecretStore, "load">;
    events?: { notify(threadId: string, seq: number): Promise<void> };
  },
  input: {
    spawnedBy: {
      id: string;
      name: string;
      spaceId: string;
      userId: string;
    };
    runId: string;
    spawnKey: string;
    name: string;
    title?: string;
    instructions?: string;
    prompt?: string;
    computerMode?: ComputerMode;
  },
) {
  const name = input.name.trim();
  if (!name) return { error: "Bot name is required." };
  const prompt = (input.prompt ?? "").trim();
  if (prompt) {
    // Avoid creating a child when assignment is already known to be disabled.
    // The delivery transaction still authorizes again after creation commits.
    const policy = await deps.prisma.space.findUnique({
      where: { id: input.spawnedBy.spaceId },
      select: { allowBotCollaboration: true, deletingAt: true },
    });
    if (!policy?.allowBotCollaboration || policy.deletingAt)
      return { error: "policy_disabled" } as const;
  }

  const actor: Actor = {
    userId: input.spawnedBy.userId,
    spaceId: input.spawnedBy.spaceId,
    email: "",
    isDeploymentOwner: false,
  };
  let duplicate = false;
  let created: Pick<Bot, "id" | "name" | "title"> & { threadId: string };
  try {
    const parent = await deps.prisma.bot.findFirst({
      where: { id: input.spawnedBy.id, userId: actor.userId, spaceId: actor.spaceId },
      select: {
        modelProvider: true,
        modelId: true,
        modelCredentialId: true,
        disabledBuiltinTools: true,
      },
    });
    if (!parent) throw new Error("Parent bot is unavailable");
    if (prompt && parent.disabledBuiltinTools.includes("spawn_bot"))
      return { error: "policy_disabled" } as const;
    const inherited =
      parent.modelProvider && parent.modelId
        ? await findConnectedModelCredential(
            deps.prisma,
            actor,
            parent.modelProvider,
            parent.modelId,
            parent.modelCredentialId ?? null,
          )
        : null;
    if (parent.modelProvider && parent.modelId && !inherited)
      throw new Error("Model connection is unavailable");
    const prepared =
      inherited && deps.secretStore
        ? await loadStoredModelSecret(
            deps.prisma,
            deps.secretStore,
            actor.userId,
            inherited.secretId,
          )
        : null;
    if (inherited && prepared?.status !== "loaded")
      throw new Error("Model connection is unavailable");
    created = await createRepos(deps.prisma).createBot(actor, {
      name,
      title: (input.title ?? "").trim(),
      description: "",
      instructions: (input.instructions ?? "").trim(),
      notifyOnFinish: true,
      parentBotId: input.spawnedBy.id,
      spawnKey: input.spawnKey,
      computerMode: input.computerMode,
      validateModel: async (tx, binding) => {
        if (
          !inherited ||
          prepared?.status !== "loaded" ||
          binding.modelProvider !== parent.modelProvider ||
          binding.modelId !== parent.modelId ||
          binding.modelCredentialId !== inherited.id
        ) {
          throw new Error("The parent model connection changed. Try creating the bot again.");
        }
        const current = await findConnectedModelCredential(
          tx,
          actor,
          binding.modelProvider,
          binding.modelId,
          binding.modelCredentialId,
        );
        const secret = current
          ? await tx.secret.findFirst({
              where: { id: current.secretId, userId: actor.userId, spaceId: null },
              select: { ciphertext: true },
            })
          : null;
        if (
          !current ||
          current.secretId !== inherited.secretId ||
          current.connectionRevision !== inherited.connectionRevision ||
          secret?.ciphertext !== prepared.ciphertext
        ) {
          throw new Error("The parent model connection changed. Try creating the bot again.");
        }
        const parsed = parseModelSecret(prepared.plaintext);
        if (binding.modelProvider === OPENAI_COMPATIBLE_PROVIDER_ID) {
          if (
            parsed.kind !== "openai_compatible" ||
            !enabledOpenAiCompatibleModelIds(parsed, current.defaultModel).includes(binding.modelId)
          ) {
            throw new Error("That model is not enabled for the parent connection.");
          }
        } else if (
          !isCatalogModelChoice(binding.modelProvider, binding.modelId) &&
          current.defaultModel !== binding.modelId
        ) {
          throw new Error("Unknown model for the parent connection.");
        }
      },
      initialMessage: {
        role: "system",
        blocks: [{ kind: "meta", text: `Created by ${input.spawnedBy.name}` }],
        runId: input.runId,
      },
    });
  } catch (error) {
    const existing = await deps.prisma.bot.findUnique({
      where: {
        spaceId_spawnKey: {
          spaceId: input.spawnedBy.spaceId,
          spawnKey: input.spawnKey,
        },
      },
      include: { thread: true },
    });
    if (!existing) throw error;
    if (!existing.thread) throw new Error(`Spawned bot ${existing.id} is missing its thread`);
    duplicate = true;
    created = {
      id: existing.id,
      name: existing.name,
      title: existing.title,
      threadId: existing.thread.id,
    };
  }

  if (prompt) {
    let delivery: Awaited<ReturnType<typeof ensureSpawnRun>>;
    try {
      delivery = await ensureSpawnRun(deps.prisma, {
        spaceId: input.spawnedBy.spaceId,
        userId: input.spawnedBy.userId,
        botId: created.id,
        threadId: created.threadId,
        sourceRunId: input.runId,
        sourceBotId: input.spawnedBy.id,
        spawnKey: input.spawnKey,
        prompt,
        name: created.name,
        title: created.title,
      });
    } catch (error) {
      if (error instanceof BotCollaborationDisabledError)
        return { error: "policy_disabled" } as const;
      if (error instanceof BotCollaborationSourceInactiveError)
        return { error: error.message } as const;
      throw error;
    }
    if ("notice" in delivery && delivery.notice) {
      await deps.events
        ?.notify(delivery.notice.threadId, delivery.notice.seq)
        .catch((error) => getLogger().error("spawned bot delivery notification", error));
    }
    await deps.jobs
      .enqueue(runContinueJob(delivery.run.id))
      .catch((error) => getLogger().error("spawned bot enqueue", error));
  }

  return {
    ok: true as const,
    ...(duplicate ? { duplicate: true as const } : {}),
    botId: created.id,
    name: created.name,
    title: created.title,
    threadId: created.threadId,
  };
}

async function ensureSpawnRun(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    sourceRunId: string;
    sourceBotId: string;
    spawnKey: string;
    prompt: string;
    name: string;
    title: string;
  },
) {
  const clientNonce = `spawn:${input.spawnKey}`;
  const where = {
    spaceId_clientNonce: {
      spaceId: input.spaceId,
      clientNonce,
    },
  } as const;
  const existing = await prisma.run.findUnique({ where });
  const validateReceipt = (run: NonNullable<typeof existing>) => {
    if (
      run.collaborationStatus === "policy_disabled" ||
      run.spaceId !== input.spaceId ||
      run.userId !== input.userId ||
      run.botId !== input.botId ||
      run.threadId !== input.threadId ||
      run.origin !== "child_prompt" ||
      run.parentRunId !== input.sourceRunId ||
      run.collaborationSourceSpaceId !== input.spaceId ||
      run.collaborationSourceBotId !== input.sourceBotId
    )
      throw new BotCollaborationDisabledError();
    return run;
  };
  if (existing) return { run: validateReceipt(existing) };

  try {
    return await prisma.$transaction(async (tx) => {
      const source = await tx.run.findFirst({
        where: {
          id: input.sourceRunId,
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.sourceBotId,
        },
        select: { threadId: true },
      });
      if (!source) throw new BotCollaborationDisabledError();
      const policy = await authorizeBotCollaboration(tx, {
        sourceRunId: input.sourceRunId,
        sourceSpaceId: input.spaceId,
        sourceThreadId: source.threadId,
        sourceBotId: input.sourceBotId,
        sourceUserId: input.userId,
        targetSpaceId: input.spaceId,
        targetThreadId: input.threadId,
        targetBotId: input.botId,
        targetUserId: input.userId,
        toolName: "spawn_bot",
      });
      const recorded = await tx.run.findUnique({ where });
      if (recorded) return { run: validateReceipt(recorded) };
      for (const threadId of [...new Set([source.threadId, input.threadId])].sort()) {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
      }
      const block = {
        kind: "child_bot" as const,
        botId: input.botId,
        name: input.name,
        title: input.title,
        status: "created" as const,
        deliveryStatus: "waiting_peer" as const,
      };
      const outbound = await createThreadMessageInTransaction(tx, {
        threadId: source.threadId,
        role: "bot",
        botId: input.sourceBotId,
        runId: input.sourceRunId,
        blocks: [block],
        clientNonce: `spawn-card:${input.spawnKey}`,
      });
      const message = await createThreadMessageInTransaction(tx, {
        threadId: input.threadId,
        role: "user",
        blocks: [{ kind: "text", text: input.prompt }],
        runId: input.sourceRunId,
      });
      const task = await tx.task.create({
        data: {
          spaceId: input.spaceId,
          botId: input.botId,
          threadId: input.threadId,
          userId: input.userId,
          prompt: input.prompt,
          status: "queued",
        },
      });
      const run = await tx.run.create({
        data: {
          spaceId: input.spaceId,
          botId: input.botId,
          threadId: input.threadId,
          taskId: task.id,
          userId: input.userId,
          status: "queued",
          trigger: "spawn",
          clientNonce,
          sourceMessageId: message.id,
          ...collaborationRunFields({
            origin: "child_prompt",
            sourceRunId: input.sourceRunId,
            sourceSpaceId: input.spaceId,
            sourceBotId: input.sourceBotId,
            sourceRevision: policy.sourceRevision,
            targetRevision: policy.targetRevision,
            outboundMessageId: outbound.id,
          }),
        },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: source.threadId,
        botId: input.sourceBotId,
        runId: input.sourceRunId,
        type: "thread.message.created",
        payload: { messageId: outbound.id, messageSeq: outbound.seq, role: "bot", blocks: [block] },
      });
      return { run, notice: { threadId: event.threadId, seq: event.seq } };
    });
  } catch (error) {
    if (error instanceof BotCollaborationDisabledError) throw error;
    const winner = await prisma.run.findUnique({ where });
    if (winner) return { run: validateReceipt(winner) };
    throw error;
  }
}

type BotLifecycleDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  dataDir?: string;
  artifacts?: ArtifactStore;
};

type LifecycleBot = {
  id: string;
  spaceId: string;
  name: string;
  userId?: string;
  archivedAt: Date | null;
  computerId?: string | null;
  webhookSecretId?: string | null;
};

export async function archiveSpawnedBot(
  deps: BotLifecycleDeps,
  input: {
    spawnedByBotId: string;
    userId: string;
    spaceId: string;
    confirmName: string;
    botId?: string;
  },
  context: AdapterContext,
) {
  const confirmName = input.confirmName.trim();
  if (!confirmName) {
    return { error: "confirm_name is required. Refusing to archive." };
  }

  const spawned = await deps.prisma.bot.findMany({
    where: {
      parentBotId: input.spawnedByBotId,
      userId: input.userId,
      spaceId: input.spaceId,
    },
  });
  const matches = input.botId
    ? spawned.filter((bot) => bot.id === input.botId)
    : spawned.filter((bot) => bot.name === confirmName);

  if (input.botId && matches.length === 0) {
    return { error: "That bot was not created by this bot. Refusing to archive." };
  }
  if (!input.botId && matches.length === 0) {
    return { error: `This bot did not create a bot named "${confirmName}". Refusing to archive.` };
  }
  if (!input.botId && matches.length > 1) {
    return {
      error: `More than one bot is named "${confirmName}". Pass bot_id as well as confirm_name.`,
    };
  }

  const target = matches[0]!;
  const confirmed = confirmSpawnedBotName(confirmName, target.name);
  if (!confirmed.ok) return confirmed;
  if (target.id === input.spawnedByBotId) {
    return { error: "A bot cannot archive itself with archive_bot." };
  }

  const archiveOutcome = await archiveBot(deps, target, context);
  return { ok: true as const, botId: target.id, name: target.name, archiveOutcome };
}

export async function archiveBot(
  deps: BotLifecycleDeps,
  bot: LifecycleBot & { teamMaintainerId: string | null },
  context: AdapterContext,
) {
  const dedicated = await deps.prisma.computer.findUnique({
    where: { scopeKey: computerScopeKey("dedicated", bot.spaceId, bot.id) },
  });
  const archive = await deps.prisma.$transaction(async (tx) => {
    // Creation-intent intros take this same transaction mutex. Avoid holding
    // a Bot row ahead of existing Computer/Run writers' locks.
    await lockBotCreationIntro(tx, bot.id);
    if (bot.teamMaintainerId) await lockTeamBotManager(tx, context, bot.id);
    const activeRuns = await tx.run.findMany({
      where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true, taskId: true },
    });
    const now = new Date();
    const cancelledRuns = await cancelRunsInTransaction(tx, activeRuns, now);
    await expireComputerExecutionLeases(tx, { botId: bot.id });
    // An execution lease can outlive a member's access. Do not erase a pending
    // provider revocation or another bot's control on the same computer.
    await tx.computer.updateMany({
      where: { executionBotId: bot.id },
      data: { executionRunId: null, executionBotId: null, executionLeaseExpiresAt: null },
    });
    await tx.computer.updateMany({
      // Archiving revokes member grants below. Their desktops need the original
      // lease until the provider confirms release, even across a retry.
      where: { controlBotId: bot.id, scope: { not: "member" } },
      data: stoppedComputerControl,
    });
    if (dedicated) {
      await tx.computer.updateMany({
        where: {
          id: dedicated.id,
          state: { in: ["stopped", "suspended", "error"] },
          stopRequestedAt: null,
          NOT: { state: "error", restorePending: true },
        },
        data: { state: "stopped" },
      });
    }
    const archived = await tx.bot.updateMany({
      where: { id: bot.id, archivedAt: null },
      data: { archivedAt: now, pinned: false },
    });
    let outcome: "archived" | "already_archived" | "restored" = "archived";
    if (archived.count === 0) {
      outcome = "already_archived";
      // A concurrent restore can make the Bot active before this repeated archive unpins it.
      const stillArchived = await tx.bot.updateMany({
        where: { id: bot.id, archivedAt: { not: null } },
        data: { pinned: false },
      });
      if (stillArchived.count === 0) {
        await tx.bot.findUniqueOrThrow({ where: { id: bot.id }, select: { id: true } });
        outcome = "restored";
      }
    }
    // Archiving has now revoked the grants used to create private routines.
    // The parent bot cannot see those routines. Only return IDs for queue cancellation.
    const activeRoutines =
      outcome === "restored"
        ? []
        : await runAsSystemInTransaction(tx, "pause all routines of the archived bot", async () => {
            const where = { spaceId: bot.spaceId, botId: bot.id };
            const active = await tx.routine.findMany({
              where: { ...where, active: true },
              select: { id: true },
            });
            await tx.routine.updateMany({
              where,
              data: { active: false, nextRunAt: null, latestRunId: null, autoCompletedRunId: null },
            });
            return active;
          });
    // Restore and re-archive both advance this generation, even in the same millisecond.
    const archivedBot =
      dedicated && outcome !== "restored"
        ? await tx.bot.findUniqueOrThrow({
            where: { id: bot.id },
            select: { screenGeneration: true },
          })
        : null;
    return {
      activeRuns: cancelledRuns,
      activeRoutines,
      outcome,
      archiveGeneration: archivedBot?.screenGeneration,
    };
  });
  const { activeRuns, activeRoutines, outcome, archiveGeneration } = archive;
  await Promise.allSettled([
    ...activeRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
    ...activeRoutines.map((routine) => deps.jobs.cancel(routineJobKey(routine.id))),
  ]);
  if (outcome === "restored") return outcome;
  await releaseTeamComputerScreen(deps, bot, dedicated?.id, context);
  const currentDedicated = dedicated
    ? await deps.prisma.computer.findUnique({ where: { id: dedicated.id } })
    : null;
  if (
    archiveGeneration !== undefined &&
    currentDedicated?.providerRef &&
    (currentDedicated.state === "running" ||
      (currentDedicated.state === "error" && currentDedicated.restorePending))
  ) {
    const ref = toComputerRef(currentDedicated);
    const childContext = {
      ...context,
      botId: bot.id,
      runId: undefined,
      screenLeaseId: undefined,
    };
    const observed = {
      id: currentDedicated.id,
      state: currentDedicated.state,
      providerRef: currentDedicated.providerRef,
      kind: currentDedicated.kind,
      screenGeneration: currentDedicated.screenGeneration,
      updatedAt: currentDedicated.updatedAt,
      maintenanceId: null,
      stopRequestedAt: null,
    };
    const claim = {
      ...observed,
      state: "suspending",
      screenGeneration: observed.screenGeneration + 1,
      updatedAt: new Date(Math.max(Date.now(), observed.updatedAt.getTime() + 1)),
    };
    const claimed = await deps.prisma.$transaction(async (tx) => {
      await lockDedicatedComputer(tx, observed.id);
      const archived = await tx.bot.findUnique({
        where: { id: bot.id, archivedAt: { not: null }, screenGeneration: archiveGeneration },
        select: { id: true },
      });
      if (!archived) return false;
      const updated = await tx.computer.updateMany({
        where: observed,
        data: { state: claim.state, updatedAt: claim.updatedAt },
      });
      return updated.count === 1;
    });
    if (!claimed) return outcome;
    let requested = false;
    try {
      const evidence = await saveComputerBeforeStop(
        deps,
        currentDedicated,
        ref,
        childContext,
        claim,
      );
      let stopped = evidence === "stopped" || evidence === "gone" ? evidence : undefined;
      if (!stopped) {
        stopped = (await requestClaimedComputerStop(deps, claim, ref, childContext)).outcome;
        requested = true;
      }
      await deps.prisma.computer.updateMany({
        where: { ...claim, stopRequestedAt: requested ? { not: null } : null },
        data: {
          state: evidence === "damaged" && stopped !== "gone" ? "needs_recovery" : "stopped",
          stopRequestedAt: null,
          ...(evidence === "damaged" || stopped === "gone" ? { restorePending: true } : {}),
          ...(stopped === "gone" ? { providerRef: null } : {}),
          ...stoppedComputerControl,
        },
      });
    } catch (error) {
      const uncertain = requested || isSandboxUnsafeStop(error);
      await deps.prisma.computer.updateMany({
        where: { ...claim, stopRequestedAt: uncertain ? { not: null } : null },
        data: uncertain
          ? { state: "quarantined", stopRequestedAt: null, ...stoppedComputerControl }
          : { state: observed.state },
      });
      throw error;
    }
  }
  return outcome;
}

export async function destroyBot(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  context: AdapterContext,
  options: { deleteMemories: boolean; erasingAccount?: boolean },
) {
  if (!options.erasingAccount) await prepareMemberChatsForBotDeletion(deps.prisma, context, bot.id);
  const [dedicated, activeRuns, routines] = await Promise.all([
    deps.prisma.computer.findUnique({
      where: { scopeKey: computerScopeKey("dedicated", bot.spaceId, bot.id) },
    }),
    deps.prisma.run.findMany({
      // The withdrawal trigger cancels teammates' work when the deletion commits.
      where: { botId: bot.id, memberGrant: null, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select: { id: true, taskId: true },
    }),
    deps.prisma.routine.findMany({ where: { botId: bot.id }, select: { id: true } }),
  ]);
  await deps.prisma.$transaction((tx) => cancelRunsInTransaction(tx, activeRuns, new Date()));
  await Promise.allSettled([
    ...activeRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
    ...routines.map((routine) => deps.jobs.cancel(routineJobKey(routine.id))),
  ]);
  const sharedComputer = await releaseTeamComputerScreen(deps, bot, dedicated?.id, context, {
    cancelRunWork: true,
  });
  if (dedicated?.providerRef) {
    await deps.sandbox.destroy(toComputerRef(dedicated), context).catch(() => undefined);
  }
  // Keep the bot deletion transaction from committing if raw transcript cleanup fails.
  await removePiBotSessions(deps.dataDir, bot.userId, bot.id);
  const deletion = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      await lockBotCreationIntro(tx, bot.id);
      if (options.erasingAccount)
        await runAsSystemInTransaction(
          tx,
          "retain teammates' private chats during account erasure",
          () => retireMemberChatsForAccountDeletion(tx, context, bot.id),
        );
      const locked = await tx.$queryRaw<Array<{ id: string; webhookSecretId: string | null }>>`
        SELECT id, "webhookSecretId"
        FROM bots
        WHERE id = ${bot.id} AND "spaceId" = ${bot.spaceId}
        FOR UPDATE
      `;
      const webhookSecretId = locked[0]?.webhookSecretId ?? bot.webhookSecretId ?? null;
      const botArtifacts = await tx.artifact.findMany({
        where: { botId: bot.id, groupId: null, spaceId: bot.spaceId },
        select: { storageKey: true },
      });
      await tx.artifact.deleteMany({
        where: { botId: bot.id, groupId: null, spaceId: bot.spaceId },
      });
      // Personal Pages outlive the bot in private storage. Only their links are retired.
      if (locked.length) {
        await runAsSystemInTransaction(tx, "revoke Page links for a deleted bot", () =>
          deletePageShareSecrets(tx, { botId: bot.id, groupId: null, spaceId: bot.spaceId }),
        );
      }
      const groupCleanup = await detachBotFromGroups(tx, bot.id, bot.spaceId);
      await tx.computerExecutionLease.deleteMany({ where: { botId: bot.id } });
      await tx.computer.updateMany({
        where: {
          ...(dedicated ? { id: { not: dedicated.id } } : {}),
          OR: [{ controlBotId: bot.id }, { executionBotId: bot.id }],
        },
        data: releasedComputerLease(),
      });
      if (!options.deleteMemories) {
        const directory = archivedMemoryDirectory(bot.name, bot.id);
        await tx.$executeRaw`
          UPDATE "memory_documents"
          SET "botId" = NULL,
              "scope" = 'user',
              "path" = ${directory} || '/' || "path",
              "updatedAt" = CURRENT_TIMESTAMP
          WHERE "botId" = ${bot.id}
        `;
      }
      // A moved bot can still have files on the original Team Computer. Both computers
      // check the deletion marker before publishing a checkpoint.
      await tx.$queryRaw`
        SELECT id FROM computers
        WHERE "spaceId" = ${bot.spaceId} AND scope = 'team'
          AND ("userId" = ${bot.userId ?? context.userId} OR "scopeKey" = ${computerScopeKey("team", bot.spaceId)})
        ORDER BY id FOR UPDATE
      `;
      await tx.botDeletion.create({
        data: {
          id: bot.id,
          spaceId: bot.spaceId,
          name: bot.name,
          deletedByUserId: context.userId,
          memoriesPreserved: !options.deleteMemories,
        },
      });
      await tx.bot.delete({ where: { id: bot.id } });
      if (webhookSecretId) {
        await tx.secret.deleteMany({
          where: { id: webhookSecretId, kind: "webhook", spaceId: bot.spaceId },
        });
      }
      if (dedicated) await tx.computer.delete({ where: { id: dedicated.id } });
      return {
        artifactKeys: [
          ...botArtifacts.map((artifact) => artifact.storageKey),
          ...groupCleanup.artifactKeys,
        ],
        cancelledGroupRuns: groupCleanup.cancelledRuns,
      };
    }),
  );
  await Promise.allSettled(
    deletion.cancelledGroupRuns.map((run) => deps.jobs.cancel(runJobKey(run.id))),
  );
  const stoppedGroupBots = [
    ...new Map(
      deletion.cancelledGroupRuns.map((run) => [
        run.botId,
        { id: run.botId, computer: run.computer },
      ]),
    ).values(),
  ];
  await Promise.all(
    stoppedGroupBots.map(async (stoppedBot) => {
      if (!stoppedBot.computer?.providerRef) return;
      await deps.sandbox
        .releaseScreen?.(toComputerRef(stoppedBot.computer), {
          ...context,
          operationId: `destroy-group-run:${stoppedBot.id}`,
          botId: stoppedBot.id,
        })
        .catch(() => undefined);
    }),
  );
  if (dedicated) {
    if (deps.home instanceof LocalAgentHomeStore) {
      await deps.home.removeHome(dedicated.homeKey).catch(() => undefined);
    } else {
      await rm(resolveAgentHomePath(deps.home, dedicated.homeKey, deps.dataDir ?? "./data"), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
  }
  await removeTeamBrowserProfile(deps, bot.id, sharedComputer, context);
  await removeTeamBotWorkspace(deps, bot, context).catch((error) => {
    getLogger().error("team bot folder cleanup", error);
  });
  const artifactStore = deps.artifacts;
  if (artifactStore) {
    await removeStoredArtifacts(artifactStore, deletion.artifactKeys, context);
  }
}

async function detachBotFromGroups(tx: Prisma.TransactionClient, botId: string, spaceId: string) {
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT groups.id
    FROM chat_groups AS groups
    INNER JOIN chat_group_members AS members ON members."groupId" = groups.id
    WHERE members."botId" = ${botId} AND groups."spaceId" = ${spaceId}
    ORDER BY groups.id
    FOR UPDATE OF groups
  `;
  const affectedGroups = await tx.chatGroup.findMany({
    where: { spaceId, members: { some: { botId } } },
    include: {
      members: {
        select: { botId: true, bot: { select: { archivedAt: true } } },
      },
      thread: { select: { id: true } },
    },
  });
  const dissolvedGroupIds: string[] = [];
  for (const group of affectedGroups) {
    const activeMembersAfterDeletion = group.members.filter(
      (member) => member.botId !== botId && member.bot.archivedAt === null,
    ).length;
    if (activeMembersAfterDeletion < GROUP_MEMBER_MIN) {
      dissolvedGroupIds.push(group.id);
    }
  }
  const dissolvedGroupIdSet = new Set(dissolvedGroupIds);
  for (const group of affectedGroups) {
    if (dissolvedGroupIdSet.has(group.id) && group.thread) {
      await pauseGroupRoutines(tx, group, group.thread.id);
    }
  }
  const dissolvedThreadIds = affectedGroups
    .filter((group) => dissolvedGroupIdSet.has(group.id))
    .flatMap((group) => (group.thread ? [group.thread.id] : []));
  const activeRuns = dissolvedThreadIds.length
    ? await tx.run.findMany({
        where: {
          threadId: { in: dissolvedThreadIds },
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        select: {
          id: true,
          taskId: true,
          botId: true,
          bot: {
            select: {
              computer: { select: { homeKey: true, kind: true, providerRef: true } },
            },
          },
        },
      })
    : [];
  if (activeRuns.length) {
    const now = new Date();
    const runIds = activeRuns.map((run) => run.id);
    await cancelRunsInTransaction(tx, activeRuns, now);
    await expireComputerExecutionLeases(tx, { runId: { in: runIds } });
    await tx.computer.updateMany({
      where: { executionRunId: { in: runIds } },
      data: {
        executionRunId: null,
        executionBotId: null,
        executionLeaseExpiresAt: null,
      },
    });
  }
  if (affectedGroups.length) {
    await tx.chatGroupMember.deleteMany({ where: { botId, group: { spaceId } } });
  }
  const groupArtifacts = dissolvedGroupIds.length
    ? await tx.artifact.findMany({
        where: { groupId: { in: dissolvedGroupIds } },
        select: { storageKey: true },
      })
    : [];
  if (dissolvedGroupIds.length) {
    await runAsSystemInTransaction(tx, "revoke Page links for dissolved groups", () =>
      deletePageShareSecrets(tx, { groupId: { in: dissolvedGroupIds }, spaceId }),
    );
    await tx.chatGroup.deleteMany({ where: { id: { in: dissolvedGroupIds } } });
  }
  return {
    artifactKeys: groupArtifacts.map((artifact) => artifact.storageKey),
    cancelledRuns: activeRuns.map((run) => ({
      id: run.id,
      botId: run.botId,
      computer: run.bot.computer,
    })),
  };
}

async function removeStoredArtifacts(
  artifacts: ArtifactStore | undefined,
  storageKeys: string[],
  context: AdapterContext,
) {
  if (!artifacts) return;
  const results = await Promise.allSettled(
    [...new Set(storageKeys)].map((storageKey) => artifacts.remove(storageKey, context)),
  );
  for (const result of results) {
    if (result.status === "rejected") getLogger().error("group artifact cleanup", result.reason);
  }
}

function archivedMemoryDirectory(name: string, botId: string) {
  const safeName = name.replace(/[\\/]/g, "-").trim() || "Bot";
  return `Archived bots/${safeName} (${botId})`;
}

function releasedComputerLease() {
  return {
    controlHolder: "none" as const,
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
    controlRunId: null,
    executionRunId: null,
    executionBotId: null,
    executionLeaseExpiresAt: null,
  };
}

async function releaseTeamComputerScreen(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  dedicatedId: string | undefined,
  context: AdapterContext,
  options?: { cancelRunWork?: boolean },
) {
  const computer = await sharedTeamComputer(deps, bot, dedicatedId);
  if (!computer?.providerRef) return computer;
  // archive_bot runs inside the parent bot, and hard delete can omit botId.
  // Release this bot's screen; the caller's lease must not veto or redirect it.
  // Profile removal waits on the browser stop. A timed-out or failed stop can
  // return while Chromium is still exiting, and that process would recreate
  // the profile. A stop that succeeds and then fails while reacquiring the
  // screen lock or clearing the slot still removes the profile.
  try {
    await deps.sandbox.releaseScreen?.(toComputerRef(computer), {
      ...context,
      botId: bot.id,
      screenLeaseId: undefined,
      ...(options?.cancelRunWork ? { cancelRunWork: true } : {}),
    });
  } catch (error) {
    getLogger().error("team screen release", error);
    if (error instanceof BrowserStoppedReleaseError) return computer;
    return null;
  }
  return computer;
}

async function sharedTeamComputer(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  dedicatedId: string | undefined,
) {
  if (!bot.computerId || bot.computerId === dedicatedId) return null;
  const computer = await deps.prisma.computer.findUnique({ where: { id: bot.computerId } });
  if (computer?.scope !== "team") return null;
  return computer;
}

const REMOTE_TEAM_SANDBOX_KINDS = new Set(["e2b", "daytona", "box", "createos"]);
// The bot is already deleted; whatever this misses is removed when the computer next boots.
const LIVE_CLEANUP_BUDGET_MS = 10_000;

async function removeTeamBrowserProfile(
  deps: BotLifecycleDeps,
  botId: string,
  computer: {
    id: string;
    scope: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    state: string;
  } | null,
  context: AdapterContext,
) {
  if (computer?.scope !== "team") return;
  const name = teamBrowserProfileName(botId);
  if (!name) return;
  const profileContext = { ...context, botId, screenLeaseId: undefined };
  // Only a running computer is cleaned now, since connecting can start a stopped one; others
  // drop the profile on their next boot. Only a remote provider's stored copy is deleted on
  // the server. See removeTeamBotWorkspace.
  if (computer.providerRef && deps.sandbox.releaseScreen && computer.state === "running") {
    await withCleanupDeadline(profileContext, LIVE_CLEANUP_BUDGET_MS, (cleanupContext) =>
      removeComputerWorkspaceDirectories(
        deps.sandbox,
        toComputerRef(computer),
        ".browser-profiles",
        [name],
        cleanupContext,
      ),
    ).catch((error) => {
      getLogger().error("team browser profile cleanup", error);
    });
  }
  if (!REMOTE_TEAM_SANDBOX_KINDS.has(computer.kind)) return;
  await removeStoredTeamDirectory(deps, computer, ".browser-profiles", name).catch((error) => {
    getLogger().error("team browser profile cleanup", error);
  });
}

/** A Team Computer that is not running removes the folder when it next boots. */
async function removeTeamBotWorkspace(
  deps: BotLifecycleDeps,
  bot: LifecycleBot,
  context: AdapterContext,
) {
  if (!isTeamBotFolderName(bot.id)) return;
  // Only clean the bot owner's Team Computer directly. Other owners' computers
  // apply the Space deletion marker on their own next boot or checkpoint.
  const userId = bot.userId ?? context.userId;
  const computer =
    (await deps.prisma.computer.findUnique({
      where: { scopeKey: computerScopeKey("team", bot.spaceId), userId },
    })) ??
    (await deps.prisma.computer.findUnique({
      where: { scopeKey: memberTeamKey(bot.spaceId, userId), userId },
    }));
  if (!computer) return;
  // Remote providers keep a stored copy that only the server writes, and replacement computers
  // restore from it. Any other home may be mounted by a running computer, where a bot could
  // swap bots/ for a symlink between the checks and rm, so it is only cleaned inside the computer.
  if (REMOTE_TEAM_SANDBOX_KINDS.has(computer.kind)) {
    await removeStoredTeamDirectory(deps, computer, "bots", bot.id).catch((error) => {
      getLogger().error("team bot folder cleanup", error);
    });
  }
  if (computer.state !== "running" || !computer.providerRef) return;
  const folderContext = { ...context, botId: bot.id, screenLeaseId: undefined };
  await withCleanupDeadline(folderContext, LIVE_CLEANUP_BUDGET_MS, (cleanupContext) =>
    removeComputerWorkspaceDirectories(
      deps.sandbox,
      toComputerRef(computer),
      "bots",
      [bot.id],
      cleanupContext,
    ),
  ).catch((error) => {
    getLogger().error("team bot folder cleanup", error);
  });
}

async function removeStoredTeamDirectory(
  deps: BotLifecycleDeps,
  computer: { id: string; homeKey: string },
  parent: ".browser-profiles" | "bots",
  name: string,
) {
  const { home, prisma } = deps;
  if (!(home instanceof LocalAgentHomeStore)) {
    const homeDir = resolveAgentHomePath(home, computer.homeKey, deps.dataDir ?? "./data");
    return removeContainedDirectory(homeDir, parent, name);
  }
  await home.withHomeLock(computer.homeKey, () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computer.id} FOR UPDATE`;
        const record = await tx.computer.findFirst({
          where: { id: computer.id, homeKey: computer.homeKey, scope: "team" },
          select: { homeRevision: true, kind: true },
        });
        if (!record || !REMOTE_TEAM_SANDBOX_KINDS.has(record.kind)) return;
        await home.reconcileCheckpoint(computer.homeKey, record.homeRevision);
        await removeContainedDirectory(home.pathFor(computer.homeKey), parent, name, (directory) =>
          home.discardSavedDirectory(computer.homeKey, directory),
        );
      },
      { timeout: 20_000 },
    ),
  );
}

/** Delete one folder in the team home. A symlinked parent is refused; a final symlink is unlinked. */
async function removeContainedDirectory(
  root: string,
  parent: string,
  name: string,
  retire?: (directory: string) => Promise<void>,
) {
  const target = path.join(root, parent, name);
  const info = await lstat(target).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!info) return;
  const parentInfo = await lstat(path.dirname(target)).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!parentInfo || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error("folder escapes the team home");
  }
  if (info.isSymbolicLink()) {
    await unlink(target);
    return;
  }
  const resolvedRoot = await realpath(root);
  const resolvedTarget = await realpath(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    path.dirname(resolvedTarget) !== path.join(resolvedRoot, parent) ||
    path.basename(resolvedTarget) !== name ||
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error("folder escapes the team home");
  }
  if (retire) await retire(resolvedTarget);
  else await rm(resolvedTarget, { recursive: true, force: true });
}

function isMissing(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
