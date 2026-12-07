import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, Me } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openNewBot,
  openNewSpace,
  rpc,
  signup,
} from "./helpers";

type CreatePayload = {
  name: string;
  title: string;
  description: string;
  instructions: string;
  notifyOnFinish: boolean;
  computerMode: "team" | "dedicated";
  spawnKey: string;
  color?: string;
};
type SendPayload = { botId?: string; text?: string; clientNonce?: string };
type MessagePage = {
  messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }>;
};

const scenarios = [
  {
    id: "research-v1",
    name: "资料研究",
    color: "#6AA8F0::shape_3",
    title: "查证资料并给出来源",
    description: "围绕问题检索资料、核对关键事实，整理有出处的结论。",
    instructions:
      "先明确研究问题和时间范围。优先一手资料，区分事实、推断和未知；关键结论附来源与日期。需要账号或付费资源时沿产品确认流程，不自行发布。",
    example: "比较这三个方案的功能与限制，给出来源和需要验证的问题。",
  },
  {
    id: "documents-v1",
    name: "文档整理",
    color: "#A982F0::shape_6",
    title: "把材料整理成可交付文档",
    description: "整理用户提供的材料，保留原意、出处和待确认项。",
    instructions:
      "先盘点已提供材料与预期读者。保留关键事实和来源，缺失内容明确标注；先形成结构清楚的草稿。未经用户要求不覆盖原文件或对外分享。",
    example: "把这些材料整理成一份项目说明，列出决策、待办和缺失信息。",
  },
  {
    id: "email-draft-v1",
    name: "邮件草稿",
    color: "#F08DB6::shape_10",
    title: "整理邮件并准备回复",
    description: "归纳邮件上下文，起草供用户审阅的回复。",
    instructions:
      "核对收件人、上下文和附件，给出简短、可编辑的邮件草稿。没有连接邮箱时请用户提供内容；不要声称已读取。发送、删除和批量修改仍走产品现有授权流程。",
    example: "根据这封邮件起草回复，先给我审阅，不要发送。",
  },
  {
    id: "coding-v1",
    role: "coding",
    name: "编程",
    color: "#A5ADEB::shape_1",
    title: "实现并验证代码改动",
    description: "处理代码任务，提供可复现的验证结果。",
    instructions: "",
    example: "修复这个项目里失败的测试，并告诉我如何在干净环境里复现验证。",
  },
  {
    id: "product-v1",
    role: "product",
    name: "产品",
    color: "#F3AE6F::shape_4",
    title: "把想法变成需求并验收结果",
    description: "帮你把想法说清楚，调研后给出方案，写成需求交给开发，最后按用户体验验收。",
    instructions: "",
    example: "我觉得搜索不太好用，帮我看看该怎么改。",
  },
  {
    id: "review-v1",
    role: "review",
    name: "审查",
    color: "#A982F0::shape_8",
    title: "审查代码改动",
    description: "对照需求审查 PR 并给出结论，把可复现的问题交回编程。",
    instructions: "",
    example: "对照需求审查这个 PR，列出会影响结果的问题。",
  },
  {
    id: "testing-v1",
    role: "testing",
    name: "测试",
    color: "#8DC9AC::shape_0",
    title: "独立验收并反馈问题",
    description: "按验收标准逐条检查交来的改动，把结论交回请求方。",
    instructions: "",
    example: "按已确认的行为验收这项改动，给我可复现的测试结果。",
  },
] as const;

async function account(page: Page, label: string) {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await signup(page, `${label}-${Date.now()}@example.test`, "password12", "Template editor");
  await completeOnboarding(page);
  return activeBotId(page);
}
function requests(page: Page) {
  const creates: CreatePayload[] = [];
  const sends: SendPayload[] = [];
  const appConnections: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/onboarding/appConnected")) appConnections.push(request.url());
    if (request.url().endsWith("/rpc/bots/create"))
      creates.push((request.postDataJSON() as { json: CreatePayload }).json);
    if (request.url().endsWith("/rpc/threads/send"))
      sends.push((request.postDataJSON() as { json: SendPayload }).json);
  });
  return { creates, sends, appConnections };
}
async function choose(page: Page, scenario: (typeof scenarios)[number] = scenarios[0]) {
  const form = page.getByTestId("create-bot-form");
  await form
    .getByTestId("bot-template-choices")
    .getByRole("button", { name: new RegExp(`^${scenario.name}`) })
    .click();
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue(scenario.name);
  await expect(form.getByLabel("Title", { exact: true })).toHaveValue(scenario.title);
  await expect(form.getByRole("textbox", { name: "Description", exact: true })).toHaveValue(
    scenario.description,
  );
  await expect(form.getByRole("textbox", { name: "Instructions", exact: true })).toHaveValue(
    scenario.instructions,
  );
  return form;
}
function composer(page: Page) {
  return page.getByTestId("composer-bar").getByRole("combobox");
}
function frame(page: Page) {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

for (const theme of ["light", "dark"] as const) {
  test(`creation steps and recovery in ${theme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await account(page, `creation-steps-${theme}`);
    await page.evaluate(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
    await page.reload();
    await page.setViewportSize({ width: 1280, height: 820 });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await openNewBot(page);
    const panel = page.getByTestId("side-panel");
    const form = panel.getByTestId("create-bot-form");
    const shot = async (name: string) => {
      await panel.screenshot({
        animations: "disabled",
        caret: "hide",
        path: info.outputPath(`a6-c-${name}-${theme}.png`),
      });
    };
    await expect(form.getByTestId("bot-template-choices").getByRole("button")).toHaveCount(
      scenarios.length,
    );
    await expect(panel).toHaveCSS("width", "384px");
    await shot("c1-start");
    const back = form.getByRole("button", { name: "返回", exact: true });
    const name = form.getByLabel("名称", { exact: true });
    await form.getByRole("button", { name: "空白机器人", exact: true }).click();
    await expect(name).toBeFocused();
    await expect(form.getByRole("button", { name: "创建", exact: true })).toBeDisabled();
    await shot("c2-blank");
    await back.click();
    await form.getByRole("button", { name: /^资料研究/ }).click();
    await expect(name).toHaveValue("资料研究");
    await shot("c2-template");
    await back.click();
    await form.getByRole("button", { name: "导入 Bot", exact: true }).click();
    await expect(form.getByLabel("Bot 包或 Grok JSON", { exact: true })).toBeVisible();
    await shot("c4-import");
    await back.click();
    await form.getByRole("button", { name: /^邮件草稿/ }).click();
    await expect(name).toHaveValue("邮件草稿");
    await expect(form.getByRole("button", { name: "连接邮箱账号" })).toBeVisible();

    let begin!: () => void;
    let finish!: () => void;
    const began = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await page.route("**/rpc/bots/create", async (route) => {
      begin();
      await release;
      await route.abort("failed");
    });
    try {
      await form.getByRole("button", { name: "创建", exact: true }).click();
      await began;
      const creating = form.getByRole("button", { name: "正在创建…", exact: true });
      await expect(creating).toBeDisabled();
      await expect(creating).toBeInViewport({ ratio: 1 });
      await expect(name).toBeEditable();
      await shot("c3-creating");
      finish();
      await expect(form.getByRole("alert")).toBeVisible();
      const retry = form.getByRole("button", { name: "重试", exact: true });
      await expect(retry).toBeEnabled();
      await expect(retry).toBeInViewport({ ratio: 1 });
      await shot("c3-error");
      await page.unroute("**/rpc/bots/create");
      await retry.click();
      await expect(composer(page)).toHaveAccessibleName(/邮件草稿/);
    } finally {
      finish();
    }
  });
}

// The official offline harness uses the scripted runtime. Its creation intro is
// skipped; SDK/intro Task and Run behavior is covered by separate integration tests.
for (const scenario of scenarios) {
  test(`template ${scenario.id} keeps the approved preview and edited rules through creation`, async ({
    page,
  }, testInfo) => {
    await account(page, `template-${scenario.id}`);
    const { creates, sends, appConnections } = requests(page);
    const before = await rpc<Bot[]>(page, "bots/list", {});
    await openNewBot(page);
    let form = await choose(page, scenario);
    const computerMode = scenario.id === "testing-v1" ? "dedicated" : "team";
    const computerOption = computerMode === "dedicated" ? "private" : "team";
    const role = "role" in scenario ? scenario.role : "general";
    const preview = form.locator("header .rakazo-bot-avatar svg");
    const expectedShape = await preview.getAttribute("data-shape");
    const expectedFill = await preview.locator("path").first().getAttribute("fill");
    await expect(form.getByTestId(`create-bot-${computerOption}`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(creates).toEqual([]);
    if (scenario.id === "research-v1") {
      await captureScreenshot(page, testInfo, "a6-template-preview");
      await form.getByRole("button", { name: "Cancel new bot", exact: true }).click();
      await expect(form).toHaveCount(0);
      expect(creates).toEqual([]);
      expect(await rpc<Bot[]>(page, "bots/list", {})).toHaveLength(before.length);
      await openNewBot(page);
      form = await choose(page, scenario);
    }
    if (scenario.id === "email-draft-v1") {
      await expect(form.getByText("Gmail or Outlook (optional)", { exact: true })).toBeVisible();
      await expect(
        form.getByRole("button", { name: "Connect an email account", exact: true }),
      ).toBeVisible();
    }
    const name = `Edited ${scenario.name}`;
    const rules =
      scenario.id === "coding-v1"
        ? scenario.instructions
        : `  # ${scenario.id} private rules\n\nKeep these exact blank lines.\n\n`;
    await form.getByLabel("Name", { exact: true }).fill(name);
    await form.getByRole("textbox", { name: "Description", exact: true }).fill("Public team role");
    if (scenario.id !== "coding-v1") {
      await form.getByRole("textbox", { name: "Instructions", exact: true }).fill(rules);
    }
    const create = form.getByRole("button", { name: "Create", exact: true });
    await expect(create).toBeEnabled();
    if (scenario.id === "email-draft-v1") {
      await form.getByRole("button", { name: "Connect an email account", exact: true }).click();
      const integrations = page.getByRole("dialog", { name: "Integrations", exact: true });
      await expect(integrations).toBeVisible();
      await expect(integrations.getByTestId("settings-nav-integrations")).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(
        integrations.getByRole("textbox", { name: "Search apps", exact: true }),
      ).toBeVisible();
      await integrations.getByRole("button", { name: "Close integrations", exact: true }).click();
      await expect(integrations).toHaveCount(0);
      await expect(form.getByLabel("Name", { exact: true })).toHaveValue(name);
      await expect(form.getByRole("textbox", { name: "Instructions", exact: true })).toHaveValue(
        rules,
      );
      expect(creates).toEqual([]);
      expect(appConnections).toEqual([]);
      await create.scrollIntoViewIfNeeded();
      await expect(create).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, testInfo, "a6-optional-email-preview");
    }
    if (["coding-v1", "product-v1", "review-v1", "testing-v1"].includes(scenario.id)) {
      await captureScreenshot(page, testInfo, `a6-${scenario.id.split("-")[0]}-template-preview`);
    }
    await create.click();
    await expect(
      page.getByRole("combobox", { name: `Message ${name}`, exact: true }),
    ).toBeVisible();
    expect(creates).toHaveLength(1);
    expect(creates[0]).toEqual({
      name,
      color: scenario.color,
      title: scenario.title,
      description: "Public team role",
      instructions: rules,
      notifyOnFinish: true,
      computerMode,
      role,
      spawnKey: expect.stringMatching(/^bot-create:.+/),
    });
    const botId = activeBotId(page);
    expect(await rpc<Bot>(page, "bots/get", { botId })).toMatchObject({
      name,
      color: scenario.color,
      description: "Public team role",
      instructions: rules,
      computerMode,
      role,
    });
    const avatar = page.locator(`[data-roster-bot-id="${botId}"] .rakazo-bot-avatar svg`);
    await expect(avatar).toHaveAttribute("data-shape", expectedShape!);
    await expect(avatar.locator("path").first()).toHaveAttribute("fill", expectedFill!);
    const example = page.getByRole("button", { name: "Try example", exact: true });
    await expect(example).toBeEnabled();
    await expect(composer(page)).toHaveValue("");
    expect(sends).toEqual([]);
    expect(
      (await rpc<MessagePage>(page, "threads/messages", { botId })).messages.filter(
        (message) => message.role === "user",
      ),
    ).toEqual([]);
    await example.click();
    await expect(composer(page)).toHaveValue(scenario.example);
    await expect(example).toHaveCount(0);
    expect(sends).toEqual([]);
    if (scenario.id === "testing-v1") {
      await captureScreenshot(page, testInfo, `a6-${scenario.id.split("-")[0]}-template-example`);
    }
    if (scenario.id === "coding-v1") {
      await captureScreenshot(page, testInfo, "a6-coding-template-example");
      await composer(page).fill("/T3");
      const dispatchSkill = page
        .getByTestId("slash-picker")
        .getByRole("button", { name: "Skill T3 使用说明", exact: true });
      await expect(dispatchSkill).toBeVisible();
      await captureScreenshot(page, testInfo, "a6-coding-template-dispatch-skill-picker");
      await dispatchSkill.click();
      await expect(page.getByTestId("skill-chip")).toContainText("T3 使用说明");
      expect(sends).toEqual([]);
      await captureScreenshot(page, testInfo, "a6-coding-template-dispatch-skill-selected");
    }
  });
}

test("an example preserves composer drafts and disappears after the first message", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "light" });
  const chiefId = await account(page, "template-occupied");
  const { creates, sends } = requests(page);
  await openNewBot(page);
  const form = await choose(page, scenarios[1]);
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Message 文档整理", exact: true })).toBeVisible();
  const botId = activeBotId(page);
  const input = composer(page);
  const example = page.getByRole("button", { name: "Try example", exact: true });
  await expect(example).toBeEnabled();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await captureScreenshot(page, testInfo, "a6-empty-template-chat-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await captureScreenshot(page, testInfo, "a6-empty-template-chat-dark");
  await input.fill("Keep my existing draft.");
  await page
    .getByTestId("composer-bar")
    .locator('input[type="file"]')
    .setInputFiles({
      name: "retained-notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Synthetic notes to keep."),
    });
  const file = page.getByRole("button", { name: "Remove retained-notes.txt", exact: true });
  await expect(file).toBeVisible();
  await example.click();
  await expect(input).toHaveValue("Keep my existing draft.");
  await expect(file).toBeVisible();
  expect(sends).toEqual([]);
  await captureScreenshot(page, testInfo, "a6-existing-composer-draft-kept");
  await input.fill("");
  await example.click();
  await expect(input).toHaveValue("");
  await expect(file).toBeVisible();
  await file.click();
  await input.fill("/Inter");
  await page
    .getByTestId("slash-picker")
    .getByRole("button", { name: "Skill Interrogate", exact: true })
    .click();
  await example.click();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("skill-chip")).toContainText("Interrogate");
  await page.getByRole("button", { name: "Remove skill Interrogate", exact: true }).click();
  const firstMessage = "Help me organize the project notes.";
  await input.fill(firstMessage);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const message = page
    .getByTestId("transcript")
    .locator("[data-message-id]")
    .filter({ has: page.getByTestId("message-user-bubble") })
    .filter({ hasText: firstMessage });
  await expect(message).toBeVisible();
  await expect(example).toHaveCount(0);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ botId, text: firstMessage, clientNonce: expect.any(String) });
  expect(sends[0]!.clientNonce).not.toBe(creates[0]!.spawnKey);
  expect(sends[0]!.clientNonce).not.toMatch(/^bot-example:/);
  await page.getByTestId("bots-sidebar").locator(`[data-roster-bot-id="${chiefId}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/app/${chiefId}$`));
  await page.getByTestId("bots-sidebar").locator(`[data-roster-bot-id="${botId}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/app/${botId}$`));
  // Message actions become available once the live transcript replaces the cached preview.
  await expect(message.getByTestId("message-hover-rail")).toBeAttached();
  await expect(input).toHaveValue("");
  await expect(example).toHaveCount(0);
  await captureScreenshot(page, testInfo, "a6-started-template-chat-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await captureScreenshot(page, testInfo, "a6-started-template-chat-light");
});

test("a lost creation acknowledgement keeps newer preview edits and requires an explicit new intent", async ({
  page,
}, testInfo) => {
  await account(page, "template-recovery");
  const { creates, sends } = requests(page);
  await openNewBot(page);
  const form = await choose(page);
  let release!: () => void;
  let committed!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const written = new Promise<void>((resolve) => {
    committed = resolve;
  });
  let saved: Bot | undefined;
  await page.route("**/rpc/bots/create", async (route) => {
    if (saved) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    saved = ((await response.json()) as { json: Bot }).json;
    committed();
    await released;
    await route.abort("failed");
  });
  try {
    await form.getByRole("button", { name: "Create", exact: true }).click();
    await written;
    const keptRules = "  Newer unsent rules\n\nKeep this draft.  ";
    await form.getByLabel("Name", { exact: true }).fill("Retained edited bot");
    await form.getByRole("textbox", { name: "Instructions", exact: true }).fill(keptRules);
    release();
    await expect(
      form.getByText("Bot created. Your edits are kept.", { exact: true }),
    ).toBeVisible();
    await expect(form.getByLabel("Name", { exact: true })).toHaveValue("Retained edited bot");
    await expect(form.getByRole("textbox", { name: "Instructions", exact: true })).toHaveValue(
      keptRules,
    );
    await expect(form.getByRole("button", { name: "Open bot", exact: true })).toBeVisible();
    const another = form.getByRole("button", { name: "Create another bot", exact: true });
    await expect(another).toBeVisible();
    expect(creates).toHaveLength(1);
    expect(sends).toEqual([]);
    expect(
      (await rpc<Bot[]>(page, "bots/list", {})).filter(
        (bot) => bot.spawnKey === creates[0]!.spawnKey,
      ),
    ).toHaveLength(1);
    expect(await rpc<Bot>(page, "bots/get", { botId: saved!.id })).toMatchObject({
      name: scenarios[0].name,
      instructions: scenarios[0].instructions,
    });
    await another.scrollIntoViewIfNeeded();
    await expect(another).toBeInViewport({ ratio: 1 });
    await captureScreenshot(page, testInfo, "a6-recovered-preview-edits-kept");
    await another.click();
    expect(creates).toHaveLength(1);
    await form.getByRole("button", { name: "Create", exact: true }).click();
    await expect(
      page.getByRole("combobox", { name: "Message Retained edited bot", exact: true }),
    ).toBeVisible();
    expect(creates).toHaveLength(2);
    expect(creates[1]!.spawnKey).not.toBe(creates[0]!.spawnKey);
    expect(activeBotId(page)).not.toBe(saved!.id);
    expect(await rpc<Bot>(page, "bots/get", { botId: activeBotId(page) })).toMatchObject({
      instructions: keptRules,
    });
    expect(sends).toEqual([]);
  } finally {
    release();
  }
});

test("a committed creation without its receipt cannot carry a preview or example across real Space reloads", async ({
  page,
}) => {
  const chiefA = await account(page, "template-space-aba");
  const meA = await rpc<Me>(page, "me", {});
  await openNewSpace(page);
  const dialog = page.getByRole("dialog", { name: "New space" });
  await dialog.getByLabel("Name").fill("Template second Space");
  await dialog.getByRole("button", { name: "Create space", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("rakazo:space-id")))
    .not.toBeNull();
  const spaceB = (await page.evaluate(() => localStorage.getItem("rakazo:space-id")))!;
  expect(spaceB).not.toBe(meA.spaceId);
  await completeOnboarding(page);
  const chiefB = activeBotId(page);
  const sidebar = page.getByTestId("bots-sidebar");
  async function switchTo(botId: string, spaceId: string) {
    await sidebar.locator(`[data-roster-bot-id="${botId}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/app/${botId}$`));
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("rakazo:space-id")))
      .toBe(spaceId);
  }
  await switchTo(chiefA, meA.spaceId);
  await openNewBot(page);
  const form = await choose(page);
  let release!: () => void;
  let finishRoute!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const routeFinished = new Promise<void>((resolve) => {
    finishRoute = resolve;
  });
  let saved: Bot | undefined;
  await page.route("**/rpc/bots/create", async (route) => {
    expect(route.request().headers()["x-rakazo-space-id"]).toBe(meA.spaceId);
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    saved = ((await response.json()) as { json: Bot }).json;
    await released;
    // A real cross-Space navigation reloads the document and abandons its request.
    await route.abort("aborted");
    finishRoute();
  });
  try {
    await form.getByRole("button", { name: "Create", exact: true }).click();
    await expect.poll(() => saved?.id).toBeTruthy();
    await switchTo(chiefB, spaceB!);
    await switchTo(chiefA, meA.spaceId);
    if (await form.isVisible())
      await form.getByRole("button", { name: "Cancel new bot", exact: true }).click();
    await openNewBot(page);
    const fresh = page.getByTestId("create-bot-form");
    await fresh.getByRole("button", { name: "Blank bot", exact: true }).click();
    await fresh.getByLabel("Name", { exact: true }).fill("Fresh editor after return");
    await fresh
      .getByRole("textbox", { name: "Instructions", exact: true })
      .fill("Keep current owner draft");
    release();
    await routeFinished;
    await frame(page);
    await expect(page).toHaveURL(new RegExp(`/app/${chiefA}$`));
    await expect(fresh.getByLabel("Name", { exact: true })).toHaveValue(
      "Fresh editor after return",
    );
    await expect(fresh.getByRole("textbox", { name: "Instructions", exact: true })).toHaveValue(
      "Keep current owner draft",
    );
    await fresh.getByRole("button", { name: "Cancel new bot", exact: true }).click();
    await sidebar.locator(`[data-roster-bot-id="${saved!.id}"]`).click();
    await expect(composer(page)).toBeVisible();
    await expect(page.getByRole("button", { name: "Try example", exact: true })).toHaveCount(0);
    expect(saved!.spaceId).toBe(meA.spaceId);
  } finally {
    release();
  }
});
