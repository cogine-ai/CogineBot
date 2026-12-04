import { z } from "zod";

const identifier = z
  .string()
  .max(512)
  .regex(/^[\w-]+$/);

export const T3SessionRefSchema = z.object({
  environmentId: identifier,
  threadId: identifier,
});
export type T3SessionRef = z.infer<typeof T3SessionRefSchema>;

export function parseT3SessionLink(href: string): T3SessionRef | undefined {
  const match = /^https:\/\/app\.t3\.codes\/threads\/([\w-]+)\/([\w-]+)\/?$/.exec(href);
  if (!match) return undefined;
  const result = T3SessionRefSchema.safeParse({ environmentId: match[1], threadId: match[2] });
  return result.success ? result.data : undefined;
}

export function t3SessionLink({ environmentId, threadId }: T3SessionRef): string {
  return `https://app.t3.codes/threads/${environmentId}/${threadId}`;
}

export const T3SessionInputSchema = T3SessionRefSchema.extend({
  afterPosition: z.number().int().min(-1),
});
export type T3SessionInput = z.infer<typeof T3SessionInputSchema>;

export const T3SessionPageSchema = z.object({
  title: z.string(),
  status: z.enum(["running", "blocked", "completed", "failed"]),
  botName: z.string(),
  startedAt: z.iso.datetime(),
  nextPosition: z.number().int().nonnegative().nullable(),
  messages: z.array(
    z.object({
      position: z.number().int().nonnegative(),
      role: z.enum(["bot", "executor"]),
      text: z.string(),
    }),
  ),
});
export type T3SessionPage = z.infer<typeof T3SessionPageSchema>;
