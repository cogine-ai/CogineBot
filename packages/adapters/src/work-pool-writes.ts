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

export function pendingHandoffRetry(entry: WorkPoolDispatch): PendingWorkPoolWrite | undefined {
  const write = parsePendingWorkPoolWrite(entry.pendingWrite);
  if (!write || write.conflict || write.retryExhausted || !write.target) return undefined;
  if (write.retryAttempts === undefined || !write.nextRetryAt) return undefined;
  if (
    write.step === "stage" ||
    write.step === "clear_owner" ||
    (write.step === "comment" && Boolean(write.ready))
  ) {
    return write;
  }
  return undefined;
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
      return { progressed: true };
    case "clear_owner":
      return undefined;
  }
}

export function workPoolWrites(
  provider: WorkPoolProvider,
  entry: WorkPoolDispatch,
  save: Save,
  signal: AbortSignal,
) {
  const read = () => provider.read(entry.itemId, signal);
  const hasComment = (key: string) => provider.hasComment(entry.itemId, key, signal);
  let previousIntent = pendingWrite.safeParse(entry.pendingWrite).data;
  async function inspect(
    write: PendingWrite,
  ): Promise<WorkPoolItem | "rejected" | "notice_fallback" | "conflict" | null> {
    const needsComment = ["comment", "stage", "notice"].includes(write.step);
    const hasMarker =
      !needsComment ||
      (await provider.hasComment(
        entry.itemId,
        write.key,
        signal,
        write.step === "comment" ? write.pullRequest : undefined,
      ));
    const item = await read();
    if (!item) return null;
    const sameStage = sameWorkPoolStage(entry, item);
    const unchanged = matchesWorkPoolPlacement({ ...entry, ...write }, item);
    const rejected = write.rejectedNotice || write.rejectedClaim || write.rejectedComment;
    if (unchanged && rejected && (write.rejectedClaim || !hasMarker)) {
      // Keep this journal until the app notice and the deduplication state commit together.
      if (write.step === "notice" && write.noticeFallback) return "notice_fallback";
      await save({ pendingWrite: Prisma.DbNull });
      return "rejected";
    }
    if (!unchanged && rejected) {
      await save({ pendingWrite: { ...write, conflict: true } });
      return "conflict";
    }
    const expectedEffect = (() => {
      switch (write.step) {
        case "claim":
          return sameStage && item.owner === entry.botName;
        case "clear_owner":
          return sameStage && item.owner === null && item.ownerVersion === null;
        case "stage":
          return (
            !sameStage &&
            item.stage === write.target &&
            item.owner === null &&
            item.ownerVersion === null
          );
        default:
          return unchanged;
      }
    })();
    // Read back after the write: the board must still show what the mutation returned.
    if (write.receipt && !matchesWorkPoolPlacement(write.receipt, item)) {
      await save({ pendingWrite: { ...write, conflict: true } });
      return "conflict";
    }
    // A marker proves a comment landed. Matching field values without the
    // mutation's receipt could also have been written by a person.
    const verified = write.step === "comment" || write.step === "notice" || Boolean(write.receipt);
    if (hasMarker && expectedEffect && verified) return item;
    if (!unchanged && !expectedEffect) {
      await save({ pendingWrite: { ...write, conflict: true } });
      return "conflict";
    }
    return null;
  }

  async function settle(write: PendingWrite, observed: WorkPoolItem) {
    const progress = confirmed(write, entry);
    if (progress) {
      await save({ ...progress, pendingWrite: Prisma.DbNull });
      previousIntent = undefined;
    } else if (write.target && write.runId) {
      const ready = { ...write, ready: placement.parse(observed) };
      await save({ pendingWrite: ready });
      previousIntent = ready;
    }
  }

  return {
    async reconcile() {
      const parsed = pendingWrite.safeParse(entry.pendingWrite);
      if (!parsed.success || parsed.data.conflict || parsed.data.ready) return false;
      const write = parsed.data;
      try {
        const observed = await inspect(write);
        if (observed === "notice_fallback") return observed;
        if (observed === "rejected") return true;
        if (!observed || observed === "conflict") return false;
        await settle(write, observed);
        return Boolean(confirmed(write, entry));
      } catch {
        return false;
      }
    },
    hasComment,
    async step(
      input: Pick<PendingWrite, "step" | "key" | "target" | "runId" | "pullRequest">,
      expected: WorkPoolItem,
      mutate: (guard: WorkPoolWriteGuard) => Promise<undefined | WorkPoolPlacement>,
      stillCurrent: (latest: WorkPoolItem) => Promise<boolean>,
    ) {
      const write = {
        ...input,
        owner: expected.owner,
        ownerVersion: expected.ownerVersion,
      };
      let sentIntent = false;
      const check = async () => {
        if (signal.aborted || !(await stillCurrent(expected)) || signal.aborted)
          throw new WorkPoolWriteCancelled();
        // The provider compared the placement. Persist the intent before the transport can
        // send a mutation. A process loss after this boundary remains ambiguous.
        await save({ pendingWrite: write });
        sentIntent = true;
        try {
          signal.throwIfAborted();
        } catch (error) {
          await save({ pendingWrite: previousIntent ?? Prisma.DbNull });
          sentIntent = false;
          throw error;
        }
      };
      let receipt: PendingWrite = write;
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
        // Nothing was sent; the caller reports the invalid target to the Bot.
        if (!sentIntent && error instanceof WorkPoolCommentTargetInvalid) throw error;
        if (
          error instanceof WorkPoolPlacementChanged ||
          error instanceof WorkPoolHandoffCommentMissing
        ) {
          await save({ pendingWrite: { ...write, conflict: true } });
          return error instanceof WorkPoolHandoffCommentMissing ? "comment_missing" : "conflict";
        }
        if (!sentIntent) return "retryable";
        if (error instanceof WorkPoolRequestError && error.rejected) {
          if (write.step === "notice") {
            receipt = {
              ...write,
              rejectedNotice: true,
              noticeFallback: error.reason !== "rate_limited",
            };
          }
          if (write.step === "claim") receipt = { ...write, rejectedClaim: true };
          if (write.step === "comment" && write.target === null)
            receipt = { ...write, rejectedComment: true };
        }
      }
      if (receipt !== write) await save({ pendingWrite: receipt });
      const observed = await inspect(receipt).catch(() => null);
      if (observed === "notice_fallback") return "manual";
      if (observed && typeof observed !== "string") await settle(receipt, observed);
      return observed;
    },
  };
}
