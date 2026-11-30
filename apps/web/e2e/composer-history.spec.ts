import type { Locator } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { ThreadSnapshot } from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

async function setCaret(composer: Locator, position: number) {
  await composer.evaluate((input: HTMLTextAreaElement, offset) => {
    input.focus();
    input.setSelectionRange(offset, offset);
  }, position);
}

function caret(composer: Locator) {
  return composer.evaluate((input: HTMLTextAreaElement) => input.selectionStart);
}

test("the composer recalls this chat's sent messages and restores the draft", async ({
  page,
}, testInfo) => {
  await signup(page, `composer-history-${Date.now()}@example.test`, "password12", "History Test");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);
  const other = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    title: "",
    description: "",
    notifyOnFinish: false,
  });
  await page.reload();
  const sidebar = page.getByTestId("bots-sidebar");
  const composer = page.getByRole("combobox", { name: "Message Chief" });
  const transcript = page.getByTestId("transcript");
  const sent = ["First history message", "Second history message", "Third history message"];
  for (const text of sent) {
    await composer.fill(text);
    await composer.press("Enter");
    await expect(transcript.getByTestId("message-user-bubble").getByText(text)).toBeVisible();
    await expect(composer).toHaveValue("");
  }

  const draft = "Draft line one\nDraft line two\nDraft line three";
  const firstLineCaret = 6;
  const middleLineCaret = draft.indexOf("\n") + 1 + firstLineCaret;
  await composer.fill(draft);
  await setCaret(composer, middleLineCaret);
  await composer.press("ArrowUp");
  await expect(composer).toHaveValue(draft);
  expect(await caret(composer)).toBe(firstLineCaret);
  await composer.press("ArrowDown");
  await expect(composer).toHaveValue(draft);
  expect(await caret(composer)).toBe(middleLineCaret);
  await setCaret(composer, firstLineCaret);

  for (const text of sent.toReversed()) {
    await composer.press("ArrowUp");
    await expect(composer).toHaveValue(text);
  }
  await captureScreenshot(page, testInfo, "composer-history-recalled");
  for (const text of [...sent.slice(1), draft]) {
    await composer.press("ArrowDown");
    await expect(composer).toHaveValue(text);
  }
  expect(await caret(composer)).toBe(firstLineCaret);
  await captureScreenshot(page, testInfo, "composer-history-restored");

  const wrappedDraft = "Wrapped draft text ".repeat(30).trimEnd();
  await composer.fill(wrappedDraft);
  await setCaret(composer, wrappedDraft.length);
  await composer.press("ArrowUp");
  await expect(composer).toHaveValue(wrappedDraft);
  expect(await caret(composer)).toBeLessThan(wrappedDraft.length);

  await composer.fill(draft);
  await setCaret(composer, 0);
  await composer.press("ArrowUp");
  await expect(composer).toHaveValue(sent[2]!);
  await sidebar.locator(`[data-roster-bot-id="${other.id}"]`).click();
  const otherComposer = page.getByRole("combobox", { name: "Message Researcher" });
  await otherComposer.press("ArrowUp");
  await expect(otherComposer).toHaveValue("");
  await sidebar.locator(`[data-roster-bot-id="${chiefId}"]`).click();
  await expect(composer).toHaveValue(draft);

  await composer.fill("");
  await composer.press("ArrowUp");
  await expect(composer).toHaveValue(sent[2]!);
  await composer.press("Enter");
  await expect(transcript.getByTestId("message-user-bubble").getByText(sent[2]!)).toHaveCount(2);
  await expect(composer).toHaveValue("");

  // Limit the latest snapshot while leaving the server's older page available.
  const snapshot = await rpc<ThreadSnapshot>(page, "threads/get", { botId: chiefId });
  const second = snapshot.messages.find((message) =>
    message.blocks.some((block) => block.kind === "text" && block.text === sent[1]),
  );
  expect(second).toBeDefined();
  const trimHistory = (thread: ThreadSnapshot) => ({
    ...thread,
    messages: thread.messages.filter((message) => message.seq >= second!.seq),
    olderCursor: second!.seq,
  });
  await page.route("**/rpc/threads/get", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: ThreadSnapshot };
    await route.fulfill({ response, json: { json: trimHistory(json) } });
  });
  await page.route("**/rpc/bootstrap", async (route) => {
    const response = await route.fetch();
    const { json } = (await response.json()) as { json: { thread?: ThreadSnapshot } };
    await route.fulfill({
      response,
      json: { json: json.thread ? { ...json, thread: trimHistory(json.thread) } : json },
    });
  });
  await page.reload();
  await expect(transcript.getByTestId("message-user-bubble").getByText(sent[2]!)).toHaveCount(2);
  await expect(transcript.getByTestId("message-user-bubble").getByText(sent[0]!)).toHaveCount(0);
  for (const text of [sent[2]!, sent[2]!, sent[1]!, sent[0]!]) {
    await composer.press("ArrowUp");
    await expect(composer).toHaveValue(text);
  }
});
