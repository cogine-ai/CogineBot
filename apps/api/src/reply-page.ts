import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { normalizePageTitle, PAGE_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import type { ReplyPageBlock } from "@rakazo/core";
import { replyPageBlocks, textBoundary } from "@rakazo/core";
import { parseMarkdown } from "@rakazo/core/markdown";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, lockMemberGrant, lockOwnedGroup } from "@rakazo/db";
import { checkPageSource } from "@rakazo/page-kit/validate";
import { visibleBotReply } from "./thread-message-pages.js";
import { assertPrivateBotMode, resolveChatAction } from "./thread-target.js";

// Insert user-visible strings as literals only. Parse objects as JSON so keys like
// "__proto__" stay data and chart contents can never become authored page code.
function literal(text: string) {
  return JSON.stringify(text)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

type MarkdownRoot = ReturnType<typeof parseMarkdown>;
type MarkdownBlock = MarkdownRoot["children"][number];
type MarkdownHeading = Extract<MarkdownBlock, { type: "heading" }>;
type MarkdownParagraph = Extract<MarkdownBlock, { type: "paragraph" }>;
type MarkdownPhrasing = MarkdownParagraph["children"][number];
type MarkdownList = Extract<MarkdownBlock, { type: "list" }>;
type MarkdownListItem = MarkdownList["children"][number];
type MarkdownTable = Extract<MarkdownBlock, { type: "table" }>;
type MarkdownBlockquote = Extract<MarkdownBlock, { type: "blockquote" }>;
type MarkdownFootnoteDefinition = Extract<MarkdownBlock, { type: "footnoteDefinition" }>;

type SectionNode = {
  depth: number;
  heading: string;
  children: Array<string | SectionNode>;
};

const MAX_NESTING_DEPTH = 16;
const INLINE_IMAGE_DATA_URL = /^data:image\/(?:png|gif|jpe?g|webp);base64,[a-z\d+/=]+$/i;
// Characters that PageKit's <Inline> pass re-parses when given raw string children.
const INLINE_MARKUP_TRIGGER = /[*_`]|(?:https?:\/\/|www\.)/i;
const HTML_LINE_BREAK = /^<br\s*\/?>$/i;
const HTML_COMMENT = /^<!--[\s\S]*-->$/;
const CALLOUT_ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]([ \t]+[^\r\n]+)?(?:\r?\n|$)/i;

const ALERT_TONES: Record<string, "info" | "success" | "warning" | "danger"> = {
  NOTE: "info",
  IMPORTANT: "info",
  TIP: "success",
  WARNING: "warning",
  CAUTION: "danger",
};

const CODE_BLOCK_STYLE =
  '{{overflowX:"auto",margin:0,padding:"0.75rem 1rem",borderRadius:"12px",background:"var(--rk-fill)",font:"0.875rem/1.5 ui-monospace,SFMono-Regular,Menlo,monospace"}}';
const BLOCKQUOTE_STYLE =
  '{{margin:0,paddingLeft:"1rem",borderLeft:"3px solid var(--rk-line)",display:"flex",flexDirection:"column",gap:"0.75rem"}}';
const LIST_FALLBACK_STYLE =
  '{{margin:0,paddingLeft:"1.5rem",display:"flex",flexDirection:"column",gap:"0.5rem"}}';

function normalizeIdentifier(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function safeLinkUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function phrasingToPlainText(nodes: readonly MarkdownPhrasing[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "inlineCode":
        out += node.value;
        break;
      case "break":
        out += " ";
        break;
      case "image":
      case "imageReference":
        out += node.alt ?? "";
        break;
      case "footnoteReference":
        out += `[${node.label ?? node.identifier}]`;
        break;
      case "html":
        out += HTML_LINE_BREAK.test(node.value.trim()) ? " " : node.value;
        break;
      default:
        if ("children" in node && Array.isArray(node.children)) {
          out += phrasingToPlainText(node.children as readonly MarkdownPhrasing[]);
        }
        break;
    }
  }
  return out;
}

function hasInteractiveOrMediaPhrasing(nodes: readonly MarkdownPhrasing[]): boolean {
  for (const node of nodes) {
    if (
      node.type === "link" ||
      node.type === "linkReference" ||
      node.type === "image" ||
      node.type === "imageReference" ||
      node.type === "footnoteReference"
    ) {
      return true;
    }
    if ("children" in node && Array.isArray(node.children)) {
      if (hasInteractiveOrMediaPhrasing(node.children as readonly MarkdownPhrasing[])) return true;
    }
  }
  return false;
}

function plainTextOf(nodes: readonly MarkdownPhrasing[], protectInline: boolean): string | null {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += node.value;
    } else if (node.type === "html") {
      const trimmed = node.value.trim();
      if (HTML_LINE_BREAK.test(trimmed)) return null;
      if (!HTML_COMMENT.test(trimmed)) out += node.value;
    } else {
      return null;
    }
  }
  if (protectInline && INLINE_MARKUP_TRIGGER.test(out)) return null;
  return out;
}

function compileTextChild(value: string, protectInline: boolean): string {
  if (!value) return "";
  return protectInline && INLINE_MARKUP_TRIGGER.test(value)
    ? `<span>{${literal(value)}}</span>`
    : `{${literal(value)}}`;
}

function compilePhrasingParts(
  nodes: readonly MarkdownPhrasing[],
  definitions: ReadonlyMap<string, string>,
  options: { protectInline: boolean; inLink: boolean },
): string[] {
  const parts: string[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        const piece = compileTextChild(node.value, options.protectInline);
        if (piece) parts.push(piece);
        break;
      }
      case "strong": {
        const inner = compilePhrasingParts(node.children, definitions, {
          protectInline: false,
          inLink: options.inLink,
        }).join("");
        if (inner) parts.push(`<strong>${inner}</strong>`);
        break;
      }
      case "emphasis": {
        const inner = compilePhrasingParts(node.children, definitions, {
          protectInline: false,
          inLink: options.inLink,
        }).join("");
        if (inner) parts.push(`<em>${inner}</em>`);
        break;
      }
      case "delete": {
        const inner = compilePhrasingParts(node.children, definitions, {
          protectInline: false,
          inLink: options.inLink,
        }).join("");
        if (inner) parts.push(`<del>${inner}</del>`);
        break;
      }
      case "inlineCode":
        parts.push(`<code className="rk-code">{${literal(node.value)}}</code>`);
        break;
      case "break":
        parts.push("<br />");
        break;
      case "html": {
        const trimmed = node.value.trim();
        if (HTML_LINE_BREAK.test(trimmed)) {
          parts.push("<br />");
        } else if (!HTML_COMMENT.test(trimmed)) {
          const piece = compileTextChild(node.value, options.protectInline);
          if (piece) parts.push(piece);
        }
        break;
      }
      case "link":
      case "linkReference": {
        const rawUrl =
          node.type === "link"
            ? node.url
            : (definitions.get(normalizeIdentifier(node.identifier)) ?? "");
        const safeUrl = options.inLink ? undefined : safeLinkUrl(rawUrl);
        if (safeUrl) {
          const inner = compilePhrasingParts(node.children, definitions, {
            protectInline: false,
            inLink: true,
          }).join("");
          parts.push(
            `<TextLink href={${literal(safeUrl)}}>${inner || `{${literal(safeUrl)}}`}</TextLink>`,
          );
        } else {
          const inner = compilePhrasingParts(node.children, definitions, options);
          if (inner.length) parts.push(...inner);
          else if (rawUrl) parts.push(compileTextChild(rawUrl, options.protectInline));
        }
        break;
      }
      case "image":
      case "imageReference": {
        if (node.alt) {
          const piece = compileTextChild(node.alt, options.protectInline);
          if (piece) parts.push(piece);
        }
        break;
      }
      case "footnoteReference":
        parts.push(`<sup>{${literal(`[${node.label ?? node.identifier}]`)}}</sup>`);
        break;
      default:
        break;
    }
  }
  return parts;
}

function compilePhrasingExpression(
  nodes: readonly MarkdownPhrasing[],
  definitions: ReadonlyMap<string, string>,
  protectInline: boolean,
): string {
  const plain = plainTextOf(nodes, protectInline);
  if (plain !== null) return literal(plain);
  const parts = compilePhrasingParts(nodes, definitions, { protectInline, inLink: false });
  if (parts.length === 0) return literal("");
  if (parts.length === 1 && parts[0]!.startsWith("<")) return parts[0]!;
  return `<>${parts.join("")}</>`;
}

function compileParagraphListExpression(
  paragraphs: readonly MarkdownParagraph[],
  definitions: ReadonlyMap<string, string>,
  protectInline: boolean,
): string {
  if (paragraphs.length === 1) {
    return compilePhrasingExpression(paragraphs[0]!.children, definitions, protectInline);
  }
  const combined: string[] = [];
  for (const paragraph of paragraphs) {
    const parts = compilePhrasingParts(paragraph.children, definitions, {
      protectInline,
      inLink: false,
    });
    if (!parts.length) continue;
    if (combined.length) combined.push("<br /><br />");
    combined.push(...parts);
  }
  if (combined.length === 0) return literal("");
  if (combined.length === 1 && combined[0]!.startsWith("<")) return combined[0]!;
  return `<>${combined.join("")}</>`;
}

function compileCodeBlock(value: string): string {
  return `<div><pre style=${CODE_BLOCK_STYLE}><code>{${literal(value)}}</code></pre></div>`;
}

function compileParagraph(
  node: MarkdownParagraph,
  definitions: ReadonlyMap<string, string>,
): string | null {
  if (node.children.length === 1) {
    const only = node.children[0]!;
    if (only.type === "image" || only.type === "imageReference") {
      const url =
        only.type === "image"
          ? only.url
          : (definitions.get(normalizeIdentifier(only.identifier)) ?? "");
      const alt = only.alt ?? "";
      if (INLINE_IMAGE_DATA_URL.test(url)) {
        return `<Image src={${literal(url)}} alt={${literal(alt)}} fit="contain" />`;
      }
      const safeUrl = safeLinkUrl(url);
      if (safeUrl) {
        return `<Text><TextLink href={${literal(safeUrl)}}>{${literal(alt || safeUrl)}}</TextLink></Text>`;
      }
      if (alt.trim()) return `<Text>${compileTextChild(alt, true)}</Text>`;
      return null;
    }
  }
  const inner = compilePhrasingParts(node.children, definitions, {
    protectInline: true,
    inLink: false,
  }).join("");
  return inner ? `<Text>${inner}</Text>` : null;
}

function compileTable(
  node: MarkdownTable,
  definitions: ReadonlyMap<string, string>,
): string | null {
  const [headerRow, ...bodyRows] = node.children;
  if (!headerRow) return null;
  const columns = headerRow.children.map((cell) =>
    compilePhrasingExpression(cell.children, definitions, false),
  );
  const rows = bodyRows.map(
    (row) =>
      `[${row.children
        .map((cell) => compilePhrasingExpression(cell.children, definitions, false))
        .join(", ")}]`,
  );
  const hasExplicitAlign =
    node.align?.some((align) => align === "left" || align === "right" || align === "center") ??
    false;
  const alignProp = hasExplicitAlign
    ? ` align={[${(node.align ?? [])
        .map((align) =>
          literal(
            align === "left"
              ? "start"
              : align === "right"
                ? "end"
                : align === "center"
                  ? "center"
                  : "auto",
          ),
        )
        .join(", ")}]}`
    : "";
  return `<Table columns={[${columns.join(", ")}]} rows={[${rows.join(", ")}]}${alignProp} />`;
}

function isSimpleKitList(list: MarkdownList, ordered: boolean, depth: number): boolean {
  if (depth >= MAX_NESTING_DEPTH) return false;
  if (Boolean(list.ordered) !== ordered) return false;
  if (ordered && list.start != null && list.start !== 1) return false;
  for (const item of list.children) {
    if (typeof item.checked === "boolean") return false;
    let seenNestedList = false;
    for (const child of item.children) {
      if (child.type === "paragraph") {
        if (seenNestedList) return false;
      } else if (child.type === "list") {
        if (!isSimpleKitList(child, ordered, depth + 1)) return false;
        seenNestedList = true;
      } else {
        return false;
      }
    }
  }
  return true;
}

function isChecklist(list: MarkdownList): boolean {
  if (list.ordered || list.children.length === 0) return false;
  return list.children.every(
    (item) =>
      typeof item.checked === "boolean" &&
      item.children.every((child) => child.type === "paragraph"),
  );
}

function compileKitListItems(
  items: readonly MarkdownListItem[],
  definitions: ReadonlyMap<string, string>,
): string[] {
  const compiled: string[] = [];
  for (const item of items) {
    const paragraphs: MarkdownParagraph[] = [];
    const nested: string[] = [];
    for (const child of item.children) {
      if (child.type === "paragraph") paragraphs.push(child);
      else if (child.type === "list") {
        nested.push(...compileKitListItems(child.children, definitions));
      }
    }
    if (paragraphs.length === 1 && nested.length === 0) {
      const plain = plainTextOf(paragraphs[0]!.children, true);
      if (plain !== null) {
        compiled.push(literal(plain));
        continue;
      }
    }
    const textExpr = paragraphs.length
      ? compileParagraphListExpression(paragraphs, definitions, true)
      : literal("");
    if (nested.length > 0) {
      compiled.push(`{ text: ${textExpr}, items: [${nested.join(", ")}] }`);
    } else {
      compiled.push(`{ text: ${textExpr} }`);
    }
  }
  return compiled;
}

function blockToPlainText(node: MarkdownBlock): string {
  switch (node.type) {
    case "code":
      return node.value;
    case "html":
      return HTML_COMMENT.test(node.value.trim()) ? "" : node.value;
    case "thematicBreak":
    case "definition":
      return "";
    case "paragraph":
    case "heading":
      return phrasingToPlainText(node.children);
    case "blockquote":
    case "footnoteDefinition":
      return node.children.map(blockToPlainText).filter(Boolean).join("\n");
    case "list":
      return node.children
        .map((item) => item.children.map(blockToPlainText).filter(Boolean).join(" "))
        .filter(Boolean)
        .join("\n");
    case "table":
      return node.children
        .map((row) => row.children.map((cell) => phrasingToPlainText(cell.children)).join(" | "))
        .join("\n");
    default:
      return "";
  }
}

function compileList(
  node: MarkdownList,
  definitions: ReadonlyMap<string, string>,
  depth: number,
): string | null {
  if (node.children.length === 0) return null;
  if (depth >= MAX_NESTING_DEPTH) {
    const plain = blockToPlainText(node).trim();
    return plain ? `<Text>${compileTextChild(plain, true)}</Text>` : null;
  }
  if (isChecklist(node)) {
    const items = node.children.map((item) => {
      const paragraphs = item.children.filter(
        (child): child is MarkdownParagraph => child.type === "paragraph",
      );
      const textExpr = compileParagraphListExpression(paragraphs, definitions, true);
      return `{ text: ${textExpr}, done: ${item.checked ? "true" : "false"} }`;
    });
    return `<Checklist items={[${items.join(", ")}]} />`;
  }
  const ordered = Boolean(node.ordered);
  if (isSimpleKitList(node, ordered, depth)) {
    const items = compileKitListItems(node.children, definitions);
    if (!items.length) return null;
    const tag = ordered ? "NumberedList" : "BulletList";
    return `<${tag} items={[${items.join(", ")}]} />`;
  }
  const tag = ordered ? "ol" : "ul";
  const startProp =
    ordered && node.start != null && node.start !== 1 ? ` start={${node.start}}` : "";
  const items = node.children
    .map((item) => {
      const children = item.children
        .map((child) => compileNestedBlock(child, definitions, depth + 1))
        .filter((piece): piece is string => Boolean(piece));
      if (!children.length) return "";
      if (typeof item.checked === "boolean") {
        return `<li style={{listStyle:"none"}}><div style={{display:"flex",alignItems:"flex-start",gap:"0.5rem"}}><Checkbox value={${item.checked ? "true" : "false"}} /><div style={{minWidth:0,flex:1,display:"flex",flexDirection:"column",gap:"0.5rem"}}>${children.join("")}</div></div></li>`;
      }
      return `<li>${children.join("")}</li>`;
    })
    .filter(Boolean);
  return items.length
    ? `<${tag}${startProp} style=${LIST_FALLBACK_STYLE}>${items.join("")}</${tag}>`
    : null;
}

function extractCalloutAlert(paragraphs: readonly MarkdownParagraph[]) {
  const first = paragraphs[0];
  const firstChild = first?.children[0];
  if (!first || firstChild?.type !== "text") return null;
  const match = CALLOUT_ALERT.exec(firstChild.value);
  if (!match) return null;
  const tone = ALERT_TONES[match[1]!.toUpperCase()];
  if (!tone) return null;
  const headingLine = match[2]?.trim() || "";
  const remainder = firstChild.value.slice(match[0].length);
  const trailingChildren = first.children.slice(1);
  const endedLine = /\r?\n$/.test(match[0]);
  const hasRest = endedLine
    ? Boolean(remainder || trailingChildren.length || paragraphs.length > 1)
    : trailingChildren.length === 0 && paragraphs.length > 1;
  // Treat text on the marker line as a lead only when body content follows on later lines.
  const lead = headingLine && hasRest ? headingLine : undefined;
  const bodyPrefix = !lead && headingLine ? headingLine : "";
  const bodyText = bodyPrefix ? `${bodyPrefix}${remainder}` : remainder;
  const nextChildren: MarkdownPhrasing[] = bodyText
    ? [{ ...firstChild, value: bodyText }, ...trailingChildren]
    : trailingChildren;
  const nextParagraphs: MarkdownParagraph[] = nextChildren.length
    ? [{ ...first, children: nextChildren }, ...paragraphs.slice(1)]
    : paragraphs.slice(1);
  return { tone, lead, paragraphs: nextParagraphs };
}

function compileBlockquote(
  node: MarkdownBlockquote,
  definitions: ReadonlyMap<string, string>,
  depth: number,
): string | null {
  if (node.children.length === 0) return null;
  if (node.children.every((child): child is MarkdownParagraph => child.type === "paragraph")) {
    const alert = extractCalloutAlert(node.children);
    const paragraphs = alert ? alert.paragraphs : node.children;
    const bodyParts: string[] = [];
    for (const paragraph of paragraphs) {
      const parts = compilePhrasingParts(paragraph.children, definitions, {
        protectInline: true,
        inLink: false,
      });
      if (!parts.length) continue;
      if (bodyParts.length) bodyParts.push("<br /><br />");
      bodyParts.push(...parts);
    }
    const body = bodyParts.join("");
    if (alert) {
      const leadProp = alert.lead ? ` lead={${literal(alert.lead)}}` : "";
      if (body) return `<Callout tone={${literal(alert.tone)}}${leadProp}>${body}</Callout>`;
      return alert.lead ? `<Callout tone={${literal(alert.tone)}}${leadProp} />` : null;
    }
    return body ? `<Callout>${body}</Callout>` : null;
  }
  if (depth >= MAX_NESTING_DEPTH) {
    const plain = blockToPlainText(node).trim();
    return plain ? `<Callout>${compileTextChild(plain, true)}</Callout>` : null;
  }
  const inner = node.children
    .map((child) => compileNestedBlock(child, definitions, depth + 1))
    .filter((piece): piece is string => Boolean(piece));
  return inner.length
    ? `<blockquote style=${BLOCKQUOTE_STYLE}>${inner.join("")}</blockquote>`
    : null;
}

function compileNestedBlock(
  node: MarkdownBlock,
  definitions: ReadonlyMap<string, string>,
  depth: number,
): string | null {
  switch (node.type) {
    case "paragraph":
      return compileParagraph(node, definitions);
    case "heading": {
      const inner = compilePhrasingParts(node.children, definitions, {
        protectInline: false,
        inLink: false,
      }).join("");
      return inner ? `<p style={{margin:0,fontWeight:600}}>${inner}</p>` : null;
    }
    case "code":
      return compileCodeBlock(node.value);
    case "table":
      return compileTable(node, definitions);
    case "list":
      return compileList(node, definitions, depth);
    case "blockquote":
      return compileBlockquote(node, definitions, depth);
    case "thematicBreak":
      return "<Divider />";
    case "html": {
      const trimmed = node.value.trim();
      if (!trimmed || HTML_COMMENT.test(trimmed)) return null;
      return `<Text>${compileTextChild(node.value, true)}</Text>`;
    }
    case "definition":
    case "footnoteDefinition":
      return null;
    default:
      return null;
  }
}

function compileFootnote(
  node: MarkdownFootnoteDefinition,
  definitions: ReadonlyMap<string, string>,
): string | null {
  const label = `[${node.label ?? node.identifier}] `;
  const paragraphs = node.children.filter(
    (child): child is MarkdownParagraph => child.type === "paragraph",
  );
  if (paragraphs.length === node.children.length && paragraphs.length > 0) {
    const bodyParts: string[] = [];
    for (const paragraph of paragraphs) {
      const parts = compilePhrasingParts(paragraph.children, definitions, {
        protectInline: true,
        inLink: false,
      });
      if (!parts.length) continue;
      if (bodyParts.length) bodyParts.push("<br /><br />");
      bodyParts.push(...parts);
    }
    return bodyParts.length
      ? `<Footnote>{${literal(label)}}${bodyParts.join("")}</Footnote>`
      : null;
  }
  const plain = blockToPlainText(node).trim();
  return plain ? `<Footnote>{${literal(label)}}${compileTextChild(plain, true)}</Footnote>` : null;
}

function serializeNodes(nodes: readonly (string | SectionNode)[], indent: string): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    if (typeof node === "string") {
      lines.push(`${indent}${node}`);
      continue;
    }
    if (node.children.length === 0) {
      lines.push(`${indent}<Section heading={${literal(node.heading)}} />`);
      continue;
    }
    lines.push(`${indent}<Section heading={${literal(node.heading)}}>`);
    lines.push(...serializeNodes(node.children, `${indent}  `));
    lines.push(`${indent}</Section>`);
  }
  return lines;
}

type ParsedReplyBlock =
  | { kind: "chart"; block: Extract<ReplyPageBlock, { kind: "chart" }> }
  | { kind: "text"; children: MarkdownBlock[] };

function findDocumentHeading(
  parsedBlocks: readonly ParsedReplyBlock[],
): MarkdownHeading | undefined {
  let firstHeading: MarkdownHeading | undefined;
  for (const entry of parsedBlocks) {
    if (entry.kind !== "text") continue;
    for (const child of entry.children) {
      if (child.type !== "heading") continue;
      if (!firstHeading) {
        if (child.depth > 2) return undefined;
        firstHeading = child;
        continue;
      }
      if (child.depth <= firstHeading.depth) return undefined;
    }
  }
  return firstHeading && normalizePageTitle(phrasingToPlainText(firstHeading.children))
    ? firstHeading
    : undefined;
}

export function buildReplyPage(blocks: readonly ReplyPageBlock[]) {
  if (!blocks.length) throw new ORPCError("BAD_REQUEST");

  const definitions = new Map<string, string>();
  const footnotes: MarkdownFootnoteDefinition[] = [];
  const parsedBlocks: ParsedReplyBlock[] = blocks.map((block) => {
    if (block.kind !== "text") return { kind: "chart" as const, block };
    const root = parseMarkdown(block.text);
    for (const child of root.children) {
      if (child.type === "definition") {
        const key = normalizeIdentifier(child.identifier);
        if (!definitions.has(key)) definitions.set(key, child.url);
      } else if (child.type === "footnoteDefinition") {
        footnotes.push(child);
      }
    }
    return { kind: "text" as const, children: root.children };
  });

  const firstParsed = parsedBlocks[0];
  let leadNode: MarkdownHeading | MarkdownParagraph | undefined;
  let rawHeading = "";
  let canConsumeLead = false;

  if (firstParsed?.kind === "text") {
    const firstContentIndex = firstParsed.children.findIndex(
      (child) => child.type !== "definition" && child.type !== "footnoteDefinition",
    );
    const firstContent =
      firstContentIndex >= 0 ? firstParsed.children[firstContentIndex] : undefined;
    if (firstContent?.type === "heading") {
      leadNode = firstContent;
      rawHeading = phrasingToPlainText(firstContent.children);
      // Consume H1, or a leading H2+ only when no peer/higher heading follows it.
      const hasPeerOrHigherHeading =
        firstContent.depth > 1 &&
        parsedBlocks.some(
          (entry, blockIndex) =>
            entry.kind === "text" &&
            entry.children.some(
              (child, childIndex) =>
                (blockIndex > 0 || childIndex > firstContentIndex) &&
                child.type === "heading" &&
                child.depth <= firstContent.depth,
            ),
        );
      canConsumeLead = !hasPeerOrHigherHeading;
    } else if (firstContent?.type === "paragraph") {
      const documentHeading = findDocumentHeading(parsedBlocks);
      if (documentHeading) {
        // Prefer the reply's unique H1/H2 title and keep the opening transition paragraph intact.
        leadNode = documentHeading;
        rawHeading = phrasingToPlainText(documentHeading.children);
        canConsumeLead = true;
      } else {
        const plain = phrasingToPlainText(firstContent.children);
        const firstLine = plain.split(/\r?\n/, 1)[0] ?? "";
        rawHeading = firstLine;
        if (
          !/\r?\n/.test(plain) &&
          firstLine.trim().length > 0 &&
          firstLine.trim().length <= 80 &&
          !hasInteractiveOrMediaPhrasing(firstContent.children)
        ) {
          leadNode = firstContent;
          canConsumeLead = true;
        }
      }
    }
  }

  const chart = blocks.find((block) => block.kind === "chart");
  const plotTitle = typeof chart?.spec.title === "string" ? chart.spec.title : chart?.name;
  const label = normalizePageTitle(rawHeading || plotTitle || "") || "Reply";
  const title = label.slice(0, textBoundary(label, PAGE_TITLE_MAX_LENGTH)).trim() || "Reply";
  const consumedLead = canConsumeLead && label === title ? leadNode : undefined;

  const rootSection: SectionNode = { depth: 0, heading: "", children: [] };
  const sectionStack: SectionNode[] = [rootSection];
  const pushBlock = (jsx: string | null) => {
    if (jsx) sectionStack[sectionStack.length - 1]!.children.push(jsx);
  };

  for (const entry of parsedBlocks) {
    if (entry.kind === "chart") {
      const { block } = entry;
      const payload = JSON.stringify({ spec: block.spec, data: block.data });
      const caption = typeof block.spec.title === "string" ? block.spec.title : block.name;
      // Older importers understand Section and older viewers still render its heading.
      pushBlock(`<Section heading={${literal(caption)}} plot={JSON.parse(${literal(payload)})} />`);
      continue;
    }
    for (const node of entry.children) {
      if (node === consumedLead) continue;
      if (node.type === "heading") {
        const headingText = normalizePageTitle(phrasingToPlainText(node.children));
        if (!headingText) continue;
        while (
          sectionStack.length > 1 &&
          sectionStack[sectionStack.length - 1]!.depth >= node.depth
        ) {
          sectionStack.pop();
        }
        const section: SectionNode = { depth: node.depth, heading: headingText, children: [] };
        sectionStack[sectionStack.length - 1]!.children.push(section);
        sectionStack.push(section);
        continue;
      }
      pushBlock(compileNestedBlock(node, definitions, 0));
    }
  }

  for (const footnote of footnotes) {
    const compiled = compileFootnote(footnote, definitions);
    if (compiled) rootSection.children.push(compiled);
  }

  const bodyLines = serializeNodes(rootSection.children, "    ");
  const source = `export default function Reply() {
  return <Page title={${literal(title)}}>${bodyLines.length ? `\n${bodyLines.join("\n")}\n  ` : ""}</Page>;
}`;
  const check = checkPageSource(source);
  if (!check.ok)
    throw new ORPCError("BAD_REQUEST", { message: "This reply cannot be saved as a page." });
  return { title, source, code: check.code };
}

export async function createReplyPage(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    botId?: string;
    groupId?: string;
    memberGrant?: string;
    messageId: string;
    includeCharts: boolean;
    clientNonce: string;
  },
) {
  const target = await resolveChatAction(prisma, actor, input);
  return prisma.$transaction(async (tx) => {
    if (target.kind === "group") {
      await lockOwnedGroup(tx, actor, target.groupId);
    } else if (target.memberGrant) {
      await lockMemberGrant(tx, actor, target.threadId, target.memberGrant);
    } else {
      const [thread] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM threads WHERE id=${target.threadId} AND "spaceId"=${actor.spaceId}
          AND "userId"=${actor.userId} AND "botId"=${target.botId} FOR SHARE`;
      if (!thread) throw new IsolationError();
      await assertPrivateBotMode(tx, target.botId);
    }
    const reply = await visibleBotReply(tx, target.threadId, input.messageId);
    const blocks = reply && replyPageBlocks(reply);
    if (!blocks?.length) throw new ORPCError("NOT_FOUND");
    if (blocks.some((block) => block.kind === "chart") !== input.includeCharts)
      throw new ORPCError("CONFLICT", { message: "Confirm the current reply before copying." });
    const version = buildReplyPage(blocks);
    // The same confirmed operation may be delivered twice after a lost response.
    // Scope its ID to this reader and reply, and repeat the access checks above on every retry.
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          actor.spaceId,
          actor.userId,
          target.threadId,
          input.messageId,
          input.clientNonce,
        ]),
      )
      .digest("hex");
    const page = {
      id,
      spaceId: actor.spaceId,
      userId: actor.userId,
      // A member's private copy must not be attached to another owner's bot.
      botId: target.kind === "bot" && !target.memberGrant ? target.botId : null,
      groupId: target.kind === "group" ? target.groupId : null,
      title: version.title,
      visibility: "private",
    };
    const inserted = await tx.page.createMany({ data: [page], skipDuplicates: true });
    if (inserted.count) {
      await tx.pageVersion.create({ data: { pageId: id, version: 1, ...version } });
    } else {
      // Never reopen a changed or published page as a new private snapshot.
      const sameCopy = await tx.page.findFirst({
        where: {
          ...page,
          currentVersion: 1,
          shareRevision: 0,
          versions: { some: { version: 1, source: version.source } },
        },
        select: { id: true },
      });
      if (!sameCopy) throw new ORPCError("CONFLICT");
    }
    return { id };
  });
}
