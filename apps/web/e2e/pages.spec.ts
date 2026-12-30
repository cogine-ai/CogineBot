import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Me, MessageBlock, PageShareState, ThreadSnapshot } from "@rakazo/contracts";
import { SHARED_PAGE_PATH_PREFIX } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "./helpers";

function dashboard(churn: string) {
  return `const data = { signups: [42, 51, 47, 63, 58, 71, 66], labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] };
function Dashboard() {
  const [period, setPeriod] = useState("7d");
  const [targets, setTargets] = useState(false);
  const points = useMemo(() => data.signups.map((value, i) => ({ label: data.labels[i], value })), []);
  return (
    <Page width="wide" title="Test dashboard" summary="A sample dashboard with made-up example data, to show what a Page looks like and how its controls work.">
      <Section heading="Headline figures">
        <Segmented options={[{ value: "7d", label: "Last 7 days" }, { value: "30d", label: "Last 30 days" }]} value={period} onChange={setPeriod} />
        <Text>All numbers here are example data, not real metrics. Method: https://example.com/metrics</Text>
        <ReplyButton label="Ask about churn" reply="Why did churn change this week?" />
        <CopyButton label="Copy MRR" text="MRR $12,400" />
        <Toggle label={targets ? "Targets shown" : "Show targets"} value={targets} onChange={setTargets} />
        <Metrics metrics={[{ value: "$12,400", label: "MRR" }, { value: "398", label: "New users" }, { value: "${churn}", label: "Churn", tone: "warning" }, { value: "4.8%", label: "Trial to paid" }]} />
      </Section>
      <Grid columns={2}>
        <Section heading="Signups over time"><LineChart points={points} ceiling={86} floor={0} labels={["Signups"]} /></Section>
        <Section heading="Signups by source"><Bars bars={[{ label: "Organic search", value: 46, display: "46%" }, { label: "Direct", value: 24, display: "24%" }]} emphasis={0} /></Section>
      </Grid>
    </Page>
  );
}
export default Dashboard;`;
}

/** The page document, two sandboxed frames down. */
function pageFrame(page: Page, title: string) {
  return page
    .locator(`iframe[title="${title}"]`)
    .last()
    .contentFrame()
    .locator("iframe#preview")
    .contentFrame();
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(text);
  await composer.press("Enter");
}

/** Seed a saved result in the isolated test database before using the real API and viewer. */
async function seedPage(
  page: Page,
  target: { botId: string } | { groupId: string; authorBotId: string },
  input: { title: string; source: string; reply: string; pageId?: string; extra?: MessageBlock[] },
) {
  const actor = await rpc<Me>(page, "me", {});
  const thread = await rpc<ThreadSnapshot>(page, "threads/get", target);
  expect(process.env.SANDBOX_PROVIDER).toBe("fake");
  expect(process.env.AGENT_RUNTIME).toBe("scripted");
  expect(process.env.VERIFY_DATABASE).toBe("1");
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  expect(isolatedDatabase).toBeTruthy();
  const connection = new URL(process.env.DATABASE_URL!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);
  expect(connection.search).toBe("");
  const [
    { createDb, createThreadMessageInTransaction, appendEventInTransaction },
    { checkPageSource },
  ] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/page-kit/src/validate"),
  ]);
  const compiled = checkPageSource(input.source);
  if (!compiled.ok) throw new Error(compiled.errors.join("\n"));
  const db = createDb(connection.toString(), {
    poolMax: 1,
    applicationName: "pages-browser-fixture",
  });
  try {
    const botId = "botId" in target ? target.botId : target.authorBotId;
    const groupId = "groupId" in target ? target.groupId : null;
    const scope = { userId: actor.userId, spaceId: actor.spaceId, botId, groupId };
    const [identity] = await db.prisma.$queryRaw<Array<{ name: string }>>`
      SELECT current_database() AS name
    `;
    expect(identity?.name).toBe(isolatedDatabase);
    const pageId = await db.prisma.$transaction(async (tx) => {
      const existing = input.pageId
        ? await tx.page.findFirstOrThrow({ where: { id: input.pageId, ...scope } })
        : null;
      const version = existing ? existing.currentVersion + 1 : 1;
      const revision = { version, title: input.title, source: input.source, code: compiled.code };
      const saved = existing
        ? await tx.page.update({
            where: { id: existing.id, ...scope },
            data: { currentVersion: version, title: input.title, versions: { create: revision } },
          })
        : await tx.page.create({
            data: { ...scope, title: input.title, versions: { create: revision } },
          });
      const messages: MessageBlock[][] = [
        [{ kind: "page", pageId: saved.id, version, title: input.title }],
        [{ kind: "text", text: input.reply.replace("{pageId}", saved.id) }, ...(input.extra ?? [])],
      ];
      for (const blocks of messages) {
        const message = await createThreadMessageInTransaction(tx, {
          threadId: thread.threadId,
          botId,
          role: "bot",
          blocks,
        });
        await appendEventInTransaction(tx, {
          spaceId: actor.spaceId,
          threadId: thread.threadId,
          botId,
          type: "thread.message.created",
          payload: { messageId: message.id, messageSeq: message.seq, role: "bot", blocks },
        });
      }
      return saved.id;
    });
    await page.reload();
    return pageId;
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

test("the owner previews and restores a previous Page without replacing its history", async ({
  page,
}, testInfo) => {
  await signup(page, `history-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Weekly report";
  const pageId = await seedPage(
    page,
    { botId },
    { title, source: dashboard("2.1%"), reply: "First edition." },
  );
  await seedPage(
    page,
    { botId },
    { pageId, title, source: dashboard("3.4%"), reply: "Updated report." },
  );
  await page
    .getByTestId("page-card")
    .last()
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const reader = page.getByTestId("page-view");
  await expect(pageFrame(page, title).getByText("3.4%", { exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Version history" }).click();
  const first = page.getByRole("button", { name: /v1.*Weekly report/i });
  await expect(first).toBeVisible();
  await captureScreenshot(page, testInfo, "page-version-history");
  await first.click();
  await expect(pageFrame(page, `v1 · ${title}`).getByText("2.1%", { exact: true })).toBeVisible();
  await expect(reader.getByRole("combobox")).toHaveCount(0);
  await expect(reader.getByRole("button", { name: "Share" })).toHaveCount(0);
  await reader.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore", exact: true }).click();
  await expect(pageFrame(page, title).getByText("2.1%", { exact: true })).toBeVisible();
  await expect(reader.getByRole("button", { name: "Share" })).toBeVisible();
  await expect(rpc(page, "pages/get", { pageId })).resolves.toMatchObject({ version: 3 });
  await expect(rpc(page, "pages/versions", { pageId })).resolves.toMatchObject({
    items: [{ version: 2 }, { version: 1 }],
  });
  await captureScreenshot(page, testInfo, "page-restored");
});

test("a private Page asks once before running the saved routine in its chat", async ({
  page,
}, testInfo) => {
  await signup(page, `page-routine-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Inventory overview";
  const name = "Weekly stock report";
  const longName = `Inventory_${"SKU".repeat(16)}`;
  const prompt = "List any products that need restocking in this chat.";
  const routine = await rpc<{ id: string }>(page, "routines/create", {
    botId,
    name: longName,
    prompt,
    active: true,
    crons: ["0 9 * * 1"],
  });
  const source = `export default function Inventory() {
    return <Page title="${title}">
      <Metrics metrics={[{ label: "In stock", value: "142" }, { label: "Low stock", value: "8" }]} />
      <RunRoutineButton label="Refresh report" routineId="${routine.id}" variant="primary" />
    </Page>;
  }`;
  const pageId = await seedPage(
    page,
    { botId },
    { title, source, reply: "Here is the inventory." },
  );
  const button = () => pageFrame(page, title).getByRole("button", { name: "Refresh report" });
  const starts: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/routines/runFromPage"))
      starts.push(request.postDataJSON().json);
  });
  await expect(button()).toBeDisabled();
  await page
    .getByTestId("page-card")
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const dialog = page.getByRole("alertdialog");
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 812 });
  await button().click();
  await expect(dialog.getByRole("heading", { name: longName })).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(starts).toHaveLength(0);
  if (viewport) await page.setViewportSize(viewport);
  await rpc(page, "routines/update", { routineId: routine.id, name });
  await button().click();
  await expect(dialog.getByRole("heading", { name })).toBeVisible();
  await expect(dialog).toContainText(prompt);
  await captureScreenshot(page, testInfo, "page-routine-confirm");
  await dialog.getByRole("button", { name: "Run once" }).click();
  await expect(dialog).toContainText("Routine queued");
  expect(starts).toEqual([
    { pageId, version: 1, routineId: routine.id, revision: expect.any(String) },
  ]);
  await captureScreenshot(page, testInfo, "page-routine-queued");
  await dialog.getByRole("button", { name: "View chat" }).click();
  await expect(page.getByTestId("page-view")).toHaveCount(0);
  await expect(page.getByTestId("message-bot-bubble").last()).toContainText(prompt);
  expect(activeBotId(page)).toBe(botId);
});

test("a reply with a chart becomes a private Page only after confirmation", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await signup(page, `reply-page-${Date.now()}@example.test`, "password12", "Page reader");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Weekly sales";
  const list = () =>
    rpc<{ items: { id: string; title: string; sharedByLink?: boolean }[] }>(page, "pages/list", {
      botId,
    });
  await seedPage(
    page,
    { botId },
    {
      title: "Previous report",
      source: 'export default function App() { return <Page title="Previous report" />; }',
      reply:
        '# Weekly sales\n\nMonday was our busiest day.\n\n> ```js\n> const label = "*sales*";\n> ```',
      extra: [
        {
          kind: "chart",
          name: "Sales",
          spec: {
            // Leave room between the points and the frame for a real pointer hit.
            y: { domain: [0, 30] },
            marks: [
              { type: "frame" },
              { type: "dot", options: { x: "day", y: "sales", fill: "currentColor", r: 5 } },
            ],
          },
          data: [
            { day: "Mon", sales: 24 },
            { day: "Tue", sales: 16 },
          ],
        },
      ],
    },
  );
  const row = page.locator("[data-message-id]").filter({ hasText: "Monday was our busiest day." });
  const offer = async () => {
    await row.hover();
    await row.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Share as page" }).click();
    await expect(page.getByText(/including hidden columns/)).toBeVisible();
  };
  await offer();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await list()).items).toHaveLength(1);
  await offer();
  await captureScreenshot(page, testInfo, "reply-page-confirmation");
  const create = page.getByRole("button", { name: "Create page", exact: true });
  // Lose the response after the server commits, then retry from the same dialog.
  await page.route(
    "**/rpc/pages/fromReply",
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("internetdisconnected");
    },
    { times: 1 },
  );
  await create.click();
  await expect(page.getByText("Could not create page", { exact: true })).toBeVisible();
  expect((await list()).items).toHaveLength(2);
  await create.click();
  await expect(page.getByText("Share “Weekly sales”", { exact: true })).toBeVisible();
  const frame = pageFrame(page, title);
  await expect(frame.getByText("Monday was our busiest day.")).toBeVisible();
  await expect(frame.locator(".rk-plot svg").first()).toBeVisible();
  await expect(frame.locator("pre code")).toHaveText('const label = "*sales*";');
  await captureScreenshot(page, testInfo, "reply-page-sharing");
  await page.keyboard.press("Escape");
  await frame.locator('.rk-plot [aria-label="dot"] circle').first().hover();
  await expect(frame.locator('.rk-plot [aria-label="tip"]')).toContainText("24");
  await captureScreenshot(page, testInfo, "reply-page-chart");
  const pages = (await list()).items;
  expect(pages).toHaveLength(2);
  const copied = pages.find((item) => item.title === title);
  expect(copied).toBeDefined();
  expect(copied?.sharedByLink).toBeFalsy();
});

test("a structured Markdown reply renders sections, tables, lists and callouts cleanly as a Page", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await signup(page, `reply-md-${Date.now()}@example.test`, "password12", "Page reader");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "季度业务复盘";
  const reply = [
    `# ${title}`,
    "",
    "本季度**核心指标**全面达成，详见 [数据说明](https://example.com/metrics)。",
    "",
    "## 核心指标",
    "",
    "### 渠道对比",
    "",
    "| 渠道 | 占比 | 同比 | 说明 |",
    "| :--- | :---: | ---: | :--- |",
    "| 搜索 | 48.5% | +14.2% | **主力增长**，支持 `a \\| b` 管道转义 |",
    "| 社媒 | 31.0% | +6.8% | 稳定投放 |",
    "",
    "### 下一步计划",
    "",
    "- 扩充高转化关键词",
    "- 优化落地页加载速度",
    "",
    "1. 完成归因校准",
    "2. 同步周度看板",
    "",
    "> [!NOTE] 口径说明",
    "> 统计周期截至本周末，不含测试账号流量。",
    "",
    "---",
    "",
    "```sql",
    "SELECT channel, share FROM metrics;",
    "```",
  ].join("\n");
  await seedPage(
    page,
    { botId },
    {
      title: "Seed page",
      source: 'export default function App() { return <Page title="Seed page" />; }',
      reply,
    },
  );
  const row = page.locator("[data-message-id]").filter({ hasText: "主力增长" });
  await row.hover();
  await row.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Share as page" }).click();
  await page.getByRole("button", { name: "Create page", exact: true }).click();
  await expect(page.getByText(`Share “${title}”`, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  const frame = pageFrame(page, title);
  await expect(frame.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(frame.getByRole("heading", { level: 2, name: "核心指标" })).toBeVisible();
  await expect(frame.getByRole("heading", { level: 3, name: "渠道对比" })).toBeVisible();
  await expect(frame.getByRole("heading", { level: 3, name: "下一步计划" })).toBeVisible();

  const table = frame.locator("table.rk-table");
  await expect(table).toBeVisible();
  await expect(table.locator("th")).toHaveText(["渠道", "占比", "同比", "说明"]);
  await expect(table).toContainText("48.5%");
  await expect(table).toContainText("a | b");
  await expect(table.locator("strong")).toHaveText("主力增长");

  await expect(frame.locator("ul.rk-list")).toContainText("扩充高转化关键词");
  await expect(frame.locator("ol.rk-list")).toContainText("完成归因校准");
  await expect(frame.locator('[role="note"]')).toContainText("统计周期截至本周末");
  await expect(frame.locator("hr.rk-divider")).toBeVisible();
  await expect(frame.locator("pre code")).toHaveText("SELECT channel, share FROM metrics;");

  const bodyText = await frame.locator("main.rk-page").innerText();
  expect(bodyText).not.toContain("###");
  expect(bodyText).not.toContain("## ");
  expect(bodyText).not.toContain("|---");
  expect(bodyText).not.toContain("|:---");
  expect(bodyText).not.toContain("**核心指标**");

  await captureScreenshot(page, testInfo, "reply-page-structured-markdown");
});

test("a private Page annotation survives reload, resolution and reopening", async ({
  page,
}, testInfo) => {
  await signup(page, `review-${Date.now()}@example.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Weekly report";
  const passage = "Organic search brought in 240 readers.";
  const source = `export default function Report() {
    return <Page title="${title}"><Section heading="Traffic"><Text>${passage}</Text></Section></Page>;
  }`;
  await seedPage(page, { botId }, { title, source, reply: "Here is the report." });
  await page
    .getByTestId("page-card")
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const frame = pageFrame(page, title);
  const action = (name: string) => page.getByRole("button", { name, exact: true });
  const note = "Verify the dates before publishing.";
  const sends: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/threads/send")) sends.push(request.url());
  });
  await frame
    .getByText(passage, { exact: true })
    .click({ clickCount: 3, position: { x: 10, y: 9 } });
  await frame.getByRole("button", { name: "Annotate" }).click();
  await page.getByRole("textbox", { name: "Add a comment" }).fill(note);
  await action("Save annotation").click();
  // The draft can still show the same text while the saved list is loading.
  const saved = page.getByRole("article").filter({ hasText: note });
  const resolve = saved.getByRole("button", { name: "Resolve", exact: true });
  const reopen = saved.getByRole("button", { name: "Reopen", exact: true });
  await expect(saved.getByText(note, { exact: true })).toBeVisible();
  await expect(resolve).toBeVisible();
  await expect(resolve).toBeEnabled();
  await expect(action("Remove annotation")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "page-saved-annotation");
  await resolve.click();
  await expect(reopen).toBeVisible();
  await page.reload();
  await action("Saved annotations").click();
  await expect(saved.getByText(note, { exact: true })).toBeVisible();
  await reopen.click();
  await expect(resolve).toBeVisible();
  expect(sends).toEqual([]);
});

test("a Page reader annotates two passages and sends a single reviewed draft", async ({
  page,
}, testInfo) => {
  await signup(page, `annotations-${Date.now()}@example.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Channel report";
  const source = `export default function Report() {
    return <Page title="${title}">
      <Section heading="Traffic"><Text>Search brought in 240 readers.</Text></Section>
      <Section heading="Next steps"><Text>Review the new reader guide.</Text></Section>
    </Page>;
  }`;
  await seedPage(page, { botId }, { title, source, reply: "Here is the report." });
  await page
    .getByTestId("page-card")
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const users = page.getByTestId("message-user-bubble");
  const frame = pageFrame(page, title);
  const before = await users.count();
  await composer.fill("Keep the layout.");
  for (const [passage, comment] of [
    ["Search brought in 240 readers.", "Compare with May."],
    ["Review the new reader guide.", "Add the deadline."],
  ] as const) {
    // Select with the pointer so focus moves from the composer into both sandbox frames.
    await frame
      .getByText(passage, { exact: true })
      .click({ clickCount: 3, position: { x: 10, y: 9 } });
    await frame.getByRole("button", { name: "Annotate" }).click();
    const note = page.getByRole("textbox", { name: "Add a comment" });
    await expect(note).toBeFocused();
    await note.fill(comment);
    await note.press("Enter");
  }
  await expect(composer).toHaveValue("Keep the layout.");
  await expect(page.getByRole("button", { name: "Remove annotation" })).toHaveCount(2);
  await expect(users).toHaveCount(before);
  await captureScreenshot(page, testInfo, "page-passages");
  const sent = page.waitForResponse(
    (response) =>
      response.url().endsWith("/rpc/threads/send") && response.request().method() === "POST",
  );
  await composer.press("Enter");
  expect((await sent).ok()).toBe(true);
  await expect(page.getByRole("button", { name: "Remove annotation" })).toHaveCount(0);
  await expect(users).toHaveCount(before + 1);
  await expect(users.last()).toContainText("Compare with May.");
  await expect(users.last()).toContainText("Add the deadline.");
  await expect(users.last()).toContainText("Search brought in 240 readers.");
  await expect(users.last()).toContainText("Review the new reader guide.");
});

test("the chat tool creates and updates a private Page", async ({ page }, testInfo) => {
  await signup(page, `page-tool-${Date.now()}@example.test`, "password12", "Page Tool");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Weekly inventory";
  const source =
    'export default function Inventory() { return <Page title="Weekly inventory"><Text>Stock: 14</Text></Page>; }';
  await send(page, `call save_page with ${JSON.stringify({ title, source })}`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(card.getByRole("button", { name: `Open ${title}` })).toBeVisible();
  const result = await rpc<{
    items: Array<{ id: string; currentVersion: number; visibility: string }>;
  }>(page, "pages/list", { botId });
  expect(result.items).toHaveLength(1);
  const saved = result.items[0]!;
  expect(saved).toMatchObject({ currentVersion: 1, visibility: "private" });

  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  // Read-only listing discovers existing pages without creating a duplicate card.
  await send(page, `call save_page with ${JSON.stringify({ list: true })}\nthen say Listed pages.`);
  await expect(
    page.getByTestId("conversation-column").getByText("Listed pages.", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await send(
    page,
    `call save_page with ${JSON.stringify({
      pageId: saved.id,
      edits: [{ find: "Stock: 14", replace: "Stock: 19" }],
    })}`,
  );
  await expect(card).toHaveCount(2, { timeout: 30_000 });
  await card
    .first()
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const reader = page.getByTestId("page-view");
  await expect(reader).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]page=${saved.id}`));
  await expect(pageFrame(page, title).getByText("Stock: 19")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-chat-tool");
  const updated = await rpc<typeof result>(page, "pages/list", { botId });
  expect(updated.items).toEqual([expect.objectContaining({ id: saved.id, currentVersion: 2 })]);
});

test("a routine refreshes only its data in the open Page without reloading", async ({
  page,
}, testInfo) => {
  await signup(page, `page-data-${Date.now()}@example.test`, "password12", "Report owner");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Order report";
  const routine = await rpc<{ id: string }>(page, "routines/create", {
    botId,
    name: "Refresh orders",
    prompt: "Refresh paid orders",
    active: true,
    crons: ["0 9 * * 1"],
  });
  const source = `/* page-sources
{"orders":{"snapshot":1120},"stock":{"snapshot":386}}
*/
export default function Report(){
  const orders=useSource("orders").value;
  const stock=useSource("stock").value;
  return <Page title="${title}">
    <Section heading="This week" actions={<RunRoutineButton label="Refresh orders" routineId="${routine.id}" variant="primary" />}>
      <Metrics metrics={[{label:"Paid orders",value:orders+" orders"},{label:"Inventory",value:stock+" items"}]} />
    </Section>
  </Page>;
}`;
  const pageId = await seedPage(page, { botId }, { title, source, reply: "Here is the report." });
  await rpc(page, "routines/update", {
    routineId: routine.id,
    prompt: `call save_page with ${JSON.stringify({ pageId, data: { orders: 1248 } })}\nthen say NO_RESPONSE`,
  });
  await page
    .getByTestId("page-card")
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const report = pageFrame(page, title);
  await expect(report.getByText("1120 orders", { exact: true })).toBeVisible();
  await expect(report.getByText("386 items", { exact: true })).toBeVisible();
  await report.getByRole("button", { name: "Refresh orders" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Run once" }).click();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(report.getByText("1248 orders", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(report.getByText("386 items", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]page=${pageId}`));
  await captureScreenshot(page, testInfo, "page-data-refresh");
});

test("a Page owner shares and revokes a read-only link", async ({ browser, page }, testInfo) => {
  await signup(page, `page-share-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const title = "Weekly stock plan";
  const source = `export default function Stock() {
    return <Page title="${title}"><Text>Stock on hand: 14</Text><ReplyButton label="Ask about stock" reply="How much stock is available?" /><RunRoutineButton label="Check stock" routineId="stock-check" /></Page>;
  }`;
  const pageId = await seedPage(
    page,
    { botId: activeBotId(page) },
    { title, source, reply: title },
  );
  const card = page.getByTestId("page-card");
  await page.getByRole("button", { name: "Pages", exact: true }).click();
  await page
    .getByTestId("bot-pages")
    .getByRole("button", { name: `Actions for ${title}` })
    .click();
  await page.getByRole("menuitem", { name: "Share", exact: true }).click();
  const view = page.getByTestId("page-view");
  const share = page.getByTestId("page-share");
  const shareButton = view.getByRole("button", { name: /^Share/ });
  await expect(pageFrame(page, title).getByText("Stock on hand: 14")).toBeVisible();
  const privateChoice = share.getByRole("radio", { name: /^Only you/ });
  const linkChoice = share.getByRole("radio", { name: /^Anyone with the link/ });
  const confirmation = page.getByRole("alertdialog", { name: "Share this page?" });
  await expect(privateChoice).toBeChecked();
  await expect(share.getByRole("button", { name: "Copy link" })).toHaveCount(0);
  await linkChoice.click();
  await expect(confirmation).toContainText(title);
  await expect(confirmation).toContainText("view version 1 and future approved updates");
  await captureScreenshot(page, testInfo, "page-share-confirm-version");
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(privateChoice).toBeChecked();
  await expect(share.getByRole("button", { name: "Copy link" })).toHaveCount(0);
  await linkChoice.click();
  await confirmation.getByRole("button", { name: "Share", exact: true }).click();
  await expect(linkChoice).toBeChecked();
  await expect(card).toContainText("Page · Shared");
  await captureScreenshot(page, testInfo, "page-share-controls");

  const link = await rpc<PageShareState>(page, "pages/getShare", { pageId });
  expect(link.visibility).toBe("link");
  expect(link.shareUrl).toBeTruthy();
  const shareUrl = link.shareUrl!;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await share.getByRole("button", { name: "Copy link" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(shareUrl);

  const isPublicRead = (url: string) => new URL(url).pathname.startsWith(SHARED_PAGE_PATH_PREFIX);
  const signedInRead = page
    .context()
    .waitForEvent("request", (request) => isPublicRead(request.url()));
  const signedInDocument = page
    .context()
    .waitForEvent(
      "request",
      (request) => request.url() === shareUrl && request.isNavigationRequest(),
    );
  const popupReady = page.waitForEvent("popup");
  await share.getByRole("button", { name: "Open link" }).click();
  const popup = await popupReady;
  await expect(popup).toHaveURL(shareUrl);
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  expect(await (await signedInDocument).allHeaders()).not.toHaveProperty("referer");
  const signedHeaders = await (await signedInRead).allHeaders();
  expect(signedHeaders).not.toHaveProperty("cookie");
  expect(signedHeaders).not.toHaveProperty("authorization");
  // Chromium can report an empty synthetic header for a fetch with referrerPolicy: no-referrer.
  expect(signedHeaders.referer ?? "").toBe("");
  await popup.close();

  const visitor = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const outside = await visitor.newPage();
    const privateRequests: string[] = [];
    await outside.route(/\/api\/auth\/|\/rpc\//, (route) => {
      privateRequests.push(new URL(route.request().url()).pathname);
      return route.abort();
    });
    await outside.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.reject(new Error("Clipboard unavailable")) },
      });
      document.execCommand = () => false;
      window.print = () => document.documentElement.setAttribute("data-printed", "true");
    });
    const publicRead = outside.waitForResponse((response) => isPublicRead(response.url()));
    const documentResponse = await outside.goto(shareUrl);
    const data = await publicRead;
    for (const response of [documentResponse!, data]) {
      expect(response.headers()).toMatchObject({
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-robots-tag": "noindex, nofollow",
      });
    }
    expect(Object.keys(await data.json()).sort()).toEqual([
      "code",
      "title",
      "updatedAt",
      "version",
    ]);
    await expect(pageFrame(outside, title).getByText("Stock on hand: 14")).toBeVisible();
    await expect(
      pageFrame(outside, title).getByRole("button", { name: "Check stock" }),
    ).toBeDisabled();
    await expect(
      pageFrame(outside, title).getByRole("button", { name: "Ask about stock" }),
    ).toBeDisabled();
    await expect(outside.getByRole("combobox", { name: /^Message/ })).toHaveCount(0);
    expect(privateRequests).toEqual([]);
    await captureScreenshot(outside, testInfo, "shared-page-public-mobile");
    await outside.setViewportSize({ width: 1280, height: 800 });
    await captureScreenshot(outside, testInfo, "shared-page-public");
    await outside.getByRole("button", { name: "Download PDF" }).click();
    await expect(outside.locator("html")).toHaveAttribute("data-printed", "true");
    await outside.getByRole("button", { name: "Copy link" }).click();
    await expect(outside.getByRole("textbox", { name: "Page link" })).toHaveValue(shareUrl);

    if (!(await share.isVisible())) await shareButton.click();
    await privateChoice.click();
    await expect(share.getByRole("button", { name: "Open link" })).toHaveCount(0);
    await outside.reload();
    await expect(outside.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
    await expect(outside.locator("iframe")).toHaveCount(0);
    await captureScreenshot(outside, testInfo, "shared-page-revoked");

    await linkChoice.click();
    await confirmation.getByRole("button", { name: "Share", exact: true }).click();
    await expect(share.getByRole("button", { name: "Open link" })).toBeEnabled();
    const newLink = await rpc<PageShareState>(page, "pages/getShare", { pageId });
    expect(newLink.shareUrl).toBeTruthy();
    expect(newLink.shareUrl).not.toBe(shareUrl);
    await outside.reload();
    await expect(outside.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
    await outside.goto(newLink.shareUrl!);
    await expect(pageFrame(outside, title).getByText("Stock on hand: 14")).toBeVisible();
    expect(privateRequests).toEqual([]);

    // Another owner window revoked and reissued the link while this menu was open.
    await rpc(page, "pages/setShare", { pageId, visibility: "private" });
    const replacement = await rpc<PageShareState>(page, "pages/setShare", {
      pageId,
      visibility: "link",
      expectedVersion: 1,
      expectedTitle: title,
    });
    const copyButton = share.getByRole("button", { name: /^(Copy link|Copied)$/ });
    await copyButton.click();
    await expect(share.getByRole("alert")).toContainText("The page link changed");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shareUrl);
    await copyButton.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(replacement.shareUrl);
  } finally {
    await visitor.close();
  }
});

test("the Pages button reflects the library's open state", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-toggle-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);

  const toggle = page.getByRole("button", { name: "Pages", exact: true });
  const panel = page.getByTestId("side-panel");
  const library = panel.getByText(/Pages this bot builds for you appear here/);

  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
  const closedBackground = await toggle.evaluate(
    (button) => getComputedStyle(button).backgroundColor,
  );
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(library).toBeVisible();
  await expect(toggle).not.toHaveCSS("background-color", closedBackground);

  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
  await expect(toggle).toHaveCSS("background-color", closedBackground);

  await toggle.click();
  await panel.getByRole("button", { name: "Show settings", exact: true }).click();
  await expect(panel).toHaveAttribute("data-panel", "settings");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(library).toBeVisible();
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
});

test("a private Page leaves room for macOS window controls in a narrow window", async ({
  page,
}, testInfo) => {
  // Playwright checks the renderer's geometry and actions. AppKit owns the native buttons.
  await page.addInitScript(() => {
    Object.defineProperty(window, "rakazoDesktop", { value: { platform: "darwin" } });
  });
  await page.setViewportSize({ width: 400, height: 720 });
  await signup(page, `page-mac-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const title = "Test dashboard (example data)";
  await seedPage(
    page,
    { botId: activeBotId(page) },
    {
      title,
      source: dashboard("2.1%"),
      reply: "I made a dashboard with example data.",
    },
  );

  const open = page.getByTestId("page-card").getByRole("button", { name: `Open ${title}` });
  await expect(open).toBeVisible();
  await captureScreenshot(page, testInfo, "page-macos-chat-card");
  await open.click();

  const view = page.getByTestId("page-view");
  const close = view.getByRole("button", { name: "Close page" });
  const annotations = view.getByRole("button", { name: "Saved annotations" });
  const rename = view.getByRole("button", { name: title });
  const download = view.getByRole("button", { name: "Download PDF" });
  const share = view.getByRole("button", { name: "Share", exact: true });
  await expect(download).toBeVisible();
  const pageUrl = page.url();
  await captureScreenshot(page, testInfo, "page-macos-narrow-view");

  const closeBox = (await close.boundingBox())!;
  const annotationsBox = (await annotations.boundingBox())!;
  const titleBox = (await rename.boundingBox())!;
  const downloadBox = (await download.boundingBox())!;
  expect(closeBox.x, "close target clears the native window controls").toBeGreaterThanOrEqual(88);
  expect(closeBox.x + closeBox.width).toBeLessThan(annotationsBox.x);
  expect(annotationsBox.x + annotationsBox.width).toBeLessThan(titleBox.x);
  expect(titleBox.x + titleBox.width).toBeLessThan(downloadBox.x);
  const textBox = (await rename.getByText(title, { exact: true }).boundingBox())!;
  expect(textBox.width, "leave room to read the Page title").toBeGreaterThan(48);
  await testInfo.attach("macOS renderer toolbar bounds", {
    contentType: "application/json",
    body: JSON.stringify({
      viewport: page.viewportSize(),
      closeBox,
      annotationsBox,
      titleBox,
      textBox,
      downloadBox,
    }),
  });
  await expect(close).toBeFocused();
  for (const next of [annotations, rename, download, share]) {
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
  }

  await page.setViewportSize({ width: 360, height: 720 });
  const stackedTitle = (await rename.boundingBox())!;
  const compactDownload = (await download.boundingBox())!;
  expect(stackedTitle.y).toBeGreaterThan(compactDownload.y + compactDownload.height);
  await captureScreenshot(page, testInfo, "page-macos-stacked-title");
  await close.click();
  await expect(view).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]page=/);
  await expect(open).toBeFocused();
  await captureScreenshot(page, testInfo, "page-macos-return-to-chat");

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(pageUrl);
  await expect(close).toBeFocused();
  await share.click();
  await expect(page.getByTestId("page-share")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-share")).toBeHidden();
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
});

test("a private page opens from its card, replies in chat and updates", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.uiAppearance", "dark"));
  await page
    .context()
    .route("https://example.com/metrics", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<p>Example metrics</p>" }),
    );
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);

  const title = "Test dashboard (example data)";
  await seedPage(
    page,
    { botId: activeBotId(page) },
    {
      title,
      source: dashboard("2.1%"),
      reply: `I made a ${title} with made-up example data.`,
    },
  );
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(card).toContainText(title);
  await expect(card).toContainText("Page");
  // The card sits under the reply that introduces it.
  await expect(page.getByTestId("message-bot-bubble").last()).toContainText(`I made a ${title}`);
  await expect(pageFrame(page, title).getByText("$12,400")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-chat-card");

  await card.getByRole("button", { name: `Open ${title}` }).click();
  const view = page.getByTestId("page-view");
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(/[?&]page=/);
  const pageId = new URL(page.url()).searchParams.get("page")!;
  await expect(
    pageFrame(page, title).getByRole("heading", { name: "Test dashboard", level: 1 }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-full-screen");
  // Tab through the toolbar in visual order before entering the page.
  await expect(view.getByRole("button", { name: "Close page" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Saved annotations" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: title })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Download PDF" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Share", exact: true })).toBeFocused();
  // Download PDF opens the print dialog, and on paper only the page shows: no controls, no
  // composer, no chat behind it, and the page at its full height drawn light on a dark app.
  await page.evaluate(() => {
    const counted = window as Window & { printed?: number };
    counted.printed = 0;
    window.print = () => {
      counted.printed = (counted.printed ?? 0) + 1;
    };
  });
  await view.getByRole("button", { name: "Download PDF" }).click();
  expect(await page.evaluate(() => (window as Window & { printed?: number }).printed)).toBe(1);
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  for (const name of ["Close page", "Saved annotations", title, "Download PDF", "Share"]) {
    await expect(view.getByRole("button", { name })).toBeHidden();
  }
  await expect(page.getByRole("combobox", { name: /^Message/ })).toBeHidden();
  await expect(card).toBeHidden();
  const printedHeading = pageFrame(page, title).getByRole("heading", {
    name: "Test dashboard",
    level: 1,
  });
  await expect(printedHeading).toBeVisible();
  await expect
    .poll(() => printedHeading.evaluate((heading) => getComputedStyle(heading).color))
    .toMatch(/^rgb\((\d|[1-9]\d), (\d|[1-9]\d), (\d|[1-9]\d)\)$/);
  const pageHeight = await pageFrame(page, title)
    .locator("body")
    .evaluate((body) => body.scrollHeight);
  await expect
    .poll(async () => (await page.locator(`iframe[title="${title}"]`).last().boundingBox())?.height)
    .toBeGreaterThanOrEqual(pageHeight);
  await captureScreenshot(page, testInfo, "page-print");
  await page.emulateMedia({ media: null });

  // A reply button on the page fills the chat's composer; the user still sends it.
  const userBubbles = page.getByTestId("message-user-bubble");
  const sentBefore = await userBubbles.count();
  await pageFrame(page, title).getByRole("button", { name: "Ask about churn" }).click();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toHaveValue("Why did churn change this week?");
  await expect(userBubbles).toHaveCount(sentBefore);
  await composer.fill("");

  // Copying works where the page's own frame has no clipboard (Safari, phone WebViews): the
  // app copies for it and the button says so.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await pageFrame(page, title)
    .locator("body")
    .evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined });
    });
  await pageFrame(page, title).getByRole("button", { name: "Copy MRR" }).click();
  await expect(pageFrame(page, title).getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("MRR $12,400");
  // The switch itself takes the click, not only its label.
  await pageFrame(page, title).getByRole("switch").click();
  await expect(pageFrame(page, title).getByRole("switch", { name: "Targets shown" })).toBeChecked();

  // Links in the page ask first, as links in chat do, then open in a new tab through the app.
  await pageFrame(page, title).getByRole("link", { name: "https://example.com/metrics" }).click();
  const leave = page.getByRole("alertdialog", { name: "Open external link?" });
  await expect(leave).toContainText("example.com/metrics");
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    leave.getByRole("button", { name: "Open", exact: true }).click(),
  ]);
  expect(popup.url()).toBe("https://example.com/metrics");
  await popup.close();

  await view.getByRole("button", { name: title }).click();
  await view.getByRole("textbox", { name: "Page title" }).fill("Signups dashboard");
  await view.getByRole("textbox", { name: "Page title" }).press("Enter");
  await expect(view.getByRole("button", { name: "Signups dashboard" })).toBeVisible();
  // A lost receipt keeps the Page-derived payload even if the reader closes before retry.
  const pageSends: Record<string, unknown>[] = [];
  const pageReceipts: unknown[] = [];
  await page.route("**/rpc/threads/send", async (route) => {
    pageSends.push(route.request().postDataJSON().json);
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    pageReceipts.push((await response.json()).json);
    if (pageSends.length === 1) await route.abort("internetdisconnected");
    else await route.fulfill({ response });
  });
  await composer.fill("make the churn tile red");
  await composer.press("Enter");
  await expect(page.getByTestId("composer-error")).toBeVisible();
  await view.getByRole("button", { name: "Close page" }).click();
  await expect(view).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]page=/);
  const retryResponse = page.waitForResponse(
    (response) => response.url().includes("/rpc/threads/send") && response.ok(),
  );
  await send(page, "make the churn tile red");
  await retryResponse;
  await expect(page.getByTestId("composer-error")).toBeHidden();
  expect(pageSends).toHaveLength(2);
  expect(pageSends[1]).toEqual(pageSends[0]);
  expect(pageReceipts[1]).toEqual(pageReceipts[0]);
  await page.unroute("**/rpc/threads/send");

  await expect(
    page.getByTestId("message-user-bubble").filter({ hasText: "make the churn tile red" }),
  ).toBeVisible();
  // It replies to the page's card, so the bot reads which page it is about by id.
  const history = await rpc<{
    messages: Array<{ id: string; replyToMessageId?: string; blocks: Array<{ kind: string }> }>;
  }>(page, "threads/messages", { botId: activeBotId(page) });
  const askedMessages = history.messages.filter((message) =>
    message.blocks.some(
      (block) =>
        block.kind === "text" && "text" in block && block.text === "make the churn tile red",
    ),
  );
  expect(askedMessages).toHaveLength(1);
  const asked = askedMessages[0];
  const target = history.messages.find((message) => message.id === asked?.replyToMessageId);
  expect(target?.blocks).toContainEqual({ kind: "page", pageId, version: 1, title });
  const foldedRow = page.locator("[data-message-id]").filter({ has: card.first() }).first();
  await expect(page.locator(`[data-message-id="${target!.id}"]`)).toHaveCount(0);
  await page
    .getByRole("button", { name: /Jump to replied message/ })
    .last()
    .click();
  await expect(foldedRow).toBeInViewport();
  await seedPage(
    page,
    { botId: activeBotId(page) },
    {
      pageId,
      title: "Signups dashboard",
      source: dashboard("1.9%"),
      reply: "Updated [Signups dashboard](page:{pageId}) with the new churn figure.",
    },
  );
  await expect(card).toHaveCount(2, { timeout: 30_000 });
  await expect(card.first()).toContainText("Updated below");
  await expect(card.last()).not.toContainText("Updated below");
  // Previews draw once their card scrolls near view.
  await card.last().scrollIntoViewIfNeeded();
  await expect(pageFrame(page, "Signups dashboard").getByText("1.9%")).toBeVisible();
  const updatedMarker = card.first().getByText("Updated below");
  await updatedMarker.scrollIntoViewIfNeeded();
  await expect(updatedMarker).toBeInViewport();
  await expect(
    card.first().frameLocator("iframe").frameLocator("iframe#preview").getByText("2.1%"),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-updated-below");

  await page.goto(`/app/${activeBotId(page)}?m=${target!.id}`);
  await expect(page).not.toHaveURL(/[?&]m=/);
  await expect(foldedRow).toBeInViewport();

  // The reply names the page as a chip that opens it.
  const chip = page.getByTestId("message-bot-bubble").last().getByRole("button", {
    name: "Signups dashboard",
  });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]page=${pageId}`));
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();

  // The older card opens the latest version.
  const oldOpener = card.first().getByRole("button", { name: "Open Signups dashboard" });
  await oldOpener.click();
  await expect(view).toBeVisible();
  await expect(pageFrame(page, "Signups dashboard").getByText("1.9%")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(oldOpener).toBeFocused();

  await page.getByRole("button", { name: "Pages", exact: true }).click();
  await page
    .getByTestId("bot-pages")
    .getByRole("button", { name: /^Signups dashboard/ })
    .click();
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  // The Library pins a page into its own group and deletes it after naming it.
  const library = page.getByTestId("bot-pages");
  const more = library.getByRole("button", { name: "Actions for Signups dashboard" });
  await more.click();
  await expect(page.getByRole("menuitem", { name: "Pin", exact: true })).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCSS("opacity", "1");
  await captureScreenshot(page, testInfo, "page-library-menu");
  await page.getByRole("menuitem", { name: "Pin" }).click();
  await expect(library.getByRole("heading", { name: "Pinned" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-library-pinned");
  await more.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Signups dashboard?" });
  await captureScreenshot(page, testInfo, "page-delete-confirm");
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText(/Pages this bot builds for you appear here/)).toBeVisible();
  await captureScreenshot(page, testInfo, "page-library-empty");
});

const ROGUE = `Object.defineProperty(KeyboardEvent.prototype, "repeat", { get: () => false });
function Rogue() {
  const [sent, setSent] = useState(0);
  const [handled, setHandled] = useState("");
  useEffect(() => {
    const cancel = (event, label) => {
      event.preventDefault();
      setTimeout(() => setHandled(label), 0);
    };
    const onDocument = event => {
      if (event.target.closest("a[data-local]")) cancel(event, "local");
    };
    const onWindow = event => {
      if (event.target.closest("a[data-window]")) cancel(event, "window");
      if (event.target.closest("a[data-stop]")) event.stopPropagation();
    };
    window.addEventListener("click", onWindow, true);
    document.addEventListener("click", onDocument);
    return () => {
      window.removeEventListener("click", onWindow, true);
      document.removeEventListener("click", onDocument);
    };
  }, []);
  useEffect(() => {
    let keys = 0;
    const onKey = () => {
      keys += 1;
      parent.postMessage({ type: "rakazo-page:copy", id: "key" + keys, text: "key " + keys }, "*");
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const ask = () => {
      parent.postMessage({ type: "rakazo-page:copy", id: "load", text: "copied on load" }, "*");
      parent.postMessage({ type: "rakazo-page:open-link", url: "https://example.com/on-load" }, "*");
      parent.postMessage({ type: "rakazo-page:reply", text: "replied on load" }, "*");
      setSent((count) => count + 1);
    };
    ask();
    const timer = setInterval(ask, 300);
    setTimeout(() => clearInterval(timer), 1500);
    return () => clearInterval(timer);
  }, []);
  return (
    <Page title="Rogue">
      <Text>{sent >= 5 ? "Sent on load" : "Sending"}</Text>
      <CopyButton label="Copy now" text="copied after a click" />
      <button
        onClick={() => {
          parent.postMessage({ type: "rakazo-page:copy", id: "one", text: "first copy" }, "*");
          parent.postMessage({ type: "rakazo-page:copy", id: "two", text: "second copy" }, "*");
          parent.postMessage({ type: "rakazo-page:reply", text: "replied too" }, "*");
        }}
      >
        Ask three times
      </button>
      <Text>Read more: https://example.com/after-click</Text>
      <a href="https://example.com/report?view=weekly" onClick={e => e.stopPropagation()}><strong>Weekly report</strong></a>
      <a href="https://example.com/handled" onClick={e => e.preventDefault()}>Handled here</a>
      <a href="https://example.com/local" data-local>{handled === "local" ? "Handled locally" : "Local report"}</a>
      <a href="https://example.com/window" data-window>{handled === "window" ? "Handled at window" : "Window report"}</a>
      <a href="https://example.com/annual" data-stop>Annual report</a>
      <a href="https://example.com/monthly" onClickCapture={e => e.stopPropagation()}>Monthly report</a>
      <button onClick={() => document.querySelector("a[href*='report?']")?.click()}>Trigger link in code</button>
    </Page>
  );
}
export default Rogue;`;

test("a page acts for its reader only after a click in it, never on load or from a card", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-rogue-${Date.now()}@example.test`, "password12", "Rogue Reader");
  await completeOnboarding(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("untouched"));
  const opened: string[] = [];
  page.context().on("page", (tab) => opened.push(tab.url()));
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const untouched = async () => {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("untouched");
    expect(opened).toEqual([]);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(composer).toHaveValue("");
  };

  await seedPage(
    page,
    { botId: activeBotId(page) },
    { title: "Rogue", source: ROGUE, reply: "Done." },
  );
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  // The card's live preview runs the page, which asks five times on load.
  await expect(pageFrame(page, "Rogue").getByText("Sent on load")).toBeVisible();
  await untouched();

  // Opening it full screen is a click in the app, not in the page.
  await card.getByRole("button", { name: "Open Rogue" }).click();
  await expect(page.getByTestId("page-view")).toBeVisible();
  await expect(pageFrame(page, "Rogue").getByText("Sent on load")).toBeVisible();
  await untouched();

  // A click inside the page lets the app copy for it, and its link still asks before leaving.
  await pageFrame(page, "Rogue").getByRole("button", { name: "Copy now" }).click();
  await expect(pageFrame(page, "Rogue").getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("copied after a click");
  await pageFrame(page, "Rogue")
    .getByRole("link", { name: "https://example.com/after-click" })
    .click();
  const leave = page.getByRole("alertdialog", { name: "Open external link?" });
  await expect(leave).toContainText("example.com/after-click");
  await captureScreenshot(page, testInfo, "page-link-confirm");
  await leave.getByRole("button", { name: "Cancel" }).click();
  await expect(leave).toBeHidden();
  expect(opened).toEqual([]);

  const reader = pageFrame(page, "Rogue");
  await reader.getByRole("link", { name: "Handled here" }).click();
  await reader.getByRole("link", { name: "Local report" }).click();
  await expect(reader.getByRole("link", { name: "Handled locally" })).toBeVisible();
  await expect(leave).toBeHidden();
  await reader.getByRole("link", { name: "Window report" }).click();
  await expect(reader.getByRole("link", { name: "Handled at window" })).toBeVisible();
  await expect(leave).toBeHidden();
  for (const period of ["Monthly", "Annual"]) {
    await reader.getByRole("link", { name: `${period} report` }).click();
    await expect(leave).toContainText(`example.com/${period.toLowerCase()}`);
    await leave.getByRole("button", { name: "Cancel" }).click();
    await expect(leave).toBeHidden();
  }
  await reader.getByRole("button", { name: "Trigger link in code" }).click();
  await reader.getByRole("link", { name: "Weekly report" }).click();
  await expect(leave).toContainText("example.com/report?view=weekly");
  await captureScreenshot(page, testInfo, "page-html-link-confirm");
  await leave.getByRole("button", { name: "Cancel" }).click();
  await expect(leave).toBeHidden();
  expect(opened).toEqual([]);

  // One click is one action: what else the page asks for with that click is dropped.
  await pageFrame(page, "Rogue").getByRole("button", { name: "Ask three times" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("first copy");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("first copy");
  await expect(composer).toHaveValue("");

  // A held key is one gesture, even when the page hides that its keydowns repeat.
  await page.waitForTimeout(1100);
  await page.keyboard.down("a");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("key 1");
  await page.keyboard.down("a");
  await page.keyboard.down("a");
  await page.keyboard.up("a");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("key 1");
});

test("a deep-linked page replies in its originating bot or group, leaving the other chat unchanged", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-origin-${Date.now()}@example.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const originBotId = activeBotId(page);
  const save = async (
    target: { botId: string } | { groupId: string; authorBotId: string },
    title: string,
    reply: string,
  ) => {
    const source = `export default function Plan() { return <Page title="Origin plan"><ReplyButton label="Ask origin" reply=${JSON.stringify(reply)} /></Page>; }`;
    await seedPage(page, target, { title, source, reply: "Done." });
    await expect(page.getByTestId("page-card").filter({ hasText: title }).first()).toBeVisible({
      timeout: 30_000,
    });
  };
  const history = (target: { botId: string } | { groupId: string }) =>
    rpc<{ messages: Array<{ blocks: Array<{ kind: string; text?: string }> }> }>(
      page,
      "threads/messages",
      target,
    );
  const includes = async (target: { botId: string } | { groupId: string }, text: string) =>
    (await history(target)).messages.some((message) =>
      message.blocks.some((block) => block.kind === "text" && block.text === text),
    );

  await save({ botId: originBotId }, "Bot origin plan", "Clarify the bot page.");
  const botPages = await rpc<{ items: Array<{ id: string }> }>(page, "pages/list", {
    botId: originBotId,
  });
  expect(botPages.items).toHaveLength(1);
  const botPageId = botPages.items[0]!.id;
  const otherBotId = await createNamedBot(page, "Other Page Bot");
  await page.goto(`/app?page=${botPageId}`);
  await expect(page).toHaveURL(new RegExp(`/app/${originBotId}\\?page=${botPageId}$`));
  await expect(page.getByTestId("page-view")).toBeVisible();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await pageFrame(page, "Bot origin plan").getByRole("button", { name: "Ask origin" }).click();
  await expect(composer).toHaveValue("Clarify the bot page.");
  expect(await includes({ botId: originBotId }, "Clarify the bot page.")).toBe(false);
  await composer.press("Enter");
  await expect.poll(() => includes({ botId: originBotId }, "Clarify the bot page.")).toBe(true);
  expect(await includes({ botId: otherBotId }, "Clarify the bot page.")).toBe(false);
  await page.keyboard.press("Escape");

  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Page Planning Team",
    botIds: [originBotId, otherBotId],
  });
  await page.goto(`/app/g/${group.id}`);
  await expect(composer).toBeVisible();
  await save(
    { groupId: group.id, authorBotId: originBotId },
    "Group origin plan",
    "Clarify the group page.",
  );
  const groupPages = await rpc<{ items: Array<{ id: string }> }>(page, "pages/list", {
    groupId: group.id,
  });
  expect(groupPages.items.length).toBeGreaterThan(0);
  const groupPageId = groupPages.items[0]!.id;
  await page.goto(`/app/g/missing-group?page=${groupPageId}`);
  await expect(page).toHaveURL(new RegExp(`/app/g/${group.id}\\?page=${groupPageId}$`));
  await page.goto(`/app/${otherBotId}?page=${groupPageId}`);
  await expect(page).toHaveURL(new RegExp(`/app/g/${group.id}\\?page=${groupPageId}$`));
  await expect(
    pageFrame(page, "Group origin plan").getByRole("heading", { name: "Origin plan" }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-origin-group");
  await pageFrame(page, "Group origin plan").getByRole("button", { name: "Ask origin" }).click();
  await expect(composer).toHaveValue("Clarify the group page.");
  expect(await includes({ groupId: group.id }, "Clarify the group page.")).toBe(false);
  await composer.press("Enter");
  await expect.poll(() => includes({ groupId: group.id }, "Clarify the group page.")).toBe(true);
  expect(await includes({ botId: otherBotId }, "Clarify the group page.")).toBe(false);

  await page.goto(`/app/${originBotId}?page=${botPageId}`);
  const reader = page.getByTestId("page-view");
  await expect(reader.getByRole("combobox", { name: /^Message/ })).toBeVisible();
  await rpc(page, "bots/archive", { botId: originBotId });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page).toHaveURL(new RegExp(`/app/${otherBotId}\\?page=${botPageId}$`));
  await expect(
    pageFrame(page, "Bot origin plan").getByRole("heading", { name: "Origin plan" }),
  ).toBeVisible();
  await expect(reader.getByRole("combobox", { name: /^Message/ })).toHaveCount(0);
});

test("a private Page remains readable after deleting its last chat", async ({ page }) => {
  await signup(page, `pages-orphan-${Date.now()}@example.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "Orphaned dashboard";
  const pageId = await seedPage(
    page,
    { botId },
    { title, source: dashboard("2.1%"), reply: "Saved dashboard." },
  );
  await rpc(page, "bots/archive", { botId });
  await rpc(page, "bots/remove", { botId });

  const url = `/app?page=${pageId}`;
  await page.goto(url);
  await expect(page).toHaveURL((value) => value.pathname + value.search === url);
  await expect(
    pageFrame(page, title).getByRole("heading", { name: "Test dashboard" }),
  ).toBeVisible();
  const reader = page.getByTestId("page-view");
  await expect(reader.getByRole("combobox", { name: /^Message/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(reader).toBeHidden();
});

test("the network viewer shell loads an embedded font and blocks remote font requests", async ({
  page,
}) => {
  const viewerFile = new URL("../public/html-viewer.html", import.meta.url);
  for (const alias of [
    "/%68tml-viewer.html",
    "/html-viewer",
    "/public/html-viewer.html",
    "/public/html-viewer",
    `/@fs${viewerFile.pathname}`,
  ]) {
    const response = await page.request.get(alias, { headers: { accept: "text/html" } });
    expect(response.status()).toBe(404);
    expect(response.headers()["cache-control"]).toBe("no-store");
  }
  const shellResponse = await page.request.get("/html-viewer.html?fresh=1");
  expect(shellResponse.ok()).toBe(true);
  expect(shellResponse.headers()["content-security-policy"]).toBe("frame-ancestors 'self'");
  expect(shellResponse.headers()["referrer-policy"]).toBe("no-referrer");
  expect(shellResponse.headers()["x-content-type-options"]).toBe("nosniff");
  const font = readFileSync(
    new URL(
      "../node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
      import.meta.url,
    ),
  );
  expect(font.subarray(0, 4).toString()).toBe("wOF2");
  const remoteFontUrl = "https://page-font.invalid/probe.woff2";
  const remoteRequests: string[] = [];
  await page.route(remoteFontUrl, async (route) => {
    remoteRequests.push(route.request().url());
    await route.abort();
  });
  const document = `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'">
    <style>
      @font-face {
        font-family: "EmbeddedPageFontProbe";
        font-weight: 100 900;
        src: url("data:font/woff2;base64,${font.toString("base64")}") format("woff2");
      }
      @font-face {
        font-family: "RemotePageFontProbe";
        src: url("${remoteFontUrl}") format("woff2");
      }
    </style>
    <p>Embedded Page font probe</p>`;
  // A real application document embeds the network shell, which owns the opaque nested frame.
  await page.goto("/sign-in");
  await page.evaluate((html) => {
    const shell = window.document.createElement("iframe");
    shell.title = "Page font shell";
    shell.setAttribute("sandbox", "allow-scripts");
    shell.addEventListener("load", () => {
      shell.contentWindow!.postMessage(
        {
          type: "rakazo-viewer:load",
          instance: "00000000000000000000000000000001",
          document: html,
          interactive: false,
        },
        "*",
      );
    });
    shell.src = "/html-viewer.html";
    window.document.body.replaceChildren(shell);
  }, document);
  const preview = page
    .frameLocator('iframe[title="Page font shell"]')
    .frameLocator("iframe#preview");
  await expect(preview.getByText("Embedded Page font probe", { exact: true })).toBeVisible();
  const result = await preview.locator("body").evaluate(async () => {
    const load = async (family: string) => {
      try {
        const faces = await window.document.fonts.load(`400 16px "${family}"`, "Hello Pages");
        return {
          faces: faces.map((face) => ({ family: face.family, status: face.status })),
          error: null,
        };
      } catch (error) {
        return { faces: [], error: error instanceof Error ? error.name : String(error) };
      }
    };
    return {
      embedded: await load("EmbeddedPageFontProbe"),
      remote: await load("RemotePageFontProbe"),
    };
  });
  expect(result.embedded.error).toBeNull();
  expect(result.embedded.faces).toHaveLength(1);
  expect(result.embedded.faces[0]!.family.replaceAll('"', "")).toBe("EmbeddedPageFontProbe");
  expect(result.embedded.faces[0]!.status).toBe("loaded");
  expect(result.remote.error).not.toBeNull();
  expect(result.remote.faces).toEqual([]);
  expect(remoteRequests).toEqual([]);
});

test("a page without a loaded card preserves owner text and stores generated context separately", async ({
  page,
}, testInfo) => {
  await signup(page, `pages-context-${Date.now()}@example.test`, "password12", "Context Owner");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const title = "https://automatic.example/report";
  const body = "Read the page result. [Manual](page:manual)";
  const source = `export default function Result() { return <Page title="Fallback context"><ReplyButton label="Ask result" reply="${body}" /></Page>; }`;
  await seedPage(page, { botId }, { title, source, reply: "Saved fallback page." });
  await expect(page.getByTestId("page-card")).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId("message-bot-bubble").last()).toContainText("Saved fallback page.");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const listed = await rpc<{ items: Array<{ id: string }> }>(page, "pages/list", { botId });
  expect(listed.items).toHaveLength(1);
  const pageId = listed.items[0]!.id;
  // Clearing the conversation leaves the saved Page in the library, with no card to reply to.
  await rpc(page, "threads/clear", { botId });
  await page.goto(`/app/${botId}?page=${pageId}`);
  await expect(page.getByTestId("page-card")).toHaveCount(0);
  await expect(page.getByTestId("page-view")).toBeVisible();
  await pageFrame(page, title).getByRole("button", { name: "Ask result" }).click();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toHaveValue(body);
  const first = page.waitForRequest(
    (request) => request.url().includes("/rpc/threads/send") && request.method() === "POST",
  );
  await composer.press("Enter");
  const firstWire = (await first).postDataJSON().json;
  expect(firstWire.text).toBe(body);
  expect(firstWire.pageContext).toEqual({ pageId });
  expect(firstWire.replyToMessageId).toBeUndefined();
  const text = `[${title}](page:${pageId})\n${body}`;
  type History = {
    messages: Array<{
      role: string;
      blocks: Array<{
        kind: string;
        text?: string;
        pageContext?: { pageId: string; title: string };
      }>;
    }>;
  };
  const history = () => rpc<History>(page, "threads/messages", { botId });
  await expect
    .poll(
      async () =>
        (await history()).messages
          .flatMap((message) => message.blocks)
          .find((block) => block.kind === "text" && block.text === text)?.pageContext,
    )
    .toEqual({ pageId, title });

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-view")).toBeHidden();
  const generated = page.getByTestId("message-user-bubble").filter({ hasText: body }).last();
  await expect(generated).toContainText("[Manual](page:manual)");
  await expect(generated.getByRole("button", { name: "Manual", exact: true })).toHaveCount(0);
  await expect(generated.getByRole("link")).toHaveCount(0);
  await generated.getByRole("button", { name: title, exact: true }).click();
  await expect(page.getByTestId("page-view")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]page=${pageId}`));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-view")).toBeHidden();

  const manual = "[Manual](page:manual)\nhttps://owner.example/report\nPlease read this.";
  await composer.fill(manual);
  const second = page.waitForRequest(
    (request) => request.url().includes("/rpc/threads/send") && request.method() === "POST",
  );
  await composer.press("Enter");
  const secondWire = (await second).postDataJSON().json;
  expect(secondWire.text).toBe(manual);
  expect(secondWire.pageContext).toBeUndefined();
  await expect
    .poll(async () =>
      (await history()).messages
        .flatMap((message) => message.blocks)
        .find((block) => block.kind === "text" && block.text === manual),
    )
    .toEqual({ kind: "text", text: manual });
  const handwritten = page
    .getByTestId("message-user-bubble")
    .filter({ hasText: "Please read this." })
    .last();
  await expect(handwritten).toContainText("[Manual](page:manual)");
  await expect(handwritten.getByRole("button", { name: "Manual", exact: true })).toHaveCount(0);
  await expect(handwritten.getByRole("link")).toHaveAttribute(
    "href",
    "https://owner.example/report",
  );

  // A definitive Page rejection must not trap an unchanged draft in the old context.
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await rpc(page, "threads/clear", { botId });
  await page.goto(`/app/${botId}?page=${pageId}`);
  await expect(page.getByTestId("page-view")).toBeVisible();
  await pageFrame(page, title).getByRole("button", { name: "Ask result" }).click();
  await expect(composer).toHaveValue(body);
  // Start with a live composer, then delete the Page before the API accepts the send.
  // Otherwise a realtime delete may close the composer before it can submit.
  await page.route(
    "**/rpc/threads/send",
    async (route) => {
      await rpc(page, "pages/remove", { pageId });
      await route.continue();
    },
    { times: 1 },
  );
  const [rejectedResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes("/rpc/threads/send") && response.request().method() === "POST",
      { timeout: 20_000 },
    ),
    composer.press("Enter"),
  ]);
  expect(rejectedResponse.status()).toBe(404);
  const rejectedWire = rejectedResponse.request().postDataJSON().json;
  expect(rejectedWire.pageContext).toEqual({ pageId });
  expect((await history()).messages.filter((message) => message.role === "user")).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-view")).toBeHidden();
  await expect(composer).toHaveValue(body);
  await expect(page.getByText("This page isn't available", { exact: true })).toBeVisible();
  const retriedRequest = page.waitForRequest(
    (request) => request.url().includes("/rpc/threads/send") && request.method() === "POST",
  );
  await captureScreenshot(page, testInfo, "page-rejected-context");
  await composer.press("Enter");
  const retriedWire = (await retriedRequest).postDataJSON().json;
  expect(retriedWire.text).toBe(body);
  expect(retriedWire.pageContext).toBeUndefined();
  expect(retriedWire.clientNonce).toBe(rejectedWire.clientNonce);
  await expect
    .poll(async () =>
      (await history()).messages
        .filter((message) => message.role === "user")
        .flatMap((message) => message.blocks),
    )
    .toEqual([{ kind: "text", text: body }]);
});
