import { isOneShotRoutineCrons } from "@rakazo/core";
import type { Prisma, PrismaClient } from "./client.js";
import { lockOwnedGroup } from "./groups.js";
import { lockMemberGrant } from "./member-chats.js";
import { lockBotCreationIntro } from "./repos.js";
import { hasPriorRunWork } from "./run-prior-work.js";
import { IsolationError } from "./scope.js";
import { withTransactionRetry } from "./transaction-retry.js";
import {
  hasActiveWorkPoolObservationGrant,
  isWorkPoolItemTerminalInTransaction,
} from "./work-pool-item-state.js";

const RETRY_DELAY_MS = 12 * 60_000;
const NEXT_RUN_WINDOW_MS = 30 * 60_000;

type RetrySource = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  routineId: string | null;
};

const retryIdentity = {
  spaceId: true,
  userId: true,
  botId: true,
  threadId: true,
  routineId: true,
  memberGrant: true,
} satisfies Prisma.RunSelect;

const retryTarget = {
  ...retryIdentity,
  thread: { select: { groupId: true } },
} satisfies Prisma.RunSelect;

type RetryTarget = Prisma.RunGetPayload<{ select: typeof retryTarget }>;

export interface RoutineRetryExecutionInput {
  runId: string;
  workerId: string;
  fence: number;
  startedAt: Date;
}

export type VerifyRoutineRetryNativeSource = (
  tx: Prisma.TransactionClient,
  input: {
    clientNonce: string;
    routineId: string;
    spaceId: string;
    userId: string;
    connectionIds: readonly string[];
  },
) => Promise<boolean>;

/** Serialize retry creation with Stop and history clear without locking against Run foreign keys. */
export async function lockRoutineRetryThread(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  threadId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`routine-retry-thread:${threadId}`}, 2))::text AS "lock"
  `;
}

export async function revokePendingRoutineRetries(
  tx: Pick<Prisma.TransactionClient, "run">,
  scope: { spaceId: string; threadId: string },
): Promise<void> {
  await tx.run.updateMany({
    where: {
      spaceId: scope.spaceId,
      threadId: scope.threadId,
      status: "failed",
      routineRetryAt: { not: null },
    },
    data: { routineRetryAt: null },
  });
}

async function readRetryRoutine(
  tx: Prisma.TransactionClient,
  source: Prisma.RunGetPayload<{ select: typeof retryIdentity }>,
) {
  if (!source.routineId) return null;
  return tx.routine.findFirst({
    where: {
      id: source.routineId,
      spaceId: source.spaceId,
      userId: source.userId,
      botId: source.botId,
      memberThreadId: source.memberGrant ? source.threadId : null,
      bot: {
        spaceId: source.spaceId,
        archivedAt: null,
        ...(source.memberGrant
          ? { sharedChat: false, teamAccessKey: { not: null } }
          : { userId: source.userId }),
      },
    },
    select: {
      active: true,
      crons: true,
      nextRunAt: true,
      latestRunId: true,
      autoCompletedRunId: true,
      workPoolPoolId: true,
      workPoolItemId: true,
      workPoolObservationGrant: true,
    },
  });
}

function routineOwnsRetry(
  routine: Awaited<ReturnType<typeof readRetryRoutine>>,
  sourceId: string,
  latestRunId = sourceId,
): routine is NonNullable<Awaited<ReturnType<typeof readRetryRoutine>>> {
  return Boolean(
    routine?.latestRunId === latestRunId &&
      (routine.active ||
        (routine.autoCompletedRunId === sourceId &&
          routine.nextRunAt === null &&
          isOneShotRoutineCrons(routine.crons))),
  );
}

function retryWindowOpen(routine: { nextRunAt: Date | null }, at: Date): boolean {
  return !routine.nextRunAt || routine.nextRunAt.getTime() - at.getTime() > NEXT_RUN_WINDOW_MS;
}

function canRetryRoutine(
  routine: Awaited<ReturnType<typeof readRetryRoutine>>,
  sourceId: string,
  at: Date,
  latestRunId = sourceId,
): boolean {
  return routineOwnsRetry(routine, sourceId, latestRunId) && retryWindowOpen(routine, at);
}

async function lockRetryTarget(tx: Prisma.TransactionClient, candidate: RetryTarget) {
  // Archive uses the same Bot mutex before scanning active Runs. Membership
  // changes use the Group row lock. Routine producers lock Routine before Run.
  await lockBotCreationIntro(tx, candidate.botId);
  await lockRoutineRetryThread(tx, candidate.threadId);
  const groupId = candidate.thread.groupId;
  try {
    if (candidate.memberGrant) {
      await lockMemberGrant(tx, candidate, candidate.threadId, candidate.memberGrant);
    } else if (groupId) {
      await lockOwnedGroup(tx, candidate, groupId);
    }
  } catch (error) {
    if (!(error instanceof IsolationError)) throw error;
    return false;
  }
  if (!candidate.routineId) return false;
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM routines WHERE id = ${candidate.routineId}
      AND "spaceId" = ${candidate.spaceId} AND "userId" = ${candidate.userId}
      AND "botId" = ${candidate.botId} FOR UPDATE
  `;
  return locked.length === 1;
}

async function retryThreadIsCurrent(
  tx: Prisma.TransactionClient,
  target: RetryTarget,
): Promise<boolean> {
  const { spaceId, userId, botId, threadId } = target;
  const groupId = target.thread.groupId;
  const scope = { spaceId, userId };
  const activeBot = { ...scope, archivedAt: null };
  const thread = await tx.thread.findFirst({
    where: {
      id: threadId,
      ...scope,
      ...(target.memberGrant
        ? { memberBotId: botId, memberGrant: target.memberGrant }
        : groupId
          ? {
              groupId,
              group: { ...scope, archivedAt: null, members: { some: { botId, bot: activeBot } } },
            }
          : { botId, groupId: null, bot: activeBot }),
    },
    select: { id: true },
  });
  return Boolean(thread);
}

async function lockRetryOwner(
  tx: Prisma.TransactionClient,
  { spaceId, userId }: Pick<RetryTarget, "spaceId" | "userId">,
): Promise<boolean> {
  const members = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM space_members WHERE "spaceId" = ${spaceId} AND "userId" = ${userId} FOR KEY SHARE
  `;
  return members.length === 1;
}

/** Routine revocation does not revoke human steering on a still-authorized thread. */
export async function routineRetrySteeringTargetIsCurrent(
  tx: Prisma.TransactionClient,
  target: RetryTarget,
): Promise<boolean> {
  return (await retryThreadIsCurrent(tx, target)) && lockRetryOwner(tx, target);
}

async function retryAuthorizationIsCurrent(
  tx: Prisma.TransactionClient,
  target: RetryTarget,
  original: RetrySource & { clientNonce: string | null; task: { connectionIds: string[] } },
  verifyNativeSource?: VerifyRoutineRetryNativeSource,
): Promise<boolean> {
  if (
    !original.routineId ||
    !(await retryThreadIsCurrent(tx, target)) ||
    (await hasPriorRunWork(tx, original, true))
  )
    return false;
  if (original.clientNonce?.startsWith("native-event:")) {
    return Boolean(
      await verifyNativeSource?.(tx, {
        spaceId: target.spaceId,
        userId: target.userId,
        clientNonce: original.clientNonce,
        routineId: original.routineId,
        connectionIds: original.task.connectionIds,
      }),
    );
  }
  return lockRetryOwner(tx, target);
}

/** Both claim and first start must distinguish scheduling expiry from revoked work. */
async function retryDisposition(
  tx: Prisma.TransactionClient,
  target: RetryTarget,
  source: RetrySource & {
    clientNonce: string | null;
    routineFailureCause: string | null;
    task: { connectionIds: string[] };
  },
  latestRunId: string,
  now?: Date,
  verifyNativeSource?: VerifyRoutineRetryNativeSource,
): Promise<"attempt" | "settle" | "discard"> {
  const routine = await readRetryRoutine(tx, target);
  const effectiveNow = now ?? new Date();
  if (
    routine?.workPoolPoolId &&
    routine.workPoolItemId &&
    !hasActiveWorkPoolObservationGrant(routine.workPoolObservationGrant, effectiveNow) &&
    (await isWorkPoolItemTerminalInTransaction(tx, {
      spaceId: source.spaceId,
      poolId: routine.workPoolPoolId,
      itemId: routine.workPoolItemId,
    }))
  ) {
    if (routine.active && source.routineId) {
      await tx.routine.updateMany({
        where: { id: source.routineId, active: true },
        data: {
          active: false,
          nextRunAt: null,
          latestRunId: null,
          autoCompletedRunId: null,
          workPoolAutoPausedAt: effectiveNow,
        },
      });
    }
    return "discard";
  }
  const ownsRetry = routineOwnsRetry(routine, source.id, latestRunId);
  const mayRecheckStreak = Boolean(routine?.active && source.routineFailureCause);
  if (
    !routine ||
    (!mayRecheckStreak && (!ownsRetry || !retryWindowOpen(routine, effectiveNow))) ||
    !(await retryAuthorizationIsCurrent(tx, target, source, verifyNativeSource))
  )
    return "discard";
  // Authorization can wait on locks long enough to close the window. A newer
  // Run can supersede the retry without changing the completed timer result.
  const postAuthNow = now ?? new Date();
  if (ownsRetry && retryWindowOpen(routine, postAuthNow)) return "attempt";
  return mayRecheckStreak ? "settle" : "discard";
}

/** The failed Run is the outbox. Call while its terminal transaction still owns its fence. */
export async function planRoutineRetryInTransaction(
  tx: Prisma.TransactionClient,
  runId: string,
  completedAt: Date,
): Promise<Date | undefined> {
  const source = await tx.run.findFirst({
    where: { id: runId, trigger: "routine", status: "failed", retryOfRunId: null },
    select: { id: true, ...retryIdentity },
  });
  if (!source?.routineId) return;
  const at = new Date(completedAt.getTime() + RETRY_DELAY_MS);
  // Do not lock Routine after the terminal transaction has locked Thread and Run.
  // The delayed consumer takes the Routine lock and repeats every eligibility check.
  if (!canRetryRoutine(await readRetryRoutine(tx, source), source.id, at)) return;
  if (await hasPriorRunWork(tx, source, true)) return;
  await tx.run.update({ where: { id: source.id }, data: { routineRetryAt: at } });
  return at;
}

/** A delayed job is only a wake hint. The exact source intent authorizes one new Run. */
export async function claimRoutineRetry(
  prisma: PrismaClient,
  originalRunId: string,
  now?: Date,
  verifyNativeSource?: VerifyRoutineRetryNativeSource,
): Promise<
  | { runId: string; settledSource?: never }
  | {
      runId?: never;
      settledSource: RetrySource & {
        routineId: string;
        retryOfRunId: null;
        memberGrant: string | null;
      };
    }
  | null
> {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const intent = {
        id: originalRunId,
        trigger: "routine",
        status: "failed",
        retryOfRunId: null,
      };
      const candidate = await tx.run.findFirst({
        where: { ...intent, routineRetryAt: { lte: now ?? new Date() } },
        select: retryTarget,
      });
      if (!candidate) return null;
      const targetLocked = await lockRetryTarget(tx, candidate);

      // Consume the due intent and read its payload after acquiring the target locks.
      const [source] = await tx.run.updateManyAndReturn({
        where: {
          ...intent,
          memberGrant: candidate.memberGrant,
          routineRetryAt: { lte: now ?? new Date() },
        },
        data: { routineRetryAt: null },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          botId: true,
          threadId: true,
          routineId: true,
          clientNonce: true,
          routineFailureCause: true,
          modelPinned: true,
          modelProvider: true,
          modelId: true,
          modelCredentialId: true,
          thinkingLevel: true,
          workPoolPoolId: true,
          workPoolItemId: true,
          task: {
            select: {
              prompt: true,
              routineInstructions: true,
              routineSites: true,
              connectionIds: true,
            },
          },
        },
      });
      if (!source || !targetLocked || !source.routineId) return null;

      const scope = { spaceId: source.spaceId, userId: source.userId };
      const disposition = await retryDisposition(
        tx,
        candidate,
        source,
        source.id,
        now,
        verifyNativeSource,
      );
      if (disposition === "discard") return null;
      if (disposition === "settle") {
        return {
          settledSource: {
            ...scope,
            memberGrant: candidate.memberGrant,
            id: source.id,
            botId: source.botId,
            threadId: source.threadId,
            routineId: source.routineId,
            retryOfRunId: null,
          },
        };
      }

      const destination = {
        ...scope,
        botId: source.botId,
        threadId: source.threadId,
        status: "queued",
      };
      const task = await tx.task.create({ data: { ...destination, ...source.task } });
      const child = await tx.run.create({
        data: {
          ...destination,
          taskId: task.id,
          trigger: "routine",
          routineId: source.routineId,
          retryOfRunId: source.id,
          memberGrant: candidate.memberGrant,
          ...(source.workPoolPoolId && source.workPoolItemId
            ? {
                workPoolPoolId: source.workPoolPoolId,
                workPoolItemId: source.workPoolItemId,
              }
            : {}),
          ...(source.modelPinned
            ? {
                modelPinned: true,
                modelProvider: source.modelProvider,
                modelId: source.modelId,
                modelCredentialId: source.modelCredentialId,
                thinkingLevel: source.thinkingLevel,
              }
            : {}),
        },
        select: { id: true },
      });
      await tx.routine.update({ where: { id: source.routineId }, data: { latestRunId: child.id } });
      return { runId: child.id };
    }),
  );
}

export function firstRoutineRetryExecutionFence(input: RoutineRetryExecutionInput) {
  return {
    id: input.runId,
    trigger: "routine",
    retryOfRunId: { not: null },
    startedAt: null,
    status: "running",
    leaseOwner: input.workerId,
    leaseFence: input.fence,
    leaseExpiresAt: { gt: new Date() },
  } as const;
}

/** Keep eligibility and the first-start write in one transaction after computer admission. */
export async function lockRoutineRetryExecution(
  tx: Prisma.TransactionClient,
  input: RoutineRetryExecutionInput,
  verifyNativeSource?: VerifyRoutineRetryNativeSource,
) {
  const child = await tx.run.findFirst({
    where: firstRoutineRetryExecutionFence(input),
    select: { ...retryTarget, id: true, retryOfRunId: true, taskId: true },
  });
  if (!child) return null;
  // The start and cancellation writes fence lease changes after this identity read.
  const targetLocked = await lockRetryTarget(tx, child);
  if (!targetLocked || !child.routineId || !child.retryOfRunId)
    return { child, disposition: "discard" as const };

  const original = await tx.run.findFirst({
    where: {
      id: child.retryOfRunId,
      trigger: "routine",
      status: "failed",
      retryOfRunId: null,
      spaceId: child.spaceId,
      userId: child.userId,
      botId: child.botId,
      threadId: child.threadId,
      routineId: child.routineId,
      memberGrant: child.memberGrant,
    },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      botId: true,
      threadId: true,
      routineId: true,
      clientNonce: true,
      routineFailureCause: true,
      task: { select: { connectionIds: true } },
    },
  });
  if (!original) return { child, disposition: "discard" as const };
  const disposition = await retryDisposition(
    tx,
    child,
    original,
    child.id,
    undefined,
    verifyNativeSource,
  );
  return { child, disposition };
}
