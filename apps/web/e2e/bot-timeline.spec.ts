import { expect, test } from "@playwright/test";
import type { Bot, MessageBlock, ThreadSnapshot } from "@rakazo/contracts";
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

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await signup(page, `timeline-${Date.now()}@example.test`, "password12", "Timeline Review");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const bot = await rpc<Bot>(page, "bots/update", { botId, name: "Vera", title: "Engineering" });
  const peerId = await createNamedBot(page, "Chief");
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const [
    { appendEventInTransaction, createDb, createThreadEvents, createThreadMessageInTransaction },
    { PostgresRealtimeFanout },
  ] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/adapters/src/realtime"),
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
    const base = new Date();
    base.setUTCHours(13, 0, 0, 0);
    const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000);
    const title = "Review checkout retry";
    const { item, lastRun, firstSend, firstText, lastText, failure, secondSend, thirdSend } =
      await db.prisma.$transaction(async (tx) => {
        const item = await tx.scratchpadItem.create({
          data: { ...scope, title, createdAt: at(0), planRequired: false },
        });
        const task = await tx.task.create({
          data: { ...scope, prompt: title, status: "running" },
        });
        const run = (start: number, status: string, end?: number) =>
          tx.run.create({
            data: {
              ...scope,
              taskId: task.id,
              holdingId: item.id,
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
        const sent = (intent: "request" | "fyi"): MessageBlock => ({
          kind: "bot_message_sent",
          toBotId: peerId,
          toBotName: "Chief",
          text: "Private exchange body in the side panel.",
          intent,
          deliveryStatus: "waiting_peer",
        });
        const firstRun = await run(1, "completed", 20);
        const firstSend = await add(1, "bot", [sent("request")], firstRun.id);
        const firstText = await add(
          2,
          "bot",
          [{ kind: "text", text: "I checked the checkout retry." }],
          firstRun.id,
        );
        await add(18, "user", [
          {
            kind: "bot_message_received",
            fromBotId: peerId,
            fromBotName: "Chief",
            text: "The retry now stops after checkout completes.",
          },
        ]);
        const lastText = await add(
          19,
          "bot",
          [{ kind: "text", text: "The checkout retry is ready for review." }],
          firstRun.id,
        );
        const secondRun = await run(22, "completed", 24);
        const secondSend = await add(22, "bot", [sent("request")], secondRun.id);
        await add(
          23,
          "bot",
          [{ kind: "text", text: "I asked Chief to watch the next run." }],
          secondRun.id,
        );
        const failure = await run(25, "failed", 26);
        const updateRun = await run(27, "completed", 28);
        const thirdSend = await add(27, "bot", [sent("fyi")], updateRun.id);
        const lastRun = await run(29, "running");
        return { item, lastRun, firstSend, firstText, lastText, failure, secondSend, thirdSend };
      });

    await page.goto(`/app/${botId}`);
    const transcript = page.getByTestId("transcript");
    const row = (id: string) => transcript.locator(`[data-message-id="${id}"]`);
    const chip = (id: string) => row(id).getByTestId("peer-receipt-chip");
    await expect(row(lastText.id)).toBeVisible();
    await expect(chip(secondSend.id)).toBeVisible();

    await expect(chip(firstSend.id)).toHaveAccessibleName("Messaged Chief. Replied 13:18");
    await expect(chip(secondSend.id)).toHaveAccessibleName("Messaged Chief. Waiting for reply");
    await expect(chip(thirdSend.id)).toHaveAccessibleName("Messaged Chief. Done");
    await expect(row(firstText.id).getByTestId("message-speaker")).toHaveCount(1);
    await expect(row(lastText.id).getByTestId("message-speaker")).toHaveCount(0);
    await expect(
      transcript.locator(
        `[data-message-id="${firstText.id}"] + [data-message-id="${lastText.id}"] + [data-message-id="${firstSend.id}"]`,
      ),
    ).toHaveCount(1);
    await expect(
      transcript.locator(`[data-testid="time-separator"] + [data-message-id="${firstText.id}"]`),
    ).toHaveCount(1);
    await expect(transcript.getByRole("button", { name: title, exact: true })).toHaveCount(1);
    await expect(transcript.getByText(`Working on ${title}`, { exact: true })).toBeVisible();
    const failed = transcript.getByText("Run failed", { exact: true });
    await expect(failed).toBeVisible();
    await expect(failed.locator("..").locator("time")).toHaveAttribute(
      "datetime",
      failure.completedAt!.toISOString(),
    );
    await expect(transcript.getByText(/Worked for|Woke as planned/)).toHaveCount(0);
    await expect(transcript.getByText("Private exchange body in the side panel.")).toHaveCount(0);
    await captureScreenshot(page, testInfo, "bot-timeline-working");

    await chip(secondSend.id).click();
    await expect(page.getByTestId("peer-conversation-view")).toBeVisible();
    await captureScreenshot(page, testInfo, "bot-timeline-peer-panel");
    await chip(secondSend.id).click();

    await transcript.getByRole("button", { name: title, exact: true }).click();
    const panel = page.getByTestId("side-panel");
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
    await expect(transcript.getByText(replyText, { exact: true })).toBeVisible();
    await expect(failed).toBeVisible();
    await captureScreenshot(page, testInfo, "bot-timeline-replied");
  } finally {
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});
