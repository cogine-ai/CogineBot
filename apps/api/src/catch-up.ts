import { ORPCError } from "@orpc/server";
import type {
  Actor,
  CatchUpAcknowledgement,
  CatchUpBrief,
  CatchUpQuery,
  CatchUpSelection,
} from "@rakazo/contracts";
import { advanceBriefReads } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { privateOwnerThread, runAsTenant } from "@rakazo/db";
import * as z from "zod";
import { fingerprint, readCatchUpFacts } from "./catch-up-facts.js";
import { visibleSpaceMemberships } from "./visible-space-memberships.js";

const DAY = 86400000;
// There is no global commit order across messages, files and runs. Retain exact
// identities so even an older timestamp arriving after acknowledgement is new.
const stateSchema = z.strictObject({
  lastSeenAt: z.number().int().nonnegative().optional(),
  start: z.number().int().nonnegative().optional(),
  seen: z.record(z.string(), z.number().int()).default({}),
  reviewed: z.array(z.string()).default([]),
});
function stale(): never {
  throw new ORPCError("CONFLICT", { message: "Refresh the brief before confirming it." });
}

async function memberships(
  prisma: Pick<Prisma.TransactionClient, "spaceMember">,
  actor: Actor,
  query: CatchUpQuery,
) {
  const joined = await prisma.spaceMember.findMany({
    where: { userId: actor.userId, space: { deletingAt: null } },
    select: {
      id: true,
      spaceId: true,
      organizationId: true,
      catchUpState: true,
      member: { select: { role: true } },
      space: { select: { name: true, isDefault: true, createdByUserId: true } },
    },
    orderBy: { spaceId: "asc" },
  });
  const scope = query.scope;
  const selected = visibleSpaceMemberships(joined, actor.spaceId, actor.userId).filter(
    (m) => scope.mode === "all" || m.spaceId === scope.spaceId,
  );
  if (!selected.length) throw new ORPCError("NOT_FOUND");
  return selected;
}

async function snapshot(prisma: PrismaClient, actor: Actor, query: CatchUpQuery) {
  const now = Date.now();
  const mode = query.windowMode ?? "since_last_seen";
  const members = await memberships(prisma, actor, query);
  const brief: CatchUpBrief = {
    scope: query.scope,
    window: { mode, to: new Date(now).toISOString(), spaces: [] },
    snapshotToken: null,
    isSeen: true,
    isQuiet: true,
    needsYou: [],
    delivered: [],
    inProgress: [],
    records: [],
    handled: [],
    quietSummary: { count: 0, timestamps: [] },
    partialErrors: [],
  };
  const receipts = [];
  for (const member of members) {
    const { spaceId } = member;
    const state = stateSchema.parse(member.catchUpState);
    const from =
      mode === "last_24h" ? now - DAY : Math.max(state.start ?? now - DAY, now - 7 * DAY);
    const owner = { spaceId, userId: actor.userId };
    const facts = await runAsTenant(owner, () =>
      readCatchUpFacts(prisma, owner, new Date(from), new Set(state.reviewed)),
    );
    brief.window.spaces.push({
      spaceId,
      name: member.space.name,
      from: new Date(from).toISOString(),
      lastSeenAt: state.lastSeenAt ? new Date(state.lastSeenAt).toISOString() : null,
    });
    brief.partialErrors.push(...facts.errors);
    for (const { key, occurredAt } of facts.quiet) {
      if (mode !== "last_24h" && Object.hasOwn(state.seen, key)) continue;
      brief.quietSummary.count++;
      brief.quietSummary.timestamps.push(occurredAt);
    }
    for (const { section, item } of facts.items) {
      const seen = Object.hasOwn(state.seen, item.itemKey);
      if (!seen) brief.isSeen = false;
      // New arrivals, unresolved decisions and active work are independent.
      if (
        mode === "last_24h" ||
        !seen ||
        section === "needsYou" ||
        section === "inProgress" ||
        section === "handled"
      )
        brief[section].push(item);
    }
    receipts.push({
      member,
      state,
      from,
      keys: [
        ...facts.items.map(({ item }) => item.itemKey),
        ...facts.quiet.map(({ key }) => key),
      ].sort(),
    });
  }
  for (const group of [
    brief.needsYou,
    brief.inProgress,
    brief.records,
    brief.delivered,
    brief.handled,
  ])
    group.sort(
      (a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.itemKey.localeCompare(b.itemKey),
    );
  brief.quietSummary.timestamps = brief.quietSummary.timestamps.sort().reverse().slice(0, 40);
  if (brief.partialErrors.length) brief.isSeen = false;
  else
    brief.snapshotToken = fingerprint([
      actor.userId,
      actor.spaceId,
      query.scope.mode,
      mode,
      receipts.map(({ member, keys }) => [member, keys]),
    ]);
  brief.isQuiet = brief.isSeen && !brief.needsYou.length && !brief.inProgress.length;
  return { brief, receipts, now };
}

export async function getCatchUp(prisma: PrismaClient, actor: Actor, query: CatchUpQuery) {
  return (await snapshot(prisma, actor, query)).brief;
}

export async function acknowledgeCatchUp(
  prisma: PrismaClient,
  actor: Actor,
  query: CatchUpAcknowledgement,
  itemKey?: string,
) {
  // The client supplies no positions, run IDs or lists of recipients. Re-project
  // the authorized view and compare it before accepting a single write.
  const { brief, receipts, now } = await snapshot(prisma, actor, query);
  if (query.snapshotToken !== brief.snapshotToken) stale();
  const review = brief.needsYou.find(
    (item) => item.itemKey === itemKey && item.kind === "failure_cluster",
  );
  if (itemKey !== undefined && !review?.affectedRunIds?.length) stale();
  await prisma.$transaction(async (tx) => {
    const current = await memberships(tx, actor, query);
    if (fingerprint(current) !== fingerprint(receipts.map((r) => r.member))) stale();
    for (const { member, state, keys, from } of receipts) {
      if (review) {
        if (review.spaceId !== member.spaceId) continue;
        if (!review.affectedRunIds) stale();
        state.reviewed.push(...review.affectedRunIds);
      } else {
        state.start = state.start ?? from;
        state.lastSeenAt = Math.max(now, state.lastSeenAt ?? 0);
        state.seen = advanceBriefReads(state.seen, keys, now, now - 7 * DAY);
      }
      const changed = await tx.spaceMember.updateMany({
        where: {
          id: member.id,
          userId: actor.userId,
          spaceId: member.spaceId,
          catchUpState: { equals: member.catchUpState as Prisma.InputJsonValue },
        },
        data: { catchUpState: state },
      });
      if (changed.count !== 1) stale();
    }
  });
  return { acknowledged: true as const };
}

// Only prepare references. Sending stays in the ordinary private chat composer.
export async function prepareCatchUp(prisma: PrismaClient, actor: Actor, input: CatchUpSelection) {
  const { brief } = await snapshot(prisma, actor, input);
  if (brief.snapshotToken !== input.snapshotToken) stale();
  const selected = new Set(input.itemKeys);
  const items = [
    ...brief.needsYou,
    ...brief.delivered,
    ...brief.inProgress,
    ...brief.records,
    ...brief.handled,
  ].filter((item) => item.spaceId === actor.spaceId && selected.has(item.itemKey));
  if (!items.length || items.length !== input.itemKeys.length) stale();
  const { spaceId, userId } = actor;
  const member = await prisma.spaceMember.findUniqueOrThrow({
    where: { spaceId_userId: { spaceId, userId } },
    select: { primaryAssistant: true },
  });
  const configured = z
    .object({ botId: z.string().nullish(), generation: z.number().optional() })
    .parse(member.primaryAssistant);
  const candidates = await prisma.bot.findMany({
    where: {
      spaceId,
      userId,
      archivedAt: null,
      deletionPending: false,
      teamAccessKey: null,
      teamMaintainerId: null,
      sharedChat: false,
      ...(configured.botId
        ? { id: configured.botId, privateReminderGeneration: configured.generation ?? -1 }
        : { name: { equals: "Chief", mode: "insensitive" } }),
    },
    select: { id: true, name: true, thread: { select: { id: true } } },
    take: 2,
  });
  const bot = candidates[0];
  if (candidates.length !== 1 || !bot?.thread) throw new ORPCError("NOT_FOUND");
  const target = { spaceId, userId, botId: bot.id, threadId: bot.thread.id };
  const allowed = await prisma.thread.findFirst({
    where: privateOwnerThread(target),
    select: { id: true },
  });
  if (!allowed) throw new ORPCError("NOT_FOUND");
  return { botId: bot.id, name: bot.name, threadId: allowed.id, items };
}
