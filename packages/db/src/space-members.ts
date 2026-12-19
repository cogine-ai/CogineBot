import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Actor, SpaceMembers } from "@rakazo/contracts";
import { TeamProfileSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import { ChatRevisionConflict, sharingPending } from "./member-chats.js";
import { runAsSystem } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { MAX_SPACES_PER_MEMBER, SpaceLimitError } from "./spaces.js";
import { withTransactionRetry } from "./transaction-retry.js";

type Viewer = Pick<Actor, "userId" | "spaceId">;
type Tx = Prisma.TransactionClient;
const digest = (token: string) => `space:${createHash("sha256").update(token).digest("hex")}`;
const userName = { select: { name: true } } as const;

// Enrollment and createSpaceForMember must serialize the same per-organization count.
export function spaceMembershipTransaction<T>(
  prisma: PrismaClient,
  mayEnroll: boolean,
  work: (tx: Tx) => Promise<T>,
) {
  if (!mayEnroll) return prisma.$transaction(work);
  return withTransactionRetry(() => prisma.$transaction(work, { isolationLevel: "Serializable" }));
}

async function membership(tx: Tx, { spaceId, userId }: Viewer) {
  const me = await tx.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId, userId } },
    include: {
      space: { select: { name: true, deletingAt: true } },
      member: { select: { role: true } },
    },
  });
  if (!me || me.space.deletingAt) throw new IsolationError();
  const owner = me.role === "owner";
  return { ...me, owner, admin: owner && ["owner", "admin"].includes(me.member.role) };
}

async function lockSpace(tx: Tx, spaceId: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM spaces WHERE id=${spaceId} AND "deletingAt" IS NULL FOR UPDATE`;
  if (!rows.length) throw new IsolationError();
}

export async function lockSpaceMember(tx: Tx, viewer: Viewer) {
  await lockSpace(tx, viewer.spaceId);
  return membership(tx, viewer);
}

async function memberComputerIds(tx: Tx, spaceId: string, userId?: string) {
  const rows = await tx.computer.findMany({
    where: { spaceId, scope: "member", memberThreadId: { not: null }, ...(userId && { userId }) },
    select: { id: true, userId: true },
    orderBy: { id: "asc" },
  });
  const ids = new Map<string, string[]>();
  for (const row of rows) {
    const group = ids.get(row.userId);
    if (group) group.push(row.id);
    else ids.set(row.userId, [row.id]);
  }
  return ids;
}

function computerRevision(ids: string[] | undefined) {
  return ids && createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

export async function spaceMembers(
  prisma: PrismaClient,
  viewer: Viewer,
  canEmail: boolean,
): Promise<SpaceMembers> {
  return runAsSystem("project people and managed bot names for a verified Space member", () =>
    prisma.$transaction(async (tx) => {
      const { spaceId, userId } = viewer;
      const { owner, admin, organizationId, space } = await membership(tx, viewer);
      const [people, colleagues, openInvites, pending, bots] = await Promise.all([
        tx.spaceMember.findMany({
          where: { spaceId },
          select: { userId: true, role: true, member: { select: { user: userName } } },
          orderBy: { createdAt: "asc" },
        }),
        admin
          ? tx.member.findMany({
              where: {
                organizationId,
                role: { not: "guest" },
                spaceMemberships: { none: { spaceId } },
              },
              select: { userId: true, user: userName },
              orderBy: { createdAt: "asc" },
            })
          : [],
        owner
          ? tx.invitation.count({
              where: { spaceId, status: "pending", expiresAt: { gt: new Date() } },
            })
          : 0,
        sharingPending(tx),
        tx.bot.findMany({
          where: {
            spaceId,
            teamMaintainerId: owner ? { not: null } : userId,
            deletionPending: false,
          },
          select: {
            id: true,
            name: true,
            teamProfile: true,
            teamAccessKey: true,
            archivedAt: true,
          },
          orderBy: { createdAt: "asc" },
        }),
      ]);
      const machines = await memberComputerIds(tx, spaceId, owner ? undefined : userId);
      return {
        spaceId,
        userId,
        name: space.name,
        owner,
        canEmail: owner && canEmail,
        canShare: !pending,
        openInvites,
        people: people.map((p) => ({
          privateComputers: machines.get(p.userId)?.length,
          computerRevision: computerRevision(machines.get(p.userId)),
          userId: p.userId,
          name: p.member.user.name,
          owner: p.role === "owner",
        })),
        colleagues: colleagues.map((p) => ({ userId: p.userId, name: p.user.name })),
        managedBots: bots.map((b) => ({
          botId: b.id,
          name: TeamProfileSchema.safeParse(b.teamProfile).data?.name ?? b.name,
          paused: b.teamAccessKey === null,
          archived: b.archivedAt !== null,
        })),
      };
    }),
  );
}

export class InvitationLimitError extends Error {}
export async function createSpaceInvitation(prisma: PrismaClient, viewer: Viewer) {
  const token = randomBytes(32).toString("base64url");
  return runAsSystem("issue one Space invitation as its owner", () =>
    prisma.$transaction(async (tx) => {
      const { spaceId, userId: inviterId } = viewer;
      const { owner, organizationId, space } = await lockSpaceMember(tx, viewer);
      if (!owner) throw new IsolationError();
      // An inviter shares one daily allowance across all their Spaces.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`space-invites:${inviterId}`}, 0))::text`;
      if (
        (await tx.invitation.count({
          where: {
            inviterId,
            spaceId: { not: null },
            createdAt: { gt: new Date(Date.now() - 86400000) },
          },
        })) >= 100
      )
        throw new InvitationLimitError();
      await tx.invitation.create({
        data: {
          id: digest(token),
          spaceId,
          organizationId,
          inviterId,
          email: "",
          status: "pending",
          expiresAt: new Date(Date.now() + 7 * 86400000),
        },
      });
      return { token, name: space.name };
    }),
  );
}

export async function cancelSpaceInvitations(prisma: PrismaClient, viewer: Viewer, token?: string) {
  return runAsSystem("cancel pending links for this Space only", () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockSpaceMember(tx, viewer)).owner) throw new IsolationError();
      await tx.invitation.updateMany({
        where: {
          spaceId: viewer.spaceId,
          id: token ? digest(token) : undefined,
          status: "pending",
        },
        data: { status: "canceled" },
      });
      return { ok: true as const };
    }),
  );
}

async function enroll(
  tx: Tx,
  spaceId: string,
  organizationId: string,
  userId: string,
  allowGuest: boolean,
) {
  const account = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM public."user" WHERE id=${userId} AND NOT "memberChatErasurePending" FOR UPDATE`;
  if (!account.length) throw new IsolationError();
  const org = await tx.member.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  if (!allowGuest && (!org || org.role === "guest")) throw new IsolationError();
  if ((await tx.spaceMember.count({ where: { organizationId, userId } })) >= MAX_SPACES_PER_MEMBER)
    throw new SpaceLimitError();
  const createdAt = new Date();
  const key = { spaceId, userId };
  if (!org) {
    const id = randomUUID();
    await tx.member.create({ data: { id, userId, organizationId, role: "guest", createdAt } });
    // The legacy org trigger enrolls every new identity in the default Space.
    // Only its freshly generated membership can be removed here.
    await tx.spaceMember.deleteMany({
      where: {
        id: `default-space-member:${id}`,
        organizationId,
        userId,
        spaceId: { not: spaceId },
      },
    });
  }
  await tx.spaceMember.upsert({
    where: { spaceId_userId: key },
    create: { ...key, id: randomUUID(), organizationId, role: "member", createdAt },
    update: { role: "member" },
  });
  const memory = { ...key, scope: "user", botId: null, path: "MEMORY.md" };
  if (!(await tx.memoryDocument.findFirst({ where: memory, select: { id: true } })))
    await tx.memoryDocument.create({ data: { ...memory, content: "" } });
  await tx.notificationPreference.createMany({ data: [key], skipDuplicates: true });
}

export async function redeemSpaceInvitation(
  prisma: PrismaClient,
  userId: string,
  token: string,
  accept: boolean,
) {
  return runAsSystem(
    "validate a single-use Space link before disclosing the invitation or granting membership",
    () =>
      spaceMembershipTransaction(prisma, accept, async (tx) => {
        const id = digest(token);
        const invite = await tx.invitation.findUnique({
          where: { id },
          select: { spaceId: true, inviterId: true, organizationId: true, user: userName },
        });
        if (!invite?.spaceId) throw new IsolationError();
        const { spaceId, inviterId, organizationId } = invite;
        const issuer = await lockSpaceMember(tx, { spaceId, userId: inviterId });
        const pending = { id, status: "pending", expiresAt: { gt: new Date() } };
        if (
          !issuer.owner ||
          issuer.organizationId !== organizationId ||
          !(await tx.invitation.count({ where: pending }))
        )
          throw new IsolationError();
        const joined = !!(await tx.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId, userId } },
          select: { id: true },
        }));
        if (accept && !joined) {
          const result = await tx.invitation.updateMany({
            where: pending,
            data: { status: "accepted" },
          });
          if (!result.count) throw new IsolationError();
          await enroll(tx, spaceId, organizationId, userId, true);
        }
        return { spaceId, name: issuer.space.name, inviter: invite.user.name, joined };
      }),
  );
}

export async function addColleague(
  tx: Tx,
  me: Awaited<ReturnType<typeof membership>>,
  userId: string,
) {
  const { spaceId, organizationId } = me;
  if (!me.admin || (await tx.spaceMember.count({ where: { spaceId, userId } })))
    throw new IsolationError();
  await enroll(tx, spaceId, organizationId, userId, false);
}

export async function changeSpaceMember(
  prisma: PrismaClient,
  viewer: Viewer,
  userId: string,
  action: "add" | "remove",
  expectedComputerRevision?: string,
) {
  return runAsSystem("authorize membership changes and withdraw access on departure", () =>
    spaceMembershipTransaction(prisma, action === "add", async (tx) => {
      const me = await lockSpaceMember(tx, viewer);
      if (action === "add") await addColleague(tx, me, userId);
      else {
        if (!me.owner && userId !== viewer.userId) throw new IsolationError();
        const machines = await memberComputerIds(tx, viewer.spaceId, userId);
        if (computerRevision(machines.get(userId)) !== expectedComputerRevision)
          throw new ChatRevisionConflict("Private computers changed. Review the removal again.");
        const { count } = await tx.spaceMember.deleteMany({
          where: { spaceId: viewer.spaceId, userId, role: { not: "owner" } },
        });
        if (!count) throw new IsolationError();
        await tx.member.deleteMany({
          where: {
            organizationId: me.organizationId,
            userId,
            role: "guest",
            spaceMemberships: { none: {} },
          },
        });
      }
      return { ok: true as const };
    }),
  );
}
