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
        approvalReceipt: { direct: true, state: "succeeded" },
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

  it("aggregates grouped SQL rows via $queryRaw without truncating the 24h window", async () => {
    const queryRaw = vi.fn(async () => [
      {
        kind: "mcp__feishu-mcp__im_v1_chat_list",
        calls: 2500,
        failed: 5,
        latency_samples: 2495,
        total_latency_ms: 2_495_000,
        last_called_at: new Date("2026-12-24T15:55:00.000Z"),
      },
      {
        kind: "mcp__feishu-mcp__unavailable",
        calls: 99,
        failed: 99,
        latency_samples: 99,
        total_latency_ms: 9900,
        last_called_at: new Date("2026-12-24T15:59:00.000Z"),
      },
      {
        kind: "mcp__deepwiki__ask_wiki_question",
        calls: 30,
        failed: 0,
        latency_samples: 30,
        total_latency_ms: 45_000,
        last_called_at: new Date("2026-12-24T15:50:00.000Z"),
      },
    ]);

    const telemetry = await loadMcpServerTelemetry24h(
      { $queryRaw: queryRaw } as never,
      "space-1",
      "user-1",
      ["feishu-mcp", "deepwiki"],
      now,
    );

    expect(queryRaw).toHaveBeenCalledOnce();
    expect(telemetry.get("feishu-mcp")).toEqual({
      calls24h: 2500,
      succeeded24h: 2495,
      failed24h: 5,
      avgLatencyMs: 1000,
      lastCalledAt: "2026-12-24T15:55:00.000Z",
    });
    expect(telemetry.get("deepwiki")).toEqual({
      calls24h: 30,
      succeeded24h: 30,
      failed24h: 0,
      avgLatencyMs: 1500,
      lastCalledAt: "2026-12-24T15:50:00.000Z",
    });
  });
});
