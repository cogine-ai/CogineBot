import { expect, type Page, type TestInfo, test } from "@playwright/test";
import type { Bot, McpServer, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, openNewSpace, rpc, signup } from "./helpers";

async function trackPanel(page: Page) {
  return page.locator(".first-run-panel").evaluateHandle((panel) => {
    // A 180 ms fade can begin and end between animation frames on a busy runner.
    let fades = 0;
    const observer = new MutationObserver((changes) => {
      for (const { target } of changes) {
        if (
          target instanceof Element &&
          target.matches(".first-run-pane-flow[data-leaving='true']")
        ) {
          fades++;
        }
      }
    });
    observer.observe(panel, { subtree: true, attributeFilter: ["data-leaving"] });
    const frames: Array<{ width: number; height: number; animation: string }> = [];
    let frame: number;
    const record = () => {
      const pane = panel.querySelector(".first-run-pane[data-enter='true']");
      frames.push({
        width: panel.offsetWidth,
        height: panel.offsetHeight,
        animation: pane ? getComputedStyle(pane).animationName : "none",
      });
      frame = requestAnimationFrame(record);
    };
    record();
    return {
      panel,
      frames,
      stop() {
        cancelAnimationFrame(frame);
        observer.disconnect();
        return fades;
      },
    };
  });
}

async function approveT3(
  page: Page,
  button: ReturnType<Page["getByRole"]>,
  info: TestInfo,
  prefix: string,
) {
  const context = page.context();
  await context.route("http://127.0.0.1:3773/authorize**", (route) => {
    const authorize = new URL(route.request().url());
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    expect(callback.origin).toBe(new URL(page.url()).origin);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    callback.searchParams.set("code", "fake-t3-code");
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    return route.fulfill({
      contentType: "text/html",
      body: `<a href="${callback.href.replaceAll("&", "&amp;")}">Approve</a>`,
    });
  });
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await expect(popup.getByRole("link", { name: "Approve" })).toBeVisible();
  if (new URL(page.url()).pathname === "/onboarding") {
    const plug = page.locator(".first-run-t3-summary .first-run-wire i").first();
    await expect(plug).toHaveCSS("animation-duration", "0.9s");
    await expect(plug).toHaveCSS("animation-direction", "alternate");
  }
  await captureScreenshot(page, info, `${prefix}-waiting`);
  await popup.getByRole("link", { name: "Approve" }).click();
}

test.describe.configure({ mode: "parallel" });

test("skip T3 while the local status check is still pending", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/rpc/mcp/servers/localT3Setup", () => {});
  const probe = page.waitForRequest("**/rpc/mcp/servers/localT3Setup");
  await signup(
    page,
    `t3-status-pending-${Date.now()}@example.test`,
    "offline-password-12",
    "First Run",
  );
  const panel = page.locator(".first-run-panel");
  const model = panel.getByRole("heading", { name: "Connect a model" });
  const loading = panel.getByRole("status").filter({ hasText: "Loading…" });
  await expect(model.or(loading)).toBeVisible();
  if (await model.isVisible())
    await panel.getByRole("button", { name: "Skip", exact: true }).click();
  await probe;
  await expect(loading).toBeVisible();
  await captureScreenshot(page, info, "first-run-t3-pending-skip");
  await panel.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page).toHaveURL(/\/app\//);
  await expect(page.getByRole("button", { name: "Set up the team" })).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const skip of [false, true]) {
    const journey = skip ? "skip" : "connect";
    test(`first run · ${colorScheme} · ${journey}`, async ({ page }, info) => {
      test.skip(process.env.AGENT_RUNTIME !== "scripted", "Requires the offline scripted runtime");
      const prefix = `first-run-${colorScheme}-${journey}`;
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme });
      // The offline runtime normally supplies a deployment model. Force just the
      // onboarding gate and save the real scripted model binding through the API.
      let modelSaved = false;
      await page.route("**/rpc/models/connect", async (route) => {
        const response = await route.fetch();
        modelSaved = response.ok();
        await route.fulfill({ response });
      });
      await page.route("**/rpc/me", async (route) => {
        if (modelSaved) return route.continue();
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({
          response,
          json: {
            json: {
              ...body.json,
              needsModel: true,
              defaultProvider: "scripted",
              defaultModel: "scripted",
            },
          },
        });
      });
      await page.goto("/");
      const demo = page.locator("[data-demo-stage]");
      await expect(demo).toBeVisible();
      await expect(demo.getByRole("list").locator("li:first-child img")).toHaveAttribute(
        "src",
        "/t3-code.png",
      );
      await captureScreenshot(page, info, `${prefix}-01-demo-connect`);
      for (const stage of [2, 3, 4]) {
        await expect(demo).toHaveAttribute("data-demo-stage", String(stage), { timeout: 20_000 });
        await captureScreenshot(page, info, `${prefix}-01-demo-${stage}`);
      }
      for (const icon of await demo.locator(".first-run-pages-mark").all()) {
        await expect(icon).toHaveCSS(
          "background-image",
          "linear-gradient(135deg, rgb(159, 164, 236), rgb(201, 182, 240))",
        );
      }
      await expect(demo.getByText("+24", { exact: true })).toHaveCSS(
        "color",
        colorScheme === "light" ? "rgb(31, 138, 76)" : "rgb(76, 195, 138)",
      );
      await expect(demo.getByText("−3", { exact: true })).toHaveCSS(
        "color",
        colorScheme === "light" ? "rgb(217, 45, 32)" : "rgb(248, 113, 113)",
      );
      await expect(page.getByRole("heading", { name: "Create your CogineBot" })).toBeVisible();
      await captureScreenshot(page, info, `${prefix}-02-register`);
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      const signIn = page.getByRole("heading", { name: "Sign in to CogineBot" });
      await expect(signIn).toBeVisible();
      const password = page.getByPlaceholder("Password", { exact: true });
      await expect(password).toHaveCSS(
        "border-top-color",
        colorScheme === "light" ? "rgb(225, 227, 232)" : "rgb(38, 41, 48)",
      );
      const ink = colorScheme === "light" ? "rgb(23, 25, 30)" : "rgb(236, 236, 238)";
      await expect(signIn).toHaveCSS("color", ink);
      await expect(password).toHaveCSS("color", ink);
      expect(
        await password.evaluate((input) => {
          const bounds = input.getBoundingClientRect();
          const eye = input.parentElement!.querySelector("button svg")!.getBoundingClientRect();
          return Math.abs(bounds.y + bounds.height / 2 - (eye.y + eye.height / 2));
        }),
      ).toBeLessThan(1);
      await captureScreenshot(page, info, `${prefix}-02-sign-in`);
      await page.getByRole("link", { name: "Sign up", exact: true }).click();
      await page.getByPlaceholder("Your name").fill("First Run");
      await page
        .getByPlaceholder("Your email address")
        .fill(`first-run-${colorScheme}-${journey}-${Date.now()}@example.test`);
      await page.getByPlaceholder("Password", { exact: true }).fill("fake-password12");
      const tracking = await trackPanel(page);
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
      await expect(page.locator(".first-run-panel")).toHaveCSS("width", "540px");
      await captureScreenshot(page, info, `${prefix}-03-model`);
      await page.getByLabel("API key", { exact: true }).fill("fake-model-key");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Connect T3 Code", exact: true }),
      ).toBeVisible();
      const transition = await tracking.evaluate(({ panel, frames, stop }) => {
        const fades = stop();
        const widths = frames.map(({ width }) => width);
        const heights = frames.map(({ height }) => height);
        return {
          panelPersisted: panel === document.querySelector(".first-run-panel"),
          intermediateWidth: widths.some((width) => width > 440 && width < 540),
          distinctHeights: new Set(heights).size,
          fades,
          animatedPanes: frames.some((frame) => frame.animation === "first-run-pane-in"),
        };
      });
      await tracking.dispose();
      expect(transition).toMatchObject({
        panelPersisted: true,
        intermediateWidth: true,
        fades: 2,
        animatedPanes: true,
      });
      expect(transition.distinctHeights).toBeGreaterThan(4);
      await captureScreenshot(page, info, `${prefix}-04-t3`);
      if (skip) {
        await page.getByRole("button", { name: "Skip", exact: true }).click();
      } else {
        await approveT3(
          page,
          page.getByRole("button", { name: "Connect T3 Code", exact: true }),
          info,
          `${prefix}-04-t3`,
        );
        await expect(page.getByRole("heading", { name: "T3 Code connected" })).toBeVisible();
        const check = page.locator(".first-run-t3-summary .first-run-cable-check");
        await expect(check).toHaveCSS("color", "rgb(255, 255, 255)");
        await expect(check).toHaveCSS("transition-duration", "0.35s");
        await expect(check).toHaveCSS("scale", "1");
        await captureScreenshot(page, info, `${prefix}-04-t3-connected`);
        await page.getByRole("button", { name: "Continue", exact: true }).click();
      }
      await expect(page.getByText(/I’m Chief\. I can bring in bots/).last()).toBeVisible();
      await expect(page.getByRole("button", { name: "Set up the team" })).toBeVisible();
      const bots = await rpc<Bot[]>(page, "bots/list", {});
      expect(bots.map(({ name }) => name)).toEqual(["Chief"]);
      const botId = activeBotId(page);
      await captureScreenshot(page, info, `${prefix}-05-chief`);
      if (!skip) {
        await expect(page.getByText("T3 Code connected", { exact: true })).toBeVisible();
        const [server] = await rpc<McpServer[]>(page, "mcp/servers/list", {});
        expect(server?.allowedTools).toContain("orchestrator_capabilities");
        await page.getByRole("button", { name: "Set up the team" }).click();
        await expect(
          page
            .getByTestId("transcript")
            .getByText("Set up the product, coding and testing bots", { exact: true })
            .first(),
        ).toBeVisible();
        await openNewSpace(page);
        const dialog = page.getByRole("dialog", { name: "New space" });
        await dialog.getByLabel("Name").fill("Second space");
        await dialog.getByRole("button", { name: "Create space", exact: true }).click();
        await expect(page.getByTestId("sidebar-current-space")).toContainText("Second space");
        await expect(page).toHaveURL(/\/app\//);
        await expect(
          page.getByRole("button", { name: "Connect T3 Code", exact: true }),
        ).toBeEnabled();
        const newSpace = await page.evaluate(() => localStorage.getItem("rakazo:space-id"));
        expect(newSpace).toBeTruthy();
        const status = await page.request.post("/rpc/mcp/servers/localT3Setup", {
          data: { json: {} },
          headers: { "x-rakazo-space-id": newSpace! },
        });
        expect(status.ok()).toBe(true);
        expect(await status.json()).toEqual({ json: "ready" });
        await captureScreenshot(page, info, `${prefix}-06-new-space-chief`);
        return;
      }
      await expect(
        page.getByRole("button", { name: "Connect T3 Code", exact: true }),
      ).toBeEnabled();
      // Apps can leave an owned local server staged with no coding tool grant.
      const { id: stagedServerId } = await rpc<{ id: string }>(
        page,
        "mcp/servers/prepareLocalT3",
        undefined,
      );
      const [staged] = await rpc<McpServer[]>(page, "mcp/servers/list", {});
      expect(staged).toMatchObject({ id: stagedServerId, allowedTools: [], allowAllTools: false });
      const composer = page.getByPlaceholder("Message Chief");
      await composer.fill("Fix the flaky sign-in test in the shop repo.");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const card = page.getByRole("group", { name: "T3 Code" });
      await expect(card).toBeVisible();
      await captureScreenshot(page, info, `${prefix}-06-t3-request`);
      await approveT3(
        page,
        card.getByRole("button", { name: "Connect", exact: true }),
        info,
        `${prefix}-06-t3-request`,
      );
      await expect(card.getByText("Connected", { exact: true })).toBeVisible();
      const [shared] = await rpc<McpServer[]>(page, "mcp/servers/list", {});
      expect(shared).toMatchObject({
        id: stagedServerId,
        allowedTools: expect.arrayContaining([
          "orchestrator_capabilities",
          "t3_thread_launch",
          "t3_thread_send",
        ]),
        allowAllTools: false,
      });
      await expect(
        page
          .getByTestId("transcript")
          .getByText("Connected. Starting on the sign-in test now.", { exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, info, `${prefix}-07-resumed`);
      const thread = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
      expect(thread.messages.filter((message) => message.role === "user")).toHaveLength(1);
    });
  }
}
