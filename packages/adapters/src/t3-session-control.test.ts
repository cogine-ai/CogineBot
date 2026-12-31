import type { ConnectorCall, ConnectorEvent, JobPublisher } from "@rakazo/adapter-kit";
import { T3SessionControlResultSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { cloudEndpoint, cloudIdentity } from "./cloud-t3-mcp.js";
import type { T3ControlBinding } from "./t3-session-control.js";
import { createT3SessionController } from "./t3-session-control.js";
import { adaptiveCloudT3PollMs, isCloudT3ServerId } from "./t3-thread-wake.js";

function makeBinding(overrides: Partial<T3ControlBinding> = {}): T3ControlBinding {
  const identity = cloudIdentity("bot-1", "comp-1");
  return {
    id: "bind-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    threadId: "chat-1",
    serverId: identity.id,
    t3ThreadId: "mcp:t1",
    environmentId: "env-1",
    workPoolRunId: null,
    holdingId: null,
    ...overrides,
  };
}

function makeDeps(
  options: {
    cloudMode?: string;
    controlHolder?: string | null;
    computerState?: string;
    denyRule?: boolean | "connector" | "connector-t3" | "require_approval";
    nonCloudServer?: boolean;
    serverAllowedTools?: string[];
    botScope?: "all" | "selected";
    botMcpAssigned?: boolean;
    executeResult?: unknown;
    stopped?: boolean;
    reconciliation?: unknown;
    policy?: { revision: number; t3PolicyFrom: number; t3PolicyThrough: number };
    executeError?: Extract<ConnectorEvent, { type: "error" }>;
  } = {},
) {
  const identity = cloudIdentity("bot-1", "comp-1");
  const executed: ConnectorCall[] = [];
  const lookup = vi.fn().mockResolvedValue(null);
  const reserveControl = vi
    .fn()
    .mockResolvedValue([{ id: "bind-1", runId: null, controlSequence: 1 }]);
  const bindingUpsert = vi.fn().mockResolvedValue({ id: "bind-1" });
  const releaseWatch = vi.fn().mockResolvedValue({ count: 1 });
  const bindingUpdate = vi.fn().mockResolvedValue({ id: "bind-1" });
  const serverId = options.nonCloudServer ? "srv-remote-1" : identity.id;
  const serverSlug = options.nonCloudServer ? "remote-t3" : identity.slug;
  const botMcpFindFirst = vi
    .fn()
    .mockResolvedValue(options.botMcpAssigned === false ? null : { id: "assign-1" });
  const readRules = vi.fn();
  const prisma = {
    bot: {
      findFirst: vi.fn().mockResolvedValue({
        id: "bot-1",
        computerId: "comp-1",
        computer: {
          id: "comp-1",
          scope: "dedicated",
          kind: "docker",
          state: options.computerState ?? "running",
          controlHolder: options.controlHolder ?? null,
          stopRequestedAt: null,
          homeKey: "bot-1",
        },
      }),
    },
    botMcpServer: {
      findFirst: botMcpFindFirst,
    },
    mcpServer: {
      findFirst: vi.fn().mockResolvedValue({
        id: serverId,
        slug: serverSlug,
        revision: 1,
        ...options.policy,
        endpoint: options.nonCloudServer ? "https://t3.example.com/mcp" : cloudEndpoint,
        botScope: options.botScope ?? "all",
        allowAllTools: false,
        allowedTools: options.serverAllowedTools ?? [
          "t3_thread_read",
          "t3_thread_send",
          "t3_thread_interrupt",
        ],
      }),
    },
    actionApprovalRule: {
      findMany: readRules.mockResolvedValue(
        options.denyRule === "require_approval"
          ? [{ effect: "require_approval", matchKind: "tool", matchValue: "t3_thread_send" }]
          : options.denyRule === "connector-t3"
            ? [{ effect: "deny", matchKind: "connector", matchValue: "t3" }]
            : options.denyRule === "connector"
              ? [{ effect: "deny", matchKind: "connector", matchValue: "mcp" }]
              : options.denyRule
                ? [{ effect: "deny", matchKind: "tool", matchValue: "T3_THREAD_SEND" }]
                : [],
      ),
    },
    t3ThreadBinding: {
      updateManyAndReturn: reserveControl,
      updateMany: releaseWatch,
      upsert: bindingUpsert,
      findUnique: lookup,
      update: bindingUpdate,
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $queryRaw: vi.fn().mockResolvedValue([]),
        thread: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
        spaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
        bot: { findFirst: vi.fn().mockResolvedValue(null) },
        t3ThreadBinding: {
          upsert: bindingUpsert,
          updateMany: releaseWatch,
          findUnique: vi.fn().mockResolvedValue({
            id: "bind-1",
            watching: false,
            errorCount: 0,
            ...(options.stopped && {
              runId: "run-1",
              controlSequence: 2,
              appliedControlSequence: 2,
              stoppedAt: new Date(),
              updatedAt: new Date(),
              environmentId: "env-1",
            }),
            terminalRunId: null,
            wakeKey: null,
            spaceId: "space-1",
            threadId: "chat-1",
            botId: "bot-1",
            userId: "user-1",
            workPoolRunId: null,
          }),
          update: bindingUpdate,
        },
      }),
    ),
  } as unknown as PrismaClient;

  const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) } as unknown as JobPublisher;
  const connector = {
    async *execute(call: ConnectorCall): AsyncIterable<ConnectorEvent> {
      executed.push(call);
      if (call.route?.toolName === "t3_thread_read" && options.reconciliation) {
        await call.beforeDispatch?.();
        yield { type: "result", data: { structuredContent: options.reconciliation } };
        return;
      }
      if (options.executeError) {
        yield options.executeError;
        return;
      }
      yield {
        type: "result",
        data: options.executeResult ?? {
          structuredContent: {
            threadId: "mcp:t1",
            runId: "run-2",
            status: "running",
          },
          isError: false,
        },
      };
    },
  };

  return {
    controller: createT3SessionController({
      prisma,
      jobs,
      connector,
      cloudMode: options.cloudMode ?? "full-access",
    }),
    executed,
    lookup,
    reserveControl,
    releaseWatch,
    bindingUpsert,
    bindingUpdate,
    botMcpFindFirst,
    rules: readRules,
    jobs,
  };
}

function expectDeferredCheck(deps: ReturnType<typeof makeDeps>, denied = false) {
  expect(deps.jobs.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "t3.thread.watch",
      availableAt: expect.any(Date),
    }),
  );
  expect(deps.releaseWatch).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      where: expect.objectContaining({ watching: false, stoppedAt: expect.any(Date) }),
      data: { nextCheckAt: expect.any(Date), errorCount: denied ? 1 : 0 },
    }),
  );
  expect(deps.releaseWatch).toHaveBeenNthCalledWith(2, {
    where: { id: "bind-1", controlSequence: 1 },
    data: { controlLeaseUntil: null },
  });
}

describe("adaptive Cloud T3 polling schedule", () => {
  it("recognizes synthetic Cloud T3 server ids and ramps interval smoothly", () => {
    const id = cloudIdentity("bot-1", "comp-1").id;
    expect(isCloudT3ServerId(id)).toBe(true);
    expect(isCloudT3ServerId("server-t3")).toBe(false);
    expect(adaptiveCloudT3PollMs(0)).toBe(2_000);
    expect(adaptiveCloudT3PollMs(45_000)).toBe(3_000);
    expect(adaptiveCloudT3PollMs(180_000)).toBe(5_000);
    expect(adaptiveCloudT3PollMs(600_000)).toBe(15_000);
    expect(adaptiveCloudT3PollMs(1_200_000)).toBe(30_000);
  });
});

describe("t3-session-control authorization & binding sync", () => {
  it("rejects work-pool managed sessions, non-full-access Cloud T3, user-controlled desktops, and deny rules", async () => {
    const base = makeDeps();
    expect(await base.controller.send(makeBinding({ workPoolRunId: "wp-1" }), "hi")).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });

    const inspectMode = makeDeps({ cloudMode: "inspect" });
    expect(await inspectMode.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });

    const userControlled = makeDeps({ controlHolder: "user" });
    expect(await userControlled.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });

    const sleeping = makeDeps({ computerState: "suspended" });
    expect(await sleeping.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "SERVICE_UNAVAILABLE",
    });

    const denied = makeDeps({ denyRule: true });
    expect(await denied.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });

    const deniedConnector = makeDeps({ denyRule: "connector" });
    expect(await deniedConnector.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });

    const deniedT3Connector = makeDeps({ denyRule: "connector-t3" });
    expect(await deniedT3Connector.controller.send(makeBinding(), "hi")).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
      preDispatch: true,
    });

    const requireApproval = makeDeps({ denyRule: "require_approval" });
    expect(
      await requireApproval.controller.send(makeBinding(), "hi", undefined, {
        recordOwnerSteering: false,
        enforceApprovalPolicy: true,
      }),
    ).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
      preDispatch: true,
    });

    const nonCloudDenied = makeDeps({
      nonCloudServer: true,
      botScope: "selected",
      botMcpAssigned: false,
    });
    expect(
      await nonCloudDenied.controller.send(makeBinding({ serverId: "srv-remote-1" }), "hi"),
    ).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(nonCloudDenied.reserveControl).not.toHaveBeenCalled();
    expect(nonCloudDenied.botMcpFindFirst).toHaveBeenCalledWith({
      where: {
        botId: "bot-1",
        serverId: "srv-remote-1",
        spaceId: "space-1",
        userId: "user-1",
      },
      select: { id: true },
    });
  });

  it("does not dispatch if recovery for a prepared session cannot be saved", async () => {
    const deps = makeDeps();
    deps.reserveControl.mockRejectedValueOnce(new Error("unavailable"));
    expect(await deps.controller.send(makeBinding(), "Start")).toMatchObject({
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      preDispatch: true,
    });
    expect(deps.executed).toHaveLength(0);
  });

  it.each([
    { activeRunId: "run-2", accepted: true },
    { activeRunId: "other", accepted: false },
    { activeRunId: "run-2", status: "interrupted", accepted: false },
    { activeRunId: "run-2", status: "idle", accepted: false },
    { activeRunId: "run-2", environmentId: "env-2", accepted: false, unverified: true },
    { activeRunId: null, accepted: false, pending: true },
    { activeRunId: null, latestRunId: "run-2", status: "completed", accepted: true },
    { activeRunId: null, latestRunId: "run-2", status: "interrupted", accepted: false },
    { activeRunId: "run-2", threadId: "other", accepted: false, unverified: true },
    {
      activeRunId: "run-2",
      link: "https://app.t3.codes/threads/env-2/mcp%3At1",
      accepted: false,
      unverified: true,
    },
    { activeRunId: "run-2", blocked: true, accepted: false, pending: true },
  ])(
    "checks the live run before rearming after a stop (%#)",
    async ({ accepted, blocked, pending, unverified, ...thread }) => {
      const deps = makeDeps({
        nonCloudServer: true,
        botScope: "selected",
        stopped: true,
        reconciliation: { thread: { threadId: "mcp:t1", status: "running", ...thread } },
      });
      if (blocked)
        deps.botMcpFindFirst.mockResolvedValueOnce({ id: "assign-1" }).mockResolvedValue(null);
      const result = await deps.controller.send(
        makeBinding({ serverId: "srv-remote-1" }),
        "Continue",
      );
      expect(deps.executed.map((call) => call.route?.toolName)).toEqual(
        blocked ? ["t3_thread_send"] : ["t3_thread_send", "t3_thread_read"],
      );
      if (pending) {
        expect(T3SessionControlResultSchema.parse(result)).toEqual({
          ok: true,
          status: "accepted",
          verificationPending: true,
        });
      } else if (accepted) expect(result).toEqual({ ok: true, status: "running" });
      else
        expect(result).toMatchObject({
          code: "SERVICE_UNAVAILABLE",
          message: "T3 accepted the message. Check the session before sending again.",
        });
      expect(deps.jobs.enqueue).toHaveBeenCalledTimes(accepted || pending ? 1 : 0);
      if (pending) expectDeferredCheck(deps, blocked);
      const markUnknown = expect.objectContaining({
        data: expect.objectContaining({ status: "unverified", nextCheckAt: null }),
      });
      if (unverified) expect(deps.releaseWatch).toHaveBeenCalledWith(markUnknown);
      else expect(deps.releaseWatch).not.toHaveBeenCalledWith(markUnknown);
    },
  );

  it("keeps a send pending without consulting a server that allows sends only", async () => {
    const deps = makeDeps({
      nonCloudServer: true,
      serverAllowedTools: ["t3_thread_send"],
      stopped: true,
    });
    expect(
      await deps.controller.send(makeBinding({ serverId: "srv-remote-1" }), "Continue"),
    ).toEqual({
      ok: true,
      status: "accepted",
      verificationPending: true,
    });
    expect(deps.executed.map((call) => call.route?.toolName)).toEqual(["t3_thread_send"]);
    expectDeferredCheck(deps, true);
  });

  it("rejects a verification read if the Bot lost its assignment during acquisition", async () => {
    const deps = makeDeps({
      nonCloudServer: true,
      stopped: true,
      botScope: "selected",
      reconciliation: { thread: { threadId: "mcp:t1", status: "running", activeRunId: "run-2" } },
    });
    deps.botMcpFindFirst
      .mockResolvedValueOnce({ id: "assign-1" })
      .mockResolvedValueOnce({ id: "assign-1" })
      .mockResolvedValue(null);
    expect(
      await deps.controller.send(makeBinding({ serverId: "srv-remote-1" }), "Continue"),
    ).toEqual({
      ok: true,
      status: "accepted",
      verificationPending: true,
    });
    expect(deps.botMcpFindFirst).toHaveBeenCalledTimes(3);
    expectDeferredCheck(deps, true);
  });

  it("rechecks the read policy at the transport boundary before restoring a stopped watch", async () => {
    const deps = makeDeps({
      stopped: true,
      reconciliation: { thread: { threadId: "mcp:t1", status: "running", activeRunId: "run-2" } },
    });
    deps.rules
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          effect: "deny",
          matchKind: "tool",
          matchValue: `mcp__${cloudIdentity("bot-1", "comp-1").slug}__t3_thread_read`,
        },
      ]);
    expect(await deps.controller.send(makeBinding(), "Continue")).toEqual({
      ok: true,
      status: "accepted",
      verificationPending: true,
    });
    expect(deps.rules).toHaveBeenCalledTimes(3);
    expectDeferredCheck(deps, true);
  });

  it("uses a new read deadline for a late send without ignoring caller cancellation", async () => {
    const makeStopped = () =>
      makeDeps({
        stopped: true,
        reconciliation: { thread: { threadId: "mcp:t1", status: "running", activeRunId: "run-2" } },
      });
    const late = makeStopped();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
    try {
      expect(await late.controller.send(makeBinding(), "Continue")).toMatchObject({ ok: true });
    } finally {
      timeout.mockRestore();
    }
    expect(late.jobs.enqueue).toHaveBeenCalledTimes(1);
    const cancelled = makeStopped();
    expect(await cancelled.controller.send(makeBinding(), "Continue", AbortSignal.abort())).toEqual(
      {
        ok: true,
        status: "accepted",
        verificationPending: true,
      },
    );
    expect(cancelled.executed).toHaveLength(1);
    expectDeferredCheck(cancelled);
  });

  it("dispatches t3_thread_send and re-arms binding watch with fast poll", async () => {
    const deps = makeDeps();
    const res = await deps.controller.send(makeBinding(), "Add /api/health endpoint");
    expect(res).toEqual({ ok: true, status: "running" });
    expect(deps.executed).toHaveLength(1);
    expect(deps.executed[0]!.args).toEqual({
      threadId: "mcp:t1",
      environmentId: "env-1",
      message: "Add /api/health endpoint",
    });
    expect(deps.reserveControl).toHaveBeenCalledBefore(deps.bindingUpsert);
    expect(deps.bindingUpsert).toHaveBeenCalledBefore(deps.releaseWatch);
    expect(deps.bindingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ appliedControlSequence: 1, watching: true }),
      }),
    );
  });

  it.each([
    { isError: true },
    { structuredContent: { error: "Rejected" } },
    { content: [{ type: "text", text: '{"error":"Rejected"}' }] },
  ])("releases a newly armed watch on a definitive tool refusal (%#)", async (executeResult) => {
    const deps = makeDeps({ executeResult });
    expect(await deps.controller.send(makeBinding(), "Start")).toMatchObject({ ok: false });
    expect(deps.releaseWatch).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "bind-1",
        controlSequence: 1,
        status: { in: ["idle", "unverified"] },
        runId: null,
      }),
      data: expect.objectContaining({ watching: false, nextCheckAt: null }),
    });
    expect(deps.bindingUpsert).not.toHaveBeenCalled();
  });

  it.each([
    { preDispatch: true, uncertain: false, released: true },
    { preDispatch: false, uncertain: false, released: false },
    { preDispatch: true, uncertain: true, released: false },
  ])(
    "retains recovery unless MCP confirms no dispatch ($preDispatch, $uncertain)",
    async ({ preDispatch, uncertain, released }) => {
      const deps = makeDeps({
        executeError: {
          type: "error",
          message: "Request failed",
          ...(preDispatch ? { preDispatch: true } : {}),
          uncertain,
        },
      });
      const result = await deps.controller.send(makeBinding(), "Start");
      expect(result).toMatchObject({ ok: false, message: "Request failed" });
      expect(deps.reserveControl).toHaveBeenCalledOnce();
      if (released) {
        expect(result).toMatchObject({ preDispatch: true });
        expect(deps.releaseWatch).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              controlLeaseUntil: null,
              watching: false,
              nextCheckAt: null,
            }),
          }),
        );
      } else {
        expect(result).not.toHaveProperty("preDispatch");
        expect(deps.releaseWatch).not.toHaveBeenCalled();
      }
      expect(deps.bindingUpsert).not.toHaveBeenCalled();
    },
  );

  it("returns a conflict without sending a second control to T3", async () => {
    const deps = makeDeps();
    deps.reserveControl.mockResolvedValue([]);
    deps.lookup.mockResolvedValue({ id: "bind-1", threadId: "chat-1", workPoolRunId: null });
    expect(await deps.controller.interrupt(makeBinding())).toMatchObject({
      ok: false,
      code: "CONFLICT",
      preDispatch: true,
    });
    expect(deps.executed).toHaveLength(0);
  });

  it("does not report a send as tracked if T3 returns a different thread", async () => {
    const deps = makeDeps({
      executeResult: { structuredContent: { threadId: "other", runId: "other-run" } },
    });
    const result = await deps.controller.send(makeBinding(), "Start");
    expect(result).toMatchObject({ ok: false, code: "SERVICE_UNAVAILABLE" });
    expect(result).not.toHaveProperty("preDispatch");
    expect(deps.executed).toHaveLength(1);
    expect(deps.bindingUpsert).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: "replacement", threadId: "chat-1", workPoolRunId: null },
    { id: "bind-1", threadId: "chat-1", workPoolRunId: "dispatch" },
  ])("does not dispatch when the owner binding is missing or reassigned (%#)", async (existing) => {
    const deps = makeDeps();
    deps.reserveControl.mockResolvedValue([]);
    deps.lookup.mockResolvedValue(existing);
    expect(await deps.controller.interrupt(makeBinding())).toMatchObject({
      ok: false,
      preDispatch: true,
    });
    expect(deps.reserveControl).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "bind-1", workPoolRunId: null }),
      }),
    );
    expect(deps.executed).toHaveLength(0);
  });

  it("does not report an unrecorded interruption as complete", async () => {
    const deps = makeDeps({
      executeResult: {
        structuredContent: { threadId: "other", runId: "run-1", status: "interrupted" },
      },
    });
    expect(await deps.controller.interrupt(makeBinding())).toMatchObject({
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "T3 accepted the stop. Check the session before trying again.",
    });
    expect(deps.bindingUpdate).not.toHaveBeenCalled();
  });

  it.each(["older", null])(
    "does not discard a queued successor while the active run is %s",
    async (activeRunId) => {
      const deps = makeDeps({
        nonCloudServer: true,
        reconciliation: {
          thread: { threadId: "mcp:t1", status: "running", activeRunId, latestRunId: "older" },
          recentRuns: [{ runId: "run-2", status: "queued" }],
        },
      });
      expect(
        await deps.controller.verifySend(makeBinding({ serverId: "srv-remote-1" }), "run-2", 1),
      ).toBeUndefined();
      expect(deps.executed).toHaveLength(1);
    },
  );

  it.each([
    [1, 3, true],
    [2, 3, true],
    [1, 4, "unverifiable"],
  ] as const)(
    "checks policy continuity from %i through the current revision %i",
    async (revision, current, verdict) => {
      const deps = makeDeps({
        nonCloudServer: true,
        policy: { revision: current, t3PolicyFrom: 1, t3PolicyThrough: 3 },
        reconciliation: { thread: { threadId: "mcp:t1", status: "running", activeRunId: "run-2" } },
      });
      const binding = makeBinding({ serverId: "srv-remote-1" });
      expect(await deps.controller.verifySend(binding, "run-2", revision)).toBe(verdict);
      expect(deps.executed).toHaveLength(verdict === true ? 1 : 0);
      if (verdict === true) expect(deps.executed[0]?.route?.resourceRevision).toBe(current);
    },
  );

  it("does not read a replacement server while reconciling an accepted send", async () => {
    const deps = makeDeps();
    expect(await deps.controller.verifySend(makeBinding(), "run-2", 2)).toBe("unverifiable");
    expect(await deps.controller.verifySend(makeBinding({ environmentId: null }), "run-2", 1)).toBe(
      "unverifiable",
    );
    expect(deps.executed).toHaveLength(0);
  });

  it.each(["no_active_run", "completed", "failed", "cancelled", "rolled_back"])(
    "refreshes an already idle session without claiming it was interrupted (%s)",
    async (status) => {
      const deps = makeDeps({
        executeResult: {
          structuredContent: {
            threadId: "mcp:t1",
            runId: status === "no_active_run" ? null : "run-2",
            status,
          },
        },
      });
      expect(await deps.controller.interrupt(makeBinding())).toEqual({ ok: true, status });
      expect(deps.bindingUpdate).not.toHaveBeenCalled();
      expect(deps.releaseWatch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { threadId: "other", status: "no_active_run" },
    { threadId: "mcp:t1", status: "running" },
    { threadId: "mcp:t1", ok: false },
    {},
  ])("does not close a watch on an inconsistent interrupt receipt (%#)", async (receipt) => {
    const deps = makeDeps({ executeResult: { structuredContent: receipt } });
    expect(await deps.controller.interrupt(makeBinding())).toMatchObject({ ok: false });
    expect(deps.bindingUpdate).not.toHaveBeenCalled();
    expect(deps.releaseWatch).toHaveBeenCalledOnce();
  });

  it("dispatches t3_thread_interrupt and marks binding stopped", async () => {
    const deps = makeDeps({
      executeResult: {
        structuredContent: { threadId: "mcp:t1", runId: "run-2", status: "interrupt_requested" },
      },
    });
    const res = await deps.controller.interrupt(makeBinding());
    expect(res).toEqual({ ok: true, status: "interrupted" });
    expect(deps.executed).toHaveLength(1);
    expect(deps.executed[0]!.route?.toolName).toBe("t3_thread_interrupt");
    expect(deps.reserveControl).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { controlSequence: { increment: 1 }, controlLeaseUntil: expect.any(Date) },
      }),
    );
    expect(deps.bindingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ appliedControlSequence: 1, watching: false }),
      }),
    );
    expect(deps.bindingUpdate).toHaveBeenCalledTimes(1);
    expect(deps.bindingUpdate).toHaveBeenCalledBefore(deps.releaseWatch);
  });
});
