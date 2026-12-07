import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, SpaceNavigation } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createBotFromPicker,
  openNewBot,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

for (const locale of ["en", "zh-CN"] as const) {
  test(`Bot settings role options and persistence (${locale})`, async ({ page }, testInfo) => {
    await signup(page, `bot-role-${locale}-${Date.now()}@rakazo.test`, "password12", "Bot Roles");
    await completeOnboarding(page);
    await page.goto("/app");
    await page.waitForURL(/\/app\/[^/]+$/);
    const botId = activeBotId(page);

    if (locale === "zh-CN") {
      const account = await openUserSettings(page);
      await account.getByTestId("ui-locale-select").click();
      await account.getByRole("option", { name: "简体中文", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await page.reload();
    }

    const settings = page.getByTestId("bot-settings");
    const role = settings.getByLabel(locale === "en" ? "Role" : "角色", { exact: true });
    const openSettings = () =>
      page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();

    await openSettings();
    await expect(role.locator("option")).toHaveText(
      locale === "en"
        ? ["General", "Product", "Coding", "Review", "Testing"]
        : ["通用", "产品", "编程", "审查", "测试"],
    );
    await captureScreenshot(page, testInfo, `bot-role-before-${locale}`);

    for (const value of ["product", "review"] as const) {
      const saved = page.waitForResponse(
        (response) => response.ok() && new URL(response.url()).pathname === "/rpc/bots/update",
      );
      await role.selectOption(value);
      await saved;
      expect((await rpc<Bot>(page, "bots/get", { botId })).role).toBe(value);
      await page.reload();
      await openSettings();
      await expect(role).toHaveValue(value);
      await captureScreenshot(page, testInfo, `bot-role-${value}-${locale}`);
    }
  });
}

test("bot creation, editing, and deletion persist", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `bot-crud-${stamp}@rakazo.test`, "password12", "Bot CRUD");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const botList = page.locator("aside").first();
  await expect(botList.getByRole("button", { name: /^Chief/ })).toBeVisible();

  let createFailed = false;
  let resolveCreateAborted!: () => void;
  const createAborted = new Promise<void>((resolve) => {
    resolveCreateAborted = resolve;
  });
  await page.route("**/rpc/bots/create", async (route) => {
    createFailed = true;
    await route.abort("failed");
    resolveCreateAborted();
  });
  await openNewBot(page);
  const form = page.getByTestId("create-bot-form");
  await form.getByRole("button", { name: "Blank bot", exact: true }).click();
  await form.locator("label:has-text('Name') input").fill("New Bot");
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await createAborted;
  // Failed create keeps the form open on the current bot chat.
  await expect(page.getByPlaceholder("Message Chief")).toBeVisible();
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "create");
  await expect(page.getByTestId("create-bot-error")).toBeVisible();
  expect(createFailed).toBe(true);
  await page.unroute("**/rpc/bots/create");
  await page.getByRole("button", { name: "Cancel new bot" }).click();
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "closed");

  let failedPostCreateRefresh = false;
  await page.route("**/rpc/spaces/list", async (route) => {
    if (failedPostCreateRefresh) {
      await route.fallback();
      return;
    }
    failedPostCreateRefresh = true;
    await route.abort("failed");
  });
  await createBotFromPicker(page);
  await expect(page.getByPlaceholder("Message New Bot")).toBeVisible();
  await expect.poll(() => failedPostCreateRefresh).toBe(true);
  await page.unroute("**/rpc/spaces/list");
  await expect(botList.getByRole("button", { name: /^New Bot/ })).toBeVisible();
  await page.waitForURL(/\/app\/[^/]+$/);
  const deletedBotPath = new URL(page.url()).pathname;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(500);
  expect(new URL(page.url()).pathname).toBe(deletedBotPath);
  await captureScreenshot(page, testInfo, "27-created-bot");

  await page.locator("main").getByRole("button", { name: "New Bot", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings.getByRole("heading", { name: "Bot settings", exact: true })).toBeVisible();
  const nameInput = settings.getByLabel("Name", { exact: true });
  const titleInput = settings.getByLabel("Title", { exact: true });
  const descriptionInput = settings.getByLabel("Description", { exact: true });
  const longTitle = `Market researcher ${"and source verifier ".repeat(9)}`;
  const normalizedLongTitle = longTitle.trim();
  expect(longTitle.length).toBeGreaterThan(160);
  await nameInput.fill("Researcher");
  await nameInput.blur();
  await titleInput.fill(longTitle);
  await titleInput.blur();
  await descriptionInput.fill("Finds reliable sources and turns them into concise briefs.");
  await descriptionInput.blur();
  await page.getByTestId("avatar-studio-trigger").click();
  const studio = page.getByTestId("avatar-studio");
  await expect(studio).toBeVisible();
  await expect(studio.getByTestId("avatar-studio-bot-tab")).toBeVisible();
  await studio.getByRole("button", { name: "triangle", exact: true }).click();
  await studio.getByRole("button", { name: "Color #E4C05D" }).click();
  await studio.press("Escape");
  await expect(studio).toBeHidden();
  await expect(settings.getByRole("status")).toHaveText("Saved");
  await expect(botList.getByRole("button", { name: /^Researcher/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Researcher")).toBeVisible();

  await expect(settings).toBeVisible();
  await expect(nameInput).toHaveValue("Researcher");
  await expect(titleInput).toHaveValue(normalizedLongTitle);
  await expect(descriptionInput).toHaveValue(
    "Finds reliable sources and turns them into concise briefs.",
  );
  await settings.getByTestId("avatar-studio-trigger").click();
  await expect(studio).toBeVisible();
  await expect(studio.getByRole("button", { name: "triangle", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(studio.getByRole("button", { name: "Color #E4C05D" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await studio.press("Escape");
  const modelSelect = settings.getByRole("combobox", { name: "Model", exact: true });
  const teamComputer = settings.getByRole("button", { name: "Team" });
  const openWork = settings.getByTestId("bot-scratchpad");
  await expect(teamComputer).toBeVisible();
  await expect(modelSelect).toBeVisible();
  await expect(openWork).toBeHidden();
  await expect(settings.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Recover computer" })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Reset computer" })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "Update computer" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "27a-settings-panel");
  await settings.getByRole("button", { name: "Disabled tools" }).click();
  const disabledTools = settings.getByLabel("Disabled tools");
  await expect(disabledTools).toBeVisible();
  await disabledTools.fill("not_a_tool");
  await disabledTools.press("Enter");
  await expect(settings.getByText("Unknown tool")).toBeVisible();
  await disabledTools.fill("web_search");
  await disabledTools.press("Enter");
  await expect(settings.getByText("web_search", { exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "27c-disabled-builtin-tools");
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await settings.getByRole("button", { name: "Open work" }).click();
  await expect(openWork).toBeVisible();
  await settings.getByRole("button", { name: "Back", exact: true }).click();
  await expect(teamComputer).toBeVisible();
  await expect(modelSelect).toBeVisible();
  await expect(modelSelect).toContainText("Space default");
  await modelSelect.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "27a-bot-settings-model");
  await page.getByTitle("Agent computer", { exact: true }).click();
  const sidePanel = page.getByTestId("side-panel");
  await expect(sidePanel).toHaveAttribute("data-panel", "computer");
  await expect(page.getByRole("button", { name: "Show settings" })).toBeVisible();
  // Overlay may flash during boot or never appear (already ready/asleep/stopped). Assert panel
  // chrome, then wait until any overlay has cleared — avoid Locator.or() strict-mode multi-hits.
  const bootOverlay = page.getByText(/Booting up .* computer/);
  await expect(sidePanel.getByTestId("computer-preview")).toBeVisible();
  await expect(bootOverlay).toBeHidden();
  await expect(sidePanel.getByText("Teach a task")).toHaveCount(0);
  await expect(sidePanel.getByTestId("teach-start-button")).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Recover computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Reset computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Update computer" })).toHaveCount(0);
  await expect(sidePanel.getByRole("button", { name: "Take control" })).toHaveCount(0);
  await expect(sidePanel.getByTestId("computer-more-button")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "27b-computer-panel");
  await page.getByRole("button", { name: "Show settings" }).click();

  await nameInput.fill("Atlas");
  await nameInput.blur();
  await titleInput.fill("Research lead");
  await titleInput.blur();
  await descriptionInput.fill("Builds durable, source-backed research briefs.");
  await descriptionInput.blur();
  await expect(settings.getByRole("status")).toHaveText("Saved");
  await expect(botList.getByRole("button", { name: /^Atlas/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();
  await captureScreenshot(page, testInfo, "28-edited-bot-profile");

  await page.reload();
  await expect(botList.getByRole("button", { name: /^Atlas/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Atlas")).toBeVisible();
  await page.locator("main").getByRole("button", { name: "Atlas", exact: true }).click();
  await expect(nameInput).toHaveValue("Atlas");
  await expect(titleInput).toHaveValue("Research lead");
  await expect(descriptionInput).toHaveValue("Builds durable, source-backed research briefs.");
  await captureScreenshot(page, testInfo, "29-reloaded-bot-profile");

  // Wrap in the narrow dialog without pushing Delete below the Playwright viewport.
  const longUnbrokenName = "A".repeat(48);
  expect(longUnbrokenName.length).toBe(48);
  await nameInput.fill(longUnbrokenName);
  await nameInput.blur();
  await expect(settings.getByRole("status")).toHaveText("Saved");
  const longNameBot = botList.getByRole("button", {
    name: new RegExp(`^${longUnbrokenName}`),
  });
  await expect(longNameBot).toBeVisible();
  await expect(page.getByPlaceholder(`Message ${longUnbrokenName}`)).toBeVisible();

  await longNameBot.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("alertdialog", {
    name: `Delete ${longUnbrokenName}?`,
  });
  await expect(deleteDialog).toBeVisible();
  await captureScreenshot(page, testInfo, "30-delete-bot-confirmation");
  await deleteDialog.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(botList.getByText(longUnbrokenName, { exact: true })).toHaveCount(0);
  await expect(botList.getByRole("button", { name: /^Chief/ })).toBeVisible();
  await page.waitForURL((url) => url.pathname !== deletedBotPath);

  await page.goto(deletedBotPath);
  await page.waitForURL((url) => url.pathname !== deletedBotPath);
  await expect(botList.getByText(longUnbrokenName, { exact: true })).toHaveCount(0);
  await expect(botList.getByRole("button", { name: /^Chief/ })).toBeVisible();
  await expect(page.getByPlaceholder("Message Chief")).toBeVisible();
  await captureScreenshot(page, testInfo, "31-deleted-bot-fallback");
});

test("keeps the shared Bot notification setting across live updates and other saves", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `shared-notification-${stamp}@rakazo.test`, "password12", "Shared Setting");
  await completeOnboarding(page);
  await page.waitForURL(/\/app\/[^/]+$/);
  const botId = activeBotId(page);
  await expect.poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).status).toBe("idle");
  await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  const notifications = settings.getByRole("switch", { name: "Notifications", exact: true });
  await expect(notifications).toBeChecked();
  const head = await rpc<{ cursor: number }>(page, "threads/head", { botId });

  const rosterPreference = (value: boolean) =>
    page.waitForResponse(async (response) => {
      if (!response.ok() || new URL(response.url()).pathname !== "/rpc/spaces/list") return false;
      const body = (await response.json()) as { json: SpaceNavigation };
      return body.json.current.bots.some((bot) => bot.id === botId && bot.notifyOnFinish === value);
    });
  const externalOff = rosterPreference(false);
  await rpc(page, "bots/update", { botId, notifyOnFinish: false });
  await externalOff;
  await expect(notifications).not.toBeChecked();
  const replayed = await replayNotificationUpdate(page, botId, head.cursor);
  expect(replayed).toMatchObject({ botId, type: "bot.updated" });
  expect(replayed.seq).toBeGreaterThan(head.cursor);

  const aloud = settings.getByRole("switch", { name: "Read replies aloud", exact: true });
  const manualSaved = page.waitForResponse(
    (response) => response.ok() && new URL(response.url()).pathname === "/rpc/bots/update",
  );
  await aloud.click();
  const manualPatch = (await manualSaved).request().postDataJSON() as {
    json: Record<string, unknown>;
  };
  expect(manualPatch.json).toMatchObject({ botId, autoSpeak: true });
  expect(manualPatch.json).not.toHaveProperty("notifyOnFinish");
  expect((await rpc<Bot>(page, "bots/get", { botId })).notifyOnFinish).toBe(false);

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let captured!: () => void;
  const ownCaptured = new Promise<void>((resolve) => {
    captured = resolve;
  });
  let ownPatch: unknown;
  await page.route("**/rpc/bots/update", async (route) => {
    ownPatch = route.request().postDataJSON();
    captured();
    await held;
    await route.continue();
  });
  try {
    await notifications.click();
    await ownCaptured;
    expect(ownPatch).toEqual({ json: { botId, notifyOnFinish: true } });
    await expect(notifications).toBeChecked();
    await expect(notifications).toBeDisabled();
    const externalOn = rosterPreference(true);
    await rpc(page, "bots/update", { botId, notifyOnFinish: true });
    await externalOn;
    const externalOffAgain = rosterPreference(false);
    await rpc(page, "bots/update", { botId, notifyOnFinish: false });
    await externalOffAgain;
    expect((await rpc<Bot>(page, "bots/get", { botId })).notifyOnFinish).toBe(false);
    await expect(notifications).toBeChecked();
    await expect(notifications).toBeDisabled();
    const ownSaved = page.waitForResponse(
      (response) => response.ok() && new URL(response.url()).pathname === "/rpc/bots/update",
    );
    const acceptedRoster = rosterPreference(true);
    release();
    await ownSaved;
    await acceptedRoster;
    await expect(notifications).toBeChecked();
    await expect(notifications).toBeEnabled();
    expect((await rpc<Bot>(page, "bots/get", { botId })).notifyOnFinish).toBe(true);
    await notifications.scrollIntoViewIfNeeded();
    await captureScreenshot(page, testInfo, "a3-shared-notification-setting");
  } finally {
    release();
    await page.unroute("**/rpc/bots/update");
  }
});

async function replayNotificationUpdate(page: Page, botId: string, cursor: number) {
  return page.evaluate(
    async ({ botId, cursor }) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await fetch("/rpc/threads/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: { botId, cursor } }),
          signal: controller.signal,
        });
        if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream"))
          throw new Error(`Thread replay failed: ${response.status}`);
        reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Thread replay ended before the preference update");
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const boundary = buffer.indexOf("\n\n");
            if (boundary === -1) break;
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame.split("\n").find((line) => line.startsWith("data: "));
            if (!data) continue;
            const event = (
              JSON.parse(data.slice(6)) as {
                json?: { type: string; botId: string; seq: number };
              }
            ).json;
            if (event?.type === "bot.updated" && event.botId === botId && event.seq > cursor)
              return event;
          }
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
        await reader?.cancel().catch(() => undefined);
      }
    },
    { botId, cursor },
  );
}

test("retries an individual bot setting and applies avatar colors to the panel", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1080 });
  await signup(page, `bot-setting-retry-${Date.now()}@example.test`, "password12", "Settings Test");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "bots/update", {
    botId,
    color: "#3B82F6::shape_0",
    description: "Diagnose and repair failing builds.",
  });
  await page.reload();
  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("bot-settings");
  const name = settings.getByLabel("Name", { exact: true });
  const patches: Array<Record<string, unknown>> = [];
  await page.route("**/rpc/bots/update", async (route) => {
    patches.push(route.request().postDataJSON().json);
    if (patches.length === 1) await route.abort("failed");
    else await route.continue();
  });
  await name.fill("Builder");
  await name.blur();
  await expect(name).toHaveValue("Builder");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(settings.getByRole("alert")).toBeVisible();
  await captureScreenshot(page, testInfo, "bot-settings-field-error");
  await settings.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(settings.getByRole("status")).toHaveText("Saved");
  expect(patches).toEqual([
    { botId, name: "Builder" },
    { botId, name: "Builder" },
  ]);
  await captureScreenshot(page, testInfo, "bot-settings-saved");
  await page.unroute("**/rpc/bots/update");

  const avatar = settings.getByTestId("avatar-studio-trigger");
  const studio = page.getByTestId("avatar-studio");
  const accent = () =>
    settings.evaluate((panel) => getComputedStyle(panel).getPropertyValue("--bot").trim());
  const original = await accent();
  await avatar.click();
  await studio.getByRole("button", { name: "Color #F5A15D", exact: true }).click();
  await expect.poll(accent).not.toBe(original);
  await captureScreenshot(page, testInfo, "bot-settings-avatar-accent");
  await studio.press("Escape");
  await expect(settings.getByRole("status")).toHaveText("Saved");
  await rpc(page, "bots/update", { botId, color: "#FFFFFF::shape_0" });
  await page.reload();
  await expect(settings).toBeVisible();
  await expect
    .poll(accent)
    .toBe(
      await settings.evaluate((panel) =>
        getComputedStyle(panel).getPropertyValue("--primary").trim(),
      ),
    );
  await captureScreenshot(page, testInfo, "bot-settings-white-accent");
  await expect(settings.getByLabel("Name", { exact: true })).toHaveValue("Builder");
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).color)
    .toMatch(/^#FFFFFF/i);
});

test("Bot settings offer the selected connection's confirmed subscription models", async ({
  page,
}, testInfo) => {
  const sol = "gpt-6.2-sol";
  const astra = "gpt-6.2-astra";
  const provider = "openai-codex";
  const id = "fixture-subscription";
  let directory: string[] | null = null;
  await page.route("**/rpc/models/credentials", async (route) => {
    if (!route.request().postDataJSON()?.json?.includeBotModels) return route.fallback();
    return route.fulfill({
      json: {
        json: [
          {
            id,
            provider,
            label: "Subscription",
            authKind: "oauth",
            hasKey: false,
            isDefault: true,
            connectionRevision: 1,
            modelId: sol,
            botModelIds: directory,
          },
        ],
      },
    });
  });
  await signup(page, `bot-models-${Date.now()}@example.test`, "password12", "Model Picker");
  await completeOnboarding(page);
  await page.locator("main").getByRole("button", { name: "Chief", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  const model = settings.getByRole("combobox", { name: "Model", exact: true });
  const retry = settings.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(model.locator("option")).toHaveCount(1);
  directory = [sol, astra];
  await retry.click();
  await expect(model.locator("option")).toHaveText([
    /Space default/,
    `Subscription · ${sol}`,
    `Subscription · ${astra}`,
  ]);
  // A native popup is outside the browser screenshot. Expand the same select to show its options.
  const select = settings
    .locator("select")
    .filter({ has: page.locator("option", { hasText: astra }) });
  await select.evaluate((element: HTMLSelectElement) => {
    element.size = element.options.length;
    element.style.height = "auto";
  });
  await select.scrollIntoViewIfNeeded();
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await captureScreenshot(page, testInfo, `bot-settings-subscription-models-${theme}`);
  }
});

test("shows bot holding summary in sidebar, chat header, and open work panel", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `holdings-${stamp}@rakazo.test`, "password12", "Holdings View");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  const sidebarRow = page.locator("aside").first().locator(`[data-roster-bot-id="${botId}"]`);
  await expect(sidebarRow).toBeVisible();
  await expect(page.getByTestId("bot-holding-summary")).toHaveCount(0);

  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Open work" }).click();

  const scratchpad = settings.getByTestId("bot-scratchpad");
  await expect(scratchpad).toBeVisible();
  await expect(scratchpad.getByTestId("bot-holding-standing")).toBeVisible();

  const input = scratchpad.getByLabel("New open-work item");
  await input.fill("Follow up release notes");
  await scratchpad.getByRole("button", { name: "Add", exact: true }).click();
  await expect(scratchpad.getByText("Follow up release notes")).toBeVisible();

  await input.fill("Check staging health");
  await scratchpad.getByRole("button", { name: "Add", exact: true }).click();
  await expect(scratchpad.getByText("Check staging health")).toBeVisible();

  const checkboxes = scratchpad.getByRole("checkbox", { name: "Complete" });
  await checkboxes.first().click();

  await expect(page.getByTestId("bot-holding-summary")).toContainText("Holding 1");
  await expect(sidebarRow).toContainText("Holding 1");
  await expect(scratchpad.getByRole("button", { name: /Closed \(1\)/ })).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await captureScreenshot(page, testInfo, `bot-settings-holdings-${theme}`);
  }
});
