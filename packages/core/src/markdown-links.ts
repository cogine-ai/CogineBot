import { raw } from "hast-util-raw";
import { toHast } from "mdast-util-to-hast";
import { parseMarkdown } from "./markdown.js";

type HtmlNode = {
  type: string;
  tagName?: string;
  properties?: { href?: unknown };
  children?: HtmlNode[];
};

const markdownLink = "markdownLink";
const nonLinkContainers = new Set([
  "code",
  "pre",
  "script",
  "style",
  "textarea",
  "template",
  "svg",
  "math",
]);

function preserveMarkdownLinks(node: HtmlNode) {
  if (node.type === "element" && node.tagName === "a") {
    // A GFM autolink inside an HTML anchor's label must not become a sibling
    // anchor when the HTML parser repairs nested anchors.
    node.type = markdownLink;
    return;
  }
  for (const child of node.children ?? []) preserveMarkdownLinks(child);
}

function* linkDestinations(node: HtmlNode): Iterable<string> {
  if (node.type === markdownLink || (node.type === "element" && node.tagName === "a")) {
    const href = node.properties?.href;
    if (typeof href === "string") yield href;
    return;
  }
  if (node.tagName && nonLinkContainers.has(node.tagName)) return;
  for (const child of node.children ?? []) yield* linkDestinations(child);
}

export function markdownLinks(markdown: string): Iterable<string> {
  const tree = toHast(parseMarkdown(markdown), { allowDangerousHtml: true });
  preserveMarkdownLinks(tree);
  return linkDestinations(raw(tree, { passThrough: [markdownLink] }));
}
