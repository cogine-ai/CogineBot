// @vitest-environment jsdom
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
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children?: ReactNode }) => children,
  };
});

import { IntegrationSetup } from "./IntegrationSetup";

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

describe("IntegrationSetup (real fetch boundary, zero internal vi.mock)", () => {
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
    vi.unstubAllGlobals();
  });

  it("saves the replacement secret on an existing Executor MCP server before starting OAuth authorization", async () => {
    const callOrder: string[] = [];
    const updatePayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/integrationSetup/get") {
          return jsonResp({
            canConfigure: true,
            providers: [
              { id: "composio", configured: false },
              { id: "pipedream", configured: false },
            ],
          });
        }
        if (path === "/rpc/mcp/servers/list") {
          return jsonResp([
            {
              id: "mcp-exec-1",
              slug: "executor-existing",
              name: "Executor",
              transport: "streamable_http",
              endpoint: "https://executor.example.test/mcp",
              revision: 1,
              authStatus: "needs_auth",
              allowAllTools: false,
              allowedTools: [],
              createdAt: "2026-10-17T00:00:00.000Z",
              updatedAt: "2026-10-17T00:00:00.000Z",
            },
          ]);
        }
        if (path === "/rpc/mcp/servers/update") {
          callOrder.push("update");
          updatePayloads.push(await readBodyJson(input, init));
          return jsonResp({ id: "mcp-exec-1", revision: 2 });
        }
        if (path === "/rpc/mcp/oauth/begin") {
          callOrder.push("beginOauth");
          return jsonResp({ status: "already_connected" });
        }
        return jsonResp({});
      }),
    );

    const onServerConnected = vi.fn();
    act(() => {
      root.render(
        <IntegrationSetup
          serverSetup
          initialState={{
            canConfigure: true,
            needsSetup: false,
            webUrl: "https://app.example.test/integrations/setup",
            providers: [
              { id: "composio", configured: false },
              { id: "pipedream", configured: false },
            ],
          }}
          onServerConnected={onServerConnected}
        />,
      );
    });
    await flush(8);

    // Switch to Executor tab.
    const execBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Executor",
    );
    expect(execBtn).toBeDefined();
    await act(async () => execBtn!.click());
    await flush(6);

    const inputs = [...container.querySelectorAll<HTMLInputElement>("input")];
    const urlInput =
      inputs.find((i) => i.type === "url" || i.placeholder?.includes("http")) ?? inputs[0]!;
    const secretInput = inputs.find((i) => i.type === "password") ?? inputs[1]!;
    act(() => {
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setVal.call(urlInput, "https://executor.example.test/mcp");
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
      setVal.call(secretInput, "exec-replacement-token-99");
      secretInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(4);

    const connectBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Connect",
    );
    expect(connectBtn).toBeDefined();
    await act(async () => connectBtn!.click());
    await flush(10);

    expect(updatePayloads).toEqual([{ id: "mcp-exec-1", secret: "exec-replacement-token-99" }]);
    expect(callOrder).toEqual(["update", "beginOauth"]);
    expect(onServerConnected).toHaveBeenCalledWith("mcp-exec-1");
  });
});
