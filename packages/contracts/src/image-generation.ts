import { z } from "zod";
import { Id } from "./ids.js";

export const IMAGE_GENERATION_MAX_PER_RUN = 4;

export const ImageAspectRatioSchema = z.enum(["1:1", "16:9", "9:16", "4:3", "3:4"]);
export type ImageAspectRatio = z.infer<typeof ImageAspectRatioSchema>;

/** Wire protocol an OpenAI-compatible or custom model uses to generate images. */
export const ImageGenerationProtocolSchema = z.enum(["images-api", "chat-completions"]);
export type ImageGenerationProtocol = z.infer<typeof ImageGenerationProtocolSchema>;

export const ImageReferenceSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("latest_attached"),
  }),
  z.strictObject({
    kind: z.literal("latest_thread_image"),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    artifactId: Id,
  }),
  z.strictObject({
    kind: z.literal("workspace"),
    path: z.string().trim().min(1).max(512),
  }),
]);
export type ImageReferenceSource = z.infer<typeof ImageReferenceSourceSchema>;

export const GenerateImageInputSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(4000),
  references: z.array(ImageReferenceSourceSchema).max(4).optional(),
  aspectRatio: ImageAspectRatioSchema.default("1:1"),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(280).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  attach: z.boolean().default(true),
});
export type GenerateImageInput = z.infer<typeof GenerateImageInputSchema>;

export const ImageModelChoiceSchema = z.strictObject({
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512),
  modelCredentialId: Id,
});
export type ImageModelChoice = z.infer<typeof ImageModelChoiceSchema>;

export const ImageModelOptionSchema = z.strictObject({
  releaseDate: z.iso.date().optional(),
  provider: z.string(),
  providerName: z.string(),
  modelId: z.string(),
  modelLabel: z.string(),
  credentialId: Id,
  connectionLabel: z.string(),
  revision: z.number().int().positive(),
});
export type ImageModelOption = z.infer<typeof ImageModelOptionSchema>;

export const SpaceImageModelSettingsSchema = z.strictObject({
  choice: ImageModelChoiceSchema.nullable(),
  options: z.array(ImageModelOptionSchema),
  unresolved: z.boolean().optional(),
});
export type SpaceImageModelSettings = z.infer<typeof SpaceImageModelSettingsSchema>;

export const SetSpaceImageModelInputSchema = z.strictObject({
  choice: ImageModelChoiceSchema.extend({
    expectedRevision: z.number().int().positive(),
  }).nullable(),
});
export type SetSpaceImageModelInput = z.infer<typeof SetSpaceImageModelInputSchema>;
