// @vitest-environment jsdom
import type { Me, ModelCatalogEntry } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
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
      value === 1 ? one : other,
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

import { OnboardingPage } from "./Onboarding";

const baseMe: Me = {
  userId: "user-1",
  email: "ada@example.test",
  name: "Ada",
  spaceId: "space-1",
  isDeploymentOwner: true,
  needsModel: true,
  defaultProvider: "openai-codex",
  defaultModel: "gpt-6.1-sol",
  hostCredentialProvider: null,
  hostCredentialSource: null,
  computerHost: "docker",
  canChooseHostComputer: false,
  sandboxProvider: "fake",
  avatarStyle: "robot",
  billingEnabled: false,
  ticketBoardEnabled: false,
};

const codexEntry: ModelCatalogEntry = {
  provider: "openai-codex",
  providerName: "ChatGPT",
  id: "gpt-6.1-sol",
  label: "GPT-6.1 Sol",
  billing: "Subscription",
  auth: "oauth",
  signIn: "device-code",
  thinkingLevels: ["low", "medium", "high"],
};

const deepseekEntry: ModelCatalogEntry = {
  provider: "deepseek",
  providerName: "DeepSeek",
  id: "deepseek-chat",
  label: "DeepSeek Chat",
  billing: "API key",
  auth: "api-key",
  authHint: "API key",
  inferenceProbe: true,
};

function rpcJson(value: unknown) {
  return new Response(JSON.stringify({ json: value }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("OnboardingPage (real fetch boundary, zero internal vi.mock)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("open", () => null);
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    window.matchMedia ??= () =>
      ({
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function mount() {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={["/onboarding"]}>
          <Routes>
            <Route path="/onboarding" element={<OnboardingPage />} />
            <Route path="*" element={<div>navigated</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
  }

  it("locks the paired modelId in models/beginOAuth when pre-sign-in thinking effort changes for Codex", async () => {
    const beginOAuthPayloads: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me") return rpcJson(baseMe);
        if (path === "/rpc/models/list") return rpcJson([codexEntry]);
        if (path === "/rpc/integrationSetup/get") return rpcJson(null);
        if (path === "/rpc/spaces/list")
          return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
        if (path === "/rpc/models/beginOAuth") {
          const rawBody =
            input instanceof Request
              ? await input.clone().text()
              : init?.body
                ? String(init.body)
                : "{}";
          const parsed = JSON.parse(rawBody || "{}");
          beginOAuthPayloads.push(parsed.json ?? parsed);
          return rpcJson({
            provider: "openai-codex",
            loginId: "login-1",
            mode: "device-code",
            verificationUri: "https://auth.example.test",
            userCode: "CODE-1234",
            expiresInSeconds: 600,
          });
        }
        if (path === "/rpc/models/completeOAuth") return rpcJson({ status: "pending" });
        return rpcJson({});
      }),
    );

    mount();
    await flush();

    // Change pre-sign-in thinking effort to "High", which must lock the paired modelId on beginOAuth.
    const thinkingTrigger = container.querySelector<HTMLButtonElement>('[aria-label="Thinking"]');
    expect(thinkingTrigger).not.toBeNull();
    await act(async () => thinkingTrigger!.click());
    await flush();
    const highOpt = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.trim() === "High",
    ) as HTMLElement | undefined;
    expect(highOpt).toBeDefined();
    await act(async () => highOpt!.click());
    await flush();

    const signInBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Sign in"),
    );
    expect(signInBtn).toBeDefined();
    await act(async () => signInBtn!.click());
    await flush();

    expect(beginOAuthPayloads).toHaveLength(1);
    expect(beginOAuthPayloads[0]).toMatchObject({
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
    });
  });

  it("clears the API key and shows the timeout warning when models/connect returns inferenceStatus=timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me")
          return rpcJson({ ...baseMe, defaultProvider: "deepseek", defaultModel: "deepseek-chat" });
        if (path === "/rpc/models/list") return rpcJson([deepseekEntry]);
        if (path === "/rpc/integrationSetup/get") return rpcJson(null);
        if (path === "/rpc/spaces/list")
          return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
        if (path === "/rpc/models/connect") {
          return rpcJson({
            id: "cred-ds",
            provider: "deepseek",
            label: "DeepSeek",
            modelId: "deepseek-chat",
            authKind: "api-key",
            hasKey: true,
            isDefault: true,
            connectionRevision: 1,
            inferenceStatus: "timeout",
          });
        }
        return rpcJson({});
      }),
    );

    mount();
    await flush();

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(keyInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(keyInput, "sk-timeout-onboarding-key");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue" || b.textContent?.trim() === "Save",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => saveBtn!.click());
    await flush();

    expect(container.textContent).toContain("The model test timed out.");
    const afterInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(afterInput?.value ?? "").toBe("");
  });
});
