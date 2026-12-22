import { errorText } from "./user-error";

export interface ComputerScreenResult {
  url: string | null;
  error: string | null;
}

/** Only the latest request for the visible computer may replace its screen or error. */
export async function loadComputerScreen(options: {
  load: () => Promise<{ url: string | null }>;
  isCurrent: () => boolean;
  commit: (result: ComputerScreenResult) => void;
  fallbackError: string;
}): Promise<string | null> {
  let result: ComputerScreenResult;
  try {
    const screen = await options.load();
    result = { url: screen.url, error: null };
  } catch (error) {
    result = {
      url: null,
      error: errorText(error, options.fallbackError),
    };
  }
  if (!options.isCurrent()) return null;
  options.commit(result);
  return result.url;
}

export function embeddableScreenUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, window.location.href);
    const page = new URL(window.location.href);
    const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    const pagePort = page.port || (page.protocol === "https:" ? "443" : "80");
    if (local && parsed.port && parsed.port !== pagePort) {
      return null;
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export function screenIframeSandbox(url: string | null) {
  if (!url) return undefined;
  try {
    return new URL(url, window.location.href).pathname.startsWith("/novnc/")
      ? "allow-scripts allow-pointer-lock"
      : undefined;
  } catch {
    return undefined;
  }
}

/** A takeover status can arrive before its interactive screen replaces the view-only URL. */
export function isControlScreen(url: string | null) {
  if (!url) return false;
  try {
    return new URL(url).pathname.startsWith("/novnc/session/control/");
  } catch {
    return false;
  }
}

/** Coalesce drag events and send only the latest size after an in-flight resize completes. */
export function observeDesktopSize(
  surface: HTMLElement,
  resize: (width: number, height: number) => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous = "";
  let retries = 0;
  let updating = false;
  let disposed = false;
  async function update() {
    if (disposed || updating) return;
    const { clientWidth: width, clientHeight: height } = surface;
    const size = `${width}x${height}`;
    if (!width || !height || size === previous) return;
    updating = true;
    try {
      await resize(width, height);
      previous = size;
      retries = 0;
    } catch {
      // A failed response leaves the applied size unknown, even on a drag back.
      previous = "";
      // An older supervisor may never support adaptive sizing.
      if (!disposed && retries < 2) {
        clearTimeout(timer);
        timer = setTimeout(update, 400 * 2 ** retries++);
      }
    } finally {
      updating = false;
      if (!disposed && (width !== surface.clientWidth || height !== surface.clientHeight))
        schedule();
    }
  }
  function schedule() {
    retries = 0;
    clearTimeout(timer);
    timer = setTimeout(update, 180);
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(surface);
  return () => {
    disposed = true;
    observer.disconnect();
    clearTimeout(timer);
  };
}
