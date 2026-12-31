// @vitest-environment jsdom
import type { Bot } from "@rakazo/contracts";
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

import { createSpaceRpc } from "../lib/rpc";
import { SlackWorkspaceSettings } from "./SlackWorkspaceSettings";

const STAMP = "2026-10-17T00:00:00.000Z";

function jsonResp(value: unknown, status = 200) {
  return new Response(JSON.stringify({ json: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResp(status = 500, message = "Readback failed") {
  return new Response(
    JSON.stringify({
      json: { defined: false, code: "INTERNAL_SERVER_ERROR", status, message },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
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

function makeBot(id = "bot-1", name = "Chief"): Bot {
  return {
    id,
    spaceId: "space-1",
    name,
    title: "",
    role: "general",
    description: "",
    instructions: "",
    color: "#E4C05D",
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: `thread-${id}`,
    preview: "Ready",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    updatedAt: STAMP,
    createdAt: STAMP,
    voiceId: null,
    autoSpeak: false,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    disabledBuiltinTools: [],
    webhookConfigured: false,
    spawnKey: null,
  };
}

describe("SlackWorkspaceSettings contracts (real fetch boundary, zero internal vi.mock)", () => {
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

  it("disables stale workspace actions after a post-write readback failure until Retry succeeds", async () => {
    let listCalls = 0;
    const pauseBodies: Array<Record<string, unknown>> = [];
    const workspace = {
      id: "ws-1",
      workspaceName: "Acme Slack",
      botId: "bot-1",
      installerName: "Ada",
      status: "active" as const,
      revision: 4,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/messaging/installations/list") {
          listCalls += 1;
          // 1st read loads active workspace; 2nd (post-write readback) fails; 3rd (Retry) recovers.
          if (listCalls === 2) return errorResp(500, "Lost readback");
          return jsonResp({
            available: true,
            workspaces: [
              listCalls >= 3 ? { ...workspace, status: "paused", revision: 5 } : workspace,
            ],
          });
        }
        if (path === "/rpc/messaging/installations/pause") {
          pauseBodies.push(await readBodyJson(input, init));
          return jsonResp({ ok: true });
        }
        return jsonResp({});
      }),
    );

    const api = createSpaceRpc("space-1").messaging.installations;
    act(() => {
      root.render(<SlackWorkspaceSettings api={api} bots={[makeBot()]} current={() => true} />);
    });
    await flush();

    const menuBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="slack-workspace-menu"]',
    );
    expect(menuBtn).not.toBeNull();
    expect(menuBtn!.disabled).toBe(false);

    // Open menu and click Pause.
    await act(async () => menuBtn!.click());
    await flush(4);
    const pauseItem = [...document.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === "Pause",
    ) as HTMLElement | undefined;
    expect(pauseItem).toBeDefined();
    await act(async () => pauseItem!.click());
    await flush();

    expect(pauseBodies).toEqual([{ id: "ws-1", expectedRevision: 4, paused: true }]);
    // Post-write readback failed -> Manage menu MUST be disabled until Retry restores fresh state.
    expect(menuBtn!.disabled).toBe(true);
    const retryBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn!.click());
    await flush();

    expect(menuBtn!.disabled).toBe(false);
    expect(container.textContent).toContain("Paused");
  });

  it("clears popup opener before navigating to Slack OAuth and closes popup on untrusted URL", async () => {
    const popupState = {
      opener: window as Window | null,
      closed: false,
      replacedWith: null as string | null,
      closeCalled: false,
      location: {
        replace(url: string) {
          popupState.replacedWith = url;
        },
      },
      close() {
        popupState.closeCalled = true;
        popupState.closed = true;
      },
    };
    vi.spyOn(window, "open").mockReturnValue(popupState as unknown as Window);

    let startCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/messaging/installations/list") {
          return jsonResp({ available: true, workspaces: [] });
        }
        if (path === "/rpc/messaging/installations/start") {
          startCount += 1;
          return jsonResp({
            attemptId: `att-${startCount}`,
            url:
              startCount === 1
                ? "https://evil.example.test/phish"
                : "https://slack.com/oauth/v2/authorize?state=ok",
            expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
          });
        }
        if (path === "/rpc/messaging/installations/attempt") {
          return jsonResp({ status: "pending" });
        }
        return jsonResp({});
      }),
    );

    const api = createSpaceRpc("space-1").messaging.installations;
    act(() => {
      root.render(<SlackWorkspaceSettings api={api} bots={[makeBot()]} current={() => true} />);
    });
    await flush();

    const select = container.querySelector("select")!;
    act(() => {
      select.value = "bot-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush(3);

    const connectBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Connect Slack",
    ) as HTMLButtonElement;

    // 1st attempt: untrusted URL must reject and close the blank popup.
    await act(async () => connectBtn.click());
    await flush();
    expect(popupState.opener).toBeNull();
    expect(popupState.replacedWith).toBeNull();
    expect(popupState.closeCalled).toBe(true);

    // 2nd attempt: valid Slack OAuth URL navigates popup with opener already nulled.
    popupState.opener = window;
    popupState.closed = false;
    popupState.closeCalled = false;
    await act(async () => connectBtn.click());
    await flush();
    expect(popupState.opener).toBeNull();
    expect(popupState.replacedWith).toBe("https://slack.com/oauth/v2/authorize?state=ok");
    expect(popupState.closeCalled).toBe(false);
  });

  it("requires confirmation dialog before removing a Slack workspace", async () => {
    const removeBodies: Array<Record<string, unknown>> = [];
    const workspace = {
      id: "ws-2",
      workspaceName: "Beta Slack",
      botId: "bot-1",
      installerName: "Ada",
      status: "active" as const,
      revision: 7,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/messaging/installations/list") {
          return jsonResp({
            available: true,
            workspaces: removeBodies.length ? [] : [workspace],
          });
        }
        if (path === "/rpc/messaging/installations/remove") {
          removeBodies.push(await readBodyJson(input, init));
          return jsonResp({ ok: true });
        }
        return jsonResp({});
      }),
    );

    const api = createSpaceRpc("space-1").messaging.installations;
    act(() => {
      root.render(<SlackWorkspaceSettings api={api} bots={[makeBot()]} current={() => true} />);
    });
    await flush();

    const menuBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="slack-workspace-menu"]',
    )!;
    await act(async () => menuBtn.click());
    await flush(4);
    const disconnectItem = [...document.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === "Disconnect",
    ) as HTMLElement;
    await act(async () => disconnectItem.click());
    await flush(4);
    // Must not remove until AlertDialog is confirmed.
    expect(removeBodies).toEqual([]);

    const confirmBtn = [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() === "Disconnect",
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn.click());
    await flush();

    expect(removeBodies).toEqual([{ id: "ws-2", expectedRevision: 7 }]);
  });

  it("passes reconnect workspace id and expectedRevision when reconnecting an existing Slack workspace", async () => {
    const startBodies: Array<Record<string, unknown>> = [];
    const workspace = {
      id: "ws-reconnect-1",
      workspaceName: "Gamma Slack",
      botId: "bot-1",
      installerName: "Ada",
      status: "reconnect_required" as const,
      revision: 9,
    };
    const popupState = {
      opener: window as Window | null,
      closed: false,
      location: { replace() {} },
      close() {
        popupState.closed = true;
      },
    };
    vi.spyOn(window, "open").mockReturnValue(popupState as unknown as Window);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/messaging/installations/list") {
          return jsonResp({ available: true, workspaces: [workspace] });
        }
        if (path === "/rpc/messaging/installations/start") {
          startBodies.push(await readBodyJson(input, init));
          return jsonResp({
            attemptId: "att-reconnect-1",
            url: "https://slack.com/oauth/v2/authorize?state=reconnect",
            expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
          });
        }
        if (path === "/rpc/messaging/installations/attempt") {
          return jsonResp({ status: "pending" });
        }
        return jsonResp({});
      }),
    );

    const api = createSpaceRpc("space-1").messaging.installations;
    act(() => {
      root.render(<SlackWorkspaceSettings api={api} bots={[makeBot()]} current={() => true} />);
    });
    await flush();

    const menuBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="slack-workspace-menu"]',
    )!;
    await act(async () => menuBtn.click());
    await flush(4);
    const reconnectItem = [...document.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === "Reconnect",
    ) as HTMLElement;
    expect(reconnectItem).toBeDefined();
    await act(async () => reconnectItem.click());
    await flush();

    expect(startBodies).toEqual([
      {
        botId: "bot-1",
        reconnect: { id: "ws-reconnect-1", expectedRevision: 9 },
      },
    ]);
  });
});
