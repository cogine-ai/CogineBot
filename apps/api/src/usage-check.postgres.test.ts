import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUsageCheckReconciler } from "@rakazo/adapters";
import { postUsageCheck, readUsageCheck, runAsSystem } from "@rakazo/db";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { startModelEmulator } from "../../../packages/testkit/src/model-emulator.js";
import { createApp } from "./app.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const day = 86_400_000;

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "usage-check-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    dataDir,
    encryptionKey: "offline-usage-check-encryption-key",
    sandboxProvider: "fake",
    agentRuntime: "pi",
    wakeupDriver: "memory",
    signupsEnabled: "true",
    signupAllowlist: "",
    deploymentModelConfigured: false,
    webOrigin: origin,
    authUrl: origin,
  });
  onTestFinished(() => handles.stop());
  const { app, prisma } = handles;
  const signup = async () => {
    const response = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `check-${randomUUID()}@example.test`,
        password: "offline-password-123",
        name: "Usage fixture",
      }),
    });
    expect(response.ok).toBe(true);
    const cookie = sessionCookieHeader(response);
    return (path: string, input: unknown = {}) =>
      app.request(`/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin },
        body: JSON.stringify({ json: input }),
      });
  };
  const call = await signup();
  const {
    json: { userId, spaceId },
  } = (await (await call("me")).json()) as {
    json: { userId: string; spaceId: string };
  };
  const identity = { userId, spaceId };
  const bot = await prisma.bot.create({
    data: { ...identity, name: "Scout", color: "slate", thread: { create: identity } },
    select: { id: true, thread: { select: { id: true } } },
  });
  const threadId = bot.thread!.id;
  const botId = bot.id;
  const scope = { ...identity, botId, threadId };
  const now = new Date();
  const seed = async (
    ago: number,
    tokens: number | null,
    status = "completed",
    trigger = "user",
  ) => {
    const at = new Date(now.getTime() - ago);
    const task = await prisma.task.create({ data: { ...scope, status, prompt: "Private task" } });
    const run = await prisma.run.create({
      data: {
        ...scope,
        taskId: task.id,
        trigger,
        status,
        createdAt: new Date(at.getTime() - 45000),
        startedAt: new Date(at.getTime() - 43000),
        firstResponseAt: status === "failed" ? null : new Date(at.getTime() - 10000),
        completedAt: at,
        error: status === "failed" ? "Private provider detail" : null,
      },
    });
    await prisma.usageRecord.create({
      data: {
        ...identity,
        botId,
        runId: run.id,
        provider: "test",
        model: "offline",
        totalTokens: tokens,
        createdAt: at,
      },
    });
    return run.id;
  };

  const messages = () => prisma.message.findMany({ where: { threadId }, orderBy: { seq: "asc" } });
  const automatic = () => postUsageCheck(prisma, scope, { kind: "automatic" });
  const command = { botId, text: "/usage", clientNonce: "one" };
  return { handles, prisma, signup, call, identity, scope, seed, messages, automatic, command };
}

describe.skipIf(!enabled)("private bot usage checks", () => {
  it("answers once without a model and rejects other users and shared chats", async () => {
    const { handles, prisma, signup, call, scope, messages, automatic, command } = await fixture();
    const other = await signup();
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const enqueued = vi.spyOn(handles.jobs, "enqueue");
    const reply = await call("threads/send", command);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ json: { usageChecked: true, runIds: [], seq: 0 } });
    expect(await prisma.run.count({ where: scope })).toBe(0);
    expect(enqueued.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(0);
    expect((await other("threads/send", command)).status).toBe(403);
    expect(await automatic()).toBeUndefined();
    expect(await messages()).toMatchObject([
      { role: "user", blocks: [{ text: "/usage" }] },
      { role: "bot", blocks: [{ usageCheck: { runs: 0, tokens: null, firstReplyMs: null } }] },
    ]);
    await expect(readUsageCheck(prisma, { ...scope, spaceId: "other" })).rejects.toThrow();
    await expect(readUsageCheck(prisma, { ...scope, userId: "other" })).rejects.toThrow();
    await expect(readUsageCheck(prisma, { ...scope, botId: "other" })).rejects.toThrow();

    await prisma.bot.update({
      where: { id: scope.botId },
      data: { teamAccessKey: "enabled", sharedChat: true },
    });
    expect((await call("threads/send", command)).status).toBe(403);
    expect(await messages()).toHaveLength(2);
  });

  it("times the first response from the source message and queueing from run creation", async () => {
    const { prisma, scope, seed } = await fixture();
    const id = await seed(60000, 0);
    const run = await prisma.run.findUniqueOrThrow({ where: { id } });
    const source = await prisma.message.create({
      data: {
        threadId: scope.threadId,
        seq: 0,
        authorUserId: scope.userId,
        role: "user",
        blocks: [{ kind: "text", text: "Check the sample." }],
        createdAt: new Date(run.createdAt.getTime() - 5000),
      },
    });
    await prisma.run.update({ where: { id }, data: { sourceMessageId: source.id } });
    expect(await readUsageCheck(prisma, scope)).toMatchObject({
      queueMs: 2000,
      firstReplyMs: 40000,
      longestMs: 50000,
      tokens: 0,
      missingTokens: 0,
    });
  });

  it("separates run timing from usage records, including missing and partial totals", async () => {
    const { prisma, call, identity, scope, seed, messages, command, automatic } = await fixture();
    const { botId, threadId } = scope;
    await seed(8 * day, 1000000);
    await seed(2 * day, 1500);
    await seed(100000, 5000, "completed", "routine");
    const failed = await seed(80000, null, "failed");
    await seed(60000, 0, "failed");
    await seed(30000, 700, "failed");
    await prisma.usageRecord.createMany({
      data: [
        { ...identity, botId, runId: failed, provider: "test", model: "offline", totalTokens: 100 },
        {
          ...identity,
          botId: "different",
          runId: failed,
          provider: "test",
          model: "offline",
          totalTokens: 999999,
        },
        {
          ...identity,
          userId: "different",
          botId,
          runId: failed,
          provider: "test",
          model: "offline",
          totalTokens: 999999,
        },
      ],
    });
    const retry = () => call("threads/send", { ...command, clientNonce: "two" });
    const responses = await Promise.all([retry(), retry(), retry()]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ json: { seq: 0, usageChecked: true } });
    }
    const all = await messages();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({
      role: "bot",
      blocks: [
        {
          usageCheck: {
            alert: "failures",
            runs: 5,
            failed: 3,
            recentRuns: 4,
            recentFailed: 3,
            tokens: 7300,
            routineTokens: 5000,
            missingTokens: 1,
            recentTokens: 5800,
            typicalTokens: null,
            queueMs: 2000,
            firstReplyMs: 35000,
            longestMs: 45000,
          },
        },
      ],
    });
    expect(JSON.stringify(all)).not.toContain("Private provider detail");
    expect(JSON.stringify(all)).not.toContain("Private task");
    expect(await prisma.event.count({ where: { threadId, type: "thread.message.created" } })).toBe(
      2,
    );

    // A manual check already showed the owner this alert.
    expect(await automatic()).toBeUndefined();
    await prisma.usageRecord.updateMany({
      where: { ...identity, botId, totalTokens: null },
      data: { totalTokens: 0 },
    });
    await seed(3 * day, 1000);
    await seed(4 * day, 3500);
    await seed(2000, 60000);
    await seed(4000, 0);
    await seed(6000, 0);
    expect(await readUsageCheck(prisma, scope)).toMatchObject({
      typicalTokens: 2000,
      recentTokens: 65800,
      alert: "tokens",
      missingTokens: 0,
    });
  });

  it("scans active private chats, waits for idle and limits deliveries under contention", async () => {
    const { prisma, scope, seed, messages, automatic } = await fixture();
    const { botId, threadId } = scope;
    const now = new Date();
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    for (let i = 1; i <= 3; i++) await seed(60000 * i, 100, "failed");
    await prisma.bot.update({ where: { id: botId }, data: { notifyOnFinish: false } });
    expect(await automatic()).toBeUndefined();
    await prisma.bot.update({ where: { id: botId }, data: { notifyOnFinish: true } });
    const waiting = await seed(2000, 0, "waiting_input");
    expect(await automatic()).toBeUndefined();
    await prisma.run.update({ where: { id: waiting }, data: { status: "cancelled" } });
    vi.stubEnv("HOLDING_ACTIVE_HOURS", "0-24");
    vi.stubEnv("HOLDING_WORK_DAYS", "0,1,2,3,4,5,6");
    const notify = vi.fn(async (_threadId: string, _cursor: number) => {});
    const reconcile = createUsageCheckReconciler({ prisma, events: { notify } });
    await runAsSystem("usage checks test", () => reconcile());
    expect(notify.mock.calls.filter(([id]) => id === threadId)).toHaveLength(1);
    expect((await messages())[0]).toMatchObject({
      role: "bot",
      blocks: [{ usageCheck: { alert: "failures", automatic: true } }],
    });
    expect(await automatic()).toBeUndefined();
    await prisma.message.updateMany({
      where: { threadId, role: "bot" },
      data: { createdAt: new Date(now.getTime() - 2 * day) },
    });
    const notices = await Promise.all([automatic(), automatic(), automatic()]);
    expect(notices.filter(Boolean)).toHaveLength(1);

    for (let i = 1; i <= 4; i++) await seed(60000 * i, 100);
    expect(await readUsageCheck(prisma, scope)).toMatchObject({ alert: "slow" });
    // A different alert still respects the rolling delivery limit.
    expect(await automatic()).toBeUndefined();
    expect(await messages()).toHaveLength(2);
  });

  it("lets the owner ask the Bot for a scoped read through the model tool bridge", async () => {
    const { prisma, call, scope, identity, seed } = await fixture();
    const computer = await prisma.computer.create({
      data: {
        ...identity,
        scopeKey: scope.botId,
        homeKey: scope.botId,
        kind: "fake",
        state: "running",
      },
    });
    await prisma.bot.update({ where: { id: scope.botId }, data: { computerId: computer.id } });
    await seed(60000, 841, "failed");
    const model = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "tool",
            id: "discover",
            name: "find_tool",
            arguments: { names: ["inspect_usage"] },
          },
        },
        {
          expect(request) {
            expect(request.messages.at(-1)?.content).toContain("inspect_usage");
          },
          response: {
            type: "tool",
            id: "wrong-target",
            name: "use_tool",
            arguments: { name: "inspect_usage", arguments: { botId: "other" } },
          },
        },
        {
          expect(request) {
            expect(request.messages.at(-1)?.content).toContain(
              "must not have additional properties",
            );
            expect(request.messages.at(-1)?.content).not.toContain("841");
          },
          response: {
            type: "tool",
            id: "report",
            name: "use_tool",
            arguments: { name: "inspect_usage", arguments: {} },
          },
        },
        {
          expect(request) {
            const last = String(request.messages.at(-1)?.content);
            expect(JSON.parse(last)).toMatchObject({ runs: 1, failed: 1, tokens: 841 });
            expect(last).not.toContain("Private provider detail");
          },
          response: { type: "text", text: "The previous run failed." },
        },
      ],
    });
    onTestFinished(() => model.close());
    const linked = await call("models/connect", {
      provider: model.model.provider,
      modelId: model.model.id,
      baseUrl: model.baseUrl,
    });
    expect(linked.status).toBe(200);
    const { json: credential } = (await linked.json()) as {
      json: { id: string; connectionRevision: number };
    };
    const updated = await call("bots/update", {
      botId: scope.botId,
      modelProvider: model.model.provider,
      modelId: model.model.id,
      modelCredentialId: credential.id,
      expectedRevision: credential.connectionRevision,
    });
    expect(updated.status).toBe(200);
    const result = await call("threads/send", {
      botId: scope.botId,
      text: "Check your usage in this chat.",
    });
    const {
      json: { runId },
    } = (await result.json()) as { json: { runId: string } };
    const current = () =>
      prisma.run.findUniqueOrThrow({ where: { id: runId }, select: { status: true } });
    await expect
      .poll(
        async () => {
          model.assertNoFailures();
          return (await current()).status;
        },
        { timeout: 15000 },
      )
      .toMatch(/completed|failed/);
    model.assertComplete();
    expect((await current()).status).toBe("completed");
  }, 20000);
});
