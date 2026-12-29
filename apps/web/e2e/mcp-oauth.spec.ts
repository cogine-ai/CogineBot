import { expect, type Route, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CHANNEL } from "../src/lib/mcp-connect";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openIntegrationAdd,
  openIntegrations,
  signup,
} from "./helpers";

function serverFixture(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: "mcp-oauth-server",
    spaceId: "mcp-oauth-workspace",
    slug: "linear",
    name: "Linear MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.linear.test/mcp",
    command: null,
    args: [],
    envKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "none",
    enabled: true,
    verbatimResults: false,
    allowAllTools: false,
    allowedTools: [],
    revision: 1,
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
    ...overrides,
  };
}

test("offers a mobile return without a separate browser login", async ({ page }, testInfo) => {
  await page.goto(
    "/mcp/oauth/callback?state=mobile-a8e4121d-52e9-4e73-8565-19c165aba24a&error=access_denied",
  );
  await expect(page.getByRole("button", { name: "Return to CogineBot" })).toBeVisible();
  await expect(page).toHaveURL(/\/mcp\/oauth\/callback$/);
  await captureScreenshot(page, testInfo, "mcp-mobile-return");
});

test("connects an MCP server through the OAuth popup callback", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-oauth-${stamp}@example.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  let oauthStatus: McpServer["oauthStatus"] = "unknown";
  let hasSecret = true;
  let authorizationBegins = 0;
  const server = serverFixture({
    hasSecret,
    oauthStatus,
    health: {
      status: "ok",
      message: null,
      code: null,
      toolCount: 3,
      checkedAt: "2026-12-23T00:00:00Z",
    },
  });
  const browserOrigin = new URL(page.url()).origin;
  let releaseCompletion = () => {};
  let markCompletionStarted = () => {};
  const completionGate = new Promise<void>((resolve) => {
    releaseCompletion = resolve;
  });
  const completionStarted = new Promise<void>((resolve) => {
    markCompletionStarted = resolve;
  });

  await page.context().route("**/rpc/mcp/servers/list", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: [{ ...server, hasSecret, oauthStatus }] }),
    });
  });
  await page.context().route("**/rpc/mcp/assignments/all", async (route) => {
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json: [] }) });
  });
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    authorizationBegins += 1;
    expect(route.request().postDataJSON()).toEqual({
      json: {
        serverId: server.id,
        redirectUri: `${browserOrigin}/mcp/oauth/callback`,
      },
    });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          status: "authorization_required",
          sessionId: "mcp-oauth-session",
          authorizationUrl: `${browserOrigin}/mcp/oauth/callback?code=fake-code&state=mcp-oauth-session`,
        },
      }),
    });
  });
  await page.context().route("**/rpc/mcp/oauth/complete", async (route: Route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: {
        sessionId: "mcp-oauth-session",
        code: "fake-code",
        state: "mcp-oauth-session",
      },
    });
    markCompletionStarted();
    await completionGate;
    oauthStatus = "connected";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { ok: true } }),
    });
  });

  await openIntegrations(page);
  await page.getByRole("tab", { name: "Tool sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Configured servers" })).toBeVisible();
  await expect(page.getByText("Linear MCP", { exact: true })).toBeVisible();
  await expect(page.getByText("OAuth status unavailable", { exact: true })).toBeVisible();
  await expect(page.getByText(/Last check.*Reachable · 3 tools/)).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-last-check");
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toHaveCount(0);
  oauthStatus = "none";
  hasSecret = false;
  await page.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(page.getByRole("button", { name: "Connect OAuth", exact: true })).toBeVisible();
  expect(authorizationBegins).toBe(0);
  await expect(page.getByLabel("Access token (optional)")).toBeHidden();
  await captureScreenshot(page, testInfo, "mcp-oauth-ready");

  await openIntegrationAdd(page, "Add MCP server");
  await page.getByLabel("Authentication", { exact: true }).selectOption("bearer");
  await expect(page.getByLabel("Access token (optional)")).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Connect OAuth", exact: true }).click();
  const popup = await popupPromise;
  await completionStarted;
  await expect(popup.getByText("Finishing MCP connection…", { exact: true })).toBeVisible();
  await captureScreenshot(popup, testInfo, "mcp-oauth-callback");

  releaseCompletion();
  await expect(page.getByText("OAuth connected", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reconnect OAuth", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await captureScreenshot(page, testInfo, "mcp-oauth-connected");

  oauthStatus = "reconnect";
  hasSecret = true;
  await page.evaluate((channelName) => {
    const channel = new BroadcastChannel(channelName);
    channel.postMessage({ type: "mcp-oauth-complete" });
    channel.close();
  }, MCP_OAUTH_CHANNEL);
  await expect(page.getByText("OAuth expired", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "mcp-oauth-expired");
});

test("starts T3 OAuth from the integrations list", async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `t3-oauth-${Date.now()}@example.test`, "password12", "Local integrations");
  await page.waitForURL(/\/(onboarding|app)/);
  await createNamedBot(page, "Local Bot");
  const origin = new URL(page.url()).origin;
  const serverId = "local-t3-test-server";
  let connected = false;
  await page.route("**/rpc/mcp/servers/localT3", (route) =>
    route.fulfill({ json: { json: connected ? "connected" : "ready" } }),
  );
  await page.route("**/rpc/mcp/servers/prepareLocalT3", (route) =>
    route.fulfill({ json: { json: { id: serverId } } }),
  );
  await page.route("**/rpc/mcp/oauth/begin", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: { serverId, redirectUri: `${origin}/mcp/oauth/callback` },
    });
    return route.fulfill({
      json: {
        json: {
          status: "authorization_required",
          sessionId: "t3-fixture-session",
          authorizationUrl: `${origin}/fixture-t3-authorize`,
        },
      },
    });
  });
  await page.context().route("**/fixture-t3-authorize", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<a href="/mcp/oauth/callback?code=fixture-code&amp;state=t3-fixture-session">Approve</a>',
    }),
  );
  await page.context().route("**/rpc/mcp/oauth/complete", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: {
        sessionId: "t3-fixture-session",
        code: "fixture-code",
        state: "t3-fixture-session",
      },
    });
    connected = true;
    return route.fulfill({ json: { json: { ok: true } } });
  });

  await openIntegrations(page);
  const tile = page.getByRole("button", { name: "T3", exact: true });
  await expect(tile).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await captureScreenshot(page, testInfo, "t3-integration-light");
  const popup = page.waitForEvent("popup");
  await tile.click();
  await (await popup).getByRole("link", { name: "Approve" }).click();
  await expect(page.getByRole("button", { name: "T3 Connected", exact: true })).toBeVisible();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await captureScreenshot(page, testInfo, "t3-integration-dark");
});

test("offers OAuth only for enabled stdio servers with a registered client", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `mcp-stdio-${stamp}@example.test`, "password12", "MCP OAuth");
  await completeOnboarding(page);

  const managed = serverFixture({
    id: "managed-stdio",
    slug: "managed-stdio",
    name: "Managed MCP",
    transport: "stdio",
    endpoint: null,
    command: "fixture-mcp",
    hasSecret: true,
    stdioOAuthConfigured: true,
  });
  const staticServer = {
    ...managed,
    id: "static-stdio",
    slug: "static-stdio",
    name: "Static MCP",
    stdioOAuthConfigured: false,
  };
  const disabled: McpServer = {
    ...managed,
    id: "disabled-stdio",
    slug: "disabled-stdio",
    name: "Disabled MCP",
    enabled: false,
    oauthStatus: "connected",
  };
  await page
    .context()
    .route("**/rpc/mcp/servers/list", (route) =>
      route.fulfill({ json: { json: [managed, staticServer, disabled] } }),
    );
  await page
    .context()
    .route("**/rpc/mcp/assignments/all", (route) => route.fulfill({ json: { json: [] } }));
  const origin = new URL(page.url()).origin;
  await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
    expect(route.request().postDataJSON().json.serverId).toBe(managed.id);
    await route.fulfill({
      json: {
        json: {
          status: "authorization_required",
          sessionId: "stdio-test-session",
          authorizationUrl: `${origin}/mcp/oauth/callback?code=fixture-code&state=stdio-test-session`,
        },
      },
    });
  });
  await page.context().route("**/rpc/mcp/oauth/complete", async (route) => {
    managed.oauthStatus = "connected";
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.context().route("**/rpc/mcp/oauth/disconnect", async (route) => {
    expect(route.request().postDataJSON().json.serverId).toBe(disabled.id);
    disabled.oauthStatus = "none";
    await route.fulfill({ json: { json: { ok: true } } });
  });

  await openIntegrations(page);
  await page.getByRole("tab", { name: "Tool sources", exact: true }).click();
  await expect(page.getByText("Static MCP", { exact: true })).toBeVisible();
  await expect(page.getByText("Disabled MCP", { exact: true })).toBeVisible();
  const connect = page.getByRole("button", { name: "Connect OAuth", exact: true });
  await expect(connect).toHaveCount(1);
  await captureScreenshot(page, testInfo, "mcp-stdio-oauth-disabled-revoke");
  const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
  await expect(disconnect).toHaveCount(1);
  await disconnect.click();
  await expect(disconnect).toHaveCount(0);
  await captureScreenshot(page, testInfo, "mcp-stdio-oauth-ready");
  await connect.click();
  await expect(page.getByText("OAuth connected", { exact: true })).toBeVisible();
  await expect(disconnect).toHaveCount(1);
  await captureScreenshot(page, testInfo, "mcp-stdio-oauth-connected");
});
