import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { canPickScreen, cropBounds, displaySource } from "./screen-picker.js";

vi.mock("electron", () => ({}));

const url = "https://host.example.test/app/bot";

function context(page = url) {
  const mainFrame = { url: page };
  const sender = { mainFrame, getURL: () => page };
  const owner = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  return { event, owner };
}

describe("native screen picker", () => {
  it("only accepts the current app's top frame on an eligible origin", () => {
    const { owner, event } = context();
    expect(canPickScreen(owner, url, event)).toBe(true);
    expect(canPickScreen(owner, url, context().event)).toBe(false);
    expect(canPickScreen(owner, url, { ...event, senderFrame: null })).toBe(false);
    expect(canPickScreen(owner, url, { ...event, senderFrame: context().event.senderFrame })).toBe(
      false,
    );
    expect(canPickScreen(owner, "https://other.example.test", event)).toBe(false);
    for (const page of [
      "https://host.example.test/sign-in",
      "http://lan.example.test/app/bot",
      "file:///app/bot",
    ]) {
      const denied = context(page);
      expect(canPickScreen(denied.owner, page, denied.event)).toBe(false);
    }
    const loopback = context("http://127.0.0.1:5173/app/chat");
    expect(canPickScreen(loopback.owner, "http://127.0.0.1:5173", loopback.event)).toBe(true);
  });

  it("matches the selected display, never falling back to the first monitor", () => {
    const sources = [{ display_id: "43" }, { display_id: "42" }];
    expect(displaySource(sources, 42)).toBe(sources[1]);
    expect(displaySource(sources, 0)).toBeUndefined();
    expect(displaySource([{ display_id: "" }], 0)).toBeUndefined();
    expect(displaySource([sources[0]!, sources[0]!], 43)).toBeUndefined();
  });

  it("scales fractional bounds inward and rejects invalid or empty rectangles", () => {
    const size = { width: 2560, height: 1600 };
    const region = { left: 0.25, top: 0.1, right: 0.5, bottom: 0.6 };
    expect(cropBounds(region, size)).toEqual({ x: 640, y: 160, width: 640, height: 800 });
    expect(cropBounds({ ...region, left: 0.2501, right: 0.4999 }, size)).toEqual({
      x: 641,
      y: 160,
      width: 638,
      height: 800,
    });
    for (const invalid of [
      null,
      {},
      { ...region, left: -1 },
      { ...region, top: NaN },
      { ...region, right: 0.25 },
      { ...region, bottom: 1.1 },
    ]) {
      expect(cropBounds(invalid, size)).toBeNull();
    }
  });
});
