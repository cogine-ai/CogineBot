import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRouter, type RouterDeps } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("messaging router (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `rm-org-${suffix}`;
  const spaceId = `rm-space-${suffix}`;
  const secondSpaceId = `rm-space2-${suffix}`;
  const userId = `rm-user-${suffix}`;
  const peerUserId = `rm-peer-${suffix}`;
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
    await prisma.user.createMany({
      data: [
        { id: userId, name: "Alice Owner", email: `${userId}@rakazo.test` },
        { id: peerUserId, name: "Bob Owner", email: `${peerUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "RM Org", slug: `rm-org-${suffix}`, createdAt: now },
    });
    await prisma.space.createMany({
      data: [
        { id: spaceId, organizationId, name: "Primary", isDefault: true },
        { id: secondSpaceId, organizationId, name: "Secondary", isDefault: false },
      ],
    });
    await prisma.member.createMany({
      data: [
        { id: `rm-m1-${suffix}`, organizationId, userId, role: "owner", createdAt: now },
        {
          id: `rm-m2-${suffix}`,
          organizationId,
          userId: peerUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: `rm-sm1-${suffix}`, organizationId, spaceId, userId, role: "owner", createdAt: now },
        {
          id: `rm-sm2-${suffix}`,
          organizationId,
          spaceId: secondSpaceId,
          userId,
          role: "owner",
          createdAt: now,
        },
        {
          id: `rm-sm3-${suffix}`,
          organizationId,
          spaceId: secondSpaceId,
          userId: peerUserId,
          role: "owner",
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentConnection.deleteMany({
      where: {
        OR: [{ requesterBotId: { contains: suffix } }, { targetBotId: { contains: suffix } }],
      },
    });
    await prisma.messagingChannel.deleteMany({ where: { threadId: { contains: suffix } } });
    await prisma.messagingOutbound.deleteMany({ where: { idempotencyKey: { contains: suffix } } });
    await prisma.messagingLinkCode.deleteMany({ where: { userId: { in: [userId, peerUserId] } } });
    await prisma.messagingIdentity.deleteMany({ where: { userId: { in: [userId, peerUserId] } } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, peerUserId] } } });
    await close();
  });

  async function seedBot(
    opts: { ownerUserId?: string; targetSpaceId?: string; name?: string; archived?: boolean } = {},
  ) {
    seq += 1;
    const owner = opts.ownerUserId ?? userId;
    const targetSpace = opts.targetSpaceId ?? spaceId;
    return prisma.bot.create({
      data: {
        id: `rm-bot-${seq}-${suffix}`,
        spaceId: targetSpace,
        userId: owner,
        name: opts.name ?? `Assistant ${seq}`,
        color: "blue",
        archivedAt: opts.archived ? new Date() : null,
      },
    });
  }

  async function seedIdentity(
    bot: { id: string; userId: string; spaceId: string },
    opts: { provider?: string; address?: string } = {},
  ) {
    seq += 1;
    return prisma.messagingIdentity.create({
      data: {
        provider: opts.provider ?? "sendblue",
        address: opts.address ?? `+1555${String(seq).padStart(7, "0")}-${suffix}`,
        userId: bot.userId,
        spaceId: bot.spaceId,
        botId: bot.id,
        verifiedAt: new Date(),
      },
    });
  }

  function makeRouter(opts: { enabled?: boolean; prismaOverride?: PrismaClient } = {}) {
    const enqueue = vi.fn(async () => undefined);
    const deps = {
      prisma: opts.prismaOverride ?? prisma,
      jobs: { enqueue },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      messaging: {
        enabled: opts.enabled ?? true,
        providers: ["sendblue"],
        openSignup: false,
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    async function call(path: string, body: unknown = {}, caller: Actor = actor) {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: body }),
        }),
        { prefix: "/rpc", context: { actor: caller } },
      );
      if (!response) throw new Error(`No route matched ${path}`);
      const text = await response.text();
      return { status: response.status, text, json: (JSON.parse(text) as { json: unknown }).json };
    }
    return { call, enqueue };
  }

  function withPreTx(beforeTx: () => Promise<void>): PrismaClient {
    let ran = false;
    return new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return async (...args: Parameters<typeof prisma.$transaction>) => {
            if (!ran) {
              ran = true;
              await beforeTx();
            }
            return (target.$transaction as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  it("handles messaging.status, link.start, identities.setBot/unlink with ownership, uniqueness, and cross-space enforcement", async () => {
    const { call } = makeRouter();
    // 1. Empty when caller has no linked identities (even when peer has one)
    const peerBot = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: secondSpaceId,
      name: "Peer Helper",
    });
    const peerId = await seedIdentity(peerBot);
    expect(await call("messaging/status")).toMatchObject({
      status: 200,
      json: { enabled: true, providers: ["sendblue"], openSignup: false, identities: [] },
    });

    // 2. Link code issuance: succeeds for owned active unlinked bot; rejects archived, foreign-user, foreign-space, and already-linked bots
    const bot1 = await seedBot({ name: "Primary Bot" });
    const bot2 = await seedBot({ name: "Second Bot" });
    const archivedBot = await seedBot({ name: "Archived Bot", archived: true });
    const otherSpaceBot = await seedBot({ targetSpaceId: secondSpaceId, name: "Remote Space Bot" });

    const issued = await call("messaging/link/start", { botId: bot1.id });
    expect(issued.status).toBe(200);
    const issuedBody = issued.json as { code: string; expiresAt: string };
    expect(issuedBody.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(Date.parse(issuedBody.expiresAt)).toBeGreaterThan(Date.now());
    expect(
      await prisma.messagingLinkCode.findFirst({ where: { userId, botId: bot1.id } }),
    ).not.toBeNull();

    for (const badBotId of [archivedBot.id, peerBot.id, otherSpaceBot.id]) {
      expect((await call("messaging/link/start", { botId: badBotId })).status).toBe(404);
    }

    const id1 = await seedIdentity(bot1);
    expect((await call("messaging/link/start", { botId: bot1.id })).status).toBe(400);

    const statusRes = await call("messaging/status");
    expect(statusRes.json).toEqual({
      enabled: true,
      providers: ["sendblue"],
      openSignup: false,
      identities: [
        {
          id: id1.id,
          provider: id1.provider,
          address: id1.address,
          botId: bot1.id,
          spaceId,
          botName: "Primary Bot",
        },
      ],
    });

    // 3. setBot: moves owned identity across spaces to actor's space, rejects already-linked target (unique violation -> 400) & foreign identity/bot (404)
    const idOnRemote = await seedIdentity(otherSpaceBot);
    const moved = await call("messaging/identities/setBot", {
      identityId: idOnRemote.id,
      botId: bot2.id,
    });
    expect(moved.status).toBe(200);
    expect(moved.json).toMatchObject({
      id: idOnRemote.id,
      botId: bot2.id,
      spaceId,
      botName: "Second Bot",
    });
    expect(
      await prisma.messagingIdentity.findUniqueOrThrow({ where: { id: idOnRemote.id } }),
    ).toMatchObject({
      botId: bot2.id,
      spaceId,
    });

    // Target bot already linked -> 400; foreign identity or foreign/archived bot -> 404
    expect(
      (await call("messaging/identities/setBot", { identityId: idOnRemote.id, botId: bot1.id }))
        .status,
    ).toBe(400);
    expect(
      (await call("messaging/identities/setBot", { identityId: peerId.id, botId: bot2.id })).status,
    ).toBe(404);
    expect(
      (await call("messaging/identities/setBot", { identityId: id1.id, botId: archivedBot.id }))
        .status,
    ).toBe(404);
    expect(
      (await call("messaging/identities/setBot", { identityId: id1.id, botId: peerBot.id })).status,
    ).toBe(404);

    // 4. unlink deletes ONLY caller's identity (404 on foreign or missing)
    expect((await call("messaging/identities/unlink", { identityId: peerId.id })).status).toBe(404);
    expect(await prisma.messagingIdentity.findUnique({ where: { id: peerId.id } })).not.toBeNull();
    expect((await call("messaging/identities/unlink", { identityId: idOnRemote.id })).status).toBe(
      200,
    );
    expect(await prisma.messagingIdentity.findUnique({ where: { id: idOnRemote.id } })).toBeNull();
    expect((await call("messaging/identities/unlink", { identityId: idOnRemote.id })).status).toBe(
      404,
    );

    await prisma.messagingIdentity.deleteMany({ where: { id: { in: [id1.id, peerId.id] } } });
  });

  it("handles messaging.channels list/respond/leave including active member counts, multi-identity disambiguation, and concurrent leave race", async () => {
    const bot1 = await seedBot({ name: "WorkBot" });
    const bot2 = await seedBot({ name: "HomeBot" });
    const peerBot = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: secondSpaceId,
      name: "PeerBot",
    });
    const id1 = await seedIdentity(bot1);
    const id2 = await seedIdentity(bot2);
    const peerId = await seedIdentity(peerBot);

    const ch = await prisma.messagingChannel.create({
      data: { provider: "sendblue", threadId: `sendblue:rm-ch-${suffix}`, name: "Family" },
    });
    const mWork = await prisma.messagingChannelMember.create({
      data: { channelId: ch.id, address: id1.address, identityId: id1.id, status: "approved" },
    });
    const mHome = await prisma.messagingChannelMember.create({
      data: { channelId: ch.id, address: id2.address, identityId: id2.id, status: "invited" },
    });
    const mPeer = await prisma.messagingChannelMember.create({
      data: { channelId: ch.id, address: peerId.address, identityId: peerId.id, status: "invited" },
    });
    // Left & declined decoys must NOT be counted in memberCount
    await prisma.messagingChannelMember.createMany({
      data: [
        { channelId: ch.id, address: `+15550001-${suffix}`, status: "left" },
        { channelId: ch.id, address: `+15550002-${suffix}`, status: "declined" },
      ],
    });

    const { call } = makeRouter();
    // 1. list returns only caller's memberships with active memberCount === 3 (mWork + mHome + mPeer)
    const listed = await call("messaging/channels/list");
    expect(listed.status).toBe(200);
    const listRows = listed.json as Array<{ id: string; memberCount: number; status: string }>;
    expect(listRows.map((r) => r.id).sort()).toEqual([mHome.id, mWork.id].sort());
    expect(listRows.every((r) => r.memberCount === 3)).toBe(true);

    // 2. respond answers the exact named membershipId (not the other chat app); rejects foreign & non-invited memberships
    expect(
      (await call("messaging/channels/respond", { membershipId: mPeer.id, accept: true })).status,
    ).toBe(404);
    expect(
      (await call("messaging/channels/respond", { membershipId: mWork.id, accept: true })).status,
    ).toBe(404);

    const declined = await call("messaging/channels/respond", {
      membershipId: mHome.id,
      accept: false,
    });
    expect(declined.status).toBe(200);
    expect(declined.json).toMatchObject({ id: mHome.id, identityId: id2.id, status: "declined" });
    expect(
      (await prisma.messagingChannelMember.findUniqueOrThrow({ where: { id: mWork.id } })).status,
    ).toBe("approved");

    // Re-invite mHome and approve it
    await prisma.messagingChannelMember.update({
      where: { id: mHome.id },
      data: { status: "invited" },
    });
    const approved = await call("messaging/channels/respond", {
      membershipId: mHome.id,
      accept: true,
    });
    expect(approved.status).toBe(200);
    expect(approved.json).toMatchObject({ id: mHome.id, status: "approved" });

    // 3. Concurrent leave race: if swept to "left" between findFirst and updateMany, respond MUST fail with 404 (not resurrect)
    await prisma.messagingChannelMember.update({
      where: { id: mHome.id },
      data: { status: "invited" },
    });
    let raced = false;
    const racePrisma = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === "messagingChannelMember") {
          return new Proxy(target.messagingChannelMember, {
            get(mTarget, mProp, mReceiver) {
              if (mProp === "updateMany") {
                return async (
                  ...args: Parameters<typeof target.messagingChannelMember.updateMany>
                ) => {
                  if (!raced) {
                    raced = true;
                    await prisma.messagingChannelMember.update({
                      where: { id: mHome.id },
                      data: { status: "left" },
                    });
                  }
                  return mTarget.updateMany(...args);
                };
              }
              const v = Reflect.get(mTarget, mProp, mReceiver);
              return typeof v === "function" ? v.bind(mTarget) : v;
            },
          });
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const raceRes = await makeRouter({ prismaOverride: racePrisma }).call(
      "messaging/channels/respond",
      {
        membershipId: mHome.id,
        accept: true,
      },
    );
    expect(raceRes.status).toBe(404);
    expect(
      (await prisma.messagingChannelMember.findUniqueOrThrow({ where: { id: mHome.id } })).status,
    ).toBe("left");

    // 4. leave marks left for owned membership and 404s for foreign membership
    expect((await call("messaging/channels/leave", { membershipId: mPeer.id })).status).toBe(404);
    const leftRes = await call("messaging/channels/leave", { membershipId: mWork.id });
    expect(leftRes.status).toBe(200);
    expect(
      (await prisma.messagingChannelMember.findUniqueOrThrow({ where: { id: mWork.id } })).status,
    ).toBe("left");

    await prisma.messagingIdentity.deleteMany({
      where: { id: { in: [id1.id, id2.id, peerId.id] } },
    });
  });

  it("handles messaging.connections list/respond/revoke, privacy redaction, requestVersion CAS races, and transactional invite cancellation", async () => {
    const bot1 = await seedBot({ name: "MyBot1" });
    const bot2 = await seedBot({ name: "MyBot2" });
    const peerBot = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: secondSpaceId,
      name: "Helper",
    });
    await seedIdentity(bot1);
    await seedIdentity(bot2);
    const peerId = await seedIdentity(peerBot);

    const incomingPending = await prisma.agentConnection.create({
      data: {
        requesterBotId: peerBot.id,
        targetBotId: bot1.id,
        status: "pending",
        requestVersion: 2,
      },
    });
    const outgoingPending = await prisma.agentConnection.create({
      data: {
        requesterBotId: bot1.id,
        targetBotId: peerBot.id,
        status: "pending",
        requestVersion: 1,
      },
    });
    const outgoingDeclined = await prisma.agentConnection.create({
      data: {
        requesterBotId: bot2.id,
        targetBotId: peerBot.id,
        status: "declined",
        requestVersion: 1,
        responseVersion: 1,
      },
    });
    const selfConn = await prisma.agentConnection.create({
      data: {
        requesterBotId: bot2.id,
        targetBotId: bot1.id,
        status: "approved",
        requestVersion: 1,
        responseVersion: 1,
      },
    });

    const { call, enqueue } = makeRouter();
    // 1. list: reveals incoming peer, redacts unapproved outgoing peer, marks ownedRequesterBotId only on self-owned pairs
    const listed = await call("messaging/connections/list");
    expect(listed.status).toBe(200);
    const conns = listed.json as Array<Record<string, unknown>>;
    expect(conns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: incomingPending.id,
          botId: bot1.id,
          peerBotName: "Helper",
          peerOwnerLabel: "Bob",
          incoming: true,
          requestVersion: 2,
        }),
        expect.objectContaining({
          id: outgoingPending.id,
          botId: bot1.id,
          peerBotName: "agent",
          peerOwnerLabel: "owner",
          incoming: false,
        }),
        expect.objectContaining({
          id: outgoingDeclined.id,
          botId: bot2.id,
          peerBotName: "agent",
          peerOwnerLabel: "owner",
          status: "declined",
          incoming: false,
        }),
        expect.objectContaining({
          id: selfConn.id,
          botId: bot1.id,
          ownedRequesterBotId: bot2.id,
          incoming: true,
        }),
      ]),
    );

    // 2. Input validation: requestVersion must be a positive PG int32
    for (const badVersion of [undefined, 0, 1.5, 2_147_483_648, "2"]) {
      expect(
        (
          await call("messaging/connections/respond", {
            connectionId: incomingPending.id,
            requestVersion: badVersion,
            accept: true,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call("messaging/connections/revoke", {
            connectionId: incomingPending.id,
            requestVersion: badVersion,
          })
        ).status,
      ).toBe(400);
    }

    // Requester cannot respond to outgoing request; stale requestVersion returns 404
    expect(
      (
        await call("messaging/connections/respond", {
          connectionId: outgoingPending.id,
          requestVersion: 1,
          accept: true,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("messaging/connections/respond", {
          connectionId: incomingPending.id,
          requestVersion: 1,
          accept: true,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("messaging/connections/revoke", {
          connectionId: incomingPending.id,
          requestVersion: 1,
        })
      ).status,
    ).toBe(404);

    // 3. respond accept=true records responseVersion, replaces prior confirmation row, enqueues deliver; decline sends no confirmation
    await prisma.messagingOutbound.create({
      data: {
        idempotencyKey: `command:connected:${incomingPending.id}`,
        kind: "dm",
        identityId: peerId.id,
        body: "stale confirmation",
      },
    });
    const accepted = await call("messaging/connections/respond", {
      connectionId: incomingPending.id,
      requestVersion: 2,
      accept: true,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.json).toMatchObject({
      id: incomingPending.id,
      status: "approved",
      requestVersion: 2,
    });
    expect(accepted.json).not.toHaveProperty("responseVersion");
    expect(
      await prisma.agentConnection.findUniqueOrThrow({ where: { id: incomingPending.id } }),
    ).toMatchObject({
      status: "approved",
      responseVersion: 2,
    });
    const confirmDm = await prisma.messagingOutbound.findUniqueOrThrow({
      where: { idempotencyKey: `command:connected:${incomingPending.id}` },
    });
    expect(confirmDm.body).toContain("accepted");
    expect(confirmDm.identityId).toBe(peerId.id);
    expect(enqueue).toHaveBeenCalledTimes(1);

    // Decline path sends NO requester confirmation
    const declBot = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: secondSpaceId,
      name: "DeclPeer",
    });
    await seedIdentity(declBot);
    const declConn = await prisma.agentConnection.create({
      data: {
        requesterBotId: declBot.id,
        targetBotId: bot1.id,
        status: "pending",
        requestVersion: 1,
      },
    });
    enqueue.mockClear();
    const declined = await call("messaging/connections/respond", {
      connectionId: declConn.id,
      requestVersion: 1,
      accept: false,
    });
    expect(declined.status).toBe(200);
    expect(
      await prisma.agentConnection.findUniqueOrThrow({ where: { id: declConn.id } }),
    ).toMatchObject({
      status: "declined",
      responseVersion: 1,
    });
    expect(
      await prisma.messagingOutbound.findUnique({
        where: { idempotencyKey: `command:connected:${declConn.id}` },
      }),
    ).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();

    // 4. revoke atomically revokes + cancels pending AND claimed-but-undelivered invites, preserving delivered invites
    const pendingInvKey = `connect:${bot1.id}:${peerBot.id}`;
    await prisma.messagingOutbound.create({
      data: {
        idempotencyKey: pendingInvKey,
        kind: "dm",
        identityId: peerId.id,
        body: "claimed",
        status: "sent",
        providerHandle: null,
      },
    });
    const deliveredOtherKey = `connect:${bot1.id}:${peerBot.id}-delivered-${suffix}`;
    await prisma.messagingOutbound.create({
      data: {
        idempotencyKey: deliveredOtherKey,
        kind: "dm",
        identityId: peerId.id,
        body: "delivered",
        status: "sent",
        providerHandle: "h-del",
      },
    });
    const revoked = await call("messaging/connections/revoke", {
      connectionId: outgoingPending.id,
      requestVersion: 1,
    });
    expect(revoked.status).toBe(200);
    expect(
      await prisma.agentConnection.findUniqueOrThrow({ where: { id: outgoingPending.id } }),
    ).toMatchObject({
      status: "revoked",
      revocationVersion: 1,
    });
    const listedAfterRevoke = await call("messaging/connections/list");
    expect(listedAfterRevoke.status).toBe(200);
    expect(listedAfterRevoke.json).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: outgoingPending.id,
          status: "revoked",
          peerBotName: "agent",
          peerOwnerLabel: "owner",
          incoming: false,
        }),
      ]),
    );
    expect(
      await prisma.messagingOutbound.findUnique({ where: { idempotencyKey: pendingInvKey } }),
    ).toBeNull();
    expect(
      await prisma.messagingOutbound.findUnique({ where: { idempotencyKey: deliveredOtherKey } }),
    ).not.toBeNull();

    // 5. Real-PG CAS races: concurrent revoke or version bump between findFirst and $transaction fails with 404 & leaves state intact
    const racePeer = await seedBot({
      ownerUserId: peerUserId,
      targetSpaceId: secondSpaceId,
      name: "RacePeer",
    });
    await seedIdentity(racePeer);
    const raceRespondConn = await prisma.agentConnection.create({
      data: {
        requesterBotId: racePeer.id,
        targetBotId: bot1.id,
        status: "pending",
        requestVersion: 1,
      },
    });
    const raceRespond = await makeRouter({
      prismaOverride: withPreTx(async () => {
        await prisma.agentConnection.update({
          where: { id: raceRespondConn.id },
          data: { status: "revoked", revocationVersion: 1 },
        });
      }),
    }).call("messaging/connections/respond", {
      connectionId: raceRespondConn.id,
      requestVersion: 1,
      accept: true,
    });
    expect(raceRespond.status).toBe(404);
    expect(
      await prisma.agentConnection.findUniqueOrThrow({ where: { id: raceRespondConn.id } }),
    ).toMatchObject({
      status: "revoked",
      responseVersion: null,
    });
    expect(
      await prisma.messagingOutbound.findUnique({
        where: { idempotencyKey: `command:connected:${raceRespondConn.id}` },
      }),
    ).toBeNull();

    const raceRevokeConn = await prisma.agentConnection.create({
      data: {
        requesterBotId: bot2.id,
        targetBotId: racePeer.id,
        status: "approved",
        requestVersion: 1,
        responseVersion: 1,
      },
    });
    const newInviteKey = `connect:${bot2.id}:${racePeer.id}`;
    const raceRevoke = await makeRouter({
      prismaOverride: withPreTx(async () => {
        await prisma.agentConnection.update({
          where: { id: raceRevokeConn.id },
          data: { status: "revoked", revocationVersion: 1 },
        });
        await prisma.agentConnection.update({
          where: { id: raceRevokeConn.id },
          data: { status: "pending" }, // PG trigger bumps requestVersion to 2
        });
        await prisma.messagingOutbound.create({
          data: {
            idempotencyKey: newInviteKey,
            kind: "dm",
            identityId: peerId.id,
            body: "v2 invite",
            status: "pending",
          },
        });
      }),
    }).call("messaging/connections/revoke", {
      connectionId: raceRevokeConn.id,
      requestVersion: 1,
    });
    expect(raceRevoke.status).toBe(404);
    expect(
      await prisma.agentConnection.findUniqueOrThrow({ where: { id: raceRevokeConn.id } }),
    ).toMatchObject({
      status: "pending",
      requestVersion: 2,
    });
    expect(
      await prisma.messagingOutbound.findUnique({ where: { idempotencyKey: newInviteKey } }),
    ).not.toBeNull();
    await prisma.messagingOutbound.deleteMany({
      where: { idempotencyKey: { in: [newInviteKey, `command:connected:${incomingPending.id}`] } },
    });
  });
});
