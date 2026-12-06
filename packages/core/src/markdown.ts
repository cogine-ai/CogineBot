import { toHast } from "mdast-util-to-hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);

export function parseMarkdown(markdown: string) {
  return parser.parse(markdown);
}

type HtmlNode = {
  type: string;
  tagName?: string;
  properties?: { href?: unknown };
  children?: HtmlNode[];
};

function* linkDestinations(node: HtmlNode): Iterable<string> {
  const href = node.properties?.href;
  if (node.type === "element" && node.tagName === "a" && typeof href === "string") yield href;
  for (const child of node.children ?? []) yield* linkDestinations(child);
}

export function markdownLinks(markdown: string): Iterable<string> {
  return linkDestinations(toHast(parseMarkdown(markdown)));
}
