import type { AutoReviewResult } from "@rakazo/adapter-kit";
import type { AutoReviewChecker } from "./auto-review.js";
import { withAbort } from "./web-ssrf.js";

export type AutoReviewCandidate = AutoReviewChecker & {
  modelCredentialId?: string;
  backup?: true;
};

type AutoReviewAttempt = AutoReviewResult & { stop?: true };

/** A completed verdict is final. Only a checker error advances to the next connection. */
export async function reviewWithBackups(
  candidates: readonly AutoReviewCandidate[],
  review: (candidate: AutoReviewCandidate) => Promise<AutoReviewAttempt | undefined>,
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
      // Stop waiting without interrupting a credential rotation already in progress.
      const attempted = await withAbort(
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return review(candidate);
        }),
        signal,
      );
      if (attempted?.stop) return attempted;
      result = attempted ?? result;
    } catch {
      if (signal.aborted) break;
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
