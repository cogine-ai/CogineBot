import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import { cloudAgentPollJob } from "@rakazo/adapter-kit";
import { cloudAgentBlockFromPayload } from "@rakazo/core";
import {
  appendEventInTransaction,
  type CloudAgent,
  createThreadMessageInTransaction,
  type Prisma,
  type PrismaClient,
  type ThreadEvents,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { type CloudAgentConnection, cloudAgentsEnabled } from "./cloud-agent-factory.js";
import {
  cloudAgentLaunchSchema,
  cloudAgentReplySchema,
  codingExecutionLaunchSchema,
  codingExecutionResultSchema,
  codingExecutionTargetsSchema,
} from "./cloud-agent-tools.js";

export interface CloudAgentDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
  cloudAgent: CloudAgentConnection | null | undefined;
}

export function cloudAgentBlock(agent: CloudAgent) {
  return cloudAgentBlockFromPayload({
    ...agent,
    agentId: agent.id,
    // The execution thread contains the detailed evidence and links to its PR.
    ...(agent.executionCriteria.length && { prUrl: null, latestRunId: null }),
  });
}

export function hasObservedFollowupRun(followup: Prisma.JsonValue) {
  return (
    followup !== null &&
    typeof followup === "object" &&
    !Array.isArray(followup) &&
    followup.runObserved === true
  );
}

type CloudAgentRun = { id: string; threadId: string };
type CloudAgentContext = AdapterContext & { botId: string };

export async function executeCodingExecutionTool(
  deps: CloudAgentDeps,
  context: CloudAgentContext,
  run: CloudAgentRun,
  name: string,
  args: Record<string, unknown>,
  autoReviewedEffectId?: string,
) {
  const connection = deps.cloudAgent;
  if (!connection?.coding?.authorize(context)) {
    return { error: "Coding execution is unavailable for this bot." };
  }
  if (name === "execution_targets") {
    const request = codingExecutionTargetsSchema.parse(args);
    return {
      machines: await connection.coding.targets(request.search, context.signal),
    };
  }
  if (name === "execution_result") {
    const { id } = codingExecutionResultSchema.parse(args);
    const result = await deps.prisma.cloudAgent.findFirst({
      where: {
        id,
        providerKey: connection.key,
        spaceId: context.spaceId,
        userId: context.userId,
        botId: context.botId,
        threadId: run.threadId,
      },
      select: { status: true, executionSelection: true, executionSummary: true },
    });
    return result ?? { error: "Unknown coding execution." };
  }
  const request = codingExecutionLaunchSchema.parse(args);
  const agent = await stageCloudAgent(
    deps,
    context,
    run,
    connection.key,
    request,
    autoReviewedEffectId,
  );
  if (agent.nextPollAt) await enqueueCloudAgent(deps, agent.id, agent.nextPollAt);
  return { id: agent.id, status: agent.status };
}

/** The worker owns remote I/O. Serialize intent creation with clearing the thread. */
async function stageCloudAgent(
  deps: CloudAgentDeps,
  context: CloudAgentContext,
  run: CloudAgentRun,
  connectionKey: string,
  request:
    | ReturnType<typeof cloudAgentLaunchSchema.parse>
    | ReturnType<typeof codingExecutionLaunchSchema.parse>,
  autoReviewedEffectId?: string,
) {
  const execution = "execution" in request ? request.execution : undefined;
  const result = await deps.prisma.$transaction(async (tx) => {
    // Serialize with clearThread before creating either the intent or its card.
    await tx.thread.update({
      where: { id: run.threadId, userId: context.userId, spaceId: context.spaceId },
      data: { unread: false },
    });
    const existing = await tx.cloudAgent.findUnique({
      where: { operationKey: context.operationId },
    });
    if (existing) {
      if (
        existing.spaceId !== context.spaceId ||
        existing.userId !== context.userId ||
        existing.botId !== context.botId ||
        existing.threadId !== run.threadId ||
        existing.providerKey !== connectionKey
      ) {
        throw new Error("Cloud agent operation scope changed");
      }
      return { agent: existing };
    }
    const created = await tx.cloudAgent.create({
      data: {
        operationKey: context.operationId,
        providerKey: connectionKey,
        spaceId: context.spaceId,
        userId: context.userId,
        botId: context.botId,
        threadId: run.threadId,
        title: execution?.title ?? request.prompt.split(/\r?\n/, 1)[0]!.slice(0, 80),
        launchRequest: request,
        executionCriteria: execution?.criteria,
        ...(execution && {
          executionSelection: {
            machineId: execution.machineId,
            providerId: execution.providerId,
            modelId: execution.modelId,
            effort: execution.effort ?? null,
            reason: execution.reason,
            baseBranch: execution.baseBranch,
            openPr: request.openPr === true,
          },
        }),
        launchReviewEffectId: autoReviewedEffectId,
      },
    });
    const blocks = [cloudAgentBlock(created)];
    const message = await createThreadMessageInTransaction(tx, {
      threadId: run.threadId,
      botId: context.botId,
      runId: run.id,
      role: "bot",
      blocks,
    });
    const saved = await tx.cloudAgent.update({
      where: { id: created.id },
      data: { messageId: message.id },
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: context.spaceId,
      threadId: run.threadId,
      botId: context.botId,
      runId: run.id,
      type: "thread.message.created",
      payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
    });
    return { agent: saved, seq: event.seq };
  });
  if (result.seq !== undefined)
    await deps.events.notify(run.threadId, result.seq).catch(() => undefined);
  return result.agent;
}

/** Queue an intent only after scope and owner checks. The worker owns remote I/O. */
export async function executeCloudAgentTool(
  deps: CloudAgentDeps,
  context: CloudAgentContext,
  run: CloudAgentRun,
  name: string,
  args: Record<string, unknown>,
  autoReviewedEffectId?: string,
) {
  const connection = deps.cloudAgent;
  if (!connection || connection.coding || !cloudAgentsEnabled(connection, context.spaceId)) {
    return { error: "Cloud agents are not configured for this space." };
  }
  let agent: CloudAgent;
  if (name === "cloud_agent_launch") {
    const request = cloudAgentLaunchSchema.parse(args);
    agent = await stageCloudAgent(
      deps,
      context,
      run,
      connection.key,
      request,
      autoReviewedEffectId,
    );
  } else {
    const owned = await deps.prisma.cloudAgent.findFirst({
      where: {
        id: String(args.id).trim(),
        providerKey: connection.key,
        spaceId: context.spaceId,
        userId: context.userId,
      },
    });
    if (!owned) return { error: "Unknown cloud agent." };
    agent = owned;
    if (name === "cloud_agent_reply") {
      if (
        agent.status === "running" ||
        agent.followup ||
        agent.cancelRequested ||
        !agent.remoteId
      ) {
        return { error: "Wait for the current cloud agent operation to finish." };
      }
      const { id: _id, ...followup } = cloudAgentReplySchema.parse(args);
      const updated = await deps.prisma.cloudAgent.updateMany({
        where: { id: agent.id, version: agent.version },
        data: {
          followup,
          followupReviewEffectId: autoReviewedEffectId ?? null,
          followupReviewGeneration: autoReviewedEffectId ? agent.generation + 1 : null,
          followupDispatching: false,
          branch: null,
          prUrl: null,
          status: "running",
          generation: { increment: 1 },
          version: { increment: 1 },
          nextPollAt: new Date(),
          errorCount: 0,
        },
      });
      if (!updated.count) return { error: "Cloud agent changed; check its status and try again." };
    } else if (name === "cloud_agent_cancel" && agent.nextPollAt && !agent.cancelRequested) {
      const canWithdrawLocally =
        (!agent.remoteId && !agent.launchDispatched) ||
        (agent.followup !== null && !agent.followupDispatching);
      const updated = await deps.prisma.cloudAgent.updateMany({
        where: { id: agent.id, version: agent.version, nextPollAt: { not: null } },
        data: {
          cancelRequested: true,
          cancelReviewEffectId: autoReviewedEffectId ?? null,
          cancelReviewGeneration: autoReviewedEffectId ? agent.generation : null,
          version: { increment: 1 },
          ...(canWithdrawLocally ? { nextPollAt: new Date() } : {}),
        },
      });
      if (!updated.count) return { error: "Cloud agent changed; check its status and try again." };
    }
    agent = await deps.prisma.cloudAgent.findUniqueOrThrow({ where: { id: agent.id } });
  }
  if (agent.nextPollAt) await enqueueCloudAgent(deps, agent.id, agent.nextPollAt);
  const { kind: _kind, agentId, ...snapshot } = cloudAgentBlock(agent);
  return {
    id: agentId,
    ...snapshot,
    ...(agent.cancelRequested ? { cancellationPending: true } : {}),
    ...(agent.followupDispatching ? { followupPending: true } : {}),
    ...(agent.followupDispatching && hasObservedFollowupRun(agent.followup)
      ? { followupSuccessorObserved: true }
      : {}),
  };
}

/** The row is the outbox; queue failure leaves recoverable intent for the reconciler. */
export async function enqueueCloudAgent(
  deps: Pick<CloudAgentDeps, "jobs">,
  agentId: string,
  availableAt?: Date,
) {
  await deps.jobs.enqueue(cloudAgentPollJob({ agentId }, availableAt)).catch(() => {
    getLogger().warn("cloud agent scheduling deferred to reconciliation");
  });
}

export async function reconcileCloudAgents(
  deps: Pick<CloudAgentDeps, "prisma" | "jobs" | "cloudAgent">,
) {
  const connection = deps.cloudAgent;
  if (!connection || !cloudAgentsEnabled(connection, connection.spaceId ?? "")) return;
  const now = new Date();
  const due = await deps.prisma.cloudAgent.findMany({
    where: {
      providerKey: connection.key,
      nextPollAt: { lte: now },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
      ...(connection.spaceId ? { spaceId: connection.spaceId } : {}),
    },
    orderBy: [{ nextPollAt: "asc" }, { id: "asc" }],
    take: 100,
    select: { id: true },
  });
  for (const agent of due) await enqueueCloudAgent(deps, agent.id);
}
