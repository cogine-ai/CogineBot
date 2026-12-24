import type { T3SessionEntry, T3SessionInput, T3SessionPage } from "@rakazo/contracts";
import { parseT3SessionLink } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import type { T3ReadBinding, T3ThreadReader } from "./t3-thread-poll.js";
import { isT3TerminalStatus, T3ThreadReadResult, t3ReadRunStatus } from "./t3-thread-wake.js";

const READ_ATTEMPT_MS = 10_000;
const RETRY_DELAY_MS = 500;

const activityKinds = new Map<string, T3SessionEntry["kind"]>([
  ["user_message", "bot"],
  ["assistant_message", "executor"],
  ["command_execution", "command"],
  ["file_change", "file"],
  ["reasoning", "reasoning"],
  ["proposed_plan", "plan"],
  ["todo_list", "todo"],
  ["file_search", "search"],
  ["web_search", "search"],
  ["error", "error"],
  ["notification", "event"],
  ["approval_request", "event"],
  ["user_input_request", "event"],
  ["checkpoint", "event"],
  ["run_interrupt_request", "event"],
  ["run_interrupt_result", "event"],
  ["system_notice", "event"],
  ["compaction", "event"],
  ["handoff", "event"],
  ["fork", "event"],
  ["thread_created", "event"],
  ["feedback_request", "event"],
  ["subagent", "event"],
]);

export async function readT3SessionPage(
  readThread: T3ThreadReader,
  binding: T3ReadBinding & { title: string; createdAt: Date },
  botName: string,
  input: T3SessionInput,
  signal?: AbortSignal,
): Promise<T3SessionPage | "not-found" | "unavailable" | "computer-offline"> {
  // Only the binding supplies the provider's routing identifiers. Older bindings omit the
  // default environment, so confirm their canonical link before exposing the transcript.
  const read = () => {
    const timeout = AbortSignal.timeout(READ_ATTEMPT_MS);
    return readThread(binding, {
      afterPosition: input.afterPosition,
      ...(input.item ? { item: input.item } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };
  let result = await read();
  if (!result.ok && !result.computerOffline && !signal?.aborted) {
    await abortableDelay(RETRY_DELAY_MS, signal);
    if (!signal?.aborted) result = await read();
  }
  if (!result.ok) {
    return result.computerOffline && binding.environmentId === input.environmentId
      ? "computer-offline"
      : "unavailable";
  }
  const parsed = T3ThreadReadResult.safeParse(result.data);
  if (!parsed.success) return "unavailable";
  const { thread, recentRuns = [], items = [], hasMore, nextPosition } = parsed.data;
  const link = thread.link ? parseT3SessionLink(thread.link) : undefined;
  if (
    thread.threadId !== binding.t3ThreadId ||
    (link && (link.threadId !== input.threadId || link.environmentId !== input.environmentId)) ||
    (!binding.environmentId && !link)
  ) {
    return "not-found";
  }
  if (!input.item && hasMore && (nextPosition == null || nextPosition <= input.afterPosition))
    return "unavailable";

  const runStatus = t3ReadRunStatus(thread, recentRuns);
  let status: T3SessionPage["status"] = "running";
  if ((thread.pendingRequestCount ?? 0) > 0 || thread.status === "blocked") status = "blocked";
  else if (!thread.activeRunId && isT3TerminalStatus(runStatus))
    status = runStatus === "completed" ? "completed" : "failed";
  else if (thread.status === "waiting") status = "blocked";

  const entries: T3SessionEntry[] = [];
  for (const item of items) {
    if (!item.type || item.position == null || !Number.isSafeInteger(item.position)) continue;
    if (input.item) {
      if (item.position !== input.item.position || item.itemId !== input.item.id) continue;
    } else if (item.position <= input.afterPosition) continue;
    if (item.type === "secret_request" || item.type === "link_request") continue;
    // Raw tool payloads can contain credentials. Only display text for presentation item types.
    const kind = activityKinds.get(item.type);
    const metadataOnly = kind === undefined;
    const title = item.title?.trim() || null;
    const text = metadataOnly ? "" : (item.text ?? "");
    const more =
      !metadataOnly &&
      item.textTruncated &&
      item.itemId &&
      item.itemId.length <= 512 &&
      item.nextTextOffset &&
      item.nextTextOffset > (input.item?.offset ?? 0)
        ? { id: item.itemId, offset: item.nextTextOffset }
        : null;
    if (!(title || text.trim() || metadataOnly || input.item)) continue;
    entries.push({
      position: item.position,
      kind: kind ?? "event",
      title,
      text: !metadataOnly && item.textTruncated && !more ? `${text}…` : text,
      active: item.status === "running" || item.status === "pending" || item.status === "waiting",
      failed: item.status === "failed" || item.type === "error",
      updatedAt: item.updatedAt ?? null,
      more,
    });
  }
  return {
    title: thread.title?.trim() || binding.title,
    botName,
    startedAt: thread.createdAt ?? binding.createdAt.toISOString(),
    status,
    ...(status === "running" &&
    thread.status === "idle" &&
    !thread.activeRunId &&
    !thread.latestRunId &&
    !recentRuns.length
      ? { notStarted: true }
      : {}),
    ...(status === "failed" && runStatus === "interrupted" ? { stopped: true } : {}),
    nextPosition: !input.item && hasMore ? (nextPosition ?? null) : null,
    entries,
  };
}
