import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  Api,
  AssistantMessage,
  Model,
  MutableModels,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import type {
  AgentRuntime,
  BackgroundJob,
  BackgroundJobHandlers,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { runContinueJob, SandboxUnavailableError } from "@rakazo/adapter-kit";
import {
  ComposioEmulator,
  FakeSandboxProvider,
  InMemoryRealtimeFanout,
  LocalAgentHomeStore,
  MessagingTeamChatEmulator,
  migrateJobQueue,
  RunJobPublisher,
  RunStarter,
  RunWorkerHost,
  ScriptedAgentRuntime,
} from "@rakazo/adapters";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { claimRoutineRetry, createDb, createThreadEvents, createThreadMessage } from "@rakazo/db";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AppHandles } from "../../../apps/api/src/app.ts";
import { ComputerBusyError } from "../../adapters/src/computer-lifecycle.js";
import { formatCurrentTimeInstruction } from "../../adapters/src/current-time.js";
import { createJobReconciler } from "../../adapters/src/job-reconciler.js";
import { mirrorMessagingOutbound } from "../../adapters/src/messaging-delivery.js";
import { modelsForRequest, PiAgentRuntime } from "../../adapters/src/pi-runtime.js";
import { getLogger } from "../../logging/src/index.js";
import { sessionCookieHeader } from "./index.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const wait = (assertion: () => Promise<void> | void) =>
  vi.waitFor(assertion, { timeout: 10_000, interval: 20 });

function piResponse(
  activeModel: Model<Api>,
  content: AssistantMessage["content"],
  streamText = false,
) {
  const hasCalls = content.some((part) => part.type === "toolCall");
  const message: AssistantMessage = {
    role: "assistant",
    content,
    api: activeModel.api,
    provider: activeModel.provider,
    model: activeModel.id,
    usage: {
      input: 40,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 50,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: hasCalls ? "toolUse" : "stop",
    timestamp: 1,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, toolCall] of content.entries()) {
    if (streamText && toolCall.type === "text") {
      stream.push({ type: "text_start", contentIndex, partial: message });
      stream.push({ type: "text_delta", contentIndex, delta: toolCall.text, partial: message });
      stream.push({ type: "text_end", contentIndex, content: toolCall.text, partial: message });
    }
    if (toolCall.type !== "toolCall") continue;
    stream.push({ type: "toolcall_start", contentIndex, partial: message });
    stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
  }
  stream.push({ type: "done", reason: hasCalls ? "toolUse" : "stop", message });
  stream.end(message);
  return stream;
}

async function rpc<T>(
  handles: AppHandles,
  cookie: string,
  procedure: string,
  body: unknown = {},
): Promise<T> {
  const response = await handles.app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie },
    body: JSON.stringify({ json: body }),
  });
  const value = (await response.json()) as { json: T };
  expect(response.status).toBe(200);
  return value.json;
}

async function openApp(
  runtime: AgentRuntime = new ScriptedAgentRuntime(),
  overrides: {
    sandbox?: FakeSandboxProvider;
    agentRuntime?: "pi";
    defaultProvider?: string;
    defaultModel?: string;
    deploymentModelConfigured?: boolean;
    platformModelAllowlist?: string[];
    contextStrategy?: "current";
    wakeupDriver?: "memory";
    realtime?: InMemoryRealtimeFanout;
    prisma?: PrismaClient;
  } = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "run-dispatch-fixture-"));
  const { createApp } = await import("../../../apps/api/src/app.ts");
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    realtimeDatabaseUrl: process.env.DATABASE_URL!,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "scripted",
    runtime,
    wakeupDriver: "graphile",
    defaultProvider: "scripted",
    defaultModel: "scripted",
    signupsEnabled: "true",
    authUrl: origin,
    webOrigin: origin,
    composio: new ComposioEmulator(),
    encryptionKey: "synthetic-dispatch-fixture-encryption-key",
    ...overrides,
  });
  return {
    handles,
    runtime,
    dataDir,
    close: async () => {
      await handles.stop();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function seedBot(
  handles: AppHandles,
  computerMode?: "dedicated",
  afterIntro?: () => Promise<void>,
) {
  const signup = await handles.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      name: "Fixture",
      email: `${randomUUID()}@example.test`,
      password: "password12",
    }),
  });
  expect(signup.status).toBeLessThan(400);
  const cookie = sessionCookieHeader(signup);
  const me = await rpc<{ userId: string; spaceId: string }>(handles, cookie, "me");
  const bot = await rpc<{ id: string }>(handles, cookie, "bots/create", {
    name: "Fixture",
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: false,
    ...(computerMode ? { computerMode } : {}),
  });
  await wait(async () =>
    expect(
      await handles.prisma.run.count({
        where: { botId: bot.id, status: { notIn: ["completed", "cancelled", "failed"] } },
      }),
    ).toBe(0),
  );
  await afterIntro?.();
  const thread = await handles.prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
  return { userId: me.userId, spaceId: me.spaceId, botId: bot.id, threadId: thread.id, cookie };
}

async function seed(
  handles: AppHandles,
  label: string,
  computerMode?: "dedicated",
  afterIntro?: () => Promise<void>,
) {
  const { cookie, ...identity } = await seedBot(handles, computerMode, afterIntro);
  const task = await handles.prisma.task.create({
    data: { ...identity, prompt: `Reply to ${label}.`, status: "queued" },
  });
  const run = await handles.prisma.run.create({
    data: { ...identity, taskId: task.id, trigger: "user", status: "queued" },
  });
  return { ...identity, cookie, run };
}

async function seedRoutineWithFailures(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string; botId: string; threadId: string },
  lastScheduledAt: Date,
  nextRunAt: Date,
) {
  const routine = await prisma.routine.create({
    data: {
      ...scope,
      name: "Check the weekly summary",
      prompt: "Summarize fixture updates.",
      active: true,
      crons: ["0 * * * *"],
      nextRunAt,
    },
  });
  for (let i = 4; i > 0; i--) {
    const at = new Date(lastScheduledAt.getTime() - i * 3_600_000);
    const task = await prisma.task.create({
      data: { ...scope, prompt: routine.prompt, status: "failed" },
    });
    await prisma.run.create({
      data: {
        ...scope,
        taskId: task.id,
        routineId: routine.id,
        trigger: "routine",
        clientNonce: `routine-timer:${routine.id}:${at.toISOString()}`,
        createdAt: at,
        completedAt: at,
        status: "failed",
        error: "Connect that model provider first",
        routineFailureCause: "setup:model-connection",
      },
    });
  }
  return routine;
}

describe.skipIf(!enabled)("API direct run composition (PostgreSQL)", () => {
  beforeAll(async () => {
    await migrateJobQueue(process.env.DATABASE_URL!);
  });

  it.each(["streamed token", "tool interruption", "terminal token", "empty"] as const)(
    "replies to a direct message with %s while a quiet routine stays silent",
    async (output) => {
      const approval = "Please proceed with the preview.";
      const routinePrompt = "Check the sample inbox and stay silent if it is empty.";
      const runtime = new ScriptedAgentRuntime();
      const scriptedRun = runtime.run.bind(runtime);
      // Stub model output while exercising the executor's normal streaming path.
      vi.spyOn(runtime, "describe").mockReturnValue(new PiAgentRuntime().describe());
      vi.spyOn(runtime, "run").mockImplementation(async function* (request, context) {
        if (request.prompt.startsWith(routinePrompt)) {
          yield { type: "done", text: "NO_RESPONSE" };
          return;
        }
        if (request.prompt.startsWith(approval)) {
          if (output === "streamed token") {
            yield { type: "text", text: "NO_RES" };
            yield { type: "text", text: "PONSENO_RES" };
            yield { type: "text", text: "PONSE" };
          } else if (output === "tool interruption") {
            yield { type: "text", text: "NO_RES" };
            yield { type: "tool", name: "schedule_list", args: {}, executionId: "test-tool" };
          }
          yield { type: "done", ...(output === "terminal token" ? { text: "NO_RESPONSE" } : {}) };
          return;
        }
        yield* scriptedRun(request, context);
      });
      vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-quiet-reply-fixture-key");
      const f = await openApp(runtime, {
        agentRuntime: "pi",
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-6",
        deploymentModelConfigured: true,
      });
      try {
        const { prisma, executor } = f.handles;
        const { cookie, ...identity } = await seedBot(f.handles);
        const routine = await prisma.routine.create({
          data: {
            ...identity,
            name: "Quiet inbox check",
            prompt: routinePrompt,
            active: false,
            crons: ["0 * * * *"],
          },
        });
        // Finishing the intro can dispatch the next queued run immediately.
        const task = await prisma.task.create({
          data: { ...identity, prompt: routine.prompt, status: "queued" },
        });
        const run = await prisma.run.create({
          data: {
            ...identity,
            taskId: task.id,
            trigger: "routine",
            routineId: routine.id,
            status: "queued",
          },
        });
        await executor.continueRun(run.id, "quiet-routine-fixture");
        await wait(async () =>
          expect(await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            status: "completed",
            firstResponseAt: null,
            confirmedSilent: true,
          }),
        );
        expect(await prisma.message.count({ where: { runId: run.id, role: "bot" } })).toBe(0);

        const scope = { mode: "space", spaceId: identity.spaceId };
        const brief = await rpc<{ snapshotToken: string; quietSummary: { count: number } }>(
          f.handles,
          cookie,
          "catchUp/get",
          { scope },
        );
        expect(brief.quietSummary.count).toBe(1);
        await rpc(f.handles, cookie, "catchUp/markSeen", {
          scope,
          snapshotToken: brief.snapshotToken,
        });
        expect(await rpc(f.handles, cookie, "catchUp/get", { scope })).toMatchObject({
          isSeen: true,
        });

        const { runId } = await rpc<{ runId: string }>(f.handles, cookie, "threads/send", {
          botId: identity.botId,
          text: approval,
          clientNonce: randomUUID(),
        });
        await wait(async () =>
          expect(await prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
            status: "completed",
          }),
        );
        const messages = await prisma.message.findMany({ where: { runId, role: "bot" } });
        const text = messages
          .flatMap(({ blocks }) => MessageBlockSchema.array().parse(blocks))
          .flatMap((block) => (block.kind === "text" ? [block.text] : []));
        expect(text).toEqual(["I received your message. I don’t have a next step to share."]);
        const progress = await prisma.event.findMany({ where: { runId, type: "thread.progress" } });
        expect(JSON.stringify(progress.map(({ payload }) => payload))).not.toContain("NO_RES");

        if (output === "terminal token") {
          await rpc(f.handles, cookie, "threads/followUp", {
            botId: identity.botId,
            text: approval,
            clientNonce: randomUUID(),
          });
          await wait(async () => {
            const followUp = await prisma.run.findFirstOrThrow({
              where: { botId: identity.botId, trigger: "follow_up" },
            });
            expect(followUp.status).toBe("completed");
            const replies = await prisma.message.findMany({
              where: { runId: followUp.id, role: "bot" },
            });
            expect(replies).toHaveLength(1);
            expect(replies[0]?.blocks).toEqual(
              expect.arrayContaining([
                {
                  kind: "text",
                  text: "I received your message. I don’t have a next step to share.",
                },
              ]),
            );
          });
        }
      } finally {
        try {
          await f.close();
        } finally {
          vi.unstubAllEnvs();
        }
      }
    },
  );

  it.each(["removed connection", "platform policy denial"])(
    "rechecks a repeating routine on the fifth model setup outcome (%s)",
    async (outcome) => {
      const denied = outcome === "platform policy denial";
      const runtime = new ScriptedAgentRuntime();
      const f = await openApp(runtime, {
        wakeupDriver: "memory",
        ...(denied && {
          deploymentModelConfigured: true,
          platformModelAllowlist: ["allowed@example.test"],
        }),
      });
      try {
        const { prisma, executor } = f.handles;
        const { run, userId, spaceId, botId, threadId } = await seed(
          f.handles,
          "routine model setup",
        );
        const scope = { userId, spaceId, botId, threadId };
        const routine = await seedRoutineWithFailures(
          prisma,
          scope,
          run.createdAt,
          new Date(Date.now() + 3_600_000),
        );
        await prisma.run.update({
          where: { id: run.id },
          data: {
            trigger: "routine",
            routineId: routine.id,
            clientNonce: `routine-timer:${routine.id}:${run.createdAt.toISOString()}`,
            ...(!denied && {
              modelPinned: true,
              modelProvider: "openrouter",
              modelId: "fixture-model",
              modelCredentialId: "fixture-removed-connection",
            }),
          },
        });
        // The fixture bootstraps the Bot with the offline runtime. For the target
        // Run exercise the shared-model authorization used by provider runtimes.
        const description = runtime.describe();
        if (denied) {
          vi.spyOn(runtime, "describe").mockReturnValue({
            ...description,
            capabilities: { ...description.capabilities, scripted: false },
          });
        }
        const dispatch = vi.spyOn(runtime, "run");
        await executor.continueRun(run.id, "routine-failure-fixture");
        expect(dispatch).not.toHaveBeenCalled();
        expect(await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
          status: "failed",
          routineFailureCause: denied ? null : "setup:model-connection",
          ...(denied && { error: "platform_model_forbidden" }),
        });
        expect(await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject(
          {
            active: denied,
            nextRunAt: denied ? expect.any(Date) : null,
            failurePausedAt: denied ? null : expect.any(Date),
          },
        );
        const messages = await prisma.message.findMany({ where: { threadId, role: "bot" } });
        expect(
          messages.filter((message) =>
            JSON.stringify(message.blocks).includes("I paused “Check the weekly summary”"),
          ),
        ).toHaveLength(denied ? 0 : 1);
      } finally {
        await f.close();
      }
    },
  );

  it.each(["window closed", "routine paused", "newer event"] as const)(
    "settles an admitted retry before dispatch (%s)",
    async (caseName) => {
      const runtime = new ScriptedAgentRuntime();
      const f = await openApp(runtime, { wakeupDriver: "memory" });
      try {
        const { prisma, executor } = f.handles;
        const { run, userId, spaceId, botId, threadId } = await seed(f.handles, "routine retry");
        const now = Date.now();
        const nextRunAt = new Date(now + (caseName === "newer event" ? 35 : 20) * 60_000);
        const lastScheduledAt = new Date(nextRunAt.getTime() - 3_600_000);
        const due = new Date(lastScheduledAt.getTime() + 12 * 60_000);
        const scope = { userId, spaceId, botId, threadId };
        const routine = await seedRoutineWithFailures(prisma, scope, lastScheduledAt, nextRunAt);
        await prisma.task.update({ where: { id: run.taskId }, data: { status: "failed" } });
        await prisma.run.update({
          where: { id: run.id },
          data: {
            trigger: "routine",
            routineId: routine.id,
            clientNonce: `routine-timer:${routine.id}:${lastScheduledAt.toISOString()}`,
            createdAt: lastScheduledAt,
            completedAt: lastScheduledAt,
            status: "failed",
            error: "Connect that model provider first",
            routineFailureCause: "setup:model-connection",
            routineRetryAt: due,
          },
        });
        await prisma.routine.update({ where: { id: routine.id }, data: { latestRunId: run.id } });
        const claim = await claimRoutineRetry(prisma, run.id, due);
        if (!claim?.runId) throw new Error("Missing admitted retry");
        const shouldPause = caseName !== "routine paused";
        if (!shouldPause) {
          await prisma.routine.update({
            where: { id: routine.id },
            data: { active: false, latestRunId: null, nextRunAt: null },
          });
        }
        if (caseName === "newer event") {
          const task = await prisma.task.create({
            data: { ...scope, prompt: routine.prompt, status: "completed" },
          });
          const event = await prisma.run.create({
            data: {
              ...scope,
              taskId: task.id,
              routineId: routine.id,
              trigger: "routine",
              clientNonce: `native-event:fixture:${routine.id}`,
              status: "completed",
            },
          });
          await prisma.routine.update({
            where: { id: routine.id },
            data: { latestRunId: event.id },
          });
        }
        const dispatch = vi.spyOn(runtime, "run");
        await executor.continueRun(claim.runId, "routine-retry-fixture");
        await executor.continueRun(claim.runId, "routine-retry-fixture");
        expect(dispatch).not.toHaveBeenCalled();
        expect(await prisma.run.findUniqueOrThrow({ where: { id: claim.runId } })).toMatchObject({
          status: "cancelled",
          startedAt: null,
          routineRetrySkipped: shouldPause,
        });
        expect(await prisma.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject(
          {
            active: false,
            nextRunAt: null,
            failurePausedAt: shouldPause ? expect.any(Date) : null,
          },
        );
        const messages = await prisma.message.findMany({ where: { threadId, role: "bot" } });
        expect(
          messages.filter((message) =>
            JSON.stringify(message.blocks).includes(`I paused “${routine.name}”`),
          ),
        ).toHaveLength(shouldPause ? 1 : 0);
      } finally {
        await f.close();
      }
    },
  );

  it("audits Bot MCP credentials only when registration commits", async () => {
    const database = createDb(process.env.DATABASE_URL!);
    const runtime = new ScriptedAgentRuntime();
    const originalRun = runtime.run.bind(runtime);
    let targetRunId: string | undefined;
    let rejected = false;
    const controlled = database.prisma.$extends({
      query: {
        mcpServer: {
          async create({ args, query }) {
            const row = await query(args);
            if (row.slug === "fixture-rollback-tools") {
              rejected = true;
              throw new Error("Synthetic MCP registration rollback");
            }
            return row;
          },
        },
      },
    });
    const credential = {
      name: "Fixture audited tools",
      transport: "streamable_http",
      endpoint: "https://203.0.113.10/mcp",
      headers: { "X-Fixture": "fixture-mcp-audit-key" },
      assign_to_self: true,
    };
    const runSpy = vi.spyOn(runtime, "run").mockImplementation(async function* (request, context) {
      if (request.runId === targetRunId) {
        request.script = [
          {
            toolCalls: [
              { name: "add_mcp_server", args: credential },
              { name: "add_mcp_server", args: credential },
              {
                name: "add_mcp_server",
                args: {
                  name: "Fixture configuration only",
                  transport: credential.transport,
                  endpoint: credential.endpoint,
                  assign_to_self: false,
                },
              },
              {
                name: "add_mcp_server",
                args: { ...credential, name: "Fixture rollback tools" },
              },
            ],
          },
          { assistant: "Registration attempts completed.", complete: true },
        ];
      }
      yield* originalRun(request, context);
    });
    let f: Awaited<ReturnType<typeof openApp>> | undefined;
    try {
      f = await openApp(runtime, {
        wakeupDriver: "memory",
        prisma: controlled as unknown as PrismaClient,
      });
      const seeded = await seed(f.handles, "Bot MCP credential audit");
      targetRunId = seeded.run.id;
      const { prisma } = f.handles;
      await f.handles.executor.continueRun(targetRunId, "fixture-mcp-registration");
      expect(rejected).toBe(true);

      const scope = { userId: seeded.userId, spaceId: seeded.spaceId };
      const servers = await prisma.mcpServer.findMany({
        where: scope,
        orderBy: { slug: "asc" },
        include: { secret: true },
      });
      expect(servers).toMatchObject([
        { slug: "fixture-audited-tools", secret: { ...scope, kind: "mcp" } },
        { slug: "fixture-configuration-only", secret: null },
      ]);
      const [registered] = servers;
      expect(await prisma.secret.count({ where: { ...scope, kind: "mcp" } })).toBe(1);
      expect(registered!.secret!.ciphertext).not.toContain(credential.headers["X-Fixture"]);
      const { organizationId } = await prisma.space.findUniqueOrThrow({
        where: { id: seeded.spaceId },
      });
      expect(
        await prisma.auditEvent.findMany({
          where: { spaceId: seeded.spaceId, targetType: "mcp_server" },
        }),
      ).toMatchObject([
        {
          createdAt: registered!.createdAt,
          organizationId,
          spaceId: seeded.spaceId,
          actorType: "bot",
          actorId: seeded.botId,
          action: "credential.created",
          targetType: "mcp_server",
          targetId: registered!.id,
          runId: seeded.run.id,
          threadId: seeded.threadId,
          outcome: "success",
          metadata: {},
        },
      ]);
    } finally {
      runSpy.mockRestore();
      await f?.close();
      await database.prisma.$disconnect();
      await database.pool.end();
    }
  });

  it("starts new work behind a protected wait before the old executor finally returns", async () => {
    const realtime = new InMemoryRealtimeFanout();
    const runtime = new ScriptedAgentRuntime();
    const originalRun = runtime.run.bind(runtime);
    const originalPublish = realtime.publish.bind(realtime);
    let oldRunId: string | undefined;
    let oldExecution: Promise<unknown> | undefined;
    let heldPause = false;
    let newRunId: string | undefined;
    let releasePause!: () => void;
    let releaseNew!: () => void;
    const paused = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const newWork = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    const f = await openApp(runtime, { realtime });
    const runSpy = vi.spyOn(runtime, "run").mockImplementation(async function* (request, context) {
      if (
        oldRunId &&
        request.runId !== oldRunId &&
        request.prompt.includes("Start a separate report")
      ) {
        newRunId = request.runId;
        await newWork;
      }
      yield* originalRun(request, context);
    });
    const publish = vi.spyOn(realtime, "publish").mockImplementation(async (topic, payload) => {
      await originalPublish(topic, payload);
      if (oldRunId && !heldPause) {
        const run = await f.handles.prisma.run.findUnique({ where: { id: oldRunId } });
        if (!heldPause && run?.status === "waiting_input") {
          heldPause = true;
          await paused;
        }
      }
    });
    try {
      const seeded = await seed(f.handles, "protected input");
      oldRunId = seeded.run.id;
      await f.handles.prisma.task.update({
        where: { id: seeded.run.taskId },
        data: { prompt: "Show a secret card for a masked API key." },
      });
      oldExecution = f.handles.executor.continueRun(oldRunId, "pause-notification-boundary");
      await wait(() => expect(heldPause).toBe(true));
      const protectedState = async () => ({
        run: await f.handles.prisma.run.findUniqueOrThrow({ where: { id: oldRunId! } }),
        effects: await f.handles.prisma.externalEffect.findMany({
          where: { runId: oldRunId },
          orderBy: { id: "asc" },
        }),
        cards: await f.handles.prisma.message.findMany({
          where: { runId: oldRunId },
          orderBy: { seq: "asc" },
        }),
      });
      const before = await protectedState();
      expect(
        before.effects.some(
          (effect) => effect.kind === "request_secret" && effect.status === "intended",
        ),
      ).toBe(true);
      const sent = await rpc<{ runId: string }>(f.handles, seeded.cookie, "threads/send", {
        botId: seeded.botId,
        text: "Start a separate report.",
        clientNonce: randomUUID(),
      });
      expect(sent.runId).not.toBe(oldRunId);
      await wait(() => expect(newRunId).toBe(sent.runId));
      const activeNewRun = () =>
        f.handles.prisma.run.findUniqueOrThrow({ where: { id: sent.runId } });
      const { leaseOwner, leaseFence } = await activeNewRun();
      expect(leaseOwner).toEqual(expect.any(String));
      releasePause();
      await oldExecution;
      expect(await protectedState()).toEqual(before);
      expect(await activeNewRun()).toMatchObject({ status: "running", leaseOwner, leaseFence });
      releaseNew();
      await wait(async () =>
        expect(
          (await f.handles.prisma.run.findUniqueOrThrow({ where: { id: sent.runId } })).status,
        ).toBe("completed"),
      );
      expect((await protectedState()).effects).toEqual(before.effects);
    } finally {
      releasePause();
      releaseNew();
      try {
        await oldExecution;
      } finally {
        try {
          await f.close();
        } finally {
          publish.mockRestore();
          runSpy.mockRestore();
        }
      }
    }
  });

  it("loads the stored actor and Space when a wake carries conflicting metadata", async () => {
    const f = await openApp();
    try {
      const [a, b] = await Promise.all([seed(f.handles, "actor A"), seed(f.handles, "actor B")]);
      const original = f.runtime.run.bind(f.runtime);
      const captured = vi
        .spyOn(f.runtime, "run")
        .mockImplementation(async function* (request, context) {
          if (request.runId === b.run.id) {
            expect(context).toMatchObject({
              userId: b.userId,
              spaceId: b.spaceId,
              botId: b.botId,
              runId: b.run.id,
            });
          }
          yield* original(request, context);
        });
      await f.handles.jobs.enqueue({
        ...runContinueJob(b.run.id),
        payload: { runId: b.run.id, userId: a.userId, spaceId: a.spaceId, botId: a.botId },
      } as BackgroundJob);
      await wait(async () =>
        expect(
          (await f.handles.prisma.run.findUniqueOrThrow({ where: { id: b.run.id } })).status,
        ).toBe("completed"),
      );
      expect(captured.mock.calls.filter(([request]) => request.runId === b.run.id)).toHaveLength(1);
      expect(await f.handles.prisma.attempt.count({ where: { runId: a.run.id } })).toBe(0);
      expect(
        await f.handles.prisma.run.findUniqueOrThrow({ where: { id: b.run.id } }),
      ).toMatchObject({ userId: b.userId, spaceId: b.spaceId, botId: b.botId });
      expect(
        await f.handles.prisma.message.count({ where: { runId: b.run.id, threadId: a.threadId } }),
      ).toBe(0);
    } finally {
      await f.close();
    }
  });

  it("starts a fifth unrelated chat while four runs are waiting on external work", async () => {
    const f = await openApp();
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const seeded = await Promise.all(
        Array.from({ length: 5 }, (_, index) => seed(f.handles, `parallel ${index}`)),
      );
      const waiting = new Set(seeded.slice(0, 4).map(({ run }) => run.id));
      const entered = new Set<string>();
      const original = f.runtime.run.bind(f.runtime);
      const runtime = vi
        .spyOn(f.runtime, "run")
        .mockImplementation(async function* (request, context) {
          entered.add(request.runId);
          if (waiting.has(request.runId)) await blocked;
          yield* original(request, context);
        });
      try {
        await Promise.all(
          seeded.slice(0, 4).map(({ run }) => f.handles.jobs.enqueue(runContinueJob(run.id))),
        );
        await wait(() => expect(entered.size).toBe(4));
        const fifth = seeded[4]!;
        await f.handles.jobs.enqueue(runContinueJob(fifth.run.id));
        await wait(async () => {
          const completed = await f.handles.prisma.run.findUniqueOrThrow({
            where: { id: fifth.run.id },
          });
          expect(completed.status).toBe("completed");
          expect(completed.firstResponseAt).toBeInstanceOf(Date);
        });
        expect(
          await f.handles.prisma.run.count({
            where: { id: { in: [...waiting] }, status: "running" },
          }),
        ).toBe(4);
        expect(entered.size).toBe(5);
      } finally {
        release();
        await wait(async () =>
          expect(
            await f.handles.prisma.run.count({
              where: { id: { in: seeded.map(({ run }) => run.id) }, status: "completed" },
            }),
          ).toBe(5),
        );
        runtime.mockRestore();
      }
    } finally {
      release();
      await f.close();
    }
  });

  it("does not claim future work through a stale direct delivery", async () => {
    const f = await openApp();
    try {
      const seeded = await seed(f.handles, "future run");
      const expected = await f.handles.prisma.run.update({
        where: { id: seeded.run.id },
        data: { wakeAt: new Date(Date.now() + 60_000) },
      });
      await f.handles.executor.continueRun(seeded.run.id, "stale-delivery");
      expect(
        await f.handles.prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } }),
      ).toEqual(expected);
      expect(await f.handles.prisma.attempt.count({ where: { runId: seeded.run.id } })).toBe(0);
    } finally {
      await f.close();
    }
  });

  it.each(["card", "composer"] as const)(
    "does not answer a real Pi question through a late initial dispatch hint (%s)",
    (answerPath) => verifyHumanWaitAnswer(answerPath),
  );

  it.each(["P1001", "25006", "unsupported"] as const)(
    "preserves the saved Pi turn's recovery policy after %s during restoration",
    (failure) => verifyHumanWaitAnswer("card", failure),
  );

  async function verifyHumanWaitAnswer(
    answerPath: "card" | "composer",
    restoreFailure?: "P1001" | "25006" | "unsupported",
  ) {
    const choice = "Continue with the saved work.";
    const question = "Should I write the saved tail?";
    const tailPath = "notes/human-wait-tail.txt";
    const tailText = "Only the real user's answer authorizes this saved tail.";
    const finalText = "The answered task is complete.";
    const fixtureKey = "synthetic-human-wait-model-key";
    const model: Model<"openai-completions"> = {
      provider: "anthropic",
      id: "synthetic-human-wait-dispatch",
      name: "Synthetic human wait dispatch",
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 1_024,
    };
    vi.stubEnv("PI_DEFAULT_PROVIDER", model.provider);
    vi.stubEnv("PI_DEFAULT_MODEL", model.id);
    vi.stubEnv("ANTHROPIC_API_KEY", fixtureKey);
    const models = modelsForRequest(
      { model: { provider: model.provider, id: model.id, apiKey: fixtureKey } },
      model.provider,
    ) as MutableModels;
    const previousProvider = models.getProvider(model.provider);
    const modelRequests: TranscriptContext[] = [];
    const providerFailures: unknown[] = [];
    const stream = (activeModel: Model<Api>, context: TranscriptContext) => {
      try {
        expect(activeModel.id).toBe(model.id);
        modelRequests.push(structuredClone(context));
        expect(modelRequests.length).toBeLessThanOrEqual(2);
        return piResponse(
          activeModel,
          modelRequests.length === 1
            ? [
                // This real sequential tool makes the entire SDK batch retain its unstarted tail.
                { type: "toolCall", id: "wait-order", name: "schedule_list", arguments: {} },
                {
                  type: "toolCall",
                  id: "wait-question",
                  name: "ask_user",
                  arguments: { question, options: [choice, "Stop."] },
                },
                {
                  type: "toolCall",
                  id: "answered-tail",
                  name: "write_file",
                  arguments: { path: tailPath, content: tailText },
                },
              ]
            : [{ type: "text", text: finalText }],
        );
      } catch (error) {
        providerFailures.push(error);
        throw error;
      }
    };
    models.setProvider(
      createProvider({
        id: model.provider,
        models: [model],
        auth: {
          apiKey: {
            name: "Synthetic human wait fixture",
            resolve: async () => ({ auth: { apiKey: fixtureKey }, source: "fixture" }),
          },
        },
        api: { stream, streamSimple: stream },
      }),
    );
    let targetRunId: string | undefined;
    let failRestore = false;
    let restoreFailed = false;
    const restoreDb = restoreFailure
      ? createDb(process.env.DATABASE_URL!, { applicationName: "checkpoint-restore-fixture" })
      : undefined;
    const controlled = restoreDb?.prisma.$extends({
      query: {
        externalEffect: {
          async findUnique({ args, query }) {
            if (
              failRestore &&
              args.where.idempotencyKey === JSON.stringify(["runtime_checkpoint", targetRunId])
            ) {
              failRestore = false;
              restoreFailed = true;
              throw Object.assign(new Error("synthetic checkpoint database outage"), {
                code: restoreFailure,
              });
            }
            return query(args);
          },
        },
      },
    });
    let reservations = 0;
    const pi = new PiAgentRuntime({
      modelCallObserver: {
        beforeCall() {
          reservations += 1;
          return `human-wait-reservation-${reservations}`;
        },
        afterCall() {},
      },
    });
    const scripted = new ScriptedAgentRuntime();
    const runtimeRequests: Array<{ runId: string; prompt: string; checkpoint?: string }> = [];
    const executions: Array<{ name: string; id: string }> = [];
    const runtime: AgentRuntime = {
      describe: () => pi.describe(),
      run(request, context) {
        if (request.runId !== targetRunId) return scripted.run(request, context);
        runtimeRequests.push({
          runId: request.runId,
          prompt: request.prompt,
          checkpoint: request.turnCheckpoint,
        });
        const execute = request.executeTool;
        if (!execute) throw new Error("The real executor must provide executeTool");
        request.executeTool = (name, args, id, route, observer) => {
          executions.push({ name, id });
          return execute(name, args, id, route, observer);
        };
        return pi.run({ ...request, deferComputerTools: undefined }, context);
      },
      abort: (runId) => pi.abort(runId),
    };
    const sandbox = new FakeSandboxProvider();
    const write = vi.spyOn(sandbox, "writeFile");
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Synthetic Pi dispatch must not make network requests"));
    let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
    let recovery: RunWorkerHost | undefined;
    let restoreJobs: (() => void) | undefined;
    let starter: RunStarter | undefined;
    try {
      fixture = await openApp(runtime, {
        sandbox,
        agentRuntime: "pi",
        defaultProvider: model.provider,
        defaultModel: model.id,
        deploymentModelConfigured: true,
        contextStrategy: "current",
        wakeupDriver: "memory",
        ...(controlled ? { prisma: controlled as unknown as PrismaClient } : {}),
      });
      const handles = fixture.handles;
      const seeded = await seed(handles, "human wait dispatch");
      targetRunId = seeded.run.id;
      const prisma = handles.prisma;
      const fanout = new InMemoryRealtimeFanout();
      const dispatch = new RunStarter(fanout);
      starter = dispatch;
      const handlers = {
        "run.continue": async ({ runId }, execution) => {
          if (runId !== targetRunId) return;
          await handles.executor.continueRun(runId, "human-wait-dispatch", execution?.onRunStarted);
        },
      } as BackgroundJobHandlers;
      const publisher = new RunJobPublisher(prisma, handles.jobs, dispatch);
      const backgroundEnqueue = handles.jobs.enqueue.bind(handles.jobs);
      const jobs = vi
        .spyOn(handles.jobs, "enqueue")
        .mockImplementation((job) =>
          job.name === "run.continue" && job.payload.runId === targetRunId
            ? publisher.enqueue(job)
            : backgroundEnqueue(job),
        );
      restoreJobs = () => jobs.mockRestore();
      recovery = new RunWorkerHost(prisma, fanout, dispatch, { intervalMs: 25 });
      await recovery.start(handlers);
      await wait(async () =>
        expect(await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
          status: "waiting_input",
          wakeAt: null,
          leaseFence: 1,
          leaseOwner: null,
          scriptedState: null,
        }),
      );
      await recovery.stop();
      await handles.awaitIdle?.();
      dispatch.attach(handlers);
      const paused = await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
      const checkpoint = await prisma.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: JSON.stringify(["runtime_checkpoint", targetRunId]) },
      });
      expect(checkpoint.status).toBe("runtime_checkpoint");
      expect(typeof checkpoint.result).toBe("string");
      expect(JSON.parse(String(checkpoint.result))).toMatchObject({
        executionMode: "sequential",
        pendingToolCallId: "wait-question",
      });
      const messages = await prisma.message.findMany({
        where: { runId: targetRunId },
        orderBy: { seq: "asc" },
      });
      const cards = messages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .flatMap((block) => (block.kind === "ask" ? [{ message, block }] : [])),
      );
      expect(cards).toHaveLength(1);
      const card = cards[0]!;
      expect(card.block).toMatchObject({
        text: question,
        status: "pending",
        actions: [
          { id: "choice-1", label: choice },
          { id: "choice-2", label: "Stop." },
        ],
      });
      const targetWrites = () =>
        write.mock.calls.filter(([, , context]) => context.runId === targetRunId);
      expect(targetWrites()).toHaveLength(0);
      expect(modelRequests).toHaveLength(1);
      expect(reservations).toBe(1);
      expect(await prisma.attempt.count({ where: { runId: targetRunId } })).toBe(1);
      const state = async () => ({
        run: await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } }),
        task: await prisma.task.findUniqueOrThrow({ where: { id: paused.taskId } }),
        attempts: await prisma.attempt.findMany({
          where: { runId: targetRunId },
          orderBy: { id: "asc" },
        }),
        effects: await prisma.externalEffect.findMany({
          where: { runId: targetRunId },
          orderBy: { id: "asc" },
        }),
        messages: await prisma.message.findMany({
          where: { runId: targetRunId },
          orderBy: { seq: "asc" },
        }),
        events: await prisma.event.findMany({
          where: { runId: targetRunId },
          orderBy: { seq: "asc" },
        }),
        modelRequests: structuredClone(modelRequests),
        runtimeRequests: structuredClone(runtimeRequests),
        reservations,
        executions: structuredClone(executions),
        writes: structuredClone(targetWrites()),
      });
      const unanswered = await state();
      for (const hint of [
        runContinueJob(targetRunId),
        { ...runContinueJob(targetRunId), keepExisting: true },
        runContinueJob(targetRunId),
      ]) {
        await publisher.enqueue(hint);
        await dispatch.stop();
        await handles.awaitIdle?.();
        expect(await state()).toEqual(unanswered);
        dispatch.attach(handlers);
      }
      // A compatibility fixture for an old unanswered Run carrying a future marker.
      const futureHumanWake = new Date(Date.now() + 60_000);
      await prisma.run.update({ where: { id: targetRunId }, data: { wakeAt: futureHumanWake } });
      expect(await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
        status: "waiting_input",
        wakeAt: futureHumanWake,
        leaseFence: 1,
      });
      if (restoreFailure) {
        await dispatch.stop();
        if (restoreFailure === "unsupported") {
          await prisma.externalEffect.update({
            where: { id: checkpoint.id },
            data: { result: "unsupported saved turn" },
          });
        } else failRestore = true;
      }
      const answerNonce = `human-wait-answer:${randomUUID()}`;
      if (answerPath === "composer") {
        const sent = await rpc<{ runId: string }>(handles, seeded.cookie, "threads/send", {
          botId: seeded.botId,
          text: choice,
          replyToMessageId: card.message.id,
          clientNonce: answerNonce,
        });
        expect(sent.runId).toBe(targetRunId);
      } else {
        await rpc(handles, seeded.cookie, "threads/answer", {
          botId: seeded.botId,
          runId: targetRunId,
          messageId: card.message.id,
          answer: "choice-1",
          clientNonce: answerNonce,
        });
      }
      if (restoreFailure) {
        await handles.executor.continueRun(targetRunId, "checkpoint-restore-worker");
        expect(runtimeRequests).toHaveLength(1);
        expect(modelRequests).toHaveLength(1);
        expect(reservations).toBe(1);
        expect(targetWrites()).toHaveLength(0);
        const restored = await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
        if (restoreFailure === "unsupported") {
          expect(restored).toMatchObject({
            status: "failed",
            leaseOwner: null,
            leaseFence: 2,
            error: "Saved turn checkpoint could not be restored",
          });
          expect(network).not.toHaveBeenCalled();
          return;
        }
        expect(restoreFailed).toBe(true);
        expect(restored).toMatchObject({
          status: "queued",
          leaseOwner: null,
          leaseFence: 2,
          error: null,
          wakeAt: expect.any(Date),
        });
        expect(
          await prisma.externalEffect.findUniqueOrThrow({ where: { id: checkpoint.id } }),
        ).toEqual(checkpoint);
        expect(await prisma.attempt.findMany({ where: { runId: targetRunId, fence: 2 } })).toEqual([
          expect.objectContaining({ status: "setup_failed", error: null }),
        ]);
        await prisma.run.update({
          where: { id: targetRunId },
          data: { wakeAt: new Date(Date.now() - 1) },
        });
        await handles.executor.continueRun(targetRunId, "checkpoint-restored-worker");
      }
      const finalFence = restoreFailure ? 3 : 2;
      await wait(async () =>
        expect(await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
          status: "completed",
          wakeAt: null,
          leaseFence: finalFence,
          leaseOwner: null,
        }),
      );
      await dispatch.stop();
      await handles.awaitIdle?.();
      expect(providerFailures).toEqual([]);
      expect(modelRequests).toHaveLength(2);
      expect(reservations).toBe(2);
      expect(runtimeRequests.map((request) => request.runId)).toEqual([targetRunId, targetRunId]);
      expect(runtimeRequests[1]).toMatchObject({
        checkpoint: checkpoint.result,
      });
      const resumedPrompt = runtimeRequests[1]!.prompt.split("\n\n");
      const timestamp =
        /^Current date and time: \w+, (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) \(UTC\)\./.exec(
          resumedPrompt[1] ?? "",
        );
      expect(timestamp).not.toBeNull();
      expect(resumedPrompt).toEqual([
        `Selected choice choice-1: ${choice}`,
        formatCurrentTimeInstruction(new Date(timestamp![1]!)),
      ]);
      const answerResult = modelRequests[1]!.messages.find(
        (message) => message.role === "toolResult" && message.toolCallId === "wait-question",
      );
      expect(answerResult?.role).toBe("toolResult");
      expect(JSON.stringify(answerResult)).toContain(choice);
      expect(await prisma.task.findUniqueOrThrow({ where: { id: paused.taskId } })).toMatchObject({
        prompt: `Selected choice choice-1: ${choice}`,
      });
      expect(targetWrites()).toHaveLength(1);
      expect(targetWrites()[0]?.[1]).toMatchObject({ path: `bots/${seeded.botId}/${tailPath}` });
      expect(new TextDecoder().decode(targetWrites()[0]?.[1].content)).toBe(tailText);
      expect(executions.map(({ name }) => name)).toEqual(["schedule_list", "write_file"]);
      expect(new Set(executions.map(({ id }) => id)).size).toBe(2);
      expect(
        await prisma.attempt.findMany({
          where: { runId: targetRunId },
          orderBy: { fence: "asc" },
        }),
      ).toEqual([
        expect.objectContaining({ fence: 1, status: "waiting_input" }),
        ...(restoreFailure
          ? [expect.objectContaining({ fence: 2, status: "setup_failed", error: null })]
          : []),
        expect.objectContaining({ fence: finalFence, status: "completed" }),
      ]);
      const finalMessages = await prisma.message.findMany({ where: { runId: targetRunId } });
      const finalCards = finalMessages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .filter((block) => block.kind === "ask"),
      );
      expect(finalCards).toEqual([
        expect.objectContaining({ text: question, status: "answered", answer: "choice-1" }),
      ]);
      expect(JSON.stringify(finalMessages)).toContain(finalText);
      expect(
        await prisma.messagingOutbound.count({
          where: { sourceMessageId: { in: finalMessages.map(({ id }) => id) } },
        }),
      ).toBe(0);
      expect(network).not.toHaveBeenCalled();
    } finally {
      if (targetRunId) pi.abort(targetRunId);
      await recovery?.stop();
      await starter?.stop();
      restoreJobs?.();
      await fixture?.close();
      await restoreDb?.prisma.$disconnect();
      await restoreDb?.pool.end();
      write.mockRestore();
      network.mockRestore();
      if (previousProvider) models.setProvider(previousProvider);
      else models.deleteProvider(model.provider);
      vi.unstubAllEnvs();
    }
  }

  it("preserves a pre-model computer-outage retry deadline across late initial dispatch hints", async () => {
    const filePath = "notes/queued-backoff.txt";
    const fileText = "The real retry deadline must pass before this write.";
    const finalText = "The computer recovered after its retry deadline.";
    let targetRunId: string | undefined;
    let runtimeCalls = 0;
    const tools: Array<{ name: string; id?: string; args: unknown }> = [];
    const scripted = new ScriptedAgentRuntime();
    const runtime: AgentRuntime = {
      describe: () => scripted.describe(),
      async *run(request, context) {
        if (request.runId !== targetRunId) {
          yield* scripted.run(request, context);
          return;
        }
        runtimeCalls += 1;
        request.script = [
          { toolCalls: [{ name: "write_file", args: { path: filePath, content: fileText } }] },
          { assistant: finalText, complete: true },
        ];
        for await (const event of scripted.run(request, context)) {
          if (event.type === "tool")
            tools.push({
              name: event.name,
              id: event.executionId,
              args: structuredClone(event.args),
            });
          yield event;
        }
      },
      abort: (runId) => scripted.abort(runId),
    };
    const sandbox = new FakeSandboxProvider();
    const originalPrepare = sandbox.prepare.bind(sandbox);
    const preparations: number[] = [];
    const prepare = vi.spyOn(sandbox, "prepare").mockImplementation(async (computer, context) => {
      if (targetRunId && context.runId === targetRunId) {
        preparations.push(Date.now());
        if (preparations.length === 1) throw new SandboxUnavailableError();
      }
      await originalPrepare(computer, context);
    });
    const write = vi.spyOn(sandbox, "writeFile");
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Synthetic outage dispatch must not make network requests"));
    let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
    let recovery: RunWorkerHost | undefined;
    let starter: RunStarter | undefined;
    let restoreJobs: (() => void) | undefined;
    try {
      fixture = await openApp(runtime, { sandbox, wakeupDriver: "memory" });
      const handles = fixture.handles;
      const seeded = await seed(handles, "queued backoff", "dedicated");
      targetRunId = seeded.run.id;
      const prisma = handles.prisma;
      // Materializing a current upload starts the computer before any model call.
      const name = "input.txt";
      const mimeType = "text/plain";
      const bytes = Buffer.from("test input");
      const artifact = await rpc<{ id: string }>(handles, seeded.cookie, "artifacts/create", {
        botId: seeded.botId,
        name,
        mimeType,
        contentBase64: bytes.toString("base64"),
      });
      const source = await createThreadMessage(prisma, {
        threadId: seeded.threadId,
        role: "user",
        authorUserId: seeded.userId,
        blocks: [{ kind: "file", artifactId: artifact.id, name, mimeType, size: bytes.length }],
      });
      await prisma.run.update({ where: { id: targetRunId }, data: { sourceMessageId: source.id } });
      const fanout = new InMemoryRealtimeFanout();
      const dispatch = new RunStarter(fanout);
      starter = dispatch;
      const publisher = new RunJobPublisher(prisma, handles.jobs, dispatch);
      const retries: BackgroundJob[] = [];
      const backgroundEnqueue = handles.jobs.enqueue.bind(handles.jobs);
      const jobs = vi.spyOn(handles.jobs, "enqueue").mockImplementation((job) => {
        if (job.name === "run.continue" && job.payload.runId === targetRunId) {
          if (job.availableAt) retries.push(structuredClone(job));
          return publisher.enqueue(job);
        }
        return backgroundEnqueue(job);
      });
      restoreJobs = () => jobs.mockRestore();
      const handlers = {
        "run.continue": async ({ runId }, execution) => {
          if (runId !== targetRunId) return;
          await handles.executor.continueRun(
            runId,
            "queued-outage-dispatch",
            execution?.onRunStarted,
          );
        },
      } as BackgroundJobHandlers;
      recovery = new RunWorkerHost(prisma, fanout, dispatch, { intervalMs: 25 });
      await recovery.start(handlers);
      await wait(async () => {
        const run = await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
        expect(run).toMatchObject({ status: "queued", leaseFence: 1, leaseOwner: null });
        expect(run.wakeAt?.getTime()).toBeGreaterThan(Date.now());
      });
      await recovery.stop();
      await handles.awaitIdle?.();
      dispatch.attach(handlers);
      const queued = await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
      const retryAt = queued.wakeAt;
      expect(retryAt).toBeInstanceOf(Date);
      if (!retryAt) throw new Error("The real typed outage must persist its retry deadline");
      expect(preparations).toHaveLength(1);
      expect(retryAt.getTime()).toBeGreaterThanOrEqual(preparations[0]! + 15_000);
      expect(retries).toHaveLength(1);
      expect(retries[0]!.availableAt).toEqual(retryAt);
      expect(runtimeCalls).toBe(0);
      expect(tools).toHaveLength(0);
      const targetWrites = () =>
        write.mock.calls.filter(([, , context]) => context.runId === targetRunId);
      expect(targetWrites()).toHaveLength(0);
      expect(await prisma.attempt.findMany({ where: { runId: targetRunId } })).toEqual([
        expect.objectContaining({ status: "setup_failed", fence: 1 }),
      ]);
      const state = async () => ({
        run: await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } }),
        task: await prisma.task.findUniqueOrThrow({ where: { id: queued.taskId } }),
        attempts: await prisma.attempt.findMany({
          where: { runId: targetRunId },
          orderBy: { id: "asc" },
        }),
        effects: await prisma.externalEffect.findMany({
          where: { runId: targetRunId },
          orderBy: { id: "asc" },
        }),
        messages: await prisma.message.findMany({
          where: { runId: targetRunId },
          orderBy: { seq: "asc" },
        }),
        events: await prisma.event.findMany({
          where: { runId: targetRunId },
          orderBy: { seq: "asc" },
        }),
        runtimeCalls,
        tools: structuredClone(tools),
        preparations: [...preparations],
        writes: structuredClone(targetWrites()),
      });
      const backingOff = await state();
      for (const hint of [
        runContinueJob(targetRunId),
        { ...runContinueJob(targetRunId), keepExisting: true },
        runContinueJob(targetRunId),
        { ...runContinueJob(targetRunId), availableAt: new Date(Date.now() - 1_000) },
        {
          ...runContinueJob(targetRunId),
          availableAt: new Date(retryAt.getTime() + 60_000),
          keepExisting: true,
        },
      ]) {
        await publisher.enqueue(hint);
        await dispatch.stop();
        await handles.awaitIdle?.();
        expect(await state()).toEqual(backingOff);
        dispatch.attach(handlers);
      }
      // The process-local timer was drained; real scanning must recover the durable date.
      await recovery.start(handlers);
      await vi.waitFor(
        async () => {
          expect(await prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
            status: "completed",
            leaseFence: 2,
            leaseOwner: null,
          });
        },
        { timeout: 20_000, interval: 25 },
      );
      await recovery.stop();
      await handles.awaitIdle?.();
      expect(preparations).toHaveLength(2);
      expect(preparations[1]).toBeGreaterThanOrEqual(retryAt.getTime());
      expect(runtimeCalls).toBe(1);
      expect(tools.map(({ name }) => name)).toEqual(["write_file"]);
      const files = targetWrites().map(([, file]) => [
        file.path,
        new TextDecoder().decode(file.content),
      ]);
      expect(files).toEqual([
        [`attachments/${artifact.id}.txt`, bytes.toString("utf8")],
        [filePath, fileText],
      ]);
      expect(
        await prisma.attempt.findMany({ where: { runId: targetRunId }, orderBy: { fence: "asc" } }),
      ).toEqual([
        expect.objectContaining({ status: "setup_failed", fence: 1 }),
        expect.objectContaining({ status: "completed", fence: 2 }),
      ]);
      const messages = await prisma.message.findMany({ where: { runId: targetRunId } });
      expect(JSON.stringify(messages)).toContain(finalText);
      expect(retries).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
    } finally {
      if (targetRunId) await scripted.abort(targetRunId);
      await recovery?.stop();
      await starter?.stop();
      restoreJobs?.();
      await fixture?.close();
      prepare.mockRestore();
      write.mockRestore();
      network.mockRestore();
    }
  }, 30_000);

  it.each(["ordinary", "busy", "database", "provider-network"] as const)(
    "keeps the claimed setup failure budget for %s",
    async (kind) => {
      let targetRunId: string | undefined;
      let targetBotId: string | undefined;
      let failures = 0;
      const db = createDb(process.env.DATABASE_URL!, { applicationName: "setup-budget-fixture" });
      const controlled = db.prisma.$extends({
        query: {
          bot: {
            async findUniqueOrThrow({ args, query }) {
              if (targetBotId === args.where.id && args.include?.computer) {
                failures += 1;
                if (kind === "busy") throw new ComputerBusyError();
                if (kind === "database")
                  throw Object.assign(new Error("synthetic database unreachable"), {
                    code: "P1001",
                  });
                if (kind === "provider-network")
                  throw Object.assign(new Error("synthetic service connection failed"), {
                    code: "ECONNRESET",
                  });
                throw new Error("synthetic repeated setup failure");
              }
              return query(args);
            },
          },
        },
      });
      let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
      try {
        fixture = await openApp(new ScriptedAgentRuntime(), {
          prisma: controlled as unknown as PrismaClient,
          wakeupDriver: "memory",
        });
        const seeded = await seed(fixture.handles, kind, undefined, async () => {
          await fixture!.handles.awaitIdle?.();
        });
        targetRunId = seeded.run.id;
        targetBotId = seeded.botId;
        for (let fence = 1; fence <= 8; fence += 1) {
          await db.prisma.run.update({
            where: { id: targetRunId },
            data: { wakeAt: new Date(Date.now() - 1) },
          });
          await fixture.handles.executor
            .continueRun(targetRunId, "setup-budget-worker")
            .catch(() => undefined);
          const run = await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
          const waiting = kind === "busy" || kind === "database";
          expect(run).toMatchObject({
            status: !waiting && fence === 8 ? "failed" : "queued",
            leaseOwner: null,
            leaseFence: fence,
          });
          const attempt = await db.prisma.attempt.findFirstOrThrow({
            where: { runId: targetRunId, fence },
          });
          expect(attempt.status).toBe(!waiting && fence === 8 ? "failed" : "setup_failed");
          if (waiting) expect(attempt.error).toBeNull();
          else expect(attempt.error).toContain("synthetic");
        }
        expect(failures).toBe(8);
        expect(await db.prisma.attempt.count({ where: { runId: targetRunId } })).toBe(8);
      } finally {
        await fixture?.close();
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    },
  );

  it("does not settle a successor that claims while early setup is still failing", async () => {
    let targetRunId: string | undefined;
    let targetBotId: string | undefined;
    let entered!: () => void;
    const setupEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseOld!: () => void;
    const oldReleased = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let releaseNew!: () => void;
    const newReleased = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    let enteredNew!: () => void;
    const newEntered = new Promise<void>((resolve) => {
      enteredNew = resolve;
    });
    let injected = false;
    const db = createDb(process.env.DATABASE_URL!, { applicationName: "setup-fence-fixture" });
    const controlled = db.prisma.$extends({
      query: {
        bot: {
          async findUniqueOrThrow({ args, query }) {
            if (targetBotId === args.where.id && args.include?.computer && !injected) {
              injected = true;
              entered();
              await oldReleased;
              throw new Error("synthetic old claim failure");
            }
            return query(args);
          },
        },
      },
    });
    const scripted = new ScriptedAgentRuntime();
    const runtime: AgentRuntime = {
      describe: () => scripted.describe(),
      async *run(request, context) {
        if (request.runId === targetRunId) {
          enteredNew();
          await newReleased;
        }
        yield* scripted.run(request, context);
      },
      abort: (runId) => scripted.abort(runId),
    };
    let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
    let oldWork: Promise<void> | undefined;
    let newWork: Promise<void> | undefined;
    try {
      fixture = await openApp(runtime, {
        prisma: controlled as unknown as PrismaClient,
        wakeupDriver: "memory",
      });
      const seeded = await seed(fixture.handles, "setup fence", undefined, async () => {
        await fixture!.handles.awaitIdle?.();
      });
      targetRunId = seeded.run.id;
      targetBotId = seeded.botId;
      oldWork = fixture.handles.executor.continueRun(targetRunId, "old-setup-worker");
      void oldWork.catch(() => undefined);
      await setupEntered;
      await db.prisma.run.update({
        where: { id: targetRunId },
        data: { leaseExpiresAt: new Date(0) },
      });
      newWork = fixture.handles.executor.continueRun(targetRunId, "new-setup-worker");
      void newWork.catch(() => undefined);
      await newEntered;
      releaseOld();
      await oldWork;
      expect(await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
        status: "running",
        leaseOwner: "new-setup-worker",
        leaseFence: 2,
      });
      expect(
        await db.prisma.attempt.findFirstOrThrow({ where: { runId: targetRunId, fence: 2 } }),
      ).toMatchObject({ status: "running", finishedAt: null });
      releaseNew();
      await newWork;
      expect(await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
        status: "completed",
        leaseFence: 2,
      });
      expect(
        await db.prisma.attempt.findMany({
          where: { runId: targetRunId },
          orderBy: { fence: "asc" },
        }),
      ).toEqual([
        expect.objectContaining({ fence: 1, status: "interrupted" }),
        expect.objectContaining({ fence: 2, status: "completed" }),
      ]);
    } finally {
      releaseOld();
      releaseNew();
      await Promise.allSettled([oldWork, newWork].filter((work) => work !== undefined));
      await fixture?.close();
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it.each(["requeue", "attempt", "transaction"] as const)(
    "retains one ordinary setup failure when its %s write loses acknowledgement",
    async (stage) => {
      let targetRunId: string | undefined;
      let targetBotId: string | undefined;
      let injected = false;
      let requeued = false;
      let requeueWrittenAt: number | undefined;
      const unavailable = Object.assign(new Error("synthetic setup write acknowledgement lost"), {
        code: "P1001",
      });
      const db = createDb(process.env.DATABASE_URL!, { applicationName: "setup-write-receipt" });
      const queried = db.prisma.$extends({
        query: {
          bot: {
            async findUniqueOrThrow({ args, query }) {
              if (targetBotId === args.where.id && args.include?.computer)
                throw new Error("synthetic actual setup failure");
              return query(args);
            },
          },
          run: {
            async updateMany({ args, query }) {
              if (
                targetRunId &&
                args.where?.id === targetRunId &&
                args.data.status === "queued" &&
                args.data.wakeAt instanceof Date
              )
                requeueWrittenAt ??= Date.now();
              const result = await query(args);
              if (
                args.where?.id === targetRunId &&
                args.data.status === "queued" &&
                result.count === 1
              )
                requeued = true;
              if (
                stage === "requeue" &&
                args.where?.id === targetRunId &&
                args.data.status === "queued" &&
                result.count === 1 &&
                !injected
              ) {
                injected = true;
                throw unavailable;
              }
              return result;
            },
          },
          attempt: {
            async update({ args, query }) {
              const result = await query(args);
              if (
                stage === "attempt" &&
                result.runId === targetRunId &&
                args.data.status === "setup_failed" &&
                !injected
              ) {
                injected = true;
                throw unavailable;
              }
              return result;
            },
          },
        },
      });
      const controlled = queried.$extends({
        client: {
          async $transaction(...args: unknown[]) {
            const result = await Reflect.apply(queried.$transaction, queried, args);
            if (stage === "transaction" && requeued && !injected) {
              injected = true;
              throw unavailable;
            }
            return result;
          },
        },
      });
      let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
      try {
        fixture = await openApp(new ScriptedAgentRuntime(), {
          prisma: controlled as unknown as PrismaClient,
          wakeupDriver: "memory",
        });
        const seeded = await seed(fixture.handles, `setup ${stage} write`, undefined, async () => {
          await fixture!.handles.awaitIdle?.();
        });
        targetRunId = seeded.run.id;
        targetBotId = seeded.botId;
        // PostgreSQL may take longer than the backoff to accept a valid write.
        const recoveryTime = Date.now();
        const recoveryClock = vi.spyOn(Date, "now").mockReturnValue(recoveryTime);
        try {
          await fixture.handles.executor
            .continueRun(targetRunId, "setup-write-worker")
            .catch(() => undefined);
        } finally {
          recoveryClock.mockRestore();
        }
        expect(injected).toBe(true);
        expect(await db.prisma.attempt.findMany({ where: { runId: targetRunId } })).toEqual([
          expect.objectContaining({
            status: "setup_failed",
            error: "synthetic actual setup failure",
            fence: 1,
          }),
        ]);
        const parked = await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
        expect(parked).toMatchObject({
          status: "queued",
          leaseOwner: null,
          leaseFence: 1,
          wakeAt: expect.any(Date),
        });
        expect(requeueWrittenAt).toBeDefined();
        expect(parked.wakeAt!.getTime()).toBeGreaterThan(requeueWrittenAt!);
      } finally {
        await fixture?.close();
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    },
  );

  it.each(["stop", "shutdown"] as const)(
    "does not turn %s during claimed setup into an ordinary failure or revive the Run",
    async (action) => {
      let targetRunId: string | undefined;
      let targetBotId: string | undefined;
      let entered!: () => void;
      const setupEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const db = createDb(process.env.DATABASE_URL!, { applicationName: "setup-stop-worker" });
      const observer = createDb(process.env.DATABASE_URL!, {
        applicationName: "setup-stop-observer",
      });
      let injected = false;
      const controlled = db.prisma.$extends({
        query: {
          bot: {
            async findUniqueOrThrow({ args, query }) {
              if (targetBotId === args.where.id && args.include?.computer && !injected) {
                injected = true;
                entered();
                await released;
                throw new Error("synthetic setup interrupted by owner");
              }
              return query(args);
            },
          },
        },
      });
      let runtimeCalls = 0;
      const scripted = new ScriptedAgentRuntime();
      const runtime: AgentRuntime = {
        describe: () => scripted.describe(),
        async *run(request, context) {
          if (request.runId === targetRunId) runtimeCalls += 1;
          yield* scripted.run(request, context);
        },
        abort: (runId) => scripted.abort(runId),
      };
      let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
      let stopping: Promise<void> | undefined;
      try {
        // Use the application's owned dispatcher so shutdown drains this execution
        // before disconnecting its database client.
        fixture = await openApp(runtime, {
          prisma: controlled as unknown as PrismaClient,
          wakeupDriver: "memory",
        });
        const seeded = await seed(fixture.handles, `setup ${action}`);
        targetRunId = seeded.run.id;
        targetBotId = seeded.botId;
        await fixture.handles.jobs.enqueue(runContinueJob(targetRunId));
        await setupEntered;
        if (action === "stop") {
          await rpc(fixture.handles, seeded.cookie, "threads/stop", { botId: seeded.botId });
        } else {
          stopping = fixture.handles.stop();
        }
        release();
        if (stopping) await stopping;
        await wait(async () => {
          const run = await observer.prisma.run.findUniqueOrThrow({
            where: { id: targetRunId },
          });
          expect(run).toMatchObject({
            status: action === "stop" ? "cancelled" : "queued",
            leaseFence: 1,
          });
          if (action === "shutdown") expect(run.leaseOwner).toBeNull();
          const attempts = await observer.prisma.attempt.findMany({
            where: { runId: targetRunId },
          });
          expect(attempts).toEqual([
            expect.objectContaining({ status: "interrupted", fence: 1, error: null }),
          ]);
        });
        expect(runtimeCalls).toBe(0);
        expect(await observer.prisma.externalEffect.count({ where: { runId: targetRunId } })).toBe(
          0,
        );
        expect(
          await observer.prisma.computerExecutionLease.count({ where: { runId: targetRunId } }),
        ).toBe(0);
        if (action === "stop") {
          await fixture.handles.executor.continueRun(targetRunId, "stale-after-stop");
          expect(
            await observer.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } }),
          ).toMatchObject({ status: "cancelled", leaseFence: 1 });
          expect(runtimeCalls).toBe(0);
        }
      } finally {
        release();
        await stopping;
        await fixture?.close();
        await db.prisma.$disconnect();
        await db.pool.end();
        await observer.prisma.$disconnect();
        await observer.pool.end();
      }
    },
  );

  it("observes a discovery rejection when history assembly fails before joining it", async () => {
    const fixture = await openApp(new ScriptedAgentRuntime(), { wakeupDriver: "memory" });
    let targetRunId: string | undefined;
    const originalDiscovery = fixture.handles.connectors.discoverTools.bind(
      fixture.handles.connectors,
    );
    let discoveries = 0;
    const discovery = vi
      .spyOn(fixture.handles.connectors, "discoverTools")
      .mockImplementation((context) => {
        if (context.runId !== targetRunId) return originalDiscovery(context);
        discoveries += 1;
        return Promise.reject(new Error("synthetic connector discovery rejection"));
      });
    try {
      const seeded = await seed(fixture.handles, "rejected discovery", undefined, async () => {
        await fixture.handles.awaitIdle?.();
      });
      targetRunId = seeded.run.id;
      await fixture.handles.prisma.message.create({
        data: {
          botId: seeded.botId,
          threadId: seeded.threadId,
          role: "bot",
          blocks: [null],
          seq: 999,
        },
      });
      await expect(
        fixture.handles.executor.continueRun(targetRunId, "discovery-setup-worker"),
      ).rejects.toThrow("Run setup failed; retrying");
      expect(discoveries).toBe(1);
      const attempts = await fixture.handles.prisma.attempt.findMany({
        where: { runId: targetRunId },
      });
      expect(attempts).toEqual([
        expect.objectContaining({
          status: "setup_failed",
          error: expect.stringContaining("kind"),
        }),
      ]);
      expect(attempts[0]!.error).not.toContain("synthetic connector discovery rejection");
      expect(
        await fixture.handles.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } }),
      ).toMatchObject({ status: "queued", leaseOwner: null, leaseFence: 1 });
    } finally {
      discovery.mockRestore();
      await fixture.close();
    }
  });

  it.each([
    "claim-read",
    "start-update",
    "start-ack-lost",
    "claim-ack-lost",
    "claim-read-recovery-ack-lost",
    "collaboration-rollback",
    "collaboration-ack-lost",
    "bot-query",
    "computer-query",
    "computer-lease",
    "attempt-rollback",
    "attempt-ack-lost",
    "late-record",
  ] as const)(
    "recovers claimed setup work after %s without duplicating its attempt",
    async (stage) => {
      let targetRunId: string | undefined;
      let targetBotId: string | undefined;
      let targetComputerId: string | undefined;
      let injected = false;
      let claimed = false;
      let recoveryReplyLost = false;
      let requeueWrittenAt: number | undefined;
      const failure = () => {
        injected = true;
        return new Error(
          `synthetic ${stage} failure Bearer synthetic-private-value ${"detail ".repeat(500)}`,
        );
      };
      const db = createDb(process.env.DATABASE_URL!, { applicationName: "claimed-setup-fixture" });
      const queried = db.prisma.$extends({
        query: {
          run: {
            async updateMany({ args, query }) {
              if (
                targetRunId &&
                args.where?.id === targetRunId &&
                args.data.status === "queued" &&
                args.data.wakeAt instanceof Date
              )
                requeueWrittenAt ??= Date.now();
              if (
                (stage === "start-update" || stage === "collaboration-rollback") &&
                args.where?.id === targetRunId &&
                args.data.status === "running" &&
                !injected
              )
                throw failure();
              const result = await query(args);
              if (args.where?.id === targetRunId && args.data.status === "running") {
                if (stage === "start-ack-lost" && !injected && result.count === 1) throw failure();
                if (
                  stage === "claim-read-recovery-ack-lost" &&
                  injected &&
                  result.count === 1 &&
                  !recoveryReplyLost
                ) {
                  recoveryReplyLost = true;
                  throw Object.assign(new Error("synthetic recovery transition reply lost"), {
                    code: "P1001",
                  });
                }
              }
              if (
                args.where?.id === targetRunId &&
                args.data.status === "leased" &&
                result.count === 1
              ) {
                claimed = true;
                if (stage === "claim-ack-lost" && !injected) throw failure();
              }
              return result;
            },
            async findUniqueOrThrow({ args, query }) {
              if (
                (stage === "claim-read" || stage === "claim-read-recovery-ack-lost") &&
                args.where.id === targetRunId &&
                claimed &&
                !injected
              )
                throw failure();
              return query(args);
            },
          },
          bot: {
            async findUniqueOrThrow({ args, query }) {
              if (
                targetBotId === args.where.id &&
                !injected &&
                ((stage === "bot-query" && args.select?.computerId) ||
                  (stage === "late-record" && args.include?.computer))
              )
                throw failure();
              return query(args);
            },
          },
          computer: {
            async findUniqueOrThrow({ args, query }) {
              if (stage === "computer-query" && targetComputerId === args.where.id && !injected)
                throw failure();
              return query(args);
            },
          },
          computerExecutionLease: {
            async create({ args, query }) {
              if (stage === "computer-lease" && targetRunId === args.data.runId && !injected)
                throw failure();
              return query(args);
            },
          },
          attempt: {
            async create({ args, query }) {
              if (targetRunId === args.data.runId && !injected && stage === "attempt-rollback")
                throw failure();
              const result = await query(args);
              if (targetRunId === args.data.runId && !injected && stage === "attempt-ack-lost")
                throw failure();
              return result;
            },
          },
        },
      });
      const controlled = queried.$extends({
        client: {
          async $transaction(...args: unknown[]) {
            const result = await Reflect.apply(queried.$transaction, queried, args);
            if (stage === "collaboration-ack-lost" && claimed && !injected) throw failure();
            return result;
          },
        },
      });
      let runtimeCalls = 0;
      const scripted = new ScriptedAgentRuntime();
      const runtime: AgentRuntime = {
        describe: () => scripted.describe(),
        run(request, context) {
          if (request.runId === targetRunId) runtimeCalls += 1;
          return scripted.run(request, context);
        },
        abort: (runId) => scripted.abort(runId),
      };
      let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
      try {
        fixture = await openApp(runtime, {
          prisma: controlled as unknown as PrismaClient,
          wakeupDriver: "memory",
        });
        const seeded = await seed(fixture.handles, stage, undefined, async () => {
          await fixture!.handles.awaitIdle?.();
        });
        targetRunId = seeded.run.id;
        targetBotId = seeded.botId;
        if (stage === "collaboration-rollback" || stage === "collaboration-ack-lost")
          await db.prisma.run.update({
            where: { id: targetRunId },
            data: { origin: "bot_peer", startedAt: new Date() },
          });
        if (stage === "bot-query" || stage === "computer-query" || stage === "computer-lease")
          await db.prisma.run.update({
            where: { id: targetRunId },
            data: { checkpoint: "takeover-skipped" },
          });
        targetComputerId = (await db.prisma.bot.findUniqueOrThrow({ where: { id: targetBotId } }))
          .computerId!;
        // Measure the requested backoff independently of database scheduling latency.
        const recoveryTime = Date.now();
        const recoveryClock = vi.spyOn(Date, "now").mockReturnValue(recoveryTime);
        try {
          await fixture.handles.executor
            .continueRun(targetRunId, "first-setup-worker")
            .catch(() => undefined);
        } finally {
          recoveryClock.mockRestore();
        }
        expect(injected).toBe(true);
        if (stage === "claim-read-recovery-ack-lost") expect(recoveryReplyLost).toBe(true);
        expect(runtimeCalls).toBe(0);
        const parked = await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } });
        if (stage === "collaboration-rollback") {
          expect(parked).toMatchObject({ status: "queued", leaseOwner: null, leaseFence: 0 });
          expect(await db.prisma.attempt.count({ where: { runId: targetRunId } })).toBe(0);
          await fixture.handles.executor.continueRun(targetRunId, "after-rollback-worker");
          expect(runtimeCalls).toBe(1);
          expect(
            await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } }),
          ).toMatchObject({ status: "completed", leaseFence: 1 });
          expect(await db.prisma.attempt.findMany({ where: { runId: targetRunId } })).toEqual([
            expect.objectContaining({ status: "completed", fence: 1 }),
          ]);
          return;
        }
        expect(parked).toMatchObject({
          status: "queued",
          leaseOwner: null,
          leaseFence: 1,
          wakeAt: expect.any(Date),
        });
        expect(requeueWrittenAt).toBeDefined();
        expect(parked.wakeAt!.getTime()).toBeGreaterThan(requeueWrittenAt!);
        const attempts = await db.prisma.attempt.findMany({ where: { runId: targetRunId } });
        expect(attempts).toEqual([
          expect.objectContaining({
            status: "setup_failed",
            fence: 1,
            finishedAt: expect.any(Date),
          }),
        ]);
        expect(attempts[0]!.error).toContain(`synthetic ${stage} failure`);
        expect(attempts[0]!.error).not.toContain("synthetic-private-value");
        expect(attempts[0]!.error!.length).toBeLessThanOrEqual(2_000);
        expect(
          await db.prisma.computerExecutionLease.count({
            where: { runId: targetRunId, expiresAt: { gt: new Date() } },
          }),
        ).toBe(0);
        // A stale delivery must respect a durable future wake, without timing a 250ms backoff.
        await db.prisma.run.update({
          where: { id: targetRunId },
          data: { wakeAt: new Date(Date.now() + 60_000) },
        });
        await fixture.handles.executor.continueRun(targetRunId, "too-early-setup-worker");
        expect(await db.prisma.attempt.count({ where: { runId: targetRunId } })).toBe(1);
        await db.prisma.run.update({
          where: { id: targetRunId },
          data: { wakeAt: new Date(Date.now() - 1) },
        });
        await fixture.handles.executor.continueRun(targetRunId, "second-setup-worker");
        expect(runtimeCalls).toBe(1);
        expect(await db.prisma.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject(
          { status: "completed", leaseOwner: null, leaseFence: 2 },
        );
        expect(
          await db.prisma.attempt.findMany({
            where: { runId: targetRunId },
            orderBy: { fence: "asc" },
          }),
        ).toEqual([
          expect.objectContaining({ id: attempts[0]!.id, status: "setup_failed", fence: 1 }),
          expect.objectContaining({ status: "completed", fence: 2 }),
        ]);
      } finally {
        await fixture?.close();
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    },
  );

  it.each([
    "repeated-results",
    "narrated-results",
    "progress-results",
    "distinct-files",
    "helper-isolation",
    "helper-results",
    "running-shell-stopped",
    "running-shell-succeeded",
    "running-shell-failed",
    "productive-batch",
    "productive-batch-fixed-first",
    "repeated-batch",
  ] as const)("settles result-aware Pi work: %s", async (scenario) => {
    const fixtureKey = "synthetic-result-aware-key";
    const model: Model<"openai-completions"> = {
      provider: "anthropic",
      id: "synthetic-result-aware",
      name: "Synthetic result-aware model",
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 1_024,
    };
    vi.stubEnv("PI_DEFAULT_PROVIDER", model.provider);
    vi.stubEnv("PI_DEFAULT_MODEL", model.id);
    vi.stubEnv("ANTHROPIC_API_KEY", fixtureKey);
    const models = modelsForRequest(
      { model: { provider: model.provider, id: model.id, apiKey: fixtureKey } },
      model.provider,
    ) as MutableModels;
    const previousProvider = models.getProvider(model.provider);
    const providerFailures: unknown[] = [];
    const files = Array.from(
      { length: 30 },
      (_, i) =>
        `notes/result-${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}.txt`,
    );
    const runningShell = scenario.startsWith("running-shell-");
    let releaseShell!: () => void;
    const shellReleased = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    let returnedShell!: () => void;
    const shellReturned = new Promise<void>((resolve) => {
      returnedShell = resolve;
    });
    let requests = 0;
    let parentRequests = 0;
    const helperRequests = new Map<string, number>();
    const stream = (activeModel: Model<Api>, context: TranscriptContext) => {
      try {
        requests += 1;
        expect(requests).toBeLessThanOrEqual(64);
        if (scenario.startsWith("helper-") || scenario === "running-shell-stopped") {
          const userContext = JSON.stringify(
            context.messages.filter((message) => message.role === "user"),
          );
          const helper = ["Alpha", "Beta"].find((name) =>
            userContext.includes(`Check the ${name} result`),
          );
          if (!helper) {
            parentRequests += 1;
            expect(parentRequests).toBeLessThanOrEqual(2);
            if (parentRequests === 2)
              return piResponse(activeModel, [{ type: "text", text: "Both helpers finished." }]);
            return piResponse(activeModel, [
              ...(scenario === "running-shell-stopped"
                ? [
                    {
                      type: "toolCall" as const,
                      id: "running-shell-call",
                      name: "shell",
                      arguments: { command: "synthetic-long-command" },
                    },
                  ]
                : []),
              ...(scenario === "helper-isolation" ? ["Alpha", "Beta"] : ["Alpha"]).map((name) => ({
                type: "toolCall" as const,
                id: `start-${name}`,
                name: "run_subagent",
                arguments: { name, task: `Check the ${name} result and report back.` },
              })),
            ]);
          }
          const call = (helperRequests.get(helper) ?? 0) + 1;
          helperRequests.set(helper, call);
          if (scenario === "helper-isolation" && call === 15)
            return piResponse(activeModel, [{ type: "text", text: `${helper} finished.` }]);
          return piResponse(activeModel, [
            {
              type: "toolCall",
              id: `${helper}-result-${call}`,
              name: "message_user",
              arguments: { message: `${helper} checking ${"again ".repeat(call)}for a result.` },
            },
          ]);
        }
        expect(requests).toBeLessThanOrEqual(31);
        if (scenario === "narrated-results" || scenario === "progress-results") {
          if (requests === 31)
            return piResponse(activeModel, [{ type: "text", text: "Completed narrated checks." }]);
          return piResponse(
            activeModel,
            [
              { type: "text", text: `Checking item ${requests}.` },
              {
                type: "toolCall",
                id: `narrated-${requests}`,
                name: "message_user",
                arguments: { message: `Checking ${requests}.` },
              },
            ],
            true,
          );
        }
        if (scenario.startsWith("productive-batch")) {
          if (requests === 31)
            return piResponse(activeModel, [{ type: "text", text: "Read all thirty documents." }]);
          const calls: ToolCall[] = [
            {
              type: "toolCall",
              id: `document-${requests}`,
              name: "read_file",
              arguments: { path: files[requests - 1] },
            },
            {
              type: "toolCall",
              id: `reference-${requests}`,
              name: "read_file",
              arguments: { path: "notes/reference.md" },
            },
          ];
          return piResponse(
            activeModel,
            scenario.endsWith("fixed-first") ? calls.reverse() : calls,
          );
        }
        if (scenario === "repeated-batch")
          return piResponse(
            activeModel,
            ["first", "second"].map((label) => ({
              type: "toolCall" as const,
              id: `${label}-${requests}`,
              name: "message_user",
              arguments: { message: `${label} checking ${"again ".repeat(requests)}for a result.` },
            })),
          );
        if (runningShell) {
          if (requests === 1)
            return piResponse(activeModel, [
              {
                type: "toolCall",
                id: "running-shell-call",
                name: "shell",
                arguments: { command: "synthetic-long-command" },
              },
            ]);
          if (requests === 2)
            expect(
              context.messages.findLast((message) => message.role === "toolResult"),
            ).toMatchObject({ details: { code: null, running: true } });
          if (scenario !== "running-shell-stopped") {
            releaseShell();
            if (requests > 2) {
              expect(JSON.stringify(context.messages)).toContain(
                scenario === "running-shell-failed" ? "exit code: 2" : "exit code: 0",
              );
            }
            return piResponse(activeModel, [
              {
                type: "text",
                text: requests === 2 ? "Waiting for final exit." : "Command settled.",
              },
            ]);
          }
        }
        if (scenario === "distinct-files" && requests === 31)
          return piResponse(activeModel, [{ type: "text", text: "Saved all thirty files." }]);
        if (requests > 1 && !(runningShell && requests === 2))
          expect(
            context.messages.findLast((message) => message.role === "toolResult"),
          ).toMatchObject({ toolCallId: `result-call-${requests - 1}` });
        return piResponse(activeModel, [
          {
            type: "toolCall",
            id: `result-call-${requests}`,
            name: scenario === "distinct-files" ? "write_file" : "message_user",
            arguments:
              scenario === "distinct-files"
                ? { path: files[requests - 1], content: "saved fixture content" }
                : { message: `Checking ${"again ".repeat(requests)}for a result.` },
          },
        ]);
      } catch (error) {
        providerFailures.push(error);
        throw error;
      }
    };
    models.setProvider(
      createProvider({
        id: model.provider,
        models: [model],
        auth: {
          apiKey: {
            name: "Synthetic result-aware fixture",
            resolve: async () => ({ auth: { apiKey: fixtureKey }, source: "fixture" }),
          },
        },
        api: { stream, streamSimple: stream },
      }),
    );
    let targetRunId: string | undefined;
    let aborted = false;
    let requestsAtAbort: number | undefined;
    const pi = new PiAgentRuntime();
    const scripted = new ScriptedAgentRuntime();
    const executions: string[] = [];
    const runtime: AgentRuntime = {
      describe: () => pi.describe(),
      run(request, context) {
        if (request.runId !== targetRunId) return scripted.run(request, context);
        context?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            requestsAtAbort = requests;
          },
          { once: true },
        );
        const execute = request.executeTool!;
        request.executeTool = (name, args, id, route, observer) => {
          executions.push(id);
          return (async () => {
            if (scenario === "running-shell-stopped" && name === "run_subagent")
              await shellReturned;
            const result = await execute(name, args, id, route, observer);
            if (name === "shell") returnedShell();
            return result;
          })();
        };
        const events = pi.run({ ...request, deferComputerTools: undefined }, context);
        if (scenario === "progress-results")
          return (async function* () {
            for await (const event of events)
              yield event.type === "text"
                ? { type: "progress" as const, text: event.text, activity: false }
                : event;
          })();
        return events;
      },
      abort: (runId) => pi.abort(runId),
    };
    const sandbox = new FakeSandboxProvider();
    const originalRead = sandbox.readFile.bind(sandbox);
    const read = vi
      .spyOn(sandbox, "readFile")
      .mockImplementation(async (computer, filePath, context, options) => {
        if (scenario.startsWith("productive-batch") && context.runId === targetRunId)
          return new TextEncoder().encode(
            filePath.endsWith("reference.md")
              ? "unchanged reference"
              : `new document at ${filePath}`,
          );
        return originalRead(computer, filePath, context, options);
      });
    const originalExecute = sandbox.execute.bind(sandbox);
    const command = vi
      .spyOn(sandbox, "execute")
      .mockImplementation(async function* (computer, request, context) {
        if (!runningShell || context.runId !== targetRunId) {
          yield* originalExecute(computer, request, context);
          return;
        }
        yield { type: "stdout", data: "synthetic command still working\n" };
        let onAbort!: () => void;
        try {
          await Promise.race([
            shellReleased,
            new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(new Error("synthetic command interrupted"));
              if (context.signal.aborted) onAbort();
              else context.signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]);
          yield {
            type: "exit",
            code: scenario === "running-shell-failed" ? 2 : 0,
            terminalStateVerified: true,
          };
        } finally {
          context.signal.removeEventListener("abort", onAbort);
        }
      });
    let audit: ReturnType<typeof vi.spyOn> | undefined;
    let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
    try {
      fixture = await openApp(runtime, {
        sandbox,
        agentRuntime: "pi",
        defaultProvider: model.provider,
        defaultModel: model.id,
        deploymentModelConfigured: true,
        contextStrategy: "current",
        wakeupDriver: "memory",
      });
      audit = vi.spyOn(getLogger(), "info");
      const seeded = await seed(fixture.handles, scenario, "dedicated", async () => {
        await fixture!.handles.awaitIdle?.();
      });
      targetRunId = seeded.run.id;
      await fixture.handles.executor.continueRun(targetRunId, "result-aware-worker");
      expect(providerFailures).toEqual([]);
      const final = await fixture.handles.prisma.run.findUniqueOrThrow({
        where: { id: targetRunId },
      });
      expect(final).toMatchObject({ status: "completed", leaseOwner: null, leaseFence: 1 });
      expect(
        await fixture.handles.prisma.attempt.findMany({ where: { runId: targetRunId } }),
      ).toEqual([
        expect.objectContaining({ status: "completed", fence: 1, finishedAt: expect.any(Date) }),
      ]);
      const messages = await fixture.handles.prisma.message.findMany({
        where: { runId: targetRunId, role: "bot" },
      });
      const blocks = messages.flatMap((message) =>
        MessageBlockSchema.array().parse(message.blocks),
      );
      expect(blocks.some((block) => block.kind === "ask")).toBe(false);
      const steps = blocks.flatMap((block) => (block.kind === "steps" ? block.steps : []));
      const stops = audit.mock.calls.filter(
        ([message, fields]) =>
          message === "run.loop_guard_stopped" && fields?.["run.id"] === targetRunId,
      );
      if (scenario === "narrated-results" || scenario === "progress-results") {
        expect(requests).toBe(31);
        expect(executions).toHaveLength(30);
        expect(stops).toEqual([]);
        expect(
          messages.filter(({ clientNonce }) => clientNonce?.startsWith("user-progress:")),
        ).toHaveLength(3);
        expect(blocks).toContainEqual({
          kind: "text",
          text: expect.stringMatching(/Completed narrated checks\.$/),
        });
        expect(steps.reduce((n, step) => n + (step.outcomes?.succeeded ?? 0), 0)).toBe(30);
      } else if (scenario.startsWith("productive-batch")) {
        expect(requests).toBe(31);
        expect(executions).toHaveLength(60);
        expect(stops).toEqual([]);
        expect(JSON.stringify(blocks)).toContain("Read all thirty documents.");
        expect(steps.reduce((n, step) => n + (step.outcomes?.succeeded ?? 0), 0)).toBe(60);
      } else if (runningShell && scenario !== "running-shell-stopped") {
        expect(requests).toBe(3);
        expect(stops).toEqual([]);
        expect(steps.filter((step) => step.label === "Shell")).toEqual([
          expect.objectContaining({
            count: 1,
            outcomes: scenario === "running-shell-failed" ? { failed: 1 } : { succeeded: 1 },
          }),
        ]);
        expect(JSON.stringify(blocks)).toContain("Command settled.");
      } else if (
        scenario === "repeated-results" ||
        scenario === "helper-results" ||
        scenario === "running-shell-stopped" ||
        scenario === "repeated-batch"
      ) {
        // The first published update and the later budget response are distinct results.
        expect(requests).toBeGreaterThanOrEqual(25);
        if (scenario === "helper-results" || scenario === "running-shell-stopped")
          expect(parentRequests).toBe(1);
        else expect(requests).toBeLessThanOrEqual(scenario === "repeated-batch" ? 29 : 28);
        if (runningShell)
          expect(steps.find((step) => step.label === "Shell")).toMatchObject({
            outcomes: { stopped: 1 },
          });
        expect(aborted).toBe(true);
        // Helpers can have already queued calls while the event consumer persists history.
        // Once the stop aborts the runtime, it must not start another model request.
        expect(requests).toBe(requestsAtAbort);
        expect(JSON.stringify(blocks)).toContain("with the same result 25 times in a row");
        expect(stops).toEqual([
          [
            "run.loop_guard_stopped",
            expect.objectContaining({
              "loop.reason": "repeated_results",
              "loop.count": 25,
              "loop.failures": 0,
            }),
          ],
        ]);
        expect(
          steps.reduce(
            (n, step) =>
              n +
              (step.outcomes?.succeeded ?? 0) +
              (step.outcomes?.failed ?? 0) +
              (step.outcomes?.stopped ?? 0),
            0,
          ),
        ).toBe(steps.reduce((n, step) => n + step.count, 0));
      } else if (scenario === "helper-isolation") {
        expect(parentRequests).toBe(2);
        expect([...helperRequests.entries()].sort()).toEqual([
          ["Alpha", 15],
          ["Beta", 15],
        ]);
        expect(stops).toEqual([]);
        expect(JSON.stringify(blocks)).toContain("Both helpers finished.");
        const completedHelpers = blocks.filter(
          (block) => block.kind === "subagent" && block.status === "completed",
        );
        expect(completedHelpers).toHaveLength(2);
        expect(executions).toHaveLength(30);
      } else {
        expect(requests).toBe(31);
        expect(executions).toHaveLength(30);
        expect(stops).toEqual([]);
        expect(JSON.stringify(blocks)).toContain("Saved all thirty files.");
        expect(steps.reduce((n, step) => n + (step.outcomes?.succeeded ?? 0), 0)).toBe(30);
        const computer = await fixture.handles.prisma.computer.findFirstOrThrow({
          where: { bots: { some: { id: seeded.botId } } },
        });
        expect(computer.homeRevision).toEqual(expect.any(String));
        for (const filePath of [files[0]!, files.at(-1)!]) {
          expect(
            await new LocalAgentHomeStore(fixture.dataDir).readFile(computer.homeKey, filePath, {
              operationId: "result-aware-readback",
              traceId: "result-aware-readback",
              userId: seeded.userId,
              spaceId: seeded.spaceId,
              botId: seeded.botId,
              runId: targetRunId,
              signal: new AbortController().signal,
            }),
          ).toBe("saved fixture content");
        }
      }
      expect(new Set(executions).size).toBe(executions.length);
      const requestCount = requests;
      // A terminal Run cannot be started again by an ordinary wakeup.
      await fixture.handles.executor.continueRun(targetRunId, "second-result-aware-worker");
      expect(requests).toBe(requestCount);
      expect(await fixture.handles.prisma.attempt.count({ where: { runId: targetRunId } })).toBe(1);
    } finally {
      releaseShell();
      returnedShell();
      if (targetRunId) pi.abort(targetRunId);
      await fixture?.close();
      command.mockRestore();
      read.mockRestore();
      audit?.mockRestore();
      if (previousProvider) models.setProvider(previousProvider);
      else models.deleteProvider(model.provider);
      vi.unstubAllEnvs();
    }
  });

  it.each([true, false])("settles loop-guard tools, publishing=%s", async (publishing) => {
    const lateText = "The already-started progress message must reach the linked chat.";
    const fixtureKey = "synthetic-loop-guard-model-key";
    const model: Model<"openai-completions"> = {
      provider: "anthropic",
      id: "synthetic-loop-guard-settlement",
      name: "Synthetic loop guard settlement",
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 1_024,
    };
    vi.stubEnv("PI_DEFAULT_PROVIDER", model.provider);
    vi.stubEnv("PI_DEFAULT_MODEL", model.id);
    vi.stubEnv("ANTHROPIC_API_KEY", fixtureKey);
    const models = modelsForRequest(
      { model: { provider: model.provider, id: model.id, apiKey: fixtureKey } },
      model.provider,
    ) as MutableModels;
    const previousProvider = models.getProvider(model.provider);
    const providerFailures: unknown[] = [];
    let modelRequests = 0;
    let reservations = 0;
    const stream = (activeModel: Model<Api>, context: TranscriptContext) => {
      try {
        modelRequests += 1;
        expect(activeModel.id).toBe(model.id);
        expect(modelRequests).toBeLessThanOrEqual(6);
        if (modelRequests > 1) {
          const previous = context.messages.findLast((message) => message.role === "toolResult");
          expect(previous).toMatchObject({ toolCallId: `repeated-message-${modelRequests - 1}` });
          expect(JSON.stringify(previous)).toContain("message is required");
        }
        const repeated: ToolCall = {
          type: "toolCall",
          id: `repeated-message-${modelRequests}`,
          name: "message_user",
          arguments: { message: "" },
        };
        return piResponse(activeModel, [
          repeated,
          ...(modelRequests === 6
            ? [
                {
                  type: "toolCall" as const,
                  id: "late-progress-message",
                  name: "message_user",
                  arguments: { message: lateText },
                },
              ]
            : []),
        ]);
      } catch (error) {
        providerFailures.push(error);
        throw error;
      }
    };
    models.setProvider(
      createProvider({
        id: model.provider,
        models: [model],
        auth: {
          apiKey: {
            name: "Synthetic loop guard fixture",
            resolve: async () => ({ auth: { apiKey: fixtureKey }, source: "fixture" }),
          },
        },
        api: { stream, streamSimple: stream },
      }),
    );

    let targetRunId: string | undefined;
    const executionScope = new AsyncLocalStorage<string>();
    const lateExecutionId = JSON.stringify(["pi-tool", "main", "late-progress-message"]);
    let enteredLatePublication = () => {};
    const latePublicationEntered = new Promise<void>((resolve) => {
      enteredLatePublication = resolve;
    });
    let releaseLatePublication = () => {};
    const latePublicationReleased = new Promise<void>((resolve) => {
      releaseLatePublication = resolve;
    });
    let observedAbort = () => {};
    const cleanupStarted = new Promise<void>((resolve) => {
      observedAbort = resolve;
    });
    let lateEffectId: string | undefined;
    let enteredLateEffect = () => {};
    const lateEffectEntered = new Promise<void>((resolve) => {
      enteredLateEffect = resolve;
    });
    const db = createDb(process.env.DATABASE_URL!, {
      applicationName: "synthetic-loop-guard-settlement",
    });
    const observedPrisma = db.prisma.$extends({
      query: {
        externalEffect: {
          async create({ args, query }) {
            const effect = await query(args);
            if (
              effect.runId === targetRunId &&
              effect.kind === "message_user" &&
              (effect.request as { message?: unknown }).message === lateText
            ) {
              lateEffectId = effect.id;
              enteredLateEffect();
              if (!publishing) await cleanupStarted;
            }
            return effect;
          },
        },
        run: {
          async updateMany({ args, query }) {
            if (
              publishing &&
              targetRunId &&
              args.where?.id === targetRunId &&
              args.data.status === "completed"
            ) {
              // The sibling is waiting before BEGIN, holding no database lock.
              await latePublicationEntered;
            }
            return query(args);
          },
        },
      },
    });
    let publicationWaiting = false;
    function gateTransactions<T extends object>(client: T): T {
      return new Proxy(client, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          // createApp adds its real secret-persistence extension. Preserve that
          // extension while carrying the same pre-BEGIN gate into its client.
          if (property === "$extends")
            return (...args: unknown[]) => gateTransactions(Reflect.apply(value, target, args));
          if (property !== "$transaction") return value;
          return (...args: unknown[]) => {
            const transact = () => Reflect.apply(value, target, args);
            if (executionScope.getStore() === lateExecutionId && !publicationWaiting) {
              // The real message_user has passed its abort check and is about to
              // publish. Delay before BEGIN, not while holding Run/Thread locks.
              publicationWaiting = true;
              enteredLatePublication();
              return latePublicationReleased.then(transact);
            }
            return transact();
          };
        },
      });
    }
    const controlledPrisma = gateTransactions(observedPrisma) as unknown as PrismaClient;
    const pi = new PiAgentRuntime({
      modelCallObserver: {
        beforeCall() {
          reservations += 1;
          return `loop-guard-reservation-${reservations}`;
        },
        afterCall() {},
      },
    });
    const scripted = new ScriptedAgentRuntime();
    const executions: Array<{ name: string; id: string; args: Record<string, unknown> }> = [];
    const runtime: AgentRuntime = {
      describe: () => pi.describe(),
      run(request, context) {
        if (request.runId !== targetRunId) return scripted.run(request, context);
        context?.signal?.addEventListener("abort", observedAbort, { once: true });
        const execute = request.executeTool;
        if (!execute) throw new Error("The real executor must provide executeTool");
        request.executeTool = (name, args, id, route, observer) => {
          executions.push({ name, id, args: structuredClone(args) });
          return executionScope.run(id, () => execute(name, args, id, route, observer));
        };
        return (async function* () {
          for await (const event of pi.run(
            { ...request, deferComputerTools: undefined },
            context,
          )) {
            if (
              event.type === "tool" &&
              event.executionId === JSON.stringify(["pi-tool", "main", "repeated-message-6"])
            ) {
              // The triggering call event can stop the iterator before its result.
              // Establish the sibling's cancellation boundary before that stop.
              await (publishing ? latePublicationEntered : lateEffectEntered);
            }
            yield event;
          }
        })();
      },
      abort: (runId) => pi.abort(runId),
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), "loop-guard-settlement-"));
    let handles: AppHandles | undefined;
    let executing: Promise<void> | undefined;
    let terminalVisible: Promise<unknown> | undefined;
    try {
      const { createApp } = await import("../../../apps/api/src/app.ts");
      handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        prisma: controlledPrisma,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        runtime,
        contextStrategy: "current",
        wakeupDriver: "memory",
        defaultProvider: model.provider,
        defaultModel: model.id,
        deploymentModelConfigured: true,
        signupsEnabled: "true",
        authUrl: origin,
        webOrigin: origin,
        composio: new ComposioEmulator(),
        encryptionKey: "synthetic-loop-guard-encryption-key",
      });
      const seeded = await seed(handles, "loop guard settlement");
      targetRunId = seeded.run.id;
      await handles.prisma.run.update({
        where: { id: targetRunId },
        data: { trigger: "messaging", startedAt: new Date(Date.now() - 60_000) },
      });
      const identity = await handles.prisma.messagingIdentity.create({
        data: {
          provider: "slack",
          address: randomUUID(),
          userId: seeded.userId,
          spaceId: seeded.spaceId,
          botId: seeded.botId,
          dmThreadId: "slack:synthetic-loop-guard",
        },
      });
      const observer = db.prisma;
      const jobs: JobPublisher = {
        enqueue: vi.fn(async (_job: BackgroundJob) => undefined),
        cancel: async () => undefined,
        close: async () => undefined,
      };
      const mirrorDeps = {
        prisma: observer,
        jobs,
        events: createThreadEvents(observer),
        messaging: new MessagingTeamChatEmulator({ provider: "slack" }),
      };
      executing = handles.executor.continueRun(targetRunId, "loop-guard-worker");
      void executing.catch(() => undefined);
      terminalVisible = wait(async () =>
        expect((await observer.run.findUniqueOrThrow({ where: { id: targetRunId } })).status).toBe(
          "completed",
        ),
      );
      void terminalVisible.catch(() => undefined);
      if (publishing) {
        await wait(() => expect(publicationWaiting).toBe(true)).catch(async (error) => {
          const diagnostic = {
            modelRequests,
            reservations,
            providerFailures: providerFailures.map((failure) =>
              failure instanceof Error ? failure.message : String(failure),
            ),
            executions,
            run: await observer.run.findUnique({
              where: { id: targetRunId },
              select: { status: true, error: true, leaseOwner: true, leaseFence: true },
            }),
            effects: await observer.externalEffect.findMany({
              where: { runId: targetRunId, kind: "message_user" },
              select: { status: true, request: true, result: true },
            }),
          };
          throw new Error(
            `Loop guard publication gate was unreachable: ${JSON.stringify(diagnostic)}`,
            {
              cause: error,
            },
          );
        });
        expect(lateEffectId).toEqual(expect.any(String));
        expect(
          await observer.externalEffect.findUniqueOrThrow({ where: { id: lateEffectId } }),
        ).toMatchObject({
          runId: targetRunId,
          kind: "message_user",
          request: { message: lateText },
        });
        // Old code exposes terminal first; cleanup-first code instead exposes
        // abort while still running. Both paths release the same real tool below.
        await Promise.race([terminalVisible, cleanupStarted]);
        await mirrorMessagingOutbound(mirrorDeps, targetRunId);
        expect(
          await observer.message.count({
            where: { runId: targetRunId, blocks: { equals: [{ kind: "text", text: lateText }] } },
          }),
        ).toBe(0);
        releaseLatePublication();
      } else {
        await cleanupStarted;
        expect(publicationWaiting).toBe(false);
      }
      await executing;
      await terminalVisible;
      expect(providerFailures).toEqual([]);
      expect(modelRequests).toBe(6);
      expect(reservations).toBe(6);
      expect(executions).toHaveLength(7);
      expect(new Set(executions.map((execution) => execution.id)).size).toBe(7);
      expect(executions.filter(({ args }) => args.message === lateText)).toHaveLength(1);
      const final = await observer.run.findUniqueOrThrow({ where: { id: targetRunId } });
      const attempts = await observer.attempt.findMany({ where: { runId: targetRunId } });
      expect(final).toMatchObject({ status: "completed", leaseFence: 1, leaseOwner: null });
      expect(attempts).toEqual([
        expect.objectContaining({ status: "completed", fence: 1, finishedAt: expect.any(Date) }),
      ]);
      const late = await observer.message.findMany({
        where: { runId: targetRunId, blocks: { equals: [{ kind: "text", text: lateText }] } },
      });
      expect(late).toHaveLength(publishing ? 1 : 0);
      const stop = await observer.message.findMany({ where: { runId: targetRunId, role: "bot" } });
      expect(
        stop
          .flatMap((message) => MessageBlockSchema.array().parse(message.blocks))
          .filter((block) => block.kind === "ask"),
      ).toEqual([]);
      expect(
        await observer.externalEffect.findUniqueOrThrow({ where: { id: lateEffectId } }),
      ).toMatchObject(publishing ? { status: "completed" } : { status: "intended", result: null });
      expect(JSON.stringify(stop)).toContain(
        "times in a row without making progress, so I stopped early",
      );

      const fixtureApp = handles;
      const unrelated = await seed(fixtureApp, "unrelated recovery", undefined, async () => {
        // The intro can reach a terminal Run state before releasing its lease.
        // Stop the automatic reconciler before creating the row for the manual one.
        await fixtureApp.awaitIdle?.();
        await fixtureApp.stop();
      });
      const recovery = createJobReconciler({ prisma: observer, jobs });
      await recovery.reconcileOnce();
      const enqueued = vi.mocked(jobs.enqueue).mock.calls.map(([job]) => job);
      for (const job of enqueued) {
        if (job.name === "messaging.deliver" && job.payload.runId === targetRunId)
          await mirrorMessagingOutbound(mirrorDeps, targetRunId);
      }
      // Recovery must see an unacknowledged Run until every admitted message
      // has finished. A premature terminal stamp permanently loses this row.
      expect(
        await observer.messagingOutbound.findMany({
          where: { identityId: identity.id, body: lateText },
        }),
      ).toEqual(
        publishing
          ? [expect.objectContaining({ body: lateText, idempotencyKey: `msg:${late[0]!.id}` })]
          : [],
      );
      expect(
        enqueued.some(
          (job) => job.name === "run.continue" && job.payload.runId === unrelated.run.id,
        ),
      ).toBe(true);
      expect(
        enqueued.some((job) => job.name === "run.continue" && job.payload.runId === targetRunId),
      ).toBe(false);
      expect(await observer.attempt.findMany({ where: { runId: targetRunId } })).toEqual(attempts);
      expect(await observer.run.findUniqueOrThrow({ where: { id: targetRunId } })).toMatchObject({
        ...final,
        messagingMirroredAt: expect.any(Date),
        updatedAt: expect.any(Date),
      });
      expect(mirrorDeps.messaging.sent).toEqual([]);
    } finally {
      enteredLateEffect();
      enteredLatePublication();
      releaseLatePublication();
      if (targetRunId) pi.abort(targetRunId);
      await executing?.catch(() => undefined);
      await terminalVisible?.catch(() => undefined);
      await handles?.stop();
      await db.prisma.$disconnect();
      await db.pool.end();
      if (previousProvider) models.setProvider(previousProvider);
      else models.deleteProvider(model.provider);
      vi.unstubAllEnvs();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("checkpoints dirty Pi work after a loop guard without cancelling workspace export", async () => {
    const filePath = "notes/loop-guard-workspace.txt";
    const fileText = "The stopped Pi turn must retain its actual workspace write.";
    const fixtureKey = "synthetic-loop-guard-workspace-key";
    const model: Model<"openai-completions"> = {
      provider: "anthropic",
      id: "synthetic-loop-guard-workspace",
      name: "Synthetic loop guard workspace",
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 1_024,
    };
    vi.stubEnv("PI_DEFAULT_PROVIDER", model.provider);
    vi.stubEnv("PI_DEFAULT_MODEL", model.id);
    vi.stubEnv("ANTHROPIC_API_KEY", fixtureKey);
    const models = modelsForRequest(
      { model: { provider: model.provider, id: model.id, apiKey: fixtureKey } },
      model.provider,
    ) as MutableModels;
    const previousProvider = models.getProvider(model.provider);
    let requests = 0;
    let reservations = 0;
    const providerFailures: unknown[] = [];
    const stream = (activeModel: Model<Api>, context: TranscriptContext) => {
      try {
        requests += 1;
        expect(activeModel.id).toBe(model.id);
        expect(requests).toBeLessThanOrEqual(7);
        if (requests > 1) {
          const previous = context.messages.findLast((message) => message.role === "toolResult");
          expect(previous).toMatchObject({
            toolCallId: requests === 2 ? "dirty-write" : `dirty-repeat-${requests - 2}`,
          });
          expect(JSON.stringify(previous)).toContain(
            requests === 2 ? filePath : "message is required",
          );
        }
        return piResponse(activeModel, [
          requests === 1
            ? {
                type: "toolCall",
                id: "dirty-write",
                name: "write_file",
                arguments: { path: filePath, content: fileText },
              }
            : {
                type: "toolCall",
                id: `dirty-repeat-${requests - 1}`,
                name: "message_user",
                arguments: { message: "" },
              },
        ]);
      } catch (error) {
        providerFailures.push(error);
        throw error;
      }
    };
    models.setProvider(
      createProvider({
        id: model.provider,
        models: [model],
        auth: {
          apiKey: {
            name: "Synthetic workspace fixture",
            resolve: async () => ({ auth: { apiKey: fixtureKey }, source: "fixture" }),
          },
        },
        api: { stream, streamSimple: stream },
      }),
    );
    const pi = new PiAgentRuntime({
      modelCallObserver: {
        beforeCall() {
          reservations += 1;
          return `dirty-loop-reservation-${reservations}`;
        },
        afterCall() {},
      },
    });
    const scripted = new ScriptedAgentRuntime();
    let targetRunId: string | undefined;
    let releaseFinalResult = () => {};
    const finalResultReleased = new Promise<void>((resolve) => {
      releaseFinalResult = resolve;
    });
    let finalResultHeld = false;
    let heldFinalResult = () => {};
    const finalResultRetained = new Promise<void>((resolve) => {
      heldFinalResult = resolve;
    });
    let runtimeAborted = false;
    const executions: string[] = [];
    const runtime: AgentRuntime = {
      describe: () => pi.describe(),
      run(request, context) {
        if (request.runId !== targetRunId) return scripted.run(request, context);
        context?.signal?.addEventListener(
          "abort",
          () => {
            runtimeAborted = true;
            releaseFinalResult();
          },
          { once: true },
        );
        const execute = request.executeTool;
        if (!execute) throw new Error("The real executor must provide executeTool");
        request.executeTool = (name, args, id, route, observer) => {
          executions.push(id);
          const result = execute(name, args, id, route, observer);
          if (id !== JSON.stringify(["pi-tool", "main", "dirty-repeat-6"])) return result;
          // The actual tool and effect finish normally; retain only its result
          // transport until cleanup, preventing an unrelated eighth model call.
          return result.then(async (value) => {
            finalResultHeld = true;
            heldFinalResult();
            await finalResultReleased;
            return value;
          });
        };
        return (async function* () {
          for await (const event of pi.run(
            { ...request, deferComputerTools: undefined },
            context,
          )) {
            if (
              event.type === "tool" &&
              event.executionId === JSON.stringify(["pi-tool", "main", "dirty-repeat-6"])
            ) {
              await finalResultRetained;
            }
            yield event;
          }
        })();
      },
      abort: (runId) => pi.abort(runId),
    };
    const sandbox = new FakeSandboxProvider();
    const write = vi.spyOn(sandbox, "writeFile");
    const originalExport = sandbox.exportWorkspace.bind(sandbox);
    const exports: Array<{ aborted: boolean; runId?: string }> = [];
    const exported = vi
      .spyOn(sandbox, "exportWorkspace")
      .mockImplementation(async function* (computer, context) {
        if (context.runId === targetRunId) {
          exports.push({ aborted: context.signal.aborted, runId: context.runId });
          context.signal.throwIfAborted();
        }
        yield* originalExport(computer, context);
      });
    let fixture: Awaited<ReturnType<typeof openApp>> | undefined;
    let executing: Promise<void> | undefined;
    try {
      fixture = await openApp(runtime, {
        sandbox,
        agentRuntime: "pi",
        defaultProvider: model.provider,
        defaultModel: model.id,
        deploymentModelConfigured: true,
        contextStrategy: "current",
      });
      const continueRun = fixture.handles.executor.continueRun.bind(fixture.handles.executor);
      const introExecutions: Promise<void>[] = [];
      const intro = vi
        .spyOn(fixture.handles.executor, "continueRun")
        .mockImplementation((...args) => {
          const execution = continueRun(...args);
          introExecutions.push(execution);
          return execution;
        });
      let seeded: Awaited<ReturnType<typeof seed>>;
      try {
        seeded = await seed(fixture.handles, "dirty loop guard", "dedicated", async () => {
          // The intro becomes terminal before its executor releases the computer and
          // starts queued work. Finish that cleanup before inserting the manual Run.
          expect(introExecutions).not.toHaveLength(0);
          await Promise.all(introExecutions);
        });
      } finally {
        intro.mockRestore();
      }
      targetRunId = seeded.run.id;
      executing = fixture.handles.executor.continueRun(targetRunId, "dirty-loop-guard-worker");
      await executing;
      expect(providerFailures).toEqual([]);
      expect(requests).toBe(7);
      expect(reservations).toBe(7);
      expect(executions).toHaveLength(7);
      expect(new Set(executions).size).toBe(7);
      expect(finalResultHeld).toBe(true);
      expect(runtimeAborted).toBe(true);
      const writes = write.mock.calls.filter(([, , context]) => context.runId === targetRunId);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.[1]).toMatchObject({ path: filePath });
      expect(new TextDecoder().decode(writes[0]?.[1].content)).toBe(fileText);
      const run = await fixture.handles.prisma.run.findUniqueOrThrow({
        where: { id: targetRunId },
        select: { status: true, error: true, leaseFence: true, leaseOwner: true },
      });
      const attempts = await fixture.handles.prisma.attempt.findMany({
        where: { runId: targetRunId },
      });
      const computer = await fixture.handles.prisma.computer.findFirstOrThrow({
        where: { bots: { some: { id: seeded.botId } } },
      });
      const disk = await statfs(fixture.dataDir).catch(() => null);
      const checkpointState = JSON.stringify({
        run,
        attempts,
        workspaceSaveFailure: computer.workspaceSaveFailure,
        availableBytes: disk ? Number(disk.bavail) * Number(disk.bsize) : null,
      });
      // Fake is deliberately not the Docker/local-home checkpoint fast path.
      expect(exports, checkpointState).toEqual([{ runId: targetRunId, aborted: false }]);
      expect(run, checkpointState).toMatchObject({
        status: "completed",
        error: null,
        leaseFence: 1,
        leaseOwner: null,
      });
      expect(attempts).toEqual([
        expect.objectContaining({ status: "completed", fence: 1, finishedAt: expect.any(Date) }),
      ]);
      expect(computer).toMatchObject({ kind: "fake", homeRevision: expect.any(String) });
      expect(
        await new LocalAgentHomeStore(fixture.dataDir).readFile(computer.homeKey, filePath, {
          operationId: "dirty-checkpoint-readback",
          traceId: "dirty-checkpoint-readback",
          userId: seeded.userId,
          spaceId: seeded.spaceId,
          botId: seeded.botId,
          runId: targetRunId,
          signal: new AbortController().signal,
        }),
      ).toBe(fileText);
      const messages = await fixture.handles.prisma.message.findMany({
        where: { runId: targetRunId, role: "bot" },
      });
      expect(JSON.stringify(messages)).toContain(
        "times in a row without making progress, so I stopped early",
      );
    } finally {
      heldFinalResult();
      releaseFinalResult();
      if (targetRunId) await pi.abort(targetRunId);
      await executing?.catch(() => undefined);
      await fixture?.close();
      exported.mockRestore();
      write.mockRestore();
      if (previousProvider) models.setProvider(previousProvider);
      else models.deleteProvider(model.provider);
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    "answers new chat independently and preserves background takeover with user control=%s",
    async (userHasScreen) => {
      const prompt = "Reply with the next available step.";
      const reply = "The separate task can continue.";
      const runtime = new ScriptedAgentRuntime();
      const scriptedRun = runtime.run.bind(runtime);
      const runSpy = vi
        .spyOn(runtime, "run")
        .mockImplementation(async function* (request, context) {
          if (request.prompt.startsWith(prompt)) {
            yield { type: "text", text: reply };
            yield { type: "done" };
            return;
          }
          yield* scriptedRun(request, context);
        });
      const f = await openApp(runtime);
      try {
        const { run, cookie, ...identity } = await seed(
          f.handles,
          "background handoff",
          "dedicated",
        );
        const takeoverPrompt = "Take over so I can sign in.";
        const routine = await f.handles.prisma.routine.create({
          data: {
            ...identity,
            name: "Background handoff fixture",
            prompt: takeoverPrompt,
            crons: ["* * * * *"],
            active: false,
          },
        });
        await f.handles.prisma.task.update({
          where: { id: run.taskId },
          data: { prompt: takeoverPrompt },
        });
        await f.handles.prisma.run.update({
          where: { id: run.id },
          data: { trigger: "routine", routineId: routine.id },
        });
        await f.handles.jobs.enqueue(runContinueJob(run.id));
        await wait(async () =>
          expect(
            await f.handles.prisma.run.findUniqueOrThrow({ where: { id: run.id } }),
          ).toMatchObject({ status: "waiting_takeover", leaseOwner: null }),
        );
        await wait(async () =>
          expect(await f.handles.prisma.attempt.findMany({ where: { runId: run.id } })).toEqual([
            expect.objectContaining({
              status: "waiting_takeover",
              finishedAt: expect.any(Date),
            }),
          ]),
        );
        if (userHasScreen) {
          await rpc(f.handles, cookie, "computer/boot", { botId: identity.botId });
          await rpc(f.handles, cookie, "computer/takeover", { botId: identity.botId });
        }
        const oldState = async () => ({
          run: await f.handles.prisma.run.findUniqueOrThrow({ where: { id: run.id } }),
          attempts: await f.handles.prisma.attempt.findMany({
            where: { runId: run.id },
            orderBy: { id: "asc" },
          }),
          effects: await f.handles.prisma.externalEffect.findMany({
            where: { runId: run.id },
            orderBy: { id: "asc" },
          }),
          computer: await f.handles.prisma.computer.findFirstOrThrow({
            where: { bots: { some: { id: identity.botId } } },
          }),
          leases: await f.handles.prisma.computerExecutionLease.findMany({
            where: { botId: identity.botId },
            orderBy: { id: "asc" },
          }),
          cards: await f.handles.prisma.message.findMany({
            where: { runId: run.id },
            orderBy: { seq: "asc" },
          }),
        });
        const before = await oldState();
        const sent = await rpc<{ runId: string }>(f.handles, cookie, "threads/send", {
          botId: identity.botId,
          text: prompt,
          clientNonce: `new-chat-${randomUUID()}`,
        });
        expect(sent.runId).not.toBe(run.id);
        expect(await f.handles.prisma.steeringMessage.count({ where: { runId: run.id } })).toBe(0);
        await wait(async () => {
          expect(
            await f.handles.prisma.run.findUniqueOrThrow({ where: { id: sent.runId } }),
          ).toMatchObject({
            trigger: "user",
            status: "completed",
            botId: identity.botId,
            threadId: identity.threadId,
            userId: identity.userId,
            spaceId: identity.spaceId,
            sourceMessageId: expect.any(String),
          });
        });
        expect(
          await f.handles.prisma.computerExecutionLease.count({ where: { runId: sent.runId } }),
        ).toBe(0);
        const messages = await f.handles.prisma.message.findMany({
          where: { runId: sent.runId, role: "bot" },
        });
        expect(JSON.stringify(messages)).toContain(reply);
        expect(await oldState()).toEqual(before);
      } finally {
        await f.close();
        runSpy.mockRestore();
      }
    },
  );

  it("makes repeated stop calls wait for active work, then resumes the same run", async () => {
    const f = await openApp();
    const observer = createDb(process.env.DATABASE_URL!);
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = () => {};
    const sawAbort = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    let restore = () => {};
    try {
      const seeded = await seed(f.handles, "shutdown handback");
      const original = f.runtime.run.bind(f.runtime);
      const run = vi.spyOn(f.runtime, "run").mockImplementation(async function* (request, context) {
        if (request.runId !== seeded.run.id) {
          yield* original(request, context);
          return;
        }
        context?.signal?.addEventListener("abort", aborted, { once: true });
        started();
        await released;
      });
      restore = () => run.mockRestore();
      await f.handles.jobs.enqueue(runContinueJob(seeded.run.id));
      await entered;
      let firstDone = false;
      let secondDone = false;
      const first = f.handles.stop().then(() => {
        firstDone = true;
      });
      const second = f.handles.stop().then(() => {
        secondDone = true;
      });
      await sawAbort;
      expect(firstDone).toBe(false);
      expect(secondDone).toBe(false);
      release();
      await Promise.all([first, second]);
      expect(
        await observer.prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } }),
      ).toMatchObject({ status: "queued", leaseOwner: null, leaseExpiresAt: null, error: null });
      expect(await observer.prisma.attempt.findMany({ where: { runId: seeded.run.id } })).toEqual([
        expect.objectContaining({ status: "interrupted" }),
      ]);
      expect(
        await observer.prisma.event.count({
          where: { runId: seeded.run.id, type: { in: ["run.failed", "run.cancelled"] } },
        }),
      ).toBe(0);
      restore();
      const recovered = await openApp();
      try {
        await recovered.handles.jobs.enqueue(runContinueJob(seeded.run.id));
        await wait(async () =>
          expect(
            (await observer.prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } })).status,
          ).toBe("completed"),
        );
        expect(
          await observer.prisma.attempt.findMany({
            where: { runId: seeded.run.id },
            orderBy: { fence: "asc" },
          }),
        ).toEqual([
          expect.objectContaining({ status: "interrupted", fence: 1 }),
          expect.objectContaining({ status: "completed", fence: 2 }),
        ]);
      } finally {
        await recovered.close();
      }
    } finally {
      release();
      restore();
      await f.close();
      await observer.prisma.$disconnect();
      await observer.pool.end();
    }
  });
});
