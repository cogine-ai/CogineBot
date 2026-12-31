// @vitest-environment jsdom
import type { DesktopWindowState } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopDock } from "./DesktopDock";

const windows = vi.fn();
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts[0] }),
}));

const state: DesktopWindowState = {
  t3: true,
  windows: [
    { id: "0x01000010", app: "browser" },
    { id: "0x02000011", app: "t3" },
  ],
  activeId: "0x02000011",
};
const surface = { current: document.createElement("div") };
const container = document.createElement("div");
const onScreen = vi.fn();
let root: ReturnType<typeof createRoot>;
let notify: () => void;
const render = (controlReady: boolean) =>
  act(async () => {
    root.render(
      <DesktopDock
        botId="bot"
        remote
        surface={surface}
        controlReady={controlReady}
        hasScreen
        home={false}
        open={[]}
        front={undefined}
        onApp={vi.fn()}
        onHome={vi.fn()}
        onScreen={onScreen}
      />,
    );
  });
const browser = () => container.querySelector<HTMLButtonElement>('[aria-label="Browser"]')!;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperties(surface.current, {
    clientWidth: { value: 771 },
    clientHeight: { value: 669 },
  });
  windows.mockReset().mockResolvedValue(state);
  vi.stubGlobal("fetch", async (request: Request) => {
    expect(new URL(request.url).pathname).toBe("/rpc/computer/windows");
    return Response.json({ json: await windows((await request.json()).json) });
  });
  document.body.append(container);
  root = createRoot(container);
  await render(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("unlocks apps after an interrupted launch even if the request never settles", async () => {
  windows.mockReturnValueOnce(new Promise(() => {}));
  await act(async () => browser().click());
  expect(windows).toHaveBeenCalledWith({ botId: "bot", action: { kind: "browser" } });
  expect(browser().disabled).toBe(true);
  await render(false);
  await render(true);
  expect(browser().disabled).toBe(false);
});

it("does not replace a completed launch with a resize snapshot requested during launch", async () => {
  let launch!: (value: DesktopWindowState) => void;
  let resize!: (value: DesktopWindowState) => void;
  windows
    .mockReturnValueOnce(
      new Promise((resolve) => {
        launch = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resize = resolve;
      }),
    );
  await act(async () => browser().click());
  notify();
  await act(async () => vi.advanceTimersByTimeAsync(200));
  await act(async () => launch({ ...state, activeId: "0x01000010" }));
  await act(async () => resize(state));
  expect(browser().getAttribute("aria-pressed")).toBe("true");
});
