import type { UsageCheck } from "@rakazo/contracts";
import { isCallClientNonce } from "./call-nonce.js";

export const USAGE_COMMAND = "/usage";

export function isUsageCommand(input: {
  botId?: string;
  groupId?: string;
  text?: string;
  fromSkill?: boolean;
  clientNonce?: string;
  memberGrant?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  pageContext?: unknown;
  fromPage?: boolean;
  artifactIds?: readonly string[];
  mentions?: readonly unknown[];
  imageEdit?: unknown;
}) {
  return Boolean(
    input.botId &&
      !input.groupId &&
      !input.memberGrant &&
      !input.fromSkill &&
      input.text?.trim() === USAGE_COMMAND &&
      !input.artifactIds?.length &&
      !input.mentions?.length &&
      !input.replyToMessageId &&
      !input.replyQuote &&
      !input.pageContext &&
      !input.fromPage &&
      !input.imageEdit &&
      !isCallClientNonce(input.clientNonce),
  );
}

type RecentActivity = Pick<
  UsageCheck,
  | "recentRuns"
  | "recentFailed"
  | "recentReplies"
  | "recentSlow"
  | "recentTokens"
  | "typicalTokens"
  | "missingTokens"
>;

// Require both a minimum sample and a meaningful share. A single large request
// or a quiet baseline without enough history should not produce a warning.
export function usageAlert(check: RecentActivity): UsageCheck["alert"] {
  if (check.recentFailed >= 3 && check.recentFailed * 2 >= check.recentRuns) return "failures";
  if (
    check.missingTokens === 0 &&
    check.recentRuns >= 3 &&
    check.recentTokens !== null &&
    check.recentTokens >= 50_000 &&
    check.typicalTokens !== null &&
    check.typicalTokens > 0 &&
    check.recentTokens >= check.typicalTokens * 3
  )
    return "tokens";
  if (check.recentSlow >= 3 && check.recentSlow * 2 >= check.recentReplies) return "slow";
  return undefined;
}
