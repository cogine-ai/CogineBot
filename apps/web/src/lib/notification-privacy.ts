export const NOTIFICATION_PRIVACY_KEY = "rakazo.hideNotificationDetails";
let privateForSession = false;

/** Check again at delivery, including after permission prompts and changes in other windows. */
export function hideNotificationDetails(): boolean {
  if (privateForSession) return true;
  try {
    const stored = window.localStorage.getItem(NOTIFICATION_PRIVACY_KEY);
    return stored !== null && stored !== "off";
  } catch {
    return true;
  }
}

export function saveNotificationPrivacy(hidden: boolean): boolean {
  try {
    window.localStorage.setItem(NOTIFICATION_PRIVACY_KEY, hidden ? "on" : "off");
    privateForSession = false;
    return true;
  } catch {
    // Avoid exposing previews when the user's choice could not be persisted.
    privateForSession = true;
    return false;
  }
}
