import type { MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { sanitizeJsonValue, WORK_POOL_NO_WORK } from "@rakazo/core";
import { redactSensitiveText } from "@rakazo/logging/redaction";
import type { Prisma } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import { createThreadMessageInTransaction } from "./messages.js";

export function workPoolDiagnostic(text: string): string {
  return sanitizeJsonValue(redactSensitiveText(text).replaceAll("\0", "\uFFFD")).trim();
}

/** Only provider item URLs may become chat links, with no credentials or arbitrary query. */
export function workPoolItemLink(value: string): string | null {
  const url = URL.parse(value);
  if (url?.origin !== "https://github.com" || url.username || url.password || url.hash) return null;
  if (/^\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/.test(url.pathname) && !url.search) return url.href;
  if (
    /^\/(orgs|users)\/[\w.-]+\/projects\/\d+$/.test(url.pathname) &&
    /^\?pane=issue&itemId=\d+$/.test(url.search)
  )
    return url.href;
  return null;
}

type WorkPoolOutcome = "completed" | "failed" | "cancelled";

/**
 * The caller holds the thread row lock. A dispatch and its T3 deliveries share
 * the dispatch run's message receipt, even if multiple deliveries finish.
 */
export async function writeWorkPoolConclusionInTransaction(
  tx: Prisma.TransactionClient,
  input: { runId: string; threadId: string; spaceId: string; botId: string },
  delivery?: {
    bindingId: string;
    userId: string;
    outcome: WorkPoolOutcome;
    finalText: string | null;
  },
): Promise<number | undefined> {
  const run = await tx.run.findFirst({
    where: {
      id: input.runId,
      threadId: input.threadId,
      spaceId: input.spaceId,
      botId: input.botId,
      ...(delivery && { userId: delivery.userId }),
      trigger: WORK_POOL_TRIGGER,
      origin: WORK_POOL_TRIGGER,
      workPoolItemUrl: { not: null },
      workPoolConclusionMessageId: null,
      status: { in: ["completed", "failed", "cancelled"] },
    },
    select: {
      workPoolItemUrl: true,
      workPoolFinalText: true,
      status: true,
      error: true,
      userId: true,
    },
  });
  if (!run) return;
  const outcome =
    delivery?.outcome ?? (run.status === "completed" && run.error ? "failed" : run.status);
  if (outcome === "completed" || delivery) {
    const outstanding = await tx.t3ThreadBinding.findFirst({
      where: {
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        userId: run.userId,
        workPoolRunId: input.runId,
        watching: true,
        OR: [{ terminalRunId: null }, { wakeKey: { not: null } }],
        ...(delivery && { id: { not: delivery.bindingId } }),
      },
      select: { id: true },
    });
    if (outstanding) return;
  }
  const link = run.workPoolItemUrl && workPoolItemLink(run.workPoolItemUrl);
  const item = link ? `[work item](${link})` : "work item";
  const noWork = (delivery ? delivery.finalText : run.workPoolFinalText) === WORK_POOL_NO_WORK;
  const text =
    outcome === "failed"
      ? `I couldn't finish processing the ${item}.`
      : outcome === "cancelled"
        ? `I stopped processing the ${item}.`
        : noWork
          ? `No action was needed on the ${item}.`
          : `I finished processing the ${item}.`;
  const blocks: MessageBlock[] = [{ kind: "text", text }];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: input.threadId,
    botId: input.botId,
    role: "bot",
    blocks,
    markUnread: true,
  });
  await tx.run.update({
    where: { id: input.runId },
    data: { workPoolConclusionMessageId: message.id },
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    type: "thread.message.created",
    payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
  });
  return event.seq;
}
