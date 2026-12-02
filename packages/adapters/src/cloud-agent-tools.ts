import { cloudAgentHttpsUrl } from "@rakazo/core";
import { z } from "zod";

const image = z.union([
  z
    .object({
      url: z
        .string()
        .url()
        .refine((value) => {
          const url = new URL(value);
          return url.protocol === "https:" && !url.username && !url.password;
        }),
    })
    .strict(),
  z
    .object({
      data: z.string().min(1).max(20_000_000),
      mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
    })
    .strict(),
]);
export const cloudAgentPromptSchema = z
  .object({
    prompt: z.string().trim().min(1).max(100_000),
    images: z.array(image).max(5).optional(),
  })
  .strict();
export const cloudAgentLaunchSchema = cloudAgentPromptSchema.extend({
  repository: z
    .string()
    .url()
    .refine((value) => Boolean(cloudAgentHttpsUrl(value)))
    .optional(),
  openPr: z.boolean().optional(),
});
const selectionId = z.string().trim().min(1).max(160);
const oneLine = z.string().trim().min(1).max(240);

const executionRequest = z.strictObject({
  machineId: selectionId,
  projectId: selectionId,
  title: oneLine,
  providerId: selectionId,
  modelId: selectionId,
  effort: selectionId.optional(),
  reason: oneLine,
  criteria: z.array(oneLine).min(1).max(8),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
    .refine((branch) => !branch.includes("..") && !branch.endsWith(".lock")),
});

export const codingExecutionLaunchSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(24_000),
  openPr: z.boolean().optional(),
  execution: executionRequest,
});
export const codingExecutionTargetsSchema = z.strictObject({
  search: z.string().trim().min(1).max(120).optional(),
});
export const codingExecutionResultSchema = z.strictObject({ id: selectionId });
export function validCodingExecutionArgs(name: string, args: unknown) {
  if (name === "execution_launch") return codingExecutionLaunchSchema.safeParse(args).success;
  if (name === "execution_targets") return codingExecutionTargetsSchema.safeParse(args).success;
  return codingExecutionResultSchema.safeParse(args).success;
}

const idSchema = z.object({ id: z.string().trim().min(1) }).strict();
export const cloudAgentReplySchema = cloudAgentPromptSchema.extend({
  id: z.string().trim().min(1),
});

/** Validate before effect logging: raw environment values must never enter durable tool args. */
export function validCloudAgentArgs(name: string, args: unknown): boolean {
  const schema =
    name === "cloud_agent_launch"
      ? cloudAgentLaunchSchema
      : name === "cloud_agent_reply"
        ? cloudAgentReplySchema
        : idSchema;
  return schema.safeParse(args).success;
}
