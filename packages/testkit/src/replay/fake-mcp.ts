import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeMcpServer {
  url: string;
  /** `tools/call` requests that reached the server. A replay never expects any. */
  calls: Array<{ name: string }>;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A stand-in for an MCP server that only describes its tools. The Bot's real connector reads the
 * tool list from it, so the model sees the same definitions it saw live; nothing is ever executed.
 */
export async function startFakeMcpServer(tools: readonly unknown[]): Promise<FakeMcpServer> {
  const calls: Array<{ name: string }> = [];
  const server: Server = createServer(async (request, response) => {
    if (request.method === "DELETE") {
      response.writeHead(200).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    let message: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(await readBody(request));
    } catch {
      response.writeHead(400).end();
      return;
    }
    const reply = (result: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(200, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    switch (message.method) {
      case "initialize":
        reply(
          {
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "replay-tool-catalog", version: "0" },
          },
          { "mcp-session-id": "replay-session" },
        );
        return;
      case "tools/list":
        reply({ tools });
        return;
      case "tools/call":
        calls.push({ name: String(message.params?.name) });
        reply({
          isError: true,
          content: [{ type: "text", text: "Replay: tool calls are not executed." }],
        });
        return;
      case "ping":
        reply({});
        return;
      default:
        // Notifications carry no id and expect no body.
        response.writeHead(message.id === undefined ? 202 : 200, {
          "content-type": "application/json",
        });
        response.end(
          message.id === undefined
            ? undefined
            : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }),
        );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
