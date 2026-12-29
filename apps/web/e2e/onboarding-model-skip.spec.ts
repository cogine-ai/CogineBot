import { writeFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Me, RunsListOutput } from "@rakazo/contracts";
import { LOCAL_MODEL_ID, LOCAL_MODEL_REPLY, startLocalModelFixture } from "./fixtures/local-model";
import { activeBotId, captureScreenshot, rpc, signup } from "./helpers";

const guidance = "I need a model to help with your requests. Connect one here to get started.";
const requestBeforeSetup = "Help me plan the reorder feature.";

type SendReceipt = { json: { modelRequired?: true; runId?: string; runIds?: string[] } };

function elementStyle(element: Locator) {
  return element.evaluate((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const style = window.getComputedStyle(node);
    return {
      x,
      y,
      width,
      height,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      color: style.color,
      background: style.backgroundColor,
      padding: style.padding,
      gap: style.gap,
      radius: style.borderRadius,
      shadow: style.boxShadow,
    };
  });
}

function skipStyle(skip: Locator) {
  return skip.evaluate((button) => {
    const style = window.getComputedStyle(button);
    const bounds = button.getBoundingClientRect();
    const panel = button.closest(".first-run-panel")!.getBoundingClientRect();
    return {
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      color: style.color,
      height: bounds.height,
      right: Math.round(panel.right - bounds.right),
      bottom: Math.round(panel.bottom - bounds.bottom),
    };
  });
}

test.describe.configure({ mode: "serial" });

for (const theme of ["light", "dark"] as const) {
  test(`skip a model and connect it from chat · ${theme}`, async ({ page }, info) => {
    test.skip(
      process.env.AGENT_RUNTIME !== "pi",
      "Requires the offline endpoint and no default model",
    );
    const model = await startLocalModelFixture();
    const prefix = `first-run-model-skip-${theme}`;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await signup(
        page,
        `model-skip-${theme}-${Date.now()}@example.test`,
        "offline-password-12",
        "First Run",
      );
      await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
      expect(await rpc<Me>(page, "me", {})).toMatchObject({ needsModel: true });
      const skip = page.getByRole("button", { name: "Skip", exact: true });
      const modelSkip = await skipStyle(skip);
      const panel = page.locator(".first-run-panel");
      const modelPanel = {
        frame: await elementStyle(panel),
        fields: await Promise.all([
          elementStyle(panel.getByRole("combobox", { name: "Provider", exact: true })),
          elementStyle(panel.getByRole("button", { name: "Model", exact: true })),
          elementStyle(panel.getByRole("combobox", { name: "Thinking", exact: true })),
        ]),
        key: await elementStyle(panel.getByLabel("API key", { exact: true })),
        skip: await elementStyle(skip),
      };
      await captureScreenshot(page, info, `${prefix}-01-model-skip`);
      await skip.click();
      await expect(page.getByRole("heading", { name: "Connect T3 Code" })).toBeVisible();
      const t3Skip = await skipStyle(skip);
      const rightAligned = await page.getByRole("button", { name: "Advanced options" }).isVisible();
      if (rightAligned) expect(t3Skip).toEqual(modelSkip);
      else
        expect(modelSkip).toMatchObject({
          fontSize: t3Skip.fontSize,
          fontWeight: t3Skip.fontWeight,
          lineHeight: t3Skip.lineHeight,
          color: t3Skip.color,
        });
      await writeFile(
        info.outputPath(`${prefix}-footer.json`),
        JSON.stringify({ modelSkip, t3Skip, rightAligned }),
      );
      await skip.click();

      const transcript = page.getByTestId("transcript");
      const connect = transcript.getByRole("button", { name: "Connect a model", exact: true });
      const modelPrompt = transcript.getByText(guidance, { exact: true });
      const t3Connect = transcript.getByRole("button", { name: "Connect T3 Code", exact: true });
      const team = transcript.getByRole("button", { name: "Set up the team", exact: true });
      await expect(connect).toBeVisible();
      await expect(t3Connect).toBeVisible();
      const chief = activeBotId(page);
      await page.goto("/");
      await expect(connect).toBeVisible();
      expect(activeBotId(page)).toBe(chief);
      const chiefMessage = {
        t3: await elementStyle(t3Connect),
        team: await elementStyle(team),
        prompt: await elementStyle(modelPrompt),
        button: await elementStyle(connect),
      };
      const designButton = {
        height: 34,
        fontSize: "13.5px",
        fontWeight: "500",
        lineHeight: "22.95px",
        padding: "0px 14px",
      };
      expect(chiefMessage.button).toMatchObject(designButton);
      expect(chiefMessage.team.x - chiefMessage.t3.x - chiefMessage.t3.width).toBeCloseTo(8);
      await captureScreenshot(page, info, `${prefix}-02-chief`);

      const send = async (button: Locator): Promise<SendReceipt> => {
        const received = page.waitForResponse((response) =>
          response.url().endsWith("/rpc/threads/send"),
        );
        await button.click();
        const response = await received;
        expect(response.ok()).toBe(true);
        return response.json();
      };
      await page.getByPlaceholder("Message Chief").fill(requestBeforeSetup);
      expect(await send(page.getByRole("button", { name: "Send", exact: true }))).toMatchObject({
        json: { modelRequired: true, runIds: [] },
      });
      await expect(modelPrompt).toHaveCount(2);
      await expect(connect).toHaveCount(2);
      const runs = await rpc<RunsListOutput>(page, "runs/list", { filter: "recent" });
      expect(runs.runs).toEqual([]);
      expect(model.inferenceRequests).toBe(0);
      const platformReply = {
        user: await elementStyle(transcript.getByText(requestBeforeSetup, { exact: true })),
        prompt: await elementStyle(modelPrompt.last()),
        button: await elementStyle(connect.last()),
      };
      expect(platformReply.button).toMatchObject(designButton);
      await writeFile(
        info.outputPath(`${prefix}-design-measurements.json`),
        JSON.stringify({ modelPanel, chiefMessage, platformReply }),
      );
      await captureScreenshot(page, info, `${prefix}-03-platform-reply`);

      expect(await send(team)).toMatchObject({ json: { modelRequired: true, runIds: [] } });
      await expect(connect).toHaveCount(3);
      await connect.last().click();
      const settings = page.getByTestId("model-settings");
      await expect(settings).toBeVisible();
      const search = settings.getByPlaceholder("Search providers or models");
      if (!(await search.isVisible()))
        await settings.getByRole("button", { name: "Add provider" }).click();
      await search.fill("openai-compatible");
      await settings.getByRole("button", { name: /OpenAI-compatible/ }).click();
      await settings.getByLabel("OpenAI-compatible server URL").fill(model.baseUrl);
      await settings.getByLabel("Model id").fill(LOCAL_MODEL_ID);
      await captureScreenshot(page, info, `${prefix}-04-model-settings`);
      await settings.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .poll(() => rpc<Me>(page, "me", {}))
        .toMatchObject({ needsModel: false, defaultModel: LOCAL_MODEL_ID });
      await page.getByRole("button", { name: "Close model settings", exact: true }).click();
      await expect(transcript.getByText("Model connected", { exact: true })).toHaveCount(3);
      await expect(connect).toHaveCount(0);
      expect(model.inferenceRequests).toBe(0);
      await captureScreenshot(page, info, `${prefix}-05-connected`);

      expect(await send(team)).toMatchObject({
        json: { runId: expect.any(String) },
      });
      await expect(transcript.getByText(LOCAL_MODEL_REPLY, { exact: true })).toBeVisible();
      expect(model.inferenceRequests).toBeGreaterThan(0);
      await captureScreenshot(page, info, `${prefix}-06-model-reply`);
    } finally {
      await model.close();
    }
  });
}
