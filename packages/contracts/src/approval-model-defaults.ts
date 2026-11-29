import { z } from "zod";
import { BotSettingsRevisionSchema } from "./bot-settings.js";
import {
  ApprovalModelSettingsSchema,
  ApprovalThinkingLevelSchema,
  MAX_MODEL_BACKUPS,
} from "./domain.js";
import { Id } from "./ids.js";

export const ApprovalModelPreferenceSchema = z.strictObject({
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512),
  thinkingLevel: ApprovalThinkingLevelSchema.nullable().optional(),
});
export type ApprovalModelPreference = z.infer<typeof ApprovalModelPreferenceSchema>;

export const ApprovalModelDefaultSchema = z
  .strictObject({
    model: ApprovalModelPreferenceSchema.nullable(),
    backups: ApprovalModelPreferenceSchema.array().max(MAX_MODEL_BACKUPS),
  })
  .refine(({ model, backups }) => {
    const choices = model ? [model, ...backups] : backups;
    return (
      new Set(choices.map(({ provider, modelId }) => JSON.stringify([provider, modelId]))).size ===
      choices.length
    );
  }, "Choose each approval model once.");

const receipt = z.object({
  clientNonce: z.string().min(1).max(128),
  requestHash: z.string(),
});

const accountVersion = z.object({
  value: ApprovalModelDefaultSchema,
  revision: BotSettingsRevisionSchema,
});
export const AccountApprovalModelHistory = accountVersion.extend({ receipt }).array();
export const SpaceApprovalModelScopeHistory = z
  .object({
    enabled: z.boolean(),
    revision: BotSettingsRevisionSchema,
    receipt,
    previous: ApprovalModelSettingsSchema.optional(),
  })
  .array();

export const ApprovalModelDefaultsSchema = z.object({
  account: accountVersion,
  space: ApprovalModelSettingsSchema.extend({
    overridesAccount: z.boolean(),
    requiresExplicitOverride: z.boolean().optional(),
  }),
  effective: ApprovalModelSettingsSchema.extend({
    source: z.enum(["space", "account", "system"]),
    missing: z.array(
      z.object({
        choice: ApprovalModelPreferenceSchema,
        position: z.number().int().nonnegative(),
        reason: z.enum(["missing", "ambiguous", "unavailable"]),
      }),
    ),
    unsupportedThinking: z.array(z.number().int().nonnegative()),
    version: z.string(),
  }),
  choices: ApprovalModelPreferenceSchema.pick({ provider: true, modelId: true })
    .extend({ thinkingLevels: z.array(ApprovalThinkingLevelSchema) })
    .array(),
  followingSpaces: z.array(z.object({ id: Id, name: z.string() })),
});
export type ApprovalModelDefaults = z.infer<typeof ApprovalModelDefaultsSchema>;

const write = {
  expectedRevision: BotSettingsRevisionSchema,
  clientNonce: receipt.shape.clientNonce,
};
export const UpdateApprovalModelDefaultsInputSchema = z.discriminatedUnion("scope", [
  z.strictObject({
    ...write,
    scope: z.literal("account"),
    value: ApprovalModelDefaultSchema,
    followingSpaceIds: z.array(Id),
  }),
  z.strictObject({
    ...write,
    scope: z.literal("space"),
    enabled: z.boolean(),
    expectedAccountRevision: BotSettingsRevisionSchema,
    expectedEffectiveVersion: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
]);
export type UpdateApprovalModelDefaultsInput = z.infer<
  typeof UpdateApprovalModelDefaultsInputSchema
>;

export const UpdateApprovalModelDefaultsResultSchema = z.object({
  status: z.enum(["updated", "conflict", "unavailable"]),
  settings: ApprovalModelDefaultsSchema,
});
export type UpdateApprovalModelDefaultsResult = z.infer<
  typeof UpdateApprovalModelDefaultsResultSchema
>;
