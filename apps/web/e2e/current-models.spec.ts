import { expect, test } from "@playwright/test";
import { captureScreenshot, openModelOnboarding } from "./helpers";

test("current subscription models appear in the picker", async ({ page }, testInfo) => {
  const provider = await openModelOnboarding(page, "current-models");
  const models = page.getByRole("combobox", { name: "Model", exact: true });
  for (const [id, label, model, screenshot] of [
    ["anthropic", "Anthropic", "Claude Sonnet 5.5", "model-sonnet-55"],
    ["openai-codex", "ChatGPT", "GPT-6.1 Sol", "model-sol-61"],
  ] as const) {
    await provider.click();
    // Two sign-in options share the ChatGPT label.
    await page.getByRole("combobox", { name: "Search providers" }).fill(id);
    await page.getByRole("option", { name: label, exact: true }).click();
    await expect(provider).toHaveText(label);
    await models.click();
    await page.getByRole("option", { name: model, exact: true }).click();
    await expect(models.getByText(model, { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, screenshot);
  }
});
