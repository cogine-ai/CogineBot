import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import {
  routineRetryJob,
  runQuotaResumeJob,
  SandboxUnavailableError,
  skillTeachingExpireJobKey,
  WorkspaceTooLargeError,
} from "@rakazo/adapter-kit";
import {
  BoxSandboxProvider,
  ComputerScreenUnavailableError,
  CreateOSSandboxProvider,
  createJobReconciler,
  DaytonaSandboxProvider,
  DockerSandboxProvider,
  E2BSandboxProvider,
  expireComputerControl,
  FakeSandboxProvider,
  LocalAgentHomeStore,
  localArtifactPath,
  parseRecording,
  piSessionsRoot,
  piSessionUserRoot,
  provisionComputer,
  publishComputerPowerStatus,
  reconcileMemberComputers,
  refreshStaleBoot,
  UnavailableModelForAuthError,
} from "@rakazo/adapters";
import type {
  Actor,
  Bot,
  BotAudience,
  ChangeAudience,
  ComputerStatus,
  Group,
  SpaceCollaborationPolicy,
  SpaceInvitation,
  SpaceMembers,
  SpaceNavigation,
  TeamMemory,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  ATTACHMENT_MAX_COUNT,
  RUN_QUOTA_WAIT_MAX_MS,
  runQuotaWaitStateSchema,
} from "@rakazo/contracts";
import { buildPlaybookFromRecording } from "@rakazo/core";
import { containerNameFor } from "@rakazo/core/node/desktop-runtime";
import { SCREEN_TARGET_ENDPOINT } from "@rakazo/core/node/screen-capability";
import type { Prisma } from "@rakazo/db";
import {
  createThreadEvents,
  hasUnconfirmedComputerStops,
  IsolationError,
  lockMemberGrant,
  prepareMemberChatsForBotDeletion,
  RetainedChatError,
  requiresTeamAccess,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { notifyWorkspaceSaveChanged } from "../../../packages/adapters/src/computer-save-status.js";
import { runNotificationsEnabled } from "../../../packages/adapters/src/executor.js";
import { ExpoPushProvider } from "../../../packages/adapters/src/expo-push.js";
import {
  ModelProviderRunError,
  ModelQuotaWaitError,
  TransientModelError,
} from "../../../packages/adapters/src/model-output-recovery.js";
import { discardBotIntroFromCreate } from "../../../packages/testkit/src/discard-bot-intro.js";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import { createApp } from "./app.js";
import { resolveChatTarget, sendThreadMessage } from "./thread-target.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL
    ? describe.sequential
    : describe.skip;
const origin = "http://127.0.0.1:5173";
const screenProxySecret = "offline-collaboration-screen-proxy-key";

describePostgres("Space collaboration through authenticated application HTTP", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let ownerCookie: string;
  let memberCookie: string;
  let owner: Actor;
  let member: Actor;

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
  async function signup() {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `${randomUUID()}@example.test`,
        password: "offline-password-123",
        name: "Collaboration fixture",
      }),
    });
    expect(response.ok).toBe(true);
    return sessionCookieHeader(response);
  }
  function eraseAccount(cookie: string) {
    return handles.app.request("/api/auth/delete-user", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ password: "offline-password-123" }),
    });
  }
  async function currentPolicy(cookie = ownerCookie) {
    const navigation = await call<SpaceNavigation>("spaces/list", {}, cookie, owner.spaceId);
    const space = navigation.spaces.find((candidate) => candidate.id === owner.spaceId);
    expect(space).toBeDefined();
    return space!;
  }
  async function closeCollaboration() {
    const policy = await currentPolicy();
    await call("spaces/update", {
      spaceId: owner.spaceId,
      allowBotCollaboration: false,
      expectedCollaborationRevision: policy.collaborationRevision,
    });
  }
  async function createQuietBot(name: string) {
    const bot = await call<Bot>("bots/create", { name });
    return discardBotIntroFromCreate(handles, ownerCookie, "bots/create", bot);
  }
  async function expectCompleted(runIds: string[]) {
    await expect
      .poll(
        () =>
          handles.prisma.run.findMany({
            where: { id: { in: runIds } },
            select: { status: true, error: true },
          }),
        { timeout: 10_000 },
      )
      .toEqual(runIds.map(() => ({ status: "completed", error: null })));
  }
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "space-collaboration-app-"));
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      encryptionKey: "offline-collaboration-fixture-key",
      screenProxySecret,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      signupAllowlist: "",
      webOrigin: origin,
      authUrl: origin,
    });
    ownerCookie = await signup();
    owner = await call<Actor>("me");
    memberCookie = await signup();
    member = await call<Actor>("me", {}, memberCookie);
    await addMember(member.userId);
  });
  async function addMember(userId: string, role = "owner") {
    const space = await handles.prisma.space.findUniqueOrThrow({ where: { id: owner.spaceId } });
    if (
      !(await handles.prisma.member.findFirst({
        where: { organizationId: space.organizationId, userId },
      }))
    ) {
      await handles.prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: space.organizationId,
          userId,
          role,
          createdAt: new Date(),
        },
      });
    }
    await handles.prisma.spaceMember.upsert({
      where: { spaceId_userId: { spaceId: space.id, userId } },
      create: {
        id: randomUUID(),
        spaceId: space.id,
        organizationId: space.organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      },
      update: { role: "member" },
    });
    await handles.prisma.session.updateMany({
      where: { userId },
      data: { activeOrganizationId: space.organizationId },
    });
  }
  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("shares the last daily invitation across concurrent requests in different Spaces", async () => {
    const cookie = await signup();
    const inviter = await call<Actor>("me", {}, cookie);
    const other = await call<{ id: string }>("spaces/create", { name: "Other" }, cookie);
    const { organizationId } = await handles.prisma.space.findUniqueOrThrow({
      where: { id: inviter.spaceId },
      select: { organizationId: true },
    });
    await handles.prisma.invitation.createMany({
      data: Array.from({ length: 99 }, () => ({
        id: randomUUID(),
        organizationId,
        spaceId: inviter.spaceId,
        inviterId: inviter.userId,
        status: "pending",
        email: "",
        expiresAt: new Date(Date.now() + 86_400_000),
      })),
    });
    const responses = await Promise.all(
      [inviter.spaceId, other.id].map((spaceId) => request("spaces/invite", { spaceId }, cookie)),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 429]);
  });

  it.each(["before", "during"] as const)(
    "serializes a Space owner's restore %s the maintainer's dedicated computer stop",
    async (timing) => {
      const { spaceId } = owner;
      const { id: botId } = await call<Bot>(
        "bots/create",
        { name: "Planner", computerMode: "dedicated", audience: "everyone" },
        memberCookie,
        spaceId,
      );
      const { computerId } = await handles.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
      await handles.prisma.computer.update({
        where: { id: computerId! },
        data: { kind: "fake", providerRef: randomUUID(), state: "running", restorePending: true },
      });
      const routine = await handles.prisma.routine.create({
        data: {
          spaceId,
          userId: member.userId,
          botId,
          name: "Daily",
          prompt: "Plan",
          crons: [],
          active: true,
        },
      });
      const restore = () => request("bots/restore", { botId }, ownerCookie, spaceId);
      let status: number | undefined;
      const cancel = vi.spyOn(handles.jobs, "cancel").mockImplementation(async (key) => {
        if (timing === "before" && key === `routine:${routine.id}`)
          status = (await restore()).status;
      });
      const stop = vi.spyOn(handles.sandbox, "stop").mockImplementation(async () => {
        if (timing === "during") status = (await restore()).status;
      });
      try {
        await call("bots/archive", { botId }, memberCookie, spaceId);
        if (timing === "before") {
          expect(status).toBe(200);
          expect(stop).not.toHaveBeenCalled();
        } else {
          expect(status).toBe(409);
          expect(stop).toHaveBeenCalledOnce();
          expect((await restore()).status).toBe(200);
        }
        expect(
          await handles.prisma.bot.findUniqueOrThrow({
            where: { id: botId },
            include: { computer: true },
          }),
        ).toMatchObject({
          archivedAt: null,
          computer: { state: timing === "before" ? "running" : "stopped" },
        });
      } finally {
        cancel.mockRestore();
        stop.mockRestore();
      }
    },
  );

  it("revokes a departing member's screen and retains a failed provider release for retry", async () => {
    const cookie = await signup();
    const { userId } = await call<Actor>("me", {}, cookie);
    const { spaceId } = owner;
    await addMember(userId, "member");
    const { id: botId } = await call<Bot>(
      "bots/create",
      { name: "Planner", audience: "everyone" },
      cookie,
      spaceId,
    );
    const { computerId } = await handles.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    const lease = randomUUID();
    const computer = await handles.prisma.computer.update({
      where: { id: computerId! },
      data: {
        kind: "fake",
        providerRef: randomUUID(),
        state: "running",
        controlHolder: "user",
        controlLeaseId: lease,
        controlBotId: botId,
        executionBotId: botId,
        controlLeaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const control = vi
      .spyOn(handles.sandbox, "setScreenControl")
      .mockRejectedValueOnce(new Error("offline"));
    try {
      await call("spaces/removeMember", { spaceId, userId });
      expect(control).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef: computer.providerRef }),
        false,
        expect.objectContaining({ spaceId, userId }),
        lease,
      );
      const read = () => handles.prisma.computer.findUniqueOrThrow({ where: { id: computer.id } });
      expect(await read()).toMatchObject({
        controlHolder: "none",
        controlBotId: null,
        controlLeaseExpiresAt: null,
        controlLeaseId: lease,
        controlFence: computer.controlFence + 1,
      });
      await call("bots/archive", { botId });
      expect(await read()).toMatchObject({ executionBotId: null, controlLeaseId: lease });
      const deps = { ...handles, events: createThreadEvents(handles.prisma) };
      expect(await expireComputerControl(deps, computer.id, lease)).toBe(true);
      expect((await read()).controlLeaseId).toBeNull();
    } finally {
      control.mockRestore();
    }
  });

  it("redeems a forwarded link once without adding the guest to the default Space", async () => {
    const { id: spaceId } = await call<{ id: string }>("spaces/create", { name: "Studio" });
    const invite = async () =>
      (await call<{ link: string }>("spaces/invite", { spaceId })).link.split("#/join/")[1]!;
    const old = await invite();
    await call("spaces/cancelInvites", { spaceId });
    const a = await signup(),
      b = await signup();
    expect((await request("spaces/join", { token: old }, a)).ok).toBe(false);
    const token = await invite();
    expect(await call<SpaceInvitation>("spaces/invitation", { token }, a)).toMatchObject({
      name: "Studio",
      joined: false,
    });
    const responses = await Promise.all(
      [a, b].map((cookie) => request("spaces/join", { token }, cookie)),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404]);
    const cookie = responses[0]!.ok ? a : b;
    expect(await requiresTeamAccess(handles.prisma)).toBe(true);
    const guest = await call<Actor>("me", {}, cookie);
    const nav = await call<SpaceNavigation>("spaces/list", {}, cookie);
    expect(nav.spaces.map((s) => s.id).sort()).toEqual([guest.spaceId, spaceId].sort());
    const visiting = await call<SpaceNavigation>("spaces/list", {}, cookie, spaceId);
    expect(visiting.current.id).toBe(spaceId);
    expect(visiting.spaces.map((s) => s.id).sort()).toEqual([guest.spaceId, spaceId].sort());
    expect((await request("spaces/members", { spaceId: owner.spaceId }, cookie)).status).toBe(404);
    expect((await request("spaces/invite", { spaceId }, cookie, spaceId)).ok).toBe(false);
    expect((await request("spaces/create", { name: "Unexpected" }, cookie, spaceId)).ok).toBe(
      false,
    );
    expect(
      (await request("spaces/removeMember", { spaceId, userId: owner.userId }, cookie, spaceId)).ok,
    ).toBe(false);
    const target = {
      spaceId,
      botId: (
        await call<Bot>("bots/create", { name: "Support", audience: "everyone" }, cookie, spaceId)
      ).id,
    };
    const own = await call<ThreadSnapshot>("threads/get", { botId: target.botId }, cookie, spaceId);
    const shared = await call<ThreadSnapshot>(
      "threads/get",
      { botId: target.botId },
      ownerCookie,
      spaceId,
    );
    expect(own.threadId).toBe(shared.threadId);
    expect(own.memberGrant).not.toBe(shared.memberGrant);
    const local = await call<Bot>("bots/create", { name: "Personal" }, ownerCookie, spaceId);
    const computers = await handles.prisma.bot.findMany({
      where: { id: { in: [local.id, target.botId] } },
      select: { computer: true },
    });
    expect(new Set(computers.map((b) => b.computer!.homeKey)).size).toBe(2);
    const before = await call<BotAudience>("bots/audience", target, ownerCookie, spaceId);
    expect(before.maintainerId).toBe(guest.userId);
    await call(
      "bots/update",
      { botId: target.botId, instructions: "Personal draft", expectedInstructions: "" },
      cookie,
      spaceId,
    );
    expect(await call<BotAudience>("bots/audience", target, ownerCookie, spaceId)).toMatchObject({
      revision: before.revision,
      profile: { instructions: "" },
    });
    expect(
      (
        await request(
          "bots/changeAudience",
          {
            ...target,
            revision: (
              await call<BotAudience>("bots/audience", target, ownerCookie, spaceId)
            ).revision,
            change: { kind: "audience", audience: "selected" },
          },
          ownerCookie,
          spaceId,
        )
      ).status,
    ).toBe(409);
    await call("spaces/removeMember", { spaceId, userId: guest.userId }, cookie, spaceId);
    expect((await request("threads/get", { botId: target.botId }, cookie, spaceId)).ok).toBe(false);
    const after = await call<BotAudience>("bots/audience", target, ownerCookie, spaceId);
    expect(after.maintainerId).toBe(owner.userId);
    await call(
      "bots/changeAudience",
      {
        ...target,
        revision: after.revision,
        change: { kind: "definition", profile: { ...after.profile, name: "New team name" } },
      },
      ownerCookie,
      spaceId,
    );
    expect((await call<Bot>("bots/get", { botId: target.botId }, ownerCookie, spaceId)).name).toBe(
      "New team name",
    );
    expect((await handles.prisma.bot.findUniqueOrThrow({ where: { id: target.botId } })).name).toBe(
      "Support",
    );
    expect(
      (await call<ThreadSnapshot>("threads/get", { botId: target.botId }, ownerCookie, spaceId))
        .threadId,
    ).toBe(shared.threadId);
    const botId = target.botId;
    await call("bots/archive", { botId }, ownerCookie, spaceId);
    expect(
      (await call<SpaceMembers>("spaces/members", { spaceId }, ownerCookie, spaceId)).managedBots,
    ).toContainEqual(expect.objectContaining({ botId, archived: true, name: "New team name" }));
    const next = await invite();
    await call("spaces/join", { token: next }, cookie);
    expect((await request("bots/restore", { botId }, cookie, spaceId)).status).toBe(403);
    await call("bots/restore", { botId }, ownerCookie, spaceId);
    expect(await call<BotAudience>("bots/audience", target, ownerCookie, spaceId)).toMatchObject({
      paused: true,
      maintainerId: owner.userId,
    });
    expect((await request("bots/audience", target, cookie, spaceId)).status).toBe(404);
    expect((await request("bots/archive", { botId: target.botId }, cookie, spaceId)).status).toBe(
      403,
    );
    expect(
      (await call<ThreadSnapshot>("threads/get", { botId: target.botId }, cookie, spaceId))
        .threadId,
    ).toBe((await handles.prisma.thread.findUniqueOrThrow({ where: { botId } })).id);
    expect(
      (await call<BotAudience>("bots/audience", target, ownerCookie, spaceId)).profile.name,
    ).toBe("New team name");
  }, 30000);

  it("assigns a colleague atomically, checks revisions and revokes only the removed member", async () => {
    const { id: spaceId } = await call<{ id: string }>("spaces/create", { name: "Design" });
    const roster = () => call<SpaceMembers>("spaces/members", { spaceId });
    expect((await roster()).colleagues.map((p) => p.userId)).toContain(member.userId);
    const target = {
      spaceId,
      botId: (
        await call<Bot>(
          "bots/create",
          { name: "Planner", computerMode: "dedicated", audience: "everyone" },
          ownerCookie,
          spaceId,
        )
      ).id,
    };
    const before = await call<BotAudience>("bots/audience", target, ownerCookie, spaceId);
    expect(before.spaceRole).toBe("editor");
    const change = (previous: BotAudience, change: ChangeAudience["change"]) =>
      call<BotAudience>(
        "bots/changeAudience",
        { ...target, revision: previous.revision, change },
        ownerCookie,
        spaceId,
      );
    expect(before.sharedChat).toBe(true);
    const privateChats = await change(before, { kind: "mode", sharedChat: false });
    const assigned = await change(privateChats, { kind: "assign", userId: member.userId });
    expect(assigned.spaceRole).toBe("user");
    expect((await request("bots/audience", target, memberCookie, spaceId)).ok).toBe(false);
    expect(
      (
        await request(
          "bots/changeAudience",
          { ...target, revision: before.revision, change: { kind: "pause" } },
          ownerCookie,
          spaceId,
        )
      ).status,
    ).toBe(409);
    const open = () =>
      call<ThreadSnapshot>("threads/get", { botId: target.botId }, memberCookie, spaceId);
    const first = await open();
    const selected = await change(assigned, { kind: "audience", audience: "selected" });
    expect((await request("threads/get", { botId: target.botId }, memberCookie, spaceId)).ok).toBe(
      false,
    );
    const added = await change(selected, { kind: "add", userId: member.userId });
    const next = await open();
    expect(next.threadId).toBe(first.threadId);
    expect(next.memberGrant).not.toBe(first.memberGrant);
    const other = await signup();
    const token = (await call<{ link: string }>("spaces/invite", { spaceId })).link.split(
      "#/join/",
    )[1];
    await call("spaces/join", { token }, other);
    const otherId = (await call<Actor>("me", {}, other)).userId;
    const refreshed = await call<BotAudience>("bots/audience", target, ownerCookie, spaceId);
    expect(refreshed.revision).not.toBe(added.revision);
    const both = await change(refreshed, { kind: "add", userId: otherId });
    const otherThread = await call<ThreadSnapshot>(
      "threads/get",
      { botId: target.botId },
      other,
      spaceId,
    );
    await change(both, { kind: "remove", userId: member.userId });
    expect((await request("threads/get", { botId: target.botId }, memberCookie, spaceId)).ok).toBe(
      false,
    );
    expect(
      (await call<ThreadSnapshot>("threads/get", { botId: target.botId }, other, spaceId))
        .memberGrant,
    ).toBe(otherThread.memberGrant);
  }, 30000);

  it("persists the personal roster order when its creator also owns a shared chat", async () => {
    const { id: spaceId } = await call<{ id: string }>("spaces/create", { name: "Planning" });
    const inSpace = <T>(procedure: string, input = {}) =>
      call<T>(procedure, input, ownerCookie, spaceId);
    const first = await inSpace<Bot>("bots/create", { name: "Personal" });
    const shared = await inSpace<Bot>("bots/create", { name: "Team", audience: "everyone" });
    const last = await inSpace<Bot>("bots/create", { name: "Personal assistant" });
    const list = () => inSpace<Bot[]>("bots/list");
    const roster = await list();
    expect(roster.find((bot) => bot.id === shared.id)?.chatAccess?.kind).toBe("member");
    const botIds = roster.filter((bot) => bot.chatAccess?.kind !== "member").map((bot) => bot.id);
    expect(botIds).toEqual([first.id, last.id]);
    await inSpace("bots/reorder", { botIds: [last.id, first.id] });
    expect((await list()).map((bot) => bot.id)).toEqual([last.id, first.id, shared.id]);
    expect((await request("bots/reorder", { botIds: [last.id] }, ownerCookie, spaceId)).ok).toBe(
      false,
    );
  });

  it("keeps one shared history with sender grants, private histories and independently editable notes", async () => {
    const { id: spaceId } = await call<{ id: string }>("spaces/create", { name: "Studio" });
    const token = (await call<{ link: string }>("spaces/invite", { spaceId })).link.split(
      "#/join/",
    )[1];
    await call("spaces/join", { token }, memberCookie);
    const ownerCall = <T>(procedure: string, input: unknown) =>
      call<T>(procedure, input, ownerCookie, spaceId);
    const memberCall = <T>(procedure: string, input: unknown) =>
      call<T>(procedure, input, memberCookie, spaceId);
    const bot = await ownerCall<Bot>("bots/create", {
      name: "Guide",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const botId = bot.id,
      target = { spaceId, botId };
    const open = (cookie: string) =>
      call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
    const change = async (change: ChangeAudience["change"]) => {
      const { revision, hasHistory, hasMemory } = await ownerCall<BotAudience>(
        "bots/audience",
        target,
      );
      return ownerCall<BotAudience>("bots/changeAudience", {
        ...target,
        change,
        revision,
        existingContent: hasHistory ? "history" : hasMemory ? "memory" : undefined,
      });
    };
    const [a, b] = await Promise.all([open(ownerCookie), open(memberCookie)]);
    expect(a.threadId).toBe(b.threadId);
    expect(a.memberGrant).not.toBe(b.memberGrant);
    expect(a.messages).toHaveLength(0);
    const upload = {
      botId,
      name: "guide.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("checklist").toString("base64"),
    };
    const file = await memberCall<{ id: string }>("artifacts/create", {
      ...upload,
      memberGrant: b.memberGrant,
    });
    const sent = await memberCall<{ runId: string }>("threads/send", {
      botId,
      text: "Remember orientation starts on Mondays",
      memberGrant: b.memberGrant,
      clientNonce: randomUUID(),
    });
    await expectCompleted([sent.runId]);
    expect(await handles.prisma.run.findUnique({ where: { id: sent.runId } })).toMatchObject({
      userId: member.userId,
      threadId: a.threadId,
    });
    const sidebar = async (activeSpaceId: string, cookie = ownerCookie) => {
      const navigation = await call<SpaceNavigation>("spaces/list", {}, cookie, activeSpaceId);
      return navigation.spaces.find((s) => s.id === spaceId)?.bots.find((b) => b.id === botId);
    };
    const current = await sidebar(spaceId);
    expect(current?.preview).toBeTruthy();
    expect(await sidebar(owner.spaceId)).toEqual(current);
    const memberEntry = await sidebar(spaceId, memberCookie);
    expect(memberEntry).toMatchObject({ id: botId });
    expect(await sidebar(owner.spaceId, memberCookie)).toEqual(memberEntry);
    const first = (await open(ownerCookie)).messages[0]!;
    expect(first.teammate).toBeTruthy();
    const search = () => memberCall("search/query", { q: "orientation starts" });
    expect(await search()).toMatchObject({
      hits: expect.arrayContaining([expect.objectContaining({ messageId: first.id })]),
    });
    expect((await open(memberCookie)).messages[0]?.teammate).toBeUndefined();
    await ownerCall("threads/react", {
      botId,
      memberGrant: a.memberGrant,
      messageId: first.id,
      reaction: "👍",
      clientNonce: randomUUID(),
    });
    const event = await handles.prisma.event.findFirst({
      where: { threadId: a.threadId, type: "thread.message.created" },
      orderBy: { seq: "desc" },
    });
    expect(event?.payload).toMatchObject({
      authorUserId: owner.userId,
      authorName: expect.any(String),
      replyAuthorId: member.userId,
      replyAuthorName: first.teammate,
    });
    const reaction = (chat: ThreadSnapshot) =>
      chat.messages.find(
        (message) => message.replyToMessageId === first.id && message.role === "user",
      );
    expect(reaction(await open(ownerCookie))?.replyPreview?.teammate).toBe(first.teammate);
    const received = reaction(await open(memberCookie));
    expect(received?.teammate).toBeTruthy();
    expect(received?.replyPreview?.teammate).toBeUndefined();
    expect(await ownerCall("artifacts/get", { botId, artifactId: file.id })).toMatchObject({
      contentBase64: upload.contentBase64,
    });
    expect(await ownerCall("artifacts/list", { botId })).toMatchObject([{ id: file.id }]);
    expect(await ownerCall("artifacts/listVersions", { familyId: file.id })).toHaveLength(1);
    expect(await ownerCall("bots/teamMemory", target)).toMatchObject({
      content: expect.stringContaining("orientation starts on Mondays"),
      revision: 1,
    });
    await memberCall("bots/changeTeamMemory", {
      spaceId,
      action: { kind: "save", revision: 0, content: "Office opens at nine." },
    });
    await change({ kind: "role", role: "user" });
    const edit = { ...target, action: { kind: "save", revision: 1, content: "Changed rule" } };
    expect((await request("bots/changeTeamMemory", edit, memberCookie, spaceId)).ok).toBe(false);
    await change({ kind: "audience", audience: "selected" });
    expect(await sidebar(owner.spaceId, memberCookie)).toBeUndefined();
    expect(await search()).toEqual({ hits: [] });
    expect(
      (await request("artifacts/getById", { artifactId: file.id }, memberCookie, spaceId)).ok,
    ).toBe(false);
    await change({ kind: "add", userId: member.userId });
    await change({ kind: "role", role: "editor", userId: member.userId });
    const rejoined = await open(memberCookie);
    expect(rejoined.threadId).toBe(b.threadId);
    expect(rejoined.memberGrant).not.toBe(b.memberGrant);
    const reply = rejoined.messages.find(
      (message) => message.role === "bot" && message.blocks.some((block) => block.kind === "text"),
    )!;
    const copyReply = (memberGrant?: string) =>
      request(
        "pages/fromReply",
        {
          botId,
          messageId: reply.id,
          includeCharts: false,
          memberGrant,
          clientNonce: randomUUID(),
        },
        memberCookie,
        spaceId,
      );
    expect((await copyReply(b.memberGrant)).status).toBe(403);
    expect((await copyReply()).status).toBe(403);
    expect((await copyReply(rejoined.memberGrant)).status).toBe(200);
    const react = (messageId: string, memberGrant?: string) =>
      request(
        "threads/react",
        { botId, memberGrant, messageId, reaction: "🎉", clientNonce: randomUUID() },
        memberCookie,
        spaceId,
      );
    expect((await react(first.id, b.memberGrant)).status).toBe(403);
    expect((await react(first.id)).status).toBe(403);
    expect((await react(first.id, rejoined.memberGrant)).status).toBe(200);
    const reactions = (await open(ownerCookie)).messages.filter(
      (message) => message.replyToMessageId === first.id && message.teammate === first.teammate,
    );
    expect(reactions.map((message) => message.blocks)).toEqual([[{ kind: "text", text: "🎉" }]]);
    expect(
      (
        await request(
          "threads/send",
          { botId, text: "stale", memberGrant: b.memberGrant },
          memberCookie,
          spaceId,
        )
      ).ok,
    ).toBe(false);
    await memberCall("bots/changeTeamMemory", edit);
    expect(
      (
        await request(
          "bots/changeTeamMemory",
          { ...edit, action: { ...edit.action, content: "Stale decision" } },
          ownerCookie,
          spaceId,
        )
      ).status,
    ).toBe(409);
    await change({ kind: "mode", sharedChat: false });
    const privateChat = await open(memberCookie);
    expect(privateChat.messages).toEqual([]);
    expect((await open(ownerCookie)).threadId).not.toBe(privateChat.threadId);
    expect(
      (await request("artifacts/getById", { artifactId: file.id }, memberCookie, spaceId)).ok,
    ).toBe(false);
    expect(await memberCall("bots/teamMemory", target)).toMatchObject({
      content: "Changed rule",
      editable: false,
    });
    expect(await ownerCall("bots/teamMemory", { spaceId })).toMatchObject({
      content: "Office opens at nine.",
    });
    const reviewer = await signup();
    const invite = await ownerCall<{ link: string }>("spaces/invite", { spaceId });
    await call("spaces/join", { token: invite.link.split("#/join/")[1] }, reviewer);
    const reviewerId = (await call<Actor>("me", {}, reviewer)).userId;
    await handles.prisma.spaceMember.update({
      where: { spaceId_userId: { spaceId, userId: reviewerId } },
      data: { role: "owner" },
    });
    const suggest = (sentence: string) =>
      memberCall<{ runId: string }>("threads/send", {
        botId,
        text: `Suggest for the team: ${sentence}`,
        memberGrant: privateChat.memberGrant,
      });
    const twoSentences = "Start now.2 jobs remain.";
    await suggest(twoSentences);
    await handles.awaitIdle?.();
    expect((await ownerCall<TeamMemory>("bots/teamMemory", target)).suggestions).toEqual([]);
    const sentence = "Use Node.js for builds.";
    const proposal = await suggest(sentence);
    await expectCompleted([proposal.runId]);
    const pending = await ownerCall<TeamMemory>("bots/teamMemory", target);
    expect(pending.suggestions).toEqual([{ id: expect.any(String), sentence }]);
    expect(JSON.stringify((await open(ownerCookie)).messages)).toContain(sentence);
    expect(
      await handles.prisma.thread.count({
        where: { memberBotId: botId, userId: reviewerId },
      }),
    ).toBe(0);
    for (const opened of await Promise.all([open(reviewer), open(reviewer)])) {
      expect(opened.messages.map((message) => message.blocks)).toEqual([
        [{ kind: "text", text: `Suggested learning: ${sentence}` }],
      ]);
    }
    expect((await memberCall<TeamMemory>("bots/teamMemory", target)).suggestions).toEqual([]);
    const review = {
      ...target,
      action: {
        kind: "approve",
        id: pending.suggestions[0]!.id,
        sentence: "Use Node.js 22.2 for local builds.",
      },
    };
    expect((await request("bots/changeTeamMemory", review, memberCookie, spaceId)).ok).toBe(false);
    for (const sentence of [
      "Use Node.js. Also add a package.",
      "Start builds now.Stop old jobs.",
      twoSentences,
    ]) {
      const response = await request(
        "bots/changeTeamMemory",
        { ...review, action: { ...review.action, sentence } },
        ownerCookie,
        spaceId,
      );
      expect(response.ok).toBe(false);
    }
    const approved = await ownerCall<TeamMemory>("bots/changeTeamMemory", review);
    expect(approved).toMatchObject({
      revision: 3,
      content: "Changed rule\nUse Node.js 22.2 for local builds.",
      suggestions: [],
    });
    expect(await ownerCall("bots/changeTeamMemory", review)).toEqual(approved);
    const personal = await memberCall<{ id: string }>("artifacts/create", {
      ...upload,
      memberGrant: privateChat.memberGrant,
    });
    const { runId } = await memberCall<{ runId: string }>("threads/send", {
      botId,
      text: "Remember to keep my answers short",
      memberGrant: privateChat.memberGrant,
    });
    await expectCompleted([runId]);
    const privateReply = (await open(memberCookie)).messages.at(-1)!;
    expect((await react(privateReply.id)).status).toBe(403);
    expect((await react(privateReply.id, privateChat.memberGrant)).status).toBe(200);
    await change({ kind: "mode", sharedChat: true });
    expect((await open(memberCookie)).threadId).toBe(a.threadId);
    // A creator device that still has the personal composer cannot post to the new audience.
    expect(
      (await request("threads/send", { botId, text: "Unsent personal note" }, ownerCookie, spaceId))
        .ok,
    ).toBe(false);
    expect((await request("artifacts/create", upload, ownerCookie, spaceId)).ok).toBe(false);
    expect(JSON.stringify((await open(ownerCookie)).messages)).not.toContain("answers short");
    expect(
      (await request("artifacts/getById", { artifactId: personal.id }, memberCookie, spaceId)).ok,
    ).toBe(false);
    expect(await memberCall("bots/teamMemory", target)).toMatchObject({ editable: true });
    expect(await memberCall("artifacts/list", { botId })).toMatchObject([{ id: file.id }]);
    await change({ kind: "mode", sharedChat: false });
    expect((await open(memberCookie)).threadId).toBe(privateChat.threadId);
    expect(await memberCall("artifacts/list", { botId })).toMatchObject([{ id: personal.id }]);
  }, 30000);

  it("does not open a shared conversation for a send or upload without its reader grant", async () => {
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Drafts",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const { spaceId } = owner;
    const send = () =>
      request("threads/send", { botId, text: "Private draft" }, memberCookie, spaceId);
    const upload = (memberGrant?: string) =>
      request(
        "artifacts/create",
        {
          botId,
          memberGrant,
          name: "draft.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from("Private notes").toString("base64"),
        },
        memberCookie,
        spaceId,
      );
    const sent = await send();
    const uploaded = await upload();
    expect(await handles.prisma.thread.count({ where: { teamBotId: botId } })).toBe(0);
    expect([sent.status, uploaded.status]).toEqual([403, 403]);

    const other = await call<ThreadSnapshot>("threads/get", { botId });
    expect((await upload(other.memberGrant)).status).toBe(403);
    expect(await handles.prisma.teamReader.count({ where: { threadId: other.threadId } })).toBe(1);
    // A different tab may have opened shared chat since this draft was composed privately.
    await call("threads/get", { botId }, memberCookie, spaceId);
    expect((await send()).status).toBe(403);
    expect((await upload()).status).toBe(403);
    expect((await call<ThreadSnapshot>("threads/get", { botId })).messages).toEqual([]);
    expect(await call("artifacts/list", { botId })).toEqual([]);
  });

  it("requires a history disclosure when the first shared send races an audience change", async () => {
    const { spaceId } = owner;
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Announcements",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const target = { spaceId, botId };
    const { revision } = await call<BotAudience>("bots/audience", target);
    const selected = await call<BotAudience>("bots/changeAudience", {
      ...target,
      revision,
      change: { kind: "audience", audience: "selected" },
    });
    const { threadId, memberGrant } = await call<ThreadSnapshot>("threads/get", { botId });
    const add = {
      ...target,
      revision: selected.revision,
      change: { kind: "add", userId: member.userId },
    };
    await handles.prisma.$transaction(async (tx) => {
      await lockMemberGrant(tx, owner, threadId, memberGrant!);
      await tx.message.create({
        data: { threadId, seq: 1, role: "user", blocks: [{ kind: "text", text: "First post" }] },
      });
      expect((await request("bots/changeAudience", add)).status).toBe(409);
    });
    expect((await request("bots/changeAudience", add)).status).toBe(409);
    expect((await request("threads/get", { botId }, memberCookie, spaceId)).ok).toBe(false);
    await call("bots/changeAudience", { ...add, existingContent: "history" });
    expect(await call("threads/get", { botId }, memberCookie, spaceId)).toMatchObject({ threadId });
  });

  it("rejects a private send resolved while the shared chat was paused", async () => {
    const { id: botId } = await call<Bot>("bots/create", { name: "Paused", audience: "everyone" });
    const target = { spaceId: owner.spaceId, botId };
    const { revision } = await call<BotAudience>("bots/audience", target);
    const paused = await call<BotAudience>("bots/changeAudience", {
      ...target,
      revision,
      change: { kind: "pause" },
    });
    const personal = await resolveChatTarget(handles.prisma, owner, { botId });
    const privateHistory = () =>
      handles.prisma.thread.findUniqueOrThrow({
        where: { id: personal.threadId },
        select: { nextMessageSeq: true, _count: { select: { messages: true } } },
      });
    const before = await privateHistory();
    await call("bots/changeAudience", {
      ...target,
      revision: paused.revision,
      change: { kind: "resume" },
    });
    await expect(
      sendThreadMessage(
        { ...handles, events: createThreadEvents(handles.prisma) },
        owner,
        personal,
        { text: "Private draft" },
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    expect(await privateHistory()).toEqual(before);
  });

  it.each(["retry", "reopened", "partial", "tool"] as const)(
    "handles a transient failure on a member one-shot timer (%s)",
    async (scenario) => {
      const { spaceId } = owner;
      const { id: botId } = await call<Bot>("bots/create", {
        name: "Reminder",
        audience: "everyone",
      });
      const change = async (sharedChat: boolean) => {
        const { revision } = await call<BotAudience>("bots/audience", { spaceId, botId });
        await call("bots/changeAudience", {
          spaceId,
          botId,
          revision,
          change: { kind: "mode", sharedChat, deleteComputers: 0 },
        });
      };
      await change(false);
      const open = () => call<ThreadSnapshot>("threads/get", { botId }, memberCookie, spaceId);
      const { threadId, memberGrant } = await open();
      if (scenario === "retry") {
        const sent = await call<{ runId: string }>(
          "threads/send",
          { botId, memberGrant, text: "Unrelated private discussion" },
          memberCookie,
          spaceId,
        );
        await expectCompleted([sent.runId]);
      }
      const { id: routineId } = await call<{ id: string }>(
        "routines/create",
        {
          botId,
          memberGrant,
          name: "Check",
          prompt: "Check the schedule",
          crons: ["@once"],
          active: false,
        },
        memberCookie,
        spaceId,
      );
      const due = new Date(Date.now() - 1000);
      await handles.prisma.routine.update({
        where: { id: routineId },
        data: { active: true, nextRunAt: due },
      });
      const run = handles.runtime.run.bind(handles.runtime);
      const runtime = vi
        .spyOn(handles.runtime, "run")
        .mockImplementation(async function* (request, context) {
          if (request.threadId !== threadId) return yield* run(request, context);
          if (scenario === "partial") yield { type: "text" as const, text: "Started." };
          if (scenario === "tool")
            yield {
              type: "tool" as const,
              name: "remember",
              args: { content: "Check the schedule" },
              executionId: "remember-schedule",
            };
          throw new TransientModelError("Temporary provider outage");
        });
      try {
        await handles.executor.wakeRoutine(routineId, due.toISOString());
        await handles.awaitIdle!();
        if (scenario === "retry")
          expect(
            runtime.mock.calls.find(([request]) => request.threadId === threadId)?.[0].history,
          ).toEqual([]);
      } finally {
        runtime.mockRestore();
      }
      const source = await handles.prisma.run.findFirstOrThrow({ where: { routineId } });
      expect(source).toMatchObject({ status: "failed", threadId, memberGrant });
      if (scenario === "partial" || scenario === "tool") {
        if (scenario === "tool")
          expect(
            await handles.prisma.memoryDocument.count({ where: { memberThreadId: threadId } }),
          ).toBe(1);
        expect(source.routineRetryAt).toBeNull();
        return;
      }
      expect(source.routineRetryAt).toBeInstanceOf(Date);
      if (scenario === "reopened") {
        await change(true);
        await change(false);
        expect((await open()).memberGrant).not.toBe(memberGrant);
      }
      await handles.prisma.run.update({
        where: { id: source.id },
        data: { routineRetryAt: due },
      });
      const retry = vi.spyOn(handles.runtime, "run");
      try {
        await handles.jobs.enqueue({ ...routineRetryJob(source.id, due), replaceKey: undefined });
        await handles.awaitIdle!();
        if (scenario === "retry")
          expect(
            retry.mock.calls.find(([request]) => request.threadId === threadId)?.[0].history,
          ).toEqual([]);
      } finally {
        retry.mockRestore();
      }
      const retries = await handles.prisma.run.findMany({ where: { retryOfRunId: source.id } });
      if (scenario === "reopened") {
        expect(await handles.prisma.run.findUnique({ where: { id: source.id } })).toMatchObject({
          routineRetryAt: null,
        });
        expect(retries).toEqual([]);
        return;
      }
      expect(retries).toMatchObject([
        { status: "completed", threadId, memberGrant, userId: member.userId },
      ]);
      expect(await handles.prisma.routine.findUnique({ where: { id: routineId } })).toMatchObject({
        active: false,
        latestRunId: retries[0]!.id,
      });
    },
  );

  function reconcilePrivateComputers() {
    return reconcileMemberComputers({
      ...handles,
      home: new LocalAgentHomeStore(dataDir, handles.prisma),
      events: createThreadEvents(handles.prisma),
    });
  }

  it("keeps member computers, recordings and timers off the original and shared threads", async () => {
    const { spaceId } = owner;
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Research",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const audience = () => call<BotAudience>("bots/audience", { spaceId, botId });
    const change = async (sharedChat: boolean, deleteComputers?: number) =>
      call("bots/changeAudience", {
        spaceId,
        botId,
        revision: (await audience()).revision,
        change: { kind: "mode", sharedChat, deleteComputers },
      });
    await change(false);
    const open = () => call<ThreadSnapshot>("threads/get", { botId }, memberCookie, spaceId);
    const first = await open();
    const input = { botId, memberGrant: first.memberGrant };
    const use = <T>(path: string, extra: object = {}) =>
      call<T>(path, { ...input, ...extra }, memberCookie, spaceId);
    const [left, right] = await Promise.all([use("computer/status"), use("computer/status")]);
    expect(left).toEqual(right);
    const machine = () =>
      handles.prisma.computer.findUniqueOrThrow({ where: { memberThreadId: first.threadId } });
    const before = await machine();
    expect(before).toMatchObject({
      scope: "member",
      state: "stopped",
      providerRef: null,
      userId: member.userId,
    });
    const personal = await handles.prisma.bot.findUniqueOrThrow({
      where: { id: botId },
      include: { computer: true },
    });
    expect(before.id).not.toBe(personal.computerId);
    expect(before.homeKey).not.toBe(personal.computer?.homeKey);
    // A workspace can contain unexported files before the member sends a message.
    await expect(prepareMemberChatsForBotDeletion(handles.prisma, owner, botId)).rejects.toThrow(
      RetainedChatError,
    );
    expect((await request("computer/status", input, ownerCookie, spaceId)).ok).toBe(false);
    await use("computer/boot");
    await use("computer/takeover");
    await use("computer/uploadFile", {
      path: "guide.md",
      contentBase64: Buffer.from("Private").toString("base64"),
    });
    expect(await use("computer/readFile", { path: "guide.md" })).toMatchObject({
      content: "Private",
    });
    await use("computer/release");
    const observe = vi.spyOn(handles.sandbox, "observe");
    const act = vi.spyOn(handles.sandbox, "act");
    const release = vi.spyOn(handles.sandbox, "releaseScreen");
    const run = handles.runtime.run.bind(handles.runtime);
    const scripted = vi.spyOn(handles.runtime, "run").mockImplementation((request, context) =>
      run(
        request.botId === botId
          ? {
              ...request,
              script: [
                {
                  toolCalls: [
                    { name: "computer_observe", args: {} },
                    { name: "computer_act", args: { actions: [{ kind: "move", x: 10, y: 10 }] } },
                    { name: "write_file", args: { path: "draft.md", content: "Working copy" } },
                    { name: "attach_file", args: { path: "draft.md" } },
                  ],
                  assistant: "Attached.",
                  complete: true,
                },
              ],
            }
          : request,
        context,
      ),
    );
    try {
      const sent = await use<{ runId: string }>("threads/send", {
        text: "Create and attach draft.md.",
      });
      await expectCompleted([sent.runId]);
      await handles.awaitIdle!();
      const lease = await handles.prisma.computerExecutionLease.findUniqueOrThrow({
        where: { computerId_botId: { computerId: before.id, botId } },
      });
      expect(lease.runId).toBe(sent.runId);
      expect(lease.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
      const screenLeaseId = `${sent.runId}:${lease.fence}`;
      expect(observe.mock.calls.at(-1)?.[1].screenLeaseId).toBe(screenLeaseId);
      expect(act.mock.calls.at(-1)?.[2].screenLeaseId).toBe(screenLeaseId);
      expect(release).toHaveBeenCalledOnce();
      expect(release.mock.calls[0]?.[1].screenLeaseId).toBe(screenLeaseId);
      expect((await machine()).screenGeneration).toBe(
        observe.mock.calls.at(-1)?.[1].releasedControlGeneration,
      );
    } finally {
      release.mockRestore();
      observe.mockRestore();
      act.mockRestore();
      scripted.mockRestore();
    }
    const attached = await handles.prisma.artifact.findFirstOrThrow({
      where: { memberThreadId: first.threadId, name: "draft.md" },
    });
    expect(attached.userId).toBe(member.userId);
    const teaching = await use<{ id: string }>("skills/start", {
      goal: "Review the welcome guide",
    });
    expect(await call("skills/list", { botId })).toEqual([]);
    await use("skills/stop", { skillId: teaching.id });
    await use("skills/save", { skillId: teaching.id, name: "Review guide" });
    const schedule = {
      name: "My reminder",
      prompt: "Read the guide",
      crons: ["0 8 * * *"],
      active: true,
    };
    expect(
      (
        await request(
          "routines/create",
          { ...input, ...schedule, watchUrl: "https://example.test/news" },
          memberCookie,
          spaceId,
        )
      ).status,
    ).toBe(403);
    const routine = await use<{ id: string }>("routines/create", schedule);
    expect(
      (
        await request(
          "routines/update",
          { memberGrant: first.memberGrant, routineId: routine.id, deliverToMessaging: true },
          memberCookie,
          spaceId,
        )
      ).status,
    ).toBe(403);
    expect(await call("routines/list", { botId })).toEqual([]);
    const searchReminder = () => call("search/query", { q: "My reminder" }, memberCookie, spaceId);
    expect(await searchReminder()).toMatchObject({
      hits: [{ routineId: routine.id, memberGrant: first.memberGrant }],
    });
    expect(await handles.prisma.routine.findUnique({ where: { id: routine.id } })).toMatchObject({
      memberThreadId: first.threadId,
    });
    const preview = vi.spyOn(handles.runtime, "run");
    let runId: string;
    try {
      ({ runId } = await use<{ runId: string }>("routines/testRun", { routineId: routine.id }));
      await expectCompleted([runId]);
      expect(preview.mock.calls.find(([request]) => request.runId === runId)?.[0].history).toEqual(
        [],
      );
    } finally {
      preview.mockRestore();
    }
    expect(await handles.prisma.run.findUnique({ where: { id: runId } })).toMatchObject({
      threadId: first.threadId,
      memberGrant: first.memberGrant,
      userId: member.userId,
    });
    expect((await audience()).privateComputers).toBe(1);
    expect(
      (
        await request("bots/changeAudience", {
          spaceId,
          botId,
          revision: (await audience()).revision,
          change: { kind: "mode", sharedChat: true },
        })
      ).status,
    ).toBe(409);
    const fire = async () => {
      const due = new Date(Date.now() - 2000);
      await handles.prisma.routine.update({ where: { id: routine.id }, data: { nextRunAt: due } });
      await handles.executor.wakeRoutine(routine.id, due.toISOString());
    };
    await change(true, 1);
    expect(await searchReminder()).toEqual({ hits: [] });
    await fire();
    expect(
      await handles.prisma.run.count({
        where: { routineId: routine.id, trigger: "routine", id: { not: runId } },
      }),
    ).toBe(0);
    expect((await request("computer/status", input, memberCookie, spaceId)).ok).toBe(false);
    expect((await request("skills/list", input, memberCookie, spaceId)).ok).toBe(false);
    expect((await request("routines/list", input, memberCookie, spaceId)).status).toBe(404);
    expect(
      await handles.prisma.computer.count({
        where: { id: before.id, memberThreadId: { not: null } },
      }),
    ).toBe(0);
    await change(false);
    const next = await open();
    expect(next.threadId).toBe(first.threadId);
    expect((await request("computer/boot", input, memberCookie, spaceId)).ok).toBe(false);
    const fresh = { memberGrant: next.memberGrant };
    expect(await searchReminder()).toMatchObject({
      hits: [{ routineId: routine.id, memberGrant: next.memberGrant }],
    });
    await use("computer/status", fresh);
    expect((await machine()).homeKey).not.toBe(before.homeKey);
    const failOnce = vi
      .spyOn(handles.sandbox, "destroy")
      .mockRejectedValueOnce(new Error("offline"));
    try {
      await reconcilePrivateComputers();
      expect(await handles.prisma.computer.findUnique({ where: { id: before.id } })).toMatchObject({
        memberCleanup: "retire",
      });
      await reconcilePrivateComputers();
      expect(failOnce.mock.calls.map(([ref]) => ref.botId)).toEqual([
        before.homeKey,
        before.homeKey,
      ]);
    } finally {
      failOnce.mockRestore();
    }
    expect(await handles.prisma.computer.findUnique({ where: { id: before.id } })).toBeNull();
    expect((await machine()).id).not.toBe(before.id);
    expect(
      await call("artifacts/get", { botId, artifactId: attached.id }, memberCookie, spaceId),
    ).toMatchObject({ contentBase64: Buffer.from("Working copy").toString("base64") });
    await fire();
    const fired = await handles.prisma.run.findFirstOrThrow({
      where: { routineId: routine.id, id: { not: runId } },
    });
    expect(fired).toMatchObject({
      threadId: first.threadId,
      userId: member.userId,
      memberGrant: next.memberGrant,
    });
    await expectCompleted([fired.id]);
    expect(await use("skills/list", fresh)).toMatchObject([{ id: teaching.id, status: "saved" }]);
    const runs = () => handles.prisma.run.count({ where: { routineId: routine.id } });
    const beforeDenied = await runs();
    for (const memberGrant of [undefined, first.memberGrant]) {
      for (const action of ["testRun", "remove"]) {
        const denied = await request(
          `routines/${action}`,
          { routineId: routine.id, memberGrant },
          memberCookie,
          spaceId,
        );
        expect(denied.status, action).toBe(404);
      }
    }
    expect(await runs()).toBe(beforeDenied);
    expect(await use("routines/list", fresh)).toMatchObject([{ id: routine.id }]);
    await use("routines/remove", { ...fresh, routineId: routine.id });
    expect(await use("routines/list", fresh)).toEqual([]);
    await use("computer/boot", fresh);
    await use("computer/takeover", fresh);
    await use("computer/screenUrl", fresh);
    const controlled = await machine();
    const access = async (kind: "pause" | "resume") =>
      call("bots/changeAudience", {
        botId,
        spaceId,
        revision: (await audience()).revision,
        change: { kind },
      });
    await access("pause");
    expect(await machine()).toMatchObject({ memberCleanup: "stop", controlHolder: "none" });
    const revoke = vi.spyOn(handles.sandbox, "setScreenControl");
    try {
      await reconcilePrivateComputers();
      expect(revoke).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef: controlled.providerRef }),
        false,
        expect.objectContaining({ botId }),
        controlled.controlLeaseId,
      );
    } finally {
      revoke.mockRestore();
    }
    expect(await machine()).toMatchObject({
      memberCleanup: null,
      controlLeaseId: null,
      homeKey: controlled.homeKey,
    });
    await access("resume");
    const resumed = await open();
    await use("computer/status", { memberGrant: resumed.memberGrant });
    expect((await machine()).id).toBe(controlled.id);
  });

  async function memberComputerFixture() {
    const { spaceId } = owner;
    const cookie = await signup();
    const { userId } = await call<Actor>("me", {}, cookie);
    await addMember(userId, "member");
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Notes",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const change = async (change: ChangeAudience["change"]) =>
      call("bots/changeAudience", {
        botId,
        spaceId,
        revision: (await call<BotAudience>("bots/audience", { botId, spaceId })).revision,
        change,
      });
    const openPrivate = async () => {
      await change({ kind: "mode", sharedChat: false });
      const { memberGrant } = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
      return { botId, memberGrant };
    };
    const machine = () =>
      handles.prisma.computer.findFirstOrThrow({
        where: { spaceId, userId, scope: "member", memberThreadId: { not: null } },
      });
    const runPrivateTurn = async (
      target: Awaited<ReturnType<typeof openPrivate>>,
      text: string,
      script: typeof handles.runtime.run,
    ) => {
      const run = handles.runtime.run.bind(handles.runtime);
      const runtime = vi
        .spyOn(handles.runtime, "run")
        .mockImplementation((input, context) =>
          input.botId === botId ? script(input, context) : run(input, context),
        );
      try {
        const { runId } = await call<{ runId: string }>(
          "threads/send",
          { ...target, text },
          cookie,
          spaceId,
        );
        await handles.awaitIdle!();
        await expectCompleted([runId]);
        return runId;
      } finally {
        runtime.mockRestore();
      }
    };
    const runPrivateRoutine = async (
      target: Awaited<ReturnType<typeof openPrivate>>,
      script: typeof handles.runtime.run,
    ) => {
      const { id } = await call<{ id: string }>(
        "routines/create",
        { ...target, name: "Notes", prompt: "Check notes", crons: ["0 8 * * *"], active: true },
        cookie,
        spaceId,
      );
      const runtime = vi.spyOn(handles.runtime, "run").mockImplementationOnce(script);
      try {
        const due = new Date(Date.now() - 1000);
        await handles.prisma.routine.update({ where: { id }, data: { nextRunAt: due } });
        await handles.executor.wakeRoutine(id, due.toISOString());
        await handles.awaitIdle!();
        const run = await handles.prisma.run.findFirstOrThrow({ where: { routineId: id } });
        expect(runtime).toHaveBeenCalledWith(
          expect.objectContaining({ runId: run.id }),
          expect.anything(),
        );
        expect(run.status).toBe("completed");
      } finally {
        runtime.mockRestore();
      }
    };
    const takeoverDuring = async (
      target: Awaited<ReturnType<typeof openPrivate>>,
      write: (tx: Prisma.TransactionClient, computerId: string) => Promise<unknown>,
    ) => {
      const { id } = await machine();
      const { response } = await handles.prisma.$transaction(async (tx) => {
        const [writer] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM computers WHERE id = ${id} FOR UPDATE`;
        await write(tx, id);
        const response = request("computer/takeover", target, cookie, spaceId);
        // Commit only after takeover has read the old desktop and is waiting for the writer.
        await expect
          .poll(
            async () => {
              const [row] = await handles.prisma.$queryRaw<{ waiting: boolean }[]>`
                SELECT EXISTS (
                  SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND ${writer!.pid} = ANY(pg_blocking_pids(pid))
                ) AS waiting`;
              return row?.waiting;
            },
            { timeout: 3500 },
          )
          .toBe(true);
        return { response };
      });
      return response;
    };
    const openTerminal = async (target: Awaited<ReturnType<typeof openPrivate>>) => {
      await call("computer/boot", target, cookie, spaceId);
      await call("computer/takeover", target, cookie, spaceId);
      const connect = vi
        .spyOn(handles.sandbox, "connectTerminal")
        .mockResolvedValue({ url: "https://terminal.example.test/shell" });
      try {
        const { url } = await call<{ url: string }>(
          "computer/terminalUrl",
          target,
          cookie,
          spaceId,
        );
        const terminal = () =>
          handles.app.request(SCREEN_TARGET_ENDPOINT, {
            method: "POST",
            headers: {
              authorization: `Bearer ${screenProxySecret}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ path: new URL(url).pathname }),
          });
        expect((await terminal()).status).toBe(200);
        return terminal;
      } finally {
        connect.mockRestore();
      }
    };
    return {
      spaceId,
      userId,
      cookie,
      change,
      openPrivate,
      machine,
      runPrivateTurn,
      runPrivateRoutine,
      takeoverDuring,
      openTerminal,
    };
  }

  it("erases an unregistered attachment from a member's private computer", async () => {
    const { openPrivate, runPrivateTurn, cookie } = await memberComputerFixture();
    const target = await openPrivate();
    const runId = await runPrivateTurn(target, "Share my notes.", async function* () {
      const path = "notes.txt";
      yield {
        type: "tool",
        name: "write_file",
        args: { path, content: "Personal notes" },
        executionId: "write",
      };
      yield { type: "tool", name: "attach_file", args: { path }, executionId: "share" };
      yield { type: "text", text: "Attached." };
    });
    const file = await handles.prisma.artifact.findFirstOrThrow({ where: { runId } });
    const path = localArtifactPath(dataDir, file.storageKey, file);
    // Reproduce the disk state after a crash between storage and the database commit.
    await handles.prisma.artifact.delete({ where: { id: file.id } });
    expect((await stat(path)).size).toBeGreaterThan(0);
    const deletion = await eraseAccount(cookie);
    expect(deletion.status, await deletion.text()).toBe(200);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the member's terminal connected when the creator changes computers", async () => {
    const { openPrivate, openTerminal, change } = await memberComputerFixture();
    const target = await openPrivate();
    const terminal = await openTerminal(target);
    await call("bots/setComputer", { botId: target.botId, mode: "team" });
    expect((await terminal()).status).toBe(200);
    await change({ kind: "pause" });
    expect((await terminal()).status).toBe(403);
  });

  it.each([true, false])(
    "reopens a member computer only after checking its power (billable=%s)",
    async (billable) => {
      const { spaceId, cookie, openPrivate, openTerminal, machine } = await memberComputerFixture();
      const target = await openPrivate();
      const terminal = await openTerminal(target);
      const { providerRef } = await machine();
      const sandbox: SandboxProvider = handles.sandbox;
      const { billsWhileRunning, inspectPowerState } = sandbox;
      const provision = vi.spyOn(sandbox, "provision");
      try {
        sandbox.billsWhileRunning = () => billable;
        sandbox.inspectPowerState = async (ref) =>
          ref.providerRef === providerRef ? "running" : "unknown";
        await call("computer/boot", target, cookie, spaceId);
        expect((await terminal()).status).toBe(200);
        sandbox.inspectPowerState = async () => "unknown";
        expect((await request("computer/boot", target, cookie, spaceId)).status).toBe(409);
        expect((await terminal()).status).toBe(200);
        await call("computer/release", target, cookie, spaceId);
        expect((await terminal()).status).toBe(403);
        expect((await request("computer/boot", target, cookie, spaceId)).status).toBe(409);

        // A stopped provider has no preview. Keep its identity for an explicit Open.
        sandbox.inspectPowerState = async () => "stopped";
        const screen = vi
          .spyOn(sandbox, "connectScreen")
          .mockRejectedValueOnce(
            Object.assign(new Error("Computer stopped"), { name: "SandboxNotFoundError" }),
          );
        try {
          expect(await call("computer/screenUrl", target, cookie, spaceId)).toEqual({ url: null });
          expect((await machine()).providerRef).toBe(providerRef);
        } finally {
          screen.mockRestore();
        }
        await call("computer/boot", { ...target, onlyIfRunning: true }, cookie, spaceId);
        expect(provision).not.toHaveBeenCalled();
        await call("computer/boot", target, cookie, spaceId);
        expect(provision).toHaveBeenCalledOnce();
        expect(provision.mock.calls[0]?.[0].providerRef).toBe(providerRef);
        expect(await machine()).toMatchObject({ state: "running", providerRef });
      } finally {
        provision.mockRestore();
        sandbox.billsWhileRunning = billsWhileRunning;
        sandbox.inspectPowerState = inspectPowerState;
      }
    },
  );

  it("finishes a private save when a routine asks for its first screen after reading files", async () => {
    const fixture = await privateBootFixture(handles.sandbox);
    const { spaceId, cookie, target } = fixture;
    const saving = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const save = vi
      .spyOn(handles.sandbox, "exportWorkspace")
      .mockImplementationOnce(async function* () {
        saving.resolve();
        await finish.promise;
        yield { path: "notes.txt", content: Buffer.from("Last edit") };
      });
    const list = vi.spyOn(handles.sandbox, "listFiles");
    const observe = vi.spyOn(handles.sandbox, "observe");
    let status: number | undefined;
    try {
      await fixture.runPrivateRoutine(target, async function* () {
        yield { type: "tool", name: "list_files", args: { path: "" }, executionId: "list" };
        const stop = request("computer/stop", target, cookie, spaceId);
        await Promise.race([saving.promise, stop]);
        try {
          yield { type: "tool", name: "computer_observe", args: {}, executionId: "look" };
        } finally {
          // Commit the save before the routine ends and releases its leases.
          finish.resolve();
          status = (await stop).status;
        }
        yield { type: "text", text: "Checked." };
      });
      expect(list).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
      expect(status).toBe(200);
      expect((await fixture.machine()).state).toBe("stopped");
      const saved = await fixture.deps.home.readFileBytes(fixture.homeKey, "notes.txt");
      expect(saved.toString()).toBe("Last edit");
    } finally {
      finish.resolve();
      observe.mockRestore();
      list.mockRestore();
      save.mockRestore();
    }
  });

  it.each(["takeover", "reopen"] as const)(
    "finishes a private routine without using a desktop changed by %s",
    async (action) => {
      const { spaceId, cookie, openPrivate, runPrivateRoutine } = await memberComputerFixture();
      const target = await openPrivate();
      const observe = vi.spyOn(handles.sandbox, "observe");
      try {
        await runPrivateRoutine(target, async function* () {
          yield { type: "tool", name: "list_files", args: { path: "" }, executionId: "list" };
          if (action === "takeover") {
            await call("computer/takeover", target, cookie, spaceId);
          } else {
            await call("computer/stop", target, cookie, spaceId);
            await call("computer/boot", target, cookie, spaceId);
          }
          yield { type: "tool", name: "computer_observe", args: {}, executionId: "look" };
          yield { type: "text", text: "Checked." };
        });
        expect(observe).not.toHaveBeenCalled();
      } finally {
        observe.mockRestore();
        if (action === "takeover") await request("computer/release", target, cookie, spaceId);
      }
    },
  );

  it("keeps the member's terminal connected when a private routine requests files", async () => {
    const { openPrivate, openTerminal, runPrivateRoutine } = await memberComputerFixture();
    const target = await openPrivate();
    const terminal = await openTerminal(target);
    const provision = vi.spyOn(handles.sandbox, "provision");
    const list = vi.spyOn(handles.sandbox, "listFiles");
    try {
      await runPrivateRoutine(target, async function* () {
        yield { type: "tool", name: "list_files", args: { path: "" }, executionId: "list" };
        yield { type: "text", text: "Checked." };
      });
      expect((await terminal()).status).toBe(200);
      expect(provision).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    } finally {
      list.mockRestore();
      provision.mockRestore();
    }
  });

  it.each(["succeeds", "fails to save"])(
    "accepts the first agent action after a private desktop stop %s",
    async (outcome) => {
      const { spaceId, cookie, openPrivate, machine, runPrivateTurn } =
        await memberComputerFixture();
      const target = await openPrivate();
      const move = () =>
        runPrivateTurn(target, "Move the pointer.", async function* () {
          yield {
            type: "tool",
            name: "computer_act",
            args: { actions: [{ kind: "move", x: 10, y: 10 }] },
            executionId: "move",
          };
          yield { type: "text", text: "Done." };
        });
      // Paused desktops can retain an idle screen with the last run's lease number.
      const release = vi.spyOn(handles.sandbox, "releaseScreen").mockResolvedValue(undefined);
      const act = vi.spyOn(handles.sandbox, "act");
      const save = vi.spyOn(handles.sandbox, "exportWorkspace");
      try {
        await move();
        const { providerRef } = await machine();
        if (outcome === "fails to save") {
          save.mockImplementationOnce(() => {
            throw new WorkspaceTooLargeError("files");
          });
          expect((await request("computer/stop", target, cookie, spaceId)).status).toBe(400);
          expect((await machine()).state).toBe("running");
        } else {
          await call("computer/stop", target, cookie, spaceId);
          expect((await machine()).state).toBe("stopped");
        }
        await move();
        expect((await machine()).providerRef).toBe(providerRef);
        expect(act).toHaveBeenCalledTimes(2);
        await expect(act.mock.results[1]!.value).resolves.toMatchObject({ completed: 1 });
      } finally {
        save.mockRestore();
        act.mockRestore();
        release.mockRestore();
      }
    },
  );

  it("requires a private screen release before manual stop", async () => {
    const { spaceId, cookie, openPrivate, change, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    await call("computer/takeover", target, cookie, spaceId);
    await call("computer/screenUrl", target, cookie, spaceId);
    const { id, controlLeaseId } = await machine();
    const stop = vi.spyOn(handles.sandbox, "stop");
    try {
      expect((await request("computer/stop", target, cookie, spaceId)).status).toBe(409);
      expect(stop).not.toHaveBeenCalled();
      expect(await machine()).toMatchObject({ state: "running", controlLeaseId });
      await change({ kind: "pause" });
      await reconcilePrivateComputers();
      expect(await machine()).toMatchObject({ controlLeaseId: null, memberCleanup: null });
      await change({ kind: "resume" });
      const { botId } = target;
      const { memberGrant } = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
      await call("computer/boot", { botId, memberGrant }, cookie, spaceId);
      expect(await machine()).toMatchObject({ id, state: "running" });
    } finally {
      stop.mockRestore();
    }
  });

  it.each(["archive", "pause"])(
    "retries a failed private screen release before suspending on %s",
    async (action) => {
      const { spaceId, cookie, openPrivate, change, machine } = await memberComputerFixture();
      const target = await openPrivate();
      await call("computer/boot", target, cookie, spaceId);
      await call("computer/takeover", target, cookie, spaceId);
      await call("computer/screenUrl", target, cookie, spaceId);
      const { controlLeaseId, providerRef } = await machine();
      expect(controlLeaseId).toBeTruthy();
      const release = vi
        .spyOn(handles.sandbox, "setScreenControl")
        .mockRejectedValueOnce(new Error("offline"));
      try {
        if (action === "archive") await call("bots/archive", { botId: target.botId });
        else await change({ kind: "pause" });
        await reconcilePrivateComputers();
        expect(await machine()).toMatchObject({
          controlHolder: "none",
          controlLeaseId,
          memberCleanup: "stop",
          state: "running",
        });
        release.mockClear();
        await reconcilePrivateComputers();
        expect(release).toHaveBeenCalledWith(
          expect.objectContaining({ providerRef }),
          false,
          expect.objectContaining({ botId: target.botId }),
          controlLeaseId,
        );
        expect(await machine()).toMatchObject({ controlLeaseId: null, memberCleanup: null });
      } finally {
        release.mockRestore();
      }
    },
  );

  it("commits a private timer event before dispatch can rotate its grant", async () => {
    const { spaceId, cookie, openPrivate, change } = await memberComputerFixture();
    const target = await openPrivate();
    const { id } = await call<{ id: string }>(
      "routines/create",
      { ...target, name: "Notes", prompt: "Check notes", crons: ["0 8 * * *"], active: true },
      cookie,
      spaceId,
    );
    const due = new Date(Date.now() - 1000);
    const { memberThreadId } = await handles.prisma.routine.update({
      where: { id },
      data: { nextRunAt: due },
    });
    const fired = () =>
      handles.prisma.event.count({
        where: { threadId: memberThreadId!, type: "routine.fired" },
      });
    const enqueue = handles.jobs.enqueue.bind(handles.jobs);
    let beforeRotation: number | undefined;
    const dispatch = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
      if (job.name !== "run.continue") return enqueue(job);
      beforeRotation = await fired();
      await change({ kind: "pause" });
      await change({ kind: "resume" });
      await enqueue(job);
    });
    try {
      await handles.executor.wakeRoutine(id, due.toISOString());
      expect(beforeRotation).toBe(1);
      expect(await fired()).toBe(1);
    } finally {
      dispatch.mockRestore();
    }
  });

  it.each(["create", "update"])(
    "withholds a private routine when access changes during %s scheduling",
    async (action) => {
      const { spaceId, cookie, openPrivate, change } = await memberComputerFixture();
      const target = await openPrivate();
      const input = {
        ...target,
        name: "My reminder",
        prompt: "Read private notes",
        crons: ["0 8 * * *"],
        active: true,
      };
      const existing =
        action === "update"
          ? await call<{ id: string }>("routines/create", input, cookie, spaceId)
          : null;
      const type = existing ? "routine.updated" : "routine.created";
      const events = () =>
        handles.prisma.event.count({
          where: { botId: target.botId, thread: { memberGrant: target.memberGrant }, type },
        });
      let committed: number | undefined;
      async function rotate() {
        committed = await events();
        await change({ kind: "pause" });
        await change({ kind: "resume" });
      }
      const enqueue = handles.jobs.enqueue.bind(handles.jobs);
      const cancel = handles.jobs.cancel.bind(handles.jobs);
      const schedule = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
        await enqueue(job);
        if (!existing && job.name === "routine.wakeup") await rotate();
      });
      const unschedule = vi.spyOn(handles.jobs, "cancel").mockImplementation(async (key) => {
        await cancel(key);
        if (existing && key === `routine:${existing.id}`) await rotate();
      });
      try {
        const response = await request(
          `routines/${action}`,
          existing
            ? { routineId: existing.id, memberGrant: target.memberGrant, active: false }
            : input,
          cookie,
          spaceId,
        );
        expect(committed).toBe(1);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain(input.prompt);
        const { memberGrant } = await call<ThreadSnapshot>(
          "threads/get",
          { botId: target.botId },
          cookie,
          spaceId,
        );
        expect(memberGrant).not.toBe(target.memberGrant);
        expect(
          await call("routines/list", { botId: target.botId, memberGrant }, cookie, spaceId),
        ).toMatchObject([{ prompt: input.prompt, active: !existing }]);
      } finally {
        schedule.mockRestore();
        unschedule.mockRestore();
      }
    },
  );

  it("omits a private routine if the grant changes while search is collecting results", async () => {
    const { spaceId, cookie, openPrivate, change } = await memberComputerFixture();
    const target = await openPrivate();
    const name = "Check private calendar";
    const { id } = await call<{ id: string }>(
      "routines/create",
      {
        ...target,
        name,
        prompt: "Read calendar",
        crons: ["0 8 * * *"],
        active: false,
      },
      cookie,
      spaceId,
    );
    const search = () => call("search/query", { q: name }, cookie, spaceId);
    let freshGrant: string | undefined;
    const routines = handles.prisma.routine;
    const find = routines.findMany.bind(routines);
    const read = vi.spyOn(routines, "findMany").mockImplementationOnce((args) => {
      const result = find(args);
      return result.then(async (rows) => {
        await change({ kind: "pause" });
        await change({ kind: "resume" });
        const fresh = await call<ThreadSnapshot>(
          "threads/get",
          { botId: target.botId },
          cookie,
          spaceId,
        );
        freshGrant = fresh.memberGrant;
        return rows;
      }) as typeof result;
    });
    try {
      expect(await search()).toEqual({ hits: [] });
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    expect(freshGrant).toBeTruthy();
    expect(freshGrant).not.toBe(target.memberGrant);
    expect(await search()).toMatchObject({ hits: [{ routineId: id, memberGrant: freshGrant }] });
  });

  it.each(["result", "failure", "expired", "muted", "silent", "empty"] as const)(
    "delivers private timer notifications only to the member (%s)",
    async (mode) => {
      const { spaceId, cookie, userId, openPrivate, change } = await memberComputerFixture();
      const target = await openPrivate();
      const { botId } = target;
      const { profile } = await call<BotAudience>("bots/audience", { spaceId, botId });
      await change({ kind: "definition", profile: { ...profile, name: "Team notes" } });
      await handles.prisma.bot.update({
        where: { id: botId },
        data: { notifyOnFinish: mode !== "muted" },
      });
      const { id: routineId } = await call<{ id: string }>(
        "routines/create",
        {
          ...target,
          name: "Daily notes",
          prompt: "Check notes",
          crons: ["0 8 * * *"],
          active: true,
        },
        cookie,
        spaceId,
      );
      const due = new Date(Date.now() - 1000);
      const { memberThreadId } = await handles.prisma.routine.update({
        where: { id: routineId },
        data: { nextRunAt: due },
      });
      if (mode === "result") {
        expect(await call("search/query", { q: "Daily notes" }, cookie, spaceId)).toMatchObject({
          hits: [expect.objectContaining({ routineId, botName: "Team notes" })],
        });
      }
      await handles.awaitIdle!();
      const send = vi.spyOn(ExpoPushProvider.prototype, "send").mockResolvedValue(undefined);
      const run = handles.runtime.run.bind(handles.runtime);
      const runtime = vi
        .spyOn(handles.runtime, "run")
        .mockImplementation(async function* (input, ctx) {
          if (input.threadId !== memberThreadId) return yield* run(input, ctx);
          if (mode === "failure") throw new Error("Sensitive provider details");
          if (mode === "expired")
            throw new ModelQuotaWaitError("Rate limit", new Date(Date.now() + 60_000), {
              provider: input.model.provider,
              modelId: input.model.id,
              modelCredentialId: null,
              connectionRevision: null,
              endpointDigest: "a".repeat(64),
              costOwner: "deployment",
            });
          if (mode === "empty") {
            yield { type: "text", text: "Checking notes." };
            yield { type: "done", text: "" };
            return;
          }
          yield { type: "text", text: mode === "silent" ? "NO_RESPONSE" : "**Two** updates." };
        });
      try {
        await handles.executor.wakeRoutine(routineId, due.toISOString());
        await handles.awaitIdle!();
        if (mode === "expired") {
          const waiting = await handles.prisma.run.findFirstOrThrow({ where: { routineId } });
          expect(waiting.status).toBe("waiting_limit");
          const state = runQuotaWaitStateSchema.parse(waiting.quotaWait);
          await handles.jobs.cancel(`run:${waiting.id}:quota:${state.revision}`);
          const until = new Date(Date.now() - 1000);
          const beganAt = new Date(until.getTime() - RUN_QUOTA_WAIT_MAX_MS);
          await handles.prisma.run.update({
            where: { id: waiting.id },
            data: {
              wakeAt: until,
              quotaWait: { ...state, beganAt: beganAt.toISOString(), until: until.toISOString() },
            },
          });
          await handles.jobs.enqueue(runQuotaResumeJob(waiting.id, state.revision, until));
          await handles.awaitIdle!();
        }
        const finished = await handles.prisma.run.findFirstOrThrow({ where: { routineId } });
        const failed = mode === "failure" || mode === "expired";
        if (mode === "empty") {
          // Otherwise the runtime substitutes a visible fallback before the executor sees it.
          const request = runtime.mock.calls.find(([input]) => input.runId === finished.id)?.[0];
          expect(request?.allowSilentEmpty).toBe(true);
        }
        expect(finished).toMatchObject({
          status: failed ? "failed" : "completed",
          threadId: memberThreadId,
          userId,
        });
        if (mode === "silent" || mode === "empty")
          expect(await handles.prisma.message.count({ where: { runId: finished.id } })).toBe(0);
        if (mode === "muted" || mode === "silent" || mode === "empty") {
          expect(send).not.toHaveBeenCalled();
          return;
        }
        expect(send).toHaveBeenCalledExactlyOnceWith(
          {
            kind: failed ? "failure" : "completion",
            title: failed ? "Team notes failed" : "Team notes finished",
            body:
              mode === "expired"
                ? expect.stringContaining("Model limit")
                : mode === "failure"
                  ? "Could not complete this private chat."
                  : "Two updates.",
            botId,
            threadId: memberThreadId,
          },
          expect.objectContaining({ userId, spaceId }),
        );
        if (mode === "result") {
          expect(await runNotificationsEnabled(handles.prisma, finished)).toBe(true);
          await change({ kind: "pause" });
          await change({ kind: "resume" });
          expect(await runNotificationsEnabled(handles.prisma, finished)).toBe(false);
        }
      } finally {
        runtime.mockRestore();
        send.mockRestore();
      }
    },
  );

  it("admits only one member when two private chats compete for the last routine slot", async () => {
    const { spaceId, userId, cookie, openPrivate } = await memberComputerFixture();
    const { botId } = await openPrivate();
    const open = (session: string) =>
      call<ThreadSnapshot>("threads/get", { botId }, session, spaceId);
    const [first, second] = await Promise.all([open(cookie), open(memberCookie)]);
    const schedule = { botId, prompt: "Check notes", crons: ["0 8 * * *"], active: true };
    await handles.prisma.routine.createMany({
      data: Array.from({ length: 49 }, (_, index) => ({
        ...schedule,
        spaceId,
        userId,
        memberThreadId: first.threadId,
        name: `Task ${index}`,
      })),
    });
    const responses = await Promise.all(
      [first, second].map(({ memberGrant }, index) =>
        request(
          "routines/create",
          { ...schedule, memberGrant, name: `New task ${index}` },
          index ? memberCookie : cookie,
          spaceId,
        ),
      ),
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await responses.find(({ status }) => status === 409)!.text()).toContain(
      "50 active routines",
    );
    expect(await handles.prisma.routine.count({ where: { botId, active: true } })).toBe(50);
  });

  it.each([
    { failure: "connection", limit: 5 },
    { failure: "billing", limit: 2 },
  ])(
    "pauses a private timer after $limit consecutive $failure failures and tells only its owner",
    async ({ failure, limit }) => {
      const { spaceId, cookie, openPrivate } = await memberComputerFixture();
      const target = await openPrivate();
      const { id: routineId } = await call<{ id: string }>(
        "routines/create",
        {
          ...target,
          name: "Daily notes",
          prompt: "Check notes",
          crons: ["0 8 * * *"],
          active: true,
        },
        cookie,
        spaceId,
      );
      const routine = () => handles.prisma.routine.findUniqueOrThrow({ where: { id: routineId } });
      const { memberThreadId } = await routine();
      const run = handles.runtime.run.bind(handles.runtime);
      const runtime = vi
        .spyOn(handles.runtime, "run")
        .mockImplementation(async function* (request, context) {
          if (request.threadId !== memberThreadId) return yield* run(request, context);
          throw failure === "connection"
            ? new UnavailableModelForAuthError()
            : new ModelProviderRunError("insufficient balance", true);
        });
      try {
        for (let i = 0; i < limit; i++) {
          const due = new Date(Date.now() - (limit - i) * 60_000);
          await handles.prisma.routine.update({
            where: { id: routineId },
            data: { nextRunAt: due },
          });
          await handles.executor.wakeRoutine(routineId, due.toISOString());
          await handles.awaitIdle!();
          expect((await routine()).active).toBe(i + 1 < limit);
        }
        expect(await routine()).toMatchObject({
          failurePausedAt: expect.any(Date),
          nextRunAt: null,
        });
        const messages = await handles.prisma.message.findMany({
          where: { botId: target.botId, role: "bot" },
        });
        const events = await handles.prisma.event.findMany({
          where: {
            threadId: memberThreadId!,
            type: { in: ["routine.updated", "thread.message.created"] },
          },
          orderBy: { seq: "asc" },
          select: { type: true, payload: true },
        });
        expect(events.slice(-2)).toMatchObject([
          { type: "routine.updated", payload: { routineId, active: false } },
          { type: "thread.message.created" },
        ]);
        expect(messages.filter((m) => JSON.stringify(m.blocks).includes("I paused"))).toMatchObject(
          [{ threadId: memberThreadId }],
        );
      } finally {
        runtime.mockRestore();
      }
    },
  );

  it("keeps a creator's personal playbook out of team turns through sharing and handover", async () => {
    const { spaceId } = owner;
    const cookie = await signup();
    const { userId } = await call<Actor>("me", {}, cookie);
    await addMember(userId, "member");
    const { id: botId } = await call<Bot>("bots/create", { name: "Notes" }, cookie, spaceId);
    const target = { botId, spaceId };
    const { revision, audience } = await call<BotAudience>(
      "bots/audience",
      target,
      cookie,
      spaceId,
    );
    expect(audience).toBe("personal");
    await handles.prisma.taughtSkill.create({
      data: {
        ...target,
        userId,
        status: "saved",
        name: "Arrange labels",
        goal: "My personal workflow",
        playbook: { steps: ["Open my personal label sheet"] },
      },
    });
    const runtime = vi.spyOn(handles.runtime, "run");
    async function invoke(viewerCookie: string) {
      const { memberGrant } = await call<ThreadSnapshot>(
        "threads/get",
        { botId },
        viewerCookie,
        spaceId,
      );
      const { runId } = await call<{ runId: string }>(
        "threads/send",
        { botId, memberGrant, text: "Run Arrange labels" },
        viewerCookie,
        spaceId,
      );
      await expectCompleted([runId]);
      return runtime.mock.calls.find(([req]) => req.runId === runId)![0];
    }
    async function expectNoPersonalSkill() {
      const request = await invoke(memberCookie);
      expect(request.instructions).not.toContain("Arrange labels");
      expect(request.prompt).not.toContain("Open my personal label sheet");
    }
    try {
      expect((await invoke(cookie)).prompt).toContain("Open my personal label sheet");
      await call(
        "bots/changeAudience",
        {
          ...target,
          revision,
          change: { kind: "audience", audience: "everyone" },
        },
        cookie,
        spaceId,
      );
      await expectNoPersonalSkill();
      await call("spaces/removeMember", { spaceId, userId });
      const next = await call<BotAudience>("bots/audience", target);
      expect(next.maintainerId).toBe(owner.userId);
      await expectNoPersonalSkill();
      await call("bots/changeAudience", {
        ...target,
        revision: next.revision,
        change: { kind: "mode", sharedChat: true },
      });
      await expectNoPersonalSkill();
    } finally {
      runtime.mockRestore();
    }
  });

  it("runs an explicitly requested private skill beyond the advertised catalog", async () => {
    const { spaceId, userId, openPrivate, runPrivateTurn } = await memberComputerFixture();
    const target = await openPrivate();
    const { id: memberThreadId } = await handles.prisma.thread.findFirstOrThrow({
      where: { userId, memberBotId: target.botId },
    });
    const skill = { spaceId, userId, botId: target.botId, memberThreadId, status: "saved" };
    await handles.prisma.taughtSkill.create({
      data: {
        ...skill,
        goal: "Organize notes",
        name: "Organize notes",
        updatedAt: new Date(0),
        playbook: { steps: ["Group the cards by topic"] },
      },
    });
    await handles.prisma.taughtSkill.createMany({
      data: Array.from({ length: 20 }, (_, index) => ({ ...skill, goal: `New skill ${index}` })),
    });
    let prompt = "";
    await runPrivateTurn(target, "Run Organize notes", async function* (request) {
      prompt = request.prompt;
      yield { type: "text", text: "Done." };
    });
    expect(prompt).toContain("Group the cards by topic");
  });

  it.each(["routines", "skills"])(
    "rejects a private %s list if its grant rotates during the query",
    async (tool) => {
      const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
      const target = await openPrivate();
      const list = (memberGrant = target.memberGrant) =>
        request(`${tool}/list`, { ...target, memberGrant }, cookie, spaceId);
      expect((await list()).status).toBe(200);
      const rotate = async () => {
        await change({ kind: "pause" });
        await change({ kind: "resume" });
      };
      const { routine, taughtSkill } = handles.prisma;
      const read =
        tool === "routines"
          ? vi
              .spyOn(routine, "findMany")
              .mockImplementationOnce(
                () => rotate().then(() => []) as ReturnType<typeof routine.findMany>,
              )
          : vi
              .spyOn(taughtSkill, "findMany")
              .mockImplementationOnce(
                () => rotate().then(() => []) as ReturnType<typeof taughtSkill.findMany>,
              );
      try {
        expect((await list()).status).toBe(404);
        const { memberGrant } = await call<ThreadSnapshot>(
          "threads/get",
          { botId: target.botId },
          cookie,
          spaceId,
        );
        expect(memberGrant).toBeTruthy();
        expect(memberGrant).not.toBe(target.memberGrant);
        expect((await list(memberGrant)).status).toBe(200);
      } finally {
        read.mockRestore();
      }
    },
  );

  it("rejects a private history read if its grant rotates during the query", async () => {
    const { spaceId, userId, cookie, change, openPrivate } = await memberComputerFixture();
    const { botId, memberGrant } = await openPrivate();
    const { id: memberThreadId } = await handles.prisma.thread.findFirstOrThrow({
      where: { userId, memberBotId: botId },
    });
    const { id: routineId } = await handles.prisma.routine.create({
      data: { spaceId, userId, botId, memberThreadId, name: "Timer", prompt: "Check", crons: [] },
    });
    const history = (grant = memberGrant) =>
      request("routines/history", { routineId, memberGrant: grant }, cookie, spaceId);
    expect((await history()).status).toBe(200);
    const runs = handles.prisma.run;
    const find = runs.findMany.bind(runs);
    let fresh: string | undefined;
    const rotate = async () => {
      await change({ kind: "pause" });
      await change({ kind: "resume" });
      fresh = (await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId)).memberGrant;
    };
    const read = vi.spyOn(runs, "findMany").mockImplementationOnce((args) => {
      const result = find(args);
      return rotate().then(() => result) as typeof result;
    });
    try {
      expect((await history()).status).toBe(404);
      expect(fresh).toBeTruthy();
      expect(fresh).not.toBe(memberGrant);
      expect((await history(fresh)).status).toBe(200);
    } finally {
      read.mockRestore();
    }
  });

  it("withholds a private skill if access ends during the expiry check", async () => {
    const { spaceId, userId, cookie, change, openPrivate } = await memberComputerFixture();
    const { botId, memberGrant } = await openPrivate();
    const { id: memberThreadId } = await handles.prisma.thread.findFirstOrThrow({
      where: { userId, memberBotId: botId },
    });
    const { id: skillId } = await handles.prisma.taughtSkill.create({
      data: { spaceId, userId, botId, memberThreadId, status: "saved", goal: "Private notes" },
    });
    const get = () => request("skills/get", { skillId, memberGrant }, cookie, spaceId);
    expect((await get()).status).toBe(200);
    const skills = handles.prisma.taughtSkill;
    const find = skills.findUnique.bind(skills);
    const expiry = vi.spyOn(skills, "findUnique").mockImplementationOnce((args) => {
      const result = find(args);
      return change({ kind: "pause" }).then(() => result) as typeof result;
    });
    try {
      const response = await get();
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("Private notes");
    } finally {
      expiry.mockRestore();
    }
  });

  it.each(["snapshot", "stop", "expiry", "input"])(
    "rejects private teaching %s if the grant ends during screen access",
    async (action) => {
      const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
      const target = await openPrivate();
      const { id } = await call<{ id: string }>(
        "skills/start",
        { ...target, goal: "Inspect private notes" },
        cookie,
        spaceId,
      );
      if (action === "expiry")
        await handles.prisma.taughtSkill.update({
          where: { id },
          data: { expiresAt: new Date(0) },
        });
      const observe = handles.sandbox.observe.bind(handles.sandbox);
      const read =
        action === "input"
          ? vi.spyOn(handles.sandbox, "sendInput").mockImplementationOnce(async () => {
              await change({ kind: "pause" });
            })
          : vi.spyOn(handles.sandbox, "observe").mockImplementationOnce(async (...args) => {
              const snapshot = await observe(...args);
              await change({ kind: "pause" });
              return snapshot;
            });
      try {
        const response =
          action === "input"
            ? await request(
                "computer/input",
                { ...target, kind: "key", payload: { key: "A", skillId: id } },
                cookie,
                spaceId,
              )
            : await request(
                `skills/${action === "expiry" ? "get" : action}`,
                { skillId: id, memberGrant: target.memberGrant },
                cookie,
                spaceId,
              );
        expect(read).toHaveBeenCalledOnce();
        expect(await handles.prisma.taughtSkill.findUnique({ where: { id } })).toBeNull();
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("Inspect private notes");
      } finally {
        read.mockRestore();
      }
    },
  );

  it("withholds a finished private recording when its grant changes during release", async () => {
    const { spaceId, userId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    const { botId, memberGrant } = await openPrivate();
    const threads = handles.prisma.thread;
    const { id: memberThreadId } = await threads.findFirstOrThrow({
      where: { userId, memberBotId: botId },
    });
    const { id: skillId } = await handles.prisma.taughtSkill.create({
      data: { spaceId, userId, botId, memberThreadId, status: "saved", goal: "Private steps" },
    });
    let newLease: string | undefined;
    const renew = async () => {
      await change({ kind: "pause" });
      await change({ kind: "resume" });
      const fresh = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
      expect(fresh.memberGrant).not.toBe(memberGrant);
      const target = { botId, memberGrant: fresh.memberGrant };
      await call("computer/boot", target, cookie, spaceId);
      newLease = (await call<{ leaseId: string }>("computer/takeover", target, cookie, spaceId))
        .leaseId;
    };
    const find = threads.findFirst.bind(threads);
    const release = vi.spyOn(threads, "findFirst").mockImplementationOnce((args) => {
      const result = find(args);
      return renew().then(() => result) as typeof result;
    });
    try {
      const stopped = await request("skills/stop", { skillId, memberGrant }, cookie, spaceId);
      expect(newLease).toBeTruthy();
      expect(await machine()).toMatchObject({ controlLeaseId: newLease, controlHolder: "user" });
      expect(stopped.status).toBe(404);
      expect(await stopped.text()).not.toContain("Private steps");
    } finally {
      release.mockRestore();
    }
  });

  it("withholds a newly stopped private recording if access ends during final cleanup", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    const { id: skillId } = await call<{ id: string }>(
      "skills/start",
      { ...target, goal: "Private steps" },
      cookie,
      spaceId,
    );
    const cancel = handles.jobs.cancel.bind(handles.jobs);
    const cleanup = vi.spyOn(handles.jobs, "cancel").mockImplementation(async (key) => {
      if (key === skillTeachingExpireJobKey(skillId)) await change({ kind: "pause" });
      return cancel(key);
    });
    try {
      const stopped = await request(
        "skills/stop",
        { skillId, memberGrant: target.memberGrant },
        cookie,
        spaceId,
      );
      expect(cleanup).toHaveBeenCalledWith(skillTeachingExpireJobKey(skillId));
      expect(stopped.status).toBe(404);
      expect(await stopped.text()).not.toContain("Private steps");
    } finally {
      cleanup.mockRestore();
    }
  });

  it("does not publish a private draft if access ends during control release", async () => {
    const { spaceId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    const schedule = vi.spyOn(handles.jobs, "enqueue");
    const { id: skillId } = await call<{ id: string }>(
      "skills/start",
      { ...target, goal: "Draft private steps" },
      cookie,
      spaceId,
    ).catch((error) => {
      schedule.mockRestore();
      throw error;
    });
    const expiry = schedule.mock.calls.find(
      ([job]) => job.replaceKey === skillTeachingExpireJobKey(skillId),
    )?.[0];
    schedule.mockRestore();
    if (!expiry) throw new Error("Missing teaching expiry");
    const { memberThreadId } = await machine();
    const revoke = vi
      .spyOn(handles.sandbox, "setScreenControl")
      .mockImplementationOnce(async () => {
        await change({ kind: "pause" });
        await change({ kind: "resume" });
      });
    try {
      const result = await request(
        "skills/stop",
        { skillId, memberGrant: target.memberGrant },
        cookie,
        spaceId,
      );
      expect(revoke).toHaveBeenCalledOnce();
      expect(result.status).toBe(404);
      await reconcilePrivateComputers();
      const fresh = await call<ThreadSnapshot>(
        "threads/get",
        { botId: target.botId },
        cookie,
        spaceId,
      );
      expect(fresh.memberGrant).not.toBe(target.memberGrant);
      await handles.jobs.enqueue({ ...expiry, availableAt: new Date(0) });
      await handles.awaitIdle!();
      const skills = await call(
        "skills/list",
        { botId: target.botId, memberGrant: fresh.memberGrant },
        cookie,
        spaceId,
      );
      expect(skills).toMatchObject([{ id: skillId, status: "draft" }]);
      expect(JSON.stringify(skills)).not.toContain(target.memberGrant!);
      expect(
        await handles.prisma.event.count({
          where: { threadId: memberThreadId!, type: "skill.draft.created" },
        }),
      ).toBe(0);
      expect(
        await handles.prisma.message.count({ where: { threadId: memberThreadId!, role: "bot" } }),
      ).toBe(0);
    } finally {
      revoke.mockRestore();
    }
  });

  it("drops a queued teaching gesture if a new recording starts during display setup", async () => {
    const { spaceId, cookie, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    const start = async (goal: string) =>
      (await call<{ id: string }>("skills/start", { ...target, goal }, cookie, spaceId)).id;
    const stop = (skillId: string) =>
      call("skills/stop", { skillId, memberGrant: target.memberGrant }, cookie, spaceId);
    const scroll = (skillId: string) =>
      request(
        "computer/input",
        { ...target, kind: "scroll", payload: { direction: "up", skillId } },
        cookie,
        spaceId,
      );
    const first = await start("First task");
    let second: string | undefined;
    const send = handles.sandbox.sendInput.bind(handles.sandbox);
    const delivery = vi
      .spyOn(handles.sandbox, "sendInput")
      .mockImplementationOnce(async (...args) => {
        await stop(first);
        second = await start("Second task");
        await send(...args);
      });
    try {
      const stale = await scroll(first);
      expect(stale.status).toBe(409);
      expect(second).toBeTruthy();
      expect((await scroll(second!)).ok).toBe(true);
      delivery.mockRejectedValueOnce(new ComputerScreenUnavailableError());
      const rejected = await request(
        "computer/input",
        {
          ...target,
          kind: "clipboard",
          payload: { sensitive: true, text: "sample", skillId: second },
        },
        cookie,
        spaceId,
      );
      expect(rejected.status).toBe(409);
      const gestures = async (id: string) => {
        const skill = await handles.prisma.taughtSkill.findUniqueOrThrow({ where: { id } });
        return parseRecording(skill.recording).events.filter((event) => event.kind !== "snapshot");
      };
      expect(await gestures(first)).toEqual([]);
      expect(await gestures(second!)).toMatchObject([{ kind: "scroll", type: "up" }]);
    } finally {
      delivery.mockRestore();
      if (second) await stop(second);
    }
  });

  it("denies private input when access ends on the last recording read", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    const { id: skillId } = await call<{ id: string }>(
      "skills/start",
      { ...target, goal: "Inspect private notes" },
      cookie,
      spaceId,
    );
    const skills = handles.prisma.taughtSkill;
    const find = skills.findFirst.bind(skills);
    const send = vi.spyOn(handles.sandbox, "sendInput");
    let reads = 0;
    const read = vi.spyOn(skills, "findFirst").mockImplementation((args) => {
      const result = find(args);
      if (args?.where?.status !== "recording" || ++reads !== 2) return result;
      return change({ kind: "pause" }).then(() => result) as typeof result;
    });
    try {
      const result = await request(
        "computer/input",
        { ...target, kind: "key", payload: { key: "A", skillId } },
        cookie,
        spaceId,
      );
      expect(reads).toBe(2);
      expect(send).not.toHaveBeenCalled();
      expect(result.status).toBe(404);
    } finally {
      read.mockRestore();
      send.mockRestore();
    }
  });

  it("reuses the original private skill card and event after a long conversation", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    const { id: skillId } = await call<{ id: string }>(
      "skills/start",
      { ...target, goal: "Export steps" },
      cookie,
      spaceId,
    );
    const skill = { skillId, memberGrant: target.memberGrant };
    const threadId = (await machine()).memberThreadId!;
    const { nextEventSeq } = await handles.prisma.thread.update({
      where: { id: threadId },
      data: { nextEventSeq: { increment: 50 } },
    });
    await handles.prisma.event.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        spaceId,
        threadId,
        botId: target.botId,
        seq: nextEventSeq - 50 + index,
        type: "skill.draft.created",
        payload: { skillId: randomUUID() },
      })),
    });
    await call("skills/stop", skill, cookie, spaceId);
    const cards = () =>
      handles.prisma.message.findMany({
        where: { threadId, blocks: { array_contains: [{ kind: "skill_draft", skillId }] } },
        select: { id: true, blocks: true },
      });
    const [original] = await cards();
    const { nextMessageSeq } = await handles.prisma.thread.update({
      where: { id: threadId },
      data: { nextMessageSeq: { increment: 100 } },
    });
    await handles.prisma.message.createMany({
      data: Array.from({ length: 100 }, (_, index) => ({
        threadId,
        seq: nextMessageSeq - 100 + index,
        role: "bot",
        blocks: [{ kind: "text", text: "Later" }],
      })),
    });
    await call("skills/get", skill, cookie, spaceId);
    await call("skills/stop", skill, cookie, spaceId);
    await call("skills/save", { ...skill, name: "Export" }, cookie, spaceId);
    expect(await cards()).toMatchObject([
      { id: original!.id, blocks: [{ name: "Export", status: "saved" }] },
    ]);
    expect(
      await handles.prisma.event.count({
        where: {
          threadId,
          type: "skill.draft.created",
          payload: { path: ["skillId"], equals: skillId },
        },
      }),
    ).toBe(1);
  });

  it("rejects stale private skill runs and writes without changing the saved skill", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const { botId, memberGrant } = await openPrivate();
    const { id: skillId } = await call<{ id: string }>(
      "skills/start",
      { botId, memberGrant, goal: "Private steps" },
      cookie,
      spaceId,
    );
    const skill = { skillId, memberGrant };
    await call("skills/stop", skill, cookie, spaceId);
    const playbook = buildPlaybookFromRecording("Initial steps", []);
    await call("skills/updateDraft", { ...skill, playbook }, cookie, spaceId);
    await call("skills/save", { ...skill, name: "Original" }, cookie, spaceId);
    const { threadId: memberThreadId } = await call<ThreadSnapshot>(
      "threads/get",
      { botId },
      cookie,
      spaceId,
    );
    const draft = () =>
      handles.prisma.message.findFirstOrThrow({
        where: { threadId: memberThreadId, role: "bot" },
      });
    expect((await draft()).blocks).toMatchObject([
      { kind: "skill_draft", name: "Original", status: "saved", playbook },
    ]);
    const skills = handles.prisma.taughtSkill;
    const find = skills.findFirst.bind(skills);
    for (const action of ["save", "updateDraft", "remove"]) {
      const current = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
      const read = vi.spyOn(skills, "findFirst").mockImplementationOnce((args) => {
        const result = find(args);
        return result.then(async (row) => {
          await change({ kind: "pause" });
          await change({ kind: "resume" });
          return row;
        }) as typeof result;
      });
      try {
        const write = await request(
          `skills/${action}`,
          {
            skillId,
            memberGrant: current.memberGrant,
            ...(action !== "remove" && { name: "New steps" }),
            ...(action === "updateDraft" && {
              playbook: buildPlaybookFromRecording("New steps", []),
            }),
          },
          cookie,
          spaceId,
        );
        expect(read).toHaveBeenCalledOnce();
        expect(write.status, action).toBe(404);
      } finally {
        read.mockRestore();
      }
    }
    expect(await skills.findUnique({ where: { id: skillId } })).toMatchObject({
      name: "Original",
      playbook,
    });
    expect((await draft()).blocks).toMatchObject([{ name: "Original", status: "saved", playbook }]);
    expect(
      await handles.prisma.event.count({
        where: { threadId: memberThreadId, type: "skill.saved" },
      }),
    ).toBe(1);
    const fresh = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
    expect(fresh.memberGrant).not.toBe(memberGrant);
    const statuses = [];
    for (const action of ["testRun", "remove"]) {
      const result = await request(`skills/${action}`, { skillId, memberGrant }, cookie, spaceId);
      statuses.push(result.status);
    }
    expect(await handles.prisma.run.count({ where: { threadId: memberThreadId } })).toBe(0);
    expect(
      await call("skills/get", { skillId, memberGrant: fresh.memberGrant }, cookie, spaceId),
    ).toMatchObject({
      id: skillId,
      status: "saved",
    });
    expect(statuses).toEqual([404, 404]);
  });

  it("revokes only the old terminal when control changes during connection", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const takeover = () => call<{ leaseId: string }>("computer/takeover", target, cookie, spaceId);
    const first = await takeover();
    const screenControl = vi.spyOn(handles.sandbox, "setScreenControl");
    let replacement: string | undefined;
    const connect = vi
      .spyOn(handles.sandbox, "connectTerminal")
      .mockImplementationOnce(async () => {
        await call("computer/release", target, cookie, spaceId);
        replacement = (await takeover()).leaseId;
        screenControl.mockClear();
        return { url: "https://terminal.example.test/old" };
      });
    try {
      const response = await request("computer/terminalUrl", target, cookie, spaceId);
      expect(response.status).toBe(409);
      expect(screenControl).toHaveBeenCalledOnce();
      expect(screenControl).toHaveBeenCalledWith(
        expect.anything(),
        false,
        expect.anything(),
        first.leaseId,
      );
      expect(replacement).toBeTruthy();
      expect((await machine()).controlLeaseId).toBe(replacement);
      // A takeover from Terminal can reach the desktop before the screen stream does.
      let installed: string | undefined;
      screenControl.mockImplementation(async (_ref, interactive, _context, token) => {
        installed = interactive ? token : undefined;
      });
      connect.mockImplementationOnce(async (_ref, request) => {
        if (!installed || request.controlToken !== installed) throw new Error("No screen control");
        return { url: "https://terminal.example.test/new" };
      });
      const renewed = await call<{ url: string }>("computer/terminalUrl", target, cookie, spaceId);
      expect(installed).toBe(replacement);
      expect(renewed.url).toBeTruthy();
    } finally {
      connect.mockRestore();
      screenControl.mockRestore();
    }
  });

  it("denies a private screen if access ends after status while the provider connects", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const { leaseId } = await call<{ leaseId: string }>(
      "computer/takeover",
      target,
      cookie,
      spaceId,
    );
    expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
      state: "running",
    });
    const revoke = vi.spyOn(handles.sandbox, "setScreenControl");
    const connect = vi.spyOn(handles.sandbox, "connectScreen").mockImplementationOnce(async () => {
      await change({ kind: "pause" });
      revoke.mockClear();
      return {
        url: "https://screen.example.test/hidden",
        mimeType: "text/html",
        close: async () => undefined,
      };
    });
    try {
      const screen = () => request("computer/screenUrl", target, cookie, spaceId);
      const response = await screen();
      expect(connect).toHaveBeenCalledOnce();
      expect(response.status).toBe(404);
      expect(revoke).toHaveBeenCalledWith(expect.anything(), false, expect.anything(), leaseId);
      expect(await response.text()).not.toContain("hidden");
      expect((await screen()).status).toBe(404);
      for (const path of ["boot", "heartbeat", "release", "reset", "stop"]) {
        expect((await request(`computer/${path}`, target, cookie, spaceId)).status, path).toBe(404);
      }
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      connect.mockRestore();
      revoke.mockRestore();
    }
  });

  it("withholds private computer status when access ends during the lease read", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const leases = handles.prisma.computerExecutionLease;
    const find = leases.findUnique.bind(leases);
    const read = vi.spyOn(leases, "findUnique").mockImplementationOnce((args) => {
      const result = find(args);
      return result.then(async (row) => {
        await change({ kind: "pause" });
        return row;
      }) as typeof result;
    });
    try {
      const pending = await request("computer/status", target, cookie, spaceId);
      expect(read).toHaveBeenCalled();
      const next = await request("computer/status", target, cookie, spaceId);
      for (const response of [pending, next]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          json: { data: { memberAccessDenied: true } },
        });
      }
    } finally {
      read.mockRestore();
    }
  });

  it("commits teaching events with the recording before access changes during scheduling", async () => {
    const { spaceId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const { memberThreadId } = await machine();
    const events = () =>
      handles.prisma.event.findMany({
        where: {
          threadId: memberThreadId!,
          type: { in: ["computer.takeover.granted", "skill.teaching.started"] },
        },
        orderBy: { seq: "asc" },
        select: { seq: true, type: true },
      });
    let before: Awaited<ReturnType<typeof events>> = [];
    const enqueue = handles.jobs.enqueue.bind(handles.jobs);
    const schedule = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
      await enqueue(job);
      if (job.name === "computer.control-expire") {
        before = await events();
        await change({ kind: "pause" });
        await change({ kind: "resume" });
      }
    });
    try {
      const response = await request(
        "skills/start",
        { ...target, goal: "Private steps" },
        cookie,
        spaceId,
      );
      expect(response.status).toBe(404);
      expect(await events()).toEqual(before);
      expect(before.map((e) => e.type)).toEqual([
        "computer.takeover.granted",
        "skill.teaching.started",
      ]);
    } finally {
      schedule.mockRestore();
    }
  });

  it("recovers a private recording when the expiry queue is offline at start", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const enqueue = handles.jobs.enqueue.bind(handles.jobs);
    const schedule = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
      if (job.name === "computer.control-expire" || job.name === "skill.teaching-expire")
        throw new Error("Queue offline");
      await enqueue(job);
    });
    const response = await request(
      "skills/start",
      { ...target, goal: "Check notes" },
      cookie,
      spaceId,
    ).finally(() => schedule.mockRestore());
    const { id } = await handles.prisma.taughtSkill.findFirstOrThrow({
      where: { botId: target.botId, status: "recording" },
    });
    await handles.prisma.taughtSkill.update({
      where: { id },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await createJobReconciler({ prisma: handles.prisma, jobs: handles.jobs }).reconcileOnce();
    await handles.awaitIdle!();
    expect(await handles.prisma.taughtSkill.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "draft",
    });
    expect((await machine()).controlLeaseId).toBeNull();
    expect(response.status).toBe(200);
  });

  it.each([
    ["member", "teach"],
    ["creator", "teach"],
    ["member", "release"],
    ["creator", "release"],
    ["member", "failure"],
    ["member", "reuse"],
    ["creator", "reuse"],
  ])("settles a delayed %s takeover after %s during scheduling", async (scope, action) => {
    const fixture = await memberComputerFixture();
    const { spaceId } = fixture;
    const { botId, memberGrant } = await fixture.openPrivate();
    const cookie = scope === "member" ? fixture.cookie : ownerCookie;
    const target = { botId, memberGrant: scope === "member" ? memberGrant : undefined };
    await call("computer/boot", target, cookie, spaceId);
    const send = vi.spyOn(handles.sandbox, "sendInput");
    const enqueue = handles.jobs.enqueue.bind(handles.jobs);
    let intercepted = false;
    let skillId: string | undefined;
    const schedule = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
      if (job.name !== "computer.control-expire" || intercepted) return enqueue(job);
      intercepted = true;
      if (action === "release") {
        await enqueue(job);
        await call("computer/release", target, cookie, spaceId);
        return;
      }
      if (action === "reuse") {
        await call("computer/takeover", target, cookie, spaceId);
        await call("computer/screenUrl", target, cookie, spaceId);
      }
      if (action === "teach") {
        const skill = await call<{ id: string }>(
          "skills/start",
          { ...target, goal: "Check my notes" },
          cookie,
          spaceId,
        );
        skillId = skill.id;
      }
      throw new Error("Queue offline");
    });
    try {
      const response = await request("computer/takeover", target, cookie, spaceId);
      expect(intercepted).toBe(true);
      const current = await call<{ controlHolder: string }>(
        "computer/status",
        target,
        cookie,
        spaceId,
      );
      if (action !== "release") {
        expect(response.status).toBe(200);
        if (action === "teach") expect(skillId).toBeTruthy();
        expect(current.controlHolder).toBe("user");
        await call(
          "computer/input",
          { ...target, kind: "key", payload: { key: "A", skillId } },
          cookie,
          spaceId,
        );
        expect(send.mock.calls[0]?.[0].controlGeneration).toBeGreaterThan(0);
        if (action === "failure") {
          const { id } = await fixture.machine();
          await handles.prisma.computer.update({
            where: { id },
            data: { controlLeaseExpiresAt: new Date(Date.now() - 1_000) },
          });
          await createJobReconciler({ prisma: handles.prisma, jobs: handles.jobs }).reconcileOnce();
          await handles.awaitIdle!();
          expect((await fixture.machine()).controlLeaseId).toBeNull();
        }
      } else {
        expect(current.controlHolder).not.toBe("user");
        expect(response.status).toBe(409);
        expect(
          await handles.prisma.event.count({
            where: { botId, type: "computer.takeover.granted" },
          }),
        ).toBe(0);
      }
    } finally {
      schedule.mockRestore();
      send.mockRestore();
      if (skillId)
        await call("skills/stop", { skillId, memberGrant: target.memberGrant }, cookie, spaceId);
    }
  });

  it("does not publish a takeover after access ends during expiry scheduling", async () => {
    const { spaceId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const { memberThreadId } = await machine();
    const enqueue = handles.jobs.enqueue.bind(handles.jobs);
    const schedule = vi.spyOn(handles.jobs, "enqueue").mockImplementation(async (job) => {
      await enqueue(job);
      if (job.name === "computer.control-expire") {
        await change({ kind: "pause" });
        await change({ kind: "resume" });
      }
    });
    try {
      const response = await request("computer/takeover", target, cookie, spaceId);
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ name: "computer.control-expire" }),
      );
      expect(response.status).toBe(404);
      expect(
        await handles.prisma.event.count({
          where: { threadId: memberThreadId!, type: "computer.takeover.granted" },
        }),
      ).toBe(0);
    } finally {
      schedule.mockRestore();
    }
  });

  it("keeps a late takeover from displacing a private routine that acquired the screen first", async () => {
    const { openPrivate, machine, runPrivateRoutine, takeoverDuring } =
      await memberComputerFixture();
    const target = await openPrivate();
    const observe = vi.spyOn(handles.sandbox, "observe");
    let status: number | undefined;
    try {
      await runPrivateRoutine(target, async function* ({ runId }) {
        yield { type: "tool", name: "list_files", args: { path: "" }, executionId: "list" };
        const result = await takeoverDuring(target, (tx, computerId) =>
          tx.computerExecutionLease.create({
            data: {
              computerId,
              botId: target.botId,
              runId,
              fence: 1,
              expiresAt: new Date(Date.now() + 60_000),
            },
          }),
        );
        status = result.status;
        yield { type: "tool", name: "computer_observe", args: {}, executionId: "look" };
        yield { type: "text", text: "Checked." };
      });
      expect(status).toBe(409);
      expect((await machine()).controlLeaseId).toBeNull();
      expect(
        await handles.prisma.event.count({
          where: { botId: target.botId, type: "computer.takeover.granted" },
        }),
      ).toBe(0);
      expect(observe).toHaveBeenCalledOnce();
    } finally {
      observe.mockRestore();
    }
  });

  it("reports a concurrent stop as a takeover conflict without hiding the private chat", async () => {
    const { spaceId, cookie, openPrivate, machine, takeoverDuring } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const { id } = await machine();
    try {
      const result = await takeoverDuring(target, (tx, computerId) =>
        tx.computer.update({
          where: { id: computerId },
          data: { state: "suspending", stopRequestedAt: new Date() },
        }),
      );
      expect(result.status).toBe(409);
      expect(await machine()).toMatchObject({ controlLeaseId: null });
      expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
        powerState: "stopping",
      });
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it("does not give a delayed takeover the control lease from a renewed grant", async () => {
    const { spaceId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const sandbox: SandboxProvider = handles.sandbox;
    const original = sandbox.provisionKind;
    sandbox.provisionKind = async () => {
      sandbox.provisionKind = original;
      await change({ kind: "pause" });
      await reconcilePrivateComputers();
      await change({ kind: "resume" });
      const { botId } = target;
      const { memberGrant } = await call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
      expect(memberGrant).not.toBe(target.memberGrant);
      const next = { botId, memberGrant };
      await call("computer/boot", next, cookie, spaceId);
      const current = await call<{ leaseId: string }>("computer/takeover", next, cookie, spaceId);
      expect(current.leaseId).toBeTruthy();
      expect(await call("computer/takeover", next, cookie, spaceId)).toEqual(current);
      return "fake";
    };
    try {
      const response = await request("computer/takeover", target, cookie, spaceId);
      expect(response.status).toBe(404);
      expect(await machine()).toMatchObject({ controlHolder: "user" });
    } finally {
      sandbox.provisionKind = original;
    }
  });

  it("keeps a provider routing outage distinct from losing access to the private chat", async () => {
    const { spaceId, cookie, openPrivate, change, machine } = await memberComputerFixture();
    const target = await openPrivate();
    const sandbox: SandboxProvider = handles.sandbox;
    const original = sandbox.provisionKind;
    const unavailable = vi.fn(async () => {
      throw new Error("Provider routing unavailable");
    });
    const boot = () => request("computer/boot", target, cookie, spaceId);
    try {
      sandbox.provisionKind = unavailable;
      expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
        privateUnavailable: "unavailable",
      });
      expect((await boot()).status).toBe(503);
      sandbox.provisionKind = original;
      expect((await boot()).status).toBe(200);
      const { id } = await machine();
      sandbox.provisionKind = unavailable;
      expect((await request("computer/stop", target, cookie, spaceId)).status).toBe(503);
      const teaching = await request(
        "skills/start",
        { ...target, goal: "Review" },
        cookie,
        spaceId,
      );
      expect(teaching.status).toBe(503);
      expect(await machine()).toMatchObject({ id, state: "running" });
      unavailable.mockImplementationOnce(async () => {
        await change({ kind: "pause" });
        throw new Error("Provider routing unavailable");
      });
      const denied = await boot();
      expect(denied.status).toBe(404);
      expect(await denied.json()).toMatchObject({ json: { data: { memberAccessDenied: true } } });
    } finally {
      sandbox.provisionKind = original;
    }
  });

  it("keeps a private run and chat when the deployment switches to this Mac", async () => {
    const { spaceId, userId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const { memberThreadId } = await machine();
    const scope = {
      spaceId,
      botId: target.botId,
      threadId: memberThreadId!,
      userId,
      status: "running",
    };
    const task = await handles.prisma.task.create({ data: { ...scope, prompt: "Check files" } });
    const run = await handles.prisma.run.create({
      data: { ...scope, taskId: task.id, trigger: "user", memberGrant: target.memberGrant },
    });
    const sandbox: SandboxProvider = handles.sandbox;
    const original = sandbox.provisionKind;
    try {
      sandbox.provisionKind = async () => "desktop";
      expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
        privateUnavailable: "unavailable",
      });
      const files = await request("computer/files", { ...target, path: "." }, cookie, spaceId);
      const teaching = await request(
        "skills/start",
        { ...target, goal: "Review" },
        cookie,
        spaceId,
      );
      const current = await handles.prisma.run.findUniqueOrThrow({ where: { id: run.id } });
      expect([files.status, teaching.status, current.status]).toEqual([503, 503, "running"]);
      sandbox.provisionKind = original;
      expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
        state: "running",
      });
    } finally {
      sandbox.provisionKind = original;
      await handles.prisma.task.deleteMany({ where: { id: task.id } });
    }
  });

  it.each([
    ["computer/boot", "cold"],
    ["skills/start", "cold"],
    ["computer/boot", "running"],
  ] as const)(
    "rechecks the private grant if routing fails during %s (%s)",
    async (route, state) => {
      const { spaceId, cookie, openPrivate, change } = await memberComputerFixture();
      const target = await openPrivate();
      const sandbox: SandboxProvider = handles.sandbox;
      const original = sandbox.provisionKind;
      const power = sandbox.providerForPower;
      const input = route === "skills/start" ? { ...target, goal: "Review" } : target;
      try {
        if (state === "running") {
          await call("computer/boot", target, cookie, spaceId);
          sandbox.providerForPower = () => sandbox;
        }
        for (const pause of [false, true]) {
          let first = true;
          sandbox.provisionKind = async () => {
            if (first) {
              first = false;
              return "fake";
            }
            if (pause) await change({ kind: "pause" });
            throw new Error("Routing unavailable during setup");
          };
          const response = await request(route, input, cookie, spaceId);
          expect(response.status).toBe(pause ? 404 : 503);
          if (pause) {
            expect(await response.json()).toMatchObject({
              json: { data: { memberAccessDenied: true } },
            });
          }
        }
      } finally {
        sandbox.provisionKind = original;
        sandbox.providerForPower = power;
      }
    },
  );

  it("treats an owner computer switch as temporary while the private grant is valid", async () => {
    const { spaceId, cookie, openPrivate, change } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const files = () => request("computer/files", { ...target, path: "." }, cookie, spaceId);
    const switching = (computerSwitching: boolean) =>
      handles.prisma.bot.update({ where: { id: target.botId }, data: { computerSwitching } });
    await switching(true);
    try {
      expect((await files()).status).toBe(503);
      expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
        privateUnavailable: "unavailable",
      });
    } finally {
      await switching(false);
    }
    expect((await files()).status).toBe(200);
    await change({ kind: "pause" });
    expect((await files()).status).toBe(404);
  });

  it.each(["active", "replaced", "lost reply", "empty reply"])(
    "rechecks screen control after connection failure (%s)",
    async (scenario) => {
      const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
      const target = await openPrivate();
      await call("computer/boot", target, cookie, spaceId);
      const takeover = () =>
        call<{ leaseId: string }>("computer/takeover", target, cookie, spaceId);
      const first = await takeover();
      const generation = (await machine()).screenGeneration;
      const sandbox: SandboxProvider = handles.sandbox;
      const original = sandbox.provisionKind;
      const revoke = vi.spyOn(handles.sandbox, "setScreenControl");
      let replacement: string | undefined;
      const connect = vi
        .spyOn(handles.sandbox, "connectScreen")
        .mockImplementationOnce(async () => {
          if (scenario !== "active") {
            await call("computer/release", target, cookie, spaceId);
            replacement = (await takeover()).leaseId;
            revoke.mockClear();
          }
          if (scenario === "lost reply") throw new SandboxUnavailableError();
          if (scenario === "empty reply")
            return { url: null, mimeType: "text/html", close: async () => undefined };
          sandbox.provisionKind = async () => {
            throw new Error("Cannot verify the screen route");
          };
          return {
            url: "https://screen.example.test/hidden",
            mimeType: "text/html",
            close: async () => undefined,
          };
        });
      try {
        const response = await request("computer/screenUrl", target, cookie, spaceId);
        expect(response.status).toBe(scenario === "empty reply" ? 200 : 503);
        expect(connect.mock.calls[0]?.[0].controlGeneration).toBe(generation);
        expect(await response.text()).not.toContain("hidden");
        if (scenario === "active") {
          expect(revoke).not.toHaveBeenCalled();
          expect((await machine()).controlLeaseId).toBe(first.leaseId);
          return;
        }
        expect(revoke).toHaveBeenCalledOnce();
        expect(revoke).toHaveBeenCalledWith(
          expect.objectContaining({ controlGeneration: generation }),
          false,
          expect.anything(),
          first.leaseId,
        );
        expect(replacement).toBeTruthy();
        const current = await machine();
        expect(current.controlLeaseId).toBe(replacement);
        expect(current.screenGeneration).toBeGreaterThan(generation);
      } finally {
        sandbox.provisionKind = original;
        connect.mockRestore();
        revoke.mockRestore();
      }
    },
  );

  it("withholds a private file if access ends during the read", async () => {
    const { spaceId, cookie, change, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const read = vi.spyOn(handles.sandbox, "readFile").mockImplementationOnce(async () => {
      await change({ kind: "pause" });
      return Buffer.from("Working notes");
    });
    try {
      const preview = () =>
        request("computer/readFile", { ...target, path: "notes.md" }, cookie, spaceId);
      const response = await preview();
      expect(response.status).toBe(404);
      const body = await response.text();
      expect(body).not.toContain("Working notes");
      expect(JSON.parse(body).json.data).toMatchObject({ memberAccessDenied: true });
      expect((await preview()).status).toBe(404);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  it.each(["run", "takeover"])(
    "saves newer private files after a %s even if the provider already stopped",
    async (activity) => {
      const { spaceId, cookie, openPrivate, machine, runPrivateTurn } =
        await memberComputerFixture();
      const target = await openPrivate();
      const use = (route: string, extra: object = {}) =>
        call(route, { ...target, ...extra }, cookie, spaceId);
      const path = "notes.md";
      const upload = async (text: string) => {
        await use("computer/takeover");
        await use("computer/uploadFile", {
          path,
          contentBase64: Buffer.from(text).toString("base64"),
        });
        await use("computer/release");
      };
      await use("computer/boot");
      await upload("Original");
      await use("computer/stop");
      await use("computer/boot");
      if (activity === "takeover") {
        await upload("Updated");
      } else {
        await runPrivateTurn(target, "Update my notes.", async function* () {
          yield {
            type: "tool",
            name: "write_file",
            args: { path, content: "Updated" },
            executionId: "write",
          };
          yield { type: "text", text: "Updated." };
        });
      }
      expect(await use("computer/readFile", { path })).toMatchObject({ content: "Updated" });
      const { providerRef } = await machine();
      const inspect = handles.sandbox.inspectPowerState;
      handles.sandbox.inspectPowerState = async (ref) =>
        ref.providerRef === providerRef ? "stopped" : "unknown";
      try {
        await use("computer/stop");
      } finally {
        handles.sandbox.inspectPowerState = inspect;
      }
      expect(await use("computer/readFile", { path, source: "saved" })).toMatchObject({
        content: "Updated",
      });
    },
  );

  it.each(["reset", "update"])(
    "only blocks creator computer %s for a run on that computer",
    async (action) => {
      const { spaceId, userId, openPrivate, machine, cookie } = await memberComputerFixture();
      const target = await openPrivate();
      const { botId } = target;
      await call("computer/boot", { botId });
      await call("computer/status", target, cookie, spaceId);
      const { memberThreadId } = await machine();
      const thread = await handles.prisma.thread.findUniqueOrThrow({ where: { botId } });
      const start = async (threadId: string, userId: string, memberGrant?: string | null) => {
        const scope = { spaceId, botId, threadId, userId, status: "running" };
        const task = await handles.prisma.task.create({
          data: { ...scope, prompt: "Check files" },
        });
        return handles.prisma.run.create({
          data: { ...scope, taskId: task.id, trigger: "user", memberGrant },
        });
      };
      const own = await start(thread.id, owner.userId);
      const memberRun = await start(memberThreadId!, userId, target.memberGrant);
      const maintain = () => request(`computer/${action}`, { botId });
      try {
        expect((await maintain()).status).toBe(409);
        await handles.prisma.run.update({ where: { id: own.id }, data: { status: "completed" } });
        expect((await maintain()).status).toBe(200);
        expect(
          await handles.prisma.run.findUniqueOrThrow({ where: { id: memberRun.id } }),
        ).toMatchObject({
          status: "running",
        });
      } finally {
        await handles.prisma.task.deleteMany({
          where: { id: { in: [own.taskId, memberRun.taskId] } },
        });
      }
    },
  );

  it.each(["member", "creator"])(
    "keeps a %s lesson in control when an old expiry races a renewal of the same lease",
    async (scope) => {
      const fixture = await memberComputerFixture();
      const { spaceId } = fixture;
      const { botId, memberGrant } = await fixture.openPrivate();
      const cookie = scope === "member" ? fixture.cookie : ownerCookie;
      const target = { botId, memberGrant: scope === "member" ? memberGrant : undefined };
      await call("computer/boot", target, cookie, spaceId);
      const { leaseId } = await call<{ leaseId: string }>(
        "computer/takeover",
        target,
        cookie,
        spaceId,
      );
      const computers = handles.prisma.computer;
      const { id } = await computers.findFirstOrThrow({ where: { controlLeaseId: leaseId } });
      const expiresAt = new Date(Date.now() + 60_000);
      await computers.update({ where: { id }, data: { controlLeaseExpiresAt: expiresAt } });
      const find = computers.findUnique.bind(computers);
      let skillId: string | undefined;
      const read = vi.spyOn(computers, "findUnique").mockImplementationOnce((args) => {
        const result = find(args);
        return result.then(async (computer) => {
          const skill = await call<{ id: string }>(
            "skills/start",
            { ...target, goal: "Open notes" },
            cookie,
            spaceId,
          );
          skillId = skill.id;
          return computer;
        }) as typeof result;
      });
      const revoke = vi.spyOn(handles.sandbox, "setScreenControl");
      try {
        const deps = { ...handles, events: createThreadEvents(handles.prisma) };
        expect(await expireComputerControl(deps, id, leaseId, expiresAt)).toBe(false);
        expect(skillId).toBeTruthy();
        expect(revoke).not.toHaveBeenCalled();
        expect(await computers.findUnique({ where: { id } })).toMatchObject({
          controlHolder: "user",
          controlLeaseId: leaseId,
        });
        await call(
          "computer/input",
          { ...target, kind: "key", payload: { key: "A", skillId } },
          cookie,
          spaceId,
        );
      } finally {
        read.mockRestore();
        revoke.mockRestore();
        if (skillId)
          await call("skills/stop", { skillId, memberGrant: target.memberGrant }, cookie, spaceId);
      }
    },
  );

  it.each(["member", "creator"])(
    "keeps a %s lesson in control if a manual release finishes late",
    async (scope) => {
      const fixture = await memberComputerFixture();
      const { spaceId } = fixture;
      const { botId, memberGrant } = await fixture.openPrivate();
      const cookie = scope === "member" ? fixture.cookie : ownerCookie;
      const target = { botId, memberGrant: scope === "member" ? memberGrant : undefined };
      await call("computer/boot", target, cookie, spaceId);
      const { leaseId } = await call<{ leaseId: string }>(
        "computer/takeover",
        target,
        cookie,
        spaceId,
      );
      let skillId: string | undefined;
      const revoke = vi
        .spyOn(handles.sandbox, "setScreenControl")
        .mockImplementationOnce(async () => {
          const lesson = await call<{ id: string }>(
            "skills/start",
            { ...target, goal: "Open notes" },
            cookie,
            spaceId,
          );
          skillId = lesson.id;
        });
      try {
        await call("computer/release", target, cookie, spaceId);
        expect(skillId).toBeTruthy();
        const current =
          scope === "member"
            ? await fixture.machine()
            : await handles.prisma.computer.findFirstOrThrow({
                where: { bots: { some: { id: botId } } },
              });
        expect(current.controlHolder).toBe("user");
        expect(current.controlLeaseId).not.toBe(leaseId);
        await call(
          "computer/input",
          { ...target, kind: "key", payload: { key: "A", skillId } },
          cookie,
          spaceId,
        );
      } finally {
        revoke.mockRestore();
        if (skillId)
          await call("skills/stop", { skillId, memberGrant: target.memberGrant }, cookie, spaceId);
      }
    },
  );

  it.each(["delayed", "failed"])(
    "keeps a new recording in control after a %s previous release",
    async (release) => {
      const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
      const target = await openPrivate();
      const start = async (goal: string) =>
        (await call<{ id: string }>("skills/start", { ...target, goal }, cookie, spaceId)).id;
      const skill = (skillId: string) => ({ skillId, memberGrant: target.memberGrant });
      const first = await start("First task");
      const original = (await machine()).controlLeaseId;
      let second: string | undefined;
      const revoke = vi
        .spyOn(handles.sandbox, "setScreenControl")
        .mockImplementationOnce(async () => {
          if (release === "failed") throw new Error("Provider unavailable");
          second = await start("Second task");
        });
      try {
        const stopped = await request("skills/stop", skill(first), cookie, spaceId);
        expect(revoke).toHaveBeenCalled();
        expect(stopped.ok).toBe(release === "delayed");
        if (release === "failed") second = await start("Second task");
        expect(second).toBeTruthy();
        await call("skills/get", skill(first), cookie, spaceId);
        const current = await machine();
        expect(current.controlLeaseId).toBeTruthy();
        expect(current.controlLeaseId).not.toBe(original);
        await call(
          "computer/input",
          { ...target, kind: "key", payload: { key: "A", skillId: second } },
          cookie,
          spaceId,
        );
      } finally {
        revoke.mockRestore();
        if (second) await call("skills/stop", skill(second), cookie, spaceId);
      }
    },
  );

  it("keeps the winning private teaching lease when two starts overlap", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/boot", target, cookie, spaceId);
    const starts = await Promise.all(
      ["First task", "Second task"].map((goal) =>
        request("skills/start", { ...target, goal }, cookie, spaceId),
      ),
    );
    expect(starts.map((response) => response.status).sort()).toEqual([200, 409]);
    const { json } = await starts.find((response) => response.ok)!.json();
    await call(
      "skills/stop",
      { skillId: json.id, memberGrant: target.memberGrant },
      cookie,
      spaceId,
    );
    expect(await machine()).toMatchObject({ controlLeaseId: null });
  });

  it("cancels the private run and releases its lease only once teaching can start", async () => {
    const { spaceId, cookie, userId, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/status", target, cookie, spaceId);
    const { id: computerId, memberThreadId } = await machine();
    const scope = {
      spaceId,
      userId,
      botId: target.botId,
      threadId: memberThreadId!,
      status: "running",
    };
    const task = await handles.prisma.task.create({
      data: { ...scope, prompt: "Check the screen" },
    });
    const run = await handles.prisma.run.create({
      data: { ...scope, taskId: task.id, trigger: "user", memberGrant: target.memberGrant },
    });
    const lease = await handles.prisma.computerExecutionLease.create({
      data: {
        computerId,
        botId: target.botId,
        runId: run.id,
        expiresAt: new Date(Date.now() + 300_000),
      },
    });
    const progress = await handles.prisma.event.create({
      data: {
        spaceId,
        threadId: memberThreadId!,
        botId: target.botId,
        runId: run.id,
        type: "thread.progress",
        seq: 9500,
        payload: {},
      },
    });
    const sandbox: SandboxProvider = handles.sandbox;
    const original = sandbox.provisionKind;
    const create = vi.spyOn(handles.sandbox, "provision");
    try {
      for (const stage of ["route", "dispatch"]) {
        let reads = 0;
        sandbox.provisionKind = async () => {
          if (stage === "route" && ++reads > 1) throw new Error("Routing unavailable");
          return "fake";
        };
        if (stage === "dispatch") create.mockRejectedValueOnce(new SandboxUnavailableError());
        const failed = await request(
          "skills/start",
          { ...target, goal: "Show a task" },
          cookie,
          spaceId,
        );
        expect(failed.status).toBe(503);
        expect((await handles.prisma.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
          "running",
        );
        expect(
          (await handles.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status,
        ).toBe("running");
        expect(await handles.prisma.event.count({ where: { id: progress.id } })).toBe(1);
        expect(
          await handles.prisma.computerExecutionLease.count({
            where: { id: lease.id, expiresAt: { gt: new Date() } },
          }),
        ).toBe(1);
        expect(
          await handles.prisma.taughtSkill.count({
            where: { memberThreadId, status: "recording" },
          }),
        ).toBe(0);
      }
    } finally {
      sandbox.provisionKind = original;
      create.mockRestore();
    }
    const teaching = await call<{ id: string }>(
      "skills/start",
      { ...target, goal: "Show a task" },
      cookie,
      spaceId,
    );
    try {
      expect(await handles.prisma.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "cancelled",
      });
      const live = await handles.prisma.computerExecutionLease.count({
        where: { id: lease.id, runId: run.id, expiresAt: { gt: new Date() } },
      });
      expect(live).toBe(0);
      expect(await handles.prisma.event.count({ where: { id: progress.id } })).toBe(0);
    } finally {
      await call(
        "skills/stop",
        { skillId: teaching.id, memberGrant: target.memberGrant },
        cookie,
        spaceId,
      );
    }
  });

  it("keeps a member's screen lease when the creator starts teaching the same bot", async () => {
    const { openPrivate, machine, runPrivateTurn } = await memberComputerFixture();
    const target = await openPrivate();
    const act = vi.spyOn(handles.sandbox, "act");
    try {
      const runId = await runPrivateTurn(target, "Move the pointer.", async function* () {
        yield { type: "tool", name: "computer_observe", args: {}, executionId: "observe" };
        const { id } = await call<{ id: string }>("skills/start", {
          botId: target.botId,
          goal: "Teach on the original computer",
        });
        yield {
          type: "tool",
          name: "computer_act",
          args: { actions: [{ kind: "move", x: 10, y: 10 }] },
          executionId: "move",
        };
        await call("skills/stop", { skillId: id });
        yield { type: "text", text: "Done." };
      });
      const { providerRef, screenGeneration } = await machine();
      expect(act).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef }),
        expect.anything(),
        expect.objectContaining({ runId, releasedControlGeneration: screenGeneration }),
      );
    } finally {
      act.mockRestore();
    }
  });

  it("does not resolve an in-flight private allocation on manual stop", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/status", target, cookie, spaceId);
    const { id } = await machine();
    const providerRef = `allocation:${randomUUID()}`;
    const sandbox: SandboxProvider = handles.sandbox;
    const resolve = sandbox.resolveAllocation;
    const lookup = vi.fn().mockResolvedValue(null);
    sandbox.resolveAllocation = lookup;
    try {
      await handles.prisma.computer.update({
        where: { id },
        data: { state: "booting", providerRef },
      });
      const stop = await request("computer/stop", target, cookie, spaceId);
      expect(stop.status).toBe(409);
      expect(lookup).not.toHaveBeenCalled();
      expect(await machine()).toMatchObject({ state: "booting", providerRef });
      expect(
        await handles.prisma.computerAllocationCleanup.count({ where: { lookupRef: providerRef } }),
      ).toBe(0);
    } finally {
      sandbox.resolveAllocation = resolve;
      await handles.prisma.computerAllocationCleanup.deleteMany({
        where: { lookupRef: providerRef },
      });
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it("protects a slow member boot and releases the screen after a cold start", async () => {
    const { spaceId, cookie, openPrivate, machine } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/status", target, cookie, spaceId);
    const { id: computerId } = await machine();
    const release = vi.spyOn(handles.sandbox, "releaseScreen");
    const run = handles.runtime.run.bind(handles.runtime);
    let otherBoot: number | undefined;
    const runtime = vi
      .spyOn(handles.runtime, "run")
      .mockImplementation(async function* (input, context) {
        if (input.botId !== target.botId) return yield* run(input, context);
        const where = { id: computerId };
        await handles.prisma.computer.update({
          where,
          data: { state: "booting", updatedAt: new Date(0) },
        });
        // A status read also tries to reclaim stale boots, even without a screen lease.
        expect(await call("computer/status", target, cookie, spaceId)).toMatchObject({
          state: "booting",
        });
        otherBoot = (await request("computer/boot", target, cookie, spaceId)).status;
        await handles.prisma.computer.update({ where, data: { state: "stopped" } });
        yield { type: "tool", name: "computer_observe", args: {}, executionId: "observe" };
        yield { type: "text", text: "Ready." };
      });
    try {
      const { runId } = await call<{ runId: string }>(
        "threads/send",
        { ...target, text: "Check the screen." },
        cookie,
        spaceId,
      );
      await handles.awaitIdle!();
      expect(otherBoot).toBe(409);
      await expectCompleted([runId]);
      expect(release).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runId }), {
        onlyIfRunning: true,
      });
    } finally {
      runtime.mockRestore();
      release.mockRestore();
    }
  });

  it("rolls back a fresh private computer when access ends during provider startup", async () => {
    const { spaceId, cookie, openPrivate, change, machine } = await memberComputerFixture();
    const target = await openPrivate();
    let candidate: string | null = null;
    const prepare = vi.spyOn(handles.sandbox, "prepare").mockImplementationOnce(async () => {
      candidate = (await machine()).providerRef;
      await change({ kind: "pause" });
    });
    const destroy = vi.spyOn(handles.sandbox, "destroy");
    try {
      expect((await request("computer/boot", target, cookie, spaceId)).ok).toBe(false);
      expect(candidate).toBeTruthy();
      expect(destroy).toHaveBeenCalledOnce();
      expect(destroy.mock.calls[0]?.[0].providerRef).toBe(candidate);
      await reconcilePrivateComputers();
      expect(await machine()).toMatchObject({
        state: "stopped",
        memberCleanup: null,
        providerRef: null,
      });
    } finally {
      prepare.mockRestore();
      destroy.mockRestore();
    }
  });

  it("sends power and save events only to the active member chat", async () => {
    const { spaceId, cookie, openPrivate, machine, change } = await memberComputerFixture();
    const input = await openPrivate();
    await call("computer/status", input, cookie, spaceId);
    const computer = await machine();
    const events = createThreadEvents(handles.prisma);
    const append = vi.spyOn(events, "append");
    const emit = async () => {
      const deps = { prisma: handles.prisma, events };
      await publishComputerPowerStatus(deps, computer, "suspended");
      await notifyWorkspaceSaveChanged(deps, computer);
    };
    await emit();
    const target = {
      botId: input.botId,
      threadId: computer.memberThreadId,
      type: "computer.status",
    };
    expect(append.mock.calls.map(([event]) => event)).toMatchObject([
      { ...target, payload: { status: "suspended" } },
      { ...target, payload: { workspaceSaveChanged: true } },
    ]);
    await change({ kind: "pause" });
    await emit();
    expect(append).toHaveBeenCalledTimes(2);
  });

  it.each(["booting", "suspending"])(
    "settles a withdrawn %s claim with no allocated resource",
    async (state) => {
      const { spaceId, cookie, openPrivate, machine, change } = await memberComputerFixture();
      await call("computer/status", await openPrivate(), cookie, spaceId);
      const { id } = await machine();
      await handles.prisma.computer.update({ where: { id }, data: { state } });
      await change({ kind: "pause" });
      await reconcilePrivateComputers();
      expect(await machine()).toMatchObject({ memberCleanup: "stop", state });
      await handles.prisma.computer.update({ where: { id }, data: { updatedAt: new Date(0) } });
      await reconcilePrivateComputers();
      await reconcilePrivateComputers();
      expect(await machine()).toMatchObject({
        state: "stopped",
        providerRef: null,
        memberCleanup: null,
      });
      expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(false);
    },
  );

  async function privateBootFixture(sandbox: SandboxProvider) {
    const {
      spaceId,
      userId,
      cookie,
      openPrivate,
      machine,
      change,
      runPrivateTurn,
      runPrivateRoutine,
    } = await memberComputerFixture();
    const target = await openPrivate();
    await call("computer/status", target, cookie, spaceId);
    const { id, homeKey } = await machine();
    const deps = {
      ...handles,
      sandbox,
      home: new LocalAgentHomeStore(dataDir, handles.prisma),
      events: createThreadEvents(handles.prisma),
    };
    const boot = (
      onProgress?: Parameters<typeof provisionComputer>[4],
      signal = new AbortController().signal,
    ) =>
      provisionComputer(
        deps,
        id,
        {
          ...target,
          spaceId,
          userId,
          operationId: id,
          traceId: id,
          signal,
        },
        "none",
        onProgress,
      );
    const status = () => call<ComputerStatus>("computer/status", target, cookie, spaceId);
    const reset = () => request("computer/reset", target, cookie, spaceId);
    return {
      id,
      homeKey,
      deps,
      boot,
      machine,
      change,
      spaceId,
      userId,
      status,
      reset,
      cookie,
      target,
      runPrivateTurn,
      runPrivateRoutine,
    };
  }

  it("keeps private files and teaching on the running provider when the default changes", async () => {
    const original = Object.assign(new FakeSandboxProvider(), {
      inspectPowerState: async () => "running" as const,
      keepAlive: vi.fn(async () => {}),
    });
    const { spaceId, cookie, target, boot, machine, runPrivateTurn } =
      await privateBootFixture(original);
    const ref = await boot();
    const sandbox: SandboxProvider = handles.sandbox;
    const { provisionKind, providerForPower } = sandbox;
    const use = <T>(route: string, extra: object = {}) =>
      call<T>(route, { ...target, ...extra }, cookie, spaceId);
    const observe = vi.spyOn(original, "observe");
    const input = vi.spyOn(original, "sendInput");
    try {
      sandbox.provisionKind = async () => "docker";
      sandbox.providerForPower = (computer) =>
        computer.providerRef === ref.providerRef ? original : undefined;
      const path = "guide.md";
      const contentBase64 = Buffer.from("Private").toString("base64");
      await use("computer/heartbeat");
      expect(original.keepAlive).toHaveBeenCalledOnce();
      await use("computer/boot");
      const { id: skillId } = await use<{ id: string }>("skills/start", { goal: "Review" });
      await use("computer/input", { kind: "scroll", payload: { direction: "up", skillId } });
      expect(observe).toHaveBeenCalled();
      expect(input).toHaveBeenCalledOnce();
      await use("computer/uploadFile", { path, contentBase64 });
      expect(await use("computer/files", { path: "." })).toContainEqual(
        expect.objectContaining({ path }),
      );
      expect(await use("computer/readFile", { path })).toMatchObject({ content: "Private" });
      expect(await use("computer/downloadFile", { path })).toMatchObject({ contentBase64 });
      await use("skills/stop", { skillId });
      observe.mockClear();
      const release = vi.spyOn(original, "releaseScreen");
      const runId = await runPrivateTurn(target, "Update my guide.", async function* () {
        yield { type: "tool", name: "computer_observe", args: {}, executionId: "look" };
        yield {
          type: "tool",
          name: "write_file",
          args: { path, content: "Updated" },
          executionId: "write",
        };
        yield { type: "tool", name: "attach_file", args: { path }, executionId: "attach" };
        yield { type: "text", text: "Updated." };
      });
      expect(observe).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(await use("computer/readFile", { path })).toMatchObject({ content: "Updated" });
      expect(
        await handles.prisma.artifact.findFirst({ where: { runId, name: path } }),
      ).toMatchObject({
        memberThreadId: (await machine()).memberThreadId,
        size: Buffer.byteLength("Updated"),
      });
      sandbox.providerForPower = () => undefined;
      const files = await request("computer/files", { ...target, path: "." }, cookie, spaceId);
      expect(files.status).toBe(503);
      const teaching = await request(
        "skills/start",
        { ...target, goal: "Review" },
        cookie,
        spaceId,
      );
      expect(teaching.status).toBe(503);
      const grants = () =>
        handles.prisma.event.count({
          where: { botId: target.botId, type: "computer.takeover.granted" },
        });
      const previous = await grants();
      const takeover = () => request("computer/takeover", target, cookie, spaceId);
      expect((await takeover()).status).toBe(503);
      expect(await grants()).toBe(previous);
      expect(await machine()).toMatchObject({ controlLeaseId: null, providerRef: ref.providerRef });
      sandbox.providerForPower = () => original;
      const { leaseId } = await use<{ leaseId: string }>("computer/takeover");
      sandbox.providerForPower = () => undefined;
      expect((await takeover()).status).toBe(503);
      expect((await machine()).controlLeaseId).toBe(leaseId);
      expect(await grants()).toBe(previous + 1);
      sandbox.providerForPower = () => original;
      await use("computer/release");
    } finally {
      sandbox.provisionKind = provisionKind;
      sandbox.providerForPower = providerForPower;
    }
  });

  it("does not report a lost cloud creation response as a confirmed stop", async () => {
    const create = vi.fn().mockRejectedValue(new Error("Lost create response"));
    const sandbox = new DaytonaSandboxProvider({ apiKey: "test-key" }, { create, get: vi.fn() });
    const { id, machine, change, boot } = await privateBootFixture(sandbox);
    try {
      await expect(boot()).rejects.toThrow("Lost create response");
      expect(create).toHaveBeenCalledOnce();
      await change({ kind: "pause" });
      await reconcilePrivateComputers();
      expect(await machine()).toMatchObject({
        state: "quarantined",
        memberCleanup: "stop",
        providerRef: null,
      });
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it.each(["E2B", "CreateOS", "Box", "Daytona"] as const)(
    "allows retry and retirement when a private %s create is cancelled before dispatch",
    async (provider) => {
      const cancelled = new Error("Cancelled before dispatch");
      const create = vi.fn().mockRejectedValue(cancelled);
      const config = { apiKey: "test-key" };
      const sandbox: SandboxProvider = {
        E2B: new E2BSandboxProvider(config.apiKey, { create, connect: vi.fn(), pause: vi.fn() }),
        CreateOS: new CreateOSSandboxProvider({ ...config, fetch: create }),
        Box: new BoxSandboxProvider(config),
        Daytona: new DaytonaSandboxProvider(config, { create, get: vi.fn() }),
      }[provider];
      const original = sandbox.provision.bind(sandbox);
      const { id, boot, machine, change, deps } = await privateBootFixture(sandbox);
      const cancelBoot = () => {
        const abort = new AbortController();
        vi.spyOn(sandbox, "provision").mockImplementationOnce((request, context) =>
          original(
            {
              ...request,
              beforeWorkspaceReplacement: async (ref) => {
                await request.beforeWorkspaceReplacement!(ref);
                abort.abort(cancelled);
              },
            },
            context,
          ),
        );
        return boot(undefined, abort.signal);
      };
      const fetch =
        provider === "Box" ? vi.spyOn(globalThis, "fetch").mockImplementation(create) : null;
      try {
        await expect(cancelBoot()).rejects.toBe(cancelled);
        expect(await machine()).toMatchObject({ state: "error", providerRef: null });
        await expect(cancelBoot()).rejects.toBe(cancelled);
        expect(create).not.toHaveBeenCalled();
        await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        await reconcileMemberComputers(deps);
        expect(await handles.prisma.computer.findUnique({ where: { id } })).toBeNull();
      } finally {
        fetch?.mockRestore();
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  async function delayedAllocationFixture() {
    const create = vi.fn().mockRejectedValue(new Error("Lost create response"));
    const list = vi.fn().mockReturnValue({ hasNext: false });
    const kill = vi.fn().mockResolvedValue(true);
    const provider = () =>
      new E2BSandboxProvider("test-key", {
        create,
        list,
        kill,
        connect: vi.fn(),
        pause: vi.fn(),
      });
    const fixture = await privateBootFixture(provider());
    const reveal = () =>
      list.mockReturnValueOnce({
        hasNext: true,
        async nextItems() {
          this.hasNext = false;
          return [{ sandboxId: "delayed", metadata: create.mock.calls[0]![0].metadata }];
        },
      });
    const read = () => handles.prisma.computer.findUnique({ where: { id: fixture.id } });
    return { ...fixture, provider, create, kill, list, reveal, read };
  }

  it.each(["boot", "withdraw", "retire"])(
    "retries a lost deletion by sandbox id after a restart during %s",
    async (path) => {
      const { id, deps, boot, change, provider, create, kill, list, read, reveal } =
        await delayedAllocationFixture();
      try {
        await expect(boot()).rejects.toThrow("Lost create response");
        const retire = () => change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        if (path === "retire") await retire();
        if (path === "withdraw") await change({ kind: "pause" });
        reveal();
        // The first DELETE succeeded remotely but its reply was lost. A repeat finds no sandbox.
        kill.mockRejectedValueOnce(new Error("Lost delete response")).mockResolvedValueOnce(false);
        if (path === "boot") await expect(boot()).rejects.toThrow("Lost delete response");
        else await reconcileMemberComputers(deps);
        expect(kill).toHaveBeenCalledOnce();
        expect((await read())?.providerRef).toBeTruthy();
        if (path === "boot") await retire();
        await reconcileMemberComputers({ ...deps, sandbox: provider() });
        if (path === "withdraw") {
          expect(await read()).toMatchObject({ providerRef: null, memberCleanup: null });
        } else expect(await read()).toBeNull();
        expect(kill.mock.calls.map(([id]) => id)).toEqual(["delayed", "delayed"]);
        expect(create).toHaveBeenCalledOnce();
        expect(list).toHaveBeenCalledOnce();
      } finally {
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it.each(["boot", "withdraw", "retire"])(
    "unblocks %s after repeated empty listings and still deletes a late allocation by its old ID",
    async (path) => {
      const { id, deps, change, boot, provider, create, kill, list, reveal, read, homeKey } =
        await delayedAllocationFixture();
      const receipts = handles.prisma.computerAllocationCleanup;
      try {
        await expect(boot()).rejects.toThrow("Lost create response");
        const where = { lookupRef: (await read())!.providerRef! };
        if (path === "withdraw") await change({ kind: "pause" });
        if (path === "retire") await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        const retry = async () => {
          if (path === "boot") await expect(boot()).rejects.toThrow();
          else await reconcileMemberComputers(deps);
        };
        await retry();
        expect((await read())?.providerRef).toBe(where.lookupRef);
        expect(await receipts.findUnique({ where })).toMatchObject({ nextAttemptAt: null });
        await receipts.update({ where, data: { createdAt: new Date(0) } });
        list.mockReturnValueOnce({
          hasNext: true,
          nextItems: async () => {
            throw new Error("offline");
          },
        });
        await retry();
        expect((await read())?.providerRef).toBe(where.lookupRef);
        await retry();
        if (path === "boot") {
          expect(create).toHaveBeenCalledTimes(2);
          expect((await read())?.providerRef).toMatch(/^allocation:/);
          expect((await read())?.providerRef).not.toBe(where.lookupRef);
        } else if (path === "withdraw") {
          expect(await read()).toMatchObject({ memberCleanup: null, providerRef: null });
        } else expect(await read()).toBeNull();
        const retained = await read();
        expect(kill).not.toHaveBeenCalled();
        expect((await receipts.findUniqueOrThrow({ where })).nextAttemptAt).not.toBeNull();
        const reconcile = async () => {
          await receipts.update({ where, data: { nextAttemptAt: new Date(0) } });
          await reconcileMemberComputers({ ...deps, sandbox: provider() });
        };
        await reconcile();
        expect(kill).not.toHaveBeenCalled();
        reveal();
        kill.mockRejectedValueOnce(new Error("Lost delete response")).mockResolvedValueOnce(false);
        await reconcile();
        expect(kill).toHaveBeenCalledOnce();
        expect((await receipts.findUniqueOrThrow({ where })).cleanupRef).toBeTruthy();
        await reconcile();
        expect(kill.mock.calls.map(([id]) => id)).toEqual(["delayed", "delayed"]);
        expect(await receipts.findUnique({ where })).toBeNull();
        expect(await read()).toEqual(retained);
      } finally {
        await receipts.deleteMany({ where: { homeKey } });
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it("retries a missing private allocation and remembers its deletion across a home cleanup failure", async () => {
    const { id, deps, boot, machine, change, spaceId, userId, kill, list, reveal, read } =
      await delayedAllocationFixture();
    const remove = vi.spyOn(deps.home, "removeHome").mockRejectedValueOnce(new Error("Busy"));
    try {
      await expect(boot()).rejects.toThrow("Lost create response");
      const { providerRef } = await machine();
      expect(providerRef).toMatch(/^allocation:/);
      await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
      await reconcileMemberComputers(deps);
      expect(await read()).toMatchObject({ providerRef, memberCleanup: "retire" });
      expect(remove).not.toHaveBeenCalled();

      // Departure also visits detached computers. It must not take over an active retirement.
      kill.mockImplementationOnce(async () => {
        await call("spaces/removeMember", { spaceId, userId });
        return true;
      });
      reveal();
      await reconcileMemberComputers(deps);
      expect(kill).toHaveBeenCalledWith("delayed", expect.anything());
      expect(await read()).toMatchObject({ providerRef: null, memberCleanup: "retire" });
      await reconcileMemberComputers(deps);
      expect(await read()).toBeNull();
      expect(list).toHaveBeenCalledTimes(2);
      expect(kill).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it.each(["error", "quarantined"])(
    "retires an allocation when the member leaves during the withdrawal stop (%s)",
    async (state) => {
      const { id, deps, boot, change, spaceId, userId, kill, list, reveal, read } =
        await delayedAllocationFixture();
      try {
        await expect(boot()).rejects.toThrow("Lost create response");
        await change({ kind: "pause" });
        if (state === "quarantined") {
          await handles.prisma.computer.update({ where: { id }, data: { state } });
        }
        expect(await read()).toMatchObject({ state, memberCleanup: "stop" });
        const { people } = await call<SpaceMembers>("spaces/members", { spaceId });
        const computerRevision = people.find((p) => p.userId === userId)!.computerRevision;
        reveal();
        kill.mockImplementationOnce(async () => {
          await call("spaces/removeMember", { spaceId, userId, computerRevision });
          return true;
        });
        await reconcileMemberComputers(deps);
        expect(await read()).toMatchObject({
          memberCleanup: "retire",
          providerRef: null,
          stopRequestedAt: null,
        });
        await reconcileMemberComputers(deps);
        expect(await read()).toBeNull();
        expect(list).toHaveBeenCalledOnce();
        expect(kill).toHaveBeenCalledOnce();
      } finally {
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it.each(["original", "superseded"])(
    "binds a late stop confirmation to the exact private request (%s)",
    async (claim) => {
      const { spaceId, cookie, openPrivate, machine, change } = await memberComputerFixture();
      const target = await openPrivate();
      await call("computer/status", target, cookie, spaceId);
      const { id } = await machine();
      const where = { id };
      const providerRef = "pending-instance";
      await handles.prisma.computer.update({
        where,
        data: { state: "error", providerRef, restorePending: true },
      });
      const nextRequest = new Date(Date.now() + 60_000);
      const stop = vi.spyOn(handles.sandbox, "stop").mockImplementationOnce(async () => {
        await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        if (claim === "superseded") {
          await handles.prisma.computer.update({ where, data: { stopRequestedAt: nextRequest } });
        }
        return "gone" as const;
      });
      try {
        const response = await request("computer/stop", target, cookie, spaceId);
        expect(stop).toHaveBeenCalledOnce();
        expect(await handles.prisma.computer.findUnique({ where })).toMatchObject({
          memberCleanup: "retire",
          providerRef: claim === "original" ? null : providerRef,
          stopRequestedAt: claim === "original" ? null : nextRequest,
        });
        expect(response.status).toBe(409);
      } finally {
        stop.mockRestore();
        await handles.prisma.computer.deleteMany({ where });
      }
    },
  );

  it.each([false, true])(
    "keeps restorePending=%s across a failed private Docker resume and retry",
    async (restorePending) => {
      const sandbox = new DockerSandboxProvider("http://supervisor.test", "fixture");
      const { id, boot, machine } = await privateBootFixture(sandbox);
      await handles.prisma.computer.update({
        where: { id },
        data: { state: "suspended", kind: "docker", providerRef: "old-container", restorePending },
      });
      const stop = vi.spyOn(sandbox, "stop").mockResolvedValue(undefined);
      vi.spyOn(sandbox, "releaseScreen").mockResolvedValue(undefined);
      vi.spyOn(sandbox, "prepare").mockRejectedValueOnce(new Error("Setup interrupted"));
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () =>
          Response.json({ id: "old-container", resumed: true, started: true }),
        );
      try {
        await expect(boot()).rejects.toThrow("Setup interrupted");
        expect(stop).toHaveBeenCalledOnce();
        expect(await machine()).toMatchObject({ providerRef: "old-container", restorePending });
        const progress = vi.fn();
        await expect(boot(progress)).resolves.toMatchObject({ providerRef: "old-container" });
        expect(progress.mock.calls.some(([stage]) => stage === "restoring")).toBe(restorePending);
        expect(await machine()).toMatchObject({ state: "running", restorePending: false });
      } finally {
        fetch.mockRestore();
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it("retires a replacement container by name when the supervisor response is lost", async () => {
    const sandbox = new DockerSandboxProvider("http://supervisor.test", "fixture");
    const { id, homeKey, deps, boot, change } = await privateBootFixture(sandbox);
    const suspend = () =>
      handles.prisma.computer.update({
        where: { id },
        data: { state: "suspended", kind: "docker", providerRef: "old-container" },
      });
    const restore = vi.spyOn(sandbox, "importWorkspace").mockResolvedValue(undefined);
    const removed: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method === "POST") throw new Error("Lost replace response");
      const key = new URL(String(url)).pathname.split("/").at(-1)!;
      if (init?.method === "DELETE") removed.push(key);
      return Response.json(
        { id: key, powerState: "gone", ok: true },
        { status: key === "old-container" ? 404 : 200 },
      );
    });
    try {
      await suspend();
      fetch.mockResolvedValueOnce(
        Response.json({ id: "old-container", resumed: true, started: true }),
      );
      await expect(boot()).resolves.toMatchObject({ providerRef: "old-container" });
      expect(restore).not.toHaveBeenCalled();
      await suspend();
      await expect(boot()).rejects.toThrow(/supervisor/);
      await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
      await reconcileMemberComputers(deps);
      expect(removed).toEqual([containerNameFor(homeKey)]);
      expect(await handles.prisma.computer.findUnique({ where: { id } })).toBeNull();
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([401, 429, 503])(
    "distinguishes rejected and ambiguous Box creates (%i)",
    async (status) => {
      const sandbox = new BoxSandboxProvider({ apiKey: "test-key" });
      const { id, boot, machine, change, deps } = await privateBootFixture(sandbox);
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ message: "Rejected" }, { status }));
      try {
        await expect(boot()).rejects.toThrow();
        if (status === 503) {
          expect(await machine()).toMatchObject({ state: "quarantined", providerRef: null });
          return;
        }
        expect(await machine()).toMatchObject({ state: "error", providerRef: null });
        await expect(boot()).rejects.toThrow();
        expect(fetch).toHaveBeenCalledTimes(2);
        fetch.mockRestore();
        await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        await reconcileMemberComputers(deps);
        expect(await handles.prisma.computer.findUnique({ where: { id } })).toBeNull();
        expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(false);
      } finally {
        fetch.mockRestore();
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it("allows retry and retirement after a definitive CreateOS rejection", async () => {
    const reject = vi.fn(async () => new Response(null, { status: 401 }));
    const sandbox = new CreateOSSandboxProvider({ apiKey: "test-key", fetch: reject });
    const { id, boot, machine, change, deps } = await privateBootFixture(sandbox);
    try {
      await expect(boot()).rejects.toThrow();
      expect(await machine()).toMatchObject({ state: "error", providerRef: null });
      await expect(boot()).rejects.toThrow();
      expect(reject).toHaveBeenCalledTimes(2);
      await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
      await reconcileMemberComputers(deps);
      expect(await handles.prisma.computer.findUnique({ where: { id } })).toBeNull();
      expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(false);
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it.each(["503", "cancellation after dispatch"])(
    "keeps an ambiguous CreateOS create fenced without a provider ID (%s)",
    async (failure) => {
      const abort = new AbortController();
      const sandbox = new CreateOSSandboxProvider({
        apiKey: "test-key",
        fetch: async () => {
          if (failure === "503") return new Response(null, { status: 503 });
          abort.abort();
          throw abort.signal.reason;
        },
      });
      const { id, boot, machine, status, reset } = await privateBootFixture(sandbox);
      try {
        await expect(boot(undefined, abort.signal)).rejects.toThrow();
        expect(await machine()).toMatchObject({ state: "quarantined", providerRef: null });
        expect((await reset()).status).toBe(409);
        expect(await status()).toMatchObject({ powerState: "quarantined", canReset: false });
      } finally {
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it("retains the CreateOS ID when readiness and rollback both fail", async () => {
    const sandbox = new CreateOSSandboxProvider({
      apiKey: "test-key",
      fetch: async (_url, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 503 });
        return Response.json({
          status: "success",
          data: { id: "known-sandbox", status: "failed" },
        });
      },
    });
    const { id, boot, machine } = await privateBootFixture(sandbox);
    try {
      await expect(boot()).rejects.toThrow();
      expect(await machine()).toMatchObject({ state: "quarantined", providerRef: "known-sandbox" });
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it.each(["stop", "retire"])(
    "rotates failed %s requests so an unavailable provider cannot starve other members",
    async (cleanup) => {
      const { spaceId, userId } = owner;
      const blocked = Array.from({ length: 20 }, () => randomUUID());
      const ready = randomUUID();
      const ids = [...blocked, ready];
      if (cleanup === "stop") {
        const { openPrivate } = await memberComputerFixture();
        const { botId } = await openPrivate();
        await handles.prisma.thread.createMany({
          data: blocked.map((id) => ({ id, spaceId, userId: id, memberBotId: botId })),
        });
      }
      try {
        await handles.prisma.computer.createMany({
          data: ids.map((id, index) => {
            const retained = id !== ready && cleanup === "stop";
            return {
              id,
              spaceId,
              userId: retained ? id : userId,
              scope: "member",
              scopeKey: retained ? `member:${id}` : `retired:${id}`,
              homeKey: `member-${id}`,
              kind: "fake",
              memberCleanup: retained ? "stop" : "retire",
              state: retained ? "running" : "suspended",
              updatedAt: new Date(1_000 + index),
              ...(retained && { memberThreadId: id, controlLeaseId: id }),
              ...(id !== ready && { providerRef: id, providerAuthority: "offline" }),
            };
          }),
        });
        await reconcilePrivateComputers();
        await reconcilePrivateComputers();
        expect(await handles.prisma.computer.findUnique({ where: { id: ready } })).toBeNull();
        const pending = await handles.prisma.computer.findMany({ where: { id: { in: blocked } } });
        expect(pending).toHaveLength(blocked.length);
        for (const machine of pending)
          expect(machine).toMatchObject({
            memberCleanup: cleanup,
            controlLeaseId: cleanup === "stop" ? machine.id : null,
          });
      } finally {
        await handles.prisma.computer.deleteMany({ where: { id: { in: ids } } });
        if (cleanup === "stop")
          await handles.prisma.thread.deleteMany({ where: { id: { in: blocked } } });
      }
    },
  );

  it.each(["withdraw", "scan first", "retire directly"])(
    "keeps an interrupted cloud allocation fenced without a provider lookup key (%s)",
    async (order) => {
      const { spaceId, cookie, openPrivate, machine, change } = await memberComputerFixture();
      await call("computer/status", await openPrivate(), cookie, spaceId);
      const { id } = await machine();
      try {
        const boot = await handles.prisma.computer.update({
          where: { id },
          data: { kind: "daytona", state: "booting", updatedAt: new Date(0) },
        });
        if (order === "scan first") await refreshStaleBoot(handles, boot);
        if (order !== "retire directly") {
          await change({ kind: "pause" });
          await reconcilePrivateComputers();
          await reconcilePrivateComputers();
          expect(await machine()).toMatchObject({ state: "quarantined", memberCleanup: "stop" });
          await change({ kind: "resume" });
        }
        await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
        await reconcilePrivateComputers();
        await reconcilePrivateComputers();
        expect(await handles.prisma.computer.findUnique({ where: { id } })).toMatchObject({
          state: "quarantined",
          memberCleanup: "retire",
          memberThreadId: null,
        });
        expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(true);
      } finally {
        await handles.prisma.computer.deleteMany({ where: { id } });
      }
    },
  );

  it("keeps an abandoned private restore queued until the provider confirms shutdown", async () => {
    const { spaceId, cookie, openPrivate, change, machine } = await memberComputerFixture();
    await call("computer/boot", await openPrivate(), cookie, spaceId);
    const { id, providerRef, homeKey } = await machine();
    await handles.prisma.computer.update({
      where: { id },
      data: { state: "restoring", updatedAt: new Date(0) },
    });
    await change({ kind: "pause" });
    const stopComputer = handles.sandbox.stop.bind(handles.sandbox);
    let attempts = 0;
    const stop = vi.spyOn(handles.sandbox, "stop").mockImplementation((ref, context) => {
      if (ref.providerRef === providerRef) {
        attempts++;
        if (attempts === 1) return Promise.reject(new Error("unconfirmed stop"));
      }
      return stopComputer(ref, context);
    });
    try {
      await reconcilePrivateComputers();
      expect(attempts).toBe(0);
      expect(await machine()).toMatchObject({ state: "quarantined", memberCleanup: "stop" });
      await reconcilePrivateComputers();
      expect(attempts).toBe(1);
      expect(await machine()).toMatchObject({ state: "quarantined", memberCleanup: "stop" });
      expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(true);
      await reconcilePrivateComputers();
      expect(attempts).toBe(2);
      expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(false);
      expect(await machine()).toMatchObject({
        state: "needs_recovery",
        restorePending: true,
        memberCleanup: null,
        homeKey,
        providerRef,
      });
    } finally {
      stop.mockRestore();
    }
  });

  it("delivers the accepted files and text when a private reply reaches the attachment limit", async () => {
    const { spaceId, cookie, openPrivate } = await memberComputerFixture();
    const target = await openPrivate();
    const run = handles.runtime.run.bind(handles.runtime);
    const runtime = vi
      .spyOn(handles.runtime, "run")
      .mockImplementation(async function* (request, context) {
        if (request.botId !== target.botId) return yield* run(request, context);
        const path = "draft.md";
        yield {
          type: "tool",
          name: "write_file",
          args: { path, content: "Draft" },
          executionId: "write",
        };
        for (let i = 0; i <= ATTACHMENT_MAX_COUNT; i++) {
          const name = `draft-${i}.md`;
          yield { type: "tool", name: "attach_file", args: { path, name }, executionId: name };
        }
        yield { type: "text", text: "Attached." };
      });
    try {
      const { runId } = await call<{ runId: string }>(
        "threads/send",
        { ...target, text: "Attach the drafts." },
        cookie,
        spaceId,
      );
      await handles.awaitIdle!();
      const chat = await call<ThreadSnapshot>(
        "threads/get",
        { botId: target.botId },
        cookie,
        spaceId,
      );
      const reply = chat.messages.find(
        (message) => message.runId === runId && message.role === "bot",
      );
      expect(reply?.blocks).toMatchObject([
        ...Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, i) => ({
          kind: "file",
          name: `draft-${i}.md`,
        })),
        { kind: "text", text: "Attached." },
      ]);
    } finally {
      runtime.mockRestore();
    }
  });

  it("keeps a retiring member computer in quota until cleanup releases its slot", async () => {
    const { spaceId, cookie, change, openPrivate, machine } = await memberComputerFixture();
    await call("computer/boot", await openPrivate(), cookie, spaceId);
    const { id, providerAuthority } = await machine();
    const computers = handles.prisma.computer;
    // The periodic reconciler can run before the quota check. Keep the provider unavailable.
    await computers.update({ where: { id }, data: { providerAuthority: "offline" } });
    await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
    await reconcilePrivateComputers();
    expect(await computers.findUnique({ where: { id } })).toMatchObject({
      memberCleanup: "retire",
      memberThreadId: null,
    });
    const input = await openPrivate();
    const status = () => call("computer/status", input, cookie, spaceId);
    vi.stubEnv("SANDBOX_MAX_COMPUTERS_PER_USER", "1");
    try {
      expect(await status()).toMatchObject({
        privateUnavailable: "limit",
        kind: "none",
        canUpdate: false,
        terminalAvailable: false,
      });
      await computers.update({ where: { id }, data: { providerAuthority } });
      await reconcilePrivateComputers();
      await expect.poll(() => computers.findUnique({ where: { id } })).toBeNull();
      expect(await status()).toMatchObject({ kind: "fake", mode: "dedicated" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("blocks Space deletion until the last detached private computer is reclaimed", async () => {
    const { id: spaceId } = await call<{ id: string }>("spaces/create", { name: "Temporary" });
    const { id: botId } = await call<Bot>(
      "bots/create",
      { name: "Planner", audience: "everyone", computerMode: "dedicated" },
      ownerCookie,
      spaceId,
    );
    const target = { botId, spaceId };
    const change = async (change: ChangeAudience["change"]) => {
      const { revision } = await call<BotAudience>("bots/audience", target, ownerCookie, spaceId);
      await call("bots/changeAudience", { ...target, revision, change }, ownerCookie, spaceId);
    };
    await change({ kind: "mode", sharedChat: false });
    await change({ kind: "assign", userId: member.userId });
    const { memberGrant, threadId } = await call<ThreadSnapshot>(
      "threads/get",
      { botId },
      memberCookie,
      spaceId,
    );
    await call("computer/status", { botId, memberGrant }, memberCookie, spaceId);
    const { id } = await handles.prisma.computer.update({
      where: { memberThreadId: threadId },
      data: { kind: "createos", state: "quarantined", providerRef: null, restorePending: true },
    });
    const navigation = async () =>
      (await call<SpaceNavigation>("spaces/list")).spaces.find((space) => space.id === spaceId);
    try {
      await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
      await call("bots/remove", { botId, deleteMemories: true }, ownerCookie, spaceId);
      const remove = await request("spaces/remove", { spaceId });
      expect(await handles.prisma.computer.findUnique({ where: { id } })).toMatchObject({
        state: "quarantined",
        memberThreadId: null,
        memberCleanup: "retire",
        providerRef: null,
      });
      expect(remove.status).toBe(409);
      expect(await navigation()).toMatchObject({ canDelete: false, hasContent: false });
      // Once the missing allocation has been accounted for, let the usual worker finish.
      await handles.prisma.computer.update({
        where: { id },
        data: { kind: "fake", state: "stopped" },
      });
      await reconcilePrivateComputers();
      expect(await handles.prisma.computer.findUnique({ where: { id } })).toBeNull();
      expect(await navigation()).toMatchObject({ canDelete: true });
      await call("spaces/remove", { spaceId });
      expect(await handles.prisma.space.findUnique({ where: { id: spaceId } })).toBeNull();
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it("removes only the private computers reviewed before a Space departure", async () => {
    const { spaceId, userId, cookie, change, openPrivate } = await memberComputerFixture();
    const allocate = async () => call("computer/status", await openPrivate(), cookie, spaceId);
    const preview = async () =>
      (await call<SpaceMembers>("spaces/members", { spaceId })).people.find(
        (p) => p.userId === userId,
      )!;
    const remove = (computerRevision?: string) =>
      request("spaces/removeMember", { spaceId, userId, computerRevision });
    const empty = await preview();
    await allocate();
    expect((await remove(empty.computerRevision)).status).toBe(409);
    const first = await preview();
    expect(first.privateComputers).toBe(1);
    await change({ kind: "mode", sharedChat: true, deleteComputers: 1 });
    await allocate();
    expect((await remove(first.computerRevision)).status).toBe(409);
    const current = await preview();
    expect(current.privateComputers).toBe(1);
    expect((await remove(current.computerRevision)).ok).toBe(true);
    expect(
      await handles.prisma.computer.count({
        where: { spaceId, userId, scope: "member", memberThreadId: { not: null } },
      }),
    ).toBe(0);
  });

  it("allows reset after an interrupted private save but protects a live checkpoint", async () => {
    const { id, target, boot, status, reset, machine } = await privateBootFixture(handles.sandbox);
    await boot();
    const { providerRef } = await machine();
    const save = (claim: Date, observed: Date) =>
      handles.prisma.computer.update({
        where: { id },
        data: {
          state: "suspending",
          updatedAt: claim,
          workspaceSaveProgress: {
            claimAt: claim.toISOString(),
            observedAt: observed.toISOString(),
            progress: { files: 2, bytes: 300 },
          },
        },
      });
    const past = new Date(0);
    await save(new Date(), new Date());
    expect((await reset()).status).toBe(409);
    await save(past, new Date());
    expect(await status()).toMatchObject({ powerState: "stopping", canReset: false });
    expect((await reset()).status).toBe(409);
    await expect(boot()).rejects.toMatchObject({ name: "ComputerBusyError" });
    expect(await machine()).toMatchObject({ providerRef, state: "suspending", updatedAt: past });
    await save(past, past);
    const lease = await handles.prisma.computerExecutionLease.create({
      data: {
        computerId: id,
        botId: target.botId,
        runId: "active-screen",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(await status()).toMatchObject({ powerState: "stopping", canReset: false });
    expect((await reset()).status).toBe(409);
    await handles.prisma.computerExecutionLease.update({
      where: { id: lease.id },
      data: { expiresAt: past },
    });
    expect(await status()).toMatchObject({ powerState: "quarantined", canReset: true });
    expect(await machine()).toMatchObject({ providerRef, state: "suspending" });
    expect((await reset()).status).toBe(200);
    expect(await machine()).toMatchObject({ id, state: "running" });
    expect((await reset()).status).toBe(409);
  });

  it("resets only a failed member computer under the current private grant", async () => {
    const { spaceId } = owner;
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Recovery",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const change = async (change: ChangeAudience["change"]) =>
      call("bots/changeAudience", {
        botId,
        spaceId,
        revision: (await call<BotAudience>("bots/audience", { botId, spaceId })).revision,
        change,
      });
    await change({ kind: "mode", sharedChat: false });
    const open = () => call<ThreadSnapshot>("threads/get", { botId }, memberCookie, spaceId);
    const { memberGrant, threadId } = await open();
    const input = { botId, memberGrant };
    const reset = (grant = memberGrant, cookie = memberCookie) =>
      request("computer/reset", { botId, memberGrant: grant }, cookie, spaceId);
    const machine = () =>
      handles.prisma.computer.findUniqueOrThrow({ where: { memberThreadId: threadId } });
    const personal = () =>
      handles.prisma.computer.findFirstOrThrow({ where: { bots: { some: { id: botId } } } });
    const original = await personal();
    expect((await reset()).ok).toBe(false);
    expect(await handles.prisma.computer.count({ where: { memberThreadId: threadId } })).toBe(0);
    await call("computer/boot", input, memberCookie, spaceId);
    const { id, homeKey } = await machine();
    const fail = (state: string) =>
      handles.prisma.computer.update({
        where: { id },
        data: { state, restorePending: true },
      });
    await fail("needs_recovery");
    expect(await call("computer/status", input, memberCookie, spaceId)).toMatchObject({
      powerState: "needs_recovery",
      canReset: true,
    });
    expect(await hasUnconfirmedComputerStops(handles.prisma, true)).toBe(true);
    expect((await reset(memberGrant, ownerCookie)).ok).toBe(false);
    expect((await request("computer/boot", input, memberCookie, spaceId)).status).toBe(409);
    expect(await call("computer/reset", input, memberCookie, spaceId)).toMatchObject({
      botId,
      state: "running",
    });
    expect((await reset()).status).toBe(409);
    await fail("error");
    await handles.prisma.computer.update({ where: { id }, data: { stopRequestedAt: new Date() } });
    expect((await reset()).status).toBe(409);
    await handles.prisma.computer.update({ where: { id }, data: { stopRequestedAt: null } });
    expect((await reset()).status).toBe(200);
    expect(await machine()).toMatchObject({ id, homeKey, state: "running" });
    await fail("quarantined");
    await change({ kind: "pause" });
    await reconcileMemberComputers({
      ...handles,
      home: new LocalAgentHomeStore(dataDir, handles.prisma),
      events: createThreadEvents(handles.prisma),
    });
    await change({ kind: "resume" });
    const next = await open();
    expect(next.memberGrant).not.toBe(memberGrant);
    expect((await reset()).ok).toBe(false);
    expect(await machine()).toMatchObject({ state: "needs_recovery", memberCleanup: null });
    const renewed = { botId, memberGrant: next.memberGrant };
    expect((await request("computer/boot", renewed, memberCookie, spaceId)).status).toBe(409);
    expect((await reset(next.memberGrant)).status).toBe(200);
    expect(await machine()).toMatchObject({
      id,
      homeKey,
      state: "running",
      userId: member.userId,
      suspensionReason: null,
    });
    expect(await personal()).toEqual(original);
  });

  it("binds Stop to the displayed thread and grant across mode switches", async () => {
    const { spaceId } = owner;
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Switcher",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const open = (cookie = ownerCookie) =>
      call<ThreadSnapshot>("threads/get", { botId }, cookie, spaceId);
    async function switchMode(sharedChat: boolean) {
      const { revision } = await call<BotAudience>("bots/audience", { spaceId, botId });
      await call("bots/changeAudience", {
        spaceId,
        botId,
        revision,
        change: { kind: "mode", sharedChat },
      });
    }
    async function waiting(chat: ThreadSnapshot, userId: string) {
      const data = { spaceId, botId, threadId: chat.threadId, userId, status: "waiting_input" };
      const task = await handles.prisma.task.create({ data: { ...data, prompt: "Question" } });
      const { id } = await handles.prisma.run.create({
        data: { ...data, taskId: task.id, trigger: "user", memberGrant: chat.memberGrant },
      });
      return () =>
        handles.prisma.run.findUniqueOrThrow({
          where: { id },
          select: { status: true, task: { select: { status: true } } },
        });
    }
    const stop = ({ threadId, memberGrant }: ThreadSnapshot, cookie = ownerCookie) =>
      request("threads/stop", { botId, threadId, memberGrant }, cookie, spaceId);

    const firstShared = await open();
    await switchMode(false);
    const personal = await open();
    const question = await waiting(await open(memberCookie), member.userId);
    await switchMode(true);
    expect(await question()).toEqual({ status: "cancelled", task: { status: "cancelled" } });

    const shared = await open();
    const other = await open(memberCookie);
    const mine = await waiting(shared, owner.userId);
    const theirs = await waiting(other, member.userId);
    expect(shared.threadId).toBe(firstShared.threadId);
    expect(shared.memberGrant).not.toBe(firstShared.memberGrant);
    expect((await stop(personal)).status).toBe(403);
    expect((await stop(firstShared)).status).toBe(403);
    expect((await request("threads/stop", { botId })).status).toBe(403);
    expect((await mine()).status).toBe("waiting_input");
    expect((await stop(shared)).ok).toBe(true);
    expect(await mine()).toEqual({ status: "cancelled", task: { status: "cancelled" } });
    expect(await theirs()).toEqual({ status: "waiting_input", task: { status: "waiting_input" } });
    expect((await stop(other, memberCookie)).ok).toBe(true);
    expect(await theirs()).toEqual({ status: "cancelled", task: { status: "cancelled" } });

    await switchMode(false);
    await open(memberCookie);
    expect((await question()).status).toBe("cancelled");
    const current = await open();
    const privateWork = await waiting(current, owner.userId);
    expect((await stop(shared)).status).toBe(403);
    expect((await request("threads/stop", { botId, threadId: shared.threadId })).status).toBe(403);
    expect((await request("threads/stop", { botId })).status).toBe(403);
    expect((await privateWork()).status).toBe("waiting_input");
    expect((await stop(current)).ok).toBe(true);
    expect((await privateWork()).status).toBe("cancelled");
  });

  it("keeps successive decisions in each scope and gives a personal bot only the Space notes", async () => {
    const personal = await createQuietBot("Personal guide");
    const { id: botId } = await call<Bot>("bots/create", {
      name: "Team guide",
      audience: "everyone",
      computerMode: "dedicated",
    });
    const { memberGrant } = await call<ThreadSnapshot>("threads/get", { botId });
    const toolCalls = [
      { name: "remember", args: { content: "Use short examples." } },
      { name: "save_shared_memory", args: { content: "Office opens at nine." } },
      { name: "remember", args: { content: "Use short examples." } },
      { name: "remember", args: { content: "Link the guide." } },
      { name: "save_shared_memory", args: { content: "Lunch starts at noon." } },
    ];
    const run = handles.runtime.run.bind(handles.runtime);
    const runtime = vi
      .spyOn(handles.runtime, "run")
      .mockImplementation((request, context) =>
        run(
          request.botId === botId
            ? { ...request, script: [{ toolCalls, assistant: "Saved.", complete: true }] }
            : request,
          context,
        ),
      );
    try {
      const { runId } = await call<{ runId: string }>("threads/send", {
        botId,
        memberGrant,
        text: "Confirmed for this bot. Use short examples. Link the guide. Save for the Space. Office opens at nine. Lunch starts at noon.",
      });
      await expectCompleted([runId]);
      const { spaceId } = owner;
      expect(await call("bots/teamMemory", { spaceId, botId })).toMatchObject({
        content: "Use short examples.\nLink the guide.\n",
        revision: 2,
      });
      expect(await call("bots/teamMemory", { spaceId })).toMatchObject({
        content: "Office opens at nine.\nLunch starts at noon.\n",
        revision: 2,
      });
      const next = await call<{ runId: string }>("threads/send", {
        botId: personal.id,
        text: "What are the office hours?",
      });
      await expectCompleted([next.runId]);
      const instructions = runtime.mock.calls.find(([req]) => req.runId === next.runId)?.[0]
        .instructions;
      expect(instructions).toContain("Office opens at nine.\nLunch starts at noon.");
      expect(instructions).not.toContain("Use short examples.");
    } finally {
      runtime.mockRestore();
    }
  });

  it("isolates a shared bot by member and fences withdrawn chats", async () => {
    const { id: botId } = await createQuietBot("Private assistant");
    const target = { botId };
    const profile = () => call<Bot>("bots/get", target);
    const publish = async (shared: boolean) => {
      const access = (await profile()).chatAccess;
      expect(access?.kind).toBe("creator");
      await call("bots/setTeamAccess", { botId, shared, revision: access!.revision });
    };
    const open = () => call<ThreadSnapshot>("threads/get", target, memberCookie, owner.spaceId);
    const original = await call<ThreadSnapshot>("threads/get", target);
    const old = (await profile()).chatAccess!;
    await call("bots/update", { botId, title: "Edited before publishing" });
    expect(
      (await request("bots/setTeamAccess", { botId, revision: old.revision, shared: true })).status,
    ).toBe(409);
    const reviewed = (await profile()).chatAccess!.revision;
    await publish(true);
    const published = await profile();
    for (const patch of [
      { instructions: "Private draft", expectedInstructions: published.instructions },
      { title: "Private draft" },
    ]) {
      expect((await request("bots/update", { botId, ...patch, requirePrivate: true })).status).toBe(
        409,
      );
    }
    expect((await profile()).chatAccess).toEqual(published.chatAccess);
    const discover = async () => {
      const list = await call<Bot[]>("bots/list", {}, memberCookie, owner.spaceId);
      const details = await call<Bot>("bots/get", target, memberCookie, owner.spaceId);
      expect(list.find((bot) => bot.id === botId)).toEqual(details);
      expect(details).toMatchObject({
        threadId: null,
        preview: "",
        chatAccess: { kind: "member", grant: null },
      });
    };
    await discover();
    expect(
      await handles.prisma.thread.count({ where: { memberBotId: botId, userId: member.userId } }),
    ).toBe(0);
    const [first, second] = await Promise.all([open(), open()]);
    expect(first.threadId).not.toBe(original.threadId);
    expect(first.messages).toEqual([]);
    expect(first.memberGrant).toBeTruthy();
    expect(second.threadId).toBe(first.threadId);
    expect(second.memberGrant).toBe(first.memberGrant);
    const shared = await call<Bot>("bots/get", target, memberCookie, owner.spaceId);
    expect(shared.chatAccess).toMatchObject({ kind: "member", canWithdraw: false });
    expect(
      (
        await request(
          "bots/setTeamAccess",
          { botId, shared: false, revision: shared.chatAccess!.revision },
          memberCookie,
          owner.spaceId,
        )
      ).ok,
    ).toBe(false);
    expect(
      (await request("bots/update", { botId, name: "Another name" }, memberCookie, owner.spaceId))
        .ok,
    ).toBe(false);
    const { runId } = await call<{ runId: string }>(
      "threads/send",
      { botId, text: "Remember my private member preference", clientNonce: randomUUID() },
      memberCookie,
      owner.spaceId,
    );
    await expectCompleted([runId]);
    const reply = await open();
    expect(reply.messages.map((m) => m.role)).toEqual(["user", "bot"]);
    expect((await call<ThreadSnapshot>("threads/get", target)).messages).toEqual(original.messages);
    const memberCall = <T>(procedure: string, input: unknown) =>
      call<T>(procedure, input, memberCookie, owner.spaceId);
    const memory = await memberCall<
      { id: string; content: string; path: string; revision: number }[]
    >("memory/list", target);
    expect(memory[0]).toMatchObject({
      path: "MEMORY.md",
      content: expect.stringContaining("private member preference"),
    });
    expect(await call("memory/list", target)).toMatchObject([
      { path: "MEMORY.md", content: expect.not.stringContaining("private member preference") },
    ]);
    const correction = {
      documentId: memory[0]!.id,
      content: "Updated private preference",
      expectedRevision: memory[0]!.revision,
    };
    expect((await request("memory/update", correction)).ok).toBe(false);
    expect(await memberCall("memory/update", correction)).toMatchObject({
      content: correction.content,
    });
    expect(await memberCall("memory/exportMarkdown", target)).toContain(correction.content);
    expect(JSON.stringify(await call("export/bot", target))).not.toContain(correction.content);
    for (const route of ["export/bot", "export/botSettings", "bots/duplicate", "bots/remove"]) {
      expect((await request(route, target, memberCookie, owner.spaceId)).ok).toBe(false);
    }
    const upload = {
      botId,
      name: "notes.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("Member").toString("base64"),
    };
    // Older uploads may predate group attribution and have neither chat key.
    const legacy = await handles.prisma.artifact.create({
      data: {
        spaceId: owner.spaceId,
        userId: member.userId,
        botId,
        name: upload.name,
        mimeType: upload.mimeType,
        size: 1,
        hash: "legacy",
        storageKey: "legacy-notes",
        clientNonce: "legacy-notes",
      },
    });
    const file = await memberCall<{ id: string }>("artifacts/create", upload);
    expect(
      await handles.prisma.artifact.findUniqueOrThrow({ where: { id: file.id } }),
    ).toMatchObject({
      memberThreadId: first.threadId,
      rootArtifactId: null,
      version: 1,
    });
    expect(await memberCall("artifacts/listVersions", { familyId: legacy.id })).toMatchObject([
      { id: legacy.id },
    ]);
    expect(
      (
        await request(
          "artifacts/create",
          { ...upload, clientNonce: legacy.clientNonce },
          memberCookie,
          owner.spaceId,
        )
      ).ok,
    ).toBe(false);
    const ownFile = await call<{ id: string }>("artifacts/create", {
      ...upload,
      contentBase64: Buffer.from("Owner").toString("base64"),
    });
    expect(ownFile.id).not.toBe(file.id);
    const versions = { familyId: file.id };
    expect(await memberCall("artifacts/listVersions", versions)).toHaveLength(1);
    expect((await request("artifacts/getById", { artifactId: file.id })).ok).toBe(false);
    expect(await memberCall("artifacts/getById", { artifactId: file.id })).toMatchObject({
      contentBase64: upload.contentBase64,
    });
    const attachment = await memberCall<{ runId: string }>("threads/send", {
      botId,
      text: "Here are my notes",
      artifactIds: [file.id],
      clientNonce: randomUUID(),
    });
    await expectCompleted([attachment.runId]);
    expect(await memberCall("search/query", { q: "notes.txt" })).toMatchObject({
      hits: expect.arrayContaining([expect.objectContaining({ artifactId: file.id })]),
    });
    const beforeWithdrawal = await open();
    const query = { q: "private member preference" };
    expect(
      (await memberCall<{ hits: unknown[] }>("search/query", query)).hits.length,
    ).toBeGreaterThan(0);
    expect(await call("search/query", query)).toEqual({ hits: [] });
    const staleRun = await handles.prisma.run.findUniqueOrThrow({ where: { id: runId } });
    expect(staleRun.memberGrant).toBe(first.memberGrant);
    await handles.prisma.run.update({ where: { id: runId }, data: { status: "waiting_input" } });
    const attempt = await handles.prisma.attempt.create({
      data: { runId, status: "running", fence: staleRun.leaseFence },
    });
    await publish(false);
    expect((await request("bots/get", target, memberCookie, owner.spaceId)).status).toBe(404);
    expect(await memberCall("artifacts/remove", { artifactId: legacy.id })).toEqual({ ok: true });
    expect(await handles.prisma.artifact.findUnique({ where: { id: legacy.id } })).toBeNull();
    expect(await handles.prisma.artifact.findUnique({ where: { id: file.id } })).not.toBeNull();
    const stopped = await handles.prisma.run.findUniqueOrThrow({ where: { id: runId } });
    expect(stopped.status).toBe("cancelled");
    expect(
      await handles.prisma.attempt.findUniqueOrThrow({ where: { id: attempt.id } }),
    ).toMatchObject({
      status: "cancelled",
      finishedAt: stopped.completedAt,
    });
    expect(await memberCall("search/query", query)).toEqual({ hits: [] });
    expect(await memberCall("memory/list", target)).toEqual([]);
    expect(await memberCall("memory/exportMarkdown", target)).toEqual("");
    expect(
      (
        await request(
          "memory/update",
          { ...correction, expectedRevision: correction.expectedRevision + 1 },
          memberCookie,
          owner.spaceId,
        )
      ).ok,
    ).toBe(false);
    expect(await memberCall("search/query", { q: "notes.txt" })).toEqual({ hits: [] });
    expect(
      (await request("bots/setTeamAccess", { botId, revision: reviewed, shared: true })).status,
    ).toBe(409);
    expect(
      (await request("artifacts/getById", { artifactId: file.id }, memberCookie, owner.spaceId)).ok,
    ).toBe(false);
    expect(
      (await request("artifacts/listVersions", versions, memberCookie, owner.spaceId)).ok,
    ).toBe(false);
    expect((await request("threads/get", target, memberCookie, owner.spaceId)).status).toBe(404);
    await publish(true);
    await discover();
    const reconnect = await request(
      "threads/subscribe",
      { botId, cursor: 0, memberGrant: first.memberGrant },
      memberCookie,
      owner.spaceId,
    );
    if (reconnect.ok) expect(await reconnect.text()).toContain('"code":"FORBIDDEN"');
    else expect(reconnect.status).toBe(403);
    for (const path of [
      "threads/head",
      "threads/messages",
      "threads/stop",
      "threads/markRead",
      "threads/markUnread",
    ]) {
      expect((await request(path, { botId, before: 2 }, memberCookie, owner.spaceId)).ok).toBe(
        false,
      );
    }
    expect(
      (await handles.prisma.thread.findUniqueOrThrow({ where: { id: first.threadId } }))
        .memberGrant,
    ).toBeNull();
    expect(await memberCall("memory/list", target)).toEqual([]);
    // File reads must not renew a withdrawn chat grant, even after republication.
    expect(await memberCall("artifacts/list", target)).toEqual([]);
    expect(await memberCall("artifacts/listSpace", target)).toMatchObject({ items: [] });
    expect(
      (await request("artifacts/get", { botId, artifactId: file.id }, memberCookie, owner.spaceId))
        .ok,
    ).toBe(false);
    const bootstrap = await memberCall<{ thread: ThreadSnapshot; bots: Bot[] }>(
      "bootstrap",
      target,
    );
    const restored = bootstrap.thread;
    expect(bootstrap.bots.find((bot) => bot.id === botId)).toMatchObject({
      threadId: restored.threadId,
      chatAccess: { kind: "member", grant: restored.memberGrant },
    });
    expect(await memberCall("artifacts/list", target)).toMatchObject([{ id: file.id }]);
    expect(restored.threadId).toBe(first.threadId);
    expect(restored.messages).toEqual(beforeWithdrawal.messages);
    expect(restored.memberGrant).not.toBe(first.memberGrant);
    const key = { spaceId: owner.spaceId, userId: member.userId };
    const removed = await handles.prisma.spaceMember.delete({ where: { spaceId_userId: key } });
    expect(
      (await handles.prisma.thread.findUniqueOrThrow({ where: { id: first.threadId } }))
        .memberGrant,
    ).toBeNull();
    await handles.prisma.spaceMember.create({ data: { ...removed, id: randomUUID() } });
    const rejoined = await open();
    expect(rejoined.threadId).toBe(first.threadId);
    expect(rejoined.memberGrant).not.toBe(restored.memberGrant);
    await publish(false);
    expect((await request("bots/remove", { botId, deleteMemories: true })).ok).toBe(false);
    expect(await handles.prisma.message.count({ where: { threadId: first.threadId } })).toBe(
      beforeWithdrawal.messages.length,
    );
  }, 30_000);

  it("keeps the same bot memory path separate for two non-creator accounts", async () => {
    const otherCookie = await signup();
    const other = await call<Actor>("me", {}, otherCookie);
    await addMember(other.userId);
    const { id: botId } = await createQuietBot("Shared assistant");
    const bot = await call<Bot>("bots/get", { botId });
    await call("bots/setTeamAccess", { botId, shared: true, revision: bot.chatAccess!.revision });
    const accounts = [
      { cookie: memberCookie, preference: "short sentences" },
      { cookie: otherCookie, preference: "long paragraphs" },
    ];
    const runs = await Promise.all(
      accounts.map(({ cookie, preference }) =>
        call<{ runId: string }>(
          "threads/send",
          { botId, text: `Remember my preference for ${preference}`, clientNonce: randomUUID() },
          cookie,
          owner.spaceId,
        ),
      ),
    );
    await expectCompleted(runs.map((run) => run.runId));
    const sessions = await Promise.all(
      accounts.map(async ({ cookie, preference }, i) => {
        const chat = await call<ThreadSnapshot>("threads/get", { botId }, cookie, owner.spaceId);
        const docs = await call<{ id: string; path: string; content: string }[]>(
          "memory/list",
          { botId },
          cookie,
          owner.spaceId,
        );
        expect(docs).toMatchObject([
          { path: "MEMORY.md", content: expect.stringContaining(preference) },
        ]);
        expect(JSON.stringify([chat.messages, docs])).not.toContain(accounts[1 - i]!.preference);
        return { thread: chat.threadId, memory: docs[0]!.id };
      }),
    );
    expect(sessions[0]!.thread).not.toBe(sessions[1]!.thread);
    expect(sessions[0]!.memory).not.toBe(sessions[1]!.memory);
  }, 30_000);

  it("lets a Space owner withdraw a teammate's grant without editing the bot or reading their chat", async () => {
    const asCreator = <T>(procedure: string, input: unknown) =>
      call<T>(procedure, input, memberCookie, owner.spaceId);
    const { id: botId } = await asCreator<Bot>("bots/create", { name: "Shared by teammate" });
    const publish = async () => {
      const bot = await asCreator<Bot>("bots/get", { botId });
      await asCreator("bots/setTeamAccess", {
        botId,
        shared: true,
        revision: bot.chatAccess!.revision,
      });
    };
    await publish();
    const managed = await call<Bot>("bots/get", { botId });
    expect(managed.chatAccess).toMatchObject({ kind: "member", canWithdraw: true });
    expect(managed.threadId).not.toBe((await asCreator<Bot>("bots/get", { botId })).threadId);
    expect((await request("bots/update", { botId, title: "Forbidden" })).ok).toBe(false);
    const withdraw = { botId, shared: false, revision: managed.chatAccess!.revision };
    await call("bots/setTeamAccess", withdraw);
    await publish();
    expect((await request("bots/setTeamAccess", withdraw)).status).toBe(409);
    await handles.prisma.bot.update({ where: { id: botId }, data: { archivedAt: new Date() } });
    await handles.prisma.bot.update({ where: { id: botId }, data: { archivedAt: null } });
    expect((await request("threads/get", { botId })).ok).toBe(false);
    await publish();
    const removed = await handles.prisma.spaceMember.delete({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: member.userId } },
    });
    await handles.prisma.spaceMember.create({ data: { ...removed, id: randomUUID() } });
    expect((await request("threads/get", { botId })).ok).toBe(false);
  });

  it("serializes first use with destructive bot deletion", async () => {
    const { id: botId } = await createQuietBot("Temporary assistant");
    const bot = await call<Bot>("bots/get", { botId });
    await call("bots/setTeamAccess", { botId, shared: true, revision: bot.chatAccess!.revision });
    const [upload, deletion] = await Promise.all([
      request(
        "artifacts/create",
        {
          botId,
          name: "first.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from("Keep me").toString("base64"),
        },
        memberCookie,
        owner.spaceId,
      ),
      request("bots/remove", { botId, deleteMemories: true }),
    ]);
    expect([upload.ok, deletion.ok].filter(Boolean)).toHaveLength(1);
    if (upload.ok) {
      expect(deletion.status).toBe(409);
      const { json } = (await upload.json()) as { json: { id: string } };
      expect(
        (await request("artifacts/getById", { artifactId: json.id }, memberCookie, owner.spaceId))
          .ok,
      ).toBe(true);
    } else {
      expect(await handles.prisma.thread.count({ where: { memberBotId: botId } })).toBe(0);
    }
  });

  async function accountComputerFixture(maintainer: "owner" | "guest") {
    const creator = await signup();
    const guest = await signup();
    const { spaceId, userId } = await call<Actor>("me", {}, creator);
    const { link } = await call<{ link: string }>("spaces/invite", { spaceId }, creator);
    await call("spaces/join", { token: link.split("#/join/")[1] }, guest);
    const { id: botId } = await call<Bot>(
      "bots/create",
      { name: "Planner", audience: "everyone", computerMode: "dedicated" },
      maintainer === "owner" ? creator : guest,
      spaceId,
    );
    const target = { spaceId, botId };
    const { revision } = await call<BotAudience>("bots/audience", target, creator);
    await call(
      "bots/changeAudience",
      { ...target, revision, change: { kind: "mode", sharedChat: false } },
      creator,
    );
    const viewer = maintainer === "owner" ? guest : creator;
    const { memberGrant, threadId } = await call<ThreadSnapshot>(
      "threads/get",
      { botId },
      viewer,
      spaceId,
    );
    await call("computer/status", { botId, memberGrant }, viewer, spaceId);
    const { id } = await handles.prisma.computer.findUniqueOrThrow({
      where: { memberThreadId: threadId },
    });
    return { creator, guest, spaceId, userId, botId, memberGrant, threadId, id };
  }

  it.each(["quarantined", "stopped", "running", "controlled"])(
    "handles account deletion after a team bot handoff with a %s private computer",
    async (state) => {
      const { creator, guest, spaceId, userId, botId, memberGrant, threadId, id } =
        await accountComputerFixture("guest");
      const { userId: guestId } = await call<Actor>("me", {}, guest);
      const { id: personalId } = await call<Bot>("bots/create", { name: "Personal" }, creator);
      const machine = () => handles.prisma.computer.findUnique({ where: { id } });
      const update = (data: { kind: string; state: string; providerRef: string | null }) =>
        handles.prisma.computer.update({ where: { id }, data });
      if (state === "controlled") {
        const target = { botId, memberGrant };
        await call("computer/boot", target, creator, spaceId);
        await call("computer/takeover", target, creator, spaceId);
        await call("computer/screenUrl", target, creator, spaceId);
      }
      await call("spaces/removeMember", { spaceId, userId: guestId }, guest, spaceId);
      expect(
        (await call<BotAudience>("bots/audience", { spaceId, botId }, creator)).maintainerId,
      ).toBe(userId);
      if (state === "quarantined") {
        await update({ kind: "createos", state, providerRef: null });
        expect((await eraseAccount(creator)).status).toBe(409);
        expect(await call<ThreadSnapshot>("threads/get", { botId }, creator)).toMatchObject({
          memberGrant,
          threadId,
        });
        expect(await machine()).toMatchObject({ memberThreadId: threadId });
        expect(await handles.prisma.user.findUnique({ where: { id: userId } })).toMatchObject({
          memberChatErasurePending: false,
        });
        // An operator confirms there is no live resource.
        await update({ kind: "fake", state: "stopped", providerRef: null });
      }
      if (state === "running") {
        const providerRef = randomUUID();
        await update({ kind: "fake", state, providerRef });
        const destroy = vi
          .spyOn(handles.sandbox, "destroy")
          .mockRejectedValueOnce(new Error("offline"));
        try {
          expect((await eraseAccount(creator)).status).toBe(409);
          expect(await machine()).toMatchObject({ providerRef, memberCleanup: "retire" });
          expect(await handles.prisma.thread.findUnique({ where: { id: threadId } })).toMatchObject(
            {
              memberGrant: null,
            },
          );
        } finally {
          destroy.mockRestore();
        }
      }
      expect(await handles.prisma.bot.findUnique({ where: { id: personalId } })).not.toBeNull();
      expect((await eraseAccount(creator)).status).toBe(200);
      expect(await machine()).toBeNull();
      expect(await handles.prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    },
  );

  it("keeps private computer cleanup when the last organization member deletes their account", async () => {
    const { creator, guest, spaceId, userId, botId, id } = await accountComputerFixture("owner");
    await handles.prisma.computer.update({
      where: { id },
      data: { kind: "createos", state: "quarantined", providerRef: null },
    });
    const machine = () => handles.prisma.computer.findUnique({ where: { id } });
    try {
      expect((await eraseAccount(guest)).status).toBe(200);
      expect(await machine()).toMatchObject({ memberThreadId: null, memberCleanup: "retire" });
      const deletion = await eraseAccount(creator);
      expect(await machine()).toMatchObject({ state: "quarantined", memberCleanup: "retire" });
      expect(deletion.status).toBe(409);
      expect(await handles.prisma.user.findUnique({ where: { id: userId } })).not.toBeNull();
      expect(await handles.prisma.bot.findUnique({ where: { id: botId } })).not.toBeNull();
      await handles.prisma.computer.update({
        where: { id },
        data: { kind: "fake", state: "stopped" },
      });
      await reconcilePrivateComputers();
      expect(await machine()).toBeNull();
      expect((await eraseAccount(creator)).status).toBe(200);
      expect(await handles.prisma.space.findUnique({ where: { id: spaceId } })).toBeNull();
      expect(await handles.prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    } finally {
      await handles.prisma.computer.deleteMany({ where: { id } });
    }
  });

  it("erases a departing account's chats without cascading through teammates' private files", async () => {
    const cookie = await signup();
    const leaving = await call<Actor>("me", {}, cookie);
    await addMember(leaving.userId, "member");
    const asLeaving = <T>(procedure: string, input: unknown) =>
      call<T>(procedure, input, cookie, owner.spaceId);
    const owned = await asLeaving<Bot>("bots/create", { name: "Departing creator" });
    const mine = await createQuietBot("Surviving creator");
    const unopened = await createQuietBot("Another shared bot");
    for (const [botId, actorCookie] of [
      [owned.id, cookie],
      [mine.id, ownerCookie],
      [unopened.id, ownerCookie],
    ] as const) {
      const bot = await call<Bot>("bots/get", { botId }, actorCookie, owner.spaceId);
      await call(
        "bots/setTeamAccess",
        { botId, revision: bot.chatAccess!.revision, shared: true },
        actorCookie,
        owner.spaceId,
      );
    }
    const upload = {
      name: "notes.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("Personal notes").toString("base64"),
    };
    await call("bots/get", { botId: mine.id });
    await call("bots/update", { botId: mine.id, title: "Updated title" });
    expect(
      await handles.prisma.thread.count({ where: { memberBotId: owned.id, userId: owner.userId } }),
    ).toBe(0);
    const kept = await call<{ id: string }>("artifacts/create", { ...upload, botId: owned.id });
    const erased = await asLeaving<{ id: string }>("artifacts/create", {
      ...upload,
      botId: mine.id,
    });
    const version = await asLeaving<{ id: string }>("artifacts/create", {
      ...upload,
      botId: mine.id,
    });
    const root = await handles.prisma.artifact.findUniqueOrThrow({ where: { id: erased.id } });
    const filePath = localArtifactPath(dataDir, root.storageKey, root);
    // Simulate a process stopping after put and before the artifact insert.
    const unregistered = localArtifactPath(dataDir, `member-${randomUUID()}`, root);
    await writeFile(unregistered, "Unregistered private upload");
    // Make the second storage operation fail after the child version is removed.
    await rename(filePath, `${filePath}.original`);
    await mkdir(filePath);
    const erase = () => eraseAccount(cookie);
    expect((await erase()).ok).toBe(false);
    expect(await handles.prisma.artifact.findUnique({ where: { id: version.id } })).toBeNull();
    expect(await handles.prisma.artifact.findUnique({ where: { id: erased.id } })).not.toBeNull();
    expect(
      (await request("artifacts/getById", { artifactId: erased.id }, cookie, owner.spaceId)).ok,
    ).toBe(false);
    expect(
      (await request("artifacts/create", { ...upload, botId: mine.id }, cookie, owner.spaceId)).ok,
    ).toBe(false);
    expect((await request("threads/get", { botId: unopened.id }, cookie, owner.spaceId)).ok).toBe(
      false,
    );
    expect(
      await handles.prisma.thread.count({
        where: { memberBotId: unopened.id, userId: leaving.userId },
      }),
    ).toBe(0);
    await rm(filePath, { recursive: true });
    await rename(`${filePath}.original`, filePath);
    // A creator-side transcript failure must not retire a surviving teammate's chat.
    const sessions = piSessionsRoot(dataDir);
    const blocked = piSessionUserRoot(sessions, leaving.userId);
    await mkdir(sessions, { recursive: true });
    await writeFile(blocked, "Not a session directory");
    const before = await call<ThreadSnapshot>("threads/get", { botId: owned.id });
    expect((await erase()).ok).toBe(false);
    await expect(stat(unregistered)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await call<ThreadSnapshot>("threads/get", { botId: owned.id })).toMatchObject({
      threadId: before.threadId,
      memberGrant: before.memberGrant,
    });
    expect((await request("artifacts/getById", { artifactId: kept.id })).ok).toBe(true);
    await rm(blocked);
    const deleted = await erase();
    expect(deleted.status, await deleted.text()).toBe(200);
    expect(await handles.prisma.artifact.findUnique({ where: { id: erased.id } })).toBeNull();
    expect(await handles.prisma.bot.findUnique({ where: { id: owned.id } })).toBeNull();
    expect(
      await handles.prisma.artifact.findUnique({
        where: { id: kept.id },
        include: { memberThread: true },
      }),
    ).toMatchObject({
      userId: owner.userId,
      botId: null,
      memberThread: { retiredMemberBotId: owned.id, memberGrant: null, userId: owner.userId },
    });
    expect((await request("artifacts/getById", { artifactId: kept.id })).ok).toBe(false);
  });

  it("requires a signed-in session for updates", async () => {
    expect(
      (
        await request(
          "spaces/update",
          {
            spaceId: owner.spaceId,
            allowBotCollaboration: false,
            expectedCollaborationRevision: 0,
          },
          "",
        )
      ).status,
    ).toBe(401);
  });
  it("publishes fresh owner policy and persists the owner setting through production composition", async () => {
    expect(await currentPolicy()).toMatchObject({
      allowBotCollaboration: true,
      collaborationRevision: 0,
      canManageCollaboration: true,
    });
    expect(
      await call<SpaceCollaborationPolicy>("spaces/update", {
        spaceId: owner.spaceId,
        allowBotCollaboration: false,
        expectedCollaborationRevision: 0,
      }),
    ).toMatchObject({ allowBotCollaboration: false, collaborationRevision: 1 });
    expect(await currentPolicy()).toMatchObject({
      allowBotCollaboration: false,
      collaborationRevision: 1,
    });
  });
  it("shows members the setting but rejects a forged manage flag", async () => {
    expect(await currentPolicy(memberCookie)).toMatchObject({
      allowBotCollaboration: false,
      collaborationRevision: 1,
      canManageCollaboration: false,
    });
    expect(
      (
        await request(
          "spaces/update",
          {
            spaceId: owner.spaceId,
            allowBotCollaboration: true,
            expectedCollaborationRevision: 1,
            canManageCollaboration: true,
          },
          memberCookie,
          owner.spaceId,
        )
      ).status,
    ).toBe(403);
  });
  it("does not treat deployment ownership as Space ownership", async () => {
    expect((await call<Actor>("me")).isDeploymentOwner).toBe(true);
    await handles.prisma.spaceMember.update({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: owner.userId } },
      data: { role: "member" },
    });
    try {
      expect(
        (
          await request("spaces/update", {
            spaceId: owner.spaceId,
            allowBotCollaboration: true,
            expectedCollaborationRevision: 1,
          })
        ).status,
      ).toBe(403);
      expect(await currentPolicy()).toMatchObject({ canManageCollaboration: false });
    } finally {
      await handles.prisma.spaceMember.update({
        where: { spaceId_userId: { spaceId: owner.spaceId, userId: owner.userId } },
        data: { role: "owner" },
      });
    }
  });
  it("returns conflict for stale revisions and rejects malformed revisions", async () => {
    expect(
      (
        await request("spaces/update", {
          spaceId: owner.spaceId,
          allowBotCollaboration: true,
          expectedCollaborationRevision: 0,
        })
      ).status,
    ).toBe(409);
    for (const revision of [-1, 0.5, "1"]) {
      expect(
        (
          await request("spaces/update", {
            spaceId: owner.spaceId,
            allowBotCollaboration: true,
            expectedCollaborationRevision: revision,
          })
        ).status,
      ).toBe(400);
    }
    expect(await currentPolicy()).toMatchObject({
      allowBotCollaboration: false,
      collaborationRevision: 1,
    });
  });
  it("returns a non-enumerating error for a Space outside membership", async () => {
    expect(
      (
        await request("spaces/update", {
          spaceId: randomUUID(),
          allowBotCollaboration: true,
          expectedCollaborationRevision: 0,
        })
      ).status,
    ).toBe(404);
  });
  it("keeps no-op receipts stable and exposes re-enabled policy to members", async () => {
    expect(
      await call<SpaceCollaborationPolicy>("spaces/update", {
        spaceId: owner.spaceId,
        allowBotCollaboration: false,
        expectedCollaborationRevision: 1,
      }),
    ).toMatchObject({ collaborationRevision: 1 });
    await call("spaces/update", {
      spaceId: owner.spaceId,
      allowBotCollaboration: true,
      expectedCollaborationRevision: 1,
    });
    expect(await currentPolicy(memberCookie)).toMatchObject({
      allowBotCollaboration: true,
      collaborationRevision: 2,
      canManageCollaboration: false,
    });
  });

  it.each(["bot", "everyone"] as const)(
    "allows human @%s group messages while automatic collaboration is disabled",
    async (mention) => {
      await closeCollaboration();
      const first = await createQuietBot("Orange");
      const second = await createQuietBot("Blue");
      const group = await call<Group>("groups/create", {
        name: "Human-directed work",
        botIds: [first.id, second.id],
      });
      const sent = await call<{ runId: string; runIds?: string[] }>("threads/send", {
        groupId: group.id,
        text: mention === "everyone" ? "@everyone hello" : "@Blue hello",
        mentions: mention === "bot" ? [{ kind: "bot", id: second.id }] : [],
        clientNonce: randomUUID(),
      });
      const runIds = sent.runIds ?? [sent.runId];
      expect(runIds).toHaveLength(mention === "everyone" ? 2 : 1);
      await expectCompleted(runIds);
      const runs = await handles.prisma.run.findMany({
        where: { id: { in: runIds } },
        select: { botId: true, origin: true, collaborationStatus: true },
      });
      expect(runs.map((run) => run.botId).sort()).toEqual(
        (mention === "everyone" ? [first.id, second.id] : [second.id]).sort(),
      );
      expect(runs.every((run) => run.origin === "human" && run.collaborationStatus === null)).toBe(
        true,
      );
      const snapshot = await call<ThreadSnapshot>("threads/get", { groupId: group.id });
      for (const runId of runIds) {
        expect(
          snapshot.messages.some((message) => message.runId === runId && message.role === "bot"),
        ).toBe(true);
      }
      expect(await currentPolicy()).toMatchObject({ allowBotCollaboration: false });
    },
  );

  it("allows human follow-up through the real worker while automatic collaboration is disabled", async () => {
    await closeCollaboration();
    const bot = await createQuietBot("Human follow-up");
    const text = "Please continue with a greeting.";
    expect(
      await call("threads/followUp", { botId: bot.id, text, clientNonce: randomUUID() }),
    ).toEqual({ ok: true });
    const snapshot = await call<ThreadSnapshot>("threads/get", { botId: bot.id });
    const message = snapshot.messages.find(
      (candidate) =>
        candidate.role === "user" &&
        candidate.blocks.some((block) => block.kind === "text" && block.text === text),
    );
    expect(message).toBeDefined();
    const run = await handles.prisma.run.findFirstOrThrow({
      where: { sourceMessageId: message!.id, botId: bot.id, threadId: snapshot.threadId },
    });
    await expectCompleted([run.id]);
    expect(run).toMatchObject({ trigger: "follow_up", origin: "human", collaborationStatus: null });
    const completed = await call<ThreadSnapshot>("threads/get", { botId: bot.id });
    expect(completed.messages.some((reply) => reply.runId === run.id && reply.role === "bot")).toBe(
      true,
    );
  });

  it("allows a same-Run scripted helper without creating a peer delivery while collaboration is disabled", async () => {
    await closeCollaboration();
    const bot = await createQuietBot("Local helper");
    const botsBefore = await call<Bot[]>("bots/list");
    const runsBefore = await handles.prisma.run.findMany({
      where: { spaceId: owner.spaceId },
      select: { id: true },
    });
    const sent = await call<{ runId: string }>("threads/send", {
      botId: bot.id,
      text: "run a subagent to summarize the notes",
      clientNonce: randomUUID(),
    });
    await expectCompleted([sent.runId]);
    const snapshot = await call<ThreadSnapshot>("threads/get", { botId: bot.id });
    expect(
      snapshot.messages
        .flatMap((message) => message.blocks)
        .some((block) => block.kind === "subagent" && block.status === "completed"),
    ).toBe(true);
    expect((await call<Bot[]>("bots/list")).map((entry) => entry.id).sort()).toEqual(
      botsBefore.map((entry) => entry.id).sort(),
    );
    const addedRuns = await handles.prisma.run.findMany({
      where: { spaceId: owner.spaceId, id: { notIn: runsBefore.map((run) => run.id) } },
      select: { id: true, origin: true, parentRunId: true, collaborationStatus: true },
    });
    expect(addedRuns).toEqual([
      { id: sent.runId, origin: "human", parentRunId: null, collaborationStatus: null },
    ]);
  });
});
