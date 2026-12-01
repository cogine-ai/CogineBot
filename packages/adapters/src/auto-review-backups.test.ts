import type { AutoReviewResult } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { AutoReviewCandidate } from "./auto-review-backups.js";
import { reviewWithBackups } from "./auto-review-backups.js";

const models = ["primary", "first-backup", "second-backup"].map((modelCredentialId) => ({
  provider: "fixture",
  model: "same-model",
  modelCredentialId,
}));

describe("approval checker backups", () => {
  it("tries distinct exact connections in order and treats a deliberate ask as final", async () => {
    const review = vi
      .fn<(candidate: AutoReviewCandidate) => Promise<AutoReviewResult>>()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ decision: "error", model: "first-checker" })
      .mockResolvedValueOnce({ decision: "ask", model: "second-checker" });
    const result = await reviewWithBackups(
      [models[0]!, ...models],
      review,
      new AbortController().signal,
    );
    expect(review.mock.calls.map(([model]) => model.modelCredentialId)).toEqual([
      "primary",
      "first-backup",
      "second-backup",
    ]);
    expect(result).toEqual({ decision: "ask", model: "second-checker" });
  });

  it("does not try a backup after cancellation", async () => {
    const controller = new AbortController();
    const review = vi.fn(async () => {
      controller.abort();
      return { decision: "error" as const, model: "primary-checker" };
    });
    expect((await reviewWithBackups(models, review, controller.signal)).decision).toBe("error");
    expect(review).toHaveBeenCalledTimes(1);
  });
});
