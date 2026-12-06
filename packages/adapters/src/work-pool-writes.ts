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
  receipt: placement.optional(),
});

type PendingWrite = z.infer<typeof pendingWrite>;
type Update = Prisma.WorkPoolDispatchUpdateInput;
type Save = (data: Prisma.WorkPoolDispatchUpdateInput) => Promise<void>;

class WorkPoolWriteCancelled extends Error {}

export const NEEDS_VERIFICATION = {
  error: "Work pool write needs verification. Check the comment, owner and stage on the board.",
  status: "needs_verification",
};

export function sameWorkPoolStage(
  entry: { stage: string; stageVersion: string },
  item: WorkPoolItem,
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
  let previous: Prisma.InputJsonObject | typeof Prisma.DbNull = Prisma.DbNull;

  async function inspect(write: PendingWrite): Promise<WorkPoolItem | "rejected" | null> {
    const needsComment = ["comment", "stage", "notice"].includes(write.step);
    const hasMarker = !needsComment || (await hasComment(write.key));
    const item = await read();
    if (!item) return null;
    const sameStage = sameWorkPoolStage(entry, item);
    const unchanged = matchesWorkPoolPlacement({ ...entry, ...write }, item);
    if (unchanged && (write.rejectedClaim || (write.rejectedNotice && !hasMarker))) {
      await save({ pendingWrite: Prisma.DbNull });
      return "rejected";
    }
    if (!unchanged && (write.rejectedClaim || write.rejectedNotice)) {
      await save({ pendingWrite: { ...write, conflict: true } });
      return null;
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
    if (write.receipt && !matchesWorkPoolPlacement(write.receipt, item)) {
      await save({ pendingWrite: { ...write, conflict: true } });
      return null;
    }
    // A marker proves a comment landed. Matching field values without the
    // mutation's receipt could also have been written by a person.
    const verified = write.step === "comment" || write.step === "notice" || write.receipt;
    if (hasMarker && expectedEffect && verified) return item;
    if (!unchanged && !expectedEffect) await save({ pendingWrite: { ...write, conflict: true } });
    return null;
  }

  async function settle(write: PendingWrite) {
    const progress = confirmed(write, entry);
    if (progress) await save({ ...progress, pendingWrite: Prisma.DbNull });
  }

  return {
    async reconcile() {
      const parsed = pendingWrite.safeParse(entry.pendingWrite);
      if (!parsed.success || parsed.data.conflict) return false;
      const write = parsed.data;
      try {
        const observed = await inspect(write);
        if (observed === "rejected") return true;
        if (!observed || !confirmed(write, entry)) return false;
        await settle(write);
        return true;
      } catch {
        return false;
      }
    },
    hasComment,
    async step(
      input: Pick<PendingWrite, "step" | "key" | "target">,
      expected: WorkPoolItem,
      mutate: (guard: WorkPoolWriteGuard) => Promise<undefined | WorkPoolPlacement>,
      stillCurrent: (latest: WorkPoolItem) => Promise<boolean>,
    ) {
      const write = { ...input, owner: expected.owner, ownerVersion: expected.ownerVersion };
      let latest: WorkPoolItem | null;
      try {
        latest = await read();
      } catch (error) {
        if (previous === Prisma.DbNull) throw error;
        return null;
      }
      if (!latest || !matchesWorkPoolPlacement(expected, latest)) {
        await save({ pendingWrite: { ...write, conflict: true } });
        return null;
      }
      if (!(await stillCurrent(latest))) return null;
      // Commit the intent on a separate connection before making an external write. The
      // caller holds the pool advisory lock while both the intent and its outcome are stored.
      await save({ pendingWrite: write });
      const check = async () => {
        if (signal.aborted || !(await stillCurrent(latest)) || signal.aborted)
          throw new WorkPoolWriteCancelled();
      };
      const priorIntent = previous;
      previous = write;
      let receipt: PendingWrite = write;
      try {
        await check();
        const response = await mutate({ expected: latest, check });
        if (response) receipt = { ...write, receipt: response };
      } catch (error) {
        if (error instanceof WorkPoolWriteCancelled) {
          await save({ pendingWrite: priorIntent });
          return null;
        }
        if (error instanceof WorkPoolPlacementChanged) {
          await save({ pendingWrite: { ...write, conflict: true } });
          return null;
        }
        if (error instanceof WorkPoolRequestError && error.rejected) {
          if (write.step === "notice") receipt = { ...write, rejectedNotice: true };
          if (write.step === "claim") receipt = { ...write, rejectedClaim: true };
        }
      }
      if (receipt !== write) await save({ pendingWrite: receipt });
      const observed = await inspect(receipt).catch(() => null);
      if (observed && observed !== "rejected") await settle(receipt);
      return observed;
    },
  };
}
