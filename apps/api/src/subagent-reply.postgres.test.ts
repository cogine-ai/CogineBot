import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Group, ThreadMessage } from "@rakazo/contracts";
import {
  appendEvent,
  createThreadEvents,
  loadRunHistoryMessages,
  readHistory,
  readSubagentReplies,
  requestSubagentStop,
  searchHistory,
} from "@rakazo/db";
import { describe, expect, it, onTestFinished } from "vitest";
import { compactHistory } from "../../../packages/adapters/src/history-compaction.js";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import type { ModelEmulatorStep } from "../../../packages/testkit/src/model-emulator.js";
import { startModelEmulator } from "../../../packages/testkit/src/model-emulator.js";
import { createApp } from "./app.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";

async function ownerChat(inGroup = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "subagent-reply-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    dataDir,
    encryptionKey: "offline-subagent-reply-encryption-key",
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
        name: "Reply owner",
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
  const botId = bot.id;
  let group: Group | undefined;
  if (inGroup) {
    const peer = await prisma.bot.create({
      data: { ...identity, name: "Peer", color: "teal", thread: { create: identity } },
    });
    const response = await call("groups/create", { name: "Orders", botIds: [botId, peer.id] });
    expect(response.status).toBe(200);
    group = ((await response.json()) as { json: Group }).json;
  }
  const threadId = group?.threadId ?? bot.thread!.id;
  const scope = { ...identity, botId, threadId };
  return { handles, prisma, signup, call, scope, identity, group };
}

async function fixture(inGroup = false) {
  const { prisma, signup, call, scope, group } = await ownerChat(inGroup);
  const { botId } = scope;
  const task = await prisma.task.create({
    data: { ...scope, status: "running", prompt: "Compare" },
  });
  const run = await prisma.run.create({
    data: {
      ...scope,
      taskId: task.id,
      trigger: "user",
      status: "running",
      leaseOwner: "worker",
      leaseFence: 2,
      leaseExpiresAt: new Date(Date.now() + 120000),
    },
  });
  const announce = (agentId: string, status = "running", attempt = run.leaseFence) =>
    appendEvent(prisma, {
      ...scope,
      runId: run.id,
      type: "thread.subagent",
      payload: {
        agentId,
        name: agentId,
        task: "Count orders",
        status,
        ...(group ? { stopAttempt: attempt, stopGroupId: group.id } : { replyAttempt: attempt }),
      },
    });
  const input = {
    botId,
    text: "Recount the east region",
    replyToMessageId: "subagent:east",
    clientNonce: randomUUID(),
  };
  const send = (overrides = {}) => call("threads/send", { ...input, ...overrides });
  const read = (agentId: string, afterSeq = -1, closeIfEmpty = false) =>
    readSubagentReplies(
      prisma,
      {
        ...scope,
        groupId: group?.id,
        runId: run.id,
        lease: { owner: "worker", fence: run.leaseFence },
      },
      agentId,
      afterSeq,
      closeIfEmpty,
    );
  return { prisma, signup, call, scope, group, run, announce, input, send, read };
}

async function prepareHelperChat(inGroup = false) {
  const { handles, prisma, call, scope, identity, signup, group } = await ownerChat(inGroup);
  const target = group ? { groupId: group.id } : { botId: scope.botId };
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
  async function start(rest: ModelEmulatorStep[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = {
      expect: () => gate,
      response: { type: "text", text: "Initial count" } as const,
    };
    const model = await startModelEmulator({
      steps: [
        {
          expect(request) {
            expect(request.tools?.some((tool) => tool.function.name === "run_subagent")).toBe(true);
          },
          response: {
            type: "tool-batch",
            calls: ["East", "West"].map((name) => ({
              id: name.toLowerCase(),
              name: "run_subagent",
              arguments: { name, task: "Count orders" },
            })),
          },
        },
        pending,
        pending,
        ...rest,
      ],
    });
    onTestFinished(() => {
      release();
      return model.close();
    });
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
    const { botId } = scope;
    const sent = await call("threads/send", {
      ...target,
      ...(group && { mentions: [{ kind: "bot", id: botId }] }),
      text: "Compare both regions.",
    });
    expect(sent.status).toBe(200);
    const {
      json: { runId },
    } = (await sent.json()) as { json: { runId: string } };
    return { botId, runId, release, model };
  }
  return { handles, prisma, call, scope, start, target, group, signup };
}

describe.skipIf(!enabled)("live subagent replies", () => {
  it("delivers a live card reply through the worker to just its selected Pi helper", async () => {
    const { handles, prisma, call, scope, start } = await prepareHelperChat();
    const instruction = "Only count orders placed after noon.";
    const { botId, runId, release, model } = await start([
      {
        expect(request) {
          expect(String(request.messages[0]?.content)).toContain('named "East"');
          expect(request.messages.at(-1)?.content).toContain(instruction);
        },
        response: { type: "text", text: "Revised count" },
      },
      {
        expect(request) {
          const history = JSON.stringify(request.messages);
          expect(history).toContain("Revised count");
          expect(history).toContain("Initial count");
          expect(history).not.toContain(instruction);
        },
        response: { type: "text", text: "Both counts ready" },
      },
      {
        expect(request) {
          const transcript = JSON.stringify(request.messages);
          expect(transcript).toContain("Compare both regions.");
          expect(transcript).toContain("Both counts ready");
          expect(transcript).not.toContain(instruction);
        },
        response: { type: "text", text: "The bot compared both regions." },
      },
    ]);
    const cards = async () => {
      model.assertNoFailures();
      const { json } = (await (await call("threads/get", { botId })).json()) as {
        json: { messages: ThreadMessage[] };
      };
      return json.messages.flatMap(({ id, blocks }) =>
        blocks.flatMap((block) =>
          block.kind === "subagent" && block.acceptsReplies ? [{ id, name: block.name }] : [],
        ),
      );
    };
    try {
      await expect.poll(cards, { timeout: 10000 }).toHaveLength(2);
      const target = (await cards()).find(({ name }) => name === "East")!;
      const reply = await call("threads/send", {
        botId,
        text: instruction,
        replyToMessageId: target.id,
        clientNonce: randomUUID(),
      });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toMatchObject({ json: { runId } });
    } finally {
      release();
    }
    await expect
      .poll(
        async () => {
          model.assertNoFailures();
          return (await prisma.run.findUniqueOrThrow({ where: { id: runId } })).status;
        },
        { timeout: 10000 },
      )
      .toBe("completed");
    await compactHistory(
      {
        prisma,
        runtime: handles.runtime,
        jobs: handles.jobs,
        events: createThreadEvents(prisma),
        memoryProviders: { resolve: async () => null },
        resolveModel: (owner) => handles.executor.resolveModel(owner),
      },
      scope.threadId,
    );
    const thread = await prisma.thread.findUniqueOrThrow({ where: { id: scope.threadId } });
    expect(thread.historyCompactedUpToSeq).toBe(thread.nextMessageSeq - 1);
    expect(thread.historyCompactionSummary).toBe("The bot compared both regions.");
    model.assertComplete();
    expect(await cards()).toEqual([]);
    expect(await prisma.run.count({ where: scope })).toBe(1);
  }, 25000);

  it.each(["direct", "group"])(
    "stops only the selected helper in %s chat",
    async (kind) => {
      const { prisma, call, scope, start, target, group, signup } = await prepareHelperChat(
        kind === "group",
      );
      const { botId, runId, release, model } = await start([
        {
          expect(request) {
            const history = JSON.stringify(request.messages);
            expect(history).toContain("stopped by the user");
            expect(history).toContain("Initial count");
          },
          response: { type: "text", text: "Only West completed." },
        },
      ]);
      const cards = async () => {
        model.assertNoFailures();
        const { json } = (await (await call("threads/get", target)).json()) as {
          json: { messages: ThreadMessage[] };
        };
        return json.messages.flatMap(({ blocks }) =>
          blocks.filter((block) => block.kind === "subagent"),
        );
      };
      try {
        await expect.poll(cards, { timeout: 10000 }).toHaveLength(2);
        const east = (await cards()).find((block) => block.name === "East")!;
        const input = {
          ...target,
          botId,
          threadId: scope.threadId,
          runId,
          agentId: east.agentId,
        };
        if (group) {
          expect(east.acceptsReplies).toBeUndefined();
          expect(east.stopGroupId).toBe(group.id);
          const peer = group.members.find((m) => m.botId !== botId)!;
          const stop = (changes: object) => call("threads/stopSubagent", { ...input, ...changes });
          expect((await (await signup())("threads/stopSubagent", input)).status).toBe(403);
          expect((await stop({ groupId: undefined })).status).toBe(403);
          expect((await stop({ groupId: randomUUID() })).status).toBe(403);
          expect((await stop({ threadId: randomUUID() })).status).toBe(403);
          expect((await stop({ botId: randomUUID() })).status).toBe(403);
          expect((await stop({ botId: peer.botId })).status).toBe(409);
          expect((await stop({ runId: randomUUID() })).status).toBe(409);
          expect((await stop({ agentId: randomUUID() })).status).toBe(409);
          const reply = await call("threads/send", {
            ...target,
            text: "Recount",
            replyToMessageId: `subagent:${east.agentId}`,
          });
          expect(reply.status).toBe(403);
        }
        const stop = await call("threads/stopSubagent", input);
        expect(stop.status).toBe(200);
        await expect
          .poll(async () => (await cards()).find((c) => c.name === "East")?.status, {
            timeout: 6000,
          })
          .toBe("stopped");
        expect((await call("threads/stopSubagent", input)).status).toBe(409);
        expect((await cards()).find((c) => c.name === "West")?.status).toBe("running");
        expect((await prisma.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe(
          "running",
        );
      } finally {
        release();
      }
      await expect
        .poll(
          async () => {
            model.assertNoFailures();
            return (await prisma.run.findUniqueOrThrow({ where: { id: runId } })).status;
          },
          { timeout: 10000 },
        )
        .toBe("completed");
      expect((await cards()).map((block) => [block.name, block.status])).toEqual(
        expect.arrayContaining([
          ["East", "stopped"],
          ["West", "completed"],
        ]),
      );
      model.assertComplete();
      expect(await prisma.run.count({ where: scope })).toBe(1);
    },
    30000,
  );

  it("rechecks group membership, live attempts and closure before recording a stop", async () => {
    const { prisma, group, scope, run, announce, read } = await fixture(true);
    const input = { groupId: group!.id, runId: run.id, agentId: "east" };
    const stop = () => requestSubagentStop(prisma, scope, input);
    await announce("east", "running", 1);
    expect(await stop()).toBeUndefined();
    await announce("east");
    expect(await read("east", -1, true)).toEqual([]);
    expect(await stop()).toBeUndefined();
    await announce("east");
    await prisma.chatGroupMember.deleteMany({
      where: { groupId: input.groupId, botId: scope.botId },
    });
    expect(await stop()).toBeUndefined();
  });

  it("authorizes an exact live card once and fences stale, foreign and sealed stops", async () => {
    const { call, announce, signup, send, prisma, scope, run, read } = await fixture();
    const input = { botId: scope.botId, threadId: scope.threadId, runId: run.id, agentId: "east" };
    const stop = (changes = {}) => call("threads/stopSubagent", { ...input, ...changes });
    await announce("east", "running", 1);
    expect((await stop()).status).toBe(409);
    await announce("east");
    await announce("west");
    expect((await (await signup())("threads/stopSubagent", input)).status).toBe(403);
    expect((await stop({ threadId: randomUUID() })).status).toBe(403);
    expect((await stop({ runId: randomUUID() })).status).toBe(409);
    expect((await stop({ agentId: "unknown" })).status).toBe(409);
    const receipts = await Promise.all([stop(), stop()]);
    expect(receipts.map((r) => r.status)).toEqual([200, 200]);
    expect((await send()).status).toBe(409);
    expect(await read("east", -1, true)).toBeNull();
    await announce("east");
    expect((await send()).status).toBe(409);
    expect((await send({ replyToMessageId: "subagent:west" })).status).toBe(200);
    expect(await read("west", 1000, true)).toEqual([]);
    expect((await stop({ agentId: "west" })).status).toBe(409);
    await announce("finished", "completed");
    expect((await stop({ agentId: "finished" })).status).toBe(409);
    expect(await prisma.message.count({ where: { threadId: scope.threadId } })).toBe(1);
    expect(await prisma.run.count({ where: { ...scope, status: "running" } })).toBe(1);
  });

  it("never falls through to an ordinary message when a live target is missing", async () => {
    const { send, prisma, scope } = await fixture();
    expect((await send()).status).toBe(409);
    expect(await prisma.message.count({ where: { threadId: scope.threadId } })).toBe(0);
    expect(await prisma.run.count({ where: scope })).toBe(1);
  });

  it("targets exactly one sibling and preserves the receipt across retries and closure", async () => {
    const { send, read, announce, prisma, run, scope, input, call } = await fixture();
    await announce("east");
    await announce("west");
    const replies = await Promise.all([send(), send(), send()]);
    for (const response of replies) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ json: { runId: run.id, seq: 0 } });
    }
    expect((await send({ replyToMessageId: "subagent:west" })).status).toBe(409);
    expect((await send({ clientNonce: randomUUID(), text: "Use the latest sheet." })).status).toBe(
      200,
    );
    expect(await read("west")).toEqual([]);
    expect(await read("east", -1, true)).toEqual([
      { seq: 0, text: input.text },
      { seq: 1, text: "Use the latest sheet." },
    ]);
    expect(await read("east", 1, true)).toEqual([]);
    expect((await send()).status).toBe(200);
    expect((await send({ clientNonce: randomUUID() })).status).toBe(409);
    expect(await prisma.steeringMessage.count({ where: { botId: scope.botId } })).toBe(0);
    expect(await prisma.run.count({ where: scope })).toBe(1);
    expect(await loadRunHistoryMessages(prisma, run, 10)).toEqual([]);
    const first = await prisma.message.findFirstOrThrow({
      where: { threadId: scope.threadId, seq: 0 },
    });
    expect((await readHistory(prisma, scope, { messageId: first.id })).messages).toEqual([]);
    expect((await searchHistory(prisma, scope, { query: "Recount" })).messages).toEqual([]);
    const { json: thread } = await (await call("threads/get", { botId: scope.botId })).json();
    expect(
      thread.messages.filter((message: { role: string }) => message.role === "user"),
    ).toHaveLength(2);
  });

  it("refuses retired attempts, ended helpers and replies from other owners", async () => {
    const { send, announce, signup, input, prisma, scope, run } = await fixture();
    await announce("east", "running", 1);
    expect((await send()).status).toBe(409);
    await announce("east");
    const other = await signup();
    expect((await other("threads/send", input)).status).toBe(403);
    expect((await send({ artifactIds: ["file"] })).status).toBe(400);
    expect((await send({ replyQuote: "Unrelated quote" })).status).toBe(400);
    await announce("east", "completed");
    expect((await send()).status).toBe(409);
    await announce("east");
    await prisma.run.update({ where: { id: run.id }, data: { leaseExpiresAt: new Date(0) } });
    expect((await send()).status).toBe(409);
    await prisma.run.update({
      where: { id: run.id },
      data: { status: "cancelled", leaseExpiresAt: run.leaseExpiresAt },
    });
    expect((await send()).status).toBe(409);
    expect(await prisma.message.count({ where: { threadId: scope.threadId } })).toBe(0);
  });

  it("serializes a stop against the last empty inbox read", async () => {
    const { call, announce, read, scope, run } = await fixture();
    await announce("east");
    const [result, last] = await Promise.all([
      call("threads/stopSubagent", {
        botId: scope.botId,
        threadId: scope.threadId,
        runId: run.id,
        agentId: "east",
      }),
      read("east", -1, true),
    ]);
    expect([200, 409]).toContain(result.status);
    expect(last).toEqual(result.status === 200 ? null : []);
  });

  it("serializes a last reply with closing the helper", async () => {
    const { send, announce, read } = await fixture();
    await announce("east");
    const [result, last] = await Promise.all([send(), read("east", -1, true)]);
    expect([200, 409]).toContain(result.status);
    expect(last?.length).toBe(result.status === 200 ? 1 : 0);
    expect(await read("east", last?.[0]?.seq ?? -1, true)).toEqual([]);
    expect((await send({ clientNonce: randomUUID() })).status).toBe(409);
  });
});
