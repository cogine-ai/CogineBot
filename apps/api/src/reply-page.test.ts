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
    expect(source.indexOf("Top")).toBeLessThan(source.indexOf("plot={"));
    expect(source.indexOf("plot={")).toBeLessThan(source.indexOf("Next steps"));
    expect(checkPageSource(source)).toMatchObject({ ok: true });
    expect(buildReplyPage([chart]).title).toBe("Units");
  });

  it("keeps Markdown fences out of the title and renders their contents literally", () => {
    const code = 'const marker = "*value*";';
    const fence = "```";
    for (const heading of ["# Example\n\n", ""]) {
      const { source } = buildReplyPage(
        visible({
          kind: "text",
          text: `${heading}${fence}js\n${code}\n${fence}\n\n**Ready**`,
        }),
      );
      expect(source).toContain(`<code>{${JSON.stringify(code)}}</code>`);
      expect(source).not.toContain(fence);
      expect(source).toContain("**Ready**");
    }
  });

  it.each([
    ["> ~~~js", "> ", "> ~~~"],
    ["- ~~~js", "  ", "  ~~~"],
    ["> 1. ~~~js", ">    ", ">    ~~~"],
  ])("copies a nested code block starting with %s literally", (open, prefix, close) => {
    const code = 'const marker = "*value*";';
    const { source, title } = buildReplyPage(
      visible({
        kind: "text",
        text: [open, prefix + code, close, "", "**Ready**"].join("\n"),
      }),
    );
    expect(title).toBe("Reply");
    expect(source).toContain(`<code>{${JSON.stringify(code)}}</code>`);
    expect(source).not.toContain("~~~");
    expect(source).toContain("**Ready**");
  });

  it("uses only existing kit names so older importers and viewers can read the copy", () => {
    const { source, code } = buildReplyPage(
      visible({ kind: "text", text: "# Results\n\nWeekly totals" }, chart),
    );
    expect(source).not.toMatch(/\bPlot\b/);
    const exports: { default?: () => unknown } = {};
    const react = {
      createElement: (
        type: string,
        props: { heading?: string } | null,
        ...children: unknown[]
      ) => ({
        type,
        heading: props?.heading,
        children,
      }),
    };
    new Function("exports", "React", "Page", "Text", "Section", code)(
      exports,
      react,
      "Page",
      "Text",
      "Section",
    );
    const fallback = JSON.stringify(exports.default!());
    expect(fallback).toContain("Weekly totals");
    expect(fallback).toContain("Units");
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
