import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

export async function publishWorkPoolAssignmentWake(
  prisma: PrismaClient,
  jobs: Pick<JobPublisher, "enqueue">,
  runId: string,
  options: Pick<BackgroundJob, "keepExisting" | "replaceLockedBefore">,
) {
  await jobs.enqueue({ ...runContinueJob(runId), ...options });
  await runAsSystem("record the assignment wake dispatch hint", () =>
    prisma.workPoolAssignmentWake.updateMany({
      where: { runId, publishedAt: null },
      data: { publishedAt: new Date() },
    }),
  ).catch(() =>
    getLogger().warn("Could not record the assignment wake dispatch hint", { "run.id": runId }),
  );
}

export function claimWorkPoolAssignmentWake(
  prisma: PrismaClient,
  target: { id: string; spaceId: string; botId: string },
  claim: (tx: Prisma.TransactionClient) => Promise<boolean>,
) {
  return runAsSystem("claim the run for the assigned work pool Bot", () =>
    prisma.$transaction(async (tx) => {
      const wake = await tx.workPoolAssignmentWake.findUnique({
        where: { runId: target.id },
        select: { spaceId: true, botId: true },
      });
      if (wake?.spaceId !== target.spaceId || wake.botId !== target.botId) return false;
      if (!(await claim(tx))) return false;

      // A receipt records the first committed claim. Later leases still run the normal claim path.
      await tx.workPoolAssignmentWake.updateMany({
        where: { runId: target.id, receivedAt: null },
        data: { receivedAt: new Date() },
      });
      return true;
    }),
  );
}
