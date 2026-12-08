import type { MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { sanitizeJsonValue, WORK_POOL_NO_WORK } from "@rakazo/core";
import { redactSensitiveText } from "@rakazo/logging/redaction";
import type { Prisma, PrismaClient } from "./client.js";
import { appendEventInTransaction } from "./events/stream.js";
import { createThreadMessageInTransaction } from "./messages.js";

export function workPoolDiagnostic(text: string): string {
  return sanitizeJsonValue(redactSensitiveText(text).replaceAll("\0", "\uFFFD")).trim();
}

/** A Stop can win finalization after the model returns. The same attempt may still save its diagnostic. */
export async function recordWorkPoolFinalDiagnostic(
  prisma: PrismaClient,
  run: { id: string; spaceId: string; userId: string; threadId: string; botId: string },
  leaseOwner: string,
  leaseFence: number,
  text: string,
): Promise<void> {
  const safeText = workPoolDiagnostic(text);
  if (!safeText) return;
  const { id, spaceId, userId, threadId, botId } = run;
  await prisma.run.updateMany({
    where: {
      id,
      spaceId,
      userId,
      threadId,
      botId,
      trigger: WORK_POOL_TRIGGER,
      origin: WORK_POOL_TRIGGER,
      leaseOwner,
      leaseFence,
      OR: [{ status: "running" }, { status: "cancelled", error: "cancelled_by_owner" }],
    },
    data: { workPoolFinalText: safeText },
  });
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

export type WorkPoolDeliveryOutcome = "completed" | "failed" | "cancelled" | "unverified";
const DELIVERY_OUTCOMES = ["no_work", "completed", "unverified", "cancelled", "failed"] as const;

function recordedResult(result: string | null, item: string): string {
  switch (result) {
    case "product":
      return `I sent the ${item} for product review.`;
    case "development":
      return `I handed the ${item} off to development.`;
    case "changes_requested":
      return `I returned the ${item} to development for changes.`;
    case "review":
      return `I sent the ${item} for review.`;
    case "testing":
      return `I sent the ${item} for testing.`;
    case "decision":
      return `I marked the ${item} as waiting for your decision.`;
    case "acceptance":
      return `I marked the ${item} as ready for your acceptance.`;
    case "done":
      return `I marked the ${item} as done.`;
    case "commented":
      return `I posted an update on the ${item}.`;
    default:
      return `I ended the run without recording a result on the ${item}.`;
  }
}

const MAX_WORK_POOL_CONCLUSION_CHARS = 1_000;

function botAuthoredWorkPoolSummary(
  text: string | null | undefined,
  link: string | null,
): string | undefined {
  if (!text) return undefined;
  const cleaned = workPoolDiagnostic(text).slice(0, MAX_WORK_POOL_CONCLUSION_CHARS).trim();
  if (!cleaned || cleaned === WORK_POOL_NO_WORK || cleaned === "NO_RESPONSE") return undefined;
  if (link && !cleaned.includes(link)) return `${cleaned}\n${link}`;
  return cleaned;
}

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
    outcome: WorkPoolDeliveryOutcome;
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
    },
    select: {
      workPoolItemUrl: true,
      workPoolCard: true,
      workPoolFinalText: true,
      workPoolResult: true,
      workPoolDeliveryOutcome: true,
      status: true,
      error: true,
      userId: true,
    },
  });
  if (!run) return;
  const link = run.workPoolItemUrl && workPoolItemLink(run.workPoolItemUrl);
  const delivered =
    delivery?.outcome === "completed" && delivery.finalText === WORK_POOL_NO_WORK
      ? "no_work"
      : delivery?.outcome;
  // Record settlement before checking for siblings. Later deliveries can clear their own
  // wake state in any order, including while the dispatch's original run is still active.
  const deliveryOutcome = DELIVERY_OUTCOMES.findLast(
    (candidate) => candidate === delivered || candidate === run.workPoolDeliveryOutcome,
  );
  if (deliveryOutcome && deliveryOutcome !== run.workPoolDeliveryOutcome) {
    await tx.run.update({
      where: { id: input.runId },
      data: { workPoolDeliveryOutcome: deliveryOutcome },
    });
  }
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") return;
  if (run.status === "completed" && !run.error) {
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
  const item = link ? `[work item](${link})` : "work item";
  const outcome =
    run.status === "completed"
      ? run.error
        ? "failed"
        : (deliveryOutcome ??
          (run.workPoolFinalText === WORK_POOL_NO_WORK ? "no_work" : "completed"))
      : run.status;
  if (run.workPoolCard && (outcome === "completed" || outcome === "no_work")) return;
  const botSummary =
    outcome === "completed"
      ? botAuthoredWorkPoolSummary(delivery?.finalText ?? run.workPoolFinalText, link || null)
      : undefined;
  const text =
    outcome === "failed"
      ? `I couldn't finish processing the ${item}.`
      : outcome === "cancelled"
        ? `I stopped processing the ${item}.`
        : outcome === "unverified"
          ? `I couldn't verify the executor result for the ${item}.`
          : outcome === "no_work" && !run.workPoolResult
            ? `No action was needed on the ${item}.`
            : (botSummary ?? recordedResult(run.workPoolResult, item));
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
