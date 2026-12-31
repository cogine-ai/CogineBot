import type { PageCommentInput, PageDetail } from "@rakazo/contracts";

export type PageSelection = { text: string; section: string };
export type PageCitation = PageSelection & {
  page: Pick<PageDetail, "id" | "version" | "title">;
  comment: string;
};

const singleLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The viewer can suggest a passage only. Identity and comments come from the host. */
export function pageCitationRequest(message: unknown): PageSelection | null {
  if (!message || typeof message !== "object") return null;
  const { type, text, section } = message as Record<string, unknown>;
  if (type !== "rakazo-page:cite" || typeof text !== "string" || text.length > 1200) return null;
  if (typeof section !== "string" || section.length > 100) return null;
  const clean = singleLine(text);
  return clean ? { text: clean, section: singleLine(section) } : null;
}

export function pageCommentInput({ page, section, text, comment }: PageCitation): PageCommentInput {
  return { pageId: page.id, version: page.version, section, text, comment };
}

export function citationKey({ page, section, text }: PageCitation) {
  return JSON.stringify([page.id, page.version, section, text]);
}

export function addPageCitation(items: PageCitation[], item: PageCitation) {
  const key = citationKey(item);
  const index = items.findIndex((entry) => citationKey(entry) === key);
  if (index >= 0) return { items, index };
  if (items.length >= 8) return null;
  return { items: [...items, item], index: items.length };
}

/** Quote every line supplied by the Page. Only user-authored notes sit outside blockquotes. */
export function withPageCitations(text: string, items: PageCitation[], currentPageId?: string) {
  if (!items.length) return text;
  const blocks = items.map(({ page, section, text: passage, comment }) => {
    const title = singleLine(page.title).replace(/[\\[\]]/g, "\\$&");
    const link = page.id === currentPageId ? "" : `[${title}](page:${page.id})`;
    const source = [link, `v${page.version}`, singleLine(section)].filter(Boolean).join(" · ");
    return [`> ${source}\n> ${singleLine(passage)}`, comment.trim()].filter(Boolean).join("\n\n");
  });
  return [text.trim(), ...blocks].filter(Boolean).join("\n\n");
}
