import type { Prisma, PrismaClient } from "./client.js";
import { runAsSystem, runAsSystemInTransaction } from "./row-security.js";

export type WorkPoolObservationGrant = {
  purpose: string;
  expiresAt?: string;
  stopCondition?: string;
  revokedAt?: string;
  grantedByUserId?: string;
  grantedAt?: string;
};

const ALLOWED_GRANT_KEYS = new Set([
  "purpose",
  "expiresAt",
  "stopCondition",
  "revokedAt",
  "grantedByUserId",
  "grantedAt",
]);

const ISO_UTC_OR_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !ISO_UTC_OR_OFFSET_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function parseWorkPoolObservationGrant(grant: unknown): WorkPoolObservationGrant | null {
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) return null;
  const record = grant as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_GRANT_KEYS.has(key)) return null;
  }
  const purpose = typeof record.purpose === "string" ? record.purpose.trim() : "";
  if (!purpose || purpose.length > 500) return null;

  const result: WorkPoolObservationGrant = { purpose };
  if (record.expiresAt !== undefined) {
    if (parseIsoTimestamp(record.expiresAt) === null) return null;
    result.expiresAt = String(record.expiresAt).trim();
  }
  if (record.revokedAt !== undefined) {
    if (parseIsoTimestamp(record.revokedAt) === null) return null;
    result.revokedAt = String(record.revokedAt).trim();
  }
  if (record.grantedAt !== undefined) {
    if (parseIsoTimestamp(record.grantedAt) === null) return null;
    result.grantedAt = String(record.grantedAt).trim();
  }
  if (record.stopCondition !== undefined) {
    const cond = typeof record.stopCondition === "string" ? record.stopCondition.trim() : "";
    if (!cond || cond.length > 500) return null;
    result.stopCondition = cond;
  }
  if (record.grantedByUserId !== undefined) {
    const userId = typeof record.grantedByUserId === "string" ? record.grantedByUserId.trim() : "";
    if (!userId) return null;
    result.grantedByUserId = userId;
  }
  return result;
}

/**
 * Returns true ONLY when an owner-authorized observation grant is structurally valid,
 * has not been revoked, and has not expired.
 */
export function hasActiveWorkPoolObservationGrant(grant: unknown, now: Date = new Date()): boolean {
  const parsed = parseWorkPoolObservationGrant(grant);
  if (!parsed) return false;
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return false;
  if (parsed.revokedAt && Date.parse(parsed.revokedAt) <= nowMs) return false;
  if (parsed.expiresAt && Date.parse(parsed.expiresAt) <= nowMs) return false;
  return true;
}

/**
 * Checks whether the mirrored board state for `(spaceId, poolId, itemId)` is confirmed terminal
 * (`stage === done`, closed Issue, or archived). Returns false when unknown/absent so failed
 * or missing scans never falsely suppress work.
 */
export async function isWorkPoolItemTerminal(
  prisma: Pick<PrismaClient, "workPoolItemState">,
  input: { spaceId: string; poolId: string; itemId: string },
): Promise<boolean> {
  if (typeof prisma.workPoolItemState?.findUnique !== "function") return false;
  return runAsSystem("check mirrored work pool terminal state", async () => {
    const row = await prisma.workPoolItemState.findUnique({
      where: {
        spaceId_poolId_itemId: {
          spaceId: input.spaceId,
          poolId: input.poolId,
          itemId: input.itemId,
        },
      },
      select: { isTerminal: true },
    });
    return row?.isTerminal === true;
  });
}

export async function isWorkPoolItemTerminalInTransaction(
  tx: Pick<Prisma.TransactionClient, "workPoolItemState" | "$queryRaw">,
  input: { spaceId: string; poolId: string; itemId: string },
): Promise<boolean> {
  if (typeof tx.workPoolItemState?.findUnique !== "function") return false;
  return runAsSystemInTransaction(tx, "check mirrored work pool terminal state", async () => {
    const row = await tx.workPoolItemState.findUnique({
      where: {
        spaceId_poolId_itemId: {
          spaceId: input.spaceId,
          poolId: input.poolId,
          itemId: input.itemId,
        },
      },
      select: { isTerminal: true },
    });
    return row?.isTerminal === true;
  });
}
