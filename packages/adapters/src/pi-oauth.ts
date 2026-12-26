import { randomUUID } from "node:crypto";
import type {
  AuthInteraction,
  Credential,
  OAuthAuth,
  OAuthCredential,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type {
  AgentModelOAuthCredential,
  ModelCredentialFailedState,
  ModelCredentialRetireReason,
  SecretStore,
} from "@rakazo/adapter-kit";
import type {
  ModelApiProtocol,
  ModelContextLimits,
  ModelOAuthBegin,
  ModelOAuthSignInMode,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  ModelApiProtocolSchema,
  ModelContextLimitsSchema,
  ModelSettingsSchema,
  parseModelHeaders,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  CHATGPT_PLAN_TERMINAL_REFRESH_ERROR_CODES,
  chatGPTPlanRefreshDeferred,
  chatGPTPlanRotationCheckpoint,
  createChatGPTPlanOAuthAuth,
  readChatGPTPlanCredential,
} from "./chatgpt-plan-auth.js";
import { withChatGPTPlanCredentialLock } from "./chatgpt-plan-credential-lock.js";
import { CHATGPT_PLAN_PROVIDER_ID } from "./chatgpt-plan-provider.js";
import { createManualAnthropicOAuthLogin } from "./pi-anthropic-oauth.js";
import {
  createOpenCodeOAuthAuth,
  isOpenCodeOAuthProvider,
  OPENCODE_GO_OAUTH_PROVIDER,
  OPENCODE_OAUTH_PROVIDER,
} from "./pi-opencode-oauth.js";
import { REFRESH_REQUEST_TIMEOUT_MS, withRefreshLock } from "./refresh-lock.js";
import { deferSecretNotifications } from "./secret-store-factory.js";

export const CHATGPT_OAUTH_PROVIDER = "openai-codex";
export const COPILOT_OAUTH_PROVIDER = "github-copilot";
export const XAI_OAUTH_PROVIDER = "xai";
export const ANTHROPIC_OAUTH_PROVIDER = "anthropic";
export { OPENCODE_GO_OAUTH_PROVIDER, OPENCODE_OAUTH_PROVIDER };

export const SUBSCRIPTION_SIGN_IN_PROVIDERS: Record<
  string,
  {
    mode: ModelOAuthSignInMode;
    loginLabel: string;
    hint: string;
    billing: string;
  }
> = {
  [CHATGPT_PLAN_PROVIDER_ID]: {
    mode: "auth-url",
    loginLabel: "Continue with ChatGPT",
    hint: "ChatGPT plan",
    billing: "Uses your ChatGPT plan.",
  },
  [CHATGPT_OAUTH_PROVIDER]: {
    mode: "device-code",
    loginLabel: "Sign in with ChatGPT Plus/Pro",
    hint: "ChatGPT Plus/Pro",
    billing:
      "Sign in with ChatGPT Plus or Pro. Uses your OpenAI subscription. CogineBot does not pay.",
  },
  [COPILOT_OAUTH_PROVIDER]: {
    mode: "device-code",
    loginLabel: "Sign in with GitHub Copilot",
    hint: "Copilot",
    billing: "Sign in with GitHub Copilot. Uses your Copilot subscription. CogineBot does not pay.",
  },
  [XAI_OAUTH_PROVIDER]: {
    mode: "device-code",
    loginLabel: "Sign in with SuperGrok or X Premium",
    hint: "SuperGrok / key",
    billing:
      "Sign in with SuperGrok or X Premium, or paste an xAI API key. CogineBot does not pay.",
  },
  [ANTHROPIC_OAUTH_PROVIDER]: {
    mode: "auth-url",
    loginLabel: "Sign in with Claude Pro/Max",
    hint: "Claude Pro/Max / key",
    // Button + "Or paste an API key" already explain the choices; no extra paragraph.
    billing: "",
  },
  [OPENCODE_GO_OAUTH_PROVIDER]: {
    mode: "device-code",
    loginLabel: "Sign in with OpenCode Go",
    hint: "OpenCode Go / key",
    billing: "",
  },
  [OPENCODE_OAUTH_PROVIDER]: {
    mode: "device-code",
    loginLabel: "Sign in with OpenCode",
    hint: "OpenCode / key",
    billing: "",
  },
};

const MIN_OAUTH_VALIDITY_MS = 5 * 60 * 1000;
const SIGN_IN_START_WAIT_MS = 30_000;
/** Bound on a detached credential refresh so it cannot pin the shared lock. */
const REFRESH_KICK_TIMEOUT_MS = 30_000;
const CORRUPT_MODEL_SECRET_MESSAGE =
  "Stored model credential is corrupt. Connect the provider again.";

/** A recognized connection format must not be overwritten as a legacy key. */
export class ModelConnectionConfigurationError extends Error {
  constructor() {
    super("Model connection is unavailable.");
    this.name = "ModelConnectionConfigurationError";
  }
}

const TERMINAL_REFRESH_ERROR_MARKERS = [
  ...CHATGPT_PLAN_TERMINAL_REFRESH_ERROR_CODES,
  // pi's Kimi Coding refresh reports a dead credential (401, 403, or a body
  // `error: "invalid_grant"`) as this message without embedding the OAuth
  // marker text itself.
  "Kimi Code token refresh unauthorized",
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Word-ish boundaries keep `invalid_grant` from matching a longer token such
// as `not_invalid_grant`, while still matching the quoted JSON bodies pi embeds
// in its refresh errors.
const TERMINAL_REFRESH_ERROR_PATTERNS = TERMINAL_REFRESH_ERROR_MARKERS.map(
  (marker) =>
    [marker, new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(marker)}([^A-Za-z0-9_]|$)`)] as const,
);

// pi embeds the token endpoint's HTTP status inside refresh error messages —
// `failed (400):` for OpenAI Codex, `(HTTP 400)` for xAI, `(status 401)` for
// Kimi Code, `status=400` inside Anthropic's flattened details, and
// `401 Unauthorized:` at the start for GitHub Copilot — so extract only those
// anchored shapes. A loose `\d{3}` would also match unrelated numbers quoted
// in response bodies.
const REFRESH_ERROR_STATUS_PATTERNS = [
  /\bHTTP (\d{3})\b/gi,
  /\bstatus[= ](\d{3})\b/gi,
  /\((\d{3})\)/g,
  /^(\d{3})(?=[\s:])/g,
];

// OAuth terminal rejections arrive as 400/401/403; a 5xx or unparseable status
// stays transient even when the response body quotes a marker.
const TERMINAL_REFRESH_HTTP_STATUSES = new Set([400, 401, 403]);

// A layer's own status lives in pi's header formatting, before the embedded
// response payload. Everything past the first payload marker — `): ` closing a
// parenthesized status, `: {` opening a JSON body, `body=`/`stack=` fields in
// Anthropic's flattened details, a bare `500: ` ending a flat status header,
// or the `: ` after a Copilot-style leading status — is quoted server text
// where a mention like "status 502" must not veto (or grant) terminality.
function statusHeader(message: string): string {
  let end = message.length;
  const cutAt = (index: number, keep = 0) => {
    if (index >= 0) end = Math.min(end, index + keep);
  };
  cutAt(message.indexOf("): "), 1); // keep ")" so `(400)` still parses
  cutAt(message.indexOf(": {"), 1);
  cutAt(message.indexOf("body="));
  cutAt(message.indexOf("stack="));
  const flat = /(\d{3}): /.exec(message);
  if (flat && message.charAt(flat.index - 1) !== "(") {
    // Keep the 3 status digits so the flat header still parses.
    end = Math.min(end, flat.index + 3);
  }
  if (/^\d{3}[\s:]/.test(message)) cutAt(message.indexOf(": "), 1);
  return message.slice(0, end);
}

const MAX_REFRESH_ERROR_CHAIN_DEPTH = 10;

/**
 * The matched terminal marker when a refresh failure permanently kills the
 * stored credential, `undefined` for transient failures (timeouts, network
 * errors, 5xx, malformed or unknown responses) that must not retire it. pi
 * wraps provider errors in `ModelsError("oauth", "OAuth refresh failed for
 * <provider>", { cause })`, and the provider-level message embeds the token
 * endpoint's HTTP status and body, so inspect the whole `cause` chain: a
 * marker retires only when a terminal 4xx status accompanies it — and a 5xx
 * reported as ANY layer's own status vetoes it, since a gateway failure can
 * wrap a quoted marker without the token endpoint having judged the
 * credential at all.
 */
export function terminalOAuthRefreshErrorMarker(error: unknown): string | undefined {
  let marker: string | undefined;
  let terminalStatus = false;
  let serverErrorStatus = false;
  let current: unknown = error;
  for (
    let depth = 0;
    current !== undefined && current !== null && depth < MAX_REFRESH_ERROR_CHAIN_DEPTH;
    depth += 1
  ) {
    const message =
      current instanceof Error ? current.message : typeof current === "string" ? current : "";
    marker ??= TERMINAL_REFRESH_ERROR_PATTERNS.find(([, pattern]) => pattern.test(message))?.[0];
    const header = statusHeader(message);
    for (const pattern of REFRESH_ERROR_STATUS_PATTERNS) {
      for (const match of header.matchAll(pattern)) {
        const status = Number(match[1]);
        if (TERMINAL_REFRESH_HTTP_STATUSES.has(status)) terminalStatus = true;
        else if (status >= 500 && status <= 599) serverErrorStatus = true;
      }
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return marker !== undefined && terminalStatus && !serverErrorStatus ? marker : undefined;
}

const OPENAI_AUTH_CLAIMS_NAMESPACE = "https://api.openai.com/auth";

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    return payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Readable failure surfaced when a refresh comes back for a different ChatGPT
 * account than the one that was connected.
 */
export const OAUTH_ACCOUNT_CHANGED_ERROR =
  "The ChatGPT account changed during sign-in refresh. Connect the provider again.";

/** A string with non-whitespace content, or `undefined` for every other value. */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Account identity asserted by an OAuth credential: a non-blank `accountId`
 * (pi's Codex refresh always sets it), else `chatgpt_account_id` from the
 * access JWT. The `https://api.openai.com/auth` claim is used only when it is
 * a non-blank string; otherwise a non-blank top-level claim is used. Never
 * throws: an undecodable token yields `undefined`, which conservatively
 * disables the account-change comparison instead of breaking refresh.
 */
export function oauthCredentialAccountId(credential: OAuthCredential): string | undefined {
  const direct = nonBlankString(credential.accountId);
  if (direct) return direct;
  const payload = decodeJwtPayload(credential.access);
  if (!payload) return undefined;
  const namespaced = payload[OPENAI_AUTH_CLAIMS_NAMESPACE];
  const claims =
    namespaced && typeof namespaced === "object"
      ? (namespaced as Record<string, unknown>)
      : undefined;
  return nonBlankString(claims?.chatgpt_account_id) ?? nonBlankString(payload.chatgpt_account_id);
}

const retiredCredentialErrors = new WeakSet<object>();

/**
 * A credential was deleted before the model started. Account-change throws this
 * directly. A terminal refresh keeps its original provider error and is recorded
 * in `retiredCredentialErrors` so callers can still see that error object.
 */
export class RetiredModelCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetiredModelCredentialError";
  }
}

export function markRetiredModelCredentialError(error: unknown): void {
  if (typeof error === "object" && error !== null) retiredCredentialErrors.add(error);
}

export function isRetiredModelCredentialError(error: unknown): boolean {
  return (
    error instanceof RetiredModelCredentialError ||
    (typeof error === "object" && error !== null && retiredCredentialErrors.has(error))
  );
}

export type StoredModelLimits = ModelContextLimits;

/** Settings saved for individual models, keyed by model id. */
type StoredModelSettings = { models?: Record<string, ModelSettings> };

export function parseStoredModelSettings(value: unknown): StoredModelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const models: Record<string, ModelSettings> = Object.create(null);
  for (const [modelId, settings] of Object.entries(value)) {
    const parsed = ModelSettingsSchema.safeParse(settings);
    // An empty entry is kept: it means the model's card, not the connection's earlier values.
    if (modelId.trim() && parsed.success) models[modelId] = parsed.data;
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

function serializedModelSettings(secret: StoredModelSettings): StoredModelSettings {
  return parseStoredModelSettings(secret.models);
}

/** Model settings a connection keeps when its sign-in is refreshed or replaced. */
export type KeptModelSettings = StoredModelSettings & { maxTokens?: number };

export function keptModelSettings(secret: StoredModelSecret | undefined): KeptModelSettings {
  if (!secret) return {};
  return {
    ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
    ...serializedModelSettings(secret),
  };
}

function modelLimits(value: Record<string, unknown>): StoredModelLimits {
  const cache = ModelContextLimitsSchema.shape.cacheCapabilities.safeParse(value.cacheCapabilities);
  const window = ModelContextLimitsSchema.shape.contextWindow.safeParse(value.contextWindow);
  return {
    ...(cache.success && cache.data !== undefined ? { cacheCapabilities: cache.data } : {}),
    ...(window.success && window.data !== undefined ? { contextWindow: window.data } : {}),
  };
}

export type StoredModelSecret =
  | ({
      kind: "api_key";
      key: string;
      maxTokens?: number;
      accountId?: string;
      gatewayId?: string;
    } & StoredModelLimits &
      StoredModelSettings)
  | ({ kind: "oauth"; credential: OAuthCredential; maxTokens?: number } & StoredModelSettings)
  | ({
      kind: "openai_compatible";
      baseUrl: string;
      apiKey?: string;
      apiProtocol?: ModelApiProtocol;
      headers?: Record<string, string>;
      reasoning?: boolean;
      thinkingLevel?: ThinkingLevel | null;
      maxTokens?: number;
      contextWindow?: number;
      visionModelIds?: string[];
      enabledModelIds?: string[];
      maxImagesPerPrompt?: number;
    } & StoredModelLimits &
      StoredModelSettings);

export type PiOAuthConnected = {
  status: "connected";
  credential: OAuthCredential;
  provider: string;
  modelId?: string;
  thinkingLevel?: string | null;
  label?: string;
  signal: AbortSignal;
};

export type PiOAuthComplete =
  | { status: "pending" }
  | PiOAuthConnected
  | { status: "error"; error: string };

export type PiOAuthFinish<T> =
  | { status: "pending" }
  | { status: "connected"; value: T }
  | { status: "error"; error: string };

export type PiOAuthBegin = ModelOAuthBegin;

type WithoutLogin<T> = T extends unknown ? Omit<T, "loginId" | "provider"> : never;
type PiOAuthStarted = WithoutLogin<PiOAuthBegin>;

type LoginFn = (
  providerId: string,
  type: "oauth",
  interaction: AuthInteraction,
) => Promise<Credential>;

type SessionState = "pending" | "ready" | "finalizing" | "consumed";

type Session = {
  id: string;
  scope: string;
  userId: string;
  spaceId: string;
  provider: string;
  modelId?: string;
  thinkingLevel?: string | null;
  label?: string;
  abort: AbortController;
  state: SessionState;
  credential?: OAuthCredential;
  error?: string;
  finishing?: Promise<void>;
  // auth-url flows: resolves the runtime's "paste the redirect URL" prompt.
  submitCode?: (input: string) => void;
  codeSubmitted?: boolean;
  expiresTimer?: ReturnType<typeof setTimeout>;
  /** The expiry timer fired while finish() was still persisting. */
  expired?: boolean;
};

function isOAuthCredential(value: Credential): value is OAuthCredential {
  return value.type === "oauth";
}

function readOAuthCredential(value: unknown): OAuthCredential | undefined {
  if (!value || typeof value !== "object") return undefined;
  const parsed = value as Record<string, unknown>;
  // Product ChatGPT connections always persist their account catalog. Generic Pi
  // providers may also retain clientId or hostId, so those fields cannot identify it.
  if (Object.hasOwn(parsed, "chatgptPlanModels")) {
    return readChatGPTPlanCredential(parsed);
  }
  if (
    parsed.type === "oauth" &&
    typeof parsed.access === "string" &&
    typeof parsed.refresh === "string" &&
    typeof parsed.expires === "number"
  ) {
    return parsed as OAuthCredential;
  }
  return undefined;
}

function parsedRoutingId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parsedMaxTokens(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_MODEL_MAX_TOKENS
    ? value
    : undefined;
}

function parsedModelIds(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter(
        (modelId): modelId is string => typeof modelId === "string" && modelId.trim().length > 0,
      )
    : undefined;
}

function modelSecretProtocol(input: unknown): ModelApiProtocol | undefined {
  if (input === undefined) return undefined;
  const parsed = ModelApiProtocolSchema.safeParse(input);
  if (!parsed.success) throw new ModelConnectionConfigurationError();
  return parsed.data;
}

function modelSecretHeaders(input: unknown): Record<string, string> | undefined {
  if (input === undefined) return undefined;
  try {
    return parseModelHeaders(input);
  } catch {
    throw new ModelConnectionConfigurationError();
  }
}

export function parseModelSecret(plaintext: string): StoredModelSecret {
  const trimmed = plaintext.trim();
  if (!trimmed.startsWith("{")) return { kind: "api_key", key: plaintext };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Treat malformed JSON as a literal API key.
    return { kind: "api_key", key: plaintext };
  }
  if (parsed.kind === "openai_compatible") {
    const apiProtocol = modelSecretProtocol(parsed.apiProtocol);
    const headers = modelSecretHeaders(parsed.headers);
    if (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.trim()) {
      throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    }
    const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey : undefined;
    const parsedThinkingLevel = ThinkingLevelSchema.nullable().safeParse(parsed.thinkingLevel);
    const thinkingLevel = parsedThinkingLevel.success ? parsedThinkingLevel.data : undefined;
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const contextWindow =
      typeof parsed.contextWindow === "number" &&
      Number.isInteger(parsed.contextWindow) &&
      parsed.contextWindow >= 1 &&
      parsed.contextWindow <= MAX_MODEL_CONTEXT_WINDOW
        ? parsed.contextWindow
        : undefined;
    const visionModelIds = parsedModelIds(parsed.visionModelIds);
    const enabledModelIds = parsedModelIds(parsed.enabledModelIds);
    const maxImagesPerPrompt =
      typeof parsed.maxImagesPerPrompt === "number" &&
      Number.isInteger(parsed.maxImagesPerPrompt) &&
      parsed.maxImagesPerPrompt >= 1 &&
      parsed.maxImagesPerPrompt <= 1000
        ? parsed.maxImagesPerPrompt
        : undefined;
    return {
      kind: "openai_compatible",
      baseUrl: parsed.baseUrl.trim(),
      ...(apiProtocol !== undefined ? { apiProtocol } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(typeof parsed.reasoning === "boolean" ? { reasoning: parsed.reasoning } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(visionModelIds ? { visionModelIds } : {}),
      ...(enabledModelIds ? { enabledModelIds } : {}),
      ...(maxImagesPerPrompt !== undefined ? { maxImagesPerPrompt } : {}),
      ...modelLimits(parsed),
      ...parseStoredModelSettings(parsed.models),
    };
  }
  if (parsed.kind === "api_key") {
    if (typeof parsed.key !== "string" || !parsed.key) {
      throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    }
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    const accountId = parsedRoutingId(parsed.accountId);
    const gatewayId = parsedRoutingId(parsed.gatewayId);
    return {
      kind: "api_key",
      key: parsed.key,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(accountId ? { accountId } : {}),
      ...(gatewayId ? { gatewayId } : {}),
      ...modelLimits(parsed),
      ...parseStoredModelSettings(parsed.models),
    };
  }
  if (parsed.kind === "oauth") {
    const credential = readOAuthCredential(parsed.credential);
    if (!credential) throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    const maxTokens = parsedMaxTokens(parsed.maxTokens);
    return {
      kind: "oauth",
      credential,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...parseStoredModelSettings(parsed.models),
    };
  }
  // Legacy secrets serialize the bare OAuth credential without a kind wrapper.
  if (parsed.type === "oauth") {
    const credential = readOAuthCredential(parsed);
    if (!credential) throw new Error(CORRUPT_MODEL_SECRET_MESSAGE);
    return { kind: "oauth", credential };
  }
  return { kind: "api_key", key: plaintext };
}

export function serializeModelSecret(secret: StoredModelSecret): string {
  if (secret.kind === "oauth") {
    const models = serializedModelSettings(secret);
    if (secret.maxTokens === undefined && !models.models) return JSON.stringify(secret.credential);
    return JSON.stringify({
      kind: "oauth",
      credential: secret.credential,
      ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
      ...models,
    });
  }
  if (secret.kind === "openai_compatible") {
    const apiProtocol = modelSecretProtocol(secret.apiProtocol);
    const headers = modelSecretHeaders(secret.headers);
    return JSON.stringify({
      kind: "openai_compatible",
      ...modelLimits(secret as unknown as Record<string, unknown>),
      baseUrl: secret.baseUrl,
      ...(apiProtocol !== undefined ? { apiProtocol } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(secret.apiKey ? { apiKey: secret.apiKey } : {}),
      ...(secret.reasoning !== undefined ? { reasoning: secret.reasoning } : {}),
      ...(secret.thinkingLevel !== undefined ? { thinkingLevel: secret.thinkingLevel } : {}),
      ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
      ...(secret.contextWindow !== undefined ? { contextWindow: secret.contextWindow } : {}),
      ...(secret.visionModelIds !== undefined ? { visionModelIds: secret.visionModelIds } : {}),
      ...(secret.enabledModelIds !== undefined ? { enabledModelIds: secret.enabledModelIds } : {}),
      ...(secret.maxImagesPerPrompt !== undefined
        ? { maxImagesPerPrompt: secret.maxImagesPerPrompt }
        : {}),
      ...serializedModelSettings(secret),
    });
  }
  const models = serializedModelSettings(secret);
  if (
    secret.maxTokens === undefined &&
    secret.accountId === undefined &&
    secret.gatewayId === undefined &&
    secret.contextWindow === undefined &&
    secret.cacheCapabilities === undefined &&
    !models.models &&
    !secret.key.trimStart().startsWith("{")
  ) {
    return secret.key;
  }
  return JSON.stringify({
    kind: "api_key",
    key: secret.key,
    ...(secret.maxTokens !== undefined ? { maxTokens: secret.maxTokens } : {}),
    ...(secret.accountId ? { accountId: secret.accountId } : {}),
    ...(secret.gatewayId ? { gatewayId: secret.gatewayId } : {}),
    ...modelLimits(secret as unknown as Record<string, unknown>),
    ...models,
  });
}

export function secretValuesToRedact(secret: StoredModelSecret): string[] {
  if (secret.kind === "api_key") return secret.key ? [secret.key] : [];
  if (secret.kind === "openai_compatible") {
    // Short routing values belong to request-error sanitization, not model text redaction.
    const headers = Object.values(secret.headers ?? {}).flatMap((value) => {
      const normalized = value.trim();
      return normalized.length >= 8 ? [value, normalized] : [];
    });
    return [...new Set([...(secret.apiKey ? [secret.apiKey] : []), ...headers])];
  }
  const idToken = (secret.credential as Record<string, unknown>).idToken;
  const pending = (secret.credential as Record<string, unknown>).pendingRotation as
    | { response?: Record<string, unknown> }
    | undefined;
  const pendingTokens = [
    pending?.response?.access_token,
    pending?.response?.refresh_token,
    pending?.response?.id_token,
  ].filter((value): value is string => typeof value === "string");
  return [
    secret.credential.access,
    secret.credential.refresh,
    typeof idToken === "string" ? idToken : "",
    ...pendingTokens,
  ].filter(Boolean);
}

/**
 * Build the stale-failure fence `retireModelCredential` applies inside its
 * transaction. The predicate reports whether the credential's current secret
 * row still decrypts to the exact OAuth material whose refresh failed — same
 * access token, refresh token, and expiry — so a row rewritten by a concurrent
 * successful refresh or reconnect skips the delete instead of losing the newer
 * tokens. Anything that cannot be verified (unreadable ciphertext, non-OAuth
 * material) reports false so the delete is skipped rather than destroying a
 * credential it cannot prove stale.
 */
export function matchesFailedOAuthSecret(
  load: (ciphertext: string, secretId: string) => string | Promise<string>,
  failed: ModelCredentialFailedState,
): (secret: { id: string; ciphertext: string }) => Promise<boolean> {
  return async (secret) => {
    try {
      const stored = parseModelSecret(await load(secret.ciphertext, secret.id));
      return (
        stored.kind === "oauth" &&
        stored.credential.access === failed.access &&
        stored.credential.refresh === failed.refresh &&
        stored.credential.expires === failed.expires
      );
    } catch {
      return false;
    }
  };
}

/**
 * Reads the Codex access token's compute-residency claim. The raw value is
 * forwarded unvalidated so future regions work without a client update; it
 * never throws — a malformed token fails later in pi's own claim extraction.
 */
export function codexComputeResidency(accessToken: string | undefined): string | undefined {
  const record = accessToken ? decodeJwtPayload(accessToken) : undefined;
  if (!record) return undefined;
  const namespaced = record[OPENAI_AUTH_CLAIMS_NAMESPACE];
  const claim =
    (namespaced && typeof namespaced === "object"
      ? (namespaced as Record<string, unknown>).chatgpt_compute_residency
      : undefined) ?? record.chatgpt_compute_residency;
  if (typeof claim !== "string" || claim === "" || claim === "no_constraint") {
    return undefined;
  }
  return claim;
}

export function loadProviderOAuth(providerId: string): OAuthAuth | undefined {
  if (providerId === CHATGPT_PLAN_PROVIDER_ID) return createChatGPTPlanOAuthAuth();
  if (isOpenCodeOAuthProvider(providerId)) return createOpenCodeOAuthAuth(providerId);
  return providerCatalog().getProvider(providerId)?.auth.oauth;
}

let cachedProviderCatalog: ReturnType<typeof builtinModels> | undefined;

function providerCatalog() {
  cachedProviderCatalog ??= builtinModels();
  return cachedProviderCatalog;
}

type ResolveModelOpts = {
  persist?: (next: string) => Promise<void>;
  retire?: (
    reason: ModelCredentialRetireReason,
    detail?: string,
    failed?: ModelCredentialFailedState,
  ) => Promise<boolean | undefined>;
  now?: number;
  oauth?: Pick<OAuthAuth, "refresh" | "toAuth">;
  signal?: AbortSignal;
};

export async function resolveModelAuth(
  plaintext: string,
  provider: string,
  opts?: ResolveModelOpts,
): Promise<{ secret: StoredModelSecret; apiKey: string }> {
  const parsed = parseModelSecret(plaintext);
  if (parsed.kind === "api_key") return { secret: parsed, apiKey: parsed.key };
  if (parsed.kind === "openai_compatible") {
    return { secret: parsed, apiKey: parsed.apiKey ?? "" };
  }
  const oauth = opts?.oauth ?? loadProviderOAuth(provider);
  if (!oauth) {
    throw new Error(`No OAuth handler for ${provider}. Sign in again from onboarding.`);
  }
  const now = opts?.now ?? Date.now();
  let credential = parsed.credential;
  const kept = keptModelSettings(parsed);
  const chatGPTPlan =
    provider === CHATGPT_PLAN_PROVIDER_ID ? readChatGPTPlanCredential(credential) : undefined;
  if (
    chatGPTPlan?.pendingRotation !== undefined ||
    (credential.expires - now < MIN_OAUTH_VALIDITY_MS &&
      (!chatGPTPlan || !chatGPTPlanRefreshDeferred(chatGPTPlan, now)))
  ) {
    try {
      credential = await oauth.refresh(credential, opts?.signal ?? new AbortController().signal);
    } catch (error) {
      const checkpoint =
        provider === CHATGPT_PLAN_PROVIDER_ID ? chatGPTPlanRotationCheckpoint(error) : undefined;
      if (checkpoint) {
        await opts?.persist?.(
          serializeModelSecret({
            kind: "oauth",
            credential: checkpoint,
            ...kept,
          }),
        );
        throw error;
      }
      const marker = terminalOAuthRefreshErrorMarker(error);
      if (marker && opts?.retire) {
        let deleted = false;
        try {
          // `credential` is still the stored material the failed refresh was
          // attempted on — retirement fences on it so a concurrently persisted
          // newer credential survives the delete.
          deleted = (await opts.retire("terminal-refresh-failure", marker, credential)) === true;
        } catch (retireError) {
          // A retirement failure must never mask the refresh error the caller sees.
          // Leave the error unmarked so setup can retry after a database outage.
          getLogger().error("model credential retirement failed", retireError);
          throw error;
        }
        // Mark only a credential this call actually deleted. A skipped delete
        // means a newer credential won the race and a retry may succeed.
        if (deleted) markRetiredModelCredentialError(error);
      }
      throw error;
    }
    // A refresh that comes back for a different ChatGPT account must never be
    // persisted or used: compare before persist so the new token is dropped
    // with the credential, then fail with a readable error. Either side
    // without an account id disables the comparison — no false positives.
    const storedAccountId = oauthCredentialAccountId(parsed.credential);
    const refreshedAccountId = oauthCredentialAccountId(credential);
    if (storedAccountId && refreshedAccountId && storedAccountId !== refreshedAccountId) {
      let deleted = false;
      if (opts?.retire) {
        try {
          // `parsed.credential` is still the stored material whose refresh
          // produced the foreign account — retirement fences on it so a
          // concurrently persisted newer credential survives the delete.
          deleted =
            (await opts.retire(
              "account-changed",
              `stored account ${storedAccountId}, refreshed account ${refreshedAccountId}`,
              parsed.credential,
            )) === true;
        } catch (retireError) {
          // A retirement failure must never mask the account-change error.
          // Leave it unmarked so setup can retry after a database outage.
          getLogger().error("model credential retirement failed", retireError);
        }
      }
      // The foreign token is never persisted. Fail the run permanently only
      // when this call deleted the stored credential; a skipped delete means
      // a newer credential survived and a retry may succeed.
      if (deleted) throw new RetiredModelCredentialError(OAUTH_ACCOUNT_CHANGED_ERROR);
      throw new Error(OAUTH_ACCOUNT_CHANGED_ERROR);
    }
    await opts?.persist?.(
      serializeModelSecret({
        kind: "oauth",
        credential,
        ...kept,
      }),
    );
  }
  if (provider === CHATGPT_PLAN_PROVIDER_ID && credential.expires <= now) {
    throw new Error(
      "ChatGPT plan access expired. Reconnect ChatGPT or try again after token renewal is available.",
    );
  }
  const auth = await oauth.toAuth(credential);
  if (!auth.apiKey) {
    throw new Error("Subscription sign-in did not produce a usable token. Sign in again.");
  }
  return {
    secret: {
      kind: "oauth",
      credential,
      ...kept,
    },
    apiKey: auth.apiKey,
  };
}

export async function resolveModelApiKey(
  plaintext: string,
  provider: string,
  opts?: ResolveModelOpts,
): Promise<string> {
  const resolved = await resolveModelAuth(plaintext, provider, opts);
  return resolved.apiKey;
}

const modelCredentialLocks = new Map<string, Promise<void>>();

/**
 * Serialize every load-resolve-persist cycle for one stored credential so
 * concurrent runs — or a detached refresh kick — cannot double-refresh or
 * clobber each other's token write.
 */
export async function withModelCredentialLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = modelCredentialLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = previous.then(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  modelCredentialLocks.set(key, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (modelCredentialLocks.get(key) === current) modelCredentialLocks.delete(key);
  }
}

/**
 * The persist half of `resolveModelAuth(plaintext, provider, { persist })` for a
 * stored credential — encrypts through the secret store and updates the secret
 * row. Shared by the run path and the detached refresh kick so every token
 * write goes through the same code.
 */
export function persistStoredModelSecret(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
): (next: string) => Promise<void> {
  return async (next) => {
    const stored = await secretStore.put(
      next,
      {
        operationId: "cred",
        traceId: "cred-refresh",
        spaceId: scope.spaceId,
        userId: scope.userId,
        signal: new AbortController().signal,
      },
      { recordId: secretId },
    );
    await prisma.secret.update({
      where: { id: secretId },
      data: { ciphertext: stored.ciphertext },
    });
  };
}

/** Share token-refresh and settings writes across API and worker processes. */
function withModelCredentialDatabaseLock<T>(
  prisma: Pick<PrismaClient, "$transaction">,
  secretId: string,
  provider: string,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (provider === CHATGPT_PLAN_PROVIDER_ID)
    return withChatGPTPlanCredentialLock(prisma, secretId, operation);
  return withRefreshLock(
    prisma,
    (tx) =>
      tx.$queryRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtext('coginebot-model-credential'), hashtext(${secretId}))::text AS "lock"
    `),
    operation,
  );
}

/** Change only the current stored copy; a disconnect never recreates a secret. */
export async function updateStoredModelSecret(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  provider: string,
  update: (secret: StoredModelSecret) => StoredModelSecret | null,
): Promise<boolean> {
  return withModelCredentialLock(secretId, () =>
    deferSecretNotifications(() =>
      withModelCredentialDatabaseLock(prisma, secretId, provider, async (tx) => {
        const row = await tx.secret.findFirst({
          where: { id: secretId, userId: scope.userId, spaceId: null },
          select: { ciphertext: true },
        });
        if (!row) return false;
        const next = update(parseModelSecret(await secretStore.load(row.ciphertext, secretId)));
        if (next)
          await persistStoredModelSecret(
            tx,
            secretStore,
            scope,
            secretId,
          )(serializeModelSecret(next));
        return true;
      }),
    ),
  );
}

/** A runtime refresh keeps settings saved after the run started. */
export function persistRefreshedModelCredential(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  provider: string,
): (next: AgentModelOAuthCredential) => Promise<void> {
  return async (next) => {
    await updateStoredModelSecret(prisma, secretStore, scope, secretId, provider, (current) => {
      if (current.kind !== "oauth") return null;
      const stored = current.credential;
      if (stored.expires > next.expires) return null;
      if (
        stored.access === next.access &&
        stored.refresh === next.refresh &&
        stored.expires === next.expires
      )
        return null;
      return {
        kind: "oauth",
        credential: { ...next, type: "oauth" },
        ...keptModelSettings(current),
      };
    });
  };
}

/** Resolve a due refresh from the stored copy while holding its database lock. */
export async function resolveStoredModelAuth(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  plaintext: string,
  provider: string,
  opts: Omit<ResolveModelOpts, "persist"> = {},
): ReturnType<typeof resolveModelAuth> {
  const now = opts.now ?? Date.now();
  opts = { ...opts, now };
  const parsed = parseModelSecret(plaintext);
  const pendingPlanRotation =
    parsed.kind === "oauth" &&
    provider === CHATGPT_PLAN_PROVIDER_ID &&
    readChatGPTPlanCredential(parsed.credential)?.pendingRotation !== undefined;
  if (
    parsed.kind !== "oauth" ||
    (!pendingPlanRotation && parsed.credential.expires - now >= MIN_OAUTH_VALIDITY_MS)
  )
    return resolveModelAuth(plaintext, provider, opts);
  let failure: Parameters<NonNullable<ResolveModelOpts["retire"]>> | undefined;
  try {
    const outcome = await deferSecretNotifications(() =>
      withModelCredentialDatabaseLock(prisma, secretId, provider, async (tx) => {
        const row = await tx.secret.findFirst({
          where: { id: secretId, userId: scope.userId, spaceId: null },
          select: { ciphertext: true },
        });
        if (!row) throw new Error("Connect that model provider again.");
        const stored = await secretStore.load(row.ciphertext, secretId);
        const timeout = AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        let saved = false;
        return resolveModelAuth(stored, provider, {
          ...opts,
          signal,
          persist: async (next) => {
            await persistStoredModelSecret(tx, secretStore, scope, secretId)(next);
            saved = true;
          },
          retire: async (...args) => {
            failure = args;
            return false;
          },
        }).then(
          (resolved) => ({ resolved }),
          (error) => (saved ? { error } : Promise.reject(error)),
        );
      }),
    );
    if ("error" in outcome) throw outcome.error;
    return outcome.resolved;
  } catch (error) {
    let deleted = false;
    if (failure && opts.retire) {
      try {
        deleted = (await opts.retire(...failure)) === true;
      } catch (retireError) {
        getLogger().error("model credential retirement failed", retireError);
      }
    }
    if (deleted && failure) {
      if (failure[0] === "account-changed")
        throw new RetiredModelCredentialError(OAUTH_ACCOUNT_CHANGED_ERROR);
      markRetiredModelCredentialError(error);
    }
    throw error;
  }
}

/** The runtime refreshes the stored copy, using the same lock as settings saves. */
export function refreshStoredModelCredential(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  provider: string,
  opts: Pick<ResolveModelOpts, "oauth" | "retire"> = {},
) {
  return async (
    held: AgentModelOAuthCredential,
    refresh: (
      stored: AgentModelOAuthCredential,
      signal: AbortSignal,
    ) => Promise<AgentModelOAuthCredential | undefined>,
  ): Promise<AgentModelOAuthCredential> => {
    const toAuth = (opts.oauth ?? loadProviderOAuth(provider))?.toAuth;
    const resolved = await withModelCredentialLock(secretId, () =>
      resolveStoredModelAuth(
        prisma,
        secretStore,
        scope,
        secretId,
        serializeModelSecret({ kind: "oauth", credential: { ...held, type: "oauth" } }),
        provider,
        {
          retire: opts.retire,
          ...(toAuth
            ? {
                oauth: {
                  refresh: async (stored: OAuthCredential) => {
                    const next = await refresh(
                      stored,
                      AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS + 5_000),
                    );
                    return next ? { ...next, type: "oauth" as const } : stored;
                  },
                  toAuth: (next: OAuthCredential) => toAuth(next),
                },
              }
            : {}),
        },
      ),
    );
    if (resolved.secret.kind !== "oauth") throw new Error("Connect that model provider again.");
    return resolved.secret.credential;
  };
}

/**
 * Re-run the runtime's locked resolve-and-refresh for a stored credential whose
 * bearer expired, e.g. when a detached catalog read finds no usable token.
 * `resolveModelAuth` refreshes only a near-expiry credential, so a kick queued
 * behind a run's own refresh degrades to a no-op once the stored token is fresh.
 * The catalog itself never writes credentials — this is the run path's writer.
 */
export async function refreshExpiredModelCredential(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  provider: string,
  opts?: Pick<ResolveModelOpts, "oauth" | "signal" | "now">,
): Promise<void> {
  await withModelCredentialLock(secretId, async () => {
    const row = await prisma.secret.findFirst({
      where: { id: secretId, userId: scope.userId, spaceId: null },
      select: { id: true, ciphertext: true },
    });
    if (!row) return;
    let plaintext: string;
    try {
      plaintext = await secretStore.load(row.ciphertext, row.id);
      if (parseModelSecret(plaintext).kind !== "oauth") return;
    } catch {
      return;
    }
    await resolveStoredModelAuth(prisma, secretStore, scope, row.id, plaintext, provider, opts);
  });
}

const credentialRefreshKicks = new Map<string, Promise<void>>();

/**
 * Fire-and-forget `refreshExpiredModelCredential` for callers that must not
 * wait on a token refresh (catalog reads serve the static answer this round).
 * Concurrent kicks for one credential collapse into a single refresh; a settled
 * kick frees the slot so the next expired read can retry.
 */
export function kickModelCredentialRefresh(
  prisma: Pick<PrismaClient, "$transaction" | "secret">,
  secretStore: Pick<SecretStore, "load" | "put">,
  scope: { userId: string; spaceId: string },
  secretId: string,
  provider: string,
  opts?: Pick<ResolveModelOpts, "oauth" | "signal" | "now">,
): void {
  if (credentialRefreshKicks.has(secretId)) return;
  const kick = refreshExpiredModelCredential(prisma, secretStore, scope, secretId, provider, {
    signal: opts?.signal ?? AbortSignal.timeout(REFRESH_KICK_TIMEOUT_MS),
    ...(opts?.oauth ? { oauth: opts.oauth } : {}),
    ...(opts?.now !== undefined ? { now: opts.now } : {}),
  })
    .catch(() => undefined)
    .finally(() => {
      if (credentialRefreshKicks.get(secretId) === kick) {
        credentialRefreshKicks.delete(secretId);
      }
    });
  credentialRefreshKicks.set(secretId, kick);
}

export class PiOAuthLogins {
  private readonly pending = new Map<string, Session>();
  private readonly activeByScope = new Map<string, Session>();
  private readonly replacementTails = new Map<string, Promise<void>>();

  constructor(private readonly loginFn: LoginFn = defaultLogin) {}

  async begin(input: {
    userId: string;
    spaceId: string;
    provider: string;
    modelId?: string;
    thinkingLevel?: string | null;
    label?: string;
    signal?: AbortSignal;
    /** Trusted composition-root override; never supplied by the RPC caller. */
    login?: (interaction: AuthInteraction) => Promise<Credential>;
    /** The API registers its durable session before starting provider I/O. */
    loginId?: string;
    onReady?: (loginId: string) => Promise<void>;
    onFailure?: () => Promise<void>;
  }): Promise<PiOAuthBegin> {
    if (!SUBSCRIPTION_SIGN_IN_PROVIDERS[input.provider]) {
      throw new Error(
        "In-app subscription sign-in is only available for ChatGPT Plus/Pro, Claude Pro/Max, GitHub Copilot, SuperGrok, OpenCode, and OpenCode Go.",
      );
    }
    if (input.signal?.aborted) {
      throw input.signal.reason ?? new Error("Sign-in cancelled.");
    }

    const scope = oauthScopeKey(input.userId, input.spaceId, input.provider);
    const lockKey = oauthProviderKey(input.userId, input.provider);
    const prepared = await this.withReplacementLock(lockKey, input.signal, async () => {
      await this.retireActiveSession(scope, input.signal);
      throwIfAborted(input.signal);

      const abort = new AbortController();
      const abortFromRequest = () => abort.abort(input.signal?.reason);
      const loginId = input.loginId ?? randomUUID();
      const session: Session = {
        id: loginId,
        scope,
        userId: input.userId,
        spaceId: input.spaceId,
        provider: input.provider,
        modelId: input.modelId,
        thinkingLevel: input.thinkingLevel,
        label: input.label,
        abort,
        state: "pending",
      };

      const signInStarted = deferred<PiOAuthStarted>();

      const login = input.login
        ? (_provider: string, _type: "oauth", interaction: AuthInteraction) =>
            input.login!(interaction)
        : this.loginFn;
      const done = login(input.provider, "oauth", {
        signal: abort.signal,
        async prompt(prompt) {
          if (prompt.type === "select") {
            const option = prompt.options.find((entry) => entry.id === "device_code");
            if (!option) {
              throw new Error("Device-code sign-in is not available for this provider.");
            }
            return option.id;
          }
          if (prompt.type === "manual_code") {
            return new Promise<string>((resolve, reject) => {
              const signals = [abort.signal, prompt.signal].filter(
                (signal): signal is AbortSignal => signal !== undefined,
              );
              const removeAbortListeners = () => {
                for (const signal of signals) signal.removeEventListener("abort", onAbort);
              };
              const onAbort = (event: Event) => {
                removeAbortListeners();
                session.submitCode = undefined;
                const signal = event.currentTarget as AbortSignal;
                reject(signal.reason ?? new Error("Sign-in cancelled."));
              };
              session.submitCode = (code) => {
                removeAbortListeners();
                session.submitCode = undefined;
                resolve(code);
              };
              const aborted = signals.find((signal) => signal.aborted);
              if (aborted) {
                removeAbortListeners();
                session.submitCode = undefined;
                reject(aborted.reason ?? new Error("Sign-in cancelled."));
              } else {
                for (const signal of signals)
                  signal.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
          // Copilot asks for a GitHub Enterprise host first. Blank is github.com.
          if (prompt.type === "text") return "";
          throw new Error("Unexpected subscription login prompt.");
        },
        notify(event) {
          if (event.type === "device_code") {
            signInStarted.resolve({
              mode: "device-code",
              userCode: event.userCode,
              verificationUri: httpsAuthorizationUrl(event.verificationUri),
              expiresInSeconds: event.expiresInSeconds ?? 15 * 60,
            });
          }
          if (event.type === "auth_url") {
            signInStarted.resolve({
              mode: "auth-url",
              verificationUri: httpsAuthorizationUrl(event.url),
              expiresInSeconds: 15 * 60,
            });
          }
        },
      })
        .then((credential) => {
          if (!isOAuthCredential(credential)) {
            throw new Error("Subscription sign-in did not return an OAuth credential.");
          }
          session.credential = credential;
          session.state = "ready";
          return credential;
        })
        .catch((error) => {
          session.error = error instanceof Error ? error.message : "Subscription sign-in failed.";
          signInStarted.reject(error instanceof Error ? error : new Error(session.error));
          throw error;
        });
      if (input.onReady || input.onFailure) {
        void done
          .then(
            () => input.onReady?.(loginId),
            () => input.onFailure?.(),
          )
          .catch(() => getLogger().warn("Could not update subscription sign-in state"));
      }

      if (input.signal?.aborted) abortFromRequest();
      else
        input.signal?.addEventListener("abort", abortFromRequest, {
          once: true,
        });
      void done.catch(() => undefined);
      this.pending.set(loginId, session);
      this.activeByScope.set(scope, session);
      return {
        abort,
        abortFromRequest,
        signInStarted: signInStarted.promise,
        loginId,
        session,
      };
    });

    const { abort, abortFromRequest, signInStarted, loginId, session } = prepared;

    try {
      const started = await Promise.race([
        signInStarted,
        sleep(SIGN_IN_START_WAIT_MS).then(() => {
          throw new Error("Subscription sign-in did not start. Try again.");
        }),
      ]);
      input.signal?.removeEventListener("abort", abortFromRequest);
      if (abort.signal.aborted) throw abort.signal.reason ?? new Error("Sign-in cancelled.");
      session.expiresTimer = setTimeout(() => {
        // Leave a finalizing session in place. Removing it would free the scope
        // for a replacement login whose credential the in-flight persist can
        // then overwrite. Remember that expiry already fired so a failed save
        // is dropped instead of coming back as a ready session with no timer.
        if (session.state === "finalizing") {
          session.expired = true;
          return;
        }
        session.abort.abort(new Error("Sign-in expired."));
        this.removeSession(session);
      }, started.expiresInSeconds * 1000);
      session.expiresTimer.unref?.();
      return {
        loginId,
        provider: input.provider,
        ...started,
      };
    } catch (error) {
      input.signal?.removeEventListener("abort", abortFromRequest);
      abort.abort();
      this.removeSession(session);
      throw error;
    }
  }

  submit(loginId: string, actor: { userId: string; spaceId: string }, code: string): { ok: true } {
    const session = this.pending.get(loginId);
    if (!session || session.userId !== actor.userId || session.spaceId !== actor.spaceId) {
      throw new Error("Sign-in session not found. Start sign-in again.");
    }
    if (session.error) throw new Error(session.error);
    const normalizedCode = code.trim();
    if (!normalizedCode) throw new Error("Paste an authorization code or callback URL.");
    const resolve = session.submitCode;
    if (session.codeSubmitted) return { ok: true };
    if (!resolve) {
      throw new Error("This sign-in is not waiting for a pasted code.");
    }
    session.codeSubmitted = true;
    resolve(normalizedCode);
    return { ok: true };
  }

  complete(loginId: string, actor: { userId: string; spaceId: string }): PiOAuthComplete {
    const session = this.pending.get(loginId);
    if (!session || session.userId !== actor.userId || session.spaceId !== actor.spaceId) {
      return {
        status: "error",
        error: "Sign-in session not found. Start sign-in again.",
      };
    }
    if (session.error) {
      this.removeSession(session);
      return { status: "error", error: session.error };
    }
    if (session.state === "finalizing") return { status: "pending" };
    if (session.credential) {
      return {
        status: "connected",
        credential: session.credential,
        provider: session.provider,
        modelId: session.modelId,
        thinkingLevel: session.thinkingLevel,
        label: session.label,
        signal: session.abort.signal,
      };
    }
    return { status: "pending" };
  }

  async finish<T>(
    loginId: string,
    actor: { userId: string; spaceId: string },
    persist: (result: PiOAuthConnected) => Promise<T>,
  ): Promise<PiOAuthFinish<T>> {
    const session = this.pending.get(loginId);
    if (!session || session.userId !== actor.userId || session.spaceId !== actor.spaceId) {
      return {
        status: "error",
        error: "Sign-in session not found. Start sign-in again.",
      };
    }
    if (session.state === "finalizing") return { status: "pending" };
    const result = this.complete(loginId, actor);
    if (result.status !== "connected") return result;

    // The state transition is synchronous, so cancel either wins before this claim or waits for
    // the finalization to settle. Cancel waits on `finishing` instead of aborting the write.
    // The expiry timer also leaves a finalizing session in place, so this persist cannot be
    // dropped for a replacement login that would then lose to the late write. Teardown aborts
    // the session signal only after the write settles.
    const finishing = deferred<void>();
    session.finishing = finishing.promise;
    session.state = "finalizing";
    try {
      const value = await persist({ ...result, signal: session.abort.signal });
      session.state = "consumed";
      this.removeSession(session);
      session.abort.abort();
      return { status: "connected", value };
    } catch (error) {
      if (this.pending.get(loginId) === session) {
        if (session.expired) {
          session.abort.abort(new Error("Sign-in expired."));
          this.removeSession(session);
        } else {
          session.state = "ready";
        }
      }
      throw error;
    } finally {
      if (this.pending.get(loginId) === session) session.finishing = undefined;
      finishing.resolve(undefined);
    }
  }

  async cancel(loginId: string, actor: { userId: string; spaceId: string }): Promise<void> {
    while (true) {
      const session = this.pending.get(loginId);
      if (!session || session.userId !== actor.userId || session.spaceId !== actor.spaceId) {
        return;
      }
      if (session.state === "finalizing") {
        if (session.finishing) await session.finishing;
        else return;
        continue;
      }
      if (session.state === "consumed") return;
      session.abort.abort(new Error("Sign-in cancelled."));
      this.removeSession(session);
      return;
    }
  }

  private async withReplacementLock<T>(
    scope: string,
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.replacementTails.get(scope) ?? Promise.resolve();
    const release = deferred<void>();
    const current = previous.then(() => release.promise);
    this.replacementTails.set(scope, current);

    try {
      await previous;
      throwIfAborted(signal);
      return await operation();
    } finally {
      release.resolve(undefined);
      if (this.replacementTails.get(scope) === current) this.replacementTails.delete(scope);
    }
  }

  private async retireActiveSession(scope: string, signal: AbortSignal | undefined): Promise<void> {
    while (true) {
      throwIfAborted(signal);
      const session = this.activeByScope.get(scope);
      if (!session) return;
      if (session.state === "finalizing") {
        if (!session.finishing) {
          throw new Error("OAuth session is finalizing without a completion promise.");
        }
        await session.finishing;
        throwIfAborted(signal);
        continue;
      }
      if (session.state === "consumed") {
        this.removeSession(session);
        continue;
      }
      session.abort.abort(new Error("Sign-in replaced."));
      this.removeSession(session);
      return;
    }
  }

  /** Retire every sign-in this user started for one provider, in any space —
   *  disconnect removes the account credential, so no space's session may
   *  finish afterward. The shared provider lock orders this against begin. */
  async cancelProvider(input: { userId: string; provider: string }): Promise<void> {
    await this.withReplacementLock(
      oauthProviderKey(input.userId, input.provider),
      undefined,
      async () => {
        const scopes = [
          ...new Set(
            [...this.pending.values()]
              .filter(
                (session) => session.userId === input.userId && session.provider === input.provider,
              )
              .map((session) => session.scope),
          ),
        ];
        for (const scope of scopes) {
          await this.retireActiveSession(scope, undefined);
        }
      },
    );
  }

  private removeSession(session: Session): void {
    if (session.expiresTimer) clearTimeout(session.expiresTimer);
    session.expiresTimer = undefined;
    if (this.pending.get(session.id) === session) this.pending.delete(session.id);
    if (this.activeByScope.get(session.scope) === session) {
      this.activeByScope.delete(session.scope);
    }
  }

  abortAll(): void {
    for (const session of [...this.pending.values()]) {
      this.removeSession(session);
      session.abort.abort();
    }
    this.pending.clear();
    this.activeByScope.clear();
  }
}

function defaultLogin(
  providerId: string,
  type: "oauth",
  interaction: AuthInteraction,
): Promise<Credential> {
  if (providerId === ANTHROPIC_OAUTH_PROVIDER) {
    return createManualAnthropicOAuthLogin()(interaction);
  }
  if (isOpenCodeOAuthProvider(providerId)) {
    return createOpenCodeOAuthAuth(providerId).login({
      ...interaction,
      signal: interaction.signal ?? new AbortController().signal,
    });
  }
  return builtinModels().login(providerId, type, interaction);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oauthScopeKey(userId: string, spaceId: string, provider: string): string {
  return JSON.stringify([userId, spaceId, provider]);
}

// Begins and disconnect cancellation share one lock per user+provider so a
// mid-flight begin cannot install a session after disconnect retires them.
function oauthProviderKey(userId: string, provider: string): string {
  return JSON.stringify([userId, provider]);
}

function httpsAuthorizationUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol !== "https:") throw new Error("Authorization URL must use HTTPS.");
  return url.toString();
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Sign-in cancelled.");
}
