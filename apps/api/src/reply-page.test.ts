import type { MessageBlock } from "@rakazo/contracts";
import { PAGE_SOURCE_MAX_BYTES } from "@rakazo/contracts";
import { replyPageBlocks } from "@rakazo/core";
import { checkPageSource } from "@rakazo/page-kit/validate";
import { describe, expect, it } from "vitest";
import { buildReplyPage } from "./reply-page.js";

const chart: Extract<MessageBlock, { kind: "chart" }> = {
  kind: "chart",
  name: "units",
  spec: { title: "Units", marks: [{ type: "barY", options: { x: "day", y: "total" } }] },
  data: [{ day: "Mon", total: 3, note: "extra column" }],
};

const visible = (...blocks: MessageBlock[]) => replyPageBlocks({ id: "m", role: "bot", blocks });

describe("private reply snapshots", () => {
  it("takes only visible text and plots in message order", () => {
    const blocks = visible(
      { kind: "text", text: "# Sales report\n\n**Top** three" },
      {
        kind: "file",
        name: "private.pdf",
        artifactId: "attachment",
        mimeType: "application/pdf",
        size: 10,
      },
      chart,
      { kind: "progress", text: "internal progress" },
      { kind: "text", text: "Next steps" },
    );
    expect(blocks.map((block) => block.kind)).toEqual(["text", "chart", "text"]);
    const { source, title } = buildReplyPage(blocks);
    expect(title).toBe("Sales report");
    expect(source).not.toMatch(/private\.pdf|attachment|internal progress/);
    expect(source).toContain("extra column");
    expect(source.indexOf("Top")).toBeLessThan(source.indexOf("<Plot"));
    expect(source.indexOf("<Plot")).toBeLessThan(source.indexOf("Next steps"));
    expect(checkPageSource(source)).toMatchObject({ ok: true });
    expect(buildReplyPage([chart]).title).toBe("Units");
  });

  it("ignores transient, owner and metadata-only messages", () => {
    const blocks: MessageBlock[] = [{ kind: "text", text: "hello" }];
    expect(replyPageBlocks({ id: "m", role: "user", blocks })).toEqual([]);
    expect(replyPageBlocks({ id: "progress:m", role: "bot", blocks })).toEqual([]);
    expect(visible({ kind: "text", text: "  " })).toEqual([]);
    expect(
      visible({ kind: "text", text: "fallback", pageCardFallbackFor: { pageId: "p", version: 1 } }),
    ).toEqual([]);
    expect(() => buildReplyPage([])).toThrow();
  });

  it("treats text and chart rows as data, not authored JSX or script markup", () => {
    const value = "</Text><Button onClick={run} />\n</script>\u2028\\`";
    const page = buildReplyPage([
      { kind: "text", text: value },
      { ...chart, data: [{ value }] },
    ]);
    expect(page.source).not.toMatch(/<Button|<\/script>/);
    expect(checkPageSource(page.source)).toMatchObject({ ok: true });
    expect(() =>
      buildReplyPage([{ kind: "text", text: "字".repeat(PAGE_SOURCE_MAX_BYTES / 2) }]),
    ).toThrow();
  });
});
