import { describe, expect, it } from "vitest";
import {
  githubWorkReference,
  workPoolOwnerText,
  workPoolOwnerTitle,
} from "./work-pool-owner-text.js";

const repo = "fixture/repo";
const references = [
  { repository: repo, type: "issue", number: 12, title: "Export settings" },
  { repository: repo, type: "pull", number: 13, title: "Retain filters" },
  { repository: "other/repo", type: "pull", number: 13, title: "Other changes" },
] as const;

describe("work pool owner references", () => {
  it("labels known issues and pull requests by repository, kind and number", () => {
    const copy = workPoolOwnerText(
      "#12 Export settings passed. [PR #13](https://github.com/fixture/repo/pull/13), other/repo PR #13, #14, [#15](https://github.com/fixture/repo/issues/15).",
      references,
      repo,
    );
    expect(copy.text).toContain("#12 Export settings passed.");
    expect(copy.text).toContain(
      "[PR #13 Retain filters](<https://github.com/fixture/repo/pull/13>)",
    );
    expect(copy.text).toContain("PR #13 Other changes");
    expect(copy.text).not.toMatch(/#14|#15/);
    expect(copy.links).toEqual(["https://github.com/fixture/repo/issues/15"]);
  });

  it("preserves access links separately for plain text outlets", () => {
    expect(
      workPoolOwnerText(
        "Open [PR #13](https://github.com/fixture/repo/pull/13).",
        references,
        repo,
        true,
      ),
    ).toEqual({
      text: "Open PR #13 Retain filters.",
      links: ["https://github.com/fixture/repo/pull/13"],
    });
    expect(workPoolOwnerTitle(references[0])).toBe("#12 Export settings");
    expect(
      githubWorkReference("https://github.com.evil.test/fixture/repo/issues/12"),
    ).toBeUndefined();
  });
});
