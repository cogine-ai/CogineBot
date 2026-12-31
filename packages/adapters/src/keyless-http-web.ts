import { Readability } from "@mozilla/readability";
import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { RoutineWebpageUrl } from "@rakazo/contracts";
import { JSDOM } from "jsdom";
import { clampMaxChars, clampMaxResults, clampOffset, readWebPage } from "./web-limits.js";
import { fetchSafeWebText, type ResolveHostname } from "./web-ssrf.js";

export {
  clampMaxChars,
  clampMaxResults,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  MAX_WEB_FETCH_MAX_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  MIN_WEB_FETCH_MAX_CHARS,
} from "./web-limits.js";

const DEFAULT_SEARCH_ENDPOINT = "https://html.duckduckgo.com/html/";

export type KeylessHtmlSearchBackend = {
  id: string;
  endpoint: string;
  parse(html: string, maxResults: number): WebSearchHit[];
};

export type KeylessHttpWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  searchBackend?: KeylessHtmlSearchBackend;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxBufferBytes?: number;
  userAgent?: string;
};

/** HTML search backend using DuckDuckGo’s public HTML form. One keyless option, not the interface. */
export const duckDuckGoHtmlSearchBackend: KeylessHtmlSearchBackend = {
  id: "duckduckgo-html",
  endpoint: DEFAULT_SEARCH_ENDPOINT,
  parse: parseDuckDuckGoResults,
};

/**
 * Keyless HTTP web search + page fetch. No API key, no sandbox, no JS execution.
 * Search uses a pluggable HTML backend (default: DuckDuckGo HTML). Fetch uses
 * Mozilla Readability with a lightweight HTML-strip fallback.
 */
export class KeylessHttpWebProvider implements WebProvider {
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly resolveHostname?: ResolveHostname;
  private readonly searchBackend: KeylessHtmlSearchBackend;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly userAgent: string;

  constructor(options: KeylessHttpWebOptions = {}) {
    this.fetchImpl = options.fetch;
    this.resolveHostname = options.resolveHostname;
    this.searchBackend = options.searchBackend ?? duckDuckGoHtmlSearchBackend;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 15_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 5 * 1024 * 1024;
    this.userAgent =
      options.userAgent ?? "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
  }

  describe() {
    return {
      id: "keyless-http",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: true,
        native: false,
        readability: true,
        pagination: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.searchBackend.endpoint);
    searchUrl.searchParams.set("q", query);
    const { body } = await fetchSafeWebText(searchUrl.href, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.searchTimeoutMs,
      maxBytes: 1024 * 1024,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
    });
    return this.searchBackend.parse(body, maxResults);
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const offset = clampOffset(request.offset);
    const target = request.watchPage ? RoutineWebpageUrl.parse(request.url) : request.url;
    const { url, body, contentType, status } = await fetchSafeWebText(target, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.fetchTimeoutMs,
      maxBytes: request.watchPage
        ? Math.min(1024 * 1024, this.maxBufferBytes)
        : this.maxBufferBytes,
      ...(request.watchPage && { maxRedirects: 0, allowedPorts: [443] }),
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
      assertRedirectAllowed: request.assertRedirectAllowed,
      beforeRequest: request.beforeRequest,
      onHttpErrorStatus: request.onResponseStatus,
    });
    if (!body.trim()) throw new Error(`Failed to fetch content from ${url}`);
    const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
    if (request.watchPage) {
      if (status !== 200) throw new Error("Incomplete webpage response");
      const text = watchBody(body, mediaType);
      return { url, title: "", ...readWebPage(text, maxChars, offset) };
    }
    const extracted = isLiteralDocument(mediaType)
      ? { title: "Untitled", text: body }
      : extractReadableText(body, url, mediaType);
    request.onResponseStatus?.(status);
    return { url, title: extracted.title, ...readWebPage(extracted.text, maxChars, offset) };
  }
}

export function parseDuckDuckGoResults(html: string, maxResults: number): WebSearchHit[] {
  const dom = new JSDOM(html, { url: DEFAULT_SEARCH_ENDPOINT });
  const document = dom.window.document;
  const results: WebSearchHit[] = [];

  for (const node of Array.from(document.querySelectorAll(".result"))) {
    if (node.classList.contains("result--ad")) continue;
    const link = node.querySelector("a.result__a");
    if (!link) continue;
    const title = normalizeWhitespace(link.textContent ?? "");
    let url: string;
    try {
      url = unwrapDuckDuckGoUrl(link.getAttribute("href") ?? "");
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.href;
    } catch {
      continue;
    }
    const snippet = normalizeWhitespace(node.querySelector(".result__snippet")?.textContent ?? "");
    if (title && url) results.push({ title, url, snippet });
    if (results.length >= maxResults) break;
  }
  return results;
}

function unwrapDuckDuckGoUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, DEFAULT_SEARCH_ENDPOINT);
    const target = parsed.searchParams.get("uddg");
    if (target) return target;
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

/** Static document text only. JSDOM has no subresource loading or script execution enabled. */
function watchBody(body: string, mediaType?: string) {
  if (mediaType === "text/plain" || mediaType === "text/markdown") return normalizeWhitespace(body);
  if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml")
    throw new Error("Expected an HTML or text page");
  const dom = new JSDOM(body);
  try {
    const document = dom.window.document;
    for (const node of document.querySelectorAll(
      "script, style, template, noscript, svg, canvas, nav, iframe, [hidden], [aria-hidden=true]",
    ))
      node.remove();
    for (const node of document.querySelectorAll<HTMLElement>("[style]")) {
      if (node.style?.display === "none" || node.style?.visibility === "hidden") node.remove();
    }
    const root = document.querySelector('main, [role="main"]') ?? document.body;
    for (const node of root.querySelectorAll(
      "p, div, li, br, td, th, section, article, h1, h2, h3, h4, h5, h6, dt, dd, pre",
    )) {
      node.before(" ");
      node.after(" ");
    }
    return normalizeWhitespace(root.textContent ?? "");
  } finally {
    dom.window.close();
  }
}

function isLiteralDocument(mediaType?: string) {
  if (!mediaType) return false;
  if (mediaType.startsWith("text/")) return mediaType !== "text/html" && mediaType !== "text/xml";
  return (
    mediaType.endsWith("+json") ||
    [
      "application/json",
      "application/yaml",
      "application/x-yaml",
      "application/javascript",
      "application/typescript",
    ].includes(mediaType)
  );
}

export function extractReadableText(
  html: string,
  url: string,
  mediaType?: string,
): { title: string; text: string } {
  if (/<(?:[^\s<>/:]+:)?(?:rss|feed|RDF)(?=[\s/>])/i.test(html)) {
    const feed = readSyndicationFeed(html, url);
    if (feed) return feed;
  }
  // Generic XML can carry a feed. Preserve its markup when it is a data document.
  if (mediaType === "text/xml" || mediaType === "application/xml") {
    return { title: "Untitled", text: html };
  }
  const readable = extractWithReadability(html, url);
  if (readable) return readable;
  return stripHtmlFallback(html);
}

function feedLink(field: Element, value: string, responseUrl: string): string {
  if (!value.trim()) return "";
  const bases: string[] = [];
  for (let element: Element | null = field; element; element = element.parentElement) {
    const base = element.getAttribute("xml:base");
    if (base) bases.unshift(base);
  }
  try {
    const base = bases.reduce((url, part) => new URL(part, url).href, responseUrl);
    const link = new URL(value, base);
    return link.protocol === "https:" || link.protocol === "http:" ? link.href : "";
  } catch {
    return "";
  }
}

/** Feed entries are siblings. Article extraction would keep only the most prominent one. */
function readSyndicationFeed(
  xml: string,
  responseUrl: string,
): { title: string; text: string } | undefined {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return;
  let dom: JSDOM;
  try {
    dom = new JSDOM(xml, { contentType: "application/xml" });
  } catch {
    return;
  }
  try {
    const root = dom.window.document.documentElement;
    const atom = root.localName === "feed";
    if (!atom && root.localName !== "rss" && root.localName !== "RDF") return;
    if (atom && root.namespaceURI && root.namespaceURI !== "http://www.w3.org/2005/Atom") return;
    const fields = (node: Element) => Array.from(node.children);
    const channel = fields(root).find((el) => el.localName === "channel");
    const html = dom.window.document.implementation.createHTMLDocument();
    function read(field: Element) {
      const raw = field.textContent ?? "";
      const type = field.getAttribute("type");
      if (
        atom
          ? type !== "html" && type !== "xhtml"
          : !["description", "encoded"].includes(field.localName)
      ) {
        return normalizeWhitespace(raw);
      }
      html.body.innerHTML = type === "xhtml" ? field.innerHTML : raw;
      for (const el of html.querySelectorAll("script,style,template,noscript")) el.remove();
      for (const el of html.querySelectorAll("br,p,li,div")) el.after(" ");
      return normalizeWhitespace(html.body.textContent ?? "");
    }
    const title = fields(channel ?? root).find((el) => el.localName === "title");
    const heading = title && read(title);
    const lines = [heading];
    const container = root.localName === "rss" ? channel : root;
    if (!container) return;
    for (const item of fields(container)) {
      if (item.localName !== (atom ? "entry" : "item")) continue;
      const entry = new Set<string>();
      for (const field of fields(item)) {
        if (field.localName === "link") {
          if (!field.hasAttribute("rel") || field.getAttribute("rel") === "alternate")
            entry.add(feedLink(field, field.getAttribute("href") || read(field), responseUrl));
        } else if (
          [
            "title",
            "description",
            "summary",
            "encoded",
            "content",
            "pubDate",
            "published",
            "updated",
            "date",
          ].includes(field.localName)
        ) {
          entry.add(read(field));
        }
      }
      lines.push(Array.from(entry).filter(Boolean).join("\n"));
    }
    const text = lines.filter(Boolean).join("\n\n");
    if (text) return { title: heading || "Untitled", text };
  } finally {
    dom.window.close();
  }
}

function extractWithReadability(html: string, url: string): { title: string; text: string } | null {
  try {
    const dom = new JSDOM(html, { url });
    const article = new Readability(dom.window.document).parse();
    if (article?.textContent && article.textContent.length > 0) {
      return {
        title: article.title?.trim() || "Untitled",
        text: normalizeArticleText(article.textContent),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function stripHtmlFallback(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = normalizeWhitespace(titleMatch?.[1] ?? "") || "Untitled";
  const text = normalizeArticleText(
    html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " "),
  );
  return { title, text };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeArticleText(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
