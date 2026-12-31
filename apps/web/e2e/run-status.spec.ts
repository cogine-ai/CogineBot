import { expect, test } from "@playwright/test";
import type { Me, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test.skip(
  process.env.AGENT_RUNTIME !== "scripted" || process.env.SANDBOX_PROVIDER !== "fake",
  "Runs with the offline scripted harness",
);

for (const scenario of [
  { locale: "zh-CN", shell: "正在运行命令", file: "正在写入文件", screenshot: "正在截图" },
  {
    locale: "en",
    shell: "Running a command",
    file: "Writing a file",
    screenshot: "Taking a screenshot",
  },
]) {
  test(`shows actual chat activity in ${scenario.locale} and removes it on reply`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signup(
      page,
      `run-status-${scenario.locale}-${Date.now()}@rakazo.test`,
      "password12",
      "Run Status",
    );
    await completeOnboarding(page);
    await page.evaluate(
      (locale) => localStorage.setItem("rakazo.uiLocale", locale),
      scenario.locale,
    );
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", scenario.locale);
    await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");

    const transcript = page.getByTestId("transcript");
    const status = transcript.getByTestId("run-status");
    const composer = page.getByTestId("composer-bar").locator('textarea[name="chat-message"]');
    await composer.fill("Check the run status fixture and save the export.");
    await composer.press("Enter");
    await expect(status).toHaveText(scenario.shell);
    await expect(status.locator("[data-avatar-identity]")).toHaveCount(1);
    await expect(status).not.toContainText("fixture-command-argument");
    const botId = activeBotId(page);
    const [fresh, legacy] = await Promise.all([
      rpc<ThreadSnapshot>(page, "threads/get", { botId, includeRunActivity: true }),
      rpc<ThreadSnapshot>(page, "threads/get", { botId }),
      captureScreenshot(page, info, `run-status-command-${scenario.locale}`),
    ]);
    expect(fresh.runActivities?.[0]?.steps).toMatchObject([{ kind: "shell", object: "echo" }]);
    expect(JSON.stringify(fresh.runActivities)).not.toContain("fixture-command-argument");
    expect(legacy.runActivities).toBeUndefined();
    await expect(status).toHaveText(scenario.file);
    await captureScreenshot(page, info, `run-status-file-${scenario.locale}`);
    await expect(status).toHaveText(scenario.screenshot);
    await expect(status).not.toContainText("fixture-screen");
    await captureScreenshot(page, info, `run-status-screenshot-${scenario.locale}`);
    await expect(
      transcript.getByText("The fixture check passed and export.py was written."),
    ).toBeVisible();
    await expect(status).toHaveCount(0);
  });
}

test("a work pool dispatch shows its status, waits for an answer and leaves one linked reply", async ({
  page,
}, info) => {
  const database = process.env.VERIFY_ISOLATED_DATABASE;
  const databaseUrl = process.env.DATABASE_URL;
  test.skip(!database || !databaseUrl, "Requires the isolated E2E database");
  const url = new URL(databaseUrl!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(url.hostname);
  expect(url.pathname).toBe(`/${database}`);
  const [{ appendEventInTransaction, createDb, createThreadEvents }, { PostgresRealtimeFanout }] =
    await Promise.all([
      import("../../../packages/db/src/index"),
      import("../../../packages/adapters/src/realtime"),
    ]);
  const db = createDb(url.href, { poolMax: 2 });
  const realtime = new PostgresRealtimeFanout({ connectionString: url.href, publisher: db.pool });
  const events = createThreadEvents(db.prisma, realtime);
  const itemUrl = "https://github.com/example-org/example-repo/issues/42";
  const question = "Which city should I use for this work item?";
  try {
    await signup(page, `pool-status-${Date.now()}@rakazo.test`, "password12", "Pool Status");
    await completeOnboarding(page);
    const botId = activeBotId(page);
    const { userId, spaceId } = await rpc<Me>(page, "me", {});
    const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
    const transcript = page.getByTestId("transcript");
    const status = transcript.getByTestId("run-status");
    const leaseOwner = "browser-pool-fixture";
    const leaseFence = 1;
    const queued = await db.prisma.$transaction(async (tx) => {
      const task = await tx.task.create({
        data: { spaceId, userId, botId, threadId, status: "queued", prompt: "Review the fixture" },
      });
      const createdRun = await tx.run.create({
        data: {
          spaceId,
          userId,
          botId,
          threadId,
          taskId: task.id,
          // A claimed dispatch still shows as queued while the fixture advances it.
          status: "leased",
          leaseOwner,
          leaseFence,
          leaseExpiresAt: new Date(Date.now() + 120_000),
          trigger: "work_pool",
          origin: "work_pool",
          workPoolItemUrl: itemUrl,
        },
      });
      const event = await appendEventInTransaction(tx, {
        spaceId,
        threadId,
        botId,
        runId: createdRun.id,
        type: "run.queued",
        payload: { trigger: "work_pool" },
      });
      return { run: createdRun, seq: event.seq };
    });
    await events.notify(threadId, queued.seq);
    await expect(status).toHaveText("Queued");
    await page.reload();
    await expect(status).toHaveText("Queued");
    await captureScreenshot(page, info, "work-pool-dispatched");

    const run = queued.run;
    await db.prisma.run.update({
      where: { id: run.id },
      data: {
        status: "running",
        leaseOwner,
        leaseFence,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const attempt = await db.prisma.attempt.create({
      data: { runId: run.id, fence: leaseFence, status: "running" },
    });
    expect(
      await events.pauseRunForInput({
        spaceId,
        threadId,
        botId,
        runId: run.id,
        attemptId: attempt.id,
        leaseOwner,
        leaseFence,
        blocks: [
          {
            kind: "ask",
            text: question,
            status: "pending",
            actions: [
              { id: "paris", label: "Paris" },
              { id: "tokyo", label: "Tokyo" },
            ],
          },
        ],
      }),
    ).toBe(true);
    const answer = transcript.getByRole("button", { name: "Paris", exact: true });
    await expect(answer).toBeVisible();
    await expect(status).toHaveCount(0);
    await captureScreenshot(page, info, "work-pool-waiting-for-answer");

    const ordinaryTask = await db.prisma.task.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        prompt: "Concurrent conversation",
        status: "running",
      },
    });
    const ordinaryRun = await db.prisma.run.create({
      data: {
        spaceId,
        userId,
        botId,
        threadId,
        taskId: ordinaryTask.id,
        trigger: "user",
        status: "running",
        leaseOwner,
        leaseFence,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    try {
      await page.reload();
      await expect(answer).toBeVisible();
      await expect(status).toHaveText("Working");
      await captureScreenshot(page, info, "work-pool-concurrent-refresh");
    } finally {
      await db.prisma.run.delete({ where: { id: ordinaryRun.id } });
      await db.prisma.task.delete({ where: { id: ordinaryTask.id } });
    }
    await page.reload();
    await expect(status).toHaveCount(0);
    await answer.click();
    const conclusion = transcript.locator(`a[href="${itemUrl}"]`);
    await expect(conclusion).toHaveCount(1);
    await expect(conclusion).toHaveAttribute("href", itemUrl);
    await expect(status).toHaveCount(0);
    await page.reload();
    await expect(conclusion).toHaveCount(1);
    await expect(conclusion).toHaveAttribute("href", itemUrl);
    await expect(status).toHaveCount(0);
    await expect(
      db.prisma.run.findUnique({ where: { id: run.id, userId } }),
    ).resolves.toMatchObject({ status: "completed", workPoolFinalText: expect.any(String) });
    await captureScreenshot(page, info, "work-pool-conclusion");
  } finally {
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});
