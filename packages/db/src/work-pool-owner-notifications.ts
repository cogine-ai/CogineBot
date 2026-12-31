import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "./client.js";
import { runAsSystem } from "./row-security.js";

export type WorkPoolOwnerNotificationKey = {
  spaceId: string;
  poolId: string;
  itemId: string;
  conclusionVersion: string;
  conclusionKind: string;
  recipientUserId: string;
};

export function workPoolConclusionVersion(input: {
  stageVersion?: string | null;
  headSha?: string | null;
}): string {
  const stage = input.stageVersion?.trim() || "unknown";
  const sha = input.headSha?.trim() || "";
  const raw = sha ? `${stage}:${sha}` : stage;
  return raw.length <= 256 ? raw : `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

export async function resolveWorkPoolConclusionVersion(
  prisma: Pick<PrismaClient, "workPoolItemState">,
  input: {
    spaceId: string;
    poolId: string;
    itemId: string;
    headSha?: string | null;
  },
): Promise<string | null> {
  if (typeof prisma.workPoolItemState?.findUnique !== "function") {
    return input.headSha?.trim() ? workPoolConclusionVersion({ headSha: input.headSha }) : null;
  }
  const state = await runAsSystem("read mirrored work pool stage version", () =>
    prisma.workPoolItemState.findUnique({
      where: {
        spaceId_poolId_itemId: {
          spaceId: input.spaceId,
          poolId: input.poolId,
          itemId: input.itemId,
        },
      },
      select: { stageVersion: true, stage: true },
    }),
  );
  const stageVersion = state?.stageVersion?.trim() || state?.stage?.trim() || null;
  // Fail open when board state has not been mirrored yet and no headSha is supplied,
  // avoiding false cross-stage collisions on a synthetic "unknown" bucket.
  if (!stageVersion && !input.headSha?.trim()) return null;
  return workPoolConclusionVersion({
    stageVersion,
    headSha: input.headSha,
  });
}

export type WorkPoolOwnerNotificationClaim = WorkPoolOwnerNotificationKey & {
  id: string;
  botId: string;
};

const PENDING_CLAIM_STALE_MS = 2 * 60_000;

/**
 * Atomically claims the single owner-facing update slot for a work-pool card conclusion version.
 * Returns `{ claimed: false }` if another Bot or earlier turn already notified the owner for this
 * `(spaceId, poolId, itemId, conclusionVersion, conclusionKind, recipientUserId)`.
 * Reclaims abandoned `pending` rows older than `staleMs` (default 2 minutes) so a worker crash
 * between claim insert and chat/push delivery does not permanently suppress retries.
 */
export async function claimWorkPoolOwnerNotification(
  prisma: Pick<PrismaClient, "workPoolOwnerNotification">,
  input: WorkPoolOwnerNotificationKey & {
    botId: string;
    runId?: string | null;
    staleMs?: number;
  },
): Promise<{ claimed: true; claim: WorkPoolOwnerNotificationClaim } | { claimed: false }> {
  const { botId, runId, staleMs, ...key } = input;
  // The unique conclusion key is stable. Rotate the row ID even when the same run reclaims it.
  const claim = { ...key, botId, id: randomUUID() };
  if (typeof prisma.workPoolOwnerNotification?.createMany !== "function") {
    return { claimed: true, claim };
  }
  const now = new Date();
  const inserted = await prisma.workPoolOwnerNotification.createMany({
    data: [{ ...claim, runId: runId ?? null, pushStatus: "pending", createdAt: now }],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return { claimed: true, claim };
  if (typeof prisma.workPoolOwnerNotification.updateMany !== "function") {
    return { claimed: false };
  }
  const staleCutoff = new Date(now.getTime() - (staleMs ?? PENDING_CLAIM_STALE_MS));
  const reclaimed = await prisma.workPoolOwnerNotification.updateMany({
    where: {
      ...key,
      pushStatus: "pending",
      createdAt: { lte: staleCutoff },
    },
    data: {
      id: claim.id,
      botId,
      runId: runId ?? null,
      createdAt: now,
    },
  });
  return reclaimed.count === 1 ? { claimed: true, claim } : { claimed: false };
}

export async function settleWorkPoolOwnerNotificationPush(
  prisma: Pick<PrismaClient, "workPoolOwnerNotification">,
  claim: WorkPoolOwnerNotificationClaim,
  pushStatus: "sent" | "skipped",
  chat?: { text: string; threadId: string; dedupeScope: string },
): Promise<number> {
  if (typeof prisma.workPoolOwnerNotification?.updateMany !== "function") return 0;
  const result = await prisma.workPoolOwnerNotification.updateMany({
    where: {
      ...claim,
      pushStatus: "pending",
    },
    data: {
      pushStatus,
      pendingChatText: chat?.text,
      pendingChatThreadId: chat?.threadId,
      pendingChatScope: chat?.dedupeScope,
    },
  });
  return result.count;
}

/** Consume the original notice only within the transaction writing its message and event. */
export async function consumeWorkPoolOwnerChat(
  tx: Prisma.TransactionClient,
  claim: WorkPoolOwnerNotificationClaim,
  target: { botId: string; threadId: string; spaceId: string },
): Promise<boolean> {
  if (claim.botId !== target.botId || claim.spaceId !== target.spaceId) return false;
  const result = await tx.workPoolOwnerNotification.updateMany({
    where: {
      ...claim,
      pendingChatThreadId: target.threadId,
      pendingChatText: { not: null },
    },
    data: { pendingChatText: null, pendingChatThreadId: null, pendingChatScope: null },
  });
  return result.count === 1;
}

/** Releases a pending claim if persisting the owner chat update itself failed before landing. */
export async function releaseWorkPoolOwnerNotification(
  prisma: Pick<PrismaClient, "workPoolOwnerNotification">,
  claim: WorkPoolOwnerNotificationClaim,
): Promise<number> {
  if (typeof prisma.workPoolOwnerNotification?.deleteMany !== "function") return 0;
  const result = await prisma.workPoolOwnerNotification.deleteMany({
    where: {
      ...claim,
      pushStatus: "pending",
    },
  });
  return result.count;
}
