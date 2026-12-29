import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

const destination = "https://docs.example.test/guide?from=chat";

test("opening a bot reply link asks before leaving the app", async ({ page }, testInfo) => {
  await page
    .context()
    .route("https://docs.example.test/**", (route) =>
      route.fulfill({ body: "Docs", contentType: "text/plain" }),
    );
  const stamp = Date.now();
  await signup(page, `external-link-${stamp}@rakazo.test`, "password12", "External Link");
  await completeOnboarding(page);

  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toBeVisible();
  const bare = "https://docs.example.test/notes";
  await composer.fill(`Read the [guide](${destination})\n\n更新（${bare}）。**下周**继续。`);
  await composer.press("Enter");

  const reply = page.getByTestId("message-bot-bubble").last();
  const user = page.getByTestId("message-user-bubble").last();
  const link = reply.getByRole("link", { name: "guide" });
  await expect(link).toBeVisible({ timeout: 20_000 });
  for (const bubble of [user, reply]) {
    await expect(
      bubble.getByRole("link", { name: "docs.example.test/notes", exact: true }),
    ).toHaveAttribute("href", bare);
  }
  await expect(reply.locator("strong", { hasText: "下周" })).toBeVisible();
  await expect(reply).toContainText("）。下周继续。");
  await captureScreenshot(page, testInfo, "cjk-link-boundaries");

  const duplicateKeys: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("two children with the same key"))
      duplicateKeys.push(message.text());
  });
  const search = page.getByTestId("bots-sidebar").getByPlaceholder("Search", { exact: true });
  await search.fill("docs.example.test");
  const results = page.getByTestId("space-search-results");
  for (const url of [destination, bare]) {
    await expect(results.getByRole("button", { name: url, exact: true }).first()).toBeVisible();
  }
  await captureScreenshot(page, testInfo, "cjk-link-search");
  await search.press("Escape");
  await expect(results).toBeHidden();
  expect(duplicateKeys).toEqual([]);
  await link.click();

  const dialog = page.getByRole("alertdialog", { name: "Open external link?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(destination);
  await expect(dialog.locator("strong")).toHaveText("docs.example.test");
  await captureScreenshot(page, testInfo, "external-link-confirm");

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/app\//);

  const popupPromise = page.waitForEvent("popup");
  await link.click();
  await dialog.getByRole("button", { name: "Open" }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(destination);
});
