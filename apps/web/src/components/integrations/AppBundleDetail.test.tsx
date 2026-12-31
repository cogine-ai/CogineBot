// @vitest-environment jsdom
import type { AgentSkillCatalogEntry, McpServer } from "@rakazo/contracts";
import { deriveAppBundleState, findAppBundleManifest } from "@rakazo/core";
import type { ChangeEventHandler, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AppBundleDetail } from "./AppBundleDetail";

const {
  createServer,
  enableBuiltinFeishu,
  checkServer,
  disconnectOauth,
  capturedLarkApi,
  connectMcpOauth,
  mockRpc,
  mockCurrent,
} = vi.hoisted(() => {
  const createServer = vi.fn();
  const enableBuiltinFeishu = vi.fn();
  const checkServer = vi.fn();
  const disconnectOauth = vi.fn();
  const connectMcpOauth = vi.fn();
  const capturedLarkApi: { current: unknown } = { current: null };
  const larkMethods = {
    get: vi.fn().mockResolvedValue({
      configured: true,
      domain: "feishu",
      mode: "websocket",
      appId: "cli_test",
      botName: "CogineBot",
      connectionStatus: "connected",
    }),
    save: vi.fn(),
    remove: vi.fn(),
  };
  // Mimic oRPC's callable Proxy where accessing unknown props (like `.name`) returns another Proxy.
  const larkProxy = new Proxy(() => undefined, {
    get(_target, prop) {
      if (prop in larkMethods) return larkMethods[prop as keyof typeof larkMethods];
      return new Proxy(() => undefined, {});
    },
  });
  return {
    createServer,
    enableBuiltinFeishu,
    checkServer,
    disconnectOauth,
    capturedLarkApi,
    connectMcpOauth,
    mockRpc: {
      mcp: {
        servers: {
          create: createServer,
          enableBuiltinFeishu,
          check: checkServer,
        },
        oauth: { disconnect: disconnectOauth },
      },
      messaging: { lark: larkProxy },
    },
    mockCurrent: () => true,
  };
});

vi.mock("../../lib/space-rpc", () => ({
  useSpaceRpc: () => mockRpc,
  useSpaceRpcCurrent: () => mockCurrent,
}));
vi.mock("../../lib/mcp-connect", () => ({
  connectMcpOauth: (...args: unknown[]) => connectMcpOauth(...args),
  MCP_OAUTH_CHANNEL: "rakazo:mcp-oauth",
}));
vi.mock("../../pages/LarkMessagingSettings", () => ({
  LarkMessagingSettings: ({ api }: { api: unknown }) => {
    capturedLarkApi.current = api;
    return <div data-testid="mock-lark-settings">Lark Settings Mock</div>;
  },
}));
vi.mock("./McpToolAccess", () => ({
  McpToolAccess: ({ server }: { server: McpServer }) => (
    <div data-testid={`mock-tool-access-${server.id}`}>Tool access for {server.name}</div>
  ),
}));
vi.mock("./IntegrationAppIcon", () => ({
  IntegrationAppIcon: ({ name }: { name: string }) => <span>{name}</span>,
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    i18n: { locale: "en-US" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  Card: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Input: ({
    value,
    onChange,
    "aria-label": ariaLabel,
  }: {
    value: string;
    onChange: ChangeEventHandler<HTMLInputElement>;
    "aria-label"?: string;
  }) => <input value={value} onChange={onChange} aria-label={ariaLabel} />,
}));

const container = document.createElement("div");
const root = createRoot(container);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(async () => {
  await act(async () => root.render(null));
  createServer.mockReset();
  enableBuiltinFeishu.mockReset();
  checkServer.mockReset();
  disconnectOauth.mockReset();
  connectMcpOauth.mockReset();
  capturedLarkApi.current = null;
});

it("renders all three orthogonal facets for Feishu (Messaging, MCP tools, Skills) in one unified detail view", async () => {
  const feishu = findAppBundleManifest("feishu")!;
  const mcpServer = {
    id: "srv-feishu",
    spaceId: "sp-1",
    slug: "mcp",
    name: "飞书 MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "http://127.0.0.1:3005/mcp",
    command: null,
    args: [],
    envKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "none",
    enabled: true,
    verbatimResults: false,
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "selected",
    botIds: ["bot-chief"],
    allowAllTools: true,
    allowedTools: [],
    revision: 1,
    health: { status: "ok", message: null, code: null, toolCount: 19, checkedAt: null },
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
  } as unknown as McpServer;
  const skill = {
    id: "sk-1",
    name: "飞书多维表格指南",
    description: "读写飞书多维表格",
    source: "plugin",
    readOnly: true,
  } as unknown as AgentSkillCatalogEntry;

  const state = deriveAppBundleState(feishu, {
    mcpServers: [mcpServer],
    messagingConnectedProviders: new Set(["lark"]),
    skills: [skill],
  });

  await act(async () =>
    root.render(<AppBundleDetail state={state} onRefresh={vi.fn()} onOpenPlugins={vi.fn()} />),
  );

  expect(container.querySelector('[data-testid="bundle-section-messaging"]')).toBeTruthy();
  expect(container.querySelector('[data-testid="mock-lark-settings"]')).toBeTruthy();
  // Ensure oRPC callable Proxy is unwrapped to a plain object so React dev prop inspection never throws.
  expect(typeof capturedLarkApi.current).toBe("object");
  expect(capturedLarkApi.current).toHaveProperty("get");
  expect(capturedLarkApi.current).toHaveProperty("save");
  expect(capturedLarkApi.current).toHaveProperty("remove");
  expect(container.querySelector('[data-testid="mock-tool-access-srv-feishu"]')).toBeTruthy();
  expect(container.textContent).toContain("19 MCP tools");
  expect(container.textContent).toContain("1 Bot only");
  expect(container.textContent).toContain("飞书多维表格指南");
});

it("offers one-click MCP setup for unconfigured apps like Notion without showing messaging facet", async () => {
  const notion = findAppBundleManifest("notion")!;
  const state = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(notion, {
    mcpServers: [],
    skills: [],
  });
  createServer.mockResolvedValue({ id: "srv-notion" });
  const onRefresh = vi.fn().mockResolvedValue(undefined);

  await act(async () => root.render(<AppBundleDetail state={state} onRefresh={onRefresh} />));

  expect(container.querySelector('[data-testid="bundle-section-messaging"]')).toBeNull();
  expect(container.textContent).toContain("Connect Notion MCP");

  const connectBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Connect MCP"),
  )!;
  await act(async () => connectBtn.click());

  expect(createServer).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "Notion",
      transport: "streamable_http",
      endpoint: "https://mcp.notion.com/mcp",
      enabled: true,
    }),
  );
  expect(onRefresh).toHaveBeenCalledOnce();
});

it("resets endpoint draft when switching bundles and validates non-HTTP URLs", async () => {
  const notion = findAppBundleManifest("notion")!;
  const linear = findAppBundleManifest("linear")!;
  const notionState = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(notion, {
    mcpServers: [],
    skills: [],
  });
  const linearState = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(linear, {
    mcpServers: [],
    skills: [],
  });

  await act(async () => root.render(<AppBundleDetail state={notionState} onRefresh={vi.fn()} />));
  const input = container.querySelector("input") as HTMLInputElement;
  expect(input.value).toBe("https://mcp.notion.com/mcp");

  await act(async () => root.render(<AppBundleDetail state={linearState} onRefresh={vi.fn()} />));
  expect((container.querySelector("input") as HTMLInputElement).value).toBe(
    "https://mcp.linear.app/mcp",
  );

  await act(async () => {
    const el = container.querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, "javascript:alert(1)");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const connectBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Connect MCP"),
  )!;
  await act(async () => connectBtn.click());
  expect(createServer).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Add an HTTPS server URL.",
  );
});

it("handles OAuth outcomes and disconnect on configured remote MCP servers", async () => {
  const notion = findAppBundleManifest("notion")!;
  const server = {
    id: "srv-notion",
    spaceId: "sp-1",
    slug: "notion",
    name: "Notion",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.notion.com/mcp",
    command: null,
    args: [],
    envKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "reconnect",
    enabled: true,
    verbatimResults: false,
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "all",
    botIds: [],
    allowAllTools: true,
    allowedTools: [],
    revision: 1,
    health: { status: "ok", message: null, code: null, toolCount: 4, checkedAt: null },
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
  } as unknown as McpServer;
  const state = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(notion, {
    mcpServers: [server],
    skills: [],
  });
  connectMcpOauth.mockResolvedValue("already_connected");
  disconnectOauth.mockResolvedValue(undefined);
  const onRefresh = vi.fn().mockResolvedValue(undefined);

  await act(async () => root.render(<AppBundleDetail state={state} onRefresh={onRefresh} />));
  expect(container.textContent).toContain("Last check");
  expect(container.textContent).toContain("Reachable · 4 tools");
  expect(container.textContent).toContain("OAuth expired");
  expect(container.textContent).not.toMatch(/Invalid Date|1970|Connected ·/);
  const reconnectBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Reconnect OAuth"),
  )!;
  await act(async () => reconnectBtn.click());
  expect(connectMcpOauth).toHaveBeenCalledWith("srv-notion", undefined, mockRpc);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("already connected");

  const disconnectBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Disconnect"),
  )!;
  await act(async () => disconnectBtn.click());
  expect(disconnectOauth).toHaveBeenCalledWith({ serverId: "srv-notion" });
  expect(onRefresh).toHaveBeenCalledTimes(2);
});

it("offers 1-click built-in Feishu MCP and Messaging navigation when Feishu messaging is connected", async () => {
  const feishu = findAppBundleManifest("feishu")!;
  const disconnectedState = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(feishu, {
    mcpServers: [],
    messagingConnectedProviders: new Set(),
    skills: [],
  });
  const onOpenMessaging = vi.fn();
  const onRefresh = vi.fn().mockResolvedValue(undefined);

  // Before messaging is connected: built-in enable button is disabled and Manage Bot links button is hidden.
  await act(async () =>
    root.render(
      <AppBundleDetail
        state={disconnectedState}
        onRefresh={onRefresh}
        onOpenMessaging={onOpenMessaging}
      />,
    ),
  );
  const disabledBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Enable built-in Feishu MCP"),
  ) as HTMLButtonElement;
  expect(disabledBtn).toBeTruthy();
  expect(disabledBtn.disabled).toBe(true);
  expect(
    [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Manage Bot links & groups"),
    ),
  ).toBeUndefined();

  // After messaging is connected: 1-click button works and Manage Bot links button navigates to Messaging.
  const connectedState = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(feishu, {
    mcpServers: [],
    messagingConnectedProviders: new Set(["lark"]),
    skills: [],
  });
  enableBuiltinFeishu.mockResolvedValue({ id: "srv-feishu-builtin" });

  await act(async () =>
    root.render(
      <AppBundleDetail
        state={connectedState}
        onRefresh={onRefresh}
        onOpenMessaging={onOpenMessaging}
      />,
    ),
  );
  const manageBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Manage Bot links & groups"),
  )!;
  await act(async () => manageBtn.click());
  expect(onOpenMessaging).toHaveBeenCalledOnce();

  const enableBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Enable built-in Feishu MCP"),
  ) as HTMLButtonElement;
  expect(enableBtn.disabled).toBe(false);
  await act(async () => enableBtn.click());
  expect(enableBuiltinFeishu).toHaveBeenCalledOnce();
  expect(onRefresh).toHaveBeenCalledOnce();
});

it("displays server-managed built-in badge and subtitle for built-in Feishu MCP cards", async () => {
  const feishu = findAppBundleManifest("feishu")!;
  const builtinServer = {
    id: "srv-feishu-builtin",
    spaceId: "sp-1",
    slug: "feishu-mcp",
    name: "Feishu MCP",
    description: "",
    transport: "stdio",
    endpoint: null,
    command: "builtin:feishu-mcp",
    args: [],
    envKeys: ["APP_ID", "APP_SECRET", "LARK_DOMAIN"],
    headerKeys: [],
    hasSecret: true,
    oauthStatus: "none",
    enabled: true,
    verbatimResults: false,
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "all",
    botIds: [],
    allowAllTools: true,
    allowedTools: [],
    revision: 1,
    health: { status: "ok", message: null, code: null, toolCount: 19, checkedAt: null },
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
  } as unknown as McpServer;
  const state = deriveAppBundleState<McpServer, AgentSkillCatalogEntry>(feishu, {
    mcpServers: [builtinServer],
    messagingConnectedProviders: new Set(["lark"]),
    skills: [],
  });

  await act(async () => root.render(<AppBundleDetail state={state} onRefresh={vi.fn()} />));
  expect(Array.from(container.querySelectorAll("span"), (node) => node.textContent)).toContain(
    "Built-in",
  );
  expect(container.textContent).toContain("Managed by server · Built-in Feishu MCP");
  expect(container.textContent).not.toContain("builtin:feishu-mcp");
});
