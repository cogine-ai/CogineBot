import type { Page, Request } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  DelegatedApproval,
  MessageBlock,
  RunsListOutput,
  ThreadMessagePage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

test("the dispatch chat approves the executing Bot's original action", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 840 });
  await signup(page, `delegated-${Date.now()}@example.test`, "password12", "Approval fixture");
  await completeOnboarding(page);
  const source = activeBotId(page);
  const worker = await rpc<{ id: string }>(page, "bots/create", {
    name: "Reviewer",
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: false,
  });
  await rpc(page, "approvalRules/set", {
    effect: "require_approval",
    matchKind: "connector",
    matchValue: "destination.write",
  });
  await rpc(page, "threads/send", {
    botId: source,
    text: "message the bot named Reviewer saying write this to the destination crm",
  });
  const card = page.getByTestId("delegated-approval");
  await expect(card.getByRole("button", { name: "Allow once" })).toBeVisible({ timeout: 35_000 });
  await expect(page.getByRole("button", { name: "Bot messages", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(page.getByTestId("transcript").getByTestId("peer-receipt-chip")).toHaveCount(0);
  await expect(card.getByText("Reviewer", { exact: true })).toBeVisible();
  const dispatch = card.locator("xpath=ancestor::*[@data-message-id][1]");
  const dispatchMessageId = (await dispatch.getAttribute("data-message-id"))!;
  const [pending] = await rpc<DelegatedApproval[]>(page, "threads/delegatedApprovals", {
    botId: source,
    dispatchMessageIds: [dispatchMessageId],
  });
  expect(pending).toMatchObject({ state: "pending", botId: worker.id });
  const workerThread = await rpc<ThreadSnapshot>(page, "threads/get", { botId: worker.id });
  const ask = workerThread.messages.find((message) => message.id === pending?.messageId);
  expect(ask?.blocks).toContainEqual(pending?.block);
  const receipt = card.getByRole("link", { name: "View result" });
  await expect(receipt).toHaveCount(0);
  await captureScreenshot(page, testInfo, "delegated-approval-pending");
  await card.getByRole("button", { name: "Allow once" }).click();
  await expect(card.getByText("Allowed once", { exact: true })).toBeVisible();
  await expect(receipt).toHaveAttribute("href", /^https:\/\/example\.test\/records\/rec-\d+$/, {
    timeout: 35_000,
  });
  await expect(
    page
      .getByTestId("transcript")
      .getByText(
        "Here's what Reviewer found: writing the record through the connected destination.",
        {
          exact: true,
        },
      ),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Allow once" })).toHaveCount(0);
  expect(activeBotId(page)).toBe(source);
  await expect(
    rpc(page, "threads/answer", {
      botId: worker.id,
      runId: pending!.runId,
      messageId: pending!.messageId,
      answer: "allow",
    }),
  ).resolves.toEqual({ ok: true });
  await captureScreenshot(page, testInfo, "delegated-approval-receipt");
  await page.reload();
  await expect(receipt).toBeVisible();
  await expect(card.getByRole("button", { name: "Allow once" })).toHaveCount(0);
  const [settled] = await rpc<DelegatedApproval[]>(page, "threads/delegatedApprovals", {
    botId: source,
    dispatchMessageIds: [dispatchMessageId],
  });
  expect(settled).toMatchObject({
    runId: pending?.runId,
    effectId: pending?.effectId,
    state: "succeeded",
  });
});

test("peer sources open a live exchange inside the same chat shell", async ({ page }, testInfo) => {
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  const stamp = Date.now();
  await signup(page, `peer-msg-${stamp}@rakazo.test`, "password12", "Peer Msg");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const chiefId = activeBotId(page);
  await rpc(page, "bots/create", {
    name: "Researcher",
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: true,
  });
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Message Chief" })).toBeVisible();

  const composer = page.getByRole("combobox", { name: "Message Chief" });
  await composer.fill("message the bot named Researcher saying peer-exchange-alpha");
  await composer.press("Enter");
  await expect(page.getByText("messaging that bot now.").first()).toBeVisible({
    timeout: 60_000,
  });

  await expect
    .poll(
      async () => {
        const history = await rpc<{
          messages: Array<{ blocks: Array<{ kind: string; text?: string }> }>;
        }>(page, "threads/messages", { botId: chiefId, includePeerRuns: true });
        const peerTexts = history.messages.flatMap((message) =>
          message.blocks
            .filter(
              (block) => block.kind === "bot_message_sent" || block.kind === "bot_message_received",
            )
            .map((block) => block.text ?? ""),
        );
        return peerTexts.some((text) => text.includes("peer-exchange-alpha"));
      },
      { timeout: 60_000 },
    )
    .toBe(true);

  await expect(page.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Bot messages", exact: true }).click();

  const transcript = page.getByTestId("transcript");
  const chip = transcript
    .getByTestId("peer-receipt-chip")
    .filter({ hasText: "Researcher" })
    .first();
  await expect(chip).toBeVisible({ timeout: 30_000 });
  await expect(chip.getByText(/Messaged|Message from/)).toBeVisible();
  await expect(chip).toHaveAccessibleName(/Messaged Researcher|Message from Researcher/);
  await expect(chip.locator(".rakazo-bot-avatar")).toBeVisible();
  await expect(chip).not.toContainText("{peer}");
  // User bubble still contains the phrase; peer body must not appear outside the chip.
  await expect(chip).not.toContainText("peer-exchange-alpha");
  await expect(transcript.getByText("peer-exchange-alpha")).toHaveCount(1);
  const assertChipLeftAligned = async () => {
    const columnBox = await transcript.getByTestId("conversation-column").boundingBox();
    const chipBox = await chip.boundingBox();
    expect(columnBox).not.toBeNull();
    expect(chipBox).not.toBeNull();
    // Source events follow the left Bot bubble lane inside the centered chat column.
    expect(Math.abs(chipBox!.x - columnBox!.x - 32)).toBeLessThanOrEqual(2);
    expect(chipBox!.width).toBeLessThan(columnBox!.width * 0.75);
  };

  await assertChipLeftAligned();
  await expect(composer).toBeVisible();
  await captureScreenshot(page, testInfo, "peer-chip-desktop");

  // The automatic alpha return creates another Chief run. The scripted test
  // executor does not claim steering, so finish that exact exchange before
  // sending the tail/stop/beta sequence used to exercise the live peer view.
  await expect
    .poll(
      async () => {
        const history = await rpc<ThreadMessagePage>(page, "threads/messages", {
          botId: chiefId,
          includePeerRuns: true,
        });
        const outbound = history.messages.find((message) =>
          message.blocks.some(
            (block) =>
              block.kind === "bot_message_sent" &&
              block.toBotName === "Researcher" &&
              block.text === "peer-exchange-alpha",
          ),
        );
        const returned =
          outbound &&
          history.messages.find(
            (message) =>
              message.replyToMessageId === outbound.id &&
              message.blocks.some(
                (block) =>
                  block.kind === "bot_message_received" &&
                  block.fromBotName === "Researcher" &&
                  block.intent === "result",
              ),
          );
        if (!returned?.runId) return false;
        const [runs, snapshot] = await Promise.all([
          rpc<RunsListOutput>(page, "runs/list", { filter: "recent" }),
          rpc<ThreadSnapshot>(page, "threads/get", { botId: chiefId }),
        ]);
        return (
          runs.runs.some((run) => run.runId === returned.runId && run.status === "completed") &&
          !(snapshot.activeRuns ?? []).some((run) => run.botId === chiefId)
        );
      },
      { timeout: 60_000, message: "the exact alpha return must finish before another Chief input" },
    )
    .toBe(true);

  // Put the source event above a real stored tail so returning from peer chat
  // must restore a reading position, rather than trivially restoring scroll 0.
  const tailMarker = `peer-reading-tail-${stamp}`;
  await rpc(page, "threads/send", {
    botId: chiefId,
    text: `${tailMarker}\n${"Leave room for another quiet thought.\n".repeat(40)}`,
    clientNonce: tailMarker,
  });
  await rpc(page, "threads/stop", { botId: chiefId });
  await expect(
    transcript.getByTestId("message-user-bubble").filter({ hasText: tailMarker }),
  ).toBeVisible();
  await chip.scrollIntoViewIfNeeded();
  await chip.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await expect
    .poll(() =>
      transcript.evaluate(
        (element) => element.scrollTop + element.clientHeight < element.scrollHeight - 40,
      ),
    )
    .toBe(true);
  await composer.fill("Keep this thought while I read their exchange.");
  const parentScrollTop = await transcript.evaluate((element) => element.scrollTop);
  await chip.click();
  const view = page.getByTestId("peer-conversation-view");
  await expect(view).toBeVisible();
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await expect(view.getByRole("heading", { name: /Chief.*Researcher/ })).toBeVisible();
  await expect(
    view.getByTestId("peer-conversation-header").locator(".rakazo-bot-avatar"),
  ).toHaveCount(2);
  await expect(view.getByRole("dialog")).toHaveCount(0);
  await expect(view.getByText("This chat is view-only")).toHaveCount(0);
  await expect(view.getByRole("button", { name: "Close panel", exact: true })).toHaveCount(1);
  await expect(composer).toBeEditable();
  await expect(view.getByText("peer-exchange-alpha").first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(view.getByRole("textbox")).toHaveCount(0);
  await expect(view.getByText("Loading messages…", { exact: true })).toHaveCount(0);
  const peerTranscript = view.getByTestId("peer-conversation-transcript");
  await peerTranscript.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(() =>
      peerTranscript.evaluate(
        (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
      ),
    )
    .toBe(true);
  // A real second peer run must appear through the existing live subscription,
  // without reopening this view or reloading the page.
  await rpc(page, "threads/send", {
    botId: chiefId,
    text: "message the bot named Researcher saying peer-exchange-beta",
    clientNonce: `peer-live-${stamp}`,
  });
  await expect(peerTranscript.getByText("peer-exchange-beta", { exact: true }).first()).toBeVisible(
    {
      timeout: 60_000,
    },
  );
  await expect(peerTranscript.locator(".rakazo-bot-avatar").first()).toBeVisible();
  await captureScreenshot(page, testInfo, "peer-same-shell-live");

  await view.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect(composer).toHaveValue("Keep this thought while I read their exchange.");
  await expect
    .poll(() => transcript.evaluate((element) => element.scrollTop))
    .toBe(parentScrollTop);
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await captureScreenshot(page, testInfo, "peer-return-keeps-draft");
  await chip.click();
  await expect(view).toBeVisible();
  await transcript.hover();
  await page.mouse.wheel(0, 480);
  await expect
    .poll(() => transcript.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(parentScrollTop + 100);
  await view.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect
    .poll(() => transcript.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(parentScrollTop + 100);
  expect(browserErrors).toEqual([]);
});

test("group peer sources combine stored group sends and live direct replies without losing the group draft", async ({
  page,
}, testInfo) => {
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  const stamp = Date.now();
  await signup(page, `group-peer-${stamp}@rakazo.test`, "password12", "Group Peer");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);
  const researcher = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    title: "",
    description: "",
    computerMode: "team",
    notifyOnFinish: true,
  });
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Companion group",
    botIds: [chiefId, researcher.id],
  });
  await page.goto(`/app/g/${group.id}`);
  const groupUrl = page.url();
  const composer = page.getByRole("combobox", { name: "Message Companion group" });
  await expect(composer).toBeVisible();

  type Receipt = { key: string; id: string; text: string; seq: number };
  const readReceipt = async (
    target: { botId: string } | { groupId: string },
    direction: "sent" | "received",
    text?: string,
    excludedIds: Set<string> = new Set(),
  ): Promise<Receipt | undefined> => {
    const history = await rpc<ThreadMessagePage>(page, "threads/messages", {
      ...target,
      includePeerRuns: true,
    });
    for (const message of history.messages) {
      if (excludedIds.has(message.id)) continue;
      for (const [index, block] of message.blocks.entries()) {
        const matches =
          direction === "sent"
            ? block.kind === "bot_message_sent" &&
              block.toBotId === researcher.id &&
              message.botId === chiefId
            : block.kind === "bot_message_received" && block.fromBotId === researcher.id;
        if (
          matches &&
          (block.kind === "bot_message_sent" || block.kind === "bot_message_received") &&
          (text === undefined || block.text === text)
        ) {
          return {
            key: `${message.threadId}:${message.id}:${index}`,
            id: message.id,
            text: block.text,
            seq: message.seq,
          };
        }
      }
    }
    return undefined;
  };
  const sendGroupRequest = (marker: string) =>
    rpc(page, "threads/send", {
      groupId: group.id,
      text: `message the bot named Researcher saying ${marker}`,
      mentions: [{ kind: "bot", id: chiefId }],
      clientNonce: marker,
    });
  const alpha = `group-peer-alpha-${stamp}`;
  await sendGroupRequest(alpha);
  let firstSend: Receipt | undefined;
  let firstReply: Receipt | undefined;
  await expect
    .poll(
      async () => {
        firstSend = await readReceipt({ groupId: group.id }, "sent", alpha);
        return Boolean(firstSend);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect
    .poll(
      async () => {
        firstReply = await readReceipt({ botId: chiefId }, "received");
        return Boolean(firstReply);
      },
      { timeout: 60_000 },
    )
    .toBe(true);

  const transcript = page.getByTestId("transcript");
  const chip = transcript
    .getByTestId("peer-receipt-chip")
    .filter({ hasText: "Researcher" })
    .first();
  // The reply returns to Chief's direct chat; the group receipt still reports it.
  await expect(chip).toHaveAccessibleName(/^Messaged Researcher\. Replied \d{1,2}:\d{2}/);
  await composer.fill("Keep this group thought while I read their exchange.");
  const originSubscription = page.waitForRequest(
    (request) =>
      request.url().includes("/rpc/threads/subscribe") &&
      Boolean(request.postData()?.includes(chiefId)),
  );
  await chip.click();
  await originSubscription;
  const view = page.getByTestId("peer-conversation-view");
  const peerTranscript = view.getByTestId("peer-conversation-transcript");
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(groupUrl);
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await expect(view.getByRole("heading", { name: /Chief.*Researcher/ })).toBeVisible();
  await expect(
    view.getByTestId("peer-conversation-header").locator(".rakazo-bot-avatar"),
  ).toHaveCount(2);
  await expect(view.getByRole("dialog")).toHaveCount(0);
  await expect(view.getByRole("textbox")).toHaveCount(0);
  await expect(view.getByText("This chat is view-only")).toHaveCount(0);
  await expect(composer).toBeEditable();
  await expect(peerTranscript.locator(`[data-peer-message-id="${firstSend!.key}"]`)).toContainText(
    alpha,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${firstReply!.key}"]`)).toContainText(
    firstReply!.text,
  );
  await captureScreenshot(page, testInfo, "group-peer-stored-history");

  // The next outbound is stored in the group, while its asynchronous return is
  // stored in Chief's direct thread. Both must update this already-open view.
  const beta = `group-peer-beta-${stamp}`;
  const previousReplyIds = new Set([firstReply!.id]);
  await sendGroupRequest(beta);
  let nextSend: Receipt | undefined;
  let nextReply: Receipt | undefined;
  await expect
    .poll(
      async () => {
        nextSend = await readReceipt({ groupId: group.id }, "sent", beta);
        return Boolean(nextSend);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect
    .poll(
      async () => {
        nextReply = await readReceipt({ botId: chiefId }, "received", undefined, previousReplyIds);
        return Boolean(nextReply);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextSend!.key}"]`)).toHaveCount(1);
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextSend!.key}"]`)).toContainText(
    beta,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextReply!.key}"]`)).toHaveCount(1);
  const nextChip = groupReceipt(page, nextSend!.id);
  await expect(nextChip).toHaveAccessibleName(/^Messaged Researcher\. Replied /);
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextReply!.key}"]`)).toContainText(
    nextReply!.text,
  );
  await expect(
    peerTranscript
      .locator(`[data-peer-message-id="${nextReply!.key}"]`)
      .getByText("Researcher", { exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(groupUrl);
  await captureScreenshot(page, testInfo, "group-peer-live-direct-return");

  await rpc(page, "threads/clear", { botId: chiefId });
  const cleared = await rpc<ThreadSnapshot>(page, "threads/get", { botId: chiefId });
  await expect(chip).not.toHaveAccessibleName(/Replied/);
  await expect(nextChip).not.toHaveAccessibleName(/Replied/);
  await expect(peerTranscript.locator(`[data-peer-message-id="${firstReply!.key}"]`)).toHaveCount(
    0,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextReply!.key}"]`)).toHaveCount(0);
  await expect(peerTranscript.locator(`[data-peer-message-id="${firstSend!.key}"]`)).toContainText(
    alpha,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextSend!.key}"]`)).toContainText(
    beta,
  );
  // Clearing one direct conversation leaves its group's requests in this view.
  // Current APIs keep message sequences independent from the clear event cursor.
  const gamma = `group-peer-after-clear-${stamp}`;
  await sendGroupRequest(gamma);
  let freshReply: Receipt | undefined;
  await expect
    .poll(
      async () => {
        freshReply = await readReceipt({ botId: chiefId }, "received");
        return Boolean(freshReply);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  expect(freshReply!.seq).toBeLessThan(cleared.cursor);
  await expect(peerTranscript.locator(`[data-peer-message-id="${freshReply!.key}"]`)).toContainText(
    freshReply!.text,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${firstReply!.key}"]`)).toHaveCount(
    0,
  );
  await expect(peerTranscript.locator(`[data-peer-message-id="${nextReply!.key}"]`)).toHaveCount(0);
  await captureScreenshot(page, testInfo, "group-peer-live-after-direct-clear");

  await view.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect(composer).toHaveValue("Keep this group thought while I read their exchange.");
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await captureScreenshot(page, testInfo, "group-peer-return-keeps-draft");
  expect(browserErrors).toEqual([]);
});

async function openPeerFixtureDatabase() {
  const databaseUrl = process.env.DATABASE_URL;
  const databaseName = process.env.VERIFY_ISOLATED_DATABASE;
  if (!databaseUrl || !databaseName) throw new Error("Requires the isolated E2E database");
  const connection = new URL(databaseUrl);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname) ||
    connection.pathname !== `/${databaseName}` ||
    connection.search
  ) {
    throw new Error("Refusing to seed a non-isolated E2E database");
  }
  const { createDb, createThreadMessageInTransaction } = await import(
    "../../../packages/db/src/index"
  );
  const db = createDb(databaseUrl, { poolMax: 1 });
  return { db, createThreadMessageInTransaction };
}

const storedGroupReply = "I checked the order and confirmed the total.";

async function seedGroupReplyHistory({
  groupThreadId,
  directThreadId,
  botId,
  peerId,
  peerName = "Researcher",
  newerMessages,
  hasReply,
  hasOlderReply = false,
}: {
  groupThreadId: string;
  directThreadId: string;
  botId: string;
  peerId: string;
  peerName?: string;
  newerMessages: number;
  hasReply: boolean;
  hasOlderReply?: boolean;
}) {
  const { db, createThreadMessageInTransaction } = await openPeerFixtureDatabase();
  try {
    return await db.prisma.$transaction(async (tx) => {
      const send = (text: string) =>
        createThreadMessageInTransaction(tx, {
          threadId: groupThreadId,
          botId,
          role: "bot",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: peerId,
              toBotName: peerName,
              text,
              deliveryStatus: "completed",
            },
          ],
        });
      const receive = (replyToMessageId: string | undefined, text: string) =>
        createThreadMessageInTransaction(tx, {
          threadId: directThreadId,
          role: "user",
          replyToMessageId,
          blocks: [
            { kind: "bot_message_received", fromBotId: peerId, fromBotName: peerName, text },
          ],
        });
      if (hasOlderReply) {
        const olderSend = await send("Please check the previous order.");
        await receive(olderSend.id, "I checked the previous order.");
        await receive(undefined, "Legacy reply without a request reference.");
      }
      const currentSend = await send("Please check the order total.");
      const reply = hasReply ? await receive(currentSend.id, storedGroupReply) : undefined;
      const { nextMessageSeq } = await tx.thread.update({
        where: { id: directThreadId },
        data: { nextMessageSeq: { increment: newerMessages } },
        select: { nextMessageSeq: true },
      });
      await tx.message.createMany({
        data: Array.from({ length: newerMessages }, (_, index) => ({
          threadId: directThreadId,
          botId,
          role: "bot",
          seq: nextMessageSeq - newerMessages + index,
          blocks: [{ kind: "text", text: `Unrelated note ${index + 1}.` }],
        })),
      });
      return { sendId: currentSend.id, repliedAt: reply?.createdAt.toISOString() };
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

async function setupGroupReplyHistory(page: Page, label: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signup(
    page,
    `group-history-${label}-${Date.now()}@rakazo.test`,
    "password12",
    "Group History",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const directUrl = page.url();
  const peer = await rpc<{ id: string }>(page, "bots/create", { name: "Researcher" });
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Order review",
    botIds: [botId, peer.id],
  });
  const { threadId: directThreadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  const { threadId: groupThreadId } = await rpc<ThreadSnapshot>(page, "threads/get", {
    groupId: group.id,
  });
  return { botId, peerId: peer.id, directUrl, directThreadId, groupThreadId, groupId: group.id };
}

function groupReceipt(page: Page, messageId: string) {
  return page
    .getByTestId("transcript")
    .locator(`[data-message-id="${messageId}"]`)
    .getByTestId("peer-receipt-chip");
}

for (const { label, newerMessages, hasReply, hasOlderReply } of [
  { label: "first-page reply", newerMessages: 99, hasReply: true },
  { label: "second-page reply", newerMessages: 100, hasReply: true },
  { label: "no reply", newerMessages: 101, hasReply: false },
  {
    label: "second-page reply to a previous request",
    newerMessages: 100,
    hasReply: false,
    hasOlderReply: true,
  },
]) {
  test(`group peer receipt after reopening with ${label}`, async ({ page }, testInfo) => {
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    const fixture = await setupGroupReplyHistory(page, String(newerMessages));
    const { botId, peerId, directUrl, groupId } = fixture;
    const { sendId, repliedAt } = await seedGroupReplyHistory({
      ...fixture,
      newerMessages,
      hasReply,
      hasOlderReply,
    });
    const firstPage = await rpc<ThreadMessagePage>(page, "threads/messages", {
      botId,
      includePeerReceipts: true,
    });
    const containsReply = (history: ThreadMessagePage) =>
      history.messages.some((message) =>
        message.blocks.some(
          (block) => block.kind === "bot_message_received" && block.fromBotId === peerId,
        ),
      );
    expect(containsReply(firstPage)).toBe(hasReply && newerMessages === 99);
    if (newerMessages >= 100) {
      expect(firstPage.olderCursor).not.toBeNull();
      const secondPage = await rpc<ThreadMessagePage>(page, "threads/messages", {
        botId,
        before: firstPage.olderCursor,
        includePeerReceipts: true,
      });
      expect(containsReply(secondPage)).toBe(hasReply || Boolean(hasOlderReply));
    }
    const groupUrl = `/app/g/${groupId}`;
    const chip = groupReceipt(page, sendId);
    const view = page.getByTestId("peer-conversation-view");
    await page.goto(groupUrl);
    await expect(chip).toBeVisible();
    await page.goto(directUrl);
    const lookup = page.waitForResponse(
      (response) => response.url().endsWith("/rpc/threads/groupPeerReplies") && response.ok(),
    );
    await page
      .getByTestId("bots-sidebar")
      .getByRole("link", { name: "Order review", exact: true })
      .click();
    await expect(page).toHaveURL(groupUrl);
    await lookup;
    await expect(view).toHaveCount(0);
    if (hasOlderReply) {
      await expect(
        page.getByTestId("transcript").getByTestId("peer-receipt-chip").first(),
      ).toHaveAccessibleName(/^Messaged Researcher\. Replied /);
    }
    const time =
      repliedAt &&
      (await page.evaluate(
        (date) =>
          new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(
            new Date(date),
          ),
        repliedAt,
      ));
    const status = time ? `Replied ${time}` : "Done";
    await expect(chip).toHaveAccessibleName(`Messaged Researcher. ${status}`);
    const evidenceName = hasOlderReply ? "previous-reply" : newerMessages;
    await captureScreenshot(page, testInfo, `group-reopen-${evidenceName}-entry`);

    await chip.click();
    const transcript = view.getByTestId("peer-conversation-transcript");
    await expect(transcript.getByText("Please check the order total.")).toBeVisible();
    await expect(transcript.getByText(storedGroupReply, { exact: true })).toHaveCount(
      hasReply ? 1 : 0,
    );
    await expect(chip).toHaveAccessibleName(`Messaged Researcher. ${status}`);
    await captureScreenshot(page, testInfo, `group-reopen-${evidenceName}-panel`);
    expect(browserErrors).toEqual([]);
  });
}

test("a group receipt finds a linked reply behind 10,000 direct messages without reading direct pages", async ({
  page,
}, testInfo) => {
  const fixture = await setupGroupReplyHistory(page, "long");
  const { sendId } = await seedGroupReplyHistory({
    ...fixture,
    newerMessages: 10_000,
    hasReply: true,
  });
  const lookupRequests: unknown[] = [];
  const directPageRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/threads/groupPeerReplies"))
      lookupRequests.push(request.postDataJSON());
    if (
      request.url().endsWith("/rpc/threads/messages") &&
      request.postDataJSON()?.json?.botId === fixture.botId
    )
      directPageRequests.push(request);
  });
  await page.goto(`/app/g/${fixture.groupId}`);
  await expect(groupReceipt(page, sendId)).toHaveAccessibleName(/^Messaged Researcher\. Replied /);
  expect(lookupRequests).toEqual([
    { json: { groupId: fixture.groupId, botId: fixture.botId, messageIds: [sendId] } },
  ]);
  expect(directPageRequests).toHaveLength(0);
  await captureScreenshot(page, testInfo, "group-reopen-long-history-entry");
  // The source must actually belong to the specified group and author.
  expect(
    await rpc(page, "threads/groupPeerReplies", {
      groupId: fixture.groupId,
      botId: fixture.peerId,
      messageIds: [sendId],
    }),
  ).toEqual([]);
  const otherGroup = await rpc<{ id: string }>(page, "groups/create", {
    name: "Other group",
    botIds: [fixture.botId, fixture.peerId],
  });
  expect(
    await rpc(page, "threads/groupPeerReplies", {
      groupId: otherGroup.id,
      botId: fixture.botId,
      messageIds: [sendId],
    }),
  ).toEqual([]);
});

test("two group receipt senders share one open stream and the direct chat keeps its subscription", async ({
  page,
}, testInfo) => {
  const fixture = await setupGroupReplyHistory(page, "shared-stream");
  const { threadId: peerThreadId } = await rpc<ThreadSnapshot>(page, "threads/get", {
    botId: fixture.peerId,
  });
  const first = await seedGroupReplyHistory({ ...fixture, newerMessages: 1, hasReply: true });
  const second = await seedGroupReplyHistory({
    ...fixture,
    botId: fixture.peerId,
    peerId: fixture.botId,
    peerName: "Chief",
    directThreadId: peerThreadId,
    newerMessages: 1,
    hasReply: true,
  });
  const active = new Set<Request>();
  const groupReceiptStream = (request: Request) =>
    request.url().endsWith("/rpc/threads/subscribeGroupPeerReplies");
  page.on("request", (request) => {
    if (groupReceiptStream(request)) active.add(request);
  });
  page.on("requestfinished", (request) => active.delete(request));
  page.on("requestfailed", (request) => active.delete(request));
  const shared = page.waitForResponse((response) => {
    const request = response.request();
    if (!groupReceiptStream(request)) return false;
    const botIds = request
      .postDataJSON()
      ?.json?.sources?.map(({ botId }: { botId: string }) => botId);
    return (
      botIds?.length === 2 && botIds.includes(fixture.botId) && botIds.includes(fixture.peerId)
    );
  });
  await page.goto(`/app/g/${fixture.groupId}`);
  await expect(groupReceipt(page, first.sendId)).toHaveAccessibleName(
    /^Messaged Researcher\. Replied /,
  );
  await expect(groupReceipt(page, second.sendId)).toHaveAccessibleName(
    /^Messaged Chief\. Replied /,
  );
  expect((await shared).ok()).toBe(true);
  await expect.poll(() => active.size).toBe(1);
  await captureScreenshot(page, testInfo, "group-receipts-share-one-stream");

  const direct = page.waitForResponse(
    (response) =>
      response.url().endsWith("/rpc/threads/subscribe") &&
      response.request().postDataJSON()?.json?.botId === fixture.botId,
  );
  await page.getByTestId("bots-sidebar").locator(`[data-roster-bot-id="${fixture.botId}"]`).click();
  await expect(page).toHaveURL(fixture.directUrl);
  expect((await direct).ok()).toBe(true);
  await expect.poll(() => active.size).toBe(0);

  const replacement = await rpc<{ id: string }>(page, "bots/create", { name: "Reviewer" });
  await rpc(page, "groups/update", {
    groupId: fixture.groupId,
    botIds: [fixture.botId, replacement.id],
    expectedBotIds: [fixture.botId, fixture.peerId],
  });
  await rpc(page, "bots/archive", { botId: fixture.peerId });
  await page.goto(`/app/g/${fixture.groupId}`);
  await expect(groupReceipt(page, second.sendId)).toHaveAccessibleName(
    /^Messaged Chief\. Replied /,
  );
  await captureScreenshot(page, testInfo, "group-reply-from-an-archived-sender");
});

for (const failures of [1, 3]) {
  test(`a group receipt recovers after ${failures} unavailable lookups with a healthy stream`, async ({
    page,
  }, testInfo) => {
    const fixture = await setupGroupReplyHistory(page, `retry-${failures}`);
    const { sendId } = await seedGroupReplyHistory({
      ...fixture,
      newerMessages: 100,
      hasReply: true,
    });
    const watchedRequests: Request[] = [];
    const lookups: number[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/rpc/threads/subscribeGroupPeerReplies")) {
        watchedRequests.push(request);
      }
    });
    page.on("response", (response) => {
      if (response.url().endsWith("/rpc/threads/groupPeerReplies")) lookups.push(response.status());
    });
    await page.route(
      "**/rpc/threads/groupPeerReplies",
      (route) =>
        route.fulfill({
          status: 503,
          json: {
            json: { code: "SERVICE_UNAVAILABLE", status: 503, message: "Temporary test outage" },
          },
        }),
      { times: failures },
    );
    await page.goto(`/app/g/${fixture.groupId}`);
    const chip = groupReceipt(page, sendId);
    await expect
      .poll(() => lookups, { timeout: 30_000 })
      .toEqual([...Array(failures).fill(503), 200]);
    await expect(chip).toHaveAccessibleName(/^Messaged Researcher\. Replied /);
    expect((await watchedRequests[0]?.response())?.ok()).toBe(true);
    expect(watchedRequests).toHaveLength(1);
    expect(watchedRequests[0]?.failure()).toBeNull();
    await captureScreenshot(page, testInfo, `group-reply-after-${failures}-failures`);
  });
}

test("a slow receipt stream does not delay a stored reply in a reopened group", async ({
  page,
}, testInfo) => {
  const fixture = await setupGroupReplyHistory(page, "slow-replay");
  const { sendId } = await seedGroupReplyHistory({
    ...fixture,
    newerMessages: 100,
    hasReply: false,
  });
  const release = Promise.withResolvers<void>();
  const receiptStream = (request: Request) =>
    request.url().endsWith("/rpc/threads/subscribeGroupPeerReplies");
  await page.route("**/rpc/threads/subscribeGroupPeerReplies", async (route) => {
    await release.promise;
    await route.continue();
  });
  const opening = page.waitForRequest(receiptStream);
  let acknowledged = false;
  const response = page
    .waitForResponse((candidate) => receiptStream(candidate.request()))
    .then((value) => {
      acknowledged = true;
      return value;
    });
  const initial = page.waitForResponse(
    (candidate) => candidate.url().endsWith("/rpc/threads/groupPeerReplies") && candidate.ok(),
  );
  try {
    await page.clock.install();
    await page.goto(`/app/g/${fixture.groupId}`);
    await opening;
    await initial;
    const chip = groupReceipt(page, sendId);
    await expect(chip).toHaveAccessibleName("Messaged Researcher. Done");
    const { db, createThreadMessageInTransaction } = await openPeerFixtureDatabase();
    try {
      await db.prisma.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: fixture.directThreadId,
          role: "user",
          replyToMessageId: sendId,
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: fixture.peerId,
              fromBotName: "Researcher",
              text: storedGroupReply,
            },
          ],
        }),
      );
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
    await page.clock.fastForward(21_000);
    await expect(chip).toHaveAccessibleName(/^Messaged Researcher\. Replied /);
    expect(acknowledged).toBe(false);
    await captureScreenshot(page, testInfo, "group-reply-before-slow-stream-connects");
  } finally {
    release.resolve();
  }
  expect((await response).ok()).toBe(true);
});

test("clearing a direct chat in another tab invalidates a pending group receipt lookup", async ({
  page,
  context,
}, testInfo) => {
  const fixture = await setupGroupReplyHistory(page, "clear");
  const { sendId } = await seedGroupReplyHistory({
    ...fixture,
    newerMessages: 100,
    hasReply: true,
  });
  const direct = await context.newPage();
  await direct.goto(fixture.directUrl);

  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    "**/rpc/threads/groupPeerReplies",
    async (route) => {
      const stale = await route.fetch();
      const { json } = await stale.json();
      expect(json).toEqual([expect.objectContaining({ messageId: sendId })]);
      captured.resolve();
      await release.promise;
      await route.fulfill({ response: stale });
    },
    { times: 1 },
  );
  const aborted = page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith("/rpc/threads/groupPeerReplies"),
  );
  await page.goto(`/app/g/${fixture.groupId}`);
  const chip = groupReceipt(page, sendId);
  await expect(chip).toHaveAccessibleName("Messaged Researcher. Done");
  await captured.promise;
  try {
    await direct
      .getByTestId("bots-sidebar")
      .locator(`[data-roster-bot-id="${fixture.botId}"]`)
      .click({ button: "right" });
    await direct.getByRole("menuitem", { name: "Clear conversation", exact: true }).click();
    await direct
      .getByRole("alertdialog")
      .getByRole("button", { name: "Clear", exact: true })
      .click();
    await aborted;
  } finally {
    release.resolve();
  }
  await expect(chip).toHaveAccessibleName("Messaged Researcher. Done");
  const replies = await rpc(page, "threads/groupPeerReplies", {
    groupId: fixture.groupId,
    botId: fixture.botId,
    messageIds: [sendId],
  });
  expect(replies).toEqual([]);
  await captureScreenshot(page, testInfo, "group-reply-after-direct-clear");
  await direct.close();
});

async function seedPanelHistory(
  threadId: string,
  botId: string,
  peerId: string,
  longExchanges = 0,
) {
  const { db, createThreadMessageInTransaction } = await openPeerFixtureDatabase();
  const sent = (
    text: string,
    deliveryStatus: "waiting_peer" | "completed" = "completed",
  ): MessageBlock => ({
    kind: "bot_message_sent",
    toBotId: peerId,
    toBotName: "Vera",
    text,
    deliveryStatus,
  });
  try {
    await db.prisma.$transaction(async (tx) => {
      const add = (block: MessageBlock) =>
        createThreadMessageInTransaction(tx, { threadId, botId, role: "bot", blocks: [block] });
      await add(
        sent(
          [
            "Earlier message from the first history page.",
            "Compare the latest order history with the customer receipt. Check that the date, delivery method, and final total match.",
            "Open the order again from the receipt. The review should preserve the original date filter and the customer’s selected store.",
            "If the receipt lists a partial shipment, verify both shipment dates and make sure the order history connects back to the same receipt.",
          ].join("\n\n"),
        ),
      );
      for (let index = 0; index < 104; index += 1) {
        await add({ kind: "text", text: `Stored conversation note ${index + 1}.` });
      }
      const detail = (label: string) =>
        [
          `${label} Compare the order history with the customer receipt and check the date, delivery method, and final total.`,
          "Open the order again from the receipt. The review should preserve the original date filter and the customer’s selected store.",
          "If the receipt lists a partial shipment, verify both shipment dates and make sure the order history connects back to the same receipt.",
        ].join("\n\n");
      for (let index = 0; index < longExchanges; index += 1) {
        await add(sent(detail(`Review request ${index + 1}.`)));
        await add({
          kind: "bot_message_received",
          fromBotId: peerId,
          fromBotName: "Vera",
          intent: "result",
          text: detail(`Review result ${index + 1}.`),
        });
      }
      await add(
        sent("Please recheck the order history and confirm which findings are still open."),
      );
      await add({
        kind: "bot_message_received",
        fromBotId: peerId,
        fromBotName: "Vera",
        intent: "result",
        text: [
          "**No blockers left.** I checked the changes against the previous findings.",
          "",
          "- The retry stops once the old request has been replaced.",
          "- The order history opens from the receipt and keeps the existing filter.",
          "- The tests pass on desktop and in the narrow layout.",
          "",
          "I’ll check the remaining build when it completes.",
        ].join("\n"),
      });
      await add(sent("Thanks. Post the link once the build is green.", "waiting_peer"));
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`peer side panel layout and history states in ${theme}`, async ({ page }, testInfo) => {
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    await page.setViewportSize({ width: 1320, height: 740 });
    await page.emulateMedia({ colorScheme: theme });
    await signup(page, `panel-${theme}-${Date.now()}@example.test`, "password12", "Panel Review");
    await completeOnboarding(page);
    const botId = activeBotId(page);
    await rpc(page, "bots/update", { botId, name: "Noah", title: "Review" });
    const vera = await rpc<{ id: string }>(page, "bots/create", {
      name: "Vera",
      title: "Quality",
      description: "Checks order history.",
    });
    const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
    await seedPanelHistory(threadId, botId, vera.id);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("button", { name: "Bot messages", exact: true }).click();

    const conversation = page.locator("main");
    const composer = page.getByRole("combobox", { name: "Message Noah" });
    const panel = page.getByTestId("side-panel");
    const view = panel.getByTestId("peer-conversation-view");
    const peerTranscript = view.getByTestId("peer-conversation-transcript");
    const latest = peerTranscript.getByText("Thanks. Post the link once the build is green.");
    const older = peerTranscript.getByText("Earlier message from the first history page.");
    const receipt = conversation.getByRole("button", { name: /^Messaged Vera/ }).last();
    await expect(receipt).toHaveAccessibleName("Messaged Vera. Waiting for reply");
    const sidebarWidth = (await page.getByTestId("bots-sidebar").boundingBox())!.width;
    const available = 1320 - sidebarWidth;

    let releaseInitial!: () => void;
    const initialRequest = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let holdLatest = true;
    let failOlder = true;
    await page.route("**/rpc/threads/messages", async (route) => {
      const input = route.request().postDataJSON()?.json;
      if (input?.botId === botId && input.includePeerRuns) {
        if (input.before === undefined && holdLatest) await initialRequest;
        if (input.before !== undefined && failOlder) {
          await route.abort();
          return;
        }
      }
      await route.continue();
    });

    await receipt.click();
    await expect(panel).toHaveAttribute("data-panel-overlay", "false");
    await expect(receipt).toHaveAttribute("aria-expanded", "true");
    await expect(view.getByText("Loading messages…", { exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-loading`);
    holdLatest = false;
    releaseInitial();

    const error = view.getByRole("alert");
    await expect(error).toHaveText("Couldn’t load earlier messages.");
    await expect(latest).toBeVisible();
    await expect(older).toHaveCount(0);
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-earlier-failed`);
    failOlder = false;
    await view.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(older).toHaveCount(1);
    await expect(error).toHaveCount(0);
    await expect(view.getByText("Waiting for Vera…", { exact: true }).last()).toBeVisible();
    await expect(conversation).toBeVisible();
    await composer.fill("Keep this draft while I read Vera’s reply.");
    await expect(composer).toHaveValue("Keep this draft while I read Vera’s reply.");
    expect((await panel.boundingBox())!.width).toBe(available / 2);
    expect((await conversation.boundingBox())!.width).toBe(available / 2);
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-waiting-and-draft`);

    await peerTranscript.hover();
    await page.mouse.wheel(0, -850);
    const jump = view.getByRole("button", { name: "Jump to latest" });
    await expect(jump).toBeVisible();
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-jump-to-latest`);
    // Message text scrolls underneath, so the button must stay opaque in every state.
    const backgroundAlpha = () =>
      jump.evaluate((element) => {
        const color = getComputedStyle(element).backgroundColor;
        const slash = color.match(/\/\s*([\d.]+)(%?)\)/);
        if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
        const comma = color.match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/);
        return comma ? Number(comma[1]) : 1;
      });
    expect(await backgroundAlpha()).toBe(1);
    await jump.hover();
    await expect.poll(backgroundAlpha).toBe(1);
    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect(latest).toBeInViewport();

    const distanceFromLatest = () =>
      peerTranscript.evaluate(
        (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
      );
    const handle = panel.getByRole("separator", { name: "Resize panel" });
    const dragBy = async (delta: number) => {
      const box = (await handle.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 6 });
      await page.mouse.up();
    };
    await dragBy(400);
    expect((await panel.boundingBox())!.width).toBe(384);
    await expect.poll(distanceFromLatest).toBeLessThanOrEqual(2);
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-resized-at-latest`);
    await peerTranscript.hover();
    await page.mouse.wheel(0, -850);
    await expect(jump).toBeVisible();
    await dragBy(-140);
    expect((await panel.boundingBox())!.width).toBe(524);
    await expect(older).toBeInViewport();
    await expect(jump).toBeVisible();
    await expect(composer).toBeEditable();
    await receipt.click();
    await expect(view).toHaveCount(0);
    await expect(receipt).toHaveAttribute("aria-expanded", "false");
    await expect(composer).toHaveValue("Keep this draft while I read Vera’s reply.");
    await page.reload();
    await receipt.click();
    expect((await panel.boundingBox())!.width).toBe(524);
    await composer.fill("Keep this draft while I read Vera’s reply.");

    await page.setViewportSize({ width: sidebarWidth + 768, height: 740 });
    await expect(handle).toBeVisible();
    await expect(composer).toBeEditable();
    expect((await panel.boundingBox())!.width).toBe(384);
    await page.setViewportSize({ width: sidebarWidth + 767, height: 740 });
    const back = view.getByRole("button", { name: "Back", exact: true });
    await expect(back).toBeVisible();
    await expect(composer).toBeHidden();
    expect((await panel.boundingBox())!.width).toBe(767);
    await expect(latest).toBeInViewport();
    await captureScreenshot(page, testInfo, `peer-panel-${theme}-full-page`);
    await page.setViewportSize({ width: sidebarWidth + 768, height: 740 });
    await expect(handle).toBeVisible();
    await expect.poll(distanceFromLatest).toBeLessThanOrEqual(2);
    await page.setViewportSize({ width: sidebarWidth + 767, height: 740 });
    await back.click();
    await expect(view).toHaveCount(0);
    await expect(composer).toHaveValue("Keep this draft while I read Vera’s reply.");

    await page.setViewportSize({ width: 1320, height: 740 });
    await receipt.click();
    expect((await panel.boundingBox())!.width).toBe(524);
    await page.getByRole("button", { name: "On hand", exact: true }).click();
    await expect(panel).toHaveAttribute("data-panel", "on-hand");
    await expect(view).toHaveCount(0);
    await receipt.click();
    await expect(panel).toHaveAttribute("data-panel", "peer-messages");
    await view.getByRole("button", { name: "Open chat with Vera" }).click();
    await expect(page).toHaveURL(new RegExp(`/app/${vera.id}$`));
    await expect(page.getByRole("combobox", { name: "Message Vera" })).toBeEditable();
    await expect(view).toHaveCount(0);
    expect(browserErrors).toEqual([]);
  });
}

test("the peer panel keeps the reading position through the full-page layout", async ({
  page,
}, testInfo) => {
  const browserErrors: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  await page.setViewportSize({ width: 1320, height: 740 });
  await signup(page, `panel-reading-${Date.now()}@example.test`, "password12", "Panel Reading");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "bots/update", { botId, name: "Noah", title: "Review" });
  const vera = await rpc<{ id: string }>(page, "bots/create", {
    name: "Vera",
    title: "Quality",
    description: "Checks order history.",
  });
  const { threadId } = await rpc<ThreadSnapshot>(page, "threads/get", { botId });
  await seedPanelHistory(threadId, botId, vera.id, 8);
  await page.reload();
  await page.getByRole("button", { name: "Bot messages", exact: true }).click();

  const sidebarWidth = (await page.getByTestId("bots-sidebar").boundingBox())!.width;
  await page.setViewportSize({ width: sidebarWidth + 768, height: 740 });
  const panel = page.getByTestId("side-panel");
  const view = panel.getByTestId("peer-conversation-view");
  const peerTranscript = view.getByTestId("peer-conversation-transcript");
  const jump = view.getByRole("button", { name: "Jump to latest" });
  const back = view.getByRole("button", { name: "Back", exact: true });
  await page
    .locator("main")
    .getByRole("button", { name: /^Messaged Vera/ })
    .last()
    .click();
  await expect(
    peerTranscript.getByText("Thanks. Post the link once the build is green."),
  ).toBeInViewport();
  expect((await panel.boundingBox())!.width).toBe(384);

  const distanceFromLatest = () =>
    peerTranscript.evaluate(
      (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
    );
  const readingRow = () =>
    peerTranscript.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll<HTMLElement>("[data-peer-message-id]")].find(
        (node) => node.getBoundingClientRect().bottom >= top,
      )!;
      return { id: row.dataset.peerMessageId!, offset: row.getBoundingClientRect().top - top };
    });
  const narrowAndWiden = async () => {
    await page.setViewportSize({ width: sidebarWidth + 767, height: 740 });
    await expect(back).toBeVisible();
    await page.setViewportSize({ width: sidebarWidth + 768, height: 740 });
    await expect(back).toHaveCount(0);
  };

  await peerTranscript.hover();
  await page.mouse.wheel(0, -500);
  await expect(jump).toBeVisible();
  const reading = await readingRow();
  expect(await distanceFromLatest()).toBeGreaterThan(400);
  await narrowAndWiden();
  await expect(jump).toBeVisible();
  await expect
    .poll(async () => {
      const row = await readingRow();
      return row.id === reading.id && Math.abs(row.offset - reading.offset) <= 2;
    })
    .toBe(true);
  await captureScreenshot(page, testInfo, "peer-panel-reading-position-kept");

  await jump.click();
  await expect(jump).toHaveCount(0);
  await narrowAndWiden();
  await expect.poll(distanceFromLatest).toBeLessThanOrEqual(2);
  await expect(jump).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});
