import type { MessageBlock } from "@rakazo/contracts";
import { pageReplyOwnerText } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { findPendingAsk } from "@rakazo/db";
import { CURRENT_WORK_LIMIT_NOTE, CURRENT_WORK_LIST_LIMIT } from "./continuation-context.js";
import { t3WakeBindingId } from "./t3-thread-wake.js";

type OwnerMessage = { id: string; text: string };
type Scope = { userId: string; spaceId: string };

export async function loadTaskOwnerMessages(
  db: Pick<Prisma.TransactionClient, "message" | "event">,
  scope: Scope,
  ids: readonly (string | null | undefined)[],
): Promise<OwnerMessage[]> {
  const messageIds = new Set<string>();
  const answers = new Set<string>();
  for (const id of ids) {
    if (!id) continue;
    if (id.startsWith("answer:")) answers.add(id.slice(7));
    else messageIds.add(id);
  }
  if (!messageIds.size && !answers.size) return [];
  const [rows, decisionEvents] = await Promise.all([
    messageIds.size
      ? db.message.findMany({
          where: {
            id: { in: [...messageIds] },
            role: "user",
            authorUserId: scope.userId,
            thread: { spaceId: scope.spaceId, userId: scope.userId },
          },
          select: { id: true, blocks: true, createdAt: true, seq: true },
        })
      : [],
    answers.size
      ? db.event.findMany({
          where: {
            id: { in: [...answers] },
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
      .filter(({ id }) => messageIds.has(id))
      .map(({ id, blocks, createdAt, seq }) => ({
        id,
        createdAt,
        seq,
        text: (Array.isArray(blocks) ? (blocks as MessageBlock[]) : [])
          .filter((block) => block.kind === "text")
          .map((block) => pageReplyOwnerText(block.text, block.pageContext))
          .join("\n"),
      })),
    ...decisionEvents.flatMap(({ id, payload, createdAt, seq }) => {
      const decision = payload as {
        taskOwnerAnswer?: unknown;
        taskOwnerQuestion?: unknown;
        taskOwnerBatchDecisions?: unknown;
      } | null;
      const answer = decision?.taskOwnerAnswer;
      const question = decision?.taskOwnerQuestion;
      return typeof answer === "string"
        ? [
            {
              id: `answer:${id}`,
              text: Array.isArray(decision?.taskOwnerBatchDecisions)
                ? `Bot questions and owner answers: ${JSON.stringify(decision.taskOwnerBatchDecisions)}`
                : typeof question === "string"
                  ? `Bot question: ${JSON.stringify(question)}\nOwner answer: ${JSON.stringify(answer)}`
                  : answer,
              createdAt,
              seq,
            },
          ]
        : [];
    }),
  ].sort(
    (a, b) =>
      (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
      a.seq - b.seq ||
      a.id.localeCompare(b.id),
  );
}

export function missingOwnerMessageIds(
  ids: readonly string[],
  existing: readonly string[] | undefined,
): string[] {
  const known = new Set(existing);
  return ids.filter((id) => !known.has(id));
}

export function taskOwnerMessageContext(messages: readonly OwnerMessage[]): string | undefined {
  const lines = messages
    .filter(({ text }) => text.trim())
    .map(({ id, text }) => JSON.stringify({ id, text }));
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
        (t3WakeBindingId(run.clientNonce) ||
          run.clientNonce?.startsWith("cloud-agent-wake-run:") ||
          run.ownerMessageIds?.length)),
  );
}

export function loadOwnerWaitingTasks(
  db: Pick<Prisma.TransactionClient, "run">,
  scope: Scope & { botId: string; threadId: string },
  options: { excludeRunId?: string; take?: number; includeAllQuestions?: boolean } = {},
) {
  return db.run.findMany({
    where: {
      ...scope,
      ...(options.excludeRunId && { id: { not: options.excludeRunId } }),
      status: { in: ["waiting_input", "waiting_takeover", "waiting_limit"] },
      OR: [
        ...(options.includeAllQuestions ? [{ status: "waiting_input" }] : []),
        {
          holdingId: null,
          OR: [{ clientNonce: null }, { clientNonce: { not: { startsWith: "t3-wake:" } } }],
        },
      ],
    },
    select: {
      id: true,
      threadId: true,
      status: true,
      sourceMessage: { select: { blocks: true } },
      task: { select: { prompt: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: options.take,
  });
}

export async function describeOwnerWaitingTask(
  db: Pick<Prisma.TransactionClient, "message">,
  wait: Awaited<ReturnType<typeof loadOwnerWaitingTasks>>[number],
) {
  const blocks = Array.isArray(wait.sourceMessage?.blocks)
    ? (wait.sourceMessage.blocks as MessageBlock[])
    : [];
  const source = blocks.find(
    (block) => block.kind === "text" || block.kind === "bot_message_received",
  );
  const title = (source?.text ?? wait.task.prompt).replace(/\s+/g, " ").trim().slice(0, 100);
  const pending =
    wait.status === "waiting_input"
      ? await findPendingAsk(db, { threadId: wait.threadId, runId: wait.id })
      : null;
  return {
    id: wait.id,
    title: title || "Untitled",
    status: wait.status,
    ...(pending && {
      question: { messageId: pending.messageId, text: pending.pendingAsk.text.slice(0, 240) },
    }),
  };
}

export async function ownerWaitingTaskLines(
  db: Pick<Prisma.TransactionClient, "run" | "message">,
  scope: Scope & { botId: string; threadId: string },
  currentRunId: string,
) {
  const waits = await loadOwnerWaitingTasks(
    db,
    { spaceId: scope.spaceId, userId: scope.userId, botId: scope.botId, threadId: scope.threadId },
    { excludeRunId: currentRunId, take: CURRENT_WORK_LIST_LIMIT + 1 },
  );
  const lines = await Promise.all(
    waits.slice(0, CURRENT_WORK_LIST_LIMIT).map(async (wait) => {
      const { title, status, question } = await describeOwnerWaitingTask(db, wait);
      const label = status === "waiting_limit" ? "waiting on a model limit" : "waiting for owner";
      const card = question
        ? ` · ${JSON.stringify(question.text)} (message ${JSON.stringify(question.messageId)})`
        : "";
      return `${JSON.stringify(title)} · ${label}${card}`;
    }),
  );
  if (waits.length > CURRENT_WORK_LIST_LIMIT) lines.push(CURRENT_WORK_LIMIT_NOTE);
  return lines;
}
