import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";

export function isRealSandboxProvider(provider = process.env.SANDBOX_PROVIDER) {
  return provider === "e2b" || provider === "daytona" || provider === "box";
}

export function realSandboxTimeout(real: number, emulated: number) {
  if (process.env.SANDBOX_PROVIDER === "box") return Math.max(real, 300_000);
  return isRealSandboxProvider() ? real : emulated;
}

export function activeBotId(page: Page) {
  const id = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1);
  if (!id || id === "app") throw new Error(`missing bot id in ${page.url()}`);
  return id;
}

export async function rpc<T>(page: Page, procedure: string, body: unknown): Promise<T> {
  const response = await page.request.post(`/rpc/${procedure}`, { data: { json: body } });
  const parsed = (await response.json()) as { json?: T; error?: { message?: string } };
  if (!response.ok() || parsed.error) {
    throw new Error(`${procedure} ${response.status()}: ${parsed.error?.message ?? "failed"}`);
  }
  return parsed.json as T;
}

export async function openModelOnboarding(page: Page, scenario: string) {
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        json: {
          ...body.json,
          needsModel: true,
          defaultProvider: "openrouter",
          defaultModel: "openai/gpt-5.6-luna",
        },
      },
    });
  });

  const stamp = Date.now();
  await signup(page, `${scenario}-${stamp}@rakazo.test`, "password12", "Model fixture");
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible({
    timeout: 20_000,
  });

  const provider = page.getByRole("combobox", { name: "Provider", exact: true });
  await expect(provider).toContainText("OpenRouter");
  return provider;
}

export async function searchProviderCatalog(target: Page | Locator, query: string) {
  const search = target.getByPlaceholder("Search providers or models");
  const back = target.getByRole("button", { name: "Back to models", exact: true });
  const add = target.getByRole("button", { name: "Add provider", exact: true });
  await expect(search.or(back).or(add).filter({ visible: true }).first()).toBeVisible();
  if (!(await search.isVisible())) {
    if (await back.isVisible()) await back.click();
    await add.click();
  }
  await search.fill(query);
}

export async function completeOnboarding(page: Page, testInfo?: TestInfo) {
  await page.waitForURL(/\/(onboarding|app)/, { timeout: 20_000 });
  const integrations = page.getByRole("heading", {
    name: /^(Server integrations|Connect T3 Code|T3 Code connected)$/,
  });
  const chief = page.getByText("Chief", { exact: true }).first();
  await integrations.or(chief).or(page.getByText("Opening chat…")).waitFor({ timeout: 20_000 });
  if (await integrations.isVisible()) {
    // While the panel grows, scrolling Skip into view can move it between pointer down and up.
    await page.waitForFunction(() => {
      const panel = document.querySelector(".first-run-panel");
      return !panel?.getAnimations().some((animation) => animation.playState === "running");
    });
    if (testInfo) await captureScreenshot(page, testInfo, "02-connect-apps");
    await page.getByRole("button", { name: "Skip", exact: true }).click();
  }
  await page.waitForURL(/\/app\//, { timeout: 20_000 });
  await expect(page.getByText("Chief").first()).toBeVisible();
  if (testInfo) {
    await captureScreenshot(page, testInfo, "03-create-first-bot");
    await captureScreenshot(page, testInfo, "06-onboarding-complete");
  }
}

/** Fast API-based signup + default Chief bot creation for non-onboarding E2E specs. */
export async function fastSignIn(
  page: Page,
  options: { email?: string; password?: string; name?: string; createChief?: boolean } = {},
) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = options.email ?? `e2e-${stamp}@rakazo.test`;
  const password = options.password ?? "password12";
  const name = options.name ?? "E2E User";
  const response = await page.request.post("/api/auth/sign-up/email", {
    data: { email, password, name },
  });
  if (!response.ok()) {
    throw new Error(`sign-up/email ${response.status()}: ${await response.text()}`);
  }
  let botId: string | undefined;
  if (options.createChief !== false) {
    const created = await rpc<{ id: string }>(page, "bots/create", {
      name: "Chief",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      spawnKey: "onboarding:first",
    });
    botId = created.id;
    await page.goto(`/app/${botId}`);
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeEditable();
  }
  return { email, password, name, botId };
}

export async function signup(
  page: Page,
  email: string,
  password: string,
  name: string,
  testInfo?: TestInfo,
) {
  await page.goto("/sign-up");
  await expect(page.getByRole("heading", { name: "Create your CogineBot" })).toBeVisible();
  if (testInfo) await captureScreenshot(page, testInfo, "01-sign-up");
  await page.getByPlaceholder("Your name").fill(name);
  await page.getByPlaceholder("Your email address").fill(email);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
}

export async function captureScreenshot(page: Page, testInfo: TestInfo, name: string) {
  if (process.env.E2E_CAPTURE_SCREENSHOTS !== "1") return;
  const screenshotPath = testInfo.outputPath(`${name}.png`);
  await page.screenshot({
    animations: "disabled",
    caret: "hide",
    fullPage: true,
    path: screenshotPath,
  });
  await testInfo.attach(name, { contentType: "image/png", path: screenshotPath });
}

export async function openNewBot(page: Page) {
  await page.getByTestId("create-menu-trigger").click();
  await page.getByTestId("create-new-bot").click();
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "create");
  await expect(page.getByTestId("create-bot-form")).toBeVisible();
}

export async function openNewGroup(page: Page) {
  await page.getByTestId("create-menu-trigger").click();
  await page.getByTestId("create-new-group").click();
}

export async function openNewSpace(page: Page) {
  await page.getByTestId("space-menu-trigger").click();
  await page.getByTestId("create-new-space").click();
}

export async function openIntegrations(page: Page) {
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Integrations", exact: true }).click();
}

export async function openIntegrationAdd(page: Page, action: string) {
  await page.getByTestId("integration-add-menu").click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

export async function openActivityMenu(page: Page) {
  await page.getByTestId("user-menu-trigger").click();
  const activity = page.locator("button[data-activity-mode]");
  await expect(activity).toBeVisible();
  return activity;
}

export async function expectActivityMode(page: Page, enabled: boolean) {
  const activity = await openActivityMenu(page);
  await expect(activity).toHaveAttribute("aria-pressed", String(enabled));
  await expect(activity).toHaveAttribute("data-activity-mode", enabled ? "on" : "off");
  await page.keyboard.press("Escape");
}

/** Open the create form from the + picker, submit, and wait for the new chat. */
export async function createBotFromPicker(
  page: Page,
  options: {
    name?: string;
    title?: string;
    description?: string;
    computerMode?: "team" | "dedicated";
  } = {},
) {
  const name = options.name ?? "New Bot";
  await openNewBot(page);
  const form = page.getByTestId("create-bot-form");
  await form.getByRole("button", { name: "Blank bot", exact: true }).click();
  await form.locator("label:has-text('Name') input").fill(name);
  if (options.title != null) {
    await form.locator("label:has-text('Title') input").fill(options.title);
  }
  if (options.description != null) {
    await form.locator("label:has-text('Description') textarea").fill(options.description);
  }
  if (options.computerMode === "dedicated") {
    await form.getByTestId("create-bot-private").click();
  } else if (options.computerMode === "team") {
    await form.getByTestId("create-bot-team").click();
  }
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByTestId("side-panel")).not.toHaveAttribute("data-panel", "create");
}

/** Open the user Settings overlay, optionally switching to a sidebar section. */
export async function openUserSettings(
  page: Page,
  section?:
    | "general"
    | "models"
    | "memory"
    | "voice"
    | "usage"
    | "computer"
    | "billing"
    | "updates",
) {
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByTestId("user-settings");
  await expect(settings).toBeVisible();
  if (section && section !== "general") {
    await settings.getByTestId(`settings-nav-${section}`).click();
  }
  return settings;
}

/** Create a named bot via RPC for test setup (skips the + picker). */
export async function createNamedBot(
  page: Page,
  name: string,
  options: { computerMode?: "team" | "dedicated" } = {},
) {
  const bot = await rpc<{ id: string; name: string }>(page, "bots/create", {
    name,
    title: "",
    description: "",
    notifyOnFinish: true,
    computerMode: options.computerMode ?? "team",
  });
  await page.goto(`/app/${bot.id}`);
  await expect(page.getByPlaceholder(`Message ${name}`)).toBeVisible();
  return bot.id;
}
