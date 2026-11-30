import type { RunActivity } from "@rakazo/contracts";
import { RunActivityEventSchema } from "@rakazo/contracts";

type ActivityEvent = {
  type: string;
  runId?: string | null;
  seq: number;
  payload: unknown;
};

/** Shared between the live reducer and the server's ordered snapshot replay. */
export function reduceRunActivities(
  previous: RunActivity[],
  event: ActivityEvent,
  expectedAttempt?: number | null,
): RunActivity[] {
  if (event.type === "thread.cleared") return previous.length ? [] : previous;
  const runId = event.runId;
  if (!runId) return previous;
  const existing = previous.find((entry) => entry.runId === runId);
  if (
    event.type === "run.started" ||
    event.type === "run.waiting_input" ||
    event.type === "run.waiting_limit" ||
    event.type === "computer.takeover.requested" ||
    event.type === "computer.takeover.released" ||
    event.type === "run.completed" ||
    event.type === "run.failed" ||
    event.type === "run.cancelled"
  ) {
    return existing ? previous.filter((entry) => entry !== existing) : previous;
  }
  const store = (entry: RunActivity) => [...previous.filter((item) => item !== existing), entry];
  if (event.type === "thread.message.created" && isVisibleRunReply(event.payload)) {
    return store({
      ...(existing ?? { runId, attempt: 0, steps: [] }),
      lastReplySeq: event.seq,
    });
  }
  if (event.type !== "run.activity") return previous;
  const activity = RunActivityEventSchema.safeParse(event.payload).data;
  if (
    !activity ||
    (expectedAttempt !== undefined && activity.attempt !== expectedAttempt) ||
    (existing && activity.attempt < existing.attempt)
  )
    return previous;
  const current =
    existing?.attempt === activity.attempt
      ? existing
      : { runId, attempt: activity.attempt, steps: [] };
  if (activity.phase === "end") {
    if (!current.steps.some(({ stepId }) => stepId === activity.stepId)) return previous;
    return store({
      ...current,
      steps: current.steps.filter(({ stepId }) => stepId !== activity.stepId),
    });
  }
  const { stepId, kind, object } = activity;
  if (stepId <= (current.lastStartedStepId ?? 0)) return previous;
  return store({
    ...current,
    steps: [...current.steps, { stepId, kind, ...(object ? { object } : {}), seq: event.seq }],
    lastStartedStepId: stepId,
    lastStartedSeq: event.seq,
  });
}

function isVisibleRunReply(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { role, blocks } = value as { role?: unknown; blocks?: unknown };
  return (
    role === "bot" &&
    Array.isArray(blocks) &&
    blocks.some((block: unknown) => {
      if (!block || typeof block !== "object") return false;
      const { kind, text } = block as { kind?: unknown; text?: unknown };
      if (kind === "text") return typeof text === "string" && Boolean(text.trim());
      return (
        kind === "file" ||
        kind === "image" ||
        kind === "page" ||
        kind === "chart" ||
        kind === "card"
      );
    })
  );
}
