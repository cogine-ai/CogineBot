import type { AdapterContext, MessagingSurface } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MessagingSendError } from "./chat-sdk-surface.js";
import {
  applyMessagingOutboundStatus,
  deliverMessagingOutbound,
  MESSAGING_DM_OUTBOUND_CAP,
  MESSAGING_OUTBOUND_MAX_ATTEMPTS,
  type MessagingDeliveryDeps,
  mirrorMessagingOutbound,
} from "./messaging-delivery.js";
import { messagingOutboxFixture } from "./messaging-outbound-fixture.js";

const context: AdapterContext = {
  operationId: "op-1",
  traceId: "trace-1",
  spaceId: "ws-1",
  userId: "user-1",
  signal: new AbortController().signal,
};

const identity = {
  id: "mi-1",
  provider: "sendblue",
  address: "+15551234567",
  dmThreadId: "sendblue:dm-1",
  userId: "user-1",
  spaceId: "ws-1",
  botId: "bot-1",
  outboundSinceInbound: 0,
};

const messagingRun = {
  id: "run-1",
  spaceId: "ws-1",
  userId: "user-1",
  botId: "bot-1",
  trigger: "messaging",
  status: "completed",
  sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
};

function createFakeSurface(sendError?: Error) {
  const sendToThread = vi.fn(async () => ({ handle: "handle-out-1" }));
  if (sendError) sendToThread.mockRejectedValue(sendError);
  const openDirectThread = vi.fn(
    async (_provider: string, address: string) => `sendblue:opened:${address}`,
  );
  const messaging: MessagingSurface = {
    describe: () => ({
      id: "chat-sdk",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { providers: ["sendblue"] },
    }),
    platforms: () => [
      { provider: "sendblue", capabilities: { direct: true, groups: true, typing: true } },
      { provider: "lark", capabilities: { direct: true, groups: true, typing: false } },
      {
        provider: "telegram",
        capabilities: { direct: true, groups: false, typing: false, files: true },
      },
    ],
    handleWebhook: () => null,
    onInbound: () => undefined,
    sendToThread,
    openDirectThread,
    sendTyping: vi.fn(async () => undefined),
  };
  return { messaging, sendToThread, openDirectThread };
}

function createDeps(overrides: {
  run?: unknown;
  identity?: Record<string, unknown> | null;
  identities?: Array<Record<string, unknown>>;
  isSpaceMember?: boolean;
  messages?: unknown[];
  outboundRows?: unknown[];
  existingOutbox?: unknown;
  sendError?: Error;
  connectionStatus?: string | null;
}) {
  const rows = [...(overrides.outboundRows ?? [])] as Array<Record<string, unknown>>;
  const { messaging, sendToThread, openDirectThread } = createFakeSurface(overrides.sendError);
  // Stateful identity row so a cached dmThreadId is visible to later reads.
  const identityRow =
    overrides.identity === null ? null : { ...identity, ...(overrides.identity ?? {}) };
  const identityRows = overrides.identities ?? (identityRow ? [identityRow] : []);
  const prisma = {
    run: {
      findUnique: vi.fn(async (): Promise<unknown> => overrides.run ?? messagingRun),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    spaceMember: {
      findUnique: vi.fn(async () => (overrides.isSpaceMember === false ? null : { id: "sm-1" })),
    },
    message: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(
        async () =>
          overrides.messages ?? [
            { id: "m-1", blocks: [{ kind: "text", text: "Hello from your bot" }] },
          ],
      ),
    },
    messagingIdentity: {
      findUnique: vi.fn(async () => identityRow),
      findMany: vi.fn(async () => identityRows),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (identityRow && typeof data.dmThreadId === "string") {
          identityRow.dmThreadId = data.dmThreadId;
        }
        return identityRow;
      }),
    },
    agentConnection: {
      findUnique: vi.fn(async () =>
        overrides.connectionStatus === null
          ? null
          : overrides.connectionStatus
            ? { status: overrides.connectionStatus }
            : { status: "pending" },
      ),
    },
    $queryRaw: vi.fn(async () =>
      overrides.connectionStatus === null
        ? []
        : [{ status: overrides.connectionStatus ?? "pending" }],
    ),
    messagingOutbound: messagingOutboxFixture(rows, overrides.existingOutbox),
  };
  (prisma as { $transaction?: unknown }).$transaction = vi.fn(
    async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  );
  return {
    prisma: prisma as unknown as PrismaClient & typeof prisma,
    messaging,
    events: {
      sendUserMessage: vi.fn(),
      notify: vi.fn(async () => undefined),
    } as unknown as MessagingDeliveryDeps["events"],
    jobs: { enqueue: vi.fn(async () => undefined) },
    sendToThread,
    openDirectThread,
    rows,
  };
}

describe("messaging mirror settlement", () => {
  it.each(["slack~installed", "slack", "deleted origin"])(
    "keeps delegated replies in their authorized route from %s",
    async (provider) => {
      const deps = createDeps({
        run: { ...messagingRun, trigger: "bot_message", parentRunId: "delegate-1" },
      });
      deps.prisma.run.findUnique
        .mockImplementationOnce(async () => ({
          ...messagingRun,
          trigger: "bot_message",
          parentRunId: "delegate-1",
        }))
        .mockImplementationOnce(async () => ({
          id: "delegate-1",
          spaceId: "ws-1",
          userId: "user-1",
          origin: "bot_peer",
          trigger: "bot_message",
          parentRunId: "origin-1",
          peerRequestRunId: null,
          sourceMessage: null,
          thread: null,
        }))
        .mockImplementationOnce(async () =>
          provider === "deleted origin"
            ? null
            : {
                id: "origin-1",
                spaceId: "ws-1",
                userId: "user-1",
                origin: "human",
                trigger: "messaging",
                parentRunId: null,
                peerRequestRunId: null,
                sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
                thread: { externalConversation: { provider } },
              },
        );
      await mirrorMessagingOutbound(deps, "run-1");
      if (provider === "slack")
        expect(deps.rows).toEqual([expect.objectContaining({ body: "Hello from your bot" })]);
      else expect(deps.rows).toEqual([]);
      expect(deps.prisma.run.findUnique).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["routine", "user", "holding", "work_pool", "webhook", "follow_up"])(
    "does not mirror delegated bot_message replies originated by %s runs to personal DM",
    async (rootTrigger) => {
      const deps = createDeps({});
      deps.prisma.run.findUnique
        .mockImplementationOnce(async () => ({
          ...messagingRun,
          trigger: "bot_message",
          parentRunId: "delegate-1",
        }))
        .mockImplementationOnce(async () => ({
          id: "delegate-1",
          spaceId: "ws-1",
          userId: "user-1",
          origin: "bot_peer",
          trigger: "bot_message",
          parentRunId: "origin-1",
          peerRequestRunId: null,
          sourceMessage: null,
          thread: null,
        }))
        .mockImplementationOnce(async () => ({
          id: "origin-1",
          spaceId: "ws-1",
          userId: "user-1",
          origin: "human",
          trigger: rootTrigger,
          parentRunId: null,
          peerRequestRunId: null,
          sourceMessage: { blocks: [{ kind: "text", text: "run soak" }] },
          thread: null,
        }));
      await mirrorMessagingOutbound(deps, "run-1");
      expect(deps.rows).toEqual([]);
    },
  );

  it.each([
    { trigger: "follow_up", origin: "group_handoff" },
    { trigger: "spawn", origin: "child_prompt" },
    { trigger: "work_pool", origin: "work_pool" },
    { trigger: "bot_message", origin: "external_agent" },
  ])(
    "does not traverse intermediate $trigger/$origin ancestors back to a DM messaging root",
    async ({ trigger, origin }) => {
      const deps = createDeps({});
      deps.prisma.run.findUnique
        .mockImplementationOnce(async () => ({
          ...messagingRun,
          trigger: "bot_message",
          origin: "peer_return",
          parentRunId: "mid-1",
        }))
        .mockImplementationOnce(async () => ({
          id: "mid-1",
          spaceId: "ws-1",
          userId: "user-1",
          origin,
          trigger,
          parentRunId: "dm-origin",
          peerRequestRunId: null,
          sourceMessage: null,
          thread: null,
        }))
        .mockImplementationOnce(async () => ({
          id: "dm-origin",
          spaceId: "ws-1",
          userId: "user-1",
          origin: "human",
          trigger: "messaging",
          parentRunId: null,
          peerRequestRunId: null,
          sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
          thread: null,
        }));
      await mirrorMessagingOutbound(deps, "run-1");
      expect(deps.rows).toEqual([]);
    },
  );

  it("does not mirror delegated replies from group channel_message, null root sourceMessage, orphan, cross-space/user, external_agent, or cycles", async () => {
    const groupDeps = createDeps({});
    groupDeps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "group-origin",
      }))
      .mockImplementationOnce(async () => ({
        id: "group-origin",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: {
          blocks: [{ kind: "channel_message", channelId: "ch-1", text: "team update" }],
        },
        thread: null,
      }));
    await mirrorMessagingOutbound(groupDeps, "run-1");
    expect(groupDeps.rows).toEqual([]);

    const clearedRootDeps = createDeps({});
    clearedRootDeps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "cleared-origin",
      }))
      .mockImplementationOnce(async () => ({
        id: "cleared-origin",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: null,
        thread: null,
      }));
    await mirrorMessagingOutbound(clearedRootDeps, "run-1");
    expect(clearedRootDeps.rows).toEqual([]);

    const orphanDeps = createDeps({
      run: { ...messagingRun, trigger: "bot_message", parentRunId: null, peerRequestRunId: null },
    });
    await mirrorMessagingOutbound(orphanDeps, "run-1");
    expect(orphanDeps.rows).toEqual([]);

    const crossSpaceDeps = createDeps({});
    crossSpaceDeps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "other-space-origin",
      }))
      .mockImplementationOnce(async () => ({
        id: "other-space-origin",
        spaceId: "ws-other",
        userId: "user-1",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
        thread: null,
      }));
    await mirrorMessagingOutbound(crossSpaceDeps, "run-1");
    expect(crossSpaceDeps.rows).toEqual([]);

    const crossUserDeps = createDeps({});
    crossUserDeps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "other-user-origin",
      }))
      .mockImplementationOnce(async () => ({
        id: "other-user-origin",
        spaceId: "ws-1",
        userId: "user-other",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
        thread: null,
      }));
    await mirrorMessagingOutbound(crossUserDeps, "run-1");
    expect(crossUserDeps.rows).toEqual([]);

    const externalAgentDeps = createDeps({
      run: {
        ...messagingRun,
        trigger: "bot_message",
        origin: "external_agent",
        parentRunId: "origin-1",
      },
    });
    await mirrorMessagingOutbound(externalAgentDeps, "run-1");
    expect(externalAgentDeps.rows).toEqual([]);

    const cycleDeps = createDeps({});
    cycleDeps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "node-a",
      }))
      .mockImplementationOnce(async () => ({
        id: "node-a",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "bot_peer",
        trigger: "bot_message",
        parentRunId: "node-b",
        peerRequestRunId: null,
        sourceMessage: null,
        thread: null,
      }))
      .mockImplementationOnce(async () => ({
        id: "node-b",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "bot_peer",
        trigger: "bot_message",
        parentRunId: "node-a",
        peerRequestRunId: null,
        sourceMessage: null,
        thread: null,
      }));
    await mirrorMessagingOutbound(cycleDeps, "run-1");
    expect(cycleDeps.rows).toEqual([]);
  });

  it("follows peerRequestRunId across deferred cloud_agent wakes back to a DM messaging root", async () => {
    const deps = createDeps({});
    deps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        id: "chief-return",
        trigger: "bot_message",
        origin: "peer_return",
        parentRunId: "coder-t3-wake",
        peerRequestRunId: "coder-request",
      }))
      .mockImplementationOnce(async () => ({
        id: "coder-t3-wake",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "human",
        trigger: "cloud_agent",
        parentRunId: null,
        peerRequestRunId: "coder-request",
        sourceMessage: null,
        thread: null,
      }))
      .mockImplementationOnce(async () => ({
        id: "coder-request",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "bot_peer",
        trigger: "bot_message",
        parentRunId: "dm-origin",
        peerRequestRunId: null,
        sourceMessage: null,
        thread: null,
      }))
      .mockImplementationOnce(async () => ({
        id: "dm-origin",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: { blocks: [{ kind: "text", text: "deploy this" }] },
        thread: null,
      }));
    await mirrorMessagingOutbound(deps, "chief-return");
    expect(deps.rows).toEqual([expect.objectContaining({ body: "Hello from your bot" })]);
  });
  it.each(["queued", "leased", "running", "waiting_input", "waiting_takeover"])(
    "mirrors %s progress without acknowledging a terminal response",
    async (status) => {
      const deps = createDeps({ run: { ...messagingRun, status } });
      await mirrorMessagingOutbound(deps, "run-1");
      expect(deps.rows).toEqual([
        expect.objectContaining({ idempotencyKey: "msg:m-1", body: "Hello from your bot" }),
      ]);
      expect(deps.prisma.run.updateMany).not.toHaveBeenCalled();
      expect(deps.sendToThread).not.toHaveBeenCalled();
    },
  );

  it.each(["completed", "failed"])("acknowledges an empty %s snapshot", async (status) => {
    const deps = createDeps({ run: { ...messagingRun, status }, messages: [] });
    await mirrorMessagingOutbound(deps, "run-1");
    expect(deps.rows).toEqual([]);
    expect(deps.prisma.run.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "run-1", trigger: "messaging" },
      data: { messagingMirroredAt: expect.any(Date) },
    });
    expect(deps.sendToThread).not.toHaveBeenCalled();
  });

  it("uses the pre-mirror status even when the Run settles during the message query", async () => {
    const run = { ...messagingRun, status: "running" };
    const deps = createDeps({ run });
    deps.prisma.message.findMany.mockImplementationOnce(async () => {
      run.status = "completed";
      return [{ id: "m-1", blocks: [{ kind: "text", text: "Earlier progress" }] }];
    });
    await mirrorMessagingOutbound(deps, "run-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({ idempotencyKey: "msg:m-1", body: "Earlier progress" }),
    ]);
    expect(deps.prisma.run.findUnique).toHaveBeenCalledTimes(1);
    expect(deps.prisma.run.updateMany).not.toHaveBeenCalled();
    deps.prisma.message.findMany.mockResolvedValueOnce([
      { id: "m-1", blocks: [{ kind: "text", text: "Earlier progress" }] },
      { id: "m-2", blocks: [{ kind: "text", text: "Final response" }] },
    ]);
    await mirrorMessagingOutbound(deps, "run-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({ idempotencyKey: "msg:m-1", body: "Earlier progress" }),
      expect.objectContaining({ idempotencyKey: "msg:m-2", body: "Final response" }),
    ]);
    expect(deps.prisma.run.updateMany).toHaveBeenCalledTimes(1);
    expect(deps.sendToThread).not.toHaveBeenCalled();
  });
});

describe("deliverMessagingOutbound", () => {
  it("mirrors a messaging DM run's bot text to the identity's conversation", async () => {
    const deps = createDeps({});
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "sendblue:dm-1", body: "Hello from your bot" }),
      context,
    );
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "msg:m-1",
        kind: "dm",
        identityId: "mi-1",
        status: "sent",
        providerHandle: "handle-out-1",
        sourceMessageId: "m-1",
      }),
    ]);
    expect(deps.prisma.messagingIdentity.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { outboundSinceInbound: { increment: 1 } } }),
    );
    expect(deps.prisma.run.updateMany).toHaveBeenCalledWith({
      where: { id: "run-1", trigger: "messaging" },
      data: { messagingMirroredAt: expect.any(Date) },
    });
  });

  it("resolves the DM thread once and caches it when the identity has none", async () => {
    const deps = createDeps({
      identity: { dmThreadId: null },
      messages: [
        { id: "m-1", blocks: [{ kind: "text", text: "first" }] },
        { id: "m-2", blocks: [{ kind: "text", text: "second" }] },
      ],
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.openDirectThread).toHaveBeenCalledTimes(1);
    expect(deps.openDirectThread).toHaveBeenCalledWith("sendblue", "+15551234567", context);
    expect(deps.prisma.messagingIdentity.update).toHaveBeenCalledWith({
      where: { id: "mi-1" },
      data: { dmThreadId: "sendblue:opened:+15551234567" },
    });
    expect(deps.sendToThread).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ threadId: "sendblue:opened:+15551234567", body: "first" }),
      context,
    );
    expect(deps.sendToThread).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ threadId: "sendblue:opened:+15551234567", body: "second" }),
      context,
    );
  });

  it("does not mirror a message that already has an outbox row", async () => {
    const deps = createDeps({
      existingOutbox: { id: "out-1", idempotencyKey: "msg:m-1", status: "sent" },
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.rows).toHaveLength(0);
    expect(deps.sendToThread).not.toHaveBeenCalled();
  });

  it("ignores in-app runs and runs without a messaging identity", async () => {
    const notMessaging = createDeps({ run: { ...messagingRun, trigger: "user" } });
    await deliverMessagingOutbound(notMessaging, { runId: "run-1" }, context);
    expect(notMessaging.sendToThread).not.toHaveBeenCalled();

    const noIdentity = createDeps({ identity: null });
    await deliverMessagingOutbound(noIdentity, { runId: "run-1" }, context);
    expect(noIdentity.sendToThread).not.toHaveBeenCalled();
  });

  it("mirrors delegated bot_message replies to the linked DM", async () => {
    const deps = createDeps({});
    deps.prisma.run.findUnique
      .mockImplementationOnce(async () => ({
        ...messagingRun,
        trigger: "bot_message",
        parentRunId: "origin-1",
      }))
      .mockImplementationOnce(async () => ({
        id: "origin-1",
        spaceId: "ws-1",
        userId: "user-1",
        origin: "human",
        trigger: "messaging",
        parentRunId: null,
        peerRequestRunId: null,
        sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
        thread: null,
      }));
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "sendblue:dm-1", body: "Hello from your bot" }),
      context,
    );
  });

  it.each(["messaging", "bot_message"])(
    "projects Page-only and mixed %s replies without private IDs or repeated titles",
    async (trigger) => {
      const deps = createDeps({
        run: {
          ...messagingRun,
          trigger,
          ...(trigger === "bot_message" ? { parentRunId: "origin-1" } : {}),
        },
        messages: [
          { id: "m-page", blocks: [{ kind: "page", pageId: "private-one", title: "Report" }] },
          { id: "m-dupe", blocks: [{ kind: "page", pageId: "private-two", title: "Report" }] },
          { id: "m-linked", blocks: [{ kind: "page", pageId: "private-three", title: "Plan" }] },
          {
            id: "m-text",
            blocks: [
              {
                kind: "text",
                text: "Read [Plan](page:private-three). `page:secret-code` and private-one stay private.",
              },
              { kind: "page", pageId: "private-four", title: "Notes" },
              { kind: "bot_message_sent", text: "Private peer chatter" },
            ],
          },
        ],
      });
      if (trigger === "bot_message") {
        deps.prisma.run.findUnique
          .mockImplementationOnce(async () => ({
            ...messagingRun,
            trigger,
            parentRunId: "origin-1",
          }))
          .mockImplementationOnce(async () => ({
            id: "origin-1",
            spaceId: "ws-1",
            userId: "user-1",
            origin: "human",
            trigger: "messaging",
            parentRunId: null,
            peerRequestRunId: null,
            sourceMessage: { blocks: [{ kind: "text", text: "hi" }] },
            thread: null,
          }));
      }
      await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
      expect(deps.rows.map(({ body }) => body)).toEqual([
        "Report",
        "Read Plan. `private page` and private page stay private.\nNotes",
      ]);
      expect(deps.sendToThread).toHaveBeenCalledTimes(2);
    },
  );

  it("holds sendblue DM sends at the consecutive-outbound cap", async () => {
    const deps = createDeps({
      identity: {
        provider: "sendblue",
        outboundSinceInbound: MESSAGING_DM_OUTBOUND_CAP,
      },
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.rows).toEqual([expect.objectContaining({ kind: "dm", status: "pending" })]);
  });

  it("does not apply the sendblue outbound cap to other providers", async () => {
    const deps = createDeps({
      identity: {
        provider: "slack",
        dmThreadId: "slack:dm-1",
        address: "U123",
        outboundSinceInbound: MESSAGING_DM_OUTBOUND_CAP,
      },
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendToThread).toHaveBeenCalled();
    expect(deps.rows).toEqual([
      expect.objectContaining({ kind: "dm", status: "sent", providerHandle: "handle-out-1" }),
    ]);
  });

  it("returns a transient send failure to pending and schedules a delayed retry", async () => {
    const deps = createDeps({
      sendError: new MessagingSendError("retryable", "rate_limited", 3_000),
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.rows).toEqual([
      expect.objectContaining({
        kind: "dm",
        status: "pending",
        attempts: 1,
        nextAttemptAt: expect.any(Date),
      }),
    ]);
    expect(deps.rows[0]!.providerHandle ?? null).toBeNull();
    expect(deps.jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "messaging.deliver", availableAt: expect.any(Date) }),
    );
  });

  it("skips pending rows whose nextAttemptAt is still in the future", async () => {
    const deps = createDeps({
      run: null,
      outboundRows: [
        {
          id: "out-wait",
          idempotencyKey: "invite:ch-1:mi-1",
          kind: "dm",
          identityId: "mi-1",
          body: "backoff hold",
          status: "pending",
          attempts: 1,
          nextAttemptAt: new Date(Date.now() + 60_000),
          providerHandle: null,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "pending", attempts: 1 }));
  });

  it("drains leftover pending rows without a run id", async () => {
    const deps = createDeps({
      run: null,
      outboundRows: [
        {
          id: "out-9",
          idempotencyKey: "invite:ch-1:mi-1",
          kind: "dm",
          identityId: "mi-1",
          body: "pending earlier",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "sendblue:dm-1", body: "pending earlier" }),
      context,
    );
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "sent" }));
  });

  it("claims a row before sending so concurrent drains cannot double-send", async () => {
    const deps = createDeps({});
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    const calls = deps.prisma.messagingOutbound.updateMany.mock.calls;
    const claimIndex = calls.findIndex(([args]) => args.data.deliveryState === "sending");
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(
      deps.prisma.messagingOutbound.updateMany.mock.invocationCallOrder[claimIndex]!,
    ).toBeLessThan(deps.sendToThread.mock.invocationCallOrder[0]!);
  });

  it("skips the send when another drain won the claim", async () => {
    const deps = createDeps({});
    deps.prisma.messagingOutbound.updateMany = vi.fn(async () => ({
      count: 0,
    })) as unknown as typeof deps.prisma.messagingOutbound.updateMany;
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
  });

  it("fails malformed rows instead of re-scanning them forever", async () => {
    const deps = createDeps({
      run: null,
      outboundRows: [
        {
          id: "out-bad",
          idempotencyKey: "broken:1",
          kind: "dm",
          identityId: null,
          body: "nowhere to go",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "failed" }));
  });

  it("does not send a connect invite after the connection was revoked", async () => {
    const deps = createDeps({
      run: null,
      connectionStatus: "revoked",
      outboundRows: [
        {
          id: "out-connect",
          idempotencyKey: "connect:bot-1:bot-9",
          kind: "dm",
          identityId: "mi-1",
          body: "wants to connect. Reply YES to allow, NO to decline.",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "failed" }));
    expect(deps.prisma.$queryRaw).toHaveBeenCalled();
  });

  it("does not send a connect invite when revoke already deleted the claim", async () => {
    const deps = createDeps({
      run: null,
      connectionStatus: "pending",
      outboundRows: [
        {
          id: "out-connect",
          idempotencyKey: "connect:bot-1:bot-9",
          kind: "dm",
          identityId: "mi-1",
          body: "wants to connect. Reply YES to allow, NO to decline.",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    // After claim, revoke deletes the row before the locked gate runs.
    const findFirst = deps.prisma.messagingOutbound.findFirst;
    deps.prisma.messagingOutbound.findFirst = vi.fn(async (args) =>
      args?.where?.deliveryState === "sending" ? null : findFirst(args),
    ) as never;
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
  });

  it("still sends a connect invite while the connection is pending", async () => {
    const deps = createDeps({
      run: null,
      connectionStatus: "pending",
      outboundRows: [
        {
          id: "out-connect",
          idempotencyKey: "connect:bot-1:bot-9",
          kind: "dm",
          identityId: "mi-1",
          body: "wants to connect. Reply YES to allow, NO to decline.",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).toHaveBeenCalledWith(
      {
        threadId: "sendblue:dm-1",
        body: "wants to connect. Reply YES to allow, NO to decline.",
      },
      context,
    );
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "sent" }));
    expect(deps.prisma.messagingIdentity.update).toHaveBeenCalledWith({
      where: { id: "mi-1" },
      data: { outboundSinceInbound: { increment: 1 } },
    });
  });

  it("does not re-queue a connect invite when the provider send fails", async () => {
    const deps = createDeps({
      run: null,
      connectionStatus: "pending",
      sendError: new Error("provider down"),
      outboundRows: [
        {
          id: "out-connect",
          idempotencyKey: "connect:bot-1:bot-9",
          kind: "dm",
          identityId: "mi-1",
          body: "wants to connect",
          status: "pending",
          providerHandle: null,
          attempts: 0,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    // At-most-once: keep the claim rather than risk a duplicate YES/NO.
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "sent" }));
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
    expect(deps.prisma.messagingIdentity.update).not.toHaveBeenCalled();
  });

  it("does not re-queue a connect invite after a delivery transaction timeout", async () => {
    const deps = createDeps({
      run: null,
      connectionStatus: "pending",
      outboundRows: [
        {
          id: "out-connect",
          idempotencyKey: "connect:bot-1:bot-9",
          kind: "dm",
          identityId: "mi-1",
          body: "wants to connect",
          status: "pending",
          providerHandle: null,
        },
      ],
    });
    (deps.prisma as unknown as { $transaction: unknown }).$transaction = vi.fn(async () => {
      throw new Error("Transaction API error: Transaction already closed");
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.rows[0]).toEqual(expect.objectContaining({ status: "sent" }));
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("applyMessagingOutboundStatus", () => {
  it("keeps delivery monotonic and only applies a receipt for the matching provider", async () => {
    const deps = createDeps({
      outboundRows: [
        {
          id: "blue",
          provider: "sendblue",
          providerHandle: "h",
          status: "sent",
          deliveryState: "accepted",
        },
        {
          id: "wa",
          provider: "whatsapp",
          providerHandle: "h",
          status: "sent",
          deliveryState: "accepted",
        },
      ],
    });
    const event = { type: "status" as const, provider: "sendblue", handle: "h" };
    await applyMessagingOutboundStatus(deps.prisma, { ...event, status: "DELIVERED" });
    await applyMessagingOutboundStatus(deps.prisma, { ...event, status: "ERROR" });
    await applyMessagingOutboundStatus(deps.prisma, { ...event, status: "SENT" });
    expect(deps.rows).toMatchObject([
      { id: "blue", deliveryState: "delivered", deliveredAt: expect.any(Date) },
      { id: "wa", deliveryState: "accepted" },
    ]);
    await applyMessagingOutboundStatus(deps.prisma, {
      ...event,
      provider: "whatsapp",
      status: "FAILED",
      reason: "reply_window_closed",
    });
    expect(deps.rows[1]).toMatchObject({
      deliveryState: "failed",
      lastErrorClass: "reply_window_closed",
    });
  });
});

function createChannelDeps(
  overrides: {
    text?: string;
    sourceHop?: number;
    transport?: string;
    peerBotName?: string | null;
    peerInSpace?: boolean;
    messages?: unknown[];
  } = {},
) {
  const text = overrides.text ?? "found it";
  const channelRun = {
    id: "run-1",
    botId: "bot-1",
    trigger: "messaging",
    status: "completed",
    sourceMessage: {
      blocks: [
        {
          kind: "channel_message",
          provider: "sendblue",
          ...(overrides.transport ? { transport: overrides.transport } : {}),
          channelId: "ch-1",
          fromAddress: "+15551111111",
          fromLabel: "Alice",
          text: "group hi",
          hop: overrides.sourceHop ?? 0,
        },
      ],
    },
  };
  const posterIdentity = {
    id: "mi-1",
    provider: "sendblue",
    address: "+15551111111",
    dmThreadId: "sendblue:dm-1",
    userId: "user-1",
    spaceId: "ws-1",
    botId: "bot-1",
    outboundSinceInbound: 0,
  };
  const peerIdentity = {
    id: "mi-2",
    provider: "sendblue",
    address: "+15553333333",
    dmThreadId: "sendblue:dm-2",
    userId: "user-2",
    spaceId: "ws-2",
    botId: "bot-2",
    outboundSinceInbound: 0,
  };
  const rows: Array<Record<string, unknown>> = [];
  const contextMessages: Array<Record<string, unknown>> = [];
  const { messaging, sendToThread } = createFakeSurface();
  const sendUserMessage = vi.fn(async () => ({ messageId: "msg-wake", runId: "run-wake", seq: 4 }));
  const notify = vi.fn(async () => undefined);
  const enqueue = vi.fn(async () => undefined);
  const peerBotName = overrides.peerBotName === undefined ? "Helper" : overrides.peerBotName;
  const txMock = {
    thread: { update: vi.fn(async () => ({ nextMessageSeq: 5, nextEventSeq: 10 })) },
    message: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const message = { id: `ctx-${contextMessages.length + 1}`, seq: 4, ...data };
        contextMessages.push(message);
        return message;
      }),
    },
    run: { findUnique: vi.fn(async () => null) },
    event: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "evt-1",
        ...data,
      })),
    },
  };
  const prisma = {
    run: {
      findUnique: vi.fn(async () => channelRun),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    message: {
      findMany: vi.fn(
        async () => overrides.messages ?? [{ id: "m-1", blocks: [{ kind: "text", text }] }],
      ),
      findUnique: vi.fn(async () => null),
    },
    messagingIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { botId?: string; id?: string } }) => {
        if (where.botId === "bot-1" || where.id === "mi-1") return posterIdentity;
        if (where.botId === "bot-2" || where.id === "mi-2") return peerIdentity;
        return null;
      }),
      update: vi.fn(async () => posterIdentity),
    },
    messagingChannel: {
      findUnique: vi.fn(async () => ({
        id: "ch-1",
        provider: "sendblue",
        threadId: "sendblue:grp-1",
        name: "Family",
        introPostedAt: null,
      })),
    },
    messagingChannelMember: {
      findMany: vi.fn(async () => [
        {
          id: "mm-2",
          channelId: "ch-1",
          address: "+15553333333",
          identityId: "mi-2",
          status: "approved",
        },
      ]),
    },
    messagingOutbound: messagingOutboxFixture(rows),
    $queryRaw: vi.fn(async () => []),
    spaceMember: {
      findUnique: vi.fn(async () => (overrides.peerInSpace === false ? null : { id: "sm-2" })),
    },
    user: { findUnique: vi.fn(async () => ({ id: "user-1", name: "Alice Owner" })) },
    bot: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "bot-1"
          ? { id: "bot-1", name: "Assistant" }
          : peerBotName
            ? { id: "bot-2", name: peerBotName }
            : null,
      ),
    },
    thread: { findFirst: vi.fn(async () => ({ id: "thread-2" })) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ ...prisma, ...txMock, message: { ...prisma.message, ...txMock.message } }),
    ),
  };
  return {
    prisma: prisma as unknown as PrismaClient & typeof prisma,
    messaging,
    events: { sendUserMessage, notify } as unknown as MessagingDeliveryDeps["events"],
    jobs: { enqueue },
    sendToThread,
    sendUserMessage,
    notify,
    enqueue,
    rows,
    contextMessages,
    txMock,
  };
}

describe("deliverMessagingOutbound channel runs", () => {
  it("projects the same safe title to the channel and peers without waking a mentioned title", async () => {
    const deps = createChannelDeps({
      messages: [
        {
          id: "m-page",
          blocks: [{ kind: "page", pageId: "private-page", title: "@Helper report" }],
        },
      ],
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.rows.map(({ body }) => body)).toEqual(["Alice's agent: @Helper report"]);
    expect(deps.contextMessages[0]?.blocks).toEqual([
      expect.objectContaining({ text: "@Helper report" }),
    ]);
    expect(deps.events.sendUserMessage).not.toHaveBeenCalled();
  });
  it("shows @names in canonical Page labels without waking peers", async () => {
    const deps = createChannelDeps({ text: "See [Report @Helper](page:private-page)." });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.rows.map(({ body }) => body)).toEqual(["Alice's agent: See Report @Helper."]);
    expect(deps.contextMessages[0]?.blocks).toEqual([
      expect.objectContaining({ text: "See Report @Helper." }),
    ]);
    expect(deps.events.sendUserMessage).not.toHaveBeenCalled();
  });
  it("keeps privately answered runs out of the group and peer fan-out on retries", async () => {
    const deps = createChannelDeps({
      messages: [
        {
          id: "ask-1",
          blocks: [{ kind: "ask", text: "Details?", status: "answered", answer: "Private detail" }],
        },
        { id: "reply-1", blocks: [{ kind: "text", text: "Reply containing private detail" }] },
      ],
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.rows).toEqual([]);
    expect(deps.sendToThread).not.toHaveBeenCalled();
    expect(deps.contextMessages).toEqual([]);
    expect(deps.sendUserMessage).not.toHaveBeenCalled();
  });

  it("can still publish a group reply alongside an unanswered ask", async () => {
    const deps = createChannelDeps({
      messages: [
        { id: "ask-1", blocks: [{ kind: "ask", text: "Details?", status: "pending" }] },
        { id: "reply-1", blocks: [{ kind: "text", text: "Public update" }] },
      ],
    });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "sendblue:grp-1", body: "Alice's agent: Public update" }),
      context,
    );
  });

  it("posts the bot reply to the group with owner attribution and fans it out to peers", async () => {
    const deps = createChannelDeps();
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "sendblue:grp-1", body: "Alice's agent: found it" }),
      context,
    );
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "msg:m-1",
        kind: "group",
        threadId: "sendblue:grp-1",
        status: "sent",
      }),
    ]);
    // peer context: appended without a run, carrying the next hop
    expect(deps.contextMessages).toEqual([
      expect.objectContaining({
        threadId: "thread-2",
        role: "user",
        clientNonce: "messaging-peer:m-1:bot-2",
        blocks: [
          {
            kind: "channel_message",
            provider: "sendblue",
            channelId: "ch-1",
            fromAddress: "+15551111111",
            fromLabel: "Alice's agent",
            text: "found it",
            hop: 1,
          },
        ],
      }),
    ]);
    expect(deps.sendUserMessage).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it("preserves source transport on peer fan-out blocks", async () => {
    const deps = createChannelDeps({ transport: "SMS" });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.contextMessages).toEqual([
      expect.objectContaining({
        clientNonce: "messaging-peer:m-1:bot-2",
        blocks: [
          expect.objectContaining({
            kind: "channel_message",
            provider: "sendblue",
            transport: "SMS",
            text: "found it",
            hop: 1,
          }),
        ],
      }),
    ]);
  });

  it("preserves source transport when waking an @-mentioned peer", async () => {
    const deps = createChannelDeps({ text: "@Helper what do you think?", transport: "RCS" });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot-2",
        blocks: [
          expect.objectContaining({
            kind: "channel_message",
            transport: "RCS",
          }),
        ],
      }),
    );
  });

  it("wakes an @-mentioned peer bot with a run", async () => {
    const deps = createChannelDeps({ text: "@Helper what do you think?" });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "ws-2",
        threadId: "thread-2",
        botId: "bot-2",
        trigger: "messaging",
        clientNonce: "messaging-peer:m-1:bot-2",
      }),
    );
    expect(deps.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: "run-wake" } }),
    );
    expect(deps.contextMessages).toHaveLength(0);
  });

  it.each([
    ["小助手", "请 @小助手，跟进", 1],
    ["Zoë", "Hi @Zoe\u0308!", 1],
    ["Helper", "@Helper-2 ping", 0],
    ["小助手", "@小助手机器人", 0],
  ] as const)("targets only the complete name %s in %s", async (peerBotName, text, count) => {
    const deps = createChannelDeps({ text, peerBotName });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.sendUserMessage).toHaveBeenCalledTimes(count);
    expect(deps.contextMessages).toHaveLength(1 - count);
  });

  it("wakes an @-mentioned peer even when the casing differs", async () => {
    const deps = createChannelDeps({ text: "@helper ping" });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-2", clientNonce: "messaging-peer:m-1:bot-2" }),
    );
  });

  it("does not wake anyone when the hop budget is exhausted", async () => {
    const deps = createChannelDeps({ text: "@Helper again?", sourceHop: 6 });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendUserMessage).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    // still delivered as context, with the clamped hop recorded
    expect(deps.contextMessages[0]).toEqual(
      expect.objectContaining({ clientNonce: "messaging-peer:m-1:bot-2" }),
    );
  });

  it("skips peer wake and fan-out when the peer user was removed from the Space", async () => {
    const deps = createChannelDeps({ text: "@Helper ping", peerInSpace: false });
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);

    expect(deps.sendUserMessage).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(deps.contextMessages).toHaveLength(0);
  });
});

describe("deliverMessagingOutbound transient failure retry", () => {
  it("marks the row failed only once the attempt budget is exhausted", async () => {
    const deps = createDeps({
      run: null,
      sendError: new MessagingSendError("retryable", "rate_limited", 3_000),
      outboundRows: [
        {
          id: "out-9",
          idempotencyKey: "msg:m-9",
          kind: "dm",
          identityId: "mi-1",
          body: "fourth failure",
          status: "pending",
          providerHandle: null,
          attempts: MESSAGING_OUTBOUND_MAX_ATTEMPTS - 1,
        },
      ],
    });
    await deliverMessagingOutbound(deps, {}, context);

    expect(deps.rows).toEqual([
      expect.objectContaining({ status: "failed", attempts: MESSAGING_OUTBOUND_MAX_ATTEMPTS }),
    ]);
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("deliverMessagingOutbound retry enqueue failure", () => {
  it("propagates the enqueue failure so the job queue retries the drain", async () => {
    const deps = createDeps({});
    deps.sendToThread.mockRejectedValueOnce(
      new MessagingSendError("retryable", "rate_limited", 3_000),
    );
    deps.jobs.enqueue.mockRejectedValueOnce(new Error("queue down"));

    // A swallowed enqueue failure would strand the row in pending forever:
    // no job reconciler reclaims messaging_outbound rows.
    await expect(deliverMessagingOutbound(deps, { runId: "run-1" }, context)).rejects.toThrow(
      "queue down",
    );
    expect(deps.rows).toEqual([
      expect.objectContaining({
        kind: "dm",
        status: "pending",
        attempts: 1,
        nextAttemptAt: expect.any(Date),
      }),
    ]);

    // The delayed messaging.deliver job fires at nextAttemptAt: make the row due.
    deps.rows[0]!.nextAttemptAt = new Date(Date.now() - 1);
    await deliverMessagingOutbound(deps, { runId: "run-1" }, context);
    expect(deps.sendToThread).toHaveBeenCalledTimes(2);
    expect(deps.rows).toEqual([
      expect.objectContaining({ kind: "dm", status: "sent", providerHandle: "handle-out-1" }),
    ]);
  });
});

describe("mirrorMessagingOutbound waiting_input notices", () => {
  it("mirrors concise DM notices for pending ask and mcp_approval cards without leaking details", async () => {
    const deps = createDeps({
      run: {
        ...messagingRun,
        status: "waiting_input",
      },
      messages: [
        {
          id: "m-ask-1",
          blocks: [
            {
              kind: "ask",
              status: "pending",
              text: "Review before web_fetch",
              site: "dotfizz.design",
              detail: "url: https://dotfizz.design/?token=secret",
            },
          ],
        },
        {
          id: "m-ask-secret",
          blocks: [
            {
              kind: "ask",
              status: "pending",
              reviewMode: "screen",
              text: "Review before secret_request",
              site: "secret.internal",
              detail: "credential: prod_api_key body: sensitive",
            },
          ],
        },
        {
          id: "m-ask-mcp",
          blocks: [
            {
              kind: "mcp_approval",
              status: "pending",
              name: "DeepWiki",
            },
          ],
        },
      ],
    });

    await mirrorMessagingOutbound(deps, "run-1");
    // Re-running mirror is idempotent via ask:<messageId>.
    await mirrorMessagingOutbound(deps, "run-1");

    expect(deps.rows).toHaveLength(3);
    expect(deps.rows[0]).toMatchObject({
      kind: "dm",
      idempotencyKey: "ask:m-ask-1",
      body: expect.stringContaining("Review before web_fetch (dotfizz.design)"),
    });
    expect(String(deps.rows[0]!.body)).not.toContain("token=secret");
    expect(deps.rows[0]!.body).toContain("CANCEL");
    expect(deps.rows[1]).toMatchObject({
      kind: "dm",
      idempotencyKey: "ask:m-ask-secret",
      body: expect.stringContaining("Review before secret_request"),
    });
    expect(String(deps.rows[1]!.body)).not.toContain("prod_api_key");
    expect(String(deps.rows[1]!.body)).not.toContain("secret.internal");
    expect(deps.rows[2]).toMatchObject({
      kind: "dm",
      idempotencyKey: "ask:m-ask-mcp",
      body: expect.stringContaining("DeepWiki"),
    });
  });

  it("mirrors pending mcp_approval notices on completed messaging runs and ignores answered asks", async () => {
    const deps = createDeps({
      run: { ...messagingRun, status: "completed" },
      messages: [
        {
          id: "m-answered",
          blocks: [{ kind: "ask", status: "answered", text: "Old prompt" }],
        },
        {
          id: "m-mcp-complete",
          blocks: [{ kind: "mcp_approval", name: "Linear" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-1");
    expect(deps.rows).toHaveLength(1);
    expect(deps.rows[0]).toMatchObject({
      kind: "dm",
      idempotencyKey: "ask:m-mcp-complete",
      body: expect.stringContaining("approve Linear MCP access"),
    });
    expect(String(deps.rows[0]!.body)).not.toContain("CANCEL");
  });

  it("formats ordinary DM ask_user questions and numbered choices as directly replyable while keeping grouped and group-channel asks in-app only", async () => {
    const deps = createDeps({
      run: { ...messagingRun, status: "waiting_input" },
      messages: [
        {
          id: "m-free",
          blocks: [
            {
              kind: "ask",
              status: "pending",
              text: "What repo branch should I target?",
              detail: "internal detail must never leak",
            },
          ],
        },
        {
          id: "m-choice",
          blocks: [
            {
              kind: "ask",
              status: "pending",
              text: "Pick a rollout mode",
              actions: [
                { id: "choice-1", label: "Canary\n10%" },
                { id: "choice-2", label: "Full rollout" },
              ],
            },
          ],
        },
        {
          id: "m-batch",
          blocks: [
            {
              kind: "ask",
              status: "pending",
              text: "Question 1",
              actions: [
                { id: "ask-batch-1-choice-1", label: "A" },
                { id: "ask-batch-1-choice-2", label: "B" },
              ],
            },
            {
              kind: "ask",
              status: "pending",
              text: "Question 2",
              actions: [
                { id: "ask-batch-2-choice-1", label: "C" },
                { id: "ask-batch-2-choice-2", label: "D" },
              ],
            },
          ],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-1");
    expect(deps.rows).toHaveLength(3);
    expect(String(deps.rows[0]!.body)).toContain("Reply directly here to answer");
    expect(String(deps.rows[0]!.body)).not.toContain("internal detail");
    expect(String(deps.rows[1]!.body)).toContain("1. Canary 10%");
    expect(String(deps.rows[1]!.body)).toContain("2. Full rollout");
    expect(String(deps.rows[1]!.body)).toContain("Reply with an option number");
    expect(String(deps.rows[2]!.body)).toContain("Open CogineBot to review");

    const groupDeps = createDeps({
      run: {
        ...messagingRun,
        status: "waiting_input",
        sourceMessage: {
          blocks: [
            {
              kind: "channel_message",
              channelId: "ch-1",
              provider: "sendblue",
              groupThreadId: "sendblue:group-1",
              sender: "+1555",
              text: "@bot help",
            },
          ],
        },
      },
      messages: [
        {
          id: "m-group-ask",
          blocks: [{ kind: "ask", status: "pending", text: "Which environment?" }],
        },
      ],
    });
    (groupDeps.prisma as unknown as Record<string, unknown>).messagingChannel = {
      findUnique: vi.fn(async () => null),
    };
    await mirrorMessagingOutbound(groupDeps, "run-1");
    const dmNotice = groupDeps.rows.find((row) => row.idempotencyKey === "ask:m-group-ask");
    expect(String(dmNotice?.body)).toContain("Open CogineBot to review");
    expect(String(dmNotice?.body)).not.toContain("Reply directly here");
  });
});

describe("routine messaging delivery", () => {
  const larkIdentity = {
    id: "mi-lark",
    provider: "lark",
    address: "ou_owner",
    dmThreadId: "lark:oc_dm",
    userId: "user-1",
    spaceId: "ws-personal",
    botId: "bot-chief",
    outboundSinceInbound: 0,
    lastInboundAt: new Date("2026-12-28T01:00:00Z"),
    createdAt: new Date("2026-12-20T00:00:00Z"),
  };

  function routineRun(overrides: Record<string, unknown> = {}) {
    return {
      id: "run-routine-1",
      spaceId: "ws-markets",
      userId: "user-1",
      botId: "bot-markets",
      routineId: "rt-1",
      trigger: "routine",
      status: "completed",
      sourceMessage: null,
      thread: null,
      bot: { name: "全球市场研究哨", archivedAt: null },
      routine: {
        id: "rt-1",
        spaceId: "ws-markets",
        botId: "bot-markets",
        userId: "user-1",
        deliverToMessaging: true,
        groupScoped: false,
      },
      ...overrides,
    };
  }

  it("mirrors opted-in cross-Space routine replies to the owner's linked Feishu DM with bot prefix", async () => {
    const deps = createDeps({
      run: routineRun(),
      identities: [larkIdentity],
      messages: [
        {
          id: "m-brief",
          blocks: [{ kind: "text", text: "## 盘前简报\n标普 500 收涨 0.4%" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        kind: "dm",
        identityId: "mi-lark",
        threadId: "lark:oc_dm",
        provider: "lark",
        idempotencyKey: "msg:m-brief",
        body: "[全球市场研究哨]\n## 盘前简报\n标普 500 收涨 0.4%",
      }),
    ]);
    expect(deps.prisma.run.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "run-routine-1", trigger: "routine" },
      data: { messagingMirroredAt: expect.any(Date) },
    });
  });

  it("omits redundant prefix when the routine belongs to the identity's own bot", async () => {
    const deps = createDeps({
      run: routineRun({
        spaceId: "ws-personal",
        botId: "bot-chief",
        bot: { name: "Chief", archivedAt: null },
        routine: {
          id: "rt-chief",
          spaceId: "ws-personal",
          botId: "bot-chief",
          userId: "user-1",
          deliverToMessaging: true,
          groupScoped: false,
        },
      }),
      identities: [larkIdentity],
      messages: [{ id: "m-chief", blocks: [{ kind: "text", text: "All checks green." }] }],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        identityId: "mi-lark",
        body: "All checks green.",
      }),
    ]);
  });

  it("skips routine runs when deliverToMessaging is false, groupScoped is true, or owner left Space", async () => {
    const disabled = createDeps({
      run: routineRun({
        routine: {
          id: "rt-1",
          spaceId: "ws-markets",
          botId: "bot-markets",
          userId: "user-1",
          deliverToMessaging: false,
          groupScoped: false,
        },
      }),
      identities: [larkIdentity],
    });
    await mirrorMessagingOutbound(disabled, "run-routine-1");
    expect(disabled.rows).toEqual([]);
    expect(disabled.prisma.run.updateMany).not.toHaveBeenCalled();

    const groupScoped = createDeps({
      run: routineRun({
        routine: {
          id: "rt-1",
          spaceId: "ws-markets",
          botId: "bot-markets",
          userId: "user-1",
          deliverToMessaging: true,
          groupScoped: true,
        },
      }),
      identities: [larkIdentity],
    });
    await mirrorMessagingOutbound(groupScoped, "run-routine-1");
    expect(groupScoped.rows).toEqual([]);
    expect(groupScoped.prisma.run.updateMany).not.toHaveBeenCalled();

    const removedMember = createDeps({
      run: routineRun(),
      identities: [larkIdentity],
      isSpaceMember: false,
    });
    await mirrorMessagingOutbound(removedMember, "run-routine-1");
    expect(removedMember.rows).toEqual([]);
  });

  it("never mirrors confidential blocks from a routine run", async () => {
    const deps = createDeps({
      run: routineRun(),
      identities: [larkIdentity],
      messages: [
        {
          id: "m-secret",
          blocks: [{ kind: "text", text: "Private peer secret", confidential: true }],
        },
        {
          id: "m-public",
          blocks: [{ kind: "text", text: "Public summary" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "msg:m-public",
        body: "[全球市场研究哨]\nPublic summary",
      }),
    ]);
  });

  it("sends cross-bot waiting_input confirmation notices without misleading direct-reply or CANCEL instructions", async () => {
    const deps = createDeps({
      run: routineRun({ status: "waiting_input" }),
      identities: [larkIdentity],
      messages: [
        {
          id: "m-ask",
          blocks: [{ kind: "ask", status: "pending", text: "Allow web_fetch to example.com?" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "ask:m-ask",
        body: "[全球市场研究哨] Waiting for your confirmation in CogineBot: Allow web_fetch to example.com?. Open CogineBot to review.",
      }),
    ]);
    expect(deps.prisma.run.updateMany).not.toHaveBeenCalled();
  });

  it("prefers an established dmThreadId over an uninitialized identity when resolving owner DM", async () => {
    const uninitialized = {
      ...larkIdentity,
      id: "mi-empty",
      provider: "telegram",
      dmThreadId: null,
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };
    const deps = createDeps({
      run: routineRun(),
      identities: [uninitialized, larkIdentity],
      messages: [{ id: "m-1", blocks: [{ kind: "text", text: "Ping" }] }],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows[0]?.identityId).toBe("mi-lark");
  });

  it("skips a routine run already stamped with messagingMirroredAt so stale queued jobs never replay pre-opt-in history", async () => {
    const deps = createDeps({
      run: routineRun({ messagingMirroredAt: new Date("2026-12-28T02:00:00Z") }),
      identities: [larkIdentity],
      messages: [{ id: "m-old", blocks: [{ kind: "text", text: "Old report" }] }],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([]);
  });

  it("omits CANCEL instructions even for same-bot routine waiting_input notices", async () => {
    const deps = createDeps({
      run: routineRun({
        spaceId: "ws-personal",
        botId: "bot-chief",
        status: "waiting_input",
        bot: { name: "Chief", archivedAt: null },
        routine: {
          id: "rt-chief",
          spaceId: "ws-personal",
          botId: "bot-chief",
          userId: "user-1",
          deliverToMessaging: true,
          groupScoped: false,
        },
      }),
      identities: [larkIdentity],
      messages: [
        {
          id: "m-chief-ask",
          blocks: [{ kind: "ask", status: "pending", text: "Approve external fetch?" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "ask:m-chief-ask",
        body: "Waiting for your confirmation in CogineBot: Approve external fetch?. Open CogineBot to review.",
      }),
    ]);
  });

  it("carries the cross-bot label on attachment-only routine replies for file-capable providers", async () => {
    const telegramIdentity = {
      ...larkIdentity,
      id: "mi-tg",
      provider: "telegram",
      dmThreadId: "telegram:dm-1",
    };
    const deps = createDeps({
      run: routineRun(),
      identities: [telegramIdentity],
      messages: [
        {
          id: "m-img",
          blocks: [{ kind: "image", artifactId: "art-1" }],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "msg:m-img",
        artifactId: "art-1",
        status: "file_pending",
        body: "[全球市场研究哨]",
      }),
    ]);
  });

  it("skips attachment outbox rows on providers without file capability so Feishu is not spammed with failure notices", async () => {
    const deps = createDeps({
      run: routineRun(),
      identities: [larkIdentity],
      messages: [
        {
          id: "m-screenshot",
          blocks: [{ kind: "image", artifactId: "art-mofcom" }],
        },
        {
          id: "m-report",
          blocks: [
            { kind: "text", text: "## 盘面简报" },
            { kind: "file", artifactId: "art-csv" },
          ],
        },
      ],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows).toEqual([
      expect.objectContaining({
        idempotencyKey: "msg:m-report",
        body: "[全球市场研究哨]\n## 盘面简报",
      }),
    ]);
  });

  it("prefixes cross-bot attachment failure notices when a file-capable provider rejects an attachment", async () => {
    const telegramIdentity = {
      ...larkIdentity,
      id: "mi-tg",
      provider: "telegram",
      dmThreadId: "telegram:dm-1",
    };
    const deps = createDeps({
      run: routineRun(),
      identity: telegramIdentity,
      identities: [telegramIdentity],
      messages: [
        {
          id: "m-img-fail",
          blocks: [{ kind: "image", artifactId: "art-missing" }],
        },
      ],
    });
    await deliverMessagingOutbound(deps, { runId: "run-routine-1" }, context);
    const notice = deps.rows.find((row) => row.kind === "attachment_notice");
    expect(notice?.body).toBe("[全球市场研究哨] An attachment could not be sent.");
  });

  it("breaks equal-timestamp identity ties deterministically by id", async () => {
    const second = { ...larkIdentity, id: "mi-b", provider: "telegram", dmThreadId: "telegram:dm" };
    const first = { ...larkIdentity, id: "mi-a", provider: "lark", dmThreadId: "lark:oc_dm" };
    const deps = createDeps({
      run: routineRun(),
      identities: [second, first],
      messages: [{ id: "m-tie", blocks: [{ kind: "text", text: "Tie check" }] }],
    });
    await mirrorMessagingOutbound(deps, "run-routine-1");
    expect(deps.rows[0]?.identityId).toBe("mi-a");
  });
});
