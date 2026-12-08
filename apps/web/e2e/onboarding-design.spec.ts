import { writeFile } from "node:fs/promises";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { rpc, signup } from "./helpers";

const credentials = { email: "sam@example.test", password: "fixture-password" };
const demo = (page: Page) => page.locator(".first-run-demo");
const sso = { name: "Acme SSO", availability: "available" };

async function screenshot(page: Page, info: TestInfo, theme: string, ...boards: string[]) {
  await page.mouse.move(2, 780);
  for (const board of boards) {
    const name = `ab-${board}-${theme}`;
    const destination = info.outputPath(`${name}.png`);
    await page.screenshot({ path: destination, animations: "disabled", caret: "hide" });
    await info.attach(name, { contentType: "image/png", path: destination });
    const measurements = await page.evaluate(() => {
      const visible = [
        ".first-run-stage",
        ".first-run-demo-window",
        ".first-run-demo-progress",
        ".first-run-top a",
        ".first-run-crew",
        ".first-run-panel",
        ".first-run-panel h1",
        ".first-run-panel p",
        ".first-run-panel label",
        ".first-run-panel input",
        ".first-run-panel button",
        ".first-run-replay",
        "[data-testid=chief-welcome-bubble]",
        'fieldset[aria-label="T3 Code"]',
      ];
      const nodes = Array.from(document.querySelectorAll(visible.join(",")));
      return nodes.flatMap((node) => {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        if (rect.width === 0 || rect.height === 0 || style.visibility !== "visible") return [];
        return [
          {
            element: node.tagName.toLowerCase(),
            name: node.getAttribute("aria-label") ?? node.getAttribute("placeholder") ?? "",
            text: node.childElementCount === 0 ? node.textContent?.trim() : undefined,
            bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            color: style.color,
            background: style.backgroundColor,
            radius: style.borderRadius,
            padding: style.padding,
            gap: style.gap,
            shadow: style.boxShadow,
          },
        ];
      });
    });
    const measurementPath = info.outputPath(`${name}-measurements.json`);
    await writeFile(measurementPath, JSON.stringify(measurements, null, 2));
    await info.attach(`${name}-measurements`, {
      contentType: "application/json",
      path: measurementPath,
    });
  }
}

async function fillSignup(page: Page) {
  await page.getByLabel("Name", { exact: true }).fill("Sample User");
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
}

async function authFixture(page: Page, primarySso = false, secondarySso = false) {
  await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
  await page.route("**/api/auth/capabilities", (route) =>
    route.fulfill({
      json: {
        passwordAuth: !primarySso,
        sso: primarySso || secondarySso ? sso : null,
        passwordReset: !primarySso,
        resetUrl: primarySso ? null : "http://localhost/reset-password",
      },
    }),
  );
}

async function modelFixture(page: Page) {
  await page.route("**/rpc/me", async (route) => {
    const response = await route.fetch();
    const { json } = await response.json();
    await route.fulfill({
      response,
      json: {
        json: {
          ...json,
          needsModel: true,
          defaultProvider: "openrouter",
          defaultModel: "openai/gpt-6-luna",
        },
      },
    });
  });
  await page.route("**/rpc/models/list", async (route) => {
    const response = await route.fetch();
    const { json } = await response.json();
    const entry = (provider: string, id: string, label: string, extra = {}) => ({
      ...json.find((item: { provider: string }) => item.provider === provider),
      id,
      label,
      thinkingLevels: ["off", "low", "medium"],
      ...extra,
    });
    await route.fulfill({
      response,
      json: {
        json: [
          entry("openrouter", "openai/gpt-6-luna", "OpenAI: GPT-6 Luna", {
            catalogProbe: true,
            inferenceProbe: true,
          }),
          entry("anthropic", "claude-sonnet-5.5", "Claude Sonnet 5.5", {
            catalogProbe: true,
            inferenceProbe: true,
          }),
          entry("openai-codex", "gpt-6.1", "GPT-6.1", { auth: "oauth" }),
          json.find((item: { provider: string }) => item.provider === "openai-compatible"),
        ],
      },
    });
  });
}

async function provider(page: Page, label: string) {
  await page.getByRole("combobox", { name: "Provider", exact: true }).click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

async function integrationsFixture(page: Page, canConfigure: boolean, needsSetup = false) {
  await page.route("**/rpc/integrationSetup/get", (route) =>
    route.fulfill({
      json: {
        json: {
          canConfigure,
          needsSetup,
          webUrl: "http://localhost/integrations/setup",
          providers: [],
        },
      },
    }),
  );
  await page.route("**/rpc/nativeConnectors/status", (route) =>
    route.fulfill({
      json: {
        json: { canConfigure, callbackUri: "http://localhost/callback", configurations: [] },
      },
    }),
  );
}

async function t3Approval(page: Page, button: Locator, takeScreenshot: () => Promise<void>) {
  await page.context().route("http://127.0.0.1:3773/authorize**", (route) => {
    const authorize = new URL(route.request().url());
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    expect(callback.origin).toBe(new URL(page.url()).origin);
    callback.searchParams.set("code", "fake-t3-code");
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    return route.fulfill({
      contentType: "text/html",
      body: `<a href="${callback.href.replaceAll("&", "&amp;")}">Approve</a>`,
    });
  });
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await expect(popup.getByRole("link", { name: "Approve" })).toBeVisible();
  await takeScreenshot();
  await popup.getByRole("link", { name: "Approve" }).click();
}

async function sendCodingRequest(page: Page, text: string) {
  const composer = page.locator('[name="chat-message"]');
  await composer.fill(text);
  await composer.press("Enter");
}

test.describe.configure({ mode: "parallel" });
for (const theme of ["light", "dark"] as const) {
  test.describe(`first-run artboards · ${theme}`, () => {
    test.skip(process.env.AGENT_RUNTIME !== "scripted", "Requires the offline scripted runtime");
    test.use({ colorScheme: theme, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

    test("welcome timeline and interruption", async ({ page }, info) => {
      await authFixture(page);
      await page.clock.install();
      await page.goto("/sign-up");
      const replay = page.getByRole("button", { name: "Replay demo" });
      await expect(replay).toBeVisible();
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 200)));
      await replay.click({ force: true });
      await expect(demo(page)).toBeVisible();
      await page.clock.runFor(1250);
      await expect(page.locator(".first-run-cable")).toHaveAttribute("data-state", "waiting");
      await screenshot(page, info, theme, "welcome-1");
      await page.clock.runFor(950);
      await expect(page.locator(".first-run-cable")).toHaveAttribute("data-state", "connected");
      await screenshot(page, info, theme, "welcome-2");
      await page.clock.runFor(5100);
      await expect(demo(page).getByText("Edge cases", { exact: true })).toBeVisible();
      await expect(demo(page).getByText("Done when", { exact: true })).toHaveCount(0);
      await screenshot(page, info, theme, "welcome-3");
      await page.clock.runFor(5600);
      await expect(
        demo(page).getByText("✎ Edit src/cart/cart-store.ts +18", { exact: true }),
      ).toBeVisible();
      await expect(demo(page).getByText("▶ pnpm test orders", { exact: true })).toHaveCount(0);
      await screenshot(page, info, theme, "welcome-4");
      await page.clock.runFor(7100);
      await expect(demo(page).getByText("Ready for your review.", { exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Create your CogineBot" })).toHaveCount(0);
      await screenshot(page, info, theme, "welcome-5");
      await page.clock.runFor(900);
      await expect(page.getByRole("heading", { name: "Create your CogineBot" })).toBeVisible();
      await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
      await screenshot(page, info, theme, "welcome-6");
      await page.getByRole("button", { name: "Replay demo" }).click({ force: true });
      await page.clock.runFor(11_000);
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Sign in to CogineBot" })).toBeVisible();
      await expect(demo(page)).toHaveAttribute("data-demo-stage", "3");
      await page.clock.runFor(5000);
      await expect(demo(page)).toHaveAttribute("data-demo-stage", "3");
      await screenshot(page, info, theme, "welcome-7");
      await page.evaluate(() => localStorage.setItem("rakazo.hasSignedIn", "1"));
      await page.clock.resume();
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Sign in to CogineBot" })).toBeVisible();
      await screenshot(page, info, theme, "welcome-8");
    });

    test("auth panels, errors and email recovery", async ({ page }, info) => {
      await authFixture(page);
      let rejectSignup!: () => void;
      const pending = new Promise<void>((resolve) => {
        rejectSignup = resolve;
      });
      await page.route("**/api/auth/sign-up/email", async (route) => {
        await pending;
        await route.fulfill({ status: 403, json: { code: "REGISTRATION_CLOSED" } });
      });
      await page.route("**/api/auth/request-password-reset", (route) =>
        route.fulfill({ json: { status: true } }),
      );
      await page.goto("/sign-up");
      await expect(page.getByLabel("Email", { exact: true })).toHaveCSS("height", "44px");
      await expect(page.locator(".first-run-panel")).toHaveCSS("border-radius", "20px");
      const heading = page.getByRole("heading", { name: "Create your CogineBot" });
      await expect(heading).toHaveCSS("font-size", "26px");
      await expect(heading).toHaveCSS("font-weight", "650");
      await screenshot(page, info, theme, "auth-1", "auth-2");
      await fillSignup(page);
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page.getByRole("button", { name: "Working…" })).toBeDisabled();
      await screenshot(page, info, theme, "auth-6");
      rejectSignup();
      await expect(page.getByRole("alert")).toHaveText("Registration is closed");
      await screenshot(page, info, theme, "auth-5");
      await page.goto("/sign-in");
      await expect(page.getByRole("button", { name: "Continue with email" })).toBeVisible();
      await screenshot(page, info, theme, "auth-4");
      const email = page.getByLabel("Email", { exact: true });
      await email.fill(credentials.email);
      await email.focus();
      await screenshot(page, info, theme, "auth-3");
      await page.getByRole("link", { name: "Forgot password?" }).click();
      await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
      await screenshot(page, info, theme, "auth-7");
      await page.getByRole("button", { name: "Send reset link" }).click();
      await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
      await screenshot(page, info, theme, "auth-8");
    });

    for (const primary of [false, true]) {
      test(`auth ${primary ? "SSO only" : "SSO and password"}`, async ({ page }, info) => {
        await authFixture(page, primary, !primary);
        await page.goto("/sign-in");
        await expect(page.getByRole("button", { name: "Continue with Acme SSO" })).toBeVisible();
        await screenshot(page, info, theme, primary ? "auth-10" : "auth-9");
      });
    }

    test("model key, probe, rejected key, saving and saved warning", async ({ page }, info) => {
      await modelFixture(page);
      let resolveSave!: () => void;
      const pending = new Promise<void>((resolve) => {
        resolveSave = resolve;
      });
      let rejected = false;
      await page.route("**/rpc/models/probeCatalog", (route) =>
        rejected
          ? route.fulfill({
              status: 401,
              json: { json: { code: "UNAUTHORIZED", status: 401, message: "Rejected" } },
            })
          : route.fulfill({
              json: {
                json: {
                  models: [
                    "openai/gpt-6-luna",
                    ...Array.from({ length: 341 }, (_, index) => `fixture/model-${index}`),
                  ],
                },
              },
            }),
      );
      await page.route("**/rpc/models/connect", async (route) => {
        await pending;
        await route.fulfill({
          json: {
            json: { id: "fake-model-connection", connectionRevision: 1, inferenceStatus: "rate" },
          },
        });
      });
      await signup(
        page,
        `design-key-${theme}-${Date.now()}@example.test`,
        "password12",
        "Sample User",
      );
      await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
      const key = page.getByLabel("API key", { exact: true });
      await key.fill("fixture-model-key");
      await screenshot(page, info, theme, "model-1", "model-2");
      const probe = page.getByRole("button", { name: "Test API key", exact: true });
      await probe.click();
      await expect(page.getByText(/Models list OK/)).toBeVisible();
      await screenshot(page, info, theme, "model-3");
      rejected = true;
      await key.fill("fixture-rejected-key");
      await probe.click();
      await expect(page.getByText(/rejected the API key/)).toBeVisible();
      await screenshot(page, info, theme, "model-4");
      await key.fill("fixture-model-key");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
      await screenshot(page, info, theme, "model-8");
      resolveSave();
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Saved. The provider is rate-limiting requests." }),
      ).toBeVisible();
      await screenshot(page, info, theme, "model-9", "model-10");
    });

    test("subscription, device code and compatible endpoint", async ({ page, context }, info) => {
      await modelFixture(page);
      await context.route("https://auth.openai.com/codex/device", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><p>Offline approval fixture</p>",
        }),
      );
      await page.route("**/rpc/models/beginOAuth", (route) =>
        route.fulfill({
          json: {
            json: {
              mode: "device-code",
              loginId: "fixture-device-login",
              verificationUri: "https://auth.openai.com/codex/device",
              userCode: "K7QF-M2XD",
              expiresInSeconds: 900,
            },
          },
        }),
      );
      await page.route("**/rpc/models/completeOAuth", (route) =>
        route.fulfill({ json: { json: { status: "pending" } } }),
      );
      await page.route("**/rpc/models/probeOpenAiCompatible", (route) =>
        route.fulfill({
          json: { json: { models: ["qwen3-coder-30b", "fixture-model-a", "fixture-model-b"] } },
        }),
      );
      await signup(
        page,
        `design-provider-${theme}-${Date.now()}@example.test`,
        "password12",
        "Sample User",
      );
      await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
      await provider(page, "Anthropic");
      await expect(page.getByRole("button", { name: "Sign in with Claude Pro/Max" })).toBeVisible();
      await screenshot(page, info, theme, "model-5");
      await provider(page, "ChatGPT");
      const popup = page.waitForEvent("popup");
      await page.getByRole("button", { name: /Sign in with ChatGPT/ }).click();
      await expect(page.getByText("K7QF-M2XD", { exact: true })).toBeVisible();
      await screenshot(page, info, theme, "model-6");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await (await popup).close().catch(() => undefined);
      await provider(page, "OpenAI-compatible");
      await page.getByLabel("OpenAI-compatible server URL").fill("http://127.0.0.1:8000/v1");
      await page.getByRole("button", { name: "Find models" }).click();
      await expect(page.getByText("Found 3 models.", { exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Models from server" })).toContainText(
        "qwen3-coder-30b",
      );
      await screenshot(page, info, theme, "model-7");
    });

    test("connect T3, expand advanced settings and open Chief", async ({ page }, info) => {
      await integrationsFixture(page, true);
      let openChat!: () => void;
      const opening = new Promise<void>((resolve) => {
        openChat = resolve;
      });
      await page.route("**/rpc/onboarding/start", async (route) => {
        await opening;
        await route.continue();
      });
      await signup(
        page,
        `design-t3-owner-${theme}-${Date.now()}@example.test`,
        "password12",
        "Sample User",
      );
      const heading = page.getByRole("heading", { name: "Connect T3 Code", exact: true });
      await expect(heading).toBeVisible();
      await screenshot(page, info, theme, "t3-1", "t3-2");
      const advanced = page.getByRole("button", { name: "Advanced options" });
      await advanced.click();
      await expect(page.getByRole("button", { name: "Direct MCP" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add application" })).toBeVisible();
      await screenshot(page, info, theme, "t3-7");
      await advanced.click();
      const connect = page.getByRole("button", { name: "Connect T3 Code", exact: true });
      await t3Approval(page, connect, async () => {
        await expect(page.getByRole("button", { name: "Connecting…" })).toBeDisabled();
        await screenshot(page, info, theme, "t3-3");
      });
      await expect(page.getByRole("heading", { name: "T3 Code connected" })).toBeVisible();
      await screenshot(page, info, theme, "t3-4");
      await advanced.click();
      await expect(page.getByRole("button", { name: "Direct MCP" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add application" })).toBeVisible();
      await screenshot(page, info, theme, "t3-8");
      await advanced.click();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByText("Opening chat…", { exact: true })).toBeVisible();
      await screenshot(page, info, theme, "t3-11");
      openChat();
      await expect(page.getByTestId("chief-welcome-bubble")).toBeVisible();
      await expect(page.getByText("T3 Code connected", { exact: true })).toBeVisible();
      await screenshot(page, info, theme, "chief-3", "chief-4");
      await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
      await page.reload();
      await expect(page.getByText("T3 Code 已连接", { exact: true })).toBeVisible();
      await screenshot(page, info, theme, "chief-6");
    });

    for (const setup of ["missing", "member", "server"] as const) {
      test(`T3 setup as ${setup}`, async ({ page }, info) => {
        await integrationsFixture(page, setup !== "member", setup === "server");
        const status = setup === "missing" ? "missing" : setup === "member" ? "ready" : null;
        await page.route("**/rpc/mcp/servers/localT3Setup", (route) =>
          route.fulfill({ json: { json: status } }),
        );
        await signup(
          page,
          `design-t3-${setup}-${theme}-${Date.now()}@example.test`,
          "password12",
          "Sample User",
        );
        if (setup === "server") {
          await expect(page.getByRole("heading", { name: "Server integrations" })).toBeVisible();
          await expect(page.getByRole("button", { name: "Direct MCP" })).toBeVisible();
          await expect(page.getByRole("button", { name: "Add application" })).toBeVisible();
          await screenshot(page, info, theme, "t3-10");
        } else if (setup === "member") {
          await expect(page.getByRole("button", { name: "Connect T3 Code" })).toBeVisible();
          await expect(page.getByRole("button", { name: "Advanced options" })).toHaveCount(0);
          await screenshot(page, info, theme, "t3-9");
        } else {
          await expect(page.getByRole("link", { name: "Get T3 Code" })).toBeVisible();
          await screenshot(page, info, theme, "t3-5", "t3-6");
          await page.getByRole("button", { name: "Skip", exact: true }).click();
          await expect(page.getByTestId("chief-welcome-bubble")).toBeVisible();
          await sendCodingRequest(page, "Fix the flaky sign-in test in the shop repo.");
          await expect(
            page.getByRole("group", { name: "T3 Code" }).getByRole("link", { name: "Get T3 Code" }),
          ).toBeVisible();
          await screenshot(page, info, theme, "needt3-7", "needt3-8");
        }
      });
    }

    test("Chief prompts for T3 and resumes the requested work", async ({ page }, info) => {
      await integrationsFixture(page, false);
      await signup(
        page,
        `design-chief-${theme}-${Date.now()}@example.test`,
        "password12",
        "Sample User",
      );
      await page.getByRole("button", { name: "Skip", exact: true }).click();
      const chief = page.getByTestId("chief-welcome-bubble");
      await expect(chief).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Connect T3 Code", exact: true }),
      ).toBeEnabled();
      await screenshot(page, info, theme, "chief-1", "chief-2");
      await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
      await page.reload();
      await expect(chief).toContainText("我是 Chief。");
      await screenshot(page, info, theme, "chief-5");
      await sendCodingRequest(page, "修一下 shop 仓库里不稳定的登录测试。");
      const card = page.getByRole("group", { name: "T3 Code" });
      await expect(card.getByRole("button", { name: "连接", exact: true })).toBeVisible();
      await expect(
        page.getByText("要改你的代码，我需要 T3 Code。在这里连上，我就接着做。", { exact: true }),
      ).toBeVisible();
      await screenshot(page, info, theme, "needt3-9");
    });

    test("T3 card waits for consent and resumes in English", async ({ page }, info) => {
      await integrationsFixture(page, false);
      await signup(
        page,
        `design-card-${theme}-${Date.now()}@example.test`,
        "password12",
        "Sample User",
      );
      await page.getByRole("button", { name: "Skip", exact: true }).click();
      await expect(page.getByTestId("chief-welcome-bubble")).toBeVisible();
      await sendCodingRequest(page, "Fix the flaky sign-in test in the shop repo.");
      const card = page.getByRole("group", { name: "T3 Code" });
      const connect = card.getByRole("button", { name: "Connect", exact: true });
      await expect(connect).toBeEnabled();
      await screenshot(page, info, theme, "needt3-1");
      await t3Approval(page, connect, async () => {
        await expect(card.getByRole("button", { name: "Waiting…" })).toBeDisabled();
        await screenshot(page, info, theme, "needt3-2");
      });
      await expect(card.getByText("Connected", { exact: true })).toBeVisible();
      await expect(
        page.getByText("Connected. Starting on the sign-in test now.", { exact: true }).last(),
      ).toBeVisible();
      await screenshot(page, info, theme, "needt3-3", "needt3-4");
    });

    for (const chinese of [false, true]) {
      test(`T3 reconnect card ${chinese ? "in Chinese" : "and resume"}`, async ({ page }, info) => {
        await integrationsFixture(page, false);
        // Stage authorization without sharing tools, so the real offline runtime can request T3 during the outage.
        await page.route("**/rpc/mcp/servers/prepareLocalT3", async (route) => {
          const response = await route.fetch({ postData: {} });
          await route.fulfill({ response });
        });
        let status = "ready";
        await page.route("**/rpc/mcp/servers/localT3Setup", (route) =>
          route.fulfill({ json: { json: status } }),
        );
        await signup(
          page,
          `design-retry-${chinese}-${theme}-${Date.now()}@example.test`,
          "password12",
          "Sample User",
        );
        await t3Approval(
          page,
          page.getByRole("button", { name: "Connect T3 Code", exact: true }),
          async () => {
            status = "connected";
          },
        );
        await page.getByRole("button", { name: "Continue", exact: true }).click();
        const chief = page.getByTestId("chief-welcome-bubble");
        await expect(chief).toBeVisible();
        status = "offline";
        if (chinese) {
          await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
          await page.reload();
          await expect(chief).toContainText("我是 Chief。");
        }
        await sendCodingRequest(
          page,
          chinese ? "再跑一遍登录测试。" : "Run the sign-in tests again.",
        );
        const card = page.getByRole("group", { name: "T3 Code" });
        const retry = card.getByRole("button", { name: chinese ? "重试" : "Retry", exact: true });
        await expect(retry).toBeEnabled();
        await screenshot(page, info, theme, chinese ? "needt3-10" : "needt3-5");
        if (chinese) return;
        await page.unroute("**/rpc/mcp/servers/prepareLocalT3");
        await rpc(page, "mcp/servers/prepareLocalT3", { shareCodingTools: true });
        status = "connected";
        await retry.click();
        await expect(card.getByText("Connected", { exact: true })).toBeVisible();
        await expect(
          page.getByText("Back online. Running the sign-in tests now.", { exact: true }).last(),
        ).toBeVisible();
        await screenshot(page, info, theme, "needt3-6");
      });
    }
  });
}
