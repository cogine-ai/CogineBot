import { describe, expect, it } from "vitest";
import { markdownLinks } from "./markdown-links.js";

const pullRequest = "https://github.com/fixture/repo/pull/21";

describe("markdown link destinations", () => {
  it.each([
    `[Changes](${pullRequest})`,
    `<${pullRequest}>`,
    `Review <a href='${pullRequest}'>changes</a>.`,
    `<div><a class="link" href="${pullRequest}">Changes</a></div>`,
  ])("reads the link destination from %s", (source) => {
    expect([...markdownLinks(source)]).toEqual([pullRequest]);
  });

  it("uses the destination of an HTML anchor whose label looks like another link", () => {
    const other = "https://example.com";
    expect([...markdownLinks(`<a href="${other}">${pullRequest}</a>`)]).toEqual([other]);
  });

  it.each([
    `\`<a href='${pullRequest}'>Code</a>\``,
    `\`\`\`html\n<a href='${pullRequest}'>Code</a>\n\`\`\``,
    `<code><a href='${pullRequest}'>Code</a></code>`,
    `<pre><code><a href='${pullRequest}'>Code</a></code></pre>`,
    `<!-- <a href='${pullRequest}'>Hidden</a> -->`,
    `<script>"<a href='${pullRequest}'>Not a link</a>"</script>`,
    "#21 and fixture/repo#21",
  ])("ignores %s", (source) => {
    expect([...markdownLinks(source)]).toEqual([]);
  });
});
