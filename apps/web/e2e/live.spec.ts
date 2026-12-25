import { expect, test } from "@playwright/test";
import type { LiveSnapshot } from "@rakazo/contracts";
import { GAZE_BOT_COLORS } from "@rakazo/core";
import { captureScreenshot } from "./helpers";

test("guests can observe the live desks and switch conversations without a composer", async ({
  page,
}, testInfo) => {
  const at = "2026-01-01T08:30:00.000Z";
  const data: LiveSnapshot = {
    floor: {
      dayStart: "2026-01-01T00:00:00.000Z",
      timezone: "UTC",
      bots: ["Chief", "Product", "Design", "Code", "Test", "Review"].map((name, i) => ({
        id: name,
        name,
        color: GAZE_BOT_COLORS[i]!,
      })),
      items: [{ id: "task", botId: "Chief", status: "open", title: "Sound map", notes: "" }],
      questions: [],
      exchanges: [
        {
          id: "event",
          at,
          from: "Chief",
          to: "Code",
          kind: "request",
          itemId: "task",
          waiting: true,
          text: "Build the player",
        },
      ],
    },
    messages: [
      { id: "a", botId: "Chief", at, owner: true, text: "Make an audio map" },
      { id: "b", botId: "Code", at, owner: false, text: "Ready to test" },
    ],
    active: ["Code"],
    waiting: [],
  };
  await page.addInitScript((snapshot) => {
    class Feed extends EventTarget {
      onmessage?: (e: MessageEvent) => void;
      constructor() {
        super();
        queueMicrotask(() =>
          this.onmessage?.(
            new MessageEvent("message", { data: JSON.stringify({ data: snapshot, viewers: 1 }) }),
          ),
        );
      }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: Feed });
  }, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/live.html");
  await expect(page.getByText("Make an audio map")).toBeVisible();
  await button("查看 Code 的对话").click();
  await expect(page.getByText("Ready to test")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "live-desks");
  await page.setViewportSize({ width: 883, height: 818 });
  await button("工作台").click();
  await button("回放今天").click();
  await button("暂停").click();
  await expect(button("播放")).toBeVisible();
  await captureScreenshot(page, testInfo, "live-replay");
  await button("返回直播").click();
  await page.getByText("Sound map", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sound map" })).toBeVisible();
  await expect(page.getByRole("log")).toContainText("Build the player");
  await expect(page.getByRole("textbox")).toHaveCount(0);
});
