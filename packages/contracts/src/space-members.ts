import * as z from "zod";
import { BotAvatarValueSchema } from "./bot-avatar.js";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "./bot-settings.js";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  BotRoleSchema,
} from "./domain.js";
import { Id } from "./ids.js";

const Person = z.object({ userId: Id, name: z.string() });
export const SpaceMembersSchema = z.object({
  spaceId: Id,
  name: z.string(),
  owner: z.boolean(),
  userId: Id,
  people: z.array(
    Person.extend({
      owner: z.boolean(),
      privateComputers: z.number().int().optional(),
      computerRevision: z.string().optional(),
    }),
  ),
  colleagues: z.array(Person),
  openInvites: z.number().int(),
  canEmail: z.boolean(),
  canShare: z.boolean(),
  managedBots: z.array(
    z.object({
      botId: Id,
      name: z.string(),
      paused: z.boolean(),
      archived: z.boolean().optional(),
    }),
  ),
});
export type SpaceMembers = z.infer<typeof SpaceMembersSchema>;
export const InviteToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const SpaceInvitationSchema = z.object({
  spaceId: Id,
  name: z.string(),
  inviter: z.string(),
  joined: z.boolean(),
});
export type SpaceInvitation = z.infer<typeof SpaceInvitationSchema>;
export function spaceInviteToken(link: string) {
  return InviteToken.safeParse(link.trim().split("#/join/").at(-1)).data;
}

export const TeamProfileSchema = z.object({
  name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH),
  title: z.string().max(BOT_TITLE_MAX_LENGTH),
  description: z.string().max(BOT_DESCRIPTION_MAX_LENGTH),
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH),
  role: BotRoleSchema,
  color: BotAvatarValueSchema,
});
export type TeamProfile = z.infer<typeof TeamProfileSchema>;
export const BotAudienceSchema = z.object({
  botId: Id,
  spaceId: Id,
  revision: z.string(),
  maintainerId: Id,
  profile: TeamProfileSchema,
  audience: z.enum(["personal", "everyone", "selected"]),
  paused: z.boolean(),
  selected: z.array(Id),
  sharedChat: z.boolean().optional(),
  privateComputers: z.number().int().optional(),
  hasHistory: z.boolean().optional(),
  hasMemory: z.boolean().optional(),
  editors: z.array(Id).optional(),
  canManage: z.boolean().optional(),
  spaceRole: z.enum(["user", "editor"]),
  restriction: z.enum(["group", "team", "switching"]).nullable(),
});
export type BotAudience = z.infer<typeof BotAudienceSchema>;
export const ChangeAudienceSchema = z.object({
  botId: Id,
  spaceId: Id,
  revision: z.string().length(64),
  existingContent: z.enum(["memory", "history"]).optional(),
  change: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("audience"), audience: z.enum(["everyone", "selected"]) }),
    z.object({
      kind: z.literal("mode"),
      sharedChat: z.boolean(),
      deleteComputers: z.number().int().optional(),
    }),
    z.object({ kind: z.literal("role"), userId: Id.optional(), role: z.enum(["user", "editor"]) }),
    z.object({ kind: z.literal("add"), userId: Id }),
    z.object({ kind: z.literal("remove"), userId: Id }),
    z.object({ kind: z.literal("assign"), userId: Id }),
    z.object({ kind: z.literal("definition"), profile: TeamProfileSchema }),
    z.object({ kind: z.literal("pause") }),
    z.object({ kind: z.literal("resume") }),
  ]),
});
export type ChangeAudience = z.infer<typeof ChangeAudienceSchema>;

export const TeamMemoryInput = z.object({ spaceId: Id, botId: Id.optional() });
export const TeamMemorySchema = z.object({
  revision: z.number().int(),
  content: z.string(),
  editable: z.boolean(),
  suggestions: z.array(z.object({ id: Id, sentence: z.string() })),
});
export type TeamMemory = z.infer<typeof TeamMemorySchema>;
export const TeamMemoryChange = TeamMemoryInput.extend({
  action: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("save"),
      revision: z.number().int().nonnegative(),
      content: z.string().max(32000),
    }),
    z.object({
      kind: z.literal("approve"),
      id: Id,
      sentence: z.string().trim().min(1).max(300).optional(),
    }),
    z.object({ kind: z.literal("decline"), id: Id }),
  ]),
});
export type TeamMemoryChange = z.infer<typeof TeamMemoryChange>;

export function teamPeople(members: SpaceMembers, bot: BotAudience) {
  const people = members.people.map((p) => ({
    ...p,
    maintainer: p.userId === bot.maintainerId,
    selected: bot.selected.includes(p.userId),
  }));
  const managers = people.filter((p) => p.maintainer || p.owner);
  const audience = people.filter(
    (p) => p.maintainer || p.owner || bot.audience === "everyone" || p.selected,
  );
  const canEdit = (p: (typeof people)[number]) =>
    p.maintainer ||
    p.owner ||
    (bot.audience === "everyone" ? bot.spaceRole === "editor" : bot.editors?.includes(p.userId));
  return {
    editors: audience
      .filter(canEdit)
      .map((p) => p.name)
      .join(", "),
    users: audience
      .filter((p) => !canEdit(p))
      .map((p) => p.name)
      .join(", "),
    managers,
    others: people.filter((p) => !p.maintainer && !p.owner),
  };
}
