import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { t3WakeBindingId } from "./t3-thread-wake.js";

type OwnerMessage = { id: string; text: string };
type Scope = { userId: string; spaceId: string };

export async function loadTaskOwnerMessages(
  db: Pick<Prisma.TransactionClient, "message" | "event">,
  scope: Scope,
  ids: readonly (string | null | undefined)[],
): Promise<OwnerMessage[]> {
  const candidates = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!candidates.length) return [];
  const answers = candidates.filter((id) => id.startsWith("answer:")).map((id) => id.slice(7));
  const messageIds = candidates.filter((id) => !id.startsWith("answer:"));
  const [rows, decisionEvents] = await Promise.all([
    messageIds.length
      ? db.message.findMany({
          where: {
            id: { in: messageIds },
            role: "user",
            authorUserId: scope.userId,
            thread: { spaceId: scope.spaceId, userId: scope.userId },
          },
          select: { id: true, blocks: true, createdAt: true, seq: true },
        })
      : [],
    answers.length
      ? db.event.findMany({
          where: {
            id: { in: answers },
            spaceId: scope.spaceId,
            thread: { userId: scope.userId },
            type: "thread.message.updated",
            payload: { path: ["taskOwnerAnswerUserId"], equals: scope.userId },
          },
          select: { id: true, payload: true, createdAt: true, seq: true },
        })
      : [],
  ]);
  return [
    ...rows
      .filter(({ id }) => messageIds.includes(id))
      .map(({ id, blocks, createdAt, seq }) => ({
        id,
        createdAt,
        seq,
        text: (Array.isArray(blocks) ? (blocks as MessageBlock[]) : [])
          .filter((block) => block.kind === "text")
          .map((block) => block.text)
          .join("\n"),
      })),
    ...decisionEvents.flatMap(({ id, payload, createdAt, seq }) => {
      const text = (payload as { taskOwnerAnswer?: unknown } | null)?.taskOwnerAnswer;
      return typeof text === "string" ? [{ id: `answer:${id}`, text, createdAt, seq }] : [];
    }),
  ].sort(
    (a, b) =>
      (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
      a.seq - b.seq ||
      a.id.localeCompare(b.id),
  );
}

export function taskOwnerMessageContext(messages: readonly OwnerMessage[]): string | undefined {
  const lines = messages.filter(({ text }) => text.trim()).map(({ text }) => JSON.stringify(text));
  if (!lines.length) return undefined;
  return [
    "Verified owner messages and decisions linked to this task, oldest first.",
    ...lines,
  ].join("\n");
}

export function runHasTaskContext(
  run: {
    trigger: string;
    holdingId?: string | null;
    clientNonce?: string | null;
    ownerMessageIds?: readonly string[];
  },
  bindingId?: string,
) {
  return Boolean(
    bindingId ||
      run.holdingId ||
      run.trigger === "bot_message" ||
      run.trigger === "holding" ||
      (run.trigger === "cloud_agent" &&
        (t3WakeBindingId(run.clientNonce) || run.ownerMessageIds?.length)),
  );
}

export async function ownerWaitingTaskLines(
  db: Pick<Prisma.TransactionClient, "run">,
  scope: Scope & { botId: string; threadId: string },
  currentRunId: string,
) {
  const waits = await db.run.findMany({
    where: {
      spaceId: scope.spaceId,
      userId: scope.userId,
      threadId: scope.threadId,
      botId: scope.botId,
      id: { not: currentRunId },
      holdingId: null,
      status: { in: ["waiting_input", "waiting_takeover", "waiting_limit"] },
      OR: [{ clientNonce: null }, { clientNonce: { not: { startsWith: "t3-wake:" } } }],
    },
    select: {
      status: true,
      sourceMessage: { select: { blocks: true } },
      task: { select: { prompt: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  return waits.map((wait) => {
    const blocks = Array.isArray(wait.sourceMessage?.blocks)
      ? (wait.sourceMessage.blocks as MessageBlock[])
      : [];
    const source = blocks.find(
      (block) => block.kind === "text" || block.kind === "bot_message_received",
    );
    const title = (source?.text ?? wait.task.prompt).replace(/\s+/g, " ").trim().slice(0, 100);
    const status =
      wait.status === "waiting_limit" ? "waiting on a model limit" : "waiting for owner";
    return `${JSON.stringify(title || "Untitled")} · ${status}`;
  });
}
