import { readFile } from "node:fs/promises";
import type { Locator, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Me, MessageBlock, RakazoDesktop, ThreadSnapshot } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "./helpers";

const longChoiceQuestion =
  "为了核对所有订单的总金额和实际支付记录，你希望我先查看哪一张收据并整理里面的商品明细？";
const choiceOptions = [
  { id: "first", letter: "A", label: "先查看第一张收据，核对商品数量和每项费用" },
  { id: "latest", letter: "B", label: "从最新一张收据开始，先确认折扣和退款记录" },
];

async function cardScreenshot(card: Locator, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await card.evaluate((element) =>
    element.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await card.screenshot({ path, animations: "disabled", caret: "hide" });
  await info.attach(name, { path, contentType: "image/png" });
}

test("an outgoing approval lets the owner review and edit only the body", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=outgoing-approval");
  const card = page.getByTestId("message-ask-card");
  const body = card.getByRole("textbox", { name: "Message" });
  const send = card.getByRole("button", { name: "Approve and send" });
  await expect(card).toContainText("team@example.test");
  await expect(card).toContainText("Design review");
  await expect(card.getByRole("textbox")).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveCount(2);
  await expect(body).toHaveValue(/Monday/);
  await body.fill("  ");
  await expect(send).toBeDisabled();
  const revised = "Hi team,\n\nLet's review the new designs on Tuesday at 10.";
  await body.fill(revised);
  await cardScreenshot(card, testInfo, "b-outgoing-approval-edit");
  await send.click();
  await expect(card.getByText("Approved", { exact: true })).toBeVisible();
  expect(await card.locator("p").textContent()).toBe(revised);
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByRole("button")).toHaveCount(0);
  await cardScreenshot(card, testInfo, "b-outgoing-approval-reviewed");
});

async function seedCards(
  thread: ThreadSnapshot,
  group: ThreadSnapshot,
  actor: Me,
  botId: string,
  file: { id: string },
  image: { id: string },
) {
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
  const [{ createDb, createThreadMessageInTransaction }, { checkPageSource }] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/page-kit/src/validate"),
  ]);
  const source =
    'export default function Notes() { return <Page title="Order review"><Text>Verify the order history and receipts.</Text></Page>; }';
  const compiled = checkPageSource(source);
  if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
  const db = createDb(databaseUrl, { poolMax: 1 });
  const chart: MessageBlock = {
    kind: "chart",
    name: "Orders",
    spec: {
      title: "Orders by week",
      height: 180,
      marks: [
        { type: "barY", options: { x: "week", y: "orders" } },
        {
          type: "barY",
          data: [{ week: "Week 2", orders: 24 }],
          options: { x: "week", y: "orders", fill: "var(--bot)" },
        },
      ],
    },
    data: [{ week: "Week 1", orders: 16 }],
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
      const cardPage = await tx.page.create({
        data: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          botId,
          title: "Order review",
          versions: { create: { version: 1, title: "Order review", source, code: compiled.code } },
        },
      });
      const app = {
        kind: "app_connect",
        provider: "github",
        connectorId: "composio",
        name: "GitHub",
        description: "Read issues and open pull requests",
        logo: null,
      } as const;
      const approval = {
        kind: "ask",
        text: "Run the approved review",
        detail: "Command: check-report",
        approvalEffectId: "order-review-approved",
        status: "answered",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      } as const;
      const draft: MessageBlock = {
        kind: "skill_draft",
        skillId: "fixture-skill",
        name: "Review an order report",
        goal: "Group the orders by week and verify the receipt totals.",
        status: "draft",
        playbook: {
          whenToUse: "During a review",
          inputs: ["Order report"],
          steps: ["Group orders by week"],
          howToCheck: "Compare receipt totals",
          whatToReturn: "A short report",
          approvalBoundaries: "Review only",
          failureHandling: "Report missing inputs",
        },
      };
      const messages: MessageBlock[][] = [
        [chart],
        [
          {
            kind: "text",
            text: "Token usage increased in this chat.",
            usageCheck: {
              automatic: true,
              alert: "tokens",
              runs: 9,
              failed: 0,
              tokens: 103400,
              routineTokens: 26700,
              missingTokens: 0,
              queueMs: 1700,
              firstReplyMs: 4100,
              longestMs: 48600,
              recentRuns: 5,
              recentFailed: 0,
              recentReplies: 4,
              recentSlow: 0,
              recentTokens: 63400,
              typicalTokens: 10000,
            },
          },
        ],
        [cloud],
        [
          {
            ...cloud,
            agentId: "running-fixture",
            title: "Prepare the order report",
            status: "running",
          },
        ],
        [{ ...app, status: "pending" }],
        [{ ...app, name: "GitHub work", status: "connected" }],
        [
          {
            kind: "mcp_approval",
            name: "Sample catalog",
            serverId: "fixture-server",
            transport: "streamable_http",
            endpoint: "https://mcp.example.test",
            needsOAuth: true,
            status: "pending",
          },
        ],
        [{ ...approval, actions: [...approval.actions], answer: "allow" }],
        [
          {
            ...approval,
            text: "Run the declined review",
            actions: [...approval.actions],
            answer: "deny",
          },
        ],
        [{ kind: "page", pageId: cardPage.id, version: 1, title: cardPage.title }],
        [
          {
            kind: "file",
            artifactId: file.id,
            name: "review.md",
            mimeType: "text/markdown",
            size: 30,
          },
        ],
        [draft],
        [
          {
            kind: "image",
            artifactId: image.id,
            name: "Order review artwork",
            mimeType: "image/png",
          },
        ],
        [
          {
            kind: "text",
            text: "| Week | Orders |\n| --- | --- |\n| Week 1 | 16 |\n| Week 2 | 24 |",
          },
        ],
        [
          {
            kind: "choice",
            question: longChoiceQuestion,
            options: choiceOptions,
          },
        ],
        [
          {
            kind: "choice",
            question: longChoiceQuestion,
            options: choiceOptions,
            answerId: "first",
          },
        ],
      ];
      for (const blocks of messages) {
        await createThreadMessageInTransaction(tx, {
          threadId: thread.threadId,
          botId,
          role: "bot",
          blocks,
        });
      }
      await createThreadMessageInTransaction(tx, {
        threadId: thread.threadId,
        botId,
        role: "bot",
        clientNonce: "call:cards:reply",
        blocks: [{ kind: "text", text: "We reviewed the order report." }],
      });
      await createThreadMessageInTransaction(tx, {
        threadId: thread.threadId,
        botId,
        role: "bot",
        clientNonce: "call:cards:marker",
        blocks: [
          {
            kind: "voice_call",
            callId: "cards",
            title: "Review the order report",
            farewell: "See you later.",
          },
        ],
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

test("a confirmed desktop region is ready for typing without a second click", async ({ page }) => {
  const png = await readFile(new URL("../public/icon-512.png", import.meta.url));
  await page.addInitScript(
    (bytes) => {
      const pointAndAsk: NonNullable<RakazoDesktop["pointAndAsk"]> = {
        pick: async () => ({ status: "selected", png: new Uint8Array(bytes) }),
        onRequest: (listener) => {
          const receive = () => listener({ status: "selected", png: new Uint8Array(bytes) });
          window.addEventListener("test:screen-selection", receive);
          return () => window.removeEventListener("test:screen-selection", receive);
        },
      };
      Object.defineProperty(window, "rakazoDesktop", {
        value: { platform: "darwin", pointAndAsk },
      });
    },
    [...png],
  );
  await signup(page, `screen-desktop-${Date.now()}@example.test`, "password12", "Viewer");
  await completeOnboarding(page);
  const open = page.getByRole("button", { name: "Point and Ask" });
  await expect(open).toBeEnabled();
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  await composer.fill("A separate draft");
  const question = page.getByRole("textbox", { name: "Ask about the selection" });
  await page.evaluate(() => window.dispatchEvent(new Event("test:screen-selection")));
  await expect(question).toBeFocused();
  await page.keyboard.type("Which shapes are visible?");
  await expect(question).toHaveValue("Which shapes are visible?");
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(composer).toHaveValue("A separate draft");
  await open.click();
  await page.getByRole("button", { name: "Capture screen" }).click();
  await expect(question).toBeFocused();
  await expect(question).toHaveValue("");
});

test("Point and Ask sends only the chosen region and preserves a separate draft", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signup(page, `screen-${Date.now()}@example.test`, "password12", "Viewer");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  const draft = "Keep this draft for later";
  await composer.fill(draft);
  const open = page.getByRole("button", { name: "Point and Ask" });
  const dialog = page.getByRole("dialog", { name: "Point and Ask" });
  const source = await readFile(new URL("../public/icon-512.png", import.meta.url));
  const load = async () => {
    await open.click();
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "window.png",
      mimeType: "image/png",
      buffer: source,
    });
    await expect(dialog.getByRole("button", { name: "Select a region" })).toBeVisible();
  };
  const writes: string[] = [];
  page.on("request", (req) => {
    if (/\/rpc\/(artifacts\/create|threads\/(send|askAboutScreen))$/.test(req.url()))
      writes.push(new URL(req.url()).pathname);
  });
  await load();
  const send = dialog.getByRole("button", { name: "Send", exact: true });
  const question = dialog.getByRole("textbox", { name: "Ask about the selection" });
  const image = dialog.getByRole("button", { name: "Select a region" });
  await question.fill("Do not send this");
  await expect(send).toBeDisabled();
  await image.click();
  await expect(send).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveValue(draft);
  await load();
  await expect(question).toHaveValue("");
  await image.hover();
  const box = await image.boundingBox();
  if (!box) throw new Error("Missing screen selection surface");
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25, { steps: 8 });
  await page.mouse.up();
  await expect(send).toBeDisabled();
  await question.fill("Which shapes are visible?");
  await expect(send).toBeEnabled();
  await cardScreenshot(dialog, info, "b-point-and-ask");
  expect(writes).toEqual([]);
  const posted = page.waitForRequest("**/rpc/threads/askAboutScreen");
  await send.click();
  const { json } = (await posted).postDataJSON();
  expect(json).toMatchObject({ botId, threadId, question: "Which shapes are visible?" });
  const crop = Buffer.from(json.contentBase64, "base64");
  for (const offset of [16, 20]) {
    expect(
      Math.abs(crop.readUInt32BE(offset) - source.readUInt32BE(offset) / 2),
    ).toBeLessThanOrEqual(2);
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("message-image-card").getByRole("img")).toBeVisible();
  await expect(composer).toHaveValue(draft);
  expect(writes).toEqual(["/rpc/threads/askAboutScreen"]);
  await captureScreenshot(page, info, "b-point-and-ask-sent");
});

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
    const [file, image] = await Promise.all([
      rpc<{ id: string }>(page, "artifacts/create", {
        botId,
        name: "review.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from("# Order review\nCheck receipts.").toString("base64"),
      }),
      rpc<{ id: string }>(page, "artifacts/create", {
        botId,
        name: "order-review.png",
        mimeType: "image/png",
        contentBase64: (
          await readFile(new URL("../public/icon-192.png", import.meta.url))
        ).toString("base64"),
      }),
    ]);
    await seedCards(
      await rpc<ThreadSnapshot>(page, "threads/get", { botId }),
      await rpc<ThreadSnapshot>(page, "threads/get", { groupId: group.id }),
      await rpc<Me>(page, "me", {}),
      botId,
      file,
      image,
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
    const cloud = page
      .getByTestId("cloud-agent-card")
      .filter({ hasText: "Review the order history" });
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
    await cardScreenshot(chart, testInfo, `b-chart-${theme}`);
    const usage = page.getByTestId("usage-check-card");
    await expect(usage).toContainText("6.34×");
    await expect(usage).not.toContainText("Last 7 days");
    await cardScreenshot(usage, testInfo, `b-usage-alert-${theme}`);
    await usage.getByRole("button", { name: "Details" }).click();
    await expect(usage).toContainText("Last 7 days");
    await expect(usage).toContainText("103,400");
    await cardScreenshot(usage, testInfo, `b-usage-report-${theme}`);
    await usage.getByRole("button", { name: "Collapse" }).click();
    await expect(usage).not.toContainText("103,400");
    await cardScreenshot(cloud, testInfo, `b-cloud-failed-${theme}`);
    const cards = [
      [
        "cloud",
        page.getByTestId("cloud-agent-card").filter({ hasText: "Prepare the order report" }),
      ],
      [
        "app",
        page
          .getByTestId("message-app-connect-card")
          .filter({ has: page.getByText("GitHub", { exact: true }) }),
      ],
      [
        "app-connected",
        page.getByTestId("message-app-connect-card").filter({ hasText: "GitHub work" }),
      ],
      [
        "approval-allowed",
        page.getByTestId("message-ask-card").filter({ hasText: "Run the approved review" }),
      ],
      [
        "approval-denied",
        page.getByTestId("message-ask-card").filter({ hasText: "Run the declined review" }),
      ],
      ["mcp", page.getByTestId("mcp-approval-card")],
      ["page", page.getByTestId("page-card")],
      ["file", page.getByTestId("message-file-card").filter({ hasText: "review.md" })],
      ["skill", page.getByTestId("skill-draft-card")],
      ["voice", page.getByTestId("voice-chat-card")],
      ["image", page.getByTestId("message-image-card")],
      ["table", page.getByTestId("table-card")],
    ] as const;
    for (const [name, card] of cards) {
      if (name === "image") await expect(card.getByRole("img")).toBeVisible();
      if (name === "page") await expect(card.locator("iframe")).toBeVisible();
      if (name === "table") {
        const lane = page.getByTestId("bot-message-column").filter({ has: card });
        await expect(card).toHaveCSS(
          "width",
          await lane.evaluate((el) => getComputedStyle(el).width),
        );
      }
      await cardScreenshot(card, testInfo, `b-${name}-${theme}`);
    }
    const app = page.getByTestId("message-app-connect-card").filter({
      has: page.getByText("GitHub", { exact: true }),
    });
    let finishAuthorization!: () => void;
    const authorization = new Promise<void>((resolve) => {
      finishAuthorization = resolve;
    });
    await page.route(
      "**/rpc/connections/begin",
      async (route) => {
        await authorization;
        await route.abort();
      },
      { times: 1 },
    );
    try {
      await app.getByRole("button", { name: "Authorize" }).click();
      await expect(app.getByText("Waiting…", { exact: true })).toBeVisible();
      await cardScreenshot(app, testInfo, `b-app-waiting-${theme}`);
    } finally {
      finishAuthorization();
    }
    const fileCard = page.getByTestId("message-file-card").filter({ hasText: "review.md" });
    await fileCard.getByRole("link", { name: /review.md/ }).click();
    await expect(page).toHaveURL(`/app/artifacts/${file.id}`);
    await expect(page.getByRole("heading", { name: "Order review" })).toBeVisible();
    await page.goBack();
    const uploadedImage = page.getByTestId("message-image-card");
    await uploadedImage.scrollIntoViewIfNeeded();
    const preview = uploadedImage.getByRole("button", {
      name: "Order review artwork",
      exact: true,
    });
    const edit = uploadedImage.getByRole("button", { name: "Edit image" });
    const actions = uploadedImage.getByTestId("message-image-actions");
    await preview.press("Tab");
    await expect(edit).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await expect(
      uploadedImage.getByRole("link", { name: "Download Order review artwork" }),
    ).toBeVisible();
    await expect(edit).toBeVisible();
    await cardScreenshot(uploadedImage, testInfo, `b-image-actions-${theme}`);
    const viewer = page.getByRole("dialog");
    const canvas = viewer.getByRole("button", { name: "Mark an area" });
    const sendEdits = viewer.getByRole("button", { name: "Send edits" });
    const tablet = { width: 901, height: 818 };
    await page.setViewportSize(tablet);
    await edit.click();
    await expect(canvas).toBeVisible();
    const edits = viewer.getByRole("heading", { name: "Edits" });
    await expect(edits).toHaveCount(0);
    await expect(viewer.getByText("Mark the image, then describe each change.")).toBeVisible();
    await expect(sendEdits).toBeDisabled();
    await expect
      .poll(async () => {
        const [photo, dialog] = await Promise.all([canvas.boundingBox(), viewer.boundingBox()]);
        return (
          !!photo &&
          !!dialog &&
          photo.height > tablet.height * 0.6 &&
          photo.width > dialog.width * 0.75
        );
      })
      .toBe(true);
    await expect(canvas).toBeInViewport({ ratio: 1 });
    await cardScreenshot(viewer, testInfo, `b-image-edits-empty-${theme}`);
    await viewer.getByRole("button", { name: "Place pin" }).click();
    await canvas.click();
    await expect(edits).toBeVisible();
    await expect(viewer.getByRole("textbox", { name: "Change 1" })).toBeFocused();
    await viewer.getByRole("button", { name: "Undo" }).click();
    await expect(edits).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await viewer.getByRole("button", { name: "Cancel" }).click();
    await expect(viewer).toBeHidden();
    await page.mouse.move(0, 0);
    await expect(actions).toHaveCSS("opacity", "0");
    await uploadedImage.hover();
    await expect(actions).toHaveCSS("opacity", "1");

    await preview.click();
    await expect(viewer.getByRole("img", { name: "Order review artwork" })).toBeVisible();
    await viewer.getByRole("button", { name: "Edit image" }).click();
    await expect(canvas).toBeVisible();
    // The editor starts at 16:9 until the square fixture loads.
    await expect
      .poll(() => canvas.evaluate((node) => node.clientWidth / node.clientHeight))
      .toBeCloseTo(1, 2);
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("Missing image bounds");
    await page.mouse.move(bounds.x + bounds.width / 4, bounds.y + bounds.height / 4);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.up();
    const note = viewer.getByRole("textbox", { name: "Change 1" });
    await expect(note).toBeFocused();
    await expect(sendEdits).toBeDisabled();
    await note.fill("Lighten the background");
    await expect(sendEdits).toBeEnabled();
    await viewer.getByRole("button", { name: "Place pin" }).click();
    // The first mark opens the edits panel and can resize the canvas.
    const resized = await canvas.boundingBox();
    if (!resized) throw new Error("Missing image bounds after the first edit");
    await canvas.click({ position: { x: resized.width * 0.75, y: resized.height * 0.75 } });
    const secondNote = viewer.getByRole("textbox", { name: "Change 2" });
    await secondNote.fill("Round this corner");
    const firstBadge = viewer.getByRole("button", { name: "Change 1", exact: true });
    await firstBadge.click();
    await expect(note).toBeFocused();
    await expect(firstBadge).toHaveAttribute("aria-current", "true");
    await expect(viewer.getByRole("textbox")).toHaveCount(2);
    await cardScreenshot(viewer, testInfo, `b-image-edits-${theme}`);
    await page.setViewportSize({ width: 780, height: 818 });
    await expect
      .poll(async () => {
        const [photo, first, second] = await Promise.all([
          canvas.boundingBox(),
          note.boundingBox(),
          secondNote.boundingBox(),
        ]);
        return (
          !!photo &&
          !!first &&
          !!second &&
          photo.y + photo.height <= first.y &&
          first.x + first.width <= second.x
        );
      })
      .toBe(true);
    await expect(sendEdits).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(sendEdits).toBeInViewport({ ratio: 1 });
    await expect(canvas).toBeInViewport({ ratio: 1 });
    await expect.poll(() => viewer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
    await cardScreenshot(viewer, testInfo, `b-image-edits-narrow-${theme}`);
    await page.setViewportSize({ width: 390, height: 510 });
    await viewer.getByRole("button", { name: "Change 2", exact: true }).click();
    await expect(secondNote).toBeFocused();
    await secondNote.fill("Round this corner. ".repeat(12));
    await expect(secondNote).toBeInViewport({ ratio: 1 });
    await expect(sendEdits).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 668, height: 375 });
    await expect(sendEdits).toBeInViewport({ ratio: 1 });
    await expect.poll(() => canvas.evaluate((node) => node.clientHeight)).toBeGreaterThan(150);
    await page.setViewportSize({ width: 1280, height: 800 });
    await viewer.getByRole("button", { name: "Undo" }).click();
    await expect(viewer.getByRole("textbox")).toHaveCount(1);
    await expect(note).toHaveValue("Lighten the background");
    await viewer.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Close image preview" }).click();
    await chart.getByRole("button", { name: "Expand" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Close chart" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    const allChoices = page.getByTestId("message-choice-card");
    const choice = allChoices.filter({ hasText: "Waiting…" });
    const question = choice.getByText(longChoiceQuestion, { exact: true });
    await expect(question).toBeVisible();
    await expect(choice.getByRole("button", { name: choiceOptions[0]!.label })).toBeEnabled();
    await expect(choice.locator("[data-question-header]")).toHaveText("Waiting…");
    const questionLayout = await question.evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return {
        lines: new Set(Array.from(text.getClientRects(), (rect) => rect.top)).size,
        hasHorizontalOverflow: element.scrollWidth > element.clientWidth,
      };
    });
    expect(questionLayout.lines).toBeGreaterThan(1);
    expect(questionLayout.hasHorizontalOverflow).toBe(false);
    await cardScreenshot(choice, testInfo, `b-choice-narrow-${theme}`);
    await page.setViewportSize({ width: 1280, height: 800 });
    const answeredChoice = allChoices.filter({ hasText: "Answered" });
    await expect(answeredChoice.locator("[data-question-header]")).toHaveText("Answered");
    await expect(
      answeredChoice.locator("[data-selected]").getByText(choiceOptions[0]!.label, { exact: true }),
    ).toBeVisible();
    await cardScreenshot(choice, testInfo, `b-choice-waiting-${theme}`);
    await cardScreenshot(answeredChoice, testInfo, `b-choice-answered-${theme}`);

    await rpc(page, "threads/send", {
      botId,
      text: "pick from these cities with tappable choices",
    });
    const ask = page
      .getByTestId("message-ask-card")
      .filter({ hasText: "Which city should I use?" });
    await expect(ask.getByRole("button", { name: "Berlin", exact: true })).toBeEnabled();
    await cardScreenshot(ask, testInfo, `b-ask-${theme}`);
    await ask.getByRole("button", { name: "Berlin", exact: true }).click();
    await expect(ask.getByText("Answered", { exact: true })).toBeVisible();
    await expect(ask.locator("[data-selected]").getByText("Berlin", { exact: true })).toBeVisible();
    await cardScreenshot(ask, testInfo, `b-ask-answered-${theme}`);

    await rpc(page, "threads/send", { botId: reviewerId, text: "Create a space named Preview" });
    await page.goto(`/app/${reviewerId}`);
    const approval = page.getByTestId("message-ask-card").filter({ hasText: /Create space/ });
    await expect(approval.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await cardScreenshot(approval, testInfo, `b-approval-${theme}`);
    await approval.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(approval.getByText("Cancelled", { exact: true })).toBeVisible();

    await page.goto(`/app/g/${group.id}`);
    const summary = page.getByTestId("message-summary-card");
    await expect(summary.getByText("Receipts", { exact: true })).toBeVisible();
    await expect(summary).toHaveCSS("width", "440px");
    await expect(summary).toHaveCSS("border-top-left-radius", "14px");
    await cardScreenshot(summary, testInfo, `b-summary-${theme}`);
    await captureScreenshot(page, testInfo, `conversation-group-summary-${theme}`);
  });
}
