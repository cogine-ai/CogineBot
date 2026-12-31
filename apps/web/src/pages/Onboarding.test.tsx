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

  it("clears the entered API key when switching to another provider during onboarding", async () => {
    const anthropicEntry: ModelCatalogEntry = {
      provider: "anthropic",
      providerName: "Anthropic",
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      billing: "API key",
      auth: "api-key",
      authHint: "API key",
      inferenceProbe: true,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me")
          return rpcJson({ ...baseMe, defaultProvider: "deepseek", defaultModel: "deepseek-chat" });
        if (path === "/rpc/models/list") return rpcJson([deepseekEntry, anthropicEntry]);
        if (path === "/rpc/integrationSetup/get") return rpcJson(null);
        if (path === "/rpc/spaces/list")
          return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
        return rpcJson({});
      }),
    );

    mount();
    await flush();

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(keyInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const continueBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue",
    ) as HTMLButtonElement | undefined;
    expect(continueBtn?.disabled).toBe(true);
    // Whitespace-only API key must keep Continue disabled.
    act(() => {
      setter.call(keyInput!, "   ");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(continueBtn?.disabled).toBe(true);

    act(() => {
      setter.call(keyInput!, "sk-deepseek-secret-only");
      keyInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(keyInput!.value).toBe("sk-deepseek-secret-only");
    expect(continueBtn?.disabled).toBe(false);

    // Switch provider from DeepSeek to Anthropic; the previous provider's API key MUST be wiped.
    const providerTrigger = container.querySelector<HTMLButtonElement>('[role="combobox"]');
    expect(providerTrigger).not.toBeNull();
    await act(async () => providerTrigger!.click());
    await flush();
    const anthropicOption = [...document.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes("Anthropic"),
    ) as HTMLElement | undefined;
    expect(anthropicOption).toBeDefined();
    await act(async () => anthropicOption!.click());
    await flush();

    const nextKeyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(nextKeyInput).not.toBeNull();
    expect(nextKeyInput!.value).toBe("");
  });

  it("auto-skips model and integration setup when needsModel is false and creates Chief with onboarding spawnKey", async () => {
    const createPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me") return rpcJson({ ...baseMe, needsModel: false });
        if (path === "/rpc/models/list") return rpcJson([deepseekEntry]);
        if (path === "/rpc/integrationSetup/get") {
          return rpcJson({
            canConfigure: false,
            needsSetup: false,
            webUrl: "https://example.test/integrations/setup",
            providers: [],
          });
        }
        if (path === "/rpc/mcp/servers/localT3Setup") return rpcJson(null);
        if (path === "/rpc/spaces/list")
          return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
        if (path === "/rpc/bots/list") return rpcJson([]);
        if (path === "/rpc/bots/create") {
          const raw =
            input instanceof Request
              ? await input.clone().text()
              : init?.body
                ? String(init.body)
                : "{}";
          const parsed = JSON.parse(raw || "{}") as { json?: Record<string, unknown> };
          createPayloads.push(parsed.json ?? parsed);
          return rpcJson({ id: "bot-chief-1", name: "Chief" });
        }
        return rpcJson({});
      }),
    );

    mount();
    await flush();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    expect(createPayloads).toHaveLength(1);
    expect(createPayloads[0]).toMatchObject({
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      spawnKey: "onboarding:first",
    });
    expect(container.textContent).toContain("navigated");
  });

  it.each(["empty", "failed"] as const)(
    "stays on the model setup step with Skip enabled when models/list is %s",
    async (mode) => {
      let botCreateCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const path = new URL(url, "http://localhost").pathname;
          if (path === "/rpc/me") return rpcJson({ ...baseMe, needsModel: true });
          if (path === "/rpc/models/list") {
            return mode === "failed"
              ? new Response(
                  JSON.stringify({
                    json: {
                      defined: false,
                      code: "INTERNAL_SERVER_ERROR",
                      status: 500,
                      message: "Catalog unavailable",
                    },
                  }),
                  { status: 500, headers: { "content-type": "application/json" } },
                )
              : rpcJson([]);
          }
          if (path === "/rpc/integrationSetup/get") return rpcJson(null);
          if (path === "/rpc/spaces/list")
            return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
          if (path === "/rpc/bots/create") {
            botCreateCalls += 1;
            return rpcJson({ id: "bot-should-not-create" });
          }
          return rpcJson({});
        }),
      );

      mount();
      await flush();

      expect(container.textContent).toContain("Connect a model");
      const continueBtn = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Continue",
      ) as HTMLButtonElement | undefined;
      const skipBtn = [...container.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === "Skip",
      ) as HTMLButtonElement | undefined;
      expect(continueBtn?.disabled).toBe(true);
      expect(skipBtn?.disabled).toBe(false);
      expect(botCreateCalls).toBe(0);
    },
  );

  it("discards an in-flight OpenAI-compatible Find models probe when Model id is edited mid-flight and preserves manual mode", async () => {
    const compatibleEntry: ModelCatalogEntry = {
      provider: "openai-compatible",
      providerName: "OpenAI-compatible",
      id: "custom",
      label: "Custom model",
      billing: "Your server",
      auth: "api-key",
      authHint: "Custom server",
      placeholder: true,
    };
    let releaseFirstProbe!: () => void;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });
    let firstProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      firstProbeStarted = resolve;
    });
    let probeCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url, "http://localhost").pathname;
        if (path === "/rpc/me")
          return rpcJson({
            ...baseMe,
            needsModel: true,
            defaultProvider: "openai-compatible",
            defaultModel: "custom",
          });
        if (path === "/rpc/models/list") return rpcJson([compatibleEntry]);
        if (path === "/rpc/integrationSetup/get") return rpcJson(null);
        if (path === "/rpc/spaces/list")
          return rpcJson({ spaces: [{ id: "space-1", name: "Personal", hasContent: false }] });
        if (path === "/rpc/models/probeOpenAiCompatible") {
          probeCalls += 1;
          if (probeCalls === 1) {
            firstProbeStarted();
            await firstProbeGate;
          }
          return rpcJson({ models: ["listed-model"] });
        }
        return rpcJson({});
      }),
    );

    mount();
    await flush();

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const findInputByLabel = (labelText: string) => {
      const label = [...container.querySelectorAll("label")].find((el) =>
        el.textContent?.includes(labelText),
      );
      const id = label?.getAttribute("for");
      return id
        ? container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)
        : container.querySelector<HTMLInputElement>(`input[aria-label="${labelText}"]`);
    };
    const urlInput = findInputByLabel("OpenAI-compatible server URL");
    expect(urlInput).not.toBeNull();
    act(() => {
      setter.call(urlInput!, "http://127.0.0.1:8090/v1");
      urlInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const modelInput = findInputByLabel("Model id");
    expect(modelInput).not.toBeNull();
    act(() => {
      setter.call(modelInput!, "missing-model");
      modelInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();

    const findBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Find models",
    ) as HTMLButtonElement | undefined;
    expect(findBtn).toBeDefined();

    // Start Find models probe, then edit Model id while the probe is still pending.
    act(() => {
      findBtn!.click();
    });
    await probeStarted;

    act(() => {
      setter.call(modelInput!, "missing-model-edited");
      modelInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();

    // Resolve the superseded probe; stale missing-model alert MUST NOT render and manual input stays intact.
    releaseFirstProbe();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(modelInput!.value).toBe("missing-model-edited");

    // Re-probing with the edited model id now surfaces the fresh alert for the current model id.
    await act(async () => findBtn!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Model "missing-model-edited" was not listed.',
    );
  });
});
