import { createHash } from "node:crypto";
import type { PrismaClient } from "./client.js";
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
): Promise<{ claimed: boolean }> {
  if (typeof prisma.workPoolOwnerNotification?.createMany !== "function") {
    return { claimed: true };
  }
  const now = new Date();
  const inserted = await prisma.workPoolOwnerNotification.createMany({
    data: [
      {
        spaceId: input.spaceId,
        poolId: input.poolId,
        itemId: input.itemId,
        conclusionVersion: input.conclusionVersion,
        conclusionKind: input.conclusionKind,
        recipientUserId: input.recipientUserId,
        botId: input.botId,
        runId: input.runId ?? null,
        pushStatus: "pending",
        createdAt: now,
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return { claimed: true };
  if (typeof prisma.workPoolOwnerNotification.updateMany !== "function") {
    return { claimed: false };
  }
  const staleCutoff = new Date(now.getTime() - (input.staleMs ?? PENDING_CLAIM_STALE_MS));
  const reclaimed = await prisma.workPoolOwnerNotification.updateMany({
    where: {
      spaceId: input.spaceId,
      poolId: input.poolId,
      itemId: input.itemId,
      conclusionVersion: input.conclusionVersion,
      conclusionKind: input.conclusionKind,
      recipientUserId: input.recipientUserId,
      pushStatus: "pending",
      createdAt: { lte: staleCutoff },
    },
    data: {
      botId: input.botId,
      runId: input.runId ?? null,
      createdAt: now,
    },
  });
  return { claimed: reclaimed.count === 1 };
}

export async function settleWorkPoolOwnerNotificationPush(
  prisma: Pick<PrismaClient, "workPoolOwnerNotification">,
  key: WorkPoolOwnerNotificationKey,
  botId: string,
  pushStatus: "sent" | "skipped",
  chatPending = false,
): Promise<number> {
  if (typeof prisma.workPoolOwnerNotification?.updateMany !== "function") return 0;
  const result = await prisma.workPoolOwnerNotification.updateMany({
    where: {
      spaceId: key.spaceId,
      poolId: key.poolId,
      itemId: key.itemId,
      conclusionVersion: key.conclusionVersion,
      conclusionKind: key.conclusionKind,
      recipientUserId: key.recipientUserId,
      botId,
      pushStatus: "pending",
    },
    data: { pushStatus, chatPending },
  });
  return result.count;
}

/** Releases a pending claim if persisting the owner chat update itself failed before landing. */
export async function releaseWorkPoolOwnerNotification(
  prisma: Pick<PrismaClient, "workPoolOwnerNotification">,
  key: WorkPoolOwnerNotificationKey,
  botId: string,
  runId?: string | null,
): Promise<void> {
  if (typeof prisma.workPoolOwnerNotification?.deleteMany !== "function") return;
  await prisma.workPoolOwnerNotification.deleteMany({
    where: {
      spaceId: key.spaceId,
      poolId: key.poolId,
      itemId: key.itemId,
      conclusionVersion: key.conclusionVersion,
      conclusionKind: key.conclusionKind,
      recipientUserId: key.recipientUserId,
      botId,
      ...(runId ? { runId } : {}),
      pushStatus: "pending",
    },
  });
}
