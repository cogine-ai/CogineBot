import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob, t3ThreadWatchJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isConversationalRun } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { type ContinuationTask, MAX_CONTEXT_TASKS } from "./continuation-context.js";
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
  t3CheckRoutineThreadId,
  t3WakeBindingId,
  t3WakeEventIsCurrent,
  t3WakeNonce,
  waitingT3ChecksWhere,
} from "./t3-thread-wake.js";
import {
  createT3WakeRun,
  currentWorkPoolRoot,
  lockReachableBinding,
  NO_DELIVERY,
} from "./t3-wake-delivery.js";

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
  workPoolRunId?: string;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
  /** The pull request a review Bot's launch reviews; a later launch for it continues this thread. */
  pullRequestKey?: string;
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
    errorCount: 0,
    nextCheckAt,
  };
  const write = async (
    store: Pick<PrismaClient, "t3ThreadBinding">,
    workPoolRunId?: string,
    rebound = false,
  ) =>
    await store.t3ThreadBinding.upsert({
      where: { botId_serverId_t3ThreadId: key },
      create: {
        spaceId: input.spaceId,
        userId: input.userId,
        botId: input.botId,
        serverId: input.serverId,
        t3ThreadId,
        ...(title ? { title } : {}),
        ...(input.pullRequestKey ? { pullRequestKey: input.pullRequestKey } : {}),
        ...state,
        ...(workPoolRunId && { workPoolRunId }),
      },
      update: {
        ...(title ? { title } : {}),
        ...(input.pullRequestKey ? { pullRequestKey: input.pullRequestKey } : {}),
        ...state,
        ...(workPoolRunId && { workPoolRunId }),
        ...(rebound && { workPoolWakeRunId: null }),
      },
      select: { id: true },
    });
  const binding = input.workPoolRunId
    ? await deps.prisma.$transaction(async (tx) => {
        const root = input.workPoolRunId!;
        const scope = await currentWorkPoolRoot(tx, input, root);
        if (!scope) return undefined;
        await tx.$queryRaw`SELECT id FROM t3_thread_bindings
          WHERE "botId" = ${key.botId} AND "serverId" = ${key.serverId} AND "t3ThreadId" = ${key.t3ThreadId}
          FOR UPDATE`;
        const existing = await tx.t3ThreadBinding.findUnique({
          where: { botId_serverId_t3ThreadId: key },
          select: {
            spaceId: true,
            userId: true,
            threadId: true,
            workPoolRunId: true,
            workPoolRun: { select: { workPoolScope: true } },
          },
        });
        if (
          existing &&
          (existing.spaceId !== input.spaceId ||
            existing.userId !== input.userId ||
            existing.threadId !== input.threadId ||
            (existing.workPoolRunId !== root &&
              (!scope.workPoolScope ||
                scope.workPoolScope !== existing.workPoolRun?.workPoolScope)))
        )
          return undefined;
        if (!existing && input.toolName !== "t3_thread_launch") return undefined;
        return await write(tx, root, existing !== null && existing.workPoolRunId !== root);
      })
    : await write(deps.prisma);
  if (!binding) return undefined;
  await scheduleWatch(deps, binding.id, nextCheckAt);
  return binding.id;
}

type PullRequestSessionScope = {
  spaceId: string;
  userId: string;
  botId: string;
  serverId: string;
};

/**
 * The T3 thread in which this Bot already reviews the pull request, if any, and whether the
 * platform is still watching it. One pull request keeps one review session, so approvals,
 * completion and the recheck all land in it.
 */
export async function findPullRequestReviewThread(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "run">,
  input: PullRequestSessionScope & { pullRequestKey: string; workPoolRunId?: string },
): Promise<{ t3ThreadId: string; active: boolean } | undefined> {
  const { workPoolRunId, ...scope } = input;
  const root = workPoolRunId
    ? await prisma.run.findFirst({
        where: {
          id: workPoolRunId,
          spaceId: scope.spaceId,
          userId: scope.userId,
          botId: scope.botId,
        },
        select: { workPoolScope: true },
      })
    : null;
  const row = await prisma.t3ThreadBinding.findFirst({
    where: {
      ...scope,
      ...(workPoolRunId && {
        OR: [
          { workPoolRunId },
          ...(root?.workPoolScope ? [{ workPoolRun: { workPoolScope: root.workPoolScope } }] : []),
        ],
      }),
    },
    select: { t3ThreadId: true, watching: true, stoppedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  return row ? { t3ThreadId: row.t3ThreadId, active: row.watching && !row.stoppedAt } : undefined;
}

/** Detach a settled review session that could not be reached, so the next launch starts a new one. */
export async function releasePullRequestReviewThread(
  prisma: Pick<PrismaClient, "t3ThreadBinding">,
  input: PullRequestSessionScope & { t3ThreadId: string },
): Promise<void> {
  await prisma.t3ThreadBinding.updateMany({ where: input, data: { pullRequestKey: null } });
}

/** The one-off T3 check a run was started by, when it was. Any doubt answers undefined. */
async function readT3CheckRoutine(
  prisma: Pick<PrismaClient, "routine">,
  run: { trigger: string; routineId?: string | null },
): Promise<{ name: string; t3ThreadId: string | null } | undefined> {
  if (run.trigger !== "routine" || !run.routineId) return undefined;
  try {
    const routine = await prisma.routine.findUnique({
      where: { id: run.routineId },
      select: { name: true, crons: true, t3ThreadId: true },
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

export type T3ContinuationContext = {
  /**
   * The one task a wake or check continues. A run that serves a person continues no task in
   * particular, even when only one is in flight, because the person may be asking about something
   * else.
   */
  bindingId?: string;
  /** The tasks in flight, named for a run that serves a person. A wake or check has its own task. */
  tasks?: ContinuationTask[];
};

/** The tasks of this Bot that the chat is still watching, each named with its own thread id. */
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
    select: { id: true, title: true, t3ThreadId: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: MAX_CONTEXT_TASKS,
  });
  if (!rows.length) return undefined;
  return {
    tasks: rows.reverse().map((row) => ({ title: row.title, t3ThreadId: row.t3ThreadId })),
  };
}

/**
 * The delegated T3 work a run continues. A wake run names its binding in its nonce and a one-off
 * check names the T3 thread in its schedule; each continues that one task. A run that is part of
 * the conversation, such as one a person started, gets every task the chat is still watching for
 * this Bot, named so the Bot knows what is in flight. Any other run, or any doubt, answers
 * undefined.
 */
export async function loadT3ContinuationContext(
  prisma: Pick<PrismaClient, "t3ThreadBinding" | "routine">,
  run: ContinuationRun,
): Promise<T3ContinuationContext | undefined> {
  try {
    const scope = { botId: run.botId, spaceId: run.spaceId, userId: run.userId };
    const select = { id: true } as const;
    let binding: { id: string } | null = null;
    const wakeBindingId =
      run.trigger === "cloud_agent" || run.trigger === WORK_POOL_TRIGGER
        ? t3WakeBindingId(run.clientNonce)
        : undefined;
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
      const t3ThreadId = t3CheckRoutineThreadId(check);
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
    return { bindingId: binding.id };
  } catch {
    return undefined;
  }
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
    where: waitingT3ChecksWhere(binding),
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

    // Executor messages ride with a terminal or blocked wake.
    const messages = decideT3Messages(binding, observation, { wake: decision.wake });
    const wake = decision.wake;

    let wakeRunId: string | undefined;
    if (reachable && wake) {
      // The nonce is built from the event, so a push repeat, a poll and a retry share it.
      const clientNonce = t3WakeNonce(binding.id, wake.key);
      const candidate = await createT3WakeRun(
        tx,
        binding,
        clientNonce,
        buildT3WakePrompt(binding, wake, observation, messages.deliver),
      );
      if (candidate === null) {
        await tx.t3ThreadBinding.update({
          where: { id: binding.id },
          data: { ...NO_DELIVERY, workPoolWakeRunId: null, watching: false, nextCheckAt: null },
        });
        return undefined;
      }
      wakeRunId = candidate;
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
    const nextCheckAt = watching && interval !== null ? new Date(Date.now() + interval) : null;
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
        ...(binding.workPoolRunId && wakeRunId && { workPoolWakeRunId: wakeRunId }),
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
