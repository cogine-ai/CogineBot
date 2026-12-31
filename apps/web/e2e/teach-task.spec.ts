import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "./helpers";

test("teach a task records interaction and saves a draft", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `teach-${stamp}@rakazo.test`, "password12", "Teach");
  await completeOnboarding(page);

  await page.getByTitle("Agent computer").click();
  const sidePanel = page.getByTestId("side-panel");
  await expect(sidePanel).toHaveAttribute("data-panel", "computer");
  await expect(sidePanel.getByText("Teach a task")).toHaveCount(0);
  await expect(sidePanel.getByTestId("teach-start-button")).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Recover computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Reset computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Update computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Take control" })).toHaveCount(0);
  await expect(sidePanel.getByTestId("computer-more-button")).toHaveCount(0);
  await expect(sidePanel.getByTestId("computer-preview")).toBeVisible();
  await captureScreenshot(page, testInfo, "teach-sidepanel-simple");

  const preview = sidePanel.getByTestId("computer-preview");
  await preview.hover();
  const openButton = sidePanel.getByTestId("computer-preview-open");
  await expect(openButton).toBeVisible();
  await expect(openButton.getByText("Open", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "teach-sidepanel-open-hover");

  await openButton.click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "I’m done", exact: true })).toBeVisible();
  await expect(chrome.getByTestId("teach-start-button")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "teach-computer-chrome");
  await chrome.getByRole("button", { name: "Show desktop", exact: true }).click();
  const viewport = page.getByTestId("computer-viewport");
  await expect(viewport.getByRole("navigation", { name: "Applications" })).toBeVisible();
  const screen = viewport.getByRole("button", { name: "View screen", exact: true });
  await expect(screen).toBeVisible();
  await captureScreenshot(page, testInfo, "teach-computer-desktop");
  const dock = viewport.getByRole("navigation", { name: "Applications" });
  const handle = dock.getByRole("separator", { name: "Resize panel" });
  await expect(handle).toHaveAttribute("aria-valuenow", "52");
  const bounds = (await handle.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 32, { steps: 4 });
  await page.mouse.up();
  await expect(dock).toHaveCSS("height", "84px");
  await screen.click();
  await chrome.getByTestId("computer-more-button").click();
  await page.getByRole("menuitem", { name: "Full screen", exact: true }).click();
  await expect(viewport.getByRole("button", { name: "Show controls" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewport.getByRole("button", { name: "Show controls" })).toHaveCount(0);
  await chrome.getByRole("button", { name: "Close computer" }).click();
  await page.reload();
  await expect(page.getByTitle("Agent computer")).toBeVisible();
  if (!(await preview.isVisible())) await page.getByTitle("Agent computer").click();
  await preview.hover();
  await openButton.click();
  await expect(dock).toHaveCSS("height", "84px");
  await chrome.getByTestId("computer-more-button").click();
  const menu = page.getByTestId("computer-more-menu");
  await expect(menu.getByRole("menuitem", { name: "Full screen" })).toBeVisible();
  const teachStart = menu.getByTestId("teach-start-button");
  await expect(teachStart).toBeEnabled();
  await captureScreenshot(page, testInfo, "teach-computer-menu");
  await teachStart.click();
  await page.getByTestId("teach-goal-input").fill("Export weekly CRM list");
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByTestId("teach-recording-overlay")).toBeVisible();
  await expect(page.getByTestId("teach-capture-overlay")).toBeVisible();
  await expect(page.getByTestId("teach-protected-input")).toBeVisible();
  await expect(
    page.getByTestId("teach-capture-overlay").getByTestId("teach-protected-input"),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "teach-protected-input");
  await page.getByTestId("teach-capture-overlay").click({ position: { x: 200, y: 200 } });
  await page.keyboard.type("demo");
  await page.getByTestId("teach-stop-overlay").click();
  await expect(page.getByTestId("skill-draft-card")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("skill-draft-card").getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByTestId("skill-draft-card").getByRole("button", { name: "Saved" }),
  ).toBeVisible({ timeout: 10_000 });
});
