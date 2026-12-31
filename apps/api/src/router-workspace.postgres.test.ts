import { createRouterClient } from "@orpc/server";
import { screenLeaseIdForRun } from "@rakazo/adapters";
import type { Actor, Bot } from "@rakazo/contracts";
import { appContract } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "./router.js";
import { createRouter, enqueueBotIntroRun } from "./router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe
  .skipIf(!enabled)
  .sequential("router workspace, bots, routines, groups & boards (PostgreSQL)", () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const organizationId = `rw-org-${suffix}`;
    const spaceId = `rw-space-${suffix}`;
    const otherSpaceId = `rw-space2-${suffix}`;
    const userId = `rw-user-${suffix}`;
    const otherUserId = `rw-other-${suffix}`;
    const actor: Actor = {
      spaceId,
      userId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: true,
    };

    let prisma: PrismaClient;
    let close: () => Promise<void>;
    let seq = 0;
    const nextId = (p: string) => `${p}-${suffix}-${++seq}`;

    function makeRouter(opts?: {
      actor?: Actor;
      billing?: RouterDeps["billing"];
      sandbox?: RouterDeps["sandbox"];
      agentRuntime?: string;
      ticketBoardEnabled?: boolean;
    }) {
      const notify = vi.fn(async () => undefined);
      const enqueue = vi.fn(async () => undefined);
      const cancel = vi.fn(async () => undefined);
      const deps = {
        prisma,
        billing: opts?.billing,
        sandbox: opts?.sandbox,
        events: { notify },
        jobs: { enqueue, cancel },
        env: {
          agentRuntime: opts?.agentRuntime ?? "pi",
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
          ticketBoardEnabled: opts?.ticketBoardEnabled ?? true,
        },
        dataDir: "/tmp/rakazo-router-workspace-test",
      } as unknown as RouterDeps;
      const client = createRouterClient(createRouter(deps), {
        context: { actor: opts?.actor ?? actor } as never,
      });
      return { deps, client, notify, enqueue, cancel };
    }

    async function seedBotThread(opts?: {
      name?: string;
      archivedAt?: Date | null;
      computerId?: string | null;
      spawnKey?: string | null;
      targetSpaceId?: string;
      targetUserId?: string;
    }) {
      const sId = opts?.targetSpaceId ?? spaceId;
      const uId = opts?.targetUserId ?? userId;
      const bot = await prisma.bot.create({
        data: {
          spaceId: sId,
          userId: uId,
          name: opts?.name ?? `Bot ${++seq}`,
          color: "#3b82f6",
          archivedAt: opts?.archivedAt ?? null,
          computerId: opts?.computerId ?? null,
          spawnKey: opts?.spawnKey ?? null,
        },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: sId, userId: uId, botId: bot.id },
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
          { id: userId, name: "Owner", email: `${userId}@rakazo.test`, avatarStyle: "robot" },
          {
            id: otherUserId,
            name: "Other",
            email: `${otherUserId}@rakazo.test`,
            avatarStyle: "robot",
          },
        ],
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "RW Org", slug: `rw-org-${suffix}`, createdAt: now },
      });
      await prisma.space.createMany({
        data: [
          { id: spaceId, organizationId, name: "Primary", isDefault: true },
          { id: otherSpaceId, organizationId, name: "Other", isDefault: false },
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
            spaceId,
            userId: otherUserId,
            role: "member",
            createdAt: now,
          },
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

    afterEach(async () => {
      delete process.env.SANDBOX_MAX_COMPUTERS_PER_USER;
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

    it("persists canonical approvalRules (with deny protection & tenant isolation), avatarStyle preferences, and billing visibility on me", async () => {
      const { client } = makeRouter();
      const otherClient = makeRouter({ actor: { ...actor, userId: otherUserId } }).client;

      // 1. approvalRules.set canonicalizes site URL, isolates per user, and rejects deny / invalid scheme
      for (const effect of ["always_allow", "require_approval"] as const) {
        const saved = await client.approvalRules.set({
          effect,
          matchKind: "site",
          matchValue: "https://Docs.Example.com/report",
        });
        expect(saved).toMatchObject({ effect, matchKind: "site", matchValue: "example.com" });
      }
      expect((await client.approvalRules.list()).map((r) => r.matchValue)).toEqual([
        "example.com",
        "example.com",
      ]);
      expect(await otherClient.approvalRules.list()).toEqual([]);

      await expect(
        client.approvalRules.set({
          effect: "deny",
          matchKind: "tool",
          matchValue: "demo_write",
        } as never),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        client.approvalRules.set({
          effect: "always_allow",
          matchKind: "site",
          matchValue: "ftp://example.com/file",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // 2. approvalRules.replace clears non-deny tool rules atomically, creates one rule, and refuses to touch deny rules
      await prisma.actionApprovalRule.createMany({
        data: [
          {
            spaceId,
            createdByUserId: userId,
            effect: "require_approval",
            matchKind: "tool",
            matchValue: "mcp__feishu__send",
          },
          {
            spaceId,
            createdByUserId: userId,
            effect: "always_allow",
            matchKind: "tool",
            matchValue: "mcp__feishu__send",
          },
          // Other user's rule on same tool must NOT be touched
          {
            spaceId,
            createdByUserId: otherUserId,
            effect: "always_allow",
            matchKind: "tool",
            matchValue: "mcp__feishu__send",
          },
        ],
      });
      const cleared = await client.approvalRules.replace({
        effect: "default",
        matchKind: "tool",
        matchValue: "mcp__feishu__send",
      });
      expect(cleared.rule).toBeNull();
      expect(cleared.removedIds).toHaveLength(2);
      expect(await otherClient.approvalRules.list()).toHaveLength(1);

      const allowed = await client.approvalRules.replace({
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "mcp__feishu__send",
      });
      expect(allowed.rule).toMatchObject({
        effect: "always_allow",
        matchValue: "mcp__feishu__send",
      });

      await prisma.actionApprovalRule.create({
        data: {
          spaceId,
          createdByUserId: userId,
          effect: "deny",
          matchKind: "tool",
          matchValue: "mcp__feishu__send",
        },
      });
      await expect(
        client.approvalRules.replace({
          effect: "default",
          matchKind: "tool",
          matchValue: "mcp__feishu__send",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 3. preferences.update persists valid avatarStyle without wiping saved timezone, persists explicit timezone updates, rejects unknown, and me coerces invalid DB values
      await prisma.user.update({ where: { id: userId }, data: { timezone: "Asia/Shanghai" } });
      const updatedPref = await client.preferences.update({ avatarStyle: "organic" });
      expect(updatedPref).toMatchObject({ avatarStyle: "organic" });
      expect(await prisma.user.findUniqueOrThrow({ where: { id: userId } })).toMatchObject({
        avatarStyle: "organic",
        timezone: "Asia/Shanghai",
      });
      await client.preferences.update({ timezone: "America/New_York" });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).timezone).toBe(
        "America/New_York",
      );
      await expect(
        client.preferences.update({ avatarStyle: "dicebear" } as never),
      ).rejects.toThrow();
      await prisma.user.update({ where: { id: userId }, data: { avatarStyle: "custom-cdn" } });
      expect(await client.me()).toMatchObject({ avatarStyle: "robot", billingEnabled: false });

      // 4. Billing: NOT_FOUND when unconfigured; billingEnabled true only for non-owner when configured
      await expect(client.billing.status()).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(client.billing.checkout()).rejects.toMatchObject({ code: "NOT_FOUND" });
      const fakeBilling = { status: vi.fn() } as unknown as RouterDeps["billing"];
      expect(
        await makeRouter({
          actor: { ...actor, isDeploymentOwner: false },
          billing: fakeBilling,
        }).client.me(),
      ).toMatchObject({
        billingEnabled: true,
      });
      expect(
        await makeRouter({
          actor: { ...actor, isDeploymentOwner: true },
          billing: fakeBilling,
        }).client.me(),
      ).toMatchObject({
        billingEnabled: false,
      });
    });

    it("queues bot intro runs with real PG nonce idempotency, enforces model/runtime/archive gates, and enforces restore computer quota", async () => {
      const { bot, thread } = await seedBotThread({
        name: "IntroBot",
        spawnKey: "bot-create:intent-1",
      });
      const botDto = {
        id: bot.id,
        threadId: thread.id,
        spawnKey: bot.spawnKey,
        archivedAt: null,
      } as unknown as Bot;
      const { deps, enqueue } = makeRouter();

      // 1. No model configured yet -> skips intro run
      await enqueueBotIntroRun(deps, actor, botDto);
      expect(enqueue).not.toHaveBeenCalled();

      // Inherited account model default with no matching credential/binding -> defaultUnavailable skips intro run
      const sec = await prisma.secret.create({
        data: { id: nextId("sec"), userId, spaceId: null, kind: "model", ciphertext: "{}" },
      });
      const cred = await prisma.userModelCredential.create({
        data: { userId, provider: "openai", label: "Main", secretId: sec.id },
      });
      await prisma.user.update({
        where: { id: userId },
        data: {
          modelDefaultHistory: [
            {
              revision: 1,
              value: { provider: "openai-compatible", modelId: "missing-model" },
              receipt: { clientNonce: "n1", requestHash: "h1" },
            },
          ],
        },
      });
      await enqueueBotIntroRun(deps, actor, botDto);
      expect(enqueue).not.toHaveBeenCalled();
      await prisma.user.update({ where: { id: userId }, data: { modelDefaultHistory: [] } });

      // Seed default Space preference -> now queues intro run
      await prisma.spaceModelPreference.create({
        data: { spaceId, userId, credentialId: cred.id, modelId: "gpt-4o", isDefault: true },
      });

      // Scripted runtime, missing thread, or archived bot -> skips
      await enqueueBotIntroRun(makeRouter({ agentRuntime: "scripted" }).deps, actor, botDto);
      await enqueueBotIntroRun(deps, actor, { ...botDto, threadId: null } as unknown as Bot);
      await enqueueBotIntroRun(deps, actor, {
        ...botDto,
        archivedAt: "2026-01-01T00:00:00.000Z",
      } as unknown as Bot);
      expect(await prisma.run.count({ where: { botId: bot.id } })).toBe(0);

      // Real PG create + language hint + real 23505 unique constraint recovery on duplicate spawnKey!
      await enqueueBotIntroRun(deps, actor, botDto, "zh-CN, en;q=0.7");
      const runs1 = await prisma.run.findMany({
        where: { botId: bot.id },
        include: { task: true },
      });
      expect(runs1).toHaveLength(1);
      expect(runs1[0]).toMatchObject({
        trigger: "created",
        status: "queued",
        clientNonce: `bot-intro:${bot.id}:bot-create:intent-1`,
      });
      expect(runs1[0]?.task.prompt).toContain("zh-CN");
      expect(enqueue).toHaveBeenCalledTimes(1);

      // Second call with same spawnKey hits REAL PostgreSQL runs_spaceId_clientNonce_key P2002 and recovers same queued run!
      await enqueueBotIntroRun(deps, actor, botDto, "zh-CN");
      expect(await prisma.run.count({ where: { botId: bot.id } })).toBe(1);
      expect(enqueue).toHaveBeenCalledTimes(2);

      // 2. bots.restore enforces SANDBOX_MAX_COMPUTERS_PER_USER against real PG dedicated computers
      const compActive = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scope: "dedicated",
          scopeKey: nextId("sk"),
          homeKey: nextId("hk"),
          kind: "docker",
        },
      });
      const compArchived = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scope: "dedicated",
          scopeKey: nextId("sk"),
          homeKey: nextId("hk"),
          kind: "docker",
        },
      });
      await seedBotThread({ name: "LiveCompBot", computerId: compActive.id });
      const archivedCompBot = await seedBotThread({
        name: "ArchivedCompBot",
        archivedAt: new Date(),
        computerId: compArchived.id,
      });
      const { client } = makeRouter();
      process.env.SANDBOX_MAX_COMPUTERS_PER_USER = "1";
      await expect(client.bots.restore({ botId: archivedCompBot.bot.id })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(
        (await prisma.bot.findUniqueOrThrow({ where: { id: archivedCompBot.bot.id } })).archivedAt,
      ).not.toBeNull();

      // Unset cap -> suspending dedicated computer is rejected with CONFLICT, stopped computer restores cleanly
      delete process.env.SANDBOX_MAX_COMPUTERS_PER_USER;
      await prisma.computer.update({
        where: { id: compArchived.id },
        data: { state: "suspending" },
      });
      await expect(client.bots.restore({ botId: archivedCompBot.bot.id })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await prisma.computer.update({ where: { id: compArchived.id }, data: { state: "stopped" } });
      await client.bots.restore({ botId: archivedCompBot.bot.id });
      expect(
        (await prisma.bot.findUniqueOrThrow({ where: { id: archivedCompBot.bot.id } })).archivedAt,
      ).toBeNull();
    });

    it("enforces routines.update archive/quota/provenance/group/mirror/model rules and batches routines.list", async () => {
      const active = await seedBotThread({ name: "RoutineBot" });
      const archived = await seedBotThread({ name: "ArchivedRoutineBot", archivedAt: new Date() });

      const rArchived = await prisma.routine.create({
        data: {
          spaceId,
          userId,
          botId: archived.bot.id,
          name: "ArchR",
          prompt: "p",
          crons: ["@once"],
          timezone: "UTC",
          active: false,
        },
      });
      const rMain = await prisma.routine.create({
        data: {
          spaceId,
          userId,
          botId: active.bot.id,
          name: "Later",
          prompt: "say done",
          crons: ["@once"],
          timezone: "UTC",
          active: false,
          authorizedInstructions: null,
          authorizedSites: ["old.example"],
          modelProvider: "openai",
          modelId: "gpt-4o",
          thinkingLevel: "high",
        },
      });
      const rGroup = await prisma.routine.create({
        data: {
          spaceId,
          userId,
          botId: active.bot.id,
          name: "GroupR",
          prompt: "p",
          crons: ["@once"],
          timezone: "UTC",
          active: false,
          groupScoped: true,
        },
      });

      // Seed a finished routine run so enabling deliverToMessaging stamps messagingMirroredAt
      const tRun = await prisma.task.create({
        data: {
          spaceId,
          userId,
          threadId: active.thread.id,
          botId: active.bot.id,
          prompt: "p",
          status: "completed",
        },
      });
      const finishedRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          threadId: active.thread.id,
          botId: active.bot.id,
          taskId: tRun.id,
          routineId: rMain.id,
          trigger: "routine",
          status: "completed",
        },
      });

      const { client, enqueue, notify } = makeRouter();
      const future = new Date(Date.now() + 60_000).toISOString();

      // 1. Archived bot routine cannot be re-armed
      await expect(
        client.routines.update({ routineId: rArchived.id, active: true, runAt: future }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(enqueue).not.toHaveBeenCalled();

      // 2. Rename preserves authorizedInstructions/authorizedSites & model columns; prompt edit updates provenance without exposing fields
      const renamed = await client.routines.update({
        routineId: rMain.id,
        name: "NewName",
        prompt: "say done",
        active: true,
        runAt: future,
      });
      expect(renamed).not.toHaveProperty("authorizedInstructions");
      expect(notify).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(await prisma.routine.findUniqueOrThrow({ where: { id: rMain.id } })).toMatchObject({
        active: true,
        authorizedInstructions: null,
        authorizedSites: ["old.example"],
        modelProvider: "openai",
        modelId: "gpt-4o",
      });

      await client.routines.update({
        routineId: rMain.id,
        prompt: "Read https://docs.example.org",
        deliverToMessaging: true,
      });
      expect(await prisma.routine.findUniqueOrThrow({ where: { id: rMain.id } })).toMatchObject({
        authorizedInstructions: "Read https://docs.example.org",
        authorizedSites: [],
        deliverToMessaging: true,
      });
      expect(
        (await prisma.run.findUniqueOrThrow({ where: { id: finishedRun.id } })).messagingMirroredAt,
      ).not.toBeNull();

      // Thinking override on a routine without a model pin persists without introducing a model pin
      await client.routines.update({ routineId: rGroup.id, thinkingLevel: "low" });
      expect(await prisma.routine.findUniqueOrThrow({ where: { id: rGroup.id } })).toMatchObject({
        thinkingLevel: "low",
        modelProvider: null,
        modelId: null,
      });

      // 3. Group routine rejects webhookEnabled and deliverToMessaging; incomplete model binding rejected
      await expect(
        client.routines.update({ routineId: rGroup.id, webhookEnabled: true }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        client.routines.update({ routineId: rGroup.id, deliverToMessaging: true }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        client.routines.update({ routineId: rGroup.id, modelProvider: "openrouter" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // 4. 50-active-routine per-bot quota rejects re-arm with CONFLICT; routines.list returns all cleanly
      const rPaused = await prisma.routine.create({
        data: {
          spaceId,
          userId,
          botId: active.bot.id,
          name: "PausedForQuota",
          prompt: "p",
          crons: ["@once"],
          timezone: "UTC",
          active: false,
        },
      });
      await prisma.routine.createMany({
        data: Array.from({ length: 49 }, (_, i) => ({
          spaceId,
          userId,
          botId: active.bot.id,
          name: `Quota-${i}`,
          prompt: "p",
          crons: ["0 9 * * *"],
          timezone: "UTC",
          active: true,
        })),
      });
      await expect(
        client.routines.update({ routineId: rPaused.id, active: true, runAt: future }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const listed = await client.routines.list({ botId: active.bot.id });
      expect(listed.length).toBeGreaterThanOrEqual(52);
    });

    it("handles threads.endCall idempotently, groups.removeArchived/archive teardown order, and boards.rename prefix lock", async () => {
      // 1. threads.endCall: no-op without user call utterance; creates marker + events + call_end run once; duplicate hang-up is no-op
      const voice = await seedBotThread({ name: "VoiceBot" });
      const { client, enqueue } = makeRouter();
      expect(await client.threads.endCall({ botId: voice.bot.id, callId: "call-1" })).toEqual({
        ok: true,
      });
      expect(enqueue).not.toHaveBeenCalled();

      await prisma.message.create({
        data: {
          threadId: voice.thread.id,
          seq: 1,
          role: "user",
          clientNonce: "call:call-1:u1",
          blocks: [{ kind: "text", text: "hi" }] as never,
        },
      });
      expect(await client.threads.endCall({ botId: voice.bot.id, callId: "call-1" })).toEqual({
        ok: true,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      const marker = await prisma.message.findFirstOrThrow({
        where: { threadId: voice.thread.id, clientNonce: "call:call-1:marker" },
      });
      expect(marker.blocks).toEqual([
        { kind: "voice_call", callId: "call-1", title: "", farewell: "" },
      ]);
      const callEvents = await prisma.event.findMany({
        where: { threadId: voice.thread.id },
        orderBy: { seq: "asc" },
      });
      expect(callEvents.map((e) => e.type)).toEqual([
        "thread.message.created",
        "thread.call.ended",
      ]);
      expect(
        await prisma.run.findFirst({ where: { threadId: voice.thread.id, trigger: "call_end" } }),
      ).not.toBeNull();
      // Duplicate hang-up hits real PG (threadId, clientNonce) unique constraint and returns ok no-op
      expect(await client.threads.endCall({ botId: voice.bot.id, callId: "call-1" })).toEqual({
        ok: true,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);

      // 2. groups.removeArchived requires exact expectedArchivedAt and returns CONFLICT on restored group
      const gBot1 = await seedBotThread({ name: "GBot1" });
      const gBot2 = await seedBotThread({ name: "GBot2" });
      const group = await prisma.chatGroup.create({ data: { spaceId, userId, name: "Crew" } });
      await prisma.chatGroupMember.createMany({
        data: [
          { groupId: group.id, botId: gBot1.bot.id },
          { groupId: group.id, botId: gBot2.bot.id },
        ],
      });
      const gThread = await prisma.thread.create({ data: { spaceId, userId, groupId: group.id } });
      const removeSchema = appContract.groups.removeArchived["~orpc"].inputSchema!;
      expect(removeSchema.safeParse({ groupId: group.id }).success).toBe(false);
      expect(removeSchema.safeParse({ groupId: group.id, expectedArchivedAt: null }).success).toBe(
        false,
      );
      await expect(
        client.groups.removeArchived({
          groupId: group.id,
          expectedArchivedAt: "2026-09-26T00:00:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await prisma.chatGroup.findUnique({ where: { id: group.id } })).not.toBeNull();

      // 3. groups.archive stops run work and releases screen BEFORE expiring real PG execution lease (works even when already archived)
      const comp = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scopeKey: nextId("gsk"),
          homeKey: nextId("ghk"),
          kind: "docker",
          providerRef: nextId("pref"),
        },
      });
      const gTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          threadId: gThread.id,
          botId: gBot1.bot.id,
          prompt: "work",
          status: "running",
        },
      });
      const gRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          threadId: gThread.id,
          botId: gBot1.bot.id,
          taskId: gTask.id,
          status: "running",
          trigger: "user",
        },
      });
      const lease = await prisma.computerExecutionLease.create({
        data: {
          computerId: comp.id,
          botId: gBot1.bot.id,
          runId: gRun.id,
          fence: 3,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const calls: string[] = [];
      const releaseScreen = vi.fn(async () => {
        // Lease must STILL be live at releaseScreen time!
        const live = await prisma.computerExecutionLease.findUniqueOrThrow({
          where: { id: lease.id },
        });
        expect(live.expiresAt.getTime()).toBeGreaterThan(Date.now());
        calls.push("release screen");
      });
      const execute = vi.fn(() => {
        calls.push("cancel run work");
        return [];
      });
      const archiveClient = makeRouter({
        sandbox: { releaseScreen, execute } as unknown as RouterDeps["sandbox"],
      }).client;
      await archiveClient.groups.archive({ groupId: group.id });
      expect(calls).toEqual(["cancel run work", "release screen"]);
      expect(releaseScreen).toHaveBeenCalledWith(
        expect.objectContaining({ providerRef: comp.providerRef }),
        expect.objectContaining({
          botId: gBot1.bot.id,
          runId: gRun.id,
          screenLeaseId: screenLeaseIdForRun({ runId: gRun.id, fence: 3 }, gRun.id),
          cancelRunWork: true,
        }),
      );
      expect(
        (
          await prisma.computerExecutionLease.findUniqueOrThrow({ where: { id: lease.id } })
        ).expiresAt.getTime(),
      ).toBeLessThanOrEqual(Date.now() + 1000);
      expect(
        (await prisma.chatGroup.findUniqueOrThrow({ where: { id: group.id } })).archivedAt,
      ).not.toBeNull();

      // 4. boards.rename locks ticketPrefix once tickets exist, while allowing name rename
      const board = await prisma.board.create({
        data: { spaceId, name: "Personal", ticketPrefix: "RAK", nextNumber: 2 },
      });
      expect(await client.boards.rename({ ticketPrefix: "OPS" })).toMatchObject({
        ticketPrefix: "OPS",
      });
      await prisma.ticket.create({
        data: { boardId: board.id, spaceId, number: 1, title: "First" },
      });
      await expect(client.boards.rename({ ticketPrefix: "NEW" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(await client.boards.rename({ name: "Launch" })).toMatchObject({
        name: "Launch",
        ticketPrefix: "OPS",
      });
    });
  });
