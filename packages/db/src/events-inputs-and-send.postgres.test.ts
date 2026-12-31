import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { BOT_SECRET_VALUE_MAX_LENGTH } from "@rakazo/contracts";
import { ALLOW_RUN_WEB_READ_ACTION } from "@rakazo/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import type { RunSecretWriter } from "./events.js";
import {
  answerRunInput,
  answerWaitingRunWithTextInTransaction,
  sendUserMessage,
} from "./events.js";
import { RUN_TURN_CHECKPOINT_KIND, saveRunTurnCheckpoint } from "./run-turn-checkpoint.js";
import { IsolationError } from "./scope.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

function createFanout() {
  const published: Array<{ topic: string; payload: string }> = [];
  const fanout: RealtimeFanout = {
    describe: () => ({
      id: "test",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { distributed: false, push: true },
    }),
    async publish(topic, payload) {
      published.push({ topic, payload });
    },
    async subscribe() {
      return async () => undefined;
    },
    async close() {},
  };
  return { fanout, published };
}

function createSecretWriter() {
  const stored: Array<Omit<Parameters<RunSecretWriter["store"]>[0], "tx">> = [];
  const writer: RunSecretWriter = {
    async store({ tx: _tx, ...rest }) {
      stored.push(rest);
    },
  };
  return { writer, stored };
}

describe.skipIf(!enabled).sequential("events run inputs and sendUserMessage (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `evinp-org-${suffix}`;
  const spaceId = `evinp-space-${suffix}`;
  const userId = `evinp-owner-${suffix}`;
  const otherUserId = `evinp-other-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const now = new Date();
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Run Owner", email: `${userId}@example.test` },
        { id: otherUserId, name: "Other Member", email: `${otherUserId}@example.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Events Input Org", slug: organizationId, createdAt: now },
    });
    await prisma.member.createMany({
      data: [
        {
          id: `mem-owner-${suffix}`,
          organizationId,
          userId,
          role: "owner",
          createdAt: now,
        },
        {
          id: `mem-other-${suffix}`,
          organizationId,
          userId: otherUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Events Input Space", isDefault: true },
    });
    await prisma.spaceMember.createMany({
      data: [
        {
          id: `sm-owner-${suffix}`,
          spaceId,
          organizationId,
          userId,
          role: "owner",
          createdAt: now,
        },
        {
          id: `sm-other-${suffix}`,
          spaceId,
          organizationId,
          userId: otherUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.auditEvent.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  async function seedThread() {
    seq += 1;
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: `Bot ${seq}`, color: "blue" },
    });
    const thread = await prisma.thread.create({
      data: { spaceId, userId, botId: bot.id, nextMessageSeq: 1, nextEventSeq: 1 },
    });
    return { bot, thread };
  }

  async function seedWaitingRun(
    opts: {
      askBlock?: MessageBlock;
      extraBlocks?: MessageBlock[];
      sourceBlocks?: MessageBlock[];
      status?: string;
      trigger?: string;
      taskPrompt?: string;
      historySourceReferences?: unknown;
      leaseOwner?: string | null;
      leaseFence?: number;
      origin?: string;
    } = {},
  ) {
    const { bot, thread } = await seedThread();
    const sourceMessage = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 0,
        role: "user",
        authorUserId: userId,
        blocks: (opts.sourceBlocks ?? [{ kind: "text", text: "Do the task" }]) as never,
      },
    });
    const task = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        prompt: opts.taskPrompt ?? "Original task prompt",
        status: opts.status ?? "waiting_input",
      },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        sourceMessageId: sourceMessage.id,
        status: opts.status ?? "waiting_input",
        trigger: opts.trigger ?? "user",
        ...(opts.origin ? { origin: opts.origin } : {}),
        leaseOwner: opts.leaseOwner === undefined ? "worker-1" : opts.leaseOwner,
        leaseFence: opts.leaseFence ?? 2,
        startedAt: new Date("2026-09-01T12:00:00Z"),
        ...(opts.historySourceReferences !== undefined
          ? { historySourceReferences: opts.historySourceReferences as never }
          : {}),
      },
    });
    const askBlocks: MessageBlock[] = opts.askBlock
      ? [opts.askBlock, ...(opts.extraBlocks ?? [])]
      : [
          {
            kind: "ask",
            text: "Which environment?",
            status: "pending",
            actions: [
              { id: "choice-1", label: "Staging" },
              { id: "choice-2", label: "Production" },
            ],
          },
        ];
    const askMessage = await prisma.message.create({
      data: {
        threadId: thread.id,
        botId: bot.id,
        runId: run.id,
        seq: 1,
        role: "bot",
        blocks: askBlocks as never,
      },
    });
    await prisma.thread.update({
      where: { id: thread.id },
      data: { nextMessageSeq: 2 },
    });
    return { bot, thread, sourceMessage, task, run, askMessage };
  }

  it("answers ordinary prompts, handles spoken calls, custom replies, choice labels, and rejects duplicate answers", async () => {
    // 1. Standard choice selection + duplicate answer rejection + realtime publication
    const f1 = await seedWaitingRun();
    const { fanout, published } = createFanout();
    const accepted = await answerRunInput(
      prisma,
      {
        spaceId,
        threadId: f1.thread.id,
        runId: f1.run.id,
        messageId: f1.askMessage.id,
        answeredByUserId: userId,
        answer: "Production", // typed choice label maps to canonical choice id "prod"
      },
      fanout,
    );
    expect(accepted).toBe(true);
    expect(published).toHaveLength(1);
    const updatedMsg1 = await prisma.message.findUniqueOrThrow({ where: { id: f1.askMessage.id } });
    expect((updatedMsg1.blocks as MessageBlock[])[0]).toMatchObject({
      kind: "ask",
      status: "answered",
      answer: "choice-2",
    });
    const updatedRun1 = await prisma.run.findUniqueOrThrow({ where: { id: f1.run.id } });
    expect(updatedRun1.status).toBe("queued");

    // Answering an already answered prompt must return false without publishing again
    const duplicate = await answerRunInput(
      prisma,
      {
        spaceId,
        threadId: f1.thread.id,
        runId: f1.run.id,
        messageId: f1.askMessage.id,
        answeredByUserId: userId,
        answer: "staging",
      },
      fanout,
    );
    expect(duplicate).toBe(false);
    expect(published).toHaveLength(1);

    // 2. Spoken call answer records user utterance with call provenance and custom free-text reply
    const f2 = await seedWaitingRun();
    const spoken = await answerRunInput(prisma, {
      spaceId,
      threadId: f2.thread.id,
      runId: f2.run.id,
      messageId: f2.askMessage.id,
      answeredByUserId: userId,
      answer: "Use canary instead",
      clientNonce: "call:call-42:turn-1",
    });
    expect(spoken).toBe(true);
    const callMessages = await prisma.message.findMany({
      where: { threadId: f2.thread.id, role: "user", clientNonce: "call:call-42:turn-1" },
    });
    expect(callMessages).toHaveLength(1);
    expect(callMessages[0]!.clientNonce).toBe("call:call-42:turn-1");
    expect(callMessages[0]!.blocks).toEqual([{ kind: "text", text: "Use canary instead" }]);
    const answeredAsk2 = await prisma.message.findUniqueOrThrow({
      where: { id: f2.askMessage.id },
    });
    expect((answeredAsk2.blocks as MessageBlock[])[0]).toMatchObject({
      kind: "ask",
      status: "answered",
      answer: "Use canary instead",
    });
  });

  it("answerWaitingRunWithTextInTransaction answers ordinary questions but refuses approval and secret cards", async () => {
    const ordinary = await seedWaitingRun();
    const ordinaryResult = await prisma.$transaction((tx) =>
      answerWaitingRunWithTextInTransaction(tx, {
        spaceId,
        threadId: ordinary.thread.id,
        runId: ordinary.run.id,
        answeredByUserId: userId,
        answer: "Staging",
      }),
    );
    expect(ordinaryResult).not.toBeNull();
    expect((await prisma.run.findUniqueOrThrow({ where: { id: ordinary.run.id } })).status).toBe(
      "queued",
    );

    // Approval card MUST stay on the dedicated approval path
    const approval = await seedWaitingRun();
    const approvalEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: approval.run.id,
        kind: "shell",
        status: "intended",
        idempotencyKey: `${approval.run.id}:shell`,
        request: { command: "rm -rf /tmp/foo" },
      },
    });
    await prisma.message.update({
      where: { id: approval.askMessage.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Approve shell command?",
            status: "pending",
            approvalEffectId: approvalEffect.id,
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ] as never,
      },
    });
    const approvalTextRes = await prisma.$transaction((tx) =>
      answerWaitingRunWithTextInTransaction(tx, {
        spaceId,
        threadId: approval.thread.id,
        runId: approval.run.id,
        answeredByUserId: userId,
        answer: "allow",
      }),
    );
    expect(approvalTextRes).toBeNull();
    expect((await prisma.run.findUniqueOrThrow({ where: { id: approval.run.id } })).status).toBe(
      "waiting_input",
    );
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: approvalEffect.id } })).status,
    ).toBe("intended");

    // Secret card MUST stay on the dedicated secret path
    const secret = await seedWaitingRun({
      askBlock: {
        kind: "ask",
        text: "Paste API key",
        status: "pending",
        input: "secret",
        actions: [{ id: "deny", label: "Cancel" }],
      },
    });
    const secretTextRes = await prisma.$transaction((tx) =>
      answerWaitingRunWithTextInTransaction(tx, {
        spaceId,
        threadId: secret.thread.id,
        runId: secret.run.id,
        answeredByUserId: userId,
        answer: "sk-plain-text",
      }),
    );
    expect(secretTextRes).toBeNull();
    expect((await prisma.run.findUniqueOrThrow({ where: { id: secret.run.id } })).status).toBe(
      "waiting_input",
    );
  });

  it("enforces consequential approval rules: owner-only always-allow, offered-action bounds, matching effect, and run-scoped web read", async () => {
    // 1. Non-owner member CANNOT create an always-allow rule for the run owner
    const nonOwner = await seedWaitingRun();
    const nonOwnerEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: nonOwner.run.id,
        kind: "mail__send",
        status: "intended",
        idempotencyKey: `${nonOwner.run.id}:mail`,
        request: { to: "a@example.test" },
      },
    });
    await prisma.message.update({
      where: { id: nonOwner.askMessage.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Send email?",
            status: "pending",
            approvalEffectId: nonOwnerEffect.id,
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "always", label: "Always allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ] as never,
      },
    });
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: nonOwner.thread.id,
        runId: nonOwner.run.id,
        messageId: nonOwner.askMessage.id,
        answeredByUserId: otherUserId,
        answer: "always",
      }),
    ).toBe(false);
    expect(await prisma.actionApprovalRule.count({ where: { spaceId } })).toBe(0);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: nonOwner.run.id } })).status).toBe(
      "waiting_input",
    );

    // 2. Owner approving "allow" resumes WITHOUT overwriting the original task prompt
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: nonOwner.thread.id,
        runId: nonOwner.run.id,
        messageId: nonOwner.askMessage.id,
        answeredByUserId: userId,
        answer: "allow",
      }),
    ).toBe(true);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: nonOwner.task.id } })).prompt).toBe(
      "Original task prompt",
    );

    // 3. Rejects an action ("always") that the approval card did NOT offer
    const unoffered = await seedWaitingRun();
    const unofferedEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: unoffered.run.id,
        kind: "shell",
        status: "intended",
        idempotencyKey: `${unoffered.run.id}:shell`,
        request: { command: "echo hi" },
      },
    });
    await prisma.message.update({
      where: { id: unoffered.askMessage.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Approve one-time action?",
            status: "pending",
            approvalEffectId: unofferedEffect.id,
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ] as never,
      },
    });
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: unoffered.thread.id,
        runId: unoffered.run.id,
        messageId: unoffered.askMessage.id,
        answeredByUserId: userId,
        answer: "always",
      }),
    ).toBe(false);
    expect(await prisma.actionApprovalRule.count({ where: { spaceId } })).toBe(0);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: unoffered.run.id } })).status).toBe(
      "waiting_input",
    );

    // 4. Rejects approval when no matching intended ExternalEffect exists
    const noEffect = await seedWaitingRun({
      askBlock: {
        kind: "ask",
        text: "Approve missing effect?",
        status: "pending",
        approvalEffectId: "missing-effect-id",
        actions: [
          { id: "allow", label: "Allow" },
          { id: "deny", label: "Deny" },
        ],
      },
    });
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: noEffect.thread.id,
        runId: noEffect.run.id,
        messageId: noEffect.askMessage.id,
        answeredByUserId: userId,
        answer: "allow",
      }),
    ).toBe(false);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: noEffect.run.id } })).status).toBe(
      "waiting_input",
    );

    // 5. allow_run_web_read persists webReadApproved on the current run WITHOUT creating a permanent approval rule
    const webRead = await seedWaitingRun({
      historySourceReferences: {
        search: [{ threadId: "other-chat", messageId: "other-message" }],
        originals: [],
      },
    });
    const webReadEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: webRead.run.id,
        kind: "web_search",
        status: "intended",
        idempotencyKey: `${webRead.run.id}:web_search`,
        request: { query: "weather" },
      },
    });
    await prisma.message.update({
      where: { id: webRead.askMessage.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Review before web_search",
            status: "pending",
            approvalEffectId: webReadEffect.id,
            approvalReason: "cross_chat_history",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: ALLOW_RUN_WEB_READ_ACTION, label: "Allow web lookups for this run" },
              { id: "deny", label: "Deny" },
            ],
          },
        ] as never,
      },
    });
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: webRead.thread.id,
        runId: webRead.run.id,
        messageId: webRead.askMessage.id,
        answeredByUserId: userId,
        answer: ALLOW_RUN_WEB_READ_ACTION,
      }),
    ).toBe(true);
    expect(await prisma.actionApprovalRule.count({ where: { spaceId } })).toBe(0);
    const updatedWebReadRun = await prisma.run.findUniqueOrThrow({ where: { id: webRead.run.id } });
    expect(updatedWebReadRun.status).toBe("queued");
    expect(updatedWebReadRun.historySourceReferences).toMatchObject({
      search: [{ threadId: "other-chat", messageId: "other-message" }],
      originals: [],
      webReadApproved: true,
    });
  });

  it("enforces private checkpoint secret binding, redacts secrets, validates login cards, and blocks non-owner credential writes", async () => {
    // 1. Checkpoint-bound secret authorizes ONLY the server-bound intended effect and redacts secret from blocks & events
    const bound = await seedWaitingRun({
      status: "running",
      askBlock: {
        kind: "ask",
        text: "Provide secret token",
        status: "pending",
        input: "secret",
        actions: [{ id: "deny", label: "Cancel" }],
      },
    });
    const boundEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: bound.run.id,
        kind: "request_secret",
        status: "intended",
        idempotencyKey: `${bound.run.id}:secret-1`,
        request: { label: "Token" },
      },
    });
    const siblingEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: bound.run.id,
        kind: "request_secret",
        status: "intended",
        idempotencyKey: `${bound.run.id}:secret-2`,
        request: { label: "Other" },
      },
    });
    await saveRunTurnCheckpoint(
      prisma,
      { id: bound.run.id, spaceId },
      "worker-1",
      2,
      "opaque-turn-blob",
      boundEffect.id,
    );
    await prisma.run.update({ where: { id: bound.run.id }, data: { status: "waiting_input" } });
    const { writer: boundWriter, stored: boundStored } = createSecretWriter();
    const secretVal = "sk-ultra-sensitive-998877";
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: bound.thread.id,
          runId: bound.run.id,
          messageId: bound.askMessage.id,
          answeredByUserId: userId,
          answer: secretVal,
        },
        undefined,
        boundWriter,
      ),
    ).toBe(true);
    expect(boundStored).toHaveLength(1);
    expect(boundStored[0]).toMatchObject({
      plaintext: secretVal,
      runId: bound.run.id,
      userId,
      spaceId,
    });
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: boundEffect.id } })).status,
    ).toBe("approved");
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: siblingEffect.id } })).status,
    ).toBe("intended");

    // Verify plaintext secret NEVER appears in message.blocks or emitted event payloads
    const msgAfterSecret = await prisma.message.findUniqueOrThrow({
      where: { id: bound.askMessage.id },
    });
    expect(JSON.stringify(msgAfterSecret.blocks)).not.toContain(secretVal);
    expect((msgAfterSecret.blocks as MessageBlock[])[0]).toMatchObject({
      status: "answered",
      answer: "",
    });
    const eventsAfterSecret = await prisma.event.findMany({ where: { runId: bound.run.id } });
    expect(JSON.stringify(eventsAfterSecret)).not.toContain(secretVal);

    // 2. Corrupt/invalid checkpoint fails closed BEFORE calling runSecretWriter.store
    const corrupt = await seedWaitingRun({
      askBlock: {
        kind: "ask",
        text: "Provide secret token",
        status: "pending",
        input: "secret",
        actions: [{ id: "deny", label: "Cancel" }],
      },
    });
    const corruptEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: corrupt.run.id,
        kind: "request_secret",
        status: "intended",
        idempotencyKey: `${corrupt.run.id}:secret-corrupt`,
        request: { label: "Token" },
      },
    });
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: corrupt.run.id,
        kind: RUN_TURN_CHECKPOINT_KIND,
        status: RUN_TURN_CHECKPOINT_KIND,
        idempotencyKey: JSON.stringify([RUN_TURN_CHECKPOINT_KIND, corrupt.run.id]),
        request: { corrupted: true },
        result: "opaque-blob",
      },
    });
    const { writer: corruptWriter, stored: corruptStored } = createSecretWriter();
    await expect(
      answerRunInput(
        prisma,
        {
          spaceId,
          threadId: corrupt.thread.id,
          runId: corrupt.run.id,
          messageId: corrupt.askMessage.id,
          answeredByUserId: userId,
          answer: "sk-must-not-be-stored",
        },
        undefined,
        corruptWriter,
      ),
    ).rejects.toThrow("Unsupported turn checkpoint secret binding");
    expect(corruptStored).toHaveLength(0);
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: corruptEffect.id } })).status,
    ).toBe("intended");

    // 3. Non-owner member cannot save a credential as the run owner, and missing writer rejects secret asks
    const credRun = await seedWaitingRun({
      askBlock: {
        kind: "ask",
        text: "Save site login",
        status: "pending",
        input: "secret",
        purpose: "password",
        credential: {
          name: "site_login",
          origin: "https://portal.acme.test",
          auth: { type: "login" },
        },
        actions: [{ id: "deny", label: "Cancel" }],
      },
    });
    await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: credRun.run.id,
        kind: "request_secret",
        status: "intended",
        idempotencyKey: `${credRun.run.id}:cred-1`,
        request: { label: "Login" },
      },
    });
    const { writer: credWriter, stored: credStored } = createSecretWriter();

    // Missing runSecretWriter must reject
    expect(
      await answerRunInput(prisma, {
        spaceId,
        threadId: credRun.thread.id,
        runId: credRun.run.id,
        messageId: credRun.askMessage.id,
        answeredByUserId: userId,
        username: "ada@acme.test",
        answer: "super-pass-123",
      }),
    ).toBe(false);

    // Non-owner workspace member must be rejected before calling writer.store
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: credRun.thread.id,
          runId: credRun.run.id,
          messageId: credRun.askMessage.id,
          answeredByUserId: otherUserId,
          username: "ada@acme.test",
          answer: "super-pass-123",
        },
        undefined,
        credWriter,
      ),
    ).toBe(false);
    expect(credStored).toHaveLength(0);

    // Oversized password rejected before queueing
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: credRun.thread.id,
          runId: credRun.run.id,
          messageId: credRun.askMessage.id,
          answeredByUserId: userId,
          username: "ada@acme.test",
          answer: "x".repeat(BOT_SECRET_VALUE_MAX_LENGTH + 1),
        },
        undefined,
        credWriter,
      ),
    ).toBe(false);
    expect(credStored).toHaveLength(0);

    // Owner login submission stores username+password together and records NEITHER in message/events
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: credRun.thread.id,
          runId: credRun.run.id,
          messageId: credRun.askMessage.id,
          answeredByUserId: userId,
          username: "ada@acme.test",
          answer: "super-pass-123",
        },
        undefined,
        credWriter,
      ),
    ).toBe(true);
    expect(credStored).toHaveLength(1);
    expect(credStored[0]!.plaintext).toContain("ada@acme.test");
    expect(credStored[0]!.plaintext).toContain("super-pass-123");
    const loginMsg = await prisma.message.findUniqueOrThrow({
      where: { id: credRun.askMessage.id },
    });
    const loginEvents = await prisma.event.findMany({ where: { runId: credRun.run.id } });
    const serializedLogin = JSON.stringify({ blocks: loginMsg.blocks, events: loginEvents });
    expect(serializedLogin).not.toContain("ada@acme.test");
    expect(serializedLogin).not.toContain("super-pass-123");

    // 4. Rejects username on a non-login secret card
    const nonLogin = await seedWaitingRun({
      askBlock: {
        kind: "ask",
        text: "API token only",
        status: "pending",
        input: "secret",
        actions: [{ id: "deny", label: "Cancel" }],
      },
    });
    const { writer: nonLoginWriter } = createSecretWriter();
    expect(
      await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: nonLogin.thread.id,
          runId: nonLogin.run.id,
          messageId: nonLogin.askMessage.id,
          answeredByUserId: userId,
          username: "unexpected-user",
          answer: "token-123",
        },
        undefined,
        nonLoginWriter,
      ),
    ).toBe(false);
  });

  it("sendUserMessage commits atomically with idempotent replay, steers busy conversational runs, and holds messaging behind creation intro", async () => {
    // 1. Atomic message + run + event creation and idempotent clientNonce replay
    const t1 = await seedThread();
    const { fanout, published } = createFanout();
    const first = await sendUserMessage(
      prisma,
      {
        spaceId,
        threadId: t1.thread.id,
        botId: t1.bot.id,
        userId,
        blocks: [{ kind: "text", text: "Hello Chief" }],
        prompt: "Hello Chief",
        trigger: "user",
        clientNonce: `nonce-1-${suffix}`,
      },
      fanout,
    );
    expect(first.runId).toBeTruthy();
    expect(first.taskId).toBeTruthy();
    expect(published).toHaveLength(1);

    const replayed = await sendUserMessage(
      prisma,
      {
        spaceId,
        threadId: t1.thread.id,
        botId: t1.bot.id,
        userId,
        blocks: [{ kind: "text", text: "Hello Chief" }],
        prompt: "Hello Chief",
        trigger: "user",
        clientNonce: `nonce-1-${suffix}`,
      },
      fanout,
    );
    expect(replayed).toEqual(first);
    expect(published).toHaveLength(1);

    // 2. While conversational run is busy, a second message creates a steering row attached to busy.id (no parallel run)
    const steered = await sendUserMessage(prisma, {
      spaceId,
      threadId: t1.thread.id,
      botId: t1.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Add one more detail" }],
      prompt: "Add one more detail",
      trigger: "user",
      clientNonce: `nonce-2-${suffix}`,
    });
    expect(steered.runId).toBe(first.runId);
    expect(steered.taskId).toBeNull();
    const steeringRows = await prisma.steeringMessage.findMany({
      where: { messageId: steered.messageId },
    });
    expect(steeringRows).toHaveLength(1);
    expect(steeringRows[0]!.runId).toBe(first.runId);
    expect(await prisma.run.count({ where: { threadId: t1.thread.id } })).toBe(1);

    // 3. Messaging inbound arriving behind an active creation intro ("created") is held (runId: null) with originTrigger: "messaging"
    const intro = await seedWaitingRun({ status: "running", trigger: "created" });
    const identity = await prisma.messagingIdentity.create({
      data: {
        provider: "telegram",
        address: `tg-intro-${suffix}`,
        userId,
        spaceId,
        botId: intro.bot.id,
        verifiedAt: new Date(),
      },
    });
    const receiptKey = `rcpt-intro-${suffix}`;
    await prisma.messagingOutbound.create({
      data: {
        idempotencyKey: receiptKey,
        kind: "inbound",
        identityId: identity.id,
        threadId: intro.thread.id,
        body: "Hi from Telegram",
        status: "inbound",
      },
    });
    const heldResult = await sendUserMessage(prisma, {
      spaceId,
      threadId: intro.thread.id,
      botId: intro.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Hi from Telegram" }],
      prompt: "Hi from Telegram",
      trigger: "messaging",
      messagingReceiptKey: receiptKey,
      messagingOwnerIdentityId: identity.id,
    });
    expect(heldResult.taskId).toBeNull();
    const heldSteering = await prisma.steeringMessage.findFirstOrThrow({
      where: { messageId: heldResult.messageId },
    });
    expect(heldSteering.runId).toBeNull();
    expect(heldSteering.originTrigger).toBe("messaging");
  });

  it("sendUserMessage answers ordinary owner IM DM asks (including multi-select) but refuses approval, secret, and group channel runs", async () => {
    async function seedDmReceipt(botId: string, threadId: string, tag: string) {
      const identity = await prisma.messagingIdentity.create({
        data: {
          provider: "slack",
          address: `slack-${tag}-${suffix}`,
          userId,
          spaceId,
          botId,
          verifiedAt: new Date(),
        },
      });
      const receiptKey = `rcpt-${tag}-${suffix}`;
      await prisma.messagingOutbound.create({
        data: {
          idempotencyKey: receiptKey,
          kind: "inbound",
          identityId: identity.id,
          threadId,
          body: "DM reply",
          status: "inbound",
        },
      });
      return { identity, receiptKey };
    }

    // 1. Ordinary multi-select ask (messaging run) answered via verified owner IM DM resumes with canonical IDs
    const multi = await seedWaitingRun({
      trigger: "messaging",
      askBlock: {
        kind: "ask",
        text: "Select channels",
        status: "pending",
        actions: [
          { id: "choice-multiple-1", label: "Email" },
          { id: "choice-multiple-2", label: "SMS" },
        ],
      },
    });
    const dm1 = await seedDmReceipt(multi.bot.id, multi.thread.id, "multi");
    const res1 = await sendUserMessage(prisma, {
      spaceId,
      threadId: multi.thread.id,
      botId: multi.bot.id,
      userId,
      blocks: [{ kind: "text", text: "1, 2" }],
      prompt: "1, 2",
      trigger: "messaging",
      messagingReceiptKey: dm1.receiptKey,
      messagingOwnerIdentityId: dm1.identity.id,
    });
    expect(res1.runId).toBe(multi.run.id);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: multi.run.id } })).status).toBe(
      "queued",
    );
    const updatedMultiAsk = await prisma.message.findUniqueOrThrow({
      where: { id: multi.askMessage.id },
    });
    expect((updatedMultiAsk.blocks as MessageBlock[])[0]).toMatchObject({
      status: "answered",
      answer: "choice-multiple-1,choice-multiple-2",
    });

    // 2. Group channel_message waiting run MUST NOT be answered by a private owner IM DM — falls back to steering
    const groupWaiting = await seedWaitingRun({
      trigger: "messaging",
      askBlock: {
        kind: "ask",
        text: "Pick environment",
        status: "pending",
        actions: [
          { id: "choice-1", label: "Staging" },
          { id: "choice-2", label: "Production" },
        ],
      },
      sourceBlocks: [
        {
          kind: "channel_message",
          provider: "slack",
          channelId: "C123",
          fromAddress: "U123",
          fromLabel: "Teammate",
          text: "Check status",
        },
      ],
    });
    const dm2 = await seedDmReceipt(groupWaiting.bot.id, groupWaiting.thread.id, "group");
    const res2 = await sendUserMessage(prisma, {
      spaceId,
      threadId: groupWaiting.thread.id,
      botId: groupWaiting.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Staging" }],
      prompt: "Staging",
      trigger: "messaging",
      messagingReceiptKey: dm2.receiptKey,
      messagingOwnerIdentityId: dm2.identity.id,
    });
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: groupWaiting.run.id } })).status,
    ).toBe("waiting_input");
    const groupSteering = await prisma.steeringMessage.findFirstOrThrow({
      where: { messageId: res2.messageId },
    });
    expect(groupSteering.runId).toBe(groupWaiting.run.id);

    // 3. Approval card waiting run MUST NOT be answered by owner IM DM — falls back to steering
    const dmApproval = await seedWaitingRun({ trigger: "messaging" });
    const dmEffect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: dmApproval.run.id,
        kind: "shell",
        status: "intended",
        idempotencyKey: `${dmApproval.run.id}:deploy`,
        request: { command: "deploy" },
      },
    });
    await prisma.message.update({
      where: { id: dmApproval.askMessage.id },
      data: {
        blocks: [
          {
            kind: "ask",
            text: "Approve deploy?",
            status: "pending",
            approvalEffectId: dmEffect.id,
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ] as never,
      },
    });
    const dm3 = await seedDmReceipt(dmApproval.bot.id, dmApproval.thread.id, "approval");
    const res3 = await sendUserMessage(prisma, {
      spaceId,
      threadId: dmApproval.thread.id,
      botId: dmApproval.bot.id,
      userId,
      blocks: [{ kind: "text", text: "allow" }],
      prompt: "allow",
      trigger: "messaging",
      messagingReceiptKey: dm3.receiptKey,
      messagingOwnerIdentityId: dm3.identity.id,
    });
    expect((await prisma.run.findUniqueOrThrow({ where: { id: dmApproval.run.id } })).status).toBe(
      "waiting_input",
    );
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: dmEffect.id } })).status,
    ).toBe("intended");
    expect(
      await prisma.steeringMessage.findFirst({ where: { messageId: res3.messageId } }),
    ).not.toBeNull();
  });

  it("enforces exact on-screen shared Page approval decisions", async () => {
    const sharedPageDetail = "- <Text>Before</Text>\n+ <Text>After</Text>";
    const sharedPageRequest = {
      requestKind: "shared_page_update",
      args: { pageId: "page-1", edits: [{ find: "Before", replace: "After" }] },
      page: {
        id: "page-1",
        version: 1,
        generation: "a".repeat(64),
        candidateDigest: "b".repeat(64),
        title: "Report",
      },
      detail: sharedPageDetail,
    };

    const cases: Array<{
      scenario: string;
      decision?: string;
      expectedStatus?: "approved" | "denied";
      answeredByUserId?: string;
      clientNonce?: string;
      askOverride?: Record<string, unknown>;
      requestOverride?: Record<string, unknown>;
      kind?: string;
    }> = [
      { scenario: "owner allows once", decision: "allow", expectedStatus: "approved" },
      { scenario: "owner denies", decision: "deny", expectedStatus: "denied" },
      { scenario: "non-owner member", answeredByUserId: otherUserId },
      { scenario: "voice call approval", clientNonce: "call:call-1:turn-1" },
      { scenario: "forged always action", decision: "always" },
      { scenario: "missing screen review mode", askOverride: { reviewMode: undefined } },
      { scenario: "different title", askOverride: { text: "Update a different page?" } },
      { scenario: "different diff detail", askOverride: { detail: "Another diff" } },
      { scenario: "malformed stored page", requestOverride: { page: {} } },
      { scenario: "mismatched stored pageId", requestOverride: { args: { pageId: "page-2" } } },
      { scenario: "unbound effect kind", kind: "destination.write" },
    ];

    for (const c of cases) {
      const decision = c.decision ?? "allow";
      const seeded = await seedWaitingRun();
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: seeded.run.id,
          kind: c.kind ?? "save_page",
          status: "intended",
          idempotencyKey: `${seeded.run.id}:save-page`,
          request: { ...sharedPageRequest, ...c.requestOverride } as never,
        },
      });
      await prisma.message.update({
        where: { id: seeded.askMessage.id },
        data: {
          blocks: [
            {
              kind: "ask",
              approvalEffectId: effect.id,
              reviewMode: "screen",
              text: "Update shared page “Report”?",
              detail: sharedPageDetail,
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "deny", label: "Deny" },
                ...(decision === "always" ? [{ id: "always", label: "Always" }] : []),
              ],
              ...c.askOverride,
            },
          ] as never,
        },
      });

      const accepted = await answerRunInput(prisma, {
        spaceId,
        threadId: seeded.thread.id,
        runId: seeded.run.id,
        messageId: seeded.askMessage.id,
        answeredByUserId: c.answeredByUserId ?? userId,
        answer: decision,
        ...(c.clientNonce ? { clientNonce: c.clientNonce } : {}),
      });

      expect(accepted, c.scenario).toBe(Boolean(c.expectedStatus));
      const refreshedEffect = await prisma.externalEffect.findUniqueOrThrow({
        where: { id: effect.id },
      });
      const refreshedRun = await prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } });
      if (c.expectedStatus) {
        expect(refreshedEffect.status, c.scenario).toBe(c.expectedStatus);
        expect(refreshedRun.status, c.scenario).toBe("queued");
      } else {
        expect(refreshedEffect.status, c.scenario).toBe("intended");
        expect(refreshedRun.status, c.scenario).toBe("waiting_input");
      }
      expect(await prisma.actionApprovalRule.count({ where: { spaceId } }), c.scenario).toBe(0);
    }
  });

  it("enforces allow_run_web_read guards plus tool, batch, and canonical site approval rules", async () => {
    // 1. Negative guards on allow_run_web_read
    const webReadRejections: Array<{
      label: string;
      answeredByUserId?: string;
      approvalReason?: "cross_chat_history" | "new_website";
      kind?: string;
      request?: unknown;
      historySourceReferences?: unknown;
      origin?: string;
      trigger?: string;
      clientNonce?: string;
      requireToolRule?: string;
    }> = [
      { label: "wrong user", answeredByUserId: otherUserId },
      { label: "non-cross-chat card", approvalReason: "new_website" },
      { label: "non-web tool", kind: "shell", request: { command: "ls" } },
      { label: "connector envelope request", request: ["__catalog__", "web_search", {}] },
      { label: "missing history evidence", historySourceReferences: null },
      { label: "non-human origin", origin: "bot_peer" },
      { label: "routine trigger", trigger: "routine" },
      { label: "voice call answer", clientNonce: "call:abc:1" },
      { label: "matching require_approval rule", requireToolRule: "web_search" },
    ];

    for (const scenario of webReadRejections) {
      let tempRuleId: string | null = null;
      if (scenario.requireToolRule) {
        const rule = await prisma.actionApprovalRule.create({
          data: {
            spaceId,
            createdByUserId: userId,
            effect: "require_approval",
            matchKind: "tool",
            matchValue: scenario.requireToolRule,
          },
        });
        tempRuleId = rule.id;
      }
      try {
        const seeded = await seedWaitingRun({
          origin: scenario.origin,
          trigger: scenario.trigger ?? "user",
          historySourceReferences:
            "historySourceReferences" in scenario
              ? scenario.historySourceReferences
              : {
                  search: [{ threadId: "other-chat", messageId: "other-message" }],
                  originals: [],
                },
        });
        const effect = await prisma.externalEffect.create({
          data: {
            spaceId,
            runId: seeded.run.id,
            kind: scenario.kind ?? "web_search",
            status: "intended",
            idempotencyKey: `${seeded.run.id}:web-read-guard`,
            request: (scenario.request ?? { query: "weather" }) as never,
          },
        });
        await prisma.message.update({
          where: { id: seeded.askMessage.id },
          data: {
            blocks: [
              {
                kind: "ask",
                approvalEffectId: effect.id,
                approvalReason: scenario.approvalReason ?? "cross_chat_history",
                text: "Review before web_search",
                status: "pending",
                actions: [
                  { id: "allow", label: "Allow once" },
                  { id: ALLOW_RUN_WEB_READ_ACTION, label: "Allow web lookups for this run" },
                  { id: "deny", label: "Deny" },
                ],
              },
            ] as never,
          },
        });
        const accepted = await answerRunInput(prisma, {
          spaceId,
          threadId: seeded.thread.id,
          runId: seeded.run.id,
          messageId: seeded.askMessage.id,
          answeredByUserId: scenario.answeredByUserId ?? userId,
          answer: ALLOW_RUN_WEB_READ_ACTION,
          ...(scenario.clientNonce ? { clientNonce: scenario.clientNonce } : {}),
        });
        expect(accepted, scenario.label).toBe(false);
        expect(
          (await prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } })).status,
          scenario.label,
        ).toBe("waiting_input");
        expect(
          (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).status,
          scenario.label,
        ).toBe("intended");
      } finally {
        if (tempRuleId) {
          await prisma.actionApprovalRule.deleteMany({ where: { id: tempRuleId } });
        }
      }
    }

    // 2. Tool allowance, routed connector_batch allowance, invalid batch rejections, and canonical web_fetch site rules
    const ruleCases: Array<{
      scenario: string;
      kind: string;
      request: Record<string, unknown>;
      detail?: string;
      approvalScope?: "connector_batch";
      batch?: { actions: string[]; complete: boolean };
      answer?: "allow" | "always" | "deny";
      requiredSite?: string;
      expectedRules?: Array<{ matchKind: string; matchValue: string }>;
      blocked?: boolean;
    }> = [
      {
        scenario: "tool always_allow",
        kind: "destination.write",
        request: {},
        expectedRules: [{ matchKind: "tool", matchValue: "destination.write" }],
      },
      {
        scenario: "routed connector_batch allowance deduplicates inner actions",
        kind: "mail__batch",
        request: { fixture: "persisted batch" },
        approvalScope: "connector_batch",
        detail: "GMAIL_ARCHIVE_THREAD, gmail_send_email, GMAIL_SEND_EMAIL",
        batch: {
          actions: ["GMAIL_ARCHIVE_THREAD", "gmail_send_email", "GMAIL_SEND_EMAIL"],
          complete: true,
        },
        expectedRules: [
          { matchKind: "tool", matchValue: "GMAIL_ARCHIVE_THREAD" },
          { matchKind: "tool", matchValue: "GMAIL_SEND_EMAIL" },
        ],
      },
      {
        scenario: "legacy batch card blocked on always",
        kind: "legacy-batch",
        request: { fixture: "persisted batch" },
        detail: "GMAIL_SEND_EMAIL",
        batch: { actions: ["GMAIL_SEND_EMAIL"], complete: true },
        blocked: true,
      },
      {
        scenario: "batch card with incomplete displayed detail blocked on always",
        kind: "batch-fixture",
        request: { fixture: "persisted batch" },
        approvalScope: "connector_batch",
        detail: "GMAIL_SEND_EMAIL",
        batch: { actions: ["GMAIL_SEND_EMAIL", "GMAIL_ARCHIVE_THREAD"], complete: true },
        blocked: true,
      },
      {
        scenario: "incomplete batch blocked on always",
        kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
        request: { fixture: "persisted batch" },
        approvalScope: "connector_batch",
        detail: "GMAIL_SEND_EMAIL",
        batch: { actions: ["GMAIL_SEND_EMAIL"], complete: false },
        blocked: true,
      },
      {
        scenario: "one-time allow on legacy batch card succeeds without rules",
        kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
        request: { fixture: "persisted batch" },
        batch: { actions: ["GMAIL_SEND_EMAIL"], complete: true },
        answer: "allow",
        expectedRules: [],
      },
      {
        scenario: "canonical site rule from persisted web_fetch destination",
        kind: "web_fetch",
        request: { url: "https://docs.EXAMPLE.com:443/submit?canary=private" },
        requiredSite: "unrelated.example",
        expectedRules: [{ matchKind: "site", matchValue: "example.com" }],
      },
      {
        scenario: "malformed file:// web_fetch creates no site rule",
        kind: "web_fetch",
        request: { url: "file:///private/canary" },
        expectedRules: [],
      },
      {
        scenario: "credential-bearing web_fetch creates no site rule",
        kind: "web_fetch",
        request: { url: "https://user:pass@docs.example.com/" },
        expectedRules: [],
      },
      {
        scenario: "stale always blocked under matching site require_approval rule",
        kind: "web_fetch",
        request: { url: "https://docs.example.com/report" },
        requiredSite: "example.com",
        blocked: true,
      },
      {
        scenario: "stale always blocked under legacy spelling of site require_approval rule",
        kind: "web_fetch",
        request: { url: "https://docs.example.com/report" },
        requiredSite: "https://www.EXAMPLE.com/legacy",
        blocked: true,
      },
      {
        scenario: "one-time allow succeeds under site require_approval rule",
        kind: "web_fetch",
        request: { url: "https://docs.example.com/report" },
        requiredSite: "example.com",
        answer: "allow",
        expectedRules: [],
      },
      {
        scenario: "deny succeeds under site require_approval rule",
        kind: "web_fetch",
        request: { url: "https://docs.example.com/report" },
        requiredSite: "example.com",
        answer: "deny",
        expectedRules: [],
      },
    ];

    for (const c of ruleCases) {
      await prisma.actionApprovalRule.deleteMany({ where: { spaceId } });
      if (c.requiredSite) {
        await prisma.actionApprovalRule.create({
          data: {
            spaceId,
            createdByUserId: userId,
            effect: "require_approval",
            matchKind: "site",
            matchValue: c.requiredSite,
          },
        });
      }
      const seeded = await seedWaitingRun();
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: seeded.run.id,
          kind: c.kind,
          status: "intended",
          idempotencyKey: `${seeded.run.id}:rule-case`,
          request: c.request as never,
        },
      });
      await prisma.message.update({
        where: { id: seeded.askMessage.id },
        data: {
          blocks: [
            {
              kind: "ask",
              approvalEffectId: effect.id,
              text: "Review before writing",
              status: "pending",
              site: "unrelated.example",
              ...(c.detail ? { detail: c.detail } : {}),
              ...(c.approvalScope ? { approvalScope: c.approvalScope } : {}),
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "always", label: "Always allow" },
                { id: "deny", label: "Deny" },
              ],
            },
          ] as never,
        },
      });
      const answer = c.answer ?? "always";
      const accepted = await answerRunInput(
        prisma,
        {
          spaceId,
          threadId: seeded.thread.id,
          runId: seeded.run.id,
          messageId: seeded.askMessage.id,
          answeredByUserId: userId,
          answer,
        },
        undefined,
        undefined,
        c.batch ? () => c.batch : undefined,
      );
      expect(accepted, c.scenario).toBe(!c.blocked);
      const allowRules = await prisma.actionApprovalRule.findMany({
        where: { spaceId, effect: "always_allow" },
        select: { matchKind: true, matchValue: true },
        orderBy: [{ matchKind: "asc" }, { matchValue: "asc" }],
      });
      const refreshedEffect = await prisma.externalEffect.findUniqueOrThrow({
        where: { id: effect.id },
      });
      if (c.blocked) {
        expect(refreshedEffect.status, c.scenario).toBe("intended");
        expect(allowRules, c.scenario).toEqual([]);
      } else {
        expect(refreshedEffect.status, c.scenario).toBe(answer === "deny" ? "denied" : "approved");
        expect(allowRules, c.scenario).toEqual(c.expectedRules ?? []);
        const audit = await prisma.auditEvent.findUnique({
          where: { id: `approval.decided:${effect.id}` },
        });
        expect(audit, c.scenario).toMatchObject({
          outcome: answer === "deny" ? "denied" : "success",
          metadata: { decision: answer },
        });
      }
    }
    await prisma.actionApprovalRule.deleteMany({ where: { spaceId } });
  });

  it("pins agreed inbound routine model on runs and steering, and rejects stale captures before writing", async () => {
    const cred = await prisma.userModelCredential.create({
      data: {
        userId,
        provider: "openai-compatible",
        label: "Webhook Model Connection",
        secretId: `sec-pin-${suffix}`,
      },
    });
    const otherCred = await prisma.userModelCredential.create({
      data: {
        userId,
        provider: "openai-compatible",
        label: "Replacement Connection",
        secretId: `sec-pin-other-${suffix}`,
      },
    });

    // 1. Pins captured inbound model with credential AND without credential
    for (const modelCredentialId of [cred.id, null]) {
      const t = await seedThread();
      const routine = await prisma.routine.create({
        data: {
          spaceId,
          botId: t.bot.id,
          userId,
          name: "Webhook routine",
          prompt: "Handle event",
          crons: [],
          active: true,
          webhookEnabled: true,
          modelProvider: "openai-compatible",
          modelId: "private-model",
          modelCredentialId,
          thinkingLevel: "low",
        },
      });
      const res = await sendUserMessage(prisma, {
        spaceId,
        threadId: t.thread.id,
        botId: t.bot.id,
        userId,
        blocks: [{ kind: "text", text: "ping" }],
        prompt: "ping",
        trigger: "webhook",
        modelPin: {
          routineIds: [routine.id],
          modelProvider: "openai-compatible",
          modelId: "private-model",
          modelCredentialId,
          thinkingLevel: "low",
        },
      });
      expect(res.runId).toBeTruthy();
      const createdRun = await prisma.run.findUniqueOrThrow({ where: { id: res.runId! } });
      expect(createdRun).toMatchObject({
        trigger: "webhook",
        modelProvider: "openai-compatible",
        modelId: "private-model",
        modelCredentialId,
        thinkingLevel: "low",
        modelPinned: true,
      });
    }

    // 2. Keeps agreed inbound model on steering while a routine run is busy
    const busyRoutine = await seedWaitingRun({ status: "running", trigger: "routine" });
    const busyRoutineRow = await prisma.routine.create({
      data: {
        spaceId,
        botId: busyRoutine.bot.id,
        userId,
        name: "Busy routine",
        prompt: "Handle event",
        crons: [],
        active: true,
        webhookEnabled: true,
        modelProvider: "openai-compatible",
        modelId: "private-model",
        modelCredentialId: cred.id,
        thinkingLevel: "low",
      },
    });
    const steered = await sendUserMessage(prisma, {
      spaceId,
      threadId: busyRoutine.thread.id,
      botId: busyRoutine.bot.id,
      userId,
      blocks: [{ kind: "text", text: "queued webhook" }],
      prompt: "queued webhook",
      trigger: "webhook",
      modelPin: {
        routineIds: [busyRoutineRow.id],
        modelProvider: "openai-compatible",
        modelId: "private-model",
        modelCredentialId: cred.id,
        thinkingLevel: "low",
      },
    });
    expect(steered.taskId).toBeNull();
    expect(await prisma.run.count({ where: { threadId: busyRoutine.thread.id } })).toBe(1);
    const pinnedSteering = await prisma.steeringMessage.findFirstOrThrow({
      where: { messageId: steered.messageId },
    });
    expect(pinnedSteering).toMatchObject({
      runId: null,
      modelProvider: "openai-compatible",
      modelId: "private-model",
      modelCredentialId: cred.id,
      thinkingLevel: "low",
    });

    // 3. Rejects every stale inbound capture with IsolationError BEFORE writing any Message or Run
    const staleVariants = [
      "second connection",
      "second model",
      "second provider",
      "second thinking",
      "missing routine",
      "retired credential",
    ] as const;

    for (const variant of staleVariants) {
      const t = await seedThread();
      const retiredCredId = `retired-cred-${suffix}`;
      const pinCredId = variant === "retired credential" ? retiredCredId : cred.id;
      const r1 = await prisma.routine.create({
        data: {
          spaceId,
          botId: t.bot.id,
          userId,
          name: "Routine 1",
          prompt: "p1",
          crons: [],
          active: true,
          webhookEnabled: true,
          modelProvider: "openai-compatible",
          modelId: "private-model",
          modelCredentialId: pinCredId,
          thinkingLevel: "low",
        },
      });
      const r2 =
        variant === "missing routine"
          ? null
          : await prisma.routine.create({
              data: {
                spaceId,
                botId: t.bot.id,
                userId,
                name: "Routine 2",
                prompt: "p2",
                crons: [],
                active: true,
                webhookEnabled: true,
                modelProvider:
                  variant === "second provider" ? "other-provider" : "openai-compatible",
                modelId: variant === "second model" ? "other-model" : "private-model",
                modelCredentialId: variant === "second connection" ? otherCred.id : pinCredId,
                thinkingLevel: variant === "second thinking" ? "high" : "low",
              },
            });

      await expect(
        sendUserMessage(prisma, {
          spaceId,
          threadId: t.thread.id,
          botId: t.bot.id,
          userId,
          blocks: [{ kind: "text", text: "stale ping" }],
          prompt: "stale ping",
          trigger: "webhook",
          modelPin: {
            routineIds: [r2 ? r2.id : `missing-routine-${suffix}`, r1.id],
            modelProvider: "openai-compatible",
            modelId: "private-model",
            modelCredentialId: pinCredId,
            thinkingLevel: "low",
          },
        }),
        variant,
      ).rejects.toBeInstanceOf(IsolationError);

      expect(await prisma.message.count({ where: { threadId: t.thread.id } }), variant).toBe(0);
      expect(await prisma.run.count({ where: { threadId: t.thread.id } }), variant).toBe(0);
    }
  });

  it("enforces IM DM cross-surface boundaries, attachment-only IM replies, replay distinction, and paused-work routing", async () => {
    async function seedDmReceipt(botId: string, threadId: string, tag: string) {
      const identity = await prisma.messagingIdentity.create({
        data: {
          provider: "feishu",
          address: `feishu-${tag}-${suffix}`,
          userId,
          spaceId,
          botId,
          verifiedAt: new Date(),
        },
      });
      const receiptKey = `rcpt-extra-${tag}-${suffix}`;
      await prisma.messagingOutbound.create({
        data: {
          idempotencyKey: receiptKey,
          kind: "inbound",
          identityId: identity.id,
          threadId,
          body: "DM",
          status: "inbound",
        },
      });
      return { identity, receiptKey };
    }

    // 1. In-app `trigger: "user"` waiting_input run MUST NOT be answered from owner IM DM (falls back to steering)
    const inApp = await seedWaitingRun({ trigger: "user", status: "waiting_input" });
    const dmInApp = await seedDmReceipt(inApp.bot.id, inApp.thread.id, "inapp");
    const inAppNonce = `messaging:feishu:inapp-${suffix}`;
    const inAppRes = await sendUserMessage(prisma, {
      spaceId,
      threadId: inApp.thread.id,
      botId: inApp.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Production" }],
      prompt: "Production",
      trigger: "messaging",
      clientNonce: inAppNonce,
      messagingReceiptKey: dmInApp.receiptKey,
      messagingOwnerIdentityId: dmInApp.identity.id,
    });
    expect(inAppRes.taskId).toBeNull();
    expect(inAppRes.runId).toBe(inApp.run.id);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: inApp.run.id } })).status).toBe(
      "waiting_input",
    );
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: inApp.askMessage.id } }))
          .blocks as MessageBlock[]
      )[0],
    ).toMatchObject({ status: "pending" });
    expect(
      (await prisma.steeringMessage.findFirstOrThrow({ where: { messageId: inAppRes.messageId } }))
        .runId,
    ).toBe(inApp.run.id);

    // Replay of the steered message returns taskId: null
    const steeredReplay = await sendUserMessage(prisma, {
      spaceId,
      threadId: inApp.thread.id,
      botId: inApp.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Production" }],
      prompt: "Production",
      trigger: "messaging",
      clientNonce: inAppNonce,
    });
    expect(steeredReplay).toEqual(inAppRes);

    // 2. Attachment-only IM DM answer resumes a `trigger: "messaging"` waiting run AND adds a steering row for the image
    const attachRun = await seedWaitingRun({
      trigger: "messaging",
      status: "waiting_input",
      askBlock: { kind: "ask", status: "pending", text: "Share the screenshot" },
    });
    const dmAttach = await seedDmReceipt(attachRun.bot.id, attachRun.thread.id, "attach");
    const attachNonce = `messaging:feishu:attach-${suffix}`;
    const attachRes = await sendUserMessage(prisma, {
      spaceId,
      threadId: attachRun.thread.id,
      botId: attachRun.bot.id,
      userId,
      blocks: [
        {
          kind: "image",
          artifactId: "art-1",
          name: "screen.png",
          mimeType: "image/png",
        },
      ],
      prompt: "[image: screen.png]",
      trigger: "messaging",
      clientNonce: attachNonce,
      messagingReceiptKey: dmAttach.receiptKey,
      messagingOwnerIdentityId: dmAttach.identity.id,
    });
    expect(attachRes.taskId).toBe(attachRun.task.id);
    expect(attachRes.runId).toBe(attachRun.run.id);
    expect((await prisma.run.findUniqueOrThrow({ where: { id: attachRun.run.id } })).status).toBe(
      "queued",
    );
    expect(
      await prisma.steeringMessage.findFirst({ where: { messageId: attachRes.messageId } }),
    ).not.toBeNull();

    // Replay of the answered attachment message preserves taskId via durable update event
    const attachReplay = await sendUserMessage(prisma, {
      spaceId,
      threadId: attachRun.thread.id,
      botId: attachRun.bot.id,
      userId,
      blocks: [
        {
          kind: "image",
          artifactId: "art-1",
          name: "screen.png",
          mimeType: "image/png",
        },
      ],
      prompt: "[image: screen.png]",
      trigger: "messaging",
      clientNonce: attachNonce,
    });
    expect(attachReplay).toEqual(attachRes);

    // 3. Paused-work routing matrix (waiting_takeover / waiting_limit / queued / parallel runs)
    const routingCases: Array<{
      trigger: string;
      status: string;
      incoming: "messaging" | "follow_up" | "webhook";
      newRun: boolean;
      expectHeld?: boolean;
      expectWake?: boolean;
    }> = [
      { trigger: "routine", status: "waiting_takeover", incoming: "messaging", newRun: true },
      { trigger: "webhook", status: "waiting_takeover", incoming: "follow_up", newRun: true },
      { trigger: "bot_message", status: "waiting_takeover", incoming: "webhook", newRun: true },
      {
        trigger: "user",
        status: "waiting_takeover",
        incoming: "messaging",
        newRun: false,
        expectHeld: false,
        expectWake: true,
      },
      { trigger: "user", status: "waiting_takeover", incoming: "webhook", newRun: true },
      {
        trigger: "user",
        status: "waiting_limit",
        incoming: "messaging",
        newRun: false,
        expectHeld: true,
      },
      {
        trigger: "user",
        status: "waiting_limit",
        incoming: "webhook",
        newRun: false,
        expectHeld: true,
      },
      { trigger: "bot_message", status: "waiting_limit", incoming: "messaging", newRun: true },
      {
        trigger: "routine",
        status: "queued",
        incoming: "messaging",
        newRun: false,
        expectHeld: true,
      },
      {
        trigger: "user",
        status: "queued",
        incoming: "messaging",
        newRun: false,
        expectHeld: false,
        expectWake: true,
      },
    ];

    for (const rc of routingCases) {
      const seeded = await seedWaitingRun({ trigger: rc.trigger, status: rc.status });
      const label = `${rc.trigger}/${rc.status} <- ${rc.incoming}`;
      const res = await sendUserMessage(prisma, {
        spaceId,
        threadId: seeded.thread.id,
        botId: seeded.bot.id,
        userId,
        blocks: [{ kind: "text", text: "What is the status?" }],
        prompt: "What is the status?",
        trigger: rc.incoming,
        linkMessageToRun: true,
      });
      if (rc.newRun) {
        expect(res.taskId, label).toBeTruthy();
        expect(res.runId, label).not.toBe(seeded.run.id);
        expect(
          await prisma.steeringMessage.count({ where: { messageId: res.messageId } }),
          label,
        ).toBe(0);
      } else {
        expect(res.taskId, label).toBeNull();
        expect(res.runId, label).toBe(seeded.run.id);
        const steer = await prisma.steeringMessage.findFirstOrThrow({
          where: { messageId: res.messageId },
        });
        expect(steer.runId, label).toBe(rc.expectHeld ? null : seeded.run.id);
        if (rc.expectHeld && rc.incoming === "messaging") {
          expect(steer.originTrigger, label).toBe("messaging");
        }
        const refreshed = await prisma.run.findUniqueOrThrow({ where: { id: seeded.run.id } });
        if (rc.expectWake) {
          expect(refreshed.wakeAt, label).not.toBeNull();
        } else {
          expect(refreshed.wakeAt, label).toBeNull();
        }
      }
    }

    // 4. Parallel webhook + user running runs: incoming messaging steers the conversational user run
    const parallel = await seedWaitingRun({ trigger: "webhook", status: "running" });
    const userTask = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: parallel.bot.id,
        threadId: parallel.thread.id,
        prompt: "User task",
        status: "running",
      },
    });
    const userRun = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: parallel.bot.id,
        threadId: parallel.thread.id,
        taskId: userTask.id,
        sourceMessageId: parallel.sourceMessage.id,
        status: "running",
        trigger: "user",
      },
    });
    const parallelRes = await sendUserMessage(prisma, {
      spaceId,
      threadId: parallel.thread.id,
      botId: parallel.bot.id,
      userId,
      blocks: [{ kind: "text", text: "Steer user run" }],
      prompt: "Steer user run",
      trigger: "messaging",
    });
    expect(parallelRes.runId).toBe(userRun.id);
    const parallelSteer = await prisma.steeringMessage.findFirstOrThrow({
      where: { messageId: parallelRes.messageId },
    });
    expect(parallelSteer.runId).toBe(userRun.id);
  });
});
