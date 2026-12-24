import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import { Prisma } from "./client.js";
import { runAsSystem } from "./row-security.js";
import { EMPTY_WORK_POOL_LAUNCH } from "./work-pool-conclusion.js";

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

type T3ToolPolicy = {
  revision: number;
  t3PolicyFrom: number | null;
  t3PolicyThrough: number | null;
};

export function matchesT3Connection(server: T3ToolPolicy, revision: number) {
  return (
    server.revision === revision ||
    (server.t3PolicyThrough === server.revision &&
      server.t3PolicyFrom != null &&
      revision >= server.t3PolicyFrom &&
      revision < server.revision)
  );
}

/** A connection change breaks the range even if the next edit only changes tool sharing. */
export function nextT3ToolPolicy(server: T3ToolPolicy) {
  return {
    revision: { increment: 1 },
    t3PolicyFrom:
      server.t3PolicyThrough === server.revision
        ? (server.t3PolicyFrom ?? server.revision)
        : server.revision,
    t3PolicyThrough: server.revision + 1,
  };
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
    const pending = await prisma.run.findFirst({
      where: {
        OR: [
          // A detached request can still owe a reply after its binding has moved on.
          {
            trigger: "bot_message",
            origin: "bot_peer",
            collaborationStatus: "waiting_peer",
            peerOutcomeText: "",
          },
          // Earlier launchers cannot withdraw the provisional failure on the first delivery.
          {
            trigger: WORK_POOL_TRIGGER,
            origin: WORK_POOL_TRIGGER,
            status: { notIn: ["completed", "cancelled", "failed"] },
            ...EMPTY_WORK_POOL_LAUNCH,
            workPoolConclusionMessageId: null,
          },
        ],
      },
      select: { id: true },
    });
    return Boolean(pending);
  });
}
