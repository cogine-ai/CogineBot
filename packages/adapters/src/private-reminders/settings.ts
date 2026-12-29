import { createHash, randomUUID } from "node:crypto";
import type { PrivateReminderChange, PrivateReminders } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { ChatRevisionConflict, IsolationError, privateOwnerThread } from "@rakazo/db";
import { z } from "zod";
import { availableReminderSources } from "../native-connectors/private-reminders.js";

export type Owner = { userId: string; spaceId: string };
export const Assistant = z.object({
  revision: z.string().default(""),
  botId: z.string().nullable().default(null),
  generation: z.number().default(-1),
  enabled: z.boolean().default(false),
  locale: z.string().default("en"),
  sources: z
    .array(z.object({ key: z.string(), connectionId: z.string(), since: z.number() }))
    .default([]),
});
export type Assistant = z.infer<typeof Assistant>;
type Store = Pick<
  Prisma.TransactionClient,
  "spaceMember" | "thread" | "bot" | "connection" | "actionApprovalRule" | "$queryRaw"
>;

export async function privateAssistantTarget(store: Store, owner: Owner, botId: string) {
  const { spaceId, userId } = owner;
  const bot = await store.bot.findFirst({
    where: {
      id: botId,
      spaceId,
      userId,
      archivedAt: null,
      deletionPending: false,
      teamAccessKey: null,
      teamMaintainerId: null,
      sharedChat: false,
    },
    select: { privateReminderGeneration: true, thread: { select: { id: true } } },
  });
  if (!bot?.thread) return null;
  const scope = { spaceId, userId, botId, threadId: bot.thread.id };
  if (!(await store.thread.findFirst({ where: privateOwnerThread(scope), select: { id: true } })))
    return null;
  return { ...scope, generation: bot.privateReminderGeneration };
}

async function loadSettings(store: Store, owner: Owner, botId: string) {
  const { spaceId, userId } = owner;
  const target = await privateAssistantTarget(store, owner, botId);
  if (!target) return null;
  const member = await store.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId, userId } },
    select: { id: true, primaryAssistant: true },
  });
  if (!member) return null;
  const current = Assistant.parse(member.primaryAssistant);
  const primary = current.botId === botId && current.generation === target.generation;
  const enabled = primary && current.enabled;
  const sources = enabled ? await availableReminderSources(store, owner) : [];
  const previous =
    !primary && current.enabled && current.botId
      ? await privateAssistantTarget(store, owner, current.botId)
      : null;
  const view: PrivateReminders = {
    replacesReminders: previous?.generation === current.generation,
    revision: createHash("sha256")
      .update(JSON.stringify([member.id, botId, target.generation, current.revision]))
      .digest("hex"),
    primary,
    enabled,
    sources: sources.map(({ key, kind, account }) => ({
      key,
      kind,
      name: account.displayName,
      selected: current.sources.some((item) => item.key === key),
    })),
  };
  return { view, current, target, sources };
}

export async function readPrivateReminders(store: Store, owner: Owner, botId: string) {
  return (await loadSettings(store, owner, botId))?.view ?? null;
}

export async function changePrivateReminders(
  prisma: PrismaClient,
  owner: Owner,
  input: { botId: string; revision: string; change: PrivateReminderChange },
  now = new Date(),
) {
  const { userId, spaceId } = owner;
  const { botId, change } = input;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId"=${spaceId} AND "userId"=${userId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM bots WHERE id=${botId} AND "spaceId"=${spaceId} AND "userId"=${userId} FOR SHARE`;
    const loaded = await loadSettings(tx, owner, botId);
    if (!loaded) throw new IsolationError();
    const { view: before, target } = loaded;
    if (before.revision !== input.revision)
      throw new ChatRevisionConflict("Reminder settings changed.");
    const where = { spaceId_userId: { spaceId, userId } };
    let settings = loaded.current;
    if (change.kind === "primary") {
      if (before.primary === change.value) return before;
      settings = Assistant.parse(change.value ? { botId, generation: target.generation } : {});
    } else {
      if (!before.primary) throw new IsolationError();
      if (change.kind === "enabled") {
        if (change.value === settings.enabled) return before;
        settings.enabled = change.value;
        settings.locale = change.locale;
        settings.sources = [];
      } else {
        const source = loaded.sources.find((item) => item.key === change.key);
        if (!settings.enabled || !source) throw new IsolationError();
        if (settings.sources.some((item) => item.key === source.key) === change.value)
          return before;
        settings.sources = settings.sources.filter(
          (s) => s.key !== change.key && before.sources.some((current) => current.key === s.key),
        );
        if (change.value)
          settings.sources.push({
            key: source.key,
            connectionId: source.account.id,
            since: now.getTime(),
          });
      }
    }
    settings.revision = randomUUID();
    await tx.spaceMember.update({
      where,
      data: { primaryAssistant: settings, nextReminderAt: settings.enabled ? now : null },
    });
    const saved = await readPrivateReminders(tx, owner, botId);
    if (!saved) throw new IsolationError();
    return saved;
  });
}
