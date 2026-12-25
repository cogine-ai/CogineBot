import { randomUUID } from "node:crypto";
import { WORK_POOL_ASSIGNMENT_TRIGGER } from "@rakazo/contracts";
import { createDb, createThreadEvents, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkPoolTools } from "./work-pool.js";
import { reconcileWorkPoolAssignments } from "./work-pool-assignment-wakes.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import {
  executeVerificationRoundTransition,
  reconcilePendingVerificationTransitions,
} from "./work-pool-merge-gate.js";
import { computeVerificationMergeDecision } from "./work-pool-parallel.js";
import type { WorkPoolItem, WorkPoolPlacement, WorkPoolProvider } from "./work-pool-provider.js";
import { WorkPoolPlacementChanged, WorkPoolRequestError } from "./work-pool-provider.js";

const databaseUrl = process.env.DATABASE_URL?.trim();

function makeMemoryBoard(initial: Partial<WorkPoolItem> & { id: string }) {
  let state: WorkPoolItem = {
    id: initial.id,
    title: initial.title ?? "Test card",
    body: initial.body ?? "PR https://github.com/fixture/repo/pull/99",
    repository: initial.repository ?? "fixture/repo",
    url: initial.url ?? "https://github.com/fixture/repo/issues/99",
    stage: initial.stage ?? "待审查和测试",
    stageVersion: initial.stageVersion ?? "stage:s1",
    owner: initial.owner !== undefined ? initial.owner : "Review, Testing",
    ownerVersion: initial.ownerVersion !== undefined ? initial.ownerVersion : "owner:o1",
    reopenId: null,
    comments: [],
    revisionComments: [],
  };
  const commentKeys = new Set<string>();
  let stageCounter = 1;
  let ownerCounter = 1;
  let headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const prNumber = 99;
  let failNextComment: Error | null = null;
  let failNextSetStage: Error | null = null;
  let failNextSetOwner: Error | null = null;

  const provider: WorkPoolProvider = {
    list: vi.fn(async () => []),
    stages: vi.fn(async () => []),
    read: vi.fn(async (itemId: string) => (itemId === state.id ? { ...state } : null)),
    readLinkedPullRequest: vi.fn(async () => ({
      id: `PR_${prNumber}`,
      number: prNumber,
      url: `https://github.com/fixture/repo/pull/${prNumber}`,
      repository: "fixture/repo",
      state: "OPEN" as const,
      isDraft: false,
      headSha,
      statusCheckState: "SUCCESS",
    })),
    commentSubject: vi.fn(),
    hasComment: vi.fn(async (_itemId: string, key: string) => commentKeys.has(key)),
    verifyComment: vi.fn(),
    comment: vi.fn(async (_itemId, comment, guard) => {
      if (
        guard.expected.stage !== state.stage ||
        guard.expected.stageVersion !== state.stageVersion ||
        guard.expected.owner !== state.owner ||
        guard.expected.ownerVersion !== state.ownerVersion
      ) {
        throw new WorkPoolPlacementChanged();
      }
      if (failNextComment) {
        const err = failNextComment;
        failNextComment = null;
        throw err;
      }
      commentKeys.add(comment.key);
      state = {
        ...state,
        comments: [
          ...state.comments,
          { id: `c-${commentKeys.size}`, author: comment.author, body: comment.body, at: "" },
        ],
      };
      return { url: `https://github.com/fixture/repo/issues/99#issuecomment-${commentKeys.size}` };
    }),
    setStage: vi.fn(async (_itemId, nextStage, guard): Promise<WorkPoolPlacement> => {
      if (
        guard.expected.stage !== state.stage ||
        guard.expected.stageVersion !== state.stageVersion ||
        guard.expected.owner !== state.owner ||
        guard.expected.ownerVersion !== state.ownerVersion
      ) {
        throw new WorkPoolPlacementChanged();
      }
      if (failNextSetStage) {
        const err = failNextSetStage;
        failNextSetStage = null;
        throw err;
      }
      stageCounter += 1;
      state = { ...state, stage: nextStage, stageVersion: `stage:s${stageCounter}` };
      return {
        stage: state.stage,
        stageVersion: state.stageVersion,
        owner: state.owner,
        ownerVersion: state.ownerVersion,
      };
    }),
    setOwner: vi.fn(async (_itemId, nextOwner, guard): Promise<WorkPoolPlacement> => {
      if (
        guard.expected.stage !== state.stage ||
        guard.expected.stageVersion !== state.stageVersion ||
        guard.expected.owner !== state.owner ||
        guard.expected.ownerVersion !== state.ownerVersion
      ) {
        throw new WorkPoolPlacementChanged();
      }
      if (failNextSetOwner) {
        const err = failNextSetOwner;
        failNextSetOwner = null;
        throw err;
      }
      ownerCounter += 1;
      state = {
        ...state,
        owner: nextOwner,
        ownerVersion: nextOwner ? `owner:o${ownerCounter}` : null,
      };
      return {
        stage: state.stage,
        stageVersion: state.stageVersion,
        owner: state.owner,
        ownerVersion: state.ownerVersion,
      };
    }),
  };

  return {
    provider,
    getState: () => state,
    setState: (patch: Partial<WorkPoolItem>) => {
      state = { ...state, ...patch };
    },
    setHeadSha: (sha: string) => {
      headSha = sha;
    },
    setFailNextComment: (err: Error | null) => {
      failNextComment = err;
    },
    setFailNextSetStage: (err: Error | null) => {
      failNextSetStage = err;
    },
    setFailNextSetOwner: (err: Error | null) => {
      failNextSetOwner = err;
    },
    getCommentCount: () => commentKeys.size,
  };
}

describe("work pool merge gate pure decision matrix", () => {
  const stages = {
    development: "待开发",
    acceptance: "等你验收",
    decision: "等你决定",
  };

  it("enforces pass -> acceptance, changes_requested -> development, round cap -> decision, blocked -> decision", () => {
    const passDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 1,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: { role: "review", verdict: "pass", botName: "Review", summary: "LGTM", findings: [] },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "All green",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(passDecision.outcome).toBe("pass");
    expect(passDecision.targetStage).toBe("等你验收");
    expect(passDecision.targetOwner).toBeNull();
    expect(passDecision.notifyOwner).toBe(true);

    const reworkDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 2,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: {
        role: "review",
        verdict: "changes_requested",
        botName: "Review",
        summary: "Fix auth guard",
        findings: [
          { key: "src/auth.ts:guard", severity: "P0", status: "open", title: "Missing check" },
        ],
      },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "E2E passed",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(reworkDecision.outcome).toBe("changes_requested");
    expect(reworkDecision.targetStage).toBe("待开发");
    expect(reworkDecision.targetOwner).toBe("Coding");
    expect(reworkDecision.notifyOwner).toBe(false);
    expect(reworkDecision.commentBody).toContain("src/auth.ts:guard");

    // Round cap reached (round 3 of 3): escalate to decision, NEVER auto-approve.
    const capDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 3,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: {
        role: "review",
        verdict: "changes_requested",
        botName: "Review",
        summary: "Still missing guard",
        findings: [],
      },
      testing: {
        role: "testing",
        verdict: "pass",
        botName: "Testing",
        summary: "Green",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(capDecision.outcome).toBe("round_cap_escalated");
    expect(capDecision.targetStage).toBe("等你决定");
    expect(capDecision.targetOwner).toBeNull();
    expect(capDecision.notifyOwner).toBe(true);

    const blockedDecision = computeVerificationMergeDecision({
      poolId: "fixture/1",
      itemId: "item-1",
      roundNumber: 1,
      maxRounds: 3,
      prNumber: 42,
      prUrl: "https://github.com/fixture/repo/pull/42",
      headSha: "deadbeef12345678deadbeef12345678deadbeef",
      review: { role: "review", verdict: "pass", botName: "Review", summary: "LGTM", findings: [] },
      testing: {
        role: "testing",
        verdict: "blocked",
        botName: "Testing",
        summary: "Needs external staging secret",
        findings: [],
      },
      lastDevelopmentOwner: "Coding",
      stages,
    });
    expect(blockedDecision.outcome).toBe("blocked");
    expect(blockedDecision.targetStage).toBe("等你决定");
    expect(blockedDecision.targetOwner).toBeNull();
    expect(blockedDecision.notifyOwner).toBe(true);
  });
});

describe.skipIf(!process.env.VERIFY_DATABASE || !databaseUrl)(
  "work pool durable outbox merge gate & targeted stale-SHA re-verification (Postgres)",
  () => {
    const db = createDb(databaseUrl!);
    const suffix = randomUUID().slice(0, 8);
    const organizationId = randomUUID();
    const spaceId = randomUUID();
    const userId = randomUUID();
    let reviewBot: { id: string; threadId: string };
    let testingBot: { id: string; threadId: string };
    const poolId = "fixture/1";

    const createConfig = (maxRounds = 3) =>
      parseWorkPoolConfig({
        organization: "fixture",
        projectNumber: 1,
        spaceId,
        stages: { parallelVerify: "待审查和测试" },
        parallelVerifyRoles: { review: "Review", testing: "Testing" },
        parallelVerifyMaxRounds: maxRounds,
        assignmentWakesEnabled: true,
      });

    async function seedRun(bot: { id: string; threadId: string }, itemId: string) {
      return runAsSystem("seed active verdict run", async () => {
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
    }

    beforeAll(async () => {
      await runAsSystem("seed merge gate fixture", async () => {
        await db.prisma.user.create({
          data: { id: userId, email: `merge-gate-${suffix}@example.com`, name: "Owner" },
        });
        await db.prisma.organization.create({
          data: {
            id: organizationId,
            name: `Org-${suffix}`,
            slug: organizationId,
            createdAt: new Date(),
          },
        });
        await db.prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
        });
        await db.prisma.space.create({
          data: { id: spaceId, organizationId, name: `MergeGate-${suffix}` },
        });
        await db.prisma.spaceMember.create({
          data: { id: randomUUID(), organizationId, spaceId, userId, createdAt: new Date() },
        });

        const createBot = async (name: string, color: string) => {
          const bot = await db.prisma.bot.create({
            data: {
              spaceId,
              userId,
              name,
              color,
              thread: { create: { spaceId, userId } },
            },
            include: { thread: { select: { id: true } } },
          });
          return { id: bot.id, threadId: bot.thread!.id };
        };
        reviewBot = await createBot("Review", "#3b82f6");
        testingBot = await createBot("Testing", "#22c55e");
      });
    });

    afterAll(async () => {
      await runAsSystem("clean merge gate fixture", async () => {
        await db.prisma.space.deleteMany({ where: { id: spaceId } });
        await db.prisma.organization.deleteMany({ where: { id: organizationId } });
        await db.prisma.user.deleteMany({ where: { id: userId } });
      });
      await db.prisma.$disconnect();
      await db.pool.end();
    });

    it("executes both-pass merge gate -> acceptance, clears owner, posts findings summary, and emits 1 deduplicated owner notice", async () => {
      const itemId = `card-pass-${suffix}`;
      const board = makeMemoryBoard({ id: itemId });
      const config = createConfig(3);
      const events = createThreadEvents(db.prisma);
      const notifications = {
        describe: () => ({
          id: "test",
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { push: true, email: false },
        }),
        send: vi.fn(async () => undefined),
      };
      const tools = createWorkPoolTools({
        config,
        provider: board.provider,
        prisma: db.prisma,
        events,
        notifications,
      });

      const reviewRun = await seedRun(reviewBot, itemId);
      const testingRun = await seedRun(testingBot, itemId);

      const r1 = await tools.tool(reviewRun, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "pass",
        summary: "Clean implementation",
      });
      expect(r1).toMatchObject({ recorded: true, bothSubmittedOnHead: false });
      expect(board.getState().stage).toBe("待审查和测试");

      const r2 = await tools.tool(testingRun, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "pass",
        summary: "All isolated checks green",
      });
      expect(r2).toMatchObject({
        recorded: true,
        bothSubmittedOnHead: true,
        transition: {
          outcome: "pass",
          targetStage: "等你验收",
          targetOwner: null,
          status: "completed",
        },
      });
      expect(board.getState().stage).toBe("等你验收");
      expect(board.getState().owner).toBeNull();
      expect(board.getCommentCount()).toBe(1);

      const notices = await runAsSystem("check owner notification dedup", () =>
        db.prisma.workPoolOwnerNotification.findMany({
          where: { spaceId, poolId, itemId },
        }),
      );
      expect(notices).toHaveLength(1);
      // conclusionVersion aligns with executor.ts (stageVersion:headSha).
      expect(notices[0]?.conclusionVersion).toBe(
        `${board.getState().stageVersion}:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      );
      expect(notices[0]?.pushStatus).toBe("sent");
      expect(notifications.send).toHaveBeenCalledTimes(1);
      expect(notifications.send).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "ready" }),
        expect.objectContaining({ spaceId, userId }),
      );
    });

    it("bounces changes_requested back to development with lastDevelopmentOwner and escalates on maxRounds cap", async () => {
      const itemId = `card-rework-${suffix}`;
      const board = makeMemoryBoard({ id: itemId });
      const config = createConfig(2); // maxRounds = 2 for quick cap test
      const tools = createWorkPoolTools({
        config,
        provider: board.provider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });

      await runAsSystem("seed lastDevelopmentOwner", () =>
        db.prisma.workPoolItemState.create({
          data: {
            spaceId,
            poolId,
            itemId,
            stage: "待审查和测试",
            lastDevelopmentOwner: "Coding",
            isTerminal: false,
          },
        }),
      );

      // Round 1: Review requests changes, Testing passes -> bounces to 待开发 assigned to Coding
      const rev1 = await seedRun(reviewBot, itemId);
      const test1 = await seedRun(testingBot, itemId);
      await tools.tool(rev1, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "changes_requested",
        summary: "Fix null check",
        findings: [{ key: "app.ts:null", severity: "P1", status: "open", title: "Guard null" }],
      });
      const res1 = await tools.tool(test1, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "pass",
        summary: "E2E green",
      });
      expect(res1).toMatchObject({
        recorded: true,
        roundNumber: 1,
        transition: {
          outcome: "changes_requested",
          targetStage: "待开发",
          targetOwner: "Coding",
          status: "completed",
        },
      });
      expect(board.getState().stage).toBe("待开发");
      expect(board.getState().owner).toBe("Coding");

      // Round 2 (hits maxRounds = 2): move back to parallelVerify on new headSha, still changes_requested -> escalates to 等你决定
      board.setState({
        stage: "待审查和测试",
        stageVersion: "stage:r2",
        owner: "Review, Testing",
        ownerVersion: "owner:r2",
      });
      board.setHeadSha("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
      const rev2 = await seedRun(reviewBot, itemId);
      const test2 = await seedRun(testingBot, itemId);
      await tools.tool(rev2, "work_pool_submit_verdict", {
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        verdict: "changes_requested",
        summary: "Still missing guard",
      });
      const res2 = await tools.tool(test2, "work_pool_submit_verdict", {
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        verdict: "pass",
        summary: "E2E green",
      });
      expect(res2).toMatchObject({
        recorded: true,
        roundNumber: 2,
        transition: {
          outcome: "round_cap_escalated",
          targetStage: "等你决定",
          targetOwner: null,
          status: "completed",
        },
      });
      expect(board.getState().stage).toBe("等你决定");
      expect(board.getState().owner).toBeNull();
    });

    it("recovers crash/502 mid-outbox (pending -> comment_posted -> stage_updated -> completed) and aborts on external edit", async () => {
      const itemId = `card-crash-${suffix}`;
      const board = makeMemoryBoard({ id: itemId });
      const config = createConfig(3);
      const tools = createWorkPoolTools({
        config,
        provider: board.provider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });

      const rev = await seedRun(reviewBot, itemId);
      const test = await seedRun(testingBot, itemId);
      await tools.tool(rev, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "pass",
        summary: "LGTM",
      });

      // Inject 502 on setStage so comment posts, then stalls at comment_posted!
      board.setFailNextSetStage(new WorkPoolRequestError("http", 502));
      const res = await tools.tool(test, "work_pool_submit_verdict", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        verdict: "pass",
        summary: "Green",
      });
      expect(res).toMatchObject({
        recorded: true,
        transition: { status: "comment_posted" },
      });
      expect(board.getCommentCount()).toBe(1);
      expect(board.getState().stage).toBe("待审查和测试");

      // Inject 502 on setOwner so stage moves, then stalls at stage_updated!
      board.setFailNextSetOwner(new WorkPoolRequestError("http", 502));
      await reconcilePendingVerificationTransitions(
        {
          config,
          provider: {
            listAssignments: vi.fn(async () => ({ projectId: "proj-1", assignments: [] })),
            ...board.provider,
          },
          prisma: db.prisma,
        },
        new AbortController().signal,
      );
      expect(board.getCommentCount()).toBe(1); // Comment was NOT reposted!
      expect(board.getState().stage).toBe("等你验收");
      expect(board.getState().owner).toBe("Review, Testing");

      // Final reconciler tick completes setOwner -> completed!
      await reconcilePendingVerificationTransitions(
        {
          config,
          provider: {
            listAssignments: vi.fn(async () => ({ projectId: "proj-1", assignments: [] })),
            ...board.provider,
          },
          prisma: db.prisma,
        },
        new AbortController().signal,
      );
      expect(board.getState().owner).toBeNull();
      const round = await runAsSystem("check completed round", () =>
        db.prisma.workPoolVerificationRound.findFirst({
          where: { spaceId, poolId, itemId },
        }),
      );
      expect(round?.transitionStatus).toBe("completed");

      // External board change aborts cleanly instead of looping forever.
      const extItemId = `card-external-${suffix}`;
      const extBoard = makeMemoryBoard({ id: extItemId });
      const extRound = await runAsSystem("seed pending external change round", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId: extItemId,
            roundNumber: 1,
            headSha: "cccccccccccccccc",
            transitionStatus: "pending",
            transitionTargetStage: "等你验收",
            transitionTargetOwner: null,
            transitionCommentKey: "a".repeat(64),
            transitionCommentBody: "Summary",
            transitionExpectedStage: "待审查和测试",
            transitionExpectedStageVersion: "stage:s1",
            transitionExpectedOwner: "Review, Testing",
            transitionExpectedOwnerVersion: "owner:o1",
          },
        }),
      );
      // Human manually moved the card to "完成"!
      extBoard.setState({ stage: "完成", stageVersion: "stage:human-move" });
      const aborted = await executeVerificationRoundTransition(
        { config, provider: extBoard.provider, prisma: db.prisma },
        extRound.id,
      );
      expect(aborted.status).toBe("aborted_external_change");
    });

    it("does not merge mismatched SHAs and targets stale-SHA re-wake ONLY to the stale peer role once", async () => {
      const itemId = `card-stale-sha-${suffix}`;
      const board = makeMemoryBoard({ id: itemId });
      const config = createConfig(3);
      const tools = createWorkPoolTools({
        config,
        provider: board.provider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });

      // Review submits on headSha AAA.
      const sha1 = "1111111111111111111111111111111111111111";
      const sha2 = "2222222222222222222222222222222222222222";
      board.setHeadSha(sha1);
      const rev1 = await seedRun(reviewBot, itemId);
      await tools.tool(rev1, "work_pool_submit_verdict", {
        headSha: sha1,
        verdict: "changes_requested",
        summary: "Old issue on commit 1",
        findings: [{ key: "x.ts:old", severity: "P1", status: "open", title: "Fix X" }],
      });

      // Dev pushes BBB mid-round; Testing submits on BBB -> does NOT merge with Review's AAA verdict!
      board.setHeadSha(sha2);
      const test1 = await seedRun(testingBot, itemId);
      const testRes = await tools.tool(test1, "work_pool_submit_verdict", {
        headSha: sha2,
        verdict: "pass",
        summary: "Tested commit 2",
      });
      expect(testRes).toMatchObject({
        recorded: true,
        bothSubmittedOnHead: false,
        peerStatus: "pending",
      });
      expect(board.getState().stage).toBe("待审查和测试");

      // Reconciler runs twice -> wakes ONLY Review (the stale peer!) ONCE for head:1:2222..., NOT Testing!
      const jobs = { enqueue: vi.fn(async () => undefined) };
      const listProvider = {
        ...board.provider,
        listAssignments: vi.fn(async () => ({
          projectId: "proj-stale",
          assignments: [
            {
              itemId,
              owner: "",
              ownerVersion: null,
              stage: "待审查和测试",
              stageVersion: "stage:s1",
              url: "https://github.com/fixture/repo/issues/99",
            },
          ],
          itemStates: [],
        })),
      };

      // Pre-record initial stage:s1 wakes so normal assignment scan doesn't also wake both roles.
      await runAsSystem("seed initial stage wakes", () =>
        db.prisma.workPoolAssignmentWake.createMany({
          data: [
            {
              spaceId,
              projectId: "proj-stale",
              itemId,
              botId: reviewBot.id,
              assignmentVersion: "stage:s1",
              stageVersion: "stage:s1",
            },
            {
              spaceId,
              projectId: "proj-stale",
              itemId,
              botId: testingBot.id,
              assignmentVersion: "stage:s1",
              stageVersion: "stage:s1",
            },
          ],
        }),
      );

      await reconcileWorkPoolAssignments(
        { config, provider: listProvider, prisma: db.prisma, jobs },
        new AbortController().signal,
      );
      await reconcileWorkPoolAssignments(
        { config, provider: listProvider, prisma: db.prisma, jobs },
        new AbortController().signal,
      );

      const targetedRuns = await runAsSystem("check targeted re-wake runs", () =>
        db.prisma.run.findMany({
          where: {
            spaceId,
            workPoolItemId: itemId,
            clientNonce: { startsWith: "work-pool-assignment:" },
          },
          select: { botId: true, task: { select: { prompt: true } } },
        }),
      );
      expect(targetedRuns).toHaveLength(1);
      expect(targetedRuns[0]?.botId).toBe(reviewBot.id);
      expect(targetedRuns[0]?.task?.prompt).toContain("2222222222222222");
      expect(targetedRuns[0]?.task?.prompt).toContain("x.ts:old");
      expect(targetedRuns[0]?.task?.prompt).toContain("<prior_open_findings");
    });

    it("enforces transition lease under concurrent execution and aborts cleanly when card is deleted/archived", async () => {
      const itemId = `card-lease-${suffix}`;
      const board = makeMemoryBoard({ id: itemId });
      const config = createConfig(3);

      const round = await runAsSystem("seed leased round", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId,
            roundNumber: 1,
            headSha: "dddddddddddddddd",
            transitionStatus: "pending",
            transitionTargetStage: "等你验收",
            transitionTargetOwner: null,
            transitionCommentKey: "b".repeat(64),
            transitionCommentBody: "Clean summary",
            transitionExpectedStage: "待审查和测试",
            transitionExpectedStageVersion: "stage:s1",
            transitionExpectedOwner: "Review, Testing",
            transitionExpectedOwnerVersion: "owner:o1",
          },
        }),
      );

      // Run two concurrent outbox executors: atomic lease guarantees comment posts ONCE.
      await Promise.all([
        executeVerificationRoundTransition(
          { config, provider: board.provider, prisma: db.prisma },
          round.id,
        ),
        executeVerificationRoundTransition(
          { config, provider: board.provider, prisma: db.prisma },
          round.id,
        ),
      ]);
      expect(board.provider.comment).toHaveBeenCalledTimes(1);
      expect(board.getState().stage).toBe("等你验收");

      // Deleted/archived card (read returns null) aborts without calling hasComment.
      const missingItemId = `card-missing-${suffix}`;
      const missingRound = await runAsSystem("seed missing card round", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId: missingItemId,
            roundNumber: 1,
            headSha: "eeeeeeeeeeeeeeee",
            transitionStatus: "pending",
            transitionTargetStage: "等你验收",
            transitionTargetOwner: null,
            transitionCommentKey: "c".repeat(64),
            transitionCommentBody: "Summary",
            transitionExpectedStage: "待审查和测试",
            transitionExpectedStageVersion: "stage:s1",
            transitionExpectedOwner: "Review, Testing",
            transitionExpectedOwnerVersion: "owner:o1",
          },
        }),
      );
      const hasCommentSpy = vi.fn(async () => {
        throw new WorkPoolRequestError("invalid_response");
      });
      const missingProvider = {
        ...board.provider,
        read: vi.fn(async () => null),
        comment: vi.fn(async () => {
          throw new WorkPoolPlacementChanged();
        }),
        hasComment: hasCommentSpy,
      };
      const aborted = await executeVerificationRoundTransition(
        { config, provider: missingProvider, prisma: db.prisma },
        missingRound.id,
      );
      expect(aborted.status).toBe("aborted_external_change");
      expect(hasCommentSpy).not.toHaveBeenCalled();

      // No-op setOwner (expected.owner === targetOwner === null) still revalidates live placement and aborts on drift.
      const noopItemId = `card-noop-drift-${suffix}`;
      const noopBoard = makeMemoryBoard({
        id: noopItemId,
        stage: "完成",
        stageVersion: "stage:human-closed",
        owner: null,
        ownerVersion: null,
      });
      const noopRound = await runAsSystem("seed noop owner stage_updated round", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId: noopItemId,
            roundNumber: 1,
            headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            transitionStatus: "stage_updated",
            transitionTargetStage: "等你验收",
            transitionTargetOwner: null,
            transitionCommentKey: "d".repeat(64),
            transitionCommentBody: "Summary",
            transitionExpectedStage: "等你验收",
            transitionExpectedStageVersion: "stage:s2",
            transitionExpectedOwner: null,
            transitionExpectedOwnerVersion: null,
          },
        }),
      );
      const noopAborted = await executeVerificationRoundTransition(
        { config, provider: noopBoard.provider, prisma: db.prisma },
        noopRound.id,
      );
      expect(noopAborted.status).toBe("aborted_external_change");

      // Pending owner notification claim keeps transition retryable in stage_updated until settled!
      const pendingNoticeItemId = `card-pending-notice-${suffix}`;
      const pendingSha = "ffffffffffffffffffffffffffffffffffffffff";
      const pendingBoard = makeMemoryBoard({
        id: pendingNoticeItemId,
        stage: "等你验收",
        stageVersion: "stage:s2",
        owner: null,
        ownerVersion: null,
      });
      pendingBoard.setHeadSha(pendingSha);
      const commentKey = "e".repeat(64);
      const pendingProvider: WorkPoolProvider = {
        ...pendingBoard.provider,
        hasComment: vi.fn(async (_id, key) => key === commentKey),
      };
      const revPending = await seedRun(reviewBot, pendingNoticeItemId);
      const pendingRound = await runAsSystem(
        "seed stage_updated round with pending notice",
        async () => {
          const created = await db.prisma.workPoolVerificationRound.create({
            data: {
              spaceId,
              poolId,
              itemId: pendingNoticeItemId,
              roundNumber: 1,
              prNumber: 99,
              prUrl: "https://github.com/fixture/repo/pull/99",
              headSha: pendingSha,
              transitionStatus: "stage_updated",
              transitionTargetStage: "等你验收",
              transitionTargetOwner: null,
              transitionCommentKey: commentKey,
              transitionCommentBody: "Summary",
              transitionExpectedStage: "等你验收",
              transitionExpectedStageVersion: "stage:s2",
              transitionExpectedOwner: null,
              transitionExpectedOwnerVersion: null,
            },
          });
          await db.prisma.workPoolRoleVerdict.create({
            data: {
              roundId: created.id,
              spaceId,
              poolId,
              itemId: pendingNoticeItemId,
              role: "review",
              botId: reviewBot.id,
              botName: "Review",
              runId: revPending.id,
              headSha: pendingSha,
              verdict: "pass",
              summary: "LGTM",
              findings: [],
            },
          });
          await db.prisma.workPoolOwnerNotification.create({
            data: {
              spaceId,
              poolId,
              itemId: pendingNoticeItemId,
              conclusionVersion: `stage:s2:${pendingSha}`,
              conclusionKind: "conclusion",
              recipientUserId: userId,
              botId: reviewBot.id,
              runId: revPending.id,
              pushStatus: "pending",
            },
          });
          return created;
        },
      );
      const stillPending = await executeVerificationRoundTransition(
        { config, provider: pendingProvider, prisma: db.prisma },
        pendingRound.id,
      );
      expect(stillPending.status).toBe("stage_updated");

      // Once settled to "sent", the reconciler completes the round cleanly without duplicating.
      await runAsSystem("settle pending owner notice to sent", () =>
        db.prisma.workPoolOwnerNotification.updateMany({
          where: { spaceId, poolId, itemId: pendingNoticeItemId },
          data: { pushStatus: "sent" },
        }),
      );
      const completedAfterSettle = await executeVerificationRoundTransition(
        { config, provider: pendingProvider, prisma: db.prisma },
        pendingRound.id,
      );
      expect(completedAfterSettle.status).toBe("completed");

      // Mid-transition PR head advance resets the round to transitionStatus="none" on the new head
      // and schedules fresh re-verification wakes for BOTH stale verifiers instead of stalling.
      const headAdvanceItemId = `card-head-advance-${suffix}`;
      const shaOld = "3333333333333333333333333333333333333333";
      const shaNew = "4444444444444444444444444444444444444444";
      const advanceBoard = makeMemoryBoard({ id: headAdvanceItemId });
      advanceBoard.setHeadSha(shaOld);
      const revAdv = await seedRun(reviewBot, headAdvanceItemId);
      const testAdv = await seedRun(testingBot, headAdvanceItemId);
      const advanceTools = createWorkPoolTools({
        config,
        provider: advanceBoard.provider,
        prisma: db.prisma,
        events: createThreadEvents(db.prisma),
      });
      await advanceTools.tool(revAdv, "work_pool_submit_verdict", {
        headSha: shaOld,
        verdict: "pass",
        summary: "Passed old commit",
      });
      // Inject 502 on setStage so round stalls at comment_posted on shaOld.
      advanceBoard.setFailNextSetStage(new WorkPoolRequestError("http", 502));
      const stalledRes = await advanceTools.tool(testAdv, "work_pool_submit_verdict", {
        headSha: shaOld,
        verdict: "pass",
        summary: "Tested old commit",
      });
      expect(stalledRes).toMatchObject({ transition: { status: "comment_posted" } });

      // Dev pushes shaNew before reconciliation retries!
      advanceBoard.setHeadSha(shaNew);
      const jobsAdv = { enqueue: vi.fn(async () => undefined) };
      await reconcilePendingVerificationTransitions(
        {
          config,
          provider: {
            ...advanceBoard.provider,
            listAssignments: vi.fn(async () => ({ projectId: "proj-adv", assignments: [] })),
          },
          prisma: db.prisma,
          jobs: jobsAdv,
          projectId: "proj-adv",
          assignments: [
            {
              itemId: headAdvanceItemId,
              owner: "Review, Testing",
              ownerVersion: "owner:o1",
              stage: "待审查和测试",
              stageVersion: "stage:s1",
              url: "https://github.com/fixture/repo/issues/99",
            },
          ],
        },
        new AbortController().signal,
      );
      const resetRound = await runAsSystem("read reset round", () =>
        db.prisma.workPoolVerificationRound.findFirstOrThrow({
          where: { spaceId, poolId, itemId: headAdvanceItemId },
        }),
      );
      expect(resetRound.transitionStatus).toBe("none");
      expect(resetRound.headSha).toBe(shaNew);
      expect(advanceBoard.getState().stage).toBe("待审查和测试");

      const rewakeRuns = await runAsSystem("read both stale peer wakes", () =>
        db.prisma.run.findMany({
          where: {
            spaceId,
            workPoolItemId: headAdvanceItemId,
            id: { notIn: [revAdv.id, testAdv.id] },
          },
          select: { botId: true },
        }),
      );
      expect(rewakeRuns.map((r) => r.botId).sort()).toEqual([reviewBot.id, testingBot.id].sort());

      // When head advances AFTER stage_updated already moved the card to acceptance,
      // the recovery path safely moves the card back to 待审查和测试 BEFORE resetting to none.
      const landedItemId = `card-landed-advance-${suffix}`;
      const landedOldSha = "5555555555555555555555555555555555555555";
      const landedNewSha = "6666666666666666666666666666666666666666";
      const landedBoard = makeMemoryBoard({
        id: landedItemId,
        stage: "等你验收",
        stageVersion: "stage:s2",
        owner: null,
        ownerVersion: null,
      });
      landedBoard.setHeadSha(landedNewSha);
      const landedRound = await runAsSystem("seed stage_updated round with advanced head", () =>
        db.prisma.workPoolVerificationRound.create({
          data: {
            spaceId,
            poolId,
            itemId: landedItemId,
            roundNumber: 1,
            prNumber: 99,
            prUrl: "https://github.com/fixture/repo/pull/99",
            headSha: landedOldSha,
            transitionStatus: "stage_updated",
            transitionTargetStage: "等你验收",
            transitionTargetOwner: null,
            transitionCommentKey: "f".repeat(64),
            transitionCommentBody: "Summary",
            transitionExpectedStage: "等你验收",
            transitionExpectedStageVersion: "stage:s2",
            transitionExpectedOwner: null,
            transitionExpectedOwnerVersion: null,
          },
        }),
      );
      const landedRes = await executeVerificationRoundTransition(
        { config, provider: landedBoard.provider, prisma: db.prisma },
        landedRound.id,
      );
      expect(landedRes.status).toBe("none");
      expect(landedBoard.getState().stage).toBe("待审查和测试");
    });
  },
);
