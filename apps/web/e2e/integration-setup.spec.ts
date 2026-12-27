import { expect, test } from "@playwright/test";
import type { ConnectionCatalogItem } from "@rakazo/contracts";
import { NATIVE_APPLICATIONS } from "../src/components/integrations/native-application-options";
import {
  captureScreenshot,
  completeOnboarding,
  openIntegrationAdd,
  openIntegrations,
  signup,
} from "./helpers";

test("integration brands render locally in both themes and in MCP discovery", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.route("**/rpc/connections/catalog", async (route) => {
    const response = await route.fetch();
    const body: { json: ConnectionCatalogItem[] } = await response.json();
    await route.fulfill({
      response,
      json: { json: body.json.filter((item) => item.connectorId === "native") },
    });
  });
  await page.route("**/rpc/capabilities/catalogSearch", (route) =>
    route.fulfill({
      json: {
        json: {
          enabled: true,
          results: [
            {
              domain: "github.com",
              name: "github.com",
              description: "",
              pageUrl: null,
              surfaces: [
                { kind: "mcp", slug: "github-com", source: "https://example.test/mcp", auth: null },
              ],
            },
            {
              domain: "example.test",
              name: "Example",
              description: "",
              pageUrl: null,
              surfaces: [
                {
                  kind: "mcp",
                  slug: "example",
                  source: "https://example.test/other-mcp",
                  auth: null,
                },
              ],
            },
          ],
        },
      },
    }),
  );
  await signup(
    page,
    `integration-brands-${Date.now()}@rakazo.test`,
    "password12",
    "Integration Test",
  );
  await completeOnboarding(page);
  await openIntegrations(page);

  const dialog = page.getByRole("dialog", { name: "Integrations" });
  const catalog = dialog.locator("#integration-list");
  const github = catalog.getByTestId("connection-tile-github").locator("img");
  await expect(github).toBeVisible();
  const githubSrc = (await github.getAttribute("src"))!;
  const brandedTiles = NATIVE_APPLICATIONS.filter(({ id }) => id !== "knowai").map(
    ({ id }) => `[data-testid="connection-tile-${id}"] img`,
  );
  const brandedImages = catalog.locator(brandedTiles.join(","));
  await expect(brandedImages).toHaveCount(brandedTiles.length);
  await expect
    .poll(() =>
      brandedImages.evaluateAll((images: HTMLImageElement[]) =>
        images.every(
          (image) =>
            image.naturalWidth > 0 &&
            (image.currentSrc.startsWith("data:") ||
              new URL(image.currentSrc).origin === location.origin),
        ),
      ),
    )
    .toBe(true);
  await expect(
    catalog.getByTestId("connection-tile-knowai").getByText("K", { exact: true }),
  ).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const githubFilter = theme === "dark" ? "invert(1)" : "none";
    await expect(github).toHaveCSS("filter", githubFilter);
    await expect(catalog.getByTestId("connection-tile-gmail").locator("img")).toHaveCSS(
      "filter",
      "none",
    );
    expect(
      await brandedImages.evaluateAll((images) =>
        images.every((image) => !getComputedStyle(image).filter.includes("grayscale")),
      ),
    ).toBe(true);
    for (const section of [0, 1, 2]) {
      await catalog.evaluate((element, index) => {
        element.scrollTop = index * (element.clientHeight - 72);
      }, section);
      await captureScreenshot(page, testInfo, `integration-brands-${theme}-${section + 1}`);
    }

    await openIntegrationAdd(page, "Browse MCP servers");
    const search = dialog.getByRole("button", { name: "Search integrations.sh" });
    await dialog.getByRole("textbox", { name: "Search apps", exact: true }).last().fill("github");
    await search.click();
    const result = dialog.getByText("github.com", { exact: true }).locator("..").locator("img");
    await expect(result).toHaveAttribute("src", githubSrc);
    await expect(result).toHaveCSS("filter", githubFilter);
    const unknown = dialog.getByText("Example", { exact: true }).locator("..");
    await expect(unknown.getByText("E", { exact: true })).toBeVisible();
    await result.scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, `integration-brands-${theme}-mcp`);
    await dialog.getByRole("tab", { name: /^All apps/ }).click();
  }
});

test("setup exposes all integration choices and saves only the selected provider", async ({
  page,
}, testInfo) => {
  const saved: unknown[] = [];
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: true,
          needsSetup: true,
          webUrl: "https://example.test/integrations/setup",
          providers: [
            { id: "composio", configured: false },
            { id: "pipedream", configured: false },
          ],
        },
      },
    }),
  );
  await page.route("**/rpc/integrationSetup/save", (route) => {
    saved.push(route.request().postDataJSON());
    return route.fulfill({ json: { json: { ok: true } } });
  });
  await page.route("**/rpc/mcp/servers/localT3Setup", (route) =>
    route.fulfill({ json: { json: null } }),
  );
  await signup(page, `integration-setup-${Date.now()}@rakazo.test`, "password12", "Setup Test");
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeVisible();
  for (const name of ["Direct MCP", "Composio", "Pipedream", "Executor"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(page.getByLabel("API key", { exact: true })).toBeHidden();
  await captureScreenshot(page, testInfo, "integration-setup-options");
  await page.getByRole("button", { name: "Pipedream", exact: true }).click();
  await expect(page.getByLabel("Client ID", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Project ID", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Client secret", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "integration-setup-pipedream");
  await page.getByRole("button", { name: "Composio", exact: true }).click();
  await page.getByLabel("API key", { exact: true }).fill("fake-composio-key");
  await captureScreenshot(page, testInfo, "integration-setup-composio");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect
    .poll(() => saved)
    .toEqual([{ json: { provider: "composio", apiKey: "fake-composio-key" } }]);
  await expect(page.getByRole("heading", { name: "Create your first bot" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Message Chief" })).toBeVisible({
    timeout: 20_000,
  });
});

test("direct MCP connects a catalog result without asking for a URL and explicitly shares tools with the space", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: true,
          needsSetup: true,
          webUrl: "https://example.test/integrations/setup",
          providers: [],
        },
      },
    }),
  );
  let serverId = "";
  await page.route("**/rpc/capabilities/catalogSearch", (route) =>
    route.fulfill({
      json: {
        json: {
          enabled: true,
          results: [
            {
              domain: "notion.example.test",
              name: "Notion",
              description: "",
              pageUrl: null,
              surfaces: [
                {
                  kind: "mcp",
                  slug: "notion",
                  source: "https://mcp.notion.example.test/mcp",
                  auth: null,
                },
              ],
            },
          ],
        },
      },
    }),
  );
  await page.route("**/rpc/mcp/oauth/begin", (route) => {
    serverId = route.request().postDataJSON().json.serverId;
    return route.fulfill({ json: { json: { status: "already_connected" } } });
  });
  await signup(page, `direct-mcp-setup-${Date.now()}@rakazo.test`, "password12", "Direct MCP");
  await page.getByRole("button", { name: "Advanced options", exact: true }).click();
  await page.getByRole("textbox", { name: "Search apps", exact: true }).fill("Notion");
  await page.getByRole("button", { name: "Search integrations.sh", exact: true }).click();
  await expect(page.getByText("Notion", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Server URL" })).toBeHidden();
  await page.getByRole("switch", { name: "Share all tools with this space" }).click();
  const shared = page.waitForResponse(
    (response) => response.url().includes("/rpc/mcp/servers/setTools") && response.ok(),
  );
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const sharedResponse = await shared;
  expect(sharedResponse.request().postDataJSON().json).toMatchObject({
    id: serverId,
    allowAllTools: true,
    allowedTools: [],
  });
  await expect(page.getByRole("button", { name: "Connected", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "integration-setup-direct-connected");
  let createCalls = 0;
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route("**/rpc/bots/create", async (route) => {
    createCalls += 1;
    await createGate;
    await route.continue();
  });

  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByText("Opening chat…")).toBeVisible();
  await expect.poll(() => createCalls).toBe(1);
  releaseCreate();
  await page.waitForURL(/\/app\//);
  await expect(page.getByRole("combobox", { name: "Message Chief" })).toBeVisible();
});

test("Executor reconnect saves a replacement token before authorization", async ({ page }) => {
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: true,
          needsSetup: true,
          webUrl: "https://example.test/integrations/setup",
          providers: [],
        },
      },
    }),
  );
  await page.route("**/rpc/mcp/servers/localT3Setup", (route) =>
    route.fulfill({ json: { json: null } }),
  );
  await signup(page, `executor-reconnect-${Date.now()}@rakazo.test`, "password12", "Executor Test");
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeVisible();
  const server = await page.evaluate(async () => {
    const response = await fetch("/rpc/mcp/servers/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-rakazo-space-id": localStorage.getItem("rakazo:space-id") ?? "",
      },
      body: JSON.stringify({
        json: {
          slug: "existing-executor",
          name: "Executor",
          transport: "streamable_http",
          // A public literal: loopback endpoints are owner-only and this user may not own the test deployment.
          endpoint: "https://203.0.113.10/mcp",
          secret: "fake-old-token",
          headers: { "X-Test": "fake-header" },
        },
      }),
    });
    if (!response.ok) throw new Error(`Server creation failed: ${response.status}`);
    return (await response.json()).json;
  });
  let saved = false;
  await page.route("**/rpc/mcp/servers/update", async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      json: { id: server.id, secret: "fake-new-token" },
    });
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const updated = (await response.json()).json;
    expect(updated.headerKeys).toEqual(["X-Test"]);
    expect(updated.revision).toBe(server.revision + 1);
    saved = true;
    await route.fulfill({ response });
  });
  await page.route("**/rpc/mcp/oauth/begin", (route) => {
    expect(saved).toBe(true);
    return route.fulfill({ json: { json: { status: "already_connected" } } });
  });
  await page.getByRole("button", { name: "Executor", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Server URL", exact: true })
    .fill("https://203.0.113.10/mcp");
  await page.getByLabel("Access token", { exact: true }).fill("fake-new-token");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect.poll(() => saved).toBe(true);
  await expect(page.getByRole("alert")).toBeHidden();
});

test("remote members skip server setup and keep direct MCP connections", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: false,
          needsSetup: false,
          providers: [],
          webUrl: "https://example.test/integrations/setup",
        },
      },
    }),
  );
  await signup(page, `remote-member-${Date.now()}@rakazo.test`, "password12", "Remote Member");
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "Create your first bot" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "remote-member-onboarding");
  await completeOnboarding(page);
  await page.goto("/integrations/setup?mode=mcp");
  await expect(page.getByRole("heading", { name: "Add MCP server" })).toBeVisible();
  for (const name of ["Composio", "Pipedream", "Executor"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeHidden();
  }
  await expect(page.getByRole("textbox", { name: "Search apps", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "remote-member-mcp");
  await page.goto("/integrations/setup");
  await page.waitForURL(/\/app/);
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeHidden();
});

test("configured server owners manage providers from settings", async ({ page }, testInfo) => {
  await page.route("**/rpc/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { json: { ...body.json, me: { ...body.json.me, isDeploymentOwner: true } } },
    });
  });
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure: true,
          needsSetup: false,
          providers: [{ id: "composio", configured: true }],
          webUrl: "https://example.test/integrations/setup",
        },
      },
    }),
  );
  await page.route("**/rpc/mcp/servers/localT3Setup", (route) =>
    route.fulfill({ json: { json: null } }),
  );
  await signup(page, `configured-owner-${Date.now()}@rakazo.test`, "password12", "Server Owner");
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeHidden();
  await completeOnboarding(page);
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  const link = settings.getByRole("link", { name: "Server integrations", exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/integrations/setup");
  await expect(link).not.toHaveAttribute("type", "button");
  await captureScreenshot(page, testInfo, "server-integrations-settings");
  await link.click();
  await expect(page.getByRole("heading", { name: "Server integrations" })).toBeVisible();
  await page.getByRole("button", { name: "Composio", exact: true }).click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "server-integrations-configured");
});
