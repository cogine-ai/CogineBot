import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test.skip(
  process.env.AGENT_RUNTIME !== "scripted" || process.env.SANDBOX_PROVIDER !== "fake",
  "Runs with the offline scripted harness",
);

for (const scenario of [
  { locale: "zh-CN", shell: "正在运行命令 echo", file: "正在写入 export.py" },
  { locale: "en", shell: "Running echo", file: "Writing export.py" },
]) {
  test(`shows actual chat activity in ${scenario.locale} and removes it on reply`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signup(
      page,
      `run-status-${scenario.locale}-${Date.now()}@rakazo.test`,
      "password12",
      "Run Status",
    );
    await completeOnboarding(page);
    await page.evaluate(
      (locale) => localStorage.setItem("rakazo.uiLocale", locale),
      scenario.locale,
    );
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", scenario.locale);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");

    const transcript = page.getByTestId("transcript");
    const status = transcript.getByTestId("run-status");
    const composer = page.getByTestId("composer-bar").locator('textarea[name="chat-message"]');
    await composer.fill("Check the run status fixture and save the export.");
    await composer.press("Enter");
    await expect(status).toHaveText(scenario.shell);
    await expect(status.locator("[data-avatar-identity]")).toHaveCount(1);
    await expect(status).not.toContainText("fixture-command-argument");
    const botId = activeBotId(page);
    const [fresh, legacy] = await Promise.all([
      rpc<ThreadSnapshot>(page, "threads/get", { botId, includeRunActivity: true }),
      rpc<ThreadSnapshot>(page, "threads/get", { botId }),
      captureScreenshot(page, info, `run-status-command-${scenario.locale}`),
    ]);
    expect(fresh.runActivities?.[0]?.steps).toMatchObject([{ kind: "shell", object: "echo" }]);
    expect(JSON.stringify(fresh.runActivities)).not.toContain("fixture-command-argument");
    expect(legacy.runActivities).toBeUndefined();
    await expect(status).toHaveText(scenario.file);
    await captureScreenshot(page, info, `run-status-file-${scenario.locale}`);
    await expect(
      transcript.getByText("The fixture check passed and export.py was written."),
    ).toBeVisible();
    await expect(status).toHaveCount(0);
  });
}
