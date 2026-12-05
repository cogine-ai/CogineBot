import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("the sidebar search shortcut focuses search, filters, and switches bots", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `cmdk-bots-${stamp}@rakazo.test`, "password12", "CmdK Bots");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const chiefId = activeBotId(page);
  const researcher = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    title: "research lead",
    description: "Finds sources and writes briefs.",
    instructions: "",
    notifyOnFinish: true,
    computerMode: "team",
  });
  await page.reload();
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(
    page
      .locator("aside")
      .first()
      .getByRole("button", { name: /^Researcher/ }),
  ).toBeVisible();

  await page.keyboard.press("ControlOrMeta+K");
  const results = page.getByTestId("space-search-results");
  const search = page.getByTestId("bots-sidebar").getByPlaceholder("Search", { exact: true });
  await expect(search).toBeFocused();
  await search.fill("Research");
  await expect(results.getByRole("button", { name: "Researcher", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "sidebar-search-filtered");

  await search.press("ArrowDown");
  await expect(results.getByRole("button", { name: "Researcher", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(results).toBeHidden();
  await page.waitForURL(new RegExp(`/app/${researcher.id}$`));
  expect(activeBotId(page)).toBe(researcher.id);
  await expect(page.getByRole("combobox", { name: "Message Researcher" })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+K");
  await search.fill("Chief");
  await results.getByRole("button", { name: "Chief", exact: true }).click();
  await page.waitForURL(new RegExp(`/app/${chiefId}$`));
  expect(activeBotId(page)).toBe(chiefId);
});
