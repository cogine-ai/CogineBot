import type { SearchHit } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  dedupeSearchHits,
  extractLinksFromText,
  matchesSearchQuery,
  searchHitListKey,
  searchHitThreadTarget,
  snippetAroundMatch,
} from "./search.js";

function link(url: string, messageId = "message-1"): SearchHit {
  return {
    kind: "link",
    botId: "bot-1",
    botName: "Scout",
    title: url,
    snippet: "match",
    messageId,
    seq: 4,
    url,
  };
}

describe("searchHitListKey", () => {
  it("keeps two links from the same message distinct", () => {
    const first = link("https://example.com/a");
    const second = link("https://example.com/b");
    expect(searchHitListKey(first)).not.toBe(searchHitListKey(second));
    expect(dedupeSearchHits([first, second, first])).toEqual([first, second]);
  });

  it("keeps the same destination from different messages", () => {
    const first = link("https://example.test/甲，乙");
    const second = link(first.url!, "message-2");
    expect(dedupeSearchHits([first, second])).toEqual([first, second]);
  });

  it("drops a repeated hit", () => {
    const hit = link("https://example.com/a");
    expect(dedupeSearchHits([hit, { ...hit }])).toEqual([hit]);
  });
});

describe("search helpers", () => {
  it("extracts http and https links from text", () => {
    expect(extractLinksFromText("see https://example.com/docs and http://test.local/x.")).toEqual([
      "https://example.com/docs",
      "http://test.local/x",
    ]);
  });

  it("keeps balanced parentheses inside a link", () => {
    expect(
      extractLinksFromText(
        "read https://en.wikipedia.org/wiki/Rust_(programming_language), or (see https://example.com/docs).",
      ),
    ).toEqual([
      "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      "https://example.com/docs",
    ]);
    expect(extractLinksFromText("(https://example.com/a_(b)).")).toEqual([
      "https://example.com/a_(b)",
    ]);
    expect(
      extractLinksFromText("**[docs](https://example.com/docs)** and ((https://x.test/y)))"),
    ).toEqual(["https://example.com/docs", "https://x.test/y"]);
  });

  it("finds adjacent URLs in CJK prose without changing paths or encoded punctuation", () => {
    const first = "https://example.test/文档?q=中文";
    const second = "https://example.test/a%EF%BC%8Cb";
    expect(extractLinksFromText(`已更新（${first}），见「${second}」。稍后再看。`)).toEqual([
      first,
      second,
    ]);
    expect(extractLinksFromText("链接 https://。")).toEqual([]);
  });

  it("keeps punctuation in explicit destinations when indexing Markdown", () => {
    expect(
      extractLinksFromText(
        "[文档](https://example.test/甲，乙)。再看<https://example.test/丙、丁>。",
      ),
    ).toEqual(["https://example.test/甲，乙", "https://example.test/丙、丁"]);
  });

  it.each([
    '[文档](https://example.test/甲，乙 "Guide")',
    "[文档](  https://example.test/甲，乙  )",
    "[guide]: https://example.test/甲，乙",
    '[guide]:\n  https://example.test/甲，乙 "Guide"',
  ])("keeps titled and reference destinations intact in %s", (text) => {
    expect(extractLinksFromText(`${text}\n\n再看（https://example.test/说明）。`)).toEqual([
      "https://example.test/甲，乙",
      "https://example.test/说明",
    ]);
  });

  it("keeps adjacent wrapped links", () => {
    expect(extractLinksFromText("(https://example.com/a),(https://example.com/b)")).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
  });

  it("ignores a bare scheme after an unmatched closing parenthesis", () => {
    expect(extractLinksFromText("https://example.com/docs)https://")).toEqual([
      "https://example.com/docs",
    ]);
  });

  it("handles thousands of adjacent wrapped links without recursing", () => {
    const text = "(https://x.test/),".repeat(50_000);
    expect(extractLinksFromText(text)).toEqual(["https://x.test/"]);
  });

  it("matches case-insensitive substrings", () => {
    expect(matchesSearchQuery("Venue", "Research venues")).toBe(true);
    expect(matchesSearchQuery("missing", "Research venues")).toBe(false);
  });

  it("builds a short snippet around the query", () => {
    const text = "alpha beta gamma delta epsilon zeta eta theta";
    expect(snippetAroundMatch(text, "gamma", 20)).toContain("gamma");
  });

  it("uses groupId for group search message jumps", () => {
    expect(searchHitThreadTarget({ groupId: "group-1" })).toEqual({ groupId: "group-1" });
    expect(searchHitThreadTarget({ botId: "bot-1" })).toEqual({ botId: "bot-1" });
  });

  it("rejects ambiguous search hit targets", () => {
    expect(() => searchHitThreadTarget({})).toThrow();
    expect(() => searchHitThreadTarget({ botId: "bot-1", groupId: "group-1" })).toThrow();
  });
});
