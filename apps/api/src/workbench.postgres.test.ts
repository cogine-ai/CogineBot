import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotWorkbench } from "@rakazo/contracts";
import { createDb } from "@rakazo/db";
import { describe, expect, it, onTestFinished } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";
import { readWorkbench } from "./router/workbench.js";

describe.skipIf(!process.env.VERIFY_DATABASE || !process.env.DATABASE_URL)("Bots workbench", () => {
  it("stops only the current ordinary question, preserving other work and rejecting stale cards", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "workbench-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const origin = "http://127.0.0.1:5173";
    const { app, prisma, stop } = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      encryptionKey: "offline-workbench-encryption-key",
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin: origin,
      authUrl: origin,
    });
    onTestFinished(() => stop());
    async function signup() {
      const response = await app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          email: `${randomUUID()}@example.test`,
          password: "offline-test-123",
          name: "Example",
        }),
      });
      expect(response.ok).toBe(true);
      const cookie = sessionCookieHeader(response);
      return (route: string, input: unknown = {}) =>
        app.request(`/rpc/${route}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin, cookie },
          body: JSON.stringify({ json: input }),
        });
    }
    const call = await signup();
    const {
      json: { userId, spaceId },
    } = (await (await call("me")).json()) as { json: { userId: string; spaceId: string } };
    const owner = { userId, spaceId };
    const bot = await prisma.bot.create({
      data: { ...owner, name: "Guide", color: "ink", thread: { create: owner } },
      include: { thread: true },
    });
    const botId = bot.id;
    const threadId = bot.thread!.id;
    const scope = { ...owner, botId, threadId };
    let seq = 0;
    async function ask(extra = {}, previous?: string) {
      const runId =
        previous ??
        (
          await prisma.run.create({
            data: {
              ...scope,
              trigger: "user",
              status: "waiting_input",
              taskId: (
                await prisma.task.create({ data: { ...scope, prompt: "Guide", status: "running" } })
              ).id,
            },
          })
        ).id;
      const message = await prisma.message.create({
        data: {
          threadId,
          botId,
          role: "bot",
          runId,
          seq: ++seq,
          blocks: [{ kind: "ask", text: "Which city?", status: "pending", ...extra }],
        },
      });
      return { botId, runId, messageId: message.id };
    }
    const first = await ask();
    const other = await ask();
    const approval = await ask({ approvalEffectId: "review", reviewMode: "screen" });
    const secret = await ask({ input: "secret" });
    const superseded = await ask();
    const latest = await ask({}, superseded.runId);
    const read = async () =>
      (
        (await (await call("holdings/workbench", { timezone: "UTC" })).json()) as {
          json: BotWorkbench;
        }
      ).json.questions;
    const cancel = (input: typeof first) => call("threads/stopQuestion", input);
    const queue = await read();
    expect(
      queue
        .filter((q) => q.canStop)
        .map((q) => q.messageId)
        .sort(),
    ).toEqual([first, other, latest].map((q) => q.messageId).sort());
    expect((await (await signup())("threads/stopQuestion", first)).status).toBe(403);
    for (const input of [approval, secret, superseded, { ...first, runId: other.runId }]) {
      expect((await cancel(input)).status).toBe(409);
    }
    const steering = await prisma.steeringMessage.create({
      data: { userId, botId, messageId: other.messageId, runId: other.runId },
    });
    const result = await Promise.all([cancel(first), cancel(first)]);
    expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await prisma.run.findUniqueOrThrow({ where: { id: first.runId }, include: { task: true } }),
    ).toMatchObject({ status: "cancelled", task: { status: "cancelled" } });
    expect(
      await prisma.event.count({ where: { threadId, runId: first.runId, type: "run.cancelled" } }),
    ).toBe(1);
    expect(await prisma.steeringMessage.count({ where: { id: steering.id } })).toBe(1);
    expect((await read()).map((q) => q.messageId).sort()).toEqual(
      [other, approval, secret, latest].map((q) => q.messageId).sort(),
    );
    await prisma.run.update({ where: { id: other.runId }, data: { status: "running" } });
    expect((await cancel(other)).status).toBe(409);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: other.runId } })).status).toBe(
      "running",
    );

    // A targeted stop is not a stop of the whole thread. A different live
    // run can still own the task while this particular question is cancelled.
    const { taskId } = await prisma.run.findUniqueOrThrow({ where: { id: latest.runId } });
    const next = await prisma.run.create({
      data: { ...scope, taskId, trigger: "follow_up", status: "queued" },
    });
    expect((await cancel(latest)).status).toBe(200);
    expect(
      await prisma.run.findUniqueOrThrow({ where: { id: next.id }, include: { task: true } }),
    ).toMatchObject({ status: "queued", task: { status: "running" } });
  });

  it("limits both ends and all count inputs to the viewer, even for a space owner", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const owner = randomUUID();
    const member = randomUUID();
    const createdAt = new Date();
    try {
      await prisma.organization.create({
        data: { id: spaceId, slug: spaceId, name: "Example", createdAt },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId: spaceId, name: "Studio" } });
      async function pair(userId: string, role: string) {
        await prisma.user.create({
          data: { id: userId, name: role, email: `${userId}@example.test` },
        });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId: spaceId, userId, role, createdAt },
        });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), spaceId, organizationId: spaceId, userId, role, createdAt },
        });
        return Promise.all(
          ["A", "B"].map(async (name) => {
            const bot = await prisma.bot.create({ data: { name, color: "ink", spaceId, userId } });
            const thread = await prisma.thread.create({ data: { botId: bot.id, spaceId, userId } });
            return { botId: bot.id, threadId: thread.id };
          }),
        );
      }
      const [a, b] = await pair(owner, "owner");
      const [x, y] = await pair(member, "member");
      async function send(
        from: typeof a,
        to: typeof b,
        seq: number,
        intent = "request",
        requestReceiptId?: string,
        deliveryStatus = "waiting_peer",
        outcomeUnknown = false,
      ) {
        return prisma.message.create({
          data: {
            ...from!,
            role: "bot",
            seq,
            blocks: [
              {
                kind: "bot_message_sent",
                toBotName: "Target",
                toBotId: to!.botId,
                intent,
                text: "Draft",
                deliveryStatus,
                ...(outcomeUnknown && { outcomeUnknown: true }),
                ...(requestReceiptId ? { requestReceiptId } : {}),
              },
            ],
          },
        });
      }
      await send(x, y, 0);
      await send(x, a, 1);
      await send(a, x, 0);
      const scope = { spaceId, userId: owner };
      const before = await readWorkbench(prisma, scope, "UTC");
      expect(before.bots.map((bot) => bot.id).sort()).toEqual([a!.botId, b!.botId].sort());
      expect(before.exchanges).toEqual([]);
      const request = await send(a, b, 1);
      await send(b, a, 0, "status", request.id);
      const progress = await readWorkbench(prisma, scope, "UTC");
      expect(progress.exchanges).toHaveLength(2);
      expect(progress.exchanges.find((e) => e.id === request.id)?.waiting).toBe(true);
      const result = await send(b, a, 1, "result", request.id);
      const after = await readWorkbench(prisma, scope, "UTC");
      expect(after.exchanges.filter((e) => e.kind === "request")).toMatchObject([
        { waiting: false },
      ]);
      expect(after.exchanges.filter((e) => e.requestId === request.id)).toHaveLength(2);
      expect(
        (await readWorkbench(prisma, { spaceId, userId: member }, "UTC")).exchanges,
      ).toHaveLength(1);
      // A stale waiting receipt must not resurrect a settled request at midnight.
      const yesterday = new Date(Date.parse(after.dayStart) - 60000);
      const pending = await send(a, b, 2);
      const revoked = await send(a, b, 3);
      const stopped = await send(b, a, 2, "result", revoked.id, "policy_disabled");
      const silent = await send(a, b, 4);
      const missing = await send(b, a, 3, "result", silent.id, "completed", true);
      const changed = await readWorkbench(prisma, scope, "UTC");
      expect(changed.exchanges.find((e) => e.id === missing.id)).toMatchObject({
        kind: "stopped",
        requestId: silent.id,
      });
      expect(changed.exchanges.find((e) => e.id === silent.id)?.waiting).toBe(false);
      expect(changed.exchanges.find((e) => e.id === stopped.id)).toMatchObject({
        kind: "stopped",
        requestId: revoked.id,
      });
      expect(changed.exchanges.find((e) => e.id === revoked.id)?.waiting).toBe(false);
      await prisma.message.updateMany({
        where: { id: { in: [request.id, result.id, pending.id, revoked.id, stopped.id] } },
        data: { createdAt: yesterday },
      });
      const nextDay = await readWorkbench(prisma, scope, "UTC");
      expect(nextDay.exchanges.filter((e) => e.waiting).map((e) => e.id)).toEqual([pending.id]);
      expect(nextDay.exchanges.some((e) => e.id === result.id)).toBe(false);
    } finally {
      await prisma.organization.deleteMany({ where: { id: spaceId } });
      await prisma.user.deleteMany({ where: { id: { in: [owner, member] } } });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
