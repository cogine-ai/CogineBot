import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { startWorkPoolAssignmentPolling } from "./work-pool-assignment-wakes.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";

it("retries at the configured interval, does not overlap scans, and stops polling", async () => {
  vi.useFakeTimers();
  const config = parseWorkPoolConfig({
    organization: "fixture",
    projectNumber: 1,
    spaceId: "fixture",
    intervalSeconds: 2,
    assignmentWakesEnabled: true,
  });
  const snapshot = { projectId: "project", assignments: [] };
  let finishScan!: (value: typeof snapshot) => void;
  const delayed = new Promise<typeof snapshot>((resolve) => {
    finishScan = resolve;
  });
  const listAssignments = vi
    .fn(async () => snapshot)
    .mockRejectedValueOnce(new Error("read failed"))
    .mockReturnValueOnce(delayed);
  const stop = startWorkPoolAssignmentPolling({
    config,
    provider: { listAssignments },
    prisma: {} as PrismaClient,
    jobs: { enqueue: vi.fn() },
  });
  try {
    expect(listAssignments).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(listAssignments).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listAssignments).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(listAssignments).toHaveBeenCalledTimes(2);
    finishScan(snapshot);
    await vi.advanceTimersByTimeAsync(2000);
    expect(listAssignments).toHaveBeenCalledTimes(3);
    await stop?.();
    await vi.advanceTimersByTimeAsync(4000);
    expect(listAssignments).toHaveBeenCalledTimes(3);
  } finally {
    finishScan(snapshot);
    await stop?.();
    vi.useRealTimers();
  }
});
