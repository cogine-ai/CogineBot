import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { InMemoryRealtimeFanout } from "./realtime.js";
import { RunStarter } from "./run-wakeup.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("RunStarter deterministic concurrency simulation (DST)", () => {
  it("never drops in-flight local re-wakes and never overlaps concurrent executions of the same runId", async () => {
    const rng = mulberry32(0xd5700007);
    const fanout = new InMemoryRealtimeFanout();
    const starter = new RunStarter(fanout);

    const activeCount = new Map<string, number>();
    let maxOverlapObserved = 0;
    let inFlightRewakesTriggered = 0;
    let totalExecutions = 0;
    const latestQuotaRevisionObserved = new Map<string, number | undefined>();
    const expectedFollowUpAfter = new Map<string, number>();
    const executionsPerRun = new Map<string, number>();

    const runIds = Array.from({ length: 24 }, (_, idx) => `dst_run_${idx}`);
    const inFlightResolvers = new Map<string, Array<() => void>>();

    const handlers = {
      "run.continue": async ({
        runId,
        quotaWaitRevision,
      }: {
        runId: string;
        quotaWaitRevision?: number;
      }) => {
        totalExecutions += 1;
        const concurrent = (activeCount.get(runId) ?? 0) + 1;
        activeCount.set(runId, concurrent);
        if (concurrent > maxOverlapObserved) maxOverlapObserved = concurrent;

        latestQuotaRevisionObserved.set(runId, quotaWaitRevision);
        const execIndex = (executionsPerRun.get(runId) ?? 0) + 1;
        executionsPerRun.set(runId, execIndex);

        // Hold execution open briefly so concurrent re-wakes race directly against inFlight.
        await new Promise<void>((resolve) => {
          const list = inFlightResolvers.get(runId) ?? [];
          list.push(resolve);
          inFlightResolvers.set(runId, list);
        });

        activeCount.set(runId, (activeCount.get(runId) ?? 1) - 1);
      },
    } as unknown as BackgroundJobHandlers;

    starter.attach(handlers);

    try {
      // Phase 1: Start all 24 runs so they are actively inFlight.
      for (const runId of runIds) {
        starter.start(runId);
      }
      // Wait for all 24 initial executions to enter the handler.
      await waitUntil(() => totalExecutions === runIds.length);

      // Phase 2: Fire randomized overlapping re-wakes while runs are inFlight (N07 race!).
      const targetQuotaRevision = new Map<string, number>();
      for (const runId of runIds) {
        const bursts = 1 + Math.floor(rng() * 3);
        for (let b = 0; b < bursts; b += 1) {
          const rev = (b + 1) * 10;
          targetQuotaRevision.set(runId, rev);
          starter.start(runId, undefined, rev);
          inFlightRewakesTriggered += 1;
        }
        expectedFollowUpAfter.set(runId, executionsPerRun.get(runId) ?? 1);
      }

      // Release Wave 1 executions in pseudo-random order.
      const shuffled = [...runIds].sort(() => rng() - 0.5);
      for (const runId of shuffled) {
        const resolvers = inFlightResolvers.get(runId) ?? [];
        inFlightResolvers.set(runId, []);
        for (const resolve of resolvers) resolve();
      }

      // Every single run that received an inFlight re-wake MUST run a follow-up execution (N07 invariant).
      await waitUntil(() =>
        runIds.every(
          (runId) => (executionsPerRun.get(runId) ?? 0) > (expectedFollowUpAfter.get(runId) ?? 0),
        ),
      );

      // Release Wave 2 follow-up executions cleanly.
      for (const runId of runIds) {
        const resolvers = inFlightResolvers.get(runId) ?? [];
        inFlightResolvers.set(runId, []);
        for (const resolve of resolvers) resolve();
      }

      // Invariant 1: Zero concurrent overlap for any runId.
      expect(maxOverlapObserved).toBe(1);

      // Invariant 2 (N07): Every run observed its latest re-wake quotaWaitRevision.
      for (const runId of runIds) {
        expect(latestQuotaRevisionObserved.get(runId)).toBe(targetQuotaRevision.get(runId));
      }

      // Coverage hit-counter: guarantees real inFlight overlap races actually fired.
      expect(inFlightRewakesTriggered).toBeGreaterThanOrEqual(24);
      expect(totalExecutions).toBe(runIds.length * 2);
    } finally {
      for (const resolvers of inFlightResolvers.values()) {
        for (const resolve of resolvers) resolve();
      }
      await starter.stop();
    }
  });
});

async function waitUntil(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("DST simulation timed out waiting for invariant convergence");
}
