// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_POLL_MS,
  BOOTSTRAP_RETRY_MS,
  ROSTER_POLL_ACTIVE_MS,
  resolveAdaptivePollDelay,
  scheduleAdaptivePoll,
  USER_IDLE_AFTER_MS,
} from "./visibility-poll";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

describe("resolveAdaptivePollDelay", () => {
  it("returns null while document is hidden", () => {
    expect(
      resolveAdaptivePollDelay({
        visible: false,
        focused: true,
        idleMs: 0,
        activeMs: ROSTER_POLL_ACTIVE_MS,
      }),
    ).toBeNull();
  });

  it("uses activeMs when visible, focused, and recently active", () => {
    expect(
      resolveAdaptivePollDelay({
        visible: true,
        focused: true,
        idleMs: 10_000,
        activeMs: ROSTER_POLL_ACTIVE_MS,
      }),
    ).toBe(ROSTER_POLL_ACTIVE_MS);
  });

  it("backs off to backgroundMs when unfocused or idle", () => {
    expect(
      resolveAdaptivePollDelay({
        visible: true,
        focused: false,
        idleMs: 0,
        activeMs: ROSTER_POLL_ACTIVE_MS,
      }),
    ).toBe(BACKGROUND_POLL_MS);

    expect(
      resolveAdaptivePollDelay({
        visible: true,
        focused: true,
        idleMs: USER_IDLE_AFTER_MS,
        activeMs: ROSTER_POLL_ACTIVE_MS,
      }),
    ).toBe(BACKGROUND_POLL_MS);
  });
});

describe("scheduleAdaptivePoll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setVisibility("visible");
  });

  it("polls at activeMs while focused and backs off to backgroundMs after user idle", () => {
    const onTick = vi.fn();
    const poll = scheduleAdaptivePoll({
      activeMs: ROSTER_POLL_ACTIVE_MS,
      onTick,
    });

    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS - 1);
    expect(onTick).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onTick).toHaveBeenCalledTimes(1);

    // Advance past idle threshold (5 min = 10 active ticks total from mount).
    vi.advanceTimersByTime(USER_IDLE_AFTER_MS - ROSTER_POLL_ACTIVE_MS);
    expect(onTick).toHaveBeenCalledTimes(10);

    // Once idle, it must NOT fire again at 30s — it waits for BACKGROUND_POLL_MS (5 min).
    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS * 4);
    expect(onTick).toHaveBeenCalledTimes(10);

    vi.advanceTimersByTime(BACKGROUND_POLL_MS - ROSTER_POLL_ACTIVE_MS * 4);
    expect(onTick).toHaveBeenCalledTimes(11);

    // User interaction wakes it back to active cadence immediately when stale.
    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS);
    window.dispatchEvent(new Event("pointerdown"));
    expect(onTick).toHaveBeenCalledTimes(12);

    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS);
    expect(onTick).toHaveBeenCalledTimes(13);

    poll.dispose();
  });

  it("backs off immediately on blur and wakes on focus", () => {
    const onTick = vi.fn();
    const onWake = vi.fn();
    const poll = scheduleAdaptivePoll({
      activeMs: ROSTER_POLL_ACTIVE_MS,
      onTick,
      onWake,
    });

    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS * 3);
    expect(onTick).not.toHaveBeenCalled();

    vi.advanceTimersByTime(BACKGROUND_POLL_MS - ROSTER_POLL_ACTIVE_MS * 3);
    expect(onTick).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("focus"));
    expect(onWake).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS);
    expect(onTick).toHaveBeenCalledTimes(2);

    poll.dispose();
  });

  it("pauses completely while hidden and resumes on visibilitychange", () => {
    const onTick = vi.fn();
    const onWake = vi.fn();
    const poll = scheduleAdaptivePoll({
      activeMs: ROSTER_POLL_ACTIVE_MS,
      onTick,
      onWake,
    });

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(BACKGROUND_POLL_MS * 10);
    expect(onTick).not.toHaveBeenCalled();
    expect(onWake).not.toHaveBeenCalled();

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onWake).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS);
    expect(onTick).toHaveBeenCalledTimes(1);

    poll.dispose();
  });

  it("supports fast bootstrap retry switching to steady-state activeMs via reschedule()", () => {
    let ready = false;
    const onTick = vi.fn();
    const poll = scheduleAdaptivePoll({
      activeMs: () => (ready ? ROSTER_POLL_ACTIVE_MS : BOOTSTRAP_RETRY_MS),
      onTick,
    });

    vi.advanceTimersByTime(BOOTSTRAP_RETRY_MS);
    expect(onTick).toHaveBeenCalledTimes(1);

    ready = true;
    poll.reschedule();

    vi.advanceTimersByTime(BOOTSTRAP_RETRY_MS * 5);
    expect(onTick).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ROSTER_POLL_ACTIVE_MS - BOOTSTRAP_RETRY_MS * 5);
    expect(onTick).toHaveBeenCalledTimes(2);

    poll.dispose();
  });

  it("refreshes on wake only when stale if refreshOnWakeIfStale is set", () => {
    const onTick = vi.fn();
    const poll = scheduleAdaptivePoll({
      activeMs: 15_000,
      onTick,
      refreshOnWakeIfStale: true,
    });

    // Quick blur/focus within 5s should not burst an extra request.
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(5_000);
    window.dispatchEvent(new Event("focus"));
    expect(onTick).not.toHaveBeenCalled();

    // After being away >= 15s, returning to focus refreshes immediately.
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(20_000);
    window.dispatchEvent(new Event("focus"));
    expect(onTick).toHaveBeenCalledTimes(1);

    poll.dispose();
  });
});
