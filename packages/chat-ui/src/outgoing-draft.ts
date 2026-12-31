import type { OutgoingDraft } from "@rakazo/contracts";
import { OutgoingBody, outgoingDraftAnswer } from "@rakazo/contracts";
import { useRef, useState } from "react";

export function useOutgoingDraft(
  draft: OutgoingDraft,
  onAnswer: (answer: string) => Promise<void>,
) {
  const [body, setBody] = useState(draft.body);
  const [submitting, setSubmitting] = useState<"allow" | "deny" | null>(null);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const valid = OutgoingBody.safeParse(body).success;

  function write(value: string) {
    if (locked.current) return;
    setBody(value);
    setFailed(false);
  }

  async function decide(action: "allow" | "deny") {
    if (locked.current || (action === "allow" && !valid)) return;
    locked.current = true;
    setSubmitting(action);
    setFailed(false);
    try {
      // Stay locked until the authoritative card replaces the pending one.
      await onAnswer(action === "deny" ? "deny" : outgoingDraftAnswer(draft, body));
    } catch {
      locked.current = false;
      setSubmitting(null);
      setFailed(true);
    }
  }

  return { body, write, decide, valid, submitting, failed };
}
