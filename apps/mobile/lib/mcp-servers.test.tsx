// @vitest-environment jsdom
import type { McpServer } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IntegrationSetup from "../app/(settings)/integration-setup";
import McpSettings from "../app/(settings)/mcp";

const state = vi.hoisted(() => ({
  params: {} as { serverId?: string; mode?: string },
  generation: 0,
  selection: "space" as string | null,
  scope: vi.fn(),
  rpc: vi.fn(),
  alert: vi.fn(),
  link: vi.fn(),
  open: vi.fn(),
  listeners: new Set<() => void>(),
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), canGoBack: () => true },
}));

vi.mock("expo-router", () => ({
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
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Alert: { alert: state.alert },
    Linking: { openURL: state.link },
    ActivityIndicator: () => <span role="progressbar" />,
    RefreshControl: () => null,
    Text: view,
    View: view,
    ScrollView: view,
    StyleSheet: { create: (styles: unknown) => styles },
    TextInput: ({
      accessibilityLabel,
      value,
      onChangeText,
      secureTextEntry,
      keyboardType,
    }: {
      accessibilityLabel: string;
      value: string;
      onChangeText: (s: string) => void;
      secureTextEntry?: boolean;
      keyboardType?: string;
    }) => (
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
  state.generation = 0;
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
  const input = node.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`Missing ${label}`);
  return input;
}
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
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
it("only removes a server after confirmation", async () => {
  await render({ serverId: "one" });
  await press("Remove server");
  expect(calls("mcp/servers/remove")).toHaveLength(0);
  await act(async () => confirmation()());
  expect(calls("mcp/servers/remove")[0]?.[1]).toEqual({ id: "one" });
  expect(state.router.back).toHaveBeenCalledOnce();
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
it("checks unknown status and handles a server without OAuth", async () => {
  server = { ...server, oauthStatus: "unknown", hasSecret: true };
  await render({ serverId: "one" });
  expect(node.textContent).toContain("Connection status unavailable.");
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
