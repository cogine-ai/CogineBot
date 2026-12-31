// @vitest-environment jsdom
import type { McpServer } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IntegrationSetup from "../app/(settings)/integration-setup";
import McpSettings from "../app/(settings)/mcp";
import { resetI18nForTests } from "./i18n";

type ExitHandler = (event: { data: { action: typeof exitAction } }) => void;

const state = vi.hoisted(() => ({
  params: {} as { serverId?: string; mode?: string; provider?: string },
  generation: 0,
  recovering: false,
  selection: "space" as string | null,
  scope: vi.fn(),
  rpc: vi.fn(),
  alert: vi.fn(),
  prevent: undefined as ExitHandler | undefined,
  dispatch: vi.fn(),
  link: vi.fn(),
  open: vi.fn(),
  listeners: new Set<() => void>(),
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), canGoBack: () => true },
}));

vi.mock("expo-router/react-navigation", () => ({
  usePreventRemove: (dirty: boolean, handler: ExitHandler) => {
    state.prevent = dirty ? handler : undefined;
  },
}));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  Stack: { Screen: () => null },
  useIsFocused: () => true,
  useLocalSearchParams: () => state.params,
  useRouter: () => state.router,
}));
vi.mock("../components/native-segmented-control", () => ({
  NativeSegmentedControl: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (choice: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} type="button" onClick={() => onChange(value)}>
        {label}
      </button>
    )),
}));
vi.mock("./settings-sheet", () => ({ closeSettingsSheet: vi.fn() }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: state.open }));
vi.mock("./integrations-cache", () => ({
  integrationsCacheScope: state.scope,
}));
vi.mock("./api", () => ({
  isSpaceSelectionSettled: () => !state.recovering,
  subscribeSpaceSelectionPending: (notify: () => void) => {
    state.listeners.add(notify);
    return () => state.listeners.delete(notify);
  },
  selectedSpaceId: () => state.selection,
  rpc: state.rpc,
  captureApiRequestContext: async () => ({ headers: {} }),
}));
vi.mock("./mobile-scope", () => ({
  captureMobileScope: () => state.generation,
  mobileScopeKey: () => String(state.generation),
  isMobileScopeCurrent: (generation: number) => generation === state.generation,
  subscribeMobileScope: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("./native", () => ({
  native: {},
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({
    label,
    children,
    footer,
  }: {
    label?: string;
    children: ReactNode;
    footer?: string;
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
    value,
    trailing,
    onPress,
    disabled,
  }: {
    title: string;
    detail?: string;
    value?: string;
    trailing?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <div>
      {onPress ? (
        <button type="button" disabled={disabled} onClick={onPress}>
          {title}
        </button>
      ) : (
        title
      )}
      {detail}
      {value}
      {trailing}
    </div>
  ),
}));
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    choices,
    onChange,
  }: {
    choices: { key: string; label: string }[];
    onChange: (value: string) => void;
  }) =>
    choices.map(({ key, label }) => (
      <button key={key} type="button" onClick={() => onChange(key)}>
        {label}
      </button>
    )),
}));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({
    value,
    onValueChange,
    accessibilityLabel: label,
  }: {
    value: boolean;
    onValueChange: (v: boolean) => void;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-pressed={value} onClick={() => onValueChange(!value)}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Alert: { alert: state.alert },
    Linking: { openURL: state.link },
    ActivityIndicator: () => <span role="progressbar" />,
    RefreshControl: ({
      accessibilityLabel,
      refreshing,
      onRefresh,
    }: {
      accessibilityLabel?: string;
      refreshing: boolean;
      onRefresh?: () => void;
    }) =>
      onRefresh ? (
        <button
          type="button"
          aria-label={accessibilityLabel}
          disabled={refreshing}
          onClick={onRefresh}
        >
          {accessibilityLabel ? "Pull to refresh" : "Refresh servers"}
        </button>
      ) : null,
    Text: view,
    View: view,
    ScrollView: ({
      children,
      refreshControl,
    }: {
      children?: ReactNode;
      refreshControl?: ReactNode;
    }) => (
      <div>
        {refreshControl}
        {children}
      </div>
    ),
    Modal: view,
    StyleSheet: { create: (styles: unknown) => styles },
    TextInput: ({
      accessibilityLabel,
      value,
      onChangeText,
      secureTextEntry,
      keyboardType,
      multiline,
    }: {
      accessibilityLabel: string;
      value: string;
      onChangeText: (s: string) => void;
      secureTextEntry?: boolean;
      keyboardType?: string;
      multiline?: boolean;
    }) =>
      multiline ? (
        <textarea
          aria-label={accessibilityLabel}
          value={value}
          onChange={(e) => onChangeText(e.target.value)}
        />
      ) : (
        <input
          aria-label={accessibilityLabel}
          data-keyboard={keyboardType}
          type={secureTextEntry ? "password" : "text"}
          value={value}
          onChange={(e) => onChangeText(e.target.value)}
        />
      ),
  };
});

const row = {
  id: "one",
  spaceId: "space",
  name: "Notes",
  slug: "notes",
  description: "",
  transport: "streamable_http",
  endpoint: "https://example.test/mcp?private=hidden",
  command: null,
  args: [],
  envKeys: [],
  headerKeys: [],
  hasSecret: false,
  enabled: true,
  oauthStatus: "none",
  verbatimResults: false,
  allowServerGuidance: false,
  guidanceChanged: false,
  botScope: "all",
  botIds: [],
  allowAllTools: false,
  allowedTools: [],
  revision: 4,
  createdAt: "",
  updatedAt: "",
} satisfies McpServer;

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let server: McpServer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  state.params = {};
  state.prevent = undefined;
  state.generation = 0;
  state.recovering = false;
  state.selection = "space";
  state.scope.mockResolvedValue({ spaceId: "space" });
  server = { ...row };
  state.rpc.mockImplementation(async (path, input) => {
    if (path === "me") return { spaceId: "space", isDeploymentOwner: true };
    if (path === "mcp/servers/list") return [server];
    if (path === "mcp/servers/create") return server;
    if (path === "mcp/servers/setTools") return { ...server, ...input, revision: 5 };
    if (path === "mcp/servers/remove" || path === "mcp/oauth/disconnect") return { ok: true };
    throw new Error(path);
  });
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});
async function render(params: typeof state.params = {}) {
  state.params = params;
  await act(async () => root.render(<McpSettings />));
}
async function press(label: string) {
  const button = [...node.querySelectorAll("button")].find((el) => el.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button?.click());
}
function field(label: string) {
  const input = node.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `input[aria-label="${label}"], textarea[aria-label="${label}"]`,
  );
  if (!input) throw new Error(`Missing ${label}`);
  return input;
}
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function calls(path: string) {
  return state.rpc.mock.calls.filter(([procedure]) => procedure === path);
}
it("opens native server setup from Direct MCP without leaving the app", async () => {
  state.rpc.mockResolvedValueOnce({
    canConfigure: true,
    providers: [],
    webUrl: "https://example.test/setup",
  });
  await act(async () => root.render(<IntegrationSetup />));
  expect(node.textContent).not.toContain("Finish MCP authorization");
  await press("Add MCP server");
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { mode: "add" },
  });
  await press("MCP servers");
  expect(state.router.push).toHaveBeenCalledWith("/(settings)/mcp");
  expect(state.link).not.toHaveBeenCalled();
  expect(calls("integrationSetup/save")).toHaveLength(0);
});

it("selects Executor from a search hint only after checking server permission", async () => {
  state.params = { provider: "executor" };
  state.rpc.mockResolvedValueOnce({ canConfigure: true, providers: [] });
  await act(async () => root.render(<IntegrationSetup />));
  expect(node.textContent).toContain("Add Executor");
  expect(node.textContent).not.toContain("Add MCP server");
  expect(calls("integrationSetup/get")).toHaveLength(1);
  expect(calls("integrationSetup/save")).toHaveLength(0);
  expect(state.router.push).not.toHaveBeenCalled();
});

it("rejects a stale Executor shortcut when the server no longer allows configuration", async () => {
  state.params = { provider: "executor" };
  state.rpc.mockResolvedValueOnce({ canConfigure: false, providers: [] });
  await act(async () => root.render(<IntegrationSetup />));
  expect(node.textContent).not.toContain("Add Executor");
  expect(state.router.replace).toHaveBeenCalledWith("/integrations");
});

it("rechecks configuration rights if the session changes during setup", async () => {
  state.params = { provider: "executor" };
  let resolve!: (result: { canConfigure: boolean; providers: [] }) => void;
  state.rpc.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await act(async () => root.render(<IntegrationSetup />));
  state.rpc.mockResolvedValueOnce({ canConfigure: false, providers: [] });
  await switchAccount();
  await act(async () => resolve({ canConfigure: true, providers: [] }));
  expect(node.textContent).not.toContain("Add Executor");
  expect(calls("integrationSetup/get")).toHaveLength(2);
  expect(state.router.replace).toHaveBeenCalledWith("/integrations");
});

it.each(["confirmed", "restored"])(
  "keeps Executor setup closed until the Space is %s without restarting recovery",
  async (outcome) => {
    state.params = { provider: "executor" };
    state.rpc.mockResolvedValue({ canConfigure: true, providers: [] });
    await act(async () => root.render(<IntegrationSetup />));
    expect(node.textContent).toContain("Add Executor");
    state.recovering = true;
    state.selection = null;
    await switchAccount();
    expect(node.textContent).not.toContain("Add Executor");
    expect(calls("integrationSetup/get")).toHaveLength(1);
    state.recovering = false;
    if (outcome === "confirmed") {
      await act(async () => {
        for (const notify of state.listeners) notify();
      });
      expect(node.textContent).toContain("Add Executor");
    } else {
      state.selection = "space";
      state.rpc.mockRejectedValueOnce(new Error("Unavailable"));
      await switchAccount();
      expect(node.textContent).toContain("Could not load integrations");
      expect(node.textContent).not.toContain("Add Executor");
    }
    expect(
      calls("integrationSetup/get").map(([, , options]) => !!options?.skipSpaceAuthRecovery),
    ).toEqual([false, true]);
    expect(state.router.push).not.toHaveBeenCalled();
  },
);

it("opens Executor setup natively and passes only the form choice to the route", async () => {
  state.rpc.mockResolvedValueOnce({
    canConfigure: true,
    providers: [],
    webUrl: "https://example.test/setup",
  });
  await act(async () => root.render(<IntegrationSetup />));
  await press("Executor");
  expect(node.textContent).not.toContain("Set up Executor on your server in the web app.");
  expect(node.textContent).not.toContain("Skip");
  expect(node.textContent).toContain("Continue");
  await press("Add Executor");
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { mode: "executor" },
  });
  expect(state.link).not.toHaveBeenCalled();
  expect(calls("integrationSetup/save")).toHaveLength(0);
});

const executorURL = "https://executor.example.test/mcp";
async function enterExecutor(url = executorURL, token?: string) {
  await render({ mode: "executor" });
  await type("Server URL", url);
  if (token) await type("Access token (optional)", token);
  await press("Connect Executor");
}

it.each([true, false])(
  "creates an HTTP Executor only on submit (token supplied: %s)",
  async (hasToken) => {
    server = { ...server, endpoint: `${executorURL}?different=1` };
    await enterExecutor(` ${executorURL} `, hasToken ? " example-only " : " ");
    expect(field("Access token (optional)").type).toBe("password");
    expect(node.textContent).not.toContain("STDIO");
    expect(calls("mcp/servers/list")).toHaveLength(1);
    const [, config, options] = calls("mcp/servers/create")[0]!;
    expect(config).toMatchObject({
      name: "Executor",
      transport: "streamable_http",
      endpoint: executorURL,
      headers: {},
    });
    expect(config.secret).toBe(hasToken ? "example-only" : undefined);
    expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space");
    expect(state.router.replace).toHaveBeenCalledWith({
      pathname: "/(settings)/mcp",
      params: { serverId: "one" },
    });
    expect(field("Access token (optional)").value).toBe("");
    expect(calls("mcp/oauth/begin")).toHaveLength(0);
    expect(calls("mcp/servers/setTools")).toHaveLength(0);
    expect(calls("mcp/servers/update")).toHaveLength(0);
  },
);

it.each(["file:///mcp", "http://localhost:", "https://executor.example.test:/mcp"])(
  "rejects an invalid or incomplete Executor target %s before looking up connections",
  async (url) => {
    await enterExecutor(url);
    expect(node.textContent).toContain("Enter a valid server URL.");
    expect(calls("mcp/servers/list")).toHaveLength(0);
    expect(calls("mcp/servers/create")).toHaveLength(0);
  },
);

it("opens a matching Executor without changing its saved connection", async () => {
  server = { ...server, endpoint: "https://EXECUTOR.example.test:443/mcp", hasSecret: true };
  await enterExecutor();
  expect(state.router.replace).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { serverId: "one" },
  });
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(state.alert).not.toHaveBeenCalled();
});

it("keeps the form editable after declining a replacement without sending the token", async () => {
  server = { ...server, endpoint: executorURL, hasSecret: true };
  await enterExecutor(executorURL, "example-only");
  const cancel = state.alert.mock.calls[0]?.[2].find(
    (action: { style: string }) => action.style === "cancel",
  );
  await act(async () => cancel.onPress());
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(state.router.replace).not.toHaveBeenCalled();
  await type("Access token (optional)", "");
  await press("Connect Executor");
  expect(state.router.replace).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { serverId: "one" },
  });
});

it("does not send an Executor credential if discovery finishes after a space change", async () => {
  let finish!: () => void;
  state.rpc
    .mockResolvedValueOnce({ spaceId: "space" })
    .mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve([]))));
  await enterExecutor(executorURL, "example-only");
  await press("Connect Executor");
  expect(calls("mcp/servers/list")).toHaveLength(1);
  await switchAccount();
  await act(async () => finish());
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(state.router.replace).not.toHaveBeenCalled();
});

it("offers to save the first Executor token without suggesting an existing one will be replaced", async () => {
  server = { ...server, endpoint: executorURL };
  await enterExecutor(executorURL, "example-only");
  const [title, name, buttons] = state.alert.mock.calls[0]!;
  expect([title, name]).toEqual(["Save credentials", "Notes"]);
  const accept = buttons.find((action: { text: string }) => action.text === "Save");
  state.rpc.mockResolvedValueOnce({ ...server, hasSecret: true, revision: 5 });
  await act(async () => accept.onPress());
  expect(calls("mcp/servers/update")[0]?.[1]).toMatchObject({ id: "one", revision: 4 });
});

it("confirms a replacement against the listed revision without replacing headers or preferences", async () => {
  server = {
    ...server,
    endpoint: executorURL,
    hasSecret: true,
    enabled: false,
    headerKeys: ["X-Test"],
    verbatimResults: true,
  };
  await enterExecutor(executorURL, "example-only");
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(state.alert.mock.calls[0]?.slice(0, 2)).toEqual(["Replace access token?", "Notes"]);
  state.rpc.mockResolvedValueOnce({ ...server, revision: 5 });
  await act(async () => confirmation()());
  const input = calls("mcp/servers/update")[0]?.[1];
  expect(input).toMatchObject({
    id: "one",
    revision: 4,
    config: {
      name: "Notes",
      slug: "notes",
      transport: "streamable_http",
      endpoint: executorURL,
      enabled: false,
      secret: "example-only",
    },
  });
  expect(input.config).not.toHaveProperty("headers");
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  expect(field("Access token (optional)").value).toBe("");
});

it("keeps an Executor credential out of diagnostics and requires a new confirmation on conflict", async () => {
  server = { ...server, endpoint: executorURL, hasSecret: true };
  await enterExecutor(executorURL, "example-only");
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("private details"), { status: 409 }));
  await act(async () => confirmation()());
  expect(node.textContent).toContain("Server changed.");
  expect(node.textContent).not.toContain("private details");
  expect(node.textContent).not.toContain("example-only");
  expect(state.router.replace).not.toHaveBeenCalled();
  await press("Connect Executor");
  expect(state.alert).toHaveBeenCalledTimes(2);
  expect(calls("mcp/servers/update")).toHaveLength(1);
});

it("cannot apply an old Executor confirmation after the active account changes", async () => {
  server = { ...server, endpoint: executorURL, hasSecret: true };
  await enterExecutor(executorURL, "example-only");
  const replace = confirmation();
  await switchAccount();
  await act(async () => replace());
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(state.router.replace).not.toHaveBeenCalled();
});

it("will not choose between two matching Executor connections", async () => {
  const saved = { ...server, endpoint: executorURL };
  state.rpc
    .mockResolvedValueOnce({ spaceId: "space" })
    .mockResolvedValueOnce([saved, { ...saved, id: "two" }]);
  await enterExecutor(executorURL, "example-only");
  expect(node.textContent).toContain("Multiple servers use this URL.");
  expect(state.alert).not.toHaveBeenCalled();
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/servers/update")).toHaveLength(0);
});

function directoryResponse(...urls: string[]) {
  return {
    enabled: true,
    results: [
      {
        name: "Calendar",
        domain: "example.test",
        pageUrl: null,
        description: "",
        surfaces: [
          {
            kind: "openapi",
            slug: "api",
            source: "https://calendar.example.test/openapi",
            auth: null,
          },
          ...urls.map((source) => ({ kind: "mcp", slug: "remote", source, auth: null })),
        ],
      },
    ],
  };
}

async function searchForm(lookup: () => unknown) {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (path, input, options) =>
    path === "capabilities/catalogSearch" ? lookup() : normal(path, input, options),
  );
  await render({ mode: "add" });
  await press("Search public catalog");
  await type("Search apps", " calendar ");
  expect(calls("capabilities/catalogSearch")).toHaveLength(0);
  await press("Search");
}

it("only sends an explicit catalog search, then prefills one reviewable HTTPS MCP server", async () => {
  const url = "https://calendar.example.test/mcp";
  const userInfo = new URL("https://unusable.example.test/mcp");
  userInfo.username = "example";
  await searchForm(() =>
    directoryResponse(url, url, "http://plain.example.test", userInfo.href, `${url}#fragment`),
  );
  const [, input, opts] = calls("capabilities/catalogSearch")[0]!;
  expect(input).toEqual({ query: "calendar", usePublicCatalog: true });
  expect(opts.requestContext.headers["x-rakazo-space-id"]).toBe("space");
  expect(node.textContent).toContain("calendar.example.test");
  expect(node.textContent?.split("Calendar")).toHaveLength(2);
  await press("Calendar");
  expect(field("Server name").value).toBe("Calendar");
  expect(field("Server URL").value).toBe(url);
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/oauth/begin")).toHaveLength(0);
  await press("Add server");
  expect(calls("mcp/servers/create")[0]?.[1]).toMatchObject({
    name: "Calendar",
    endpoint: url,
    transport: "streamable_http",
    headers: {},
  });
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("opens an existing server for the same address without exposing its query or changing it", async () => {
  await searchForm(() => directoryResponse(row.endpoint));
  expect(node.textContent).toContain("Added");
  expect(node.textContent).not.toContain("hidden");
  await press("Calendar");
  expect(state.router.replace).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { serverId: "one" },
  });
  expect(calls("mcp/servers/create")).toHaveLength(0);
  expect(calls("mcp/servers/update")).toHaveLength(0);
  expect(calls("mcp/oauth/begin")).toHaveLength(0);
});

it.each(["space", "query"] as const)(
  "keeps a different %s from matching an existing address",
  async (change) => {
    const source = "https://example.test/mcp";
    if (change === "space") server = { ...server, spaceId: "space-other", endpoint: source };
    await searchForm(() => directoryResponse(source));
    expect(node.textContent).not.toContain("Added");
    await press("Calendar");
    expect(field("Server URL").value).toBe(source);
    expect(state.router.replace).not.toHaveBeenCalled();
  },
);

it("does not offer catalog substitutions over a manual draft or a credential", async () => {
  await render({ mode: "add" });
  await type("Server URL", "https://notes.example.test/mcp");
  expect(node.textContent).not.toContain("Search public catalog");
  await type("Server URL", "");
  await press("Bearer token");
  await type("Access token", "draft");
  expect(node.textContent).not.toContain("Search public catalog");
  expect(calls("capabilities/catalogSearch")).toHaveLength(0);
});

it.each(["query", "scope"] as const)(
  "drops a delayed catalog reply after a %s change",
  async (change) => {
    let finish!: (result: ReturnType<typeof directoryResponse>) => void;
    await searchForm(() => new Promise((resolve) => (finish = resolve)));
    if (change === "query") await type("Search apps", "notes");
    else await switchAccount();
    await act(async () => finish(directoryResponse("https://calendar.example.test/mcp")));
    expect(node.textContent).not.toContain("Calendar");
    expect(calls("mcp/servers/create")).toHaveLength(0);
  },
);

it("allows retry after a failed lookup and handles a catalog without remote servers", async () => {
  const lookup = vi
    .fn()
    .mockRejectedValueOnce(new Error("diagnostic"))
    .mockResolvedValueOnce(directoryResponse());
  await searchForm(lookup);
  expect(node.textContent).toContain("Could not load integrations");
  expect(node.textContent).not.toContain("diagnostic");
  await press("Search");
  expect(node.textContent).toContain("No results");
  await press("Search public catalog");
  expect(field("Server name").value).toBe("");
});

it("opens a configured server or a native add form without showing endpoint secrets", async () => {
  await render();
  expect(node.textContent).not.toContain("hidden");
  await press("Notes");
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { serverId: "one" },
  });
  await press("Add server");
  expect(state.router.push).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { mode: "add" },
  });
});
it("submits just the selected authentication and replaces the form with the new server", async () => {
  await render({ mode: "add" });
  await type("Server name", " Notes ");
  await type("Server URL", "https://example.test/mcp");
  await press("Bearer token");
  await type("Access token", "discard");
  expect(field("Access token").type).toBe("password");
  await press("Header");
  await type("Header name", "X-Example");
  await type("Header value", "synthetic");
  expect(field("Header value").type).toBe("password");
  await press("SSE");
  await press("Keep tool results whole");
  await press("Add server");
  const [, input, options] = calls("mcp/servers/create")[0]!;
  expect(input).toMatchObject({
    name: "Notes",
    slug: "notes",
    transport: "sse",
    endpoint: "https://example.test/mcp",
    headers: { "X-Example": "synthetic" },
    verbatimResults: true,
  });
  expect(input.secret).toBeUndefined();
  expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space");
  expect(state.router.replace).toHaveBeenCalledWith({
    pathname: "/(settings)/mcp",
    params: { serverId: "one" },
  });
});

it("preserves name and credentials for a duplicate and never renders server error details", async () => {
  await render({ mode: "add" });
  await press("Add server");
  expect(node.textContent).toContain("Add a server name.");
  await type("Server name", "Notes");
  await type("Server URL", "file:///tmp/fake");
  await press("Add server");
  expect(node.textContent).toContain("Enter a valid server URL.");
  expect(calls("mcp/servers/create")).toHaveLength(0);
  await type("Server URL", "https://example.test/mcp");
  await press("Bearer token");
  await type("Access token", "example-only");
  // The settings client verifies the Space before its first write.
  state.rpc
    .mockResolvedValueOnce({ spaceId: "space" })
    .mockRejectedValueOnce(Object.assign(new Error("example-only"), { status: 409 }));
  await press("Add server");
  expect(node.textContent).toContain("An MCP server with this name already exists.");
  expect(node.textContent).not.toContain("example-only");
  expect(field("Access token").value).toBe("example-only");
  expect(field("Server name").value).toBe("Notes");
  await type("Server name", "Other");
  await press("Add server");
  expect(calls("mcp/servers/create")[1]?.[1]).toMatchObject({
    transport: "streamable_http",
    name: "Other",
    secret: "example-only",
    headers: {},
  });
});
it("resets HTTP credentials before STDIO and leaves the instance in charge of command access", async () => {
  await render({ mode: "add" });
  await type("Server name", "Local");
  await type("Server URL", "https://example.test/mcp");
  await press("Header");
  await type("Header value", "demo");
  await press("STDIO");
  expect(node.textContent).toContain("Commands run on the connected instance.");
  await press("Add server");
  expect(node.textContent).toContain("Add a stdio command.");
  expect(field("Command").dataset.keyboard).toBe("ascii-capable");
  expect(field("Arguments").dataset.keyboard).toBe("ascii-capable");
  await type("Command", "catalog");
  await type("Arguments", " --list  --sample ");
  state.rpc
    .mockResolvedValueOnce({ spaceId: "space" })
    .mockRejectedValueOnce(Object.assign(new Error("private response"), { status: 403 }));
  await press("Add server");
  expect(node.textContent).toContain("You don't have permission to add this server.");
  expect(field("Command").value).toBe("catalog");
  const input = calls("mcp/servers/create")[0]?.[1];
  expect(input).toMatchObject({
    transport: "stdio",
    command: "catalog",
    args: ["--list", "--sample"],
    env: {},
  });
  expect(input).not.toHaveProperty("endpoint");
  expect(input).not.toHaveProperty("headers");
  expect(input).not.toHaveProperty("secret");
  expect(node.textContent).not.toContain("private response");
});
function catalog(revision = 4) {
  return {
    revision,
    health: { status: "ok", code: null, message: null, toolCount: 2, checkedAt: null },
    tools: [
      { name: "search", description: "", requiresApproval: false },
      { name: "write", description: "", requiresApproval: true },
    ],
  };
}
it("discovers tools on demand and preserves selections that are missing from discovery", async () => {
  server.allowedTools = ["another"];
  server.allowServerGuidance = true;
  server.botScope = "selected";
  await render({ serverId: "one" });
  expect(calls("mcp/servers/listTools")).toHaveLength(0);
  expect(node.textContent).not.toContain("hidden");
  state.rpc.mockResolvedValueOnce(catalog());
  await press("View tools");
  expect(node.textContent).not.toContain("Test connection");
  await press("search");
  await press("Allow server instructions & workflows");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toEqual({
    id: "one",
    revision: 4,
    allowAllTools: false,
    allowedTools: ["another", "search"],
    verbatimResults: false,
    allowServerGuidance: false,
    approvedGuidanceHash: null,
  });
  expect(node.textContent).toContain("Tool access saved.");
});
it("rejects changed catalogs until the server revision is refreshed", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(catalog(5));
  await press("View tools");
  expect(node.textContent).toContain("Server changed.");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  server = { ...server, revision: 5 };
  await press("Reload settings");
  await press("Share all tools with this space");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    revision: 5,
    allowAllTools: true,
    allowedTools: [],
  });
});
function confirmation() {
  return state.alert.mock.calls
    .at(-1)?.[2]
    .find((item: { style: string }) => item.style === "destructive").onPress;
}
it("only removes a server after confirmation, without saving its pending draft", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  expect(state.prevent).toBeDefined();
  await press("Remove server");
  expect(calls("mcp/servers/remove")).toHaveLength(0);
  await act(async () => confirmation()());
  expect(calls("mcp/servers/remove")[0]?.[1]).toEqual({ id: "one" });
  expect(state.router.back).toHaveBeenCalledOnce();
  expect(state.alert).toHaveBeenCalledOnce();
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});
async function switchAccount() {
  await act(async () => {
    state.generation++;
    for (const callback of state.listeners) callback();
  });
}
it("drops drafts and cannot use a pending confirmation after a Space change", async () => {
  await render({ serverId: "one" });
  await press("Remove server");
  const remove = confirmation();
  await switchAccount();
  await act(async () => remove());
  expect(node.textContent).not.toContain("Remove server");
  expect(calls("mcp/servers/remove")).toHaveLength(0);
});

const sessionId = "mobile-a8e4121d-52e9-4e73-8565-19c165aba24a";
const started = {
  status: "authorization_required",
  sessionId,
  authorizationUrl: `https://auth.example.test/authorize?state=${sessionId}`,
};
const callback = {
  type: "success",
  url: `coginebot://mcp-oauth#state=${sessionId}&code=one%2Btime`,
};
it("completes browser authorization only in the issuing Space and refreshes the status", async () => {
  await render({ serverId: "one" });
  state.rpc
    .mockResolvedValueOnce(started)
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce([{ ...server, oauthStatus: "connected" }]);
  state.open.mockResolvedValue(callback);
  await press("Connect OAuth");
  expect(state.open).toHaveBeenCalledWith(started.authorizationUrl, "coginebot://mcp-oauth");
  const [, input, options] = calls("mcp/oauth/complete")[0]!;
  // Discovery and the token exchange can each spend 15 seconds at the broker.
  for (const request of [calls("mcp/oauth/begin")[0]![2], options]) {
    expect(request.timeoutMs).toBeGreaterThan(15_000);
  }
  expect(input).toEqual({ sessionId, state: sessionId, code: "one+time" });
  expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space");
  expect(calls("mcp/oauth/cancel")).toHaveLength(0);
  expect(node.textContent).toContain("OAuth connected");
  await press("Disconnect OAuth");
  expect(calls("mcp/oauth/disconnect")).toHaveLength(0);
  await act(async () => confirmation()());
  expect(calls("mcp/oauth/disconnect")[0]?.[1]).toEqual({ serverId: "one" });
  expect(node.textContent).toContain("Connect OAuth");
});
it.each([
  [{ type: "cancel" }, "Authorization cancelled."],
  [
    { type: "success", url: "coginebot://mcp-oauth#state=other&code=example" },
    "Authorization failed.",
  ],
  [
    { type: "success", url: `coginebot://other#state=${sessionId}&code=example` },
    "Authorization failed.",
  ],
  [
    { type: "success", url: `coginebot://mcp-oauth#state=${sessionId}&error=cancelled` },
    "Authorization cancelled.",
  ],
] as const)(
  "abandons a cancelled or mismatched attempt without disconnecting the grant (%j)",
  async (result, notice) => {
    server = { ...server, oauthStatus: "reconnect" };
    await render({ serverId: "one" });
    state.rpc.mockResolvedValueOnce(started);
    state.open.mockResolvedValue(result);
    await press("Reconnect OAuth");
    expect(node.textContent).toContain(notice);
    expect(calls("mcp/oauth/cancel")[0]?.[1]).toEqual({ sessionId });
    expect(calls("mcp/oauth/complete")).toHaveLength(0);
    expect(calls("mcp/oauth/disconnect")).toHaveLength(0);
    expect(node.textContent).toContain("Reconnect OAuth");
  },
);
it("never opens an unsafe authorization URL or displays provider diagnostics", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce({ ...started, authorizationUrl: "file:///not-a-provider" });
  await press("Connect OAuth");
  expect(state.open).not.toHaveBeenCalled();
  expect(calls("mcp/oauth/cancel")).toHaveLength(1);
  state.rpc.mockRejectedValueOnce(new Error("private diagnostic"));
  await press("Connect OAuth");
  expect(node.textContent).not.toContain("private diagnostic");
  expect(node.textContent).toContain("Authorization failed.");
});
const unchecked = {
  status: "unknown",
  message: null,
  toolCount: null,
  code: null,
  checkedAt: null,
} as const;

it.each(["ok", "error"] as const)(
  "qualifies a saved %s result with its check time in the list and details",
  async (status) => {
    const checkedAt = "2024-09-20T01:02:00Z";
    const date = new Intl.DateTimeFormat("en-US", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(checkedAt));
    server = {
      ...server,
      health: { ...unchecked, status, checkedAt, toolCount: 7 },
      oauthStatus: "reconnect",
    };
    for (const params of [{}, { serverId: "one" }]) {
      await render(params);
      expect(node.textContent).toContain("Last check");
      expect(node.textContent).toContain(date);
      expect(node.textContent).toContain(
        status === "ok" ? "Reachable · 7 tools" : "Could not connect",
      );
      expect(node.textContent).toContain("OAuth expired");
    }
    expect(calls("mcp/servers/check")).toHaveLength(0);
    expect(calls("mcp/oauth/begin")).toHaveLength(0);
  },
);

it.each([null, "invalid"])(
  "keeps an undated result historical without inventing a date (%s)",
  async (checkedAt) => {
    server = { ...server, health: { ...unchecked, status: "ok", checkedAt } };
    await render();
    expect(node.textContent).toContain("Last check");
    expect(node.textContent).toContain("Reachable");
    expect(node.textContent).not.toMatch(/Invalid Date|1970|just now/i);
  },
);

it.each([
  [3, 1, 1200, "4 total · 1 failed · Avg. 1.2 s", "75% successful"],
  [2, 0, 0, "2 total · Avg. 0 ms", "100% successful"],
  [0, 3, null, "3 total · 3 failed", "0% successful"],
  [1, 999, null, "1,000 total · 999 failed", "<1% successful"],
  [2, 1, 340, "3 total · 1 failed · Avg. 340 ms", "67% successful"],
] as const)(
  "shows the selected server's actual calls independently of health (%s, %s)",
  async (succeeded24h, failed24h, avgLatencyMs, detail, rate) => {
    server = {
      ...server,
      health: { ...unchecked, status: "ok", toolCount: 7 },
      telemetry: {
        calls24h: succeeded24h + failed24h,
        succeeded24h,
        failed24h,
        avgLatencyMs,
        lastCalledAt: null,
      },
    };
    await render();
    expect(node.textContent).not.toContain("Last 24 hours");
    await render({ serverId: "one" });
    expect(node.textContent).toContain("Reachable");
    expect(node.textContent).toContain("Last 24 hours");
    expect(node.textContent).toContain(detail);
    expect(node.textContent).toContain(rate);
    if (avgLatencyMs === null) expect(node.textContent).not.toContain("Avg.");
    if (!failed24h) expect(node.textContent).not.toContain("0 failed");
    expect(calls("mcp/servers/check")).toHaveLength(0);
  },
);
it.each([
  undefined,
  { calls24h: 0, succeeded24h: 0, failed24h: 0, avgLatencyMs: null, lastCalledAt: null },
])("keeps servers with no usage quiet (%j)", async (telemetry) => {
  server = { ...server, telemetry };
  await render({ serverId: "one" });
  expect(node.textContent).not.toContain("Last 24 hours");
  expect(node.textContent).not.toContain("successful");
});
it.each([401, 403, 503])(
  "revalidates call statistics after a failed refresh (%s)",
  async (status) => {
    server = {
      ...server,
      telemetry: {
        calls24h: 4,
        succeeded24h: 3,
        failed24h: 1,
        avgLatencyMs: null,
        lastCalledAt: null,
      },
    };
    await render({ serverId: "one" });
    expect(node.textContent).toContain("75% successful");
    state.rpc.mockRejectedValueOnce(
      Object.assign(new Error("Unavailable"), {
        status,
        data: status === 403 ? { reason: "space_forbidden" } : undefined,
      }),
    );
    await press("Refresh servers");
    expect(node.textContent).toContain("Could not load MCP servers");
    expect(node.textContent?.includes("75% successful")).toBe(status === 503);
    state.rpc.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503 }));
    await press("Refresh servers");
    expect(node.textContent?.includes("Last 24 hours")).toBe(status === 503);
    await press("Refresh servers");
    expect(node.textContent).toContain("75% successful");
  },
);

it.each(["Selected bots", "Connect OAuth"])(
  "clears usage on access loss from %s",
  async (action) => {
    server = {
      ...server,
      telemetry: {
        calls24h: 4,
        succeeded24h: 3,
        failed24h: 1,
        avgLatencyMs: null,
        lastCalledAt: null,
      },
    };
    await render({ serverId: "one" });
    expect(node.textContent).toContain("75% successful");
    const denied = Object.assign(new Error("Denied"), {
      status: 403,
      data: { reason: "space_forbidden" },
    });
    if (action === "Selected bots") listScopeBots(() => Promise.reject(denied));
    else
      state.rpc
        .mockRejectedValueOnce(denied)
        .mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { status: 503 }));
    await press(action);
    if (action === "Selected bots") {
      expect(node.textContent).toContain("Could not load bots");
      await attemptExit();
      expect(exitChoice("Cancel")).toBeDefined();
    } else {
      expect(calls("mcp/oauth/begin")).toHaveLength(1);
      expect(calls("mcp/servers/list")).toHaveLength(2);
    }
    expect(node.textContent).not.toContain("75% successful");
  },
);
it.each(["Refresh servers", "Save tool access"])(
  "ignores usage from %s started before a concurrent access denial",
  async (action) => {
    server = {
      ...server,
      botScope: "selected",
      botIds: ["one"],
      telemetry: {
        calls24h: 4,
        succeeded24h: 3,
        failed24h: 1,
        avgLatencyMs: null,
        lastCalledAt: null,
      },
    };
    let deny!: (error: Error) => void;
    let finish!: (rows: unknown) => void;
    listScopeBots(
      () =>
        new Promise((_, reject) => {
          deny = reject;
        }),
    );
    await render({ serverId: "one" });
    state.rpc.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await press(action);
    const saving = action === "Save tool access";
    expect(calls(saving ? "mcp/servers/setTools" : "mcp/servers/list")).toHaveLength(
      saving ? 1 : 2,
    );
    expect(node.textContent).toContain("75% successful");
    await act(async () =>
      deny(
        Object.assign(new Error("Denied"), { status: 403, data: { reason: "space_forbidden" } }),
      ),
    );
    expect(node.textContent).not.toContain("75% successful");
    const saved = { ...server, revision: 5 };
    delete saved.telemetry;
    await act(async () => finish(saving ? saved : [server]));
    expect(node.textContent).not.toContain("75% successful");
    await press("Refresh servers");
    expect(node.textContent).toContain("75% successful");
  },
);
it("keeps rare failures visible in Chinese and clears statistics on a server switch", async () => {
  resetI18nForTests("zh-CN");
  try {
    server = {
      ...server,
      telemetry: {
        calls24h: 1000,
        succeeded24h: 999,
        failed24h: 1,
        avgLatencyMs: 1500,
        lastCalledAt: null,
      },
    };
    await render({ serverId: "one" });
    expect(node.textContent).toContain("工具调用 · 近 24 小时");
    expect(node.textContent).toContain("失败 1 次");
    expect(node.textContent).toContain("平均 1.5 s");
    expect(node.textContent).toContain("成功率 >99%");
    server = { ...row, id: "two", name: "Other" };
    await render({ serverId: "two" });
    expect(node.textContent).not.toContain("近 24 小时");
  } finally {
    resetI18nForTests();
  }
});
it("distinguishes an unchecked configuration and replaces the time after a manual test", async () => {
  server = { ...server, health: unchecked };
  await render({ serverId: "one" });
  expect(node.textContent).toContain("No check recorded");
  const checkedAt = "2025-05-14T11:52:00Z";
  const probe = { ...unchecked, status: "error" as const, checkedAt };
  state.rpc.mockImplementationOnce(async () => {
    server = { ...server, health: probe };
    return probe;
  });
  await press("Test connection");
  expect(node.textContent).not.toContain("No check recorded");
  expect(node.textContent).toContain("Could not connect");
  expect(node.textContent).toContain(
    new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeStyle: "short" }).format(
      new Date(checkedAt),
    ),
  );
  expect(calls("mcp/servers/check")).toHaveLength(1);
});

it("only contacts an enabled server after a tap and reads back the saved health", async () => {
  server = { ...server, health: unchecked };
  await render({ serverId: "one" });
  expect(calls("mcp/servers/check")).toHaveLength(0);
  const probe = { ...unchecked, status: "ok" as const, toolCount: 2 };
  state.rpc.mockImplementationOnce(async () => {
    server = { ...server, health: probe };
    return probe;
  });
  await press("Test connection");
  const [, input, options] = calls("mcp/servers/check")[0]!;
  expect(input).toEqual({ id: "one" });
  expect(options.requestContext.headers["x-rakazo-space-id"]).toBe("space");
  expect(options.timeoutMs).toBeGreaterThan(20_000);
  expect(calls("mcp/servers/list")).toHaveLength(2);
  expect(node.textContent).toContain("Reachable");
  expect(node.textContent).toContain("2 tools");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  expect(calls("mcp/oauth/begin")).toHaveLength(0);
});

it.each([
  ["ok", 0, "0 tools"],
  ["ok", 1, "1 tool"],
  ["ok", null, "Reachable"],
  ["installing", null, "Installing…"],
  ["error", null, "Could not connect"],
] as const)(
  "shows saved %s health (%s) independently of sign-in, without remote diagnostics",
  async (status, toolCount, label) => {
    server = {
      ...server,
      oauthStatus: "connected",
      health: { ...unchecked, status, toolCount, message: "private details" },
    };
    await render();
    expect(node.textContent).toContain(label);
    expect(node.textContent).toContain("OAuth connected");
    expect(node.textContent).not.toContain("private details");
    expect(calls("mcp/servers/check")).toHaveLength(0);
  },
);

it("refreshes saved health after discovering tools without a second connection", async () => {
  server = { ...server, health: { ...unchecked, status: "error" } };
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Could not connect");
  state.rpc.mockResolvedValueOnce(catalog());
  await press("View tools");
  expect(node.textContent).toContain("Reachable");
  expect(node.textContent).toContain("2 tools");
  expect(node.textContent).not.toContain("Could not connect");
  expect(calls("mcp/servers/check")).toHaveLength(0);
});

it("keeps refresh passive for legacy or disabled servers", async () => {
  await render({ serverId: "one" });
  expect(node.textContent).not.toContain("Test connection");
  server = { ...server, enabled: false, health: { ...unchecked, status: "ok", toolCount: 3 } };
  await press("Check status");
  expect(node.textContent).not.toContain("Test connection");
  expect(node.textContent).not.toContain("Reachable");
  expect(node.textContent).toContain("Disabled");
  expect(calls("mcp/servers/check")).toHaveLength(0);
});

it("allows retry after a transport error and blocks checks after a concurrent server change", async () => {
  server = { ...server, health: unchecked };
  await render({ serverId: "one" });
  state.rpc.mockRejectedValueOnce(new Error("private details"));
  await press("Test connection");
  expect(node.textContent).toContain("Could not check connection");
  expect(node.textContent).not.toContain("private details");
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("conflict"), { status: 409 }));
  await press("Test connection");
  expect(node.textContent).toContain("Server changed.");
  expect(node.textContent).not.toContain("Test connection");
  expect(calls("mcp/servers/check")).toHaveLength(2);
});

it("does not start overlapping checks or refresh the wrong Space", async () => {
  server = { ...server, health: unchecked };
  await render({ serverId: "one" });
  let finish!: () => void;
  state.rpc.mockImplementationOnce(
    () => new Promise((resolve) => (finish = () => resolve(unchecked))),
  );
  await press("Test connection");
  await press("Test connection");
  expect(calls("mcp/servers/check")).toHaveLength(1);
  await switchAccount();
  await act(async () => finish());
  expect(calls("mcp/servers/list")).toHaveLength(1);
});

it("checks unknown status and handles a server without OAuth", async () => {
  server = {
    ...server,
    health: { ...unchecked, status: "ok", toolCount: 2 },
    oauthStatus: "unknown",
    hasSecret: true,
  };
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Reachable · 2 tools · OAuth status unavailable");
  expect(node.textContent).not.toContain("Connection status unavailable.");
  expect(node.textContent).not.toContain("Credential saved");
  expect(node.textContent).not.toContain("No OAuth connection");
  expect(calls("mcp/oauth/begin")).toHaveLength(0);
  expect(node.textContent).not.toContain("Connect OAuth");
  server = { ...server, oauthStatus: "none" };
  await press("Check status");
  state.rpc.mockResolvedValueOnce({ status: "authorization_not_requested" });
  await press("Connect OAuth");
  expect(node.textContent).toContain("This server did not request browser authorization.");
  expect(state.open).not.toHaveBeenCalled();
});
it("keeps STDIO OAuth controls available after saving a policy-only response", async () => {
  server = {
    ...server,
    transport: "stdio",
    endpoint: null,
    command: "catalog",
    stdioOAuthConfigured: true,
  };
  await render({ serverId: "one" });
  const response = { ...server, revision: 5 };
  delete response.stdioOAuthConfigured;
  state.rpc.mockResolvedValueOnce(response);
  await press("Save tool access");
  expect(node.textContent).toContain("Connect OAuth");
  await press("Keep tool results whole");
  expect(node.textContent).not.toContain("Tool access saved.");
});
it("allows a retry after the authority expires the attempt", async () => {
  await render({ serverId: "one" });
  state.rpc
    .mockResolvedValueOnce(started)
    .mockRejectedValueOnce(new Error("MCP OAuth session is invalid or expired"));
  state.open.mockResolvedValue(callback);
  await press("Connect OAuth");
  expect(node.textContent).toContain("Authorization timed out.");
  expect(node.textContent).toContain("Connect OAuth");
});
it("drops a callback after the account changes and cancels in the original context", async () => {
  let finish!: (value: typeof callback) => void;
  state.open.mockReturnValue(
    new Promise<typeof callback>((resolve) => {
      finish = resolve;
    }),
  );
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(started);
  await press("Connect OAuth");
  expect(state.open).toHaveBeenCalledOnce();
  await switchAccount();
  await act(async () => finish(callback));
  expect(calls("mcp/oauth/complete")).toHaveLength(0);
  const [, input, options] = calls("mcp/oauth/cancel")[0]!;
  expect(input).toEqual({ sessionId });
  expect(options).toMatchObject({ requestContext: { headers: { "x-rakazo-space-id": "space" } } });
  expect(node.textContent).not.toContain("Notes");
});

// Entry points that previously opened the server picker now push a detail screen.
function checked(label: string) {
  return [...node.querySelectorAll("button")]
    .find((element) => element.textContent === label)
    ?.getAttribute("aria-pressed");
}
const availableBots = [
  { id: "one", name: "Writer", color: "green", spaceId: "space" },
  { id: "two", name: "Reviewer", color: "blue", spaceId: "space" },
];

function listScopeBots(list: () => unknown) {
  const previous = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((path, input, options) =>
    path === "bots/list" ? list() : previous(path, input, options),
  );
}

const exitAction = { type: "GO_BACK", target: "settings" };

function attemptExit() {
  return act(async () => {
    expect(state.prevent, "should protect the draft").toBeDefined();
    state.prevent?.({ data: { action: exitAction } });
  });
}

function exitChoice(label: string) {
  const buttons = state.alert.mock.lastCall?.[2] as { text: string; onPress: () => void }[];
  return buttons.find((button) => button.text === label)?.onPress;
}

it("protects a draft that would revoke access from every bot without writing on discard", async () => {
  server = { ...server, allowAllTools: true };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  expect(state.prevent).toBeUndefined();
  await press("Selected bots");
  await attemptExit();
  await attemptExit();
  expect(state.alert).toHaveBeenCalledOnce();
  expect(state.alert.mock.lastCall?.[0]).toBe("Save changes to tool access?");
  await act(async () => exitChoice("Keep editing")!());
  expect(node.textContent).toContain("No bots can use this server.");
  expect(state.dispatch).not.toHaveBeenCalled();
  await attemptExit();
  await act(async () => exitChoice("Discard")!());
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(exitAction);
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("resumes the original dismissal only after the exact policy is confirmed", async () => {
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await press("Selected bots");
  await press("Reviewer");
  await press("Enter tool names");
  await type("Tool names, one per line", " search\nlookup\nsearch ");
  await press("Keep tool results whole");
  await attemptExit();
  let finish!: (value: McpServer) => void;
  state.rpc.mockReturnValueOnce(
    new Promise<McpServer>((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () => exitChoice("Save")!());
  const update = {
    id: "one",
    allowAllTools: false,
    allowedTools: ["search", "lookup"],
    botScope: "selected" as const,
    botIds: ["two"],
    verbatimResults: true,
  };
  expect(calls("mcp/servers/setTools")[0]?.[1]).toEqual({ ...update, revision: 4 });
  await attemptExit();
  expect(state.alert).toHaveBeenCalledOnce();
  expect(state.dispatch).not.toHaveBeenCalled();
  await act(async () => finish({ ...server, ...update, revision: 5 }));
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(exitAction);
  expect(state.prevent).toBeUndefined();
  expect(state.router.back).not.toHaveBeenCalled();
  await press("Reviewer");
  expect(state.prevent).toBeDefined();
});

it("protects an offline draft for retry and does not leave on a mismatched policy", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  state.rpc.mockRejectedValueOnce(new Error("Offline"));
  await attemptExit();
  await act(async () => exitChoice("Save")!());
  expect(state.alert).toHaveBeenLastCalledWith("Could not save tool access");
  expect(checked("Keep tool results whole")).toBe("true");
  expect(state.dispatch).not.toHaveBeenCalled();
  state.rpc.mockResolvedValueOnce({ ...server, revision: 5 });
  await attemptExit();
  await act(async () => exitChoice("Save")!());
  expect(node.textContent).toContain("Server changed.");
  expect(state.alert).toHaveBeenLastCalledWith("Server changed. Reload settings to review it.");
  expect(node.textContent).not.toContain("Tool access saved.");
  expect(state.dispatch).not.toHaveBeenCalled();
  await attemptExit();
  expect(state.alert.mock.lastCall?.[0]).toBe("Discard changes?");
  expect(exitChoice("Save")).toBeUndefined();
  expect(exitChoice("Keep editing")).toBeUndefined();
  await act(async () => exitChoice("Cancel")!());
  expect(state.dispatch).not.toHaveBeenCalled();
  await attemptExit();
  await act(async () => exitChoice("Discard")!());
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(exitAction);
  expect(calls("mcp/servers/setTools")).toHaveLength(2);
});

it.each([
  { revision: 4, allowedTools: ["lookup"] },
  { revision: 5, allowedTools: ["other"] },
  { revision: 5, allowAllTools: true, allowedTools: ["lookup"] },
])(
  "keeps the editor when the server does not confirm the updated tool list (%j)",
  async (result) => {
    await render({ serverId: "one" });
    await press("Enter tool names");
    await type("Tool names, one per line", "lookup");
    await attemptExit();
    state.rpc.mockResolvedValueOnce({ ...server, ...result });
    await act(async () => exitChoice("Save")!());
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(node.textContent).toContain("Server changed.");
  },
);

it("reports a revision conflict from an exit save even when the page notice is off-screen", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  await attemptExit();
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("Conflict"), { status: 409 }));
  await act(async () => exitChoice("Save")!());
  expect(state.alert).toHaveBeenLastCalledWith("Server changed. Reload settings to review it.");
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(checked("Keep tool results whole")).toBe("true");
  await attemptExit();
  expect(exitChoice("Save")).toBeUndefined();
  expect(exitChoice("Cancel")).toBeDefined();
});

it("never offers to save an unverified selection on exit", async () => {
  listScopeBots(() => Promise.reject(new Error("Offline")));
  await render({ serverId: "one" });
  await press("Selected bots");
  await attemptExit();
  expect(exitChoice("Save")).toBeUndefined();
  await act(async () => exitChoice("Cancel")!());
  expect(node.textContent).toContain("Could not load bots");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("excludes reverted changes and equivalent tool sets from the dismissal guard", async () => {
  server = { ...server, allowedTools: ["first", "second"] };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await type("Tool names, one per line", " second\nfirst\nfirst ");
  expect(state.prevent).toBeUndefined();
  await type("Tool names, one per line", "second");
  expect(state.prevent).toBeDefined();
  await type("Tool names, one per line", "first\nsecond");
  await press("Selected bots");
  await press("All bots");
  expect(state.prevent).toBeUndefined();
  await press("Share all tools with this space");
  expect(state.prevent).toBeDefined();
  await press("Share all tools with this space");
  expect(state.prevent).toBeUndefined();
  await press("Keep tool results whole");
  await press("Keep tool results whole");
  expect(state.prevent).toBeUndefined();
});

it("only saves reviewed guidance from an explicit exit choice", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  expect(state.prevent).toBeUndefined();
  await press("Allow this version");
  await attemptExit();
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await act(async () => exitChoice("Save")!());
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    allowServerGuidance: true,
    approvedGuidanceHash: "version-a",
  });
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(exitAction);
});

it.each(["Save", "Discard"])(
  "ignores an exit choice from a previous space (%s)",
  async (answer) => {
    await render({ serverId: "one" });
    await press("Keep tool results whole");
    await attemptExit();
    const respond = exitChoice(answer)!;
    await switchAccount();
    await act(async () => respond());
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(calls("mcp/servers/setTools")).toHaveLength(0);
  },
);

it("edits MCP visibility on demand, offering only owned active bots from this space", async () => {
  server = { ...server, allowedTools: ["search"], verbatimResults: true };
  listScopeBots(() => [
    ...availableBots,
    { ...availableBots[0], id: "three", name: "Shared", chatAccess: { kind: "member" } },
    { ...availableBots[0], id: "four", name: "Retired", archivedAt: "2025-01-02" },
    { ...availableBots[0], id: "five", name: "Other", spaceId: "elsewhere" },
  ]);
  await render({ serverId: "one" });
  expect(calls("bots/list")).toHaveLength(0);
  await press("Selected bots");
  expect(calls("bots/list")).toHaveLength(1);
  expect(node.textContent).toContain("No bots can use this server.");
  for (const name of ["Shared", "Retired", "Other"]) expect(checked(name)).toBeUndefined();
  await press("Reviewer");
  expect(checked("Reviewer")).toBe("true");
  expect(checked("Writer")).toBe("false");
  expect(node.textContent).not.toContain("No bots can use this server.");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toEqual({
    id: "one",
    revision: 4,
    allowAllTools: false,
    allowedTools: ["search"],
    verbatimResults: true,
    botScope: "selected",
    botIds: ["two"],
  });
  expect(checked("Reviewer")).toBe("true");
  expect(node.textContent).toContain("Tool access saved.");
});

it("preserves unchanged MCP visibility, including when a selection is undone", async () => {
  server = { ...server, botScope: "selected", botIds: ["two", "one"] };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  expect(checked("Reviewer")).toBe("true");
  await press("Reviewer");
  await press("Reviewer");
  await press("Keep tool results whole");
  await press("Save tool access");
  const request = calls("mcp/servers/setTools")[0]?.[1];
  expect(request).toMatchObject({ verbatimResults: true });
  expect(request).not.toHaveProperty("botScope");
  expect(request).not.toHaveProperty("botIds");
});

it("saves an empty MCP selection without converting it to all and supports explicitly reopening", async () => {
  server = { ...server, botScope: "selected", botIds: ["one"] };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await press("Writer");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({ botScope: "selected", botIds: [] });
  expect(node.textContent).toContain("No bots can use this server.");
  await press("All bots");
  expect(checked("Writer")).toBeUndefined();
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[1]?.[1]).toMatchObject({
    revision: 5,
    botScope: "all",
    botIds: [],
  });
});

it("retries a failed roster and never sends an unintended empty MCP selection", async () => {
  let fail = true;
  listScopeBots(() => {
    if (fail) throw new Error("unavailable");
    return availableBots;
  });
  await render({ serverId: "one" });
  await press("Selected bots");
  expect(node.textContent).toContain("Could not load bots");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  fail = false;
  await press("Retry");
  await press("Writer");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({ botIds: ["one"] });
});

it("keeps older MCP servers usable without offering unsupported visibility changes", async () => {
  const original = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((path, input, options) =>
    path === "mcp/servers/list"
      ? [{ ...server, botScope: undefined, botIds: undefined }]
      : original(path, input, options),
  );
  await render({ serverId: "one" });
  expect(node.textContent).not.toContain("Selected bots");
  await press("Keep tool results whole");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).not.toHaveProperty("botIds");
});

it("does not claim success if a server ignores the requested MCP visibility", async () => {
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await press("Selected bots");
  await press("Writer");
  state.rpc.mockResolvedValueOnce({ ...server, revision: 5 });
  await press("Save tool access");
  expect(node.textContent).not.toContain("Tool access saved.");
  expect(node.textContent).toContain("Reload settings");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(1);
});

it("discards a delayed visibility roster when the account changes", async () => {
  let finish!: (bots: typeof availableBots) => void;
  const waiting = new Promise<typeof availableBots>((resolve) => {
    finish = resolve;
  });
  listScopeBots(() => waiting);
  await render({ serverId: "one" });
  await press("Selected bots");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await switchAccount();
  await act(async () => finish(availableBots));
  expect(node.textContent).toContain("This page isn't available");
  expect(checked("Writer")).toBeUndefined();
});

it("does not drop a missing MCP assignment when the roster changes", async () => {
  server = { ...server, botScope: "selected", botIds: ["one", "unavailable"] };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Some bots are unavailable.");
  await press("Keep tool results whole");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).not.toHaveProperty("botIds");
  await press("Reviewer");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(1);
});

it("reloads an archived assignment even without a server revision change", async () => {
  server = { ...server, botScope: "selected", botIds: ["one", "archived"] };
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Some bots are unavailable.");
  server = { ...server, botIds: ["one"] };
  await press("Reload settings");
  expect(node.textContent).not.toContain("Some bots are unavailable.");
  await press("Reviewer");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    botScope: "selected",
    botIds: ["one", "two"],
  });
});

it("requires a fresh server before retrying a conflicting scope change", async () => {
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await press("Selected bots");
  await press("Reviewer");
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("conflict"), { status: 409 }));
  await press("Save tool access");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(1);
  server = { ...server, revision: 6, botScope: "selected", botIds: ["one"] };
  await press("Reload settings");
  expect(checked("Reviewer")).toBe("false");
  expect(checked("Writer")).toBe("true");
});

it("enforces the MCP roster limit before trying to save", async () => {
  const bots = Array.from({ length: 201 }, (_, i) => ({
    ...availableBots[0],
    id: `bot-${i}`,
    name: `Bot ${i}`,
  }));
  server = { ...server, botScope: "selected", botIds: bots.slice(0, 200).map((bot) => bot.id) };
  listScopeBots(() => bots);
  await render({ serverId: "one" });
  await press("Bot 200");
  expect(node.textContent).toContain("Select up to 200 bots.");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Bot 0");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1].botIds).toHaveLength(200);
});

it("retries MCP server identity after an initial failure instead of leaving Reload inert", async () => {
  state.selection = null;
  state.scope.mockRejectedValueOnce(new Error("Unavailable"));
  await render();
  expect(calls("mcp/servers/list")).toHaveLength(0);
  await press("Retry");
  expect(state.scope).toHaveBeenCalledTimes(2);
  expect(node.textContent).toContain("Notes");
});
it.each([false, true])(
  "opens the requested MCP server without granting tools after a first-load failure: %s",
  async (firstLoadFails) => {
    if (firstLoadFails) state.rpc.mockRejectedValueOnce(new Error("Unavailable"));
    await render({ serverId: "one" });
    if (firstLoadFails) await press("Retry");
    expect(checked("Share all tools with this space")).toBe("false");
    expect(calls("mcp/servers/list")).toHaveLength(1);
    expect(calls("mcp/servers/setTools")).toHaveLength(0);
  },
);
it("keeps the selected MCP server visible while saving the exact reviewed revision", async () => {
  await render({ serverId: "one" });
  let finish!: (s: McpServer) => void;
  state.rpc.mockReturnValueOnce(
    new Promise<McpServer>((resolve) => {
      finish = resolve;
    }),
  );
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toEqual({
    id: "one",
    revision: 4,
    allowAllTools: false,
    allowedTools: [],
    verbatimResults: false,
  });
  expect(node.textContent).toContain("example.test");
  expect(node.textContent).not.toContain("No MCP servers yet.");
  await act(async () => finish({ ...server, revision: 5 }));
  expect(node.textContent).toContain("Tool access saved.");
});
it.each([false, true])(
  "edits the native whole-result preference from %s only on explicit Save without changing tool access",
  async (whole) => {
    server = { ...server, allowedTools: ["lookup"], verbatimResults: whole };
    await render({ serverId: "one" });
    expect(checked("Keep tool results whole")).toBe(String(whole));
    await press("Keep tool results whole");
    expect(calls("mcp/servers/setTools")).toHaveLength(0);
    expect(checked("Share all tools with this space")).toBe("false");
    await press("Save tool access");
    expect(calls("mcp/servers/setTools")[0]?.[1]).toEqual({
      id: "one",
      revision: 4,
      allowAllTools: false,
      allowedTools: ["lookup"],
      verbatimResults: !whole,
    });
    expect(checked("Keep tool results whole")).toBe(String(!whole));
    expect(node.textContent).toContain("Tool access saved.");
  },
);
it("discards a native whole-result draft when its editor is closed", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  expect(checked("Keep tool results whole")).toBe("true");
  await render();
  await render({ serverId: "one" });
  expect(checked("Keep tool results whole")).toBe("false");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});
it("keeps the native whole-result draft when its reviewed revision is rejected", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  state.rpc.mockRejectedValueOnce(
    Object.assign(new Error("Server changed; reload settings"), { status: 409 }),
  );
  await press("Save tool access");
  expect(node.textContent).toContain("Server changed.");
  expect(node.textContent).not.toContain("Tool access saved.");
  expect(checked("Keep tool results whole")).toBe("true");
});
it("ignores a late native preference save response after the actor scope changes", async () => {
  await render({ serverId: "one" });
  let finish!: (s: McpServer) => void;
  state.rpc.mockReturnValueOnce(
    new Promise<McpServer>((resolve) => {
      finish = resolve;
    }),
  );
  await press("Keep tool results whole");
  await press("Save tool access");
  await switchAccount();
  await act(async () => finish({ ...server, revision: 5 }));
  expect(node.textContent).not.toContain("Tool access saved.");
  expect(node.textContent).not.toContain("example.test");
});
function guidanceCatalog(hash = "version-a", changed = false) {
  return {
    ...catalog(),
    capabilities: {
      guidanceHash: hash,
      guidanceChanged: changed,
      hasInstructions: true,
      instructionsPreview: "Ask before editing a note.",
      promptCount: 1,
      promptNames: ["summarize"],
      resourceCount: 1,
      resourceUris: ["notes://guide"],
    },
  };
}

it("previews MCP guidance as text without approving on open or close", async () => {
  await render({ serverId: "one" });
  expect(calls("mcp/servers/listTools")).toHaveLength(0);
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  expect(node.textContent).toContain("Ask before editing a note.");
  expect(node.textContent).toContain("summarize");
  expect(node.textContent).toContain("notes://guide");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Close");
  await press("Save tool access");
  const input = calls("mcp/servers/setTools")[0]?.[1];
  expect(input).not.toHaveProperty("allowServerGuidance");
  expect(input).not.toHaveProperty("approvedGuidanceHash");
});

it("refreshes guidance inside the sheet and applies only the newly reviewed version on save", async () => {
  await render({ serverId: "one" });
  await press("Keep tool results whole");
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  await press("Review server guidance");
  expect(calls("mcp/servers/listTools")).toHaveLength(1);

  const next = guidanceCatalog("version-b", true);
  next.capabilities.instructionsPreview = "Group by project.";
  next.capabilities.promptNames = ["project_summary"];
  next.capabilities.resourceUris = ["reports://projects/checklist"];
  let finish!: (value: typeof next) => void;
  state.rpc.mockReturnValueOnce(
    new Promise<typeof next>((resolve) => {
      finish = resolve;
    }),
  );
  await press("Pull to refresh");
  expect(calls("mcp/servers/listTools")).toHaveLength(2);
  expect(node.textContent).toContain("Guidance preview");
  expect(node.textContent).not.toContain("Ask before editing");
  expect(node.textContent).not.toContain("Allow this version");
  await act(async () => finish(next));
  expect(node.textContent).toContain("Group by project.");
  expect(node.textContent).toContain("project_summary");
  expect(node.textContent).toContain("reports://projects/checklist");
  expect(node.textContent).not.toContain("notes://guide");
  await press("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    verbatimResults: true,
    allowServerGuidance: true,
    approvedGuidanceHash: "version-b",
  });
});

it("retries a failed guidance read in place without saving or restoring an old approval", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  await press("Review server guidance");
  state.rpc.mockRejectedValueOnce(new Error("Unavailable"));
  await press("Pull to refresh");
  expect(node.textContent).toContain("Guidance preview");
  expect(node.textContent).toContain("Temporarily unavailable");
  expect(node.textContent).not.toContain("Allow this version");
  expect(node.textContent).not.toContain("Ask before editing");
  state.rpc.mockResolvedValueOnce(guidanceCatalog("version-b"));
  await press("Retry");
  expect(calls("mcp/servers/listTools")).toHaveLength(3);
  expect(node.textContent).not.toContain("Temporarily unavailable");
  expect(node.textContent).toContain("Ask before editing");
  expect(node.textContent).toContain("Allow this version");
  await press("Close");
  expect(state.prevent).toBeUndefined();
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Save tool access");
  const input = calls("mcp/servers/setTools")[0]?.[1];
  expect(input).not.toHaveProperty("approvedGuidanceHash");
  expect(input).not.toHaveProperty("allowServerGuidance");
});

it("distinguishes an empty preview from a failed read and rejects changed server revisions on retry", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(catalog());
  await press("Review server guidance");
  expect(node.textContent).toContain("No guidance to review.");
  expect(node.textContent).not.toContain("Retry");
  state.rpc.mockResolvedValueOnce({ ...catalog(), health: { ...unchecked, status: "error" } });
  await press("Refresh");
  expect(node.textContent).not.toContain("No guidance to review.");
  state.rpc.mockResolvedValueOnce({ ...guidanceCatalog(), revision: 5 });
  await press("Retry");
  expect(node.textContent).toContain("Reload settings");
  expect(node.textContent).not.toContain("Guidance preview");
  expect(node.textContent).not.toContain("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("clears a previously paused status when a fresh read matches the approved version", async () => {
  server = { ...server, allowServerGuidance: true, guidanceChanged: true };
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog("version-b", true));
  await press("Review server guidance");
  expect(node.textContent).toContain("Allow this version");
  state.rpc.mockResolvedValueOnce(guidanceCatalog("version-a", false));
  await press("Pull to refresh");
  expect(node.textContent).not.toContain("Allow this version");
  await press("Close");
  expect(node.textContent).not.toContain("Reading is paused.");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it.each(["offline", "missing", "unhealthy"])(
  "preserves a confirmed guidance pause when the next read is %s",
  async (mode) => {
    server = { ...server, allowServerGuidance: true };
    await render({ serverId: "one" });
    state.rpc.mockResolvedValueOnce(guidanceCatalog("version-a"));
    await press("Review server guidance");
    state.rpc.mockResolvedValueOnce(guidanceCatalog("version-b", true));
    await press("Pull to refresh");
    expect(node.textContent).toContain("Allow this version");
    if (mode === "offline") state.rpc.mockRejectedValueOnce(new Error("Offline"));
    else if (mode === "missing") state.rpc.mockResolvedValueOnce(catalog());
    else
      state.rpc.mockResolvedValueOnce({
        ...guidanceCatalog("version-a", false),
        health: { ...unchecked, status: "error" },
      });
    await press("Pull to refresh");
    expect(node.textContent).not.toContain("Allow this version");
    await press("Close");
    expect(node.textContent).toContain("Reading is paused.");
    expect(calls("mcp/servers/setTools")).toHaveLength(0);
  },
);

it("keeps a dismissed sheet closed when a guidance retry finishes", async () => {
  await render({ serverId: "one" });
  state.rpc.mockRejectedValueOnce(new Error("Offline"));
  await press("Review server guidance");
  let finish!: (value: ReturnType<typeof guidanceCatalog>) => void;
  state.rpc.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await press("Retry");
  await press("Close");
  await act(async () => finish(guidanceCatalog()));
  expect(node.textContent).not.toContain("Guidance preview");
  expect(node.textContent).not.toContain("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("saves an explicit bot selection and the approved guidance in one revision", async () => {
  listScopeBots(() => availableBots);
  await render({ serverId: "one" });
  await press("Selected bots");
  await press("Reviewer");
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")).toHaveLength(1);
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    revision: 4,
    botScope: "selected",
    botIds: ["two"],
    allowServerGuidance: true,
    approvedGuidanceHash: "version-a",
  });
  expect(node.textContent).toContain("Tool access saved.");
});

it("keeps the tool list collapsed until requested without losing the reviewed version", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  expect(checked("search")).toBeUndefined();
  await press("View tools");
  expect(calls("mcp/servers/listTools")).toHaveLength(1);
  expect(checked("search")).toBe("false");
  await press("search");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    approvedGuidanceHash: "version-a",
    allowedTools: ["search"],
  });
});

it("only enables the reviewed version on explicit save", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    id: "one",
    revision: 4,
    allowServerGuidance: true,
    approvedGuidanceHash: "version-a",
  });
  expect(node.textContent).toContain("Tool access saved.");
});

it("keeps changed guidance paused until the current preview is approved", async () => {
  server = { ...server, allowServerGuidance: true };
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog("version-b", true));
  await press("View tools");
  expect(node.textContent).toContain("Reading is paused.");
  await press("Review server guidance");
  await press("Allow this version");
  expect(calls("mcp/servers/listTools")).toHaveLength(1);
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    allowServerGuidance: true,
    approvedGuidanceHash: "version-b",
  });
});

it.each(["different", "failed", "reload"])(
  "drops a reviewed draft after %s discovery",
  async (mode) => {
    await render({ serverId: "one" });
    state.rpc.mockResolvedValueOnce(guidanceCatalog());
    await press("View tools");
    await press("Review server guidance");
    await press("Allow this version");
    if (mode === "reload") await press("Check status");
    else {
      if (mode === "failed") state.rpc.mockRejectedValueOnce(new Error("unavailable"));
      else state.rpc.mockResolvedValueOnce(guidanceCatalog("version-b"));
      await press("View tools");
    }
    await press("Save tool access");
    const input = calls("mcp/servers/setTools")[0]?.[1];
    expect(input).not.toHaveProperty("allowServerGuidance");
    expect(input).not.toHaveProperty("approvedGuidanceHash");
  },
);

it("never offers approval for a missing preview or changed server revision", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(catalog());
  await press("Review server guidance");
  expect(node.textContent).not.toContain("Allow this version");
  await press("Close");
  await press("View tools");
  state.rpc.mockResolvedValueOnce({ ...guidanceCatalog(), revision: 6 });
  await press("View tools");
  expect(node.textContent).toContain("Reload settings");
  expect(node.textContent).not.toContain("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("discards approval when the reviewed choice is switched off", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  await press("Allow server instructions & workflows");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).not.toHaveProperty("approvedGuidanceHash");
});

it("does not accept an ignored or still paused confirmation", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await press("Allow this version");
  state.rpc.mockResolvedValueOnce({ ...server, revision: 5 });
  await press("Save tool access");
  expect(node.textContent).toContain("Reload settings");
  expect(node.textContent).not.toContain("Tool access saved.");
});

it("does not carry a preview across an account change", async () => {
  await render({ serverId: "one" });
  state.rpc.mockResolvedValueOnce(guidanceCatalog());
  await press("Review server guidance");
  await switchAccount();
  expect(node.textContent).not.toContain("Ask before editing a note.");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("dismisses a stale preview before reloading even when the revision is unchanged", async () => {
  await render({ serverId: "one" });
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("changed"), { status: 409 }));
  await press("Review server guidance");
  await press("Reload settings");
  expect(node.textContent).not.toContain("Guidance preview");
  expect(node.textContent).not.toContain("Allow this version");
});

it("never enables a catalog missing instruction or resource previews", async () => {
  await render({ serverId: "one" });
  const response = guidanceCatalog();
  state.rpc.mockResolvedValueOnce({
    ...response,
    capabilities: { ...response.capabilities, resourceUris: [] },
  });
  await press("Review server guidance");
  expect(node.textContent).not.toContain("Allow this version");
  expect(calls("mcp/servers/setTools")).toHaveLength(0);
});

it("surfaces paused server guidance on mobile and lets the user disable it cleanly", async () => {
  server = { ...server, allowServerGuidance: true, guidanceChanged: true };
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Server instructions or workflows changed");
  await press("Allow server instructions & workflows");
  await press("Save tool access");
  expect(calls("mcp/servers/setTools")[0]?.[1]).toMatchObject({
    allowServerGuidance: false,
    approvedGuidanceHash: null,
  });
  expect(node.textContent).toContain("Tool access saved.");
});
