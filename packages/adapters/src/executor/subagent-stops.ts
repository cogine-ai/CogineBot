import type { PrismaClient } from "@rakazo/db";
import { subagentStopId } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** A single indexed read for all live helpers. The API and worker can run in separate processes. */
export function createSubagentStopWatcher(
  prisma: PrismaClient,
  runId: string,
  fence: number,
  signal: AbortSignal,
) {
  const active = new Map<string, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;

  function schedule() {
    if (!active.size || signal.aborted || timer || reading) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (signal.aborted || !active.size) return;
      reading = true;
      try {
        const stops = await prisma.event.findMany({
          where: { runId, type: "thread.subagent", id: { in: [...active.keys()] } },
          select: { id: true },
        });
        if (signal.aborted) return;
        for (const { id } of stops) {
          const stop = active.get(id);
          active.delete(id);
          stop?.();
        }
      } catch {
        getLogger().warn("subagent stop check failed", { runId });
      } finally {
        reading = false;
        schedule();
      }
    }, 750);
    timer.unref();
  }

  return (agentId: string, stop: () => void) => {
    const id = subagentStopId(runId, fence, agentId);
    active.set(id, stop);
    schedule();
    return () => {
      active.delete(id);
      if (!active.size && timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  };
}
