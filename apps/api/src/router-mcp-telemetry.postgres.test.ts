import { randomUUID } from "node:crypto";
import { createDb } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { loadMcpServerTelemetry24h } from "./router/connectors.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("MCP telemetry on persisted effects", () => {
  it("counts direct latency but excludes approval waits, synthetic tools and unrelated calls", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const userId = randomUUID();
    const organizationId = randomUUID();
    const now = new Date("2026-12-24T16:00:00.000Z");
    try {
      await prisma.user.create({
        data: { id: userId, name: "Owner", email: `${userId}@rakazo.test`, emailVerified: false },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Test", slug: organizationId, createdAt: now },
      });
      const { id: spaceId } = await prisma.space.create({
        data: { id: randomUUID(), organizationId, name: "General" },
      });
      const { id: botId } = await prisma.bot.create({
        data: { spaceId, userId, name: "Bot", color: "blue" },
      });
      const { id: threadId } = await prisma.thread.create({ data: { spaceId, userId, botId } });
      const scope = { spaceId, botId, threadId, userId, status: "cancelled" };
      const { id: taskId } = await prisma.task.create({ data: { ...scope, prompt: "Write" } });
      const { id: runId } = await prisma.run.create({
        data: { ...scope, taskId, trigger: "user" },
      });
      const row = (kind: string, minute: number, ms: number) => {
        const createdAt = new Date(now.getTime() - minute * 60_000);
        return {
          kind,
          spaceId,
          runId,
          createdAt,
          updatedAt: new Date(createdAt.getTime() + ms),
          idempotencyKey: randomUUID(),
          status: "completed",
          request: {},
        };
      };
      await prisma.externalEffect.createMany({
        data: [
          { ...row("mcp__feishu-mcp__im_v1_chat_list", 10, 1200), result: { items: [] } },
          {
            ...row("mcp__feishu-mcp__docx_create", 20, 600_000),
            result: { isError: true },
            reviewDecision: "ask",
            approvalReceipt: { action: "allow" },
          },
          { ...row("mcp__feishu-mcp__unavailable", 25, 100), result: { error: "offline" } },
          {
            ...row("mcp__feishu__status", 30, 500),
            result: { ok: true },
            approvalReceipt: { direct: true, state: "succeeded" },
          },
          { ...row("mcp__deepwiki__ask_wiki_question", 40, 2000), status: "uncertain" },
          { ...row("mcp__deepwiki__read_wiki_structure", 50, 1000), result: { error: "timeout" } },
          { ...row("mcp__held__write", 30, 400_000), approvalReceipt: { state: "succeeded" } },
          {
            ...row("mcp__held__write", 31, 300_000),
            reviewDecision: "ask",
            approvalReceipt: { state: "failed", direct: true },
          },
          row("mcp__unused__read", 1441, 100),
          { ...row("mcp__unused__write", 1, 100), status: "executing" },
          row("mcp__unused__discovery", 1, 100),
        ],
      });
      const slugs = ["feishu", "feishu-mcp", "deepwiki", "held", "unused"];
      const telemetry = await loadMcpServerTelemetry24h(prisma, spaceId, userId, slugs, now);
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
      expect(telemetry.get("held")).toMatchObject({ calls24h: 2, avgLatencyMs: null });
      expect(
        (await loadMcpServerTelemetry24h(prisma, spaceId, randomUUID(), slugs, now)).size,
      ).toBe(0);
      expect((await loadMcpServerTelemetry24h(prisma, randomUUID(), userId, slugs, now)).size).toBe(
        0,
      );
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
