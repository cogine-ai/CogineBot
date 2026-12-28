import { expect, test } from "@playwright/test";
import { captureScreenshot, requireModelSetup, signup } from "./helpers";

test("current subscription models appear in the picker", async ({ page }, testInfo) => {
  await requireModelSetup(page);
  await signup(page, `current-models-${Date.now()}@rakazo.test`, "password12", "Model Picker");
  const providerPicker = page.getByRole("combobox", { name: "Provider", exact: true });
  for (const [provider, model, screenshot] of [
    ["Anthropic", "Claude Sonnet 5.5", "model-sonnet-55"],
    ["ChatGPT", "GPT-6.1 Sol", "model-sol-61"],
  ] as const) {
    await providerPicker.click();
    await page.getByRole("combobox", { name: "Search providers" }).fill(provider);
    await page.getByRole("option", { name: provider, exact: true }).click();
    await page.getByRole("button", { name: "Model", exact: true }).click();
    const popup = page.getByRole("dialog", { name: "Model" });
    await popup.getByRole("textbox").fill(model);
    await expect(popup.getByText(model, { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, screenshot);
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
  }
});
