import { ONCE_ROUTINE_CRON } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { compileRunContext } from "./executor/context-compiler.js";
import {
  cancelScheduleFromTool,
  compactScheduleInput,
  createScheduleFromTool,
  filterBuiltinToolsForRun,
  filterBuiltinToolsForThread,
  formatActiveSchedulesContext,
  isOneShotRoutineCron,
  listSchedulesFromTool,
  loadActiveSchedulesContext,
  resolveScheduleTiming,
  SCHEDULE_TOOL_NAMES,
} from "./schedule-tools.js";

describe("resolveScheduleTiming", () => {
  it("rejects repeating intervals under one minute", () => {
    expect(resolveScheduleTiming({ every: 2, unit: "seconds" })).toEqual({
      ok: false,
      error: "minimum interval is 1 minute",
    });
  });

  it("accepts every 1 minute", () => {
    const started = new Date("2026-11-07T04:30:59.999Z");
    const nextMinute = new Date("2026-11-07T04:31:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: started });
    try {
      const result = resolveScheduleTiming({ every: 1, unit: "minutes" });
      vi.setSystemTime(nextMinute);
      expect(result).toEqual({
        ok: true,
        cron: "*/1 * * * *",
        oneShot: false,
        nextRunAt: nextMinute,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts cron every minute", () => {
    const result = resolveScheduleTiming({ cron: "*/1 * * * *" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe("*/1 * * * *");
    expect(result.oneShot).toBe(false);
  });

  it("creates one-shot schedules with @once cron", () => {
    const result = resolveScheduleTiming({ delayMinutes: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe(ONCE_ROUTINE_CRON);
    expect(result.oneShot).toBe(true);
    expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  it("allows sub-minute one-shot delays via delaySeconds", () => {
    const result = resolveScheduleTiming({ delaySeconds: 30 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cron).toBe(ONCE_ROUTINE_CRON);
    expect(result.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    expect(result.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now() + 31_000);
  });

  it("rejects one-shot schedules in the past", () => {
    expect(resolveScheduleTiming({ runAt: new Date(Date.now() - 60_000).toISOString() })).toEqual({
      ok: false,
      error: "One-shot schedules must run in the future.",
    });
  });

  it("rejects fractional repeat intervals", () => {
    expect(resolveScheduleTiming({ every: 1.5, unit: "minutes" })).toEqual({
      ok: false,
      error: "every must be a positive whole number.",
    });
  });

  it("rejects malformed cron expressions", () => {
    expect(resolveScheduleTiming({ cron: "*/5 *" })).toEqual({
      ok: false,
      error: "cron must be a 5-field cron expression.",
    });
    expect(resolveScheduleTiming({ cron: "foo * * * *" })).toEqual({
      ok: false,
      error: "cron must be a valid 5-field cron expression.",
    });
  });

  it("rejects mixing repeat and one-shot fields", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", delayMinutes: 5 })).toEqual({
      ok: false,
      error: "Provide either a repeating schedule or a one-shot time, not both.",
    });
  });

  it("rejects two repeating timing methods", () => {
    expect(resolveScheduleTiming({ cron: "0 9 * * *", every: 1, unit: "hours" })).toEqual({
      ok: false,
      error: "Provide exactly one timing method: cron, or every and unit, not both.",
    });
  });

  it("ignores null and empty optional fields from model serializers", () => {
    const repeating = resolveScheduleTiming({
      cron: "0 9 * * *",
      every: null,
      unit: "",
      delayMinutes: null,
      runAt: "",
    });
    expect(repeating.ok).toBe(true);
    if (!repeating.ok) return;
    expect(repeating.oneShot).toBe(false);

    const oneShot = resolveScheduleTiming({
      cron: null,
      every: null,
      unit: "",
      delayMinutes: 10,
      delaySeconds: null,
    });
    expect(oneShot.ok).toBe(true);
    if (!oneShot.ok) return;
    expect(oneShot.oneShot).toBe(true);
  });

  it("keeps zero values for normal validation instead of treating them as absent", () => {
    expect(resolveScheduleTiming({ every: 0, unit: "minutes" })).toEqual({
      ok: false,
      error: "every must be a positive whole number.",
    });
    expect(compactScheduleInput({ every: 0, unit: "minutes", cron: null, runAt: "" })).toEqual({
      every: 0,
      unit: "minutes",
    });
  });
});

describe("filterBuiltinToolsForThread", () => {
  const tools = [
    { name: "handoff_to_bot" },
    { name: "message_bot" },
    { name: "schedule_create" },
    { name: "schedule_list" },
    { name: "schedule_cancel" },
    { name: "remember" },
  ];

  it("keeps handoff and schedule tools in groups", () => {
    expect(filterBuiltinToolsForThread(tools, "group-1").map((tool) => tool.name)).toEqual([
      "handoff_to_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
    expect(filterBuiltinToolsForThread(tools, null).map((tool) => tool.name)).toEqual([
      "message_bot",
      "schedule_create",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
  });

  it("hides schedule creation from routine runs without removing schedule management", () => {
    expect(filterBuiltinToolsForRun(tools, "routine").map((tool) => tool.name)).toEqual([
      "handoff_to_bot",
      "message_bot",
      "schedule_list",
      "schedule_cancel",
      "remember",
    ]);
    expect(filterBuiltinToolsForRun(tools, "user").map((tool) => tool.name)).toContain(
      "schedule_create",
    );
  });

  it("keeps schedule creation for a routine run that is allowed to set the next check", () => {
    const names = filterBuiltinToolsForRun(tools, "routine", { allowSchedulePrompts: true }).map(
      (tool) => tool.name,
    );
    expect(names).toEqual(expect.arrayContaining(["schedule_create", "schedule_cancel"]));
    expect(
      filterBuiltinToolsForRun(tools, "routine", { allowSchedulePrompts: false }).map(
        (tool) => tool.name,
      ),
    ).not.toContain("schedule_create");
  });

  it("composes thread then run filters without dropping group schedule tools", () => {
    const groupTools = filterBuiltinToolsForRun(
      filterBuiltinToolsForThread(tools, "group-1"),
      "routine",
    ).map((tool) => tool.name);
    expect(groupTools).toEqual(["handoff_to_bot", "schedule_list", "schedule_cancel", "remember"]);
    expect(
      filterBuiltinToolsForRun(filterBuiltinToolsForThread(tools, "group-1"), "user").map(
        (tool) => tool.name,
      ),
    ).toContain("schedule_create");
  });

  it("covers every schedule tool name", () => {
    for (const name of SCHEDULE_TOOL_NAMES) {
      expect(filterBuiltinToolsForThread([{ name }, { name: "remember" }], "group-1")).toEqual([
        { name },
        { name: "remember" },
      ]);
    }
  });
});

describe("isOneShotRoutineCron", () => {
  it("detects the one-shot sentinel", () => {
    expect(isOneShotRoutineCron(ONCE_ROUTINE_CRON)).toBe(true);
    expect(isOneShotRoutineCron("0 9 * * *")).toBe(false);
  });
});

describe("schedule tool persistence", () => {
  it.each(["published", "lost enqueue receipt", "lost change signal", "burst of write conflicts"])(
    "returns the durable schedule after a %s",
    async (failure) => {
      const append = vi.fn(async () => {
        if (failure === "lost change signal") throw new Error(failure);
      });
      const enqueue = vi.fn(async () => {
        if (failure === "lost enqueue receipt") throw new Error(failure);
      });
      const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: "routine-1",
        ...args.data,
      }));
      const db = { routine: { create, findMany: vi.fn(async () => []), count: async () => 0 } };
      const transaction = vi.fn(async (work: (tx: typeof db) => unknown) => work(db));
      if (failure === "burst of write conflicts") {
        // Five other schedules can commit before the sixth writer gets a fresh snapshot.
        const conflict = Object.assign(new Error("write conflict"), { code: "P2034" });
        for (let i = 0; i < 5; i++) transaction.mockRejectedValueOnce(conflict);
      }
      const deps = {
        prisma: { ...db, $transaction: transaction },
        events: { append },
        jobs: { enqueue, cancel: vi.fn(async () => undefined) },
      } as unknown as Parameters<typeof createScheduleFromTool>[0];
      const result = await createScheduleFromTool(deps, {
        spaceId: "ws-1",
        botId: "bot-1",
        userId: "user-1",
        threadId: "thread-1",
        name: "Morning joke",
        prompt: "Tell a joke",
        schedule: { every: 1, unit: "minutes" },
      });
      expect(result).toMatchObject({ ok: true, routineId: "routine-1", cron: "*/1 * * * *" });
      expect(create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({
          spaceId: "ws-1",
          userId: "user-1",
          threadId: "thread-1",
          crons: ["*/1 * * * *"],
          active: true,
        }),
      });
      expect(append).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "routine.created", payload: { name: "Morning joke" } }),
      );
      expect(enqueue).toHaveBeenCalledOnce();
    },
  );

  it("scopes group list and cancel to the current thread without narrowing DMs", async () => {
    const findMany = vi.fn(async () => []);
    const findFirst = vi.fn(async () => null);
    const deps = {
      prisma: {
        routine: { findMany, findFirst, delete: vi.fn(async () => undefined) },
      },
      events: { append: vi.fn(async () => undefined) },
      jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof cancelScheduleFromTool>[0];

    await listSchedulesFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "group-thread-1",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "ws-1",
          botId: "bot-1",
          userId: "user-1",
          threadId: "group-thread-1",
        },
      }),
    );

    const cancelled = await cancelScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      threadId: "group-thread-1",
      routineId: "routine-1",
    });
    expect(cancelled).toEqual({ error: "Schedule not found." });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "ws-1",
          botId: "bot-1",
          userId: "user-1",
          threadId: "group-thread-1",
          id: "routine-1",
        },
      }),
    );

    findMany.mockClear();
    await listSchedulesFromTool(deps, { spaceId: "ws-1", botId: "bot-1", userId: "user-1" });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws-1", botId: "bot-1", userId: "user-1" },
      }),
    );

    findFirst.mockClear();
    await cancelScheduleFromTool(deps, {
      spaceId: "ws-1",
      botId: "bot-1",
      userId: "user-1",
      routineId: "routine-1",
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws-1", botId: "bot-1", userId: "user-1", id: "routine-1" },
      }),
    );
  });
});

it("keeps broad inventory but identifies plans editable in the Bot's direct conversation", async () => {
  const rows = [
    { id: "direct", threadId: "dm", groupScoped: false },
    { id: "settings", threadId: null, groupScoped: false },
    { id: "group", threadId: "other", groupScoped: true },
    { id: "old-group", threadId: null, groupScoped: true },
  ].map((row) => ({ ...row, name: row.id, prompt: "Fixture", crons: ["0 9 * * *"], active: true }));
  const prisma = {
    routine: { findMany: vi.fn(async () => rows) },
    $queryRaw: vi.fn(async () => rows.map(({ id }) => ({ ownedRoutineId: id, id: null }))),
  } as unknown as Parameters<typeof listSchedulesFromTool>[0]["prisma"];
  const result = await listSchedulesFromTool(
    { prisma },
    {
      spaceId: "space-1",
      botId: "bot-1",
      userId: "user-1",
      currentThreadId: "dm",
      directThread: true,
    },
  );
  expect(result.routines.map((row) => [row.routineId, row.editableInConversation])).toEqual([
    ["direct", true],
    ["settings", true],
    ["group", false],
    ["old-group", false],
  ]);
});

it("lists many AI schedules with one Native batch read", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `routine-${index}`,
    name: "Synthetic",
    prompt: "Synthetic prompt",
    crons: ["0 9 * * *"],
    active: true,
    nextRunAt: null,
  }));
  const findMany = vi.fn(async () => rows);
  const query = vi.fn(async () => rows.map((row) => ({ ownedRoutineId: row.id, id: null })));
  const result = await listSchedulesFromTool(
    { prisma: { routine: { findMany }, $queryRaw: query } } as unknown as Parameters<
      typeof listSchedulesFromTool
    >[0],
    { spaceId: "space", botId: "bot", userId: "owner" },
  );
  expect(findMany).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledOnce();
  expect(result.routines).toHaveLength(20);
  expect(result.routines.every((routine) => routine.nativeTriggers.length === 0)).toBe(true);
});

describe("active schedules volatile context", () => {
  it("formats active schedules compactly, sanitizes names, and caps output at 8 entries", () => {
    expect(formatActiveSchedulesContext([])).toBeUndefined();
    const rows = Array.from({ length: 9 }, (_, index) => ({
      id: `r-${index + 1}`,
      name: index === 0 ? "15m <crypto>\ncheck" : `Schedule ${index + 1}`,
      crons: index === 0 ? ["5,20,35,50 * * * *"] : ["0 * * * *"],
      timezone: "Asia/Shanghai",
      nextRunAt: new Date("2026-12-29T09:35:00.000Z"),
      webhookEnabled: index === 1,
      watchUrl: index === 2 ? "https://example.test/status" : null,
    }));
    const rendered = formatActiveSchedulesContext(rows)!;
    expect(rendered).toContain("Active schedules for this bot");
    expect(rendered).toContain('"15m &lt;crypto&gt; check"');
    expect(rendered).toContain("cron: 5,20,35,50 * * * *");
    expect(rendered).toContain("webhook");
    expect(rendered).toContain("webpage watch");
    expect(rendered).not.toContain("r-9");
    expect(rendered).toContain("...more active schedules exist");

    // Secrets containing angle brackets must be redacted before XML escaping.
    const secret = "tok<secret>123";
    const redacted = formatActiveSchedulesContext(
      [
        {
          id: "r-sec",
          name: `Check ${secret}`,
          crons: ["0 * * * *"],
          timezone: "UTC",
          nextRunAt: null,
        },
      ],
      { redact: (v) => v.replaceAll(secret, "[REDACTED]") },
    )!;
    expect(redacted).not.toContain("secret");
    expect(redacted).toContain("[REDACTED]");
  });

  it("scopes loadActiveSchedulesContext to active routines in the current space/bot/user/group and keeps instructions cache-stable", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "r-live",
        name: "15分钟高频加密模拟盘策略执行与看板刷新",
        crons: ["5,20,35,50 * * * *"],
        timezone: "Asia/Shanghai",
        nextRunAt: new Date("2026-12-29T09:35:00.000Z"),
        webhookEnabled: false,
        watchUrl: null,
      },
    ]);
    const loaded = await loadActiveSchedulesContext(
      { prisma: { routine: { findMany } } } as unknown as Parameters<
        typeof loadActiveSchedulesContext
      >[0],
      { spaceId: "space-1", botId: "bot-1", userId: "user-1", threadId: "group-thread-1" },
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          spaceId: "space-1",
          botId: "bot-1",
          userId: "user-1",
          active: true,
          threadId: "group-thread-1",
        },
        take: 9,
      }),
    );
    expect(loaded).toContain("15分钟高频加密模拟盘策略执行与看板刷新");

    // Verify compileRunContext keeps active schedules strictly inside volatileContext.
    const stable = {
      role: "general" as const,
      botInstructions: "Run the strategy.",
      groupContext: undefined,
      messagingContext: undefined,
      redactedMemoryContext: undefined,
      hasHistoricalContext: false,
      historyRetrievalEnabled: false,
      crossChatHistory: false,
      computerInstruction: "",
      workspaceInstruction: "",
      agentEnvironmentInstruction: undefined,
      pluginLine: undefined,
      agentSkillsLine: undefined,
      taughtSkillsLine: undefined,
    };
    const withoutSchedules = compileRunContext({ stable, volatile: {} });
    const withSchedules = compileRunContext({
      stable,
      volatile: { redactedActiveSchedulesContext: loaded },
    });
    expect(withSchedules.instructions).toBe(withoutSchedules.instructions);
    expect(withSchedules.volatileContext).toContain("15分钟高频加密模拟盘策略执行与看板刷新");
  });
});
