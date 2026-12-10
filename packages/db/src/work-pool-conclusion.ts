import type { MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import type { WorkPoolReference } from "@rakazo/core";
import {
  githubWorkReference,
  sanitizeJsonValue,
  WORK_POOL_NO_WORK,
  workPoolDetailsLinks,
  workPoolOwnerText,
  workPoolOwnerTitle,
  workPoolReferenceId,
} from "@rakazo/core";
import { markdownLinks } from "@rakazo/core/markdown-links";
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
      workPoolOwnerReferences: true,
      workPoolFinalText: true,
      workPoolDeliveryOutcome: true,
      workPoolDeliveryText: true,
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
  const incomingReport =
    delivered === deliveryOutcome && (delivered === "completed" || delivered === "unverified")
      ? botAuthoredWorkPoolSummary(delivery?.finalText, null)
      : undefined;
  const outcomeChanged = (deliveryOutcome ?? null) !== run.workPoolDeliveryOutcome;
  const deliveryText = incomingReport ?? (outcomeChanged ? null : run.workPoolDeliveryText);
  if (deliveryOutcome && (outcomeChanged || deliveryText !== run.workPoolDeliveryText)) {
    await tx.run.update({
      where: { id: input.runId },
      data: { workPoolDeliveryOutcome: deliveryOutcome, workPoolDeliveryText: deliveryText },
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
  const outcome =
    run.status === "completed"
      ? run.error
        ? "failed"
        : (deliveryOutcome ??
          (run.workPoolFinalText === WORK_POOL_NO_WORK ? "no_work" : "completed"))
      : run.status;
  const botSummary =
    outcome === "completed"
      ? botAuthoredWorkPoolSummary(
          deliveryText ?? delivery?.finalText ?? run.workPoolFinalText,
          link || null,
        )
      : outcome === "unverified"
        ? botAuthoredWorkPoolSummary(deliveryText, link || null)
        : undefined;
  // Diagnostics and T3 delivery reports stay intact. Only the owner's projection uses copy rules.
  const references = (run.workPoolOwnerReferences ?? []) as WorkPoolReference[];
  const root = link ? githubWorkReference(link) : undefined;
  const named =
    root && references.find((item) => workPoolReferenceId(item) === workPoolReferenceId(root));
  const subject = workPoolOwnerTitle(named) ?? "Work item";
  const statusNotice =
    outcome === "failed"
      ? `${subject} could not finish.`
      : outcome === "cancelled"
        ? `${subject} was cancelled.`
        : undefined;
  if (!botSummary && !statusNotice) return;
  const copy = botSummary ? workPoolOwnerText(botSummary, references, root?.repository) : undefined;
  const body =
    copy?.text || statusNotice || workPoolOwnerTitle(named) || "See the work item for details.";
  const urls = new Set(copy?.links);
  if (link && ![...markdownLinks(body)].includes(link)) urls.add(link);
  const text = [body, workPoolDetailsLinks(urls)].filter(Boolean).join("\n\n");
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
