import { expect, test } from "@playwright/test";
import { captureScreenshot, requireModelSetup, signup } from "./helpers";

test("model picker searches the full catalog and supports keyboard selection", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Model picker ${stamp}`;
  await requireModelSetup(page);
  await signup(page, `model-picker-${stamp}@rakazo.test`, "password12", userName);
  await expect(page.getByRole("combobox", { name: "Provider", exact: true })).toContainText(
    "OpenRouter",
  );
  const trigger = page.getByRole("button", { name: "Model", exact: true });
  await trigger.click();
  const popup = page.getByRole("dialog", { name: "Model" });
  const modelSearch = popup.getByRole("textbox");
  const options = popup.locator("button[data-model-id]");
  await expect(modelSearch).toBeVisible();
  await captureScreenshot(page, testInfo, "model-picker-dropdown-groups");

  await modelSearch.fill("claude");
  const optionTexts = await options.allTextContents();
  expect(optionTexts.length).toBeGreaterThan(0);
  expect(optionTexts.every((text) => /claude/i.test(text))).toBe(true);
  await expect(page.getByText("No matching models")).toBeHidden();

  await captureScreenshot(page, testInfo, "model-picker-dropdown-filtered");

  await modelSearch.press("ArrowDown");
  await expect(options.first()).toBeFocused();
  await options.first().press("End");
  await expect(options.last()).toBeFocused();
  await options.last().press("Home");
  await expect(options.first()).toBeFocused();
  const label = await options.first().locator("[data-model-label]").innerText();
  await options.first().press("Enter");
  await expect(popup).toBeHidden();
  await expect(trigger).toHaveText(label);
  await trigger.click();
  await modelSearch.fill("no-model-matches-this");
  await expect(page.getByText("No matching models")).toBeVisible();
  await expect(options).toHaveCount(0);
});
