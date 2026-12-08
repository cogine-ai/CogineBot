import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentRunRequest,
  AgentRuntimeEvent,
  BackgroundJob,
  MemoryStore,
  NotificationMessage,
} from "@rakazo/adapter-kit";
import { HOLDING_TRIGGER, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { createDb, createThreadEvents, finalizeRun } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { GitHubWorkPool } from "./github-work-pool.js";
import { processHoldingWake, reconcileHoldings } from "./holding-reconciler.js";
import { addHoldingFromTool } from "./holding-tools.js";
import { LocalAgentHomeStore } from "./home.js";
import { partitionRuntimeTools } from "./pi-agent-tools.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import { t3WakeNonce } from "./t3-thread-wake.js";
import type { WorkPoolOwnerNotice } from "./work-pool.js";
import { createWorkPool } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolItem, WorkPoolProvider } from "./work-pool-provider.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

const runPostgres = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describePostgres = describe.skipIf(!runPostgres);

describePostgres("GitHub Projects work pool (humanized scan, 30m fallback, and safety net)", () => {
  it("runs 10m zero-model stage scans in active hours, sleeps overnight, enforces 30m unclaimed fallback, wakes stale legacy dispatches without redispatching, and preserves dual-column safety net", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const config = parseWorkPoolConfig({
      organization: `fixture-pool-${spaceId.slice(0, 8)}`,
      projectNumber: 7,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "fixture/repo": "/checkouts/fixture" },
      maxItemsPerBot: 1,
      intervalSeconds: 1,
      scanIntervalMinutes: 10,
      unclaimedFallbackMinutes: 30,
    });
    const { stages } = config;
    const fakeToken = "placeholder-fixture-token";
    const project = {
      id: "project-pool",
      url: "https://github.com/orgs/fixture/projects/7",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(stages).map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };

    const makeItem = (id: string, stage: string, stageUpdatedAt = "v1") => ({
      id,
      project,
      fullDatabaseId: id,
      isArchived: false,
      stage: { id: `stage-${id}`, name: stage, updatedAt: stageUpdatedAt },
      owner: null as null | { text: string },
      content: {
        __typename: "Issue" as const,
        timelineItems: {
          nodes: [] as { id: string; actor: { __typename: string; login: string } }[],
        },
        id: `content-${id}`,
        title: `Card ${id}`,
        body: `Body ${id}\nPR: https://github.com/fixture/repo/pull/${id}`,
        url: `https://github.com/fixture/repo/issues/${id}`,
        repository: { nameWithOwner: "fixture/repo" },
        comments: {
          totalCount: 0,
          pageInfo: { hasPreviousPage: false, startCursor: null as string | null },
          nodes: [] as {
            id: string;
            body: string;
            createdAt: string;
            updatedAt: string;
            author: { login: string };
          }[],
        },
      },
    });

    const items: ReturnType<typeof makeItem>[] = [];
    let failStageWrite = false;
    let publicProject = false;
    let failReadAfterStageWriteOnce = false;
    let failingItemReads = 0;
    let pullRequestWrite:
      | "forbidden"
      | "missing"
      | "conflict"
      | "limited"
      | "lost"
      | "lost_after_commit"
      | "ok" = "ok";
    let pullRequestWrites = 0;
    let originalPullRequestReads = 0;
    let failOriginalPullRequestReads = false;
    let paginateOriginalPullRequest = false;
    let moveDuringPullRequestLookup = false;
    let stageWrites = 0;
    const pullRequestComments = new Map<string, { body: string; url: string }[]>();
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "rakazo-worker", sinks: [sink] }));
    const sentNotifications: NotificationMessage[] = [];
    const notifications = {
      send: vi.fn(async (message: NotificationMessage) => {
        sentNotifications.push(message);
      }),
    };
    const jobs = {
      enqueue: vi.fn(async (_job: BackgroundJob) => {}),
      cancel: vi.fn(),
      close: vi.fn(),
    };
    const events = { notify: vi.fn(async () => {}) };
    // 10:00 Asia/Shanghai on 2026-12-07 (Monday)
    let currentClock = new Date("2026-12-07T02:00:00.000Z");

    const fakeGitHub: typeof fetch = async (_url, request) => {
      const { query, variables } = JSON.parse(String(request?.body));
      const { input } = variables;
      const proj = { ...project, public: publicProject };
      switch (query.match(/(?:query|mutation) (\w+)/)?.[1]) {
        case "WorkPoolItems":
          return Response.json({
            data: {
              organization: {
                projectV2: {
                  ...proj,
                  items: { nodes: items, pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          });
        case "WorkPoolProject":
          return Response.json({ data: { organization: { projectV2: proj } } });
        case "WorkPoolItem":
          if (failingItemReads > 0) {
            failingItemReads--;
            return new Response(null, { status: 503 });
          }
          return Response.json({
            data: { node: items.find(({ id }) => id === variables.id) ?? null },
          });
        case "WorkPoolUpdateField": {
          const entry = items.find(({ id }) => id === input.itemId)!;
          if (input.fieldId === "owner") {
            entry.owner = input.value;
          } else {
            stageWrites++;
            if (failStageWrite) return new Response(null, { status: 503 });
            entry.stage = {
              ...entry.stage,
              name: input.value.singleSelectOptionId,
              updatedAt: `moved-${Date.now()}-${Math.random()}`,
            };
            if (failReadAfterStageWriteOnce) {
              failReadAfterStageWriteOnce = false;
              failingItemReads = 3;
            }
          }
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
        }
        case "WorkPoolClearOwner": {
          const entry = items.find(({ id }) => id === input.itemId)!;
          entry.owner = null;
          return Response.json({
            data: { clearProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
        }
        case "WorkPoolPullRequest":
          if (moveDuringPullRequestLookup) {
            const entry = items.find(({ id }) => id === String(variables.number))!;
            entry.stage = { ...entry.stage, name: stages.testing, updatedAt: "concurrent-move" };
            entry.owner = null;
          }
          return Response.json({
            data: {
              repository: {
                nameWithOwner: "fixture/repo",
                pullRequest: {
                  id: `pr-${variables.number}`,
                  comments: {
                    nodes: pullRequestComments.get(`pr-${variables.number}`) ?? [],
                  },
                },
              },
            },
          });
        case "WorkPoolOriginalPullRequest": {
          originalPullRequestReads++;
          if (failOriginalPullRequestReads) return new Response(null, { status: 404 });
          const comments = paginateOriginalPullRequest
            ? { nodes: [], pageInfo: { hasPreviousPage: true, startCursor: "first-page" } }
            : { nodes: pullRequestComments.get(variables.id) ?? [] };
          return Response.json({
            data: { node: { comments } },
          });
        }
        case "WorkPoolEarlierComments":
          expect(variables).toEqual({ id: "pr-114", before: "first-page" });
          return Response.json({
            data: { node: { comments: { nodes: pullRequestComments.get(variables.id) ?? [] } } },
          });
        case "WorkPoolAddComment": {
          if (input.subjectId.startsWith("pr-")) {
            pullRequestWrites++;
            if (pullRequestWrite === "forbidden")
              return Response.json({ data: { addComment: null }, errors: [{ type: "FORBIDDEN" }] });
            if (pullRequestWrite === "missing") return new Response(null, { status: 404 });
            if (pullRequestWrite === "conflict") return new Response(null, { status: 409 });
            if (pullRequestWrite === "limited")
              return new Response(null, {
                status: 429,
                headers: { "retry-after": "0" },
              });
            if (pullRequestWrite === "lost") throw new Error("fixture transport failure");
            const comments = pullRequestComments.get(input.subjectId) ?? [];
            const url = `https://github.com/fixture/repo/pull/101#issuecomment-${comments.length + 1}`;
            comments.push({ body: input.body, url });
            pullRequestComments.set(input.subjectId, comments);
            if (pullRequestWrite === "lost_after_commit") throw new Error("fixture lost response");
            return Response.json({ data: { addComment: { commentEdge: { node: { url } } } } });
          }
          const entry = items.find(({ content }) => content.id === input.subjectId)!;
          entry.content.comments.totalCount += 1;
          entry.content.comments.nodes.push({
            id: `c-${entry.content.comments.totalCount}`,
            body: input.body,
            createdAt: currentClock.toISOString(),
            updatedAt: currentClock.toISOString(),
            author: { login: "bot" },
          });
          return Response.json({
            data: { addComment: { commentEdge: { node: { id: "c" } } } },
          });
        }
        default:
          throw new Error(`Unexpected GraphQL operation: ${query}`);
      }
    };

    const startWorkPool = () =>
      createWorkPool({
        config,
        provider: new GitHubWorkPool(config, fakeToken, fakeGitHub),
        prisma,
        jobs,
        events,
        notifications,
        now: () => currentClock,
      });
    const work = startWorkPool();
    const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
    const runFor = (itemId: string) =>
      prisma.workPoolDispatch.findUnique({
        where: { poolId_itemId: { poolId, itemId } },
        include: { run: { include: { task: true } } },
      });
    const lease = async (runId: string) => {
      const updated = await prisma.run.update({
        where: { id: runId },
        data: {
          status: "running",
          leaseFence: { increment: 1 },
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      return {
        id: updated.id,
        spaceId: updated.spaceId,
        botId: updated.botId,
        userId: updated.userId,
        threadId: updated.threadId,
        trigger: updated.trigger,
        taskId: updated.taskId,
        workerId: "worker-1",
        fence: updated.leaseFence,
      };
    };

    try {
      await prisma.user.create({
        data: {
          id: userId,
          name: "Fixture",
          email: `${userId}@example.test`,
          timezone: "Asia/Shanghai",
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: new Date() },
      });
      await prisma.member.create({
        data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
      });
      await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
      await prisma.spaceMember.create({
        data: {
          id: randomUUID(),
          organizationId,
          spaceId,
          userId,
          role: "owner",
          createdAt: new Date(),
        },
      });
      const botsByName: Record<string, { id: string; threadId: string }> = {};
      for (const name of Object.values(config.bots)) {
        const created = await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name,
            color: "slate",
            thread: { create: { spaceId, userId } },
          },
          include: { thread: { select: { id: true } } },
        });
        botsByName[name] = { id: created.id, threadId: created.thread!.id };
      }
      const generalBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "General",
          color: "slate",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: { select: { id: true } } },
      });

      const createLeasedRun = async (
        bot: { id: string; threadId: string },
        trigger: string,
        origin = "human",
        extra?: { workPoolItemUrl?: string; workPoolScope?: string },
      ) => {
        const task = await prisma.task.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.threadId,
            status: "running",
            prompt: "wake",
          },
        });
        const created = await prisma.run.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId: bot.threadId,
            taskId: task.id,
            status: "running",
            trigger,
            origin,
            workPoolItemUrl: extra?.workPoolItemUrl ?? null,
            workPoolScope: extra?.workPoolScope ?? null,
            leaseOwner: "worker-1",
            leaseFence: 1,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          },
        });
        return {
          id: created.id,
          spaceId: created.spaceId,
          botId: created.botId,
          userId: created.userId,
          threadId: created.threadId,
          trigger: created.trigger,
          taskId: created.taskId,
          workerId: "worker-1",
          fence: 1,
        };
      };

      // 1. Track 1 zero-model board scan in Owner working hours (10:00 Asia/Shanghai):
      //    - Wakes Coding with desk-view HOLDING_TRIGGER fact prompt & initializes role standing notes.
      //    - Deduplicates unchanged board on subsequent scans.
      //    - Sleeps overnight (23:30 Asia/Shanghai) with 0 model wakes.
      const card101 = makeItem("101", stages.development);
      items.push(card101);
      expect(await work.scanStages()).toBe(1);
      const codingStanding = await prisma.scratchpadItem.findFirstOrThrow({
        where: { botId: botsByName.Coding!.id, kind: "standing" },
      });
      expect(codingStanding.notes).toContain(stages.development);
      expect(codingStanding.cadenceMinutes).toBe(60);
      expect(codingStanding.quietIfNothingNew).toBe(false);

      const scanWake = await prisma.run.findFirstOrThrow({
        where: { botId: botsByName.Coding!.id, trigger: HOLDING_TRIGGER },
        orderBy: { createdAt: "desc" },
        include: { task: true },
      });
      expect(scanWake.task.prompt).toContain("Current time: 2026-12-07 10:00 Asia/Shanghai");
      expect(scanWake.task.prompt).toContain("1 board item(s) to check (1 unclaimed)");
      expect(scanWake.task.prompt).toContain("itemId: 101");
      expect(scanWake.task.prompt).toContain(card101.content.url);
      expect(scanWake.task.prompt).toContain("work_pool_read");
      expect(scanWake.task.prompt).not.toContain(card101.content.title);
      expect(scanWake.task.prompt).not.toContain(card101.content.body);
      // Second scan while unchanged -> 0 wakes.
      expect(await work.scanStages()).toBe(0);

      // Coding leases the scan wake, lists & claims #101 with Chinese update, sets a 40m self-linked holding.
      const leasedCoding = await lease(scanWake.id);
      expect(await work.describeAssignment(leasedCoding)).toMatchObject({
        moveTargets: expect.arrayContaining([stages.review]),
      });
      expect(await work.tool(leasedCoding, "work_pool_list", {})).toMatchObject({
        stages: [stages.development],
        items: [expect.objectContaining({ itemId: "101", ownedByMe: false })],
      });
      // Omitting itemId on an unbound holding wake fails closed (zero guessing).
      expect(await work.tool(leasedCoding, "work_pool_read", {})).toMatchObject({
        error: expect.stringContaining("itemId"),
      });
      expect(
        await work.tool(leasedCoding, "work_pool_claim", {
          itemId: "101",
          update: "已领卡 #101，先触发 CI 并安排 40 分钟后复查。",
        }),
      ).toEqual({ owner: "Coding" });
      failOriginalPullRequestReads = true;
      const onPR = { itemId: "101", pullRequest: 101, body: "Review comment rejected by provider" };
      for (const [kind, error] of [
        ["forbidden", /permission/i],
        ["missing", /could not find/i],
        ["conflict", /conflict/i],
      ] as const) {
        pullRequestWrite = kind;
        expect(await work.tool(leasedCoding, "work_pool_comment", onPR)).toMatchObject({
          error: expect.stringMatching(error),
          status: "rejected",
        });
        expect((await runFor("101"))?.pendingWrite).toBeNull();
      }
      expect(originalPullRequestReads).toBe(0);
      pullRequestWrite = "limited";
      const beforeRateLimit = pullRequestWrites;
      expect(await work.tool(leasedCoding, "work_pool_comment", onPR)).toMatchObject({
        error: expect.stringContaining("rate limited"),
        status: "retry_exhausted",
      });
      expect(pullRequestWrites - beforeRateLimit).toBe(3);
      expect((await runFor("101"))?.pendingWrite).toBeNull();
      const codingNotices = () =>
        prisma.message.findMany({
          where: { threadId: leasedCoding.threadId, role: "system" },
        });
      expect(JSON.stringify(await codingNotices())).toContain("rate limited");
      pullRequestWrite = "ok";
      failOriginalPullRequestReads = false;
      const createdHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 101 CI follow-up",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 40, note: "Recheck CI" },
        },
      );
      expect("item" in createdHolding).toBe(true);
      const holding101Id = "item" in createdHolding ? createdHolding.item.id : "";
      expect(await work.linkHolding(leasedCoding, "101", holding101Id)).toBe(true);
      await prisma.run.update({
        where: { id: leasedCoding.id },
        data: { status: "completed", createdAt: currentClock, completedAt: currentClock },
      });

      // Both scanStages() and tick() respect Coding's 40m holding timer.
      currentClock = new Date(currentClock.getTime() + 10 * 60_000);
      expect(await work.scanStages()).toBe(0);
      expect(await work.tick()).toBe(0);

      // 41m total: Coding's own holding timer wakes Coding with desk-view HOLDING_TRIGGER -> moves #101 to Review.
      currentClock = new Date(currentClock.getTime() + 31 * 60_000);
      expect(
        await processHoldingWake(
          { prisma, jobs, events, notifications },
          holding101Id,
          currentClock,
        ),
      ).toBe("acted");
      const holdingRow = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: holding101Id },
      });
      const wakeRun = await prisma.run.findUniqueOrThrow({
        where: { id: holdingRow.wakeRunId! },
        include: { task: true },
      });
      expect(wakeRun.trigger).toBe(HOLDING_TRIGGER);
      expect(wakeRun.task.prompt).toContain("Desk update —");
      const leasedWake = await lease(wakeRun.id);
      expect(
        await work.tool(leasedWake, "work_pool_move", {
          itemId: "101",
          stage: stages.review,
          body: "CI green, ready for review",
        }),
      ).toEqual({ stage: stages.review, owner: null, holdingClosed: true });
      await prisma.run.update({
        where: { id: leasedWake.id },
        data: { status: "completed", createdAt: currentClock, completedAt: currentClock },
      });
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: holding101Id } }),
      ).toMatchObject({ status: "done", closedOutcome: expect.stringContaining("handed_off:") });

      // Non-role Bot is denied work pool access.
      const generalRun = await createLeasedRun(
        { id: generalBot.id, threadId: generalBot.thread!.id },
        "user",
      );
      expect(await work.describeAssignment(generalRun)).toBeUndefined();
      expect(await work.tool(generalRun, "work_pool_list", {})).toHaveProperty("error");
      await prisma.run.update({ where: { id: generalRun.id }, data: { status: "completed" } });

      // 2. Overnight sleep: at 23:30 Asia/Shanghai (15:30 UTC), scanStages() does 0 wakes even with #101 unclaimed in Review!
      const savedDayClock = currentClock;
      currentClock = new Date("2026-12-07T15:30:00.000Z");
      expect(await work.scanStages()).toBe(0);
      currentClock = savedDayClock;

      // 3. Track 3: tick() 30-minute unclaimed fallback (NO dispatch, ONLY desk-view fact wake after 30m).
      //    At t = 0 and t = +20m -> tick() returns 0!
      expect(await work.tick()).toBe(0);
      currentClock = new Date(currentClock.getTime() + 20 * 60_000);
      expect(await work.tick()).toBe(0);
      //    At t = +31m -> tick() wakes Review once with desk-view HOLDING_TRIGGER fact reminder (not WORK_POOL_TRIGGER).
      currentClock = new Date(currentClock.getTime() + 11 * 60_000);
      expect(await work.tick()).toBe(1);
      const reviewFallbackRun = await prisma.run.findFirstOrThrow({
        where: { botId: botsByName.Review!.id, trigger: HOLDING_TRIGGER },
        orderBy: { createdAt: "desc" },
        include: { task: true },
      });
      expect(reviewFallbackRun.task.prompt).toContain("Board fallback");
      expect(reviewFallbackRun.task.prompt).toContain("itemId: 101");
      expect(reviewFallbackRun.task.prompt).toContain(card101.content.url);
      expect(reviewFallbackRun.task.prompt).toContain("unclaimed for 31 minutes");
      expect(reviewFallbackRun.task.prompt).toContain("work_pool_read");
      expect(reviewFallbackRun.task.prompt).not.toContain(card101.content.title);
      expect((await runFor("101"))?.runId).toBeNull();
      expect((await runFor("101"))?.redispatches).toBe(1);
      // Review claims #101 and moves to Acceptance with deferred human-stage fallback hook.
      const leasedReview = await lease(reviewFallbackRun.id);
      expect(await work.tool(leasedReview, "work_pool_claim", { itemId: "101" })).toEqual({
        owner: "Review",
      });
      sentNotifications.length = 0;
      const deferredNotices: WorkPoolOwnerNotice[] = [];
      expect(
        await work.tool(
          leasedReview,
          "work_pool_move",
          { itemId: "101", stage: stages.acceptance, body: "LGTM" },
          undefined,
          undefined,
          { onHumanStageMove: (notice) => deferredNotices.push(notice) },
        ),
      ).toEqual({ stage: stages.acceptance, owner: null });
      expect(sentNotifications).toHaveLength(0);
      expect(deferredNotices).toHaveLength(1);
      await work.deliverOwnerFallback(deferredNotices[0]!);
      await work.deliverOwnerFallback(deferredNotices[0]!);
      expect(sentNotifications).toHaveLength(1);
      const reviewBotId = botsByName.Review!.id;
      expect(sentNotifications[0]).toMatchObject({
        kind: "ready",
        botId: reviewBotId,
        body: card101.content.url,
      });
      const fallbackMessages = await prisma.message.findMany({
        where: { botId: reviewBotId, clientNonce: { startsWith: "notify-owner-pushed:" } },
        select: { blocks: true },
      });
      expect(fallbackMessages).toContainEqual({
        blocks: [{ kind: "text", ownerNotice: "ready", text: card101.content.url }],
      });
      await prisma.run.update({
        where: { id: leasedReview.id },
        data: { status: "completed", createdAt: currentClock, completedAt: currentClock },
      });

      // 4. Legacy dispatched unprogressed fallback: wakes original Bot with fact, does NOT redispatch a new WORK_POOL_TRIGGER run!
      const legacyItem = makeItem("102", stages.development);
      items.push(legacyItem);
      const legacyRun = await createLeasedRun(
        botsByName.Coding!,
        WORK_POOL_TRIGGER,
        WORK_POOL_TRIGGER,
        {
          workPoolItemUrl: legacyItem.content.url,
          workPoolScope: "legacy-scope-102",
        },
      );
      // Finish legacy run with Bot-authored conclusion verification too.
      const legacyAttempt = await prisma.attempt.create({
        data: { runId: legacyRun.id, fence: 1, status: "running" },
      });
      await finalizeRun(prisma, {
        spaceId,
        threadId: botsByName.Coding!.threadId,
        botId: botsByName.Coding!.id,
        runId: legacyRun.id,
        taskId: legacyRun.taskId,
        attemptId: legacyAttempt.id,
        leaseFence: 1,
        leaseOwner: "worker-1",
        outcome: "completed",
        blocks: [],
        workPoolFinalText: "先检查了卡片 #102，稍后继续推进。",
      });
      const legacyConcluded = await prisma.run.findUniqueOrThrow({ where: { id: legacyRun.id } });
      expect(
        await prisma.message.findUnique({
          where: { id: legacyConcluded.workPoolConclusionMessageId! },
        }),
      ).toMatchObject({
        blocks: [
          {
            kind: "text",
            text: "先检查了卡片 #102，稍后继续推进。\nhttps://github.com/fixture/repo/issues/102",
          },
        ],
      });
      // Seed the legacy WorkPoolDispatch row pointing to legacyRun.id with progressed=false.
      const legacyRev = (await work.tool(
        await createLeasedRun(botsByName.Coding!, "user"),
        "work_pool_read",
        { itemId: "102" },
      )) as { itemId: string };
      expect(legacyRev.itemId).toBe("102");
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: "running" },
        data: { status: "completed", createdAt: currentClock },
      });
      // Seed the legacy dispatch directly with matching revision fingerprint.
      const legacyFingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            legacyItem.stage.name,
            `${legacyItem.stage.id}:${legacyItem.stage.updatedAt}`,
            legacyItem.content.title,
            legacyItem.content.body,
            legacyItem.content.repository.nameWithOwner,
            null,
            [],
          ]),
        )
        .digest("hex");
      await prisma.workPoolDispatch.create({
        data: {
          poolId,
          itemId: "102",
          revision: legacyFingerprint,
          stage: legacyItem.stage.name,
          stageVersion: `${legacyItem.stage.id}:${legacyItem.stage.updatedAt}`,
          botId: botsByName.Coding!.id,
          botName: "Coding",
          spaceId,
          userId,
          redispatches: 0,
          progressed: false,
          claimed: false,
          noticed: false,
          runId: legacyRun.id,
        },
      });
      // Advance 65m so hourly budget is fresh; tick() wakes original Coding with HOLDING_TRIGGER fact, keeping runId === legacyRun.id!
      currentClock = new Date(currentClock.getTime() + 65 * 60_000);
      expect(await work.tick()).toBe(1);
      const afterLegacyTick = (await runFor("102"))!;
      expect(afterLegacyTick.runId).toBe(legacyRun.id);
      expect(afterLegacyTick.redispatches).toBe(1);
      const staleWake = await prisma.run.findFirstOrThrow({
        where: { botId: botsByName.Coding!.id, trigger: HOLDING_TRIGGER },
        orderBy: { createdAt: "desc" },
        include: { task: true },
      });
      expect(staleWake.task.prompt).toContain("still has no recorded progress");
      await prisma.run.update({
        where: { id: staleWake.id },
        data: { status: "completed", createdAt: currentClock },
      });
      legacyItem.stage = { id: "stage-done", name: stages.acceptance, updatedAt: "v2" };

      // 5. An ambiguous 503 during a stage mutation never triggers another write.
      const flaky = makeItem("103", stages.development);
      items.push(flaky);
      const flakyRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(flakyRun, "work_pool_claim", { itemId: "103" })).toEqual({
        owner: "Coding",
      });
      const flakyHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 103 dev",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const flakyHoldingId = "item" in flakyHoldingRes ? flakyHoldingRes.item.id : "";
      expect(await work.linkHolding(flakyRun, "103", flakyHoldingId)).toBe(true);
      const beforeStageWrite = stageWrites;
      failStageWrite = true;
      expect(
        await work.tool(flakyRun, "work_pool_move", {
          itemId: "103",
          stage: stages.review,
          body: "Flaky handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({
        where: { id: flakyRun.id },
        data: { status: "completed", createdAt: currentClock },
      });
      // A later successful board read is insufficient to prove the mutation did not execute.
      currentClock = new Date(currentClock.getTime() + 30_000);
      expect(await work.tick()).toBe(0);
      expect(flaky.stage.name).toBe(stages.development);
      // An available transport does not authorize replay of an ambiguous mutation.
      failStageWrite = false;
      currentClock = new Date(currentClock.getTime() + 31_000);
      expect(await work.tick()).toBe(0);
      expect(flaky.stage.name).toBe(stages.development);
      expect(stageWrites - beforeStageWrite).toBe(1);
      flaky.stage = { id: "stage-done-103", name: stages.acceptance, updatedAt: "v9" };
      await work.tick();
      expect((await runFor("103"))?.pendingWrite).toBeNull();
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: flakyHoldingId } }),
      ).toMatchObject({ status: "done" });

      // A verified legacy owner clear is retained for inspection without a background stage write.
      const receiptItem = makeItem("104", stages.development);
      items.push(receiptItem);
      const receiptRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(receiptRun, "work_pool_claim", { itemId: "104" })).toEqual({
        owner: "Coding",
      });
      failStageWrite = true;
      expect(
        await work.tool(receiptRun, "work_pool_move", {
          itemId: "104",
          stage: stages.review,
          body: "Receipt recovery",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: receiptRun.id }, data: { status: "completed" } });
      const rd = (await runFor("104"))!;
      const savedPending = rd.pendingWrite as { key: string; ownerVersion: string | null };
      await prisma.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: "104" } },
        data: {
          pendingWrite: {
            step: "clear_owner",
            key: savedPending.key,
            target: stages.review,
            owner: "Coding",
            ownerVersion: savedPending.ownerVersion,
            runId: receiptRun.id,
            handoffSummary: "Receipt recovery",
            retryAttempts: 1,
            nextRetryAt: new Date(currentClock.getTime() - 1_000).toISOString(),
            receipt: {
              stage: rd.stage,
              stageVersion: rd.stageVersion,
              owner: null,
              ownerVersion: null,
            },
          },
        },
      });
      failStageWrite = false;
      expect(await work.tick()).toBe(0);
      expect(receiptItem.stage.name).toBe(stages.development);
      expect((await runFor("104"))?.pendingWrite).toMatchObject({
        step: "clear_owner",
        ready: { owner: null },
      });
      expect(await work.tick()).toBe(0);
      expect(JSON.stringify(await codingNotices())).toContain(
        "owner field was cleared and verified",
      );
      receiptItem.stage = { id: "stage-done-104", name: stages.acceptance, updatedAt: "v9" };

      // An owner change during verification is left intact.
      const conflictItem = makeItem("105", stages.development);
      items.push(conflictItem);
      const conflictRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(conflictRun, "work_pool_claim", { itemId: "105" })).toEqual({
        owner: "Coding",
      });
      const conflictHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 105 dev",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const conflictHoldingId = "item" in conflictHoldingRes ? conflictHoldingRes.item.id : "";
      expect(await work.linkHolding(conflictRun, "105", conflictHoldingId)).toBe(true);
      failStageWrite = true;
      expect(
        await work.tool(conflictRun, "work_pool_move", {
          itemId: "105",
          stage: stages.review,
          body: "Conflict handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: conflictRun.id }, data: { status: "completed" } });
      failStageWrite = false;
      conflictItem.owner = { text: "Human Reviewer" };
      sentNotifications.length = 0;
      currentClock = new Date(currentClock.getTime() + 61_000);
      expect(await work.tick()).toBe(0);
      expect(conflictItem.owner).toEqual({ text: "Human Reviewer" });
      expect((await runFor("105"))?.pendingWrite).toMatchObject({ verificationAttempts: 1 });
      await prisma.scratchpadItem.update({
        where: { id: conflictHoldingId },
        data: { status: "done" },
      });

      // A progressed holding missing nextWakeAt is recovered by holding-reconciler.
      const progItem = makeItem("106", stages.development);
      items.push(progItem);
      const progRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(progRun, "work_pool_claim", { itemId: "106" })).toEqual({
        owner: "Coding",
      });
      const progHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 106 progressed",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 10 },
        },
      );
      const progHoldingId = "item" in progHoldingRes ? progHoldingRes.item.id : "";
      expect(await work.linkHolding(progRun, "106", progHoldingId)).toBe(true);
      await prisma.run.update({
        where: { id: progRun.id },
        data: { status: "completed", completedAt: currentClock },
      });
      currentClock = new Date(currentClock.getTime() + 5 * 60_000);
      await prisma.scratchpadItem.updateMany({
        where: { spaceId, id: { not: progHoldingId }, status: "open" },
        data: { nextWakeAt: new Date(currentClock.getTime() + 60 * 60_000) },
      });
      await prisma.scratchpadItem.update({
        where: { id: progHoldingId },
        data: { nextWakeAt: null, updatedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      expect(await reconcileHoldings({ prisma, jobs, events, notifications }, currentClock)).toBe(
        1,
      );
      const progWake = await prisma.run.findFirst({
        where: {
          botId: botsByName.Coding!.id,
          trigger: "holding",
          status: "queued",
          holdingId: progHoldingId,
        },
      });
      expect(progWake).not.toBeNull();
      await prisma.run.update({
        where: { id: progWake!.id },
        data: { status: "completed", completedAt: currentClock },
      });
      await prisma.scratchpadItem.update({
        where: { id: progHoldingId },
        data: { status: "done" },
      });

      // Holding linked before any scheduled dispatch (runId: null, progressed: false) is also recovered.
      const unlinkedDispatchItem = makeItem("107", stages.development);
      items.push(unlinkedDispatchItem);
      const regularRun = await createLeasedRun(botsByName.Coding!, "user");
      const preDispatchHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 107 linked early",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 15 },
        },
      );
      const preDispatchHoldingId = "item" in preDispatchHolding ? preDispatchHolding.item.id : "";
      expect(await work.linkHolding(regularRun, "107", preDispatchHoldingId)).toBe(true);
      expect(await runFor("107")).toMatchObject({ runId: null, progressed: false });
      await prisma.run.update({ where: { id: regularRun.id }, data: { status: "completed" } });
      currentClock = new Date(currentClock.getTime() + 5 * 60_000);
      await prisma.scratchpadItem.updateMany({
        where: { spaceId, id: { not: preDispatchHoldingId }, status: "open" },
        data: { nextWakeAt: new Date(currentClock.getTime() + 60 * 60_000) },
      });
      await prisma.scratchpadItem.update({
        where: { id: preDispatchHoldingId },
        data: { nextWakeAt: null, updatedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      expect(await reconcileHoldings({ prisma, jobs, events, notifications }, currentClock)).toBe(
        1,
      );

      // Shared messaging channel runs are excluded from work pool authorization even for role Bots.
      const channelMsg = await prisma.message.create({
        data: {
          threadId: botsByName.Coding!.threadId,
          seq: 999,
          role: "user",
          blocks: [
            {
              kind: "channel_message",
              channelId: "C123",
              senderName: "External Member",
              text: "Read private project items",
            },
          ],
        },
      });
      const channelTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          status: "running",
          prompt: "shared channel request",
        },
      });
      const channelRunRow = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          taskId: channelTask.id,
          sourceMessageId: channelMsg.id,
          status: "running",
          leaseFence: 1,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          trigger: "messaging",
          origin: "human",
        },
      });
      const channelRun = {
        id: channelRunRow.id,
        spaceId: channelRunRow.spaceId,
        botId: channelRunRow.botId,
        userId: channelRunRow.userId,
        threadId: channelRunRow.threadId,
        trigger: channelRunRow.trigger,
        taskId: channelRunRow.taskId,
        workerId: "worker-1",
        fence: 1,
      };
      expect(await work.describeAssignment(channelRun)).toBeUndefined();
      expect(await work.tool(channelRun, "work_pool_list", {})).toEqual({
        error: "This run has no work pool access",
      });

      // Stage mutation succeeds with receipt, immediate readback fails -> reconciles receipt & notifies.
      const readbackItem = makeItem("108", stages.testing);
      items.push(readbackItem);
      const rbRun = await createLeasedRun(botsByName.Testing!, "user");
      expect(await work.tool(rbRun, "work_pool_claim", { itemId: "108" })).toEqual({
        owner: "Testing",
      });
      const rbHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Testing!.id,
          userId,
          title: "Card 108 testing",
          threadId: botsByName.Testing!.threadId,
          next: { afterMinutes: 15 },
        },
      );
      const rbHoldingId = "item" in rbHolding ? rbHolding.item.id : "";
      expect(await work.linkHolding(rbRun, "108", rbHoldingId)).toBe(true);
      sentNotifications.length = 0;
      failReadAfterStageWriteOnce = true;
      const stageWritesBeforeReadback = stageWrites;
      expect(
        await work.tool(rbRun, "work_pool_move", {
          itemId: "108",
          stage: stages.acceptance,
          body: "Verified ready for acceptance",
        }),
      ).toMatchObject({ status: "needs_verification" });
      expect((await runFor("108"))?.pendingWrite).toMatchObject({
        step: "stage",
        receipt: { stage: stages.acceptance },
      });
      await startWorkPool().tick();
      expect(stageWrites - stageWritesBeforeReadback).toBe(1);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: rbHoldingId } }),
      ).toMatchObject({ status: "done", closedOutcome: expect.stringContaining("handed_off:") });
      expect((await runFor("108"))?.pendingWrite).toBeNull();
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "ready",
          botId: botsByName.Testing!.id,
          body: readbackItem.content.url,
        }),
      );

      // T3 ends and wakes the role Bot (trigger: work_pool), the Bot asks Owner, the T3 binding
      // closes, and Owner answers to resume the run -> regular role-Bot work_pool_* access with
      // explicit itemId still succeeds.
      const t3ResumeItem = makeItem("109", stages.development);
      items.push(t3ResumeItem);
      const t3InitialRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(t3InitialRun, "work_pool_claim", { itemId: "109" })).toEqual({
        owner: "Coding",
      });
      await prisma.run.update({ where: { id: t3InitialRun.id }, data: { status: "completed" } });
      const t3Binding = await prisma.t3ThreadBinding.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          serverId: "t3-fixture-server",
          t3ThreadId: `t3-ask-resume-${spaceId.slice(0, 8)}`,
          workPoolRunId: t3InitialRun.id,
          watching: true,
        },
      });
      const t3AskTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          status: "queued",
          prompt: "T3 research finished",
        },
      });
      const t3WakeRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          taskId: t3AskTask.id,
          status: "waiting_input",
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
          clientNonce: t3WakeNonce(t3Binding.id, "terminal:research-1"),
          workPoolSourceRunId: t3InitialRun.id,
        },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: t3Binding.id },
        data: { watching: false, wakeKey: null, wakeRunId: null },
      });
      const resumedT3Wake = await lease(t3WakeRun.id);
      expect(await work.continuationRunId(resumedT3Wake, t3Binding.id)).toBeUndefined();
      const resumedDesc = await work.describeAssignment(resumedT3Wake, t3Binding.id);
      expect(resumedDesc).toMatchObject({
        moveTargets: expect.arrayContaining([stages.review]),
      });
      expect(resumedDesc?.runId).toBeUndefined();
      expect(await work.tool(resumedT3Wake, "work_pool_read", {}, t3Binding.id)).toMatchObject({
        error: expect.stringContaining("itemId"),
      });
      expect(await work.tool(resumedT3Wake, "work_pool_list", {}, t3Binding.id)).toMatchObject({
        stages: [stages.development],
        items: expect.arrayContaining([expect.objectContaining({ itemId: "109" })]),
      });
      expect(
        await work.tool(
          resumedT3Wake,
          "work_pool_move",
          {
            itemId: "109",
            stage: stages.review,
            body: "Resumed after owner answer, ready for review",
          },
          t3Binding.id,
        ),
      ).toEqual({
        stage: stages.review,
        owner: null,
      });
      expect(t3ResumeItem.stage.name).toBe(stages.review);
      expect(t3ResumeItem.owner).toBeNull();
      t3ResumeItem.stage = { ...t3ResumeItem.stage, name: stages.acceptance, updatedAt: "v9" };

      // Exhausted unclaimed fallback restarts cleanly when the item revision changes (body edited),
      // and board wakes respect configured HOLDING_MAX_WAKES_PER_BOT_HOUR.
      for (const prior of items) {
        if (prior.stage.name === stages.development || prior.owner?.text === "Coding") {
          prior.stage = { ...prior.stage, name: stages.acceptance, updatedAt: "v9" };
          prior.owner = null;
        }
      }
      await prisma.scratchpadItem.updateMany({
        where: { botId: botsByName.Coding!.id, kind: "held", status: "open" },
        data: { status: "done" },
      });
      await prisma.run.updateMany({
        where: { spaceId },
        data: {
          status: "completed",
          createdAt: new Date(currentClock.getTime() - 2 * 60 * 60_000),
        },
      });
      const revRestart = makeItem("112", stages.development, currentClock.toISOString());
      items.push(revRestart);
      // Advance 65m so hourly budget is clean and item is >30m unclaimed.
      currentClock = new Date(currentClock.getTime() + 65 * 60_000);
      expect(await work.tick()).toBe(1);
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: "queued" },
        data: { status: "completed", createdAt: currentClock },
      });
      currentClock = new Date(currentClock.getTime() + 31 * 60_000);
      expect(await work.tick()).toBe(1);
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: "queued" },
        data: { status: "completed", createdAt: currentClock },
      });
      expect((await runFor("112"))?.redispatches).toBe(2);
      // 3rd tick with unchanged revision exhausts and stops reminding.
      currentClock = new Date(currentClock.getTime() + 31 * 60_000);
      expect(await work.tick()).toBe(0);
      // Editing the item body changes its revision -> fallback cycle restarts with redispatches=1!
      revRestart.content.body = "Updated specification after exhaustion";
      currentClock = new Date(currentClock.getTime() + 65 * 60_000);
      expect(await work.tick()).toBe(1);
      expect((await runFor("112"))?.redispatches).toBe(1);
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: "queued" },
        data: { status: "completed", createdAt: currentClock },
      });
      // Configured HOLDING_MAX_WAKES_PER_BOT_HOUR=1 caps a second board wake within the same hour.
      vi.stubEnv("HOLDING_MAX_WAKES_PER_BOT_HOUR", "1");
      try {
        revRestart.content.body = "Another edit within the same hour";
        currentClock = new Date(currentClock.getTime() + 31 * 60_000);
        expect(await work.tick()).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
      // Overnight (23:30 Asia/Shanghai = 15:30 UTC), tick() skips fallback wake creation,
      // and resumes once active hours begin next morning (09:30 Asia/Shanghai = 01:30 UTC).
      const savedBeforeOvernightTick = currentClock;
      currentClock = new Date("2026-12-07T15:30:00.000Z");
      expect(await work.tick()).toBe(0);
      currentClock = new Date("2026-12-08T01:30:00.000Z");
      expect(await work.tick()).toBe(1);
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: "queued" },
        data: { status: "completed", createdAt: currentClock },
      });
      currentClock = savedBeforeOvernightTick;
      revRestart.stage = { ...revRestart.stage, name: stages.acceptance, updatedAt: "v9" };

      // 13. A legacy conflict journal is retired by the ordinary scan after an external move.
      // The board owner still wins; clearing it lets the new stage Bot be woken.
      const legacyMove = makeItem("113", stages.development);
      items.push(legacyMove);
      const oldRun = await createLeasedRun(botsByName.Coding!, "user");
      expect(await work.tool(oldRun, "work_pool_claim", { itemId: "113" })).toEqual({
        owner: "Coding",
      });
      await prisma.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: "113" } },
        data: {
          pendingWrite: {
            step: "comment",
            key: "old-pr-write",
            target: null,
            owner: "Coding",
            ownerVersion: null,
            runId: oldRun.id,
            pullRequest: 113,
            conflict: true,
          },
        },
      });
      // Reported separately so only the designated stage has unclaimed work.
      for (const candidate of items) {
        if (candidate !== legacyMove) {
          candidate.stage = { ...candidate.stage, name: stages.acceptance, updatedAt: "final" };
          candidate.owner = null;
        }
      }
      legacyMove.stage = { ...legacyMove.stage, name: stages.testing, updatedAt: "v2" };
      legacyMove.owner = { text: "Human Reviewer" };
      currentClock = new Date("2026-12-09T02:00:00.000Z");
      const restarted = startWorkPool();
      expect(await restarted.scanStages()).toBe(0);
      expect((await runFor("113"))?.pendingWrite).toBeNull();
      expect(legacyMove.owner?.text).toBe("Human Reviewer");
      legacyMove.owner = null;
      // Two workers race the same scan. Only one can publish the wake.
      expect((await Promise.all([restarted.scanStages(), work.scanStages()])).sort()).toEqual([
        0, 1,
      ]);
      const testingWake = await prisma.run.findFirstOrThrow({
        where: { botId: botsByName.Testing!.id, trigger: HOLDING_TRIGGER, status: "queued" },
        include: { task: true },
      });
      expect(testingWake.task.prompt).toContain("itemId: 113");
      const tester = await lease(testingWake.id);
      const [nextClaim, staleComment] = await Promise.all([
        restarted.tool(tester, "work_pool_claim", { itemId: "113" }),
        work.tool(oldRun, "work_pool_comment", { itemId: "113", body: "Old phase comment" }),
      ]);
      expect(nextClaim).toEqual({ owner: "Testing" });
      expect(staleComment).toMatchObject({ error: expect.stringContaining("assignment ended") });
      expect(legacyMove.content.comments.nodes).toHaveLength(0);
      expect(legacyMove.owner).toEqual({ text: "Testing" });
      // Even if it comes back to Coding, the Run whose old write was retired cannot act.
      legacyMove.stage = { ...legacyMove.stage, name: stages.development, updatedAt: "v3" };
      legacyMove.owner = null;
      expect(await work.tool(oldRun, "work_pool_claim", { itemId: "113" })).toMatchObject({
        error: expect.stringContaining("assignment ended when the item moved"),
      });
      expect(legacyMove.owner).toBeNull();
      await prisma.run.update({ where: { id: tester.id }, data: { status: "completed" } });
      legacyMove.stage = { ...legacyMove.stage, name: stages.acceptance, updatedAt: "final" };

      // 14. Both ambiguous PR outcomes are inspected using the original node ID and marker.
      const ambiguous = makeItem("114", stages.development);
      items.push(ambiguous);
      const ambiguousRun = await createLeasedRun(botsByName.Coding!, "user");
      const claimAmbiguous = () => work.tool(ambiguousRun, "work_pool_claim", { itemId: "114" });
      expect(await claimAmbiguous()).toEqual({ owner: "Coding" });
      const postAmbiguous = (body: string) =>
        work.tool(ambiguousRun, "work_pool_comment", {
          itemId: "114",
          pullRequest: 114,
          body,
        });
      failOriginalPullRequestReads = true;
      pullRequestWrite = "lost_after_commit";
      const beforeAmbiguous = pullRequestWrites;
      expect(await postAmbiguous("Landed with no response")).toMatchObject({
        status: "needs_verification",
      });
      expect((await runFor("114"))?.pendingWrite).toMatchObject({ pullRequestId: "pr-114" });
      // Edit the issue to link to another PR. The original marker can still be confirmed.
      ambiguous.content.body = "PR: https://github.com/fixture/repo/pull/999";
      failOriginalPullRequestReads = false;
      paginateOriginalPullRequest = true;
      await startWorkPool().tick();
      paginateOriginalPullRequest = false;
      expect((await runFor("114"))?.pendingWrite).toBeNull();
      expect(pullRequestComments.get("pr-114")).toHaveLength(1);
      expect(pullRequestWrites - beforeAmbiguous).toBe(1);
      ambiguous.content.body = "PR: https://github.com/fixture/repo/pull/114";
      pullRequestWrite = "lost";
      const readsBeforeAbsent = originalPullRequestReads;
      expect(await postAmbiguous("Lost without landing")).toMatchObject({
        status: "needs_verification",
      });
      expect(await postAmbiguous("Lost without landing")).toMatchObject({
        status: "needs_verification",
      });
      // Restart between each check. The journal and budget survive the worker.
      for (const minutes of [0, 1, 5, 15]) {
        currentClock = new Date(currentClock.getTime() + minutes * 60_000);
        await startWorkPool().tick();
      }
      expect((await runFor("114"))?.pendingWrite).toMatchObject({
        verificationAttempts: 3,
        verificationExhausted: true,
      });
      expect(originalPullRequestReads - readsBeforeAbsent).toBe(4);
      expect(pullRequestWrites - beforeAmbiguous).toBe(2);
      expect(JSON.stringify(await codingNotices())).toContain(
        "could not be confirmed after repeated checks",
      );

      // 15. A concurrent worker restart after an hour produces one correlated log and holding.
      currentClock = new Date(currentClock.getTime() + 41 * 60_000);
      await Promise.all([startWorkPool().tick(), startWorkPool().tick()]);
      const reminders = await prisma.scratchpadItem.findMany({
        where: {
          botId: botsByName.Coding!.id,
          title: "Work pool write needs verification: Card 114",
        },
      });
      expect(reminders).toHaveLength(1);
      expect(reminders[0]?.attentionAt).toEqual(currentClock);
      const blockedLogs = () =>
        sink.events.filter((event) => event.message === "Work pool write blocked for over an hour");
      expect(blockedLogs()).toEqual([
        expect.objectContaining({
          itemId: "114",
          "run.id": ambiguousRun.id,
          audience: "bot",
          writeKey: expect.any(String),
          blockedSince: expect.any(String),
        }),
      ]);

      // A stale recipient ID never redirects the notice to another Bot with the same name.
      const orphan = makeItem("115", stages.development);
      items.push(orphan);
      await prisma.workPoolDispatch.create({
        data: {
          poolId,
          itemId: "115",
          stage: stages.development,
          stageVersion: "stage-115:v1",
          revision: "legacy",
          botId: randomUUID(),
          botName: "Coding",
          spaceId,
          userId,
          pendingWrite: {
            step: "comment",
            key: "orphan-write",
            target: null,
            owner: null,
            ownerVersion: null,
            blockedSince: new Date(currentClock.getTime() - 61 * 60_000).toISOString(),
            verificationExhausted: true,
          },
        },
      });
      await startWorkPool().tick();
      await startWorkPool().tick();
      expect(blockedLogs()).toHaveLength(2);
      expect(blockedLogs()[1]).toMatchObject({
        itemId: "115",
        audience: "administrator",
        writeKey: "orphan-write",
      });
      expect(
        await prisma.scratchpadItem.count({
          where: { spaceId, title: "Work pool write needs verification: Card 115" },
        }),
      ).toBe(0);

      // A confirmed placement change between PR authorization and transport sends nothing.
      const raceItem = makeItem("116", stages.development);
      items.push(raceItem);
      const raceRun = await createLeasedRun(botsByName.Coding!, "user");
      await expect(work.tool(raceRun, "work_pool_claim", { itemId: "116" })).resolves.toEqual({
        owner: "Coding",
      });
      const beforeConcurrentMove = pullRequestWrites;
      moveDuringPullRequestLookup = true;
      pullRequestWrite = "ok";
      expect(
        await work.tool(raceRun, "work_pool_comment", {
          itemId: "116",
          pullRequest: 116,
          body: "Stop when the board moves",
        }),
      ).toMatchObject({
        error: expect.stringContaining("changed owner or stage"),
        status: "rejected",
      });
      expect(pullRequestWrites).toBe(beforeConcurrentMove);
      expect((await runFor("116"))?.pendingWrite).toBeNull();
      moveDuringPullRequestLookup = false;

      // A delayed stage receipt closes the separate blocked-write holding on confirmation.
      const delayedMove = makeItem("117", stages.testing);
      items.push(delayedMove);
      const movingRun = await createLeasedRun(botsByName.Testing!, "user");
      expect(await work.tool(movingRun, "work_pool_claim", { itemId: "117" })).toEqual({
        owner: "Testing",
      });
      const sourceStage = delayedMove.stage;
      failReadAfterStageWriteOnce = true;
      expect(
        await work.tool(movingRun, "work_pool_move", {
          itemId: "117",
          stage: stages.acceptance,
          body: "Delayed acceptance handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      const committedStage = delayedMove.stage;
      delayedMove.stage = sourceStage;
      currentClock = new Date(currentClock.getTime() + 61 * 60_000);
      await startWorkPool().tick();
      const reminder = await prisma.scratchpadItem.findFirstOrThrow({
        where: { botId: movingRun.botId, title: "Work pool write needs verification: Card 117" },
      });
      expect(reminder).toMatchObject({ status: "open", attentionAt: currentClock });

      delayedMove.stage = committedStage;
      await startWorkPool().tick();
      expect((await runFor("117"))?.pendingWrite).toBeNull();
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: reminder.id } }),
      ).toMatchObject({ status: "done", attentionAt: null });

      // Public GitHub Projects are rejected.
      publicProject = true;
      await expect(work.tick()).rejects.toThrow("requires a private GitHub Project");
      await expect(work.scanStages()).rejects.toThrow("requires a private GitHub Project");
    } finally {
      installLogger(previousLogger);
      await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
    }
  }, 60_000);

  it("always offers full work pool tools and all configured stages across ask_user resume, user follow-up, and bot_message turns with call-time validation", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const dataDir = await mkdtemp(join(tmpdir(), "work-pool-always-on-"));
    const config = parseWorkPoolConfig({
      organization: `fixture-always-${spaceId.slice(0, 8)}`,
      projectNumber: 11,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "fixture/repo": "/checkouts/fixture" },
      maxItemsPerBot: 2,
    });
    const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
    const allConfiguredStages = Object.values(config.stages);
    const expectedToolNames = [
      "work_pool_list",
      "work_pool_read",
      "work_pool_claim",
      "work_pool_comment",
      "work_pool_move",
    ];
    const now = new Date("2026-12-07T02:00:00.000Z");

    const boardItems = new Map<string, WorkPoolItem>([
      [
        "450",
        {
          id: "450",
          title: "Card 450",
          body: "Needs owner decision",
          repository: "fixture/repo",
          url: "https://github.com/fixture/repo/issues/450",
          stage: config.stages.product,
          stageVersion: "sv-450:1",
          owner: null,
          ownerVersion: null,
          reopenId: null,
          comments: [],
          revisionComments: [],
        },
      ],
      [
        "451",
        {
          id: "451",
          title: "Card 451",
          body: "Ready for product then coding",
          repository: "fixture/repo",
          url: "https://github.com/fixture/repo/issues/451",
          stage: config.stages.product,
          stageVersion: "sv-451:1",
          owner: null,
          ownerVersion: null,
          reopenId: null,
          comments: [],
          revisionComments: [],
        },
      ],
    ]);
    let seqCounter = 2;
    let simulateBoardOutage = false;
    const postedComments: string[] = [];
    const provider: WorkPoolProvider = {
      list: async () => {
        if (simulateBoardOutage) throw new Error("board offline");
        return [...boardItems.values()];
      },
      read: async (id) => {
        if (simulateBoardOutage) throw new Error("board offline");
        return boardItems.get(id) ?? null;
      },
      stages: async () => {
        if (simulateBoardOutage) throw new Error("board offline");
        return allConfiguredStages;
      },
      hasComment: async (_id, key) => postedComments.some((c) => c.includes(key)),
      comment: async (_id, input) => {
        postedComments.push(`${input.body}\n<!-- ${input.key} -->`);
      },
      setOwner: async (id, owner) => {
        const current = boardItems.get(id)!;
        seqCounter += 1;
        const updated: WorkPoolItem = {
          ...current,
          owner,
          ownerVersion: owner ? `ov-${id}:${seqCounter}` : null,
        };
        boardItems.set(id, updated);
        return updated;
      },
      setStage: async (id, stage) => {
        const current = boardItems.get(id)!;
        seqCounter += 1;
        const updated: WorkPoolItem = {
          ...current,
          stage,
          stageVersion: `sv-${id}:${seqCounter}`,
        };
        boardItems.set(id, updated);
        return updated;
      },
    };

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          name: "Owner",
          timezone: "Asia/Shanghai",
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Org", slug: organizationId, createdAt: now },
      });
      await prisma.member.create({
        data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: now },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Space", createdByUserId: userId },
      });
      await prisma.spaceMember.create({
        data: { id: randomUUID(), spaceId, organizationId, userId, createdAt: now },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          state: "running",
          scope: "team",
          scopeKey: `team:${spaceId}`,
          homeKey: `home:${spaceId}`,
          kind: "sandbox",
        },
      });
      const productBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Product",
          color: "blue",
          role: "product",
          computerId: computer.id,
        },
      });
      const productThread = await prisma.thread.create({
        data: { spaceId, userId, botId: productBot.id },
      });
      const codingBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Coding",
          color: "green",
          role: "coding",
          computerId: computer.id,
        },
      });
      const codingThread = await prisma.thread.create({
        data: { spaceId, userId, botId: codingBot.id },
      });

      const events = createThreadEvents(prisma);
      const jobs = {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
      const work = createWorkPool({ config, provider, prisma, jobs, events, now: () => now });

      const offeredByTurn: Array<{
        runId: string;
        tools: string[];
        moveTargets: string[];
      }> = [];
      let turnIndex = 0;

      const executor = createRunExecutor({
        prisma,
        events,
        jobs,
        workPool: work,
        dataDir,
        secrets: [],
        sandbox: new FakeSandboxProvider(),
        memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
        memoryProviders: { resolve: async () => null },
        home: new LocalAgentHomeStore(dataDir, prisma),
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        connector: {
          describe: () => ({
            id: "test-empty",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { discover: false, oauth: false, secretsBrokered: false },
          }),
          discoverTools: async () => [],
          async *execute() {},
        },
        notifications: {
          describe: () => ({
            id: "test-notify",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { push: true, email: false },
          }),
          send: async () => undefined,
        },
        runtime: {
          describe: () => new ScriptedAgentRuntime().describe(),
          abort: async () => undefined,
          async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
            turnIndex += 1;
            const wpTools = request.tools.map((t) => t.name).filter((name) => isWorkPoolTool(name));
            const moveTool = request.tools.find((t) => t.name === "work_pool_move");
            const moveTargets =
              (
                moveTool?.inputSchema as
                  | { properties?: { stage?: { enum?: string[] } } }
                  | undefined
              )?.properties?.stage?.enum ?? [];
            offeredByTurn.push({ runId: request.runId, tools: wpTools, moveTargets });

            if (turnIndex === 1) {
              // Turn 1: WORK_POOL_TRIGGER moves #450 to decision and asks owner.
              yield {
                type: "tool",
                name: "work_pool_claim",
                args: { itemId: "450" },
                executionId: "t1-claim",
              };
              yield {
                type: "tool",
                name: "work_pool_move",
                args: { itemId: "450", stage: config.stages.decision, body: "Waiting on decision" },
                executionId: "t1-move",
              };
              yield {
                type: "ask",
                text: "Option A or B?",
                actions: [{ id: "a", label: "A" }],
              };
              return;
            }
            if (turnIndex === 2) {
              // Turn 2: ask_user resume — still gets all 5 tools; calling work_pool_list works,
              // and Product (which placed #450 into decision) can move #450 out to development.
              yield {
                type: "tool",
                name: "work_pool_list",
                args: {},
                executionId: "t2-list",
              };
              yield {
                type: "tool",
                name: "work_pool_move",
                args: { itemId: "450", stage: config.stages.development, body: "Owner confirmed" },
                executionId: "t2-move-450",
              };
              yield { type: "done", text: "Resumed after owner answer" };
              return;
            }
            if (turnIndex === 3) {
              // Turn 3: user follow-up — claims #451, tries moving to its own current stage (fails
              // at call time with a readable error), then moves #451 to development.
              yield {
                type: "tool",
                name: "work_pool_claim",
                args: { itemId: "451" },
                executionId: "t3-claim",
              };
              yield {
                type: "tool",
                name: "work_pool_move",
                args: { itemId: "451", stage: config.stages.product, body: "Invalid same stage" },
                executionId: "t3-same-stage",
              };
              yield {
                type: "tool",
                name: "work_pool_move",
                args: { itemId: "451", stage: config.stages.development, body: "Spec ready" },
                executionId: "t3-move-dev",
              };
              yield { type: "done", text: "Moved 451 to development" };
              return;
            }
            // Turn 4: bot_message wake on Coding — claims & moves #451 to review.
            yield {
              type: "tool",
              name: "work_pool_claim",
              args: { itemId: "451" },
              executionId: "t4-claim",
            };
            yield {
              type: "tool",
              name: "work_pool_move",
              args: { itemId: "451", stage: config.stages.review, body: "Implemented #451" },
              executionId: "t4-move-review",
            };
            yield { type: "done", text: "Moved 451 to review" };
          },
        },
      });

      // 1. Turn 1: WORK_POOL_TRIGGER moves #450 to decision and pauses on ask_user.
      const task1 = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          status: "queued",
          prompt: "Work #450",
        },
      });
      const run1 = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          taskId: task1.id,
          status: "queued",
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
        },
      });
      await prisma.workPoolDispatch.create({
        data: {
          poolId,
          itemId: "450",
          revision: "rev-450",
          stage: config.stages.product,
          stageVersion: "sv-450:1",
          botId: productBot.id,
          botName: "Product",
          spaceId,
          userId,
          runId: run1.id,
        },
      });
      await executor.continueRun(run1.id, "worker-always");
      expect(boardItems.get("450")?.stage).toBe(config.stages.decision);
      expect(
        await prisma.run.findUnique({ where: { id: run1.id }, select: { status: true } }),
      ).toEqual({ status: "waiting_input" });

      // 2. Turn 2: Owner answers ask_user -> run1 resumes (even with #450 already in decision).
      await prisma.run.update({
        where: { id: run1.id },
        data: { status: "queued", wakeAt: new Date(Date.now() - 1_000) },
      });
      await executor.continueRun(run1.id, "worker-always");
      expect(offeredByTurn[1]).toEqual({
        runId: run1.id,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(boardItems.get("450")?.stage).toBe(config.stages.development);
      expect(boardItems.get("450")?.owner).toBeNull();

      // 3. Turn 3: User follow-up (trigger: "user").
      const msg3 = await prisma.message.create({
        data: {
          threadId: productThread.id,
          seq: 100,
          role: "user",
          authorUserId: userId,
          blocks: [{ kind: "text", text: "Please move #451 to development" }],
        },
      });
      const task3 = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          status: "queued",
          prompt: "Please move #451 to development",
        },
      });
      const run3 = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          taskId: task3.id,
          sourceMessageId: msg3.id,
          status: "queued",
          trigger: "user",
          origin: "human",
        },
      });
      await executor.continueRun(run3.id, "worker-always");
      expect(offeredByTurn[2]).toEqual({
        runId: run3.id,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(boardItems.get("451")?.stage).toBe(config.stages.development);

      // 4. Turn 4: Bot message trigger (trigger: "bot_message", teammate handoff wake).
      const msg4 = await prisma.message.create({
        data: {
          threadId: codingThread.id,
          seq: 100,
          role: "user",
          blocks: [{ kind: "text", text: "Product handed off #451 to development" }],
        },
      });
      const task4 = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: codingBot.id,
          threadId: codingThread.id,
          status: "queued",
          prompt: "Product handed off #451 to development",
        },
      });
      const run4 = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: codingBot.id,
          threadId: codingThread.id,
          taskId: task4.id,
          sourceMessageId: msg4.id,
          status: "queued",
          trigger: "bot_message",
          origin: "human",
        },
      });
      await executor.continueRun(run4.id, "worker-always");
      expect(offeredByTurn[3]).toEqual({
        runId: run4.id,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(boardItems.get("451")?.stage).toBe(config.stages.review);

      // 5. Even during a GitHub board outage, describeAssignment still exposes all tools & configured stages,
      //    and call-time validation explains stage mismatches clearly.
      simulateBoardOutage = true;
      const outageCheck = await work.describeAssignment({
        id: run3.id,
        spaceId,
        botId: productBot.id,
        userId,
        threadId: productThread.id,
        trigger: "user",
        workerId: "worker-always",
        fence: 1,
      });
      expect(outageCheck).toEqual({ moveTargets: allConfiguredStages });
      simulateBoardOutage = false;

      // Direct call-time check: readable stage mismatch error when Product tries moving #450
      // after it has already moved on to development.
      await prisma.run.update({
        where: { id: run3.id },
        data: {
          status: "running",
          leaseOwner: "worker-check",
          leaseFence: 9,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      const stageErr = await work.tool(
        {
          id: run3.id,
          spaceId,
          botId: productBot.id,
          userId,
          threadId: productThread.id,
          trigger: "user",
          workerId: "worker-check",
          fence: 9,
        },
        "work_pool_move",
        { itemId: "450", stage: config.stages.review, body: "Move out of development" },
      );
      expect(stageErr).toMatchObject({
        error: expect.stringContaining(config.stages.development),
      });
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("moves to decision, asks the owner, and lets only the placing Bot move the item out of decision or acceptance after resume, while keeping tools across follow_up and user turns", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const dataDir = await mkdtemp(join(tmpdir(), "work-pool-resume-move-"));
    const config = parseWorkPoolConfig({
      organization: `fixture-resume-${spaceId.slice(0, 8)}`,
      projectNumber: 12,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "example-org/example-repo": dataDir },
    });
    const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;
    const now = new Date();
    const allConfiguredStages = Object.values(config.stages);
    const expectedToolNames = [
      "work_pool_list",
      "work_pool_read",
      "work_pool_claim",
      "work_pool_comment",
      "work_pool_move",
    ];

    let stageSeq = 1;
    let ownerSeq = 1;
    let item500: WorkPoolItem = {
      id: "500",
      title: "Clarify scope before handoff",
      body: "Confirm option A or B before moving to development",
      repository: "example-org/example-repo",
      url: "https://github.com/example-org/example-repo/issues/500",
      stage: config.stages.product,
      stageVersion: `sv-500:${stageSeq}`,
      owner: null,
      ownerVersion: null,
      reopenId: null,
      comments: [],
      revisionComments: [],
    };
    const comments: string[] = [];
    const provider: WorkPoolProvider = {
      list: async () => [item500],
      read: async (id) => (id === "500" ? item500 : null),
      stages: async () => allConfiguredStages,
      hasComment: async (_id, key) => comments.some((body) => body.includes(key)),
      comment: async (_id, input) => {
        comments.push(`${input.body}\n<!-- ${input.key} -->`);
      },
      setOwner: async (_id, owner) => {
        ownerSeq += 1;
        item500 = {
          ...item500,
          owner,
          ownerVersion: owner ? `ov-500:${ownerSeq}` : null,
        };
        return item500;
      },
      setStage: async (_id, stage) => {
        stageSeq += 1;
        item500 = {
          ...item500,
          stage,
          stageVersion: `sv-500:${stageSeq}`,
        };
        return item500;
      },
    };

    try {
      await prisma.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          name: "Owner",
          timezone: "Asia/Shanghai",
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Org", slug: organizationId, createdAt: now },
      });
      await prisma.member.create({
        data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: now },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Space", createdByUserId: userId },
      });
      await prisma.spaceMember.create({
        data: { id: randomUUID(), spaceId, organizationId, userId, createdAt: now },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          state: "running",
          scope: "team",
          scopeKey: `team:${spaceId}`,
          homeKey: `home:${spaceId}`,
          kind: "sandbox",
        },
      });
      const productBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Product",
          color: "blue",
          role: "product",
          computerId: computer.id,
        },
      });
      const productThread = await prisma.thread.create({
        data: { spaceId, userId, botId: productBot.id },
      });
      const codingBot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Coding",
          color: "green",
          role: "coding",
          computerId: computer.id,
        },
      });
      const codingThread = await prisma.thread.create({
        data: { spaceId, userId, botId: codingBot.id },
      });
      const holding = await prisma.scratchpadItem.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          kind: "standing",
          title: "Product stage duty",
          status: "open",
          cadenceMinutes: 60,
        },
      });

      const events = createThreadEvents(prisma);
      const jobs = {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };
      const work = createWorkPool({ config, provider, prisma, jobs, events, now: () => now });
      const toolCalls: Array<{ step: number; name: string; result: unknown }> = [];
      const offeredByTurn: Array<{
        runId: string;
        tools: string[];
        moveTargets: string[];
      }> = [];
      let turnIndex = 0;

      const executor = createRunExecutor({
        prisma,
        events,
        jobs,
        workPool: work,
        dataDir,
        secrets: [],
        deploymentModelKey: "fixture-key",
        deploymentModelConfigured: true,
        sandbox: new FakeSandboxProvider(),
        memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
        memoryProviders: { resolve: async () => null },
        home: new LocalAgentHomeStore(dataDir, prisma),
        secretStore: new EncryptedSecretStore("fixture-encryption-key"),
        connector: {
          describe: () => ({
            id: "test-empty",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { discover: false, oauth: false, secretsBrokered: false },
          }),
          discoverTools: async () => [],
          async *execute() {},
        },
        notifications: {
          describe: () => ({
            id: "test-notify",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: { push: true, email: false },
          }),
          send: async () => undefined,
        },
        runtime: {
          describe: () => ({
            id: "pi-fixture",
            contractVersion: "1",
            adapterVersion: "0.1.0",
            capabilities: {
              streaming: true,
              compaction: false,
              tools: true,
              scripted: false,
            },
          }),
          abort: async () => undefined,
          async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
            turnIndex += 1;
            const wpTools = request.tools.map((t) => t.name).filter((name) => isWorkPoolTool(name));
            const moveTool = request.tools.find((t) => t.name === "work_pool_move");
            const moveTargets =
              (
                moveTool?.inputSchema as
                  | { properties?: { stage?: { enum?: string[] } } }
                  | undefined
              )?.properties?.stage?.enum ?? [];
            offeredByTurn.push({ runId: request.runId, tools: wpTools, moveTargets });
            const callTool = async (
              name: string,
              args: Record<string, unknown>,
              executionId: string,
            ) => {
              const result = await (
                request.executeTool as unknown as (
                  toolName: string,
                  toolArgs: Record<string, unknown>,
                  id: string,
                ) => Promise<unknown>
              )(name, args, executionId);
              toolCalls.push({ step: turnIndex, name, result });
              return result;
            };

            if (turnIndex === 1) {
              // Turn 1 (holding): claim #500, move it to decision first, then ask the owner.
              await callTool("work_pool_claim", { itemId: "500" }, "h1-claim");
              await callTool(
                "work_pool_move",
                {
                  itemId: "500",
                  stage: config.stages.decision,
                  body: "Need owner decision on Option A vs B.",
                },
                "h1-move-decision",
              );
              yield {
                type: "ask",
                text: "Proceed with Option A?",
                actions: [
                  { id: "a", label: "Option A" },
                  { id: "b", label: "Option B" },
                ],
                executionId: "h1-ask",
              };
              return;
            }
            if (turnIndex === 2) {
              // Turn 2 (holding resume after ask_user): list my_stage (still sees #500 in decision),
              // then move #500 out of decision to development directly (owner is null) and succeed.
              await callTool("work_pool_list", {}, "h2-list");
              await callTool(
                "work_pool_move",
                {
                  itemId: "500",
                  stage: config.stages.development,
                  body: "Owner confirmed Option A; ready for development.",
                },
                "h2-move",
              );
              yield { type: "text", text: "Moved #500 to development." };
              yield { type: "done" };
              return;
            }
            if (turnIndex === 3) {
              // Turn 3 (follow_up): still receives all work_pool_* tools and can query the board.
              await callTool("work_pool_list", { scope: "all" }, "f3-list");
              yield { type: "text", text: "Checked board on follow_up." };
              yield { type: "done" };
              return;
            }
            // Turn 4 (user): still receives all work_pool_* tools and can query the board.
            await callTool("work_pool_list", { scope: "all" }, "u4-list");
            yield { type: "text", text: "Checked board on user message." };
            yield { type: "done" };
          },
        },
      });

      // 1. Turn 1: holding run claims #500 and pauses on ask_user.
      const task1 = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          status: "queued",
          prompt: "Check product stage items",
        },
      });
      const run1 = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          taskId: task1.id,
          status: "queued",
          trigger: HOLDING_TRIGGER,
          origin: "human",
          holdingId: holding.id,
        },
      });
      await executor.continueRun(run1.id, "worker-resume");
      expect(item500.stage).toBe(config.stages.decision);
      expect(item500.owner).toBeNull();
      expect(
        await prisma.run.findUnique({
          where: { id: run1.id },
          select: { status: true, leaseFence: true },
        }),
      ).toEqual({ status: "waiting_input", leaseFence: 1 });

      // While #500 sits in decision, a different Bot (Coding) cannot move it out.
      const codingTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: codingBot.id,
          threadId: codingThread.id,
          status: "queued",
          prompt: "Check board",
        },
      });
      const codingRunRow = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: codingBot.id,
          threadId: codingThread.id,
          taskId: codingTask.id,
          status: "running",
          trigger: "user",
          origin: "human",
          leaseOwner: "worker-coding",
          leaseFence: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      const codingRun = {
        id: codingRunRow.id,
        spaceId,
        botId: codingBot.id,
        userId,
        threadId: codingThread.id,
        trigger: "user",
        workerId: "worker-coding",
        fence: 1,
      };
      expect(
        await work.tool(codingRun, "work_pool_move", {
          itemId: "500",
          stage: config.stages.development,
          body: "Should be rejected for non-placing Bot",
        }),
      ).toMatchObject({
        error: expect.stringContaining(config.stages.decision),
      });
      expect(item500.stage).toBe(config.stages.decision);

      // 2. Turn 2: Owner answers the ask card through answerRunInput, resuming run1 with fence 2;
      //    Product (which placed #500 into decision) still sees #500 in work_pool_list() and
      //    moves #500 directly from decision to development.
      const askMessage = await prisma.message.findFirstOrThrow({
        where: { threadId: productThread.id, runId: run1.id, role: "bot" },
        orderBy: { seq: "desc" },
      });
      await expect(
        events.answerRunInput({
          spaceId,
          threadId: productThread.id,
          runId: run1.id,
          messageId: askMessage.id,
          answeredByUserId: userId,
          answer: "a",
        }),
      ).resolves.toBe(true);
      await executor.continueRun(run1.id, "worker-resume");
      expect(offeredByTurn[1]).toEqual({
        runId: run1.id,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(
        toolCalls.find((call) => call.step === 2 && call.name === "work_pool_list")?.result,
      ).toMatchObject({
        items: [expect.objectContaining({ itemId: "500", stage: config.stages.decision })],
      });
      expect(item500.stage).toBe(config.stages.development);
      expect(item500.owner).toBeNull();
      expect(
        toolCalls.find((call) => call.step === 2 && call.name === "work_pool_move")?.result,
      ).toEqual({
        stage: config.stages.development,
        owner: null,
      });
      expect(
        await prisma.run.findUnique({
          where: { id: run1.id },
          select: { status: true, leaseFence: true },
        }),
      ).toEqual({ status: "completed", leaseFence: 2 });

      // Acceptance stage parity: Coding claims #500 in development and moves it to acceptance;
      // only Coding (not Product) can move it out of acceptance to done.
      expect(await work.tool(codingRun, "work_pool_claim", { itemId: "500" })).toEqual({
        owner: "Coding",
      });
      expect(
        await work.tool(codingRun, "work_pool_move", {
          itemId: "500",
          stage: config.stages.acceptance,
          body: "Ready for acceptance",
        }),
      ).toEqual({ stage: config.stages.acceptance, owner: null });
      const productCheckTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          status: "queued",
          prompt: "Check acceptance guardrail",
        },
      });
      const productCheckRow = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: productBot.id,
          threadId: productThread.id,
          taskId: productCheckTask.id,
          status: "running",
          trigger: "user",
          origin: "human",
          leaseOwner: "worker-check",
          leaseFence: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      expect(
        await work.tool(
          {
            id: productCheckRow.id,
            spaceId,
            botId: productBot.id,
            userId,
            threadId: productThread.id,
            trigger: "user",
            workerId: "worker-check",
            fence: 1,
          },
          "work_pool_move",
          { itemId: "500", stage: config.stages.done, body: "Product did not place in acceptance" },
        ),
      ).toMatchObject({
        error: expect.stringContaining(config.stages.acceptance),
      });
      expect(
        await work.tool(codingRun, "work_pool_move", {
          itemId: "500",
          stage: config.stages.done,
          body: "Owner accepted; closing item.",
        }),
      ).toEqual({ stage: config.stages.done, owner: null });
      await prisma.run.updateMany({
        where: { id: { in: [codingRunRow.id, productCheckRow.id] } },
        data: { status: "completed", completedAt: new Date() },
      });

      // 3. Turn 3: follow_up created via sendUserMessage keeps all board tools and succeeds.
      const followUp = await events.sendUserMessage({
        spaceId,
        threadId: productThread.id,
        botId: productBot.id,
        userId,
        trigger: "follow_up",
        prompt: "Check board status after moving #500",
        blocks: [{ kind: "text", text: "Check board status after moving #500" }],
      });
      expect(followUp.runId).toBeTruthy();
      await executor.continueRun(followUp.runId!, "worker-resume");
      expect(offeredByTurn[2]).toEqual({
        runId: followUp.runId!,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(
        toolCalls.find((call) => call.step === 3 && call.name === "work_pool_list")?.result,
      ).toMatchObject({
        stages: [config.stages.product],
        items: [expect.objectContaining({ itemId: "500", stage: config.stages.done })],
      });

      // 4. Turn 4: user message created via sendUserMessage keeps all board tools and succeeds.
      const userMessage = await events.sendUserMessage({
        spaceId,
        threadId: productThread.id,
        botId: productBot.id,
        userId,
        trigger: "user",
        prompt: "List all items on the board",
        blocks: [{ kind: "text", text: "List all items on the board" }],
      });
      expect(userMessage.runId).toBeTruthy();
      await executor.continueRun(userMessage.runId!, "worker-resume");
      expect(offeredByTurn[3]).toEqual({
        runId: userMessage.runId!,
        tools: expectedToolNames,
        moveTargets: allConfiguredStages,
      });
      expect(
        toolCalls.find((call) => call.step === 4 && call.name === "work_pool_list")?.result,
      ).toMatchObject({
        stages: [config.stages.product],
        items: [expect.objectContaining({ itemId: "500", stage: config.stages.done })],
      });
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

it("offers work pool tools to configured role Bots across triggers", () => {
  const options = {
    graphicalToolsAllowed: false,
    groupId: null,
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };
  const names = (trigger: string, enabled: boolean) =>
    selectBuiltinToolsForRun({
      ...options,
      trigger,
      workPoolEnabled: enabled,
      workPoolMoveTargets: ["Review fixture"],
    })
      .map(({ name }) => name)
      .filter(isWorkPoolTool);
  const expectedTools = [
    "work_pool_list",
    "work_pool_read",
    "work_pool_claim",
    "work_pool_comment",
    "work_pool_move",
  ];
  expect(names("user", false)).toEqual([]);
  expect(names(WORK_POOL_TRIGGER, false)).toEqual([]);
  expect(names("user", true)).toEqual(expectedTools);
  expect(names("follow_up", true)).toEqual(expectedTools);
  expect(names(HOLDING_TRIGGER, true)).toEqual(expectedTools);
  expect(names("cloud_agent", true)).toEqual(expectedTools);
  expect(names("bot_message", true)).toEqual(expectedTools);
  expect(names(WORK_POOL_TRIGGER, true)).toEqual(expectedTools);
  expect(
    selectBuiltinToolsForRun({
      ...options,
      messagingChannelRun: true,
      trigger: "messaging",
      workPoolEnabled: true,
      workPoolMoveTargets: ["Review fixture"],
    })
      .map(({ name }) => name)
      .filter(isWorkPoolTool),
  ).toEqual([]);
  const { listed } = partitionRuntimeTools(
    selectBuiltinToolsForRun({
      ...options,
      trigger: HOLDING_TRIGGER,
      workPoolEnabled: true,
      workPoolMoveTargets: ["Review fixture"],
    }),
  );
  expect(listed.map(({ name }) => name)).toContain("work_pool_list");
  expect(listed.map(({ name }) => name)).toContain("work_pool_comment");
  expect(listed.map(({ name }) => name)).toContain("work_pool_move");
});
