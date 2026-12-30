import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { McpServer, UsageRecordsPage } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

test("usage retries failed pages and discards a pending page on Space change", async ({ page }) => {
  await signup(page, `usage-states-${Date.now()}@rakazo.test`, "password12", "Usage states");
  await completeOnboarding(page);
  const second = await rpc<{ id: string }>(page, "spaces/create", { name: "Empty usage space" });
  const initial = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const oldResponse = Promise.withResolvers<void>();
  const oldResponseSent = Promise.withResolvers<void>();
  const date = "2026-04-03T13:20:00.000Z";
  const newest = {
    id: "latest",
    createdAt: date,
    provider: "Example provider",
    model: "Latest model",
    totalTokens: 31,
  };
  const earlier = { ...newest, id: "earlier", model: "Earlier model" };
  let attempts = 0;
  await page.route("**/rpc/usage/records", async (route) => {
    const send = (json: UsageRecordsPage) => route.fulfill({ json: { json } });
    const unavailable = () => route.fulfill({ status: 503, body: "" });
    if (route.request().headers()["x-rakazo-space-id"] === second.id) {
      expect(route.request().postDataJSON().json).toEqual({});
      return send({ records: [], nextCursor: null });
    }
    attempts++;
    const cursor = route.request().postDataJSON().json.cursor;
    if (attempts === 1) {
      await initial.promise;
      return unavailable();
    }
    if (attempts === 2) {
      expect(cursor).toBeUndefined();
      return send({ records: [newest], nextCursor: { id: newest.id, createdAt: date } });
    }
    if (attempts === 3 || attempts === 4) {
      expect(cursor).toEqual({ id: newest.id, createdAt: date });
      if (attempts === 3) return unavailable();
      return send({ records: [earlier], nextCursor: { id: earlier.id, createdAt: date } });
    }
    expect(cursor).toEqual({ id: earlier.id, createdAt: date });
    pending.resolve();
    await oldResponse.promise;
    await send({ records: [{ ...earlier, id: "stale", model: "Stale model" }], nextCursor: null });
    oldResponseSent.resolve();
  });

  await openUserSettings(page, "usage");
  const usage = page.getByTestId("usage-settings");
  await expect(usage.getByRole("status")).toHaveText("Loading…");
  initial.resolve();
  await expect(usage.getByRole("alert")).toHaveText("Could not load usage records");
  await usage.getByRole("button", { name: "Retry" }).click();
  await expect(usage.getByText(newest.model)).toBeVisible();

  await usage.getByRole("button", { name: "Load earlier" }).click();
  await expect(usage.getByRole("alert")).toBeVisible();
  await expect(usage.getByText(newest.model)).toBeVisible();
  await usage.getByRole("button", { name: "Retry" }).click();
  await expect(usage.getByText(earlier.model)).toBeVisible();
  await expect(usage.getByRole("alert")).toHaveCount(0);

  await usage.getByRole("button", { name: "Load earlier" }).click();
  await pending.promise;
  // Simulate the storage notification sent to an open Settings window by another tab.
  await page.evaluate((spaceId) => {
    const key = "rakazo:space-id";
    const oldValue = localStorage.getItem(key);
    localStorage.setItem(key, spaceId);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue: spaceId }));
  }, second.id);
  await expect(usage.getByText("No usage records")).toBeVisible();
  await expect(usage.getByRole("table")).toHaveCount(0);
  oldResponse.resolve();
  await oldResponseSent.promise;
  await expect(usage.getByText("Stale model")).toHaveCount(0);
  await expect(usage.getByText("No usage records")).toBeVisible();
});

test("settings shell is two-pane and deep-links Models Memory Voice Usage", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Settings shell ${stamp}`;
  await signup(page, `settings-shell-${stamp}@rakazo.test`, "password12", userName);
  await completeOnboarding(page);

  await page.getByTestId("user-menu-trigger").click();
  const menu = page.locator('[data-slot="popover-content"]');
  await expect(menu.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Usage", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Log out", exact: true })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Models", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "settings-account-menu-lean");
  await page.keyboard.press("Escape");

  const settings = await openUserSettings(page);
  await expect(settings.getByTestId("settings-nav")).toBeVisible();
  await expect(settings.getByTestId("settings-nav-general")).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Replies", exact: true })).toHaveCount(0);
  await settings.getByTestId("advanced-settings").locator("summary").click();
  const streamReplies = settings.getByTestId("response-streaming-toggle");
  await expect(streamReplies).toBeVisible();
  await expect(streamReplies).not.toBeChecked();
  await expect(settings.getByText("Stream replies", { exact: true })).toBeVisible();
  await streamReplies.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "settings-shell-general");
  const privacy = settings.getByRole("switch", {
    name: "Hide notification details in this browser",
  });
  await expect(privacy).not.toBeChecked();
  await privacy.click();
  await expect(privacy).toBeChecked();
  await captureScreenshot(page, testInfo, "settings-notification-privacy");
  await privacy.click();
  await expect(privacy).not.toBeChecked();
  await streamReplies.click();
  await expect(streamReplies).toBeChecked();
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem("rakazo.responseStreaming")))
    .toBe("on");

  await settings.getByTestId("settings-nav-models").click();
  await expect(settings).toHaveAttribute("data-settings-section", "models");
  await expect(settings.getByRole("heading", { name: "Models", exact: true })).toBeVisible();
  await expect(settings.getByTestId("model-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-models");

  await settings.getByTestId("settings-nav-memory").click();
  await expect(settings).toHaveAttribute("data-settings-section", "memory");
  await expect(settings.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  await expect(settings.getByTestId("memory-settings")).toBeVisible();
  const memory = settings.getByTestId("memory-settings");
  await expect(memory.getByLabel("Provider")).toBeVisible();
  await memory.getByLabel("Provider").selectOption("serenity");
  await expect(memory.getByLabel("MCP endpoint")).toBeVisible();
  await expect(memory.getByLabel("Bearer token")).toBeVisible();
  await expect(memory.getByRole("button", { name: "Recall only" })).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-memory-serenity");

  await settings.getByTestId("settings-nav-voice").click();
  await expect(settings).toHaveAttribute("data-settings-section", "voice");
  await expect(settings.getByRole("heading", { name: "Voice", exact: true })).toBeVisible();
  await expect(settings.getByTestId("voice-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-voice");

  await page.getByRole("button", { name: "Close voice settings" }).click();
  await expect(page.getByTestId("user-settings")).toHaveCount(0);

  await openUserSettings(page, "usage");
  await expect(page.getByTestId("user-settings")).toHaveAttribute("data-settings-section", "usage");
  await expect(page.getByTestId("usage-settings")).toBeVisible();
  await captureScreenshot(page, testInfo, "settings-shell-usage");
});

async function settingsScreenshot(
  page: Page,
  settings: Locator,
  info: TestInfo,
  name: string,
  cropHeight?: number,
) {
  const path = info.outputPath(`settings-window-${name}.png`);
  if (cropHeight) {
    const box = await settings.boundingBox();
    expect(box).not.toBeNull();
    await page.screenshot({
      path,
      animations: "disabled",
      caret: "hide",
      clip: { x: box!.x + 220, y: box!.y, width: 820, height: cropHeight },
    });
  } else {
    await settings.screenshot({ path, animations: "disabled", caret: "hide" });
  }
  await info.attach(name, { path, contentType: "image/png" });
}

for (const theme of ["light", "dark"] as const) {
  test(`settings window design states in ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: theme });

    for (const endpoint of ["me", "bootstrap"] as const) {
      await page.route(`**/rpc/${endpoint}`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const me = endpoint === "me" ? body.json : body.json?.me;
        if (me)
          Object.assign(me, {
            billingEnabled: true,
            sandboxProvider: "none",
            isDeploymentOwner: true,
          });
        await route.fulfill({ response, json: body });
      });
    }
    await page.route("**/api/auth/account-security", (route) =>
      route.fulfill({
        json: {
          hasPassword: true,
          passwordChangeEnabled: true,
          freshOidcAuth: false,
          ssoLinked: false,
          emailDeletion: false,
          sso: { name: "Example SSO" },
        },
      }),
    );
    const fixture = (endpoint: string, json: unknown) =>
      page.route(`**/rpc/${endpoint}`, (route) => route.fulfill({ json: { json } }));
    const date = "2099-01-01T12:00:00.000Z";
    await fixture("billing/status", {
      access: true,
      canManage: true,
      trialAvailable: false,
      trialDays: 7,
      state: "active",
      price: { amount: 1200, currency: "usd", interval: "month", intervalCount: 1 },
      seats: 1,
      trialEndsAt: null,
      currentPeriodEndsAt: date,
      cancelAtPeriodEnd: false,
      hasCustomer: true,
    });
    await fixture("usage/records", {
      records: [
        {
          id: "sample-usage",
          provider: "Example provider",
          model: "Example model",
          createdAt: date,
          totalTokens: 183920,
        },
      ],
      nextCursor: null,
    });
    await fixture("messaging/status", {
      enabled: true,
      providers: ["slack"],
      openSignup: false,
      identities: [],
    });
    await fixture("messaging/channels/list", []);
    await fixture("messaging/connections/list", []);

    await fixture("memory/providerConfig", {
      provider: "serenity",
      settings: { brainLabel: "Research memory", allowWrites: "false" },
      defaultMemoryScope: "shared",
      updatedAt: date,
    });
    await fixture("memory/list", [
      {
        id: "sample-memory",
        path: "notes/research.md",
        content: "Research notes",
        revision: 3,
        updatedAt: date,
      },
    ]);

    await signup(
      page,
      `settings-window-${theme}-${Date.now()}@example.test`,
      "password12",
      "Settings Review",
    );
    await completeOnboarding(page);
    await rpc(page, "voice/connect", { provider: "scripted", apiKey: "offline-voice-fixture" });
    await fixture("messaging/installations/list", {
      available: true,
      workspaces: [
        {
          id: "sample-workspace",
          botId: activeBotId(page),
          workspaceName: "Example Studio",
          installerName: "Workspace admin",
          status: "active",
          revision: 1,
        },
      ],
    });
    await fixture("connections/list", [
      {
        id: "sample-connection",
        connectorId: "native",
        provider: "github",
        displayName: "Work",
        status: "connected",
        capabilities: [],
        createdAt: date,
        remoteAccountId: null,
      },
    ]);
    await fixture("connections/tools", [
      { name: "list-issues", description: "List issues for the workspace." },
    ]);
    await fixture("capabilities/list", [
      {
        id: "sample-source",
        kind: "api",
        name: "Inventory API",
        source: "https://api.example.test/openapi.json",
        version: "1.0.0",
        digest: "fixture-digest",
        secretConfigured: false,
        config: {},
        createdAt: date,
      },
    ]);
    const sampleServer: McpServer = {
      id: "sample-existing",
      spaceId: "example-space",
      slug: "research",
      name: "Research MCP",
      description: "",
      transport: "streamable_http",
      endpoint: "https://research.example.test/mcp",
      command: null,
      args: [],
      envKeys: [],
      headerKeys: [],
      hasSecret: false,
      oauthStatus: "reconnect",
      enabled: true,
      allowAllTools: false,
      allowedTools: ["lookup"],
      verbatimResults: false,
      revision: 1,
      createdAt: date,
      updatedAt: date,
    };
    const servers = [sampleServer];
    await page.route("**/rpc/mcp/servers/list", (route) =>
      route.fulfill({ json: { json: servers } }),
    );
    const settings = await openUserSettings(page);
    const shot = (state: string, height?: number) =>
      settingsScreenshot(page, settings, info, `${state}-${theme}`, height);
    const nav = (section: string) => settings.getByTestId(`settings-nav-${section}`).click();
    const heading = (name: string) => settings.getByRole("heading", { name, exact: true });

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(settings).toHaveCSS("width", "1040px");
    await expect(settings).toHaveCSS("height", "720px");
    await expect(settings.getByTestId("settings-nav")).toHaveCSS("width", "220px");
    await expect(settings.getByRole("button", { name: "Link SSO", exact: true })).toBeVisible();
    await shot("01");
    await settings.getByRole("button", { name: "Password", exact: true }).click();
    await expect(heading("Password")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(heading("General")).toBeVisible();
    await settings.getByTestId("advanced-settings").locator("summary").click();
    await expect(settings.getByTestId("response-streaming-toggle")).toBeVisible();
    await settings.getByTestId("settings-pane").evaluate((pane) => {
      pane.scrollTop = pane.scrollHeight;
    });
    await shot("02");

    await nav("messaging");
    await expect(settings.getByTestId("messaging-settings")).toBeVisible();
    await expect(heading("Chat apps")).toBeVisible();
    await expect(settings.getByText("Example Studio", { exact: true })).toBeVisible();
    await shot("03");

    await nav("memory");
    await expect(settings.getByText("Research memory", { exact: false })).toBeVisible();
    await expect(settings.getByText("notes/research.md", { exact: true })).toBeVisible();
    await shot("04");

    await nav("voice");
    const provider = settings.getByRole("button", { name: /^Scripted/ });
    await expect(provider).toBeVisible();
    await shot("05");
    await provider.click();
    await expect(heading("Scripted")).toBeVisible();
    await expect(settings.getByLabel("Voice for this Space")).toBeVisible();
    await shot("06");
    await page.keyboard.press("Escape");
    await expect(heading("Voice")).toBeVisible();

    await nav("confirmations");
    const email = settings.getByRole("switch", { name: "Ask before sending external email" });
    await expect(email).toBeEnabled();
    await email.click();
    await expect(email).toBeChecked();
    await shot("07");
    await email.click();
    await expect(email).not.toBeChecked();

    await nav("credentials");
    await settings.getByTestId("credential-add").click();
    await expect(heading("Add credential")).toBeVisible();
    await expect(settings.getByTestId("credential-name")).toBeFocused();
    await shot("09");
    await settings.getByTestId("credential-name").fill("fixture-token");
    await settings.getByTestId("credential-origin").fill("https://api.example.test");
    await settings.getByTestId("credential-value").fill("offline-credential-fixture");
    await settings.getByTestId("credential-add-save").click();
    await expect(heading("Credentials")).toBeVisible();
    await settings.getByRole("button", { name: "Credential actions" }).click();
    await expect(page.getByRole("menuitem", { name: "Replace value" })).toBeVisible();
    await shot("08");
    await page.keyboard.press("Escape");
    await expect(heading("Credentials")).toBeVisible();

    for (const [section, title, height] of [
      ["usage", "Usage", 300],
      ["billing", "Billing", 340],
      ["updates", "Updates", 330],
      ["collaboration", "Bot collaboration", 300],
      ["computer", "Computer", 310],
    ] as const) {
      await nav(section);
      await expect(heading(title)).toBeVisible();
      if (section === "usage")
        await expect(settings.getByText("183,920", { exact: true })).toBeVisible();
      if (section === "billing")
        await expect(settings.getByRole("button", { name: "Manage" })).toBeVisible();
      if (section === "collaboration")
        await expect(settings.getByRole("switch", { name: "Bot collaboration" })).toBeEnabled();
      await shot(`10-${section}`, height);
    }

    await nav("integrations");
    const github = settings.getByTestId("connection-tile-github");
    await expect(github).toBeVisible();
    await shot("11");
    await github.click();
    await expect(heading("GitHub")).toBeVisible();
    await shot("12");
    await page.keyboard.press("Escape");
    await expect(heading("Integrations")).toBeVisible();
    await settings.getByRole("tab", { name: "Tool sources" }).click();
    await expect(heading("Configured servers")).toBeVisible();
    await expect(settings.getByText("OAuth expired", { exact: true })).toBeVisible();
    await expect(settings.getByText("Inventory API", { exact: true })).toBeVisible();
    await settings.getByTestId("integration-add-menu").click();
    await expect(page.getByRole("menuitem", { name: "Add MCP server" })).toBeVisible();
    await shot("13");
    await page.getByRole("menuitem", { name: "Add MCP server" }).click();
    await expect(heading("Add MCP server")).toBeVisible();
    await settings.getByLabel("Server name").fill("Sample catalog");
    await settings.getByLabel("Server URL").fill("https://mcp.example.test");
    await shot("14");
    await page.route("**/rpc/mcp/servers/create", (route) => {
      expect(route.request().postDataJSON().json).toMatchObject({
        name: "Sample catalog",
        endpoint: "https://mcp.example.test",
        transport: "streamable_http",
      });
      const added = {
        ...sampleServer,
        id: "sample-mcp",
        slug: "sample-catalog",
        name: "Sample catalog",
        endpoint: "https://mcp.example.test",
        oauthStatus: "none" as const,
      };
      servers.push(added);
      return route.fulfill({ json: { json: added } });
    });
    await settings.getByRole("button", { name: "Add server", exact: true }).click();
    await expect(heading("Integrations")).toBeVisible();
    await expect(heading("Configured servers")).toBeVisible();
    await expect(settings.getByText("Sample catalog", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
  });
}
