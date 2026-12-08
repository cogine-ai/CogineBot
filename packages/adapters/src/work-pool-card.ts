import type { Prisma } from "@rakazo/db";
import { z } from "zod";

const cardRef = z.object({
  poolId: z.string().min(1),
  itemId: z.string().min(1),
  observation: z
    .object({
      until: z.iso.datetime(),
      stageVersion: z.string().min(1),
      reopenId: z.string().nullable(),
    })
    .optional(),
});

export type WorkPoolCard = z.infer<typeof cardRef>;

export function parseWorkPoolCard(value: unknown): WorkPoolCard | undefined {
  return cardRef.safeParse(value).data;
}

/** Historical T3 checks have a durable relationship to their original card. */
export async function legacyRoutineCard(
  store: Pick<Prisma.TransactionClient, "t3ThreadBinding" | "workPoolDispatch">,
  routine: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string | null;
    t3ThreadId: string | null;
  },
): Promise<WorkPoolCard | undefined> {
  if (!routine.threadId || !routine.t3ThreadId) return;
  const roots = await store.t3ThreadBinding.findMany({
    where: {
      spaceId: routine.spaceId,
      userId: routine.userId,
      botId: routine.botId,
      threadId: routine.threadId,
      t3ThreadId: routine.t3ThreadId,
    },
    select: {
      workPoolRunId: true,
      workPoolCard: true,
      workPoolRun: { select: { workPoolCard: true, spaceId: true, userId: true } },
    },
    take: 2,
  });
  if (roots.length !== 1) return;
  const root = roots[0]!;
  const bound = parseWorkPoolCard(root.workPoolCard);
  if (bound) return bound;
  if (root.workPoolRun?.spaceId !== routine.spaceId || root.workPoolRun.userId !== routine.userId)
    return;
  const persisted = parseWorkPoolCard(root.workPoolRun?.workPoolCard);
  if (persisted) return persisted;
  return (
    (await store.workPoolDispatch.findFirst({
      where: {
        runId: root.workPoolRunId,
        OR: [{ spaceId: routine.spaceId }, { spaceId: null, run: { spaceId: routine.spaceId } }],
      },
      select: { itemId: true, poolId: true },
    })) ?? undefined
  );
}
