import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openUserSettings,
  realSandboxTimeout,
  rpc,
  signup,
} from "./helpers";

test("needs-you computer card opens the computer", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `needs-you-${stamp}@rakazo.test`, "password12", "Needs You");
  await completeOnboarding(page);

  const botId = activeBotId(page);
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill("install the gsc cli and sign in");
  await page.keyboard.press("Enter");

  await expect
    .poll(
      async () => {
        const snapshot = await rpc<{ run?: { status: string } | null }>(page, "threads/get", {
          botId,
        });
        return snapshot.run?.status ?? null;
      },
      {
        timeout: realSandboxTimeout(90_000, 30_000),
        message: "the protected-input run must be ready for takeover",
      },
    )
    .toBe("waiting_takeover");

  const card = page.getByTestId("computer-card");
  if ((await card.count()) === 0) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByPlaceholder(/Message/)).toBeVisible({ timeout: 15_000 });
  }
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText("Computer", { exact: true })).toBeVisible();
  await expect(card.getByText("Needs you", { exact: true })).toBeVisible();
  const open = card.getByTestId("computer-card-open");
  await expect(open).toBeVisible();
  await expect(open).toHaveText("Open");
  await captureScreenshot(page, testInfo, "computer-needs-you-card");

  let takeovers = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/computer/takeover")) takeovers += 1;
  });
  await open.click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(
    page.getByTestId("computer-chrome").getByText("Watching", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByTestId("computer-chrome").getByRole("button", { name: "Take control", exact: true }),
  ).toBeVisible();
  expect(takeovers).toBe(0);
  await expect(page.getByTestId("computer-viewport")).toBeVisible();
  await expectSidebarEdgeClickReachesComputer(page);
  await captureScreenshot(page, testInfo, "computer-needs-you-card-open");
});

test("needs-you computer card opens a group member bot computer", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `needs-you-group-${stamp}@rakazo.test`, "password12", "Needs You Group");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);
  const writerId = await createNamedBot(page, "Writer");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Needs you team",
    botIds: [chiefId, writerId],
  });

  await mockGroupComputerCard(page, group.id, writerId);
  await mockMemberComputerRpcs(page, writerId);

  await page.goto(`/app/g/${group.id}`);
  await expect(page.getByRole("combobox", { name: /Message Needs you team/ })).toBeVisible();

  const card = page.getByTestId("computer-card");
  await expect(card).toBeVisible();
  await expect(card.getByText("Computer", { exact: true })).toBeVisible();
  await expect(card.getByText("Needs you", { exact: true })).toBeVisible();
  const open = card.getByTestId("computer-card-open");
  await expect(open).toBeVisible();
  await expect(open).toHaveText("Open");
  await captureScreenshot(page, testInfo, "computer-needs-you-card-group");

  const settings = await openUserSettings(page);
  await settings.getByTestId("ui-locale-select").click();
  await settings.getByRole("option", { name: "简体中文", exact: true }).click();
  // Reload the same history with the saved language preference.
  await page.goto(`/app/g/${group.id}`);
  await expect(card.getByText("需要你接管", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "computer-needs-you-card-group-zh-cn");

  await open.click();
  await expect(page).toHaveURL(new RegExp(`/app/g/${group.id}`));
  await expect(
    page.getByTestId("computer-chrome").getByText("需要你接管", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("computer-viewport")).toBeVisible();
  await expectSidebarEdgeClickReachesComputer(page);
  await captureScreenshot(page, testInfo, "computer-needs-you-card-group-open");
});
