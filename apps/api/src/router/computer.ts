import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import {
  ComputerStorageFullError,
  computerControlExpireJobKey,
  SandboxUnavailableError,
} from "@rakazo/adapter-kit";
import type { ComputerExecutionLease } from "@rakazo/adapters";
import {
  acquireComputerExecutionLease,
  advanceControlGeneration,
  applyTeachingDesktopInput,
  assertCurrentComputerInput,
  ComputerBusyError,
  ComputerCheckpointChangedError,
  ComputerRecoveryRequiredError,
  canTrustComputerGoneError,
  clearInactiveUserComputerControl,
  computerActiveDeadline,
  computerActiveEpoch,
  computerBot,
  computerSupportsTerminal,
  computerSupportsUpdate,
  computerUpdateView,
  displayBotWorkspacePath,
  enqueueTakeoverContinuation,
  ensureComputerWorkspaceLayout,
  expireComputerControl,
  hasActiveComputerControl,
  isComputerScreenUnavailable,
  isDockerWorkspaceAliasPath,
  isSandboxGoneError,
  isSandboxUnsafeStop,
  LocalAgentHomeStore,
  matchesComputerProvisionRoute,
  needsProviderIdentityProof,
  powerProvider,
  provisionComputer,
  publishComputerPowerStatus,
  queueComputerUpdate,
  recordWithdrawnComputerGone,
  refreshStaleBoot,
  releaseComputerExecutionLease,
  replaceComputer,
  requestClaimedComputerStop,
  requireComputerProvider,
  requireComputerRecoveryProvider,
  resolveBotUploadPath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  resolveMemberAllocation,
  revokeScreenControl,
  saveComputerBeforeStop,
  scheduleComputerControlExpiry,
  scheduleComputerSleep,
  screenLeaseIdForRun,
  stoppedComputerControl,
  takeoverLeaseMs,
  toComputerRef,
  toControlRef,
  touchInteractiveComputer,
  touchRunningComputer,
} from "@rakazo/adapters";
import type { Actor, ComputerReleaseReason, ComputerStatus } from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_BYTES,
  ComputerCommandSchema,
  foldComputerCommands,
  MAX_COMPUTER_TEXT_FILE_BYTES,
} from "@rakazo/contracts";
import { COMPUTER_ACTIVE_RUN_STATUSES, DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import type { Computer, Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  bindWaitingTakeoverControl,
  ComputerLimitError,
  expireComputerExecutionLeases,
  IsolationError,
  lockMemberGrant,
  parseComputerMode,
  privateToolThread,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  cancelComputerCleanup,
  confirmComputerCleanup,
  planComputerCleanup,
} from "../computer-cleanup.js";
import {
  executionBlocksUserTakeover,
  resolveBusyBotName,
  toComputerStatus,
} from "../computer-status.js";
import { readComputerDiskUsage, workspaceFullRecovery } from "../computer-storage.js";
import { addScreenProxyCapability } from "../screen-proxy.js";
import type { RouterBindings } from "./context.js";
import { withIsolationNotFound } from "./context.js";
import type { RouterDeps } from "./shared.js";
import { computerContext, computerSuspensionClaim, mapComputerCheckpointError } from "./shared.js";

/** Each command writes a running and a done event, so this keeps about 100 commands. */
const COMPUTER_COMMAND_HISTORY_EVENTS = 200;

async function computerStatus(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  memberGrant?: string,
): Promise<ComputerStatus> {
  let bot: Awaited<ReturnType<typeof computerBot>>;
  try {
    bot = await computerBot(deps, actor, { botId, memberGrant });
    if (
      (await expireStaleComputerControl(deps, bot.computer)) ||
      (await refreshStaleBoot(deps, bot.computer))
    ) {
      bot = await computerBot(deps, actor, { botId, memberGrant });
    }
  } catch (error) {
    if (memberGrant && error instanceof SandboxUnavailableError)
      return toComputerStatus(botId, null, null, deps.sandbox, "unavailable");
    if (!memberGrant || !(error instanceof ComputerLimitError)) throw error;
    return toComputerStatus(botId, null, null, deps.sandbox, "limit");
  }
  const busyBotName = await resolveBusyBotName(deps.prisma, {
    computerId: bot.computer?.id,
    botId,
    botName: bot.name,
  });
  return toComputerStatus(botId, bot.computer, busyBotName, deps.sandbox);
}

/** Hand the user's screen control for this bot back, continuing any run waiting on it. */
async function releaseComputerControl(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  reason?: ComputerReleaseReason,
  memberGrant?: string,
): Promise<void> {
  const bot = await computerBot(deps, actor, { botId, memberGrant });
  if (!bot.computer) throw new IsolationError();
  const controlBotId = bot.computer.controlBotId;
  const controlLeaseId = bot.computer.controlLeaseId;
  if (bot.computer.controlHolder !== "user" || !controlBotId || controlBotId !== bot.id) return;
  if (!hasActiveComputerControl(bot.computer) || !controlLeaseId) {
    // Stale controlHolder=user. Prefer expiry (revokes provider control). If a lease id
    // remains after a failed revoke, keep it so reconciliation can retry.
    if (controlLeaseId) {
      await expireComputerControl(deps, bot.computer.id, controlLeaseId).catch(() => undefined);
    } else {
      await clearInactiveUserComputerControl(deps.prisma, bot.computer.id);
    }
    return;
  }
  // Serialize with skills/start. A lesson must not extend a lease being released.
  const { id, memberThreadId } = bot.computer;
  const claimed = await deps.prisma.$transaction(async (tx) => {
    if (memberGrant) {
      if (!memberThreadId) throw new IsolationError();
      await lockMemberGrant(tx, actor, memberThreadId, memberGrant);
    } else {
      await tx.$executeRaw`SELECT id FROM bots WHERE id = ${botId} FOR UPDATE`;
    }
    const recording = await tx.taughtSkill.findFirst({
      where: { botId, memberThreadId, status: "recording" },
      select: { id: true },
    });
    if (recording) return false;
    const result = await tx.computer.updateMany({
      where: { id, memberThreadId, controlLeaseId, controlBotId, controlHolder: "user" },
      // Keep the token for provider revocation and for retry on failure.
      data: { controlHolder: "none", controlLeaseExpiresAt: new Date() },
    });
    return result.count === 1;
  });
  if (!claimed) return;
  await revokeScreenControl(
    deps,
    bot.computer,
    computerContext(actor, controlBotId, "screen.release"),
    controlLeaseId,
  );

  const released = await deps.events.finalizeComputerControlRelease({
    spaceId: actor.spaceId,
    computerId: bot.computer.id,
    memberThreadId: bot.computer.memberThreadId,
    botId: controlBotId,
    runId: bot.computer.controlRunId,
    leaseId: controlLeaseId,
    holder: "bot",
    reason: reason ?? "released",
  });
  if (!released) return;
  // The lease-specific key makes this cancellation safe after a replacement takeover.
  await deps.jobs
    .cancel(computerControlExpireJobKey(bot.computer.id, controlLeaseId))
    .catch((error) => {
      // The expired job is harmless after the lease is cleared, so do not report a
      // failed release after the transaction has committed.
      getLogger().error("computer control expiry cancellation", error);
    });

  await enqueueTakeoverContinuation(deps.jobs, released.runId);
  scheduleComputerSleep(deps.jobs, bot.computer.id);
}

async function resetComputer(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  computer: Computer,
  memberGrant?: string,
): Promise<ComputerStatus> {
  const computerId = computer.id;
  const manualRunId = `reset:${randomUUID()}`;
  let lease: ComputerExecutionLease | null = null;
  try {
    requireComputerRecoveryProvider(deps.sandbox, computer);
    lease = await acquireComputerExecutionLease(deps.prisma, {
      computerId,
      runId: manualRunId,
      botId,
    });
    await replaceComputer(
      deps,
      computerId,
      "reset",
      {
        ...computerContext(actor, botId, "reset"),
        memberGrant,
        screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
      },
      "none",
      undefined,
      { handBackIdleTakeover: true },
    );
    scheduleComputerSleep(deps.jobs, computerId);
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      throw new ORPCError("CONFLICT", { message: "Computer is busy" });
    }
    throw mapComputerCheckpointError(error);
  } finally {
    await releaseComputerExecutionLease(deps.prisma, lease);
  }
  return computerStatus(deps, actor, botId, memberGrant);
}

async function expireStaleComputerControl(
  deps: RouterDeps,
  computer:
    | (NonNullable<Parameters<typeof hasActiveComputerControl>[0]> & {
        id: string;
        controlHolder?: string;
        state?: string;
        stopRequestedAt?: Date | null;
      })
    | null
    | undefined,
): Promise<boolean> {
  if (
    !computer ||
    computer.stopRequestedAt ||
    computer.state === "suspending" ||
    computer.state === "restoring" ||
    computer.state === "quarantined" ||
    computer.state === "needs_recovery" ||
    hasActiveComputerControl(computer)
  )
    return false;
  if (computer.controlHolder !== "user") {
    // Holder "none" with a surviving lease id is a revoke that failed mid-expiry;
    // retry it so the row does not sit busy forever.
    if (computer.controlLeaseId) {
      await expireComputerControl(deps, computer.id, computer.controlLeaseId).catch(
        () => undefined,
      );
      return true;
    }
    return false;
  }
  const leaseId = computer.controlLeaseId;
  // Keep a failed revoke's lease id so reconciliation can retry provider shutdown.
  if (leaseId) {
    await expireComputerControl(deps, computer.id, leaseId).catch(() => undefined);
    return true;
  }
  return clearInactiveUserComputerControl(deps.prisma, computer.id).catch(() => false);
}

async function computerScreenContext(
  prisma: PrismaClient,
  actor: Actor,
  computerId: string,
  botId: string,
  operationId: string,
): Promise<AdapterContext> {
  const context = computerContext(actor, botId, operationId);
  const lease = await prisma.computerExecutionLease.findUnique({
    where: { computerId_botId: { computerId, botId } },
    select: { runId: true, fence: true, expiresAt: true },
  });
  if (!lease || lease.expiresAt.getTime() <= Date.now()) return context;
  return { ...context, screenLeaseId: screenLeaseIdForRun(lease, lease.runId) };
}

/**
 * The provider killed this sandbox (idle timeout) while the row still says running. Clear the
 * dead ref so the UI offers a boot instead of 500ing, and rethrow anything else. Leave any
 * active control lease alone: expireComputerControl owns that release (provider screen-control,
 * events, takeover continuation).
 */
async function clearGoneSandbox(
  deps: RouterDeps,
  computer: {
    id: string;
    spaceId: string;
    userId: string;
    homeKey: string;
    kind: string;
    state: string;
    scope: string;
    screenGeneration: number;
    providerRef: string | null;
    providerAuthority?: string | null;
  },
  error: unknown,
): Promise<null> {
  if (
    !computer.providerRef ||
    computer.kind !== "e2b" ||
    !canTrustComputerGoneError(deps.sandbox, toComputerRef(computer)) ||
    !isSandboxGoneError(error) ||
    !(await matchesComputerProvisionRoute(deps.sandbox, toComputerRef(computer), computer.scope))
  )
    throw error;
  getLogger().error(`computer ${computer.id} sandbox ${computer.providerRef} is gone`, error);
  await deps.prisma.computer.updateMany({
    where: {
      id: computer.id,
      spaceId: computer.spaceId,
      userId: computer.userId,
      homeKey: computer.homeKey,
      kind: computer.kind,
      state: computer.state,
      screenGeneration: computer.screenGeneration,
      providerRef: computer.providerRef,
      maintenanceId: null,
      stopRequestedAt: null,
    },
    data: {
      state: "stopped",
      providerRef: null,
      runningSince: null,
      runningObservedAt: null,
      suspensionReason: null,
    },
  });
  return null;
}

async function keepComputerAwake(deps: RouterDeps, computerId: string) {
  await deps.prisma.computer.updateMany({
    where: { id: computerId, state: "running" },
    data: { updatedAt: new Date() },
  });
  scheduleComputerSleep(deps.jobs, computerId);
}

function withViewOnly(url: string, viewOnly: boolean) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("view_only", viewOnly ? "true" : "false");
    return parsed.toString();
  } catch {
    const join = url.includes("?") ? "&" : "?";
    return `${url}${join}view_only=${viewOnly ? "true" : "false"}`;
  }
}

async function computerSessionUrl(
  deps: RouterDeps,
  actor: Actor,
  input: { botId: string; memberGrant?: string },
  view: "screen" | "terminal",
) {
  let bot = await computerBot(deps, actor, input);
  if (await expireStaleComputerControl(deps, bot.computer)) {
    bot = await computerBot(deps, actor, input);
  }
  const computer = bot.computer;
  if (
    !computer?.providerRef ||
    computer.stopRequestedAt ||
    (computer.state !== "running" && computer.state !== "booting")
  ) {
    return { url: null };
  }
  const ref = toControlRef(computer);
  const provider = powerProvider(deps.sandbox, ref);
  if (!provider) return { url: null };
  const ready = computer.state === "running" && !computer.restorePending;
  const controlToken = ready && computer.controlBotId === bot.id ? computer.controlLeaseId : null;
  const interactive = Boolean(controlToken && hasActiveComputerControl(computer));
  let connect: (context: AdapterContext) => Promise<{ url: string | null }>;
  if (view === "terminal") {
    const open = provider.connectTerminal?.bind(provider);
    if (!ready || !open || !computerSupportsTerminal(computer.kind)) return { url: null };
    if (!interactive || !controlToken) {
      throw new ORPCError("FORBIDDEN", { message: "Take control first." });
    }
    if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) return { url: null };
    const cwd = resolveBotWorkspaceCwd(parseComputerMode(computer.scope), bot.id, undefined);
    connect = async (context) => {
      // Terminal can be the first interactive client after takeover, before the screen connects.
      await provider.setScreenControl?.(ref, true, context, controlToken);
      return open(ref, { controlToken, cwd }, context);
    };
  } else {
    if (interactive) await deps.billing?.assertAccess(actor);
    connect = (context) =>
      provider.connectScreen(
        ref,
        {
          view: "stream",
          interactive,
          ...(provider.billsWhileRunning?.(ref) === true ? { onlyIfRunning: true } : {}),
          controlToken: controlToken ?? undefined,
        },
        context,
      );
  }

  const screenContext = await computerScreenContext(deps.prisma, actor, computer.id, bot.id, view);
  // A failed response can still have installed the token. Check control
  // directly so a routing outage cannot terminate a live terminal.
  const cleanupUnverifiedScreen = async () => {
    if (!interactive || !computer.controlLeaseId) return;
    const active = await deps.prisma.computer.findFirst({
      where: {
        id: computer.id,
        providerRef: computer.providerRef,
        kind: computer.kind,
        state: "running",
        restorePending: false,
        stopRequestedAt: null,
        controlHolder: "user",
        controlBotId: bot.id,
        controlLeaseId: computer.controlLeaseId,
        controlLeaseExpiresAt: { gt: new Date() },
        ...(input.memberGrant && {
          memberCleanup: null,
          memberThread: { memberBotId: bot.id, memberGrant: input.memberGrant },
        }),
      },
      select: { id: true },
    });
    if (!active)
      await revokeScreenControl(deps, computer, screenContext, computer.controlLeaseId, {
        clearGoneRef: false,
      });
  };
  const cleanupAfterFailure = () =>
    cleanupUnverifiedScreen().catch(() => {
      getLogger().warn("Unverified screen control revocation pending");
    });
  const session = await connect(screenContext).catch(async (error: unknown) => {
    await cleanupAfterFailure();
    if (isComputerScreenUnavailable(error)) {
      throw new ORPCError("CONFLICT", { message: error.message });
    }
    // A stopped private desktop can still hold the member's files. Leave its
    // reference for explicit Open and let the preview show its normal Open action.
    if (
      view === "screen" &&
      input.memberGrant &&
      computer.kind !== "e2b" &&
      isSandboxGoneError(error)
    )
      return null;
    return clearGoneSandbox(deps, computer, error);
  });
  if (!session?.url) {
    if (session) await cleanupAfterFailure();
    return { url: null };
  }
  const current = await computerBot(deps, actor, input).catch(async (error: unknown) => {
    await cleanupAfterFailure();
    throw error;
  });
  const sameComputer =
    current.computer?.id === computer.id &&
    current.computer.providerRef === computer.providerRef &&
    current.computer.kind === computer.kind &&
    current.computer.homeKey === computer.homeKey &&
    !current.computer.stopRequestedAt &&
    ["running", "booting"].includes(current.computer.state);
  const sameHumanControl =
    sameComputer &&
    current.computer?.state === "running" &&
    !current.computer?.restorePending &&
    hasActiveComputerControl(current.computer) &&
    current.computer?.controlBotId === bot.id &&
    current.computer.controlLeaseId === computer.controlLeaseId;
  if (
    !sameComputer ||
    current.screenGeneration !== bot.screenGeneration ||
    current.computer?.screenGeneration !== computer.screenGeneration ||
    (interactive && !sameHumanControl)
  ) {
    if (interactive && !sameHumanControl)
      await revokeScreenControl(
        deps,
        computer,
        screenContext,
        computer.controlLeaseId ?? undefined,
        { clearGoneRef: false },
      );
    throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
  }
  scheduleComputerSleep(deps.jobs, computer.id);
  const viewUrl = withViewOnly(session.url, !interactive);
  return {
    url: addScreenProxyCapability(viewUrl, deps.env.screenProxySecret, deps.env.webOrigin, {
      botId: bot.id,
      computerId: computer.id,
      botGeneration: bot.screenGeneration,
      computerGeneration: computer.screenGeneration,
      controlLeaseId: computer.controlLeaseId,
    }),
  };
}

export function createComputerRoutes({
  computerStorageDeps,
  deps,
  memberAccess,
  repos,
  taughtSkills,
  procedures: { authed, newWork },
}: RouterBindings) {
  return {
    diskUsage: authed.computer.diskUsage.handler(async ({ context, input }) => {
      const result = await readComputerDiskUsage(input, context, computerStorageDeps);
      if (context.supportsStorageSelection || result.outcome.status !== "available") return result;
      const { data } = result.outcome;
      const candidates = data.candidates.map(({ path, logicalBytes }) => ({
        path,
        logicalBytes,
      }));
      return {
        ...result,
        outcome: { status: "available" as const, data: { ...data, candidates } },
      };
    }),
    planCleanup: authed.computer.planCleanup.handler(({ context, input }) =>
      planComputerCleanup(input, context, computerStorageDeps),
    ),
    confirmCleanup: authed.computer.confirmCleanup.handler(({ context, input }) =>
      confirmComputerCleanup(input, context, computerStorageDeps),
    ),
    cancelCleanup: authed.computer.cancelCleanup.handler(({ context, input }) =>
      cancelComputerCleanup(input, context, computerStorageDeps),
    ),
    status: withIsolationNotFound(authed)
      .computer.status.use(memberAccess)
      .handler(({ context, input }) =>
        computerStatus(deps, context.actor, input.botId, input.memberGrant),
      ),
    boot: newWork.computer.boot.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      if (!bot.computer) throw new IsolationError();
      const ref = bot.computer.providerRef ? toComputerRef(bot.computer) : undefined;
      const provider = ref && powerProvider(deps.sandbox, ref);
      const billable = ref && provider?.billsWhileRunning?.(ref) === true;
      if (input.onlyIfRunning && (billable || bot.computer.state !== "running" || !ref)) {
        return computerStatus(deps, context.actor, input.botId, input.memberGrant);
      }
      if (
        bot.computer.state === "running" &&
        !bot.computer.restorePending &&
        !bot.computer.stopRequestedAt &&
        bot.computer.kind !== "desktop" &&
        ref &&
        !billable &&
        // A dedicated workspace has no layout check that can detect an external stop.
        (!input.memberGrant || (provider && !provider.inspectPowerState)) &&
        !needsProviderIdentityProof(deps.sandbox, ref) &&
        (await matchesComputerProvisionRoute(deps.sandbox, ref, bot.computer.scope))
      ) {
        try {
          await ensureComputerWorkspaceLayout(
            deps.sandbox,
            ref,
            parseComputerMode(bot.computer.scope),
            bot.id,
            computerContext(context.actor, bot.id, "boot"),
          );
          scheduleComputerSleep(deps.jobs, bot.computer.id);
          return computerStatus(deps, context.actor, input.botId, input.memberGrant);
        } catch (error) {
          await clearGoneSandbox(deps, bot.computer, error);
        }
      }
      if (input.onlyIfRunning)
        return computerStatus(deps, context.actor, input.botId, input.memberGrant);
      const ctx = computerContext(context.actor, bot.id, "boot");
      const manualRunId = `boot:${randomUUID()}`;
      let lease: ComputerExecutionLease | null;
      try {
        lease = await acquireComputerExecutionLease(deps.prisma, {
          computerId: bot.computer.id,
          runId: manualRunId,
          botId: bot.id,
        });
      } catch (error) {
        if (error instanceof ComputerBusyError) {
          throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        }
        throw error;
      }
      try {
        await provisionComputer(deps, bot.computer.id, {
          ...ctx,
          memberGrant: input.memberGrant,
          screenLeaseId: screenLeaseIdForRun(lease, manualRunId),
        });
        scheduleComputerSleep(deps.jobs, bot.computer.id);
      } catch (error) {
        if (error instanceof ComputerBusyError) {
          throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        }
        throw mapComputerCheckpointError(error);
      } finally {
        await releaseComputerExecutionLease(deps.prisma, lease);
      }
      return computerStatus(deps, context.actor, input.botId, input.memberGrant);
    }),
    stop: authed.computer.stop.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      if (!bot.computer) throw new IsolationError();
      if (
        bot.computer.stopRequestedAt ||
        bot.computer.state === "quarantined" ||
        bot.computer.state === "needs_recovery"
      ) {
        throw mapComputerCheckpointError(new ComputerRecoveryRequiredError());
      }
      const busyStates = ["booting", "suspending", "restoring", "quarantined"];
      if (bot.computer.scope === "member") {
        // Only the active lifecycle operation can replace its provisional provider reference.
        if (busyStates.includes(bot.computer.state))
          throw mapComputerCheckpointError(new ComputerCheckpointChangedError());
        try {
          bot.computer = await resolveMemberAllocation(deps, bot.computer);
        } catch (error) {
          throw mapComputerCheckpointError(error);
        }
      }
      const controlLeaseId = bot.computer.controlLeaseId;
      const { now, previous, suspension: suspensionClaim } = computerSuspensionClaim(bot.computer);
      const claimed = await deps.prisma.computer.updateMany({
        where: {
          ...previous,
          // A private takeover or recording must release its screen before suspension.
          // Once suspending, the provider release can no longer be retried.
          ...(bot.computer.scope === "member" && { controlLeaseId: null }),
          state: {
            equals: previous.state,
            notIn: busyStates,
          },
          executionLeases: {
            none: { botId: { not: bot.id }, expiresAt: { gt: now } },
          },
        },
        data: { state: suspensionClaim.state, updatedAt: suspensionClaim.updatedAt },
      });
      if (claimed.count !== 1) {
        if (bot.computer.scope === "member" && controlLeaseId)
          throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        const foreignLease = await deps.prisma.computerExecutionLease.findFirst({
          where: {
            computerId: bot.computer.id,
            botId: { not: bot.id },
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        });
        if (foreignLease) {
          throw new ORPCError("CONFLICT", {
            message: "Other Team bots are still using this computer",
          });
        }
        throw mapComputerCheckpointError(new ComputerCheckpointChangedError());
      }
      let stopRequestedAt: Date | null = null;
      let state: "stopped" | "needs_recovery" = "stopped";
      try {
        const otherRun = await deps.prisma.run.findFirst({
          where: {
            botId: { not: bot.id },
            status: { in: [...COMPUTER_ACTIVE_RUN_STATUSES] },
            bot: { computerId: bot.computer.id },
            thread: { memberBotId: null },
          },
          select: { id: true },
        });
        if (otherRun) {
          throw new ORPCError("CONFLICT", {
            message: "Other Team bots are still using this computer",
          });
        }
        await expireComputerExecutionLeases(deps.prisma, {
          computerId: bot.computer.id,
          botId: bot.id,
        });
        let stopped: "stopped" | "gone" = "stopped";
        if (bot.computer.providerRef) {
          const ctx = computerContext(context.actor, bot.id, "stop");
          const ref = toComputerRef(bot.computer);
          const evidence = await saveComputerBeforeStop(
            deps,
            bot.computer,
            ref,
            ctx,
            suspensionClaim,
          );
          if (evidence === "stopped" || evidence === "gone") stopped = evidence;
          else {
            const stop = await requestClaimedComputerStop(
              deps,
              {
                ...suspensionClaim,
                executionLeases: { none: { expiresAt: { gt: new Date() } } },
              },
              ref,
              ctx,
            );
            stopped = stop.outcome;
            stopRequestedAt = stop.requestedAt;
          }
          if (evidence === "damaged" && stopped !== "gone") state = "needs_recovery";
        }
        const settled = await deps.prisma.computer.updateMany({
          where: { ...suspensionClaim, stopRequestedAt },
          data: {
            state,
            ...(bot.computer.runningSince ? { runningSince: null } : {}),
            ...(bot.computer.runningObservedAt ? { runningObservedAt: null } : {}),
            ...(bot.computer.suspensionReason ? { suspensionReason: null } : {}),
            stopRequestedAt: null,
            ...(state === "needs_recovery" || stopped === "gone" ? { restorePending: true } : {}),
            ...(stopped === "gone" ? { providerRef: null } : {}),
            ...stoppedComputerControl,
          },
        });
        if (!settled.count) {
          if (stopped === "gone" && stopRequestedAt)
            await recordWithdrawnComputerGone(
              deps.prisma,
              bot.computer,
              "suspending",
              stopRequestedAt,
            );
          throw new ComputerCheckpointChangedError();
        }
      } catch (error) {
        const uncertain = stopRequestedAt !== null || isSandboxUnsafeStop(error);
        const settled = await deps.prisma.computer
          .updateMany({
            where: {
              ...suspensionClaim,
              stopRequestedAt: stopRequestedAt ?? (uncertain ? { not: null } : null),
            },
            data: uncertain
              ? { state: "quarantined", stopRequestedAt: null, ...stoppedComputerControl }
              : { state: bot.computer.state },
          })
          .catch(() => undefined);
        if (uncertain && settled?.count === 1) {
          await publishComputerPowerStatus(deps, bot.computer, "quarantined").catch(
            (eventError) => {
              getLogger().error("publish computer stop status", eventError);
            },
          );
        }
        throw mapComputerCheckpointError(error);
      }
      await publishComputerPowerStatus(deps, bot.computer, state).catch((error) => {
        getLogger().error("publish computer stop status", error);
      });
      await deps.jobs.cancel(
        computerControlExpireJobKey(bot.computer.id, controlLeaseId ?? undefined),
      );
      return computerStatus(deps, context.actor, input.botId, input.memberGrant);
    }),
    recover: newWork.computer.recover.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (!bot.computer) throw new IsolationError();
      try {
        return await queueComputerUpdate(deps, bot.computer.id, bot.id, "recover");
      } catch (error) {
        if (error instanceof ComputerBusyError)
          throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        throw mapComputerCheckpointError(error);
      }
    }),
    reset: newWork.computer.reset
      .use(memberAccess)
      .handler(async ({ context: { actor }, input }) => {
        const { botId, memberGrant } = input;
        // Only reset an existing workspace. A stale confirmation must never create a new one.
        const computer = memberGrant
          ? await deps.prisma.computer.findUnique({
              where: {
                memberThreadId: (await privateToolThread(deps.prisma, actor, botId, memberGrant))
                  .id,
                spaceId: actor.spaceId,
                userId: actor.userId,
                scope: "member",
                memberCleanup: null,
              },
            })
          : (await repos.getBot(actor, botId)).computer;
        if (!computer) throw new IsolationError();
        return resetComputer(deps, actor, botId, computer, memberGrant);
      }),
    update: newWork.computer.update.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (!bot.computer) throw new IsolationError();
      if (!computerSupportsUpdate(bot.computer.kind))
        throw new ORPCError("BAD_REQUEST", {
          message: "Computer update is not available on this device",
        });
      try {
        return await queueComputerUpdate(deps, bot.computer.id, bot.id);
      } catch (error) {
        if (error instanceof ComputerBusyError)
          throw new ORPCError("CONFLICT", { message: "Computer is busy" });
        throw mapComputerCheckpointError(error);
      }
    }),
    updates: authed.computer.updates.handler(async ({ context }) => {
      const rows = await deps.prisma.computerUpdate.findMany({
        where: {
          status: { in: ["queued", "running", "interrupted", "failed"] },
          computer: {
            spaceId: context.actor.spaceId,
            bots: { some: { userId: context.actor.userId, archivedAt: null } },
          },
        },
        include: {
          computer: {
            include: {
              bots: {
                where: { userId: context.actor.userId, archivedAt: null },
                select: { id: true, name: true },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });
      return rows.map((row) => computerUpdateView(row, context.actor.isDeploymentOwner));
    }),
    releaseInterrupted: authed.computer.releaseInterrupted.handler(async ({ context, input }) => {
      if (!context.actor.isDeploymentOwner) throw new ORPCError("FORBIDDEN");
      // This is an attended lock release, never a heartbeat-based takeover.
      // The contract requires the operator's explicit workersStopped assertion.
      await deps.prisma.$transaction(async (tx) => {
        const update = await tx.computerUpdate.findFirst({
          where: {
            id: input.id,
            status: "interrupted",
            computer: {
              spaceId: context.actor.spaceId,
              bots: { some: { userId: context.actor.userId, archivedAt: null } },
            },
          },
          include: { computer: { select: { state: true, stopRequestedAt: true } } },
        });
        if (!update) throw new ORPCError("CONFLICT");
        const failed = await tx.computerUpdate.updateMany({
          where: { id: update.id, status: "interrupted" },
          data: { status: "failed" },
        });
        if (failed.count !== 1) throw new ORPCError("CONFLICT");
        const { state, stopRequestedAt } = update.computer;
        const quarantine = stopRequestedAt || state === "restoring" || state === "quarantined";
        const released = await tx.computer.updateMany({
          where: { id: update.computerId, maintenanceId: update.id, state, stopRequestedAt },
          data: {
            maintenanceId: null,
            state: quarantine ? "quarantined" : state === "needs_recovery" ? state : "error",
            ...(state === "restoring" ? { restorePending: true } : {}),
            ...(quarantine ? { stopRequestedAt: null, ...stoppedComputerControl } : {}),
          },
        });
        if (released.count !== 1) throw new ORPCError("CONFLICT");
      });
      return { ok: true as const };
    }),
    dismissUpdate: authed.computer.dismissUpdate.handler(async ({ context, input }) => {
      await deps.prisma.computerUpdate.updateMany({
        where: {
          id: input.id,
          status: "failed",
          computer: {
            spaceId: context.actor.spaceId,
            bots: { some: { userId: context.actor.userId, archivedAt: null } },
          },
        },
        data: { status: "dismissed" },
      });
      return { ok: true as const };
    }),
    takeover: newWork.computer.takeover.use(memberAccess).handler(async ({ context, input }) => {
      let bot = await computerBot(deps, context.actor, input);
      if (
        !bot.computer?.providerRef ||
        bot.computer.state !== "running" ||
        bot.computer.restorePending
      ) {
        throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
      }
      const { actor } = context;
      const { botId, memberGrant } = input;
      async function confirmTakeover(
        computerId: string,
        leaseId: string,
        deadline: Date,
        granted?: { takeoverRequested: boolean },
      ) {
        try {
          await scheduleComputerControlExpiry(deps.jobs, computerId, leaseId, deadline);
        } catch (error) {
          // The reconciler reschedules persisted deadlines. Another client may already
          // be using this lease, so a queue failure must not revoke it.
          getLogger().error("computer control expiry enqueue", error);
        }
        // Scheduling may outlive a release or a renewal. Serialize publication
        // with release in Thread -> Computer order and return the actual deadline.
        const threadId = bot.thread?.id;
        const { event, expiresAt } = await deps.prisma.$transaction(async (tx) => {
          if (memberGrant) {
            if (!threadId) throw new IsolationError();
            await lockMemberGrant(tx, actor, threadId, memberGrant);
          } else if (granted && threadId) {
            await tx.$executeRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
          }
          const [current] = await tx.$queryRaw<{ controlLeaseExpiresAt: Date | null }[]>`
            SELECT "controlLeaseExpiresAt" FROM computers
            WHERE id = ${computerId} AND "spaceId" = ${actor.spaceId}
              AND "controlBotId" = ${botId} AND "controlLeaseId" = ${leaseId}
              AND "controlHolder" = 'user' AND state = 'running' AND NOT "restorePending"
            FOR UPDATE`;
          const expiresAt = current?.controlLeaseExpiresAt;
          if (!expiresAt || expiresAt <= new Date())
            throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
          const event =
            granted &&
            threadId &&
            (await appendEventInTransaction(tx, {
              spaceId: actor.spaceId,
              threadId,
              botId,
              type: "computer.takeover.granted",
              payload: { leaseId, ...granted },
            }));
          return { expiresAt, event };
        });
        if (event) await deps.events.notify(event.threadId, event.seq);
        return { leaseId, expiresAt: expiresAt.toISOString() };
      }
      async function reuseTakeover(computer: Computer) {
        if (memberGrant) requireComputerProvider(deps.sandbox, toControlRef(computer));
        const leaseId = computer.controlLeaseId!;
        // A run may have requested takeover while the user already held control.
        await bindWaitingTakeoverControl(
          deps.prisma,
          {
            spaceId: actor.spaceId,
            botId,
            computerId: computer.id,
            controlLeaseId: leaseId,
            controlRunId: computer.controlRunId,
          },
          (id, seq) => deps.events.notify(id, seq),
        );
        return confirmTakeover(computer.id, leaseId, computer.controlLeaseExpiresAt!);
      }
      if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId === bot.id)
        return reuseTakeover(bot.computer);
      if (hasActiveComputerControl(bot.computer) && bot.computer.controlBotId !== bot.id) {
        const previousBotId = bot.computer.controlBotId!;
        await revokeScreenControl(
          deps,
          bot.computer,
          computerContext(context.actor, previousBotId, "screen.release"),
          bot.computer.controlLeaseId ?? undefined,
        );
        await deps.prisma.computer.updateMany({
          where: { id: bot.computer.id, controlLeaseId: bot.computer.controlLeaseId },
          data: {
            controlHolder: "none",
            controlLeaseId: null,
            controlLeaseExpiresAt: null,
            controlBotId: null,
            controlRunId: null,
          },
        });
        bot = await computerBot(deps, context.actor, input);
        if (!bot.computer) throw new IsolationError();
      }
      if (bot.computer.controlLeaseId) {
        await expireComputerControl(deps, bot.computer.id, bot.computer.controlLeaseId);
        bot = await computerBot(deps, context.actor, input);
      }
      if (!bot.computer) throw new IsolationError();
      // Gone-sandbox revoke may have marked the row stopped; do not fall through to the
      // running-state grant and return a confusing "control changed" conflict.
      if (
        !bot.computer.providerRef ||
        bot.computer.state !== "running" ||
        bot.computer.restorePending
      ) {
        throw new ORPCError("BAD_REQUEST", { message: "computer must be running" });
      }

      const computer = bot.computer;
      const memberScope = memberGrant
        ? {
            kind: computer.kind,
            providerRef: computer.providerRef,
            providerAuthority: computer.providerAuthority,
            stopRequestedAt: null,
            memberCleanup: null,
            memberThread: { memberGrant, memberBotId: botId },
          }
        : {};
      const grantControl = async (tx: Prisma.TransactionClient) => {
        if (memberGrant) {
          if (!computer.memberThreadId) throw new IsolationError();
          // Use the same lock order as private screen acquisition. A routine can
          // claim the screen between the initial desktop lookup and this transaction.
          await lockMemberGrant(tx, actor, computer.memberThreadId, memberGrant);
          await tx.$executeRaw`SELECT id FROM computers WHERE id = ${computer.id} FOR UPDATE`;
        }
        const executionLease = await tx.computerExecutionLease.findUnique({
          where: { computerId_botId: { computerId: computer.id, botId } },
        });
        const executionRun = executionLease
          ? await tx.run.findUnique({
              where: { id: executionLease.runId },
              select: { botId: true, status: true },
            })
          : null;
        // Dedicated computers do not hold Team execution leases. Preserve the pending
        // request recorded by pauseRunForTakeover instead of clearing its run binding.
        const dedicatedTakeoverRun =
          computer.scope !== "team" && computer.controlRunId
            ? await tx.run.findFirst({
                where: {
                  id: computer.controlRunId,
                  spaceId: actor.spaceId,
                  botId,
                  status: "waiting_takeover",
                },
                select: { id: true },
              })
            : null;
        const waitingForTakeover =
          Boolean(dedicatedTakeoverRun) ||
          (executionRun?.botId === botId &&
            (executionRun.status === "waiting_takeover" ||
              computer.controlRunId === executionLease?.runId));
        if (
          executionBlocksUserTakeover({
            hasLease: Boolean(executionLease),
            leaseExpiresAt: executionLease?.expiresAt,
            runStatus: executionRun?.status,
            takeoverRequested: waitingForTakeover,
          })
        ) {
          throw new ORPCError("CONFLICT", { message: "Stop the bot first" });
        }
        // Preserve expired execution leases so the next worker gets a higher fence.
        if (memberGrant) requireComputerProvider(deps.sandbox, toControlRef(computer));
        const leaseId = randomUUID();
        const expiresAt = new Date(Date.now() + takeoverLeaseMs());
        const { count } = await tx.computer.updateMany({
          where: {
            id: computer.id,
            state: "running",
            restorePending: false,
            maintenanceId: null,
            ...memberScope,
            ...(memberGrant && { screenGeneration: computer.screenGeneration }),
            controlHolder: { not: "user" },
            controlLeaseId: null,
            // A Dedicated run may request takeover after the snapshot above.
            // Retry rather than overwrite that newly recorded pending binding.
            ...(computer.scope !== "team" ? { controlRunId: computer.controlRunId } : {}),
          },
          data: {
            controlHolder: "user",
            controlLeaseId: leaseId,
            ...advanceControlGeneration(memberGrant),
            controlLeaseExpiresAt: expiresAt,
            controlBotId: botId,
            controlRunId:
              dedicatedTakeoverRun?.id ?? (waitingForTakeover ? executionLease?.runId : null),
            state: "running",
          },
        });
        return count === 1 ? { leaseId, expiresAt, takeoverRequested: waitingForTakeover } : null;
      };
      const granted = memberGrant
        ? await deps.prisma.$transaction(grantControl)
        : await grantControl(deps.prisma);
      if (!granted) {
        const current = await deps.prisma.computer.findUnique({
          where: { id: computer.id, ...memberScope },
        });
        if (!current) {
          if (!memberGrant) throw new IsolationError();
          // A stop or reset can invalidate the desktop without revoking chat access.
          await privateToolThread(deps.prisma, actor, botId, memberGrant);
        }
        if (
          !current ||
          current.restorePending ||
          !hasActiveComputerControl(current) ||
          current.controlBotId !== bot.id
        ) {
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
        }
        return reuseTakeover(current);
      }
      const result = await confirmTakeover(computer.id, granted.leaseId, granted.expiresAt, {
        takeoverRequested: granted.takeoverRequested,
      });
      scheduleComputerSleep(deps.jobs, computer.id);
      return result;
    }),
    release: authed.computer.release.use(memberAccess).handler(async ({ context, input }) => {
      await releaseComputerControl(
        deps,
        context.actor,
        input.botId,
        input.reason,
        input.memberGrant,
      );
      return { ok: true as const };
    }),
    input: newWork.computer.input.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      const computer = bot.computer;
      if (
        computer?.state !== "running" ||
        computer.restorePending ||
        !hasActiveComputerControl(computer) ||
        computer.controlBotId !== bot.id
      ) {
        await expireStaleComputerControl(deps, computer);
        throw new ORPCError("FORBIDDEN");
      }
      if (!computer.providerRef) return { ok: true as const };
      const sensitive = input.payload.sensitive === true;
      const skillId =
        typeof input.payload.skillId === "string" && input.payload.skillId
          ? input.payload.skillId
          : undefined;
      const mapped = {
        ...(input.kind === "key"
          ? { kind: "key" as const, key: String(input.payload.key ?? ""), sensitive }
          : input.kind === "clipboard"
            ? {
                kind: "clipboard" as const,
                text: String(input.payload.text ?? ""),
                sensitive,
              }
            : input.kind === "scroll"
              ? {
                  kind: "scroll" as const,
                  direction: input.payload.direction === "up" ? ("up" as const) : ("down" as const),
                  amount: Number(input.payload.amount ?? 3),
                  sensitive,
                }
              : {
                  kind: "pointer" as const,
                  x: Number(input.payload.x ?? 0),
                  y: Number(input.payload.y ?? 0),
                  button: (input.payload.button as "left" | "right" | undefined) ?? "left",
                  type:
                    (input.payload.type as "move" | "down" | "up" | "click" | undefined) ?? "click",
                  sensitive,
                }),
        ...(skillId ? { skillId } : {}),
      };
      const outcome = await taughtSkills.recordInput(
        { ...context.actor, memberGrant: input.memberGrant },
        bot.id,
        mapped,
        computer,
      );
      if (outcome === "stale") {
        if (skillId) {
          // Withdrawal also removes the recording. Only a current viewer can retry a conflict.
          if (input.memberGrant)
            await privateToolThread(deps.prisma, context.actor, bot.id, input.memberGrant);
          throw new ORPCError("CONFLICT", { message: "The teaching session changed" });
        }
        return { ok: true as const };
      }
      if (outcome !== "recorded") {
        if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) {
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
        }
        const result = await applyTeachingDesktopInput(deps.sandbox, computer, mapped, {
          ...computerContext(context.actor, bot.id, "input"),
          assertScreenInput: () =>
            assertCurrentComputerInput(deps.prisma, bot.id, computer, input.memberGrant),
        });
        if (result === "stale")
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
      }
      scheduleComputerSleep(deps.jobs, computer.id);
      return { ok: true as const };
    }),
    files: authed.computer.files.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      if (!bot.computer) throw new IsolationError();
      const computer = bot.computer;
      const computerMode = parseComputerMode(computer.scope);
      const ctx = computerContext(context.actor, bot.id, "files");
      const storedPath = resolveBotWorkspacePath(computerMode, bot.id, input.path);
      let entries: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
      if (
        input.source !== "saved" &&
        computer.state === "running" &&
        !computer.restorePending &&
        !computer.stopRequestedAt &&
        computer.providerRef
      ) {
        await deps.prisma.computer.updateMany({
          where: { id: computer.id, state: "running" },
          data: { updatedAt: new Date() },
        });
        scheduleComputerSleep(deps.jobs, computer.id);
        const ref = toComputerRef(computer);
        const provider = requireComputerProvider(deps.sandbox, ref);
        await ensureComputerWorkspaceLayout(provider, ref, computerMode, bot.id, ctx);
        entries = await provider.listFiles(ref, storedPath, ctx);
      } else if (computer.kind === "docker" && isDockerWorkspaceAliasPath(storedPath)) {
        throw new ORPCError("NOT_FOUND", {
          message:
            "Project files under /workspace are only available while the computer is running.",
        });
      } else {
        entries = await deps.home.list(computer.homeKey, storedPath, ctx);
      }
      return entries.map((entry) => ({
        ...entry,
        path: displayBotWorkspacePath(computerMode, bot.id, input.path, entry.path),
      }));
    }),
    readFile: authed.computer.readFile.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      if (!bot.computer) throw new IsolationError();
      const computerMode = parseComputerMode(bot.computer.scope);
      const ctx = computerContext(context.actor, bot.id, "read");
      const storedPath = resolveBotWorkspacePath(computerMode, bot.id, input.path);
      let content: string;
      if (
        input.source !== "saved" &&
        bot.computer.state === "running" &&
        !bot.computer.stopRequestedAt &&
        !bot.computer.restorePending &&
        bot.computer.providerRef
      ) {
        await deps.prisma.computer.updateMany({
          where: { id: bot.computer.id, state: "running" },
          data: { updatedAt: new Date() },
        });
        scheduleComputerSleep(deps.jobs, bot.computer.id);
        const ref = toComputerRef(bot.computer);
        const bytes = await requireComputerProvider(deps.sandbox, ref).readFile(
          ref,
          storedPath,
          ctx,
          {
            maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
          },
        );
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } else if (bot.computer.kind === "docker" && isDockerWorkspaceAliasPath(storedPath)) {
        throw new ORPCError("NOT_FOUND", {
          message:
            "Project files under /workspace are only available while the computer is running.",
        });
      } else {
        try {
          content = await deps.home.readFile(bot.computer.homeKey, storedPath, ctx, {
            maxBytes: MAX_COMPUTER_TEXT_FILE_BYTES,
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("agent home file exceeds ")) {
            throw new ORPCError("BAD_REQUEST", { message: "file is too large to preview" });
          }
          throw error;
        }
      }
      return { path: input.path, content };
    }),
    downloadFile: authed.computer.downloadFile
      .use(memberAccess)
      .handler(async ({ context, input }) => {
        const bot = await computerBot(deps, context.actor, input);
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        const storedPath = resolveBotWorkspacePath(
          parseComputerMode(computer.scope),
          bot.id,
          input.path,
        );
        const ctx = computerContext(context.actor, bot.id, "download");
        const live =
          input.source !== "saved" &&
          computer.state === "running" &&
          !computer.restorePending &&
          !computer.stopRequestedAt &&
          computer.providerRef;
        let bytes: Uint8Array;
        try {
          if (live) {
            await keepComputerAwake(deps, computer.id);
            const ref = toComputerRef(computer);
            bytes = await requireComputerProvider(deps.sandbox, ref).readFile(
              ref,
              storedPath,
              ctx,
              {
                maxBytes: ATTACHMENT_MAX_BYTES,
              },
            );
          } else if (computer.kind === "docker" && isDockerWorkspaceAliasPath(storedPath)) {
            throw new ORPCError("NOT_FOUND", {
              message:
                "Project files under /workspace are only available while the computer is running.",
            });
          } else if (deps.home instanceof LocalAgentHomeStore) {
            bytes = await deps.home.readFileBytes(
              computer.homeKey,
              storedPath,
              ATTACHMENT_MAX_BYTES,
            );
          } else {
            throw new ORPCError("CONFLICT", { message: "Start the computer first." });
          }
        } catch (error) {
          if (error instanceof Error && /exceeds|too large/i.test(error.message)) {
            throw new ORPCError("BAD_REQUEST", { message: "File is too large to download." });
          }
          throw error;
        }
        return { path: input.path, contentBase64: Buffer.from(bytes).toString("base64") };
      }),
    uploadFile: newWork.computer.uploadFile
      .use(memberAccess)
      .handler(async ({ context, input }) => {
        let bot = await computerBot(deps, context.actor, input);
        if (await expireStaleComputerControl(deps, bot.computer)) {
          bot = await computerBot(deps, context.actor, input);
        }
        const computer = bot.computer;
        if (!computer) throw new IsolationError();
        if (computer.state !== "running" || computer.restorePending || !computer.providerRef) {
          throw new ORPCError("CONFLICT", { message: "Start the computer first." });
        }
        if (!hasActiveComputerControl(computer) || computer.controlBotId !== bot.id) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        const content = Buffer.from(input.contentBase64, "base64");
        if (content.byteLength > ATTACHMENT_MAX_BYTES) {
          throw new ORPCError("BAD_REQUEST", { message: "File is too large to upload." });
        }
        let storedPath: string;
        try {
          storedPath = resolveBotUploadPath(parseComputerMode(computer.scope), bot.id, input.path);
        } catch (error) {
          if (error instanceof Error && /escapes/i.test(error.message)) {
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          }
          throw error;
        }
        if (!(await touchInteractiveComputer(deps.prisma, bot.id, computer))) {
          throw new ORPCError("CONFLICT", { message: "Computer control changed; try again" });
        }
        scheduleComputerSleep(deps.jobs, computer.id);
        const ref = toComputerRef(computer);
        try {
          await requireComputerProvider(deps.sandbox, ref).writeFile(
            ref,
            { path: storedPath, content },
            computerContext(context.actor, bot.id, "upload"),
          );
        } catch (error) {
          if (error instanceof ComputerStorageFullError && error.computer === ref) {
            const recovery =
              "computerSwitching" in bot ? workspaceFullRecovery(context.actor, bot) : undefined;
            if (recovery)
              throw new ORPCError("COMPUTER_STORAGE_FULL", {
                status: 507,
                message: "Not enough storage to upload this file.",
                data: recovery,
              });
          }
          throw error;
        }
        return { ok: true as const };
      }),
    commands: authed.computer.commands.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      const events = await deps.prisma.event.findMany({
        where: {
          spaceId: context.actor.spaceId,
          botId: bot.id,
          ...(input.memberGrant ? { threadId: bot.thread?.id } : { thread: { memberBotId: null } }),
          type: "computer.command",
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: COMPUTER_COMMAND_HISTORY_EVENTS,
        select: { payload: true, createdAt: true },
      });
      return foldComputerCommands(
        events.reverse().flatMap((event) => {
          const parsed = ComputerCommandSchema.safeParse(event.payload);
          return parsed.success
            ? [{ ...parsed.data, createdAt: event.createdAt.toISOString() }]
            : [];
        }),
      );
    }),
    windows: withIsolationNotFound(newWork)
      .computer.windows.use(memberAccess)
      .handler(async ({ context, input }) => {
        const bot = await computerBot(deps, context.actor, input);
        const computer = bot.computer;
        if (
          !computer?.providerRef ||
          computer.kind !== "docker" ||
          computer.state !== "running" ||
          computer.restorePending ||
          computer.stopRequestedAt ||
          computer.maintenanceId ||
          computer.spaceId !== context.actor.spaceId ||
          computer.userId !== context.actor.userId ||
          !hasActiveComputerControl(computer) ||
          computer.controlBotId !== bot.id ||
          !computer.controlLeaseId
        ) {
          throw new ORPCError("FORBIDDEN", { message: "Take control first." });
        }
        const dedicated = computer.scope === "dedicated" && computer.homeKey === bot.id;
        if (input.action.kind === "t3" && !dedicated) throw new ORPCError("FORBIDDEN");
        const ref = toControlRef(computer);
        const provider = powerProvider(deps.sandbox, ref);
        if (
          !provider?.desktopWindows ||
          !(await touchInteractiveComputer(deps.prisma, bot.id, computer, input.memberGrant))
        ) {
          throw new ORPCError("CONFLICT");
        }
        // Teaching records absolute coordinates. A second control tab must not resize the
        // display while another tab is demonstrating a task.
        const action =
          input.action.kind === "resize" &&
          (await deps.prisma.taughtSkill.findFirst({
            where: {
              botId: bot.id,
              memberThreadId: computer.memberThreadId ?? null,
              status: "recording",
            },
            select: { id: true },
          }))
            ? { kind: "resize" as const, ...DEFAULT_COMPUTER_SCREEN }
            : input.action;
        const state = await provider
          .desktopWindows(
            ref,
            { action, controlToken: computer.controlLeaseId },
            await computerScreenContext(deps.prisma, context.actor, computer.id, bot.id, "windows"),
          )
          .catch(() => {
            throw new ORPCError("CONFLICT", { message: "Desktop window unavailable." });
          });
        const current = (await computerBot(deps, context.actor, input)).computer;
        if (
          current?.id !== computer.id ||
          current.screenGeneration !== computer.screenGeneration ||
          current.providerRef !== computer.providerRef ||
          current.controlLeaseId !== computer.controlLeaseId ||
          current.controlBotId !== bot.id ||
          current.state !== "running" ||
          current.stopRequestedAt ||
          !hasActiveComputerControl(current)
        ) {
          throw new ORPCError("CONFLICT");
        }
        scheduleComputerSleep(deps.jobs, computer.id);
        return { ...state, t3: dedicated && state.t3 };
      }),
    terminalUrl: newWork.computer.terminalUrl
      .use(memberAccess)
      .handler(({ context, input }) => computerSessionUrl(deps, context.actor, input, "terminal")),
    screenUrl: authed.computer.screenUrl
      .use(memberAccess)
      .handler(({ context, input }) => computerSessionUrl(deps, context.actor, input, "screen")),
    heartbeat: authed.computer.heartbeat.use(memberAccess).handler(async ({ context, input }) => {
      const bot = await computerBot(deps, context.actor, input);
      if (bot.computer?.state === "running" && bot.computer.providerRef) {
        const ref = toComputerRef(bot.computer);
        const deadline = computerActiveDeadline(
          deps.sandbox,
          ref,
          computerActiveEpoch(bot.computer),
        );
        if (
          deadline &&
          deadline.getTime() <= Date.now() &&
          !hasActiveComputerControl(bot.computer)
        ) {
          return { ok: true as const };
        }
        const touched = await deps.prisma.computer.updateMany({
          where: {
            id: bot.computer.id,
            spaceId: bot.computer.spaceId,
            userId: bot.computer.userId,
            homeKey: bot.computer.homeKey,
            providerRef: bot.computer.providerRef,
            kind: bot.computer.kind,
            state: "running",
            maintenanceId: null,
            screenGeneration: bot.computer.screenGeneration,
            ...(bot.screenGeneration === null
              ? {
                  memberCleanup: null,
                  memberThread: { memberGrant: input.memberGrant, memberBotId: bot.id },
                }
              : {
                  bots: {
                    some: {
                      id: bot.id,
                      spaceId: context.actor.spaceId,
                      userId: context.actor.userId,
                      archivedAt: null,
                      computerSwitching: false,
                      screenGeneration: bot.screenGeneration,
                    },
                  },
                }),
          },
          data: { updatedAt: new Date() },
        });
        if (touched.count !== 1) return { ok: true as const };
        await touchRunningComputer(
          { sandbox: deps.sandbox, jobs: deps.jobs },
          {
            ...bot.computer,
            providerRef: bot.computer.providerRef,
          },
        ).catch(() => undefined);
      }
      return { ok: true as const };
    }),
  };
}
