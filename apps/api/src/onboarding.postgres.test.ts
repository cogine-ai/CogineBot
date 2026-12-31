import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, IsolationError } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  chooseFocus,
  dismissFocus,
  FOCUS_DISMISSED_ANSWER_ID,
  markAppConnected,
  promptFocus,
  resumeLocalT3Work,
} from "./onboarding.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("onboarding focus, app cards & T3 resume (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `onb-org-${suffix}`;
  const spaceId = `onb-space-${suffix}`;
  const otherSpaceId = `onb-space2-${suffix}`;
  const userId = `onb-user-${suffix}`;
  const peerUserId = `onb-peer-${suffix}`;
  const sessionId = `onb-sess-${suffix}`;
  const expiredSessionId = `onb-expired-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: true,
  };

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;
  const nextId = (p: string) => `${p}-${suffix}-${++seq}`;

  function makeDeps(catalog: unknown[] = []) {
    const notify = vi.fn(async () => undefined);
    const enqueue = vi.fn(async () => undefined);
    const deps = {
      prisma,
      events: { notify },
      jobs: { enqueue },
      connectors: { managedProviders: () => [{ catalog: async () => catalog }] },
    };
    return { deps, notify, enqueue };
  }

  async function seedBotThread(opts?: {
    name?: string;
    spawnKey?: string | null;
    archivedAt?: Date | null;
  }) {
    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: opts?.name ?? `Bot ${++seq}`,
        color: "#3b82f6",
        spawnKey: opts?.spawnKey ?? null,
        archivedAt: opts?.archivedAt ?? null,
      },
    });
    const thread = await prisma.thread.create({
      data: { spaceId, userId, botId: bot.id },
    });
    return { bot, thread };
  }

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
        { id: userId, name: "Owner", email: `${userId}@rakazo.test` },
        { id: peerUserId, name: "Peer", email: `${peerUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "ONB Org", slug: `onb-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: otherSpaceId, organizationId, name: "Other", isDefault: false },
      ],
    });
    await prisma.member.create({
      data: { id: nextId("m"), organizationId, userId, role: "owner", createdAt: now },
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: nextId("sm"), organizationId, spaceId, userId, role: "owner", createdAt: now },
        {
          id: nextId("sm"),
          organizationId,
          spaceId: otherSpaceId,
          userId,
          role: "owner",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    await prisma.session.createMany({
      data: [
        {
          id: sessionId,
          userId,
          token: `tok-${sessionId}`,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
        {
          id: expiredSessionId,
          userId,
          token: `tok-${expiredSessionId}`,
          expiresAt: new Date(Date.now() - 60 * 1000),
        },
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, peerUserId] } } });
    await close();
  });

  it("prompts/dismisses/chooses focus atomically without renaming the bot or inventing unavailable app cards", async () => {
    // 1. onboarding:first bot skips promptFocus; ordinary bot gets exactly one choice card
    const first = await seedBotThread({ name: "Chief", spawnKey: "onboarding:first" });
    const { deps: emptyDeps } = makeDeps([]);
    await promptFocus(emptyDeps as never, actor, first.bot.id);
    expect(await prisma.message.count({ where: { threadId: first.thread.id } })).toBe(0);

    const b1 = await seedBotThread({ name: "CustomName" });
    await promptFocus(emptyDeps as never, actor, b1.bot.id);
    await promptFocus(emptyDeps as never, actor, b1.bot.id); // idempotent
    expect(await prisma.message.count({ where: { threadId: b1.thread.id } })).toBe(1);

    // Dismissing marks answerId=_dismissed and prevents subsequent chooseFocus from posting
    await dismissFocus(emptyDeps as never, actor, b1.bot.id);
    const dismissedMsg = await prisma.message.findFirstOrThrow({
      where: { threadId: b1.thread.id },
    });
    expect((dismissedMsg.blocks as MessageBlock[])[0]).toMatchObject({
      kind: "choice",
      answerId: FOCUS_DISMISSED_ANSWER_ID,
    });
    await chooseFocus(emptyDeps as never, actor, b1.bot.id, "day");
    expect(await prisma.message.count({ where: { threadId: b1.thread.id } })).toBe(1);

    // 2. chooseFocus with empty catalog posts text only (no invented app_connect cards) & preserves bot name
    const b2 = await seedBotThread({ name: "KeepMe" });
    await promptFocus(emptyDeps as never, actor, b2.bot.id);
    await expect(
      chooseFocus(emptyDeps as never, actor, b2.bot.id, "invalid-opt"),
    ).rejects.toBeInstanceOf(IsolationError);
    await chooseFocus(emptyDeps as never, actor, b2.bot.id, "day");
    const b2Msgs = await prisma.message.findMany({
      where: { threadId: b2.thread.id },
      orderBy: { seq: "asc" },
    });
    const b2Blocks = b2Msgs.flatMap((m) => m.blocks as MessageBlock[]);
    expect(b2Blocks.some((b) => b.kind === "app_connect")).toBe(false);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: b2.bot.id } })).name).toBe("KeepMe");

    // 3. chooseFocus with partial catalog suggests ONLY available connector apps
    const b3 = await seedBotThread({ name: "Helper" });
    const { deps: catDeps } = makeDeps([
      { connectorId: "pipedream", slug: "slack", name: "Slack", connected: false, logo: null },
    ]);
    await promptFocus(catDeps as never, actor, b3.bot.id);
    await chooseFocus(catDeps as never, actor, b3.bot.id, "day");
    const b3Msgs = await prisma.message.findMany({
      where: { threadId: b3.thread.id },
      orderBy: { seq: "asc" },
    });
    const appCards = b3Msgs
      .flatMap((m) => m.blocks as MessageBlock[])
      .filter((b) => b.kind === "app_connect");
    expect(appCards).toEqual([
      expect.objectContaining({ connectorId: "pipedream", provider: "slack", name: "Slack" }),
    ]);
  });

  it("marks only the authorized connector card in this Space, recovers pending chatAppGrant only, and resumes local T3 work idempotently", async () => {
    const { bot, thread } = await seedBotThread({ name: "ConnBot" });
    const { deps, notify, enqueue } = makeDeps([]);

    const cardMsg = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "bot",
        botId: bot.id,
        blocks: [
          {
            kind: "app_connect",
            connectorId: "composio",
            provider: "slack",
            name: "Slack",
            status: "pending",
          },
          {
            kind: "app_connect",
            connectorId: "pipedream",
            provider: "slack",
            name: "Slack",
            status: "pending",
          },
        ] as never,
      },
    });
    // Foreign-space decoy + same-space DIFFERENT-user connected decoy + non-chatAppGrant pending decoy
    await prisma.connection.createMany({
      data: [
        {
          spaceId: otherSpaceId,
          userId,
          connectorId: "pipedream",
          provider: "slack",
          displayName: "OtherSpace",
          status: "connected",
        },
        {
          spaceId,
          userId: peerUserId,
          connectorId: "pipedream",
          provider: "slack",
          displayName: "PeerInSameSpace",
          status: "connected",
        },
      ],
    });
    await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "slack",
        displayName: "NonGrant",
        status: "pending",
        metadata: { chatAppGrant: false },
      },
    });

    // 1. Without a connected row in THIS Space and without a chatAppGrant pending row, returns connected:false, pending:null
    await expect(
      markAppConnected(deps as never, actor, bot.id, "SLACK", "pipedream", cardMsg.id),
    ).resolves.toEqual({ connected: false, pendingConnectionId: null });

    // 2. With a pending chatAppGrant:true row, recovers its id without mutating card
    const pendingGrant = await prisma.connection.create({
      data: {
        spaceId,
        userId,
        connectorId: "pipedream",
        provider: "Slack",
        displayName: "Grant",
        status: "pending",
        metadata: { chatAppGrant: true },
      },
    });
    await expect(
      markAppConnected(deps as never, actor, bot.id, "slack", "pipedream", cardMsg.id),
    ).resolves.toEqual({ connected: false, pendingConnectionId: pendingGrant.id });

    // 3. Once connected, marks ONLY pipedream/slack (leaving composio/slack pending) and writes durable event
    await prisma.connection.update({
      where: { id: pendingGrant.id },
      data: { status: "connected" },
    });
    await expect(
      markAppConnected(deps as never, actor, bot.id, "SLACK", "pipedream", cardMsg.id),
    ).resolves.toEqual({ connected: true, pendingConnectionId: null });
    const afterBlocks = (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
      .blocks as Array<Record<string, unknown>>;
    expect(afterBlocks.map((b) => b.status)).toEqual(["pending", "connected"]);
    expect(notify).toHaveBeenCalledTimes(1);
    const updEvents = await prisma.event.findMany({
      where: { threadId: thread.id, type: "thread.message.updated" },
    });
    expect(updEvents).toHaveLength(1);
    expect(updEvents[0]?.payload).toMatchObject({ messageId: cardMsg.id, messageSeq: 1 });

    // 4. resumeLocalT3Work: enforces active session, creates idempotent follow_up run, and dismisses when superseded
    const userMsg = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 2,
        role: "user",
        blocks: [{ kind: "text", text: "build it" }] as never,
      },
    });
    const origTask = await prisma.task.create({
      data: {
        spaceId,
        userId,
        threadId: thread.id,
        botId: bot.id,
        prompt: "build it",
        status: "completed",
      },
    });
    const origRun = await prisma.run.create({
      data: {
        spaceId,
        userId,
        threadId: thread.id,
        botId: bot.id,
        taskId: origTask.id,
        sourceMessageId: userMsg.id,
        status: "running",
        trigger: "user",
      },
    });
    const t3Card = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 3,
        role: "bot",
        botId: bot.id,
        runId: origRun.id,
        blocks: [{ kind: "first_run_action", action: "connect_t3" }] as never,
      },
    });
    const plainBotMsg = await prisma.message.create({
      data: {
        threadId: thread.id,
        seq: 4,
        role: "bot",
        botId: bot.id,
        runId: origRun.id,
        blocks: [{ kind: "text", text: "ordinary reply" }] as never,
      },
    });
    // Ordinary bot message without connect_t3 action block must be rejected
    await expect(
      resumeLocalT3Work(
        deps as never,
        actor,
        { botId: bot.id, messageId: plainBotMsg.id },
        sessionId,
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    // Expired session rejected
    await expect(
      resumeLocalT3Work(
        deps as never,
        actor,
        { botId: bot.id, messageId: t3Card.id },
        expiredSessionId,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // Still running -> "pending"
    await expect(
      resumeLocalT3Work(deps as never, actor, { botId: bot.id, messageId: t3Card.id }, sessionId),
    ).resolves.toBe("pending");
    // Completed -> creates one follow_up run and enqueues; replay is idempotent (same run, no duplicate)
    await prisma.run.update({ where: { id: origRun.id }, data: { status: "completed" } });
    await expect(
      resumeLocalT3Work(deps as never, actor, { botId: bot.id, messageId: t3Card.id }, sessionId),
    ).resolves.toBe("resumed");
    await expect(
      resumeLocalT3Work(deps as never, actor, { botId: bot.id, messageId: t3Card.id }, sessionId),
    ).resolves.toBe("resumed");
    const resumedRuns = await prisma.run.findMany({
      where: { spaceId, clientNonce: `t3-connect:${userMsg.id}` },
    });
    expect(resumedRuns).toHaveLength(1);
    expect(resumedRuns[0]).toMatchObject({ trigger: "follow_up", sourceMessageId: userMsg.id });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
});
