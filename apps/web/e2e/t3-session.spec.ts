import { expect, test } from "@playwright/test";
import type { McpServer } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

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
    await link.click();
    const opened = await opening;
    expect(opened.ok()).toBe(true);
    expect(opened.request().postDataJSON()).toMatchObject({
      json: { threadId: decodeURIComponent(encodedThreadId), afterPosition: -1 },
    });
    const panel = page.getByTestId("side-panel");
    const log = panel.getByRole("log");
    await expect(panel).toHaveAttribute("data-panel", "t3-session");
    await expect(panel.getByRole("heading", { name: "Check the import report" })).toBeVisible();
    await expect(panel.locator("header").getByText("Developer", { exact: true })).toBeVisible();
    await expect(panel.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
    await expect(panel.getByRole("button", { name: "Open in T3" })).toBeVisible();
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await expect(log.getByText("Compare the imported row count", { exact: false })).toBeVisible();
    await expect(log.getByText("I found the source export", { exact: false })).toBeVisible();
    const command = log.locator("summary", { hasText: "wc -l source.csv" });
    const commandEntry = log
      .getByRole("listitem")
      .filter({ has: page.locator("summary", { hasText: "wc -l source.csv" }) });
    await expect(command).toBeVisible();
    await expect(log.getByText("240 source.csv", { exact: true })).toBeHidden();
    await command.click();
    const moreCommandOutput = commandEntry.getByRole("button", { name: "Load more" });
    await moreCommandOutput.click();
    await expect(commandEntry.getByText("240 source.csv", { exact: true })).toBeVisible();
    // T3 appends output beyond the initial chunk with the same visible prefix.
    await moreCommandOutput.click();
    await expect(commandEntry.getByText(/Checked the header/)).toBeVisible();
    const diff = log.locator("pre", { hasText: "reports/import.txt" });
    await expect(diff).toContainText("+1 -1");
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

    await expect(log.getByText(/The row counts match/)).toBeVisible();
    await expect(log.getByText(/All 240 rows/)).toBeVisible();
    await expect(panel.getByRole("status")).toHaveText("Completed");
    await expect(commandEntry.getByText("Failed", { exact: true })).toBeVisible();
    await moreCommandOutput.click();
    await expect(commandEntry.getByText(/Command finished with warnings/)).toBeVisible();
    await expect(log.getByRole("listitem")).toHaveCount(7);
    await captureScreenshot(page, testInfo, `t3-session-completed-${colorScheme}`);
    await expect(page.waitForRequest("**/rpc/mcp/t3Session", { timeout: 3_000 })).rejects.toThrow(
      /Timeout/,
    );
    const reopened = page.waitForRequest("**/rpc/mcp/t3Session");
    await link.click();
    expect((await reopened).postDataJSON()).toMatchObject({ json: { afterPosition: -1 } });
    await expect(log.getByRole("listitem")).toHaveCount(7);
    await expect(panel.getByRole("status")).toHaveText("Completed");
    await panel.getByRole("button", { name: "Close panel" }).click();
    await expect(panel).toHaveAttribute("data-panel", "closed");

    if (colorScheme === "light") {
      const other = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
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
        await captureScreenshot(visitor, testInfo, "t3-session-access-denied");
      } finally {
        await other.close();
      }
    }
  });
}
