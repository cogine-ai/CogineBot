import type { BackgroundJob, SandboxProvider } from "@rakazo/adapter-kit";
import { signalPoolDrainJobKey } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { cloudEndpoint, cloudIdentity } from "./cloud-t3-mcp.js";
import { processSignalPoolDrain } from "./signal-pool.js";
import {
  buildExternalT3SignalDedupeKey,
  buildExternalT3SignalSummary,
  canEnrichExternalObservation,
  enqueueExternalT3Signal,
  handleExternalT3PushObservation,
  resolveT3ExternalTargetBot,
  scanCloudT3ExternalSessions,
  T3_EXTERNAL_DIGEST_MAX_CHARS,
  T3_EXTERNAL_SIGNAL_DEBOUNCE_MS,
} from "./t3-external-signals.js";
import type { T3ThreadReader } from "./t3-thread-poll.js";
import { readT3ThreadObservation, type T3Observation } from "./t3-thread-wake.js";

type StoredSignal = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  source: string;
  dedupeKey: string;
  trusted: boolean;
  title: string;
  summary: string;
  url: string | null;
  sender: string | null;
  metadata: unknown;
  status: string;
  batchId: string | null;
  processedAt: Date | null;
  createdAt: Date;
};

type FakeBot = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  pinned?: boolean;
  archivedAt?: Date | null;
  deletionPending?: boolean;
  computerSwitching?: boolean;
  teamAccessKey?: string | null;
  sharedChat?: boolean;
  createdAt?: Date;
  computer?: Record<string, unknown> | null;
};

type FakeServer = {
  id: string;
  spaceId: string;
  userId: string;
  endpoint: string | null;
  transport?: string;
  enabled?: boolean;
  secretId?: string | null;
  installId?: string | null;
  botScope?: string;
  assignments?: Array<{ botId: string }>;
};

function makeHarness(init: {
  bots: FakeBot[];
  servers: FakeServer[];
  bindings?: Array<{ serverId: string; t3ThreadId: string; watching?: boolean }>;
}) {
  const signals: StoredSignal[] = [];
  const runs: Array<{
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    trigger: string;
    clientNonce: string;
    prompt: string;
    createdAt: Date;
  }> = [];
  const queuedByKey = new Map<string, BackgroundJob>();
  const jobs = {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      const key = job.replaceKey ?? `${job.name}:${Math.random()}`;
      if (job.keepExisting && queuedByKey.has(key)) return;
      queuedByKey.set(key, job);
    }),
  };

  let nextSignalId = 1;
  const botSignal = {
    createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
      let count = 0;
      for (const row of data) {
        const dup = signals.some(
          (item) =>
            item.botId === row.botId &&
            item.source === row.source &&
            item.dedupeKey === row.dedupeKey,
        );
        if (dup) continue;
        signals.push({
          id: `sig-${nextSignalId++}`,
          spaceId: String(row.spaceId),
          userId: String(row.userId),
          botId: String(row.botId),
          source: String(row.source),
          dedupeKey: String(row.dedupeKey),
          trusted: Boolean(row.trusted),
          title: String(row.title),
          summary: String(row.summary),
          url: (row.url as string | null) ?? null,
          sender: (row.sender as string | null) ?? null,
          metadata: row.metadata ?? {},
          status: String(row.status ?? "pending"),
          batchId: null,
          processedAt: null,
          createdAt: new Date(Date.UTC(2026, 11, 30, 10, 0, nextSignalId)),
        });
        count += 1;
      }
      return { count };
    }),
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const row = signals.find(
        (item) =>
          item.botId === where.botId &&
          item.spaceId === where.spaceId &&
          item.userId === where.userId &&
          item.status === where.status,
      );
      return row ? { id: row.id } : null;
    }),
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      return signals.filter((item) => {
        if (where.botId && item.botId !== where.botId) return false;
        if (where.source && item.source !== where.source) return false;
        if (typeof where.dedupeKey === "string" && item.dedupeKey !== where.dedupeKey) return false;
        if (where.status && item.status !== where.status) return false;
        if (where.id && typeof where.id === "object" && "in" in (where.id as object)) {
          return (where.id as { in: string[] }).in.includes(item.id);
        }
        if (
          where.dedupeKey &&
          typeof where.dedupeKey === "object" &&
          "in" in (where.dedupeKey as object)
        ) {
          return (where.dedupeKey as { in: string[] }).in.includes(item.dedupeKey);
        }
        return true;
      });
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Partial<StoredSignal> }) => {
        let count = 0;
        for (const item of signals) {
          if (where.status && item.status !== where.status) continue;
          if (where.id && typeof where.id === "object" && "in" in (where.id as object)) {
            if (!(where.id as { in: string[] }).in.includes(item.id)) continue;
          }
          if (typeof where.id === "string" && item.id !== where.id) continue;
          if (data.metadata !== undefined) item.metadata = data.metadata;
          if (data.status !== undefined) item.status = data.status;
          if (data.batchId !== undefined) item.batchId = data.batchId;
          if (data.processedAt !== undefined) item.processedAt = data.processedAt;
          count += 1;
        }
        return { count };
      },
    ),
  };

  const bindings = init.bindings ?? [];
  const prisma = {
    botSignal,
    bot: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = init.bots.find(
          (bot) =>
            bot.id === where.id &&
            bot.spaceId === where.spaceId &&
            bot.userId === where.userId &&
            (where.archivedAt === undefined || (bot.archivedAt ?? null) === where.archivedAt),
        );
        return found ? { id: found.id } : null;
      }),
      findMany: vi.fn(
        async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
          const filtered = init.bots
            .filter((bot) => {
              if (where.spaceId && bot.spaceId !== where.spaceId) return false;
              if (where.userId && bot.userId !== where.userId) return false;
              if (where.archivedAt === null && (bot.archivedAt ?? null) !== null) return false;
              if (where.deletionPending === false && bot.deletionPending === true) return false;
              if (where.computerSwitching === false && bot.computerSwitching === true) return false;
              if (where.NOT && bot.teamAccessKey && bot.sharedChat) return false;
              if (
                where.name &&
                typeof where.name === "object" &&
                "equals" in (where.name as object)
              ) {
                const targetName = String((where.name as { equals: string }).equals).toLowerCase();
                if (bot.name.trim().toLowerCase() !== targetName) return false;
              }
              if (where.id && typeof where.id === "object") {
                if (
                  "in" in (where.id as object) &&
                  !(where.id as { in: string[] }).in.includes(bot.id)
                ) {
                  return false;
                }
                if ("gt" in (where.id as object) && !(bot.id > (where.id as { gt: string }).gt)) {
                  return false;
                }
              }
              if (where.computer) {
                const c = bot.computer;
                if (!c) return false;
                if (c.state !== "running" || c.scope !== "dedicated" || c.kind !== "docker") {
                  return false;
                }
              }
              return true;
            })
            .sort((a, b) => {
              const pinDiff = Number(b.pinned ?? false) - Number(a.pinned ?? false);
              if (pinDiff !== 0) return pinDiff;
              const createdDiff = (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
              if (createdDiff !== 0) return createdDiff;
              return a.id.localeCompare(b.id);
            })
            .map((bot) => ({
              ...bot,
              pinned: bot.pinned ?? false,
              createdAt: bot.createdAt ?? new Date(Date.UTC(2026, 0, 1)),
              teamAccessKey: bot.teamAccessKey ?? null,
              sharedChat: bot.sharedChat ?? false,
            }));
          return typeof take === "number" ? filtered.slice(0, take) : filtered;
        },
      ),
    },
    mcpServer: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return init.servers
          .filter((server) => {
            if (where.id && typeof where.id === "object" && "in" in (where.id as object)) {
              if (!(where.id as { in: string[] }).in.includes(server.id)) return false;
            }
            if (where.enabled === true && server.enabled === false) return false;
            if (where.endpoint && typeof where.endpoint === "object") {
              if (!server.endpoint) return false;
            }
            if (server.transport === "stdio") return false;
            if (Array.isArray(where.OR)) {
              const matchesOr = (where.OR as Array<Record<string, unknown>>).some((branch) => {
                if (branch.id && typeof branch.id === "object" && "in" in (branch.id as object)) {
                  return (branch.id as { in: string[] }).in.includes(server.id);
                }
                if (
                  branch.endpoint &&
                  typeof branch.endpoint === "object" &&
                  "startsWith" in (branch.endpoint as object)
                ) {
                  const prefix = String(
                    (branch.endpoint as { startsWith: string }).startsWith,
                  ).toLowerCase();
                  return (server.endpoint ?? "").toLowerCase().startsWith(prefix);
                }
                return false;
              });
              if (!matchesOr) return false;
            }
            return true;
          })
          .map((server) => ({
            ...server,
            enabled: server.enabled ?? true,
            botScope: server.botScope ?? "all",
            assignments: server.assignments ?? [],
          }));
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const found = init.servers.find(
          (server) =>
            server.id === where.id &&
            server.spaceId === where.spaceId &&
            server.userId === where.userId &&
            server.enabled !== false &&
            server.endpoint === where.endpoint &&
            (server.transport ?? "streamable_http") === where.transport &&
            (server.secretId ?? null) === null &&
            (server.installId ?? null) === null,
        );
        return found
          ? { id: found.id, slug: `cloud-t3-${found.id.slice(3, 13)}`, revision: 1 }
          : null;
      }),
    },
    t3ThreadBinding: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        return bindings
          .filter((binding) => {
            if (typeof where.serverId === "string" && binding.serverId !== where.serverId) {
              return false;
            }
            if (
              where.serverId &&
              typeof where.serverId === "object" &&
              "in" in (where.serverId as object)
            ) {
              if (!(where.serverId as { in: string[] }).in.includes(binding.serverId)) return false;
            }
            if (where.t3ThreadId && binding.t3ThreadId !== where.t3ThreadId) return false;
            if (Array.isArray(where.OR)) {
              const matchesOr = (where.OR as Array<Record<string, unknown>>).some(
                (branch) =>
                  branch.serverId === binding.serverId && branch.t3ThreadId === binding.t3ThreadId,
              );
              if (!matchesOr) return false;
            }
            return true;
          })
          .map((binding) => ({ serverId: binding.serverId, t3ThreadId: binding.t3ThreadId }));
      }),
    },
    user: { findUnique: vi.fn(async () => ({ timezone: "UTC" })) },
    thread: {
      findFirst: vi.fn(async () => ({ id: "chat-1" })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    spaceMember: { findUnique: vi.fn(async () => ({ id: "sm-1" })) },
    task: {
      create: vi.fn(async ({ data }: { data: { prompt: string } }) => ({ id: "task-1", ...data })),
    },
    run: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          id: `wake-${runs.length + 1}`,
          spaceId: String(data.spaceId),
          botId: String(data.botId),
          threadId: String(data.threadId),
          userId: String(data.userId),
          trigger: String(data.trigger),
          clientNonce: String(data.clientNonce),
          prompt: "batched",
          createdAt: new Date(Date.UTC(2026, 11, 30, 10, 5, 0)),
        };
        runs.push(created);
        return { id: created.id };
      }),
      findUniqueOrThrow: vi.fn(async () => ({ id: runs[0]?.id ?? "wake-1" })),
    },
    $queryRaw: vi.fn(async () =>
      [...signals]
        .reverse()
        .filter((item) => item.status === "pending")
        .slice(0, 20)
        .map((item) => ({ id: item.id, metadata: item.metadata, createdAt: item.createdAt })),
    ),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  } as unknown as PrismaClient;

  const readThread = vi.fn<T3ThreadReader>(async (binding) => ({
    ok: true as const,
    data: {
      thread: {
        threadId: binding.t3ThreadId,
        title: `Session ${binding.t3ThreadId}`,
        status: "completed",
        latestRunId: `run-${binding.t3ThreadId}`,
        activeRunId: null,
      },
      items: [
        {
          position: 1,
          createdBy: "assistant",
          text: `Finished ${binding.t3ThreadId} with all unit checks passing.`,
        },
      ],
    },
  }));

  return { prisma, jobs, signals, runs, bindings, queuedByKey, readThread };
}

function completedObs(id: string, overrides: Partial<T3Observation> = {}): T3Observation {
  return {
    source: "push",
    title: `Session ${id}`,
    status: "completed",
    latestRunId: `run-${id}`,
    activeRunId: null,
    pending: null,
    latestMessage: { role: "assistant", text: `Finished ${id} with all unit checks passing.` },
    ...overrides,
  };
}

describe("external T3 sessions -> signal-pool", () => {
  it("enforces compact redacted pre-digests, preserves head and tail past 2,000 chars, and unwraps local markdown file links", () => {
    const longReply = `OPENING-CONCLUSION: verified timer edge cases. ${"x".repeat(2_200)} sk-1234567890abcdef123456 FINAL-RESULT`;
    const summary = buildExternalT3SignalSummary({
      threadId: "demo-thread-1",
      title: "Fix\u202e\nlayout",
      status: "completed",
      latestMessageText: longReply,
    });
    expect(summary.length).toBeLessThanOrEqual(T3_EXTERNAL_DIGEST_MAX_CHARS);
    expect(summary).toContain("[external] Fix layout (completed)");
    expect(summary).toContain("OPENING-CONCLUSION");
    expect(summary).toContain("FINAL-RESULT");
    expect(summary).not.toContain("\u202e");
    expect(summary).not.toContain("\n");
    expect(summary).not.toContain("sk-1234567890abcdef123456");

    const linkHeavyReply =
      "Inventory complete: src has [store.mjs](/home/dev/.t3/worktrees/app/t3-1f69c9e0-926089ed81b281c5/src/store.mjs) and [stats.mjs](file:///home/dev/.t3/worktrees/app/t3-1f69c9e0-926089ed81b281c5/src/stats.mjs); see [docs](https://example.test/guide). All 18 tests pass.";
    const linkSummary = buildExternalT3SignalSummary({
      threadId: "demo-thread-2",
      title: "Inventory",
      status: "completed",
      latestMessageText: linkHeavyReply,
    });
    expect(linkSummary).toContain("store.mjs");
    expect(linkSummary).toContain("stats.mjs");
    expect(linkSummary).toContain("All 18 tests pass.");
    expect(linkSummary).toContain("[docs](https://example.test/guide)");
    expect(linkSummary).not.toContain("/home/dev/.t3/worktrees/");

    expect(buildExternalT3SignalDedupeKey("srv-1", "demo-t-1", completedObs("1"))).toBe(
      "t3:external:srv-1:demo-t-1:run-1",
    );
    expect(
      buildExternalT3SignalDedupeKey(
        "srv-1",
        "demo-t-1",
        completedObs("1", {
          status: "waiting_input",
          activeRunId: "run-1",
          pending: { id: "req-9", kind: "approval", blocking: true, userOnly: false },
        }),
      ),
    ).toBe("t3:external:srv-1:demo-t-1:run-1:pending:req-9");
  });

  it("enforces hard binding mutual exclusion even when watching=false", async () => {
    const h = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
        },
      ],
      bindings: [{ serverId: "srv-1", t3ThreadId: "demo-bound-stopped", watching: false }],
    });
    const now = new Date("2026-12-30T10:10:00.000Z");
    const result = await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-1"] },
      "demo-bound-stopped",
      completedObs("bound"),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(result).toEqual({ enqueued: 0, skippedBound: 1 });
    expect(h.signals).toHaveLength(0);
    expect(h.jobs.enqueue).not.toHaveBeenCalled();
  });

  it("preserves only same-thread read evidence when storing an external completion", async () => {
    const targetBot = { id: "bot", spaceId: "space", userId: "user" };
    const h = makeHarness({
      bots: [{ ...targetBot, name: "Bot", createdAt: new Date() }],
      servers: [],
    });
    const observation = readT3ThreadObservation({
      source: "read",
      read: {
        thread: {
          threadId: "thread",
          status: "completed",
          latestRunId: "run",
          activeRunId: null,
          pendingRequestCount: 0,
        },
        items: [
          {
            type: "assistant_message",
            createdBy: "assistant",
            runId: "run",
            status: "completed",
            text: "Done",
          },
        ],
      },
    })!;
    for (const threadId of ["thread", "other"]) {
      await enqueueExternalT3Signal(h, { targetBot, threadId, serverId: "server", observation });
    }
    expect(h.signals).toHaveLength(2);
    expect(h.signals[0]?.metadata).toMatchObject({
      activeRunId: null,
      blocking: false,
      result: { serverId: "server", threadId: "thread", runId: "run" },
    });
    expect(h.signals[1]?.metadata).not.toHaveProperty("result");
  });

  it("coalesces 5 concurrent external completions into 1 Chief wake with <= 250-char pre-digests", async () => {
    const h = makeHarness({
      bots: [
        {
          id: "bot-helper",
          spaceId: "space-1",
          userId: "user-1",
          name: "Helper",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          id: "bot-chief",
          spaceId: "space-1",
          userId: "user-1",
          name: "Chief",
          createdAt: new Date("2026-02-01T00:00:00Z"),
        },
      ],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
        },
      ],
    });
    const readyAt = new Date("2026-12-30T10:00:00.000Z");
    for (let i = 1; i <= 5; i += 1) {
      const eventAt = new Date(readyAt.getTime() + i * 6_000);
      const outcome = await handleExternalT3PushObservation(
        h,
        { serverIds: ["srv-1"] },
        `demo-ext-${i}`,
        completedObs(`ext-${i}`),
        {
          trustedOrigin: "https://t3.example.test",
          isSnapshot: false,
          updatedAt: eventAt,
          latestCommitTitle: `feat: update demo item ${i}`,
          processReadyCutoff: readyAt,
          now: eventAt,
        },
      );
      expect(outcome.enqueued).toBe(1);
    }

    expect(h.signals).toHaveLength(5);
    expect(h.signals.every((sig) => sig.botId === "bot-chief")).toBe(true);
    expect(h.signals.every((sig) => sig.trusted === false && sig.source === "t3")).toBe(true);
    expect(h.signals.every((sig) => sig.summary.length <= T3_EXTERNAL_DIGEST_MAX_CHARS)).toBe(true);
    expect(h.signals[0]?.summary).toContain("Finished demo-ext-1");
    expect(h.queuedByKey.size).toBe(1);
    const drainJob = h.queuedByKey.get(signalPoolDrainJobKey("bot-chief"));
    expect(drainJob?.availableAt?.getTime()).toBe(
      readyAt.getTime() + 6_000 + T3_EXTERNAL_SIGNAL_DEBOUNCE_MS,
    );

    const drained = await processSignalPoolDrain(
      h,
      { botId: "bot-chief", spaceId: "space-1", userId: "user-1" },
      { now: new Date("2026-12-30T10:02:00.000Z") },
    );
    expect(drained).toMatchObject({ action: "enqueued", count: 5, hasMore: false });
    expect(h.runs).toHaveLength(1);
  });

  it("ignores disabled MCP servers, untrusted origins, and respects botScope=selected and tenant triad", async () => {
    const h = makeHarness({
      bots: [
        { id: "bot-other-space", spaceId: "space-2", userId: "user-1", name: "Chief" },
        {
          id: "bot-team",
          spaceId: "space-1",
          userId: "user-1",
          name: "Chief",
          teamAccessKey: "k",
          sharedChat: true,
        },
        { id: "bot-selected", spaceId: "space-1", userId: "user-1", name: "Selected" },
      ],
      servers: [
        {
          id: "srv-disabled",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          enabled: false,
        },
        {
          id: "srv-untrusted",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://evil.example.test/mcp",
        },
        {
          id: "srv-selected",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          botScope: "selected",
          assignments: [{ botId: "bot-selected" }],
        },
      ],
    });
    const now = new Date("2026-12-30T10:10:00.000Z");
    const result = await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-disabled", "srv-untrusted", "srv-selected"] },
      "demo-ext-scope",
      completedObs("scope"),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(result).toEqual({ enqueued: 1, skippedBound: 0 });
    expect(h.signals[0]?.botId).toBe("bot-selected");
    expect(h.signals[0]?.spaceId).toBe("space-1");

    const noneAssigned = await resolveT3ExternalTargetBot(h.prisma, {
      id: "srv-empty",
      spaceId: "space-1",
      userId: "user-1",
      botScope: "selected",
      assignments: [],
    });
    expect(noneAssigned).toBeUndefined();
  });

  it("scans only running Cloud T3 computers, skips bound/stale threads, and stays idempotent across restarts", async () => {
    const runningIdentity = cloudIdentity("bot-run", "comp-run").id;
    const h = makeHarness({
      bots: [
        {
          id: "bot-run",
          spaceId: "space-1",
          userId: "user-1",
          name: "Chief",
          computer: {
            id: "comp-run",
            kind: "docker",
            scope: "dedicated",
            homeKey: "bot-run",
            userId: "user-1",
            spaceId: "space-1",
            controlHolder: "none",
            stopRequestedAt: null,
            state: "running",
            providerRef: "ctr-run",
          },
        },
        {
          id: "bot-team",
          spaceId: "space-1",
          userId: "user-1",
          name: "TeamBot",
          teamAccessKey: "tk-1",
          sharedChat: true,
          computer: {
            id: "comp-team",
            kind: "docker",
            scope: "dedicated",
            homeKey: "bot-team",
            userId: "user-1",
            spaceId: "space-1",
            controlHolder: "none",
            stopRequestedAt: null,
            state: "running",
            providerRef: "ctr-team",
          },
        },
        {
          id: "bot-sleep",
          spaceId: "space-1",
          userId: "user-1",
          name: "Sleeper",
          computer: {
            id: "comp-sleep",
            kind: "docker",
            scope: "dedicated",
            homeKey: "bot-sleep",
            userId: "user-1",
            spaceId: "space-1",
            controlHolder: "none",
            stopRequestedAt: null,
            state: "suspended",
            providerRef: "ctr-sleep",
          },
        },
      ],
      servers: [
        {
          id: runningIdentity,
          spaceId: "space-1",
          userId: "user-1",
          endpoint: cloudEndpoint,
          transport: "streamable_http",
          enabled: true,
        },
      ],
      bindings: [{ serverId: runningIdentity, t3ThreadId: "demo-bound-cloud", watching: false }],
    });

    let pendingCount: number | undefined = 1;
    let update = 30;
    let terminal = false;
    let threadReadCalls = 0;
    const connector = {
      execute: vi.fn(async function* (call: {
        route?: { resourceId?: string; toolName?: string };
        args?: Record<string, unknown>;
      }) {
        expect(call.route?.resourceId).toBe(runningIdentity);
        if (call.route?.toolName === "t3_thread_read") {
          threadReadCalls += 1;
          if (call.args?.threadId === "demo-resume") {
            yield {
              type: "result" as const,
              data: {
                thread: {
                  threadId: "demo-resume",
                  status: "completed",
                  latestRunId: "run",
                  activeRunId: null,
                  pendingRequestCount: 0,
                },
                items: [
                  {
                    position: 1,
                    type: "assistant_message",
                    status: "completed",
                    createdBy: "assistant",
                    runId: "run",
                    text: "Done",
                  },
                ],
              },
            };
            return;
          }
          expect(call.args).toEqual({
            threadId: "demo-real-cloud-shape",
            view: "messages",
            limit: 10,
            maxCharsPerItem: 600,
          });
          yield {
            type: "result" as const,
            data: {
              thread: {
                threadId: "demo-real-cloud-shape",
                title: "Real Cloud T3 row without activeRunId",
                status: "completed",
                latestRunId: "run:thread:demo-real-cloud-shape:ordinal:1",
                activeRunId: null,
              },
              items: [
                {
                  position: 1,
                  type: "assistant_message",
                  status: "completed",
                  createdBy: "agent",
                  text: "Audited timer.js: 4 exported helpers across 120 lines.",
                },
              ],
            },
          };
          return;
        }
        expect(call.route?.toolName).toBe("t3_thread_list");
        expect(call.args).toEqual({ allProjects: true, limit: 20 });
        yield {
          type: "result" as const,
          data: {
            threads: [
              {
                id: "demo-bound-cloud",
                title: "Already bound",
                status: "completed",
                latestRunId: "r-bound",
                activeRunId: null,
                updatedAt: "2026-12-30T10:08:00.000Z",
              },
              {
                id: "demo-old-history",
                title: "Old session before restart",
                status: "completed",
                latestRunId: "r-old",
                activeRunId: null,
                updatedAt: "2026-12-30T09:30:00.000Z",
              },
              {
                id: "demo-fresh-ext",
                title: "Manual feature session",
                status: "completed",
                latestRunId: "r-fresh",
                activeRunId: null,
                latestCommitTitle: "fix: align modal spacing",
                updatedAt: "2026-12-30T10:09:00.000Z",
              },
              {
                threadId: "demo-real-cloud-shape",
                projectId: "mcp:proj-1",
                title: "Real Cloud T3 row without activeRunId",
                status: "completed",
                latestRunId: "run:thread:demo-real-cloud-shape:ordinal:1",
                updatedAt: "2026-12-30T10:09:30.000Z",
              },
              {
                id: "demo-resume",
                status: terminal ? "completed" : "running",
                activeRunId: terminal ? null : "run",
                latestRunId: "run",
                pendingRequestCount: pendingCount,
                updatedAt: `2026-12-30T10:09:${update}.000Z`,
              },
            ],
          },
        };
      }),
    };
    const sandbox = {
      supportsCloudT3: vi.fn(async () => true),
    } as unknown as SandboxProvider;

    const first = await scanCloudT3ExternalSessions({
      prisma: h.prisma,
      jobs: h.jobs,
      connector,
      sandbox,
      mode: "full-access",
      processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
      now: new Date("2026-12-30T10:10:00.000Z"),
    });
    expect(first).toEqual({ scannedComputers: 1, enqueued: 3, deduplicated: 0 });
    expect(h.signals).toHaveLength(3);
    expect(h.signals[0]?.dedupeKey).toBe(`t3:external:${runningIdentity}:demo-fresh-ext:r-fresh`);
    expect(h.signals[1]?.dedupeKey).toBe(
      `t3:external:${runningIdentity}:demo-real-cloud-shape:run:thread:demo-real-cloud-shape:ordinal:1`,
    );
    expect(h.signals[1]?.summary).toContain("Audited timer.js: 4 exported helpers");
    expect(threadReadCalls).toBe(1);
    expect(sandbox.supportsCloudT3).toHaveBeenCalledOnce();

    // Simulate worker restart with a fresh cutoff overlapping the recent window:
    // persistent `bot_signals.dedupeKey` prevents re-enqueueing and skips redundant t3_thread_read.
    const second = await scanCloudT3ExternalSessions({
      prisma: h.prisma,
      jobs: h.jobs,
      connector,
      sandbox,
      mode: undefined,
      processReadyCutoff: new Date("2026-12-30T10:05:00.000Z"),
      now: new Date("2026-12-30T10:11:00.000Z"),
    });
    expect(second).toEqual({ scannedComputers: 1, enqueued: 0, deduplicated: 3 });
    expect(h.signals).toHaveLength(3);
    expect(h.signals[2]?.metadata).not.toHaveProperty("resumed");
    const rescan = () =>
      scanCloudT3ExternalSessions({
        prisma: h.prisma,
        jobs: h.jobs,
        connector,
        sandbox,
        mode: "full-access",
        processReadyCutoff: new Date("2026-12-30T10:05:00.000Z"),
        now: new Date("2026-12-30T10:11:00.000Z"),
      });
    expect(h.signals).toHaveLength(3);
    update = 31;
    pendingCount = undefined;
    await rescan();
    expect(h.signals[2]?.metadata).not.toHaveProperty("resumed");
    pendingCount = 0;
    update = 32;
    await rescan();
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: true });
    pendingCount = 1;
    update = 30;
    await rescan();
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: true });
    update = 33;
    await rescan();
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: false });
    update = 32;
    pendingCount = 0;
    await rescan();
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: false });
    const observe = async (second: number, count: number, done = false) => {
      update = second;
      pendingCount = count;
      terminal = done;
      await rescan();
    };
    await observe(36, 1);
    await observe(35, 0);
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: false });
    await observe(37, 0);
    await observe(39, 0);
    await observe(38, 1);
    expect(h.signals[2]?.metadata).toMatchObject({ resumed: true });
    expect(h.signals).toHaveLength(3);
    expect(threadReadCalls).toBe(1);
    await observe(40, 1, true);
    await observe(41, 0);
    await observe(42, 0, true);
    await observe(42, 0, true);
    expect(h.signals).toHaveLength(4);
    expect(h.signals[3]?.metadata).toMatchObject({
      resumed: false,
      blocking: false,
      result: { threadId: "demo-resume", runId: "run" },
    });
    expect(threadReadCalls).toBe(2);
  });

  it("fails closed on origin-wide push events when multiple tenants share the trusted T3 origin", async () => {
    const h = makeHarness({
      bots: [
        { id: "bot-a", spaceId: "space-a", userId: "user-a", name: "Chief" },
        { id: "bot-b", spaceId: "space-b", userId: "user-b", name: "Chief" },
      ],
      servers: [
        {
          id: "srv-a",
          spaceId: "space-a",
          userId: "user-a",
          endpoint: "https://t3.example.test/mcp",
        },
        {
          id: "srv-b",
          spaceId: "space-b",
          userId: "user-b",
          endpoint: "https://t3.example.test/mcp",
        },
      ],
    });
    const now = new Date("2026-12-30T10:10:00.000Z");
    const result = await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-a", "srv-b"] },
      "demo-ext-shared",
      completedObs("shared"),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(result).toEqual({ enqueued: 0, skippedBound: 0 });
    expect(h.signals).toHaveLength(0);
  });

  it("paginates running Cloud T3 computers past pageSize without starving later bots", async () => {
    const bots = ["bot-1", "bot-2", "bot-3"].map((id) => ({
      id,
      spaceId: `space-${id}`,
      userId: `user-${id}`,
      name: "Chief",
      computer: {
        id: `comp-${id}`,
        kind: "docker",
        scope: "dedicated",
        homeKey: id,
        userId: `user-${id}`,
        spaceId: `space-${id}`,
        controlHolder: "none",
        stopRequestedAt: null,
        state: "running",
        providerRef: `ctr-${id}`,
      },
    }));
    const servers = bots.map((bot) => ({
      id: cloudIdentity(bot.id, String(bot.computer.id)).id,
      spaceId: bot.spaceId,
      userId: bot.userId,
      endpoint: cloudEndpoint,
      transport: "streamable_http",
      enabled: true,
    }));
    const h = makeHarness({ bots, servers });
    const connector = {
      execute: vi.fn(async function* (call: { route?: { resourceId?: string } }) {
        yield {
          type: "result" as const,
          data: {
            threads: [
              {
                id: `demo-ext-${call.route?.resourceId}`,
                title: "Paged session",
                status: "completed",
                latestRunId: "r-page",
                activeRunId: null,
                updatedAt: "2026-12-30T10:09:00.000Z",
              },
            ],
          },
        };
      }),
    };
    const sandbox = { supportsCloudT3: vi.fn(async () => true) } as unknown as SandboxProvider;

    const result = await scanCloudT3ExternalSessions({
      prisma: h.prisma,
      jobs: h.jobs,
      connector,
      sandbox,
      mode: "",
      pageSize: 1,
      processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
      now: new Date("2026-12-30T10:10:00.000Z"),
    });
    expect(result).toEqual({ scannedComputers: 3, enqueued: 3, deduplicated: 0 });
    expect(h.signals.map((s) => s.botId)).toEqual(["bot-1", "bot-2", "bot-3"]);
  });

  it("truncates oversized message fields per row instead of failing the whole Cloud T3 scan", async () => {
    const runningIdentity = cloudIdentity("bot-big", "comp-big").id;
    const h = makeHarness({
      bots: [
        {
          id: "bot-big",
          spaceId: "space-1",
          userId: "user-1",
          name: "Chief",
          computer: {
            id: "comp-big",
            kind: "docker",
            scope: "dedicated",
            homeKey: "bot-big",
            userId: "user-1",
            spaceId: "space-1",
            controlHolder: "none",
            stopRequestedAt: null,
            state: "running",
            providerRef: "ctr-big",
          },
        },
      ],
      servers: [
        {
          id: runningIdentity,
          spaceId: "space-1",
          userId: "user-1",
          endpoint: cloudEndpoint,
          transport: "streamable_http",
          enabled: true,
        },
      ],
    });
    const connector = {
      execute: vi.fn(async function* () {
        yield {
          type: "result" as const,
          data: {
            threads: [
              { id: 12345 }, // malformed sibling row should not fail other rows
              {
                id: "demo-oversized",
                title: "Long output session",
                status: "completed",
                latestRunId: "r-big",
                activeRunId: null,
                latestVisibleMessage: {
                  role: "assistant",
                  text: `${"a".repeat(2_500)} TAIL-OK`,
                },
                updatedAt: "2026-12-30T10:09:00.000Z",
              },
            ],
          },
        };
      }),
    };
    const sandbox = { supportsCloudT3: vi.fn(async () => true) } as unknown as SandboxProvider;

    const result = await scanCloudT3ExternalSessions({
      prisma: h.prisma,
      jobs: h.jobs,
      connector,
      sandbox,
      mode: "full-access",
      processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
      now: new Date("2026-12-30T10:10:00.000Z"),
    });
    expect(result).toEqual({ scannedComputers: 1, enqueued: 1, deduplicated: 0 });
    expect(h.signals[0]?.summary).toContain("TAIL-OK");
    expect(h.signals[0]?.summary.length).toBeLessThanOrEqual(T3_EXTERNAL_DIGEST_MAX_CHARS);
  });

  it("selects Chief even when 50+ pinned or team bots precede it", async () => {
    const bots: FakeBot[] = Array.from({ length: 55 }, (_, i) => ({
      id: `bot-pin-${String(i).padStart(2, "0")}`,
      spaceId: "space-1",
      userId: "user-1",
      name: `Pinned ${i}`,
      pinned: true,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
    }));
    bots.push({
      id: "bot-chief-unpinned",
      spaceId: "space-1",
      userId: "user-1",
      name: "Chief",
      pinned: false,
      createdAt: new Date(Date.UTC(2026, 5, 1)),
    });
    const h = makeHarness({ bots, servers: [] });
    const chosen = await resolveT3ExternalTargetBot(h.prisma, {
      id: "srv-1",
      spaceId: "space-1",
      userId: "user-1",
      botScope: "all",
    });
    expect(chosen?.id).toBe("bot-chief-unpinned");
  });

  it("excludes bindings on disabled registrations and fails closed on disabled secondary tenants or failed readThread", async () => {
    // 1) Disabled registration A holds a binding for thread T on the same origin as enabled B.
    const hBound = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-disabled-bound",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://T3.EXAMPLE.TEST/mcp",
          enabled: false,
        },
        {
          id: "srv-enabled",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
      ],
      bindings: [{ serverId: "srv-disabled-bound", t3ThreadId: "demo-bound-disabled" }],
    });
    const now = new Date("2026-12-30T10:10:00.000Z");
    const boundRes = await handleExternalT3PushObservation(
      hBound,
      { serverIds: ["srv-enabled"] },
      "demo-bound-disabled",
      completedObs("bound-disabled"),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(boundRes).toEqual({ enqueued: 0, skippedBound: 1 });
    expect(hBound.readThread).not.toHaveBeenCalled();

    // 2) Secondary tenant disabled their registration on the same origin -> still fails closed.
    const hDisabledTenant = makeHarness({
      bots: [{ id: "bot-a", spaceId: "space-a", userId: "user-a", name: "Chief" }],
      servers: [
        {
          id: "srv-a",
          spaceId: "space-a",
          userId: "user-a",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
        {
          id: "srv-b-disabled",
          spaceId: "space-b",
          userId: "user-b",
          endpoint: "https://T3.EXAMPLE.TEST/mcp",
          enabled: false,
        },
      ],
    });
    const tenantRes = await handleExternalT3PushObservation(
      hDisabledTenant,
      { serverIds: ["srv-a"] },
      "demo-other-tenant",
      completedObs("other"),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(tenantRes).toEqual({ enqueued: 0, skippedBound: 0 });
    expect(hDisabledTenant.readThread).not.toHaveBeenCalled();

    // 3) Single registered tenant cannot authorize readThread for an absent user's thread -> fails closed.
    const hUnauthorized = makeHarness({
      bots: [{ id: "bot-a", spaceId: "space-a", userId: "user-a", name: "Chief" }],
      servers: [
        {
          id: "srv-a",
          spaceId: "space-a",
          userId: "user-a",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
      ],
    });
    hUnauthorized.readThread.mockResolvedValueOnce({
      ok: false as const,
      reason: "Thread not found for this account",
    } as never);
    const unauthRes = await handleExternalT3PushObservation(
      hUnauthorized,
      { serverIds: ["srv-a"] },
      "demo-foreign-thread",
      completedObs("foreign", { latestMessage: { role: "assistant", text: "PRIVATE-CONTENT" } }),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(unauthRes).toEqual({ enqueued: 0, skippedBound: 0 });
    expect(hUnauthorized.signals).toHaveLength(0);
  });

  it("only clears a pushed wait after a matching unblocked owner read", async () => {
    const h = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
      ],
    });
    const now = new Date("2026-12-30T10:10:00Z");
    const push = (status: string, seconds: number) =>
      handleExternalT3PushObservation(
        h,
        { serverIds: ["srv-1"] },
        "pending",
        completedObs("p", { source: "push", status, activeRunId: "r", latestRunId: "r" }),
        {
          trustedOrigin: "https://t3.example.test",
          isSnapshot: false,
          updatedAt: new Date(+now + seconds * 1000),
          processReadyCutoff: new Date(+now - 10000),
          now: new Date(+now + seconds * 1000),
        },
      );
    await push("running", 0);
    expect(h.readThread).not.toHaveBeenCalled();
    const read = (threadId: string, count?: number, request = false) =>
      h.readThread.mockResolvedValueOnce({
        ok: true,
        data: {
          thread: {
            threadId,
            status: count ? "waiting_input" : "running",
            latestRunId: "r",
            activeRunId: "r",
            pendingRequestCount: count,
            ...(request ? { pendingRuntimeRequest: { id: "ask", blocking: true } } : {}),
          },
          items: [],
        },
      });
    read("pending", 1);
    await push("waiting_input", 1);
    read("other", 0);
    await push("running", 2);
    read("pending");
    await push("running", 3);
    read("pending", 0, true);
    await push("running", 4);
    expect(h.signals[0]?.metadata).not.toHaveProperty("resumed");
    read("pending", 0);
    await push("running", 5);
    expect(h.signals[0]?.metadata).toMatchObject({ resumed: true });
    await push("running", 6);
    expect(h.readThread).toHaveBeenCalledTimes(5);
    expect(h.signals).toHaveLength(1);
  });

  it("retains distinct pending-request dedupe keys across multiple approval requests in one run", async () => {
    const h = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
      ],
    });
    h.readThread.mockImplementation(async (binding) => ({
      ok: true as const,
      data: {
        thread: {
          threadId: binding.t3ThreadId,
          title: "Needs approval twice",
          status: "waiting_input",
          latestRunId: "run-same",
          activeRunId: "run-same",
          pendingRequestCount: 1,
        },
        items: [],
      },
    }));
    const now = new Date("2026-12-30T10:10:00.000Z");
    const first = await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-1"] },
      "demo-pending-twice",
      completedObs("p1", {
        status: "waiting_input",
        latestRunId: "run-same",
        activeRunId: "run-same",
        pending: { id: "req-1", kind: "approval", blocking: true, userOnly: false },
      }),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    const second = await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-1"] },
      "demo-pending-twice",
      completedObs("p2", {
        status: "waiting_input",
        latestRunId: "run-same",
        activeRunId: "run-same",
        pending: { id: "req-2", kind: "approval", blocking: true, userOnly: false },
      }),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: now,
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now,
      },
    );
    expect(first.enqueued).toBe(1);
    expect(second.enqueued).toBe(1);
    expect(h.signals.map((sig) => sig.dedupeKey)).toEqual([
      "t3:external:srv-1:demo-pending-twice:run-same:pending:req-1",
      "t3:external:srv-1:demo-pending-twice:run-same:pending:req-2",
    ]);
  });

  it("drops stale t3:external signals at drain time if the thread became bound in the meantime", async () => {
    const h = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
        },
      ],
    });
    const now = new Date("2026-12-30T10:10:00.000Z");

    for (const threadId of ["demo-taken-over", "demo-still-external"]) {
      await handleExternalT3PushObservation(
        h,
        { serverIds: ["srv-1"] },
        threadId,
        completedObs(threadId, { title: `Thread ${threadId}` }),
        {
          trustedOrigin: "https://t3.example.test",
          isSnapshot: false,
          updatedAt: now,
          processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
          now,
        },
      );
    }
    expect(h.signals).toHaveLength(2);

    // Before the 60s debounce drains, Chief takes over `demo-taken-over` (creating a binding).
    h.bindings.push({ serverId: "srv-1", t3ThreadId: "demo-taken-over", watching: true });

    const mixedDrain = await processSignalPoolDrain(
      { prisma: h.prisma, jobs: h.jobs },
      { botId: "bot-chief", spaceId: "space-1", userId: "user-1" },
      { now: new Date("2026-12-30T10:11:00.000Z") },
    );
    expect(mixedDrain.action).toBe("enqueued");
    if (mixedDrain.action === "enqueued") {
      expect(mixedDrain.count).toBe(1);
    }
    expect(h.runs).toHaveLength(1);
    expect(h.signals.every((sig) => sig.status === "processed")).toBe(true);

    // If ALL pending signals in a batch became bound before drain, skip waking Chief completely.
    await handleExternalT3PushObservation(
      h,
      { serverIds: ["srv-1"] },
      "demo-all-bound",
      completedObs("demo-all-bound", { title: "Taken over before drain" }),
      {
        trustedOrigin: "https://t3.example.test",
        isSnapshot: false,
        updatedAt: new Date("2026-12-30T10:12:00.000Z"),
        processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
        now: new Date("2026-12-30T10:12:00.000Z"),
      },
    );
    h.bindings.push({ serverId: "srv-1", t3ThreadId: "demo-all-bound", watching: true });

    const droppedDrain = await processSignalPoolDrain(
      { prisma: h.prisma, jobs: h.jobs },
      { botId: "bot-chief", spaceId: "space-1", userId: "user-1" },
      { now: new Date("2026-12-30T10:13:00.000Z") },
    );
    expect(droppedDrain).toEqual({ action: "dropped", count: 1, hasMore: false });
    expect(h.runs).toHaveLength(1);
    expect(h.signals.every((sig) => sig.status === "processed")).toBe(true);
  });

  it("never splices a newer run's reply/failure onto an earlier completed run during Cloud T3 scan enrichment", async () => {
    const runningIdentity = cloudIdentity("bot-chief", "comp-run").id;
    const h = makeHarness({
      bots: [
        {
          id: "bot-chief",
          spaceId: "space-1",
          userId: "user-1",
          name: "Chief",
          computer: {
            id: "comp-run",
            kind: "docker",
            scope: "dedicated",
            homeKey: "bot-chief",
            userId: "user-1",
            spaceId: "space-1",
            controlHolder: "none",
            stopRequestedAt: null,
            state: "running",
            providerRef: "ctr-run",
          },
        },
      ],
      servers: [
        {
          id: runningIdentity,
          spaceId: "space-1",
          userId: "user-1",
          endpoint: cloudEndpoint,
          transport: "streamable_http",
          enabled: true,
        },
      ],
    });

    const connector = {
      execute: vi.fn(async function* (call: { route?: { toolName?: string } }) {
        if (call.route?.toolName === "t3_thread_list") {
          yield {
            type: "result" as const,
            data: {
              threads: [
                {
                  threadId: "t-race-1",
                  title: "Fix login issue",
                  status: "completed",
                  latestRunId: "runA",
                  activeRunId: null,
                  updatedAt: "2026-12-30T10:05:01.000Z",
                },
                {
                  threadId: "t-race-2",
                  title: "Active follow-up race",
                  status: "completed",
                  latestRunId: "runC",
                  activeRunId: null,
                  updatedAt: "2026-12-30T10:05:01.000Z",
                },
              ],
            },
          };
          return;
        }
        // Between t3_thread_list and t3_thread_read, user started a follow-up run on the same thread.
        const args = (call as { args?: { threadId?: string } }).args;
        if (args?.threadId === "t-race-1") {
          yield {
            type: "result" as const,
            data: {
              thread: {
                threadId: "t-race-1",
                title: "Fix login issue",
                status: "failed",
                latestRunId: "runB",
                activeRunId: null,
              },
              items: [
                {
                  position: 2,
                  type: "assistant_message",
                  status: "completed",
                  createdBy: "agent",
                  text: "Run B failed on payment tests",
                },
              ],
            },
          };
          return;
        }
        yield {
          type: "result" as const,
          data: {
            thread: {
              threadId: "t-race-2",
              title: "Active follow-up race",
              status: "completed",
              latestRunId: "runC",
              activeRunId: "runD",
            },
            items: [
              {
                position: 2,
                type: "assistant_message",
                status: "completed",
                createdBy: "agent",
                text: "Run D partial output while running",
              },
            ],
          },
        };
      }),
    };
    const sandbox = {
      supportsCloudT3: vi.fn(async () => true),
    } as unknown as SandboxProvider;

    const outcome = await scanCloudT3ExternalSessions({
      prisma: h.prisma,
      jobs: h.jobs,
      connector,
      sandbox,
      mode: "full-access",
      processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
      now: new Date("2026-12-30T10:05:04.000Z"),
    });
    expect(outcome).toEqual({ scannedComputers: 1, enqueued: 2, deduplicated: 0 });
    expect(h.signals[0]?.summary).toBe("[external] Fix login issue (completed)");
    expect(h.signals[0]?.summary).not.toContain("Run B failed");
    expect(h.signals[1]?.summary).toBe("[external] Active follow-up race (completed)");
    expect(h.signals[1]?.summary).not.toContain("Run D partial");

    expect(
      canEnrichExternalObservation(
        { status: "completed", latestRunId: "runA", activeRunId: null, pending: null },
        {
          status: "completed",
          latestRunId: "runA",
          activeRunId: null,
          pending: null,
          latestMessage: { role: "assistant", text: "Login tests passed." },
        },
      ),
    ).toBe(true);
    expect(
      canEnrichExternalObservation(
        { status: "completed", latestRunId: "runA", activeRunId: null, pending: null },
        {
          status: "completed",
          latestRunId: "runB",
          activeRunId: null,
          pending: null,
          latestMessage: { role: "assistant", text: "Run B finished." },
        },
      ),
    ).toBe(false);
  });

  it("marks transient readThread failures retryable while keeping explicit authorization denials non-retryable", async () => {
    const h = makeHarness({
      bots: [{ id: "bot-chief", spaceId: "space-1", userId: "user-1", name: "Chief" }],
      servers: [
        {
          id: "srv-1",
          spaceId: "space-1",
          userId: "user-1",
          endpoint: "https://t3.example.test/mcp",
          enabled: true,
        },
      ],
    });
    const baseOpts = {
      trustedOrigin: "https://t3.example.test",
      isSnapshot: false,
      updatedAt: new Date("2026-12-30T10:30:01.000Z"),
      processReadyCutoff: new Date("2026-12-30T10:00:00.000Z"),
      now: new Date("2026-12-30T10:30:02.000Z"),
    };

    const timeoutRes = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => ({ ok: false as const, reason: "Request timed out" })),
      },
      { serverIds: ["srv-1"] },
      "demo-timeout",
      completedObs("demo-timeout"),
      baseOpts,
    );
    expect(timeoutRes).toEqual({ enqueued: 0, skippedBound: 0, retryableReadFailure: true });
    expect(h.signals).toHaveLength(0);

    const unavailable503Res = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => ({
          ok: false as const,
          reason: "HTTP 503 Service Unavailable",
        })),
      },
      { serverIds: ["srv-1"] },
      "demo-503",
      completedObs("demo-503"),
      baseOpts,
    );
    expect(unavailable503Res).toEqual({ enqueued: 0, skippedBound: 0, retryableReadFailure: true });
    expect(h.signals).toHaveLength(0);

    const computerUnavailableRes = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => ({
          ok: false as const,
          reason: "The dedicated T3 computer is unavailable.",
        })),
      },
      { serverIds: ["srv-1"] },
      "demo-computer-unavailable",
      completedObs("demo-computer-unavailable"),
      baseOpts,
    );
    expect(computerUnavailableRes).toEqual({ enqueued: 0, skippedBound: 0 });

    const thrownRes = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => {
          throw new Error("ETIMEDOUT");
        }),
      },
      { serverIds: ["srv-1"] },
      "demo-thrown",
      completedObs("demo-thrown"),
      baseOpts,
    );
    expect(thrownRes).toEqual({ enqueued: 0, skippedBound: 0, retryableReadFailure: true });
    expect(h.signals).toHaveLength(0);

    const deniedRes = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => ({
          ok: false as const,
          blockedByRule: true as const,
          reason: "Blocked by action rule",
        })),
      },
      { serverIds: ["srv-1"] },
      "demo-denied",
      completedObs("demo-denied"),
      baseOpts,
    );
    expect(deniedRes).toEqual({ enqueued: 0, skippedBound: 0 });

    const forbiddenRes = await handleExternalT3PushObservation(
      {
        ...h,
        readThread: vi.fn(async () => ({ ok: false as const, reason: "403 Forbidden" })),
      },
      { serverIds: ["srv-1"] },
      "demo-forbidden",
      completedObs("demo-forbidden"),
      baseOpts,
    );
    expect(forbiddenRes).toEqual({ enqueued: 0, skippedBound: 0 });
  });
});
