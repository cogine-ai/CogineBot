import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopScreenPick } from "@rakazo/contracts";
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, Rectangle, Size } from "electron";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  systemPreferences,
} from "electron";
import { httpOrigin } from "./session-permissions.js";

type Caller = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
export function canPickScreen(owner: BrowserWindow, target: string, event: Caller) {
  if (
    owner.isDestroyed() ||
    event.sender !== owner.webContents ||
    !event.senderFrame ||
    event.senderFrame !== owner.webContents.mainFrame
  )
    return false;
  const origin = httpOrigin(target);
  const page = owner.webContents.getURL();
  return (
    origin !== null &&
    httpOrigin(page) === origin &&
    event.senderFrame.url === page &&
    /^\/app\/[^/]+\/?$/.test(new URL(page).pathname)
  );
}

export function displaySource<T extends { display_id: string }>(sources: T[], id: number) {
  const matches = sources.filter((source) => source.display_id === String(id));
  return matches.length === 1 ? matches[0] : undefined;
}

export function cropBounds(value: unknown, size: Size): Rectangle | null {
  if (!value || typeof value !== "object") return null;
  const { left, top, right, bottom } = value as Record<"left" | "top" | "right" | "bottom", number>;
  if (![left, top, right, bottom].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
  const x = Math.ceil(left * size.width);
  const y = Math.ceil(top * size.height);
  const width = Math.floor(right * size.width) - x;
  const height = Math.floor(bottom * size.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

const cancelled = { status: "cancelled" } as const;
const unavailable = { status: "unavailable" } as const;
let inProgress = false;

// The server's renderer never gets display access. The static, sandboxed picker
// gets one frozen frame and returns bounds only after a trusted local confirmation.
export async function pickScreen(
  owner: BrowserWindow,
  target: string,
  event: Caller,
  shortcut = false,
): Promise<DesktopScreenPick> {
  if (inProgress || !canPickScreen(owner, target, event) || (!shortcut && !owner.isFocused()))
    return cancelled;
  const wasFocused = owner.isFocused();
  const wasVisible = owner.isVisible() && !owner.isMinimized();
  inProgress = true;
  const page = owner.webContents.getURL();
  let picker: BrowserWindow | undefined;
  let resolve!: (result: DesktopScreenPick) => void;
  const promise = new Promise<DesktopScreenPick>((done) => {
    resolve = done;
  });
  let finished = false;
  function finish(result: DesktopScreenPick = cancelled) {
    if (finished) return;
    finished = true;
    resolve(result);
  }
  const cancel = () => finish();
  const onNavigation = ({ isMainFrame }: { isMainFrame: boolean }) => {
    if (isMainFrame) cancel();
  };
  const timeout = setTimeout(cancel, 60000);
  owner.once("closed", cancel);
  owner.webContents.on("did-start-navigation", onNavigation);
  owner.webContents.once("render-process-gone", cancel);
  screen.once("display-removed", cancel);
  screen.once("display-metrics-changed", cancel);

  async function capture() {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (wasVisible) owner.hide();
    // Let the compositor finish hiding the chat before taking the single frame.
    await delay(150);
    if (finished) return;
    const { width, height } = display.bounds;
    const scale = Math.min(
      display.scaleFactor,
      8192 / Math.max(width, height),
      Math.sqrt(32000000 / (width * height)),
    );
    const thumbnailSize = { width: Math.round(width * scale), height: Math.round(height * scale) };
    const mac = process.platform === "darwin";
    async function readDisplay() {
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize });
      if (finished || (mac && systemPreferences.getMediaAccessStatus("screen") !== "granted"))
        return;
      return displaySource(sources, display.id);
    }
    let source = await readDisplay();
    // macOS can list the display before its first thumbnail is ready.
    if (!finished && mac && source?.thumbnail.isEmpty()) source = await readDisplay();
    if (finished) return;
    if (!source || source.thumbnail.isEmpty()) return finish(unavailable);
    const frame = source.thumbnail.toPNG();
    const overlay = new BrowserWindow({
      ...display.bounds,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      hasShadow: false,
      roundedCorners: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      webPreferences: {
        preload: path.join(import.meta.dirname, "screen-picker-preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: false,
        partition: "screen-picker",
      },
    });
    picker = overlay;
    overlay.setMenu(null);
    overlay.setAlwaysOnTop(true, "screen-saver");
    overlay.on("closed", cancel);
    overlay.once("blur", cancel);
    const content = overlay.webContents;
    content.setWindowOpenHandler(() => ({ action: "deny" }));
    content.on("will-navigate", (navigation) => {
      navigation.preventDefault();
      cancel();
    });
    content.once("render-process-gone", cancel);
    content.on("before-input-event", (_, input) => {
      if (input.key === "Escape") cancel();
    });
    content.ipc.once("screen-picker.ready", (ev) => {
      if (!finished && ev.senderFrame === content.mainFrame) overlay.show();
    });
    content.ipc.once("screen-picker.result", (ev, selection: unknown) => {
      if (finished || ev.senderFrame !== content.mainFrame || !selection || !overlay.isFocused())
        return cancel();
      try {
        // Recreate at scale factor 1 so crop uses actual pixels on every display.
        const pixels = nativeImage.createFromBuffer(frame);
        const bounds = cropBounds(selection, pixels.getSize());
        if (!bounds) return cancel();
        const crop = pixels.crop(bounds);
        if (crop.isEmpty()) return finish(unavailable);
        finish({ status: "selected", png: new Uint8Array(crop.toPNG()) });
      } catch {
        finish(unavailable);
      }
    });
    await overlay.loadFile(path.join(import.meta.dirname, "screen-picker.html"));
    if (!finished) content.send("screen-picker.frame", frame, new URL(target).host);
  }

  let reveal = wasFocused;
  try {
    void capture().catch(() => finish(unavailable));
    const result = await promise;
    if (
      owner.isDestroyed() ||
      owner.webContents.getURL() !== page ||
      !canPickScreen(owner, target, event)
    )
      return cancelled;
    if (result.status !== "cancelled") reveal = true;
    return result;
  } finally {
    clearTimeout(timeout);
    inProgress = false;
    screen.off("display-removed", cancel);
    screen.off("display-metrics-changed", cancel);
    if (picker && !picker.isDestroyed()) picker.destroy();
    if (!owner.isDestroyed()) {
      owner.off("closed", cancel);
      owner.webContents.off("did-start-navigation", onNavigation);
      owner.webContents.off("render-process-gone", cancel);
      if (reveal) {
        if (owner.isMinimized()) owner.restore();
        owner.show();
      } else if (wasVisible) owner.showInactive();
    }
  }
}

// Only a mounted, idle private composer subscribes. A change of recipient or
// document invalidates delivery even if the original screen picker is still open.
export function screenPickerMenu(
  current: () => { owner: BrowserWindow; target: string } | null,
): MenuItemConstructorOptions[] {
  const zh = app.getLocale().startsWith("zh");
  const accelerator = "CmdOrCtrl+Shift+9";
  let active: { caller: Caller; page: string } | null = null;
  let optedIn = false;
  let registered = false;
  function unregister() {
    if (registered) globalShortcut.unregister(accelerator);
    registered = false;
  }
  function register() {
    if (registered || !active || !optedIn) return;
    try {
      registered = globalShortcut.register(accelerator, () => void request());
    } catch {
      registered = false;
    }
    if (!registered) {
      optedIn = false;
      const toggle = Menu.getApplicationMenu()?.getMenuItemById("point-and-ask-global");
      if (toggle) toggle.checked = false;
      void dialog.showMessageBox({ message: zh ? "快捷键不可用" : "Shortcut unavailable" });
    }
  }
  function onNavigation({ isMainFrame }: { isMainFrame: boolean }) {
    if (isMainFrame) clearSubscription();
  }
  function clearSubscription() {
    const sender = active?.caller.sender;
    active = null;
    unregister();
    sender?.off("destroyed", clearSubscription);
    sender?.off("did-start-navigation", onNavigation);
    sender?.off("render-process-gone", clearSubscription);
    const item = Menu.getApplicationMenu()?.getMenuItemById("point-and-ask");
    if (item) item.enabled = false;
  }
  async function request() {
    const window = current();
    const subscription = active;
    if (!window || !subscription || window.owner.webContents.getURL() !== subscription.page) return;
    const result = await pickScreen(window.owner, window.target, subscription.caller, true);
    if (
      active === subscription &&
      result.status !== "cancelled" &&
      current()?.owner === window.owner &&
      canPickScreen(window.owner, window.target, subscription.caller)
    ) {
      window.owner.webContents.send("desktop.screen.request", result);
    }
  }
  ipcMain.on("desktop.screen.available", (event, available) => {
    const window = current();
    if (
      !window ||
      event.sender !== window.owner.webContents ||
      event.senderFrame !== event.sender.mainFrame
    )
      return;
    clearSubscription();
    if (available !== true || !canPickScreen(window.owner, window.target, event)) return;
    active = {
      caller: { sender: event.sender, senderFrame: event.senderFrame },
      page: event.sender.getURL(),
    };
    event.sender.once("destroyed", clearSubscription);
    event.sender.on("did-start-navigation", onNavigation);
    event.sender.once("render-process-gone", clearSubscription);
    const item = Menu.getApplicationMenu()?.getMenuItemById("point-and-ask");
    if (item) item.enabled = true;
    register();
  });
  app.once("will-quit", clearSubscription);
  return [
    {
      id: "point-and-ask",
      enabled: false,
      label: zh ? "圈屏提问…" : "Point and Ask…",
      accelerator,
      click: () => void request(),
    },
    {
      id: "point-and-ask-global",
      type: "checkbox",
      label: zh ? "本次运行启用全局圈屏快捷键" : "Global Point and Ask shortcut for this session",
      checked: false,
      click: (item) => {
        optedIn = item.checked;
        if (!optedIn) unregister();
        else register();
      },
    },
  ];
}
