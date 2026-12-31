// @vitest-environment jsdom
import type { NativeConfigStatus, NativeNotionHook } from "@rakazo/contracts";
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

import { NativeNotionWebhookSetup } from "./NativeNotionWebhookSetup";

const OWNER_INTEGRATION_ID = "11111111-1111-4111-8111-111111111111";
const SPOOFED_CANDIDATE_ID = "99999999-9999-4999-8999-999999999999";

function futureExpiry(): string {
  return new Date(Date.now() + 10 * 60 * 1000).toISOString();
}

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

function makeConfig(): NativeConfigStatus {
  return {
    id: "cfg-notion-1",
    appId: "notion",
    label: "Notion Workspace",
    ownership: "byo",
    credentialKind: "oauth",
    actor: "user",
    configured: true,
    enabled: true,
    revision: 1,
    callbackUri: "https://app.example.test/api/connectors/oauth/callback",
    executionLocation: "instance",
  };
}

function makeHook(overrides: Partial<NativeNotionHook> = {}): NativeNotionHook {
  return {
    id: "hook-notion-1",
    configId: "cfg-notion-1",
    configRevision: 1,
    phase: "waiting_for_owner",
    configured: true,
    enabled: false,
    revision: 3,
    webhookUrl: "https://app.example.test/api/webhooks/notion/hook-notion-1",
    integrationId: null,
    candidateIntegrationId: null,
    subscriptionId: null,
    setupExpiresAt: futureExpiry(),
    ownerConfirmedAt: null,
    lastVerifiedAt: null,
    ...overrides,
  };
}

describe("NativeNotionWebhookSetup contracts (real fetch boundary, zero internal vi.mock)", () => {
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

  it("never pre-fills Integration ID from an unauthenticated candidateIntegrationId and requires explicit owner confirmation", async () => {
    const confirmBodies: Array<Record<string, unknown>> = [];
    let currentHook = makeHook({
      phase: "waiting_for_owner",
      candidateIntegrationId: SPOOFED_CANDIDATE_ID,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/nativeConnectors/notionWebhookStatus") {
          return jsonResp({ publicHttpsAvailable: true, hooks: [currentHook] });
        }
        if (path === "/rpc/nativeConnectors/confirmNotionWebhookSetup") {
          const body = await readBodyJson(input, init);
          confirmBodies.push(body);
          currentHook = {
            ...currentHook,
            phase: "active",
            enabled: true,
            revision: currentHook.revision + 1,
            integrationId: String(body.integrationId),
          };
          return jsonResp(currentHook);
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<NativeNotionWebhookSetup config={makeConfig()} onBack={() => {}} />);
    });
    await flush();

    // Status poll returned candidateIntegrationId, yet the Integration ID input MUST remain empty.
    const integrationInput = [...container.querySelectorAll<HTMLInputElement>("input")].find(
      (input) => input.id.endsWith("-integration"),
    );
    expect(integrationInput).toBeDefined();
    expect(integrationInput!.value).toBe("");

    const enableBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Enable events",
    ) as HTMLButtonElement | undefined;
    expect(enableBtn).toBeDefined();
    expect(enableBtn!.disabled).toBe(true);

    // Owner explicitly types the verified integration ID and checks verification.
    act(() => {
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setVal.call(integrationInput!, `  ${OWNER_INTEGRATION_ID}  `);
      integrationInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(3);
    // Still disabled before the verification checkbox is ticked.
    expect(enableBtn!.disabled).toBe(true);

    const checkbox = container.querySelector<HTMLButtonElement>('[role="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox!.click());
    await flush(3);
    expect(enableBtn!.disabled).toBe(false);

    await act(async () => enableBtn!.click());
    await flush();

    expect(confirmBodies).toEqual([
      {
        configId: "cfg-notion-1",
        id: "hook-notion-1",
        expectedRevision: 3,
        integrationId: OWNER_INTEGRATION_ID,
        verifiedInNotion: true,
      },
    ]);
  });

  it("reveals verification token only on demand and requires confirmation dialog before stopping a subscription", async () => {
    const disableBodies: Array<Record<string, unknown>> = [];
    let currentHook = makeHook({ phase: "waiting_for_owner", revision: 5 });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/nativeConnectors/notionWebhookStatus") {
          return jsonResp({ publicHttpsAvailable: true, hooks: [currentHook] });
        }
        if (path === "/rpc/nativeConnectors/revealNotionWebhookToken") {
          return jsonResp({ hook: currentHook, verificationToken: "secret-notion-token-xyz" });
        }
        if (path === "/rpc/nativeConnectors/disableNotionWebhook") {
          const body = await readBodyJson(input, init);
          disableBodies.push(body);
          currentHook = { ...currentHook, phase: "disabled", enabled: false, revision: 6 };
          return jsonResp(currentHook);
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<NativeNotionWebhookSetup config={makeConfig()} onBack={() => {}} />);
    });
    await flush();

    // Token is not revealed until explicitly requested.
    expect(container.textContent).not.toContain("secret-notion-token-xyz");
    const showBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Show verification token",
    );
    expect(showBtn).toBeDefined();
    await act(async () => showBtn!.click());
    await flush();
    const tokenInput = [...container.querySelectorAll<HTMLInputElement>("input")].find((input) =>
      input.id.endsWith("-token"),
    );
    expect(tokenInput?.value).toBe("secret-notion-token-xyz");

    // Clicking Stop subscription opens confirmation dialog and hides revealed token without calling disable yet.
    const stopBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Stop subscription",
    );
    expect(stopBtn).toBeDefined();
    await act(async () => stopBtn!.click());
    await flush(4);
    expect(disableBodies).toEqual([]);
    expect(container.querySelector(`input[id$="-token"]`)).toBeNull();

    const confirmStop = [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() === "Stop subscription",
    ) as HTMLButtonElement | undefined;
    expect(confirmStop).toBeDefined();
    await act(async () => confirmStop!.click());
    await flush();

    expect(disableBodies).toEqual([
      {
        configId: "cfg-notion-1",
        id: "hook-notion-1",
        expectedRevision: 5,
      },
    ]);
  });

  it("blocks enabling a pending subscription even when its form is complete until the active subscription is stopped", async () => {
    const confirmBodies: Array<Record<string, unknown>> = [];
    const disableBodies: Array<Record<string, unknown>> = [];
    let hooks = [
      makeHook({ id: "hook-active", phase: "active", enabled: true, revision: 2 }),
      makeHook({ id: "hook-pending", phase: "waiting_for_owner", enabled: false, revision: 1 }),
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/nativeConnectors/notionWebhookStatus") {
          return jsonResp({ publicHttpsAvailable: true, hooks });
        }
        if (path === "/rpc/nativeConnectors/disableNotionWebhook") {
          const body = await readBodyJson(input, init);
          disableBodies.push(body);
          hooks = hooks.map((entry) =>
            entry.id === body.id
              ? { ...entry, phase: "disabled", enabled: false, revision: entry.revision + 1 }
              : entry,
          );
          return jsonResp(hooks.find((entry) => entry.id === body.id));
        }
        if (path === "/rpc/nativeConnectors/confirmNotionWebhookSetup") {
          const body = await readBodyJson(input, init);
          confirmBodies.push(body);
          hooks = hooks.map((entry) =>
            entry.id === body.id
              ? {
                  ...entry,
                  phase: "active",
                  enabled: true,
                  revision: entry.revision + 1,
                  integrationId: String(body.integrationId),
                }
              : entry,
          );
          return jsonResp(hooks.find((entry) => entry.id === body.id));
        }
        return jsonResp({});
      }),
    );

    act(() => {
      root.render(<NativeNotionWebhookSetup config={makeConfig()} onBack={() => {}} />);
    });
    await flush();

    // Complete every precondition on the pending subscription (valid UUID + verification checkbox).
    const integrationInput = [...container.querySelectorAll<HTMLInputElement>("input")].find(
      (input) => input.id.endsWith("-integration"),
    );
    expect(integrationInput).toBeDefined();
    act(() => {
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setVal.call(integrationInput!, OWNER_INTEGRATION_ID);
      integrationInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const checkbox = container.querySelector<HTMLButtonElement>('[role="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => checkbox!.click());
    await flush(3);

    // Even with a complete form, Enable events MUST remain blocked by the existing enabled subscription.
    expect(container.textContent).toContain(
      "Stop the existing subscription here before enabling this one.",
    );
    const enableBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Enable events",
    ) as HTMLButtonElement | undefined;
    expect(enableBtn?.disabled).toBe(true);
    await act(async () => enableBtn!.click());
    await flush(3);
    expect(confirmBodies).toEqual([]);

    // Stop the active subscription (first Stop subscription button belongs to hook-active).
    const stopButtons = [...container.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === "Stop subscription",
    );
    expect(stopButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => stopButtons[0]!.click());
    await flush(4);
    const confirmStop = [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (b) => b.textContent?.trim() === "Stop subscription",
    ) as HTMLButtonElement | undefined;
    expect(confirmStop).toBeDefined();
    await act(async () => confirmStop!.click());
    await flush();
    expect(disableBodies).toEqual([
      { configId: "cfg-notion-1", id: "hook-active", expectedRevision: 2 },
    ]);

    // Once the competing subscription is stopped, Enable events becomes enabled and confirms cleanly.
    const enabledNow = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Enable events",
    ) as HTMLButtonElement | undefined;
    expect(enabledNow?.disabled).toBe(false);
    await act(async () => enabledNow!.click());
    await flush();
    expect(confirmBodies).toEqual([
      {
        configId: "cfg-notion-1",
        id: "hook-pending",
        expectedRevision: 1,
        integrationId: OWNER_INTEGRATION_ID,
        verifiedInNotion: true,
      },
    ]);
  });
});
