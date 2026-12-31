import { randomUUID } from "node:crypto";
import {
  type AdapterContext,
  type ComputerRef,
  computerControlExpireJob,
  type JobPublisher,
  runContinueJob,
  type SandboxProvider,
} from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { canTrustComputerGoneError, powerProvider } from "./computer-power.js";
import { ComputerScreenUnavailableError } from "./computer-screens.js";
import { toComputerRef } from "./computer-support.js";
import { isSandboxGoneError } from "./e2b-sandbox.js";
import { withAbort } from "./web-ssrf.js";

export const DEFAULT_TAKEOVER_LEASE_MS = 15 * 60 * 1000;

// Members rotate the whole screen. On a shared computer a new lease must
// fence input without invalidating the other bots' screen URLs.
export function advanceControlGeneration(memberGrant?: string) {
  return memberGrant ? { screenGeneration: { increment: 1 } } : { controlFence: { increment: 1 } };
}

export function toControlRef(
  computer: Parameters<typeof toComputerRef>[0] & { controlFence?: number },
): ComputerRef {
  const ref = toComputerRef(computer);
  if (computer.scope !== "member") ref.controlGeneration = computer.controlFence;
  return ref;
}

export function takeoverLeaseMs(): number {
  const raw = Number(process.env.COMPUTER_TAKEOVER_TTL_MS ?? DEFAULT_TAKEOVER_LEASE_MS);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : DEFAULT_TAKEOVER_LEASE_MS;
}

export function hasActiveComputerControl(
  computer:
    | {
        controlHolder: string;
        controlLeaseId: string | null;
        controlLeaseExpiresAt: Date | null;
      }
    | null
    | undefined,
  now = new Date(),
): boolean {
  return Boolean(
    computer?.controlHolder === "user" &&
      computer.controlLeaseId &&
      computer.controlLeaseExpiresAt &&
      computer.controlLeaseExpiresAt.getTime() > now.getTime(),
  );
}

export type InteractiveComputerSnapshot = {
  id: string;
  memberThreadId?: string | null;
  providerRef: string | null;
  screenGeneration: number;
  controlLeaseId: string | null;
};

function interactiveComputerWhere(
  botId: string,
  computer: InteractiveComputerSnapshot,
  now: Date,
  memberGrant?: string,
  skillId?: string,
): Prisma.ComputerWhereInput {
  const recording = skillId
    ? {
        some: {
          id: skillId,
          status: "recording",
          memberThreadId: computer.memberThreadId ?? null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      }
    : undefined;
  return {
    id: computer.id,
    state: "running",
    stopRequestedAt: null,
    restorePending: false,
    providerRef: computer.providerRef,
    screenGeneration: computer.screenGeneration,
    controlHolder: "user",
    controlBotId: botId,
    controlLeaseId: computer.controlLeaseId,
    controlLeaseExpiresAt: { gt: now },
    ...(computer.memberThreadId
      ? {
          scope: "member",
          memberThreadId: computer.memberThreadId,
          memberCleanup: null,
          memberThread: {
            memberBotId: botId,
            memberGrant: memberGrant ?? { not: null },
            privateSkills: recording,
          },
        }
      : {
          bots: {
            some: {
              id: botId,
              archivedAt: null,
              computerSwitching: false,
              taughtSkills: recording,
            },
          },
        }),
  };
}

/** Remote screen setup can outlive both the control lease and the member grant. */
export async function assertCurrentComputerInput(
  prisma: PrismaClient,
  botId: string,
  computer: InteractiveComputerSnapshot,
  memberGrant?: string,
  skillId?: string,
): Promise<void> {
  if (!computer.providerRef || !computer.controlLeaseId) throw new ComputerScreenUnavailableError();
  const current = await prisma.computer.findFirst({
    where: interactiveComputerWhere(botId, computer, new Date(), memberGrant, skillId),
    select: { id: true },
  });
  if (!current) throw new ComputerScreenUnavailableError();
}

/** Refresh activity only while the provider and the user's control are still current. */
export async function touchInteractiveComputer(
  prisma: PrismaClient,
  botId: string,
  computer: InteractiveComputerSnapshot,
  memberGrant?: string,
): Promise<boolean> {
  if (!computer.providerRef || !computer.controlLeaseId) return false;
  const now = new Date();
  const available = await prisma.computer.updateMany({
    where: interactiveComputerWhere(botId, computer, now, memberGrant),
    data: { updatedAt: now },
  });
  return available.count === 1;
}

/** User takeover of this bot with no run bound to it. Maintenance may claim it. */
export function isIdleOwnComputerTakeover(
  computer:
    | {
        controlHolder: string;
        controlBotId: string | null;
        controlRunId: string | null;
      }
    | null
    | undefined,
  botId: string,
): boolean {
  return Boolean(
    computer?.controlHolder === "user" && computer.controlBotId === botId && !computer.controlRunId,
  );
}

export function scheduleComputerControlExpiry(
  jobs: JobPublisher,
  computerId: string,
  leaseId: string,
  expiresAt: Date,
): Promise<void> {
  return jobs.enqueue(computerControlExpireJob(computerId, leaseId, expiresAt));
}

export async function enqueueTakeoverContinuation(
  jobs: JobPublisher,
  runId: string | null,
): Promise<void> {
  if (!runId) return;
  try {
    await jobs.enqueue(runContinueJob(runId));
  } catch (error) {
    // The release is durable; reconciliation will retry this queued run.
    getLogger().error("takeover continuation enqueue", error);
  }
}

export function teachingControlLeaseExpiresAt(teachingExpiresAt: Date, now = new Date()): Date {
  return new Date(Math.max(now.getTime() + takeoverLeaseMs(), teachingExpiresAt.getTime()));
}

/** Claim or extend control in the same transaction that creates the recording. */
export async function claimTeachingControl(
  tx: Pick<PrismaClient, "computer">,
  computer: {
    id: string;
    controlHolder: string;
    controlLeaseId: string | null;
    controlLeaseExpiresAt: Date | null;
    controlBotId: string | null;
  },
  botId: string,
  until: Date,
  memberGrant?: string,
  now = new Date(),
) {
  if (computer.controlHolder === "user" && computer.controlBotId !== botId) return null;
  const retained = hasActiveComputerControl(computer, now) && computer.controlLeaseId;
  if (computer.controlLeaseId && !retained) return null;
  const leaseId = retained || randomUUID();
  const expiresAt = teachingControlLeaseExpiresAt(until, now);
  // The deadline distinguishes a renewal from the original takeover even when both
  // requests share one clock tick. Late expiry or enqueue rollback must not match it.
  if (retained && computer.controlLeaseExpiresAt && expiresAt <= computer.controlLeaseExpiresAt)
    expiresAt.setTime(computer.controlLeaseExpiresAt.getTime() + 1);
  const claimed = await tx.computer.updateMany({
    where: {
      id: computer.id,
      state: "running",
      controlHolder: computer.controlHolder,
      controlBotId: computer.controlBotId,
      controlLeaseId: computer.controlLeaseId,
      ...(memberGrant && { memberCleanup: null, memberThread: { memberGrant } }),
    },
    data: {
      controlHolder: "user",
      controlBotId: botId,
      controlLeaseId: leaseId,
      ...(!retained && advanceControlGeneration(memberGrant)),
      controlLeaseExpiresAt: expiresAt,
    },
  });
  return claimed.count === 1 ? { leaseId, expiresAt, extended: Boolean(retained) } : null;
}

/** Clears controlHolder=user when no live control lease remains (stale / orphaned rows). */
export async function clearInactiveUserComputerControl(
  prisma: PrismaClient,
  computerId: string,
  now = new Date(),
): Promise<boolean> {
  const cleared = await prisma.computer.updateMany({
    where: {
      id: computerId,
      controlHolder: "user",
      OR: [
        { controlLeaseId: null },
        { controlLeaseExpiresAt: null },
        { controlLeaseExpiresAt: { lte: now } },
      ],
    },
    data: {
      controlHolder: "none",
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlBotId: null,
      controlRunId: null,
    },
  });
  return cleared.count === 1;
}

/** Revoke provider screen control. Gone sandbox ⇒ already released; drop the stranded ref
 * unless clearGoneRef: false (mid-replacement still names that ref for activation CAS). */
export async function revokeScreenControl(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider | undefined },
  computer: {
    id: string;
    homeKey: string;
    kind: string;
    providerRef: string | null;
    providerAuthority?: string | null;
  },
  context: AdapterContext,
  leaseId: string | undefined,
  opts?: { clearGoneRef?: boolean },
): Promise<void> {
  if (!computer.providerRef) return;
  const ref = toControlRef(computer);
  try {
    const provider = deps.sandbox && powerProvider(deps.sandbox, ref);
    if (deps.sandbox && !provider) throw new Error("The original computer provider is unavailable");
    if (provider?.setScreenControl) {
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]);
      signal.throwIfAborted();
      await withAbort(
        Promise.resolve(provider.setScreenControl(ref, false, { ...context, signal }, leaseId)),
        signal,
      );
    }
  } catch (error) {
    if (!isSandboxGoneError(error)) throw error;
    if (opts?.clearGoneRef === false) return;
    if (deps.sandbox && !canTrustComputerGoneError(deps.sandbox, toComputerRef(computer))) {
      throw error;
    }
    getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
    // Fence by lease + skip booting/suspending so a stale gone-cleanup cannot clobber an
    // in-flight replace/boot that still names this providerRef.
    await deps.prisma.computer.updateMany({
      where: {
        id: computer.id,
        providerRef: computer.providerRef,
        state: { notIn: ["booting", "suspending", "restoring", "quarantined", "needs_recovery"] },
        stopRequestedAt: null,
        ...(leaseId != null ? { controlLeaseId: leaseId } : {}),
      },
      data: {
        state: "stopped",
        providerRef: null,
        runningSince: null,
        runningObservedAt: null,
        suspensionReason: null,
      },
    });
  }
}

export async function expireComputerControl(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    jobs: JobPublisher;
    events: ThreadEvents;
  },
  computerId: string,
  leaseId: string,
  now = new Date(),
): Promise<boolean> {
  const computer = await deps.prisma.computer.findUnique({
    where: { id: computerId },
    include: { memberThread: { select: { memberBotId: true } } },
  });
  if (
    !computer ||
    computer.controlLeaseId !== leaseId ||
    computer.stopRequestedAt ||
    ["suspending", "restoring", "quarantined", "needs_recovery"].includes(computer.state)
  )
    return false;
  const leaseClaim = {
    id: computer.id,
    controlLeaseId: leaseId,
    state: computer.state,
    stopRequestedAt: null,
  };
  const botId = computer.controlBotId;
  if (!botId) {
    if (
      computer.controlLeaseExpiresAt &&
      computer.controlLeaseExpiresAt.getTime() > now.getTime()
    ) {
      await scheduleComputerControlExpiry(
        deps.jobs,
        computer.id,
        leaseId,
        computer.controlLeaseExpiresAt,
      );
      return false;
    }
    // Orphaned user control: revoke the provider stream, then clear this lease id.
    if (computer.providerRef) {
      const context: AdapterContext = {
        operationId: "computer.control-expire",
        traceId: "computer.control-expire",
        spaceId: computer.spaceId,
        userId: computer.userId,
        // Withdrawal clears controlBotId, but the retained desktop still uses its bot's screen.
        botId: computer.memberThread?.memberBotId ?? undefined,
        signal: new AbortController().signal,
      };
      try {
        await revokeScreenControl(deps, computer, context, leaseId);
      } catch {
        // Keep the lease id and try to reschedule so reconciler/status can retry.
        try {
          await scheduleComputerControlExpiry(
            deps.jobs,
            computer.id,
            leaseId,
            new Date(now.getTime() + 30_000),
          );
        } catch (error) {
          getLogger().error("orphan computer control expiry reschedule", error);
        }
        return false;
      }
    }
    const cleared = await deps.prisma.computer.updateMany({
      where: {
        ...leaseClaim,
        state: { notIn: ["suspending", "restoring", "quarantined", "needs_recovery"] },
      },
      data: {
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
      },
    });
    return cleared.count === 1;
  }

  if (computer.controlLeaseExpiresAt && computer.controlLeaseExpiresAt.getTime() > now.getTime()) {
    await scheduleComputerControlExpiry(
      deps.jobs,
      computer.id,
      leaseId,
      computer.controlLeaseExpiresAt,
    );
    return false;
  }

  // Deny API input before touching the provider. Retaining the lease ID makes a
  // failed provider revocation recoverable by the job retry or reconciler.
  const claimed = await deps.prisma.computer.updateMany({
    // Teaching can extend the current lease without replacing its ID.
    where: {
      ...leaseClaim,
      controlBotId: botId,
      controlLeaseExpiresAt: computer.controlLeaseExpiresAt,
    },
    data: { controlHolder: "none" },
  });
  if (claimed.count !== 1) return false;

  if (computer.providerRef) {
    const context: AdapterContext = {
      operationId: "computer.control-expire",
      traceId: "computer.control-expire",
      spaceId: computer.spaceId,
      userId: computer.userId,
      botId,
      signal: new AbortController().signal,
    };
    await revokeScreenControl(deps, computer, context, leaseId);
  }

  const released = await deps.events.finalizeComputerControlRelease({
    spaceId: computer.spaceId,
    computerId: computer.id,
    memberThreadId: computer.memberThreadId,
    botId,
    runId: computer.controlRunId,
    leaseId,
    holder: "none",
    reason: "expired",
  });
  await enqueueTakeoverContinuation(deps.jobs, released ? released.runId : null);
  return Boolean(released);
}
