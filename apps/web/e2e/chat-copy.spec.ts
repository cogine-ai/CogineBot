import { createServer, request } from "node:http";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "./helpers";

const fixture = "/e2e/fixtures/chat-copy.html";

test("copies all chat formats on non-localhost HTTP", async ({ browser, baseURL }, testInfo) => {
  // Forward the fixture server over HTTP without granting clipboard permissions
  // or changing Chromium's trust rules for the non-loopback origin.
  const origin = "http://clipboard.test";
  const proxy = createServer((incoming, response) => {
    const url = new URL(incoming.url!, origin);
    if (url.origin !== origin || incoming.method !== "GET") {
      response.writeHead(404).end();
      return;
    }
    const upstream = request(baseURL!, { path: url.pathname + url.search }, (result) => {
      response.writeHead(result.statusCode!, result.headers);
      result.pipe(response);
    });
    upstream.on("error", () => response.writeHead(502).end());
    upstream.end();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const context = await browser.newContext({
      proxy: { server: `http://127.0.0.1:${address.port}` },
    });
    try {
      const page = await context.newPage();
      await page.goto(origin + fixture);
      expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
      expect(await page.evaluate(() => typeof navigator.clipboard)).toBe("undefined");

      const paste = page.getByRole("textbox", { name: "Paste verification" });
      for (const [name, expected] of [
        ["Copy", "Example message"],
        ["Copy code", "const n = 7;\n"],
        ["Copy rows", "Item\tQty\nPear\t7"],
      ]) {
        if (name === "Copy") {
          await page.getByText("Example message", { exact: true }).hover();
          await page.getByRole("button", { name: "More" }).click();
        }
        const trigger = page.getByRole(name === "Copy" ? "menuitem" : "button", {
          name,
          exact: true,
        });
        await trigger.hover();
        await captureScreenshot(page, testInfo, `before-${name}`);
        if (name === "Copy code") {
          await trigger.evaluate((button) => {
            button.addEventListener(
              "click",
              () => {
                const text = document.querySelector("p")!.firstChild! as Text;
                document.getSelection()!.setBaseAndExtent(text, 7, text, 0);
                document.addEventListener(
                  "copy",
                  () => {
                    text.data = "X";
                  },
                  { once: true },
                );
              },
              { capture: true, once: true },
            );
          });
        }
        await trigger.click();
        if (name === "Copy code") await expect(page.getByText("X", { exact: true })).toBeVisible();
        if (name !== "Copy") await expect(page.locator(":focus")).toHaveAccessibleName("Copied");
        await paste.fill("");
        await paste.press("ControlOrMeta+v");
        await expect(paste).toHaveValue(expected, { timeout: 3000 });
        await captureScreenshot(page, testInfo, `after-${name}`);
      }
    } finally {
      await context.close();
    }
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

test("uses the async clipboard on a secure origin", async ({ page }) => {
  await page.goto(fixture);
  expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
  await page.context().grantPermissions(["clipboard-write"]);
  await page.evaluate(() => {
    document.execCommand = () => {
      throw new Error("Unexpected legacy copy");
    };
  });
  await page.getByRole("button", { name: "Copy code" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeFocused();
  const paste = page.getByRole("textbox", { name: "Paste verification" });
  await paste.press("ControlOrMeta+v");
  await expect(paste).toHaveValue("const n = 7;\n");
});

test("reports a denied write and unsuccessful fallback", async ({ page }) => {
  await page.goto(fixture);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      Promise.reject(new DOMException("Test denial", "NotAllowedError"));
    document.execCommand = () => false;
    const text = document.querySelector("p")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 7, text, 0);
  });

  const code = page.getByRole("button", { name: "Copy code" });
  await code.press("Enter");
  await expect(page.getByText("Copy failed", { exact: true })).toBeVisible();
  await expect(code).toBeFocused();
  await expect(page.getByRole("button", { name: "Copied" })).toHaveCount(0);
  expect(
    await page.evaluate(() => {
      const selection = document.getSelection()!;
      return [selection.toString(), selection.anchorOffset, selection.focusOffset];
    }),
  ).toEqual(["Example", 7, 0]);

  await page.getByRole("button", { name: "Copy rows" }).click();
  await expect(page.getByTestId("table-card").getByRole("status")).toHaveText("Copy failed");
  await expect(page.getByRole("button", { name: "Copied" })).toHaveCount(0);

  await page.getByText("Example message", { exact: true }).hover();
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Copy", exact: true }).click();
  await expect(page.getByTestId("message-hover-actions").getByRole("status")).toHaveText(
    "Copy failed",
  );
});

test("keeps a successful clipboard result when the original selection changes", async ({
  page,
}) => {
  await page.goto(fixture);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      Promise.reject(new DOMException("Test denial", "NotAllowedError"));
    const text = document.querySelector("p")!.firstChild! as Text;
    document.getSelection()!.setBaseAndExtent(text, 7, text, 0);
    document.addEventListener(
      "copy",
      () => {
        text.data = "X";
      },
      { once: true },
    );
  });
  await page.getByRole("button", { name: "Copy code" }).press("Enter");
  await expect(page.getByRole("button", { name: "Copied" })).toBeFocused({ timeout: 3000 });
  const paste = page.getByRole("textbox", { name: "Paste verification" });
  await paste.press("ControlOrMeta+v");
  await expect(paste).toHaveValue("const n = 7;\n");
});

for (const outcome of ["copied", "failed", "moved focus"] as const) {
  test(`message copy after async denial preserves focus: ${outcome}`, async ({
    page,
  }, testInfo) => {
    await page.goto(fixture);
    await page.evaluate((outcome) => {
      navigator.clipboard.writeText = async () => {
        if (outcome === "moved focus") {
          await new Promise<void>((resolve) => {
            document.addEventListener("fixture-deny-write", () => resolve(), { once: true });
          });
        }
        throw new DOMException("Test denial", "NotAllowedError");
      };
      const copy = document.execCommand.bind(document);
      document.execCommand = (command) => {
        const result = outcome === "failed" ? false : copy(command);
        document.querySelector("main")!.dataset.copyResult = String(result);
        return result;
      };
    }, outcome);

    const paste = page.getByRole("textbox", { name: "Paste verification" });
    await paste.fill("Original clipboard");
    await paste.press("ControlOrMeta+a");
    await paste.press("ControlOrMeta+c");
    await paste.fill("");

    const more = page.getByRole("button", { name: "More" });
    await page.getByText("Example message", { exact: true }).hover();
    await more.click();
    const item = page.getByRole("menuitem", { name: "Copy", exact: true });
    await item.hover();
    await captureScreenshot(page, testInfo, "before-message-copy");
    await item.click();
    if (outcome === "moved focus") {
      await expect(page.getByRole("menu")).toHaveCount(0);
      await paste.fill("New selection");
      await paste.press("Home");
      await paste.press("Shift+End");
      await page.evaluate(() => document.dispatchEvent(new Event("fixture-deny-write")));
    }

    await expect(page.locator("main")).toHaveAttribute(
      "data-copy-result",
      outcome === "failed" ? "false" : "true",
    );
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(outcome === "moved focus" ? paste : more).toBeFocused({ timeout: 3000 });
    await captureScreenshot(page, testInfo, "after-message-copy");
    if (outcome === "failed") {
      await expect(page.getByTestId("message-hover-actions").getByRole("status")).toHaveText(
        "Copy failed",
      );
      await paste.press("ControlOrMeta+v");
      await expect(paste).toHaveValue("Original clipboard");
      return;
    }
    if (outcome === "moved focus") {
      expect(
        await paste.evaluate((field: HTMLTextAreaElement) => [
          field.selectionStart,
          field.selectionEnd,
        ]),
      ).toEqual([0, "New selection".length]);
    }
    await paste.press("ControlOrMeta+v");
    await expect(paste).toHaveValue("Example message");
  });
}

test("keeps the copy result when an input stops supporting selection", async ({ page }) => {
  await page.goto(fixture);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new DOMException("Test denial", "NotAllowedError");
    };
    const input = document.createElement("input");
    input.setAttribute("aria-label", "Changing input");
    input.value = "123";
    document.querySelector("main")!.append(input);
    input.setSelectionRange(0, 2);
    input.addEventListener(
      "keydown",
      () => {
        document.querySelector<HTMLButtonElement>('[aria-label="Copy code"]')!.click();
      },
      { once: true },
    );
    document.addEventListener(
      "copy",
      () => {
        input.type = "number";
      },
      { once: true },
    );
  });
  await page.getByRole("textbox", { name: "Changing input" }).press("F2");
  await expect(page.getByRole("spinbutton", { name: "Changing input" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible({ timeout: 3000 });
  const paste = page.getByRole("textbox", { name: "Paste verification" });
  await paste.press("ControlOrMeta+v");
  await expect(paste).toHaveValue("const n = 7;\n");
});
