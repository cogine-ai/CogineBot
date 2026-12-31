import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, HoldingListItem, ScratchpadItem } from "@rakazo/contracts";
import { GAZE_BOT_COLORS, GAZE_SHAPE_KEYS } from "@rakazo/core";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

function avatarFeatures(container: Locator, botId: string) {
  return container
    .locator(`[data-avatar-identity="${botId}"] .rakazo-gaze-avatar`)
    .evaluate((svg) => ({
      shape: svg.getAttribute("data-shape"),
      eyes: svg.getAttribute("data-eyes"),
      color: svg.querySelector("path")?.getAttribute("fill"),
    }));
}

test("Bots keeps navigation clear of macOS window controls", async ({ page }, testInfo) => {
  await signup(page, `desks-mac-${Date.now()}@example.test`, "password12", "Studio");
  await completeOnboarding(page);
  await page.evaluate(() => {
    Object.defineProperty(window, "rakazoDesktop", { value: { platform: "darwin" } });
  });
  await page.getByTestId("bot-workbench").click();
  await page.setViewportSize({ width: 640, height: 720 });
  const back = page.getByRole("button", { name: "Back", exact: true });
  const logo = page.getByRole("heading", { name: "Bots", exact: true });
  await expect(back).toBeVisible();
  await expect(logo).toBeVisible();
  // Keep navigation left-aligned below the native controls (y=16 to about 30).
  const box = await back.boundingBox();
  const title = await logo.boundingBox();
  expect(box!.x).toBeLessThanOrEqual(16);
  expect(Math.min(box!.y, title!.y)).toBeGreaterThanOrEqual(36);
  expect(title!.x).toBeGreaterThan(box!.x + box!.width);
  const sun = page.locator('use[href="#wb-sol"]');
  await expect(sun).toBeVisible();
  const rays = await sun.boundingBox();
  expect(rays!.width).toBeCloseTo(rays!.height, 1);
  await captureScreenshot(page, testInfo, "bot-workbench-mac-header");
  await back.click();
  await expect(page).not.toHaveURL(/\/app\/bots$/);
});

test("Bots animates closing an item and honors reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await signup(page, `desks-motion-${Date.now()}@example.test`, "password12", "Studio");
  await completeOnboarding(page);
  await rpc(page, "scratchpad/create", { botId: activeBotId(page), title: "Plan a workshop" });
  await page.getByTestId("bot-workbench").click();
  const item = page.getByRole("button", { name: "Plan a workshop" });
  const detail = page.getByRole("complementary");
  await item.click();
  await expect(detail).toBeVisible();
  // Sample the first frame after the click rather than racing a short exit with a locator.
  const [exiting] = await Promise.all([
    detail.evaluate(
      (panel) =>
        new Promise<boolean>((resolve) => {
          panel.addEventListener(
            "click",
            () => {
              requestAnimationFrame(() => {
                resolve(
                  panel instanceof HTMLElement &&
                    panel.isConnected &&
                    panel.inert &&
                    panel.getAnimations().length > 0,
                );
              });
            },
            { once: true },
          );
        }),
    ),
    detail.getByRole("button", { name: "Close panel" }).click(),
  ]);
  expect(exiting).toBe(true);
  await expect(page.locator(".wb-world aside")).toHaveCount(0);
  await expect(item).not.toHaveAttribute("aria-current", "true");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await item.click();
  expect(await detail.evaluate((panel) => panel.getAnimations().length)).toBe(0);
  await page
    .locator(".wb-stage")
    .getByRole("button", { name: "Close panel" })
    .click({ position: { x: 5, y: 5 } });
  await expect(page.locator(".wb-world aside")).toHaveCount(0);
});

test("Bots shows the owner's desks, item focus and a recorded reassignment", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1376, height: 824 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `desks-${Date.now()}@example.test`, "password12", "Studio");
  await completeOnboarding(page);
  const first = await rpc<Bot>(page, "bots/update", { botId: activeBotId(page), name: "Milo" });
  const bots = [first];
  async function addBot(name: string, color?: string) {
    bots.push(
      await rpc<Bot>(page, "bots/create", {
        name,
        color,
        title: "",
        description: "",
        notifyOnFinish: false,
        computerMode: "team",
      }),
    );
  }
  await addBot("Vera");
  await addBot("Noah", `${GAZE_BOT_COLORS[1]}::shape_${GAZE_SHAPE_KEYS.indexOf("cat")}`);
  for (const name of ["Scout", "Quill", "Sage"]) await addBot(name);
  const titles = [
    "Pin messages",
    "Sketch navigation",
    "Check export layout",
    "Review translations",
    "Search suggestions",
    "Update guide",
  ];
  const items: ScratchpadItem[] = [];
  for (const [index, bot] of bots.entries()) {
    items.push(
      await rpc<ScratchpadItem>(page, "scratchpad/create", { botId: bot.id, title: titles[index] }),
    );
  }
  const sidebarAvatar = await avatarFeatures(page.getByTestId("bots-sidebar"), first.id);
  await page.getByTestId("bot-workbench").click();
  await expect(page).toHaveURL(/\/app\/bots$/);
  const source = page.getByRole("region", { name: "Milo", exact: true });
  const target = page.getByRole("region", { name: "Quill", exact: true });
  await expect(source.getByText("Pin messages")).toBeVisible();
  await expect(target.getByText("Search suggestions")).toBeVisible();
  await expect(source.locator(`[data-avatar-identity="${first.id}"]`)).toBeVisible();
  expect(await avatarFeatures(source, first.id)).toEqual(sidebarAvatar);
  await captureScreenshot(page, testInfo, "bot-workbench-overview");
  const name = source.getByRole("button", { name: "Milo", exact: true });
  const contacts = page.getByRole("dialog", { name: "Milo", exact: true });
  await name.hover();
  await expect(contacts.getByText("Asked by", { exact: true })).toBeVisible();
  await contacts.hover();
  await expect(source.getByText("Pin messages")).toBeVisible();
  await captureScreenshot(page, testInfo, "bot-workbench-contacts");
  await source.getByText("Pin messages").hover();
  await expect(contacts).toBeHidden();
  await name.focus();
  await page.keyboard.press("Tab");
  await expect(source.getByRole("button", { name: "Pin messages" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary").getByText("Pin messages")).toBeVisible();
  await expect(source.getByRole("button", { name: "Pin messages" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(target).toHaveCount(0);
  await page.getByRole("complementary").getByRole("button", { name: "Close panel" }).click();
  await expect(source.locator('[aria-current="true"]')).toHaveCount(0);
  await rpc(page, "holdings/reassign", {
    botId: first.id,
    itemId: items[0]!.id,
    toBotId: bots[4]!.id,
  });
  await expect(page.locator('[data-ride="handoff"]')).toBeVisible();
  await expect(target.getByText("Pin messages")).toBeVisible({ timeout: 2000 });
  await expect(source.getByText("Pin messages")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "bot-workbench-transfer");
  await page.reload();
  await target.getByText("Pin messages").click();
  await expect(page.getByText("Reassigned by owner")).toHaveCount(1);
  await captureScreenshot(page, testInfo, "bot-workbench-reassigned");
  await page.getByRole("button", { name: "Replay today" }).click();
  const timeline = page.getByRole("slider");
  await expect(timeline).toBeVisible();
  await page.getByRole("button", { name: "Pause" }).click();
  await timeline.fill("200");
  const transfer = page.locator('[data-ride="handoff"]');
  await expect(transfer).toBeVisible();
  const packet = await transfer.boundingBox();
  const desk = await source.boundingBox();
  expect(packet!.y).toBeGreaterThanOrEqual(desk!.y + desk!.height);
  for (const bot of [bots[1]!, bots[2]!]) {
    await rpc(page, "threads/send", { botId: bot.id, text: "ask me which city to use" });
  }
  const flag = page.getByRole("button", { name: "2 bots need you" });
  await expect(flag).toBeVisible();
  await flag.click();
  const questions = page.getByRole("dialog");
  await expect(questions.getByText("Which city should I use?")).toHaveCount(2);
  await captureScreenshot(page, testInfo, "bot-workbench-questions");
  await questions.getByRole("button", { name: /Vera/ }).click();
  await expect(page.getByRole("slider")).toHaveCount(0);
  const panel = page.getByRole("complementary");
  await expect(panel.getByText("Vera", { exact: true }).first()).toBeVisible();
  await expect(panel).toContainText("ask me which city to use");
  await expect(panel.getByRole("link", { name: "Open chat" })).toHaveAttribute(
    "href",
    /\/app\/[^?]+\?m=.+/,
  );
  await captureScreenshot(page, testInfo, "bot-workbench-context");
  await panel.getByRole("button", { name: "Edit first" }).click();
  await panel.getByRole("textbox", { name: "Answer" }).fill("Paris");
  await captureScreenshot(page, testInfo, "bot-workbench-answer");
  await panel.getByRole("button", { name: "Send answer" }).click();
  const remaining = page.getByRole("button", { name: "Needs you · Noah" });
  await expect(remaining).toBeVisible();
  await expect(panel.getByText("Noah", { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(remaining).toBeVisible();
  // A sky-blue avatar needs a visible edge even while waiting for an answer.
  const cat = page
    .getByRole("region", { name: "Noah", exact: true })
    .locator('[data-shape="cat"] > path');
  await expect(cat).toBeVisible();
  await expect(cat).not.toHaveCSS("stroke", "none");
  await captureScreenshot(page, testInfo, "bot-workbench-remaining");
  await remaining.click();
  await expect(panel.getByText("Noah", { exact: true }).first()).toBeVisible();
  await panel.getByRole("button", { name: "Send it" }).click();
  await expect(remaining).toHaveCount(0);
  await expect(page.getByText("All caught up", { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await rpc(page, "threads/send", {
    botId: bots[1]!.id,
    text: "ask about destination and travel dates",
  });
  const trip = page.getByRole("button", { name: "Needs you · Vera" });
  await trip.click();
  await expect(panel.getByText("Which days work for you?")).toBeVisible();
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Stop this run?" });
  await expect(confirm).toContainText("Which days work for you?");
  await captureScreenshot(page, testInfo, "bot-workbench-stop-question");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(trip).toBeVisible();
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await confirm.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(trip).toHaveCount(0);
  await expect(page.getByText("All caught up", { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  for (const name of ["Iris", "Otto", "Spark", "Juno"]) await addBot(name);
  await page.getByRole("button", { name: "10 Bots", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Juno" }).click();
  await expect(
    page.getByRole("region", { name: "Juno" }).getByRole("button", { name: /Juno/ }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Switch theme" }).click();
  await expect(page.getByRole("main")).toHaveAttribute("data-theme", "dark");
  await captureScreenshot(page, testInfo, "bot-workbench-night");
  await page.getByRole("button", { name: "Replay today" }).click();
  await page.getByRole("button", { name: "Back to live" }).click();
  await expect(target.getByText("Pin messages")).toBeVisible();
});

test("Bots shows a stopped session instead of a failed run", async ({ page }, testInfo) => {
  await signup(page, `desks-session-${Date.now()}@example.test`, "password12", "Studio");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Review the release notes";
  await rpc(page, "scratchpad/create", { botId, title });
  const rows = await rpc<HoldingListItem[]>(page, "holdings/list", { botId });
  const item = rows.find((row) => row.title === title);
  if (!item) throw new Error("Missing release task");
  item.t3Session = {
    id: "review",
    title: "Release review",
    status: "failed",
    stopped: true,
    startedAt: new Date().toISOString(),
    durationMs: 1000,
    session: null,
  };
  await page.route("**/rpc/holdings/list", (route) => route.fulfill({ json: { json: rows } }));
  await page.getByTestId("bot-workbench").click();
  await page.getByRole("button", { name: title }).click();
  await expect(page.getByRole("complementary")).toContainText("T3 · Release review · Stopped");
  await captureScreenshot(page, testInfo, "bot-workbench-stopped-session");
});
