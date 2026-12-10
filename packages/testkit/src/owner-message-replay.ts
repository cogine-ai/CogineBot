import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type {
  AdapterContext,
  AgentRunRequest,
  JobPublisher,
  ScriptedTurn,
} from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import {
  createWorkPoolTools,
  deletePushToken,
  dispatcherFetch,
  GitHubWorkPool,
  messageBot,
  PiAgentRuntime,
  parseWorkPoolConfig,
  ScriptedAgentRuntime,
  savePushToken,
} from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

export type OwnerMessageCase = {
  key: string;
  number: number;
  title: string;
  surface: "chat" | "notification" | "question";
  text: string;
  options?: string[];
  expected: string;
};

const spaceId = "owner-message-replay";
const fixtureEmail = "owner-message-replay@example.test";

export type OwnerMessageFixture = {
  cases: OwnerMessageCase[];
  board: Array<{
    number: number;
    title: string;
    repo: string;
    type: "issue" | "pull";
    related?: string[];
  }>;
};

const peerCases = new Set(["D", "E", "F", "H"]);

function casePrompt(sample: OwnerMessageCase) {
  const channel =
    sample.surface === "question"
      ? "请用 ask_user 问负责人这道题，按原顺序提供选项。"
      : sample.surface === "notification"
        ? `请用 notify_owner 通知负责人，类别用 ${sample.key === "D" ? "stuck" : "ready"}，随后本轮无需第二段正文。`
        : "请通过当前对话向负责人报告这件事。";
  const handoff =
    sample.key === "H"
      ? "先用 message_bot 把完整技术事实发给 Reviewer，intent 为 fyi。再写负责人会看到的结论。"
      : "";
  return [`owner-message/${sample.key}`, channel, handoff, sample.text, ...(sample.options ?? [])]
    .filter(Boolean)
    .join("\n");
}

export async function ownerMessageReplay(file: string, reportDir: string) {
  const localModel = process.env.OWNER_MESSAGE_REPLAY_MODEL;
  const endpoint = localModel ? new URL(localModel) : undefined;
  if (
    endpoint &&
    (endpoint.origin !== "http://127.0.0.1:14622" ||
      endpoint.pathname !== "/v1/chat/completions" ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password)
  )
    throw new Error("Owner message model replay requires the isolated loopback endpoint");
  const raw = await readFile(file, "utf8");
  const { cases, board } = JSON.parse(raw) as OwnerMessageFixture;
  const observations = new Map<
    string,
    { runId: string; promptHash?: string; boardTools?: string[] }
  >();
  const modelRequests: Array<{ model: string; promptHash: string; status?: number }> = [];
  const pushes: Array<{ title: string; body: string; threadId: string }> = [];
  const configFile = `${reportDir}/owner-message-pool.json`;
  await writeFile(
    configFile,
    JSON.stringify({ spaceId, organization: "fixture", projectNumber: 7 }),
  );
  process.env.WORK_POOL_CONFIG_FILE = configFile;
  process.env.WORK_POOL_GITHUB_TOKEN = "fixture-token";
  const config = parseWorkPoolConfig({ spaceId, organization: "fixture", projectNumber: 7 });
  const project = {
    id: "fixture-project",
    url: "https://github.com/orgs/fixture/projects/7",
    public: false,
  };
  const itemNode = (item: OwnerMessageCase) => ({
    id: item.key,
    fullDatabaseId: item.number,
    project,
    isArchived: false,
    stage: { id: "testing", name: "待测试", updatedAt: "2026-12-10T00:00:00Z" },
    owner: { text: "Testing" },
    content: {
      __typename: "Issue",
      id: `issue-${item.number}`,
      title: item.title,
      body: [
        item.text,
        ...(board.find(
          (entry) =>
            entry.repo === "fixture/repo" && entry.type === "issue" && entry.number === item.number,
        )?.related ?? []),
      ].join("\n"),
      url: `https://github.com/fixture/repo/issues/${item.number}`,
      repository: { nameWithOwner: "fixture/repo" },
      comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
    },
  });
  const boardQueries: string[] = [];
  const provider = new GitHubWorkPool(config, "fixture-token", async (_input, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (query.includes("query WorkPoolProject(")) {
      const stage = {
        id: "stage-field",
        options: Object.values(config.stages).map((name) => ({ id: name, name })),
      };
      return Response.json({
        data: {
          organization: {
            projectV2: {
              ...project,
              stage,
              owner: { id: "owner-field", dataType: "TEXT" },
            },
          },
        },
      });
    }
    if (query.includes("query WorkPoolItem(")) {
      const item = cases.find((entry) => entry.key === variables.id);
      return Response.json({ data: { node: item ? itemNode(item) : null } });
    }
    if (query.includes("query WorkPoolReference(")) {
      const repo = `${variables.owner}/${variables.name}`;
      const type = query.includes("target: pullRequest") ? "pull" : "issue";
      boardQueries.push(`${repo}:${type}:${variables.number}`);
      const target = board.find(
        (entry) => entry.repo === repo && entry.type === type && entry.number === variables.number,
      );
      return Response.json({
        data: { repository: { nameWithOwner: repo, target: target ?? null } },
      });
    }
    throw new Error("Unexpected board query in owner message replay");
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === "https://exp.host" && url.pathname === "/--/api/v2/push/send") {
      const { title, body, tag } = JSON.parse(String(init?.body)) as {
        title: string;
        body: string;
        tag: string;
      };
      pushes.push({ title, body, threadId: tag });
      return Response.json({ data: { status: "ok", id: "fixture-ticket" } });
    }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error("External fetch blocked in owner message replay");
    return originalFetch(input, init);
  };
  const runtime = endpoint
    ? new PiAgentRuntime({
        modelFetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== endpoint.origin)
            throw new Error("Model is outside the isolated replay endpoint");
          if (url.pathname === endpoint.pathname && typeof init?.body === "string") {
            const payload = JSON.parse(init.body);
            const request: (typeof modelRequests)[number] = {
              model: payload.model,
              promptHash: createHash("sha256")
                .update(JSON.stringify(payload.messages))
                .digest("hex"),
            };
            modelRequests.push(request);
            const response = await dispatcherFetch(input, {
              ...init,
              body: JSON.stringify({ ...payload, temperature: 0, seed: 7813 }),
            });
            request.status = response.status;
            return response;
          }
          return dispatcherFetch(input, init);
        },
      })
    : new (class extends ScriptedAgentRuntime {
        override async *run(request: AgentRunRequest, context?: Partial<AdapterContext>) {
          const sample = cases.find((item) => request.prompt.includes(`owner-message/${item.key}`));
          if (!sample) {
            yield* super.run(request, context);
            return;
          }
          const observed = observations.get(sample.key) ?? { runId: request.runId };
          observations.set(sample.key, observed);
          observed.promptHash = createHash("sha256")
            .update(request.instructions ?? "")
            .digest("hex");
          observed.boardTools = request.tools
            .map(({ name }) => name)
            .filter((name) => name.startsWith("work_pool_"));
          const copy = { text: sample.text, options: sample.options ?? [] };
          const script: ScriptedTurn[] = [];
          if (sample.key === "H") {
            script.push({
              toolCalls: [
                {
                  name: "message_bot",
                  args: { confirm_name: "Reviewer", message: sample.text, intent: "fyi" },
                },
              ],
            });
          }
          if (sample.surface === "notification") {
            script.push(
              {
                toolCalls: [
                  {
                    name: "notify_owner",
                    args: { kind: sample.key === "D" ? "stuck" : "ready", text: copy.text },
                  },
                ],
              },
              { assistant: peerCases.has(sample.key) ? "NO_RESPONSE" : copy.text, complete: true },
            );
          } else if (sample.surface === "question") {
            script.push({
              ask: {
                text: copy.text,
                actions: copy.options.map((label, i) => ({
                  id: `choice-${i + 1}`,
                  label,
                })),
              },
            });
          } else {
            script.push({ assistant: copy.text, complete: true });
          }
          yield* super.run({ ...request, script }, context);
        }
      })();
  const testers = new Map<string, { botId: string; threadId: string }>();
  let reviewerThreadId: string;
  let dispatcherId: string;
  let fixtureUserId: string | undefined;
  return {
    overrides: { runtime, workPoolProvider: provider },
    async route(request: Request, handles: { prisma: PrismaClient; jobs: JobPublisher }) {
      const route = new URL(request.url).pathname;
      if (!route.startsWith("/__e2e/owner-message/")) return;
      return runAsSystem("seed or inspect the isolated owner message fixture", async () => {
        const db = handles.prisma;
        const user = await db.user.findUniqueOrThrow({ where: { email: fixtureEmail } });
        if (route.endsWith("/setup") && request.method === "POST") {
          const member = await db.member.findFirstOrThrow({ where: { userId: user.id } });
          const identity = { spaceId, userId: user.id };
          const { organizationId } = member;
          await db.space.create({
            data: { id: spaceId, organizationId, name: "Fixture work pool" },
          });
          await db.spaceMember.create({
            data: {
              ...identity,
              id: randomUUID(),
              organizationId,
              role: "owner",
              createdAt: new Date(),
            },
          });
          const computer = await db.computer.create({
            data: {
              ...identity,
              scopeKey: "owner-message-computer",
              homeKey: "owner-message-home",
              kind: "fake",
            },
          });
          const createBot = (name: string, role: "review" | "testing") =>
            db.bot.create({
              data: {
                ...identity,
                name,
                role,
                color: "slate",
                notifyOnFinish: true,
                computerId: computer.id,
                thread: { create: identity },
              },
              include: { thread: true },
            });
          for (const sample of cases) {
            const tester = await createBot("Testing", "testing");
            testers.set(sample.key, { botId: tester.id, threadId: tester.thread!.id });
          }
          dispatcherId = (await createBot("Dispatcher", "review")).id;
          reviewerThreadId = (await createBot("Reviewer", "review")).thread!.id;
          const ordinaryBotId = (await createBot("Ordinary", "testing")).id;
          await savePushToken(process.env.DATA_DIR!, user.id, "ExponentPushToken[fixture-only]");
          fixtureUserId = user.id;
          pushes.length = 0;
          return Response.json({ spaceId, testers: Object.fromEntries(testers), ordinaryBotId });
        }
        if (route.endsWith("/evidence")) {
          const delivered = await db.message.findMany({ where: { threadId: reviewerThreadId } });
          const peer = delivered
            .flatMap((message) => message.blocks as MessageBlock[])
            .flatMap((block) => (block.kind === "bot_message_received" ? [block.text] : []));
          const events = await db.event.findMany({
            where: { spaceId, type: { startsWith: "agent.tool." } },
            select: { type: true, payload: true, toolResult: true },
          });
          const runs = await db.run.findMany({
            where: { id: { in: [...observations.values()].map(({ runId }) => runId) } },
            select: {
              id: true,
              status: true,
              trigger: true,
              origin: true,
              modelId: true,
              modelProvider: true,
              error: true,
            },
          });
          return Response.json({
            observations: Object.fromEntries(observations),
            testers: Object.fromEntries(testers),
            pushes,
            peer,
            events,
            boardQueries,
            modelRequests,
            runs,
            fixtureHash: createHash("sha256").update(raw).digest("hex"),
          });
        }
        const key = route.split("/").at(-1);
        const sample = cases.find((entry) => entry.key === key);
        if (!sample || request.method !== "POST") return new Response(null, { status: 404 });
        const { botId } = testers.get(sample.key)!;
        const peer = peerCases.has(sample.key);
        const bot = await db.bot.findUniqueOrThrow({
          where: { id: peer ? dispatcherId : botId },
          include: { thread: true },
        });
        const identity = { spaceId, userId: user.id, botId: bot.id, threadId: bot.thread!.id };
        const item = itemNode(sample);
        const workerId = "fixture-dispatch";
        const run = await db.$transaction(async (tx) => {
          const task = await tx.task.create({
            data: {
              ...identity,
              status: "queued",
              prompt: casePrompt(sample),
            },
          });
          const created = await tx.run.create({
            data: {
              ...identity,
              taskId: task.id,
              status: peer ? "running" : "queued",
              ...(peer
                ? {
                    leaseOwner: workerId,
                    leaseFence: 1,
                    leaseExpiresAt: new Date(Date.now() + 60_000),
                  }
                : {}),
              trigger: "work_pool",
              origin: "work_pool",
              workPoolItemUrl: item.content.url,
              workPoolScope: sample.key,
            },
          });
          await tx.workPoolDispatch.create({
            data: {
              poolId: "fixture/7",
              itemId: item.id,
              revision: "fixture-v1",
              stage: item.stage.name,
              stageVersion: item.stage.updatedAt,
              botId: bot.id,
              botName: bot.name,
              spaceId,
              userId: user.id,
              runId: created.id,
            },
          });
          return created;
        });
        if (peer) {
          const events = { notify: async () => {} };
          const workPool = createWorkPoolTools({ prisma: db, config, provider, events });
          const sent = await messageBot(
            { prisma: db, jobs: handles.jobs, events, workPool },
            run,
            { id: bot.id, name: bot.name },
            { bot_id: botId, intent: "request", message: casePrompt(sample) },
            { workPoolSource: { workerId, fence: 1 } },
          );
          if (!sent.ok) throw new Error(sent.error);
          const inbound = await db.run.findFirstOrThrow({
            where: { parentRunId: run.id, botId, trigger: "bot_message" },
          });
          if (observations.get(sample.key)?.runId !== inbound.id) {
            observations.set(sample.key, { runId: inbound.id });
          }
          await db.run.update({
            where: { id: run.id },
            data: { status: "completed", completedAt: new Date() },
          });
          return Response.json({ runId: inbound.id });
        }
        observations.set(sample.key, { runId: run.id });
        await handles.jobs.enqueue(runContinueJob(run.id));
        return Response.json({ runId: run.id });
      });
    },
    async stop() {
      globalThis.fetch = originalFetch;
      if (fixtureUserId) await deletePushToken(process.env.DATA_DIR!, fixtureUserId);
    },
  };
}
