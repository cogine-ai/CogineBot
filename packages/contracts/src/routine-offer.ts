import * as z from "zod";

/** A suggestion carries no activation flag, provider binding or external trigger. */
export const RoutineOfferDraft = z.strictObject({
  name: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(2000),
  frequency: z.enum(["daily", "weekdays", "weekly"]),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
});
export type RoutineOfferDraft = z.infer<typeof RoutineOfferDraft>;

export const RoutineOffer = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("pending"), draft: RoutineOfferDraft }),
  z.strictObject({ status: z.literal("dismissed") }),
  z.strictObject({ status: z.literal("created") }),
]);
export type RoutineOffer = z.infer<typeof RoutineOffer>;
