import { setTimeout as sleep } from "node:timers/promises";
import type { WorkPoolDispatch } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { z } from "zod";
import type {
  WorkPoolItem,
  WorkPoolPlacement,
  WorkPoolProvider,
  WorkPoolWriteGuard,
} from "./work-pool-provider.js";
import {
  matchesWorkPoolPlacement,
  WorkPoolCommentTargetInvalid,
  WorkPoolHandoffCommentMissing,
  WorkPoolPlacementChanged,
  WorkPoolRequestError,
} from "./work-pool-provider.js";

const placement = z.object({
  stage: z.string(),
  stageVersion: z.string(),
  owner: z.string().nullable(),
  ownerVersion: z.string().nullable(),
});

const pendingWrite = z.object({
  step: z.enum(["claim", "comment", "clear_owner", "stage", "notice"]),
  key: z.string(),
  target: z.string().nullable(),
  owner: z.string().nullable(),
  ownerVersion: z.string().nullable(),
  conflict: z.boolean().optional(),
  rejectedNotice: z.boolean().optional(),
  rejectedClaim: z.boolean().optional(),
  rejectedComment: z.boolean().optional(),
  noticeFallback: z.boolean().optional(),
  partialHandoffNoticed: z.boolean().optional(),
  receipt: placement.optional(),
  ready: placement.optional(),
  runId: z.string().optional(),
  pullRequest: z.union([z.string(), z.number()]).optional(),
  pullRequestId: z.string().optional(),
  blockedSince: z.string().optional(),
  blockedAlertedAt: z.string().optional(),
  verificationAttempts: z.number().int().min(0).optional(),
  nextCheckAt: z.string().optional(),
  verificationExhausted: z.boolean().optional(),
  handoffSummary: z.string().optional(),
  retryAttempts: z.number().int().min(0).optional(),
  nextRetryAt: z.string().optional(),
  retryExhausted: z.boolean().optional(),
});

export type PendingWorkPoolWrite = z.infer<typeof pendingWrite>;
type PendingWrite = PendingWorkPoolWrite;
type Update = Prisma.WorkPoolDispatchUpdateInput;
type Save = (data: Prisma.WorkPoolDispatchUpdateInput) => Promise<void>;

class WorkPoolWriteCancelled extends Error {}

export const NEEDS_VERIFICATION = {
  error: "Work pool write needs verification. Check the comment, owner and stage on the board.",
  status: "needs_verification",
};

export function parsePendingWorkPoolWrite(raw: unknown): PendingWorkPoolWrite | undefined {
  const parsed = pendingWrite.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function blocksWorkPoolWrite(
  entry: WorkPoolDispatch | null | undefined,
  item: WorkPoolItem,
) {
  return Boolean(entry?.pendingWrite && sameWorkPoolStage(entry, item));
}

export type WorkPoolWriteFailure = {
  error: string;
  status: "rejected" | "retry_exhausted";
};

const MAX_WRITE_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 65_000;

export function describeWorkPoolWriteFailure(error: unknown): WorkPoolWriteFailure {
  if (error instanceof WorkPoolPlacementChanged)
    return {
      error: "The work pool item changed owner or stage, or is no longer available.",
      status: "rejected",
    };
  if (error instanceof WorkPoolHandoffCommentMissing)
    return {
      error:
        "The handoff comment is missing. Check the comment, owner and stage before continuing.",
      status: "rejected",
    };
  if (error instanceof WorkPoolWriteCancelled)
    return { error: "This run no longer has a current work pool assignment.", status: "rejected" };
  if (error instanceof WorkPoolCommentTargetInvalid)
    return { error: error.message, status: "rejected" };
  const status = error instanceof WorkPoolRequestError ? error.status : undefined;
  const detail = error instanceof WorkPoolRequestError ? error.detail : undefined;
  return {
    status: "rejected",
    error:
      detail ??
      (status === 401 || status === 403
        ? "GitHub denied permission for the work pool operation."
        : status === 404
          ? "GitHub could not find the work pool write target."
          : status === 409
            ? "GitHub rejected the work pool operation because of a conflict."
            : status
              ? `GitHub refused the work pool operation (HTTP ${status}).`
              : "The work pool write was not sent. Check the board and try again."),
  };
}

function retryable(error: unknown, sentIntent: boolean): error is WorkPoolRequestError {
  return (
    error instanceof WorkPoolRequestError &&
    ((error.reason === "rate_limited" && (!sentIntent || error.rejected)) ||
      (!sentIntent &&
        (error.reason === "network" || error.status === 408 || (error.status ?? 0) >= 500)))
  );
}

export function savedHandoff(entry: WorkPoolDispatch) {
  const parsed = pendingWrite.safeParse(entry.pendingWrite);
  if (!parsed.success || parsed.data.conflict || !parsed.data.ready) return;
  return { ...parsed.data, ready: parsed.data.ready };
}

export function confirmedOwnerClear(entry: WorkPoolDispatch) {
  const write = savedHandoff(entry);
  if (
    write?.step === "clear_owner" &&
    write.target &&
    write.runId &&
    write.ready.owner === null &&
    write.receipt &&
    sameWorkPoolStage(entry, write.ready) &&
    matchesWorkPoolPlacement(write.receipt, write.ready)
  )
    return write;
}

export function sameWorkPoolStage(
  entry: { stage: string; stageVersion: string },
  item: Pick<WorkPoolPlacement, "stage" | "stageVersion">,
) {
  return entry.stage === item.stage && entry.stageVersion === item.stageVersion;
}

function confirmed(write: PendingWrite, entry: WorkPoolDispatch): Update | undefined {
  switch (write.step) {
    case "claim":
      return { claimed: true, ...(entry.claimed ? {} : { progressed: true }) };
    case "notice":
      return { noticed: true };
    case "comment":
      return write.target === null ? { progressed: true } : undefined;
    case "stage":
    case "clear_owner":
      return undefined;
  }
}

export function workPoolWrites(
  provider: WorkPoolProvider,
  entry: WorkPoolDispatch,
  save: Save,
  signal: AbortSignal,
  now: () => Date,
) {
  const read = () => provider.read(entry.itemId, signal);
  const hasComment = (key: string) => provider.hasComment(entry.itemId, key, signal);
  let previousIntent = parsePendingWorkPoolWrite(entry.pendingWrite);

  async function inspect(write: PendingWrite): Promise<WorkPoolItem | null> {
    const needsComment = ["comment", "stage", "notice"].includes(write.step);
    const hasMarker =
      !needsComment ||
      (await provider.hasComment(
        entry.itemId,
        write.key,
        signal,
        write.pullRequest,
        write.pullRequestId,
      ));
    if (!hasMarker) return null;

    const item = await read();
    if (!item || (write.receipt && !matchesWorkPoolPlacement(write.receipt, item))) return null;
    const sameStage = sameWorkPoolStage(entry, item);
    switch (write.step) {
      case "claim":
        return write.receipt && sameStage && item.owner === entry.botName ? item : null;
      case "clear_owner":
        return write.receipt && sameStage && item.owner === null ? item : null;
      case "stage":
        return write.receipt && !sameStage && item.stage === write.target && item.owner === null
          ? item
          : null;
      default:
        return matchesWorkPoolPlacement({ ...entry, ...write }, item) ? item : null;
    }
  }

  async function settle(write: PendingWrite, observed: WorkPoolItem) {
    // The dispatch, handoff result and holding must commit together for a confirmed move.
    if (write.step === "stage") return;
    const progress = confirmed(write, entry);
    if (progress) {
      await save({ ...progress, pendingWrite: Prisma.DbNull });
      previousIntent = undefined;
    } else if (write.target && write.runId) {
      const ready = { ...write, ready: placement.parse(observed), nextCheckAt: undefined };
      await save({ pendingWrite: ready });
      previousIntent = ready;
    }
  }

  return {
    async reconcile(write: PendingWrite) {
      if (write.ready) return null;
      // Older journals recorded explicit rejection separately from an unknown outcome.
      if (write.rejectedNotice && write.noticeFallback) return "notice_fallback";
      if (write.rejectedClaim || write.rejectedComment || write.rejectedNotice) {
        await save({ pendingWrite: Prisma.DbNull });
        return "rejected";
      }
      const observed = await inspect(write).catch(() => null);
      if (!observed) return null;
      await settle(write, observed);
      return observed;
    },
    hasComment,
    async step(
      input: Pick<
        PendingWrite,
        "step" | "key" | "target" | "runId" | "pullRequest" | "handoffSummary"
      >,
      expected: WorkPoolItem,
      mutate: (guard: WorkPoolWriteGuard) => Promise<undefined | WorkPoolPlacement>,
      stillCurrent: (latest: WorkPoolItem) => Promise<boolean>,
    ): Promise<WorkPoolItem | WorkPoolWriteFailure | null> {
      const write: PendingWrite = {
        ...input,
        owner: expected.owner,
        ownerVersion: expected.ownerVersion,
        blockedSince: previousIntent?.blockedSince ?? now().toISOString(),
      };
      const waitDeadline = Date.now() + MAX_RETRY_WAIT_MS;
      for (let attempt = 1; ; attempt++) {
        let sentIntent = false;
        const check: WorkPoolWriteGuard["check"] = async (pullRequestId) => {
          if (signal.aborted || !(await stillCurrent(expected)) || signal.aborted)
            throw new WorkPoolWriteCancelled();
          if (write.pullRequestId && write.pullRequestId !== pullRequestId)
            throw new WorkPoolPlacementChanged();
          write.pullRequestId = pullRequestId;
          // Commit the intent before transport. Process loss after this boundary is ambiguous.
          await save({ pendingWrite: write });
          sentIntent = true;
          if (signal.aborted) {
            sentIntent = false;
            await save({ pendingWrite: previousIntent ?? Prisma.DbNull });
            signal.throwIfAborted();
          }
        };
        let receipt = write;
        try {
          const response = await mutate({
            expected,
            check,
            ...(write.step === "clear_owner" || write.step === "stage"
              ? { commentKey: write.key }
              : {}),
          });
          if (response) receipt = { ...write, receipt: response };
        } catch (error) {
          if (retryable(error, sentIntent)) {
            if (sentIntent) await save({ pendingWrite: previousIntent ?? Prisma.DbNull });
            const delay = Math.max(150 * 2 ** (attempt - 1), (error.retryAt ?? 0) - Date.now());
            if (
              attempt < MAX_WRITE_ATTEMPTS &&
              delay <= waitDeadline - Date.now() &&
              !signal.aborted
            ) {
              await sleep(delay, undefined, { signal });
              continue;
            }
            await save({ pendingWrite: Prisma.DbNull });
            return {
              error:
                error.reason === "rate_limited"
                  ? "GitHub rate limited the work pool write. It was not sent successfully within the retry budget."
                  : "The work pool write was not sent after repeated temporary failures.",
              status: "retry_exhausted",
            };
          }
          if (!sentIntent || (error instanceof WorkPoolRequestError && error.rejected)) {
            await save({ pendingWrite: Prisma.DbNull });
            return describeWorkPoolWriteFailure(error);
          }
        }
        if (receipt !== write) await save({ pendingWrite: receipt });
        const observed = await inspect(receipt).catch(() => null);
        if (observed) await settle(receipt, observed);
        return observed;
      }
    },
  };
}
