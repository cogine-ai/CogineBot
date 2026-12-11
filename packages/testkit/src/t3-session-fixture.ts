import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AgentRunRequest, ScriptedTurn } from "@rakazo/adapter-kit";
import { parseT3SessionLink, t3SessionLink } from "@rakazo/contracts";
import {
  t3FixtureAssetPath,
  t3FixtureAttachmentId,
  t3FixtureAttachmentName,
  t3FixtureToken,
} from "./t3-attachment-fixture.js";

const host = "t3-session.example.test";
const environmentId = "00000000-0000-4000-8000-000000000001";
const title = "Check the import report";
const instruction = "Compare the imported row count with the source and summarize any differences.";

function fixtureThreadId(projectId: string): string {
  const hex = createHash("sha256").update(projectId).digest("hex");
  if (projectId.startsWith("launch-")) return `mcp:launch:${hex}`;
  return `mcp:${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function t3SessionScript(request: AgentRunRequest): ScriptedTurn[] | undefined {
  const attachmentLink = /^Post the preview from (\S+)/.exec(request.prompt)?.[1];
  const attachmentSession = attachmentLink ? parseT3SessionLink(attachmentLink) : undefined;
  if (attachmentSession) {
    return [
      {
        toolCalls: [{ name: "attach_file", args: { t3ThreadId: attachmentSession.threadId } }],
      },
      {
        toolCalls: [
          {
            name: "attach_file",
            args: {
              t3ThreadId: attachmentSession.threadId,
              t3AttachmentId: t3FixtureAttachmentId,
            },
          },
        ],
        complete: true,
      },
    ];
  }
  const sharedLink = /Show this session (\S+)/.exec(request.prompt)?.[1];
  if (sharedLink && parseT3SessionLink(sharedLink)) {
    return [{ assistant: `Here is the [T3 session](${sharedLink}).`, complete: true }];
  }
  if (!request.prompt.includes("Run the import report fixture")) return undefined;
  const projectId = request.prompt.includes("with a launch ID")
    ? `launch-${request.runId}`
    : request.runId;
  const link = t3SessionLink({ environmentId, threadId: fixtureThreadId(projectId) });
  return [
    {
      toolCalls: [
        {
          name: "mcp__t3-fixture__t3_thread_launch",
          args: { projectId, title, message: instruction },
        },
      ],
    },
    {
      assistant: `I delegated the import report check. [View the T3 session](${link}).`,
      complete: true,
    },
  ];
}

export function t3SessionFixture(attachmentOrigin?: string) {
  const preview = attachmentOrigin ? readFileSync("apps/web/public/t3-code.png") : undefined;
  const sessions = new Map<
    string,
    {
      prompt: string;
      reads: number;
      createdAt: string;
      returnedTransientError: boolean;
      commandReads: number;
      lastCommandRead: number;
      finishAfterCommand: boolean;
      done: boolean;
    }
  >();
  const tools = ["t3_thread_launch", "t3_thread_read"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: name === "t3_thread_read" },
  }));

  return (input: RequestInfo | URL, init?: RequestInit): Response | undefined => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    if (preview && url.origin === attachmentOrigin && init?.method === "GET") {
      if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId });
      if (url.pathname === t3FixtureAssetPath) return new Response(new Uint8Array(preview));
      const transcript = /^\/api\/orchestration\/threads\/([^/]+)\/transcript$/.exec(url.pathname);
      if (transcript && headers.get("authorization") === `Bearer ${t3FixtureToken}`) {
        const threadId = decodeURIComponent(transcript[1]!);
        if (sessions.has(threadId)) {
          return Response.json({
            threadId,
            items: [
              {
                sourceThreadId: threadId,
                visibility: "local",
                item: {
                  type: "assistant_message",
                  attachments: [
                    {
                      id: t3FixtureAttachmentId,
                      name: t3FixtureAttachmentName,
                      mimeType: "image/png",
                      sizeBytes: preview.byteLength,
                    },
                  ],
                },
              },
            ],
          });
        }
      }
    }
    if (url.origin !== attachmentOrigin && url.hostname !== host && headers.get("host") !== host)
      return undefined;
    const body = init?.body;
    if (init?.method === "GET" || init?.method === "DELETE")
      return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(
      typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array),
    ) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      return reply({
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "T3 fixture", version: "1" },
      });
    }
    if (method === "tools/list") return reply({ tools });
    if (id === undefined) return new Response(null, { status: 202 });
    const args = params?.arguments;
    const content = (result: Record<string, unknown>) =>
      reply({
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      });
    if (
      method === "tools/call" &&
      params?.name === "t3_thread_launch" &&
      typeof args?.projectId === "string"
    ) {
      const threadId = fixtureThreadId(args.projectId);
      sessions.set(threadId, {
        prompt: String(args.message),
        reads: 0,
        createdAt: new Date().toISOString(),
        returnedTransientError: false,
        commandReads: 0,
        lastCommandRead: 0,
        finishAfterCommand: false,
        done: false,
      });
      return content({
        threadId,
        link: t3SessionLink({ environmentId, threadId }),
        runId: "fixture-run",
        status: "running",
      });
    }
    if (
      method === "tools/call" &&
      params?.name === "t3_thread_read" &&
      typeof args?.threadId === "string"
    ) {
      const threadId = args.threadId;
      const session = sessions.get(threadId);
      if (session && (args.environmentId === undefined || args.environmentId === environmentId)) {
        const activity = args.view === "activity";
        if (activity && !session.returnedTransientError) {
          session.returnedTransientError = true;
          return reply({
            isError: true,
            content: [{ type: "text", text: "Temporary fixture read failure" }],
          });
        }
        // Only panel requests advance the fixture. The worker's wake checks may read it too.
        if (activity && !args.itemId) session.reads += 1;
        const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
        const offset = typeof args.textOffset === "number" ? args.textOffset : 0;
        // Finish after the viewer has fetched a page with an active command but before the tail.
        if (activity && !args.itemId && session.finishAfterCommand && after >= 2)
          session.done = true;
        const finishAfterPage =
          activity &&
          !args.itemId &&
          !session.done &&
          session.commandReads >= 2 &&
          session.reads >= session.lastCommandRead + 3 &&
          after < 2;
        if (finishAfterPage) session.finishAfterCommand = true;
        const done = session.done;
        const grown =
          session.commandReads >= 2 ||
          (session.commandReads === 1 && session.reads > session.lastCommandRead);
        const command = "/bin/zsh -lc 'wc -l source.csv'\n";
        const commandText =
          command +
          "240 source.csv" +
          (grown ? "\nChecked the header." : "") +
          (done ? "\nCommand finished with warnings." : "");
        if (activity && args.itemId === "activity-2") {
          session.commandReads += 1;
          session.lastCommandRead = session.reads;
        }
        const diff = "reports/import.txt\n+1 -1\n@@ -1 +1 @@\n-Status: Pending\n+Status: Checked";
        const rows = [
          { type: "user_message", text: session.prompt },
          {
            type: "assistant_message",
            text: "I found the **source export** and the [import summary](/tmp/sample/import.txt).",
          },
          {
            type: "command_execution",
            text: commandText,
            cut: command.length,
            updatedAt: done
              ? "2026-01-01T00:00:02.000Z"
              : grown
                ? "2026-01-01T00:00:01.000Z"
                : "2026-01-01T00:00:00.000Z",
          },
          { type: "notification", text: "[]" },
          { type: "command_execution", text: "head -n 1 source.csv\nrecord_id,status" },
          { type: "file_change", text: diff, cut: diff.indexOf("+Status") },
          { type: "error", text: "The first exception check used a missing input." },
          {
            type: "assistant_message",
            text: "The row counts match. I’m checking the exception list.",
          },
          {
            type: "assistant_message",
            text: "Done. All 240 rows were imported and the exception list is empty.",
          },
        ];
        const visibleCount = done
          ? rows.length
          : session.reads >= 4
            ? 8
            : session.reads >= 3
              ? 6
              : 2;
        const visible = rows
          .slice(0, visibleCount)
          .map((item, position) => {
            const cut = !args.itemId ? item.cut : undefined;
            return {
              type: item.type,
              updatedAt: item.updatedAt,
              position,
              itemId: `activity-${position}`,
              createdBy: position === 0 ? "user" : "agent",
              status: position === 2 ? (done ? "failed" : "running") : "completed",
              text: cut === undefined ? item.text.slice(offset) : item.text.slice(0, cut),
              textTruncated: cut !== undefined,
              nextTextOffset: cut ?? null,
            };
          })
          .filter(
            (item) =>
              item.position > after &&
              (args.itemId
                ? args.itemId === item.itemId
                : activity || item.type.endsWith("_message")),
          );
        // Move the cursor past the running command before its final output is available.
        const limit =
          after < 0
            ? 1
            : finishAfterPage || (activity && !args.itemId && session.reads === 3)
              ? 2 - after
              : visible.length;
        const items = visible.slice(0, limit);
        return content({
          thread: {
            threadId,
            title,
            link: t3SessionLink({ environmentId, threadId }),
            createdAt: session.createdAt,
            status: done ? "completed" : "running",
            latestRunId: "fixture-run",
            activeRunId: done ? null : "fixture-run",
          },
          items,
          hasMore: visible.length > items.length,
          nextPosition: items.at(-1)?.position ?? null,
        });
      }
    }
    return reply({ isError: true, content: [{ type: "text", text: "Unknown fixture request" }] });
  };
}
