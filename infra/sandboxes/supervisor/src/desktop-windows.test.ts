import { DesktopWindowActionSchema } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { desktopWindows, fitDesktop } from "./desktop-windows.js";

const listing = [
  "0x01000010  0 chromium.Chromium host Sensitive browser title",
  "0x02000011  0 Navigator.firefox-esr host T3 Code (Beta) — Mozilla Firefox",
  "0x02000012  0 xterm.XTerm host Private terminal",
].join("\n");

describe("controlled desktop windows", () => {
  it("fits the available control surface within Xvfb's native bounds", () => {
    expect(fitDesktop(771, 669)).toEqual({ width: 922, height: 800 });
    expect(fitDesktop(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(fitDesktop(1280, 800)).toEqual({ width: 1280, height: 800 });
    expect(fitDesktop(10, 800)).toEqual({ width: 480, height: 800 });
    expect(fitDesktop(1500, 1)).toEqual({ width: 1280, height: 320 });
  });

  it("accepts only bounded numeric viewport measurements", () => {
    const resize = { kind: "resize", width: 771, height: 669 };
    expect(DesktopWindowActionSchema.safeParse(resize).success).toBe(true);
    for (const width of [0, -1, 1.2, "800", 65536, Infinity]) {
      expect(DesktopWindowActionSchema.safeParse({ ...resize, width }).success).toBe(false);
    }
    expect(DesktopWindowActionSchema.safeParse({ ...resize, display: ":2" }).success).toBe(false);
  });

  it("lists only bounded identifiers and app classes, without changing focus", async () => {
    const run = vi.fn(async () => listing);
    expect(await desktopWindows({ kind: "list" }, true, run)).toEqual({
      t3: true,
      windows: [
        { id: "0x01000010", app: "browser" },
        { id: "0x02000011", app: "t3" },
        { id: "0x02000012", app: "terminal" },
      ],
    });
    expect(run.mock.calls).toEqual([[["wmctrl", "-lx"]], [["xdotool", "getactivewindow"]]]);
  });

  it("reuses windows on another workspace and includes sticky windows", async () => {
    const run = vi.fn(async () =>
      listing.replace("  0 chromium", " -1 chromium").replace("  0 Navigator", "  2 Navigator"),
    );
    const state = await desktopWindows({ kind: "list" }, true, run);
    expect(state.windows.map((w) => w.app)).toEqual(["browser", "t3", "terminal"]);
    expect((await desktopWindows({ kind: "t3" }, true, run)).activeId).toBe("0x02000011");
  });

  it("remembers the actual foreground window when switching away", async () => {
    const run = vi.fn(async (argv: string[]) =>
      argv[0] === "xdotool" ? String(0x01000010) : listing,
    );
    const remember = vi.fn();
    const state = await desktopWindows({ kind: "t3" }, true, run, remember);
    expect(remember).toHaveBeenCalledWith("0x01000010");
    expect(state.activeId).toBe("0x02000011");
  });

  it("launches the image T3 entrypoint only if absent", async () => {
    const run = vi
      .fn(async () => listing)
      .mockResolvedValueOnce("0x01000010  0 chromium (/profile).Chromium host title");
    await desktopWindows({ kind: "t3" }, true, run);
    expect(run).toHaveBeenCalledWith([
      "/bin/sh",
      "-c",
      expect.stringContaining("rakazo-t3 --desktop"),
    ]);
    expect(run).toHaveBeenLastCalledWith(["wmctrl", "-ia", "0x02000011"]);
  });

  it("raises an existing T3 window without creating another pairing", async () => {
    const run = vi.fn(async () => listing);
    await desktopWindows({ kind: "t3" }, true, run);
    expect(run).toHaveBeenLastCalledWith(["wmctrl", "-ia", "0x02000011"]);
  });

  it("rejects stale window IDs, unsupported T3 and arbitrary commands", async () => {
    const run = vi.fn(async () => listing);
    await expect(desktopWindows({ kind: "focus", id: "0x99999999" }, true, run)).rejects.toThrow();
    await expect(desktopWindows({ kind: "t3" }, false, run)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(DesktopWindowActionSchema.safeParse({ kind: "focus", id: "-a" }).success).toBe(false);
    expect(DesktopWindowActionSchema.safeParse({ kind: "t3", argv: ["other"] }).success).toBe(
      false,
    );
  });
});
