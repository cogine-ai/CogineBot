import { randomUUID } from "node:crypto";
import { HOLDING_TRIGGER, WORK_POOL_TRIGGER } from "@rakazo/contracts";
import { createDb } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { selectBuiltinToolsForRun } from "./executor/model-request.js";
import { GitHubWorkPool } from "./github-work-pool.js";
import { partitionRuntimeTools } from "./pi-agent-tools.js";
import { createWorkPoolTools } from "./work-pool.js";
import { parseWorkPoolConfig } from "./work-pool-config.js";
import { isWorkPoolTool } from "./work-pool-tools.js";

const runPostgres = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describePostgres = describe.skipIf(!runPostgres);

describePostgres("Shared GitHub Projects board", () => {
  it("lets any Bot work across stages and resumes from GitHub after an uncertain write", async () => {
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
    let failNextItemRead = false;
    let changeStageOnOwnerClear = false;
    const events = { notify: vi.fn(async () => {}) };
    // 10:00 Asia/Shanghai on 2026-12-07 (Monday)
    const currentClock = new Date("2026-12-07T02:00:00.000Z");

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
          if (failNextItemRead) {
            return new Response(null, { status: 400 });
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
              updatedAt: `moved-${entry.content.comments.totalCount}-${input.value.singleSelectOptionId}`,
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
          if (changeStageOnOwnerClear) {
            entry.stage = { ...entry.stage, name: stages.decision, updatedAt: "human-edit" };
          }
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
          throw new Error(`Unexpected GraphQL operation: ${query}`);
      }
    };

    const work = createWorkPoolTools({
      config,
      provider: new GitHubWorkPool(config, fakeToken, fakeGitHub),
      prisma,
      events,
    });
    const poolId = `${config.organization.toLowerCase()}/${config.projectNumber}`;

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
      for (const name of ["Product", "Coding"]) {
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

      const coding = await createLeasedRun(botsByName.Coding!, "user");
      const general = await createLeasedRun(
        { id: generalBot.id, threadId: generalBot.thread!.id },
        "user",
      );
      items.push(
        makeItem("101", stages.testing),
        makeItem("102", stages.done),
        makeItem("103", stages.review),
      );
      const workPoolKey = { poolId, itemId: "101" };
      await prisma.workPoolDispatch.create({
        data: {
          ...workPoolKey,
          stage: stages.product,
          stageVersion: "old",
          revision: "old",
          botId: coding.botId,
          botName: "Coding",
          spaceId,
          userId,
          pendingWrite: { conflict: true },
        },
      });
      expect(await work.tool(general, "work_pool_list", {})).toMatchObject({
        items: items.map(({ id, stage }) => ({ itemId: id, stage: stage.name })),
      });
      expect(await work.tool(general, "work_pool_read", { itemId: "101" })).toMatchObject({
        stage: stages.testing,
        moveTargets: expect.arrayContaining([stages.development]),
      });
      expect(await work.tool(coding, "work_pool_claim", { itemId: "101" })).toMatchObject({
        owner: "Coding",
      });
      expect(await work.tool(general, "work_pool_claim", { itemId: "101" })).toMatchObject({
        owner: "General",
      });
      expect(
        await work.tool(coding, "work_pool_comment", { itemId: "101", body: "Checked it." }),
      ).toMatchObject({ commented: true });
      const move = { itemId: "101", stage: stages.development, body: "Reopen for a follow-up." };
      failStageWrite = true;
      expect(await work.tool(coding, "work_pool_move", move)).toMatchObject({
        status: "needs_verification",
      });
      failStageWrite = false;
      expect(await work.tool(general, "work_pool_read", { itemId: "101" })).toMatchObject({
        stage: stages.testing,
        owner: null,
      });
      expect(await work.tool(coding, "work_pool_move", move)).toEqual({
        stage: stages.development,
        owner: null,
      });
      expect(items[0]!.content.comments.nodes).toHaveLength(2);
      expect(
        await work.tool(coding, "work_pool_comment", { itemId: "101", body: "Checked it." }),
      ).toMatchObject({ commented: true });
      expect(
        await work.tool(coding, "work_pool_move", { ...move, body: "Different update" }),
      ).toHaveProperty("error");
      expect(items[0]!.content.comments.nodes).toHaveLength(2);
      const holding = await prisma.scratchpadItem.create({
        data: { spaceId, userId, botId: coding.botId, title: "Existing board link" },
      });
      failNextItemRead = true;
      expect(await work.linkHolding(coding, "101", holding.id)).toBe(true);
      failNextItemRead = false;
      expect(
        await prisma.workPoolDispatch.findUnique({
          where: { poolId_itemId: { poolId, itemId: "101" } },
        }),
      ).toMatchObject({ holdingId: holding.id });
      expect(
        await work.tool(general, "work_pool_comment", {
          itemId: "102",
          body: "Can also comment after completion",
        }),
      ).toMatchObject({ commented: true });
      expect(await work.tool(general, "work_pool_claim", { itemId: "102" })).toMatchObject({
        owner: "General",
      });
      changeStageOnOwnerClear = true;
      expect(
        await work.tool(general, "work_pool_move", {
          itemId: "102",
          stage: stages.testing,
          body: "Check the follow-up",
        }),
      ).toMatchObject({ status: "needs_verification" });
      changeStageOnOwnerClear = false;
      expect(items[1]!.stage.name).toBe(stages.decision);
      failReadAfterStageWriteOnce = true;
      const lostReceipt = { itemId: "103", stage: stages.done, body: "Completed" };
      expect(await work.tool(general, "work_pool_move", lostReceipt)).toMatchObject({
        status: "needs_verification",
      });
      failNextItemRead = false;
      expect(await work.tool(general, "work_pool_move", lostReceipt)).toEqual({
        stage: stages.done,
        owner: null,
      });
      expect(items[2]!.content.comments.nodes).toHaveLength(1);
      expect(
        await work.tool({ ...general, fence: 0 }, "work_pool_claim", { itemId: "101" }),
      ).toHaveProperty("error");
      expect(
        await work.tool({ ...general, spaceId: randomUUID() }, "work_pool_list", {}),
      ).toHaveProperty("error");
      expect(await prisma.run.count({ where: { spaceId, trigger: WORK_POOL_TRIGGER } })).toBe(0);
      publicProject = true;
      const publicProvider = new GitHubWorkPool(config, fakeToken, fakeGitHub);
      await expect(publicProvider.list(AbortSignal.timeout(1000))).rejects.toThrow(
        "requires a private GitHub Project",
      );
    } finally {
      await prisma.workPoolDispatch.deleteMany({ where: { poolId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      await pool.end();
    }
  }, 60_000);
});

it("offers work pool tools to Bots in the configured Space across triggers", () => {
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
    })
      .map(({ name }) => name)
      .filter(isWorkPoolTool),
  ).toEqual([]);
  const { listed } = partitionRuntimeTools(
    selectBuiltinToolsForRun({
      ...options,
      trigger: HOLDING_TRIGGER,
      workPoolEnabled: true,
    }),
  );
  expect(listed.map(({ name }) => name)).toContain("work_pool_list");
  expect(listed.map(({ name }) => name)).toContain("work_pool_comment");
  expect(listed.map(({ name }) => name)).toContain("work_pool_move");
});
