// @vitest-environment jsdom
import type { ModelCatalogEntry } from "@rakazo/contracts";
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

import { ModelSettingsOverlay } from "./ModelSettingsOverlay";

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

const openrouterEntry: ModelCatalogEntry = {
  provider: "openrouter",
  providerName: "OpenRouter",
  id: "openai/gpt-6-luna",
  label: "OpenAI: GPT-6 Luna",
  billing: "API key",
  auth: "api-key",
  authHint: "API key",
  catalogProbe: true,
  inferenceProbe: true,
};

describe("ModelSettingsOverlay preflight invalidation contracts (real fetch boundary, zero internal vi.mock)", () => {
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

  it("discards an in-flight probeCatalog result when the user edits the API key before the probe finishes", async () => {
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });
    let firstProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      firstProbeStarted = resolve;
    });
    const probeBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me") {
          return jsonResp({
            userId: "user-1",
            email: "ada@example.test",
            name: "Ada",
            spaceId: "space-1",
            isDeploymentOwner: false,
            needsModel: false,
            defaultProvider: "openrouter",
            defaultModel: "openai/gpt-6-luna",
            hostCredentialProvider: null,
            hostCredentialSource: null,
            computerHost: null,
            canChooseHostComputer: false,
            sandboxProvider: "docker",
            avatarStyle: "robot",
            billingEnabled: false,
            ticketBoardEnabled: false,
          });
        }
        if (path === "/rpc/models/list") return jsonResp([openrouterEntry]);
        if (path === "/rpc/models/credentials") return jsonResp([]);
        if (path === "/rpc/models/references") return jsonResp({ references: [] });
        if (path === "/rpc/models/backups") return jsonResp([]);
        if (path === "/rpc/models/probeCatalog") {
          const body = await readBodyJson(input, init);
          probeBodies.push(body);
          if (probeBodies.length === 1) {
            firstProbeStarted();
            await firstProbeGate;
          }
          return jsonResp({ models: ["not-the-selected-model"] });
        }
        return jsonResp(null);
      }),
    );

    act(() => {
      root.render(<ModelSettingsOverlay embedded onClose={() => {}} />);
    });
    await flush(12);

    const addProviderBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Add provider",
    );
    if (addProviderBtn) {
      await act(async () => addProviderBtn.click());
      await flush(6);
    }

    const openrouterBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-provider-openrouter"]',
    );
    expect(openrouterBtn).not.toBeNull();
    await act(async () => openrouterBtn!.click());
    await flush(6);

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(keyInput).not.toBeNull();
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setVal.call(keyInput!, "sk-original-key");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(4);

    const testKeyBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Test API key",
    ) as HTMLButtonElement | undefined;
    expect(testKeyBtn).toBeDefined();
    expect(testKeyBtn!.disabled).toBe(false);

    // Start probe with the original key, then edit the key while the probe is still pending.
    act(() => {
      testKeyBtn!.click();
    });
    await probeStarted;

    act(() => {
      setVal.call(keyInput!, "sk-edited-key");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(3);

    // Now the stale first probe resolves with a missing-model failure; it MUST be ignored.
    releaseFirstProbe();
    await flush(10);

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(keyInput!.value).toBe("sk-edited-key");

    // Re-running Test API key now probes the edited key and surfaces its real alert.
    await act(async () => testKeyBtn!.click());
    await flush(10);

    expect(probeBodies).toEqual([
      { provider: "openrouter", apiKey: "sk-original-key" },
      { provider: "openrouter", apiKey: "sk-edited-key" },
    ]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("was not listed");
  });
});
