import { createHash, randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { BOT_CHAT_PROFILE_FIELDS, TeamProfileSchema } from "@rakazo/contracts";

import type { Prisma, PrismaClient } from "./client.js";
import { runAsSystem } from "./row-security.js";
import { IsolationError } from "./scope.js";

export class ChatRevisionConflict extends Error {}

type Viewer = Pick<Actor, "spaceId" | "userId">;

export const sharedFields = {
  id: true,
  spaceId: true,
  userId: true,
  teamAccessKey: true,
  teamAccessVersion: true,
  teamMaintainerId: true,
  teamRestricted: true,
  teamMemberIds: true,
  teamSpaceRole: true,
  teamProfile: true,
  archivedAt: true,
  name: true,
  title: true,
  description: true,
  color: true,
  role: true,
  instructions: true,
  createdAt: true,
  updatedAt: true,
} as const;
type Definition = Prisma.BotGetPayload<{ select: typeof sharedFields }>;

export function teamDefinition<T extends { teamProfile: Prisma.JsonValue }>(bot: T) {
  if (bot.teamProfile == null) return bot;
  return { ...bot, ...TeamProfileSchema.parse(bot.teamProfile) };
}

// Include the grant so an old withdrawal cannot undo a later publication.
export function chatRevision(bot: Definition) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        bot.id,
        ...BOT_CHAT_PROFILE_FIELDS.map((field) => bot[field]),
        bot.teamAccessKey,
        bot.teamAccessVersion,
        bot.teamProfile,
        bot.teamMaintainerId,
        bot.teamMemberIds,
        bot.teamRestricted,
        bot.teamSpaceRole,
      ]),
    )
    .digest("hex");
}

async function lockParticipants(tx: Prisma.TransactionClient, viewer: Viewer, botId: string) {
  const { spaceId, userId } = viewer;
  const members = await tx.$queryRaw<Array<{ userId: string; role: string }>>`
    SELECT "userId", role FROM space_members
    WHERE "spaceId" = ${spaceId} AND ("userId" = ${userId} OR "userId" =
      (SELECT COALESCE("teamMaintainerId","userId") FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId}))
    ORDER BY id FOR SHARE`;
  const viewerRow = members.find((m) => m.userId === userId);
  if (!viewerRow) throw new IsolationError();
  // A send already holds the thread lock and takes a key-share lock on its bot.
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId} FOR NO KEY UPDATE`;
  const bot = await tx.bot.findFirst({
    where: { id: botId, spaceId, archivedAt: null, deletionPending: false },
    select: sharedFields,
  });
  if (!bot || !members.some((m) => m.userId === (bot.teamMaintainerId ?? bot.userId)))
    throw new IsolationError();
  return { bot, owner: viewerRow.role === "owner" };
}

export async function sharingPending(db: Pick<Prisma.TransactionClient, "$queryRaw">) {
  const rows = await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.bots'::regclass AND conname = 'bots_pending_member_chats'`;
  return rows.length > 0;
}

export async function setTeamAccess(
  prisma: PrismaClient,
  viewer: Viewer,
  input: {
    botId: string;
    revision: string;
    shared: boolean;
  },
) {
  return runAsSystem("verify creator and Space owner before changing a chat audience", () =>
    prisma.$transaction(async (tx) => {
      const { bot, owner } = await lockParticipants(tx, viewer, input.botId);
      if (bot.teamMaintainerId)
        throw new ChatRevisionConflict("Manage access in the current version of the app.");
      if (bot.userId !== viewer.userId && (!owner || input.shared || !bot.teamAccessKey))
        throw new IsolationError();
      if (chatRevision(bot) !== input.revision)
        throw new ChatRevisionConflict("Bot settings changed. Review them again.");
      if (
        input.shared &&
        !(await tx.spaceMember.findFirst({
          where: { spaceId: viewer.spaceId, userId: { not: viewer.userId } },
          select: { id: true },
        }))
      )
        throw new IsolationError();
      if (input.shared && (await sharingPending(tx))) throw new IsolationError();
      if (Boolean(bot.teamAccessKey) !== input.shared)
        await tx.bot.update({
          where: { id: bot.id },
          data: { teamAccessKey: input.shared ? randomUUID() : null },
        });
      return { ok: true as const };
    }),
  );
}

export async function chatAudience(prisma: PrismaClient, viewer: Viewer, botId?: string) {
  return runAsSystem("check team sharing availability for this Space", async () => {
    const { spaceId, userId } = viewer;
    const [me, other] = await Promise.all([
      prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId, userId } },
        select: { role: true },
      }),
      prisma.spaceMember.findFirst({
        where: { spaceId, userId: { not: userId } },
        select: { id: true },
      }),
    ]);
    if (!me) throw new IsolationError();
    if (await sharingPending(prisma))
      return { canShare: false, owner: me.role === "owner", shared: [] };
    const shared = await prisma.bot.findMany({
      where: {
        id: botId,
        spaceId,
        archivedAt: null,
        userId: { not: userId },
        ...(me.role === "owner"
          ? {}
          : {
              OR: [
                { teamRestricted: false },
                { teamMaintainerId: userId },
                { teamMemberIds: { has: userId } },
              ],
            }),
        teamAccessKey: { not: null },
      },
      select: sharedFields,
      orderBy: { createdAt: "asc" },
    });
    return {
      canShare: Boolean(other),
      owner: me.role === "owner",
      shared: shared.map(teamDefinition),
    };
  });
}

export async function findLiveMemberChat(prisma: PrismaClient, viewer: Viewer, botId: string) {
  const live = await prisma.thread.findFirst({
    where: {
      spaceId: viewer.spaceId,
      userId: viewer.userId,
      memberBotId: botId,
      memberGrant: { not: null },
      memberBot: { teamAccessKey: { not: null }, archivedAt: null },
    },
    include: { memberBot: { select: sharedFields } },
  });
  if (live?.memberBot && live.memberGrant)
    return { bot: teamDefinition(live.memberBot), thread: live, memberGrant: live.memberGrant };
  return null;
}

export async function ensureMemberChat(prisma: PrismaClient, viewer: Viewer, botId: string) {
  return runAsSystem("open the caller's own chat with a published bot", () =>
    prisma.$transaction(async (tx) => {
      // Serialize first opens and renewals with the committed erasure barrier.
      const account = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM public."user" WHERE id = ${viewer.userId}
          AND NOT "memberChatErasurePending" FOR SHARE`;
      if (!account.length) throw new IsolationError();
      const { bot, owner } = await lockParticipants(tx, viewer, botId);
      if (
        bot.teamRestricted &&
        !owner &&
        viewer.userId !== bot.teamMaintainerId &&
        !bot.teamMemberIds.includes(viewer.userId)
      )
        throw new IsolationError();
      if (viewer.userId === bot.userId || !bot.teamAccessKey) throw new IsolationError();
      const where = { spaceId: viewer.spaceId, memberBotId: botId, userId: viewer.userId };
      const existing = await tx.thread.findFirst({ where });
      const thread = existing?.memberGrant
        ? existing
        : await tx.thread.upsert({
            where: { memberBotId_userId: { memberBotId: botId, userId: viewer.userId } },
            create: { ...where, memberGrant: randomUUID() },
            update: { memberGrant: randomUUID() },
          });
      if (!thread.memberGrant) throw new IsolationError();
      return { bot: teamDefinition(bot), thread, memberGrant: thread.memberGrant };
    }),
  );
}

export async function requireMemberGrant(
  db: Pick<Prisma.TransactionClient, "thread">,
  viewer: Viewer,
  threadId: string,
  grant: string,
) {
  const row = await db.thread.findFirst({
    where: {
      id: threadId,
      userId: viewer.userId,
      spaceId: viewer.spaceId,
      memberGrant: grant,
      memberBot: { teamAccessKey: { not: null }, archivedAt: null },
    },
    select: { memberBotId: true },
  });
  if (!row?.memberBotId) throw new IsolationError();
  return row.memberBotId;
}

// Serializes effects with the revocation trigger, including in system workers.
export async function lockMemberGrant(
  tx: Prisma.TransactionClient,
  viewer: Viewer,
  threadId: string,
  grant: string,
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM threads WHERE id=${threadId} AND "spaceId"=${viewer.spaceId}
      AND "userId"=${viewer.userId} AND "memberGrant"=${grant} AND "memberBotId" IS NOT NULL FOR UPDATE`;
  if (!rows.length) throw new IsolationError();
}

export const visibleMemberContent = {
  OR: [{ memberThreadId: null }, { memberThread: { memberGrant: { not: null } } }],
} satisfies Prisma.ArtifactWhereInput & Prisma.MemoryDocumentWhereInput;

export class RetainedChatError extends Error {
  constructor() {
    super("Other members have private chats with this bot. Archive it instead.");
  }
}

export async function prepareMemberChatsForBotDeletion(
  prisma: PrismaClient,
  viewer: Viewer,
  botId: string,
) {
  // Lock in first-open order. An accepted deletion closes sharing before any
  // irreversible cleanup. A rejection rolls back without cancelling any work.
  await runAsSystem("protect other members' retained chats during bot deletion", () =>
    prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM bots WHERE id=${botId}
        AND "spaceId"=${viewer.spaceId} AND "userId"=${viewer.userId} AND ("teamMaintainerId" IS NULL OR "teamMaintainerId"="userId") FOR NO KEY UPDATE`;
      if (!rows.length) throw new Error("Bot not found.");
      const where = { memberBotId: botId, spaceId: viewer.spaceId };
      await tx.$queryRaw`SELECT id FROM threads WHERE "memberBotId"=${botId} FOR UPDATE`;
      const retained = await tx.thread.findFirst({
        where: {
          ...where,
          OR: [
            { messages: { some: {} } },
            { memberArtifacts: { some: {} } },
            { memberMemories: { some: {} } },
          ],
        },
        select: { id: true },
      });
      if (retained) throw new RetainedChatError();
      await tx.bot.update({
        where: { id: botId },
        data: { deletionPending: true, teamAccessKey: null },
      });
      await tx.thread.deleteMany({ where });
    }),
  );
}

// Account erasure can retain teammates' data. Only detach it in the transaction
// that actually deletes the creator's bot, after fallible transcript cleanup.
export async function retireMemberChatsForAccountDeletion(
  tx: Prisma.TransactionClient,
  viewer: Viewer,
  botId: string,
) {
  const { spaceId, userId } = viewer;
  await tx.bot.update({ where: { id: botId, spaceId, userId }, data: { teamAccessKey: null } });
  const privateRows = { spaceId, botId, memberThreadId: { not: null } };
  await tx.artifact.updateMany({ where: privateRows, data: { botId: null } });
  await tx.memoryDocument.updateMany({
    where: privateRows,
    data: { botId: null, scope: "retained" },
  });
  await tx.thread.updateMany({
    where: { spaceId, memberBotId: botId },
    data: { memberBotId: null, retiredMemberBotId: botId },
  });
}
