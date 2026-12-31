import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test("returning to an active run opens a brief without sending a message", async ({
  page,
}, testInfo) => {
  await signup(page, `return-${Date.now()}@rakazo.test`, "password12", "Return");
  await completeOnboarding(page);
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("keep working until I stop you");
  await page.keyboard.press("Enter");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await page.getByTestId("catch-up-entry").click();
  const dialog = page.getByRole("dialog", { name: "While you were away" });
  await expect(dialog.getByRole("heading", { name: /In progress/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "return-brief");
  await dialog.getByRole("button", { name: "Mark as seen" }).click();
  await expect(dialog.getByText("Seen", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: /In progress/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(composer).toBeEmpty();
  await stop.click();
});
