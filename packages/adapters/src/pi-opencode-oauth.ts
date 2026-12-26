import { setTimeout as delay } from "node:timers/promises";
import type {
  AuthInteraction,
  MutableModels,
  OAuthAuth,
  OAuthCredential,
} from "@earendil-works/pi-ai";
import { readBodyCapped, withAbort } from "./web-ssrf.js";

export const OPENCODE_OAUTH_PROVIDER = "opencode";
export const OPENCODE_GO_OAUTH_PROVIDER = "opencode-go";
export const OPENCODE_CONSOLE_URL = "https://opencode.ai/console";
const OPENCODE_CONSOLE_ORIGIN = "https://opencode.ai";
const OPENCODE_LEGACY_CONSOLE_HOST = "console.opencode.ai";
export const OPENCODE_OAUTH_CLIENT_ID = "opencode-cli";
const OPENCODE_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const OPENCODE_USER_AGENT = "rakazo/1.0";
export const MAX_OPENCODE_OAUTH_RESPONSE_BYTES = 64 * 1024;
const OPENCODE_REQUEST_TIMEOUT_MS = 30_000;
const OPENCODE_REVOKE_TIMEOUT_MS = 5_000;
const OPENCODE_DEFAULT_INTERVAL_SECONDS = 5;
const OPENCODE_SLOW_DOWN_INCREMENT_SECONDS = 5;
const OPENCODE_MAX_DEVICE_EXPIRES_SECONDS = 30 * 60;
const SAFE_OAUTH_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export type OpenCodeOAuthOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  serverUrl?: string;
};

type OpenCodeOrg = {
  id: string;
  name?: string;
};

export function isOpenCodeOAuthProvider(providerId: string): boolean {
  return providerId === OPENCODE_OAUTH_PROVIDER || providerId === OPENCODE_GO_OAUTH_PROVIDER;
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Normalize the OpenCode Console server URL. Retired `console.opencode.ai`
 * values map to `https://opencode.ai/console`; non-HTTPS or foreign origins
 * are rejected so stored metadata can never redirect token requests elsewhere.
 */
export function normalizeOpenCodeServerUrl(server?: string): string {
  const raw = nonBlankString(server);
  if (!raw) return OPENCODE_CONSOLE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("OpenCode console URL is invalid.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("OpenCode console URL must be a plain HTTPS URL.");
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname === OPENCODE_LEGACY_CONSOLE_HOST) return OPENCODE_CONSOLE_URL;
  if (hostname !== "opencode.ai") {
    throw new Error("OpenCode console URL must use opencode.ai.");
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (normalizedPath === "" || normalizedPath === "/console") return OPENCODE_CONSOLE_URL;
  throw new Error("OpenCode console URL path is invalid.");
}

/**
 * Resolve OpenCode's device verification URI (which is returned as a relative
 * path such as `/console/device?user_code=...&client_id=...`) and enforce
 * HTTPS on the OpenCode Console origin.
 */
export function resolveOpenCodeVerificationUri(rawUri: string, serverUrl: string): string {
  const normalizedServer = normalizeOpenCodeServerUrl(serverUrl);
  const value = nonBlankString(rawUri);
  if (!value) throw new Error("OpenCode did not return a verification URL.");
  let resolved: URL;
  try {
    resolved = new URL(value, `${normalizedServer}/`);
  } catch {
    throw new Error("OpenCode returned an invalid verification URL.");
  }
  if (
    resolved.protocol !== "https:" ||
    resolved.username ||
    resolved.password ||
    resolved.origin !== OPENCODE_CONSOLE_ORIGIN
  ) {
    throw new Error("OpenCode verification URL must use HTTPS on opencode.ai.");
  }
  return resolved.toString();
}

function openCodeHeaders(accessToken?: string, jsonBody = false): Record<string, string> {
  return {
    Accept: "application/json",
    "User-Agent": OPENCODE_USER_AGENT,
    ...(jsonBody ? { "Content-Type": "application/json" } : {}),
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };
}

async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
  label: string,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_OPENCODE_OAUTH_RESPONSE_BYTES) {
    const cancel = response.body?.cancel() ?? Promise.resolve();
    await withAbort(
      cancel.catch(() => undefined),
      signal,
    ).catch(() => undefined);
    throw new Error(`${label} response is too large.`);
  }
  try {
    const bytes = await readBodyCapped(response, MAX_OPENCODE_OAUTH_RESPONSE_BYTES, signal);
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message === "Response is too large") {
      throw new Error(`${label} response is too large.`);
    }
    throw error;
  }
}

function safeOAuthErrorCode(body: unknown): string | undefined {
  const record = objectRecord(body);
  const raw = typeof record?.error === "string" ? record.error.trim().toLowerCase() : undefined;
  return raw && SAFE_OAUTH_ERROR_CODE.test(raw) ? raw : undefined;
}

function parseTokenSuccess(
  body: unknown,
  fallbackRefresh?: string,
): { access: string; refresh: string; expiresInSeconds: number; orgId?: string } | undefined {
  const record = objectRecord(body);
  const access = nonBlankString(record?.access_token);
  const refresh = nonBlankString(record?.refresh_token) ?? nonBlankString(fallbackRefresh);
  const expiresInSeconds = positiveFiniteNumber(record?.expires_in);
  if (!access || !refresh || !expiresInSeconds) return undefined;
  const orgId = nonBlankString(record?.org_id);
  return {
    access,
    refresh,
    expiresInSeconds,
    ...(orgId ? { orgId } : {}),
  };
}

function parseOrgs(body: unknown): OpenCodeOrg[] | undefined {
  if (!Array.isArray(body)) return undefined;
  const orgs: OpenCodeOrg[] = [];
  for (const item of body) {
    const record = objectRecord(item);
    const id = nonBlankString(record?.id);
    if (!id) return undefined;
    const name = nonBlankString(record?.name);
    orgs.push({ id, ...(name ? { name } : {}) });
  }
  return orgs;
}

async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

async function fetchOpenCodeAccountMeta(
  serverUrl: string,
  accessToken: string,
  tokenOrgId: string | undefined,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<{ accountId?: string; orgId?: string; orgName?: string }> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS)]);
  const headers = openCodeHeaders(accessToken);

  let accountId: string | undefined;
  try {
    const userRes = await request(`${serverUrl}/api/user`, {
      method: "GET",
      headers,
      redirect: "error",
      signal: requestSignal,
    });
    if (userRes.ok) {
      const userBody = objectRecord(
        await readBoundedJson(userRes, requestSignal, "OpenCode user lookup"),
      );
      accountId = nonBlankString(userBody?.id);
    } else {
      await userRes.body?.cancel().catch(() => undefined);
    }
  } catch {
    requestSignal.throwIfAborted();
  }

  const orgsRes = await request(`${serverUrl}/api/orgs`, {
    method: "GET",
    headers,
    redirect: "error",
    signal: requestSignal,
  });
  if (!orgsRes.ok) {
    await orgsRes.body?.cancel().catch(() => undefined);
    throw new Error(`OpenCode workspace lookup failed (${orgsRes.status}). Try again.`);
  }
  const orgs = parseOrgs(await readBoundedJson(orgsRes, requestSignal, "OpenCode workspace list"));
  if (!orgs) {
    throw new Error("OpenCode returned an invalid workspace list.");
  }

  let selectedOrg: OpenCodeOrg | undefined;
  if (tokenOrgId) {
    selectedOrg = orgs.find((org) => org.id === tokenOrgId);
    if (!selectedOrg) {
      throw new Error("OpenCode workspace could not be verified. Sign in again.");
    }
  } else if (orgs.length > 0) {
    selectedOrg = [...orgs].sort(
      (a, b) => (a.name ?? "").localeCompare(b.name ?? "") || a.id.localeCompare(b.id),
    )[0];
  }

  return {
    ...(accountId ? { accountId } : {}),
    ...(selectedOrg ? { orgId: selectedOrg.id } : {}),
    ...(selectedOrg?.name ? { orgName: selectedOrg.name } : {}),
  };
}

export function createOpenCodeOAuthAuth(
  providerId: string,
  options: OpenCodeOAuthOptions = {},
): OAuthAuth {
  const isGo = providerId === OPENCODE_GO_OAUTH_PROVIDER;
  const request = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const defaultServerUrl = normalizeOpenCodeServerUrl(options.serverUrl);

  return {
    name: isGo ? "OpenCode Go" : "OpenCode Zen",
    isSubscription: isGo,
    loginLabel: isGo ? "Sign in with OpenCode Go" : "Sign in with OpenCode",
    async login(interaction: AuthInteraction): Promise<OAuthCredential> {
      const signal = interaction.signal ?? new AbortController().signal;
      const startSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS),
      ]);
      const codeResponse = await request(`${defaultServerUrl}/auth/device/code`, {
        method: "POST",
        headers: openCodeHeaders(undefined, true),
        body: JSON.stringify({
          client_id: OPENCODE_OAUTH_CLIENT_ID,
          supports_org_scope: true,
        }),
        redirect: "error",
        signal: startSignal,
      });
      if (!codeResponse.ok) {
        await codeResponse.body?.cancel().catch(() => undefined);
        throw new Error(`OpenCode sign-in could not start (${codeResponse.status}). Try again.`);
      }
      const codeBody = objectRecord(
        await readBoundedJson(codeResponse, startSignal, "OpenCode device code"),
      );
      const deviceCode = nonBlankString(codeBody?.device_code);
      const userCode = nonBlankString(codeBody?.user_code);
      const rawVerificationUri =
        nonBlankString(codeBody?.verification_uri_complete) ??
        nonBlankString(codeBody?.verification_uri);
      const expiresInSeconds = Math.min(
        positiveFiniteNumber(codeBody?.expires_in) ?? 10 * 60,
        OPENCODE_MAX_DEVICE_EXPIRES_SECONDS,
      );
      let intervalSeconds =
        positiveFiniteNumber(codeBody?.interval) ?? OPENCODE_DEFAULT_INTERVAL_SECONDS;
      if (!deviceCode || !userCode || !rawVerificationUri) {
        throw new Error("OpenCode returned an invalid device sign-in response.");
      }
      const verificationUri = resolveOpenCodeVerificationUri(rawVerificationUri, defaultServerUrl);

      interaction.notify({
        type: "device_code",
        userCode,
        verificationUri,
        expiresInSeconds,
        intervalSeconds,
      });

      const deadline = now() + expiresInSeconds * 1000;
      let token:
        | { access: string; refresh: string; expiresInSeconds: number; orgId?: string }
        | undefined;

      while (now() < deadline) {
        const waitMs = Math.min(intervalSeconds * 1000, Math.max(0, deadline - now()));
        if (waitMs > 0) await sleep(waitMs, signal);
        signal.throwIfAborted();

        const pollSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS),
        ]);
        const tokenResponse = await request(`${defaultServerUrl}/auth/device/token`, {
          method: "POST",
          headers: openCodeHeaders(undefined, true),
          body: JSON.stringify({
            grant_type: OPENCODE_DEVICE_GRANT_TYPE,
            device_code: deviceCode,
            client_id: OPENCODE_OAUTH_CLIENT_ID,
          }),
          redirect: "error",
          signal: pollSignal,
        });
        const tokenBody = await readBoundedJson(
          tokenResponse,
          pollSignal,
          "OpenCode token exchange",
        ).catch((error: unknown) => {
          if (tokenResponse.ok) throw error;
          return undefined;
        });

        const oauthError = safeOAuthErrorCode(tokenBody);
        if (oauthError === "authorization_pending") continue;
        if (oauthError === "slow_down") {
          intervalSeconds += OPENCODE_SLOW_DOWN_INCREMENT_SECONDS;
          continue;
        }
        if (oauthError === "expired_token") {
          throw new Error("OpenCode sign-in expired. Try again.");
        }
        if (oauthError === "access_denied") {
          throw new Error("OpenCode sign-in was cancelled.");
        }
        if (!tokenResponse.ok) {
          throw new Error(`OpenCode sign-in failed (${tokenResponse.status}). Try again.`);
        }
        const parsed = parseTokenSuccess(tokenBody);
        if (!parsed) {
          throw new Error("OpenCode token exchange returned an invalid credential.");
        }
        token = parsed;
        break;
      }

      if (!token) {
        throw new Error("OpenCode sign-in expired. Try again.");
      }

      const meta = await fetchOpenCodeAccountMeta(
        defaultServerUrl,
        token.access,
        token.orgId,
        request,
        signal,
      );

      return {
        type: "oauth",
        access: token.access,
        refresh: token.refresh,
        expires: now() + token.expiresInSeconds * 1000,
        serverUrl: defaultServerUrl,
        ...meta,
      };
    },
    async refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
      const serverUrl = normalizeOpenCodeServerUrl(
        typeof credential.serverUrl === "string" ? credential.serverUrl : options.serverUrl,
      );
      const refreshToken = nonBlankString(credential.refresh);
      if (!refreshToken) {
        throw new Error("OpenCode token refresh failed (400): invalid_grant");
      }
      const requestSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS),
      ]);
      const response = await request(`${serverUrl}/auth/device/token`, {
        method: "POST",
        headers: openCodeHeaders(undefined, true),
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: OPENCODE_OAUTH_CLIENT_ID,
        }),
        redirect: "error",
        signal: requestSignal,
      });
      const body = await readBoundedJson(response, requestSignal, "OpenCode token refresh").catch(
        (error: unknown) => {
          if (response.ok) throw error;
          return undefined;
        },
      );
      if (!response.ok) {
        const errorCode = safeOAuthErrorCode(body);
        throw new Error(
          errorCode
            ? `OpenCode token refresh failed (${response.status}): ${errorCode}`
            : `OpenCode token refresh failed (${response.status})`,
        );
      }
      const parsed = parseTokenSuccess(body, refreshToken);
      if (!parsed) {
        throw new Error("OpenCode token refresh returned an invalid credential.");
      }
      const storedOrgId = nonBlankString(credential.orgId);
      const storedOrgName = nonBlankString(credential.orgName);
      const storedAccountId = nonBlankString(credential.accountId);
      const nextOrgId = parsed.orgId ?? storedOrgId;
      const keepOrgName = Boolean(storedOrgName && (!parsed.orgId || parsed.orgId === storedOrgId));
      return {
        type: "oauth",
        access: parsed.access,
        refresh: parsed.refresh,
        expires: now() + parsed.expiresInSeconds * 1000,
        serverUrl,
        ...(storedAccountId ? { accountId: storedAccountId } : {}),
        ...(nextOrgId ? { orgId: nextOrgId } : {}),
        ...(keepOrgName && storedOrgName ? { orgName: storedOrgName } : {}),
      };
    },
    async toAuth(credential: OAuthCredential) {
      const access = nonBlankString(credential.access);
      if (!access) {
        return {};
      }
      const orgId = nonBlankString(credential.orgId);
      return {
        apiKey: access,
        headers: {
          Authorization: `Bearer ${access}`,
          ...(orgId ? { "x-org-id": orgId } : {}),
        },
      };
    },
  };
}

/** Attach OpenCode Console OAuth alongside API-key auth without altering existing keys or models. */
export function withOpenCodeOAuth(
  models: MutableModels,
  options: OpenCodeOAuthOptions = {},
): MutableModels {
  if (typeof models.getProvider !== "function" || typeof models.setProvider !== "function") {
    return models;
  }
  for (const providerId of [OPENCODE_OAUTH_PROVIDER, OPENCODE_GO_OAUTH_PROVIDER]) {
    const provider = models.getProvider(providerId);
    if (!provider) continue;
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: createOpenCodeOAuthAuth(providerId, options),
      },
    });
  }
  return models;
}

/** Best-effort 5s remote token revocation on disconnect. Never throws or logs token material. */
export async function revokeOpenCodeOAuthToken(
  credential: OAuthCredential,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<boolean> {
  const refreshToken = nonBlankString(credential.refresh);
  if (!refreshToken) return false;
  let serverUrl: string;
  try {
    serverUrl = normalizeOpenCodeServerUrl(
      typeof credential.serverUrl === "string" ? credential.serverUrl : undefined,
    );
  } catch {
    return false;
  }
  const request = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(OPENCODE_REVOKE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await request(`${serverUrl}/auth/oauth/revoke`, {
      method: "POST",
      headers: openCodeHeaders(undefined, true),
      body: JSON.stringify({
        token: refreshToken,
        token_type_hint: "refresh_token",
        client_id: OPENCODE_OAUTH_CLIENT_ID,
      }),
      redirect: "error",
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
