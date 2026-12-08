import { z } from "zod";

export const T3SessionRefSchema = z.object({
  environmentId: z
    .string()
    .max(512)
    .regex(/^[\w-]+$/),
  threadId: z
    .string()
    .max(512)
    .regex(/^(?:mcp:(?:launch:)?)?[\w-]+$/),
});
export type T3SessionRef = z.infer<typeof T3SessionRefSchema>;

export function parseT3SessionLink(href: string): T3SessionRef | undefined {
  const match = /^https:\/\/app\.t3\.codes\/threads\/([\w-]+)\/([^/?#]+)\/?$/.exec(href);
  const [, environmentId, encodedThreadId] = match ?? [];
  if (!encodedThreadId) return undefined;
  let threadId: string;
  try {
    threadId = decodeURIComponent(encodedThreadId);
  } catch {
    return undefined;
  }
  const result = T3SessionRefSchema.safeParse({ environmentId, threadId });
  return result.success ? result.data : undefined;
}

export function t3SessionLink({ environmentId, threadId }: T3SessionRef): string {
  return `https://app.t3.codes/threads/${environmentId}/${encodeURIComponent(threadId)}`;
}

export const T3SessionInputSchema = T3SessionRefSchema.extend({
  afterPosition: z.number().int().min(-1),
  item: z
    .object({
      id: z.string().min(1).max(512),
      position: z.number().int().nonnegative(),
      offset: z.number().int().positive(),
    })
    .optional(),
});
export type T3SessionInput = z.infer<typeof T3SessionInputSchema>;

const T3SessionEntrySchema = z.object({
  position: z.number().int().nonnegative(),
  kind: z.enum([
    "bot",
    "executor",
    "command",
    "file",
    "reasoning",
    "plan",
    "todo",
    "search",
    "error",
    "event",
  ]),
  title: z.string().nullable(),
  text: z.string(),
  active: z.boolean(),
  failed: z.boolean(),
  updatedAt: z.string().nullable(),
  more: z.object({ id: z.string(), offset: z.number().int().positive() }).nullable(),
});
export type T3SessionEntry = z.infer<typeof T3SessionEntrySchema>;

export const T3SessionStatusSchema = z.enum(["running", "blocked", "completed", "failed"]);

export const BotT3SessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: T3SessionStatusSchema,
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  session: T3SessionRefSchema.nullable(),
});
export type BotT3Session = z.infer<typeof BotT3SessionSchema>;

export const T3SessionPageSchema = z.object({
  title: z.string(),
  status: T3SessionStatusSchema,
  botName: z.string(),
  startedAt: z.iso.datetime(),
  nextPosition: z.number().int().nonnegative().nullable(),
  entries: z.array(T3SessionEntrySchema),
});
export type T3SessionPage = z.infer<typeof T3SessionPageSchema>;
