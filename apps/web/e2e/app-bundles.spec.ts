import { expect, test } from "@playwright/test";
import type {
  AgentSkillCatalogEntry,
  LarkMessagingConfigSummary,
  McpServer,
} from "@rakazo/contracts";
import { captureScreenshot, completeOnboarding, openIntegrations, signup } from "./helpers";

test("opens unified app bundle detail view with real messaging, MCP tool access, and skills", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signup(page, `app-bundles-${Date.now()}@rakazo.test`, "password12", "App Bundles Test");
  await completeOnboarding(page);

  const larkSummary: LarkMessagingConfigSummary = {
    configured: true,
    canManage: true,
    source: "db",
    domain: "feishu",
    mode: "websocket",
    appId: "cli_e2e_lark_001",
    botName: "CogineBot Feishu",
    hasVerificationToken: false,
    hasEncryptKey: false,
    webhookUrl: null,
  };
  const feishuMcp: McpServer = {
    id: "srv-feishu-e2e",
    spaceId: "sp-e2e",
    slug: "feishu-mcp",
    name: "Feishu MCP",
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
    allowAllTools: true,
    allowedTools: [],
    verbatimResults: false,
    allowServerGuidance: false,
    guidanceChanged: false,
    botScope: "all",
    botIds: [],
    revision: 1,
    health: { status: "ok", message: null, code: null, toolCount: 19, checkedAt: null },
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
  };
  const deepwikiMcp: McpServer = {
    ...feishuMcp,
    id: "srv-deepwiki-e2e",
    slug: "deepwiki",
    name: "DeepWiki Docs",
    endpoint: "https://mcp.deepwiki.com/mcp",
    health: { status: "ok", message: null, code: null, toolCount: 3, checkedAt: null },
  };
  const feishuSkill: AgentSkillCatalogEntry = {
    id: "sk-feishu-e2e",
    name: "Feishu Bitable Helper",
    description: "Manage Feishu bitable tables and records",
    source: "plugin",
    readOnly: true,
  };

  await page.route("**/rpc/messaging/lark/get", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: larkSummary }),
    }),
  );
  await page.route("**/rpc/mcp/servers/list", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: [feishuMcp, deepwikiMcp] }),
    }),
  );
  await page.route("**/rpc/agentSkills/list", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: [feishuSkill] }),
    }),
  );

  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await openIntegrations(page);
  const dialog = page.getByTestId("user-settings");
  const section = dialog.getByTestId("app-bundles-section");
  await expect(section).toBeVisible();
  await expect(section.getByTestId("app-bundle-card-feishu")).toBeVisible();
  await expect(section.getByTestId("app-bundle-card-deepwiki")).toBeVisible();
  await expect(section.getByTestId("app-bundle-card-notion")).toBeVisible();

  // Connected tab should include both Feishu and DeepWiki (never conflating DeepWiki with GitHub).
  await dialog.getByRole("tab", { name: /^Connected · 2$/ }).click();
  await expect(section.getByTestId("app-bundle-card-feishu")).toBeVisible();
  await expect(section.getByTestId("app-bundle-card-deepwiki")).toBeVisible();
  await expect(section.getByTestId("app-bundle-card-notion")).toHaveCount(0);

  // Open Feishu unified detail page and verify all 3 real child facets render cleanly.
  await section.getByTestId("app-bundle-card-feishu").click();
  const feishuDetail = dialog.getByTestId("app-bundle-feishu");
  await expect(feishuDetail).toBeVisible();
  await expect(feishuDetail.getByTestId("bundle-section-messaging")).toBeVisible();
  await expect(feishuDetail.getByTestId("lark-messaging-settings")).toContainText(
    "cli_e2e_lark_001",
  );
  await expect(feishuDetail.getByTestId("bundle-section-mcp")).toContainText("Feishu MCP");
  await feishuDetail.getByRole("button", { name: "Tool access", exact: true }).click();
  await expect(feishuDetail.getByText("Available to Bots", { exact: true })).toBeVisible();
  await expect(feishuDetail.getByTestId("bundle-section-skills")).toContainText(
    "Feishu Bitable Helper",
  );
  await captureScreenshot(page, testInfo, "app-bundle-feishu-detail");

  // Return to All apps and open Notion detail (no messaging facet, pre-filled MCP URL).
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await dialog.getByRole("tab", { name: /^All apps · / }).click();
  await section.getByTestId("app-bundle-card-notion").click();
  const notionDetail = dialog.getByTestId("app-bundle-notion");
  await expect(notionDetail).toBeVisible();
  await expect(notionDetail.getByTestId("bundle-section-messaging")).toHaveCount(0);
  await expect(notionDetail.getByLabel("MCP server URL")).toHaveValue("https://mcp.notion.com/mcp");
  await captureScreenshot(page, testInfo, "app-bundle-notion-detail");

  expect(consoleErrors).toEqual([]);
});
