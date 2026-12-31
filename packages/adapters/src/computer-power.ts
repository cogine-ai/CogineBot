import type {
  AdapterContext,
  ComputerRef,
  SandboxPowerState,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { SandboxUnavailableError, SandboxUnsafeStopError } from "@rakazo/adapter-kit";
import { SandboxKind } from "@rakazo/contracts";
import type { Computer, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem, runAsSystemInTransaction } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { computerStatusRecipients } from "./computer-save-status.js";
import { toComputerRef } from "./computer-support.js";
import type { ParkedComputerLeases } from "./computer-workspace.js";
import {
  ComputerCheckpointChangedError,
  checkpointAndRecordComputerWorkspace,
} from "./computer-workspace.js";
import { isSandboxGoneError } from "./e2b-sandbox.js";
import { withAbort } from "./web-ssrf.js";

export const stoppedComputerControl = {
  controlHolder: "none",
  controlLeaseId: null,
  controlLeaseExpiresAt: null,
  controlBotId: null,
  controlRunId: null,
} as const;

export function matchesComputerProvider(sandbox: SandboxProvider, ref: ComputerRef): boolean {
  return !ref.providerAuthority || sandbox.providerAuthority?.(ref.kind) === ref.providerAuthority;
}

export function powerProvider(
  sandbox: SandboxProvider,
  ref: ComputerRef,
): SandboxProvider | undefined {
  if (!matchesComputerProvider(sandbox, ref)) return undefined;
  return sandbox.providerForPower ? sandbox.providerForPower(ref) : sandbox;
}

// An existing desktop stays on its recorded provider even when new boots use another one.
export function requireComputerProvider(
  sandbox: SandboxProvider,
  ref: ComputerRef,
): SandboxProvider {
  const provider = powerProvider(sandbox, ref);
  if (!provider) throw new SandboxUnavailableError();
  return provider;
}

export function needsProviderIdentityProof(sandbox: SandboxProvider, ref: ComputerRef): boolean {
  return Boolean(
    sandbox.providerForPower &&
      !ref.providerAuthority &&
      ref.kind !== "desktop" &&
      ref.kind !== "fake",
  );
}

const ALLOCATION_GRACE_MS = 60 * 60_000;

// Commit the discovered targets before the first destructive request. If its
// response is lost, recovery must not depend on listing a deleted machine.
export async function resolveMemberAllocation(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: Computer,
  signal?: AbortSignal,
) {
  if (computer.scope !== "member" || !computer.providerRef) return computer;
  const ref = toComputerRef(computer);
  if (needsProviderIdentityProof(deps.sandbox, ref)) return computer;
  const provider = powerProvider(deps.sandbox, ref);
  if (!provider?.resolveAllocation) return computer;
  const timeout = AbortSignal.timeout(30_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const resolved = await withAbort(provider.resolveAllocation(ref, deadline), deadline);
  if (resolved === undefined) return computer;
  const { id, homeKey, kind, providerRef: lookupRef, providerAuthority, updatedAt } = computer;
  const recorded = await deps.prisma.$transaction(async (tx) => {
    // Lock and validate the original claim under the caller's access before touching system work.
    const [claimed] = await tx.computer.updateManyAndReturn({
      where: {
        id,
        scope: "member",
        homeKey,
        kind,
        providerRef: lookupRef,
        providerAuthority,
        updatedAt,
        state: computer.state,
        memberCleanup: computer.memberCleanup,
        screenGeneration: computer.screenGeneration,
        stopRequestedAt: computer.stopRequestedAt,
      },
      data: { providerRef: resolved ?? lookupRef, updatedAt },
    });
    if (!claimed) throw new ComputerCheckpointChangedError();
    const detach = await runAsSystemInTransaction(
      tx,
      "track a missing private allocation",
      async () => {
        const queue = tx.computerAllocationCleanup;
        const where = { lookupRef };
        if (resolved !== null) {
          await queue.deleteMany({ where: { ...where, nextAttemptAt: null } });
          return false;
        }
        // Start the grace period on a successful empty listing, never on a transport error.
        const pending = await queue.upsert({
          where,
          create: { lookupRef, homeKey, kind, providerAuthority },
          update: {},
        });
        if (pending.createdAt.getTime() + ALLOCATION_GRACE_MS > Date.now()) return false;
        await queue.update({ where, data: { nextAttemptAt: new Date() } });
        return true;
      },
    );
    if (!detach) return resolved === null ? null : claimed;
    // Only the lookup moves to background cleanup. A replacement gets a new allocation key.
    return tx.computer.update({
      where: { id },
      data: {
        providerRef: null,
        providerAuthority: null,
        restorePending: true,
        updatedAt,
        state: claimed.memberCleanup === "retire" ? "retired" : "error",
        stopRequestedAt: null,
      },
    });
  });
  if (!recorded) throw new Error("Computer allocation is not yet visible");
  return recorded;
}

/** Check delayed create receipts independently of the member's current computer or Space. */
export async function reconcileMissingAllocations(deps: {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
}) {
  const queue = deps.prisma.computerAllocationCleanup;
  const due = await queue.findMany({
    where: { nextAttemptAt: { lte: new Date() } },
    orderBy: { nextAttemptAt: "asc" },
    take: 5,
  });
  await Promise.all(
    due.map(async (row) => {
      const { lookupRef, nextAttemptAt } = row;
      const retry = new Date(Date.now() + 5 * 60_000);
      const claimed = await queue.updateMany({
        where: { lookupRef, nextAttemptAt },
        data: { nextAttemptAt: retry },
      });
      if (!claimed.count) return;
      const where = { lookupRef, nextAttemptAt: retry };
      try {
        const ref = toComputerRef({ ...row, providerRef: lookupRef });
        if (needsProviderIdentityProof(deps.sandbox, ref)) return;
        const provider = powerProvider(deps.sandbox, ref);
        if (!provider?.resolveAllocation || !provider.discardAllocation) return;
        const signal = AbortSignal.timeout(30_000);
        const cleanupRef =
          row.cleanupRef ?? (await withAbort(provider.resolveAllocation(ref, signal), signal));
        if (!cleanupRef) {
          // Keep the exact lookup even when no create ever reached the provider.
          const delay = Math.min(Date.now() - row.createdAt.getTime(), 24 * ALLOCATION_GRACE_MS);
          await queue.updateMany({ where, data: { nextAttemptAt: new Date(Date.now() + delay) } });
          return;
        }
        if (!row.cleanupRef && !(await queue.updateMany({ where, data: { cleanupRef } })).count)
          return;
        await withAbort(provider.discardAllocation(ref.botId, cleanupRef, signal), signal);
        await queue.deleteMany({ where });
      } catch (error) {
        getLogger().warn("Delayed private allocation cleanup pending", {
          reason: error instanceof Error ? error.name : "Error",
        });
      }
    }),
  );
}

export function canTrustComputerGoneError(sandbox: SandboxProvider, ref: ComputerRef): boolean {
  return matchesComputerProvider(sandbox, ref) && !needsProviderIdentityProof(sandbox, ref);
}

// Host routing can change between finding an existing computer and starting it.
export async function memberComputerKind(sandbox: SandboxProvider) {
  try {
    const provider = sandbox.provisionKind ? await sandbox.provisionKind() : sandbox.describe().id;
    const kind = SandboxKind.safeParse(provider);
    if (kind.success && kind.data !== "desktop") return kind.data;
  } catch (cause) {
    getLogger().warn("Private computer provider unavailable", {
      reason: cause instanceof Error ? cause.name : "Error",
    });
    throw new SandboxUnavailableError({ cause });
  }
  throw new SandboxUnavailableError();
}

export async function matchesComputerProvisionRoute(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  scope?: string,
): Promise<boolean> {
  if (!matchesComputerProvider(sandbox, ref)) return false;
  if (!sandbox.providerForPower) return true;
  const kind =
    scope === "member"
      ? await memberComputerKind(sandbox)
      : ((await sandbox.provisionKind?.()) ?? sandbox.describe().id);
  return kind === ref.kind;
}

async function verifyComputerProvider(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
): Promise<void> {
  if (!needsProviderIdentityProof(sandbox, ref)) return;
  const current = await inspectComputerPower(sandbox, ref, context);
  if (current !== "running" && current !== "stopped") {
    throw new Error("The original computer could not be verified at this provider");
  }
}

/** Raw evidence for callers that need to distinguish a missing resource from a failed probe. */
export async function probeComputerPower(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
): Promise<SandboxPowerState> {
  const provider = powerProvider(sandbox, ref);
  if (!provider?.inspectPowerState || context.signal.aborted) return "unknown";
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]);
  try {
    return await withAbort(provider.inspectPowerState(ref, { ...context, signal }), signal);
  } catch {
    return "unknown";
  }
}

export async function inspectComputerPower(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
): Promise<SandboxPowerState> {
  const state = await probeComputerPower(sandbox, ref, context);
  return state === "gone" && needsProviderIdentityProof(sandbox, ref) ? "unknown" : state;
}

export function computerRecoveryProviderUnavailable(
  sandbox: SandboxProvider | undefined,
  ref: ComputerRef,
): boolean {
  return Boolean(sandbox && !powerProvider(sandbox, ref));
}

/** Match the provider before deciding that a stopped computer needs no new export. */
export async function savedComputerPowerState(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  computer: {
    id: string;
    spaceId: string;
    memberThreadId: string | null;
    homeRevisionAt?: Date | null;
    restorePending?: boolean;
    controlHolder: string;
  },
  ref: ComputerRef,
  context: AdapterContext,
): Promise<"stopped" | "gone" | undefined> {
  const state = await inspectComputerPower(deps.sandbox, ref, context);
  if (state === "gone") return state;
  const savedAt = computer.homeRevisionAt;
  if (
    state !== "stopped" ||
    !savedAt ||
    computer.restorePending ||
    computer.controlHolder === "user"
  ) {
    return undefined;
  }
  // Private runs and takeovers only affect the workspace attached to their thread.
  const { id: computerId, memberThreadId } = computer;
  const assigned = memberThreadId
    ? []
    : await deps.prisma.bot.findMany({ where: { computerId }, select: { id: true } });
  const target = memberThreadId
    ? { threadId: memberThreadId }
    : { botId: { in: assigned.map(({ id }) => id) }, thread: { memberBotId: null } };
  const [run, takeover] = await Promise.all([
    deps.prisma.run.findFirst({
      where: { ...target, updatedAt: { gt: savedAt } },
      select: { id: true },
    }),
    deps.prisma.event.findFirst({
      where: {
        spaceId: computer.spaceId,
        ...target,
        type: "computer.takeover.granted",
        createdAt: { gt: savedAt },
      },
      select: { id: true },
    }),
  ]);
  return run || takeover ? undefined : "stopped";
}

export async function saveComputerBeforeStop(
  deps: Parameters<typeof checkpointAndRecordComputerWorkspace>[0],
  computer: Parameters<typeof checkpointAndRecordComputerWorkspace>[1] &
    Parameters<typeof savedComputerPowerState>[1],
  ref: ComputerRef,
  context: AdapterContext,
  claim: Prisma.ComputerWhereInput,
): Promise<"stopped" | "gone" | "damaged" | undefined> {
  const state = await savedComputerPowerState(deps, computer, ref, context);
  if (state || computer.restorePending) return state;
  return checkpointComputerBeforeStop(deps, computer, ref, context, claim);
}

/** Only loss during the provider export can fall back to the previous revision. */
export async function checkpointComputerBeforeStop(
  deps: Parameters<typeof checkpointAndRecordComputerWorkspace>[0],
  computer: Parameters<typeof checkpointAndRecordComputerWorkspace>[1],
  ref: ComputerRef,
  context: AdapterContext,
  claim: Prisma.ComputerWhereInput,
  parkedLeases?: ParkedComputerLeases,
): Promise<"gone" | "damaged" | undefined> {
  const provider = powerProvider(deps.sandbox, ref);
  if (!provider) throw new Error("The original computer provider is unavailable");
  await verifyComputerProvider(deps.sandbox, ref, context);
  let exported = false;
  let stagingFailed = false;
  let loss: "gone" | "damaged" | undefined;
  try {
    await checkpointAndRecordComputerWorkspace(
      { ...deps, sandbox: provider },
      computer,
      ref,
      context,
      {
        claim,
        parkedLeases,
        onExported: () => {
          exported = true;
        },
        onStagingFailure: () => {
          stagingFailed = true;
        },
        shouldReportFailure: async (error) => {
          if (exported || stagingFailed) return true;
          if (isSandboxDamaged(error) || hasErrorName(error, "ComputerResourceError")) {
            loss = "damaged";
          } else if (
            !isSandboxUnsafeStop(error) &&
            ((ref.kind === "e2b" &&
              canTrustComputerGoneError(deps.sandbox, ref) &&
              isSandboxGoneError(error)) ||
              (await inspectComputerPower(deps.sandbox, ref, context)) === "gone")
          ) {
            loss = "gone";
          }
          return loss === undefined;
        },
      },
    );
    return undefined;
  } catch (error) {
    if (loss) return loss;
    throw error;
  }
}

export async function publishComputerPowerStatus(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  computer: { id: string; spaceId: string; scope?: string },
  status: "stopped" | "suspended" | "needs_recovery" | "quarantined" | "error",
  suspensionReason?: "active_limit" | null,
): Promise<void> {
  const bots = await computerStatusRecipients(deps.prisma, computer);
  for (const bot of bots) {
    if (!bot.thread) continue;
    await deps.events.append({
      spaceId: computer.spaceId,
      threadId: bot.thread.id,
      botId: bot.id,
      type: "computer.status",
      payload:
        status === "quarantined" || status === "needs_recovery"
          ? { status: "error", powerState: status }
          : { status, ...(suspensionReason ? { suspensionReason } : {}) },
    });
  }
}

/** Persist the exact target before crossing the provider boundary. */
export async function markClaimedComputerStop(
  prisma: PrismaClient,
  claim: Prisma.ComputerWhereInput & { updatedAt: Date },
  context: AdapterContext,
  target?: { providerRef: string; kind: ComputerRef["kind"]; providerAuthority?: string | null },
): Promise<Date> {
  context.signal.throwIfAborted();
  const requestedAt = new Date();
  const pending = await prisma.computer.updateMany({
    where: { ...claim, stopRequestedAt: null },
    data: { ...target, stopRequestedAt: requestedAt, updatedAt: claim.updatedAt },
  });
  if (pending.count !== 1) throw new ComputerCheckpointChangedError();
  return requestedAt;
}

export async function requestClaimedComputerStop(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  claim: Prisma.ComputerWhereInput & { updatedAt: Date },
  ref: ComputerRef,
  context: AdapterContext,
  operation: "stop" | "destroy" = "stop",
  options?: Parameters<SandboxProvider["destroy"]>[2],
) {
  const requestedAt = await markClaimedComputerStop(deps.prisma, claim, context);
  const outcome = await confirmComputerStop(deps.sandbox, ref, context, operation, options);
  return { requestedAt, outcome };
}

// Withdrawal can hide a member row and change its screen generation and updatedAt.
// Only acknowledge the exact provider request. Leave the newer cleanup instruction intact.
export async function recordWithdrawnComputerGone(
  prisma: PrismaClient,
  computer: Pick<
    Computer,
    "id" | "scope" | "userId" | "spaceId" | "homeKey" | "providerRef" | "providerAuthority" | "kind"
  >,
  state: string,
  stopRequestedAt: Date,
) {
  if (computer.scope !== "member" || !computer.providerRef) return false;
  const { id, userId, spaceId, homeKey, providerRef, providerAuthority, kind } = computer;
  const result = await runAsSystem(
    "record a confirmed private computer removal after withdrawal",
    () =>
      prisma.computer.updateMany({
        where: {
          id,
          userId,
          spaceId,
          homeKey,
          providerRef,
          providerAuthority,
          kind,
          scope: "member",
          memberCleanup: { in: ["stop", "retire"] },
          maintenanceId: null,
          state,
          stopRequestedAt,
        },
        data: {
          state: "stopped",
          providerRef: null,
          providerAuthority: null,
          restorePending: true,
          stopRequestedAt: null,
          runningSince: null,
          runningObservedAt: null,
        },
      }),
  );
  return result.count === 1;
}

export async function confirmComputerStop(
  sandbox: SandboxProvider,
  ref: ComputerRef,
  context: AdapterContext,
  operation: "stop" | "destroy" = "stop",
  options?: Parameters<SandboxProvider["destroy"]>[2],
): Promise<"stopped" | "gone"> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(120_000)]);
  try {
    signal.throwIfAborted();
    const provider = powerProvider(sandbox, ref);
    if (!provider) throw new Error("The original computer provider is unavailable");
    await verifyComputerProvider(sandbox, ref, context);
    const providerContext = { ...context, signal };
    const request =
      operation === "destroy" && options
        ? provider.destroy(ref, providerContext, options)
        : provider[operation](ref, providerContext);
    const outcome = await withAbort(Promise.resolve(request), signal);
    return operation === "destroy" || outcome === "gone" ? "gone" : "stopped";
  } catch (error) {
    if (hasErrorName(error, "SandboxNotFoundError") && !isSandboxUnsafeStop(error)) return "gone";
    const state = await inspectComputerPower(sandbox, ref, context);
    // A paused resource can still receive a delayed stop. Only confirmed absence is conclusive.
    if (state === "gone") return state;
    throw new SandboxUnsafeStopError(error);
  }
}

function hasErrorName(error: unknown, name: string): boolean {
  const seen = new Set<Error>();
  for (
    let current = error;
    current instanceof Error && !seen.has(current);
    current = current.cause
  ) {
    if (current.name === name) return true;
    seen.add(current);
  }
  return false;
}

export function isSandboxUnsafeStop(error: unknown): boolean {
  return hasErrorName(error, "SandboxUnsafeStopError");
}

export function isSandboxDamaged(error: unknown): boolean {
  return !isSandboxUnsafeStop(error) && hasErrorName(error, "SandboxDamagedError");
}
