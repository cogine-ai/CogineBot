import type { RunQuotaWaitState } from "@rakazo/contracts";
import { RUN_QUOTA_WAIT_MAX_MS, runQuotaWaitStateSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

type RecoveryRun = {
  id: string;
  botId: string;
  bot: { computerId: string | null };
  quotaWait?: unknown;
  status?: string;
  startedAt?: Date | null;
  leaseFence?: number;
};

export function pendingQuotaWaitExpired(
  state: RunQuotaWaitState | undefined,
  now: number,
): boolean {
  return state?.dispatchedFence === null && now > Date.parse(state.beganAt) + RUN_QUOTA_WAIT_MAX_MS;
}

/** Leave resource waits untouched so recovery preserves their age and execution history. */
export async function findRunRecoveryBlockers(
  prisma: PrismaClient,
  runs: readonly RecoveryRun[],
  now: Date,
): Promise<Map<string, string>> {
  const clock = now.getTime();
  const candidates = runs.filter((run) => {
    if (run.status === "queued" && run.startedAt === null && run.leaseFence === 0) return false;
    if (run.quotaWait == null) return true;
    const state = runQuotaWaitStateSchema.safeParse(run.quotaWait).data;
    if (state?.dispatchedFence !== null) return true;
    // Expiry only needs a Run fence. A recovered due wait also needs its first computer
    // admission so an existing holder can be reported before later scans skip the wait.
    return (
      !pendingQuotaWaitExpired(state, clock) &&
      (state.waitingForComputer || Date.parse(state.until) > clock)
    );
  });
  const leases = candidates.length
    ? await prisma.computerExecutionLease.findMany({
        where: { botId: { in: candidates.map((run) => run.botId) }, expiresAt: { gt: now } },
        select: { computerId: true, botId: true, runId: true },
      })
    : [];
  const blockers = new Map<string, string>();
  for (const run of candidates) {
    const lease = leases.find(
      (lease) =>
        lease.botId === run.botId &&
        lease.computerId === run.bot.computerId &&
        lease.runId !== run.id,
    );
    if (lease) blockers.set(run.id, lease.runId);
  }
  return blockers;
}

type ThreadRecoveryRun = {
  id: string;
  botId: string;
  status?: string;
  threadId?: string | null;
  trigger?: string | null;
  origin?: string | null;
  holdingId?: string | null;
};

function serializesBehindThreadPeer(run: ThreadRecoveryRun): boolean {
  if (run.status !== "queued" || !run.threadId) return false;
  if (run.trigger === "routine" || run.trigger === "holding" || run.holdingId) {
    return true;
  }
  return run.trigger === "bot_message" && run.origin === "peer_return";
}

/**
 * Skip re-enqueuing queued runs that executor admission (`peerThreadBusy`) will keep queued
 * behind a live leased/running peer on the same `(threadId, botId)`. Runs with expired leases
 * are excluded so recovery still reclaims crashed peers and unblocks queued work.
 */
export async function findQueuedThreadBlockers(
  prisma: PrismaClient,
  runs: readonly ThreadRecoveryRun[],
  now: Date,
): Promise<Map<string, string>> {
  const candidates = runs.filter(serializesBehindThreadPeer);
  if (!candidates.length || typeof prisma.run?.findMany !== "function") return new Map();
  const activePeers = await prisma.run.findMany({
    where: {
      threadId: { in: [...new Set(candidates.map((run) => run.threadId!))] },
      botId: { in: [...new Set(candidates.map((run) => run.botId))] },
      status: { in: ["leased", "running"] },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { gt: now } }],
    },
    select: { id: true, threadId: true, botId: true },
  });
  const blockers = new Map<string, string>();
  for (const run of candidates) {
    const peer = activePeers.find(
      (candidate) =>
        candidate.threadId === run.threadId &&
        candidate.botId === run.botId &&
        candidate.id !== run.id,
    );
    if (peer) blockers.set(run.id, peer.id);
  }
  return blockers;
}
