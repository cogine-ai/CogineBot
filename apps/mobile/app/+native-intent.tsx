import { MCP_MOBILE_RETURN } from "@rakazo/contracts";
import { closeSettingsSheet, isSettingsLink } from "../lib/settings-sheet";

/** A link to a screen outside settings closes the settings sheet first, so the screen opens on
 * the root stack instead of over the sheet. Settings links open inside the sheet. */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string | null {
  // Android delivers the same intent to Expo Router and the auth session.
  // Only the session can match the callback to the active Space.
  if (
    path === MCP_MOBILE_RETURN ||
    path.startsWith(`${MCP_MOBILE_RETURN}#`) ||
    path.startsWith(`${MCP_MOBILE_RETURN}?`)
  )
    return null;
  if (!isSettingsLink(path)) closeSettingsSheet();
  return path;
}
