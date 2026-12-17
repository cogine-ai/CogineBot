import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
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

const stockQuestion =
  "如果清单里有商品暂时缺货，你希望我跳过并标注原因，还是逐项查找同一品牌中最接近的现货替代品，并在确认数量和价格后更新清单？";
const reorderQuestion =
  "如果你以后想再次购买已经下单的商品，希望我在哪些页面显示再次购买入口？你可以同时选择几个最常使用的页面。";
const stockOptions = [
  "跳过暂时缺货的商品，在清单上保留原商品名称，并注明到货后再处理",
  "选择同品牌且规格相近的现货替代品，并把变化后的数量和价格标出来",
  "遇到每一种缺货商品时先询问我，等我逐项确认后再更新清单",
];
const reorderOptions = [
  "订单历史页面，和每笔已完成订单的主要操作放在一起",
  "订单详情页面，在原商品清单和实际支付金额旁显示",
  "首页常用操作区域，方便我快速重新挑选购买过的商品",
];

async function showLongChineseQuestions(page: Page) {
  // Keep the real questions' action IDs and answers while exercising longer visible content.
  await page.route(/\/rpc\/(bootstrap|threads\/(get|head|messages))$/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      json?: Partial<ThreadSnapshot> & { thread?: ThreadSnapshot | null };
    };
    for (const message of body.json?.thread?.messages ?? body.json?.messages ?? []) {
      for (const block of message.blocks) {
        if (block.kind !== "ask" || !block.actions?.length) continue;
        const reorder = block.text === "Which days work for you?";
        if (!reorder && block.text !== "Which city should I use?") continue;
        const options = reorder ? reorderOptions : stockOptions;
        block.text = reorder ? reorderQuestion : stockQuestion;
        block.actions = block.actions
          .slice(0, options.length)
          .map((action, index) => ({ ...action, label: options[index]! }));
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
  await page.reload({ waitUntil: "domcontentloaded" });
}

async function checkQuestionRows(card: Locator, text: string) {
  const question = card.getByText(text, { exact: true });
  await expect(question).toBeVisible();
  const layout = await card.evaluate((element) => {
    const header = element.querySelector("[data-question-header]")!.getBoundingClientRect();
    const body = element.querySelector("[data-question-body]")!;
    const rect = body.getBoundingClientRect();
    const lines = document.createRange();
    lines.selectNodeContents(body);
    return {
      headerBottom: header.bottom,
      questionTop: rect.top,
      questionWidth: rect.width,
      headerWidth: header.width,
      lines: new Set(Array.from(lines.getClientRects(), ({ top }) => top)).size,
      horizontalOverflow: element.scrollWidth > element.clientWidth,
    };
  });
  expect(layout.questionTop).toBeGreaterThanOrEqual(layout.headerBottom);
  expect(layout.questionWidth).toBeCloseTo(layout.headerWidth, 0);
  expect(layout.lines).toBeGreaterThan(1);
  expect(layout.horizontalOverflow).toBe(false);

  const borders = await card
    .getByTestId("ask-options")
    .locator(":scope > *")
    .evaluateAll((rows) =>
      rows.map((row) => {
        const { borderTopWidth, borderRightWidth, borderBottomWidth, borderLeftWidth } =
          getComputedStyle(row);
        return [borderTopWidth, borderRightWidth, borderBottomWidth, borderLeftWidth].map(
          parseFloat,
        );
      }),
    );
  for (const [index, [top, right, bottom, left]] of borders.entries()) {
    expect([right, left]).toEqual([0, 0]);
    if (index === 0) expect(top).toBe(0);
    if (index === borders.length - 1) expect(bottom).toBe(0);
    else expect(bottom! + borders[index + 1]![0]!).toBe(1);
  }
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(colorScheme, () => {
    test.use({ colorScheme });

    test("shows long Chinese questions and answers in full-width rows", async ({
      page,
    }, testInfo) => {
      await openQuestion(
        page,
        "pick from these cities with tappable choices",
        "Which city should I use?",
      );
      await showLongChineseQuestions(page);
      const card = page.getByTestId("message-ask-card").filter({ hasText: stockQuestion });
      const header = card.locator("[data-question-header]");
      await expect(header).toHaveText("等待中…");
      await checkQuestionRows(card, stockQuestion);
      const other = card.getByRole("button", { name: "其他，我自己说" });
      await expect(other).toBeVisible();
      await captureSelection(card, testInfo, `v13-single-waiting-${colorScheme}`);
      await card.getByRole("button", { name: stockOptions[0] }).click();
      await expect(
        page
          .getByText("Answered", { exact: true })
          .or(page.getByText("已回答", { exact: true }))
          .first(),
      ).toBeVisible({ timeout: 30_000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(header).toHaveText("已回答");
      await expect(
        card.locator("[data-selected]").getByText(stockOptions[0]!, { exact: true }),
      ).toBeVisible();
      await expect(card.locator("[data-selected]")).toHaveCSS("font-weight", "600");
      await checkQuestionRows(card, stockQuestion);
      await captureSelection(card, testInfo, `v13-single-answered-${colorScheme}`);
      await page.unrouteAll({ behavior: "wait" });
    });

    test("shows long Chinese batch selections and the recorded answers", async ({
      page,
    }, testInfo) => {
      const prompt = "ask about destination and travel dates";
      await page.setViewportSize({ width: 1280, height: 940 });
      await openQuestion(page, prompt, "Which city should I use?", "#F3AE6F::shape_0");
      await showLongChineseQuestions(page);
      const card = page.getByTestId("ask-batch-card");
      const header = card.locator("[data-question-header]");
      await expect(header).toHaveText("等待中…");
      const stock = card.getByRole("button", { name: stockOptions[0] });
      const first = card.getByRole("checkbox", { name: reorderOptions[0] });
      const second = card.getByRole("checkbox", { name: reorderOptions[1] });
      const confirm = card.getByRole("button", { name: "确认" });
      await stock.click();
      await expect(confirm).toBeDisabled();
      const bubble = page.getByTestId("message-user-bubble").filter({ hasText: prompt });
      const color = await bubble.evaluate((element) => getComputedStyle(element).backgroundColor);
      await expect(stock).toHaveCSS("background-color", color);
      await expect(stock).toHaveCSS("border-top-width", "0px");
      await captureSelection(card, testInfo, `v13-batch-partial-${colorScheme}`);
      await first.check();
      await second.check();
      await expect(second.locator("..")).toHaveCSS("margin-top", "4px");
      const stockGroup = card.getByRole("group", { name: stockQuestion });
      await stockGroup.getByRole("button", { name: "其他，我自己说" }).click();
      const answer = stockGroup.getByRole("textbox");
      await expect(answer).toBeFocused();
      await expect(confirm).toBeDisabled();
      const customAnswer = "请先保留每件缺货商品的原名称，找到替代品后再逐项发给我确认。";
      await answer.fill(customAnswer);
      await expect(confirm).toBeEnabled();
      await captureSelection(card, testInfo, `v13-batch-waiting-${colorScheme}`);
      await confirm.click();
      await expect(header).toHaveText("已回答", { timeout: 30_000 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(header).toHaveText("已回答");
      for (const label of [customAnswer, reorderOptions[0], reorderOptions[1]]) {
        await expect(
          card.locator("[data-selected]").getByText(label!, { exact: true }),
        ).toBeVisible();
      }
      await captureSelection(card, testInfo, `v13-batch-answered-${colorScheme}`);
      await page.unrouteAll({ behavior: "wait" });
    });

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

      // Moving focus after a full-page screenshot can scroll the resized transcript.
      // Bring the lower option into view before clicking above the jump-to-latest button.
      await seoul.focus();
      await lisbon.scrollIntoViewIfNeeded();
      await expect(lisbon).toBeInViewport({ ratio: 1 });
      // Revealing the message actions must not move a different choice under the pointer.
      const card = page.getByTestId("message-ask-card");
      const row = page.locator("[data-message-id]").filter({ has: card });
      await seoul.hover();
      await expect(row.getByTestId("message-hover-rail")).toHaveCSS("opacity", "1");
      expect(await seoul.evaluate((option) => option.matches(":hover"))).toBe(true);
      await captureSelection(row, testInfo, `narrow-hover-${colorScheme}`);
      await seoul.click();

      await expect(card.getByText("Answered", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(
        card.locator("[data-selected]").getByText("Seoul", { exact: true }),
      ).toBeVisible();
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
      await page.setViewportSize({ width: 1280, height: 720 });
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

      await expect(card.getByText("Answered", { exact: true })).toBeVisible();
      await expect(card.locator("[data-selected]")).toHaveText(["Berlin", "Toronto"]);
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
        card.locator("[data-selected]").getByText("Please use Kyoto instead.", { exact: true }),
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

      await expect(card.getByText("Answered", { exact: true })).toBeVisible();
      await expect(
        city.locator("[data-selected]").getByText("Berlin", { exact: true }),
      ).toBeVisible();
      await expect(days.locator("[data-selected]")).toHaveText(["Monday", "Friday"]);
      await expect(
        page.getByTestId("message-bot-bubble").getByText(/Answers:.*Berlin.*Monday.*Friday/),
      ).toHaveCount(1);
      await captureScreenshot(page, testInfo, `choice-card-batch-answered-${colorScheme}`);
    });
  });
}
