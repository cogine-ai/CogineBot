import { describe, expect, it, vi } from "vitest";
import { loadMcpServerTelemetry24h } from "./router/connectors.js";

describe("loadMcpServerTelemetry24h", () => {
  const now = new Date("2026-12-24T16:00:00.000Z");

  it("returns an empty map without querying when slugs are empty", async () => {
    const queryRaw = vi.fn();
    const telemetry = await loadMcpServerTelemetry24h(
      { $queryRaw: queryRaw } as never,
      "space-1",
      "user-1",
      [],
      now,
    );
    expect(telemetry.size).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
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
