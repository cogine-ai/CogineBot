import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioEmulator, InMemoryRealtimeFanout } from "@rakazo/adapters";
import type { Actor, ProductEvent, ThreadMessagePage, ThreadSnapshot } from "@rakazo/contracts";
import {
  appendEvent,
  createDb,
  createGroupRepos,
  createRepos,
  createThreadMessage,
  eventsAfter,
  RunHistoryWriteError,
  sendUserMessage,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { createApp } from "../../../apps/api/src/app.js";
import { sessionCookieHeader } from "./index.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("message sequence metadata through the authenticated thread API", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let actor: Actor;
  let cookie: string;
  let dataDir: string | undefined;

  const rpc = async <T>(procedure: string, input: unknown): Promise<T> => {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:5173",
        cookie,
      },
      body: JSON.stringify({ json: input }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { json: T }).json;
  };

  const firstEvent = async (
    target: { botId?: string; groupId?: string },
    cursor: number,
  ): Promise<ProductEvent> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    const response = await handles.app.request("/rpc/threads/subscribe", {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ json: { ...target, cursor } }),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("The thread stream ended before the message event");
        buffer += decoder.decode(value, { stream: true });
        const frame = buffer.match(/event: message\n(data: .*)\n\n/);
        if (frame?.[1]) return (JSON.parse(frame[1].slice(6)) as { json: ProductEvent }).json;
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  };

  beforeAll(async () => {
    const { createApp } = await import("../../../apps/api/src/app.js");
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-message-sequence-"));
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      realtimeDatabaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      composio: new ComposioEmulator(),
    });
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `message-sequence-${Date.now()}@example.test`,
        password: "synthetic-password12",
        name: "Sequence fixture",
      }),
    });
    expect(signup.status).toBe(200);
    cookie = sessionCookieHeader(signup);
    actor = await rpc<Actor>("me", {});
  });

  afterAll(async () => {
    await handles?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  async function createTestThread() {
    const bot = await createRepos(handles.prisma).createBot(actor, {
      name: "Event persistence fixture",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    const thread = await handles.prisma.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    return { thread, target: { spaceId: actor.spaceId, threadId: thread.id, botId: bot.id } };
  }

  it("follows references and all group answers across pages, stopping at the chat boundary", async () => {
    const { prisma } = handles;
    const first = await createTestThread();
    const second = await createTestThread();
    const botIds = [first.target.botId, second.target.botId];
    const group = await createGroupRepos(prisma).createGroup(actor, { name: "Design", botIds });
    const threadId = group.threadId;
    onTestFinished(async () => {
      await prisma.chatGroup.delete({ where: { id: group.id } });
    });
    const message = (seq: number) => ({
      threadId,
      seq,
      role: "user",
      blocks: [{ kind: "text", text: `Comment ${seq}` }],
    });
    const root = await prisma.message.create({ data: message(0) });
    await prisma.message.create({ data: message(1) });
    const answers = [];
    for (const [i, botId] of [...botIds, first.target.botId].entries()) {
      const scope = {
        threadId,
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId,
        status: "completed",
      };
      const task = await prisma.task.create({ data: { ...scope, prompt: "Design" } });
      const run = await prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          trigger: i === 2 ? "bot_message" : "user",
          sourceMessageId: root.id,
        },
      });
      answers.push(
        await prisma.message.create({
          data: { ...message(i + 2), role: "bot", botId, runId: run.id },
        }),
      );
    }
    const quote = await prisma.message.create({
      data: { ...message(5), replyToMessageId: answers[0]!.id },
    });
    await prisma.message.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        ...message(6 + i),
        replyToMessageId: quote.id,
      })),
    });
    const read = (messageId: string, before?: number) =>
      rpc<ThreadMessagePage>("threads/replyChain", { groupId: group.id, messageId, before });
    const receipt = await prisma.message.create({
      data: {
        ...message(106),
        role: "bot",
        replyToMessageId: quote.id,
        blocks: [{ kind: "bot_message_sent" }],
      },
    });
    const isolated = await prisma.message.create({
      data: {
        ...message(107),
        replyToMessageId: receipt.id,
        replyQuote: "Internal note",
      },
    });
    const hiddenParent = await read(isolated.id);
    expect(hiddenParent.messages).toMatchObject([{ id: isolated.id, replyPreview: null }]);
    expect(JSON.stringify(hiddenParent)).not.toContain("Internal note");
    const latest = await read(quote.id);
    expect(latest.messages).toHaveLength(100);
    expect(latest.olderCursor).toBe(6);
    const earlier = await read(quote.id, latest.olderCursor!);
    expect(earlier.messages.map((m) => m.seq)).toEqual([0, 2, 3, 5]);
    expect(earlier.olderCursor).toBeNull();
    expect((await read(answers[2]!.id)).messages).toEqual([]);
    expect(
      (
        await rpc<ThreadMessagePage>("threads/replyChain", {
          botId: first.target.botId,
          messageId: quote.id,
        })
      ).messages,
    ).toEqual([]);
  });

  it("replays a client nonce without creating a second message or event", async () => {
    const { target } = await createTestThread();
    const input = {
      ...target,
      clientNonce: "repeat-delivery",
      userId: actor.userId,
      trigger: "user" as const,
      prompt: "Hello",
      blocks: [{ kind: "text" as const, text: "Hello" }],
      createRun: false,
    };
    const first = await sendUserMessage(handles.prisma, input);
    expect(await sendUserMessage(handles.prisma, input)).toEqual(first);
    expect(
      await handles.prisma.message.findMany({
        where: { threadId: target.threadId, clientNonce: input.clientNonce },
        select: { id: true, seq: true },
      }),
    ).toEqual([{ id: first.messageId, seq: first.seq }]);
    const rows = await eventsAfter(handles.prisma, target.threadId, -1);
    expect(rows.filter((event) => event.type === "thread.message.created")).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          messageId: first.messageId,
          messageSeq: first.seq,
        }),
      }),
    ]);
  });

  it("rolls back the event cursor without notifying when the run is missing", async () => {
    const { thread, target } = await createTestThread();
    const reader = createDb(process.env.DATABASE_URL!);
    const fanout = new InMemoryRealtimeFanout();
    const publish = vi.spyOn(fanout, "publish");
    try {
      const before = await eventsAfter(reader.prisma, thread.id, -1);
      await expect(
        appendEvent(
          handles.prisma,
          {
            ...target,
            runId: "missing-run",
            type: "thread.progress",
            payload: {},
          },
          fanout,
        ),
      ).rejects.toBeInstanceOf(RunHistoryWriteError);
      const after = await reader.prisma.thread.findUniqueOrThrow({ where: { id: thread.id } });
      expect(after.nextEventSeq).toBe(thread.nextEventSeq);
      expect(await eventsAfter(reader.prisma, thread.id, -1)).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      await reader.prisma.$disconnect();
      await reader.pool.end();
    }
  });

  it("publishes each cursor after its event is visible to another connection", async () => {
    const { thread, target } = await createTestThread();
    const reader = createDb(process.env.DATABASE_URL!);
    const fanout = new InMemoryRealtimeFanout();
    const notices: { topic: string; cursor: number; id: string | undefined }[] = [];
    const errors: unknown[] = [];
    vi.spyOn(fanout, "publish").mockImplementation(async (topic, payload) => {
      try {
        const { cursor } = JSON.parse(payload);
        const row = await reader.prisma.event.findFirst({
          where: { threadId: thread.id, seq: cursor },
          select: { id: true },
        });
        notices.push({ topic, cursor, id: row?.id });
      } catch (error) {
        errors.push(error);
      }
    });
    try {
      const input = { ...target, type: "thread.progress" as const, payload: {} };
      const first = await appendEvent(handles.prisma, input, fanout);
      const second = await appendEvent(handles.prisma, input, fanout);
      expect(errors).toEqual([]);
      expect([first.seq, second.seq]).toEqual([thread.nextEventSeq, thread.nextEventSeq + 1]);
      const expected = [first, second];
      expect(notices).toEqual(
        expected.map(({ id, seq }) => ({
          topic: `thread:${thread.id}`,
          cursor: seq,
          id,
        })),
      );
      const visible = await eventsAfter(reader.prisma, thread.id, thread.nextEventSeq - 1);
      expect(visible.map(({ id, seq }) => ({ id, seq }))).toEqual(
        expected.map(({ id, seq }) => ({ id, seq })),
      );
    } finally {
      await reader.prisma.$disconnect();
      await reader.pool.end();
    }
  });

  it.each(["bot", "group"])(
    "keeps the created %s message sequence independent from earlier progress events",
    async (kind) => {
      const bot = await createRepos(handles.prisma).createBot(actor, {
        name: "Sequence bot",
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
      const peer =
        kind === "group"
          ? await createRepos(handles.prisma).createBot(actor, {
              name: "Group peer",
              title: "",
              description: "",
              instructions: "",
              notifyOnFinish: false,
            })
          : undefined;
      const group = peer
        ? await createGroupRepos(handles.prisma).createGroup(actor, {
            name: "Sequence group",
            botIds: [bot.id, peer.id],
          })
        : undefined;
      const target = group ? { groupId: group.id } : { botId: bot.id };
      const thread = await handles.prisma.thread.findUniqueOrThrow({
        where: group ? { id: group.threadId } : { botId: bot.id },
      });
      const parent = await createThreadMessage(handles.prisma, {
        threadId: thread.id,
        botId: bot.id,
        role: "bot",
        blocks: [{ kind: "text", text: "A message to react to" }],
      });
      for (let index = 0; index < 5; index++) {
        await appendEvent(handles.prisma, {
          spaceId: actor.spaceId,
          threadId: thread.id,
          botId: bot.id,
          type: "thread.progress",
          payload: { blocks: [{ kind: "text", text: "Working" }] },
        });
      }
      await rpc("threads/react", {
        ...target,
        messageId: parent.id,
        reaction: "👍",
        clientNonce: "sequence-reaction",
      });
      const event = await firstEvent(target, 4);
      const snapshot = await rpc<ThreadSnapshot>("threads/get", target);
      expect(event).toMatchObject({
        seq: 5,
        type: "thread.message.created",
        payload: { messageSeq: 1 },
      });
      expect(snapshot.messages.find((message) => message.id === event.payload.messageId)?.seq).toBe(
        1,
      );
      expect(await handles.prisma.run.count()).toBe(0);
    },
  );

  it("keeps an updated card at its original message sequence", async () => {
    const bot = await createRepos(handles.prisma).createBot(actor, {
      name: "Card sequence bot",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc("onboarding/promptFocus", { botId: bot.id });
    const before = await rpc<ThreadSnapshot>("threads/get", { botId: bot.id });
    expect(before.messages).toHaveLength(1);
    const card = before.messages[0]!;
    expect(card.seq).toBe(0);
    for (let index = 0; index < 5; index++) {
      await appendEvent(handles.prisma, {
        spaceId: actor.spaceId,
        threadId: before.threadId,
        botId: bot.id,
        type: "thread.progress",
        payload: { blocks: [{ kind: "text", text: "Working" }] },
      });
    }
    await rpc("onboarding/dismissFocus", { botId: bot.id });
    const event = await firstEvent({ botId: bot.id }, 5);
    expect(event).toMatchObject({
      seq: 6,
      type: "thread.message.updated",
      payload: { messageId: card.id, messageSeq: 0 },
    });
    const after = await rpc<ThreadSnapshot>("threads/get", { botId: bot.id });
    expect(after.messages.find((message) => message.id === card.id)?.seq).toBe(0);
    expect(await handles.prisma.run.count()).toBe(0);
  });

  it("projects only the visible stopped action across live, paged and replayed reads", async () => {
    const { prisma } = handles;
    const { target } = await createTestThread();
    const { botId, threadId } = target;
    const { messageId } = await sendUserMessage(prisma, {
      ...target,
      userId: actor.userId,
      clientNonce: "stopped-action",
      trigger: "user",
      prompt: "Write",
      blocks: [{ kind: "text", text: "Write" }],
      createRun: false,
    });
    const scope = { ...target, userId: actor.userId, status: "cancelled" };
    const task = await prisma.task.create({ data: { ...scope, prompt: "Write" } });
    onTestFinished(async () => {
      await prisma.task.delete({ where: { id: task.id } });
    });
    const { id: runId } = await prisma.run.create({
      data: { ...scope, taskId: task.id, trigger: "user", sourceMessageId: messageId },
    });
    const { id: effectId } = await prisma.externalEffect.create({
      data: {
        spaceId: actor.spaceId,
        runId,
        idempotencyKey: runId,
        kind: "mcp__test__write",
        status: "executing",
        request: { text: "Private" },
        approvalReceipt: { direct: true, state: "unknown" },
      },
    });
    const terminal = await appendEvent(prisma, {
      ...target,
      type: "run.cancelled",
      runId,
      payload: {},
    });
    const pending = await firstEvent({ botId }, terminal.seq - 1);
    expect(pending.payload).toEqual({
      messageId,
      cancelledActions: [{ effectId, state: "unknown" }],
    });
    await prisma.message.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        threadId,
        botId,
        seq: i + 1,
        role: "bot",
        blocks: [{ kind: "text", text: "Later" }],
      })),
    });
    const latest = await rpc<ThreadSnapshot>("threads/get", { botId });
    expect(latest.messages).toHaveLength(100);
    expect(latest.messages.some((m) => m.id === messageId)).toBe(false);
    await prisma.externalEffect.update({
      where: { id: effectId },
      data: {
        status: "completed",
        result: { text: "Private result" },
        approvalReceipt: { direct: true, state: "succeeded", url: "https://example.test/private" },
      },
    });
    const marker = { type: "thread.meta" as const, payload: { cancelledActionRunId: runId } };
    const update = await appendEvent(prisma, { ...target, ...marker });
    const confirmed = { messageId, cancelledActions: [{ effectId, state: "succeeded" }] };
    const live = await firstEvent({ botId }, terminal.seq);
    expect(live.seq).toBe(update.seq);
    expect(live.payload).toEqual(confirmed);
    expect((await firstEvent({ botId }, terminal.seq - 1)).payload).toEqual(confirmed);
    const page = await rpc<ThreadMessagePage>("threads/messages", { botId, around: { messageId } });
    expect(page.messages.find((m) => m.id === messageId)?.cancelledActions).toEqual(
      confirmed.cancelledActions,
    );

    // The internal pointer cannot expose a receipt in another chat.
    const { target: other } = await createTestThread();
    const hidden = await appendEvent(prisma, { ...other, ...marker });
    const next = await appendEvent(prisma, { ...other, type: "thread.meta", payload: {} });
    expect((await firstEvent({ botId: other.botId }, hidden.seq - 1)).seq).toBe(next.seq);
  });
});
