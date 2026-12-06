import type { WorkPoolDispatch } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { z } from "zod";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import { WorkPoolRequestError } from "./work-pool-provider.js";

const pendingWrite = z.object({
  step: z.enum(["claim", "comment", "clear_owner", "stage", "notice"]),
  key: z.string(),
  target: z.string().nullable(),
  owner: z.string().nullable(),
  ownerVersion: z.string().nullable(),
  conflict: z.boolean().optional(),
  rejectedNotice: z.boolean().optional(),
});

type PendingWrite = z.infer<typeof pendingWrite>;
type Update = Prisma.WorkPoolDispatchUpdateInput;
type Save = (data: Prisma.WorkPoolDispatchUpdateInput) => Promise<void>;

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

function sameOwner(
  expected: { owner: string | null; ownerVersion: string | null },
  item: WorkPoolItem,
) {
  return expected.owner === item.owner && expected.ownerVersion === item.ownerVersion;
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

  async function inspect(write: PendingWrite): Promise<WorkPoolItem | null> {
    const needsComment = write.step !== "claim";
    const hasMarker = !needsComment || (await hasComment(write.key));
    const item = await read();
    if (!item) return null;
    const sameStage = sameWorkPoolStage(entry, item);
    const placement = (() => {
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
          return sameStage && sameOwner(write, item);
      }
    })();
    if (hasMarker && placement) return item;
    // GitHub explicitly rejected this notice. Once a healthy read confirms its
    // absence and the same placement, a later tick may try the same notice key.
    if (!hasMarker && placement && write.rejectedNotice)
      await save({ pendingWrite: Prisma.DbNull });
    if (!sameStage || (!sameOwner(write, item) && !placement))
      await save({ pendingWrite: { ...write, conflict: true } });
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
        if (!(await inspect(write)) || !confirmed(write, entry)) return false;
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
      mutate: () => Promise<void>,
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
      if (!latest || !sameWorkPoolStage(expected, latest) || !sameOwner(expected, latest)) {
        await save({ pendingWrite: { ...write, conflict: true } });
        return null;
      }
      if (!(await stillCurrent(latest))) return null;
      // Commit the intent on a separate connection before making an external write. The
      // caller holds the pool advisory lock while both the intent and its outcome are stored.
      await save({ pendingWrite: write });
      if (!(await stillCurrent(latest)) || signal.aborted) {
        await save({ pendingWrite: previous });
        return null;
      }
      previous = write;
      let receipt: PendingWrite = write;
      try {
        await mutate();
      } catch (error) {
        if (write.step === "notice" && error instanceof WorkPoolRequestError && error.rejected) {
          receipt = { ...write, rejectedNotice: true };
          await save({ pendingWrite: receipt });
        }
      }
      const observed = await inspect(receipt).catch(() => null);
      if (observed) await settle(receipt);
      return observed;
    },
  };
}
