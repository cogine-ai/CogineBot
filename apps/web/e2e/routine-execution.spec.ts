import { expect, test } from "@playwright/test";
import type { Me, Routine, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("a recurring webpage check validates, persists and can be removed", async ({ page }, info) => {
  await signup(page, `webpage-${Date.now()}@example.test`, "password12", "Webpage check");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const name = "Pricing updates";
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.getByPlaceholder("Name this routine").fill(name);
  await page
    .getByPlaceholder("What should this routine do each time it runs?")
    .fill("Compare the monthly prices.");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Webpage changes", exact: true }).click();
  const url = page.getByRole("textbox", { name: "Public HTTPS URL" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await url.fill("http://example.test/pricing");
  await save.click();
  await expect(page.getByText("Enter a public HTTPS URL.")).toBeVisible();
  const target = "https://example.test/pricing";
  await url.fill(target);
  await expect(page.getByText("Enter a public HTTPS URL.")).toHaveCount(0);
  const created = page.waitForResponse((r) => r.url().includes("/rpc/routines/create") && r.ok());
  await save.click();
  await created;
  await page.getByRole("button", { name: "Back", exact: true }).click();
  const row = page.getByRole("button", { name: /Pricing updates/ });
  await expect(row).toContainText("Webpage changes");
  await row.click();
  await expect(url).toHaveValue(target);
  await url.scrollIntoViewIfNeeded();
  await captureScreenshot(page, info, "webpage-watch");
  const list = () => rpc<Routine[]>(page, "routines/list", { botId });
  const [saved] = await list();
  expect(saved).toMatchObject({ name, watchUrl: target, crons: ["0 9 * * *"] });
  expect(saved).not.toHaveProperty("watchText");
  await page.getByRole("button", { name: "Remove webpage check" }).click();
  const updated = page.waitForResponse((r) => r.url().includes("/rpc/routines/update") && r.ok());
  await save.click();
  await updated;
  expect((await list())[0]?.watchUrl).toBeFalsy();
  await expect(url).toHaveCount(0);
});

test("an automatically paused routine explains recovery in its chat", async ({ page }, info) => {
  expect(process.env.AGENT_RUNTIME).toBe("scripted");
  expect(process.env.SANDBOX_PROVIDER).toBe("fake");
  expect(process.env.VERIFY_DATABASE).toBe("1");
  const database = process.env.VERIFY_ISOLATED_DATABASE;
  expect(database).toBeTruthy();
  const url = new URL(process.env.DATABASE_URL!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(url.hostname);
  expect(url.pathname).toBe(`/${database}`);
  expect(url.search).toBe("");

  await signup(
    page,
    `routine-auto-pause-${Date.now()}@example.test`,
    "password12",
    "Routine Pause",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const { userId, spaceId } = await rpc<Me>(page, "me", {});
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const scope = { userId, spaceId, botId, threadId };
  const { createDb } = await import("../../../packages/db/src/client");
  const { createThreadEvents } = await import("../../../packages/db/src/events");
  const { pauseRoutineAfterRepeatedFailures, ROUTINE_MODEL_CONNECTION_FAILURE } = await import(
    "../../../packages/adapters/src/routine-failure-pause"
  );
  const db = createDb(url.toString(), {
    poolMax: 2,
    applicationName: "routine-pause-browser-fixture",
  });
  const name = "Weekly account summary";
  try {
    const [identity] = await db.prisma.$queryRaw<Array<{ name: string }>>`
      SELECT current_database() AS name
    `;
    expect(identity?.name).toBe(database);
    const routine = await db.prisma.routine.create({
      data: {
        ...scope,
        name,
        prompt: "Review synthetic account updates.",
        crons: ["0 9 * * 1"],
        active: true,
        nextRunAt: new Date(Date.now() + 86_400_000),
      },
    });
    for (let i = 5; i > 0; i--) {
      const at = new Date(Date.now() - i * 86_400_000);
      const task = await db.prisma.task.create({
        data: { ...scope, prompt: routine.prompt, status: "failed" },
      });
      const run = await db.prisma.run.create({
        data: {
          ...scope,
          taskId: task.id,
          routineId: routine.id,
          trigger: "routine",
          clientNonce: `routine-timer:${routine.id}:${at.toISOString()}`,
          createdAt: at,
          completedAt: at,
          status: "failed",
          error: "Connect that model provider first",
          routineFailureCause: ROUTINE_MODEL_CONNECTION_FAILURE,
        },
      });
      if (i === 1)
        await pauseRoutineAfterRepeatedFailures(
          { prisma: db.prisma, events: createThreadEvents(db.prisma) },
          { ...scope, id: run.id, routineId: routine.id, retryOfRunId: null },
        );
    }
    expect(await rpc<Routine[]>(page, "routines/list", { botId })).toContainEqual(
      expect.objectContaining({ id: routine.id, active: false, nextRunAt: null }),
    );
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
  await page.reload();
  const notice = page.getByTestId("message-bot-bubble").filter({
    hasText: `I paused “${name}” after 5 scheduled runs failed for the same reason.`,
  });
  await expect(notice).toBeVisible();
  await expect(
    notice.getByText("After fixing it, resume in Routines or ask me in the original chat."),
  ).toBeVisible();
  await captureScreenshot(page, info, "routine-failure-pause");
});

test("Slack message trigger uses the mounted messaging provider and persists", async ({
  page,
}, testInfo) => {
  await page.route("**/rpc/messaging/status", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: { enabled: true, providers: ["slack"], openSignup: false, identities: [] },
      }),
    }),
  );
  const stamp = Date.now();
  await signup(page, `routine-slack-${stamp}@rakazo.test`, "password12", "Slack Routine");
  await completeOnboarding(page);
  const botId = activeBotId(page);

  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.getByPlaceholder("Name this routine").fill("Triage Slack updates");
  await page
    .getByPlaceholder("What should this routine do each time it runs?")
    .fill("Review the verified message event");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Slack message", exact: true }).click();

  const panel = page.getByTestId("side-panel");
  await expect(panel.getByText("Slack message", { exact: true })).toBeVisible();
  await expect(
    panel.getByText("Runs when this bot receives a verified message from this provider."),
  ).toBeVisible();

  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  const [routine] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routine).toMatchObject({
    name: "Triage Slack updates",
    crons: [],
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: "slack",
  });
  await captureScreenshot(page, testInfo, "routine-slack-message");
});

test("Slack Routine uses an active workspace connection for the selected bot", async ({
  page,
}, testInfo) => {
  await signup(page, `routine-workspace-${Date.now()}@example.test`, "password12", "Slack Routine");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  let paused = true;
  let failNextLookup = false;
  const releaseFailedLookup = Promise.withResolvers<void>();
  await page.route("**/rpc/messaging/installations/list", async (route) => {
    if (failNextLookup) {
      failNextLookup = false;
      await releaseFailedLookup.promise;
      return route.fulfill({ status: 503 });
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: {
          available: true,
          workspaces: [
            {
              id: "other",
              botId: "other-bot",
              workspaceName: "Other",
              installerName: null,
              revision: 1,
              status: "active",
            },
            {
              id: "fixture",
              botId,
              workspaceName: "Fixture",
              installerName: "Owner",
              revision: 1,
              status: paused ? "paused" : "active",
            },
          ],
        },
      }),
    });
  });
  await page.getByTitle("Agent computer").click();
  const openEditor = async (status = 200) => {
    const loaded = page.waitForResponse(
      (response) =>
        response.url().includes("/rpc/messaging/installations/list") &&
        response.status() === status,
    );
    await page.getByRole("button", { name: "Create Routine" }).click();
    await loaded;
  };
  await openEditor();
  await page.getByRole("button", { name: "Add trigger" }).click();
  await expect(page.getByRole("menuitem", { name: "Slack message", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  const panel = page.getByTestId("side-panel");
  await panel.getByRole("button", { name: "Back", exact: true }).click();

  paused = false;
  failNextLookup = true;
  const openedWithFailure = openEditor(503);
  const slackStatus = panel.getByRole("status");
  try {
    await page.getByRole("button", { name: "Add trigger" }).click();
    await expect(slackStatus).toHaveAttribute("aria-live", "polite");
    await expect(slackStatus).toHaveText("Checking Slack connection…");
  } finally {
    releaseFailedLookup.resolve();
  }
  await openedWithFailure;
  await expect(slackStatus).toHaveText("Could not check Slack connection");
  const retry = page.getByRole("menuitem", { name: "Retry Slack connection check" });
  await expect(retry).toHaveAccessibleDescription("Could not check Slack connection");
  const reloaded = page.waitForResponse(
    (response) => response.url().includes("/rpc/messaging/installations/list") && response.ok(),
  );
  await retry.click();
  await reloaded;
  await expect(slackStatus).toHaveText("Slack message trigger is available.");
  await page.getByPlaceholder("Name this routine").fill("Triage Slack updates");
  await page
    .getByPlaceholder("What should this routine do each time it runs?")
    .fill("Classify incoming messages");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Slack message", exact: true }).click();
  await expect(
    panel.getByText(
      "For workspace connections, runs on direct messages or eligible channel mentions from the linked account.",
    ),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-slack-workspace");
  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  const [routine] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routine).toMatchObject({ messageProvider: "slack", active: true });
});

test("GitHub event trigger exposes signed delivery settings and persists", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `routine-github-${stamp}@rakazo.test`, "password12", "GitHub Routine");
  await completeOnboarding(page);
  const botId = activeBotId(page);

  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.getByPlaceholder("Name this routine").fill("Review repository events");
  await page
    .getByPlaceholder("What should this routine do each time it runs?")
    .fill("Inspect the signed GitHub event");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Git event", exact: true }).click();

  await expect(
    page.getByTestId("side-panel").getByText("Git event", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(new RegExp(`/api/v1/bots/${botId}/github$`))).toBeVisible();
  await expect(page.getByText("X-Hub-Signature-256: sha256=…", { exact: true })).toBeVisible();

  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  const [routine] = await rpc<Routine[]>(page, "routines/list", { botId });
  expect(routine).toMatchObject({
    name: "Review repository events",
    crons: [],
    webhookEnabled: false,
    githubEnabled: true,
  });
  await captureScreenshot(page, testInfo, "routine-github-event");
});

test("Korean webhook routine keeps technical field labels in English", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const userName = `Korean Routine ${stamp}`;
  await signup(page, `routine-ko-${stamp}@rakazo.test`, "password12", userName);
  await completeOnboarding(page);

  await page.getByRole("button", { name: new RegExp(userName) }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByTestId("user-settings");
  await settings.getByTestId("ui-locale-select").click();
  await settings.getByRole("option", { name: "한국어", exact: true }).click();
  await page.getByRole("button", { name: "계정 설정 닫기" }).click();

  await page.getByTitle("Agent 컴퓨터").click();
  await page.getByRole("button", { name: "자동 실행 만들기" }).click();
  await page.getByPlaceholder("이 루틴의 이름을 정하세요").fill("한국어 웹훅 확인");
  await page
    .getByPlaceholder("이 루틴이 실행될 때마다 무엇을 해야 하나요?")
    .fill("웹훅을 확인합니다.");
  await page.getByRole("button", { name: "트리거 추가" }).click();
  await page.getByRole("menuitem", { name: "웹훅", exact: true }).click();

  await expect(page.getByText("웹훅이 실행될 때", { exact: true })).toBeVisible();
  await expect(page.getByText("POST 대상")).toBeVisible();
  await expect(page.getByText("key", { exact: true })).toBeVisible();
  await expect(page.getByText("header")).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-webhook-ko");
});

test("webhook conditions filter events before they appear in routine history", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `webhook-conditions-${Date.now()}@example.test`,
    "password12",
    "Webhook conditions",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const { path, secret } = await rpc<{ path: string; secret: string }>(
    page,
    "bots/rotateWebhookSecret",
    { botId },
  );
  // Load the fixture's configured Bot before the editor decides whether to provision a key.
  await page.reload();
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.getByPlaceholder("Name this routine").fill("Paid orders");
  await page
    .getByPlaceholder("What should this routine do each time it runs?")
    .fill("Report paid orders.");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "Webhook", exact: true }).click();
  await page.getByRole("button", { name: "Add conditions" }).click();
  await page
    .getByRole("textbox", { name: "Any keyword, separated by commas" })
    .fill("paid, received");
  await page.getByRole("button", { name: "Add field", exact: true }).click();
  const field = page.getByRole("textbox", { name: "Field path" });
  await field.fill("order.status");
  await page.getByRole("textbox", { name: "Equals", exact: true }).fill("confirmed");
  await field.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "routine-webhook-conditions");
  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Close panel", exact: true }).click();
  const deliver = async (status: string) => {
    const response = await page.request.post(path, {
      headers: { authorization: `Bearer ${secret}` },
      data: { event: "order.PAID", order: { status } },
    });
    expect(response.status()).toBe(200);
    return response.json();
  };
  expect(await deliver("pending")).toMatchObject({ ignored: true, runId: null });
  expect(await deliver("confirmed")).toMatchObject({ runId: expect.any(String) });
  await page.reload();
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: /^Paid orders/ }).click();
  await expect(field).toHaveValue("order.status");
  const history = page.getByTestId("routine-run-history");
  await expect(history.getByText("Done", { exact: true })).toBeVisible({ timeout: 30_000 });
  await history.getByRole("button", { name: "Run history" }).click();
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
});

test("a webhook delivery appears in the saved routine history with a chat link", async ({
  page,
}, testInfo) => {
  await signup(page, `webhook-history-${Date.now()}@example.test`, "password12", "Routine history");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const { path, secret } = await rpc<{ path: string; secret: string }>(
    page,
    "bots/rotateWebhookSecret",
    { botId },
  );
  await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Inbound check",
    prompt: "Report the received event.",
    crons: [],
    active: true,
    webhookEnabled: true,
  });
  const delivery = await page.request.post(path, {
    headers: { authorization: `Bearer ${secret}` },
    data: { event: "sample" },
  });
  expect(delivery.ok()).toBe(true);
  await page.reload();
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: /^Inbound check/ }).click();
  const history = page.getByTestId("routine-run-history");
  await expect(history.getByText("Done", { exact: true })).toBeVisible({ timeout: 30_000 });
  await history.getByRole("button", { name: "Run history" }).click();
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
  const link = history.getByRole("link", { name: "View chat" });
  await expect(link).toHaveAttribute("href", new RegExp(`/app/${botId}\\?m=.+`));
  await link.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "routine-webhook-history");
});

test("routine test-run completes and survives reload", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `routine-${stamp}@rakazo.test`, "password12", "Routine");
  await completeOnboarding(page);

  await page.getByTitle("Agent computer").click();
  await expect(page.getByRole("button", { name: "Test run" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create Routine" }).click();
  await page.locator("label:has-text('Name') input").fill("Daily verification");
  await page
    .locator("label:has-text('Instruction') textarea")
    .fill("write routine-run-now-ok into the durable task result");
  await page.getByRole("button", { name: "Add trigger" }).click();
  await page.getByRole("menuitem", { name: "On a schedule" }).hover();
  await page.getByRole("menuitem", { name: "Weekdays", exact: true }).click();
  await expect(page.getByLabel("How often")).toHaveValue("Weekdays");
  await captureScreenshot(page, testInfo, "32-routine-configured");

  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/create") && response.ok(),
  );
  await page.getByRole("button", { name: "Save" }).click();
  await saved;
  await expect(page.getByRole("button", { name: "Save" })).toBeEnabled();
  await page.getByRole("button", { name: "Back" }).click();
  const routine = page.getByRole("button", { name: /Daily verification/ });
  await expect(routine).toContainText("Weekdays at 9:00 AM");
  await captureScreenshot(page, testInfo, "33-routine-scheduled");

  await routine.click();
  await page.getByRole("button", { name: "Test run" }).click();
  await expect(page.getByText(/routine-run-now-ok/i).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 30_000 });
  await captureScreenshot(page, testInfo, "34-routine-run-completed");

  await page.reload();
  await expect(page.getByText(/routine-run-now-ok/i).first()).toBeVisible();
  await page.getByTitle("Agent computer").click();
  await expect(page.getByRole("button", { name: /Daily verification/ })).toContainText(
    "Weekdays at 9:00 AM",
  );
  await page.getByRole("button", { name: /Daily verification/ }).click();
  const history = page.getByTestId("routine-run-history");
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
  await expect(history.getByText("Done", { exact: true })).toBeVisible();
  await expect(history.getByText("No runs yet")).toHaveCount(0);
  await expect(history.getByRole("link", { name: "View chat" })).toBeVisible();
  await expect(history.getByRole("button", { name: "Run history" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await history.getByRole("button", { name: "Run history" }).click();
  await expect(history.getByRole("button", { name: "Run history" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
  await history.getByText("Token usage", { exact: true }).click();
  await expect(history.getByText("Input tokens", { exact: true })).toBeVisible();
  await expect(history.getByText("Output tokens", { exact: true })).toBeVisible();
  const counts = history.locator("details[open] dd");
  await expect(counts).toHaveText(["12", "0", "40"]);
  await expect(counts.last()).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "36-routine-run-history");
  await history.getByRole("link", { name: "View chat" }).click();
  await expect(page.getByText(/routine-run-now-ok/i).first()).toBeVisible();
  await captureScreenshot(page, testInfo, "35-routine-run-persisted");
});

test("routine history expands from the latest run and pages older executions", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `routine-history-${stamp}@rakazo.test`, "password12", "Routine History");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Recent checks",
    prompt: "Check status",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    active: false,
    notify: true,
  });
  const row = (id: string, status: string, hour: number) => ({
    id,
    botId,
    groupId: null,
    status,
    messageId: null,
    createdAt: `2026-01-02T${hour}:00:00Z`,
    startedAt: `2026-01-02T${hour}:00:00Z`,
    completedAt: `2026-01-02T${hour}:01:22Z`,
  });
  await page.route("**/rpc/routines/history", async (route) => {
    const input = route.request().postDataJSON() as { json: { before?: unknown } };
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        json: input.json.before
          ? { runs: [row("oldest", "cancelled", 10)], nextCursor: null }
          : {
              runs: [row("latest", "completed", 12), row("older", "failed", 11)],
              nextCursor: { id: "older", createdAt: "2026-01-02T11:00:00Z" },
            },
      }),
    });
  });
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: /Recent checks/ }).click();
  const history = page.getByTestId("routine-run-history");
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
  await history.getByRole("button", { name: "Run history" }).click();
  await expect(history.getByTestId("routine-run-row")).toHaveCount(2);
  await history.getByRole("button", { name: "Load older runs" }).click();
  await expect(history.getByTestId("routine-run-row")).toHaveCount(3);
  await expect(history.getByText("Failed", { exact: true })).toBeVisible();
  await expect(history.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "Load older runs" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "routine-history-expanded");
  await history.getByRole("button", { name: "Run history" }).click();
  await expect(history.getByTestId("routine-run-row")).toHaveCount(1);
});
