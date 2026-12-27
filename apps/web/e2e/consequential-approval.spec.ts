import { expect, type Page, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

test("site approval displays the site and submits Always", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=site-approval");
  const always = page.getByRole("button", { name: "Always allow example.com", exact: true });
  await expect(always).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Always allow this tool", exact: true }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "site-approval-always");
  await always.click();
  await expect(page.getByText("Always allowed", { exact: true })).toBeVisible();
});

test("routine destination approval shows each site without an Always action", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=routine-approval");
  await expect(
    page.getByText("Allow this Routine to use these sites each time it runs?", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("pre")).toHaveText(/^example\.net\s+example\.org$/);
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Always allow/ })).toHaveCount(0);
  const deny = page.getByRole("button", { name: "Deny", exact: true });
  await expect(deny).toBeVisible();
  await captureScreenshot(page, testInfo, "routine-destination-approval");
  await deny.click();
  await expect(page.getByText("Denied", { exact: true })).toBeVisible();
});

test("connection approval shows the requester and allows only a one-time decision", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=connection-approval");
  await expect(page.locator("main")).toContainText("Approve connection with “Atlas”?");
  await expect(page.getByText("Slack: U-DEMO-ATLAS", { exact: true })).toBeVisible();
  const allow = page.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Always allow/ })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "agent-connection-approval");
  await allow.click();
  await expect(page.getByText("Allowed once", { exact: true })).toBeVisible();
});

test("connection approval displays a URL-like requester as literal text", async ({ page }) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=connection-approval-literal");
  await expect(page.getByText("`Atlas` https://example.test/demo", { exact: true })).toBeVisible();
  await expect(page.getByRole("link")).toHaveCount(0);
});

test("shared Page approval shows the exact before and after text and offers a one-time decision", async ({
  page,
}, testInfo) => {
  await page.goto("/e2e/fixtures/marketing-shots.html?view=shared-page-approval");
  await expect(
    page.getByText("Update shared page “Weekly report <Beta>”?", { exact: true }),
  ).toBeVisible();
  expect(await page.locator("pre").textContent()).toBe(
    "- <Text>Planned: 4 workshops</Text>\n+ <Text>Confirmed: 4 workshops</Text>",
  );
  const allow = page.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Always allow/ })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "shared-page-update-approval");
  await allow.click();
  await expect(page.getByText("Allowed once", { exact: true })).toBeVisible();
});

test("actions run by default while optional confirmations live in Space settings", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  await signup(page, `action-confirmations-${stamp}@rakazo.test`, "password12", "Approval UI");
  await completeOnboarding(page, testInfo);

  await sendDestinationWrite(page, "write this to the destination crm as a note");
  await waitForRunIdle(page);
  await expectComposerReady(page);
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "50-actions-run-without-confirmation");

  await page.getByTestId("bot-settings-trigger").click();
  await expect(page.getByTestId("bot-settings")).toBeVisible();
  await expect(page.getByTestId("bot-settings").getByText("Action confirmations")).toHaveCount(0);
  await page.getByRole("button", { name: "Close panel" }).click();

  const settings = await openUserSettings(page);
  await expect(settings).toHaveAttribute("role", "dialog");
  await expect(settings).toBeFocused();
  await expect(settings.getByText("Advanced", { exact: true })).toBeVisible();
  await expect(settings.getByText("Optional controls most people never need")).toHaveCount(0);
  await expect(settings.getByRole("heading", { name: "Action confirmations" })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "51-user-settings-general");

  await settings.getByTestId("settings-nav-confirmations").click();
  await expect(settings.getByRole("heading", { name: "Confirmations", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Action confirmations" })).toBeVisible();
  await expect(
    settings.getByText(
      "Bots act without asking by default. Add an exception only when you want to review a type of action first.",
    ),
  ).toHaveCount(0);
  await expect(settings.getByText("No exceptions. Actions run automatically.")).toHaveCount(0);
  await expect(settings.getByTestId("auto-review-toggle")).toBeVisible();
  await expect(settings.getByTestId("auto-review-toggle")).not.toBeChecked();
  await expect(settings.getByText("Flag unexpected actions")).toBeVisible();
  const background = settings.getByRole("switch", { name: "Confirm important background actions" });
  await expect(background).not.toBeChecked();
  await background.click();
  await expect(background).toBeChecked();
  await expect(settings.getByTestId("auto-review-toggle")).not.toBeChecked();
  await expect
    .poll(() => rpc(page, "autoReview/get", {}))
    .toMatchObject({ confirmBackgroundActions: true, enabled: false });
  const confirmEmail = settings.getByRole("switch", { name: "Ask before sending external email" });
  await confirmEmail.click();
  await expect(confirmEmail).toBeChecked();
  await captureScreenshot(page, testInfo, "52-advanced-action-confirmations");
  await settings.getByRole("button", { name: "Close user settings" }).click();

  await rpc(page, "approvalRules/set", {
    effect: "require_approval",
    matchKind: "connector",
    matchValue: "destination.write",
  });

  await requestDestinationWrite(page, "write this to the destination crm as a note again");
  const allowOnce = page.getByRole("button", { name: "Allow once", exact: true });
  const alwaysAllow = page.getByRole("button", { name: "Always allow this tool", exact: true });
  const deny = page.getByRole("button", { name: "Deny", exact: true });
  await expect(alwaysAllow).toBeVisible();
  await expect(deny).toBeVisible();
  const conversation = page.locator(`[data-roster-bot-id="${activeBotId(page)}"]`);
  await expect(conversation.locator('[data-conversation-attention="approval"]')).toBeVisible();
  const allowBox = await allowOnce.boundingBox();
  const alwaysBox = await alwaysAllow.boundingBox();
  const denyBox = await deny.boundingBox();
  expect(allowBox).toBeTruthy();
  expect(alwaysBox).toBeTruthy();
  expect(denyBox).toBeTruthy();
  expect(alwaysBox!.x).toBeGreaterThan(allowBox!.x + allowBox!.width);
  expect(denyBox!.x).toBeGreaterThan(alwaysBox!.x + alwaysBox!.width);
  expect(Math.abs(allowBox!.y - alwaysBox!.y)).toBeLessThan(2);
  expect(allowBox!.height).toBe(32);
  await captureScreenshot(page, testInfo, "53-action-confirmation-pending");
  await expect(page.getByText("A rule requires confirmation for this action.")).toBeVisible();
  const details = page.getByTestId("action-approval-details");
  await expect(details.locator("pre")).toHaveCount(0);
  await details.locator("summary").click();
  await expect(details.locator("pre")).toContainText('Action: "destination.write"');
  await expect(details.locator("pre")).toContainText('"collection"');
  await deny.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "54-action-approval-details-expanded");
  await details.locator("summary").click();
  await expect(details.locator("pre")).toHaveCount(0);

  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(page.getByText("Denied", { exact: true })).toBeVisible();
  await waitForRunIdle(page);
  await expectComposerReady(page);
  await expect(conversation.locator('[data-conversation-attention="approval"]')).toHaveCount(0);
  await captureScreenshot(page, testInfo, "54-action-confirmation-denied");

  await requestDestinationWrite(page, "write this to the destination crm once more");
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.getByText("Allowed once", { exact: true })).toBeVisible();
  await waitForRunIdle(page);
  await expectComposerReady(page);
  await captureScreenshot(page, testInfo, "55-action-confirmation-allowed-once");

  await requestDestinationWrite(page, "write this to the destination crm one final time");
  await page.getByRole("button", { name: "Always allow this tool", exact: true }).click();
  await expect(page.getByText("Always allowed", { exact: true })).toBeVisible();
  await waitForRunIdle(page);
  await expectComposerReady(page);
  await captureScreenshot(page, testInfo, "56-action-confirmation-always-allowed");

  await sendDestinationWrite(page, "write this to the destination crm after always allow");
  await waitForRunIdle(page);
  await expectComposerReady(page);
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(0);
});

async function sendDestinationWrite(page: Page, prompt: string) {
  await expectComposerReady(page);
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill(prompt);
  const sent = page.waitForResponse(
    (response) => response.url().includes("/rpc/threads/send") && response.ok(),
  );
  await page.keyboard.press("Enter");
  await sent;
}

async function expectComposerReady(page: Page) {
  const composer = page.getByPlaceholder(/Message/);
  await expect(composer).toBeVisible();
  await expect(composer).toBeEnabled();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
}

async function requestDestinationWrite(page: Page, prompt: string) {
  await sendDestinationWrite(page, prompt);
  const botId = activeBotId(page);
  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          botId,
        });
        return snapshot.run?.status ?? null;
      },
      { timeout: 30_000 },
    )
    .toBe("waiting_input");
  // threads/get can observe waiting_input before the shell realtime feed paints the ask card.
  if ((await page.getByRole("button", { name: "Allow once" }).count()) === 0) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByPlaceholder(/Message/)).toBeVisible({ timeout: 15_000 });
  }
  await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible({
    timeout: 15_000,
  });
}

async function waitForRunIdle(page: Page) {
  const botId = activeBotId(page);
  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          botId,
        });
        return snapshot.run?.status ?? null;
      },
      { timeout: 30_000 },
    )
    .toBeNull();
}

test("Bot settings confirm, record history, undo, and refuse a stale change", async ({
  page,
}, testInfo) => {
  await signup(page, `bot-settings-${Date.now()}@example.test`, "password12", "Settings Tester");
  await completeOnboarding(page);
  await waitForRunIdle(page);
  const botId = activeBotId(page);
  await rpc(page, "bots/update", { botId, instructions: "Use the project checklist." });
  await rpc(page, "approvalRules/set", {
    effect: "always_allow",
    matchKind: "tool",
    matchValue: "update_bot",
  });
  async function captureCard(name: string) {
    const path = testInfo.outputPath(`${name}.png`);
    await page.getByTestId("bot-settings-card").last().screenshot({
      animations: "disabled",
      caret: "hide",
      path,
    });
    await testInfo.attach(name, { path, contentType: "image/png" });
  }
  const current = async () =>
    (await rpc<{ instructions: string }>(page, "bots/get", { botId })).instructions;
  async function propose(instructions: string) {
    await sendDestinationWrite(
      page,
      `call update_bot with ${JSON.stringify({
        instructions,
        previousInstructions: "fabricated",
        reason: "fabricated",
      })}`,
    );
    await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeVisible({
      timeout: 20_000,
    });
  }

  await propose("Use a three-item checklist.");
  await expect(page.getByText("Review Bot settings", { exact: true })).toBeVisible();
  await expect(page.getByText("Applies to new runs.", { exact: true })).toBeVisible();
  const details = page.getByTestId("bot-settings-card-details").last();
  await details.getByText("Instructions", { exact: true }).click();
  await expect(details).toContainText("Use the project checklist.");
  await expect(details).toContainText("Use a three-item checklist.");
  await expect(details).not.toContainText("fabricated");
  expect(await current()).toBe("Use the project checklist.");
  await captureCard("bot-settings-confirmation");
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Bot settings updated", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await waitForRunIdle(page);
  expect(await current()).toBe("Use a three-item checklist.");
  await page.getByRole("button", { name: "View settings", exact: true }).last().click();
  await expect(page.getByText("Current settings", { exact: true })).toBeVisible();
  await captureCard("bot-settings-history");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByText("Change undone", { exact: true })).toBeVisible();
  expect(await current()).toBe("Use the project checklist.");

  await propose("This proposal should be cancelled.");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await waitForRunIdle(page);
  expect(await current()).toBe("Use the project checklist.");

  await propose("This proposal should conflict.");
  await rpc(page, "bots/update", { botId, instructions: "Edited on a second device." });
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText(/Settings changed elsewhere/).first()).toBeVisible({
    timeout: 20_000,
  });
  await waitForRunIdle(page);
  expect(await current()).toBe("Edited on a second device.");
  await captureCard("bot-settings-conflict");
});
