import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type {
  AppBootstrap,
  Connection,
  ConnectionCatalogItem,
  NativeConfigInput,
  NativeConfigStatus,
  Routine,
} from "@rakazo/contracts";
import { activeBotId, captureScreenshot, completeOnboarding, rpc, signup } from "./helpers";

const prefix = "https://www.googleapis.com/auth/";
const addedApps = [
  ["gmail", "Gmail"],
  ["google-drive", "Google Drive"],
  ["google-docs", "Google Docs"],
  ["google-sheets", "Google Sheets"],
  ["google-slides", "Google Slides"],
  ["google-tasks", "Google Tasks"],
  ["github", "GitHub"],
  ["linear", "Linear"],
  ["slack", "Slack"],
] as const;

async function start(page: Page, name: string) {
  await signup(
    page,
    `native-batch2-${name}-${Date.now()}@rakazo.test`,
    "password12",
    "Native batch two",
  );
  await completeOnboarding(page);
}

/** Real instance RPC/OAuth persistence; only the remote HTTP authority is an emulator. */
async function nativeFixtureAccount(
  page: Page,
  appId: "gmail" | "google-drive" | "slack",
  testInfo: TestInfo,
): Promise<Connection> {
  const input: NativeConfigInput = {
    appId,
    label: `E2E ${appId} ${crypto.randomUUID()}`,
    ownership: "byo",
    credentialKind: appId === "slack" ? "bot_token" : "oauth",
    enabled: true,
    actor: appId === "slack" ? "bot" : "user",
    scopes:
      appId === "slack"
        ? ["channels:read", "app_mentions:read", "channels:history", "im:read", "im:history"]
        : [
            "openid",
            "email",
            prefix + (appId === "gmail" ? "gmail.readonly" : "drive.metadata.readonly"),
          ],
    capabilities: [],
    knowledgeBaseIds: [],
    ...(appId === "slack"
      ? {}
      : { clientId: `e2e-native-${appId}`, clientSecret: "synthetic-client-secret" }),
  };
  // Seed only the isolated harness's application prerequisite. Account grants,
  // resource verification and Routine persistence still cross the actual API.
  const denied = await page.request.post("/rpc/nativeConnectors/save", { data: { json: input } });
  expect(denied.status()).toBe(403);
  expect(process.env.DATABASE_URL).toBeTruthy();
  expect(process.env.ENCRYPTION_KEY).toBeTruthy();
  const [{ createDb }, { NativeConfigStore }, { EncryptedSecretStore }] = await Promise.all([
    import("../../../packages/db/src/index"),
    import("../../../packages/adapters/src/native-connectors/config"),
    import("../../../packages/adapters/src/secrets"),
  ]);
  const db = createDb(process.env.DATABASE_URL!, {
    poolMax: 2,
    applicationName: "native-batch2-browser-fixture",
  });
  const secrets = new EncryptedSecretStore(process.env.ENCRYPTION_KEY!);
  let config: NativeConfigStatus;
  try {
    const { me } = await rpc<AppBootstrap>(page, "bootstrap", { botId: activeBotId(page) });
    config = await new NativeConfigStore(db.prisma, secrets, process.env.API_URL!).save(
      input,
      {
        userId: me.userId,
        spaceId: me.spaceId,
        operationId: "native-batch2-browser-fixture",
        traceId: crypto.randomUUID(),
        signal: new AbortController().signal,
      },
      true,
    );
    await testInfo.attach("native-application-fixture", {
      contentType: "application/json",
      body: JSON.stringify({
        id: config.id,
        appId,
        label: config.label,
        kind: config.credentialKind,
        seededApplicationOnly: true,
      }),
    });
  } finally {
    await db.prisma.$disconnect();
    await db.pool.end();
    await secrets.close();
  }
  const pending = await rpc<{ connectionId: string; authorizationUrl: string | null }>(
    page,
    "nativeConnectors/begin",
    {
      configId: config.id,
      ...(appId === "slack" ? { credential: "xoxb-e2e-native-batch2" } : {}),
    },
  );
  if (pending.authorizationUrl) {
    const launch = new URL(pending.authorizationUrl);
    const callback = new URL("/api/connectors/oauth/callback", launch);
    callback.searchParams.set("state", launch.searchParams.get("state")!);
    callback.searchParams.set("code", "e2e-native-read-only");
    const result = await page.request.get(callback.toString());
    expect(result.ok(), await result.text()).toBe(true);
  }
  const connected = await rpc<Connection>(page, "connections/complete", {
    connectionId: pending.connectionId,
  });
  expect(connected.status).toBe("connected");
  return connected;
}

for (const appId of ["gmail", "google-drive", "slack"] as const) {
  test(`${appId} event saves through real authorization and resource verification, then returns to the Routine list`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await start(page, `routine-${appId}`);
    const botId = activeBotId(page);
    const account = await nativeFixtureAccount(page, appId, testInfo);
    const catalog = await rpc<ConnectionCatalogItem[]>(page, "connections/catalog", {});
    for (const [id] of addedApps)
      expect(catalog.some((entry) => entry.connectorId === "native" && entry.slug === id)).toBe(
        true,
      );
    await page.getByTitle("Agent computer").click();
    await page.getByRole("button", { name: "Create Routine", exact: true }).click();
    await page.getByRole("switch", { name: "Active", exact: true }).click();
    await expect(page.getByRole("switch", { name: "Active", exact: true })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await page.getByLabel("Name", { exact: true }).fill(`Native ${appId} review`);
    await page.getByLabel("Instruction", { exact: true }).fill("Read this configured event.");
    await page.getByRole("button", { name: "Add trigger", exact: true }).click();
    await page.getByRole("menuitem", { name: "Application event", exact: true }).click();
    await page.getByLabel("Account", { exact: true }).selectOption(account.id);
    const kind =
      appId === "gmail"
        ? "gmail.message_received"
        : appId === "google-drive"
          ? "drive.file_changed"
          : "slack.app_mention";
    await page.getByLabel("Event", { exact: true }).selectOption(kind);
    const field = page.getByLabel(
      appId === "gmail"
        ? "Label IDs (any match, one per line)"
        : appId === "google-drive"
          ? "File ID"
          : "Channel ID",
      { exact: true },
    );
    await field.fill("not-an-authorized-fixture-resource");
    await page.getByRole("button", { name: "Save event changes", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Save event changes", exact: true }),
    ).toBeEnabled();
    await field.fill(
      appId === "gmail" ? "INBOX" : appId === "google-drive" ? "e2e-drive-file" : "CE2ENATIVE",
    );
    await page.getByRole("button", { name: "Connect an account", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Integrations", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close integrations", exact: true }).click();
    await expect(page.getByLabel("Account", { exact: true })).toHaveValue(account.id);
    await expect(field).toHaveValue(
      appId === "gmail" ? "INBOX" : appId === "google-drive" ? "e2e-drive-file" : "CE2ENATIVE",
    );
    await page.getByRole("button", { name: "Save event changes", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    const routines = await rpc<Routine[]>(page, "routines/list", { botId });
    const saved = routines.find((row) => row.name === `Native ${appId} review`)!;
    expect(saved.active).toBe(false);
    expect(saved.crons).toEqual([]);
    expect(saved.nativeTriggers).toHaveLength(1);
    expect(saved.nativeTriggers![0]).toMatchObject({ connectionId: account.id, spec: { kind } });
    await captureScreenshot(page, testInfo, `native-batch2-${appId}-routine`);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByText(`Native ${appId} review`, { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}
