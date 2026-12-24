import { describe, expect, it, vi } from "vitest";
import { loadMcpServerTelemetry24h } from "./router/connectors.js";

describe("loadMcpServerTelemetry24h", () => {
  const now = new Date("2026-12-24T16:00:00.000Z");

  it("aggregates 24h MCP calls per server slug, detects uncertain/error failures, and excludes approval waits and synthetic tools", async () => {
    const findMany = vi.fn(async () => [
      {
        kind: "mcp__feishu-mcp__im_v1_chat_list",
        status: "completed",
        result: { items: [] },
        reviewDecision: null,
        approvalReceipt: null,
        createdAt: new Date("2026-12-24T15:50:00.000Z"),
        updatedAt: new Date("2026-12-24T15:50:01.200Z"),
      },
      {
        kind: "mcp__feishu-mcp__docx_create",
        status: "completed",
        result: { isError: true, content: [{ type: "text", text: "permission denied" }] },
        // Approval-gated call waited 10 minutes for human approval — must not skew avgLatencyMs.
        reviewDecision: "ask",
        approvalReceipt: { action: "allow" },
        createdAt: new Date("2026-12-24T15:40:00.000Z"),
        updatedAt: new Date("2026-12-24T15:50:00.000Z"),
      },
      {
        // Synthetic placeholder tool must be excluded.
        kind: "mcp__feishu-mcp__unavailable",
        status: "completed",
        result: { error: "offline" },
        reviewDecision: null,
        approvalReceipt: null,
        createdAt: new Date("2026-12-24T15:35:00.000Z"),
        updatedAt: new Date("2026-12-24T15:35:00.100Z"),
      },
      {
        kind: "mcp__feishu__status",
        status: "completed",
        result: { ok: true },
        reviewDecision: null,
        approvalReceipt: null,
        createdAt: new Date("2026-12-24T15:30:00.000Z"),
        updatedAt: new Date("2026-12-24T15:30:00.500Z"),
      },
      {
        kind: "mcp__deepwiki__ask_wiki_question",
        status: "uncertain",
        result: null,
        reviewDecision: null,
        approvalReceipt: null,
        createdAt: new Date("2026-12-24T15:20:00.000Z"),
        updatedAt: new Date("2026-12-24T15:20:02.000Z"),
      },
      {
        kind: "mcp__deepwiki__read_wiki_structure",
        status: "completed",
        result: { error: "timeout" },
        reviewDecision: null,
        approvalReceipt: null,
        createdAt: new Date("2026-12-24T15:10:00.000Z"),
        updatedAt: new Date("2026-12-24T15:10:01.000Z"),
      },
    ]);

    const telemetry = await loadMcpServerTelemetry24h(
      { externalEffect: { findMany } } as never,
      "space-1",
      "user-1",
      ["feishu", "feishu-mcp", "deepwiki", "unused"],
      now,
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: "space-1",
          kind: { startsWith: "mcp__" },
          status: { in: ["completed", "uncertain"] },
          run: { userId: "user-1" },
        }),
      }),
    );

    expect(telemetry.get("feishu-mcp")).toEqual({
      calls24h: 2,
      succeeded24h: 1,
      failed24h: 1,
      // Only the 1,200ms non-approval call counts toward average latency.
      avgLatencyMs: 1200,
      lastCalledAt: "2026-12-24T15:50:00.000Z",
    });
    expect(telemetry.get("feishu")).toEqual({
      calls24h: 1,
      succeeded24h: 1,
      failed24h: 0,
      avgLatencyMs: 500,
      lastCalledAt: "2026-12-24T15:30:00.000Z",
    });
    expect(telemetry.get("deepwiki")).toEqual({
      calls24h: 2,
      succeeded24h: 0,
      failed24h: 2,
      avgLatencyMs: 1500,
      lastCalledAt: "2026-12-24T15:20:00.000Z",
    });
    expect(telemetry.has("unused")).toBe(false);
  });

  it("returns an empty map without querying when slugs are empty", async () => {
    const findMany = vi.fn();
    const telemetry = await loadMcpServerTelemetry24h(
      { externalEffect: { findMany } } as never,
      "space-1",
      "user-1",
      [],
      now,
    );
    expect(telemetry.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});
