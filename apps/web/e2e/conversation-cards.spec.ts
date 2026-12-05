import { expect, test } from "@playwright/test";
import type { MessageBlock, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "./helpers";

async function seedCards(thread: ThreadSnapshot, group: ThreadSnapshot, botId: string) {
  const databaseUrl = process.env.DATABASE_URL;
  const databaseName = process.env.VERIFY_ISOLATED_DATABASE;
  if (!databaseUrl || !databaseName) throw new Error("Requires the isolated E2E database");
  const connection = new URL(databaseUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname) ||
    connection.pathname !== `/${databaseName}`
  ) {
    throw new Error("Refusing to seed a non-isolated E2E database");
  }
  const { createDb, createThreadMessageInTransaction } = await import(
    "../../../packages/db/src/index"
  );
  const db = createDb(databaseUrl, { poolMax: 1 });
  const chart: MessageBlock = {
    kind: "chart",
    name: "Orders",
    spec: {
      title: "Orders by week",
      height: 180,
      marks: [{ type: "barY", options: { x: "week", y: "orders" } }],
    },
    data: [
      { week: "Week 1", orders: 16 },
      { week: "Week 2", orders: 24 },
    ],
  };
  const cloud: MessageBlock = {
    kind: "cloud_agent",
    agentId: "cloud-card-emulator",
    title: "Review the order history",
    branch: "feature/order-history",
    status: "failed",
    url: "https://example.test/agents/order-history",
  };

  try {
    await db.prisma.$transaction(async (tx) => {
      await createThreadMessageInTransaction(tx, {
        threadId: thread.threadId,
        botId,
        role: "bot",
        blocks: [chart, cloud],
      });
      await createThreadMessageInTransaction(tx, {
        threadId: group.threadId,
        botId,
        role: "bot",
        blocks: [
          {
            kind: "card",
            lines: [
              { k: "Preview", v: "Ready" },
              { k: "Receipts", v: "Verified" },
            ],
          },
        ],
      });
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`conversation card shells in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: theme });
    await signup(
      page,
      `conversation-cards-${theme}-${Date.now()}@example.test`,
      "password12",
      "Card Review",
    );
    await completeOnboarding(page);
    const botId = activeBotId(page);
    const reviewerId = await createNamedBot(page, "Reviewer");
    const group = await rpc<{ id: string }>(page, "groups/create", {
      name: "Order review",
      botIds: [botId, reviewerId],
    });
    await seedCards(
      await rpc<ThreadSnapshot>(page, "threads/get", { botId }),
      await rpc<ThreadSnapshot>(page, "threads/get", { groupId: group.id }),
      botId,
    );

    await page.goto(`/app/${botId}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const chart = page.getByTestId("message-chart-card");
    await expect(chart.getByText("Orders by week")).toBeVisible();
    await expect(chart.getByText("Week 1", { exact: true })).toBeVisible();
    const messageColumn = page.getByTestId("bot-message-column").filter({ has: chart });
    await expect(chart).toHaveCSS(
      "width",
      await messageColumn.evaluate((element) => getComputedStyle(element).width),
    );
    await expect(chart).toHaveCSS("border-top-left-radius", "14px");
    const cloud = page.getByTestId("cloud-agent-card");
    await expect(cloud).toHaveCSS("width", "440px");
    await expect(cloud).toHaveCSS("padding-top", "16px");
    await expect(cloud.getByText("failed", { exact: true })).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect(page.getByRole("link", { name: /Review the order history/ })).toHaveAttribute(
      "href",
      "https://example.test/agents/order-history",
    );
    await captureScreenshot(page, testInfo, `conversation-chart-and-cloud-${theme}`);
    await chart.getByRole("button", { name: "Expand" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Close chart" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    await page.goto(`/app/g/${group.id}`);
    const summary = page.getByTestId("message-summary-card");
    await expect(summary.getByText("Receipts", { exact: true })).toBeVisible();
    await expect(summary).toHaveCSS("width", "440px");
    await expect(summary).toHaveCSS("border-top-left-radius", "14px");
    await captureScreenshot(page, testInfo, `conversation-group-summary-${theme}`);
  });
}
