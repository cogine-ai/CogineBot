import { describe, expect, it } from "vitest";
import { readCodingExecutionResult } from "./coding-execution-result.js";

describe("coding execution results", () => {
  const criteria = ["The original test passes", "The new branch has CI evidence"];

  it("preserves criterion order and keeps evidence outside the model-facing result", () => {
    const result = readCodingExecutionResult(criteria, {
      acceptance: [
        { criterion: 2, status: "unverified" },
        { criterion: 1, status: "passed" },
      ],
      unresolved: ["The checks have not run yet."],
      evidence: "Full diff and terminal output for the owner",
    });

    expect(result.summary).toEqual({
      acceptance: [
        { criterion: criteria[0], status: "passed" },
        { criterion: criteria[1], status: "unverified" },
      ],
      unresolved: ["The checks have not run yet."],
    });
    expect(result.evidence).toBe("Full diff and terminal output for the owner");
  });

  it("only credits an unambiguous status for each criterion supplied at launch", () => {
    const result = readCodingExecutionResult(criteria, {
      acceptance: [
        { criterion: 1, status: "passed" },
        { criterion: 1, status: "failed" },
        { criterion: 3, status: "passed" },
      ],
      unresolved: [],
      evidence: "The worker returned conflicting rows.",
    });

    expect(result.summary.acceptance).toEqual([
      { criterion: criteria[0], status: "unverified" },
      { criterion: criteria[1], status: "unverified" },
    ]);
    expect(result.summary.unresolved).toEqual(["Some acceptance criteria lack a clear result."]);
  });
});
