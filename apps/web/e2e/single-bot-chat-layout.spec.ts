import type { Locator } from "@playwright/test";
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

const fixtureText = "从附件 `ledger-lite.zip` 解压， `export_csv()` 会按日期导出。";
const transcriptText = "从附件ledger-lite.zip解压，export_csv()会按日期导出。";

test("single Bot chat aligns grouped messages and follows the avatar accent", async ({
  page,
}, testInfo) => {
  // This matrix reloads both themes for every avatar and captures each color.
  test.setTimeout(240_000);
  const databaseUrl = process.env.DATABASE_URL;
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  test.skip(
    !databaseUrl || !isolatedDatabase || process.env.SANDBOX_PROVIDER !== "fake",
    "Requires the isolated verification database",
  );
  const connection = new URL(databaseUrl!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);

  await page.setViewportSize({ width: 1300, height: 1050 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `thread-layout-${Date.now()}@example.test`, "password12", "Chat Layout");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const peerId = await createNamedBot(page, "Design Bot");
  await rpc(page, "bots/update", { botId, name: "Coding-1", color: "#62A8EC::shape_0" });
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Layout group",
    botIds: [botId, peerId],
  });
  const single = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const team = await rpc<ThreadSnapshot>(page, "threads/get", { groupId: group.id });

  const { createDb, createThreadMessageInTransaction } = await import(
    "../../../packages/db/src/index"
  );
  const db = createDb(connection.toString(), {
    poolMax: 1,
    applicationName: "chat-layout-fixture",
  });
  type Fixture = { role: "user" | "bot"; at: number; blocks: MessageBlock[] };
  const text = (value: string): MessageBlock => ({ kind: "text", text: value });
  const messages: Fixture[] = [
    { role: "user", at: 0, blocks: [text("请把账目导出成 CSV。")] },
    { role: "user", at: 15, blocks: [text("好了吗？")] },
    { role: "bot", at: 40, blocks: [text("功能写好了，六项测试都已通过。")] },
    {
      role: "bot",
      at: 65,
      blocks: [
        {
          kind: "file",
          artifactId: "layout-fixture-zip",
          name: "ledger-lite.zip",
          mimeType: "application/zip",
          size: 3072,
        },
      ],
    },
    { role: "bot", at: 92, blocks: [text(`${fixtureText}\n\n\`\`\`ts\nexport_csv()\n\`\`\``)] },
    { role: "bot", at: 110, blocks: [{ kind: "card", lines: [{ k: "Tests", v: "6 passed" }] }] },
    { role: "bot", at: 411, blocks: [text("可以进入下一步。")] },
  ];
  let ids: string[] = [];
  try {
    const [identity] = await db.prisma.$queryRaw<
      Array<{ name: string }>
    >`SELECT current_database() AS name`;
    expect(identity?.name).toBe(isolatedDatabase);
    const base = Date.UTC(2026, 0, 15, 10, 41);
    ids = await db.prisma.$transaction(async (tx) => {
      const saved: string[] = [];
      for (const threadId of [single.threadId, team.threadId]) {
        for (const fixture of threadId === single.threadId ? messages : messages.slice(0, 3)) {
          const message = await createThreadMessageInTransaction(tx, {
            threadId,
            botId: fixture.role === "bot" ? botId : undefined,
            role: fixture.role,
            blocks: fixture.blocks,
          });
          await tx.message.update({
            where: { id: message.id },
            data: { createdAt: new Date(base + fixture.at * 1000) },
          });
          if (threadId === single.threadId) saved.push(message.id);
        }
      }
      return saved;
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }

  await page.goto(`/app/${botId}`);
  const column = page.getByTestId("conversation-column");
  const row = (index: number) => column.locator(`[data-message-id="${ids[index]}"]`);
  const bubble = (index: number) => row(index).getByTestId("message-user-bubble");
  const background = (element: Locator) =>
    element.evaluate((node) => getComputedStyle(node).backgroundColor);
  const captureLayout = async (name: string) => {
    await page.mouse.move(0, 0);
    await captureScreenshot(page, testInfo, name);
  };
  await expect(row(6)).toBeVisible();
  await expect(column).toHaveAttribute("data-single-bot-thread", "");
  await expect(row(2).getByTestId("message-speaker")).toHaveText(/Coding-1/);
  await expect(row(3).getByTestId("message-speaker")).toHaveCount(0);
  await expect(row(4).getByTestId("message-speaker")).toHaveCount(0);
  await expect(row(5).getByTestId("message-speaker")).toHaveCount(0);
  await expect(row(6).getByTestId("message-speaker")).toHaveCount(1);
  const fileCard = row(3).getByTestId("message-file-card");
  const content = [
    row(2).getByTestId("message-bot-bubble"),
    fileCard,
    row(4).getByTestId("message-bot-bubble"),
    row(5).getByTestId("message-summary-card"),
  ];
  const widthOrigin = (await column.boundingBox())!.x;
  for (const block of content) {
    expect((await block.boundingBox())!.x - widthOrigin).toBeCloseTo(40, 0);
  }
  const gap = async (before: number, after: number) => {
    const previous = (await row(before).boundingBox())!;
    return (await row(after).boundingBox())!.y - previous.y - previous.height;
  };
  expect(await gap(0, 1)).toBeCloseTo(10, 0);
  expect(await gap(1, 2)).toBeCloseTo(24, 0);
  expect(await gap(2, 3)).toBeCloseTo(10, 0);
  expect(await gap(5, 6)).toBeCloseTo(24, 0);

  await expect(bubble(0)).toHaveCSS("border-bottom-right-radius", "10px");
  await expect(bubble(1)).toHaveCSS("border-bottom-right-radius", "18px");
  await expect(row(2).getByTestId("message-bot-bubble")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  const markdown = row(4).locator(".rk-chat-markdown");
  await expect(markdown.locator("p")).toHaveText(transcriptText);
  await expect(markdown.locator("p > code").first()).not.toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(markdown.locator("pre > code")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(markdown.locator("pre")).toHaveCSS("border-top-width", "0px");
  const composer = page.getByTestId("composer-bar");
  await expect(composer).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(composer).toHaveCSS("border-top-color", "rgb(230, 232, 236)");
  await captureLayout("chat-layout-single-chat-layout");

  await page.setViewportSize({ width: 1170, height: 1050 });
  await expect(page.getByTestId("side-panel")).toHaveAttribute("data-panel", "closed");
  const transcript = page.getByTestId("transcript");
  const rail = row(3).getByTestId("message-hover-rail");
  await fileCard.getByRole("link", { name: /^ledger-lite\.zip/ }).hover();
  await expect(rail).toHaveCSS("position", "absolute");
  await expect(rail).toHaveCSS("opacity", "1");
  await expect(rail.getByRole("button", { name: "More" })).toBeInViewport({ ratio: 1 });
  expect(await transcript.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

  await page.setViewportSize({ width: 320, height: 740 });
  const botSettings = page.getByTestId("bot-settings-trigger");
  await expect(botSettings.getByText("Coding-1", { exact: true })).toBeVisible();
  for (const control of [
    page.getByRole("button", { name: "Open navigation" }),
    botSettings,
    page.getByRole("button", { name: "Bot messages", exact: true }),
    page.getByRole("button", { name: /^On hand/ }),
    page.getByRole("button", { name: "Pages", exact: true }),
    page.getByTitle("Agent computer", { exact: true }),
  ]) {
    await expect(control).toBeInViewport({ ratio: 1 });
    await control.click({ trial: true });
  }
  await captureLayout("chat-layout-narrow-header");
  await page.setViewportSize({ width: 1300, height: 1050 });

  const blue = await background(bubble(0));
  await page.getByTestId("bot-settings-trigger").click();
  await page.getByTestId("avatar-studio-trigger").click();
  await page.getByRole("button", { name: "Color #F5A15D", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bot-settings").getByRole("status")).toHaveText("Saved");
  await expect.poll(() => background(bubble(0))).not.toBe(blue);
  await captureLayout("chat-layout-single-chat-avatar-accent");
  const orange = await background(bubble(0));

  await rpc(page, "bots/update", { botId, color: "#FFF::shape_0" });
  await page.reload();
  await expect(row(6)).toBeVisible();
  await expect(bubble(0)).toHaveCSS("background-color", "rgb(238, 240, 243)");
  expect(await background(bubble(0))).not.toBe(orange);
  await captureLayout("chat-layout-single-chat-white-accent");

  await page.goto(`/app/g/${group.id}`);
  await expect(page.getByTestId("message-user-bubble")).toHaveCount(2);
  const groupBubble = page.getByTestId("message-user-bubble").first();
  await expect(groupBubble).toHaveClass(/bg-chat-user/);
  await expect(groupBubble).toHaveCSS("border-bottom-right-radius", "18px");
  await expect(column).not.toHaveAttribute("data-single-bot-thread");
  expect(await background(groupBubble)).not.toBe(blue);
  await captureLayout("chat-layout-group-chat");

  await page.emulateMedia({ colorScheme: "dark" });
  await rpc(page, "bots/update", { botId, color: "#62A8EC::shape_0" });
  await page.goto(`/app/${botId}`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(bubble(0)).toHaveCSS("background-color", "rgb(70, 145, 215)");
  await expect(bubble(0)).toHaveCSS("color", "rgb(255, 255, 255)");
  const settings = page.getByTestId("bot-settings");
  if (!(await settings.isVisible())) await page.getByTestId("bot-settings-trigger").click();
  const description = settings.getByRole("textbox", { name: "Description", exact: true });
  await expect(description).toHaveCSS("background-color", "rgb(20, 21, 24)");
  await expect(description).toHaveCSS("color", "rgb(236, 236, 238)");
  await description.focus();
  await expect(description).toHaveCSS("border-top-color", "rgb(98, 168, 236)");
  const notifications = settings.getByRole("switch", { name: "Notifications", exact: true });
  await expect(notifications).toBeChecked();
  await expect(notifications.locator("[data-slot=switch-thumb]")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  const readAloud = settings.getByRole("switch", { name: "Read replies aloud", exact: true });
  await expect(readAloud).not.toBeChecked();
  await expect(readAloud).toHaveCSS("background-color", "rgb(38, 40, 46)");
  await captureLayout("chat-layout-single-chat-dark-colors");
  await settings.getByRole("button", { name: "Close panel" }).click();

  const imageAvatar =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const avatarColors = [
    { name: "orange", hex: "#F5A15D", fill: "rgb(200, 116, 38)", darkName: "rgb(234, 147, 74)" },
    { name: "blue", hex: "#62A8EC", fill: "rgb(70, 145, 215)", darkName: "rgb(102, 176, 248)" },
    { name: "purple", hex: "#A78BE4", fill: "rgb(150, 120, 212)", darkName: "rgb(181, 151, 246)" },
    { name: "teal", hex: "#56C4B7", fill: "rgb(28, 161, 148)", darkName: "rgb(74, 193, 179)" },
    { name: "pink", hex: "#E88EB1", fill: "rgb(197, 107, 143)", darkName: "rgb(231, 137, 174)" },
    { name: "gray", hex: "#9BA5AE", fill: "rgb(131, 142, 151)", darkName: "rgb(162, 172, 182)" },
    { name: "red", hex: "#EF6E65", fill: "rgb(224, 90, 83)", darkName: "rgb(255, 122, 112)" },
    { name: "yellow", hex: "#E4C05D", fill: "rgb(172, 135, 0)", darkName: "rgb(203, 166, 57)" },
  ];
  const speaker = row(2).getByTestId("message-speaker");
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const avatar of avatarColors) {
      await rpc(page, "bots/update", { botId, color: `${avatar.hex}::shape_0` });
      await page.goto(`/app/${botId}`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(bubble(0)).toHaveCSS("background-color", avatar.fill);
      await expect(bubble(0)).toHaveCSS("color", "rgb(255, 255, 255)");
      await expect(speaker.locator("svg > path")).toHaveCSS("fill", avatar.fill);
      await expect(speaker.getByText("Coding-1")).toHaveCSS(
        "color",
        theme === "dark" ? avatar.darkName : avatar.fill,
      );
      await captureLayout(`avatar-colors-${theme}-${avatar.name}`);
    }
    for (const color of ["#FFFFFF::shape_0", imageAvatar]) {
      await rpc(page, "bots/update", { botId, color });
      await page.goto(`/app/${botId}`);
      await expect(bubble(0)).toHaveCSS(
        "background-color",
        theme === "light" ? "rgb(238, 240, 243)" : "rgb(34, 36, 43)",
      );
    }
  }

  await page.goto(`/app/g/${group.id}`);
  await expect(groupBubble).toHaveCSS("background-color", "rgb(34, 36, 43)");
  await expect(groupBubble).toHaveCSS("color", "rgb(236, 236, 238)");
});
