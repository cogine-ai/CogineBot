import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import { ComputerResourceError } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserActFromTool } from "./browser-tools.js";
import {
  CORE_BUILTIN_TOOL_NAMES,
  findTools,
  isDeferredTool,
  partitionTools,
} from "./builtin-tool-bridge.js";
import {
  persistentComputerInstruction,
  selectBuiltinToolsForRun,
} from "./executor/model-request.js";
import { FakeBrowserProvider } from "./fake-browser.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { LocalAgentHomeStore } from "./home.js";
import {
  attachComputerPressureNotice,
  executeManageComputerTool,
  formatRecoverableComputerToolError,
  isRecoverableComputerResourceError,
} from "./manage-computer.js";
import { lazyRunComputer } from "./run-computer.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createTeamFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-manage-computer-"));
  roots.push(root);
  const sandbox = new FakeSandboxProvider();
  const home = new LocalAgentHomeStore(path.join(root, "homes"));

  const contextA: AdapterContext = {
    operationId: "op-a",
    traceId: "trace-a",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-a",
    runId: "run-a",
    screenLeaseId: "run-a:1",
    signal: new AbortController().signal,
  };
  const contextB: AdapterContext = {
    ...contextA,
    operationId: "op-b",
    botId: "bot-b",
    runId: "run-b",
    screenLeaseId: "run-b:1",
  };

  const provisioned = await sandbox.provision(
    { botId: "team-space-1", homePath: root, scope: "team" },
    contextA,
  );
  await home.writeFile(
    "team-space-1",
    "shared/summary.md",
    "# Shared Report\nAll facts preserved.",
    contextA,
  );
  await sandbox.writeFile(
    provisioned,
    {
      path: "shared/summary.md",
      content: new TextEncoder().encode("# Shared Report\nAll facts preserved."),
    },
    contextA,
  );
  await sandbox.connectScreen(provisioned, { view: "stream", interactive: false }, contextA);
  await sandbox.connectScreen(provisioned, { view: "stream", interactive: false }, contextB);

  const row = {
    id: "computer-team-1",
    spaceId: "space-1",
    homeKey: "team-space-1",
    scope: "team",
    state: "running",
    providerRef: provisioned.providerRef as string | null,
    providerAuthority: null as string | null,
    kind: provisioned.kind,
    controlHolder: "none",
    controlLeaseId: null as string | null,
    controlLeaseExpiresAt: null as Date | null,
    controlBotId: null as string | null,
    controlRunId: null as string | null,
    maintenanceId: null as string | null,
    homeRevision: "rev-1",
    restorePending: false,
    stopRequestedAt: null as Date | null,
    autoRecoveredAt: null as Date | null,
    screenGeneration: 1,
    controlFence: 0,
    executionFence: 0,
    runningSince: null as Date | null,
    runningObservedAt: null as Date | null,
    suspensionReason: null as string | null,
    workspaceSaveProgress: null,
    workspaceSaveFailure: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  const leases: Array<{
    computerId: string;
    botId: string;
    runId: string;
    fence: number;
    expiresAt: Date;
  }> = [
    {
      computerId: row.id,
      botId: "bot-a",
      runId: "run-a",
      fence: 1,
      expiresAt: new Date(Date.now() + 300_000),
    },
  ];
  const runs: Array<{
    id: string;
    botId: string;
    status: string;
    leaseExpiresAt: Date;
  }> = [
    {
      id: "run-a",
      botId: "bot-a",
      status: "running",
      leaseExpiresAt: new Date(Date.now() + 300_000),
    },
  ];
  const bots = [
    { id: "bot-a", name: "Bot A", archivedAt: null, computerSwitching: false },
    { id: "bot-b", name: "Bot B", archivedAt: null, computerSwitching: false },
  ];

  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: row.id }]),
    $transaction: vi.fn(async (work: (tx: PrismaClient) => Promise<unknown>) =>
      work(prisma as unknown as PrismaClient),
    ),
    botDeletion: {
      findMany: vi.fn(async () => []),
    },
    bot: {
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] }; computerId?: string } }) => {
          if (where?.id?.in) return bots.filter((b) => where.id!.in!.includes(b.id));
          return bots;
        },
      ),
      findFirst: vi.fn(
        async ({ where }: { where?: { id?: string } }) =>
          bots.find((b) => b.id === where?.id) ?? null,
      ),
    },
    computerExecutionLease: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { computerId: string; botId?: { not?: string }; expiresAt?: { gt: Date } };
        }) =>
          leases.filter(
            (l) =>
              l.computerId === where.computerId &&
              (!where.botId?.not || l.botId !== where.botId.not) &&
              (!where.expiresAt?.gt || l.expiresAt > where.expiresAt.gt),
          ),
      ),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            computerId: string;
            botId?: string | { not?: string };
            runId?: string | { not?: string };
            expiresAt?: { gt: Date };
          };
        }) =>
          leases.find(
            (l) =>
              l.computerId === where.computerId &&
              (typeof where.botId === "string"
                ? l.botId === where.botId
                : !where.botId?.not || l.botId !== where.botId.not) &&
              (typeof where.runId === "string"
                ? l.runId === where.runId
                : !where.runId?.not || l.runId !== where.runId.not) &&
              (!where.expiresAt?.gt || l.expiresAt > where.expiresAt.gt),
          ) ?? null,
      ),
    },
    run: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { id?: { not?: string }; botId?: { not?: string }; leaseExpiresAt?: { gt: Date } };
        }) =>
          runs.filter(
            (r) =>
              r.status === "running" &&
              (!where.id?.not || r.id !== where.id.not) &&
              (!where.botId?.not || r.botId !== where.botId.not) &&
              (!where.leaseExpiresAt?.gt || r.leaseExpiresAt > where.leaseExpiresAt.gt),
          ),
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { id?: { not?: string } } }) =>
          runs.find((r) => r.status === "running" && (!where.id?.not || r.id !== where.id.not)) ??
          null,
      ),
    },
    computer: {
      findUnique: vi.fn(async () => ({ ...row })),
      findUniqueOrThrow: vi.fn(async () => ({ ...row })),
      findFirst: vi.fn(async () => ({ ...row })),
      updateMany: vi.fn(async ({ where, data }) => {
        const now = new Date();
        if (where.executionLeases?.none?.botId?.not) {
          const excluded = where.executionLeases.none.botId.not;
          const foreignLive = leases.some((l) => l.botId !== excluded && l.expiresAt > now);
          if (foreignLive) return { count: 0 };
        }
        const scalarOk = [
          "id",
          "state",
          "providerRef",
          "kind",
          "updatedAt",
          "stopRequestedAt",
          "screenGeneration",
        ].every((key) => {
          if (!(key in where)) return true;
          if (key === "stopRequestedAt" && where[key]?.not === null) {
            return row.stopRequestedAt !== null;
          }
          const expected = where[key];
          const actual = row[key as keyof typeof row];
          if (expected instanceof Date && actual instanceof Date) {
            return expected.getTime() === actual.getTime();
          }
          if (expected && typeof expected === "object" && "in" in expected) {
            return (expected as { in: unknown[] }).in.includes(actual);
          }
          return expected === actual;
        });
        if (!scalarOk) return { count: 0 };
        if (
          (data.state &&
            data.state !== row.state &&
            !(row.state === "booting" && data.state === "running")) ||
          ("providerRef" in data && data.providerRef !== row.providerRef)
        ) {
          row.screenGeneration += 1;
        }
        Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
        return { count: 1 };
      }),
    },
  } as unknown as PrismaClient;

  const jobs: JobPublisher = {
    enqueue: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  const events = {
    append: vi.fn(async () => ({ seq: 1 })),
    notify: vi.fn(async () => undefined),
  } as unknown as ThreadEvents;

  return {
    root,
    sandbox,
    home,
    prisma,
    jobs,
    events,
    row,
    leases,
    runs,
    provisioned,
    contextA,
    contextB,
  };
}

describe("manage_computer deferred built-in catalog and prompt guidance", () => {
  it("keeps manage_computer out of hot listed schemas and discoverable via find_tool", () => {
    expect(CORE_BUILTIN_TOOL_NAMES.has("manage_computer")).toBe(false);
    expect(isDeferredTool("manage_computer")).toBe(true);

    const tools = selectBuiltinToolsForRun({
      graphicalToolsAllowed: true,
      groupId: null,
      trigger: "user",
      semanticMemoryEnabled: false,
      historyRetrievalEnabled: true,
      messagingChannelRun: false,
    });
    const { listed, deferred } = partitionTools(tools);
    expect(listed.map((t) => t.name)).not.toContain("manage_computer");
    expect(deferred.map((t) => t.name)).toContain("manage_computer");

    const byName = findTools(deferred, { names: ["manage_computer"] });
    expect(byName.tools.map((t) => t.name)).toEqual(["manage_computer"]);

    const byGroup = findTools(deferred, { group: "computer" });
    expect(byGroup.tools.map((t) => t.name)).toContain("manage_computer");
  });

  it("guides graphical bots toward manage_computer instead of helplessly reporting unavailable", () => {
    const prompt = persistentComputerInstruction({
      heldForTakeover: false,
      graphicalToolsAllowed: true,
      graphical: true,
    });
    expect(prompt).toContain("manage_computer");
    expect(prompt).not.toContain("report an unavailable browser instead");
  });
});

describe("manage_computer out-of-band self-healing, teammate isolation, and recovery guards", () => {
  it("recovers from threads_exhausted via reclaim_own without harming teammate Bot B's screen", async () => {
    const f = await createTeamFixture();
    f.sandbox.simulateResourceState(f.provisioned.id, {
      mode: "team",
      threadsUsed: 253,
      threadsLimit: 256,
      memoryUsedMB: 980,
      memoryLimitMB: 2048,
      openTabsByBot: { "bot-a": 24, "bot-b": 5 },
      threadsByBotScreen: { "bot-a": 140, "bot-b": 70 },
      sessionRestoreBots: ["bot-a", "bot-b"],
      exhaustedKind: "threads_exhausted",
    });

    // 1. First tool attempt hits threads_exhausted; lazyRunComputer does NOT abort the run.
    let aborted = false;
    const runComputer = lazyRunComputer(
      async () => {
        await f.sandbox.listFiles(f.provisioned, "shared", f.contextA);
        return f.provisioned;
      },
      (err) => {
        if (!isRecoverableComputerResourceError(err)) aborted = true;
      },
    );

    let caughtError: unknown;
    try {
      await runComputer.get();
    } catch (error) {
      caughtError = error;
    }
    expect(aborted).toBe(false);
    expect(caughtError).toBeInstanceOf(ComputerResourceError);
    runComputer.resetRecoverableStart(caughtError as object);
    expect(() => runComputer.throwIfFailed()).not.toThrow();

    const formatted = await formatRecoverableComputerToolError({
      error: caughtError,
      prisma: f.prisma,
      sandbox: f.sandbox,
      computerId: f.row.id,
      computerMode: "team",
      botId: "bot-a",
      runId: "run-a",
      context: f.contextA,
    });
    expect(formatted.resourceExhausted).toBe("threads_exhausted");
    expect(formatted.computerHealth).toMatchObject({
      mode: "team",
      threads: { used: 253, limit: 256 },
      ownScreen: { running: true, openTabs: 24, approxThreads: 140 },
    });
    expect(formatted.recoveryHint).toContain("manage_computer");

    // 2. Out-of-band inspect succeeds even while threads are exhausted.
    let recoverCount = 0;
    const runManage = (args: Record<string, unknown>) =>
      executeManageComputerTool(
        { prisma: f.prisma, sandbox: f.sandbox, home: f.home, jobs: f.jobs, events: f.events },
        {
          computerId: f.row.id,
          computerMode: "team",
          botId: "bot-a",
          runId: "run-a",
          heldForTakeover: false,
          context: f.contextA,
          ensureExecutionLease: async () => undefined,
          getRecoverCount: async () => recoverCount,
          recordRecovered: () => {
            recoverCount += 1;
            runComputer.invalidate();
          },
        },
        args,
      );

    const inspected = await runManage({ action: "inspect" });
    expect(inspected).toMatchObject({
      ok: true,
      action: "inspect",
      running: true,
      computerHealth: {
        threads: { used: 253, limit: 256 },
        ownScreen: { running: true, openTabs: 24 },
      },
    });

    // 3. reclaim_own drops Bot A's threads and session restore, leaving Bot B's screen intact.
    const reclaimed = await runManage({ action: "reclaim_own" });
    expect(reclaimed).toMatchObject({
      ok: true,
      action: "reclaim_own",
      scope: "own_screen",
      reclaimed: true,
      clearedSessionRestore: true,
      computerHealth: {
        threads: { used: 113, limit: 256 },
        ownScreen: { running: false },
      },
    });
    const box = f.sandbox.boxes.get(f.provisioned.id)!;
    expect(box.screens.has("bot-a")).toBe(false);
    expect(box.screens.has("bot-b")).toBe(true);
    expect(box.resources?.openTabsByBot.get("bot-b")).toBe(5);
    expect(box.resources?.sessionRestoreByBot.has("bot-b")).toBe(true);

    // Idempotent second reclaim reports reclaimed: false.
    await expect(runManage({ action: "reclaim_own" })).resolves.toMatchObject({
      ok: true,
      reclaimed: false,
    });

    // 4. Same Run retries original file read and succeeds.
    const ready = await runComputer.get();
    const content = new TextDecoder().decode(
      await f.sandbox.readFile(ready, "shared/summary.md", f.contextA),
    );
    expect(content).toBe("# Shared Report\nAll facts preserved.");
  });

  it("attaches a 1-line pressure notice only at >=80% utilization and 0 extra fields below 80%", async () => {
    const f = await createTeamFixture();
    f.sandbox.simulateResourceState(f.provisioned.id, {
      mode: "team",
      threadsUsed: 1500,
      threadsLimit: 2048,
      openTabsByBot: { "bot-a": 10 },
    });
    for await (const _ of f.sandbox.execute(f.provisioned, { argv: ["echo", "ok"] }, f.contextA)) {
      // drain
    }
    const lowWarning = f.sandbox.consumePressureWarning(f.provisioned, f.contextA);
    expect(lowWarning).toBeUndefined();
    expect(attachComputerPressureNotice({ stdout: "ok\n", code: 0 }, lowWarning)).toEqual({
      stdout: "ok\n",
      code: 0,
    });

    f.sandbox.simulateResourceState(f.provisioned.id, {
      mode: "team",
      threadsUsed: 1720,
      threadsLimit: 2048,
      openTabsByBot: { "bot-a": 28 },
    });
    for await (const _ of f.sandbox.execute(f.provisioned, { argv: ["echo", "ok"] }, f.contextA)) {
      // drain
    }
    const highWarning = f.sandbox.consumePressureWarning(f.provisioned, f.contextA);
    expect(highWarning).toContain("threads 1720/2048 (84%)");
    expect(highWarning).toContain("ownTabs=28");
    const withNotice = attachComputerPressureNotice({ stdout: "ok\n", code: 0 }, highWarning);
    expect(withNotice).toMatchObject({
      stdout: "ok\n",
      code: 0,
      resourceNotice: expect.stringContaining("manage_computer"),
    });
  });

  it("blocks recover_computer when a teammate holds an active lease or takeover, allows 1 lossless recovery when idle, and refuses a 2nd in the same run", async () => {
    const f = await createTeamFixture();
    // Simulate orphan processes filling threads while Bot B holds an active execution lease.
    f.sandbox.simulateResourceState(f.provisioned.id, {
      mode: "team",
      threadsUsed: 255,
      threadsLimit: 256,
      exhaustedKind: "threads_exhausted",
    });
    f.leases.push({
      computerId: f.row.id,
      botId: "bot-b",
      runId: "run-b",
      fence: 1,
      expiresAt: new Date(Date.now() + 300_000),
    });

    let recoverCount = 0;
    let latestRef = f.provisioned;
    const runManage = (args: Record<string, unknown>) =>
      executeManageComputerTool(
        {
          prisma: f.prisma,
          sandbox: f.sandbox,
          home: f.home,
          jobs: f.jobs,
          events: f.events,
          dataDir: f.root,
        },
        {
          computerId: f.row.id,
          computerMode: "team",
          botId: "bot-a",
          runId: "run-a",
          heldForTakeover: false,
          context: f.contextA,
          ensureExecutionLease: async () => undefined,
          getRecoverCount: async () => recoverCount,
          recordRecovered: (next) => {
            recoverCount += 1;
            latestRef = next;
          },
        },
        args,
      );

    // Blocked while Bot B holds a live ComputerExecutionLease.
    await expect(runManage({ action: "recover_computer" })).resolves.toMatchObject({
      ok: false,
      action: "recover_computer",
      reason: "teammate_active",
      activeBots: ["Bot B"],
    });

    // Clear Bot B's lease, then verify active user takeover also blocks recovery.
    f.leases.splice(1, 1);
    f.row.controlHolder = "user";
    f.row.controlLeaseId = "takeover-1";
    f.row.controlLeaseExpiresAt = new Date(Date.now() + 300_000);
    f.row.controlBotId = "bot-b";
    await expect(runManage({ action: "recover_computer" })).resolves.toMatchObject({
      ok: false,
      action: "recover_computer",
      reason: "teammate_active",
      takeoverActive: true,
      activeBots: ["Bot B"],
    });

    // Release takeover -> Bot B is now idle; recover_computer succeeds once and preserves files.
    f.row.controlHolder = "none";
    f.row.controlLeaseId = null;
    f.row.controlLeaseExpiresAt = null;
    f.row.controlBotId = null;

    const recovered = await runManage({ action: "recover_computer" });
    expect(recovered).toMatchObject({
      ok: true,
      action: "recover_computer",
      recovered: true,
    });
    const preserved = new TextDecoder().decode(
      await f.sandbox.readFile(latestRef, "shared/summary.md", f.contextA),
    );
    expect(preserved).toBe("# Shared Report\nAll facts preserved.");

    // Second recover_computer in the same runId is deterministically refused.
    await expect(runManage({ action: "recover_computer" })).resolves.toMatchObject({
      ok: false,
      action: "recover_computer",
      reason: "run_recovery_limit_reached",
    });
  });

  it("preserves uncertain outcome when ComputerResourceError happens after browser_act dispatch", async () => {
    const f = await createTeamFixture();
    const onLoginFillOutcome = vi.fn();
    const contextWithSignal = { ...f.contextA, signal: new AbortController().signal };
    const browserProvider = new FakeBrowserProvider();
    vi.spyOn(browserProvider, "act").mockRejectedValueOnce(
      new ComputerResourceError("threads_exhausted", "Thread limit exhausted.", {
        health: { mode: "team", threads: { used: 256, limit: 256 } },
      }),
    );
    let caught: unknown;
    try {
      await browserActFromTool(
        browserProvider,
        f.provisioned,
        contextWithSignal,
        { actions: [{ kind: "click", ref: "btn-submit" }] },
        { onLoginFillOutcome },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ComputerResourceError);
    expect((caught as ComputerResourceError).uncertain).toBe(true);
    expect((caught as ComputerResourceError).message).toMatch(/may have already run/i);
    expect(onLoginFillOutcome).toHaveBeenCalledOnce();

    const formatted = await formatRecoverableComputerToolError({
      error: caught,
      prisma: f.prisma,
      sandbox: f.sandbox,
      computerId: f.row.id,
      computerMode: "team",
      botId: "bot-a",
      runId: "run-a",
      context: f.contextA,
    });
    expect(formatted.uncertain).toBe(true);
    expect(formatted.resourceExhausted).toBe("threads_exhausted");
    expect(formatted.error).toMatch(/may have already run/i);
  });

  it("surfaces another in-flight run of the same bot in inspect and blocks recover_computer while that lease is live", async () => {
    const f = await createTeamFixture();
    const runManage = (runId: string, args: Record<string, unknown>) =>
      executeManageComputerTool(
        { prisma: f.prisma, sandbox: f.sandbox, home: f.home, jobs: f.jobs, events: f.events },
        {
          computerId: f.row.id,
          computerMode: "team",
          botId: "bot-a",
          runId,
          heldForTakeover: false,
          context: f.contextA,
          ensureExecutionLease: async () => undefined,
          getRecoverCount: async () => 0,
          recordRecovered: () => undefined,
        },
        args,
      );

    // Another run of bot-a sees ownOtherRunHoldingLease=true on inspect and cannot trigger recovery.
    const inspected = await runManage("run-holding-2", { action: "inspect" });
    expect(inspected).toMatchObject({
      ok: true,
      action: "inspect",
      running: true,
      ownOtherRunHoldingLease: true,
    });
    expect(String(inspected.note)).toContain("Another in-flight run of this bot");

    const blockedRecover = await runManage("run-holding-2", { action: "recover_computer" });
    expect(blockedRecover).toMatchObject({
      ok: false,
      action: "recover_computer",
      reason: "own_run_active",
      ownOtherRunHoldingLease: true,
    });

    // The run that owns the lease itself ("run-a") does NOT report ownOtherRunHoldingLease.
    const selfInspect = await runManage("run-a", { action: "inspect" });
    expect(selfInspect.ownOtherRunHoldingLease).toBeUndefined();
  });

  it("omits manage_computer guidance from persistentComputerInstruction when only manage_computer is disabled", () => {
    const instruction = persistentComputerInstruction({
      heldForTakeover: false,
      graphicalToolsAllowed: true,
      graphical: true,
      disabled: new Set(["manage_computer"]),
    });
    expect(instruction).not.toContain("manage_computer");
    expect(instruction).toContain("report an unavailable browser instead");
  });
});
