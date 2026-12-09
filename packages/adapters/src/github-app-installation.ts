import type { KeyObject } from "node:crypto";
import { createPrivateKey, sign } from "node:crypto";
import { asRecord } from "./connector-http.js";
import { NativeActionError } from "./native-connectors/action.js";
import { requestAuthorizationJson } from "./native-connectors/authorization-http.js";

export const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2026-03-10",
};
export const GITHUB_APP_ID = /^[1-9][0-9]*$/;

export function parseGitHubAppPrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048)
      return key;
  } catch {
    // Key parser diagnostics are not safe to propagate.
  }
  throw new NativeActionError(
    "invalid_input",
    "A valid RSA private key of at least 2048 bits is required.",
  );
}

function matchesGitHubId(value: unknown, expected: string) {
  return (
    value === expected ||
    (typeof value === "number" && Number.isSafeInteger(value) && String(value) === expected)
  );
}

export async function mintGitHubAppInstallationToken(
  { appId, installationId, key }: { appId: string; installationId: string; key: KeyObject },
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const message = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: appId, iat: now - 60, exp: now + 9 * 60 })}`;
  const jwt = `${message}.${sign("RSA-SHA256", Buffer.from(message), key).toString("base64url")}`;
  const headers = { ...GH_HEADERS, Authorization: `Bearer ${jwt}` };
  const installationUrl = `https://api.github.com/app/installations/${installationId}`;
  const { body: app } = await requestAuthorizationJson(
    fetcher,
    "https://api.github.com/app",
    { headers },
    signal,
  );
  if (!matchesGitHubId(app.id, appId))
    throw new NativeActionError(
      "authorization_required",
      "The private key belongs to another GitHub App.",
    );
  const { body: install } = await requestAuthorizationJson(
    fetcher,
    installationUrl,
    { headers },
    signal,
  );
  if (
    !matchesGitHubId(install.id, installationId) ||
    !matchesGitHubId(install.app_id, appId) ||
    install.suspended_at
  )
    throw new NativeActionError(
      "authorization_required",
      "The GitHub installation is unavailable or belongs to another app.",
    );
  const account = asRecord(install.account);
  if (!account)
    throw new NativeActionError(
      "incomplete_response",
      "The authorization service omitted the installation account.",
    );
  const { body } = await requestAuthorizationJson(
    fetcher,
    `${installationUrl}/access_tokens`,
    { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" },
    signal,
  );
  const permissions = asRecord(body.permissions);
  if (!permissions)
    throw new NativeActionError(
      "incomplete_response",
      "The authorization service omitted the installation token permissions.",
    );
  const expiresAt = new Date(typeof body.expires_at === "string" ? body.expires_at : NaN);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())
    throw new NativeActionError(
      "incomplete_response",
      "GitHub returned an invalid installation token expiry.",
    );
  const accessToken = body.token;
  if (typeof accessToken !== "string" || !accessToken || /\s/.test(accessToken))
    throw new NativeActionError(
      "incomplete_response",
      "GitHub did not return a valid installation access token.",
    );
  return { accessToken, expiresAt, permissions, account };
}
