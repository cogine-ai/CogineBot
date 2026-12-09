import { asRecord, readBoundedText } from "../connector-http.js";
import { combineSignals } from "../connector-safety.js";
import { NativeActionError } from "./action.js";
import { nativeAbortable } from "./network.js";

export async function requestAuthorizationJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  tokenMutation = init.method === "POST",
): Promise<{ body: Record<string, unknown>; headers: Headers }> {
  const bounded = combineSignals(signal, AbortSignal.timeout(20_000));
  let response: Response;
  try {
    response = await fetcher(url, { ...init, redirect: "manual", signal: bounded });
  } catch {
    throw new NativeActionError(
      "temporarily_unavailable",
      "The authorization service could not be reached.",
      { uncertain: tokenMutation },
    );
  }
  let body: Record<string, unknown> | undefined;
  try {
    const read = await nativeAbortable(readBoundedText(response, 1_000_000), bounded);
    if (!read.truncated) body = asRecord(JSON.parse(read.text));
  } catch {
    /* Never expose response text, credentials or upstream diagnostic payload. */
  }
  if (!response.ok || (body?.error !== undefined && !url.startsWith("https://slack.com/"))) {
    const code = body?.error;
    throw new NativeActionError(
      code === "invalid_client" || code === "incorrect_client_credentials"
        ? "not_configured"
        : response.status === 401 ||
            ["invalid_grant", "bad_refresh_token", "expired_token"].includes(String(code))
          ? "authorization_expired"
          : response.status === 429
            ? "rate_limited"
            : response.status >= 500
              ? "temporarily_unavailable"
              : "authorization_required",
      "The authorization service rejected this request.",
      {
        uncertain:
          tokenMutation &&
          (response.status === 408 ||
            response.status >= 500 ||
            ["internal_error", "fatal_error", "service_unavailable"].includes(String(code))),
      },
    );
  }
  if (!body)
    throw new NativeActionError(
      "incomplete_response",
      "The authorization response was incomplete.",
      { uncertain: tokenMutation },
    );
  return { body, headers: response.headers };
}
