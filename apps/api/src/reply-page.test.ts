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
      expect(source).toContain('<strong>{"Ready"}</strong>');
      expect(checkPageSource(source)).toMatchObject({ ok: true });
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
    expect(source).toContain('<strong>{"Ready"}</strong>');
    expect(checkPageSource(source)).toMatchObject({ ok: true });
  });

  it("compiles headings, GFM tables, lists, callouts, dividers, links and charts to native kit components", () => {
    const markdown = [
      "# 市场周报",
      "",
      "今日**核心结论**如下，详见 [完整报告](https://example.com/report) 与 [参考][ref]。",
      "",
      "## 核心指标（`Q4`）",
      "",
      "### 板块表现",
      "",
      "| 板块 | 占比 | 同比变化 | 规则说明 |",
      "| :--- | :---: | ---: | :--- |",
      "| 科技 | 42.5% | +12.3% | **领涨**，`a \\| b` 管道转义 |",
      "| 消费 | 28.0% | -1.2% | 稳健<br>含[公告](https://example.com/notice) |",
      "",
      "### 行动建议",
      "",
      "- 关注高景气赛道",
      "  - 算力基础设施",
      "- 控制单票仓位",
      "",
      "1. 复核持仓",
      "2. 跟踪财报",
      "",
      "- [x] 完成数据核对",
      "- [ ] 发布下周展望",
      "",
      "> [!WARNING] 注意波动风险",
      "> 以上数据截至收盘。",
      "",
      "> 常规引用段落，含 *斜体* 与 ~~旧结论~~。",
      "",
      "---",
      "",
      "```ts",
      "const ratio = 0.425;",
      "```",
      "",
      "补充说明[^1]。",
      "",
      "[ref]: https://example.com/ref",
      "[^1]: 公开口径汇总。",
    ].join("\n");

    const { title, source } = buildReplyPage(
      visible(
        { kind: "text", text: markdown },
        {
          kind: "image",
          artifactId: "img-1",
          name: "chart.png",
          mimeType: "image/png",
        },
        chart,
      ),
    );

    expect(title).toBe("市场周报");
    expect(source).toContain('<Section heading={"核心指标（Q4）"}>');
    expect(source).toContain('<Section heading={"板块表现"}>');
    expect(source).toContain('<Section heading={"行动建议"}>');
    expect(source).toContain("<Table ");
    expect(source).toContain('align={["start", "center", "end", "start"]}');
    expect(source).toContain('{"a | b"}');
    expect(source).toContain("<br />");
    expect(source).toContain('<TextLink href={"https://example.com/report"}>');
    expect(source).toContain('<TextLink href={"https://example.com/ref"}>');
    expect(source).toContain("<BulletList ");
    expect(source).toContain("<NumberedList ");
    expect(source).toContain("<Checklist ");
    expect(source).toContain('<Callout tone={"warning"} lead={"注意波动风险"}>');
    expect(source).toContain("<Callout>");
    expect(source).toContain("<del>");
    expect(source).toContain("<Divider />");
    expect(source).toContain("<Footnote>");
    expect(source).toContain("plot={JSON.parse(");
    // Raw Markdown block markers and chat image attachments must not leak into page source.
    expect(source).not.toMatch(/###|## |\|---|\| :---|img-1|chart\.png/);
    expect(source).not.toContain("**核心结论**");
    expect(checkPageSource(source)).toMatchObject({ ok: true });
  });

  it("keeps symmetric sections for peer ### headings and never slices a leading table into the title", () => {
    const peerSections = buildReplyPage(
      visible({
        kind: "text",
        text: "### 1. 概览\n\n摘要内容。\n\n### 2. 对比\n\n更多内容。",
      }),
    );
    expect(peerSections.title).toBe("1. 概览");
    expect(peerSections.source).toContain('<Section heading={"1. 概览"}>');
    expect(peerSections.source).toContain('<Section heading={"2. 对比"}>');
    expect(peerSections.source).not.toContain("###");
    expect(checkPageSource(peerSections.source)).toMatchObject({ ok: true });

    const leadingTable = buildReplyPage(
      visible({
        kind: "text",
        text: "| Metric | Value |\n| --- | ---: |\n| Latency | 42ms |",
      }),
    );
    expect(leadingTable.title).toBe("Reply");
    expect(leadingTable.source).toContain('columns={["Metric", "Value"]}');
    expect(leadingTable.source).toContain('rows={[["Latency", "42ms"]]}');
    expect(checkPageSource(leadingTable.source)).toMatchObject({ ok: true });
  });

  it("prefers a unique H1 or H2 heading after a transition paragraph and preserves paragraph fallbacks", () => {
    const withH2 = buildReplyPage(
      visible({
        kind: "text",
        text: [
          "定时任务已创建，以下为首次跨资产简报：",
          "",
          "## 全球跨资产早间核查（2026-12-26）",
          "",
          "### 股票",
          "",
          "股票摘要。",
          "",
          "### 债券",
          "",
          "债券摘要。",
        ].join("\n"),
      }),
    );
    expect(withH2.title).toBe("全球跨资产早间核查（2026-12-26）");
    expect(withH2.source).toContain('<Text>{"定时任务已创建，以下为首次跨资产简报："}</Text>');
    expect(withH2.source).not.toContain('<Section heading={"全球跨资产早间核查（2026-12-26）"}>');
    expect(withH2.source).toContain('<Section heading={"股票"}>');
    expect(withH2.source).toContain('<Section heading={"债券"}>');
    expect(checkPageSource(withH2.source)).toMatchObject({ ok: true });

    const withH1 = buildReplyPage(
      visible({
        kind: "text",
        text: "任务已完成，结果如下：\n\n# 季度复盘报告\n\n## 核心结论\n\n增长稳健。",
      }),
    );
    expect(withH1.title).toBe("季度复盘报告");
    expect(withH1.source).toContain('<Text>{"任务已完成，结果如下："}</Text>');
    expect(withH1.source).not.toContain('<Section heading={"季度复盘报告"}>');
    expect(withH1.source).toContain('<Section heading={"核心结论"}>');
    expect(checkPageSource(withH1.source)).toMatchObject({ ok: true });

    const withPeerH2 = buildReplyPage(
      visible({
        kind: "text",
        text: "以下是两点补充：\n\n## 1. 宏观\n\n内容一。\n\n## 2. 行业\n\n内容二。",
      }),
    );
    expect(withPeerH2.title).toBe("以下是两点补充：");
    expect(withPeerH2.source).not.toContain('<Text>{"以下是两点补充："}</Text>');
    expect(withPeerH2.source).toContain('<Section heading={"1. 宏观"}>');
    expect(withPeerH2.source).toContain('<Section heading={"2. 行业"}>');
    expect(checkPageSource(withPeerH2.source)).toMatchObject({ ok: true });

    const plainParagraph = buildReplyPage(
      visible({
        kind: "text",
        text: "简短结论\n\n正文第一段。",
      }),
    );
    expect(plainParagraph.title).toBe("简短结论");
    expect(plainParagraph.source).not.toContain('<Text>{"简短结论"}</Text>');
    expect(plainParagraph.source).toContain('<Text>{"正文第一段。"}</Text>');
    expect(checkPageSource(plainParagraph.source)).toMatchObject({ ok: true });
  });

  it("preserves task completion states in fallback lists with nested items or mixed bullets", () => {
    const { source } = buildReplyPage(
      visible({
        kind: "text",
        text: [
          "# Checklist",
          "",
          "- [x] Ship compiler",
          "  - Verify tables",
          "- [ ] Add follow-up",
          "  ```ts",
          "  const done = false;",
          "  ```",
          "- Plain note",
        ].join("\n"),
      }),
    );
    expect(source).toContain("<Checkbox value={true} />");
    expect(source).toContain("<Checkbox value={false} />");
    expect(source).toContain("Ship compiler");
    expect(source).toContain("Verify tables");
    expect(source).toContain("Plain note");
    expect(checkPageSource(source)).toMatchObject({ ok: true });
  });

  it("enforces static Page media and link safety boundaries", () => {
    const pngData = "data:image/png;base64,iVBORw0KGgo=";
    const svgData = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const { source } = buildReplyPage(
      visible({
        kind: "text",
        text: [
          "# Safety",
          "",
          `![inline png](${pngData})`,
          "",
          `![inline svg](${svgData})`,
          "",
          "![external](https://cdn.example.com/pic.png)",
          "",
          "[bad link](javascript:alert(1)) and \\*escaped\\*",
        ].join("\n"),
      }),
    );
    expect(source).toContain(
      `<Image src={${JSON.stringify(pngData)}} alt={"inline png"} fit="contain" />`,
    );
    expect(source).not.toContain("data:image/svg+xml");
    expect(source).not.toContain('<Image src={"https://');
    expect(source).toContain('<TextLink href={"https://cdn.example.com/pic.png"}>');
    expect(source).not.toContain("javascript:");
    expect(source).toContain('<span>{" and *escaped*"}</span>');
    expect(checkPageSource(source)).toMatchObject({ ok: true });
  });

  it("handles malicious characters across headings, tables, lists and blockquotes safely", () => {
    const hostile = "</Table></Text><Button onClick={run} /><script>alert(1)</script>\u2028\\`";
    const deepQuotes = `${"> ".repeat(22)}Deep note`;
    const { source } = buildReplyPage([
      {
        kind: "text",
        text: [
          `## ${hostile}`,
          "",
          `| Col | ${hostile} |`,
          "| --- | --- |",
          `| ${hostile} | \`${hostile}\` |`,
          "",
          `- ${hostile}`,
          "",
          `> ${hostile}`,
          "",
          deepQuotes,
        ].join("\n"),
      },
    ]);
    expect(source).not.toMatch(/<Button|<script>|<\/script>|<\/Table>/);
    expect(checkPageSource(source)).toMatchObject({ ok: true });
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
