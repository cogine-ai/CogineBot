const BOT_MESSAGES_KEY = "rakazo.showBotMessages";
const COLLAPSED_HOLDINGS_KEY = "rakazo.collapsedHoldingProgress";

export function readBotMessagesPreference(): boolean {
  try {
    return window.localStorage.getItem(BOT_MESSAGES_KEY) === "on";
  } catch {
    return false;
  }
}

export function writeBotMessagesPreference(enabled: boolean): void {
  try {
    window.localStorage.setItem(BOT_MESSAGES_KEY, enabled ? "on" : "off");
  } catch {
    // The current window still keeps the choice.
  }
}

export function readCollapsedHoldingProgress(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_HOLDINGS_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsedHoldingProgress(ids: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_HOLDINGS_KEY, JSON.stringify([...ids]));
  } catch {
    // Keep the collapse state in memory when storage is unavailable.
  }
}
