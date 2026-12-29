import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { PluginInstallReceipt, PluginPreview } from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openIntegrationAdd,
  openIntegrations,
  signup,
} from "./helpers";

// Synthetic RPC responses isolate cross-surface review; API transactions are tested separately.
function listing(
  owned: PluginInstallReceipt[] = [],
  managed: { receipt: PluginInstallReceipt; ownerName: string | null }[] = [],
) {
  return { owned, managed };
}

const preview: PluginPreview = {
  source: `https://github.com/example/research-plugin/tree/${"a".repeat(40)}`,
  sourceSha: "a".repeat(40),
  digest: `sha256:${"b".repeat(64)}`,
  format: "agent-plugins",
  name: "Research plugin",
  description: "Summarize research with explicit source links.",
  version: "1.0.0",
  skills: [
    {
      name: "research",
      description: "Research a topic",
      content:
        "---\nname: research\ndescription: Research a topic\n---\nRead the sources. Keep direct quotes separate from your conclusions.",
      files: [
        { path: "examples/sources.csv", size: 512 },
        { path: "templates/research-outline.md", size: 1280 },
      ],
    },
  ],
  mcpServers: [
    {
      name: "Research service",
      transport: "streamable_http",
      endpoint: "https://research.example.test/mcp",
      headerKeys: ["Authorization"],
    },
  ],
  skipped: [{ kind: "mcp_stdio", name: "Local helper", reason: "Local commands are not imported" }],
};
function receipt(nonce: string): PluginInstallReceipt {
  return {
    id: "synthetic-plugin-install",
    clientNonce: nonce,
    source: preview.source,
    sourceSha: preview.sourceSha,
    digest: preview.digest,
    name: preview.name,
    status: "installed",
    revision: 1,
    installedAt: "2026-11-01T00:00:00.000Z",
    skills: [{ id: "synthetic-skill", name: "research" }],
    mcpServers: [
      {
        id: "synthetic-mcp",
        name: "Research service",
        endpoint: preview.mcpServers[0]!.endpoint,
        transport: "streamable_http",
      },
    ],
  };
}
async function openPlugins(page: Page) {
  await signup(page, `github-plugins-${Date.now()}@coginebot.test`, "password12", "Plugin review");
  await completeOnboarding(page);
  const chatUrl = page.url();
  const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });
  await composer.fill("Keep this draft. 保留草稿。");
  await openIntegrations(page);
  await openIntegrationAdd(page, "Install plugin");
  const panel = page.getByTestId("github-plugin-installs");
  await panel
    .getByRole("textbox", { name: "Plugin GitHub URL", exact: true })
    .fill("https://github.com/example/research-plugin");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  return { panel, chatUrl, composer };
}

test("GitHub plugin review pins the version, renders raw instructions and preserves cleanup receipts", async ({
  page,
}, testInfo) => {
  let installed: PluginInstallReceipt | null = null;
  let writes = 0;
  const removals: number[] = [];
  await page.route("**/rpc/plugins/list", (route) =>
    route.fulfill({ json: { json: listing(installed ? [installed] : []) } }),
  );
  await page.route("**/rpc/plugins/preview", (route) => route.fulfill({ json: { json: preview } }));
  await page.route("**/rpc/plugins/install", (route) => {
    const input = route.request().postDataJSON().json;
    expect(input).toMatchObject({
      source: preview.source,
      sourceSha: preview.sourceSha,
      digest: preview.digest,
    });
    expect(typeof input.clientNonce).toBe("string");
    writes += 1;
    installed = receipt(input.clientNonce);
    return route.fulfill({ json: { json: installed } });
  });
  await page.route("**/rpc/plugins/uninstall", (route) => {
    const input = route.request().postDataJSON().json;
    expect(input.installId).toBe(installed!.id);
    expect(input.expectedRevision).toBe(installed!.revision);
    removals.push(input.expectedRevision);
    installed = {
      ...installed!,
      status: removals.length === 1 ? "cleanup_failed" : "removed",
      revision: installed!.revision + 2,
    };
    return route.fulfill({ json: { json: installed } });
  });
  const { panel, chatUrl, composer } = await openPlugins(page);
  const review = panel.getByTestId("plugin-preview");
  await expect(review.getByRole("heading", { name: preview.name, exact: true })).toBeVisible();
  await review.getByText("View instructions", { exact: true }).click();
  await expect(review.locator("pre")).toHaveText(preview.skills[0]!.content);
  const references = review.getByText("Reference files (2)", { exact: true });
  const outline = review.getByText("templates/research-outline.md · 1.3 KB", { exact: true });
  await expect(outline).toBeHidden();
  await references.click();
  await expect(outline).toBeVisible();
  await expect(review.getByText(preview.mcpServers[0]!.endpoint, { exact: true })).toBeVisible();
  await review.getByText(/Skipped components/).click();
  await expect(review.getByText("Local commands are not imported", { exact: false })).toBeVisible();
  expect(writes).toBe(0);
  await review.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d011-plugin-preview");
  await page.setViewportSize({ width: 320, height: 900 });
  await expect(panel.getByRole("button", { name: "Install plugin", exact: true })).toBeVisible();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
    true,
  );
  await review.getByText("View instructions", { exact: true }).click();
  await outline.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await expect(outline).toBeInViewport();
  await captureScreenshot(page, testInfo, "d011-plugin-preview-320");
  await page.setViewportSize({ width: 1280, height: 900 });
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click();
  const row = panel.getByRole("article", { name: preview.name, exact: true });
  await expect(row.getByText("Installed", { exact: true })).toBeVisible();
  expect(writes).toBe(1);
  await row.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d011-plugin-installed");
  await row.getByRole("button", { name: "Remove plugin", exact: true }).click();
  expect(removals).toEqual([]);
  await row.getByRole("button", { name: "Confirm removal", exact: true }).click();
  await expect(row.getByText("Cleanup incomplete", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "d011-plugin-cleanup-failed");
  await row.getByRole("button", { name: "Retry cleanup", exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(removals).toEqual([1, 3]);
  await page.getByRole("button", { name: "Close integrations", exact: true }).click();
  expect(page.url()).toBe(chatUrl);
  await expect(composer).toHaveText("Keep this draft. 保留草稿。");
});

test("a lost plugin installation reply requires a read-only status check before retrying its nonce", async ({
  page,
}, testInfo) => {
  let installed: PluginInstallReceipt | null = null;
  const nonces: string[] = [];
  await page.route("**/rpc/plugins/list", (route) =>
    route.fulfill({ json: { json: listing(installed ? [installed] : []) } }),
  );
  await page.route("**/rpc/plugins/preview", (route) => route.fulfill({ json: { json: preview } }));
  await page.route("**/rpc/plugins/install", (route) => {
    const input = route.request().postDataJSON().json;
    nonces.push(input.clientNonce);
    if (nonces.length === 1) return route.abort("failed");
    installed = receipt(input.clientNonce);
    return route.fulfill({ json: { json: installed } });
  });
  const { panel } = await openPlugins(page);
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click();
  await expect(panel.getByText("Could not confirm installation.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "Check status", exact: true }).scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d011-plugin-unknown");
  await panel.getByRole("button", { name: "Check status", exact: true }).click();
  await panel.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(panel.getByRole("article", { name: preview.name, exact: true })).toBeVisible();
  expect(nonces).toHaveLength(2);
  expect(nonces[0]).toBe(nonces[1]);
});

test("a reopened pending installation can be explicitly cleaned up without replaying its install", async ({
  page,
}) => {
  let pending: PluginInstallReceipt | null = null;
  let installs = 0;
  const removals: number[] = [];
  await page.route("**/rpc/plugins/list", (route) =>
    route.fulfill({ json: { json: listing(pending ? [pending] : []) } }),
  );
  await page.route("**/rpc/plugins/preview", (route) => route.fulfill({ json: { json: preview } }));
  await page.route("**/rpc/plugins/install", (route) => {
    installs += 1;
    const input = route.request().postDataJSON().json;
    pending = { ...receipt(input.clientNonce), status: "installing", installedAt: null };
    return route.fulfill({ json: { json: pending } });
  });
  await page.route("**/rpc/plugins/uninstall", (route) => {
    const input = route.request().postDataJSON().json;
    expect(input.installId).toBe(pending!.id);
    expect(input.expectedRevision).toBe(pending!.revision);
    removals.push(input.expectedRevision);
    pending = { ...pending!, status: "removed", revision: 3 };
    return route.fulfill({ json: { json: pending } });
  });
  const { panel } = await openPlugins(page);
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click();
  await expect(panel.getByRole("article", { name: preview.name, exact: true })).toContainText(
    "Installation pending.",
  );
  await expect(panel.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel.getByRole("textbox", { name: "Plugin GitHub URL" })).toHaveCount(0);
  await openIntegrationAdd(page, "Install plugin");
  const reopened = page.getByTestId("github-plugin-installs");
  const row = reopened.getByRole("article", { name: preview.name, exact: true });
  await expect(row).toContainText("Installation pending.");
  await row.getByRole("button", { name: "Remove plugin", exact: true }).click();
  expect(removals).toEqual([]);
  await row.getByRole("button", { name: "Confirm removal", exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(reopened.getByText("No plugins installed", { exact: true })).toBeVisible();
  expect(removals).toEqual([1]);
  expect(installs).toBe(1);
});

test("a Space owner reviews attribution and explicitly cleans a member installation without replacing their draft", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const owned = { ...receipt("owner-nonce"), id: "owner-install", name: "Your plugin" };
  let managed: PluginInstallReceipt = {
    ...receipt("member-nonce"),
    id: "member-install",
    name: "Member plugin",
  };
  const removals: number[] = [];
  let installs = 0;
  await page.route("**/rpc/plugins/list", (route) =>
    route.fulfill({ json: { json: listing([owned], [{ receipt: managed, ownerName: "Alex" }]) } }),
  );
  await page.route("**/rpc/plugins/preview", (route) => route.fulfill({ json: { json: preview } }));
  await page.route("**/rpc/plugins/install", (route) => {
    installs += 1;
    return route.abort("failed");
  });
  await page.route("**/rpc/plugins/uninstall", (route) => {
    const input = route.request().postDataJSON().json;
    expect(input).toEqual({ installId: managed.id, expectedRevision: managed.revision });
    removals.push(input.expectedRevision);
    managed = {
      ...managed,
      status: removals.length === 1 ? "cleanup_failed" : "removed",
      revision: managed.revision + 2,
    };
    if (removals.length === 2) return route.abort("failed");
    return route.fulfill({ json: { json: managed } });
  });
  const { panel } = await openPlugins(page);
  const row = panel.getByRole("article", { name: "Member plugin", exact: true });
  await expect(row.getByText("Installed by Alex", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Remove plugin", exact: true }).click();
  expect(removals).toEqual([]);
  const ownRow = panel.getByRole("article", { name: "Your plugin", exact: true });
  await expect(ownRow).toBeVisible();
  await expect(ownRow.getByText("Installed by", { exact: false })).toHaveCount(0);
  await row.getByRole("button", { name: "Confirm removal", exact: true }).scrollIntoViewIfNeeded();
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
    true,
  );
  await captureScreenshot(page, testInfo, "d011-plugin-member-management");
  await row.getByRole("button", { name: "Confirm removal", exact: true }).click();
  await expect(row.getByText("Cleanup incomplete", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Retry cleanup", exact: true }).click();
  await expect(
    panel.getByText("Could not confirm removal. Refresh before retrying.", { exact: true }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(
    panel.getByTestId("plugin-preview").getByRole("heading", { name: preview.name, exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole("button", { name: "Install plugin", exact: true })).toBeVisible();
  expect(removals).toEqual([1, 3]);
  expect(installs).toBe(0);
});

test("plugin discovery keeps pinned review and guides an explicitly enabled owned connection", async ({
  page,
}, testInfo) => {
  let installed: PluginInstallReceipt | null = null;
  let server = {
    id: "synthetic-mcp",
    spaceId: "synthetic-space",
    slug: "research",
    name: "Research service",
    description: "",
    transport: "streamable_http",
    endpoint: "https://research.example.test/mcp",
    command: null,
    args: [],
    envKeys: [],
    headerKeys: ["Authorization", "X-Workspace"],
    hasSecret: true,
    enabled: false,
    oauthStatus: "none",
    allowAllTools: false,
    allowedTools: [],
    revision: 1,
    createdAt: "2026-11-02T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
  };
  const writes: unknown[] = [];
  let authorizations = 0;
  await page.route("**/rpc/plugins/list", (route) =>
    route.fulfill({ json: { json: listing(installed ? [installed] : []) } }),
  );
  await page.route("**/rpc/plugins/search", (route) =>
    route.fulfill({
      json: {
        json: {
          entries: [
            {
              id: "fixture-discovery",
              name: "Research listing",
              description: "Plan and research with linked sources.",
              registry: "Cursor",
              source: "https://github.com/example/discovered",
              installedSource: "https://github.com/example/discovered",
              keywords: [],
            },
          ],
          nextCursor: null,
          unavailableRegistries: ["xAI"],
          skippedEntries: 0,
        },
      },
    }),
  );
  await page.route("**/rpc/plugins/preview", (route) => route.fulfill({ json: { json: preview } }));
  await page.route("**/rpc/plugins/install", (route) => {
    expect(route.request().postDataJSON().json).toMatchObject({
      sourceSha: preview.sourceSha,
      digest: preview.digest,
    });
    installed = receipt(route.request().postDataJSON().json.clientNonce);
    return route.fulfill({ json: { json: installed } });
  });
  await page.route("**/rpc/mcp/servers/list", (route) =>
    route.fulfill({ json: { json: installed ? [server] : [] } }),
  );
  await page.route("**/rpc/mcp/servers/update", (route) => {
    const value = route.request().postDataJSON().json;
    expect(value.id).toBe(server.id);
    expect(value.connection.revision).toBe(server.revision);
    expect(value.config).toBeUndefined();
    writes.push(value);
    server = { ...server, enabled: value.connection.enabled, revision: server.revision + 1 };
    return route.fulfill({ json: { json: server } });
  });
  await page.route("**/rpc/mcp/oauth/begin", (route) => {
    authorizations += 1;
    return route.fulfill({
      json: {
        json: {
          status: "authorization_required",
          sessionId: "synthetic-session",
          authorizationUrl: "https://auth.example.test/authorize",
        },
      },
    });
  });
  const { panel } = await openPlugins(page);
  await panel.getByRole("textbox", { name: "Search plugins", exact: true }).fill("research");
  await panel.getByRole("button", { name: "Search", exact: true }).click();
  await expect(panel.getByText("Some registries are unavailable.", { exact: true })).toBeVisible();
  const discovery = panel.getByTestId("plugin-discovery");
  await discovery.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d012-plugin-discovery");
  await discovery.getByRole("button", { name: "Preview Research listing", exact: true }).click();
  await expect(
    panel.getByTestId("plugin-preview").getByRole("heading", { name: preview.name, exact: true }),
  ).toBeVisible();
  expect(installed).toBeNull();
  expect(writes).toEqual([]);
  expect(authorizations).toBe(0);
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click();
  const row = panel.getByRole("article", { name: preview.name, exact: true });
  await row.getByRole("button", { name: "Set up connections", exact: true }).click();
  const guide = row.getByTestId("plugin-server-setup");
  await expect(guide.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(guide.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await guide.getByRole("button", { name: "Enable connection", exact: true }).click();
  await expect(guide.getByText("Enabled", { exact: true })).toBeVisible();
  expect(writes).toEqual([{ id: server.id, connection: { revision: 1, enabled: true } }]);
  await guide.getByRole("button", { name: "Edit credentials", exact: true }).click();
  await guide.getByLabel("Authorization", { exact: true }).fill("fake-replacement");
  await guide.getByRole("button", { name: "Save credentials", exact: true }).click();
  await expect(guide.getByRole("button", { name: "Edit credentials", exact: true })).toBeEnabled();
  expect(writes[1]).toEqual({
    id: server.id,
    connection: {
      revision: 2,
      enabled: true,
      headerUpdates: { Authorization: "fake-replacement" },
    },
  });
  await expect(guide.getByLabel("Authorization", { exact: true })).toHaveCount(0);
  await guide.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d012-plugin-guided");
  await page.setViewportSize({ width: 320, height: 900 });
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
    true,
  );
  await guide.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d012-plugin-guided-320");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    window.open = () => null;
  });
  await guide.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    guide.getByText("Could not confirm sign-in. Check status or try again.", { exact: true }),
  ).toBeVisible();
  await expect(guide.getByText("Connected", { exact: true })).toHaveCount(0);
  expect(authorizations).toBe(0);
  await guide.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "d012-plugin-oauth-uncertain");
  server = { ...server, oauthStatus: "connected" };
  await guide.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(guide.getByText("Connected", { exact: true })).toBeVisible();
  expect(authorizations).toBe(0);
});

for (const coop of [true, false]) {
  test(`plugin guided sign-in opens before a delayed begin with ${coop ? "COOP" : "non-COOP"} provider isolation`, async ({
    page,
  }, testInfo) => {
    const installed = receipt("guided-oauth-nonce");
    let oauthStatus = "none";
    const server = {
      id: "synthetic-mcp",
      spaceId: "synthetic-space",
      slug: "research",
      name: "Research service",
      description: "",
      transport: "streamable_http",
      endpoint: "https://research.example.test/mcp",
      command: null,
      args: [],
      envKeys: [],
      headerKeys: [],
      hasSecret: false,
      enabled: true,
      allowAllTools: false,
      allowedTools: [],
      revision: 1,
      createdAt: "2026-11-02T00:00:00.000Z",
      updatedAt: "2026-11-02T00:00:00.000Z",
    };
    let releaseBegin!: () => void;
    const beginGate = new Promise<void>((resolve) => {
      releaseBegin = resolve;
    });
    let signalBegin!: () => void;
    const beginStarted = new Promise<void>((resolve) => {
      signalBegin = resolve;
    });
    let begins = 0;
    let completions = 0;
    let callbackUrl = "";
    await page.route("**/rpc/plugins/list", (route) =>
      route.fulfill({ json: { json: listing([installed]) } }),
    );
    await page.route("**/rpc/plugins/preview", (route) =>
      route.fulfill({ json: { json: preview } }),
    );
    await page
      .context()
      .route("**/rpc/mcp/servers/list", (route) =>
        route.fulfill({ json: { json: [{ ...server, oauthStatus }] } }),
      );
    await page.context().route("**/rpc/mcp/oauth/begin", async (route) => {
      begins += 1;
      const input = route.request().postDataJSON().json;
      expect(input.serverId).toBe(server.id);
      callbackUrl = `${input.redirectUri}?code=fake-guided-code&state=guided-session`;
      signalBegin();
      await beginGate;
      return route.fulfill({
        json: {
          json: {
            status: "authorization_required",
            sessionId: "guided-session",
            authorizationUrl: "https://plugin-auth.example.test/authorize",
          },
        },
      });
    });
    await page.context().route("https://plugin-auth.example.test/authorize", (route) =>
      route.fulfill({
        contentType: "text/html",
        headers: coop ? { "cross-origin-opener-policy": "same-origin" } : {},
        body: `<h1>Fixture sign-in</h1><a href="${callbackUrl}">Finish sign-in</a>${
          coop
            ? ""
            : `<button id="probe">Test parent isolation</button><p id="isolation"></p><script>
            document.querySelector("#probe").onclick = () => {
              if (window.opener) {
                window.opener.location = ${JSON.stringify(`${new URL(callbackUrl).origin}/fixture-parent-takeover`)};
                document.querySelector("#isolation").textContent = "Parent navigation attempted";
              } else document.querySelector("#isolation").textContent = "Parent isolated";
            };
          </script>`
        }`,
      }),
    );
    await page.context().route("**/rpc/mcp/oauth/complete", (route) => {
      expect(route.request().postDataJSON().json).toEqual({
        sessionId: "guided-session",
        state: "guided-session",
        code: "fake-guided-code",
      });
      completions += 1;
      oauthStatus = "connected";
      return route.fulfill({ json: { json: { ok: true } } });
    });
    const { panel } = await openPlugins(page);
    await panel
      .getByRole("article", { name: preview.name, exact: true })
      .getByRole("button", { name: "Set up connections", exact: true })
      .click();
    const guide = panel.getByTestId("plugin-server-setup");
    await page.evaluate(() => {
      const original = window.open.bind(window);
      window.open = (...args) => {
        const opened = original(...args);
        if (args[1]?.startsWith("rakazo-mcp-oauth-pending-"))
          (window as Window & { fixturePluginPopup?: Window | null }).fixturePluginPopup = opened;
        return opened;
      };
    });
    const popupPromise = page.waitForEvent("popup");
    await guide.getByRole("button", { name: "Sign in", exact: true }).click();
    const popup = await popupPromise;
    await beginStarted;
    expect(popup.url()).toBe("about:blank");
    expect(await popup.evaluate(() => window.name)).toMatch(/^rakazo-mcp-oauth-pending-/);
    expect(begins).toBe(1);
    expect(completions).toBe(0);
    await expect(guide.getByText("Connected", { exact: true })).toHaveCount(0);
    releaseBegin();
    await expect(
      popup.getByRole("heading", { name: "Fixture sign-in", exact: true }),
    ).toBeVisible();
    if (coop) {
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as Window & { fixturePluginPopup?: Window | null }).fixturePluginPopup
                ?.closed,
          ),
        )
        .toBe(true);
    } else {
      const parentUrl = page.url();
      const openerPresent = await popup.evaluate(() => window.opener !== null);
      if (openerPresent) {
        const takeover = page.waitForURL("**/fixture-parent-takeover");
        await popup.getByRole("button", { name: "Test parent isolation", exact: true }).click();
        await takeover;
        await testInfo.attach("provider-opener-probe", {
          body: JSON.stringify({ openerPresent, parentNavigated: true }),
          contentType: "application/json",
        });
        expect(page.url(), "Third-party provider navigated its opener").toBe(parentUrl);
      } else {
        await popup.getByRole("button", { name: "Test parent isolation", exact: true }).click();
        await expect(popup.getByText("Parent isolated", { exact: true })).toBeVisible();
        expect(page.url()).toBe(parentUrl);
        await testInfo.attach("provider-opener-probe", {
          body: JSON.stringify({ openerPresent, parentNavigated: false }),
          contentType: "application/json",
        });
      }
      expect(openerPresent).toBe(false);
    }
    await expect(guide.getByText("Connecting…", { exact: true })).toBeVisible();
    await expect(guide.getByText("Connected", { exact: true })).toHaveCount(0);
    if (coop) await captureScreenshot(popup, testInfo, "d012-plugin-oauth-popup");
    await popup.getByRole("link", { name: "Finish sign-in", exact: true }).click();
    await expect(guide.getByText("Connected", { exact: true })).toBeVisible();
    expect(begins).toBe(1);
    expect(completions).toBe(1);
    if (!popup.isClosed()) await popup.close();
  });
}
