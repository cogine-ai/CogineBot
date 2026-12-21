/**
 * Canonical project slug resolution and keyed, TTL-annotated project facts for durable Bot memory.
 */

import { createHash } from "node:crypto";
import path from "node:path";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_PROJECT_FACT_TTL_DAYS = 30;
const MAX_PROJECT_SLUG_LENGTH = 64;

const HOME_RAKAZO_WORKTREE_RE = /^\/home\/[^/]+\/\.rakazo-t3\/worktrees\/([^/]+)\/[^/]+(?:\/.*)?$/;
const RAKAZO_WORKTREE_RE = /^(?:.*\/)?\.rakazo-t3\/worktrees\/([^/]+)\/[^/]+(?:\/.*)?$/;
const HOME_T3_PROJECTS_RE = /^\/home\/[^/]+\/t3-projects\/([^/]+)(?:\/.*)?$/;
const GIT_WORKTREE_META_RE = /^(?:.*\/)?([^/]+)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/;
const GENERIC_WORKTREE_RE = /^(?:.*\/)?worktrees\/([^/]+)\/[^/]+(?:\/.*)?$/;
const EPHEMERAL_WORKTREE_SLUG_RE = /^(?:(?:wt|worktree)[-_][a-z0-9._-]+|[0-9a-f]{8,})$/i;

const KEYED_FACT_LINE_RE = /^\s*-\s+\[key:([a-zA-Z0-9._:-]+)\]\s+/;
const LEGACY_REPO_TYPE_LINE_RE = /^\s*(?:-\s+)?Repository type:\s*/i;
const LEGACY_TEST_CMD_LINE_RE = /^\s*(?:-\s+)?Verified passing test command:\s*/i;
const FACT_TTL_COMMENT_RE =
  /\s*<!--\s*verified:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+ttl:(\d+)d\s*-->\s*$/;
const VALID_FACT_KEY_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

export type ProjectFactInput = {
  key: string;
  value: string;
  ttlDays?: number;
};

function boundSlugLength(sanitized: string): string {
  if (sanitized.length <= MAX_PROJECT_SLUG_LENGTH) return sanitized;
  const hash = createHash("sha256").update(sanitized).digest("hex").slice(0, 8);
  return `${sanitized.slice(0, MAX_PROJECT_SLUG_LENGTH - 9)}-${hash}`;
}

/**
 * Normalize a raw project slug candidate to a canonical lowercase slug.
 * Strips a trailing `.git` suffix and uses a deterministic hash suffix when length exceeds 64 chars.
 * Only rejects ephemeral worktree IDs (`wt-*`, `wt_*`, `worktree-*`, `worktree_*`, bare hex)
 * when `rejectEphemeralWorktreeId` is set (unanchored fallback paths without a repo container).
 */
export function normalizeProjectSlugCandidate(
  raw: string | undefined,
  options?: { rejectEphemeralWorktreeId?: boolean },
): string | undefined {
  if (!raw || raw.includes("\0")) return undefined;
  let trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().endsWith(".git")) {
    trimmed = trimmed.slice(0, -4);
  }
  if (!trimmed || trimmed === "." || trimmed === "..") return undefined;
  const sanitized = boundSlugLength(trimmed.replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase());
  if (!sanitized || sanitized === "." || sanitized === "..") return undefined;
  if (!/[a-z0-9]/.test(sanitized)) return undefined;
  if (sanitized === "worktrees" || sanitized === ".git") return undefined;
  if (options?.rejectEphemeralWorktreeId && EPHEMERAL_WORKTREE_SLUG_RE.test(sanitized)) {
    return undefined;
  }
  return sanitized;
}

function slugFromPath(rawPath: string | undefined): string | undefined {
  if (!rawPath || rawPath.includes("\0")) return undefined;
  const replaced = rawPath.trim().replaceAll("\\", "/");
  if (!replaced) return undefined;

  // Reject any path containing a `..` traversal segment before lexical normalization.
  if (replaced.split("/").includes("..")) return undefined;

  let normalized = path.posix.normalize(replaced).replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized === "/" ||
    normalized.startsWith("../") ||
    normalized.endsWith("/..") ||
    normalized.includes("/../")
  ) {
    return undefined;
  }

  // Strip a trailing `/.git` directory so `/srv/repos/my-app/.git` resolves to `my-app`.
  if (normalized.toLowerCase().endsWith("/.git")) {
    normalized = normalized.slice(0, -5).replace(/\/+$/, "");
    if (!normalized) return undefined;
  }

  // 1. Anchored Cloud T3 worktree roots first (highest specificity).
  const homeWorktreeMatch = HOME_RAKAZO_WORKTREE_RE.exec(normalized);
  if (homeWorktreeMatch?.[1]) {
    return normalizeProjectSlugCandidate(homeWorktreeMatch[1]);
  }

  // 2. Anchored Cloud T3 project roots BEFORE unanchored worktree patterns
  // so nested fixtures like `/home/rakazo/t3-projects/my-app/tests/worktrees/fixture/case1`
  // or `fixtures/.rakazo-t3/worktrees/evil/wt-1` still resolve to `my-app`.
  const t3ProjectMatch = HOME_T3_PROJECTS_RE.exec(normalized);
  if (t3ProjectMatch?.[1]) {
    return normalizeProjectSlugCandidate(t3ProjectMatch[1]);
  }

  // 3. Unanchored `.rakazo-t3/worktrees/<repo>/<wt>` container path.
  const rakazoWorktreeMatch = RAKAZO_WORKTREE_RE.exec(normalized);
  if (rakazoWorktreeMatch?.[1]) {
    return normalizeProjectSlugCandidate(rakazoWorktreeMatch[1]);
  }

  // 3. Generic `.git/worktrees/<wt>` metadata path: take the repo dir immediately before `.git`.
  const gitMetaMatch = GIT_WORKTREE_META_RE.exec(normalized);
  if (gitMetaMatch?.[1]) {
    return normalizeProjectSlugCandidate(gitMetaMatch[1]);
  }

  // 4. Generic `/worktrees/<repo>/<wt>` container path.
  const genericWorktreeMatch = GENERIC_WORKTREE_RE.exec(normalized);
  if (genericWorktreeMatch?.[1]) {
    return normalizeProjectSlugCandidate(genericWorktreeMatch[1]);
  }

  // 5. Unanchored fallback basename: reject ephemeral worktree IDs so bare `/tmp/wt-9f2a1`
  // never creates orphan project docs.
  const lastSegment = normalized.split("/").filter(Boolean).at(-1);
  return normalizeProjectSlugCandidate(lastSegment, { rejectEphemeralWorktreeId: true });
}

/**
 * Resolve the canonical lowercase project slug from workspace/worktree/repo roots.
 * Strips worktree paths like `/home/rakazo/.rakazo-t3/worktrees/<repo>/<wt-id>` or
 * `/worktrees/<repo>/<wt-id>` to `<repo>` and never emits ephemeral worktree IDs from
 * unanchored fallback paths.
 */
export function resolveCanonicalProjectSlug(input: {
  workspaceRoot?: string;
  worktreePath?: string;
  repoRoot?: string;
}): string | undefined {
  for (const candidate of [input.repoRoot, input.workspaceRoot, input.worktreePath]) {
    const slug = slugFromPath(candidate);
    if (slug) return slug;
  }
  return undefined;
}

function formatVerifiedIso(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sanitizeFactValue(raw: string): string {
  let cleaned = raw;
  for (;;) {
    const next = cleaned.replace(/<!--[\s\S]*?-->/g, "");
    if (next === cleaned) break;
    cleaned = next;
  }
  for (;;) {
    const next = cleaned.replace(/<!--|-->/g, "");
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

interface MarkdownFenceState {
  char: "`" | "~";
  length: number;
}

function updateMarkdownFenceState(
  activeFence: MarkdownFenceState | undefined,
  line: string,
): { nextFence: MarkdownFenceState | undefined; isFenceLine: boolean } {
  const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch?.[1]) {
    return { nextFence: activeFence, isFenceLine: false };
  }
  const run = fenceMatch[1];
  const rest = fenceMatch[2] ?? "";
  const char = run[0] as "`" | "~";
  if (!activeFence) {
    // CommonMark: backtick fence info strings cannot contain backticks.
    if (char === "`" && rest.includes("`")) {
      return { nextFence: undefined, isFenceLine: false };
    }
    return { nextFence: { char, length: run.length }, isFenceLine: true };
  }
  if (activeFence.char === char && run.length >= activeFence.length && rest.trim() === "") {
    return { nextFence: undefined, isFenceLine: true };
  }
  return { nextFence: activeFence, isFenceLine: false };
}

function normalizeTtlDays(ttlDays: number | undefined): number {
  if (ttlDays === undefined || !Number.isFinite(ttlDays)) return DEFAULT_PROJECT_FACT_TTL_DAYS;
  return Math.max(1, Math.floor(ttlDays));
}

function renderKeyedFactLine(key: string, value: string, now: Date, ttlDays: number): string {
  return `- [key:${key}] ${value} <!-- verified:${formatVerifiedIso(now)} ttl:${ttlDays}d -->`;
}

function isTestCmdKey(key: string): boolean {
  return key === "test_cmd" || key.startsWith("test_cmd:");
}

/**
 * Upsert keyed, TTL-annotated engineering facts into a project memory document.
 * Replaces existing entries with the same key in-place, collapses duplicates, and cleanly
 * migrates legacy unkeyed `Repository type:` and `Verified passing test command:` lines.
 */
export function upsertProjectFacts(
  existingMarkdown: string,
  facts: readonly ProjectFactInput[],
  now: Date = new Date(),
): { content: string; changed: boolean } {
  const incomingByKey = new Map<string, string>();
  const orderedKeys: string[] = [];

  for (const fact of facts) {
    const key = fact.key.trim();
    if (!VALID_FACT_KEY_RE.test(key)) continue;
    const value = sanitizeFactValue(fact.value);
    if (!value) continue;
    const ttlDays = normalizeTtlDays(fact.ttlDays);
    if (!incomingByKey.has(key)) {
      orderedKeys.push(key);
    }
    incomingByKey.set(key, renderKeyedFactLine(key, value, now, ttlDays));
  }

  if (incomingByKey.size === 0) {
    return { content: existingMarkdown, changed: false };
  }

  const incomingTestCmdKeys = orderedKeys.filter(isTestCmdKey);
  const normalizedExisting = existingMarkdown.replace(/\r\n/g, "\n");
  const lines = normalizedExisting
    ? (normalizedExisting.endsWith("\n")
        ? normalizedExisting.slice(0, -1)
        : normalizedExisting
      ).split("\n")
    : [];

  const emittedKeys = new Set<string>();
  const nextLines: string[] = [];
  let activeFence: MarkdownFenceState | undefined;

  for (const line of lines) {
    const fence = updateMarkdownFenceState(activeFence, line);
    activeFence = fence.nextFence;
    if (fence.isFenceLine || activeFence) {
      nextLines.push(line);
      continue;
    }

    const keyedMatch = KEYED_FACT_LINE_RE.exec(line);
    if (keyedMatch?.[1]) {
      const lineKey = keyedMatch[1];
      const replacement = incomingByKey.get(lineKey);
      if (replacement !== undefined) {
        if (!emittedKeys.has(lineKey)) {
          nextLines.push(replacement);
          emittedKeys.add(lineKey);
        }
        continue;
      }
      nextLines.push(line);
      continue;
    }

    if (LEGACY_REPO_TYPE_LINE_RE.test(line) && incomingByKey.has("repo_type")) {
      if (!emittedKeys.has("repo_type")) {
        nextLines.push(incomingByKey.get("repo_type")!);
        emittedKeys.add("repo_type");
      }
      continue;
    }

    if (LEGACY_TEST_CMD_LINE_RE.test(line) && incomingTestCmdKeys.length > 0) {
      for (const testKey of incomingTestCmdKeys) {
        if (!emittedKeys.has(testKey)) {
          nextLines.push(incomingByKey.get(testKey)!);
          emittedKeys.add(testKey);
        }
      }
      continue;
    }

    nextLines.push(line);
  }

  for (const key of orderedKeys) {
    if (!emittedKeys.has(key)) {
      nextLines.push(incomingByKey.get(key)!);
      emittedKeys.add(key);
    }
  }

  const nextContent = nextLines.length > 0 ? `${nextLines.join("\n")}\n` : "";
  return {
    content: nextContent,
    changed: nextContent !== existingMarkdown,
  };
}

function isExpiredFactLine(line: string, nowMs: number): boolean {
  if (!KEYED_FACT_LINE_RE.test(line)) return false;
  const match = FACT_TTL_COMMENT_RE.exec(line);
  if (!match?.[1] || !match[2]) return false;
  const verifiedMs = Date.parse(match[1]);
  const ttlDays = Number.parseInt(match[2], 10);
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(ttlDays)) return false;
  if (ttlDays <= 0) return true;
  return nowMs > verifiedMs + ttlDays * MS_PER_DAY;
}

/**
 * Filter out keyed project fact lines whose end-of-line `<!-- verified:<iso> ttl:<days>d -->`
 * TTL has expired. Non-keyed human-written lines and fenced code blocks are preserved untouched.
 */
export function filterFreshProjectFacts(markdown: string, now: Date = new Date()): string {
  if (!markdown) return "";
  const nowMs = now.getTime();
  const normalized = markdown.replace(/\r\n/g, "\n");
  const hadTrailingNewline = normalized.endsWith("\n");
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  let activeFence: MarkdownFenceState | undefined;
  const kept: string[] = [];
  for (const line of lines) {
    const fence = updateMarkdownFenceState(activeFence, line);
    activeFence = fence.nextFence;
    if (fence.isFenceLine || activeFence) {
      kept.push(line);
      continue;
    }
    if (isExpiredFactLine(line, nowMs)) continue;
    kept.push(line);
  }
  if (kept.length === 0 || kept.every((line) => line.trim() === "")) return "";
  return `${kept.join("\n")}${hadTrailingNewline ? "\n" : ""}`;
}
