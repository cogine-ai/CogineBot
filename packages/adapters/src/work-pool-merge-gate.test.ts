import { describe, expect, it } from "vitest";
import { computeVerificationMergeDecision } from "./work-pool-parallel.js";

describe("work pool merge gate pure decision matrix", () => {
  const stages = {
    development: "待开发",
    acceptance: "等你验收",
    decision: "等你决定",
  };

  it("enforces pass -> acceptance, changes_requested -> development, round cap -> decision, blocked -> decision", () => {
    const passDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 1,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: { role: "review", verdict: "pass", botName: "Review", summary: "LGTM", findings: [] },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "All green",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(passDecision.outcome).toBe("pass");
    expect(passDecision.targetStage).toBe("等你验收");
    expect(passDecision.targetOwner).toBeNull();
    expect(passDecision.notifyOwner).toBe(true);

    const reworkDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 2,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: {
        role: "review",
        verdict: "changes_requested",
        botName: "Review",
        summary: "Fix auth guard",
        findings: [
          { key: "src/auth.ts:guard", severity: "P0", status: "open", title: "Missing check" },
        ],
      },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "E2E passed",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(reworkDecision.outcome).toBe("changes_requested");
    expect(reworkDecision.targetStage).toBe("待开发");
    expect(reworkDecision.targetOwner).toBe("Coding");
    expect(reworkDecision.notifyOwner).toBe(false);
    expect(reworkDecision.commentBody).toContain("src/auth.ts:guard");

    // Round cap reached (round 3 of 3): escalate to decision, NEVER auto-approve.
    const capDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 3,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: {
        role: "review",
        verdict: "changes_requested",
        botName: "Review",
        summary: "Still missing guard",
        findings: [],
      },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "Green",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(capDecision.outcome).toBe("round_cap_escalated");
    expect(capDecision.targetStage).toBe("等你决定");
    expect(capDecision.targetOwner).toBeNull();
    expect(capDecision.notifyOwner).toBe(true);

    const blockedDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 1,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: { role: "review", verdict: "pass", botName: "Review", summary: "LGTM", findings: [] },
      testing: {
        role: "testing",
        verdict: "blocked",
        botName: "Testing",
        summary: "Needs external staging secret",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(blockedDecision.outcome).toBe("blocked");
    expect(blockedDecision.targetStage).toBe("等你决定");
    expect(blockedDecision.targetOwner).toBeNull();
    expect(blockedDecision.notifyOwner).toBe(true);
  });
});
