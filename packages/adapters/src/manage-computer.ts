import type {
  AdapterContext,
  AgentHomeStore,
  ComputerHealthSnapshot,
  ComputerRef,
  ComputerResourceExhaustionKind,
  JobPublisher,
  ReclaimComputerScope,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { ComputerResourceError, ComputerStorageFullError } from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { COMPUTER_ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { hasActiveComputerControl } from "./computer-control.js";
import {
  ComputerBusyError,
  ComputerRecoveryRequiredError,
  replaceComputer,
  toComputerRef,
} from "./computer-lifecycle.js";
import { DESKTOP_HELD_FOR_TAKEOVER_MESSAGE } from "./takeover-resume.js";

const RECOVERABLE_COMPUTER_TEXT_RE =
  /Could not prepare Team Computer folders|OCI runtime exec failed|procReady not received|unable to start container process|resource temporarily unavailable|cannot fork|can't start new thread|pthread_create|failed to create new OS thread|\bENOSPC\b|No space left on device/i;

export const MANAGE_COMPUTER_RECOVERY_HINT =
  'Use find_tool({ names: ["manage_computer"] }) then use_tool to run manage_computer({ action: "reclaim_own" }) first, or manage_computer({ action: "recover_computer" }) when teammates are idle.';

export function isRecoverableComputerResourceError(error: unknown): boolean {
  if (error instanceof ComputerResourceError || error instanceof ComputerStorageFullError) {
    return true;
  }
  return error instanceof Error && RECOVERABLE_COMPUTER_TEXT_RE.test(error.message);
}

function inferExhaustionKind(error: unknown): ComputerResourceExhaustionKind {
  if (error instanceof ComputerResourceError) return error.kind;
  if (error instanceof ComputerStorageFullError) return "disk_full";
  const text = error instanceof Error ? error.message : String(error);
  if (/\bENOSPC\b|no space left on device/i.test(text)) return "disk_full";
  if (
    /can't start new thread|pthread_create|failed to create new OS thread|cannot fork|procReady not received|resource temporarily unavailable/i.test(
      text,
    )
  ) {
    return "threads_exhausted";
  }
  if (/cannot allocate memory|out of memory|\bENOMEM\b/i.test(text)) return "memory_exhausted";
  return "exec_unresponsive";
}

async function hasOtherOwnComputerLease(
  prisma: PrismaClient,
  input: { computerId: string; botId: string; runId: string },
): Promise<boolean> {
  const lease = await prisma.computerExecutionLease.findFirst({
    where: {
      computerId: input.computerId,
      botId: input.botId,
      runId: { not: input.runId },
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  return Boolean(lease);
}

const OWN_LEASE_INSPECT_NOTE =
  "Another in-flight run of this bot currently holds the computer lock. Wait for it to finish instead of retrying computer tools or recovering the computer.";

async function queryActiveTeammates(
  prisma: PrismaClient,
  input: {
    computerId: string;
    botId: string;
    runId: string;
    controlBotId?: string | null;
    takeoverActive: boolean;
  },
): Promise<string[]> {
  const now = new Date();
  const [leases, foreignRuns] = await Promise.all([
    prisma.computerExecutionLease.findMany({
      where: {
        computerId: input.computerId,
        botId: { not: input.botId },
        expiresAt: { gt: now },
      },
      select: { botId: true },
    }),
    prisma.run.findMany({
      where: {
        id: { not: input.runId },
        botId: { not: input.botId },
        status: { in: [...COMPUTER_ACTIVE_RUN_STATUSES] },
        leaseExpiresAt: { gt: now },
        bot: { computerId: input.computerId },
        thread: { memberBotId: null },
      },
      select: { botId: true },
    }),
  ]);
  const ids = new Set<string>();
  for (const row of leases) ids.add(row.botId);
  for (const row of foreignRuns) ids.add(row.botId);
  if (input.takeoverActive && input.controlBotId && input.controlBotId !== input.botId) {
    ids.add(input.controlBotId);
  }
  if (ids.size === 0) return [];
  const bots = await prisma.bot.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, name: true },
  });
  const namesById = new Map(bots.map((b) => [b.id, b.name]));
  return [...ids].map((id) => namesById.get(id) ?? id).sort((a, b) => a.localeCompare(b));
}

function enrichHealthWithTeammates(
  raw: ComputerHealthSnapshot | undefined,
  computerMode: ComputerMode,
  activeBots: string[],
  includeNames: boolean,
): ComputerHealthSnapshot | undefined {
  if (!raw && computerMode !== "team") return undefined;
  const base: ComputerHealthSnapshot = {
    ...(raw ?? {}),
    mode: computerMode === "team" ? "team" : "dedicated",
  };
  delete base.pressureWarning;
  if (computerMode === "team") {
    base.teammates = {
      activeRuns: activeBots.length,
      ...(includeNames && activeBots.length > 0 ? { activeBots } : {}),
      retainedScreens: raw?.teammates?.retainedScreens ?? 0,
    };
  }
  return base;
}

export async function formatRecoverableComputerToolError(input: {
  error: unknown;
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  computerId: string;
  computerMode: ComputerMode;
  botId: string;
  runId: string;
  context: AdapterContext;
}): Promise<{
  error: string;
  resourceExhausted: ComputerResourceExhaustionKind;
  uncertain?: boolean;
  computerHealth?: ComputerHealthSnapshot;
  recoveryHint: string;
}> {
  const kind = inferExhaustionKind(input.error);
  let rawHealth = input.error instanceof ComputerResourceError ? input.error.health : undefined;

  const stored = await input.prisma.computer
    .findUnique({ where: { id: input.computerId } })
    .catch(() => null);
  if (!rawHealth && stored?.providerRef && input.sandbox.inspectComputerHealth) {
    rawHealth = await input.sandbox
      .inspectComputerHealth(toComputerRef(stored), input.context)
      .catch(() => undefined);
  }
  const takeoverActive = stored ? hasActiveComputerControl(stored) : false;
  const activeBots =
    input.computerMode === "team"
      ? await queryActiveTeammates(input.prisma, {
          computerId: input.computerId,
          botId: input.botId,
          runId: input.runId,
          controlBotId: stored?.controlBotId,
          takeoverActive,
        }).catch(() => [])
      : [];

  const computerHealth = enrichHealthWithTeammates(
    rawHealth,
    input.computerMode,
    activeBots,
    false,
  );
  const message =
    input.error instanceof Error && input.error.message
      ? input.error.message
      : "Computer resource limit exhausted.";

  const uncertain = input.error instanceof ComputerResourceError && input.error.uncertain === true;
  return {
    error: message,
    resourceExhausted: kind,
    ...(uncertain ? { uncertain: true } : {}),
    ...(computerHealth ? { computerHealth } : {}),
    recoveryHint: MANAGE_COMPUTER_RECOVERY_HINT,
  };
}

export function attachComputerPressureNotice<T>(result: T, warning: string | undefined): T {
  if (!warning || !result || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  return { ...(result as Record<string, unknown>), resourceNotice: warning } as T;
}

export async function executeManageComputerTool(
  deps: {
    prisma: PrismaClient;
    sandbox: SandboxProvider;
    home: AgentHomeStore;
    jobs: JobPublisher;
    events: ThreadEvents;
    dataDir?: string;
  },
  options: {
    computerId: string;
    computerMode: ComputerMode;
    botId: string;
    runId: string;
    heldForTakeover: boolean;
    context: AdapterContext;
    ensureExecutionLease: () => Promise<void>;
    getRecoverCount: () => Promise<number>;
    recordRecovered: (next: ComputerRef) => void;
  },
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (action !== "inspect" && action !== "reclaim_own" && action !== "recover_computer") {
    return {
      ok: false,
      error: 'action must be "inspect", "reclaim_own", or "recover_computer".',
    };
  }

  const stored = await deps.prisma.computer.findUniqueOrThrow({
    where: { id: options.computerId },
  });
  const takeoverActive = options.heldForTakeover || hasActiveComputerControl(stored);
  const [activeBots, ownOtherRunHoldingLease] = await Promise.all([
    options.computerMode === "team"
      ? queryActiveTeammates(deps.prisma, {
          computerId: options.computerId,
          botId: options.botId,
          runId: options.runId,
          controlBotId: stored.controlBotId,
          takeoverActive,
        })
      : Promise.resolve([]),
    hasOtherOwnComputerLease(deps.prisma, {
      computerId: options.computerId,
      botId: options.botId,
      runId: options.runId,
    }),
  ]);

  if (action === "inspect") {
    const notRunning =
      !stored.providerRef || stored.state === "stopped" || stored.state === "suspended";
    if (notRunning) {
      return {
        ok: true,
        action: "inspect",
        state: stored.state,
        running: false,
        ...(takeoverActive ? { takeoverActive: true } : {}),
        ...(ownOtherRunHoldingLease
          ? { ownOtherRunHoldingLease: true, note: OWN_LEASE_INSPECT_NOTE }
          : {}),
        computerHealth: enrichHealthWithTeammates(
          undefined,
          options.computerMode,
          activeBots,
          true,
        ) ?? { mode: options.computerMode === "team" ? "team" : "dedicated" },
      };
    }
    const ref = toComputerRef(stored);
    const rawHealth = await deps.sandbox
      .inspectComputerHealth?.(ref, options.context)
      .catch(() => undefined);
    const computerHealth = enrichHealthWithTeammates(
      rawHealth,
      options.computerMode,
      activeBots,
      true,
    ) ?? {
      mode: options.computerMode === "team" ? "team" : "dedicated",
    };
    return {
      ok: true,
      action: "inspect",
      state: stored.state,
      running: stored.state === "running",
      ...(takeoverActive ? { takeoverActive: true } : {}),
      ...(ownOtherRunHoldingLease
        ? { ownOtherRunHoldingLease: true, note: OWN_LEASE_INSPECT_NOTE }
        : {}),
      computerHealth,
    };
  }

  if (action === "reclaim_own") {
    const rawScope = args.scope === undefined ? "own_screen" : String(args.scope).trim();
    if (rawScope !== "own_screen" && rawScope !== "extra_tabs") {
      return {
        ok: false,
        action: "reclaim_own",
        error: 'scope must be "own_screen" or "extra_tabs".',
      };
    }
    const scope: ReclaimComputerScope = rawScope;
    if (
      options.heldForTakeover ||
      (hasActiveComputerControl(stored) &&
        (!stored.controlBotId || stored.controlBotId === options.botId))
    ) {
      return {
        ok: false,
        action: "reclaim_own",
        scope,
        reclaimed: false,
        reason: "takeover_active",
        error: DESKTOP_HELD_FOR_TAKEOVER_MESSAGE,
      };
    }
    await options.ensureExecutionLease();
    if (!stored.providerRef || stored.state === "stopped" || stored.state === "suspended") {
      return {
        ok: true,
        action: "reclaim_own",
        scope,
        reclaimed: false,
        reason: "computer_not_running",
      };
    }
    const ref = toComputerRef(stored);
    if (deps.sandbox.reclaimBotResources) {
      const outcome = await deps.sandbox.reclaimBotResources(ref, { scope }, options.context);
      const computerHealth = enrichHealthWithTeammates(
        outcome.health,
        options.computerMode,
        activeBots,
        true,
      );
      const { health: _rawHealth, ...rest } = outcome;
      return {
        ...rest,
        action: "reclaim_own",
        ...(computerHealth ? { computerHealth } : {}),
      };
    }
    if (scope === "own_screen" && deps.sandbox.releaseScreen) {
      await deps.sandbox.releaseScreen(ref, options.context, { onlyIfRunning: true });
      return {
        ok: true,
        action: "reclaim_own",
        scope,
        reclaimed: true,
      };
    }
    return {
      ok: false,
      action: "reclaim_own",
      scope,
      reclaimed: false,
      reason: "unsupported_provider",
    };
  }

  // action === "recover_computer"
  if (ownOtherRunHoldingLease) {
    return {
      ok: false,
      action: "recover_computer",
      reason: "own_run_active",
      ownOtherRunHoldingLease: true,
      error:
        "Cannot recover the computer while another in-flight run of this bot holds its execution lease. Wait for that run to finish.",
    };
  }
  if (takeoverActive || activeBots.length > 0) {
    return {
      ok: false,
      action: "recover_computer",
      reason: "teammate_active",
      activeBots,
      ...(takeoverActive ? { takeoverActive: true } : {}),
      error: takeoverActive
        ? "Cannot recover the computer while a user holds active screen control."
        : `Cannot recover the Team Computer while teammates are active (${activeBots.join(", ")}). Use reclaim_own or wait until teammates finish.`,
    };
  }

  const priorRecoveries = await options.getRecoverCount();
  if (priorRecoveries >= 1) {
    return {
      ok: false,
      action: "recover_computer",
      reason: "run_recovery_limit_reached",
      error:
        "This run has already recovered the computer once. Stop retrying recover_computer and report the issue to the user.",
    };
  }

  await options.ensureExecutionLease();
  try {
    const nextRef = await replaceComputer(
      deps,
      options.computerId,
      "recover",
      options.context,
      "bot",
      undefined,
      { allowActiveRunId: options.runId },
    );
    options.recordRecovered(nextRef);
    const rawHealth = await deps.sandbox
      .inspectComputerHealth?.(nextRef, options.context)
      .catch(() => undefined);
    const computerHealth = enrichHealthWithTeammates(rawHealth, options.computerMode, [], true);
    return {
      ok: true,
      action: "recover_computer",
      recovered: true,
      ...(computerHealth ? { computerHealth } : {}),
    };
  } catch (error) {
    if (error instanceof ComputerBusyError) {
      const latestStored = await deps.prisma.computer
        .findUnique({ where: { id: options.computerId } })
        .catch(() => null);
      const latestTakeover =
        options.heldForTakeover || (latestStored ? hasActiveComputerControl(latestStored) : false);
      const latestTeammates =
        options.computerMode === "team"
          ? await queryActiveTeammates(deps.prisma, {
              computerId: options.computerId,
              botId: options.botId,
              runId: options.runId,
              controlBotId: latestStored?.controlBotId,
              takeoverActive: latestTakeover,
            }).catch(() => [])
          : [];
      return {
        ok: false,
        action: "recover_computer",
        reason: "teammate_active",
        activeBots: latestTeammates,
        ...(latestTakeover ? { takeoverActive: true } : {}),
        error: latestTakeover
          ? "Cannot recover the computer while a user holds active screen control."
          : latestTeammates.length > 0
            ? `Cannot recover the Team Computer while teammates are active (${latestTeammates.join(", ")}).`
            : "Computer is currently busy with another lifecycle transition. Try again shortly.",
      };
    }
    if (error instanceof ComputerRecoveryRequiredError) {
      return {
        ok: false,
        action: "recover_computer",
        reason: "recovery_blocked",
        error: error.message,
      };
    }
    throw error;
  }
}
