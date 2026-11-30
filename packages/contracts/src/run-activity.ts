import * as z from "zod";
import { Id } from "./ids.js";

export const RunActivityKind = z.enum([
  "model",
  "thinking",
  "shell",
  "read_file",
  "write_file",
  "list_files",
  "file",
  "subagent",
  "history",
  "web_search",
  "browser",
  "computer",
  "tool",
]);
export type RunActivityKind = z.infer<typeof RunActivityKind>;

const activityStep = z.object({
  stepId: z.number().int().positive(),
  kind: RunActivityKind,
  object: z
    .string()
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .optional(),
});

export const RunActivityEventSchema = z.discriminatedUnion("phase", [
  activityStep.strict().extend({ attempt: z.number().int().positive(), phase: z.literal("start") }),
  z.strictObject({
    attempt: z.number().int().positive(),
    phase: z.literal("end"),
    stepId: activityStep.shape.stepId,
  }),
]);
export type RunActivityEvent = z.infer<typeof RunActivityEventSchema>;
export type RunActivityStart = Extract<RunActivityEvent, { phase: "start" }>;

export const RunActivitySchema = z.object({
  runId: Id,
  attempt: z.number().int().nonnegative(),
  steps: z.array(activityStep.extend({ seq: z.number().int().nonnegative() })),
  lastStartedStepId: z.number().int().positive().optional(),
  lastStartedSeq: z.number().int().nonnegative().optional(),
  lastReplySeq: z.number().int().nonnegative().optional(),
});
export type RunActivity = z.infer<typeof RunActivitySchema>;
