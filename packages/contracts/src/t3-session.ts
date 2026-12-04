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
