import { expect, test } from "@playwright/test";
import { captureScreenshot, openModelOnboarding } from "./helpers";

test("provider picker filters options and supports keyboard selection", async ({
  page,
}, testInfo) => {
  const provider = await openModelOnboarding(page, "model-picker");
  await provider.click();
  const search = page.getByRole("combobox", { name: "Search providers" });
  const list = page.getByRole("listbox", { name: "Provider options" });
  const options = list.getByRole("option");
  await expect(list.getByRole("option", { name: "Anthropic", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "provider-picker");

  await search.fill("openai");
  await expect(list.getByRole("option", { name: "OpenAI", exact: true })).toBeVisible();
  await expect(list.getByRole("option", { name: "OpenAI-compatible", exact: true })).toBeVisible();
  await expect(list.getByRole("option", { name: "Anthropic", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "provider-picker-filtered");

  const first = options.first();
  const second = options.nth(1);
  await expect(search).toHaveAttribute("aria-activedescendant", (await first.getAttribute("id"))!);
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id"))!);
  await search.press("ArrowUp");
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute("aria-activedescendant", (await first.getAttribute("id"))!);

  // Home and End navigate options only after focus leaves the text input.
  await search.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("End");
  await expect(options.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  const selectedLabel = (await first.innerText()).trim();
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(provider).toHaveText(selectedLabel);
  await expect(provider).toBeFocused();

  await provider.click();
  await search.fill("no-provider-matches-this");
  await expect(list.getByText("No matching providers")).toBeVisible();
  await expect(options).toHaveCount(0);
});
