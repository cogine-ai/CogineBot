import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import type { AgentRuntime } from "@rakazo/adapter-kit";
import { ComposioEmulator, FakeSandboxProvider, MessagingTeamChatEmulator } from "@rakazo/adapters";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadMessage } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { AppHandles } from "../../../apps/api/src/app.ts";
import { CORE_BUILTIN_TOOL_NAMES } from "../../adapters/src/builtin-tool-bridge.js";
import { FakeWebProvider } from "../../adapters/src/fake-web.js";
import { modelsForRequest, PiAgentRuntime } from "../../adapters/src/pi-runtime.js";
import { readConnectionApprovalCheckpoint } from "../../adapters/src/run-turn-state.js";
import { restoreTurnCheckpoint, type TurnCheckpoint } from "../../adapters/src/turn-checkpoint.js";
import { discardBotIntroRun } from "./discard-bot-intro.js";
import { sessionCookieHeader } from "./index.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const fixtureKey = "synthetic-checkpoint-pg-model-key";
const instructions = "Keep the checkpoint instruction canary. Never deploy anything.";
const historyText = "Earlier valid history: the checkpoint project is Aurora.";
const prompt = "Save the first file, ask whether to continue, then save the tail file.";
const beforeText = "I saved the first checkpoint file before asking.";
const afterText = "The saved checkpoint work and its tail are complete.";
const choiceLabel = "Continue with the saved files.";
const firstPath = "notes/checkpoint-first.txt";
const tailPath = "notes/checkpoint-tail.txt";
const model: Model<"openai-completions"> = {
  provider: "anthropic",
  id: "synthetic-checkpoint-pg",
  name: "Synthetic checkpoint PG fixture",
  api: "openai-completions",
  baseUrl: "https://models.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 1_024,
};

function response(content: AssistantMessage["content"], activeModel: Model<Api>, cut = false) {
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
    stopReason: cut ? "length" : hasCalls ? "toolUse" : "stop",
    timestamp: 1,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, part] of content.entries()) {
    if (part.type !== "toolCall") continue;
    stream.push({ type: "toolcall_start", contentIndex, partial: message });
    stream.push({ type: "toolcall_end", contentIndex, toolCall: part, partial: message });
  }
  stream.push({ type: "done", reason: message.stopReason, message });
  stream.end(message);
  return stream;
}

function call(id: string, name: string, args: ToolCall["arguments"] = {}): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function toolResult(context: TranscriptContext, id: string) {
  const result = context.messages.findLast(
    (message) => message.role === "toolResult" && message.toolCallId === id,
  );
  if (result?.role !== "toolResult") throw new Error(`Missing actual result ${id}`);
  return result;
}

type ModelStep = (context: TranscriptContext) => AssistantMessage["content"];

type CreatedEffect = { id: string; runId: string; kind: string; request: unknown };

async function fixture(
  steps: ModelStep[],
  options: {
    prompt?: string;
    chatLinked?: boolean;
    withoutTurnCapture?: boolean;
    outputLengthSteps?: number[];
    deploymentModelKey?: string;
    afterEffectCreate?: (effect: CreatedEffect) => Promise<void>;
    releaseEffectBarrier?: () => void;
  } = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "cogine-turn-checkpoint-pg-"));
  vi.stubEnv("PI_DEFAULT_PROVIDER", model.provider);
  vi.stubEnv("PI_DEFAULT_MODEL", model.id);
  vi.stubEnv("ANTHROPIC_API_KEY", fixtureKey);
  const models = modelsForRequest(
    { model: { provider: model.provider, id: model.id, apiKey: fixtureKey } },
    model.provider,
  ) as MutableModels;
  const previousProvider = models.getProvider(model.provider);
  const providerRequests: Array<{ generation: number; context: TranscriptContext }> = [];
  const providerFailures: unknown[] = [];
  let generation = 1;
  let reservations = 0;
  const actualRuntime = () =>
    new PiAgentRuntime({
      modelCallObserver: {
        beforeCall() {
          reservations += 1;
          return `synthetic-reservation-${reservations}`;
        },
        afterCall() {},
      },
    });
  let activeRuntime = actualRuntime();
  const firstRuntime = activeRuntime;
  const runtimeRequests: Array<{ generation: number; runId: string; checkpoint?: string }> = [];
  const actualExecutions: Array<{
    generation: number;
    runId: string;
    name: string;
    executionId: string;
    args: Record<string, unknown>;
  }> = [];
  // These cases exercise Pi checkpoints that contain direct computer tool calls.
  const forwarder: AgentRuntime = {
    describe: () => activeRuntime.describe(),
    run(request, context) {
      if (options.withoutTurnCapture) request.onCheckpoint = undefined;
      runtimeRequests.push({
        generation,
        runId: request.runId,
        checkpoint: request.turnCheckpoint,
      });
      const requestGeneration = generation;
      const executeTool = request.executeTool;
      if (executeTool) {
        request.executeTool = (name, args, executionId, route, observer) => {
          actualExecutions.push({
            generation: requestGeneration,
            runId: request.runId,
            name,
            executionId,
            args: structuredClone(args),
          });
          return executeTool(name, args, executionId, route, observer);
        };
      }
      return activeRuntime.run({ ...request, deferComputerTools: undefined }, context);
    },
    abort: (runId) => activeRuntime.abort(runId),
  };
  const stream = (activeModel: Model<Api>, context: TranscriptContext) => {
    const index = providerRequests.length;
    const step = steps[index];
    providerRequests.push({ generation, context: structuredClone(context) });
    try {
      expect(activeModel.id).toBe(model.id);
      expect(activeModel.provider).toBe(model.provider);
      if (!step) throw new Error("Unexpected additional checkpoint model request");
      return response(step(context), activeModel, options.outputLengthSteps?.includes(index));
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
          name: "Synthetic checkpoint fixture",
          resolve: async () => ({ auth: { apiKey: fixtureKey }, source: "fixture" }),
        },
      },
      api: { stream, streamSimple: stream },
    }),
  );

  let handles: AppHandles | undefined;
  let restoreJobs: (() => void) | undefined;
  const controlledDb = options.afterEffectCreate
    ? createDb(process.env.DATABASE_URL!, {
        applicationName: "synthetic-parallel-approval-checkpoint",
      })
    : undefined;
  // As in the DB race fixtures, the extension preserves real Prisma queries and transactions.
  const controlledPrisma = controlledDb?.prisma.$extends({
    query: {
      externalEffect: {
        async create({ args, query }) {
          const effect = await query(args);
          await options.afterEffectCreate?.(effect);
          return effect;
        },
      },
    },
  }) as unknown as PrismaClient | undefined;
  const sandbox = new FakeSandboxProvider();
  const writes = vi.spyOn(sandbox, "writeFile");
  const close = async () => {
    options.releaseEffectBarrier?.();
    try {
      await handles?.stop();
    } finally {
      try {
        if (!handles) await controlledDb?.prisma.$disconnect();
        await controlledDb?.pool.end();
      } finally {
        restoreJobs?.();
        writes.mockRestore();
        if (previousProvider) models.setProvider(previousProvider);
        else models.deleteProvider(model.provider);
        vi.unstubAllEnvs();
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  };
  try {
    const { createApp } = await import("../../../apps/api/src/app.ts");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      realtimeDatabaseUrl: process.env.DATABASE_URL!,
      ...(controlledPrisma ? { prisma: controlledPrisma } : {}),
      dataDir,
      authUrl: origin,
      webOrigin: origin,
      sandboxProvider: "fake",
      sandbox,
      agentRuntime: "pi",
      runtime: forwarder,
      contextStrategy: "current",
      defaultProvider: model.provider,
      defaultModel: model.id,
      deploymentModelConfigured: true,
      ...(options.deploymentModelKey ? { deploymentModelKey: options.deploymentModelKey } : {}),
      wakeupDriver: "memory",
      signupsEnabled: "true",
      composio: new ComposioEmulator(),
      ...(options.chatLinked
        ? { messaging: new MessagingTeamChatEmulator({ provider: "slack" }) }
        : {}),
      encryptionKey: "synthetic-checkpoint-pg-encryption-key",
    });
    const app = handles;
    const signup = await app.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `checkpoint-${randomUUID()}@example.test`,
        password: "password12",
        name: "Checkpoint fixture",
      }),
    });
    expect(signup.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(signup);
    async function rpc<T>(
      procedure: string,
      input: unknown = {},
      actorCookie = cookie,
    ): Promise<T> {
      const result = await app.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, cookie: actorCookie },
        body: JSON.stringify({ json: input }),
      });
      const body = (await result.json()) as { json: T; error?: { message: string } };
      if (!result.ok || body.error)
        throw new Error(`${procedure}: ${body.error?.message ?? result.status}`);
      return body.json;
    }
    const me = await rpc<{ userId: string; spaceId: string }>("me");
    const botName = `Checkpoint ${randomUUID()}`;
    let botId: string | undefined;
    const published: string[] = [];
    const enqueue = app.jobs.enqueue.bind(app.jobs);
    const jobSpy = vi.spyOn(app.jobs, "enqueue").mockImplementation(async (job) => {
      if (job.name === "run.continue") {
        const target = await app.prisma.run.findUnique({
          where: { id: job.payload.runId },
          select: { botId: true, bot: { select: { name: true, userId: true } } },
        });
        // Match this exact synthetic bot even while bots/create is publishing its intro.
        if (
          target &&
          (botId
            ? target.botId === botId
            : target.bot.userId === me.userId && target.bot.name === botName)
        ) {
          published.push(job.payload.runId);
          return;
        }
      }
      return enqueue(job);
    });
    restoreJobs = () => jobSpy.mockRestore();
    const bot = await rpc<{ id: string }>("bots/create", {
      name: botName,
      title: "",
      description: "",
      instructions,
      notifyOnFinish: false,
    });
    botId = bot.id;
    await discardBotIntroRun(app, cookie, bot.id);
    await app.awaitIdle?.();
    expect(providerRequests).toHaveLength(0);
    if (options.chatLinked) {
      await app.prisma.messagingIdentity.create({
        data: {
          userId: me.userId,
          spaceId: me.spaceId,
          botId: bot.id,
          provider: "slack",
          address: `U-${randomUUID()}`,
        },
      });
    }
    const thread = await app.prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const history = await createThreadMessage(app.prisma, {
      threadId: thread.id,
      role: "user",
      blocks: [{ kind: "text", text: historyText }],
    });
    const sent = await rpc<{ runId: string }>("threads/send", {
      botId: bot.id,
      text: options.prompt ?? prompt,
    });
    expect(published).toContain(sent.runId);
    const key = JSON.stringify(["runtime_checkpoint", sent.runId]);
    const checkpointRow = async () => {
      const row = await app.prisma.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: key },
      });
      expect(row).toMatchObject({
        runId: sent.runId,
        spaceId: me.spaceId,
        kind: "runtime_checkpoint",
        status: "runtime_checkpoint",
      });
      expect(typeof row.result).toBe("string");
      return row;
    };
    return {
      app,
      bot,
      me,
      thread,
      history,
      sent,
      rpc,
      close,
      writes,
      sandbox,
      key,
      providerRequests,
      runtimeRequests,
      actualExecutions,
      checkpointRow,
      get reservations() {
        return reservations;
      },
      async restartRuntime() {
        await app.awaitIdle?.();
        expect(
          await app.prisma.attempt.count({
            where: { runId: sent.runId, status: "running" },
          }),
        ).toBe(0);
        generation += 1;
        activeRuntime = actualRuntime();
        expect(activeRuntime).not.toBe(firstRuntime);
      },
      async continueRun(worker: string) {
        await app.executor.continueRun(sent.runId, worker);
        await app.awaitIdle?.();
        if (providerFailures.length) throw providerFailures[0];
      },
      async answer() {
        const messages = await app.prisma.message.findMany({
          where: { runId: sent.runId, role: "bot" },
          orderBy: { seq: "asc" },
        });
        const cards = messages.flatMap((message) =>
          MessageBlockSchema.array()
            .parse(message.blocks)
            .flatMap((block) => (block.kind === "ask" ? [{ message, block }] : [])),
        );
        expect(cards).toHaveLength(1);
        const card = cards[0]!;
        expect(card.block.status).toBe("pending");
        expect(card.block.actions?.[0]).toEqual({ id: "choice-1", label: choiceLabel });
        await rpc("threads/answer", {
          botId: bot.id,
          runId: sent.runId,
          messageId: card.message.id,
          answer: "choice-1",
        });
      },
      async checkpoint() {
        const row = await checkpointRow();
        return { row, saved: JSON.parse(String(row.result)) as TurnCheckpoint };
      },
      async clientSnapshot() {
        const snapshot = await rpc("threads/get", { botId: bot.id });
        const text = JSON.stringify(snapshot);
        for (const internal of [
          fixtureKey,
          "runtime_checkpoint",
          "effectOccurrences",
          "ownInstructionsBaseline",
        ])
          expect(text).not.toContain(internal);
        return text;
      },
      async assertCalledProjection(name: "shell" | "request_secret") {
        const remaining = new Map<string, number>();
        for (const execution of actualExecutions.filter(
          (item) => item.runId === sent.runId && item.name === name,
        )) {
          const id = JSON.stringify([execution.name, execution.executionId]);
          remaining.set(id, (remaining.get(id) ?? 0) + 1);
        }
        const events = await app.prisma.event.findMany({
          where: {
            runId: sent.runId,
            type: "agent.tool.called",
            payload: { path: ["name"], equals: name },
          },
          select: { runId: true, spaceId: true, payload: true },
        });
        for (const event of events) {
          expect(event).toMatchObject({ runId: sent.runId, spaceId: me.spaceId });
          expect(event.payload).toMatchObject({
            name,
            executionId: expect.any(String),
          });
          const payload = event.payload as { name: string; executionId: string };
          const id = JSON.stringify([payload.name, payload.executionId]);
          const available = remaining.get(id) ?? 0;
          expect(available).toBeGreaterThan(0);
          remaining.set(id, available - 1);
        }
      },
      mainWrites() {
        return writes.mock.calls.filter(([, , context]) => context.runId === sent.runId);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function pausedBatch(context: TranscriptContext): AssistantMessage["content"] {
  expect(getCurrentSystemPrompt(context.messages)).toContain(instructions);
  expect(JSON.stringify(context.messages)).toContain(historyText);
  expect(JSON.stringify(context.messages)).toContain(prompt);
  return [
    { type: "text", text: beforeText },
    call("first-write", "write_file", { path: firstPath, content: "first-once-canary" }),
    // One sequential core tool makes the entire real SDK batch an unstarted-tail checkpoint.
    call("schedule-barrier", "schedule_list"),
    call("pending-question", "ask_user", {
      question: "Should I continue with the saved files?",
      options: [choiceLabel, "Stop."],
    }),
    call("tail-write", "write_file", { path: tailPath, content: "tail-once-canary" }),
  ];
}

describe.skipIf(!enabled)("durable Pi turn checkpoint product execution", () => {
  it.each([1, 2, 3])(
    "masks a %i-character credential prefix in a stored cut answer",
    async (length) => {
      const ordinary = "The report remains saved. Next detail:";
      const prefix = fixtureKey.slice(0, length);
      const raw = `${ordinary} ${prefix}`;
      const masked = `${ordinary} [redacted]`;
      const f = await fixture([() => [{ type: "text", text: raw }]], {
        outputLengthSteps: [0],
        deploymentModelKey: fixtureKey,
      });
      try {
        await f.app.prisma.run.update({
          where: { id: f.sent.runId },
          data: { selfRecoveries: 3 },
        });
        await f.continueRun("recovery-redaction-worker");
        expect(
          await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
        ).toMatchObject({ status: "failed", selfRecoveries: 3 });
        expect(
          await f.app.prisma.message.findMany({
            where: { runId: f.sent.runId, role: "bot" },
            select: { blocks: true },
          }),
        ).toEqual([{ blocks: [{ kind: "text", text: masked }] }]);
        const snapshot = await f.clientSnapshot();
        expect(snapshot).toContain(masked);
        expect(snapshot).not.toContain(raw);
        expect(f.providerRequests).toHaveLength(1);
      } finally {
        await f.close();
      }
    },
  );

  it("keeps the model recovery limit across an interaction resume and stores the cut answer once", async () => {
    const partial = "The remaining file was saved, but";
    const truncatedCall = "truncated-write-must-not-run";
    const f = await fixture(
      [
        () => [call(truncatedCall, "write_file", { path: "never-write.txt", content: "wrong" })],
        (context) => {
          expect(toolResult(context, truncatedCall).isError).toBe(true);
          return pausedBatch(context);
        },
        (context) => {
          expect(
            context.messages
              .filter((message) => message.role === "toolResult")
              .map((message) => message.toolCallId),
          ).toEqual([
            truncatedCall,
            "first-write",
            "schedule-barrier",
            "pending-question",
            "tail-write",
          ]);
          return [{ type: "text", text: partial }];
        },
      ],
      { outputLengthSteps: [0, 2] },
    );
    try {
      await f.app.prisma.run.update({
        where: { id: f.sent.runId },
        data: { selfRecoveries: 2, startedAt: new Date(Date.now() - 60_000) },
      });
      await f.continueRun("recovery-first-worker");
      expect(
        await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
      ).toMatchObject({
        status: "waiting_input",
        selfRecoveries: 3,
        leaseFence: 1,
      });
      expect(await f.clientSnapshot()).toContain(beforeText);
      expect(f.mainWrites()).toHaveLength(1);

      await f.restartRuntime();
      await f.answer();
      await f.continueRun("recovery-resume-worker");
      expect(
        await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
      ).toMatchObject({
        status: "failed",
        selfRecoveries: 3,
        leaseFence: 2,
      });
      expect(f.providerRequests.map(({ generation }) => generation)).toEqual([1, 1, 2]);
      expect(f.reservations).toBe(3);
      expect(f.mainWrites().map(([, file]) => file.path)).toEqual([
        expect.stringContaining(firstPath),
        expect.stringContaining(tailPath),
      ]);
      expect(
        await f.app.prisma.message.count({
          where: {
            runId: f.sent.runId,
            role: "bot",
            blocks: { equals: [{ kind: "text", text: partial }] },
          },
        }),
      ).toBe(1);
      expect(await f.clientSnapshot()).toContain(partial);
      expect(
        await f.app.prisma.externalEffect.findUnique({ where: { idempotencyKey: f.key } }),
      ).toBeNull();
    } finally {
      await f.close();
    }
  });

  it("resumes the same run in a fresh Pi instance without replaying completed effects or losing the sequential tail", async () => {
    const f = await fixture([
      pausedBatch,
      (context) => {
        expect(getCurrentSystemPrompt(context.messages)).toContain(instructions);
        const text = JSON.stringify(context.messages);
        for (const canary of [historyText, prompt, beforeText, choiceLabel])
          expect(text).toContain(canary);
        expect(
          context.messages
            .filter((message) => message.role === "toolResult")
            .map((message) => message.toolCallId),
        ).toEqual(["first-write", "schedule-barrier", "pending-question", "tail-write"]);
        expect(JSON.stringify(toolResult(context, "pending-question").content)).toContain(
          choiceLabel,
        );
        for (const id of ["first-write", "tail-write"])
          expect(toolResult(context, id)).toMatchObject({ isError: false });
        return [{ type: "text", text: afterText }];
      },
    ]);
    try {
      // This case verifies that already-eligible progress survives the pause and restart.
      await f.app.prisma.run.update({
        where: { id: f.sent.runId },
        data: { startedAt: new Date(Date.now() - 60_000) },
      });
      await f.continueRun("checkpoint-first-worker");
      const paused = await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } });
      expect(paused).toMatchObject({ status: "waiting_input", leaseFence: 1, leaseOwner: null });
      const { row, saved } = await f.checkpoint();
      expect(saved).toMatchObject({
        version: 1,
        provider: model.provider,
        model: model.id,
        pendingToolCallId: "pending-question",
        executionMode: "sequential",
        ownInstructionsBaseline: instructions,
      });
      expect(
        saved.messages
          .filter((message) => message.role === "toolResult")
          .map((message) => message.toolCallId),
      ).toEqual(["first-write", "schedule-barrier"]);
      expect(saved.systemPrompt).toContain(instructions);
      expect(saved.historyMessageIds).toContain(f.history.id);
      expect(saved.effectOccurrences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            executionId: JSON.stringify(["pi-tool", "main", "first-write"]),
            occurrence: 0,
          }),
        ]),
      );
      expect(
        saved.effectOccurrences?.every((entry) => Number.isSafeInteger(entry.occurrence)),
      ).toBe(true);
      expect(
        saved.effectOccurrences?.some((entry) => entry.executionId.includes("tail-write")),
      ).toBe(false);
      const firstEffect = await f.app.prisma.externalEffect.findFirstOrThrow({
        where: { runId: f.sent.runId, kind: "write_file" },
      });
      expect(firstEffect.status).toBe("completed");
      expect(f.mainWrites().map(([, file]) => file.path)).toEqual([
        expect.stringContaining(firstPath),
      ]);
      expect(
        [...f.sandbox.boxes.values()]
          .flatMap((box) => [...box.files.keys()])
          .some((file) => file.endsWith(tailPath)),
      ).toBe(false);
      expect(f.providerRequests).toHaveLength(1);
      expect(f.reservations).toBe(1);
      expect(await f.clientSnapshot()).toContain(beforeText);
      expect(
        await f.app.prisma.message.count({
          where: {
            runId: f.sent.runId,
            role: "bot",
            blocks: { equals: [{ kind: "text", text: beforeText }] },
          },
        }),
      ).toBe(1);

      const waitingSnapshot = async () => ({
        run: await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
        task: await f.app.prisma.task.findUniqueOrThrow({ where: { id: paused.taskId } }),
        attempts: await f.app.prisma.attempt.findMany({
          where: { runId: f.sent.runId },
          orderBy: { id: "asc" },
        }),
        effects: await f.app.prisma.externalEffect.findMany({
          where: { runId: f.sent.runId },
          orderBy: { id: "asc" },
        }),
        messages: await f.app.prisma.message.findMany({
          where: { runId: f.sent.runId },
          orderBy: { seq: "asc" },
        }),
        events: await f.app.prisma.event.findMany({
          where: { runId: f.sent.runId },
          orderBy: { seq: "asc" },
        }),
        reservations: f.reservations,
        providerRequests: structuredClone(f.providerRequests),
        runtimeRequests: structuredClone(f.runtimeRequests),
        executions: structuredClone(f.actualExecutions),
        writes: structuredClone(f.mainWrites()),
      });
      expect(paused.wakeAt).toBeNull();
      const unresolved = await waitingSnapshot();
      // A delayed legacy queue delivery must not supply an answer to the saved tool call.
      await f.app.executor.continueRun(f.sent.runId, "checkpoint-stale-queue-worker");
      await f.app.awaitIdle?.();
      expect(await waitingSnapshot()).toEqual(unresolved);

      await f.restartRuntime();
      await f.answer();
      const answered = await f.app.prisma.task.findUniqueOrThrow({ where: { id: paused.taskId } });
      expect(answered.prompt).toBe(`Selected choice choice-1: ${choiceLabel}`);
      await f.continueRun("checkpoint-resume-worker");
      expect(
        await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
      ).toMatchObject({ status: "completed", leaseFence: 2, leaseOwner: null });
      expect(f.providerRequests.map((request) => request.generation)).toEqual([1, 2]);
      expect(f.reservations).toBe(2);
      expect(f.runtimeRequests.filter((request) => request.runId === f.sent.runId)).toEqual([
        { generation: 1, runId: f.sent.runId, checkpoint: undefined },
        { generation: 2, runId: f.sent.runId, checkpoint: row.result },
      ]);
      expect(f.mainWrites().map(([, file]) => file.path)).toEqual([
        expect.stringContaining(firstPath),
        expect.stringContaining(tailPath),
      ]);
      for (const [file, content] of [
        [firstPath, "first-once-canary"],
        [tailPath, "tail-once-canary"],
      ])
        expect(await f.rpc("computer/readFile", { botId: f.bot.id, path: file })).toMatchObject({
          content,
        });
      expect(
        await f.app.prisma.externalEffect.findUnique({ where: { idempotencyKey: f.key } }),
      ).toBeNull();
      const effects = await f.app.prisma.externalEffect.findMany({
        where: { runId: f.sent.runId, kind: "write_file" },
        orderBy: { createdAt: "asc" },
      });
      expect(effects).toHaveLength(2);
      expect(effects[0]).toEqual(firstEffect);
      expect(effects.every((effect) => effect.status === "completed")).toBe(true);
      expect(
        await f.app.prisma.attempt.findMany({
          where: { runId: f.sent.runId },
          orderBy: { fence: "asc" },
          select: { fence: true, status: true, finishedAt: true },
        }),
      ).toEqual([
        { fence: 1, status: "waiting_input", finishedAt: expect.any(Date) },
        { fence: 2, status: "completed", finishedAt: expect.any(Date) },
      ]);
      const events = await f.app.prisma.event.findMany({
        where: { runId: f.sent.runId, type: "agent.tool.called" },
        orderBy: { seq: "asc" },
      });
      expect(events.map((event) => (event.payload as { name: string }).name)).toEqual([
        "write_file",
        "schedule_list",
        "ask_user",
        "write_file",
      ]);
      const commands = await f.rpc<
        Array<{ executionId: string; kind: string; command: string; status: string }>
      >("computer/commands", { botId: f.bot.id });
      expect(
        commands
          .filter((command) => command.kind === "write_file")
          .map(({ executionId, command, status }) => ({ executionId, command, status })),
      ).toEqual([
        {
          executionId: JSON.stringify(["pi-tool", "main", "first-write"]),
          command: firstPath,
          status: "done",
        },
        {
          executionId: JSON.stringify(["pi-tool", "main", "tail-write"]),
          command: tailPath,
          status: "done",
        },
      ]);
      const client = await f.clientSnapshot();
      expect(client.split(beforeText)).toHaveLength(2);
      expect(client).toContain(afterText);
      expect(
        await f.app.prisma.run.count({
          where: {
            botId: f.bot.id,
            status: { in: ["queued", "leased", "running", "waiting_input"] },
          },
        }),
      ).toBe(0);
    } finally {
      await f.close();
    }
  }, 45_000);

  it("fails a saved sequential turn before any new model or tool when its pending tail is disabled", async () => {
    const f = await fixture([pausedBatch]);
    try {
      await f.continueRun("checkpoint-disable-first");
      await f.checkpoint();
      const firstEffect = await f.app.prisma.externalEffect.findFirstOrThrow({
        where: { runId: f.sent.runId, kind: "write_file" },
      });
      await f.rpc("bots/update", { botId: f.bot.id, disabledBuiltinTools: ["write_file"] });
      await f.restartRuntime();
      await f.answer();
      await f.continueRun("checkpoint-disable-resume");
      expect(
        await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
      ).toMatchObject({
        status: "failed",
        leaseFence: 2,
        error: "Saved turn checkpoint could not be restored",
      });
      expect(f.providerRequests).toHaveLength(1);
      expect(f.reservations).toBe(1);
      expect(f.mainWrites().map(([, file]) => file.path)).toEqual([
        expect.stringContaining(firstPath),
      ]);
      expect(
        await f.app.prisma.externalEffect.findUniqueOrThrow({ where: { id: firstEffect.id } }),
      ).toEqual(firstEffect);
      expect(
        await f.app.prisma.externalEffect.findUnique({ where: { idempotencyKey: f.key } }),
      ).toBeNull();
      expect(
        await f.app.prisma.attempt.findMany({
          where: { runId: f.sent.runId },
          orderBy: { fence: "asc" },
          select: { fence: true, status: true },
        }),
      ).toEqual([
        { fence: 1, status: "waiting_input" },
        { fence: 2, status: "failed" },
      ]);
      const client = await f.clientSnapshot();
      expect(client).not.toContain(afterText);
    } finally {
      await f.close();
    }
  }, 45_000);

  it.each([
    {
      label: "unknown version",
      blob: JSON.stringify({ version: 999, privateTranscript: "PRIVATE-BAD-CHECKPOINT-CANARY" }),
    },
    { label: "malformed JSON", blob: "{PRIVATE-BAD-CHECKPOINT-CANARY" },
  ])(
    "fails closed on a present $label checkpoint without a fresh model or tool execution",
    async ({ blob }) => {
      const f = await fixture([]);
      try {
        await f.app.prisma.externalEffect.create({
          data: {
            runId: f.sent.runId,
            spaceId: f.me.spaceId,
            idempotencyKey: f.key,
            kind: "runtime_checkpoint",
            status: "runtime_checkpoint",
            request: {},
            result: blob,
          },
        });
        const retained = await f.app.prisma.externalEffect.create({
          data: {
            runId: f.sent.runId,
            spaceId: f.me.spaceId,
            idempotencyKey: JSON.stringify(["confirmed-fixture-effect", f.sent.runId]),
            kind: "write_file",
            status: "completed",
            request: { path: "confirmed-before-fixture.txt" },
            result: { receipt: "synthetic-confirmed-effect" },
          },
        });
        await f.continueRun("checkpoint-invalid-worker");
        expect(
          await f.app.prisma.run.findUniqueOrThrow({ where: { id: f.sent.runId } }),
        ).toMatchObject({
          status: "failed",
          leaseFence: 1,
          error: "Saved turn checkpoint could not be restored",
        });
        expect(f.providerRequests).toHaveLength(0);
        expect(f.reservations).toBe(0);
        expect(f.mainWrites()).toHaveLength(0);
        expect(f.runtimeRequests.filter((request) => request.runId === f.sent.runId)).toHaveLength(
          0,
        );
        expect(
          await f.app.prisma.event.count({
            where: { runId: f.sent.runId, type: "agent.tool.called" },
          }),
        ).toBe(0);
        expect(
          await f.app.prisma.externalEffect.findMany({ where: { runId: f.sent.runId } }),
        ).toEqual([retained]);
        expect(
          await f.app.prisma.attempt.findMany({
            where: { runId: f.sent.runId },
            select: { fence: true, status: true },
          }),
        ).toEqual([{ fence: 1, status: "failed" }]);
        expect(await f.clientSnapshot()).not.toContain("PRIVATE-BAD-CHECKPOINT-CANARY");
      } finally {
        await f.close();
      }
    },
    45_000,
  );
});

describe.skipIf(!enabled)("Pi trusted-site approval", () => {
  it("persists Always for the saved fetch site in the actor's Space", async () => {
    const url = "https://Docs.EXAMPLE.com:443/report?view=sample";
    const canonicalUrl = "https://docs.example.com/report?view=sample";
    const site = "example.com";
    vi.stubEnv("WEB_PROVIDER", "fake");
    const f = await fixture([() => [call("fresh-site-fetch", "web_fetch", { url })]], {
      prompt: "Read the synthetic report after asking when needed.",
    });
    const fetch = vi.spyOn(FakeWebProvider.prototype, "fetch");
    const runId = f.sent.runId;
    try {
      await f.continueRun("site-approval-first-worker");
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "waiting_input",
      });
      expect(fetch).not.toHaveBeenCalled();
      const effects = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "web_fetch" },
      });
      expect(effects).toEqual([
        expect.objectContaining({
          spaceId: f.me.spaceId,
          status: "intended",
          request: expect.objectContaining({ url: canonicalUrl }),
        }),
      ]);
      const effect = effects[0]!;
      const messages = await f.app.prisma.message.findMany({ where: { runId, role: "bot" } });
      const cards = messages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .flatMap((block) => (block.kind === "ask" ? [{ message, block }] : [])),
      );
      expect(cards).toEqual([
        expect.objectContaining({
          block: expect.objectContaining({
            approvalEffectId: effect.id,
            status: "pending",
            site,
            actions: expect.arrayContaining([{ id: "always", label: `Always allow ${site}` }]),
          }),
        }),
      ]);
      const answer = {
        botId: f.bot.id,
        runId,
        messageId: cards[0]!.message.id,
        answer: "always",
      };
      const required = await f.rpc<{ id: string }>("approvalRules/set", {
        effect: "require_approval",
        matchKind: "site",
        matchValue: "https://docs.example.com",
      });
      await expect(f.rpc("threads/answer", answer)).rejects.toThrow();
      expect(
        await f.app.prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } }),
      ).toMatchObject({ status: "intended" });
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "waiting_input",
      });
      await expect(f.rpc("approvalRules/list")).resolves.toEqual([
        expect.objectContaining({ id: required.id, effect: "require_approval", matchValue: site }),
      ]);
      await f.rpc("approvalRules/remove", { id: required.id });
      await f.rpc("threads/answer", answer);
      expect(
        await f.app.prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } }),
      ).toMatchObject({ status: "approved", request: effect.request });
      const rule = { effect: "always_allow", matchKind: "site", matchValue: site };
      const actorScope = { spaceId: f.me.spaceId, createdByUserId: f.me.userId };
      expect(await f.app.prisma.actionApprovalRule.findMany({ where: actorScope })).toEqual([
        expect.objectContaining({ ...actorScope, ...rule }),
      ]);
      await expect(f.rpc("approvalRules/list")).resolves.toEqual([expect.objectContaining(rule)]);
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "queued",
        leaseFence: 1,
      });
      expect(f.providerRequests).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      try {
        // Later fixtures share this database and reconcile queued work on startup.
        await f.rpc("threads/stop", { botId: f.bot.id });
        expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
          status: "cancelled",
        });
      } finally {
        await f.close();
      }
    }
  }, 45_000);
});

describe.skipIf(!enabled)("Pi connection approval after a checkpoint", () => {
  it.each<{
    name: string;
    accept: boolean;
    decision: "allow" | "deny";
    reopened: boolean;
    interrupted?: "completed" | "executing";
    withoutTurnCapture?: boolean;
  }>([
    { name: "approves the shown request", accept: true, decision: "allow", reopened: false },
    { name: "declines the shown request", accept: false, decision: "allow", reopened: false },
    {
      name: "leaves both requests pending on Deny",
      accept: true,
      decision: "deny",
      reopened: false,
    },
    { name: "leaves a reopened request pending", accept: true, decision: "allow", reopened: true },
    {
      name: "returns the completed receipt without repeating it",
      accept: true,
      decision: "allow",
      reopened: true,
      interrupted: "completed",
    },
    {
      name: "leaves both requests pending if the earlier execution has an unknown outcome",
      accept: true,
      decision: "allow",
      reopened: false,
      interrupted: "executing",
    },
    {
      name: "replays the exact Allow receipt without a transcript",
      accept: true,
      decision: "allow",
      reopened: false,
      withoutTurnCapture: true,
    },
    {
      name: "does not restage a denied request without a transcript",
      accept: true,
      decision: "deny",
      reopened: false,
      withoutTurnCapture: true,
    },
  ])(
    "$name when a newer request arrives",
    async ({ accept, decision, reopened, interrupted, withoutTurnCapture }) => {
      const callId = "reply-to-shown-connection";
      const replayCallId = withoutTurnCapture ? "recover-shown-connection" : callId;
      const steps: ModelStep[] = [
        () => [
          call(callId, "use_tool", { name: "respond_agent_connection", arguments: { accept } }),
        ],
      ];
      if (withoutTurnCapture) {
        steps.push((context) => {
          expect(JSON.stringify(context.messages)).not.toContain("connection_version");
          // A reconstituted model call is not authority to change the approved decision.
          return [
            call(replayCallId, "use_tool", {
              name: "respond_agent_connection",
              arguments: { accept: !accept },
            }),
          ];
        });
      }
      steps.push((context) => {
        const result = toolResult(context, replayCallId);
        const content = result.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("");
        if (decision === "deny") {
          expect(content).toMatch(/denied/i);
        } else if (interrupted === "completed") {
          expect(JSON.parse(content)).toEqual({ ok: true, status: "approved" });
        } else if (interrupted === "executing") {
          expect(JSON.parse(content)).toMatchObject({ uncertain: true });
        } else if (reopened) {
          expect(content).toMatch(
            /no pending connection request|connection request is no longer pending/i,
          );
        } else {
          expect(JSON.parse(content)).toMatchObject({
            ok: true,
            status: accept ? "approved" : "declined",
          });
        }
        return [{ type: "text", text: "The connection request was handled." }];
      });
      const f = await fixture(steps, {
        chatLinked: true,
        withoutTurnCapture,
        prompt: accept ? "Accept the connection request." : "Decline the connection request.",
      });
      const { prisma } = f.app;
      const runId = f.sent.runId;
      try {
        const foreignSignup = await f.app.app.request("/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({
            email: `requester-${randomUUID()}@example.test`,
            password: "password12",
            name: "Requester fixture",
          }),
        });
        expect(foreignSignup.status).toBeLessThan(400);
        const foreignCookie = sessionCookieHeader(foreignSignup);
        const foreign = await f.rpc<{ userId: string; spaceId: string }>("me", {}, foreignCookie);
        expect(foreign.spaceId).not.toBe(f.me.spaceId);
        const scope = { spaceId: foreign.spaceId, userId: foreign.userId };
        async function requestConnection(name: string, updatedAt: Date) {
          const requester = await prisma.bot.create({ data: { ...scope, name, color: "blue" } });
          const address = `U-${randomUUID()}`;
          await prisma.messagingIdentity.create({
            data: { ...scope, botId: requester.id, provider: "slack", address },
          });
          const request = await prisma.agentConnection.create({
            data: {
              requesterBotId: requester.id,
              targetBotId: f.bot.id,
              status: "pending",
              updatedAt,
            },
          });
          return { request, address };
        }
        const shown = await requestConnection("Atlas", new Date("2026-01-01T00:00:00Z"));
        async function approvalCards() {
          const messages = await prisma.message.findMany({ where: { runId, role: "bot" } });
          return messages.flatMap((message) =>
            MessageBlockSchema.array()
              .parse(message.blocks)
              .flatMap((block) =>
                block.kind === "ask" && block.approvalEffectId ? [{ message, block }] : [],
              ),
          );
        }
        await f.continueRun("connection-approval-first-worker");
        const cards = await approvalCards();
        expect(cards).toHaveLength(1);
        const card = cards[0]!;
        expect(card.block).toMatchObject({
          text: `${accept ? "Approve" : "Decline"} connection with “\` Atlas \`”?`,
          detail: `Slack: ${shown.address}`,
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        });
        const effectId = card.block.approvalEffectId!;
        const expectedRequest = {
          accept,
          connection_id: shown.request.id,
          connection_version: 1,
          requester_name: "Atlas",
          requester_address: shown.address,
          requester_provider: "slack",
        };
        expect(
          await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } }),
        ).toMatchObject({
          runId,
          spaceId: f.me.spaceId,
          kind: "respond_agent_connection",
          status: "intended",
          request: expectedRequest,
        });
        const row = await f.checkpointRow();
        const saved = readConnectionApprovalCheckpoint(String(row.result));
        expect(saved?.effectKey).toBe(
          (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } }))
            .idempotencyKey,
        );
        // Older application images call the ordinary parser on the stored bytes.
        expect(() => restoreTurnCheckpoint(String(row.result), model)).toThrow(
          "Unsupported turn checkpoint",
        );
        if (withoutTurnCapture) {
          expect(saved?.transcript).toBeUndefined();
        } else {
          expect(restoreTurnCheckpoint(saved!.transcript!, model).pendingToolCallId).toBe(callId);
        }
        const snapshot = await f.clientSnapshot();
        expect(snapshot).not.toContain(shown.request.id);
        expect(snapshot).not.toContain("connection_version");
        const newer = await requestConnection("Beacon", new Date("2026-01-01T00:00:02Z"));
        if (reopened) {
          await prisma.agentConnection.update({
            where: { id: shown.request.id },
            data: { requestVersion: { increment: 1 }, updatedAt: new Date("2026-01-01T00:00:01Z") },
          });
        }
        const answer = { botId: f.bot.id, runId, messageId: card.message.id, answer: decision };
        if (accept && decision === "allow" && !reopened && !interrupted && !withoutTurnCapture) {
          await expect(f.rpc("threads/answer", { ...answer, answer: "always" })).rejects.toThrow();
          await expect(f.rpc("threads/answer", answer, foreignCookie)).rejects.toThrow();
          expect(await prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
            status: "waiting_input",
            leaseFence: 1,
          });
          expect(
            await prisma.externalEffect.findUniqueOrThrow({ where: { id: effectId } }),
          ).toMatchObject({
            status: "intended",
          });
        }
        await f.restartRuntime();
        await f.rpc("threads/answer", answer);
        if (interrupted) {
          // Simulate a worker that claimed this exact effect before exiting. The
          // completed case models approval followed by a revoke and reopen.
          await prisma.externalEffect.update({
            where: { id: effectId, status: "approved" },
            data: {
              status: interrupted,
              ...(interrupted === "completed" ? { result: { ok: true, status: "approved" } } : {}),
            },
          });
        }
        await f.continueRun("connection-approval-resume-worker");
        expect(await prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
          status: "completed",
          leaseFence: 2,
        });
        expect(f.providerRequests.map(({ generation }) => generation)).toEqual(
          withoutTurnCapture ? [1, 2, 2] : [1, 2],
        );
        expect(f.runtimeRequests.filter((request) => request.runId === runId)[1]).toMatchObject({
          generation: 2,
          checkpoint: saved?.transcript,
        });
        const calls = f.actualExecutions.filter(
          (execution) => execution.runId === runId && execution.name === "respond_agent_connection",
        );
        expect(calls.map(({ generation }) => generation)).toEqual([1, 2]);
        if (withoutTurnCapture) {
          expect(calls[0]?.executionId).not.toBe(calls[1]?.executionId);
        } else {
          expect(calls[0]?.executionId).toBe(calls[1]?.executionId);
        }
        expect(await approvalCards()).toHaveLength(1);
        expect(
          await prisma.externalEffect.findMany({
            where: { runId, kind: "respond_agent_connection" },
          }),
        ).toEqual([
          expect.objectContaining({
            id: effectId,
            request: expectedRequest,
            status:
              decision === "deny"
                ? "denied"
                : interrupted === "executing"
                  ? "uncertain"
                  : "completed",
          }),
        ]);
        expect(
          await prisma.agentConnection.findUniqueOrThrow({ where: { id: shown.request.id } }),
        ).toMatchObject({
          status:
            reopened || decision === "deny" || interrupted === "executing"
              ? "pending"
              : accept
                ? "approved"
                : "declined",
          requestVersion: reopened ? 2 : 1,
        });
        expect(
          await prisma.agentConnection.findUniqueOrThrow({ where: { id: newer.request.id } }),
        ).toMatchObject({
          status: "pending",
          requestVersion: 1,
        });
      } finally {
        try {
          await f.rpc("threads/stop", { botId: f.bot.id });
        } finally {
          await f.close();
        }
      }
    },
    45_000,
  );
});

describe.skipIf(!enabled)("parallel Pi approval checkpoint ownership", () => {
  it("binds the sole card to its saved call and resumes only that approved parallel operation", async () => {
    const commands = [
      "echo checkpoint-parallel-candidate-a",
      "echo checkpoint-parallel-candidate-b",
    ];
    const callIds = ["parallel-shell-a", "parallel-shell-b"];
    const calls = commands.map((command, index) => call(callIds[index]!, "shell", { command }));
    const parallelPrompt = "Run the two synthetic echo commands after owner approval.";
    let runId = "";
    let approvedCallId = "";
    let siblingCallId = "";
    let approvedCommand = "";
    const created: CreatedEffect[] = [];
    let release!: () => void;
    const bothCreated = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture(
      [
        (context) => {
          expect(JSON.stringify(context.messages)).toContain(parallelPrompt);
          return calls;
        },
        (context) => {
          expect(toolResult(context, approvedCallId)).toMatchObject({ isError: false });
          const sibling = toolResult(context, siblingCallId);
          expect(sibling.isError).toBe(true);
          const siblingText = sibling.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          expect(JSON.parse(siblingText)).toMatchObject({ uncertain: true });
          expect(siblingText).toContain("was not replayed");
          return [{ type: "text", text: "Completed only the operation you approved." }];
        },
      ],
      {
        prompt: parallelPrompt,
        async afterEffectCreate(effect) {
          if (effect.runId !== runId || effect.kind !== "shell") return;
          // query(args) has already committed each real intended row. No transaction lock is held.
          created.push(effect);
          await bothCreated;
        },
        releaseEffectBarrier: () => release(),
      },
    );
    runId = f.sent.runId;
    const execute = vi.spyOn(f.sandbox, "execute");
    let firstAttempt: Promise<void> | undefined;
    let firstFailure: unknown;
    try {
      await f.rpc("approvalRules/set", {
        effect: "require_approval",
        matchKind: "tool",
        matchValue: "shell",
      });
      firstAttempt = f.continueRun("parallel-approval-first-worker").catch((error) => {
        firstFailure = error;
      });
      await expect.poll(() => created.length, { timeout: 10_000, interval: 20 }).toBe(2);
      expect(
        created.map((effect) => (effect.request as { command: string }).command).sort(),
      ).toEqual([...commands].sort());
      release();
      await firstAttempt;
      if (firstFailure) throw firstFailure;
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "waiting_input",
        leaseFence: 1,
      });
      const messages = await f.app.prisma.message.findMany({
        where: { runId, role: "bot" },
        orderBy: { seq: "asc" },
      });
      const cards = messages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .flatMap((block) =>
            block.kind === "ask" && block.approvalEffectId ? [{ message, block }] : [],
          ),
      );
      expect(cards).toHaveLength(1);
      const card = cards[0]!;
      expect(card.block.status).toBe("pending");
      const effectsBefore = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "shell" },
        orderBy: { createdAt: "asc" },
      });
      expect(effectsBefore).toHaveLength(2);
      expect(effectsBefore.every((effect) => effect.status === "intended")).toBe(true);
      const approvedEffect = effectsBefore.find(
        (effect) => effect.id === card.block.approvalEffectId,
      );
      expect(approvedEffect).toBeDefined();
      approvedCommand = (approvedEffect!.request as { command: string }).command;
      expect(commands).toContain(approvedCommand);
      approvedCallId = callIds[commands.indexOf(approvedCommand)]!;
      siblingCallId = callIds.find((id) => id !== approvedCallId)!;
      const siblingBefore = effectsBefore.find((effect) => effect.id !== approvedEffect!.id)!;
      const { row, saved } = await f.checkpoint();
      expect(saved).toMatchObject({ executionMode: "parallel", pendingToolCallId: approvedCallId });
      expect(
        saved.messages.flatMap((message) =>
          message.role === "assistant"
            ? message.content.filter((part) => part.type === "toolCall").map((part) => part.id)
            : [],
        ),
      ).toEqual(callIds);
      expect(execute.mock.calls.filter(([, , context]) => context.runId === runId)).toHaveLength(0);
      expect(f.providerRequests).toHaveLength(1);
      expect(f.reservations).toBe(1);
      await f.clientSnapshot();

      await f.restartRuntime();
      await f.rpc("threads/answer", {
        botId: f.bot.id,
        runId,
        messageId: card.message.id,
        answer: "allow",
      });
      expect(
        await f.app.prisma.externalEffect.findUniqueOrThrow({ where: { id: approvedEffect!.id } }),
      ).toMatchObject({ status: "approved" });
      await f.continueRun("parallel-approval-resume-worker");
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "completed",
        leaseFence: 2,
      });
      expect(f.providerRequests.map((request) => request.generation)).toEqual([1, 2]);
      expect(f.reservations).toBe(2);
      expect(f.runtimeRequests.filter((request) => request.runId === runId)[1]).toMatchObject({
        generation: 2,
        checkpoint: row.result,
      });
      const actualShellCalls = execute.mock.calls.filter(
        ([, request, context]) =>
          context.runId === runId && request.argv.some((arg) => commands.includes(arg)),
      );
      expect(actualShellCalls).toHaveLength(1);
      expect(actualShellCalls[0]![1].argv).toContain(approvedCommand);
      expect(
        execute.mock.calls.some(
          ([, request, context]) =>
            context.runId === runId &&
            request.argv.some((arg) => commands.includes(arg) && arg !== approvedCommand),
        ),
      ).toBe(false);
      const computerCommands = await f.rpc<
        Array<{ kind: string; command: string; executionId: string; status: string }>
      >("computer/commands", { botId: f.bot.id });
      expect(computerCommands.filter((command) => command.kind === "shell")).toEqual([
        expect.objectContaining({
          command: approvedCommand,
          status: "done",
          executionId: JSON.stringify(["pi-tool", "main", approvedCallId]),
        }),
      ]);
      const effectsAfter = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "shell" },
      });
      expect(effectsAfter).toHaveLength(2);
      expect(effectsAfter.find((effect) => effect.id === approvedEffect!.id)).toMatchObject({
        status: "completed",
        request: approvedEffect!.request,
      });
      expect(effectsAfter.find((effect) => effect.id === siblingBefore.id)).toEqual(siblingBefore);
      expect(
        await f.app.prisma.externalEffect.findUnique({ where: { idempotencyKey: f.key } }),
      ).toBeNull();
      const finalMessages = await f.app.prisma.message.findMany({ where: { runId, role: "bot" } });
      expect(
        finalMessages
          .flatMap((message) => MessageBlockSchema.array().parse(message.blocks))
          .filter((block) => block.kind === "ask" && block.approvalEffectId),
      ).toHaveLength(1);
      const executionIds = f.actualExecutions
        .filter((execution) => execution.runId === runId && execution.name === "shell")
        .map((execution) => execution.executionId);
      expect(executionIds).toHaveLength(3);
      expect(
        executionIds.filter((id) => id === JSON.stringify(["pi-tool", "main", approvedCallId])),
      ).toHaveLength(2);
      expect(
        executionIds.filter((id) => id === JSON.stringify(["pi-tool", "main", siblingCallId])),
      ).toHaveLength(1);
      await f.assertCalledProjection("shell");
      await f.clientSnapshot();
    } finally {
      release();
      await firstAttempt;
      try {
        await f.close();
      } finally {
        execute.mockRestore();
      }
    }
  }, 45_000);
});

describe.skipIf(!enabled)("parallel Pi protected-input checkpoint ownership", () => {
  it("resumes the selected protected-input call from a legacy direct-tool checkpoint", async () => {
    const labels = ["Synthetic protected credential A", "Synthetic protected credential B"];
    const callIds = ["parallel-protected-a", "parallel-protected-b"];
    const destinations = ["parallel_secret_a", "parallel_secret_b"].map((name) => ({
      name,
      origin: "https://api.example.test",
      auth: { type: "bearer" },
    }));
    const calls = destinations.map((credential, index) =>
      call(callIds[index]!, "request_secret", {
        label: labels[index]!,
        purpose: "api_key",
        credential,
      }),
    );
    let runId = "";
    let selectedCallId = "";
    let siblingCallId = "";
    const syntheticValue = "synthetic-parallel-selected-credential-value";
    const created: CreatedEffect[] = [];
    let release!: () => void;
    const bothCreated = new Promise<void>((resolve) => {
      release = resolve;
    });
    const task =
      "Ask for the two synthetic credentials through protected input; do not submit or use them.";
    const f = await fixture(
      [
        (context) => {
          expect(JSON.stringify(context.messages)).toContain(task);
          return calls;
        },
        (context) => {
          expect(toolResult(context, selectedCallId).isError).toBe(false);
          const selectedText = toolResult(context, selectedCallId)
            .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          expect(JSON.parse(selectedText)).toMatchObject({ saved: true });
          const sibling = toolResult(context, siblingCallId);
          expect(sibling.isError).toBe(true);
          const siblingText = sibling.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          expect(JSON.parse(siblingText)).toMatchObject({ uncertain: true });
          expect(JSON.stringify(context.messages)).not.toContain(syntheticValue);
          return [{ type: "text", text: "Saved only the selected protected credential." }];
        },
      ],
      {
        prompt: task,
        async afterEffectCreate(effect) {
          if (effect.runId !== runId || effect.kind !== "request_secret") return;
          // Both real autocommitted effects reach protected entry, without action-approval rules.
          created.push(effect);
          await bothCreated;
        },
        releaseEffectBarrier: () => release(),
      },
    );
    runId = f.sent.runId;
    const originalCoreNames = new Set(CORE_BUILTIN_TOOL_NAMES);
    const legacyDirectTool = vi
      .spyOn(CORE_BUILTIN_TOOL_NAMES, "has")
      .mockImplementation((name) => name === "request_secret" || originalCoreNames.has(name));
    let firstAttempt: Promise<void> | undefined;
    let firstFailure: unknown;
    try {
      expect(
        await f.app.prisma.actionApprovalRule.count({
          where: { spaceId: f.me.spaceId, createdByUserId: f.me.userId },
        }),
      ).toBe(0);
      firstAttempt = f.continueRun("parallel-protected-first-worker").catch((error) => {
        firstFailure = error;
      });
      await expect.poll(() => created.length, { timeout: 10_000, interval: 20 }).toBe(2);
      expect(created.map((effect) => (effect.request as { label: string }).label).sort()).toEqual(
        [...labels].sort(),
      );
      release();
      await firstAttempt;
      if (firstFailure) throw firstFailure;
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "waiting_input",
        leaseFence: 1,
        leaseOwner: null,
        error: null,
      });
      const messages = await f.app.prisma.message.findMany({
        where: { runId, role: "bot" },
        orderBy: { seq: "asc" },
      });
      const asks = messages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .flatMap((block) => (block.kind === "ask" ? [{ message, block }] : [])),
      );
      expect(asks).toHaveLength(1);
      const card = asks[0]!.block;
      expect(card).toMatchObject({ input: "secret", purpose: "api_key", status: "pending" });
      expect(card.approvalEffectId).toBeUndefined();
      expect(labels).toContain(card.text);
      const selected = labels.indexOf(card.text);
      selectedCallId = callIds[selected]!;
      siblingCallId = callIds.find((id) => id !== selectedCallId)!;
      expect(card.credential).toEqual(destinations[selected]);
      const { row, saved } = await f.checkpoint();
      expect(saved).toMatchObject({
        executionMode: "parallel",
        pendingToolCallId: callIds[selected],
      });
      expect(
        saved.messages.flatMap((message) =>
          message.role === "assistant"
            ? message.content.filter((part) => part.type === "toolCall").map((part) => part.id)
            : [],
        ),
      ).toEqual(callIds);
      const effects = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "request_secret" },
      });
      expect(effects).toHaveLength(2);
      expect(effects.every((effect) => effect.status === "intended")).toBe(true);
      expect(new Set(effects.map((effect) => effect.idempotencyKey)).size).toBe(2);
      expect(effects.map((effect) => effect.id).sort()).toEqual(
        created.map((effect) => effect.id).sort(),
      );
      const selectedEffect = effects.find(
        (effect) => (effect.request as { label: string }).label === card.text,
      );
      expect(selectedEffect?.request).toEqual(calls[selected]!.arguments);
      await expect
        .poll(
          async () => {
            const completions = await f.app.prisma.event.findMany({
              where: { runId, type: "agent.tool.completed" },
              select: { runId: true, spaceId: true, payload: true },
            });
            return completions
              .map((event) => {
                const payload = event.payload as {
                  name: string;
                  executionId: string;
                  outcome: string;
                };
                return {
                  runId: event.runId,
                  spaceId: event.spaceId,
                  name: payload.name,
                  executionId: payload.executionId,
                  outcome: payload.outcome,
                };
              })
              .sort((left, right) => left.executionId.localeCompare(right.executionId));
          },
          { timeout: 10_000, interval: 20 },
        )
        .toEqual(
          callIds
            .map((id) => ({
              runId,
              spaceId: f.me.spaceId,
              name: "request_secret",
              executionId: JSON.stringify(["pi-tool", "main", id]),
              outcome: "paused",
            }))
            .sort((left, right) => left.executionId.localeCompare(right.executionId)),
        );
      expect(
        await f.app.prisma.attempt.findMany({
          where: { runId },
          select: { fence: true, status: true, finishedAt: true },
        }),
      ).toEqual([{ fence: 1, status: "waiting_input", finishedAt: expect.any(Date) }]);
      expect(f.providerRequests).toHaveLength(1);
      expect(f.reservations).toBe(1);
      expect(f.mainWrites()).toHaveLength(0);
      expect(await f.app.prisma.botSecret.count({ where: { botId: f.bot.id } })).toBe(0);
      expect(
        await f.app.prisma.secret.count({
          where: { spaceId: f.me.spaceId, userId: f.me.userId, kind: `run-secret:${runId}` },
        }),
      ).toBe(0);
      await f.clientSnapshot();

      const siblingBefore = effects.find((effect) => effect.id !== selectedEffect!.id)!;
      for (const request of [
        { pendingSecretEffectId: "missing-protected-effect" },
        { pendingSecretEffectId: selectedEffect!.id, capture: "unknown" },
        { pendingSecretEffectId: selectedEffect!.id, capture: "none" },
        { pendingSecretEffectId: selectedEffect!.id, unexpected: true },
      ]) {
        await f.app.prisma.externalEffect.update({ where: { id: row.id }, data: { request } });
        await expect(
          f.rpc("threads/answer", {
            botId: f.bot.id,
            runId,
            messageId: asks[0]!.message.id,
            answer: syntheticValue,
          }),
        ).rejects.toThrow();
        expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
          status: "waiting_input",
          leaseFence: 1,
          error: null,
        });
        expect(await f.app.prisma.botSecret.count({ where: { botId: f.bot.id } })).toBe(0);
        expect(
          await f.app.prisma.externalEffect.findMany({
            where: { runId, kind: "request_secret" },
            orderBy: { id: "asc" },
          }),
        ).toEqual([...effects].sort((left, right) => left.id.localeCompare(right.id)));
        expect(
          (
            await f.app.prisma.message.findUniqueOrThrow({
              where: { id: asks[0]!.message.id },
            })
          ).blocks,
        ).toEqual(asks[0]!.message.blocks);
        expect(f.providerRequests).toHaveLength(1);
      }
      await f.app.prisma.externalEffect.update({
        where: { id: row.id },
        data: {
          request: { pendingSecretEffectId: selectedEffect!.id },
        },
      });
      await f.rpc("threads/answer", {
        botId: f.bot.id,
        runId,
        messageId: asks[0]!.message.id,
        answer: syntheticValue,
      });
      const answeredEffects = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "request_secret" },
      });
      expect(answeredEffects).toHaveLength(2);
      expect(answeredEffects.find((effect) => effect.id === selectedEffect!.id)).toMatchObject({
        status: "approved",
        result: { credentialSaved: destinations[selected] },
      });
      expect(answeredEffects.find((effect) => effect.id === siblingBefore.id)).toEqual(
        siblingBefore,
      );
      expect(row.request).toEqual({ pendingSecretEffectId: selectedEffect!.id });
      const stored = await f.app.prisma.botSecret.findMany({
        where: { userId: f.me.userId, spaceId: f.me.spaceId, botId: f.bot.id },
      });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject(destinations[selected]!);
      expect(stored[0]!.ciphertext).not.toContain(syntheticValue);
      legacyDirectTool.mockRestore();
      await f.restartRuntime();
      await f.continueRun("parallel-protected-resume-worker");
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "completed",
        leaseFence: 2,
        error: null,
      });
      expect(f.providerRequests.map((request) => request.generation)).toEqual([1, 2]);
      expect(f.reservations).toBe(2);
      const completedEffects = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "request_secret" },
      });
      expect(completedEffects).toHaveLength(2);
      expect(completedEffects.find((effect) => effect.id === selectedEffect!.id)).toMatchObject({
        status: "completed",
        request: selectedEffect!.request,
      });
      expect(completedEffects.find((effect) => effect.id === siblingBefore.id)).toEqual(
        siblingBefore,
      );
      expect(
        await f.app.prisma.botSecret.findMany({
          where: { userId: f.me.userId, spaceId: f.me.spaceId, botId: f.bot.id },
        }),
      ).toEqual(stored);
      expect(
        await f.app.prisma.externalEffect.findUnique({ where: { idempotencyKey: f.key } }),
      ).toBeNull();
      const executionIds = f.actualExecutions
        .filter((execution) => execution.runId === runId && execution.name === "request_secret")
        .map((execution) => execution.executionId);
      expect(executionIds).toHaveLength(3);
      expect(
        executionIds.filter((id) => id === JSON.stringify(["pi-tool", "main", selectedCallId])),
      ).toHaveLength(2);
      expect(
        executionIds.filter((id) => id === JSON.stringify(["pi-tool", "main", siblingCallId])),
      ).toHaveLength(1);
      await f.assertCalledProjection("request_secret");
      expect(
        await f.app.prisma.attempt.findMany({
          where: { runId },
          orderBy: { fence: "asc" },
          select: { fence: true, status: true },
        }),
      ).toEqual([
        { fence: 1, status: "waiting_input" },
        { fence: 2, status: "completed" },
      ]);
      const finalMessages = await f.app.prisma.message.findMany({ where: { runId, role: "bot" } });
      expect(
        finalMessages
          .flatMap((message) => MessageBlockSchema.array().parse(message.blocks))
          .filter((block) => block.kind === "ask" && block.input === "secret"),
      ).toEqual([expect.objectContaining({ text: card.text, status: "answered" })]);
      const client = await f.clientSnapshot();
      expect(client).not.toContain(syntheticValue);
      expect(client).not.toContain("pendingSecretEffectId");
    } finally {
      legacyDirectTool.mockRestore();
      release();
      await firstAttempt;
      await f.close();
    }
  }, 45_000);
});

describe.skipIf(!enabled)("parallel Pi helper protected-input ownership", () => {
  it("approves only the selected helper secret request without a resumable helper transcript", async () => {
    const helpers = ["Credential helper A", "Credential helper B"];
    const labels = ["Synthetic helper credential A", "Synthetic helper credential B"];
    const helperCallIds = ["helper-secret-a", "helper-secret-b"];
    const outerCallIds = ["credential-helper-a", "credential-helper-b"];
    const destinations = ["helper_secret_a", "helper_secret_b"].map((name) => ({
      name,
      origin: "https://api.example.test",
      auth: { type: "bearer" },
    }));
    const task = "Ask two helpers for their distinct synthetic API credentials; do not use them.";
    const helperStep: ModelStep = (context) => {
      const system = getCurrentSystemPrompt(context.messages);
      const index = helpers.findIndex((name) => system.includes(`subagent named "${name}"`));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(
        JSON.stringify(context.messages.findLast((message) => message.role === "user")?.content),
      ).toContain(`Request only ${labels[index]} through protected input.`);
      return [
        call(helperCallIds[index]!, "use_tool", {
          name: "request_secret",
          arguments: {
            label: labels[index]!,
            purpose: "api_key",
            credential: destinations[index]!,
          },
        }),
      ];
    };
    let runId = "";
    const created: CreatedEffect[] = [];
    let release!: () => void;
    const bothCreated = new Promise<void>((resolve) => {
      release = resolve;
    });
    const syntheticValue = "synthetic-selected-helper-credential-value";
    const f = await fixture(
      [
        (context) => {
          expect(JSON.stringify(context.messages)).toContain(task);
          return helpers.map((name, index) =>
            call(outerCallIds[index]!, "run_subagent", {
              name,
              task: `Request only ${labels[index]} through protected input.`,
            }),
          );
        },
        helperStep,
        helperStep,
      ],
      {
        prompt: task,
        async afterEffectCreate(effect) {
          if (effect.runId !== runId || effect.kind !== "request_secret") return;
          // Each query has committed its actual effect before either helper may pause.
          created.push(effect);
          await bothCreated;
        },
        releaseEffectBarrier: () => release(),
      },
    );
    runId = f.sent.runId;
    let firstAttempt: Promise<void> | undefined;
    let firstFailure: unknown;
    try {
      firstAttempt = f.continueRun("parallel-helper-secret-worker").catch((error) => {
        firstFailure = error;
      });
      await expect.poll(() => created.length, { timeout: 10_000, interval: 20 }).toBe(2);
      expect(created.map((effect) => (effect.request as { label: string }).label).sort()).toEqual(
        [...labels].sort(),
      );
      release();
      await firstAttempt;
      if (firstFailure) throw firstFailure;
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "waiting_input",
        leaseFence: 1,
        leaseOwner: null,
        error: null,
      });
      const messages = await f.app.prisma.message.findMany({
        where: { runId, role: "bot" },
        orderBy: { seq: "asc" },
      });
      const asks = messages.flatMap((message) =>
        MessageBlockSchema.array()
          .parse(message.blocks)
          .flatMap((block) => (block.kind === "ask" ? [{ message, block }] : [])),
      );
      expect(asks).toHaveLength(1);
      const card = asks[0]!;
      expect(card.block).toMatchObject({ input: "secret", purpose: "api_key", status: "pending" });
      const selectedIndex = labels.indexOf(card.block.text);
      expect(selectedIndex).toBeGreaterThanOrEqual(0);
      expect(card.block.credential).toEqual(destinations[selectedIndex]);
      const effectsBefore = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "request_secret" },
      });
      expect(effectsBefore).toHaveLength(2);
      expect(effectsBefore.every((effect) => effect.status === "intended")).toBe(true);
      const selected = effectsBefore.find(
        (effect) => (effect.request as { label: string }).label === card.block.text,
      )!;
      const siblingBefore = effectsBefore.find((effect) => effect.id !== selected.id)!;
      expect(selected.request).toEqual({
        label: labels[selectedIndex],
        purpose: "api_key",
        credential: destinations[selectedIndex],
      });
      const helperCalls = f.actualExecutions.filter(
        (execution) => execution.runId === runId && execution.name === "request_secret",
      );
      expect(helperCalls).toHaveLength(2);
      expect(helperCalls.map((event) => JSON.parse(event.executionId)[1]).sort()).toEqual(
        outerCallIds.map((id) => JSON.stringify(["pi-tool", "main", id])).sort(),
      );
      expect(helperCalls.map((event) => JSON.parse(event.executionId)[2]).sort()).toEqual(
        [...helperCallIds].sort(),
      );
      expect(
        helperCalls
          .map((execution) => execution.args)
          .sort((left, right) => String(left.label).localeCompare(String(right.label))),
      ).toEqual(
        labels.map((label, index) => ({
          label,
          purpose: "api_key",
          credential: destinations[index],
        })),
      );
      await f.assertCalledProjection("request_secret");
      expect(f.providerRequests).toHaveLength(3);
      expect(f.reservations).toBe(3);
      expect(await f.app.prisma.botSecret.count({ where: { botId: f.bot.id } })).toBe(0);

      // Do not precondition the answer on checkpoint storage: the regression is bulk approval.
      await f.rpc("threads/answer", {
        botId: f.bot.id,
        runId,
        messageId: card.message.id,
        answer: syntheticValue,
      });
      const answered = await f.app.prisma.externalEffect.findMany({
        where: { runId, kind: "request_secret" },
      });
      expect(answered.find((effect) => effect.id === siblingBefore.id)).toEqual(siblingBefore);
      expect(answered.find((effect) => effect.id === selected.id)).toMatchObject({
        status: "approved",
        request: selected.request,
        result: { credentialSaved: destinations[selectedIndex] },
      });
      expect(answered).toHaveLength(2);
      const binding = await f.app.prisma.externalEffect.findUniqueOrThrow({
        where: { idempotencyKey: f.key },
      });
      expect(binding).toMatchObject({
        runId,
        spaceId: f.me.spaceId,
        kind: "runtime_checkpoint",
        status: "runtime_checkpoint",
        result: null,
      });
      expect(binding.request).toEqual({ pendingSecretEffectId: selected.id, capture: "none" });
      const stored = await f.app.prisma.botSecret.findMany({
        where: { userId: f.me.userId, spaceId: f.me.spaceId, botId: f.bot.id },
      });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject(destinations[selectedIndex]!);
      expect(stored[0]!.ciphertext).not.toContain(syntheticValue);
      expect(await f.app.prisma.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        status: "queued",
        leaseFence: 1,
        error: null,
      });
      expect(f.providerRequests).toHaveLength(3);
      expect(f.runtimeRequests.filter((request) => request.runId === runId)).toHaveLength(1);
      expect(f.mainWrites()).toHaveLength(0);
      const client = await f.clientSnapshot();
      expect(client).not.toContain(syntheticValue);
      expect(client).not.toContain("pendingSecretEffectId");
      expect(client).not.toContain('"capture":"none"');
      // Helpers have no full transcript capture; this case deliberately does not resume them.
    } finally {
      release();
      await firstAttempt;
      await f.close();
    }
  }, 45_000);
});
