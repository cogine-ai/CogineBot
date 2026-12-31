// @vitest-environment jsdom
import type { McpServer } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? String(values[index - 1]) : ""}${part}`,
          "",
        );
  return {
    useLingui: () => ({ t, i18n: { locale: "en-US" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
    Plural: ({ one, other, value }: { one: string; other: string; value: number }) =>
      (value === 1 ? one : other).replace("#", String(value)),
  };
});
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
    "message" in parts
      ? parts.message
      : parts.reduce(
          (text, part, index) => `${text}${index > 0 ? String(values[index - 1]) : ""}${part}`,
          "",
        ),
}));

import { MCP_OAUTH_CHANNEL } from "../lib/mcp-connect";
import { McpServersOverlay } from "./McpServersOverlay";

const STAMP = "2026-10-17T00:00:00.000Z";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readBodyJson(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const raw =
    input instanceof Request ? await input.clone().text() : init?.body ? String(init.body) : "{}";
  const parsed = JSON.parse(raw || "{}") as { json?: Record<string, unknown> };
  return parsed.json ?? (parsed as Record<string, unknown>);
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: "srv-1",
    spaceId: "space-1",
    slug: "managed-stdio",
    name: "Managed MCP",
    description: "",
    transport: "stdio",
    endpoint: null,
    command: "fixture-mcp",
    args: [],
    envKeys: [],
    headerKeys: [],
    hasSecret: true,
    oauthStatus: "none",
    stdioOAuthConfigured: true,
    enabled: true,
    verbatimResults: false,
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "all",
    botIds: [],
    allowAllTools: false,
    allowedTools: [],
    revision: 1,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
  };
}

describe("McpServersOverlay OAuth contracts (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("allows disconnecting OAuth on disabled stdio servers while offering Connect OAuth only on enabled configured ones", async () => {
    const managed = makeServer({
      id: "managed-stdio",
      name: "Managed MCP",
      enabled: true,
      stdioOAuthConfigured: true,
      oauthStatus: "none",
    });
    const staticStdio = makeServer({
      id: "static-stdio",
      slug: "static-stdio",
      name: "Static MCP",
      enabled: true,
      stdioOAuthConfigured: false,
      oauthStatus: "none",
    });
    const disabledConnected = makeServer({
      id: "disabled-stdio",
      slug: "disabled-stdio",
      name: "Disabled MCP",
      enabled: false,
      stdioOAuthConfigured: true,
      oauthStatus: "connected",
    });

    const disconnectedIds: string[] = [];
    let servers: McpServer[] = [managed, staticStdio, disabledConnected];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/mcp/servers/list") return jsonResp(servers);
        if (path === "/rpc/mcp/assignments/all") return jsonResp([]);
        if (path === "/rpc/mcp/oauth/disconnect") {
          const body = await readBodyJson(input, init);
          disconnectedIds.push(String(body.serverId ?? ""));
          servers = servers.map((row) =>
            row.id === body.serverId ? { ...row, oauthStatus: "none" } : row,
          );
          return jsonResp({ ok: true });
        }
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(<McpServersOverlay onClose={() => {}} />);
    });
    await flush();

    // Only Managed MCP (enabled + stdioOAuthConfigured) gets Connect OAuth.
    const connectButtons = [...document.body.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Connect OAuth",
    );
    expect(connectButtons).toHaveLength(1);

    // Disabled MCP STILL exposes Disconnect so stranded OAuth credentials can be revoked.
    const disconnectButtons = [...document.body.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Disconnect",
    );
    expect(disconnectButtons).toHaveLength(1);

    await act(async () => disconnectButtons[0]!.click());
    await flush();

    expect(disconnectedIds).toEqual(["disabled-stdio"]);
    expect(
      [...document.body.querySelectorAll("button")].filter(
        (b) => b.textContent?.trim() === "Disconnect",
      ),
    ).toHaveLength(0);
  });

  it("refreshes unknown OAuth status via Check status without calling oauth/begin and reacts to BroadcastChannel completion", async () => {
    const channels: Array<{
      name: string;
      onmessage: ((event: MessageEvent) => void) | null;
    }> = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        name: string;
        onmessage: ((event: MessageEvent) => void) | null = null;
        constructor(name: string) {
          this.name = name;
          channels.push(this);
        }
        close() {}
      },
    );

    let oauthStatus: McpServer["oauthStatus"] = "unknown";
    let beginCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/mcp/servers/list") {
          return jsonResp([
            makeServer({
              id: "srv-http-1",
              slug: "linear",
              name: "Linear MCP",
              transport: "streamable_http",
              endpoint: "https://mcp.linear.test/mcp",
              command: null,
              stdioOAuthConfigured: undefined,
              oauthStatus,
            }),
          ]);
        }
        if (path === "/rpc/mcp/assignments/all") return jsonResp([]);
        if (path === "/rpc/mcp/oauth/begin") {
          beginCalls += 1;
          return jsonResp({ status: "already_connected" });
        }
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(<McpServersOverlay onClose={() => {}} />);
    });
    await flush();

    // Unknown status hides Disconnect and offers read-only Check status.
    expect(document.body.textContent).toContain("OAuth status unavailable");
    expect(
      [...document.body.querySelectorAll("button")].filter(
        (b) => b.textContent?.trim() === "Disconnect",
      ),
    ).toHaveLength(0);

    oauthStatus = "none";
    const checkBtn = [...document.body.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Check status",
    );
    expect(checkBtn).toBeDefined();
    await act(async () => checkBtn!.click());
    await flush();

    expect(beginCalls).toBe(0);
    expect(
      [...document.body.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Connect OAuth",
      ),
    ).toBeDefined();

    // BroadcastChannel completion refreshes server state to OAuth expired/reconnect.
    oauthStatus = "reconnect";
    const listener = channels.find((c) => c.name === MCP_OAUTH_CHANNEL);
    expect(listener).toBeDefined();
    await act(async () => {
      listener!.onmessage?.(new MessageEvent("message", { data: { type: "mcp-oauth-complete" } }));
    });
    await flush();
    expect(document.body.textContent).toContain("OAuth expired");
  });
});
