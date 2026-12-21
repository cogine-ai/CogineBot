import type { ThreadMessage } from "@rakazo/contracts";
import { isPeerReceiptBlocks } from "@rakazo/core";

const MAX_GROUP_GAP_MS = 5 * 60_000;

export function continuesSingleBotGroup(
  previous: ThreadMessage | undefined,
  message: ThreadMessage | undefined,
  botId: string | undefined,
  separators?: ReadonlySet<string>,
): boolean {
  if (
    !previous ||
    !message ||
    (message.role !== "user" && message.role !== "bot") ||
    previous.role !== message.role ||
    previous.teammate !== message.teammate ||
    separators?.has(message.id) ||
    isPeerReceiptBlocks(previous.blocks) ||
    isPeerReceiptBlocks(message.blocks)
  ) {
    return false;
  }
  if (message.role === "bot") {
    const speaker = message.botId ?? botId;
    if (!speaker || (previous.botId ?? botId) !== speaker) return false;
  }
  const gap = Date.parse(message.createdAt) - Date.parse(previous.createdAt);
  return gap >= 0 && gap <= MAX_GROUP_GAP_MS;
}

export const singleBotCardClass = "rounded-[18px] border border-sidebar-border bg-card";
