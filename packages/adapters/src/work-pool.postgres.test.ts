import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import { createDb } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { GitHubWorkPool } from "./github-work-pool.js";
import { createRunTrust } from "./run-trust.js";
import {
  applyT3Observation,
  loadT3ContinuationContext,
  recordT3ThreadBinding,
} from "./t3-thread-binding.js";
import { t3WakeNonce } from "./t3-thread-wake.js";
import { settleT3WakeDelivery } from "./t3-wake-delivery.js";
import { createWorkPool } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("GitHub Projects work pool", () => {
  it("routes review, returns findings to coding, and wakes testing after clearance", async () => {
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
            pullRequestCursors.push(variables.cursor);
            if (denyEarlierCommentRead) return Response.json({ errors: [{ message: fakeToken }] });
            const comments = pullRequestCommentPage(
              pullRequests[21].comments.nodes,
              Number(variables.cursor),
              100,
            );
            return Response.json({ data: { node: { comments } } });
          }
          expect(variables.id).toBe(first.content.id);
          pagedCursors.push(variables.cursor);
          const hasPreviousPage = variables.cursor === "recent";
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
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: entry.id } } },
          });
        }
        case "WorkPoolClearOwner": {
          writes.push("release");
          const entry = items.find(({ id }) => id === input.itemId)!;
          entry.owner = null;
          return Response.json({
            data: { clearProjectV2ItemFieldValue: { projectV2Item: { id: entry.id } } },
          });
        }
        case "WorkPoolAddComment": {
          const pullRequest = Object.values(pullRequests).find(({ id }) => id === input.subjectId);
          if (pullRequest) {
            if (denyPullRequestWrite)
              return Response.json({
                data: { addComment: null },
                errors: [{ message: fakeToken }],
              });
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
      for (const name of Object.values(config.bots)) {
        await prisma.bot.create({
          data: { spaceId, userId, name, color: "slate", thread: { create: { spaceId, userId } } },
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
      expect(await makePool().tick()).toBe(0);
      expect(jobs.enqueue.mock.calls.filter(([job]) => job.name === "run.continue")).toHaveLength(
        7,
      );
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

      const past = new Date(Date.now() - 120_000);
      await prisma.run.update({
        where: { id: t3Wake.id },
        data: { status: "failed", completedAt: past },
      });
      expect(await settleT3WakeDelivery(t3Deps, bindingId)).toBe("waiting");
      const binding = await prisma.t3ThreadBinding.findUniqueOrThrow({ where: { id: bindingId } });
      const retry = await prisma.run.findUniqueOrThrow({ where: { id: binding.wakeRunId! } });
      expect(retry).toMatchObject({ trigger: WORK_POOL_TRIGGER, origin: WORK_POOL_TRIGGER });
      await prisma.run.update({
        where: { id: retry.id },
        data: { status: "failed", completedAt: past },
      });
      await prisma.t3ThreadBinding.update({ where: { id: bindingId }, data: { wakeAttempts: 4 } });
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
      expect(pullRequestCursors).toEqual(["102", "2"]);
      expect(writes).toHaveLength(beforeRetry);
      expect(pullRequests[21].comments.nodes).toHaveLength(107);

      denyEarlierCommentRead = true;
      await expect(work.tool(recheck, "work_pool_comment", verdict)).rejects.toThrow(
        /^GitHub Projects request failed$/,
      );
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
      await expect(work.tool(recheck, "work_pool_comment", olderVerdict)).rejects.toThrow(
        /^GitHub Projects request failed$/,
      );
      expect(writes).toHaveLength(beforeRejections);
      expect(pagedCursors).toEqual(["recent", "earlier"]);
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

it("offers work pool tools only on its configured background runs", () => {
  const options = {
    graphicalToolsAllowed: false,
    groupId: null,
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };
  const names = (trigger: string, enabled: boolean) =>
    selectBuiltinToolsForRun({ ...options, trigger, workPoolEnabled: enabled })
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
});
