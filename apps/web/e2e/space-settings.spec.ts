import { randomUUID } from "node:crypto";
import type { Page, Request } from "@playwright/test";
import { errors, expect, test } from "@playwright/test";
import type {
  ActionApprovalRule,
  Bot,
  BotAudience,
  Me,
  ModelCredential,
  ModelDefaults,
  ReadAloudSettings,
  Space,
  SpaceNavigation,
  ThinkingDefaults,
  ThreadSnapshot,
  VoiceDefaults,
} from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openNewSpace,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

test.describe.configure({ mode: "parallel" });

// Joining or switching spaces can replace the document while storage is being read.
async function waitForSpace(page: Page, expected: string) {
  await page.waitForFunction(
    (spaceId) => localStorage.getItem("rakazo:space-id") === spaceId,
    expected,
  );
}

test("the Space owner can enable and revoke website access", async ({ page }, testInfo) => {
  await signup(page, `website-access-${Date.now()}@example.test`, "password12", "Website Access");
  await completeOnboarding(page);
  const settings = await openUserSettings(page);
  await settings.getByTestId("ui-appearance-light").click();
  await settings.getByTestId("settings-nav-confirmations").click();
  const toggle = settings.getByRole("switch", {
    name: "Allow access to all websites",
  });
  const risk = settings.getByText(
    "Websites can trick Bots into sending information to other sites.",
  );
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(risk).toBeHidden();
  await captureScreenshot(page, testInfo, "space-website-access-off");
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(risk).toBeVisible();
  await captureScreenshot(page, testInfo, "space-website-access-light");

  await settings.getByTestId("settings-nav-general").click();
  await settings.getByTestId("ui-appearance-dark").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await settings.getByTestId("settings-nav-confirmations").click();
  await expect(toggle).toBeChecked();
  await expect(risk).toBeVisible();
  await captureScreenshot(page, testInfo, "space-website-access-dark");
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(risk).toBeHidden();
  const navigation = await rpc<SpaceNavigation>(page, "spaces/list", {});
  expect(navigation.spaces.find(({ id }) => id === navigation.current.id)?.websiteAccess).toEqual({
    allowAllWebsites: false,
    revision: 2,
  });
});

test("personal model defaults use each Space's connection and keep explicit overrides", async ({
  page,
}, testInfo) => {
  await signup(page, `model-default-${Date.now()}@example.test`, "password12", "Model Defaults");
  await completeOnboarding(page);
  const personal = await rpc<Me>(page, "me", {});
  const lab = await rpc<Space>(page, "spaces/create", { name: "Model Lab" });
  const choice = { provider: "openai-compatible", modelId: "first-model" };
  const nextChoice = { ...choice, modelId: "another-model" };
  const connect = (spaceId: string, data: typeof choice, port: number) =>
    inSpace<ModelCredential>(page, spaceId, "models/connect", {
      ...data,
      reasoning: true,
      apiKey: "fake-offline-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
  const first = await connect(personal.spaceId, choice, 8090);
  await connect(personal.spaceId, nextChoice, 8091);
  await page.reload();
  const settings = await openUserSettings(page, "models");
  const defaults = settings.getByRole("region", { name: "Default settings" });
  const provider = settings.getByTestId("model-provider-openai-compatible");
  const override = defaults.getByRole("switch", { name: "Only this space", exact: true });
  const confirm = page.getByRole("alertdialog", { name: "Change my default model?" });
  const choose = async (modelId: string) => {
    if (await provider.isVisible()) await provider.click();
    await settings
      .getByRole("combobox", { name: "Connection", exact: true })
      .selectOption(first.id);
    await settings.getByRole("button", { name: modelId, exact: true }).click();
  };

  await expect(provider).toContainText(`Using ${nextChoice.modelId}`);
  await choose(choice.modelId);
  await expect(confirm).toContainText("Model Lab");
  await captureScreenshot(page, testInfo, "space-model-default-confirm");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await rpc<ModelDefaults>(page, "models/defaults", {})).toMatchObject({
    account: { revision: 0, value: null },
  });

  await choose(choice.modelId);
  await confirm.getByRole("button", { name: "Change", exact: true }).click();
  await expect(settings.getByRole("button", { name: choice.modelId, exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await settings.getByRole("button", { name: "Back to models" }).click();
  await expect(provider).toContainText(`Using ${choice.modelId}`);
  await expect(override).not.toBeChecked();
  await expect
    .poll(() => inSpace<Me>(page, personal.spaceId, "me"))
    .toMatchObject({
      defaultModel: choice.modelId,
      defaultModelCredentialId: first.id,
    });
  expect(await inSpace<Me>(page, lab.id, "me")).toMatchObject({
    defaultModel: null,
    defaultModelCredentialId: null,
    defaultModelUnavailable: "missing",
  });

  const savedThinking = await rpc<{ ok: boolean }>(page, "models/setDefault", {
    provider: choice.provider,
    modelId: choice.modelId,
    modelCredentialId: first.id,
    expectedRevision: first.connectionRevision,
    thinkingLevel: "low",
    updateThinkingLevelOnly: true,
  });
  expect(savedThinking.ok).toBe(true);
  expect(await rpc<ModelDefaults>(page, "models/defaults", {})).toMatchObject({
    space: { revision: 0, value: false },
    effective: { source: "account", choice },
  });
  expect(await rpc<ModelCredential[]>(page, "models/credentials", {})).toContainEqual(
    expect.objectContaining({ id: first.id, thinkingLevel: "low", isDefault: true }),
  );

  const local = await connect(lab.id, choice, 8092);
  expect(await inSpace<Me>(page, lab.id, "me")).toMatchObject({
    defaultModel: choice.modelId,
    defaultModelCredentialId: local.id,
  });
  await override.click();
  await expect(override).toBeChecked();
  await expect(override).toBeEnabled();
  await captureScreenshot(page, testInfo, "space-model-default-override");
  const alternate = await connect(lab.id, nextChoice, 8093);
  const snapshot = await inSpace<ModelDefaults>(page, lab.id, "models/defaults");
  expect(
    await inSpace(page, lab.id, "models/setAccountDefault", {
      ...nextChoice,
      modelCredentialId: alternate.id,
      expectedRevision: alternate.connectionRevision,
      expectedAccountRevision: snapshot.account.revision,
      expectedSpaceRevision: snapshot.space.revision,
      followingSpaceIds: snapshot.followingSpaces.map((space) => space.id),
      clientNonce: crypto.randomUUID(),
    }),
  ).toMatchObject({ status: "updated" });
  expect(await inSpace<Me>(page, personal.spaceId, "me")).toMatchObject({
    defaultModelCredentialId: first.id,
  });
  // Reload the other Space's account revision before editing.
  await page.reload();
  await openUserSettings(page, "models");
  await override.click();
  await expect(override).not.toBeChecked();
  await expect(provider).toContainText(`Using ${nextChoice.modelId}`);
  expect(await inSpace<Me>(page, personal.spaceId, "me")).toMatchObject({
    defaultModel: nextChoice.modelId,
    defaultModelUnavailable: null,
  });
});

test("personal thinking applies only to the matching model and preserves Space overrides", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `thinking-default-${Date.now()}@example.test`,
    "password12",
    "Thinking Defaults",
  );
  await completeOnboarding(page);
  const personal = await rpc<Me>(page, "me", {});
  const lab = await rpc<Space>(page, "spaces/create", { name: "Thinking Lab" });
  const choice = { provider: "openai-compatible", modelId: "reasoning-fixture" };
  const connect = (spaceId: string, port: number, reasoning: boolean) =>
    inSpace<ModelCredential>(page, spaceId, "models/connect", {
      ...choice,
      reasoning,
      apiKey: "fake-offline-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
  const connection = await connect(personal.spaceId, 8090, true);
  await connect(lab.id, 8091, false);
  await page.reload();
  const settings = await openUserSettings(page, "models");
  const defaults = settings.getByRole("region", { name: "Default settings" });
  const thinking = defaults.getByRole("combobox", { name: "Thinking", exact: true });
  const override = defaults.getByRole("switch", { name: "Only this space", exact: true });
  const dialog = page.getByRole("alertdialog", { name: "Change my default thinking level?" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });

  await expect(thinking).toHaveValue("");
  await thinking.selectOption("high");
  await expect(dialog).toContainText("Thinking Lab");
  await captureScreenshot(page, testInfo, "space-thinking-default-confirm");
  await button("Cancel").click();
  expect(await rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {})).toMatchObject({
    account: { value: null, revision: 0 },
  });

  await thinking.selectOption("high");
  await button("Change").click();
  await expect(thinking).toHaveValue("high");
  expect(await inSpace<ThinkingDefaults>(page, lab.id, "models/thinkingDefaults")).toMatchObject({
    binding: { model: choice },
    effective: { level: null, source: "system", unsupported: true },
  });

  await override.click();
  await expect(override).toBeChecked();
  await expect(thinking).toHaveValue("high");
  await captureScreenshot(page, testInfo, "space-thinking-default-override");

  const snapshot = await rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {});
  expect(
    await rpc(page, "models/updateThinkingDefaults", {
      scope: "account",
      level: "low",
      expectedRevision: snapshot.account.revision,
      binding: snapshot.binding,
      followingSpaceIds: snapshot.followingSpaces.map((space) => space.id),
      clientNonce: crypto.randomUUID(),
    }),
  ).toMatchObject({
    status: "updated",
    settings: { effective: { level: "high", source: "space" } },
  });
  await override.click();
  await expect(override).not.toBeChecked();
  await expect(thinking).toHaveValue("low");

  await override.click();
  await expect(override).toBeChecked();
  await inSpace(page, personal.spaceId, "models/connect", {
    ...choice,
    credentialId: connection.id,
    expectedRevision: connection.connectionRevision,
    reasoning: false,
    baseUrl: "http://127.0.0.1:8090/v1",
  });
  await page.reload();
  await openUserSettings(page, "models");
  await expect(thinking).toHaveCount(0);
  await expect(defaults.getByText("Thinking level is unavailable for this model.")).toBeVisible();
  expect(await rpc<ThinkingDefaults>(page, "models/thinkingDefaults", {})).toMatchObject({
    space: { value: { model: choice, mode: "fixed", level: "low" } },
    effective: { level: null, source: "system", unsupported: true },
  });
});

test("uses personal voice defaults for new playback and keeps Space and Bot choices", async ({
  page,
}, testInfo) => {
  await signup(page, `voice-default-${Date.now()}@example.test`, "password12", "Voice Settings");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const second = await rpc<Space>(page, "spaces/create", { name: "Voice Lab" });
  await rpc(page, "voice/connect", { provider: "scripted", apiKey: "offline-voice-key" });
  const statusRoute = "**/rpc/voice/status";
  await page.route(statusRoute, (route) =>
    route.fulfill({
      json: {
        json: {
          configured: true,
          ready: false,
          transcribe: true,
          provider: "scripted",
          voiceId: "",
        },
      },
    }),
  );
  await openUserSettings(page, "voice");
  const defaults = page.getByRole("region", { name: "Voice defaults" });
  const account = defaults.getByLabel("My default voice");
  const override = defaults.getByRole("switch", { name: "Override voice in this Space" });
  const prepare = (botId?: string) =>
    rpc(page, "voice/prepare", { text: "A new playback.", botId });
  const dialog = page.getByRole("alertdialog", { name: "Change my default voice?" });
  await expect(account).toHaveValue("");
  await account.selectOption({ label: "Scripted Ember" });
  await expect(dialog).toContainText("Voice Lab");
  await captureScreenshot(page, testInfo, "space-voice-default-confirm");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(account).toHaveValue("");
  expect(await prepare()).toMatchObject({ ready: true, voice: { voiceId: "alloy-test" } });
  await account.selectOption({ label: "Scripted Ember" });
  const snapshot = await rpc<VoiceDefaults>(page, "voice/defaults", {});
  expect(
    await rpc(page, "voice/updateDefaults", {
      scope: "account",
      value: { provider: "scripted", voiceId: "alloy-test" },
      expectedRevision: snapshot.account.revision,
      followingSpaceIds: snapshot.followingSpaces.map(({ id }) => id),
      clientNonce: "updated-from-another-client",
    }),
  ).toMatchObject({ status: "updated" });
  await page.unroute(statusRoute);
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(account).toHaveValue("voice:alloy-test");
  await expect(defaults.getByRole("alert")).toContainText("Settings changed elsewhere.");
  await account.selectOption({ label: "Scripted Ember" });
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(account).toHaveValue("voice:ember-test");
  await expect(defaults.getByText("My default", { exact: true })).toBeVisible();
  expect(await prepare()).toMatchObject({ ready: true, voice: { voiceId: "ember-test" } });
  expect(
    await inSpace(page, second.id, "voice/prepare", { text: "No local provider." }),
  ).toMatchObject({ ready: false });

  await override.click();
  await expect(override).toBeChecked();
  await expect(defaults.getByText("This Space", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "space-voice-override");
  await account.selectOption({ label: "Scripted" });
  await expect(dialog).not.toContainText("Personal");
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(account).toHaveValue("voice:alloy-test");
  expect(await prepare()).toMatchObject({ ready: true, voice: { voiceId: "ember-test" } });
  await rpc(page, "bots/update", { botId, voiceId: "alloy-test" });
  expect(await prepare(botId)).toMatchObject({ ready: true, voice: { voiceId: "alloy-test" } });
  await override.click();
  await expect(override).not.toBeChecked();
  await expect(defaults.getByText("My default", { exact: true })).toBeVisible();
  expect(await prepare()).toMatchObject({ ready: true, voice: { voiceId: "alloy-test" } });
  expect((await rpc<VoiceDefaults>(page, "voice/defaults", {})).space.revision).toBe(2);
  await page.getByRole("button", { name: /^Scripted/ }).click();
  const spaceVoice = page.getByLabel("Voice for this Space");
  await expect(spaceVoice).toHaveValue("");
  await spaceVoice.selectOption("ember-test");
  await expect(spaceVoice).toHaveValue("ember-test");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(override).toBeChecked();
  expect(await prepare()).toMatchObject({ ready: true, voice: { voiceId: "ember-test" } });
});

async function inSpace<T>(
  page: Page,
  spaceId: string,
  procedure: string,
  input: unknown = {},
): Promise<T> {
  const response = await page.request.post(`/rpc/${procedure}`, {
    headers: { "x-rakazo-space-id": spaceId },
    data: { json: input },
  });
  expect(response.ok(), `${procedure}: ${response.status()}`).toBe(true);
  return ((await response.json()) as { json: T }).json;
}

async function fixture(page: Page) {
  await signup(
    page,
    `space-settings-${Date.now()}-${randomUUID().slice(0, 8)}@coginebot.test`,
    "password12",
    "Space Owner",
  );
  await completeOnboarding(page);
  await openNewSpace(page);
  const create = page.getByRole("dialog", { name: "New space" });
  await create.getByLabel("Name").fill("Support");
  await create.getByRole("button", { name: "Create space", exact: true }).click();
  await completeOnboarding(page);
  await expect(page.getByTestId("sidebar-current-space")).toContainText("Support");
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const { spaces } = await rpc<SpaceNavigation>(page, "spaces/list", {});
  const personal = spaces.find((space) => space.name === "Personal")!;
  const support = spaces.find((space) => space.name === "Support")!;
  expect(personal).toBeDefined();
  expect(support).toBeDefined();
  const chatUrl = page.url();
  await waitForSpace(page, support.id);
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  await composer.fill("Keep the current chat draft. 保留草稿。");
  await page
    .locator("aside")
    .first()
    .getByRole("button", { name: "Personal", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  await expect(
    settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
  ).toHaveText("Personal");
  return { personal, support, chatUrl, settings, composer };
}

test("editing another Space saves its models and confirmations without moving the chat", async ({
  page,
}, testInfo) => {
  const { personal, support, chatUrl, settings, composer } = await fixture(page);
  const spacePicker = settings.getByTestId("settings-space");
  for (let cycle = 0; cycle < 5; cycle += 1) {
    await spacePicker.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(spacePicker).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(settings.getByTestId("settings-nav-models")).toBeFocused();
    await spacePicker.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: "Personal", exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(spacePicker).toHaveAttribute("aria-expanded", "false");
    await expect(spacePicker).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option", { name: "Personal", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(spacePicker).toHaveAttribute("aria-expanded", "false");
    await expect(spacePicker).toBeFocused();
  }
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Personal", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(spacePicker).toHaveAttribute("aria-expanded", "false");
  await expect(spacePicker).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Personal", exact: true })).toBeFocused();
  await settings.getByRole("button", { name: "Add provider", exact: true }).click();
  const searchProviders = settings.getByPlaceholder("Search providers or models");
  await searchProviders.click();
  await expect(spacePicker).toHaveAttribute("aria-expanded", "false");
  await expect(searchProviders).toBeFocused();
  await expect(spacePicker.locator('[data-slot="select-value"]')).toHaveText("Personal");
  const originalModels = await inSpace<ModelCredential[]>(page, support.id, "models/credentials");
  const originalMe = await inSpace<Me>(page, support.id, "me");
  const originalRules = await inSpace<ActionApprovalRule[]>(page, support.id, "approvalRules/list");
  await expect(settings).toHaveAttribute("data-settings-section", "models");
  await settings.getByPlaceholder("Search providers or models").fill("openai-compatible");
  await settings.getByRole("button", { name: /OpenAI-compatible/ }).click();
  await settings.getByLabel("OpenAI-compatible server URL").fill("http://127.0.0.1:8090/v1");
  await settings.getByLabel("Model id").fill("personal-target-model");
  const saved = page.waitForResponse(
    (response) => response.url().endsWith("/rpc/models/connect") && response.ok(),
  );
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).request().headers()["x-rakazo-space-id"]).toBe(personal.id);
  await expect(settings.getByRole("status")).toContainText(/Saved|Connected\. Pick a model/);
  const personalModels = await inSpace<ModelCredential[]>(page, personal.id, "models/credentials");
  expect(personalModels).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ modelId: "personal-target-model", isDefault: true }),
    ]),
  );
  // Connections belong to the account; their default-model preferences belong to a Space.
  const supportModels = await inSpace<ModelCredential[]>(page, support.id, "models/credentials");
  expect(
    supportModels.filter((row) => originalModels.some((original) => original.id === row.id)),
  ).toEqual(originalModels);
  expect(supportModels).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: personalModels.find((row) => row.modelId === "personal-target-model")?.id,
        isDefault: false,
      }),
    ]),
  );
  const supportMe = await inSpace<Me>(page, support.id, "me");
  expect({ provider: supportMe.defaultProvider, model: supportMe.defaultModel }).toEqual({
    provider: originalMe.defaultProvider,
    model: originalMe.defaultModel,
  });
  expect((await inSpace<Me>(page, personal.id, "me")).defaultModel).toBe("personal-target-model");

  // Saved rules are readable before the public write contract exposes blocks.
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  expect(process.env.SANDBOX_PROVIDER).toBe("fake");
  expect(process.env.AGENT_RUNTIME).toBe("scripted");
  expect(process.env.VERIFY_DATABASE).toBe("1");
  expect(isolatedDatabase).toBeTruthy();
  const connection = new URL(process.env.DATABASE_URL!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);
  expect(connection.search).toBe("");
  const { createDb } = await import("../../../packages/db/src/client");
  const db = createDb(connection.href, { poolMax: 1 });
  try {
    const [identity] = await db.prisma.$queryRaw<Array<{ name: string }>>`
      SELECT current_database() AS name
    `;
    expect(identity?.name).toBe(isolatedDatabase);
    await db.prisma.actionApprovalRule.create({
      data: {
        spaceId: personal.id,
        createdByUserId: supportMe.userId,
        effect: "deny",
        matchKind: "site",
        matchValue: "example.org",
      },
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
  await settings.getByTestId("settings-nav-confirmations").click();
  const ruleSaved = page.waitForResponse(
    (response) => response.url().endsWith("/rpc/approvalRules/set") && response.ok(),
  );
  await settings.getByRole("switch", { name: "Ask before purchases", exact: true }).click();
  expect((await ruleSaved).request().headers()["x-rakazo-space-id"]).toBe(personal.id);
  expect(await inSpace<ActionApprovalRule[]>(page, personal.id, "approvalRules/list")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ matchKind: "category", matchValue: "purchase" }),
    ]),
  );
  expect(await inSpace<ActionApprovalRule[]>(page, support.id, "approvalRules/list")).toEqual(
    originalRules,
  );
  await expect(settings.getByText("Blocked · example.org", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "space-confirmations-target-personal");

  for (const [section, procedure] of [
    ["memory", "memory/providerConfig"],
    ["voice", "voice/credentials"],
  ] as const) {
    const loaded = page.waitForRequest((request) => request.url().endsWith(`/rpc/${procedure}`));
    await settings.getByTestId(`settings-nav-${section}`).click();
    expect((await loaded).headers()["x-rakazo-space-id"]).toBe(personal.id);
    await expect(settings.getByTestId(`${section}-settings`)).toBeVisible();
  }
  const catalog = page.waitForRequest((request) =>
    request.url().endsWith("/rpc/connections/catalog"),
  );
  await settings.getByTestId("settings-nav-integrations").click();
  expect((await catalog).headers()["x-rakazo-space-id"]).toBe(personal.id);
  await settings.getByTestId("settings-space").click();
  await page.getByRole("option", { name: "Support", exact: true }).click();
  await expect(
    settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
  ).toHaveText("Support");
  await captureScreenshot(page, testInfo, "space-settings-target-support-current-chat-retained");
  await settings.getByTestId("settings-nav-general").click();
  await expect(settings.getByTestId("settings-nav").getByTestId("settings-space")).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Close user settings", exact: true }).click();
  expect(page.url()).toBe(chatUrl);
  expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(support.id);
  await expect(composer).toHaveValue("Keep the current chat draft. 保留草稿。");
});

test("the Space owner can disable Bot collaboration while the active chat and draft stay intact", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { personal, support, chatUrl, settings, composer } = await fixture(page);
  await settings.getByTestId("settings-nav-collaboration").click();
  const toggle = settings.getByRole("switch", { name: "Bot collaboration", exact: true });
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(settings.getByText("Work already running may finish.")).toHaveCount(0);
  const before = await inSpace<SpaceNavigation>(page, personal.id, "spaces/list");
  const target = before.spaces.find((space) => space.id === personal.id)!;
  expect(target.canManageCollaboration).toBe(true);
  expect(target.collaborationRevision).toEqual(expect.any(Number));
  const current = before.spaces.find((space) => space.id === support.id)!;
  const saved = page.waitForResponse(
    (response) => response.url().endsWith("/rpc/spaces/update") && response.ok(),
  );
  await toggle.click();
  await expect(settings.getByText("Work already running may finish.")).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 840 });
    await expect(toggle).toBeVisible();
    await expect(settings.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await captureScreenshot(page, testInfo, `space-collaboration-owner-${width}`);
  }
  const reply = await saved;
  expect(reply.request().headers()["x-rakazo-space-id"]).toBe(personal.id);
  expect(reply.request().postDataJSON()).toEqual({
    json: {
      spaceId: personal.id,
      allowBotCollaboration: false,
      expectedCollaborationRevision: target.collaborationRevision,
    },
  });
  await expect(settings.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(toggle).not.toBeChecked();
  const after = await inSpace<SpaceNavigation>(page, personal.id, "spaces/list");
  expect(after.spaces.find((space) => space.id === personal.id)).toMatchObject({
    allowBotCollaboration: false,
    collaborationRevision: target.collaborationRevision! + 1,
  });
  expect(after.spaces.find((space) => space.id === support.id)).toMatchObject({
    allowBotCollaboration: current.allowBotCollaboration,
    collaborationRevision: current.collaborationRevision,
  });
  await settings.getByRole("button", { name: "Close user settings", exact: true }).click();
  expect(page.url()).toBe(chatUrl);
  expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(support.id);
  await expect(composer).toHaveValue("Keep the current chat draft. 保留草稿。");
});

test("switching the settings target discards a late memory response", async ({
  page,
}, testInfo) => {
  const { personal, support, settings } = await fixture(page);
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const received = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const recordSettled = (request: Request) => {
    if (
      request.url().endsWith("/rpc/memory/providerConfig") &&
      request.headers()["x-rakazo-space-id"] === personal.id
    ) {
      finished();
    }
  };
  page.on("requestfinished", recordSettled);
  page.on("requestfailed", recordSettled);
  await page.route("**/rpc/memory/providerConfig", async (route) => {
    if (route.request().headers()["x-rakazo-space-id"] !== personal.id) {
      await route.continue();
      return;
    }
    arrived();
    await gate;
    await route.fulfill({
      json: {
        json: {
          provider: "serenity",
          settings: { brainLabel: "Late Personal memory", allowWrites: "false" },
          defaultMemoryScope: "isolated",
          updatedAt: "2026-10-20T00:00:00.000Z",
        },
      },
    });
  });
  try {
    await settings.getByTestId("settings-nav-memory").click();
    await received;
    await settings.getByTestId("settings-space").click();
    await page.getByRole("option", { name: "Support", exact: true }).click();
    await expect(
      settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
    ).toHaveText("Support");
    await expect(settings.getByTestId("memory-settings").getByLabel("Provider")).toBeVisible();
    release();
    await settled;
    await expect(settings.getByText(/Late Personal memory/)).toHaveCount(0);
    await expect(settings.getByTestId("memory-settings").getByLabel("Provider")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(support.id);
    await captureScreenshot(page, testInfo, "space-memory-late-response-discarded");
  } finally {
    release();
    page.off("requestfinished", recordSettled);
    page.off("requestfailed", recordSettled);
    await page.unroute("**/rpc/memory/providerConfig");
  }
});

test("a creator reviews and shares a bot with a separate member chat", async ({
  page,
  browser,
}, testInfo) => {
  const stamp = randomUUID();
  await signup(page, `share-${stamp}@example.test`, "password12", "Bot creator");
  await completeOnboarding(page);
  const owner = await rpc<Me>(page, "me", {});
  const botId = activeBotId(page);
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const member = await other.newPage();
    await signup(member, `viewer-${stamp}@example.test`, "password12", "Member");
    await completeOnboarding(member);
    // Keep this single-use link local to the test, even with parallel browser workers.
    await page.evaluate(() => {
      let text = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (value: string) => {
            text = value;
          },
          readText: async () => text,
        },
      });
    });
    const settings = await openUserSettings(page);
    await settings.getByTestId("settings-nav-members").click();
    const members = settings.getByTestId("space-members");
    await members.getByRole("button", { name: "Invite", exact: true }).click();
    await captureScreenshot(page, testInfo, "space-members-invite");
    await members.getByRole("button", { name: "Copy invite link" }).click();
    await expect(members.getByText("Link copied")).toBeVisible();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    // Membership of the previously selected Space may already have ended.
    await member.evaluate(() => localStorage.setItem("rakazo:space-id", "removed-space"));
    await member.goto(new URL(link).pathname + new URL(link).hash);
    await expect(member.getByText(/Bot creator invited you/)).toBeVisible();
    await captureScreenshot(member, testInfo, "space-members-join");
    await member.getByRole("button", { name: "Join", exact: true }).click();
    await member.waitForURL(
      (url) => url.pathname.startsWith("/app") && !url.hash.startsWith("#/join/"),
    );
    await waitForSpace(member, owner.spaceId);
    await inSpace(page, owner.spaceId, "bots/update", {
      botId,
      name: "Support",
      title: "Help desk",
      description: "Answers onboarding questions.",
      instructions: "Answer in the member’s language.",
      expectedInstructions: "",
    });
    await page.reload();
    await page.getByTestId("bot-settings-trigger").click();
    const who = page.getByLabel("Who can use");
    await who.selectOption("everyone");
    await expect(page.getByText(/^Share with .*\?$/)).toBeVisible();
    await captureScreenshot(page, testInfo, "space-member-private-chat-review");
    await page
      .getByTestId("bot-settings")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(who).toHaveValue("personal");
    await who.selectOption("everyone");
    await page.getByRole("button", { name: "Share bot", exact: true }).click();
    await expect(page.getByText(/^Share with .*\?$/)).toBeHidden();
    const peer = await inSpace<Bot>(member, owner.spaceId, "bots/create", { name: "Research" });
    await member.goto(new URL(page.url()).pathname.replace(botId, peer.id));
    await expect(member.getByTestId("bot-settings-trigger")).toContainText("Research");
    await member.locator(`[data-roster-bot-id="${botId}"]`).click();
    const composer = member.getByRole("combobox", { name: "Message Support", exact: true });
    await expect(composer).toBeVisible();
    await composer.fill("Remember that I prefer short answers.");
    await composer.press("Enter");
    await expect(member.getByText(/noted — i will keep that in memory/i).first()).toBeVisible();
    await expect(page.getByText("Remember that I prefer short answers.")).toHaveCount(0);
    await member.route("**/rpc/threads/imageInput", (route) =>
      route.fulfill({ json: { json: { status: "unsupported", botId } } }),
    );
    await member
      .getByTestId("composer-bar")
      .locator('input[type="file"]')
      .setInputFiles({
        name: "receipt.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      });
    await expect(member.getByTestId("image-input-choice").getByRole("status")).toHaveText(
      "This model cannot see images",
    );
    await member.getByRole("button", { name: "Choose model", exact: true }).click();
    await expect(member.getByTestId("model-settings")).toBeVisible();
    await captureScreenshot(member, testInfo, "space-member-image-model-settings");
    await member.keyboard.press("Escape");
    await member.getByRole("button", { name: "Remove receipt.png", exact: true }).click();
    const computerButton = member.getByTitle("Agent computer", { exact: true });
    // The same quarantine can be reset only once the provider identifies the computer.
    async function openQuarantinedComputer(canReset: boolean) {
      await member.route(
        "**/rpc/computer/status",
        async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          if (canReset) {
            await member.route("**/rpc/computer/reset", (reset) => reset.fulfill({ json: body }), {
              times: 1,
            });
          }
          await route.fulfill({
            response,
            json: { json: { ...body.json, state: "error", powerState: "quarantined", canReset } },
          });
        },
        { times: 1 },
      );
      const status = member.waitForResponse(
        (response) => response.url().includes("/rpc/computer/status") && response.ok(),
      );
      await computerButton.click();
      await expect(
        member.getByText("Computer status unconfirmed", { exact: true }).first(),
      ).toBeVisible();
      return (await status).request().postDataJSON().json;
    }
    const { memberGrant } = await openQuarantinedComputer(false);
    expect(memberGrant).toBeTruthy();
    await expect(member.getByTestId("computer-more-button")).toHaveCount(0);
    await captureScreenshot(member, testInfo, "space-member-computer-unconfirmed");
    await member.getByRole("button", { name: "Close panel", exact: true }).click();
    await openQuarantinedComputer(true);
    await member.getByTestId("computer-more-button").click();
    await expect(member.getByRole("menuitem")).toHaveCount(1);
    await member.getByRole("menuitem", { name: "Reset computer", exact: true }).click();
    const dialog = member.getByRole("alertdialog");
    await expect(dialog.getByRole("heading")).toHaveText("Reset computer?");
    await captureScreenshot(member, testInfo, "space-member-computer-reset");
    const reset = member.waitForRequest("**/rpc/computer/reset");
    await dialog.getByRole("button", { name: "Reset", exact: true }).click();
    expect((await reset).postDataJSON().json).toEqual({ botId, memberGrant });
    await expect(member.getByRole("button", { name: "Create Routine", exact: true })).toBeVisible();
    await expect(member.getByText("Computer is stopped", { exact: true })).toBeVisible();
    await captureScreenshot(member, testInfo, "space-member-private-computer");
    await member.getByTestId("computer-preview-open").click();
    const chrome = member.getByTestId("computer-chrome");
    await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
    await chrome.getByRole("button", { name: "Take control", exact: true }).click();
    await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
    const release = member.waitForResponse("**/rpc/computer/release");
    await chrome.getByRole("button", { name: "I’m done", exact: true }).click();
    expect((await release).ok()).toBe(true);
    await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
    await chrome.getByRole("button", { name: "Close computer", exact: true }).click();
    await computerButton.click();
    const routine = await inSpace<{ id: string }>(member, owner.spaceId, "routines/create", {
      botId,
      memberGrant,
      name: "Private reminder",
      prompt: "Summarize the week",
      crons: ["0 9 * * 1"],
      timezone: "UTC",
      active: false,
    });
    await member.goto(`/app/${botId}?routine=${routine.id}`);
    await expect(member.getByTestId("side-panel")).toHaveAttribute("data-panel", "routine");
    await expect(member.locator("label:has-text('Name') input")).toHaveValue("Private reminder");
    await expect(member).not.toHaveURL(/routine=/);
    await member.getByTestId("bot-settings-trigger").click();
    await expect(member.getByText("My chat", { exact: true })).toBeVisible();
    await expect(member.getByLabel("Who can use")).toHaveCount(0);
    await expect(member.getByRole("button", { name: "Turn off team access" })).toHaveCount(0);
    await captureScreenshot(member, testInfo, "space-member-private-chat-profile");
    const access = page.getByTestId("bot-access");
    await access.getByRole("button", { name: "Edit team bot" }).click();
    const title = access.getByLabel("Title", { exact: true });
    await title.fill("My draft");
    const target = { spaceId: owner.spaceId, botId };
    const current = await inSpace<BotAudience>(page, owner.spaceId, "bots/audience", target);
    // Commit the other manager's edit after the local save starts, before it reaches the server.
    await page.route(
      "**/rpc/bots/changeAudience",
      async (route) => {
        await inSpace(page, owner.spaceId, "bots/changeAudience", {
          ...target,
          revision: current.revision,
          change: {
            kind: "definition",
            profile: { ...current.profile, title: "Updated elsewhere" },
          },
        });
        await route.continue();
      },
      { times: 1 },
    );
    await access.getByRole("button", { name: "Save team bot" }).click();
    const reload = access.getByRole("button", { name: "Reload", exact: true });
    await expect(reload).toBeVisible();
    await expect(access.getByRole("button", { name: "Save team bot" })).toBeDisabled();
    await expect(title).toHaveValue("My draft");
    await captureScreenshot(page, testInfo, "space-team-bot-conflict");
    await reload.click();
    await expect(title).toHaveValue("Updated elsewhere");
    await access.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Turn off team access", exact: true }).click();
    await page.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(member.locator(`[data-roster-bot-id="${botId}"]`)).toHaveCount(0);
    await expect(member.getByText("Remember that I prefer short answers.")).toHaveCount(0);
    const profile = await inSpace<Bot>(member, owner.spaceId, "bots/get", { botId: peer.id });
    await inSpace(member, owner.spaceId, "bots/setTeamAccess", {
      botId: peer.id,
      shared: true,
      revision: profile.chatAccess!.revision,
    });
    await page.goto(new URL(page.url()).pathname.replace(botId, peer.id));
    await expect(page.getByTestId("bot-settings-trigger")).toContainText("Research");
    await page.getByTestId("bot-settings-trigger").click();
    await page.getByRole("button", { name: "Turn off team access", exact: true }).click();
    await captureScreenshot(page, testInfo, "space-member-private-chat-owner-withdrawal");
    await page.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(page.locator(`[data-roster-bot-id="${peer.id}"]`)).toHaveCount(0);
  } finally {
    await other.close();
  }
});

test("email verification in another tab returns an invitee to the Space join prompt", async ({
  page,
  browser,
  request,
}, testInfo) => {
  const stamp = randomUUID();
  await signup(page, `owner-${stamp}@example.test`, "password12", "Alex");
  await completeOnboarding(page);
  const { id: spaceId } = await rpc<{ id: string }>(page, "spaces/create", { name: "Studio" });
  const { link } = await rpc<{ link: string }>(page, "spaces/invite", { spaceId });
  const { origin, hash } = new URL(link);
  const guest = await browser.newContext({ baseURL: origin });
  try {
    const email = `invitee-${stamp}@example.test`;
    const tab = await guest.newPage();
    await tab.route("**/api/auth/sign-up/email", (route) =>
      route.fulfill({ json: { token: null, user: { emailVerified: false } } }),
    );
    await tab.goto(link);
    await tab.getByRole("link", { name: "Sign up", exact: true }).click();
    await tab.getByLabel("Name").fill("Guest");
    await tab.getByLabel("Email").fill(email);
    await tab.getByLabel("Password", { exact: true }).fill("password12");
    const submitted = tab.waitForRequest("**/api/auth/sign-up/email");
    await tab.getByRole("button", { name: "Create account" }).click();
    const registration = (await submitted).postDataJSON();
    expect(registration.callbackURL).toBe(`/${hash}`);
    await expect(tab.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await tab.reload();
    await expect(tab.getByRole("link", { name: "Back to sign in" })).toHaveAttribute(
      "href",
      `/sign-in${hash}`,
    );

    // Simulate mailbox proof in a separate session, then follow the server's fixed redirect.
    expect(
      (
        await request.post("/api/auth/sign-up/email", { data: registration, headers: { origin } })
      ).ok(),
    ).toBe(true);
    const verified = await guest.newPage();
    await verified.route("**/api/auth/verify-email?*", (route) =>
      route.fulfill({ status: 302, headers: { location: `${origin}/sign-in` } }),
    );
    await verified.goto(`/api/auth/verify-email?token=fixture${hash}`);
    await expect(verified).toHaveURL(`${origin}/sign-in${hash}`);
    await verified.getByLabel("Email").fill(email);
    await verified.getByLabel("Password", { exact: true }).fill("password12");
    await verified.getByRole("button", { name: "Continue with email" }).click();
    await expect(verified.getByRole("heading", { name: "Join Studio?" })).toBeVisible();
    await captureScreenshot(verified, testInfo, "space-invite-after-verification");
    await verified.getByRole("button", { name: "Join", exact: true }).click();
    await verified.waitForURL(
      (url) => url.pathname.startsWith("/app") && !url.hash.startsWith("#/join/"),
    );
    await waitForSpace(verified, spaceId);
  } finally {
    await guest.close();
  }
});

test("a team switches conversations without sharing a private draft or transcript", async ({
  page,
  browser,
}, testInfo) => {
  const stamp = randomUUID();
  await signup(page, `owner-${stamp}@example.test`, "password12", "Alex");
  await completeOnboarding(page);
  const { spaceId } = await rpc<Me>(page, "me", {});
  const botId = activeBotId(page);
  const { link } = await rpc<{ link: string }>(page, "spaces/invite", { spaceId });
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const member = await other.newPage();
    await signup(member, `member-${stamp}@example.test`, "password12", "Blair");
    await completeOnboarding(member);
    await member.goto(new URL(link).pathname + new URL(link).hash);
    await member.getByRole("button", { name: "Join", exact: true }).click();
    await member.waitForURL(
      (url) => url.pathname.startsWith("/app") && !url.hash.startsWith("#/join/"),
    );
    await expect
      .poll(() => member.evaluate(() => localStorage.getItem("rakazo:space-id")))
      .toBe(spaceId);
    await page.reload();
    const settings = page.getByTestId("bot-settings-trigger");
    await settings.click();
    const access = page.getByTestId("bot-access");
    await access.getByLabel("Who can use").selectOption("everyone");
    await access.getByRole("button", { name: "Share bot", exact: true }).click();
    const mode = access.getByLabel("Conversation", { exact: true });
    await expect(mode).toHaveValue("private");
    const composer = page.getByTestId("composer-bar").getByRole("combobox");
    await composer.fill("My private draft");
    await mode.selectOption("shared");
    await expect(access.getByText("Start a shared chat?")).toBeVisible();
    await captureScreenshot(page, testInfo, "space-shared-chat-confirm");
    await access.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(mode).toHaveValue("shared");
    await expect(composer).toHaveValue("");
    const memory = page.getByRole("region", { name: "Bot memory", exact: true });
    await expect(memory).toBeVisible();
    await memory.getByRole("button", { name: "Edit Bot memory" }).click();
    await memory.getByRole("textbox").fill("Orientation is on Monday.");
    await memory.getByRole("button", { name: "Save", exact: true }).click();
    await expect(memory.getByText("Orientation is on Monday.")).toBeVisible();
    await member.goto(new URL(page.url()).pathname);
    const shared = member.getByTestId("composer-bar").getByRole("combobox");
    await expect(shared).toBeVisible();
    await shared.fill("Please prepare a welcome guide.");
    await member
      .getByTestId("composer-bar")
      .locator('input[type="file"]')
      .setInputFiles({
        name: "outline.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("First day checklist"),
      });
    await shared.press("Enter");
    await expect(
      page.getByText("Please prepare a welcome guide.", { exact: true }).first(),
    ).toBeVisible();
    const messages = page.getByRole("region", { name: "Messages" });
    const row = messages
      .locator("[data-message-id]")
      .filter({ hasText: "outline.txt" })
      .filter({ has: page.getByTestId("message-file-card") });
    const sender = row.getByText("Blair", { exact: true });
    const file = row.getByTestId("message-file-card");
    await expect(sender).toBeVisible();
    await expect(file).toBeVisible();
    const left = (await row.boundingBox())!.x;
    expect((await sender.boundingBox())!.x).toBeCloseTo(left, 0);
    expect((await file.boundingBox())!.x).toBeCloseTo(left, 0);
    expect((await row.getByTestId("message-user-bubble").boundingBox())!.x).toBeCloseTo(left, 0);
    await captureScreenshot(page, testInfo, "space-shared-chat-memory");
    await row.hover();
    await row.getByRole("button", { name: "React", exact: true }).click();
    await page.getByRole("button", { name: "🎉", exact: true }).click();
    await expect(member.getByTestId("message-reactions")).toHaveText("🎉");
    await row.hover();
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(page.getByTestId("reply-chip")).toContainText("Blair");
    if (!(await mode.isVisible())) await settings.click();
    await mode.selectOption("private");
    await access.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(composer).toHaveValue("My private draft");
    await expect(page.getByText("Please prepare a welcome guide.", { exact: true })).toHaveCount(0);
    expect((await rpc<BotAudience>(page, "bots/audience", { spaceId, botId })).sharedChat).toBe(
      false,
    );
  } finally {
    await other.close();
  }
});

test("a Space owner can archive and restore a team bot after handover", async ({
  page,
  browser,
}, testInfo) => {
  const stamp = randomUUID();
  await signup(page, `owner-${stamp}@example.test`, "password12", "Alex");
  await completeOnboarding(page);
  const { spaceId } = await rpc<Me>(page, "me", {});
  const { link } = await rpc<{ link: string }>(page, "spaces/invite", { spaceId });
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const member = await other.newPage();
    await signup(member, `member-${stamp}@example.test`, "password12", "Maintainer");
    await completeOnboarding(member);
    const { userId } = await rpc<Me>(member, "me", {});
    await rpc(member, "spaces/join", { token: link.split("#/join/")[1] });
    const bot = await inSpace<Bot>(member, spaceId, "bots/create", {
      name: "Support",
      audience: "everyone",
    });
    await rpc(page, "spaces/removeMember", { spaceId, userId });
    const settings = await openUserSettings(page);
    await settings.getByTestId("settings-nav-members").click();
    const members = settings.getByTestId("space-members");
    await members.getByRole("button", { name: /Support.*Manage/ }).click();
    const archive = members.getByRole("button", { name: "Archive", exact: true });
    await expect(archive).toBeVisible();
    await captureScreenshot(page, testInfo, "space-team-bot-handover");
    page.once("dialog", (dialog) => dialog.accept());
    await archive.click();
    await members.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(members.getByRole("button", { name: /Support.*Paused/ })).toBeVisible();
    expect(await rpc<BotAudience>(page, "bots/audience", { spaceId, botId: bot.id })).toMatchObject(
      { paused: true },
    );
  } finally {
    await other.close();
  }
});

test("a shared Space member can open settings without owner actions or a chat switch", async ({
  page,
  browser,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `space-settings-owner-${stamp}@coginebot.test`, "password12", "Space Owner");
  await completeOnboarding(page);
  const ownerActor = await rpc<Me>(page, "me", {});
  const shared = await rpc<{ id: string }>(page, "spaces/create", { name: "Shared research" });
  const privateSpace = await rpc<{ id: string }>(page, "spaces/create", { name: "Owner private" });
  const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const member = await memberContext.newPage();
    await signup(
      member,
      `space-settings-member-${stamp}@coginebot.test`,
      "password12",
      "Space Member",
    );
    await completeOnboarding(member);
    const memberActor = await rpc<Me>(member, "me", {});
    expect(process.env.DATABASE_URL).toBeTruthy();
    const { createDb } = await import("../../../packages/db/src/client");
    const db = createDb(process.env.DATABASE_URL!, {
      poolMax: 2,
      applicationName: "space-settings-member-fixture",
    });
    try {
      const sharedRow = await db.prisma.space.findUniqueOrThrow({
        where: { id: shared.id },
        select: { organizationId: true },
      });
      // Seed only isolated test membership; navigation, settings and denied writes use the API.
      await db.prisma.member.create({
        data: {
          id: crypto.randomUUID(),
          userId: memberActor.userId,
          organizationId: sharedRow.organizationId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await db.prisma.spaceMember.create({
        data: {
          id: crypto.randomUUID(),
          userId: memberActor.userId,
          organizationId: sharedRow.organizationId,
          spaceId: shared.id,
          role: "member",
          createdAt: new Date(),
        },
      });
      const defaultMembership = await db.prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: ownerActor.spaceId, userId: memberActor.userId } },
      });
      expect(defaultMembership).toMatchObject({
        spaceId: ownerActor.spaceId,
        userId: memberActor.userId,
        role: "member",
      });
      expect(
        await db.prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: privateSpace.id, userId: memberActor.userId } },
        }),
      ).toBeNull();
      await testInfo.attach("space-member-permission-fixture", {
        contentType: "application/json",
        body: JSON.stringify({
          defaultMembership: {
            spaceId: defaultMembership!.spaceId,
            userId: defaultMembership!.userId,
            role: defaultMembership!.role,
          },
          privateMembership: null,
        }),
      });
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
    const created = await member.request.post("/rpc/spaces/create", {
      headers: { "x-rakazo-space-id": shared.id },
      data: { json: { name: "Member chats" } },
    });
    expect(created.ok()).toBe(true);
    const { json: chatSpace } = (await created.json()) as { json: { id: string } };
    await member.evaluate(
      (spaceId) => localStorage.setItem("rakazo:space-id", spaceId),
      chatSpace.id,
    );
    await member.goto("/onboarding");
    await completeOnboarding(member);
    await expect(member.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    const navigation = await inSpace<SpaceNavigation>(member, chatSpace.id, "spaces/list");
    expect(navigation.spaces.find((space) => space.id === shared.id)).toMatchObject({
      canRename: false,
      canDelete: false,
    });
    for (const [procedure, input] of [
      ["spaces/rename", { spaceId: shared.id, name: "Forbidden rename" }],
      ["spaces/remove", { spaceId: shared.id }],
    ] as const) {
      const denied = await member.request.post(`/rpc/${procedure}`, {
        headers: { "x-rakazo-space-id": chatSpace.id },
        data: { json: input },
      });
      expect(denied.status()).toBe(403);
    }
    for (const [procedure, input] of [
      [
        "memory/connectProvider",
        { provider: "serenity", settings: {}, credentials: {}, defaultMemoryScope: "isolated" },
      ],
      ["memory/setDefaultScope", { defaultMemoryScope: "shared" }],
      ["memory/disconnectProvider", {}],
    ] as const) {
      const denied = await member.request.post(`/rpc/${procedure}`, {
        headers: { "x-rakazo-space-id": shared.id },
        data: { json: input },
      });
      expect(denied.status()).toBe(403);
    }
    expect(await inSpace<Me>(member, ownerActor.spaceId, "me")).toMatchObject({
      spaceId: ownerActor.spaceId,
      userId: memberActor.userId,
    });
    const inaccessible = await member.request.post("/rpc/me", {
      headers: { "x-rakazo-space-id": privateSpace.id },
      data: { json: {} },
    });
    expect(inaccessible.status()).toBe(403);
    const chatUrl = member.url();
    const composer = member.getByRole("combobox", { name: "Message Chief" });
    await composer.fill("Keep this member's chat draft.");
    const header = member
      .locator("aside")
      .first()
      .getByRole("button", { name: "Shared research", exact: true });
    await header.click({ button: "right" });
    await expect(member.getByRole("menuitem", { name: "Settings", exact: true })).toBeVisible();
    await expect(member.getByRole("menuitem", { name: "Rename space", exact: true })).toHaveCount(
      0,
    );
    await expect(member.getByRole("menuitem", { name: "Delete space", exact: true })).toHaveCount(
      0,
    );
    await captureScreenshot(member, testInfo, "space-member-settings-menu");
    await member.keyboard.press("Escape");
    await header.focus();
    await member.keyboard.press("Shift+F10");
    const settingsRead = member.waitForRequest(
      (request) =>
        request.url().endsWith("/rpc/me") && request.headers()["x-rakazo-space-id"] === shared.id,
    );
    await member.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await settingsRead;
    const settings = member.getByTestId("user-settings");
    await expect(
      settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
    ).toHaveText("Shared research");
    expect((await inSpace<Me>(member, shared.id, "me")).spaceId).toBe(shared.id);
    await captureScreenshot(member, testInfo, "space-member-settings-target");
    await settings.getByTestId("settings-nav-collaboration").click();
    const collaboration = settings.getByRole("switch", { name: "Bot collaboration", exact: true });
    await expect(collaboration).toBeChecked();
    await expect(collaboration).toBeDisabled();
    await expect(settings.getByText("Only the Space owner can change this.")).toBeVisible();
    await expect(settings.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    const freshPolicy = await inSpace<SpaceNavigation>(member, shared.id, "spaces/list");
    const sharedPolicy = freshPolicy.spaces.find((space) => space.id === shared.id)!;
    expect(sharedPolicy.canManageCollaboration).toBe(false);
    const deniedPolicy = await member.request.post("/rpc/spaces/update", {
      headers: { "x-rakazo-space-id": shared.id },
      data: {
        json: {
          spaceId: shared.id,
          allowBotCollaboration: false,
          expectedCollaborationRevision: sharedPolicy.collaborationRevision,
        },
      },
    });
    expect(deniedPolicy.status()).toBe(403);
    for (const width of [1280, 390]) {
      await member.setViewportSize({ width, height: 840 });
      await expect(collaboration).toBeVisible();
      await captureScreenshot(member, testInfo, `space-collaboration-member-${width}`);
    }
    await settings.getByRole("button", { name: "Close user settings", exact: true }).click();
    await expect(composer).toHaveValue("Keep this member's chat draft.");
    expect(member.url()).toBe(chatUrl);
    expect(await member.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(chatSpace.id);
  } finally {
    await memberContext.close();
  }
});

for (const role of ["owner", "member"] as const) {
  test(`an empty sole Space ${role} can open its context menu from the existing switcher`, async ({
    page,
  }, testInfo) => {
    await signup(
      page,
      `sole-space-${role}-${Date.now()}@coginebot.test`,
      "password12",
      "Space User",
    );
    await completeOnboarding(page);
    const actor = await rpc<Me>(page, "me", {});
    const [chief] = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect(chief).toBeDefined();
    await rpc(page, "bots/archive", { botId: chief!.id });
    if (role === "member") {
      expect(process.env.DATABASE_URL).toBeTruthy();
      const { createDb } = await import("../../../packages/db/src/client");
      const db = createDb(process.env.DATABASE_URL!, {
        poolMax: 2,
        applicationName: "sole-space-member-fixture",
      });
      try {
        const membership = await db.prisma.spaceMember.update({
          where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
          data: { role: "member" },
        });
        expect(membership.role).toBe("member");
      } finally {
        await db.prisma.$disconnect();
        await db.pool.end();
      }
    }
    await page.reload();
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
    const navigation = await inSpace<SpaceNavigation>(page, actor.spaceId, "spaces/list");
    expect(navigation.spaces).toHaveLength(1);
    expect(navigation.spaces[0]).toMatchObject({
      id: actor.spaceId,
      canRename: role === "owner",
      canDelete: false,
      bots: [],
      groups: [],
      botSections: [],
    });
    const sidebar = page.locator("aside").first();
    await expect(sidebar.locator("[data-sidebar-section-header]")).toHaveCount(0);
    // Let the archived chat route settle before checking settings isolation.
    await expect(page).toHaveURL(/\/app$/);
    const currentUrl = page.url();
    const selectedSpace = await page.evaluate(() => localStorage.getItem("rakazo:space-id"));

    // The account entry still reaches the current Space; the direct context shortcut is separate.
    await page.getByTestId("user-menu-trigger").click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByTestId("user-settings");
    await settings.getByTestId("settings-nav-models").click();
    await expect(
      settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
    ).toHaveText("Personal");
    await settings.getByRole("button", { name: "Close model settings", exact: true }).click();
    await expect(settings).toHaveCount(0);

    const switcher = page.getByTestId("space-menu-trigger");
    for (const activation of ["click", "Enter", "Space"]) {
      await switcher.focus();
      if (activation === "click") await switcher.click();
      else await page.keyboard.press(activation);
      await expect(page.getByTestId("create-new-space")).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Settings", exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("create-new-space")).toHaveCount(0);
      await expect(switcher).toBeFocused();
    }
    for (const [activation, contextGesture] of [
      ["click", "pointer"],
      ["Enter", "ContextMenu"],
      ["Space", "Shift+F10"],
    ] as const) {
      await switcher.focus();
      if (activation === "click") await switcher.click();
      else await page.keyboard.press(activation);
      await expect(page.getByTestId("create-new-space")).toBeVisible();
      if (contextGesture === "pointer") await switcher.click({ button: "right" });
      else {
        // Keyboard opening can move focus into the picker after its contents appear.
        await expect(page.getByRole("button", { name: "Personal", exact: true })).toBeFocused();
        await switcher.press(contextGesture);
      }
      await expect(page.getByTestId("create-new-space")).toHaveCount(0);
      const settingsAction = page.getByRole("menuitem", { name: "Settings", exact: true });
      await expect(settingsAction).toBeVisible();
      await expect(page.getByRole("menu", { name: "Actions for space" })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(settingsAction).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(settingsAction).toHaveCount(0);
      await expect(switcher).toBeFocused();
    }
    for (const activation of ["pointer", "ContextMenu", "Shift+F10"]) {
      await switcher.focus();
      if (activation === "pointer") await switcher.click({ button: "right" });
      else await page.keyboard.press(activation);
      const settingsAction = page.getByRole("menuitem", { name: "Settings", exact: true });
      await expect(settingsAction).toBeVisible();
      await expect(page.getByRole("menu", { name: "Actions for space" })).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(settingsAction).toBeFocused();
      await expect(page.getByRole("menuitem", { name: "Rename space", exact: true })).toHaveCount(
        role === "owner" ? 1 : 0,
      );
      await expect(page.getByRole("menuitem", { name: "Delete space", exact: true })).toHaveCount(
        0,
      );
      if (activation === "pointer")
        await captureScreenshot(page, testInfo, `space-sole-${role}-context-menu`);
      if (activation !== "Shift+F10") {
        await page.keyboard.press("Escape");
        await expect(switcher).toBeFocused();
      }
    }
    const targetRead = page.waitForRequest(
      (request) =>
        request.url().endsWith("/rpc/me") &&
        request.headers()["x-rakazo-space-id"] === actor.spaceId,
    );
    await page.keyboard.press("Enter");
    await targetRead;
    await expect(settings).toHaveAttribute("data-settings-section", "models");
    await expect(
      settings.getByTestId("settings-space").locator('[data-slot="select-value"]'),
    ).toHaveText("Personal");
    if (role === "member") {
      for (const [procedure, input] of [
        ["spaces/rename", { spaceId: actor.spaceId, name: "Forbidden rename" }],
        ["spaces/remove", { spaceId: actor.spaceId }],
        ["memory/disconnectProvider", {}],
      ] as const) {
        const denied = await page.request.post(`/rpc/${procedure}`, {
          headers: { "x-rakazo-space-id": actor.spaceId },
          data: { json: input },
        });
        expect(denied.status()).toBe(403);
      }
    }
    await captureScreenshot(page, testInfo, `space-sole-${role}-settings`);
    await settings.getByRole("button", { name: "Close model settings", exact: true }).click();
    await expect(settings).toHaveCount(0);
    expect(page.url()).toBe(currentUrl);
    expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(selectedSpace);
    await expect(sidebar.locator("[data-sidebar-section-header]")).toHaveCount(0);
    await page.getByTestId("minimize-bots-sidebar").click();
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    await switcher.focus();
    await page.keyboard.press("ContextMenu");
    await expect(page.getByRole("menu", { name: "Actions for space" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Settings", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(switcher).toBeFocused();
    await page.getByTestId("restore-bots-sidebar").click();
    expect(page.url()).toBe(currentUrl);
    expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(selectedSpace);
  });
}

test("a stored stopped collaboration receipt remains readable without sending or moving the chat", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  const { support, settings } = await fixture(page);
  await settings.getByRole("button", { name: "Close model settings", exact: true }).click();
  const chiefId = activeBotId(page);
  const peer = await inSpace<{ id: string }>(page, support.id, "bots/create", {
    name: "Researcher",
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: false,
  });
  const thread = await inSpace<ThreadSnapshot>(page, support.id, "threads/get", {
    botId: chiefId,
  });
  expect(process.env.SANDBOX_PROVIDER).toBe("fake");
  expect(process.env.AGENT_RUNTIME).toBe("scripted");
  expect(process.env.DATABASE_URL).toBeTruthy();
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(
    new URL(process.env.DATABASE_URL!).hostname,
  );
  const { createDb } = await import("../../../packages/db/src/client");
  const { createThreadMessage } = await import("../../../packages/db/src/messages");
  const db = createDb(process.env.DATABASE_URL!, {
    poolMax: 2,
    applicationName: "collaboration-receipt-browser-fixture",
  });
  let messageId: string;
  try {
    // A stored projection fixture proves rendering and navigation; policy cancellation is covered separately.
    const receipt = await createThreadMessage(db.prisma, {
      threadId: thread.threadId,
      botId: chiefId,
      role: "bot",
      blocks: [
        {
          kind: "bot_message_sent",
          toBotId: peer.id,
          toBotName: "Researcher",
          text: "Hidden synthetic peer prompt.",
          deliveryStatus: "policy_disabled",
        },
      ],
    });
    messageId = receipt.id;
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
  const fresh = await inSpace<ThreadSnapshot>(page, support.id, "threads/get", {
    botId: chiefId,
  });
  expect(fresh.messages.find((message) => message.id === messageId)?.blocks).toEqual([
    expect.objectContaining({ deliveryStatus: "policy_disabled" }),
  ]);
  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  const currentUrl = page.url();
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  await composer.fill("Keep the human draft. 保留草稿。");
  await page.getByRole("button", { name: "Bot messages", exact: true }).click();
  const chip = page
    .getByTestId("peer-receipt-chip")
    .filter({ hasText: "Automatic collaboration stopped" });
  await expect(chip).toContainText("Researcher");
  await expect(chip).not.toContainText("Hidden synthetic peer prompt.");
  await expect(chip).toHaveAccessibleName(/Messaged Researcher.*Automatic collaboration stopped/);
  await captureScreenshot(page, testInfo, "space-collaboration-stopped-receipt");
  let sends = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/threads/send")) sends += 1;
  });
  await chip.click();
  const peerConversation = page.getByTestId("peer-conversation-view");
  await expect(peerConversation).toBeVisible();
  await expect(peerConversation.getByRole("textbox")).toHaveCount(0);
  await expect(composer).toBeEditable();
  expect(page.url()).toBe(currentUrl);
  expect(await page.evaluate(() => localStorage.getItem("rakazo:space-id"))).toBe(support.id);
  await peerConversation.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(peerConversation).toHaveCount(0);
  await expect(composer).toHaveValue("Keep the human draft. 保留草稿。");
  expect(sends).toBe(0);
});

test("applies personal read-aloud settings only to new replies and respects a Space override", async ({
  page,
}, testInfo) => {
  await signup(page, `read-aloud-${Date.now()}@example.test`, "password12", "Voice Settings");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const second = await rpc<Space>(page, "spaces/create", { name: "Project Lab" });
  const initial = await rpc<ReadAloudSettings>(page, "preferences/readAloud", {});
  expect(initial.followingSpaces.some(({ id }) => id === second.id)).toBe(true);
  expect(initial.effective).toEqual({ enabled: false, source: "system" });
  await openUserSettings(page, "voice");

  const settings = page.getByTestId("voice-settings");
  const accountDefault = settings.getByLabel("My default", { exact: true });
  const override = settings.getByRole("switch", { name: "Override in this Space" });
  await expect(accountDefault).toHaveValue("default");
  await accountDefault.selectOption("true");
  const confirmation = page.getByRole("alertdialog", { name: "Change my read-aloud default?" });
  await expect(confirmation).toContainText("Project Lab");
  await captureScreenshot(page, testInfo, "read-aloud-account-confirm");
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(accountDefault).toHaveValue("default");

  await accountDefault.selectOption("true");
  await confirmation.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(accountDefault).toHaveValue("true");
  await override.click();
  const spaceSwitch = settings.getByRole("switch", { name: "Read replies aloud in this Space" });
  await expect(spaceSwitch).toBeChecked();
  await spaceSwitch.click();
  await expect(spaceSwitch).not.toBeChecked();
  await expect
    .poll(() => rpc(page, "preferences/readAloudForBot", { botId }))
    .toEqual({
      enabled: false,
      source: "space",
    });
  await captureScreenshot(page, testInfo, "read-aloud-space-override");

  await override.click();
  await expect(spaceSwitch).toHaveCount(0);
  await expect
    .poll(() => rpc(page, "preferences/readAloudForBot", { botId }))
    .toEqual({
      enabled: true,
      source: "account",
    });

  const before = await rpc<Bot>(page, "bots/update", { botId, title: "Reader", autoSpeak: false });
  expect(before.autoSpeakInherited).toBe(true);
  await rpc(page, "bots/update", {
    botId,
    autoSpeak: false,
    expectedReadAloudRevision: before.readAloudRevision,
  });
  const staleReadAloud = await page.request.post("/rpc/bots/update", {
    data: { json: { botId, autoSpeak: true, expectedReadAloudRevision: before.readAloudRevision } },
  });
  expect(staleReadAloud.status()).toBe(409);
  expect(await rpc(page, "preferences/readAloudForBot", { botId })).toEqual({
    enabled: false,
    source: "bot",
  });
  const history = await rpc<{ revision: number; versions: { id: string; changes: unknown[] }[] }>(
    page,
    "bots/settingsHistory",
    { botId },
  );
  expect(history.versions[0]?.changes).toEqual([
    { field: "readAloud", before: "Space default", after: "Off" },
  ]);
  await rpc(page, "bots/undoSettings", {
    botId,
    versionId: history.versions[0]?.id,
    expectedRevision: history.revision,
    clientNonce: "undo-read-aloud-fixture",
  });
  expect(await rpc(page, "preferences/readAloudForBot", { botId })).toEqual({
    enabled: true,
    source: "account",
  });

  const reopened = await rpc<Bot>(page, "bots/get", { botId });
  await rpc(page, "bots/update", {
    botId,
    autoSpeak: false,
    expectedReadAloudRevision: reopened.readAloudRevision,
  });
  await page.getByRole("button", { name: "Close voice settings" }).click();
  await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
  const botSettings = page.getByTestId("bot-settings");
  const readAloud = botSettings.getByRole("switch", { name: "Read replies aloud", exact: true });
  await expect(readAloud).not.toBeChecked();
  await botSettings.getByRole("button", { name: "Use Space default", exact: true }).click();
  await expect(readAloud).toBeChecked();
  await expect(botSettings.getByText("My default", { exact: true })).toBeVisible();
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).autoSpeakInherited)
    .toBe(true);
  const endedAutoSave = page.waitForResponse(
    (response) => response.url().endsWith("/rpc/bots/update") && response.ok(),
    { timeout: 15_000 },
  );
  const instructions = botSettings.getByLabel("Instructions", { exact: true });
  await instructions.fill("Give short answers.");
  await page.keyboard.press("Tab");
  const savedInstructions = (await endedAutoSave).request().postDataJSON().json;
  expect(savedInstructions).toMatchObject({ instructions: "Give short answers." });
  expect(savedInstructions).not.toHaveProperty("autoSpeakInherited");
  await expect(readAloud).toBeChecked();
  await expect
    .poll(() => rpc(page, "preferences/readAloudForBot", { botId }))
    .toEqual({
      enabled: true,
      source: "account",
    });
  await openUserSettings(page, "voice");

  await settings.getByRole("button", { name: /Scripted/ }).click();
  await settings.getByLabel("API key", { exact: true }).fill("fake-scripted-voice-key");
  await settings.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close voice settings" }).click();
  const playback = page.waitForResponse(
    (response) => response.url().includes("/api/voice/speak") && response.ok(),
  );
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("say hello");
  await page.keyboard.press("Enter");
  await playback;

  async function checkPendingDecision(prompt: string, supersede: () => Promise<void>) {
    let resumeDecision!: () => void;
    const held = new Promise<void>((resolve) => {
      resumeDecision = resolve;
    });
    let markHeld!: () => void;
    const decisionRequested = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const routePattern = "**/rpc/preferences/readAloudForBot";
    await page.route(routePattern, async (route) => {
      markHeld();
      await held;
      await route.continue();
    });
    try {
      await composer.fill(prompt);
      await page.keyboard.press("Enter");
      await decisionRequested;
      await supersede();
      const decision = page.waitForResponse((response) =>
        response.url().endsWith("/rpc/preferences/readAloudForBot"),
      );
      const preparations: Request[] = [];
      const recordPrepare = (request: Request) => {
        if (request.url().endsWith("/rpc/voice/prepare")) preparations.push(request);
      };
      page.on("request", recordPrepare);
      try {
        resumeDecision();
        const response = await decision;
        expect(response.ok()).toBe(true);
        expect(await response.json()).toMatchObject({ json: { enabled: true } });
        try {
          await page.waitForRequest((request) => request.url().endsWith("/rpc/voice/prepare"), {
            timeout: 1_500,
          });
        } catch (error) {
          if (!(error instanceof errors.TimeoutError)) throw error;
        }
        expect(preparations).toHaveLength(0);
      } finally {
        page.off("request", recordPrepare);
      }
    } finally {
      resumeDecision();
      await page.unroute(routePattern);
    }
  }

  await checkPendingDecision("say hello again", async () => {
    // The first reply can still flip between Play and Stop as its automatic playback ends.
    const manualReply = page.getByRole("button", { name: "Speak this reply", exact: true }).last();
    let resumePrepare!: () => void;
    const heldPrepare = new Promise<void>((resolve) => {
      resumePrepare = resolve;
    });
    const preparePattern = "**/rpc/voice/prepare";
    await page.route(preparePattern, async (route) => {
      await heldPrepare;
      await route.continue().catch(() => undefined);
    });
    try {
      const manualPrepare = page.waitForRequest((request) =>
        request.url().endsWith("/rpc/voice/prepare"),
      );
      await manualReply.click();
      await manualPrepare;
      await page.getByRole("button", { name: "Stop speaking", exact: true }).first().click();
    } finally {
      resumePrepare();
      await page.unroute(preparePattern);
    }
  });

  await checkPendingDecision("say goodbye", async () => {
    await page
      .getByTestId("bots-sidebar")
      .locator(`[data-roster-bot-id="${botId}"]`)
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
    const cleared = page.waitForResponse((response) =>
      response.url().endsWith("/rpc/threads/clear"),
    );
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear", exact: true }).click();
    expect((await cleared).ok()).toBe(true);
    await expect(page.getByRole("button", { name: "Speak this reply", exact: true })).toHaveCount(
      0,
    );
  });
});
