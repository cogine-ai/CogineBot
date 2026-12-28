import {
  NativeDiscordSignalJobSchema,
  NativeNotionSignalJobSchema,
  NativeSlackLifecycleJobSchema,
  NativeSlackSignalJobSchema,
  NativeSourceJobPayloadSchema,
} from "@rakazo/contracts";
import { z } from "zod";
import type {
  BackgroundJob,
  BackgroundJobExecution,
  BackgroundJobHandlers,
  BackgroundJobName,
  BackgroundJobPayloads,
} from "./types.js";

const payloadSchemas = {
  "native.source.poll": NativeSourceJobPayloadSchema,
  "native.notion.signal": NativeNotionSignalJobSchema,
  "native.discord.signal": NativeDiscordSignalJobSchema,
  "native.slack.signal": NativeSlackSignalJobSchema,
  "native.slack.lifecycle": NativeSlackLifecycleJobSchema,
  "run.continue": z.object({
    runId: z.string().min(1),
    quotaWaitRevision: z.number().int().positive().optional(),
  }),
  "routine.wakeup": z.object({
    routineId: z.string().min(1),
    scheduledFor: z.string().datetime({ offset: true }),
  }),
  "routine.retry": z.object({ runId: z.string().min(1) }),
  "computer.update": z.object({ updateId: z.string().min(1) }),
  "computer.sleep": z.object({
    computerId: z.string().min(1),
    activeSince: z.iso.datetime().optional(),
  }),
  "computer.control-expire": z.object({
    computerId: z.string().min(1),
    leaseId: z.string().min(1),
  }),
  "skill.teaching-expire": z.object({ skillId: z.string().min(1) }),
  "history.compact": z.object({ threadId: z.string().min(1) }),
  "messaging.deliver": z.object({ runId: z.string().min(1).optional() }),
  "cloud_agent.poll": z.object({ agentId: z.string().min(1) }),
  "t3.thread.watch": z.object({ bindingId: z.string().min(1) }),
  "holding.wake": z.object({ holdingId: z.string().min(1) }),
  "reminder.check": z.strictObject({ memberId: z.string().min(1), revision: z.string().min(1) }),
  "signal.pool.drain": z.object({
    botId: z.string().min(1),
    spaceId: z.string().min(1),
    userId: z.string().min(1),
  }),
} satisfies { [Name in BackgroundJobName]: z.ZodType<BackgroundJobPayloads[Name]> };

export function parseBackgroundJob(name: string, payload: unknown): BackgroundJob {
  if (!(name in payloadSchemas)) throw new Error(`Unknown background job: ${name}`);
  const typedName = name as BackgroundJobName;
  const parsed = payloadSchemas[typedName].parse(payload);
  return { name: typedName, payload: parsed } as BackgroundJob;
}

export async function dispatchBackgroundJob(
  handlers: BackgroundJobHandlers,
  name: string,
  payload: unknown,
  execution?: BackgroundJobExecution,
): Promise<void> {
  const job = parseBackgroundJob(name, payload);
  const handler = handlers[job.name] as (
    payload: typeof job.payload,
    execution?: BackgroundJobExecution,
  ) => Promise<void>;
  if (execution) await handler(job.payload, execution);
  else await handler(job.payload);
}

export function runJobKey(runId: string): string {
  return `run:${runId}`;
}

export function routineJobKey(routineId: string): string {
  return `routine:${routineId}`;
}

export function computerSleepJobKey(computerId: string): string {
  return `computer.sleep:${computerId}`;
}

export function computerControlExpireJobKey(computerId: string, leaseId?: string): string {
  return leaseId
    ? `computer.control-expire:${computerId}:${leaseId}`
    : `computer.control-expire:${computerId}`;
}

export function skillTeachingExpireJobKey(skillId: string): string {
  return `skill.teaching-expire:${skillId}`;
}

export function runContinueJob(runId: string): BackgroundJob {
  return {
    name: "run.continue",
    payload: { runId },
    replaceKey: runJobKey(runId),
  };
}

export function runQuotaResumeJob(
  runId: string,
  revision: number,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "run.continue",
    payload: { runId, quotaWaitRevision: revision },
    replaceKey: `${runJobKey(runId)}:quota:${revision}`,
    availableAt,
    keepExisting: true,
  };
}

export function routineWakeupJob(routineId: string, scheduledFor: Date): BackgroundJob {
  return {
    name: "routine.wakeup",
    payload: { routineId, scheduledFor: scheduledFor.toISOString() },
    availableAt: scheduledFor,
    replaceKey: routineJobKey(routineId),
  };
}

export function routineRetryJob(runId: string, availableAt: Date): BackgroundJob {
  return {
    name: "routine.retry",
    payload: { runId },
    availableAt,
    replaceKey: `routine.retry:${runId}`,
    keepExisting: true,
  };
}

export function computerSleepJob(
  computerId: string,
  availableAt: Date,
  activeLimit?: { since: Date; limitMs: number },
): BackgroundJob {
  const key = computerSleepJobKey(computerId);
  return {
    name: "computer.sleep",
    payload: {
      computerId,
      ...(activeLimit ? { activeSince: activeLimit.since.toISOString() } : {}),
    },
    availableAt,
    replaceKey: activeLimit
      ? `${key}:limit:${activeLimit.since.getTime()}:${activeLimit.limitMs}`
      : key,
  };
}

export function computerControlExpireJob(
  computerId: string,
  leaseId: string,
  availableAt: Date,
): BackgroundJob {
  return {
    name: "computer.control-expire",
    payload: { computerId, leaseId },
    availableAt,
    replaceKey: computerControlExpireJobKey(computerId, leaseId),
  };
}

export function skillTeachingExpireJob(skillId: string, availableAt: Date): BackgroundJob {
  return {
    name: "skill.teaching-expire",
    payload: { skillId },
    availableAt,
    replaceKey: skillTeachingExpireJobKey(skillId),
  };
}

export function historyCompactJobKey(threadId: string): string {
  return `history.compact:${threadId}`;
}

/**
 * Each attempt runs a summarizer completion that can take up to the summarizer
 * timeout, so the job queue's default attempt count turns one permanently
 * failing thread into hours of paid retries. A few tries ride out transient
 * provider errors without storming.
 */
export const HISTORY_COMPACT_MAX_ATTEMPTS = 4;

export function messagingDeliverJob(runId?: string, availableAt?: Date): BackgroundJob {
  return {
    name: "messaging.deliver",
    payload: runId ? { runId } : {},
    replaceKey: `messaging.deliver:${runId ?? "drain"}`,
    ...(availableAt ? { availableAt } : {}),
  };
}

export function historyCompactJob(threadId: string): BackgroundJob {
  return {
    name: "history.compact",
    payload: { threadId },
    replaceKey: historyCompactJobKey(threadId),
    maxAttempts: HISTORY_COMPACT_MAX_ATTEMPTS,
  };
}

export function cloudAgentPollJobKey(agentId: string): string {
  return `cloud_agent.poll:${agentId}`;
}

export function cloudAgentPollJob(
  payload: BackgroundJobPayloads["cloud_agent.poll"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "cloud_agent.poll",
    payload,
    replaceKey: cloudAgentPollJobKey(payload.agentId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function t3ThreadWatchJobKey(bindingId: string): string {
  return `t3.thread.watch:${bindingId}`;
}

export function t3ThreadWatchJob(
  payload: BackgroundJobPayloads["t3.thread.watch"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "t3.thread.watch",
    payload,
    replaceKey: t3ThreadWatchJobKey(payload.bindingId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function holdingWakeJobKey(holdingId: string): string {
  return `holding:${holdingId}`;
}

export function holdingWakeJob(
  payload: BackgroundJobPayloads["holding.wake"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "holding.wake",
    payload,
    replaceKey: holdingWakeJobKey(payload.holdingId),
    ...(availableAt ? { availableAt } : {}),
  };
}

export function signalPoolDrainJobKey(botId: string): string {
  return `signal.pool.drain:${botId}`;
}

export function signalPoolDrainJob(
  payload: BackgroundJobPayloads["signal.pool.drain"],
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "signal.pool.drain",
    payload,
    replaceKey: signalPoolDrainJobKey(payload.botId),
    ...(availableAt ? { availableAt } : {}),
  };
}
