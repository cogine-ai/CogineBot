import { expect, type Page, test } from "@playwright/test";
import type { ComputerStatus } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  realSandboxTimeout,
  rpc,
  signup,
} from "./helpers";

test("a stopped computer panel waits for explicit Open before booting", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `passive-computer-${Date.now()}@rakazo.test`,
    "password12",
    "Passive Computer",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await expect
    .poll(
      async () =>
        (await rpc<{ run: { status: string } | null }>(page, "threads/get", { botId })).run
          ?.status ?? "idle",
    )
    .toBe("idle");
  await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
    state: "stopped",
  });
  let boots = 0;
  let recoveries = 0;
  let takeovers = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/computer/boot")) boots += 1;
    if (request.url().endsWith("/rpc/computer/recover")) recoveries += 1;
    if (request.url().endsWith("/rpc/computer/takeover")) takeovers += 1;
  });
  await openComputerPanel(page);
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Computer is stopped");
  await expect(page.getByText(/Booting up .+ computer/)).toHaveCount(0);
  await expect(page.getByTestId("side-panel").getByTestId("computer-more-button")).toHaveCount(0);
  await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
    state: "stopped",
  });
  await captureScreenshot(page, testInfo, "b41-stopped-computer-side-panel");
  expect(boots).toBe(0);
  expect(recoveries).toBe(0);
  expect(takeovers).toBe(0);

  await preview.hover();
  await preview.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "Take control", exact: true })).toBeVisible();
  await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
    state: "running",
  });
  expect(boots).toBe(1);
  expect(recoveries).toBe(0);
  expect(takeovers).toBe(0);
  await captureScreenshot(page, testInfo, "b41-explicit-open-watches-computer");
  const viewport = page.getByTestId("computer-viewport");
  const chat = page.locator("main");
  const show = chrome.getByRole("button", { name: "Show chat", exact: true });
  const hide = chrome.getByRole("button", { name: "Hide chat", exact: true });
  await expect(chat).toHaveAttribute("inert", "");
  await show.click();
  const composer = chat.getByRole("combobox", { name: /^Message/ });
  await composer.fill("Keep this draft while I check the screen.");
  await composer.press("Escape");
  await expect(hide).toHaveAttribute("aria-pressed", "true");
  const chatBounds = await chat.boundingBox();
  expect((await viewport.boundingBox())!.x).toBeGreaterThanOrEqual(
    chatBounds!.x + chatBounds!.width,
  );
  await hide.click();
  await expect(chat).toHaveAttribute("inert", "");
  await show.click();
  await expect(composer).toHaveValue("Keep this draft while I check the screen.");
  await captureScreenshot(page, testInfo, "computer-chat-beside");
  await hide.click();
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
  expect(boots).toBe(1);
  expect(recoveries).toBe(0);
  expect(takeovers).toBe(1);
});

test("an interrupted start can be retried directly from the computer panel", async ({
  page,
}, testInfo) => {
  const name = process.env.VERIFY_ISOLATED_DATABASE;
  const url = process.env.DATABASE_URL;
  test.skip(!name || !url || process.env.SANDBOX_PROVIDER !== "fake", "Isolated fake sandbox only");
  const connection = new URL(url!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${name}`);
  await signup(page, `startup-${Date.now()}@example.test`, "password12", "Computer Test");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await expect
    .poll(async () => (await rpc<{ run: unknown }>(page, "threads/get", { botId })).run)
    .toBeFalsy();
  const { createDb } = await import("../../../packages/db/src/index");
  const db = createDb(connection.href, { poolMax: 1, applicationName: "interrupted-boot-fixture" });
  try {
    const bot = await db.prisma.bot.findUniqueOrThrow({
      where: { id: botId },
      select: { computerId: true },
    });
    await db.prisma.computer.update({
      where: { id: bot.computerId! },
      data: { state: "booting", updatedAt: new Date(Date.now() - 600_000) },
    });
    await openComputerPanel(page);
    const preview = page.getByTestId("computer-preview");
    await expect(preview.getByText("Computer failed to boot")).toBeVisible();
    await captureScreenshot(page, testInfo, "b41-interrupted-boot");
    await preview.getByTestId("computer-preview-open").click();
    await expect(
      page.getByTestId("computer-chrome").getByText("Watching", { exact: true }),
    ).toBeVisible();
    await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
      state: "running",
    });
    await captureScreenshot(page, testInfo, "b41-retried-boot");
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});

test("computer attendance follows page visibility and refreshes status before resuming", async ({
  page,
}, testInfo) => {
  await signup(
    page,
    `visible-computer-${Date.now()}@rakazo.test`,
    "password12",
    "Visible Computer",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  let heartbeats = 0;
  let screenReads = 0;
  let boots = 0;
  let takeovers = 0;
  let releases = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/computer/heartbeat")) heartbeats += 1;
    if (request.url().endsWith("/rpc/computer/screenUrl")) screenReads += 1;
    if (request.url().endsWith("/rpc/computer/boot")) boots += 1;
    if (request.url().endsWith("/rpc/computer/takeover")) takeovers += 1;
    if (request.url().endsWith("/rpc/computer/release")) releases += 1;
  });
  await openComputerPanel(page);
  await page.getByTestId("computer-preview").hover();
  await page.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  const beforeWatching = await rpc<ComputerStatus>(page, "computer/status", { botId });
  await page.getByRole("button", { name: "Close computer", exact: true }).click();
  await expect(
    page.getByTestId("computer-preview").getByTitle("Bot screen preview", { exact: true }),
  ).toBeVisible();
  await page.clock.install();
  const beforeHidden = heartbeats;
  const screensBeforeHidden = screenReads;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(180_000);
  expect(heartbeats).toBe(beforeHidden);
  expect(screenReads).toBe(screensBeforeHidden);
  expect(boots).toBe(1);
  expect(takeovers).toBe(0);
  expect(releases).toBe(0);
  await captureScreenshot(page, testInfo, "b42-hidden-computer-no-attendance");

  let statusRead = false;
  let releaseStatus!: () => void;
  const heldStatus = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  await page.route("**/rpc/computer/status", async (route) => {
    statusRead = true;
    await heldStatus;
    await route.continue();
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => statusRead).toBe(true);
  expect(heartbeats).toBe(beforeHidden);
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/rpc/computer/heartbeat")),
    Promise.resolve().then(() => releaseStatus()),
  ]);
  await page.unroute("**/rpc/computer/status");
  expect(heartbeats).toBe(beforeHidden + 1);
  await expect(
    page.getByTestId("computer-preview").getByTitle("Bot screen preview", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "b42-visible-computer-watching");
  const resumed = heartbeats;
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.clock.fastForward(60_000);
  await expect.poll(() => heartbeats).toBe(resumed + 1);
  expect(boots).toBe(1);
  expect(takeovers).toBe(0);
  expect(releases).toBe(0);
  await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
    state: "running",
    controlHolder: beforeWatching.controlHolder,
    controlBotId: beforeWatching.controlBotId,
  });
});

test("a visible stopped panel connects immediately when a Run starts its computer", async ({
  page,
}, testInfo) => {
  await signup(page, `run-computer-${Date.now()}@rakazo.test`, "password12", "Run Computer");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await waitForIdle(page, botId);
  const initialStatus = page.waitForResponse((response) =>
    response.url().endsWith("/rpc/computer/status"),
  );
  await openComputerPanel(page);
  expect((await (await initialStatus).json()).json).toMatchObject({ state: "stopped" });
  const preview = page.getByTestId("computer-preview");
  await expect(preview).toContainText("Computer is stopped");
  let boots = 0;
  let takeovers = 0;
  let heartbeats = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/rpc/computer/boot")) boots += 1;
    if (request.url().endsWith("/rpc/computer/takeover")) takeovers += 1;
    if (request.url().endsWith("/rpc/computer/heartbeat")) heartbeats += 1;
  });
  await sendAndWait(
    page,
    botId,
    "write a file in your home called notes/result.txt that says connected-while-watching",
  );
  await expect(preview.getByTitle("Bot screen preview", { exact: true })).toBeVisible();
  await expect.poll(() => heartbeats).toBeGreaterThan(0);
  expect(boots).toBe(0);
  expect(takeovers).toBe(0);
  await captureScreenshot(page, testInfo, "b42-run-started-computer-watching");
});

test("Team Computer gives bots a home folder plus shared space while Private stays isolated", async ({
  page,
}, testInfo) => {
  const stamp = Date.now();
  const personalMarker = `personal-${stamp}`;
  const sharedMarker = `shared-${stamp}`;
  const privateMarker = `private-${stamp}`;

  await signup(page, `team-computer-${stamp}@rakazo.test`, "password12", "Team Computer");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);

  await openComputerPanel(page);
  await page.getByTestId("computer-preview").hover();
  await page.getByTestId("computer-preview-open").click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await page.getByRole("button", { name: "Close computer" }).click();
  await expect
    .poll(() => rpc<ComputerStatus>(page, "computer/status", { botId: chiefId }))
    .toMatchObject({ mode: "team", state: "running" });
  await expect(
    page.getByTestId("computer-preview").getByTitle("Bot screen preview", { exact: true }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "41-team-computer");

  const writerId = await createBot(page, "Writer", "team");
  await sendAndWait(
    page,
    writerId,
    `write a file in your home called notes/result.txt that says ${personalMarker}`,
  );

  await expect(readFile(page, writerId, "notes/result.txt")).resolves.toContain(personalMarker);
  await expect(readFileResponse(page, chiefId, "notes/result.txt")).resolves.toMatchObject({
    ok: false,
  });
  await expect(readFile(page, chiefId, `bots/${writerId}/notes/result.txt`)).resolves.toContain(
    personalMarker,
  );
  await captureScreenshot(page, testInfo, "42-team-bot-home-folder");

  await sendAndWait(
    page,
    writerId,
    `write a file called shared/notes/result.txt that says ${sharedMarker}`,
  );
  await expect(readFile(page, chiefId, "shared/notes/result.txt")).resolves.toContain(sharedMarker);

  const privateId = await createBot(page, "Private Writer", "dedicated");
  await openComputerPanel(page);
  await expect(page.getByText(/Private Writer['’]s screen/).last()).toBeVisible();
  await captureScreenshot(page, testInfo, "43-private-computer");
  await expect(readFileResponse(page, privateId, "notes/result.txt")).resolves.toMatchObject({
    ok: false,
  });

  await sendAndWait(
    page,
    privateId,
    `write a file in your home called notes/result.txt that says ${privateMarker}`,
  );
  await expect(readFile(page, privateId, "notes/result.txt")).resolves.toContain(privateMarker);
  await expect(readFileResponse(page, chiefId, "notes/result.txt")).resolves.toMatchObject({
    ok: false,
  });

  await setComputerMode(page, "Private Writer", privateId, "team");
  await expect(readFileResponse(page, privateId, "notes/result.txt")).resolves.toMatchObject({
    ok: false,
  });
  await expect(readFile(page, privateId, "shared/notes/result.txt")).resolves.toContain(
    sharedMarker,
  );
  await captureScreenshot(page, testInfo, "44-private-bot-joined-team-computer");

  await setComputerMode(page, "Private Writer", privateId, "dedicated");
  await expect(readFile(page, privateId, "notes/result.txt")).resolves.toContain(privateMarker);
  await expect(readFile(page, writerId, "notes/result.txt")).resolves.toContain(personalMarker);
  await captureScreenshot(page, testInfo, "45-private-computer-restored");
});

test("user control leaves another Team bot's screen available", async ({ page }, testInfo) => {
  const stamp = Date.now();
  const marker = `after-release-${stamp}`;

  await signup(page, `team-control-${stamp}@rakazo.test`, "password12", "Team Control");
  await completeOnboarding(page);
  const chiefId = activeBotId(page);
  const workerId = await createBot(page, "Worker", "team");

  await openBot(page, "Chief");
  await page.getByTitle("Agent computer").click();
  await page.getByTestId("computer-preview").hover();
  await page.getByTestId("computer-preview-open").click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(
    page.getByTestId("computer-chrome").getByText("Watching", { exact: true }),
  ).toBeVisible();
  await page
    .getByTestId("computer-chrome")
    .getByRole("button", { name: "Take control", exact: true })
    .click();
  await expect(page.getByText("You have control", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close computer" }).click();

  await openBot(page, "Worker");
  const workerRunId = await sendMessage(
    page,
    `write a file in your home called notes/result.txt that says ${marker}`,
  );

  await waitForRun(page, workerId, workerRunId);
  await expect(
    rpc<{ controlHolder: string; controlBotId: string | null }>(page, "computer/status", {
      botId: workerId,
    }),
  ).resolves.toMatchObject({ controlHolder: "user", controlBotId: chiefId });
  await expect(readFile(page, workerId, "notes/result.txt")).resolves.toContain(marker);
  await captureScreenshot(page, testInfo, "46-team-computer-user-control-allows-parallel-bot");

  await rpc(page, "computer/release", { botId: chiefId });
  await expect(
    rpc<{ controlHolder: string; controlBotId: string | null }>(page, "computer/status", {
      botId: chiefId,
    }),
  ).resolves.toMatchObject({ controlHolder: "bot", controlBotId: null });

  await expect(readFileResponse(page, chiefId, "notes/result.txt")).resolves.toMatchObject({
    ok: false,
  });
  await captureScreenshot(page, testInfo, "47-team-computer-control-released");
});

test("a failed control release keeps the computer open for retry", async ({ page }, testInfo) => {
  await signup(page, `team-release-${Date.now()}@rakazo.test`, "password12", "Team Release");
  await completeOnboarding(page);
  await page.getByTitle("Agent computer").click();
  await page.getByTestId("computer-preview").hover();
  await page.getByTestId("computer-preview-open").click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  const release = chrome.getByRole("button", { name: "I’m done", exact: true });
  await expect(release).toBeVisible();
  await page.route("**/rpc/computer/release", (route) =>
    route.fulfill({ status: 500, body: "release unavailable" }),
  );
  await release.click();
  await expect(page.getByText("Could not continue", { exact: true }).last()).toBeVisible();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await captureScreenshot(page, testInfo, "48-team-computer-release-retry");
  await page.unroute("**/rpc/computer/release");
  await release.click();
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(chrome.getByRole("button", { name: "Take control", exact: true })).toBeVisible();
});

test("an active Team bot must be stopped before user takeover", async ({ page }, testInfo) => {
  const stamp = Date.now();

  await signup(
    page,
    `active-team-control-${stamp}@rakazo.test`,
    "password12",
    "Active Team Control",
  );
  await completeOnboarding(page);
  const chiefId = activeBotId(page);

  await sendMessage(page, "keep working until I stop you");
  await expect
    .poll(async () => (await threadSnapshot(page, chiefId)).run?.status ?? "idle")
    .toBe("running");
  await captureScreenshot(page, testInfo, "48-active-team-bot-blocks-takeover");
  await expect
    .poll(
      async () => (await rpc<{ state: string }>(page, "computer/status", { botId: chiefId })).state,
    )
    .toBe("running");
  await expect
    .poll(
      async () =>
        (
          await rpc<{ busyBotName: string | null }>(page, "computer/status", {
            botId: chiefId,
          })
        ).busyBotName,
    )
    .not.toBeNull();

  const takeover = await rpcResponse(page, "computer/takeover", { botId: chiefId });
  expect(takeover.ok).toBe(false);
  expect(takeover.status).toBe(409);
  await expect
    .poll(async () => (await threadSnapshot(page, chiefId)).run?.status ?? "idle")
    .toBe("running");

  await page.getByTitle("Agent computer").click();
  const sidePanel = page.getByTestId("side-panel");
  await expect(sidePanel.getByRole("button", { name: /Take control/i })).toHaveCount(0);
  await page.getByTestId("computer-preview").hover();
  const openBusy = sidePanel.getByTestId("computer-preview-open");
  await expect(openBusy).toBeVisible();
  await expect(openBusy.getByText("Open", { exact: true })).toBeVisible();
  await openBusy.click();
  const chrome = page.getByTestId("computer-chrome");
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  // Open while the bot is busy must not grant control (takeover stays blocked).
  await expect(chrome.getByText("You have control", { exact: true })).toHaveCount(0);
  await expect(chrome.getByRole("button", { name: /Take control/i })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "48b-open-while-busy-no-control");
  await page.getByRole("button", { name: "Close computer" }).click();

  // Stop through the shell so the client refreshes computer status (API stop alone
  // does not emit a terminal thread event).
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await waitForIdle(page, chiefId);
  await expect
    .poll(
      async () =>
        (
          await rpc<{ busyBotName: string | null }>(page, "computer/status", {
            botId: chiefId,
          })
        ).busyBotName,
    )
    .toBeNull();

  // Stopping does not grant control: opening still watches until the explicit action.
  await page.getByTestId("computer-preview").hover();
  await page.getByTestId("computer-preview-open").click();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await chrome.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
  await expect(chrome.getByRole("button", { name: /Take control/i })).toHaveCount(0);
  await expect(chrome.getByRole("button", { name: "I’m done", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "49-team-computer-open-after-stop");
  await chrome.getByRole("button", { name: "I’m done", exact: true }).click();
  // Done clears control and leaves the same screen open for watching.
  await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close computer" })).toBeVisible();
});

for (const mode of ["team", "dedicated"] as const) {
  test(`${mode} computer only requests control explicitly and returns to Watching`, async ({
    page,
  }, testInfo) => {
    await signup(page, `watch-${mode}-${Date.now()}@rakazo.test`, "password12", "Watch First");
    await completeOnboarding(page);
    const botId =
      mode === "team" ? activeBotId(page) : await createBot(page, "Private Watch", mode);
    await waitForIdle(page, botId);
    let takeovers = 0;
    const releases: unknown[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/rpc/computer/takeover")) takeovers += 1;
      if (request.url().endsWith("/rpc/computer/release")) releases.push(request.postDataJSON());
    });
    await openComputerPanel(page);
    const preview = page.getByTestId("computer-preview-open");
    const beforeWatching = await rpc<ComputerStatus>(page, "computer/status", { botId });
    expect(beforeWatching.controlHolder).not.toBe("user");
    await preview.click();
    const chrome = page.getByTestId("computer-chrome");
    await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
    await expect(chrome.getByRole("button", { name: "I’m done", exact: true })).toHaveCount(0);
    await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
      controlHolder: beforeWatching.controlHolder,
      controlBotId: beforeWatching.controlBotId,
    });
    expect(takeovers).toBe(0);
    await captureScreenshot(page, testInfo, `${mode}-computer-watching`);

    // Closing and reopening a view does not acquire or release control.
    await page.keyboard.press("Escape");
    await expect(chrome).toBeHidden();
    await preview.click();
    await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
    expect(takeovers).toBe(0);
    expect(releases).toEqual([]);

    await chrome.getByRole("button", { name: "Take control", exact: true }).click();
    await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
    expect(takeovers).toBe(1);
    await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
      controlHolder: "user",
      controlBotId: botId,
    });
    await captureScreenshot(page, testInfo, `${mode}-computer-controlling`);

    await page.getByRole("button", { name: "Close computer", exact: true }).click();
    await preview.click();
    await expect(chrome.getByText("You have control", { exact: true })).toBeVisible();
    expect(takeovers).toBe(1);
    expect(releases).toEqual([]);
    await chrome.getByRole("button", { name: "I’m done", exact: true }).click();
    await expect(chrome.getByText("Watching", { exact: true })).toBeVisible();
    await expect(chrome.getByRole("button", { name: "Take control", exact: true })).toBeVisible();
    expect(releases).toEqual([{ json: { botId, reason: "done" } }]);
    await expect(rpc<ComputerStatus>(page, "computer/status", { botId })).resolves.toMatchObject({
      controlHolder: "bot",
      controlBotId: null,
    });
    await captureScreenshot(page, testInfo, `${mode}-computer-returned-to-watching`);
  });
}

async function createBot(page: Page, name: string, mode: "team" | "dedicated") {
  return createNamedBot(page, name, { computerMode: mode });
}

async function setComputerMode(
  page: Page,
  botName: string,
  botId: string,
  mode: "team" | "dedicated",
) {
  await page.getByRole("button", { name: botName, exact: true }).last().click();
  const settings = page.getByTestId("bot-settings");
  await expect(settings.getByLabel("Name", { exact: true })).toHaveValue(botName);
  await settings
    .getByRole("button", { name: mode === "team" ? "Team" : "Private", exact: true })
    .click();
  await expect
    .poll(async () => {
      const bots = await rpc<Array<{ id: string; computerMode: string }>>(page, "bots/list", {});
      return bots.find((bot) => bot.id === botId)?.computerMode;
    })
    .toBe(mode);
}

async function openBot(page: Page, name: string) {
  await page
    .getByRole("complementary")
    .getByRole("button", { name: new RegExp(`^${name}`) })
    .click();
  await expect(page.getByPlaceholder(`Message ${name}`)).toBeVisible();
}

async function openComputerPanel(page: Page) {
  await page.getByTitle("Agent computer").click();
  await expect(page.getByTestId("computer-preview")).toBeVisible();
  await expect(page.getByTestId("computer-preview-open")).toHaveCount(1);
}

async function sendAndWait(page: Page, botId: string, text: string) {
  const runId = await sendMessage(page, text);
  await waitForRun(page, botId, runId);
}

async function sendMessage(page: Page, text: string) {
  const composer = page.getByPlaceholder(/Message/);
  await composer.fill(text);
  const sent = page.waitForResponse(
    (response) =>
      response.url().includes("/rpc/threads/send") && response.request().method() === "POST",
  );
  await page.keyboard.press("Enter");
  const response = await sent;
  expect(response.ok()).toBe(true);
  const result = (await response.json()) as { json?: { runId?: string } };
  if (!result.json?.runId) throw new Error("threads/send did not return a run id");
  return result.json.runId;
}

async function waitForRun(page: Page, botId: string, runId: string) {
  await expect
    .poll(
      async () => {
        const snapshot = await threadSnapshot(page, botId);
        if (snapshot.run?.id === runId) return false;
        return snapshot.messages.some((message) => message.runId === runId);
      },
      {
        timeout: realSandboxTimeout(90_000, 20_000),
        message: `run ${runId} must finish before its result is inspected`,
      },
    )
    .toBe(true);
}

async function waitForIdle(page: Page, botId: string) {
  await expect
    .poll(async () => (await threadSnapshot(page, botId)).run?.status ?? "idle", {
      timeout: realSandboxTimeout(90_000, 20_000),
    })
    .toBe("idle");
}

function threadSnapshot(page: Page, botId: string) {
  return rpc<{
    run: { id: string; status: string } | null;
    messages: Array<{ runId?: string | null }>;
  }>(page, "threads/get", { botId });
}

async function readFile(page: Page, botId: string, path: string) {
  const result = await rpc<{ content: string }>(page, "computer/readFile", { botId, path });
  return result.content;
}

async function readFileResponse(page: Page, botId: string, path: string) {
  return rpcResponse(page, "computer/readFile", { botId, path });
}

async function rpcResponse(page: Page, procedure: string, body: unknown) {
  const response = await page.request.post(`/rpc/${procedure}`, { data: { json: body } });
  return { ok: response.ok(), status: response.status() };
}
