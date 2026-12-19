import { registerSessionDiskCache } from "./session";

// A mode switch can close the screen. Keep only editable text in memory until sign-out.
export const threadDrafts = new Map<string, string>();
registerSessionDiskCache(() => threadDrafts.clear());
