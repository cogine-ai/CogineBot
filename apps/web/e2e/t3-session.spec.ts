import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("posts a T3 session's native image directly into the Bot chat", async ({ page }, testInfo) => {
  const origin = process.env.E2E_T3_ATTACHMENT_ORIGIN;
  test.skip(!origin, "Requires the scripted T3 attachment fixture");
  await signup(page, `t3-attachment-${Date.now()}@rakazo.test`, "password12", "Demo");
  await completeOnboarding(page);
  await rpc(page, "bots/update", { botId: activeBotId(page), name: "Developer" });
  const server = await rpc<McpServer>(page, "mcp/servers/create", {
    slug: "t3-fixture",
    name: "T3 fixture",
    transport: "streamable_http",
    endpoint: `${origin}/mcp`,
  });
  await rpc(page, "mcp/servers/setTools", {
    id: server.id,
    revision: server.revision,
    allowAllTools: false,
    allowedTools: ["t3_thread_launch", "t3_thread_read"],
  });
  await page.reload();
  const composer = page.getByRole("combobox", { name: "Message Developer" });
  await composer.fill("Run the import report fixture.");
  await composer.press("Enter");
  const link = page.getByRole("link", { name: /View the T3 session/ });
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  await composer.fill(`Post the preview from ${href}`);
  await composer.press("Enter");
  const image = page.getByRole("img", { name: "preview.png" });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  await expect(
    page.getByTestId("message-user-bubble").filter({ hasText: "Post the preview from" }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "t3-session-attachment");
  await page.reload();
  await expect(page.getByRole("img", { name: "preview.png" })).toBeVisible();
});

for (const { colorScheme, idFormat, prompt, threadSegment } of [
  {
    colorScheme: "light",
    idFormat: "mcp UUID",
    prompt: "Run the import report fixture.",
    threadSegment: /^mcp%3A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  },
  {
    colorScheme: "dark",
    idFormat: "mcp launch hash",
    prompt: "Run the import report fixture with a launch ID.",
    threadSegment: /^mcp%3Alaunch%3A[0-9a-f]{64}$/,
  },
] as const) {
  test(`opens a Bot's T3 session with an encoded ${idFormat} in ${colorScheme} mode`, async ({
    page,
    browser,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme });
    await signup(page, `t3-session-${colorScheme}-${Date.now()}@rakazo.test`, "password12", "Demo");
    await completeOnboarding(page);
    await rpc(page, "bots/update", { botId: activeBotId(page), name: "Developer" });
    const server = await rpc<McpServer>(page, "mcp/servers/create", {
      slug: "t3-fixture",
      name: "T3 fixture",
      transport: "streamable_http",
      endpoint: "https://t3-session.example.test/mcp",
    });
    await rpc(page, "mcp/servers/setTools", {
      id: server.id,
      revision: server.revision,
      allowAllTools: false,
      allowedTools: ["t3_thread_launch", "t3_thread_read"],
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    const composer = page.getByRole("combobox", { name: "Message Developer" });
    await composer.fill(prompt);
    await composer.press("Enter");

    const link = page.getByRole("link", { name: /View the T3 session/ });
    await expect(link).toBeVisible();
    const href = (await link.getAttribute("href")) ?? "";
    expect(href).toMatch(/^https:\/\/app\.t3\.codes\/threads\/[0-9a-f-]+\//);
    const encodedThreadId = new URL(href).pathname.split("/").at(-1) ?? "";
    expect(encodedThreadId).toMatch(threadSegment);
    const pageUrl = page.url();
    const opening = page.waitForResponse("**/rpc/mcp/t3Session");
    let blockInitialRead = true;
    let interruptRefresh = true;
    let releaseInitial!: () => void;
    const initialRead = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    await page.route("**/rpc/mcp/t3Session", async (route) => {
      if (blockInitialRead) await initialRead;
      const { afterPosition, item } = route.request().postDataJSON().json;
      if (interruptRefresh && afterPosition === 0 && !item) {
        interruptRefresh = false;
        await route.abort("failed");
        return;
      }
      await route.continue();
    });
    await link.click();
    const panel = page.getByTestId("side-panel");
    await expect(panel.getByText("Loading…", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 300 });
    await panel.screenshot({ path: testInfo.outputPath(`t3-session-loading-${colorScheme}.png`) });
    await page.setViewportSize({ width: 1280, height: 800 });
    blockInitialRead = false;
    releaseInitial();
    const opened = await opening;
    expect(opened.ok()).toBe(true);
    expect(opened.request().postDataJSON()).toMatchObject({
      json: { threadId: decodeURIComponent(encodedThreadId), afterPosition: -1 },
    });
    const log = panel.getByRole("log");
    await expect(panel).toHaveAttribute("data-panel", "t3-session");
    await expect(panel.getByRole("heading", { name: "Check the import report" })).toBeVisible();
    await expect(panel.locator("header").getByText("Developer", { exact: true })).toBeVisible();
    await expect(panel.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
    await expect(panel.getByRole("button", { name: "Open in T3" })).toBeVisible();
    await expect(panel.getByPlaceholder("Steer or follow up directly in T3…")).toBeVisible();
    await expect(log.getByText("Compare the imported row count", { exact: false })).toBeVisible();
    const refreshError = panel
      .getByRole("alert")
      .filter({ hasText: "Could not refresh the T3 session." });
    await expect(refreshError).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 300 });
    await panel.screenshot({ path: testInfo.outputPath(`t3-session-retry-${colorScheme}.png`) });
    await page.setViewportSize({ width: 1280, height: 800 });
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(refreshError).toHaveCount(0);
    await expect(log.locator("strong", { hasText: "source export" })).toBeVisible();
    await expect(log.locator("code", { hasText: "import summary" })).toBeVisible();
    await expect(log.getByRole("link", { name: "import summary" })).toHaveCount(0);
    const commands = log.getByTestId("t3-command-group");
    await expect(commands).toHaveCount(1);
    await commands.locator(":scope > details > summary").click();
    const commandEntry = commands
      .locator("[data-t3-command]")
      .filter({ hasText: "wc -l source.csv" });
    const command = commandEntry.locator("summary");
    await expect(command).toBeVisible();
    await expect(log.getByText("240 source.csv", { exact: true })).toBeHidden();
    await command.click();
    await expect(command).not.toContainText("/bin/zsh");
    await expect(commands).toContainText("head -n 1 source.csv");
    await expect(commandEntry).toHaveCSS("border-top-width", "0px");
    const moreCommandOutput = commandEntry.getByRole("button", { name: "Load more" });
    await moreCommandOutput.click();
    await expect(commandEntry.getByText("240 source.csv", { exact: true })).toBeVisible();
    // T3 appends output beyond the initial chunk with the same visible prefix.
    await moreCommandOutput.click();
    await expect(commandEntry.getByText(/Checked the header/)).toBeVisible();
    const fileChange = log.getByTestId("t3-file-change");
    const diff = fileChange.locator("pre");
    await expect(fileChange.locator("figcaption")).toContainText("reports/import.txt");
    await expect(fileChange.locator("figcaption")).toContainText("+1 -1");
    await expect(diff).not.toContainText("+Status: Checked");
    await log
      .getByRole("listitem")
      .filter({ hasText: "reports/import.txt" })
      .getByRole("button", { name: "Load more" })
      .click();
    await expect(diff).toContainText("+Status: Checked");
    await expect(log.getByText("The first exception check used a missing input.")).toBeVisible();
    await expect(panel.getByRole("status")).toHaveText("In progress");
    await expect(log.getByText(/All 240 rows/)).toHaveCount(0);
    await expect(page).toHaveURL(pageUrl);
    await captureScreenshot(page, testInfo, `t3-session-running-${colorScheme}`);
    await page.setViewportSize({ width: 1280, height: 820 });
    await panel.screenshot({ path: testInfo.outputPath(`t3-session-expanded-${colorScheme}.png`) });
    await page.setViewportSize({ width: 1280, height: 800 });

    await expect(log.getByText(/The row counts match/)).toBeVisible();
    await expect(log.getByText(/All 240 rows/)).toBeVisible();
    await expect(panel.getByRole("status")).toHaveText("Completed");
    await expect(commandEntry.getByText("Failed", { exact: true })).toBeVisible();
    await expect(commandEntry).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(commands.locator(":scope > details > summary")).toHaveText(
      "Ran 2 commands · 1 failed",
    );
    await expect(log.getByText("[]", { exact: true })).toHaveCount(0);
    await moreCommandOutput.click();
    await expect(commandEntry.getByText(/Command finished with warnings/)).toBeVisible();
    await expect(log.locator(":scope > ol > li")).toHaveCount(7);
    await captureScreenshot(page, testInfo, `t3-session-completed-${colorScheme}`);
    const separator = page.getByRole("separator", { name: "Resize panel" });
    const grip = (await separator.boundingBox())!;
    await page.mouse.move(grip.x + 3, grip.y + 100);
    await page.mouse.down();
    await page.mouse.move(grip.x + 3 - 176, grip.y + 100, { steps: 8 });
    await page.mouse.up();
    await expect(panel).toHaveCSS("width", "560px");
    await captureScreenshot(page, testInfo, `t3-session-wide-${colorScheme}`);
    await expect(page.waitForRequest("**/rpc/mcp/t3Session", { timeout: 3_000 })).rejects.toThrow(
      /Timeout/,
    );
    const reopened = page.waitForRequest("**/rpc/mcp/t3Session");
    await link.click();
    expect((await reopened).postDataJSON()).toMatchObject({ json: { afterPosition: -1 } });
    await expect(log.locator(":scope > ol > li")).toHaveCount(7);
    await expect(panel.getByRole("status")).toHaveText("Completed");
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(panel).toHaveAttribute("data-panel", "closed");

    // A suspended computer needs an explicit action. Reopening the transcript must not boot it.
    await page.route(
      "**/rpc/mcp/t3Session",
      (route) =>
        route.fulfill({
          status: 409,
          json: {
            json: {
              defined: false,
              code: "CONFLICT",
              status: 409,
              message: "Computer is not running.",
              data: {
                reason: "t3_computer_offline",
                botId: activeBotId(page),
                botName: "Developer",
              },
            },
          },
        }),
      { times: 1 },
    );
    await link.click();
    await expect(panel.getByRole("status")).toContainText("Computer is not running.");
    await expect(panel.getByRole("button", { name: "Open", exact: true })).toBeVisible();
    await expect(panel.getByPlaceholder("Steer or follow up directly in T3…")).toHaveCount(0);
    await captureScreenshot(page, testInfo, `t3-session-computer-offline-${colorScheme}`);
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("Completed");
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(panel).toHaveAttribute("data-panel", "closed");

    const other = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      colorScheme,
    });
    try {
      const visitor = await other.newPage();
      await signup(visitor, `t3-visitor-${Date.now()}@rakazo.test`, "password12", "Visitor");
      await completeOnboarding(visitor);
      const message = visitor.getByRole("combobox", { name: /^Message/ });
      await message.fill(`Show this session ${href}`);
      await message.press("Enter");
      const response = visitor.waitForResponse((result) =>
        result.url().endsWith("/rpc/mcp/t3Session"),
      );
      await visitor.getByRole("link", { name: /^T3 session/ }).click();
      expect((await response).status()).toBe(404);
      const denied = visitor.getByTestId("side-panel");
      await expect(denied.getByText("You don’t have access to this T3 session.")).toBeVisible();
      await expect(denied.getByRole("log").getByRole("listitem")).toHaveCount(0);
      await visitor.setViewportSize({ width: 1280, height: 300 });
      await denied.screenshot({
        path: testInfo.outputPath(`t3-session-access-denied-${colorScheme}.png`),
      });
    } finally {
      await other.close();
    }
  });
}
