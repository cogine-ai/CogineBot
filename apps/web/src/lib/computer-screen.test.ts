import { afterEach, describe, expect, it, vi } from "vitest";
import {
  embeddableScreenUrl,
  isControlScreen,
  loadComputerScreen,
  observeDesktopSize,
  screenIframeSandbox,
} from "./computer-screen";

describe("adaptive control surface", () => {
  it("waits for the interactive screen, not just the takeover status", () => {
    expect(isControlScreen(null)).toBe(false);
    expect(isControlScreen("https://example.test/novnc/session/view/sample")).toBe(false);
    expect(isControlScreen("https://example.test/novnc/session/control/sample")).toBe(true);
  });

  it("retries a failed size, bounds retries and cancels them on handback", async () => {
    vi.useFakeTimers();
    let notify!: () => void;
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
    try {
      const surface = { clientWidth: 771, clientHeight: 669 };
      const resize = vi.fn(async () => {}).mockRejectedValueOnce(new Error("busy"));
      const stop = observeDesktopSize(surface as HTMLElement, resize);
      notify();
      await vi.advanceTimersByTimeAsync(4000);
      notify();
      await vi.advanceTimersByTimeAsync(4000);
      expect(resize).toHaveBeenCalledTimes(2);
      resize.mockRejectedValue(new Error("offline"));
      surface.clientWidth++;
      notify();
      await vi.advanceTimersByTimeAsync(10000);
      expect(resize).toHaveBeenCalledTimes(5);
      // A failed RPC may have applied the size before losing its response.
      surface.clientWidth--;
      notify();
      await vi.advanceTimersByTimeAsync(200);
      stop();
      await vi.advanceTimersByTimeAsync(4000);
      expect(resize).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("coalesces a drag, serializes changes, and cancels the pending resize at handback", async () => {
    vi.useFakeTimers();
    const disconnect = vi.fn();
    let notify!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    try {
      const surface = { clientWidth: 0, clientHeight: 669 };
      let finish!: () => void;
      const resize = vi
        .fn(async (_width: number, _height: number) => {})
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
      const stop = observeDesktopSize(surface as HTMLElement, resize);
      notify();
      await vi.advanceTimersByTimeAsync(300);
      expect(resize).not.toHaveBeenCalled();
      for (const width of [760, 770, 771]) {
        surface.clientWidth = width;
        notify();
      }
      await vi.advanceTimersByTimeAsync(300);
      surface.clientHeight = 722;
      notify();
      await vi.advanceTimersByTimeAsync(300);
      expect(resize.mock.calls).toEqual([[771, 669]]);
      finish();
      await vi.advanceTimersByTimeAsync(300);
      expect(resize.mock.calls).toEqual([
        [771, 669],
        [771, 722],
      ]);
      surface.clientHeight = 669;
      notify();
      stop();
      await vi.advanceTimersByTimeAsync(300);
      expect(resize).toHaveBeenCalledTimes(2);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("computer screen requests", () => {
  it("shows connection failures and lets a successful retry clear them", async () => {
    const commit = vi.fn();
    const options = {
      isCurrent: () => true,
      commit,
      fallbackError: "Could not connect",
    };
    await loadComputerScreen({
      ...options,
      load: async () => {
        throw new Error("Control stream failed to start");
      },
    });
    expect(commit).toHaveBeenLastCalledWith({
      url: null,
      error: "Control stream failed to start",
    });

    await expect(
      loadComputerScreen({
        ...options,
        load: async () => ({ url: "https://screen.example/vnc.html" }),
      }),
    ).resolves.toBe("https://screen.example/vnc.html");
    expect(commit).toHaveBeenLastCalledWith({
      url: "https://screen.example/vnc.html",
      error: null,
    });
  });

  it.each(["success", "failure"])(
    "ignores a stale %s after a newer screen failure",
    async (outcome) => {
      let finish!: (screen: { url: string | null }) => void;
      let fail!: (error: Error) => void;
      const deferred = new Promise<{ url: string | null }>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      let current = 1;
      const commit = vi.fn();
      const stale = loadComputerScreen({
        load: () => deferred,
        isCurrent: () => current === 1,
        commit,
        fallbackError: "Could not connect",
      });
      current = 2;
      await loadComputerScreen({
        load: async () => {
          throw new Error("Latest connection failed");
        },
        isCurrent: () => current === 2,
        commit,
        fallbackError: "Could not connect",
      });
      if (outcome === "success") finish({ url: "https://stale.example/vnc.html" });
      else fail(new Error("Stale connection failed"));
      await expect(stale).resolves.toBeNull();
      expect(commit).toHaveBeenCalledExactlyOnceWith({
        url: null,
        error: "Latest connection failed",
      });
    },
  );

  it("uses the visible fallback for errors without a message", async () => {
    const commit = vi.fn();
    await loadComputerScreen({
      load: async () => Promise.reject(null),
      isCurrent: () => true,
      commit,
      fallbackError: "Could not connect",
    });
    expect(commit).toHaveBeenCalledExactlyOnceWith({ url: null, error: "Could not connect" });
  });
});

describe("embeddableScreenUrl", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hides a local screen whose port does not match the page", () => {
    vi.stubGlobal("window", { location: { href: "http://localhost:5173/" } });
    expect(embeddableScreenUrl("http://127.0.0.1:6080/vnc.html")).toBeNull();
    expect(embeddableScreenUrl("http://localhost:6080/vnc.html")).toBeNull();
  });

  it("keeps a non-local screen even when the port differs", () => {
    vi.stubGlobal("window", { location: { href: "http://localhost:5173/" } });
    expect(embeddableScreenUrl("https://screen.example:6080/vnc.html")).toBe(
      "https://screen.example:6080/vnc.html",
    );
  });
});

describe("screenIframeSandbox", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("allows scripts and pointer lock only for /novnc/ paths", () => {
    vi.stubGlobal("window", { location: { href: "http://localhost:5173/" } });
    expect(screenIframeSandbox("http://127.0.0.1:5173/novnc/vnc.html")).toBe(
      "allow-scripts allow-pointer-lock",
    );
    expect(screenIframeSandbox("http://127.0.0.1:5173/vnc.html")).toBeUndefined();
  });
});
