import type { TeamChatInboundMessage, TeamChatSendRequest } from "@rakazo/adapter-kit";
import { MessagingSendError } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isDeferredReservationLost, TeamChatBridge } from "./team-chat-bridge.js";
import { inboundDeliveryClientNonce, messagingWakeIdempotencyKey } from "./webhook-inbound.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

const installedSlack = {
  acceptAfter: new Date(0),
  isAvailable: async () => true,
  grant: {
    id: "fixture",
    workspaceId: "TFIXTURE",
    clientId: "fixture",
    installerId: "UFIXTURE",
    revision: 1,
  },
};

describe.skipIf(!enabled).sequential("TeamChatBridge (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `tcb-org-${suffix}`;
  const spaceId = `tcb-space-${suffix}`;
  const userId = `tcb-owner-${suffix}`;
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
      data: { id: userId, name: "Bridge Owner", email: `${userId}@rakazo.test` },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "TCB Org", slug: organizationId, createdAt: now },
    });
    await prisma.member.create({
      data: {
        id: `tcb-mem-${suffix}`,
        organizationId,
        userId,
        role: "owner",
        createdAt: now,
      },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "TCB Space", isDefault: true },
    });
    await prisma.spaceMember.create({
      data: {
        id: `tcb-sm-${suffix}`,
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

  async function seedBotAndConversation(
    opts: {
      provider?: string;
      modelProvider?: string | null;
      modelId?: string | null;
      modelCredentialId?: string | null;
      teamChatAmbientEnabled?: boolean;
      teamChatRules?: string;
    } = {},
  ) {
    seq += 1;
    const provider = opts.provider ?? "slack";
    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: `Arthur ${seq}`,
        color: "blue",
        modelProvider: opts.modelProvider ?? null,
        modelId: opts.modelId ?? null,
        modelCredentialId: opts.modelCredentialId ?? null,
        teamChatAmbientEnabled: opts.teamChatAmbientEnabled ?? false,
        teamChatRules: opts.teamChatRules ?? "",
      },
    });
    const conversation = await prisma.externalConversation.create({
      data: {
        provider,
        workspaceId: `T-${seq}-${suffix}`,
        externalKey: `channel:C-${seq}:100.1`,
        conversationId: `C-${seq}`,
        displayName: `Channel ${seq}`,
        spaceId,
        botId: bot.id,
        userId,
        thread: {
          create: { spaceId, userId },
        },
      },
      include: { thread: true },
    });
    return { bot, conversation, thread: conversation.thread! };
  }

  async function seedRun(opts: { threadId: string; botId: string; status: string }) {
    const updated = await prisma.thread.update({
      where: { id: opts.threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    const sourceMessage = await prisma.message.create({
      data: {
        threadId: opts.threadId,
        seq: updated.nextMessageSeq - 1,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Prompt" }] as never,
      },
    });
    const task = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: opts.botId,
        threadId: opts.threadId,
        prompt: "Prompt",
        status: opts.status,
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
        trigger: "messaging",
      },
    });
    return { sourceMessage, task, run };
  }

  it("scopes late Slack outcomes to their lease, enforces installed-Slack retry rules, and protects finalized/delivering/linked rows", async () => {
    // 1. Late Slack MessagingSendError("unknown") outcomes: accepted, rate-limited, expired
    for (const outcome of ["accepted", "rate-limited", "expired"] as const) {
      const { bot, conversation } = await seedBotAndConversation({ provider: "slack~fixture" });
      const lease = new Date(Date.now() + (outcome === "expired" ? -1_000 : 120_000));
      const row = await prisma.externalMessage.create({
        data: {
          externalConversationId: conversation.id,
          providerEventId: `Ev-late-${outcome}-${seq}`,
          senderId: "U-1",
          senderName: "Ada",
          content: "hello",
          status: "delivering",
          nextAttemptAt: lease,
        },
      });
      let resolve!: (result: { handle: string }) => void;
      let reject!: (error: unknown) => void;
      const inFlight = new Promise<{ handle: string }>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      const send = vi.fn(async () => {
        throw new MessagingSendError("unknown", "outcome_unknown", undefined, undefined, inFlight);
      });
      const bridge = new TeamChatBridge({
        prisma,
        events: { sendUserMessage: vi.fn() },
        jobs: { enqueue: vi.fn() },
        send,
        providerId: "slack~fixture",
        botId: bot.id,
        installedSlack,
      }) as unknown as {
        reserveDelivery(id: string): Promise<Date>;
        sendReserved(
          message: { id: string; status: string; attempts: number },
          request: TeamChatSendRequest,
        ): Promise<void>;
      };
      vi.spyOn(bridge, "reserveDelivery").mockResolvedValue(lease);
      await bridge.sendReserved(
        { id: row.id, status: "running", attempts: 0 },
        {
          conversationId: conversation.conversationId,
          replyThreadId: null,
          content: "reply",
          idempotencyKey: `reply-${row.id}`,
        },
      );
      if (outcome === "rate-limited") {
        reject(new MessagingSendError("retryable", "rate_limited", 30_000));
      } else {
        resolve({ handle: "late-slack-handle" });
      }
      await vi.waitFor(async () => {
        const current = await prisma.externalMessage.findUniqueOrThrow({ where: { id: row.id } });
        if (outcome === "accepted") {
          expect(current.status).toBe("delivered");
          expect(current.providerReplyHandle).toBe("late-slack-handle");
        } else if (outcome === "rate-limited") {
          expect(current.status).toBe("running");
          expect(current.nextAttemptAt).not.toBeNull();
        }
      });
      if (outcome === "expired") {
        // Give any microtask a chance to run, then verify expired lease did NOT mutate DB
        await new Promise((r) => setTimeout(r, 25));
        const current = await prisma.externalMessage.findUniqueOrThrow({ where: { id: row.id } });
        expect(current.status).toBe("delivering");
        expect(current.providerReplyHandle).toBeNull();
      }
    }

    // 2. Installed Slack retry(): ignores missing/stale lease; routes retryable -> running, unknown -> delivering
    for (const disposition of ["retryable", "unknown"] as const) {
      const { bot, conversation } = await seedBotAndConversation({ provider: "slack~fixture" });
      const lease = new Date(Date.now() + 120_000);
      const row = await prisma.externalMessage.create({
        data: {
          externalConversationId: conversation.id,
          providerEventId: `Ev-disp-${disposition}-${seq}`,
          senderId: "U-1",
          senderName: "Ada",
          content: "hello",
          status: "delivering",
          nextAttemptAt: lease,
        },
      });
      const bridge = new TeamChatBridge({
        prisma,
        events: { sendUserMessage: vi.fn() },
        jobs: { enqueue: vi.fn() },
        send: vi.fn(),
        providerId: "slack~fixture",
        botId: bot.id,
        installedSlack,
      }) as unknown as {
        retry(
          message: { id: string; status: string; attempts: number },
          error: unknown,
          lease?: Date,
        ): Promise<void>;
      };
      const snapshot = { id: row.id, status: "running", attempts: 0 };
      await bridge.retry(snapshot, new Error("preflight failed"));
      await bridge.retry(snapshot, new Error("stale lease"), new Date(0));
      expect(
        (await prisma.externalMessage.findUniqueOrThrow({ where: { id: row.id } })).attempts,
      ).toBe(0);

      const at = Date.now();
      await bridge.retry(
        snapshot,
        new MessagingSendError(
          disposition,
          disposition === "retryable" ? "rate_limited" : "outcome_unknown",
          30_000,
        ),
        lease,
      );
      const after = await prisma.externalMessage.findUniqueOrThrow({ where: { id: row.id } });
      expect(after.status, disposition).toBe(
        disposition === "retryable" ? "running" : "delivering",
      );
      expect(after.nextAttemptAt!.getTime(), disposition).toBeGreaterThanOrEqual(at + 30_000);
    }

    // 3. Does not reopen unconfirmed deliveries; keeps delivering/running rows on their real DB status
    const { bot, conversation } = await seedBotAndConversation();
    const bridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: vi.fn() },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: bot.id,
    }) as unknown as {
      retry(
        message: { id: string; status: string; attempts: number },
        error: unknown,
      ): Promise<void>;
    };

    const unconfirmed = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-unconfirmed-${seq}`,
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        status: "delivered",
        providerReplyHandle: "unconfirmed",
      },
    });
    await bridge.retry(
      { id: unconfirmed.id, status: "delivering", attempts: 0 },
      new Error("send failed"),
    );
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: unconfirmed.id } }),
    ).toMatchObject({
      status: "delivered",
      providerReplyHandle: "unconfirmed",
      attempts: 0,
    });

    const stillDelivering = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-delivering-${seq}`,
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        status: "delivering",
        attempts: 1,
      },
    });
    await bridge.retry(
      { id: stillDelivering.id, status: "running", attempts: 1 },
      new Error("send failed"),
    );
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: stillDelivering.id } }),
    ).toMatchObject({
      status: "delivering",
      attempts: 2,
      lastError: "send failed",
    });

    const alreadyRunning = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-running-${seq}`,
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        status: "running",
        attempts: 0,
      },
    });
    await bridge.retry(
      { id: alreadyRunning.id, status: "received", attempts: 0 },
      new Error("enqueue failed"),
    );
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: alreadyRunning.id } }),
    ).toMatchObject({
      status: "running",
      attempts: 1,
      lastError: "enqueue failed",
    });
  });

  it("deliverCompletion uses the final bot row after interim text for mention and ambient runs (with and without Page)", async () => {
    for (const c of [
      {
        kind: "mention",
        hasPage: false,
        content: "Bot completed the request without a written reply.",
      },
      { kind: "ambient", hasPage: false, content: null },
      { kind: "ambient", hasPage: true, content: "Launch plan" },
    ]) {
      const { bot, conversation, thread } = await seedBotAndConversation();
      const { run } = await seedRun({ threadId: thread.id, botId: bot.id, status: "completed" });
      await prisma.message.create({
        data: {
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          seq: 10,
          role: "bot",
          blocks: [{ kind: "text", text: "Interim answer" }] as never,
        },
      });
      await prisma.message.create({
        data: {
          threadId: thread.id,
          botId: bot.id,
          runId: run.id,
          seq: 11,
          role: "bot",
          blocks: [
            {
              kind: "file",
              artifactId: "file-1",
              mimeType: "text/plain",
              name: "report.txt",
              size: 4,
            },
            ...(c.hasPage
              ? [{ kind: "page", pageId: "page-private", version: 1, title: "Launch plan" }]
              : []),
          ] as never,
        },
      });
      const extMsg = await prisma.externalMessage.create({
        data: {
          externalConversationId: conversation.id,
          providerEventId: `Ev-comp-${c.kind}-${c.hasPage}-${seq}`,
          kind: c.kind,
          senderId: "U-1",
          senderName: "Ada",
          content: "hello",
          status: "running",
          runId: run.id,
        },
      });
      const send = vi.fn(async () => ({ handle: "reply-1" }));
      const bridge = new TeamChatBridge({
        prisma,
        events: { sendUserMessage: vi.fn() },
        jobs: { enqueue: vi.fn() },
        send,
        providerId: "slack",
        botId: bot.id,
      }) as unknown as {
        deliverCompletion(input: {
          id: string;
          runId: string;
          kind: string;
          replyThreadId: null;
          externalConversation: { conversationId: string };
        }): Promise<void>;
      };
      await bridge.deliverCompletion({
        id: extMsg.id,
        runId: run.id,
        kind: c.kind,
        replyThreadId: null,
        externalConversation: { conversationId: conversation.conversationId },
      });
      const updated = await prisma.externalMessage.findUniqueOrThrow({ where: { id: extMsg.id } });
      if (c.content === null) {
        expect(send).not.toHaveBeenCalled();
        expect(updated.providerReplyHandle).toBe("silent");
        expect(updated.status).toBe("delivered");
      } else {
        expect(send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ content: c.content }),
        );
        expect(updated.providerReplyHandle).toBe("reply-1");
        expect(updated.status).toBe("delivered");
      }
    }
  });

  it("manages deferred routing ownership, lease heartbeats, expired recovery, and startup ownership release", async () => {
    const { bot, conversation, thread } = await seedBotAndConversation({
      teamChatAmbientEnabled: true,
    });
    const eventsSend = vi.fn(
      async (input: { blocks: MessageBlock[]; threadId: string; clientNonce?: string }) => {
        const t = await prisma.thread.update({
          where: { id: input.threadId },
          data: { nextMessageSeq: { increment: 1 } },
          select: { nextMessageSeq: true },
        });
        const msg = await prisma.message.create({
          data: {
            threadId: input.threadId,
            seq: t.nextMessageSeq - 1,
            role: "user",
            authorUserId: userId,
            clientNonce: input.clientNonce ?? null,
            blocks: input.blocks as never,
          },
        });
        return { messageId: msg.id, runId: null, seq: msg.seq, taskId: null };
      },
    );
    const bridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: eventsSend },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: bot.id,
      reconcileIntervalMs: 60_000,
    });
    await bridge.start();
    await bridge.stop();

    // 1. receive({ queueAgent: false }) creates deferred row; duplicate receive returns saved file content without re-running prepareTranscript
    const file = {
      kind: "file" as const,
      artifactId: "saved-file",
      name: "release.txt",
      mimeType: "text/plain",
      size: 5,
    };
    const inbound: TeamChatInboundMessage = {
      eventId: `Ev-def-${suffix}`,
      workspaceId: conversation.workspaceId,
      kind: "mention",
      conversationKey: conversation.externalKey,
      conversationId: conversation.conversationId,
      replyThreadId: "100.1",
      senderId: "U-1",
      senderName: "Ada",
      content: "Run the release routine",
    };
    const firstReceive = await bridge.receive(inbound, {
      queueAgent: false,
      prepareTranscript: async () => ({ blocks: [file], caption: inbound.content, prompt: "file" }),
    });
    expect(firstReceive).toMatchObject({ deferred: true });
    const deferredId = (firstReceive as { externalMessageId: string }).externalMessageId;
    expect(
      (await prisma.externalMessage.findUniqueOrThrow({ where: { id: deferredId } })).status,
    ).toBe("deferred");

    // Simulate expired deferred reservation reclaimed on duplicate receive without re-running prepareTranscript
    await prisma.externalMessage.update({
      where: { id: deferredId },
      data: { nextAttemptAt: new Date(0) },
    });
    const prepareAgain = vi.fn();
    await expect(
      bridge.receive(inbound, { queueAgent: false, prepareTranscript: prepareAgain }),
    ).resolves.toMatchObject({
      deferred: true,
      content: { blocks: [file], caption: inbound.content },
    });
    expect(prepareAgain).not.toHaveBeenCalled();

    // 2. extendDeferredReservation sets 30-minute routing lease & ownership reason
    const before = Date.now();
    await expect(bridge.extendDeferredReservation(deferredId)).resolves.toBe(true);
    const extended = await prisma.externalMessage.findUniqueOrThrow({ where: { id: deferredId } });
    expect(extended.engagementReason).toBe("message_routine_routing");
    expect(extended.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 25 * 60_000);

    // 3. startDeferredReservationHeartbeat renews lease and signals lost when row leaves deferred status
    const heartbeat = await bridge.startDeferredReservationHeartbeat(deferredId, 20);
    const lostPromise = heartbeat.lost.catch((err: unknown) => err);
    await prisma.externalMessage.update({
      where: { id: deferredId },
      data: { status: "received", engagementReason: null },
    });
    const lostErr = await lostPromise;
    expect(isDeferredReservationLost(lostErr)).toBe(true);
    heartbeat.stop();

    // 4. resolveDeferredMessage reclaims even a raced `received` row for routine, and sets observed for ambient agent
    await expect(bridge.resolveDeferredMessage(deferredId, "routine", "mention")).resolves.toBe(
      true,
    );
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: deferredId } }),
    ).toMatchObject({
      status: "ignored",
      engagementReason: "message_routine_wake",
      nextAttemptAt: null,
    });

    const ambRow = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-def-amb-${suffix}`,
        kind: "ambient",
        senderId: "U-1",
        senderName: "Ada",
        content: "ambient",
        status: "deferred",
        engagementReason: "Channel may need a reply",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    await expect(bridge.resolveDeferredMessage(ambRow.id, "agent", "ambient")).resolves.toBe(true);
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: ambRow.id } }),
    ).toMatchObject({
      status: "observed",
      engagementReason: null,
      nextAttemptAt: null,
    });

    // 5. Reconcile expired deferred rows: ordinary -> received, ambient reason -> observed, routing/rearmed -> cleared only (NOT promoted), in-flight -> untouched
    const expOrdinary = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-exp-ord-${suffix}`,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "expired mention",
        status: "deferred",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    const expAmbient = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-exp-amb-${suffix}`,
        kind: "ambient",
        senderId: "U-1",
        senderName: "Ada",
        content: "expired ambient",
        status: "deferred",
        engagementReason: "Channel may need a reply",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    const expRearmed = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-exp-rearmed-${suffix}`,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "rearmed",
        status: "deferred",
        engagementReason: "message_routine_routing_rearmed",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    const expInflight = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-exp-inflight-${suffix}`,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "inflight",
        status: "deferred",
        engagementReason: "message_routine_routing",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    const activeOwned = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-active-owned-${suffix}`,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "still active",
        status: "deferred",
        engagementReason: "message_routine_routing",
        nextAttemptAt: new Date(Date.now() + 600_000),
      },
    });

    // Mark expOrdinary as deferred with a separate bridge whose events.sendUserMessage is mocked so we inspect reconcile status cleanly
    const recSend = vi.fn(async () => ({
      messageId: "m-unused",
      runId: null,
      seq: 99,
      taskId: null,
    }));
    const recBridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: recSend },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: bot.id,
      judge: { decide: vi.fn(async () => ({ act: false })) },
      ambientDebounceMs: 60_000,
      reconcileIntervalMs: 60_000,
    });
    (
      recBridge as unknown as {
        target: { id: string; spaceId: string; userId: string; name: string };
      }
    ).target = {
      id: bot.id,
      spaceId,
      userId,
      name: bot.name,
    };
    recBridge.markRoutineWakeInFlight(expInflight.id);
    // Avoid queue() grabbing expOrdinary in the same pass by linking its threadMessageId first? No, test reconcileOnce directly:
    // expOrdinary moves deferred -> received (and then attempts queue), expAmbient -> observed, expRearmed stays deferred with engagementReason: null, expInflight stays message_routine_routing
    await recBridge.reconcileOnce();
    recBridge.clearRoutineWakeInFlight(expInflight.id);

    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: expAmbient.id } }),
    ).toMatchObject({
      status: "observed",
      engagementReason: null,
    });
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: expRearmed.id } }),
    ).toMatchObject({
      status: "deferred",
      engagementReason: null,
    });
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: expInflight.id } }),
    ).toMatchObject({
      status: "deferred",
      engagementReason: "message_routine_routing",
    });
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: activeOwned.id } }),
    ).toMatchObject({
      status: "deferred",
      engagementReason: "message_routine_routing",
    });
    // expOrdinary was promoted out of deferred
    expect(
      (await prisma.externalMessage.findUniqueOrThrow({ where: { id: expOrdinary.id } })).status,
    ).not.toBe("deferred");

    // 6. Startup releases ONLY expired routing ownership (leaves unexpired activeOwned untouched)
    const startupBridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: eventsSend },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: bot.id,
      reconcileIntervalMs: 60_000,
    });
    await startupBridge.start();
    await startupBridge.stop();
    expect(
      (await prisma.externalMessage.findUniqueOrThrow({ where: { id: expInflight.id } }))
        .engagementReason,
    ).toBeNull();
    expect(
      (await prisma.externalMessage.findUniqueOrThrow({ where: { id: activeOwned.id } }))
        .engagementReason,
    ).toBe("message_routine_routing");
    expect(thread.id).toBeTruthy();
  });

  it("enforces wake-nonce exclusivity, abandons fallback queueing on concurrent wakes, and respects stale snapshots", async () => {
    const { bot, conversation, thread } = await seedBotAndConversation();

    // 1. Expired deferred message whose routine wake nonce already exists -> ignored as message_routine_wake (never received)
    const wokenEventId = `Ev-woken-${suffix}`;
    const wakeNonce = inboundDeliveryClientNonce(
      "messaging",
      bot.id,
      messagingWakeIdempotencyKey("slack", wokenEventId),
    );
    await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        authorUserId: userId,
        clientNonce: wakeNonce,
        blocks: [{ kind: "text", text: "Routine woke" }] as never,
      },
    });
    await prisma.thread.update({ where: { id: thread.id }, data: { nextMessageSeq: 2 } });

    const expWoken = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: wokenEventId,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        status: "deferred",
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });
    const sendUserMessage = vi.fn();
    const bridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: bot.id,
      reconcileIntervalMs: 60_000,
    });
    (
      bridge as unknown as { target: { id: string; spaceId: string; userId: string; name: string } }
    ).target = {
      id: bot.id,
      spaceId,
      userId,
      name: bot.name,
    };
    await bridge.reconcileOnce();
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: expWoken.id } }),
    ).toMatchObject({
      status: "ignored",
      engagementReason: "message_routine_wake",
      nextAttemptAt: null,
    });
    expect(sendUserMessage).not.toHaveBeenCalled();

    // 2. Received message whose wake nonce already exists -> queue() marks ignored without calling sendUserMessage
    const recWokenEventId = `Ev-rec-woken-${suffix}`;
    await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 2,
        role: "user",
        authorUserId: userId,
        clientNonce: inboundDeliveryClientNonce(
          "messaging",
          bot.id,
          messagingWakeIdempotencyKey("slack", recWokenEventId),
        ),
        blocks: [{ kind: "text", text: "Routine woke 2" }] as never,
      },
    });
    await prisma.thread.update({ where: { id: thread.id }, data: { nextMessageSeq: 3 } });
    const recWoken = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: recWokenEventId,
        kind: "mention",
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        status: "received",
      },
    });
    type QueueFn = (msg: {
      id: string;
      providerEventId: string;
      senderId: string;
      senderName: string;
      content: string;
      batchContext: null;
      engagementReason?: string | null;
      externalConversation: {
        spaceId: string;
        botId: string;
        userId: string;
        thread: { id: string };
      };
    }) => Promise<void>;
    const queue = (bridge as unknown as { queue: QueueFn }).queue.bind(bridge);
    await queue({
      id: recWoken.id,
      providerEventId: recWokenEventId,
      senderId: "U-1",
      senderName: "Ada",
      content: "hello",
      batchContext: null,
      externalConversation: { spaceId, botId: bot.id, userId, thread: { id: thread.id } },
    });
    expect(
      await prisma.externalMessage.findUniqueOrThrow({ where: { id: recWoken.id } }),
    ).toMatchObject({
      status: "ignored",
      engagementReason: "message_routine_wake",
    });
    expect(sendUserMessage).not.toHaveBeenCalled();

    // 3. Stale received snapshot when DB row is already deferred or holds routing ownership -> does NOT call sendUserMessage
    const staleDeferred = await prisma.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: `Ev-stale-def-${suffix}`,
        senderId: "U-1",
        senderName: "Ada",
        content: "deferred elsewhere",
        status: "deferred",
      },
    });
    await queue({
      id: staleDeferred.id,
      providerEventId: staleDeferred.providerEventId,
      senderId: "U-1",
      senderName: "Ada",
      content: "deferred elsewhere",
      batchContext: null,
      externalConversation: { spaceId, botId: bot.id, userId, thread: { id: thread.id } },
    });
    expect(sendUserMessage).not.toHaveBeenCalled();

    // 4. Concurrent routine wake commits DURING sendUserMessage (both cancelWins: true and false) -> cancels queued run, deletes checkpoint, NEVER enqueues
    for (const cancelWins of [true, false]) {
      const env = await seedBotAndConversation();
      const seededRun = await seedRun({
        threadId: env.thread.id,
        botId: env.bot.id,
        status: cancelWins ? "queued" : "completed",
      });
      await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: seededRun.run.id,
          kind: "runtime_checkpoint",
          status: "runtime_checkpoint",
          idempotencyKey: JSON.stringify(["runtime_checkpoint", seededRun.run.id]),
          request: {},
        },
      });
      const atomicEventId = `Ev-atomic-${cancelWins}-${suffix}`;
      const atomicRow = await prisma.externalMessage.create({
        data: {
          externalConversationId: env.conversation.id,
          providerEventId: atomicEventId,
          senderId: "U-1",
          senderName: "Ada",
          content: "hello",
          status: "received",
        },
      });
      const enqueue = vi.fn();
      const racedBridge = new TeamChatBridge({
        prisma,
        events: {
          sendUserMessage: vi.fn(async () => {
            // Simulate concurrent wakeMessageRoutines committing the wake nonce mid-sendUserMessage
            const t = await prisma.thread.update({
              where: { id: env.thread.id },
              data: { nextMessageSeq: { increment: 1 } },
              select: { nextMessageSeq: true },
            });
            await prisma.message.create({
              data: {
                threadId: env.thread.id,
                seq: t.nextMessageSeq - 1,
                role: "user",
                authorUserId: userId,
                clientNonce: inboundDeliveryClientNonce(
                  "messaging",
                  env.bot.id,
                  messagingWakeIdempotencyKey("slack", atomicEventId),
                ),
                blocks: [{ kind: "text", text: "Routine won" }] as never,
              },
            });
            return {
              messageId: seededRun.sourceMessage.id,
              runId: seededRun.run.id,
              seq: seededRun.sourceMessage.seq,
              taskId: seededRun.task.id,
            };
          }),
        },
        jobs: { enqueue },
        send: vi.fn(),
        providerId: "slack",
        botId: env.bot.id,
      });
      await (racedBridge as unknown as { queue: QueueFn }).queue({
        id: atomicRow.id,
        providerEventId: atomicEventId,
        senderId: "U-1",
        senderName: "Ada",
        content: "hello",
        batchContext: null,
        engagementReason: null,
        externalConversation: { spaceId, botId: env.bot.id, userId, thread: { id: env.thread.id } },
      });
      expect(enqueue, `cancelWins=${cancelWins}`).not.toHaveBeenCalled();
      expect(
        await prisma.externalMessage.findUniqueOrThrow({ where: { id: atomicRow.id } }),
      ).toMatchObject({
        status: "ignored",
        engagementReason: "message_routine_wake",
      });
      const runAfter = await prisma.run.findUniqueOrThrow({ where: { id: seededRun.run.id } });
      const taskAfter = await prisma.task.findUniqueOrThrow({ where: { id: seededRun.task.id } });
      const checkpointCount = await prisma.externalEffect.count({
        where: { runId: seededRun.run.id, kind: "runtime_checkpoint" },
      });
      if (cancelWins) {
        expect(runAfter.status).toBe("cancelled");
        expect(taskAfter.status).toBe("cancelled");
        expect(checkpointCount).toBe(0);
      } else {
        expect(runAfter.status).toBe("completed");
        expect(taskAfter.status).toBe("completed");
        expect(checkpointCount).toBe(1);
      }
    }
  });

  it("queues text and file deliveries end-to-end with idempotency, repairs missing transcripts, and refreshes ambient judge connectionId", async () => {
    // 1. End-to-end text & file receive -> transcript -> queued run -> completed Page delivery
    for (const mode of ["text", "file"] as const) {
      const bot = await prisma.bot.create({
        data: { spaceId, userId, name: `Arthur ${mode} ${seq}`, color: "blue" },
      });
      const file = {
        kind: "file" as const,
        artifactId: "artifact-fixture",
        name: "plan.txt",
        mimeType: "text/plain",
        size: 12,
      };
      const sent: TeamChatSendRequest[] = [];
      const enqueue = vi.fn(async () => undefined);
      let createdRunId: string | null = null;
      const sendUserMessage = vi.fn(
        async (input: {
          threadId: string;
          blocks: MessageBlock[];
          createRun?: boolean;
          clientNonce?: string;
        }) => {
          const existing = input.clientNonce
            ? await prisma.message.findUnique({
                where: {
                  threadId_clientNonce: {
                    threadId: input.threadId,
                    clientNonce: input.clientNonce,
                  },
                },
              })
            : null;
          if (existing) {
            return { messageId: existing.id, seq: existing.seq, taskId: null, runId: createdRunId };
          }
          const t = await prisma.thread.update({
            where: { id: input.threadId },
            data: { nextMessageSeq: { increment: 1 } },
            select: { nextMessageSeq: true },
          });
          const msg = await prisma.message.create({
            data: {
              threadId: input.threadId,
              seq: t.nextMessageSeq - 1,
              role: "user",
              authorUserId: userId,
              clientNonce: input.clientNonce ?? null,
              blocks: input.blocks as never,
            },
          });
          if (input.createRun === false) {
            return { messageId: msg.id, seq: msg.seq, taskId: null, runId: null };
          }
          const task = await prisma.task.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: input.threadId,
              prompt: "p",
              status: "completed",
            },
          });
          const run = await prisma.run.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: input.threadId,
              taskId: task.id,
              sourceMessageId: msg.id,
              status: "completed",
              trigger: "messaging",
            },
          });
          createdRunId = run.id;
          // Seed completed bot messages (an older page card + final text mentioning its ID)
          await prisma.message.createMany({
            data: [
              {
                threadId: input.threadId,
                botId: bot.id,
                runId: run.id,
                seq: t.nextMessageSeq,
                role: "bot",
                blocks: [
                  { kind: "page", pageId: "private-launch", version: 1, title: "Launch plan" },
                  { kind: "text", text: "Do not forward this older answer." },
                ] as never,
              },
              {
                threadId: input.threadId,
                botId: bot.id,
                runId: run.id,
                seq: t.nextMessageSeq + 1,
                role: "bot",
                blocks: [
                  { kind: "text", text: "The launch plan is ready (private-launch)." },
                ] as never,
              },
            ],
          });
          await prisma.thread.update({
            where: { id: input.threadId },
            data: { nextMessageSeq: { increment: 2 } },
          });
          return { messageId: msg.id, seq: msg.seq, taskId: task.id, runId: run.id };
        },
      );
      const bridge = new TeamChatBridge({
        prisma,
        events: { sendUserMessage },
        jobs: { enqueue },
        send: async (req) => {
          sent.push(req);
          return { handle: `reply-${sent.length}` };
        },
        providerId: "slack",
        botId: bot.id,
        reconcileIntervalMs: 60_000,
      });
      const inbound: TeamChatInboundMessage = {
        eventId: `Ev-e2e-${mode}-${suffix}`,
        workspaceId: `T-e2e-${mode}-${suffix}`,
        kind: "mention",
        conversationKey: `channel:C-${mode}:100.1`,
        conversationId: `C-${mode}`,
        replyThreadId: "100.1",
        senderId: "U-1",
        senderName: "Ada",
        conversationName: "Leadership",
        participantNames: ["Ada", "Grace"],
        content:
          mode === "file" ? "An attachment was shared in the channel." : "Review the launch plan",
      };
      const prepareTranscript = vi.fn(async () => ({
        blocks: [file],
        caption: "",
        prompt: 'User attached file "plan.txt" (text/plain, 12 bytes).',
      }));
      await bridge.start();
      const target = await bridge.receive(
        inbound,
        mode === "file" ? { prepareTranscript } : undefined,
      );
      // Duplicate delivery must be idempotent
      await bridge.receive(inbound, mode === "file" ? { prepareTranscript } : undefined);
      await bridge.reconcileOnce();
      await bridge.stop();

      expect(target).toMatchObject({ spaceId, userId, botId: bot.id });
      expect(enqueue).toHaveBeenCalledTimes(1);
      if (mode === "file") expect(prepareTranscript).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([
        expect.objectContaining({
          conversationId: `C-${mode}`,
          replyThreadId: "100.1",
          content: "The launch plan is ready (private page).\nLaunch plan",
        }),
      ]);
      const extRow = await prisma.externalMessage.findFirstOrThrow({
        where: { providerEventId: inbound.eventId },
      });
      expect(extRow.status).toBe("delivered");
      expect(extRow.threadMessageId).toBeTruthy();
    }

    // 2. Repairs previously observed/ignored message missing threadMessageId on start()
    const legacy = await seedBotAndConversation();
    const legacyExt = await prisma.externalMessage.create({
      data: {
        externalConversationId: legacy.conversation.id,
        providerEventId: `Ev-legacy-${suffix}`,
        senderId: "U-2",
        senderName: "Pat",
        content: "Observed before transcript mirroring.",
        status: "ignored",
        threadMessageId: null,
      },
    });
    const repairSend = vi.fn(async (input: { threadId: string; blocks: MessageBlock[] }) => {
      const msg = await prisma.message.create({
        data: {
          threadId: input.threadId,
          seq: 1,
          role: "user",
          authorUserId: userId,
          blocks: input.blocks as never,
        },
      });
      return { messageId: msg.id, seq: 1, taskId: null, runId: null };
    });
    const repairBridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: repairSend },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: legacy.bot.id,
      reconcileIntervalMs: 60_000,
    });
    await repairBridge.start();
    await repairBridge.stop();
    const repaired = await prisma.externalMessage.findUniqueOrThrow({
      where: { id: legacyExt.id },
    });
    expect(repaired.threadMessageId).toBeTruthy();
    expect(repairSend).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: legacy.thread.id,
        createRun: false,
        blocks: [{ kind: "text", text: "Observed before transcript mirroring." }],
      }),
    );

    // 3. Projects modelCredentialId both when starting and when refreshing an ambient judge policy
    const amb = await seedBotAndConversation({
      modelProvider: "openai-compatible",
      modelId: "same-model",
      modelCredentialId: "connection-a",
      teamChatAmbientEnabled: true,
      teamChatRules: "Join for release dates.",
    });
    const decide = vi.fn(async () => ({ act: false }));
    const judgeBridge = new TeamChatBridge({
      prisma,
      events: { sendUserMessage: vi.fn() },
      jobs: { enqueue: vi.fn() },
      send: vi.fn(),
      providerId: "slack",
      botId: amb.bot.id,
      judge: { decide },
      ambientDebounceMs: 0,
      reconcileIntervalMs: 60_000,
    });
    try {
      await judgeBridge.start();
      expect(
        (judgeBridge as unknown as { target: { modelCredentialId: string } }).target
          .modelCredentialId,
      ).toBe("connection-a");

      await prisma.bot.update({
        where: { id: amb.bot.id },
        data: { modelCredentialId: "connection-b" },
      });
      await prisma.externalMessage.create({
        data: {
          externalConversationId: amb.conversation.id,
          providerEventId: `Ev-judge-${suffix}`,
          kind: "ambient",
          senderId: "U-1",
          senderName: "Ada",
          content: "When do we release?",
          status: "observed",
          createdAt: new Date(0),
        },
      });
      await judgeBridge.reconcileOnce();
      expect(decide).toHaveBeenCalledWith(
        expect.objectContaining({
          bot: expect.objectContaining({
            modelProvider: "openai-compatible",
            modelId: "same-model",
            modelCredentialId: "connection-b",
          }),
        }),
      );
    } finally {
      await judgeBridge.stop();
    }
  });
});
