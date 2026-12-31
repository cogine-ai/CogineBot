import type { AdapterContext, WebFetchProvider } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { FakeWebProvider } from "./fake-web.js";
import {
  extractReadableText,
  KeylessHttpWebProvider,
  parseDuckDuckGoResults,
} from "./keyless-http-web.js";
import { serializeToolResult } from "./pi-runtime.js";
import { clampMaxChars, clampMaxResults, MAX_WEB_FETCH_OFFSET, pageWindow } from "./web-limits.js";
import { createWebProvider, resolveWebProviderKind } from "./web-provider-factory.js";
import { formatWebToolError, webFetchFromTool, webSearchFromTool } from "./web-tools.js";

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

describe("web provider factory", () => {
  it("defaults to keyless-http", () => {
    expect(resolveWebProviderKind({})).toBe("keyless-http");
    expect(createWebProvider().describe().id).toBe("keyless-http");
    expect(createWebProvider("fake").describe().id).toBe("fake");
  });
});

describe("keyless HTTP web provider", () => {
  it("searches via the HTML backend without a vendor API key", async () => {
    const html = `
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa">Alpha</a>
        <a class="result__snippet">Snippet A</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.test/b">Beta</a>
        <div class="result__snippet">Snippet B</div>
      </div>
    `;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const results = await provider.search({ query: "alpha", maxResults: 5 }, ctx);
    expect(results).toEqual([
      { title: "Alpha", url: "https://example.test/a", snippet: "Snippet A" },
      { title: "Beta", url: "https://example.test/b", snippet: "Snippet B" },
    ]);
  });

  it("fetches readable page text with truncation", async () => {
    const long = "word ".repeat(100);
    const html = `<html><head><title>Doc</title></head><body><article><p>${long}</p></article></body></html>`;
    const fetchMock: typeof fetch = async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    const provider = new KeylessHttpWebProvider({
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/doc", maxChars: 120 }, ctx);
    expect(result.title).toBeTruthy();
    expect(result.url).toBe("https://example.test/doc");
    expect(result.truncated).toBe(true);
    expect(result).toMatchObject({ offset: 0, nextOffset: 120 });
    const next = await provider.fetch(
      { url: result.url, offset: result.nextOffset, maxChars: 120 },
      ctx,
    );
    const full = await provider.fetch({ url: result.url }, ctx);
    expect(result.text + next.text).toBe(full.text.slice(0, 240));
  });

  it.each([
    [
      "application/rss+xml",
      "<rss><channel><title>News</title><item><title><![CDATA[Release]]></title><description><![CDATA[<b>Added</b> feeds<script>hidden()</script>]]></description><link>https://example.test/post</link></item></channel></rss>",
    ],
    [
      "application/xml",
      "<rss><channel><title>News</title><item><title>Release</title><description>Added feeds</description><link>https://example.test/post</link></item></channel></rss>",
    ],
    [
      "application/atom+xml",
      '<feed xmlns="http://www.w3.org/2005/Atom"><title>News</title><entry><title>Release</title><summary type="html">&lt;b&gt;Added&lt;/b&gt; feeds</summary><link href="https://example.test/post"/></entry></feed>',
    ],
  ])("reads entries in %s including markup and links", async (mediaType, body) => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": mediaType } }),
      resolveHostname: publicResolver,
    });
    const result = await provider.fetch({ url: "https://example.test/feed" }, ctx);
    expect(result.title).toBe("News");
    expect(result.text).toContain("Release");
    expect(result.text).toContain("Added feeds");
    expect(result.text).toContain("https://example.test/post");
    expect(result.text).not.toMatch(/hidden|CDATA|<b>/);
  });

  it("keeps namespaced Atom entries in order without navigation links", () => {
    const { text } = extractReadableText(
      `<?xml version="1.0"?>
      <atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
        <atom:title>News</atom:title>
        <atom:entry><atom:title>One</atom:title><atom:link href="https://example.test/1"/></atom:entry>
        <atom:entry><atom:title>Two</atom:title><atom:link rel="self" href="https://example.test/private"/>
          <atom:link rel="alternate" href="https://example.test/2"/></atom:entry>
      </atom:feed>`,
      "https://example.test/feed",
    );
    expect(text.split(/\s+/)).toEqual([
      "News",
      "One",
      "https://example.test/1",
      "Two",
      "https://example.test/2",
    ]);
  });

  it("resolves relative links using the response URL and inherited XML bases", () => {
    const { text } = extractReadableText(
      `<feed xml:base="../posts/">
         <entry xml:base="notes/"><link href="release"/></entry>
         <entry><link xml:base="https://example.org/" href="index"/></entry>
         <entry><link href="news"/></entry>
       </feed>`,
      "https://example.test/rss/feed.xml",
    );
    expect(text.split(/\s+/)).toEqual([
      "https://example.test/posts/notes/release",
      "https://example.org/index",
      "https://example.test/posts/news",
    ]);
  });

  it("keeps YAML out of webpage watches", async () => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response("key: value", { headers: { "content-type": "text/yaml" } }),
      resolveHostname: publicResolver,
    });
    await expect(
      provider.fetch({ url: "https://example.test/file", watchPage: true }, ctx),
    ).rejects.toThrow("Expected an HTML or text page");
  });

  it.each([
    ["application/yaml", 'project:\n  label: "<demo>"\n'],
    ["text/csv", 'key,value\n1,"<demo>"\n'],
    ["text/x-python", 'if ok:\n    print("<demo>")\n'],
    ["application/javascript", 'const tag = "<demo>";\n'],
    ["application/ld+json", '{"label": "<demo>"}\n'],
    ["application/xml", '<root>\n  <item id="1"/>\n</root>'],
  ])("preserves literal %s documents", async (mediaType, body) => {
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(body, { headers: { "content-type": mediaType } }),
      resolveHostname: publicResolver,
    });
    await expect(provider.fetch({ url: "https://example.test/file" }, ctx)).resolves.toMatchObject({
      text: body,
    });
  });

  it.each([
    "text/plain",
    "text/markdown",
    "text/tab-separated-values",
    "application/x-yaml",
    "text/xml",
    "application/json",
  ])("reads %s literally and continues without gaps", async (mediaType) => {
    const content = `${"a".repeat(99)}😀\n## Heading\n\n  <em>literal</em>\n`;
    const fetch = vi.fn(
      async () =>
        new Response(content, { headers: { "Content-Type": `${mediaType}; charset=UTF-8` } }),
    );
    const provider = new KeylessHttpWebProvider({ fetch, resolveHostname: publicResolver });
    const url = "https://example.test/doc";
    const first = await provider.fetch({ url, maxChars: 100, offset: -3 }, ctx);
    expect(first).toMatchObject({
      text: content.slice(0, 99),
      offset: 0,
      nextOffset: 99,
      truncated: true,
    });
    const next = await provider.fetch({ url, maxChars: 100, offset: first.nextOffset }, ctx);
    expect(next.truncated).toBe(false);
    expect(next.nextOffset).toBeUndefined();
    expect(first.text + next.text).toBe(content);
    await expect(provider.fetch({ url, offset: 100 }, ctx)).rejects.toThrow("character boundary");
    await expect(provider.fetch({ url, offset: content.length }, ctx)).resolves.toMatchObject({
      text: "",
      truncated: false,
    });
  });

  it("resumes at the prefix actually returned to the model for a large page request", async () => {
    const url = "https://example.test/doc";
    const content = '"\n😀 example'.repeat(2_000);
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(content, { headers: { "content-type": "text/plain" } }),
      resolveHostname: publicResolver,
    });
    const request = { url, maxChars: 50_000 };
    const gate = vi.fn();
    const raw = await webFetchFromTool(provider, ctx, request, gate);
    expect(raw).toMatchObject({ text: content, truncated: false });
    const view = JSON.parse(serializeToolResult(raw, "current", "web_fetch", request));
    const first = view.result;
    expect(first.text).toBe(content.slice(0, first.nextOffset));
    expect(first.nextOffset).toBeGreaterThan(0);
    expect(first.nextOffset).toBeLessThan(content.length);
    const next = await webFetchFromTool(
      provider,
      ctx,
      { ...request, offset: first.nextOffset },
      gate,
    );
    expect(next).toMatchObject({ text: content.slice(first.nextOffset), truncated: false });
  });

  it.each([MAX_WEB_FETCH_OFFSET + 1, MAX_WEB_FETCH_OFFSET + 0.5, Infinity])(
    "rejects offset %s before network access",
    async (offset) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const resolveHostname = vi.fn(publicResolver);
      const provider = new KeylessHttpWebProvider({ fetch, resolveHostname });
      await expect(
        provider.fetch(
          {
            url: "https://example.test/doc",
            offset,
          },
          ctx,
        ),
      ).rejects.toThrow(String(MAX_WEB_FETCH_OFFSET));
      expect(fetch).not.toHaveBeenCalled();
      expect(resolveHostname).not.toHaveBeenCalled();
    },
  );

  it("still checks the redirect destination during a continuation read", async () => {
    const url = "https://example.test/doc";
    const destination = "https://other.example.test/doc";
    const fetch = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: destination } }),
    );
    const resolveHostname = vi.fn(publicResolver);
    const assertRedirectAllowed = vi.fn(() => {
      throw new Error("needs approval");
    });
    const provider = new KeylessHttpWebProvider({ fetch, resolveHostname });
    await expect(
      webFetchFromTool(provider, ctx, { url, offset: 100 }, assertRedirectAllowed),
    ).resolves.toEqual({ error: "needs approval" });
    expect(assertRedirectAllowed).toHaveBeenCalledExactlyOnceWith(destination);
    expect(resolveHostname).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to HTML strip when Readability finds nothing", () => {
    const extracted = extractReadableText(
      "<html><title>Plain</title><body><div>just text here</div></body></html>",
      "https://example.test/",
    );
    expect(extracted.title).toBe("Plain");
    expect(extracted.text).toContain("just text here");
  });

  it("skips sponsored results before applying the search limit", async () => {
    const ad =
      '<div class="result result--ad"><a class="result__a" href="https://example.test/ad">Ad</a></div>';
    const organic =
      '<div class="result"><a class="result__a" href="https://example.test/doc">Docs</a></div>';
    const provider = new KeylessHttpWebProvider({
      fetch: async () => new Response(ad + organic, { headers: { "content-type": "text/html" } }),
      resolveHostname: publicResolver,
    });
    expect(await provider.search({ query: "docs", maxResults: 1 }, ctx)).toEqual([
      { title: "Docs", url: "https://example.test/doc", snippet: "" },
    ]);
    expect(parseDuckDuckGoResults(ad, 1)).toEqual([]);
  });

  it("parses HTML search results with a cap", () => {
    const html = Array.from({ length: 12 }, (_, i) => {
      return `<div class="result"><a class="result__a" href="https://example.test/${i}">T${i}</a><div class="result__snippet">S${i}</div></div>`;
    }).join("");
    expect(parseDuckDuckGoResults(html, 3)).toHaveLength(3);
  });
});

describe("web tool apply with fake provider", () => {
  it("returns injected search and fetch results", async () => {
    const fake = new FakeWebProvider();
    fake.searchHits = [
      { title: "One", url: "https://example.test/1", snippet: "s1" },
      { title: "Two", url: "https://example.test/2", snippet: "s2" },
    ];
    fake.fetchResult = {
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      truncated: false,
    };

    await expect(webSearchFromTool(fake, ctx, { query: "q", maxResults: 1 })).resolves.toEqual({
      results: [{ title: "One", url: "https://example.test/1", snippet: "s1" }],
    });
    expect(fake.lastSearch?.query).toBe("q");

    const assertRedirectAllowed = vi.fn();
    await expect(
      webFetchFromTool(
        fake,
        ctx,
        { url: "https://example.test/1", maxChars: 100 },
        assertRedirectAllowed,
      ),
    ).resolves.toEqual({
      url: "https://example.test/1",
      title: "One",
      text: "Body text",
      offset: 0,
      truncated: false,
    });
    await expect(
      webFetchFromTool(
        fake,
        ctx,
        {
          url: "https://example.test/1",
          offset: 5,
        },
        assertRedirectAllowed,
      ),
    ).resolves.toMatchObject({ text: "text", offset: 5, truncated: false });
    expect(fake.lastFetch?.offset).toBe(5);
    expect(fake.lastFetch?.assertRedirectAllowed).toBe(assertRedirectAllowed);
  });

  it("leaves earlier providers usable without silently replaying page one", async () => {
    const fetch = vi.fn(async () => ({
      url: "https://example.test/doc",
      title: "Legacy",
      text: "Body",
      truncated: false,
    }));
    const provider: WebFetchProvider = {
      describe: () => ({
        id: "fixture",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { fetch: true, readability: true },
      }),
      fetch,
    };
    const url = "https://example.test/doc";
    const check = vi.fn();
    await expect(webFetchFromTool(provider, ctx, { url }, check)).resolves.toMatchObject({
      text: "Body",
    });
    await expect(webFetchFromTool(provider, ctx, { url, offset: 10 }, check)).resolves.toEqual({
      error: "This web provider does not support page offsets.",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces provider errors as tool errors", async () => {
    const fake = new FakeWebProvider();
    fake.searchError = new Error("boom");
    await expect(webSearchFromTool(fake, ctx, { query: "q" })).resolves.toEqual({
      error: "boom",
    });
  });

  it("diagnoses opaque fetch failed errors with sanitized network codes without leaking IPs", async () => {
    const connectTimeout = Object.assign(
      new Error("Connect Timeout Error (attempted address: 10.0.0.5:443, timeout: 10000ms)"),
      { code: "UND_ERR_CONNECT_TIMEOUT" },
    );
    const fake = new FakeWebProvider();
    fake.searchError = new TypeError("fetch failed", { cause: connectTimeout });
    const searchRes = await webSearchFromTool(fake, ctx, { query: "q" });
    expect(searchRes).toEqual({
      error:
        "Web search timed out connecting to the search backend (UND_ERR_CONNECT_TIMEOUT); retry once or use web_fetch / browser_navigate on a known URL.",
    });
    expect("error" in searchRes && searchRes.error).not.toContain("10.0.0.5");

    const nestedDns = new AggregateError([
      Object.assign(new Error("getaddrinfo ENOTFOUND internal.corp"), { code: "ENOTFOUND" }),
    ]);
    fake.fetchError = new TypeError("fetch failed", { cause: nestedDns });
    const fetchRes = await webFetchFromTool(fake, ctx, { url: "https://example.test" }, vi.fn());
    expect(fetchRes).toEqual({ error: "DNS lookup failed for host (ENOTFOUND)." });
    expect("error" in fetchRes && fetchRes.error).not.toContain("internal.corp");

    const tlsErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
    });
    expect(formatWebToolError(tlsErr, "fetch")).toBe("TLS verification failed (CERT_HAS_EXPIRED).");

    // Rejects unsafe/non-code values and handles cyclic causes safely.
    const cyclic: Record<string, unknown> = { code: "not a safe code 10.0.0.1" };
    cyclic.cause = cyclic;
    expect(formatWebToolError(new TypeError("fetch failed", { cause: cyclic }), "fetch")).toBe(
      "fetch failed",
    );
  });
});

describe("web tool clamps", () => {
  it("offers a continuation only within the global and provider limits", () => {
    expect(pageWindow("abc", 2, MAX_WEB_FETCH_OFFSET - 2).nextOffset).toBe(MAX_WEB_FETCH_OFFSET);
    expect(pageWindow("abc", 2, MAX_WEB_FETCH_OFFSET - 1)).toEqual({
      text: "ab",
      truncated: true,
      offset: MAX_WEB_FETCH_OFFSET - 1,
    });
    expect(pageWindow("abc", 2, 1, 2)).toEqual({
      text: "ab",
      truncated: true,
      offset: 1,
      maxOffset: 2,
    });
    expect(
      pageWindow("abc", 2, MAX_WEB_FETCH_OFFSET, MAX_WEB_FETCH_OFFSET + 2).nextOffset,
    ).toBeUndefined();
  });

  it("clamps maxResults and maxChars", () => {
    expect(clampMaxResults(undefined)).toBe(5);
    expect(clampMaxResults(100)).toBe(10);
    expect(clampMaxResults(0)).toBe(1);
    expect(clampMaxChars(undefined)).toBe(8_000);
    expect(clampMaxChars(10)).toBe(100);
    expect(clampMaxChars(999_999)).toBe(50_000);
  });
});
