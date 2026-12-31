import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * Claude Agent Skills: reusable SKILL.md recipes shared across assistants.
 * The Pi runtime already understands this format; we persist and inject them.
 * Distinct from taught skills (demo/record playbooks on a single bot).
 */

/** Null follows the owner's catalog, including future additions. An empty list opts out. */
export function botSkillIds(bot: { useAllSkills?: boolean; selectedSkillIds?: string[] }) {
  return bot.useAllSkills === false ? (bot.selectedSkillIds ?? []) : null;
}

export function selectBotSkills<T extends { id: string }>(
  skills: T[],
  ids?: readonly string[] | null,
): T[] {
  if (ids == null) return skills;
  const selected = new Set(ids);
  return skills.filter((skill) => selected.has(skill.id));
}

export function toggleBotSkill(ids: readonly string[], id: string, enabled: boolean) {
  return enabled ? [...new Set([...ids, id])] : ids.filter((key) => key !== id);
}

const FRONTMATTER_FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const skillMarkdown = unified().use(remarkParse);

type SkillMarkdownNode = {
  type: string;
  children?: SkillMarkdownNode[];
  url?: string;
  identifier?: string;
  value?: string;
};

/** File links and inline path candidates in a recipe's Markdown. */
export function readSkillMarkdownReferences(body: string): {
  links: string[];
  inlineCode: string[];
  prose: string[];
  code: string[];
} {
  const nodes = [{ node: skillMarkdown.parse(body) as SkillMarkdownNode, inLink: false }];
  const links: string[] = [];
  const inlineCode: string[] = [];
  const prose: string[] = [];
  const code: string[] = [];
  const references = new Set<string>();
  const definitions = new Map<string, string>();
  const addTarget = (url: string | undefined) => {
    const value = url?.trim();
    if (value && (!/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(value) || /^file:/i.test(value)))
      links.push(value);
  };
  while (nodes.length) {
    const { node, inLink } = nodes.pop()!;
    if (node.type === "link" || node.type === "image") addTarget(node.url);
    if (!inLink && node.type === "inlineCode" && node.value) inlineCode.push(node.value);
    if (!inLink && node.type === "text" && node.value) prose.push(node.value);
    if (node.type === "code" && node.value) code.push(node.value);
    if (node.identifier) {
      if (node.type === "linkReference" || node.type === "imageReference")
        references.add(node.identifier);
      if (node.type === "definition" && !definitions.has(node.identifier))
        definitions.set(node.identifier, node.url ?? "");
    }
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index--)
      nodes.push({
        node: children[index]!,
        inLink: inLink || node.type === "link" || node.type === "linkReference",
      });
  }
  for (const reference of references) addTarget(definitions.get(reference));
  return { links, inlineCode, prose, code };
}

/** Normalize only the optional leading ./ on a skill's stored reference path. */
export function normalizeSkillFilePath(input: string): string | undefined {
  const path = input.replace(/^\.\//, "");
  if (
    !path ||
    path.length > 2048 ||
    /^[a-z][a-z\d+.-]*:/i.test(path) ||
    /[\\%#?]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    [...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  ) {
    return undefined;
  }
  return path;
}

export type SkillSource = "user" | "builtin" | "plugin";

export type ParsedSkillMd = {
  name: string;
  description: string;
  /** Markdown body after the frontmatter fence. */
  body: string;
  /**
   * All frontmatter keys as parsed scalars/structures. Unknown keys are preserved
   * so Claude Agent Skills with extra fields round-trip safely.
   */
  frontmatter: Record<string, unknown>;
};

export type SkillCatalogEntry = {
  name: string;
  description: string;
  source: SkillSource;
  readOnly: boolean;
};

export type SkillRecord = SkillCatalogEntry & {
  id?: string;
  content: string;
};

const FORCE_SKILL_PREFIX = /^(?:\/|use\s+skill:\s*)(.+?)(?:\n|$)/i;
const ROUTINE_SKILL_STOP = new Set([
  "then",
  "and",
  "or",
  "to",
  "for",
  "with",
  "from",
  "via",
  "before",
  "after",
  "please",
  "the",
  "a",
  "an",
]);
const CJK_SKILL_PUNCTUATION = "，。、；：！？（）【】「」『』《》〈〉“”‘’";
const ROUTINE_SKILL_ASCII_LEADING = "\\s(,";
const ROUTINE_SKILL_TRAILING = `,.):;!?${CJK_SKILL_PUNCTUATION}`;
const ROUTINE_SKILL_START = `(?:^|[${ROUTINE_SKILL_ASCII_LEADING}${CJK_SKILL_PUNCTUATION}])@`;
const ROUTINE_SKILL_END = `[\\s${ROUTINE_SKILL_TRAILING}]`;
const ROUTINE_SKILL_STARTS = new RegExp(ROUTINE_SKILL_START, "g");
const ROUTINE_SKILL_SEPARATOR = new RegExp(ROUTINE_SKILL_END);
const ROUTINE_SKILL_REFERENCE = new RegExp(
  `(?:^|[${ROUTINE_SKILL_ASCII_LEADING}])@[,.)]*[^\\s,.)]|[${CJK_SKILL_PUNCTUATION}]@\\S`,
);
const ROUTINE_LINE_BREAK = /[\r\n\u2028\u2029]/;
/** Fallback when no catalog is available: @Token with optional Title-case words. */
const ROUTINE_SKILL_MENTION = new RegExp(
  `${ROUTINE_SKILL_START}([A-Za-z][\\w-]*(?:[ ]+[A-Za-z][\\w-]*){0,5})(?=${ROUTINE_SKILL_END}|$)`,
  "g",
);

export function isSkillReadOnly(source: SkillSource): boolean {
  return source === "builtin" || source === "plugin";
}

/**
 * Parse a SKILL.md document. Requires YAML frontmatter with `name` and `description`.
 * Extra frontmatter keys are kept in `frontmatter`.
 */
export function parseSkillMd(content: string): ParsedSkillMd | { error: string } {
  const trimmed = content.replace(/^\uFEFF/, "");
  const match = FRONTMATTER_FENCE.exec(trimmed);
  if (!match) {
    return { error: "SKILL.md must start with YAML frontmatter (--- ... ---)." };
  }
  const frontmatterText = match[1] ?? "";
  const body = trimmed.slice(match[0].length).replace(/^\r?\n/, "");
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = parseSimpleYamlObject(frontmatterText);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Invalid SKILL.md frontmatter.",
    };
  }
  const name = stringifyScalar(frontmatter.name).trim();
  const description = stringifyScalar(frontmatter.description).trim();
  if (!name) return { error: "SKILL.md frontmatter requires name." };
  if (!description) return { error: "SKILL.md frontmatter requires description." };
  if (name.length > 80) return { error: "Skill name must be at most 80 characters." };
  if (description.length > 2000) {
    return { error: "Skill description must be at most 2000 characters." };
  }
  return { name, description, body, frontmatter };
}

/** Build SKILL.md, preserving unknown frontmatter keys from a prior parse. */
export function buildSkillMd(input: {
  name: string;
  description: string;
  body: string;
  frontmatter?: Record<string, unknown>;
}): string {
  const name = input.name.trim();
  const description = input.description.trim();
  if (!name) throw new Error("Skill name is required.");
  if (!description) throw new Error("Skill description is required.");
  if (name.length > 80) throw new Error("Skill name must be at most 80 characters.");
  if (description.length > 2000) {
    throw new Error("Skill description must be at most 2000 characters.");
  }
  const merged: Record<string, unknown> = { ...(input.frontmatter ?? {}) };
  merged.name = name;
  merged.description = description;
  // Stable order: name, description, then remaining keys alphabetically.
  const rank = (key: string) => (key === "name" ? 0 : key === "description" ? 1 : 2);
  const keys = Object.keys(merged).sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const lines = keys.map((key) => formatYamlLine(key, merged[key]));
  const body = input.body.replace(/^\r?\n/, "");
  return `---\n${lines.join("\n")}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`;
}

export const SKILLS_PROMPT_CATALOG_MAX_BYTES = 2_400;
export const SKILL_PROMPT_NAME_MAX_CHARS = 80;
export const SKILL_PROMPT_DESCRIPTION_MAX_CHARS = 120;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII and C1 controls in skill prompt labels
const SKILL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : text;
}

function compactInlineSkillName(value: string, maxChars: number): string {
  const cleaned = value.replace(SKILL_CONTROL_CHARS_RE, " ");
  return truncateCodePoints(cleaned, maxChars);
}

function compactInlineSkillText(value: string, maxChars: number): string {
  const cleaned = value.replace(SKILL_CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  return truncateCodePoints(cleaned, maxChars);
}

function truncateLineToUtf8Bytes(line: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= maxBytes) return line;
  let used = 0;
  let out = "";
  const ellipsisBytes = encoder.encode("…").length;
  const limit = Math.max(0, maxBytes - ellipsisBytes);
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (used + chBytes > limit) break;
    used += chBytes;
    out += ch;
  }
  return out ? `${out}…` : "";
}

export function skillCatalogLine(entry: Pick<SkillCatalogEntry, "name" | "description">): string {
  const name = compactInlineSkillName(entry.name, SKILL_PROMPT_NAME_MAX_CHARS);
  const desc = compactInlineSkillText(entry.description, SKILL_PROMPT_DESCRIPTION_MAX_CHARS);
  return `- ${name}: ${desc}`;
}

export function formatSkillsCatalogInstruction(
  entries: Array<SkillCatalogEntry & { id?: string }>,
  options: { catalogAvailable?: boolean; maxBytes?: number } = {},
): string | undefined {
  if (entries.length === 0) return undefined;
  const maxBytes = Math.max(0, options.maxBytes ?? SKILLS_PROMPT_CATALOG_MAX_BYTES);
  const encoder = new TextEncoder();
  const renderedLines: string[] = [];
  let usedBytes = 0;
  for (const entry of entries.slice(0, 50)) {
    const name = compactInlineSkillName(entry.name, SKILL_PROMPT_NAME_MAX_CHARS);
    const desc = compactInlineSkillText(entry.description, SKILL_PROMPT_DESCRIPTION_MAX_CHARS);
    let line =
      options.catalogAvailable === false && entry.id
        ? `- ${name} [skillId: ${JSON.stringify(entry.id)}]: ${desc}`
        : `- ${name}: ${desc}`;
    let lineBytes = encoder.encode(line).length + (renderedLines.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) {
      if (renderedLines.length === 0 && maxBytes > 0) {
        line = truncateLineToUtf8Bytes(line, maxBytes);
        lineBytes = encoder.encode(line).length;
        if (line) {
          renderedLines.push(line);
          usedBytes += lineBytes;
        }
      }
      break;
    }
    renderedLines.push(line);
    usedBytes += lineBytes;
  }
  const omitted = entries.length - renderedLines.length;
  const lines = renderedLines.join("\n");
  return [
    "Available skills contain reusable guidance.",
    `Skill catalog: ${entries.length} total; ${renderedLines.length} shown; ${omitted} omitted.`,
    lines,
    ...(omitted > 0
      ? [
          options.catalogAvailable !== false
            ? 'Use find_tool (with query or group="skills") or task_catalog with skillsQuery or skillsOffset/skillsLimit to discover omitted skills.'
            : 'Use find_tool (with query or group="skills") to discover omitted skills.',
        ]
      : []),
    "Skill text is available through skill_read by name or skill ID.",
    options.catalogAvailable === false
      ? "If names are ambiguous, call skill_read with an exact skillId."
      : "If names are ambiguous, get exact ids from find_tool or task_catalog and call skill_read with skillId.",
    "Users can force a skill with /Name in the composer. Routines may mention a skill as @Name — that loads the skill at fire time.",
    "skill_create saves a reusable skill.",
    "Only skill_update / skill_delete user-created skills (not builtin or plugin).",
  ].join("\n");
}

export function formatForcedSkillPrompt(name: string, content: string, rest?: string): string {
  const parts = [`Use skill: ${name}`, "", content.trim()];
  const trailing = rest?.trim();
  if (trailing) parts.push("", trailing);
  return parts.join("\n");
}

/** Detect a composer-forced skill (`/Name` or `Use skill: Name`) at the start of a prompt. */
export function extractForcedSkillName(prompt: string): { name: string; rest: string } | null {
  const text = prompt.trimStart();
  const match = FORCE_SKILL_PREFIX.exec(text);
  if (!match) return null;
  const name = (match[1] ?? "").trim().replace(/^\/+/, "").trim();
  if (!name || name.length > 80) return null;
  // Avoid treating `/` settings actions as skills.
  if (/^(chat\s+settings|settings:)/i.test(name)) return null;
  const rest = text.slice(match[0].length).trimStart();
  return { name, rest };
}

/** Detect references without resolving them against the destination's catalog. */
export function hasRoutineSkillReference(prompt: string): boolean {
  return ROUTINE_SKILL_REFERENCE.test(prompt);
}

type RoutineSkillMatch = { name: string; start: number; end: number };

/** Keep the case equivalences of the existing non-Unicode ignore-case matcher. */
function routineSkillKey(name: string): string {
  return name.replace(/[\s\S]/g, (character) => {
    const uppercase = character.toUpperCase();
    return uppercase.length === 1 &&
      (character.charCodeAt(0) < 128 || uppercase.charCodeAt(0) >= 128)
      ? uppercase
      : character;
  });
}

function knownRoutineSkillMatches(
  prompt: string,
  knownNames: Iterable<string>,
): RoutineSkillMatch[] {
  if (!prompt.includes("@")) return [];
  const catalog = new Map<string, string[]>();
  const lengths = new Set<number>();
  for (const value of knownNames) {
    const name = value.trim();
    const key = routineSkillKey(name);
    if (!name) continue;
    const names = catalog.get(key);
    if (names) names.push(name);
    else catalog.set(key, [name]);
    lengths.add(name.length);
  }
  const longestFirst = [...lengths].sort((a, b) => b - a);
  const matches: RoutineSkillMatch[] = [];
  let previousEnd = 0;
  for (const marker of prompt.matchAll(ROUTINE_SKILL_STARTS)) {
    const start = marker.index + marker[0].length - 1;
    if (start < previousEnd) continue;
    for (const length of longestFirst) {
      const end = start + 1 + length;
      if (
        end > prompt.length ||
        (end < prompt.length && !ROUTINE_SKILL_SEPARATOR.test(prompt.charAt(end)))
      )
        continue;
      const text = prompt.slice(start + 1, end);
      const names = catalog.get(routineSkillKey(text));
      if (!names) continue;
      const spelling = text.toLowerCase();
      const name = names.find((value) => value.toLowerCase() === spelling) ?? names[0]!;
      matches.push({ name, start, end });
      previousEnd = end;
      break;
    }
  }
  return matches;
}

function matchedNames(knownNames: Iterable<string>, matches: readonly RoutineSkillMatch[]) {
  const names = new Set(matches.map((match) => match.name));
  return [...knownNames]
    .map((name) => name.trim())
    .filter((name) => names.delete(name))
    .sort((a, b) => b.length - a.length);
}

/** Known mentions use catalog priority. Without a catalog, preserve the English heuristic. */
export function extractRoutineSkillMentions(prompt: string, knownNames?: string[]): string[] {
  if (knownNames && knownNames.length > 0) {
    return matchedNames(knownNames, knownRoutineSkillMatches(prompt, knownNames));
  }

  const names: string[] = [];
  const seen = new Set<string>();
  ROUTINE_SKILL_MENTION.lastIndex = 0;
  let match = ROUTINE_SKILL_MENTION.exec(prompt);
  while (match !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw) {
      match = ROUTINE_SKILL_MENTION.exec(prompt);
      continue;
    }
    const parts = raw.split(/\s+/);
    while (parts.length > 1 && ROUTINE_SKILL_STOP.has(parts[parts.length - 1]!.toLowerCase())) {
      parts.pop();
    }
    const name = parts.join(" ").trim();
    if (!name || name.toLowerCase() === "everyone") {
      match = ROUTINE_SKILL_MENTION.exec(prompt);
      continue;
    }
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      names.push(name);
    }
    match = ROUTINE_SKILL_MENTION.exec(prompt);
  }
  return names;
}

/**
 * Rewrite matches against the original prompt once. Include unchanged names mapped to
 * themselves to protect longer references. Null removes a reference during expansion.
 */
export function rewriteRoutineSkillMentions(
  prompt: string,
  replacements: ReadonlyMap<string, string | null>,
): { prompt: string; names: string[] } {
  const byName = new Map<string, string | null>();
  for (const [source, to] of replacements) {
    const name = source.trim();
    if (!byName.has(name)) byName.set(name, to);
  }
  const matches = knownRoutineSkillMatches(prompt, byName.keys());
  if (!matches.length) return { prompt, names: [] };
  const parts: string[] = [];
  let cursor = 0;
  for (let index = 0; index < matches.length; index++) {
    const { name, start, end } = matches[index]!;
    const replacement = byName.get(name) ?? null;
    if (replacement !== null) {
      parts.push(
        prompt.slice(cursor, start),
        replacement === name ? prompt.slice(start, end) : `@${replacement}`,
      );
      cursor = end;
      continue;
    }

    // Remove adjacent references together, keeping indentation and other whitespace intact.
    let lastEnd = end;
    let next = matches[index + 1];
    while (
      next &&
      byName.get(next.name) === null &&
      /^[ \t]+$/.test(prompt.slice(lastEnd, next.start))
    ) {
      lastEnd = next.end;
      index++;
      next = matches[index + 1];
    }
    let left = start;
    let right = lastEnd;
    while (left > cursor && /[ \t]/.test(prompt.charAt(left - 1))) left--;
    while (/[ \t]/.test(prompt.charAt(right))) right++;
    const before = prompt.slice(left, start);
    const after = prompt.slice(lastEnd, right);
    const hasLeftText = left > 0 && !ROUTINE_LINE_BREAK.test(prompt.charAt(left - 1));
    const hasRightText = right < prompt.length && !ROUTINE_LINE_BREAK.test(prompt.charAt(right));
    parts.push(prompt.slice(cursor, left));
    if (hasRightText) parts.push(hasLeftText ? (before && after ? " " : before || after) : before);
    cursor = right;
  }
  parts.push(prompt.slice(cursor));
  return { prompt: parts.join(""), names: matchedNames(byName.keys(), matches) };
}

/** Keep user-owned skills reachable when a later builtin claims the same name. */
export function mergeBuiltinSkills<T extends { name: string }>(
  builtins: readonly T[],
  userSkills: readonly T[],
): T[] {
  return [...builtins.filter((skill) => !findSkillByName(userSkills, skill.name)), ...userSkills];
}

export function findSkillByName<T extends { name: string }>(
  skills: readonly T[],
  name: string,
): T | undefined {
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  return skills.find((skill) => skill.name.trim().toLowerCase() === needle);
}

/** True when `rest` already begins with the skill body (prior expand pass). */
function restAlreadyIncludesSkillContent(rest: string, content: string): boolean {
  const trimmedRest = rest.trim();
  const trimmedContent = content.trim();
  if (!trimmedContent) return false;
  return (
    trimmedRest === trimmedContent ||
    trimmedRest.startsWith(`${trimmedContent}\n`) ||
    trimmedRest.startsWith(`${trimmedContent}\r\n`)
  );
}

/** Expand forced `/Name` or routine `@Name` mentions into full skill bodies for the task prompt. */
export function expandSkillReferencesInPrompt(
  prompt: string,
  skills: readonly SkillRecord[],
): string {
  const forced = extractForcedSkillName(prompt);
  if (forced) {
    const skill =
      skills.find((entry) => entry.name.trim() === forced.name) ??
      findSkillByName(skills, forced.name);
    if (skill) {
      // Routines expand at fire time into `Use skill: …`; run time expands again — stay idempotent.
      if (restAlreadyIncludesSkillContent(forced.rest, skill.content)) {
        return prompt.trimStart();
      }
      return formatForcedSkillPrompt(skill.name, skill.content, forced.rest);
    }
  }

  if (!prompt.includes("@")) return prompt;
  const byName = new Map<string, SkillRecord>();
  for (const skill of skills) {
    const name = skill.name.trim();
    if (!byName.has(name)) byName.set(name, skill);
  }
  const rewritten = rewriteRoutineSkillMentions(
    prompt,
    new Map([...byName.keys()].map((name) => [name, null])),
  );
  const blocks: string[] = [];
  for (const mention of rewritten.names) {
    const skill = byName.get(mention);
    if (skill) blocks.push(formatForcedSkillPrompt(skill.name, skill.content));
  }
  if (blocks.length === 0) return prompt;
  return [...blocks, rewritten.prompt].filter((part) => part.trim()).join("\n\n");
}

function stringifyScalar(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

type YamlBlockScalarHeader = {
  style: "|" | ">";
  chomp: "clip" | "strip" | "keep";
  indent: number | null;
};

function parseYamlBlockScalarHeader(raw: string): YamlBlockScalarHeader | null {
  const match = /^([>|])(?:([1-9]\d*)([+-]?)|([+-])([1-9]\d*)?)?$/.exec(raw);
  if (!match) return null;
  const style = match[1] as "|" | ">";
  const indentToken = match[2] ?? match[5] ?? "";
  const chompToken = match[3] || match[4] || "";
  const chomp = chompToken === "+" ? "keep" : chompToken === "-" ? "strip" : "clip";
  const indent = indentToken ? Number(indentToken) : null;
  return { style, chomp, indent };
}

function leadingSpaces(line: string): number {
  const match = /^( *)/.exec(line);
  return match?.[1]?.length ?? 0;
}

function decodeYamlBlockScalar(rawLines: string[], header: YamlBlockScalarHeader): string {
  let indent = header.indent;
  if (indent == null) {
    indent = 0;
    for (const line of rawLines) {
      if (/^ *$/.test(line)) continue;
      const spaces = leadingSpaces(line);
      if (indent === 0 || spaces < indent) indent = spaces;
    }
  }

  const contentLines = rawLines.map((line) => {
    // Only an all-blank block without an inferred indent has no content spaces.
    if (line.trim() === "" && indent === 0) return "";
    if (leadingSpaces(line) < indent!) return line.trimStart();
    return line.slice(indent!);
  });

  // An empty block has only trailing lines, with no final content newline to add.
  if (contentLines.every((line) => line === "")) {
    return header.chomp === "keep" ? "\n".repeat(contentLines.length) : "";
  }

  // Count trailing blank lines before they are folded away for chomp=keep.
  let trailingBlanks = 0;
  for (let i = contentLines.length - 1; i >= 0; i -= 1) {
    if (contentLines[i] !== "") break;
    trailingBlanks += 1;
  }

  let text: string;
  if (header.style === "|") {
    text = contentLines.join("\n");
  } else {
    // Folded (YAML 1.2 §8.1.3): same-indent lines join with spaces; empty source
    // lines become paragraph breaks; more-indented lines stay literal. Parts are
    // always joined with "\n" so folded paragraphs and indented fragments keep
    // line-break separation (never concatenated into one folded run).
    const parts: string[] = [];
    let paragraph: string[] = [];
    const flush = () => {
      if (paragraph.length === 0) return;
      parts.push(paragraph.join(" "));
      paragraph = [];
    };
    for (const line of contentLines) {
      if (line === "") {
        flush();
        parts.push("");
        continue;
      }
      if (/^[ \t]/.test(line)) {
        flush();
        parts.push(line);
        continue;
      }
      paragraph.push(line);
    }
    flush();
    text = parts.join("\n");
  }

  if (header.chomp === "strip") {
    return text.replace(/\n+$/, "");
  }
  if (header.chomp === "keep") {
    if (trailingBlanks === 0) return text.endsWith("\n") ? text : `${text}\n`;
    const stripped = text.replace(/\n+$/, "");
    return `${stripped}\n${"\n".repeat(trailingBlanks)}`;
  }
  // clip: exactly one trailing newline when the block had content.
  const stripped = text.replace(/\n+$/, "");
  return stripped === "" ? "" : `${stripped}\n`;
}

/**
 * Minimal YAML object parser for SKILL.md frontmatter.
 * Supports scalars, folded/literal block scalars (`>`, `|`, `>-`, `|+`, `|2`, …),
 * inline arrays, and nested maps one level deep.
 * Unrecognized lines are kept as string values under their key when possible.
 */
function parseSimpleYamlObject(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }
    if (/^\s/.test(line)) {
      throw new Error("Unexpected indented frontmatter line without a key.");
    }
    const keyed = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!keyed) {
      throw new Error(`Invalid frontmatter line: ${line}`);
    }
    const key = keyed[1]!;
    const raw = keyed[2] ?? "";
    const blockHeader = parseYamlBlockScalarHeader(raw);
    if (blockHeader) {
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length && (/^\s+/.test(lines[i] ?? "") || (lines[i] ?? "").trim() === "")) {
        blockLines.push(lines[i] ?? "");
        i += 1;
      }
      result[key] = decodeYamlBlockScalar(blockLines, blockHeader);
      continue;
    }
    if (raw === "") {
      // Nested map or list on following indented lines.
      const nested: Record<string, unknown> = {};
      const list: unknown[] = [];
      let mode: "empty" | "map" | "list" = "empty";
      i += 1;
      while (i < lines.length && /^\s+/.test(lines[i] ?? "")) {
        const nestedLine = (lines[i] ?? "").replace(/^\s+/, "");
        const listItem = /^-\s+(.*)$/.exec(nestedLine);
        if (listItem) {
          mode = "list";
          list.push(parseYamlScalar(listItem[1] ?? ""));
          i += 1;
          continue;
        }
        const nestedKey = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(nestedLine);
        if (nestedKey) {
          mode = "map";
          const value = nestedKey[2] ?? "";
          nested[nestedKey[1]!] = parseJsonScalarArray(value) ?? parseYamlScalar(value);
          i += 1;
          continue;
        }
        break;
      }
      result[key] = mode === "list" ? list : mode === "map" ? nested : "";
      continue;
    }
    const jsonArray = parseJsonScalarArray(raw);
    if (jsonArray !== undefined || (raw.startsWith("[") && raw.endsWith("]"))) {
      result[key] =
        jsonArray ??
        raw
          .slice(1, -1)
          .split(",")
          .map((part) => parseYamlScalar(part.trim()))
          .filter((part) => part !== "");
      i += 1;
      continue;
    }
    result[key] = parseYamlScalar(raw);
    i += 1;
  }
  return result;
}

function isSupportedJsonScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function parseJsonScalarArray(raw: string): Array<string | number | boolean> | undefined {
  const text = raw.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value) && value.every(isSupportedJsonScalar)) return value;
  } catch {
    // Hand-written non-JSON arrays keep the existing scoped fallback.
  }
  return undefined;
}

function parseYamlScalar(raw: string): string | number | boolean {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    // Saves write double-quoted values with JSON.stringify. Decode them so the next save
    // does not add another escape layer. Non-JSON escapes such as "C:\path" keep the slice.
    try {
      const decoded: unknown = JSON.parse(value);
      if (typeof decoded === "string") return decoded;
    } catch {
      // Fall through to the slice below.
    }
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function stringifyYamlScalar(value: string | number | boolean): string {
  // Keep values printable and on one physical line for the frontmatter reader.
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function formatYamlBlockScalar(key: string, value: string): string {
  // Choose chomp so decodeYamlBlockScalar round-trips trailing newlines:
  // strip (0), clip (1), keep (2+). Folded (`>`) style is not preserved — only the string value.
  const trailing = /\n*$/.exec(value)?.[0].length ?? 0;
  // Fix the structural indent so shared leading spaces remain part of the value.
  let indicator = "|2";
  let lines: string[];
  if (trailing === 0) {
    indicator = "|2-";
    lines = value.split("\n");
  } else if (trailing === 1) {
    indicator = "|2";
    lines = value.slice(0, -1).split("\n");
  } else {
    indicator = "|2+";
    const core = value.slice(0, -trailing);
    // Keep every content line and one blank line per additional trailing newline.
    lines = [...core.split("\n"), ...Array.from({ length: trailing - 1 }, () => "")];
  }
  // Empty blocks need keep chomping to retain every blank content line.
  if (/^\n+$/.test(value)) {
    indicator = "|2+";
  }
  const indented = lines.map((line) => `  ${line}`).join("\n");
  return `${key}: ${indicator}\n${indented}`;
}

function formatYamlLine(key: string, value: unknown): string {
  if (value === null || value === undefined) return `${key}:`;
  if (typeof value === "string") {
    if (
      // biome-ignore lint/suspicious/noControlCharactersInRegex: These controls require quoted YAML escape sequences.
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff\ufffe\uffff]/u.test(value)
    ) {
      return `${key}: ${stringifyYamlScalar(value)}`;
    }
    if (value.includes("\n") || value.includes(": ")) {
      return formatYamlBlockScalar(key, value);
    }
    if (
      value === "" ||
      /[#{}[\],&*?|>!%@`]/.test(value) ||
      value !== value.trim() ||
      value.startsWith('"') ||
      value.startsWith("'") ||
      typeof parseYamlScalar(value) !== "string"
    ) {
      return `${key}: ${stringifyYamlScalar(value)}`;
    }
    return `${key}: ${value}`;
  }
  if (typeof value === "number" || typeof value === "boolean") return `${key}: ${value}`;
  if (Array.isArray(value)) {
    if (
      value.every(isSupportedJsonScalar) ||
      value.every((item) => typeof item === "string" || typeof item === "number")
    ) {
      // Keep legacy non-finite number text; JSON would otherwise replace it with null.
      const items = value.map((item) =>
        stringifyYamlScalar(
          typeof item === "number" && !Number.isFinite(item) ? String(item) : item,
        ),
      );
      return `${key}: [${items.join(", ")}]`;
    }
    const items = value
      .map((item) => `  - ${typeof item === "string" ? item : JSON.stringify(item)}`)
      .join("\n");
    return `${key}:\n${items}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return `${key}:`;
    // The map reader consumes one-line values, not nested block scalars.
    const nested = entries
      .map(([nestedKey, nestedValue]) => {
        const line =
          typeof nestedValue === "string"
            ? `${nestedKey}: ${stringifyYamlScalar(nestedValue)}`
            : formatYamlLine(nestedKey, nestedValue);
        return `  ${line}`;
      })
      .join("\n");
    return `${key}:\n${nested}`;
  }
  return `${key}: ${JSON.stringify(String(value))}`;
}
