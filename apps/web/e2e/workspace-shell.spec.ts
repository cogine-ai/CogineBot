import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { MessageBlock, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, completeOnboarding, rpc, signup } from "./helpers";

const viewport = { width: 1280, height: 800 };
const earlier = "Earlier conversation notes";

async function capture(page: Page, testInfo: TestInfo, name: string, sidebarWidth?: number) {
  await page.mouse.move(1278, 798);
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({
    path,
    animations: "disabled",
    caret: "hide",
    clip: sidebarWidth === undefined ? undefined : { x: 0, y: 0, width: sidebarWidth, height: 800 },
  });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function seedHistory(thread: ThreadSnapshot, botId: string, group: ThreadSnapshot) {
  const databaseUrl = process.env.DATABASE_URL;
  const databaseName = process.env.VERIFY_ISOLATED_DATABASE;
  if (!databaseUrl || !databaseName) throw new Error("Requires the isolated E2E database");
  const connection = new URL(databaseUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname) ||
    connection.pathname !== `/${databaseName}`
  )
    throw new Error("Refusing to seed a non-isolated E2E database");
  const { createDb, createThreadMessageInTransaction } = await import(
    "../../../packages/db/src/index"
  );
  const db = createDb(databaseUrl, { poolMax: 1 });
  const text = (value: string): MessageBlock => ({ kind: "text", text: value });
  const diff = text(
    [
      "The order history button is ready.",
      "",
      "```diff src/orders/OrderRow.tsx",
      "- <Button disabled>Details</Button>",
      "+ <Button onClick={openHistory}>Order history</Button>",
      "```",
    ].join("\n"),
  );
  try {
    await db.prisma.$transaction(async (tx) => {
      for (let index = 0; index < 112; index++) {
        await createThreadMessageInTransaction(tx, {
          threadId: thread.threadId,
          botId: index % 2 === 0 ? undefined : botId,
          role: index % 2 === 0 ? "user" : "bot",
          blocks: [text(`${earlier} ${index + 1}. Compare the order history with the receipt.`)],
        });
      }
      await createThreadMessageInTransaction(tx, {
        threadId: thread.threadId,
        botId,
        role: "bot",
        blocks: [diff],
      });
      await createThreadMessageInTransaction(tx, {
        threadId: group.threadId,
        role: "user",
        blocks: [text("Can we review the order history together?")],
      });
      await createThreadMessageInTransaction(tx, {
        threadId: group.threadId,
        botId,
        role: "bot",
        blocks: [
          text("The preview is ready."),
          { kind: "card", lines: [{ k: "Review", v: "Ready" }] },
        ],
      });
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`workspace navigation and conversation states in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await signup(
      page,
      `workspace-${theme}-${Date.now()}@example.test`,
      "password12",
      "Workspace Review",
    );
    await completeOnboarding(page);
    const botId = activeBotId(page);
    const designer = await rpc<{ id: string }>(page, "bots/create", {
      name: "Designer",
      title: "Product design",
      description: "Reviews order history.",
    });
    const reviewer = await rpc<{ id: string }>(page, "bots/create", {
      name: "Reviewer",
      title: "Quality",
      description: "Checks receipts.",
    });
    const group = await rpc<{ id: string }>(page, "groups/create", {
      name: "Product review",
      botIds: [botId, designer.id],
    });
    await rpc(page, "bots/update", { botId, title: "Engineering", pinned: true });
    await rpc(page, "botSections/create", { botId: designer.id, name: "Product" });
    await rpc(page, "threads/markUnread", { botId: designer.id });
    await rpc(page, "threads/send", { botId: reviewer.id, text: "Create a space named Preview" });
    await seedHistory(
      await rpc<ThreadSnapshot>(page, "threads/get", { botId }),
      botId,
      await rpc<ThreadSnapshot>(page, "threads/get", { groupId: group.id }),
    );

    const current = `/app/${botId}`;
    const sidebar = page.getByTestId("bots-sidebar");
    const column = page.getByTestId("conversation-column");
    const composer = page.getByTestId("composer-bar");
    const message = composer.getByRole("combobox", { name: "Message Chief" });
    const panel = page.getByTestId("side-panel");
    const connection = page.getByTestId("connection-status");
    const image = (name: string, width?: number) =>
      capture(page, testInfo, `${name}-${theme}`, width);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.addInitScript(() => {
      const realFetch = window.fetch.bind(window);
      let connection = new AbortController();
      window.addEventListener("test-disconnect-thread", () => {
        connection.abort(new TypeError("Failed to fetch"));
      });
      window.addEventListener("test-reconnect-thread", () => {
        connection = new AbortController();
      });
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url, location.href).pathname !== "/rpc/threads/subscribe")
          return realFetch(input, init);
        const { signal } = connection;
        signal.throwIfAborted();
        const response = await realFetch(input, init);
        if (!response.body) return response;
        // End the live response body, including if the browser would otherwise
        // keep an already-open loopback stream alive.
        const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
          signal,
        });
        return new Response(stream, response);
      };
    });
    const session = "**/api/auth/get-session*";
    await page.route(
      session,
      async (route) => {
        await gate;
        await route.continue();
      },
      { times: 1 },
    );
    await page.goto(current, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Opening your Space…")).toBeVisible();
    await image("workspace-opening");
    release();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(
      column.getByText("The order history button is ready.", { exact: true }),
    ).toBeVisible();
    await expect(sidebar).toHaveCSS("width", "280px");
    await expect(panel).toHaveAttribute("data-panel", "closed");
    await expect(column).toHaveCSS("width", "760px");
    await expect(composer).toHaveCSS("width", "760px");
    await expect(composer).toHaveCSS("border-top-left-radius", "24px");
    await expect(page.getByTestId("bot-settings-trigger")).toContainText("Engineering");
    await image("workspace-direct");

    await page.getByTestId("bot-settings-trigger").click();
    await expect(panel).toHaveCSS("width", "384px");
    await expect(panel.getByRole("button", { name: "Close panel" })).toBeVisible();
    await image("workspace-bot-panel");
    await panel.getByRole("button", { name: "Close panel" }).click();

    await sidebar.locator(`[data-roster-group-id="${group.id}"]`).click();
    await expect(page.getByText("2 bots", { exact: true })).toBeVisible();
    await expect(column.getByText("The preview is ready.", { exact: true })).toBeVisible();
    await image("workspace-group");
    await sidebar.locator(`[data-roster-bot-id="${botId}"]`).click();
    await expect(message).toBeVisible();

    await expect(sidebar.locator("[data-conversation-attention=unread]").first()).toBeVisible();
    await expect(sidebar.locator("[data-conversation-attention=approval]").first()).toBeVisible();
    await image("workspace-sidebar", 280);
    await page.keyboard.press("ControlOrMeta+K");
    const search = sidebar.getByPlaceholder("Search", { exact: true });
    await expect(search).toBeFocused();
    await search.fill("Designer");
    await expect(page.getByTestId("space-search-results").getByText("Designer")).toBeVisible();
    await image("workspace-search", 280);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("space-search-results")).toHaveCount(0);
    await page.getByTestId("minimize-bots-sidebar").click();
    await expect(sidebar).toHaveCSS("width", "76px");
    await image("workspace-compact", 76);
    await page.getByTestId("restore-bots-sidebar").click();
    await page.getByTestId("space-menu-trigger").click();
    await expect(page.getByTestId("create-new-space")).toBeVisible();
    await image("workspace-space-menu", 280);
    await page.keyboard.press("Escape");

    const transcript = page.getByTestId("transcript");
    await transcript.hover();
    await page.mouse.wheel(0, -2400);
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    const earlierMessage = transcript.getByText(new RegExp(earlier)).first();
    await earlierMessage.scrollIntoViewIfNeeded();
    await earlierMessage.hover();
    const row = earlierMessage.locator("xpath=ancestor::*[@data-message-id][1]");
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(page.getByTestId("reply-chip")).toBeVisible();
    await expect(page.getByRole("button", { name: "Load earlier messages" })).toBeVisible();
    await image("workspace-history");
    await page.getByRole("button", { name: "Cancel reply" }).click();
    await page.getByRole("button", { name: "Jump to latest" }).click();

    const stop = composer.getByRole("button", { name: "Stop", exact: true });
    // The same loopback API used by the desktop app remains reachable even
    // when the host has no external network connectivity.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      window.dispatchEvent(new Event("offline"));
    });
    try {
      await message.fill("Keep working until I stop you");
      await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await message.press("Enter");
      await expect(stop).toBeEnabled();
      await expect(connection).toHaveCount(0);
      await expect(message).toBeEditable();
      await image("workspace-working");
      await stop.click();
      await expect(stop).toHaveCount(0);
    } finally {
      await page.evaluate(() => {
        Reflect.deleteProperty(navigator, "onLine");
        window.dispatchEvent(new Event("online"));
      });
    }

    await message.fill("Keep this draft");
    await page.evaluate(() => window.dispatchEvent(new Event("test-disconnect-thread")));
    try {
      await expect(connection).toContainText("Reconnecting");
      await expect(
        connection.getByRole("button", { name: "Retry now", exact: true }),
      ).toBeVisible();
      await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
      await expect(message).toHaveValue("Keep this draft");
      await image("workspace-disconnected");
    } finally {
      await page.evaluate(() => window.dispatchEvent(new Event("test-reconnect-thread")));
    }
    // Reconnecting now clears automatically once snapshot refresh and resubscribe succeed
    // (no longer waiting a full 20s heartbeat), so Retry now may already be detached.
    await expect(connection).toHaveCount(0, { timeout: 35_000 });
    await expect(message).toHaveValue("Keep this draft");

    const space = await rpc<{ id: string }>(page, "spaces/create", { name: "Empty workspace" });
    await page.evaluate((id) => localStorage.setItem("rakazo:space-id", id), space.id);
    await page.goto("/app");
    await expect(page.getByRole("heading", { name: "Create your first bot" })).toBeVisible();
    await image("workspace-empty");
    await page.getByRole("button", { name: "Create new Bot", exact: true }).click();
    await expect(panel).toHaveAttribute("data-panel", "create");
  });
}
