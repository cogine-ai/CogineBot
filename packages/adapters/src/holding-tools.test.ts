import { DisabledBuiltinToolsSchema, disabledBuiltinToolSet } from "@rakazo/contracts";
import {
  toolRequiresApproval,
  toolResultTaintsRun,
  unattendedTriggerToolRequiresApproval,
} from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "./builtin-tools.js";
import {
  addHoldingFromTool,
  formatHoldingCommitment,
  MAX_WAKE_MINUTES,
  parseHoldingNext,
  updateHoldingFromTool,
} from "./holding-tools.js";

describe("holding tools parsing and policy", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");

  it("parses relative afterMinutes and ISO at timers and enforces bounds", () => {
    const rel = parseHoldingNext({ afterMinutes: 15, note: "check build" }, now);
    expect("parsed" in rel).toBe(true);
    if ("parsed" in rel) {
      expect(rel.parsed.hasTimer).toBe(true);
      expect(rel.parsed.nextWakeAt?.toISOString()).toBe("2026-12-06T12:15:00.000Z");
      expect(rel.parsed.cadenceMinutes).toBe(15);
      expect(rel.parsed.note).toBe("check build");
    }

    const abs = parseHoldingNext({ at: "2026-12-06T14:30:00.000Z" }, now);
    expect("parsed" in abs).toBe(true);
    if ("parsed" in abs) {
      expect(abs.parsed.hasTimer).toBe(true);
      expect(abs.parsed.nextWakeAt?.toISOString()).toBe("2026-12-06T14:30:00.000Z");
    }

    expect("error" in parseHoldingNext({ afterMinutes: 0.5 }, now)).toBe(true);
    expect(
      "error" in parseHoldingNext({ afterMinutes: 10, at: "2026-12-06T14:30:00.000Z" }, now),
    ).toBe(true);
    expect("error" in parseHoldingNext({ at: "2026-12-06T11:59:00.000Z" }, now)).toBe(true);
    expect("error" in parseHoldingNext({ afterMinutes: 1e13 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ afterMinutes: MAX_WAKE_MINUTES + 1 }, now)).toBe(true);
    expect("error" in parseHoldingNext({ at: "2027-06-01T00:00:00.000Z" }, now)).toBe(true);
    expect("parsed" in parseHoldingNext({ afterMinutes: MAX_WAKE_MINUTES }, now)).toBe(true);

    // Strict Responses tool calls represent omitted optional fields as null or empty string.
    const strictNulls = parseHoldingNext(
      { at: null, afterMinutes: 30, note: null, quietIfNothingNew: null },
      now,
    );
    expect("parsed" in strictNulls && strictNulls.parsed.cadenceMinutes).toBe(30);
    const emptyAt = parseHoldingNext({ at: "", afterMinutes: 45 }, now);
    expect("parsed" in emptyAt && emptyAt.parsed.cadenceMinutes).toBe(45);
  });

  it("formats a human-readable commitment echo", () => {
    const text = formatHoldingCommitment(
      {
        status: "open",
        nextWakeAt: new Date("2026-12-06T12:20:00.000Z"),
      },
      now,
    );
    expect(text).toBe("next wake 2026-12-06T12:20:00.000Z (in 20m)");
    expect(formatHoldingCommitment({ status: "parked" }, now)).toBe(
      "parked (no next wake scheduled)",
    );
  });

  it("enforces approval and webhook unattended boundaries for holding tools", () => {
    for (const tool of ["holding_list", "holding_add", "holding_update", "holding_close"]) {
      expect(toolRequiresApproval(tool, false)).toBe(false);
      expect(toolResultTaintsRun(tool)).toBe(false);
    }
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_list", false)).toBe(false);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_add", false)).toBe(true);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_update", false)).toBe(true);
    expect(unattendedTriggerToolRequiresApproval("webhook", "holding_close", false)).toBe(true);
  });

  it("maps legacy disabled scratchpad tool names without disabling holding_close for scratchpad_remove", () => {
    expect(
      DisabledBuiltinToolsSchema.parse([
        "scratchpad_add",
        "scratchpad_complete",
        "scratchpad_remove",
      ]),
    ).toEqual(["scratchpad_add", "scratchpad_complete", "scratchpad_remove"]);
    const disabled = disabledBuiltinToolSet([
      "scratchpad_add",
      "scratchpad_complete",
      "scratchpad_remove",
    ]);
    expect(disabled.has("holding_add")).toBe(true);
    expect(disabled.has("holding_close")).toBe(true);
    expect(disabled.has("holding_update")).toBe(false);

    const removeOnly = disabledBuiltinToolSet(["scratchpad_remove"]);
    expect(removeOnly.has("holding_close")).toBe(false);
  });

  it("refuses scheduling next on a parked item unless status is explicitly reopened", async () => {
    const fakePrisma = {
      scratchpadItem: {
        findFirst: async () => ({
          id: "h-parked",
          kind: "held",
          status: "parked",
          notes: "",
        }),
      },
    } as unknown as Parameters<typeof updateHoldingFromTool>[0]["prisma"];
    const result = await updateHoldingFromTool(
      { prisma: fakePrisma, now: () => now },
      {
        spaceId: "s-1",
        botId: "b-1",
        userId: "u-1",
        id: "h-parked",
        next: { afterMinutes: 30 },
      },
    );
    expect(result).toEqual({
      error: 'Item is parked; pass status: "open" to schedule a next wake.',
    });
  });

  it("keeps a concurrently reopened holding's timer when writing its stage note", async () => {
    const parked = {
      id: "h-parked",
      title: "Check delivery",
      botId: "b-1",
      kind: "held",
      status: "parked",
      notes: "",
      ownerMessageIds: [],
      createdAt: now,
      updatedAt: now,
    };
    const nextWakeAt = new Date(now.getTime() + 30 * 60_000);
    const updateManyAndReturn = vi.fn(async ({ data }: { data: Record<string, unknown> }) => [
      { ...parked, status: "open", nextWakeAt, ...data },
    ]);
    const prisma = {
      scratchpadItem: { findFirst: async () => parked, updateManyAndReturn },
    } as unknown as Parameters<typeof updateHoldingFromTool>[0]["prisma"];
    const stageNote = "The delivery is ready for review.";
    const result = await updateHoldingFromTool(
      { prisma, now: () => now },
      { spaceId: "s-1", botId: "b-1", userId: "u-1", id: parked.id, stageNote },
    );
    expect(updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stageNote } }),
    );
    expect(result).toMatchObject({ item: { stageNote, nextWakeAt: nextWakeAt.toISOString() } });
  });

  it("does not install a timer after another update parks the holding", async () => {
    const item = { id: "h-1", kind: "held", notes: "", ownerMessageIds: [] };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({ ...item, status: "open" })
      .mockResolvedValueOnce({ ...item, status: "parked" });
    const updateManyAndReturn = vi.fn().mockResolvedValueOnce([]);
    const prisma = { scratchpadItem: { findFirst, updateManyAndReturn } } as unknown as Parameters<
      typeof updateHoldingFromTool
    >[0]["prisma"];
    const result = await updateHoldingFromTool(
      { prisma, now: () => now },
      { spaceId: "s-1", botId: "b-1", userId: "u-1", id: item.id, next: { afterMinutes: 30 } },
    );
    expect(updateManyAndReturn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { id: item.id, spaceId: "s-1", botId: "b-1", userId: "u-1", status: "open" },
      }),
    );
    expect(result).toEqual({
      error: 'Item is parked; pass status: "open" to schedule a next wake.',
    });
  });

  it("warns when holding_add sets forBotId for another bot without linked requestIds", async () => {
    const holdingAdd = builtinAgentTools.find((tool) => tool.name === "holding_add");
    expect(holdingAdd?.description).toMatch(/message_bot.*handoff_to_bot/);
    const forBotIdSchema = holdingAdd?.inputSchema.properties as
      | { forBotId?: { description?: string } }
      | undefined;
    expect(forBotIdSchema?.forBotId?.description).toMatch(/NOT notify or wake/i);

    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "h-new",
      ...data,
      createdAt: now,
      updatedAt: now,
    }));
    const prisma = {
      scratchpadItem: { create },
    } as unknown as Parameters<typeof addHoldingFromTool>[0]["prisma"];

    const unlinked = await addHoldingFromTool(
      { prisma, now: () => now },
      { spaceId: "s-1", botId: "b-1", userId: "u-1", title: "Review draft", forBotId: "b-2" },
    );
    expect(unlinked).toMatchObject({
      teammateNotNotified: true,
      notice: expect.stringContaining("message_bot"),
    });

    const selfTarget = await addHoldingFromTool(
      { prisma, now: () => now },
      { spaceId: "s-1", botId: "b-1", userId: "u-1", title: "Self check", forBotId: "b-1" },
    );
    expect(selfTarget).not.toHaveProperty("teammateNotNotified");

    const linkedPrisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(async () => 0),
          $queryRaw: vi.fn(async () => []),
          message: {
            findMany: vi.fn(async () => [
              {
                id: "req-1",
                runId: "run-1",
                threadId: "t-1",
                seq: 1,
                blocks: [
                  {
                    kind: "bot_message_sent",
                    targetBotId: "b-2",
                    targetBotName: "Editor",
                    body: "Please review",
                    intent: "request",
                    handoff: false,
                  },
                ],
              },
            ]),
            update: vi.fn(async () => ({})),
          },
          run: { findMany: vi.fn(async () => [{ id: "run-1", holdingId: null }]) },
          event: { create: vi.fn(async () => ({ seq: 2 })) },
          thread: { update: vi.fn(async () => ({ nextMessageSeq: 2 })) },
          scratchpadItem: { create },
        }),
    } as unknown as Parameters<typeof addHoldingFromTool>[0]["prisma"];
    const linked = await addHoldingFromTool(
      { prisma: linkedPrisma, now: () => now },
      {
        spaceId: "s-1",
        botId: "b-1",
        userId: "u-1",
        title: "Review draft",
        forBotId: "b-2",
        requestIds: ["req-1"],
      },
    );
    expect(linked).not.toHaveProperty("teammateNotNotified");
  });
});
