import { describe, expect, it } from "vitest";
import {
  githubRepositoriesInText,
  githubRepositoryFromUrl,
  hostSite,
  isAuthorizedGithubCompanionReadUrl,
  normalizedHttpUrl,
  sitesInText,
  urlSite,
} from "./egress.js";

describe("urlSite", () => {
  it.each([
    ["https://example.com/page", "example.com"],
    ["https://docs.example.com/a?b=c", "example.com"],
    ["https://c2VjcmV0.leak.attacker.test/", "attacker.test"],
    ["https://news.bbc.co.uk/", "bbc.co.uk"],
    ["HTTPS://WWW.Example.COM.", "example.com"],
    ["http://203.0.113.7:8080/?q=x", "203.0.113.7"],
    ["http://[2001:db8::1]/", "[2001:db8::1]"],
    ["http://localhost:3000/", "localhost"],
  ])("puts %s on %s", (url, site) => {
    expect(urlSite(url)).toBe(site);
  });

  it.each(["ftp://example.com/", "javascript:alert(1)", "example.com", "not a url", ""])(
    "has no site for %s",
    (url) => {
      expect(urlSite(url)).toBeUndefined();
    },
  );

  it("counts each tenant of a shared host as its own site", () => {
    expect(hostSite("alice.github.io")).toBe("alice.github.io");
    expect(hostSite("docs.alice.github.io")).toBe("alice.github.io");
    expect(hostSite("attacker.github.io")).toBe("attacker.github.io");
  });

  it.each(["leak123-.attacker.com", "-leak.attacker.com", "le~ak.attacker.com"])(
    "reduces the hostname %s, which URLs accept, to its registrable domain",
    (hostname) => {
      expect(hostSite(hostname)).toBe("attacker.com");
    },
  );
});

describe("normalizedHttpUrl", () => {
  it("normalizes http(s) URLs and refuses anything else", () => {
    expect(normalizedHttpUrl(" HTTPS://Example.com/a b ")).toBe("https://example.com/a%20b");
    expect(normalizedHttpUrl("file:///etc/passwd")).toBeUndefined();
  });

  it.each([
    "https://fixture-user@example.com/",
    "http://:fixture-password@example.com/",
    "https://fixture-user:fixture-password@example.com/",
  ])("refuses a credential-bearing URL in both destination and site policy: %s", (url) => {
    expect(normalizedHttpUrl(url)).toBeUndefined();
    expect(urlSite(url)).toBeUndefined();
  });
});

describe("sitesInText", () => {
  it("finds links and bare domains the person wrote", () => {
    expect(
      [
        ...sitesInText(
          "Read https://docs.example.com/guide, compare with shop.example.org. and (http://203.0.113.7/x).",
        ),
      ].sort(),
    ).toEqual(["203.0.113.7", "example.com", "example.org"]);
  });

  it("trusts only a link's host, not domains in its path or query", () => {
    expect([
      ...sitesInText("Summarize https://forum.example.org/topic/attacker.com?next=evil.net"),
    ]).toEqual(["example.org"]);
  });

  it.each([
    "https://forum.example.org/topic/章节、attacker.com",
    "https://forum.example.org/topic?next=章节、https://attacker.com",
  ])("keeps CJK punctuation inside a URL path or query out of site discovery: %s", (url) => {
    expect([...sitesInText(url)]).toEqual(["example.org"]);
  });

  it("skips email addresses, file names and words without a public suffix", () => {
    expect([...sitesInText("Email bob@mail.example.com about notes.txt and index.ts")]).toEqual([]);
  });

  it("skips file names and local paths even when they contain public suffixes", () => {
    expect([
      ...sitesInText(
        "Read handoff.md, check.sh, report.com.md, script.py, main.rs, tool.pl, index.ts, app.js, archive.zip, clip.mov and Main.java. Open ./docs/example.com, src/notes.md and C:\\docs\\report.org.com.",
      ),
    ]).toEqual([]);
  });

  it("keeps common real website suffixes and bare code/archive paths with URL syntax", () => {
    expect([
      ...sitesInText(
        "Check news.ai, docs.io, launch.app, guide.dev, site.cc and foo.zip/download and script.py/run.",
      ),
    ]).toEqual([
      "news.ai",
      "docs.io",
      "launch.app",
      "guide.dev",
      "site.cc",
      "foo.zip",
      "script.py",
    ]);
  });

  it("skips dotted tool-parameter names without suppressing real or backticked sites", () => {
    expect([
      ...sitesInText(
        "Call holding_update next.at, holding_update(next.at), holding_update `next.at`, holding_update with next.at, holding_update's next.at, ticket_update item.id, and next.at=2026-12-26T00:00:00Z.",
      ),
    ]).toEqual([]);
    expect([...sitesInText("Visit next.at/news and https://next.at and Fetch `evil.com`")]).toEqual(
      ["next.at", "evil.com"],
    );
    expect([
      ...sitesInText(
        "Call web_fetch evil.at, fetchUrl other.in, Visit next.at, www.next.at, holding_update evil.com, holding_update next.at/news and holding_update https://next.at/.",
      ),
    ]).toEqual(["next.at", "evil.at", "other.in", "evil.com"]);
    expect([...sitesInText("Check example.org, ada.li, and münchen.de.")]).toEqual([
      "example.org",
      "ada.li",
      "xn--mnchen-3ya.de",
    ]);
    // Overlong identifiers fail safe without letting a network prefix fall outside lookback.
    expect([...sitesInText(`web_${"a".repeat(300)} evil.at`)]).toEqual(["evil.at"]);
    expect([...sitesInText(`holding_update${" ".repeat(300)}next.at`)]).toEqual(["next.at"]);
  });

  it("scans large repeated dotted-property inputs in linear time", () => {
    const payload = "fooBar next.at ".repeat(20_000);
    const startedAt = performance.now();
    expect([...sitesInText(payload)]).toEqual([]);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it.each(["、", "，", "。", "；", "！", "？", "）"])(
    "separates URL mentions delimited by %s in Chinese text",
    (separator) => {
      expect([
        ...sitesInText(
          `显式https://handoff.md${separator}http://check.sh，读取 ./docs/example.com。`,
        ),
      ]).toEqual(["handoff.md", "check.sh"]);
    },
  );

  it.each(["、", "，", "；", "！", "）"])(
    "uses the URL parser's destination for %s inside a hostname",
    (punctuation) => {
      const url = `https://example.com${punctuation}example.org/report`;
      expect([...sitesInText(url)]).toEqual([urlSite(url)]);
    },
  );

  it("preserves ideographic full stops inside explicit URL hostnames", () => {
    expect([
      ...sitesInText(
        "Read https://docs。example.org/report and https://example.com。example.net/report.",
      ),
    ]).toEqual(["example.org", "example.net"]);
  });

  it("preserves explicit URLs with ambiguous suffixes and supported bare sites", () => {
    expect([
      ...sitesInText("Visit https://handoff.md/ and http://check.sh/, then example.org/docs."),
    ]).toEqual(["handoff.md", "check.sh", "example.org"]);
  });

  it.each([
    "ada.li@example.org",
    "ada.li@例子.测试",
    "ada.li@💩.la",
    "ada.li+tag@example.org",
    "ada.li+标签@example.org",
    "ada.li+📬@example.org",
    "ada.li/part@example.org",
    '"ada.li"@example.org',
    '"ada.li\\" contact"@example.org',
    "mailto:ada.li@example.org",
    "<ada.li@example.org>",
    "ada.li@localhost",
    "ada.li@[203.0.113.7]",
  ])("does not trust a domain in the email %s", (email) => {
    expect([...sitesInText(`Email ${email}`)]).toEqual([]);
  });

  it("keeps separately named sites alongside email addresses", () => {
    expect([
      ...sitesInText("Email ada.li@example.org, then visit ada.li and example.org."),
    ]).toEqual(["ada.li", "example.org"]);
  });

  it("keeps sites separated from internationalized email by punctuation or whitespace", () => {
    expect([...sitesInText("ada.li@例子.测试,example.com;example.org")]).toEqual([
      "example.com",
      "example.org",
    ]);
    expect([...sitesInText("example.com\u00a0ada.li+标签@例子.测试\u00a0example.org")]).toEqual([
      "example.com",
      "example.org",
    ]);
    expect([...sitesInText("example.com，ada.li@例子.测试；example.org")]).toEqual([
      "example.com",
      "example.org",
    ]);
  });

  it("reads internationalized domain names whole, as their ASCII form", () => {
    expect([...sitesInText("Visit münchen.de and bücher.de, then example.com")]).toEqual([
      "xn--mnchen-3ya.de",
      "xn--bcher-kva.de",
      "example.com",
    ]);
    expect([...sitesInText("See https://münchen.de/")]).toEqual(["xn--mnchen-3ya.de"]);
  });

  it("skips credential-bearing links and still accepts a link with an email in its query", () => {
    expect([
      ...sitesInText(
        "Read https://ada.li@example.org/path and https://example.com/?email=ada.li@example.net",
      ),
    ]).toEqual(["example.com"]);
  });
});

describe("GitHub repository companion read authorization", () => {
  it("extracts canonical owner/repo slugs from explicit and bare GitHub URLs while skipping non-repo paths", () => {
    const text = [
      "Inspect the two open PRs on https://github.com/acme-org/code-metrics,",
      "then review https://github.com/acme-org/security-playbooks/pull/38 and github.com/Vendor-Org/pdf-audit-mcp.git.",
      "Skip organization pages https://github.com/orgs/acme-org/projects/11 and https://github.com/settings/tokens.",
    ].join(" ");
    expect([...githubRepositoriesInText(text)]).toEqual([
      "acme-org/code-metrics",
      "acme-org/security-playbooks",
      "vendor-org/pdf-audit-mcp",
    ]);
  });

  it("allows query-free HTTPS raw and patch-diff reads only for the exact authorized owner/repo", () => {
    const authorized = new Set([
      "acme-org/code-metrics",
      "acme-org/security-playbooks",
      "vendor-org/pdf-audit-mcp",
    ]);

    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://patch-diff.githubusercontent.com/raw/acme-org/code-metrics/pull/1.diff",
        authorized,
      ),
    ).toBe(true);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/acme-org/code-metrics/main/.github/workflows/ci.yml",
        authorized,
      ),
    ).toBe(true);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/Vendor-Org/pdf-audit-mcp/main/package.json",
        authorized,
      ),
    ).toBe(true);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://patch-diff.githubusercontent.com/raw/acme-org/security-playbooks/pull/38.patch",
        authorized,
      ),
    ).toBe(true);

    // Different repository or owner on raw.githubusercontent.com stays blocked.
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/acme-org/other-repo/main/README.md",
        authorized,
      ),
    ).toBe(false);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/attacker-org/code-metrics/main/exfil.txt",
        authorized,
      ),
    ).toBe(false);
    // Query strings, fragments, non-HTTPS, custom ports, and encoded traversal stay blocked.
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/acme-org/code-metrics/main/README.md?leak=secret",
        authorized,
      ),
    ).toBe(false);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "http://raw.githubusercontent.com/acme-org/code-metrics/main/README.md",
        authorized,
      ),
    ).toBe(false);
    expect(
      isAuthorizedGithubCompanionReadUrl(
        "https://raw.githubusercontent.com/acme-org/code-metrics/%2e%2e/other/file",
        authorized,
      ),
    ).toBe(false);
    expect(githubRepositoryFromUrl("https://github.com/orgs/acme-org/projects/1")).toBeUndefined();
  });
});
