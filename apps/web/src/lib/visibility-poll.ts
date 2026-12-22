export const BOOTSTRAP_RETRY_MS = 3_000;
export const ROSTER_POLL_ACTIVE_MS = 30_000;
export const PANEL_POLL_ACTIVE_MS = 15_000;
export const BACKGROUND_POLL_MS = 5 * 60_000;
export const USER_IDLE_AFTER_MS = 5 * 60_000;

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export interface AdaptivePollDelayInput {
  visible: boolean;
  focused: boolean;
  idleMs: number;
  activeMs: number;
  backgroundMs?: number;
  idleAfterMs?: number;
}

/**
 * Compute the next poll delay in milliseconds, or `null` when polling should be paused
 * (hidden document). Visible tabs that are unfocused or idle back off to `backgroundMs`
 * so forgotten tabs do not burn request quotas.
 */
export function resolveAdaptivePollDelay({
  visible,
  focused,
  idleMs,
  activeMs,
  backgroundMs = BACKGROUND_POLL_MS,
  idleAfterMs = USER_IDLE_AFTER_MS,
}: AdaptivePollDelayInput): number | null {
  if (!visible) return null;
  if (!focused || idleMs >= idleAfterMs) return Math.max(activeMs, backgroundMs);
  return activeMs;
}

export interface AdaptivePollOptions {
  activeMs: number | (() => number);
  backgroundMs?: number;
  idleAfterMs?: number;
  onTick: () => void;
  /** Called immediately on `focus` and when `visibilitychange` becomes `"visible"`. */
  onWake?: () => void;
  /**
   * When true and `onWake` is omitted, waking from hidden/blur/idle invokes `onTick`
   * immediately if at least `activeMs` has elapsed since the previous tick.
   */
  refreshOnWakeIfStale?: boolean;
  now?: () => number;
}

export interface AdaptivePollHandle {
  /** Recompute and reschedule the next timer (e.g. after bootstrap finishes). */
  reschedule: () => void;
  /** Stop all timers and remove DOM listeners. */
  dispose: () => void;
}

export function scheduleAdaptivePoll({
  activeMs,
  backgroundMs = BACKGROUND_POLL_MS,
  idleAfterMs = USER_IDLE_AFTER_MS,
  onTick,
  onWake,
  refreshOnWakeIfStale = false,
  now = () => Date.now(),
}: AdaptivePollOptions): AdaptivePollHandle {
  let disposed = false;
  let timer: number | undefined;
  let focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
  let lastActivityAt = now();
  let lastTickAt = now();

  const currentActiveMs = () => (typeof activeMs === "function" ? activeMs() : activeMs);

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = () => {
    clearTimer();
    if (disposed) return;
    const delay = resolveAdaptivePollDelay({
      visible: document.visibilityState === "visible",
      focused,
      idleMs: Math.max(0, now() - lastActivityAt),
      activeMs: currentActiveMs(),
      backgroundMs,
      idleAfterMs,
    });
    if (delay === null) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      if (document.visibilityState === "visible") {
        lastTickAt = now();
        onTick();
      }
      scheduleNext();
    }, delay);
  };

  const triggerWake = () => {
    if (disposed) return;
    const timestamp = now();
    lastActivityAt = timestamp;
    if (document.visibilityState !== "visible") {
      clearTimer();
      return;
    }
    if (onWake) {
      lastTickAt = timestamp;
      onWake();
    } else if (refreshOnWakeIfStale && timestamp - lastTickAt >= currentActiveMs()) {
      lastTickAt = timestamp;
      onTick();
    }
    scheduleNext();
  };

  const handleFocus = () => {
    focused = true;
    triggerWake();
  };

  const handleBlur = () => {
    focused = false;
    scheduleNext();
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      triggerWake();
    } else {
      clearTimer();
    }
  };

  const handleActivity = () => {
    if (disposed) return;
    const timestamp = now();
    const wasIdle = timestamp - lastActivityAt >= idleAfterMs;
    lastActivityAt = timestamp;
    if (!wasIdle || document.visibilityState !== "visible") return;
    if (timestamp - lastTickAt >= currentActiveMs()) {
      lastTickAt = timestamp;
      if (onWake) onWake();
      else onTick();
    }
    scheduleNext();
  };

  window.addEventListener("focus", handleFocus);
  window.addEventListener("blur", handleBlur);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  for (const eventName of ACTIVITY_EVENTS) {
    window.addEventListener(eventName, handleActivity, { passive: true, capture: true });
  }

  scheduleNext();

  return {
    reschedule: () => {
      if (!disposed) scheduleNext();
    },
    dispose: () => {
      disposed = true;
      clearTimer();
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      for (const eventName of ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, handleActivity, { capture: true });
      }
    },
  };
}
