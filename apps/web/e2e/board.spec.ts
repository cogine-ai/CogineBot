import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, createNamedBot, signup } from "./helpers";

const copy = {
  en: {
    board: "Board",
    newTicket: "New ticket",
    title: "Title",
    description: "Description",
    owner: "Owner",
    create: "Create",
    empty: "No tickets yet",
    status: "Status",
    priority: "Priority",
    comment: "Comment",
    back: "Back",
    close: "Close",
    save: "Save",
    statuses: ["To do", "In progress", "In review", "Blocked", "Done", "Won't do"],
    priorities: ["Low", "Normal", "High", "Urgent"],
    ticketMissing: "Ticket not found.",
    justNow: "just now",
    copyCode: "Copy code",
    copyDiagramSource: "Copy diagram source",
    showSource: "Show source",
    showDiagram: "Show diagram",
  },
  "zh-CN": {
    board: "看板",
    newTicket: "新建工单",
    title: "标题",
    description: "描述",
    owner: "负责人",
    create: "创建",
    empty: "暂无工单",
    status: "状态",
    priority: "优先级",
    comment: "评论",
    back: "返回",
    close: "关闭",
    save: "保存",
    statuses: ["待处理", "进行中", "审核中", "卡住", "完成", "不做"],
    priorities: ["低", "普通", "高", "紧急"],
    ticketMissing: "找不到工单。",
    justNow: "刚刚",
    copyCode: "复制代码",
    copyDiagramSource: "复制图表源码",
    showSource: "显示源码",
    showDiagram: "显示图表",
  },
};

for (const [locale, labels] of Object.entries(copy)) {
  test(`board creates a ticket and opens it (${locale})`, async ({ page }, testInfo) => {
    test.skip(
      process.env.TICKET_BOARD_ENABLED !== "true",
      "Optional board is disabled for this integration.",
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    const stamp = Date.now();
    const title = "Ship the board";
    const description = "Track the kanban launch.";
    await signup(page, `board-${stamp}@rakazo.test`, "password12", "Board QA");
    await completeOnboarding(page);
    await createNamedBot(page, "Planner");

    await page.evaluate((value) => localStorage.setItem("rakazo.uiLocale", value), locale);
    await page.reload();
    await page.getByTestId("user-menu-trigger").click();
    await page.getByRole("button", { name: labels.board, exact: true }).click();
    await expect(page).toHaveURL(/\/app\/board$/);
    await expect(page.getByRole("heading", { name: labels.board, exact: true })).toBeVisible();
    await expect(page.getByTestId("board-columns")).toBeVisible();
    await expect(page.getByText(labels.empty, { exact: true })).toBeVisible();
    const board = page.getByTestId("board-columns");
    expect(await board.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(page.getByRole("link", { name: labels.back, exact: true })).toBeVisible();
    const columns = board.getByRole("heading", { level: 2 });
    await expect(columns).toHaveText(labels.statuses);
    await expect(columns.last()).toBeInViewport();
    await page.setViewportSize({ width: 800, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    expect(
      await board.evaluate(
        (node) => node.parentElement!.scrollWidth > node.parentElement!.clientWidth,
      ),
    ).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await captureScreenshot(page, testInfo, "board-kanban");

    await page.getByRole("button", { name: labels.newTicket, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: labels.newTicket });
    await expect(dialog.getByRole("button", { name: labels.close, exact: true })).toBeVisible();
    const priority = dialog.getByRole("combobox", { name: labels.priority, exact: true });
    await expect(priority.getByRole("option")).toHaveText(labels.priorities);
    await expect(priority).toHaveValue("normal");
    await priority.selectOption({ label: labels.priorities[3] });
    await dialog.getByLabel(labels.title).fill(title);
    await dialog.getByLabel(labels.description).fill(description);
    const owner = dialog.getByLabel(labels.owner);
    await expect(owner.locator("option", { hasText: "Planner" })).toHaveCount(1);
    await owner.selectOption({ label: "Planner" });
    await captureScreenshot(page, testInfo, "board-ticket-form");
    await dialog.getByRole("button", { name: labels.create, exact: true }).click();

    await expect(dialog).toBeHidden();
    const card = page.locator("[data-testid^='board-card-']").filter({ hasText: title });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Planner");
    await captureScreenshot(page, testInfo, "board-ticket-created");

    await card.click();
    const detail = page.getByRole("dialog", { name: title });
    await expect(detail.getByLabel(labels.title)).toHaveValue(title);
    await expect(detail.getByTestId("ticket-description")).toHaveValue(description);
    await expect(detail.getByTestId("ticket-comments")).toBeVisible();
    const status = detail.getByRole("combobox", { name: labels.status, exact: true });
    await expect(status.getByRole("option")).toHaveText(labels.statuses);
    await expect(status).toHaveValue("todo");
    await expect(detail.getByRole("combobox", { name: labels.priority, exact: true })).toHaveValue(
      "urgent",
    );
    const comment = "Keep the release notes short.";
    const code = "const release = 'ready';";
    const diagram = "flowchart TD\n  A[Draft] --> B[Review]\n  accTitle: Release flow";
    await detail
      .getByRole("textbox", { name: labels.comment, exact: true })
      .fill(`${comment}\n\n\`\`\`js\n${code}\n\`\`\`\n\n\`\`\`mermaid\n${diagram}\n\`\`\``);
    await detail.getByRole("button", { name: labels.comment, exact: true }).click();
    await expect(detail.getByText(comment, { exact: true })).toBeVisible();
    await expect(detail.locator("time")).toHaveText(labels.justNow);
    await expect(detail.getByText(code, { exact: true })).toBeVisible();
    const diagramImage = detail.getByRole("img", { name: "Release flow", exact: true });
    await expect(diagramImage).toBeVisible();
    await expect(detail.getByRole("button", { name: labels.copyCode, exact: true })).toBeVisible();
    await expect(
      detail.getByRole("button", { name: labels.copyDiagramSource, exact: true }),
    ).toBeVisible();
    await captureScreenshot(page, testInfo, "board-comment-markdown");
    await detail.getByRole("button", { name: labels.showSource, exact: true }).click();
    await expect(detail.locator("pre code.language-mermaid")).toHaveJSProperty(
      "textContent",
      `${diagram}\n`,
    );
    await detail.getByRole("button", { name: labels.showDiagram, exact: true }).click();
    await expect(diagramImage).toBeVisible();

    await status.selectOption({ label: labels.statuses[2] });
    await captureScreenshot(page, testInfo, "board-ticket-detail");
    await page.route(
      "**/rpc/tickets/update",
      (route) =>
        route.fulfill({
          status: 400,
          json: {
            json: {
              defined: false,
              code: "BAD_REQUEST",
              status: 400,
              message: "Ticket not found.",
            },
          },
        }),
      { times: 1 },
    );
    const save = detail.getByRole("button", { name: labels.save, exact: true });
    await save.click();
    await expect(detail.getByRole("alert")).toHaveText(labels.ticketMissing);
    await captureScreenshot(page, testInfo, "board-ticket-save-error");

    await save.click();
    await expect(detail).toBeHidden();
    const reviewColumn = board.locator("section").filter({
      has: page.getByRole("heading", { name: labels.statuses[2], exact: true }),
    });
    await expect(reviewColumn.getByText(title, { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, "board-ticket-moved");
    await card.click();
    await expect(status).toHaveValue("review");
    await detail.getByRole("button", { name: labels.close, exact: true }).click();
    await expect(detail).toBeHidden();
  });
}
