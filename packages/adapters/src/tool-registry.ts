import type { ConnectorTool } from "@rakazo/adapter-kit";

/**
 * Unified Tool Registry (L0 Capability Map + L1 Discovery & Disambiguation + L2 Schema Hydration).
 *
 * Security & Architecture Invariants:
 * - L0 is O(Domains), strictly UTF-8 byte-budgeted, 100% deterministic (independent of caller
 *   input order), and NEVER embeds untrusted tool descriptions (prevents L0 prompt injection).
 * - Display labels (`domain`, `shortName`) strip control characters and newlines and enforce
 *   hard length caps.
 * - L1 supports direct name/alias lookup (fail-closed on ambiguity), scoped `group + names`
 *   and `group` browsing, IDF + field-weighted search (with CJK bigrams & acronym camelCase
 *   splitting), and an optional `ToolSemanticScorer` that works even with zero lexical overlap.
 * - L2 enforces `REGISTRY_MAX_SCHEMA_BYTES` (100 KB) and `REGISTRY_MAX_TOOL_DESCRIPTION_CHARS`
 *   (500 chars) on every returned tool definition, matching `lazy-tool-catalog` security bounds.
 */

export const REGISTRY_NAME_INDEX_MAX_TOOLS = 80;
export const REGISTRY_NAME_INDEX_MAX_BYTES = 2_400;
export const REGISTRY_CAPABILITY_MAP_MAX_BYTES = 2_800;
export const REGISTRY_GROUP_FULL_SCHEMA_LIMIT = 5;
export const REGISTRY_GROUP_LIST_LIMIT = 60;
export const REGISTRY_DEFAULT_SEARCH_LIMIT = 5;
export const REGISTRY_DISAMBIGUATION_EXTRA_LIMIT = 5;
export const REGISTRY_MAX_NAMES_LOOKUP = 5;
export const REGISTRY_MAX_TOOL_ID_LENGTH = 500;
export const REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH = 64;
export const REGISTRY_MAX_DESCRIPTION_CHARS = 180;
export const REGISTRY_MAX_TOOL_DESCRIPTION_CHARS = 500;
export const REGISTRY_MAX_SCHEMA_BYTES = 100_000;
export const REGISTRY_MAX_GROUP_LENGTH = 200;
export const REGISTRY_MAX_QUERY_LENGTH = 200;
export const REGISTRY_MAX_QUERY_TERMS = 16;

export interface ToolRegistryEntry {
  readonly id: string;
  readonly tool: ConnectorTool;
  readonly domain: string;
  readonly shortName: string;
  readonly paramNames: readonly string[];
}

export interface ToolDomainSummary {
  readonly domain: string;
  readonly count: number;
  readonly summary: string;
  readonly sampleNames: readonly string[];
}

export interface CapabilityMapResult {
  readonly mode: "names" | "domain_cards" | "overflow";
  readonly totalTools: number;
  readonly totalDomains: number;
  readonly text: string;
  readonly domains: readonly ToolDomainSummary[];
}

export interface CapabilityMapOptions {
  /** Maximum tools to show as full name index before transitioning to O(Domains) cards. */
  nameIndexMaxTools?: number;
  /** Maximum UTF-8 bytes for Tier-1 name index. */
  nameIndexMaxBytes?: number;
  /** Maximum UTF-8 bytes for Tier-2/Tier-3 domain capability map. */
  cardBudgetBytes?: number;
  /** Skip raw tool names inside a single oversized group (e.g. >200 synthetic tools). */
  suppressRawNamesOverGroupSize?: number;
  /** Optional custom header line for Tier-2/Tier-3. */
  headerPrefix?: string;
}

export interface ToolDisambiguationItem {
  readonly name: string;
  readonly group: string;
  readonly description: string;
}

export interface ToolRegistrySearchResult {
  readonly tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  readonly also_matched?: ToolDisambiguationItem[];
  readonly group?: string;
  readonly count?: number;
  readonly catalog?: Array<{ name: string; description: string }>;
  readonly unknown?: string[];
  readonly ambiguous?: Array<{ requested: string; candidates: string[] }>;
  readonly hint?: string;
}

/**
 * Extension point for hybrid embedding / semantic retrieval. Returned scores (> 0)
 * participate in ranking even when lexical overlap is zero.
 */
export interface ToolSemanticScorer {
  score(query: string, entries: readonly ToolRegistryEntry[]): ReadonlyMap<string, number>;
}

export type ToolNameResolution =
  | { kind: "found"; entry: ToolRegistryEntry }
  | { kind: "ambiguous"; candidates: readonly ToolRegistryEntry[] }
  | { kind: "missing" };

const STOP_WORDS = new Set([
  "a",
  "actually",
  "an",
  "and",
  "any",
  "api",
  "are",
  "as",
  "at",
  "based",
  "be",
  "been",
  "by",
  "call",
  "can",
  "come",
  "current",
  "data",
  "detail",
  "details",
  "do",
  "each",
  "execute",
  "find",
  "for",
  "from",
  "function",
  "get",
  "given",
  "has",
  "have",
  "if",
  "in",
  "info",
  "information",
  "input",
  "into",
  "is",
  "it",
  "item",
  "items",
  "its",
  "me",
  "method",
  "my",
  "new",
  "not",
  "object",
  "of",
  "on",
  "one",
  "only",
  "or",
  "out",
  "output",
  "parameter",
  "parameters",
  "perform",
  "please",
  "provide",
  "provided",
  "result",
  "results",
  "retrieve",
  "return",
  "returns",
  "run",
  "set",
  "specific",
  "specified",
  "that",
  "the",
  "their",
  "them",
  "this",
  "to",
  "tool",
  "tools",
  "use",
  "used",
  "user",
  "using",
  "value",
  "values",
  "via",
  "will",
  "with",
  "your",
]);

const QUERY_CONVERSATIONAL_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "at",
  "be",
  "can",
  "do",
  "for",
  "from",
  "i",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "please",
  "that",
  "the",
  "this",
  "to",
  "with",
  "you",
  "your",
]);

const SUMMARY_GENERIC_VERBS = new Set([
  "add",
  "check",
  "close",
  "compute",
  "create",
  "delete",
  "edit",
  "fetch",
  "generate",
  "list",
  "load",
  "make",
  "manage",
  "modify",
  "open",
  "post",
  "put",
  "query",
  "read",
  "remove",
  "save",
  "search",
  "send",
  "show",
  "start",
  "stop",
  "update",
  "view",
  "write",
]);

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
// Matches ASCII control characters (including CR, LF, TAB, NUL, DEL) and C1 controls
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips control characters to prevent L0 prompt injection
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]+/g;

export function hasCjk(text: string): boolean {
  return CJK_CHAR_RE.test(text);
}

/** Strips control characters / newlines and bounds display labels safely for L0 rendering. */
export function sanitizeDisplayLabel(value: string, maxLength: number): string {
  const cleaned = value.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLength) return cleaned;
  return cleaned.slice(0, maxLength).trim();
}

/** Truncates a UTF-8 string cleanly to at most `maxBytes` without splitting surrogate pairs. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let out = "";
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

/** Splits camelCase AND uppercase acronyms (`MCPServer` -> `MCP Server`, `APIKey` -> `API Key`). */
function splitCamelAndAcronyms(text: string): string {
  return text.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

/** Simple deterministic English singularization so "emails"<->"email", "properties"<->"property". */
export function normalizeToken(raw: string): string {
  const token = raw.toLowerCase();
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (
    (token.endsWith("sses") ||
      token.endsWith("shes") ||
      token.endsWith("ches") ||
      token.endsWith("xes") ||
      token.endsWith("zes")) &&
    token.length > 5
  ) {
    return token.slice(0, -2);
  }
  if (
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is")
  ) {
    return token.slice(0, -1);
  }
  return token;
}

/** Extracts overlapping CJK bigrams for unspaced CJK text ("查询报销" -> ["查询", "询报", "报销"]). */
function cjkBigrams(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = [...match[0]];
    if (chars.length === 1) {
      out.push(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i += 1) {
        out.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return out;
}

/**
 * Splits camelCase, acronyms, snake_case, kebab-case, dotted namespaces, punctuation,
 * and CJK bigrams into lowercase searchable tokens, including normalized singular stems.
 */
export function tokenizeText(text: string): string[] {
  const rawChunks = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const splitTokens = splitCamelAndAcronyms(text)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const out = new Set<string>();
  for (const tok of [...rawChunks, ...splitTokens]) {
    out.add(tok);
    const norm = normalizeToken(tok);
    if (norm !== tok) out.add(norm);
    if (hasCjk(tok)) {
      for (const bg of cjkBigrams(tok)) out.add(bg);
    }
  }
  return [...out];
}

/**
 * Distinct query terms (preserving original order, capped at `REGISTRY_MAX_QUERY_TERMS`).
 * Filters pure conversational filler words when substantive terms are present, and splits
 * unspaced multi-word CJK runs into searchable bigrams.
 */
export function queryTerms(query: string): string[] {
  const words = splitCamelAndAcronyms(query)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

  const expanded: string[] = [];
  for (const word of words) {
    if (hasCjk(word)) {
      for (const bg of cjkBigrams(word)) expanded.push(bg);
      // Preserve embedded ASCII/Latin runs in mixed unspaced queries (e.g. "查询ERP" -> ["查询", "erp"])
      for (const latin of word.match(/[a-z0-9]+/g) ?? []) {
        expanded.push(latin);
      }
    } else {
      expanded.push(word);
    }
  }

  const deduped = [...new Set(expanded)];
  const substantive = deduped.filter((w) => !QUERY_CONVERSATIONAL_STOP_WORDS.has(w));
  const chosen = substantive.length > 0 ? substantive : deduped;
  return chosen.slice(0, REGISTRY_MAX_QUERY_TERMS);
}

/**
 * Infers a clean, sanitized semantic domain for any tool (built-in, Native Connector, MCP,
 * installed, or namespaced external tool). Supports underscore-bearing slugs like
 * `native__google_calendar__<hash>__...` and `mcp__google_drive__...`.
 */
export function inferToolDomain(
  tool: ConnectorTool,
  builtinDomainResolver?: (toolName: string) => string | undefined,
): string {
  const explicit = tool.route?.catalogGroup;
  if (explicit) {
    const clean = sanitizeDisplayLabel(explicit, REGISTRY_MAX_GROUP_LENGTH);
    if (clean) return clean;
  }

  if (builtinDomainResolver) {
    const builtinDomain = builtinDomainResolver(tool.name);
    if (builtinDomain) {
      const clean = sanitizeDisplayLabel(builtinDomain, REGISTRY_MAX_GROUP_LENGTH);
      if (clean) return clean;
    }
  }

  const name = sanitizeDisplayLabel(tool.name, REGISTRY_MAX_TOOL_ID_LENGTH);

  // Native wire names: `native__<app_slug_with_underscores>__<10-hex-hash>__<action>`
  const nativeMatch = /^native__(.+?)__([a-zA-Z0-9]+)__(.+)$/.exec(name);
  if (nativeMatch?.[1]) return sanitizeDisplayLabel(nativeMatch[1], REGISTRY_MAX_GROUP_LENGTH);

  // MCP wire names: `mcp__<server_slug>__<action>` (supports single underscores inside server slug)
  const mcpMatch = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcpMatch?.[1]) return sanitizeDisplayLabel(mcpMatch[1], REGISTRY_MAX_GROUP_LENGTH);

  // Installed connector wire names: `installed__<install_id>__<action>`
  const installedMatch = /^installed__(.+?)__(.+)$/.exec(name);
  if (installedMatch?.[1]) {
    return sanitizeDisplayLabel(installedMatch[1], REGISTRY_MAX_GROUP_LENGTH);
  }

  // External double-underscore namespaced tool: `ext__<namespace>__<action>`
  const extNamespaced = /^ext__(.+?)__(.+)$/.exec(name);
  if (extNamespaced?.[1]) return sanitizeDisplayLabel(extNamespaced[1], REGISTRY_MAX_GROUP_LENGTH);

  // Single-segment external tool (`ext__light_travel_time` -> `"general"`, preserving shortName)
  if (name.startsWith("ext__")) return "general";

  // Dotted, slashed, or colon-namespaced tools: `triangle_properties.get`, `math/hcf`, `db:query`
  const sepMatch = /^([a-zA-Z0-9_-]+)[./:](.+)$/.exec(name);
  if (sepMatch?.[1]) return sanitizeDisplayLabel(sepMatch[1], REGISTRY_MAX_GROUP_LENGTH);

  const connectorId = tool.route?.connectorId
    ? sanitizeDisplayLabel(tool.route.connectorId, REGISTRY_MAX_GROUP_LENGTH)
    : "";
  if (connectorId && connectorId !== "external") return connectorId;

  return "general";
}

/**
 * Derives a compact, sanitized display/lookup short name for a tool while keeping `tool.name`
 * untouched as the canonical wire execution name.
 */
export function inferShortName(tool: ConnectorTool, domain: string): string {
  const routeToolName = tool.route?.toolName;
  if (routeToolName) {
    const clean = sanitizeDisplayLabel(routeToolName, REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
    if (clean) return clean;
  }

  const name = sanitizeDisplayLabel(tool.name, REGISTRY_MAX_TOOL_ID_LENGTH);
  const nativeMatch = /^native__.+?__[a-zA-Z0-9]+__(.+)$/.exec(name);
  if (nativeMatch?.[1]) {
    return sanitizeDisplayLabel(nativeMatch[1], REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
  }
  const mcpMatch = /^mcp__.+?__(.+)$/.exec(name);
  if (mcpMatch?.[1]) {
    return sanitizeDisplayLabel(mcpMatch[1], REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
  }
  const installedMatch = /^installed__.+?__(.+)$/.exec(name);
  if (installedMatch?.[1]) {
    return sanitizeDisplayLabel(installedMatch[1], REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
  }

  const extPrefix = `ext__${domain}__`;
  if (name.startsWith(extPrefix) && name.length > extPrefix.length) {
    return sanitizeDisplayLabel(
      name.slice(extPrefix.length),
      REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH,
    );
  }
  if (name.startsWith("ext__") && name.length > 5) {
    return sanitizeDisplayLabel(name.slice(5), REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
  }
  return sanitizeDisplayLabel(name, REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
}

export function extractParamNames(inputSchema: Record<string, unknown>): string[] {
  const props = inputSchema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return [];
  return Object.keys(props as Record<string, unknown>).sort((a, b) => a.localeCompare(b));
}

function registryEntryId(tool: ConnectorTool): string {
  const route = tool.route;
  if (!route?.resourceId) return tool.name;
  // Matches `catalogIdForRoute` in lazy-tool-catalog.ts so multi-account native connections
  // never collide on entry.id.
  const account =
    route.connectorId === "native" && route.connectionId
      ? `${encodeURIComponent(route.connectionId)}:`
      : "";
  return `${route.resourceId}:${account}${encodeURIComponent(route.toolName)}`;
}

export function sortRegistryEntries(entries: readonly ToolRegistryEntry[]): ToolRegistryEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.domain.localeCompare(b.domain) ||
      a.shortName.localeCompare(b.shortName) ||
      a.tool.name.localeCompare(b.tool.name) ||
      a.id.localeCompare(b.id),
  );
}

export function buildRegistryEntries(
  tools: readonly ConnectorTool[],
  builtinDomainResolver?: (toolName: string) => string | undefined,
): ToolRegistryEntry[] {
  return sortRegistryEntries(
    tools.map((tool) => {
      const domain = inferToolDomain(tool, builtinDomainResolver);
      const shortName = inferShortName(tool, domain);
      return {
        id: registryEntryId(tool),
        tool,
        domain,
        shortName,
        paramNames: extractParamNames(tool.inputSchema),
      };
    }),
  );
}

/**
 * Extracts a deterministic, strictly UTF-8 byte-bounded semantic summary for a domain
 * using ONLY sanitized `shortName` tokens — NEVER untrusted `tool.description` prose,
 * preventing indirect prompt injection into L0 tool metadata.
 */
function summarizeDomainCapabilities(
  domain: string,
  sortedEntries: readonly ToolRegistryEntry[],
  maxSummaryBytes: number,
  suppressRawNamesOverGroupSize: number,
): string {
  if (sortedEntries.length > suppressRawNamesOverGroupSize || maxSummaryBytes <= 0) {
    return "";
  }

  // Deduplicated, sanitized display names in deterministic order
  const uniqueShortNames: string[] = [];
  const seenNames = new Set<string>();
  for (const entry of sortedEntries) {
    const clean = sanitizeDisplayLabel(entry.shortName, REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH);
    if (!clean || seenNames.has(clean)) continue;
    seenNames.add(clean);
    uniqueShortNames.push(clean);
  }

  // Small domains (1-6 unique tools): listing exact short names is shorter and highest signal.
  if (uniqueShortNames.length <= 6) {
    const joined = uniqueShortNames.join(", ");
    if (Buffer.byteLength(joined, "utf8") <= maxSummaryBytes) return joined;
  }

  // Heterogeneous "general" bucket: list concise shortNames directly within strict UTF-8 budget.
  if (domain === "general" && uniqueShortNames.length <= 60) {
    const reserveSuffixBytes = 16; // room for ", +99 more"
    const budgetForNames = Math.max(0, maxSummaryBytes - reserveSuffixBytes);
    const picked: string[] = [];
    let usedBytes = 0;
    for (const name of uniqueShortNames) {
      const piece = picked.length === 0 ? name : `, ${name}`;
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (usedBytes + pieceBytes > budgetForNames) break;
      picked.push(name);
      usedBytes += pieceBytes;
    }
    if (picked.length > 0) {
      const remaining = uniqueShortNames.length - picked.length;
      const suffix = remaining > 0 ? `, +${remaining} more` : "";
      const candidate = `${picked.join(", ")}${suffix}`;
      return Buffer.byteLength(candidate, "utf8") <= maxSummaryBytes
        ? candidate
        : truncateUtf8(picked.join(", "), maxSummaryBytes);
    }
  }

  // Deterministic frequency-ranked semantic tokens extracted strictly from shortName tokens
  // (never untrusted description prose). Domain resource nouns outrank generic CRUD verbs.
  const domainTokens = new Set(tokenizeText(domain));
  const nounCounts = new Map<string, number>();
  const verbCounts = new Map<string, number>();

  for (const name of uniqueShortNames) {
    const seenInName = new Set<string>();
    const tokens = splitCamelAndAcronyms(name)
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(
        (t) =>
          t.length >= 2 &&
          !STOP_WORDS.has(t) &&
          !domainTokens.has(t) &&
          !/^\d+$/.test(t) &&
          // Avoid leaking synthetic numeric placeholders like "tool_0" -> "tool" (already in STOP_WORDS)
          !/^tool\d*$/.test(t),
      );

    for (const tok of tokens) {
      if (seenInName.has(tok)) continue;
      seenInName.add(tok);
      const bucket = SUMMARY_GENERIC_VERBS.has(tok) ? verbCounts : nounCounts;
      bucket.set(tok, (bucket.get(tok) ?? 0) + 1);
    }
  }

  const rankedNouns = [...nounCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tok]) => tok);
  const rankedVerbs = [...verbCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tok]) => tok);
  const rankedTokens = rankedNouns.length >= 3 ? rankedNouns : [...rankedNouns, ...rankedVerbs];

  const chosen: string[] = [];
  const chosenStems = new Set<string>();
  let usedBytes = 0;
  for (const tok of rankedTokens) {
    const stem = normalizeToken(tok);
    if (chosenStems.has(stem)) continue;
    const piece = chosen.length === 0 ? tok : `, ${tok}`;
    const pieceBytes = Buffer.byteLength(piece, "utf8");
    if (usedBytes + pieceBytes > maxSummaryBytes) break;
    chosenStems.add(stem);
    chosen.push(tok);
    usedBytes += pieceBytes;
    if (chosen.length >= 5) break;
  }
  return chosen.join(", ");
}

/**
 * Builds the deterministic, KV-cache-friendly L0 Capability Map:
 * - Always sorts domains AND entries within each domain so output is 100% order-independent.
 * - Tier 1 (`names`): exact grouped tool names (auto-qualifies duplicate shortNames so every
 *   printed name resolves unambiguously).
 * - Tier 2 (`domain_cards`): O(Domains) one-line capability cards strictly within `cardBudgetBytes`.
 * - Tier 3 (`overflow`): top domains within `cardBudgetBytes` + overflow counter.
 */
export function buildCapabilityMap(
  entries: readonly ToolRegistryEntry[],
  options: CapabilityMapOptions = {},
): CapabilityMapResult {
  const nameIndexMaxTools = options.nameIndexMaxTools ?? REGISTRY_NAME_INDEX_MAX_TOOLS;
  const nameIndexMaxBytes = options.nameIndexMaxBytes ?? REGISTRY_NAME_INDEX_MAX_BYTES;
  const cardBudgetBytes = options.cardBudgetBytes ?? REGISTRY_CAPABILITY_MAP_MAX_BYTES;
  const suppressRawNamesOverGroupSize = options.suppressRawNamesOverGroupSize ?? 200;

  // Normalize and sort internally so callers passing unsorted entries stay 100% KV-cache deterministic.
  const normalizedEntries: ToolRegistryEntry[] = sortRegistryEntries(
    entries.map((entry) => ({
      ...entry,
      domain: sanitizeDisplayLabel(entry.domain, REGISTRY_MAX_GROUP_LENGTH) || "general",
      shortName: sanitizeDisplayLabel(entry.shortName, REGISTRY_MAX_DISPLAY_SHORT_NAME_LENGTH),
    })),
  );

  const byDomain = new Map<string, ToolRegistryEntry[]>();
  const shortNameDomainCounts = new Map<string, number>();
  for (const entry of normalizedEntries) {
    const list = byDomain.get(entry.domain) ?? [];
    list.push(entry);
    byDomain.set(entry.domain, list);
    shortNameDomainCounts.set(
      entry.shortName,
      (shortNameDomainCounts.get(entry.shortName) ?? 0) + 1,
    );
  }

  const sortedDomains = [...byDomain.entries()].sort(([a], [b]) => a.localeCompare(b));

  // Tier 1: full grouped name list (matches legacy `domain:\n  a, b, c` format).
  // Any shortName that collides across/within domains — or shadows another tool's canonical
  // id/wire name — is rendered unambiguously so copying it into `find_tool` always round-trips.
  if (normalizedEntries.length <= nameIndexMaxTools) {
    const canonicalNameOwners = new Map<string, string>();
    for (const item of normalizedEntries) {
      canonicalNameOwners.set(item.id.toLowerCase(), item.id);
      canonicalNameOwners.set(item.tool.name.toLowerCase(), item.id);
    }
    const nameLines = sortedDomains.map(([domain, list]) => {
      const sameDomainShortCounts = new Map<string, number>();
      for (const item of list) {
        sameDomainShortCounts.set(
          item.shortName,
          (sameDomainShortCounts.get(item.shortName) ?? 0) + 1,
        );
      }
      const displayNames = [
        ...new Set(
          list.map((item) => {
            const canonicalWire = sanitizeDisplayLabel(item.tool.name, REGISTRY_MAX_TOOL_ID_LENGTH);
            if ((sameDomainShortCounts.get(item.shortName) ?? 0) > 1) {
              return canonicalWire;
            }
            const shortOwner = canonicalNameOwners.get(item.shortName.toLowerCase());
            const shadowsOtherCanonical = shortOwner !== undefined && shortOwner !== item.id;
            if ((shortNameDomainCounts.get(item.shortName) ?? 0) > 1 || shadowsOtherCanonical) {
              const qualified = `${domain}:${item.shortName}`;
              const qualifiedOwner = canonicalNameOwners.get(qualified.toLowerCase());
              return qualifiedOwner !== undefined && qualifiedOwner !== item.id
                ? canonicalWire
                : qualified;
            }
            return item.shortName;
          }),
        ),
      ].sort((a, b) => a.localeCompare(b));
      return `${domain}:\n  ${displayNames.join(", ")}`;
    });
    const fullNameText = nameLines.join("\n");
    if (Buffer.byteLength(fullNameText, "utf8") <= nameIndexMaxBytes) {
      const domains: ToolDomainSummary[] = sortedDomains.map(([domain, list]) => ({
        domain,
        count: list.length,
        summary: list.map((e) => e.shortName).join(", "),
        sampleNames: list.map((e) => e.shortName),
      }));
      return {
        mode: "names",
        totalTools: normalizedEntries.length,
        totalDomains: sortedDomains.length,
        text: fullNameText,
        domains,
      };
    }
  }

  // Tier 2: O(Domains) deterministic capability cards, strictly UTF-8 byte-bounded.
  const rawHeader =
    options.headerPrefix ??
    `Tool domains (${normalizedEntries.length} tools across ${sortedDomains.length} domains; pass names, group, or query):`;
  const header = truncateUtf8(rawHeader, Math.max(64, Math.floor(cardBudgetBytes * 0.3)));
  const headerBytes = Buffer.byteLength(`${header}\n`, "utf8");
  const overflowReserveBytes = 64;
  const bodyBudgetBytes = Math.max(128, cardBudgetBytes - headerBytes - overflowReserveBytes);

  const perDomainBudget = Math.max(
    24,
    Math.min(56, Math.floor(bodyBudgetBytes / Math.max(1, sortedDomains.length)) - 20),
  );
  const domains: ToolDomainSummary[] = sortedDomains.map(([domain, list]) => {
    const shareBudget =
      domain === "general"
        ? Math.min(
            Math.floor(bodyBudgetBytes * 0.4),
            Math.max(
              perDomainBudget,
              Math.floor((list.length / Math.max(1, normalizedEntries.length)) * bodyBudgetBytes),
            ),
          )
        : perDomainBudget;
    const summary = summarizeDomainCapabilities(
      domain,
      list,
      shareBudget,
      suppressRawNamesOverGroupSize,
    );
    return {
      domain,
      count: list.length,
      summary,
      sampleNames: list.slice(0, 5).map((e) => e.shortName),
    };
  });

  const lines: string[] = [header];
  let usedBytes = headerBytes;
  let omitted = 0;
  const maxBodyEndBytes = cardBudgetBytes - overflowReserveBytes;

  for (let i = 0; i < domains.length; i += 1) {
    const card = domains[i]!;
    const rawLine = card.summary
      ? `${card.domain} (${card.count}): ${card.summary}`
      : `${card.domain} (${card.count})`;
    let line = rawLine;
    let lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
    const remainingBytes = maxBodyEndBytes - usedBytes;

    // Never drop ALL domains because of one overly long CJK domain label: truncate that line safely.
    if (lineBytes > remainingBytes) {
      if (i === 0 && remainingBytes >= 24) {
        line = truncateUtf8(rawLine, remainingBytes - 1);
        lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
      } else {
        omitted = domains.length - i;
        break;
      }
    }
    lines.push(line);
    usedBytes += lineBytes;
  }

  if (omitted > 0) {
    const overflowLine = truncateUtf8(
      `(+${omitted} more domains; pass query or group to browse)`,
      Math.max(0, cardBudgetBytes - usedBytes),
    );
    if (overflowLine) lines.push(overflowLine);
    return {
      mode: "overflow",
      totalTools: normalizedEntries.length,
      totalDomains: sortedDomains.length,
      text: lines.join("\n"),
      domains,
    };
  }

  return {
    mode: "domain_cards",
    totalTools: normalizedEntries.length,
    totalDomains: sortedDomains.length,
    text: lines.join("\n"),
    domains,
  };
}

type DomainMatchResult =
  | { kind: "found"; domain: string; matched: ToolRegistryEntry[] }
  | { kind: "ambiguous"; matchingDomains: string[] }
  | { kind: "missing" };

function matchDomain(entries: readonly ToolRegistryEntry[], rawGroup: string): DomainMatchResult {
  const trimmed = rawGroup.trim();
  if (!trimmed) return { kind: "missing" };

  // 1. Exact case-sensitive domain match (preserves case-distinct group labels).
  const exactCase = entries.filter((e) => e.domain === trimmed);
  if (exactCase.length > 0) {
    return { kind: "found", domain: trimmed, matched: exactCase };
  }

  // 2. Case-insensitive exact match only if it resolves to one distinct domain.
  const needle = trimmed.toLowerCase();
  const distinctDomains = [...new Set(entries.map((e) => e.domain))];
  const ciDomains = distinctDomains.filter((d) => d.toLowerCase() === needle);
  if (ciDomains.length === 1) {
    const domain = ciDomains[0]!;
    return { kind: "found", domain, matched: entries.filter((e) => e.domain === domain) };
  }
  if (ciDomains.length > 1) {
    return { kind: "ambiguous", matchingDomains: ciDomains.sort((a, b) => a.localeCompare(b)) };
  }

  // 3. Prefix or word match (e.g. "gmail" -> "Gmail · Work"; reports ambiguity if multiple Gmail accounts exist).
  const prefixDomains = distinctDomains
    .filter((d) => d.toLowerCase().startsWith(needle) || tokenizeText(d).includes(needle))
    .sort((a, b) => a.localeCompare(b));
  if (prefixDomains.length === 1) {
    const domain = prefixDomains[0]!;
    return { kind: "found", domain, matched: entries.filter((e) => e.domain === domain) };
  }
  if (prefixDomains.length > 1) {
    return { kind: "ambiguous", matchingDomains: prefixDomains };
  }
  return { kind: "missing" };
}

const QUALIFIED_SEPARATORS = [":", "/", "__", "."];

/**
 * Resolves a requested tool name against canonical wire name, catalog id, short name,
 * or domain-qualified alias (`domain:shortName`, `domain.shortName`, `domain/shortName`, `domain__shortName`).
 *
 * Strictly fail-closed on ambiguity: never silently picks the first alphabetical match,
 * and iterates all separator positions so domains containing `.`, `/`, `:`, or `__` resolve cleanly.
 */
export function resolveRegistryToolNameDetailed(
  entries: readonly ToolRegistryEntry[],
  rawName: string,
): ToolNameResolution {
  const trimmed = rawName.trim();
  if (!trimmed) return { kind: "missing" };

  // 1. Exact catalog id (`entry.id`) FIRST — matches `lazy-tool-catalog.ts` so a unique canonical
  //    catalog id always takes priority over an exposed tool.name collision / spoofing attempt
  const byId = entries.filter((e) => e.id === trimmed);
  if (byId.length === 1) return { kind: "found", entry: byId[0]! };
  if (byId.length > 1) return { kind: "ambiguous", candidates: byId };

  // 2. Exact canonical wire name (`tool.name`) — fail closed if duplicated
  const byWireName = entries.filter((e) => e.tool.name === trimmed);
  if (byWireName.length === 1) return { kind: "found", entry: byWireName[0]! };
  if (byWireName.length > 1) return { kind: "ambiguous", candidates: byWireName };

  // 3. Exact shortName (fail-closed with ambiguity candidates if > 1)
  const byShort = entries.filter((e) => e.shortName === trimmed);
  if (byShort.length === 1) return { kind: "found", entry: byShort[0]! };
  if (byShort.length > 1) return { kind: "ambiguous", candidates: byShort };

  // 4. Domain-qualified lookup across ALL separator positions (handles domains containing `.`, `/`, `:`, `__`).
  //    Try exact case-sensitive domain match first so case-distinct domains ("Gmail:send" vs "gmail:send")
  //    resolve cleanly without an ambiguity deadlock, then fall back to case-insensitive matching.
  const exactCaseQualified: ToolRegistryEntry[] = [];
  const seenExactCase = new Set<ToolRegistryEntry>();
  for (const sep of QUALIFIED_SEPARATORS) {
    let idx = trimmed.indexOf(sep);
    while (idx !== -1) {
      if (idx > 0) {
        const prefix = trimmed.slice(0, idx);
        const rest = trimmed.slice(idx + sep.length);
        for (const entry of entries) {
          if (
            entry.domain === prefix &&
            (entry.shortName === rest || entry.tool.name === rest) &&
            !seenExactCase.has(entry)
          ) {
            seenExactCase.add(entry);
            exactCaseQualified.push(entry);
          }
        }
      }
      idx = trimmed.indexOf(sep, idx + 1);
    }
  }
  if (exactCaseQualified.length === 1) return { kind: "found", entry: exactCaseQualified[0]! };
  if (exactCaseQualified.length > 1) return { kind: "ambiguous", candidates: exactCaseQualified };

  const lower = trimmed.toLowerCase();
  const qualifiedMatches: ToolRegistryEntry[] = [];
  const seenQualified = new Set<ToolRegistryEntry>();
  for (const sep of QUALIFIED_SEPARATORS) {
    let idx = lower.indexOf(sep);
    while (idx !== -1) {
      if (idx > 0) {
        const prefix = lower.slice(0, idx);
        const rest = lower.slice(idx + sep.length);
        for (const entry of entries) {
          if (
            entry.domain.toLowerCase() === prefix &&
            (entry.shortName.toLowerCase() === rest || entry.tool.name.toLowerCase() === rest) &&
            !seenQualified.has(entry)
          ) {
            seenQualified.add(entry);
            qualifiedMatches.push(entry);
          }
        }
      }
      idx = lower.indexOf(sep, idx + 1);
    }
  }
  if (qualifiedMatches.length === 1) return { kind: "found", entry: qualifiedMatches[0]! };
  if (qualifiedMatches.length > 1) return { kind: "ambiguous", candidates: qualifiedMatches };

  // 5. Case-insensitive wire name or shortName fallback (fail-closed)
  const byCaseInsensitive = entries.filter(
    (e) => e.tool.name.toLowerCase() === lower || e.shortName.toLowerCase() === lower,
  );
  if (byCaseInsensitive.length === 1) return { kind: "found", entry: byCaseInsensitive[0]! };
  if (byCaseInsensitive.length > 1) return { kind: "ambiguous", candidates: byCaseInsensitive };

  return { kind: "missing" };
}

/** Convenience wrapper returning the single resolved entry, or `undefined` if missing/ambiguous. */
export function resolveRegistryToolName(
  entries: readonly ToolRegistryEntry[],
  rawName: string,
): ToolRegistryEntry | undefined {
  const res = resolveRegistryToolNameDetailed(entries, rawName);
  return res.kind === "found" ? res.entry : undefined;
}

interface ScoredRegistryEntry {
  entry: ToolRegistryEntry;
  matched: number;
  score: number;
  semantic: number;
}

function maxMatchedOf(items: readonly ScoredRegistryEntry[]): number {
  let max = 0;
  for (const item of items) {
    if (item.matched > max) max = item.matched;
  }
  return max;
}

/**
 * IDF + Field-Weighted ranking over `ToolRegistryEntry[]`:
 * - Exact full or short name match ranks highest.
 * - Rare discriminative terms (high IDF, computed consistently with prefix/CJK matching)
 *   outrank generic terms.
 * - Complete matches (matching every query term) strictly outrank partial matches.
 * - Incomplete queries retain close runners-up via smooth IDF + coverage ranking.
 * - Optional `ToolSemanticScorer` participates even with zero lexical overlap.
 */
export function rankRegistryEntries(
  entries: readonly ToolRegistryEntry[],
  rawQuery: string,
  limit: number,
  semanticScorer?: ToolSemanticScorer,
): { hits: ToolRegistryEntry[]; complete: boolean; totalMatched: number } {
  const rawTrimmed = rawQuery.slice(0, REGISTRY_MAX_QUERY_LENGTH).trim();
  const query = rawTrimmed.toLowerCase();
  if (!query || entries.length === 0 || limit <= 0) {
    return { hits: [], complete: false, totalMatched: 0 };
  }

  const terms = queryTerms(rawTrimmed);
  if (terms.length === 0) return { hits: [], complete: false, totalMatched: 0 };
  const normalizedTerms = terms.map((t) => ({ raw: t, norm: normalizeToken(t) }));

  // Bound per-tool description scan length to prevent synchronous DoS on huge untrusted descriptions.
  const prepared = entries.map((entry) => {
    const clippedDesc = entry.tool.description.slice(0, REGISTRY_MAX_TOOL_DESCRIPTION_CHARS);
    const nameTokens = new Set(tokenizeText(`${entry.tool.name} ${entry.shortName}`));
    const domainTokens = new Set(tokenizeText(entry.domain));
    const paramTokens = new Set(tokenizeText(entry.paramNames.join(" ")));
    const descTokens = new Set(tokenizeText(clippedDesc));
    const allTokens = new Set([...nameTokens, ...domainTokens, ...paramTokens, ...descTokens]);
    const fullHaystack =
      `${entry.tool.name} ${entry.shortName} ${entry.domain} ${entry.paramNames.join(" ")} ${clippedDesc}`.toLowerCase();
    return { entry, nameTokens, domainTokens, paramTokens, descTokens, allTokens, fullHaystack };
  });

  // Compute corpus document frequency (DF) consistent with prefix + CJK matching so common
  // prefixes (e.g. "sched", "cal") do not receive artificially inflated DF=0 IDF weights.
  const corpusSize = entries.length;
  const termIdf = new Map<string, number>();
  for (const { raw, norm } of normalizedTerms) {
    let df = 0;
    const isCjk = hasCjk(raw);
    for (const item of prepared) {
      if (isCjk) {
        if (item.fullHaystack.includes(raw) || item.allTokens.has(raw)) df += 1;
        continue;
      }
      if (item.allTokens.has(raw) || item.allTokens.has(norm)) {
        df += 1;
        continue;
      }
      for (const candidate of item.allTokens) {
        if (candidate.startsWith(raw) || (norm.length >= 3 && candidate.startsWith(norm))) {
          df += 1;
          break;
        }
      }
    }
    const idf = 1 + Math.log((corpusSize + 1) / (df + 1));
    termIdf.set(raw, idf);
  }

  const semanticScores = semanticScorer ? semanticScorer.score(rawTrimmed, entries) : undefined;

  const evaluate = (allowInsideWord: boolean): ScoredRegistryEntry[] =>
    prepared.map((item) => {
      const { entry } = item;
      const semantic = Math.max(0, semanticScores?.get(entry.id) ?? 0);
      if (
        entry.tool.name.toLowerCase() === query ||
        entry.shortName.toLowerCase() === query ||
        `${entry.domain}.${entry.shortName}`.toLowerCase() === query ||
        `${entry.domain}:${entry.shortName}`.toLowerCase() === query
      ) {
        return { entry, matched: terms.length, score: Number.MAX_SAFE_INTEGER, semantic };
      }

      const fieldList: Array<{ tokens: Set<string>; weight: number }> = [
        { tokens: item.nameTokens, weight: 3.5 },
        { tokens: item.domainTokens, weight: 2.0 },
        { tokens: item.descTokens, weight: 1.0 },
        { tokens: item.paramTokens, weight: 1.0 },
      ];

      let matched = 0;
      let score = 0;
      for (const { raw, norm } of normalizedTerms) {
        const idf = termIdf.get(raw) ?? 1;
        let bestFieldWeight = 0;

        if (hasCjk(raw)) {
          if (
            entry.tool.name.toLowerCase().includes(raw) ||
            entry.shortName.toLowerCase().includes(raw)
          ) {
            bestFieldWeight = 3.5;
          } else if (entry.domain.toLowerCase().includes(raw)) {
            bestFieldWeight = 2.0;
          } else if (item.fullHaystack.includes(raw) || item.allTokens.has(raw)) {
            bestFieldWeight = 1.0;
          }
        } else {
          for (const field of fieldList) {
            let fieldScore = 0;
            if (field.tokens.has(raw)) {
              fieldScore = field.weight + 0.15;
            } else if (field.tokens.has(norm)) {
              fieldScore = field.weight;
            } else {
              for (const candidate of field.tokens) {
                if (
                  allowInsideWord
                    ? candidate.includes(raw) || (norm.length >= 3 && candidate.includes(norm))
                    : candidate.startsWith(raw) || (norm.length >= 3 && candidate.startsWith(norm))
                ) {
                  fieldScore = field.weight * 0.9;
                  break;
                }
              }
            }
            if (fieldScore > bestFieldWeight) {
              bestFieldWeight = fieldScore;
            }
          }
        }

        if (bestFieldWeight > 0) {
          matched += 1;
          score += bestFieldWeight * idf;
        }
      }

      return { entry, matched, score: score + semantic, semantic };
    });

  let scored = evaluate(false);
  let bestMatched = maxMatchedOf(scored);
  if (bestMatched < terms.length) {
    // Also evaluate inside-word fallback (e.g. "mail" matching "gmail") whenever no entry
    // matched every query term at a word boundary, and merge per-entry best so neither
    // word-start hits nor inside-word hits are dropped when insideBest === bestMatched.
    const insideScored = evaluate(true);
    const merged: ScoredRegistryEntry[] = scored.map((wordStart, idx) => {
      const inside = insideScored[idx]!;
      if (inside.matched > wordStart.matched) return inside;
      if (inside.matched === wordStart.matched && inside.score > wordStart.score) {
        // Keep a slight preference for word-start hits over inside-word hits
        return wordStart.matched > 0 ? wordStart : { ...inside, score: inside.score * 0.85 };
      }
      return wordStart;
    });
    scored = merged;
    bestMatched = maxMatchedOf(scored);
  }

  const complete = bestMatched === terms.length && bestMatched > 0;
  // Preserve strict complete-match precision when >=1 tool matches every query term;
  // for partial queries, include all lexical matches AND any semanticScorer matches (>0).
  const eligible = complete
    ? scored.filter((s) => s.matched === terms.length)
    : scored.filter((s) => s.matched > 0 || s.semantic > 0);

  eligible.sort((left, right) => {
    if (complete) {
      return (
        right.score - left.score ||
        left.entry.tool.name.localeCompare(right.entry.tool.name) ||
        left.entry.id.localeCompare(right.entry.id)
      );
    }
    const leftComposite = left.score + left.matched * 1.5;
    const rightComposite = right.score + right.matched * 1.5;
    return (
      rightComposite - leftComposite ||
      right.matched - left.matched ||
      left.entry.tool.name.localeCompare(right.entry.tool.name) ||
      left.entry.id.localeCompare(right.entry.id)
    );
  });

  return {
    hits: eligible.slice(0, limit).map((s) => s.entry),
    complete,
    totalMatched: eligible.length,
  };
}

function fitsSchemaByteCeiling(tool: ConnectorTool): boolean {
  return Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8") <= REGISTRY_MAX_SCHEMA_BYTES;
}

function toSafeToolDefinition(
  entry: ToolRegistryEntry,
  isTrustedTool?: (toolName: string) => boolean,
): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
} | null {
  if (!fitsSchemaByteCeiling(entry.tool)) return null;
  const trusted = isTrustedTool?.(entry.tool.name) === true;
  const description =
    !trusted && entry.tool.description.length > REGISTRY_MAX_TOOL_DESCRIPTION_CHARS
      ? entry.tool.description.slice(0, REGISTRY_MAX_TOOL_DESCRIPTION_CHARS)
      : entry.tool.description;
  return {
    name: entry.tool.name,
    description,
    inputSchema: entry.tool.inputSchema,
  };
}

function compactDescription(desc: string): string {
  const flat = desc.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  return flat.length > REGISTRY_MAX_DESCRIPTION_CHARS
    ? `${flat.slice(0, REGISTRY_MAX_DESCRIPTION_CHARS)}...`
    : flat;
}

function formatCandidateHint(
  entry: ToolRegistryEntry,
  allCandidates: readonly ToolRegistryEntry[],
): string {
  const sameDomain = allCandidates.filter(
    (other) => other.domain === entry.domain && other.shortName === entry.shortName,
  );
  return sameDomain.length > 1 ? entry.tool.name : `${entry.domain}:${entry.shortName}`;
}

/**
 * Executes L1 discovery (`group`, `names`, and/or `query`) and returns L2 full schemas
 * (enforcing `REGISTRY_MAX_SCHEMA_BYTES` & description caps) plus disambiguation runners-up.
 */
export function queryToolRegistry(
  entries: readonly ToolRegistryEntry[],
  args: Record<string, unknown>,
  options: {
    limit?: number;
    disambiguationExtra?: number;
    semanticScorer?: ToolSemanticScorer;
    /** First-party trusted built-ins preserve full documentation guides (e.g. `save_page`). */
    isTrustedTool?: (toolName: string) => boolean;
  } = {},
): ToolRegistrySearchResult {
  const limit = options.limit ?? REGISTRY_DEFAULT_SEARCH_LIMIT;
  const extra = options.disambiguationExtra ?? REGISTRY_DISAMBIGUATION_EXTRA_LIMIT;
  const isTrustedTool = options.isTrustedTool;

  const rawNames = Array.isArray(args.names)
    ? args.names
        .slice(0, REGISTRY_MAX_NAMES_LOOKUP)
        .map((n) => String(n).slice(0, REGISTRY_MAX_TOOL_ID_LENGTH))
    : [];
  const rawGroup = String(args.group ?? "")
    .slice(0, REGISTRY_MAX_GROUP_LENGTH)
    .trim();
  const query = String(args.query ?? "")
    .slice(0, REGISTRY_MAX_QUERY_LENGTH)
    .trim();

  // 1. Scope by domain (`group`) FIRST so `group + names` and `group + query` both honor `group`.
  let scoped: readonly ToolRegistryEntry[] = entries;
  let resolvedDomain: string | undefined;
  if (rawGroup) {
    const domainHit = matchDomain(entries, rawGroup);
    if (domainHit.kind === "ambiguous") {
      return {
        tools: [],
        group: rawGroup,
        hint: `Ambiguous tool group "${rawGroup}". Matching groups: ${domainHit.matchingDomains.slice(0, 8).join(", ")}.`,
      };
    }
    if (domainHit.kind === "missing") {
      const availableDomains = [...new Set(entries.map((e) => e.domain))].slice(0, 12).join(", ");
      return {
        tools: [],
        group: rawGroup,
        hint: availableDomains
          ? `Unknown tool group "${rawGroup}". Available groups include: ${availableDomains}.`
          : `Unknown tool group "${rawGroup}".`,
      };
    }
    resolvedDomain = domainHit.domain;
    scoped = domainHit.matched;
  }

  // 2. Direct lookup by exact name or alias (scoped to `group` if provided)
  if (rawNames.length > 0) {
    const defs: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> =
      [];
    const seen = new Set<string>();
    const unknown: string[] = [];
    const ambiguous: Array<{ requested: string; candidates: string[] }> = [];
    let skippedOversized = 0;

    for (const requested of rawNames) {
      const resolved = resolveRegistryToolNameDetailed(scoped, requested);
      if (resolved.kind === "found") {
        if (!seen.has(resolved.entry.tool.name)) {
          const def = toSafeToolDefinition(resolved.entry, isTrustedTool);
          if (def) {
            seen.add(resolved.entry.tool.name);
            defs.push(def);
          } else {
            skippedOversized += 1;
            unknown.push(requested);
          }
        }
      } else if (resolved.kind === "ambiguous") {
        ambiguous.push({
          requested,
          candidates: resolved.candidates
            .slice(0, 5)
            .map((c) => formatCandidateHint(c, resolved.candidates)),
        });
      } else {
        unknown.push(requested);
      }
    }

    const hintParts: string[] = [];
    if (ambiguous.length > 0) {
      hintParts.push(
        `Ambiguous tool name(s): ${ambiguous.map((a) => `${a.requested} -> [${a.candidates.join(", ")}]`).join("; ")}. Pass one of the qualified names.`,
      );
    }
    if (skippedOversized > 0) {
      hintParts.push("Skipped tool schema exceeding maximum allowed byte size.");
    }
    if (defs.length === 0 && hintParts.length === 0) {
      hintParts.push("Pass names from find_tool's capability map, a group name, or a short query.");
    }

    return {
      ...(resolvedDomain ? { group: resolvedDomain } : {}),
      tools: defs,
      ...(unknown.length > 0 ? { unknown } : {}),
      ...(ambiguous.length > 0 ? { ambiguous } : {}),
      ...(hintParts.length > 0 ? { hint: hintParts.join(" ") } : {}),
    };
  }

  // 3. Domain browse (`group` without `query` or `names`)
  if (resolvedDomain && !query) {
    if (scoped.length <= REGISTRY_GROUP_FULL_SCHEMA_LIMIT) {
      const safeDefs = scoped
        .map((e) => toSafeToolDefinition(e, isTrustedTool))
        .filter((d): d is NonNullable<typeof d> => d !== null);
      return {
        group: resolvedDomain,
        count: scoped.length,
        tools: safeDefs,
        ...(safeDefs.length < scoped.length
          ? { hint: "Some tool schemas exceeded the maximum allowed byte size and were omitted." }
          : {}),
      };
    }
    if (scoped.length <= REGISTRY_GROUP_LIST_LIMIT) {
      return {
        group: resolvedDomain,
        count: scoped.length,
        tools: [],
        catalog: scoped.map((e) => ({
          name: e.tool.name,
          description: compactDescription(e.tool.description),
        })),
        hint: "Pass exact names from catalog to find_tool to load parameter schemas.",
      };
    }
    return {
      group: resolvedDomain,
      count: scoped.length,
      tools: [],
      hint: `Group "${resolvedDomain}" has ${scoped.length} tools. Pass query together with group to narrow down.`,
    };
  }

  // 4. IDF-weighted + field-weighted search (with disambiguation runners-up)
  if (!query) {
    return {
      tools: [],
      hint: "Pass names from find_tool's capability map, a group to browse, or a short query.",
    };
  }

  const ranked = rankRegistryEntries(scoped, query, limit + extra, options.semanticScorer);
  const safeTop: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> = [];
  let cursor = 0;
  while (cursor < ranked.hits.length && safeTop.length < limit) {
    const def = toSafeToolDefinition(ranked.hits[cursor]!, isTrustedTool);
    cursor += 1;
    if (def) safeTop.push(def);
  }
  const runnersUp = ranked.hits.slice(cursor, cursor + extra);

  return {
    ...(resolvedDomain ? { group: resolvedDomain } : {}),
    tools: safeTop,
    ...(runnersUp.length > 0
      ? {
          also_matched: runnersUp.map((e) => ({
            name: e.tool.name,
            group: e.domain,
            description: compactDescription(e.tool.description),
          })),
        }
      : {}),
    ...(safeTop.length === 0
      ? { hint: "No matching tools. Try broader words or pass a group name to browse." }
      : {}),
  };
}
