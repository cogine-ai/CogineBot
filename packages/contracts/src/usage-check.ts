import { z } from "zod";

const count = z.number().int().nonnegative();

// A point-in-time summary. No prompts, task names, provider errors or account identifiers.
export const UsageCheck = z.object({
  runs: count,
  failed: count,
  tokens: count.nullable(),
  missingTokens: count,
  routineTokens: count.nullable(),
  queueMs: count.nullable(),
  firstReplyMs: count.nullable(),
  longestMs: count.nullable(),
  recentRuns: count,
  recentFailed: count,
  recentReplies: count,
  recentSlow: count,
  recentTokens: count.nullable(),
  typicalTokens: count.nullable(),
  alert: z.enum(["failures", "slow", "tokens"]).optional(),
  automatic: z.literal(true).optional(),
});
export type UsageCheck = z.infer<typeof UsageCheck>;
