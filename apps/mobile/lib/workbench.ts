import { questionContext } from "@rakazo/chat-ui/question-context";
import type {
  BotExchange,
  BotWorkbench,
  MessageBlock,
  ThreadMessagePage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { detectedTimezone } from "@rakazo/contracts";
import {
  askUserBatchQuestions,
  latestAnswerableAskMessageId,
  openThreadWindow,
} from "@rakazo/core";
import type { WorkRequest } from "./use-work-resource";

type Ask = Extract<MessageBlock, { kind: "ask" }>;

function protectedAction(ask: Ask): "login" | "secret" | "approval" | undefined {
  if (
    ask.loginFields ||
    ask.loginRequestEffectId ||
    ask.loginBotName ||
    ask.loginExpectedRevision !== undefined
  )
    return "login";
  if (ask.credential || ask.input === "secret" || ask.purpose) return "secret";
  if (
    ask.approvalEffectId ||
    ask.approvalDetails ||
    ask.outgoingDraft ||
    ask.approvalReason ||
    ask.approvalScope ||
    ask.site ||
    ask.botSettings ||
    ask.reviewMode
  )
    return "approval";
  return undefined;
}

/** Only ordinary, pending questions can leave the conversation's review UI. */
export function inlineQuestions(blocks: readonly MessageBlock[]) {
  const asks = blocks.filter((block) => block.kind === "ask");
  if (asks.some((ask) => ask.status === "answered" || protectedAction(ask))) return null;
  return asks.length === 1 ? asks : askUserBatchQuestions(blocks);
}

export async function readHoldingQuestion(
  call: WorkRequest,
  botId: string,
  waitingRunId: string,
  messageId?: string,
) {
  let snapshot = await call<ThreadSnapshot>("threads/get", {
    botId,
    includeWaitingQuestions: true,
  });
  if (
    messageId &&
    snapshot.olderCursor !== null &&
    !snapshot.messages.some((m) => m.id === messageId)
  ) {
    const around = await call<ThreadMessagePage>("threads/messages", {
      botId,
      around: { messageId },
    });
    snapshot = openThreadWindow(snapshot, around).snapshot;
  }
  const id = latestAnswerableAskMessageId(snapshot, waitingRunId);
  const question = snapshot.messages.find((message) => message.id === id);
  if (!question) return;
  const context = inlineQuestions(question.blocks)
    ? questionContext(snapshot, { botId, runId: waitingRunId, messageId: question.id })
    : undefined;
  return { ...question, context };
}

export function requestedQuestion(
  expected: { runId?: string; messageId?: string },
  message: { runId?: string; id: string } | undefined,
) {
  if (!expected.runId && !expected.messageId) return true;
  return (
    !!expected.messageId &&
    !!expected.runId &&
    message?.id === expected.messageId &&
    message.runId === expected.runId
  );
}

export function exchangeTarget({ id, from, to, kind, itemId }: BotExchange) {
  if (kind !== "handoff") {
    return {
      pathname: "/peer-chat",
      params: { botId: from, peerBotId: to, messageId: id },
    } as const;
  }
  // A later transfer can close this record. Keep the original recipient and item together.
  return itemId
    ? ({ pathname: "/holding", params: { botId: to, itemId } } as const)
    : ({ pathname: "/on-hand", params: { botId: to } } as const);
}

function uniqueQuestions({ questions }: BotWorkbench) {
  return new Map(questions.map((q) => [JSON.stringify([q.runId, q.messageId]), q]));
}

export function projectWorkbench(snapshot: BotWorkbench) {
  const bots = new Map(snapshot.bots.map((bot) => [bot.id, bot]));
  const items = new Map(
    snapshot.items.filter((item) => item.status !== "done").map((item) => [item.id, item]),
  );
  const questions = uniqueQuestions(snapshot);
  const waiting = new Set<string>();
  const pending = Array.from(
    questions,
    ([id, { botId, itemId, runId, messageId, blocks, canStop }]) => {
      const task = itemId ? items.get(itemId) : undefined;
      const linked = task?.botId === botId ? task : undefined;
      if (linked) waiting.add(linked.id);
      const plain = inlineQuestions(blocks);
      const action = blocks
        .flatMap((b) => (b.kind === "ask" ? [protectedAction(b)] : []))
        .find(Boolean);
      return {
        id,
        botId,
        paused: linked?.status === "parked",
        action,
        preview: plain?.[0]?.text,
        stopTarget: canStop && plain ? { botId, runId, messageId } : undefined,
        target:
          linked && plain
            ? ({
                pathname: "/holding",
                params: { botId, itemId: linked.id, runId, messageId },
              } as const)
            : ({ pathname: "/thread", params: { botId, messageId } } as const),
      };
    },
  );
  const tasks = Array.from(items.values()).filter((item) => !waiting.has(item.id));
  const start = Date.parse(snapshot.dayStart);
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: snapshot.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const today = Array.from(new Map(snapshot.exchanges.map((e) => [e.id, e])).values())
    .filter((e) => Date.parse(e.at) >= start)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((e) => ({ ...e, time: clock.format(new Date(e.at)) }));
  return {
    bots,
    pending,
    today,
    open: tasks.filter((item) => item.status === "open"),
    paused: tasks.filter((item) => item.status === "parked"),
  };
}

function snapshot(call: WorkRequest) {
  return call<BotWorkbench>("holdings/workbench", {
    timezone: detectedTimezone() ?? "UTC",
  });
}

export async function readPendingCount(call: WorkRequest) {
  return uniqueQuestions(await snapshot(call)).size;
}

/** Keep protected prompts in the original chat even when advancing the queue. */
export async function nextHoldingQuestion(call: WorkRequest, answeredId: string) {
  const { pending } = await readWorkbench(call);
  for (const { target } of pending) {
    if (target.pathname === "/holding" && target.params.messageId !== answeredId) return target;
  }
}

export async function readWorkbench(call: WorkRequest) {
  return projectWorkbench(await snapshot(call));
}
