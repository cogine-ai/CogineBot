import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

for (const theme of ["light", "dark"] as const) {
  test(`sidebar account in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: theme });
    await signup(
      page,
      `sidebar-account-${theme}-${Date.now()}@example.test`,
      "password12",
      "Ana Lima",
    );
    await page.waitForURL(/\/(onboarding|app)/);
    const model = page.getByRole("heading", { name: "Connect a model", exact: true });
    await model
      .or(
        page.getByRole("heading", {
          name: /^(Server integrations|Connect T3 Code|T3 Code connected)$/,
        }),
      )
      .or(page.getByText("Chief", { exact: true }).first())
      .waitFor();
    if (await model.isVisible())
      await page.getByRole("button", { name: "Skip", exact: true }).click();
    await completeOnboarding(page);
    const trigger = page.getByTestId("user-menu-trigger");
    await expect(trigger).toHaveAccessibleName("Ana Lima");
    await expect(trigger).toHaveText("Ana Lima");
    await expect(trigger.locator("img, svg")).toHaveCount(0);
    const spaceTrigger = page.getByTestId("space-menu-trigger");
    await expect(spaceTrigger.locator("svg.lucide-chevrons-up-down")).toBeVisible();
    await expect(spaceTrigger.locator("svg.lucide-chevron-down")).toHaveCount(0);
    const files = page.getByTestId("sidebar-files-trigger");
    await expect(files).toHaveAccessibleName("Files");
    await expect(files).toHaveAttribute("title", "Files");
    await expect(files).toHaveText("");
    await expect(files.locator("svg.lucide-folder")).toBeVisible();
    expect(await files.boundingBox()).toMatchObject({ width: 32, height: 32 });
    await captureScreenshot(page, testInfo, `${theme}-expanded`);
    await trigger.click();
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Minimize bots", exact: true }).click();
    await expect(trigger).toHaveAccessibleName("Ana Lima");
    await expect(trigger).toHaveAttribute("title", "Ana Lima");
    await expect(trigger).toHaveText("");
    await expect(trigger.locator("svg.lucide-user-round")).toBeVisible();
    await expect(files).toHaveAccessibleName("Files");
    await expect(files.locator("svg.lucide-folder")).toBeVisible();
    expect(await files.boundingBox()).toMatchObject({ width: 32, height: 32 });
    expect((await trigger.boundingBox())!.y).toBeLessThan((await files.boundingBox())!.y);
    await captureScreenshot(page, testInfo, `${theme}-collapsed`);
    await trigger.click();
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      "**/api/auth/get-session*",
      async (route) => {
        await gate;
        await route.continue();
      },
      { times: 1 },
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByText("Opening your Space…")).toBeVisible();
    const footer = page.locator("aside > div").last();
    await expect(footer.locator(".rounded-full")).toHaveCount(0);
    await captureScreenshot(page, testInfo, `${theme}-loading`);
    release();
    await expect(trigger).toBeVisible();
  });
}
