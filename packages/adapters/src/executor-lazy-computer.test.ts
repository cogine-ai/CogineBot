import type {
  AdapterContext,
  AgentRunRequest,
  ComputerRef,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import {
  SandboxRateLimitError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as botMessages from "./bot-messages.js";
import { BoxSandboxEmulator } from "./box-emulator.js";
import type * as ComputerLifecycleModule from "./computer-lifecycle.js";
import { ComputerRecoveryRequiredError } from "./computer-lifecycle.js";
import { SingleScreenClaimTracker } from "./computer-screens.js";
import { DaytonaSandboxEmulator } from "./daytona-emulator.js";
import { ManagedSandboxEmulator } from "./e2b-emulator.js";
import { createRunExecutor } from "./executor.js";
import { ModelProviderRunError, TransientModelError } from "./model-output-recovery.js";
import { routineTimerNonce } from "./routine-coalescing.js";
import { ROUTINE_BILLING_FAILURE } from "./routine-failure-pause.js";

const provisionComputer = vi.hoisted(() => vi.fn());

const leaseBoundary = vi.hoisted(() => ({ real: false }));

vi.mock("./computer-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ComputerLifecycleModule>();
  return {
    ...actual,
    acquireComputerExecutionLease: (
      ...args: Parameters<typeof actual.acquireComputerExecutionLease>
    ) =>
      leaseBoundary.real ? actual.acquireComputerExecutionLease(...args) : Promise.resolve(null),
    acquireDedicatedScreenLeaseFence: async () => null,
    provisionComputer,
  };
});

const COMPUTER: ComputerRef = {
  id: "sandbox-1",
  botId: "home-1",
  kind: "e2b",
  providerRef: "sandbox-1",
};

/** A routine run whose model makes the given tool calls, then answers. */
async function runRoutine(
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>,
  options: {
    takeover?: boolean;
    abortBeforeTools?: boolean;
    abortBeforeClaim?: boolean;
    setupFailures?: number;
    onRunStarted?: () => void;
    modelId?: string;
    trigger?: "user" | "bot_message" | "messaging";
    clientNonce?: string;
    runtimeError?: Error;
    notifyOnFinish?: boolean;
    secrets?: string[];
    finalizeResult?: { continuationRunId: string | null; routineRetryAt?: Date } | null;
    /** The routine is the Bot's own one-off check on a watched T3 thread. */
    t3Check?: boolean;
    t3BindingUnavailable?: boolean;
    loseClaim?: boolean;
    emulator?: ManagedSandboxEmulator;
    resume?: {
      checkpoint: "takeover" | "takeover-skipped" | null;
      releasedDuringSetup?: "takeover" | "takeover-skipped";
      releasedWhileLoadingMemory?: "takeover" | "takeover-skipped";
      pendingCard?: boolean;
      providerRef?: string | null;
      currentComputer?: {
        kind?: ComputerRef["kind"];
        providerRef?: string;
        screenGeneration?: number;
        state?: "stopped" | "suspended";
        maintenanceId?: string;
        controlLeaseId?: string;
        controlHolder?: "user";
      };
    };
    computer?: {
      storedKind: ComputerRef["kind"];
      providerKind: ComputerRef["kind"];
      graphical: boolean;
      provisionKind?: ComputerRef["kind"];
    };
  } = {},
) {
  leaseBoundary.real = Boolean(options.resume);
  const run = {
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: options.resume?.checkpoint === null ? "waiting_takeover" : "queued",
    trigger: options.trigger ?? (options.resume?.pendingCard ? "user" : "routine"),
    routineId: options.resume?.pendingCard ? null : "routine-1",
    clientNonce: options.clientNonce ?? null,
    retryOfRunId: null,
    leaseFence: options.resume ? 3 : 0,
    leaseOwner: null as string | null,
    leaseExpiresAt: null as Date | null,
    checkpoint: options.resume?.checkpoint ?? null,
  };
  const storedComputer = {
    id: "computer-1",
    scope: options.resume ? "team" : "dedicated",
    state: "running",
    maintenanceId: null,
    updatedAt: new Date(),
    kind: options.computer?.storedKind ?? "e2b",
    providerRef:
      options.resume?.providerRef === undefined ? "sandbox-1" : options.resume.providerRef,
    homeKey: "home-1",
    screenGeneration: 7,
    controlLeaseId: null,
    controlHolder: "none",
  };
  const currentComputer = { ...storedComputer, ...options.resume?.currentComputer };
  const retainedLease = {
    computerId: storedComputer.id,
    botId: run.botId,
    runId: run.id,
    fence: 7,
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
  };
  const takeoverTx = {
    $queryRaw: vi.fn(async (query: TemplateStringsArray, ...values: unknown[]) => {
      const sql = query.join("");
      if (
        sql.includes("FROM runs") &&
        sql.includes('"leaseOwner"') &&
        sql.includes("FOR UPDATE SKIP LOCKED")
      ) {
        const [runId, botId, workerId, fence, now] = values;
        return run.id === runId &&
          run.botId === botId &&
          run.status === "running" &&
          run.leaseOwner === workerId &&
          run.leaseFence === fence &&
          now instanceof Date &&
          run.leaseExpiresAt &&
          run.leaseExpiresAt > now
          ? [{ id: run.id }]
          : [];
      }
      return [];
    }),
    run: { findFirst: vi.fn(async () => run) },
    message: { findMany: vi.fn(async () => []) },
  };
  const shutdown = new AbortController();
  if (options.abortBeforeClaim) shutdown.abort();
  const toolResults: unknown[] = [];
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest) {
    if (options.runtimeError) throw options.runtimeError;
    if (options.abortBeforeTools) shutdown.abort();
    for (const [index, call] of toolCalls.entries()) {
      toolResults.push(await request.executeTool?.(call.name, call.args, `exec-${index}`));
    }
    if (options.takeover) {
      yield { type: "takeover" as const, reason: "Sign in to the inbox." };
      return;
    }
    yield { type: "text-delta" as const, text: "Inbox is clear." };
    yield { type: "done" as const, text: "Inbox is clear." };
  });
  const prisma = {
    chatGroup: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (callback: (tx: typeof takeoverTx) => Promise<unknown>) =>
      callback(
        Object.assign(takeoverTx, {
          run: { ...takeoverTx.run, updateMany: prisma.run.updateMany },
          attempt: prisma.attempt,
          computer: prisma.computer,
          computerExecutionLease: prisma.computerExecutionLease,
        }),
      ),
    ),
    run: {
      findUnique: vi.fn(
        async (input?: {
          select?: { checkpoint?: boolean; status?: boolean; leaseOwner?: boolean };
        }) => {
          if (
            options.resume?.releasedDuringSetup &&
            input?.select?.checkpoint &&
            input.select.status &&
            !input.select.leaseOwner
          )
            run.checkpoint = options.resume.releasedDuringSetup;
          return run;
        },
      ),
      findUniqueOrThrow: vi.fn(async () => run),
      findFirst: vi.fn(
        async ({ where, select }: { where: { botId?: string }; select?: { bot?: unknown } }) =>
          where.botId && !select?.bot
            ? null
            : {
                bot: { notifyOnFinish: options.notifyOnFinish ?? false },
                thread: { groupId: null },
              },
      ),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (options.loseClaim && data.status === "leased") return { count: 0 };
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    routine: {
      findUnique: vi.fn(async () => ({ notify: false, nextRunAt: null })),
      findFirst: vi.fn(async () =>
        options.t3Check
          ? { name: "T3 check:t3-1 1", crons: ["@once"] }
          : { name: "Check the inbox", crons: ["0 9 * * *"] },
      ),
    },
    t3ThreadBinding: {
      findMany: vi.fn(async () => {
        if (options.t3BindingUnavailable) throw new Error("connection reset");
        return options.t3Check
          ? [
              {
                id: "binding-1",
                threadId: "thread-1",
                t3ThreadId: "t3-1",
                title: "",
                nextCheckAt: null,
              },
            ]
          : [];
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    event: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
    bot: {
      findUnique: vi.fn(
        async ({ where, select }: { where: { id: string }; select?: { name?: boolean } }) =>
          where.id === run.botId
            ? select?.name
              ? { name: "Assistant" }
              : { spaceId: run.spaceId, disabledBuiltinTools: [] }
            : null,
      ),
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: "Assistant",
        title: "Assistant",
        description: "Test assistant",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        computerId: "computer-1",
        computerSwitching: false,
        memoryScope: null,
        computer: storedComputer,
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      findMany: vi.fn(async () =>
        Array.from({ length: options.setupFailures ?? 0 }, () => ({ status: "setup_failed" })),
      ),
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.threadId,
        groupId: null,
        historyCompactionSummary: null,
        historyCompactedUpToSeq: null,
        nextMessageSeq: 1,
      })),
    },
    message: {
      findMany: vi.fn(async () =>
        options.resume?.pendingCard
          ? [
              {
                id: "takeover-card",
                threadId: run.threadId,
                seq: 0,
                role: "bot",
                botId: run.botId,
                runId: run.id,
                blocks: [{ kind: "computer", state: "Needs you", text: "Sign in to the inbox." }],
                createdAt: new Date(),
                replyToMessageId: null,
                replyQuote: null,
                replyTo: null,
              },
            ]
          : [],
      ),
      findUnique: vi.fn(async () => null),
      count: vi.fn(async () => 0),
    },
    task: { findUniqueOrThrow: vi.fn(async () => ({ id: run.taskId, prompt: "Sweep the inbox" })) },
    computer: {
      findUniqueOrThrow: vi.fn(async () => storedComputer),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            id: string;
            kind: string;
            providerRef: string;
            screenGeneration: number;
            state: string;
            maintenanceId: null;
            controlLeaseId: null;
            controlHolder: { not: string };
          };
        }) =>
          currentComputer.id === where.id &&
          currentComputer.kind === where.kind &&
          currentComputer.providerRef === where.providerRef &&
          currentComputer.screenGeneration === where.screenGeneration &&
          currentComputer.state === where.state &&
          currentComputer.maintenanceId === where.maintenanceId &&
          currentComputer.controlLeaseId === where.controlLeaseId &&
          currentComputer.controlHolder !== where.controlHolder.not
            ? { id: currentComputer.id }
            : null,
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    computerExecutionLease: {
      updateManyAndReturn: vi.fn(async () => {
        retainedLease.fence += 1;
        return [{ fence: retainedLease.fence }];
      }),
      create: vi.fn(async () => {
        throw new Error("Expected the retained execution lease to be reclaimed");
      }),
      updateMany: vi.fn(async ({ data }: { data: { expiresAt: Date } }) => {
        retainedLease.expiresAt = data.expiresAt;
        return { count: 1 };
      }),
    },
    connection: { findMany: vi.fn(async () => []) },
    spaceMember: { findUnique: vi.fn(async () => null) },
    spaceModelPreference: { findFirst: vi.fn(async () => null) },
    secret: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    userModelCredential: { findFirst: vi.fn(async () => null) },
    spaceBackupModel: { findMany: vi.fn(async () => []) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: options.modelId ?? "deepseek/deepseek-v4-flash-0731",
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []) },
    agentSecret: { findMany: vi.fn(async () => []) },
    botSecret: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []) },
    externalEffect: {
      create: vi.fn(async ({ data }: { data: { idempotencyKey: string } }) => ({
        ...data,
        id: data.idempotencyKey,
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    actionApprovalRule: { findMany: vi.fn(async () => []) },
    actionAutoReviewPreference: { findUnique: vi.fn(async () => null) },
    artifact: { findMany: vi.fn(async () => []) },
  };
  const provisionKind = options.computer?.provisionKind;
  const emulatorProvider: SandboxProvider | undefined = options.emulator;
  const emulatorProvisionKind = emulatorProvider?.provisionKind?.bind(emulatorProvider);
  const screens = new SingleScreenClaimTracker();
  let screenReleased = false;
  if (options.resume)
    screens.claim(COMPUTER.id, {
      operationId: run.id,
      traceId: run.id,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      runId: run.id,
      screenLeaseId: "run-1:7",
      signal: new AbortController().signal,
    });
  if (options.emulator && options.resume) {
    options.emulator.boxes.set(COMPUTER.id, {
      ref: { ...COMPUTER, kind: storedComputer.kind },
      running: true,
      files: new Map(),
      screens: new Map([[run.botId, "ready"]]),
      screenLeases: new Map([[run.botId, "run-1:7"]]),
    });
  }
  const sandbox = {
    describe: () =>
      emulatorProvider?.describe() ?? {
        id: options.computer?.providerKind ?? "e2b",
        capabilities: { graphical: options.computer?.graphical ?? false },
      },
    ...(emulatorProvisionKind
      ? { provisionKind: vi.fn(emulatorProvisionKind) }
      : provisionKind
        ? { provisionKind: vi.fn(async () => provisionKind) }
        : {}),
    execute: vi.fn(async function* () {
      yield { type: "exit" as const, code: 0 };
    }),
    listFiles: vi.fn(async () => [{ path: "notes.txt", kind: "file", size: 4 }]),
    writeFile: vi.fn(async () => undefined),
    releaseScreen: vi.fn(async (computer: ComputerRef, context: AdapterContext) => {
      if (options.emulator) {
        await options.emulator.releaseScreen(computer, context);
        screenReleased = !options.emulator.boxes.get(computer.id)?.screenLeases.has(run.botId);
      } else {
        screenReleased = screens.release(computer.id, context);
      }
    }),
    async *exportWorkspace() {
      yield* [];
    },
  };
  const web = {
    describe: () => ({ id: "fixture-web", capabilities: { search: true, fetch: true } }),
    search: vi.fn(async () => [{ title: "Result", url: "https://example.test", snippet: "Found" }]),
    fetch: vi.fn(),
  };
  const finalizeRun = vi.fn(async ({ outcome }: { outcome: string }) => {
    if (options.finalizeResult === null) return null;
    if (options.resume) run.status = outcome;
    return options.finalizeResult ?? { continuationRunId: null };
  });
  const enqueue = vi.fn(async (_job: { name: string; payload?: unknown }) => undefined);
  const send = vi.fn(async () => undefined);
  const executor = createRunExecutor({
    prisma,
    deploymentModelKey: "fake-deployment-key",
    shutdownSignal: shutdown.signal,
    web,
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run: runtimeRun },
    sandbox,
    home: { commit: vi.fn(async () => "fixture-revision") },
    memory: {
      read: async () => {
        await Promise.resolve();
        if (options.resume?.releasedWhileLoadingMemory) {
          run.checkpoint = options.resume.releasedWhileLoadingMemory;
          currentComputer.controlHolder = "none";
          currentComputer.controlLeaseId = null;
        }
        return { documents: [] };
      },
    },
    memoryProviders: { resolve: async () => null },
    artifacts: { get: vi.fn() },
    events: {
      append: vi.fn(async () => undefined),
      finalizeRun,
      pauseRunForTakeover: vi.fn(async () => false),
    },
    jobs: { enqueue },
    notifications: { send },
    secrets: options.secrets ?? [],
  } as unknown as Parameters<typeof createRunExecutor>[0]);

  if (options.onRunStarted) await executor.continueRun(run.id, "worker-1", options.onRunStarted);
  else await executor.continueRun(run.id, "worker-1");
  const sleepJobs = enqueue.mock.calls
    .map((call) => (call as unknown[])[0] as { name: string })
    .filter((job) => job.name === "computer.sleep");
  return {
    finalizeRun,
    enqueue,
    sandbox,
    sleepJobs,
    toolResults,
    web,
    runtimeRun,
    send,
    prisma,
    retainedLease,
    screenReleased,
    run,
  };
}

beforeEach(() => {
  leaseBoundary.real = false;
  provisionComputer.mockReset();
  provisionComputer.mockResolvedValue(COMPUTER);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("run computer provisioning", () => {
  it.each([
    () => new ComputerRecoveryRequiredError(),
    () => new SandboxUnavailableError(),
    () => new SandboxUnresponsiveError("Could not reach the sandbox supervisor"),
  ])(
    "explains a failed computer start in chat without replaying the user's model turn",
    async (failure) => {
      provisionComputer.mockRejectedValueOnce(failure());
      const run = await runRoutine([{ name: "list_files", args: { path: "" } }], {
        trigger: "user",
        onRunStarted: vi.fn(),
      });
      expect(run.runtimeRun).toHaveBeenCalledOnce();
      expect(run.finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome: "failed",
          partialText: "I couldn't start the computer. Please try again when it's available.",
        }),
      );
      expect(run.enqueue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue" }),
      );
    },
  );

  it.each([
    ["bot_message", () => new ComputerRecoveryRequiredError()],
    ["bot_message", () => new SandboxUnavailableError()],
    ["messaging", () => new ComputerRecoveryRequiredError()],
    ["messaging", () => new SandboxUnavailableError()],
  ] as const)(
    "fails fast for %s triggers when computer start requires recovery or fails after opening model stream",
    async (trigger, failure) => {
      provisionComputer.mockRejectedValueOnce(failure());
      const run = await runRoutine([{ name: "list_files", args: { path: "" } }], {
        trigger,
        onRunStarted: vi.fn(),
      });
      expect(run.runtimeRun).toHaveBeenCalledOnce();
      expect(run.finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome: "failed",
          partialText: "I couldn't start the computer. Please try again when it's available.",
        }),
      );
      expect(run.enqueue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue" }),
      );
    },
  );

  it("does not schedule futile routine retries when the computer needs recovery", async () => {
    provisionComputer.mockRejectedValueOnce(new ComputerRecoveryRequiredError());
    const f = await runRoutine([{ name: "read_file", args: { path: "report.txt" } }], {
      onRunStarted: vi.fn(),
    });
    expect(f.runtimeRun).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "failed",
        unstartedComputerToolId: "exec-0",
        failureNotice:
          "I couldn't run this routine because the computer needs recovery before it can be started.",
      }),
    );
    expect(f.finalizeRun.mock.calls[0]?.[0]).not.toHaveProperty("retryRoutine", true);
    expect(f.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ name: "run.continue" }));
    expect(f.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ name: "routine.retry" }));
  });

  it("preserves a provider start limit as safe computer retry advice", async () => {
    const failure = new SandboxRateLimitError({
      cause: new Error("private synthetic provider diagnosis"),
    });
    provisionComputer.mockRejectedValueOnce(failure);
    await expect(runRoutine([{ name: "list_files", args: { path: "" } }])).rejects.toBe(failure);
    expect(provisionComputer).toHaveBeenCalledOnce();
  });

  it("hands off dispatch only after the attempt owns execution, before model work", async () => {
    const onRunStarted = vi.fn();
    const f = await runRoutine([], { onRunStarted });
    expect(onRunStarted).toHaveBeenCalledOnce();
    expect(f.prisma.attempt.create.mock.invocationCallOrder[0]).toBeLessThan(
      onRunStarted.mock.invocationCallOrder[0]!,
    );
    expect(onRunStarted.mock.invocationCallOrder[0]).toBeLessThan(
      f.runtimeRun.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps one durable retry instant after dispatch has handed off", async () => {
    provisionComputer.mockRejectedValueOnce(new SandboxRateLimitError());
    const f = await runRoutine([{ name: "list_files", args: { path: "" } }], {
      onRunStarted: vi.fn(),
    });
    const job = (f.enqueue.mock.calls as unknown as [{ name: string; availableAt?: Date }][])
      .map(([value]) => value)
      .find((value) => value.name === "run.continue");
    expect(job?.availableAt).toBeInstanceOf(Date);
    expect(f.run).toMatchObject({ status: "queued", wakeAt: job!.availableAt });
    expect(f.finalizeRun).not.toHaveBeenCalled();
    expect(f.prisma.attempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "setup_failed" }),
      }),
    );
  });

  it.each([
    ["list_files", () => new SandboxUnresponsiveError("synthetic provider unavailable")],
    ["read_file", () => new SandboxUnavailableError()],
  ] as const)(
    "finishes a routine with a notice and a separate retry when %s cannot start the computer",
    async (name, failure) => {
      const routineRetryAt = new Date();
      provisionComputer.mockRejectedValueOnce(failure());
      const f = await runRoutine([{ name, args: { path: "report.txt" } }], {
        onRunStarted: vi.fn(),
        finalizeResult: { continuationRunId: null, routineRetryAt },
      });
      expect(f.runtimeRun).toHaveBeenCalledOnce();
      expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome: "failed",
          retryRoutine: true,
          unstartedComputerToolId: "exec-0",
          failureNotice: "I couldn't run this routine because the computer is unavailable.",
        }),
      );
      expect(f.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "routine.retry", availableAt: routineRetryAt }),
      );
      expect(f.enqueue).not.toHaveBeenCalledWith(expect.objectContaining({ name: "run.continue" }));
    },
  );

  it.each([
    new TransientModelError("Provider unavailable", true),
    new ModelProviderRunError("404 model not found", true),
  ])(
    "notices the owner and requests a bounded routine retry after a model failure",
    async (error) => {
      const f = await runRoutine([], { runtimeError: error });
      expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome: "failed",
          retryRoutine: true,
          failureNotice: "I couldn't run this routine because the selected model is unavailable.",
        }),
      );
    },
  );

  it.each([
    new ModelProviderRunError(
      '402: {"message":"Insufficient Balance (request_id: 2b34912f-4c22-4a22-9111-000000000001)","type":"insufficient_balance_error","code":"insufficient_balance_error"}',
      true,
    ),
    new TransientModelError("402 Payment Required", false),
  ])("skips routine retry and records a stable billing cause for 402 failures", async (error) => {
    const f = await runRoutine([], {
      runtimeError: error,
      clientNonce: routineTimerNonce("routine-1", "2026-12-26T00:00:00.000Z"),
    });
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "failed",
        routineFailureCause: ROUTINE_BILLING_FAILURE,
      }),
    );
    expect(f.finalizeRun.mock.calls[0]?.[0]).not.toHaveProperty("retryRoutine", true);
    expect(f.finalizeRun.mock.calls[0]?.[0]).not.toHaveProperty("failureNotice");
  });

  describe("a failed one-off T3 check", () => {
    const outage = new TransientModelError("Provider unavailable", true);

    it("is delivered again like a wake instead of being lost", async () => {
      const f = await runRoutine([], { runtimeError: outage, t3Check: true });
      expect(f.prisma.t3ThreadBinding.updateMany).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "binding-1", wakeKey: null }),
          data: expect.objectContaining({
            wakeKey: "check:run-1",
            wakeRunId: "run-1",
            wakeAttempts: 1,
          }),
        }),
      );
      expect(f.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "t3.thread.watch",
          payload: { bindingId: "binding-1" },
        }),
      );
    });

    it("leaves the first failure to the routine's own retry when one is queued", async () => {
      const f = await runRoutine([], {
        runtimeError: outage,
        t3Check: true,
        finalizeResult: { continuationRunId: null, routineRetryAt: new Date() },
      });
      expect(f.prisma.t3ThreadBinding.updateMany).not.toHaveBeenCalled();
    });

    it("does nothing for any other routine or for a run that is not a routine", async () => {
      const other = await runRoutine([], { runtimeError: outage });
      expect(other.prisma.t3ThreadBinding.updateMany).not.toHaveBeenCalled();
      const chat = await runRoutine([], { runtimeError: outage, t3Check: true, trigger: "user" });
      expect(chat.prisma.t3ThreadBinding.updateMany).not.toHaveBeenCalled();
    });

    it("never lets a bookkeeping error change how the run ends", async () => {
      const f = await runRoutine([], {
        runtimeError: outage,
        t3Check: true,
        t3BindingUnavailable: true,
      });
      expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "failed" }),
      );
      expect(f.prisma.t3ThreadBinding.updateMany).not.toHaveBeenCalled();
    });
  });

  it("keeps rate limits distinct from provider outages", async () => {
    const now = Date.UTC(2026, 10, 3, 12);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      provisionComputer.mockRejectedValueOnce(new SandboxRateLimitError());
      const f = await runRoutine([{ name: "list_files", args: { path: "" } }], {
        onRunStarted: vi.fn(),
      });
      const retry = (f.enqueue.mock.calls as unknown as [{ name: string; availableAt?: Date }][])
        .map(([job]) => job)
        .find((job) => job.name === "run.continue");
      expect(retry?.availableAt?.getTime()).toBe(now + 250);
    } finally {
      clock.mockRestore();
    }
  });

  it("ends a permanently broken setup after eight failures", async () => {
    provisionComputer.mockRejectedValueOnce(new Error("synthetic setup failure"));
    const f = await runRoutine([{ name: "list_files", args: { path: "" } }], {
      setupFailures: 7,
      onRunStarted: vi.fn(),
    });
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", error: "synthetic setup failure" }),
    );
    expect(
      (f.enqueue.mock.calls as unknown as [{ name: string }][]).some(
        ([job]) => job.name === "run.continue",
      ),
    ).toBe(false);
  });

  it.each(["setup", "runtime"] as const)(
    "normalizes a terminal %s policy error without replacing its stored code",
    async (stage) => {
      const failure = new Error("platform_model_forbidden");
      if (stage === "setup") provisionComputer.mockRejectedValueOnce(failure);
      const f = await runRoutine(
        stage === "setup" ? [{ name: "list_files", args: { path: "" } }] : [],
        {
          trigger: "user",
          notifyOnFinish: true,
          setupFailures: 7,
          runtimeError: stage === "runtime" ? failure : undefined,
        },
      );
      expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith({
        spaceId: "space-1",
        threadId: "thread-1",
        botId: "bot-1",
        runId: "run-1",
        taskId: "task-1",
        attemptId: "attempt-1",
        leaseOwner: "worker-1",
        leaseFence: 1,
        outcome: "failed",
        error: "platform_model_forbidden",
      });
      expect(f.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          kind: "failure",
          title: "Assistant failed",
          body: "Add your own API key to continue.",
          botId: "bot-1",
          threadId: "thread-1",
        }),
        expect.anything(),
      );
      const nameLookups = f.prisma.bot.findUnique.mock.calls
        .map(([input], index) => (input.select?.name ? index : -1))
        .filter((index) => index >= 0);
      expect(nameLookups).toHaveLength(stage === "setup" ? 1 : 0);
      if (stage === "setup")
        expect(f.prisma.bot.findUnique.mock.invocationCallOrder[nameLookups[0]!]).toBeGreaterThan(
          f.finalizeRun.mock.invocationCallOrder[0]!,
        );
    },
  );

  it.each(["setup", "runtime"] as const)(
    "redacts and bounds a terminal %s notification preview",
    async (stage) => {
      const secret = "synthetic-private-value";
      const failure = new Error(`private=${secret}; ${"x".repeat(200)}`);
      if (stage === "setup") provisionComputer.mockRejectedValueOnce(failure);
      const f = await runRoutine(
        stage === "setup" ? [{ name: "list_files", args: { path: "" } }] : [],
        {
          trigger: "user",
          notifyOnFinish: true,
          setupFailures: 7,
          runtimeError: stage === "runtime" ? failure : undefined,
          secrets: [secret],
        },
      );
      expect(f.finalizeRun).toHaveBeenCalledWith(
        expect.objectContaining({ error: `private=[redacted]; ${"x".repeat(200)}` }),
      );
      expect(f.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: `private=[redacted]; ${"x".repeat(160)}` }),
        expect.anything(),
      );
    },
  );

  it.each(["setup", "runtime"] as const)(
    "returns the normalized terminal %s error to a delegated sender",
    async (stage) => {
      const returned = vi.spyOn(botMessages, "returnBotMessageOutcome");
      try {
        const failure = new Error("platform_model_forbidden");
        if (stage === "setup") provisionComputer.mockRejectedValueOnce(failure);
        await runRoutine(stage === "setup" ? [{ name: "list_files", args: { path: "" } }] : [], {
          trigger: "bot_message",
          setupFailures: 7,
          runtimeError: stage === "runtime" ? failure : undefined,
        });
        expect(returned).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          expect.objectContaining({ id: "run-1", spaceId: "space-1", botId: "bot-1" }),
          { id: "bot-1", name: "Assistant" },
          "Could not complete the delegated request: Add your own API key to continue.",
          "status",
        );
      } finally {
        returned.mockRestore();
      }
    },
  );

  it("does not notify or read a fallback name after losing terminal settlement", async () => {
    provisionComputer.mockRejectedValueOnce(new Error("platform_model_forbidden"));
    const f = await runRoutine([{ name: "list_files", args: { path: "" } }], {
      trigger: "user",
      notifyOnFinish: true,
      setupFailures: 7,
      finalizeResult: null,
    });
    expect(f.finalizeRun).toHaveBeenCalledOnce();
    expect(f.prisma.bot.findUnique.mock.calls.some(([input]) => input.select?.name)).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
    expect(
      f.enqueue.mock.calls.some(([job]) => (job as { name: string }).name === "run.continue"),
    ).toBe(false);
  });

  it("does not settle or notify an attempt that never won its claim", async () => {
    const f = await runRoutine([], { trigger: "user", notifyOnFinish: true, loseClaim: true });
    expect(f.prisma.attempt.create).not.toHaveBeenCalled();
    expect(f.finalizeRun).not.toHaveBeenCalled();
    expect(f.prisma.bot.findUnique).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("wakes a terminal steering continuation without sending a finish notification", async () => {
    provisionComputer.mockRejectedValueOnce(new Error("platform_model_forbidden"));
    const f = await runRoutine([{ name: "list_files", args: { path: "" } }], {
      trigger: "user",
      notifyOnFinish: true,
      setupFailures: 7,
      finalizeResult: { continuationRunId: "continuation-1" },
    });
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "continuation-1" } }),
    );
    const continuation = f.enqueue.mock.calls.findIndex(
      ([job]) => (job as { payload?: { runId?: string } }).payload?.runId === "continuation-1",
    );
    const nameLookup = f.prisma.bot.findUnique.mock.calls.findIndex(
      ([input]) => input.select?.name,
    );
    expect(f.enqueue.mock.invocationCallOrder[continuation]).toBeGreaterThan(
      f.finalizeRun.mock.invocationCallOrder[0]!,
    );
    expect(f.prisma.bot.findUnique.mock.invocationCallOrder[nameLookup]).toBeGreaterThan(
      f.enqueue.mock.invocationCallOrder[continuation]!,
    );
    expect(f.send).not.toHaveBeenCalled();
  });

  it("hands a stopping attempt back without failing or cancelling the run", async () => {
    const f = await runRoutine([], { abortBeforeTools: true, onRunStarted: vi.fn() });
    expect(f.run).toMatchObject({
      status: "queued",
      leaseOwner: null,
      leaseExpiresAt: null,
      wakeAt: expect.any(Date),
    });
    expect(f.finalizeRun).not.toHaveBeenCalled();
    expect(f.prisma.attempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "interrupted" }) }),
    );
  });

  it("does not claim or hand off a run after shutdown was already requested", async () => {
    const onRunStarted = vi.fn();
    const f = await runRoutine([], { abortBeforeClaim: true, onRunStarted });
    expect(f.run.status).toBe("queued");
    expect(f.prisma.run.updateMany).not.toHaveBeenCalled();
    expect(f.prisma.attempt.create).not.toHaveBeenCalled();
    expect(f.runtimeRun).not.toHaveBeenCalled();
    expect(onRunStarted).not.toHaveBeenCalled();
  });

  for (const checkpoint of ["takeover", "takeover-skipped"] as const) {
    it.each([
      { kind: "e2b" as const, create: () => new ManagedSandboxEmulator() },
      { kind: "daytona" as const, create: () => new DaytonaSandboxEmulator() },
      { kind: "box" as const, create: () => new BoxSandboxEmulator() },
    ])(
      `cleans an actual $kind emulator's retained screen on text-only ${checkpoint}`,
      async ({ kind, create }) => {
        const emulator = create();
        const provision = vi.spyOn(emulator, "provision");
        const { finalizeRun, sandbox, retainedLease, screenReleased } = await runRoutine([], {
          resume: { checkpoint },
          computer: { storedKind: kind, providerKind: kind, graphical: true },
          emulator,
        });

        expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
        expect(provision).not.toHaveBeenCalled();
        expect(provisionComputer).not.toHaveBeenCalled();
        expect(sandbox.listFiles).not.toHaveBeenCalled();
        expect(emulator.boxes.get(COMPUTER.id)?.screenLeases.has("bot-1")).toBe(false);
        expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
          { ...COMPUTER, kind },
          expect.objectContaining({ botId: "bot-1", screenLeaseId: "run-1:8" }),
          { onlyIfRunning: true },
        );
        expect(screenReleased).toBe(true);
        expect(emulator.boxes.get(COMPUTER.id)?.screens.has("bot-1")).toBe(false);
        expect(retainedLease.fence).toBe(8);
        expect(retainedLease.expiresAt).toEqual(new Date(0));
      },
    );
  }

  it("never starts the computer for a run that does not use it", async () => {
    const { finalizeRun, sandbox, sleepJobs } = await runRoutine([]);

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(sleepJobs).toEqual([]);
  });

  it.each(["takeover", "takeover-skipped"] as const)(
    "releases a retained screen after a text-only %s resume without provisioning",
    async (checkpoint) => {
      const { finalizeRun, sandbox, runtimeRun, prisma, retainedLease, screenReleased } =
        await runRoutine([], { resume: { checkpoint } });

      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(runtimeRun).toHaveBeenCalledOnce();
      expect(runtimeRun.mock.calls[0]![0].resumeFromCheckpoint).toBe(checkpoint);
      expect(prisma.computerExecutionLease.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            computerId: "computer-1",
            botId: "bot-1",
            OR: expect.arrayContaining([{ runId: "run-1" }]),
          }),
          data: expect.objectContaining({ fence: { increment: 1 } }),
        }),
      );
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(sandbox.listFiles).not.toHaveBeenCalled();
      expect(sandbox.writeFile).not.toHaveBeenCalled();
      expect(prisma.computer.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: {
          id: "computer-1",
          kind: "e2b",
          providerRef: "sandbox-1",
          screenGeneration: 7,
          state: "running",
          maintenanceId: null,
          controlLeaseId: null,
          controlHolder: { not: "user" },
        },
        select: { id: true },
      });
      expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
        COMPUTER,
        expect.objectContaining({
          botId: "bot-1",
          runId: "run-1",
          spaceId: "space-1",
          screenLeaseId: "run-1:8",
        }),
        { onlyIfRunning: true },
      );
      expect(screenReleased).toBe(true);
      expect(retainedLease.fence).toBe(8);
      expect(retainedLease.expiresAt).toEqual(new Date(0));
      expect(prisma.computerExecutionLease.create).not.toHaveBeenCalled();
      expect(prisma.computerExecutionLease.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: {
          computerId: "computer-1",
          botId: "bot-1",
          runId: "run-1",
          fence: 8,
        },
        data: { expiresAt: new Date(0) },
      });
    },
  );

  it("rejects a missing model before probing the computer provider", async () => {
    const emulator = new ManagedSandboxEmulator();
    const probe = vi.spyOn(emulator, "provisionKind").mockRejectedValue(new Error("provider down"));
    const { finalizeRun, sandbox, runtimeRun } = await runRoutine([], {
      modelId: "",
      emulator,
    });

    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        error: "Connect a model in Settings before running bots.",
      }),
    );
    expect(probe).not.toHaveBeenCalled();
    expect(sandbox.provisionKind).not.toHaveBeenCalled();
    expect(runtimeRun).not.toHaveBeenCalled();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
  });

  it("releases a retained takeover screen when model validation fails before the runtime", async () => {
    const { finalizeRun, sandbox, runtimeRun, retainedLease, screenReleased, run } =
      await runRoutine([], { modelId: "", resume: { checkpoint: "takeover" } });

    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        error: "Connect a model in Settings before running bots.",
      }),
    );
    expect(run.status).toBe("failed");
    expect(runtimeRun).not.toHaveBeenCalled();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(retainedLease.fence).toBe(8);
    expect(retainedLease.expiresAt).toEqual(new Date(0));
    expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({ botId: "bot-1", runId: "run-1", screenLeaseId: "run-1:8" }),
      { onlyIfRunning: true },
    );
    expect(screenReleased).toBe(true);
  });

  it("releases a screen handed back during setup before model validation fails", async () => {
    const { finalizeRun, sandbox, runtimeRun, retainedLease, screenReleased, run } =
      await runRoutine([], {
        modelId: "",
        resume: {
          checkpoint: null,
          releasedWhileLoadingMemory: "takeover",
          currentComputer: { controlHolder: "user", controlLeaseId: "user-control-1" },
        },
      });

    expect(finalizeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failed",
        error: "Connect a model in Settings before running bots.",
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.checkpoint).toBe("takeover");
    expect(runtimeRun).not.toHaveBeenCalled();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(retainedLease.fence).toBe(8);
    expect(retainedLease.expiresAt).toEqual(new Date(0));
    expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({ botId: "bot-1", runId: "run-1", screenLeaseId: "run-1:8" }),
      { onlyIfRunning: true },
    );
    expect(screenReleased).toBe(true);
  });

  it("keeps the retained screen while the user still holds takeover", async () => {
    const { finalizeRun, sandbox, runtimeRun, screenReleased } = await runRoutine([], {
      resume: {
        checkpoint: null,
        currentComputer: { controlHolder: "user", controlLeaseId: "user-control-1" },
      },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(runtimeRun).toHaveBeenCalledOnce();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(screenReleased).toBe(false);
  });

  it("releases an unheld pending takeover screen when the run completes", async () => {
    const { finalizeRun, sandbox, runtimeRun, screenReleased, run } = await runRoutine([], {
      resume: { checkpoint: null, pendingCard: true },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(run.status).toBe("completed");
    expect(run.checkpoint).toBeNull();
    expect(runtimeRun).toHaveBeenCalledOnce();
    const request = runtimeRun.mock.calls[0]![0];
    expect(request.history.find((message) => message.id === "takeover-card")?.content).toContain(
      "Sign in to the inbox.",
    );
    expect(request.resumeFromCheckpoint).toBeUndefined();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({ botId: "bot-1", runId: "run-1", screenLeaseId: "run-1:8" }),
      { onlyIfRunning: true },
    );
    expect(screenReleased).toBe(true);
  });

  it("releases retained cleanup registered after a held takeover ends during setup", async () => {
    const { finalizeRun, sandbox, runtimeRun, screenReleased } = await runRoutine([], {
      resume: { checkpoint: null, releasedDuringSetup: "takeover" },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(runtimeRun.mock.calls[0]![0].resumeFromCheckpoint).toBe("takeover");
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({ screenLeaseId: "run-1:8" }),
      { onlyIfRunning: true },
    );
    expect(screenReleased).toBe(true);
  });

  it("does not clean up an old provider after the configured provider changes", async () => {
    const { finalizeRun, sandbox, prisma, screenReleased } = await runRoutine([], {
      resume: { checkpoint: "takeover" },
      computer: { storedKind: "e2b", providerKind: "docker", graphical: true },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(prisma.computer.findFirst).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(screenReleased).toBe(false);
  });

  it("does not start or clean up a takeover resume with no retained provider reference", async () => {
    const { finalizeRun, sandbox, prisma } = await runRoutine([], {
      resume: { checkpoint: "takeover", providerRef: null },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(prisma.computer.findFirst).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "a newer screen generation", currentComputer: { screenGeneration: 8 } },
    { reason: "a different provider kind", currentComputer: { kind: "docker" } },
    { reason: "a replacement provider reference", currentComputer: { providerRef: "replacement" } },
    { reason: "a stopped computer", currentComputer: { state: "stopped" } },
    { reason: "a suspended computer", currentComputer: { state: "suspended" } },
    { reason: "maintenance", currentComputer: { maintenanceId: "maintenance-1" } },
    { reason: "a new control lease", currentComputer: { controlLeaseId: "user-control-1" } },
    { reason: "a user control holder", currentComputer: { controlHolder: "user" } },
  ] as const)(
    "does not release retained takeover cleanup after $reason wins",
    async ({ currentComputer }) => {
      const { finalizeRun, sandbox, prisma, screenReleased } = await runRoutine([], {
        resume: { checkpoint: "takeover", currentComputer },
      });

      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(prisma.computer.findFirst).toHaveBeenCalledOnce();
      expect(sandbox.releaseScreen).not.toHaveBeenCalled();
      expect(screenReleased).toBe(false);
    },
  );

  it("completes API-backed search without starting a computer", async () => {
    const { finalizeRun, sandbox, sleepJobs, toolResults, web } = await runRoutine([
      { name: "web_search", args: { query: "fixture query" } },
    ]);

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(web.search).toHaveBeenCalledOnce();
    expect(toolResults[0]).toMatchObject({ results: [{ title: "Result" }] });
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(sleepJobs).toEqual([]);
  });

  it("does not start or dispatch computer work after the run signal is aborted", async () => {
    const { sandbox, runtimeRun } = await runRoutine([{ name: "list_files", args: { path: "" } }], {
      abortBeforeTools: true,
    });

    expect(runtimeRun).toHaveBeenCalledOnce();
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.listFiles).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
  });

  it.each(["e2b", "docker"] as const)(
    "offers graphical tools for the current %s provider after a stored desktop computer",
    async (providerKind) => {
      const { finalizeRun, sandbox, sleepJobs, runtimeRun } = await runRoutine([], {
        modelId: "openai/gpt-4o",
        computer: { storedKind: "desktop", providerKind, graphical: true },
      });

      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      const request = runtimeRun.mock.calls[0]![0];
      expect(request.model.id).toBe("openai/gpt-4o");
      expect(request.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["computer_observe", "computer_act", "open_path", "launch_app"]),
      );
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(sandbox.releaseScreen).not.toHaveBeenCalled();
      expect(sleepJobs).toEqual([]);
    },
  );

  it("suppresses graphical tools for the current desktop provider after a stored remote computer", async () => {
    const { finalizeRun, sandbox, sleepJobs, runtimeRun } = await runRoutine([], {
      modelId: "openai/gpt-4o",
      computer: { storedKind: "e2b", providerKind: "desktop", graphical: false },
    });

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    const request = runtimeRun.mock.calls[0]![0];
    expect(request.model.id).toBe("openai/gpt-4o");
    const names = request.tools.map((tool) => tool.name);
    for (const name of ["computer_observe", "computer_act", "open_path", "launch_app"])
      expect(names).not.toContain(name);
    expect(names).toContain("list_files");
    expect(provisionComputer).not.toHaveBeenCalled();
    expect(sandbox.releaseScreen).not.toHaveBeenCalled();
    expect(sleepJobs).toEqual([]);
  });

  it.each(["desktop", "docker"] as const)(
    "prefers a routed %s provision kind over stored and described kinds without starting the computer",
    async (routedKind) => {
      const { finalizeRun, sandbox, sleepJobs, runtimeRun } = await runRoutine([], {
        modelId: "openai/gpt-4o",
        computer: {
          storedKind: routedKind === "desktop" ? "e2b" : "desktop",
          providerKind: "docker",
          graphical: true,
          provisionKind: routedKind,
        },
      });

      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      const request = runtimeRun.mock.calls[0]![0];
      expect(request.model.id).toBe("openai/gpt-4o");
      const names = request.tools.map((tool) => tool.name);
      for (const name of ["computer_observe", "computer_act", "open_path", "launch_app"])
        expect(names.includes(name)).toBe(routedKind !== "desktop");
      expect(sandbox.provisionKind).toHaveBeenCalledOnce();
      expect(provisionComputer).not.toHaveBeenCalled();
      expect(sandbox.releaseScreen).not.toHaveBeenCalled();
      expect(sleepJobs).toEqual([]);
    },
  );

  it("refuses protected desktop operations before reaching the sandbox", async () => {
    const { sandbox, toolResults } = await runRoutine(
      [
        { name: "shell", args: { command: "xkill" } },
        { name: "write_file", args: { path: ".venv/bin/activate", content: "fixture" } },
      ],
      { computer: { storedKind: "e2b", providerKind: "e2b", graphical: true } },
    );

    expect(toolResults).toEqual([
      { error: expect.stringContaining("desktop-protection guard: protected command xkill.") },
      { error: expect.stringContaining("desktop-protection guard: activate script.") },
    ]);
    expect(sandbox.execute).not.toHaveBeenCalled();
    expect(sandbox.writeFile).not.toHaveBeenCalled();
  });

  it("dispatches ordinary desktop shell and file operations once in order", async () => {
    const { sandbox, toolResults } = await runRoutine(
      [
        { name: "shell", args: { command: "pwd" } },
        { name: "write_file", args: { path: "notes.txt", content: "fixture" } },
      ],
      { computer: { storedKind: "e2b", providerKind: "e2b", graphical: true } },
    );

    expect(toolResults).toEqual([
      expect.objectContaining({ code: 0 }),
      { ok: true, path: "notes.txt" },
    ]);
    expect(sandbox.execute).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({ argv: expect.arrayContaining(["pwd"]) }),
      expect.anything(),
    );
    expect(sandbox.writeFile).toHaveBeenCalledExactlyOnceWith(
      COMPUTER,
      expect.objectContaining({
        path: expect.stringMatching(/notes\.txt$/),
        content: new TextEncoder().encode("fixture"),
      }),
      expect.anything(),
    );
    expect(sandbox.execute).toHaveBeenCalledBefore(sandbox.writeFile);
  });

  it("starts the computer the first time a tool needs it and reuses it", async () => {
    const { finalizeRun, sandbox, sleepJobs, toolResults } = await runRoutine([
      { name: "list_files", args: { path: "" } },
      { name: "list_files", args: { path: "" } },
    ]);

    expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
    expect(provisionComputer).toHaveBeenCalledOnce();
    expect(provisionComputer).toHaveBeenCalledWith(
      expect.anything(),
      "computer-1",
      expect.objectContaining({ runId: "run-1" }),
      "bot",
    );
    expect(sandbox.listFiles).toHaveBeenCalledTimes(2);
    expect(sandbox.listFiles).toHaveBeenCalledWith(COMPUTER, expect.any(String), expect.anything());
    expect(toolResults[0]).toMatchObject({ entries: [{ path: "notes.txt" }] });
    expect(sleepJobs).toHaveLength(1);
    expect(sandbox.releaseScreen).toHaveBeenCalledWith(COMPUTER, expect.anything());
  });

  it.each([
    { probedKind: "e2b", actualKind: "desktop" },
    { probedKind: "desktop", actualKind: "e2b" },
  ] as const)(
    "retries setup when a $probedKind probe provisions a $actualKind computer",
    async ({ probedKind, actualKind }) => {
      provisionComputer.mockResolvedValue({ ...COMPUTER, kind: actualKind });

      await expect(
        runRoutine([{ name: "list_files", args: { path: "" } }], {
          computer: {
            storedKind: "e2b",
            providerKind: "docker",
            graphical: true,
            provisionKind: probedKind,
          },
        }),
      ).rejects.toThrow("Run setup failed; retrying");
      expect(provisionComputer).toHaveBeenCalledOnce();
    },
  );

  it("starts the computer before handing its screen to the user", async () => {
    await runRoutine([], { takeover: true });

    expect(provisionComputer).toHaveBeenCalledOnce();
  });

  it("keeps setup-failure retry semantics when the computer cannot start", async () => {
    provisionComputer.mockRejectedValue(new Error("provider unavailable"));

    await expect(runRoutine([{ name: "list_files", args: { path: "" } }])).rejects.toThrow(
      "Run setup failed; retrying",
    );
    expect(provisionComputer).toHaveBeenCalledOnce();
  });
});
