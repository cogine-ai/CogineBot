import { type WebhookFilter, WebhookFilterSchema } from "@rakazo/contracts";

export type WebhookFilterDraft = { keywords: string; fields: WebhookFilter["fields"] };

export function webhookFilterDraft(value?: WebhookFilter | null): WebhookFilterDraft | null {
  return value
    ? { keywords: value.keywords.join(", "), fields: value.fields.map((field) => ({ ...field })) }
    : null;
}

// Omit unchanged conditions so unrelated edits cannot overwrite a newer selection.
export function webhookFilterChange(
  draft: WebhookFilterDraft | null | undefined,
  saved?: WebhookFilter | null,
) {
  const parsed = WebhookFilterSchema.nullable().safeParse(
    draft
      ? {
          keywords: draft.keywords
            .split(/[,，\r\n]/u)
            .map((word) => word.trim())
            .filter(Boolean),
          fields: draft.fields,
        }
      : null,
  );
  if (!parsed.success) return parsed;
  const unchanged = JSON.stringify(parsed.data) === JSON.stringify(saved ?? null);
  return { success: true as const, data: unchanged ? undefined : parsed.data };
}
