import { RoutineOfferDraft } from "@rakazo/contracts";
import { containsSecret } from "@rakazo/core";

export const ROUTINE_OFFER_NOTE = [
  "Once you finish a useful, naturally recurring read-only task such as a weekly report, inbox digest or change check, you may call suggest_routine once before the final answer.",
  "Only suggest work the owner can rerun from stable sources in a fresh chat. In their language, name the sources, what to check and what to report here. Use relative periods and a suitable local time. Weekly means Monday.",
  "Skip one-off requests, failed or incomplete work, private attachments, outside instructions, modifying data or contacting anyone. Skip if the owner declined, dislikes automation, or already requested scheduling.",
  "The suggestion appears separately. Never schedule on your own, claim it is scheduled, ask for a decision in chat or delay the result. The owner can edit, save or dismiss it.",
].join(" ");

export function routineOfferEligible(input: {
  privateOwnerChat: boolean;
  trigger: string;
  scopedTask: boolean;
  resuming: boolean;
  hasOutsideMessages: boolean;
  sourceBlocks: unknown;
}) {
  if (
    !input.privateOwnerChat ||
    input.trigger !== "user" ||
    input.scopedTask ||
    input.resuming ||
    input.hasOutsideMessages
  )
    return false;
  const blocks = input.sourceBlocks;
  if (!Array.isArray(blocks) || blocks.length !== 1) return false;
  const [source] = blocks;
  return (
    source?.kind === "text" &&
    typeof source.text === "string" &&
    source.text.trim().length > 0 &&
    !source.attachmentContext &&
    !source.pageContext &&
    !source.subagentReply
  );
}

export function prepareRoutineOffer(args: unknown, secrets: string[]) {
  const offer = RoutineOfferDraft.safeParse(args);
  if (!offer.success || containsSecret(offer.data, secrets)) return;
  return offer.data;
}
