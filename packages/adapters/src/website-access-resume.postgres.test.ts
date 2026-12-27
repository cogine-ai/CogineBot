import { randomUUID } from "node:crypto";
import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { SIGNAL_POOL_TRIGGER } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resumePendingWebsiteAccessApprovals } from "./website-access-resume.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe.sequential : describe.skip;

describePostgres("resumePendingWebsiteAccessApprovals (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const cleanupUsers: string[] = [];
  const cleanupOrgs: string[] = [];

  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });

  afterAll(async () => {
    for (const orgId of cleanupOrgs) {
      await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => undefined);
    }
    for (const userId of cleanupUsers) {
      await prisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
    await db.pool.end();
  });

  async function setup() {
    const userId = `user-${randomUUID()}`;
    const otherUserId = `user-${randomUUID()}`;
    const orgId = `org-${randomUUID()}`;
    const spaceId = `space-${randomUUID()}`;
    cleanupUsers.push(userId, otherUserId);
    cleanupOrgs.push(orgId);

    const now = new Date();
    await prisma.user.createMany({
      data: [
        { id: userId, email: `${userId}@example.com`, name: "Owner" },
        { id: otherUserId, email: `${otherUserId}@example.com`, name: "Member" },
      ],
    });
    await prisma.organization.create({
      data: { id: orgId, name: "Org", slug: orgId, createdAt: now },
    });
    await prisma.member.createMany({
      data: [
        { id: `m-${randomUUID()}`, organizationId: orgId, userId, role: "owner", createdAt: now },
        {
          id: `m-${randomUUID()}`,
          organizationId: orgId,
          userId: otherUserId,
          role: "member",
          createdAt: now,
        },
      ],
    });
    await prisma.space.create({
      data: {
        id: spaceId,
        organizationId: orgId,
        name: "Research Space",
        createdByUserId: userId,
        allowAllWebsites: true,
        websiteAccessRevision: 1,
      },
    });
    await prisma.spaceMember.createMany({
      data: [
        { id: `sm-${randomUUID()}`, spaceId, organizationId: orgId, userId, createdAt: now },
        {
          id: `sm-${randomUUID()}`,
          spaceId,
          organizationId: orgId,
          userId: otherUserId,
          createdAt: now,
        },
      ],
    });
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Sentinel", color: "blue" },
    });
    const otherBot = await prisma.bot.create({
      data: { spaceId, userId: otherUserId, name: "MemberBot", color: "green" },
    });
    const thread = await prisma.thread.create({
      data: { spaceId, userId, botId: bot.id },
    });
    const otherThread = await prisma.thread.create({
      data: { spaceId, userId: otherUserId, botId: otherBot.id },
    });
    const enqueued: BackgroundJob[] = [];
    const jobs: JobPublisher = {
      enqueue: vi.fn(async (job: BackgroundJob) => {
        enqueued.push(job);
      }),
      cancel: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const events = createThreadEvents(prisma);
    let seqCounter = 10;

    async function seedWaitingWebFetch(options: {
      ownerId?: string;
      botId?: string;
      threadId?: string;
      trigger?: string;
      approvalReason?: "new_website" | "cross_chat_history";
      url?: string;
      site?: string;
      credential?: string;
      historyRefs?: boolean;
    }) {
      const targetUser = options.ownerId ?? userId;
      const targetBot = options.botId ?? bot.id;
      const targetThread = options.threadId ?? thread.id;
      const url = options.url ?? "https://hn.algolia.com/api/v1/search";
      const site = options.site ?? "algolia.com";
      const task = await prisma.task.create({
        data: {
          spaceId,
          userId: targetUser,
          botId: targetBot,
          threadId: targetThread,
          prompt: "Daily patrol",
          status: "waiting_input",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId,
          userId: targetUser,
          botId: targetBot,
          threadId: targetThread,
          taskId: task.id,
          trigger: options.trigger ?? "routine",
          status: "waiting_input",
          ...(options.historyRefs ? { historySourceReferences: [{ id: "m1" }] } : {}),
        },
      });
      const effect = await prisma.externalEffect.create({
        data: {
          spaceId,
          runId: run.id,
          kind: "web_fetch",
          idempotencyKey: `eff-${randomUUID()}`,
          status: "intended",
          request: {
            url,
            ...(options.credential ? { credential: options.credential } : {}),
          },
        },
      });
      seqCounter += 1;
      const message = await prisma.message.create({
        data: {
          threadId: targetThread,
          botId: targetBot,
          runId: run.id,
          seq: seqCounter,
          role: "bot",
          blocks: [
            {
              kind: "ask",
              approvalEffectId: effect.id,
              approvalReason: options.approvalReason ?? "new_website",
              text: "Review before web_fetch",
              detail: `url: ${url}`,
              site,
              status: "pending",
              actions: [
                { id: "allow", label: "Allow once" },
                { id: "always", label: `Always allow ${site}` },
                { id: "deny", label: "Deny" },
              ],
            },
          ],
        },
      });
      return { run, effect, message };
    }

    return {
      userId,
      otherUserId,
      spaceId,
      botId: bot.id,
      otherBotId: otherBot.id,
      threadId: thread.id,
      otherThreadId: otherThread.id,
      enqueued,
      deps: { prisma, events, jobs },
      seedWaitingWebFetch,
    };
  }

  it("resumes eligible pending new_website web_fetch runs while keeping gated/disallowed runs paused", async () => {
    const t = await setup();

    // Add explicit deny rule for blocked.example
    await prisma.actionApprovalRule.create({
      data: {
        spaceId: t.spaceId,
        createdByUserId: t.userId,
        effect: "deny",
        matchKind: "site",
        matchValue: "blocked.example",
      },
    });

    const eligibleRoutine = await t.seedWaitingWebFetch({
      trigger: "routine",
      url: "https://hn.algolia.com/api/v1/search",
      site: "algolia.com",
    });
    const deniedSite = await t.seedWaitingWebFetch({
      trigger: "routine",
      url: "https://sub.blocked.example/data",
      site: "blocked.example",
    });
    const crossChat = await t.seedWaitingWebFetch({
      trigger: "user",
      approvalReason: "cross_chat_history",
      url: "https://docs.example.org/spec",
      site: "example.org",
    });
    const webhookRun = await t.seedWaitingWebFetch({
      trigger: "webhook",
      url: "https://api.example.net/hook",
      site: "example.net",
    });
    const signalPoolRun = await t.seedWaitingWebFetch({
      trigger: SIGNAL_POOL_TRIGGER,
      url: "https://feed.example.net/rss",
      site: "example.net",
    });
    const authedFetch = await t.seedWaitingWebFetch({
      trigger: "routine",
      url: "https://private.example.org/api",
      site: "example.org",
      credential: "secret-ref",
    });
    const otherMemberRun = await t.seedWaitingWebFetch({
      ownerId: t.otherUserId,
      botId: t.otherBotId,
      threadId: t.otherThreadId,
      trigger: "routine",
      url: "https://hn.algolia.com/api/v1/items/1",
      site: "algolia.com",
    });

    const resumed = await resumePendingWebsiteAccessApprovals(t.deps, {
      spaceId: t.spaceId,
      userId: t.userId,
      revision: 1,
    });
    expect(resumed).toEqual([eligibleRoutine.run.id]);

    // Verify eligible run was cleanly answered with "allow" and re-queued.
    const updatedRun = await prisma.run.findUniqueOrThrow({
      where: { id: eligibleRoutine.run.id },
    });
    expect(updatedRun.status).toBe("queued");
    const updatedEffect = await prisma.externalEffect.findUniqueOrThrow({
      where: { id: eligibleRoutine.effect.id },
    });
    expect(updatedEffect.status).toBe("approved");
    const updatedMsg = await prisma.message.findUniqueOrThrow({
      where: { id: eligibleRoutine.message.id },
    });
    expect((updatedMsg.blocks as Array<Record<string, unknown>>)[0]).toMatchObject({
      kind: "ask",
      status: "answered",
      answer: "allow",
    });
    expect(t.enqueued).toHaveLength(1);

    // Verify all non-eligible runs stayed paused in waiting_input.
    for (const skipped of [
      deniedSite,
      crossChat,
      webhookRun,
      signalPoolRun,
      authedFetch,
      otherMemberRun,
    ]) {
      const row = await prisma.run.findUniqueOrThrow({ where: { id: skipped.run.id } });
      expect(row.status).toBe("waiting_input");
    }

    // Calling again is a clean no-op.
    expect(
      await resumePendingWebsiteAccessApprovals(t.deps, {
        spaceId: t.spaceId,
        userId: t.userId,
        revision: 1,
      }),
    ).toEqual([]);
  });

  it("paginates past older ineligible waiting_input runs so newer eligible website approvals still resume", async () => {
    const t = await setup();

    // Seed 3 older ineligible web_fetch runs + 1 newer eligible run, and scan with pageSize = 2.
    await t.seedWaitingWebFetch({
      trigger: "webhook",
      url: "https://hook-1.example.net/a",
      site: "example.net",
    });
    await t.seedWaitingWebFetch({
      trigger: "webhook",
      url: "https://hook-2.example.net/b",
      site: "example.net",
    });
    await t.seedWaitingWebFetch({
      trigger: "user",
      approvalReason: "cross_chat_history",
      url: "https://docs.example.org/c",
      site: "example.org",
    });
    const newerEligible = await t.seedWaitingWebFetch({
      trigger: "routine",
      url: "https://hn.algolia.com/api/v1/newer",
      site: "algolia.com",
    });

    const resumed = await resumePendingWebsiteAccessApprovals(t.deps, {
      spaceId: t.spaceId,
      userId: t.userId,
      revision: 2,
      pageSize: 2,
    });
    expect(resumed).toEqual([newerEligible.run.id]);
    const row = await prisma.run.findUniqueOrThrow({ where: { id: newerEligible.run.id } });
    expect(row.status).toBe("queued");
  });
});
