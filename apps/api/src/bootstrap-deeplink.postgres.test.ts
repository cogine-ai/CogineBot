import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor, AppBootstrap, Bot, Group } from "@rakazo/contracts";
import { runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discardBotIntroFromCreate } from "../../../packages/testkit/src/discard-bot-intro.js";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;
const origin = "http://127.0.0.1:5173";

describePostgres("cross-Space bootstrap deep links", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let ownerCookie: string;
  let memberCookie: string;
  let outsiderCookie: string;
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let spaceAId: string;
  let spaceBId: string;
  let spaceCId: string;
  let botA: Bot;
  let botB: Bot;
  let archivedBotB: Bot;
  let privateMemberBotB: Bot;
  let restrictedMemberBotB: Bot;
  let sharedChatBotB: Bot;
  let privateOtherBotB: Bot;
  let groupB: Group;
  let archivedGroupB: Group;
  let degradedGroupB: Group;
  let botC: Bot;
  let groupC: Group;

  const request = (
    procedure: string,
    input: unknown = {},
    cookie = ownerCookie,
    spaceId?: string,
  ) =>
    handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        cookie,
        ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
      },
      body: JSON.stringify({ json: input }),
    });

  async function call<T>(
    procedure: string,
    input: unknown = {},
    cookie = ownerCookie,
    spaceId?: string,
  ) {
    const response = await request(procedure, input, cookie, spaceId);
    const body = (await response.json()) as { json: T };
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body.json;
  }

  async function signup(label: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `${label}-${randomUUID()}@example.test`,
        password: "offline-password-123",
        name: label,
      }),
    });
    expect(response.ok).toBe(true);
    return sessionCookieHeader(response);
  }

  async function createQuietBot(
    name: string,
    cookie = ownerCookie,
    spaceId = spaceAId,
    audience?: "personal" | "everyone" | "selected",
  ) {
    const bot = await call<Bot>(
      "bots/create",
      { name, ...(audience ? { audience } : {}) },
      cookie,
      spaceId,
    );
    if (audience === "everyone" || audience === "selected") return bot;
    return discardBotIntroFromCreate(handles, cookie, "bots/create", bot);
  }

  async function addGuestToSpace(spaceId: string, userId: string) {
    const space = await handles.prisma.space.findUniqueOrThrow({ where: { id: spaceId } });
    await handles.prisma.member.upsert({
      where: {
        organizationId_userId: { organizationId: space.organizationId, userId },
      },
      create: {
        id: randomUUID(),
        organizationId: space.organizationId,
        userId,
        role: "guest",
        createdAt: new Date(),
      },
      update: {},
    });
    await handles.prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId, userId } },
      create: {
        id: randomUUID(),
        organizationId: space.organizationId,
        spaceId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
      update: { role: "member" },
    });
  }

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "bootstrap-deeplink-"));
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      encryptionKey: "offline-bootstrap-deeplink-key",
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin: origin,
      authUrl: origin,
    });

    ownerCookie = await signup("owner");
    owner = await call<Actor>("me", {}, ownerCookie);
    memberCookie = await signup("member");
    member = await call<Actor>("me", {}, memberCookie);
    outsiderCookie = await signup("outsider");
    outsider = await call<Actor>("me", {}, outsiderCookie);

    spaceAId = owner.spaceId;
    const spaceB = await call<{ id: string }>(
      "spaces/create",
      { name: "Space B" },
      ownerCookie,
      spaceAId,
    );
    spaceBId = spaceB.id;
    spaceCId = outsider.spaceId;

    await addGuestToSpace(spaceBId, member.userId);

    botA = await createQuietBot("Chief A", ownerCookie, spaceAId);
    botB = await createQuietBot("Bot B", ownerCookie, spaceBId);
    const botB2 = await createQuietBot("Bot B2", ownerCookie, spaceBId);
    archivedBotB = await createQuietBot("Archived Bot B", ownerCookie, spaceBId);
    const degradedMemberBot = await createQuietBot("Degraded Member", ownerCookie, spaceBId);

    groupB = await call<Group>(
      "groups/create",
      { name: "Group B", botIds: [botB.id, botB2.id] },
      ownerCookie,
      spaceBId,
    );
    archivedGroupB = await call<Group>(
      "groups/create",
      { name: "Archived Group B", botIds: [botB.id, botB2.id] },
      ownerCookie,
      spaceBId,
    );
    degradedGroupB = await call<Group>(
      "groups/create",
      { name: "Degraded Group B", botIds: [botB.id, degradedMemberBot.id] },
      ownerCookie,
      spaceBId,
    );
    await call("groups/archive", { groupId: archivedGroupB.id }, ownerCookie, spaceBId);
    await call("bots/archive", { botId: archivedBotB.id }, ownerCookie, spaceBId);
    await call("bots/archive", { botId: degradedMemberBot.id }, ownerCookie, spaceBId);

    privateMemberBotB = await createQuietBot("Team Private B", ownerCookie, spaceBId, "everyone");
    restrictedMemberBotB = await createQuietBot(
      "Restricted Team B",
      ownerCookie,
      spaceBId,
      "selected",
    );
    sharedChatBotB = await createQuietBot("Shared Chat B", ownerCookie, spaceBId, "everyone");
    await runAsSystem("configure bootstrap deeplink fixture", async () => {
      await handles.prisma.bot.update({
        where: { id: sharedChatBotB.id },
        data: { sharedChat: true },
      });
      await handles.prisma.bot.update({
        where: { id: privateMemberBotB.id },
        data: { sharedChat: false },
      });
      // Seed a private message on owner's thread for privateMemberBotB so we can verify isolation.
      const ownerThread = await handles.prisma.thread.findFirstOrThrow({
        where: { botId: privateMemberBotB.id },
        select: { id: true },
      });
      privateMemberBotB = { ...privateMemberBotB, threadId: ownerThread.id };
      await handles.prisma.message.create({
        data: {
          threadId: ownerThread.id,
          seq: 999,
          role: "bot",
          blocks: [{ type: "text", text: "owner-private-secret" }],
        },
      });
    });
    privateOtherBotB = await createQuietBot("Owner Only B", ownerCookie, spaceBId, "personal");

    botC = await createQuietBot("Secret C", outsiderCookie, spaceCId);
    const botC2 = await createQuietBot("Secret C2", outsiderCookie, spaceCId);
    groupC = await call<Group>(
      "groups/create",
      { name: "Secret Group C", botIds: [botC.id, botC2.id] },
      outsiderCookie,
      spaceCId,
    );
  });

  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("resolves an owned bot deep link into Space B while the active Space header is Space A", async () => {
    const result = await call<AppBootstrap>(
      "bootstrap",
      { botId: botB.id, includeRunActivity: true },
      ownerCookie,
      spaceAId,
    );
    expect(result.me.spaceId).toBe(spaceBId);
    expect(result.bots.some((bot) => bot.id === botB.id)).toBe(true);
    expect(result.thread?.botId).toBe(botB.id);
    expect(result.bots.some((bot) => bot.id === botA.id)).toBe(false);
  });

  it("resolves an owned group deep link into Space B while the active Space header is Space A", async () => {
    const result = await call<AppBootstrap>(
      "bootstrap",
      { groupId: groupB.id, includeRunActivity: true },
      ownerCookie,
      spaceAId,
    );
    expect(result.me.spaceId).toBe(spaceBId);
    expect(result.groups.some((group) => group.id === groupB.id)).toBe(true);
    expect(result.thread).toBeNull();
  });

  it("falls back opaquely to Space A for unauthorized Space C, archived, degraded, and missing IDs", async () => {
    const missingBot = await call<AppBootstrap>(
      "bootstrap",
      { botId: "nonexistent-bot-id" },
      ownerCookie,
      spaceAId,
    );
    expect(missingBot.me.spaceId).toBe(spaceAId);
    expect(missingBot.thread?.botId).toBe(botA.id);

    const missingGroup = await call<AppBootstrap>(
      "bootstrap",
      { groupId: "nonexistent-group-id" },
      ownerCookie,
      spaceAId,
    );
    expect(missingGroup.me.spaceId).toBe(spaceAId);
    expect(missingGroup.thread).toBeNull();

    for (const input of [{ botId: botC.id }, { botId: archivedBotB.id }]) {
      const result = await call<AppBootstrap>("bootstrap", input, ownerCookie, spaceAId);
      expect(result.me.spaceId).toBe(spaceAId);
      expect(result.thread?.botId).toBe(botA.id);
      expect(result.bots.map((bot) => bot.id)).toEqual(missingBot.bots.map((bot) => bot.id));
      expect(result.groups.map((group) => group.id)).toEqual(
        missingBot.groups.map((group) => group.id),
      );
    }

    for (const input of [
      { groupId: groupC.id },
      { groupId: archivedGroupB.id },
      { groupId: degradedGroupB.id },
    ]) {
      const result = await call<AppBootstrap>("bootstrap", input, ownerCookie, spaceAId);
      expect(result.me.spaceId).toBe(spaceAId);
      expect(result.thread).toBeNull();
      expect(result.bots.map((bot) => bot.id)).toEqual(missingGroup.bots.map((bot) => bot.id));
      expect(result.groups.map((group) => group.id)).toEqual(
        missingGroup.groups.map((group) => group.id),
      );
    }
  });

  it("resolves accessible team and member bots for a guest in another org without leaking private state", async () => {
    const memberHome = await call<AppBootstrap>(
      "bootstrap",
      { botId: restrictedMemberBotB.id },
      memberCookie,
      member.spaceId,
    );
    expect(memberHome.me.spaceId).toBe(member.spaceId);

    const privateOther = await call<AppBootstrap>(
      "bootstrap",
      { botId: privateOtherBotB.id },
      memberCookie,
      member.spaceId,
    );
    expect(privateOther.me.spaceId).toBe(member.spaceId);

    const memberPrivate = await call<AppBootstrap>(
      "bootstrap",
      { botId: privateMemberBotB.id },
      memberCookie,
      member.spaceId,
    );
    expect(memberPrivate.me.spaceId).toBe(spaceBId);
    expect(memberPrivate.thread?.botId).toBe(privateMemberBotB.id);
    expect(memberPrivate.thread?.memberGrant).toBeTruthy();
    expect(memberPrivate.thread?.threadId).not.toBe(privateMemberBotB.threadId);
    expect(JSON.stringify(memberPrivate.thread?.messages ?? [])).not.toContain(
      "owner-private-secret",
    );

    const shared = await call<AppBootstrap>(
      "bootstrap",
      { botId: sharedChatBotB.id },
      memberCookie,
      member.spaceId,
    );
    expect(shared.me.spaceId).toBe(spaceBId);
    expect(shared.thread?.botId).toBe(sharedChatBotB.id);
    expect(shared.thread?.sharedChat).toBe(true);
  });
});
