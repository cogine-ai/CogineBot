/** Delegated tasks a run that serves a person names, newest first when there are more. */
export const MAX_CONTEXT_TASKS = 5;
/** Longest task title the instruction carries; the title comes from the delegated tool's side. */
const MAX_TASK_TITLE_CHARS = 100;

/** A delegated task that is still being watched, as the Bot should see it. */
export type ContinuationTask = { title: string; t3ThreadId: string };

function describeTask(task: ContinuationTask): string {
  const title = task.title.replace(/\s+/g, " ").trim().slice(0, MAX_TASK_TITLE_CHARS) || "Untitled";
  return `${JSON.stringify(title)} (T3 thread ${JSON.stringify(task.t3ThreadId)})`;
}

/**
 * The instruction block a run in a chat with delegated work starts with: the tasks in flight and
 * whose request the continued task works on. Undefined when there is nothing to carry.
 */
export function formatContinuationInstruction(input: {
  tasks?: readonly ContinuationTask[];
  /** One line saying whose teammate request the continued task works on. */
  servedRequest?: string | undefined;
}): string | undefined {
  const tasks = input.tasks ?? [];
  if (!tasks.length) return input.servedRequest;
  const lines = [
    `Delegated tasks in flight in this chat, which the platform watches and wakes you for when one ends or needs you: ${tasks
      .map(describeTask)
      .join("; ")}.`,
  ];
  if (input.servedRequest) lines.push(input.servedRequest);
  return lines.join("\n\n");
}
