import type { MessageBlock } from "@rakazo/contracts";
import { plainTextFromMarkdown, truncatePlainText } from "./markdown-plain.js";

type SubagentMessage = {
  id: string;
  threadId?: string;
  runId?: string;
  blocks: readonly MessageBlock[];
};

export type SubagentBlock = Extract<MessageBlock, { kind: "subagent" }>;

export function selectSubagent(message: SubagentMessage, block: SubagentBlock) {
  return {
    threadId: message.threadId,
    runId: message.runId,
    messageId: message.id,
    agentId: block.agentId,
  };
}

export type SubagentSelection = ReturnType<typeof selectSubagent>;

/** Only a live card can change id. Saved and legacy cards stay bound to their message. */
export function findSubagent(messages: readonly SubagentMessage[], selected: SubagentSelection) {
  const live = selected.messageId === `subagent:${selected.agentId}`;
  let progress: SubagentBlock | undefined;
  for (const message of messages) {
    if (message.threadId !== selected.threadId || message.runId !== selected.runId) continue;
    const same = message.id === selected.messageId;
    if (!same && (!live || !selected.runId)) continue;
    const block = message.blocks.find(
      (item): item is SubagentBlock =>
        item.kind === "subagent" && item.agentId === selected.agentId,
    );
    if (!block) continue;
    if (!live || block.status !== "running") return block;
    if (same) progress = block;
  }
  return progress;
}

export function subagentPreview(block: SubagentBlock) {
  const source = block.result || block.progress || block.task;
  const [first] = truncatePlainText(source.trimStart(), 600).split(/\r?\n[ \t]*\r?\n/, 1);
  return plainTextFromMarkdown(first ?? "");
}
