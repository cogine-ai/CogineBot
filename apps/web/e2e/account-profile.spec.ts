import { expect, test } from "@playwright/test";
import type {
  Bot,
  Me,
  Routine,
  UsageRecord,
  UsageRecordsPage,
  UsageSummary,
} from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openNewBot,
  openUserSettings,
  rpc,
  signup,
} from "./helpers";

test.use({ timezoneId: "Asia/Taipei" });

test("usage records page through the current member's events only", async ({
  baseURL,
  playwright,
}) => {
  const databaseUrl = process.env.DATABASE_URL;
  const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
  test.skip(
    !databaseUrl || !isolatedDatabase || process.env.SANDBOX_PROVIDER !== "fake",
    "Requires the isolated verification database",
  );
  const connection = new URL(databaseUrl!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
  expect(connection.pathname).toBe(`/${isolatedDatabase}`);

  const options = { baseURL, extraHTTPHeaders: { origin: baseURL! } };
  const member = await playwright.request.newContext(options);
  const outsider = await playwright.request.newContext(options);
  const { createDb } = await import("../../../packages/db/src/index");
  const db = createDb(connection.toString(), { poolMax: 1 });
  try {
    async function signupMember(client: typeof member, name: string): Promise<Me> {
      const signupResponse = await client.post("/api/auth/sign-up/email", {
        data: { email: `usage-${name}-${Date.now()}@example.test`, password: "password12", name },
      });
      expect(signupResponse.ok()).toBe(true);
      const response = await client.post("/rpc/me", { data: { json: {} } });
      expect(response.ok()).toBe(true);
      return (await response.json()).json;
    }
    const { spaceId, userId } = await signupMember(member, "member");
    const other = await signupMember(outsider, "outsider");
    const created = await member.post("/rpc/spaces/create", {
      data: { json: { name: "Second usage space" } },
    });
    expect(created.ok()).toBe(true);
    const { json: second } = (await created.json()) as { json: { id: string } };
    const record = {
      spaceId,
      userId,
      provider: "fixture-provider",
      model: "fixture-model",
      createdAt: new Date("2026-04-03T13:20:00.000Z"),
    };
    const prefix = `usage-${userId}`;
    const ids = Array.from({ length: 104 }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}`);
    await db.prisma.usageRecord.createMany({
      data: [
        ...ids.map((id, i) => ({
          ...record,
          id,
          inputTokens: 19,
          totalTokens: i === 102 ? 0 : null,
        })),
        { ...record, id: `${prefix}-older`, createdAt: new Date("2026-04-02T12:00:00.000Z") },
        { ...record, id: `${prefix}-other-user`, userId: other.userId },
        { ...record, id: `${prefix}-other-space`, spaceId: second.id },
        { ...record, id: `${prefix}-forbidden`, spaceId: other.spaceId },
      ],
    });

    type Cursor = NonNullable<UsageRecordsPage["nextCursor"]>;
    const request = (spaceId: string, cursor?: Cursor) =>
      member.post("/rpc/usage/records", {
        headers: { "x-rakazo-space-id": spaceId },
        data: { json: { cursor } },
      });
    const read = async (spaceId: string, cursor?: Cursor): Promise<UsageRecordsPage> => {
      const response = await request(spaceId, cursor);
      expect(response.status()).toBe(200);
      return (await response.json()).json;
    };

    const first = await read(spaceId);
    expect(first.records.slice(0, 2)).toEqual([
      {
        id: ids[103],
        provider: record.provider,
        model: record.model,
        createdAt: record.createdAt.toISOString(),
        totalTokens: null,
      },
      {
        id: ids[102],
        provider: record.provider,
        model: record.model,
        createdAt: record.createdAt.toISOString(),
        totalTokens: 0,
      },
    ]);
    expect(first.nextCursor).not.toBeNull();
    const received = [...first.records];
    let cursor = first.nextCursor;
    while (cursor) {
      const earlier = await read(spaceId, cursor);
      expect(earlier.records.length).toBeGreaterThan(0);
      expect(earlier.nextCursor).not.toEqual(cursor);
      received.push(...earlier.records);
      expect(received.length).toBeLessThanOrEqual(ids.length + 1);
      cursor = earlier.nextCursor;
    }
    expect(received.map((row) => row.id)).toEqual([...ids.reverse(), `${prefix}-older`]);
    expect((await read(second.id)).records.map((row) => row.id)).toEqual([`${prefix}-other-space`]);
    const legacy = await member.post("/rpc/usage/list", { data: { json: {} } });
    expect(legacy.status()).toBe(200);
    const { json: legacyRows } = (await legacy.json()) as { json: UsageRecord[] };
    expect(legacyRows).toHaveLength(100);
    expect(legacyRows[0]).toMatchObject({ inputTokens: 19, provider: record.provider });
    expect((await request(other.spaceId)).status()).toBe(403);
    expect(
      (
        await outsider.post("/rpc/usage/records", {
          headers: { "x-rakazo-space-id": spaceId },
          data: { json: {} },
        })
      ).status(),
    ).toBe(403);
  } finally {
    await member.dispose();
    await outsider.dispose();
    await db.prisma.$disconnect();
    await db.pool.end();
  }
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`usage shows recorded event totals in ${colorScheme} mode`, async ({ page }, testInfo) => {
    const databaseUrl = process.env.DATABASE_URL;
    const isolatedDatabase = process.env.VERIFY_ISOLATED_DATABASE;
    test.skip(
      !databaseUrl || !isolatedDatabase || process.env.SANDBOX_PROVIDER !== "fake",
      "Requires the isolated verification database",
    );
    const connection = new URL(databaseUrl!);
    expect(["127.0.0.1", "localhost", "[::1]"]).toContain(connection.hostname);
    expect(connection.pathname).toBe(`/${isolatedDatabase}`);

    await page.emulateMedia({ colorScheme });
    if (colorScheme === "dark") await page.setViewportSize({ width: 375, height: 760 });
    await signup(page, `usage-${colorScheme}-${Date.now()}@example.test`, "password12", "Usage QA");
    await completeOnboarding(page);
    const { spaceId, userId } = await rpc<Me>(page, "me", {});
    const { createDb } = await import("../../../packages/db/src/index");
    const db = createDb(connection.toString(), { poolMax: 1 });
    const attribution = { spaceId, userId, provider: "Example provider" };
    try {
      await db.prisma.usageRecord.createMany({
        data: [
          {
            ...attribution,
            model: "example/research-model",
            parentRunId: "sample-run-a",
            totalTokens: 201,
            createdAt: new Date("2026-04-03T13:20:00.000Z"),
          },
          {
            ...attribution,
            model: "example/fast-model",
            parentRunId: "sample-run-a",
            totalTokens: 0,
            createdAt: new Date("2026-04-03T13:19:00.000Z"),
          },
          {
            ...attribution,
            model: "example/legacy-model-with-a-long-name",
            parentRunId: "sample-run-b",
            inputTokens: 15,
            outputTokens: 10,
            totalTokens: null,
            createdAt: new Date("2026-04-03T13:18:00.000Z"),
          },
        ],
      });
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }

    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    // The saved account zone wins over the browser's Asia/Taipei zone.
    await rpc(page, "preferences/update", { timezone: "UTC" });
    await page.reload();
    if (colorScheme === "dark") {
      await page.getByRole("button", { name: "Open navigation" }).click();
    }
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const recordsResponse = page.waitForResponse((response) =>
      response.url().endsWith("/rpc/usage/records"),
    );
    await openUserSettings(page, "usage");
    expect((await recordsResponse).status()).toBe(200);
    const usage = page.getByTestId("usage-settings");
    const rows = usage.getByRole("row");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText("example/research-model");
    await expect(rows.nth(1)).toContainText("1:20 PM");
    await expect(rows.nth(1).getByRole("cell", { name: "201", exact: true })).toBeVisible();
    await expect(rows.nth(2).getByRole("cell", { name: "0", exact: true })).toBeVisible();
    await expect(rows.nth(3).getByRole("cell", { name: "Not recorded" })).toBeVisible();
    await expect(usage.getByText("Example provider", { exact: true })).toHaveCount(3);
    expect(await usage.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(pageErrors).toEqual([]);
    await captureScreenshot(
      page,
      testInfo,
      `a5-usage-records-${colorScheme === "dark" ? "narrow" : "desktop"}`,
    );

    const summary = await rpc<UsageSummary>(page, "usage/summary", {});
    expect(summary).toMatchObject({
      totalTokens: 201,
      modelCalls: 3,
      modelCallsMissingTotalTokens: 1,
      runs: 2,
    });
  });
}

test("account timezone adopts once, survives reload and Space changes, and retains errors", async ({
  page,
}, testInfo) => {
  await signup(page, `account-timezone-${Date.now()}@example.test`, "password12", "Account clock");
  await completeOnboarding(page);
  await expect.poll(async () => (await rpc<Me>(page, "me", {})).timezone).toBe("Asia/Taipei");
  await openUserSettings(page);
  const timezone = page.getByTestId("timezone-select");
  await expect(timezone).toHaveValue("Asia/Taipei");
  await page.route("**/rpc/preferences/update", (route) => route.abort("failed"));
  await timezone.selectOption("UTC");
  await expect(page.getByRole("alert")).toContainText("Couldn't update your timezone");
  await expect(timezone).toHaveValue("Asia/Taipei");
  await page.unroute("**/rpc/preferences/update");
  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/preferences/update") && response.ok(),
  );
  await timezone.selectOption("UTC");
  expect((await saved).request().headers()).not.toHaveProperty("x-rakazo-space-id");
  await expect(timezone).toHaveValue("UTC");
  await timezone.scrollIntoViewIfNeeded();
  await expect(timezone).toBeVisible();
  await captureScreenshot(page, testInfo, "a5-account-timezone");
  await page.reload();
  await expect.poll(async () => (await rpc<Me>(page, "me", {})).timezone).toBe("UTC");
  const space = await rpc<{ id: string }>(page, "spaces/create", { name: "Other clock Space" });
  await page.reload();
  const otherSpace = page
    .locator("aside")
    .first()
    .locator(`[data-sidebar-group^="space:${space.id}:"]`);
  await otherSpace.getByRole("button", { name: "Other clock Space", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("rakazo:space-id")))
    .toBe(space.id);
  await completeOnboarding(page);
  await openUserSettings(page);
  await expect(timezone).toHaveValue("UTC");
  const savedAfterSwitch = page.waitForResponse(
    (response) => response.url().includes("/rpc/preferences/update") && response.ok(),
  );
  await timezone.selectOption("Asia/Taipei");
  expect((await savedAfterSwitch).request().headers()).not.toHaveProperty("x-rakazo-space-id");
  await expect.poll(async () => (await rpc<Me>(page, "me", {})).timezone).toBe("Asia/Taipei");
});

test("bot description and raw rules save independently, with a visible stale-edit conflict", async ({
  page,
}, testInfo) => {
  await signup(page, `profile-rules-${Date.now()}@example.test`, "password12", "Profile editor");
  await completeOnboarding(page);
  await openNewBot(page);
  const form = page.getByTestId("create-bot-form");
  await form.getByRole("button", { name: "Blank bot", exact: true }).click();
  const original = "  # Private rules\n\nKeep every blank line.\n\n";
  await form.getByLabel("Name", { exact: true }).fill("Separate profile");
  await form.getByLabel("Description", { exact: true }).fill("Public division");
  await form.getByLabel("Instructions", { exact: true }).fill(original);
  await captureScreenshot(page, testInfo, "a5-create-independent-instructions");
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByPlaceholder("Message Separate profile")).toBeVisible();
  const botId = activeBotId(page);
  expect(await rpc<Bot>(page, "bots/get", { botId })).toMatchObject({
    description: "Public division",
    instructions: original,
  });
  await page.locator("main").getByRole("button", { name: "Separate profile", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  const instructions = settings.getByRole("textbox", { name: "Instructions", exact: true });
  const description = settings.getByRole("textbox", { name: "Description", exact: true });
  await expect(instructions).toHaveValue(original);
  await description.fill("Updated public division");
  await description.press("Tab");
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).description)
    .toBe("Updated public division");
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe(original);
  const draft = "  My unsaved rules\n\n";
  await instructions.fill(draft);
  await rpc(page, "bots/update", {
    botId,
    instructions: "Collaborator rules",
    expectedInstructions: original,
  });
  await instructions.blur();
  const loadLatest = settings.getByRole("button", {
    name: "Load latest version",
    exact: true,
  });
  await expect(loadLatest).toBeVisible();
  await expect(instructions).toHaveValue(draft);
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe("Collaborator rules");
  await loadLatest.scrollIntoViewIfNeeded();
  await expect(loadLatest).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "a5-instructions-conflict");
  await description.fill("Safe other settings");
  await description.blur();
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).description)
    .toBe("Safe other settings");
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe("Collaborator rules");
  await loadLatest.click();
  await expect(instructions).toHaveValue("Collaborator rules");
  await instructions.fill("");
  await instructions.press("Tab");
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).instructions)
    .toBe("");
  await page.reload();
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe("");
});

test("new routines use the account clock while saved routines retain their schedule", async ({
  page,
}, testInfo) => {
  await signup(page, `routine-account-${Date.now()}@example.test`, "password12", "Routine clock");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc(page, "preferences/update", { timezone: "Asia/Kolkata" });
  const routine = await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Saved Tokyo schedule",
    prompt: "Keep this schedule",
    crons: ["0 9 * * *"],
    timezone: "Asia/Tokyo",
    active: true,
  });
  await page.reload();
  await page.getByTitle("Agent computer").click();
  await page.getByRole("button", { name: "Create Routine" }).click();
  await expect(page.getByText("Asia/Kolkata", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "a5-new-routine-account-clock");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: /Saved Tokyo schedule/ }).click();
  await expect(page.getByText("Asia/Tokyo", { exact: true })).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Renamed Tokyo schedule");
  const saved = page.waitForResponse(
    (response) => response.url().includes("/rpc/routines/update") && response.ok(),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await saved;
  const updated = (await rpc<Routine[]>(page, "routines/list", { botId })).find(
    (item) => item.id === routine.id,
  );
  expect(updated).toMatchObject({
    timezone: routine.timezone,
    crons: routine.crons,
    nextRunAt: routine.nextRunAt,
  });
  await captureScreenshot(page, testInfo, "a5-existing-routine-clock");
});

test("oversized instructions stay intact and are rejected before profile writes", async ({
  page,
}, testInfo) => {
  await signup(page, `rules-limit-${Date.now()}@example.test`, "password12", "Rules limit");
  await completeOnboarding(page);
  await openNewBot(page);
  const form = page.getByTestId("create-bot-form");
  await form.getByRole("button", { name: "Blank bot", exact: true }).click();
  const rules = "R".repeat(20_001);
  await form.getByRole("textbox", { name: "Name", exact: true }).fill("Full rules draft");
  const createRules = form.getByRole("textbox", { name: "Instructions", exact: true });
  await createRules.fill(rules);
  await expect(createRules).toHaveValue(rules);
  let creates = 0;
  let updates = 0;
  page.on("request", (request) => {
    if (request.url().includes("/rpc/bots/create")) creates++;
    if (request.url().includes("/rpc/bots/update")) updates++;
  });
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await expect(
    form.getByText("Instructions must be at most 20000 characters", { exact: true }),
  ).toBeVisible();
  await expect(createRules).toHaveValue(rules);
  expect(creates).toBe(0);
  await createRules.fill("Accepted rules");
  await form.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByPlaceholder("Message Full rules draft")).toBeVisible();
  const botId = activeBotId(page);
  await page.locator("main").getByRole("button", { name: "Full rules draft", exact: true }).click();
  const settings = page.getByTestId("bot-settings");
  const editRules = settings.getByRole("textbox", { name: "Instructions", exact: true });
  await editRules.fill(rules);
  await editRules.press("Tab");
  await expect(
    settings.getByText("Instructions must be at most 20000 characters", { exact: true }),
  ).toBeVisible();
  await expect(editRules).toHaveValue(rules);
  expect(updates).toBe(0);
  expect((await rpc<Bot>(page, "bots/get", { botId })).instructions).toBe("Accepted rules");
  await captureScreenshot(page, testInfo, "a5-instructions-limit-preserves-draft");
});
