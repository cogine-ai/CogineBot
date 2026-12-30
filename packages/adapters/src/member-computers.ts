import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { computerStateRequiresRecovery, SandboxKind } from "@rakazo/contracts";
import type { Computer, PrismaClient } from "@rakazo/db";
import {
  createRepos,
  ensureMemberComputer,
  findLiveMemberChat,
  IsolationError,
  runAsSystem,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { expireComputerControl } from "./computer-control.js";
import { sleepComputerIfIdle } from "./computer-idle.js";
import {
  isAbandonedLifecycleClaim,
  quarantineAbandonedComputerOperation,
  requireComputerRecoveryProvider,
} from "./computer-lifecycle.js";
import {
  confirmComputerStop,
  inspectComputerPower,
  markClaimedComputerStop,
  stoppedComputerControl,
} from "./computer-power.js";
import { toComputerRef } from "./computer-support.js";
import { reconcileComputerUpdates } from "./computer-update.js";
import type { LocalAgentHomeStore } from "./home.js";

type Dependencies = { prisma: PrismaClient; sandbox: SandboxProvider };

export async function memberComputerKind(sandbox: SandboxProvider) {
  // An unavailable sandbox must not block text turns.
  const provider = sandbox.provisionKind
    ? await sandbox.provisionKind().catch(() => null)
    : sandbox.describe().id;
  const kind = SandboxKind.safeParse(provider);
  return kind.success && kind.data !== "desktop" ? kind.data : null;
}

export async function privateComputer(
  deps: Dependencies,
  viewer: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  grant: string,
) {
  const kind = await memberComputerKind(deps.sandbox);
  return kind && ensureMemberComputer(deps.prisma, viewer, botId, grant, kind);
}

// Only for computer and teaching routes. Management always uses the owner repository.
export async function computerBot(
  deps: Dependencies,
  actor: Actor,
  input: { botId: string; memberGrant?: string },
) {
  const { botId, memberGrant } = input;
  if (!memberGrant) return createRepos(deps.prisma).getBot(actor, botId);
  const chat = await findLiveMemberChat(deps.prisma, actor, botId);
  if (!chat || chat.memberGrant !== memberGrant || chat.thread.memberBotId !== botId)
    throw new IsolationError();
  const computer = await privateComputer(deps, actor, botId, memberGrant);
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

export async function reconcileComputerMaintenance(deps: CleanupDeps) {
  const failures: unknown[] = [];
  for (const reconcile of [reconcileComputerUpdates, reconcileMemberComputers]) {
    try {
      await reconcile(deps);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Computer updates and private computer cleanup both failed");
}

async function stopWithdrawnComputer(deps: CleanupDeps, machine: Computer) {
  const { id, state, providerRef, screenGeneration, spaceId, userId } = machine;
  if (machine.stopRequestedAt || state === "restoring" || state === "booting") {
    // Quarantine fences an abandoned operation. The next pass still owes the provider stop.
    await quarantineAbandonedComputerOperation(deps.prisma, machine);
    return;
  }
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
  let requested = false;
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
      await markClaimedComputerStop(deps.prisma, claim, context);
      requested = true;
      try {
        gone = (await confirmComputerStop(deps.sandbox, ref, context)) === "gone";
      } catch (error) {
        await deps.prisma.computer.updateMany({
          where: { ...claim, stopRequestedAt: { not: null } },
          data: { state: "quarantined", stopRequestedAt: null },
        });
        throw error;
      }
    }
  }
  await deps.prisma.computer.updateMany({
    where: { ...claim, stopRequestedAt: requested ? { not: null } : null },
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
}

// The queue lives on the old computer row. A later allocation gets a new id,
// home and provider reference even if this deletion needs several attempts.
export async function reconcileMemberComputers(deps: CleanupDeps) {
  return runAsSystem("finish revoked private computer stops and retirements", async () => {
    const rows = await deps.prisma.computer.findMany({
      where: {
        scope: "member",
        memberCleanup: { not: null },
        // Unidentified resources remain fenced until an operator supplies a
        // reference. They must not occupy every slot in the cleanup batch.
        NOT: {
          state: "quarantined",
          providerRef: null,
          controlLeaseId: null,
        },
      },
      orderBy: { updatedAt: "asc" },
      take: 20,
    });
    for (const machine of rows) {
      const { id, spaceId, userId, memberCleanup, providerRef, homeKey } = machine;
      if (machine.kind === "desktop" || !homeKey.startsWith("member-")) continue;
      try {
        if (machine.controlLeaseId) await expireComputerControl(deps, id, machine.controlLeaseId);
        if (memberCleanup === "stop") {
          await stopWithdrawnComputer(deps, machine);
          continue;
        }
        if (memberCleanup !== "retire" || machine.memberThreadId) continue;
        if (
          !providerRef &&
          (machine.stopRequestedAt ||
            ["booting", "restoring", "quarantined"].includes(machine.state))
        ) {
          await quarantineAbandonedComputerOperation(deps.prisma, machine);
          continue;
        }
        if (
          (["booting", "suspending", "restoring", "retiring"].includes(machine.state) ||
            machine.stopRequestedAt) &&
          !isAbandonedLifecycleClaim(machine.updatedAt)
        )
          continue;
        requireComputerRecoveryProvider(deps.sandbox, machine);
        const where = {
          id,
          scope: "member",
          memberCleanup,
          memberThreadId: null,
          providerRef,
          homeKey,
          updatedAt: machine.updatedAt,
        };
        const claim = await deps.prisma.computer.updateMany({ where, data: { state: "retiring" } });
        if (!claim.count) continue;
        if (providerRef) {
          await confirmComputerStop(
            deps.sandbox,
            toComputerRef(machine),
            { spaceId, userId, operationId: id, traceId: id, signal: new AbortController().signal },
            "destroy",
            { retireWorkspace: true },
          );
        }
        await deps.home.removeHome(homeKey);
        await deps.prisma.computer.deleteMany({
          where: { id, scope: "member", memberCleanup, memberThreadId: null, providerRef, homeKey },
        });
      } catch (error) {
        // Keep the row queued for the next reconciliation and continue with other homes.
        await deps.prisma.computer.updateMany({
          where: {
            id,
            memberCleanup,
            ...(memberCleanup === "stop" && {
              screenGeneration: machine.screenGeneration,
              updatedAt: machine.updatedAt,
            }),
          },
          data: { updatedAt: new Date(), ...(memberCleanup === "retire" && { state: "retired" }) },
        });
        getLogger().warn("Private computer cleanup pending", {
          reason: error instanceof Error ? error.name : "Error",
        });
      }
    }
  });
}
