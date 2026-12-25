import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { expect, it, vi } from "vitest";
import {
  assignmentVersionForCard,
  startWorkPoolAssignmentPolling,
} from "./work-pool-assignment-wakes.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { WorkPoolRequestError } from "./work-pool-provider.js";

it("retries at the configured interval, does not overlap scans, and stops polling", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
  const warn = vi.spyOn(getLogger(), "warn");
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
    .mockRejectedValueOnce(new WorkPoolRequestError("http", 403, "permission"))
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
    expect(warn).toHaveBeenCalledWith("Work pool assignment scan failed; will retry", {
      stage: "list_assignments",
      errorKind: "work_pool_request",
      reason: "http",
      httpStatus: 403,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(listAssignments).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(listAssignments).toHaveBeenCalledTimes(2);
    finishScan(snapshot);
    await vi.advanceTimersByTimeAsync(2000);
    expect(listAssignments).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith("work_pool.assignment_scan_delayed", {
      elapsedMs: 4000,
      intervalMs: 2000,
      skippedTicks: 2,
    });
    await stop?.();
    await vi.advanceTimersByTimeAsync(4000);
    expect(listAssignments).toHaveBeenCalledTimes(3);
  } finally {
    finishScan(snapshot);
    await stop?.();
    vi.useRealTimers();
    warn.mockRestore();
  }
});

it("reports a missing generated model when scanning assignments and queues nothing", async () => {
  const warn = vi.spyOn(getLogger(), "warn");
  const lookup = vi.fn(async () => []);
  const enqueue = vi.fn();
  const stop = startWorkPoolAssignmentPolling({
    config: parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "fixture",
      assignmentWakesEnabled: true,
    }),
    provider: {
      listAssignments: async () => ({
        projectId: "fixture",
        assignments: [
          { itemId: "fixture", owner: "Coding", url: "https://github.com/fixture/repo/issues/1" },
        ],
      }),
    },
    prisma: { bot: { findMany: lookup } } as unknown as PrismaClient,
    jobs: { enqueue },
  });
  try {
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("Work pool assignment scan failed; will retry", {
        stage: "read_assignment_wakes",
        errorKind: "outdated_prisma_client",
      }),
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await stop?.();
    warn.mockRestore();
  }
});

it("logs leadership failures without copying raw error text", async () => {
  const warn = vi.spyOn(getLogger(), "warn");
  const listAssignments = vi.fn();
  const stop = startWorkPoolAssignmentPolling({
    config: parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "fixture",
      assignmentWakesEnabled: true,
    }),
    provider: { listAssignments },
    prisma: {} as PrismaClient,
    jobs: { enqueue: vi.fn() },
    leadership: {
      tryAcquire: async () => {
        throw new TypeError("private fixture connection details");
      },
      release: async () => {},
    },
  });
  try {
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledExactlyOnceWith("Work pool assignment scan failed; will retry", {
        stage: "leadership",
        errorKind: "type_error",
      }),
    );
    expect(listAssignments).not.toHaveBeenCalled();
  } finally {
    await stop?.();
    warn.mockRestore();
  }
});

it("normalizes assignment versions safely without colliding with the legacy sentinel", () => {
  expect(assignmentVersionForCard({})).toBe("legacy");
  expect(assignmentVersionForCard({ ownerVersion: "  " })).toBe("legacy");
  expect(assignmentVersionForCard({ ownerVersion: "owner:2026-12-25T10:00:00Z" })).toBe(
    "owner:2026-12-25T10:00:00Z",
  );
  expect(assignmentVersionForCard({ ownerVersion: "legacy" })).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(assignmentVersionForCard({ ownerVersion: "x".repeat(300) })).toMatch(
    /^sha256:[0-9a-f]{64}$/,
  );
});
