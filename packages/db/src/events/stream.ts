import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ProductEvent } from "@rakazo/contracts";
import { RunActivityEventSchema } from "@rakazo/contracts";
import { sanitizeJsonValue } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { Prisma, PrismaClient } from "../client.js";
import type { RunLease } from "../messages.js";
import {
  assertRunCanWriteHistory,
  assertRunIsCancelled,
  RunHistoryWriteError,
} from "../messages.js";
import { isRunResponse, readRunTimingFields } from "../run-timing.js";
import { withTransactionRetry } from "../transaction-retry.js";

const EVENT_BATCH_SIZE = 200;

const PUSH_CATCH_UP_MS = 30_000;

const POLL_ONLY_CATCH_UP_MS = 400;

export interface AppendEventInput {
  spaceId: string;
  threadId: string;
  botId: string;
  type: ProductEvent["type"];
  payload: Record<string, unknown>;
  runId?: string;
  /** Terminal echo after the run is already cancelled. Every other event stays rejected. */
  allowCancelledRun?: boolean;
  /** The executing attempt's lease; a superseded attempt cannot write. Never serialized. */
  lease?: RunLease;
}

export async function appendEvent(
  prisma: PrismaClient,
  input: AppendEventInput,
  realtime?: RealtimeFanout,
): Promise<ProductEvent> {
  // Concurrent writers in one thread (group members, bot messages) can deadlock on the thread row.
  const event = await withTransactionRetry(() =>
    prisma.$transaction((tx: Prisma.TransactionClient) => appendEventInTransaction(tx, input)),
  );
  const productEvent = mapProductEvent(event);
  await notifyCommittedEvent(
    prisma,
    realtime,
    event.threadId,
    event.seq,
    event.firstResponse ? input.runId : undefined,
  );
  return productEvent;
}

export async function appendEventInTransaction(
  tx: Prisma.TransactionClient,
  input: AppendEventInput,
  eventId?: string,
) {
  const activity =
    input.type === "run.activity" ? RunActivityEventSchema.parse(input.payload) : undefined;
  const thread = await tx.thread.update({
    where: { id: input.threadId },
    data: { nextEventSeq: { increment: 1 } },
    select: { nextEventSeq: true },
  });
  // run.cancelled is appended after the run row already reads cancelled, so it
  // asserts the terminal status where every other event needs a writable run.
  let firstResponseAt: Date | null | undefined;
  if (input.type === "run.cancelled") {
    await assertRunIsCancelled(tx, input.runId);
  } else {
    const run = await assertRunCanWriteHistory(tx, input.runId, {
      allowCancelled: input.allowCancelledRun,
      lease: input.lease,
    });
    if (
      activity &&
      (activity.attempt !== input.lease?.fence ||
        run?.status !== "running" ||
        run.leaseOwner !== input.lease.owner)
    )
      throw new RunHistoryWriteError();
    firstResponseAt = run?.firstResponseAt;
  }
  // NUL bytes and unpaired UTF-16 surrogates (e.g. a split emoji high half) are invalid JSONB for Postgres.
  const payload = sanitizeJsonValue(activity ?? input.payload);
  const event = await tx.event.create({
    data: {
      ...(eventId ? { id: eventId } : {}),
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      seq: thread.nextEventSeq - 1,
      type: input.type,
      payload: payload as Prisma.InputJsonValue,
      runId: input.runId,
    },
  });
  const firstResponse = Boolean(
    input.runId &&
      !firstResponseAt &&
      isRunResponse(input.type, input.payload) &&
      (
        await tx.run.updateMany({
          where: { id: input.runId, firstResponseAt: null },
          data: { firstResponseAt: event.createdAt },
        })
      ).count === 1,
  );
  return { ...event, firstResponse };
}

/** Timing metadata is returned by the transaction that recorded first output. */
export async function notifyCommittedEvent(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  threadId: string,
  seq: number,
  firstResponseRunId?: string,
): Promise<void> {
  await notifyRealtime(realtime, threadId, seq);
  if (!firstResponseRunId) return;
  getLogger().info("run.first_response", {
    "run.id": firstResponseRunId,
    ...(await readRunTimingFields(prisma, firstResponseRunId)),
  });
}

export async function notifyRealtime(
  realtime: RealtimeFanout | undefined,
  threadId: string,
  cursor: number,
): Promise<void> {
  await realtime?.publish(threadTopic(threadId), JSON.stringify({ cursor })).catch(() => undefined);
}

const DELEGATED_APPROVAL_PULSE = "delegated-approval-changed";

export async function notifyDelegatedApprovalParent(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  runId: string,
) {
  if (!realtime) return;
  try {
    const run = await prisma.run.findFirst({
      where: { id: runId, origin: "bot_peer", collaborationMessageId: { not: null } },
      select: { parentRunId: true, collaborationSourceBotId: true, userId: true, spaceId: true },
    });
    if (!run?.parentRunId || !run.collaborationSourceBotId) return;
    const parent = await prisma.run.findFirst({
      where: {
        id: run.parentRunId,
        parentRunId: null,
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.collaborationSourceBotId,
      },
      select: { threadId: true },
    });
    if (parent) await realtime.publish(threadTopic(parent.threadId), DELEGATED_APPROVAL_PULSE);
  } catch (error) {
    // The authenticated query is authoritative. The heartbeat repairs lost signals.
    getLogger().error("delegated approval notification", error);
  }
}

export async function eventsAfter(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  limit?: number,
) {
  return prisma.event.findMany({
    where: { threadId, seq: { gt: cursor } },
    orderBy: { seq: "asc" },
    ...(limit ? { take: limit } : {}),
    // Private tool-result bodies are accessible only through scoped read_history references.
    select: {
      id: true,
      spaceId: true,
      threadId: true,
      botId: true,
      seq: true,
      type: true,
      payload: true,
      runId: true,
      createdAt: true,
    },
  });
}

export async function* followThreadEvents(
  prisma: PrismaClient,
  threadId: string,
  cursor: number,
  realtime?: RealtimeFanout,
  signal?: AbortSignal,
  catchUpMs = realtime ? PUSH_CATCH_UP_MS : POLL_ONLY_CATCH_UP_MS,
  delegatedApprovalTarget?: { spaceId: string; botId: string },
): AsyncGenerator<ProductEvent> {
  let seq = cursor;
  let approvalChanged = false;
  const latch = new ChangeLatch();
  const unsubscribe = realtime
    ? await realtime
        .subscribe(threadTopic(threadId), (payload) => {
          if (payload === DELEGATED_APPROVAL_PULSE) approvalChanged = true;
          latch.notify();
        })
        .catch(() => async () => {})
    : async () => {};
  try {
    while (!signal?.aborted) {
      const observedGeneration = latch.generation;
      if (approvalChanged && delegatedApprovalTarget) {
        approvalChanged = false;
        yield {
          ...delegatedApprovalTarget,
          threadId,
          id: DELEGATED_APPROVAL_PULSE,
          seq: 0,
          type: "heartbeat",
          createdAt: new Date().toISOString(),
          payload: {},
        };
      }
      let batchSize = 0;
      do {
        const events = await eventsAfter(prisma, threadId, seq, EVENT_BATCH_SIZE);
        batchSize = events.length;
        for (const event of events) {
          seq = event.seq;
          yield mapProductEvent(event);
        }
      } while (batchSize === EVENT_BATCH_SIZE && !signal?.aborted);
      if (signal?.aborted) break;
      await latch.waitForChange(observedGeneration, catchUpMs, signal);
    }
  } finally {
    await unsubscribe();
  }
}

export function threadTopic(threadId: string): string {
  return `thread:${threadId}`;
}

export function mapProductEvent(event: {
  id: string;
  spaceId: string;
  threadId: string;
  botId: string;
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  createdAt: Date;
}): ProductEvent {
  return {
    id: event.id,
    spaceId: event.spaceId,
    threadId: event.threadId,
    botId: event.botId,
    seq: event.seq,
    type: event.type as ProductEvent["type"],
    runId: event.runId ?? undefined,
    createdAt: event.createdAt.toISOString(),
    payload: event.payload as Record<string, unknown>,
  };
}

export class ChangeLatch {
  generation = 0;
  private wake: (() => void) | undefined;

  notify(): void {
    this.generation += 1;
    this.wake?.();
  }

  async waitForChange(expected: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.generation !== expected || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        if (this.wake === finish) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.wake = finish;
      signal?.addEventListener("abort", finish, { once: true });
      if (this.generation !== expected || signal?.aborted) finish();
    });
  }
}
