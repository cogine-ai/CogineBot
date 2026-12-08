import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

async function captureSidebarRoster(page: Page, testInfo: TestInfo, name: string) {
  const aside = page.locator("aside").first();
  await expect(aside).toBeVisible();
  const box = await aside.boundingBox();
  if (box) {
    const screenshotPath = testInfo.outputPath(`${name}.png`);
    await page.screenshot({
      animations: "disabled",
      caret: "hide",
      path: screenshotPath,
      clip: {
        x: Math.max(0, box.x),
        y: Math.max(0, box.y),
        width: Math.min(box.width + 24, 360),
        height: Math.min(Math.max(box.height * 0.55, 320), 480),
      },
    });
    await testInfo.attach(name, { contentType: "image/png", path: screenshotPath });
    return;
  }
  await captureScreenshot(page, testInfo, name);
}

test("sidebar keeps the latest message while its avatar shows activity", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `work-status-${stamp}@rakazo.test`, "password12", "Work Status");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  const sidebar = page.locator("aside").first();
  const row = sidebar.locator(`[data-roster-bot-id="${botId}"]`);
  await expect(row).toBeVisible();

  try {
    const composer = page.locator('textarea[name="chat-message"]');
    await composer.fill("keep working until I stop you");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(row.getByText("Working…", { exact: true })).toHaveCount(0);
    await expect(row).toContainText("keep working until I stop you");
    await expect(row.locator(".rakazo-bot-avatar")).toHaveAttribute("data-working", "true");
    await captureSidebarRoster(page, testInfo, "sidebar-work-status-working");
  } finally {
    await rpc(page, "threads/stop", { botId }).catch(() => undefined);
  }
});

test("sidebar localizes the owner attention summary", async ({ page }, testInfo) => {
  await signup(page, `owner-attention-${Date.now()}@rakazo.test`, "password12", "Owner Attention");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  const title = "Review draft";
  await page.route("**/rpc/bots/holdingSummary", (route) =>
    route.fulfill({
      json: {
        json: [
          {
            botId,
            openCount: 1,
            parkedCount: 0,
            nextWakeAt: null,
            standingNextWakeAt: null,
            attentionTitle: null,
            ownerAttentionTitle: title,
            waitKinds: ["owner"],
          },
        ],
      },
    }),
  );
  const row = page.locator(`[data-roster-bot-id="${botId}"]`);
  for (const [locale, label] of [
    ["en", `Needs you: ${title}`],
    ["zh-CN", `需要你：${title}`],
  ] as const) {
    await page.evaluate((value) => localStorage.setItem("rakazo.uiLocale", value), locale);
    await page.reload();
    await expect(row.getByText(label, { exact: true })).toBeVisible();
    await captureSidebarRoster(page, testInfo, `sidebar-owner-attention-${locale}`);
  }
});
