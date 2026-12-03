import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob, t3ThreadWatchJob } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES, isConversationalRun, ONCE_ROUTINE_CRON } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  type ContinuationContext,
  type ContinuationTask,
  MAX_CONTEXT_SKILLS,
  MAX_CONTEXT_TASKS,
  MAX_CONTEXT_TOOLS,
  mergeRecent,
  type RunContextUsage,
} from "./continuation-context.js";
import { cancelScheduleFromTool } from "./schedule-tools.js";
import {
  buildT3WakePrompt,
  decideT3Messages,
  decideT3Wake,
  isT3CheckRoutine,
  T3_POLL_MS,
  T3_PUSH_RECONCILE_MS,
  T3_WAKE_SETTLE_MS,
  type T3Observation,
  type T3WakeEvent,
  t3CheckScheduleName,
  t3CheckScheduleThreadId,
  t3WakeBindingId,
  t3WakeEventIsCurrent,
  t3WakeNonce,
} from "./t3-thread-wake.js";
import { createT3WakeRun, lockReachableBinding, NO_DELIVERY } from "./t3-wake-delivery.js";

export type T3WatchDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "append" | "notify">;
};

/** The T3 tools that start or continue work on a thread. A successful call binds the thread. */
export const T3_BINDING_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_launch",
  "t3_thread_send",
]);

/** The T3 tool with which the Bot stops a thread itself. */
export const T3_STOP_TOOL = "t3_thread_interrupt";

const receiptSchema = z
  .object({
    threadId: z.string().min(1).max(512).optional(),
    runId: z.string().min(1).max(512).nullish(),
    status: z.string().max(64).optional(),
    messageId: z.string().min(1).max(512).optional(),
  })
  .passthrough();

/** An MCP tool result carries its data as structured content or as one JSON text part. */
export function t3ToolPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") return undefined;
  const value = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  if (value.isError) return undefined;
  if (value.structuredContent !== undefined) return value.structuredContent;
  const text = value.content?.find((part) => part.type === "text")?.text;
  if (text === undefined) return result;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export type T3BindingInput = {
  spaceId: string;
  userId: string;
  botId: string;
  /** The chat thread that receives the wake. */
  threadId: string;
  serverId: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  /** What the run read and called so far; a continuation run of this task starts with it. */
  used?: RunContextUsage;
};

async function scheduleWatch(
  deps: Pick<T3WatchDeps, "jobs">,
  bindingId: string,
  availableAt: Date | null,
) {
  if (!availableAt) return;
  // The row is the outbox; a lost job is recovered by reconciliation.
  await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId }, availableAt)).catch(() => {
    getLogger().warn("T3 thread watch scheduling deferred to reconciliation");
  });
}

/**
 * Bind the T3 thread a successful launch or send names to the Bot and chat that made the call.
 * A send re-arms a binding that had settled.
 */
export async function recordT3ThreadBinding(
  deps: Pick<T3WatchDeps, "prisma" | "jobs">,
  input: T3BindingInput,
): Promise<string | undefined> {
  if (!T3_BINDING_TOOLS.has(input.toolName)) return undefined;
  const receipt = receiptSchema.safeParse(t3ToolPayload(input.result));
  if (!receipt.success) return undefined;
  // A send names its thread in the call; a launch names it in the receipt.
  const argThread =
    typeof input.args.threadId === "string" && input.args.threadId.length <= 512
      ? input.args.threadId
      : undefined;
  const t3ThreadId = receipt.data.threadId ?? argThread;
  if (!t3ThreadId) return undefined;
  const { runId, status, messageId } = receipt.data;
  const environmentId =
    typeof input.args.environmentId === "string" && input.args.environmentId
      ? input.args.environmentId.slice(0, 200)
      : null;
  const title =
    input.toolName === "t3_thread_launch" && typeof input.args.title === "string"
      ? input.args.title.slice(0, 200)
      : undefined;
  const nextCheckAt = new Date(Date.now() + T3_POLL_MS);
  const key = { botId: input.botId, serverId: input.serverId, t3ThreadId };
  // Each send adds to what earlier runs of this task used; none of it is dropped.
  const earlier = input.used
    ? await deps.prisma.t3ThreadBinding.findUnique({
        where: { botId_serverId_t3ThreadId: key },
        select: { skillNames: true, toolIds: true },
      })
    : null;
  const state = {
    threadId: input.threadId,
    environmentId,
    runId: runId ?? null,
    status: status ?? "running",
    watching: true,
    // A send re-arms a thread the Bot had stopped.
    stoppedAt: null,
    terminalRunId: null,
    pendingKey: null,
    // The Bot acted on the thread, so whatever it was last woken for has reached it.
    ...NO_DELIVERY,
    // The executor's messages before this call are not news: a launch starts the thread, and a send
    // counts from the Bot's own message. A send without a message id keeps the old position.
    ...(input.toolName === "t3_thread_launch"
      ? { messagePosition: -1, messageId: null }
      : messageId
        ? { messagePosition: null, messageId }
        : {}),
    messagesDueAt: null,
    errorCount: 0,
    nextCheckAt,
    ...(input.used
      ? {
          skillNames: mergeRecent(earlier?.skillNames ?? [], input.used.skills, MAX_CONTEXT_SKILLS),
          toolIds: mergeRecent(earlier?.toolIds ?? [], input.used.tools, MAX_CONTEXT_TOOLS),
        }
      : {}),
  };
  const binding = await deps.prisma.t3ThreadBinding.upsert({
    where: { botId_serverId_t3ThreadId: key },
    create: {
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      serverId: input.serverId,
      t3ThreadId,
      ...(title ? { title } : {}),
      ...state,
    },
    update: { ...(title ? { title } : {}), ...state },
    select: { id: true },
  });
  await scheduleWatch(deps, binding.id, nextCheckAt);
  return binding.id;
}

/** The one-off T3 check a run was started by, when it was. Any doubt answers undefined. */
async function readT3CheckRoutine(
  prisma: Pick<PrismaClient, "routine">,
  run: { trigger: string; routineId?: string | null },
): Promise<{ name: string } | undefined> {
  if (run.trigger !== "routine" || !run.routineId) return undefined;
  try {
    const routine = await prisma.routine.findUnique({
      where: { id: run.routineId },
      select: { name: true, crons: true },
    });
    return routine !== null && isT3CheckRoutine(routine) ? routine : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a run was started by a one-off T3 check the Bot set for itself. Any doubt answers no,
 * which keeps the schedule tools hidden.
 */
export async function runIsT3Check(
  prisma: Pick<PrismaClient, "routine">,
  run: { trigger: string; routineId?: string | null },
): Promise<boolean> {
  return (await readT3CheckRoutine(prisma, run)) !== undefined;
}

type ContinuationRun = {
  trigger: string;
  routineId?: string | null;
  clientNonce?: string | null;
  botId: string;
  spaceId: string;
  userId: string;
  threadId: string;
};

export type T3ContinuationContext = ContinuationContext & {
  /**
   * The one task a wake or check continues; what the run uses is added to it. A run that serves a
   * person continues no task in particular, even when only one is in flight, because the person may
   * be asking about something else; a task it starts or steers still records what it used.
   */
  bindingId?: string;
  /** The tasks in flight, named for a run that serves a person. A wake or check has its own task. */
  tasks?: ContinuationTask[];
};

/**
 * The tasks of this Bot that the chat is still watching, merged for a run that serves a person:
 * the skills and tools the tasks used, capped as for a single task with the newest task's entries
 * surviving a cap, and each task named with its own thread id.
 */
async function loadActiveTasksContext(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  run: ContinuationRun,
): Promise<T3ContinuationContext | undefined> {
  const rows = await prisma.t3ThreadBinding.findMany({
    where: {
      botId: run.botId,
      spaceId: run.spaceId,
      userId: run.userId,
      threadId: run.threadId,
      watching: true,
      stoppedAt: null,
    },
    select: { id: true, title: true, t3ThreadId: true, skillNames: true, toolIds: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: MAX_CONTEXT_TASKS,
  });
  if (!rows.length) return undefined;
  // Oldest first, so the newest task's skills and tools are the ones a cap keeps.
  const ordered = rows.reverse();
  return {
    skillNames: ordered.reduce<string[]>(
      (merged, row) => mergeRecent(merged, row.skillNames, MAX_CONTEXT_SKILLS),
      [],
    ),
    toolIds: ordered.reduce<string[]>(
      (merged, row) => mergeRecent(merged, row.toolIds, MAX_CONTEXT_TOOLS),
      [],
    ),
    tasks: ordered.map((row) => ({ title: row.title, t3ThreadId: row.t3ThreadId })),
  };
}

/**
 * What a run that continues delegated T3 work starts with: the skills and tools the Bot used for
 * that work before. A wake run names its binding in its nonce and a one-off check names the T3
 * thread in its schedule; each continues that one task. A run that is part of the conversation,
 * such as one a person started, gets every task the chat is still watching for this Bot, named so
 * the Bot knows what is in flight. Any other run, or any doubt, answers undefined.
 */
export async function loadT3ContinuationContext(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "routine">,
  run: ContinuationRun,
): Promise<T3ContinuationContext | undefined> {
  try {
    const scope = { botId: run.botId, spaceId: run.spaceId, userId: run.userId };
    const select = { id: true, skillNames: true, toolIds: true } as const;
    let binding: { id: string; skillNames: string[]; toolIds: string[] } | null = null;
    const wakeBindingId =
      run.trigger === "cloud_agent" ? t3WakeBindingId(run.clientNonce) : undefined;
    if (wakeBindingId) {
      binding = await prisma.t3ThreadBinding.findFirst({
        where: { id: wakeBindingId, ...scope },
        select,
      });
    } else {
      const check = await readT3CheckRoutine(prisma, run);
      if (!check) {
        return isConversationalRun(run.trigger)
          ? await loadActiveTasksContext(prisma, run)
          : undefined;
      }
      const t3ThreadId = t3CheckScheduleThreadId(check.name);
      if (t3ThreadId) {
        // The same T3 thread id can be bound through more than one server; this chat's binding wins.
        const rows = await prisma.t3ThreadBinding.findMany({
          where: { ...scope, t3ThreadId },
          select: { ...select, threadId: true },
          orderBy: { updatedAt: "desc" },
          take: 5,
        });
        binding = rows.find((row) => row.threadId === run.threadId) ?? rows[0] ?? null;
      }
    }
    if (!binding) return undefined;
    return { bindingId: binding.id, skillNames: binding.skillNames, toolIds: binding.toolIds };
  } catch {
    return undefined;
  }
}

/**
 * Add what a continuing run used to the task it continues, so the next wake or check starts with
 * it too. The first check usually reads the thread with tools the launching run never touched.
 */
export async function addT3BindingUsage(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  scope: { botId: string; spaceId: string; userId: string },
  bindingId: string,
  used: RunContextUsage,
): Promise<void> {
  const where = { id: bindingId, ...scope };
  const earlier = await prisma.t3ThreadBinding.findFirst({
    where,
    select: { skillNames: true, toolIds: true },
  });
  if (!earlier) return;
  await prisma.t3ThreadBinding.updateMany({
    where,
    data: {
      skillNames: mergeRecent(earlier.skillNames, used.skills, MAX_CONTEXT_SKILLS),
      toolIds: mergeRecent(earlier.toolIds, used.tools, MAX_CONTEXT_TOOLS),
    },
  });
}

/**
 * Whether a T3 tool call that returned a result also succeeded. A server reports a refused call
 * as an error result or as an error field, so both are checked.
 */
function t3CallSucceeded(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  if ((result as { isError?: boolean }).isError) return false;
  const payload = t3ToolPayload(result);
  return !(payload && typeof payload === "object" && "error" in payload);
}

export type T3StopInput = {
  botId: string;
  serverId: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
};

/**
 * Mark a bound thread as stopped by the Bot when its own interrupt succeeded. The watch ends, so
 * the interrupted state it caused never wakes the Bot. A later send re-arms the binding.
 */
export async function recordT3ThreadStop(
  deps: Pick<T3WatchDeps, "prisma">,
  input: T3StopInput,
): Promise<boolean> {
  if (input.toolName !== T3_STOP_TOOL || !t3CallSucceeded(input.result)) return false;
  const receipt = receiptSchema.safeParse(t3ToolPayload(input.result) ?? {});
  const argThread =
    typeof input.args.threadId === "string" && input.args.threadId.length <= 512
      ? input.args.threadId
      : undefined;
  const t3ThreadId = (receipt.success ? receipt.data.threadId : undefined) ?? argThread;
  if (!t3ThreadId) return false;
  const stopped = await deps.prisma.t3ThreadBinding.updateMany({
    where: { botId: input.botId, serverId: input.serverId, t3ThreadId },
    data: { watching: false, nextCheckAt: null, stoppedAt: new Date(), ...NO_DELIVERY },
  });
  return stopped.count > 0;
}

/** Cancel the one-off checks the Bot set for a thread whose work has ended. */
export async function cancelT3CheckSchedules(
  deps: T3WatchDeps,
  binding: { spaceId: string; userId: string; botId: string; threadId: string; t3ThreadId: string },
): Promise<number> {
  const rows = await deps.prisma.routine.findMany({
    where: {
      spaceId: binding.spaceId,
      userId: binding.userId,
      botId: binding.botId,
      threadId: binding.threadId,
      active: true,
      // A check that already fired is running or finished; only waiting ones are leftovers.
      nextRunAt: { not: null },
      crons: { equals: [ONCE_ROUTINE_CRON] },
      // Exactly this thread's name or its numbered variants; another thread's id may share a prefix.
      OR: [
        { name: t3CheckScheduleName(binding.t3ThreadId) },
        { name: { startsWith: `${t3CheckScheduleName(binding.t3ThreadId)} ` } },
      ],
    },
    select: { id: true },
    take: 50,
  });
  let cancelled = 0;
  for (const row of rows) {
    const result = await cancelScheduleFromTool(deps, {
      spaceId: binding.spaceId,
      userId: binding.userId,
      botId: binding.botId,
      threadId: binding.threadId,
      routineId: row.id,
    });
    if ("ok" in result) cancelled += 1;
  }
  return cancelled;
}

/** Whether the Bot already has a run in progress in the chat; a message wake then waits for it. */
async function botBusyInChat(
  tx: Prisma.TransactionClient,
  binding: { spaceId: string; botId: string; threadId: string },
): Promise<boolean> {
  const active = await tx.run.findFirst({
    where: {
      spaceId: binding.spaceId,
      botId: binding.botId,
      threadId: binding.threadId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
    },
    select: { id: true },
  });
  return active !== null;
}

export type T3ApplyResult = {
  bindingId: string;
  woke: boolean;
  watching: boolean;
  /** When to look at the thread again. */
  nextCheckAt: Date | null;
};

/**
 * Apply one observation to a binding: decide, advance its state and, when the observation is a
 * wake, queue the Bot's run. The wake run is keyed by the event, so a push repeat, a poll and a
 * retry can never wake the Bot twice for the same event.
 */
export async function applyT3Observation(
  deps: T3WatchDeps,
  bindingId: string,
  observation: T3Observation,
  options: { pushHealthy?: boolean } = {},
): Promise<T3ApplyResult | undefined> {
  const committed = await deps.prisma.$transaction(async (tx) => {
    // Push and poll both land here; the row lock orders them.
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE id = ${bindingId} FOR UPDATE`;
    const binding = await tx.t3ThreadBinding.findUnique({ where: { id: bindingId } });
    // A thread the Bot stopped itself is not watched; its interrupted state is not news to it.
    if (!binding?.watching || binding.stoppedAt) return undefined;
    const decision = decideT3Wake(binding, observation);
    const now = new Date();

    // Same lock order as clearing a chat: thread first, then the rows a wake writes.
    const reachable = await lockReachableBinding(tx, binding);
    // A wake that has not reached the Bot stays open only while its event is still the news.
    let delivery: {
      wakeKey: string | null;
      wakeRunId: string | null;
      wakeAttempts: number;
    } =
      reachable && binding.wakeKey && t3WakeEventIsCurrent(binding.wakeKey, decision.patch)
        ? {
            wakeKey: binding.wakeKey,
            wakeRunId: binding.wakeRunId,
            wakeAttempts: binding.wakeAttempts,
          }
        : NO_DELIVERY;

    // Executor messages ride with a terminal or blocked wake, or wake the Bot on their own.
    let messages = decideT3Messages(binding, observation, {
      now,
      wake: decision.wake,
      busy: false,
    });
    if (reachable && messages.wake && (await botBusyInChat(tx, binding))) {
      messages = decideT3Messages(binding, observation, { now, wake: null, busy: true });
    }
    const wake = decision.wake ?? messages.wake;

    let wakeRunId: string | undefined;
    if (reachable && wake) {
      // The nonce is built from the event, so a push repeat, a poll and a retry share it.
      const clientNonce = t3WakeNonce(binding.id, wake.key);
      wakeRunId = await createT3WakeRun(
        tx,
        binding,
        clientNonce,
        buildT3WakePrompt(binding, wake, observation, messages.deliver),
      );
      // A new event replaces one still undelivered: the Bot reads the thread as it is now.
      if (wakeRunId) delivery = { wakeKey: wake.key, wakeRunId, wakeAttempts: 1 };
    }
    // The thread's own watch may end, but not while a wake is still on its way to the Bot.
    const watching = reachable && (decision.patch.watching || delivery.wakeKey !== null);
    // A healthy push stream delivers changes; reads then only reconcile what it missed.
    let interval =
      options.pushHealthy && decision.checkInMs === T3_POLL_MS
        ? T3_PUSH_RECONCILE_MS
        : decision.checkInMs;
    if (delivery.wakeKey !== null) {
      interval = Math.min(interval ?? T3_WAKE_SETTLE_MS, T3_WAKE_SETTLE_MS);
    }
    if (messages.lookAt) {
      // Messages waiting for their window, or for the Bot's run to end, are read again then.
      const untilLook = Math.max(messages.lookAt.getTime() - now.getTime(), 1000);
      interval = Math.min(interval ?? untilLook, untilLook);
    }
    const nextCheckAt = watching && interval !== null ? new Date(now.getTime() + interval) : null;
    await tx.t3ThreadBinding.update({
      where: { id: binding.id },
      data: {
        runId: decision.patch.runId,
        status: decision.patch.status,
        ...(decision.patch.title ? { title: decision.patch.title.slice(0, 200) } : {}),
        terminalRunId: decision.patch.terminalRunId,
        pendingKey: decision.patch.pendingKey,
        watching,
        nextCheckAt,
        errorCount: 0,
        ...delivery,
        ...messages.patch,
      },
    });
    return { binding, decision, wakeRunId, watching, nextCheckAt };
  });
  if (!committed) return undefined;
  const { binding, decision, wakeRunId, watching, nextCheckAt } = committed;
  if (wakeRunId) {
    // The existing run reconciler recovers a queued wake after an enqueue failure.
    await deps.jobs.enqueue(runContinueJob(wakeRunId)).catch(() => {
      getLogger().warn("T3 wake deferred to reconciliation");
    });
  }
  if (decision.wake?.reason === "terminal") {
    await cancelT3CheckSchedules(deps, binding).catch((error) => {
      getLogger().warn("T3 check schedules were not cancelled", { error });
    });
  }
  await scheduleWatch(deps, binding.id, nextCheckAt);
  return { bindingId: binding.id, woke: Boolean(wakeRunId), watching, nextCheckAt };
}

/** Apply a push update to every watching binding of the thread, whoever owns it. */
export async function applyT3PushObservation(
  deps: T3WatchDeps,
  serverIds: readonly string[],
  t3ThreadId: string,
  observation: T3Observation,
  options: { pushHealthy?: boolean } = {},
): Promise<number> {
  const bindings = await runAsSystem("find the Bots watching a T3 thread", () =>
    deps.prisma.t3ThreadBinding.findMany({
      where: { serverId: { in: [...serverIds] }, t3ThreadId, watching: true },
      select: { id: true, spaceId: true, userId: true },
    }),
  );
  let woken = 0;
  for (const binding of bindings) {
    const result = await runAsTenant(binding, () =>
      applyT3Observation(deps, binding.id, observation, options),
    );
    if (result?.woke) woken += 1;
  }
  return woken;
}

export type { T3WakeEvent };
