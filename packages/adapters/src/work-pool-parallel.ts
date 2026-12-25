import { sanitizeJsonValue } from "@rakazo/core";
import { redactSensitiveText } from "@rakazo/logging/redaction";
import { z } from "zod";
import type { WorkPoolConfig } from "./work-pool-config.js";

export type WorkPoolVerificationRoleName = "review" | "testing";

export const WorkPoolVerdictFindingSchema = z.strictObject({
  key: z.string().trim().min(1).max(160),
  severity: z.enum(["P0", "P1", "P2"]),
  status: z.enum(["open", "resolved", "dismissed"]),
  title: z.string().trim().min(1).max(240),
  detail: z.string().trim().min(1).max(1000).optional(),
});

export type WorkPoolVerdictFinding = z.infer<typeof WorkPoolVerdictFindingSchema>;

export const WorkPoolSubmitVerdictArgsSchema = z.strictObject({
  itemId: z.string().trim().min(1).max(200).optional(),
  pullRequest: z.union([z.string().trim().min(1).max(300), z.number().int().positive()]).optional(),
  headSha: z
    .string()
    .trim()
    .regex(
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i,
      "Provide the full git commit SHA you inspected (40-char SHA-1 or 64-char SHA-256 hex)",
    ),
  verdict: z.enum(["pass", "changes_requested", "blocked"]),
  summary: z.string().trim().min(1).max(2000),
  findings: z.array(WorkPoolVerdictFindingSchema).max(25).default([]),
});

export function resolveParallelVerifyRoles(
  config: Pick<WorkPoolConfig, "parallelVerifyRoles" | "bots">,
): { review: string; testing: string } | undefined {
  if (config.parallelVerifyRoles) return config.parallelVerifyRoles;
  if (config.bots) {
    if (config.bots.review === config.bots.testing) return undefined;
    return { review: config.bots.review, testing: config.bots.testing };
  }
  return undefined;
}

export function resolveParallelVerifyRoleForBot(
  config: Pick<WorkPoolConfig, "parallelVerifyRoles" | "bots">,
  botName: string,
): WorkPoolVerificationRoleName | null {
  const roles = resolveParallelVerifyRoles(config);
  if (!roles) return null;
  if (botName === roles.review) return "review";
  if (botName === roles.testing) return "testing";
  return null;
}

export function resolveParallelVerifyRoleForIdentity(
  config: Pick<WorkPoolConfig, "parallelVerifyRoleBotIds" | "parallelVerifyRoles" | "bots">,
  identity: { botId: string; botName: string },
): WorkPoolVerificationRoleName | null {
  if (config.parallelVerifyRoleBotIds) {
    if (identity.botId === config.parallelVerifyRoleBotIds.review) return "review";
    if (identity.botId === config.parallelVerifyRoleBotIds.testing) return "testing";
    return null;
  }
  return resolveParallelVerifyRoleForBot(config, identity.botName);
}

export function isPrivilegedWorkPoolRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Parses single or multi-assignee owner fields (e.g., "审查, 测试" or "Review、Testing").
 * Checks exact full-string match first so a Bot name containing punctuation still matches whole.
 */
export function parseWorkPoolOwners(
  rawOwner: string | null | undefined,
  knownBotNames: ReadonlySet<string>,
): string[] {
  const trimmed = rawOwner?.trim() ?? "";
  if (!trimmed) return [];
  if (knownBotNames.has(trimmed)) return [trimmed];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const part of trimmed.split(/[,，、\n]+/)) {
    const candidate = part.trim();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    names.push(candidate);
  }
  return names;
}

export function sanitizeVerdictText(text: string, maxChars: number): string {
  const sliced = redactSensitiveText(text).replaceAll("\0", "\uFFFD").trim().slice(0, maxChars);
  return sanitizeJsonValue(sliced).trim();
}

export function sanitizeVerdictFindings(
  findings: readonly WorkPoolVerdictFinding[],
): WorkPoolVerdictFinding[] {
  const seen = new Set<string>();
  const result: WorkPoolVerdictFinding[] = [];
  for (const finding of findings) {
    const key = sanitizeVerdictText(finding.key, 160);
    const title = sanitizeVerdictText(finding.title, 240);
    if (!key || !title || seen.has(key)) continue;
    seen.add(key);
    const detail = finding.detail ? sanitizeVerdictText(finding.detail, 1000) : undefined;
    result.push({
      key,
      severity: finding.severity,
      status: finding.status,
      title,
      ...(detail ? { detail } : {}),
    });
  }
  return result;
}
