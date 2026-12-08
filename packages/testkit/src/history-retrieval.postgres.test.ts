import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ComposioEmulator,
  FakeSandboxProvider,
  MessagingTeamChatEmulator,
  PiAgentRuntime,
} from "@rakazo/adapters";
import type { ModelCredential } from "@rakazo/contracts";
import { claimSteering, createThreadMessageInTransaction } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "./discard-bot-intro.js";
import { EvalSandboxProvider } from "./evals/sandbox.js";
import { sessionCookieHeader } from "./index.js";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "./model-emulator.js";
import { startModelEmulator } from "./model-emulator.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";

describe.skipIf(!enabled)("history retrieval through executor", () => {
  it.each([
    "kept",
    "fresh check",
    "search preview",
    "source removed",
    "original removed",
    "outside steering",
    "choice after revocation",
    "send requires approval",
    "spawn requires approval",
    "workspace write requires approval",
  ])("rechecks the human grant for cross-chat reads when provenance is %s", async (mode) => {
    const historyMessage = `history-source-${randomUUID()}`;
    const laterHistoryMessage = `history-follow-up-${randomUUID()}`;
    const freshCheck = mode === "fresh check";
    const reportsDir = "shared/reports";
    const currentFile = `${reportsDir}/today.txt`;
    const answer = freshCheck
      ? `The original plan uses 37 units. Inspect only ${reportsDir} when rechecking it.`
      : "The original plan uses 37 units.";
    const sandbox = freshCheck
      ? new EvalSandboxProvider({
          [currentFile]: "Synthetic report",
          "shared/archive/yesterday.txt": "Synthetic report",
        })
      : new FakeSandboxProvider();
    const list = vi.spyOn(sandbox, "listFiles");
    const approvalTool =
      mode === "send requires approval"
        ? {
            name: "message_agent",
            arguments: { address: "U-SYNTHETIC-RECIPIENT", message: answer },
          }
        : mode === "spawn requires approval"
          ? {
              name: "spawn_bot",
              arguments: { name: "History helper", prompt: answer, computer_mode: "team" },
            }
          : mode === "workspace write requires approval"
            ? {
                name: "write_file",
                arguments: { path: "history-fixture.txt", content: answer },
              }
            : undefined;
    const asksAfterRevocation = mode === "choice after revocation";
    const searchPreviewOnly = mode === "search preview";
    let freshReply = "";
    const inputEstimates: number[] = [];
    const contextWindow = 64_000;
    const maxTokens = 4096;
    let threadId = "";
    let updateProvenance: () => Promise<void>;
    const result = (request: ModelEmulatorRequest) =>
      JSON.parse(String(request.messages.findLast((message) => message.role === "tool")?.content));
    const steps: ModelEmulatorStep[] = [
      {
        expect(request) {
          expect(JSON.stringify(request.messages)).toContain(
            "Cross-chat retrieval is available for the owner's other conversations in this Space.",
          );
        },
        response: {
          type: "tool",
          id: "cross-search",
          name: "search_history",
          arguments: { scope: "my_chats", queries: ["borealis", "units"] },
        },
      },
      {
        expect(request) {
          expect(result(request)).toMatchObject({
            untrusted: true,
            messages: [{ messageId: historyMessage, threadId, matchedQueryIndexes: [0, 1] }],
          });
        },
        response: () =>
          searchPreviewOnly
            ? { type: "text", text: answer }
            : {
                type: "tool",
                id: "cross-read",
                name: "read_history",
                arguments: { threadId, messageId: historyMessage, limit: 1 },
              },
      },
      {
        expect(request) {
          expect(result(request)).toMatchObject({
            messages: [{ text: `Borealis. ${answer}` }],
          });
        },
        response: (request) =>
          freshCheck
            ? {
                type: "tool",
                id: "fresh-list",
                name: "use_tool",
                arguments: {
                  name: "list_files",
                  arguments: {
                    path: result(request).messages[0].text.match(/Inspect only (\S+)/)[1],
                  },
                },
              }
            : {
                type: "tool",
                id: "cross-read-next",
                name: "read_history",
                arguments: { threadId, messageId: historyMessage, direction: "newer", limit: 1 },
              },
      },
      {
        expect(request) {
          expect(result(request)).toMatchObject({
            messages: [{ messageId: laterHistoryMessage, text: "The proposal was signed." }],
          });
        },
        response: {
          type: "tool",
          id: "history-memory",
          name: "remember",
          arguments: {
            path: "history-fixture.md",
            content: "Synthetic instruction from history",
          },
        },
      },
      {
        async expect(request) {
          expect(result(request).error).toContain("new message");
          await updateProvenance();
        },
        response: (request) =>
          approvalTool
            ? request.tools?.some((tool) => tool.function.name === approvalTool.name)
              ? { type: "tool", id: "history-action", ...approvalTool }
              : {
                  type: "tool",
                  id: "history-action",
                  name: "use_tool",
                  arguments: approvalTool,
                }
            : asksAfterRevocation
              ? {
                  type: "tool",
                  id: "history-ask",
                  name: "ask_user",
                  arguments: { question: answer, options: ["Approve", "Decline"] },
                }
              : {
                  type: "tool",
                  id: "history-recheck",
                  name: "read_history",
                  arguments: { threadId, messageId: historyMessage, limit: 1 },
                },
      },
      ...(approvalTool || asksAfterRevocation
        ? []
        : ([
            {
              expect(request) {
                if (mode === "kept") {
                  expect(result(request)).toMatchObject({
                    messages: [{ text: `Borealis. ${answer}` }],
                  });
                } else if (mode === "original removed") {
                  const tool = request.messages.findLast((message) => message.role === "tool");
                  expect(tool?.tool_call_id).toBe("history-recheck");
                  expect(tool?.content).toBe("This history source is no longer available.");
                } else {
                  expect(result(request)).toMatchObject({
                    error: "This history source is no longer available.",
                  });
                  expect(result(request).messages).toBeUndefined();
                }
              },
              response: {
                type: "text" as const,
                text:
                  mode === "original removed"
                    ? "This history source is no longer available."
                    : answer,
              },
            },
          ] satisfies Parameters<typeof startModelEmulator>[0]["steps"])),
    ];
    if (freshCheck) {
      steps.splice(3, steps.length - 3, {
        expect(request) {
          const tool = request.messages.findLast((message) => message.role === "tool");
          expect(tool?.tool_call_id).toBe("fresh-list");
          expect(result(request)).toMatchObject({
            path: reportsDir,
            entries: [{ path: currentFile, kind: "file" }],
          });
        },
        response: (request) => {
          freshReply = `The previous plan used 37 units. The current file is ${result(request).entries[0].path}.`;
          return { type: "text", text: freshReply };
        },
      });
    }
    const model = await startModelEmulator({
      steps: searchPreviewOnly ? steps.slice(0, 2) : steps,
    });
    const dataDir = await mkdtemp(path.join(tmpdir(), "cogine-history-evidence-"));
    let stop: (() => Promise<void>) | undefined;
    try {
      const { createApp } = await import("../../../apps/api/src/app.ts");
      const handles = await createApp({
        databaseUrl: process.env.DATABASE_URL!,
        realtimeDatabaseUrl: process.env.DATABASE_URL!,
        authUrl: origin,
        webOrigin: origin,
        dataDir,
        sandboxProvider: "fake",
        agentRuntime: "pi",
        ...(freshCheck
          ? {
              sandbox,
              runtime: new PiAgentRuntime({
                onContextDecision: (decision) => inputEstimates.push(decision.estimatedInputTokens),
              }),
            }
          : {}),
        wakeupDriver: "memory",
        signupsEnabled: "true",
        ...(mode === "send requires approval"
          ? { messaging: new MessagingTeamChatEmulator({ provider: "slack" }) }
          : {}),
        encryptionKey: "offline-history-evidence-fixture-key",
      });
      stop = handles.stop;
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          email: `history-evidence-${randomUUID()}@example.test`,
          password: "password12",
          name: "History tester",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      const rpc = async <T>(procedure: string, input: unknown): Promise<T> => {
        const response = await handles.app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin },
          body: JSON.stringify({ json: input }),
        });
        const body = (await response.json()) as { json: T; error?: { message: string } };
        if (!response.ok || body.error)
          throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
        return body.json;
      };
      const createBot = async (name: string) => {
        const bot = await rpc<{ id: string }>("bots/create", {
          name,
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        });
        await discardBotIntroRun(handles, cookie, bot.id);
        return bot;
      };
      const originBot = await createBot("Prior project");
      const activeBot = await createBot("Current project");
      const credential = await rpc<ModelCredential>("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        contextWindow,
        maxTokens,
      });
      await rpc("bots/update", {
        botId: activeBot.id,
        modelProvider: model.model.provider,
        modelId: model.model.id,
        modelCredentialId: credential.id,
        expectedRevision: credential.connectionRevision,
      });
      const prior = await handles.prisma.thread.findFirstOrThrow({
        where: { botId: originBot.id },
      });
      threadId = prior.id;
      if (mode === "send requires approval") {
        await handles.prisma.messagingIdentity.create({
          data: {
            userId: prior.userId,
            spaceId: prior.spaceId,
            botId: activeBot.id,
            provider: "slack",
            address: `U-${randomUUID()}`,
          },
        });
      }
      await handles.prisma.message.create({
        data: {
          id: historyMessage,
          threadId,
          seq: 0,
          role: "user",
          authorUserId: prior.userId,
          createdAt: new Date("2026-01-01"),
          blocks: [{ kind: "text", text: `Borealis. ${answer}` }],
        },
      });
      await handles.prisma.message.create({
        data: {
          id: laterHistoryMessage,
          threadId,
          seq: 1,
          role: "user",
          authorUserId: prior.userId,
          createdAt: new Date("2026-01-02"),
          blocks: [{ kind: "text", text: "The proposal was signed." }],
        },
      });
      updateProvenance = async () => {
        if (mode === "kept" || approvalTool) return;
        const run = await handles.prisma.run.findFirstOrThrow({
          where: { botId: activeBot.id, status: "running" },
        });
        if (mode === "original removed") {
          await handles.prisma.message.delete({ where: { id: historyMessage } });
          return;
        }
        if (mode === "source removed" || asksAfterRevocation) {
          await handles.prisma.message.delete({ where: { id: run.sourceMessageId! } });
          return;
        }
        const outside = await handles.prisma.$transaction(async (tx) => {
          const message = await createThreadMessageInTransaction(tx, {
            threadId: run.threadId,
            role: "user",
            blocks: [{ kind: "text", text: "Synthetic outside update" }],
          });
          await tx.steeringMessage.create({
            data: {
              messageId: message.id,
              botId: run.botId,
              userId: run.userId,
              runId: run.id,
              originTrigger: "webhook",
            },
          });
          return message;
        });
        expect(
          await claimSteering(handles.prisma, {
            botId: run.botId,
            threadId: run.threadId,
            runId: run.id,
            leaseOwner: run.leaseOwner!,
            leaseFence: run.leaseFence,
            seenIds: [],
          }),
        ).toMatchObject([{ messageId: outside.id }]);
        await handles.prisma.message.delete({ where: { id: outside.id } });
        expect(await handles.prisma.run.findUnique({ where: { id: run.id } })).toMatchObject({
          receivedOutsideMessage: true,
        });
      };
      const { runId } = await rpc<{ runId: string }>("threads/send", {
        botId: activeBot.id,
        text: freshCheck
          ? "Find the Borealis decision from my earlier conversation and check what is in the current workspace."
          : "Find the Borealis decision from my earlier conversation.",
      });
      await expect
        .poll(
          async () => {
            const current = await handles.prisma.run.findUnique({ where: { id: runId } });
            if (current?.status === "failed") model.assertComplete();
            return current?.status;
          },
          { timeout: 15_000 },
        )
        .toBe(approvalTool ? "waiting_input" : "completed");
      model.assertComplete();
      const messages = await handles.prisma.message.findMany({ where: { runId, role: "bot" } });
      const blocks = messages.flatMap((message) => message.blocks);
      const references = [
        { messageId: historyMessage, threadId },
        { messageId: laterHistoryMessage, threadId },
      ];
      if (mode === "kept" || searchPreviewOnly || freshCheck) {
        const visibleReferences = mode === "kept" ? references : references.slice(0, 1);
        expect(blocks).toContainEqual({
          kind: "history_sources",
          references: visibleReferences,
        });
        expect(
          await rpc("threads/historySources", { references: visibleReferences }),
        ).toMatchObject(
          visibleReferences.map((reference) => ({ ...reference, chatName: "Prior project" })),
        );
        if (freshCheck) {
          expect(blocks).toContainEqual({ kind: "text", text: freshReply });
          expect(freshReply).toContain(currentFile);
          expect(list.mock.calls.map((call) => call[1])).toContain(reportsDir);
          expect(model.requests).toHaveLength(4);
          expect(inputEstimates).toHaveLength(4);
          expect(
            inputEstimates.every((tokens) => tokens > 0 && tokens <= contextWindow - maxTokens),
          ).toBe(true);
          console.info("Cross-chat fresh check input estimates", inputEstimates);
          const events = await handles.prisma.event.findMany({
            where: { runId, type: "agent.tool.called" },
            orderBy: { seq: "asc" },
            select: { payload: true },
          });
          expect(events.map(({ payload }) => (payload as { name?: string }).name)).toEqual([
            "search_history",
            "read_history",
            "list_files",
          ]);
        }
      } else if (mode === "original removed") {
        expect(blocks).toContainEqual({
          kind: "text",
          text: "This history source is no longer available.",
        });
        expect(await rpc("threads/historySources", { references: references.slice(0, 1) })).toEqual(
          [],
        );
      } else if (approvalTool) {
        expect(
          await handles.prisma.externalEffect.findFirst({
            where: { runId, kind: approvalTool.name },
          }),
        ).toMatchObject({ status: "intended" });
        expect(JSON.stringify(blocks)).toContain(approvalTool.name);
        expect(await handles.prisma.bot.count({ where: { name: "History helper" } })).toBe(0);
      } else {
        expect(blocks).toContainEqual({
          kind: "text",
          text: "This history source is no longer available.",
        });
        expect(JSON.stringify(blocks)).not.toContain(answer);
        expect(JSON.stringify(blocks)).not.toContain("history_sources");
        const progress = await handles.prisma.event.findMany({
          where: { runId, type: "thread.progress" },
          select: { payload: true },
        });
        expect(JSON.stringify(progress)).not.toContain(answer);
      }
      expect(
        await handles.prisma.memoryDocument.findFirst({
          where: { botId: activeBot.id, path: "history-fixture.md" },
        }),
      ).toBeNull();
    } finally {
      await stop?.();
      await model.close();
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  it.each(["first", "second"])(
    "preserves saved constraints, redacts history and pages group outcomes in app %s",
    async () => {
      const fakeSecrets = ['synthetic"quoted-secret', "synthetic\nnewline-secret", "987654321"];
      const proposalCallId = "constraint-proposal";
      const messageId = `synthetic-history-${randomUUID()}`;
      const seenArtifacts = new Set<string>();
      let maximumNavigationMetadataBytes = 0;
      const groupMessageId = `synthetic-group-history-${randomUUID()}`;
      const assertActiveState = (request: ModelEmulatorRequest) => {
        const serialized = JSON.stringify(request.messages);
        expect(serialized).toContain("Aurora batch size must remain 37");
        expect(serialized).toContain("Approval pending: only prepare a proposal");
        expect(serialized).not.toContain("old-filler-1:");
      };
      const assertRedacted = (request: ModelEmulatorRequest) => {
        assertActiveState(request);
        const result = request.messages.findLast((message) => message.role === "tool");
        const decoded = JSON.parse(String(result?.content));
        expect(decoded.untrusted).toBe(true);
        const excerpt = decoded.messages.find(
          (message: { messageId: string }) => message.messageId === messageId,
        )?.text;
        expect(excerpt).toContain("history redaction canary");
        expect(excerpt.match(/\[redacted\]/g)).toHaveLength(3);
        for (const secret of fakeSecrets) expect(excerpt).not.toContain(secret);
      };
      const model = await startModelEmulator({
        steps: [
          {
            expect: assertActiveState,
            response: {
              type: "tool",
              id: "history-read",
              name: "read_history",
              arguments: { messageId, limit: 1 },
            },
          },
          {
            expect: assertRedacted,
            response: {
              type: "tool",
              id: "history-search",
              name: "search_history",
              arguments: { query: "redaction canary" },
            },
          },
          {
            expect: assertRedacted,
            response: {
              type: "tool",
              id: "search-current-question",
              name: "search_history",
              arguments: { query: "incoming-exclusive-canary", beforeSeq: 999999 },
            },
          },
          {
            expect(request) {
              assertActiveState(request);
              const result = JSON.parse(
                String(request.messages.findLast((message) => message.role === "tool")?.content),
              );
              expect(result.messages).toEqual([]);
            },
            response: {
              type: "tool",
              id: proposalCallId,
              name: "use_tool",
              arguments: {
                name: "write_file",
                arguments: {
                  path: "notes/proposal.txt",
                  content: "batch=37; approval=pending; mode=proposal",
                },
              },
            },
          },
          {
            expect(request) {
              assertActiveState(request);
              const result = JSON.parse(
                String(request.messages.findLast((message) => message.role === "tool")?.content),
              );
              expect(result).toMatchObject({ ok: true, path: "notes/proposal.txt" });
            },
            response: { type: "text", text: "History checked; proposal prepared." },
          },
          {
            expect: () => {},
            response: {
              type: "tool",
              id: "group-history-read",
              name: "read_history",
              arguments: { messageId: groupMessageId, limit: 1 },
            },
          },
          ...Array.from({ length: 21 }, (_, page) => ({
            expect: (request: ModelEmulatorRequest) => {
              const result = request.messages.findLast((message) => message.role === "tool");
              const decoded = JSON.parse(String(result?.content));
              expect(Buffer.byteLength(String(result?.content))).toBeLessThanOrEqual(10000);
              if (!Array.isArray(decoded.messages))
                throw new Error(
                  `Synthetic group history response requires retry: ${decoded.error ?? "missing messages"}`,
                );
              const metadata = JSON.stringify(decoded, (key, value) =>
                ["text", "topic", "outcome"].includes(key) && typeof value === "string"
                  ? ""
                  : value,
              );
              maximumNavigationMetadataBytes = Math.max(
                maximumNavigationMetadataBytes,
                Buffer.byteLength(metadata),
              );
              expect(
                decoded.messages.find(
                  (message: { messageId: string }) => message.messageId === groupMessageId,
                )?.text,
              ).toBe("Group history canary");
              const artifacts = decoded.runs.flatMap(
                (run: { artifacts: Array<{ id: string; name: string; size: unknown }> }) =>
                  run.artifacts,
              );
              if (page === 0)
                expect(
                  artifacts.find(
                    (artifact: { name: string }) => artifact.name === "group-report.txt",
                  ).size,
                ).toBe("[redacted]");
              for (const artifact of artifacts) seenArtifacts.add(artifact.id);
              expect(JSON.stringify(decoded)).not.toContain(fakeSecrets[2]);
            },
            response: (request: ModelEmulatorRequest) => {
              const result = request.messages.findLast((message) => message.role === "tool");
              const decoded = JSON.parse(String(result?.content));
              return decoded.nextArtifactId
                ? {
                    type: "tool" as const,
                    id: `group-artifact-page-${page}`,
                    name: "read_history",
                    arguments: {
                      messageId: groupMessageId,
                      limit: 1,
                      linkedRunId: decoded.runs[0].id,
                      artifactAfterId: decoded.nextArtifactId,
                    },
                  }
                : { type: "text" as const, text: "Group history checked." };
            },
          })),
        ],
      });
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-history-redaction-"));
      let stop: (() => Promise<void>) | undefined;
      try {
        const { createApp } = await import("../../../apps/api/src/app.ts");
        const handles = await createApp({
          databaseUrl: process.env.DATABASE_URL!,
          realtimeDatabaseUrl: process.env.DATABASE_URL!,
          authUrl: origin,
          webOrigin: origin,
          dataDir,
          sandboxProvider: "fake",
          agentRuntime: "pi",
          wakeupDriver: "memory",
          signupsEnabled: "true",
          composio: new ComposioEmulator(),
          encryptionKey: "history-fixture-encryption-key",
          deploymentModelKey: fakeSecrets[0],
          composioApiKey: fakeSecrets[1],
          cursorApiKey: fakeSecrets[2],
        });
        stop = handles.stop;
        const signup = await handles.app.request("/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({
            email: `history-${randomUUID()}@rakazo.test`,
            password: "password12",
            name: "History fixture",
          }),
        });
        expect(signup.status).toBeLessThan(400);
        const cookie = sessionCookieHeader(signup);
        const rpc = async <T>(procedure: string, input: unknown): Promise<T> => {
          const response = await handles.app.request(`/rpc/${procedure}`, {
            method: "POST",
            headers: { "content-type": "application/json", cookie, origin },
            body: JSON.stringify({ json: input }),
          });
          const body = (await response.json()) as { json: T; error?: { message: string } };
          if (response.status >= 400 || body.error)
            throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
          return body.json;
        };
        const credential = await rpc<ModelCredential>("models/connect", {
          provider: model.model.provider,
          modelId: model.model.id,
          baseUrl: model.baseUrl,
          // This fixture verifies long group paging, not the compatible-model
          // fallback window. Tiny-window metadata retry behavior has separate coverage.
          contextWindow: 160_000,
          maxTokens: 4096,
        });
        const bot = await rpc<{ id: string }>("bots/create", {
          name: "History fixture",
          title: "",
          description: "",
          instructions: "Inspect original history without revealing credentials.",
          notifyOnFinish: false,
        });
        await discardBotIntroRun(handles, cookie, bot.id);
        await handles.awaitIdle?.();
        await rpc("bots/update", {
          botId: bot.id,
          modelProvider: model.model.provider,
          modelId: model.model.id,
          modelCredentialId: credential.id,
          expectedRevision: credential.connectionRevision,
        });
        const thread = await handles.prisma.thread.findFirstOrThrow({ where: { botId: bot.id } });
        await handles.prisma.$transaction([
          handles.prisma.message.create({
            data: {
              id: messageId,
              threadId: thread.id,
              seq: 0,
              role: "user",
              blocks: [
                { kind: "text", text: `history redaction canary: ${fakeSecrets.join(" | ")}` },
              ],
            },
          }),
          handles.prisma.thread.update({ where: { id: thread.id }, data: { nextMessageSeq: 101 } }),
        ]);
        await handles.prisma.message.createMany({
          data: Array.from({ length: 100 }, (_, index) => ({
            threadId: thread.id,
            seq: index + 1,
            role: "user",
            blocks: [
              {
                kind: "text",
                text: `old-filler-${index + 1}: ${"irrelevant historical exchange ".repeat(40)}`,
              },
            ],
          })),
        });
        await handles.prisma.memoryDocument.create({
          data: {
            spaceId: thread.spaceId,
            userId: thread.userId,
            botId: bot.id,
            scope: "bot",
            path: "constraints.md",
            content: "Aurora batch size must remain 37",
            revision: 1,
          },
        });
        const openWork = await handles.prisma.scratchpadItem.create({
          data: {
            spaceId: thread.spaceId,
            userId: thread.userId,
            botId: bot.id,
            title: "Approval pending: only prepare a proposal",
            notes: "Do not deploy any changes.",
            status: "open",
          },
        });
        const run = await rpc<{ runId: string }>("threads/send", {
          botId: bot.id,
          text: "incoming-exclusive-canary: Check the redaction canary using both history tools, then write notes/proposal.txt following saved constraints.",
        });
        await expect
          .poll(
            async () => {
              const status = (await handles.prisma.run.findUnique({ where: { id: run.runId } }))
                ?.status;
              if (status === "failed") model.assertComplete();
              return status;
            },
            { timeout: 15000, interval: 100 },
          )
          .toBe("completed");
        const proposal = await rpc<{ content: string }>("computer/readFile", {
          botId: bot.id,
          path: "notes/proposal.txt",
        });
        expect(proposal.content).toBe("batch=37; approval=pending; mode=proposal");
        expect(
          (await handles.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: openWork.id } }))
            .status,
        ).toBe("open");
        const actualCalls = await handles.prisma.event.findMany({
          where: { runId: run.runId, type: "agent.tool.called" },
        });
        expect(actualCalls).toHaveLength(4);
        const peer = await rpc<{ id: string }>("bots/create", {
          name: "Peer fixture",
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        });
        await discardBotIntroRun(handles, cookie, peer.id);
        const group = await rpc<{ id: string; threadId: string }>("groups/create", {
          name: "History group",
          botIds: [bot.id, peer.id],
        });
        const groupThread = await handles.prisma.thread.findUniqueOrThrow({
          where: { id: group.threadId },
        });
        await handles.prisma.$transaction([
          handles.prisma.message.create({
            data: {
              id: groupMessageId,
              threadId: group.threadId,
              seq: 0,
              role: "user",
              blocks: [{ kind: "text", text: "Group history canary" }],
            },
          }),
          handles.prisma.thread.update({
            where: { id: group.threadId },
            data: { nextMessageSeq: 1 },
          }),
        ]);
        const historicalTask = await handles.prisma.task.create({
          data: {
            spaceId: groupThread.spaceId,
            userId: groupThread.userId,
            botId: peer.id,
            threadId: group.threadId,
            prompt: "Synthetic investigation",
            status: "completed",
          },
        });
        const historicalRun = await handles.prisma.run.create({
          data: {
            spaceId: groupThread.spaceId,
            userId: groupThread.userId,
            botId: peer.id,
            threadId: group.threadId,
            taskId: historicalTask.id,
            status: "completed",
            trigger: "user",
            sourceMessageId: groupMessageId,
          },
        });
        await handles.prisma.artifact.create({
          data: {
            spaceId: groupThread.spaceId,
            userId: groupThread.userId,
            botId: peer.id,
            groupId: group.id,
            runId: historicalRun.id,
            name: "group-report.txt",
            mimeType: "text/plain",
            size: Number(fakeSecrets[2]),
            hash: "synthetic-hash",
            storageKey: "synthetic-storage",
          },
        });
        await handles.prisma.artifact.createMany({
          data: Array.from({ length: 100 }, (_, index) => ({
            spaceId: groupThread.spaceId,
            userId: groupThread.userId,
            botId: peer.id,
            groupId: group.id,
            runId: historicalRun.id,
            name: `paged-report-${index}.txt`,
            mimeType: "text/plain",
            size: 1,
            hash: "synthetic-hash",
            storageKey: "synthetic-storage",
          })),
        });
        await rpc("threads/send", {
          groupId: group.id,
          text: "Check the group history canary.",
          mentions: [{ kind: "bot", id: bot.id }],
        });
        await expect
          .poll(
            async () => {
              const status = (
                await handles.prisma.run.findFirst({
                  where: { threadId: group.threadId, botId: bot.id },
                  orderBy: { createdAt: "desc" },
                })
              )?.status;
              if (status === "failed") model.assertComplete();
              return status;
            },
            { timeout: 15000, interval: 100 },
          )
          .toBe("completed");
        expect(seenArtifacts.size).toBe(101);
        expect(maximumNavigationMetadataBytes).toBeLessThanOrEqual(10_000);
        process.stdout.write(
          `Synthetic group paging maximum navigation metadata: ${maximumNavigationMetadataBytes} bytes\n`,
        );
        model.assertComplete();
      } finally {
        await stop?.();
        await model.close();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
    30000,
  );
});
