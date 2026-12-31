import { parse } from "tldts";

/**
 * Who a request trusts, by site: the registrable domain, or the address itself for an IP literal.
 * Every subdomain of a site belongs to it, so `docs.example.com` is the same site as
 * `example.com`. Shared hosts on the public suffix list's private section count each tenant as its
 * own site, so trusting `alice.github.io` never trusts `attacker.github.io`.
 *
 * This lives behind its own entry point so clients that never decide policy skip the suffix list.
 */
export function hostSite(hostname: string): string | undefined {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return undefined;
  // URLs accept labels tldts would reject, such as `leak-.example.com`, so its check is off.
  const parsed = parse(host, { allowPrivateDomains: true, validateHostname: false });
  if (parsed.isIp || host.startsWith("[")) return host;
  return parsed.domain ?? host;
}

/** The site an HTTP(S) URL without credentials is sent to. */
export function urlSite(input: string): string | undefined {
  const url = httpUrl(input);
  return url ? hostSite(url.hostname) : undefined;
}

/** Normalize an HTTP(S) destination without accepting credentials in the URL. */
export function normalizedHttpUrl(input: string): string | undefined {
  return httpUrl(input)?.href;
}

// Mask whole URL-shaped tokens before searching for bare domains in prose.
const URL_TOKEN_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// Keep Unicode host characters. In prose, punctuation can introduce another URL or Han text.
// A path or query stays part of its URL token.
const URL_IN_TEXT =
  /\bhttps?:\/\/(?:[^\s<>"'`、，。；：！？（）【】「」『』《》/?#\\]|。(?!https?:\/\/)|[、，；：！？（）【】「」『』《》](?!https?:\/\/|\p{Script=Han}+(?=\s|$)))+(?:[/?#\\][^\s<>"'`]*)?/giu;
// Delimit email-shaped text instead of requiring ASCII-only addresses or a public suffix.
const EMAIL_IN_TEXT =
  /(?:"(?:[^"\\\r\n]|\\.)*"|(?<![^\s<>()[\]\\,;:"@，；、！？])[^\s<>()[\]\\,;:"@，；、！？]+)@(?:\[[^\]\r\n]+\]|[^\s<>()[\]\\,;:"@，；、！？]+)/g;
const DOMAIN_IN_TEXT =
  /(?<![\p{L}\p{N}\p{M}_@./\\-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?\.)+\p{L}[\p{L}\p{N}\p{M}-]{0,62}[\p{L}\p{N}\p{M}](?![\p{L}\p{N}\p{M}_\\-]|\.[\p{L}\p{N}])/gu;
// Public suffixes that are also common local code, archive, or media file extensions.
// Common web TLDs (.ai, .io, .app, .dev, .cc, etc.) are intentionally never excluded.
const BARE_FILE_EXTENSIONS = [".md", ".sh", ".py", ".rs", ".pl", ".zip", ".mov", ".java"] as const;
// Two-letter ccTLDs that frequently collide with dotted tool-parameter names (e.g. `next.at`).
const AMBIGUOUS_CODE_PROPERTY_TLDS = new Set(["at", "id", "to", "in", "is", "by", "as", "do"]);
const MAX_IDENTIFIER_LOOKBACK = 256;
const SEPARATOR_CHAR = /[\s([{,:`'"]/;
const IDENT_CHAR = /[\p{L}\p{N}_]/u;
const CODE_IDENTIFIER = /^(?:[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]+[A-Z][a-zA-Z0-9]*)$/;
// Never let network/fetching helper names mask an adjacent bare domain.
const NETWORK_IDENTIFIER =
  /(?:web|http|url|site|fetch|open|visit|browse|crawl|scrape|download|upload|curl|wget|load|read|get|post|put|patch|delete|request|send|link|navigate|search|proxy|redirect)/i;

function precedingCodeIdentifier(text: string, end: number): string | undefined {
  let i = end;
  // Bound separator and identifier lookback so repeated matches stay O(n) on large text.
  let skipped = 0;
  while (i > 0 && SEPARATOR_CHAR.test(text[i - 1]!)) {
    i -= 1;
    skipped += 1;
    if (skipped > MAX_IDENTIFIER_LOOKBACK) return undefined;
  }
  if (skipped === 0) return undefined;
  // Optional `'s ` or ` with ` bridge right after the identifier.
  if (i >= 2 && text.slice(i - 2, i) === "'s" && /\s/.test(text[i]!)) {
    i -= 2;
  } else if (
    i > 4 &&
    text.slice(i - 4, i) === "with" &&
    /\s/.test(text[i - 5]!) &&
    /\s/.test(text[i]!)
  ) {
    i -= 4;
    let bridgeSpaces = 0;
    while (i > 0 && /\s/.test(text[i - 1]!)) {
      i -= 1;
      bridgeSpaces += 1;
      if (bridgeSpaces > MAX_IDENTIFIER_LOOKBACK) return undefined;
    }
  }
  const tokenEnd = i;
  let tokenStart = tokenEnd;
  while (tokenStart > 0 && IDENT_CHAR.test(text[tokenStart - 1]!)) {
    tokenStart -= 1;
    if (tokenEnd - tokenStart > MAX_IDENTIFIER_LOOKBACK) return undefined;
  }
  if (tokenStart === tokenEnd) return undefined;
  // Non-BMP characters before the token cannot belong to ASCII identifiers; fail safe.
  if (tokenStart > 0 && /[\uD800-\uDFFF]/.test(text[tokenStart - 1]!)) return undefined;
  const token = text.slice(tokenStart, tokenEnd);
  return CODE_IDENTIFIER.test(token) ? token : undefined;
}

function isBareCodeProperty(
  hostname: string,
  text: string,
  matchIndex: number,
  after: string,
  hasUrlSyntaxAfter: boolean,
): boolean {
  if (hasUrlSyntaxAfter) return false;
  const labels = hostname.split(".");
  if (labels.length !== 2 || !AMBIGUOUS_CODE_PROPERTY_TLDS.has(labels[1]!)) return false;
  if (/^=(?!=)/.test(after)) return true;
  const preceding = precedingCodeIdentifier(text, matchIndex);
  return preceding !== undefined && !NETWORK_IDENTIFIER.test(preceding);
}

/**
 * The sites a person named in their own words: http(s) links and bare domain names on a known
 * public suffix. Neither part of an email address names a site to fetch.
 * Common local file extensions and dotted tool-parameter names need an explicit HTTP(S) scheme
 * or URL path/query/port syntax to name a site.
 */
export function sitesInText(text: string): Set<string> {
  const sites = new Set<string>();
  for (const [match] of text.matchAll(URL_IN_TEXT)) {
    const site = urlSite(match.replace(/[.,;:!?)\]}]+$/, ""));
    if (site) sites.add(site);
  }
  // A link grants only its own host: a domain in its path or query is not one the person named.
  // A domain-shaped email local part does not name a site either.
  const withoutLinksOrEmails = text.replace(URL_TOKEN_IN_TEXT, " ").replace(EMAIL_IN_TEXT, " ");
  for (const matched of withoutLinksOrEmails.matchAll(DOMAIN_IN_TEXT)) {
    const match = matched[0];
    const matchIndex = matched.index ?? 0;
    const endIndex = matchIndex + match.length;
    const after = withoutLinksOrEmails.slice(endIndex, endIndex + 2);
    const hasUrlSyntaxAfter = /^(?:[/?#]|:\d)/.test(after);
    // Internationalized names are compared in the ASCII form a fetched URL's host takes.
    const hostname = httpUrl(`http://${match}`)?.hostname;
    if (!hostname) continue;
    if (
      !hasUrlSyntaxAfter &&
      BARE_FILE_EXTENSIONS.some((extension) => hostname.endsWith(extension))
    ) {
      continue;
    }
    if (isBareCodeProperty(hostname, withoutLinksOrEmails, matchIndex, after, hasUrlSyntaxAfter)) {
      continue;
    }
    const parsed = parse(hostname, { allowPrivateDomains: true });
    if ((parsed.isIcann || parsed.isPrivate) && parsed.domain) sites.add(parsed.domain);
  }
  return sites;
}

const RESERVED_GITHUB_TOP_PATHS = new Set([
  "about",
  "account",
  "advisories",
  "apps",
  "codespaces",
  "collections",
  "contact",
  "copilot",
  "customer-stories",
  "dashboard",
  "enterprise",
  "events",
  "explore",
  "features",
  "gist",
  "gists",
  "import",
  "issues",
  "login",
  "marketplace",
  "new",
  "notifications",
  "orgs",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "sessions",
  "settings",
  "signup",
  "site",
  "sponsors",
  "stars",
  "team",
  "topics",
  "trending",
  "users",
  "watching",
]);

const GITHUB_OWNER_SEGMENT = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;
const GITHUB_REPO_SEGMENT = /^[a-z0-9._-]{1,100}$/i;
const BARE_GITHUB_REPO_IN_TEXT =
  /(?<![\p{L}\p{N}\p{M}_@./\\-])(?:www\.)?github\.com\/[^\s<>"'`、，。；：！？（）【】「」『』《》]+/giu;
const PATCH_DIFF_PATH = /^\/raw\/([^/]+)\/([^/]+)\/pull\/\d+\.(?:diff|patch)$/i;

function canonicalGithubOwnerRepo(owner: string, rawRepo: string): string | undefined {
  const repo = rawRepo.replace(/\.git$/i, "");
  if (
    !owner ||
    !repo ||
    repo === "." ||
    repo === ".." ||
    RESERVED_GITHUB_TOP_PATHS.has(owner.toLowerCase()) ||
    !GITHUB_OWNER_SEGMENT.test(owner) ||
    !GITHUB_REPO_SEGMENT.test(repo)
  ) {
    return undefined;
  }
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/**
 * Extract the canonical `<owner>/<repo>` identity from a GitHub repository URL or a strict
 * read-only GitHub companion URL (`raw.githubusercontent.com` / `patch-diff.githubusercontent.com`).
 */
export function githubRepositoryFromUrl(input: string): string | undefined {
  const url = httpUrl(input);
  if (!url || /%2e|%2f|%5c/i.test(url.pathname)) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "github.com" || host === "www.github.com") {
    const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
    return owner && rawRepo ? canonicalGithubOwnerRepo(owner, rawRepo) : undefined;
  }
  if (url.protocol !== "https:" || url.port || url.search || url.hash) return undefined;
  if (host === "raw.githubusercontent.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length < 4 || segments.includes(".") || segments.includes("..")) return undefined;
    return canonicalGithubOwnerRepo(segments[0]!, segments[1]!);
  }
  if (host === "patch-diff.githubusercontent.com") {
    const match = PATCH_DIFF_PATH.exec(url.pathname);
    return match ? canonicalGithubOwnerRepo(match[1]!, match[2]!) : undefined;
  }
  return undefined;
}

/**
 * Canonical `<owner>/<repo>` GitHub repositories the person named explicitly in their own words.
 * Grants read-only companion access only to those exact repositories, never to all of
 * `githubusercontent.com`.
 */
export function githubRepositoriesInText(text: string): Set<string> {
  const repos = new Set<string>();
  for (const [match] of text.matchAll(URL_IN_TEXT)) {
    const cleaned = match.replace(/[.,;:!?)\]}]+$/, "");
    const parsed = httpUrl(cleaned);
    const host = parsed?.hostname.toLowerCase().replace(/\.$/, "");
    if (host !== "github.com" && host !== "www.github.com") continue;
    const repo = githubRepositoryFromUrl(cleaned);
    if (repo) repos.add(repo);
  }
  const withoutLinksOrEmails = text.replace(URL_TOKEN_IN_TEXT, " ").replace(EMAIL_IN_TEXT, " ");
  for (const [match] of withoutLinksOrEmails.matchAll(BARE_GITHUB_REPO_IN_TEXT)) {
    const cleaned = match.replace(/[.,;:!?)\]}]+$/, "");
    const repo = githubRepositoryFromUrl(`https://${cleaned}`);
    if (repo) repos.add(repo);
  }
  return repos;
}

/**
 * Whether `input` is a query-free HTTPS read-only companion URL (`raw.githubusercontent.com` or
 * `patch-diff.githubusercontent.com`) belonging strictly to one of `authorizedRepos`.
 */
export function isAuthorizedGithubCompanionReadUrl(
  input: string,
  authorizedRepos: ReadonlySet<string>,
): boolean {
  if (authorizedRepos.size === 0) return false;
  const url = httpUrl(input);
  if (
    url?.protocol !== "https:" ||
    url.port ||
    url.search ||
    url.hash ||
    /%2e|%2f|%5c/i.test(url.pathname)
  ) {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host !== "raw.githubusercontent.com" && host !== "patch-diff.githubusercontent.com") {
    return false;
  }
  const repo = githubRepositoryFromUrl(url.href);
  return repo !== undefined && authorizedRepos.has(repo);
}

function httpUrl(input: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
}
