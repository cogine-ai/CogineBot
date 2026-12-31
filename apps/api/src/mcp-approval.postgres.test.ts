import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  connectPendingMcpApprovals,
  dismissMcpServerApprovals,
  type McpApprovalDeps,
  reconcileMcpServerApprovals,
  resolveMcpApprovalCards,
  revertConnectedMcpApprovals,
} from "./mcp-approval.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("mcp-approval card lifecycle (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `mcpa-org-${suffix}`;
  const spaceId = `mcpa-space-${suffix}`;
  const otherSpaceId = `mcpa-space2-${suffix}`;
  const userId = `mcpa-user-${suffix}`;
  const otherUserId = `mcpa-other-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: true,
  };

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;

  const nextId = (prefix: string) => `${prefix}-${suffix}-${++seq}`;

  async function seedBotThread(opts: {
    name: string;
    targetSpaceId?: string;
    targetUserId?: string;
    archivedAt?: Date | null;
  }) {
    const sId = opts.targetSpaceId ?? spaceId;
    const uId = opts.targetUserId ?? userId;
    const bot = await prisma.bot.create({
      data: {
        spaceId: sId,
        userId: uId,
        name: opts.name,
        color: "#3b82f6",
        archivedAt: opts.archivedAt ?? null,
      },
    });
    const thread = await prisma.thread.create({
      data: { spaceId: sId, userId: uId, botId: bot.id },
    });
    return { bot, thread };
  }

  async function seedGroupThread(memberBotIds: string[], opts?: { name?: string }) {
    const group = await prisma.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: opts?.name ?? `Group ${++seq}`,
      },
    });
    if (memberBotIds.length > 0) {
      await prisma.chatGroupMember.createMany({
        data: memberBotIds.map((botId) => ({ groupId: group.id, botId })),
      });
    }
    const thread = await prisma.thread.create({
      data: { spaceId, userId, groupId: group.id },
    });
    return { group, thread };
  }

  async function seedServer(opts?: {
    targetSpaceId?: string;
    targetUserId?: string;
    botScope?: "all" | "selected";
    assignedBotIds?: string[];
  }) {
    const sId = opts?.targetSpaceId ?? spaceId;
    const uId = opts?.targetUserId ?? userId;
    const server = await prisma.mcpServer.create({
      data: {
        spaceId: sId,
        userId: uId,
        slug: nextId("srv"),
        name: "MCP Server",
        transport: "streamable_http",
        endpoint: "https://mcp.example.test/mcp",
        enabled: true,
        botScope: opts?.botScope ?? "all",
      },
    });
    if (opts?.assignedBotIds?.length) {
      await prisma.botMcpServer.createMany({
        data: opts.assignedBotIds.map((botId) => ({
          spaceId: sId,
          userId: uId,
          serverId: server.id,
          botId,
        })),
      });
    }
    return server;
  }

  async function seedMessage(opts: {
    threadId: string;
    seq: number;
    botId?: string | null;
    blocks: MessageBlock[];
  }) {
    return prisma.message.create({
      data: {
        threadId: opts.threadId,
        seq: opts.seq,
        role: "bot",
        botId: opts.botId ?? null,
        blocks: opts.blocks as never,
      },
    });
  }

  function makeDeps() {
    const notify = vi.fn(async () => undefined);
    const deps: McpApprovalDeps = { prisma, events: { notify } as never };
    return { deps, notify };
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
        { id: otherUserId, name: "Other", email: `${otherUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "MCPA Org", slug: `mcpa-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: otherSpaceId, organizationId, name: "Secondary", isDefault: false },
      ],
    });
    await prisma.member.createMany({
      data: [
        { id: nextId("m"), organizationId, userId, role: "owner", createdAt: now },
        { id: nextId("m"), organizationId, userId: otherUserId, role: "member", createdAt: now },
      ],
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: nextId("sm"), organizationId, spaceId, userId, role: "owner", createdAt: now },
        {
          id: nextId("sm"),
          organizationId,
          spaceId: otherSpaceId,
          userId: otherUserId,
          role: "owner",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.auditEvent.deleteMany({ where: { organizationId } });
    await prisma.chatGroupMember.deleteMany({
      where: { group: { spaceId: { in: [spaceId, otherSpaceId] } } },
    });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("flips pending and pre-upgrade cards across JSONB queries, handles 100+ decoy messages, respects group-removal fallback, and blocks cross-bot/cross-tenant leaks", async () => {
    const botA = await seedBotThread({ name: "BotA" });
    const botB = await seedBotThread({ name: "BotB" });
    const foreignBot = await seedBotThread({
      name: "ForeignBot",
      targetSpaceId: otherSpaceId,
      targetUserId: otherUserId,
    });
    const group = await seedGroupThread([botA.bot.id, botB.bot.id]);
    const srvA = await seedServer();
    const srvB = await seedServer();

    // Seed 105 decoy text messages ahead of the approval card in the group thread.
    await prisma.message.createMany({
      data: Array.from({ length: 105 }, (_, i) => ({
        threadId: group.thread.id,
        seq: i + 1,
        role: "bot",
        botId: botA.bot.id,
        blocks: [{ kind: "text", text: `decoy-${i}` }] as never,
      })),
    });

    const cardMsg = await seedMessage({
      threadId: group.thread.id,
      seq: 106,
      botId: botA.bot.id,
      blocks: [
        { kind: "text", text: "before" },
        {
          kind: "mcp_approval",
          name: "A",
          serverId: srvA.id,
          serverRevision: 1,
          status: "pending",
        } as MessageBlock,
        // Pre-upgrade card with omitted status must also be treated as open.
        {
          kind: "mcp_approval",
          name: "Legacy",
          serverId: srvA.id,
          serverRevision: 1,
        } as unknown as MessageBlock,
        {
          kind: "mcp_approval",
          name: "B",
          serverId: srvB.id,
          serverRevision: 1,
          status: "pending",
        } as MessageBlock,
        {
          kind: "mcp_approval",
          name: "Dismissed",
          serverId: srvA.id,
          serverRevision: 1,
          status: "dismissed",
        } as MessageBlock,
        {
          kind: "mcp_approval",
          name: "WrongRev",
          serverId: srvA.id,
          serverRevision: 2,
          status: "pending",
        } as MessageBlock,
      ],
    });
    // Another bot's card in the SAME group thread, and another bot's direct chat, and foreign tenant card.
    const otherBotGroupCard = await seedMessage({
      threadId: group.thread.id,
      seq: 107,
      botId: botB.bot.id,
      blocks: [
        {
          kind: "mcp_approval",
          name: "OtherBot",
          serverId: srvA.id,
          serverRevision: 1,
          status: "pending",
        } as MessageBlock,
      ],
    });
    const otherBotDirectCard = await seedMessage({
      threadId: botB.thread.id,
      seq: 1,
      botId: botB.bot.id,
      blocks: [
        {
          kind: "mcp_approval",
          name: "DirectB",
          serverId: srvA.id,
          serverRevision: 1,
          status: "pending",
        } as MessageBlock,
      ],
    });
    const foreignCard = await seedMessage({
      threadId: foreignBot.thread.id,
      seq: 1,
      botId: foreignBot.bot.id,
      blocks: [
        {
          kind: "mcp_approval",
          name: "Foreign",
          serverId: srvA.id,
          serverRevision: 1,
          status: "pending",
        } as MessageBlock,
      ],
    });

    // 1. Card decision with threadId & serverRevision=1 flips only open rev-1 srvA blocks for botA,
    // writes thread.message.updated event + audit row, and notifies.
    const { deps, notify } = makeDeps();
    const effect = vi.fn(async (_tx, decision) => ({
      value: decision.assign ? "assigned" : "skipped",
      sharedPolicyChanged: decision.assign,
    }));
    const res = await resolveMcpApprovalCards(
      deps,
      actor,
      {
        botId: botA.bot.id,
        serverId: srvA.id,
        status: "dismissed",
        serverRevision: 1,
        threadId: group.thread.id,
      },
      effect,
    );
    expect(res).toBe("assigned");
    expect(effect).toHaveBeenCalledWith(expect.anything(), { assign: true });
    expect(notify).toHaveBeenCalledTimes(1);

    const updatedBlocks = (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
      .blocks as Array<Record<string, unknown>>;
    expect(updatedBlocks.map((b) => b.status)).toEqual([
      undefined, // text block
      "dismissed", // was pending rev 1
      "dismissed", // was pre-upgrade rev 1
      "pending", // srvB untouched
      "dismissed", // already dismissed
      "pending", // rev 2 untouched
    ]);
    // Decoys untouched
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: otherBotGroupCard.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: otherBotDirectCard.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: foreignCard.id } })).blocks as Array<
          Record<string, unknown>
        >
      )[0]?.status,
    ).toBe("pending");

    const auditRows = await prisma.auditEvent.findMany({
      where: { organizationId, targetId: srvA.id, action: "approval.decided" },
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ outcome: "denied", threadId: group.thread.id });

    // 2. Late card approval after dismissal loses the race (assign: false, no card update).
    const lateEffect = vi.fn(async (_tx, decision) => ({
      value: decision.assign,
      sharedPolicyChanged: false,
    }));
    const lateAssign = await resolveMcpApprovalCards(
      deps,
      actor,
      {
        botId: botA.bot.id,
        serverId: srvA.id,
        status: "connected",
        serverRevision: 1,
        threadId: group.thread.id,
      },
      lateEffect,
    );
    expect(lateAssign).toBe(false);
    expect(lateEffect).toHaveBeenCalledWith(expect.anything(), { assign: false });

    // 3. Remove botA from the group: fallback resolves botA's leftover card in the group thread,
    // NEVER opens botB's direct thread even when passing botB.thread.id!
    await prisma.chatGroupMember.deleteMany({
      where: { groupId: group.group.id, botId: botA.bot.id },
    });
    await resolveMcpApprovalCards(deps, actor, {
      botId: botA.bot.id,
      serverId: srvA.id,
      status: "connected",
      serverRevision: 2,
      threadId: group.thread.id,
    });
    const afterFallback = (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
      .blocks as Array<Record<string, unknown>>;
    expect(afterFallback[5]?.status).toBe("connected");

    // Passing botB's direct thread with botA must NOT touch botB's direct card
    await resolveMcpApprovalCards(deps, actor, {
      botId: botA.bot.id,
      serverId: srvA.id,
      status: "dismissed",
      threadId: botB.thread.id,
    });
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: otherBotDirectCard.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");

    // 4. Settings approval (no threadId, no serverRevision) still assigns and flips dismissed cards -> connected,
    // AND reconciles other bots' pending cards across the server!
    const settingsAssign = await resolveMcpApprovalCards(
      deps,
      actor,
      { botId: botA.bot.id, serverId: srvA.id, status: "connected" },
      async (_tx, decision) => ({ value: decision.assign, sharedPolicyChanged: true }),
    );
    expect(settingsAssign).toBe(true);
    const afterSettings = (await prisma.message.findUniqueOrThrow({ where: { id: cardMsg.id } }))
      .blocks as Array<Record<string, unknown>>;
    expect(afterSettings[1]?.status).toBe("connected");
    expect(afterSettings[4]?.status).toBe("connected");
    expect(afterSettings[3]?.status).toBe("pending"); // srvB still untouched
    // botScope is "all", so botB's pending cards also transitioned to connected
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: otherBotGroupCard.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: otherBotDirectCard.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");
    // Foreign tenant card remains untouched!
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: foreignCard.id } })).blocks as Array<
          Record<string, unknown>
        >
      )[0]?.status,
    ).toBe("pending");
  });

  it("reconciles botScope=selected (excluding archived bots), connects pending-only cards, reverts per-bot without touching sibling bots, and dismisses all server cards on delete", async () => {
    const allowedBot = await seedBotThread({ name: "AllowedBot" });
    const excludedBot = await seedBotThread({ name: "ExcludedBot" });
    const archivedBot = await seedBotThread({ name: "ArchivedBot", archivedAt: new Date() });
    const group = await seedGroupThread([allowedBot.bot.id, excludedBot.bot.id]);
    const srv = await seedServer({
      botScope: "selected",
      assignedBotIds: [allowedBot.bot.id, archivedBot.bot.id],
    });
    const otherSrv = await seedServer();

    const allowedDirect = await seedMessage({
      threadId: allowedBot.thread.id,
      seq: 1,
      botId: null, // tests fallback to thread.botId!
      blocks: [
        { kind: "mcp_approval", name: "Open", serverId: srv.id, status: "pending" } as MessageBlock,
        {
          kind: "mcp_approval",
          name: "Dismissed",
          serverId: srv.id,
          status: "dismissed",
        } as MessageBlock,
        {
          kind: "mcp_approval",
          name: "Other",
          serverId: otherSrv.id,
          status: "pending",
        } as MessageBlock,
      ],
    });
    const excludedDirect = await seedMessage({
      threadId: excludedBot.thread.id,
      seq: 1,
      botId: excludedBot.bot.id,
      blocks: [
        {
          kind: "mcp_approval",
          name: "Conn",
          serverId: srv.id,
          status: "connected",
        } as MessageBlock,
      ],
    });
    const archivedDirect = await seedMessage({
      threadId: archivedBot.thread.id,
      seq: 1,
      botId: archivedBot.bot.id,
      blocks: [
        { kind: "mcp_approval", name: "Arch", serverId: srv.id, status: "pending" } as MessageBlock,
      ],
    });
    const allowedGroup = await seedMessage({
      threadId: group.thread.id,
      seq: 1,
      botId: allowedBot.bot.id,
      blocks: [
        { kind: "mcp_approval", name: "GrpA", serverId: srv.id, status: "pending" } as MessageBlock,
      ],
    });
    const excludedGroup = await seedMessage({
      threadId: group.thread.id,
      seq: 2,
      botId: excludedBot.bot.id,
      blocks: [
        {
          kind: "mcp_approval",
          name: "GrpB",
          serverId: srv.id,
          status: "connected",
        } as MessageBlock,
      ],
    });

    // 1. reconcileMcpServerApprovals with botScope="selected" connects allowedBot's pending cards
    // (preserving dismissed and otherSrv) and reverts excludedBot's connected cards back to pending.
    const seqs = await prisma.$transaction((tx) =>
      reconcileMcpServerApprovals(tx, actor, {
        serverId: srv.id,
        enabled: true,
        hasTools: true,
        botScope: "selected",
        allowedBotIds: [allowedBot.bot.id],
      }),
    );
    expect(seqs).toHaveLength(4);
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: allowedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      ).map((b) => b.status),
    ).toEqual(["connected", "dismissed", "pending"]);
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: allowedGroup.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedGroup.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");

    // 2. resolveMcpApprovalCards with botScope="selected" excludes archived assigned bots from allowedIds!
    await prisma.message.update({
      where: { id: allowedGroup.id },
      data: {
        blocks: [
          { kind: "mcp_approval", name: "GrpA", serverId: srv.id, status: "pending" },
        ] as never,
      },
    });
    const { deps, notify } = makeDeps();
    await resolveMcpApprovalCards(
      deps,
      actor,
      {
        botId: allowedBot.bot.id,
        serverId: srv.id,
        status: "connected",
        threadId: group.thread.id,
      },
      async () => ({ value: "ok", sharedPolicyChanged: true }),
    );
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: archivedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");

    // 3. connectPendingMcpApprovals (scoped to excludedBot) connects only pending cards, does not notify
    notify.mockClear();
    const connSeqs = await prisma.$transaction((tx) =>
      connectPendingMcpApprovals(tx, actor, { botId: excludedBot.bot.id, serverId: srv.id }),
    );
    expect(connSeqs).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedGroup.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");

    // 4. revertConnectedMcpApprovals for excludedBot resets ONLY excludedBot's cards (not allowedBot's!)
    await revertConnectedMcpApprovals(deps, actor, {
      botId: excludedBot.bot.id,
      serverId: srv.id,
      status: "pending",
    });
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: excludedGroup.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("pending");
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: allowedGroup.id } }))
          .blocks as Array<Record<string, unknown>>
      )[0]?.status,
    ).toBe("connected");

    // 5. dismissMcpServerApprovals closes BOTH connected and pending cards for srv across all threads
    // (including thread.botId fallback), emits thread.message.updated events, and ignores otherSrv!
    notify.mockClear();
    const dismissedSeqs = await dismissMcpServerApprovals(deps, actor, srv.id);
    expect(dismissedSeqs.length).toBeGreaterThanOrEqual(4);
    expect(notify).toHaveBeenCalledTimes(dismissedSeqs.length);
    for (const id of [
      allowedDirect.id,
      excludedDirect.id,
      archivedDirect.id,
      allowedGroup.id,
      excludedGroup.id,
    ]) {
      const blocks = (await prisma.message.findUniqueOrThrow({ where: { id } })).blocks as Array<
        Record<string, unknown>
      >;
      const srvBlocks = blocks.filter((b) => b.serverId === srv.id);
      expect(srvBlocks.every((b) => b.status === "dismissed")).toBe(true);
    }
    expect(
      (
        (await prisma.message.findUniqueOrThrow({ where: { id: allowedDirect.id } }))
          .blocks as Array<Record<string, unknown>>
      )[2]?.status,
    ).toBe("pending");

    const updatedEvents = await prisma.event.findMany({
      where: { threadId: allowedBot.thread.id, type: "thread.message.updated" },
    });
    expect(updatedEvents.length).toBeGreaterThanOrEqual(1);
    expect(updatedEvents.at(-1)?.payload).toMatchObject({
      messageId: allowedDirect.id,
      messageSeq: 1,
    });
  });
});
