import { createHash } from "node:crypto";
import type { AgentRunRequest, ScriptedTurn } from "@rakazo/adapter-kit";
import { parseT3SessionLink, t3SessionLink } from "@rakazo/contracts";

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

export function t3SessionFixture() {
  const sessions = new Map<
    string,
    { prompt: string; reads: number; createdAt: string; returnedTransientError: boolean }
  >();
  const tools = ["t3_thread_launch", "t3_thread_read"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: name === "t3_thread_read" },
  }));

  return (input: RequestInfo | URL, init?: RequestInit): Response | undefined => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== host && new Headers(init?.headers).get("host") !== host) return undefined;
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
        if (args.view === "messages" && !session.returnedTransientError) {
          session.returnedTransientError = true;
          return reply({
            isError: true,
            content: [{ type: "text", text: "Temporary fixture read failure" }],
          });
        }
        // Only panel requests advance the fixture. The worker's wake checks may read it too.
        if (args.view === "messages") session.reads += 1;
        const texts = [
          session.prompt,
          "I found the source export and the import summary.",
          "The row counts match. I’m checking the exception list.",
          "Done. All 240 rows were imported and the exception list is empty.",
        ];
        const visibleCount = session.reads >= 5 ? 4 : session.reads >= 3 ? 3 : 2;
        const done = visibleCount === texts.length;
        const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
        const messages = texts
          .slice(0, visibleCount)
          .map((text, position) => ({
            position,
            type: position === 0 ? "user_message" : "assistant_message",
            createdBy: position === 0 ? "user" : "agent",
            status: "completed",
            text,
          }))
          .filter((item) => item.position > after);
        // Force one extra page so the browser exercises cursor handoff during a live run.
        const items = messages.slice(0, after < 0 ? 1 : 2);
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
          hasMore: messages.length > items.length,
          nextPosition: items.at(-1)?.position ?? null,
        });
      }
    }
    return reply({ isError: true, content: [{ type: "text", text: "Unknown fixture request" }] });
  };
}
