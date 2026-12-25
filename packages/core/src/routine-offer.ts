import type { MessageBlock, RoutineOfferDraft } from "@rakazo/contracts";
import { cronFromPreset, presetFromCron } from "./cron.js";

export function routineOfferPreset(offer: RoutineOfferDraft) {
  const freq =
    offer.frequency === "weekly"
      ? "Every week"
      : offer.frequency === "weekdays"
        ? "Weekdays"
        : "Every day";
  // Normalize to the wall-clock format both editors display.
  return presetFromCron(cronFromPreset({ freq, time: offer.time }));
}

export function pendingRoutineOffer(blocks: readonly MessageBlock[]) {
  for (const block of blocks) {
    if (block.kind === "text" && block.routineOffer?.status === "pending")
      return block.routineOffer.draft;
  }
}
