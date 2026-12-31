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

import { AppConnectCard } from "./message-cards";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("AppConnectCard native integration overlay contracts (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.matchMedia = ((query: string) => ({
      matches: !query.includes("max-width"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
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

  it("forwards onConnectionsChanged from the card-owned Integrations overlay so Shell refreshes mentions", async () => {
    const onConnectionsChanged = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/connections/catalog") {
          return jsonResp([
            {
              connectorId: "native",
              slug: "github",
              name: "GitHub",
              description: "GitHub repositories",
              connected: false,
              noAuth: false,
            },
          ]);
        }
        if (path === "/rpc/connections/list") return jsonResp([]);
        if (path === "/rpc/capabilities/list") return jsonResp([]);
        if (path === "/rpc/capabilities/catalogSearch")
          return jsonResp({ enabled: false, results: [] });
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(
        <AppConnectCard
          botId="bot-1"
          messageId="msg-1"
          block={{
            kind: "app_connect",
            connectorId: "native",
            provider: "github",
            name: "GitHub",
            description: "Connect GitHub",
            logo: null,
            status: "pending",
          }}
          onConnectionsChanged={onConnectionsChanged}
        />,
      );
    });
    await flush();

    const connectBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Connect",
    );
    expect(connectBtn).toBeDefined();
    await act(async () => connectBtn!.click());
    // Allow lazy AppIntegrationsOverlay (PluginsOverlay) to resolve and complete its initial refresh.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    await flush(12);

    expect(onConnectionsChanged).toHaveBeenCalled();
  });
});
