import { describe, expect, it } from "vitest";
import { isUsageCommand, usageAlert } from "./usage-check.js";

const quiet = {
  recentRuns: 9,
  recentFailed: 0,
  recentSlow: 0,
  recentReplies: 5,
  recentTokens: 12000,
  typicalTokens: 11000,
  missingTokens: 0,
};

describe("private usage checks", () => {
  it("accepts the exact command and leaves mixed composer requests alone", () => {
    const command = { text: " /usage ", botId: "bot", clientNonce: "retry" };
    expect(isUsageCommand(command)).toBe(true);
    for (const extra of [
      { text: "/usage today" },
      { text: "/usage\nrewrite this" },
      { text: "/usages" },
      { text: "show /usage" },
      { memberGrant: "member" },
      { fromSkill: true },
      { groupId: "group" },
      { replyToMessageId: "message" },
      { pageContext: {} },
      { fromPage: true },
      { mentions: ["peer"] },
      { artifactIds: ["file"] },
      { imageEdit: {} },
      { clientNonce: "call:voice:id" },
      { clientNonce: "call:invalid" },
    ])
      expect(isUsageCommand({ ...command, ...extra })).toBe(false);
  });

  it("keeps individual failures and isolated long replies quiet", () => {
    expect(usageAlert(quiet)).toBeUndefined();
    expect(usageAlert({ ...quiet, recentFailed: 2, recentRuns: 2 })).toBeUndefined();
    expect(usageAlert({ ...quiet, recentFailed: 3, recentRuns: 9 })).toBeUndefined();
    expect(usageAlert({ ...quiet, recentSlow: 2, recentReplies: 2 })).toBeUndefined();
    expect(usageAlert({ ...quiet, recentSlow: 3, recentReplies: 10 })).toBeUndefined();
  });

  it("reports a sustained problem once, prioritizing failed runs", () => {
    expect(usageAlert({ ...quiet, recentSlow: 3 })).toBe("slow");
    expect(usageAlert({ ...quiet, recentRuns: 6, recentFailed: 3, recentSlow: 3 })).toBe(
      "failures",
    );
  });

  it("requires both a meaningful increase and a reliable baseline", () => {
    const spike = { ...quiet, typicalTokens: 20000, recentTokens: 60000 };
    expect(usageAlert(spike)).toBe("tokens");
    expect(usageAlert({ ...spike, recentRuns: 1 })).toBeUndefined();
    expect(usageAlert({ ...spike, recentTokens: 59999 })).toBeUndefined();
    expect(usageAlert({ ...spike, missingTokens: 1 })).toBeUndefined();
    expect(usageAlert({ ...spike, typicalTokens: null })).toBeUndefined();
    expect(usageAlert({ ...spike, typicalTokens: 0 })).toBeUndefined();
    expect(usageAlert({ ...spike, typicalTokens: 10, recentTokens: 100 })).toBeUndefined();
  });
});
