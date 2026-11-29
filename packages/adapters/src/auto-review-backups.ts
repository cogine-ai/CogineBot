import type { AutoReviewResult } from "@rakazo/adapter-kit";
import type { AutoReviewChecker } from "./auto-review.js";

export type AutoReviewCandidate = AutoReviewChecker & {
  modelCredentialId?: string;
  backup?: true;
};

/** A completed verdict is final. Only a checker error advances to the next connection. */
export async function reviewWithBackups(
  candidates: readonly AutoReviewCandidate[],
  review: (candidate: AutoReviewCandidate) => Promise<AutoReviewResult | undefined>,
  signal: AbortSignal,
): Promise<AutoReviewResult> {
  let result: AutoReviewResult = {
    decision: "error",
    model: "unavailable",
    reason: "Checker timed out or failed.",
  };
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (signal.aborted) break;
    const key = JSON.stringify([candidate.provider, candidate.model, candidate.modelCredentialId]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      result = (await review(candidate)) ?? result;
    } catch {
      result = {
        decision: "error",
        model: `${candidate.provider}/${candidate.model}`,
        reason: "Checker could not authenticate.",
      };
    }
    if (result.decision !== "error") return result;
  }
  return result;
}
