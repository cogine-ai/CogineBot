import type { PrismaClient } from "@rakazo/db";
import { createDb, IsolationError } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BotInstructionsConflictError,
  BotReadAloudConflictError,
  botProfileChanged,
  commitBotUpdate,
} from "./bot-update.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled).sequential("bot-update persistence & guards (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `bu-org-${suffix}`;
  const spaceId = `bu-space-${suffix}`;
  const userId = `bu-user-${suffix}`;
  const otherUserId = `bu-other-${suffix}`;

  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let seq = 0;
  const nextId = (p: string) => `${p}-${suffix}-${++seq}`;

  async function seedBot(overrides?: {
    name?: string;
    instructions?: string;
    teamAccessKey?: string | null;
    autoSpeak?: boolean;
    autoSpeakInherited?: boolean;
  }) {
    const bot = await prisma.bot.create({
      data: {
        spaceId,
        userId,
        name: overrides?.name ?? `Bot ${++seq}`,
        color: "#3b82f6",
        instructions: overrides?.instructions ?? "",
        teamAccessKey: overrides?.teamAccessKey ?? null,
        autoSpeak: overrides?.autoSpeak ?? false,
        autoSpeakInherited: overrides?.autoSpeakInherited ?? true,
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
        { id: otherUserId, name: "Other", email: `${otherUserId}@rakazo.test` },
      ],
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "BU Org", slug: `bu-org-${suffix}`, createdAt: now },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Primary", isDefault: true },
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
      ],
      skipDuplicates: true,
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("detects profile changes accurately including notifyOnFinish and explicit instruction clear", () => {
    expect(botProfileChanged({})).toBe(false);
    expect(botProfileChanged({ notifyOnFinish: undefined, instructions: undefined })).toBe(false);
    expect(botProfileChanged({ name: "SEO" })).toBe(true);
    expect(botProfileChanged({ title: "Strategist" })).toBe(true);
    expect(botProfileChanged({ description: "Helps" })).toBe(true);
    expect(botProfileChanged({ color: "#8B5CF6::shape_1" })).toBe(true);
    expect(botProfileChanged({ notifyOnFinish: false })).toBe(true);
    expect(botProfileChanged({ instructions: "" })).toBe(true);
  });

  it("commits profile updates + durable bot.updated event atomically, tolerates notify failures, keeps rule text out of events, and rolls back on validate/event failure", async () => {
    const { bot, thread } = await seedBot({ name: "Chief", instructions: " \nAccepted rules\n\n" });

    // 1. Profile edit writes row + durable bot.updated event, swallows best-effort notify error, omits instructions from event payload
    const notifyFail = vi.fn(async () => {
      throw new Error("realtime down");
    });
    const saved = await commitBotUpdate({
      prisma,
      notify: notifyFail,
      spaceId,
      threadId: thread.id,
      botId: bot.id,
      data: {
        name: "SEO Strategist",
        title: "SEO",
        description: "Public role",
        notifyOnFinish: false,
        instructions: " \nSecret New Rules\n",
      },
      emitBotUpdated: true,
      expectedInstructions: " \nAccepted rules\n\n",
    });
    expect(saved).toEqual({
      id: bot.id,
      name: "SEO Strategist",
      title: "SEO",
      description: "Public role",
    });
    expect(notifyFail).toHaveBeenCalledTimes(1);
    const dbBot = await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } });
    expect(dbBot).toMatchObject({ notifyOnFinish: false, instructions: " \nSecret New Rules\n" });
    const events = await prisma.event.findMany({
      where: { threadId: thread.id, type: "bot.updated" },
      orderBy: { seq: "asc" },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({
      botId: bot.id,
      name: "SEO Strategist",
      title: "SEO",
      description: "Public role",
    });
    expect(JSON.stringify(events[0]?.payload)).not.toContain("Secret New Rules");

    // 2. Non-profile update (pinned) writes without emitting a bot.updated event
    const notify2 = vi.fn(async () => undefined);
    await commitBotUpdate({
      prisma,
      notify: notify2,
      spaceId,
      threadId: thread.id,
      botId: bot.id,
      data: { pinned: true },
      emitBotUpdated: false,
    });
    expect(notify2).not.toHaveBeenCalled();
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).pinned).toBe(true);
    expect(await prisma.event.count({ where: { threadId: thread.id, type: "bot.updated" } })).toBe(
      1,
    );

    // 3. Transactional validate failure rolls back bot update and emits no event
    const p2025 = Object.assign(new Error("connection missing"), { code: "P2025" });
    await expect(
      commitBotUpdate({
        prisma,
        notify: notify2,
        spaceId,
        threadId: thread.id,
        botId: bot.id,
        data: { name: "ShouldNotCommit", modelProvider: "openai", modelId: "gpt-4o" },
        emitBotUpdated: true,
        expectedInstructions: " \nSecret New Rules\n",
        validate: async () => {
          throw p2025;
        },
      }),
    ).rejects.toBe(p2025);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).name).toBe(
      "SEO Strategist",
    );
    expect(notify2).not.toHaveBeenCalled();

    // 4. Event append failure rolls back bot update in real PG and preserves non-guard P2025
    await expect(
      commitBotUpdate(
        {
          prisma,
          notify: notify2,
          spaceId,
          threadId: thread.id,
          botId: bot.id,
          data: { name: "RolledBack" },
          emitBotUpdated: true,
          expectedInstructions: " \nSecret New Rules\n",
        },
        async () => {
          throw p2025;
        },
      ),
    ).rejects.toBe(p2025);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).name).toBe(
      "SEO Strategist",
    );
    expect(notify2).not.toHaveBeenCalled();
  });

  it("enforces expectedInstructions (including empty string), requirePrivate, readAloudRevision, legacy autoSpeakInherited preservation, and owner isolation", async () => {
    const { bot, thread } = await seedBot({
      name: "Guarded",
      instructions: "",
      autoSpeak: false,
      autoSpeakInherited: true,
    });
    const notify = vi.fn(async () => undefined);

    // 1. Empty string expectedInstructions is a real guard: wrong value throws BotInstructionsConflictError, "" succeeds
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: thread.id,
        botId: bot.id,
        data: { instructions: "v1" },
        emitBotUpdated: false,
        expectedInstructions: "stale",
      }),
    ).rejects.toBeInstanceOf(BotInstructionsConflictError);
    await commitBotUpdate({
      prisma,
      notify,
      spaceId,
      threadId: thread.id,
      botId: bot.id,
      data: { instructions: "v1" },
      emitBotUpdated: false,
      expectedInstructions: "",
    });
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).instructions).toBe("v1");

    // 2. Unguarded missing bot throws raw P2025 (not BotInstructionsConflictError)
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: thread.id,
        botId: "non-existent-bot",
        data: { pinned: true },
        emitBotUpdated: false,
      }),
    ).rejects.toMatchObject({ code: "P2025" });

    // 3. Tracked settings with settingsOwnerId:
    //    - Wrong owner throws IsolationError
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: thread.id,
        botId: bot.id,
        data: { instructions: "hijack" },
        emitBotUpdated: false,
        settingsOwnerId: otherUserId,
      }),
    ).rejects.toBeInstanceOf(IsolationError);

    //    - Legacy client sending autoSpeakInherited:false + unchanged autoSpeak without expectedReadAloudRevision preserves inheritance
    await commitBotUpdate({
      prisma,
      notify,
      spaceId,
      threadId: thread.id,
      botId: bot.id,
      data: { name: "LegacySave", autoSpeak: false, autoSpeakInherited: false },
      emitBotUpdated: true,
      settingsOwnerId: userId,
    });
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: bot.id } })).toMatchObject({
      name: "LegacySave",
      autoSpeakInherited: true,
    });

    //    - Stale expectedReadAloudRevision throws BotReadAloudConflictError
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: thread.id,
        botId: bot.id,
        data: { autoSpeak: true, autoSpeakInherited: false },
        emitBotUpdated: false,
        settingsOwnerId: userId,
        expectedReadAloudRevision: 99,
      }),
    ).rejects.toBeInstanceOf(BotReadAloudConflictError);

    //    - requirePrivate blocks shared team bot (teamAccessKey !== null) on both tracked & untracked paths
    const shared = await seedBot({ name: "TeamBot", teamAccessKey: nextId("key") });
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: shared.thread.id,
        botId: shared.bot.id,
        data: { instructions: "changed" },
        emitBotUpdated: false,
        requirePrivate: true,
        settingsOwnerId: userId,
      }),
    ).rejects.toBeInstanceOf(BotInstructionsConflictError);
    await expect(
      commitBotUpdate({
        prisma,
        notify,
        spaceId,
        threadId: shared.thread.id,
        botId: shared.bot.id,
        data: { name: "changed" },
        emitBotUpdated: false,
        requirePrivate: true,
      }),
    ).rejects.toBeInstanceOf(BotInstructionsConflictError);
  });
});
