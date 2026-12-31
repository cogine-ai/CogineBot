import type { MessagingInboundEvent, MessagingSurface } from "@rakazo/adapter-kit";
import type {
  MessagingInstallations,
  SlackInstallProvider,
  WorkspaceInstallation,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SlackWorkspaceMessaging } from "./slack-workspace-messaging.js";
import { TeamChatBridge } from "./team-chat-bridge.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("Slack installed workspace routing (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `swm-org-${suffix}`;
  const spaceId = `swm-space-${suffix}`;
  const userId = `swm-user-${suffix}`;

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const now = new Date();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Slack Owner",
        email: `${userId}@example.test`,
        avatarStyle: "robot",
      },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "SWM Org", slug: `swm-org-${suffix}`, createdAt: now },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Primary", isDefault: true },
    });
    await prisma.member.create({
      data: { id: `swm-m-${suffix}`, organizationId, userId, role: "owner", createdAt: now },
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: `swm-sm-${suffix}`, spaceId, organizationId, userId, role: "owner", createdAt: now },
      ],
      skipDuplicates: true,
    });
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Slack Bot", color: "#3b82f6" },
    });
    botId = bot.id;
    await prisma.thread.create({
      data: { spaceId, userId, botId },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    } finally {
      await close();
    }
  });

  function createHarness() {
    const request = new Request("https://app.example.test/events", { method: "POST" });
    const row = {
      id: `install-${suffix}`,
      revision: 1,
      spaceId,
      userId,
      botId,
      workspaceId: "TFIXTURE",
      appId: "AFIXTURE",
      installerId: "UOWNER",
      providerBotId: "UBOT",
      ciphertext: "sealed",
      acceptAfter: new Date("2026-01-01T00:00:00Z"),
    } as WorkspaceInstallation;
    const baseMessage = {
      type: "message",
      provider: "slack",
      workspaceId: row.workspaceId,
      handle: "fixture",
      from: row.installerId,
      fromLabel: "Owner",
      threadId: "slack:D1:1",
      isDirect: true,
      channelName: null,
      participants: [],
      content: "Hello",
      mediaUrl: null,
    } as const;

    let sink: (event: MessagingInboundEvent) => Promise<void>;
    let inbound: MessagingInboundEvent = { ...baseMessage, participants: [] };
    let active: WorkspaceInstallation | null = row;

    const surface = {
      onInbound: (handler: typeof sink) => {
        sink = handler;
      },
      handleWebhook: async () => {
        await sink(inbound);
        return new Response(null, { status: 200 });
      },
      sendToThread: vi.fn(),
    } as unknown as MessagingSurface;

    const verified = {
      request,
      workspaceId: row.workspaceId,
      appId: row.appId,
      eventAt: new Date("2026-01-02T00:00:00Z"),
      preciseEventTime: true,
    };

    const provider = {
      parseWebhook: vi.fn(async () => verified),
      surface: vi.fn(() => surface),
      credentialWasRejected: vi.fn(() => false),
    };

    const store = {
      activeByWorkspace: vi.fn(async () => active),
      activeById: vi.fn(async () => active),
      isCurrent: vi.fn(async () => Boolean(active)),
      credential: vi.fn(async () => "fixture-credential"),
      cleanup: vi.fn(async () => undefined),
      activeTargets: vi.fn<() => Promise<Array<{ id: string }>>>(async () => []),
      revoke: vi.fn(async () => undefined),
      revokeRejectedCredential: vi.fn(async () => undefined),
    };

    const notify = vi.fn(async () => undefined);
    const sendUserMessage = vi.fn(async () => ({ id: "msg-1", seq: 1 }));
    const enqueue = vi.fn(async () => undefined);
    const runtime = new SlackWorkspaceMessaging(
      store as unknown as MessagingInstallations,
      provider as unknown as SlackInstallProvider,
      {
        prisma,
        events: { notify, sendUserMessage },
        jobs: { enqueue },
        artifacts: {} as never,
        settleComputerTeardown: vi.fn(async () => undefined),
      } as unknown as ConstructorParameters<typeof SlackWorkspaceMessaging>[2],
    );

    return {
      request,
      row,
      baseMessage,
      runtime,
      provider,
      store,
      verified,
      notify,
      sendUserMessage,
      enqueue,
      setActive: (value: WorkspaceInstallation | null) => {
        active = value;
      },
      setInbound: (value: MessagingInboundEvent) => {
        inbound = value;
      },
    };
  }

  it("reconciles overflow workspaces without evicting the established 128-workspace cache", async () => {
    const startSpy = vi.spyOn(TeamChatBridge.prototype, "start").mockResolvedValue(undefined);
    const stopSpy = vi.spyOn(TeamChatBridge.prototype, "stop").mockResolvedValue(undefined);
    const reconcileSpy = vi
      .spyOn(TeamChatBridge.prototype, "reconcileOnce")
      .mockResolvedValue(undefined);
    const { runtime, store, provider, row } = createHarness();
    const rows = new Map(
      Array.from({ length: 129 }, (_, index) => {
        const id = `install-overflow-${index}`;
        return [id, { ...row, id }] as const;
      }),
    );
    store.activeTargets.mockResolvedValue([...rows.keys()].map((id) => ({ id })));
    store.activeById.mockImplementation(async (id?: string) => rows.get(id ?? "") ?? null);
    const maintain = (runtime as unknown as { maintain(): Promise<void> }).maintain.bind(runtime);
    await maintain();
    expect(provider.surface).toHaveBeenCalledTimes(129);
    expect(reconcileSpy).toHaveBeenCalledTimes(129);
    await maintain();
    expect(provider.surface).toHaveBeenCalledTimes(130);
    await runtime.stop();
    expect(startSpy).toHaveBeenCalledTimes(130);
    expect(stopSpy).toHaveBeenCalled();
  });

  it("routes a signed installer DM through real TeamChatBridge into PostgreSQL while refusing strangers, other workspaces, bot senders, and ambient messages", async () => {
    const { runtime, provider, baseMessage, request, setInbound, verified, sendUserMessage } =
      createHarness();
    const receiveSpy = vi.spyOn(TeamChatBridge.prototype, "receive");

    for (const rejected of [
      { ...baseMessage, from: "UOTHER", participants: [] },
      { ...baseMessage, workspaceId: "TOTHER", participants: [] },
      { ...baseMessage, senderIsBot: true, participants: [] },
      { ...baseMessage, isDirect: false, kind: "ambient" as const, participants: [] },
    ]) {
      setInbound(rejected);
      await runtime.webhook(request);
    }
    expect(receiveSpy).not.toHaveBeenCalled();
    expect(await prisma.externalMessage.count({ where: { externalConversation: { botId } } })).toBe(
      0,
    );

    setInbound({ ...baseMessage, participants: [] });
    const res = await runtime.webhook(request);
    expect(res.status).toBe(200);
    expect(receiveSpy).toHaveBeenCalledOnce();
    expect(receiveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ senderId: "UOWNER", kind: "direct" }),
      expect.objectContaining({ eventAt: verified.eventAt, queueAgent: false }),
    );
    expect(provider.surface).toHaveBeenCalledTimes(1);
    expect(await prisma.externalMessage.count({ where: { externalConversation: { botId } } })).toBe(
      1,
    );
    expect(sendUserMessage).toHaveBeenCalled();
    await runtime.stop();
  });

  it("ignores stale or inactive webhooks, forwards verified uninstall revocations, and rejects invalid signatures with 401", async () => {
    const { runtime, provider, store, row, request, verified, setActive } = createHarness();
    const receiveSpy = vi.spyOn(TeamChatBridge.prototype, "receive");

    provider.parseWebhook.mockResolvedValueOnce({ ...verified, eventAt: row.acceptAfter });
    await runtime.webhook(request);
    setActive(null);
    await runtime.webhook(request);
    expect(provider.surface).not.toHaveBeenCalled();
    expect(receiveSpy).not.toHaveBeenCalled();

    provider.parseWebhook.mockResolvedValueOnce({
      ...verified,
      uninstalled: true,
    } as typeof verified);
    await runtime.webhook(request);
    expect(store.revoke).toHaveBeenCalledWith({
      workspaceId: row.workspaceId,
      appId: row.appId,
      at: verified.eventAt,
      precise: verified.preciseEventTime,
      botUsers: undefined,
    });

    provider.parseWebhook.mockRejectedValueOnce(new Error("bad signature"));
    expect((await runtime.webhook(request)).status).toBe(401);
    await runtime.stop();
  });
});
