import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob, t3ThreadWatchJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import type { Prisma, PrismaClient, ThreadEvents, WorkPoolDeliveryOutcome } from "@rakazo/db";
import { runAsSystemInTransaction, writeWorkPoolConclusionInTransaction } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  isT3CheckRoutine,
  T3_MAX_READ_ERRORS,
  T3_WAKE_MAX_ATTEMPTS,
  T3_WAKE_SETTLE_MS,
  t3CheckRoutineThreadId,
  t3CheckWakeKey,
  t3WakeAttemptNonce,
  t3WakeRetryDelayMs,
} from "./t3-thread-wake.js";
import {
  buildWakeRedeliveryPrompt,
  createOutboxWakeRun,
  formatWakeStallNotice,
  lockReachableWakeTarget,
  NO_WAKE_DELIVERY,
  postStallNoticeInTransaction,
  WAKE_DELIVERED_STATUSES,
} from "./wake-outbox.js";

/**
 * A wake is an event the platform owes the Bot. Creating the run is not delivering it: the run
 * can fail on a model outage and the event, already recorded on the binding as reported, would
 * never wake the Bot again. The binding therefore keeps the event as undelivered, with the run
 * carrying it, until that run completes. A failed run is retried with growing waits and a small
 * cap; past the cap the owner is told in the chat, with no model call.
 */
export type T3DeliveryDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events: Pick<ThreadEvents, "notify">;
};

type DeliveryBinding = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  workPoolRunId: string | null;
  requestRunId?: string | null;
  ownerMessageIds?: string[];
  /** The list item the thread works on; wakes for one item run one at a time. */
  holdingId?: string | null;
};

/** The wake the binding is delivering, or nothing. */
export const NO_DELIVERY = NO_WAKE_DELIVERY;

/** A terminal state observed on the executor, independent of the Bot delivering the wake. */
export function workPoolExecutorOutcome(status: string): WorkPoolDeliveryOutcome | undefined {
  if (status === "failed" || status === "rolled_back") return "failed";
  if (status === "interrupted" || status === "cancelled") return "cancelled";
  if (status === "completed") return "completed";
  return undefined;
}

/** The caller has locked the binding and its reachable chat and recorded the end of the watch or wake. */
export async function concludeWorkPoolDelivery(
  tx: Prisma.TransactionClient,
  binding: DeliveryBinding,
  outcome: WorkPoolDeliveryOutcome,
  finalText: string | null = null,
) {
  if (!binding.workPoolRunId) return;
  const seq = await writeWorkPoolConclusionInTransaction(
    tx,
    {
      runId: binding.workPoolRunId,
      spaceId: binding.spaceId,
      threadId: binding.threadId,
      botId: binding.botId,
    },
    { bindingId: binding.id, userId: binding.userId, outcome, finalText },
  );
  return seq === undefined ? undefined : { threadId: binding.threadId, seq };
}

/**
 * Take the chat thread's row lock and say whether the chat, its owner and the Bot are all still
 * there. The lock order is the one a wake always used: thread first, then the rows it writes.
 */
export async function lockReachableBinding(
  tx: Prisma.TransactionClient,
  binding: Pick<DeliveryBinding, "spaceId" | "userId" | "threadId" | "botId">,
): Promise<boolean> {
  return lockReachableWakeTarget(tx, binding);
}

/** The answer scope and card identity of the dispatch a work pool wake belongs to. */
async function workPoolRootContext(tx: Prisma.TransactionClient, binding: DeliveryBinding) {
  if (!binding.workPoolRunId) return null;
  const { spaceId, userId, botId, threadId } = binding;
  return runAsSystemInTransaction(tx, "read the work pool assignment scope for a T3 wake", () =>
    tx.run.findFirst({
      where: {
        id: binding.workPoolRunId!,
        spaceId,
        userId,
        botId,
        threadId,
        origin: WORK_POOL_TRIGGER,
      },
      select: { workPoolScope: true, workPoolPoolId: true, workPoolItemId: true },
    }),
  );
}

/**
 * Queue the run that wakes the Bot, unless a run with this nonce exists already: the nonce is the
 * idempotency key, so one event and attempt never wake the Bot twice.
 */
export async function createT3WakeRun(
  tx: Prisma.TransactionClient,
  binding: DeliveryBinding,
  clientNonce: string,
  prompt: string,
  serverRevision?: number | null,
): Promise<string | undefined> {
  const rootContext = binding.workPoolRunId ? await workPoolRootContext(tx, binding) : null;
  return createOutboxWakeRun(tx, {
    ...binding,
    clientNonce,
    prompt,
    trigger: binding.workPoolRunId ? WORK_POOL_TRIGGER : "cloud_agent",
    peerRequestRunId: binding.requestRunId,
    t3WakeServerRevision: serverRevision,
    ownerMessageIds: binding.ownerMessageIds,
    holdingId: binding.holdingId,
    ...(binding.workPoolRunId
      ? {
          origin: WORK_POOL_TRIGGER,
          workPoolSourceRunId: binding.workPoolRunId,
          workPoolScope: rootContext?.workPoolScope ?? null,
          workPoolPoolId: rootContext?.workPoolPoolId ?? null,
          workPoolItemId: rootContext?.workPoolItemId ?? null,
        }
      : {}),
  });
}

async function scheduleWatchAt(deps: Pick<T3DeliveryDeps, "jobs">, bindingId: string, at: Date) {
  // The row is the outbox; a lost job is recovered by reconciliation.
  await deps.jobs.enqueue(t3ThreadWatchJob({ bindingId }, at)).catch(() => {
    getLogger().warn("T3 thread watch scheduling deferred to reconciliation");
  });
}

/** What the owner reads when the Bot could not be woken for an update on its task. */
export function t3StallNotice(title: string): string {
  return formatWakeStallNotice(title);
}

/**
 * The text of a repeated delivery. Replaying the old text alone would have the Bot redo what the
 * failed run already did, such as a send to the executor or a message, because every run has its
 * own effect keys. The retry therefore carries the event's facts, the thread's last known state
 * and the operations every earlier attempt for this event carried out, so the Bot re-judges.
 */
async function redeliveryPrompt(
  tx: Prisma.TransactionClient,
  binding: DeliveryBinding & {
    status: string;
    runId: string | null;
    pendingKey: string | null;
    wakeRunId: string | null;
    wakeAttempts: number;
  },
  key: string,
  carrierPrompt: string,
): Promise<string> {
  const nonces = Array.from({ length: binding.wakeAttempts }, (_, index) =>
    t3WakeAttemptNonce(binding.id, key, index + 1),
  );
  const attempts = await tx.run.findMany({
    where: { spaceId: binding.spaceId, clientNonce: { in: nonces } },
    select: { id: true },
  });
  const runIds = new Set(attempts.map((run) => run.id));
  if (binding.wakeRunId) runIds.add(binding.wakeRunId);
  // A failed check's first attempt is the check run itself, named by the key.
  if (key.startsWith("check:")) runIds.add(key.slice("check:".length));
  const stateLine = `The T3 thread was last seen as ${binding.status}${
    binding.runId ? ` (run ${binding.runId})` : ""
  }${binding.pendingKey ? ", blocked on a request" : ""}. Read it again before acting; it may have moved on.`;
  return buildWakeRedeliveryPrompt(tx, {
    spaceId: binding.spaceId,
    runIds,
    carrierPrompt,
    stateLine,
  });
}

type Settled =
  | { settled: true; noticeSeq?: { threadId: string; seq: number } }
  | { settled: false; nextCheckAt: Date; wakeRunId?: string };

/**
 * Look at the run carrying a binding's undelivered wake and act on how it went. Completed or
 * cancelled: delivered, nothing more to do. Still going: look again soon. Failed: retry after a
 * wait, or after the last attempt tell the owner. Answers "waiting" while a delivery is still
 * open and "settled" when the binding has nothing outstanding.
 */
export async function settleT3WakeDelivery(
  deps: T3DeliveryDeps,
  bindingId: string,
  now: Date = new Date(),
): Promise<"waiting" | "settled"> {
  const result = await deps.prisma.$transaction(async (tx): Promise<Settled> => {
    // Push, poll and a retry all land here; the row lock orders them.
    await tx.$queryRaw`SELECT id FROM t3_thread_bindings WHERE id = ${bindingId} FOR UPDATE`;
    const binding = await tx.t3ThreadBinding.findUnique({ where: { id: bindingId } });
    if (!binding?.wakeKey) return { settled: true };
    const key = binding.wakeKey;
    const readsExhausted =
      key.startsWith("unreadable:") ||
      (key.startsWith("terminal:") && binding.errorCount >= T3_MAX_READ_ERRORS);
    const clearDelivery = readsExhausted
      ? { ...NO_DELIVERY, watching: false, nextCheckAt: null }
      : NO_DELIVERY;
    const wait = async (at: Date): Promise<Settled> => {
      // The thread's own look may already be due sooner; the earlier one wins.
      const nextCheckAt =
        !readsExhausted && binding.watching && binding.nextCheckAt && binding.nextCheckAt < at
          ? binding.nextCheckAt
          : at;
      await tx.t3ThreadBinding.update({
        where: { id: binding.id },
        data: { watching: true, nextCheckAt },
      });
      return { settled: false, nextCheckAt };
    };
    const carrier = binding.wakeRunId
      ? await tx.run.findUnique({
          where: {
            id: binding.wakeRunId,
            spaceId: binding.spaceId,
            userId: binding.userId,
            botId: binding.botId,
            threadId: binding.threadId,
          },
          select: {
            status: true,
            error: true,
            workPoolFinalText: true,
            t3WakeServerRevision: true,
            completedAt: true,
            updatedAt: true,
            task: { select: { prompt: true } },
          },
        })
      : null;
    const closeAssignment = (outcome: WorkPoolDeliveryOutcome) =>
      concludeWorkPoolDelivery(tx, binding, outcome, carrier?.workPoolFinalText);
    const executorOutcome = workPoolExecutorOutcome(binding.status);
    if (!carrier || WAKE_DELIVERED_STATUSES.has(carrier.status)) {
      // Pending wakes are internal. A delivered terminal observation, or an explicit
      // owner stop of a wake, can settle the work that the original dispatch started.
      const ownerStopped =
        carrier?.status === "cancelled" && carrier.error === "cancelled_by_owner";
      const reachable =
        Boolean(
          binding.workPoolRunId &&
            carrier &&
            (readsExhausted || key.startsWith("terminal:") || ownerStopped),
        ) && (await lockReachableBinding(tx, binding));
      await tx.t3ThreadBinding.update({ where: { id: binding.id }, data: clearDelivery });
      let noticeSeq: Awaited<ReturnType<typeof concludeWorkPoolDelivery>>;
      if (reachable && carrier) {
        const outcome = ownerStopped
          ? "cancelled"
          : key.startsWith("unreadable:")
            ? "unverified"
            : executorOutcome === "cancelled"
              ? "cancelled"
              : executorOutcome === "failed" || carrier.error
                ? "failed"
                : carrier.status === "completed"
                  ? "completed"
                  : "cancelled";
        noticeSeq = await closeAssignment(outcome);
      }
      return { settled: true, noticeSeq };
    }
    if (carrier.status !== "failed") {
      // Not started yet, running, or parked on the owner or a model limit.
      return wait(new Date(now.getTime() + T3_WAKE_SETTLE_MS));
    }

    if (!(await lockReachableBinding(tx, binding))) {
      await tx.t3ThreadBinding.update({ where: { id: binding.id }, data: clearDelivery });
      return { settled: true };
    }
    if (binding.wakeAttempts >= T3_WAKE_MAX_ATTEMPTS) {
      if (binding.workPoolRunId) {
        await tx.t3ThreadBinding.update({ where: { id: binding.id }, data: clearDelivery });
        getLogger().warn("Work pool T3 wake could not be delivered");
        let noticeSeq: Awaited<ReturnType<typeof concludeWorkPoolDelivery>>;
        if (key.startsWith("unreadable:")) noticeSeq = await closeAssignment("unverified");
        else if (key.startsWith("terminal:"))
          noticeSeq = await closeAssignment(
            executorOutcome === "cancelled" ? "cancelled" : "failed",
          );
        return { settled: true, noticeSeq };
      }
      const noticeSeq = await postStallNoticeInTransaction(
        tx,
        binding,
        t3StallNotice(binding.title),
      );
      await tx.t3ThreadBinding.update({ where: { id: binding.id }, data: clearDelivery });
      return { settled: true, noticeSeq };
    }
    const failedAt = carrier.completedAt ?? carrier.updatedAt;
    const dueAt = new Date(failedAt.getTime() + t3WakeRetryDelayMs(binding.wakeAttempts));
    if (dueAt > now) return wait(dueAt);

    const attempt = binding.wakeAttempts + 1;
    const nonce = t3WakeAttemptNonce(binding.id, key, attempt);
    const prompt = await redeliveryPrompt(tx, binding, key, carrier.task.prompt);
    const wakeRunId = await createT3WakeRun(
      tx,
      binding,
      nonce,
      prompt,
      carrier.t3WakeServerRevision,
    );
    const retry =
      wakeRunId ??
      (
        await tx.run.findUniqueOrThrow({
          where: { spaceId_clientNonce: { spaceId: binding.spaceId, clientNonce: nonce } },
          select: { id: true },
        })
      ).id;
    const nextCheckAt = new Date(now.getTime() + T3_WAKE_SETTLE_MS);
    await tx.t3ThreadBinding.update({
      where: { id: binding.id },
      data: { wakeRunId: retry, wakeAttempts: attempt, watching: true, nextCheckAt },
    });
    return { settled: false, nextCheckAt, ...(wakeRunId ? { wakeRunId } : {}) };
  });
  if (result.settled) {
    if (result.noticeSeq) {
      await deps.events.notify(result.noticeSeq.threadId, result.noticeSeq.seq).catch(() => {
        getLogger().warn("T3 delivery notice was committed but not announced");
      });
    }
    return "settled";
  }
  if (result.wakeRunId) {
    // The existing run reconciler recovers a queued wake after an enqueue failure.
    await deps.jobs.enqueue(runContinueJob(result.wakeRunId)).catch(() => {
      getLogger().warn("T3 wake retry deferred to reconciliation");
    });
  }
  await scheduleWatchAt(deps, bindingId, result.nextCheckAt);
  return "waiting";
}

type FailedCheckRun = {
  id: string;
  botId: string;
  spaceId: string;
  userId: string;
  threadId: string;
  routineId: string;
  /** Set when the platform's own routine retry already ran this check once. */
  retryOfRunId?: string | null;
};

/**
 * A one-off T3 check the Bot set for itself failed for good. The check is the Bot's own timer for
 * a task that is still unfinished, so its work is delivered again like a wake, unless the task has
 * settled or another delivery is already open for it. Any doubt records nothing.
 */
export async function recordT3CheckFailure(
  deps: Pick<T3DeliveryDeps, "prisma" | "jobs">,
  run: FailedCheckRun,
  now: Date = new Date(),
): Promise<boolean> {
  const routine = await deps.prisma.routine.findFirst({
    where: { id: run.routineId, spaceId: run.spaceId, userId: run.userId, botId: run.botId },
    select: { name: true, crons: true, t3ThreadId: true },
  });
  const t3ThreadId =
    routine && isT3CheckRoutine(routine) ? t3CheckRoutineThreadId(routine) : undefined;
  if (!t3ThreadId) return false;
  const rows = await deps.prisma.t3ThreadBinding.findMany({
    where: {
      botId: run.botId,
      spaceId: run.spaceId,
      userId: run.userId,
      t3ThreadId,
      watching: true,
      stoppedAt: null,
      wakeKey: null,
    },
    select: { id: true, threadId: true, nextCheckAt: true },
    orderBy: { updatedAt: "desc" },
    take: 5,
  });
  // The same T3 thread id can be bound through more than one server; this chat's binding wins.
  const binding = rows.find((row) => row.threadId === run.threadId) ?? rows[0];
  if (!binding) return false;
  const attempts = run.retryOfRunId ? 2 : 1;
  const at = new Date(now.getTime() + t3WakeRetryDelayMs(attempts));
  const nextCheckAt = binding.nextCheckAt && binding.nextCheckAt < at ? binding.nextCheckAt : at;
  const claimed = await deps.prisma.t3ThreadBinding.updateMany({
    // Another delivery may have opened since the read; it covers the Bot's attention already.
    where: { id: binding.id, watching: true, stoppedAt: null, wakeKey: null },
    data: {
      wakeKey: t3CheckWakeKey(run.id),
      wakeRunId: run.id,
      wakeAttempts: attempts,
      nextCheckAt,
    },
  });
  if (claimed.count !== 1) return false;
  await scheduleWatchAt(deps, binding.id, nextCheckAt);
  return true;
}
