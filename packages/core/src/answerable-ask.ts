import type { MessageBlock } from "@rakazo/contracts";

type AskRun = { id: string; status: string };

type AskSnapshot = {
  botId?: string;
  groupId?: string;
  messages: readonly {
    id: string;
    runId?: string | null;
    blocks: readonly { kind: string; status?: string }[];
  }[];
  run?: AskRun | null;
  activeRuns?: readonly AskRun[];
};

type LoginAnswerMessage = {
  id: string;
  runId?: string | null;
  blocks: readonly { kind: string; status?: string; loginRequestEffectId?: string }[];
};

function hasWebsiteLoginAnswer(
  original: LoginAnswerMessage,
  messages: readonly LoginAnswerMessage[],
): boolean {
  const request = original.blocks.find(
    (block) => block.kind === "ask" && block.status !== "answered" && block.loginRequestEffectId,
  )?.loginRequestEffectId;
  const current =
    original.runId &&
    request &&
    messages
      .find((message) => message.id === original.id && message.runId === original.runId)
      ?.blocks.find((block) => block.kind === "ask" && block.loginRequestEffectId === request);
  if (!current) throw new Error("The original protected login card could not be read.");
  return current.status === "answered";
}

export class WebsiteLoginAnswerUnconfirmed extends Error {
  constructor(readonly check: () => Promise<boolean>) {
    super("The protected login answer could not be confirmed.");
    this.name = "WebsiteLoginAnswerUnconfirmed";
  }
}

export async function reconcileWebsiteLoginAnswer(
  original: LoginAnswerMessage,
  read: () => Promise<readonly LoginAnswerMessage[]>,
  { rejection, confirmed }: { rejection?: unknown; confirmed?: () => void } = {},
): Promise<boolean> {
  const check = async () => {
    const answered = hasWebsiteLoginAnswer(original, await read());
    if (answered) confirmed?.();
    return answered;
  };
  try {
    if (await check()) return true;
  } catch {
    throw new WebsiteLoginAnswerUnconfirmed(check);
  }
  if (
    rejection &&
    typeof rejection === "object" &&
    "status" in rejection &&
    typeof rejection.status === "number" &&
    [400, 401, 403, 404, 409, 422].includes(rejection.status)
  )
    return false;
  throw new WebsiteLoginAnswerUnconfirmed(check);
}

/** Newest open question per waiting run, most recent first. Groups keep a single prompt. */
export function answerableAskMessageIds(
  snapshot: AskSnapshot | null,
  runId?: string,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!snapshot) return ids;
  const waiting = new Set(
    (snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []))
      .filter((run) => run.status === "waiting_input" && (runId === undefined || run.id === runId))
      .map((run) => run.id),
  );
  for (let index = snapshot.messages.length - 1; index >= 0 && waiting.size; index -= 1) {
    const message = snapshot.messages[index];
    if (!message?.runId || !waiting.has(message.runId)) continue;
    if (message.blocks.some((block) => block.kind === "ask" && block.status !== "answered")) {
      ids.add(message.id);
      waiting.delete(message.runId);
      if (!snapshot.botId || snapshot.groupId) break;
    }
  }
  return ids;
}

export function latestAnswerableAskMessageId(
  snapshot: AskSnapshot | null,
  runId?: string,
): string | null {
  return answerableAskMessageIds(snapshot, runId).values().next().value ?? null;
}

export function selectedAskActionLabel(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): string {
  const cardAnswer = resolveAskUserCardAnswer(answer, actions);
  if (cardAnswer?.kind === "text") return cardAnswer.text;
  if (cardAnswer?.kind === "multiple")
    return cardAnswer.selected.map((action) => action.label).join(", ");
  return resolveAskChoice(answer, actions)?.label ?? answer;
}

type AskAction = { id: string; label: string };
type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

const MULTIPLE_CHOICE_PREFIX = "choice-multiple-";
const CUSTOM_CHOICE_PREFIX = "choice-text:";
const BATCH_CHOICE_PREFIX = /^ask-batch-[1-9]\d*-/;
export const MAX_ASK_USER_QUESTIONS = 4;

export function askUserActions(
  options: readonly string[],
  multiple: boolean,
  questionIndex?: number,
): AskAction[] {
  const group = questionIndex === undefined ? "" : `ask-batch-${questionIndex + 1}-`;
  return options.map((label, index) => ({
    id: `${group}${multiple ? MULTIPLE_CHOICE_PREFIX : "choice-"}${index + 1}`,
    label,
  }));
}

/** The action IDs identify ask_user cards, including single-choice cards already in history. */
export function askUserSelectionMode(actions?: readonly AskAction[]): "single" | "multiple" | null {
  if (!actions?.length) return null;
  if (actions.every(({ id }) => /^choice-[1-9]\d*$/.test(id.replace(BATCH_CHOICE_PREFIX, ""))))
    return "single";
  if (
    actions.every(({ id }) =>
      /^choice-multiple-[1-9]\d*$/.test(id.replace(BATCH_CHOICE_PREFIX, "")),
    )
  )
    return "multiple";
  return null;
}

/** A grouped card is stored as ordinary question blocks in one message. */
export function askUserBatchQuestions(blocks: readonly MessageBlock[]): AskBlock[] | null {
  if (blocks.length < 2 || blocks.length > MAX_ASK_USER_QUESTIONS) return null;
  const questions: AskBlock[] = [];
  for (const [index, block] of blocks.entries()) {
    if (
      block.kind !== "ask" ||
      block.approvalEffectId ||
      block.input === "secret" ||
      block.botSettings ||
      block.credential ||
      block.reviewMode ||
      !askUserSelectionMode(block.actions) ||
      !block.actions?.every(({ id }) => id.startsWith(`ask-batch-${index + 1}-`))
    )
      return null;
    questions.push(block);
  }
  return questions;
}

export function customAskChoiceAnswer(text: string): string {
  return CUSTOM_CHOICE_PREFIX + text.trim();
}

export function multipleAskChoiceAnswer(
  actions: readonly AskAction[],
  selected: ReadonlySet<string>,
): string {
  return actions
    .filter(({ id }) => selected.has(id))
    .map(({ id }) => id)
    .join(",");
}

function resolveMultipleAskChoices(answer: string, actions: readonly AskAction[]) {
  const ids = answer.split(",", actions.length + 1);
  const selected = new Set(ids);
  const matching = actions.filter(({ id }) => selected.delete(id));
  return matching.length === ids.length ? matching : null;
}

/** Decode explicit card responses. Composer and voice answers still use ordinary text. */
export function resolveAskUserCardAnswer(answer: string, actions?: readonly AskAction[]) {
  if (!actions?.length) return undefined;
  const mode = askUserSelectionMode(actions);
  if (mode && answer.startsWith(CUSTOM_CHOICE_PREFIX)) {
    const text = answer.slice(CUSTOM_CHOICE_PREFIX.length).trim();
    return text ? { kind: "text" as const, text } : { kind: "invalid" as const };
  }
  if (
    mode === "multiple" &&
    answer.replace(BATCH_CHOICE_PREFIX, "").startsWith(MULTIPLE_CHOICE_PREFIX)
  ) {
    const selected = resolveMultipleAskChoices(answer, actions);
    return selected ? { kind: "multiple" as const, selected } : { kind: "invalid" as const };
  }
  return undefined;
}

/** A grouped reply has one explicit selection or free-text answer for each question, in card order. */
export function resolveAskUserBatchAnswer(answer: string, questions: readonly AskBlock[]) {
  let values: unknown;
  try {
    values = JSON.parse(answer);
  } catch {
    return null;
  }
  if (!Array.isArray(values) || values.length !== questions.length) return null;
  const answers = [];
  for (const [index, question] of questions.entries()) {
    const value: unknown = values[index];
    if (typeof value !== "string") return null;
    const parsed = resolveAskUserCardAnswer(value, question.actions);
    if (parsed?.kind === "text") {
      answers.push({ recorded: customAskChoiceAnswer(parsed.text), text: parsed.text });
      continue;
    }
    const selected =
      parsed?.kind === "multiple"
        ? parsed.selected
        : askUserSelectionMode(question.actions) === "single"
          ? question.actions?.filter(({ id }) => id === value)
          : undefined;
    if (!selected?.length) return null;
    answers.push({ recorded: selected.map(({ id }) => id).join(","), selected });
  }
  return answers;
}

export function resolveAskChoice(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): { id: string; label: string } | undefined {
  if (!actions?.length) return undefined;
  const trimmed = answer.trim();
  if (!trimmed) return undefined;
  const byId = actions.find((action) => action.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return actions.find((action) => action.label.trim().toLowerCase() === lower);
}

/**
 * Resolve a verified owner's plain-text IM reply to an ordinary `ask_user` card.
 * Maps 1-based option indices ("1", or "1, 2" for multi-select) onto the card's actions
 * while leaving free-text answers intact.
 */
export function resolveMessagingAskReply(
  rawReply: string,
  actions?: readonly AskAction[],
): { answer: string; choiceAnswer?: string } {
  const trimmed = rawReply.trim();
  if (!trimmed || !actions?.length) {
    return { answer: trimmed };
  }
  if (askUserSelectionMode(actions) === "multiple") {
    const tokens = trimmed.split(/[\s,，、;；]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((token) => /^[1-9]\d*$/.test(token))) {
      const seen = new Set<number>();
      const selected: AskAction[] = [];
      let valid = true;
      for (const token of tokens) {
        const index = Number(token);
        if (index < 1 || index > actions.length || seen.has(index)) {
          valid = false;
          break;
        }
        seen.add(index);
        selected.push(actions[index - 1]!);
      }
      if (valid && selected.length > 0) {
        return {
          answer: selected.map((action) => action.label.trim() || action.id).join(", "),
          choiceAnswer: multipleAskChoiceAnswer(actions, new Set(selected.map(({ id }) => id))),
        };
      }
    }
    return { answer: trimmed };
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const index = Number(trimmed);
    if (index >= 1 && index <= actions.length) {
      const matched = actions[index - 1]!;
      return {
        answer: matched.label.trim() || trimmed,
        choiceAnswer: matched.id,
      };
    }
  }
  const matched = resolveAskChoice(trimmed, actions);
  if (matched) {
    return {
      answer: matched.label.trim() || trimmed,
      choiceAnswer: matched.id,
    };
  }
  return {
    answer: trimmed,
    choiceAnswer: trimmed,
  };
}
