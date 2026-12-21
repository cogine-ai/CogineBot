/**
 * Canonical project slug resolution and keyed, TTL-annotated project facts for durable Bot memory.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_PROJECT_FACT_TTL_DAYS = 30;
const MAX_PROJECT_SLUG_LENGTH = 64;

const WORKTREE_PATH_RE = /(?:^|\/)(?:\.rakazo-t3\/)?worktrees\/([^/]+)\/[^/]+(?:\/.*)?$/;
const GIT_WORKTREE_META_RE = /(?:^|\/)([^/]+)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/;
const T3_PROJECTS_PATH_RE = /(?:^|\/)t3-projects\/([^/]+)(?:\/.*)?$/;
const EPHEMERAL_WORKTREE_SLUG_RE = /^(?:wt|worktree)-[a-z0-9._-]+$/i;

const KEYED_FACT_LINE_RE = /^\s*-\s+\[key:([a-zA-Z0-9._:-]+)\]\s+/;
const LEGACY_REPO_TYPE_LINE_RE = /^\s*(?:-\s+)?Repository type:\s*/i;
const LEGACY_TEST_CMD_LINE_RE = /^\s*(?:-\s+)?Verified passing test command:\s*/i;
const FACT_TTL_COMMENT_RE = /<!--\s*verified:([^\s]+)\s+ttl:(\d+)d\s*-->/i;
const VALID_FACT_KEY_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

export type ProjectFactInput = {
  key: string;
  value: string;
  ttlDays?: number;
};

/** Normalize a raw project slug candidate and reject ephemeral worktree IDs or path traversal tokens. */
export function normalizeProjectSlugCandidate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, MAX_PROJECT_SLUG_LENGTH);
  if (!sanitized || sanitized === "." || sanitized === "..") return undefined;
  if (!/[a-zA-Z0-9]/.test(sanitized)) return undefined;
  if (sanitized.toLowerCase() === "worktrees" || sanitized === ".git") return undefined;
  if (EPHEMERAL_WORKTREE_SLUG_RE.test(sanitized)) return undefined;
  return sanitized;
}

function slugFromPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const normalized = rawPath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return undefined;

  const gitMetaMatch = GIT_WORKTREE_META_RE.exec(normalized);
  if (gitMetaMatch?.[1]) {
    return normalizeProjectSlugCandidate(gitMetaMatch[1]);
  }

  const worktreeMatch = WORKTREE_PATH_RE.exec(normalized);
  if (worktreeMatch?.[1]) {
    return normalizeProjectSlugCandidate(worktreeMatch[1]);
  }

  const t3ProjectMatch = T3_PROJECTS_PATH_RE.exec(normalized);
  if (t3ProjectMatch?.[1]) {
    return normalizeProjectSlugCandidate(t3ProjectMatch[1]);
  }

  const lastSegment = normalized.split("/").filter(Boolean).at(-1);
  return normalizeProjectSlugCandidate(lastSegment);
}

/**
 * Resolve the canonical project slug from workspace/worktree/repo roots.
 * Strips worktree paths like `/home/rakazo/.rakazo-t3/worktrees/<repo>/<wt-id>` or
 * `/worktrees/<repo>/<wt-id>` to `<repo>` and never emits ephemeral worktree IDs.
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
  return raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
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

  for (const line of lines) {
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
  const match = FACT_TTL_COMMENT_RE.exec(line);
  if (!match?.[1] || !match[2]) return false;
  const verifiedMs = Date.parse(match[1]);
  const ttlDays = Number.parseInt(match[2], 10);
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(ttlDays)) return false;
  if (ttlDays <= 0) return true;
  return nowMs > verifiedMs + ttlDays * MS_PER_DAY;
}

/**
 * Filter out project fact lines whose `<!-- verified:<iso> ttl:<days>d -->` TTL has expired.
 * Non-TTL human-written lines are preserved untouched.
 */
export function filterFreshProjectFacts(markdown: string, now: Date = new Date()): string {
  if (!markdown) return "";
  const nowMs = now.getTime();
  const normalized = markdown.replace(/\r\n/g, "\n");
  const hadTrailingNewline = normalized.endsWith("\n");
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  const kept = lines.filter((line) => !isExpiredFactLine(line, nowMs));
  if (kept.length === 0 || kept.every((line) => line.trim() === "")) return "";
  return `${kept.join("\n")}${hadTrailingNewline ? "\n" : ""}`;
}
