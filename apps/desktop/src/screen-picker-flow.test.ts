import { EventEmitter } from "node:events";
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  MenuItem,
  MenuItemConstructorOptions,
} from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickScreen, screenPickerMenu } from "./screen-picker.js";

const url = "https://host.example.test/app/bot";

const native = vi.hoisted(() => ({
  sources: vi.fn(),
  permission: vi.fn(),
  overlay: vi.fn(),
  crop: vi.fn(),
  shortcut: vi.fn(),
  unregister: vi.fn(),
  warning: vi.fn(),
  ipc: vi.fn(),
  app: vi.fn(),
  display: vi.fn(),
}));

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
vi.mock("electron", () => ({
  desktopCapturer: { getSources: native.sources },
  nativeImage: {
    createFromBuffer: () => ({ getSize: () => ({ width: 1600, height: 900 }), crop: native.crop }),
  },
  BrowserWindow: native.overlay,
  get screen() {
    return native.display();
  },
  systemPreferences: { getMediaAccessStatus: native.permission },
  globalShortcut: { register: native.shortcut, unregister: native.unregister },
  get ipcMain() {
    return native.ipc();
  },
  get app() {
    return native.app();
  },
  Menu: { getApplicationMenu: () => null },
  dialog: { showMessageBox: native.warning },
}));

function windowFixture() {
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url },
    getURL: () => url,
    setWindowOpenHandler: vi.fn(),
    ipc: new EventEmitter(),
    send: vi.fn(),
    isDestroyed: () => false,
  });
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isMinimized: () => false,
    isFocused: vi.fn(() => true),
    isVisible: () => true,
    hide: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    destroy: vi.fn(),
    loadFile: vi.fn(async () => {}),
    setMenu: vi.fn(),
    setAlwaysOnTop: vi.fn(),
  });
  return {
    window,
    contents,
    owner: window as unknown as BrowserWindow,
    event: { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainInvokeEvent,
  };
}

function setup() {
  const main = windowFixture();
  const picker = windowFixture();
  const screen = Object.assign(new EventEmitter(), {
    getDisplayNearestPoint: () => ({
      id: 42,
      bounds: { x: -800, y: 0, width: 800, height: 450 },
      scaleFactor: 2,
    }),
    getCursorScreenPoint: () => ({ x: -1, y: 20 }),
  });
  native.display.mockReturnValue(screen);
  const ipc = new EventEmitter();
  native.ipc.mockReturnValue(ipc);
  native.app.mockReturnValue(Object.assign(new EventEmitter(), { getLocale: () => "en" }));
  native.overlay.mockImplementation(function PickerWindow() {
    return picker.window;
  });
  const thumbnail = { isEmpty: () => false, toPNG: () => Buffer.from("whole frame") };
  native.sources.mockResolvedValue([{ display_id: "42", thumbnail }]);
  native.permission.mockReturnValue("granted");
  native.crop.mockReturnValue({ isEmpty: () => false, toPNG: () => Buffer.from("only the crop") });
  native.shortcut.mockReturnValue(true);
  return { main, picker, screen, ipc, start: () => pickScreen(main.owner, url, main.event) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("desktop selection lifecycle with simulated native windows", () => {
  it("returns only a locally confirmed crop and closes the isolated picker", async () => {
    const { start, main, picker, screen } = setup();
    const result = start();
    await vi.advanceTimersByTimeAsync(1);
    expect(main.window.hide).toHaveBeenCalledOnce();
    expect(native.sources).toHaveBeenCalledWith({
      types: ["screen"],
      thumbnailSize: { width: 1600, height: 900 },
    });
    expect(native.overlay).toHaveBeenCalledWith(
      expect.objectContaining({
        x: -800,
        webPreferences: expect.objectContaining({
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        }),
      }),
    );
    expect(main.contents.send).not.toHaveBeenCalled();
    expect(picker.window.show).not.toHaveBeenCalled();
    picker.contents.ipc.emit("screen-picker.ready", picker.event);
    expect(picker.window.show).toHaveBeenCalledOnce();
    picker.contents.ipc.emit("screen-picker.result", picker.event, {
      left: 0.1,
      top: 0.2,
      right: 0.4,
      bottom: 0.5,
    });
    expect(await result).toEqual({
      status: "selected",
      png: new Uint8Array(Buffer.from("only the crop")),
    });
    expect(native.crop).toHaveBeenCalledWith({ x: 160, y: 180, width: 480, height: 270 });
    expect(picker.window.destroy).toHaveBeenCalledOnce();
    expect(main.window.show).toHaveBeenCalledOnce();
    expect(screen.listenerCount("display-removed")).toBe(0);
  });

  const empty = { display_id: "42", thumbnail: { isEmpty: () => true } };

  it("retries an empty macOS thumbnail once for the same display", async () => {
    vi.stubGlobal("process", { ...process, platform: "darwin" });
    const { start, picker } = setup();
    native.sources.mockResolvedValueOnce([empty]);
    const result = start();
    await vi.advanceTimersByTimeAsync(1);
    expect(native.sources).toHaveBeenCalledTimes(2);
    expect(native.sources.mock.calls[1]).toEqual(native.sources.mock.calls[0]);
    expect(picker.contents.send).toHaveBeenCalledOnce();
    picker.window.emit("blur");
    expect(await result).toEqual({ status: "cancelled" });
  });

  it.each([
    ["darwin", "still empty", 2],
    ["darwin", "different display", 1],
    ["darwin", "denied", 1],
    ["darwin", "revoked on retry", 2],
    ["linux", "still empty", 1],
  ] as const)("stops on %s when %s", async (platform, reason, calls) => {
    vi.stubGlobal("process", { ...process, platform });
    const { start, main } = setup();
    if (reason === "denied") native.permission.mockReturnValue("denied");
    if (reason === "revoked on retry") {
      native.permission.mockReturnValueOnce("granted").mockReturnValue("denied");
      native.sources.mockResolvedValueOnce([empty]);
    } else {
      native.sources.mockResolvedValue([
        reason === "different display" ? { ...empty, display_id: "43" } : empty,
      ]);
    }
    expect(await start()).toEqual({ status: "unavailable" });
    expect(native.sources).toHaveBeenCalledTimes(calls);
    expect(native.overlay).not.toHaveBeenCalled();
    expect(main.window.show).toHaveBeenCalledOnce();
  });

  it.each(["blur", "navigation", "display", "other-frame", "timeout", "escape"])(
    "discards on %s",
    async (action) => {
      const { start, main, picker, screen } = setup();
      const result = start();
      await vi.advanceTimersByTimeAsync(1);
      if (action === "blur") picker.window.emit("blur");
      if (action === "navigation")
        main.contents.emit("did-start-navigation", { isMainFrame: true });
      if (action === "display") screen.emit("display-removed");
      if (action === "other-frame")
        picker.contents.ipc.emit("screen-picker.result", main.event, {});
      if (action === "escape") picker.contents.emit("before-input-event", {}, { key: "Escape" });
      if (action === "timeout") await vi.advanceTimersByTimeAsync(60000);
      expect(await result).toEqual({ status: "cancelled" });
      expect(native.crop).not.toHaveBeenCalled();
      expect(main.window.show).toHaveBeenCalledOnce();
      expect(picker.window.destroy).toHaveBeenCalledOnce();
    },
  );

  it("keeps the picker and shortcut active when an embedded page navigates", async () => {
    const { main, picker, ipc } = setup();
    const items = screenPickerMenu(() => ({ owner: main.owner, target: url }));
    ipc.emit("desktop.screen.available", main.event, true);
    const toggle = items[1]!.click as (item: MenuItem) => void;
    toggle({ checked: true } as MenuItem);
    native.shortcut.mock.calls[0]![1]();
    await vi.advanceTimersByTimeAsync(1);
    main.contents.emit("did-start-navigation", { isMainFrame: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(native.unregister).not.toHaveBeenCalled();
    expect(picker.window.destroy).not.toHaveBeenCalled();
    main.contents.emit("did-start-navigation", { isMainFrame: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(native.unregister).toHaveBeenCalledOnce();
    expect(picker.window.destroy).toHaveBeenCalledOnce();
    expect(main.contents.listenerCount("did-start-navigation")).toBe(0);
    expect(main.contents.send).not.toHaveBeenCalled();
  });

  it("rejects concurrent pickers and drops late OS results", async () => {
    const { start, main } = setup();
    let finish!: (sources: unknown[]) => void;
    native.sources.mockReturnValueOnce(
      new Promise((done) => {
        finish = done;
      }),
    );
    const result = start();
    await vi.advanceTimersByTimeAsync(1);
    expect(await start()).toEqual({ status: "cancelled" });
    main.contents.emit("render-process-gone");
    finish([]);
    expect(await result).toEqual({ status: "cancelled" });
    expect(native.overlay).not.toHaveBeenCalled();
  });

  it("does not start a background capture from an unfocused renderer", async () => {
    const { main, start } = setup();
    main.window.isFocused.mockReturnValue(false);
    expect(await start()).toEqual({ status: "cancelled" });
    expect(native.sources).not.toHaveBeenCalled();
  });

  it("does not take over an unavailable shortcut", () => {
    const { main, ipc } = setup();
    native.shortcut.mockReturnValueOnce(false);
    const items = screenPickerMenu(() => ({ owner: main.owner, target: url }));
    ipc.emit("desktop.screen.available", main.event, true);
    const click = items[1]!.click as (item: MenuItem) => void;
    click({ checked: true } as MenuItem);
    expect(native.warning).toHaveBeenCalledOnce();
    main.contents.emit("destroyed");
    expect(native.unregister).not.toHaveBeenCalled();
  });

  it("keeps the system shortcut off until opt-in and releases it on chat exit", async () => {
    const { main, picker, ipc } = setup();
    main.window.isFocused.mockReturnValue(false);
    const items = screenPickerMenu(() => ({ owner: main.owner, target: url }));
    const subscribe = (value: boolean) => ipc.emit("desktop.screen.available", main.event, value);
    subscribe(true);
    expect(native.shortcut).not.toHaveBeenCalled();
    const toggle = items[1] as MenuItemConstructorOptions;
    const click = toggle.click as (item: MenuItem) => void;
    click({ checked: true } as MenuItem);
    expect(native.shortcut).toHaveBeenCalledOnce();
    native.shortcut.mock.calls[0]![1]();
    await vi.advanceTimersByTimeAsync(1);
    expect(picker.contents.send).toHaveBeenCalledOnce();
    subscribe(false);
    expect(native.unregister).toHaveBeenCalledWith("CmdOrCtrl+Shift+9");
    subscribe(true);
    picker.contents.ipc.emit("screen-picker.result", picker.event, {
      left: 0,
      top: 0,
      right: 0.2,
      bottom: 0.5,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(main.contents.send).not.toHaveBeenCalled();
    main.contents.emit("destroyed");
    expect(native.unregister).toHaveBeenCalledTimes(2);
  });
});
