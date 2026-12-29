import { expect, test } from "@playwright/test";
import { createNamedBot, fastSignIn, rpc } from "./helpers";

test.describe("golden full-stack user contracts (zero mocks)", () => {
  test.describe.configure({ mode: "parallel" });

  test("chat send, CJK IME Enter guard, streamed reply, and Postgres reload persistence", async ({
    page,
  }) => {
    const { botId } = await fastSignIn(page);
    const composer = page.getByRole("combobox", { name: "Message Chief", exact: true });

    // N11 contract: pressing Enter while IME is composing must NOT submit partial CJK text.
    const sendsDuringCompose: string[] = [];
    const onRequest = (req: { url: () => string; method: () => string }) => {
      if (req.method() === "POST" && req.url().endsWith("/rpc/threads/send")) {
        sendsDuringCompose.push(req.url());
      }
    };
    page.on("request", onRequest);
    const partialCjk = "陪我聊一下";
    await composer.click();
    await composer.fill(partialCjk);
    // Test raw IME Enter (isComposing=true / keyCode=229) without relying on compositionstart ref.
    await composer.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 229,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    page.off("request", onRequest);
    expect(sendsDuringCompose).toEqual([]);
    await expect(composer).toHaveValue(partialCjk);

    // Real Enter sends the message, produces a NEW streamed reply (not the seeded greeting),
    // and persists across reload.
    const beforeSend = await rpc<{ messages: Array<{ id: string; role: string }> }>(
      page,
      "threads/get",
      { botId },
    );
    const priorBotMessageIds = new Set(
      beforeSend.messages.filter((m) => m.role === "bot").map((m) => m.id),
    );
    const prompt = "hello golden contract";
    await composer.fill(prompt);
    await page.keyboard.press("Enter");
    await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        async () => {
          const snapshot = await rpc<{
            run?: { status: string } | null;
            messages: Array<{ id: string; role: string }>;
          }>(page, "threads/get", { botId });
          return (
            snapshot.messages.some((m) => m.role === "user") &&
            snapshot.messages.some((m) => m.role === "bot" && !priorBotMessageIds.has(m.id)) &&
            snapshot.run?.status !== "running"
          );
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeEditable({
      timeout: 15_000,
    });
    await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  });

  test("healthy group chat stays connected without false reconnecting banner and keeps 320px layout reachable", async ({
    page,
  }) => {
    const { botId: chiefId } = await fastSignIn(page);
    const helperId = await createNamedBot(page, "Helper");

    // Create a real group via RPC and open it in the browser.
    const group = await rpc<{ id: string }>(page, "groups/create", {
      name: "Core Team",
      botIds: [chiefId!, helperId],
    });
    await page.goto(`/app/g/${group.id}`);
    const groupComposer = page.getByRole("combobox", { name: /Message/ });
    await expect(groupComposer).toBeEditable({ timeout: 15_000 });

    // H12 contract: switching back to a cached loaded group chat transitions connection status
    // through "loading" while activeSnapshot is already present; it must NEVER flash Reconnecting.
    await expect(page.getByText("Reconnecting")).toHaveCount(0);
    await page.getByRole("button", { name: /Chief/ }).first().click();
    await expect(page.getByRole("combobox", { name: "Message Chief", exact: true })).toBeEditable({
      timeout: 15_000,
    });
    await page.evaluate(() => {
      const w = window as unknown as { __reconnectingSeen?: string[] };
      w.__reconnectingSeen = [];
      const check = () => {
        const banner = document.querySelector('[data-testid="connection-status"]');
        if (banner?.textContent?.includes("Reconnecting")) {
          w.__reconnectingSeen!.push(banner.textContent);
        }
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      (window as unknown as { __reconnectingObs?: MutationObserver }).__reconnectingObs = obs;
      check();
    });
    await page
      .getByRole("button", { name: /Core Team/ })
      .first()
      .click();
    await expect(groupComposer).toBeEditable({ timeout: 15_000 });
    const reconnectingFlashes = await page.evaluate(() => {
      const w = window as unknown as {
        __reconnectingSeen?: string[];
        __reconnectingObs?: MutationObserver;
      };
      w.__reconnectingObs?.disconnect();
      return w.__reconnectingSeen ?? [];
    });
    expect(reconnectingFlashes).toEqual([]);

    // 320px mobile viewport contract: no horizontal overflow and composer stays reachable.
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(groupComposer).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });

  test("bot creation, rename, and deletion persist cleanly across reload", async ({ page }) => {
    await fastSignIn(page);
    const botId = await createNamedBot(page, "Analyst");
    await rpc(page, "bots/update", { botId, name: "Senior Analyst" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("combobox", { name: "Message Senior Analyst", exact: true }),
    ).toBeEditable({ timeout: 15_000 });

    await rpc(page, "bots/archive", { botId });
    await rpc(page, "bots/remove", { botId });
    const remaining = await rpc<Array<{ id: string }>>(page, "bots/list", {});
    expect(remaining.some((bot) => bot.id === botId)).toBe(false);
  });
});
