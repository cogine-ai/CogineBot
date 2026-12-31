// @vitest-environment jsdom

import { TOOL_ACTIVITY_STORAGE_KEY } from "@rakazo/core";
import { getItemAsync, setItemAsync } from "expo-secure-store";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as ToolPreferences from "./tool-activity-preference";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(async () => {}),
}));

let preferences: typeof ToolPreferences;

function Reader() {
  return createElement("output", null, String(preferences.useToolActivity()));
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.resetModules();
  preferences = await import("./tool-activity-preference");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(createElement(Reader)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("starts off, loads the saved preference and keeps the latest switch ahead of a delayed read", async () => {
  expect(container.textContent).toBe("false");
  vi.mocked(getItemAsync).mockResolvedValueOnce("on");
  await act(preferences.loadToolActivityPreference);
  expect(getItemAsync).toHaveBeenCalledWith(TOOL_ACTIVITY_STORAGE_KEY);
  expect(container.textContent).toBe("true");
  let finish!: (value: string) => void;
  vi.mocked(getItemAsync).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const loading = preferences.loadToolActivityPreference();
  await act(async () => {
    await preferences.setToolActivityEnabled(false);
    finish("on");
    await loading;
  });
  expect(container.textContent).toBe("false");
});

it("applies rapid switches immediately and writes them in order even after storage failure", async () => {
  let release!: () => void;
  vi.mocked(setItemAsync).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  vi.mocked(setItemAsync).mockRejectedValueOnce(new Error("Unavailable"));
  act(() => {
    void preferences.setToolActivityEnabled(true);
  });
  expect(container.textContent).toBe("true");
  await Promise.resolve();
  act(() => {
    void preferences.setToolActivityEnabled(false);
  });
  expect(container.textContent).toBe("false");
  expect(setItemAsync).toHaveBeenCalledOnce();
  await act(async () => {
    release();
    await preferences.setToolActivityEnabled(true);
  });
  expect(vi.mocked(setItemAsync).mock.calls.map(([, value]) => value)).toEqual(["on", "off", "on"]);
  expect(container.textContent).toBe("true");
});
