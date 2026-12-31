import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { callClientNonce, latestAnswerableAskMessageId } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, IsolationError } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import {
  cancelSupersededQueuedRuns,
  reactToThreadMessage,
  sendThreadMessage,
  stopThreadRuns,
  threadHead,
  threadSnapshot,
} from "./thread-target.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("thread-target (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `tt-org-${suffix}`;
  const spaceId = `tt-space-${suffix}`;
  const userId = `tt-user-${suffix}`;
  const actor: Actor = {
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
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
    await prisma.user.create({
      data: { id: userId, name: "Thread Target Owner", email: `${userId}@rakazo.test` },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "TT Org", slug: organizationId, createdAt: now },
    });
    await prisma.member.create({
      data: {
        id: `tt-mem-${suffix}`,
        organizationId,
        userId,
        role: "owner",
        createdAt: now,
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "TT Space", isDefault: true },
    });
    await prisma.spaceMember.create({
      data: {
        id: `tt-sm-${suffix}`,
        spaceId,
        organizationId,
        userId,
        role: "owner",
        createdAt: now,
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  async function seedBotThread(opts: { memoryCleanupUnconfirmed?: boolean } = {}) {
    seq += 1;
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: `Bot ${seq}`, color: "blue" },
    });
    const thread = await prisma.thread.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        memoryCleanupUnconfirmed: opts.memoryCleanupUnconfirmed ?? false,
      },
    });
    const target: ThreadTarget = {
      kind: "bot",
      botId: bot.id,
      threadId: thread.id,
      bot: { id: bot.id, name: bot.name, computer: null },
    };
    return { bot, thread, target };
  }

  async function seedGroupThread(opts: { memoryCleanupUnconfirmed?: boolean } = {}) {
    seq += 1;
    const botA = await prisma.bot.create({
      data: { spaceId, userId, name: `Alpha ${seq}`, color: "blue" },
    });
    const botB = await prisma.bot.create({
      data: { spaceId, userId, name: `Beta ${seq}`, color: "green" },
    });
    const group = await prisma.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: `Group ${seq}`,
        members: {
          create: [{ botId: botA.id }, { botId: botB.id }],
        },
      },
    });
    const thread = await prisma.thread.create({
      data: {
        spaceId,
        userId,
        groupId: group.id,
        memoryCleanupUnconfirmed: opts.memoryCleanupUnconfirmed ?? false,
      },
    });
    const target: ThreadTarget = {
      kind: "group",
      groupId: group.id,
      groupName: group.name,
      threadId: thread.id,
      members: [
        { botId: botA.id, name: botA.name, color: botA.color, status: "active" },
        { botId: botB.id, name: botB.name, color: botB.color, status: "active" },
      ] as never,
      memberBotIds: [botA.id, botB.id],
    };
    return { botA, botB, group, thread, target };
  }

  async function seedRun(opts: {
    threadId: string;
    botId: string;
    status: string;
    trigger?: string;
    error?: string | null;
    createdAt?: Date;
    startedAt?: Date | null;
    completedAt?: Date | null;
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
    connectionIds?: string[];
    sourceRole?: "user" | "bot";
  }) {
    const thread = await prisma.thread.update({
      where: { id: opts.threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    const sourceMessage = await prisma.message.create({
      data: {
        threadId: opts.threadId,
        seq: thread.nextMessageSeq - 1,
        role: opts.sourceRole ?? "user",
        authorUserId: opts.sourceRole === "bot" ? null : userId,
        botId: opts.sourceRole === "bot" ? opts.botId : null,
        blocks: [{ kind: "text", text: "Seed task" }] as never,
      },
    });
    const task = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: opts.botId,
        threadId: opts.threadId,
        prompt: "Seed task",
        status: opts.status,
        ...(opts.connectionIds ? { connectionIds: opts.connectionIds } : {}),
      },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: opts.botId,
        threadId: opts.threadId,
        taskId: task.id,
        sourceMessageId: sourceMessage.id,
        status: opts.status,
        trigger: opts.trigger ?? "user",
        error: opts.error ?? null,
        modelProvider: opts.modelProvider ?? null,
        modelId: opts.modelId ?? null,
        modelCredentialId: opts.modelCredentialId ?? null,
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
        startedAt: opts.startedAt ?? null,
        completedAt: opts.completedAt ?? null,
      },
    });
    return { sourceMessage, task, run };
  }

  async function seedAskMessage(opts: {
    threadId: string;
    botId: string;
    runId: string;
    blocks: MessageBlock[];
  }) {
    const updated = await prisma.thread.update({
      where: { id: opts.threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    return prisma.message.create({
      data: {
        threadId: opts.threadId,
        botId: opts.botId,
        runId: opts.runId,
        seq: updated.nextMessageSeq - 1,
        role: "bot",
        blocks: opts.blocks as never,
      },
    });
  }

  function createDeps() {
    const notify = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    return {
      deps: {
        prisma,
        events: { notify } as never,
        jobs: { enqueue } as never,
      },
      notify,
      enqueue,
    };
  }

  it("threadHead returns durable cursor, cancelSupersededQueuedRuns filters strictly, and reactToThreadMessage deduplicates retries", async () => {
    const { bot, thread, target } = await seedBotThread();
    expect(await threadHead(prisma, target)).toEqual({ threadId: thread.id, cursor: -1 });

    await prisma.event.createMany({
      data: [
        { spaceId, threadId: thread.id, botId: bot.id, seq: 0, type: "run.started", payload: {} },
        {
          spaceId,
          threadId: thread.id,
          botId: bot.id,
          seq: 12,
          type: "run.completed",
          payload: {},
        },
      ],
    });
    expect(await threadHead(prisma, target)).toEqual({ threadId: thread.id, cursor: 12 });

    // cancelSupersededQueuedRuns cancels only queued user-authored or reaction runs not in keepRunIds
    const oldUser = await seedRun({
      threadId: thread.id,
      botId: bot.id,
      status: "queued",
      trigger: "user",
    });
    const oldReaction = await seedRun({
      threadId: thread.id,
      botId: bot.id,
      status: "queued",
      trigger: "reaction",
    });
    const keepUser = await seedRun({
      threadId: thread.id,
      botId: bot.id,
      status: "queued",
      trigger: "user",
    });
    const routineRun = await seedRun({
      threadId: thread.id,
      botId: bot.id,
      status: "queued",
      trigger: "routine",
    });
    const runningUser = await seedRun({
      threadId: thread.id,
      botId: bot.id,
      status: "running",
      trigger: "user",
    });
    const otherBotThread = await seedBotThread();
    const otherThreadUserRun = await seedRun({
      threadId: otherBotThread.thread.id,
      botId: otherBotThread.bot.id,
      status: "queued",
      trigger: "user",
    });

    await prisma.$transaction((tx) =>
      cancelSupersededQueuedRuns(tx, {
        threadId: thread.id,
        botIds: [bot.id],
        keepRunIds: [keepUser.run.id],
      }),
    );

    expect((await prisma.run.findUniqueOrThrow({ where: { id: oldUser.run.id } })).status).toBe(
      "cancelled",
    );
    expect((await prisma.task.findUniqueOrThrow({ where: { id: oldUser.task.id } })).status).toBe(
      "cancelled",
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: oldReaction.run.id } })).status).toBe(
      "cancelled",
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: keepUser.run.id } })).status).toBe(
      "queued",
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: routineRun.run.id } })).status).toBe(
      "queued",
    );
    expect((await prisma.run.findUniqueOrThrow({ where: { id: runningUser.run.id } })).status).toBe(
      "running",
    );
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: otherThreadUserRun.run.id } })).status,
    ).toBe("queued");

    // reactToThreadMessage appends repeated reactions as quiet replies and deduplicates retries
    const r = await seedBotThread();
    const parent = await seedAskMessage({
      threadId: r.thread.id,
      botId: r.bot.id,
      runId: (await seedRun({ threadId: r.thread.id, botId: r.bot.id, status: "completed" })).run
        .id,
      blocks: [{ kind: "text", text: "Done!" }],
    });
    const { deps } = createDeps();
    const first = await reactToThreadMessage(deps, actor, r.target, {
      messageId: parent.id,
      reaction: "thumbs_up",
      clientNonce: `react-1-${suffix}`,
    });
    const retry = await reactToThreadMessage(deps, actor, r.target, {
      messageId: parent.id,
      reaction: "thumbs_up",
      clientNonce: `react-1-${suffix}`,
    });
    const second = await reactToThreadMessage(deps, actor, r.target, {
      messageId: parent.id,
      reaction: "thumbs_up",
      clientNonce: `react-2-${suffix}`,
    });
    expect(first.eventSeq).toBeTypeOf("number");
    expect(retry.eventSeq).toBeNull();
    expect(second.eventSeq).toBeGreaterThan(first.eventSeq!);
    const reactionMsgs = await prisma.message.findMany({
      where: { threadId: r.thread.id, replyToMessageId: parent.id },
    });
    expect(reactionMsgs).toHaveLength(2);

    // Cross-thread reaction attempt MUST be rejected with IsolationError
    await expect(
      reactToThreadMessage(deps, actor, otherBotThread.target, {
        messageId: parent.id,
        reaction: "thumbs_up",
        clientNonce: `react-cross-${suffix}`,
      }),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("threadSnapshot (bot) loads real attention metadata, live progress, sanitized diagnostics, waiting question expansion, and ticket/terminal filters", async () => {
    // 1. Attention metadata & memoryCleanupUnconfirmed (false and true)
    for (const memoryCleanupUnconfirmed of [false, true]) {
      const s = await seedBotThread({ memoryCleanupUnconfirmed });
      const w = await seedRun({ threadId: s.thread.id, botId: s.bot.id, status: "waiting_input" });
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: w.run.id,
          kind: "shell",
          status: "intended",
          idempotencyKey: `${w.run.id}:shell`,
          request: { command: "ls" },
        },
      });
      const askMsg = await seedAskMessage({
        threadId: s.thread.id,
        botId: s.bot.id,
        runId: w.run.id,
        blocks: [
          {
            kind: "ask",
            text: "Approve shell?",
            status: "pending",
            approvalEffectId: effect.id,
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ],
      });
      const snap = await threadSnapshot({ prisma }, s.target);
      expect(snap.memoryCleanupUnconfirmed).toBe(memoryCleanupUnconfirmed ? true : undefined);
      expect(snap.attentionMessageId).toBe(askMsg.id);
      expect(snap.answerableApprovalMessageIds).toEqual([askMsg.id]);
    }

    // 2. Reloads tool-only live messages for an active run and exposes model metadata
    const live = await seedBotThread();
    const liveRun = await seedRun({
      threadId: live.thread.id,
      botId: live.bot.id,
      status: "running",
      modelProvider: "openai-compatible",
      modelId: "same-model",
      modelCredentialId: "selected-connection",
    });
    await prisma.event.create({
      data: {
        spaceId,
        threadId: live.thread.id,
        botId: live.bot.id,
        seq: 4,
        type: "agent.tool.called",
        runId: liveRun.run.id,
        payload: { name: "SLACK_FIND_CHANNELS" },
      },
    });
    const liveSnap = await threadSnapshot({ prisma }, live.target);
    expect(liveSnap.run).toMatchObject({
      id: liveRun.run.id,
      modelProvider: "openai-compatible",
      modelId: "same-model",
      modelCredentialId: "selected-connection",
    });
    expect(liveSnap.messages).toContainEqual(
      expect.objectContaining({
        id: `progress:${liveRun.run.id}`,
        botId: live.bot.id,
        blocks: [{ kind: "steps", steps: [{ label: "Slack find channels", count: 1 }] }],
      }),
    );

    // 3. Returns latest failed AND running runs with sanitized & 8 KiB bounded diagnostics; drops failure once newer completed/cancelled exists
    const rawDiagnostic = `${"x".repeat(350)} SAFE_DIAGNOSTIC_AFTER_300 token=synthetic-tail-private-value\n{"client_secret":"AIzaSyntheticSnapshotValue","api-key":"opaque-snapshot-value"}\n${JSON.stringify({ response_body: JSON.stringify({ message: "provider failure", client_secret: "SYNTHETIC_NESTED_SNAPSHOT_VALUE" }) })}\nAuthorization: Token SYNTHETIC_SNAPSHOT_AUTH_FIRST\r\n SYNTHETIC_SNAPSHOT_AUTH_SECOND\nprivate_key=-----BEGIN PRIVATE KEY-----\nSYNTHETIC_SNAPSHOT_PRIVATE_PEM\n-----END PRIVATE KEY-----\nclient_secret: 'SYNTHETIC_SNAPSHOT_YAML_FIRST\\''SYNTHETIC_SNAPSHOT_YAML_SECOND'\n${"界😀".repeat(1600)}`;
    for (const status of ["failed", "running"] as const) {
      const diagThread = await seedBotThread();
      const diagRun = await seedRun({
        threadId: diagThread.thread.id,
        botId: diagThread.bot.id,
        status,
        error: rawDiagnostic,
        createdAt: new Date("2026-08-23T00:00:00.000Z"),
        completedAt: status === "failed" ? new Date("2026-08-23T00:00:01.000Z") : null,
      });
      const diagSnap = await threadSnapshot({ prisma }, diagThread.target);
      expect(diagSnap.run, `bot:${status}`).toMatchObject({ id: diagRun.run.id, status });
      const diag = diagSnap.run!.error!;
      expect(diag, `bot:${status}`).toContain("SAFE_DIAGNOSTIC_AFTER_300");
      expect(diag, `bot:${status}`).toContain("token=[Redacted]");
      expect(diag, `bot:${status}`).not.toContain("synthetic-tail-private-value");
      expect(diag, `bot:${status}`).not.toContain("AIzaSyntheticSnapshotValue");
      expect(diag, `bot:${status}`).not.toContain("opaque-snapshot-value");
      expect(diag, `bot:${status}`).not.toContain("SYNTHETIC_NESTED_SNAPSHOT_VALUE");
      expect(diag, `bot:${status}`).not.toMatch(/SYNTHETIC_SNAPSHOT_(?:AUTH|PRIVATE_PEM|YAML)/);
      expect(new TextEncoder().encode(diag).length, `bot:${status}`).toBeLessThanOrEqual(8192);
      expect(diag.endsWith("\n[Diagnostics truncated at 8 KiB]"), `bot:${status}`).toBe(true);
      expect(
        Array.from(diag).some((ch) => {
          const cp = ch.codePointAt(0)!;
          return cp >= 0xd800 && cp <= 0xdfff;
        }),
        `bot:${status}`,
      ).toBe(false);

      if (status === "failed") {
        // Newer completed run drops the older failed run
        await seedRun({
          threadId: diagThread.thread.id,
          botId: diagThread.bot.id,
          status: "completed",
          createdAt: new Date("2026-08-23T00:00:02.000Z"),
          completedAt: new Date("2026-08-23T00:00:03.000Z"),
        });
        expect((await threadSnapshot({ prisma }, diagThread.target)).run).toBeNull();
      }
    }

    // 4. Default Bot snapshot compatibility + includeWaitingQuestions expansion (waiting_input & waiting_takeover)
    for (const status of ["waiting_input", "waiting_takeover"] as const) {
      const w = await seedBotThread();
      const earlier = await seedRun({
        threadId: w.thread.id,
        botId: w.bot.id,
        status: "waiting_input",
        trigger: "user",
        createdAt: new Date("2026-08-23T00:00:01.000Z"),
      });
      const pool = await seedRun({
        threadId: w.thread.id,
        botId: w.bot.id,
        status: "waiting_input",
        trigger: WORK_POOL_TRIGGER,
        createdAt: new Date("2026-08-23T00:00:01.500Z"),
      });
      const waitingPeer = await seedRun({
        threadId: w.thread.id,
        botId: w.bot.id,
        status,
        trigger: "bot_message",
        createdAt: new Date("2026-08-23T00:00:02.000Z"),
      });
      await seedRun({
        threadId: w.thread.id,
        botId: w.bot.id,
        status: "running",
        trigger: "user",
        createdAt: new Date("2026-08-23T00:00:00.500Z"),
      });
      const standard = await threadSnapshot({ prisma }, w.target);
      expect(standard.activeRuns?.map((r) => r.id)).toEqual([waitingPeer.run.id, pool.run.id]);
      const syntheticMessages = [pool.run, waitingPeer.run, earlier.run].map((r) => ({
        id: `ask-${r.id}`,
        runId: r.id,
        blocks: [{ kind: "ask", status: "pending" }],
      }));
      expect(latestAnswerableAskMessageId({ ...standard, messages: syntheticMessages })).toBe(
        `ask-${status === "waiting_takeover" ? pool.run.id : waitingPeer.run.id}`,
      );
      const expanded = await threadSnapshot({ prisma }, w.target, {
        includeWaitingQuestions: true,
      });
      expect(expanded.run).toMatchObject({ id: waitingPeer.run.id, status });
      expect(expanded.activeRuns?.map((r) => r.id)).toEqual([
        waitingPeer.run.id,
        earlier.run.id,
        pool.run.id,
      ]);
    }

    // 5. Only exposes ticket runs when waiting_input (hides running ticket runs)
    for (const status of ["waiting_input", "running"] as const) {
      const tk = await seedBotThread();
      const tkRun = await seedRun({
        threadId: tk.thread.id,
        botId: tk.bot.id,
        status,
        trigger: "tickets",
      });
      const tkSnap = await threadSnapshot({ prisma }, tk.target);
      if (status === "waiting_input") {
        expect(tkSnap.run).toMatchObject({ id: tkRun.run.id, status });
      } else {
        expect(tkSnap.run).toBeNull();
      }
    }
  });

  it("threadSnapshot (group) hides background triggers, prioritizes waiting peer asks, respects null completedAt ordering, and retains concurrent member failures", async () => {
    // 1. Hides bot_message & WORK_POOL_TRIGGER running/failed runs
    for (const trigger of ["bot_message", WORK_POOL_TRIGGER]) {
      const g = await seedGroupThread();
      await seedRun({ threadId: g.thread.id, botId: g.botA.id, status: "running", trigger });
      await seedRun({
        threadId: g.thread.id,
        botId: g.botB.id,
        status: "failed",
        trigger,
        error: "peer exploded",
        completedAt: new Date("2026-08-23T00:00:02.000Z"),
      });
      const snap = await threadSnapshot({ prisma }, g.target);
      expect(snap.activeRuns).toEqual([]);
      expect(snap.run).toBeNull();
    }

    // 2. Keeps a waiting peer ask as primary run even when a newer busy run exists
    const gw = await seedGroupThread();
    const olderWaiting = await seedRun({
      threadId: gw.thread.id,
      botId: gw.botA.id,
      status: "waiting_input",
      trigger: "bot_message",
      createdAt: new Date("2026-08-23T00:00:05.000Z"),
    });
    const newerBusy = await seedRun({
      threadId: gw.thread.id,
      botId: gw.botB.id,
      status: "running",
      trigger: "user",
      createdAt: new Date("2026-08-23T00:00:10.000Z"),
    });
    const gwSnap = await threadSnapshot({ prisma }, gw.target);
    expect(gwSnap.run).toMatchObject({ id: olderWaiting.run.id, status: "waiting_input" });
    expect(gwSnap.activeRuns?.map((r) => r.id)).toEqual([newerBusy.run.id, olderWaiting.run.id]);

    // 3. Does not revive older failure after newer completed/cancelled (including null completedAt on either side)
    const gTerm1 = await seedGroupThread();
    await seedRun({
      threadId: gTerm1.thread.id,
      botId: gTerm1.botB.id,
      status: "failed",
      error: "old failure",
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
      completedAt: new Date("2026-08-23T00:00:01.000Z"),
    });
    await seedRun({
      threadId: gTerm1.thread.id,
      botId: gTerm1.botA.id,
      status: "cancelled",
      createdAt: new Date("2026-08-23T00:00:03.000Z"),
      completedAt: null,
    });
    expect((await threadSnapshot({ prisma }, gTerm1.target)).run).toBeNull();

    const gTerm2 = await seedGroupThread();
    await seedRun({
      threadId: gTerm2.thread.id,
      botId: gTerm2.botB.id,
      status: "failed",
      error: "old failure",
      createdAt: new Date("2026-08-23T00:00:00.000Z"),
      completedAt: null,
    });
    await seedRun({
      threadId: gTerm2.thread.id,
      botId: gTerm2.botA.id,
      status: "completed",
      createdAt: new Date("2026-08-23T00:00:02.000Z"),
      completedAt: new Date("2026-08-23T00:00:04.000Z"),
    });
    expect((await threadSnapshot({ prisma }, gTerm2.target)).run).toBeNull();

    // 4. Retains concurrent member failure in run while another member is active (started before OR after failure)
    for (const activeAfterFailure of [false, true]) {
      const gc = await seedGroupThread({ memoryCleanupUnconfirmed: activeAfterFailure });
      const active = await seedRun({
        threadId: gc.thread.id,
        botId: gc.botA.id,
        status: "running",
        error: "transient retry token=secret-active-group-value",
        createdAt: new Date(
          activeAfterFailure ? "2026-08-23T00:00:03.000Z" : "2026-08-23T00:00:00.000Z",
        ),
      });
      const failed = await seedRun({
        threadId: gc.thread.id,
        botId: gc.botB.id,
        status: "failed",
        error: "member exploded token=secret-group-value",
        createdAt: new Date("2026-08-23T00:00:01.000Z"),
        completedAt: new Date("2026-08-23T00:00:02.000Z"),
      });
      const gcSnap = await threadSnapshot({ prisma }, gc.target);
      expect(gcSnap.memoryCleanupUnconfirmed).toBe(activeAfterFailure ? true : undefined);
      expect(gcSnap.run).toMatchObject({ id: failed.run.id, status: "failed" });
      expect(gcSnap.run!.error).toContain("token=[Redacted]");
      expect(gcSnap.run!.error).not.toContain("secret-group-value");
      expect(gcSnap.activeRuns).toEqual([
        expect.objectContaining({ id: active.run.id, status: "running" }),
      ]);
      expect(gcSnap.activeRuns![0]!.error).toContain("token=[Redacted]");
      expect(gcSnap.activeRuns![0]!.error).not.toContain("secret-active-group-value");
    }
  });

  it("sendThreadMessage answers targeted waiting questions with @account intent, preserves sibling asks & pending approvals, and replays receipts", async () => {
    // 1. Bot & Group: answers waiting question and updates explicit @account connection selection
    const gmailOld = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "gmail",
        displayName: "Personal Gmail",
        status: "connected",
      },
    });
    const gmailWork = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "composio",
        provider: "googlemail",
        displayName: "Work Gmail",
        status: "connected",
      },
    });
    const calendar = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "googlecalendar",
        displayName: "Calendar",
        status: "connected",
      },
    });

    for (const kind of ["bot", "group"] as const) {
      const env = kind === "bot" ? await seedBotThread() : await seedGroupThread();
      const botId =
        kind === "bot"
          ? (env as Awaited<ReturnType<typeof seedBotThread>>).bot.id
          : (env as Awaited<ReturnType<typeof seedGroupThread>>).botA.id;
      const waiting = await seedRun({
        threadId: env.thread.id,
        botId,
        status: "waiting_input",
        connectionIds: [gmailOld.id, calendar.id],
      });
      const ask = await seedAskMessage({
        threadId: env.thread.id,
        botId,
        runId: waiting.run.id,
        blocks: [{ kind: "ask", text: "Which city should I use?", status: "pending" }],
      });
      const { deps, enqueue } = createDeps();
      const nonce = `nonce-waiting-acct-${kind}-${suffix}`;
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "Paris",
        replyToMessageId: ask.id,
        mentions: [{ kind: "connector", id: gmailWork.id }],
        clientNonce: nonce,
      });
      expect(res).toMatchObject({
        runId: waiting.run.id,
        taskId: waiting.task.id,
        runIds: [waiting.run.id],
      });
      const updatedTask = await prisma.task.findUniqueOrThrow({ where: { id: waiting.task.id } });
      expect(updatedTask.prompt).toBe("Paris");
      expect(updatedTask.connectionIds).toEqual([calendar.id, gmailWork.id]);
      expect((await prisma.run.findUniqueOrThrow({ where: { id: waiting.run.id } })).status).toBe(
        "queued",
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue", payload: { runId: waiting.run.id } }),
      );

      // Free-text send receipt replay returns the same answered run without creating duplicates
      enqueue.mockClear();
      const replayed = await sendThreadMessage(deps, actor, env.target, {
        text: "Paris",
        replyToMessageId: ask.id,
        clientNonce: nonce,
      });
      expect(replayed).toMatchObject({
        runId: waiting.run.id,
        taskId: waiting.task.id,
        seq: res.seq,
        runIds: [waiting.run.id],
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
    }

    // 1b. Replays EVERY answered waiting run from a multi-run send receipt
    const multiReplay = await seedBotThread();
    const multiRun1 = await seedRun({
      threadId: multiReplay.thread.id,
      botId: multiReplay.bot.id,
      status: "queued",
    });
    const multiRun2 = await seedRun({
      threadId: multiReplay.thread.id,
      botId: multiReplay.bot.id,
      status: "queued",
    });
    const multiNonce = `nonce-multi-replay-${suffix}`;
    const multiMsg = await prisma.message.create({
      data: {
        threadId: multiReplay.thread.id,
        seq: 10,
        role: "user",
        authorUserId: userId,
        runId: multiRun1.run.id,
        clientNonce: multiNonce,
        blocks: [{ kind: "text", text: "Paris" }] as never,
      },
    });
    await prisma.event.create({
      data: {
        spaceId,
        threadId: multiReplay.thread.id,
        botId: multiReplay.bot.id,
        seq: 7,
        type: "thread.message.created",
        payload: {
          messageId: multiMsg.id,
          role: "user",
          runIds: [multiRun1.run.id, multiRun2.run.id],
        },
      },
    });
    const { deps: multiDeps, enqueue: multiEnqueue } = createDeps();
    const multiRes = await sendThreadMessage(multiDeps, actor, multiReplay.target, {
      text: "Paris",
      clientNonce: multiNonce,
    });
    expect(multiRes).toMatchObject({
      runId: multiRun1.run.id,
      taskId: multiRun1.task.id,
      seq: 10,
      eventSeq: 7,
      runIds: [multiRun1.run.id, multiRun2.run.id],
    });
    expect(multiEnqueue).toHaveBeenCalledTimes(2);
    expect(multiEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: multiRun1.run.id } }),
    );
    expect(multiEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: multiRun2.run.id } }),
    );

    // 2. Resumes ONLY the replied-to question in both bot and group threads while preserving sibling questions
    for (const kind of ["bot", "group"] as const) {
      const env = kind === "bot" ? await seedBotThread() : await seedGroupThread();
      const botId =
        kind === "bot"
          ? (env as Awaited<ReturnType<typeof seedBotThread>>).bot.id
          : (env as Awaited<ReturnType<typeof seedGroupThread>>).botA.id;
      const older = await seedRun({ threadId: env.thread.id, botId, status: "waiting_input" });
      const olderAsk = await seedAskMessage({
        threadId: env.thread.id,
        botId,
        runId: older.run.id,
        blocks: [{ kind: "ask", text: "Older question?", status: "pending" }],
      });
      const targetWait = await seedRun({ threadId: env.thread.id, botId, status: "waiting_input" });
      const targetAsk = await seedAskMessage({
        threadId: env.thread.id,
        botId,
        runId: targetWait.run.id,
        blocks: [{ kind: "ask", text: "Target question?", status: "pending" }],
      });
      const { deps, enqueue } = createDeps();
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "Paris",
        replyToMessageId: targetAsk.id,
        clientNonce: `nonce-targeted-${kind}-${suffix}`,
      });
      expect(res).toMatchObject({
        runId: targetWait.run.id,
        taskId: targetWait.task.id,
        runIds: [targetWait.run.id],
      });
      expect(
        (await prisma.run.findUniqueOrThrow({ where: { id: targetWait.run.id } })).status,
      ).toBe("queued");
      expect((await prisma.run.findUniqueOrThrow({ where: { id: older.run.id } })).status).toBe(
        "waiting_input",
      );
      expect(
        (
          (await prisma.message.findUniqueOrThrow({ where: { id: olderAsk.id } }))
            .blocks as MessageBlock[]
        )[0],
      ).toMatchObject({ status: "pending" });
      expect(enqueue).toHaveBeenCalledTimes(1);
    }

    // 3. Preserves a pending approval card & intended ExternalEffect and starts independent work for composer text
    const appEnv = await seedBotThread();
    const waitApproval = await seedRun({
      threadId: appEnv.thread.id,
      botId: appEnv.bot.id,
      status: "waiting_input",
    });
    const effect = await prisma.externalEffect.create({
      data: {
        spaceId,
        runId: waitApproval.run.id,
        kind: "shell",
        status: "intended",
        idempotencyKey: `${waitApproval.run.id}:composer-test`,
        request: { command: "rm -rf /tmp/x" },
      },
    });
    const approvalMsg = await seedAskMessage({
      threadId: appEnv.thread.id,
      botId: appEnv.bot.id,
      runId: waitApproval.run.id,
      blocks: [
        {
          kind: "ask",
          approvalEffectId: effect.id,
          text: "Review before writing",
          status: "pending",
          actions: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      ],
    });
    const { deps: appDeps, enqueue: appEnqueue } = createDeps();
    const appRes = await sendThreadMessage(appDeps, actor, appEnv.target, {
      text: "allow",
      clientNonce: `nonce-approval-composer-${suffix}`,
    });
    expect(appRes.runId).not.toBe(waitApproval.run.id);
    expect(appRes.taskId).not.toBe(waitApproval.task.id);
    expect(
      (await prisma.run.findUniqueOrThrow({ where: { id: waitApproval.run.id } })).status,
    ).toBe("waiting_input");
    expect(
      (await prisma.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).status,
    ).toBe("intended");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: approvalMsg.id } }))
          .blocks as MessageBlock[]
      )[0],
    ).toMatchObject({ status: "pending" });
    expect(appEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: appRes.runId } }),
    );
  });

  it("sendThreadMessage holds behind creation intro, routes paused/queued/limit work, and prioritizes targeted routine/webhook asks before steering", async () => {
    // 1. Waits behind active creation intro (held steering runId: null, no new run, no enqueue)
    const intro = await seedBotThread();
    const introRun = await seedRun({
      threadId: intro.thread.id,
      botId: intro.bot.id,
      status: "running",
      trigger: "created",
    });
    const { deps: introDeps, enqueue: introEnqueue } = createDeps();
    const introRes = await sendThreadMessage(introDeps, actor, intro.target, {
      text: "Check the inbox",
      clientNonce: `nonce-intro-${suffix}`,
    });
    expect(introRes).toMatchObject({ runId: introRun.run.id, taskId: introRun.task.id });
    expect(await prisma.run.count({ where: { threadId: intro.thread.id } })).toBe(1);
    const introMsg = await prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: intro.thread.id, seq: introRes.seq } },
    });
    const introSteer = await prisma.steeringMessage.findFirstOrThrow({
      where: { messageId: introMsg.id },
    });
    expect(introSteer.runId).toBeNull();
    expect(introEnqueue).not.toHaveBeenCalled();

    // 2. Waiting-takeover, queued, running, and waiting_limit routing across bot & group
    const matrix: Array<{
      kind: "bot" | "group";
      trigger: string;
      status: string;
      expectNewRun: boolean;
      expectHeld?: boolean;
      expectWake?: boolean;
      expectEnqueue: boolean;
    }> = [
      {
        kind: "bot",
        trigger: "user",
        status: "waiting_takeover",
        expectNewRun: false,
        expectHeld: false,
        expectWake: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "routine",
        status: "waiting_takeover",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "webhook",
        status: "waiting_takeover",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "user",
        status: "waiting_takeover",
        expectNewRun: false,
        expectHeld: false,
        expectWake: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "routine",
        status: "queued",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "created",
        status: "queued",
        expectNewRun: false,
        expectHeld: true,
        expectWake: false,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "webhook",
        status: "queued",
        expectNewRun: false,
        expectHeld: true,
        expectWake: false,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "user",
        status: "queued",
        expectNewRun: false,
        expectHeld: false,
        expectWake: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "routine",
        status: "running",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "user",
        status: "waiting_limit",
        expectNewRun: false,
        expectHeld: true,
        expectWake: false,
        expectEnqueue: false,
      },
      {
        kind: "bot",
        trigger: "bot_message",
        status: "waiting_limit",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "bot",
        trigger: "tickets",
        status: "waiting_limit",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "webhook",
        status: "running",
        expectNewRun: false,
        expectHeld: true,
        expectWake: false,
        expectEnqueue: false,
      },
      {
        kind: "group",
        trigger: "user",
        status: "waiting_limit",
        expectNewRun: false,
        expectHeld: true,
        expectWake: false,
        expectEnqueue: false,
      },
      {
        kind: "group",
        trigger: "bot_message",
        status: "waiting_limit",
        expectNewRun: true,
        expectEnqueue: true,
      },
      {
        kind: "group",
        trigger: "tickets",
        status: "waiting_limit",
        expectNewRun: true,
        expectEnqueue: true,
      },
    ];

    for (const c of matrix) {
      const label = `${c.kind}/${c.trigger}/${c.status}`;
      const env = c.kind === "bot" ? await seedBotThread() : await seedGroupThread();
      const botId =
        c.kind === "bot"
          ? (env as Awaited<ReturnType<typeof seedBotThread>>).bot.id
          : (env as Awaited<ReturnType<typeof seedGroupThread>>).botA.id;
      const existing = await seedRun({
        threadId: env.thread.id,
        botId,
        status: c.status,
        trigger: c.trigger,
      });
      const { deps, enqueue } = createDeps();
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "status?",
        ...(c.kind === "group" ? { mentions: [botId] } : {}),
        clientNonce: `nonce-matrix-${seq}-${suffix}`,
      });
      const sentMsg = await prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: env.thread.id, seq: res.seq } },
      });
      if (c.expectNewRun) {
        expect(res.runId, label).not.toBe(existing.run.id);
        expect(
          await prisma.steeringMessage.count({ where: { messageId: sentMsg.id } }),
          label,
        ).toBe(0);
      } else {
        expect(res.runId, label).toBe(existing.run.id);
        const steer = await prisma.steeringMessage.findFirstOrThrow({
          where: { messageId: sentMsg.id },
        });
        expect(steer.runId, label).toBe(c.expectHeld ? null : existing.run.id);
        const refreshed = await prisma.run.findUniqueOrThrow({ where: { id: existing.run.id } });
        if (c.expectWake) {
          expect(refreshed.wakeAt, label).not.toBeNull();
        } else {
          expect(refreshed.wakeAt, label).toBeNull();
        }
      }
      if (c.expectEnqueue) {
        expect(enqueue, label).toHaveBeenCalledTimes(1);
      } else {
        expect(enqueue, label).not.toHaveBeenCalled();
      }
    }

    // 3. Targeted routine (bot) and webhook (group) waiting questions are answered BEFORE steering a running user run
    for (const kind of ["bot", "group"] as const) {
      const env = kind === "bot" ? await seedBotThread() : await seedGroupThread();
      const botId =
        kind === "bot"
          ? (env as Awaited<ReturnType<typeof seedBotThread>>).bot.id
          : (env as Awaited<ReturnType<typeof seedGroupThread>>).botA.id;
      const bgRun = await seedRun({
        threadId: env.thread.id,
        botId,
        status: "waiting_input",
        trigger: kind === "bot" ? "routine" : "webhook",
      });
      const ask = await seedAskMessage({
        threadId: env.thread.id,
        botId,
        runId: bgRun.run.id,
        blocks: [{ kind: "ask", text: "Which city?", status: "pending" }],
      });
      await seedRun({
        threadId: env.thread.id,
        botId,
        status: "running",
        trigger: "user",
      });
      const { deps, enqueue } = createDeps();
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "Paris",
        replyToMessageId: ask.id,
        clientNonce: `nonce-targeted-bg-${kind}-${suffix}`,
      });
      expect(res).toMatchObject({
        runId: bgRun.run.id,
        taskId: bgRun.task.id,
        runIds: [bgRun.run.id],
      });
      const bgSentMsg = await prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: env.thread.id, seq: res.seq } },
      });
      expect(await prisma.steeringMessage.count({ where: { messageId: bgSentMsg.id } })).toBe(0);
      expect((await prisma.run.findUniqueOrThrow({ where: { id: bgRun.run.id } })).status).toBe(
        "queued",
      );
      expect((await prisma.task.findUniqueOrThrow({ where: { id: bgRun.task.id } })).prompt).toBe(
        "Paris",
      );
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "run.continue", payload: { runId: bgRun.run.id } }),
      );
    }
  });

  it("sendThreadMessage validates reply quotes, derives markdown/attachment previews, drops spoofed quotes, and stamps callId on events", async () => {
    const q = await seedBotThread();
    const { deps } = createDeps();

    // 1. Rejects quote excerpt without a reply target
    await expect(
      sendThreadMessage(deps, actor, q.target, {
        text: "hi",
        replyQuote: "just this span",
        clientNonce: `nonce-no-target-${suffix}`,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await prisma.message.count({ where: { threadId: q.thread.id } })).toBe(0);

    // 2. Stamps callId on live thread.message.created event
    const callNonce = callClientNonce("call-7");
    const callRes = await sendThreadMessage(deps, actor, q.target, {
      text: "book the flight",
      clientNonce: callNonce,
    });
    const callEvent = await prisma.event.findFirstOrThrow({
      where: { threadId: q.thread.id, type: "thread.message.created", seq: callRes.eventSeq },
    });
    expect(callEvent.payload).toMatchObject({ callId: "call-7" });

    // 3. Deleted/non-existent OR cross-thread reply target lands as unavailable marker ("") without leaking foreign thread content
    const missingEnv = await seedBotThread();
    const missingRes = await sendThreadMessage(deps, actor, missingEnv.target, {
      text: "why this?",
      replyToMessageId: "deleted-parent-id",
      replyQuote: "the span that was quoted",
      clientNonce: `nonce-deleted-parent-${suffix}`,
    });
    const missingMsg = await prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: missingEnv.thread.id, seq: missingRes.seq } },
    });
    expect(missingMsg.replyToMessageId).toBeNull();
    expect(missingMsg.replyQuote).toBe("");

    const foreignEnv = await seedBotThread();
    const foreignMsg = await prisma.message.create({
      data: {
        threadId: foreignEnv.thread.id,
        botId: foreignEnv.bot.id,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "text", text: "top secret foreign thread span" }] as never,
      },
    });
    await prisma.thread.update({
      where: { id: foreignEnv.thread.id },
      data: { nextMessageSeq: 1 },
    });
    const crossThreadEnv = await seedBotThread();
    const crossRes = await sendThreadMessage(deps, actor, crossThreadEnv.target, {
      text: "trying to quote another thread",
      replyToMessageId: foreignMsg.id,
      replyQuote: "foreign thread span",
      clientNonce: `nonce-cross-thread-${suffix}`,
    });
    const crossMsg = await prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: crossThreadEnv.thread.id, seq: crossRes.seq } },
    });
    expect(crossMsg.replyToMessageId).toBeNull();
    expect(crossMsg.replyQuote).toBe("");
    const crossEv = await prisma.event.findFirstOrThrow({
      where: { threadId: crossThreadEnv.thread.id, seq: crossRes.eventSeq },
    });
    expect(JSON.stringify(crossEv.payload)).not.toContain("foreign thread span");
    expect(JSON.stringify(crossEv.payload)).not.toContain(foreignMsg.id);

    // 4. Malformed parent blocks ([null]) drop fabricated quotes and emit replyPreview: null
    const badEnv = await seedBotThread();
    const badParent = await prisma.message.create({
      data: {
        threadId: badEnv.thread.id,
        botId: badEnv.bot.id,
        seq: 0,
        role: "bot",
        blocks: [null] as never,
      },
    });
    await prisma.thread.update({ where: { id: badEnv.thread.id }, data: { nextMessageSeq: 1 } });
    const badRes = await sendThreadMessage(deps, actor, badEnv.target, {
      text: "why this?",
      replyToMessageId: badParent.id,
      replyQuote: "words the parent never said",
      clientNonce: `nonce-malformed-${suffix}`,
    });
    const badMsg = await prisma.message.findUniqueOrThrow({
      where: { threadId_seq: { threadId: badEnv.thread.id, seq: badRes.seq } },
    });
    expect(badMsg.replyToMessageId).toBe(badParent.id);
    expect(badMsg.replyQuote).toBeNull();
    const badEv = await prisma.event.findFirstOrThrow({
      where: { threadId: badEnv.thread.id, seq: badRes.eventSeq },
    });
    expect(badEv.payload).toMatchObject({ replyPreview: null, replyToMessageId: badParent.id });

    // 5. Formatted markdown & multi-block quote derivation (bot + group)
    const mdCases: Array<[string, string, string, string]> = [
      ["bold markdown", "we saw **42%** growth last week", "42% growth", "42% growth"],
      ["table cells", "| Name | Value |\n|:-----|------:|\n| Alice | 5 |", "Alice 5", "Alice 5"],
      ["indented code", "    2. restart()", "2. restart()", "2. restart()"],
      ["fenced code", "```text\n2. restart()\n```", "2. restart()", "2. restart()"],
      [
        "lists after fences",
        "```text\n1. code\n```\n1. First\n2. Second",
        "First\nSecond",
        "First\nSecond",
      ],
      [
        "ordered list items",
        "1. Review the diff\n2. Run the tests",
        "Review the diff Run the tests",
        "Review the diff\nRun the tests",
      ],
      [
        "quoted list items",
        "> 1. Review the diff\n> 2. Run the tests",
        "Review the diff\nRun the tests",
        "Review the diff\nRun the tests",
      ],
    ];
    for (const [label, parentText, requestedQuote, expectedQuote] of mdCases) {
      const env = await seedBotThread();
      const parent = await prisma.message.create({
        data: {
          threadId: env.thread.id,
          botId: env.bot.id,
          seq: 0,
          role: "bot",
          blocks: [{ kind: "text", text: parentText }] as never,
        },
      });
      await prisma.thread.update({ where: { id: env.thread.id }, data: { nextMessageSeq: 1 } });
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "why?",
        replyToMessageId: parent.id,
        replyQuote: requestedQuote,
        clientNonce: `nonce-md-${seq}-${suffix}`,
      });
      const msg = await prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: env.thread.id, seq: res.seq } },
      });
      expect(msg.replyQuote, label).toBe(expectedQuote);
      const ev = await prisma.event.findFirstOrThrow({
        where: { threadId: env.thread.id, seq: res.eventSeq },
      });
      expect(ev.payload, label).toMatchObject({ replyQuote: expectedQuote });
    }

    // Group quote excerpt persistence
    const grpQ = await seedGroupThread();
    const grpParent = await prisma.message.create({
      data: {
        threadId: grpQ.thread.id,
        botId: grpQ.botA.id,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "text", text: "the parent says just this span inside it" }] as never,
      },
    });
    await prisma.thread.update({ where: { id: grpQ.thread.id }, data: { nextMessageSeq: 1 } });
    const grpRes = await sendThreadMessage(deps, actor, grpQ.target, {
      text: "why?",
      replyToMessageId: grpParent.id,
      replyQuote: "just this span",
      clientNonce: `nonce-grp-quote-${suffix}`,
    });
    expect(
      (
        await prisma.message.findUniqueOrThrow({
          where: { threadId_seq: { threadId: grpQ.thread.id, seq: grpRes.seq } },
        })
      ).replyQuote,
    ).toBe("just this span");

    // 6. Attachment & caption replyPreview metadata
    const attCases: Array<
      [string, MessageBlock[], string | undefined, string | null, string, Record<string, unknown>]
    > = [
      [
        "image only",
        [{ kind: "image", artifactId: "photo", name: "", mimeType: "image/png" }],
        undefined,
        null,
        "",
        { kind: "image", artifactId: "photo", name: "", mimeType: "image/png" },
      ],
      [
        "file only",
        [{ kind: "file", artifactId: "file", name: "notes.txt", mimeType: "text/plain", size: 12 }],
        undefined,
        null,
        "notes.txt",
        { kind: "file", artifactId: "file", name: "notes.txt", mimeType: "text/plain" },
      ],
      [
        "caption and selection",
        [
          { kind: "image", artifactId: "photo", name: "photo.png", mimeType: "image/png" },
          { kind: "text", text: "Caption selected text" },
        ],
        "selected text",
        "selected text",
        "Caption selected text",
        { kind: "image", artifactId: "photo", name: "photo.png", mimeType: "image/png" },
      ],
    ];
    for (const [
      label,
      parentBlocks,
      requestedQuote,
      expectedQuote,
      expectedText,
      expectedAttachment,
    ] of attCases) {
      const env = await seedBotThread();
      const parent = await prisma.message.create({
        data: {
          threadId: env.thread.id,
          botId: env.bot.id,
          seq: 0,
          role: "bot",
          blocks: parentBlocks as never,
        },
      });
      await prisma.thread.update({ where: { id: env.thread.id }, data: { nextMessageSeq: 1 } });
      const res = await sendThreadMessage(deps, actor, env.target, {
        text: "why?",
        replyToMessageId: parent.id,
        replyQuote: requestedQuote,
        clientNonce: `nonce-att-${seq}-${suffix}`,
      });
      const msg = await prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: env.thread.id, seq: res.seq } },
      });
      expect(msg.replyQuote, label).toBe(expectedQuote);
      const ev = await prisma.event.findFirstOrThrow({
        where: { threadId: env.thread.id, seq: res.eventSeq },
      });
      expect(ev.payload, label).toMatchObject({
        replyPreview: { role: "bot", text: expectedText, attachment: expectedAttachment },
      });
    }

    // 7. Drops quotes that only match after stripping punctuation or spoofing code/link syntax
    const spoofEnv = await seedBotThread();
    const spoofParent = await prisma.message.create({
      data: {
        threadId: spoofEnv.thread.id,
        botId: spoofEnv.bot.id,
        seq: 0,
        role: "bot",
        blocks: [
          {
            kind: "text",
            text: "C++ is fast and key:value pairs; version 1.2 and 2. items\n    2. restart()\n```text\n1. alpha\n2. beta\n```\n~~~text\n1. gamma\n2. delta\n~~~\n```text\n> ```\n1. epsilon\n2. zeta\n```\n> ```text\n> > ```\n> 1. eta\n> 2. theta\n> ```\n```text\nalpha\n---\nomega\n```\nRead [docs](https://example.test/private)\nAlice\n# 1. heading\n# 2. another heading\n\n    > 1. literal\n    > 2. another literal",
          },
        ] as never,
      },
    });
    await prisma.thread.update({ where: { id: spoofEnv.thread.id }, data: { nextMessageSeq: 1 } });
    for (const badQuote of [
      "C is fast",
      "key value pairs",
      "version 12",
      "and items",
      "3. restart()",
      "    3. restart()",
      "99. C++ is fast",
      "alpha\nbeta",
      "gamma\ndelta",
      "epsilon\nzeta",
      "eta\ntheta",
      "alpha\nomega",
      "text",
      "https://example.test/private",
      "alice",
      "heading\nanother heading",
      "literal\nanother literal",
    ]) {
      const res = await sendThreadMessage(deps, actor, spoofEnv.target, {
        text: "why?",
        replyToMessageId: spoofParent.id,
        replyQuote: badQuote,
      });
      const msg = await prisma.message.findUniqueOrThrow({
        where: { threadId_seq: { threadId: spoofEnv.thread.id, seq: res.seq } },
      });
      expect(msg.replyQuote, badQuote).toBeNull();
    }
  });

  it("stopThreadRuns snapshots shared team computer leases, avoids tearing down unrelated legacy runs, emits terminal events ahead of progress purge, and no-ops when idle", async () => {
    // 1. Shared team computer leases (executionRunId: null): cancels & releases BOTH leases, emits run.cancelled above progress seqs, purges progress
    const team = await seedGroupThread();
    const runA = await seedRun({
      threadId: team.thread.id,
      botId: team.botA.id,
      status: "running",
    });
    const runB = await seedRun({
      threadId: team.thread.id,
      botId: team.botB.id,
      status: "running",
    });
    await prisma.event.createMany({
      data: [
        {
          spaceId,
          threadId: team.thread.id,
          botId: team.botA.id,
          seq: 0,
          type: "thread.progress",
          runId: runA.run.id,
          payload: {},
        },
        {
          spaceId,
          threadId: team.thread.id,
          botId: team.botB.id,
          seq: 1,
          type: "run.activity",
          runId: runB.run.id,
          payload: {},
        },
      ],
    });
    await prisma.thread.update({ where: { id: team.thread.id }, data: { nextEventSeq: 2 } });

    const teamComputer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scope: "team",
        scopeKey: `team-scope-${suffix}`,
        homeKey: `team-home-${suffix}`,
        kind: "fake",
        providerRef: "computer-team",
        state: "running",
        executionBotId: null,
        executionRunId: null,
      },
    });
    await prisma.computerExecutionLease.createMany({
      data: [
        {
          computerId: teamComputer.id,
          botId: team.botA.id,
          runId: runA.run.id,
          fence: 2,
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          computerId: teamComputer.id,
          botId: team.botB.id,
          runId: runB.run.id,
          fence: 4,
          expiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });

    const releaseScreen = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    const notify = vi.fn().mockResolvedValue(undefined);

    await stopThreadRuns(
      {
        prisma,
        sandbox: { releaseScreen, execute } as unknown as SandboxProvider,
        events: { notify } as never,
      },
      actor,
      team.target,
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(releaseScreen).toHaveBeenCalledTimes(2);
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        botId: team.botA.id,
        runId: runA.run.id,
        screenLeaseId: `${runA.run.id}:2`,
      }),
    );
    expect(releaseScreen).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-team" }),
      expect.objectContaining({
        botId: team.botB.id,
        runId: runB.run.id,
        screenLeaseId: `${runB.run.id}:4`,
      }),
    );

    // Leases expired, tasks cancelled, progress purged, run.cancelled seqs sit above deleted seq 1
    const leasesAfter = await prisma.computerExecutionLease.findMany({
      where: { computerId: teamComputer.id },
    });
    expect(leasesAfter.every((l) => l.expiresAt.getTime() === 0)).toBe(true);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: runA.task.id } })).status).toBe(
      "cancelled",
    );
    expect((await prisma.task.findUniqueOrThrow({ where: { id: runB.task.id } })).status).toBe(
      "cancelled",
    );

    const remainingEvents = await prisma.event.findMany({
      where: { threadId: team.thread.id },
      orderBy: { seq: "asc" },
    });
    expect(remainingEvents).toHaveLength(2);
    expect(remainingEvents.map((e) => e.type)).toEqual(["run.cancelled", "run.cancelled"]);
    expect(remainingEvents.map((e) => e.seq)).toEqual([2, 3]);
    expect(notify).toHaveBeenCalledWith(team.thread.id, 3);

    // 2. Stale legacy executionRunId guard: lease owns cancelled runA, legacy column still names live unrelated runB
    const legacyGroup = await seedGroupThread();
    const cancelRun = await seedRun({
      threadId: legacyGroup.thread.id,
      botId: legacyGroup.botA.id,
      status: "running",
    });
    const otherThread = await seedBotThread();
    const unrelatedLiveRun = await seedRun({
      threadId: otherThread.thread.id,
      botId: otherThread.bot.id,
      status: "running",
    });
    const legacyComputer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scope: "team",
        scopeKey: `legacy-scope-${suffix}`,
        homeKey: `legacy-home-${suffix}`,
        kind: "fake",
        providerRef: "computer-legacy",
        state: "running",
        executionBotId: otherThread.bot.id,
        executionRunId: unrelatedLiveRun.run.id,
      },
    });
    await prisma.computerExecutionLease.create({
      data: {
        computerId: legacyComputer.id,
        botId: legacyGroup.botA.id,
        runId: cancelRun.run.id,
        fence: 3,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const legRelease = vi.fn().mockResolvedValue(undefined);
    const legExecute = vi.fn(async function* () {
      yield { type: "exit", code: 0 };
    });
    await stopThreadRuns(
      {
        prisma,
        sandbox: { releaseScreen: legRelease, execute: legExecute } as unknown as SandboxProvider,
        events: { notify: vi.fn().mockResolvedValue(undefined) } as never,
      },
      actor,
      legacyGroup.target,
    );
    expect(legExecute).toHaveBeenCalledTimes(1);
    expect(legRelease).toHaveBeenCalledTimes(1);
    expect(legRelease).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: "computer-legacy" }),
      expect.objectContaining({ runId: cancelRun.run.id, screenLeaseId: `${cancelRun.run.id}:3` }),
    );
    expect(legRelease).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runId: unrelatedLiveRun.run.id }),
    );

    // 3. Idle thread: emits 0 events and skips notify
    const idle = await seedBotThread();
    const idleNotify = vi.fn().mockResolvedValue(undefined);
    await stopThreadRuns(
      { prisma, sandbox: {} as SandboxProvider, events: { notify: idleNotify } as never },
      actor,
      idle.target,
    );
    expect(await prisma.event.count({ where: { threadId: idle.thread.id } })).toBe(0);
    expect(idleNotify).not.toHaveBeenCalled();
  });
});
