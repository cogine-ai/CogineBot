// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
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

import { IntegrationSetupPage } from "./IntegrationSetup";

const STAMP = "2026-10-17T00:00:00.000Z";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="loc">{`${loc.pathname}${loc.search}`}</div>;
}

describe("IntegrationSetupPage route authorization contracts (real fetch boundary, zero internal vi.mock)", () => {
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

  it("redirects non-owner members (canConfigure=false) away from /integrations/setup even when needsSetup is false", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/bots/list") {
          return jsonResp([{ id: "bot-1", name: "Chief", createdAt: STAMP, updatedAt: STAMP }]);
        }
        if (path === "/rpc/integrationSetup/get") {
          return jsonResp({
            canConfigure: false,
            needsSetup: false,
            webUrl: "https://app.example.test/integrations/setup",
            providers: [],
          });
        }
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/integrations/setup"]}>
          <Routes>
            <Route path="/integrations/setup" element={<IntegrationSetupPage />} />
            <Route path="*" element={<LocationEcho />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="loc"]')?.textContent).toBe("/app");
  });

  it("allows remote members to stay on /integrations/setup?mode=mcp without server-setup authorization", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/bots/list") {
          return jsonResp([{ id: "bot-1", name: "Chief", createdAt: STAMP, updatedAt: STAMP }]);
        }
        if (path === "/rpc/mcp/servers/list") return jsonResp([]);
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/integrations/setup?mode=mcp"]}>
          <Routes>
            <Route path="/integrations/setup" element={<IntegrationSetupPage />} />
            <Route path="*" element={<LocationEcho />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="loc"]')).toBeNull();
    expect(container.textContent).not.toContain("Loading…");
    expect(container.querySelector("button")).not.toBeNull();
  });
});
