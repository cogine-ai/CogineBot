import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorRoute,
  JobPublisher,
} from "@rakazo/adapter-kit";
import type { ActionApprovalRule } from "@rakazo/core";
import { resolveActionApprovalDetail } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  cloudAccess,
  cloudComputer,
  cloudEndpoint,
  cloudIdentity,
  cloudModeSetting,
} from "./cloud-t3-mcp.js";
import { T3_SEND_TOOL } from "./t3-dispatch.js";
import {
  beginT3Control,
  finishT3Control,
  isT3ToolError,
  recordT3ThreadBinding,
  recordT3ThreadStop,
  T3_STOP_TOOL,
  T3ControlBusyError,
  t3ToolPayload,
} from "./t3-thread-binding.js";

const CONTROL_TIMEOUT_MS = 25_000;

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
  | { ok: true; status: string }
  | {
      ok: false;
      code: "NOT_FOUND" | "FORBIDDEN" | "CONFLICT" | "SERVICE_UNAVAILABLE";
      message: string;
      /** True only when the request was definitively rejected before reaching T3. */
      preDispatch?: boolean;
    };

export type T3ControlSendOptions = {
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
}): T3SessionController {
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

    const server = await deps.prisma.mcpServer.findFirst({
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
        endpoint: true,
        allowAllTools: true,
        allowedTools: true,
      },
    });
    if (!server) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "The T3 server is not available.",
        preDispatch: true,
      };
    }
    const allowed =
      server.allowAllTools ||
      (Array.isArray(server.allowedTools) && server.allowedTools.includes(toolName));
    if (!allowed) {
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
    } else if (deps.prisma.botMcpServer) {
      const assignment = await deps.prisma.botMcpServer.findFirst({
        where: {
          botId: binding.botId,
          serverId: server.id,
          spaceId: binding.spaceId,
          userId: binding.userId,
        },
        select: { allowAllTools: true, allowedTools: true },
      });
      if (
        assignment &&
        !assignment.allowAllTools &&
        !(Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes(toolName))
      ) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: `${toolName} is not enabled for this Bot's T3 assignment.`,
          preDispatch: true,
        };
      }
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
      { ...binding, ownerBindingId: binding.id },
      toolName,
    ).catch((error: unknown) => (error instanceof T3ControlBusyError ? error : undefined));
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
    if (result || preDispatch) await finishT3Control(deps.prisma, dispatch, refused || preDispatch);
    if (errorMessage || !result || refused) {
      return {
        ok: false,
        code: "SERVICE_UNAVAILABLE",
        message: errorMessage || "The T3 server rejected the control request.",
        ...(preDispatch && { preDispatch: true }),
      };
    }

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
        { prisma: deps.prisma, jobs: deps.jobs, events: deps.events },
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
      );
      if (!registered) {
        return {
          ok: false,
          code: "SERVICE_UNAVAILABLE",
          message: "T3 accepted the message. Check the session before sending again.",
        };
      }
      const payload = t3ToolPayload(result) as { status?: string } | undefined;
      return { ok: true, status: typeof payload?.status === "string" ? payload.status : "running" };
    }

    await recordT3ThreadStop(
      { prisma: deps.prisma, events: deps.events },
      {
        botId: binding.botId,
        serverId: binding.serverId,
        toolName: T3_STOP_TOOL,
        dispatch,
        args,
        result,
      },
    );
    return { ok: true, status: "interrupted" };
  }

  return {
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
