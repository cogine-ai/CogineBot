import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, signup } from "./helpers";

test("shows bot holding summary in sidebar, chat header, and open work panel", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `holdings-${stamp}@rakazo.test`, "password12", "Holdings View");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  const sidebarRow = page.locator("aside").first().locator(`[data-roster-bot-id="${botId}"]`);
  await expect(sidebarRow).toBeVisible();
  await expect(page.getByTestId("bot-holding-summary")).toHaveCount(0);

  // Open bot settings -> Open work.
  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Open work" }).click();

  const scratchpad = settings.getByTestId("bot-scratchpad");
  await expect(scratchpad).toBeVisible();
  await expect(scratchpad.getByTestId("bot-holding-standing")).toBeVisible();

  // Add two holdings and mark one closed so active, standing, and collapsed closed rows render.
  const input = scratchpad.getByLabel("New open-work item");
  await input.fill("Follow up release notes");
  await scratchpad.getByRole("button", { name: "Add", exact: true }).click();
  await expect(scratchpad.getByText("Follow up release notes")).toBeVisible();

  await input.fill("Check staging health");
  await scratchpad.getByRole("button", { name: "Add", exact: true }).click();
  await expect(scratchpad.getByText("Check staging health")).toBeVisible();

  const checkboxes = scratchpad.getByRole("checkbox", { name: "Complete" });
  await checkboxes.first().click();

  // Header and sidebar reflect the single remaining open holding.
  await expect(page.getByTestId("bot-holding-summary")).toContainText("Holding 1");
  await expect(sidebarRow).toContainText("Holding 1");
  await expect(scratchpad.getByRole("button", { name: /Closed \(1\)/ })).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await captureScreenshot(page, testInfo, `holdings-owner-view-${theme}`);
  }
});
