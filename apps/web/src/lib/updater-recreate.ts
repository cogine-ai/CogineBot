/**
 * Apply recreates the API container mid-request. ORPC then surfaces a generic transport
 * failure instead of the sidecar's completed run. Treat those as "wait for the new API".
 */
export function isLikelyUpdaterRecreateDisconnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("failed to fetch") ||
    message.includes("networkerror") ||
    message.includes("network request failed") ||
    message.includes("load failed") ||
    message.includes("fetch failed") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("socket hang up") ||
    message.includes("aborted") ||
    message.includes("the operation was aborted")
  );
}

export type { RecreateLastRun } from "@rakazo/core";
export { confirmUpdaterRecreate } from "@rakazo/core";

/** Timeout copy after recreate reconnect polling. */
export function recreateWaitTimeoutError(input: {
  sawApi: boolean;
  sawSidecar: boolean;
  lastError?: unknown;
}): Error {
  if (input.sawSidecar) {
    return new Error("The updater was still running when the wait timed out.");
  }
  if (input.sawApi) {
    return new Error("The updater sidecar was unavailable after reconnect.");
  }
  return input.lastError instanceof Error
    ? input.lastError
    : new Error("The API did not come back after the update.");
}
