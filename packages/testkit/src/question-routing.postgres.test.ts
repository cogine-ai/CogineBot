import { randomUUID } from "node:crypto";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import {
  BOT_SECRET_HTTP_REQUEST_KIND,
  callClientNonce,
  formatBotSecretHttpApprovalDetail,
  ONCE_ROUTINE_CRON,
  runSecretKind,
} from "@rakazo/core";
import {
  answerRunInput,
  appendEvent,
  createDb,
  createThreadMessage,
  loadRunHistoryMessages,
  loadTrackedWork,
  pauseRunForInput,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveThreadTarget, sendThreadMessage } from "../../../apps/api/src/thread-target.js";
import { reconcileStuckWork } from "../../adapters/src/stuck-work.js";
import {
  applyT3Observation,
  loadT3ContinuationContext,
} from "../../adapters/src/t3-thread-binding.js";
import { taskCatalogFromTool } from "../../adapters/src/task-catalog.js";
import { loadTaskOwnerMessages, taskOwnerMessageContext } from "../../adapters/src/task-context.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("question routing (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  const organizations: string[] = [];
  const users: string[] = [];
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!, {
      poolMax: 5,
      applicationName: "question-routing-fixture",
    });
  });
  afterAll(async () => {
    if (!db) return;
    await db.prisma.t3ThreadBinding.deleteMany({ where: { userId: { in: users } } });
    await db.prisma.organization.deleteMany({ where: { id: { in: organizations } } });
    await db.prisma.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function fixture(
    blocks: MessageBlock[] = [{ kind: "ask", text: "Which city?", status: "pending" }],
    group = false,
  ) {
    MessageBlockSchema.array().parse(blocks);
    const id = randomUUID();
    const userId = `question-user-${id}`;
    users.push(userId);
    await db.prisma.user.create({
      data: { id: userId, name: "Fixture", email: `${id}@example.test` },
    });
    const organization = await db.prisma.organization.create({
      data: { id: `question-org-${id}`, name: "Fixture", slug: id, createdAt: new Date() },
    });
    organizations.push(organization.id);
    const space = await db.prisma.space.create({
      data: { id: `question-space-${id}`, organizationId: organization.id, name: "Fixture" },
    });
    const bot = await db.prisma.bot.create({
      data: { spaceId: space.id, userId, name: "Fixture", color: "ink" },
    });
    const otherBot = group
      ? await db.prisma.bot.create({
          data: { spaceId: space.id, userId, name: "Second", color: "ink" },
        })
      : null;
    const chatGroup = otherBot
      ? await db.prisma.chatGroup.create({
          data: {
            spaceId: space.id,
            userId,
            name: "Group",
            members: { create: [{ botId: bot.id }, { botId: otherBot.id }] },
          },
        })
      : null;
    const thread = await db.prisma.thread.create({
      data: {
        spaceId: space.id,
        userId,
        ...(chatGroup ? { groupId: chatGroup.id } : { botId: bot.id }),
      },
    });
    const identity = { spaceId: space.id, userId, botId: bot.id, threadId: thread.id };
    const task = await db.prisma.task.create({
      data: { ...identity, prompt: "Original work", status: "running" },
    });
    const run = await db.prisma.run.create({
      data: {
        ...identity,
        taskId: task.id,
        trigger: "user",
        status: "waiting_input",
        checkpoint: "original-checkpoint",
      },
    });
    const card = await createThreadMessage(db.prisma, {
      threadId: thread.id,
      botId: bot.id,
      runId: run.id,
      role: "bot",
      blocks,
    });
    const enqueue = vi.fn(async () => {});
    const notify = vi.fn(async () => {});
    const actor = { spaceId: space.id, userId } as Actor;
    const target = await resolveThreadTarget(
      db.prisma,
      actor,
      chatGroup ? { groupId: chatGroup.id } : { botId: bot.id },
    );
    const send = (
      text: string,
      clientNonce = randomUUID(),
      mentions?: string[],
      replyToMessageId?: string,
    ) =>
      sendThreadMessage(
        { prisma: db.prisma, jobs: { enqueue } as never, events: { notify } as never },
        actor,
        target,
        { text, clientNonce, mentions, replyToMessageId },
      );
    return {
      ...identity,
      task,
      run,
      card,
      send,
      enqueue,
      notify,
      actor,
      target,
      otherBot,
      chatGroup,
    };
  }

  it.each([false, true])(
    "returns the original send event cursor on nonce replay (group: %s)",
    async (group) => {
      const f = await fixture(undefined, group);
      await db.prisma.thread.update({ where: { id: f.threadId }, data: { nextEventSeq: 40 } });
      const nonce = randomUUID();
      const sent = await f.send("Paris", nonce);
      const event = await db.prisma.event.findFirstOrThrow({
        where: { threadId: f.threadId, type: "thread.message.created" },
        orderBy: { seq: "desc" },
      });
      expect(sent.eventSeq).toBe(event.seq);
      expect(sent.eventSeq).toBeGreaterThan(sent.seq);
      const runCount = await db.prisma.run.count({ where: { threadId: f.threadId } });
      const messageCount = await db.prisma.message.count({ where: { threadId: f.threadId } });
      const later = await appendEvent(db.prisma, {
        spaceId: f.spaceId,
        botId: f.botId,
        threadId: f.threadId,
        type: "thread.meta",
        payload: {},
      });
      expect(later.seq).toBeGreaterThan(event.seq);
      expect(await f.send("Paris", nonce)).toEqual(sent);
      expect(await db.prisma.run.count({ where: { threadId: f.threadId } })).toBe(runCount);
      expect(await db.prisma.message.count({ where: { threadId: f.threadId } })).toBe(messageCount);
      await db.prisma.event.delete({ where: { id: event.id } });
      const unknown = await f.send("Paris", nonce);
      expect(unknown.seq).toBe(sent.seq);
      expect(unknown.eventSeq).toBeUndefined();
      expect(await db.prisma.run.count({ where: { threadId: f.threadId } })).toBe(runCount);
      expect(await db.prisma.message.count({ where: { threadId: f.threadId } })).toBe(messageCount);
    },
  );

  it.each(["screen", "voice", "clipped", "unmarked"] as const)(
    "requires an exact on-screen authenticated request approval for %s",
    async (mode) => {
      const id = randomUUID();
      const args = {
        name: "fixture_key",
        method: "POST",
        url: "https://example.org/report?q=full",
        body: '{"approved":"the whole body"}',
      };
      const detail = formatBotSecretHttpApprovalDetail(args)!;
      const f = await fixture([
        {
          kind: "ask",
          approvalEffectId: id,
          ...(mode !== "unmarked" ? { reviewMode: "screen" } : {}),
          text: "Review before secret_request",
          detail: mode === "clipped" ? detail.slice(0, -2) : detail,
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      ]);
      await db.prisma.externalEffect.create({
        data: {
          id,
          runId: f.run.id,
          spaceId: f.spaceId,
          kind: "secret_request",
          idempotencyKey: id,
          status: "intended",
          request: [BOT_SECRET_HTTP_REQUEST_KIND, { id: "fixture-key", revision: "rev" }, args],
        },
      });
      const answered = await answerRunInput(db.prisma, {
        spaceId: f.spaceId,
        threadId: f.threadId,
        runId: f.run.id,
        messageId: f.card.id,
        answeredByUserId: f.userId,
        answer: "allow",
        clientNonce: mode === "voice" ? callClientNonce("fixture") : undefined,
      });
      expect(answered).toBe(mode === "screen");
      expect(await db.prisma.externalEffect.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: mode === "screen" ? "approved" : "intended",
      });
    },
  );

  it("allows an owner to dismiss a legacy authenticated card without authorizing anything", async () => {
    const id = randomUUID();
    const f = await fixture([
      {
        kind: "ask",
        approvalEffectId: id,
        text: "Review before secret_request",
        status: "pending",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow this tool" },
          { id: "deny", label: "Deny" },
        ],
      },
    ]);
    await db.prisma.externalEffect.create({
      data: {
        id,
        runId: f.run.id,
        spaceId: f.spaceId,
        kind: "secret_request",
        idempotencyKey: id,
        status: "intended",
        request: { name: "fixture_key", url: "https://example.org/items" },
      },
    });
    const answer = (value: string) =>
      answerRunInput(db.prisma, {
        spaceId: f.spaceId,
        threadId: f.threadId,
        runId: f.run.id,
        messageId: f.card.id,
        answeredByUserId: f.userId,
        answer: value,
      });
    expect(await answer("allow")).toBe(false);
    expect(await answer("always")).toBe(false);
    expect(await db.prisma.actionApprovalRule.count({ where: { spaceId: f.spaceId } })).toBe(0);
    expect(await answer("deny")).toBe(true);
    expect(await db.prisma.externalEffect.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "denied",
    });
  });

  it("starts separate work after an intervening message and keeps the previous question answerable", async () => {
    const f = await fixture();
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      role: "bot",
      botId: f.botId,
      blocks: [{ kind: "text", text: "A newer conversation." }],
    });
    const sent = await f.send("Prepare another report.");
    expect(sent.runId).not.toBe(f.run.id);
    expect(await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({
      status: "waiting_input",
      checkpoint: "original-checkpoint",
    });
    expect(await db.prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
      status: f.task.status,
      prompt: "Original work",
    });
    expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject({
      blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
    });
    expect(sent.runIds).toEqual([sent.runId]);
    const lateReply = await f.send("Paris", undefined, undefined, f.card.id);
    expect(lateReply.runIds).toEqual([f.run.id]);
    expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject({
      blocks: [{ kind: "ask", text: "Which city?", status: "answered", answer: "Paris" }],
    });
  });

  it("answers the holding-bound routine question named by its catalog run ID", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    const holding = await db.prisma.scratchpadItem.create({
      data: { ...scope, title: "Trip planning" },
    });
    await db.prisma.run.update({
      where: { id: f.run.id },
      data: { trigger: "routine", holdingId: holding.id },
    });
    const otherTask = await db.prisma.task.create({
      data: { ...scope, prompt: "Check the date", status: "running" },
    });
    const otherRun = await db.prisma.run.create({
      data: { ...scope, taskId: otherTask.id, trigger: "user", status: "waiting_input" },
    });
    const otherCard = await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      runId: otherRun.id,
      role: "bot",
      blocks: [{ kind: "ask", status: "pending", text: "Which date?" }],
    });
    const catalog = await taskCatalogFromTool(
      { prisma: db.prisma },
      {
        ...scope,
        tools: [],
        workThreadId: f.threadId,
        workAssignees: true,
      },
    );
    const listed = catalog.workAssignees?.find((item) => item.id === f.run.id);
    expect(listed).toMatchObject({ id: f.run.id, question: { messageId: f.card.id } });

    const answer = `For ${listed!.id}: Seoul.`;
    const sent = await f.send(answer);
    expect(sent.runIds).toEqual([f.run.id]);
    const ownerMessage = await db.prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: f.threadId, seq: sent.seq } },
    });
    await expect(
      db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } }),
    ).resolves.toMatchObject({
      blocks: [{ kind: "ask", status: "answered", text: "Which city?", answer }],
    });
    await expect(
      db.prisma.message.findUniqueOrThrow({ where: { id: otherCard.id } }),
    ).resolves.toMatchObject({
      blocks: [{ kind: "ask", status: "pending", text: "Which date?" }],
    });
    await expect(
      db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } }),
    ).resolves.toMatchObject({
      ownerMessageIds: [ownerMessage.id, expect.stringMatching(/^answer:/)],
    });
  });

  async function grantOwnerMembership(fixtureScope: { spaceId: string; userId: string }) {
    const { organizationId } = await db.prisma.space.findUniqueOrThrow({
      where: { id: fixtureScope.spaceId },
    });
    await db.prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: fixtureScope.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await db.prisma.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: fixtureScope.spaceId,
        organizationId,
        userId: fixtureScope.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
  }

  it("links a named owner correction to the following T3 wake without a new dispatch", async () => {
    const f = await fixture();
    await grantOwnerMembership(f);
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    await db.prisma.run.update({ where: { id: f.run.id }, data: { status: "completed" } });
    const binding = (title: string, t3ThreadId: string) =>
      db.prisma.t3ThreadBinding.create({
        data: {
          ...scope,
          title,
          t3ThreadId,
          serverId: "fixture-t3",
          sourceRunId: f.run.id,
          runId: "t3-run",
          messagePosition: -1,
        },
      });
    const target = await binding("Q2 Export format", "thread-q2");
    const other = await binding("Q20 Image import", "thread-q20");
    const waitingTask = await db.prisma.task.create({
      data: { ...scope, prompt: "Choose a timezone", status: "queued" },
    });
    const waitingRun = await db.prisma.run.create({
      data: { ...scope, taskId: waitingTask.id, status: "waiting_input", trigger: "user" },
    });
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      runId: waitingRun.id,
      role: "bot",
      blocks: [{ kind: "ask", text: "Which timezone?", status: "pending" }],
    });
    const correction = "Hold Q2 until I confirm.";
    const message = await f.send(correction);
    expect(message.runId).not.toBe(waitingRun.id);
    expect((await db.prisma.run.findUniqueOrThrow({ where: { id: waitingRun.id } })).status).toBe(
      "waiting_input",
    );
    await db.prisma.run.update({ where: { id: message.runId! }, data: { status: "completed" } });
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      runId: message.runId,
      role: "bot",
      blocks: [{ kind: "text", text: "Understood." }],
    });
    expect(await loadTrackedWork(db.prisma, f.actor)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: target.id, botId: f.botId, title: target.title }),
      ]),
    );
    expect(
      (await db.prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: other.id } }))
        .ownerMessageIds,
    ).toEqual([]);
    const wake = await applyT3Observation(
      {
        prisma: db.prisma,
        jobs: { enqueue: f.enqueue } as never,
        events: { notify: f.notify } as never,
      },
      target.id,
      {
        source: "push",
        title: target.title,
        status: "completed",
        latestRunId: "t3-run",
        activeRunId: null,
        pending: null,
        latestMessage: { text: "Complete", role: "assistant" },
      },
    );
    expect(wake?.woke).toBe(true);
    const run = await db.prisma.run.findUniqueOrThrow({
      where: {
        id: (await db.prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: target.id } }))
          .wakeRunId!,
      },
    });
    const continuation = await loadT3ContinuationContext(db.prisma, run);
    expect(
      await loadTaskOwnerMessages(db.prisma, scope, continuation?.ownerMessageIds ?? []),
    ).toEqual([expect.objectContaining({ text: correction })]);
  });

  it("includes an owner correction in the input for a scheduled check on a completed T3 thread", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    await db.prisma.run.update({ where: { id: f.run.id }, data: { status: "completed" } });
    const target = await db.prisma.t3ThreadBinding.create({
      data: {
        ...scope,
        title: "Q2 Export format",
        t3ThreadId: "export-format",
        serverId: "fixture-t3",
        status: "completed",
        terminalRunId: "finished-executor",
        watching: false,
      },
    });
    const check = await db.prisma.routine.create({
      data: {
        ...scope,
        name: "Read verification",
        prompt: "Read verification",
        t3ThreadId: target.t3ThreadId,
        active: true,
        nextRunAt: new Date(Date.now() + 60000),
        crons: [ONCE_ROUTINE_CRON],
      },
    });
    const correction = "Q2先暂停发布。";
    const sent = await f.send(correction);
    const owner = await db.prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: f.threadId, seq: sent.seq } },
    });
    await db.prisma.run.update({ where: { id: sent.runId! }, data: { status: "completed" } });
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      runId: sent.runId,
      role: "bot",
      blocks: [{ kind: "text", text: "Understood." }],
    });
    const checkRun = await db.prisma.run.create({
      data: {
        ...scope,
        taskId: f.task.id,
        routineId: check.id,
        trigger: "routine",
        status: "queued",
      },
    });
    const continuation = await loadT3ContinuationContext(db.prisma, checkRun);
    expect(continuation?.bindingId).toBe(target.id);
    const ownerMessages = await loadTaskOwnerMessages(
      db.prisma,
      scope,
      continuation?.ownerMessageIds ?? [],
    );
    expect(taskOwnerMessageContext(ownerMessages)).toContain(
      JSON.stringify({ id: owner.id, text: correction }),
    );

    const duplicate = await db.prisma.t3ThreadBinding.create({
      data: {
        ...scope,
        title: "Q2 Report import",
        t3ThreadId: "another-task",
        serverId: "fixture-t3",
      },
    });
    const ambiguous = await f.send("Q2需要更多样本。");
    const ambiguousMessage = await db.prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: f.threadId, seq: ambiguous.seq } },
    });
    const attached = await db.prisma.t3ThreadBinding.findMany({
      where: {
        id: { in: [target.id, duplicate.id] },
        ownerMessageIds: { has: ambiguousMessage.id },
      },
    });
    expect(attached).toEqual([]);
  });

  it("keeps a named correction out of a sibling T3 thread and unrelated running chat", async () => {
    const f = await fixture();
    await grantOwnerMembership(f);
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    await db.prisma.run.update({
      where: { id: f.run.id },
      data: { status: "running", origin: "human" },
    });
    const request = await db.prisma.run.create({
      data: {
        ...scope,
        taskId: f.task.id,
        trigger: "bot_message",
        status: "completed",
        origin: "bot_peer",
      },
    });
    const [target, sibling] = await Promise.all(
      ["Q2 Export", "Q3 Preview"].map((title) =>
        db.prisma.t3ThreadBinding.create({
          data: {
            ...scope,
            title,
            t3ThreadId: title,
            serverId: "fixture-t3",
            requestRunId: request.id,
          },
        }),
      ),
    );
    const correction = "Q2 should use the compact layout.";
    const sent = await f.send(correction);
    expect(sent.runId).toBeDefined();
    expect(sent.runId).not.toBe(f.run.id);
    const owner = await db.prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: f.threadId, seq: sent.seq } },
    });
    expect(owner.runId).toBe(sent.runId);
    expect(
      await db.prisma.steeringMessage.findFirst({ where: { messageId: owner.id } }),
    ).toBeNull();
    await expect(
      db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } }),
    ).resolves.toMatchObject({
      ownerMessageIds: [],
    });
    for (const binding of [target!, sibling!]) {
      const wake = await applyT3Observation(
        {
          prisma: db.prisma,
          jobs: { enqueue: f.enqueue } as never,
          events: { notify: f.notify } as never,
        },
        binding.id,
        {
          source: "push",
          title: binding.title,
          status: "completed",
          latestRunId: binding.id,
          activeRunId: null,
          pending: null,
          latestMessage: { text: "Complete", role: "assistant" },
        },
      );
      expect(wake?.woke).toBe(true);
      const saved = await db.prisma.t3ThreadBinding.findUniqueOrThrow({
        where: { id: binding.id },
      });
      const run = await db.prisma.run.findUniqueOrThrow({ where: { id: saved.wakeRunId! } });
      const context = await loadT3ContinuationContext(db.prisma, run);
      const ownerMessages = await loadTaskOwnerMessages(
        db.prisma,
        scope,
        context?.ownerMessageIds ?? [],
      );
      if (binding.id === target!.id) {
        expect(ownerMessages).toContainEqual(
          expect.objectContaining({ id: owner.id, text: correction }),
        );
      } else {
        expect(ownerMessages).toEqual([]);
      }
    }
  });

  it.each([false, true])(
    "keeps obsolete T3 wake replies out of a new board task (board: %s)",
    async (board) => {
      const f = await fixture();
      const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
      const root = await db.prisma.run.create({
        data: {
          ...scope,
          taskId: f.task.id,
          status: "completed",
          trigger: "work_pool",
          origin: "work_pool",
        },
      });
      const holding = await db.prisma.scratchpadItem.create({
        data: { ...scope, title: "Current assignment" },
      });
      const binding = await db.prisma.t3ThreadBinding.create({
        data: {
          ...scope,
          serverId: "fixture-t3",
          t3ThreadId: "reused-thread",
          workPoolRunId: root.id,
          holdingId: holding.id,
          watching: true,
        },
      });
      const wakeCard = async (current: boolean) => {
        const run = await db.prisma.run.create({
          data: {
            ...scope,
            taskId: f.task.id,
            trigger: current || board ? "work_pool" : "cloud_agent",
            status: "completed",
            clientNonce: `t3-wake:${binding.id}:terminal:${current ? "current" : "old"}`,
            workPoolSourceRunId: current ? root.id : board ? f.run.id : null,
          },
        });
        return createThreadMessage(db.prisma, {
          threadId: f.threadId,
          role: "bot",
          botId: f.botId,
          runId: run.id,
          blocks: [{ kind: "text", text: current ? "Current report" : "Old report" }],
        });
      };
      const old = await wakeCard(false);
      await f.send("Change the date for the old report.", undefined, undefined, old.id);
      await expect(
        db.prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: binding.id } }),
      ).resolves.toMatchObject({
        ownerMessageIds: [],
      });
      const current = await wakeCard(true);
      const sent = await f.send(
        "Change the date for the current report.",
        undefined,
        undefined,
        current.id,
      );
      const owner = await db.prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: f.threadId, seq: sent.seq } },
      });
      await expect(
        db.prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: binding.id } }),
      ).resolves.toMatchObject({
        ownerMessageIds: [owner.id],
      });
      await expect(
        db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } }),
      ).resolves.toMatchObject({
        ownerMessageIds: [owner.id],
      });
    },
  );

  it("leaves both questions pending until the owner names one", async () => {
    const f = await fixture();
    const identity = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    const task = await db.prisma.task.create({
      data: { ...identity, prompt: "Choose availability", status: "queued" },
    });
    const other = await db.prisma.run.create({
      data: { ...identity, taskId: task.id, status: "waiting_input", trigger: "holding" },
    });
    const question = "Keep the export enabled?";
    const nextCard = await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      runId: other.id,
      role: "bot",
      blocks: [{ kind: "ask", text: question, status: "pending" }],
    });
    const unrelated = await f.send("Prepare a report.");
    expect(unrelated.runIds).not.toContain(other.id);
    expect(unrelated.runIds).not.toContain(f.run.id);
    expect((await f.send("Yes", undefined, undefined, nextCard.id)).runIds).toEqual([other.id]);
    expect((await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).status).toBe(
      "waiting_input",
    );
    const resumed = await db.prisma.run.findUniqueOrThrow({ where: { id: other.id } });
    expect(
      (await loadTaskOwnerMessages(db.prisma, identity, resumed.ownerMessageIds)).map(
        ({ text }) => text,
      ),
    ).toContain(`Bot question: ${JSON.stringify(question)}\nOwner answer: "Yes"`);
    expect(
      (await db.prisma.message.findUniqueOrThrow({ where: { id: nextCard.id } })).blocks,
    ).toMatchObject([{ status: "answered", answer: "Yes" }]);
    expect((await f.send("Paris", undefined, undefined, f.card.id)).runIds).toEqual([f.run.id]);
  });

  it("carries a verified answer into the T3 session that its owner chat run launched", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    const binding = await db.prisma.t3ThreadBinding.create({
      data: {
        ...scope,
        serverId: "fixture-t3",
        t3ThreadId: "thread-export",
        sourceRunId: f.run.id,
      },
    });
    expect((await f.send("Paris", undefined, undefined, f.card.id)).runId).toBe(f.run.id);
    const updated = await db.prisma.t3ThreadBinding.findUniqueOrThrow({
      where: { id: binding.id },
    });
    expect(await loadTaskOwnerMessages(db.prisma, scope, updated.ownerMessageIds)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'Bot question: "Which city?"\nOwner answer: "Paris"' }),
      ]),
    );
  });

  it("propagates an owner reply across the teammate request, T3 binding, and holding", async () => {
    const f = await fixture();
    const scope = { spaceId: f.spaceId, userId: f.userId, botId: f.botId, threadId: f.threadId };
    const request = await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      role: "user",
      runId: f.run.id,
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: "requester",
          fromBotName: "Requester",
          intent: "request",
          text: "Check the export.",
        },
      ],
    });
    await db.prisma.run.update({
      where: { id: f.run.id },
      data: { origin: "bot_peer", trigger: "bot_message", sourceMessageId: request.id },
    });
    const holding = await db.prisma.scratchpadItem.create({
      data: { ...scope, title: "Export check" },
    });
    const binding = await db.prisma.t3ThreadBinding.create({
      data: {
        ...scope,
        serverId: "fixture-t3",
        t3ThreadId: "thread-linked",
        requestRunId: f.run.id,
        holdingId: holding.id,
      },
    });
    const correction = "Use a smaller sample.";
    const sent = await f.send(correction, undefined, undefined, request.id);
    const ownerMessage = await db.prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: f.threadId, seq: sent.seq } },
    });
    await expect(
      db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } }),
    ).resolves.toMatchObject({
      ownerMessageIds: [ownerMessage.id],
    });
    await expect(
      db.prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: binding.id } }),
    ).resolves.toMatchObject({ ownerMessageIds: expect.arrayContaining([ownerMessage.id]) });
    await expect(
      db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding.id } }),
    ).resolves.toMatchObject({ ownerMessageIds: [ownerMessage.id] });
  });

  it("intersects the channel and task history filters", async () => {
    const f = await fixture(undefined, true);
    const insert = (role: "bot" | "user", runId: string | undefined, blocks: MessageBlock[]) =>
      createThreadMessage(db.prisma, { threadId: f.threadId, role, runId, blocks });
    // The channel selector recognizes the trusted marker stamped by inbound messaging.
    const channel = (channelId: string) =>
      [{ kind: "channel_message", channelId }] as MessageBlock[];
    const source = await insert("user", undefined, channel("channel-a"));
    await insert("user", undefined, channel("channel-a"));
    await insert("user", f.run.id, channel("channel-b"));
    const result = await loadRunHistoryMessages(
      db.prisma,
      { ...f.run, sourceMessageId: source.id },
      30,
      "channel-a",
      true,
    );
    expect(result.map(({ id }) => id)).toEqual([source.id, f.card.id]);
  });

  it("answers an ordinary question by replying to its card", async () => {
    const f = await fixture();
    const sent = await f.send("Paris", undefined, undefined, f.card.id);
    expect(sent.runId).toBe(f.run.id);
    expect(await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({
      status: "queued",
    });
    expect(await db.prisma.task.findUniqueOrThrow({ where: { id: f.task.id } })).toMatchObject({
      prompt: "Paris",
    });
    expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject({
      blocks: [{ kind: "ask", text: "Which city?", status: "answered", answer: "Paris" }],
    });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it.each([
    "secret",
    "approval",
    "plain-secret",
    "secret-plain",
    "plain-approval",
    "approval-plain",
  ])("preserves %s cards and effects when unrelated work starts", async (kind) => {
    const effectId = randomUUID();
    const ordinary = { kind: "ask" as const, text: "Ordinary", status: "pending" as const };
    const protectedAsk: MessageBlock = {
      kind: "ask",
      text: "Protected",
      status: "pending",
      ...(kind.includes("secret")
        ? { input: "secret" as const }
        : { approvalEffectId: effectId, actions: [{ id: "allow", label: "Allow" }] }),
    };
    const blocks = kind.startsWith("plain-")
      ? [ordinary, protectedAsk]
      : kind.endsWith("-plain")
        ? [protectedAsk, ordinary]
        : [protectedAsk];
    const f = await fixture(blocks);
    const effect = await db.prisma.externalEffect.create({
      data: {
        id: effectId,
        spaceId: f.spaceId,
        runId: f.run.id,
        kind: "request_secret",
        idempotencyKey: effectId,
        status: "intended",
        request: {},
      },
    });
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      role: "bot",
      botId: f.botId,
      blocks: [{ kind: "text", text: "Newer context" }],
    });
    const before = await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } });
    const sent = await f.send("allow");
    expect(sent.runId).not.toBe(f.run.id);
    expect(await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).toEqual(before);
    expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject({
      blocks,
    });
    expect(await db.prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).toEqual(
      effect,
    );
  });

  it("preserves an unanswered Run's checkpoint and temporary input during other work", async () => {
    const f = await fixture();
    const checkpoint = await db.prisma.externalEffect.create({
      data: {
        spaceId: f.spaceId,
        runId: f.run.id,
        kind: "runtime_checkpoint",
        status: "runtime_checkpoint",
        idempotencyKey: JSON.stringify(["runtime_checkpoint", f.run.id]),
        request: { blob: "unstarted tail" },
      },
    });
    const real = await db.prisma.externalEffect.create({
      data: {
        spaceId: f.spaceId,
        runId: f.run.id,
        kind: "send_email",
        status: "completed",
        idempotencyKey: randomUUID(),
        request: { subject: "Already sent" },
        result: { delivered: true },
      },
    });
    const temporary = await db.prisma.secret.create({
      data: {
        spaceId: f.spaceId,
        userId: f.userId,
        kind: runSecretKind(f.run.id),
        ciphertext: "synthetic-temporary",
      },
    });
    const unrelated = await db.prisma.secret.create({
      data: {
        spaceId: f.spaceId,
        userId: f.userId,
        kind: "model-key",
        ciphertext: "synthetic-retained",
      },
    });
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      role: "bot",
      botId: f.botId,
      blocks: [{ kind: "text", text: "Newer context" }],
    });
    await f.send("New task");
    expect(await db.prisma.externalEffect.findUnique({ where: { id: checkpoint.id } })).toEqual(
      checkpoint,
    );
    expect(await db.prisma.secret.findUnique({ where: { id: temporary.id } })).toEqual(temporary);
    expect(await db.prisma.secret.findUniqueOrThrow({ where: { id: unrelated.id } })).toEqual(
      unrelated,
    );
    expect(await db.prisma.externalEffect.findUniqueOrThrow({ where: { id: real.id } })).toEqual(
      real,
    );
  });

  it("routes a group to new work while preserving the ordinary question history", async () => {
    const f = await fixture(undefined, true);
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      role: "bot",
      botId: f.otherBot!.id,
      blocks: [{ kind: "text", text: "Another bot replied" }],
    });
    const sent = await f.send("Everyone, prepare the report.", randomUUID(), [
      f.botId,
      f.otherBot!.id,
    ]);
    expect(sent.runIds).toHaveLength(2);
    expect(sent.runIds).not.toContain(f.run.id);
    expect(await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({
      status: "waiting_input",
    });
    expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject({
      blocks: [
        {
          kind: "ask",
          text: "Which city?",
          status: "pending",
        },
      ],
    });
  });

  it("releases the old execution lease within the input pause transaction", async () => {
    const f = await fixture();
    const computer = await db.prisma.computer.create({
      data: {
        spaceId: f.spaceId,
        userId: f.userId,
        kind: "container",
        scopeKey: randomUUID(),
        homeKey: randomUUID(),
        state: "running",
      },
    });
    await db.prisma.bot.update({ where: { id: f.botId }, data: { computerId: computer.id } });
    await db.prisma.run.update({
      where: { id: f.run.id },
      data: {
        status: "running",
        leaseOwner: "old-worker",
        leaseFence: 7,
        leaseExpiresAt: new Date(Date.now() + 300_000),
      },
    });
    const attempt = await db.prisma.attempt.create({
      data: { runId: f.run.id, fence: 7, status: "running" },
    });
    const lease = await db.prisma.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: f.botId,
        runId: f.run.id,
        fence: 9,
        expiresAt: new Date(Date.now() + 300_000),
      },
    });
    const paused = await pauseRunForInput(db.prisma, {
      spaceId: f.spaceId,
      threadId: f.threadId,
      botId: f.botId,
      runId: f.run.id,
      attemptId: attempt.id,
      leaseOwner: "old-worker",
      leaseFence: 7,
      blocks: [{ kind: "ask", text: "Waiting", status: "pending" }],
    });
    expect(paused).toBe(true);
    expect(
      (
        await db.prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: lease.id } })
      ).expiresAt.getTime(),
    ).toBeLessThanOrEqual(Date.now());
  });
  it.each(["secret", "approval"])(
    "keeps the latest %s card pending when composer text starts new work",
    async (kind) => {
      const effectId = randomUUID();
      const protectedAsk: MessageBlock = {
        kind: "ask",
        text: "Protected",
        status: "pending",
        ...(kind === "secret"
          ? { input: "secret" as const }
          : {
              approvalEffectId: effectId,
              actions: [
                { id: "allow", label: "Allow" },
                { id: "deny", label: "Deny" },
              ],
            }),
      };
      const f = await fixture([protectedAsk]);
      const effect = await db.prisma.externalEffect.create({
        data: {
          id: effectId,
          spaceId: f.spaceId,
          runId: f.run.id,
          kind: "request_secret",
          idempotencyKey: effectId,
          status: "intended",
          request: {},
        },
      });
      const sent = await f.send("continue");
      expect(sent.runId).not.toBe(f.run.id);
      expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject(
        { blocks: [protectedAsk] },
      );
      expect(
        await db.prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } }),
      ).toEqual(effect);
    },
  );

  it.each(["secret", "approval"])(
    "answers only the ordinary first block of a latest mixed %s card",
    async (kind) => {
      const effectId = randomUUID();
      const ordinary: MessageBlock = { kind: "ask", text: "Ordinary", status: "pending" };
      const protectedAsk: MessageBlock = {
        kind: "ask",
        text: "Protected",
        status: "pending",
        ...(kind === "secret"
          ? { input: "secret" as const }
          : {
              approvalEffectId: effectId,
              actions: [
                { id: "allow", label: "Allow" },
                { id: "deny", label: "Deny" },
              ],
            }),
      };
      const f = await fixture([ordinary, protectedAsk]);
      const effect = await db.prisma.externalEffect.create({
        data: {
          id: effectId,
          spaceId: f.spaceId,
          runId: f.run.id,
          kind: "request_secret",
          idempotencyKey: effectId,
          status: "intended",
          request: {},
        },
      });
      expect((await f.send("continue", undefined, undefined, f.card.id)).runId).toBe(f.run.id);
      expect(await db.prisma.message.findUniqueOrThrow({ where: { id: f.card.id } })).toMatchObject(
        { blocks: [{ ...ordinary, status: "answered", answer: "continue" }, protectedAsk] },
      );
      expect(
        await db.prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } }),
      ).toEqual(effect);
    },
  );

  it("serializes simultaneous same-nonce sends behind the real thread lock", async () => {
    const f = await fixture();
    await createThreadMessage(db.prisma, {
      threadId: f.threadId,
      botId: f.botId,
      role: "bot",
      blocks: [{ kind: "text", text: "Newer context" }],
    });
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const owner = db.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${f.threadId} FOR UPDATE`;
      entered();
      await hold;
    });
    await locked;
    const nonce = randomUUID();
    const sends = [f.send("New report", nonce), f.send("New report", nonce)];
    try {
      await vi.waitFor(async () => {
        const [row] = await db.prisma.$queryRaw<
          Array<{ count: number }>
        >`SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'question-routing-fixture' AND wait_event_type = 'Lock' AND query ILIKE '%threads%'`;
        expect(row!.count).toBeGreaterThanOrEqual(2);
      });
    } finally {
      release();
      await Promise.allSettled([owner, ...sends]);
    }
    await owner;
    const [a, b] = await Promise.all(sends);
    expect(a).toEqual(b);
    expect(
      await db.prisma.message.count({ where: { threadId: f.threadId, clientNonce: nonce } }),
    ).toBe(1);
    expect(await db.prisma.run.count({ where: { threadId: f.threadId } })).toBe(2);
    expect(await db.prisma.event.count({ where: { runId: f.run.id, type: "run.cancelled" } })).toBe(
      0,
    );
  });

  it.each([false, true])(
    "reminds once at the handoff deadline without cancelling or interrupting an active screen=%s",
    async (hasScreen) => {
      const f = await fixture();
      const now = new Date();
      await db.prisma.run.update({
        where: { id: f.run.id },
        data: { status: "waiting_takeover", updatedAt: new Date(now.getTime() - 30 * 60_000) },
      });
      if (hasScreen) {
        const computer = await db.prisma.computer.create({
          data: {
            spaceId: f.spaceId,
            userId: f.userId,
            kind: "container",
            scopeKey: randomUUID(),
            homeKey: randomUUID(),
            state: "running",
            controlHolder: "none",
            controlBotId: f.botId,
            controlRunId: f.run.id,
            controlLeaseId: randomUUID(),
            controlLeaseExpiresAt: new Date(now.getTime() - 60_000),
          },
        });
        await db.prisma.bot.update({ where: { id: f.botId }, data: { computerId: computer.id } });
      }
      const deps = {
        prisma: db.prisma,
        jobs: { enqueue: f.enqueue } as never,
        events: { notify: f.notify } as never,
        batchSize: 100,
        now: new Date(now.getTime() - 1),
      };
      await reconcileStuckWork(deps);
      expect((await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).status).toBe(
        "waiting_takeover",
      );
      await reconcileStuckWork({ ...deps, now });
      expect((await db.prisma.run.findUniqueOrThrow({ where: { id: f.run.id } })).status).toBe(
        "waiting_takeover",
      );
      await reconcileStuckWork({ ...deps, now });
      expect(
        await db.prisma.event.count({ where: { runId: f.run.id, type: "run.cancelled" } }),
      ).toBe(0);
      const reminders = await db.prisma.message.findMany({
        where: { runId: f.run.id, clientNonce: { startsWith: "takeover-reminder:" } },
      });
      expect(reminders).toHaveLength(hasScreen ? 0 : 1);
      if (!hasScreen)
        expect(reminders[0]?.blocks).toEqual([
          { kind: "meta", text: expect.stringContaining("takeover card") },
        ]);
    },
  );
});
