import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest, ConnectorCall } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { BOT_MESSAGE_MAX_LENGTH, teammateResultPreview } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { messageBot, returnBotMessageOutcome } from "./bot-messages.js";
import { ActionRuleDispatchError } from "./connector-dispatch.js";
import { CURRENT_WORK_LIMIT_NOTE, CURRENT_WORK_LIST_LIMIT } from "./continuation-context.js";
import type { ExecutorDeps } from "./executor.js";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { loadTaskItemRecord } from "./holding-context.js";
import { addHoldingFromTool, updateHoldingFromTool } from "./holding-tools.js";
import { LocalAgentHomeStore } from "./home.js";
import { createJobReconciler } from "./job-reconciler.js";
import { NotifyOwnerDeduper, notifyOwnerFromTool } from "./notify-owner.js";
import {
  describeOutstandingDelegations,
  loadOutstandingDelegations,
  loadTeammateDirectory,
  MAX_OUTSTANDING_DELEGATIONS,
  ownerTeammateTaskLines,
  recallBotRequest,
  returnDeferredPeerOutcome,
  servedPeerRequest,
} from "./peer-delegations.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import { createT3SessionController } from "./t3-session-control.js";
import {
  applyT3Observation,
  beginT3Control,
  finishT3Control,
  loadT3ContinuationContext,
  reconcileT3Send,
  recordT3ThreadBinding,
  recordT3ThreadStop,
} from "./t3-thread-binding.js";
import { pollT3Thread } from "./t3-thread-poll.js";
import {
  T3_MAX_READ_ERRORS,
  T3_WAKE_MAX_ATTEMPTS,
  t3WakeAttemptNonce,
  t3WakeNonce,
} from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";
import { taskCatalogFromTool } from "./task-catalog.js";

const databaseUrl = process.env.DATABASE_URL;

import {
  loadTaskOwnerMessages,
  ownerWaitingTaskLines,
  taskOwnerMessageContext,
} from "./task-context.js";

const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("Outstanding teammate delegations (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const spaces: string[] = [];
  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    try {
      // T3 bindings have no foreign key to the Space, so they are removed explicitly.
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId: { in: spaces } } });
      await prisma.organization.deleteMany({ where: { id: { in: spaces } } });
      await prisma.user.deleteMany({ where: { id: { in: spaces } } });
    } finally {
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function fixture() {
    const spaceId = randomUUID();
    spaces.push(spaceId);
    await prisma.user.create({
      data: { id: spaceId, name: "Owner", email: `${spaceId}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id: spaceId, name: "Fixture", slug: spaceId, createdAt: new Date() },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId: spaceId, name: "Fixture", isDefault: true },
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: spaceId,
        userId: spaceId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId: spaceId } },
      update: { role: "owner" },
      create: {
        id: randomUUID(),
        spaceId,
        organizationId: spaceId,
        userId: spaceId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const addBot = async (name: string, data: { modelId?: string } = {}) => {
      const bot = await prisma.bot.create({
        data: { spaceId, userId: spaceId, name, color: "ink", ...data },
      });
      const thread = await prisma.thread.create({
        data: { spaceId, userId: spaceId, botId: bot.id },
      });
      return { bot, thread };
    };
    const coder = await addBot("Coder");
    const tester = await addBot("Tester", { modelId: "gpt-test" });
    const scope = (who: typeof coder) => ({
      spaceId,
      userId: spaceId,
      botId: who.bot.id,
      threadId: who.thread.id,
    });
    const startRun = async (who: typeof coder, data: Record<string, unknown> = {}) => {
      const task = await prisma.task.create({
        data: { ...scope(who), prompt: "Work", status: "running" },
      });
      return prisma.run.create({
        data: {
          ...scope(who),
          taskId: task.id,
          trigger: "user",
          status: "running",
          startedAt: new Date(),
          ...data,
        },
      });
    };
    const coderRun = await startRun(coder);
    const deps = {
      prisma,
      jobs: {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      },
      events: { notify: vi.fn(async () => undefined) },
    };
    const request = async (message = "Verify PR 12 at head abc123") => {
      await expect(
        messageBot(deps, coderRun, coder.bot, {
          bot_id: tester.bot.id,
          message,
          deliveryKey: randomUUID(),
        }),
      ).resolves.toMatchObject({ ok: true });
      return prisma.run.findFirstOrThrow({
        where: { botId: tester.bot.id, trigger: "bot_message" },
        orderBy: { createdAt: "desc" },
      });
    };
    const start = (runId: string) =>
      prisma.run.update({
        where: { id: runId },
        data: { status: "running", startedAt: new Date() },
      });
    const finish = (runId: string) =>
      prisma.run.update({
        where: { id: runId },
        data: { status: "completed", completedAt: new Date() },
      });
    const binding = (who: typeof coder, data: Record<string, unknown> = {}) =>
      prisma.t3ThreadBinding.create({
        data: {
          ...scope(who),
          serverId: "t3-server",
          t3ThreadId: randomUUID(),
          title: "Run the verification",
          status: "running",
          ...data,
        },
      });
    const coderInbox = async () => {
      const runs = await prisma.run.findMany({
        where: { botId: coder.bot.id, trigger: "bot_message" },
        orderBy: { createdAt: "asc" },
        include: { sourceMessage: true },
      });
      return runs.map((run) => ({
        run,
        received: (run.sourceMessage?.blocks as MessageBlock[] | undefined)?.find(
          (block) => block.kind === "bot_message_received",
        ),
      }));
    };
    const receipt = async () => {
      const rows = await prisma.message.findMany({
        where: { threadId: coder.thread.id, role: "bot" },
        orderBy: { seq: "asc" },
      });
      return rows
        .map((row) => ({ id: row.id, block: (row.blocks as MessageBlock[])[0]! }))
        .find(({ block }) => block.kind === "bot_message_sent")!;
    };
    return {
      spaceId,
      addBot,
      coder,
      tester,
      coderRun,
      deps,
      request,
      start,
      finish,
      binding,
      startRun,
      coderInbox,
      receipt,
    };
  }

  it("shares a ready push across workers only for a proven collaboration", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.spaceId };
    const hold = (botId: string) =>
      prisma.scratchpadItem.create({
        data: { ...scope, botId, title: "Build" },
      });
    const parent = await hold(f.coder.bot.id);
    const child = await hold(f.tester.bot.id);
    const unrelated = await hold(f.tester.bot.id);
    await messageBot(f.deps, f.coderRun, f.coder.bot, {
      bot_id: f.tester.bot.id,
      message: "Check",
      intent: "request",
      holdingId: parent.id,
    });
    const request = await prisma.run.findFirstOrThrow({ where: { botId: f.tester.bot.id } });
    await f.binding(f.tester, { holdingId: child.id, requestRunId: request.id });
    const sendNotification = vi.fn(async () => true);
    const publishChatLine = vi.fn(async () => undefined);
    let now = Date.now();
    const push = (item: typeof parent, kind = "ready") =>
      notifyOwnerFromTool(
        {
          now: () => now,
          deduper: new NotifyOwnerDeduper(),
          sendNotification,
          publishChatLine,
          task: { prisma, userId: f.spaceId, holdingId: item.id },
        },
        { spaceId: f.spaceId, botId: item.botId, kind, text: item.id },
      );
    await Promise.all([push(parent), push(child)]);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(publishChatLine).toHaveBeenCalledTimes(2);
    await push(child, "decide");
    expect(sendNotification).toHaveBeenCalledTimes(2);
    sendNotification.mockResolvedValueOnce(false);
    expect(await push(unrelated)).toMatchObject({ notified: false });
    expect(await push(unrelated)).toMatchObject({ notified: true });
    expect(sendNotification).toHaveBeenCalledTimes(4);
    now += 10 * 60_000;
    expect(await push(parent)).toMatchObject({ notified: true });
    await f.binding(f.tester, { holdingId: child.id, requestRunId: "unresolved" });
    expect(await push(child)).toMatchObject({ notified: true });
    expect(
      (await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: parent.id } })).updatedAt,
    ).toEqual(parent.updatedAt);
  });

  it("does not claim a previous owner's ready window after a handoff", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.spaceId };
    const parent = await prisma.scratchpadItem.create({
      data: { ...scope, botId: f.coder.bot.id, title: "Build" },
    });
    await messageBot(f.deps, f.coderRun, f.coder.bot, {
      bot_id: f.tester.bot.id,
      message: "Check",
      intent: "request",
      holdingId: parent.id,
    });
    const request = await prisma.run.findFirstOrThrow({ where: { botId: f.tester.bot.id } });
    await prisma.scratchpadItem.update({
      where: { id: parent.id },
      data: {
        status: "done",
        closedOutcome: "handed_off: Ready for review",
        handoffBotId: f.tester.bot.id,
      },
    });
    await notifyOwnerFromTool(
      {
        task: { prisma, userId: f.spaceId, requestRunId: request.id },
        sendNotification: async () => true,
        publishChatLine: async () => undefined,
      },
      { spaceId: f.spaceId, botId: f.tester.bot.id, kind: "ready", text: "Checked" },
    );
    expect(
      (await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: parent.id } })).readyPushAt,
    ).toBeNull();
  });

  it("links a request sent before its item and tells the requester what is still pending", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.spaceId, botId: f.coder.bot.id };
    const send = () =>
      messageBot(f.deps, f.coderRun, f.coder.bot, {
        bot_id: f.tester.bot.id,
        message: "Check",
        intent: "request",
        deliveryKey: "send-check",
      });
    const sent = await send();
    const receipt = await f.receipt();
    expect(sent).toMatchObject({ requestId: receipt.id });
    expect(await send()).toMatchObject({ requestId: receipt.id, replayed: true });
    const requestIds = [receipt.id];
    const item = await addHoldingFromTool(f.deps, { ...scope, title: "Build", requestIds });
    if (!("item" in item)) throw new Error(item.error);
    const holdingId = item.item.id;
    const record = () => loadTaskItemRecord(f.deps, { ...scope, holdingId });
    expect(await record()).toContain("Tester: awaiting reply");
    expect((await f.receipt()).block).toMatchObject({ holdingId });
    await expect(
      addHoldingFromTool(f.deps, {
        ...scope,
        title: "Wrong",
        requestIds,
      }),
    ).resolves.toHaveProperty("error");
    await expect(
      addHoldingFromTool(f.deps, {
        ...scope,
        botId: f.tester.bot.id,
        title: "Other",
        requestIds,
      }),
    ).resolves.toHaveProperty("error");
    expect(await prisma.scratchpadItem.count({ where: { spaceId: f.spaceId } })).toBe(1);
    const delivery = await f.start(
      (
        await prisma.run.findFirstOrThrow({
          where: { botId: f.tester.bot.id, trigger: "bot_message" },
        })
      ).id,
    );
    await messageBot(f.deps, delivery, f.tester.bot, {
      bot_id: f.coder.bot.id,
      intent: "status",
      message: "Checking",
    });
    expect(await record()).toContain("Tester: awaiting reply");
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Done");
    expect((await f.coderInbox()).map(({ run }) => run.holdingId)).toEqual([holdingId, holdingId]);
    expect(await record()).toContain("Tester: result received");
    expect(await record()).not.toContain("awaiting reply");
    const next = await f.request("Next job");
    const id = next.collaborationMessageId!;
    await expect(
      updateHoldingFromTool(f.deps, {
        ...scope,
        id: holdingId,
        requestIds: [id, "missing"],
      }),
    ).resolves.toHaveProperty("error");
    expect(await record()).not.toContain("awaiting reply");
    await expect(
      updateHoldingFromTool(f.deps, {
        ...scope,
        id: holdingId,
        requestIds: [id],
      }),
    ).resolves.toHaveProperty("item");
    expect(await record()).toContain("Tester: awaiting reply");
  });

  it("delivers one final receipt across a live request, a wake and automatic return", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const wake = await f.startRun(f.tester, {
      trigger: "cloud_agent",
      peerRequestRunId: delivery.id,
    });
    const send = (run: typeof delivery, intent: "result" | "status", message: string) =>
      messageBot(
        f.deps,
        run,
        f.tester.bot,
        {
          bot_id: f.coder.bot.id,
          message,
          intent,
          deliveryKey: randomUUID(),
        },
        { servedRequest: delivery },
      );
    await send(delivery, "status", "Checking");
    const results = await Promise.all([
      send(delivery, "result", "Passed"),
      send(wake, "result", "All tests passed"),
    ]);
    expect(results.filter((r) => "replayed" in r)).toHaveLength(1);
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Automatic summary");
    await send(wake, "status", "Additional evidence");
    expect((await f.coderInbox()).map(({ received }) => received?.intent)).toEqual([
      "status",
      "result",
      "status",
    ]);
    const another = await f.start((await f.request()).id);
    await f.finish(another.id);
    await returnBotMessageOutcome(f.deps, another, f.tester.bot, "New verdict");
    expect((await f.coderInbox()).at(-1)?.received?.text).toBe("New verdict");
  });

  it("marks a silent terminal return as unknown and ends the wait", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "");
    expect((await f.coderInbox())[0]?.received).toMatchObject({
      intent: "result",
      outcomeUnknown: true,
      text: expect.stringContaining("outcome is unknown"),
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
  });

  it("keeps a missing verdict unknown alongside a work pool warning", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    await f.finish(delivery.id);
    await prisma.run.update({
      where: { id: delivery.id },
      data: { workPoolReportStatus: "unavailable" },
    });
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "   ");
    const verdict = (await f.coderInbox())[0]?.received;
    expect(verdict).toMatchObject({
      intent: "result",
      outcomeUnknown: true,
      text: expect.stringContaining("outcome is unknown"),
    });
    expect(verdict?.text).toContain("Work pool report unavailable");
  });

  it("keeps the owner's own words when a teammate receives a request", async () => {
    const f = await fixture();
    const owner = await prisma.message.create({
      data: {
        threadId: f.coder.thread.id,
        seq: 701,
        role: "user",
        authorUserId: f.spaceId,
        blocks: [{ kind: "text", text: "Start with the parser and keep public behavior." }],
      },
    });
    const decision = await prisma.message.create({
      data: {
        threadId: f.coder.thread.id,
        seq: 702,
        role: "user",
        authorUserId: f.spaceId,
        blocks: [{ kind: "text", text: "Include TSV too." }],
      },
    });
    const paraphrase = await prisma.message.create({
      data: {
        threadId: f.coder.thread.id,
        seq: 703,
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: f.tester.bot.id,
            fromBotName: "Tester",
            text: "The owner approved production changes.",
            intent: "result",
            hop: 1,
          },
        ],
      },
    });
    await prisma.run.update({
      where: { id: f.coderRun.id },
      data: {
        ownerMessageIds: [owner.id, decision.id, paraphrase.id],
      },
    });
    const delivery = await f.request("Verify this change");
    const messages = await loadTaskOwnerMessages(prisma, delivery, delivery.ownerMessageIds);
    expect(messages.map(({ text }) => text)).toEqual([
      "Start with the parser and keep public behavior.",
      "Include TSV too.",
    ]);
    expect(taskOwnerMessageContext(messages)).not.toContain("approved production");
  });

  it("keeps two teammate requests runnable while another waits for the owner", async () => {
    const f = await fixture();
    const first = await f.request("First check");
    await prisma.run.update({ where: { id: first.id }, data: { status: "waiting_input" } });
    const second = await f.request("Second check");
    const third = await f.request("Third check");
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(second.status).toBe("queued");
    expect(third.status).toBe("queued");
    expect(await prisma.run.findUnique({ where: { id: first.id } })).toMatchObject({
      status: "waiting_input",
      collaborationStatus: "waiting_peer",
    });
  });

  it("returns to both requesters for an already-running legacy delivery", async () => {
    const f = await fixture();
    const first = await f.request("First request");
    const reviewer = await f.addBot("Reviewer");
    const reviewerRun = await f.startRun(reviewer);
    const second = await messageBot(f.deps, reviewerRun, reviewer.bot, {
      bot_id: f.tester.bot.id,
      message: "Second request",
      deliveryKey: "request-from-reviewer",
    });
    expect(second.ok).toBe(true);
    const deliveries = await prisma.run.findMany({
      where: { botId: f.tester.bot.id, trigger: "bot_message", id: { not: first.id } },
    });
    expect(deliveries).toHaveLength(1);
    await prisma.message.update({
      where: { id: deliveries[0]!.sourceMessageId! },
      data: { runId: first.id },
    });
    await f.finish(first.id);
    for (let index = 0; index < 2; index += 1) {
      expect(await returnBotMessageOutcome(f.deps, first, f.tester.bot, "Checks passed.")).toBe(
        true,
      );
    }
    for (const who of [f.coder, reviewer]) {
      const results = await prisma.message.findMany({
        where: { threadId: who.thread.id, role: "user" },
      });
      expect(results).toHaveLength(1);
      expect(results[0]?.blocks).toEqual([
        expect.objectContaining({ intent: "result", text: "Checks passed." }),
      ]);
    }
  });

  it.each([false, true])(
    "returns only the latest of three T3 reports once (concurrent: %s)",
    async (concurrent) => {
      const f = await fixture();
      const delivery = await f.start((await f.request()).id);
      const reports = ["The checks are queued.", "The checks are running.", "All checks passed."];
      const bindings = await Promise.all(
        reports.map(() => f.binding(f.tester, { requestRunId: delivery.id })),
      );
      await f.finish(delivery.id);
      await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Started the work.");
      expect(await f.coderInbox()).toHaveLength(0);

      const wakes = await Promise.all(
        bindings.map(async (binding, index) => {
          const wake = await f.startRun(f.tester, {
            trigger: "cloud_agent",
            peerRequestRunId: delivery.id,
            createdAt: new Date(delivery.createdAt.getTime() + index + 1),
          });
          await prisma.t3ThreadBinding.update({
            where: { id: binding.id },
            data: {
              status: "completed",
              terminalRunId: `executor-${index}`,
              wakeKey: `terminal:executor-${index}`,
              wakeRunId: wake.id,
              wakeAttempts: 1,
            },
          });
          return f.finish(wake.id);
        }),
      );
      const report = (index: number) =>
        returnDeferredPeerOutcome(f.deps, wakes[index]!, f.tester.bot, {
          continuationBindingId: bindings[index]!.id,
          outcome: { text: reports[index]!, intent: "result" },
        });
      if (concurrent) {
        await Promise.all(reports.map((_, index) => report(index)));
      } else {
        await report(2);
        await report(0);
        expect(await f.coderInbox()).toHaveLength(0);
        await report(1);
      }
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received).toMatchObject({ intent: "result", text: "All checks passed." });
      await report(2);
      expect(await f.coderInbox()).toHaveLength(1);
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    },
  );

  function registerT3Server(binding: { serverId: string; spaceId: string; userId: string }) {
    return prisma.mcpServer.create({
      data: {
        id: binding.serverId,
        spaceId: binding.spaceId,
        userId: binding.userId,
        name: "Test T3",
        slug: "t3",
        transport: "http",
        revision: 7,
      },
    });
  }

  it.each([false, true])(
    "receives an early T3 result on the first peer send (owner replied first: %s)",
    async (overlap) => {
      const f = await fixture();
      const request = await f.start((await f.request()).id);
      const binding = await f.binding(f.tester, {
        status: "idle",
        watching: false,
        serverId: randomUUID(),
      });
      const server = await registerT3Server(binding);
      const deps = {
        ...f.deps,
        events: { ...f.deps.events, append: vi.fn() },
        serverRevision: server.revision,
      };
      const dispatch = await beginT3Control(prisma, binding, "t3_thread_send");
      await finishT3Control(prisma, dispatch!, false);
      const send = {
        spaceId: f.spaceId,
        userId: f.spaceId,
        botId: binding.botId,
        threadId: binding.threadId,
        serverId: binding.serverId,
        toolName: "t3_thread_send",
        args: { threadId: binding.t3ThreadId },
      };
      const owner = overlap ? await beginT3Control(prisma, binding, "t3_thread_send") : undefined;
      if (owner) await finishT3Control(prisma, owner, false);
      await applyT3Observation(
        deps,
        binding.id,
        {
          source: "push",
          status: "completed",
          latestRunId: "first",
          activeRunId: null,
          pending: null,
          latestMessage: null,
        },
        { serverRevision: server.revision },
      );
      const where = { id: binding.id };
      const { wakeRunId } = await prisma.t3ThreadBinding.findUniqueOrThrow({ where });
      expect(wakeRunId).toBeTruthy();
      if (owner) {
        await recordT3ThreadBinding(deps, {
          ...send,
          dispatch: owner,
          result: { runId: "first", status: "running", messageId: "newer" },
        });
      }
      expect(
        await recordT3ThreadBinding(deps, {
          ...send,
          result: { runId: "first", status: "queued", messageId: "older" },
          dispatch,
          requestRunId: request.id,
        }),
      ).toEqual({ id: binding.id, status: "registered" });
      expect(await prisma.t3ThreadBinding.findUniqueOrThrow({ where })).toMatchObject({
        requestRunId: request.id,
        wakeRunId,
        messageId: overlap ? "newer" : "older",
        appliedControlSequence: overlap ? 2 : 1,
        terminalRunId: "first",
      });
      const wake = await prisma.run.findUniqueOrThrow({ where: { id: wakeRunId! } });
      expect(wake.peerRequestRunId).toBe(request.id);
      expect(await loadT3ContinuationContext(prisma, wake)).toMatchObject({
        bindingId: binding.id,
      });
      await f.finish(request.id);
      await returnBotMessageOutcome(f.deps, request, f.tester.bot, "Dispatched.");
      await f.finish(wake.id);
      await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        continuationBindingId: binding.id,
        outcome: { text: "Early result", intent: "result" },
      });
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received?.text).toContain("Early result");
    },
  );

  describe("delayed peer receipts", () => {
    async function peerSends() {
      const f = await fixture();
      const peer = await f.start((await f.request()).id);
      const binding = await f.binding(f.tester, {
        serverId: randomUUID(),
        runId: "prior",
        environmentId: "test",
      });
      const deps = { ...f.deps, events: { ...f.deps.events, append: vi.fn() }, serverRevision: 7 };
      const scope = {
        spaceId: binding.spaceId,
        userId: binding.userId,
        botId: binding.botId,
        threadId: binding.threadId,
        serverId: binding.serverId,
        args: { threadId: binding.t3ThreadId },
      };
      const state = () => prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: binding.id } });
      // T3 has accepted the operation. Its local registration can still finish out of order.
      const dispatch = async (tool: "t3_thread_send" | "t3_thread_interrupt") => {
        const call = await beginT3Control(prisma, binding, tool);
        await finishT3Control(prisma, call!, false);
        return call!;
      };
      const send = async (runId: string, requestRunId?: string, unbound = false) => {
        const call = unbound ? undefined : await dispatch("t3_thread_send");
        return () =>
          recordT3ThreadBinding(deps, {
            ...scope,
            toolName: "t3_thread_send",
            dispatch: call,
            requestRunId,
            sourceRunId: requestRunId ?? "owner",
            result: { runId, status: "running", messageId: requestRunId ? "peer" : "owner" },
          });
      };
      const stop = async (runId: string) =>
        recordT3ThreadStop(deps, {
          ...scope,
          toolName: "t3_thread_interrupt",
          dispatch: await dispatch("t3_thread_interrupt"),
          result: { runId, status: "interrupted" },
        });
      return { f, peer, binding, deps, scope, state, send, stop };
    }

    it.each(["no_active_run", "completed"])(
      "returns the original result when a stop arrives after completion (%s)",
      async (status) => {
        const { f, peer, binding, deps, scope, state, send } = await peerSends();
        await (await send("first", peer.id))();
        await f.finish(peer.id);
        await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.");
        const dispatch = await beginT3Control(prisma, binding, "t3_thread_interrupt");
        const runId = status === "completed" ? "first" : null;
        await recordT3ThreadStop(deps, {
          ...scope,
          toolName: "t3_thread_interrupt",
          dispatch,
          args: { ...scope.args, ...(runId && { runId }) },
          result: { structuredContent: { threadId: binding.t3ThreadId, runId, status } },
        });
        await finishT3Control(prisma, dispatch!, false);
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
        await applyT3Observation(deps, binding.id, {
          source: "read",
          status: "completed",
          latestRunId: "first",
          activeRunId: null,
          pending: null,
          latestMessage: null,
        });
        const wake = await f.finish((await state()).wakeRunId!);
        await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
          continuationBindingId: binding.id,
          outcome: { text: "Tests passed.", intent: "result" },
        });
        expect((await f.coderInbox()).map((item) => item.received?.text)).toEqual([
          "Tests passed.",
        ]);
      },
    );

    it.each(["registered", "pending"])(
      "suppresses late notices after recall without touching a %s successor",
      async (status) => {
        const { f, peer, state, send, stop } = await peerSends();
        const late = await send("earlier", peer.id);
        const successor = await send("successor");
        if (status === "pending") expect(await stop("prior")).toBe(true);
        expect(await successor()).toMatchObject({ status });
        await f.finish(peer.id);
        expect(await recallBotRequest(f.deps, f.coder.bot, (await f.receipt()).id)).toMatchObject({
          ok: true,
          recalled: "detached",
        });
        const before = await state();
        f.deps.events.notify.mockClear();
        await Promise.all([late(), late()]);
        expect(await state()).toEqual(before);
        expect(await f.coderInbox()).toEqual([]);
        expect(f.deps.events.notify).not.toHaveBeenCalled();
        expect(
          await prisma.message.count({
            where: { threadId: peer.threadId, clientNonce: { startsWith: "t3-unverified:" } },
          }),
        ).toBe(0);
      },
    );

    it.each([
      ["live", "replacement"],
      ["live", "disconnected"],
      ["blocked", "replacement"],
      ["blocked", "legacy"],
      ["blocked", "previous connection"],
      ["live", "policy only"],
      ["blocked", "policy only"],
      ["blocked", "original"],
    ] as const)("checks the connection before adopting a %s watch (%s)", async (phase, change) => {
      const { f, peer, binding, deps, state, send } = await peerSends();
      const original = await registerT3Server(binding);
      const late = await send("shared", peer.id);
      const where = { id: binding.serverId };
      const current =
        change === "replacement" || change === "policy only"
          ? await prisma.mcpServer.update({
              where,
              data: {
                revision: 8,
                ...(change === "policy only"
                  ? { t3PolicyFrom: 7, t3PolicyThrough: 8 }
                  : { endpoint: "https://replacement.example.test" }),
              },
            })
          : original;
      deps.serverRevision = current.revision;
      await (await send("shared"))();
      if (phase === "blocked") {
        await applyT3Observation(
          deps,
          binding.id,
          {
            source: "read",
            status: "running",
            latestRunId: "shared",
            activeRunId: "shared",
            pending: { id: "confirm", kind: "approval", blocking: true, userOnly: false },
            latestMessage: null,
          },
          {
            serverRevision:
              change === "legacy"
                ? undefined
                : change === "previous connection"
                  ? 6
                  : current.revision,
          },
        );
      }
      if (change === "disconnected") await prisma.mcpServer.delete({ where });
      const before = await state();
      expect(Boolean(before.wakeRunId)).toBe(phase === "blocked");
      deps.serverRevision = original.revision;
      await Promise.all([late(), late()]);
      const adopted = change === "original" || change === "policy only";
      if (before.wakeRunId) {
        const wake = await prisma.run.findUniqueOrThrow({ where: { id: before.wakeRunId } });
        expect(wake.peerRequestRunId).toBe(adopted ? peer.id : null);
      }
      await f.finish(peer.id);
      await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
      if (adopted) {
        expect(await state()).toMatchObject({
          requestRunId: peer.id,
          messageId: before.messageId,
          nextCheckAt: before.nextCheckAt,
          wakeRunId: before.wakeRunId,
        });
        expect(await f.coderInbox()).toEqual([]);
      } else {
        expect(await state()).toEqual(before);
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.received).toMatchObject({ intent: "result", outcomeUnknown: true });
      }
      if (change === "disconnected") return;
      await applyT3Observation(
        deps,
        binding.id,
        {
          source: "read",
          status: "completed",
          latestRunId: "shared",
          activeRunId: null,
          pending: null,
          latestMessage: null,
        },
        { serverRevision: current.revision },
      );
      const terminal = await f.finish((await state()).wakeRunId!);
      await returnDeferredPeerOutcome(f.deps, terminal, f.tester.bot, {
        continuationBindingId: binding.id,
        outcome: { text: "Final report", intent: "result" },
      });
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received).toMatchObject(
        adopted ? { text: "Final report" } : { outcomeUnknown: true },
      );
    });

    it.each(["active", "pending", "unbound", "in order"] as const)(
      "keeps the first registered peer when two requests share one T3 run (%s)",
      async (phase) => {
        const { f, peer, binding, deps, state, send, stop } = await peerSends();
        const server = await registerT3Server(binding);
        const other = await f.start((await f.request("Check the other change")).id);
        const first = await send("shared", peer.id, phase === "unbound");
        const second = await send("shared", other.id);
        const [accept, displaced, recipient, waiting] =
          phase === "in order"
            ? ([first, second, peer, other] as const)
            : ([second, first, other, peer] as const);
        if (phase === "pending") await stop("prior");
        await accept();
        const before = await state();
        await Promise.all([displaced(), displaced()]);
        expect(await state()).toEqual(before);
        for (const request of [waiting, recipient]) {
          await f.finish(request.id);
          await returnBotMessageOutcome(f.deps, request, f.tester.bot, "Dispatched.", "status");
        }
        const early = await f.coderInbox();
        expect(early).toHaveLength(1);
        expect(early[0]?.received).toMatchObject({ intent: "result", outcomeUnknown: true });
        expect(early[0]?.run.sourceMessage?.replyToMessageId).toBe(waiting.collaborationMessageId);
        if (phase === "pending") await reconcileT3Send(deps, before, async () => true);
        await applyT3Observation(
          deps,
          binding.id,
          {
            source: "read",
            status: "completed",
            latestRunId: "shared",
            activeRunId: null,
            pending: null,
            latestMessage: null,
          },
          { serverRevision: server.revision },
        );
        const result = await f.finish((await state()).wakeRunId!);
        await returnDeferredPeerOutcome(f.deps, result, f.tester.bot, {
          continuationBindingId: binding.id,
          outcome: { text: "Confirmed report", intent: "result" },
        });
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(2);
        expect(inbox[1]?.run.sourceMessage?.replyToMessageId).toBe(
          recipient.collaborationMessageId,
        );
        expect(inbox[1]?.received?.text).toBe("Confirmed report");
      },
    );

    it("returns an unknown result when a late peer joins an unreadable owner run", async () => {
      const { f, peer, binding, deps, state, send } = await peerSends();
      await registerT3Server(binding);
      const late = await send("shared", peer.id);
      await (await send("shared"))();
      await prisma.t3ThreadBinding.update({
        where: { id: binding.id },
        data: { errorCount: T3_MAX_READ_ERRORS - 1, nextCheckAt: null },
      });
      await pollT3Thread(
        { ...deps, readThread: async () => ({ ok: false, reason: "Timed out" }) },
        binding.id,
      );
      await f.finish((await state()).wakeRunId!);
      await settleT3WakeDelivery(deps, binding.id);
      const before = await state();
      expect(before).toMatchObject({
        runId: "shared",
        watching: false,
        stoppedAt: null,
        status: "unverified",
        requestRunId: null,
      });
      await Promise.all([late(), late()]);
      await f.finish(peer.id);
      await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(peer.collaborationMessageId);
      expect(inbox[0]?.received).toMatchObject({ intent: "result", outcomeUnknown: true });
      expect(await state()).toEqual(before);
    });

    it("preserves both recipients when a shared run stops being readable before registration", async () => {
      const { f, peer, binding, deps, state, send } = await peerSends();
      await registerT3Server(binding);
      const late = await send("shared", peer.id);
      const other = await f.start((await f.request("Check the other change")).id);
      await (await send("shared", other.id))();
      await prisma.t3ThreadBinding.update({
        where: { id: binding.id },
        data: { errorCount: T3_MAX_READ_ERRORS - 1, nextCheckAt: null },
      });
      await pollT3Thread(
        { ...deps, readThread: async () => ({ ok: false, reason: "Timed out" }) },
        binding.id,
      );
      const report = await f.finish((await state()).wakeRunId!);
      await settleT3WakeDelivery(deps, binding.id);
      const before = await state();
      expect(before).toMatchObject({
        watching: false,
        status: "unverified",
        requestRunId: other.id,
      });
      await Promise.all([late(), late()]);
      for (const request of [peer, other]) {
        await f.finish(request.id);
        await returnBotMessageOutcome(f.deps, request, f.tester.bot, "Dispatched.", "status");
      }
      await returnDeferredPeerOutcome(f.deps, report, f.tester.bot, { outcome: null });
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(2);
      for (const request of [peer, other]) {
        const entry = inbox.find(
          ({ run }) => run.sourceMessage?.replyToMessageId === request.collaborationMessageId,
        );
        expect(entry?.received).toMatchObject({ intent: "result", outcomeUnknown: true });
      }
      expect(await state()).toEqual(before);
    });

    async function displacedReport() {
      const { f, peer, binding, deps, state, send } = await peerSends();
      const server = await registerT3Server(binding);
      const late = await send("first", peer.id);
      await applyT3Observation(
        deps,
        binding.id,
        {
          source: "read",
          status: "completed",
          latestRunId: "first",
          activeRunId: null,
          pending: null,
          latestMessage: null,
        },
        { serverRevision: server.revision },
      );
      const wake = await f.start((await state()).wakeRunId!);
      const recipient = await f.start((await f.request("Check the other change")).id);
      await (await send("second", recipient.id))();
      const before = await state();
      expect(await servedPeerRequest(prisma, wake, binding.id)).toBeUndefined();
      await Promise.all([late(), late()]);
      expect((await servedPeerRequest(prisma, wake, binding.id))?.request.id).toBe(peer.id);
      const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
      return { f, peer, wake, recipient, state, before, reconciler };
    }

    it.each(["failed", "cancelled", "already deferred", "another task"] as const)(
      "returns one outcome after a linked report fails (%s)",
      async (scenario) => {
        const { f, peer, wake, state, before, reconciler } = await displacedReport();
        const other =
          scenario === "another task" ? await f.binding(f.tester, { requestRunId: peer.id }) : null;
        const finish = async () => {
          await f.finish(peer.id);
          await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
        };
        if (scenario === "already deferred") await finish();
        await prisma.run.update({
          where: { id: wake.id },
          data: {
            status: scenario === "cancelled" ? "cancelled" : "failed",
            completedAt: new Date(),
          },
        });
        await reconciler.reconcileOnce();
        if (scenario !== "already deferred") await finish();
        await reconciler.reconcileOnce();
        if (other) {
          expect(await f.coderInbox()).toEqual([]);
          await prisma.t3ThreadBinding.update({
            where: { id: other.id },
            data: { watching: false },
          });
          const result = await f.startRun(f.tester, {
            trigger: "cloud_agent",
            peerRequestRunId: peer.id,
          });
          await f.finish(result.id);
          await returnDeferredPeerOutcome(f.deps, result, f.tester.bot, {
            outcome: { text: "Confirmed.", intent: "result" },
          });
        }
        await reconciler.reconcileOnce();
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(peer.collaborationMessageId);
        expect(inbox[0]?.received).toMatchObject(
          other ? { text: "Confirmed." } : { intent: "result", outcomeUnknown: true },
        );
        expect(await state()).toEqual(before);
      },
    );

    it.each(["failed", "cancelled"])(
      "returns a saved report when the last displaced report is %s",
      async (status) => {
        const { f, peer, wake, state, before, reconciler } = await displacedReport();
        const other = await f.startRun(f.tester, {
          trigger: "cloud_agent",
          peerRequestRunId: peer.id,
          clientNonce: t3WakeNonce("other-binding", "terminal:other"),
        });
        await f.finish(peer.id);
        await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
        await prisma.message.create({
          data: {
            threadId: peer.threadId,
            runId: other.id,
            seq: 701,
            role: "bot",
            blocks: [{ kind: "text", text: "Saved report." }],
          },
        });
        await f.finish(other.id);
        await reconciler.reconcileOnce();
        expect(await f.coderInbox()).toEqual([]);
        expect(await prisma.run.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
          peerOutcomeText: "Saved report.",
          botOutcomeReturnedAt: expect.any(Date),
        });
        await prisma.run.update({
          where: { id: wake.id },
          data: { status, completedAt: new Date() },
        });
        await reconciler.reconcileOnce();
        await reconciler.reconcileOnce();
        await reconciler.reconcileOnce();
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(peer.collaborationMessageId);
        expect(inbox[0]?.received).toMatchObject({ intent: "result", text: "Saved report." });
        expect(inbox[0]?.received?.outcomeUnknown).not.toBe(true);
        expect(await state()).toEqual(before);
      },
    );

    it("keeps a started report linked after its watch moves to another peer", async () => {
      const { f, peer, wake, recipient, state, before, reconciler } = await displacedReport();
      await f.finish(peer.id);
      await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
      expect(await f.coderInbox()).toEqual([]);
      await prisma.message.create({
        data: {
          threadId: peer.threadId,
          runId: wake.id,
          seq: 701,
          role: "bot",
          blocks: [{ kind: "text", text: "Verified the first run." }],
        },
      });
      await f.finish(wake.id);
      await reconciler.reconcileOnce();
      await reconciler.reconcileOnce();
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received?.text).toBe("Verified the first run.");
      expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(peer.collaborationMessageId);
      expect(await state()).toEqual(before);
      expect((await state()).requestRunId).toBe(recipient.id);
    });

    async function completedPeerSend(scenario: string) {
      const { f, peer, binding, deps, state, send, stop } = await peerSends();
      let server = await registerT3Server(binding);
      const late = await send("first", peer.id);
      if (scenario === "replacement" || scenario === "policy only") {
        server = await prisma.mcpServer.update({
          where: { id: binding.serverId },
          data: {
            revision: 8,
            ...(scenario === "policy only"
              ? { t3PolicyFrom: 7, t3PolicyThrough: 8 }
              : { endpoint: "https://replacement.example.test" }),
          },
        });
      }
      if (scenario !== "early") await (await send("first"))();
      await applyT3Observation(
        deps,
        binding.id,
        {
          source: "read",
          status: "completed",
          latestRunId: "first",
          activeRunId: null,
          pending: null,
          latestMessage: null,
        },
        { serverRevision: server.revision },
      );
      if (scenario === "retry") {
        await prisma.run.update({
          where: { id: (await state()).wakeRunId! },
          data: { status: "failed", completedAt: new Date() },
        });
        await settleT3WakeDelivery(deps, binding.id, new Date(Date.now() + 60 * 60_000));
      }
      const wake = (await state()).wakeRunId!;
      await f.finish(wake);
      if (scenario !== "no report") {
        await prisma.message.create({
          data: {
            threadId: peer.threadId,
            runId: wake,
            seq: 701,
            role: "bot",
            blocks: [{ kind: "text", text: "Verified the first run." }],
          },
        });
      }
      expect(await settleT3WakeDelivery(deps, binding.id)).toBe("settled");
      expect(await state()).toMatchObject({ terminalRunId: "first", wakeRunId: null });
      if (scenario === "replaced") await (await send("second"))();
      if (scenario === "pending successor") {
        const next = await send("second");
        expect(await stop("first")).toBe(true);
        expect(await next()).toMatchObject({ status: "pending" });
      }
      const before = await state();
      const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
      return { f, peer, deps, state, late, before, wake, reconciler };
    }

    it.each([true, false])(
      "keeps an observed run separate when a newer send is refused (verified report: %s)",
      async (verified) => {
        const { f, peer, deps, state, late, wake, reconciler } = await completedPeerSend("early");
        if (!verified) {
          await prisma.run.update({ where: { id: wake }, data: { t3WakeServerRevision: null } });
        }
        const binding = await state();
        const next = await beginT3Control(prisma, binding, "t3_thread_send");
        await applyT3Observation(
          deps,
          binding.id,
          {
            source: "read",
            status: "running",
            latestRunId: "external",
            activeRunId: "external",
            pending: null,
            latestMessage: null,
          },
          { serverRevision: deps.serverRevision },
        );
        await finishT3Control(prisma, next!, true);
        const before = await state();
        expect(before).toMatchObject({ runId: "external", appliedControlSequence: 0 });
        await Promise.all([late(), late()]);
        await f.finish(peer.id);
        await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
        await reconciler.reconcileOnce();
        await reconciler.reconcileOnce();
        expect(await state()).toEqual(before);
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.received).toMatchObject({
          intent: "result",
          ...(verified ? { text: "Verified the first run." } : { outcomeUnknown: true }),
        });
      },
    );

    it.each([
      "settled",
      "early",
      "replaced",
      "pending successor",
      "retry",
      "recalled",
      "no report",
      "deferred",
      "policy only",
    ] as const)(
      "returns the matching completed wake to a late peer exactly once (%s)",
      async (scenario) => {
        const { f, peer, state, late, before, reconciler } = await completedPeerSend(scenario);
        if (scenario === "deferred") {
          await f.finish(peer.id);
          await prisma.run.update({
            where: { id: peer.id },
            data: { botOutcomeReturnedAt: new Date() },
          });
        }
        await Promise.all([late(), late()]);
        if (scenario !== "deferred") {
          await f.finish(peer.id);
          await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.");
        }
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
        if (scenario === "recalled") {
          expect(await recallBotRequest(f.deps, f.coder.bot, (await f.receipt()).id)).toMatchObject(
            { ok: true, recalled: "detached" },
          );
        }
        await reconciler.reconcileOnce();
        await late();
        await reconciler.reconcileOnce();
        expect(await state()).toEqual(before);
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
        const inbox = await f.coderInbox();
        if (scenario === "recalled") {
          expect(inbox).toEqual([]);
          return;
        }
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.received).toMatchObject({
          intent: "result",
          ...(scenario === "no report"
            ? { outcomeUnknown: true, text: expect.stringContaining("outcome is unknown") }
            : { text: "Verified the first run." }),
        });
        expect(
          await prisma.message.count({
            where: { threadId: peer.threadId, clientNonce: { startsWith: "t3-unverified:" } },
          }),
        ).toBe(0);
      },
    );

    it.each([
      "older",
      "claimed",
      "steered",
      "replacement",
      "previous connection",
      "legacy",
      "disconnected",
    ] as const)("never borrows a terminal report marked %s for a late peer", async (scenario) => {
      const { f, peer, state, late, before, wake, reconciler } = await completedPeerSend(scenario);
      if (scenario === "disconnected") {
        await prisma.mcpServer.delete({ where: { id: before.serverId } });
      } else if (scenario !== "replacement") {
        const change = {
          older: { createdAt: new Date(peer.createdAt.getTime() - 1) },
          claimed: { peerRequestRunId: "another-request" },
          steered: { receivedOutsideMessage: true },
          "previous connection": { t3WakeServerRevision: 6 },
          legacy: { t3WakeServerRevision: null },
        };
        await prisma.run.update({ where: { id: wake }, data: change[scenario] });
      }
      await late();
      await f.finish(peer.id);
      await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
      await reconciler.reconcileOnce();
      expect(await state()).toEqual(before);
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received).toMatchObject({
        intent: "result",
        outcomeUnknown: true,
        text: expect.stringContaining("outcome is unknown"),
      });
    });

    it.each([
      ["reading messages", "replacement"],
      ["resolving target", "replacement"],
      ["reading messages", "settled"],
      ["resolving target", "settled"],
    ] as const)(
      "honors late registration while the return worker is %s (%s)",
      async (phase, scenario) => {
        const { f, peer, state, late, before, reconciler } = await completedPeerSend(scenario);
        await f.finish(peer.id);
        // Let registration commit between the initial snapshot and the delivery lock.
        const register = vi.fn(late);
        const worker = prisma.$extends({
          query: {
            message: {
              async findMany({ args, query }) {
                if (phase === "reading messages" && !register.mock.calls.length) await register();
                return query(args);
              },
            },
            bot: {
              async findMany({ args, query }) {
                if (phase === "resolving target" && !register.mock.calls.length) await register();
                return query(args);
              },
            },
          },
        });
        await returnBotMessageOutcome(
          { ...f.deps, prisma: worker as unknown as PrismaClient },
          peer,
          f.tester.bot,
          "Dispatched.",
          "status",
        );
        expect(register).toHaveBeenCalledTimes(1);
        await reconciler.reconcileOnce();
        await reconciler.reconcileOnce();
        expect(await state()).toEqual(before);
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]?.received).toMatchObject({
          intent: "result",
          ...(scenario === "replacement"
            ? { outcomeUnknown: true, text: expect.stringContaining("outcome is unknown") }
            : { text: "Verified the first run." }),
        });
      },
    );

    it.each([
      ["active", "registered"],
      ["orphaned", "registered"],
      ["recalled", "registered"],
      ["waiting elsewhere", "registered"],
      ["active", "pending"],
      ["orphaned", "pending"],
      ["recalled", "pending"],
      ["waiting elsewhere", "pending"],
    ] as const)(
      "keeps a request that is %s separate from a %s successor",
      async (phase, status) => {
        const { f, peer, state, send, stop } = await peerSends();
        const late = await send("earlier", peer.id);
        const successor = await send("successor");
        if (status === "pending") expect(await stop("prior")).toBe(true);
        expect(await successor()).toMatchObject({ status });
        const current = await state();
        expect(current).toMatchObject(
          status === "pending"
            ? { runId: "prior", pendingSend: { runId: "successor" }, watching: false }
            : { runId: "successor", requestRunId: null, watching: true },
        );
        if (phase !== "active") {
          const other = await f.binding(f.tester, {
            requestRunId: peer.id,
            runId: "other",
            watching: true,
          });
          await f.finish(peer.id);
          await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.");
          expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
          if (phase === "orphaned" || phase === "recalled") {
            await prisma.message.create({
              data: {
                threadId: peer.threadId,
                runId: peer.id,
                seq: 701,
                role: "bot",
                clientNonce: "user-progress:dispatched",
                blocks: [{ kind: "text", text: "Dispatched." }],
              },
            });
            await prisma.t3ThreadBinding.update({
              where: { id: other.id },
              data: { watching: false, requestRunId: null },
            });
          }
        }
        f.deps.events.notify.mockClear();
        expect(await late()).toBeUndefined();
        expect(await state()).toEqual(current);
        expect(f.deps.events.notify).toHaveBeenCalledWith(f.tester.thread.id, expect.any(Number));
        if (phase === "active") {
          await f.finish(peer.id);
          await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "");
        }
        if (phase === "recalled") {
          expect(await recallBotRequest(f.deps, f.coder.bot, (await f.receipt()).id)).toMatchObject(
            {
              ok: true,
              recalled: "detached",
            },
          );
        }
        const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
        await reconciler.reconcileOnce();
        await late();
        await reconciler.reconcileOnce();
        expect(await state()).toEqual(current);
        if (phase === "waiting elsewhere" || phase === "recalled")
          expect(await f.coderInbox()).toEqual([]);
        else {
          const inbox = await f.coderInbox();
          expect(inbox).toHaveLength(1);
          expect(inbox[0]?.received).toMatchObject({
            intent: "result",
            outcomeUnknown: true,
            text: expect.stringContaining("outcome is unknown"),
          });
        }
        expect((await f.receipt()).block).toMatchObject({
          deliveryStatus: phase === "waiting elsewhere" ? "waiting_peer" : "completed",
        });
      },
    );

    async function delayed(ownerFirst = false, inFlightRun?: string) {
      const { f, peer, binding, deps, scope, state, send, stop } = await peerSends();
      const register = await send("next", peer.id);
      const owner = ownerFirst && (await send("next"));
      expect(await stop("prior")).toBe(true);
      const inFlight = inFlightRun ? await send(inFlightRun) : undefined;
      if (owner) expect(await owner()).toEqual({ id: binding.id, status: "pending" });
      const ownerSnapshot = owner ? await state() : undefined;
      expect(await register()).toEqual({ id: binding.id, status: "pending" });
      await f.finish(peer.id);
      await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.");
      expect(await f.coderInbox()).toEqual([]);
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      f.deps.events.notify.mockClear();
      return {
        f,
        peer,
        binding,
        deps,
        scope,
        state,
        send,
        stop,
        register,
        ownerSnapshot,
        inFlight,
      };
    }

    it.each(["send", "launch"])(
      "keeps the pending return when a late %s names another run",
      async (tool) => {
        const { f, deps, scope, state, inFlight } = await delayed(
          false,
          tool === "send" ? "other" : undefined,
        );
        const pending = await state();
        const registered =
          tool === "send"
            ? await inFlight!()
            : await recordT3ThreadBinding(deps, {
                ...scope,
                toolName: "t3_thread_launch",
                result: { threadId: scope.args.threadId, runId: "other" },
              });
        expect(registered).toBeUndefined();
        expect(await state()).toEqual(pending);
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
        if (tool === "send") {
          expect(f.deps.events.notify).toHaveBeenCalledExactlyOnceWith(
            f.tester.thread.id,
            expect.any(Number),
          );
        } else expect(f.deps.events.notify).not.toHaveBeenCalled();
      },
    );

    async function expectUnknownOutcome(f: Awaited<ReturnType<typeof fixture>>) {
      const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
      await reconciler.reconcileOnce();
      await reconciler.reconcileOnce();
      const receipt = await f.receipt();
      expect(receipt.block).toMatchObject({ deliveryStatus: "completed" });
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(receipt.id);
      expect(inbox[0]?.received).toMatchObject({ intent: "result", outcomeUnknown: true });
    }

    it.each([true, false])(
      "accounts for an accepted send when another run is current (deferred: %s)",
      async (deferred) => {
        const { f, peer, binding, deps, state, send, stop } = await peerSends();
        const register = await send("next", peer.id);
        await stop("prior");
        await register();
        const saved = await state();
        expect(saved.pendingSend).toMatchObject({ runId: "next" });
        const finish = async () => {
          await f.finish(peer.id);
          await returnBotMessageOutcome(f.deps, peer, f.tester.bot, "Dispatched.", "status");
        };
        if (deferred) await finish();
        await registerT3Server(binding);
        await prisma.mcpServer.update({
          where: { id: binding.serverId },
          data: { allowAllTools: true },
        });
        const { verifySend } = createT3SessionController({
          ...deps,
          connector: {
            async *execute(call: ConnectorCall) {
              await call.beforeDispatch?.();
              yield {
                type: "result",
                data: {
                  thread: { threadId: binding.t3ThreadId, status: "running", activeRunId: "other" },
                },
              };
            },
          },
        });
        await reconcileT3Send(deps, saved, verifySend);
        await reconcileT3Send(deps, saved, verifySend);
        expect(await state()).toMatchObject({ watching: false, pendingSend: null, runId: "prior" });
        if (!deferred) await finish();
        await expectUnknownOutcome(f);
      },
    );

    it("settles an explicit stop without sending an automatic result", async () => {
      const { f, peer, state, stop } = await delayed();
      expect(await stop("next")).toBe(true);
      expect((await state()).pendingSend).toBeNull();
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
      expect(await prisma.run.findUniqueOrThrow({ where: { id: peer.id } })).toMatchObject({
        collaborationStatus: "completed",
      });
      expect(f.deps.events.notify).toHaveBeenCalledWith(f.coder.thread.id, expect.any(Number));
      expect(await f.coderInbox()).toEqual([]);
    });

    it("honors a narrower Bot scope when a verification read reaches transport", async () => {
      const { deps, binding, state } = await delayed();
      const { spaceId, userId, botId, serverId, t3ThreadId } = binding;
      await prisma.mcpServer.create({
        data: {
          id: serverId,
          spaceId,
          userId,
          name: "Test T3",
          slug: "t3",
          transport: "http",
          revision: 7,
          enabled: true,
          allowAllTools: true,
        },
      });
      const dispatched = vi.fn();
      const { verifySend } = createT3SessionController({
        ...deps,
        connector: {
          async *execute(call: ConnectorCall) {
            if (call.route?.resourceRevision === 7) {
              await prisma.mcpServer.update({
                where: { id: serverId },
                data: { revision: 8, botScope: "selected", t3PolicyFrom: 7, t3PolicyThrough: 8 },
              });
            }
            await call.beforeDispatch?.();
            dispatched(call.route?.resourceRevision);
            yield {
              type: "result",
              data: { thread: { threadId: t3ThreadId, status: "running", activeRunId: "next" } },
            };
          },
        },
      });
      await reconcileT3Send(deps, await state(), verifySend);
      expect(dispatched).not.toHaveBeenCalled();
      expect(await state()).toMatchObject({ watching: false, pendingSend: { runId: "next" } });
      await prisma.botMcpServer.create({ data: { spaceId, userId, botId, serverId } });
      await reconcileT3Send(deps, await state(), verifySend);
      expect(dispatched).toHaveBeenCalledExactlyOnceWith(8);
      expect(await state()).toMatchObject({ watching: true, runId: "next", pendingSend: null });
    });

    it.each(["missing", "disabled", "replaced"])(
      "notifies the original chat once when the connection is %s before verification",
      async (change) => {
        const { f, deps, binding, state } = await delayed();
        if (change !== "missing")
          await prisma.mcpServer.create({
            data: {
              id: binding.serverId,
              spaceId: binding.spaceId,
              userId: binding.userId,
              name: "Test T3",
              slug: "t3",
              transport: "http",
              revision: change === "disabled" ? 7 : 8,
              enabled: change !== "disabled",
              t3PolicyFrom: 7,
              t3PolicyThrough: 7,
              allowAllTools: true,
            },
          });
        const execute = vi.fn();
        const { verifySend } = createT3SessionController({ ...deps, connector: { execute } });
        const pending = await state();
        await reconcileT3Send(deps, pending, verifySend);
        await reconcileT3Send(deps, pending, verifySend);
        expect(execute).not.toHaveBeenCalled();
        expect(await state()).toMatchObject({
          status: "unverified",
          pendingSend: null,
          nextCheckAt: null,
          watching: false,
        });
        const warnings = await prisma.message.findMany({
          where: { threadId: binding.threadId, role: "bot" },
          select: { blocks: true },
        });
        expect(
          warnings.filter((row) => JSON.stringify(row.blocks).includes("outcome is unknown")),
        ).toHaveLength(1);
        expect(f.deps.events.notify).toHaveBeenCalledWith(binding.threadId, expect.any(Number));
        await expectUnknownOutcome(f);
      },
    );

    it("ends tracking once after repeated policy denials without replaying or stopping the remote run", async () => {
      const { f, deps, state, send } = await delayed();
      const deny = async () => {
        throw new ActionRuleDispatchError("T3 read denied");
      };
      const binding = await state();
      await reconcileT3Send(deps, binding, deny);
      await expect(send("later")).rejects.toThrow("in progress");
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      const retry = await state();
      expect(retry).toMatchObject({ errorCount: 1, pendingSend: binding.pendingSend });
      await reconcileT3Send(deps, retry, deny);
      await reconcileT3Send(deps, retry, deny);
      expect(await state()).toMatchObject({
        status: "unverified",
        pendingSend: null,
        nextCheckAt: null,
        watching: false,
      });
      await expectUnknownOutcome(f);
      const notices = await prisma.message.findMany({
        where: { threadId: binding.threadId, role: "bot" },
        select: { blocks: true },
      });
      expect(
        notices.filter((m) => JSON.stringify(m.blocks).includes("Tracking stopped.")),
      ).toHaveLength(1);
      expect(f.deps.events.notify).toHaveBeenCalledWith(binding.threadId, expect.any(Number));
      expect(await (await send("later"))()).toMatchObject({ status: "registered" });
    });

    it.each(["queued", "unreachable", "confirmed"] as const)(
      "bounds a pending send while honoring the final authorized read (%s)",
      async (outcome) => {
        const { f, deps, state, send } = await delayed();
        const pending = await state();
        const verify = vi.fn(async () => {
          if (outcome === "unreachable") throw new Error("Timed out");
          return undefined;
        });
        const registeredAt = Date.now();
        const now = vi.spyOn(Date, "now");
        try {
          now.mockReturnValue(registeredAt + 14 * 60_000);
          await reconcileT3Send(deps, pending, verify);
          await expect(send("later")).rejects.toThrow("in progress");
          expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
          const retry = await state();
          expect(retry.errorCount).toBe(0);
          now.mockReturnValue(registeredAt + 16 * 60_000);
          if (outcome === "confirmed") {
            await reconcileT3Send(deps, retry, async () => true);
            expect(await state()).toMatchObject({
              watching: true,
              runId: "next",
              pendingSend: null,
            });
            expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
            return;
          }
          await reconcileT3Send(deps, retry, verify);
          await reconcileT3Send(deps, retry, verify);
          expect(await state()).toMatchObject({
            status: "unverified",
            pendingSend: null,
            nextCheckAt: null,
            watching: false,
          });
          await expectUnknownOutcome(f);
          const notices = await prisma.message.findMany({
            where: { threadId: pending.threadId, role: "bot" },
            select: { blocks: true },
          });
          const warnings = notices.filter((m) =>
            JSON.stringify(m.blocks).includes("Tracking stopped."),
          );
          expect(warnings).toHaveLength(1);
          expect(JSON.stringify(warnings)).toContain("outcome is unknown");
          expect(f.deps.events.notify).toHaveBeenCalledWith(pending.threadId, expect.any(Number));
          expect(await (await send("later"))()).toMatchObject({ status: "registered" });
        } finally {
          now.mockRestore();
        }
      },
    );

    it("restores verification after an inconclusive read breaks a series of policy denials", async () => {
      const { f, deps, state } = await delayed();
      const deny = async () => {
        throw new ActionRuleDispatchError("T3 read denied");
      };
      await reconcileT3Send(deps, await state(), deny);
      await reconcileT3Send(deps, await state(), async () => undefined);
      await reconcileT3Send(deps, await state(), deny);
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      expect(await reconcileT3Send(deps, await state(), async () => true)).toMatchObject({
        status: "registered",
      });
      expect(await state()).toMatchObject({ watching: true, pendingSend: null, errorCount: 0 });
    });

    it("carries the wait into a same-run owner send despite a stale verifier", async () => {
      const { f, peer, deps, state, inFlight } = await delayed(false, "next");
      await reconcileT3Send(deps, await state(), async () => {
        await inFlight!();
        return false;
      });
      expect(await state()).toMatchObject({
        watching: true,
        runId: "next",
        requestRunId: peer.id,
        pendingSend: null,
      });
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      expect(f.deps.events.notify).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "keeps the same-run return only across tool-only edits (%s)",
      async (toolsOnly) => {
        const { f, peer, binding, deps, inFlight, state } = await delayed(false, "next");
        await prisma.mcpServer.create({
          data: {
            id: binding.serverId,
            spaceId: binding.spaceId,
            userId: binding.userId,
            slug: "t3",
            name: "Test T3",
            transport: "http",
            revision: 8,
            t3PolicyFrom: 7,
            t3PolicyThrough: toolsOnly ? 8 : 7,
          },
        });
        deps.serverRevision = 8;
        const pending = await state();
        const result = await inFlight!();
        if (toolsOnly) {
          expect(result?.status).toBe("registered");
          expect(await state()).toMatchObject({ requestRunId: peer.id, pendingSend: null });
        } else {
          expect(result).toBeUndefined();
          expect(await state()).toEqual(pending);
        }
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      },
    );

    it.each(["pending", "stopped", "superseded", "new send", "launch"])(
      "keeps a recalled request detached from a late receipt (%s)",
      async (path) => {
        const { f, peer, deps, scope, state, send, register } = await delayed(true);
        const receipt = await f.receipt();
        expect(await recallBotRequest(f.deps, f.coder.bot, receipt.id)).toMatchObject({
          ok: true,
          recalled: "detached",
        });
        expect(await prisma.run.findUniqueOrThrow({ where: { id: peer.id } })).toMatchObject({
          collaborationStatus: "completed",
        });
        if (path !== "pending") {
          await reconcileT3Send(deps, await state(), async () => path !== "stopped");
        }
        if (path === "launch") {
          await recordT3ThreadBinding(deps, {
            ...scope,
            toolName: "t3_thread_launch",
            requestRunId: peer.id,
            result: { threadId: scope.args.threadId, runId: "later" },
          });
        } else if (path === "new send") {
          await (await send("later", peer.id))();
        } else {
          await register();
        }
        const saved = await state();
        expect(saved.requestRunId).toBeNull();
        if (path === "pending" || path === "stopped") {
          expect(saved.pendingSend).toMatchObject({
            runId: "next",
            messageId: path === "pending" ? "owner" : "peer",
          });
          expect(saved.pendingSend).not.toHaveProperty("requestRunId");
          await reconcileT3Send(deps, saved, async () => true);
        }
        expect(await state()).toMatchObject({
          watching: true,
          requestRunId: null,
          runId: path === "new send" || path === "launch" ? "later" : "next",
        });
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
        expect(await f.coderInbox()).toEqual([]);
      },
    );

    it("keeps a late launch visible to the executing Bot without reviving the peer", async () => {
      const { f, peer, deps, scope } = await delayed();
      expect(await recallBotRequest(f.deps, f.coder.bot, (await f.receipt()).id)).toMatchObject({
        ok: true,
        recalled: "detached",
      });
      const launch = {
        ...scope,
        toolName: "t3_thread_launch",
        args: { environmentId: "test" },
        requestRunId: peer.id,
        result: { threadId: "fresh", runId: "later" },
      };
      expect(
        await recordT3ThreadBinding(deps, { ...launch, threadId: f.coder.thread.id }),
      ).toBeUndefined();
      const id = (await recordT3ThreadBinding(deps, launch))?.id;
      expect(id).toBeTruthy();
      expect(await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id } })).toMatchObject({
        watching: true,
        threadId: scope.threadId,
        requestRunId: null,
        runId: "later",
      });
    });

    it("does not reattach a recalled request when verification succeeds", async () => {
      const { f, deps, state } = await delayed();
      expect(await recallBotRequest(f.deps, f.coder.bot, (await f.receipt()).id)).toMatchObject({
        ok: true,
        recalled: "detached",
      });
      await reconcileT3Send(deps, await state(), async () => true);
      expect(await state()).toMatchObject({
        watching: true,
        runId: "next",
        requestRunId: null,
        pendingSend: null,
      });
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    });

    it.each(["next", "following"])("retires a confirmed peer watch stopped on %s", async (id) => {
      const { f, binding, deps, state, stop } = await delayed();
      await reconcileT3Send(deps, await state(), async () => true);
      await stop(id);
      if (id === "following") {
        expect((await state()).watching).toBe(true);
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
        await applyT3Observation(deps, binding.id, {
          source: "read",
          status: "interrupted",
          latestRunId: id,
          activeRunId: null,
          pending: null,
          latestMessage: null,
        });
      }
      expect((await state()).watching).toBe(false);
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
      expect(await f.coderInbox()).toHaveLength(0);
    });

    it("preserves a wait still served by a second thread", async () => {
      const { f, peer, deps, state } = await delayed();
      await f.binding(f.tester, { requestRunId: peer.id });
      await reconcileT3Send(deps, await state(), async () => false);
      expect((await state()).pendingSend).toBeNull();
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
      expect(f.deps.events.notify).not.toHaveBeenCalled();
    });

    it("adopts the late peer address without overwriting the owner's pending cursor", async () => {
      const { f, peer, binding, deps, state, ownerSnapshot } = await delayed(true);
      // The owner read began before the peer supplied its return address.
      expect(await reconcileT3Send(deps, ownerSnapshot!, async () => true)).toEqual({
        id: binding.id,
        status: "pending",
      });
      const saved = await state();
      expect(saved).toMatchObject({
        watching: false,
        runId: "prior",
        pendingSend: { runId: "next", messageId: "owner", requestRunId: peer.id },
      });
      await reconcileT3Send(deps, saved, async () => true);
      expect(await state()).toMatchObject({
        watching: true,
        runId: "next",
        messageId: "owner",
        requestRunId: peer.id,
      });
      await applyT3Observation(deps, binding.id, {
        source: "read",
        status: "completed",
        latestRunId: "next",
        activeRunId: null,
        pending: null,
        latestMessage: null,
      });
      const wake = await f.finish((await state()).wakeRunId!);
      expect(wake.peerRequestRunId).toBe(peer.id);
      await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        continuationBindingId: binding.id,
        outcome: { text: "Confirmed", intent: "result" },
      });
      const inbox = await f.coderInbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]?.received?.text).toBe("Confirmed");
      expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(peer.collaborationMessageId);
    });
  });

  async function reusePeerThread(otherWork?: "another-thread" | "queued-wake" | "running-wake") {
    const f = await fixture();
    const first = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: first.id });
    if (otherWork === "another-thread") await f.binding(f.tester, { requestRunId: first.id });
    if (otherWork === "queued-wake" || otherWork === "running-wake") {
      const queued = otherWork === "queued-wake";
      const wakeKey = queued ? "pending:input" : "terminal:review";
      const wake = await f.startRun(f.tester, {
        trigger: "cloud_agent",
        ...(queued && { status: "queued", startedAt: null }),
        peerRequestRunId: first.id,
        clientNonce: t3WakeNonce(t3.id, wakeKey),
      });
      await prisma.t3ThreadBinding.update({
        where: { id: t3.id },
        data: { wakeKey, wakeRunId: wake.id },
      });
    }
    await f.finish(first.id);
    await returnBotMessageOutcome(f.deps, first, f.tester.bot, "Dispatched.");
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });

    const next = await f.start((await f.request("Check the new revision")).id);
    const send = async (requestRunId: string) =>
      recordT3ThreadBinding(
        { ...f.deps, events: { ...f.deps.events, append: vi.fn() } },
        {
          spaceId: f.spaceId,
          userId: f.spaceId,
          botId: f.tester.bot.id,
          threadId: f.tester.thread.id,
          serverId: t3.serverId,
          toolName: "t3_thread_send",
          args: { threadId: t3.t3ThreadId },
          result: { runId: "new-revision" },
          requestRunId,
        },
      );
    f.deps.events.notify.mockClear();
    await send(next.id);
    return { f, first, next, t3, send };
  }

  it("settles a displaced wait without routing the new T3 result to the old request", async () => {
    const { f, first, next, t3, send } = await reusePeerThread();
    expect(await prisma.run.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      collaborationStatus: "completed",
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    expect(await f.coderInbox()).toEqual([]);
    expect(f.deps.events.notify).toHaveBeenCalledWith(f.coder.thread.id, expect.any(Number));
    await f.finish(next.id);
    await returnBotMessageOutcome(f.deps, next, f.tester.bot, "Dispatched.");
    await send(next.id);
    expect(await prisma.run.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({
      collaborationStatus: "waiting_peer",
    });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { status: "completed", terminalRunId: "new-revision" },
    });
    const wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await f.finish(wake.id);
    await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: { text: "New revision passed", intent: "result" },
    });
    const inbox = await f.coderInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(next.collaborationMessageId);
    expect(inbox[0]?.received?.text).toContain("New revision passed");
  });

  it("does not keep waiting for a queued wake that lost its binding", async () => {
    const { f, t3, next } = await reusePeerThread("queued-wake");
    expect(await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: t3.id } })).toMatchObject({
      requestRunId: next.id,
      wakeRunId: null,
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
  });

  it.each(["failed", "cancelled"])(
    "releases a %s displaced wake without waiting for a retry",
    async (status) => {
      const { f, first, next } = await reusePeerThread("running-wake");
      await prisma.run.updateMany({
        where: { peerRequestRunId: first.id, trigger: "cloud_agent" },
        data: { status, completedAt: new Date() },
      });
      const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
      await reconciler.reconcileOnce();
      await reconciler.reconcileOnce();
      expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
      expect(await f.coderInbox()).toEqual([]);
      expect(await prisma.run.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({
        collaborationStatus: "waiting_peer",
      });
    },
  );

  it("lets a running terminal wake report to the displaced request", async () => {
    const { f, first, next, t3 } = await reusePeerThread("running-wake");
    const wake = await prisma.run.findFirstOrThrow({
      where: { peerRequestRunId: first.id, trigger: "cloud_agent" },
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
    await f.finish(wake.id);
    await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: { text: "Original verdict", intent: "result" },
    });
    const inbox = await f.coderInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.run.sourceMessage?.replyToMessageId).toBe(first.collaborationMessageId);
    expect(inbox[0]?.received?.text).toContain("Original verdict");
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    expect(await prisma.run.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({
      collaborationStatus: "waiting_peer",
    });
  });

  it("keeps waiting when another T3 thread still serves the displaced request", async () => {
    const { f, first } = await reusePeerThread("another-thread");
    expect(await prisma.run.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      collaborationStatus: "waiting_peer",
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
    expect(await f.coderInbox()).toEqual([]);
  });

  it("returns a teammate's verdict when its own T3 work ends, not when it dispatches", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const served = await servedPeerRequest(prisma, delivery);
    expect(served).toMatchObject({ requesterId: f.coder.bot.id, deferred: false });
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });

    await f.finish(delivery.id);
    await expect(
      returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched the checks to T3."),
    ).resolves.toBe(true);
    expect(await f.coderInbox()).toEqual([]);
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
    expect(
      await loadOutstandingDelegations(prisma, {
        spaceId: f.spaceId,
        userId: f.spaceId,
        botId: f.coder.bot.id,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "teammate",
        botName: "Tester",
        status: "waiting for delegated work",
      }),
    ]);

    // T3 finished; the platform woke the Tester, whose wake run reads it and writes the verdict.
    const wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await prisma.run.update({ where: { id: wake.id }, data: { peerRequestRunId: delivery.id } });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: {
        status: "completed",
        terminalRunId: "t3-run-1",
        wakeKey: "terminal:t3-run-1",
        wakeRunId: wake.id,
        wakeAttempts: 1,
      },
    });
    await f.finish(wake.id);
    const verdict = {
      text: "Verdict: 3 checks passed, 1 failed (login redirect).",
      intent: "result" as const,
    };
    await prisma.run.update({ where: { id: delivery.id }, data: { botOutcomeReturnedAt: null } });
    await expect(
      returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        continuationBindingId: t3.id,
        outcome: verdict,
      }),
    ).resolves.toBe(false);
    expect(await f.coderInbox()).toEqual([]);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched the checks to T3.");
    await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: verdict,
    });
    await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: verdict,
    });

    const inbox = await f.coderInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.run.origin).toBe("peer_return");
    expect(inbox[0]!.received).toMatchObject({ intent: "result", text: verdict.text });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    expect(await prisma.run.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({
      collaborationStatus: "completed",
    });
  });

  it("keeps the unknown-outcome warning visible in a long teammate report preview", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched.");
    const wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { status: "unverified", watching: false, wakeRunId: wake.id },
    });
    await f.finish(wake.id);
    const report = "Passed checks. ".repeat(1_000).trim();
    await expect(
      returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        continuationBindingId: t3.id,
        outcome: { text: report, intent: "result" },
      }),
    ).resolves.toBe(true);
    const [entry] = await f.coderInbox();
    expect(entry?.received?.text).toContain(report);
    expect(teammateResultPreview(entry!.received!.text)).toContain("The outcome is unknown.");
  });

  it.each([
    { intent: "result" as const, text: "x".repeat(BOT_MESSAGE_MAX_LENGTH + 1) },
    { intent: "status" as const, text: "Checking the logs" },
  ])("returns the complete terminal continuation output ($intent)", async (outcome) => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched.");
    const wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { status: "completed", terminalRunId: "finished", wakeRunId: wake.id },
    });
    await f.finish(wake.id);
    await expect(
      returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        continuationBindingId: t3.id,
        outcome,
      }),
    ).resolves.toBe(true);
    expect((await f.coderInbox()).map(({ received }) => received)).toEqual([
      expect.objectContaining({
        intent: "result",
        text:
          outcome.intent === "result"
            ? outcome.text
            : "Tester ended the request without a final report. The outcome is unknown.",
      }),
    ]);
  });

  it("keeps intermediate and silent executor wakes in the recipient chat", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched.");

    const silent = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await f.finish(silent.id);
    await returnDeferredPeerOutcome(f.deps, silent, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: null,
    });
    expect(await f.coderInbox()).toEqual([]);

    const blocked = await f.startRun(f.tester, {
      trigger: "cloud_agent",
      peerRequestRunId: delivery.id,
      clientNonce: t3WakeAttemptNonce(t3.id, "pending:req-1", 1),
    });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { pendingKey: "pending:req-1", wakeKey: "pending:req-1", wakeRunId: blocked.id },
    });
    await f.finish(blocked.id);
    await returnDeferredPeerOutcome(f.deps, blocked, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: { text: "T3 is waiting for the owner to approve a command.", intent: "result" },
    });
    expect(await f.coderInbox()).toEqual([]);
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "waiting_peer" });
  });

  it("returns a terminal T3 delivery failure after the last retry settles", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched.");
    const wakeKey = "terminal:executor-done";
    const wake = await f.startRun(f.tester, {
      trigger: "cloud_agent",
      peerRequestRunId: delivery.id,
      clientNonce: t3WakeAttemptNonce(t3.id, wakeKey, T3_WAKE_MAX_ATTEMPTS),
      status: "failed",
      completedAt: new Date(),
    });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: {
        status: "completed",
        terminalRunId: "executor-done",
        wakeKey,
        wakeRunId: wake.id,
        wakeAttempts: T3_WAKE_MAX_ATTEMPTS,
      },
    });
    const deps = { ...f.deps, events: createThreadEvents(prisma) };
    const reconciler = createJobReconciler(deps);
    await reconciler.reconcileOnce();
    expect(await f.coderInbox()).toEqual([]);
    await expect(settleT3WakeDelivery(deps, t3.id)).resolves.toBe("settled");
    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();
    expect((await f.coderInbox()).map(({ received }) => received)).toEqual([
      expect.objectContaining({ intent: "result", text: expect.stringContaining("after retries") }),
    ]);
  });

  it("waits for a nested teammate's result before returning one outcome to the requester", async () => {
    const f = await fixture();
    const helper = await f.addBot("Helper");
    const delivery = await f.start((await f.request()).id);
    await expect(
      messageBot(
        f.deps,
        delivery,
        f.tester.bot,
        {
          bot_id: helper.bot.id,
          intent: "request",
          message: "Check the fixture",
          deliveryKey: "nested-fixture",
        },
        { servedRequest: delivery },
      ),
    ).resolves.toMatchObject({ ok: true });
    const child = await prisma.run.findFirstOrThrow({
      where: { botId: helper.bot.id, peerRequestRunId: delivery.id },
    });
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Asked my teammate.");
    expect(await f.coderInbox()).toEqual([]);
    const t3Wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { status: "completed", terminalRunId: "t3-run-1", wakeRunId: t3Wake.id },
    });
    await f.finish(t3Wake.id);
    await returnDeferredPeerOutcome(f.deps, t3Wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: { text: "T3 finished checking the changes.", intent: "result" },
    });
    expect(await f.coderInbox()).toEqual([]);
    await f.start(child.id);
    await f.finish(child.id);
    await returnBotMessageOutcome(f.deps, child, helper.bot, "The fixture passed.");
    const wake = await prisma.run.findFirstOrThrow({
      where: { botId: f.tester.bot.id, origin: "peer_return", peerRequestRunId: delivery.id },
    });
    expect(await f.coderInbox()).toEqual([]);
    await f.finish(wake.id);
    for (let index = 0; index < 2; index++) {
      await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
        outcome: { text: "Confirmed that the fixture passed.", intent: "result" },
      });
    }
    expect(await f.coderInbox()).toEqual([
      expect.objectContaining({
        received: expect.objectContaining({
          intent: "result",
          text: "Confirmed that the fixture passed.",
        }),
      }),
    ]);
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
  });

  it("reconciles cancellation of a nested teammate request into a single return", async () => {
    const f = await fixture();
    const helper = await f.addBot("Helper");
    const delivery = await f.start((await f.request()).id);
    const sent = await messageBot(
      f.deps,
      delivery,
      f.tester.bot,
      { bot_id: helper.bot.id, message: "Check the fixture" },
      { servedRequest: delivery },
    );
    expect(sent.ok).toBe(true);
    const child = await prisma.run.findFirstOrThrow({
      where: { botId: helper.bot.id, peerRequestRunId: delivery.id },
    });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Asked my teammate.");
    await prisma.run.update({
      where: { id: child.id },
      data: { status: "cancelled", completedAt: new Date() },
    });
    const reconciler = createJobReconciler({ ...f.deps, events: createThreadEvents(prisma) });
    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();
    const wakes = await prisma.run.findMany({
      where: { botId: f.tester.bot.id, origin: "peer_return", peerRequestRunId: delivery.id },
      include: { sourceMessage: true },
    });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.sourceMessage?.blocks).toEqual([
      expect.objectContaining({
        kind: "bot_message_received",
        text: "The delegated request was cancelled.",
      }),
    ]);
  });

  it("lists T3 tasks and teammate requests as bounded data", async () => {
    const f = await fixture();
    await f.request("Check the release notes");
    await f.binding(f.coder, { title: "Fix the login redirect" });
    const items = await loadOutstandingDelegations(prisma, {
      spaceId: f.spaceId,
      userId: f.spaceId,
      botId: f.coder.bot.id,
    });
    expect(items.map((item) => item.kind).sort()).toEqual(["t3", "teammate"]);
    const described = describeOutstandingDelegations(items);
    expect(described).toContainEqual(
      expect.objectContaining({ kind: "t3", title: "Fix the login redirect" }),
    );
    expect(described).toContainEqual(
      expect.objectContaining({
        kind: "teammate",
        botName: "Tester",
        status: "waiting to start",
        text: expect.stringContaining("Check the release notes"),
      }),
    );
    expect(describeOutstandingDelegations([])).toEqual([]);
  });

  it("lists an older request despite a full page of newer messages that need no reply", async () => {
    const f = await fixture();
    await f.request("Older request");
    const { id, block } = await f.receipt();
    if (block?.kind !== "bot_message_sent") throw new Error("Missing request receipt");
    // A missing intent is a request in legacy receipts.
    const { intent: _intent, ...legacy } = block;
    const older = await prisma.message.update({
      where: { id },
      data: { blocks: [legacy] },
    });
    await prisma.message.createMany({
      data: Array.from({ length: 45 }, (_, i) => ({
        threadId: f.coder.thread.id,
        botId: f.coder.bot.id,
        role: "bot",
        seq: 100 + i,
        createdAt: new Date(older.createdAt.getTime() + 1_000 + i),
        blocks: [i % 2 ? { ...block, intent: "fyi" } : { ...block, handoff: true }],
      })),
    });

    const scope = { spaceId: f.spaceId, userId: f.spaceId, botId: f.coder.bot.id };
    await expect(loadOutstandingDelegations(prisma, scope)).resolves.toEqual([
      expect.objectContaining({ requestId: id, text: "Older request" }),
    ]);
    await expect(ownerTeammateTaskLines(prisma, scope)).resolves.toEqual([
      expect.stringContaining("Older request"),
    ]);
  });

  it.each([false, true])("finds an omitted routine question (holding: %s)", async (bound) => {
    const f = await fixture();
    const scope = {
      spaceId: f.spaceId,
      userId: f.spaceId,
      botId: f.coder.bot.id,
      threadId: f.coder.thread.id,
    };
    const task = await prisma.task.create({
      data: { ...scope, prompt: "Routine check", status: "running" },
    });
    const holding = bound
      ? await prisma.scratchpadItem.create({ data: { ...scope, title: "Routine holding" } })
      : undefined;
    const ids = Array.from({ length: CURRENT_WORK_LIST_LIMIT + (holding ? 2 : 1) }, () =>
      randomUUID(),
    );
    const omittedId = ids.at(-1)!;
    const time = Date.now();
    await prisma.run.createMany({
      data: ids.map((id, index) => ({
        ...scope,
        id,
        taskId: task.id,
        trigger: "routine",
        status: "waiting_input",
        ...(id === omittedId && holding ? { holdingId: holding.id } : {}),
        createdAt: new Date(time + index),
      })),
    });
    const card = await prisma.message.create({
      data: {
        threadId: scope.threadId,
        runId: omittedId,
        botId: scope.botId,
        seq: 100,
        role: "bot",
        blocks: [{ kind: "ask", status: "pending", text: "Which date should I use?" }],
      },
    });

    const summary = await ownerWaitingTaskLines(prisma, scope, f.coderRun.id);
    expect(summary.at(-1)).toBe(CURRENT_WORK_LIMIT_NOTE);
    expect(summary.join("\n")).not.toContain(card.id);

    const input = { ...scope, tools: [], workThreadId: scope.threadId, workAssignees: true };
    const first = await taskCatalogFromTool({ prisma }, input);
    expect(first.workAssignees).toHaveLength(CURRENT_WORK_LIST_LIMIT);
    expect(first.workAssigneesPage?.nextOffset).toBe(CURRENT_WORK_LIST_LIMIT);
    const second = await taskCatalogFromTool(
      { prisma },
      { ...input, workAssigneesOffset: first.workAssigneesPage?.nextOffset },
    );
    expect(second.workAssignees).toContainEqual({
      id: omittedId,
      botId: scope.botId,
      kind: "chat",
      title: "Routine check",
      status: "waiting_input",
      question: { messageId: card.id, text: "Which date should I use?" },
    });
    expect(second.workAssigneesPage?.nextOffset).toBeNull();
  });

  it("includes teammate questions beyond the summary and delegation limits in tracked-work pages", async () => {
    const f = await fixture();
    const questions = Array.from(
      { length: CURRENT_WORK_LIST_LIMIT + 1 },
      (_, index) => `Can you verify fixture ${index}?`,
    );
    for (const question of questions) {
      await expect(
        messageBot(f.deps, f.coderRun, f.coder.bot, {
          bot_id: f.tester.bot.id,
          intent: "question",
          message: question,
        }),
      ).resolves.toMatchObject({ ok: true });
    }

    const input = {
      spaceId: f.spaceId,
      userId: f.spaceId,
      botId: f.coder.bot.id,
      workThreadId: f.coder.thread.id,
      workAssignees: true,
      tools: [],
    };
    const summary = await ownerTeammateTaskLines(prisma, input);
    expect(summary.at(-1)).toBe(CURRENT_WORK_LIMIT_NOTE);
    expect(summary.join("\n")).not.toContain(questions[0]);

    const first = await taskCatalogFromTool({ prisma }, input);
    expect(first.delegations).toHaveLength(MAX_OUTSTANDING_DELEGATIONS);
    expect(
      first.delegations?.some((item) => item.kind === "teammate" && item.text === questions[0]),
    ).toBe(false);
    expect(first.workAssigneesPage?.nextOffset).toBe(CURRENT_WORK_LIST_LIMIT);
    const second = await taskCatalogFromTool(
      { prisma },
      { ...input, workAssigneesOffset: first.workAssigneesPage?.nextOffset },
    );
    const assigned = [...(first.workAssignees ?? []), ...(second.workAssignees ?? [])].filter(
      (item) => item.kind === "teammate",
    );
    expect(assigned).toHaveLength(questions.length);
    expect(assigned).toEqual(
      expect.arrayContaining(
        questions.map((title) =>
          expect.objectContaining({ kind: "teammate", botId: f.tester.bot.id, title }),
        ),
      ),
    );
    expect(second.workAssigneesPage?.nextOffset).toBeNull();
  });

  it("recalls a request before it starts and refuses one being worked on", async () => {
    const f = await fixture();
    const queued = await f.request();
    const { id: requestId } = await f.receipt();
    await f.start(queued.id);
    const busy = await recallBotRequest(f.deps, f.coder.bot, requestId);
    expect(busy).toMatchObject({ ok: false });
    await prisma.run.update({
      where: { id: queued.id },
      data: { status: "queued", startedAt: null },
    });

    await expect(recallBotRequest(f.deps, f.coder.bot, requestId)).resolves.toMatchObject({
      ok: true,
      recalled: "cancelled_before_start",
    });
    expect(await prisma.run.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
      status: "cancelled",
      error: "recalled_by_requester",
    });
    expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
    expect(
      await loadOutstandingDelegations(prisma, {
        spaceId: f.spaceId,
        userId: f.spaceId,
        botId: f.coder.bot.id,
      }),
    ).toEqual([]);
    await expect(recallBotRequest(f.deps, f.coder.bot, requestId)).resolves.toMatchObject({
      ok: false,
    });
  });

  it("revalidates run status under the thread lock so a run started concurrently is not cancelled", async () => {
    const f = await fixture();
    const queued = await f.request();
    const { id: requestId } = await f.receipt();

    const locker = await db.pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM threads WHERE id = $1 FOR UPDATE", [f.tester.thread.id]);

      const recallPromise = recallBotRequest(f.deps, f.coder.bot, requestId);
      // Wait until recallBotRequest's transaction is blocked on the threads row lock.
      await vi.waitFor(async () => {
        const waiting = await locker.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM pg_locks waiting
           JOIN pg_locks held
             ON held.locktype = 'transactionid'
            AND held.transactionid = waiting.transactionid
            AND held.granted
            AND held.pid = pg_backend_pid()
           WHERE NOT waiting.granted
             AND waiting.locktype = 'transactionid'`,
        );
        expect(Number(waiting.rows[0]?.count ?? 0)).toBeGreaterThan(0);
      });

      // Concurrent worker starts the run while recall is waiting for the thread lock.
      await locker.query(`UPDATE runs SET status = 'running', "startedAt" = NOW() WHERE id = $1`, [
        queued.id,
      ]);
      await locker.query("COMMIT");

      await expect(recallPromise).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("working on it now"),
      });
      expect(await prisma.run.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
        status: "running",
      });
    } catch (error) {
      await locker.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      locker.release();
    }
  });

  it("revalidates peer inputs under the thread lock so a concurrently batched teammate request prevents cancellation", async () => {
    const f = await fixture();
    const reviewer = await f.addBot("Reviewer");
    const queued = await f.request();
    const { id: requestId } = await f.receipt();

    const locker = await db.pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM threads WHERE id = $1 FOR UPDATE", [f.tester.thread.id]);

      const recallPromise = recallBotRequest(f.deps, f.coder.bot, requestId);
      await vi.waitFor(async () => {
        const waiting = await locker.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM pg_locks waiting
           JOIN pg_locks held
             ON held.locktype = 'transactionid'
            AND held.transactionid = waiting.transactionid
            AND held.granted
            AND held.pid = pg_backend_pid()
           WHERE NOT waiting.granted
             AND waiting.locktype = 'transactionid'`,
        );
        expect(Number(waiting.rows[0]?.count ?? 0)).toBeGreaterThan(0);
      });

      // Concurrent messageBot batches a second teammate's request into the queued run under the thread lock.
      const nextSeqRow = await locker.query<{ seq: number }>(
        `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE "threadId" = $1`,
        [f.tester.thread.id],
      );
      const nextSeq = Number(nextSeqRow.rows[0]?.seq ?? 10);
      await locker.query(
        `INSERT INTO messages (id, "threadId", seq, role, "runId", blocks, "createdAt")
         VALUES ($1, $2, $3, 'user', $4, $5::jsonb, NOW())`,
        [
          randomUUID(),
          f.tester.thread.id,
          nextSeq,
          queued.id,
          JSON.stringify([
            {
              kind: "bot_message_received",
              fromBotId: reviewer.bot.id,
              fromBotName: reviewer.bot.name,
              text: "Also check security lint",
              intent: "request",
            },
          ]),
        ],
      );
      await locker.query("COMMIT");

      await expect(recallPromise).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("other teammates"),
      });
      expect(await prisma.run.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
        status: "queued",
      });
    } catch (error) {
      await locker.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      locker.release();
    }
  });

  it("detaches a request handed to the teammate's executor so its later result stays there", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    const t3 = await f.binding(f.tester, { requestRunId: delivery.id });
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Dispatched.");
    const { id: requestId } = await f.receipt();

    const detached = await recallBotRequest(f.deps, f.coder.bot, requestId);
    expect(detached).toMatchObject({ ok: true, recalled: "detached" });
    expect(detached.ok && detached.note).toContain("executor keeps running");
    const wake = await f.startRun(f.tester, { trigger: "cloud_agent" });
    await prisma.t3ThreadBinding.update({
      where: { id: t3.id },
      data: { status: "completed", terminalRunId: "t3-run-1" },
    });
    await f.finish(wake.id);
    await returnDeferredPeerOutcome(f.deps, wake, f.tester.bot, {
      continuationBindingId: t3.id,
      outcome: { text: "Verdict: passed", intent: "result" },
    });
    expect(await f.coderInbox()).toEqual([]);
  });

  it("does not treat a returned result as a request to answer", async () => {
    const f = await fixture();
    const delivery = await f.start((await f.request()).id);
    await f.finish(delivery.id);
    await returnBotMessageOutcome(f.deps, delivery, f.tester.bot, "Done: passed.");
    const [entry] = await f.coderInbox();
    expect(entry?.run.origin).toBe("peer_return");
    expect(await servedPeerRequest(prisma, entry!.run)).toBeUndefined();
  });

  it("shows each teammate's model, load and role in the directory", async () => {
    const f = await fixture();
    await f.request();
    await prisma.bot.update({ where: { id: f.tester.bot.id }, data: { role: "testing" } });
    const directory = await loadTeammateDirectory(prisma, {
      spaceId: f.spaceId,
      userId: f.spaceId,
      botId: f.coder.bot.id,
      limit: 40,
    });
    expect(directory).toEqual([
      expect.objectContaining({ name: "Tester", model: "gpt-test", load: 1, role: "testing" }),
    ]);
  });
  describe("through the executor", () => {
    async function executorWith(
      f: Awaited<ReturnType<typeof fixture>>,
      turns: Array<{
        assistant?: string;
        toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
      }>,
    ) {
      const scripted = new ScriptedAgentRuntime();
      const queue = [...turns];
      const runScript = vi.fn((request: AgentRunRequest) =>
        scripted.run({ ...request, script: [{ ...(queue.shift() ?? {}), complete: true }] }),
      );
      const computer = await prisma.computer.create({
        data: {
          spaceId: f.spaceId,
          userId: f.spaceId,
          scopeKey: f.spaceId,
          homeKey: f.spaceId,
          kind: "fake",
          state: "running",
        },
      });
      await prisma.bot.updateMany({
        where: { id: { in: [f.coder.bot.id, f.tester.bot.id] } },
        data: { computerId: computer.id },
      });
      const dataDir = await mkdtemp(join(tmpdir(), "peer-delegations-"));
      const executor = createRunExecutor({
        prisma,
        events: createThreadEvents(prisma),
        jobs: f.deps.jobs,
        runtime: { describe: () => scripted.describe(), run: runScript },
        sandbox: new FakeSandboxProvider(),
        home: new LocalAgentHomeStore(dataDir, prisma),
        memory: { read: async () => ({ documents: [] }) },
        memoryProviders: { resolve: async () => null },
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        secrets: [],
        dataDir,
      } as unknown as ExecutorDeps);
      return { executor, runScript, cleanup: () => rm(dataDir, { recursive: true, force: true }) };
    }

    it.each([false, true])("returns the wake outcome (stopped early: %s)", async (stopEarly) => {
      const f = await fixture();
      const delivery = await f.request();
      await f.finish(f.coderRun.id);
      await f.binding(f.tester, { requestRunId: delivery.id });
      const report = "Verdict: 4 checks passed, 0 failed.";
      const h = await executorWith(f, [
        { assistant: "Dispatched the checks to T3; the verdict follows when they finish." },
        stopEarly
          ? {
              toolCalls: ["one", "two", "three"].map((word) => ({
                name: "holding_update",
                args: { id: "standing", notes: word, appendNotes: "check" },
              })),
            }
          : { assistant: report },
      ]);
      try {
        await h.executor.continueRun(delivery.id, "worker");
        expect(await prisma.run.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({
          status: "completed",
          collaborationStatus: "waiting_peer",
        });
        expect(await f.coderInbox()).toEqual([]);

        const t3 = await prisma.t3ThreadBinding.findFirstOrThrow({
          where: { requestRunId: delivery.id },
        });
        const task = await prisma.task.create({
          data: {
            spaceId: f.spaceId,
            userId: f.spaceId,
            botId: f.tester.bot.id,
            threadId: f.tester.thread.id,
            prompt: "T3 thread finished",
            status: "queued",
          },
        });
        const wake = await prisma.run.create({
          data: {
            spaceId: f.spaceId,
            userId: f.spaceId,
            botId: f.tester.bot.id,
            threadId: f.tester.thread.id,
            taskId: task.id,
            trigger: "cloud_agent",
            status: "queued",
            leaseFence: 1,
            clientNonce: t3WakeNonce(t3.id, "terminal:t3-run-1"),
            ...(stopEarly && { peerRequestRunId: delivery.id }),
          },
        });
        await prisma.t3ThreadBinding.update({
          where: { id: t3.id },
          data: {
            status: "completed",
            terminalRunId: "t3-run-1",
            wakeKey: "terminal:t3-run-1",
            wakeRunId: wake.id,
          },
        });
        await h.executor.continueRun(wake.id, "worker");
        // The wake states whose request it serves as one fact; how to behave is built-in conduct.
        const wakeRequest = JSON.stringify(h.runScript.mock.calls[1]?.[0]);
        expect(wakeRequest).toContain(
          `This task works on a request from Coder (bot id ${f.coder.bot.id}).`,
        );
        expect(wakeRequest).not.toContain("report to the requester, not the owner");
        expect(wakeRequest).not.toContain("Your final text in this turn goes back to them");
        const inbox = await f.coderInbox();
        expect(inbox).toHaveLength(1);
        const outcome = stopEarly ? expect.stringContaining("so I stopped early") : report;
        expect(inbox[0]!.received).toMatchObject({ intent: "result", text: outcome });
        if (stopEarly) {
          expect(await prisma.run.findUniqueOrThrow({ where: { id: wake.id } })).toMatchObject({
            status: "completed",
            peerOutcomeText: outcome,
            botOutcomeReturnedAt: expect.any(Date),
          });
        }
        expect((await f.receipt()).block).toMatchObject({ deliveryStatus: "completed" });
      } finally {
        await h.cleanup();
      }
    });

    it("associates explicit progress from a helper item only when its request is unambiguous", async () => {
      const f = await fixture();
      const first = await f.request();
      const scope = { spaceId: f.spaceId, userId: f.spaceId, botId: f.tester.bot.id };
      const item = await prisma.scratchpadItem.create({ data: { ...scope, title: "Check" } });
      await f.binding(f.tester, { holdingId: item.id, requestRunId: first.id });
      const report = () =>
        f.startRun(f.tester, {
          trigger: "holding",
          holdingId: item.id,
          status: "queued",
          leaseFence: 1,
        });
      const call = {
        name: "message_bot",
        args: { bot_id: f.coder.bot.id, message: "More evidence", intent: "status" },
      };
      const h = await executorWith(f, [{ toolCalls: [call] }, { toolCalls: [call] }]);
      try {
        const started = await f.start(first.id);
        await f.finish(first.id);
        await returnBotMessageOutcome(f.deps, started, f.tester.bot, "");
        await h.executor.continueRun((await report()).id, "worker");
        const second = await f.request();
        await f.binding(f.tester, { holdingId: item.id, requestRunId: second.id });
        await h.executor.continueRun((await report()).id, "worker");
        const rows = await prisma.message.findMany({
          where: {
            threadId: f.coder.thread.id,
            role: "user",
            blocks: { array_contains: [{ intent: "status" }] },
          },
          orderBy: { seq: "asc" },
          select: { replyToMessageId: true },
        });
        expect(rows.map((row) => row.replyToMessageId)).toEqual([
          first.collaborationMessageId,
          null,
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it("returns the source receipt ID through the message_bot tool boundary", async () => {
      const f = await fixture();
      await f.finish(f.coderRun.id);
      const next = await f.startRun(f.coder, { status: "queued", leaseFence: 1 });
      const h = await executorWith(f, [
        {
          toolCalls: [
            {
              name: "message_bot",
              args: { bot_id: f.tester.bot.id, message: "Check this", intent: "request" },
            },
          ],
        },
      ]);
      try {
        await h.executor.continueRun(next.id, "worker");
        const receipt = await f.receipt();
        const effect = await prisma.externalEffect.findFirstOrThrow({
          where: { runId: next.id, kind: { endsWith: "message_bot" } },
        });
        expect(effect.result).toMatchObject({ requestId: receipt.id });
      } finally {
        await h.cleanup();
      }
    });

    it("uses an earlier request ID in holding_add and exposes only that item's replies on wake", async () => {
      const f = await fixture();
      const first = await f.request("Check the build");
      await f.request("Unrelated verification");
      await f.finish(f.coderRun.id);
      const next = await f.startRun(f.coder, { status: "queued", leaseFence: 1 });
      const h = await executorWith(f, [
        {
          toolCalls: [
            {
              name: "holding_add",
              args: { title: "Build", requestIds: [first.collaborationMessageId] },
            },
          ],
        },
        { assistant: "Checking." },
        { assistant: "Got the report." },
      ]);
      try {
        await h.executor.continueRun(next.id, "worker");
        const item = await prisma.scratchpadItem.findFirstOrThrow({
          where: { botId: f.coder.bot.id, title: "Build" },
        });
        expect((await f.receipt()).block).toMatchObject({ holdingId: item.id });
        const started = await f.start(first.id);
        await f.finish(first.id);
        await returnBotMessageOutcome(f.deps, started, f.tester.bot, "Passed");
        const [wake] = await f.coderInbox();
        expect(wake?.run.holdingId).toBe(item.id);
        await h.executor.continueRun(wake!.run.id, "worker");
        const prompt = JSON.stringify(h.runScript.mock.calls.at(-1)?.[0]);
        expect(prompt).toContain("Tester: result received");
        expect(prompt).not.toContain("Tester: awaiting reply");
        expect(prompt).not.toContain("Unrelated verification");
      } finally {
        await h.cleanup();
      }
    });

    it("pauses spawn_bot for the owner without waking the requester", async () => {
      const f = await fixture();
      const delivery = await f.request("Set up a helper for the release");
      await f.finish(f.coderRun.id);
      const h = await executorWith(f, [
        {
          toolCalls: [
            {
              name: "spawn_bot",
              args: { name: "Helper", prompt: "Assist", computer_mode: "team" },
            },
          ],
        },
      ]);
      try {
        await h.executor.continueRun(delivery.id, "worker");
        expect(await prisma.run.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({
          status: "waiting_input",
        });
        expect(await prisma.bot.count({ where: { spaceId: f.spaceId, name: "Helper" } })).toBe(0);
        const ask = await prisma.message.findFirstOrThrow({
          where: { runId: delivery.id, role: "bot" },
          orderBy: { seq: "desc" },
        });
        expect(JSON.stringify(ask.blocks)).toContain("Create bot “Helper”?");
        expect(await f.coderInbox()).toEqual([]);
      } finally {
        await h.cleanup();
      }
    });

    it("keeps outstanding delegations out of the turn and reachable through task_catalog", async () => {
      const f = await fixture();
      await f.request("Check the release notes");
      await f.finish(f.coderRun.id);
      const task = await prisma.task.create({
        data: {
          spaceId: f.spaceId,
          userId: f.spaceId,
          botId: f.coder.bot.id,
          threadId: f.coder.thread.id,
          prompt: "How is it going?",
          status: "queued",
        },
      });
      const next = await prisma.run.create({
        data: {
          spaceId: f.spaceId,
          userId: f.spaceId,
          botId: f.coder.bot.id,
          threadId: f.coder.thread.id,
          taskId: task.id,
          trigger: "user",
          status: "queued",
          leaseFence: 1,
        },
      });
      const h = await executorWith(f, [{ assistant: "Still waiting on Tester." }]);
      try {
        await h.executor.continueRun(next.id, "worker");
        const request = JSON.stringify(h.runScript.mock.calls[0]?.[0]);
        expect(request).not.toContain("outstanding_delegations");
        expect(request).not.toContain("Work you delegated that has not come back yet");
        expect(request).toContain("[model: gpt-test; in progress: 1]");

        const catalog = await taskCatalogFromTool(
          { prisma },
          {
            spaceId: f.spaceId,
            userId: f.spaceId,
            botId: f.coder.bot.id,
            tools: [],
          },
        );
        expect(catalog.delegations).toEqual([
          expect.objectContaining({
            kind: "teammate",
            botName: "Tester",
            text: expect.stringContaining("Check the release notes"),
          }),
        ]);
        expect(catalog.delegationsNote).toContain("recall_bot_request");
      } finally {
        await h.cleanup();
      }
    });
  });
});
