import { createHash, randomUUID } from "node:crypto";
import type { ComputerMode } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { lockMemberGrant } from "./member-chats.js";
import { isInteractiveTransaction, runAsSystem, runAsSystemInTransaction } from "./row-security.js";
import { IsolationError } from "./scope.js";
import { withTransactionRetry } from "./transaction-retry.js";

export type { ComputerMode } from "@rakazo/contracts";

export async function hasUnconfirmedComputerStops(
  prisma: PrismaClient,
  memberToolsSchema: boolean,
) {
  // The rollback planner also runs against databases from before member cleanup existed.
  const unconfirmed = memberToolsSchema
    ? Prisma.sql`AND NOT (scope = 'member' AND "memberCleanup" IS NULL
        AND "suspensionReason" IS NOT DISTINCT FROM 'withdrawn')`
    : Prisma.empty;
  const [computer] = await runAsSystem(
    "verify rollback-safe computer state",
    () => prisma.$queryRaw<Array<{ pending: boolean }>>`
      SELECT EXISTS (
        SELECT FROM public.computers
        WHERE "stopRequestedAt" IS NOT NULL OR state IN ('quarantined', 'restoring')
          OR (state = 'needs_recovery' ${unconfirmed})
      ) AS pending`,
  );
  return computer?.pending !== false;
}

export function parseComputerMode(scope: string): ComputerMode {
  if (scope === "member") return "dedicated";
  if (scope === "team" || scope === "dedicated") return scope;
  throw new Error(`Unknown computer scope: ${scope}`);
}

export function computerScopeKey(mode: ComputerMode, spaceId: string, botId?: string) {
  if (mode === "team") return `team:${spaceId}`;
  if (!botId) throw new Error("Dedicated computers require a bot id");
  return `bot:${botId}`;
}

/** Serialize a deferred archive stop with restore, without holding a lock during provider I/O. */
export async function lockDedicatedComputer(tx: Prisma.TransactionClient, computerId: string) {
  const [computer] = await tx.$queryRaw<{ state: string; stopRequestedAt: Date | null }[]>`
    SELECT state, "stopRequestedAt" FROM computers
    WHERE id = ${computerId} AND scope = 'dedicated' FOR UPDATE
  `;
  return computer;
}

export function memberTeamKey(spaceId: string, userId: string) {
  return (
    "team:member:" +
    createHash("sha256")
      .update(JSON.stringify([spaceId, userId]))
      .digest("hex")
      .slice(0, 32)
  );
}

export function computerHomeKey(mode: ComputerMode, spaceId: string, botId?: string) {
  if (mode === "team") return `team-${spaceId}`;
  if (!botId) throw new Error("Dedicated computers require a bot id");
  return botId;
}

type ComputerDb = Pick<PrismaClient, "computer">;
type ComputerTx = Pick<Prisma.TransactionClient, "computer" | "$queryRaw">;
type ComputerClient = ComputerDb & Partial<Pick<PrismaClient, "$transaction" | "$queryRaw">>;
type RestoreTx = ComputerTx & Pick<Prisma.TransactionClient, "bot">;
type RestoreClient = ComputerClient & Pick<PrismaClient, "bot">;
type ExecutionLeaseDb = Pick<PrismaClient, "computerExecutionLease">;

/**
 * Per-user ceiling on Computer records that still back a live bot, or 0 when unset.
 *
 * Each Computer row becomes a sandbox container once provisioned, so an unbounded
 * record count means an unbounded container fleet for one user. A team computer is
 * one row per space shared by its bots and counts once, not per bot.
 */
export function resolveMaxComputersPerUser(
  value = process.env.SANDBOX_MAX_COMPUTERS_PER_USER,
): number {
  if (value === undefined || value.trim() === "" || value.trim() === "0") return 0;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      "SANDBOX_MAX_COMPUTERS_PER_USER must be a positive integer, or 0 for no configured cap",
    );
  }
  return limit;
}

export class ComputerLimitError extends Error {
  constructor(limit: number) {
    super(`User computer limit (${limit}) reached`);
    this.name = "ComputerLimitError";
  }
}

/**
 * Computers linked to live bots and all member computers. Retiring member
 * computers lose their thread link before cleanup frees their quota slot.
 *
 * excludeBotId drops one bot's current reference: a bot being re-linked to a
 * new computer in the same transaction leaves its old row behind, so that
 * intermediate reference must not count against the final live set.
 */
async function countInUseComputersForUser(
  prisma: ComputerDb,
  userId: string,
  excludeBotId?: string,
): Promise<number> {
  const count = () =>
    prisma.computer.count({
      where: {
        userId,
        OR: [
          {
            bots: {
              some: excludeBotId
                ? { archivedAt: null, id: { not: excludeBotId } }
                : { archivedAt: null },
            },
          },
          { scope: "member" },
        ],
      },
    });
  const reason = "computer quota across the user's Spaces";
  return isInteractiveTransaction(prisma)
    ? runAsSystemInTransaction(prisma, reason, count)
    : runAsSystem(reason, count);
}

/**
 * Serialize existence check + in-use count + Computer create for one user.
 * Seed 1 keeps this keyspace apart from lockSpaceForContentCreation (seed 0).
 */
async function lockUserForComputerQuota(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))::text AS "lock"
  `);
}

/**
 * Refuse a restore that would push a user past the cap.
 *
 * A restore re-links the bot to its Computer row, which reactivates the quota
 * if that row was only referenced by archived bots (the dedicated case; a team
 * row shared with live bots keeps counting). Throws ComputerLimitError when the
 * restore would exceed the configured SANDBOX_MAX_COMPUTERS_PER_USER.
 */
export async function assertComputerQuotaForRestore(
  prisma: ComputerDb,
  input: { userId: string; computerId: string },
): Promise<void> {
  const limit = resolveMaxComputersPerUser();
  if (limit <= 0) return;
  // If another live bot already references this row (team computer shared
  // across the space), restoring this bot adds nothing to the count.
  const alreadyLive = await prisma.computer.count({
    where: {
      id: input.computerId,
      bots: { some: { archivedAt: null } },
    },
  });
  if (alreadyLive > 0) return;
  const inUse = await countInUseComputersForUser(prisma, input.userId);
  if (inUse >= limit) throw new ComputerLimitError(limit);
}

/**
 * Unarchive a bot while holding the same per-user quota lock as create.
 *
 * Concurrent restores of archived bots on distinct computers can both pass an
 * unlocked count when one slot remains; the lock covers count + archivedAt
 * clear so only one of those restores can consume the last slot.
 */
export async function restoreBotUnderComputerQuota(
  prisma: RestoreClient,
  input: { userId: string; botId: string; computerId: string },
): Promise<void> {
  const limit = resolveMaxComputersPerUser();

  async function restore(tx: RestoreTx) {
    if (limit > 0) {
      await lockUserForComputerQuota(tx, input.userId);
      await assertComputerQuotaForRestore(tx, input);
    }
    await tx.bot.update({ where: { id: input.botId }, data: { archivedAt: null } });
  }

  if (isTransactionClient(prisma)) {
    return restore(prisma as RestoreTx);
  }
  if (limit <= 0) {
    await prisma.bot.update({ where: { id: input.botId }, data: { archivedAt: null } });
    return;
  }
  if (typeof prisma.$transaction === "function") {
    return withTransactionRetry(() => prisma.$transaction!((tx) => restore(tx)));
  }
  throw new Error("Computer quota enforcement requires a Prisma transaction");
}

/** Expire leases as fencing tombstones so the next acquire increments fence. */
export async function expireComputerExecutionLeases(
  prisma: ExecutionLeaseDb,
  where: Prisma.ComputerExecutionLeaseWhereInput,
): Promise<void> {
  await prisma.computerExecutionLease.updateMany({
    where,
    data: { expiresAt: new Date(0) },
  });
}

function upsertComputerRecord(
  prisma: ComputerDb,
  input: {
    mode: ComputerMode;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
  scopeKey: string,
) {
  return prisma.computer.upsert({
    where: { scopeKey },
    create: {
      spaceId: input.spaceId,
      userId: input.userId,
      scope: input.mode,
      scopeKey,
      homeKey: scopeKey.startsWith("team:member:")
        ? `team-${scopeKey.slice("team:member:".length)}`
        : computerHomeKey(input.mode, input.spaceId, input.botId),
      kind: input.kind,
    },
    update: {},
  });
}

async function existingTeamKey(
  prisma: ComputerDb,
  input: Parameters<typeof upsertComputerRecord>[1],
  scopeKey: string,
) {
  if (input.mode !== "team" || scopeKey !== computerScopeKey("team", input.spaceId))
    return scopeKey;
  const alternate = memberTeamKey(input.spaceId, input.userId);
  return (await prisma.computer.findUnique({
    where: { scopeKey: alternate },
    select: { id: true },
  }))
    ? alternate
    : scopeKey;
}

async function ensureComputerRecordWithQuota(
  tx: ComputerTx,
  input: {
    mode: ComputerMode;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
  limit: number,
  scopeKey: string,
) {
  await lockUserForComputerQuota(tx, input.userId);
  scopeKey = await existingTeamKey(tx, input, scopeKey);
  // Only a new row consumes quota: the upsert below reuses the existing team
  // computer on every bot created in that space, and reusing it with the count
  // already at the cap would wrongly refuse a second bot on a shared computer.
  const existing = await tx.computer.findUnique({
    where: { scopeKey },
    select: { id: true },
  });
  if (!existing) {
    // The bot being linked to this new computer is part of this same
    // transaction; its old or intermediate reference is leaving the live set
    // when this link commits. Exclude this bot's current reference so a
    // transaction that ends with exactly one active computer is not refused
    // at cap 1 (createBot links the team computer first, then re-links the
    // bot to the new dedicated one; setBotComputer switches the same way).
    // References from other active bots still count: a team computer another
    // live bot keeps using stays in-use after the re-link.
    const inUse = await countInUseComputersForUser(tx, input.userId, input.botId);
    // The new row itself will be referenced by this bot after the link, so
    // the post-transaction set is one more than the remaining live set.
    if (inUse + 1 > limit) throw new ComputerLimitError(limit);
  }
  return upsertComputerRecord(tx, input, scopeKey);
}

function isTransactionClient(prisma: ComputerClient): prisma is ComputerTx {
  return isInteractiveTransaction(prisma);
}

export async function ensureComputerRecord(
  prisma: ComputerClient,
  input: {
    mode: ComputerMode;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
) {
  const limit = resolveMaxComputersPerUser();
  const scopeKey = computerScopeKey(input.mode, input.spaceId, input.botId);
  const ensure = (key: string) => ensureScopedComputer(prisma, input, limit, key);
  if (input.mode !== "team") return ensure(scopeKey);
  // Preserve an existing owner's disk. A teammate's bots share only that teammate's disk.
  const memberKey = memberTeamKey(input.spaceId, input.userId);
  const computer = await ensure(scopeKey);
  if (computer.userId && computer.userId !== input.userId) return ensure(memberKey);
  return computer;
}

async function ensureScopedComputer(
  prisma: ComputerClient,
  input: Parameters<typeof upsertComputerRecord>[1],
  limit: number,
  scopeKey: string,
) {
  if (limit <= 0) {
    const key = await existingTeamKey(prisma, input, scopeKey);
    return upsertComputerRecord(prisma, input, key);
  }

  // Cap is set: hold a per-user advisory lock across find + count + create so
  // concurrent creates for different spaces cannot both pass the check.
  if (isTransactionClient(prisma)) {
    return ensureComputerRecordWithQuota(prisma, input, limit, scopeKey);
  }
  if (typeof prisma.$transaction === "function") {
    return withTransactionRetry(() =>
      prisma.$transaction!((tx) => ensureComputerRecordWithQuota(tx, input, limit, scopeKey)),
    );
  }
  throw new Error("Computer quota enforcement requires a Prisma transaction");
}

// A private computer is referenced only by its member thread. A retired home
// must never be reconstructed from a bot id, even on immediate re-enrollment.
export async function ensureMemberComputer(
  prisma: PrismaClient,
  viewer: { spaceId: string; userId: string },
  botId: string,
  grant: string,
  kind: string,
) {
  if (kind === "desktop" || kind === "none") return null;
  const { spaceId, userId } = viewer;
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // Serialize the deletion preview check with allocation, before taking bot and thread locks.
      await tx.$queryRaw`SELECT id FROM spaces WHERE id=${spaceId} FOR KEY SHARE`;
      const [bot] = await tx.$queryRaw<{ computerSwitching: boolean }[]>`
      SELECT "computerSwitching" FROM bots WHERE id=${botId} AND "spaceId"=${spaceId}
      AND "teamAccessKey" IS NOT NULL AND NOT "sharedChat" AND "archivedAt" IS NULL
      FOR SHARE`;
      if (!bot) throw new IsolationError();
      const thread = await tx.thread.findFirst({
        where: { spaceId, userId, memberBotId: botId, memberGrant: grant },
        select: { id: true, memberBot: { select: { computer: { select: { kind: true } } } } },
      });
      if (!thread) throw new IsolationError();
      if (
        bot.computerSwitching ||
        !thread.memberBot?.computer ||
        ["desktop", "none"].includes(thread.memberBot.computer.kind)
      )
        return null;
      await lockMemberGrant(tx, viewer, thread.id, grant);
      const memberThreadId = thread.id;
      const existing = await tx.computer.findUnique({ where: { memberThreadId } });
      if (existing) {
        if (
          existing.userId !== userId ||
          existing.spaceId !== spaceId ||
          existing.scope !== "member" ||
          existing.kind === "desktop"
        )
          throw new IsolationError();
        return existing.memberCleanup ? null : existing;
      }
      const limit = resolveMaxComputersPerUser();
      if (limit > 0) {
        await lockUserForComputerQuota(tx, userId);
        if ((await countInUseComputersForUser(tx, userId)) >= limit)
          throw new ComputerLimitError(limit);
      }
      return tx.computer.create({
        data: {
          spaceId,
          userId,
          scope: "member",
          memberThreadId,
          scopeKey: `member:${memberThreadId}`,
          homeKey: `member-${randomUUID()}`,
          kind,
        },
      });
    }),
  );
}
