// @vitest-environment jsdom

import type { ChangeEvent, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import Account from "../app/(settings)/account";
import { signOut } from "./api";
import { replaceWithSignIn } from "./auth-routing";
import { setUiLocale } from "./i18n";
import { UI_LOCALE_LABELS, UI_LOCALES } from "./ui-locale";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  capture: vi.fn(),
  push: vi.fn(),
  scope: "api-session-with-revoked-space",
  listeners: new Set<() => void>(),
}));
vi.mock("./api", () => ({
  rpc: mocks.rpc,
  captureApiRequestContext: mocks.capture,
  currentApiBase: () => "https://api.example.test",
  selectedSpaceId: () => "revoked-space",
  fetchAccountSecurity: async () => ({ hasPassword: false }),
  loadSessionToken: async () => "fake-account-session",
  signOut: vi.fn(),
  deleteAccount: vi.fn(),
  requestAccountDeletionCode: vi.fn(),
}));
vi.mock("./app-active", () => ({ useAppActive: () => true }));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({}),
  isMobileScopeCurrent: () => true,
  mobileScopeKey: () => mocks.scope,
  subscribeMobileScope: (refresh: () => void) => {
    mocks.listeners.add(refresh);
    return () => mocks.listeners.delete(refresh);
  },
}));
vi.mock("../components/group-avatar", () => ({ GroupAvatar: () => null }));
vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useRouter: () => ({ push: mocks.push }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Platform: { OS: "ios" },
    StyleSheet: { create: (value: unknown) => value },
    Text: view,
    View: view,
    ScrollView: view,
    Modal: () => null,
    KeyboardAvoidingView: view,
    Pressable: view,
    TextInput: () => null,
    ActivityIndicator: () => null,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../components/settings-group", () => ({
  useStackedSettings: () => false,
  SettingsGroup: ({ children }: { children?: ReactNode }) =>
    createElement("section", null, children),
  SettingsRow: ({ title, onPress }: { title: string; onPress?: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, title),
  SettingsLabel: () => null,
  SettingsSwitch: () => null,
}));
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    label,
    choices,
    value,
    onChange,
  }: {
    label: string;
    choices: { key: string; label: string }[];
    value: string;
    onChange: (key: string) => void;
  }) =>
    createElement(
      "select",
      {
        "aria-label": label,
        value,
        onChange: (e: ChangeEvent<HTMLSelectElement>) => onChange(e.target.value),
      },
      choices.map(({ key, label }) => createElement("option", { key, value: key }, label)),
    ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled: boolean;
  }) => createElement("button", { type: "button", onClick: onPress, disabled }, label),
}));
vi.mock("../components/native-segmented-control", () => ({ NativeSegmentedControl: () => null }));
vi.mock("../components/app-mark", () => ({ AppMark: () => null }));
vi.mock("./native", () => ({
  native: {},
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({}),
  useThemedStyles: () => ({}),
}));
vi.mock("./appearance", () => ({
  getCachedAppearancePreference: () => "system",
  mobileTokens: () => ({}),
  setAppearancePreference: vi.fn(),
}));
vi.mock("./i18n", () => {
  const t = (value: string) => value;
  return {
    t,
    useI18n: () => ({ t, locale: "en" }),
    setUiLocale: vi.fn(async (locale: string) => locale),
  };
});
vi.mock("./app-version", () => ({
  getAppVersionInfo: () => ({ nativeLabel: "test" }),
  formatUpdateLabel: () => "test",
}));
vi.mock("./auth-routing", () => ({ replaceWithSignIn: vi.fn() }));
vi.mock("./delete-account-prompt", () => ({ promptAccountDeletion: vi.fn() }));
vi.mock("./live-notifications", () => ({
  DEFAULT_LIVE_NOTIFICATION_SETTINGS: {},
  canPostPromotedNotifications: vi.fn(),
  getLiveNotificationSettings: vi.fn(),
  openLiveNotificationSettings: vi.fn(),
  openPromotedNotificationSettings: vi.fn(),
  setLiveNotificationSettings: vi.fn(),
}));
vi.mock("./push", () => ({ registerPushToken: vi.fn() }));
vi.mock("./remote-images-preference", () => ({
  getCachedRemoteImagesEnabled: () => false,
  setRemoteImagesPreference: vi.fn(),
  subscribeRemoteImages: () => () => {},
}));
vi.mock("./tool-activity-preference", () => ({
  useToolActivity: () => false,
  setToolActivityEnabled: vi.fn(),
}));
vi.mock("./response-streaming", () => ({
  getCachedResponseStreamingEnabled: () => false,
  setResponseStreamingPreference: vi.fn(),
  subscribeResponseStreaming: () => () => {},
}));
vi.mock("./sso", () => ({ continueWithSso: vi.fn() }));

let cleanup = () => {};
afterEach(() => {
  cleanup();
  mocks.scope = "api-session-with-revoked-space";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function renderAccount(owner = false, billingEnabled = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.capture.mockImplementation(async (spaceId: string | null | undefined) => ({
    apiBase: "https://api.example.test",
    sessionGeneration: 1,
    headers: {
      authorization: "Bearer fake-account-session",
      ...(spaceId === null ? {} : { "x-rakazo-space-id": "revoked-space" }),
    },
  }));
  mocks.rpc.mockImplementation(
    async (
      procedure: string,
      _input: unknown,
      options?: { requestContext?: { headers: Record<string, string> } },
    ) => {
      if (procedure === "updater/status")
        return {
          supported: true,
          installKind: "sidecar",
          running: false,
          imageTag: "test",
          lastRun: null,
        };
      if (procedure === "me") {
        if (options?.requestContext?.headers["x-rakazo-space-id"])
          throw new Error("Space access revoked");
        return {
          userId: "user-a",
          isDeploymentOwner: owner,
          billingEnabled,
          spaceId: "default-space",
          name: "Account",
          email: "test@example.com",
          timezone: "UTC",
        };
      }
      return [];
    },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  cleanup = () => act(() => root.unmount());
  await act(async () => root.render(<Account />));
  return container;
}

it.each([
  { billing: true, owner: false, visible: true },
  { billing: false, owner: false, visible: false },
  { billing: true, owner: true, visible: false },
])(
  "shows subscription settings only for billed accounts: %j",
  async ({ billing, owner, visible }) => {
    const container = await renderAccount(owner, billing);
    const entry = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Subscription",
    );
    expect(Boolean(entry)).toBe(visible);
    expect(mocks.rpc.mock.calls.some(([name]) => name.startsWith("billing/"))).toBe(false);
    if (entry) {
      await act(async () => entry.click());
      expect(mocks.push).toHaveBeenCalledWith({
        pathname: "/billing",
        params: { spaceId: "default-space" },
      });
    }
  },
);

it.each([true, false])(
  "checks updater support only for an owner opening Advanced (owner=%s)",
  async (owner) => {
    const container = await renderAccount(owner);
    const updates = () => mocks.rpc.mock.calls.filter(([name]) => name.startsWith("updater/"));
    expect(updates()).toHaveLength(0);
    const advanced = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Advanced",
    );
    expect(advanced).toBeDefined();
    await act(async () => advanced?.click());
    expect(updates().map(([method]) => method)).toEqual(owner ? ["updater/status"] : []);
    expect(container.textContent?.includes("Check for updates")).toBe(owner);
    await act(async () => advanced?.click());
    expect(container.textContent).not.toContain("Check for updates");
  },
);

it("leaves the settings sheet without fetching account data for the cleared scope", async () => {
  const container = await renderAccount();
  const button = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === "Sign out",
  );
  expect(button).toBeDefined();
  let finish!: (value: boolean) => void;
  vi.mocked(signOut).mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => button!.click());
  mocks.rpc.mockClear();
  await act(async () => {
    mocks.scope = "session-cleared";
    for (const refresh of mocks.listeners) refresh();
  });
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Account");
  await act(async () => finish(true));
  expect(replaceWithSignIn).toHaveBeenCalledOnce();
  expect(mocks.rpc).not.toHaveBeenCalled();
});

it("offers another sign-out attempt if local cleanup fails", async () => {
  const container = await renderAccount();
  vi.mocked(signOut)
    .mockRejectedValueOnce(new Error("Could not sign out"))
    .mockResolvedValueOnce(true);
  const signOutButton = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Sign out")!;
  await act(async () => signOutButton().click());
  expect(container.textContent).toContain("Could not sign out");
  expect(replaceWithSignIn).not.toHaveBeenCalled();
  await act(async () => signOutButton().click());
  expect(signOut).toHaveBeenCalledTimes(2);
  expect(replaceWithSignIn).toHaveBeenCalledOnce();
});

it("opens usage history for the current account Space and timezone", async () => {
  const container = await renderAccount();
  const usage = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Usage",
  );
  expect(usage).toBeDefined();
  await act(async () => usage!.click());
  expect(mocks.push).toHaveBeenCalledWith({
    pathname: "/usage",
    params: { spaceId: "default-space", timezone: "UTC" },
  });
});

it("lets the user choose a supported interface language in Account", async () => {
  const container = await renderAccount();
  const languages = container.querySelector<HTMLSelectElement>('select[aria-label="Language"]')!;
  expect([...languages.options].map((option) => option.text)).toEqual(
    UI_LOCALES.map((locale) => UI_LOCALE_LABELS[locale]),
  );
  expect(languages.value).toBe("en");
  await act(async () => {
    languages.value = "pt-BR";
    languages.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(setUiLocale).toHaveBeenCalledWith("pt-BR");
});

it("loads the real account editor without authorizing its obsolete selected Space", async () => {
  const container = await renderAccount();
  expect(container.querySelector('select[aria-label="Timezone"]')).not.toBeNull();
  expect(mocks.capture).toHaveBeenCalledWith(null);
  const memory = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Semantic memory",
  );
  expect(memory).toBeDefined();
  await act(async () => memory!.click());
  expect(mocks.push).toHaveBeenCalledWith({
    pathname: "/semantic-memory",
    params: { spaceId: "default-space" },
  });
});
