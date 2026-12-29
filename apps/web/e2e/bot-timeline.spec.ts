import { expect, test } from "@playwright/test";
import type {
  Bot,
  HoldingListItem,
  HoldingPullRequest,
  MessageBlock,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "./helpers";

test.use({ timezoneId: "UTC" });

test("a Bot conversation groups runs, scopes receipts, and keeps failures", async ({
  page,
}, testInfo) => {
  const databaseUrl = process.env.DATABASE_URL;
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  if (!databaseUrl || !isolatedDatabase || process.env.SANDBOX_PROVIDER !== "fake") {
    throw new Error("Requires the isolated verification database");
  }
  const connection = new URL(databaseUrl);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);

  await page.setViewportSize({ width: 1560, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `timeline-${Date.now()}@example.test`, "password12", "Timeline Review");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const bot = await rpc<Bot>(page, "bots/update", { botId, name: "Vera", title: "Engineering" });
  const peerId = await createNamedBot(page, "Chief");
  await rpc(page, "groups/create", { name: "Rollout room", botIds: [botId, peerId] });
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const [
    { appendEventInTransaction, createDb, createThreadEvents, createThreadMessageInTransaction },
    { PostgresRealtimeFanout },
    { updateHoldingFromTool },
  ] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/adapters/src/realtime"),
    import("../../../packages/adapters/src/holding-tools"),
  ]);
  const db = createDb(connection.toString(), {
    poolMax: 1,
    applicationName: "bot-timeline-fixture",
  });
  const realtime = new PostgresRealtimeFanout({
    connectionString: connection.href,
    publisher: db.pool,
  });
  const events = createThreadEvents(db.prisma, realtime);
  try {
    const { userId } = await db.prisma.bot.findUniqueOrThrow({
      where: { id: botId },
      select: { userId: true },
    });
    const scope = { spaceId: bot.spaceId, userId, threadId, botId };
    const base = new Date("2025-01-15T13:00:00.000Z");
    const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000);
    const title = "Review checkout retry";
    const initialStage = "I’m checking the checkout retry with a clean cart.";
    const nextStage = "The retry is ready for a second review.";
    const unverified = "The checkout retry could not be verified.";
    await page.clock.install({ time: at(44) });
    const {
      item,
      followUpItem,
      binding,
      lastRun,
      firstSend,
      firstText,
      followUp,
      lastText,
      failure,
      ordinaryFailure,
      lateFailure,
      secondSend,
      thirdSend,
    } = await db.prisma.$transaction(async (tx) => {
      await tx.message.updateMany({ where: { threadId }, data: { createdAt: at(-17) } });
      const item = await tx.scratchpadItem.create({
        data: { ...scope, title, stageNote: initialStage, createdAt: at(0), planRequired: false },
      });
      const followUpItem = await tx.scratchpadItem.create({
        data: { ...scope, title: "Verify rollout", createdAt: at(1), planRequired: false },
      });
      const binding = await tx.t3ThreadBinding.create({
        data: {
          ...scope,
          holdingId: item.id,
          serverId: "fixture-server",
          environmentId: "fixture-environment",
          t3ThreadId: "fixture-thread",
          title: "Checkout retry review",
          status: "running",
          watching: false,
          nextCheckAt: null,
        },
      });
      const task = await tx.task.create({
        data: { ...scope, prompt: title, status: "running" },
      });
      const run = (
        start: number,
        status: string,
        end?: number,
        holdingId: string | null = item.id,
      ) =>
        tx.run.create({
          data: {
            ...scope,
            taskId: task.id,
            holdingId,
            status,
            trigger: "user",
            createdAt: at(start),
            startedAt: at(start),
            completedAt: end === undefined ? null : at(end),
            ...(start === 1 && { clientNonce: `holding:${item.id}:timer:fixture` }),
          },
        });
      const add = async (
        minutes: number,
        role: "bot" | "user",
        blocks: MessageBlock[],
        runId?: string,
      ) => {
        const row = await createThreadMessageInTransaction(tx, {
          threadId,
          role,
          botId: role === "bot" ? botId : undefined,
          runId,
          blocks,
        });
        return tx.message.update({ where: { id: row.id }, data: { createdAt: at(minutes) } });
      };
      const sent = (intent: "request" | "fyi", holdingId?: string): MessageBlock => ({
        kind: "bot_message_sent",
        toBotId: peerId,
        toBotName: "Chief",
        text: "Private exchange body in the side panel.",
        intent,
        ...(holdingId && { holdingId }),
        deliveryStatus: "waiting_peer",
      });
      const firstRun = await run(1, "completed", 35);
      const firstSend = await add(1, "bot", [sent("request")], firstRun.id);
      const firstText = await add(
        2,
        "bot",
        [{ kind: "text", text: "I checked the checkout retry." }],
        firstRun.id,
      );
      const followUp = await add(
        3,
        "user",
        [{ kind: "text", text: "Check the next attempt too." }],
        firstRun.id,
      );
      await add(18, "user", [
        {
          kind: "bot_message_received",
          fromBotId: peerId,
          fromBotName: "Chief",
          text: unverified,
          intent: "result",
          outcomeUnknown: true,
        },
      ]);
      const lastText = await add(
        34,
        "bot",
        [{ kind: "text", text: "The checkout retry is ready for review.", ownerNotice: "ready" }],
        firstRun.id,
      );
      const secondRun = await run(36, "completed", 38);
      const secondSend = await add(36, "bot", [sent("request", followUpItem.id)], secondRun.id);
      await tx.run.create({
        data: {
          ...scope,
          taskId: task.id,
          holdingId: followUpItem.id,
          trigger: "bot_message",
          status: "completed",
          collaborationStatus: "waiting_peer",
          createdAt: at(36),
          completedAt: at(36),
        },
      });
      await add(
        37,
        "bot",
        [{ kind: "text", text: "I asked Chief to watch the next run." }],
        secondRun.id,
      );
      const failure = await run(39, "failed", 40);
      const ordinaryFailure = await run(-1440, "failed", -1439, null);
      const lateFailure = await run(-1441, "running", undefined, null);
      const updateRun = await run(41, "completed", 42);
      const thirdSend = await add(41, "bot", [sent("fyi")], updateRun.id);
      const lastRun = await run(43, "running");
      return {
        item,
        followUpItem,
        binding,
        lastRun,
        firstSend,
        firstText,
        followUp,
        lastText,
        failure,
        ordinaryFailure,
        lateFailure,
        secondSend,
        thirdSend,
      };
    });

    await page.goto(`/app/${botId}`);
    const transcript = page.getByTestId("transcript");
    const progress = page.getByTestId("holding-progress");
    const toggle = page.getByRole("button", { name: "Bot messages", exact: true });
    const row = (id: string) => transcript.locator(`[data-message-id="${id}"]`);
    const chip = (id: string) => row(id).getByTestId("peer-receipt-chip");
    await expect(row(lastText.id)).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(transcript.getByTestId("peer-receipt-chip")).toHaveCount(0);
    await expect(row(thirdSend.id)).toHaveCount(0);
    await expect(progress).toBeVisible();
    expect((await progress.boundingBox())?.width).toBe(316);
    await expect(progress.getByText("Vera running", { exact: true })).toBeVisible();
    await expect(progress.getByText(initialStage, { exact: true })).toBeVisible();
    await expect(transcript.getByText(initialStage, { exact: true })).toHaveCount(0);
    await expect(progress.getByText("Waiting on Chief", { exact: true })).toBeVisible();
    const writing = progress.getByRole("button", { name: "T3 writing" });
    await expect(writing).toBeVisible();
    const tree = page.getByTestId("selected-bot-conversations");
    await expect(tree.getByRole("link", { name: "Rollout room" })).toBeVisible();
    await expect(tree.getByText("Checkout retry review")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "bot-timeline-progress-wide");
    await writing.click();
    const panel = page.getByTestId("side-panel");
    await expect(panel).toHaveAttribute("data-panel", "t3-session");
    await panel.getByRole("button", { name: "Close panel", exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(progress).toHaveCount(0);
    await page.getByRole("button", { name: /^On hand/ }).click();
    await expect(panel.getByTestId("holding-progress").getByText("Vera running")).toBeVisible();
    await expect(panel.getByText(initialStage, { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, "bot-timeline-progress-narrow");
    await panel.getByRole("button", { name: "Close panel", exact: true }).click();
    await page.setViewportSize({ width: 1560, height: 900 });
    const runningItem = progress.getByTestId("holding-progress-item").filter({ hasText: title });
    await runningItem.getByRole("button", { name: "Collapse", exact: true }).click();
    await expect(runningItem.getByText("T3 writing")).toHaveCount(0);
    await expect(runningItem.getByText(initialStage, { exact: true })).toHaveCount(0);
    await page.reload();
    await runningItem.getByRole("button", { name: "Expand", exact: true }).click();
    await db.prisma.t3ThreadBinding.update({
      where: { id: binding.id },
      data: { status: "completed" },
    });
    await expect(
      updateHoldingFromTool(
        { prisma: db.prisma },
        { spaceId: bot.spaceId, botId, userId, id: item.id, stageNote: nextStage },
      ),
    ).resolves.toMatchObject({ item: { stageNote: nextStage } });
    await page.clock.fastForward(15_001);
    await expect(progress.getByRole("button", { name: "T3 done" })).toBeVisible();
    await expect(progress.getByText(nextStage, { exact: true })).toBeVisible();
    await expect(progress.getByText(initialStage, { exact: true })).toHaveCount(0);
    await toggle.click();
    await expect(chip(secondSend.id)).toBeVisible();

    const unknown = transcript.getByRole("button", { name: "Message from Chief. Result unknown" });
    await expect(unknown).toBeVisible();
    await expect(transcript.getByText(unverified)).toHaveCount(0);
    await expect(chip(firstSend.id)).toHaveAccessibleName("Messaged Chief. Replied 13:18");
    await expect(chip(secondSend.id)).toHaveAccessibleName("Messaged Chief. Waiting for reply");
    await expect(chip(thirdSend.id)).toHaveAccessibleName("Messaged Chief. Done");
    await expect(row(firstText.id).getByTestId("message-speaker")).toHaveCount(1);
    await expect(row(lastText.id).getByTestId("message-speaker")).toHaveCount(0);
    await expect(row(lastText.id).getByText("Ready to check", { exact: true })).toBeVisible();
    await expect(
      transcript.locator(
        `[data-message-id="${firstText.id}"] ~ [data-message-id="${followUp.id}"] ~ [data-message-id="${lastText.id}"] + [data-message-id="${firstSend.id}"]`,
      ),
    ).toHaveCount(1);
    await expect(
      transcript.locator(`[data-testid="time-separator"] + [data-message-id="${firstText.id}"]`),
    ).toHaveCount(1);
    await expect(transcript.getByRole("button", { name: title, exact: true })).toHaveCount(1);
    await expect(transcript.getByText(`Working on ${title}`, { exact: true })).toBeVisible();
    const failures = transcript.getByText("Run failed", { exact: true });
    const failureTime = (at: Date) =>
      transcript
        .locator(`div:has(> time[datetime="${at.toISOString()}"])`)
        .filter({ has: page.getByText("Run failed", { exact: true }) });
    const failed = failureTime(failure.completedAt!);
    const olderFailed = failureTime(ordinaryFailure.completedAt!);
    await expect(failed).toBeVisible();
    await expect(olderFailed.locator("time")).toContainText("Jan 14");
    await expect(transcript.getByText(/Worked for|Woke as planned/)).toHaveCount(0);
    await expect(transcript.getByText("Private exchange body in the side panel.")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "bot-timeline-working");
    await unknown.click();
    const exchange = page.getByTestId("peer-conversation-view");
    await expect(exchange.getByText(unverified)).toBeVisible();
    await expect(transcript.getByText(unverified)).toHaveCount(0);
    await expect(unknown).toBeInViewport();
    await captureScreenshot(page, testInfo, "peer-result-unknown");
    await unknown.click();
    await expect(exchange).toHaveCount(0);

    await chip(secondSend.id).click();
    await expect(exchange).toBeVisible();
    await captureScreenshot(page, testInfo, "bot-timeline-peer-panel");
    await chip(secondSend.id).click();

    await transcript.getByRole("button", { name: title, exact: true }).click();
    await expect(panel.getByText("Activity", { exact: true })).toBeVisible();
    await expect(panel.getByText("Woke as planned", { exact: true })).toBeVisible();
    const activity = await rpc<{ events: { id: string; runId?: string }[] }>(
      page,
      "holdings/timeline",
      {
        botId,
        itemId: item.id,
      },
    );
    expect(activity.events).toContainEqual(
      expect.objectContaining({ id: failure.id, runId: failure.id }),
    );

    const replyText = "The new retry completed successfully.";
    const replySeq = await db.prisma.$transaction(async (tx) => {
      const reply = await createThreadMessageInTransaction(tx, {
        threadId,
        botId,
        runId: lastRun.id,
        role: "bot",
        blocks: [{ kind: "text", text: replyText }],
      });
      return (
        await appendEventInTransaction(tx, {
          spaceId: scope.spaceId,
          threadId,
          botId,
          runId: lastRun.id,
          type: "thread.message.created",
          payload: {
            messageId: reply.id,
            messageSeq: reply.seq,
            role: "bot",
            blocks: reply.blocks,
          },
        })
      ).seq;
    });
    await events.notify(threadId, replySeq);
    await expect(transcript.getByText(replyText, { exact: true })).toBeVisible();
    await expect(transcript.getByText(`Working on ${title}`, { exact: true })).toHaveCount(0);
    await expect(failed).toBeVisible();
    await db.prisma.run.update({
      where: { id: lastRun.id },
      data: { status: "completed", completedAt: new Date() },
    });
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(transcript.getByText(replyText, { exact: true })).toBeVisible();
    await expect(failed).toBeVisible();
    await captureScreenshot(page, testInfo, "bot-timeline-replied");

    // Old failure rows remain reachable outside the first activity page.
    await db.prisma.run.createMany({
      data: Array.from({ length: 60 }, (_, index) => ({
        ...scope,
        taskId: lastRun.taskId,
        holdingId: item.id,
        status: "completed",
        trigger: "user",
        createdAt: at(-100 - index),
        completedAt: at(-99 - index),
      })),
    });
    await page.reload();
    const loadEarlier = transcript.getByRole("button", { name: "Load earlier messages" });
    await expect(loadEarlier).toBeVisible();
    await expect(olderFailed).toHaveCount(0);
    await loadEarlier.click();
    await expect(olderFailed).toBeVisible();
    await expect(loadEarlier).toHaveCount(0);

    // This run was missing from both history pages while it was still active.
    const lateFailureAt = new Date();
    const lateFailureEventSeq = await db.prisma.$transaction(async (tx) => {
      await tx.run.update({
        where: { id: lateFailure.id },
        data: { status: "failed", completedAt: lateFailureAt },
      });
      return (
        await appendEventInTransaction(tx, {
          spaceId: scope.spaceId,
          threadId,
          botId,
          runId: lateFailure.id,
          type: "run.failed",
          payload: { error: "Fixture failure after history was loaded" },
        })
      ).seq;
    });
    await events.notify(threadId, lateFailureEventSeq);
    await expect(failureTime(lateFailureAt)).toBeVisible();
    await expect(loadEarlier).toHaveCount(0);

    const failureWatermark = await db.prisma.$transaction(async (tx) => {
      const thread = await tx.thread.findUniqueOrThrow({ where: { id: threadId } });
      const runs = await tx.run.createManyAndReturn({
        data: Array.from({ length: 61 }, () => ({
          ...scope,
          taskId: lastRun.taskId,
          trigger: "bot_message",
          status: "failed",
          completedAt: new Date(),
        })),
        select: { id: true },
      });
      for (const { id } of runs) {
        await appendEventInTransaction(tx, {
          spaceId: scope.spaceId,
          threadId,
          botId,
          runId: id,
          type: "run.failed",
          payload: { error: "Fixture background failure" },
        });
      }
      return thread.nextEventSeq - 1;
    });
    type FailurePage = {
      events: { id: string }[];
      olderRunCursor: string | null;
      moreFailures: boolean;
      failureEventSeq: number;
    };
    const hiddenPage = await rpc<FailurePage>(page, "holdings/timeline", {
      botId,
      conversation: { afterFailureSeq: failureWatermark },
    });
    expect(hiddenPage.events).toHaveLength(0);
    expect(hiddenPage.olderRunCursor).toEqual(expect.any(String));
    expect(hiddenPage.moreFailures).toBe(true);
    expect(hiddenPage.failureEventSeq).toBe(failureWatermark + 60);
    const nextFailurePage = await rpc<FailurePage>(page, "holdings/timeline", {
      botId,
      conversation: { afterFailureSeq: hiddenPage.failureEventSeq },
    });
    expect(nextFailurePage.events).toHaveLength(0);
    expect(nextFailurePage.moreFailures).toBe(false);
    expect(nextFailurePage.failureEventSeq).toBe(failureWatermark + 61);
    const nextRunPage = await rpc<FailurePage>(page, "holdings/timeline", {
      botId,
      conversation: { before: { cursor: hiddenPage.olderRunCursor, clearEventSeq: -1 } },
    });
    expect(nextRunPage.events.length).toBeGreaterThan(0);

    const clear = await rpc<{ clearEventSeq: number }>(page, "threads/clear", { botId });
    await expect(failures).toHaveCount(0);
    const marker = await db.prisma.event.findUniqueOrThrow({
      where: { threadId_seq: { threadId, seq: clear.clearEventSeq } },
      select: { createdAt: true },
    });
    const admitted = await db.prisma.$transaction(async (tx) => {
      // Reproduce timestamps that cannot distinguish admission order.
      await tx.run.update({
        where: { id: ordinaryFailure.id },
        data: { createdAt: marker.createdAt },
      });
      const run = await tx.run.create({
        data: {
          ...scope,
          taskId: lastRun.taskId,
          trigger: "user",
          status: "failed",
          createdAt: new Date(marker.createdAt.getTime() - 1),
          completedAt: marker.createdAt,
        },
      });
      await appendEventInTransaction(tx, {
        spaceId: scope.spaceId,
        threadId,
        botId,
        runId: run.id,
        type: "run.started",
        payload: { trigger: "user" },
      });
      await appendEventInTransaction(tx, {
        spaceId: scope.spaceId,
        threadId,
        botId,
        runId: run.id,
        type: "run.failed",
        payload: { error: "Fixture failure after clearing the chat" },
      });
      return run;
    });
    const reopened = new URL(page.url());
    reopened.searchParams.set("timeline-test", "after-clear");
    const reloadedTimeline = page
      .waitForResponse((response) => {
        if (!response.url().endsWith("/rpc/holdings/timeline") || !response.ok()) return false;
        const request = response.request();
        const input = request.postDataJSON()?.json;
        return (
          request.headers().referer === reopened.href &&
          input?.botId === botId &&
          input.conversation !== undefined
        );
      })
      .then((response) => response.json());
    await page.goto(reopened.href);
    const { json } = await reloadedTimeline;
    expect(json.clearEventSeq).toBe(clear.clearEventSeq);
    const snapshot = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
    expect(snapshot.clearGeneration).toBeGreaterThan(0);
    expect(json.clearGeneration).toBe(snapshot.clearGeneration);
    expect(json.events.map(({ id }: { id: string }) => id)).toEqual([admitted.id]);
    await expect(failures).toHaveCount(1);

    // An event page with only ordinary successful runs must still advance.
    await db.prisma.$transaction(async (tx) => {
      const runs = await tx.run.createManyAndReturn({
        data: Array.from({ length: 61 }, () => ({
          ...scope,
          taskId: lastRun.taskId,
          trigger: "user",
          status: "completed",
          completedAt: new Date(),
        })),
        select: { id: true },
      });
      for (const { id } of runs) {
        await appendEventInTransaction(tx, {
          spaceId: scope.spaceId,
          threadId,
          botId,
          runId: id,
          type: "run.completed",
          payload: {},
        });
      }
    });
    type HistoryPage = { events: { id: string }[]; olderRunCursor: number | null };
    const firstPage = await rpc<HistoryPage>(page, "holdings/timeline", {
      botId,
      conversation: {},
    });
    expect(firstPage.events).toHaveLength(0);
    expect(firstPage.olderRunCursor).toBeGreaterThan(clear.clearEventSeq);
    const earlierPage = await rpc<HistoryPage>(page, "holdings/timeline", {
      botId,
      conversation: {
        before: { cursor: firstPage.olderRunCursor, clearEventSeq: clear.clearEventSeq },
      },
    });
    expect(earlierPage.olderRunCursor).toBeNull();
    expect(earlierPage.events.map(({ id }) => id)).toEqual([admitted.id]);
    await page.reload();
    await expect(loadEarlier).toBeVisible();
    await expect(failures).toHaveCount(0);
    await loadEarlier.click();
    await expect(failures).toHaveCount(1);
    await expect(loadEarlier).toHaveCount(0);

    // The external provider's status updates arrive with the regular holding refresh.
    const url = "https://github.com/fixture-owner/fixture-repo/pull/42";
    let pullRequest: HoldingPullRequest = { url, number: 42, status: "checks_running" };
    const prLink = progress.getByRole("link", { name: /^PR #42/ });
    await expect(prLink).toHaveCount(0);
    await page.route("**/rpc/holdings/list", async (route) => {
      const response = await route.fetch();
      const { json } = (await response.json()) as { json: HoldingListItem[] };
      const items = json.map((row) => (row.id === item.id ? { ...row, pullRequest } : row));
      await route.fulfill({ response, json: { json: items } });
    });
    for (const [status, label] of [
      ["checks_running", "checks running"],
      ["checks_failed", "checks failed"],
      ["checks_passed", "checks passed"],
      ["merged", "merged"],
    ] as const) {
      pullRequest = { ...pullRequest, status };
      await page.clock.fastForward(15_001);
      await expect(prLink).toHaveAttribute("href", url);
      await expect(prLink.getByText(label, { exact: true })).toBeVisible();
      if (status === "checks_failed") {
        await captureScreenshot(page, testInfo, "bot-timeline-progress-pr-failed");
      }
    }
    await captureScreenshot(page, testInfo, "bot-timeline-progress-pr-merged");
    await page.unroute("**/rpc/holdings/list");
    await db.prisma.scratchpadItem.updateMany({
      where: { id: { in: [item.id, followUpItem.id] } },
      data: { status: "done" },
    });
    await page.clock.fastForward(15_001);
    await expect(progress.getByText("Done", { exact: true })).toHaveCount(2);
    await page.clock.fastForward(5_001);
    await expect(progress).toHaveCount(0);

    // A completion reserves a card slot until it fades. The displaced work
    // must still be available in the narrow On hand list.
    const followUps = await db.prisma.scratchpadItem.createManyAndReturn({
      data: Array.from({ length: 4 }, (_, index) => ({
        ...scope,
        title: `Follow-up ${index + 1}`,
        updatedAt: at(55 + index),
      })),
    });
    await db.prisma.t3ThreadBinding.createMany({
      data: followUps.map(({ id }) => ({
        ...scope,
        holdingId: id,
        serverId: "fixture-server",
        environmentId: "fixture-environment",
        t3ThreadId: `fixture-${id}`,
        title: "Fixture review",
        status: "completed",
        watching: false,
        nextCheckAt: null,
      })),
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    const onHand = page.getByRole("button", { name: /^On hand/ });
    if ((await onHand.getAttribute("aria-expanded")) !== "true") await onHand.click();
    await page.clock.fastForward(15_001);
    await expect(progress.getByRole("button", { name: "Follow-up 4", exact: true })).toBeVisible();
    const displaced = panel.getByRole("button", { name: /^Follow-up 1\b/ });
    await expect(displaced).toBeVisible();
    await db.prisma.scratchpadItem.update({
      where: { id: followUps.find(({ title }) => title === "Follow-up 4")!.id },
      data: { status: "done" },
    });
    await page.clock.fastForward(15_001);
    await expect(progress.getByText("Done", { exact: true })).toBeVisible();
    await expect(progress.getByRole("button", { name: "Follow-up 1", exact: true })).toHaveCount(0);
    await expect(displaced).toBeVisible();
    await page.clock.fastForward(5_001);
    await expect(progress.getByRole("button", { name: "Follow-up 1", exact: true })).toBeVisible();
    await expect(displaced).toHaveCount(1);

    // Two finishing notes may leave one active slot. The owner question keeps that slot.
    const { noteIds, taskId } = await db.prisma.$transaction(async (tx) => {
      await tx.scratchpadItem.updateMany({
        where: { id: { in: followUps.map(({ id }) => id) } },
        data: { status: "parked" },
      });
      const waiting = await tx.scratchpadItem.create({
        data: { ...scope, title: "Choose the rollout window", updatedAt: at(68) },
      });
      const task = await tx.task.create({
        data: { ...scope, prompt: waiting.title, status: "running" },
      });
      await tx.run.create({
        data: {
          ...scope,
          taskId: task.id,
          holdingId: waiting.id,
          status: "waiting_input",
          trigger: "user",
        },
      });
      const notes = await tx.scratchpadItem.createManyAndReturn({
        data: [1, 2].map((number) => ({
          ...scope,
          title: `Review note ${number}`,
          stageNote: `Checking follow-up ${number}.`,
          updatedAt: at(68 + number),
        })),
      });
      return { noteIds: notes.map(({ id }) => id), taskId: task.id };
    });
    await page.clock.fastForward(15_001);
    const ownerQuestion = progress.getByRole("button", { name: "Waiting on you", exact: true });
    await expect(ownerQuestion).toBeVisible();
    await expect(progress.getByRole("button", { name: /^Review note/ })).toHaveCount(2);
    await db.prisma.$transaction(async (tx) => {
      await tx.scratchpadItem.updateMany({
        where: { id: { in: noteIds } },
        data: { status: "done" },
      });
      const running = await tx.scratchpadItem.create({
        data: { ...scope, title: "Prepare the rollout", updatedAt: at(71) },
      });
      await tx.run.create({
        data: { ...scope, taskId, holdingId: running.id, status: "running", trigger: "user" },
      });
    });
    await page.clock.fastForward(15_001);
    await expect(progress.getByText("Done", { exact: true })).toHaveCount(2);
    await expect(ownerQuestion).toBeVisible();
  } finally {
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});
