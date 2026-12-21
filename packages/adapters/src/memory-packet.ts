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
const PROJECT_DOC_PATH_RE = /^projects\/([^/]+)\.md$/i;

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
        if (clean) set.add(clean.toLowerCase());
        continue;
      }
      const resolved = resolveCanonicalProjectSlug({ workspaceRoot: trimmed });
      if (resolved) set.add(resolved.toLowerCase());
      continue;
    }
    const stem = trimmed.toLowerCase().endsWith(".md") ? trimmed.slice(0, -3) : trimmed;
    const clean = normalizeProjectSlugCandidate(stem);
    if (clean) set.add(clean.toLowerCase());
  }
  return set;
}

/**
 * Select and strictly order durable memory documents into 4 priority tiers:
 *   1. `scope === "user"` (user preferences & cross-project context)
 *   2. Exact-slug matched `projects/<slug>.md` (case-insensitive exact match only)
 *   3. `scope === "bot"` non-project `preference` / `convention` docs
 *   4. Root `scope === "bot"` `MEMORY.md` only (never nested `projects/.../MEMORY.md`)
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
    if (doc.scope === "user") {
      tier1User.push(doc);
      continue;
    }
    const normalizedLower = normalizeMemoryPath(doc.path).toLowerCase();
    if (normalizedLower === "memory.md") {
      tier4RootBotMemory.push(doc);
      continue;
    }
    const docSlug = extractProjectDocSlug(doc.path);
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

  return [...tier1User, ...tier2Project, ...tier3Preference, ...tier4RootBotMemory];
}

function redactRuntimeSecrets(text: string, runSecrets: readonly string[]): string {
  const active = [...new Set(runSecrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  if (active.length === 0) return text;
  let out = text;
  for (const secret of active) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

function sanitizeMemoryText(text: string, runSecrets: readonly string[]): string {
  const withoutRuntimeSecrets = redactRuntimeSecrets(text, runSecrets);
  const withoutPatternSecrets = redactSecretText(withoutRuntimeSecrets);
  return escapePromptData(withoutPatternSecrets);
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
  const wrapperBytes = byteLength(OPEN_TAG) + byteLength(CLOSE_TAG);
  if (input.maxBytes <= wrapperBytes) return "";

  const now = input.now ?? new Date();
  const runSecrets = input.runSecrets ?? [];
  const selected = selectMemoryPacketDocuments(input.documents, input.projectSlugs);
  if (selected.length === 0) return "";

  const pieces: string[] = [];
  let remainingBytes = input.maxBytes - wrapperBytes;

  for (const doc of selected) {
    const isProjectDoc = doc.scope === "bot" && extractProjectDocSlug(doc.path) !== undefined;
    const rawBody = isProjectDoc
      ? filterFreshProjectFacts(doc.content, now).trim()
      : doc.content.trim();
    if (!rawBody) continue;

    const safePath = sanitizeMemoryText(doc.path.trim(), runSecrets);
    const safeBody = sanitizeMemoryText(rawBody, runSecrets);
    if (!safeBody) continue;

    const header = `[${doc.scope}:${safePath}]\n`;
    const headerBytes = byteLength(header);
    const sepBytes = pieces.length === 0 ? 0 : 2;
    const available = remainingBytes - sepBytes;
    if (available <= headerBytes) break;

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
    } else if (!isRootBotMemory) {
      break;
    }
  }

  if (pieces.length === 0) return "";
  return `${OPEN_TAG}${pieces.join("\n\n")}${CLOSE_TAG}`;
}
