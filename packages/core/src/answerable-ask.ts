type AskSnapshot = {
  messages: readonly {
    id: string;
    runId?: string | null;
    blocks: readonly { kind: string; status?: string }[];
  }[];
  run?: { id: string; status: string } | null;
  activeRuns?: readonly { id: string; status: string }[];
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

export function latestAnswerableAskMessageId(snapshot: AskSnapshot | null): string | null {
  if (!snapshot) return null;
  const waitingRunIds = new Set(
    (snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []))
      .filter((run) => run.status === "waiting_input")
      .map((run) => run.id),
  );
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (!message?.runId || !waitingRunIds.has(message.runId)) continue;
    if (message.blocks.some((block) => block.kind === "ask" && block.status !== "answered")) {
      return message.id;
    }
  }
  return null;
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

const MULTIPLE_CHOICE_PREFIX = "choice-multiple-";
const CUSTOM_CHOICE_PREFIX = "choice-text:";

export function askUserActions(options: readonly string[], multiple: boolean): AskAction[] {
  return options.map((label, index) => ({
    id: `${multiple ? MULTIPLE_CHOICE_PREFIX : "choice-"}${index + 1}`,
    label,
  }));
}

/** The action IDs identify ask_user cards, including single-choice cards already in history. */
export function askUserSelectionMode(actions?: readonly AskAction[]): "single" | "multiple" | null {
  if (!actions?.length) return null;
  if (actions.every(({ id }) => /^choice-[1-4]$/.test(id))) return "single";
  if (actions.every(({ id }) => /^choice-multiple-[1-4]$/.test(id))) return "multiple";
  return null;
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
  const ids = answer.split(",");
  const selected = new Set(ids);
  if (ids.length > actions.length || ids.length !== selected.size) return null;
  const matching = actions.filter(({ id }) => selected.has(id));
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
  if (mode === "multiple" && answer.startsWith(MULTIPLE_CHOICE_PREFIX)) {
    const selected = resolveMultipleAskChoices(answer, actions);
    return selected ? { kind: "multiple" as const, selected } : { kind: "invalid" as const };
  }
  return undefined;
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
