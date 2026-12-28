import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  openModelOnboarding,
  openUserSettings,
  rpc,
  searchProviderCatalog,
  signup,
} from "./helpers";

// Return a missing-model result only after the user has changed the connection.
async function editDuringProbe(
  page: Page,
  endpoint: string,
  button: Locator,
  input: Locator,
  edited: string,
) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    endpoint,
    async (route) => {
      await held;
      await route.fulfill({ json: { json: { models: ["other-model"] } } });
    },
    { times: 1 },
  );

  const started = page.waitForRequest(endpoint);
  await button.click();
  const request = await started;
  try {
    await input.fill(edited);
  } finally {
    release();
  }
  const response = await request.response();
  expect(response?.ok()).toBe(true);
  await response!.finished();
  await expect(button).toBeEnabled();
  await expect(input).toHaveValue(edited);
}

test("onboarding preflight stays on the connection being tested", async ({ page }, testInfo) => {
  const provider = await openModelOnboarding(page, "preflight");
  const testKey = page.getByRole("button", { name: "Test API key", exact: true });
  const testSignIn = page.getByRole("button", { name: "Test sign-in", exact: true });
  await expect(testKey).toBeDisabled();
  await expect(testSignIn).toHaveCount(0);

  await provider.click();
  await page.getByRole("option", { name: "OpenAI", exact: true }).click();
  await expect(testKey).toBeDisabled();
  await expect(testSignIn).toHaveCount(0);

  await provider.click();
  await page.getByRole("option", { name: "Anthropic", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in with Claude Pro/Max" })).toBeVisible();
  await expect(testKey).toBeDisabled();
  await expect(testSignIn).toHaveCount(0);
  await captureScreenshot(page, testInfo, "onboarding-model-preflight");

  await provider.click();
  await page.getByRole("combobox", { name: "Search providers" }).fill("openai-codex");
  await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
  await expect(testSignIn).toBeVisible();
  await expect(testKey).toHaveCount(0);

  const endpoint = "**/rpc/models/probeOpenAiCompatible";
  await page.route(endpoint, (route) =>
    route.fulfill({ json: { json: { models: ["listed-model"] } } }),
  );
  await provider.click();
  await page.getByRole("option", { name: "OpenAI-compatible", exact: true }).click();
  await page.getByLabel("OpenAI-compatible server URL").fill("http://127.0.0.1:8090/v1");
  const modelId = page.getByLabel("Model id");
  await modelId.fill("missing-model");
  const find = page.getByRole("button", { name: "Find models", exact: true });
  await find.click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText('Model "missing-model" was not listed.');
  await expect(page.getByText(/Found \d+ model/)).toHaveCount(0);
  await captureScreenshot(page, testInfo, "onboarding-preflight-unavailable-model");

  await editDuringProbe(page, endpoint, find, modelId, "missing-model-edited");
  await expect(alert).toHaveCount(0);
  await expect(page.getByText(/Found \d+ model/)).toHaveCount(0);
});

test("settings preflight distinguishes a stored API key from sign-in", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `preflight-settings-${stamp}@rakazo.test`, "password12", `Settings ${stamp}`);
  await completeOnboarding(page);
  // Seed a stored key without asking a provider to run inference.
  await rpc(page, "models/connect", {
    provider: "anthropic",
    modelId: "claude-sonnet-5-5",
    apiKey: "fixture-anthropic-key",
  });
  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "openrouter");
  await settings.getByTestId("model-provider-openrouter").click();
  const testKey = settings.getByRole("button", { name: "Test API key", exact: true });
  await expect(testKey).toBeDisabled();
  await captureScreenshot(page, testInfo, "settings-model-preflight");

  const endpoint = "**/rpc/models/probeCatalog";
  await page.route(endpoint, (route) => {
    expect(route.request().postDataJSON().json).toEqual({
      provider: "openrouter",
      apiKey: "fixture-edited-key",
    });
    return route.fulfill({ json: { json: { models: ["not-the-selected-model"] } } });
  });
  const apiKey = settings.getByLabel("API key", { exact: true });
  await apiKey.fill("fixture-original-key");
  await editDuringProbe(page, endpoint, testKey, apiKey, "fixture-edited-key");
  const alert = settings.getByRole("alert");
  await expect(alert).toHaveCount(0);
  await expect(settings.getByText("Models list OK")).toHaveCount(0);
  await testKey.click();
  await expect(alert).toContainText("was not listed");
  await expect(settings.getByText("Models list OK")).toHaveCount(0);

  await searchProviderCatalog(settings, "anthropic");
  await settings.getByTestId("model-provider-anthropic").click();
  await expect(settings.getByRole("button", { name: "Sign in with Claude Pro/Max" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Check models", exact: true })).toBeEnabled();
  await settings.getByRole("button", { name: "Check connection", exact: true }).click();
  await expect(alert).toContainText("An API key is stored");
  await expect(settings.getByText("A subscription credential is stored securely.")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "settings-preflight-api-key");
});
