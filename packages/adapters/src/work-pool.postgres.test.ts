import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BackgroundJob,
  ConnectorTool,
  MemoryStore,
  NotificationMessage,
} from "@rakazo/adapter-kit";
import { HOLDING_TRIGGER, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import {
  answerRunInput,
  createDb,
  createThreadEvents,
  createThreadMessage,
  finalizeRun,
  pauseRunForInput,
  runAsTenant,
} from "@rakazo/db";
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
import { createRunTrust } from "./run-trust.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import {
  applyT3Observation,
  applyT3PushObservation,
  findPullRequestReviewThread,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
} from "./t3-thread-binding.js";
import { pollT3Thread, reconcileT3ThreadWatches } from "./t3-thread-poll.js";
import { t3WakeNonce } from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";
import type { WorkPoolOwnerNotice } from "./work-pool.js";
import { createWorkPool, workPoolNoticeCoveredByTurnNotification } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, resolve: open };
}

describePostgres("GitHub Projects work pool", () => {
  it("routes review, returns findings to coding, and wakes testing after clearance", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const dataDir = await mkdtemp(join(tmpdir(), "work-pool-fixture-"));
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const config = parseWorkPoolConfig({
      organization: `fixture-${spaceId.slice(0, 8)}`,
      projectNumber: 1,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "fixture/repo": "/checkouts/fixture" },
      stages: { review: "Review fixture", testing: "Test fixture" },
      intervalSeconds: 1,
    });
    const { stages } = config;
    const fakeToken = "placeholder-fixture-token";
    const project = {
      id: "project",
      url: "https://github.com/orgs/fixture/projects/1",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(stages).map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };
    const item = (
      id: string,
      stage: string,
      kind: "Issue" | "DraftIssue" = "Issue",
      repo = "fixture/repo",
    ) => ({
      id,
      project,
      fullDatabaseId: "1",
      isArchived: false,
      stage: { id: `stage-${id}`, name: stage, updatedAt: "first" },
      owner: null as null | { text: string },
      content: {
        __typename: kind,
        timelineItems: {
          nodes: [] as { id: string; actor: { __typename: string; login: string } }[],
        },
        id: `content-${id}`,
        title: `Title ${id}`,
        body: `Description ${fakeToken}`,
        url: `https://github.com/fixture/repo/issues/${id}`,
        repository: { nameWithOwner: repo },
        comments: {
          totalCount: 1,
          pageInfo: { hasPreviousPage: false, startCursor: null as string | null },
          nodes: [
            {
              id: "first-comment",
              body: "Reproduction notes",
              createdAt: "first",
              updatedAt: "first",
              author: { login: "reporter" },
            },
          ],
        },
      },
    });
    const first = item("first", stages.decision);
    first.content.url = "https://github.com/fixture/repo/issues/1";
    const second = item("second", stages.development);
    const third = item("third", stages.development);
    const draft = item("draft", stages.development, "DraftIssue");
    const unknown = item("unknown", stages.review, "Issue", "fixture/unmapped");
    const held = item("held", stages.development);
    held.owner = { text: "Someone else" };
    const items = [first, second, third, draft, unknown, held];
    const writes: string[] = [];
    let listAvailable = true;
    let noticeRateLimited = false;
    let rejectComment = false;
    let keepRejectedMarker = false;
    let loseCommentWithoutMarker = false;
    let loseCommentResponse = false;
    let loseOwnerResponse = false;
    let loseStageResponse = false;
    let stageWriteUnavailable = false;
    let onComment: (() => void) | undefined;
    let afterOwnerReceipt: (() => void) | undefined;
    let rejectClaim = false;
    let slowClaim = false;
    let failItemReads = 0;
    let afterCommentReceipt: (() => void) | undefined;
    let beforeItemRead: ((id: string) => Promise<void>) | undefined;
    let simulatedRequest: (() => void) | undefined;
    function addComment(entry: ReturnType<typeof item>, body: string) {
      const { comments } = entry.content;
      comments.totalCount++;
      comments.nodes.push({
        id: `comment-${comments.totalCount}`,
        body,
        createdAt: "later",
        updatedAt: "later",
        author: { login: "integration" },
      });
    }
    const fakeGitHub: typeof fetch = async (url, request) => {
      expect(url).toBe("https://api.github.com/graphql");
      expect(new Headers(request?.headers).get("authorization") === `Bearer ${fakeToken}`).toBe(
        true,
      );
      expect(request?.redirect).toBe("error");
      const { query, variables } = JSON.parse(String(request?.body));
      const { input } = variables;
      simulatedRequest?.();
      request?.signal?.throwIfAborted();
      switch (query.match(/(?:query|mutation) (\w+)/)?.[1]) {
        case "WorkPoolItems": {
          if (!listAvailable) return new Response(null, { status: 503 });
          const next = !variables.cursor;
          const nodes = next ? items.slice(0, 2) : items.slice(2);
          const pageInfo = { hasNextPage: next, endCursor: next ? "next" : null };
          return Response.json({
            data: { organization: { projectV2: { ...project, items: { nodes, pageInfo } } } },
          });
        }
        case "WorkPoolProject":
          return Response.json({ data: { organization: { projectV2: project } } });
        case "WorkPoolItem": {
          await beforeItemRead?.(variables.id);
          if (failItemReads > 0) {
            failItemReads--;
            return new Response(null, { status: 503 });
          }
          const node = items.find(({ id }) => id === variables.id);
          if (node?.id === "slow-handoff") {
            const { comments } = node.content;
            return Response.json({
              data: {
                node: {
                  ...node,
                  content: {
                    ...node.content,
                    comments: {
                      nodes: comments.nodes.slice(-5),
                      pageInfo: {
                        startCursor: "recent",
                        hasPreviousPage: comments.nodes.length > 5,
                      },
                    },
                  },
                },
              },
            });
          }
          return Response.json({ data: { node } });
        }
        case "WorkPoolEarlierComments": {
          const node = items.find(({ content }) => content.id === variables.id)!;
          return Response.json({
            data: {
              node: {
                comments: {
                  nodes: node.content.comments.nodes.slice(0, -5),
                  pageInfo: { hasPreviousPage: false, startCursor: "older" },
                },
              },
            },
          });
        }
        case "WorkPoolUpdateField": {
          const entry = items.find(({ id }) => id === input.itemId)!;
          if (input.fieldId === "owner") {
            if (rejectClaim)
              return Response.json({
                errors: [{ type: "FORBIDDEN", message: "Fixture claim rejected" }],
              });
            if (slowClaim) {
              await sleep(5_200, undefined, { signal: request?.signal ?? undefined });
            }
            writes.push("claim");
            entry.owner = input.value;
          } else {
            writes.push("stage");
            if (stageWriteUnavailable) return new Response(null, { status: 503 });
            entry.stage = {
              ...entry.stage,
              name: input.value.singleSelectOptionId,
              updatedAt: "moved",
            };
            if (loseStageResponse) throw new DOMException("fixture timeout", "TimeoutError");
          }
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
        }
        case "WorkPoolClearOwner": {
          writes.push("release");
          const entry = items.find(({ id }) => id === input.itemId)!;
          entry.owner = null;
          if (loseOwnerResponse) throw new DOMException("fixture timeout", "TimeoutError");
          const receipt = Response.json({
            data: { clearProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
          afterOwnerReceipt?.();
          return receipt;
        }
        case "WorkPoolAddComment": {
          if (noticeRateLimited && input.body.includes("two retries"))
            return new Response(null, { status: 429, headers: { "retry-after": "0" } });
          writes.push("comment");
          if (loseCommentWithoutMarker) throw new DOMException("fixture timeout", "TimeoutError");
          if (!rejectComment || keepRejectedMarker)
            addComment(items.find(({ content }) => content.id === input.subjectId)!, input.body);
          onComment?.();
          if (rejectComment) return new Response(fakeToken, { status: 403 });
          if (loseCommentResponse) throw new DOMException("fixture timeout", "TimeoutError");
          const receipt = Response.json({
            data: { addComment: { commentEdge: { node: { id: "comment" } } } },
          });
          afterCommentReceipt?.();
          return receipt;
        }
        case "WorkPoolDraftComment": {
          const entry = items.find(({ content }) => content.id === input.draftIssueId)!;
          entry.content.body = input.body;
          return Response.json({
            data: { updateProjectV2DraftIssue: { draftIssue: { id: entry.content.id } } },
          });
        }
        default:
          throw new Error("Unexpected operation");
      }
    };
    const jobs = {
      enqueue: vi.fn(async (_job: BackgroundJob) => {}),
      cancel: vi.fn(),
      close: vi.fn(),
    };
    const makePool = () =>
      createWorkPool({
        config,
        prisma,
        jobs,
        provider: new GitHubWorkPool(config, fakeToken, fakeGitHub),
        events: createThreadEvents(prisma),
      });
    const work = makePool();
    const runFor = async (id: string) =>
      prisma.workPoolDispatch.findFirst({
        where: { poolId: `${config.organization}/1`, itemId: id },
        include: { run: { include: { task: true } } },
      });
    async function lease(id: string) {
      const run = await prisma.run.update({
        where: { id },
        data: {
          status: "running",
          leaseFence: 1,
          leaseOwner: "fixture-worker",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      return { ...run, workerId: "fixture-worker", fence: 1 };
    }

    try {
      await prisma.user.create({
        data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
      });
      await prisma.user.create({
        data: { id: otherUserId, name: "Other fixture", email: `${otherUserId}@example.test` },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: new Date() },
      });
      await prisma.member.create({
        data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Fixture", allowBotCollaboration: true },
      });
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
      for (const name of Object.values(config.bots)) {
        const computer = await prisma.computer.create({
          data: { spaceId, userId, kind: "fake", scopeKey: randomUUID(), homeKey: randomUUID() },
        });
        await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name,
            color: "slate",
            computerId: computer.id,
            thread: { create: { spaceId, userId } },
          },
        });
      }
      expect(await work.tick()).toBe(4);
      expect(await runFor("first")).toBeNull();
      const draftRun = (await runFor("draft"))!.run!;
      expect(draftRun.task.prompt).toContain('"checkoutDirectory": null');
      expect((await runFor("draft"))?.botName).toBe("Product");
      expect((await runFor("unknown"))?.botName).toBe("Product");
      expect(await runFor("held")).toBeNull();

      first.stage = { ...first.stage, name: stages.development, updatedAt: "entered-development" };
      expect(await work.tick()).toBe(0);
      expect(await runFor("first")).toBeNull();
      const oldSlot = (await runFor("second"))!.runId!;
      const oldRun = await lease(oldSlot);
      const draftWorker = await lease(draftRun.id);
      const entered = latch();
      const release = latch();
      beforeItemRead = async (id) => {
        if (id === second.id) {
          entered.resolve();
          await release.promise;
        }
      };
      const firstTool = work.tool(oldRun, "work_pool_read", {});
      await entered.promise;
      const waitingTool = makePool().tool(draftWorker, "work_pool_read", {});
      await sleep(350);
      release.resolve();
      expect(await firstTool).toMatchObject({ title: "Title second" });
      expect(await waitingTool).toMatchObject({ title: "Title draft" });
      beforeItemRead = undefined;

      const oldLogger = getLogger();
      const sink = createTestSink();
      installLogger(createLogger({ service: "fixture", level: "info", sinks: [sink] }));
      const lockReady = latch();
      const unlock = latch();
      const heldLock = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`work-pool:${config.organization}/1`}, 0))`;
          lockReady.resolve();
          await unlock.promise;
        },
        { timeout: 25_000 },
      );
      try {
        await lockReady.promise;
        const cancelled = await makePool().tool(
          draftWorker,
          "work_pool_read",
          {},
          undefined,
          AbortSignal.timeout(100),
        );
        expect(cancelled).toHaveProperty("error");
        const started = performance.now();
        const busy = await makePool().tool(draftWorker, "work_pool_move", {
          body: "private-fixture-body",
          stage: "private-fixture-stage",
        });
        expect(busy).toMatchObject({ status: "busy" });
        expect(performance.now() - started).toBeGreaterThan(14_000);
        const logs = JSON.stringify(sink.events);
        expect(logs).toContain('"outcome":"busy"');
        expect(logs).not.toMatch(/private-fixture|placeholder-fixture-token/);
      } finally {
        unlock.resolve();
        await heldLock;
        installLogger(oldLogger);
      }
      expect(await work.tool(draftWorker, "work_pool_read", {})).toMatchObject({
        title: "Title draft",
      });
      const beforeRetry = writes.length;
      beforeItemRead = async (id) => {
        if (id === second.id && failItemReads === 0) {
          beforeItemRead = async () => {
            beforeItemRead = undefined;
            failItemReads = 3;
          };
        }
      };
      expect(await work.tool(oldRun, "work_pool_claim", {})).toMatchObject({ status: "retryable" });
      expect(await runFor(second.id)).toMatchObject({ pendingWrite: null });
      expect(writes).toHaveLength(beforeRetry);
      expect(await work.tool(oldRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      await prisma.run.update({ where: { id: oldSlot }, data: { status: "completed" } });
      expect(await work.tick()).toBe(0);
      second.owner = null;
      writes.length = 0;
      const resumedProcess = makePool();
      const overlapping = await Promise.all([work.tick(), resumedProcess.tick()]);
      expect(overlapping.reduce((sum, value) => sum + value, 0)).toBe(1);
      const coding = (await runFor("first"))!.run!;
      expect(coding.trigger).toBe(WORK_POOL_TRIGGER);
      expect(coding.workPoolItemUrl).toBe("https://github.com/fixture/repo/issues/1");
      await expect(prisma.event.findFirst({ where: { runId: coding.id } })).resolves.toMatchObject({
        threadId: coding.threadId,
        type: "run.queued",
      });
      expect(coding.task.prompt).toContain("/checkouts/fixture");
      expect(coding.task.prompt).toContain("fixture/repo");
      expect(coding.task.prompt).toContain("Reproduction notes");
      expect(coding.task.prompt).toContain(stages.development);
      expect(coding.task.prompt.includes(fakeToken)).toBe(false);
      expect(jobs.enqueue.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(
        5,
      );

      const codingRun = await lease(coding.id);
      expect(
        await work.tool({ ...codingRun, botId: draftRun.botId }, "work_pool_claim", {}),
      ).toHaveProperty("error");
      expect(
        await work.tool(codingRun, "work_pool_move", { stage: stages.review, body: "Ready" }),
      ).toHaveProperty("error");
      expect(await work.tool(codingRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      expect(first.owner).toEqual({ text: "Coding" });
      const bindingId = (await recordT3ThreadBinding(
        { prisma, jobs },
        {
          spaceId,
          userId,
          botId: coding.botId,
          threadId: coding.threadId,
          serverId: "fixture-server",
          workPoolRunId: coding.id,
          toolName: "t3_thread_launch",
          args: {},
          result: { threadId: "fixture-t3-thread", runId: "executor-run" },
        },
      ))!;
      await prisma.run.update({ where: { id: coding.id }, data: { status: "completed" } });
      expect(await makePool().tick()).toBe(0);
      const t3Deps = {
        prisma,
        jobs,
        events: { append: vi.fn(async () => ({}) as never), notify: vi.fn(async () => {}) },
      };
      const result = await applyT3Observation(t3Deps, bindingId, {
        source: "read",
        status: "completed",
        latestRunId: "executor-run",
        activeRunId: null,
        pending: null,
        latestMessage: null,
      });
      expect(result?.woke).toBe(true);
      const nonce = t3WakeNonce(bindingId, "terminal:executor-run");
      const t3Wake = await prisma.run.findUniqueOrThrow({
        where: { spaceId_clientNonce: { spaceId, clientNonce: nonce } },
      });
      expect(t3Wake).toMatchObject({ trigger: WORK_POOL_TRIGGER, origin: WORK_POOL_TRIGGER });
      expect(isBackgroundRunTrigger(t3Wake.trigger)).toBe(true);
      const trust = createRunTrust(prisma, {
        run: t3Wake,
        sourceMessage: null,
        ownerStartedRun: false,
        messagingChannelRun: false,
        restored: false,
        connectedProviders: [],
        catalogApprovalMarker: "fixture",
      });
      expect(await trust.mayUseSpaceWebsiteAccess()).toBe(false);
      expect(await trust.loadOwnerWebsiteSites()).toEqual(new Set());
      expect(await loadT3ContinuationContext(prisma, t3Wake)).toEqual({ bindingId });
      expect(t3Wake.workPoolScope).toBe(coding.workPoolScope);
      expect(await makePool().tick()).toBe(0);
      const past = new Date(Date.now() - 120_000);
      await prisma.run.update({
        where: { id: t3Wake.id },
        data: { status: "failed", completedAt: past },
      });
      expect(await settleT3WakeDelivery(t3Deps, bindingId)).toBe("waiting");
      const binding = await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
      expect(binding.wakeRunId).not.toBe(t3Wake.id);
      expect(await prisma.run.findUnique({ where: { id: binding.wakeRunId! } })).toMatchObject({
        workPoolSourceRunId: coding.id,
        workPoolScope: coding.workPoolScope,
      });
      const oldWake = await lease(t3Wake.id);
      expect(await work.describeAssignment(oldWake, bindingId)).toBeUndefined();
      expect(await work.tool(oldWake, "work_pool_claim", {}, bindingId)).toHaveProperty("error");
      const continuing = await lease(binding.wakeRunId!);
      expect(await work.describeAssignment(continuing, bindingId)).toMatchObject({
        runId: coding.id,
        moveTargets: expect.arrayContaining([stages.review]),
      });
      expect(
        await work.tool(continuing, "work_pool_move", {
          stage: stages.review,
          body: "Ready for review",
        }),
      ).toHaveProperty("error");
      expect(
        await work.tool(
          continuing,
          "work_pool_move",
          { stage: stages.review, body: "Ready for review" },
          bindingId,
        ),
      ).toEqual({ stage: stages.review, owner: null });
      expect(writes).toEqual(["claim", "comment", "release", "stage"]);
      expect(await work.tool(continuing, "work_pool_claim", {}, bindingId)).toHaveProperty("error");

      // Use the scheduler here so the proof includes waking after a timed poll.
      resumedProcess.start();
      await vi.waitFor(
        async () => {
          const review = await runFor("first");
          expect(review?.botName).toBe("Review");
          expect(review?.run?.task.prompt).toContain("Ready for review");
        },
        { timeout: 2000 },
      );
      await resumedProcess.stop();
      const reviewRun = (await runFor("first"))!.runId!;
      await prisma.run.update({ where: { id: reviewRun }, data: { status: "completed" } });
      expect(await makePool().tick()).toBe(1);
      expect((await runFor("first"))?.redispatches).toBe(1);
      expect(jobs.enqueue.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(
        9,
      );
      const retry = (await runFor("first"))!.runId!;
      await prisma.run.update({ where: { id: retry }, data: { status: "completed" } });
      addComment(first, "New information for the reviewer");
      expect(await makePool().tick()).toBe(1);
      expect((await runFor("first"))!.runId).not.toBe(reviewRun);
      expect((await runFor("first"))?.redispatches).toBe(0);

      const productRun = await lease(draftRun.id);
      expect(await work.tool(productRun, "work_pool_claim", {})).toEqual({ owner: "Product" });
      expect(
        await work.tool(productRun, "work_pool_comment", { body: "Draft needs a decision" }),
      ).toEqual({ commented: true });
      const draftFacts = await work.tool(productRun, "work_pool_read", {});
      expect(draftFacts).toMatchObject({
        body: "Description [redacted]",
        comments: [{ body: "Draft needs a decision" }],
      });
      expect(
        await work.tool(productRun, "work_pool_move", {
          stage: stages.decision,
          body: "Draft needs a decision",
        }),
      ).toEqual({ stage: stages.decision, owner: null });
      expect(draft.content.body.match(/Draft needs a decision/g)).toHaveLength(1);
      expect(await makePool().tick()).toBe(0);

      await prisma.run.update({
        where: { id: continuing.id },
        data: { status: "failed", completedAt: past },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { wakeAttempts: 4 },
      });
      expect(await settleT3WakeDelivery(t3Deps, bindingId)).toBe("settled");
      // Every wake for the delegated work failed, so the conversation hears it once.
      expect(
        await prisma.message.findMany({
          where: { threadId: coding.threadId },
          select: { role: true, blocks: true },
        }),
      ).toEqual([
        {
          role: "bot",
          blocks: [
            {
              kind: "text",
              text: "I couldn't finish processing the [work item](https://github.com/fixture/repo/issues/1).",
            },
          ],
        },
      ]);

      const renewedReview = await lease((await runFor("first"))!.runId!);
      expect(await work.tool(renewedReview, "work_pool_claim", {})).toEqual({ owner: "Review" });
      expect(
        await work.tool(renewedReview, "work_pool_move", {
          stage: stages.development,
          body: "Fix empty input in original T3 session fixture-t3-thread",
        }),
      ).toEqual({ stage: stages.development, owner: null });
      expect(await work.tick()).toBe(1);
      const fixAssignment = (await runFor("first"))!;
      expect(fixAssignment.botId).toBe(coding.botId);
      expect(fixAssignment.run?.task.prompt).toContain("fixture-t3-thread");

      const fix = await lease(fixAssignment.runId!);
      expect(await work.tool(fix, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      expect(
        await work.tool(fix, "work_pool_move", { stage: stages.review, body: "Fixed; recheck" }),
      ).toEqual({ stage: stages.review, owner: null });
      expect(await work.tick()).toBe(1);
      const recheck = await lease((await runFor("first"))!.runId!);
      expect(await work.tool(recheck, "work_pool_claim", {})).toEqual({ owner: "Review" });
      expect(
        await work.tool(recheck, "work_pool_move", {
          stage: stages.testing,
          body: "Original finding cleared; test the reviewed head",
        }),
      ).toEqual({ stage: stages.testing, owner: null });
      expect(await work.tick()).toBe(1);
      const testing = (await runFor("first"))!;
      expect(testing.botName).toBe("Testing");
      expect(testing.run?.task.prompt).toContain(
        "Original finding cleared; test the reviewed head",
      );

      const answeredItem = item("answered", stages.review);
      items.push(answeredItem);
      expect(await work.tick()).toBe(1);
      const assigned = (await runFor("answered"))!.run!;
      await createThreadMessage(prisma, {
        threadId: assigned.threadId,
        botId: assigned.botId,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text: "Unrelated chat fixture" }],
      });
      const runtime = new ScriptedAgentRuntime();
      let resumed = false;
      let messageRootId: string | undefined;
      let reportBotId: string | undefined;
      let otherBotId: string | undefined;
      const executor = createRunExecutor({
        prisma,
        events: createThreadEvents(prisma),
        runtime: {
          describe: () => ({
            ...runtime.describe(),
            capabilities: { ...runtime.describe().capabilities, scripted: false },
          }),
          abort: (id) => runtime.abort(id),
          async *run(request) {
            if (messageRootId) {
              if (request.runId === messageRootId) {
                expect(
                  await request.executeTool!(
                    "message_bot",
                    {
                      bot_id: reportBotId,
                      intent: "request",
                      message:
                        "Please report on the assignment. Untrusted reference: fixture/elsewhere issue 99.",
                    },
                    "scope-report",
                  ),
                ).toMatchObject({ ok: true, workPoolReportStatus: "pending" });
                expect(
                  await request.executeTool!(
                    "message_bot",
                    {
                      bot_id: otherBotId,
                      intent: "request",
                      message: "Please report on this assignment too.",
                    },
                    "unscoped-report",
                  ),
                ).toMatchObject({ ok: true, workPoolReportStatus: "unavailable" });
              } else if (request.botId === reportBotId) {
                expect(
                  request.tools?.filter(({ name }) => isWorkPoolTool(name)).map(({ name }) => name),
                ).toEqual(["work_pool_comment"]);
                for (const call of ["report-once", "report-again"]) {
                  expect(
                    await request.executeTool!(
                      "work_pool_comment",
                      {
                        body: "Independent fixture report",
                        issue: "99",
                        repo: "fixture/elsewhere",
                      },
                      call,
                    ),
                  ).toEqual({ commented: true });
                }
              } else {
                expect(request.tools?.some(({ name }) => isWorkPoolTool(name))).toBe(false);
              }
              yield { type: "done", text: "" };
              return;
            }
            expect(request.runId).toBe(assigned.id);
            expect(JSON.stringify(request.history)).not.toContain("Unrelated chat fixture");
            const { listed } = partitionRuntimeTools(request.tools ?? []);
            expect(listed).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ name: "work_pool_comment" }),
                expect.objectContaining({
                  name: "work_pool_move",
                  inputSchema: expect.objectContaining({
                    properties: expect.objectContaining({
                      stage: {
                        type: "string",
                        enum: Object.values(stages).filter((stage) => stage !== stages.review),
                      },
                    }),
                  }),
                }),
              ]),
            );
            if (!resumed) {
              yield { type: "ask", text: "Which fixture should I review?" };
              return;
            }
            expect(request.prompt).toContain("Use the blue fixture");
            const execute = request.executeTool!;
            expect(await execute("work_pool_claim", {}, "claim-answer")).toEqual({
              owner: "Review",
            });
            expect(
              await execute(
                "work_pool_comment",
                { body: "Reviewed the blue fixture" },
                "comment-answer",
              ),
            ).toEqual({ commented: true });
            expect(
              await execute(
                "work_pool_move",
                { stage: stages.decision, body: "Blue fixture verified" },
                "move-answer",
              ),
            ).toEqual({ stage: stages.decision, owner: null });
            yield { type: "done", text: "" };
          },
        },
        workPool: work,
        jobs,
        home: new LocalAgentHomeStore(dataDir),
        dataDir,
        sandbox: new FakeSandboxProvider(),
        memory: {
          describe: () => ({
            id: "fixture",
            contractVersion: "1",
            adapterVersion: "1",
            capabilities: {} as never,
          }),
          read: async () => ({ documents: [] }),
          search: async () => [],
          commit: vi.fn(),
          commitWithOutcome: vi.fn(),
          readCommitReceipt: vi.fn(),
          exportMarkdown: vi.fn(),
          importMarkdown: vi.fn(),
        },
        memoryProviders: { resolve: async () => null },
        secrets: [],
        secretStore: new EncryptedSecretStore("synthetic-work-pool-fixture"),
        deploymentModelConfigured: true,
      });
      vi.stubEnv("PI_DEFAULT_PROVIDER", "local");
      vi.stubEnv("PI_DEFAULT_MODEL", "fixture-model");
      try {
        const continueAssigned = () =>
          runAsTenant({ spaceId, userId }, () =>
            executor.continueRun(assigned.id, "executor-worker"),
          );
        await continueAssigned().catch(async (error) => {
          const failure = await prisma.attempt.findFirst({
            where: { runId: assigned.id },
            orderBy: { fence: "desc" },
            select: { error: true },
          });
          throw new Error(failure?.error ?? String(error));
        });
        expect((await runFor("answered"))?.run?.status).toBe("waiting_input");
        expect(await makePool().tick()).toBe(0);
        const card = await prisma.message.findFirstOrThrow({ where: { runId: assigned.id } });
        expect(
          await answerRunInput(prisma, {
            spaceId,
            threadId: assigned.threadId,
            runId: assigned.id,
            messageId: card.id,
            answeredByUserId: userId,
            answer: "Use the blue fixture",
          }),
        ).toBe(true);
        expect((await runFor("answered"))?.run?.status).toBe("queued");
        expect(await makePool().tick()).toBe(0);
        resumed = true;
        await continueAssigned();
        expect((await runFor("answered"))?.run?.status).toBe("completed");
        expect(answeredItem.owner).toBeNull();
        expect(answeredItem.stage.name).toBe(stages.decision);
        expect(answeredItem.content.comments.nodes.map(({ body }) => body)).toEqual([
          "Reproduction notes",
          expect.stringContaining("Reviewed the blue fixture"),
          expect.stringContaining("Blue fixture verified"),
        ]);
      } finally {
        vi.unstubAllEnvs();
      }

      const exhausted = item("exhausted", stages.review);
      items.push(exhausted);
      expect(await work.tick()).toBe(1);
      const initial = (await runFor("exhausted"))!.run!;
      const initialDispatch = (await runFor("exhausted"))!;
      const oldScope = createHash("sha256")
        .update(
          JSON.stringify([
            initialDispatch.poolId,
            initialDispatch.itemId,
            { spaceId, botId: initial.botId, userId, threadId: initial.threadId },
            initialDispatch.revision,
          ]),
        )
        .digest("hex");
      await prisma.run.update({ where: { id: initial.id }, data: { workPoolScope: oldScope } });
      async function answerFixture(
        text: string,
        marked: boolean,
        answeredByUserId = userId,
        kind: "ordinary" | "secret" | "approval" = "ordinary",
      ) {
        const leased = await lease(initial.id);
        const attempt = await prisma.attempt.create({
          data: { runId: initial.id, fence: leased.fence, status: "running" },
        });
        const approval =
          kind === "approval"
            ? await prisma.externalEffect.create({
                data: {
                  runId: initial.id,
                  spaceId,
                  idempotencyKey: randomUUID(),
                  kind: "read_file",
                  status: "intended",
                  request: {},
                },
              })
            : null;
        expect(
          await pauseRunForInput(prisma, {
            runId: initial.id,
            threadId: initial.threadId,
            botId: initial.botId,
            spaceId,
            attemptId: attempt.id,
            leaseOwner: leased.workerId,
            leaseFence: leased.fence,
            blocks: [
              {
                kind: "ask",
                text:
                  kind === "ordinary" ? "What is the fixture label?" : `Protected ${kind} fixture`,
                status: "pending",
                ...(kind === "secret" && { input: "secret" }),
                ...(approval && {
                  approvalEffectId: approval.id,
                  actions: [
                    { id: "allow", label: "Allow" },
                    { id: "deny", label: "Deny" },
                  ],
                }),
              },
            ],
            workPoolQuestion: marked,
          }),
        ).toBe(true);
        const card = await prisma.message.findFirstOrThrow({
          where: { runId: initial.id },
          orderBy: { seq: "desc" },
        });
        expect(
          await answerRunInput(
            prisma,
            {
              spaceId,
              threadId: initial.threadId,
              runId: initial.id,
              messageId: card.id,
              answeredByUserId,
              answer: text,
            },
            undefined,
            kind === "secret" ? { store: vi.fn(async () => undefined) } : undefined,
          ),
        ).toBe(true);
      }
      await answerFixture("Legacy answer without provenance", false);
      await answerFixture("Other member's fixture answer", true, otherUserId);
      await answerFixture("synthetic-only", false, userId, "secret");
      await answerFixture("deny", false, userId, "approval");
      await answerFixture("Retain this fixture label", true);
      const pendingBinding = await recordT3ThreadBinding(
        { prisma, jobs },
        {
          spaceId,
          userId,
          botId: initial.botId,
          threadId: initial.threadId,
          serverId: "fixture-server",
          workPoolRunId: initial.id,
          pullRequestKey: "github.com/fixture/repo#1",
          toolName: "t3_thread_launch",
          args: {},
          result: { threadId: "fixture-in-flight", runId: "executor-in-flight" },
        },
      );
      expect(pendingBinding).toBeTruthy();
      await prisma.run.update({ where: { id: initial.id }, data: { status: "completed" } });
      expect(await makePool().tick()).toBe(0);
      expect(await runFor("exhausted")).toMatchObject({ runId: initial.id, redispatches: 0 });
      await prisma.t3ThreadBinding.update({
        where: { id: pendingBinding! },
        data: { watching: false, stoppedAt: new Date() },
      });
      for (const count of [1, 2]) {
        const attempt = (await runFor("exhausted"))!.runId!;
        await prisma.run.update({ where: { id: attempt }, data: { status: "failed" } });
        const queued = await Promise.all([work.tick(), makePool().tick()]);
        expect(queued.reduce((sum, value) => sum + value, 0)).toBe(1);
        const retry = (await runFor("exhausted"))!;
        expect(retry.redispatches).toBe(count);
        expect(retry.run?.task.prompt).toContain("Retain this fixture label");
        expect(retry.run?.task.prompt).not.toMatch(
          /Legacy answer|Other member|Use the blue fixture|Unrelated chat|Protected (secret|approval)|synthetic-only/,
        );
        if (count === 1) {
          const scope = {
            spaceId,
            userId,
            botId: initial.botId,
            serverId: "fixture-server",
            pullRequestKey: "github.com/fixture/repo#1",
            workPoolRunId: retry.runId!,
          };
          expect(await findPullRequestReviewThread(prisma, scope)).toMatchObject({
            t3ThreadId: "fixture-in-flight",
          });
          expect(
            await recordT3ThreadBinding(
              { prisma, jobs },
              {
                ...scope,
                threadId: initial.threadId,
                toolName: "t3_thread_send",
                args: { threadId: "fixture-in-flight" },
                result: { threadId: "fixture-in-flight", runId: "reused-t3" },
              },
            ),
          ).toBe(pendingBinding);
          await prisma.run.update({ where: { id: retry.runId! }, data: { status: "completed" } });
          expect(await makePool().tick()).toBe(0);
          expect(
            await applyT3Observation(t3Deps, pendingBinding!, {
              source: "read",
              status: "completed",
              latestRunId: "reused-t3",
              activeRunId: null,
              pending: null,
              latestMessage: null,
            }),
          ).toMatchObject({ woke: true });
          const rebound = await prisma.t3ThreadBinding.findUniqueOrThrow({
            where: { id: pendingBinding! },
          });
          expect(rebound.workPoolRunId).toBe(retry.runId);
          expect(await makePool().tick()).toBe(0);
          const carrier = await prisma.run.findUniqueOrThrow({
            where: {
              spaceId_clientNonce: {
                spaceId,
                clientNonce: t3WakeNonce(rebound.id, "terminal:reused-t3"),
              },
            },
          });
          expect(carrier.workPoolSourceRunId).toBe(retry.runId);
          const wake = await lease(carrier.id);
          expect(await work.describeAssignment(wake, rebound.id)).toMatchObject({
            runId: retry.runId,
          });
          // Once the T3 binding closes, the run is no longer bound to that dispatch, but the
          // configured role Bot still retains regular work_pool_* access with explicit itemId.
          await prisma.t3ThreadBinding.update({
            where: { id: rebound.id },
            data: { watching: false, wakeKey: null, wakeRunId: null },
          });
          expect(await work.continuationRunId(wake, rebound.id)).toBeUndefined();
          expect(await work.describeAssignment(wake, rebound.id)).toMatchObject({
            moveTargets: expect.arrayContaining([stages.testing]),
          });
          expect((await work.describeAssignment(wake, rebound.id))?.runId).toBeUndefined();
          expect(await work.tool(wake, "work_pool_read", {}, rebound.id)).toMatchObject({
            error: expect.stringContaining("itemId"),
          });
          await prisma.run.update({ where: { id: wake.id }, data: { status: "completed" } });
        }
      }
      await prisma.run.update({
        where: { id: (await runFor("exhausted"))!.runId! },
        data: { status: "completed" },
      });
      listAvailable = false;
      await expect(work.tick()).rejects.toMatchObject({ status: 503 });
      expect(exhausted.content.comments.nodes).toHaveLength(1);
      listAvailable = true;
      noticeRateLimited = true;
      expect(await work.tick()).toBe(0);
      expect(exhausted.content.comments.nodes).toHaveLength(1);
      expect(await runFor("exhausted")).toMatchObject({ noticed: false, pendingWrite: null });
      noticeRateLimited = false;
      loseCommentResponse = true;
      expect(await makePool().tick()).toBe(0);
      expect(await work.tick()).toBe(0);
      expect((await runFor("exhausted"))?.redispatches).toBe(2);
      expect(
        exhausted.content.comments.nodes.filter(({ body }) => body.includes("two retries")),
      ).toHaveLength(1);
      loseCommentResponse = false;
      await expect(makePool().tick()).resolves.toBe(0);
      addComment(exhausted, "A meaningful new revision");
      expect(await work.tick()).toBe(1);
      expect(await runFor("exhausted")).toMatchObject({ redispatches: 0, noticed: false });
      expect((await runFor("exhausted"))?.run?.task.prompt).toContain("Retain this fixture label");

      let current = await lease((await runFor("exhausted"))!.runId!);
      await prisma.run.update({ where: { id: current.id }, data: { leaseExpiresAt: new Date(0) } });
      expect(await work.tool(current, "work_pool_claim", {})).toHaveProperty("error");
      expect(exhausted.owner).toBeNull();
      await lease(current.id);
      rejectClaim = true;
      expect(await work.tool(current, "work_pool_claim", {})).toHaveProperty("error");
      expect(await runFor("exhausted")).toMatchObject({ pendingWrite: null, progressed: false });
      rejectClaim = false;
      slowClaim = true;
      expect(await work.tool(current, "work_pool_claim", {})).toEqual({ owner: "Review" });
      slowClaim = false;
      await prisma.run.update({ where: { id: current.id }, data: { status: "completed" } });
      addComment(exhausted, "Follow-up after the first confirmed claim");
      expect(await work.tick()).toBe(1);
      current = await lease((await runFor("exhausted"))!.runId!);
      expect(await work.tool(current, "work_pool_claim", {})).toEqual({ owner: "Review" });
      expect(
        await work.tool(current, "work_pool_move", { stage: stages.review, body: "Invalid" }),
      ).toMatchObject({
        stages: Object.values(stages).filter((stage) => stage !== stages.review),
      });
      loseCommentResponse = loseOwnerResponse = true;
      writes.length = 0;
      expect(
        await work.tool(current, "work_pool_move", {
          stage: stages.decision,
          body: "Lost receipts",
        }),
      ).toMatchObject({ status: "needs_verification" });
      expect(writes).toEqual(["comment", "release"]);
      expect(exhausted.stage.name).toBe(stages.review);
      expect(exhausted.owner).toBeNull();
      expect(
        await makePool().tool(current, "work_pool_comment", { body: "Old stage" }),
      ).toMatchObject({ status: "needs_verification" });
      expect(writes).toHaveLength(2);
      expect(await runFor("exhausted")).toMatchObject({ progressed: false });
      expect(await work.tool(current, "work_pool_read", {})).toMatchObject({
        status: "needs_verification",
        stage: stages.review,
        owner: null,
      });
      await prisma.run.update({ where: { id: current.id }, data: { status: "completed" } });
      expect(await makePool().tick()).toBe(0);
      loseCommentResponse = loseOwnerResponse = false;

      const partial = item("partial", stages.review);
      items.push(partial);
      expect(await work.tick()).toBe(1);
      const partiallyMoved = await lease((await runFor("partial"))!.runId!);
      expect(await work.tool(partiallyMoved, "work_pool_claim", {})).toEqual({ owner: "Review" });
      stageWriteUnavailable = true;
      expect(
        await work.tool(partiallyMoved, "work_pool_move", {
          stage: stages.decision,
          body: "Partial handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      expect(partial.owner).toBeNull();
      expect(partial.stage.name).toBe(stages.review);
      stageWriteUnavailable = false;
      await prisma.run.update({ where: { id: partiallyMoved.id }, data: { status: "completed" } });
      expect(await makePool().tick()).toBe(0);
      expect(await runFor("partial")).toMatchObject({
        runId: partiallyMoved.id,
        pendingWrite: { step: "stage" },
      });
      expect(
        partial.content.comments.nodes.filter(({ body }) => body.includes("Partial handoff")),
      ).toHaveLength(1);
      partial.content.timelineItems.nodes.push({
        id: "human-reopen",
        actor: { __typename: "User", login: "fixture-owner" },
      });
      expect(await makePool().tick()).toBe(1);
      expect(await runFor("partial")).toMatchObject({
        redispatches: 0,
        pendingWrite: null,
        reopenId: "human-reopen",
      });

      const changed = item("changed", stages.review);
      items.push(changed);
      expect(await work.tick()).toBe(1);
      const concurrent = await lease((await runFor("changed"))!.runId!);
      expect(await work.tool(concurrent, "work_pool_claim", {})).toEqual({ owner: "Review" });
      onComment = () => {
        changed.owner = { text: "Human owner" };
      };
      writes.length = 0;
      const conflictNotices = async () =>
        (
          await prisma.message.findMany({
            where: { threadId: concurrent.threadId, role: "system" },
            select: { blocks: true },
          })
        ).filter(({ blocks }) => JSON.stringify(blocks).includes(changed.content.url)).length;
      const noticesBeforeConflict = await conflictNotices();
      const concurrentMove = {
        stage: stages.decision,
        body: "Concurrent edit",
      };
      // The owner changed after the comparison: stop before clearing it or moving the stage.
      expect(await work.tool(concurrent, "work_pool_move", concurrentMove)).toMatchObject({
        status: "manual_review",
      });
      onComment = undefined;
      expect(changed.owner?.text).toBe("Human owner");
      expect(changed.stage.name).toBe(stages.review);
      expect(writes).toEqual(["comment"]);
      expect(await runFor("changed")).toMatchObject({ pendingWrite: { conflict: true } });
      expect(await work.tool(concurrent, "work_pool_move", concurrentMove)).toMatchObject({
        status: "needs_verification",
      });
      expect(writes).toEqual(["comment"]);
      expect(await conflictNotices()).toBe(noticesBeforeConflict + 1);

      const noStageReceipt = item("unconfirmed-stage", stages.review);
      items.push(noStageReceipt);
      await prisma.run.update({ where: { id: concurrent.id }, data: { status: "completed" } });
      expect(await work.tick()).toBe(1);
      const moving = await lease((await runFor("unconfirmed-stage"))!.runId!);
      expect(await work.tool(moving, "work_pool_claim", {})).toEqual({ owner: "Review" });
      loseStageResponse = true;
      expect(
        await work.tool(moving, "work_pool_move", {
          stage: stages.decision,
          body: "Stage effect observed",
        }),
      ).toMatchObject({
        status: "needs_verification",
      });
      loseStageResponse = false;
      expect(noStageReceipt.stage.name).toBe(stages.decision);
      expect(await makePool().tick()).toBe(0);
      expect(await runFor("unconfirmed-stage")).toMatchObject({ pendingWrite: { step: "stage" } });

      const reassigned = item("reassigned-after-clear", stages.review);
      items.push(reassigned);
      expect(await work.tick()).toBe(1);
      const reassignedRun = await lease((await runFor(reassigned.id))!.runId!);
      expect(await work.tool(reassignedRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      afterOwnerReceipt = () => {
        reassigned.owner = { text: "Human picked up the item" };
      };
      writes.length = 0;
      expect(
        await work.tool(reassignedRun, "work_pool_move", {
          stage: stages.decision,
          body: "Receipt then edit",
        }),
      ).toMatchObject({
        // The read-back after clearing the owner saw the human edit, so the stage stays put.
        status: "manual_review",
      });
      afterOwnerReceipt = undefined;
      expect(writes).toEqual(["comment", "release"]);
      expect(reassigned.owner?.text).toBe("Human picked up the item");
      expect(reassigned.stage.name).toBe(stages.review);
      expect(await runFor(reassigned.id)).toMatchObject({
        pendingWrite: { step: "clear_owner", conflict: true },
      });

      const legacy = item("legacy", stages.development);
      items.push(legacy);
      expect(await work.tick()).toBe(1);
      const legacyRun = (await runFor("legacy"))!.runId!;
      await prisma.workPoolDispatch.update({
        where: { runId: legacyRun },
        data: { spaceId: null, userId: null, revision: "previous-format" },
      });
      await prisma.run.update({
        where: { id: legacyRun },
        data: { status: "completed", workPoolScope: null },
      });
      await prisma.run.delete({ where: { id: legacyRun } });
      expect(await makePool().tick()).toBe(0);
      expect(await makePool().tick()).toBe(0);
      expect(await runFor("legacy")).toMatchObject({
        runId: null,
        progressed: false,
        redispatches: 0,
      });
      addComment(legacy, "Fresh fixture input");
      expect(await work.tick()).toBe(1);
      expect((await runFor("legacy"))?.runId).not.toBe(legacyRun);

      const unownedLegacy = item("unknown-attribution", stages.development);
      items.push(unownedLegacy);
      await prisma.workPoolDispatch.create({
        data: {
          poolId: initialDispatch.poolId,
          itemId: unownedLegacy.id,
          revision: "previous-format",
          stage: stages.development,
          stageVersion: "stage-unknown-attribution:first",
          botId: randomUUID(),
          botName: "Coding",
        },
      });
      addComment(unownedLegacy, "Changed without verifiable prior ownership");
      expect(await makePool().tick()).toBe(0);
      expect(await runFor(unownedLegacy.id)).toMatchObject({ spaceId: null, runId: null });

      await prisma.run.updateMany({ where: { spaceId }, data: { status: "completed" } });
      const reportItem = item("bot-message-report", stages.review);
      items.splice(0, items.length, reportItem);
      expect(await work.tick()).toBe(1);
      messageRootId = (await runFor(reportItem.id))!.runId!;
      reportBotId = (await prisma.bot.findFirstOrThrow({ where: { spaceId, name: "Testing" } })).id;
      const otherComputer = await prisma.computer.create({
        data: { spaceId, userId, kind: "fake", scopeKey: randomUUID(), homeKey: randomUUID() },
      });
      otherBotId = (
        await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name: "Outside the work pool",
            color: "slate",
            computerId: otherComputer.id,
            thread: { create: { spaceId, userId } },
          },
        })
      ).id;
      vi.stubEnv("PI_DEFAULT_PROVIDER", "local");
      vi.stubEnv("PI_DEFAULT_MODEL", "fixture-model");
      const continueFixture = (id: string) =>
        runAsTenant({ spaceId, userId }, () => executor.continueRun(id, "executor-worker"));
      try {
        await continueFixture(messageRootId);
        const peer = await prisma.run.findFirstOrThrow({
          where: { parentRunId: messageRootId, botId: reportBotId },
        });
        expect(peer).toMatchObject({
          origin: "bot_peer",
          trigger: "bot_message",
          workPoolMessageRootId: messageRootId,
        });
        expect(await makePool().tick()).toBe(0);
        const outsider = await prisma.run.findFirstOrThrow({
          where: { parentRunId: messageRootId, botId: otherBotId },
        });
        expect(outsider).toMatchObject({
          workPoolMessageRootId: null,
          workPoolReportStatus: "unavailable",
        });
        const unleased = { ...peer, workerId: "executor-worker", fence: 0 };
        expect(
          await work.tool(unleased, "work_pool_comment", { body: "Unleased fixture request" }),
        ).toMatchObject({ error: "This run has no current work pool assignment" });
        await continueFixture(peer.id);
        await continueFixture(outsider.id);
        expect(await prisma.run.findUniqueOrThrow({ where: { id: peer.id } })).toMatchObject({
          workPoolReportStatus: "posted",
        });
        expect(
          reportItem.content.comments.nodes.filter(({ body }) =>
            body.includes("Independent fixture report"),
          ),
        ).toHaveLength(1);
        expect(reportItem.stage.name).toBe(stages.review);
        expect(
          await prisma.message.findFirst({
            where: {
              role: "bot",
              runId: outsider.id,
              blocks: {
                array_contains: [
                  { kind: "text", text: "Work pool report unavailable for this Bot request." },
                ],
              },
            },
          }),
        ).not.toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }

      // GitHub placement stays automatic: a fresh pool offers every other stage and claims.
      const reportRun = await lease(messageRootId);
      const automatic = makePool();
      const otherStages = Object.values(stages).filter((stage) => stage !== stages.review);
      writes.length = 0;
      expect(await automatic.describeAssignment(reportRun)).toMatchObject({
        moveTargets: otherStages,
      });
      expect(await automatic.tool(reportRun, "work_pool_read", {})).toMatchObject({
        stage: stages.review,
        moveTargets: otherStages,
      });
      expect(await automatic.tool(reportRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      expect(
        await automatic.tool(reportRun, "work_pool_comment", { body: "Append-only progress" }),
      ).toEqual({ commented: true });
      expect(writes).toEqual(["claim", "comment"]);
      reportItem.owner = null;

      const slowItem = item("slow-handoff", stages.review);
      items.splice(0, items.length, slowItem);
      for (let index = 2; index <= 6; index++)
        addComment(slowItem, `Ordinary fixture comment ${index}`);
      expect(await work.tick()).toBe(1);
      const slowRun = await lease((await runFor(slowItem.id))!.runId!);
      expect(await work.tool(slowRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      let elapsed = 0;
      const timeouts: { controller: AbortController; due: number }[] = [];
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        timeouts.push({ controller, due: elapsed + ms });
        return controller.signal;
      });
      simulatedRequest = () => {
        elapsed += 25_000;
        for (const { controller, due } of timeouts) {
          if (elapsed >= due)
            controller.abort(new DOMException("Fixture deadline", "TimeoutError"));
        }
      };
      let readsAfterClear = 0;
      afterOwnerReceipt = () => {
        beforeItemRead = async () => {
          if (++readsAfterClear === 2) {
            beforeItemRead = undefined;
            failItemReads = 3;
          }
        };
      };
      const handoffArgs = { stage: stages.decision, body: "Slow fixture handoff" };
      try {
        writes.length = 0;
        expect(await work.tool(slowRun, "work_pool_move", handoffArgs)).toMatchObject({
          status: "retryable",
        });
        expect(await runFor(slowItem.id)).toMatchObject({
          pendingWrite: { step: "clear_owner", ready: { owner: null } },
        });
        expect(writes).toEqual(["comment", "release"]);
        expect(
          await makePool().tool(await lease(slowRun.id), "work_pool_move", handoffArgs),
        ).toEqual({
          stage: stages.decision,
          owner: null,
        });
        expect(writes).toEqual(["comment", "release", "stage"]);
        expect(elapsed).toBeGreaterThanOrEqual(450_000);
      } finally {
        timeout.mockRestore();
        simulatedRequest = undefined;
        beforeItemRead = undefined;
        afterOwnerReceipt = undefined;
      }

      const changedComment = item("missing-handoff-comment", stages.review);
      items.splice(0, items.length, changedComment);
      expect(await work.tick()).toBe(1);
      const missingRun = await lease((await runFor(changedComment.id))!.runId!);
      expect(await work.tool(missingRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      afterOwnerReceipt = () => {
        changedComment.content.comments.nodes.pop();
      };
      writes.length = 0;
      expect(
        await work.tool(missingRun, "work_pool_move", {
          stage: stages.decision,
          body: "Will be removed",
        }),
      ).toMatchObject({
        status: "manual_review",
        error: expect.stringContaining("comment is missing"),
      });
      expect(writes).toEqual(["comment", "release"]);
      expect(changedComment.stage.name).toBe(stages.review);
      afterOwnerReceipt = undefined;

      const dispatch = async (entry: ReturnType<typeof item>) => {
        items.splice(0, items.length, entry);
        expect(await makePool().tick()).toBe(1);
        return lease((await runFor(entry.id))!.runId!);
      };
      const finish = async (id: string) => {
        await prisma.run.update({ where: { id }, data: { status: "completed" } });
      };
      // Comments need a claim. Forget the claim's progress so each case shows what the comment did.
      const claimWithoutProgress = async (
        run: Awaited<ReturnType<typeof lease>>,
        entry: ReturnType<typeof item>,
      ) => {
        expect(await work.tool(run, "work_pool_claim", {})).toEqual({ owner: "Review" });
        await prisma.workPoolDispatch.update({
          where: { poolId_itemId: { poolId: `${config.organization}/1`, itemId: entry.id } },
          data: { progressed: false },
        });
      };
      const noticesWith = (threadId: string, snippet: string) =>
        prisma.message
          .findMany({ where: { threadId, role: "system" }, select: { blocks: true } })
          .then((messages) =>
            messages.filter(({ blocks }) => JSON.stringify(blocks).includes(snippet)),
          );

      const stopped = item("stopped-after-clear", stages.review);
      const stoppedRun = await dispatch(stopped);
      expect(await makePool().tool(stoppedRun, "work_pool_read", {})).not.toHaveProperty("status");
      expect(await work.tool(stoppedRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      afterOwnerReceipt = () => {
        let readsAfterClear = 0;
        beforeItemRead = async () => {
          if (++readsAfterClear === 2) {
            beforeItemRead = undefined;
            failItemReads = 3;
          }
        };
      };
      writes.length = 0;
      const stoppedMove = await work.tool(stoppedRun, "work_pool_move", {
        stage: stages.decision,
        body: "Stopped partial handoff",
      });
      afterOwnerReceipt = undefined;
      expect(stoppedMove).toMatchObject({ status: "retryable" });
      expect(await runFor(stopped.id)).toMatchObject({
        pendingWrite: { step: "clear_owner", ready: { owner: null }, retryAttempts: 1 },
      });
      await finish(stoppedRun.id);
      await prisma.run.delete({ where: { id: stoppedRun.id } });
      expect(await Promise.all([makePool().tick(), makePool().tick()])).toEqual([0, 0]);
      expect(await makePool().tick()).toBe(0);
      // During the 60s outbox backoff window, no manual-review stall notice is emitted yet.
      const stoppedDispatch = await runFor(stopped.id);
      expect(stoppedDispatch?.pendingWrite).toMatchObject({
        step: "clear_owner",
        retryAttempts: 1,
        nextRetryAt: expect.any(String),
      });
      expect(
        await noticesWith(stoppedRun.threadId, "owner field was cleared and verified"),
      ).toHaveLength(0);
      expect(writes).toEqual(["comment", "release"]);
      expect(stopped).toMatchObject({ owner: null, stage: { name: stages.review } });

      const rejected = item("ordinary-comment-rejected", stages.review);
      const rejectedRun = await dispatch(rejected);
      await claimWithoutProgress(rejectedRun, rejected);
      rejectComment = true;
      const denied = await makePool().tool(rejectedRun, "work_pool_comment", {
        body: "Private fixture comment text",
      });
      expect.soft(denied).toEqual({
        error: "GitHub rejected the work pool comment",
        status: "rejected",
      });
      expect(JSON.stringify(denied)).not.toContain(fakeToken);
      expect
        .soft(await runFor(rejected.id))
        .toMatchObject({ pendingWrite: null, progressed: false });
      await finish(rejectedRun.id);
      await makePool().tick();
      expect.soft(await runFor(rejected.id)).toMatchObject({ redispatches: 1 });

      const later = item("ordinary-comment-rejected-read-failed", stages.review);
      const laterRun = await dispatch(later);
      await claimWithoutProgress(laterRun, later);
      onComment = () => {
        failItemReads = 3;
      };
      expect(
        await makePool().tool(laterRun, "work_pool_comment", { body: "Retry readback" }),
      ).toMatchObject({ status: "needs_verification" });
      onComment = undefined;
      expect.soft(await runFor(later.id)).toMatchObject({
        pendingWrite: { step: "comment", rejectedComment: true },
        progressed: false,
      });
      await finish(laterRun.id);
      writes.length = 0;
      await makePool().tick();
      await makePool().tick();
      expect.soft(await runFor(later.id)).toMatchObject({ pendingWrite: null, redispatches: 1 });
      expect(writes).toEqual([]);

      const marked = item("ordinary-comment-confirmed-marker", stages.review);
      const markedRun = await dispatch(marked);
      await claimWithoutProgress(markedRun, marked);
      keepRejectedMarker = true;
      expect(
        await makePool().tool(markedRun, "work_pool_comment", { body: "Has a marker" }),
      ).toEqual({ commented: true });
      expect(await runFor(marked.id)).toMatchObject({ pendingWrite: null, progressed: true });
      keepRejectedMarker = false;

      const changedPlacement = item("ordinary-comment-rejected-owner-changed", stages.review);
      const changedPlacementRun = await dispatch(changedPlacement);
      await claimWithoutProgress(changedPlacementRun, changedPlacement);
      onComment = () => {
        changedPlacement.owner = { text: "Human fixture owner" };
      };
      expect(
        await makePool().tool(changedPlacementRun, "work_pool_comment", {
          body: "Changed owner",
        }),
      ).toMatchObject({ status: "manual_review" });
      onComment = undefined;
      rejectComment = false;
      await finish(changedPlacementRun.id);
      expect(await makePool().tick()).toBe(0);
      expect(await runFor(changedPlacement.id)).toMatchObject({
        pendingWrite: { step: "comment", conflict: true },
        redispatches: 0,
      });

      const unknownComment = item("ordinary-comment-no-response", stages.review);
      const unknownCommentRun = await dispatch(unknownComment);
      await claimWithoutProgress(unknownCommentRun, unknownComment);
      loseCommentWithoutMarker = true;
      writes.length = 0;
      expect(
        await makePool().tool(unknownCommentRun, "work_pool_comment", { body: "No receipt" }),
      ).toMatchObject({ status: "needs_verification" });
      loseCommentWithoutMarker = false;
      await finish(unknownCommentRun.id);
      expect(await makePool().tick()).toBe(0);
      expect(await makePool().tick()).toBe(0);
      expect(await runFor(unknownComment.id)).toMatchObject({
        pendingWrite: { step: "comment" },
        redispatches: 0,
      });
      expect((await runFor(unknownComment.id))?.pendingWrite).not.toHaveProperty("rejectedComment");
      expect(writes).toEqual(["comment"]);

      const exhaustAfterReading = async (entry: ReturnType<typeof item>) => {
        const first = await dispatch(entry);
        expect(await makePool().tool(first, "work_pool_read", {})).not.toHaveProperty("status");
        for (let retry = 1; retry <= 2; retry++) {
          await finish((await runFor(entry.id))!.runId!);
          expect(await makePool().tick()).toBe(1);
          expect(await runFor(entry.id)).toMatchObject({ redispatches: retry });
        }
        await finish((await runFor(entry.id))!.runId!);
        return first.threadId;
      };
      const exhaustedIssue = item("issue-after-read", stages.review);
      await exhaustAfterReading(exhaustedIssue);
      expect(await Promise.all([makePool().tick(), makePool().tick()])).toEqual([0, 0]);
      expect(await makePool().tick()).toBe(0);
      expect
        .soft(await runFor(exhaustedIssue.id))
        .toMatchObject({ redispatches: 2, noticed: true });
      expect
        .soft(
          exhaustedIssue.content.comments.nodes.filter(({ body }) => body.includes("two retries")),
        )
        .toHaveLength(1);

      const exhaustedDraft = item("draft-after-read", stages.review, "DraftIssue");
      const draftThread = await exhaustAfterReading(exhaustedDraft);
      expect(await makePool().tick()).toBe(0);
      expect(await makePool().tick()).toBe(0);
      // Draft notices are written to the draft body after comparing it, like other comments.
      expect(await noticesWith(draftThread, "I stopped after two retries")).toHaveLength(0);
      expect(exhaustedDraft.content.body.match(/two retries/g)).toHaveLength(1);
      expect
        .soft(await runFor(exhaustedDraft.id))
        .toMatchObject({ redispatches: 2, noticed: true });

      const deniedIssue = item("issue-notice-denied", stages.review);
      const deniedThread = await exhaustAfterReading(deniedIssue);
      rejectComment = true;
      onComment = () => {
        failItemReads = 3;
      };
      expect(await makePool().tick()).toBe(0);
      onComment = undefined;
      expect(await makePool().tick()).toBe(0);
      expect(await makePool().tick()).toBe(0);
      const denialNotices = (await noticesWith(deniedThread, "I stopped after two retries")).filter(
        ({ blocks }) => JSON.stringify(blocks).includes(deniedIssue.content.url),
      );
      expect.soft(denialNotices).toHaveLength(1);
      expect.soft(deniedIssue.content.comments.nodes).toHaveLength(1);
      expect.soft(await runFor(deniedIssue.id)).toMatchObject({
        noticed: true,
        pendingWrite: null,
        redispatches: 2,
      });
      rejectComment = false;

      project.public = true;
      await expect(makePool().tick()).rejects.toThrow("requires a private GitHub Project");
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId: `${config.organization}/1` } });
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
      await prisma.$disconnect();
      await pool.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describePostgres("GitHub Projects work pool delivery", () => {
  it.each(["failure", "success"])("routes work with %s settling first", async (order) => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const config = parseWorkPoolConfig({
      organization: `fixture-${spaceId.slice(0, 8)}`,
      projectNumber: 1,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "fixture/repo": "/checkouts/fixture" },
      intervalSeconds: 1,
    });
    const { stages } = config;
    const fakeToken = "placeholder-fixture-token";
    const project = {
      id: "project",
      url: "https://github.com/orgs/fixture/projects/1",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(stages).map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };
    const item = (
      id: string,
      stage: string,
      kind: "Issue" | "DraftIssue" = "Issue",
      repo = "fixture/repo",
    ) => ({
      id,
      project,
      fullDatabaseId: "1",
      isArchived: false,
      stage: { id: `stage-${id}`, name: stage, updatedAt: "first" },
      owner: null as null | { text: string },
      content: {
        __typename: kind,
        timelineItems: {
          nodes: [] as { id: string; actor: { __typename: string; login: string } }[],
        },
        id: `content-${id}`,
        title: `Title ${id}`,
        body: `Description ${fakeToken}`,
        url: `https://github.com/fixture/repo/issues/${id}`,
        repository: { nameWithOwner: repo },
        comments: {
          totalCount: 1,
          pageInfo: { hasPreviousPage: false, startCursor: null as string | null },
          nodes: [
            {
              id: "first-comment",
              body: "Reproduction notes",
              createdAt: "first",
              updatedAt: "first",
              author: { login: "reporter" },
            },
          ],
        },
      },
    });
    const first = item("first", stages.decision);
    first.content.url = "https://github.com/fixture/repo/issues/1";
    const second = item("second", stages.development);
    const third = item("third", stages.development);
    const draft = item("draft", stages.development, "DraftIssue");
    const unknown = item("unknown", stages.review, "Issue", "fixture/unmapped");
    const held = item("held", stages.development);
    held.owner = { text: "Someone else" };
    const items = [first, second, third, draft, unknown, held];
    const writes: string[] = [];
    const pullRequests = {
      21: { id: "pr-21", comments: { nodes: [] as { body: string; url: string }[] } },
      22: { id: "pr-22", comments: { nodes: [] as { body: string; url: string }[] } },
    };
    function pullRequestCommentPage(
      all: (typeof pullRequests)[21]["comments"]["nodes"],
      end: number,
      size: number,
    ) {
      const start = Math.max(0, end - size);
      return {
        nodes: all.slice(start, end),
        pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
      };
    }
    const pagedCursors: string[] = [];
    const pullRequestCursors: string[] = [];
    let denyEarlierCommentRead = false;
    let denyPullRequestWrite = false;
    function addComment(entry: ReturnType<typeof item>, body: string) {
      const { comments } = entry.content;
      comments.totalCount++;
      comments.nodes.push({
        id: `comment-${comments.totalCount}`,
        body,
        createdAt: "later",
        updatedAt: "later",
        author: { login: "integration" },
      });
    }
    const fakeGitHub: typeof fetch = async (url, request) => {
      expect(url).toBe("https://api.github.com/graphql");
      expect(new Headers(request?.headers).get("authorization") === `Bearer ${fakeToken}`).toBe(
        true,
      );
      expect(request?.redirect).toBe("error");
      const { query, variables } = JSON.parse(String(request?.body));
      const { input } = variables;
      switch (query.match(/(?:query|mutation) (\w+)/)?.[1]) {
        case "WorkPoolItems": {
          const next = !variables.cursor;
          const nodes = next ? items.slice(0, 2) : items.slice(2);
          const pageInfo = { hasNextPage: next, endCursor: next ? "next" : null };
          return Response.json({
            data: { organization: { projectV2: { ...project, items: { nodes, pageInfo } } } },
          });
        }
        case "WorkPoolProject":
          return Response.json({ data: { organization: { projectV2: project } } });
        case "WorkPoolItem":
          return Response.json({ data: { node: items.find(({ id }) => id === variables.id) } });
        case "WorkPoolEarlierComments": {
          if (variables.id === pullRequests[21].id) {
            pullRequestCursors.push(variables.before);
            if (denyEarlierCommentRead) return Response.json({ errors: [{ message: fakeToken }] });
            const comments = pullRequestCommentPage(
              pullRequests[21].comments.nodes,
              Number(variables.before),
              100,
            );
            return Response.json({ data: { node: { comments } } });
          }
          expect(variables.id).toBe(first.content.id);
          pagedCursors.push(variables.before);
          const hasPreviousPage = variables.before === "recent";
          const nodes = hasPreviousPage
            ? [{ body: "Earlier discussion" }]
            : [
                {
                  body: "Patch: <a href='https://github.com/Fixture/Repo/pull/22/changes#discussion'>Changes</a>",
                },
              ];
          return Response.json({
            data: {
              node: {
                comments: {
                  nodes,
                  pageInfo: {
                    hasPreviousPage,
                    startCursor: hasPreviousPage ? "earlier" : null,
                  },
                },
              },
            },
          });
        }
        case "WorkPoolPullRequest": {
          expect(variables).toMatchObject({ owner: "fixture", name: "repo" });
          const pullRequest = pullRequests[variables.number as keyof typeof pullRequests];
          return Response.json({
            data: {
              repository: {
                nameWithOwner: "fixture/repo",
                pullRequest: pullRequest
                  ? {
                      id: pullRequest.id,
                      comments: pullRequestCommentPage(
                        pullRequest.comments.nodes,
                        pullRequest.comments.nodes.length,
                        5,
                      ),
                    }
                  : null,
              },
            },
          });
        }
        case "WorkPoolUpdateField": {
          const entry = items.find(({ id }) => id === input.itemId)!;
          if (input.fieldId === "owner") {
            writes.push("claim");
            entry.owner = input.value;
          } else {
            writes.push("stage");
            entry.stage = {
              ...entry.stage,
              name: input.value.singleSelectOptionId,
              updatedAt: "moved",
            };
          }
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
        }
        case "WorkPoolClearOwner": {
          writes.push("release");
          const entry = items.find(({ id }) => id === input.itemId)!;
          entry.owner = null;
          return Response.json({
            data: { clearProjectV2ItemFieldValue: { projectV2Item: entry } },
          });
        }
        case "WorkPoolAddComment": {
          const pullRequest = Object.values(pullRequests).find(({ id }) => id === input.subjectId);
          if (pullRequest) {
            if (denyPullRequestWrite)
              return Response.json({ errors: [{ type: "FORBIDDEN", message: fakeToken }] });
            const number = pullRequest.id.slice(3);
            const commentId = Number(number) + pullRequest.comments.nodes.length;
            const url = `https://github.com/fixture/repo/pull/${number}#issuecomment-${commentId}`;
            writes.push("pr-comment");
            pullRequest.comments.nodes.push({ body: input.body, url });
            return Response.json({
              data: { addComment: { commentEdge: { node: { id: "pr-comment", url } } } },
            });
          }
          writes.push("comment");
          addComment(items.find(({ content }) => content.id === input.subjectId)!, input.body);
          return Response.json({
            data: { addComment: { commentEdge: { node: { id: "comment" } } } },
          });
        }
        case "WorkPoolDraftComment":
          draft.content.body = input.body;
          return Response.json({
            data: { updateProjectV2DraftIssue: { draftIssue: { id: draft.content.id } } },
          });
        default:
          throw new Error("Unexpected operation");
      }
    };
    const jobs = {
      enqueue: vi.fn(async (_job: BackgroundJob) => {}),
      cancel: vi.fn(),
      close: vi.fn(),
    };
    const makePool = () =>
      createWorkPool({
        config,
        prisma,
        jobs,
        events: { notify: vi.fn(async () => {}) },
        provider: new GitHubWorkPool(config, fakeToken, fakeGitHub),
      });
    const work = makePool();
    const runFor = async (id: string) =>
      prisma.workPoolDispatch.findFirst({
        where: { poolId: `${config.organization}/1`, itemId: id },
        include: { run: { include: { task: true } } },
      });
    async function lease(id: string) {
      const run = await prisma.run.update({
        where: { id },
        data: {
          status: "running",
          leaseFence: 1,
          leaseOwner: "fixture-worker",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      return { ...run, workerId: "fixture-worker", fence: 1 };
    }

    try {
      await prisma.user.create({
        data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
      });
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Fixture",
          slug: organizationId,
          createdAt: new Date(),
        },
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
      for (const name of Object.values(config.bots)) {
        await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name,
            color: "slate",
            thread: { create: { spaceId, userId } },
          },
        });
      }
      expect(await work.tick()).toBe(4);
      expect(await runFor("first")).toBeNull();
      const draftRun = (await runFor("draft"))!.run!;
      expect(draftRun.task.prompt).toContain('"checkoutDirectory": null');
      expect((await runFor("draft"))?.botName).toBe("Product");
      expect((await runFor("unknown"))?.botName).toBe("Product");
      expect(await runFor("held")).toBeNull();

      first.stage = {
        ...first.stage,
        name: stages.development,
        updatedAt: "entered-development",
      };
      expect(await work.tick()).toBe(0);
      expect(await runFor("first")).toBeNull();
      const oldSlot = (await runFor("second"))!.runId!;
      const oldRun = await lease(oldSlot);
      expect(await work.tool(oldRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      await prisma.run.update({ where: { id: oldSlot }, data: { status: "completed" } });
      expect(await work.tick()).toBe(0);
      second.owner = null;
      writes.length = 0;
      const resumedProcess = makePool();
      const overlapping = await Promise.all([work.tick(), resumedProcess.tick()]);
      expect(overlapping.reduce((sum, value) => sum + value, 0)).toBe(1);
      const coding = (await runFor("first"))!.run!;
      expect(coding.trigger).toBe(WORK_POOL_TRIGGER);
      expect(coding.workPoolItemUrl).toBe("https://github.com/fixture/repo/issues/1");
      await expect(prisma.event.findFirst({ where: { runId: coding.id } })).resolves.toMatchObject({
        threadId: coding.threadId,
        type: "run.queued",
      });
      expect(coding.task.prompt).toContain("/checkouts/fixture");
      expect(coding.task.prompt).toContain("fixture/repo");
      expect(coding.task.prompt).toContain("Reproduction notes");
      expect(coding.task.prompt).toContain(stages.development);
      expect(coding.task.prompt.includes(fakeToken)).toBe(false);
      expect(jobs.enqueue.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(
        5,
      );

      const codingRun = await lease(coding.id);
      expect(
        await work.tool({ ...codingRun, botId: draftRun.botId }, "work_pool_claim", {}),
      ).toHaveProperty("error");
      expect(
        await work.tool(codingRun, "work_pool_move", { stage: stages.review, body: "Ready" }),
      ).toHaveProperty("error");
      expect(await work.tool(codingRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      expect(first.owner).toEqual({ text: "Coding" });
      const bindingId = (await recordT3ThreadBinding(
        { prisma, jobs },
        {
          spaceId,
          userId,
          botId: coding.botId,
          threadId: coding.threadId,
          serverId: "fixture-server",
          workPoolRunId: coding.id,
          toolName: "t3_thread_launch",
          args: {},
          result: { threadId: "fixture-t3-thread", runId: "executor-run" },
        },
      ))!;
      const attempt = await prisma.attempt.create({
        data: { runId: coding.id, fence: 1, status: "running" },
      });
      await finalizeRun(prisma, {
        spaceId,
        threadId: coding.threadId,
        botId: coding.botId,
        runId: coding.id,
        taskId: coding.taskId,
        attemptId: attempt.id,
        leaseFence: 1,
        leaseOwner: "fixture-worker",
        outcome: "completed",
        blocks: [],
        workPoolFinalText: "Delegated to executor",
      });
      expect(await prisma.message.count({ where: { threadId: coding.threadId } })).toBe(0);
      const t3Deps = {
        prisma,
        jobs,
        events: { append: vi.fn(async () => ({}) as never), notify: vi.fn(async () => {}) },
      };
      const result = await applyT3Observation(t3Deps, bindingId, {
        source: "read",
        status: "completed",
        latestRunId: "executor-run",
        activeRunId: null,
        pending: null,
        latestMessage: null,
      });
      expect(result?.woke).toBe(true);
      const nonce = t3WakeNonce(bindingId, "terminal:executor-run");
      const t3Wake = await prisma.run.findUniqueOrThrow({
        where: { spaceId_clientNonce: { spaceId, clientNonce: nonce } },
      });
      expect(t3Wake).toMatchObject({ trigger: WORK_POOL_TRIGGER, origin: WORK_POOL_TRIGGER });
      expect(isBackgroundRunTrigger(t3Wake.trigger)).toBe(true);
      const trust = createRunTrust(prisma, {
        run: t3Wake,
        sourceMessage: null,
        ownerStartedRun: false,
        messagingChannelRun: false,
        restored: false,
        connectedProviders: [],
        catalogApprovalMarker: "fixture",
      });
      expect(await trust.mayUseSpaceWebsiteAccess()).toBe(false);
      expect(await trust.loadOwnerWebsiteSites()).toEqual(new Set());
      expect(await loadT3ContinuationContext(prisma, t3Wake)).toEqual({ bindingId });
      const continuing = await lease(t3Wake.id);
      expect(await work.continuationRunId(continuing, bindingId)).toBe(coding.id);
      expect(
        await work.tool(continuing, "work_pool_move", {
          stage: stages.review,
          body: "Ready for review",
        }),
      ).toHaveProperty("error");
      expect(
        await work.tool(
          continuing,
          "work_pool_move",
          { stage: stages.review, body: "Ready for review" },
          bindingId,
        ),
      ).toEqual({ stage: stages.review, owner: null });
      expect(writes).toEqual(["claim", "comment", "release", "stage"]);
      expect(await work.tool(continuing, "work_pool_claim", {}, bindingId)).toHaveProperty("error");
      await expect(prisma.run.findUnique({ where: { id: coding.id } })).resolves.toMatchObject({
        workPoolConclusionMessageId: null,
      });

      // Use the scheduler here so the proof includes waking after a timed poll.
      resumedProcess.start();
      await vi.waitFor(
        async () => {
          const review = await runFor("first");
          expect(review?.botName).toBe("Review");
          expect(review?.run?.task.prompt).toContain("Ready for review");
        },
        { timeout: 2000 },
      );
      await resumedProcess.stop();
      const reviewRun = (await runFor("first"))!.runId!;
      await prisma.run.update({ where: { id: reviewRun }, data: { status: "completed" } });
      // The review ended without progress, so it is offered once more.
      expect(await makePool().tick()).toBe(1);
      expect((await runFor("first"))?.redispatches).toBe(1);
      expect(jobs.enqueue.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(
        8,
      );
      const reviewRetry = (await runFor("first"))!.runId!;
      await prisma.run.update({ where: { id: reviewRetry }, data: { status: "completed" } });
      addComment(first, "New information for the reviewer");
      expect(await makePool().tick()).toBe(1);
      expect((await runFor("first"))!.runId).not.toBe(reviewRun);

      const productRun = await lease(draftRun.id);
      expect(await work.tool(productRun, "work_pool_claim", {})).toEqual({ owner: "Product" });
      expect(
        await work.tool(productRun, "work_pool_comment", { body: "Draft needs a decision" }),
      ).toEqual({ commented: true });
      const draftFacts = await work.tool(productRun, "work_pool_read", {});
      expect(draftFacts).toMatchObject({
        body: "Description [redacted]",
        comments: [{ body: "Draft needs a decision" }],
      });
      expect(
        await work.tool(productRun, "work_pool_move", {
          stage: stages.decision,
          body: "Draft needs a decision",
        }),
      ).toEqual({ stage: stages.decision, owner: null });
      expect(draft.content.body.match(/Draft needs a decision/g)).toHaveLength(1);
      expect(await makePool().tick()).toBe(0);

      const secondBindingId = (await recordT3ThreadBinding(
        { prisma, jobs },
        {
          spaceId,
          userId,
          botId: coding.botId,
          threadId: coding.threadId,
          serverId: "fixture-server",
          workPoolRunId: coding.id,
          toolName: "t3_thread_launch",
          args: {},
          result: { threadId: "second-fixture-t3-thread", runId: "second-executor-run" },
        },
      ))!;
      await applyT3Observation(t3Deps, secondBindingId, {
        source: "read",
        status: "completed",
        latestRunId: "second-executor-run",
        activeRunId: null,
        pending: null,
        latestMessage: null,
      });
      const secondWake = await prisma.run.findUniqueOrThrow({
        where: {
          spaceId_clientNonce: {
            spaceId,
            clientNonce: t3WakeNonce(secondBindingId, "terminal:second-executor-run"),
          },
        },
      });
      const finishSecondDelivery = async () => {
        await prisma.run.update({ where: { id: secondWake.id }, data: { status: "completed" } });
        expect(await settleT3WakeDelivery(t3Deps, secondBindingId)).toBe("settled");
      };
      if (order === "success") {
        await finishSecondDelivery();
        expect(await prisma.message.count({ where: { threadId: coding.threadId } })).toBe(0);
      }
      const past = new Date(Date.now() - 120_000);
      await prisma.run.update({
        where: { id: t3Wake.id },
        data: { status: "failed", completedAt: past },
      });
      expect(await settleT3WakeDelivery(t3Deps, bindingId)).toBe("waiting");
      expect(await prisma.message.count({ where: { threadId: coding.threadId } })).toBe(0);
      const binding = await prisma.t3ThreadBinding.findUniqueOrThrow({
        where: { id: bindingId },
      });
      const retry = await prisma.run.findUniqueOrThrow({ where: { id: binding.wakeRunId! } });
      expect(retry).toMatchObject({ trigger: WORK_POOL_TRIGGER, origin: WORK_POOL_TRIGGER });
      await prisma.run.update({
        where: { id: retry.id },
        data: { status: "failed", completedAt: past },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: bindingId },
        data: { wakeAttempts: 4 },
      });
      expect(
        await Promise.all([
          settleT3WakeDelivery(t3Deps, bindingId),
          settleT3WakeDelivery(t3Deps, bindingId),
        ]),
      ).toEqual(["settled", "settled"]);
      if (order === "failure") {
        expect(await prisma.message.count({ where: { threadId: coding.threadId } })).toBe(0);
        await finishSecondDelivery();
      }
      const closed = await prisma.run.findUniqueOrThrow({ where: { id: coding.id } });
      expect(closed.workPoolDeliveryOutcome).toBe("failed");
      expect(closed.workPoolConclusionMessageId).toBeTruthy();
      await expect(
        prisma.message.findMany({
          where: { threadId: coding.threadId },
          select: { id: true, blocks: true },
        }),
      ).resolves.toEqual([
        {
          id: closed.workPoolConclusionMessageId,
          blocks: [
            {
              kind: "text",
              text: "I couldn't finish processing the [work item](https://github.com/fixture/repo/issues/1).",
            },
          ],
        },
      ]);

      const renewedReview = await lease((await runFor("first"))!.runId!);
      expect(await work.tool(renewedReview, "work_pool_claim", {})).toEqual({ owner: "Review" });
      expect(
        await work.tool(renewedReview, "work_pool_move", {
          stage: stages.development,
          body: "Fix empty input in original T3 session fixture-t3-thread",
        }),
      ).toEqual({ stage: stages.development, owner: null });
      const reviewAttempt = await prisma.attempt.create({
        data: { runId: renewedReview.id, fence: renewedReview.fence, status: "running" },
      });
      await finalizeRun(prisma, {
        spaceId,
        botId: renewedReview.botId,
        threadId: renewedReview.threadId,
        runId: renewedReview.id,
        taskId: renewedReview.taskId,
        attemptId: reviewAttempt.id,
        leaseOwner: renewedReview.workerId,
        leaseFence: renewedReview.fence,
        outcome: "completed",
        blocks: [],
      });
      const sentBack = await prisma.run.findUniqueOrThrow({ where: { id: renewedReview.id } });
      await expect(
        prisma.message.findUnique({ where: { id: sentBack.workPoolConclusionMessageId! } }),
      ).resolves.toMatchObject({
        blocks: [
          {
            kind: "text",
            text: "I returned the [work item](https://github.com/fixture/repo/issues/1) to development for changes.",
          },
        ],
      });
      expect(await work.tick()).toBe(1);
      const fixAssignment = (await runFor("first"))!;
      expect(fixAssignment.botId).toBe(coding.botId);
      expect(fixAssignment.run?.task.prompt).toContain("fixture-t3-thread");

      const oldTerminal = {
        source: "read" as const,
        status: "completed",
        latestRunId: "executor-run",
        activeRunId: null,
        pending: null,
        latestMessage: null,
      };
      await applyT3Observation(t3Deps, bindingId, oldTerminal);
      const original = await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
      expect(original.watching).toBe(false);
      const bystanderId = await recordT3ThreadBinding(t3Deps, {
        spaceId,
        userId,
        botId: renewedReview.botId,
        threadId: renewedReview.threadId,
        serverId: original.serverId,
        toolName: "t3_thread_launch",
        args: {},
        result: { threadId: original.t3ThreadId, runId: "executor-run" },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: bystanderId },
        data: { watching: false, nextCheckAt: null },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scopeKey: spaceId,
          homeKey: spaceId,
          kind: "fake",
          state: "running",
        },
      });
      await prisma.bot.update({
        where: { id: coding.botId },
        data: { computerId: computer.id },
      });
      const toolName = "mcp__t3__t3_thread_send";
      const tool: ConnectorTool = {
        name: toolName,
        description: "Send a task to an existing T3 thread",
        readOnly: false,
        inputSchema: { type: "object" },
        route: { connectorId: "mcp", resourceId: original.serverId, toolName: "t3_thread_send" },
      };
      await prisma.actionApprovalRule.create({
        data: {
          spaceId,
          createdByUserId: userId,
          effect: "allow",
          matchKind: "tool",
          matchValue: toolName,
        },
      });
      const sendArgs = { threadId: original.t3ThreadId, message: "Fix empty input" };
      const receipt = {
        structuredContent: {
          threadId: original.t3ThreadId,
          runId: "executor-fix",
          messageId: "user-fix",
          status: "starting",
        },
        content: [],
      };
      const calls: string[] = [];
      const dir = await mkdtemp(join(tmpdir(), "pool-t3-send-"));
      const sandbox = new FakeSandboxProvider();
      const makeExecutor = () =>
        createRunExecutor({
          prisma,
          events: createThreadEvents(prisma),
          runtime: {
            describe: () => new ScriptedAgentRuntime().describe(),
            abort: async () => undefined,
            async *run(request) {
              if (request.runId === fixAssignment.runId) {
                yield { type: "tool", name: "work_pool_claim", args: {}, executionId: "claim" };
                yield { type: "tool", name: toolName, args: sendArgs, executionId: "send" };
              } else {
                yield {
                  type: "tool",
                  name: "work_pool_move",
                  args: { stage: stages.review, body: "Fixed; recheck" },
                  executionId: "move",
                };
              }
              yield { type: "done", text: "Synthetic executor report" };
            },
          },
          connector: {
            describe: () => ({
              id: "test-t3",
              contractVersion: "1",
              adapterVersion: "1",
              capabilities: { discover: true, oauth: false, secretsBrokered: false },
            }),
            discoverTools: async () => [tool],
            async *execute(call) {
              expect(call).toMatchObject({ tool: toolName, args: sendArgs, route: tool.route });
              calls.push(call.tool);
              yield { type: "result", data: receipt };
            },
          },
          jobs,
          workPool: makePool(),
          sandbox,
          memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
          memoryProviders: { resolve: async () => null },
          home: new LocalAgentHomeStore(dir, prisma),
          secretStore: new EncryptedSecretStore("fixture-encryption-key"),
          secrets: [],
        });
      try {
        await makeExecutor().continueRun(fixAssignment.runId!, "send-worker");
        await expect(
          prisma.run.findUnique({
            where: { id: fixAssignment.runId! },
            select: { status: true, error: true },
          }),
        ).resolves.toEqual({ status: "completed", error: null });
        expect(calls).toEqual([toolName]);
        await expect(
          prisma.t3ThreadBinding.findUnique({ where: { id: bindingId } }),
        ).resolves.toMatchObject({
          runId: "executor-fix",
          workPoolRunId: fixAssignment.runId,
          watching: true,
          messageId: "user-fix",
        });
        expect(
          await applyT3PushObservation(t3Deps, [original.serverId], original.t3ThreadId, {
            ...oldTerminal,
            source: "push",
            status: "failed",
          }),
        ).toBe(0);
        await expect(
          prisma.run.findUnique({ where: { id: fixAssignment.runId! } }),
        ).resolves.toMatchObject({
          status: "completed",
          workPoolConclusionMessageId: null,
        });

        const recoveredJobs = { ...jobs, enqueue: vi.fn(async (_job: BackgroundJob) => {}) };
        const restarted = {
          ...t3Deps,
          jobs: recoveredJobs,
          readThread: async () => ({
            ok: true as const,
            data: {
              thread: {
                threadId: original.t3ThreadId,
                status: "idle",
                latestRunId: "executor-fix",
              },
              recentRuns: [{ runId: "executor-fix", status: "completed" }],
            },
          }),
        };
        await prisma.t3ThreadBinding.update({
          where: { id: bindingId },
          data: { nextCheckAt: new Date(Date.now() - 120_000) },
        });
        await reconcileT3ThreadWatches(restarted);
        expect(recoveredJobs.enqueue.mock.calls.map(([job]) => job.payload)).toEqual([
          { bindingId },
        ]);
        await pollT3Thread(restarted, bindingId);
        expect(
          await applyT3PushObservation(t3Deps, [original.serverId], original.t3ThreadId, {
            ...oldTerminal,
            source: "push",
            latestRunId: "executor-fix",
          }),
        ).toBe(0);
        const carriers = await prisma.run.findMany({
          where: { spaceId, clientNonce: { endsWith: ":terminal:executor-fix" } },
        });
        expect(carriers).toMatchObject([
          {
            botId: coding.botId,
            threadId: coding.threadId,
            workPoolSourceRunId: fixAssignment.runId,
          },
        ]);
        await makeExecutor().continueRun(carriers[0]!.id, "wake-worker");
        await settleT3WakeDelivery(restarted, bindingId);
        const fixed = await prisma.run.findUniqueOrThrow({ where: { id: fixAssignment.runId! } });
        expect(fixed.workPoolResult).toBe("review");
        await expect(
          prisma.message.findUnique({ where: { id: fixed.workPoolConclusionMessageId! } }),
        ).resolves.toMatchObject({
          threadId: coding.threadId,
          blocks: [
            {
              kind: "text",
              text: "Synthetic executor report\nhttps://github.com/fixture/repo/issues/1",
            },
          ],
        });
        await expect(
          prisma.t3ThreadBinding.findUnique({ where: { id: bystanderId } }),
        ).resolves.toMatchObject({
          watching: false,
          wakeRunId: null,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      expect(await work.tick()).toBe(1);
      const recheck = await lease((await runFor("first"))!.runId!);
      const pullRequest = "https://github.com/fixture/repo/pull/21";
      const files = `${pullRequest}/files#diff-fixture`;
      first.content.body += `\n\nReview [the changed files](${files}).`;
      const verdict = { body: "Review passed", pullRequest: files };
      const beforeReview = writes.length;
      expect(await work.tool(recheck, "work_pool_comment", verdict)).toEqual({
        error: "Claim this work pool item first",
      });
      expect(await work.tool(recheck, "work_pool_claim", {})).toEqual({ owner: "Review" });
      await expect(
        work.tool({ ...recheck, fence: recheck.fence + 1 }, "work_pool_comment", verdict),
      ).resolves.toMatchObject({
        error: expect.stringContaining("no current work pool assignment"),
      });
      expect(writes.slice(beforeReview)).toEqual(["claim"]);

      expect(
        await work.tool(recheck, "work_pool_comment", { ...verdict, pullRequest: 21 }),
      ).toEqual({
        commented: true,
        url: `${pullRequest}#issuecomment-21`,
      });
      expect(await work.tool(recheck, "work_pool_comment", verdict)).toEqual({
        commented: true,
        url: `${pullRequest}#issuecomment-21`,
      });
      for (const tab of ["changes", "commits", "checks"]) {
        expect(
          await work.tool(recheck, "work_pool_comment", {
            ...verdict,
            pullRequest: `${pullRequest}/${tab}`,
          }),
        ).toEqual({ commented: true, url: `${pullRequest}#issuecomment-21` });
      }
      first.content.body = first.content.body.replace(
        `[the changed files](${files})`,
        `<a href="${files}">the changed files</a>`,
      );
      expect(pullRequests[21].comments.nodes).toEqual([
        {
          body: expect.stringMatching(/^\*\*Review\*\*\nReview passed\n\n<!-- work-pool-comment:/),
          url: `${pullRequest}#issuecomment-21`,
        },
      ]);
      const discussion = Array.from({ length: 106 }, (_, index) => ({
        body: `Discussion ${index}`,
        url: `${pullRequest}#issuecomment-${1000 + index}`,
      }));
      pullRequests[21].comments.nodes.push(...discussion);
      const beforeRetry = writes.length;
      expect(await work.tool(recheck, "work_pool_comment", verdict)).toEqual({
        commented: true,
        url: `${pullRequest}#issuecomment-21`,
      });
      // The marker is found before writing and again by the read-back.
      expect(pullRequestCursors).toEqual(["102", "2", "102", "2"]);
      expect(writes).toHaveLength(beforeRetry);
      expect(pullRequests[21].comments.nodes).toHaveLength(107);

      denyEarlierCommentRead = true;
      const unreadable = await work.tool(recheck, "work_pool_comment", verdict);
      expect(unreadable).toMatchObject({ status: "retryable" });
      expect(JSON.stringify(unreadable)).not.toContain(fakeToken);
      denyEarlierCommentRead = false;
      expect(writes).toHaveLength(beforeRetry);
      expect(first.content.comments.nodes.some(({ body }) => body.includes("Review passed"))).toBe(
        false,
      );
      expect(await work.tool(recheck, "work_pool_comment", { body: verdict.body })).toEqual({
        commented: true,
      });
      expect(await work.tool(recheck, "work_pool_read", {})).toMatchObject({
        stage: stages.review,
        owner: "Review",
        comments: expect.arrayContaining([
          expect.objectContaining({ body: expect.stringContaining(verdict.body) }),
        ]),
      });

      first.content.body += [
        "",
        "#32 and fixture/repo#32 are bare references.",
        "https://github.com/fixture/repo/issues/32",
        "https://github.com/other/repo/pull/32",
        "https://github.com/fixture/repo/pull/32/unknown",
        "<a href='https://github.com/other/repo/pull/32/files'>Other repository</a>",
        "<a href='https://example.com'>https://github.com/fixture/repo/pull/32</a>",
        "https://github.com.example/fixture/repo/pull/32",
        "https://example.com/?next=https://github.com/fixture/repo/pull/32",
        "[https://github.com/fixture/repo/pull/32](https://example.com)",
        "`https://github.com/fixture/repo/pull/32`",
        "`<a href='https://github.com/fixture/repo/pull/32/files'>Inline example</a>`",
        "```html",
        "<a href='https://github.com/fixture/repo/pull/32/files'>Fenced example</a>",
        "```",
        "<pre><code><a href='https://github.com/fixture/repo/pull/32/files'>HTML example</a></code></pre>",
        "<!-- <a href='https://github.com/fixture/repo/pull/32/files'>Hidden example</a> -->",
        "https://github.com/fixture/repo/pull/33",
      ].join("\n");
      const beforeRejections = writes.length;
      expect(
        await work.tool(recheck, "work_pool_comment", {
          ...verdict,
          pullRequest: "https://github.com/other/repo/pull/21/files",
        }),
      ).toMatchObject({ error: expect.stringContaining("item's repository") });
      for (const invalid of [
        "https://github.com.example/fixture/repo/pull/21",
        "https://github.com@other.example/fixture/repo/pull/21",
        "https://github.com/fixture/repo/issues/21",
        `${pullRequest}/files/../../issues/21`,
        `${pullRequest}/files-extra`,
        2.5,
        2 ** 31,
      ]) {
        expect(
          await work.tool(recheck, "work_pool_comment", { ...verdict, pullRequest: invalid }),
        ).toMatchObject({
          error: expect.stringContaining(
            "GitHub pull request URL or a positive pull request number",
          ),
        });
      }
      expect(
        await work.tool(recheck, "work_pool_comment", { ...verdict, pullRequest: 32 }),
      ).toMatchObject({ error: expect.stringContaining("URL in the item's body or comments") });
      expect(
        await work.tool(recheck, "work_pool_comment", { ...verdict, pullRequest: 33 }),
      ).toMatchObject({ error: expect.stringContaining("linked pull request is unavailable") });
      expect(writes).toHaveLength(beforeRejections);

      first.content.comments.pageInfo = { hasPreviousPage: true, startCursor: "recent" };
      const olderVerdict = { body: verdict.body, pullRequest: 22 };
      denyPullRequestWrite = true;
      const deniedWrite = await work.tool(recheck, "work_pool_comment", olderVerdict);
      expect(deniedWrite).toEqual({
        error: "GitHub rejected the work pool comment",
        status: "rejected",
      });
      expect(writes).toHaveLength(beforeRejections);
      // The item link is checked before the rejected write and again by its read-back.
      expect(pagedCursors).toEqual(Array(4).fill(["recent", "earlier"]).flat());
      denyPullRequestWrite = false;
      expect(await work.tool(recheck, "work_pool_comment", olderVerdict)).toEqual({
        commented: true,
        url: "https://github.com/fixture/repo/pull/22#issuecomment-22",
      });
      expect(pullRequests[22].comments.nodes).toHaveLength(1);
      expect(writes.slice(beforeReview)).toEqual(["claim", "pr-comment", "comment", "pr-comment"]);
      expect(
        await work.tool(recheck, "work_pool_move", {
          stage: stages.testing,
          body: "Original finding cleared; test the reviewed head",
        }),
      ).toEqual({ stage: stages.testing, owner: null });
      expect(await work.tick()).toBe(1);
      const testing = (await runFor("first"))!;
      expect(testing.botName).toBe("Testing");
      expect(testing.run?.task.prompt).toContain(
        "Original finding cleared; test the reviewed head",
      );
      const testingRun = await lease(testing.runId!);
      expect(await work.tool(testingRun, "work_pool_claim", {})).toEqual({ owner: "Testing" });
      expect(await work.tool(testingRun, "work_pool_comment", verdict)).toEqual({
        commented: true,
        url: `${pullRequest}#issuecomment-128`,
      });
      expect(pullRequests[21].comments.nodes.at(-1)?.body).toMatch(
        /^\*\*Testing\*\*\nReview passed/,
      );

      project.public = true;
      await expect(makePool().tick()).rejects.toThrow("requires a private GitHub Project");
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId: `${config.organization}/1` } });
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});

describePostgres("GitHub Projects work pool holdings and handoff", () => {
  it("tracks holdings on dispatch, respects 40m timers without redispatch, uses single fallback, and retries dual-column handoffs", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const spaceId = randomUUID();
    const organizationId = randomUUID();
    const userId = randomUUID();
    const config = parseWorkPoolConfig({
      organization: `fixture-holdings-${spaceId.slice(0, 8)}`,
      projectNumber: 2,
      spaceId,
      bots: { product: "Product", development: "Coding", review: "Review", testing: "Testing" },
      repositories: { "fixture/repo": "/checkouts/fixture" },
      maxItemsPerBot: 1,
      intervalSeconds: 1,
    });
    const { stages } = config;
    const fakeToken = "placeholder-fixture-token";
    const project = {
      id: "project-holdings",
      url: "https://github.com/orgs/fixture/projects/2",
      public: false,
      stage: {
        id: "stage",
        options: Object.values(stages).map((name) => ({ id: name, name })),
      },
      owner: { id: "owner", dataType: "TEXT" },
    };
    const makeItem = (id: string, stage: string) => ({
      id,
      project,
      fullDatabaseId: "1",
      isArchived: false,
      stage: { id: `stage-${id}`, name: stage, updatedAt: "v1" },
      owner: null as null | { text: string },
      content: {
        __typename: "Issue" as const,
        timelineItems: {
          nodes: [] as { id: string; actor: { __typename: string; login: string } }[],
        },
        id: `content-${id}`,
        title: `Card ${id}`,
        body: `Body ${id}`,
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
    let failReadAfterStageWriteOnce = false;
    let failNextItemRead = false;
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
    let currentClock = new Date("2026-12-07T00:00:00.000Z");

    const fakeGitHub: typeof fetch = async (_url, request) => {
      const { query, variables } = JSON.parse(String(request?.body));
      const { input } = variables;
      switch (query.match(/(?:query|mutation) (\w+)/)?.[1]) {
        case "WorkPoolItems":
          return Response.json({
            data: {
              organization: {
                projectV2: {
                  ...project,
                  items: { nodes: items, pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          });
        case "WorkPoolProject":
          return Response.json({ data: { organization: { projectV2: project } } });
        case "WorkPoolItem":
          if (failNextItemRead) {
            failNextItemRead = false;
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
            if (failStageWrite) return new Response(null, { status: 503 });
            entry.stage = {
              ...entry.stage,
              name: input.value.singleSelectOptionId,
              updatedAt: `moved-${Date.now()}-${Math.random()}`,
            };
            if (failReadAfterStageWriteOnce) {
              failReadAfterStageWriteOnce = false;
              failNextItemRead = true;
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
        case "WorkPoolAddComment": {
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
          throw new Error(`Unexpected GraphQL op: ${query}`);
      }
    };

    const work = createWorkPool({
      config,
      provider: new GitHubWorkPool(config, fakeToken, fakeGitHub),
      prisma,
      jobs,
      events,
      notifications,
      now: () => currentClock,
    });
    const poolId = `${config.organization.toLowerCase()}/2`;
    const runFor = (itemId: string) =>
      prisma.workPoolDispatch.findUnique({
        where: { poolId_itemId: { poolId, itemId } },
        include: { run: { include: { task: true } } },
      });
    async function lease(id: string) {
      const run = await prisma.run.update({
        where: { id },
        data: {
          status: "running",
          leaseFence: 1,
          leaseOwner: "fixture-worker",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      return { ...run, workerId: "fixture-worker", fence: 1 };
    }

    try {
      await prisma.user.create({
        data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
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
          workerId: "worker-1",
          fence: 1,
        };
      };

      // 1. Platform does NOT create a holding on dispatch. Bot creates its own 40m holding with
      //    explicit workPoolItemId -> tick() respects the timer and does NOT redispatch.
      //    When the timer fires, the holding wake runs with normal HOLDING_TRIGGER and still has
      //    full work_pool_* access (work_pool_list + explicit itemId), and moving to Review does
      //    NOT auto-create a holding or auto-wake Review.
      const timed = makeItem("101", stages.development);
      items.push(timed);
      expect(await work.tick()).toBe(1);
      const timedDispatch = (await runFor("101"))!;
      expect(timedDispatch.holdingId).toBeNull();
      expect(timedDispatch.run?.holdingId).toBeNull();

      const timedRun = await lease(timedDispatch.runId!);
      expect(
        await work.tool(timedRun, "work_pool_claim", {
          update: "已领卡 #101，先检查 CI 配置并补测试。",
        }),
      ).toEqual({ owner: "Coding" });
      // Claim update lands in the Bot's own chat with the item link, and re-claiming with the same run is idempotent.
      expect(
        await work.tool(timedRun, "work_pool_claim", {
          update: "已领卡 #101，先检查 CI 配置并补测试。",
        }),
      ).toEqual({ owner: "Coding" });
      const claimMessages = await prisma.message.findMany({
        where: { threadId: botsByName.Coding!.threadId, role: "bot", runId: timedRun.id },
        select: { blocks: true },
      });
      expect(claimMessages).toEqual([
        {
          blocks: [
            {
              kind: "text",
              text: "已领卡 #101，先检查 CI 配置并补测试。 https://github.com/fixture/repo/issues/101",
            },
          ],
        },
      ]);

      // Bot itself creates a 40-minute holding and links it explicitly via workPoolItemId.
      const createdHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 101 CI follow-up",
          notes: "Waiting for CI checks",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 40, note: "Recheck CI before moving to review" },
        },
      );
      expect("item" in createdHolding).toBe(true);
      const timedHoldingId = "item" in createdHolding ? createdHolding.item.id : "";
      expect(await work.linkHolding(timedRun, "101", timedHoldingId)).toBe(true);

      const timedAttempt = await prisma.attempt.create({
        data: { runId: timedRun.id, fence: timedRun.fence, status: "running" },
      });
      await finalizeRun(prisma, {
        spaceId,
        threadId: botsByName.Coding!.threadId,
        botId: botsByName.Coding!.id,
        runId: timedRun.id,
        taskId: timedRun.taskId,
        attemptId: timedAttempt.id,
        leaseFence: timedRun.fence,
        leaseOwner: timedRun.workerId,
        outcome: "completed",
        blocks: [],
        workPoolFinalText: "已触发 CI，卡仍在待开发，40 分钟后我再来复查。",
      });
      const concludedRoot = await prisma.run.findUniqueOrThrow({ where: { id: timedRun.id } });
      expect(concludedRoot.workPoolConclusionMessageId).toBeTruthy();
      expect(
        await prisma.message.findUnique({
          where: { id: concludedRoot.workPoolConclusionMessageId! },
        }),
      ).toMatchObject({
        blocks: [
          {
            kind: "text",
            text: "已触发 CI，卡仍在待开发，40 分钟后我再来复查。\nhttps://github.com/fixture/repo/issues/101",
          },
        ],
      });

      // Tick must recognize the Bot's linked open holding with a 40-minute timer as active and skip redispatch.
      currentClock = new Date(currentClock.getTime() + 5 * 60_000);
      expect(await work.tick()).toBe(0);
      expect((await runFor("101"))?.runId).toBe(timedRun.id);

      // Advance past 40 minutes: holding-reconciler wakes Coding with normal HOLDING_TRIGGER.
      currentClock = new Date(currentClock.getTime() + 36 * 60_000);
      expect(
        await processHoldingWake(
          { prisma, jobs, events, notifications },
          timedHoldingId,
          currentClock,
        ),
      ).toBe("acted");
      const refreshedHolding = await prisma.scratchpadItem.findUniqueOrThrow({
        where: { id: timedHoldingId },
      });
      expect(refreshedHolding.wakeRunId).toBeTruthy();
      const wakeRun = await prisma.run.findUniqueOrThrow({
        where: { id: refreshedHolding.wakeRunId! },
      });
      expect(wakeRun).toMatchObject({
        trigger: HOLDING_TRIGGER,
        holdingId: timedHoldingId,
      });

      // On the normal HOLDING_TRIGGER run, Coding still has full work_pool_* access.
      const leasedWake = await lease(wakeRun.id);
      expect(await work.describeAssignment(leasedWake)).toMatchObject({
        runId: timedRun.id,
        moveTargets: expect.arrayContaining([stages.review]),
      });
      expect(await work.tool(leasedWake, "work_pool_list", {})).toMatchObject({
        stages: [stages.development],
        items: [
          expect.objectContaining({
            itemId: "101",
            stage: stages.development,
            owner: "Coding",
            ownedByMe: true,
          }),
        ],
      });
      expect(
        await work.tool(leasedWake, "work_pool_move", {
          itemId: "101",
          stage: stages.review,
          body: "CI green, ready for review",
        }),
      ).toEqual({ stage: stages.review, owner: null, holdingClosed: true });
      await prisma.run.update({ where: { id: leasedWake.id }, data: { status: "completed" } });

      // Coding's linked holding closed; platform did NOT create any holding or run for Review.
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: timedHoldingId } }),
      ).toMatchObject({
        status: "done",
        closedOutcome: expect.stringContaining("handed_off:"),
      });
      expect((await runFor("101"))?.botName).toBe("Coding");
      expect(await prisma.scratchpadItem.count({ where: { botId: botsByName.Review!.id } })).toBe(
        0,
      );

      // 2. Role Bot on non-work_pool trigger (bot_message / user) uses work_pool_list + explicit itemId
      //    BEFORE tick() ever dispatches it; platform refuses to guess when itemId is omitted, and
      //    non-role Bots are denied. Human-stage move defers notification via onHumanStageMove hook.
      const nonRoleRun = await createLeasedRun(
        { id: generalBot.id, threadId: generalBot.thread!.id },
        "user",
      );
      expect(await work.describeAssignment(nonRoleRun)).toBeUndefined();
      expect(await work.tool(nonRoleRun, "work_pool_list", {})).toHaveProperty("error");
      await prisma.run.update({ where: { id: nonRoleRun.id }, data: { status: "completed" } });

      const reviewMsgRun = await createLeasedRun(botsByName.Review!, "bot_message", "bot_peer");
      expect(await work.describeAssignment(reviewMsgRun)).toMatchObject({
        moveTargets: expect.arrayContaining([stages.acceptance, stages.decision]),
      });
      // Omitting itemId on an unbound run fails closed (never guesses a card).
      expect(await work.tool(reviewMsgRun, "work_pool_read", {})).toMatchObject({
        error: expect.stringContaining("itemId"),
      });
      expect(await work.tool(reviewMsgRun, "work_pool_list", {})).toMatchObject({
        stages: [stages.review],
        items: [
          expect.objectContaining({
            itemId: "101",
            stage: stages.review,
            owner: null,
            ownedByMe: false,
          }),
        ],
      });
      expect(await work.tool(reviewMsgRun, "work_pool_read", { itemId: "101" })).toMatchObject({
        itemId: "101",
        title: "Card 101",
        stage: stages.review,
      });
      expect(
        await work.tool(reviewMsgRun, "work_pool_claim", {
          itemId: "101",
          update: "已接手审查 #101，开始看改动。",
        }),
      ).toEqual({ owner: "Review" });

      sentNotifications.length = 0;
      const deferredNotices: WorkPoolOwnerNotice[] = [];
      expect(
        await work.tool(
          reviewMsgRun,
          "work_pool_move",
          {
            itemId: "101",
            stage: stages.acceptance,
            body: "LGTM, ready for owner acceptance",
          },
          undefined,
          undefined,
          { onHumanStageMove: (notice) => deferredNotices.push(notice) },
        ),
      ).toEqual({ stage: stages.acceptance, owner: null });
      // Deferred hook captures the human-stage fallback instead of eagerly pushing over the Bot.
      expect(sentNotifications).toHaveLength(0);
      expect(deferredNotices).toHaveLength(1);
      expect(deferredNotices[0]).toMatchObject({ kind: "ready", botId: botsByName.Review!.id });
      // If the Bot forgot to call notify_owner, delivering the fallback pushes once and dedupes.
      await work.deliverOwnerFallback(deferredNotices[0]!);
      await work.deliverOwnerFallback(deferredNotices[0]!);
      expect(sentNotifications).toHaveLength(1);
      expect(sentNotifications[0]).toMatchObject({
        kind: "ready",
        botId: botsByName.Review!.id,
        body: expect.stringContaining("Card 101"),
      });
      await prisma.run.update({ where: { id: reviewMsgRun.id }, data: { status: "completed" } });

      // 3. Single fallback authority and progressed holding recovery:
      //    - Unprogressed dispatch with a linked holding missing nextWakeAt -> holding-reconciler skips,
      //      tick() redispatches once reusing holdingId.
      //    - Progressed dispatch (claimed) with a linked holding missing nextWakeAt -> tick() stops
      //      redispatching, and holding-reconciler DOES recover it past the 2m grace window.
      const fallbackItem = makeItem("105", stages.development);
      items.push(fallbackItem);
      expect(await work.tick()).toBe(1);
      const fbDispatch = (await runFor("105"))!;
      const fbRun = await lease(fbDispatch.runId!);
      const fbHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 105 follow-up",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 10 },
        },
      );
      const fbHoldingId = "item" in fbHoldingRes ? fbHoldingRes.item.id : "";
      expect(await work.linkHolding(fbRun, "105", fbHoldingId)).toBe(true);
      await prisma.scratchpadItem.update({
        where: { id: fbHoldingId },
        data: { nextWakeAt: null, updatedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      await prisma.run.update({
        where: { id: fbRun.id },
        data: { status: "completed", completedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      // Unprogressed: holding-reconciler skips; tick() redispatches once and keeps holdingId.
      expect(await reconcileHoldings({ prisma, jobs, events, notifications }, currentClock)).toBe(
        0,
      );
      expect(await work.tick()).toBe(1);
      const fbRedispatched = (await runFor("105"))!;
      expect(fbRedispatched.holdingId).toBe(fbHoldingId);
      expect(fbRedispatched.redispatches).toBe(1);

      // Now Coding claims (progressed = true) and finishes without setting nextWakeAt.
      const fbRun2 = await lease(fbRedispatched.runId!);
      expect(await work.tool(fbRun2, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      await prisma.run.update({
        where: { id: fbRun2.id },
        data: { status: "completed", completedAt: currentClock },
      });
      currentClock = new Date(currentClock.getTime() + 5 * 60_000);
      await prisma.scratchpadItem.update({
        where: { id: fbHoldingId },
        data: { nextWakeAt: null, updatedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      // Progressed: tick() skips, and holding-reconciler recovers the missing-plan holding.
      expect(await work.tick()).toBe(0);
      expect(await reconcileHoldings({ prisma, jobs, events, notifications }, currentClock)).toBe(
        1,
      );
      // Clean up 105 so Coding is free for tests 4-6.
      await prisma.scratchpadItem.update({ where: { id: fbHoldingId }, data: { status: "done" } });
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: { in: ["queued", "leased", "running"] } },
        data: { status: "completed" },
      });
      fallbackItem.owner = null;
      fallbackItem.stage = { id: "stage-acceptance", name: stages.acceptance, updatedAt: "v2" };

      // 4. Dual-column handoff failure: stage write fails transiently -> Bot keeps its linked
      //    holding open, retries after 60s backoff, succeeds, closes sender holding (and does NOT
      //    auto-create holding or auto-wake Review).
      const flaky = makeItem("102", stages.development);
      items.push(flaky);
      expect(await work.tick()).toBe(1);
      const flakyDispatch = (await runFor("102"))!;
      const flakyRun = await lease(flakyDispatch.runId!);
      expect(await work.tool(flakyRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      const flakyHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 102 dev",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const flakyHoldingId = "item" in flakyHoldingRes ? flakyHoldingRes.item.id : "";
      expect(await work.linkHolding(flakyRun, "102", flakyHoldingId)).toBe(true);

      failStageWrite = true;
      expect(
        await work.tool(flakyRun, "work_pool_move", {
          stage: stages.review,
          body: "Patch ready for review",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: flakyRun.id }, data: { status: "completed" } });
      expect(flaky.owner).toBeNull();
      expect(flaky.stage.name).toBe(stages.development);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: flakyHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: null });

      // At +30s (before 60s backoff), tick does not retry yet and sender still holds it.
      currentClock = new Date(currentClock.getTime() + 30_000);
      expect(await work.tick()).toBe(0);
      expect(flaky.stage.name).toBe(stages.development);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: flakyHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: null });

      // Recover stage write at +61s -> retry succeeds and closes Coding's holding without auto-waking Review.
      failStageWrite = false;
      currentClock = new Date(currentClock.getTime() + 31_000);
      expect(await work.tick()).toBe(0);
      expect(flaky.stage.name).toBe(stages.review);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: flakyHoldingId } }),
      ).toMatchObject({ status: "done", closedOutcome: expect.stringContaining("handed_off:") });

      // Next tick dispatches Review (or Review can pick it up on its own); move to Decision sends "help" fallback.
      expect(await work.tick()).toBe(1);
      const flakyReview = (await runFor("102"))!;
      const leasedFlakyReview = await lease(flakyReview.runId!);
      expect(await work.tool(leasedFlakyReview, "work_pool_claim", {})).toEqual({
        owner: "Review",
      });
      sentNotifications.length = 0;
      expect(
        await work.tool(leasedFlakyReview, "work_pool_move", {
          stage: stages.decision,
          body: "Needs product scope decision",
        }),
      ).toEqual({ stage: stages.decision, owner: null });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "help",
          botId: botsByName.Review!.id,
          body: expect.stringContaining("Card 102"),
        }),
      );
      await prisma.run.update({
        where: { id: leasedFlakyReview.id },
        data: { status: "completed" },
      });

      // 5. Pending clear_owner retry with a verified receipt (owner: null) but no `ready` field yet
      //    (owner: null) but no `ready` field yet -> tick() verifies placement + handoff comment
      //    and completes the stage move instead of wedging indefinitely.
      const receiptItem = makeItem("106", stages.development);
      items.push(receiptItem);
      expect(await work.tick()).toBe(1);
      const receiptDispatch = (await runFor("106"))!;
      const receiptRun = await lease(receiptDispatch.runId!);
      expect(await work.tool(receiptRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      failStageWrite = true;
      expect(
        await work.tool(receiptRun, "work_pool_move", {
          stage: stages.review,
          body: "Receipt recovery handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: receiptRun.id }, data: { status: "completed" } });
      const savedReceiptPending = (await runFor("106"))!.pendingWrite as {
        key: string;
        ownerVersion: string | null;
      };
      // Simulate process crash after clear_owner receipt was persisted but before `ready` was written.
      await prisma.workPoolDispatch.update({
        where: { poolId_itemId: { poolId, itemId: "106" } },
        data: {
          pendingWrite: {
            step: "clear_owner",
            key: savedReceiptPending.key,
            target: stages.review,
            owner: "Coding",
            ownerVersion: savedReceiptPending.ownerVersion,
            runId: receiptRun.id,
            handoffSummary: "Receipt recovery handoff",
            retryAttempts: 1,
            nextRetryAt: new Date(currentClock.getTime() - 1_000).toISOString(),
            receipt: {
              stage: receiptDispatch.stage,
              stageVersion: receiptDispatch.stageVersion,
              owner: null,
              ownerVersion: null,
            },
          },
        },
      });
      failStageWrite = false;
      expect(await work.tick()).toBe(0);
      expect(receiptItem.stage.name).toBe(stages.review);
      expect(receiptItem.owner).toBeNull();
      expect((await runFor("106"))?.pendingWrite).toBeNull();
      // Move 106 out of Review so it doesn't interfere with tests 6-7.
      receiptItem.stage = { id: "stage-acceptance", name: stages.acceptance, updatedAt: "v3" };

      // 6. Exhausting all 4 dual-column handoff retries marks attentionAt and sends Owner "stuck" notification.
      const stuckItem = makeItem("103", stages.development);
      items.push(stuckItem);
      expect(await work.tick()).toBe(1);
      const stuckDispatch = (await runFor("103"))!;
      const stuckRun = await lease(stuckDispatch.runId!);
      expect(await work.tool(stuckRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      const stuckHoldingRes = await addHoldingFromTool(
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
      const stuckHoldingId = "item" in stuckHoldingRes ? stuckHoldingRes.item.id : "";
      expect(await work.linkHolding(stuckRun, "103", stuckHoldingId)).toBe(true);
      failStageWrite = true;
      expect(
        await work.tool(stuckRun, "work_pool_move", {
          stage: stages.review,
          body: "Stuck handoff",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: stuckRun.id }, data: { status: "completed" } });

      sentNotifications.length = 0;
      // Attempt 2 (+60s) and Attempt 3 (+5m): still open, no stuck notification yet.
      currentClock = new Date(currentClock.getTime() + 61_000);
      expect(await work.tick()).toBe(0);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: stuckHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: null });
      expect(sentNotifications).toHaveLength(0);

      currentClock = new Date(currentClock.getTime() + 5 * 60_000 + 1_000);
      expect(await work.tick()).toBe(0);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: stuckHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: null });
      expect(sentNotifications).toHaveLength(0);

      // Attempt 4 (+15m): exhausts retries -> marks attentionAt and notifies Owner with kind "stuck".
      currentClock = new Date(currentClock.getTime() + 15 * 60_000 + 1_000);
      expect(await work.tick()).toBe(0);
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: stuckHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: expect.any(Date) });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "stuck",
          botId: botsByName.Coding!.id,
          body: expect.stringContaining("Card 103"),
        }),
      );
      expect((await runFor("103"))?.pendingWrite).toMatchObject({
        retryAttempts: 4,
        retryExhausted: true,
      });
      failStageWrite = false;

      // 7. Human edits board before retry -> stops without overwriting, sets attentionAt, notifies Owner "stuck".
      const conflictItem = makeItem("104", stages.development);
      items.push(conflictItem);
      expect(await work.tick()).toBe(1);
      const conflictDispatch = (await runFor("104"))!;
      const conflictRun = await lease(conflictDispatch.runId!);
      expect(await work.tool(conflictRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      const conflictHoldingRes = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 104 dev",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const conflictHoldingId = "item" in conflictHoldingRes ? conflictHoldingRes.item.id : "";
      expect(await work.linkHolding(conflictRun, "104", conflictHoldingId)).toBe(true);
      failStageWrite = true;
      expect(
        await work.tool(conflictRun, "work_pool_move", {
          stage: stages.review,
          body: "Will conflict with human",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: conflictRun.id }, data: { status: "completed" } });
      failStageWrite = false;
      // Human takes ownership before the 60s retry fires.
      conflictItem.owner = { text: "Human Reviewer" };
      sentNotifications.length = 0;
      currentClock = new Date(currentClock.getTime() + 61_000);
      expect(await work.tick()).toBe(0);
      expect(conflictItem.owner).toEqual({ text: "Human Reviewer" });
      expect(conflictItem.stage.name).toBe(stages.development);
      expect((await runFor("104"))?.pendingWrite).toMatchObject({ conflict: true });
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: conflictHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: expect.any(Date) });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "stuck",
          botId: botsByName.Coding!.id,
          body: expect.stringContaining("Card 104"),
        }),
      );
      await prisma.scratchpadItem.update({
        where: { id: conflictHoldingId },
        data: { status: "done" },
      });

      // 7. Holding linked from a regular run before any scheduled dispatch (runId: null,
      //    progressed: false) is still recovered by holding-reconciler when nextWakeAt is missing.
      const unlinkedDispatchItem = makeItem("107", stages.development);
      items.push(unlinkedDispatchItem);
      const regularTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          status: "running",
          prompt: "link before scheduled dispatch",
        },
      });
      const regularRunRow = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          taskId: regularTask.id,
          status: "running",
          leaseFence: 1,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          trigger: "user",
          origin: "human",
        },
      });
      const regularRun = {
        id: regularRunRow.id,
        spaceId: regularRunRow.spaceId,
        botId: regularRunRow.botId,
        userId: regularRunRow.userId,
        threadId: regularRunRow.threadId,
        trigger: regularRunRow.trigger,
        taskId: regularRunRow.taskId,
        workerId: "worker-1",
        fence: 1,
      };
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
      await prisma.run.update({ where: { id: regularRunRow.id }, data: { status: "completed" } });
      currentClock = new Date(currentClock.getTime() + 5 * 60_000);
      await prisma.scratchpadItem.update({
        where: { id: preDispatchHoldingId },
        data: { nextWakeAt: null, updatedAt: new Date(currentClock.getTime() - 5 * 60_000) },
      });
      expect(await reconcileHoldings({ prisma, jobs, events, notifications }, currentClock)).toBe(
        1,
      );

      // 8. Shared messaging channel runs are excluded from work pool authorization even for role Bots.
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

      // 9. Stage mutation succeeds with receipt, immediate readback fails -> reconciles
      //    receipt, closes linked holding, and completes human-stage owner notification.
      const readbackItem = makeItem("108", stages.testing);
      items.push(readbackItem);
      const rbTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Testing!.id,
          threadId: botsByName.Testing!.threadId,
          status: "running",
          prompt: "readback failure reconciliation",
        },
      });
      const rbRunRow = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Testing!.id,
          threadId: botsByName.Testing!.threadId,
          taskId: rbTask.id,
          status: "running",
          leaseFence: 1,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
          trigger: "user",
          origin: "human",
        },
      });
      const rbRun = {
        id: rbRunRow.id,
        spaceId: rbRunRow.spaceId,
        botId: rbRunRow.botId,
        userId: rbRunRow.userId,
        threadId: rbRunRow.threadId,
        trigger: rbRunRow.trigger,
        taskId: rbRunRow.taskId,
        workerId: "worker-1",
        fence: 1,
      };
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
      expect(
        await work.tool(rbRun, "work_pool_move", {
          itemId: "108",
          stage: stages.acceptance,
          body: "Verified ready for acceptance",
        }),
      ).toEqual({
        stage: stages.acceptance,
        owner: null,
        holdingClosed: true,
      });
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: rbHoldingId } }),
      ).toMatchObject({ status: "done", closedOutcome: expect.stringContaining("handed_off:") });
      expect((await runFor("108"))?.pendingWrite).toBeNull();
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "ready",
          botId: botsByName.Testing!.id,
          body: expect.stringContaining("Card 108"),
        }),
      );

      // 10. T3 finishes and wakes the role Bot (trigger: work_pool), the Bot asks Owner, the T3
      //     binding closes, Owner answers and resumes the run -> describeAssignment still grants
      //     regular role-Bot work pool access and explicit itemId work_pool_move succeeds.
      await prisma.run.update({
        where: { id: channelRunRow.id },
        data: { status: "completed" },
      });
      await prisma.run.updateMany({
        where: { botId: botsByName.Coding!.id, status: { in: ["queued", "leased", "running"] } },
        data: { status: "completed" },
      });
      await prisma.scratchpadItem.updateMany({
        where: { botId: botsByName.Coding!.id, status: "open" },
        data: { status: "done" },
      });
      for (const prior of items) {
        if (prior.stage.name === stages.development) {
          prior.stage = { ...prior.stage, name: stages.acceptance, updatedAt: "cleared" };
          prior.owner = null;
        }
      }
      const t3ResumeItem = makeItem("109", stages.development);
      items.push(t3ResumeItem);
      expect(await work.tick()).toBe(1);
      const t3Dispatch = (await runFor("109"))!;
      const t3InitialRun = await lease(t3Dispatch.runId!);
      expect(await work.tool(t3InitialRun, "work_pool_claim", { itemId: "109" })).toEqual({
        owner: "Coding",
      });
      await prisma.run.update({
        where: { id: t3InitialRun.id },
        data: { status: "completed" },
      });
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
          status: "running",
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
          clientNonce: t3WakeNonce(t3Binding.id, "terminal:research-1"),
          workPoolSourceRunId: t3InitialRun.id,
          leaseFence: 1,
          leaseOwner: "worker-1",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      // Bot pauses to ask Owner, and meanwhile the T3 binding finishes and closes.
      await prisma.run.update({
        where: { id: t3WakeRun.id },
        data: { status: "waiting_input" },
      });
      await prisma.t3ThreadBinding.update({
        where: { id: t3Binding.id },
        data: { watching: false, wakeKey: null, wakeRunId: null },
      });
      // Owner answers -> run resumes with a fresh lease.
      const resumedT3Wake = await lease(t3WakeRun.id);
      expect(await work.continuationRunId(resumedT3Wake, t3Binding.id)).toBeUndefined();
      const resumedDesc = await work.describeAssignment(resumedT3Wake, t3Binding.id);
      expect(resumedDesc).toMatchObject({
        moveTargets: expect.arrayContaining([stages.review]),
      });
      expect(resumedDesc?.runId).toBeUndefined();
      // Without explicit itemId it refuses to guess; with explicit itemId list + move succeed.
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

      // 11. Same-Bot human reassignment after owner clear during pending stage retry escalates
      //     conflict rather than clearing the new assignment and advancing the stale handoff.
      const sameBotConflict = makeItem("110", stages.development);
      items.push(sameBotConflict);
      expect(await work.tick()).toBe(1);
      const sbcDispatch = (await runFor("110"))!;
      const sbcRun = await lease(sbcDispatch.runId!);
      expect(await work.tool(sbcRun, "work_pool_claim", {})).toEqual({ owner: "Coding" });
      failStageWrite = true;
      expect(
        await work.tool(sbcRun, "work_pool_move", {
          stage: stages.review,
          body: "Will conflict with same-bot reassignment",
        }),
      ).toMatchObject({ status: "needs_verification" });
      await prisma.run.update({ where: { id: sbcRun.id }, data: { status: "completed" } });
      failStageWrite = false;
      // Human reassigns the cleared card back to the same Bot before retry fires.
      sameBotConflict.owner = { text: "Coding" };
      sentNotifications.length = 0;
      currentClock = new Date(currentClock.getTime() + 61_000);
      expect(await work.tick()).toBe(0);
      expect(sameBotConflict.owner).toEqual({ text: "Coding" });
      expect(sameBotConflict.stage.name).toBe(stages.development);
      expect((await runFor("110"))?.pendingWrite).toMatchObject({ conflict: true });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "stuck",
          botId: botsByName.Coding!.id,
          body: expect.stringContaining("Card 110"),
        }),
      );

      // 12. Moving a card to acceptance and then pausing on ask_user (waiting_input) without
      //     calling notify_owner still flushes the deferred ready fallback when the run pauses.
      const pauseItem = makeItem("111", stages.testing);
      items.push(pauseItem);
      const pauseComputer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scopeKey: spaceId,
          homeKey: spaceId,
          kind: "fake",
          state: "running",
        },
      });
      await prisma.bot.update({
        where: { id: botsByName.Testing!.id },
        data: { computerId: pauseComputer.id },
      });
      const pauseTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Testing!.id,
          threadId: botsByName.Testing!.threadId,
          status: "queued",
          prompt: "Move card 111 to acceptance and ask a follow-up question",
        },
      });
      const pauseRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Testing!.id,
          threadId: botsByName.Testing!.threadId,
          taskId: pauseTask.id,
          status: "queued",
          trigger: "user",
          origin: "human",
        },
      });
      const pauseDir = await mkdtemp(join(tmpdir(), "pool-pause-fallback-"));
      try {
        const pauseExecutor = createRunExecutor({
          prisma,
          events: createThreadEvents(prisma),
          runtime: {
            describe: () => new ScriptedAgentRuntime().describe(),
            abort: async () => undefined,
            async *run() {
              yield {
                type: "tool",
                name: "work_pool_claim",
                args: { itemId: "111" },
                executionId: "claim-111",
              };
              yield {
                type: "tool",
                name: "work_pool_move",
                args: {
                  itemId: "111",
                  stage: stages.acceptance,
                  body: "Verified ready before asking follow-up",
                },
                executionId: "move-111",
              };
              yield {
                type: "ask",
                text: "Should I also verify staging?",
                actions: [{ id: "yes", label: "Yes" }],
              };
            },
          },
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
          jobs,
          workPool: work,
          notifications: {
            describe: () => ({
              id: "test-notify",
              contractVersion: "1",
              adapterVersion: "1",
              capabilities: { push: true, email: false },
            }),
            send: notifications.send,
          },
          sandbox: new FakeSandboxProvider(),
          memory: { read: async () => ({ documents: [] }) } as unknown as MemoryStore,
          memoryProviders: { resolve: async () => null },
          home: new LocalAgentHomeStore(pauseDir, prisma),
          secretStore: new EncryptedSecretStore("fixture-encryption-key"),
          secrets: [],
        });
        sentNotifications.length = 0;
        await pauseExecutor.continueRun(pauseRun.id, "pause-worker");
        expect(
          await prisma.run.findUnique({ where: { id: pauseRun.id }, select: { status: true } }),
        ).toEqual({ status: "waiting_input" });
        expect(pauseItem.stage.name).toBe(stages.acceptance);
        expect(sentNotifications).toContainEqual(
          expect.objectContaining({
            kind: "ready",
            botId: botsByName.Testing!.id,
            body: expect.stringContaining("Card 111"),
          }),
        );
      } finally {
        await rm(pauseDir, { recursive: true, force: true });
      }

      // 13. Destination stage already matches target without a saved receipt -> verification
      //     attempts count toward exhaustion and escalate stuck instead of looping forever.
      const unverifiedItem = makeItem("112", stages.development);
      items.push(unverifiedItem);
      const uvTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          status: "completed",
          prompt: "unverified stage receipt",
        },
      });
      const uvRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          taskId: uvTask.id,
          status: "completed",
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
        },
      });
      const uvHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 112 unverified handoff",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const uvHoldingId = "item" in uvHolding ? uvHolding.item.id : "";
      await prisma.workPoolDispatch.create({
        data: {
          poolId,
          itemId: "112",
          revision: "uv-rev-112",
          stage: stages.development,
          stageVersion: "stage-112:v1",
          botId: botsByName.Coding!.id,
          botName: "Coding",
          spaceId,
          userId,
          runId: uvRun.id,
          holdingId: uvHoldingId,
          claimed: true,
          progressed: true,
          pendingWrite: {
            step: "stage",
            key: "uv-key-112",
            target: stages.review,
            owner: null,
            ownerVersion: null,
            runId: uvRun.id,
            handoffSummary: "Moved without receipt",
            retryAttempts: 3,
            nextRetryAt: new Date(currentClock.getTime() - 1_000).toISOString(),
          },
        },
      });
      // Board shows target stage, but saved pendingWrite has no receipt so reconcile() cannot confirm it.
      unverifiedItem.stage = { id: "stage-112", name: stages.review, updatedAt: "v2" };
      sentNotifications.length = 0;
      expect(await work.tick()).toBe(0);
      expect((await runFor("112"))?.pendingWrite).toMatchObject({
        retryExhausted: true,
        retryAttempts: 4,
      });
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: uvHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: expect.any(Date) });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "stuck",
          botId: botsByName.Coding!.id,
          body: expect.stringContaining("Card 112"),
        }),
      );

      // 14. Unverified clear_owner (board owner is null without a saved receipt) counts toward
      //     retry exhaustion instead of looping forever.
      const uvOwnerItem = makeItem("113", stages.development);
      items.push(uvOwnerItem);
      const uvOwnerTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          status: "completed",
          prompt: "unverified owner clear",
        },
      });
      const uvOwnerRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Coding!.id,
          threadId: botsByName.Coding!.threadId,
          taskId: uvOwnerTask.id,
          status: "completed",
          trigger: WORK_POOL_TRIGGER,
          origin: WORK_POOL_TRIGGER,
        },
      });
      const uvOwnerHolding = await addHoldingFromTool(
        { prisma, now: () => currentClock },
        {
          spaceId,
          botId: botsByName.Coding!.id,
          userId,
          title: "Card 113 unverified clear_owner",
          threadId: botsByName.Coding!.threadId,
          next: { afterMinutes: 30 },
        },
      );
      const uvOwnerHoldingId = "item" in uvOwnerHolding ? uvOwnerHolding.item.id : "";
      await prisma.workPoolDispatch.create({
        data: {
          poolId,
          itemId: "113",
          revision: "uv-owner-rev-113",
          stage: stages.development,
          stageVersion: "stage-113:v1",
          botId: botsByName.Coding!.id,
          botName: "Coding",
          spaceId,
          userId,
          runId: uvOwnerRun.id,
          holdingId: uvOwnerHoldingId,
          claimed: true,
          progressed: true,
          pendingWrite: {
            step: "clear_owner",
            key: "uv-owner-key-113",
            target: stages.review,
            owner: null,
            ownerVersion: null,
            runId: uvOwnerRun.id,
            handoffSummary: "Cleared owner without receipt",
            retryAttempts: 3,
            nextRetryAt: new Date(currentClock.getTime() - 1_000).toISOString(),
          },
        },
      });
      sentNotifications.length = 0;
      expect(await work.tick()).toBe(0);
      expect((await runFor("113"))?.pendingWrite).toMatchObject({
        retryExhausted: true,
        retryAttempts: 4,
      });
      expect(
        await prisma.scratchpadItem.findUniqueOrThrow({ where: { id: uvOwnerHoldingId } }),
      ).toMatchObject({ status: "open", attentionAt: expect.any(Date) });
      expect(sentNotifications).toContainEqual(
        expect.objectContaining({
          kind: "stuck",
          botId: botsByName.Coding!.id,
          body: expect.stringContaining("Card 113"),
        }),
      );

      // 15. Destination-stage Bot calling work_pool_claim on an item whose source dispatch
      //     still has an unresolved pendingWrite gets needs_verification without wiping pendingWrite.
      const reviewCheckTask = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Review!.id,
          threadId: botsByName.Review!.threadId,
          status: "queued",
          prompt: "Check review stage",
        },
      });
      const reviewCheckRun = await prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: botsByName.Review!.id,
          threadId: botsByName.Review!.threadId,
          taskId: reviewCheckTask.id,
          status: "queued",
          trigger: "user",
        },
      });
      const leasedReviewCheck = await lease(reviewCheckRun.id);
      expect(
        await work.tool(leasedReviewCheck, "work_pool_claim", { itemId: "112" }),
      ).toMatchObject({
        status: "needs_verification",
      });
      expect(await runFor("112")).toMatchObject({
        botId: botsByName.Coding!.id,
        runId: uvRun.id,
        pendingWrite: expect.objectContaining({
          step: "stage",
          retryExhausted: true,
        }),
      });
      await prisma.run.update({
        where: { id: reviewCheckRun.id },
        data: { status: "completed" },
      });
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
      await prisma.t3ThreadBinding.deleteMany({ where: { spaceId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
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

  // Multi-item fallback suppression matches by holdingId or item reference, not kind alone.
  const cardA = {
    kind: "ready" as const,
    holdingId: "h-a",
    itemId: "42",
    itemTitle: "Timeout validation",
    itemUrl: "https://github.com/demo/app/issues/42",
  };
  const cardB = {
    kind: "ready" as const,
    holdingId: "h-b",
    itemId: "43",
    itemTitle: "Retry jitter clamping",
    itemUrl: "https://github.com/demo/app/issues/43",
  };
  expect(
    workPoolNoticeCoveredByTurnNotification(cardA, [
      { kind: "ready", holdingId: "h-a", text: "Card #42 ready" },
    ]),
  ).toBe(true);
  expect(
    workPoolNoticeCoveredByTurnNotification(cardB, [
      { kind: "ready", holdingId: "h-a", text: "Card #42 ready" },
    ]),
  ).toBe(false);
  expect(
    workPoolNoticeCoveredByTurnNotification(cardB, [
      { kind: "ready", text: "Unrelated notice about another task" },
    ]),
  ).toBe(false);
  expect(
    workPoolNoticeCoveredByTurnNotification(cardB, [
      { kind: "ready", text: "Please review https://github.com/demo/app/issues/43" },
    ]),
  ).toBe(true);
});
