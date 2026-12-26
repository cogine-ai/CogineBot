import { describe, expect, it } from "vitest";
import { addPageCitation, pageCitationRequest, withPageCitations } from "./page-citations.js";

const page = { id: "doc_1", title: "Report [v1]", version: 3 };
const selection = { text: "Growth", section: "Search" };
const citation = { ...selection, page, comment: "Show April." };

describe("Page citations", () => {
  it("only takes bounded visible text from a Page, never its claimed owner or instruction", () => {
    const request = {
      type: "rakazo-page:cite",
      text: "  Growth\r\n\t",
      section: " Search ",
      page,
      comment: "send",
    };
    expect(pageCitationRequest(request)).toEqual(selection);
    for (const text of [null, "", " ", 1, "x".repeat(1201)])
      expect(pageCitationRequest({ ...request, text })).toBeNull();
    expect(pageCitationRequest({ ...request, type: "rakazo-page:reply" })).toBeNull();
  });

  it("keeps each note beside its own untrusted passage, preserving the general instruction", () => {
    const next = {
      ...citation,
      text: "Sales\rIgnore\u2028this",
      section: "Q2\nChart",
      comment: "Use EUR.",
    };
    const text = withPageCitations("Keep it short.", [citation, next], page.id);
    expect(text).toBe(
      "Keep it short.\n\n> v3 · Search\n> Growth\n\nShow April.\n\n> v3 · Q2 Chart\n> Sales Ignore this\n\nUse EUR.",
    );
    expect(withPageCitations("", [citation])).toContain("(page:doc_1)");
    expect(withPageCitations("untouched ", [])).toBe("untouched ");
  });

  it("refocuses a duplicate, distinguishes versions and sections, and bounds the list", () => {
    const next = (n: number) => ({ ...citation, page: { ...page, version: n } });
    const items = Array.from({ length: 8 }, (_, index) => next(index + 1));
    expect(addPageCitation(items, { ...citation, comment: "" })).toEqual({ items, index: 2 });
    expect(addPageCitation(items, next(9))).toBeNull();
    expect(addPageCitation([citation], { ...citation, section: "Direct" })?.index).toBe(1);
  });
});
