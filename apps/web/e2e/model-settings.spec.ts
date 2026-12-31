import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  ApprovalModelSettings,
  Me,
  ModelCredential,
  ThinkingDefaults,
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

async function showReplacementKey(target: Page | Locator) {
  const input = target.getByLabel("Replace API key", { exact: true });
  if (!(await input.isVisible()))
    await target.getByRole("button", { name: "Replace", exact: true }).click();
  return input;
}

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
