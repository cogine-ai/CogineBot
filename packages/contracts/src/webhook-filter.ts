import * as z from "zod";

export const WEBHOOK_CONDITION_LIMIT = 8;

export const WebhookFilterSchema = z
  .strictObject({
    keywords: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(128)
          .regex(/^[^,，\r\n]+$/u),
      )
      .max(WEBHOOK_CONDITION_LIMIT),
    fields: z
      .array(
        z.strictObject({
          path: z
            .string()
            .trim()
            .max(256)
            .regex(/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+){0,7}$/u),
          value: z.string().trim().min(1).max(256),
        }),
      )
      .max(WEBHOOK_CONDITION_LIMIT),
  })
  .refine(({ keywords, fields }) => keywords.length + fields.length > 0);

export type WebhookFilter = z.infer<typeof WebhookFilterSchema>;
