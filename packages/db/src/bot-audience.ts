import { createHash, randomUUID } from "node:crypto";
import type { Actor, BotAudience, ChangeAudience } from "@rakazo/contracts";
import { TeamProfileSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "./client.js";
import {
  ChatRevisionConflict,
  chatRevision,
  sharedFields,
  sharingPending,
  teamDefinition,
  teamPermissions,
} from "./member-chats.js";
import { runAsSystem } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { addColleague, lockSpaceMember, spaceMembershipTransaction } from "./space-members.js";

// Hold the caller's membership through archive or restore. Departure transfers
// the team definition without changing the owner of the original computer.
export async function lockTeamBotManager(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM space_members m JOIN bots b ON b."spaceId" = m."spaceId"
    WHERE m."spaceId" = ${actor.spaceId} AND m."userId" = ${actor.userId}
      AND b.id = ${botId} AND b."teamMaintainerId" IS NOT NULL AND NOT b."deletionPending"
      AND (b."teamMaintainerId" = m."userId" OR m.role = 'owner')
    FOR SHARE OF m`;
  if (!rows.length) throw new IsolationError();
}

export async function botAudience(
  prisma: PrismaClient,
  viewer: Pick<Actor, "spaceId" | "userId">,
  input: { spaceId: string; botId: string } | ChangeAudience,
): Promise<BotAudience> {
  const { spaceId, userId } = viewer;
  const { botId } = input;
  if (input.spaceId !== spaceId) throw new IsolationError();
  const mayEnroll = "change" in input && input.change.kind === "assign";
  return runAsSystem("authorize team administration without opening personal bot settings", () =>
    spaceMembershipTransaction(prisma, mayEnroll, async (tx) => {
      const me = await lockSpaceMember(tx, viewer);
      await tx.$queryRaw`SELECT id FROM bots WHERE id=${botId} AND "spaceId"=${spaceId} FOR NO KEY UPDATE`;
      async function read(lockHistory = false): Promise<BotAudience> {
        const bot = await tx.bot.findFirst({
          where: { id: botId, spaceId, archivedAt: null, deletionPending: false },
          select: {
            ...sharedFields,
            teamThread: lockHistory && { select: { id: true } },
            computerSwitching: true,
            computer: { select: { scope: true } },
          },
        });
        if (!bot) throw new IsolationError();
        const team = Boolean(bot.teamMaintainerId || bot.teamAccessKey);
        const maintainerId = bot.teamMaintainerId ?? bot.userId;
        const rights = teamPermissions(bot, userId, me.owner);
        if (
          maintainerId !== userId &&
          (!team || !(rights.manager || (rights.editor && bot.teamAccessKey)))
        )
          throw new IsolationError();
        if (bot.teamThread) {
          // First opens take the bot lock. Existing sends and uploads lock the thread
          // and may need the Space row we hold, so ask for a retry instead of waiting.
          const locked = await tx.$queryRaw<unknown[]>`SELECT id FROM threads
            WHERE id=${bot.teamThread.id} FOR SHARE SKIP LOCKED`;
          if (!locked.length) throw new ChatRevisionConflict("Access changed. Review it again.");
        }
        const history = await tx.thread.findFirst({
          where: {
            teamBotId: botId,
            OR: [{ messages: { some: {} } }, { memberArtifacts: { some: {} } }],
          },
          select: { id: true },
        });
        const memory = await tx.teamNote.findFirst({
          where: { spaceId, botId },
          orderBy: { revision: "desc" },
          select: { content: true },
        });
        const group = await tx.chatGroupMember.findFirst({
          where: { botId },
          select: { botId: true },
        });
        const restriction = bot.computerSwitching
          ? "switching"
          : group
            ? "group"
            : bot.computer?.scope === "team"
              ? "team"
              : null;
        const people = await tx.spaceMember.findMany({
          where: { spaceId },
          select: { id: true, role: true },
          orderBy: { id: "asc" },
        });
        const computers = await tx.computer.findMany({
          where: { memberThread: { memberBotId: botId } },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        const revision = createHash("sha256")
          .update(
            JSON.stringify([chatRevision(teamDefinition(bot)), people, restriction, computers]),
          )
          .digest("hex");
        return {
          spaceId,
          botId,
          revision,
          maintainerId,
          profile: TeamProfileSchema.parse(teamDefinition(bot)),
          audience: team ? (bot.teamRestricted ? "selected" : "everyone") : "personal",
          paused: team && !bot.teamAccessKey,
          selected: bot.teamMemberIds,
          editors: bot.teamEditorIds,
          sharedChat: bot.sharedChat,
          privateComputers: computers.length,
          canManage: rights.manager,
          hasHistory: Boolean(history),
          hasMemory: Boolean(memory?.content),
          spaceRole: bot.teamSpaceRole === "editor" ? "editor" : "user",
          restriction,
        };
      }
      if (!("change" in input)) return read();
      const { change } = input;
      // A first message or note must prompt a new disclosure when widening access,
      // without invalidating unrelated actions such as returning to private chats.
      const addsPeople =
        change.kind === "add" ||
        change.kind === "assign" ||
        (change.kind === "audience" && change.audience === "everyone") ||
        change.kind === "resume";
      const current = await read(addsPeople && input.existingContent !== "history");
      if (input.revision !== current.revision)
        throw new ChatRevisionConflict("Access changed. Review it again.");
      if (await sharingPending(tx)) throw new IsolationError();
      if (
        (current.hasHistory &&
          (addsPeople || (change.kind === "mode" && change.sharedChat)) &&
          input.existingContent !== "history") ||
        (addsPeople && current.hasMemory && !input.existingContent)
      )
        throw new ChatRevisionConflict(
          "Review the existing shared content before granting access.",
        );
      if (!current.canManage && change.kind !== "definition") throw new IsolationError();
      const personal = current.audience === "personal";
      if (personal && change.kind !== "audience") throw new IsolationError();
      const data: Prisma.BotUpdateInput = {
        teamAccessVersion: { increment: 1 },
        teamMaintainerId: current.maintainerId,
        teamProfile: current.profile,
      };
      switch (change.kind) {
        case "mode": {
          if (current.paused) throw new IsolationError();
          if (change.sharedChat === current.sharedChat) return current;
          if (change.sharedChat && (change.deleteComputers ?? 0) !== current.privateComputers)
            throw new ChatRevisionConflict("Access changed. Review it again.");
          // Serialize with sends in either mode. A private question cannot block the team.
          await tx.$queryRaw`SELECT id FROM threads WHERE "botId"=${botId} OR "memberBotId"=${botId} OR "teamBotId"=${botId} ORDER BY id FOR UPDATE`;
          if (
            current.restriction === "switching" ||
            (await tx.taughtSkill.findFirst({
              where: { botId, status: "recording" },
              select: { id: true },
            })) ||
            (await tx.run.findFirst({
              where: {
                botId,
                thread: { groupId: null },
                OR: [
                  { status: { in: ["queued", "leased", "running", "waiting_limit"] } },
                  {
                    status: { in: ["waiting_input", "waiting_takeover"] },
                    thread: { teamBotId: botId },
                  },
                ],
              },
              select: { id: true },
            }))
          )
            throw new ChatRevisionConflict(
              "Finish active work or teaching before switching chats.",
            );
          data.sharedChat = change.sharedChat;
          data.teamAccessKey = randomUUID();
          break;
        }
        case "role": {
          if (!current.sharedChat || current.paused) throw new IsolationError();
          if (current.audience === "everyone") {
            if (change.userId) throw new IsolationError();
            data.teamSpaceRole = change.role;
          } else {
            if (!change.userId || !current.selected.includes(change.userId))
              throw new IsolationError();
            const editors = new Set(current.editors);
            if (change.role === "editor") editors.add(change.userId);
            else editors.delete(change.userId);
            data.teamEditorIds = [...editors];
          }
          break;
        }
        case "audience":
          if (change.audience === current.audience) return current;
          if (change.audience === "selected" && current.restriction)
            throw new ChatRevisionConflict(
              "Use a private computer and remove the bot from groups first.",
            );
          if (personal) data.teamAccessKey = randomUUID();
          data.teamRestricted = change.audience === "selected";
          data.teamMemberIds = [];
          break;
        case "add":
        case "remove": {
          if (current.audience !== "selected" || change.userId === current.maintainerId)
            throw new IsolationError();
          const member = await tx.spaceMember.findUnique({
            where: { spaceId_userId: { spaceId, userId: change.userId } },
          });
          if (!member || member.role === "owner") throw new IsolationError();
          const selected = new Set(current.selected);
          if (change.kind === "add") selected.add(change.userId);
          else selected.delete(change.userId);
          data.teamMemberIds = [...selected];
          break;
        }
        case "assign":
          if (current.paused || current.sharedChat) throw new IsolationError();
          await addColleague(tx, me, change.userId);
          if (current.audience === "selected") data.teamMemberIds = { push: change.userId };
          else data.teamSpaceRole = "user";
          break;
        case "definition":
          // Administrative edits never change a personal bot's prompt or tool access.
          data.teamProfile = change.profile;
          break;
        case "pause":
          data.teamAccessKey = null;
          break;
        case "resume":
          if (!current.paused) throw new IsolationError();
          data.teamAccessKey = randomUUID();
          break;
      }
      await tx.bot.update({ where: { id: botId }, data });
      return read();
    }),
  );
}

export async function requiresTeamAccess(prisma: PrismaClient) {
  const [team] = await runAsSystem(
    "check team access before restoring an older reader",
    () => prisma.$queryRaw<Array<{ required: boolean }>>`
    SELECT EXISTS (SELECT FROM public.bots b WHERE to_jsonb(b)->>'sharedChat' = 'true' OR "teamRestricted"
      OR ("teamMaintainerId" IS NOT NULL AND ("teamMaintainerId" <> "userId"
        OR "teamProfile" IS DISTINCT FROM jsonb_build_object(
          'name', name, 'title', title, 'description', description,
          'role', role, 'instructions', instructions, 'color', color))))
      OR EXISTS (SELECT FROM public.member WHERE role = 'guest')
      OR EXISTS (SELECT FROM public.computers WHERE "scopeKey" LIKE 'team:member:%')
      AS required`,
  );
  return team?.required === true;
}
