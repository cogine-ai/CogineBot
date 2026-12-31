// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type {
  ApprovalModelDefaults,
  ModelApiProtocol,
  ModelBackupChoice,
  ModelCredential,
  ModelCredentialReference,
} from "@rakazo/contracts";
import type * as UiWeb from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const models = vi.hoisted(() => ({
  list: vi.fn(),
  defaults: vi.fn(),
  thinkingDefaults: vi.fn(),
  updateDefaults: vi.fn(),
  setAccountDefault: vi.fn(),
  updateThinkingDefaults: vi.fn(),
  references: vi.fn<() => Promise<{ references: ModelCredentialReference[] }>>(async () => ({
    references: [],
  })),
  backups: vi.fn<() => Promise<ModelBackupChoice[]>>(async () => []),
  setBackups: vi.fn(async () => ({ ok: true })),
  credentials: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  setDefault: vi.fn(),
  saveModelSettings: vi.fn(),
  probeCatalog: vi.fn(),
  probeInference: vi.fn(),
  probeOpenAiCompatible: vi.fn(),
  beginOAuth: vi.fn(),
  chatgptProfiles: vi.fn(),
  cancelOAuth: vi.fn(),
  completeOAuth: vi.fn(),
  finishOAuth: vi.fn(),
  submitOAuthCode: vi.fn(),
}));

const autoReview = vi.hoisted(() => ({
  modelDefaults: vi.fn(
    async (): Promise<ApprovalModelDefaults> => ({
      account: { value: { model: null, backups: [] }, revision: 0 },
      space: { model: null, revision: 0, overridesAccount: false },
      effective: {
        model: null,
        revision: 0,
        source: "system",
        missing: [],
        unsupportedThinking: [],
        version: "a".repeat(64),
      },
      choices: [],
      followingSpaces: [],
    }),
  ),
  modelOptions: vi.fn(async () => []),
  setModel: vi.fn(),
}));

const scope = vi.hoisted(() => ({ generation: 0, spaceId: "space-1" }));

vi.mock("../lib/rpc", () => {
  const client = { models, autoReview, me: vi.fn() };
  return {
    currentSpaceSelectionGeneration: () => scope.generation,
    rpcRecoveryScopeKey: () => JSON.stringify([scope.generation, scope.spaceId]),
    selectedSpaceId: () => scope.spaceId,
    rpc: client,
    createSpaceRpc: () => client,
  };
});
vi.mock("../lib/localized-provider-hint", () => ({
  localizedProviderHint: () => "API key",
}));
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
  plural: (value: number, forms: { one?: string; other: string }) =>
    (value === 1 && forms.one ? forms.one : forms.other).replace("#", String(value)),
}));
vi.mock("@rakazo/ui-web", async () => {
  const { ModelSettingsFields, Spinner, Popover, PopoverTrigger, PopoverContent } =
    await vi.importActual<typeof UiWeb>("@rakazo/ui-web");
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    AlertDialogAction: ({
      children,
      onClick,
      disabled,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogCancel: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
    Button: ({
      children,
      onClick,
      disabled,
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button type="button" disabled={disabled} onClick={onClick} {...props}>
        {children}
      </button>
    ),
    Dialog: Pass,
    DialogClose: Pass,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
    }: {
      checked: boolean;
      disabled?: boolean;
      onCheckedChange: (value: boolean) => void;
    }) => (
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    ),
    Label: Pass,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    ModelThinkingOptions: Pass,
    ModelSettingsFields,
    Popover,
    PopoverTrigger,
    PopoverContent,
    Spinner,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: ComponentProps<"input"> & { onCheckedChange: (value: boolean) => void }) => (
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
        {...props}
      />
    ),
    NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
    NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
  };
});

import { rpc } from "../lib/rpc";
import { ModelSettingsOverlay } from "./ModelSettingsOverlay";

const STORED_PLACEHOLDER = "Paste a replacement key";
const deepseekEntry = {
  provider: "deepseek",
  providerName: "DeepSeek",
  id: "deepseek-chat",
  label: "DeepSeek Chat",
  billing: "API key",
  auth: "api-key" as const,
  authHint: "API key",
};
const compatibleEntry = {
  provider: "openai-compatible",
  providerName: "OpenAI-compatible",
  id: "custom",
  label: "Custom model",
  billing: "Your server",
  auth: "api-key" as const,
  authHint: "Custom server",
  placeholder: true,
};

function account(provider: string, modelId: string) {
  return {
    userId: "user-1",
    email: "ada@example.test",
    name: "Ada",
    spaceId: "space-1",
    isDeploymentOwner: false,
    needsModel: false,
    defaultProvider: provider,
    defaultModel: modelId,
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: "docker",
    avatarStyle: "robot" as const,
    billingEnabled: false,
    ticketBoardEnabled: false,
  };
}

function buttons(container: HTMLElement, text: string) {
  const found = [...container.querySelectorAll("button")].filter((entry) =>
    entry.textContent?.includes(text),
  );
  if (found.length === 0) throw new Error(`Missing button: ${text}`);
  return found;
}

function keyField(container: HTMLElement) {
  const input = container.querySelector("#model-api-key");
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing API key field");
  return input;
}

function compatibleKeyField(container: HTMLElement) {
  const input = [...container.querySelectorAll("input")].find(
    (entry) => entry.getAttribute("aria-label") === "API key",
  );
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing compatible API key field");
  return input;
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function blur(input: HTMLInputElement) {
  await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
}

async function renderSettings(
  localOwner = false,
  start: "default" | "main" | "backups" = "default",
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let subpage: { title: string; back: () => void } | null = null;
  await act(async () => {
    root.render(
      <ModelSettingsOverlay
        embedded
        localOwner={localOwner}
        onClose={() => undefined}
        onSubpageChange={(next) => {
          subpage = next;
        }}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  const openProvider = async (id: string) => {
    if (subpage) await act(async () => subpage?.back());
    const row = () =>
      container.querySelector<HTMLButtonElement>(`[data-testid="model-provider-${id}"]`);
    if (!row()) await act(async () => buttons(container, "Add provider")[0]?.click());
    if (!row()) throw new Error(`Missing provider: ${id}`);
    await act(async () => row()?.click());
    const disclosure = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Replace",
    );
    if (disclosure) await act(async () => disclosure.click());
  };
  if (start === "backups") {
    await act(async () => buttons(container, "Backup models")[0]?.click());
  } else if (start === "default" && !localOwner) {
    const me = await vi.mocked(rpc.me).mock.results[0]?.value;
    const entries = await models.list.mock.results[0]?.value;
    if (entries?.length) {
      const provider =
        entries.find((entry: typeof deepseekEntry) => entry.provider === me?.defaultProvider)
          ?.provider ?? entries[0].provider;
      await openProvider(provider);
    }
  }
  return {
    container,
    openProvider,
    async openBackups() {
      if (subpage) await act(async () => subpage?.back());
      await act(async () => buttons(container, "Backup models")[0]!.click());
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  Element.prototype.scrollTo = vi.fn();
  scope.generation = 0;
  scope.spaceId = "space-1";
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  const settings = {
    account: { value: null, revision: 0 },
    space: { value: false, revision: 0 },
    effective: { choice: null, source: "system", unavailable: null },
    choices: [],
    followingSpaces: [{ id: "space-1", name: "Fixture space" }],
  };
  models.defaults.mockReset().mockResolvedValue(settings);
  models.thinkingDefaults.mockReset().mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: null, revision: 0 },
    effective: { level: null, source: "system", unsupported: false },
    binding: null,
    levels: [],
    followsAccount: true,
    followingSpaces: [],
  });
  models.setAccountDefault.mockReset();
  models.updateDefaults.mockReset();
  models.updateThinkingDefaults.mockReset();
  models.references.mockResolvedValue({ references: [] });
  models.probeCatalog.mockReset().mockResolvedValue({ models: [] });
  models.probeOpenAiCompatible.mockReset().mockResolvedValue({ models: [] });
  models.setDefault.mockReset().mockResolvedValue(undefined);
  models.saveModelSettings.mockReset().mockResolvedValue({ ok: true });
  models.list.mockResolvedValue([deepseekEntry]);
  models.credentials.mockReset().mockResolvedValue([]);
  models.connect.mockReset().mockResolvedValue({ id: "cred-saved", connectionRevision: 1 });
  models.backups.mockReset().mockResolvedValue([]);
  models.setBackups.mockReset().mockResolvedValue({ ok: true });
  models.disconnect.mockResolvedValue(undefined);
  models.cancelOAuth.mockResolvedValue({ ok: true });
  models.chatgptProfiles.mockResolvedValue([]);
});

it("keeps account defaults out of host-authorized desktop model settings", async () => {
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    defaultModelCredentialId: null,
    defaultModelUnavailable: null,
  });
  const { container, unmount } = await renderSettings(true);
  try {
    expect(container.querySelector('[aria-label="Model defaults"]')).toBeNull();
    expect(models.defaults).not.toHaveBeenCalled();
  } finally {
    await unmount();
  }
});

it.each([
  { provider: "openai", newRegistration: false },
  { provider: "chatgpt-plan", newRegistration: false },
  { provider: "chatgpt-plan", newRegistration: true },
])(
  "starts a first $provider authorization without a stored credential (new account: $newRegistration)",
  async ({ provider, newRegistration }) => {
    models.list.mockResolvedValue([
      {
        provider,
        providerName: "Subscription provider",
        id: "subscription-model",
        label: "Subscription model",
        billing: "Subscription",
        auth: "oauth",
        signIn: "auth-url",
        oauthLabel: "Continue with subscription",
      },
    ]);
    vi.mocked(rpc.me).mockResolvedValue(account(provider, "subscription-model"));
    models.credentials.mockResolvedValue([]);
    if (newRegistration)
      models.chatgptProfiles.mockResolvedValue([
        { id: "existing-profile", label: "Existing account", status: "registered" },
      ]);
    models.beginOAuth.mockResolvedValue({
      loginId: "first-subscription-login",
      provider,
      mode: "auth-url",
      callbackTransport: "desktop",
      verificationUri: "https://signin.example.test/authorize?state=first-sign-in",
      expiresInSeconds: 60,
    });
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const view = await renderSettings();
    try {
      await act(async () =>
        buttons(
          view.container,
          newRegistration
            ? "Add account"
            : provider === "chatgpt-plan"
              ? "Continue with ChatGPT"
              : "Sign in",
        )[0]?.click(),
      );
      expect(models.beginOAuth).toHaveBeenCalledOnce();
      expect(models.beginOAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          provider,
          modelId: provider === "chatgpt-plan" ? undefined : "subscription-model",
          ...(provider === "chatgpt-plan" ? { newRegistration, registrationId: undefined } : {}),
        }),
        expect.anything(),
      );
      expect(view.container.textContent).not.toContain("Could not start sign-in");
      expect(models.connect).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      open.mockRestore();
    }
  },
);

it.each([true, false])(
  "reconnects a saved ChatGPT account without carrying another account's model (placeholder: %s)",
  async (placeholder) => {
    const entry = {
      provider: "chatgpt-plan",
      providerName: "ChatGPT Plan",
      id: placeholder ? "chatgpt-plan" : "old-account-model",
      label: "ChatGPT Plan",
      billing: "ChatGPT plan",
      auth: "oauth" as const,
      signIn: "auth-url" as const,
      oauthLabel: "Continue with ChatGPT",
      placeholder,
    };
    models.list.mockResolvedValue([entry]);
    vi.mocked(rpc.me).mockResolvedValue(account("chatgpt-plan", entry.id));
    models.chatgptProfiles.mockResolvedValue([
      { id: "personal", label: "Personal", status: "signed-out" },
      { id: "work", label: "Work", status: "registered" },
    ]);
    models.beginOAuth.mockResolvedValue({
      loginId: "chatgpt-login",
      provider: "chatgpt-plan",
      mode: "auth-url",
      callbackTransport: "desktop",
      verificationUri: "https://auth.openai.com/api/accounts/authorize?state=test-state",
      expiresInSeconds: 600,
    });
    vi.spyOn(window, "open").mockReturnValue({} as Window);
    const view = await renderSettings();
    try {
      const usage = view.container.querySelector('a[href="https://chatgpt.com/settings/usage"]');
      expect(usage?.textContent).toBe("Manage usage");
      const picker = view.container.querySelector('select[aria-label="ChatGPT account"]');
      expect(picker).toBeInstanceOf(HTMLSelectElement);
      await act(async () => {
        (picker as HTMLSelectElement).value = "work";
        picker?.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => buttons(view.container, "Continue with ChatGPT")[0]?.click());
      expect(models.beginOAuth).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "chatgpt-plan",
          registrationId: "work",
          newRegistration: false,
          modelId: undefined,
        }),
        expect.anything(),
      );
      await act(async () => buttons(view.container, "Cancel")[0]?.click());
      await act(async () => buttons(view.container, "Add account")[0]?.click());
      expect(models.beginOAuth).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "chatgpt-plan",
          registrationId: undefined,
          newRegistration: true,
        }),
        expect.anything(),
      );
    } finally {
      await view.unmount();
      vi.restoreAllMocks();
    }
  },
);

it("keeps other providers available while a failed account lookup blocks new ChatGPT authorization", async () => {
  models.list.mockResolvedValue([
    deepseekEntry,
    {
      provider: "chatgpt-plan",
      providerName: "ChatGPT",
      id: "chatgpt-plan",
      label: "ChatGPT",
      billing: "ChatGPT plan",
      auth: "oauth",
      signIn: "auth-url",
      oauthLabel: "Continue with ChatGPT",
      placeholder: true,
    },
  ]);
  models.chatgptProfiles.mockRejectedValue(new Error("Accounts temporarily unavailable"));
  const view = await renderSettings();
  try {
    expect(keyField(view.container)).toBeInstanceOf(HTMLInputElement);
    await view.openProvider("chatgpt-plan");
    expect(view.container.textContent).toContain("Could not load ChatGPT accounts");
    expect(buttons(view.container, "Continue with ChatGPT")[0]?.disabled).toBe(true);
    expect(models.beginOAuth).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it("keeps ChatGPT usage settings available when an inherited connection disclosure is closed", async () => {
  models.list.mockResolvedValue([
    {
      provider: "chatgpt-plan",
      providerName: "ChatGPT",
      id: "plan-model",
      label: "Plan model",
      billing: "ChatGPT plan",
      auth: "oauth",
      signIn: "auth-url",
      oauthLabel: "Continue with ChatGPT",
    },
  ]);
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("chatgpt-plan", "plan-model"),
    hostCredentialProvider: "chatgpt-plan",
  });
  const view = await renderSettings();
  try {
    const usage = view.container.querySelector('a[href="https://chatgpt.com/settings/usage"]');
    expect(usage?.textContent).toBe("Manage usage");
    expect(usage?.closest("details")).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("reports local disconnect when remote ChatGPT revocation could not be confirmed", async () => {
  models.list.mockResolvedValue([
    {
      provider: "chatgpt-plan",
      providerName: "ChatGPT",
      id: "plan-model",
      label: "Plan model",
      billing: "ChatGPT plan",
      auth: "oauth",
      signIn: "auth-url",
      oauthLabel: "Continue with ChatGPT",
    },
  ]);
  vi.mocked(rpc.me).mockResolvedValue(account("chatgpt-plan", "plan-model"));
  models.credentials.mockResolvedValue([
    {
      id: "credential-plan",
      provider: "chatgpt-plan",
      label: "ChatGPT",
      hasKey: false,
      isDefault: true,
      modelId: "plan-model",
      authKind: "oauth",
    },
  ]);
  models.disconnect.mockResolvedValue({ ok: true, remoteRevocationConfirmed: false });
  const view = await renderSettings();
  for (const element of view.container.querySelectorAll<HTMLElement>("div"))
    element.scrollTo = vi.fn();
  try {
    expect(
      view.container.querySelector('a[href="https://chatgpt.com/settings/usage"]')?.textContent,
    ).toBe("Manage usage");
    await act(async () => buttons(view.container, "Disconnect")[0]?.click());
    await act(async () => buttons(view.container, "Disconnect").at(-1)?.click());
    expect(models.disconnect).toHaveBeenCalledWith(
      { provider: "chatgpt-plan", credentialId: "credential-plan", expectedRevision: undefined },
      expect.objectContaining({ context: { spaceId: "space-1" } }),
    );
    expect(view.container.textContent).toContain(
      "Disconnected locally. Remote revocation was not confirmed",
    );
  } finally {
    await view.unmount();
  }
});

it.each([
  { provider: "opencode-go", providerName: "OpenCode Go", buttonLabel: "Sign in with OpenCode Go" },
  { provider: "opencode", providerName: "OpenCode Zen", buttonLabel: "Sign in with OpenCode" },
])(
  "offers device-code sign-in alongside API key for $provider",
  async ({ provider, providerName, buttonLabel }) => {
    models.list.mockResolvedValue([
      {
        provider,
        providerName,
        id: "glm-5.3",
        label: "GLM-5.3",
        billing: "",
        auth: "both",
        signIn: "device-code",
        oauthLabel: buttonLabel,
        authHint: `${providerName} / key`,
        subscription: provider === "opencode-go",
      },
    ]);
    vi.mocked(rpc.me).mockResolvedValue(account(provider, "glm-5.3"));
    models.credentials.mockResolvedValue([]);
    models.beginOAuth.mockResolvedValue({
      loginId: `${provider}-login`,
      provider,
      mode: "device-code",
      verificationUri:
        "https://opencode.ai/console/device?user_code=FAKE-OC&client_id=opencode-cli",
      userCode: "FAKE-OC",
      expiresInSeconds: 600,
    });
    models.completeOAuth.mockResolvedValue({ status: "pending" });
    models.cancelOAuth.mockResolvedValue({ ok: true });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const view = await renderSettings();
    try {
      expect(buttons(view.container, buttonLabel)).toHaveLength(1);
      expect(view.container.textContent).toContain("Or connect an API key");
      await act(async () => buttons(view.container, buttonLabel)[0]?.click());
      expect(models.beginOAuth).toHaveBeenCalledWith(
        expect.objectContaining({ provider, modelId: "glm-5.3" }),
        expect.anything(),
      );
      expect(view.container.textContent).toContain("FAKE-OC");
      expect(
        view.container.querySelector(
          'a[href="https://opencode.ai/console/device?user_code=FAKE-OC&client_id=opencode-cli"]',
        ),
      ).not.toBeNull();
    } finally {
      await view.unmount();
      open.mockRestore();
    }
  },
);

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

it("chooses across connections from the defaults section and searches older models by provider", async () => {
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  const entries = [
    { ...deepseekEntry, id: "saved", label: "Saved", releaseDate: "2025-03-01" },
    { ...deepseekEntry, id: "recent", label: "Recent", releaseDate: "2026-11-01" },
    {
      ...deepseekEntry,
      provider: "openai",
      providerName: "OpenAI",
      id: "new",
      label: "New",
      releaseDate: "2026-12-01",
    },
    {
      ...deepseekEntry,
      provider: "openai",
      providerName: "OpenAI",
      id: "old",
      label: "Old",
      releaseDate: "2025-01-01",
    },
  ];
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "saved"),
    defaultModelCredentialId: "first",
    defaultModelUnavailable: null,
  });
  models.list.mockResolvedValue(entries);
  models.credentials.mockResolvedValue([
    {
      id: "first",
      provider: "deepseek",
      label: "DeepSeek",
      hasKey: true,
      connectionRevision: 1,
      modelId: "saved",
    },
    {
      id: "second",
      provider: "openai",
      label: "Personal",
      hasKey: true,
      connectionRevision: 3,
      modelId: "new",
    },
  ]);
  const view = await renderSettings(false, "main");
  const ids = () =>
    [...view.container.querySelectorAll<HTMLElement>("[data-model-id]")].map(
      (row) => row.dataset.modelId,
    );
  try {
    const picker = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Default model"]',
    );
    expect(picker?.textContent).toContain("Saved");
    await act(async () => picker!.click());
    expect(ids()).toEqual(["new", "recent", "saved"]);
    const search = field(view.container, "Search 4 models");
    await typeInto(search, "OpenAI");
    expect(ids()).toEqual(["new", "old"]);
    await typeInto(search, "personal");
    expect(ids()).toEqual(["new", "old"]);
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('[data-model-id="old"]')!.click(),
    );
    expect(view.container.textContent).toContain("Change my default model?");
    expect(models.setAccountDefault).not.toHaveBeenCalled();
    await act(async () => buttons(view.container, "Cancel")[0]!.click());
    expect(models.setDefault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await view.unmount();
  }
});

it("searches the entire test model list without changing defaults or sending a probe", async () => {
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  models.list.mockResolvedValue(
    [
      ["deepseek-chat", "2025-02-20"],
      ["undated"],
      ["older", "2025-09-05"],
      ["recent", "2026-09-01"],
      ["new", "2026-12-02"],
    ].map(([id, releaseDate]) => ({
      ...deepseekEntry,
      id,
      label: id,
      releaseDate,
      catalogProbe: true,
    })),
  );
  const view = await renderSettings();
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Model to test"]',
    );
    expect(trigger?.value).toBe("deepseek-chat");
    await act(async () => trigger!.click());
    const popup = document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
    const rows = () =>
      [...popup.querySelectorAll<HTMLElement>("[data-model-id]")].map((row) => row.dataset.modelId);
    expect(rows()).toEqual(["new", "recent", "deepseek-chat"]);
    expect(popup.querySelector("time")?.textContent).toBe("2026-12-02");
    const search = field(popup, "Search 5 models");
    await typeInto(search, "absent");
    expect(popup.textContent).toContain("No matching models");
    await typeInto(search, "undated");
    expect(rows()).toEqual(["undated"]);
    expect(popup.textContent).toContain("Release date unknown");
    await typeInto(search, "");
    await act(async () => buttons(popup, "Show more")[0]!.click());
    expect(rows()).toEqual(["new", "recent", "older", "deepseek-chat", "undated"]);
    await act(async () =>
      popup.querySelector<HTMLButtonElement>('[data-model-id="older"]')!.click(),
    );
    expect(trigger?.value).toBe("older");
    expect(models.probeCatalog).not.toHaveBeenCalled();
    expect(models.connect).not.toHaveBeenCalled();
    expect(models.setDefault).not.toHaveBeenCalled();
    expect(models.setAccountDefault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await view.unmount();
  }
});

it("shows recent models first without changing the default and searches folded models", async () => {
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "saved"),
    defaultModelCredentialId: "connection",
    defaultModelUnavailable: null,
  });
  models.list.mockResolvedValue(
    [
      ["saved", "2025-02-20"],
      ["missing"],
      ["previous", "2026-10-22"],
      ["older", "2025-09-05"],
      ["newest", "2026-12-02"],
    ].map(([id, releaseDate]) => ({ ...deepseekEntry, id, label: id, releaseDate })),
  );
  models.credentials.mockResolvedValue([
    {
      id: "connection",
      provider: "deepseek",
      label: "DeepSeek",
      hasKey: true,
      isDefault: true,
      connectionRevision: 2,
      modelId: "saved",
    },
  ]);
  const view = await renderSettings();
  const rows = () =>
    [...view.container.querySelectorAll<HTMLElement>("[data-model-id]")].map(
      (row) => row.dataset.modelId,
    );
  try {
    const limits = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Model for limits"]',
    );
    expect(limits?.value).toBe("saved");
    expect(rows()).toEqual(["newest", "previous", "saved"]);
    expect(
      view.container.querySelector('[data-model-id="saved"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    await act(async () => buttons(view.container, "Show more")[0]!.click());
    expect(rows()).toEqual(["newest", "previous", "older", "saved", "missing"]);
    expect(view.container.textContent).toContain("Release date unknown");
    await act(async () => buttons(view.container, "Show less")[0]!.click());
    const search = field(view.container, "Search 5 models");
    await typeInto(search, "missing");
    expect(rows()).toEqual(["missing"]);
    await typeInto(search, "   ");
    expect(rows()).toEqual(["newest", "previous", "saved"]);
    expect(models.setAccountDefault).not.toHaveBeenCalled();
    expect(models.setDefault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await view.unmount();
  }
});

it("shows a stored BYOK key when provider settings reopen", async () => {
  models.credentials.mockResolvedValue([
    {
      id: "cred-deepseek",
      provider: "deepseek",
      label: "DeepSeek",
      hasKey: true,
      isDefault: true,
      connectionRevision: 1,
      modelId: "deepseek-chat",
    },
  ]);

  const view = await renderSettings();
  try {
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(STORED_PLACEHOLDER);
    expect(input.type).toBe("password");
    expect(view.container.textContent).not.toContain("sk-");

    await typeInto(input, "sk-replacement-key");
    expect(keyField(view.container).value).toBe("sk-replacement-key");

    await typeInto(keyField(view.container), "");
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    await typeInto(keyField(view.container), "sk-replacement-key");
    await act(async () => {
      buttons(view.container, "Replace API key")[0]?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "deepseek", apiKey: "sk-replacement-key" }),
      { context: { spaceId: "space-1" } },
    );
    expect(view.container.querySelector("#model-api-key")).toBeNull();
    await act(async () => buttons(view.container, "Replace")[0]?.click());
    expect(keyField(view.container).value).toBe("");
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);

    models.credentials.mockResolvedValue([]);
    await act(async () => {
      buttons(view.container, "Disconnect")[0]?.click();
    });
    const confirm = buttons(view.container, "Disconnect");
    await act(async () => {
      confirm[confirm.length - 1]?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(models.disconnect).toHaveBeenCalledWith(
      { provider: "deepseek", credentialId: "cred-deepseek", expectedRevision: 1 },
      { context: { spaceId: "space-1" } },
    );
    expect(view.container.querySelector("#model-api-key")).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("leaves the key field empty until a key is saved", async () => {
  const view = await renderSettings();
  try {
    const input = keyField(view.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("sk-…");
    expect(view.container.textContent).not.toContain(STORED_PLACEHOLDER);
  } finally {
    await view.unmount();
  }
});

it("shows Cloudflare account and gateway fields for a new and a saved connection", async () => {
  const entry = {
    provider: "cloudflare-ai-gateway",
    providerName: "Cloudflare AI Gateway",
    id: "workers-ai/@cf/meta/llama-3.1-8b-instruct",
    label: "Llama",
    billing: "API key",
    auth: "api-key" as const,
    authHint: "API key",
  };
  vi.mocked(rpc.me).mockResolvedValue(account(entry.provider, entry.id));
  models.list.mockResolvedValue([entry]);
  models.credentials.mockResolvedValue([]);

  const fresh = await renderSettings();
  try {
    const accountId = fresh.container.querySelector("#cloudflare-account-id");
    const gatewayId = fresh.container.querySelector("#cloudflare-gateway-id");
    expect(accountId).toBeInstanceOf(HTMLInputElement);
    expect(gatewayId).toBeInstanceOf(HTMLInputElement);
    expect((accountId as HTMLInputElement).value).toBe("");
    expect((gatewayId as HTMLInputElement).value).toBe("");
    expect(fresh.container.textContent).toContain("Account ID");
    expect(fresh.container.textContent).toContain("Gateway ID");
  } finally {
    await fresh.unmount();
  }

  models.credentials.mockResolvedValue([
    {
      id: "cred-cf",
      provider: entry.provider,
      label: "Cloudflare AI Gateway",
      hasKey: true,
      isDefault: true,
      accountId: "acct1234",
      gatewayId: "gateway-1",
      modelId: entry.id,
    },
  ]);
  const saved = await renderSettings();
  try {
    expect(
      (saved.container.querySelector("#cloudflare-account-id") as HTMLInputElement).value,
    ).toBe("acct1234");
    expect(
      (saved.container.querySelector("#cloudflare-gateway-id") as HTMLInputElement).value,
    ).toBe("gateway-1");
  } finally {
    await saved.unmount();
  }
});

it("shows a stored OpenAI-compatible key and stays empty when none is saved", async () => {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "deepseek-chat"));
  models.list.mockResolvedValue([compatibleEntry]);
  models.credentials.mockResolvedValue([
    {
      id: "cred-compatible",
      provider: "openai-compatible",
      label: "DeepSeek",
      hasKey: true,
      isDefault: true,
      baseUrl: "https://api.deepseek.com/v1",
      modelId: "deepseek-chat",
    },
  ]);

  const stored = await renderSettings();
  try {
    const input = compatibleKeyField(stored.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe(STORED_PLACEHOLDER);
  } finally {
    await stored.unmount();
  }

  models.credentials.mockResolvedValue([
    {
      id: "cred-compatible",
      provider: "openai-compatible",
      label: "Local",
      hasKey: false,
      isDefault: true,
      baseUrl: "http://127.0.0.1:8000/v1",
      modelId: "local-model",
    },
  ]);
  const empty = await renderSettings();
  try {
    const input = compatibleKeyField(empty.container);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Optional");
  } finally {
    await empty.unmount();
  }
});

function compatibleConnection(
  id = "connection-a",
  baseUrl = "https://models.example.test/v1",
): ModelCredential {
  return {
    id,
    provider: "openai-compatible",
    label: "Model server",
    hasKey: true,
    isDefault: id === "connection-a",
    connectionRevision: 7,
    baseUrl,
    modelId: "model-a",
    enabledModelIds: ["model-a", "model-b"],
  };
}

function useCompatibleConnections(connections = [compatibleConnection()]) {
  vi.mocked(rpc.me).mockResolvedValue(account("openai-compatible", "model-a"));
  models.list.mockResolvedValue([compatibleEntry, deepseekEntry]);
  models.credentials.mockResolvedValue(connections);
  models.connect.mockResolvedValue(connections[0]);
}

function field(container: HTMLElement, label: string): HTMLInputElement {
  const input = container.querySelector(`input[aria-label="${label}"]`);
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input: ${label}`);
  return input;
}

function serverPicker(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Models from server"]',
  );
  if (!trigger) throw new Error("Missing server model picker");
  return trigger;
}

async function chooseServerModel(container: HTMLElement, value: string) {
  await act(async () => serverPicker(container).click());
  const option = [
    ...document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[value]'),
  ].find((row) => row.value === value);
  if (!option) throw new Error("Missing server model option");
  await act(async () => option.click());
}

function select(container: HTMLElement, label: string): HTMLSelectElement {
  const input = container.querySelector(`select[aria-label="${label}"]`);
  if (!(input instanceof HTMLSelectElement)) throw new Error(`Missing select: ${label}`);
  return input;
}

async function choose(input: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("keeps a reordered backup draft usable after this screen saves its connection", async () => {
  const connection = compatibleConnection();
  const savedConnection = { ...connection, connectionRevision: 8 };
  useCompatibleConnections([connection]);
  models.backups.mockResolvedValue([
    { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
    { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
  ]);
  models.connect.mockResolvedValue(savedConnection);
  models.credentials.mockResolvedValueOnce([connection]).mockResolvedValue([savedConnection]);
  const view = await renderSettings(false, "backups");
  try {
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[data-testid="model-backup-2"] button')
        ?.click();
    });
    await view.openProvider("openai-compatible");
    await typeInto(compatibleKeyField(view.container), "synthetic-replacement-key");
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(models.connect).toHaveBeenCalledOnce();
    await view.openBackups();
    await act(async () => buttons(view.container, "Save backups")[0]?.click());
    expect(models.setBackups).toHaveBeenCalledWith(
      [
        {
          provider: "openai-compatible",
          modelId: "model-b",
          modelCredentialId: "connection-a",
          expectedRevision: 8,
        },
        {
          provider: "openai-compatible",
          modelId: "model-a",
          modelCredentialId: "connection-a",
          expectedRevision: 8,
        },
      ],
      { context: { spaceId: "space-1" } },
    );
    expect(models.backups).toHaveBeenCalledOnce();
  } finally {
    await view.unmount();
  }
});

it("acknowledges subscription sign-in for an existing backup connection", async () => {
  const connection = {
    id: "subscription-connection",
    provider: "openai",
    label: "Subscription",
    hasKey: true,
    isDefault: true,
    modelId: "model-a",
    connectionRevision: 7,
    authKind: "oauth",
  };
  const entry = {
    provider: "openai",
    providerName: "OpenAI",
    id: "model-a",
    label: "Model A",
    billing: "Subscription",
    auth: "oauth" as const,
    signIn: "device-code" as const,
  };
  const savedConnection = { ...connection, connectionRevision: 9 };
  vi.mocked(rpc.me).mockResolvedValue(account("openai", "model-a"));
  models.list.mockResolvedValue([entry, { ...entry, id: "model-b", label: "Model B" }]);
  models.credentials.mockResolvedValueOnce([connection]).mockResolvedValue([savedConnection]);
  models.backups.mockResolvedValue([
    { provider: "openai", modelId: "model-a", modelCredentialId: connection.id },
    { provider: "openai", modelId: "model-b", modelCredentialId: connection.id },
  ]);
  models.beginOAuth.mockResolvedValue({
    loginId: "synthetic-login",
    provider: "openai",
    mode: "device-code",
    userCode: "SYNTHETIC",
    verificationUri: "https://signin.example.test/device",
    expiresInSeconds: 60,
  });
  models.completeOAuth.mockResolvedValue({ status: "ready" });
  models.finishOAuth.mockResolvedValue(savedConnection);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const view = await renderSettings(false, "backups");
  try {
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('[data-testid="model-backup-2"] button')
        ?.click();
    });
    await view.openProvider("openai");
    await act(async () => buttons(view.container, "Sign in again")[0]?.click());
    expect(models.finishOAuth).toHaveBeenCalledOnce();
    await view.openBackups();
    await act(async () => buttons(view.container, "Save backups")[0]?.click());
    expect(models.setBackups).toHaveBeenCalledWith(
      [
        {
          provider: "openai",
          modelId: "model-b",
          modelCredentialId: connection.id,
          expectedRevision: 9,
        },
        {
          provider: "openai",
          modelId: "model-a",
          modelCredentialId: connection.id,
          expectedRevision: 9,
        },
      ],
      { context: { spaceId: "space-1" } },
    );
    expect(models.backups).toHaveBeenCalledOnce();
  } finally {
    await view.unmount();
    open.mockRestore();
  }
});

it("discovers without enabling models and saves explicit enabled choices with connection identity", async () => {
  useCompatibleConnections();
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-a", "model-b", "model-c"] });
  const view = await renderSettings();
  try {
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    const checks = [
      ...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ].filter((entry) => !entry.closest("details, [data-testid=model-settings-panel]"));
    expect(checks.map((entry) => entry.checked)).toEqual([true, true, false]);
    expect(checks[0]?.disabled).toBe(true);
    await act(async () => {
      checks[2]?.click();
    });
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(models.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai-compatible",
        credentialId: "connection-a",
        expectedRevision: 7,
        modelId: "model-a",
        enabledModelIds: ["model-b", "model-c"],
      }),
      { context: { spaceId: "space-1" } },
    );
  } finally {
    await view.unmount();
  }
});

it("shows all compatible models for an empty search and keeps hidden enabled choices when filtering", async () => {
  const ids = ["model-a", "model-b", ...Array.from({ length: 9 }, (_, index) => `extra-${index}`)];
  useCompatibleConnections([{ ...compatibleConnection(), enabledModelIds: ids }]);
  const view = await renderSettings();
  const checks = () =>
    [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(
      (entry) => !entry.closest("details, [data-testid=model-settings-panel]"),
    );
  try {
    expect(checks()).toHaveLength(11);
    const search = field(view.container, "Search models");
    await typeInto(search, "extra-8");
    expect(checks()).toHaveLength(1);
    expect(checks()[0]?.checked).toBe(true);
    await typeInto(search, "   ");
    expect(checks()).toHaveLength(11);
    await typeInto(search, "extra-8");
    await act(async () => checks()[0]?.click());
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
      credentialId: "connection-a",
      expectedRevision: 7,
      modelId: "model-a",
      enabledModelIds: ids.filter((id) => id !== "model-a" && id !== "extra-8"),
    });
  } finally {
    await view.unmount();
  }
});

it("keeps canonical endpoint aliases and discards keys for actual endpoint changes", async () => {
  useCompatibleConnections();
  const view = await renderSettings();
  try {
    await typeInto(compatibleKeyField(view.container), "replacement-secret");
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://models.example.test/",
    );
    expect(compatibleKeyField(view.container).value).toBe("replacement-secret");
    await typeInto(compatibleKeyField(view.container), "");
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    expect(models.probeOpenAiCompatible).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseUrl: "https://models.example.test/",
        credentialId: "connection-a",
        expectedBaseUrl: "https://models.example.test/v1",
      }),
      { context: { spaceId: "space-1" } },
    );
    await typeInto(compatibleKeyField(view.container), "replacement-secret");
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://other.example.test/custom/v2",
    );
    expect(compatibleKeyField(view.container).value).toBe("");
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    expect(models.probeOpenAiCompatible.mock.calls.at(-1)?.[0]).not.toHaveProperty("credentialId");
    expect(models.probeOpenAiCompatible.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "expectedBaseUrl",
    );
  } finally {
    await view.unmount();
  }
});

it("edits the selected connection and creates a distinct new connection without reusing its ID", async () => {
  useCompatibleConnections([
    compatibleConnection(),
    compatibleConnection("connection-b", "https://other.example.test/v1"),
  ]);
  const view = await renderSettings();
  try {
    await choose(select(view.container, "Connection"), "connection-b");
    expect(field(view.container, "OpenAI-compatible server URL").value).toBe(
      "https://other.example.test/v1",
    );
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
      credentialId: "connection-b",
      expectedRevision: 7,
    });
    await choose(select(view.container, "Connection"), "");
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://new.example.test",
    );
    await typeInto(field(view.container, "Model id"), "manual-model");
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
      baseUrl: "https://new.example.test",
      modelId: "manual-model",
    });
    expect(models.connect.mock.calls.at(-1)?.[0]).not.toHaveProperty("credentialId");
    expect(models.connect.mock.calls.at(-1)?.[0]).not.toHaveProperty("expectedRevision");
  } finally {
    await view.unmount();
  }
});

it("retains a rejected draft and its captured revision for retry", async () => {
  useCompatibleConnections();
  models.connect.mockRejectedValue(new Error("Connection changed. Reopen settings."));
  const view = await renderSettings();
  try {
    await typeInto(compatibleKeyField(view.container), "replacement-secret");
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(view.container.textContent).toContain("Connection changed. Reopen settings.");
    expect(compatibleKeyField(view.container).value).toBe("replacement-secret");
    expect(select(view.container, "Connection").value).toBe("connection-a");
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(models.connect.mock.calls.map(([input]) => input.expectedRevision)).toEqual([7, 7]);
  } finally {
    await view.unmount();
  }
});

it.each(["space ABA", "logout"])("ignores late discovery after %s", async (change) => {
  useCompatibleConnections();
  const pending = deferred<{ models: string[] }>();
  models.probeOpenAiCompatible.mockReturnValue(pending.promise);
  const view = await renderSettings();
  try {
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    scope.generation += 2;
    if (change === "logout") scope.spaceId = "";
    await act(async () => {
      pending.resolve({ models: ["stale-result"] });
      await pending.promise;
    });
    expect(view.container.textContent).not.toContain("stale-result");
    expect(view.container.textContent).not.toContain("Found 1 model.");
    expect(serverPicker(view.container).value).toBe("model-a");
    expect(buttons(view.container, "Find models")[0]?.disabled).toBe(false);
  } finally {
    await view.unmount();
  }
});

it("ignores a late save result after an endpoint edit and preserves the new draft", async () => {
  useCompatibleConnections();
  const pending = deferred<ReturnType<typeof compatibleConnection>>();
  models.connect.mockReturnValue(pending.promise);
  const view = await renderSettings();
  try {
    await typeInto(compatibleKeyField(view.container), "first-secret");
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://new.example.test/v1",
    );
    await typeInto(compatibleKeyField(view.container), "new-secret");
    await act(async () => {
      pending.resolve(compatibleConnection());
      await pending.promise;
    });
    expect(field(view.container, "OpenAI-compatible server URL").value).toBe(
      "https://new.example.test/v1",
    );
    expect(compatibleKeyField(view.container).value).toBe("new-secret");
    expect(view.container.textContent).not.toContain("Saved.");
    expect(models.credentials).toHaveBeenCalledTimes(1);
  } finally {
    await view.unmount();
  }
});

it("lists connection impacts and prevents disconnect while a bot is pinned", async () => {
  useCompatibleConnections();
  models.references.mockResolvedValue({
    references: [
      {
        kind: "space-default",
        id: "space-1",
        name: "Workspace",
        spaceId: "space-1",
        provider: "openai-compatible",
        modelId: "model-a",
        modelCredentialId: "connection-a",
        unresolved: false,
      },
      {
        kind: "bot",
        id: "bot-1",
        name: "Research bot",
        spaceId: "space-1",
        provider: "openai-compatible",
        modelId: "model-b",
        modelCredentialId: "connection-a",
        unresolved: false,
      },
    ],
  });
  const view = await renderSettings();
  try {
    expect(view.container.textContent).toContain("Research bot");
    await act(async () => {
      buttons(view.container, "Disconnect")[0]?.click();
    });
    const confirm = buttons(view.container, "Disconnect").at(-1);
    expect(confirm?.disabled).toBe(true);
    expect(view.container.textContent).toContain(
      "Choose another model for these items before disconnecting.",
    );
    expect(models.disconnect).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "saves the exact connection with space override %s from the shared picker %s",
  async (spaceOnly, fromPicker) => {
    useCompatibleConnections();
    const snapshot = {
      account: { value: null, revision: 0 },
      space: { value: spaceOnly, revision: 1 },
      effective: {
        choice: { provider: "openai-compatible", modelId: "model-a" },
        source: "space",
        unavailable: null,
      },
      choices: [],
      followingSpaces: [{ id: "space-1", name: "Fixture space" }],
    };
    models.defaults.mockResolvedValue(snapshot);
    models.setAccountDefault.mockResolvedValue({ status: "updated", settings: snapshot });
    const view = await renderSettings(false, "main");
    try {
      const picker = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Default model"]',
      );
      expect(picker).not.toBeNull();
      if (fromPicker) await act(async () => picker!.click());
      else await view.openProvider("openai-compatible");
      const modelB = view.container.querySelector<HTMLButtonElement>('[data-model-id="model-b"]')!;
      await act(async () => modelB.click());
      if (!spaceOnly) {
        expect(models.setAccountDefault).not.toHaveBeenCalled();
        expect(view.container.textContent).toContain("Change my default model?");
        await act(async () =>
          [...view.container.querySelectorAll("button")]
            .find((entry) => entry.textContent === "Change")!
            .click(),
        );
      } else {
        expect(view.container.textContent).not.toContain("Change my default model?");
      }
      const binding = {
        provider: "openai-compatible",
        modelId: "model-b",
        modelCredentialId: "connection-a",
        expectedRevision: 7,
      };
      if (spaceOnly) {
        expect(models.setDefault.mock.calls[0]?.[0]).toMatchObject({
          ...binding,
          expectedSpaceOverrideRevision: 1,
        });
        expect(models.setAccountDefault).not.toHaveBeenCalled();
      } else {
        expect(models.setAccountDefault.mock.calls[0]?.[0]).toMatchObject({
          ...binding,
          expectedAccountRevision: 0,
          expectedSpaceRevision: 1,
          followingSpaceIds: ["space-1"],
        });
        expect(models.setDefault).not.toHaveBeenCalled();
      }
    } finally {
      await view.unmount();
    }
  },
);

it("resets discovery on a connection change and ignores the previous connection's response", async () => {
  useCompatibleConnections([
    compatibleConnection(),
    compatibleConnection("connection-b", "https://other.example.test/v1"),
  ]);
  const pending = deferred<{ models: string[] }>();
  models.probeOpenAiCompatible.mockReturnValue(pending.promise);
  const view = await renderSettings();
  try {
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    await choose(select(view.container, "Connection"), "connection-b");
    expect(buttons(view.container, "Find models")[0]?.disabled).toBe(false);
    await act(async () => {
      pending.resolve({ models: ["old-connection-model"] });
      await pending.promise;
    });
    expect(select(view.container, "Connection").value).toBe("connection-b");
    expect(view.container.textContent).not.toContain("old-connection-model");
    expect(view.container.textContent).not.toContain("Found 1 model.");
  } finally {
    await view.unmount();
  }
});

it("keeps a found-model draft chosen after Save starts when the old receipt arrives", async () => {
  useCompatibleConnections();
  models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-c"] });
  const pending = deferred<ReturnType<typeof compatibleConnection>>();
  models.connect.mockReturnValue(pending.promise);
  const view = await renderSettings();
  try {
    await typeInto(compatibleKeyField(view.container), "draft-secret");
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    await chooseServerModel(view.container, "");
    await typeInto(field(view.container, "Model id"), "manual-model");
    await act(async () => {
      buttons(view.container, "Save")[0]?.click();
    });
    expect(models.connect.mock.calls[0]?.[0]).toMatchObject({ modelId: "manual-model" });
    const found = buttons(view.container, "Use a found model")[0];
    expect(found?.disabled).toBe(false);
    await act(async () => {
      found?.click();
    });
    expect(serverPicker(view.container).value).toBe("model-c");
    await act(async () => {
      pending.resolve(compatibleConnection());
      await pending.promise;
    });
    expect(serverPicker(view.container).value).toBe("model-c");
    expect(compatibleKeyField(view.container).value).toBe("draft-secret");
    expect(models.credentials).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain("Saved.");
  } finally {
    await view.unmount();
  }
});

it.each(["https://models.example.test/", "https://models.example.test/v1/"])(
  "keeps unsaved enabled and disabled models when the endpoint changes to alias %s",
  async (alias) => {
    useCompatibleConnections();
    models.probeOpenAiCompatible.mockResolvedValue({ models: ["model-a", "model-b", "model-c"] });
    const view = await renderSettings();
    try {
      await typeInto(compatibleKeyField(view.container), "draft-secret");
      await act(async () => {
        buttons(view.container, "Find models")[0]?.click();
      });
      const checks = [
        ...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      ].filter((entry) => !entry.closest("details, [data-testid=model-settings-panel]"));
      await act(async () => {
        checks[1]?.click();
        checks[2]?.click();
      });
      expect(checks.map((entry) => entry.checked)).toEqual([true, false, true]);
      await typeInto(field(view.container, "OpenAI-compatible server URL"), alias);
      expect(compatibleKeyField(view.container).value).toBe("draft-secret");
      await act(async () => {
        buttons(view.container, "Save")[0]?.click();
      });
      expect(models.connect.mock.calls[0]?.[0]).toMatchObject({
        baseUrl: alias,
        modelId: "model-a",
        enabledModelIds: ["model-c"],
        apiKey: "draft-secret",
      });
    } finally {
      await view.unmount();
    }
  },
);

it.each(["chat-completions", "responses", "anthropic-messages"] as const)(
  "saves and reopens a custom %s connection with its captured revision",
  async (apiProtocol) => {
    let saved = compatibleConnection();
    useCompatibleConnections([saved]);
    models.credentials.mockImplementation(async () => [saved]);
    models.connect.mockImplementation(async (input) => {
      saved = { ...saved, apiProtocol: input.apiProtocol, connectionRevision: 8 };
      return saved;
    });
    const view = await renderSettings();
    try {
      await choose(select(view.container, "API protocol"), apiProtocol);
      await act(async () => buttons(view.container, "Save")[0]?.click());
      expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
        apiProtocol,
        credentialId: "connection-a",
        expectedRevision: 7,
      });
      expect(select(view.container, "API protocol").value).toBe(apiProtocol);
      await choose(select(view.container, "Connection"), "connection-a");
      expect(select(view.container, "API protocol").value).toBe(apiProtocol);
    } finally {
      await view.unmount();
    }
  },
);

it("keeps untouched header secrets private and clears them only through an empty replacement", async () => {
  const saved = {
    ...compatibleConnection(),
    apiProtocol: "responses" as const,
    headerNames: ["X-First", "X-Second"],
  };
  useCompatibleConnections([saved]);
  const view = await renderSettings();
  try {
    const disclosure = [...view.container.querySelectorAll("summary")].find(
      (entry) => entry.textContent === "Custom headers",
    );
    await act(async () => disclosure?.click());
    expect(
      [
        ...view.container.querySelectorAll<HTMLInputElement>('input[aria-label="Header value"]'),
      ].map((input) => [input.value, input.type]),
    ).toEqual([
      ["", "password"],
      ["", "password"],
    ]);
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(models.connect.mock.calls.at(-1)?.[0].headers).toBeUndefined();
    const remove = () => [
      ...view.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove header"]'),
    ];
    await act(async () => remove()[0]?.click());
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
    expect(view.container.textContent).toContain("Check the custom headers.");
    await act(async () => remove()[0]?.click());
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(models.connect.mock.calls.at(-1)?.[0].headers).toEqual({});
  } finally {
    await view.unmount();
  }
});

it.each(["https://models.example.test/v1", "https://models.example.test/"])(
  "restores untouched saved headers after returning from another endpoint to %s",
  async (savedAlias) => {
    useCompatibleConnections([{ ...compatibleConnection(), headerNames: ["X-Saved"] }]);
    const view = await renderSettings();
    try {
      await typeInto(
        field(view.container, "OpenAI-compatible server URL"),
        "https://models.example.test/v1x",
      );
      expect(view.container.querySelector('input[aria-label="Header name"]')).toBeNull();
      await act(async () => buttons(view.container, "Find models")[0]?.click());
      const probe = models.probeOpenAiCompatible.mock.calls.at(-1)?.[0];
      expect(probe.headers).toEqual({});
      expect(probe).not.toHaveProperty("credentialId");
      await typeInto(field(view.container, "OpenAI-compatible server URL"), savedAlias);
      await act(async () => buttons(view.container, "Save")[0]?.click());
      expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
        credentialId: "connection-a",
        expectedRevision: 7,
        baseUrl: savedAlias,
      });
      expect(models.connect.mock.calls.at(-1)?.[0].headers).toBeUndefined();
      expect(field(view.container, "Header name").value).toBe("X-Saved");
      expect(field(view.container, "Header value").value).toBe("");
    } finally {
      await view.unmount();
    }
  },
);

it("keeps an explicit saved-header clear when editing only a cosmetic endpoint alias", async () => {
  useCompatibleConnections([{ ...compatibleConnection(), headerNames: ["X-Saved"] }]);
  const view = await renderSettings();
  try {
    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove header"]')
        ?.click(),
    );
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://models.example.test/",
    );
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(models.connect.mock.calls.at(-1)?.[0].headers).toEqual({});
  } finally {
    await view.unmount();
  }
});

it("preserves protocol, entered headers and the captured revision after a rejected save", async () => {
  useCompatibleConnections();
  models.connect.mockRejectedValue(new Error("Connection changed. Reopen settings."));
  const view = await renderSettings();
  try {
    await choose(select(view.container, "API protocol"), "anthropic-messages");
    await act(async () =>
      [...view.container.querySelectorAll("summary")]
        .find((entry) => entry.textContent === "Custom headers")
        ?.click(),
    );
    await act(async () => buttons(view.container, "Add header")[0]?.click());
    await typeInto(field(view.container, "Header name"), "X-Team");
    await typeInto(field(view.container, "Header value"), "en");
    await typeInto(compatibleKeyField(view.container), "synthetic-replacement-key");
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(select(view.container, "API protocol").value).toBe("anthropic-messages");
    expect(field(view.container, "Header value").value).toBe("en");
    expect(compatibleKeyField(view.container).value).toBe("synthetic-replacement-key");
    await act(async () => buttons(view.container, "Save")[0]?.click());
    expect(
      models.connect.mock.calls.map(([input]) => [
        input.expectedRevision,
        input.apiProtocol,
        input.headers,
      ]),
    ).toEqual([
      [7, "anthropic-messages", { "X-Team": "en" }],
      [7, "anthropic-messages", { "X-Team": "en" }],
    ]);
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://models.example.test/",
    );
    expect(field(view.container, "Header value").value).toBe("en");
    await typeInto(
      field(view.container, "OpenAI-compatible server URL"),
      "https://other.example.test/v1",
    );
    expect(view.container.querySelector('input[aria-label="Header value"]')).toBeNull();
    expect(compatibleKeyField(view.container).value).toBe("");
    expect(select(view.container, "API protocol").value).toBe("anthropic-messages");
  } finally {
    await view.unmount();
  }
});

it("ignores a late discovery after the selected protocol changes", async () => {
  useCompatibleConnections();
  const probe = deferred<{ models: string[] }>();
  models.probeOpenAiCompatible.mockReturnValue(probe.promise);
  const view = await renderSettings();
  try {
    await act(async () => {
      buttons(view.container, "Find models")[0]?.click();
    });
    await choose(select(view.container, "API protocol"), "responses");
    await act(async () => {
      probe.resolve({ models: ["late-model"] });
      await probe.promise;
    });
    expect(view.container.textContent).not.toContain("late-model");
    expect(select(view.container, "API protocol").value).toBe("responses");
  } finally {
    await view.unmount();
  }
});

it("does not label an unknown stored protocol as Chat Completions", async () => {
  useCompatibleConnections([
    { ...compatibleConnection(), apiProtocol: "future-protocol" as ModelApiProtocol },
  ]);
  const view = await renderSettings();
  try {
    expect(select(view.container, "API protocol").value).toBe("");
    expect(select(view.container, "API protocol").selectedOptions[0]?.textContent).toBe(
      "Choose a protocol",
    );
    expect(buttons(view.container, "Save")[0]?.disabled).toBe(true);
    expect(models.connect).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it("reopens and saves a legacy Azure row through its catalog alias without rebinding another connection", async () => {
  let saved: ModelCredential = {
    id: "azure-old",
    provider: "azure-openai-responses",
    label: "Old Azure",
    hasKey: true,
    isDefault: true,
    connectionRevision: 7,
    modelId: "azure-model",
  };
  const other: ModelCredential = {
    ...saved,
    id: "azure-other",
    provider: "azure",
    label: "Other Azure",
    isDefault: false,
    connectionRevision: 19,
  };
  vi.mocked(rpc.me).mockResolvedValue(account(saved.provider, "azure-model"));
  models.list.mockResolvedValue([
    {
      provider: "azure",
      providerName: "Azure",
      id: "azure-model",
      label: "Azure model",
      auth: "api-key",
      billing: "API",
    },
  ]);
  models.credentials.mockImplementation(async () => [saved, other]);
  models.connect.mockImplementation(async () => {
    saved = { ...saved, connectionRevision: 8 };
    return saved;
  });
  const view = await renderSettings();
  try {
    expect(keyField(view.container).placeholder).toBe(STORED_PLACEHOLDER);
    await view.openProvider("azure");
    await typeInto(keyField(view.container), "synthetic-azure-replacement");
    await act(async () => buttons(view.container, "Replace API key")[0]?.click());
    expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
      provider: "azure-openai-responses",
      credentialId: "azure-old",
      expectedRevision: 7,
      modelId: "azure-model",
    });
    expect(models.connect.mock.calls.at(-1)?.[0].credentialId).not.toBe(other.id);
    expect(other.connectionRevision).toBe(19);
  } finally {
    await view.unmount();
  }
});

it.each(["before readback", "during readback"] as const)(
  "drops an old catalog reply requested %s",
  async (timing) => {
    const saved: ModelCredential = {
      id: "saved-key",
      provider: "deepseek",
      label: "DeepSeek key",
      hasKey: true,
      isDefault: true,
      authKind: "api_key",
      modelId: "deepseek-chat",
      connectionRevision: 7,
      modelSettings: { "deepseek-chat": { maxTokens: 512 } },
    };
    const pending = deferred<{ models: string[] }>();
    models.list.mockResolvedValue([
      { ...deepseekEntry, catalogProbe: true, savedCatalogProbe: true },
    ]);
    models.credentials.mockResolvedValue([saved]);
    models.probeCatalog.mockReturnValueOnce(pending.promise);
    const view = await renderSettings();
    const readback = deferred<ModelCredential[]>();
    models.credentials.mockReturnValueOnce(readback.promise);
    const reselectProvider = async () => {
      await view.openProvider("deepseek");
    };
    try {
      if (timing === "before readback")
        await act(async () => buttons(view.container, "Check models")[0]?.click());
      const panel = view.container.querySelector<HTMLElement>(
        '[data-testid="model-settings-panel"]',
      )!;

      await act(async () => buttons(panel, "Restore")[0]?.click());
      expect(models.saveModelSettings).toHaveBeenCalledTimes(1);
      expect(models.credentials).toHaveBeenCalledTimes(2);
      if (timing === "during readback") {
        await reselectProvider();
        await act(async () => buttons(view.container, "Check models")[0]?.click());
      }
      expect(models.probeCatalog).toHaveBeenCalledWith({
        provider: "deepseek",
        credentialId: "saved-key",
        expectedRevision: 7,
      });
      await act(async () =>
        readback.resolve([{ ...saved, connectionRevision: 8, modelSettings: {} }]),
      );
      if (timing === "before readback") expect(panel.textContent).toContain("Saved");
      await act(async () => pending.resolve({ models: [] }));
      expect(view.container.textContent).not.toContain("No models listed.");
      if (timing === "during readback") await reselectProvider();
      await act(async () => buttons(view.container, "Check models")[0]?.click());
      expect(models.probeCatalog).toHaveBeenLastCalledWith({
        provider: "deepseek",
        credentialId: "saved-key",
        expectedRevision: 8,
      });
      expect(view.container.textContent).toContain("No models listed.");
    } finally {
      await view.unmount();
    }
  },
);

it.each(["catalog", "inference"] as const)(
  "clears a stale %s check without applying its result after a Space switch",
  async (kind) => {
    models.list.mockResolvedValue([
      { ...deepseekEntry, catalogProbe: true, savedCatalogProbe: true, inferenceProbe: true },
    ]);
    models.credentials.mockResolvedValue([
      {
        id: "saved-key",
        provider: "deepseek",
        label: "DeepSeek key",
        hasKey: true,
        isDefault: true,
        authKind: "api_key",
        modelId: "deepseek-chat",
        connectionRevision: 7,
      } satisfies ModelCredential,
    ]);
    const pending = deferred<{ models: string[] } | { status: "accepted" }>();
    const probe = kind === "catalog" ? models.probeCatalog : models.probeInference;
    probe.mockReturnValueOnce(pending.promise);
    const view = await renderSettings();
    const check = () =>
      buttons(view.container, kind === "catalog" ? "Check models" : "Test model")[0]!;
    try {
      await act(async () => check().click());
      expect(probe).toHaveBeenCalledOnce();
      expect(buttons(view.container, "Testing…")[0]?.disabled).toBe(true);
      scope.generation += 2;
      await act(async () =>
        pending.resolve(kind === "catalog" ? { models: [] } : { status: "accepted" }),
      );
      expect(check().disabled).toBe(false);
      expect(view.container.textContent).not.toContain("No models listed.");
      expect(view.container.textContent).not.toContain("accepted the test request");
    } finally {
      await view.unmount();
    }
  },
);

it.each(["save", "reset"] as const)(
  "keeps the non-default compatible model selected after settings %s",
  async (action) => {
    const connection = compatibleConnection();
    let saved: NonNullable<ModelCredential["modelSettings"]> = {
      "model-a": { maxTokens: 1024 },
      "model-b": { maxTokens: 512 },
    };
    useCompatibleConnections([connection]);
    models.credentials.mockImplementation(async () => [{ ...connection, modelSettings: saved }]);
    models.saveModelSettings.mockImplementation(async ({ modelId, settings }) => {
      saved = { ...saved, [modelId]: settings };
      return { ok: true };
    });
    const view = await renderSettings();
    try {
      await chooseServerModel(view.container, "model-b");
      const panel = () =>
        view.container.querySelector<HTMLDetailsElement>('[data-testid="model-settings-panel"]')!;

      const output = () => {
        const label = [...panel().querySelectorAll("label")].find(
          (item) => item.textContent === "Maximum output tokens",
        )!;
        return document.getElementById(label.htmlFor) as HTMLInputElement;
      };
      expect(output().value).toBe("512");
      if (action === "save") {
        await typeInto(output(), "2048");
        await blur(output());
      } else await act(async () => buttons(panel(), "Restore")[0]?.click());
      expect(serverPicker(view.container).value).toBe("model-b");
      expect(output().value).toBe(action === "save" ? "2048" : "");
      expect(panel().textContent).toContain("Saved");
      expect(saved["model-a"]).toEqual({ maxTokens: 1024 });
      expect(connection.modelId).toBe("model-a");
      expect(models.connect).not.toHaveBeenCalled();
      expect(models.setDefault).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  },
);

it("keeps a failed model settings draft, reloads the saved model and resets without changing effort", async () => {
  const connection = { ...compatibleConnection(), thinkingLevel: "low" as const };
  useCompatibleConnections([connection]);
  models.saveModelSettings.mockRejectedValueOnce(new Error("Settings temporarily unavailable"));
  const view = await renderSettings();
  try {
    const panel = () =>
      view.container.querySelector<HTMLDetailsElement>('[data-testid="model-settings-panel"]')!;
    expect(panel().textContent).toContain("Limits");

    const limit = () => {
      const label = [...panel().querySelectorAll("label")].find(
        (item) => item.textContent === "Maximum output tokens",
      )!;
      return document.getElementById(label.htmlFor) as HTMLInputElement;
    };
    await typeInto(limit(), "2048");
    await blur(limit());
    expect(limit().value).toBe("2048");
    expect(panel().textContent).toContain("Settings temporarily unavailable");
    expect(models.saveModelSettings).toHaveBeenCalledWith({
      credentialId: "connection-a",
      modelId: "model-a",
      settings: { maxTokens: 2048, images: false, reasoning: false },
    });
    models.credentials.mockResolvedValue([
      { ...connection, modelSettings: { "model-a": { maxTokens: 2048 } } },
    ]);
    await blur(limit());
    expect(limit().value).toBe("2048");
    expect(buttons(panel(), "Restore")).toHaveLength(1);
    models.credentials.mockResolvedValue([{ ...connection, modelSettings: { "model-a": {} } }]);
    await act(async () => buttons(panel(), "Restore")[0]?.click());
    expect(models.saveModelSettings.mock.calls.at(-1)?.[0]).toEqual({
      credentialId: "connection-a",
      modelId: "model-a",
      settings: {},
    });
    expect(limit().value).toBe("");
    expect(panel().textContent).not.toContain("Restore");
    expect(models.connect).not.toHaveBeenCalled();
    expect(models.setDefault).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it("keeps a reopened model locked through a pending write and compares the next edit with the committed value", async () => {
  const connection = {
    ...compatibleConnection(),
    modelSettings: { "model-a": { maxTokens: 1024 } },
  };
  useCompatibleConnections([connection]);
  const saving = deferred<{ ok: true }>();
  models.saveModelSettings.mockReturnValueOnce(saving.promise);
  const view = await renderSettings();
  const limit = () => {
    const label = [...view.container.querySelectorAll("label")].find(
      (item) => item.textContent === "Maximum output tokens",
    )!;
    return document.getElementById(label.htmlFor) as HTMLInputElement;
  };
  try {
    await typeInto(limit(), "2048");
    await blur(limit());
    await view.openProvider("openai-compatible");
    expect(limit().disabled).toBe(true);
    await act(async () => saving.resolve({ ok: true }));
    expect(limit().disabled).toBe(false);
    expect(limit().value).toBe("2048");
    models.credentials.mockRejectedValueOnce(new Error("Fixture read unavailable"));
    await typeInto(limit(), "4096");
    await blur(limit());
    await typeInto(limit(), "2048");
    await blur(limit());
    expect(models.saveModelSettings.mock.calls.map(([input]) => input.settings.maxTokens)).toEqual([
      2048, 4096, 2048,
    ]);
  } finally {
    await view.unmount();
  }
});

it.each(["save", "read"] as const)(
  "retains the settings draft when a protocol edit invalidates its pending %s",
  async (phase) => {
    const connection = { ...compatibleConnection(), thinkingLevel: "low" as const };
    useCompatibleConnections([connection]);
    const saving = deferred<{ ok: true }>();
    if (phase === "save") models.saveModelSettings.mockReturnValueOnce(saving.promise);
    const view = await renderSettings();
    const reading = deferred<ModelCredential[]>();
    if (phase === "read") models.credentials.mockReturnValueOnce(reading.promise);
    try {
      const panel = view.container.querySelector<HTMLElement>(
        '[data-testid="model-settings-panel"]',
      )!;
      const label = [...panel.querySelectorAll("label")].find(
        (item) => item.textContent === "Maximum output tokens",
      )!;
      const limit = document.getElementById(label.htmlFor) as HTMLInputElement;
      await typeInto(limit, "2048");
      await blur(limit);
      const reads = models.credentials.mock.calls.length;
      await choose(select(view.container, "API protocol"), "responses");
      await act(async () => {
        if (phase === "save") saving.resolve({ ok: true });
        else
          reading.resolve([{ ...connection, modelSettings: { "model-a": { maxTokens: 2048 } } }]);
      });
      expect(models.credentials).toHaveBeenCalledTimes(reads);
      expect(panel.textContent).not.toMatch(/\bSaved\b/);
      expect(limit.value).toBe("2048");
    } finally {
      await view.unmount();
    }
  },
);

it("retains the settings draft when another refresh supersedes its readback", async () => {
  const connection = { ...compatibleConnection(), isDefault: false };
  useCompatibleConnections([connection]);
  const view = await renderSettings();
  const reading = deferred<ModelCredential[]>();
  const replacing = deferred<ModelCredential[]>();
  models.credentials.mockReturnValueOnce(reading.promise).mockReturnValueOnce(replacing.promise);
  try {
    const panel = view.container.querySelector<HTMLElement>(
      '[data-testid="model-settings-panel"]',
    )!;
    const label = [...panel.querySelectorAll("label")].find(
      (item) => item.textContent === "Maximum output tokens",
    )!;
    const limit = document.getElementById(label.htmlFor) as HTMLInputElement;
    await typeInto(limit, "2048");
    await blur(limit);
    await act(async () =>
      buttons(view.container, "Save")
        .find((button) => button.textContent === "Save")
        ?.click(),
    );
    expect(models.connect).toHaveBeenCalledTimes(1);
    expect(models.credentials).toHaveBeenCalledTimes(3);
    await act(async () =>
      reading.resolve([{ ...connection, modelSettings: { "model-a": { maxTokens: 2048 } } }]),
    );
    await act(async () => replacing.reject(new Error("Synthetic replacement read failure")));
    expect(panel.textContent).not.toMatch(/\bSaved\b/);
    expect(limit.value).toBe("2048");
    expect(panel.textContent).toContain("Could not load model settings");
  } finally {
    await view.unmount();
  }
});

it.each([false, true])(
  "keeps legacy effort hidden while editing a connection (protocol change %s)",
  async (changeProtocol) => {
    const connection = {
      ...compatibleConnection(),
      reasoning: false,
      thinkingLevel: "low" as const,
      modelSettings: { "model-a": { reasoning: true }, "model-b": { reasoning: false } },
    };
    useCompatibleConnections([connection]);
    const view = await renderSettings();
    try {
      expect(view.container.querySelector('[aria-label="Reasoning effort"]')).toBeNull();
      if (changeProtocol) await choose(select(view.container, "API protocol"), "responses");
      const save = buttons(view.container, "Save").find(
        (button) => !button.closest('[data-testid="model-settings-panel"]'),
      )!;
      expect(save.disabled).toBe(false);
      await act(async () => save.click());
      expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
        credentialId: "connection-a",
        reasoning: false,
      });
      expect(models.connect.mock.calls.at(-1)?.[0]).not.toHaveProperty("thinkingLevel");
      expect(connection.modelSettings["model-b"].reasoning).toBe(false);
    } finally {
      await view.unmount();
    }
  },
);

it.each(["save", "reset"] as const)(
  "preserves retained effort when model settings %s hides thinking before the connection save",
  async (action) => {
    const connection: ModelCredential = {
      ...compatibleConnection(),
      reasoning: true,
      thinkingLevel: "high",
      modelSettings: { "model-a": { reasoning: true } },
    };
    useCompatibleConnections([connection]);
    models.credentials.mockImplementation(async () => [connection]);
    models.saveModelSettings.mockImplementation(async ({ modelId, settings }) => {
      connection.modelSettings = { ...connection.modelSettings, [modelId]: settings };
      return { ok: true };
    });
    const view = await renderSettings();
    try {
      const panel = view.container.querySelector<HTMLDetailsElement>(
        '[data-testid="model-settings-panel"]',
      )!;

      if (action === "save") {
        await act(async () =>
          panel
            .querySelector<HTMLButtonElement>('[role="switch"][aria-label="Supports thinking"]')!
            .click(),
        );
      } else await act(async () => buttons(panel, "Restore")[0]?.click());
      expect(panel.textContent).toContain("Saved");
      expect(connection.modelSettings?.["model-a"]?.reasoning ?? false).toBe(false);
      const save = buttons(view.container, "Save").find(
        (button) => !button.closest('[data-testid="model-settings-panel"]'),
      )!;
      expect(save.disabled).toBe(false);
      await act(async () => save.click());
      const request = models.connect.mock.calls.at(-1)?.[0];
      expect(request).toMatchObject({ credentialId: "connection-a", modelId: "model-a" });
      expect(Object.hasOwn(request!, "thinkingLevel")).toBe(false);
    } finally {
      await view.unmount();
    }
  },
);

it("preserves a dormant effort when saving the connection after resetting model settings", async () => {
  const connection = {
    ...compatibleConnection(),
    reasoning: true,
    thinkingLevel: "low" as const,
    modelSettings: { "model-a": {} },
  };
  useCompatibleConnections([connection]);
  const view = await renderSettings();
  try {
    const save = buttons(view.container, "Save").find(
      (button) => !button.closest('[data-testid="model-settings-panel"]'),
    )!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    const request = models.connect.mock.calls.at(-1)?.[0];
    expect(request).toMatchObject({ credentialId: "connection-a" });
    expect(Object.hasOwn(request!, "thinkingLevel")).toBe(false);
    expect(connection.thinkingLevel).toBe("low");
  } finally {
    await view.unmount();
  }
});

it.each([false, true])(
  "enables model reasoning immediately without replacing connection drafts (protocol change %s)",
  async (changeProtocol) => {
    const connection: ModelCredential = {
      ...compatibleConnection(),
      thinkingLevel: "high",
      modelSettings: { "model-a": { reasoning: false } },
    };
    useCompatibleConnections([connection]);
    models.credentials.mockImplementation(async () => [connection]);
    models.saveModelSettings.mockImplementation(async ({ modelId, settings }) => {
      connection.modelSettings = { ...connection.modelSettings, [modelId]: settings };
      return { ok: true };
    });
    const view = await renderSettings();
    try {
      await typeInto(compatibleKeyField(view.container), "synthetic-replacement");
      if (changeProtocol) await choose(select(view.container, "API protocol"), "responses");
      const panel = view.container.querySelector<HTMLDetailsElement>(
        '[data-testid="model-settings-panel"]',
      )!;

      await act(async () =>
        panel
          .querySelector<HTMLButtonElement>('[role="switch"][aria-label="Supports thinking"]')!
          .click(),
      );
      expect(panel.textContent).toContain("Saved");
      const save = buttons(view.container, "Save").find(
        (item) => !item.closest('[data-testid="model-settings-panel"]'),
      )!;
      await act(async () => save.click());
      expect(models.connect.mock.calls.at(-1)?.[0]).toMatchObject({
        apiKey: "synthetic-replacement",
      });
      expect(models.connect.mock.calls.at(-1)?.[0]).not.toHaveProperty("thinkingLevel");
    } finally {
      await view.unmount();
    }
  },
);

it("keeps the committed connection revision when a settings readback supersedes the connection readback", async () => {
  const connection = compatibleConnection();
  useCompatibleConnections([connection]);
  const view = await renderSettings();
  const reading = deferred<ModelCredential[]>();
  models.credentials
    .mockReturnValueOnce(reading.promise)
    .mockResolvedValue([{ ...connection, connectionRevision: 8 }]);
  models.connect.mockResolvedValue({ ...connection, connectionRevision: 8 });
  try {
    const save = () =>
      buttons(view.container, "Save").find(
        (item) => !item.closest('[data-testid="model-settings-panel"]'),
      )!;
    await act(async () => save().click());
    expect(models.credentials).toHaveBeenCalledTimes(2);
    const panel = view.container.querySelector<HTMLElement>(
      '[data-testid="model-settings-panel"]',
    )!;
    const label = [...panel.querySelectorAll("label")].find(
      (item) => item.textContent === "Maximum output tokens",
    )!;
    const limit = document.getElementById(label.htmlFor) as HTMLInputElement;
    await typeInto(limit, "2048");
    await blur(limit);
    await act(async () => reading.resolve([{ ...connection, connectionRevision: 8 }]));
    await act(async () => save().click());
    expect(models.connect.mock.calls.at(-1)?.[0].expectedRevision).toBe(8);
  } finally {
    await view.unmount();
  }
});

it("keeps the active thinking level editable in host-authorized settings", async () => {
  const connection = { ...compatibleConnection(), reasoning: true, thinkingLevel: "high" as const };
  useCompatibleConnections([connection]);
  vi.mocked(rpc.me).mockResolvedValue({
    ...account(connection.provider, "model-a"),
    defaultModelCredentialId: connection.id,
  });
  const view = await renderSettings(true, "main");
  try {
    const thinking = view.container.querySelector<HTMLSelectElement>(
      "select:has(option[value=high])",
    )!;
    expect(thinking.value).toBe("high");
    await choose(thinking, "");
    expect(models.setDefault).toHaveBeenCalledWith({
      provider: connection.provider,
      modelId: "model-a",
      modelCredentialId: connection.id,
      expectedRevision: connection.connectionRevision,
      thinkingLevel: null,
      updateThinkingLevelOnly: true,
    });
    expect(models.thinkingDefaults).not.toHaveBeenCalled();
  } finally {
    await view.unmount();
  }
});

it.each(["fixed", "legacy"] as const)(
  "shows the effective %s thinking while following the account model",
  async (mode) => {
    const connection = { ...compatibleConnection(), reasoning: true };
    const model = { provider: connection.provider, modelId: "model-a" };
    useCompatibleConnections([connection]);
    vi.mocked(rpc.me).mockResolvedValue({
      ...account(connection.provider, model.modelId),
      defaultModelCredentialId: connection.id,
    });
    models.defaults.mockResolvedValue({
      account: { value: model, revision: 1 },
      space: { value: false, revision: 0 },
      effective: { choice: model, source: "account", unavailable: null },
      choices: [model],
      followingSpaces: [],
    });
    const snapshot = {
      account: { value: { model, level: "low" }, revision: 2 },
      space: { value: mode === "fixed" ? { mode, model, level: "high" } : null, revision: 3 },
      effective: { level: "high", source: "space", unsupported: false },
      binding: {
        model,
        credentialId: connection.id,
        connectionRevision: connection.connectionRevision,
        modelAccountRevision: 1,
        modelSpaceRevision: 0,
      },
      levels: ["low", "medium", "high"],
      followsAccount: false,
      followingSpaces: [],
    };
    models.thinkingDefaults.mockResolvedValue(snapshot);
    models.updateThinkingDefaults.mockResolvedValue({ status: "updated", settings: snapshot });
    const view = await renderSettings(false, "main");
    try {
      const thinking = view.container.querySelector<HTMLSelectElement>(
        "select:has(option[value=high])",
      )!;
      expect(thinking.value).toBe("high");
      expect(view.container.querySelector<HTMLInputElement>('[role="switch"]')?.checked).toBe(
        false,
      );
      await choose(thinking, "medium");
      expect(view.container.textContent).toContain("Change my default thinking level?");
      await act(async () =>
        [...view.container.querySelectorAll("button")]
          .find((button) => button.textContent === "Change")
          ?.click(),
      );
      expect(models.updateThinkingDefaults.mock.calls[0]?.[0]).toMatchObject({
        scope: "account",
        level: "medium",
        followInCurrentSpace: 3,
      });
    } finally {
      await view.unmount();
    }
  },
);

it("keeps the backups page open when an earlier default selection finishes saving", async () => {
  useCompatibleConnections();
  const snapshot = {
    account: { value: null, revision: 0 },
    space: { value: true, revision: 1 },
    effective: {
      choice: { provider: "openai-compatible", modelId: "model-a" },
      source: "space",
      unavailable: null,
    },
    choices: [],
    followingSpaces: [{ id: "space-1", name: "Fixture space" }],
  };
  models.defaults.mockResolvedValue(snapshot);
  const saving = deferred<void>();
  models.setDefault.mockReturnValueOnce(saving.promise);
  const view = await renderSettings(false, "main");
  const backupsVisible = () =>
    view.container.querySelector('[data-testid="model-backups"]')?.closest("[hidden]") === null;
  try {
    await act(async () =>
      view.container
        .querySelector<HTMLButtonElement>('button[aria-label="Default model"]')!
        .click(),
    );
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('[data-model-id="model-b"]')!.click(),
    );
    expect(models.setDefault).toHaveBeenCalledOnce();
    await view.openBackups();
    expect(backupsVisible()).toBe(true);
    await act(async () => saving.resolve());
    expect(backupsVisible()).toBe(true);
  } finally {
    await view.unmount();
  }
});

it("drops old-key discovered catalog models when typing a replacement API key on a saved connection", async () => {
  const savedCred: ModelCredential = {
    id: "cred-ds",
    provider: "deepseek",
    label: "DeepSeek",
    modelId: "deepseek-chat",
    authKind: "api_key",
    hasKey: true,
    isDefault: true,
    connectionRevision: 1,
    providerListedModelIds: ["deepseek-chat", "deepseek-r2-old-key"],
  };
  models.list.mockResolvedValue([{ ...deepseekEntry, catalogProbe: true }]);
  models.credentials.mockResolvedValue([savedCred]);
  models.defaults.mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: true, revision: 1 },
    effective: {
      choice: { provider: "deepseek", modelId: "deepseek-chat" },
      source: "space",
      unavailable: null,
    },
    choices: [{ provider: "deepseek", modelId: "deepseek-chat" }],
    followingSpaces: [],
  });
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));

  const view = await renderSettings(false, "main");
  try {
    await act(async () => buttons(view.container, "DeepSeek")[0]!.click());
    // Before typing a replacement key, the old key's listed model makes "Model to test" multi-option.
    expect(view.container.querySelector('[aria-label="Model to test"]')).not.toBeNull();
    // Open replacement key input and type a new draft key; the old key's unconfirmed model must disappear.
    await act(async () => buttons(view.container, "Replace")[0]!.click());
    await typeInto(keyField(view.container), "sk-replacement-key");
    expect(view.container.querySelector('[aria-label="Model to test"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it("clears the replacement key and shows the saved timeout notice even if post-save refresh fails", async () => {
  const savedCred: ModelCredential = {
    id: "cred-ds",
    provider: "deepseek",
    label: "DeepSeek",
    modelId: "deepseek-chat",
    authKind: "api_key",
    hasKey: true,
    isDefault: true,
    connectionRevision: 1,
  };
  models.list.mockResolvedValue([{ ...deepseekEntry, catalogProbe: true }]);
  models.credentials
    .mockResolvedValueOnce([savedCred])
    .mockRejectedValueOnce(new Error("Service Unavailable (503)"));
  models.defaults.mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: true, revision: 1 },
    effective: {
      choice: { provider: "deepseek", modelId: "deepseek-chat" },
      source: "space",
      unavailable: null,
    },
    choices: [{ provider: "deepseek", modelId: "deepseek-chat" }],
    followingSpaces: [],
  });
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.connect.mockResolvedValue({
    ...savedCred,
    connectionRevision: 2,
    inferenceStatus: "timeout",
  });

  const view = await renderSettings(false, "main");
  try {
    await act(async () => buttons(view.container, "DeepSeek")[0]!.click());
    await act(async () => buttons(view.container, "Replace")[0]!.click());
    await typeInto(keyField(view.container), "sk-new-timeout-key");
    await act(async () => buttons(view.container, "Replace API key")[0]!.click());
    await act(async () => {});
    // Even though post-commit refresh threw 503, the replacement key must be cleared and "Saved." shown.
    expect(view.container.querySelector("#model-api-key")).toBeNull();
    expect(view.container.textContent).toContain("Saved.");
  } finally {
    await view.unmount();
  }
});

it("surfaces a load failure alert when Check models updates the catalog but follow-up refresh fails", async () => {
  const savedCred: ModelCredential = {
    id: "cred-ds",
    provider: "deepseek",
    label: "DeepSeek",
    modelId: "deepseek-chat",
    authKind: "api_key",
    hasKey: true,
    isDefault: true,
    connectionRevision: 1,
    providerListedModelIds: ["deepseek-chat"],
  };
  models.list.mockResolvedValue([
    { ...deepseekEntry, catalogProbe: true, savedCatalogProbe: true, inferenceProbe: true },
  ]);
  models.credentials
    .mockResolvedValueOnce([savedCred])
    .mockRejectedValueOnce(new Error("Service Unavailable (503)"));
  models.defaults.mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: true, revision: 1 },
    effective: {
      choice: { provider: "deepseek", modelId: "deepseek-chat" },
      source: "space",
      unavailable: null,
    },
    choices: [{ provider: "deepseek", modelId: "deepseek-chat" }],
    followingSpaces: [],
  });
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.probeCatalog.mockResolvedValueOnce({
    models: ["deepseek-chat"],
    catalogUpdated: true,
  });

  const view = await renderSettings(false, "main");
  try {
    await act(async () => buttons(view.container, "DeepSeek")[0]!.click());
    await act(async () => buttons(view.container, "Check models")[0]!.click());
    await act(async () => {});
    expect(view.container.textContent).toContain("Could not load model settings");
    expect(view.container.textContent).not.toContain("Chat was not tested.");
  } finally {
    await view.unmount();
  }
});

it("reports model inference test conflict and billing refusal without claiming success", async () => {
  const savedCred: ModelCredential = {
    id: "cred-ds",
    provider: "deepseek",
    label: "DeepSeek",
    modelId: "deepseek-chat",
    authKind: "api_key",
    hasKey: true,
    isDefault: true,
    connectionRevision: 1,
  };
  models.list.mockResolvedValue([
    { ...deepseekEntry, catalogProbe: true, savedCatalogProbe: true, inferenceProbe: true },
  ]);
  models.credentials.mockResolvedValue([savedCred]);
  models.defaults.mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: true, revision: 1 },
    effective: {
      choice: { provider: "deepseek", modelId: "deepseek-chat" },
      source: "space",
      unavailable: null,
    },
    choices: [{ provider: "deepseek", modelId: "deepseek-chat" }],
    followingSpaces: [],
  });
  vi.mocked(rpc.me).mockResolvedValue(account("deepseek", "deepseek-chat"));
  models.probeInference
    .mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "CONFLICT" }))
    .mockResolvedValueOnce({ status: "credit" });

  const view = await renderSettings(false, "main");
  try {
    await act(async () => buttons(view.container, "DeepSeek")[0]!.click());
    await act(async () => buttons(view.container, "Test model")[0]!.click());
    await act(async () => {});
    expect(view.container.textContent).toContain("Model connection changed. Reload and try again.");

    await act(async () => buttons(view.container, "Test model")[0]!.click());
    await act(async () => {});
    expect(view.container.textContent).not.toContain("Model connection changed");
    expect(view.container.textContent).toMatch(/billing|credit|balance|payment/i);
  } finally {
    await view.unmount();
  }
});

it("clears draft-probed directory models when the user edits the unsaved API key", async () => {
  models.list.mockResolvedValue([
    { ...deepseekEntry, catalogProbe: true, savedCatalogProbe: true, inferenceProbe: true },
  ]);
  models.credentials.mockResolvedValue([]);
  models.defaults.mockResolvedValue({
    account: { value: null, revision: 0 },
    space: { value: null, revision: 0 },
    effective: { choice: null, source: "none", unavailable: null },
    choices: [],
    followingSpaces: [],
  });
  vi.mocked(rpc.me).mockResolvedValue({
    ...account("deepseek", "deepseek-chat"),
    defaultProvider: null,
    defaultModel: null,
  });
  models.probeCatalog.mockResolvedValueOnce({
    models: ["deepseek-chat", "deepseek-draft-v2"],
    draftModelIds: ["deepseek-chat", "deepseek-draft-v2"],
  });

  const view = await renderSettings();
  try {
    await typeInto(keyField(view.container), "sk-draft-key-one");
    await act(async () => buttons(view.container, "Test API key")[0]!.click());
    await act(async () => {});
    // Probing key A discovered a second draft model so "Model to test" appears.
    expect(view.container.querySelector('[aria-label="Model to test"]')).not.toBeNull();

    // Editing to key B must drop key A's unconfirmed draft directory immediately.
    await typeInto(keyField(view.container), "sk-draft-key-two");
    expect(view.container.querySelector('[aria-label="Model to test"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});
