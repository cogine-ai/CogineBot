import { setTimeout as delay } from "node:timers/promises";
import type { DesktopWindowAction, DesktopWindowState } from "@rakazo/contracts";
import { DEFAULT_COMPUTER_SCREEN } from "@rakazo/core";
import { resizeDesktopCommand } from "@rakazo/core/node/desktop-runtime";

export function fitDesktop(width: number, height: number) {
  const scale = Math.min(
    DEFAULT_COMPUTER_SCREEN.width / width,
    DEFAULT_COMPUTER_SCREEN.height / height,
  );
  // Keep even dimensions and a usable minimum for Chromium on very narrow viewports.
  return {
    width: Math.max(480, 2 * Math.round((width * scale) / 2)),
    height: Math.max(320, 2 * Math.round((height * scale) / 2)),
  };
}

type Window = DesktopWindowState["windows"][number];
type Run = (argv: string[]) => Promise<string>;

function windowsFromListing(listing: string, t3: boolean) {
  const windows: Window[] = [];
  // Never forward titles or WM_CLASS (Chromium embeds its profile path).
  for (const row of listing.split("\n")) {
    const match = /^(0x[0-9a-f]{8})\s+(?:-1|\d+)\s+(\S+)/i.exec(row);
    if (!match?.[1] || !match[2]) continue;
    const [, id, name] = match;
    const classes = name.toLowerCase().split(".");
    let app: Window["app"] = "other";
    if (classes.includes("chromium")) app = "browser";
    else if (classes.includes("xterm")) app = "terminal";
    else if (t3 && classes.includes("firefox-esr") && /\bT3 Code\b/i.test(row)) app = "t3";
    windows.push({ id, app });
    if (windows.length === 64) break;
  }
  return windows;
}

export async function desktopWindows(
  action: DesktopWindowAction,
  t3: boolean,
  run: Run,
  rememberFocus?: (id: string) => void,
): Promise<DesktopWindowState> {
  if (action.kind === "t3" && !t3) throw new Error("T3 unavailable");
  if (action.kind === "resize") {
    const { width, height } = fitDesktop(action.width, action.height);
    await run(["bash", "-c", resizeDesktopCommand(width, height)]);
  }
  const list = async () => windowsFromListing(await run(["wmctrl", "-lx"]), t3);
  let windows = await list();
  const active = Number(await run(["xdotool", "getactivewindow"]).catch(() => ""));
  const activeId = windows.find((w) => Number(w.id) === active)?.id;
  if (action.kind === "list" || action.kind === "resize") return { t3, windows, activeId };
  let target = windows.find((w) =>
    action.kind === "focus" ? w.id === action.id : w.app === action.kind,
  );
  if (!target && action.kind === "focus") throw new Error("Window unavailable");
  if (activeId && target?.id !== activeId) rememberFocus?.(activeId);
  if (!target && action.kind !== "focus") {
    if (action.kind === "t3") {
      // The image launcher owns pairing and keeps its private link alive for one minute.
      await run([
        "/bin/sh",
        "-c",
        "/usr/local/bin/rakazo-t3 --desktop </dev/null >/dev/null 2>&1 &",
      ]);
    } else {
      await run(["/usr/local/bin/rakazo-focus-or-launch", "rakazo-browser"]);
    }
    for (let i = 0; i < 16 && !target; i++) {
      await delay(Math.min(150 * (i + 1), 750));
      windows = await list();
      target = windows.find((w) => w.app === action.kind);
    }
  }
  if (!target) throw new Error("Window unavailable");
  if (action.kind === "t3") {
    await run(["wmctrl", "-ir", target.id, "-b", "add,maximized_vert,maximized_horz"]);
  }
  await run(["wmctrl", "-ia", target.id]);
  return { t3, windows, activeId: target.id };
}
