import { z } from "zod";
import { Id } from "./ids.js";

export const PrivateReminders = z.object({
  revision: Id,
  primary: z.boolean(),
  replacesReminders: z.boolean(),
  enabled: z.boolean(),
  sources: z.array(
    z.object({
      key: Id,
      kind: z.enum(["mail", "calendar"]),
      name: z.string(),
      selected: z.boolean(),
    }),
  ),
});
export type PrivateReminders = z.infer<typeof PrivateReminders>;

export const PrivateReminderChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("primary"), value: z.boolean() }),
  z.strictObject({ kind: z.literal("enabled"), value: z.boolean(), locale: z.string().max(24) }),
  z.strictObject({ kind: z.literal("source"), key: Id, value: z.boolean() }),
]);
export type PrivateReminderChange = z.infer<typeof PrivateReminderChange>;
