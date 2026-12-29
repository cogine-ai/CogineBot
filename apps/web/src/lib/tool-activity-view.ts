import type { MessageBlock } from "@rakazo/contracts";
import { isToolActivityBlock, shouldRenderToolCard } from "@rakazo/core";

export { formatToolActivityDuration, shouldRenderToolCard, toolStepCount } from "@rakazo/core";

/** Blocks that survive into a message render: everything except hidden tool activity. */
export function renderableMessageBlocks(
  blocks: readonly MessageBlock[],
  showToolActivity: boolean,
): MessageBlock[] {
  return blocks.filter(
    (block) => !isToolActivityBlock(block) || shouldRenderToolCard(block, showToolActivity),
  );
}

/**
 * True when a bot message's only visible blocks are tool cards, such as a live run that
 * has called tools but not written anything yet. Such a message renders as slim lines
 * between messages instead of inside a chat bubble.
 */
export function isToolOnlyNarration(
  blocks: readonly MessageBlock[],
  showToolActivity: boolean,
): boolean {
  const visible = renderableMessageBlocks(blocks, showToolActivity);
  return visible.length > 0 && visible.every((block) => block.kind === "steps");
}

/** True when a message still has at least one block to show under the preference. */
export function messageHasVisibleBlocks(
  blocks: readonly MessageBlock[],
  showToolActivity: boolean,
): boolean {
  return blocks.some(
    (block) => !isToolActivityBlock(block) || shouldRenderToolCard(block, showToolActivity),
  );
}
