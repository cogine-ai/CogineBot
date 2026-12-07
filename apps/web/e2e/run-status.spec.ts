import { expect, test } from "@playwright/test";
import type { Me, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test.skip(
  process.env.AGENT_RUNTIME !== "scripted" || process.env.SANDBOX_PROVIDER !== "fake",
  "Runs with the offline scripted harness",
);

for (const scenario of [
  { locale: "zh-CN", shell: "正在运行命令", file: "正在写入文件" },
  { locale: "en", shell: "Running a command", file: "Writing a file" },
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
  const [
    { createDb, createThreadEvents },
    { createWorkPool },
    { parseWorkPoolConfig },
    { PostgresRealtimeFanout },
  ] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/adapters/src/work-pool"),
    import("../../../packages/adapters/src/work-pool-config"),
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
    const bot = await db.prisma.bot.findUniqueOrThrow({ where: { id: botId } });
    const config = parseWorkPoolConfig({
      organization: `example-${spaceId.slice(0, 8)}`,
      projectNumber: 42,
      spaceId,
      bots: { product: bot.name, development: "Coding", review: "Review", testing: "Testing" },
    });
    const workPool = createWorkPool({
      config,
      prisma: db.prisma,
      events,
      jobs: { enqueue: async () => {}, cancel: async () => {}, close: async () => {} },
      provider: {
        list: async () => [
          {
            id: "synthetic-work-item",
            title: "Review the fixture",
            body: "",
            repository: null,
            url: itemUrl,
            stage: config.stages.product,
            stageVersion: "first",
            owner: null,
            ownerVersion: null,
            reopenId: null,
            comments: [],
            revisionComments: [],
          },
        ],
        read: async () => null,
        stages: async () => Object.values(config.stages),
        hasComment: async () => false,
        setOwner: async () => {
          throw new Error("The fixture does not write placement");
        },
        setStage: async () => {
          throw new Error("The fixture does not write placement");
        },
        comment: async () => undefined,
      },
    });
    const transcript = page.getByTestId("transcript");
    const status = transcript.getByTestId("run-status");
    expect(await workPool.tick()).toBe(1);
    await expect(status).toHaveText("Queued");
    await page.reload();
    await expect(status).toHaveText("Queued");
    await captureScreenshot(page, info, "work-pool-dispatched");

    const run = await db.prisma.run.findFirstOrThrow({ where: { threadId, trigger: "work_pool" } });
    const leaseOwner = "browser-pool-fixture";
    const leaseFence = 1;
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
    const conclusion = transcript.getByRole("link", { name: "work item", exact: true });
    await expect(conclusion).toHaveAttribute("href", itemUrl);
    await expect(
      transcript.getByText("I ended the run without recording a result on the", { exact: false }),
    ).toBeVisible();
    await expect(status).toHaveCount(0);
    await page.reload();
    await expect(conclusion).toHaveCount(1);
    await expect(conclusion).toHaveAttribute("href", itemUrl);
    await expect(status).toHaveCount(0);
    await expect(
      db.prisma.run.findUnique({ where: { id: run.id, userId } }),
    ).resolves.toMatchObject({ status: "completed" });
    await captureScreenshot(page, info, "work-pool-conclusion");
  } finally {
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});
