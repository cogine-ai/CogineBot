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

/**
 * The sites a person named in their own words: http(s) links and bare domain names on a known
 * public suffix. Neither part of an email address names a site to fetch.
 * Markdown and shell file names need an explicit HTTP(S) scheme to name a site.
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
  for (const [match] of withoutLinksOrEmails.matchAll(DOMAIN_IN_TEXT)) {
    // Internationalized names are compared in the ASCII form a fetched URL's host takes.
    const hostname = httpUrl(`http://${match}`)?.hostname;
    if (!hostname) continue;
    // These public suffixes are also common local file extensions.
    if (hostname.endsWith(".md") || hostname.endsWith(".sh")) continue;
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
