import type { MessageBlock } from "@rakazo/contracts";
import { askUserSelectionMode, customAskChoiceAnswer, multipleAskChoiceAnswer } from "@rakazo/core";
import { useRef, useState } from "react";

type Question = Extract<MessageBlock, { kind: "ask" }>;
type Draft = { kind: "text"; text: string } | { kind: "choices"; selected: ReadonlySet<string> };

export function useAskUserBatch(
  questions: readonly Question[],
  onAnswer: (answer: string) => Promise<void>,
) {
  const [drafts, setDrafts] = useState<Partial<Record<number, Draft>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  const answers = questions.map((question, index) => {
    const draft = drafts[index];
    if (draft?.kind === "text") return draft.text.trim() && customAskChoiceAnswer(draft.text);
    if (draft?.kind === "choices")
      return multipleAskChoiceAnswer(question.actions ?? [], draft.selected);
    return "";
  });
  const complete = answers.every(Boolean);

  function choose(index: number, id: string, checked: boolean) {
    setDrafts((previous) => {
      const draft = previous[index];
      const multiple = askUserSelectionMode(questions[index]?.actions) === "multiple";
      const selected = new Set(multiple && draft?.kind === "choices" ? draft.selected : []);
      if (checked) selected.add(id);
      else selected.delete(id);
      return { ...previous, [index]: { kind: "choices", selected } };
    });
    setError(null);
  }

  function write(index: number, text?: string) {
    setDrafts((previous) => {
      const draft = previous[index];
      return {
        ...previous,
        [index]: { kind: "text", text: text ?? (draft?.kind === "text" ? draft.text : "") },
      };
    });
    setError(null);
  }

  async function submit() {
    if (!complete || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onAnswer(JSON.stringify(answers));
    } catch (cause) {
      setError(cause ?? new Error());
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return { drafts, choose, write, submit, complete, submitting, error };
}
