import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

async function openQuestion(page: Page, promptText: string, question: string, color?: string) {
  const stamp = Date.now();
  await signup(page, `choice-card-${stamp}@rakazo.test`, "password12", "Choice Card");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  if (color) {
    await rpc(page, "bots/update", { botId, color });
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await page.getByPlaceholder(/Message/).fill(promptText);
  await page.keyboard.press("Enter");
  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          botId,
        });
        return snapshot.run?.status ?? null;
      },
      { timeout: 60_000 },
    )
    .toBe("waiting_input");

  const prompt = page.getByText(question, { exact: true });
  if ((await prompt.count()) === 0) await page.reload({ waitUntil: "domcontentloaded" });
  await expect(prompt).toBeVisible({ timeout: 15_000 });
  return botId;
}

async function captureSelection(card: Locator, info: TestInfo, name: string) {
  const path = info.outputPath(`choice-selection-${name}.png`);
  await card.screenshot({ path, animations: "disabled", caret: "hide" });
  await info.attach(name, { path, contentType: "image/png" });
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(colorScheme, () => {
    test.use({ colorScheme });

    test("selects one choice and resumes the Bot", async ({ page }, testInfo) => {
      const botId = await openQuestion(
        page,
        "pick from these cities with tappable choices",
        "Which city should I use?",
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);

      const berlin = page.getByRole("button", { name: "Berlin", exact: true });
      const seoul = page.getByRole("button", { name: "Seoul", exact: true });
      const toronto = page.getByRole("button", { name: "Toronto", exact: true });
      const lisbon = page.getByRole("button", { name: "Lisbon", exact: true });
      await expect(berlin).toBeVisible();
      await expect(seoul).toBeVisible();
      await expect(toronto).toBeVisible();
      await expect(lisbon).toBeVisible();

      // Options render as a vertical full-width list, not wrapping chips.
      const berlinBox = await berlin.boundingBox();
      const seoulBox = await seoul.boundingBox();
      const torontoBox = await toronto.boundingBox();
      expect(berlinBox).toBeTruthy();
      expect(seoulBox).toBeTruthy();
      expect(torontoBox).toBeTruthy();
      expect(seoulBox!.y).toBeGreaterThan(berlinBox!.y + berlinBox!.height - 2);
      expect(torontoBox!.y).toBeGreaterThan(seoulBox!.y + seoulBox!.height - 2);
      expect(Math.abs(berlinBox!.x - seoulBox!.x)).toBeLessThan(2);
      expect(Math.abs(berlinBox!.width - seoulBox!.width)).toBeLessThan(2);
      const optionList = page.getByTestId("ask-options").filter({ has: berlin });
      const listBox = await optionList.boundingBox();
      expect(listBox).toBeTruthy();
      expect(Math.abs(berlinBox!.width - listBox!.width)).toBeLessThan(2);
      await captureScreenshot(page, testInfo, `choice-card-single-${colorScheme}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(berlin).toBeVisible();
      await expect(lisbon).toBeVisible();
      const narrowBerlin = await berlin.boundingBox();
      const narrowLisbon = await lisbon.boundingBox();
      expect(narrowBerlin).toBeTruthy();
      expect(narrowLisbon).toBeTruthy();
      expect(narrowLisbon!.y).toBeGreaterThan(narrowBerlin!.y);
      await expect(lisbon).toBeEnabled();
      await captureScreenshot(page, testInfo, `choice-card-narrow-${colorScheme}`);

      await page.setViewportSize({ width: 1280, height: 720 });
      await seoul.click();

      await expect(page.getByText("Answered: Seoul", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByRole("button", { name: "Seoul", exact: true })).toHaveCount(0);

      await expect
        .poll(
          async () => {
            const history = await rpc<{
              messages: Array<{
                blocks: Array<{
                  kind: string;
                  status?: string;
                  answer?: string;
                  actions?: Array<{ id: string; label: string }>;
                }>;
              }>;
            }>(page, "threads/messages", { botId });
            const answered = history.messages
              .flatMap((message) => message.blocks)
              .find(
                (block) =>
                  block.kind === "ask" &&
                  block.status === "answered" &&
                  Array.isArray(block.actions) &&
                  block.actions.some((action) => action.id === "choice-2"),
              );
            return answered?.answer ?? null;
          },
          { timeout: 30_000 },
        )
        .toBe("choice-2");

      await expect(
        page
          .getByTestId("message-bot-bubble")
          .getByText(/done\. i handled: Selected choice choice-2: Seoul/),
      ).toBeVisible();
      await captureScreenshot(page, testInfo, `choice-card-single-answered-${colorScheme}`);
    });

    test("confirms two choices and resumes the Bot with both", async ({ page }, testInfo) => {
      const prompt = "pick multiple cities";
      await openQuestion(page, prompt, "Which cities should I use?", "#62A8EC::shape_0");
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const card = page.getByTestId("message-ask-card");
      const confirm = card.getByRole("button", { name: "Confirm", exact: true });
      await expect(confirm).toBeDisabled();
      const berlin = card.getByRole("checkbox", { name: "Berlin", exact: true });
      const toronto = card.getByRole("checkbox", { name: "Toronto", exact: true });
      await toronto.check();
      await berlin.check();
      await expect(berlin).toBeChecked();
      await expect(toronto).toBeChecked();
      const userBubble = page.getByTestId("message-user-bubble").filter({ hasText: prompt });
      await expect(berlin.locator("..")).toHaveCSS(
        "background-color",
        await userBubble.evaluate((element) => getComputedStyle(element).backgroundColor),
      );
      await expect(page.getByText("Which cities should I use?", { exact: true })).toBeVisible();
      await captureSelection(card, testInfo, `single-multiple-${colorScheme}`);
      await captureScreenshot(page, testInfo, `choice-card-multiple-${colorScheme}`);
      await confirm.click();

      await expect(page.getByText("Answered: Berlin, Toronto", { exact: true })).toBeVisible();
      await expect(
        page
          .getByTestId("message-bot-bubble")
          .getByText(/done\. i handled: Selected choices:.*Berlin.*Toronto/),
      ).toBeVisible();
      await captureScreenshot(page, testInfo, `choice-card-multiple-answered-${colorScheme}`);
    });

    test("focuses a custom answer and resumes the Bot with that text", async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openQuestion(page, "pick multiple cities", "Which cities should I use?");
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const card = page.getByTestId("message-ask-card");
      const berlin = card.getByRole("checkbox", { name: "Berlin", exact: true });
      const other = card.getByRole("button", { name: "Other, I’ll answer" });
      await berlin.check();
      await other.click();
      const answer = page.getByRole("textbox", { name: "Answer", exact: true });
      await expect(answer).toBeFocused();
      await expect(berlin).not.toBeChecked();
      await berlin.check();
      await expect(other).toHaveAttribute("aria-pressed", "false");
      await expect(answer).toHaveCount(0);
      await other.click();
      await expect(answer).toBeFocused();
      await answer.fill("Please use Kyoto instead.");
      await captureScreenshot(page, testInfo, `choice-card-custom-${colorScheme}`);
      await page.getByRole("button", { name: "Send answer", exact: true }).click();
      await expect(
        page.getByText("Answered: Please use Kyoto instead.", { exact: true }),
      ).toBeVisible();
      await expect(
        page
          .getByTestId("message-bot-bubble")
          .getByText("done. i handled: Please use Kyoto instead.", { exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, testInfo, `choice-card-custom-answered-${colorScheme}`);
    });

    test("answers independent questions on one card and submits them together", async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      const prompt = "ask about destination and travel dates";
      const botId = await openQuestion(
        page,
        prompt,
        "Which city should I use?",
        "#F3AE6F::shape_0",
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      const card = page.getByTestId("ask-batch-card");
      await expect(card).toHaveCount(1);
      const city = card.getByRole("group", { name: "Which city should I use?" });
      const days = card.getByRole("group", { name: "Which days work for you?" });
      const confirm = card.getByRole("button", { name: "Confirm", exact: true });
      const other = city.getByRole("button", { name: "Other, I’ll answer" });
      const berlin = city.getByRole("button", { name: "Berlin", exact: true });
      const userBubble = page.getByTestId("message-user-bubble").filter({ hasText: prompt });
      const color = await userBubble.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      );
      await expect(other).toBeVisible();
      await expect(days.getByRole("button", { name: "Other, I’ll answer" })).toBeVisible();
      await city.getByRole("button", { name: "Seoul", exact: true }).click();
      await berlin.click();
      await expect(city.getByRole("button", { name: "Seoul", exact: true })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      await expect(berlin).toHaveCSS("background-color", color);
      await expect(berlin).toHaveCSS("color", "rgb(255, 255, 255)");
      await expect(confirm).toBeDisabled();
      await captureSelection(card, testInfo, `batch-partial-${colorScheme}`);
      const history = await rpc<{
        messages: Array<{ id: string; runId: string; blocks: Array<{ kind: string }> }>;
      }>(page, "threads/messages", { botId });
      const groupedQuestion = history.messages.find(
        ({ blocks }) => blocks.length === 2 && blocks.every(({ kind }) => kind === "ask"),
      );
      expect(groupedQuestion).toBeDefined();
      await expect(
        rpc(page, "threads/answer", {
          botId,
          runId: groupedQuestion!.runId,
          messageId: groupedQuestion!.id,
          answer: JSON.stringify(["ask-batch-1-choice-1"]),
        }),
      ).rejects.toThrow();
      await days.getByRole("checkbox", { name: "Monday" }).check();
      const wednesday = days.getByRole("checkbox", { name: "Wednesday" });
      await wednesday.check();
      await expect(wednesday.locator("..")).toHaveCSS("background-color", color);
      await expect(wednesday.locator("..")).toHaveCSS("margin-top", "4px");
      await other.click();
      const answer = city.getByRole("textbox", { name: "Answer", exact: true });
      await expect(answer).toBeFocused();
      await expect(other).toHaveCSS("background-color", color);
      await expect(berlin).toHaveAttribute("aria-pressed", "false");
      await expect(confirm).toBeDisabled();
      await answer.fill("Please use Kyoto instead.");
      await expect(confirm).toBeEnabled();
      await captureSelection(card, testInfo, `batch-complete-${colorScheme}`);
      await berlin.click();
      await expect(answer).toHaveCount(0);
      await wednesday.uncheck();
      await days.getByRole("checkbox", { name: "Friday" }).check();
      await expect(confirm).toBeEnabled();
      await captureScreenshot(page, testInfo, `choice-card-batch-${colorScheme}`);
      await confirm.click();

      await expect(card.getByText("Answered: Berlin", { exact: true })).toBeVisible();
      await expect(card.getByText("Answered: Monday, Friday", { exact: true })).toBeVisible();
      await expect(
        page.getByTestId("message-bot-bubble").getByText(/Answers:.*Berlin.*Monday.*Friday/),
      ).toHaveCount(1);
      await captureScreenshot(page, testInfo, `choice-card-batch-answered-${colorScheme}`);
    });
  });
}
