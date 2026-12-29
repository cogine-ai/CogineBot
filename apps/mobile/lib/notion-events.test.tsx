// @vitest-environment jsdom
import type { NativeNotionHook } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IntegrationSetup from "../app/(settings)/integration-setup";
import NotionEvents from "../app/(settings)/notion-events";

const app = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  copy: vi.fn(),
  alert: vi.fn(),
  scope: "first",
  scopeListeners: new Set<() => void>(),
  foreground: new Set<(state: string) => void>(),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: app.copy }));
vi.mock("./api", () => ({
  isSpaceSelectionSettled: () => true,
  subscribeSpaceSelectionPending: () => () => {},
  rpc: app.rpc,
  captureApiRequestContext: async () => ({ headers: {}, apiBase: "https://example.test" }),
}));
vi.mock("./mobile-scope", () => ({
  mobileScopeKey: () => app.scope,
  subscribeMobileScope: (notify: () => void) => {
    app.scopeListeners.add(notify);
    return () => app.scopeListeners.delete(notify);
  },
}));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./native", () => ({ native: {}, useThemedStyles: (create: () => unknown) => create() }));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: app.push }),
  useIsFocused: () => true,
  useLocalSearchParams: () => ({ configId: "notes" }),
}));
vi.mock("../components/native-action-button", () => ({ NativeActionButton: () => null }));
vi.mock("../components/native-segmented-control", () => ({ NativeSegmentedControl: () => null }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({
    label,
    footer,
    children,
  }: {
    label?: string;
    footer?: string;
    children: ReactNode;
  }) => (
    <div>
      {label}
      {children}
      {footer}
    </div>
  ),
  SettingsRow: ({
    title,
    detail,
    onPress,
    disabled,
  }: {
    title: string;
    detail?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <div>
      <button type="button" onClick={onPress} disabled={disabled}>
        {title}
      </button>
      {detail}
    </div>
  ),
  SettingsSwitch: ({
    label,
    detail,
    disabled,
    onChange,
    value,
  }: {
    label: string;
    detail?: string;
    disabled?: boolean;
    onChange: (value: boolean) => void;
    value: boolean;
  }) => (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={value}
        onClick={() => onChange(!value)}
      >
        {label}
      </button>
      {detail}
    </>
  ),
}));
vi.mock("react-native", () => {
  const Block = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    View: Block,
    Text: Block,
    ScrollView: Block,
    ActivityIndicator: () => null,
    Alert: { alert: app.alert },
    Linking: {},
    RefreshControl: () => null,
    AppState: {
      currentState: "active",
      addEventListener: (_: string, fn: (state: string) => void) => {
        app.foreground.add(fn);
        return { remove: () => app.foreground.delete(fn) };
      },
    },
    StyleSheet: { create: (s: unknown) => s },
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (text: string) => void;
    }) => <input value={value} onChange={(e) => onChangeText(e.target.value)} />,
  };
});

const config = {
  id: "notes",
  appId: "notion",
  label: "Project notes",
  ownership: "byo",
  credentialKind: "oauth",
  enabled: true,
  configured: true,
  revision: 1,
  callbackUri: "https://example.test/callback",
  executionLocation: "instance",
};
const integrationId = "9b93559b-c117-49c5-bfb8-9769ae75ed71";
let owner: boolean;
let hooks: NativeNotionHook[];
let https: boolean;
let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
function hook(
  phase: NativeNotionHook["phase"],
  extra: Partial<NativeNotionHook> = {},
): NativeNotionHook {
  return {
    id: "sub",
    configId: "notes",
    configRevision: 1,
    revision: 2,
    phase,
    integrationId: null,
    candidateIntegrationId: null,
    subscriptionId: null,
    configured: phase !== "waiting_for_challenge",
    enabled: false,
    webhookUrl: "https://example.test/events/sub",
    setupExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    ownerConfirmedAt: null,
    lastVerifiedAt: null,
    ...extra,
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  app.scope = "first";
  owner = true;
  hooks = [];
  https = true;
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  app.rpc.mockImplementation(async (path: string) => {
    if (path === "integrationSetup/get")
      return { canConfigure: true, providers: [], webUrl: "https://example.test/setup" };
    if (path === "nativeConnectors/status")
      return {
        canConfigure: owner,
        callbackUri: config.callbackUri,
        configurations: [
          config,
          { ...config, id: "personal", label: "Personal", credentialKind: "internal_token" },
          { ...config, id: "other", appId: "github", label: "Unrelated" },
        ],
      };
    if (path === "nativeConnectors/notionWebhookStatus")
      return { configId: "notes", publicHttpsAvailable: https, hooks };
    throw Error("Unexpected method");
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.useRealTimers();
});
const calls = (name: string) =>
  app.rpc.mock.calls.filter(([path]) => path === `nativeConnectors/${name}`);
function button(name: string) {
  const found = Array.from(node.querySelectorAll("button")).find((b) => b.textContent === name);
  if (!found) throw Error(`Missing button ${name}`);
  return found;
}
async function press(name: string) {
  await act(async () => button(name).click());
}

it("opens events from server integrations for Notion OAuth configurations only", async () => {
  await act(async () => root.render(<IntegrationSetup />));
  expect(node.textContent).toContain("Notion events");
  expect(node.textContent).not.toContain("Personal");
  expect(node.textContent).not.toContain("Unrelated");
  await press("Project notes");
  expect(app.push).toHaveBeenCalledWith({
    pathname: "/(settings)/notion-events",
    params: { configId: "notes" },
  });
  expect(calls("notionWebhookStatus")).toHaveLength(0);
});

async function renderPage() {
  await act(async () => root.render(<NotionEvents />));
}

async function focusApp(state: string) {
  await act(async () => {
    for (const notify of app.foreground) notify(state);
  });
}

async function switchSpace() {
  await act(async () => {
    app.scope = "other";
    for (const notify of app.scopeListeners) notify();
  });
}

async function typeId(value: string) {
  const input = node.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const existing = { id: "sub", configId: "notes", expectedRevision: 2 };
const token = "sample-verification-value";

it("keeps owner controls off a member's direct link", async () => {
  owner = false;
  await renderPage();
  expect(node.textContent).toContain("This page isn't available");
  expect(calls("notionWebhookStatus")).toHaveLength(0);
});
it("requires public HTTPS before starting a subscription", async () => {
  https = false;
  await renderPage();
  expect(node.textContent).toContain("public HTTPS");
  expect(node.textContent).not.toContain("Add subscription");
});
it("starts once, refreshes a challenge and requires an explicit verification of the current ID", async () => {
  await renderPage();
  const pending = hook("waiting_for_challenge", { revision: 1 });
  app.rpc.mockResolvedValueOnce(pending);
  await act(async () => {
    const start = button("Add subscription");
    start.click();
    start.click();
  });
  expect(calls("beginNotionWebhookSetup").map((c) => c[1])).toEqual([{ configId: "notes" }]);
  expect(node.textContent).not.toContain(pending.webhookUrl);
  expect(app.copy).not.toHaveBeenCalled();
  app.copy.mockResolvedValueOnce(true);
  await press("Copy link");
  expect(app.copy).toHaveBeenCalledExactlyOnceWith(pending.webhookUrl);
  expect(node.textContent).toContain("Copied");
  expect(node.textContent).not.toContain("Add subscription");
  const challenge = hook("waiting_for_owner", { candidateIntegrationId: integrationId });
  hooks = [challenge];
  await press("Refresh");
  expect(calls("revealNotionWebhookToken")).toHaveLength(0);
  app.rpc.mockResolvedValueOnce({ hook: challenge, verificationToken: token });
  await press("Show verification token");
  expect(calls("revealNotionWebhookToken")[0]?.[1]).toEqual(existing);
  expect(node.textContent).toContain(token);
  expect(app.copy).toHaveBeenCalledTimes(1);
  await press("Hide");
  expect(node.textContent).not.toContain(token);
  await press("Use ID from event");
  expect(button("Enable events").disabled).toBe(true);
  await press("Verified in Notion");
  expect(button("Enable events").disabled).toBe(false);
  await typeId("9b93559b-c117-49c5-bfb8-9769ae75ed72");
  expect(button("Enable events").disabled).toBe(true);
  expect(node.textContent).toContain("Check the integration ID.");
  await typeId(integrationId);
  expect(button("Verified in Notion").getAttribute("aria-pressed")).toBe("false");
  await press("Verified in Notion");
  app.rpc.mockResolvedValueOnce(
    hook("waiting_for_signed_identity", { revision: 3, enabled: true, integrationId }),
  );
  await press("Enable events");
  expect(calls("confirmNotionWebhookSetup")[0]?.[1]).toEqual({
    ...existing,
    integrationId,
    verifiedInNotion: true,
  });
  expect(node.textContent).toContain("Waiting for first signed event");
  hooks = [hook("active", { enabled: true, revision: 4, integrationId })];
  await press("Refresh");
  expect(node.textContent).toContain("Receiving events");
  expect(node.textContent).not.toContain("Show verification token");
});
it("never silently replaces an active subscription or disables one before confirmation", async () => {
  hooks = [
    hook("active", { enabled: true, integrationId }),
    hook("waiting_for_owner", { id: "new" }),
  ];
  await renderPage();
  expect(node.textContent).toContain("Stop the current subscription first.");
  expect(node.textContent).not.toContain("Enable events");
  await press("Stop subscription");
  const buttons = app.alert.mock.calls[0]?.[2];
  expect(buttons[0].style).toBe("cancel");
  expect(calls("disableNotionWebhook")).toHaveLength(0);
  app.rpc.mockResolvedValueOnce(hook("disabled", { revision: 3 }));
  await act(async () => buttons[1].onPress());
  expect(calls("disableNotionWebhook")[0]?.[1]).toEqual(existing);
  expect(node.textContent).toContain("Stopped");
  expect(node.textContent).toContain("Remove the subscription in Notion separately.");
  expect(button("Enable events").disabled).toBe(true);
});

it("hides the token on expiry, backgrounding and space changes", async () => {
  vi.useFakeTimers();
  const row = hook("waiting_for_owner");
  hooks = [row];
  await renderPage();
  async function reveal() {
    app.rpc.mockResolvedValueOnce({ hook: row, verificationToken: token });
    await press("Show verification token");
    expect(node.textContent).toContain(token);
  }
  await reveal();
  await act(async () => vi.advanceTimersByTime(30_000));
  expect(node.textContent).not.toContain(token);
  await reveal();
  await focusApp("background");
  expect(node.textContent).not.toContain(token);
  await focusApp("active");
  expect(node.textContent).not.toContain(token);
  await reveal();
  await switchSpace();
  expect(node.textContent).not.toContain(token);
  expect(node.textContent).not.toContain("Stop subscription");
});
it.each(["background", "space"])("discards a late reveal on %s", async (change) => {
  const row = hook("waiting_for_owner");
  hooks = [row];
  await renderPage();
  let finish!: () => void;
  app.rpc.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ hook: row, verificationToken: token });
      }),
  );
  await press("Show verification token");
  const options = calls("revealNotionWebhookToken")[0]?.[2];
  if (change === "space") await switchSpace();
  else await focusApp("background");
  expect(options.signal.aborted).toBe(true);
  if (change === "background") await focusApp("active");
  await act(async () => finish());
  expect(node.textContent).not.toContain(token);
});
it.each([
  { configId: "foreign" },
  { revision: 3 },
  { id: "other" },
  { setupExpiresAt: "2000-01-01T00:00:00Z" },
])("rejects an invalid or expired reveal %o", async (extra) => {
  hooks = [hook("waiting_for_owner")];
  await renderPage();
  app.rpc.mockResolvedValueOnce({
    hook: hook("waiting_for_owner", extra),
    verificationToken: token,
  });
  await press("Show verification token");
  expect(node.textContent).not.toContain(token);
  await press("Retry");
  expect(node.textContent).toContain("Verify in Notion");
  expect(calls("revealNotionWebhookToken")).toHaveLength(1);
});
it("drops obsolete actions after an ambiguous failure, redacts details and only retries status", async () => {
  hooks = [hook("active", { integrationId, enabled: true })];
  await renderPage();
  await press("Stop subscription");
  app.rpc.mockRejectedValueOnce(Error(token));
  await act(async () => app.alert.mock.calls[0]?.[2][1].onPress());
  expect(node.textContent).not.toContain(token);
  expect(node.textContent).not.toContain("Stop subscription");
  hooks = [hook("disabled", { revision: 3 })];
  await press("Retry");
  expect(node.textContent).toContain("Stopped");
  expect(calls("disableNotionWebhook")).toHaveLength(1);
});
it("does not send a delayed confirmation in a different space", async () => {
  hooks = [hook("active", { enabled: true, integrationId })];
  await renderPage();
  await press("Stop subscription");
  await switchSpace();
  await act(async () => app.alert.mock.calls[0]?.[2][1].onPress());
  expect(calls("disableNotionWebhook")).toHaveLength(0);
});

it("keeps pending work above old subscriptions even after a status refresh", async () => {
  hooks = [
    hook("disabled", { id: "past", integrationId }),
    hook("expired", { id: "timed-out" }),
    hook("waiting_for_owner"),
  ];
  await renderPage();
  await press("Refresh");
  const text = node.textContent!;
  expect(text).toContain("Expired");
  expect(text).toContain("Stopped");
  expect(text.indexOf("Verified in Notion")).toBeLessThan(text.indexOf("Stopped"));
  expect(node.querySelectorAll("input")).toHaveLength(1);
});
