import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { Prisma, type PrismaClient } from "./client.js";
import { runAsSystem } from "./row-security.js";
import { WORK_POOL_FAILURE_NOTICE } from "./work-pool-conclusion.js";

// A retry can still be the first run after an earlier send exhausted its reads.
export const T3_FIRST_SEND_STATE = {
  status: { in: ["idle", "unverified"] },
  runId: null,
  terminalRunId: null,
  pendingKey: null,
  stoppedAt: null,
  workPoolRunId: null,
  requestRunId: null,
};

/** Older writers only start watching a prepared session after receiving a send receipt. */
export async function requiresT3ControlRecovery(prisma: PrismaClient) {
  return runAsSystem("check T3 recovery before restoring earlier writers", async () => {
    const binding = await prisma.t3ThreadBinding.findFirst({
      where: {
        OR: [
          T3_FIRST_SEND_STATE,
          { controlLeaseUntil: { gt: new Date() } },
          { pendingSend: { not: Prisma.DbNull } },
          { interruptedRunId: { not: null } },
        ],
      },
      select: { id: true },
    });
    if (binding) return true;
    // A previous finalizer can suppress the fallback when the carrier returns NO_WORK.
    const dispatch = await prisma.run.findFirst({
      where: {
        trigger: WORK_POOL_TRIGGER,
        origin: WORK_POOL_TRIGGER,
        status: { notIn: ["completed", "cancelled", "failed"] },
        workPoolDeliveryOutcome: null,
        workPoolDeliveryText: WORK_POOL_FAILURE_NOTICE,
        workPoolConclusionMessageId: null,
      },
      select: { id: true },
    });
    return Boolean(dispatch);
  });
}
