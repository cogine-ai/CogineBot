import { randomUUID } from "node:crypto";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubWorkPool } from "./github-work-pool.js";
import { createWorkPoolTools } from "./work-pool.js";
import { reconcileWorkPoolAssignments } from "./work-pool-assignment-wakes.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { parseWorkPoolOwners } from "./work-pool-parallel.js";
import type { WorkPoolAssignmentCard, WorkPoolBoardItemState } from "./work-pool-provider.js";

const databaseUrl = process.env.DATABASE_URL;

describe("parallel work pool config and owner parsing", () => {
  it("keeps stages.parallelVerify optional with no default and rejects identical review/testing bots", () => {
    const legacy = parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "space-1",
    });
    expect(legacy.stages.parallelVerify).toBeUndefined();
    expect(legacy.parallelVerifyMaxRounds).toBe(3);

    expect(() =>
      parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId: "space-1",
        parallelVerifyRoles: { review: "SameBot", testing: "SameBot" },
      }),
    ).toThrow(/must be different/i);
  });

  it("parses exact bot names first and splits multi-owner fields on commas/ideographic punctuation/newlines", () => {
    const known = new Set(["Review", "Testing", "Ops, Lead"]);
    expect(parseWorkPoolOwners("Ops, Lead", known)).toEqual(["Ops, Lead"]);
    expect(parseWorkPoolOwners("Review, Testing", known)).toEqual(["Review", "Testing"]);
    expect(parseWorkPoolOwners("Review、Testing\nReview", known)).toEqual(["Review", "Testing"]);
  });

  it("reads authenticated linked PR head SHA via GitHubWorkPool.readLinkedPullRequest", async () => {
    const config = parseWorkPoolConfig({
      organization: "fixture",
      projectNumber: 1,
      spaceId: "space-1",
    });
    const project = {
      id: "proj-1",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(config.stages)
          .filter((s): s is string => Boolean(s))
          .map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { query } = JSON.parse(String(init?.body));
      const op = query.match(/(?:query|mutation) (\w+)/)?.[1];
      if (op === "WorkPoolProject") {
        return Response.json({ data: { organization: { projectV2: project } } });
      }
      if (op === "WorkPoolItem") {
        return Response.json({
          data: {
            node: {
              id: "card-1",
              isArchived: false,
              project,
              stage: { id: "s1", name: config.stages.review, updatedAt: "t1" },
              owner: { id: "o1", text: "Review, Testing", updatedAt: "t1" },
              content: {
                __typename: "Issue",
                id: "issue-1",
                title: "Implement parallel verification",
                body: "See PR https://github.com/fixture/repo/pull/42",
                closed: false,
                url: "https://github.com/fixture/repo/issues/1",
                repository: { nameWithOwner: "fixture/repo" },
                comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
              },
            },
          },
        });
      }
      if (op === "WorkPoolPullRequestHead") {
        return Response.json({
          data: {
            repository: {
              nameWithOwner: "fixture/repo",
              pullRequest: {
                id: "PR_42",
                number: 42,
                url: "https://github.com/fixture/repo/pull/42",
                state: "OPEN",
                isDraft: false,
                headRefOid: "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4",
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected GraphQL op: ${op}`);
    });

    const board = new GitHubWorkPool(config, "fixture-token", fetcher);
    const pr = await board.readLinkedPullRequest("card-1", undefined, AbortSignal.timeout(5_000));
    expect(pr).toEqual({
      id: "PR_42",
      number: 42,
      url: "https://github.com/fixture/repo/pull/42",
      repository: "fixture/repo",
      state: "OPEN",
      isDraft: false,
      headSha: "a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4",
      statusCheckState: "SUCCESS",
    });
  });
});

describe.skipIf(process.env.VERIFY_DATABASE !== "1" || !databaseUrl)(
  "parallel verification wakes & work_pool_submit_verdict (Postgres)",
  () => {
    let db: ReturnType<typeof createDb>;
    let organizationId: string;
    let spaceId: string;
    let userId: string;
    let codingBot: { id: string; threadId: string };
    let reviewBot: { id: string; threadId: string };
    let testingBot: { id: string; threadId: string };
    let config: ReturnType<typeof parseWorkPoolConfig>;
    let assignments: WorkPoolAssignmentCard[];
    let itemStates: WorkPoolBoardItemState[];
    const jobs = { enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };

    beforeEach(async () => {
      jobs.enqueue.mockClear();
      jobs.cancel.mockClear();
      assignments = [];
      itemStates = [];
      db = createDb(databaseUrl!);
      organizationId = randomUUID();
      spaceId = randomUUID();
      userId = randomUUID();
      config = parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
        stages: { parallelVerify: "待审查和测试" },
        parallelVerifyRoles: { review: "Review", testing: "Testing" },
        bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
        assignmentWakesEnabled: true,
      });

      await runAsSystem("seed parallel verification fixture", async () => {
        const { prisma } = db;
        await prisma.user.create({
          data: { id: userId, name: "Owner", email: `${userId}@example.test` },
        });
        await prisma.organization.create({
          data: { id: organizationId, name: "Org", slug: organizationId, createdAt: new Date() },
        });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Space" } });
        await prisma.spaceMember.create({
          data: { id: randomUUID(), organizationId, spaceId, userId, createdAt: new Date() },
        });
        const mkBot = async (name: string) => {
          const b = await prisma.bot.create({
            data: {
              spaceId,
              userId,
              name,
              color: "slate",
              thread: { create: { spaceId, userId } },
            },
            include: { thread: { select: { id: true } } },
          });
          return { id: b.id, threadId: b.thread!.id };
        };
        codingBot = await mkBot("Coding");
        reviewBot = await mkBot("Review");
        testingBot = await mkBot("Testing");
      });
    });

    afterEach(async () => {
      try {
        await runAsSystem("clean parallel verification fixture", async () => {
          await db.prisma.organization.deleteMany({ where: { id: organizationId } });
          await db.prisma.user.deleteMany({ where: { id: userId } });
        });
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    });

    it("wakes Review and Testing in parallel via parallelVerify stage or multi-owner field without double-waking on owner expansion", async () => {
      const scan = () =>
        reconcileWorkPoolAssignments(
          {
            config,
            prisma: db.prisma,
            jobs,
            provider: {
              listAssignments: async () => ({ projectId: "proj-1", assignments, itemStates }),
            },
          },
          new AbortController().signal,
        );

      // 1. Card in parallelVerify with blank owner wakes BOTH Review and Testing!
      assignments = [
        {
          itemId: "card-stage",
          owner: "",
          url: "https://github.com/fixture/repo/issues/10",
          stage: "待审查和测试",
          stageVersion: "stage:pv1",
        },
      ];
      await scan();
      const stageRuns = await runAsSystem("read stage wakes", () =>
        db.prisma.run.findMany({ where: { spaceId, workPoolItemId: "card-stage" } }),
      );
      expect(stageRuns.map((r) => r.botId).sort()).toEqual([reviewBot.id, testingBot.id].sort());

      // 2. Multi-owner expansion guard: first single-owner "Review" on stage:s1, then expand to "Review, Testing" on SAME stage:s1.
      assignments = [
        {
          itemId: "card-expand",
          owner: "Review",
          url: "https://github.com/fixture/repo/issues/11",
          stage: config.stages.review,
          stageVersion: "stage:s1",
          ownerVersion: "owner:o1",
        },
      ];
      await scan();
      assignments = [
        {
          itemId: "card-expand",
          owner: "Review, Testing",
          url: "https://github.com/fixture/repo/issues/11",
          stage: config.stages.review,
          stageVersion: "stage:s1",
          ownerVersion: "owner:o2",
        },
      ];
      await scan();

      const expandRuns = await runAsSystem("read expand wakes", () =>
        db.prisma.run.findMany({ where: { spaceId, workPoolItemId: "card-expand" } }),
      );
      // Review woken ONCE, Testing woken ONCE (expansion did NOT double-wake Review!).
      expect(expandRuns.map((r) => r.botId).sort()).toEqual([reviewBot.id, testingBot.id].sort());

      // 3. Round 2 re-entry on review stage with unchanged multi-owner "Review, Testing" wakes BOTH verifiers again!
      assignments = [
        {
          itemId: "card-expand",
          owner: "Review, Testing",
          url: "https://github.com/fixture/repo/issues/11",
          stage: config.stages.review,
          stageVersion: "stage:s2",
          ownerVersion: "owner:o2",
        },
      ];
      await scan();
      const round2Runs = await runAsSystem("read round 2 multi-owner wakes", () =>
        db.prisma.run.findMany({ where: { spaceId, workPoolItemId: "card-expand" } }),
      );
      expect(round2Runs.filter((r) => r.botId === reviewBot.id)).toHaveLength(2);
      expect(round2Runs.filter((r) => r.botId === testingBot.id)).toHaveLength(2);
    });

    it("derives verifier role server-side, blocks unauthorized bots and draft pass verdicts, and records both roles on the same PR headSha", async () => {
      const poolId = "fixture/1";
      const seedRun = async (bot: { id: string; threadId: string }) =>
        runAsSystem("seed active verdict run", async () => {
          const task = await db.prisma.task.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: bot.threadId,
              status: "running",
              prompt: "Verify card",
            },
          });
          const saved = await db.prisma.run.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: bot.threadId,
              taskId: task.id,
              status: "running",
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              origin: "human",
              workPoolPoolId: poolId,
              workPoolItemId: "card-pr-1",
              leaseOwner: "worker-1",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          return {
            id: saved.id,
            spaceId,
            botId: bot.id,
            userId,
            threadId: bot.threadId,
            trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
            workerId: "worker-1",
            fence: 1,
          };
        });

      await runAsSystem("seed mirrored lastDevelopmentOwner", () =>
        db.prisma.workPoolItemState.create({
          data: {
            spaceId,
            poolId,
            itemId: "card-pr-1",
            stage: "待审查和测试",
            lastDevelopmentOwner: "Coding",
            isTerminal: false,
          },
        }),
      );

      const liveHeadSha = "deadbeef12345678deadbeef12345678deadbeef";
      const staleHeadSha = "0000000011111111000000001111111100000000";
      let isDraft = true;
      const provider = {
        list: vi.fn(async () => []),
        stages: vi.fn(async () => []),
        read: vi.fn(async () => ({
          id: "card-pr-1",
          title: "Parallel test card",
          body: "PR https://github.com/fixture/repo/pull/99",
          repository: "fixture/repo",
          url: "https://github.com/fixture/repo/issues/99",
          stage: "待审查和测试",
          stageVersion: "stage:pv1",
          owner: "Review, Testing",
          ownerVersion: "owner:o1",
          reopenId: null,
          comments: [],
          revisionComments: [],
        })),
        readLinkedPullRequest: vi.fn(async () => ({
          id: "PR_99",
          number: 99,
          url: "https://github.com/fixture/repo/pull/99",
          repository: "fixture/repo",
          state: "OPEN" as const,
          isDraft,
          headSha: liveHeadSha,
          statusCheckState: "SUCCESS",
        })),
        commentSubject: vi.fn(),
        hasComment: vi.fn(),
        verifyComment: vi.fn(),
        comment: vi.fn(),
        setStage: vi.fn(),
        setOwner: vi.fn(),
      };

      const tools = createWorkPoolTools({
        config,
        provider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });

      const codingRun = await seedRun(codingBot);
      const reviewRun = await seedRun(reviewBot);
      const testingRun = await seedRun(testingBot);

      // 0. work_pool_read exposes authenticated linkedPullRequest.headSha on active verification stages.
      expect(await tools.tool(reviewRun, "work_pool_read", {})).toMatchObject({
        itemId: "card-pr-1",
        linkedPullRequest: {
          number: 99,
          url: "https://github.com/fixture/repo/pull/99",
          state: "OPEN",
          isDraft: true,
          headSha: liveHeadSha,
          statusCheckState: "SUCCESS",
        },
      });

      // 1. Coding Bot is NOT a review/testing verifier -> server rejects!
      expect(
        await tools.tool(codingRun, "work_pool_submit_verdict", {
          headSha: liveHeadSha,
          verdict: "pass",
          summary: "Trying to self-approve",
        }),
      ).toMatchObject({ error: expect.stringMatching(/not configured as a review or testing/i) });

      // 2. Review Bot cannot submit "pass" on a draft PR!
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: liveHeadSha,
          verdict: "pass",
          summary: "Looks good",
        }),
      ).toMatchObject({ error: expect.stringMatching(/draft/i) });

      // 2a. Short 7-char prefix SHA is rejected (must provide full 40-char SHA-1 or 64-char SHA-256).
      isDraft = false;
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: liveHeadSha.slice(0, 7),
          verdict: "pass",
          summary: "Prefix SHA must be rejected",
        }),
      ).toMatchObject({ error: expect.stringMatching(/full git commit SHA/i) });

      // 2b. Mismatched full headSha is rejected (prevents attributing old review to new commit).
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: staleHeadSha,
          verdict: "pass",
          summary: "Inspected stale commit",
        }),
      ).toMatchObject({ status: "head_changed", currentHeadSha: liveHeadSha });

      // 3. PR marked ready -> Review submits pass, then Testing submits pass on same headSha!
      const reviewRes = await tools.tool(reviewRun, "work_pool_submit_verdict", {
        headSha: liveHeadSha,
        verdict: "pass",
        summary: "Code review passed with clean token handling",
        findings: [
          {
            key: "src/app.ts:auth-check",
            severity: "P2",
            status: "resolved",
            title: "Verified auth guard",
          },
        ],
      });
      expect(reviewRes).toMatchObject({
        recorded: true,
        roundNumber: 1,
        role: "review",
        verdict: "pass",
        headSha: liveHeadSha,
        peerStatus: "pending",
        bothSubmittedOnHead: false,
      });

      const testingRes = await tools.tool(testingRun, "work_pool_submit_verdict", {
        headSha: liveHeadSha,
        verdict: "pass",
        summary: "All isolated E2E tests passed",
      });
      expect(testingRes).toMatchObject({
        recorded: true,
        roundNumber: 1,
        role: "testing",
        verdict: "pass",
        headSha: liveHeadSha,
        peerStatus: { role: "review", verdict: "pass", botName: "Review" },
        bothSubmittedOnHead: true,
      });

      const rounds = await runAsSystem("read verification rounds", () =>
        db.prisma.workPoolVerificationRound.findMany({
          where: { spaceId, poolId, itemId: "card-pr-1" },
          include: { verdicts: true },
        }),
      );
      expect(rounds).toHaveLength(1);
      expect(rounds[0]?.lastDevelopmentOwner).toBe("Coding");
      expect(rounds[0]?.verdicts).toHaveLength(2);
    });

    it("fails closed on duplicate verifier Bot names, non-verification stages, in-flight transitions, and wakes Round 2 on parallelVerify re-entry with unchanged owner", async () => {
      const poolId = "fixture/1";
      const seedRun = async (bot: { id: string; threadId: string }, itemId: string) =>
        runAsSystem("seed active verdict run", async () => {
          const task = await db.prisma.task.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: bot.threadId,
              status: "running",
              prompt: "Verify card",
            },
          });
          const saved = await db.prisma.run.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId: bot.threadId,
              taskId: task.id,
              status: "running",
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              origin: "human",
              workPoolPoolId: poolId,
              workPoolItemId: itemId,
              leaseOwner: "worker-1",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          return {
            id: saved.id,
            spaceId,
            botId: bot.id,
            userId,
            threadId: bot.threadId,
            trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
            workerId: "worker-1",
            fence: 1,
          };
        });

      // 1. Re-entering parallelVerify on a new stageVersion with unchanged ownerVersion wakes both verifiers (and NOT leftover Coding).
      const jobs = { enqueue: vi.fn(async () => undefined) };
      let currentStageVersion = "stage:pv-r1";
      const providerForWakes = {
        listAssignments: vi.fn(async () => ({
          projectId: "proj-pv",
          assignments: [
            {
              itemId: "card-reentry",
              owner: "Coding",
              ownerVersion: "owner:unchanged",
              stage: "待审查和测试",
              stageVersion: currentStageVersion,
              url: "https://github.com/fixture/repo/issues/200",
            },
          ],
          itemStates: [],
        })),
      };
      await reconcileWorkPoolAssignments(
        { config, provider: providerForWakes, prisma: db.prisma, jobs },
        new AbortController().signal,
      );
      currentStageVersion = "stage:pv-r2";
      await reconcileWorkPoolAssignments(
        { config, provider: providerForWakes, prisma: db.prisma, jobs },
        new AbortController().signal,
      );
      const reentryRuns = await runAsSystem("read reentry runs", () =>
        db.prisma.run.findMany({
          where: { spaceId, workPoolItemId: "card-reentry" },
          select: { botId: true },
        }),
      );
      expect(reentryRuns.filter((r) => r.botId === codingBot.id)).toHaveLength(0);
      expect(reentryRuns.filter((r) => r.botId === reviewBot.id)).toHaveLength(2);
      expect(reentryRuns.filter((r) => r.botId === testingBot.id)).toHaveLength(2);

      // 2. Non-verification stage ("完成") rejected by work_pool_submit_verdict.
      const guardHeadSha = "cafebabe12345678cafebabe12345678cafebabe";
      let itemStage = "完成";
      const toolsProvider = {
        list: vi.fn(async () => []),
        stages: vi.fn(async () => []),
        read: vi.fn(async () => ({
          id: "card-guard",
          title: "Guard test",
          body: "PR https://github.com/fixture/repo/pull/100",
          repository: "fixture/repo",
          url: "https://github.com/fixture/repo/issues/100",
          stage: itemStage,
          stageVersion: "stage:s1",
          owner: "Review, Testing",
          ownerVersion: "owner:o1",
          reopenId: null,
          comments: [],
          revisionComments: [],
        })),
        readLinkedPullRequest: vi.fn(async () => ({
          id: "PR_100",
          number: 100,
          url: "https://github.com/fixture/repo/pull/100",
          repository: "fixture/repo",
          state: "OPEN" as const,
          isDraft: false,
          headSha: guardHeadSha,
          statusCheckState: "SUCCESS",
        })),
        commentSubject: vi.fn(),
        hasComment: vi.fn(),
        verifyComment: vi.fn(),
        comment: vi.fn(),
        setStage: vi.fn(),
        setOwner: vi.fn(),
      };
      const tools = createWorkPoolTools({
        config,
        provider: toolsProvider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });
      const reviewRun = await seedRun(reviewBot, "card-guard");
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: guardHeadSha,
          verdict: "pass",
          summary: "Should be blocked on done stage",
        }),
      ).toMatchObject({ error: expect.stringMatching(/not an active verification stage/i) });

      // 3. In-flight transition ("pending") blocks concurrent verdict; aborted_external_change opens roundNumber + 1.
      itemStage = "待审查和测试";
      const existingRound = await runAsSystem("seed pending round", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId: "card-guard",
            roundNumber: 1,
            headSha: "11111111aaaa11111111aaaa11111111aaaa1111",
            transitionStatus: "pending",
          },
        }),
      );
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: guardHeadSha,
          verdict: "pass",
          summary: "Blocked while pending",
        }),
      ).toMatchObject({ status: "retryable" });

      await runAsSystem("mark round aborted_external_change", () =>
        db.prisma.workPoolVerificationRound.update({
          where: { id: existingRound.id },
          data: { transitionStatus: "aborted_external_change" },
        }),
      );
      expect(
        await tools.tool(reviewRun, "work_pool_submit_verdict", {
          headSha: guardHeadSha,
          verdict: "pass",
          summary: "Fresh round after abort",
        }),
      ).toMatchObject({ recorded: true, roundNumber: 2, role: "review" });

      // 4. Duplicate active Bot with same verifier name fails closed (P0 role spoofing guard).
      const spoofBot = await runAsSystem("create duplicate Review bot", () =>
        db.prisma.bot.create({
          data: {
            spaceId,
            userId,
            name: "Review",
            color: "#ef4444",
          },
        }),
      );
      try {
        expect(
          await tools.tool(reviewRun, "work_pool_submit_verdict", {
            headSha: guardHeadSha,
            verdict: "pass",
            summary: "Should fail closed when duplicate bot name exists",
          }),
        ).toMatchObject({ error: expect.stringMatching(/ambiguous/i) });
      } finally {
        await runAsSystem("archive spoof bot", () =>
          db.prisma.bot.update({
            where: { id: spoofBot.id },
            data: { archivedAt: new Date() },
          }),
        );
      }

      // 5. Lower-privileged Space member cannot hijack a vacant verifier role name,
      //    and parallelVerifyRoleBotIds binds authority strictly to immutable Bot IDs.
      const memberUserId = randomUUID();
      const memberBot = await runAsSystem(
        "archive legitimate Review bot and seed lower-privileged member Review bot",
        async () => {
          await db.prisma.bot.update({
            where: { id: reviewBot.id },
            data: { archivedAt: new Date() },
          });
          await db.prisma.user.create({
            data: { id: memberUserId, name: "Member", email: `${memberUserId}@example.test` },
          });
          await db.prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: memberUserId,
              role: "member",
              createdAt: new Date(),
            },
          });
          await db.prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              organizationId,
              spaceId,
              userId: memberUserId,
              role: "member",
              createdAt: new Date(),
            },
          });
          const b = await db.prisma.bot.create({
            data: {
              spaceId,
              userId: memberUserId,
              name: "Review",
              color: "#f59e0b",
              thread: { create: { spaceId, userId: memberUserId } },
            },
            include: { thread: { select: { id: true } } },
          });
          return { id: b.id, threadId: b.thread!.id };
        },
      );
      try {
        const memberTaskAndRun = await runAsSystem("seed member review run", async () => {
          const task = await db.prisma.task.create({
            data: {
              spaceId,
              userId: memberUserId,
              botId: memberBot.id,
              threadId: memberBot.threadId,
              status: "running",
              prompt: "Hijack verify",
            },
          });
          const saved = await db.prisma.run.create({
            data: {
              spaceId,
              userId: memberUserId,
              botId: memberBot.id,
              threadId: memberBot.threadId,
              taskId: task.id,
              status: "running",
              trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
              origin: "human",
              workPoolPoolId: poolId,
              workPoolItemId: "card-guard",
              leaseOwner: "worker-1",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          return {
            id: saved.id,
            spaceId,
            botId: memberBot.id,
            userId: memberUserId,
            threadId: memberBot.threadId,
            trigger: WORK_POOL_ASSIGNMENT_TRIGGER,
            workerId: "worker-1",
            fence: 1,
          };
        });
        expect(
          await tools.tool(memberTaskAndRun, "work_pool_submit_verdict", {
            headSha: guardHeadSha,
            verdict: "pass",
            summary: "Member trying to hijack vacant Review name",
          }),
        ).toMatchObject({
          error: expect.stringMatching(/owner or admin|parallelVerifyRoleBotIds/i),
        });

        // With explicit parallelVerifyRoleBotIds, authority binds strictly to immutable Bot IDs!
        const idBoundConfig = parseWorkPoolConfig({
          organization: "fixture",
          projectNumber: 1,
          spaceId,
          stages: { parallelVerify: "待审查和测试" },
          parallelVerifyRoleBotIds: { review: reviewBot.id, testing: testingBot.id },
          assignmentWakesEnabled: true,
        });
        const idBoundTools = createWorkPoolTools({
          config: idBoundConfig,
          provider: toolsProvider,
          prisma: db.prisma,
          events: createThreadEvents(db.prisma),
        });
        expect(
          await idBoundTools.tool(memberTaskAndRun, "work_pool_submit_verdict", {
            headSha: guardHeadSha,
            verdict: "pass",
            summary: "Wrong Bot ID must be rejected even with matching name",
          }),
        ).toMatchObject({ error: expect.stringMatching(/not configured as a review or testing/i) });
      } finally {
        await runAsSystem("restore legitimate Review bot and clean member user", async () => {
          await db.prisma.bot.update({
            where: { id: reviewBot.id },
            data: { archivedAt: null },
          });
          await db.prisma.user.deleteMany({ where: { id: memberUserId } });
        });
      }
    });
  },
);
