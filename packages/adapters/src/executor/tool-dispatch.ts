import type {
  AgentToolCompletion,
  AgentToolResultForHistory,
  ToolResultHistoryReference,
} from "@rakazo/adapter-kit";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { storeToolResultHistory, TOOL_RESULT_HISTORY_MAX_BYTES } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { redactShellStreams } from "../agent-environment.js";
import { isToolPauseResult } from "../approval-effect.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../builtin-tools.js";
import { withComputerScreenAvailability } from "../computer-screens.js";
import { sanitizeConnectorError, tryRedactConnectorPayload } from "../connector-safety.js";
import { TOOL_RESULT_HISTORY_MIN_LENGTH } from "../context-selection.js";
import { CATALOG_LOAD, CATALOG_SEARCH } from "../lazy-tool-catalog.js";
import { isRunningShellCommand } from "../shell-command-stream.js";
import { isFailedToolResult, toolResultError } from "../tool-result-error.js";

function isAuditableToolResult(value: unknown): value is {
  kind: "agent_tool_result";
  content: unknown[];
  details: unknown;
} {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === "agent_tool_result" &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

export function toolCompletionFromResult(
  base: Pick<AgentToolCompletion, "name" | "executionId" | "durationMs">,
  result: unknown,
): AgentToolCompletion {
  const paused = isToolPauseResult(result);
  if (isFailedToolResult(result)) return { ...base, error: result.error, paused };
  return { ...base, result, paused };
}

/** Commands can return normally while reporting a non-zero exit code. */
export function toolCompletionOutcome(
  completion: AgentToolCompletion,
): "succeeded" | "failed" | undefined {
  if (completion.paused) return undefined;
  const error =
    completion.error === undefined ? toolResultError(completion.result) : completion.error;
  if (error !== undefined) return "failed";
  if (
    isRunningShellCommand(completion.result) ||
    isRunningShellCommand((completion.result as { details?: unknown } | null)?.details)
  )
    return undefined;
  for (const value of completion.name === "shell"
    ? [completion.result, (completion.result as { details?: unknown } | null)?.details]
    : []) {
    if (!value || typeof value !== "object") continue;
    const { code, exitCode } = value as { code?: unknown; exitCode?: unknown };
    const status = typeof code === "number" ? code : exitCode;
    if (typeof status === "number") return status === 0 ? "succeeded" : "failed";
  }
  return "succeeded";
}

export type LoopGuardStop = {
  tool: string;
  reason: "repeated_calls" | "repeated_results";
  count: number;
  failures: number;
};

export function logLoopGuardStop(
  target: { spaceId: string; threadId: string; botId: string; runId: string; trigger: string },
  stop: LoopGuardStop,
  secrets: string[] = [],
): void {
  getLogger().info("run.loop_guard_stopped", {
    "run.id": target.runId,
    "space.id": target.spaceId,
    "thread.id": target.threadId,
    "bot.id": target.botId,
    "run.trigger": target.trigger,
    tool: redactSecrets(stop.tool, secrets),
    "loop.reason": stop.reason,
    "loop.count": stop.count,
    "loop.failures": stop.failures,
  });
}

export function toolCompletionAuditPayload(
  completion: AgentToolCompletion,
  secrets: string[] = [],
  observedShellResult = false,
): Record<string, unknown> {
  const durationMs = Number.isFinite(completion.durationMs)
    ? Math.max(0, Math.round(completion.durationMs))
    : 0;
  const error =
    completion.error === undefined ? toolResultError(completion.result) : completion.error;
  let outcome = completion.paused ? "paused" : error === undefined ? "succeeded" : "error";
  if (outcome === "succeeded" && completion.name === "shell") {
    const shellOutcome = toolCompletionOutcome(completion);
    if (shellOutcome === "failed") outcome = "error";
    else if (!observedShellResult) outcome = "unknown";
    else if (shellOutcome === undefined) outcome = "running";
  }
  const payload: Record<string, unknown> = {
    name: redactSecrets(completion.name, secrets),
    executionId: redactSecrets(completion.executionId, secrets),
    durationMs,
    outcome,
  };
  if (error !== undefined) {
    payload.error = sanitizeConnectorError(error, secrets);
  }
  if (!isAuditableToolResult(completion.result)) return payload;

  payload.contentTypes = completion.result.content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const type = (part as { type?: unknown }).type;
    return type === "text" || type === "image" ? [type] : [];
  });
  const details = completion.result.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return payload;
  }
  const record = details as Record<string, unknown>;
  if (typeof record.frameId === "string") {
    payload.frameId = redactSecrets(record.frameId, secrets);
  }
  if (typeof record.capturedAt === "string") {
    payload.capturedAt = record.capturedAt;
  }
  if (typeof record.width === "number" && Number.isFinite(record.width)) {
    payload.width = record.width;
  }
  if (typeof record.height === "number" && Number.isFinite(record.height)) {
    payload.height = record.height;
  }
  return payload;
}

export async function appendToolCompletionAudit(
  deps: { events: Pick<ThreadEvents, "append"> },
  target: { spaceId: string; threadId: string; botId: string; runId: string },
  completion: AgentToolCompletion,
  secrets: string[] = [],
  observedShellResult = false,
): Promise<void> {
  try {
    await deps.events.append({
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      runId: target.runId,
      type: "agent.tool.completed",
      payload: toolCompletionAuditPayload(completion, secrets, observedShellResult),
    });
  } catch (error) {
    // Audit persistence must not change the tool result or strand the run.
    getLogger().warn("agent tool completion audit append failed", {
      error: sanitizeConnectorError(error, secrets),
      tool: redactSecrets(completion.name, secrets),
      executionId: redactSecrets(completion.executionId, secrets),
    });
  }
}

/** A failed complete-view transform must not become a pageable replacement for stored evidence. */
export function redactStoredToolResultView(value: unknown, secrets: string[]): unknown {
  const redacted = tryRedactConnectorPayload(value, secrets);
  if (!redacted.ok) throw new Error(redacted.error);
  return redacted.value;
}

/** Preserve connector outputs that context selection may shorten, never built-in control prompts. */
export async function storeConnectorToolResultHistory(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string; threadId: string; botId: string; activeRunId: string },
  input: AgentToolResultForHistory,
  secrets: string[],
): Promise<ToolResultHistoryReference | undefined> {
  if (
    !input.route ||
    BUILTIN_AGENT_TOOL_NAMES.has(input.name) ||
    [CATALOG_SEARCH, CATALOG_LOAD].includes(input.route.toolName)
  )
    return;
  try {
    const original = JSON.stringify(input.result);
    if (!original || original.length <= TOOL_RESULT_HISTORY_MIN_LENGTH) return;
    if (Buffer.byteLength(original, "utf8") > TOOL_RESULT_HISTORY_MAX_BYTES) return;
    const redacted = tryRedactConnectorPayload(input.result, secrets);
    if (!redacted.ok) return;
    const text = JSON.stringify(redacted.value);
    if (!text) return;
    return await storeToolResultHistory(prisma, scope, {
      name: redactSecrets(input.name, secrets),
      executionId: redactSecrets(input.executionId, secrets),
      text,
      signal: input.signal,
    });
  } catch (error) {
    // A failed storage operation never turns a successful connector call into a failure.
    getLogger().warn("tool result history storage failed", {
      error: sanitizeConnectorError(error, secrets),
    });
  }
}

export async function computerScreenToolResult(
  work: () => Promise<unknown>,
  finish?: (result: unknown) => Promise<unknown>,
) {
  const result = await withComputerScreenAvailability(work);
  return finish ? finish(result) : result;
}

export type UpdateBotPatch = {
  name?: string;
  title?: string;
  description?: string;
  color?: string;
  notifyOnFinish?: boolean;
};

function hasUpdateBotAvatarArgs(args: Record<string, unknown>): boolean {
  return (
    args.color !== undefined || args.artifact_id !== undefined || args.use_attached_image === true
  );
}

export function parseUpdateBotPatch(
  args: Record<string, unknown>,
  currentName: string,
): { error: string } | { patch: UpdateBotPatch } {
  const patch: UpdateBotPatch = {};
  if (args.name !== undefined) patch.name = String(args.name);
  if (args.title !== undefined) patch.title = String(args.title);
  if (args.description !== undefined) patch.description = String(args.description);
  const notifyRaw = args.notifyOnFinish !== undefined ? args.notifyOnFinish : args.notify_on_finish;
  if (notifyRaw !== undefined) {
    if (typeof notifyRaw !== "boolean") {
      return { error: "notifyOnFinish must be true or false." };
    }
    patch.notifyOnFinish = notifyRaw;
  }
  if (Object.keys(patch).length === 0 && !hasUpdateBotAvatarArgs(args)) {
    return {
      error:
        "Provide at least one of name, title, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
    };
  }
  if (patch.name !== undefined) {
    const nextName = patch.name.trim();
    if (!nextName) return { error: "name cannot be empty." };
    if (nextName.length > BOT_NAME_MAX_LENGTH) {
      return { error: `name must be at most ${BOT_NAME_MAX_LENGTH} characters.` };
    }
    patch.name = nextName;
  }
  if (patch.title !== undefined) {
    const nextTitle = patch.title.trim();
    if (nextTitle.length > BOT_TITLE_MAX_LENGTH) {
      return { error: `title must be at most ${BOT_TITLE_MAX_LENGTH} characters.` };
    }
    patch.title = nextTitle;
  }
  if (patch.description !== undefined) {
    const nextDescription = patch.description.trim();
    if (nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return { error: `description must be at most ${BOT_DESCRIPTION_MAX_LENGTH} characters.` };
    }
    patch.description = nextDescription;
  }
  // Placeholder names stay invisible in the header if only title changes;
  // promote the title into name so chat chrome matches the profile update.
  if (patch.name === undefined && patch.title && /^(New Bot|Bot|Untitled)$/i.test(currentName)) {
    patch.name = patch.title.slice(0, BOT_NAME_MAX_LENGTH);
  }
  return { patch };
}

export function commandOutput(
  snapshot: { stdout: string; stderr: string },
  runSecrets: string[],
  withholdPartial: boolean,
) {
  const safe = redactShellStreams(snapshot, runSecrets, { withholdPartial });
  return `${safe.stdout}${safe.stderr}`;
}
