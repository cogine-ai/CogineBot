import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { T3SessionControlResult } from "@rakazo/contracts";
import { parseT3SessionLink } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApprovalDetail } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { matchesT3Connection } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  cloudAccess,
  cloudComputer,
  cloudEndpoint,
  cloudIdentity,
  cloudModeSetting,
} from "./cloud-t3-mcp.js";
import { ActionRuleDispatchError } from "./connector-dispatch.js";
import { T3_SEND_TOOL } from "./t3-dispatch.js";
import type { T3SendVerifier } from "./t3-thread-binding.js";
import {
  beginT3Control,
  finishT3Control,
  isT3ToolError,
  recordT3ThreadBinding,
  recordT3ThreadStop,
  T3_STOP_TOOL,
  T3ControlBusyError,
  t3InterruptReceipt,
  t3ToolPayload,
} from "./t3-thread-binding.js";
import { createT3ThreadReader } from "./t3-thread-poll.js";
import { isT3TerminalStatus, T3ThreadReadResult, t3ReadRunStatus } from "./t3-thread-wake.js";

const CONTROL_TIMEOUT_MS = 25_000;

type ToolGrant = { allowAllTools: boolean; allowedTools: unknown };

function allowsTool(grant: ToolGrant, tool: string) {
  return (
    grant.allowAllTools || (Array.isArray(grant.allowedTools) && grant.allowedTools.includes(tool))
  );
}

async function hasServerAssignment(
  db: Pick<PrismaClient, "botMcpServer">,
  binding: T3ControlBinding,
  botScope: string,
) {
  if (botScope === "all") return true;
  if (botScope !== "selected") return false;
  const { botId, serverId, spaceId, userId } = binding;
  const assignment = await db.botMcpServer.findFirst({
    where: { botId, serverId, spaceId, userId },
    select: { id: true },
  });
  return Boolean(assignment);
}

export type T3ControlBinding = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  serverId: string;
  t3ThreadId: string;
  environmentId: string | null;
  workPoolRunId: string | null;
  holdingId: string | null;
};

export type T3ControlOutcome =
  | T3SessionControlResult
  | {
      ok: false;
      code: "NOT_FOUND" | "FORBIDDEN" | "CONFLICT" | "SERVICE_UNAVAILABLE";
      message: string;
      /** True only when the request was definitively rejected before reaching T3. */
      preDispatch?: boolean;
    };

export type T3ControlSendOptions = {
  retryUpdatedAt?: Date;
  recordOwnerSteering?: boolean;
  /** When true (automated worker retries), also block on `require_approval` (`ask`) rules. */
  enforceApprovalPolicy?: boolean;
};

export type T3SessionController = {
  send(
    binding: T3ControlBinding,
    message: string,
    signal?: AbortSignal,
    options?: T3ControlSendOptions,
  ): Promise<T3ControlOutcome>;
  interrupt(binding: T3ControlBinding, signal?: AbortSignal): Promise<T3ControlOutcome>;
};

export function createT3SessionController(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "append" | "notify">;
  cloudMode?: string;
  connector: {
    execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  };
}): T3SessionController & { verifySend: T3SendVerifier } {
  function enabledServer(
    binding: T3ControlBinding,
    db: Pick<PrismaClient, "mcpServer"> = deps.prisma,
  ) {
    return db.mcpServer.findFirst({
      where: {
        id: binding.serverId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        enabled: true,
      },
      select: {
        id: true,
        slug: true,
        revision: true,
        t3PolicyFrom: true,
        t3PolicyThrough: true,
        endpoint: true,
        botScope: true,
        allowAllTools: true,
        allowedTools: true,
      },
    });
  }

  async function verifySend(
    binding: T3ControlBinding,
    runId: string,
    revision: number,
    signal?: AbortSignal,
  ): ReturnType<T3SendVerifier> {
    const readTool = "t3_thread_read";
    if (!binding.environmentId) return "unverifiable";
    if (signal?.aborted) return;
    const server = await enabledServer(binding);
    if (!server || !matchesT3Connection(server, revision)) return "unverifiable";
    if (!allowsTool(server, readTool))
      throw new ActionRuleDispatchError("T3 session reads are disabled.");
    if (
      !(await deps.prisma.bot.findFirst({
        where: {
          id: binding.botId,
          spaceId: binding.spaceId,
          userId: binding.userId,
          archivedAt: null,
          computerSwitching: false,
          deletionPending: false,
        },
        select: { id: true },
      }))
    )
      return;
    const check = async (db: Pick<PrismaClient, "actionApprovalRule" | "botMcpServer">) => {
      if (
        server.endpoint !== cloudEndpoint &&
        !(await hasServerAssignment(db, binding, server.botScope))
      )
        throw new ActionRuleDispatchError("T3 session read is not assigned.");
      const current = (await db.actionApprovalRule.findMany({
        where: { spaceId: binding.spaceId, createdByUserId: binding.userId },
        select: { effect: true, matchKind: true, matchValue: true },
      })) as ActionApprovalRule[];
      for (const name of [readTool, `mcp__${server.slug}__${readTool}`]) {
        if (
          resolveActionApprovalDetail({ toolName: name, readOnly: true, rules: current })
            .decision !== "allow"
        )
          throw new ActionRuleDispatchError("An action rule restricts T3 session reads.");
      }
    };
    // Avoid acquiring a session for a denied read. Recheck after acquisition at dispatch.
    await check(deps.prisma);
    // A late receipt can outlive the send deadline. Only the read gets a fresh budget.
    const timeout = AbortSignal.timeout(5_000);
    const read = await createT3ThreadReader(deps)(
      binding,
      { afterPosition: -1 },
      {
        serverRevision: server.revision,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        beforeDispatch: async (_, _route, tx) => {
          const db = tx ?? deps.prisma;
          // A scope edit can narrow an all-Bot server during session acquisition.
          // Retry a stale read with the next verified revision.
          if ((await enabledServer(binding, db))?.revision !== server.revision)
            throw new Error("MCP server permissions or credentials changed; retry");
          await check(db);
        },
      },
    );
    if (!read.ok) {
      if (read.blockedByRule) throw new ActionRuleDispatchError(read.reason);
      return;
    }
    const parsed = T3ThreadReadResult.safeParse(read.data);
    if (!parsed.success) return;
    const { thread } = parsed.data;
    const link = thread.link ? parseT3SessionLink(thread.link) : undefined;
    if (
      thread.threadId !== binding.t3ThreadId ||
      (thread.environmentId != null && thread.environmentId !== binding.environmentId) ||
      (thread.link &&
        (link?.threadId !== binding.t3ThreadId || link.environmentId !== binding.environmentId))
    )
      return "unverifiable";
    const target = parsed.data.recentRuns?.find((run) => run.runId === runId);
    // A queued turn can outlive the earlier run that was stopped.
    if (thread.activeRunId !== runId && target && !isT3TerminalStatus(target.status)) return;
    if (thread.activeRunId)
      return (
        thread.activeRunId === runId &&
        thread.status !== "idle" &&
        !isT3TerminalStatus(thread.status)
      );
    if (!thread.latestRunId) return;
    if (thread.latestRunId !== runId) return false;
    const status = t3ReadRunStatus(thread, parsed.data.recentRuns ?? []);
    if (!isT3TerminalStatus(status)) return;
    // A short successor can finish before the first authorized read.
    return status === "completed" || status === "failed";
  }

  async function authorizeAndDispatch(
    binding: T3ControlBinding,
    toolName: typeof T3_SEND_TOOL | typeof T3_STOP_TOOL,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: T3ControlSendOptions,
  ): Promise<T3ControlOutcome> {
    if (binding.workPoolRunId) {
      return {
        ok: false,
        code: "CONFLICT",
        message:
          "This T3 session is managed by a work pool assignment and cannot be steered directly.",
        preDispatch: true,
      };
    }
    const bot = await deps.prisma.bot.findFirst({
      where: {
        id: binding.botId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        deletionPending: false,
        computerSwitching: false,
      },
      select: {
        id: true,
        computerId: true,
        computer: {
          select: {
            id: true,
            scope: true,
            kind: true,
            state: true,
            controlHolder: true,
            stopRequestedAt: true,
            homeKey: true,
          },
        },
      },
    });
    if (!bot) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Only the Bot owner can steer this T3 session.",
        preDispatch: true,
      };
    }

    const server = await enabledServer(binding);
    if (!server) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "The T3 server is not available.",
        preDispatch: true,
      };
    }
    if (!allowsTool(server, toolName)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: `${toolName} is not enabled on this T3 server.`,
        preDispatch: true,
      };
    }

    let computerId: string | undefined;
    if (server.endpoint === cloudEndpoint) {
      if (cloudModeSetting(deps.cloudMode) !== "full-access") {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "Direct steering requires Cloud T3 full-access mode.",
          preDispatch: true,
        };
      }
      const computer = bot.computer;
      if (
        !bot.computerId ||
        !computer ||
        cloudIdentity(binding.botId, bot.computerId).id !== server.id ||
        computer.scope !== "dedicated" ||
        computer.kind !== "docker" ||
        computer.homeKey !== binding.botId ||
        computer.stopRequestedAt !== null ||
        computer.controlHolder === "user"
      ) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "The dedicated T3 computer is unavailable or currently controlled directly.",
          preDispatch: true,
        };
      }
      if (computer.state !== "running") {
        return {
          ok: false,
          code: "SERVICE_UNAVAILABLE",
          message: "The dedicated T3 computer is asleep. Send a chat message to wake it first.",
          preDispatch: true,
        };
      }
      computerId = bot.computerId;
    } else if (!(await hasServerAssignment(deps.prisma, binding, server.botScope))) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: `${toolName} is not enabled for this Bot.`,
        preDispatch: true,
      };
    }

    const rules = (await deps.prisma.actionApprovalRule.findMany({
      where: {
        spaceId: binding.spaceId,
        createdByUserId: binding.userId,
        ...(options?.enforceApprovalPolicy ? {} : { effect: "deny" }),
      },
      select: { effect: true, matchKind: true, matchValue: true },
    })) as ActionApprovalRule[];
    const candidateNames = [toolName, `mcp__${server.slug}__${toolName}`];
    for (const candidate of candidateNames) {
      const decision = resolveActionApprovalDetail({
        toolName: candidate,
        readOnly: false,
        rules,
      });
      if (
        decision.decision === "deny" ||
        (options?.enforceApprovalPolicy && decision.decision === "ask")
      ) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message:
            decision.decision === "ask"
              ? `${toolName} requires explicit owner approval.`
              : `${toolName} is blocked by an action rule.`,
          preDispatch: true,
        };
      }
    }

    const dispatch = await beginT3Control(
      deps.prisma,
      { ...binding, ownerBindingId: binding.id, retryUpdatedAt: options?.retryUpdatedAt },
      toolName,
    ).catch((error: unknown) => {
      if (error instanceof T3ControlBusyError) return error;
      getLogger().warn("T3 control reservation failed before dispatch");
      return undefined;
    });
    if (dispatch instanceof T3ControlBusyError) {
      return { ok: false, code: "CONFLICT", message: dispatch.message, preDispatch: true };
    }
    if (!dispatch) {
      return {
        ok: false,
        code: "SERVICE_UNAVAILABLE",
        message: "Could not prepare the T3 session. Try again.",
        preDispatch: true,
      };
    }
    const operationId = `t3-steer:${binding.id}:${randomUUID()}`;
    const timeout = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const route: ConnectorRoute = {
      connectorId: "mcp",
      toolName,
      resourceId: server.id,
      resourceRevision: server.revision,
    };
    const context: AdapterContext = {
      operationId,
      traceId: operationId,
      spaceId: binding.spaceId,
      userId: binding.userId,
      botId: binding.botId,
      signal: mergedSignal,
      ...(computerId ? { [cloudComputer]: computerId, [cloudAccess]: "owner" as const } : {}),
    };

    let result: unknown;
    let errorMessage: string | undefined;
    let preDispatch = false;
    try {
      for await (const event of deps.connector.execute(
        {
          tool: `mcp__${server.slug}__${toolName}`,
          args,
          route,
          executionId: operationId,
        },
        context,
      )) {
        if (event.type === "result") result = event.data;
        if (event.type === "error") {
          preDispatch = !errorMessage && event.preDispatch === true && !event.uncertain;
          errorMessage = event.message;
        }
      }
    } catch (error) {
      preDispatch = false;
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    preDispatch = preDispatch && result === undefined;
    const refused = isT3ToolError(result);
    if (errorMessage || !result || refused) {
      if (refused || preDispatch) await finishT3Control(deps.prisma, dispatch, true);
      return {
        ok: false,
        code: "SERVICE_UNAVAILABLE",
        message: errorMessage || "The T3 server rejected the control request.",
        ...(preDispatch && { preDispatch: true }),
      };
    }

    const release = () => finishT3Control(deps.prisma, dispatch, false);
    if (toolName === T3_SEND_TOOL) {
      let steerOwnerMessageId: string | undefined;
      if (
        options?.recordOwnerSteering !== false &&
        deps.events &&
        typeof args.message === "string" &&
        args.message.trim()
      ) {
        try {
          const recorded = await deps.events.append({
            spaceId: binding.spaceId,
            threadId: binding.threadId,
            botId: binding.botId,
            type: "thread.message.updated",
            payload: {
              taskOwnerAnswerUserId: binding.userId,
              taskOwnerQuestion: "Direct T3 session steering from owner",
              taskOwnerAnswer: args.message.trim(),
            },
          });
          if (recorded?.id) steerOwnerMessageId = `answer:${recorded.id}`;
        } catch {
          // Non-fatal: binding re-arm still proceeds even if steering note could not be recorded.
        }
      }
      const registered = await recordT3ThreadBinding(
        {
          prisma: deps.prisma,
          jobs: deps.jobs,
          events: deps.events,
          serverRevision: server.revision,
          verifySend: (_, runId, revision) => verifySend(binding, runId, revision, signal),
        },
        {
          spaceId: binding.spaceId,
          userId: binding.userId,
          botId: binding.botId,
          threadId: binding.threadId,
          serverId: binding.serverId,
          toolName: T3_SEND_TOOL,
          dispatch,
          args,
          result,
          ...(binding.holdingId ? { holdingId: binding.holdingId } : {}),
          ...(steerOwnerMessageId ? { ownerMessageIds: [steerOwnerMessageId] } : {}),
        },
      ).finally(release);
      if (!registered) {
        return {
          ok: false,
          code: "SERVICE_UNAVAILABLE",
          message: "T3 accepted the message. Check the session before sending again.",
        };
      }
      if (registered.status === "pending")
        return { ok: true, status: "accepted", verificationPending: true };
      const payload = t3ToolPayload(result) as { status?: string } | undefined;
      return { ok: true, status: typeof payload?.status === "string" ? payload.status : "running" };
    }

    const stopped = await recordT3ThreadStop(
      { prisma: deps.prisma, events: deps.events },
      {
        spaceId: binding.spaceId,
        botId: binding.botId,
        serverId: binding.serverId,
        toolName: T3_STOP_TOOL,
        dispatch,
        args,
        result,
      },
    ).finally(release);
    if (stopped) return { ok: true, status: "interrupted" };
    const unchanged = t3InterruptReceipt(result, args)?.unchanged;
    if (unchanged) return { ok: true, status: unchanged };
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "T3 accepted the stop. Check the session before trying again.",
    };
  }

  return {
    verifySend,
    send(binding, message, signal, options) {
      return authorizeAndDispatch(
        binding,
        T3_SEND_TOOL,
        {
          threadId: binding.t3ThreadId,
          ...(binding.environmentId ? { environmentId: binding.environmentId } : {}),
          message,
        },
        signal,
        options,
      );
    },
    interrupt(binding, signal) {
      return authorizeAndDispatch(
        binding,
        T3_STOP_TOOL,
        {
          threadId: binding.t3ThreadId,
          ...(binding.environmentId ? { environmentId: binding.environmentId } : {}),
        },
        signal,
      );
    },
  };
}
