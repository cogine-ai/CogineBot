import { randomUUID } from "node:crypto";
import type {
  Actor,
  Bot,
  BotRole,
  BotSection,
  MessageBlock,
  RemovedBotSection,
  RestoreBotSectionNameInput,
  SpaceBot,
} from "@rakazo/contracts";
import {
  BOT_COLORS,
  BotSectionNameSchema,
  isBotCreationSpawnKey,
  RestoreBotSectionNameInput as RestoreBotSectionNameSchema,
  RestoreBotSectionInput as RestoreBotSectionSchema,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import type { ComputerMode } from "./computers.js";
import { ComputerLimitError, ensureComputerRecord, parseComputerMode } from "./computers.js";
import {
  chatAudience,
  chatRevision,
  sharingPending,
  teamDefinition,
  teamPermissions,
} from "./member-chats.js";
import { createThreadMessageInTransaction } from "./messages.js";
import { isInteractiveTransaction, runAsSystem, runAsSystemInTransaction } from "./row-security.js";
import { BotSectionNameConflictError, IsolationError } from "./scope.js";
import { lockSpaceForContentCreation } from "./spaces.js";
import {
  activeRunSelection,
  loadLatestBotRuns,
  loadThreadAttention,
  loadThreadPreviews,
} from "./thread-listing.js";
import { withTransactionRetry } from "./transaction-retry.js";

export type CreateBotRecordsInput = {
  audience?: "personal" | "everyone" | "selected";
  name: string;
  title: string;
  description: string;
  instructions: string;
  notifyOnFinish: boolean;
  color?: string;
  parentBotId?: string | null;
  computerMode?: ComputerMode;
  role?: BotRole;
  spawnKey?: string;
  memoryScope?: "isolated" | "shared" | null;
  modelProvider?: string | null;
  modelId?: string | null;
  modelCredentialId?: string | null;
  thinkingLevel?: string | null;
  useAllSkills?: boolean;
  selectedSkillIds?: string[];
  disabledBuiltinTools?: string[];
  validateModel?: (
    tx: Prisma.TransactionClient,
    binding: { modelProvider: string; modelId: string; modelCredentialId: string },
  ) => Promise<void>;
  initialMessage?: { role: "user" | "bot" | "system"; blocks: MessageBlock[]; runId?: string };
};

export async function botCreationComputerKind(prisma: Pick<PrismaClient, "deploymentSettings">) {
  const read = () =>
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { computerHost: true },
    });
  const reason = "read deployment computer host for bot creation";
  const settings = isInteractiveTransaction(prisma)
    ? await runAsSystemInTransaction(prisma, reason, read)
    : await runAsSystem(reason, read);
  const envKind = process.env.SANDBOX_PROVIDER?.trim() ?? "docker";
  if (envKind === "docker" && settings?.computerHost === "this-mac") return "desktop";
  return envKind || "none";
}

/** Create the ordinary bot records inside the caller's atomic content transaction. */
export async function createBotRecordsInTransaction(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: CreateBotRecordsInput,
  kind: string,
) {
  const modelProvider = input.modelProvider ?? null;
  const modelId = input.modelId ?? null;
  const modelCredentialId = input.modelCredentialId ?? null;
  const thinkingLevel = input.thinkingLevel ?? null;
  const disabledBuiltinTools = input.disabledBuiltinTools ?? [];
  let color = input.color;
  if (color === undefined) {
    const count = await tx.bot.count({ where: { spaceId: actor.spaceId, userId: actor.userId } });
    color = BOT_COLORS[count % BOT_COLORS.length] ?? BOT_COLORS[0];
  }
  await lockSpaceForContentCreation(tx, {
    spaceId: actor.spaceId,
    userId: actor.userId,
  });
  if (modelProvider && modelId) {
    if (!modelCredentialId) throw new IsolationError("Choose a model connection");
    const credential = await tx.userModelCredential.findFirst({
      where: { id: modelCredentialId, userId: actor.userId, provider: modelProvider },
      select: { id: true },
    });
    if (!credential) throw new IsolationError("Model connection not found");
    await input.validateModel?.(tx, { modelProvider, modelId, modelCredentialId });
  }
  const positions = await tx.bot.aggregate({
    where: { spaceId: actor.spaceId, userId: actor.userId },
    _max: { position: true },
  });
  const publishing = input.audience === "everyone" || input.audience === "selected";
  if (publishing && (await sharingPending(tx))) throw new IsolationError();
  const teamComputer = await ensureComputerRecord(tx, {
    mode: "team",
    spaceId: actor.spaceId,
    userId: actor.userId,
    kind,
  });
  const created = await tx.bot.create({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(publishing && {
        sharedChat: true,
        teamAccessKey: randomUUID(),
        teamMaintainerId: actor.userId,
        teamProfile: {
          name: input.name,
          title: input.title,
          description: input.description,
          instructions: input.instructions,
          role: input.role ?? "general",
          color,
        },
        teamSpaceRole: input.audience === "everyone" ? "editor" : "user",
      }),
      name: input.name,
      title: input.title,
      description: input.description,
      instructions: input.instructions,
      notifyOnFinish: input.notifyOnFinish,
      role: input.role ?? "general",
      color,
      position: (positions._max.position ?? -1) + 1,
      parentBotId: input.parentBotId ?? null,
      memoryScope: input.memoryScope,
      computerId: teamComputer.id,
      spawnKey: input.spawnKey,
      modelProvider,
      modelId,
      modelCredentialId,
      thinkingLevel,
      useAllSkills: input.useAllSkills,
      selectedSkillIds: input.selectedSkillIds,
      disabledBuiltinTools,
      autoSpeakInherited: true,
    },
  });
  const thread = await tx.thread.create({
    data: {
      spaceId: actor.spaceId,
      botId: created.id,
      userId: actor.userId,
    },
  });
  await tx.scratchpadItem.create({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: created.id,
      threadId: thread.id,
      title: "Standing duties",
      kind: "standing",
      status: "open",
      notes: "",
      planRequired: false,
      quietIfNothingNew: false,
    },
  });
  if (input.initialMessage) {
    await createThreadMessageInTransaction(tx, {
      threadId: thread.id,
      ...input.initialMessage,
    });
  }
  if (input.computerMode === "dedicated" || input.audience === "selected") {
    const dedicated = await ensureComputerRecord(tx, {
      mode: "dedicated",
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: created.id,
      kind,
    });
    await tx.bot.update({
      where: { id: created.id },
      data: {
        computerId: dedicated.id,
        ...(input.audience === "selected" && { teamRestricted: true }),
      },
    });
  }
  await tx.browserProfile.create({
    data: {
      spaceId: actor.spaceId,
      botId: created.id,
      userId: actor.userId,
    },
  });
  await tx.memoryDocument.create({
    data: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: created.id,
      scope: "bot",
      path: "MEMORY.md",
      content: `# ${input.name}\n\n`,
    },
  });
  return tx.bot.findFirstOrThrow({
    where: { id: created.id },
    include: { thread: true, computer: true },
  });
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

function mapBotSection(section: {
  id: string;
  name: string;
  position: number;
  createdAt: Date;
  updatedAt: Date;
}): BotSection {
  return {
    id: section.id,
    name: section.name,
    position: section.position,
    createdAt: section.createdAt.toISOString(),
    updatedAt: section.updatedAt.toISOString(),
  };
}

function isSpawnKeyConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  const target = (error as { meta?: { target?: string[] | string } }).meta?.target;
  if (target == null) return true;
  const fields = Array.isArray(target) ? target : [target];
  return fields.some((field) => field === "spawnKey" || field.includes("spawnKey"));
}

/** Coordinate creation-intent intros and archival without changing row-lock order. */
export async function lockBotCreationIntro(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  botId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`bot-creation-intro:${botId}`}, 2))::text AS "lock"
  `;
}

function rosterRunErrorId(
  latestRun: { id: string; status: string } | undefined,
  activeRun: { status: string } | undefined,
): string | null {
  if (
    latestRun?.status !== "failed" ||
    activeRun?.status === "waiting_input" ||
    activeRun?.status === "waiting_takeover"
  ) {
    return null;
  }
  return latestRun.id;
}

function mapBot<T extends string | null>(
  bot: {
    id: string;
    spaceId: string;
    name: string;
    title: string;
    description: string;
    instructions: string;
    color: string;
    notifyOnFinish: boolean;
    pinned: boolean;
    sectionId: string | null;
    archivedAt: Date | null;
    parentBotId: string | null;
    memoryScope: string | null;
    createdAt: Date;
    updatedAt: Date;
    thread: { id: T; unread: boolean } | null;
    computer: { scope: string } | null;
    voiceId?: string | null;
    autoSpeak?: boolean;
    autoSpeakInherited?: boolean;
    readAloudRevision?: number;
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    thinkingLevel?: string | null;
    teamChatAmbientEnabled?: boolean;
    teamChatRules?: string;
    role?: string;
    useAllSkills?: boolean;
    selectedSkillIds?: string[];
    disabledBuiltinTools?: string[];
    webhookSecretId?: string | null;
    spawnKey?: string | null;
  },
  preview = "",
  status = "idle",
  attentionMessageId: string | null = null,
  runErrorId: string | null = null,
): Bot & { threadId: T } {
  if (!bot.thread) {
    throw new IsolationError("Bot is missing its thread");
  }
  return {
    id: bot.id,
    spaceId: bot.spaceId,
    name: bot.name,
    title: bot.title,
    description: bot.description,
    instructions: bot.instructions,
    color: bot.color,
    notifyOnFinish: bot.notifyOnFinish,
    pinned: bot.pinned,
    sectionId: bot.sectionId,
    archivedAt: bot.archivedAt?.toISOString() ?? null,
    unread: bot.thread.unread,
    attentionMessageId,
    parentBotId: bot.parentBotId,
    memoryScope: bot.memoryScope as "isolated" | "shared" | null,
    threadId: bot.thread.id,
    preview,
    status,
    runErrorId,
    computerMode: bot.computer ? parseComputerMode(bot.computer.scope) : "team",
    role: (bot.role ?? "general") as BotRole,
    createdAt: bot.createdAt.toISOString(),
    updatedAt: bot.updatedAt.toISOString(),
    voiceId: bot.voiceId ?? null,
    autoSpeak: bot.autoSpeak ?? false,
    autoSpeakInherited: bot.autoSpeakInherited,
    readAloudRevision: bot.readAloudRevision,
    modelProvider: bot.modelProvider ?? null,
    modelId: bot.modelId ?? null,
    modelCredentialId: bot.modelCredentialId ?? null,
    thinkingLevel: (bot.thinkingLevel as Bot["thinkingLevel"]) ?? null,
    teamChatAmbientEnabled: bot.teamChatAmbientEnabled ?? false,
    teamChatRules: bot.teamChatRules ?? "",
    skillIds: bot.useAllSkills === false ? (bot.selectedSkillIds ?? []) : null,
    disabledBuiltinTools: bot.disabledBuiltinTools ?? [],
    webhookConfigured: Boolean(bot.webhookSecretId),
    spawnKey: bot.spawnKey ?? null,
  };
}

// Published shared chats appear as member rows even for their creator.
const ownedRosterFilter = { NOT: { sharedChat: true, teamAccessKey: { not: null } } };

export function createRepos(prisma: PrismaClient) {
  async function saveBotSectionName(
    actor: Actor,
    input: { sectionId: string; name: string },
    expectedName?: string,
  ): Promise<BotSection> {
    const scope = { spaceId: actor.spaceId, userId: actor.userId };
    const existing = await prisma.botSection.findFirst({
      where: { id: input.sectionId, ...scope },
    });
    if (!existing) throw new IsolationError();
    if (existing.name === input.name) return mapBotSection(existing);
    if (expectedName !== undefined && existing.name !== expectedName) {
      throw new BotSectionNameConflictError("Section has changed");
    }
    try {
      const section = await prisma.botSection.update({
        where: {
          id: existing.id,
          ...scope,
          ...(expectedName === undefined ? {} : { name: expectedName }),
        },
        data: { name: input.name },
      });
      return mapBotSection(section);
    } catch (error) {
      if (isUniqueViolation(error)) throw new BotSectionNameConflictError();
      if (
        expectedName !== undefined &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2025"
      ) {
        throw new BotSectionNameConflictError("Section has changed");
      }
      throw error;
    }
  }

  async function listBotSectionsForSpaces(
    actor: Actor,
    spaceIds: string[],
  ): Promise<Array<BotSection & { spaceId: string }>> {
    if (spaceIds.length === 0) return [];
    const sections = await prisma.botSection.findMany({
      where: { spaceId: { in: spaceIds }, userId: actor.userId },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    return sections.map((section) => ({
      id: section.id,
      spaceId: section.spaceId,
      name: section.name,
      position: section.position,
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    }));
  }

  async function loadBotActivity(
    actor: Actor,
    spaceIds: string[],
    personal: readonly ({ id: string } | null)[],
    shared: { id: string; sharedChat: boolean }[],
  ) {
    // Discovering a shared bot never creates a chat or renews a withdrawn grant.
    const opened = shared.length
      ? await prisma.thread.findMany({
          where: {
            spaceId: { in: spaceIds },
            OR: [
              {
                userId: actor.userId,
                memberBotId: { in: shared.filter((b) => !b.sharedChat).map((b) => b.id) },
                memberGrant: { not: null },
              },
              {
                teamBotId: { in: shared.filter((b) => b.sharedChat).map((b) => b.id) },
                teamReaders: { some: { userId: actor.userId } },
              },
            ],
          },
          select: {
            id: true,
            teamBotId: true,
            memberBotId: true,
            memberGrant: true,
            unread: true,
            teamReaders: { where: { userId: actor.userId } },
          },
        })
      : [];
    const memberThreads = new Map(
      opened.map((t) => [
        t.teamBotId ?? t.memberBotId,
        {
          ...t,
          memberGrant: t.teamReaders[0]?.grant ?? t.memberGrant,
          unread: t.teamReaders[0]?.unread ?? t.unread,
        },
      ]),
    );
    const personalIds = personal.flatMap((thread) => (thread ? [thread.id] : []));
    const threadIds = [...personalIds, ...opened.map((thread) => thread.id)];
    const [previews, attention, latestRuns] = await Promise.all([
      loadThreadPreviews(prisma, threadIds),
      loadThreadAttention(prisma, personalIds),
      loadLatestBotRuns(prisma, threadIds),
    ]);
    // Preview projection can outlive a withdrawal and republication. Match the
    // exact grant we read, without re-opening any threads during this check.
    const live = opened.length
      ? await prisma.thread.findMany({
          where: {
            spaceId: { in: spaceIds },
            id: { in: opened.map((thread) => thread.id) },
            OR: [
              { userId: actor.userId, memberGrant: { not: null } },
              { teamReaders: { some: { userId: actor.userId } } },
            ],
          },
          select: {
            id: true,
            memberGrant: true,
            teamReaders: { where: { userId: actor.userId }, select: { grant: true } },
          },
        })
      : [];
    const grants = new Map(
      live.map((thread) => [thread.id, thread.teamReaders[0]?.grant ?? thread.memberGrant]),
    );

    function sharedSummary(id: string) {
      const thread = memberThreads.get(id);
      if (thread && thread.memberGrant !== grants.get(thread.id)) return null;
      const latest = thread && latestRuns.get(thread.id);
      return {
        thread,
        preview: thread ? (previews.get(thread.id) ?? "") : "",
        status:
          latest && activeRunSelection.where.status.in.some((status) => status === latest.status)
            ? latest.status
            : "idle",
        runErrorId: latest?.status === "failed" ? latest.id : null,
      };
    }
    return { previews, attention, latestRuns, sharedSummary };
  }

  async function listSpaceBotsForSpaces(actor: Actor, spaceIds: string[]): Promise<SpaceBot[]> {
    if (spaceIds.length === 0) return [];
    const [bots, shared] = await Promise.all([
      prisma.bot.findMany({
        where: {
          spaceId: { in: spaceIds },
          userId: actor.userId,
          ...ownedRosterFilter,
          archivedAt: null,
        },
        select: {
          id: true,
          spaceId: true,
          name: true,
          title: true,
          color: true,
          notifyOnFinish: true,
          pinned: true,
          sectionId: true,
          updatedAt: true,
          parentBotId: true,
          thread: { select: { id: true, unread: true } },
          runs: {
            ...activeRunSelection,
            where: { ...activeRunSelection.where, userId: actor.userId },
          },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      }),
      prisma.bot.findMany({
        where: {
          spaceId: { in: spaceIds },
          space: { memberships: { some: { userId: actor.userId } } },
          archivedAt: null,
          sharedChat: true,
          teamAccessKey: { not: null },
          OR: [
            { teamRestricted: false },
            { teamMaintainerId: actor.userId },
            { teamMemberIds: { has: actor.userId } },
            { space: { memberships: { some: { userId: actor.userId, role: "owner" } } } },
          ],
        },
        select: {
          id: true,
          spaceId: true,
          name: true,
          title: true,
          color: true,
          teamProfile: true,
          sharedChat: true,
          updatedAt: true,
        },
        orderBy: { createdAt: "asc" },
      }),
    ]);
    const { previews, attention, latestRuns, sharedSummary } = await loadBotActivity(
      actor,
      spaceIds,
      bots.map((bot) => bot.thread),
      shared,
    );
    const summaries: SpaceBot[] = bots.map((bot) => {
      if (!bot.thread) throw new IsolationError("Bot is missing its thread");
      return {
        id: bot.id,
        spaceId: bot.spaceId,
        name: bot.name,
        title: bot.title,
        color: bot.color,
        notifyOnFinish: bot.notifyOnFinish,
        pinned: bot.pinned,
        sectionId: bot.sectionId,
        unread: bot.thread.unread,
        attentionMessageId: attention.get(bot.thread.id)?.attentionMessageId ?? null,
        parentBotId: bot.parentBotId,
        preview: previews.get(bot.thread.id) ?? "",
        status: bot.runs[0]?.status ?? "idle",
        runErrorId: rosterRunErrorId(latestRuns.get(bot.thread.id), bot.runs[0]),
        updatedAt: bot.updatedAt.toISOString(),
      };
    });
    for (const bot of shared) {
      const summary = sharedSummary(bot.id);
      if (!summary) continue;
      const { name, title, color } = teamDefinition(bot);
      summaries.push({
        id: bot.id,
        spaceId: bot.spaceId,
        name,
        title,
        color,
        notifyOnFinish: false,
        pinned: false,
        sectionId: null,
        parentBotId: null,
        unread: summary.thread?.unread ?? false,
        attentionMessageId: null,
        preview: summary.preview,
        status: summary.status,
        runErrorId: summary.runErrorId,
        updatedAt: bot.updatedAt.toISOString(),
      });
    }
    return summaries;
  }

  return {
    async listBotSections(actor: Actor): Promise<BotSection[]> {
      return listBotSectionsForSpaces(actor, [actor.spaceId]);
    },

    listBotSectionsForSpaces,

    async createBotSection(
      actor: Actor,
      input: { botId?: string; groupId?: string; name: string },
    ) {
      const name = BotSectionNameSchema.parse(input.name);
      if (Boolean(input.botId) === Boolean(input.groupId)) throw new IsolationError();
      return prisma.$transaction(async (tx) => {
        const target = input.botId
          ? await tx.bot.findFirst({
              where: {
                id: input.botId,
                spaceId: actor.spaceId,
                userId: actor.userId,
                archivedAt: null,
              },
              select: { id: true },
            })
          : await tx.chatGroup.findFirst({
              where: {
                id: input.groupId,
                spaceId: actor.spaceId,
                userId: actor.userId,
                archivedAt: null,
              },
              select: { id: true },
            });
        if (!target) throw new IsolationError();

        const aggregate = await tx.botSection.aggregate({
          where: { spaceId: actor.spaceId, userId: actor.userId },
          _max: { position: true },
        });
        const created = await tx.botSection.createMany({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            name,
            position: (aggregate._max.position ?? -1) + 1,
          },
          skipDuplicates: true,
        });
        if (created.count === 0) throw new BotSectionNameConflictError();
        const section = await tx.botSection.findUniqueOrThrow({
          where: {
            spaceId_userId_name: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              name,
            },
          },
        });
        if (input.botId) {
          await tx.bot.update({
            where: { id: target.id },
            data: { sectionId: section.id, pinned: false },
          });
        } else {
          await tx.chatGroup.update({
            where: { id: target.id },
            data: { sectionId: section.id, pinned: false },
          });
        }
        return mapBotSection(section);
      });
    },

    async updateBotSection(actor: Actor, input: { sectionId: string; name: string }) {
      return saveBotSectionName(actor, { ...input, name: BotSectionNameSchema.parse(input.name) });
    },

    async restoreBotSectionName(actor: Actor, input: RestoreBotSectionNameInput) {
      const parsed = RestoreBotSectionNameSchema.parse(input);
      return saveBotSectionName(actor, parsed, parsed.expectedName);
    },

    async reorderBotSections(actor: Actor, sectionIds: string[]): Promise<BotSection[]> {
      return withTransactionRetry(() =>
        prisma.$transaction(
          async (tx) => {
            const sections = await tx.botSection.findMany({
              where: { spaceId: actor.spaceId, userId: actor.userId },
            });
            const ids = new Set(sectionIds);
            if (
              ids.size !== sectionIds.length ||
              ids.size !== sections.length ||
              sections.some((section) => !ids.has(section.id))
            ) {
              throw new IsolationError();
            }
            const reordered = [];
            for (const [position, id] of sectionIds.entries()) {
              const section = await tx.botSection.update({ where: { id }, data: { position } });
              reordered.push(mapBotSection(section));
            }
            return reordered;
          },
          { isolationLevel: "Serializable" },
        ),
      );
    },

    async removeBotSection(actor: Actor, sectionId: string): Promise<RemovedBotSection> {
      return withTransactionRetry(() =>
        prisma.$transaction(
          async (tx) => {
            const scope = { spaceId: actor.spaceId, userId: actor.userId };
            const section = await tx.botSection.findFirst({ where: { id: sectionId, ...scope } });
            if (!section) throw new IsolationError();
            // Archived conversations keep their organization too, including on undo.
            const [bots, groups] = await Promise.all([
              tx.bot.findMany({ where: { ...scope, sectionId }, select: { id: true } }),
              tx.chatGroup.findMany({ where: { ...scope, sectionId }, select: { id: true } }),
            ]);
            await tx.bot.updateMany({ where: { ...scope, sectionId }, data: { sectionId: null } });
            await tx.chatGroup.updateMany({
              where: { ...scope, sectionId },
              data: { sectionId: null },
            });
            await tx.botSection.delete({ where: { id: sectionId } });
            return {
              section: mapBotSection(section),
              botIds: bots.map((bot) => bot.id),
              groupIds: groups.map((group) => group.id),
            };
          },
          { isolationLevel: "Serializable" },
        ),
      );
    },

    async restoreBotSection(actor: Actor, snapshot: RemovedBotSection): Promise<BotSection> {
      const {
        section: { name },
      } = RestoreBotSectionSchema.parse(snapshot);
      const restore = () =>
        withTransactionRetry(() =>
          prisma.$transaction(
            async (tx) => {
              const scope = { spaceId: actor.spaceId, userId: actor.userId };
              const botIds = [...new Set(snapshot.botIds)];
              const groupIds = [...new Set(snapshot.groupIds)];
              const [bots, groups, original] = await Promise.all([
                tx.bot.findMany({
                  where: { id: { in: botIds } },
                  select: { id: true, spaceId: true, userId: true },
                }),
                tx.chatGroup.findMany({
                  where: { id: { in: groupIds } },
                  select: { id: true, spaceId: true, userId: true },
                }),
                tx.botSection.findUnique({ where: { id: snapshot.section.id } }),
              ]);
              // Deleted members no longer need restoring. Authorize every remaining
              // record, including archived or already moved items, before any write.
              if (
                [...bots, ...groups].some(
                  (item) => item.spaceId !== actor.spaceId || item.userId !== actor.userId,
                ) ||
                (original &&
                  (original.spaceId !== actor.spaceId || original.userId !== actor.userId))
              ) {
                throw new IsolationError();
              }
              let section =
                original ?? (await tx.botSection.findFirst({ where: { ...scope, name } }));
              if (!section) {
                const aggregate = await tx.botSection.aggregate({
                  where: scope,
                  _max: { position: true },
                });
                const position = Math.min(
                  snapshot.section.position,
                  (aggregate._max.position ?? -1) + 1,
                );
                await tx.botSection.updateMany({
                  where: { ...scope, position: { gte: position } },
                  data: { position: { increment: 1 } },
                });
                section = await tx.botSection.create({
                  data: { ...scope, id: snapshot.section.id, name, position },
                });
              }
              // A subsequent move wins over undo; pin choices also remain unchanged.
              await tx.bot.updateMany({
                where: { ...scope, id: { in: botIds }, sectionId: null },
                data: { sectionId: section.id },
              });
              await tx.chatGroup.updateMany({
                where: { ...scope, id: { in: groupIds }, sectionId: null },
                data: { sectionId: section.id },
              });
              return mapBotSection(section);
            },
            { isolationLevel: "Serializable" },
          ),
        );
      // A concurrent regular create can win the name/id after our snapshot read
      // and surface P2002 instead of a serialization conflict. Re-read and reuse
      // the winner, including repeating every authorization check.
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await restore();
        } catch (error) {
          if (!isUniqueViolation(error) || attempt >= 3) throw error;
        }
      }
    },

    async listBots(
      actor: Actor,
      options: { archived?: boolean; includeMembers?: boolean; botId?: string } = {},
    ): Promise<Bot[]> {
      const audience = options.includeMembers
        ? await chatAudience(prisma, actor, options.botId)
        : null;
      const bots = await prisma.bot.findMany({
        where: {
          id: options.botId,
          ...(audience && !options.archived && ownedRosterFilter),
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: options.archived ? { not: null } : null,
        },
        include: {
          thread: { select: { id: true, unread: true } },
          runs: {
            ...activeRunSelection,
            where: { ...activeRunSelection.where, userId: actor.userId },
          },
          computer: { select: { scope: true } },
        },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      });
      const shared = options.archived ? [] : (audience?.shared ?? []);
      const { previews, attention, latestRuns, sharedSummary } = await loadBotActivity(
        actor,
        [actor.spaceId],
        bots.map((bot) => bot.thread),
        shared,
      );
      const owned = bots.map(
        (bot): Bot => ({
          ...mapBot(
            bot,
            previews.get(bot.thread?.id ?? "") ?? "",
            bot.runs[0]?.status ?? "idle",
            attention.get(bot.thread?.id ?? "")?.attentionMessageId ?? null,
            rosterRunErrorId(latestRuns.get(bot.thread?.id ?? ""), bot.runs[0]),
          ),
          ...((bot.teamMaintainerId
            ? bot.teamMaintainerId === actor.userId
            : audience?.canShare || bot.teamAccessKey) && {
            chatAccess: {
              kind: "creator",
              managed: Boolean(bot.teamMaintainerId),
              shared: Boolean(bot.teamAccessKey),
              revision: chatRevision(bot),
            },
          }),
        }),
      );
      for (const bot of shared) {
        const summary = sharedSummary(bot.id);
        if (!summary) continue;
        const { thread, preview, status, runErrorId } = summary;
        owned.push({
          ...mapBot(
            {
              ...bot,
              thread: thread ?? { id: null, unread: false },
              computer: null,
              useAllSkills: true,
              selectedSkillIds: [],
              notifyOnFinish: false,
              pinned: false,
              sectionId: null,
              parentBotId: null,
              memoryScope: "isolated",
            },
            preview,
            status,
            null,
            runErrorId,
          ),
          chatAccess: {
            kind: "member",
            grant: thread?.memberGrant ?? null,
            ...(bot.sharedChat && {
              sharedChat: true,
              canEdit: teamPermissions(bot, actor.userId, Boolean(audience?.owner)).editor,
            }),
            canWithdraw: !bot.teamMaintainerId && Boolean(audience?.owner),
            ...(bot.teamMaintainerId && {
              canManage: bot.teamMaintainerId === actor.userId || Boolean(audience?.owner),
            }),
            revision: chatRevision(bot),
          },
        });
      }
      return owned;
    },

    listSpaceBotsForSpaces,

    async getBot(actor: Actor, botId: string, options: { includeArchived?: boolean } = {}) {
      const bot = await prisma.bot.findFirst({
        where: {
          id: botId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: { thread: true, computer: true },
      });
      if (!bot) throw new IsolationError();
      return bot;
    },

    async createBot(
      actor: Actor,
      input: {
        audience?: CreateBotRecordsInput["audience"];
        name: string;
        title: string;
        description: string;
        instructions: string;
        notifyOnFinish: boolean;
        color?: string;
        parentBotId?: string | null;
        computerMode?: ComputerMode;
        role?: BotRole;
        spawnKey?: string;
        modelProvider?: string | null;
        modelId?: string | null;
        modelCredentialId?: string | null;
        thinkingLevel?: string | null;
        validateModel?: (
          tx: Prisma.TransactionClient,
          binding: { modelProvider: string; modelId: string; modelCredentialId: string },
        ) => Promise<void>;
        useAllSkills?: boolean;
        selectedSkillIds?: string[];
        disabledBuiltinTools?: string[];
        initialMessage?: {
          role: "user" | "bot" | "system";
          blocks: MessageBlock[];
          runId?: string;
        };
      },
    ): Promise<Bot & { threadId: string }> {
      let color = input.color;
      if (color === undefined) {
        const count = await prisma.bot.count({
          where: { spaceId: actor.spaceId, userId: actor.userId },
        });
        color = BOT_COLORS[count % BOT_COLORS.length] ?? BOT_COLORS[0];
      }
      let modelProvider = input.modelProvider ?? null;
      let modelId = input.modelId ?? null;
      let modelCredentialId = input.modelCredentialId ?? null;
      let thinkingLevel = input.thinkingLevel ?? null;
      let { useAllSkills, selectedSkillIds } = input;
      let disabledBuiltinTools = input.disabledBuiltinTools ?? [];
      if (input.parentBotId) {
        const parent = await prisma.bot.findFirst({
          where: {
            id: input.parentBotId,
            spaceId: actor.spaceId,
            userId: actor.userId,
          },
        });
        if (!parent) throw new IsolationError();
        if (!modelId) {
          modelProvider = parent.modelProvider ?? null;
          modelId = parent.modelId ?? null;
          modelCredentialId = parent.modelCredentialId ?? null;
        }
        if (thinkingLevel == null) thinkingLevel = parent.thinkingLevel ?? null;
        if (useAllSkills === undefined) {
          useAllSkills = parent.useAllSkills;
          selectedSkillIds = parent.selectedSkillIds;
        }
        if (input.disabledBuiltinTools === undefined) {
          disabledBuiltinTools = parent.disabledBuiltinTools;
        }
      }
      const kind = await botCreationComputerKind(prisma);
      const insertBot = () =>
        withTransactionRetry(() =>
          prisma.$transaction(
            async (tx) => {
              return createBotRecordsInTransaction(
                tx,
                actor,
                {
                  ...input,
                  color,
                  modelProvider,
                  modelId,
                  modelCredentialId,
                  thinkingLevel,
                  useAllSkills,
                  selectedSkillIds,
                  disabledBuiltinTools,
                },
                kind,
              );
            },
            modelProvider && modelId ? { isolationLevel: "Serializable" } : undefined,
          ),
        );

      const findBySpawnKey = async () => {
        if (!input.spawnKey) return null;
        return prisma.bot.findUnique({
          where: {
            spaceId_spawnKey: {
              spaceId: actor.spaceId,
              spawnKey: input.spawnKey,
            },
          },
          include: { thread: true, computer: true },
        });
      };

      let bot: Awaited<ReturnType<typeof insertBot>>;
      try {
        bot = await insertBot();
      } catch (error) {
        // A retry can hit quota before the spawn-key conflict if its unused
        // team Computer was removed. Recover its owned identity first.
        const recoverCreationQuota =
          error instanceof ComputerLimitError && isBotCreationSpawnKey(input.spawnKey);
        if (!input.spawnKey || (!isSpawnKeyConflict(error) && !recoverCreationQuota)) throw error;
        const existing = await findBySpawnKey();
        if (!existing || existing.userId !== actor.userId) throw error;
        if (!existing.archivedAt || isBotCreationSpawnKey(input.spawnKey)) {
          bot = existing;
        } else {
          // Free the key from the archived bot so empty-space onboarding
          // creates a fresh first bot (stale thread/runtime must not return).
          await prisma.bot.update({
            where: { id: existing.id },
            data: { spawnKey: null },
          });
          try {
            bot = await insertBot();
          } catch (retryError) {
            if (!isSpawnKeyConflict(retryError)) throw retryError;
            const winner = await findBySpawnKey();
            if (!winner || winner.userId !== actor.userId || winner.archivedAt) throw retryError;
            bot = winner;
          }
        }
      }
      return mapBot(bot);
    },

    async reorderBots(actor: Actor, botIds: string[]): Promise<void> {
      await prisma.$transaction(async (tx) => {
        const bots = await tx.bot.findMany({
          where: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
            ...ownedRosterFilter,
          },
          select: { id: true },
        });
        const requested = new Set(botIds);
        if (bots.length !== botIds.length || bots.some(({ id }) => !requested.has(id))) {
          throw new IsolationError();
        }
        // Prisma's @updatedAt would make every conversation look newly active.
        const count = await tx.$executeRaw`
          UPDATE public.bots AS bot
          SET position = (requested.ordinality - 1)::integer
          FROM unnest(${botIds}::text[]) WITH ORDINALITY AS requested(id, ordinality)
          WHERE bot.id = requested.id
            AND bot."spaceId" = ${actor.spaceId} AND bot."userId" = ${actor.userId}
            AND bot."archivedAt" IS NULL
            AND NOT (bot."sharedChat" AND bot."teamAccessKey" IS NOT NULL)
        `;
        if (count !== botIds.length) throw new IsolationError();
      });
    },

    async setBotComputer(actor: Actor, botId: string, mode: ComputerMode): Promise<Bot> {
      const bot = await prisma.bot.findFirst({
        where: { id: botId, spaceId: actor.spaceId, userId: actor.userId },
        include: { computer: true },
      });
      if (!bot?.computer) throw new IsolationError();
      const kind = bot.computer.kind;
      // Keep ensure + bot link in one transaction so a capped quota lock covers
      // both steps (a computer row alone does not count until a live bot refs it).
      const updated = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          const computer = await ensureComputerRecord(tx, {
            mode,
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId,
            kind,
          });
          return tx.bot.update({
            where: { id: botId },
            data: { computerId: computer.id },
            include: { thread: true, computer: true },
          });
        }),
      );
      return mapBot(updated);
    },
  };
}
