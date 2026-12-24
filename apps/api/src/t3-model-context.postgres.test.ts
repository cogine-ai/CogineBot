import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentRuntime } from "@rakazo/adapter-kit";
import { computerSleepJobKey, t3ThreadWatchJobKey } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import { createDb, runAsTenant } from "@rakazo/db";
import { createLogger, createTestSink, SERVICE_NAMES } from "@rakazo/logging";
import { expect, it, vi } from "vitest";
import { sessionCookieHeader } from "../../../packages/testkit/src/index.js";
import type { AppHandles } from "./app.js";
import { createApp } from "./app.js";

const itPostgres = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? it : it.skip;
const toolName = "mcp__t3__t3_thread_launch";
const catalogLine =
  "T3 launches from this Bot have no inherited model. Projects without a default require an explicit model selection. T3 models by provider instance: fixture:primary: executor-model[reasoning_effort=low/high]. The platform default thinking effort is high; choose the model and effort by how hard and risky the task is.";
const modelSelection = {
  instanceId: "fixture:primary",
  model: "executor-model",
  options: { reasoning_effort: "high" },
};

// The watch reconciler scans all Spaces. A fixture that outlives the API can
// otherwise enqueue a stale watch during a later polling test.
async function removeFixture(email: string) {
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const jobs = new adapters.GraphileJobPublisher(pool);
  try {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) return;
    const where = { userId: user.id };
    for (const binding of await prisma.t3ThreadBinding.findMany({ where, select: { id: true } }))
      await jobs.cancel(t3ThreadWatchJobKey(binding.id));
    for (const computer of await prisma.computer.findMany({ where, select: { id: true } }))
      await jobs.cancel(computerSleepJobKey(computer.id));
    await prisma.t3ThreadBinding.deleteMany({ where });
    await prisma.organization.deleteMany({
      where: { members: { some: where, every: where } },
    });
    await prisma.user.delete({ where: { id: user.id } });
  } finally {
    await jobs.close();
    await prisma.$disconnect();
    await pool.end();
  }
}

itPostgres(
  "supplies the T3 catalog to a user turn started by the API before its first launch",
  async () => {
    const email = `t3-context-${randomUUID()}@example.test`;
    const dataDir = await mkdtemp(join(tmpdir(), "api-t3-model-context-"));
    const startCatalog = vi.spyOn(adapters, "startT3ModelCatalog");
    const ready = Promise.withResolvers<void>();
    const sockets = new Set<Socket>();
    const launches: unknown[] = [];
    let acceptedLaunches = 0;
    const instructions: string[] = [];
    const server = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/mcp") {
        response.writeHead(405).end();
        return;
      }
      const buffers: Buffer[] = [];
      for await (const chunk of request) buffers.push(chunk);
      const call = JSON.parse(Buffer.concat(buffers).toString("utf8"));
      if (call.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (call.method === "initialize") {
        result = {
          protocolVersion: call.params.protocolVersion,
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        };
      } else if (call.method === "tools/list") {
        result = {
          tools: ["orchestrator_capabilities", "t3_thread_launch"].map((name) => ({
            name,
            description:
              name === "t3_thread_launch" ? "The model can be inherited when omitted." : undefined,
            inputSchema: { type: "object", properties: {} },
          })),
        };
      } else if (call.params.name === "orchestrator_capabilities") {
        result = {
          content: [],
          structuredContent: {
            providers: [
              {
                driverKind: "fixture",
                providerInstanceId: modelSelection.instanceId,
                canRunChildTask: true,
                models: [
                  {
                    id: "executor-model",
                    options: [{ id: "reasoning_effort", values: ["low", "high"] }],
                  },
                ],
              },
            ],
          },
        };
      } else {
        const args = call.params.arguments;
        launches.push(args);
        if (isDeepStrictEqual(args.modelSelection, modelSelection)) {
          acceptedLaunches += 1;
          result = { content: [], structuredContent: { threadId: "fixture-thread" } };
        } else {
          result = {
            isError: true,
            content: [
              { type: "text", text: "Pass modelSelection: the project has no default model" },
            ],
          };
        }
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
    server.on("upgrade", (request, socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("error", () => socket.destroy());
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      void ready.promise.then(() => {
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
      });
    });
    const runtime: AgentRuntime = {
      describe: () => {
        const description = new adapters.ScriptedAgentRuntime().describe();
        return { ...description, capabilities: { ...description.capabilities, scripted: false } };
      },
      abort: async () => undefined,
      async *run(request) {
        instructions.push(request.instructions);
        const tool = request.tools.find(({ name }) => name === toolName)!;
        // Use the rendered facts as the fixture runtime's only source for its selection.
        const line = request.instructions
          .split("\n")
          .find((line) => line.startsWith("T3 launches from this Bot have no inherited model."));
        const selection = line?.match(
          /T3 models by provider instance: (\S+): (\S+)\[(\w+)=([\w/]+)\]\. The platform default thinking effort is (\w+); choose the model and effort by how hard and risky the task is\./,
        );
        const [, instanceId, model, optionId, choices, defaultEffort] = selection ?? [];
        const advertisedSelection =
          instanceId &&
          model &&
          optionId &&
          defaultEffort &&
          choices?.split("/").includes(defaultEffort)
            ? { instanceId, model, options: { [optionId]: defaultEffort } }
            : undefined;
        await request.executeTool!(
          tool.name,
          {
            title: "Fixture work",
            projectId: "fixture-project",
            ...(advertisedSelection && { modelSelection: advertisedSelection }),
          },
          "fixture-launch",
          tool.route,
        );
        yield { type: "done", text: "Run complete." };
      },
    };
    let handles: AppHandles | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const t3Origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const tokenFile = join(dataDir, "events.token");
      await writeFile(tokenFile, "fixture-events-token", { mode: 0o600 });
      vi.stubEnv("T3_EVENTS_TOKEN_FILE", tokenFile);
      vi.stubEnv("T3_EVENTS_ORIGIN", t3Origin);
      vi.stubEnv("T3_DEFAULT_THINKING_EFFORT", "high");
      const webOrigin = "http://127.0.0.1:39001";
      const logs = createTestSink();
      await adapters.migrateJobQueue(process.env.DATABASE_URL!);
      handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        dataDir,
        sandboxProvider: "fake",
        wakeupDriver: "graphile",
        runtime,
        logger: createLogger({ service: SERVICE_NAMES.api, sinks: [logs] }),
        signupsEnabled: "true",
        signupAllowlist: "",
        mcpAllowPrivateEndpoint: true,
        defaultProvider: "openai",
        defaultModel: "fixture-bot-model",
        deploymentModelConfigured: true,
        deploymentModelKey: "fixture-bot-key",
        authUrl: webOrigin,
        webOrigin,
      });
      const { app, prisma } = handles;
      const signup = await app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: webOrigin },
        body: JSON.stringify({
          email,
          name: "Fixture",
          password: "offline-password-123",
        }),
      });
      expect(signup.status).toBe(200);
      const cookie = sessionCookieHeader(signup);
      const call = (procedure: string, input: unknown = {}) =>
        app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: webOrigin, cookie },
          body: JSON.stringify({ json: input }),
        });
      const me = await call("me");
      expect(me.status).toBe(200);
      const { userId, spaceId } = (await me.json()).json;
      const owner = { userId, spaceId };
      const bot = await runAsTenant(owner, async () => {
        const computer = await prisma.computer.create({
          data: { ...owner, scopeKey: spaceId, homeKey: spaceId, kind: "fake", state: "running" },
        });
        await prisma.mcpServer.create({
          data: {
            ...owner,
            slug: "t3",
            name: "T3",
            endpoint: `${t3Origin}/mcp`,
            transport: "streamable_http",
            allowedTools: ["orchestrator_capabilities", "t3_thread_launch"],
          },
        });
        await prisma.actionApprovalRule.create({
          data: {
            spaceId,
            createdByUserId: userId,
            effect: "allow",
            matchKind: "tool",
            matchValue: toolName,
          },
        });
        return prisma.bot.create({
          data: {
            ...owner,
            computerId: computer.id,
            role: "product",
            name: "Fixture",
            color: "slate",
            thread: { create: owner },
          },
        });
      });
      ready.resolve();
      const origins = new Set([t3Origin]);
      await vi.waitFor(() =>
        expect(startCatalog.mock.results[0]?.value?.modelContext(origins)).toBe(catalogLine),
      );
      const sent = await call("threads/send", { botId: bot.id, text: "Start the work." });
      expect(sent.status).toBe(200);
      const { runId } = (await sent.json()).json;
      await vi.waitFor(
        async () => {
          const run = await runAsTenant(owner, () =>
            prisma.run.findUniqueOrThrow({
              where: { id: runId },
              select: { status: true, trigger: true },
            }),
          );
          expect(
            run,
            logs.events
              .filter((event) => event.message === "run setup failed")
              .map((event) => event.error?.message)
              .join("\n"),
          ).toMatchObject({ trigger: "user", status: "completed" });
        },
        { timeout: 10_000 },
      );
      expect(instructions).toHaveLength(1);
      expect(instructions[0]!.split("\n").filter((line) => line.startsWith("T3 launches"))).toEqual(
        [catalogLine],
      );
      expect(launches).toEqual([
        { title: "Fixture work", projectId: "fixture-project", modelSelection },
      ]);
      expect(acceptedLaunches).toBe(1);
      expect(logs.events).toContainEqual(
        expect.objectContaining({
          message: "run.execution_started",
          "service.name": SERVICE_NAMES.api,
          "run.id": runId,
        }),
      );
      await handles.stop();
      expect(startCatalog.mock.results[0]?.value?.modelContext(origins)).toBeUndefined();
    } finally {
      await handles?.stop();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await removeFixture(email);
    }
  },
);
