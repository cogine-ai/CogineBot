import { describe, expect, it, vi } from "vitest";
import {
  BILLING_BREAKER_WINDOW_MS,
  BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN,
  BOT_MESSAGE_SPACE_DAILY_UNATTENDED_BUDGET,
  BOT_MESSAGE_SPACE_DAILY_UNATTENDED_WINDOW_MS,
  BOT_MESSAGE_SPACE_ROLLING_LIMIT,
  BOT_MESSAGE_SPACE_ROLLING_WINDOW_MS,
  BOT_MESSAGE_SPACE_UNATTENDED_BUDGET,
  BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS,
  checkBotMessageGuardrails,
  formatBillingPauseNotice,
  HUMAN_BOT_MESSAGE_TRIGGERS,
  hasRecentSpaceBillingExhaustion,
  isBillingExhaustedError,
} from "./bot-message-guardrails.js";

describe("isBillingExhaustedError", () => {
  it("detects DeepSeek, OpenAI, Anthropic, and generic 402 credit depletion errors", () => {
    expect(
      isBillingExhaustedError(
        '402: {"message":"Insufficient Balance (request_id: 2b34912f)","type":"insufficient_balance_error","param":null,"code":"insufficient_balance_error"}',
      ),
    ).toBe(true);
    expect(
      isBillingExhaustedError("429: insufficient_quota: You exceeded your current quota"),
    ).toBe(true);
    expect(isBillingExhaustedError("Your credit balance is too low to access this API")).toBe(true);
    expect(isBillingExhaustedError("402 Payment Required")).toBe(true);
    expect(
      isBillingExhaustedError(
        'opencode-go API error (429): {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 4d 5h). To keep going now, turn on Use balance at https://opencode.ai/workspace/example/go"}',
      ),
    ).toBe(true);
  });

  it("does not trip on transient errors or unrelated numbers", () => {
    expect(isBillingExhaustedError(null)).toBe(false);
    expect(isBillingExhaustedError("429: rate_limit_error: slow down")).toBe(false);
    expect(
      isBillingExhaustedError(
        'opencode-go API error (429): {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (5-hour, resets in 1h 20m)."}',
      ),
    ).toBe(false);
    expect(
      isBillingExhaustedError("Transaction API error: Unable to start a transaction in time"),
    ).toBe(false);
    expect(isBillingExhaustedError("503 Service Unavailable on port 4020")).toBe(false);
  });
});

describe("hasRecentSpaceBillingExhaustion", () => {
  const now = new Date("2026-12-22T00:00:00.000Z");

  it("trips when a billing failure occurred within the breaker window without recovery", async () => {
    const failedAt = new Date(now.getTime() - 60_000);
    const db = {
      run: {
        findMany: vi.fn().mockResolvedValue([
          {
            error: '402: {"message":"Insufficient Balance","code":"insufficient_balance_error"}',
            updatedAt: failedAt,
          },
        ]),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    await expect(hasRecentSpaceBillingExhaustion(db as never, "space-1", now)).resolves.toBe(true);
    expect(db.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "space-1",
          status: "completed",
          updatedAt: { gt: failedAt },
        },
      }),
    );
  });

  it("resets automatically once any run in the Space completes after the billing failure", async () => {
    const failedAt = new Date(now.getTime() - 120_000);
    const db = {
      run: {
        findMany: vi.fn().mockResolvedValue([
          {
            error: '402: {"message":"Insufficient Balance"}',
            updatedAt: failedAt,
          },
        ]),
        findFirst: vi.fn().mockResolvedValue({ id: "run-recovered" }),
      },
    };
    await expect(hasRecentSpaceBillingExhaustion(db as never, "space-1", now)).resolves.toBe(false);
  });

  it("clears when an active caller run started after the billing failure", async () => {
    const failedAt = new Date(now.getTime() - 120_000);
    const callerStartedAt = new Date(now.getTime() - 30_000);
    const db = {
      run: {
        findMany: vi.fn().mockResolvedValue([
          {
            error: '402: {"message":"Insufficient Balance"}',
            updatedAt: failedAt,
          },
        ]),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    await expect(
      hasRecentSpaceBillingExhaustion(db as never, "space-1", now, {
        activeCallerStartedAt: callerStartedAt,
      }),
    ).resolves.toBe(false);
    expect(db.run.findFirst).not.toHaveBeenCalled();

    // A caller that started BEFORE the failure does not bypass the breaker.
    await expect(
      hasRecentSpaceBillingExhaustion(db as never, "space-1", now, {
        activeCallerStartedAt: new Date(failedAt.getTime() - 10_000),
      }),
    ).resolves.toBe(true);
  });

  it("ignores non-billing failures inside the window", async () => {
    const db = {
      run: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { error: "503 Service Unavailable", updatedAt: new Date(now.getTime() - 10_000) },
          ]),
        findFirst: vi.fn(),
      },
    };
    await expect(hasRecentSpaceBillingExhaustion(db as never, "space-1", now)).resolves.toBe(false);
    expect(db.run.findFirst).not.toHaveBeenCalled();
  });
});

describe("checkBotMessageGuardrails", () => {
  const now = new Date("2026-12-22T00:00:00.000Z");

  function mockTx(options: {
    recentFailures?: Array<{ error: string | null; updatedAt: Date }>;
    recoveryRun?: { id: string } | null;
    sentInRun?: number;
    latestUserRunAt?: Date | null;
    rollingCount?: number;
    unattendedCount?: number;
    dailyUnattendedCount?: number;
  }) {
    const rollingWindowStart = now.getTime() - BOT_MESSAGE_SPACE_ROLLING_WINDOW_MS;
    const dailyWindowFloor = now.getTime() - BOT_MESSAGE_SPACE_DAILY_UNATTENDED_WINDOW_MS;
    const findFirst = vi
      .fn()
      .mockImplementation(
        async (args: {
          where?: { status?: string; trigger?: string | { in?: string[] }; OR?: unknown[] };
        }) => {
          if (args.where?.status === "completed") return options.recoveryRun ?? null;
          if (args.where?.OR || args.where?.trigger) {
            return options.latestUserRunAt ? { createdAt: options.latestUserRunAt } : null;
          }
          return null;
        },
      );
    const count = vi
      .fn()
      .mockImplementation(async (args: { where?: { createdAt?: { gte?: Date } } }) => {
        const gteMs = args.where?.createdAt?.gte?.getTime();
        if (gteMs === rollingWindowStart) {
          return options.rollingCount ?? 0;
        }
        if (
          gteMs !== undefined &&
          (gteMs === dailyWindowFloor ||
            (options.latestUserRunAt &&
              gteMs === options.latestUserRunAt.getTime() &&
              gteMs < now.getTime() - BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS))
        ) {
          return options.dailyUnattendedCount ?? options.unattendedCount ?? 0;
        }
        return options.unattendedCount ?? options.rollingCount ?? 0;
      });
    return {
      run: {
        findMany: vi.fn().mockResolvedValue(options.recentFailures ?? []),
        findFirst,
        count,
      },
      message: {
        count: vi.fn().mockResolvedValue(options.sentInRun ?? 0),
      },
    };
  }

  it("blocks even terminal peer returns when the Space billing circuit breaker is tripped", async () => {
    const tx = mockTx({
      recentFailures: [
        {
          error: '402: {"message":"Insufficient Balance","code":"insufficient_balance_error"}',
          updatedAt: new Date(now.getTime() - BILLING_BREAKER_WINDOW_MS + 1_000),
        },
      ],
    });
    const result = await checkBotMessageGuardrails(tx as never, {
      spaceId: "space-1",
      threadId: "thread-1",
      runId: "run-1",
      trigger: "bot_message",
      returnsToSender: true,
      now,
    });
    expect(result).toMatchObject({ allowed: false, reason: "billing_exhausted" });
  });

  it("caps autonomous fan-out at BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN while allowing user-triggered fan-out", async () => {
    const base = {
      spaceId: "space-1",
      threadId: "thread-1",
      runId: "run-1",
      returnsToSender: false,
      now,
    };

    const allowedAuto = await checkBotMessageGuardrails(
      mockTx({ sentInRun: BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN - 1 }) as never,
      { ...base, trigger: "bot_message" },
    );
    expect(allowedAuto).toEqual({ allowed: true });

    const blockedAuto = await checkBotMessageGuardrails(
      mockTx({ sentInRun: BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN }) as never,
      { ...base, trigger: "bot_message" },
    );
    expect(blockedAuto).toMatchObject({ allowed: false, reason: "autonomous_fanout" });

    const blockedHolding = await checkBotMessageGuardrails(
      mockTx({ sentInRun: BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN }) as never,
      { ...base, trigger: "holding" },
    );
    expect(blockedHolding).toMatchObject({ allowed: false, reason: "autonomous_fanout" });

    // Human-triggered turn may fan out to >2 teammates.
    const allowedUser = await checkBotMessageGuardrails(
      mockTx({ sentInRun: BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN + 2 }) as never,
      { ...base, trigger: "user" },
    );
    expect(allowedUser).toEqual({ allowed: true });

    // Terminal return to requester bypasses fanout cap when billing is healthy.
    const allowedReturn = await checkBotMessageGuardrails(
      mockTx({ sentInRun: BOT_MESSAGE_MAX_PER_AUTONOMOUS_RUN + 5 }) as never,
      { ...base, trigger: "bot_message", returnsToSender: true },
    );
    expect(allowedReturn).toEqual({ allowed: true });
  });

  it("blocks when unattended Space budget is reached and enforces rolling window cap", async () => {
    const latestUserRunAt = new Date(now.getTime() - 5 * 60_000);
    const blockedUnattended = await checkBotMessageGuardrails(
      mockTx({
        latestUserRunAt,
        rollingCount: BOT_MESSAGE_SPACE_UNATTENDED_BUDGET,
        unattendedCount: BOT_MESSAGE_SPACE_UNATTENDED_BUDGET,
      }) as never,
      {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "bot_message",
        returnsToSender: false,
        now,
      },
    );
    expect(blockedUnattended).toMatchObject({ allowed: false, reason: "space_budget" });

    // After a new user message resets unattendedCount, normal collaboration resumes below rolling limit.
    const allowedAfterUser = await checkBotMessageGuardrails(
      mockTx({
        latestUserRunAt,
        rollingCount: BOT_MESSAGE_SPACE_UNATTENDED_BUDGET + 5,
        unattendedCount: 2,
      }) as never,
      {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "bot_message",
        returnsToSender: false,
        now,
      },
    );
    expect(allowedAfterUser).toEqual({ allowed: true });

    // Even with fresh user messages, the rolling 15-minute ceiling protects the DB pool.
    const blockedRolling = await checkBotMessageGuardrails(
      mockTx({
        latestUserRunAt,
        rollingCount: BOT_MESSAGE_SPACE_ROLLING_LIMIT,
        unattendedCount: 1,
      }) as never,
      {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "user",
        returnsToSender: false,
        now,
      },
    );
    expect(blockedRolling).toMatchObject({ allowed: false, reason: "space_budget" });
  });

  it("counts owner web/voice/DM anchors, slides after 60m, clamps skew, and enforces 24h ceiling", async () => {
    // 1. Queries owner web/voice triggers plus direct owner IM ("messaging" without ExternalMessage).
    const recentTx = mockTx({
      latestUserRunAt: new Date(now.getTime() - 10 * 60_000),
      rollingCount: 2,
      unattendedCount: 2,
    });
    await expect(
      checkBotMessageGuardrails(recentTx as never, {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "routine",
        returnsToSender: false,
        now,
      }),
    ).resolves.toEqual({ allowed: true });
    expect(recentTx.run.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          origin: "human",
          OR: [
            { trigger: { in: [...HUMAN_BOT_MESSAGE_TRIGGERS] } },
            { trigger: "messaging", externalMessage: { is: null } },
          ],
        }),
      }),
    );

    // 2. When the last human message was hours ago, the hourly window slides to now - 60m
    //    so 24/7 routines do not permanently deadlock.
    const oldHumanRunAt = new Date(now.getTime() - 5 * 60 * 60_000);
    const slidingTx = mockTx({
      latestUserRunAt: oldHumanRunAt,
      rollingCount: 4,
      unattendedCount: 6,
      dailyUnattendedCount: 40,
    });
    await expect(
      checkBotMessageGuardrails(slidingTx as never, {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "routine",
        returnsToSender: false,
        now,
      }),
    ).resolves.toEqual({ allowed: true });
    const expectedWindowFloor = new Date(now.getTime() - BOT_MESSAGE_SPACE_UNATTENDED_WINDOW_MS);
    expect(slidingTx.run.count).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gte: expectedWindowFloor },
        }),
      }),
    );

    // 3. A runaway burst inside the 60-minute sliding window is still blocked.
    const blockedSliding = await checkBotMessageGuardrails(
      mockTx({
        latestUserRunAt: oldHumanRunAt,
        rollingCount: 10,
        unattendedCount: BOT_MESSAGE_SPACE_UNATTENDED_BUDGET,
      }) as never,
      {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "routine",
        returnsToSender: false,
        now,
      },
    );
    expect(blockedSliding).toMatchObject({
      allowed: false,
      reason: "space_budget",
      error: expect.stringContaining("in the last 60 minutes"),
    });

    // 4. A multi-hour unattended runaway loop is capped by the 24-hour ceiling.
    const blockedDaily = await checkBotMessageGuardrails(
      mockTx({
        latestUserRunAt: oldHumanRunAt,
        rollingCount: 2,
        unattendedCount: 5,
        dailyUnattendedCount: BOT_MESSAGE_SPACE_DAILY_UNATTENDED_BUDGET,
      }) as never,
      {
        spaceId: "space-1",
        threadId: "thread-1",
        runId: "run-1",
        trigger: "routine",
        returnsToSender: false,
        now,
      },
    );
    expect(blockedDaily).toMatchObject({
      allowed: false,
      reason: "space_budget",
      error: expect.stringContaining("24-hour unattended"),
    });

    // 5. Future latestHumanRun timestamps (clock skew) are clamped to `now`.
    const skewedTx = mockTx({
      latestUserRunAt: new Date(now.getTime() + 5 * 60_000),
      rollingCount: 0,
      unattendedCount: 0,
    });
    await checkBotMessageGuardrails(skewedTx as never, {
      spaceId: "space-1",
      threadId: "thread-1",
      runId: "run-1",
      trigger: "routine",
      returnsToSender: false,
      now,
    });
    expect(skewedTx.run.count).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { gte: now },
        }),
      }),
    );
  });
});

describe("formatBillingPauseNotice", () => {
  it("formats a clear billing pause notice containing the dedupe marker", () => {
    expect(formatBillingPauseNotice("TaskForge M4")).toContain("TaskForge M4");
    expect(formatBillingPauseNotice("TaskForge M4")).toContain("insufficient balance");
    expect(formatBillingPauseNotice("")).toContain("an item on my list");
  });
});
