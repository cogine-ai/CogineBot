import { createHash } from "node:crypto";
import type { Actor, CreateGroupInput, Group, GroupMember, SpaceGroup } from "@rakazo/contracts";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN } from "@rakazo/contracts";
import { cancelRunsInTransaction } from "./cancel-runs.js";
import type { Prisma, PrismaClient } from "./client.js";
import { expireComputerExecutionLeases } from "./computers.js";
import type { GroupRunTeardownKey } from "./group-run-teardowns.js";
import { recordGroupRunTeardowns } from "./group-run-teardowns.js";
import { deletePageShareSecrets } from "./page-shares.js";
import { runAsSystemInTransaction } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { lockSpaceForContentCreation } from "./spaces.js";
import {
  activeRunSelection,
  activeRunStatuses,
  loadThreadAttention,
  loadThreadPreviews,
  previewFromBlocks,
  SIDEBAR_PREVIEW_MESSAGE_WINDOW,
} from "./thread-listing.js";
import { withTransactionRetry } from "./transaction-retry.js";

// Member writes preserve input order; unique IDs keep every read deterministic on a tie.
export const groupMemberOrderBy = [
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.ChatGroupMemberOrderByWithRelationInput[];

export class GroupCreationConflictError extends Error {
  constructor(message = "This group creation request has already been used") {
    super(message);
    this.name = "GroupCreationConflictError";
  }
}

export class GroupArchiveConflictError extends Error {
  constructor() {
    super("Group archive changed. Refresh and try again.");
    this.name = "GroupArchiveConflictError";
  }
}

export class GroupMembershipConflictError extends Error {
  constructor(message = "Group members changed. Refresh and try again.") {
    super(message);
    this.name = "GroupMembershipConflictError";
  }
}

function groupCreationSignature(input: CreateGroupInput): string {
  return createHash("sha256")
    .update(JSON.stringify({ name: input.name.trim(), botIds: input.botIds }))
    .digest("hex");
}

type GroupRecord = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  pinned: boolean;
  sectionId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  preview?: string;
  attentionMessageId?: string | null;
  thread: {
    id: string;
    unread: boolean;
    messages: Array<{ blocks: unknown; runId?: string | null; seq?: number }>;
  } | null;
  members: Array<{
    bot: {
      id: string;
      name: string;
      color: string;
      runs: Array<{ status: string }>;
    };
  }>;
};

type SpaceGroupRecord = Pick<
  GroupRecord,
  | "id"
  | "spaceId"
  | "name"
  | "pinned"
  | "sectionId"
  | "updatedAt"
  | "members"
  | "preview"
  | "attentionMessageId"
> & {
  thread: {
    id: string;
    unread: boolean;
    messages: Array<{ blocks: unknown; runId?: string | null; seq?: number }>;
  } | null;
};

function mapGroupMembers(members: GroupRecord["members"]): GroupMember[] {
  return members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
    status: member.bot.runs[0]?.status ?? "idle",
  }));
}

function mapGroup(group: GroupRecord): Group {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  const preview = group.preview ?? previewFromBlocks(group.thread.messages[0]?.blocks);
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    archivedAt: group.archivedAt?.toISOString() ?? null,
    members: mapGroupMembers(group.members),
    threadId: group.thread.id,
    preview,
    unread: group.thread.unread,
    attentionMessageId: group.attentionMessageId ?? null,
    updatedAt: group.updatedAt.toISOString(),
    createdAt: group.createdAt.toISOString(),
  };
}

function mapSpaceGroup(group: SpaceGroupRecord): SpaceGroup {
  if (!group.thread) throw new IsolationError("Group is missing its thread");
  return {
    id: group.id,
    spaceId: group.spaceId,
    name: group.name,
    pinned: group.pinned,
    sectionId: group.sectionId,
    members: mapGroupMembers(group.members),
    preview: group.preview ?? previewFromBlocks(group.thread.messages[0]?.blocks),
    unread: group.thread.unread,
    attentionMessageId: group.attentionMessageId ?? null,
    updatedAt: group.updatedAt.toISOString(),
  };
}

function hasMinimumActiveMembers(members: readonly unknown[]) {
  return members.length >= GROUP_MEMBER_MIN;
}

async function assertOwnedBots(
  prisma: PrismaClient | Prisma.TransactionClient,
  actor: Actor,
  botIds: string[],
): Promise<GroupMember[]> {
  const unique = [...new Set(botIds)];
  if (unique.length < GROUP_MEMBER_MIN || unique.length > GROUP_MEMBER_MAX) {
    throw new IsolationError(
      `Groups require ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} distinct bots`,
    );
  }
  const bots = await prisma.bot.findMany({
    where: {
      id: { in: unique },
      spaceId: actor.spaceId,
      userId: actor.userId,
      archivedAt: null,
    },
    select: { id: true, name: true, color: true },
  });
  if (bots.length !== unique.length) throw new IsolationError();
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  return unique.map((botId) => {
    const bot = botsById.get(botId);
    if (!bot) throw new IsolationError();
    return { botId: bot.id, name: bot.name, color: bot.color };
  });
}

/**
 * Members enter a group in the order the caller lists them, and a group send without a
 * mention wakes the first one. `createMany` stamps every row with the transaction's
 * timestamp, so ties would come back in whatever order Postgres happens to return them:
 * one millisecond per member keeps the caller's order authoritative.
 */
function memberRowsInOrder(groupId: string, botIds: string[], base = Date.now()) {
  return botIds.map((botId, index) => ({
    groupId,
    botId,
    createdAt: new Date(base + index),
  }));
}

const groupInclude = {
  thread: {
    include: {
      messages: { orderBy: { seq: "desc" as const }, take: SIDEBAR_PREVIEW_MESSAGE_WINDOW },
    },
  },
  members: {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          runs: activeRunSelection,
        },
      },
    },
    orderBy: groupMemberOrderBy,
  },
} as const;

const groupTargetInclude = {
  thread: { select: { id: true } },
  members: {
    where: { bot: { archivedAt: null } },
    include: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          runs: activeRunSelection,
        },
      },
    },
    orderBy: groupMemberOrderBy,
  },
} as const;

type RunTeardownTarget = {
  id: string;
  homeKey: string;
  kind: string;
  providerRef: string | null;
  botId: string;
  runId: string;
  fence: number;
};

/** `expiresAfter` keeps leases newer than that instant. Resume passes the cleanup epoch. */
async function snapshotRunTeardownTargets(
  tx: Prisma.TransactionClient,
  runIds: string[],
  expiresAfter?: Date,
  ignoreStaleLegacy = false,
): Promise<{ leasedRunIds: string[]; targets: RunTeardownTarget[] }> {
  if (runIds.length === 0) return { leasedRunIds: [], targets: [] };
  const leases = await tx.computerExecutionLease.findMany({
    where: {
      runId: { in: runIds },
      ...(expiresAfter ? { expiresAt: { gt: expiresAfter } } : {}),
    },
    select: { computerId: true, botId: true, runId: true, fence: true },
  });
  const leasedRunIds = [...new Set(leases.map((lease) => lease.runId))];
  // Reclaim rewrites the lease runId. Resume must not follow a leftover executionRunId.
  const legacyRunIds = ignoreStaleLegacy ? leasedRunIds : runIds;
  if (legacyRunIds.length === 0) return { leasedRunIds, targets: [] };

  const leaseComputerIds = [...new Set(leases.map((lease) => lease.computerId))];
  const computers = await tx.computer.findMany({
    where: leaseComputerIds.length
      ? { OR: [{ id: { in: leaseComputerIds } }, { executionRunId: { in: legacyRunIds } }] }
      : { executionRunId: { in: legacyRunIds } },
    select: {
      id: true,
      homeKey: true,
      kind: true,
      providerRef: true,
      executionBotId: true,
      executionRunId: true,
    },
  });
  const computerById = new Map(computers.map((computer) => [computer.id, computer]));
  const targets: RunTeardownTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (computerId: string, botId: string, runId: string, fence: number) => {
    const computer = computerById.get(computerId);
    if (!computer || seen.has(`${computerId}:${runId}`)) return;
    seen.add(`${computerId}:${runId}`);
    const { id, homeKey, kind, providerRef } = computer;
    targets.push({ id, homeKey, kind, providerRef, botId, runId, fence });
  };
  for (const lease of leases) addTarget(lease.computerId, lease.botId, lease.runId, lease.fence);
  for (const computer of computers) {
    if (!computer.executionBotId || !computer.executionRunId) continue;
    if (!legacyRunIds.includes(computer.executionRunId)) continue;
    addTarget(computer.id, computer.executionBotId, computer.executionRunId, 0);
  }
  return { leasedRunIds, targets };
}

async function archivedGroupTeardown(tx: Prisma.TransactionClient, threadId: string) {
  const cancelled = await tx.run.findMany({
    where: { threadId, status: "cancelled" },
    select: { id: true },
  });
  // Cleanup sets expiresAt to epoch and leaves runId. A TTL lapse is still after that.
  const { leasedRunIds, targets } = await snapshotRunTeardownTargets(
    tx,
    cancelled.map((run) => run.id),
    new Date(0),
    true,
  );
  return { cancelledRunIds: leasedRunIds, computers: targets };
}

export function createGroupRepos(prisma: PrismaClient) {
  async function withPreviews<T extends { thread: GroupRecord["thread"] }>(
    groups: T[],
    includeAttention = false,
  ) {
    const [previews, attention] = await Promise.all([
      loadThreadPreviews(
        prisma,
        groups.map((group) => group.thread),
      ),
      includeAttention
        ? loadThreadAttention(
            prisma,
            groups.flatMap((group) => (group.thread ? [group.thread.id] : [])),
          )
        : Promise.resolve(new Map()),
    ]);
    return groups.map((group) => ({
      ...group,
      preview: previews.get(group.thread?.id ?? "") ?? "",
      attentionMessageId: attention.get(group.thread?.id ?? "")?.attentionMessageId ?? null,
    }));
  }

  async function listSpaceGroupsForSpaces(actor: Actor, spaceIds: string[]): Promise<SpaceGroup[]> {
    if (spaceIds.length === 0) return [];
    const groups = await prisma.chatGroup.findMany({
      where: {
        spaceId: { in: spaceIds },
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        name: true,
        pinned: true,
        sectionId: true,
        updatedAt: true,
        thread: {
          select: {
            id: true,
            unread: true,
            messages: {
              orderBy: { seq: "desc" },
              take: SIDEBAR_PREVIEW_MESSAGE_WINDOW,
              select: { blocks: true, runId: true, seq: true },
            },
          },
        },
        members: groupInclude.members,
      },
      orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
    });
    return (await withPreviews(groups, true))
      .filter((group) => hasMinimumActiveMembers(group.members))
      .map((group) => mapSpaceGroup(group));
  }

  return {
    async listGroups(actor: Actor, options: { archived?: boolean } = {}): Promise<Group[]> {
      const groups = await prisma.chatGroup.findMany({
        where: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: options.archived ? { not: null } : null,
        },
        include: groupInclude,
        orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
      });
      return (await withPreviews(groups, true))
        .filter((group) => hasMinimumActiveMembers(group.members))
        .map((group) => mapGroup(group as GroupRecord));
    },

    listSpaceGroupsForSpaces,

    async getGroup(actor: Actor, groupId: string, options: { includeArchived?: boolean } = {}) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          ...(options.includeArchived ? {} : { archivedAt: null }),
        },
        include: groupInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return (await withPreviews([group]))[0]! as GroupRecord;
    },

    async getGroupTarget(actor: Actor, groupId: string) {
      const group = await prisma.chatGroup.findFirst({
        where: {
          id: groupId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          archivedAt: null,
        },
        include: groupTargetInclude,
      });
      if (!group || !hasMinimumActiveMembers(group.members)) throw new IsolationError();
      return group;
    },

    async createGroup(actor: Actor, input: CreateGroupInput): Promise<Group> {
      const creationSignature = input.clientNonce ? groupCreationSignature(input) : null;
      const created = await prisma.$transaction(async (tx) => {
        await lockSpaceForContentCreation(tx, {
          spaceId: actor.spaceId,
          userId: actor.userId,
        });
        if (input.clientNonce) {
          const existing = await tx.chatGroup.findUnique({
            where: {
              spaceId_userId_clientNonce: {
                spaceId: actor.spaceId,
                userId: actor.userId,
                clientNonce: input.clientNonce,
              },
            },
            include: groupInclude,
          });
          if (existing) {
            if (existing.creationSignature !== creationSignature) {
              throw new GroupCreationConflictError();
            }
            if (existing.archivedAt || !hasMinimumActiveMembers(existing.members)) {
              throw new GroupCreationConflictError("This group is no longer available");
            }
            return existing;
          }
        }
        const members = await assertOwnedBots(tx, actor, input.botIds);
        const group = await tx.chatGroup.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            name: input.name.trim(),
            clientNonce: input.clientNonce ?? null,
            creationSignature,
          },
        });
        await tx.chatGroupMember.createMany({
          data: memberRowsInOrder(
            group.id,
            members.map((member) => member.botId),
          ),
        });
        await tx.thread.create({
          data: {
            spaceId: actor.spaceId,
            groupId: group.id,
            userId: actor.userId,
          },
        });
        return tx.chatGroup.findFirstOrThrow({
          where: { id: group.id },
          include: groupInclude,
        });
      });
      return mapGroup((await withPreviews([created]))[0]! as GroupRecord);
    },

    async updateGroup(
      actor: Actor,
      input: {
        groupId: string;
        name?: string;
        botIds?: string[];
        expectedBotIds?: string[];
        pinned?: boolean;
        sectionId?: string | null;
      },
    ): Promise<{ group: Group; cancelledRunIds: string[] }> {
      const members = input.botIds ? await assertOwnedBots(prisma, actor, input.botIds) : undefined;
      const updated = await prisma.$transaction(async (tx) => {
        await lockOwnedGroup(tx, actor, input.groupId);
        const current = await tx.chatGroup.findFirst({
          where: {
            id: input.groupId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            archivedAt: null,
          },
          include: {
            members: {
              select: { botId: true, bot: { select: { archivedAt: true } } },
              orderBy: groupMemberOrderBy,
            },
            thread: { select: { id: true } },
          },
        });
        if (!current?.thread) throw new IsolationError();
        if (input.expectedBotIds) {
          const expected = input.expectedBotIds;
          const active = current.members.filter((member) => member.bot.archivedAt === null);
          if (
            expected.length !== active.length ||
            active.some((member, index) => member.botId !== expected[index])
          ) {
            throw new GroupMembershipConflictError();
          }
        }
        if (
          !members &&
          !hasMinimumActiveMembers(
            current.members.filter((member) => member.bot.archivedAt === null),
          )
        ) {
          throw new IsolationError();
        }
        const nextBotIds = new Set(
          members?.map((member) => member.botId) ?? current.members.map((member) => member.botId),
        );
        const removedBotIds = current.members
          .map((member) => member.botId)
          .filter((botId) => !nextBotIds.has(botId));
        if (removedBotIds.length) {
          await pauseGroupRoutines(tx, actor, current.thread.id, removedBotIds);
        }
        const activeRuns = removedBotIds.length
          ? await tx.run.findMany({
              where: {
                threadId: current.thread.id,
                botId: { in: removedBotIds },
                status: { in: activeRunStatuses },
              },
              select: { id: true, taskId: true },
            })
          : [];
        if (activeRuns.length) {
          const now = new Date();
          await cancelRunsInTransaction(tx, activeRuns, now);
        }
        if (input.name !== undefined) {
          await tx.chatGroup.update({
            where: { id: input.groupId },
            data: { name: input.name.trim() },
          });
        }
        if (members) {
          await tx.chatGroupMember.deleteMany({ where: { groupId: input.groupId } });
          await tx.chatGroupMember.createMany({
            data: memberRowsInOrder(
              input.groupId,
              members.map((member) => member.botId),
            ),
          });
        }
        await tx.chatGroup.update({
          where: { id: input.groupId },
          data: {
            updatedAt: new Date(),
            pinned: input.pinned,
            sectionId: input.sectionId,
          },
        });
        return tx.chatGroup
          .findFirstOrThrow({
            where: { id: input.groupId },
            include: groupInclude,
          })
          .then((group) => ({ group, cancelledRunIds: activeRuns.map((run) => run.id) }));
      });
      if (!updated.group.thread) throw new IsolationError();
      return {
        group: mapGroup((await withPreviews([updated.group]))[0]! as GroupRecord),
        cancelledRunIds: updated.cancelledRunIds,
      };
    },

    async archiveGroup(actor: Actor, groupId: string) {
      return prisma.$transaction(async (tx) => {
        await lockOwnedGroup(tx, actor, groupId);
        const current = await tx.chatGroup.findFirst({
          where: {
            id: groupId,
            spaceId: actor.spaceId,
            userId: actor.userId,
          },
          select: { archivedAt: true, thread: { select: { id: true } } },
        });
        if (!current?.thread) throw new IsolationError();
        if (current.archivedAt) {
          const pending = await archivedGroupTeardown(tx, current.thread.id);
          if (pending.cancelledRunIds.length === 0) throw new IsolationError();
          return pending;
        }
        await pauseGroupRoutines(tx, actor, current.thread.id);

        const activeRuns = await tx.run.findMany({
          where: {
            threadId: current.thread.id,
            status: { in: activeRunStatuses },
          },
          select: { id: true, taskId: true },
        });
        const runIds = activeRuns.map((run) => run.id);
        const now = new Date();
        // Snapshot before cancellation commits. An expired lease that has not been
        // reclaimed still names this run's screen.
        const { targets } = await snapshotRunTeardownTargets(tx, runIds);

        if (runIds.length) {
          await cancelRunsInTransaction(tx, activeRuns, now);
          await tx.event.deleteMany({
            where: { type: { in: ["thread.progress", "run.activity"] }, runId: { in: runIds } },
          });
        }

        await tx.chatGroup.update({
          where: { id: groupId },
          data: { archivedAt: now, pinned: false },
        });

        return { cancelledRunIds: runIds, computers: targets };
      });
    },

    /** After group teardown: expire the cancelled runs' leases and legacy columns. */
    async releaseCancelledRunLeases(runIds: string[]) {
      if (runIds.length === 0) return;
      await expireComputerExecutionLeases(prisma, { runId: { in: runIds } });
      await prisma.computer.updateMany({
        where: { executionRunId: { in: runIds } },
        data: {
          executionRunId: null,
          executionBotId: null,
          executionLeaseExpiresAt: null,
        },
      });
    },

    async restoreGroup(actor: Actor, groupId: string) {
      const restored = await prisma.chatGroup.updateMany({
        where: { id: groupId, spaceId: actor.spaceId, userId: actor.userId },
        data: { archivedAt: null },
      });
      if (restored.count !== 1) throw new IsolationError();
    },

    async removeGroup(actor: Actor, groupId: string, expectedArchivedAt?: string) {
      return withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockOwnedGroup(tx, actor, groupId);
          const group = await tx.chatGroup.findUnique({
            where: { id: groupId },
            select: {
              archivedAt: true,
              artifacts: { select: { storageKey: true } },
              members: { orderBy: groupMemberOrderBy, take: 1, select: { botId: true } },
              thread: { select: { id: true } },
            },
          });
          const contextBotId = group?.members[0]?.botId;
          if (!contextBotId) throw new IsolationError();
          if (
            expectedArchivedAt !== undefined &&
            group.archivedAt?.getTime() !== Date.parse(expectedArchivedAt)
          ) {
            throw new GroupArchiveConflictError();
          }
          // Run and event rows cascade, but computer leases can survive the group.
          let cancelledRunIds: string[] = [];
          let teardowns: GroupRunTeardownKey[] = [];
          if (group.thread) {
            const threadId = group.thread.id;
            await pauseGroupRoutines(tx, actor, threadId);
            // Match the thread lock used by ordinary Run cancellation. Partition one snapshot
            // so a Run just cancelled by this delete is not also an earlier cleanup candidate.
            await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
            const runs = await tx.run.findMany({
              where: { threadId, status: { in: [...activeRunStatuses, "cancelled"] } },
              select: { id: true, botId: true, taskId: true, status: true },
            });
            const active = runs.filter((run) => run.status !== "cancelled");
            const cancelled = await cancelRunsInTransaction(tx, active, new Date());
            const runIds = cancelled.map((run) => run.id);
            const pending = await recordGroupRunTeardowns(
              tx,
              { spaceId: actor.spaceId, userId: actor.userId },
              cancelled,
              runs.filter((run) => run.status === "cancelled"),
            );
            cancelledRunIds = [...new Set([...runIds, ...pending.leasedRunIds])];
            teardowns = pending.keys;
          }
          // The parent lock verified this owner's group. The cascade includes every Page in it,
          // even rows the group owner cannot read under the Page owner policy.
          await runAsSystemInTransaction(tx, "revoke Page links for a deleted group", () =>
            deletePageShareSecrets(tx, { groupId, spaceId: actor.spaceId }),
          );
          await tx.chatGroup.delete({ where: { id: groupId } });
          return {
            contextBotId,
            artifactStorageKeys: group.artifacts.map((artifact) => artifact.storageKey),
            cancelledRunIds,
            teardowns,
          };
        }),
      );
    },

    mapGroup,
  };
}

export async function lockOwnedGroup(
  prisma: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: Pick<Actor, "spaceId" | "userId">,
  groupId: string,
) {
  const locked = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM chat_groups
    WHERE id = ${groupId}
      AND "spaceId" = ${actor.spaceId}
      AND "userId" = ${actor.userId}
    FOR UPDATE
  `;
  if (locked.length !== 1) throw new IsolationError();
}

/** Serialize group-origin Routine writes with member removal and archive. */
export async function lockActiveRoutineGroup(
  tx: Prisma.TransactionClient,
  scope: Pick<Actor, "spaceId" | "userId"> & { threadId: string | null; botId: string },
): Promise<boolean> {
  if (!scope.threadId) return false;
  const where = { id: scope.threadId, spaceId: scope.spaceId, userId: scope.userId };
  const target = await tx.thread.findFirst({ where, select: { groupId: true } });
  if (!target?.groupId) return false;
  try {
    await lockOwnedGroup(tx, scope, target.groupId);
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
    return false;
  }
  const active = await tx.thread.findFirst({
    where: {
      ...where,
      groupId: target.groupId,
      group: {
        archivedAt: null,
        members: { some: { botId: scope.botId, bot: { archivedAt: null } } },
      },
    },
    select: { id: true },
  });
  return Boolean(active);
}

export async function pauseGroupRoutines(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  threadId: string,
  botIds?: string[],
) {
  await tx.routine.updateMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      threadId,
      groupScoped: true,
      OR: [{ active: true }, { autoCompletedRunId: { not: null } }],
      ...(botIds ? { botId: { in: botIds } } : {}),
    },
    data: { active: false, nextRunAt: null, latestRunId: null, autoCompletedRunId: null },
  });
}

export async function touchGroupUpdatedAt(
  prisma: Pick<Prisma.TransactionClient, "chatGroup">,
  groupId: string,
) {
  await prisma.chatGroup.update({
    where: { id: groupId },
    data: { updatedAt: new Date() },
  });
}
