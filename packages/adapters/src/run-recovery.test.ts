import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { findQueuedThreadBlockers, findRunRecoveryBlockers } from "./run-recovery.js";

const now = new Date("2026-01-01T00:00:00.000Z");
const run = { id: "run-1", botId: "bot-1", bot: { computerId: "computer-1" } };
const lease = { computerId: "computer-1", botId: "bot-1", runId: "earlier-run" };

function fixture(leases = [lease]) {
  const findMany = vi.fn(async () => leases);
  const prisma = { computerExecutionLease: { findMany } } as unknown as PrismaClient;
  return { prisma, findMany };
}

describe("run recovery resource blockers", () => {
  it("queries only the requested bots and live leases, matching the current computer", async () => {
    const { prisma, findMany } = fixture();
    expect(await findRunRecoveryBlockers(prisma, [run], now)).toEqual(
      new Map([[run.id, lease.runId]]),
    );
    expect(findMany).toHaveBeenCalledWith({
      where: { botId: { in: [run.botId] }, expiresAt: { gt: now } },
      select: { computerId: true, botId: true, runId: true },
    });
  });

  it("does not block a run on its own lease or another bot or computer", async () => {
    const { prisma } = fixture([
      { ...lease, runId: run.id },
      { ...lease, botId: "another-bot" },
      { ...lease, computerId: "previous-computer" },
    ]);
    expect(await findRunRecoveryBlockers(prisma, [run], now)).toEqual(new Map());
    expect(
      await findRunRecoveryBlockers(prisma, [{ ...run, bot: { computerId: null } }], now),
    ).toEqual(new Map());
  });

  it("starts fresh work and still blocks an already claimed resource wait", async () => {
    const { prisma } = fixture();
    const work = { ...run, status: "queued", startedAt: null };
    expect(await findRunRecoveryBlockers(prisma, [{ ...work, leaseFence: 0 }], now)).toEqual(
      new Map(),
    );
    expect(await findRunRecoveryBlockers(prisma, [{ ...work, leaseFence: 1 }], now)).toEqual(
      new Map([[run.id, lease.runId]]),
    );
  });

  it("does not query leases when there are no candidate runs", async () => {
    const { prisma, findMany } = fixture();
    expect(await findRunRecoveryBlockers(prisma, [], now)).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it("propagates a failed lease read instead of treating resource ownership as absent", async () => {
    const { prisma, findMany } = fixture();
    const failure = new Error("fixture lease read failure");
    findMany.mockRejectedValueOnce(failure);
    await expect(findRunRecoveryBlockers(prisma, [run], now)).rejects.toBe(failure);
  });
});

describe("queued thread recovery blockers", () => {
  it("blocks queued routine, holding, and peer_return runs when a live peer runs on the same (threadId, botId)", async () => {
    const findMany = vi.fn(async () => [{ id: "run-live", threadId: "thread-1", botId: "bot-1" }]);
    const prisma = { run: { findMany } } as unknown as PrismaClient;
    const queuedRoutine = {
      id: "run-routine-q",
      botId: "bot-1",
      status: "queued",
      threadId: "thread-1",
      trigger: "routine",
    };
    const queuedHolding = {
      id: "run-holding-q",
      botId: "bot-1",
      status: "queued",
      threadId: "thread-1",
      trigger: "holding",
      holdingId: "h-1",
    };
    const queuedPeerReturn = {
      id: "run-peer-return-q",
      botId: "bot-1",
      status: "queued",
      threadId: "thread-1",
      trigger: "bot_message",
      origin: "peer_return",
    };
    const queuedInboundPeer = {
      id: "run-bot-peer-q",
      botId: "bot-1",
      status: "queued",
      threadId: "thread-1",
      trigger: "bot_message",
      origin: "bot_peer",
    };
    const otherThread = {
      id: "run-other-thread",
      botId: "bot-1",
      status: "queued",
      threadId: "thread-2",
      trigger: "routine",
    };

    const blockers = await findQueuedThreadBlockers(
      prisma,
      [queuedRoutine, queuedHolding, queuedPeerReturn, queuedInboundPeer, otherThread],
      now,
    );
    expect(blockers).toEqual(
      new Map([
        ["run-routine-q", "run-live"],
        ["run-holding-q", "run-live"],
        ["run-peer-return-q", "run-live"],
      ]),
    );
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        threadId: { in: ["thread-1", "thread-2"] },
        botId: { in: ["bot-1"] },
        status: { in: ["leased", "running"] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { gt: now } }],
      },
      select: { id: true, threadId: true, botId: true },
    });
  });

  it("does not query when no queued runs serialize on a thread", async () => {
    const findMany = vi.fn(async () => []);
    const prisma = { run: { findMany } } as unknown as PrismaClient;
    expect(
      await findQueuedThreadBlockers(
        prisma,
        [
          {
            id: "run-1",
            botId: "bot-1",
            status: "running",
            threadId: "thread-1",
            trigger: "routine",
          },
          { id: "run-2", botId: "bot-1", status: "queued", threadId: "thread-1", trigger: "user" },
        ],
        now,
      ),
    ).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });
});
