import { z } from "zod";

// Short, plain-text messages only. Preserve whitespace, including paragraph breaks.
export const OUTGOING_DRAFT_LIMIT = 4_000;
export const OutgoingBody = z
  .string()
  .min(1)
  .max(OUTGOING_DRAFT_LIMIT)
  .refine(
    (text) =>
      Boolean(text.trim()) &&
      !/[\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(text.replace(/[\r\n\t]/g, "")),
  );
const label = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}]+$/u);
const revision = z.string().regex(/^[a-f0-9]{64}$/);

export const OutgoingDraft = z.strictObject({
  revision,
  account: label,
  to: label,
  subject: label.optional(),
  body: OutgoingBody,
});
export type OutgoingDraft = z.infer<typeof OutgoingDraft>;

// Like choice answers, this travels through threads.answer. No address, route or field name
// is accepted from the client.
const DraftAnswer = z.strictObject({ draftRevision: revision, body: OutgoingBody });

export function outgoingDraftAnswer(draft: OutgoingDraft, body: string): string {
  return JSON.stringify({ draftRevision: draft.revision, body });
}

export function readOutgoingDraftAnswer(draft: OutgoingDraft, answer: string): string | undefined {
  try {
    const parsed = DraftAnswer.safeParse(JSON.parse(answer));
    if (parsed.success && parsed.data.draftRevision === draft.revision) return parsed.data.body;
  } catch {
    return undefined;
  }
}
