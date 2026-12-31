import * as z from "zod";
import { Id, IsoDate, RunStatus } from "./ids.js";

export const runAttemptModelSchema = z.object({
  leaseFence: z.number().int().nonnegative(),
  provider: z.string().min(1),
  modelId: z.string().min(1),
  modelCredentialId: z.string().nullable(),
});

export const WORK_POOL_TRIGGER = "work_pool";
export const WORK_POOL_ASSIGNMENT_TRIGGER = "work_pool_assignment";
export const HOLDING_TRIGGER = "holding";
export const SIGNAL_POOL_TRIGGER = "signal_pool";

export const RUN_TRIGGERS = [
  "user",
  "routine",
  "resume",
  "follow_up",
  "reaction",
  "call_end",
  "spawn",
  "skill",
  "bot_message",
  "webhook",
  "messaging",
  "cloud_agent",
  "created",
  "tickets",
  WORK_POOL_TRIGGER,
  WORK_POOL_ASSIGNMENT_TRIGGER,
  HOLDING_TRIGGER,
  SIGNAL_POOL_TRIGGER,
] as const;
export const RunTriggerSchema = z.enum(RUN_TRIGGERS);
export type RunTrigger = z.infer<typeof RunTriggerSchema>;

const tokenCount = z.number().int().nonnegative().nullable();

export const RoutineRunSchema = z.object({
  usage: z
    .array(
      z.object({
        provider: z.string(),
        model: z.string(),
        inputTokens: tokenCount,
        cacheReadTokens: tokenCount,
        outputTokens: tokenCount,
      }),
    )
    .optional(),
  id: Id,
  botId: Id,
  groupId: Id.nullable(),
  status: RunStatus,
  error: z.string().nullable(),
  createdAt: IsoDate,
  startedAt: IsoDate.nullable(),
  completedAt: IsoDate.nullable(),
  messageId: Id.nullable(),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

export const RoutineRunCursorSchema = z.object({ id: Id, createdAt: IsoDate });
export type RoutineRunCursor = z.infer<typeof RoutineRunCursorSchema>;
export const RoutineHistorySchema = z.object({
  runs: z.array(RoutineRunSchema),
  nextCursor: RoutineRunCursorSchema.nullable(),
});
export type RoutineHistory = z.infer<typeof RoutineHistorySchema>;

export const RunActivityRowSchema = z.object({
  runId: Id,
  botId: Id,
  botName: z.string(),
  groupId: Id.nullable(),
  groupName: z.string().nullable(),
  threadId: Id,
  status: RunStatus,
  trigger: RunTriggerSchema,
  notificationsEnabled: z.boolean(),
  promptSnippet: z.string(),
  updatedAt: z.string(),
});
export type RunActivityRow = z.infer<typeof RunActivityRowSchema>;

export const RunsListOutputSchema = z.object({
  runs: z.array(RunActivityRowSchema),
});
export type RunsListOutput = z.infer<typeof RunsListOutputSchema>;
