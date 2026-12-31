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
  plural: (value: number, forms: { one?: string; other: string }) =>
    (value === 1 && forms.one ? forms.one : forms.other).replace("#", String(value)),
}));

import { PluginsOverlay } from "./PluginsOverlay";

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

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("PluginsOverlay native & source lifecycle contracts (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(window, "open").mockReturnValue(null);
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

  it("revokes a late nativeConnectors.begin connectionId if the user clicked Back while begin was in flight", async () => {
    let releaseBegin!: () => void;
    const beginGate = new Promise<void>((resolve) => {
      releaseBegin = resolve;
    });
    let beginStarted!: () => void;
    const startedBegin = new Promise<void>((resolve) => {
      beginStarted = resolve;
    });
    const revokedIds: string[] = [];

    const githubCatalogItem = {
      connectorId: "native",
      slug: "github",
      name: "GitHub",
      description: "GitHub repositories and issues",
      connected: false,
      noAuth: false,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/connections/catalog") return jsonResp([githubCatalogItem]);
        if (path === "/rpc/connections/list") return jsonResp([]);
        if (path === "/rpc/capabilities/list") return jsonResp([]);
        if (path === "/rpc/capabilities/catalogSearch")
          return jsonResp({ enabled: false, results: [] });
        if (path === "/rpc/nativeConnectors/status") {
          return jsonResp({
            canConfigure: true,
            callbackUri: "https://instance.example.test/callback",
            configurations: [
              {
                id: "cfg-gh-1",
                appId: "github",
                label: "GitHub OAuth",
                credentialKind: "oauth",
                actor: "user",
                ownership: "byo",
                configured: true,
                enabled: true,
                revision: 1,
                callbackUri: "https://instance.example.test/callback",
                executionLocation: "instance",
              },
            ],
          });
        }
        if (path === "/rpc/nativeConnectors/begin") {
          beginStarted();
          await beginGate;
          return jsonResp({
            connectionId: "conn-late-gh-1",
            authorizationUrl: "https://github.com/login/oauth/authorize?state=1",
          });
        }
        if (path === "/rpc/connections/revoke") {
          const body = await readBodyJson(input, init);
          revokedIds.push(String(body.connectionId ?? ""));
          return jsonResp({ ok: true });
        }
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(
        <PluginsOverlay
          onClose={() => {}}
          embedded
          initialNativeApp="github"
          spaceId="space-1"
          ownerKey="owner-1"
        />,
      );
    });
    await flush(12);

    // initialNativeApp opens the GitHub detail view; click Add account to open NativeAccountConnect.
    const addAccountBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Add account"),
    );
    expect(addAccountBtn).toBeDefined();
    await act(async () => addAccountBtn!.click());
    await flush(12);

    // Submit the OAuth connection form so nativeConnectors.begin is in flight.
    const authorizeBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Authorize account",
    );
    expect(authorizeBtn).toBeDefined();
    act(() => {
      authorizeBtn!.click();
    });
    await startedBegin;

    const backBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Back",
    );
    expect(backBtn).toBeDefined();
    await act(async () => backBtn!.click());
    await flush(4);

    // Now the late begin resolves with a server connectionId; it MUST still be revoked.
    releaseBegin();
    await flush(12);
    expect(revokedIds).toEqual(["conn-late-gh-1"]);
  });

  it("stops source removal at the first uncertain revoke failure and preserves remaining accounts", async () => {
    const revokedIds: string[] = [];
    const catalogItem = {
      connectorId: "composio",
      slug: "slack",
      name: "Slack",
      description: "Slack workspaces",
      connected: true,
      noAuth: false,
    };
    const connections = [
      {
        id: "conn-slack-1",
        connectorId: "composio",
        provider: "slack",
        displayName: "Slack One",
        status: "connected",
        remoteAccountId: "acct-1",
        createdAt: STAMP,
        updatedAt: STAMP,
      },
      {
        id: "conn-slack-2",
        connectorId: "composio",
        provider: "slack",
        displayName: "Slack Two",
        status: "connected",
        remoteAccountId: "acct-2",
        createdAt: STAMP,
        updatedAt: STAMP,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/connections/catalog") return jsonResp([catalogItem]);
        if (path === "/rpc/connections/list") return jsonResp(connections);
        if (path === "/rpc/capabilities/list") return jsonResp([]);
        if (path === "/rpc/capabilities/catalogSearch")
          return jsonResp({ enabled: false, results: [] });
        if (path === "/rpc/connections/revoke") {
          const body = await readBodyJson(input, init);
          const id = String(body.connectionId ?? "");
          revokedIds.push(id);
          return new Response(
            JSON.stringify({
              json: {
                defined: false,
                code: "INTERNAL_SERVER_ERROR",
                status: 500,
                message: "Upstream timeout",
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResp([]);
      }),
    );

    act(() => {
      root.render(
        <PluginsOverlay onClose={() => {}} embedded spaceId="space-1" ownerKey="owner-1" />,
      );
    });
    await flush(12);

    // Open Slack detail view.
    const slackBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Slack"),
    );
    expect(slackBtn).toBeDefined();
    await act(async () => slackBtn!.click());
    await flush(8);

    const uninstallBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Uninstall source",
    );
    expect(uninstallBtn).toBeDefined();
    await act(async () => uninstallBtn!.click());
    await flush(8);

    const confirmBtn = [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() !== "Cancel",
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn!.click());
    await flush(12);

    // Must stop immediately on the first uncertain failure (conn-slack-1) and NOT revoke conn-slack-2.
    expect(revokedIds).toEqual(["conn-slack-1"]);
  });
});
