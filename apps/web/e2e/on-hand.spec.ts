import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, BotT3Session, ScratchpadItem, ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("On hand opens with Bot work and applies owner actions", async ({ page }, testInfo) => {
  const databaseUrl = process.env.DATABASE_URL;
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  if (!databaseUrl || !isolatedDatabase || process.env.SANDBOX_PROVIDER !== "fake")
    throw new Error("Requires the isolated verification database");
  const connection = new URL(databaseUrl);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);

  await page.setViewportSize({ width: 1330, height: 830 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `on-hand-${Date.now()}@rakazo.test`, "password12", "Demo");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const bot = await rpc<Bot>(page, "bots/update", { botId, name: "Vera", title: "Engineering" });
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const { createDb, createRepos, createThreadMessageInTransaction } = await import(
    "../../../packages/db/src/index"
  );
  const db = createDb(connection.toString(), { poolMax: 1, applicationName: "on-hand-fixture" });
  const stamp = new Date();
  const minutesAgo = (minutes: number) => new Date(stamp.getTime() - minutes * 60_000);
  const [identity] = await db.prisma.$queryRaw<
    Array<{ name: string }>
  >`SELECT current_database() AS name`;
  expect(identity?.name).toBe(isolatedDatabase);
  try {
    const { userId } = await db.prisma.bot.findUniqueOrThrow({
      where: { id: botId },
      select: { userId: true },
    });
    const actor = { userId, spaceId: bot.spaceId };
    const recipient = await createRepos(db.prisma).createBot(actor, {
      name: "Noah",
      title: "Testing",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc(page, "groups/create", { name: "Launch room", botIds: [botId, recipient.id] });
    const scope = { ...actor, botId, threadId, planRequired: false };
    const notes = "Check the result before requesting review.";
    const transferable = await db.prisma.scratchpadItem.create({
      data: { ...scope, title: "Update the rollout notes", notes, createdAt: minutesAgo(23) },
    });
    const review = await db.prisma.scratchpadItem.create({
      data: {
        ...scope,
        title: "Review checkout tests",
        notes,
        forBotId: recipient.id,
        wakeNote: "Review the rerun",
        nextWakeAt: minutesAgo(-45),
        createdAt: minutesAgo(17),
        updatedAt: minutesAgo(4),
      },
    });
    const question = "Keep the existing checkout label?";
    const questionItem = await db.prisma.scratchpadItem.create({
      data: { ...scope, title: "Choose checkout label", createdAt: minutesAgo(31) },
    });
    const questionTask = await db.prisma.task.create({
      data: { ...actor, botId, threadId, prompt: question, status: "waiting_input" },
    });
    const questionRun = await db.prisma.run.create({
      data: {
        ...actor,
        botId,
        threadId,
        taskId: questionTask.id,
        trigger: "user",
        status: "waiting_input",
        holdingId: questionItem.id,
        startedAt: minutesAgo(29),
      },
    });
    await db.prisma.scratchpadItem.createMany({
      data: [
        { ...scope, title: "Android rerun", attentionAt: minutesAgo(2), createdAt: minutesAgo(25) },
        { ...scope, title: "Tablet layout", status: "parked", createdAt: minutesAgo(30) },
        {
          ...scope,
          title: "Review release copy",
          status: "done",
          closedOutcome: "done: Copy approved",
          createdAt: minutesAgo(32),
        },
        { ...scope, title: "Remove redundant draft", createdAt: minutesAgo(20) },
      ],
    });
    const standing = await db.prisma.scratchpadItem.findFirstOrThrow({
      where: { ...actor, botId, kind: "standing" },
    });
    const cadenceMinutes = 37;
    await db.prisma.scratchpadItem.update({
      where: { id: standing.id },
      data: {
        cadenceMinutes,
        nextWakeAt: minutesAgo(-60),
        lastLookAt: minutesAgo(65),
        quietIfNothingNew: true,
      },
    });
    const binding = await db.prisma.t3ThreadBinding.create({
      data: {
        ...actor,
        botId,
        threadId,
        holdingId: review.id,
        serverId: "fixture-server",
        environmentId: "fixture-env",
        t3ThreadId: "fixture-tests",
        title: "checkout-tests",
        status: "completed",
        watching: false,
        nextCheckAt: null,
        createdAt: minutesAgo(12),
        updatedAt: minutesAgo(5),
      },
    });
    const unattachedTitle = "Earlier T3 review";
    await db.prisma.t3ThreadBinding.createMany({
      data: [
        {
          ...actor,
          botId,
          threadId,
          serverId: "fixture-server",
          environmentId: "fixture-env",
          t3ThreadId: "fixture-unattached",
          title: unattachedTitle,
          status: "completed",
          watching: false,
          nextCheckAt: null,
        },
        {
          ...actor,
          botId: recipient.id,
          threadId: recipient.threadId!,
          serverId: "fixture-server",
          environmentId: "fixture-env",
          t3ThreadId: "fixture-unattached-other",
          title: "A different Bot session",
          status: "completed",
          watching: false,
          nextCheckAt: null,
        },
      ],
    });
    await db.prisma.$transaction(async (tx) => {
      await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        blocks: [{ kind: "text", text: "Check the checkout tests before rollout." }],
      });
      for (const [ownerNotice, text] of [
        ["decide", "Should the tablet view keep the old label?"],
        ["ready", "The rollout notes are ready to review."],
        ["stuck", "The Android rerun needs a device."],
        ["proposal", "We could add the checkout smoke test to the schedule."],
      ] as const) {
        await createThreadMessageInTransaction(tx, {
          threadId,
          role: "bot",
          botId,
          blocks: [{ kind: "text", text, ownerNotice }],
        });
      }
      await createThreadMessageInTransaction(tx, {
        threadId,
        role: "bot",
        botId,
        runId: questionRun.id,
        blocks: [
          {
            kind: "ask",
            text: question,
            status: "pending",
            actions: [
              { id: "choice-1", label: "Keep the old label" },
              { id: "choice-2", label: "Use the new label" },
            ],
          },
        ],
      });
    });
    await page.clock.install();
    await page.goto(`/app/${botId}`);
    const panel = page.getByTestId("side-panel");
    const tree = page.getByTestId("selected-bot-conversations");
    await page.route(
      "**/rpc/holdings/unattachedSessions",
      (route) => route.fulfill({ status: 503, body: "Temporarily unavailable" }),
      { times: 1 },
    );
    const firstSessionsRead = page.waitForResponse(
      (response) =>
        response.url().endsWith("/rpc/holdings/unattachedSessions") && response.status() === 503,
    );
    await page.getByRole("button", { name: /^On hand/ }).click();
    await firstSessionsRead;
    await expect(panel).toHaveAttribute("data-panel", "on-hand");
    await expect(tree.getByRole("button", { name: /checkout-tests/ })).toHaveCount(0);
    await expect(tree.getByRole("button", { name: unattachedTitle })).toHaveCount(0);
    await expect(tree.getByRole("link", { name: "Launch room" })).toBeVisible();
    await expect(page.getByTestId("selected-bot-conversations")).toHaveCount(1);
    await expect(
      panel.getByTestId("holding-progress").getByRole("button", { name: "T3 done" }),
    ).toBeVisible();
    await expect(panel.getByText("On standby", { exact: true })).toBeVisible();
    await expect(panel.getByText("Review release copy")).toHaveCount(0);
    await expect(page.getByText("Ready to check", { exact: true })).toBeVisible();
    const sessionsSection = panel.getByText("T3 sessions", { exact: true });
    await expect(sessionsSection).toHaveCount(0);
    await page.clock.fastForward(15_000);
    await expect(sessionsSection).toBeVisible();
    const unattached = await rpc<BotT3Session[]>(page, "holdings/unattachedSessions", { botId });
    expect(unattached.map(({ title }) => title)).toEqual([unattachedTitle]);
    await sessionsSection.click();
    await panel.getByRole("button", { name: unattachedTitle, exact: true }).click();
    await expect(panel).toHaveAttribute("data-panel", "t3-session");
    await panel.getByRole("button", { name: "Close panel", exact: true }).click();
    await page.getByRole("button", { name: /^On hand/ }).click();
    await captureScreenshot(page, testInfo, "on-hand-list-light");

    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await captureScreenshot(page, testInfo, "on-hand-list-dark");
    await panel.getByRole("button", { name: /Review checkout tests/ }).click();
    await expect(panel.getByRole("heading", { name: "Review checkout tests" })).toBeVisible();
    await expect(panel.getByText("Started T3 session")).toBeVisible();
    const sessionLink = panel.getByRole("button", { name: "checkout-tests", exact: true });
    await expect(sessionLink).toBeVisible();
    await db.prisma.t3ThreadBinding.update({
      where: { id: binding.id },
      data: { title: "checkout-verification" },
    });
    const timelineUrl = "**/rpc/holdings/timeline";
    const slowResponse = Promise.withResolvers<void>();
    let timelineRequests = 0;
    const delayTimeline = async (route: Route) => {
      const { json } = route.request().postDataJSON() as { json: { itemId: string } };
      if (json.itemId === review.id) {
        timelineRequests += 1;
        await slowResponse.promise;
      }
      await route.continue();
    };
    await page.route(timelineUrl, delayTimeline);
    try {
      await page.clock.fastForward(15_001);
      await expect.poll(() => timelineRequests).toBe(1);
      await page.clock.fastForward(15_001);
      await page.clock.fastForward(15_001);
      expect(timelineRequests).toBe(1);
      slowResponse.resolve();
      await expect(
        panel.getByRole("button", { name: "checkout-verification", exact: true }),
      ).toBeVisible();
      expect(timelineRequests).toBe(1);
    } finally {
      slowResponse.resolve();
      await page.unroute(timelineUrl, delayTimeline);
    }
    await expect(sessionLink).toHaveCount(0);
    await captureScreenshot(page, testInfo, "on-hand-details-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await captureScreenshot(page, testInfo, "on-hand-details-light");

    await panel.getByRole("button", { name: "Back to On hand" }).click();
    await panel.getByRole("button", { name: /Choose checkout label/ }).click();
    await expect(panel.getByRole("button", { name: "Keep the old label" })).toBeVisible();
    await captureScreenshot(page, testInfo, "on-hand-question-light");
    await panel.getByRole("button", { name: "Back to On hand" }).click();

    const changeStatus = () => panel.getByRole("button", { name: "Change status" }).click();
    await panel.getByRole("button", { name: /On standby/ }).click();
    await changeStatus();
    await page.getByRole("menuitem", { name: "Pause" }).click();
    const standingState = () =>
      db.prisma.scratchpadItem.findUniqueOrThrow({ where: { id: standing.id } });
    await expect.poll(standingState).toMatchObject({ status: "parked", nextWakeAt: null });
    await changeStatus();
    await page.getByRole("menuitem", { name: "In progress" }).click();
    await expect.poll(standingState).toMatchObject({ status: "open", nextWakeAt: null });
    await panel.getByRole("button", { name: "Back to On hand" }).click();
    await panel.getByRole("button", { name: /Review checkout tests/ }).click();

    await changeStatus();
    await expect(page.getByRole("menuitem", { name: "Pause" })).toBeVisible();
    await captureScreenshot(page, testInfo, "on-hand-status-light");
    await page.getByRole("menuitem", { name: "Pause" }).click();
    await expect
      .poll(() => db.prisma.scratchpadItem.findUnique({ where: { id: review.id } }))
      .toMatchObject({ status: "parked", nextWakeAt: null });
    await changeStatus();
    await page.getByRole("menuitem", { name: "Mark done" }).click();
    await expect
      .poll(() => db.prisma.scratchpadItem.findUnique({ where: { id: review.id } }))
      .toMatchObject({ status: "done" });

    const back = () => panel.getByRole("button", { name: "Back to On hand" }).click();
    await back();
    await panel.getByRole("button", { name: /Update the rollout notes/ }).click();
    await panel.getByRole("button", { name: "Change owner…" }).click();
    const target = page.getByRole("menuitem", { name: "Noah" });
    await expect(target).toBeVisible();
    await captureScreenshot(page, testInfo, "on-hand-handoff-light");
    await target.click();
    const itemHeader = panel
      .getByRole("heading", { name: transferable.title, exact: true })
      .locator("..");
    await expect(itemHeader.getByText("Handed off", { exact: true })).toBeVisible();
    await expect(
      panel.getByText("Owner", { exact: true }).locator("..").getByText("Noah"),
    ).toBeVisible();
    await expect
      .poll(() => db.prisma.scratchpadItem.findUnique({ where: { id: transferable.id } }))
      .toMatchObject({ status: "done", closedOutcome: "handed_off: Reassigned by Owner to Noah" });
    const received = await db.prisma.scratchpadItem.findFirstOrThrow({
      where: { botId: recipient.id, title: transferable.title },
    });
    expect(received.notes).toBe(notes);
    expect(
      await db.prisma.run.findFirst({
        where: { botId: recipient.id, holdingId: received.id, trigger: "holding" },
      }),
    ).toBeTruthy();
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await captureScreenshot(page, testInfo, "on-hand-handed-off-dark");

    await back();
    await panel.getByRole("button", { name: /Remove redundant draft/ }).click();
    await changeStatus();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(panel.getByText("Remove redundant draft")).toHaveCount(0);
    const items = await rpc<ScratchpadItem[]>(page, "holdings/list", { botId });
    expect(items.some((row) => row.title === "Remove redundant draft")).toBe(false);
    await panel.getByRole("button", { name: /Closed/ }).click();
    await expect(panel.getByText("Review release copy")).toBeVisible();
    await captureScreenshot(page, testInfo, "on-hand-closed-dark");

    await db.prisma.t3ThreadBinding.update({
      where: { id: binding.id },
      data: { status: "running", pendingKey: "fixture-pending-request" },
    });
    await panel.getByRole("button", { name: /Review checkout tests/ }).click();
    await panel.getByRole("button", { name: "checkout-verification", exact: true }).click();
    await expect(panel).toHaveAttribute("data-panel", "t3-session");
    await page.locator(`[data-roster-bot-id="${recipient.id}"]`).click();
    await page.getByRole("button", { name: /^On hand/ }).click();
    await expect(panel).toHaveAttribute("data-panel", "on-hand");
    await expect(panel.getByRole("button", { name: /Update the rollout notes/ })).toBeVisible();
    await expect(tree.getByRole("button", { name: /checkout-verification/ })).toHaveCount(0);

    await panel.getByRole("button", { name: "Close panel", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toHaveAttribute("data-panel", "closed");
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("button", { name: "Close navigation" }).click();
    await page.getByRole("button", { name: /^On hand/ }).click();
    await expect(panel).toHaveAttribute("data-panel", "on-hand");
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});
