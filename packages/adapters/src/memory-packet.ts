/**
 * Unified, priority-packed, secret-redacted and XML-escaped durable memory packet compiler
 * shared across executors (`t3`, `subagent`, `cloud_agent`).
 */

import { escapePromptData } from "@rakazo/core";
import { redactSecretText } from "@rakazo/logging/redaction";
import {
  filterFreshProjectFacts,
  normalizeProjectSlugCandidate,
  resolveCanonicalProjectSlug,
} from "./project-facts.js";
import { byteLength, truncateUtf8 } from "./utf8.js";

export type MemoryPacketTarget = "t3" | "subagent" | "cloud_agent";

export type MemoryPacketDoc = {
  scope: "bot" | "user";
  path: string;
  content: string;
  revision?: number;
  updatedAt?: string;
};

const OPEN_TAG = "<durable_preferences_and_project_memory>\n";
const CLOSE_TAG = "\n</durable_preferences_and_project_memory>";
const MAX_ROOT_BOT_MEMORY_BYTES = 1536;
const MIN_TRUNCATED_BODY_BYTES = 32;
const MIN_RUNTIME_SECRET_LENGTH = 4;
const PROJECT_DOC_PATH_RE = /^projects\/([^/]+)\.md$/i;
const REDACTION_PLACEHOLDER_SOURCE = "\\[(?:REDACTED|Redacted)\\]";

function normalizeMemoryPath(rawPath: string): string {
  return rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

/** Extract the exact slug from a top-level `projects/<slug>.md` document path. */
export function extractProjectDocSlug(docPath: string): string | undefined {
  const normalized = normalizeMemoryPath(docPath);
  const match = PROJECT_DOC_PATH_RE.exec(normalized);
  return match?.[1] ? match[1].toLowerCase() : undefined;
}

function isRootBotMemoryPath(doc: Pick<MemoryPacketDoc, "scope" | "path">): boolean {
  return doc.scope === "bot" && normalizeMemoryPath(doc.path).toLowerCase() === "memory.md";
}

function normalizeProjectSlugSet(projectSlugs?: readonly string[]): Set<string> {
  const set = new Set<string>();
  if (!projectSlugs) return set;
  for (const raw of projectSlugs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      const fromDocPath = extractProjectDocSlug(trimmed);
      if (fromDocPath) {
        const clean = normalizeProjectSlugCandidate(fromDocPath);
        if (clean) set.add(clean);
        continue;
      }
      const resolved = resolveCanonicalProjectSlug({ workspaceRoot: trimmed });
      if (resolved) set.add(resolved);
      continue;
    }
    // Preserve bare canonical slugs verbatim (including repos named e.g. `guide.md`);
    // `projects/<slug>.md` document paths are already handled in the slash branch above.
    const clean = normalizeProjectSlugCandidate(trimmed);
    if (clean) set.add(clean);
  }
  return set;
}

function memoryTimestamp(updatedAt: string | undefined): number {
  const timestamp = Date.parse(updatedAt ?? "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function sortWithinTier<T extends MemoryPacketDoc>(docs: readonly T[]): T[] {
  return docs.toSorted(
    (left, right) =>
      memoryTimestamp(right.updatedAt) - memoryTimestamp(left.updatedAt) ||
      (right.revision ?? 0) - (left.revision ?? 0) ||
      left.scope.localeCompare(right.scope) ||
      left.path.localeCompare(right.path),
  );
}

/**
 * Select and strictly order durable memory documents into 4 priority tiers:
 *   1. `scope === "user"` non-project docs (user preferences & cross-project context)
 *   2. Exact-slug matched `projects/<slug>.md` (case-insensitive exact match only, both scopes)
 *   3. `scope === "bot"` non-project `preference` / `convention` docs
 *   4. Root `scope === "bot"` `MEMORY.md` only (never nested `projects/.../MEMORY.md`)
 * Within each tier, newer documents (`updatedAt DESC, revision DESC`) sort ahead of older ones.
 */
export function selectMemoryPacketDocuments<T extends MemoryPacketDoc>(
  documents: readonly T[],
  projectSlugs?: readonly string[],
): T[] {
  const slugSet = normalizeProjectSlugSet(projectSlugs);
  const tier1User: T[] = [];
  const tier2Project: T[] = [];
  const tier3Preference: T[] = [];
  const tier4RootBotMemory: T[] = [];

  for (const doc of documents) {
    if (!doc.content.trim()) continue;
    const normalizedLower = normalizeMemoryPath(doc.path).toLowerCase();
    const docSlug = extractProjectDocSlug(doc.path);

    if (doc.scope === "user") {
      if (normalizedLower.startsWith("projects/")) {
        if (docSlug && slugSet.has(docSlug)) {
          tier2Project.push(doc);
        }
        continue;
      }
      tier1User.push(doc);
      continue;
    }

    if (normalizedLower === "memory.md") {
      tier4RootBotMemory.push(doc);
      continue;
    }
    if (docSlug) {
      if (slugSet.has(docSlug)) {
        tier2Project.push(doc);
      }
      continue;
    }
    if (
      !normalizedLower.startsWith("projects/") &&
      (normalizedLower.includes("preference") || normalizedLower.includes("convention"))
    ) {
      tier3Preference.push(doc);
    }
  }

  return [
    ...sortWithinTier(tier1User),
    ...sortWithinTier(tier2Project),
    ...sortWithinTier(tier3Preference),
    ...sortWithinTier(tier4RootBotMemory),
  ];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactRuntimeSecrets(text: string, runSecrets: readonly string[]): string {
  const active = [
    ...new Set(runSecrets.filter((secret) => secret.length >= MIN_RUNTIME_SECRET_LENGTH)),
  ].sort((left, right) => right.length - left.length);
  if (active.length === 0) return text;
  // Preserve existing `[REDACTED]`/`[Redacted]` markers in the same pass so runtime secrets that
  // overlap placeholder text never corrupt redaction markers.
  const pattern = new RegExp(
    `(${REDACTION_PLACEHOLDER_SOURCE})|${active.map(escapeRegExp).join("|")}`,
    "g",
  );
  return text.replace(pattern, (match, placeholder?: string) =>
    placeholder ? match : "[REDACTED]",
  );
}

function sanitizeMemoryText(text: string, runSecrets: readonly string[]): string {
  // Run pattern-based redaction BEFORE literal runtime secret substitution so short or partial
  // runtime values cannot break key=value secret syntax (e.g. `password=...`, `API_KEY=...`).
  const withoutPatternSecrets = redactSecretText(text);
  const withoutRuntimeSecrets = redactRuntimeSecrets(withoutPatternSecrets, runSecrets);
  return escapePromptData(withoutRuntimeSecrets);
}

function sanitizeMemoryPath(rawPath: string, runSecrets: readonly string[]): string {
  const singleLineNoBrackets = rawPath
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .trim();
  return sanitizeMemoryText(singleLineNoBrackets, runSecrets);
}

/**
 * Compile a bounded, priority-ordered, secret-redacted, XML-escaped memory packet wrapped in
 * `<durable_preferences_and_project_memory>...</durable_preferences_and_project_memory>`.
 * Returns `""` when no documents match or nothing fits within `maxBytes`.
 */
export function compileMemoryPacket(input: {
  documents: readonly MemoryPacketDoc[];
  target: MemoryPacketTarget;
  projectSlugs?: readonly string[];
  maxBytes: number;
  runSecrets?: readonly string[];
  now?: Date;
}): string {
  if (input.documents.length === 0) return "";
  if (!Number.isFinite(input.maxBytes)) return "";
  const maxBytes = Math.floor(input.maxBytes);
  const wrapperBytes = byteLength(OPEN_TAG) + byteLength(CLOSE_TAG);
  if (maxBytes <= wrapperBytes) return "";

  const now = input.now ?? new Date();
  const runSecrets = input.runSecrets ?? [];
  const selected = selectMemoryPacketDocuments(input.documents, input.projectSlugs);
  if (selected.length === 0) return "";

  const pieces: string[] = [];
  let remainingBytes = maxBytes - wrapperBytes;

  for (const doc of selected) {
    const isProjectDoc = extractProjectDocSlug(doc.path) !== undefined;
    const rawBody = isProjectDoc
      ? filterFreshProjectFacts(doc.content, now).trim()
      : doc.content.trim();
    if (!rawBody) continue;

    const safePath = sanitizeMemoryPath(doc.path, runSecrets);
    const safeBody = sanitizeMemoryText(rawBody, runSecrets);
    if (!safeBody) continue;

    const header = `[${doc.scope}:${safePath}]\n`;
    const headerBytes = byteLength(header);
    const sepBytes = pieces.length === 0 ? 0 : 2;
    const available = remainingBytes - sepBytes;
    if (available <= headerBytes) continue;

    const isRootBotMemory = isRootBotMemoryPath(doc);
    const entryBudget = isRootBotMemory
      ? Math.min(available, MAX_ROOT_BOT_MEMORY_BYTES)
      : available;
    const entry = `${header}${safeBody}`;
    const entryBytes = byteLength(entry);

    if (entryBytes <= entryBudget) {
      pieces.push(entry);
      remainingBytes -= sepBytes + entryBytes;
      continue;
    }

    const bodyBudget = entryBudget - headerBytes;
    const minBodyBytes = pieces.length === 0 ? 1 : MIN_TRUNCATED_BODY_BYTES;
    if (bodyBudget >= minBodyBytes) {
      const truncatedBody = truncateUtf8(safeBody, bodyBudget, isRootBotMemory ? "end" : "start");
      if (truncatedBody.trim()) {
        const truncatedEntry = `${header}${truncatedBody}`;
        pieces.push(truncatedEntry);
        remainingBytes -= sepBytes + byteLength(truncatedEntry);
      }
      if (!isRootBotMemory) break;
    }
  }

  if (pieces.length === 0) return "";
  return `${OPEN_TAG}${pieces.join("\n\n")}${CLOSE_TAG}`;
}
