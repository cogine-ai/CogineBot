import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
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

/** Only the tool-policy transaction can advance a receipt without changing the server identity. */
export async function advanceT3ReadPolicy(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  server: { id: string; spaceId: string; userId: string; revision: number },
) {
  return tx.$executeRaw`
    UPDATE t3_thread_bindings
    SET "pendingSend" = jsonb_set("pendingSend", '{serverRevision}', to_jsonb(${server.revision + 1}::int)),
        "updatedAt" = NOW()
    WHERE "spaceId" = ${server.spaceId} AND "userId" = ${server.userId} AND "serverId" = ${server.id}
      AND NOT watching AND "stoppedAt" IS NOT NULL AND "workPoolRunId" IS NULL
      AND "pendingSend" -> 'serverRevision' = to_jsonb(${server.revision}::int)
  `;
}

/** Older writers only start watching a prepared session after receiving a send receipt. */
export async function requiresT3ControlRecovery(prisma: PrismaClient) {
  return runAsSystem("check T3 recovery before restoring earlier writers", async () => {
    const binding = await prisma.t3ThreadBinding.findFirst({
      where: {
        OR: [
          T3_FIRST_SEND_STATE,
          { controlLeaseUntil: { gt: new Date() } },
          { pendingSend: { not: Prisma.DbNull } },
          { watching: true, interruptedRunId: { not: null } },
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
