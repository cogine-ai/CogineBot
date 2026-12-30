import type { MessageBlock, ReplyPreview } from "@rakazo/contracts";
import { ReplyPreviewSchema } from "@rakazo/contracts";

type ReplyTarget = { id: string; blocks: readonly MessageBlock[] };

function liveSubagent(message?: ReplyTarget | null) {
  const block = message?.blocks[0];
  return block?.kind === "subagent" &&
    block.status === "running" &&
    message?.id === `subagent:${block.agentId}`
    ? block
    : undefined;
}

export function replyableSubagent(message?: ReplyTarget | null) {
  const block = liveSubagent(message);
  return block?.acceptsReplies && !block.stopGroupId ? block : undefined;
}

/** Capture the exact invocation on the live card. Never infer a target from the active chat. */
export function subagentStopTarget(
  message: ReplyTarget & {
    botId?: string;
    threadId?: string;
    runId?: string;
  },
) {
  const block = liveSubagent(message);
  const { botId, threadId, runId } = message;
  if ((!block?.acceptsReplies && !block?.stopGroupId) || !botId || !threadId || !runId) return;
  return {
    botId,
    ...(block.stopGroupId && { groupId: block.stopGroupId }),
    threadId,
    runId,
    agentId: block.agentId,
  };
}

export type SubagentStopTarget = NonNullable<ReturnType<typeof subagentStopTarget>>;

/** Check before mention routing, attachment uploads or starting a routine. */
export function subagentReplyIssue(
  target: ReplyTarget | null | undefined,
  extras: { attachments: number; mentions: number; skill: boolean },
) {
  if (!target?.id.startsWith("subagent:")) return;
  if (!replyableSubagent(target)) return "subagent_unavailable";
  if (extras.attachments || extras.mentions || extras.skill) return "subagent_text_only";
}

type ReplyMetadata = {
  replyToMessageId?: string;
  replyQuote?: string;
  replyPreview?: ReplyPreview | null;
};

/** Updates may omit reply metadata; retain it until an authoritative value arrives. */
export function replyMetadata(
  payload: Record<string, unknown>,
  previous?: ReplyMetadata,
): ReplyMetadata {
  const preview = ReplyPreviewSchema.nullable().safeParse(payload.replyPreview);
  return {
    replyToMessageId:
      typeof payload.replyToMessageId === "string"
        ? payload.replyToMessageId
        : previous?.replyToMessageId,
    replyQuote: typeof payload.replyQuote === "string" ? payload.replyQuote : previous?.replyQuote,
    replyPreview: preview.success ? preview.data : previous?.replyPreview,
  };
}

export function replyLineText(quote?: string, preview?: string, fallback?: string): string {
  return quote ? quote.replace(/\s+/gu, " ") : (preview || fallback || "").split(/\r?\n/u)[0] || "";
}

/** Pick only metadata from validated parent blocks, preferring a photo over a file. */
export function replyAttachment(blocks: readonly MessageBlock[]): ReplyPreview["attachment"] {
  const block =
    blocks.find((block) => block.kind === "image") ?? blocks.find((block) => block.kind === "file");
  if (!block || (block.kind !== "image" && block.kind !== "file")) return undefined;
  return {
    kind: block.kind,
    artifactId: block.artifactId,
    mimeType: block.mimeType,
    name: block.name,
  };
}

export function replyLabel(
  quote: string | null | undefined,
  text: string | undefined,
  attachment: ReplyPreview["attachment"],
  labels: { photo: string; attachment: string },
): string {
  // Older sends persisted the image filename/agent placeholder as a quote.
  const legacyImageQuote =
    attachment?.kind === "image" &&
    !text &&
    (quote === attachment.name || quote === `[image: ${attachment.name}]`);
  return replyLineText(
    legacyImageQuote ? undefined : (quote ?? undefined),
    text,
    attachment?.kind === "image" ? labels.photo : attachment?.name || labels.attachment,
  );
}
