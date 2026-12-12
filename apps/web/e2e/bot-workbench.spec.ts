import { expect, test } from "@playwright/test";
import type { Bot, ScratchpadItem } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("Bots shows the owner's desks, item focus and a recorded reassignment", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1376, height: 824 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `desks-${Date.now()}@example.test`, "password12", "Studio");
  await completeOnboarding(page);
  const first = await rpc<Bot>(page, "bots/update", { botId: activeBotId(page), name: "Milo" });
  const bots = [first];
  for (const name of ["Vera", "Noah", "Scout", "Quill", "Sage"]) {
    bots.push(
      await rpc<Bot>(page, "bots/create", {
        name,
        title: "",
        description: "",
        notifyOnFinish: false,
        computerMode: "team",
      }),
    );
  }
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
  await page.getByTestId("bot-workbench").click();
  await expect(page).toHaveURL(/\/app\/bots$/);
  const source = page.getByRole("region", { name: "Milo", exact: true });
  const target = page.getByRole("region", { name: "Quill", exact: true });
  await expect(source.getByText("Pin messages")).toBeVisible();
  await expect(target.getByText("Search suggestions")).toBeVisible();
  await captureScreenshot(page, testInfo, "bot-workbench-overview");
  await source.getByRole("button", { name: /Milo/ }).focus();
  await page.keyboard.press("Tab");
  await expect(source.getByRole("button", { name: "Pin messages" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary").getByText("Pin messages")).toBeVisible();
  await expect(target).toHaveCount(0);
  await page.getByRole("complementary").getByRole("button", { name: "Close panel" }).click();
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
  await expect(page.getByRole("slider")).toBeVisible();
  await page.getByRole("button", { name: "Back to live" }).click();
  await expect(target.getByText("Pin messages")).toBeVisible();
});
