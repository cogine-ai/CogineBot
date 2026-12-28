import { workPoolConclusionVersion } from "@rakazo/db";
import { describe, expect, it } from "vitest";

describe("work pool conclusion version formatting", () => {
  it("combines stageVersion and headSha deterministically and hashes oversized values", () => {
    expect(workPoolConclusionVersion({})).toBe("unknown");
    expect(workPoolConclusionVersion({ stageVersion: "stage:v1" })).toBe("stage:v1");
    expect(workPoolConclusionVersion({ stageVersion: "stage:v1", headSha: "abc123" })).toBe(
      "stage:v1:abc123",
    );
    expect(workPoolConclusionVersion({ stageVersion: "s".repeat(300) })).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
  });
});
