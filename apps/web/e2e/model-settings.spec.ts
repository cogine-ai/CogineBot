import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  ApprovalModelDefaults,
  ApprovalModelSettings,
  Me,
  ModelCatalogEntry,
  ModelCredential,
  ModelDefaults,
  ThinkingDefaults,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { LOCAL_MODEL_ID, LOCAL_MODEL_REPLY, startLocalModelFixture } from "./fixtures/local-model";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  searchProviderCatalog,
  signup,
} from "./helpers";

test.describe.configure({ mode: "parallel" });

function providerModel(target: Page | Locator, modelId: string) {
  return target.locator(`button[data-model-id=${JSON.stringify(modelId)}]`);
}

async function chooseProviderModel(target: Page | Locator, modelId: string) {
  const search = target.getByRole("textbox", { name: /^Search \d+ models$/ });
  if (await search.isVisible()) await search.fill(modelId);
  await providerModel(target, modelId).click();
}

async function openChoices(trigger: Locator) {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-controls", /.+/);
  const popup = trigger
    .page()
    .locator(`[role="dialog"][id=${JSON.stringify(await trigger.getAttribute("aria-controls"))}]`);
  await expect(popup).toBeVisible();
  const expand = popup.getByRole("button", { name: "Show more", exact: true });
  if (await expand.isVisible()) await expand.click();
  return popup;
}
async function selectModel(trigger: Locator, value: string) {
  const popup = await openChoices(trigger);
  await popup.locator(`button[aria-pressed][value=${JSON.stringify(value)}]`).click();
  await expect(popup).toBeHidden();
}

async function openTestModels(picker: Locator) {
  await picker.click();
  const popup = picker.page().getByRole("dialog", { name: "Model to test", exact: true });
  await expect(popup).toBeVisible();
  return popup;
}

async function chooseTestModel(picker: Locator, modelId: string) {
  const popup = await openTestModels(picker);
  await chooseProviderModel(popup, modelId);
  await expect(popup).toBeHidden();
}

async function showReplacementKey(target: Page | Locator) {
  const input = target.getByLabel("Replace API key", { exact: true });
  if (!(await input.isVisible()))
    await target.getByRole("button", { name: "Replace", exact: true }).click();
  return input;
}

async function stubSpaceDefault(
  page: Page,
  selected: () => { provider: string; modelId: string } | null,
) {
  await page.route("**/rpc/models/defaults", (route) => {
    const choice = selected();
    const snapshot: ModelDefaults = {
      account: { revision: 0, value: null },
      space: { value: Boolean(choice), revision: choice ? 1 : 0 },
      effective: { choice, source: choice ? "space" : "system", unavailable: null },
      choices: choice ? [choice] : [],
      followingSpaces: [],
    };
    return route.fulfill({ json: { json: snapshot } });
  });
}

async function stubCodexModelSignIn(page: Page, needsModel = false) {
  const saved = {
    id: "fixture-codex-model-connection",
    provider: "openai-codex",
    label: "ChatGPT Plus/Pro",
    modelId: "gpt-6.2-sol",
    authKind: "oauth",
    hasKey: false,
    isDefault: true,
    connectionRevision: 1,
  };
  let connected = false;
  let ready = !needsModel;
  await stubSpaceDefault(page, () =>
    connected ? { provider: saved.provider, modelId: saved.modelId } : null,
  );
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Me };
    await route.fulfill({
      response,
      json: {
        json: {
          ...body.json,
          ...(needsModel ? { needsModel: !connected } : {}),
          ...(connected
            ? {
                defaultProvider: saved.provider,
                defaultModel: saved.modelId,
                defaultModelCredentialId: saved.id,
              }
            : {}),
        },
      },
    });
  });
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
    const preset = json.find(
      (entry) => entry.provider === saved.provider && entry.id === "gpt-6.1-sol",
    )!;
    const catalog = needsModel
      ? json.filter(
          (entry) =>
            entry.provider !== "chatgpt-plan" &&
            (entry.provider !== saved.provider || entry.id === preset.id),
        )
      : json;
    await route.fulfill({
      response,
      json: {
        json: connected
          ? [
              ...catalog,
              { ...preset, id: saved.modelId, label: "GPT-6.2 Sol", inferenceProbe: true },
            ]
          : catalog,
      },
    });
  });
  await page.route("**/rpc/models/credentials", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCredential[] };
    await route.fulfill({ response, json: { json: connected ? [...json, saved] : json } });
  });
  await page.route("**/rpc/models/beginOAuth", (route) =>
    route.fulfill({
      json: {
        json: {
          provider: saved.provider,
          loginId: "fixture-codex-login",
          mode: "device-code",
          verificationUri: "https://auth.example.test",
          userCode: "CODE",
          expiresInSeconds: 600,
        },
      },
    }),
  );
  await page.route("**/rpc/models/completeOAuth", (route) =>
    route.fulfill({ json: { json: { status: ready ? "ready" : "pending" } } }),
  );
  await page.route("**/rpc/models/finishOAuth", (route) => {
    connected = true;
    return route.fulfill({ json: { json: saved } });
  });
  await page.addInitScript(() => {
    window.open = () => null;
  });
  return () => {
    ready = true;
  };
}

test("settings connects Codex using the model selected for the authenticated account", async ({
  page,
}, testInfo) => {
  await stubCodexModelSignIn(page);
  await signup(
    page,
    `codex-model-settings-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "openai-codex");
  await settings.getByTestId("model-provider-openai-codex").click();
  await expect(settings.getByRole("button", { name: "Check connection", exact: true })).toHaveCount(
    0,
  );
  await expect(settings.getByRole("button", { name: "Test model", exact: true })).toHaveCount(0);
  const started = page.waitForRequest("**/rpc/models/beginOAuth");
  await settings.getByRole("button", { name: /Sign in with ChatGPT Plus\/Pro/ }).click();
  const input = (await started).postDataJSON().json;
  expect(input.provider).toBe("openai-codex");
  expect(input).not.toHaveProperty("modelId");
  await expect(settings.getByText("Connected. Pick a model to set as default.")).toBeVisible();
  await expect(providerModel(settings, "gpt-6.2-sol")).toHaveAttribute("aria-pressed", "true");
  await captureScreenshot(page, testInfo, "a1-codex-gpt-6.2-connected-model");

  const attempts: unknown[] = [];
  const outcomes = ["unavailable", "model", "auth", "subscription_limit", "accepted"];
  await page.route("**/rpc/models/probeInference", (route) => {
    attempts.push(route.request().postDataJSON().json);
    return route.fulfill({ json: { json: { status: outcomes.shift() } } });
  });
  await settings.getByRole("button", { name: "Check connection", exact: true }).click();
  await expect(settings.getByText("A subscription credential is stored securely.")).toBeVisible();
  expect(attempts).toHaveLength(0);
  await expect(
    settings.getByText("Testing may count toward your subscription usage."),
  ).toBeVisible();
  for (const message of [
    "Could not verify this model.",
    "This account cannot use the selected model.",
    "Sign in again to test this model.",
    "Your subscription usage limit was reached.",
    "The model replied.",
  ]) {
    await settings.getByRole("button", { name: "Test model", exact: true }).click();
    await expect(settings.getByText(message, { exact: true })).toBeVisible();
  }
  expect(attempts).toEqual(
    Array.from({ length: 5 }, () => ({
      provider: "openai-codex",
      modelId: "gpt-6.2-sol",
      credentialId: "fixture-codex-model-connection",
      expectedRevision: 1,
    })),
  );
  await captureScreenshot(page, testInfo, "a1-codex-oauth-model-check");
});

test("onboarding keeps the model returned by Codex sign-in when a pre-sign-in effort changes", async ({
  page,
}) => {
  const finishSignIn = await stubCodexModelSignIn(page, true);
  await signup(
    page,
    `codex-model-onboarding-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  const provider = page.getByRole("combobox", { name: "Provider" });
  await provider.click();
  await page.getByRole("option", { name: "ChatGPT", exact: true }).click();
  const picker = page.getByRole("button", { name: "Model", exact: true });
  await expect(picker).toContainText("GPT-6.1 Sol");
  const thinking = page.getByRole("combobox", { name: "Thinking", exact: true });
  await thinking.click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  const writes: unknown[] = [];
  await page.route("**/rpc/models/setDefault", (route) => {
    writes.push(route.request().postDataJSON().json);
    return route.fulfill({ json: { json: { ok: true } } });
  });
  const started = page.waitForRequest("**/rpc/models/beginOAuth");
  await page.getByRole("button", { name: /Sign in with ChatGPT/ }).click();
  expect((await started).postDataJSON().json).toMatchObject({
    provider: "openai-codex",
    modelId: "gpt-6.1-sol",
    thinkingLevel: "low",
  });
  await expect(thinking).toBeDisabled();
  finishSignIn();
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeHidden();
  expect(writes).toEqual([]);
});

test("settings show image limits for the selected subscription connection", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `subscription-images-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await completeOnboarding(page);
  const provider = "openai-codex";
  const modelId = "gpt-6.1-sol";
  const credentials = {
    provider,
    modelId,
    authKind: "oauth",
    hasKey: false,
    isDefault: false,
    connectionRevision: 3,
  };
  let selectedImages = false;
  await page.route("**/rpc/models/credentials", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCredential[] };
    await route.fulfill({
      response,
      json: {
        json: [
          ...json,
          {
            ...credentials,
            id: "fixture-selected-subscription",
            label: "Selected subscription",
            connectionCatalogImages: { [modelId]: selectedImages },
          },
          {
            ...credentials,
            id: "fixture-other-subscription",
            label: "Other subscription",
            connectionCatalogImages: { [modelId]: !selectedImages },
          },
        ],
      },
    });
  });
  const showSettings = async () => {
    const settings = await openUserSettings(page, "models");
    await settings.getByTestId("model-provider-openai-codex").click();
    await expect(settings.getByText("Subscription · Signed in", { exact: true })).toBeVisible();
    return settings.getByTestId("model-settings-panel");
  };

  const textOnly = await showSettings();
  await expect(textOnly.getByLabel("Context limit")).toBeVisible();
  await expect(textOnly.getByLabel("Maximum images per request")).toBeHidden();

  selectedImages = true;
  await page.reload();
  const withImages = await showSettings();
  await expect(withImages.getByLabel("Maximum images per request")).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-selected-subscription-image-limit");
});

test("settings checks and saves a subscription directory model and retains it if the account stops listing it", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `subscription-directory-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await completeOnboarding(page);
  const discovered = "gpt-fixture-subscription-model";
  const provider = "openai-codex";
  const model = {
    provider,
    id: discovered,
    label: discovered,
    billing: "",
    auth: "oauth",
    subscription: true,
    signIn: "device-code",
    oauthLabel: "ChatGPT Plus/Pro",
    reasoning: true,
    thinkingLevels: ["low", "medium"],
  };
  const saved = {
    id: "fixture-subscription-connection",
    provider,
    label: "ChatGPT Plus/Pro",
    modelId: "gpt-6.1-sol",
    authKind: "oauth",
    hasKey: false,
    isDefault: false,
    connectionRevision: 3,
  };
  let listed = true;
  await stubSpaceDefault(page, () => ({ provider, modelId: saved.modelId }));
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: Me };
    await route.fulfill({
      response,
      json: {
        json: {
          ...json,
          defaultProvider: provider,
          defaultModel: saved.modelId,
          defaultModelCredentialId: saved.id,
        },
      },
    });
  });
  await page.route("**/rpc/models/credentials", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCredential[] };
    await route.fulfill({
      response,
      json: {
        json: [
          ...json,
          {
            ...saved,
            connectionCatalogModels: [listed ? { ...model, inferenceProbe: true } : model],
            ...(listed
              ? {}
              : { savedModelDirectory: { confirmationRequired: true, notListed: true } }),
          },
        ],
      },
    });
  });
  const tested: unknown[] = [];
  await page.route("**/rpc/models/probeInference", (route) => {
    tested.push(route.request().postDataJSON().json);
    return route.fulfill({ json: { json: { status: "accepted" } } });
  });
  await page.route("**/rpc/models/setDefault", (route) => {
    const input = route.request().postDataJSON().json;
    expect(input).toMatchObject({
      provider,
      modelId: discovered,
      modelCredentialId: saved.id,
      expectedRevision: 3,
    });
    saved.modelId = input.modelId;
    return route.fulfill({ json: { json: { ok: true } } });
  });
  const openConnection = async () => {
    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, "openai-codex");
    await settings.getByTestId("model-provider-openai-codex").click();
    return settings;
  };
  const settings = await openConnection();
  const picker = settings.getByRole("button", { name: "Model to test", exact: true });
  await chooseTestModel(picker, discovered);
  await expect(picker).toHaveAttribute("value", discovered);
  await expect(
    settings.getByText("Testing may count toward your subscription usage."),
  ).toBeVisible();
  expect(tested).toHaveLength(0);
  await settings.getByRole("button", { name: "Test model", exact: true }).click();
  await expect(settings.getByText("The model replied.", { exact: true })).toBeVisible();
  expect(tested).toEqual([
    { provider, modelId: discovered, credentialId: saved.id, expectedRevision: 3 },
  ]);
  await captureScreenshot(page, testInfo, "a1-subscription-directory-model-check");
  await chooseProviderModel(settings, discovered);
  await expect.poll(() => saved.modelId).toBe(discovered);
  await expect(providerModel(settings, discovered)).toHaveAttribute("aria-pressed", "true");
  await expect(providerModel(settings, discovered)).toBeEnabled();
  listed = false;
  await page.reload();
  const reloaded = await openConnection();
  await expect(
    reloaded.getByRole("button", { name: "Model to test", exact: true }),
  ).toHaveAttribute("value", discovered);
  await expect(
    reloaded.getByText(
      "This model is missing from the provider’s list. You can choose another model.",
    ),
  ).toBeVisible();
  await expect(providerModel(reloaded, discovered)).toHaveAttribute("aria-pressed", "true");
  await expect(reloaded.getByRole("button", { name: "Test model", exact: true })).toHaveCount(0);
  expect(tested).toHaveLength(1);
});

test("ChatGPT plan model settings choose a saved account or add a separate registration", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `chatgpt-model-${stamp}@rakazo.test`, "password12", "ChatGPT model user");
  await completeOnboarding(page);
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      json: Array<Record<string, unknown> & { provider: string }>;
    };
    body.json = body.json.filter((entry) => entry.provider !== "chatgpt-plan");
    body.json.push({
      provider: "chatgpt-plan",
      providerName: "ChatGPT",
      id: "chatgpt-plan",
      label: "ChatGPT",
      auth: "oauth",
      oauthLabel: "Continue with ChatGPT",
      billing: "ChatGPT plan",
      signIn: "auth-url",
      placeholder: true,
    });
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  let accountsUnavailable = false;
  await page.route("**/rpc/models/chatgptProfiles", async (route) => {
    if (accountsUnavailable) {
      await route.fulfill({
        status: 503,
        json: {
          json: {
            code: "SERVICE_UNAVAILABLE",
            status: 503,
            message: "Could not load ChatGPT accounts",
          },
        },
      });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: [
          { id: "profile-personal", label: "Personal", status: "signed-out" },
          { id: "profile-work", label: "Work", status: "registered" },
        ],
      }),
    });
  });
  const attempts: Array<{
    registrationId?: string;
    newRegistration?: boolean;
    callbackTransport?: string;
    modelId?: string;
  }> = [];
  await page.route("**/rpc/models/beginOAuth", async (route) => {
    attempts.push(route.request().postDataJSON().json);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          provider: "chatgpt-plan",
          loginId: `login-${attempts.length}`,
          mode: "auth-url",
          callbackTransport: "loopback",
          verificationUri: "https://auth.openai.com/api/accounts/authorize?state=fixture-state",
          expiresInSeconds: 600,
        },
      }),
    });
  });
  await page.route("**/rpc/models/completeOAuth", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { status: "pending" } }),
    });
  });
  const cancellations: string[] = [];
  await page.route("**/rpc/models/cancelOAuth", async (route) => {
    cancellations.push(route.request().postDataJSON().json.loginId);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { ok: true } }),
    });
  });
  await page.evaluate(() => {
    window.open = () => null;
  });
  await openUserSettings(page, "models");
  await searchProviderCatalog(page, "chatgpt-plan");
  await page.getByTestId("model-provider-chatgpt-plan").click();
  await page
    .getByRole("combobox", { name: "ChatGPT account", exact: true })
    .selectOption("profile-work");
  const usage = page.getByRole("link", { name: "Manage usage", exact: true });
  await expect(usage).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
  await captureScreenshot(page, testInfo, "chatgpt-plan-account-picker");
  await page.getByRole("button", { name: "Continue with ChatGPT", exact: true }).click();
  await expect.poll(() => attempts.length).toBe(1);
  expect(attempts[0]).toMatchObject({
    registrationId: "profile-work",
    newRegistration: false,
    callbackTransport: "loopback",
  });
  expect(attempts[0]?.modelId).toBeUndefined();
  await expect(page.getByRole("link", { name: "auth.openai.com" })).toBeVisible();
  await expect(page.getByLabel("Authorization code or callback URL")).toBeHidden();
  await captureScreenshot(page, testInfo, "chatgpt-plan-loopback-sign-in");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => cancellations).toEqual(["login-1"]);
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1]).toMatchObject({ newRegistration: true, callbackTransport: "loopback" });
  expect(attempts[1]?.registrationId).toBeUndefined();
  expect(attempts[1]?.modelId).toBeUndefined();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => cancellations).toEqual(["login-1", "login-2"]);

  accountsUnavailable = true;
  await page.getByRole("button", { name: "Close model settings", exact: true }).click();
  await openUserSettings(page, "models");
  await searchProviderCatalog(page, "chatgpt-plan");
  await page.getByTestId("model-provider-chatgpt-plan").click();
  await expect(page.getByRole("alert")).toHaveText("Could not load ChatGPT accounts");
  await expect(
    page.getByRole("button", { name: "Continue with ChatGPT", exact: true }),
  ).toBeDisabled();
  await expect(usage).toBeVisible();
  await captureScreenshot(page, testInfo, "chatgpt-plan-profile-error");
  await page.getByRole("button", { name: "Close model settings", exact: true }).click();

  const actor = await rpc<Me>(page, "me", {});
  const botId = activeBotId(page);
  const thread = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  expect(process.env.SANDBOX_PROVIDER).toBe("fake");
  expect(process.env.AGENT_RUNTIME).toBe("scripted");
  expect(process.env.DATABASE_URL).toBeTruthy();
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(
    new URL(process.env.DATABASE_URL!).hostname,
  );
  const { createDb } = await import("../../../packages/db/src/client");
  const db = createDb(process.env.DATABASE_URL!, {
    poolMax: 2,
    applicationName: "chatgpt-plan-usage-browser-fixture",
  });
  try {
    const task = await db.prisma.task.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId: thread.threadId,
        prompt: "Synthetic ChatGPT usage failure",
        status: "failed",
      },
    });
    await db.prisma.run.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId,
        threadId: thread.threadId,
        taskId: task.id,
        status: "failed",
        trigger: "user",
        startedAt: new Date(),
        completedAt: new Date(),
        error: '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}',
      },
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
  await page.reload();
  const failure = page.getByTestId("composer-error");
  await expect(failure).toContainText("Your ChatGPT plan usage limit was reached.");
  await expect(failure.getByRole("link", { name: "Manage usage", exact: true })).toHaveAttribute(
    "href",
    "https://chatgpt.com/settings/usage",
  );
  await captureScreenshot(page, testInfo, "chatgpt-plan-usage-limit-action");
});

test("custom connections persist reasoning support and bot thinking", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Reasoning ${stamp}`;
  await signup(page, `reasoning-model-${stamp}@rakazo.test`, "password12", userName);
  await completeOnboarding(page);
  await openUserSettings(page, "models");
  await searchProviderCatalog(page, "openai-compatible");
  await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
  await page.getByLabel("OpenAI-compatible server URL").fill("http://127.0.0.1:8090/v1");
  await page.getByLabel("Model id").fill("arbitrary-model");
  await expect(page.getByRole("checkbox", { name: "Supports thinking" })).toBeHidden();
  await expect(page.getByRole("checkbox", { name: "Supports images" })).toBeHidden();
  await page.getByText("Advanced", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Supports thinking" }).check();
  await page.getByLabel("Maximum output tokens").fill("8192");
  await page.getByLabel("Context limit").fill("65536");
  await page.getByRole("checkbox", { name: "Supports images" }).check();
  await page.getByLabel("Maximum images per request").fill("1");
  await captureScreenshot(page, testInfo, "openai-compatible-thinking-connection");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("model-settings").getByRole("status")).toContainText(
    /Saved|Connected\. Pick a model/,
  );
  const credentials = await rpc<ModelCredential[]>(page, "models/credentials", {});
  expect(credentials.find((entry) => entry.modelId === "arbitrary-model")?.reasoning).toBe(true);
  expect(credentials.find((entry) => entry.modelId === "arbitrary-model")?.maxTokens).toBe(8192);
  expect(credentials.find((entry) => entry.modelId === "arbitrary-model")?.contextWindow).toBe(
    65536,
  );
  expect(credentials.find((entry) => entry.modelId === "arbitrary-model")?.supportsImages).toBe(
    true,
  );
  expect(credentials.find((entry) => entry.modelId === "arbitrary-model")?.maxImagesPerPrompt).toBe(
    1,
  );
  await page.reload();
  const modelSettings = await openUserSettings(page, "models");
  await modelSettings.getByTestId("model-provider-openai-compatible").click();
  const panel = modelSettings.getByTestId("model-settings-panel");
  await expect(panel.getByRole("switch", { name: "Supports thinking" })).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Reasoning effort", exact: true })).toHaveCount(
    0,
  );
  await expect(panel.getByLabel("Maximum output tokens")).toHaveValue("8192");
  await expect(panel.getByLabel("Context limit")).toHaveValue("65536");
  await expect(panel.getByRole("switch", { name: "Supports images" })).toBeChecked();
  await expect(panel.getByLabel("Maximum images per request")).toHaveValue("1");
  await panel.getByLabel("Maximum images per request").fill("");
  await panel.getByLabel("Maximum images per request").blur();
  await expect(panel.getByText("Saved", { exact: true })).toBeVisible();
  const clearedCredentials = await rpc<ModelCredential[]>(page, "models/credentials", {});
  const cleared = clearedCredentials.find((entry) => entry.modelId === "arbitrary-model");
  expect(cleared?.modelSettings?.["arbitrary-model"]).toMatchObject({
    reasoning: true,
    images: true,
    maxTokens: 8192,
    contextWindow: 65536,
  });
  expect(cleared?.modelSettings?.["arbitrary-model"]?.maxImagesPerPrompt).toBeUndefined();
  expect(cleared?.maxImagesPerPrompt).toBe(1);
  await captureScreenshot(page, testInfo, "saved-model-capabilities");
  await page.getByRole("button", { name: "Close model settings" }).click();
  await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings).toBeVisible();
  const model = settings.getByRole("button", { name: "Model", exact: true });
  await expect(model).toBeVisible();
  await expect(model).toContainText("arbitrary-model");
  // Value key — not a /arbitrary-model/ label match, which also hits "Space default (arbitrary-model)".
  const savedConnection = credentials.find((entry) => entry.modelId === "arbitrary-model");
  expect(savedConnection).toBeDefined();
  await selectModel(
    model,
    JSON.stringify(["openai-compatible", "arbitrary-model", savedConnection?.id]),
  );
  const thinking = settings.getByRole("combobox", { name: "Thinking", exact: true });
  await expect(thinking).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/bots/update") &&
      response.ok() &&
      response.request().postDataJSON().json.thinkingLevel === "low",
  );
  await thinking.selectOption("low");
  await saved;
  await thinking.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "openai-compatible-thinking");
  await page.reload();
  await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
  await expect(settings).toBeVisible();
  await expect(thinking).toHaveValue("low");
});

test("connects, lists, and uses an OpenAI-compatible endpoint", async ({ page }, testInfo) => {
  const { baseUrl, close } = await startLocalModelFixture();
  try {
    const stamp = Date.now();
    const userName = `Local model ${stamp}`;
    await signup(page, `local-model-${stamp}@rakazo.test`, "password12", userName);
    await completeOnboarding(page);

    await openUserSettings(page, "models");
    const providerSearch = (query: string) => searchProviderCatalog(page, query);
    await providerSearch("openai-compatible");
    await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await expect(
      page.getByText("Paste the OpenAI-compatible address", { exact: false }),
    ).toBeHidden();
    await page.getByText("Setup help", { exact: true }).click();
    await expect(
      page.getByText("Paste the OpenAI-compatible address", { exact: false }),
    ).toBeVisible();
    await page.getByText("Setup help", { exact: true }).click();
    await expect(
      page.getByText("Paste the OpenAI-compatible address", { exact: false }),
    ).toBeHidden();
    await page.getByLabel("OpenAI-compatible server URL").fill(baseUrl);
    await page.getByLabel("Model id").fill("manual-model-not-listed");
    await page.getByRole("button", { name: "Find models" }).click();

    await expect(page.getByLabel("Model id")).toHaveValue("manual-model-not-listed");
    await page.getByRole("button", { name: "Use a found model" }).click();
    const discoveredModels = page.getByRole("button", { name: "Models from server" });
    await expect(discoveredModels).toHaveAttribute("value", LOCAL_MODEL_ID);
    await selectModel(discoveredModels, "");
    await expect(page.getByLabel("Model id")).toBeVisible();
    await page.getByRole("button", { name: "Find models" }).click();
    await expect(discoveredModels).toHaveAttribute("value", LOCAL_MODEL_ID);
    await expect(page.getByText("Found 1 model.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await captureScreenshot(page, testInfo, "openai-compatible-model-discovery");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("model-settings").getByRole("status")).toContainText(
      /Saved|Connected\. Pick a model/,
    );
    await expect(providerModel(page, LOCAL_MODEL_ID)).toBeVisible();
    await captureScreenshot(page, testInfo, "openai-compatible-connected");

    await page.getByLabel("OpenAI-compatible server URL").fill("");
    await expect(page.getByRole("button", { name: "Find models" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByLabel("OpenAI-compatible server URL").fill(baseUrl);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();

    if (process.env.AGENT_RUNTIME === "pi") {
      await page.getByRole("button", { name: "Close model settings" }).click();
      const composer = page.getByPlaceholder(/Message/);
      await composer.fill("Reply with the endpoint verification message.");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("transcript").getByText(LOCAL_MODEL_REPLY)).toBeVisible({
        timeout: 30_000,
      });
      await captureScreenshot(page, testInfo, "openai-compatible-response");
    }
  } finally {
    await close();
  }
});

test("model settings connect, replace, and cancel provider authentication", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Models ${stamp}`;
  await signup(page, `models-${stamp}@rakazo.test`, "password12", userName);
  await completeOnboarding(page);

  await openUserSettings(page, "models");
  await expect(page.getByRole("button", { name: "Close model settings" })).toBeVisible();

  const providerSearch = (query: string) => searchProviderCatalog(page, query);
  await providerSearch("scripted");
  await page.getByRole("button", { name: /Scripted/ }).click();
  const apiKeyInput = page.getByLabel("API key");
  await expect(apiKeyInput).toHaveAttribute("autocomplete", "new-password");
  await apiKeyInput.fill("fake-scripted-key-one");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByText("Connected. Pick a model to set as default.")).toBeVisible();
  const connected = await rpc<ModelCredential[]>(page, "models/credentials", {});
  const savedModel = connected.find((entry) => entry.provider === "scripted")!;
  const panel = page.getByTestId("model-settings-panel");
  const outputLimit = panel.getByLabel("Maximum output tokens");
  await outputLimit.fill("16384");
  await outputLimit.blur();
  await expect(panel.getByRole("status")).toHaveText("Saved");
  await page.reload();
  await openUserSettings(page, "models");
  await expect(page.getByTestId("model-provider-scripted")).toContainText("Using Scripted runtime");
  await page.getByTestId("model-provider-scripted").click();
  const storedKey = await showReplacementKey(page);
  await expect(storedKey).toHaveValue("");
  await expect(storedKey).toHaveAttribute("placeholder", "Paste a replacement key");
  await captureScreenshot(page, testInfo, "stored-provider-api-key");
  await expect(outputLimit).toHaveValue("16384");
  await storedKey.fill("fake-scripted-key-two");
  await page.getByRole("button", { name: "Replace API key", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  const replaced = await rpc<ModelCredential[]>(page, "models/credentials", {});
  expect(
    replaced.find((entry) => entry.id === savedModel.id)?.modelSettings?.[savedModel.modelId!]
      ?.maxTokens,
  ).toBe(16384);

  const codexCredential = {
    id: "cred-codex",
    provider: "openai-codex",
    label: "ChatGPT Plus/Pro",
    hasKey: false,
    isDefault: false,
    modelId: "gpt-6-luna",
    authKind: "oauth",
    connectionRevision: 1,
  };
  let oauthReady = false;
  let oauthFinished = false;
  await page.route("**/rpc/models/credentials", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: unknown[] };
    if (oauthFinished) body.json.push(codexCredential);
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await page.route("**/rpc/models/beginOAuth", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          loginId: "fake-login",
          provider: "openai-codex",
          mode: "device-code",
          verificationUri: "https://example.com/device",
          userCode: "TEST-CODE",
          expiresInSeconds: 900,
        },
      }),
    });
  });
  await page.route("**/rpc/models/completeOAuth", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: { status: oauthReady ? "ready" : "pending" } }),
    });
  });
  await page.route("**/rpc/models/finishOAuth", async (route) => {
    oauthFinished = true;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ json: codexCredential }),
    });
  });
  await page.evaluate(() => {
    window.open = () => null;
  });
  let finishRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("/rpc/models/finishOAuth")) finishRequests += 1;
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  await providerSearch("openai-codex");
  await page.getByTestId("model-provider-openai-codex").click();
  await page.getByRole("button", { name: /Sign in with ChatGPT Plus\/Pro/ }).click();

  // The popup is blocked (window.open returned null): the card still carries the
  // code, a copy button, the expiry, and a way to abandon the attempt.
  await expect(page.getByText("TEST-CODE")).toBeVisible();
  await expect(page.getByRole("link", { name: "example.com/device" })).toBeVisible();
  await expect(page.getByText(/code expires in about 15 minutes/)).toBeVisible();
  await captureScreenshot(page, testInfo, "oauth-device-code-card");
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("TEST-CODE");

  const cancelledByButton = page.waitForRequest((request) =>
    request.url().includes("/rpc/models/cancelOAuth"),
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await cancelledByButton;
  await expect(page.getByText("TEST-CODE")).toBeHidden();

  // A canceled attempt leaves sign-in reusable.
  await page.getByRole("button", { name: /Sign in with ChatGPT Plus\/Pro/ }).click();
  await expect(page.getByText("TEST-CODE")).toBeVisible();

  const cancelled = page.waitForRequest((request) =>
    request.url().includes("/rpc/models/cancelOAuth"),
  );
  await providerSearch("scripted");
  await page.getByRole("button", { name: /Scripted/ }).click();
  await cancelled;
  expect(finishRequests).toBe(0);
  await (await showReplacementKey(page)).fill("fake-scripted-key-three");
  await expect(page.getByRole("button", { name: "Replace API key" })).toBeEnabled();
  await expect(page.getByText("TEST-CODE")).toBeHidden();

  // A finished sign-in relabels the action so re-clicking reads as a reconnect.
  oauthReady = true;
  await providerSearch("openai-codex");
  await page.getByTestId("model-provider-openai-codex").click();
  await page.getByRole("button", { name: /Sign in with ChatGPT Plus\/Pro/ }).click();
  await expect(page.getByText("Connected. Pick a model to set as default.")).toBeVisible();
  await expect(page.locator("button[data-model-id][aria-pressed=true]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in again", exact: true })).toBeVisible();

  // Disconnect removes the credential and its Connected marker.
  await providerSearch("scripted");
  await page.getByRole("button", { name: /Scripted/ }).click();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  const confirmDisconnect = page.getByRole("alertdialog");
  await expect(
    confirmDisconnect.getByRole("heading", { name: "Disconnect Scripted?" }),
  ).toBeVisible();
  await confirmDisconnect.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.getByText(/Disconnected Scripted/)).toBeVisible();
  const afterDisconnect = await rpc<Array<{ provider: string }>>(page, "models/credentials", {});
  expect(afterDisconnect.some((entry) => entry.provider === "scripted")).toBe(false);
  await expect(page.getByTestId("model-provider-scripted")).toHaveCount(0);
});

test("Simplified Chinese Models opens the provider picker", async ({ page }, testInfo) => {
  await signup(page, `models-zh-${Date.now()}@example.test`, "password12", "Models fixture");
  await completeOnboarding(page);
  const settings = await openUserSettings(page);
  await settings.getByTestId("ui-locale-select").click();
  await settings.getByRole("option", { name: "简体中文", exact: true }).click();
  await settings.getByTestId("settings-nav-models").click();
  const models = page.getByTestId("model-settings");
  await expect(models.getByText("默认设置", { exact: true })).toBeVisible();
  await models.getByRole("button", { name: "添加提供方", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "添加提供方", exact: true })).toBeVisible();
  await expect(models.getByTestId("model-provider-openai-compatible")).toContainText(
    "自定义服务器",
  );
  await models.getByRole("textbox", { name: "搜索提供方或模型" }).fill("OpenAI");
  await expect(models.getByTestId("model-provider-openai")).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-providers-zh-cn");
});

test("a deployment default on server credentials says so and keeps an own key optional", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `server-credentials-${stamp}@rakazo.test`, "password12", `Server ${stamp}`);
  await completeOnboarding(page);
  // The E2E deployment runs on a scripted model, so present the active default as one that
  // authenticates from the host, the way an Amazon Bedrock deployment on an AWS role does.
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        ...body,
        json: {
          ...body.json,
          defaultProvider: "amazon-bedrock",
          defaultModel: "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
          hostCredentialProvider: "amazon-bedrock",
          hostCredentialSource: "AWS IAM",
        },
      },
    });
  });
  await openUserSettings(page, "models");

  const serverNote = page.getByText(
    "Uses this server's own AWS IAM credentials to access Amazon Bedrock.",
  );
  await expect(page.getByTestId("model-settings")).toContainText("Deployment default");
  await expect(page.getByTestId("model-provider-amazon-bedrock")).toHaveCount(0);
  await searchProviderCatalog(page, "amazon-bedrock");
  await page.getByTestId("model-provider-amazon-bedrock").click();
  await expect(serverNote).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
  await captureScreenshot(page, testInfo, "model-settings-server-credentials");
});

test("a narrow model picker keeps recent releases and searches folded entries", async ({
  page,
}, testInfo) => {
  await signup(page, `model-dates-${Date.now()}@example.test`, "password12", "Model list");
  await completeOnboarding(page);
  const provider = "openai";
  const recent = new Date().toISOString().slice(0, 10);
  const saved = {
    id: "fixture-connection",
    provider,
    label: "OpenAI",
    modelId: "older",
    hasKey: true,
    authKind: "api_key",
    isDefault: true,
    connectionRevision: 1,
  };
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const { json } = await response.json();
    await route.fulfill({
      response,
      json: {
        json: {
          ...json,
          defaultProvider: provider,
          defaultModel: saved.modelId,
          defaultModelCredentialId: saved.id,
          defaultModelUnavailable: null,
        },
      },
    });
  });
  await page.route("**/rpc/models/credentials", (route) =>
    route.fulfill({ json: { json: [saved] } }),
  );
  await page.route("**/rpc/models/list", (route) =>
    route.fulfill({
      json: {
        json: [
          { id: "undated", label: "Undated model" },
          { id: "older", label: "Older model", releaseDate: "2020-01-01" },
          { id: "recent", label: "Recent model with a long display name", releaseDate: recent },
        ].map((entry) => ({
          ...entry,
          provider,
          providerName: "OpenAI",
          auth: "api-key",
          billing: "API key",
        })),
      },
    }),
  );
  const settings = await openUserSettings(page, "models");
  await page.setViewportSize({ width: 734, height: 818 });
  await expect(settings.getByRole("button", { name: "Default model", exact: true })).toBeInViewport(
    { ratio: 1 },
  );
  await captureScreenshot(page, testInfo, "model-settings-home");
  await settings.getByRole("button", { name: "Default model", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const rows = settings.locator("button[data-model-id]");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute("data-model-id", "recent");
  await expect(providerModel(settings, "older")).toHaveAttribute("aria-pressed", "true");
  const scroll = settings.getByTestId("model-settings-scroll");
  expect(await scroll.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await captureScreenshot(page, testInfo, "model-release-order-narrow");
  await settings.getByRole("button", { name: "Show more", exact: true }).click();
  await expect(settings.getByText("Release date unknown")).toBeVisible();
  await settings.getByRole("button", { name: "Show less", exact: true }).click();
  await settings.getByRole("textbox", { name: "Search 3 models" }).fill("undated");
  await expect(rows).toHaveCount(1);
  await expect(providerModel(settings, "undated")).toBeVisible();
  await captureScreenshot(page, testInfo, "model-release-search-narrow");
});

test("a key connected in another space can replace server credentials for the same model", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `shared-model-${stamp}@rakazo.test`, "password12", "Model Owner");
  await completeOnboarding(page);
  const otherSpace = await rpc<{ id: string }>(page, "spaces/create", { name: "Other space" });
  const provider = "amazon-bedrock";
  const modelId = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
  const connected = await page.request.post("/rpc/models/connect", {
    headers: { "x-rakazo-space-id": otherSpace.id },
    data: { json: { provider, modelId, apiKey: "fake-bedrock-key" } },
  });
  expect(connected.ok()).toBe(true);
  await openUserSettings(page, "models");
  await page.getByTestId("model-provider-amazon-bedrock").click();
  const modelSearch = page.getByRole("textbox", { name: /^Search \d+ models$/ });
  await expect(modelSearch).toBeVisible();
  await expect(page.locator("button[data-model-id]")).toHaveCount(6);
  const before = await modelSearch.boundingBox();
  const modelScroll = page.getByTestId("model-settings-scroll");
  await modelScroll.evaluate((element) => {
    element.scrollTop = 300;
  });
  await expect
    .poll(async () => (await modelSearch.boundingBox())?.y ?? Infinity)
    .toBeLessThan(before!.y);
  const pinned = await modelSearch.boundingBox();
  await modelScroll.evaluate((element) => {
    element.scrollTop = 360;
  });
  await expect.poll(() => modelSearch.boundingBox()).toEqual(pinned);
  await captureScreenshot(page, testInfo, "a1-model-settings-many-scrolled");
  await modelSearch.fill("no-model-matches-this");
  await expect(page.getByText("No matching models", { exact: true })).toBeVisible();
  await expect(page.locator("button[data-model-id]")).toHaveCount(0);
  await chooseProviderModel(page, modelId);
  const saved = page.waitForResponse("**/rpc/models/setAccountDefault");
  await page.getByRole("alertdialog").getByRole("button", { name: "Change", exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect((await response.json()).json).toMatchObject({ status: "updated" });
  const request = response.request();
  expect(request.postDataJSON().json).toMatchObject({ provider, modelId });
  expect(request.headers()["x-rakazo-space-id"]).not.toBe(otherSpace.id);
  await expect(providerModel(page, modelId)).toHaveAttribute("aria-pressed", "true");
  await captureScreenshot(page, testInfo, "model-settings-server-credentials-connected-key");
  await expect
    .poll(() => rpc(page, "me", {}))
    .toMatchObject({
      defaultProvider: provider,
      defaultModel: modelId,
      hostCredentialProvider: null,
    });
});

test("catalog models keep a space default thinking level per saved model", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `catalog-thinking-${stamp}@rakazo.test`, "password12", `Thinking ${stamp}`);
  await completeOnboarding(page);

  await openUserSettings(page, "models");
  const model = await rpc<ModelCredential>(page, "models/connect", {
    provider: "anthropic",
    modelId: "claude-opus-4-8",
    apiKey: "fake-anthropic-key",
  });
  await page.reload();
  await openUserSettings(page, "models");
  const onlyHere = page.getByRole("switch", { name: "Only this space", exact: true });
  const thinking = page.getByRole("combobox", { name: "Thinking", exact: true });
  await onlyHere.click();
  await expect(onlyHere).toBeChecked();
  await thinking.selectOption("high");
  await expect
    .poll(() => rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {}))
    .toMatchObject({
      effective: { level: "high", source: "space" },
      binding: { credentialId: model.id },
    });
  await captureScreenshot(page, testInfo, "catalog-model-thinking");
  await page.reload();
  await openUserSettings(page, "models");
  await expect(thinking).toHaveValue("high");
  await onlyHere.click();
  await expect(onlyHere).not.toBeChecked();
  await expect(thinking).toHaveValue("");
  await thinking.selectOption("low");
  await expect(page.getByRole("alertdialog")).toContainText("Change my default thinking level?");
  await page.getByRole("alertdialog").getByRole("button", { name: "Change", exact: true }).click();
  await expect
    .poll(() => rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {}))
    .toMatchObject({
      effective: { level: "low", source: "account" },
    });
});

async function openApprovalSettings(page: Page) {
  const settings = await openUserSettings(page, "models");
  await settings.getByRole("button", { name: /^Approval model/ }).click();
  return settings.getByTestId("approval-model-settings");
}

test("saves an exact Space approval connection immediately and detects concurrent changes", async ({
  page,
}, testInfo) => {
  await signup(page, `approval-model-${Date.now()}@example.test`, "password12", "Approval Models");
  await completeOnboarding(page);
  const provider = "openai-compatible";
  const modelId = "fixture-review";
  const connections: ModelCredential[] = [];
  for (const key of ["synthetic-first-key", "synthetic-second-key"]) {
    connections.push(
      await rpc<ModelCredential>(page, "models/connect", {
        provider,
        apiKey: key,
        label: "Review server",
        baseUrl: "http://127.0.0.1:8090/v1",
        modelId,
        enabledModelIds: [modelId],
      }),
    );
  }
  const choice = (index: number) => ({
    provider,
    modelId,
    modelCredentialId: connections[index]!.id,
  });
  const key = (index: number) => JSON.stringify([provider, modelId, connections[index]!.id]);
  const local = () => rpc<ApprovalModelSettings>(page, "autoReview/getModel", {});
  const settings = page.getByTestId("user-settings");
  const back = settings.getByRole("button", { name: "Back to models", exact: true });
  const summary = settings.getByRole("button", { name: /^Approval model/ });
  const panel = await openApprovalSettings(page);
  const scope = panel.getByRole("switch", { name: "Only this space" });
  const primary = panel.getByRole("button", { name: "Approval model", exact: true });
  const backups = panel.getByRole("button", { name: "Approval model backups", exact: true });
  await expect(scope).not.toBeChecked();
  await scope.click();
  await expect(scope).toBeChecked();
  const approvalChoices = await openChoices(primary);
  for (const connection of connections) {
    await expect(
      approvalChoices.locator(
        `button[value=${JSON.stringify(JSON.stringify([provider, modelId, connection.id]))}]`,
      ),
    ).toContainText("Review server");
  }
  await page.keyboard.press("Escape");

  const saveEndpoint = "**/rpc/autoReview/setModel";
  const resumeWrite = Promise.withResolvers<void>();
  await page.route(
    saveEndpoint,
    async (route) => {
      await resumeWrite.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    const sent = page.waitForRequest(saveEndpoint);
    await selectModel(primary, key(1));
    await sent;
    await back.click();
    await expect(summary).toContainText("Saving…");
  } finally {
    resumeWrite.resolve();
  }
  await expect.poll(local).toMatchObject({ model: choice(1) });
  await expect(summary).toContainText(modelId);
  await summary.click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await page.reload();
  await openApprovalSettings(page);
  await expect(primary).toHaveAttribute("value", key(1));
  await captureScreenshot(page, testInfo, "a1-approval-model-saved");

  const beforeRace = await local();
  await rpc(page, "autoReview/setModel", {
    model: { ...choice(0), expectedConnectionRevision: connections[0]!.connectionRevision },
    expectedRevision: beforeRace.revision,
  });
  await selectModel(primary, "");
  await back.click();
  await expect(summary).toContainText("Settings changed elsewhere.");
  await summary.click();
  await expect(panel.getByRole("alert")).toContainText("Settings changed elsewhere.");
  expect((await local()).model).toEqual(choice(0));
  await panel.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(primary).toHaveAttribute("value", key(0));
  await selectModel(primary, "");
  await expect.poll(local).toMatchObject({ model: null });

  await selectModel(backups, key(0));
  await expect.poll(local).toMatchObject({ backups: [choice(0)] });
  await selectModel(backups, key(1));
  await expect.poll(local).toMatchObject({ backups: [choice(0), choice(1)] });
  await panel
    .getByRole("button", { name: /^Move .* up$/ })
    .last()
    .click();
  await expect.poll(local).toMatchObject({ backups: [choice(1), choice(0)] });
  await captureScreenshot(page, testInfo, "a1-approval-model-backups-saved");
  await panel
    .getByRole("button", { name: /^Remove / })
    .first()
    .click();
  await expect.poll(local).toMatchObject({ backups: [choice(0)] });
  await expect(panel.getByRole("listitem")).toHaveCount(1);
});

test("confirms account approval edits and recovers an ambiguous Space override", async ({
  page,
}, testInfo) => {
  await signup(page, `approval-scopes-${Date.now()}@example.test`, "password12", "Review settings");
  await completeOnboarding(page);
  const { spaceId } = await rpc<Me>(page, "me", {});
  const other = await rpc<{ id: string }>(page, "spaces/create", { name: "Other Space" });
  const provider = "openai-compatible";
  const modelId = "fixture-scope-review";
  const backupId = "fixture-scope-backup";
  const inSpace = async <T>(id: string, procedure: string, json: unknown = {}): Promise<T> => {
    const response = await page.request.post(`/rpc/${procedure}`, {
      headers: { "x-rakazo-space-id": id },
      data: { json },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).json as T;
  };
  const connect = (id: string, model: string, label: string) =>
    inSpace<ModelCredential>(id, "models/connect", {
      provider,
      modelId: model,
      label,
      baseUrl: "http://127.0.0.1:8090/v1",
      enabledModelIds: [model],
      reasoning: true,
    });
  await connect(spaceId, modelId, "First reviewer");
  const backup = await connect(spaceId, backupId, "Backup reviewer");
  const otherConnection = await connect(other.id, modelId, "Other Space reviewer");
  await connect(other.id, backupId, "Other Space backup");
  await page.reload();

  const settings = await openUserSettings(page, "models");
  const open = () => settings.getByRole("button", { name: /^Approval model/ }).click();
  const surface = settings.getByTestId("model-settings-scroll");
  const dialog = page.getByRole("alertdialog", { name: "Change my default approval models?" });
  for (const appearance of ["light", "dark"] as const) {
    await settings.getByTestId("settings-nav-general").click();
    await settings.getByTestId(`ui-appearance-${appearance}`).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", appearance);
    const settingsBackground = await page.evaluate(() => {
      const sample = document.createElement("span");
      sample.style.backgroundColor = "var(--popover)";
      document.body.append(sample);
      const color = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return color;
    });
    await expect(settings).toHaveCSS("background-color", settingsBackground);
    await captureScreenshot(page, testInfo, `a1-model-settings-general-${appearance}`);
    await settings.getByTestId("settings-nav-models").click();
    await expect(surface).toHaveCSS("background-color", settingsBackground);
    await expect(
      settings.getByRole("button", { name: /^Approval model.*Use default/ }),
    ).toBeVisible();
    await captureScreenshot(page, testInfo, `a1-model-settings-cards-${appearance}`);
  }
  await open();
  const panel = settings.getByTestId("approval-model-settings");
  const onlyHere = panel.getByRole("switch", { name: "Only this space" });
  const primary = panel.getByRole("button", { name: "Approval model", exact: true });
  const backups = panel.getByRole("button", { name: "Approval model backups", exact: true });
  const current = () => rpc<ApprovalModelDefaults>(page, "autoReview/modelDefaults", {});
  const key = (model: string, id?: string) =>
    JSON.stringify(id ? [provider, model, id] : [provider, model]);
  const confirm = () => dialog.getByRole("button", { name: "Confirm", exact: true }).click();

  await expect(onlyHere).not.toBeChecked();
  await expect(panel.getByRole("combobox", { name: /^Thinking/ })).toHaveCount(0);
  await selectModel(primary, key(modelId));
  await expect(dialog).toContainText("Other Space");
  expect((await current()).account.value.model).toBeNull();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(primary).toHaveAttribute("value", "");
  await selectModel(primary, key(modelId));
  await captureScreenshot(page, testInfo, "a1-approval-model-scope-account");
  await confirm();
  await expect.poll(current).toMatchObject({
    account: { value: { model: { provider, modelId } } },
    space: { overridesAccount: false },
  });
  await selectModel(backups, key(backupId));
  await confirm();
  await expect
    .poll(current)
    .toMatchObject({ account: { value: { backups: [{ modelId: backupId }] } } });
  await panel
    .getByRole("combobox", { name: /^Thinking.*fixture-scope-review/ })
    .selectOption("low");
  await confirm();
  await expect
    .poll(current)
    .toMatchObject({ account: { value: { model: { thinkingLevel: "low" } } } });
  expect(
    (await inSpace<ApprovalModelDefaults>(other.id, "autoReview/modelDefaults")).effective,
  ).toMatchObject({
    source: "account",
    model: { modelCredentialId: otherConnection.id, thinkingLevel: "low" },
  });
  await settings.getByRole("button", { name: "Back to models", exact: true }).click();
  await expect(
    settings.getByRole("button", { name: /Approval model.*fixture-scope-review/ }),
  ).toBeVisible();

  const second = await connect(spaceId, modelId, "Second reviewer");
  await page.reload();
  await openApprovalSettings(page);
  await expect(panel.getByText(/Several connections match/)).toBeVisible();
  await onlyHere.click();
  const scopedChoices = await openChoices(primary);
  await expect(scopedChoices.getByText(/Other Space reviewer/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  const replaceEndpoint = "**/rpc/autoReview/replaceInheritedModels";
  let legacyWrites = 0;
  await page.route("**/rpc/autoReview/setModel", (route) => {
    legacyWrites++;
    return route.continue();
  });
  await page.route(replaceEndpoint, (route) => route.fulfill({ status: 404, body: "Not found" }));
  const rejected = page.waitForResponse(replaceEndpoint);
  await selectModel(primary, key(modelId, second.id));
  expect((await rejected).status()).toBe(404);
  await expect(panel.getByRole("alert")).toHaveText("Could not save model");
  expect(legacyWrites).toBe(0);
  expect((await current()).space.overridesAccount).toBe(false);
  await page.unroute(replaceEndpoint);
  await page.unroute("**/rpc/autoReview/setModel");
  await panel.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(primary).toBeEnabled();
  const stale = await current();
  const concurrent = await inSpace<{ status: string }>(other.id, "autoReview/updateModelDefaults", {
    scope: "account",
    expectedRevision: stale.account.revision,
    followingSpaceIds: stale.followingSpaces.map(({ id }) => id),
    clientNonce: crypto.randomUUID(),
    value: {
      model: stale.account.value.model,
      backups: [{ provider, modelId: backupId, thinkingLevel: "low" }],
    },
  });
  expect(concurrent.status).toBe("updated");
  const staleReplacement = page.waitForResponse(replaceEndpoint);
  await selectModel(primary, key(modelId, second.id));
  expect((await staleReplacement).status()).toBe(409);
  await expect(panel.getByRole("alert")).toContainText("Settings changed elsewhere.");
  expect((await current()).space.overridesAccount).toBe(false);
  await panel.getByRole("button", { name: "Reload", exact: true }).click();
  const replacement = page.waitForResponse(replaceEndpoint);
  await selectModel(primary, key(modelId, second.id));
  const response = await replacement;
  expect(response.ok(), await response.text()).toBe(true);
  expect(response.request().postDataJSON().json).toMatchObject({
    model: { modelCredentialId: second.id },
    backups: [{ modelCredentialId: backup.id, thinkingLevel: "low" }],
    overrideBaseline: { accountRevision: stale.account.revision + 1 },
  });
  await expect.poll(current).toMatchObject({
    space: { overridesAccount: true, model: { modelCredentialId: second.id } },
  });
  await expect(onlyHere).toBeChecked();
  await expect(onlyHere).toBeEnabled();
  await expect(primary).toHaveAttribute("value", key(modelId, second.id));
  await captureScreenshot(page, testInfo, "a1-approval-model-scope-override");
  await onlyHere.click();
  await expect.poll(current).toMatchObject({ space: { overridesAccount: false } });
  await expect(panel.getByText(/Several connections match/)).toBeVisible();

  await settings.getByTestId("settings-nav-general").click();
  await settings.getByTestId("ui-appearance-light").click();
  await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
  await page.reload();
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByTestId("settings-nav-models").click();
  await settings.getByRole("button", { name: /^审批模型/ }).click();
  await expect(panel.getByText(/多个连接匹配/)).toBeVisible();
  await expect(panel.getByText("此 Space", { exact: false })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "备用", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-approval-model-missing-zh");
});

test("saves primary and backup approval thinking immediately and preserves a concurrent selection", async ({
  page,
}, testInfo) => {
  await signup(page, `review-thinking-${Date.now()}@example.test`, "password12", "Review settings");
  await completeOnboarding(page);
  const provider = "openai-compatible";
  const modelId = "fixture-review";
  const connections: ModelCredential[] = [];
  for (const [label, reasoning] of [
    ["Reviewer A", true],
    ["Reviewer B", true],
    ["Plain reviewer", false],
  ] as const) {
    connections.push(
      await rpc<ModelCredential>(page, "models/connect", {
        provider,
        modelId,
        label,
        reasoning,
        baseUrl: "http://127.0.0.1:8090/v1",
        enabledModelIds: [modelId],
      }),
    );
  }
  const panel = await openApprovalSettings(page);
  const choice = (index: number) => ({
    provider,
    modelId,
    modelCredentialId: connections[index]!.id,
  });
  const key = (index: number) => JSON.stringify([provider, modelId, connections[index]!.id]);
  const current = () => rpc<ApprovalModelSettings>(page, "autoReview/getModel", {});
  const primary = panel.getByRole("button", { name: "Approval model", exact: true });
  const backups = panel.getByRole("button", { name: "Approval model backups", exact: true });
  const thinking = (label: string) =>
    panel.getByRole("combobox", { name: new RegExp(`^Thinking .* ${label}`) });

  const scope = panel.getByRole("switch", { name: "Only this space" });
  await scope.click();
  await expect(scope).toBeChecked();

  // Changing a connection and its thinking level are separate, revisioned writes.
  const selectReviewer = async (picker: Locator, index: number) => {
    const [save] = await Promise.all([
      page.waitForResponse("**/rpc/autoReview/setModel"),
      selectModel(picker, key(index)),
    ]);
    expect(save.status()).toBe(200);
    await expect(scope).toBeEnabled();
  };
  await selectReviewer(primary, 0);
  await thinking("Reviewer A").selectOption("low");
  await expect.poll(current).toMatchObject({ model: { ...choice(0), thinkingLevel: "low" } });
  await selectReviewer(backups, 1);
  await thinking("Reviewer B").selectOption("high");
  await expect.poll(current).toMatchObject({ backups: [{ ...choice(1), thinkingLevel: "high" }] });
  await selectReviewer(backups, 2);
  const savedChoices = async () => {
    const { model, backups } = await current();
    return { model, backups };
  };
  await expect.poll(savedChoices).toEqual({
    model: { ...choice(0), thinkingLevel: "low" },
    backups: [{ ...choice(1), thinkingLevel: "high" }, choice(2)],
  });
  await expect(thinking("Plain reviewer")).toHaveCount(0);
  await panel.getByRole("button", { name: /^Move .*Plain reviewer.* up$/ }).click();
  await expect.poll(savedChoices).toEqual({
    model: { ...choice(0), thinkingLevel: "low" },
    backups: [choice(2), { ...choice(1), thinkingLevel: "high" }],
  });
  await expect(thinking("Reviewer A")).toHaveValue("low");
  await expect(thinking("Reviewer B")).toHaveValue("high");
  await captureScreenshot(page, testInfo, "a1-approval-model-thinking");

  const beforeRace = await current();
  await rpc(page, "autoReview/setModel", { model: null, expectedRevision: beforeRace.revision });
  await thinking("Reviewer A").selectOption("medium");
  await expect(panel.getByRole("alert")).toContainText("Settings changed elsewhere.");
  expect((await current()).model).toBeNull();
  await panel.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(primary).toHaveAttribute("value", "");
  await expect(thinking("Reviewer B")).toHaveValue("high");
});

test("saves and reloads an ordered backup model list for connected models", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `backup-models-${stamp}@rakazo.test`, "password12", `Backups ${stamp}`);
  await completeOnboarding(page);

  const catalog = await rpc<
    Array<{
      provider: string;
      id: string;
      label: string;
      providerName?: string;
      placeholder?: boolean;
    }>
  >(page, "models/list", {});
  const targets = ["anthropic", "openai"].map((provider) => {
    const model = catalog.find((entry) => entry.provider === provider && !entry.placeholder);
    expect(model, `expected a ${provider} catalog entry`).toBeDefined();
    return model!;
  });
  // Fake credentials exercise the connected-model picker without calling a provider.
  const connections: Array<{ id: string; connectionRevision: number }> = [];
  for (const model of targets) {
    connections.push(
      await rpc<{ id: string; connectionRevision: number }>(page, "models/connect", {
        provider: model.provider,
        apiKey: `fake-backup-${model.provider}-key`,
        modelId: model.id,
      }),
    );
  }

  const settings = await openUserSettings(page, "models");
  await settings.getByRole("button", { name: "Backup models", exact: true }).click();
  const panel = settings.getByTestId("model-backups");
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Add connected models to use them as backups.")).toBeVisible();
  const picker = panel.getByRole("button", { name: "Add connected model" });
  const firstValue = JSON.stringify([targets[0]!.provider, targets[0]!.id, connections[0]!.id]);
  const secondValue = JSON.stringify([targets[1]!.provider, targets[1]!.id, connections[1]!.id]);
  await selectModel(picker, firstValue);
  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await selectModel(picker, secondValue);
  await panel.getByRole("button", { name: "Add", exact: true }).click();

  const firstLabel = `${targets[0]!.providerName ?? targets[0]!.provider} · ${targets[0]!.label}`;
  const secondLabel = `${targets[1]!.providerName ?? targets[1]!.provider} · ${targets[1]!.label}`;
  const rotateBackupConnection = async () => {
    await searchProviderCatalog(settings, "openai");
    await settings
      .getByRole("button")
      .filter({ has: page.getByText("OpenAI", { exact: true }) })
      .click();
    await (await showReplacementKey(settings)).fill(
      `fake-backup-openai-replacement-${connections[1]!.connectionRevision}`,
    );
    const connected = page.waitForResponse(
      (response) => response.url().includes("/rpc/models/connect") && response.ok(),
    );
    await settings.getByRole("button", { name: "Replace API key", exact: true }).click();
    await connected;
    await expect(settings.getByTestId("model-settings").getByRole("status")).toContainText(
      /Connected\. Pick a model|Saved/,
    );
    await settings.getByRole("button", { name: "Back to models", exact: true }).click();
    await settings.getByRole("button", { name: "Backup models", exact: true }).click();
    const refreshed = await rpc<Array<{ id: string; connectionRevision: number }>>(
      page,
      "models/credentials",
      {},
    );
    const rotated = refreshed.find((entry) => entry.id === connections[1]!.id);
    expect(rotated).toBeDefined();
    expect(rotated!.connectionRevision).toBeGreaterThan(connections[1]!.connectionRevision);
    connections[1] = rotated!;
  };
  await panel.getByRole("button", { name: `Move ${secondLabel} up` }).click();
  const rows = panel.locator('[data-testid^="model-backup-"]');
  await expect(rows.nth(0)).toContainText(secondLabel);
  await expect(rows.nth(1)).toContainText(firstLabel);
  await rotateBackupConnection();
  await expect(rows.nth(0)).toContainText(secondLabel);
  await expect(rows.nth(1)).toContainText(firstLabel);
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeInViewport();

  const savedResponse = page.waitForResponse(
    (response) => response.url().includes("/rpc/models/setBackups") && response.ok(),
  );
  await panel.getByRole("button", { name: "Save backups", exact: true }).click();
  const savedBackupResponse = await savedResponse;
  expect(savedBackupResponse.request().postDataJSON().json).toEqual([
    {
      provider: targets[1]!.provider,
      modelId: targets[1]!.id,
      modelCredentialId: connections[1]!.id,
      expectedRevision: connections[1]!.connectionRevision,
    },
    {
      provider: targets[0]!.provider,
      modelId: targets[0]!.id,
      modelCredentialId: connections[0]!.id,
      expectedRevision: connections[0]!.connectionRevision,
    },
  ]);
  await expect(panel.getByText("Backup models saved.")).toBeVisible();
  expect(await rpc(page, "models/backups", {})).toEqual([
    {
      provider: targets[1]!.provider,
      modelId: targets[1]!.id,
      modelCredentialId: connections[1]!.id,
    },
    {
      provider: targets[0]!.provider,
      modelId: targets[0]!.id,
      modelCredentialId: connections[0]!.id,
    },
  ]);

  await page.reload();
  const reloadedSettings = await openUserSettings(page, "models");
  await reloadedSettings.getByRole("button", { name: "Backup models", exact: true }).click();
  const reloadedPanel = reloadedSettings.getByTestId("model-backups");
  await reloadedPanel.scrollIntoViewIfNeeded();
  const reloadedRows = reloadedPanel.locator('[data-testid^="model-backup-"]');
  await expect(reloadedRows.nth(0)).toContainText(secondLabel);
  await expect(reloadedRows.nth(1)).toContainText(firstLabel);
  // The mounted backup list must also accept a connection edit after reloading saved rows.
  await rotateBackupConnection();
  await expect(reloadedRows.nth(0)).toContainText(secondLabel);
  await expect(reloadedRows.nth(1)).toContainText(firstLabel);
  await reloadedPanel.scrollIntoViewIfNeeded();
  await expect(reloadedPanel).toBeInViewport();
  await testInfo.attach("settings-backup-models-control", {
    body: await reloadedPanel.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  await captureScreenshot(page, testInfo, "settings-backup-models-order");
  await captureScreenshot(page, testInfo, "a1-backup-after-connection-save");
  await reloadedPanel.getByRole("button", { name: `Remove ${firstLabel}` }).click();
  const removalResponse = page.waitForResponse(
    (response) => response.url().includes("/rpc/models/setBackups") && response.ok(),
  );
  await reloadedPanel.getByRole("button", { name: "Save backups", exact: true }).click();
  const removedBackupResponse = await removalResponse;
  expect(removedBackupResponse.request().postDataJSON().json).toEqual([
    {
      provider: targets[1]!.provider,
      modelId: targets[1]!.id,
      modelCredentialId: connections[1]!.id,
      expectedRevision: connections[1]!.connectionRevision,
    },
  ]);
  expect(await rpc(page, "models/backups", {})).toEqual([
    {
      provider: targets[1]!.provider,
      modelId: targets[1]!.id,
      modelCredentialId: connections[1]!.id,
    },
  ]);
});

test("keeps enabled models and exact connection bindings across two model servers", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console.error: ${message.text()}`);
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  const requests: string[] = [];
  const server = createServer((request, response) => {
    if (
      request.method === "GET" &&
      (request.url === "/alpha/v1/models" || request.url === "/beta/v1/models")
    ) {
      requests.push(request.url);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "shared-model" }, { id: "second-model" }, { id: "unselected-model" }],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    const alpha = `http://127.0.0.1:${port}/alpha/v1`;
    const beta = `http://127.0.0.1:${port}/beta/v1`;
    const stamp = Date.now();
    await signup(
      page,
      `multi-model-${stamp}@rakazo.test`,
      "password12",
      `Model connections ${stamp}`,
    );
    await completeOnboarding(page);
    await openUserSettings(page, "models");
    const connectionSaved = page
      .getByTestId("user-settings")
      .getByRole("status")
      .filter({ hasText: /^(Saved\.|Connected\. Pick a model to set as default\.)$/ });
    await searchProviderCatalog(page, "openai-compatible");
    await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await page.getByLabel("OpenAI-compatible server URL").fill(alpha);
    await page.getByText("API key", { exact: true }).click();
    await expect(page.getByLabel("API key", { exact: true })).toBeVisible();
    await page.getByLabel("API key", { exact: true }).fill("offline-test-credential");
    await page.getByLabel("Model id").fill("shared-model");
    await page.getByRole("button", { name: "Find models", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "shared-model", exact: true })).toBeChecked();
    await expect(
      page.getByRole("checkbox", { name: "second-model", exact: true }),
    ).not.toBeChecked();
    await page.getByRole("checkbox", { name: "second-model", exact: true }).check();
    await expect(
      page.getByRole("checkbox", { name: "unselected-model", exact: true }),
    ).not.toBeChecked();
    await page.getByLabel("OpenAI-compatible server URL").fill(`${alpha}/`);
    await expect(page.getByRole("checkbox", { name: "second-model", exact: true })).toBeChecked();
    await page.getByRole("button", { name: "Find models", exact: true }).click();
    await expect(
      page.getByRole("checkbox", { name: "unselected-model", exact: true }),
    ).not.toBeChecked();
    await captureScreenshot(page, testInfo, "a1-enabled-models");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(connectionSaved).toBeVisible();
    type Credential = {
      id: string;
      connectionRevision: number;
      provider: string;
      baseUrl?: string;
      modelId?: string;
      enabledModelIds?: string[];
    };
    const first = (await rpc<Credential[]>(page, "models/credentials", {})).find(
      (entry) => entry.baseUrl === alpha,
    );
    expect(first?.enabledModelIds).toEqual(["shared-model", "second-model"]);
    expect(first?.connectionRevision).toBeGreaterThanOrEqual(1);
    await page.getByLabel("Connection", { exact: true }).selectOption("");
    await page.getByLabel("OpenAI-compatible server URL").fill(beta);
    await page.getByLabel("Model id").fill("shared-model");
    await page.getByRole("button", { name: "Find models", exact: true }).click();
    await page.getByRole("checkbox", { name: "second-model", exact: true }).check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(connectionSaved).toBeVisible();
    const credentials = await rpc<Credential[]>(page, "models/credentials", {});
    const second = credentials.find((entry) => entry.baseUrl === beta);
    expect(second?.id).toBeTruthy();
    expect(second?.id).not.toBe(first?.id);
    await page.getByLabel("Connection", { exact: true }).selectOption(first?.id ?? "missing");
    await expect(page.getByLabel("API key", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: "Find models", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "second-model", exact: true })).toBeChecked();
    await expect(
      page.getByRole("checkbox", { name: "unselected-model", exact: true }),
    ).not.toBeChecked();
    await expect(page).toHaveTitle(/CogineBot/);
    await expect(page).toHaveURL(/\/app\/[^/]+/);
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    await expect(page.getByTestId("user-settings")).toBeVisible();
    await captureScreenshot(page, testInfo, "a1-saved-connection-discovery");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByLabel("Connection", { exact: true })).toBeVisible();
    await page.getByLabel("Connection", { exact: true }).scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await captureScreenshot(page, testInfo, "a1-model-settings-mobile");
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(requests).toContain("/alpha/v1/models");
    expect(requests).toContain("/beta/v1/models");
    await page.getByRole("button", { name: "Close model settings" }).click();
    await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
    const settings = page.getByTestId("bot-settings");
    await expect(settings).toBeVisible();
    const model = settings.getByRole("button", { name: "Model", exact: true });
    const binding = JSON.stringify(["openai-compatible", "second-model", second?.id]);
    await expect(model).toContainText("Space default (shared-model)");
    const available = await openChoices(model);
    await expect(available).toContainText("second-model");
    const choices = await available
      .locator("button[data-model-id]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("value") ?? ""));
    await captureScreenshot(page, testInfo, "a1-exact-bot-connection");
    await page.keyboard.press("Escape");
    expect(choices).toContain(JSON.stringify(["openai-compatible", "second-model", first?.id]));
    expect(choices).toContain(binding);
    expect(choices.some((key) => key.includes("unselected-model"))).toBe(false);
    const saved = page.waitForResponse(
      (response) => response.url().includes("/rpc/bots/update") && response.ok(),
    );
    await selectModel(model, binding);
    await saved;
    const botId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1);
    const bot = await rpc<{ modelId: string; modelCredentialId: string }>(page, "bots/get", {
      botId,
    });
    expect(bot.modelId).toBe("second-model");
    expect(bot.modelCredentialId).toBe(second?.id);
    const name = settings.getByLabel("Name", { exact: true });
    const nameSaved = page.waitForResponse(
      (response) => response.url().includes("/rpc/bots/update") && response.ok(),
    );
    await name.fill("Builder");
    await name.blur();
    expect((await nameSaved).request().postDataJSON().json).toEqual({
      botId,
      name: "Builder",
      requirePrivate: true,
    });

    await page.reload();
    await page.locator("main").getByRole("button", { name: "Builder", exact: true }).click();
    await expect(model).toHaveAttribute("value", binding);
    const conflictedBinding = JSON.stringify(["openai-compatible", "second-model", first?.id]);
    await rpc(page, "models/connect", {
      provider: "openai-compatible",
      credentialId: first!.id,
      expectedRevision: first!.connectionRevision,
      baseUrl: alpha,
      modelId: "shared-model",
      enabledModelIds: ["shared-model", "second-model"],
    });
    const conflict = page.waitForResponse(
      (response) => response.url().includes("/rpc/bots/update") && response.status() === 409,
    );
    await selectModel(model, conflictedBinding);
    await conflict;
    const acceptConnection = settings.getByRole("button", {
      name: "Use updated connection",
      exact: true,
    });
    await expect(acceptConnection).toBeEnabled();
    const readAloud = settings.getByRole("switch", { name: "Read replies aloud", exact: true });
    const originalReadAloud = await readAloud.isChecked();
    await acceptConnection.scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, "a1-conflict-other-settings");
    const otherSave = page.waitForResponse(
      (response) => response.url().includes("/rpc/bots/update") && response.ok(),
    );
    await readAloud.click();
    const otherResponse = await otherSave;
    const otherPatch = otherResponse.request().postDataJSON().json;
    for (const key of [
      "modelProvider",
      "modelId",
      "modelCredentialId",
      "expectedRevision",
      "thinkingLevel",
    ])
      expect(otherPatch).not.toHaveProperty(key);
    expect(otherPatch.autoSpeak).toBe(!originalReadAloud);
    expect(await rpc(page, "bots/get", { botId })).toMatchObject({
      modelId: "second-model",
      modelCredentialId: second!.id,
      autoSpeak: !originalReadAloud,
    });
    await expect(model).toHaveAttribute("value", conflictedBinding);
    await expect(acceptConnection).toBeEnabled();
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    const expectedConflictError =
      "console.error: Failed to load resource: the server responded with a status of 409 (Conflict)";
    expect(errors.filter((error) => error === expectedConflictError)).toHaveLength(
      errors.includes(expectedConflictError) ? 1 : 0,
    );
    expect(
      errors.filter((error) => error !== expectedConflictError),
      "no unexpected browser errors during model configuration, conflict recovery and reload",
    ).toEqual([]);
  } finally {
    try {
      const title = await page.title().catch(() => "Page unavailable during cleanup");
      await testInfo
        .attach("a1-browser-health", {
          contentType: "application/json",
          body: Buffer.from(JSON.stringify({ url: page.url(), title, errors }, null, 2)),
        })
        .catch(() => undefined);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  }
});

test("custom model protocols save, reopen and preserve private headers", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const receivedHeaders: Array<{ project?: string; version?: string }> = [];
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/models")) {
      receivedHeaders.push({
        project:
          typeof request.headers["x-project"] === "string"
            ? request.headers["x-project"]
            : undefined,
        version:
          typeof request.headers["anthropic-version"] === "string"
            ? request.headers["anthropic-version"]
            : undefined,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ data: [{ id: "protocol-fixture-model" }, { id: "other-fixture-model" }] }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const stamp = Date.now();
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await signup(
      page,
      `model-protocol-${stamp}@example.test`,
      "password12",
      "Model protocol fixture",
    );
    await completeOnboarding(page);
    await openUserSettings(page, "models");
    await searchProviderCatalog(page, "openai-compatible");
    await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await page.getByLabel("OpenAI-compatible server URL").fill(baseUrl);
    await page.getByLabel("Model id", { exact: true }).fill("protocol-fixture-model");
    await page.getByText("API key", { exact: true }).click();
    await page.getByLabel("API key", { exact: true }).fill("synthetic-ui-connection-key");
    await page.getByText("Custom headers", { exact: true }).click();
    await page.getByRole("button", { name: "Add header", exact: true }).click();
    await page.getByLabel("Header name", { exact: true }).fill("X-Project");
    await page.getByLabel("Header value", { exact: true }).fill("en");
    const protocol = page.getByRole("combobox", { name: "API protocol", exact: true });
    await expect(protocol.locator("option")).toHaveText([
      "Chat Completions",
      "Responses",
      "Anthropic Messages",
    ]);
    let connectionId: string | undefined;
    for (const apiProtocol of ["chat-completions", "responses", "anthropic-messages"] as const) {
      await protocol.selectOption(apiProtocol);
      await page.getByRole("button", { name: "Find models", exact: true }).click();
      await expect(page.getByText("Found 2 models.", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByTestId("model-settings").getByRole("status")).toContainText(
        /Saved|Connected\. Pick a model/,
      );
      if (!connectionId) await page.getByText("Custom headers", { exact: true }).click();
      const credentials = await rpc<
        Array<{
          id: string;
          provider: string;
          baseUrl?: string;
          apiProtocol?: string;
          headerNames?: string[];
        }>
      >(page, "models/credentials", {});
      const saved = credentials.find(
        (entry) => entry.provider === "openai-compatible" && entry.baseUrl === baseUrl,
      );
      expect(saved).toMatchObject({ apiProtocol, headerNames: ["X-Project"] });
      expect(saved).not.toHaveProperty("headers");
      expect(saved).not.toHaveProperty("apiKey");
      if (connectionId) expect(saved?.id).toBe(connectionId);
      connectionId = saved!.id;
      await page.getByLabel("Connection", { exact: true }).selectOption(connectionId);
      await expect(protocol).toHaveValue(apiProtocol);
      await expect(page.getByLabel("Header value", { exact: true })).toHaveValue("");
      await page.getByLabel("OpenAI-compatible server URL").fill(`${baseUrl}/temporary`);
      await expect(page.getByLabel("Header name", { exact: true })).toHaveCount(0);
      await page.getByLabel("OpenAI-compatible server URL").fill(`${baseUrl}/`);
      await expect(page.getByLabel("Header name", { exact: true })).toHaveValue("X-Project");
      await expect(page.getByLabel("Header value", { exact: true })).toHaveValue("");
    }
    expect(receivedHeaders).toHaveLength(3);
    expect(receivedHeaders.map((headers) => headers.project)).toEqual(["en", "en", "en"]);
    expect(receivedHeaders[2]?.version).toBe("2023-06-01");
    await captureScreenshot(page, testInfo, "model-protocols-custom-connection");
    await page.getByRole("button", { name: "Close model settings", exact: true }).click();
    await openUserSettings(page, "models");
    await searchProviderCatalog(page, "openai-compatible");
    await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await page.getByLabel("Connection", { exact: true }).selectOption(connectionId!);
    await expect(protocol).toHaveValue("anthropic-messages");
    await page.getByText("Custom headers", { exact: true }).click();
    await expect(page.getByLabel("Header value", { exact: true })).toHaveValue("");
    await captureScreenshot(page, testInfo, "model-protocols-reopened-headers");
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

for (const width of [1280, 390]) {
  test(`per-model settings save, recover and reset on the selected connection at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await signup(
      page,
      `model-settings-${width}-${Date.now()}@example.test`,
      "password12",
      "Model Settings",
    );
    await completeOnboarding(page);
    type SavedConnection = {
      id: string;
      modelId?: string;
      thinkingLevel?: string;
      modelSettings?: Record<string, { maxTokens?: number; contextWindow?: number }>;
    };
    const connections: SavedConnection[] = [];
    for (const port of [8090, 8091]) {
      connections.push(
        await rpc<SavedConnection>(page, "models/connect", {
          provider: "openai-compatible",
          apiKey: "synthetic-offline-key",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          modelId: "model-a",
          enabledModelIds: ["model-a", "model-b"],
          reasoning: true,
          thinkingLevel: "low",
          maxTokens: 1024,
          contextWindow: 32000,
        }),
      );
    }
    if (width === 390)
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, "openai-compatible");
    await settings.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await settings.getByLabel("Connection", { exact: true }).selectOption(connections[0]!.id);
    await selectModel(
      settings.getByRole("button", { name: "Models from server", exact: true }),
      "model-b",
    );
    const panel = settings.getByTestId("model-settings-panel");
    await expect(panel.getByRole("heading", { name: /Limits/ })).toBeVisible();

    let fail = true;
    await page.route("**/rpc/models/saveModelSettings", async (route) => {
      if (!fail) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 503,
        json: {
          json: {
            defined: false,
            code: "SERVICE_UNAVAILABLE",
            status: 503,
            message: "Synthetic settings unavailable",
          },
        },
      });
    });
    const limit = panel.getByLabel("Maximum output tokens", { exact: true });
    const context = panel.getByLabel("Context limit", { exact: true });
    await limit.fill("2048");
    await limit.blur();
    await expect(panel.getByRole("alert")).toContainText("Synthetic settings unavailable");
    await expect(panel.getByLabel("Maximum output tokens", { exact: true })).toHaveValue("2048");
    await captureScreenshot(page, testInfo, `a1-model-draft-failure-${width}`);
    fail = false;
    const savedResponse = page.waitForResponse(
      (response) => response.url().includes("/rpc/models/saveModelSettings") && response.ok(),
    );
    await limit.focus();
    await limit.press("Enter");
    await savedResponse;
    await expect(panel.getByRole("status")).toHaveText("Saved");
    await expect(
      settings.getByRole("button", { name: "Models from server", exact: true }),
    ).toHaveAttribute("value", "model-b");
    await expect(panel.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
    await context.fill("64000");
    await context.blur();
    await expect(panel.getByRole("status")).toHaveText("Saved");
    const read = async () => rpc<SavedConnection[]>(page, "models/credentials", {});
    const stored = await read();
    expect(
      stored.find((entry) => entry.id === connections[0]!.id)?.modelSettings?.["model-b"],
    ).toMatchObject({ contextWindow: 64000, maxTokens: 2048 });
    expect(stored.find((entry) => entry.id === connections[0]!.id)?.modelId).toBe("model-a");
    expect(
      stored.find((entry) => entry.id === connections[0]!.id)?.modelSettings?.["model-a"],
    ).toBeUndefined();
    expect(stored.find((entry) => entry.id === connections[1]!.id)?.modelSettings).toBeUndefined();
    await captureScreenshot(page, testInfo, `a1-model-settings-saved-${width}`);
    await panel.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(panel.getByLabel("Maximum output tokens", { exact: true })).toHaveValue("");
    await expect(panel.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
    const reset = (await read()).find((entry) => entry.id === connections[0]!.id)!;
    expect(reset.modelSettings).toEqual({ "model-b": {} });
    expect(reset.modelId).toBe("model-a");
    await expect(
      settings.getByRole("button", { name: "Models from server", exact: true }),
    ).toHaveAttribute("value", "model-b");
    expect(reset.thinkingLevel).toBe("low");
    await expect(panel.getByLabel("Maximum output tokens", { exact: true })).toHaveAttribute(
      "placeholder",
      "4096",
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await captureScreenshot(page, testInfo, `a1-model-settings-reset-${width}`);
    await page.reload();
    if (width === 390)
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await openUserSettings(page, "models");
    await searchProviderCatalog(page, "openai-compatible");
    await page.getByRole("button", { name: /OpenAI-compatible/ }).click();
    await page.getByLabel("Connection", { exact: true }).selectOption(connections[0]!.id);
    await selectModel(
      page.getByRole("button", { name: "Models from server", exact: true }),
      "model-b",
    );
    await expect(panel.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
    await selectModel(
      settings.getByRole("button", { name: "Models from server", exact: true }),
      "model-a",
    );

    await expect(
      panel.getByRole("switch", { name: "Supports thinking", exact: true }),
    ).toBeChecked();
    if (width === 1280) {
      const capability = panel.getByRole("switch", { name: "Supports thinking", exact: true });
      await capability.click();
      await expect(capability).not.toBeChecked();
    } else await panel.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("Saved");
    await expect(
      settings.getByRole("combobox", { name: "Reasoning effort", exact: true }),
    ).toBeHidden();
    const connectionSave = page.waitForResponse(
      (response) => response.url().includes("/rpc/models/connect") && response.ok(),
    );
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await connectionSave;
    const reconnected = await read();
    expect(reconnected.find((entry) => entry.id === connections[0]!.id)?.thinkingLevel).toBe("low");
    expect(
      reconnected.find((entry) => entry.id === connections[0]!.id)?.modelSettings?.["model-b"],
    ).toEqual({});
    expect(
      reconnected.find((entry) => entry.id === connections[1]!.id)?.modelSettings,
    ).toBeUndefined();
    const capability = panel.getByRole("switch", { name: "Supports thinking", exact: true });
    await capability.click();
    await expect(capability).toBeChecked();
    await expect(panel.getByRole("status")).toHaveText("Saved");
    await expect(
      settings.getByRole("combobox", { name: "Reasoning effort", exact: true }),
    ).toHaveCount(0);
  });
}

test("checks a saved provider key without asking the user to re-enter it", async ({
  page,
}, testInfo) => {
  await signup(page, `catalog-key-${Date.now()}@example.test`, "password12", "Connection fixture");
  await completeOnboarding(page);
  const catalog = await rpc<Array<{ provider: string; id: string; catalogProbe?: boolean }>>(
    page,
    "models/list",
    {},
  );
  const model = catalog.find((entry) => entry.provider === "openai" && entry.catalogProbe);
  expect(model).toBeDefined();
  const saved = await rpc<ModelCredential>(page, "models/connect", {
    provider: "openai",
    apiKey: "fixture-saved-provider-key",
    modelId: model!.id,
  });
  const requests: unknown[] = [];
  await page.route("**/rpc/models/probeCatalog", async (route) => {
    requests.push(route.request().postDataJSON().json);
    await route.fulfill({ json: { json: { models: [model!.id] } } });
  });

  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "openai");
  await settings
    .getByRole("button")
    .filter({ has: page.getByText("OpenAI", { exact: true }) })
    .click();
  const input = await showReplacementKey(settings);
  const check = settings.getByRole("button", { name: "Check models", exact: true });
  await expect(input).toHaveValue("");
  await expect(check).toBeEnabled();
  await input.fill("short");
  await expect(settings.getByRole("button", { name: "Test API key", exact: true })).toBeDisabled();
  await input.clear();
  await check.click();
  await expect(settings.getByText("Chat was not tested.", { exact: false })).toBeVisible();
  expect(requests).toEqual([
    { provider: "openai", credentialId: saved.id, expectedRevision: saved.connectionRevision },
  ]);
  await expect(input).toHaveValue("");
  await captureScreenshot(page, testInfo, "a1-saved-api-key-catalog-check");
});

test("prioritizes automatically listed models with equal dates for a saved connection", async ({
  page,
}, testInfo) => {
  await signup(page, `listed-model-${Date.now()}@example.test`, "password12", "Connection fixture");
  await completeOnboarding(page);
  const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
  const openai = catalog.filter((entry) => entry.provider === "openai" && entry.catalogProbe);
  expect(openai.length).toBeGreaterThan(2);
  const [current, listed] = openai;
  await page.route("**/rpc/models/list", (route) =>
    route.fulfill({
      json: { json: catalog.map((entry) => ({ ...entry, releaseDate: undefined })) },
    }),
  );
  const discovered = "gpt-fixture-directory-model";
  const saved = await rpc<ModelCredential>(page, "models/connect", {
    provider: "openai",
    apiKey: "fixture-provider-key-for-order",
    modelId: current!.id,
  });
  let savedDiscovery = false;
  const tested: unknown[] = [];
  await page.route("**/rpc/models/probeInference", async (route) => {
    tested.push(route.request().postDataJSON().json);
    await route.fulfill({ json: { json: { status: "accepted" } } });
  });
  await page.route("**/rpc/models/credentials", async (route) => {
    const includeCatalog = route.request().postDataJSON()?.json?.includeProviderCatalog === true;
    const response = await route.fetch();
    const payload = (await response.json()) as { json: ModelCredential[] };
    const json = payload.json.map((credential) =>
      credential.id === saved.id
        ? {
            ...credential,
            providerCatalogInferenceProbe: "replacement" as const,
            ...(includeCatalog ? { providerListedModelIds: [listed!.id, discovered] } : {}),
            ...(savedDiscovery
              ? { modelId: discovered, savedProviderCatalogModelIds: [discovered] }
              : {}),
          }
        : credential,
    );
    await route.fulfill({ response, json: { json } });
  });

  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "openai");
  await settings
    .getByRole("button")
    .filter({ has: page.getByText("OpenAI", { exact: true }) })
    .click();
  const picker = settings.getByRole("button", { name: "Model to test", exact: true });
  await expect(picker).toHaveAttribute("value", current!.id);
  const savedOptions = await openTestModels(picker);
  await expect(savedOptions.locator("[data-model-id]").first()).toContainText(listed!.label);
  await captureScreenshot(page, testInfo, "a1-provider-listed-model-order");
  await page.keyboard.press("Escape");
  await expect(savedOptions).toBeHidden();
  const draft = await showReplacementKey(settings);
  await draft.fill("fixture-replacement");
  const draftOptions = await openTestModels(picker);
  await expect(draftOptions.locator("[data-model-id]").first()).toContainText(current!.label);
  await draftOptions.getByRole("textbox").fill(discovered);
  await expect(draftOptions.getByText("No matching models")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(draftOptions).toBeHidden();
  await draft.clear();
  await chooseTestModel(picker, discovered);
  await expect(picker).toHaveAttribute("value", discovered);
  const replacementKey = await showReplacementKey(settings);
  await replacementKey.fill("fixture-replacement");
  await expect(picker).toHaveAttribute("value", current!.id);
  const panel = settings.getByTestId("model-settings-panel");

  await panel.getByLabel("Maximum output tokens", { exact: true }).fill("512");
  const advancedWrite = page.waitForRequest("**/rpc/models/saveModelSettings");
  await panel.getByLabel("Maximum output tokens", { exact: true }).blur();
  expect((await advancedWrite).postDataJSON().json).toMatchObject({
    credentialId: saved.id,
    modelId: current!.id,
    settings: { maxTokens: 512 },
  });
  await expect(panel.getByRole("status")).toHaveText("Saved");
  await replacementKey.clear();
  await expect(picker).toHaveAttribute("value", discovered);
  await expect(settings.getByRole("button", { name: "Save limits", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "a1-discovered-api-key-model");
  const testModel = settings.getByRole("button", { name: "Test model", exact: true });
  await testModel.click();
  const accepted = settings
    .getByRole("status")
    .filter({ hasText: "The model accepted the test request." });
  await expect(accepted).toBeInViewport({ ratio: 0.98 });
  const expectedTarget = {
    provider: "openai",
    modelId: discovered,
    credentialId: saved.id,
    expectedRevision: saved.connectionRevision,
  };
  expect(tested).toEqual([expectedTarget]);
  await captureScreenshot(page, testInfo, "a1-discovered-model-accepted");
  savedDiscovery = true;
  await page.reload();
  const reloaded = await openUserSettings(page, "models");
  await reloaded.getByTestId("model-provider-openai").click();
  await expect(picker).toHaveAttribute("value", discovered);
  await (await showReplacementKey(settings)).fill("fixture-qualified-replacement");
  await expect(picker).toHaveAttribute("value", discovered);
  await expect(
    settings.getByText("Connecting sends one test request that may incur usage charges."),
  ).toBeVisible();
  await testModel.click();
  await expect(accepted).toBeInViewport({ ratio: 0.98 });
  expect(tested).toEqual([
    expectedTarget,
    { ...expectedTarget, apiKey: "fixture-qualified-replacement" },
  ]);
});

for (const notListed of [true, false]) {
  test(`retains a saved model that needs confirmation (${notListed ? "missing" : "listed"})`, async ({
    page,
  }, testInfo) => {
    await signup(
      page,
      `saved-directory-${notListed ? "missing" : "listed"}-${Date.now()}@example.test`,
      "password12",
      "Directory fixture",
    );
    await completeOnboarding(page);
    const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
    const bundled = catalog.find((entry) => entry.provider === "openai" && entry.catalogProbe)!;
    const modelId = "gpt-fixture-saved-directory-model";
    const saved = await rpc<ModelCredential>(page, "models/connect", {
      provider: "openai",
      apiKey: "fixture-saved-directory-key",
      modelId: bundled.id,
    });
    let choice: { modelId: string } | undefined;
    let listedAgain = !notListed;
    let failSettingsReadback = false;
    const fixtureMe = await rpc<Me>(page, "me", {});
    await page.route("**/rpc/me", (route) =>
      route.fulfill({
        json: {
          json: {
            ...fixtureMe,
            defaultProvider: "openai",
            defaultModel: choice?.modelId ?? bundled.id,
            defaultModelCredentialId: saved.id,
          },
        },
      }),
    );
    const storedConnections = await rpc<ModelCredential[]>(page, "models/credentials", {});
    await page.route("**/rpc/models/credentials", async (route) => {
      if (
        failSettingsReadback &&
        route.request().postDataJSON()?.json?.includeProviderCatalog === true
      ) {
        await route.abort("failed");
        return;
      }
      const json = storedConnections.map((item) =>
        item.id === saved.id
          ? {
              ...item,
              modelId: choice?.modelId ?? modelId,
              ...(!choice
                ? {
                    savedModelDirectory: {
                      confirmationRequired: true,
                      ...(!listedAgain ? { notListed: true } : {}),
                    },
                  }
                : {
                    savedProviderCatalogModelIds: [modelId],
                  }),
            }
          : item,
      );
      await route.fulfill({ json: { json } });
    });
    await stubSpaceDefault(page, () => ({
      provider: "openai",
      modelId: choice?.modelId ?? bundled.id,
    }));
    await page.route("**/rpc/models/setDefault", async (route) => {
      choice = route.request().postDataJSON().json;
      await route.fulfill({ json: { json: { ok: true } } });
    });
    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, "openai");
    await settings
      .getByRole("button")
      .filter({ has: page.getByText("OpenAI", { exact: true }) })
      .click();
    const picker = settings.getByRole("button", { name: "Model to test", exact: true });
    await expect(picker).toHaveAttribute("value", modelId);
    const message = notListed
      ? "This model is missing from the provider’s list. You can choose another model."
      : "Confirm this model for the current API key, or choose another.";
    await expect(settings.getByText(message, { exact: true })).toBeVisible();
    if (!notListed) {
      await page.route("**/rpc/models/probeCatalog", async (route) => {
        listedAgain = false;
        await route.fulfill({ json: { json: { models: [bundled.id], catalogUpdated: true } } });
      });
      await settings.getByRole("button", { name: "Check models", exact: true }).click();
      await expect(
        settings.getByRole("status").filter({ hasText: "missing from the provider’s list" }),
      ).toBeVisible();
      await page.unroute("**/rpc/models/probeCatalog");
    }
    if (!listedAgain) {
      if (notListed)
        await captureScreenshot(page, testInfo, "a1-saved-model-missing-from-directory");
      await chooseTestModel(picker, bundled.id);
      await expect(picker).toHaveAttribute("value", bundled.id);
      await chooseTestModel(picker, modelId);
      await page.route("**/rpc/models/probeCatalog", async (route) => {
        listedAgain = true;
        await route.fulfill({
          json: { json: { models: [bundled.id, modelId], catalogUpdated: true } },
        });
      });
      const checkModels = settings.getByRole("button", { name: "Check models", exact: true });
      if (notListed) {
        failSettingsReadback = true;
        await checkModels.click();
        const loadError = settings.getByRole("alert").filter({
          hasText: "Could not load model settings",
        });
        await expect(loadError).toBeInViewport({ ratio: 1 });
        await expect(settings.getByText("Chat was not tested.", { exact: false })).toHaveCount(0);
        await expect(picker).toHaveAttribute("value", modelId);
        await captureScreenshot(page, testInfo, "a1-model-catalog-refresh-failure");
        failSettingsReadback = false;
      }
      await checkModels.click();
      await expect(
        settings.getByText("Confirm this model for the current API key, or choose another.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(settings.getByText("Could not load model settings")).toHaveCount(0);
    }
    await chooseProviderModel(settings, modelId);
    await expect
      .poll(() => choice)
      .toMatchObject({
        provider: "openai",
        modelId,
        modelCredentialId: saved.id,
        expectedRevision: saved.connectionRevision,
      });
    expect(choice).not.toHaveProperty("updateThinkingLevelOnly");
    await expect(providerModel(settings, modelId)).toHaveAttribute("aria-pressed", "true");
    await expect(settings.getByText(message, { exact: true })).toHaveCount(0);
  });
}

for (const inferenceStatus of ["timeout", "accepted"] as const) {
  test(`checks the replacement key while connecting a model after ${inferenceStatus}`, async ({
    page,
  }, testInfo) => {
    await signup(
      page,
      `connect-model-check-${inferenceStatus}-${Date.now()}@example.test`,
      "password12",
      "Model fixture",
    );
    await completeOnboarding(page);
    const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
    const model = catalog.find((entry) => entry.provider === "openai" && entry.catalogProbe)!;
    const saved = await rpc<ModelCredential>(page, "models/connect", {
      provider: model.provider,
      apiKey: "fixture-existing-key",
      modelId: model.id,
    });
    await page.route("**/rpc/models/list", async (route) => {
      const response = await route.fetch();
      const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
      await route.fulfill({
        response,
        json: {
          json: json.map((entry) =>
            entry.id === model.id && entry.provider === model.provider
              ? { ...entry, inferenceProbe: true }
              : entry,
          ),
        },
      });
    });
    const attempts: unknown[] = [];
    let refuse = true;
    let releaseRejection!: () => void;
    const pendingRejection = new Promise<void>((resolve) => {
      releaseRejection = resolve;
    });
    let savedReplacement = false;
    await page.route("**/rpc/models/credentials", (route) =>
      savedReplacement
        ? route.fulfill({
            status: 503,
            json: { json: { code: "SERVICE_UNAVAILABLE", status: 503 } },
          })
        : route.continue(),
    );
    await page.route("**/rpc/models/connect", async (route) => {
      attempts.push(route.request().postDataJSON().json);
      if (refuse) {
        await pendingRejection;
        await route.fulfill({
          status: 400,
          json: {
            json: {
              defined: true,
              code: "BAD_REQUEST",
              status: 400,
              message: "The test rejected this key.",
              data: { inferenceStatus: "auth" },
            },
          },
        });
        return;
      }
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      const { json } = await response.json();
      savedReplacement = true;
      await route.fulfill({ response, json: { json: { ...json, inferenceStatus } } });
    });

    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, "openai");
    await settings
      .getByRole("button")
      .filter({ has: page.getByText("OpenAI", { exact: true }) })
      .click();
    const cost = settings.getByText(
      "Connecting sends one test request that may incur usage charges.",
    );
    await expect(cost).toHaveCount(0);
    const key = await showReplacementKey(settings);
    await key.fill("fixture-connect-replacement-key");
    const replace = settings.getByRole("button", { name: "Replace API key", exact: true });
    await replace.scrollIntoViewIfNeeded();
    await expect(cost).toBeInViewport({ ratio: 1 });
    if (inferenceStatus === "timeout")
      await captureScreenshot(page, testInfo, "a1-connection-test-usage");
    await replace.click();
    await expect(key).toBeDisabled();
    await expect(settings.getByRole("button", { name: "Test model", exact: true })).toBeDisabled();
    releaseRejection();
    await expect(
      settings.getByRole("alert").filter({ hasText: "rejected the API key" }),
    ).toBeVisible();
    await expect(key).toHaveValue("fixture-connect-replacement-key");
    expect(attempts).toEqual([
      expect.objectContaining({
        provider: model.provider,
        modelId: model.id,
        apiKey: "fixture-connect-replacement-key",
        credentialId: saved.id,
        expectedRevision: saved.connectionRevision,
        verifyInference: true,
      }),
    ]);
    const afterRejection = await rpc<ModelCredential[]>(page, "models/credentials", {});
    expect(afterRejection.find((entry) => entry.id === saved.id)?.connectionRevision).toBe(
      saved.connectionRevision,
    );

    refuse = false;
    await replace.click();
    await expect(
      settings.getByRole("status").filter({
        hasText:
          inferenceStatus === "timeout" ? "Saved. Your model provider took too long" : /^Saved\.$/,
      }),
    ).toBeInViewport({ ratio: 1 });
    await expect(
      settings.getByRole("alert").filter({ hasText: "Could not load model settings" }),
    ).toBeVisible();
    await expect(key).toHaveCount(0);
    await expect(cost).toHaveCount(0);
    expect(attempts).toHaveLength(2);
    const afterTimeout = await rpc<ModelCredential[]>(page, "models/credentials", {});
    expect(afterTimeout.find((entry) => entry.id === saved.id)?.connectionRevision).toBe(
      saved.connectionRevision! + 1,
    );
    if (inferenceStatus === "timeout")
      await captureScreenshot(page, testInfo, "a1-connection-test-saved-timeout");
  });
}

test("onboarding submits the exact draft directory model and preserves a rejected choice", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    await route.fulfill({
      response,
      json: { json: { ...body.json, needsModel: true } },
    });
  });
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: Array<{ provider: string }> };
    await route.fulfill({
      response,
      json: {
        json: json.map((entry) =>
          entry.provider === "openai" ? { ...entry, inferenceProbe: true } : entry,
        ),
      },
    });
  });

  await signup(
    page,
    `onboarding-directory-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  await page.getByRole("combobox", { name: "Provider" }).click();
  await page.getByRole("option", { name: "OpenAI", exact: true }).click();

  const modelId = "gpt-fixture-onboarding-directory";
  const draftKey = "fixture-onboarding-openai-key";
  const model = page.getByRole("button", { name: "Model", exact: true });
  await page.route("**/rpc/models/probeCatalog", (route) => {
    expect(route.request().postDataJSON().json).toEqual({ provider: "openai", apiKey: draftKey });
    return route.fulfill({ json: { json: { models: [modelId], draftModelIds: [modelId] } } });
  });
  await page.getByLabel("API key", { exact: true }).fill(draftKey);
  const testKey = page.getByRole("button", { name: "Test API key", exact: true });
  await testKey.click();
  await expect(testKey).toBeEnabled();
  await selectModel(model, modelId);
  await expect(model).toContainText(modelId);
  await expect(
    page.getByText("Connecting sends one test request that may incur usage charges."),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-onboarding-first-directory-model");
  await page.route("**/rpc/models/connect", (route) => {
    expect(route.request().postDataJSON().json).toMatchObject({
      provider: "openai",
      apiKey: draftKey,
      modelId,
      verifyInference: true,
    });
    return route.fulfill({
      status: 400,
      json: {
        json: {
          defined: true,
          code: "BAD_REQUEST",
          status: 400,
          message: "Could not check the model.",
          data: { inferenceStatus: "model" },
        },
      },
    });
  });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByText("This key cannot use the selected model.")).toBeVisible();
  await expect(page.getByLabel("API key", { exact: true })).toHaveValue(draftKey);
  await expect(model).toContainText(modelId);
});

test("onboarding reports a timed out model check after saving", async ({ page }, testInfo) => {
  let connects = 0;
  let releaseCheck!: () => void;
  const pendingCheck = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const { json } = await response.json();
    await route.fulfill({
      response,
      json: {
        json: connects === 0 ? { ...json, needsModel: true, defaultProvider: "openai" } : json,
      },
    });
  });
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
    await route.fulfill({
      response,
      json: {
        json: json.map((entry) =>
          entry.provider === "openai" && entry.catalogProbe
            ? { ...entry, inferenceProbe: true, thinkingLevels: ["off", "low", "medium"] }
            : entry,
        ),
      },
    });
  });
  await page.route("**/rpc/models/connect", async (route) => {
    connects += 1;
    expect(route.request().postDataJSON().json).toMatchObject({
      provider: "openai",
      apiKey: "fixture-onboarding-model-key",
      verifyInference: true,
    });
    await pendingCheck;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const { json } = await response.json();
    await route.fulfill({ response, json: { json: { ...json, inferenceStatus: "timeout" } } });
  });

  await signup(
    page,
    `onboard-model-check-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  await page.getByLabel("API key", { exact: true }).fill("fixture-onboarding-model-key");
  await expect(
    page.getByText("Connecting sends one test request that may incur usage charges."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("button", { name: "Model", exact: true })).toBeDisabled();
  await expect(page.getByRole("combobox", { name: "Thinking", exact: true })).toBeDisabled();
  releaseCheck();
  await expect(
    page.getByRole("status").filter({ hasText: "Saved. The model test timed out." }),
  ).toBeVisible();
  await expect(page.getByLabel("API key", { exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "a1-onboarding-model-check-saved-timeout");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await completeOnboarding(page);
  expect(connects).toBe(1);
});

test("keeps the compatible model draft fixed while onboarding saves it", async ({ page }) => {
  const baseUrl = "http://127.0.0.1:11434/v1";
  let connects = 0;
  let releaseSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const { json } = await response.json();
    await route.fulfill({
      response,
      json: {
        json:
          connects === 0
            ? { ...json, needsModel: true, defaultProvider: "openai-compatible" }
            : json,
      },
    });
  });
  await page.route("**/rpc/models/probeOpenAiCompatible", (route) =>
    route.fulfill({ json: { json: { models: ["fixture-compatible-discovered"] } } }),
  );
  await page.route("**/rpc/models/connect", async (route) => {
    connects += 1;
    const { json } = route.request().postDataJSON();
    expect(json).toMatchObject({
      provider: "openai-compatible",
      baseUrl,
      modelId: "fixture-compatible-custom",
      apiKey: "fixture-compatible-key",
    });
    expect(json).not.toHaveProperty("verifyInference");
    await pendingSave;
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.fulfill({ response });
  });
  await signup(
    page,
    `onboarding-compatible-${Date.now()}@example.test`,
    "password12",
    "Model fixture",
  );
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  const url = page.getByLabel("OpenAI-compatible server URL");
  await url.fill(baseUrl);
  await page
    .locator("summary")
    .filter({ hasText: /^API key$/ })
    .click();
  const key = page.getByLabel("API key", { exact: true });
  await key.fill("fixture-compatible-key");
  await page.getByRole("button", { name: "Find models" }).click();
  await page.getByRole("button", { name: "Models from server" }).click();
  await page.getByRole("button", { name: "Other model…" }).click();
  const model = page.getByLabel("Model id", { exact: true });
  await model.fill("fixture-compatible-custom");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(url).toBeDisabled();
  await expect(model).toBeDisabled();
  await expect(key).toBeDisabled();
  await expect(page.getByRole("button", { name: "Use a found model" })).toBeDisabled();
  releaseSave();
  await completeOnboarding(page);
  expect(connects).toBe(1);
});

for (const { provider, providerName, prefix, screenshot } of [
  {
    provider: "openai",
    providerName: "OpenAI",
    prefix: "gpt",
    screenshot: "a1-first-directory-model",
  },
  {
    provider: "xai",
    providerName: "xAI",
    prefix: "grok",
    screenshot: "a1-xai-first-directory-model",
  },
  {
    provider: "deepseek",
    providerName: "DeepSeek",
    prefix: "deepseek",
    screenshot: "a1-deepseek-first-directory-model",
  },
  {
    provider: "groq",
    providerName: "Groq",
    prefix: "fixture-vendor/chat",
    screenshot: "a1-groq-first-directory-model",
  },
  {
    provider: "anthropic",
    providerName: "Anthropic",
    prefix: "claude",
    screenshot: "a1-anthropic-first-directory-model",
  },
  {
    provider: "google",
    providerName: "Google",
    prefix: "gemini",
    screenshot: "a1-google-first-directory-model",
  },
  {
    provider: "openrouter",
    providerName: "OpenRouter",
    prefix: "fixture-vendor/chat",
    screenshot: "a1-openrouter-first-directory-model",
  },
]) {
  test(`selects and tests the ${providerName} directory model before the first API key save`, async ({
    page,
  }, testInfo) => {
    await signup(
      page,
      `first-model-${provider}-${Date.now()}@example.test`,
      "password12",
      "Model fixture",
    );
    await completeOnboarding(page);
    const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
    const base = catalog.find((entry) => entry.provider === provider && entry.catalogProbe)!;
    const modelId = `${prefix}-fixture-directory-choice`;
    const draftKey = `fixture-first-${provider}-key`;
    let draftModelIds = [modelId];
    await page.route("**/rpc/models/list", async (route) => {
      const response = await route.fetch();
      const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
      await route.fulfill({
        response,
        json: {
          json: json.map((entry) =>
            entry.id === base.id && entry.provider === base.provider
              ? { ...entry, inferenceProbe: true }
              : entry,
          ),
        },
      });
    });
    await page.route("**/rpc/models/probeCatalog", (route) => {
      const { apiKey } = route.request().postDataJSON().json;
      return route.fulfill({
        json: {
          json:
            apiKey === draftKey
              ? {
                  models: [base.id, ...draftModelIds],
                  ...(draftModelIds.length ? { draftModelIds } : {}),
                }
              : { models: [base.id] },
        },
      });
    });
    await page.route("**/rpc/models/probeInference", (route) =>
      route.fulfill({ json: { json: { status: "accepted" } } }),
    );
    await page.route("**/rpc/models/connect", (route) =>
      route.fulfill({
        status: 400,
        json: {
          json: {
            defined: true,
            code: "BAD_REQUEST",
            status: 400,
            message: "Could not check the model.",
            data: { inferenceStatus: "model" },
          },
        },
      }),
    );
    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, providerName);
    await settings
      .getByRole("button")
      .filter({ has: page.getByText(providerName, { exact: true }) })
      .click();
    const key = settings.getByLabel(/^(?:Or connect an )?API key$/);
    const picker = settings.getByRole("button", { name: "Model to test", exact: true });
    const testKey = settings.getByRole("button", { name: "Test API key", exact: true });
    await key.fill(draftKey);
    await testKey.click();
    await expect(testKey).toBeEnabled();
    await chooseTestModel(picker, modelId);
    await expect(picker).toHaveAttribute("value", modelId);
    if (provider === "xai") {
      await expect(settings.getByText(/Sign in with SuperGrok or X Premium, or paste/)).toHaveCount(
        0,
      );
    } else if (provider !== "anthropic") {
      await expect(
        settings.getByText(`Uses your ${providerName} API key`, { exact: false }),
      ).toBeVisible();
    }
    const connect = settings.getByRole("button", { name: "Connect", exact: true });
    for (const observed of [[`${prefix}-fixture-other-directory-choice`], []]) {
      draftModelIds = observed;
      await testKey.click();
      await expect(testKey).toBeEnabled();
      await expect(picker).toHaveAttribute("value", modelId);
      await expect(connect).toBeDisabled();
      await expect(
        settings.getByText("Confirm this model for the current API key, or choose another."),
      ).toBeVisible();
    }
    draftModelIds = [modelId];

    await key.fill(`fixture-different-${provider}-key`);
    const changed = await openTestModels(picker);
    const search = changed.getByRole("textbox");
    if (await search.isVisible()) await search.fill(modelId);
    await expect(providerModel(changed, modelId)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(changed).toBeHidden();
    await key.fill(draftKey);
    await testKey.click();
    await expect(testKey).toBeEnabled();
    await chooseTestModel(picker, modelId);
    const tested = page.waitForRequest("**/rpc/models/probeInference");
    await settings.getByRole("button", { name: "Test model", exact: true }).click();
    expect((await tested).postDataJSON().json).toEqual({
      provider: base.provider,
      apiKey: draftKey,
      modelId,
    });
    await expect(
      settings.getByRole("status").filter({ hasText: "accepted the test request" }),
    ).toBeVisible();
    await connect.evaluate((button) => button.scrollIntoView({ block: "center" }));
    const fee = settings.getByText(
      "Connecting sends one test request that may incur usage charges.",
    );
    await expect(fee).toBeInViewport({ ratio: 0.98 });
    await captureScreenshot(page, testInfo, screenshot);
    const saving = page.waitForRequest("**/rpc/models/connect");
    await connect.click();
    expect((await saving).postDataJSON().json).toMatchObject({
      provider: base.provider,
      apiKey: draftKey,
      modelId,
      verifyInference: true,
    });
    await expect(
      settings.getByRole("alert").filter({ hasText: "cannot use the selected model" }),
    ).toBeVisible();
    await expect(key).toHaveValue(draftKey);
    await expect(picker).toHaveAttribute("value", modelId);
  });
}

test("tests model access with the selected saved or draft API key", async ({ page }, testInfo) => {
  await signup(page, `model-access-${Date.now()}@example.test`, "password12", "Model fixture");
  await completeOnboarding(page);
  const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
  const model = catalog.find((entry) => entry.provider === "openai" && entry.catalogProbe)!;
  const saved = await rpc<ModelCredential>(page, "models/connect", {
    provider: model.provider,
    apiKey: "fixture-saved-inference-key",
    modelId: model.id,
  });
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
    await route.fulfill({
      response,
      json: {
        json: json.map((entry) =>
          entry.id === model.id && entry.provider === model.provider
            ? { ...entry, inferenceProbe: true }
            : entry,
        ),
      },
    });
  });
  const requests: unknown[] = [];
  let connectionChanged = false;
  await page.route("**/rpc/models/probeInference", async (route) => {
    const input = route.request().postDataJSON().json;
    requests.push(input);
    if (connectionChanged) {
      await route.fulfill({
        status: 409,
        json: {
          json: {
            defined: false,
            code: "CONFLICT",
            status: 409,
            message: "Model connection changed. Reload and try again.",
          },
        },
      });
      return;
    }
    await route.fulfill({ json: { json: { status: input.apiKey ? "auth" : "accepted" } } });
  });
  await page.route("**/rpc/models/probeCatalog", (route) =>
    route.fulfill({ json: { json: { models: [model.id] } } }),
  );

  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "openai");
  await settings
    .getByRole("button")
    .filter({ has: page.getByText("OpenAI", { exact: true }) })
    .click();
  await settings.getByRole("button", { name: "Check models", exact: true }).click();
  await expect(settings.getByText("Chat was not tested.", { exact: false })).toBeVisible();
  expect(requests).toEqual([]);

  const testModel = settings.getByRole("button", { name: "Test model", exact: true });
  await testModel.click();
  const accepted = settings.getByRole("status").filter({ hasText: "accepted the test request" });
  await expect(accepted).toBeInViewport({ ratio: 1 });
  expect(requests).toEqual([
    {
      provider: model.provider,
      modelId: model.id,
      credentialId: saved.id,
      expectedRevision: saved.connectionRevision,
    },
  ]);
  await captureScreenshot(page, testInfo, "a1-model-inference-accepted");

  connectionChanged = true;
  await testModel.click();
  await expect(
    settings.getByRole("alert").filter({
      hasText: "Model connection changed. Reload and try again.",
    }),
  ).toBeInViewport({ ratio: 1 });
  await expect(accepted).toHaveCount(0);
  connectionChanged = false;

  const draft = await showReplacementKey(settings);
  await draft.fill("fixture-draft-inference-key");
  await testModel.click();
  await expect(
    settings.getByRole("alert").filter({ hasText: "rejected the API key" }),
  ).toBeInViewport({ ratio: 1 });
  await expect(draft).toHaveValue("fixture-draft-inference-key");
  expect(requests[2]).toEqual({
    provider: model.provider,
    modelId: model.id,
    apiKey: "fixture-draft-inference-key",
  });

  await settings.getByTestId("settings-nav-general").click();
  await settings.getByTestId("ui-locale-select").click();
  await settings.getByRole("option", { name: "简体中文", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await settings.getByTestId("settings-nav-models").click();
  await settings.getByRole("button", { name: "添加提供方", exact: true }).click();
  await settings.getByPlaceholder("搜索提供方或模型").fill("openai");
  await settings
    .getByRole("button")
    .filter({ has: page.getByText("OpenAI", { exact: true }) })
    .click();
  const localizedTest = settings.getByRole("button", { name: "测试模型", exact: true });
  const localizedDraft = settings.getByLabel("替换 API 密钥", { exact: true });
  await expect(localizedDraft).toHaveCount(0);
  await localizedTest.click();
  await expect(
    settings.getByRole("status").filter({ hasText: "模型已接收测试请求。" }),
  ).toBeInViewport({
    ratio: 1,
  });

  connectionChanged = true;
  await localizedTest.click();
  await expect(
    settings.getByRole("alert").filter({ hasText: "模型连接已更改，请重新加载后重试。" }),
  ).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "a1-model-inference-connection-changed");

  connectionChanged = false;
  await settings.getByRole("button", { name: "替换", exact: true }).click();
  await localizedDraft.fill("fixture-draft-inference-key");
  await localizedTest.click();
  await expect(
    settings
      .getByRole("alert")
      .filter({ hasText: "你的模型提供商拒绝了 API 密钥。请检查连接设置。" }),
  ).toBeInViewport({ ratio: 1 });
});

for (const { provider, providerName, modelId, rejection, rejectionText, variant } of [
  {
    provider: "openrouter",
    providerName: "OpenRouter",
    modelId: "openai/gpt-oss-120b",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "openrouter",
    providerName: "OpenRouter",
    modelId: "anthropic/claude-sonnet-4.6",
    rejection: "spending",
    rejectionText: /spending limit/,
    variant: "Messages",
  },
  {
    provider: "groq",
    providerName: "Groq",
    modelId: "openai/gpt-oss-120b",
    rejection: "auth",
    rejectionText: /rejected the API key/,
  },
  {
    provider: "together",
    providerName: "Together",
    modelId: "openai/gpt-oss-120b",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "cerebras",
    providerName: "Cerebras",
    modelId: "qwen-3.8-27b",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "moonshotai",
    providerName: "Moonshot AI",
    modelId: "kimi-k3",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "moonshotai-cn",
    providerName: "Moonshot AI CN",
    modelId: "kimi-k3",
    rejection: "auth",
    rejectionText: /rejected the API key/,
  },
  {
    provider: "kimi-coding",
    providerName: "Kimi For Coding",
    modelId: "k3-256k",
    rejection: "spending",
    rejectionText: /spending limit/,
  },
  {
    provider: "minimax",
    providerName: "MiniMax",
    modelId: "MiniMax-M3",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "fireworks",
    providerName: "Fireworks",
    modelId: "accounts/fireworks/models/gpt-oss-120b",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "fireworks",
    providerName: "Fireworks",
    variant: "Chat",
    modelId: "accounts/fireworks/models/glm-5p3",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    modelId: "anthropic/claude-haiku-4.5",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "DeepSeek",
    modelId: "deepseek/deepseek-v4.1-flash",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "Gemini",
    modelId: "google/gemini-3.8-flash",
    rejection: "spending",
    rejectionText: /spending limit/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "GPT-4",
    modelId: "openai/gpt-4.1-mini",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "GPT-5",
    modelId: "openai/gpt-5.5",
    rejection: "spending",
    rejectionText: /spending limit/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "GPT-6",
    modelId: "openai/gpt-6.1-sol",
    rejection: "auth",
    rejectionText: /rejected the API key/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "GPT-6.1-Terra",
    modelId: "openai/gpt-6.1-terra",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "GPT-6.2",
    modelId: "openai/gpt-6.2-sol",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "vercel-ai-gateway",
    providerName: "Vercel AI Gateway",
    variant: "o-series",
    modelId: "openai/o4-mini",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "anthropic",
    providerName: "Anthropic",
    modelId: "claude-haiku-5-5",
    rejection: "model",
    rejectionText: /cannot use the selected model/,
  },
  {
    provider: "xai",
    providerName: "xAI",
    modelId: "grok-4.7",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "deepseek",
    providerName: "DeepSeek",
    modelId: "deepseek-flash",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
  {
    provider: "google",
    providerName: "Google",
    modelId: "gemini-3.8-flash",
    rejection: "credit",
    rejectionText: /billing settings and available credits/,
  },
] as const) {
  const testLabel = variant ? `${providerName} ${variant}` : providerName;
  const screenshotPrefix = variant ? `${provider}-${variant.toLowerCase()}` : provider;
  test(`offers the ${testLabel} model test and checks the replacement key before saving`, async ({
    page,
  }, testInfo) => {
    await signup(
      page,
      `provider-check-${screenshotPrefix}-${Date.now()}@example.test`,
      "password12",
      "Model fixture",
    );
    await completeOnboarding(page);
    const catalog = await rpc<ModelCatalogEntry[]>(page, "models/list", {});
    const model = catalog.find((entry) => entry.provider === provider && entry.id === modelId)!;
    const saved = await rpc<ModelCredential>(page, "models/connect", {
      provider: model.provider,
      apiKey: "fixture-gateway-saved-key",
      modelId: model.id,
    });
    await page.route("**/rpc/models/list", async (route) => {
      const response = await route.fetch();
      const { json } = (await response.json()) as { json: ModelCatalogEntry[] };
      await route.fulfill({
        response,
        json: {
          json: json.map((entry) =>
            entry.id === model.id && entry.provider === model.provider
              ? { ...entry, inferenceProbe: true }
              : entry,
          ),
        },
      });
    });
    await page.route("**/rpc/models/probeInference", (route) =>
      route.fulfill({ json: { json: { status: "accepted" } } }),
    );
    await page.route("**/rpc/models/connect", (route) =>
      route.fulfill({
        status: 400,
        json: {
          json: {
            defined: true,
            code: "BAD_REQUEST",
            status: 400,
            message: "Could not check the model.",
            data: { inferenceStatus: rejection },
          },
        },
      }),
    );

    // Let the overview defaults arrive while the provider detail is showing a test result.
    const thinkingRead = variant === "GPT-5" ? Promise.withResolvers<void>() : null;
    if (thinkingRead) {
      await page.route("**/rpc/models/thinkingDefaults", async (route) => {
        const response = await route.fetch();
        await thinkingRead.promise;
        await route.fulfill({ response });
      });
    }
    const settings = await openUserSettings(page, "models");
    await searchProviderCatalog(settings, providerName);
    await settings
      .getByRole("button")
      .filter({ has: page.getByText(providerName, { exact: true }) })
      .click();
    if (provider === "google" || provider === "anthropic") {
      await expect(
        settings.getByRole("button", { name: "Check models", exact: true }),
      ).toBeVisible();
    }
    const tested = page.waitForRequest("**/rpc/models/probeInference");
    await settings.getByRole("button", { name: "Test model", exact: true }).click();
    expect((await tested).postDataJSON().json).toEqual({
      provider: model.provider,
      modelId: model.id,
      credentialId: saved.id,
      expectedRevision: saved.connectionRevision,
    });
    const accepted = settings.getByRole("status").filter({ hasText: "accepted the test request" });
    try {
      await expect(accepted).toBeInViewport({ ratio: 0.98 });
      if (thinkingRead) {
        const defaultsResponse = page.waitForResponse("**/rpc/models/thinkingDefaults");
        thinkingRead.resolve();
        expect((await defaultsResponse).ok()).toBe(true);
        const viewport = page.viewportSize()!;
        await page.setViewportSize({ width: viewport.width, height: viewport.height - 80 });
        await expect(accepted).toBeInViewport({ ratio: 0.98 });
        await page.setViewportSize(viewport);
      }
    } finally {
      thinkingRead?.resolve();
    }
    await captureScreenshot(page, testInfo, `a1-${screenshotPrefix}-model-test-accepted`);

    const draft = await showReplacementKey(settings);
    const newKey = "fixture-gateway-replacement-key";
    await draft.fill(newKey);
    const submit = settings.getByRole("button", { name: "Replace API key", exact: true });
    await submit.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect(
      settings.getByText("Connecting sends one test request that may incur usage charges."),
    ).toBeInViewport({ ratio: 0.98 });
    const replacing = page.waitForRequest("**/rpc/models/connect");
    await submit.click();
    expect((await replacing).postDataJSON().json).toMatchObject({
      provider: model.provider,
      modelId: model.id,
      credentialId: saved.id,
      expectedRevision: saved.connectionRevision,
      apiKey: newKey,
      verifyInference: true,
    });
    const refusal = settings.getByRole("alert").filter({ hasText: rejectionText });
    await expect(refusal).toBeVisible();
    await expect(draft).toHaveValue(newKey);
    if (provider === "vercel-ai-gateway" && rejection === "credit") {
      await refusal.scrollIntoViewIfNeeded();
      await expect(refusal).toBeInViewport({ ratio: 0.98 });
      await captureScreenshot(page, testInfo, "a1-vercel-ai-gateway-model-billing-refusal");
    }
    if (thinkingRead) {
      await settings.getByRole("button", { name: "Back to models", exact: true }).click();
      await expect(settings.getByRole("combobox", { name: "Thinking", exact: true })).toBeVisible();
    }
  });
}
test("redesigned model settings save account and Space choices and provider limits", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `model-layout-${Date.now()}@example.test`,
    "password12",
    "Model settings fixture",
  );
  await completeOnboarding(page);
  const owner = await rpc<Me>(page, "me", {});
  await rpc(page, "spaces/rename", { spaceId: owner.spaceId, name: "验收空间" });
  const first = await rpc<ModelCredential>(page, "models/connect", {
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:19451/v1",
    modelId: "fixture-model-a",
    enabledModelIds: ["fixture-model-a", "fixture-model-b"],
    reasoning: true,
    apiKey: "fake-layout-key",
  });
  await rpc(page, "models/saveModelSettings", {
    credentialId: first.id,
    modelId: "fixture-model-b",
    settings: { reasoning: true },
  });
  const follower = await rpc<{ id: string }>(page, "spaces/create", { name: "Follower fixture" });
  const followRpc = async <T>(procedure: string, body: unknown = {}): Promise<T> => {
    const response = await page.request.post(`/rpc/${procedure}`, {
      headers: { "x-rakazo-space-id": follower.id },
      data: { json: body },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).json;
  };
  const second = await followRpc<ModelCredential>("models/connect", {
    provider: first.provider,
    baseUrl: "http://127.0.0.1:19452/v1",
    modelId: "fixture-model-b",
    enabledModelIds: ["fixture-model-b"],
    apiKey: "fake-follower-layout-key",
  });
  // The account currently has two matching options but only one verified binding in each Space.
  await page.reload();
  const settings = await openUserSettings(page, "models");
  const main = settings.getByTestId("model-settings");
  const provider = main.getByTestId("model-provider-openai-compatible");
  const onlyHere = main.getByRole("switch", { name: "Only this space" });
  const back = settings.getByRole("button", { name: "Back to models", exact: true });
  const modelA = providerModel(main, "fixture-model-a");
  const modelB = providerModel(main, "fixture-model-b");
  await expect(onlyHere).not.toBeChecked();
  await expect(provider).toContainText("Using fixture-model-a");
  await expect(settings.getByRole("heading", { name: "Models", exact: true })).toHaveCSS(
    "font-size",
    "24px",
  );
  await expect(main.getByRole("button", { name: "Default model", exact: true })).toBeVisible();
  await provider.click();
  await expect(settings.getByRole("heading", { name: "OpenAI-compatible", exact: true })).toHaveCSS(
    "font-size",
    "18px",
  );
  await expect(modelA).toHaveAttribute("aria-pressed", "true");
  await expect(main.getByText(/Use this model|Save limits|Active model/)).toHaveCount(0);
  await modelB.click();
  const accountConfirmation = page.getByRole("alertdialog", { name: "Change my default model?" });
  await expect(accountConfirmation).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-settings-account-confirm");
  await accountConfirmation.getByRole("button", { name: "Change", exact: true }).click();
  await expect(modelB).toHaveAttribute("aria-pressed", "true");
  await back.click();
  await expect(provider).toContainText("Using fixture-model-b");
  await expect(onlyHere).not.toBeChecked();
  await expect
    .poll(() => rpc<Me>(page, "me", {}))
    .toMatchObject({
      spaceId: owner.spaceId,
      defaultModel: "fixture-model-b",
      defaultModelCredentialId: first.id,
    });
  await expect
    .poll(() => followRpc<Me>("me"))
    .toMatchObject({
      defaultModel: "fixture-model-b",
      defaultModelCredentialId: second.id,
    });

  await onlyHere.click();
  await expect(onlyHere).toBeChecked();
  await provider.click();
  await modelA.click();
  await expect(modelA).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect
    .poll(() => rpc<Me>(page, "me", {}))
    .toMatchObject({ defaultModel: "fixture-model-a" });
  await expect.poll(() => followRpc<Me>("me")).toMatchObject({ defaultModel: "fixture-model-b" });
  await back.click();

  await main.getByRole("combobox", { name: "Thinking", exact: true }).selectOption("high");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect
    .poll(() => rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {}))
    .toMatchObject({ effective: { level: "high", source: "space" } });
  await expect
    .poll(() => followRpc<ThinkingDefaults>("models/thinkingDefaults"))
    .toMatchObject({ effective: { level: null } });
  await captureScreenshot(page, testInfo, "a1-model-settings-space-override");

  await onlyHere.click();
  await expect(onlyHere).not.toBeChecked();
  await expect(provider).toContainText("Using fixture-model-b");
  await expect
    .poll(() => rpc<Me>(page, "me", {}))
    .toMatchObject({
      defaultModel: "fixture-model-b",
      defaultModelCredentialId: first.id,
      defaultModelUnavailable: null,
    });
  await expect.poll(() => followRpc<Me>("me")).toMatchObject({ defaultModel: "fixture-model-b" });
  await page.reload();
  await openUserSettings(page, "models");
  await expect(onlyHere).not.toBeChecked();
  await expect(provider).toContainText("Using fixture-model-b");

  await onlyHere.click();
  await expect(onlyHere).toBeChecked();
  await provider.click();
  await modelA.click();
  await expect(modelA).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await openUserSettings(page, "models");

  await provider.click();
  const detail = main.getByTestId("model-settings-panel");
  await expect(detail).toBeVisible();
  const output = detail.getByRole("spinbutton", { name: "Maximum output tokens" });
  await output.fill("999999");
  await output.blur();
  await expect(detail.getByRole("alert")).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-settings-limit-error");
  expect(
    (await rpc<ModelCredential[]>(page, "models/credentials", {})).find(({ id }) => id === first.id)
      ?.modelSettings?.["fixture-model-a"]?.maxTokens,
  ).toBeUndefined();
  await output.fill("2048");
  await output.press("Tab");
  await expect(detail.getByRole("status")).toHaveText("Saved");
  await captureScreenshot(page, testInfo, "a1-model-settings-limit-saved");
  const readOutputLimit = async () =>
    (await rpc<ModelCredential[]>(page, "models/credentials", {})).find(({ id }) => id === first.id)
      ?.modelSettings?.["fixture-model-a"]?.maxTokens;
  expect(await readOutputLimit()).toBe(2048);
  await page.reload();
  const reopened = await openUserSettings(page, "models");
  await reopened.getByRole("button", { name: /^openai-compatible/i }).click();
  await expect(output).toHaveValue("2048");
  await detail.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(output).toHaveValue("");
  expect(await readOutputLimit()).toBeUndefined();
  await captureScreenshot(page, testInfo, "a1-model-settings-limit-restored");

  const botId = await activeBotId(page);
  await rpc(page, "bots/update", {
    botId,
    modelProvider: first.provider,
    modelId: "fixture-model-a",
    modelCredentialId: first.id,
    expectedRevision: (await rpc<ModelCredential[]>(page, "models/credentials", {})).find(
      ({ id }) => id === first.id,
    )?.connectionRevision,
  });
  await page.keyboard.press("Escape");
  await expect(provider).toBeVisible();
  await main.getByRole("button", { name: "Add provider", exact: true }).click();
  await main.getByRole("textbox", { name: "Search providers or models" }).fill("scripted");
  await main.getByRole("button", { name: /^Scripted/ }).click();
  await main.getByLabel("API key", { exact: true }).fill("fake-layout-scripted-key");
  await main.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(main.getByRole("status")).toContainText(
    "Connected. Pick a model to set as default.",
  );
  await expect(main.getByRole("button", { name: /^Scripted runtime/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-settings-connected");
  await back.click();
  await expect(main.getByTestId("model-provider-scripted")).toContainText("Using Scripted runtime");
  await expect(main.getByRole("combobox", { name: "Thinking", exact: true })).toBeVisible();
  await expect(onlyHere).toBeChecked();
  await expect.poll(() => followRpc<Me>("me")).toMatchObject({ defaultModel: "fixture-model-b" });
  await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
  await page.reload();
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByTestId("settings-nav-models").click();
  await expect(main.getByRole("switch", { name: "仅此空间" })).toBeChecked();
  await expect(settings.getByTestId("settings-space")).toHaveAccessibleName("空间");
  await expect(main.getByRole("heading", { name: "默认设置" })).toBeVisible();
  await expect(main.getByTestId("model-provider-scripted")).toContainText(
    "正在使用 Scripted runtime",
  );
  const sections = main.getByRole("region");
  await expect(sections.first()).toHaveAccessibleName("默认设置");
  await expect(main.getByRole("region", { name: "已连接" })).toContainText("Scripted runtime");
  await expect(main.getByRole("button", { name: "添加提供方" })).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-settings-scope-zh");
  await provider.click();
  await expect(detail.getByRole("heading", { name: /限额/ })).toBeVisible();
  await expect(modelA).toBeVisible();
  await expect(modelB).toBeVisible();
  await main.getByRole("button", { name: "断开", exact: true }).click();
  const disconnect = page.getByRole("alertdialog");
  await expect(disconnect).toContainText("Chief");
  await expect(disconnect.getByRole("button", { name: "断开", exact: true })).toBeDisabled();
  await captureScreenshot(page, testInfo, "a1-model-settings-disconnect-blocked-zh");
  await disconnect.getByRole("button", { name: "取消", exact: true }).click();
  await settings.getByRole("button", { name: "返回模型", exact: true }).click();
  const spaceOnly = main.getByRole("switch", { name: "仅此空间" });
  await spaceOnly.click();
  await expect(spaceOnly).not.toBeChecked();
  await expect(provider).toContainText("正在使用 fixture-model-b");
  const thinking = main.getByRole("combobox", { name: "思考", exact: true });
  await expect(thinking.locator("option[value=high]")).toHaveText("高");
  await page.mouse.move(1200, 155);
  await captureScreenshot(page, testInfo, "a1-model-settings-defaults-zh");
  await provider.click();
  await expect(modelB).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(1200, 155);
  await captureScreenshot(page, testInfo, "a1-model-settings-provider-detail-zh");
  await settings.getByRole("button", { name: "返回模型", exact: true }).click();
  await expect(thinking.locator("option[value=low]")).toHaveText("低");
  await thinking.selectOption("high");
  const confirmation = page.getByRole("alertdialog", { name: "更改我的默认思考级别？" });
  await expect(confirmation.getByText("高", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-model-settings-thinking-confirm-zh");
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();

  await main.getByRole("button", { name: "添加提供方" }).click();
  const search = main.getByRole("textbox", { name: "搜索提供方或模型" });
  const scroll = main.getByTestId("model-settings-scroll");
  const title = settings.getByRole("heading", { name: "添加提供方", exact: true });
  const header = title.locator("../..");
  const searchBar = search.locator("../..");
  await expect(title).toHaveCSS("font-size", "18px");
  await expect(header).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
  await expect(searchBar).toHaveCSS("border-bottom-width", "1px");
  await search.blur();
  await page.mouse.move(1200, 155);
  const before = { title: await title.boundingBox(), search: await search.boundingBox() };
  await scroll.evaluate((element) => {
    element.scrollTop = 400;
  });
  await expect(header).not.toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
  expect(await title.boundingBox()).toEqual(before.title);
  expect(await search.boundingBox()).toEqual(before.search);
  await expect(searchBar).toHaveCSS("position", "sticky");
  await captureScreenshot(page, testInfo, "a1-model-settings-add-scrolled-zh");
  await search.fill("Amazon");
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(header).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
  await expect(main.getByTestId("model-provider-amazon-bedrock")).toBeVisible();
  await expect(main.getByTestId("model-provider-scripted")).toHaveCount(0);
});

test("settings offers OpenCode Go device-code subscription sign-in alongside API key", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await page.route("**/rpc/models/beginOAuth", (route) =>
    route.fulfill({
      json: {
        json: {
          provider: "opencode-go",
          loginId: "fixture-opencode-go-login",
          mode: "device-code",
          verificationUri:
            "https://opencode.ai/console/device?user_code=FAKE-OCGO&client_id=opencode-cli",
          userCode: "FAKE-OCGO",
          expiresInSeconds: 600,
        },
      },
    }),
  );
  await page.route("**/rpc/models/completeOAuth", (route) =>
    route.fulfill({ json: { json: { status: "pending" } } }),
  );
  await page.route("**/rpc/models/cancelOAuth", (route) =>
    route.fulfill({ json: { json: { ok: true } } }),
  );

  await signup(
    page,
    `opencode-go-oauth-${Date.now()}@example.test`,
    "password12",
    "OpenCode Go fixture",
  );
  await completeOnboarding(page);
  const settings = await openUserSettings(page, "models");
  await searchProviderCatalog(settings, "OpenCode Go");
  const goRow = settings.getByTestId("model-provider-opencode-go");
  await expect(goRow).toBeVisible();
  await expect(goRow).toContainText("Sign in");
  await goRow.click();
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const testModels = await openTestModels(
    settings.getByRole("button", { name: "Model to test", exact: true }),
  );
  await expect(testModels.getByRole("textbox")).toBeVisible();
  await expect(testModels).toBeInViewport({ ratio: 0.99 });
  await captureScreenshot(page, testInfo, "a1-opencode-go-test-models");
  await page.keyboard.press("Escape");
  await expect(testModels).toBeHidden();
  if (originalSize) await page.setViewportSize(originalSize);

  const signInButton = settings.getByRole("button", {
    name: "Sign in with OpenCode Go",
    exact: true,
  });
  await expect(signInButton).toBeVisible();
  await expect(settings.getByLabel("Or connect an API key", { exact: true })).toBeVisible();

  const started = page.waitForRequest("**/rpc/models/beginOAuth");
  await signInButton.click();
  expect((await started).postDataJSON().json).toMatchObject({ provider: "opencode-go" });

  await expect(settings.getByText("FAKE-OCGO", { exact: true })).toBeVisible();
  await expect(
    settings.locator(
      'a[href="https://opencode.ai/console/device?user_code=FAKE-OCGO&client_id=opencode-cli"]',
    ),
  ).toBeVisible();
  await expect(settings.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "a1-opencode-go-oauth-device-code");

  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(signInButton).toBeVisible();
});
