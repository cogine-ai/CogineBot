import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openNewGroup,
  rpc,
  signup,
} from "./helpers";

test("a private chat can check usage from the picker or a typed command", async ({
  page,
}, testInfo) => {
  await signup(page, `usage-check-${Date.now()}@example.test`, "password12", "Usage Check");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill("/us");
  const picker = page.getByTestId("slash-picker");
  const action = picker.getByRole("button", { name: "/usage Usage and performance", exact: true });
  await expect(action).toBeVisible();
  await captureScreenshot(page, testInfo, "usage-check-picker");
  await action.click();
  const report = page.getByTestId("usage-check-empty").or(page.getByTestId("usage-check-card"));
  await expect(report).toHaveCount(1);
  await expect(composer).toHaveValue("");
  await captureScreenshot(page, testInfo, "usage-check-report");

  await composer.fill("/usage");
  await composer.press("Enter");
  await expect(report).toHaveCount(2);
  await page.reload();
  await expect(report).toHaveCount(2);
});

test("composer / picker lists skills above actions", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `slash-skills-${stamp}@rakazo.test`, "password12", "Slash Skills");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const standup = await rpc<{ id: string }>(page, "agentSkills/create", {
    name: "Daily standup",
    description:
      "Prepare a concise standup update from recent work. Use when the user asks for standup notes.",
    body: "1. Summarize wins.\n2. List blockers.",
  });

  // aria-label stays available when skill/mention chips hide the placeholder.
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toBeVisible();
  await composer.fill("/");

  const picker = page.getByTestId("slash-picker");
  await expect(picker).toBeVisible();
  const skillButton = picker.getByRole("button", { name: "Skill Daily standup" });
  const chatSettings = picker.getByRole("button", { name: "Chat Settings" });
  await expect(skillButton).toBeVisible();
  await expect(chatSettings).toBeVisible();
  await expect(picker.getByRole("button", { name: "Settings: General" })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Settings: Usage" })).toBeVisible();

  const skillBox = await skillButton.boundingBox();
  const actionBox = await chatSettings.boundingBox();
  expect(skillBox).toBeTruthy();
  expect(actionBox).toBeTruthy();
  expect(skillBox!.y).toBeLessThan(actionBox!.y);

  await expect(skillButton).toContainText("Prepare a concise standup");
  const interrogate = picker.getByRole("button", { name: "Skill Interrogate", exact: true });
  await expect(interrogate).toBeVisible();
  await expect(interrogate).toContainText("Review only; never applies fixes.");
  await captureScreenshot(page, testInfo, "slash-skills-picker");

  await skillButton.click();
  await expect(page.getByTestId("slash-picker")).toHaveCount(0);
  const skillChip = page.getByTestId("skill-chip");
  await expect(skillChip).toBeVisible();
  await expect(skillChip).toContainText("Daily standup");
  await expect(composer).toHaveValue("");
  await composer.fill("focus on blockers");
  await captureScreenshot(page, testInfo, "slash-skills-inserted");

  await composer.fill("hello /");
  await expect(page.getByTestId("slash-picker")).toHaveCount(0);

  await page.getByRole("button", { name: "Remove skill Daily standup" }).click();
  await expect(page.getByTestId("skill-chip")).toHaveCount(0);

  await composer.fill("/Inter");
  await expect(interrogate).toBeVisible();
  await captureScreenshot(page, testInfo, "interrogate-skill-picker");
  await interrogate.click();
  await expect(skillChip).toContainText("Interrogate");
  await expect(composer).toHaveValue("");
  await page.getByRole("button", { name: "Remove skill Interrogate" }).click();

  await composer.fill("@");
  await expect(page.getByTestId("slash-picker")).toHaveCount(0);

  const botId = activeBotId(page);
  await rpc(page, "bots/update", { botId, skillIds: [standup.id] });
  const partner = await rpc<{ id: string }>(page, "bots/create", {
    name: "Partner",
    title: "",
    description: "",
    notifyOnFinish: true,
  });
  await page.reload();
  await expect(page.getByTestId("shell-root")).toHaveAttribute("data-ready", "true");
  await openNewGroup(page);
  await page.getByTestId("recipient-search").click();
  await page.getByTestId(`recipient-option-${botId}`).click();
  await expect(page.getByTestId(`recipient-chip-${botId}`)).toBeVisible();
  const draft = page.getByTestId("composer-bar").getByRole("combobox");
  await draft.click();
  await draft.fill("/");
  await expect(skillButton).toBeVisible();
  await expect(interrogate).toHaveCount(0);
  await captureScreenshot(page, testInfo, "new-chat-selected-skills");

  await draft.fill("");
  await page.getByTestId("recipient-search").click();
  await page.getByTestId(`recipient-option-${partner.id}`).click();
  await draft.click();
  await draft.fill("/");
  await interrogate.click();
  await expect(skillChip).toContainText("Interrogate");
  await draft.fill("Keep this draft");
  await page.getByTestId(`recipient-chip-${partner.id}`).getByRole("button").click();
  await expect(skillChip).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this draft");
});
