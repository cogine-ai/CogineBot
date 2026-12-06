import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import {
  answerRunInput,
  createDb,
  createThreadEvents,
  createThreadMessage,
  pauseRunForInput,
  runAsTenant,
} from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { createRunExecutor } from "./executor.js";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { GitHubWorkPool } from "./github-work-pool.js";
import { LocalAgentHomeStore } from "./home.js";
import { partitionRuntimeTools } from "./pi-agent-tools.js";
import { createRunTrust } from "./run-trust.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";
import { EncryptedSecretStore } from "./secrets.js";
import {
  applyT3Observation,
  findPullRequestReviewThread,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
} from "./t3-thread-binding.js";
import { t3WakeNonce } from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";
import { createWorkPool } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import type { WorkPoolProvider } from "./work-pool-provider.js";
import { WorkPoolExclusiveWriteRequired } from "./work-pool-provider.js";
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
    let fixtureWriterValid = true;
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
        case "WorkPoolIssueComments": {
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
    const makePool = (controlled = true) => {
      const provider: WorkPoolProvider = new GitHubWorkPool(config, fakeToken, fakeGitHub);
      if (controlled) {
        provider.withExclusivePlacement = async (_itemId, _signal, operation) => {
          if (!fixtureWriterValid) return undefined;
          return await operation(async () => {
            if (!fixtureWriterValid) throw new WorkPoolExclusiveWriteRequired();
          });
        };
      }
      return createWorkPool({
        config,
        prisma,
        jobs,
        provider,
        events: createThreadEvents(prisma),
      });
    };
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
        events: { append: vi.fn(async () => ({}) as never), notify: vi.fn() },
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
      expect(binding.workPoolWakeRunId).toBe(binding.wakeRunId);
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
      expect(await settleT3WakeDelivery(t3Deps, bindingId)).toBe("settled");
      expect(await prisma.message.count({ where: { threadId: coding.threadId } })).toBe(0);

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
          await prisma.t3ThreadBinding.update({
            where: { id: rebound.id },
            data: { watching: false, wakeKey: null, wakeRunId: null },
          });
          expect(await makePool().tick()).toBe(0);
          const wake = await lease(rebound.workPoolWakeRunId!);
          expect(await work.describeAssignment(wake, rebound.id)).toMatchObject({
            runId: retry.runId,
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
      expect(
        await work.tool(concurrent, "work_pool_move", {
          stage: stages.decision,
          body: "Concurrent edit",
        }),
      ).toMatchObject({ status: "needs_verification" });
      onComment = undefined;
      expect(changed.owner?.text).toBe("Human owner");
      expect(writes).toEqual(["comment"]);
      expect(await runFor("changed")).toMatchObject({ pendingWrite: { conflict: true } });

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
        status: "needs_verification",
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

      const defaultPool = makePool(false);
      const manualRun = await lease(messageRootId);
      const noticesBefore = await prisma.message.count({
        where: { threadId: manualRun.threadId, role: "system" },
      });
      writes.length = 0;
      expect(await defaultPool.describeAssignment(manualRun)).toMatchObject({ moveTargets: [] });
      expect(await defaultPool.tool(manualRun, "work_pool_read", {})).toMatchObject({
        status: "manual_review",
        moveTargets: [],
      });
      expect(await defaultPool.tool(manualRun, "work_pool_claim", {})).toMatchObject({
        status: "manual_review",
      });
      expect(
        await makePool(false).tool(manualRun, "work_pool_move", {
          stage: stages.decision,
          body: "Manual review",
        }),
      ).toMatchObject({ status: "manual_review" });
      expect(
        await prisma.message.count({ where: { threadId: manualRun.threadId, role: "system" } }),
      ).toBe(noticesBefore + 1);
      expect(writes).toEqual([]);
      expect(reportItem.owner).toBeNull();
      expect(reportItem.stage.name).toBe(stages.review);
      expect(
        await defaultPool.tool(manualRun, "work_pool_comment", { body: "Append-only progress" }),
      ).toEqual({ commented: true });
      expect(writes).toEqual(["comment"]);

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
        expect(await makePool(false).tool(slowRun, "work_pool_move", handoffArgs)).toMatchObject({
          status: "manual_review",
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
        status: "needs_verification",
        error: expect.stringContaining("comment is missing"),
      });
      expect(writes).toEqual(["comment", "release"]);
      expect(changedComment.stage.name).toBe(stages.review);
      afterOwnerReceipt = undefined;

      const lostAuthority = item("lost-writer-authority", stages.review);
      items.splice(0, items.length, lostAuthority);
      expect(await work.tick()).toBe(1);
      const lostRun = await lease((await runFor(lostAuthority.id))!.runId!);
      expect(await work.tool(lostRun, "work_pool_claim", {})).toEqual({ owner: "Review" });
      onComment = () => {
        fixtureWriterValid = false;
      };
      writes.length = 0;
      expect(
        await work.tool(lostRun, "work_pool_move", {
          stage: stages.decision,
          body: "Writer revoked",
        }),
      ).toMatchObject({ status: "manual_review" });
      expect(writes).toEqual(["comment"]);
      expect(lostAuthority.owner).toMatchObject({ text: "Review" });
      expect(lostAuthority.stage.name).toBe(stages.review);
      fixtureWriterValid = true;
      onComment = undefined;

      const dispatch = async (entry: ReturnType<typeof item>) => {
        items.splice(0, items.length, entry);
        expect(await makePool(false).tick()).toBe(1);
        return lease((await runFor(entry.id))!.runId!);
      };
      const finish = async (id: string) => {
        await prisma.run.update({ where: { id }, data: { status: "completed" } });
      };
      const noticesWith = (threadId: string, snippet: string) =>
        prisma.message
          .findMany({ where: { threadId, role: "system" }, select: { blocks: true } })
          .then((messages) =>
            messages.filter(({ blocks }) => JSON.stringify(blocks).includes(snippet)),
          );

      const stopped = item("stopped-after-clear", stages.review);
      const stoppedRun = await dispatch(stopped);
      expect(await makePool(false).tool(stoppedRun, "work_pool_read", {})).toMatchObject({
        status: "manual_review",
      });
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
        pendingWrite: { step: "clear_owner", ready: { owner: null } },
      });
      await finish(stoppedRun.id);
      await prisma.run.delete({ where: { id: stoppedRun.id } });
      expect(await Promise.all([makePool(false).tick(), makePool(false).tick()])).toEqual([0, 0]);
      expect(await makePool(false).tick()).toBe(0);
      const partialNotices = await noticesWith(
        stoppedRun.threadId,
        "owner field was cleared and verified",
      );
      expect.soft(partialNotices).toHaveLength(1);
      expect.soft(JSON.stringify(partialNotices)).toContain("stage change was not sent");
      expect.soft(JSON.stringify(partialNotices)).toContain("Check the comment, owner and stage");
      expect(writes).toEqual(["comment", "release"]);
      expect(stopped).toMatchObject({ owner: null, stage: { name: stages.review } });

      const rejected = item("ordinary-comment-rejected", stages.review);
      const rejectedRun = await dispatch(rejected);
      rejectComment = true;
      const denied = await makePool(false).tool(rejectedRun, "work_pool_comment", {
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
      await makePool(false).tick();
      expect.soft(await runFor(rejected.id)).toMatchObject({ redispatches: 1 });

      const later = item("ordinary-comment-rejected-read-failed", stages.review);
      const laterRun = await dispatch(later);
      onComment = () => {
        failItemReads = 3;
      };
      expect(
        await makePool(false).tool(laterRun, "work_pool_comment", { body: "Retry readback" }),
      ).toMatchObject({ status: "needs_verification" });
      onComment = undefined;
      expect.soft(await runFor(later.id)).toMatchObject({
        pendingWrite: { step: "comment", rejectedComment: true },
        progressed: false,
      });
      await finish(laterRun.id);
      writes.length = 0;
      await makePool(false).tick();
      await makePool(false).tick();
      expect.soft(await runFor(later.id)).toMatchObject({ pendingWrite: null, redispatches: 1 });
      expect(writes).toEqual([]);

      const marked = item("ordinary-comment-confirmed-marker", stages.review);
      const markedRun = await dispatch(marked);
      keepRejectedMarker = true;
      expect(
        await makePool(false).tool(markedRun, "work_pool_comment", { body: "Has a marker" }),
      ).toEqual({ commented: true });
      expect(await runFor(marked.id)).toMatchObject({ pendingWrite: null, progressed: true });
      keepRejectedMarker = false;

      const changedPlacement = item("ordinary-comment-rejected-owner-changed", stages.review);
      const changedPlacementRun = await dispatch(changedPlacement);
      onComment = () => {
        changedPlacement.owner = { text: "Human fixture owner" };
      };
      expect(
        await makePool(false).tool(changedPlacementRun, "work_pool_comment", {
          body: "Changed owner",
        }),
      ).toMatchObject({ status: "needs_verification" });
      onComment = undefined;
      rejectComment = false;
      await finish(changedPlacementRun.id);
      expect(await makePool(false).tick()).toBe(0);
      expect(await runFor(changedPlacement.id)).toMatchObject({
        pendingWrite: { step: "comment", conflict: true },
        redispatches: 0,
      });

      const unknownComment = item("ordinary-comment-no-response", stages.review);
      const unknownCommentRun = await dispatch(unknownComment);
      loseCommentWithoutMarker = true;
      writes.length = 0;
      expect(
        await makePool(false).tool(unknownCommentRun, "work_pool_comment", { body: "No receipt" }),
      ).toMatchObject({ status: "needs_verification" });
      loseCommentWithoutMarker = false;
      await finish(unknownCommentRun.id);
      expect(await makePool(false).tick()).toBe(0);
      expect(await makePool(false).tick()).toBe(0);
      expect(await runFor(unknownComment.id)).toMatchObject({
        pendingWrite: { step: "comment" },
        redispatches: 0,
      });
      expect((await runFor(unknownComment.id))?.pendingWrite).not.toHaveProperty("rejectedComment");
      expect(writes).toEqual(["comment"]);

      const exhaustAfterReading = async (entry: ReturnType<typeof item>) => {
        const first = await dispatch(entry);
        expect(await makePool(false).tool(first, "work_pool_read", {})).toMatchObject({
          status: "manual_review",
        });
        for (let retry = 1; retry <= 2; retry++) {
          await finish((await runFor(entry.id))!.runId!);
          expect(await makePool(false).tick()).toBe(1);
          expect(await runFor(entry.id)).toMatchObject({ redispatches: retry });
        }
        await finish((await runFor(entry.id))!.runId!);
        return first.threadId;
      };
      const exhaustedIssue = item("issue-after-read", stages.review);
      await exhaustAfterReading(exhaustedIssue);
      expect(await Promise.all([makePool(false).tick(), makePool(false).tick()])).toEqual([0, 0]);
      expect(await makePool(false).tick()).toBe(0);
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
      expect(await makePool(false).tick()).toBe(0);
      expect(await makePool(false).tick()).toBe(0);
      const draftNotices = await noticesWith(draftThread, "I stopped after two retries");
      expect.soft(draftNotices).toHaveLength(1);
      expect.soft(JSON.stringify(draftNotices)).toContain("Update the item or reopen it to resume");
      expect
        .soft(JSON.stringify(draftNotices))
        .toContain("could not be posted safely on the board");
      expect
        .soft(await runFor(exhaustedDraft.id))
        .toMatchObject({ redispatches: 2, noticed: true });

      const deniedIssue = item("issue-notice-denied", stages.review);
      const deniedThread = await exhaustAfterReading(deniedIssue);
      rejectComment = true;
      onComment = () => {
        failItemReads = 3;
      };
      expect(await makePool(false).tick()).toBe(0);
      onComment = undefined;
      expect(await makePool(false).tick()).toBe(0);
      expect(await makePool(false).tick()).toBe(0);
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

it("offers work pool tools only on its configured background runs", () => {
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
  expect(names("user", true)).toEqual([]);
  expect(names(WORK_POOL_TRIGGER, false)).toEqual([]);
  expect(names(WORK_POOL_TRIGGER, true)).toEqual([
    "work_pool_read",
    "work_pool_claim",
    "work_pool_comment",
    "work_pool_move",
  ]);
  const { listed } = partitionRuntimeTools(
    selectBuiltinToolsForRun({
      ...options,
      trigger: WORK_POOL_TRIGGER,
      workPoolEnabled: true,
      workPoolMoveTargets: ["Review fixture"],
    }),
  );
  expect(listed.map(({ name }) => name)).toContain("work_pool_comment");
  expect(listed.map(({ name }) => name)).toContain("work_pool_move");
});
