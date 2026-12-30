import type { SandboxProvider } from "@rakazo/adapter-kit";
import { SandboxUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { computerStateRequiresRecovery } from "@rakazo/contracts";
import type { Computer, PrismaClient } from "@rakazo/db";
import { createRepos, ensureMemberComputer, requirePrivateToolChat, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { expireComputerControl } from "./computer-control.js";
import { sleepComputerIfIdle } from "./computer-idle.js";
import {
  isAbandonedLifecycleClaim,
  quarantineAbandonedComputerOperation,
  requireComputerRecoveryProvider,
} from "./computer-lifecycle.js";
import {
  computerRecoveryProviderUnavailable,
  confirmComputerStop,
  inspectComputerPower,
  markClaimedComputerStop,
  memberComputerKind,
  reconcileMissingAllocations,
  recordWithdrawnComputerGone,
  resolveMemberAllocation,
  stoppedComputerControl,
} from "./computer-power.js";
import { toComputerRef } from "./computer-support.js";
import type { LocalAgentHomeStore } from "./home.js";

type Dependencies = { prisma: PrismaClient; sandbox: SandboxProvider };

export async function privateComputer(
  deps: Dependencies,
  viewer: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  grant: string,
) {
  const kind = await memberComputerKind(deps.sandbox);
  return ensureMemberComputer(deps.prisma, viewer, botId, grant, kind);
}

// Only for computer and teaching routes. Management always uses the owner repository.
export async function computerBot(
  deps: Dependencies,
  actor: Actor,
  input: { botId: string; memberGrant?: string },
) {
  const { botId, memberGrant } = input;
  if (!memberGrant) return createRepos(deps.prisma).getBot(actor, botId);
  const chat = await requirePrivateToolChat(deps.prisma, actor, botId, memberGrant);
  const computer = await privateComputer(deps, actor, botId, memberGrant);
  // A disabled private computer does not withdraw the chat or allow a teaching takeover.
  if (!computer) throw new SandboxUnavailableError();
  const { screenGeneration } = await deps.prisma.bot.findUniqueOrThrow({
    where: { id: botId },
    select: { screenGeneration: true },
  });
  return {
    id: botId,
    name: chat.bot.name,
    spaceId: actor.spaceId,
    userId: actor.userId,
    screenGeneration,
    thread: chat.thread,
    computer,
  };
}

type CleanupDeps = Parameters<typeof sleepComputerIfIdle>[0] & { home: LocalAgentHomeStore };

async function stopWithdrawnComputer(deps: CleanupDeps, machine: Computer) {
  const { id, spaceId, userId } = machine;
  if (machine.stopRequestedAt || machine.state === "restoring" || machine.state === "booting") {
    // Quarantine fences an abandoned operation. The next pass still owes the provider stop.
    await quarantineAbandonedComputerOperation(deps.prisma, machine);
    return;
  }
  const { controlLeaseId } = machine;
  if (controlLeaseId && !(await expireComputerControl(deps, id, controlLeaseId))) {
    // Keep the lease for retry, but move this failure behind other members.
    // Never refresh the age of a boot, restore or suspension in progress.
    await deps.prisma.computer.updateMany({
      where: {
        id,
        memberCleanup: "stop",
        controlLeaseId,
        screenGeneration: machine.screenGeneration,
        updatedAt: machine.updatedAt,
        stopRequestedAt: null,
        state: { in: ["running", "stopped", "suspended", "error"] },
      },
      data: { updatedAt: new Date() },
    });
    return;
  }
  machine = await resolveMemberAllocation(deps, machine);
  const { providerRef, screenGeneration, state } = machine;
  const guard = {
    id,
    scope: "member",
    memberCleanup: "stop",
    state,
    providerRef,
    kind: machine.kind,
    providerAuthority: machine.providerAuthority,
    screenGeneration,
    controlLeaseId: null,
    stopRequestedAt: null,
  };
  if (!providerRef && state === "suspending") {
    if (!isAbandonedLifecycleClaim(machine.updatedAt)) return;
    await deps.prisma.computer.updateMany({
      where: { ...guard, updatedAt: machine.updatedAt },
      data: { state: "stopped", memberCleanup: null, ...stoppedComputerControl },
    });
    return;
  }
  if (state === "stopped" || state === "suspended" || (state === "error" && !providerRef)) {
    await deps.prisma.computer.updateMany({
      where: guard,
      data: { memberCleanup: null, ...(state === "error" && { state: "stopped" }) },
    });
    return;
  }
  if (!computerStateRequiresRecovery(state)) {
    await sleepComputerIfIdle(deps, id, undefined, screenGeneration);
    return;
  }

  // Never export a partially restored workspace over the last good save.
  if (state === "quarantined" && !providerRef) return;
  const claim = { ...guard, updatedAt: machine.updatedAt };
  let stopRequestedAt: Date | null = null;
  let gone = false;
  if (providerRef) {
    const ref = toComputerRef(machine);
    const context = {
      spaceId,
      userId,
      operationId: id,
      traceId: id,
      signal: new AbortController().signal,
    };
    const power = await inspectComputerPower(deps.sandbox, ref, context);
    if (power === "gone") {
      gone = true;
    } else if (power !== "stopped") {
      stopRequestedAt = await markClaimedComputerStop(deps.prisma, claim, context);
      try {
        gone = (await confirmComputerStop(deps.sandbox, ref, context)) === "gone";
      } catch (error) {
        await deps.prisma.computer.updateMany({
          where: { ...claim, stopRequestedAt },
          data: { state: "quarantined", stopRequestedAt: null },
        });
        throw error;
      }
    }
  }
  const settled = await deps.prisma.computer.updateMany({
    where: { ...claim, stopRequestedAt },
    data: {
      memberCleanup: null,
      // Confirmed shutdown permits writer recovery. The workspace still needs an explicit reset.
      ...(providerRef && { state: "needs_recovery", suspensionReason: "withdrawn" }),
      ...(gone && { providerRef: null, providerAuthority: null, restorePending: true }),
      stopRequestedAt: null,
      runningSince: null,
      runningObservedAt: null,
      ...stoppedComputerControl,
    },
  });
  if (!settled.count && gone && stopRequestedAt)
    await recordWithdrawnComputerGone(deps.prisma, machine, state, stopRequestedAt);
}

function retirementBlocker(machine: Computer) {
  if (
    !machine.providerRef &&
    (machine.stopRequestedAt || ["booting", "restoring", "quarantined"].includes(machine.state))
  )
    return "unconfirmed";
  if (
    (["booting", "suspending", "restoring", "retiring"].includes(machine.state) ||
      machine.stopRequestedAt) &&
    !isAbandonedLifecycleClaim(machine.updatedAt)
  )
    return "busy";
  return null;
}

export function canRetireMemberComputer(sandbox: SandboxProvider, machine: Computer) {
  return (
    !retirementBlocker(machine) &&
    (!machine.providerRef || !computerRecoveryProviderUnavailable(sandbox, toComputerRef(machine)))
  );
}

// The queue lives on the old computer row. A later allocation gets a new id,
// home and provider reference even if this deletion needs several attempts.
export async function reconcileMemberComputers(deps: CleanupDeps, retiringIds?: string[]) {
  return runAsSystem("finish revoked private computer stops and retirements", async () => {
    const rows = await deps.prisma.computer.findMany({
      where: {
        scope: "member",
        ...(retiringIds
          ? { id: { in: retiringIds }, memberCleanup: "retire" }
          : { memberCleanup: { not: null } }),
        // Unidentified resources remain fenced until an operator supplies a
        // reference. They must not occupy every slot in the cleanup batch.
        NOT: {
          state: "quarantined",
          providerRef: null,
          controlLeaseId: null,
        },
      },
      orderBy: { updatedAt: "asc" },
      take: retiringIds?.length ?? 20,
    });
    for (let machine of rows) {
      const { id, spaceId, userId, memberCleanup, homeKey } = machine;
      if (machine.kind === "desktop" || !homeKey.startsWith("member-")) continue;
      let retirement:
        | { state: "retiring"; updatedAt: Date }
        | { state: "retiring"; stopRequestedAt: Date }
        | undefined;
      try {
        if (memberCleanup === "stop") {
          await stopWithdrawnComputer(deps, machine);
          continue;
        }
        if (memberCleanup !== "retire" || machine.memberThreadId) continue;
        if (
          machine.controlLeaseId &&
          (await expireComputerControl(deps, id, machine.controlLeaseId))
        ) {
          // Release advanced the revision used to claim destruction.
          const current = await deps.prisma.computer.findFirst({
            where: { id, memberCleanup, screenGeneration: machine.screenGeneration },
          });
          if (!current) continue;
          machine = current;
        }
        const blocker = retirementBlocker(machine);
        if (blocker === "unconfirmed") {
          await quarantineAbandonedComputerOperation(deps.prisma, machine);
          continue;
        }
        if (blocker) continue;
        requireComputerRecoveryProvider(deps.sandbox, machine);
        machine = await resolveMemberAllocation(deps, machine);
        const { providerRef } = machine;
        const where = {
          id,
          userId,
          spaceId,
          scope: "member",
          memberCleanup,
          memberThreadId: null,
          providerRef,
          homeKey,
        };
        const claim = {
          state: "retiring" as const,
          updatedAt: new Date(Math.max(Date.now(), machine.updatedAt.getTime() + 1)),
        };
        const { count } = await deps.prisma.computer.updateMany({
          where: { ...where, updatedAt: machine.updatedAt },
          data: { ...claim, ...(providerRef && { stopRequestedAt: claim.updatedAt }) },
        });
        if (!count) continue;
        retirement = claim;
        if (providerRef) {
          retirement = { state: claim.state, stopRequestedAt: claim.updatedAt };
          await confirmComputerStop(
            deps.sandbox,
            toComputerRef(machine),
            { spaceId, userId, operationId: id, traceId: id, signal: new AbortController().signal },
            "destroy",
            { retireWorkspace: true },
          );
          // Departure can touch updatedAt while the provider is deleting the allocation.
          // Persist the receipt against the request before separately retrying home cleanup.
          const stopped = await deps.prisma.computer.updateMany({
            where: {
              ...where,
              ...retirement,
              kind: machine.kind,
              providerAuthority: machine.providerAuthority,
            },
            data: {
              providerRef: null,
              providerAuthority: null,
              stopRequestedAt: null,
              updatedAt: claim.updatedAt,
            },
          });
          if (!stopped.count) continue;
          retirement = claim;
        }
        await deps.home.removeHome(homeKey);
        await deps.prisma.computer.deleteMany({
          where: { ...where, ...claim, providerRef: null },
        });
      } catch (error) {
        // Rotate even pre-claim failures (e.g. a missing provider) behind other
        // pending rows. Only the claimant may release a retirement in progress.
        await deps.prisma.computer.updateMany({
          where: {
            id,
            memberCleanup,
            ...(retirement ?? {
              screenGeneration: machine.screenGeneration,
              updatedAt: machine.updatedAt,
            }),
          },
          data: {
            updatedAt: new Date(),
            ...(retirement && {
              state: "retired",
              stopRequestedAt: "stopRequestedAt" in retirement ? machine.stopRequestedAt : null,
            }),
          },
        });
        getLogger().warn("Private computer cleanup pending", {
          reason: error instanceof Error ? error.name : "Error",
        });
      }
    }
    if (!retiringIds) await reconcileMissingAllocations(deps);
  });
}
