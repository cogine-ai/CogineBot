import type { T3SessionInput, T3SessionPage } from "@rakazo/contracts";
import { parseT3SessionLink } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import type { T3ReadBinding, T3ThreadReader } from "./t3-thread-poll.js";
import { isT3TerminalStatus, T3ThreadReadResult, t3ReadRunStatus } from "./t3-thread-wake.js";

const READ_ATTEMPT_MS = 10_000;
const RETRY_DELAY_MS = 500;

export async function readT3SessionPage(
  readThread: T3ThreadReader,
  binding: T3ReadBinding & { title: string; createdAt: Date },
  botName: string,
  input: T3SessionInput,
  signal?: AbortSignal,
): Promise<T3SessionPage | "not-found" | "unavailable"> {
  // Only the binding supplies the provider's routing identifiers. Older bindings omit the
  // default environment, so confirm their canonical link before exposing the transcript.
  const read = () => {
    const timeout = AbortSignal.timeout(READ_ATTEMPT_MS);
    return readThread(binding, {
      afterPosition: input.afterPosition,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };
  let result = await read();
  if (!result.ok && !signal?.aborted) {
    await abortableDelay(RETRY_DELAY_MS, signal);
    if (!signal?.aborted) result = await read();
  }
  if (!result.ok) return "unavailable";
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
  if (hasMore && (nextPosition == null || nextPosition <= input.afterPosition))
    return "unavailable";

  const runStatus = t3ReadRunStatus(thread, recentRuns);
  let status: T3SessionPage["status"] = "running";
  if ((thread.pendingRequestCount ?? 0) > 0 || thread.status === "blocked") status = "blocked";
  else if (!thread.activeRunId && isT3TerminalStatus(runStatus))
    status = runStatus === "completed" ? "completed" : "failed";
  else if (thread.status === "waiting") status = "blocked";

  const messages: T3SessionPage["messages"] = [];
  for (const item of items) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    if (item.position == null || !Number.isSafeInteger(item.position) || !item.text?.trim())
      continue;
    if (item.position <= input.afterPosition) continue;
    messages.push({
      position: item.position,
      role: item.type === "user_message" ? "bot" : "executor",
      text: item.textTruncated ? `${item.text}…` : item.text,
    });
  }
  return {
    title: thread.title?.trim() || binding.title,
    botName,
    startedAt: thread.createdAt ?? binding.createdAt.toISOString(),
    status,
    nextPosition: hasMore ? (nextPosition ?? null) : null,
    messages,
  };
}
