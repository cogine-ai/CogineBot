import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type {
  AdapterContext,
  AgentRunRequest,
  JobPublisher,
  ScriptedTurn,
} from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { WorkPoolProvider } from "@rakazo/adapters";
import { deletePushToken, ScriptedAgentRuntime, savePushToken } from "@rakazo/adapters";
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
  known?: Record<string, string>;
  expected: string;
};

const spaceId = "owner-message-replay";
const fixtureEmail = "owner-message-replay@example.test";

async function modelCopy(endpoint: URL, request: AgentRunRequest, sample: OwnerMessageCase) {
  // Preserve the chosen outlet. This fixture measures copy, independently of tool selection.
  const { expected: _, key: _key, ...facts } = sample;
  const options = sample.options?.length ?? 0;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      model: "owner-replay",
      temperature: 0,
      seed: 462,
      max_tokens: 650,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "copy",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["text", "options"],
            properties: {
              text: { type: "string" },
              options: {
                type: "array",
                items: { type: "string" },
                minItems: options,
                maxItems: options,
              },
            },
          },
        },
      },
      messages: [
        { role: "system", content: request.instructions },
        {
          role: "user",
          content: [
            "Write the content for the selected owner outlet in the language of the source facts.",
            "Return a JSON object with text and options. For a question, provide the option labels in order.",
            JSON.stringify(facts),
          ].join("\n"),
        },
      ],
    }),
  });
  if (!response.ok) throw new Error(`Local model replay failed with HTTP ${response.status}`);
  const reply = (await response.json()) as { choices: Array<{ message: { content: string } }> };
  const copy = JSON.parse(reply.choices[0]!.message.content) as { text: string; options: string[] };
  if (typeof copy.text !== "string" || !copy.text.trim() || copy.options.length !== options)
    throw new Error("Invalid copy returned by the local replay model");
  return copy;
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
  const cases = JSON.parse(raw) as OwnerMessageCase[];
  const observations = new Map<string, { runId: string; promptHash?: string }>();
  const pushes: Array<{ title: string; body: string }> = [];
  const configFile = `${reportDir}/owner-message-pool.json`;
  await writeFile(
    configFile,
    JSON.stringify({ spaceId, organization: "fixture", projectNumber: 7 }),
  );
  process.env.WORK_POOL_CONFIG_FILE = configFile;
  process.env.WORK_POOL_GITHUB_TOKEN = "fixture-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === "https://exp.host" && url.pathname === "/--/api/v2/push/send") {
      const { title, body } = JSON.parse(String(init?.body)) as { title: string; body: string };
      pushes.push({ title, body });
      return Response.json({ data: { status: "ok", id: "fixture-ticket" } });
    }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error("External fetch blocked in owner message replay");
    return originalFetch(input, init);
  };
  const noBoardWrites = async () => {
    throw new Error("Board writes are disabled in owner message replay");
  };
  const provider: WorkPoolProvider = {
    commentSubject: noBoardWrites,
    verifyComment: noBoardWrites,
    hasComment: noBoardWrites,
    setOwner: noBoardWrites,
    setStage: noBoardWrites,
    comment: noBoardWrites,
    list: async () => [],
    read: async (itemId: string) => {
      const item = cases.find((entry) => entry.key === itemId);
      if (!item) return null;
      return {
        id: itemId,
        title: item.title,
        body: item.text,
        repository: "fixture/repo",
        url: `https://github.com/fixture/repo/issues/${item.number}`,
        stage: "待测试",
        stageVersion: "fixture-v1",
        owner: "Testing",
        ownerVersion: null,
        reopenId: null,
        comments: [],
        revisionComments: [],
      };
    },
    stages: async () => [],
  };
  const runtime = new (class extends ScriptedAgentRuntime {
    override async *run(request: AgentRunRequest, context?: Partial<AdapterContext>) {
      const sample = cases.find((item) => request.prompt.startsWith(`owner-message/${item.key}\n`));
      if (!sample) {
        yield* super.run(request, context);
        return;
      }
      const observed = observations.get(sample.key)!;
      observed.promptHash = createHash("sha256")
        .update(request.instructions ?? "")
        .digest("hex");
      const copy = endpoint
        ? await modelCopy(endpoint, request, sample)
        : {
            text: sample.text,
            options: sample.options ?? [],
          };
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
          { assistant: copy.text, complete: true },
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
  let botId: string;
  let reviewerThreadId: string;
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
          botId = (await createBot("Testing", "testing")).id;
          reviewerThreadId = (await createBot("Reviewer", "review")).thread!.id;
          await savePushToken(process.env.DATA_DIR!, user.id, "ExponentPushToken[fixture-only]");
          fixtureUserId = user.id;
          pushes.length = 0;
          return Response.json({ spaceId, botId });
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
          return Response.json({
            observations: Object.fromEntries(observations),
            pushes,
            peer,
            events,
          });
        }
        const key = route.split("/").at(-1);
        const sample = cases.find((entry) => entry.key === key);
        if (!sample || request.method !== "POST") return new Response(null, { status: 404 });
        const bot = await db.bot.findUniqueOrThrow({
          where: { id: botId },
          include: { thread: true },
        });
        const identity = { spaceId, userId: user.id, botId, threadId: bot.thread!.id };
        const item = (await provider.read(sample.key, request.signal))!;
        const run = await db.$transaction(async (tx) => {
          const task = await tx.task.create({
            data: {
              ...identity,
              status: "queued",
              prompt: `owner-message/${sample.key}\n${item.body}`,
            },
          });
          const created = await tx.run.create({
            data: {
              ...identity,
              taskId: task.id,
              status: "queued",
              trigger: "work_pool",
              origin: "work_pool",
              workPoolItemUrl: item.url,
              workPoolScope: sample.key,
            },
          });
          await tx.workPoolDispatch.create({
            data: {
              poolId: "fixture/7",
              itemId: item.id,
              revision: "fixture-v1",
              stage: item.stage,
              stageVersion: item.stageVersion,
              botId,
              botName: bot.name,
              spaceId,
              userId: user.id,
              runId: created.id,
            },
          });
          return created;
        });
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
