// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Integrations from "../app/(settings)/integrations";
import { ConnectorIcon } from "../components/connector-icon";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  current: true,
  scope: vi.fn(),
  persisted: vi.fn(),
  focused: true,
  appState: "active",
  appListeners: new Set<(value: string) => void>(),
  alert: vi.fn(),
  params: {} as {
    app?: string | string[];
    botId?: string | string[];
    accountOnly?: string;
    serverId?: string;
  },
  lastBot: "",
  importEpoch: 0,
  recovering: false,
  pendingListeners: new Set<() => void>(),
  scopeListeners: new Set<() => void>(),
}));
vi.mock("expo-router", () => ({
  router: { push: state.push },
  useLocalSearchParams: () => state.params,
  Stack: { Screen: () => null },
  useFocusEffect: (callback: () => undefined | (() => void)) => {
    useEffect(() => {
      if (state.focused) return callback();
    }, [callback, state.focused]);
  },
}));
vi.mock("./api", () => ({
  isSpaceSelectionSettled: () => !state.recovering,
  subscribeSpaceSelectionPending: (notify: () => void) => {
    state.pendingListeners.add(notify);
    return () => state.pendingListeners.delete(notify);
  },
  rpc: state.rpc,
  captureApiRequestContext: async () => ({
    apiBase: "https://example.test",
    headers: {},
    sessionGeneration: 1,
  }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => ({ epoch: state.importEpoch, spaceId: "space-a" }),
  isMobileScopeCurrent: (scope: { epoch: number }) => scope.epoch === state.importEpoch,
  subscribeMobileScope: (changed: () => void) => {
    state.scopeListeners.add(changed);
    return () => {
      state.scopeListeners.delete(changed);
    };
  },
}));
vi.mock("./integrations-cache", () => ({
  integrationsCacheScope: state.scope,
  persistedIntegrationsCacheScope: state.persisted,
  isIntegrationsScopeCurrent: () => state.current,
  readIntegrationsCache: state.read,
  writeIntegrationsCache: state.write,
}));
vi.mock("./last-bot", () => ({ loadLastBotId: async () => state.lastBot }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({ destructive: "red" }) }));
vi.mock("./native", () => ({ native: {}, useThemedStyles: (factory: () => unknown) => factory() }));
vi.mock("./i18n", () => ({
  t: (text: string) => text,
  useI18n: () => ({ t: (text: string) => text }),
}));
vi.mock("../components/row-accessories", () => ({ Chevron: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
    busy,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    busy?: boolean;
  }) => (
    <button type="button" disabled={disabled || busy} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({
    value,
    onValueChange,
    accessibilityLabel,
    disabled,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <input
      type="checkbox"
      checked={value}
      aria-label={accessibilityLabel}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.checked)}
    />
  ),
}));
vi.mock("../components/native-segmented-control", () => ({
  NativeSegmentedControl: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <div>
      {options.map((option) => (
        <button type="button" key={option.value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    label,
    value,
    choices,
    onChange,
  }: {
    label: string;
    value: string;
    choices: { key: string; label: string }[];
    onChange: (key: string) => void;
  }) => (
    <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      {choices.map((choice) => (
        <option key={choice.key} value={choice.key}>
          {choice.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("react-native-svg", () => ({
  SvgUri: ({ uri, onError }: { uri: string; onError: () => void }) =>
    createElement("svg", { "data-uri": uri, onClick: onError }),
}));
vi.mock("react-native", () => {
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  );
  return {
    View,
    AppState: {
      get currentState() {
        return state.appState;
      },
      addEventListener: (_type: string, listener: (value: string) => void) => {
        state.appListeners.add(listener);
        return { remove: () => state.appListeners.delete(listener) };
      },
    },
    ScrollView: View,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    Pressable: ({
      children,
      onPress,
      disabled,
    }: {
      children: ReactNode;
      onPress: () => void;
      disabled?: boolean;
    }) => (
      <button type="button" disabled={disabled} onClick={onPress}>
        {children}
      </button>
    ),
    TextInput: ({
      placeholder,
      value,
      onChangeText,
      onEndEditing,
      editable,
    }: {
      placeholder?: string;
      value?: string;
      onChangeText?: (value: string) => void;
      onEndEditing?: () => void;
      editable?: boolean;
    }) => (
      <input
        disabled={editable === false}
        onBlur={onEndEditing}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChangeText?.(event.target.value)}
      />
    ),
    Image: ({ source, onError }: { source: { uri: string }; onError: () => void }) =>
      createElement("img", { src: source.uri, onError }),
    StyleSheet: { create: (styles: unknown) => styles },
    useWindowDimensions: () => ({ width: 390 }),
    Alert: { alert: state.alert },
    Linking: { openURL: vi.fn() },
  };
});

const noSlack = { available: false, workspaces: [] };

const item = {
  connectorId: "test",
  slug: "example",
  name: "Example app",
  logo: "https://example.test/logo.svg",
  connected: true,
  noAuth: false,
};
const account = {
  id: "account-a",
  connectorId: "test",
  provider: "example",
  displayName: "Example",
  status: "connected",
  capabilities: [],
  createdAt: "2026-01-01",
};
let root: Root;
let container: HTMLDivElement;
let resolveCatalog: (items: (typeof item)[]) => void;
let rejectCatalog: (error: Error) => void;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.current = true;
  state.params = {};
  state.lastBot = "";
  state.focused = true;
  state.appState = "active";
  state.appListeners.clear();
  state.importEpoch = 0;
  state.scopeListeners.clear();
  state.pendingListeners.clear();
  state.recovering = false;
  state.scope.mockReset().mockResolvedValue({ userId: "user-a", spaceId: "space-a" });
  state.persisted.mockReset().mockResolvedValue(null);
  state.read.mockReset().mockReturnValue(null);
  state.write.mockReset();
  state.alert.mockReset();
  state.push.mockReset();
  const pending = new Promise<(typeof item)[]>((resolve, reject) => {
    resolveCatalog = resolve;
    rejectCatalog = reject;
  });
  state.rpc
    .mockReset()
    .mockImplementation((proc: string) =>
      proc === "connections/catalog"
        ? pending
        : Promise.resolve(
            proc === "connections/list"
              ? [account]
              : proc === "messaging/installations/list"
                ? noSlack
                : [],
          ),
    );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
function changeScope(increment = 1) {
  state.importEpoch += increment;
  for (const listener of state.scopeListeners) listener();
}

async function render(node: ReactNode = <Integrations />) {
  await act(async () => root.render(node));
}

async function press(label: string) {
  const button = [...container.querySelectorAll("button")].find((row) => row.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function fillSource(placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  expect(input, placeholder).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("reviews accepted and rejected OpenAPI operations before explicit installation", async () => {
  const original = state.rpc.getMockImplementation()!;
  const install = {
    id: "install-one",
    name: "Example API",
    kind: "api",
    source: "https://example.test/spec.yaml",
    secretConfigured: false,
    config: {},
    version: "1.0.0",
    digest: "digest",
    createdAt: "2026-01-01",
  };
  let installed = false;
  const preview = {
    status: "ready",
    target: "https://service.example.test",
    operations: [{ id: "listItems", method: "GET", path: "/items", readOnly: true }],
    diagnostics: [{ scope: "operation", code: "external_reference", operationId: "unsafeInput" }],
    counts: { discovered: 2, accepted: 1, rejected: 1, omittedDiagnostics: 0 },
    reviewToken: "review-one",
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
  state.rpc.mockImplementation((proc: string) => {
    if (proc === "capabilities/list") return Promise.resolve(installed ? [install] : []);
    if (proc === "capabilities/confirmOpenApi") {
      installed = true;
      return Promise.resolve({ status: "installed", replayed: false, install });
    }
    return proc === "capabilities/previewOpenApi" ? Promise.resolve(preview) : original(proc);
  });
  await render();
  await act(async () => resolveCatalog([]));
  await press("Advanced");
  await press("Add OpenAPI");
  await fillSource("Display name", "Example API");
  await fillSource("https://example.com/openapi.json", "https://example.test/spec.yaml");
  await press("Preview");
  expect(container.querySelector('[data-testid="openapi-import-review"]')?.textContent).toContain(
    "Ready · 1",
  );
  expect(container.textContent).toContain("listItems");
  expect(container.textContent).toContain("unsafeInput");
  expect(container.textContent).toContain("External references are not supported.");
  expect(state.rpc.mock.calls.some(([proc]) => proc === "capabilities/install")).toBe(false);
  expect(state.rpc.mock.calls.some(([proc]) => proc === "capabilities/confirmOpenApi")).toBe(false);
  await press("Add");
  expect(state.rpc).toHaveBeenCalledWith(
    "capabilities/confirmOpenApi",
    expect.objectContaining({
      name: "Example API",
      source: "https://example.test/spec.yaml",
      reviewToken: "review-one",
    }),
    expect.anything(),
  );
  expect(container.textContent).toContain("Example API");
});

it.each(["composio", "pipedream"])(
  "native-first unconfigured source defaults to available %s in the rendered chooser",
  async (broker) => {
    const original = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((proc: string) =>
      proc === "connections/list" ? Promise.resolve([]) : original(proc),
    );
    await render();
    const native = {
      ...item,
      connectorId: "native",
      slug: "gmail",
      name: "Gmail",
      connected: false,
      connectable: false,
    };
    const available = {
      ...item,
      connectorId: broker,
      slug: "gmail",
      name: "Gmail",
      connected: false,
    };
    await act(async () => resolveCatalog([native, available]));
    const add = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Add",
    );
    expect(add).toBeDefined();
    await act(async () => add!.click());
    const choice = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Connection source"]',
    )!;
    expect(choice.value).toBe(JSON.stringify([broker, "gmail"]));
    expect([...choice.options].map((option) => option.value)).toContain(
      JSON.stringify(["native", "gmail"]),
    );
    await act(async () => {
      choice.value = JSON.stringify(["native", "gmail"]);
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(choice.value).toBe(JSON.stringify(["native", "gmail"]));
  },
);

it("keeps Search visible and shows rows on a cold load until the first success", async () => {
  await render();
  expect(container.querySelector('input[placeholder="Search apps"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="integrations-loading"]')?.children).toHaveLength(8);
  await act(async () => resolveCatalog([item]));
  expect(container.querySelector('[data-testid="integrations-loading"]')).toBeNull();
  expect(container.textContent).toContain("Example appConnectedManage");
  expect(state.write).toHaveBeenCalledWith(expect.anything(), {
    catalog: [item],
    connections: [account],
  });
});
it("paints the cached list and Added state before replacing it in the background", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  await render();
  expect(container.textContent).toContain("Example appConnectedManage");
  expect(container.querySelector('[data-testid="integrations-loading"]')).toBeNull();
  await act(async () => resolveCatalog([{ ...item, name: "Refreshed app" }]));
  expect(container.textContent).toContain("Refreshed appConnectedManage");
});
it("keeps cached rows after a refresh failure and offers Retry", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  await render();
  await act(async () => rejectCatalog(new Error("Unavailable")));
  expect(container.textContent).toContain("Example appConnectedManage");
  const retry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Retry",
  );
  expect(retry).toBeDefined();
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "messaging/installations/list") return noSlack;
    return proc === "connections/catalog" ? [item] : proc === "connections/list" ? [account] : [];
  });
  await act(async () => retry?.click());
  expect(container.textContent).not.toContain("Retry");
});
it("offers Retry on a cold failure without leaving a loading placeholder", async () => {
  await render();
  await act(async () => rejectCatalog(new Error("Unavailable")));
  expect(container.textContent).toContain("Retry");
  expect(container.querySelector('[data-testid="integrations-loading"]')).toBeNull();
});
it("ignores a refresh after its scope changes", async () => {
  await render();
  state.current = false;
  state.scope.mockRejectedValue(new Error("session changed"));
  await act(async () => resolveCatalog([item]));
  expect(container.textContent).not.toContain("Example app");
  expect(state.write).not.toHaveBeenCalled();
});
it.each(["https://example.test/logo.svg?version=1", "https://example.test/logo.SVG#icon"])(
  "renders SVG catalog artwork with SvgUri: %s",
  async (logo) => {
    await render(<ConnectorIcon name="Example" logo={logo} size={32} />);
    expect(container.querySelector("svg")?.getAttribute("data-uri")).toBe(logo);
    expect(container.querySelector("img")).toBeNull();
    await act(async () =>
      container.querySelector("svg")?.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(container.textContent).toBe("E");
    await render(<ConnectorIcon name="Example" logo="https://example.test/new.svg" />);
    expect(container.querySelector("svg")).not.toBeNull();
  },
);
it("renders raster artwork with Image and falls back after failure", async () => {
  await render(<ConnectorIcon name="Example" logo="https://example.test/logo.png" />);
  expect(container.querySelector("img")?.getAttribute("src")).toContain("logo.png");
  await act(async () => container.querySelector("img")?.dispatchEvent(new Event("error")));
  expect(container.textContent).toBe("E");
});
it("falls back for absent logos and empty names", async () => {
  await render(<ConnectorIcon name=" example" logo={null} />);
  expect(container.textContent).toBe("E");
  await render(<ConnectorIcon name=" " />);
  expect(container.textContent).toBe("?");
});

it("persists a rename before a pending stale refresh can overwrite it", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  await render();
  const added = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Manage",
  );
  await act(async () => added?.click());
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Renamed",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  state.rpc.mockImplementation((proc: string) =>
    proc === "connections/rename"
      ? Promise.resolve({ ...account, displayName: "Renamed" })
      : Promise.resolve([]),
  );
  await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(state.write).toHaveBeenLastCalledWith(expect.anything(), {
    catalog: [item],
    connections: [{ ...account, displayName: "Renamed" }],
  });
  await act(async () => resolveCatalog([item]));
  expect(container.querySelector("input")?.value).toBe("Renamed");
  expect(state.write).toHaveBeenCalledTimes(1);
});

it.each(["Disconnect", "Uninstall source"])(
  "confirms and persists a local revoke after %s even when its final read fails",
  async (action) => {
    state.read.mockReturnValue({ catalog: [item], connections: [account] });
    await render();
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Manage")
        ?.click(),
    );
    let reads = 0;
    state.rpc.mockImplementation((proc: string) => {
      if (proc === "connections/list")
        return ++reads <= 2 ? Promise.resolve([account]) : Promise.reject(new Error("Unavailable"));
      return Promise.resolve([]);
    });
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === action)
        ?.click(),
    );
    expect(state.rpc.mock.calls.some(([proc]) => proc === "connections/revoke")).toBe(false);
    await act(async () => state.alert.mock.lastCall?.[2]?.at(-1)?.onPress());
    expect(state.write).toHaveBeenLastCalledWith(expect.anything(), {
      catalog: [{ ...item, connected: false }],
      connections: [{ ...account, status: "revoked" }],
    });
  },
);

it("persists a completed connection before refreshing", async () => {
  state.read.mockReturnValue({ catalog: [{ ...item, connected: false }], connections: [] });
  await render();
  state.rpc.mockImplementation((proc: string) => {
    if (proc === "connections/begin")
      return Promise.resolve({ connectionId: account.id, authorizationUrl: null });
    if (proc === "connections/complete") return Promise.resolve(account);
    if (proc === "connections/catalog") return Promise.reject(new Error("Unavailable"));
    return Promise.resolve([]);
  });
  const add = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Add",
  );
  await act(async () => add?.click());
  expect(state.write).toHaveBeenLastCalledWith(expect.anything(), {
    catalog: [item],
    connections: [account],
  });
  expect(container.textContent).toContain("Example appConnectedManage");
});

it.each(["1", undefined])(
  "completes account setup without preview notifications only in accountOnly=%s",
  async (accountOnly) => {
    state.params = { accountOnly };
    state.lastBot = "unrelated-last-bot";
    state.read.mockReturnValue({ catalog: [{ ...item, connected: false }], connections: [] });
    await render();
    state.rpc.mockImplementation((procedure: string) => {
      if (procedure === "connections/begin")
        return Promise.resolve({ connectionId: account.id, authorizationUrl: null });
      if (procedure === "connections/complete") return Promise.resolve(account);
      if (procedure === "connections/catalog") return Promise.reject(new Error("Unavailable"));
      return Promise.resolve([]);
    });
    const add = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Add",
    )!;
    expect(add).not.toBeUndefined();
    await act(async () => add.click());
    expect(state.rpc.mock.calls.some(([procedure]) => procedure === "connections/complete")).toBe(
      true,
    );
    const notifications = state.rpc.mock.calls.filter(
      ([procedure]) => procedure === "onboarding/appConnected",
    );
    expect(notifications).toHaveLength(accountOnly === "1" ? 0 : 1);
    expect(container.textContent).toContain("Example appConnectedManage");
  },
);

it("paints persisted cached rows while identity is pending or offline", async () => {
  state.persisted.mockResolvedValue({ userId: "user-a", spaceId: "space-a" });
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  let rejectIdentity!: (error: Error) => void;
  state.scope.mockReturnValue(
    new Promise((_, reject) => {
      rejectIdentity = reject;
    }),
  );
  await render();
  expect(container.textContent).toContain("Example appConnectedManage");
  expect(state.rpc).not.toHaveBeenCalled();
  await act(async () => rejectIdentity(new Error("offline")));
  expect(container.textContent).toContain("Example appConnectedManage");
  expect(container.textContent).toContain("Retry");
});

const slackWorkspace = {
  id: "workspace-one",
  botId: "bot-one",
  workspaceName: "Harbor Studio",
  installerName: "Installer",
  status: "active",
  revision: 1,
};

function serveSlack(list: () => unknown) {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (proc: string) =>
    proc === "messaging/installations/list" ? list() : original(proc),
  );
}

it("searches Slack workspaces by name without extra reads or caching installations", async () => {
  serveSlack(() => ({ available: true, workspaces: [slackWorkspace] }));
  await render();
  await act(async () => resolveCatalog([item]));
  expect(container.textContent).toContain("Slack workspaces");
  expect(container.textContent).not.toContain("Harbor Studio");
  await fillSource("Search apps", "  HArBor ");
  expect(container.textContent).not.toContain("No apps match your search.");
  expect(container.textContent).toMatch(/All appsConnected.*Slack workspaces.*Harbor Studio/);
  await press("Harbor Studio");
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/slack-workspaces",
    params: { spaceId: "space-a", installationId: "workspace-one" },
  });
  expect(state.rpc.mock.calls.filter(([proc]) => proc.startsWith("messaging/"))).toHaveLength(1);
  expect(state.write).toHaveBeenCalledWith(expect.anything(), {
    catalog: [item],
    connections: [account],
  });
  await fillSource("Search apps", "");
  expect(container.textContent).not.toContain("Harbor Studio");
});

it("filters the Slack shortcut and does not report an empty search alongside it", async () => {
  serveSlack(() => ({ available: true, workspaces: [] }));
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Example");
  expect(container.textContent).toContain("Example app");
  expect(container.textContent).not.toContain("Slack workspaces");
  await fillSource("Search apps", "  sLack ");
  expect(container.textContent).toContain("Slack workspaces");
  expect(container.textContent).not.toContain("No apps match your search.");
  await press("Connected");
  expect(container.textContent).not.toContain("Slack workspaces");
  expect(container.textContent).toContain("No apps match your search.");
});

it("limits connected Slack results to active installations in the verified Space", async () => {
  serveSlack(() => ({
    available: true,
    workspaces: [
      slackWorkspace,
      { ...slackWorkspace, id: "paused", workspaceName: "Harbor Press", status: "paused" },
    ],
  }));
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "harbor");
  expect(container.textContent).toContain("Harbor Press");
  await press("Connected");
  expect(container.textContent).toContain("Harbor Studio");
  expect(container.textContent).not.toContain("Harbor Press");
  await act(async () => changeScope());
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(state.push).not.toHaveBeenCalled();
});

async function appState(value: string) {
  await act(async () => {
    state.appState = value;
    for (const listener of state.appListeners) listener(value);
  });
}

it("refreshes only Slack on foreground return while keeping the connected search", async () => {
  let status = "active";
  serveSlack(() => ({ available: true, workspaces: [{ ...slackWorkspace, status }] }));
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Harbor");
  await press("Connected");
  expect(container.textContent).toContain("Harbor Studio");
  state.rpc.mockClear();

  await appState("inactive");
  await appState("active");
  expect(state.rpc).not.toHaveBeenCalled();
  await appState("background");
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).not.toContain("No apps match your search.");
  status = "paused";
  await appState("inactive");
  expect(state.rpc).not.toHaveBeenCalled();
  await appState("active");
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).toContain("No apps match your search.");

  await appState("background");
  status = "active";
  await appState("active");
  expect(container.textContent).toContain("Harbor Studio");
  await press("Harbor Studio");
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/slack-workspaces",
    params: { spaceId: "space-a", installationId: "workspace-one" },
  });
  expect(state.rpc.mock.calls.map(([proc]) => proc)).toEqual([
    "messaging/installations/list",
    "messaging/installations/list",
  ]);
});

it("waits for Slack before reporting no connected apps after a return", async () => {
  const pending = importDeferred<void>();
  let status = "active";
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "connections/catalog") return [{ ...item, connected: false }];
    if (proc !== "messaging/installations/list") return [];
    if (status === "offline") {
      await pending.promise;
      throw new Error("Offline");
    }
    return { available: true, workspaces: [{ ...slackWorkspace, status }] };
  });
  await render();
  await press("Connected");
  expect(container.textContent).toContain("Slack workspaces");

  await appState("background");
  status = "offline";
  await appState("active");
  expect(container.textContent).not.toContain("Slack workspaces");
  expect.soft(container.textContent).not.toContain("No connected apps.");
  await act(async () => pending.resolve());
  expect(container.textContent).toContain("Couldn't load messaging settings");
  expect.soft(container.textContent).not.toContain("No connected apps.");

  status = "active";
  await press("Retry");
  expect(container.textContent).toContain("Slack workspaces");
  expect(container.textContent).not.toContain("Couldn't load messaging settings");
  await appState("background");
  status = "paused";
  await appState("active");
  expect(container.textContent).not.toContain("Slack workspaces");
  expect(container.textContent).toContain("No connected apps.");
});

it("ignores a late Slack read across background and does not refresh a blurred page", async () => {
  const pending = importDeferred<unknown>();
  let loading = true;
  serveSlack(() => (loading ? pending.promise : noSlack));
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Harbor");
  await appState("background");
  const read = state.rpc.mock.calls.find(([proc]) => proc === "messaging/installations/list");
  expect(read?.[2].signal.aborted).toBe(true);
  loading = false;
  await appState("active");
  await act(async () => pending.resolve({ available: true, workspaces: [slackWorkspace] }));
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).toContain("No apps match your search.");

  state.focused = false;
  await render();
  state.rpc.mockClear();
  await appState("background");
  await appState("active");
  expect(state.rpc).not.toHaveBeenCalled();
});

it("hides Slack management in an account-only flow", async () => {
  state.params = { accountOnly: "1" };
  serveSlack(() => ({ available: true, workspaces: [slackWorkspace] }));
  await render();
  await appState("background");
  await appState("active");
  await act(async () => resolveCatalog([item]));
  expect(container.textContent).not.toContain("Slack workspaces");
  await fillSource("Search apps", "Harbor");
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).toContain("No apps match your search.");
  expect(state.rpc.mock.calls.some(([proc]) => proc === "messaging/installations/list")).toBe(
    false,
  );
});

it("does not flash an empty Slack result during discovery or accept a late reply from another Space", async () => {
  const pending = importDeferred<unknown>();
  serveSlack(() => pending.promise);
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Harbor");
  expect(container.textContent).not.toContain("No apps match your search.");
  await act(async () => changeScope());
  await act(async () => pending.resolve({ available: true, workspaces: [slackWorkspace] }));
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).toContain("No apps match your search.");
});

it("keeps the Slack search during a failed read and only opens results in a settled Space", async () => {
  let available = false;
  serveSlack(() => {
    if (!available) throw new Error("Offline");
    return { available, workspaces: [slackWorkspace] };
  });
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Harbor");
  expect(container.textContent).toContain("Couldn't load messaging settings");
  expect(container.textContent).not.toContain("No apps match your search.");
  available = true;
  await press("Retry");
  expect(container.textContent).not.toContain("Couldn't load messaging settings");
  state.recovering = true;
  await press("Harbor Studio");
  expect(state.push).not.toHaveBeenCalled();
});

it("keeps disabled Slack installations manageable without calling them connected", async () => {
  serveSlack(() => ({ available: false, workspaces: [slackWorkspace] }));
  await render();
  await act(async () => resolveCatalog([item]));
  await fillSource("Search apps", "Harbor");
  expect(container.textContent).toContain("Harbor Studio");
  await press("Connected");
  expect(container.textContent).not.toContain("Harbor Studio");
  expect(container.textContent).toContain("No apps match your search.");
});

it("opens native Slack settings for the verified Space after retrying a failed read", async () => {
  let reads = 0;
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc !== "messaging/installations/list") return [];
    if (++reads === 1) throw new Error("temporary fixture failure");
    return {
      available: true,
      workspaces: [],
    };
  });
  await render();
  expect(container.textContent).toContain("Couldn't load messaging settings");
  expect(container.textContent).not.toContain("Manage Slack messaging in browser");
  await press("Retry");
  expect(reads).toBe(2);
  expect(container.textContent).not.toContain("Manage Slack messaging in browser");
  await press("Slack workspaces");
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/slack-workspaces",
    params: { spaceId: "space-a" },
  });
  expect(container.textContent).not.toContain("Couldn't load messaging settings");
});

it("rebuilds a stale space and continues refreshing while the screen stays open", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  await render();
  state.current = false;
  state.scope.mockImplementation(async () => {
    state.current = true;
    return { userId: "user-a", spaceId: "space-b" };
  });
  state.read.mockReturnValue(null);
  state.rpc.mockImplementation((proc: string) =>
    Promise.resolve(
      proc === "connections/catalog" ? [{ ...item, name: "Recovered app", connected: false }] : [],
    ),
  );
  await act(async () => resolveCatalog([item]));
  expect(state.scope).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain("Example app");
  expect(container.textContent).toContain("Recovered appAdd");
  expect(state.write).toHaveBeenLastCalledWith(
    { userId: "user-a", spaceId: "space-b" },
    {
      catalog: [{ ...item, name: "Recovered app", connected: false }],
      connections: [],
    },
  );
});

it("keeps sources loading when a rename cancels the catalog refresh", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  let resolveSources!: (value: unknown[]) => void;
  const sources = new Promise<unknown[]>((resolve) => {
    resolveSources = resolve;
  });
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/list" ? sources : original(proc),
  );
  await render();
  await act(async () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Manage")?.click(),
  );
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Renamed",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  state.rpc.mockImplementation((proc: string) =>
    proc === "connections/rename"
      ? Promise.resolve({ ...account, displayName: "Renamed" })
      : original(proc),
  );
  await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await act(async () => resolveCatalog([item]));
  await act(async () =>
    resolveSources([
      { id: "source-a", name: "Installed source", kind: "mcp", source: "https://example.test/mcp" },
    ]),
  );
  await act(async () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Back")?.click(),
  );
  await act(async () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Advanced")?.click(),
  );
  expect(container.textContent).toContain("Installed source");
  expect(container.textContent).not.toContain("No custom sources installed.");
  expect([...container.querySelectorAll("button")].some((b) => b.textContent === "Remove")).toBe(
    true,
  );
});

it("refreshes a different space on focus return and rejects the blurred refresh", async () => {
  state.read.mockReturnValue({ catalog: [item], connections: [account] });
  await render();
  state.focused = false;
  await render();
  await act(async () => resolveCatalog([{ ...item, name: "Late old app" }]));
  expect(container.textContent).not.toContain("Late old app");
  state.current = false;
  state.scope.mockImplementation(async () => {
    state.current = true;
    return { userId: "user-a", spaceId: "space-b" };
  });
  state.read.mockReturnValue(null);
  let resolveNew!: (items: (typeof item)[]) => void;
  const pending = new Promise<(typeof item)[]>((resolve) => {
    resolveNew = resolve;
  });
  state.rpc.mockImplementation((proc: string) =>
    proc === "connections/catalog" ? pending : Promise.resolve([]),
  );
  state.focused = true;
  await render();
  expect(container.textContent).not.toContain("Example app");
  expect(container.querySelector('[data-testid="integrations-loading"]')).not.toBeNull();
  await act(async () => resolveNew([{ ...item, name: "New space app", connected: false }]));
  expect(container.textContent).toContain("New space appAdd");
  expect(state.scope).toHaveBeenCalledTimes(2);
});

it.each(["rename", "revoke", "uninstall", "connect"])(
  "rejects a late %s result after an in-place space recovery",
  async (action) => {
    state.read.mockReturnValue({ catalog: [item], connections: [account] });
    await render();
    await act(async () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Manage")?.click(),
    );
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const original = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((proc: string) => {
      if (
        proc === "connections/rename" ||
        proc === "connections/revoke" ||
        proc === "connections/complete"
      )
        return pending;
      if (proc === "connections/begin")
        return Promise.resolve({ connectionId: account.id, authorizationUrl: null });
      return original(proc);
    });
    if (action === "rename") {
      const input = container.querySelector("input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "Old space rename",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    } else {
      const label =
        action === "revoke"
          ? "Disconnect"
          : action === "uninstall"
            ? "Uninstall source"
            : "Add account";
      await act(async () =>
        [...container.querySelectorAll("button")].find((b) => b.textContent === label)?.click(),
      );
    }
    if (action === "revoke" || action === "uninstall")
      await act(async () => state.alert.mock.lastCall?.[2]?.at(-1)?.onPress());
    expect(state.rpc).toHaveBeenCalledWith(
      action === "rename"
        ? "connections/rename"
        : action === "connect"
          ? "connections/complete"
          : "connections/revoke",
      expect.anything(),
    );
    state.current = false;
    state.scope.mockImplementation(async () => {
      state.current = true;
      return { userId: "user-a", spaceId: "space-b" };
    });
    state.read.mockReturnValue(null);
    state.rpc.mockImplementation((proc: string) =>
      Promise.resolve(
        proc === "connections/catalog"
          ? [{ ...item, name: "New space app", connected: false }]
          : [],
      ),
    );
    await act(async () => resolveCatalog([item]));
    expect(container.textContent).toContain("New space appAdd");
    const writes = state.write.mock.calls.length;
    await act(async () => finish({ ...account, displayName: "Old space rename" }));
    expect(state.write).toHaveBeenCalledTimes(writes);
    expect(state.write).toHaveBeenLastCalledWith(
      { userId: "user-a", spaceId: "space-b" },
      {
        catalog: [{ ...item, name: "New space app", connected: false }],
        connections: [],
      },
    );
    expect(container.textContent).not.toContain("Old space rename");
  },
);

it("ignores an old focus identity error after the new focus succeeds", async () => {
  let failIdentity!: (reason: Error) => void;
  const pending = new Promise((_, reject) => {
    failIdentity = reject;
  });
  state.scope.mockReturnValueOnce(pending);
  await render();
  state.focused = false;
  await render();
  state.scope.mockResolvedValue({ userId: "user-a", spaceId: "space-b" });
  state.rpc.mockImplementation(async (proc: string) => {
    if (proc === "messaging/installations/list") return noSlack;
    return proc === "connections/catalog"
      ? [{ ...item, name: "New space app", connected: false }]
      : [];
  });
  state.focused = true;
  await render();
  expect(container.textContent).toContain("New space appAdd");
  await act(async () => failIdentity(new Error("Old focus failed")));
  expect(container.textContent).not.toContain("Old focus failed");
  expect(container.textContent).not.toContain("Retry");
  expect(container.textContent).toContain("New space appAdd");
});

it("shows a matching Executor settings shortcut only after the current owner check", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  expect(container.textContent).not.toContain("Server integrations");
  expect(state.rpc.mock.calls.some(([path]) => path === "integrationSetup/get")).toBe(false);
  state.rpc.mockResolvedValueOnce({ canConfigure: true });
  await fillSource("Search apps", "  eXecUtOr ");
  expect(container.textContent).not.toContain("No apps match your search.");
  await press("ExecutorServer integrations");
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/integration-setup",
    params: { provider: "executor" },
  });
  expect(
    state.rpc.mock.calls.some(
      ([path]) => path === "integrationSetup/save" || path === "mcp/servers/create",
    ),
  ).toBe(false);
  await press("Connected");
  expect(container.textContent).not.toContain("Server integrations");
});

it.each([false, null, "true"])(
  "does not offer server settings without explicit permission (%j)",
  async (canConfigure) => {
    await render();
    await act(async () => resolveCatalog([item]));
    state.rpc.mockResolvedValueOnce({ canConfigure });
    await fillSource("Search apps", "Executor");
    expect(container.textContent).not.toContain("Server integrations");
    expect(container.textContent).toContain("No apps match your search.");
  },
);

it("fails closed on a failed permission check and keeps ordinary results available", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  state.rpc.mockRejectedValueOnce(new Error("internal diagnostic"));
  await fillSource("Search apps", "Executor");
  expect(container.textContent).not.toContain("internal diagnostic");
  expect(container.textContent).not.toContain("Server integrations");
  await fillSource("Search apps", "Example");
  expect(container.textContent).toContain("Example app");
});

it("does not offer setup to an account-only flow", async () => {
  state.params = { accountOnly: "1" };
  await render();
  await act(async () => resolveCatalog([item]));
  state.rpc.mockResolvedValueOnce({ canConfigure: true });
  await fillSource("Search apps", "Executor");
  expect(container.textContent).not.toContain("Server integrations");
});

it("rechecks a matching search after space recovery without requiring a blur or a new query", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  state.rpc.mockResolvedValueOnce({ canConfigure: false });
  await fillSource("Search apps", "exec");
  expect(container.textContent).toContain("No apps match your search.");

  const current = importDeferred<{ canConfigure: boolean }>();
  state.rpc.mockReturnValueOnce(current.promise);
  await act(async () => {
    changeScope();
  });
  expect(container.textContent).not.toContain("Server integrations");
  expect(container.textContent).not.toContain("No apps match your search.");
  await fillSource("Search apps", "executor");
  await act(async () => current.resolve({ canConfigure: true }));
  const checks = state.rpc.mock.calls.filter(([path]) => path === "integrationSetup/get");
  expect(checks.map(([, , options]) => !!options.skipSpaceAuthRecovery)).toEqual([false, true]);
  await press("ExecutorServer integrations");
  expect(state.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/integration-setup",
    params: { provider: "executor" },
  });
});

it("removes a previous owner shortcut until the current scope grants access", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  state.rpc.mockResolvedValueOnce({ canConfigure: true });
  await fillSource("Search apps", "executor");
  expect(container.textContent).toContain("Server integrations");

  const current = importDeferred<{ canConfigure: boolean }>();
  state.rpc.mockReturnValueOnce(current.promise);
  await act(async () => {
    changeScope();
  });
  expect(container.textContent).not.toContain("Server integrations");
  await act(async () => current.resolve({ canConfigure: false }));
  expect(state.rpc.mock.calls.filter(([path]) => path === "integrationSetup/get")).toHaveLength(2);
  expect(container.textContent).toContain("No apps match your search.");
  expect(state.push).not.toHaveBeenCalled();

  await fillSource("Search apps", "Example");
  await act(async () => {
    changeScope();
  });
  expect(state.rpc.mock.calls.filter(([path]) => path === "integrationSetup/get")).toHaveLength(2);
});

it("does not offer Executor or query the provisional Space while recovery is pending", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  state.rpc.mockResolvedValue({ canConfigure: true });
  await fillSource("Search apps", "exec");
  expect(container.textContent).toContain("Server integrations");
  state.recovering = true;
  await act(async () => {
    changeScope();
  });
  expect(container.textContent).not.toContain("Server integrations");
  expect(state.rpc.mock.calls.filter(([path]) => path === "integrationSetup/get")).toHaveLength(1);
  state.recovering = false;
  await act(async () => {
    for (const notify of state.pendingListeners) notify();
  });
  expect(container.textContent).toContain("Server integrations");
  expect(state.rpc.mock.calls.filter(([path]) => path === "integrationSetup/get")).toHaveLength(2);
});

it("ignores an owner result that arrives after the scope changed", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  let grant!: (v: { canConfigure: boolean }) => void;
  state.rpc.mockReturnValueOnce(
    new Promise((resolve) => {
      grant = resolve;
    }),
  );
  await fillSource("Search apps", "exec");
  expect(container.textContent).not.toContain("No apps match your search.");
  await act(async () => {
    changeScope();
    grant({ canConfigure: true });
  });
  expect(container.textContent).not.toContain("Server integrations");
  expect(state.push).not.toHaveBeenCalled();
});

it("opens MCP management from the app list and its search without installing a tool source", async () => {
  await render();
  await act(async () => resolveCatalog([item]));
  expect(container.textContent).toContain("MCP servers");
  await fillSource("Search apps", "mcp");
  expect(container.textContent).not.toContain("No apps match your search.");
  await press("MCP servers");
  expect(state.push).toHaveBeenCalledWith("/(settings)/mcp");
  expect(state.rpc.mock.calls.some(([name]) => name === "capabilities/install")).toBe(false);
});

it("a Native route hint selects the exact live Native app without starting account authorization", async () => {
  state.params = { app: "google-calendar", botId: "card-bot" };
  await render();
  const native = {
    ...item,
    connectorId: "native",
    slug: "google-calendar",
    name: "Google Calendar",
    connected: false,
  };
  await act(async () => resolveCatalog([{ ...native, connectorId: "composio" }, native]));
  expect(state.rpc).toHaveBeenCalledWith("connections/tools", {
    connectorId: "native",
    provider: "google-calendar",
  });
  expect(container.querySelector('input[placeholder="Search apps"]')).toBeNull();
  expect(container.textContent).toContain("Google Calendar");
  expect(
    state.rpc.mock.calls.some(
      ([proc]) => proc === "connections/begin" || proc === "nativeConnectors/begin",
    ),
  ).toBe(false);
});

it.each([{ app: "notion" }, { app: "unknown-app" }, { app: ["google-calendar"] }])(
  "ignores an unavailable or invalid app route hint: $app",
  async ({ app }) => {
    state.params = { app, botId: "card-bot" };
    await render();
    await act(async () =>
      resolveCatalog([
        {
          ...item,
          connectorId: "native",
          slug: "google-calendar",
          name: "Google Calendar",
          connected: false,
        },
      ]),
    );
    expect(container.querySelector('input[placeholder="Search apps"]')).not.toBeNull();
    expect(
      state.rpc.mock.calls.some(
        ([proc]) =>
          proc === "connections/tools" ||
          proc === "connections/begin" ||
          proc === "nativeConnectors/begin",
      ),
    ).toBe(false);
  },
);

const importPreview = {
  status: "ready",
  target: "https://service.example.test",
  operations: [{ id: "listItems", method: "GET", path: "/items", readOnly: true }],
  diagnostics: [],
  counts: { discovered: 1, accepted: 1, rejected: 0, omittedDiagnostics: 0 },
  reviewToken: "review-kept",
  expiresAt: "2027-01-01T00:00:00Z",
};
function importDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function beginImport() {
  await render();
  await act(async () => resolveCatalog([]));
  await press("Advanced");
  await press("Add OpenAPI");
  await fillSource("Display name", "Example API");
  await fillSource("https://example.com/openapi.json", "https://example.test/spec.yaml");
  await press("No authentication");
  await fillSource("Bearer token", "initial-secret");
}

it("keeps a new native credential after a delayed preview for the edited draft", async () => {
  const original = state.rpc.getMockImplementation()!;
  const wait = importDeferred<typeof importPreview>();
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi" ? wait.promise : original(proc),
  );
  await beginImport();
  await press("Preview");
  await fillSource("Bearer token", "new-secret");
  await act(async () => wait.resolve(importPreview));
  expect(container.querySelector('[data-testid="openapi-import-review"]')).toBeNull();
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="Bearer token"]')?.value,
  ).toBe("new-secret");
});

it("keeps a reopened native source form when an earlier confirmation returns", async () => {
  const original = state.rpc.getMockImplementation()!;
  const wait = importDeferred<unknown>();
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi"
      ? Promise.resolve(importPreview)
      : proc === "capabilities/confirmOpenApi"
        ? wait.promise
        : original(proc),
  );
  await beginImport();
  await press("Preview");
  await press("Add");
  await press("Close");
  await press("Add OpenAPI");
  await fillSource("Display name", "New draft");
  await press("No authentication");
  await fillSource("Bearer token", "new-secret");
  await act(async () =>
    wait.resolve({
      status: "installed",
      replayed: false,
      install: {
        id: "install-one",
        kind: "api",
        name: "Old API",
        source: "https://example.test/spec.yaml",
        config: {},
        version: null,
        digest: null,
        secretConfigured: true,
        createdAt: "2026-01-01",
      },
    }),
  );
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.value,
  ).toBe("New draft");
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="Bearer token"]')?.value,
  ).toBe("new-secret");
  expect(container.textContent).not.toContain("Old API");
});

it("uses a read-only receipt check and keeps the original native retry token", async () => {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi"
      ? Promise.resolve(importPreview)
      : proc === "capabilities/confirmOpenApi"
        ? Promise.reject(new Error("Lost response"))
        : proc === "capabilities/openApiReceipt"
          ? Promise.resolve({ status: "pending", diagnostics: [] })
          : original(proc),
  );
  await beginImport();
  await press("Preview");
  await press("Add");
  expect(container.textContent).toContain("Could not confirm installation.");
  await press("Check status");
  expect(state.rpc).toHaveBeenCalledWith(
    "capabilities/openApiReceipt",
    { reviewToken: "review-kept" },
    expect.anything(),
  );
  expect(
    state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/confirmOpenApi"),
  ).toHaveLength(1);
  await press("Retry");
  const confirms = state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/confirmOpenApi");
  expect(confirms).toHaveLength(2);
  expect(confirms[1]![1]).toEqual(confirms[0]![1]);
  expect(
    state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/previewOpenApi"),
  ).toHaveLength(1);
});

it("closes the reviewed native credential on an actor or Space epoch change", async () => {
  const original = state.rpc.getMockImplementation()!;
  const wait = importDeferred<typeof importPreview>();
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi" ? wait.promise : original(proc),
  );
  await beginImport();
  await press("Preview");
  await act(async () => {
    changeScope(2);
  });
  await act(async () => wait.resolve(importPreview));
  expect(container.querySelector('[data-testid="openapi-import-review"]')).toBeNull();
  expect(container.querySelector('input[placeholder="Bearer token"]')).toBeNull();
});

it("ignores a native preview when its screen loses focus", async () => {
  const original = state.rpc.getMockImplementation()!;
  const wait = importDeferred<typeof importPreview>();
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi" ? wait.promise : original(proc),
  );
  await beginImport();
  await press("Preview");
  state.focused = false;
  await render();
  await act(async () => wait.resolve(importPreview));
  expect(container.querySelector('[data-testid="openapi-import-review"]')).toBeNull();
});

it("locks the submitted native credential while a receipt is unknown", async () => {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi"
      ? Promise.resolve(importPreview)
      : proc === "capabilities/confirmOpenApi"
        ? Promise.reject(new Error("Lost response"))
        : original(proc),
  );
  await beginImport();
  await press("Preview");
  await press("Add");
  expect(
    container.querySelector<HTMLInputElement>('input[placeholder="Bearer token"]')?.disabled,
  ).toBe(true);
  expect(
    [...container.querySelectorAll("button")].some(
      (button) => button.textContent === "Check status" && !button.disabled,
    ),
  ).toBe(true);
});

it("hides Ready for an invalid native preview while retaining rejection diagnostics and Preview again", async () => {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((proc: string) =>
    proc === "capabilities/previewOpenApi"
      ? Promise.resolve({
          ...importPreview,
          status: "invalid",
          operations: [],
          reviewToken: null,
          expiresAt: null,
          diagnostics: [
            { scope: "operation", code: "external_reference", operationId: "unsafeInput" },
          ],
          counts: { discovered: 1, accepted: 0, rejected: 1, omittedDiagnostics: 0 },
        })
      : original(proc),
  );
  await beginImport();
  await press("Preview");
  const review = container.querySelector('[data-testid="openapi-import-review"]');
  expect(review?.textContent).not.toContain("Ready");
  expect(review?.textContent).toContain("Not imported · 1");
  expect(review?.textContent).toContain("unsafeInput");
  expect(review?.textContent).toContain("External references are not supported.");
  expect(review?.textContent).toContain("Preview again");
});

const manualSourceKinds = ["mcp", "graphql", "executor", "treg"] as const;
type ManualSourceKind = (typeof manualSourceKinds)[number];
const manualSourceEntries = {
  mcp: { label: "Add MCP tool source", url: "https://example.com/mcp", credential: "Bearer token" },
  graphql: { label: "Add GraphQL", url: "https://example.com/graphql", credential: "Bearer token" },
  executor: {
    label: "Add Executor",
    url: "https://executor.example/mcp",
    credential: "Executor token",
  },
  treg: { label: "Add Treg", url: null, credential: "Treg token" },
} as const;
async function openManualSource(kind: ManualSourceKind, name = `Manual ${kind}`) {
  await press(manualSourceEntries[kind].label);
  await fillSource("Display name", name);
  const sourcePlaceholder = manualSourceEntries[kind].url;
  if (sourcePlaceholder) await fillSource(sourcePlaceholder, `https://manual.example.test/${kind}`);
  if (kind === "mcp" || kind === "graphql") await press("No authentication");
  await fillSource(manualSourceEntries[kind].credential, "original-secret");
}

it.each(manualSourceKinds)(
  "keeps native %s manual installation single-flight through edit attempts and unrelated removal",
  async (kind) => {
    const original = state.rpc.getMockImplementation()!;
    const wait = importDeferred<unknown>();
    const installed = {
      id: `manual-${kind}`,
      kind: kind === "graphql" ? "graphql" : "mcp",
      name: `Manual ${kind}`,
      source: `https://manual.example.test/${kind}`,
    };
    let listed = [{ ...installed, id: "earlier-source", name: "Earlier source" }];
    state.rpc.mockImplementation((proc: string) =>
      proc === "capabilities/install"
        ? wait.promise
        : proc === "capabilities/list"
          ? Promise.resolve(listed)
          : proc === "capabilities/remove"
            ? Promise.resolve({ ok: true })
            : original(proc),
    );
    await render();
    await act(async () => resolveCatalog([]));
    await press("Advanced");
    await openManualSource(kind);
    const submit = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Verify and add",
    )!;
    await act(async () => {
      submit.click();
      submit.click();
    });
    expect(state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/install")).toHaveLength(
      1,
    );
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>(
        `input[placeholder="${manualSourceEntries[kind].credential}"]`,
      )?.disabled,
    ).toBe(true);
    await fillSource("Display name", "Ignored edit");
    await fillSource(manualSourceEntries[kind].credential, "ignored-secret");
    if (manualSourceEntries[kind].url)
      await fillSource(manualSourceEntries[kind].url!, "https://ignored.example.test");
    if (kind === "mcp" || kind === "graphql") await press("Bearer authentication");
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.value,
    ).toBe(`Manual ${kind}`);
    expect(
      container.querySelector<HTMLInputElement>(
        `input[placeholder="${manualSourceEntries[kind].credential}"]`,
      )?.value,
    ).toBe("original-secret");
    await press("Remove");
    expect(submit.disabled).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.disabled,
    ).toBe(true);
    await act(async () => submit.click());
    const submitted = state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/install");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]![1].credential).toBe("original-secret");
    listed = [installed];
    await act(async () => wait.resolve(installed));
    expect(container.querySelector('input[placeholder="Display name"]')).toBeNull();
    expect(
      container.querySelector(`input[placeholder="${manualSourceEntries[kind].credential}"]`),
    ).toBeNull();
    expect(container.textContent).toContain(`Manual ${kind}`);
    expect(state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/list")).toHaveLength(2);
  },
);

it.each(manualSourceKinds)(
  "does not let a closed native %s attempt clear a replacement credential or lock",
  async (kind) => {
    const original = state.rpc.getMockImplementation()!;
    const old = importDeferred<unknown>();
    const current = importDeferred<unknown>();
    let calls = 0;
    state.rpc.mockImplementation((proc: string) =>
      proc === "capabilities/install"
        ? ++calls === 1
          ? old.promise
          : current.promise
        : original(proc),
    );
    await render();
    await act(async () => resolveCatalog([]));
    await press("Advanced");
    await openManualSource(kind);
    await press("Verify and add");
    await press("Close");
    await openManualSource(kind, "Replacement draft");
    await fillSource(manualSourceEntries[kind].credential, "new-secret");
    await press("Verify and add");
    await act(async () => old.resolve({}));
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.value,
    ).toBe("Replacement draft");
    expect(
      container.querySelector<HTMLInputElement>(
        `input[placeholder="${manualSourceEntries[kind].credential}"]`,
      )?.value,
    ).toBe("new-secret");
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.disabled,
    ).toBe(true);
    expect(state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/list")).toHaveLength(1);
    await act(async () => current.resolve({}));
    expect(container.querySelector('input[placeholder="Display name"]')).toBeNull();
    expect(state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/list")).toHaveLength(2);
  },
);

it.each(["kind", "actor-space"])(
  "abandons native manual observation on an explicit %s change without clearing the new draft",
  async (boundary) => {
    const original = state.rpc.getMockImplementation()!;
    const wait = importDeferred<unknown>();
    state.rpc.mockImplementation((proc: string) =>
      proc === "capabilities/install" ? wait.promise : original(proc),
    );
    await render();
    await act(async () => resolveCatalog([]));
    await press("Advanced");
    await openManualSource("mcp");
    await press("Verify and add");
    if (boundary === "actor-space")
      await act(async () => {
        changeScope(2);
      });
    await openManualSource("graphql", "Next draft");
    await fillSource("Bearer token", "next-secret");
    await act(async () => wait.resolve({}));
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.value,
    ).toBe("Next draft");
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Bearer token"]')?.value,
    ).toBe("next-secret");
    expect(
      container.querySelector<HTMLInputElement>('input[placeholder="Display name"]')?.disabled,
    ).toBe(false);
    expect(state.rpc.mock.calls.filter(([proc]) => proc === "capabilities/list")).toHaveLength(1);
  },
);

it("saves a GitHub working repository and warns if access is removed", async () => {
  const data = {
    selectedId: null as number | null,
    manageUrl: "https://github.com/settings/installations/88",
    contentsReadable: true,
    repositories: [{ id: 7, fullName: "fixture/example" }],
  };
  state.rpc.mockImplementation(async (proc: string, input: { repositoryId?: number }) => {
    if (proc === "connections/catalog")
      return [{ ...item, slug: "github", connectorId: "native", name: "GitHub" }];
    if (proc === "connections/list")
      return [{ ...account, provider: "github", connectorId: "native" }];
    if (proc === "nativeConnectors/githubRepositories") return data;
    if (proc === "nativeConnectors/selectGithubRepository") {
      data.selectedId = input.repositoryId ?? null;
      return data;
    }
    return [];
  });
  await render();
  await press("Manage");
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Working repository"]',
  )!;
  expect(select).toBeTruthy();
  await act(async () => {
    select.value = "7";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await press("Save");
  expect(data.selectedId).toBe(7);
  expect(container.textContent).toContain("Manage access on GitHub");
  data.repositories = [];
  await press("Refresh");
  expect(container.textContent).toContain("The selected repository is no longer accessible.");
});
