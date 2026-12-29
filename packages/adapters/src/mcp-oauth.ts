import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  InvalidGrantError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthTokensSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { McpStdioOAuthClient } from "@rakazo/contracts";
import {
  isLocalMcpHost,
  MCP_MOBILE_STATE_PREFIX,
  McpStdioFilesSchema,
  McpStdioOAuthClientSchema,
  sameMcpEndpoint,
} from "@rakazo/contracts";
import { readBoundedResponseBytes } from "@rakazo/core";
import type { Pool, Prisma, PrismaClient } from "@rakazo/db";
import {
  assertManagedPluginActive,
  createPool,
  isInteractiveTransaction,
  isPluginSecretReferenced,
  lockPluginInstall,
  readPluginCleanupRefs,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { combineSignals, sanitizeConnectorError } from "./connector-safety.js";
import {
  isAuthHeaderKey,
  isMcpCredentialFieldValue,
  mcpCookieCredentialValues,
  mcpCredentialValueVariants,
} from "./mcp-credential-redaction.js";
import {
  McpOAuthClientRequiredError,
  mcpHealthError,
  needsMcpOAuthClient,
  recordMcpServerHealth,
} from "./mcp-server-health.js";
import {
  beginMcpStdioAuthorization,
  exchangeMcpStdioAuthorization,
  mcpStdioClientInformation,
  stdioClientBasicAuthentication,
} from "./mcp-stdio-oauth.js";
import { secureFetch, validateUrl, withEndpointOriginFallback } from "./mcp-transport.js";
import { actorMayUsePrivateEndpoint } from "./private-endpoint.js";
import { withSeparateRefreshLock } from "./refresh-lock.js";
import type { RemoteTransportDependencies } from "./remote-mcp.js";
import { deferPreparedSecretCleanup, persistPreparedSecret } from "./secret-persistence.js";
import { reconcileSecretWrite } from "./secret-store-factory.js";
import { withAbort } from "./web-ssrf.js";

type OAuthState = {
  tokens?: OAuthTokens;
  obtainedAt?: number;
  clientInformation?: OAuthClientInformationMixed;
  discoveryState?: OAuthDiscoveryState;
  redirectUri?: string;
  codeVerifier?: string;
};

function oauthAuthorization(state: OAuthState | undefined) {
  const bound = structuredClone(state);
  bindKnownIssuer(bound);
  return {
    clientInformation: bound?.clientInformation,
    tokens: bound?.tokens,
    obtainedAt: bound?.obtainedAt,
  };
}

function bindKnownIssuer(oauth: OAuthState | undefined): void {
  const issuer = oauth?.discoveryState?.authorizationServerUrl;
  if (!oauth || !issuer) return;
  if (oauth.clientInformation && typeof oauth.clientInformation.issuer !== "string")
    oauth.clientInformation = { ...oauth.clientInformation, issuer };
  if (oauth.tokens && typeof oauth.tokens.issuer !== "string")
    oauth.tokens = { ...oauth.tokens, issuer };
}

export type OAuthMaterial = {
  secret?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  files?: Record<string, string>;
  oauthClient?: McpStdioOAuthClient;
  oauth?: OAuthState;
};

/** List status must distinguish unavailable/corrupt material from known no-OAuth credentials. */
const StoredStatusMaterialSchema = z.object({
  secret: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  files: McpStdioFilesSchema.optional(),
  oauthClient: McpStdioOAuthClientSchema.optional(),
  oauth: z
    .object({
      tokens: OAuthTokensSchema.optional(),
      obtainedAt: z.number().optional(),
      clientInformation: OAuthClientInformationSchema.optional(),
      discoveryState: z.record(z.string(), z.unknown()).optional(),
      redirectUri: z.string().optional(),
      codeVerifier: z.string().optional(),
    })
    .optional(),
});

/** Values that must never appear in model-visible tool results or errors. */
export function oauthMaterialSecrets(
  material: OAuthMaterial,
  {
    stdio = false,
    credentialComponents,
  }: { stdio?: boolean; credentialComponents?: string[] } = {},
): string[] {
  const values: string[] = [];
  const add = (value: string | undefined) => {
    if (!value) return;
    const variants = mcpCredentialValueVariants(value);
    if (credentialComponents) credentialComponents.push(...variants.splice(2));
    values.push(...variants);
  };
  const addField = (key: string, value: string, authHeader = false) => {
    const cookies = stdio ? mcpCookieCredentialValues(key, value) : [];
    if (authHeader || cookies.length || isMcpCredentialFieldValue(key, value, stdio)) add(value);
    for (const cookie of cookies) {
      const variants = mcpCredentialValueVariants(cookie);
      (credentialComponents ?? values).push(...variants);
    }
  };
  add(material.secret);
  add(material.oauthClient?.clientSecret);
  add(material.oauth?.tokens?.access_token);
  add(material.oauth?.tokens?.refresh_token);
  const client = material.oauth?.clientInformation;
  if (client && "client_secret" in client && typeof client.client_secret === "string") {
    add(client.client_secret);
  }
  for (const [key, value] of Object.entries(material.headers ?? {})) {
    addField(key, value, isAuthHeaderKey(key));
  }
  for (const [key, value] of Object.entries(material.env ?? {})) {
    addField(key, value);
  }
  return [...new Set(values)];
}

/** Diagnostics can reflect any configured header or env value. Fetch trims header whitespace. */
export function oauthDiagnosticSecrets(material: OAuthMaterial, stdio = false): string[] {
  return [
    ...oauthMaterialSecrets(material, { stdio }),
    ...Object.values(material.headers ?? {}).flatMap((value) => [value, value.trim()]),
    ...Object.values(material.env ?? {}),
    ...Object.values(material.files ?? {}),
  ];
}

type ServerRef = {
  id: string;
  endpoint: string | null;
  secretId: string | null;
  installId?: string | null;
  revision?: number;
  transport?: string;
  command?: string | null;
};
type ActorRef = { spaceId: string; userId: string };
type RuntimeActorRef = ActorRef & { signal?: AbortSignal };

export class McpReauthorizationRequiredError extends Error {
  readonly code = "MCP_REAUTHORIZATION_REQUIRED";
  constructor(readonly serverId: string) {
    super("MCP authorization expired. Reconnect this server in MCP settings.");
    this.name = "McpReauthorizationRequiredError";
  }
}

class McpOAuthCredentialsChangedError extends McpReauthorizationRequiredError {}

/** Compare authorization servers as URLs, preserving issuer paths. */
export function matchesMcpOAuthIssuer(issuer: string | undefined, expected: string): boolean {
  if (typeof issuer !== "string") return true;
  let left = issuer;
  let right = expected;
  try {
    left = new URL(left).href;
    right = new URL(right).href;
  } catch {
    // Legacy non-URL identifiers are compared as written.
  }
  return (
    left === right ||
    (left.endsWith("/") && left.slice(0, -1) === right) ||
    (right.endsWith("/") && right.slice(0, -1) === left)
  );
}

type StoredOAuthMaterial = { id: string; ref: string; material: OAuthMaterial };
type OAuthCredentialChange = "credential.created" | "credential.changed" | "credential.deleted";
type OAuthCompletion = { serverId: string; action: OAuthCredentialChange };

type ProviderOptions = {
  redirectUri?: string;
  state?: string;
  onAuthorization?: (url: URL) => void;
  onPersisted?: (record: StoredOAuthMaterial) => void;
  /** Network for renewing an expired access token through its stored refresh token. */
  refreshNetwork?: () => Promise<{ fetch: typeof fetch; close: () => Promise<void> }>;
  stdio?: boolean;
  withCurrentStdioGrant?: (apply: (record: StoredOAuthMaterial) => Promise<void>) => Promise<void>;
};

/** Refresh before expiry to cover clock skew and request time. */
const TOKEN_REFRESH_SKEW_MS = 60_000;

/** One SDK OAuth provider backed by the same encrypted material used at runtime. */
export class StoredMcpOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private readonly runtimeState = randomUUID();
  private persistQueue = Promise.resolve();
  private refreshing?: Promise<void>;
  private storedOAuth: OAuthState | undefined;
  private persistenceConflict?: McpOAuthCredentialsChangedError;
  private grantExchange?: { saved: boolean; action?: OAuthCredentialChange };

  constructor(
    readonly serverId: string,
    private readonly material: OAuthMaterial,
    private readonly persistMaterial: (
      material: OAuthMaterial,
      storedOAuth: OAuthState | undefined,
      recoverSave: boolean,
      finalizeGrant: boolean,
    ) => Promise<OAuthCredentialChange | undefined> | Promise<void>,
    private readonly options: ProviderOptions = {},
  ) {
    this.storedOAuth = structuredClone(material.oauth);
    // Saved discovery is evidence of an existing legacy credential's issuer;
    // new discovery must not silently rebind that credential to another server.
    bindKnownIssuer(this.material.oauth);
    if (options.redirectUri) {
      this.material.oauth = { ...(this.material.oauth ?? {}), redirectUri: options.redirectUri };
    }
  }

  get redirectUrl(): string | undefined {
    return this.options.redirectUri ?? this.material.oauth?.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirectUri = this.redirectUrl;
    if (!redirectUri) throw new McpReauthorizationRequiredError(this.serverId);
    const hostname = new URL(redirectUri).hostname;
    const applicationType = hostname === "localhost" || hostname === "127.0.0.1" ? "native" : "web";
    return {
      redirect_uris: [redirectUri],
      client_name: "CogineBot",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: applicationType,
    } as OAuthClientMetadata;
  }

  state(): string {
    return this.options.state ?? this.runtimeState;
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.persistenceConflict) return undefined;
    return this.material.oauth?.clientInformation;
  }
  async saveClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    this.oauth().clientInformation = value;
    await this.persist();
  }
  /**
   * Some providers return a JSON-RPC error with HTTP 200 after access-token
   * expiry, so the SDK's 401-driven refresh does not run. Renew from the stored
   * expiry before returning a token that has lapsed.
   */
  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.persistenceConflict) throw this.persistenceConflict;
    if (this.options.refreshNetwork && this.accessTokenExpired()) {
      this.refreshing ??= this.refreshCurrentGrant().finally(() => {
        this.refreshing = undefined;
      });
      await this.refreshing;
    }
    return this.material.oauth?.tokens;
  }

  private async refreshCurrentGrant(): Promise<void> {
    if (!this.options.withCurrentStdioGrant) return this.refreshExpiredToken();
    await this.options.withCurrentStdioGrant(async (record) => {
      const changed = !isDeepStrictEqual(
        oauthAuthorization(record.material.oauth),
        oauthAuthorization(this.storedOAuth),
      );
      this.material.oauth = structuredClone(record.material.oauth);
      this.storedOAuth = structuredClone(record.material.oauth);
      this.options.onPersisted?.(record);
      const expiresAt = mcpOAuthAccessTokenExpiry(record.material);
      if (changed && (expiresAt === undefined || expiresAt > Date.now())) return;
      if (this.accessTokenExpired()) await this.refreshExpiredToken();
    });
  }

  private accessTokenExpired(): boolean {
    const expiresAt = mcpOAuthAccessTokenExpiry(this.material);
    return (
      !!this.material.oauth?.tokens?.refresh_token &&
      expiresAt !== undefined &&
      Date.now() >= expiresAt - TOKEN_REFRESH_SKEW_MS
    );
  }

  private async refreshExpiredToken(): Promise<void> {
    const oauth = this.material.oauth;
    const refreshToken = oauth?.tokens?.refresh_token;
    const discovery = oauth?.discoveryState;
    const clientInformation = oauth?.clientInformation;
    if (!refreshToken || !discovery?.authorizationServerUrl || !clientInformation) return;
    const issuer = discovery.authorizationServerUrl;
    if (
      !matchesMcpOAuthIssuer(oauth.tokens?.issuer, issuer) ||
      !matchesMcpOAuthIssuer(clientInformation.issuer, issuer)
    ) {
      await this.invalidateCredentials("tokens");
      throw new McpReauthorizationRequiredError(this.serverId);
    }
    let network: { fetch: typeof fetch; close: () => Promise<void> } | undefined;
    let next: OAuthTokens;
    try {
      network = await this.options.refreshNetwork?.();
      if (!network) return;
      const resource = await this.validateResourceURL(
        discovery.authorizationServerUrl,
        discovery.resourceMetadata?.resource,
      );
      next = await refreshAuthorization(discovery.authorizationServerUrl, {
        metadata: discovery.authorizationServerMetadata,
        clientInformation,
        refreshToken,
        resource,
        addClientAuthentication: this.options.stdio
          ? stdioClientBasicAuthentication(clientInformation, discovery.authorizationServerMetadata)
          : undefined,
        fetchFn: network.fetch,
      });
    } catch (error) {
      if (error instanceof InvalidGrantError) {
        // A revoked refresh token cannot recover through a second SDK attempt.
        // Clear only the grant so the existing authorization path requests reconnect.
        await this.invalidateCredentials("tokens");
      } else if (this.options.stdio) {
        if (
          error instanceof McpOAuthCredentialsChangedError ||
          (error instanceof Error && error.name === "AbortError")
        )
          throw error;
        const expiresAt = mcpOAuthAccessTokenExpiry(this.material);
        if (expiresAt !== undefined && expiresAt <= Date.now())
          throw new TemporarilyUnavailableError("MCP OAuth refresh is unavailable");
      }
      // Transient setup or transport failures must not discard a usable token.
      return;
    } finally {
      await network?.close().catch(() => undefined);
    }
    // The primitive strips response-provided issuer; stamp the server we used.
    // Persistence failures must reach the caller rather than expose an uncommitted grant.
    const scope = next.scope ?? oauth.tokens?.scope;
    await this.storeTokens({ ...next, ...(scope === undefined ? {} : { scope }), issuer }, true);
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    const runtimeRefresh = !this.options.state && Boolean(this.storedOAuth?.tokens?.refresh_token);
    const exchange = this.grantExchange;
    try {
      const action = await this.storeTokens(value, runtimeRefresh, exchange !== undefined);
      if (exchange) {
        exchange.saved = true;
        exchange.action = action || undefined;
      }
    } catch (error) {
      // The SDK treats an ordinary save error as permission to start authorization.
      if (runtimeRefresh && !(error instanceof McpReauthorizationRequiredError))
        throw new TemporarilyUnavailableError("MCP credentials could not be saved; retry");
      throw error;
    }
  }

  /** Finalize only the token save from this exchange. SDK metadata writes keep the revision. */
  async exchangeGrant(exchange: () => Promise<void>): Promise<OAuthCredentialChange | undefined> {
    const result: { saved: boolean; action?: OAuthCredentialChange } = { saved: false };
    this.grantExchange = result;
    try {
      await exchange();
      if (!result.saved) throw new Error("MCP OAuth authorization failed");
      return result.action;
    } finally {
      this.grantExchange = undefined;
    }
  }

  private async storeTokens(value: OAuthTokens, recoverSave: boolean, finalizeGrant = false) {
    const oauth = this.oauth();
    oauth.tokens = value;
    oauth.obtainedAt = Date.now();
    return this.persist(recoverSave, finalizeGrant);
  }
  async redirectToAuthorization(url: URL): Promise<void> {
    let authorizationUrl: URL;
    try {
      authorizationUrl = validateUrl(url, { allowHttpLocalhost: true });
    } catch (error) {
      if (!this.options.onAuthorization) {
        await this.invalidateCredentials("tokens");
      }
      throw error;
    }
    this.authorizationUrl = authorizationUrl;
    if (this.options.onAuthorization) {
      this.options.onAuthorization(authorizationUrl);
      return;
    }
    // Runtime re-auth needs the user; drop the dead tokens so status reads "reconnect".
    await this.invalidateCredentials("tokens");
    throw new McpReauthorizationRequiredError(this.serverId);
  }
  async saveCodeVerifier(value: string): Promise<void> {
    this.oauth().codeVerifier = value;
    await this.persist();
  }
  codeVerifier(): string {
    if (this.persistenceConflict) throw this.persistenceConflict;
    const verifier = this.material.oauth?.codeVerifier;
    if (!verifier) throw new Error("OAuth PKCE verifier is missing");
    return verifier;
  }
  // RFC 8707 resource binding: only accept a self-declared canonical resource
  // that is itself a well-formed HTTPS (or localhost) URL. Providers like Brex
  // advertise an internal alias for their public origin, so cross-host
  // resources are allowed, but malformed or cleartext resources are rejected
  // and the SDK falls back to deriving the resource from the server URL.
  async validateResourceURL(_serverUrl: string | URL, resource?: string): Promise<URL | undefined> {
    if (!resource) return undefined;
    try {
      return validateUrl(resource);
    } catch {
      return undefined;
    }
  }
  async saveDiscoveryState(value: OAuthDiscoveryState): Promise<void> {
    this.oauth().discoveryState = value;
    await this.persist();
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.material.oauth?.discoveryState;
  }
  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "all") {
      const redirectUri = this.redirectUrl;
      this.material.oauth = redirectUri ? { redirectUri } : undefined;
    } else if (this.material.oauth) {
      if (scope === "client") delete this.material.oauth.clientInformation;
      if (scope === "tokens") {
        delete this.material.oauth.tokens;
        delete this.material.oauth.obtainedAt;
      }
      if (scope === "verifier") delete this.material.oauth.codeVerifier;
      if (scope === "discovery") delete this.material.oauth.discoveryState;
    }
    await this.persist();
  }

  private oauth(): OAuthState {
    if (this.persistenceConflict) throw this.persistenceConflict;
    if (!this.material.oauth) this.material.oauth = {};
    return this.material.oauth;
  }

  private async persist(recoverSave = false, finalizeGrant = false) {
    const snapshot = structuredClone(this.material);
    const next = this.persistQueue.then(async () => {
      if (this.persistenceConflict) throw this.persistenceConflict;
      try {
        const change = await this.persistMaterial(
          snapshot,
          structuredClone(this.storedOAuth),
          recoverSave,
          finalizeGrant,
        );
        this.storedOAuth = structuredClone(snapshot.oauth);
        return change;
      } catch (error) {
        if (error instanceof McpOAuthCredentialsChangedError) {
          this.persistenceConflict = error;
          delete this.material.oauth;
        } else if (isDeepStrictEqual(this.material.oauth, snapshot.oauth)) {
          this.material.oauth = structuredClone(this.storedOAuth);
          bindKnownIssuer(this.material.oauth);
        }
        throw error;
      }
    });
    this.persistQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

type Pending = {
  serverId: string;
  spaceId: string;
  userId: string;
  endpoint: string;
  revision: number;
  provider: StoredMcpOAuthProvider;
  createdAt: number;
  expiry?: ReturnType<typeof setTimeout>;
};

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_SESSIONS = 100;
const STDIO_OAUTH_STATE_PREFIX = "stdio-";
function mcpOAuthState(mobile?: boolean): string {
  return (mobile ? MCP_MOBILE_STATE_PREFIX : "") + randomUUID();
}
const STDIO_OAUTH_TIMEOUT_MS = 15_000;

// Older sessions carry no proof of the configuration that started them.
const RemoteAuthorizationSessionSchema = z.object({
  revision: z.number().int().positive(),
});

const StdioAuthorizationSessionSchema = z.object({
  revision: z.number().int().positive(),
  client: McpStdioOAuthClientSchema,
  codeVerifier: z.string().min(1),
  metadata: z.union([OAuthMetadataSchema, OpenIdProviderDiscoveryMetadataSchema]),
  // Keep the original grant only in the encrypted session's CAS snapshot.
  oauth: StoredStatusMaterialSchema.shape.oauth,
});

export function mcpOAuthAccessTokenExpiry(material: OAuthMaterial): number | undefined {
  const { obtainedAt, tokens } = material.oauth ?? {};
  if (typeof obtainedAt !== "number" || typeof tokens?.expires_in !== "number") return undefined;
  return obtainedAt + tokens.expires_in * 1000;
}

function hasBoundStdioGrant(material: OAuthMaterial): boolean {
  const issuer = material.oauthClient?.authorizationServer;
  const oauth = material.oauth;
  return Boolean(
    issuer &&
      oauth?.tokens?.issuer &&
      oauth.clientInformation?.issuer &&
      oauth.clientInformation.client_id === material.oauthClient?.clientId &&
      ("client_secret" in oauth.clientInformation
        ? oauth.clientInformation.client_secret
        : undefined) === material.oauthClient?.clientSecret &&
      oauth.discoveryState?.authorizationServerUrl &&
      matchesMcpOAuthIssuer(oauth.tokens.issuer, issuer) &&
      matchesMcpOAuthIssuer(oauth.clientInformation.issuer, issuer) &&
      matchesMcpOAuthIssuer(oauth.discoveryState.authorizationServerUrl, issuer),
  );
}

/** OAuth traffic runs through the same URL policy as runtime MCP requests
 * (HTTPS enforced, redirects rejected), with the endpoint-origin fallback
 * layered on top for providers like Brex. */
function oauthFetch(
  endpoint: string,
  network: RemoteTransportDependencies,
  material: OAuthMaterial = {},
  allowPrivateEndpoint = false,
  deadline?: AbortSignal,
  authorizeDispatch?: () => Promise<void>,
): {
  fetch: typeof fetch;
  close: () => Promise<void>;
  headers: Record<string, string>;
  publicError: (error: unknown, message: string) => Error;
} {
  const url = new URL(endpoint);
  const localHttp = url.protocol === "http:" && isLocalMcpHost(url.hostname);
  const headers = {
    ...material.headers,
    ...(material.secret
      ? {
          Authorization: material.secret.startsWith("Bearer ")
            ? material.secret
            : `Bearer ${material.secret}`,
        }
      : {}),
  };
  const safeFetch = secureFetch(
    url,
    {
      allowHttpLocalhost: localHttp,
      allowLocalHttpCredentials: localHttp,
      allowPrivateEndpoint,
    },
    { headers },
    network,
    authorizeDispatch,
  );
  const fallbackFetch = withEndpointOriginFallback(url.origin, safeFetch);
  // Errors raised by this network layer (URL policy, redirects, unreachable
  // hosts) carry only our own text. Anything else was built by the SDK from an
  // upstream response and may quote its body, so the caller gets `message`.
  // A structured OAuth error is the protocol's own failure: keep its status,
  // error code, and description instead of hiding them behind `message`.
  const networkErrors = new WeakSet<Error>();
  let rejection: OAuthRejection | undefined;
  const recordingFetch: typeof fetch = async (input, init) => {
    try {
      const response = await fallbackFetch(
        input,
        deadline ? { ...init, signal: combineSignals(deadline, init?.signal ?? undefined) } : init,
      );
      if (!response.ok) {
        const next = await readOAuthRejection(response);
        if (next) rejection = next;
      }
      return response;
    } catch (error) {
      if (error instanceof Error) networkErrors.add(error);
      throw error;
    }
  };
  return {
    headers,
    fetch: recordingFetch,
    close: () => safeFetch.close(),
    publicError: (error, message) => {
      if (error instanceof Error && networkErrors.has(error)) return error;
      const secrets = oauthDiagnosticSecrets(material);
      const sdk = sanitizeConnectorError(error, secrets);
      const surfaced = rejection ? formatOAuthRejection(rejection, sdk, secrets) : undefined;
      getLogger().warn(`${message}: ${surfaced ?? sdk}`);
      if (surfaced && rejection?.code === "registration_not_supported")
        return new McpOAuthClientRequiredError(`${message}: ${surfaced}`);
      return new Error(surfaced ? `${message}: ${surfaced}` : message);
    },
  };
}

type OAuthRejection = { status: number; code: string; description: string };

const OAUTH_ERROR_BODY_MAX_CHARS = 8_000;
// A JavaScript character is at most 3 UTF-8 bytes, so a longer body cannot pass the character cap.
const OAUTH_ERROR_BODY_MAX_BYTES = OAUTH_ERROR_BODY_MAX_CHARS * 3;

/** Read an RFC 6749 error object without consuming the body the SDK still needs. */
async function readOAuthRejection(response: Response): Promise<OAuthRejection | undefined> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > OAUTH_ERROR_BODY_MAX_BYTES) {
    return undefined;
  }
  let text: string;
  try {
    const bytes = await readBoundedResponseBytes(response.clone(), {
      maxBytes: OAUTH_ERROR_BODY_MAX_BYTES,
      tooLargeMessage: "OAuth error response is too large",
      read: (operation) => operation(),
    });
    text = new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
  if (text.length > OAUTH_ERROR_BODY_MAX_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const code = record.error;
  if (typeof code !== "string" || !/^[\w.-]{1,64}$/.test(code)) return undefined;
  const description = typeof record.error_description === "string" ? record.error_description : "";
  return { status: response.status, code, description };
}

/** Surface a rejection only when it is the error the SDK just threw.
 *
 * Earlier challenges (a 401 while discovery continues) must not replace a
 * later, different failure. The SDK message is already redacted and
 * length-limited, so the description is cleaned the same way before comparing.
 * Unstructured bodies stay out of the caller-facing message; the log still
 * receives the SDK text. */
function formatOAuthRejection(
  rejection: OAuthRejection,
  sdk: string,
  secrets: string[],
): string | undefined {
  if (sdk.includes("Raw body:")) return undefined;
  // Redact the whole description first. A later cut can land inside a secret, and
  // the redactor only matches the complete value.
  const cleaned = sanitizeConnectorError(rejection.description, secrets);
  if (cleaned.trim() !== sdk.trim()) return undefined;
  const description = cleaned.replace(/\s+/g, " ").trim().slice(0, 300);
  const detail = description ? `${rejection.code}: ${description}` : rejection.code;
  return sanitizeConnectorError(`HTTP ${rejection.status} ${detail}`, secrets);
}

export class McpOAuthBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly stdioRefreshes = new Map<string, Promise<void>>();
  private refreshLockPool?: Pool;
  private closing = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly network: RemoteTransportDependencies = {},
    private readonly allowPrivateEndpoint = false,
    private readonly stdio?: {
      enabled: boolean;
      allowedCommands: readonly string[];
      databaseUrl?: string;
    },
  ) {}

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.stdioRefreshes.values());
    await this.refreshLockPool?.end().catch(() => undefined);
  }

  /** Parent lock precedes the existing OAuth material lock on every managed write. */
  private async withActiveRemoteServer<T>(
    server: ServerRef & { revision: number },
    actor: ActorRef,
    effect: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      if (server.installId) {
        await lockPluginInstall(tx, server.installId);
        await assertManagedPluginActive(tx, server.installId, actor);
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${server.id}))`;
      const current = await tx.mcpServer.findFirst({
        where: {
          id: server.id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          installId: server.installId,
          enabled: true,
          revision: server.revision,
        },
      });
      if (
        !current?.endpoint ||
        current.transport === "stdio" ||
        !sameMcpEndpoint(current.endpoint, server.endpoint)
      ) {
        throw new Error("MCP OAuth session is invalid or expired");
      }
      return effect(tx);
    });
  }

  /** Durable sessions are removed by the uninstall transaction; discard local timers too. */
  discardPluginPending(serverIds: readonly string[], actor: ActorRef): void {
    const ids = new Set(serverIds);
    for (const [id, pending] of this.pending) {
      if (
        ids.has(pending.serverId) &&
        pending.spaceId === actor.spaceId &&
        pending.userId === actor.userId
      ) {
        this.discardPending(id, pending);
      }
    }
  }

  async reservePluginCredential(
    installId: string,
    actor: ActorRef,
  ): Promise<{ id: string; recoveryRef?: string } | undefined> {
    return this.prisma.$transaction(async (tx) => {
      await lockPluginInstall(tx, installId);
      const install = await assertManagedPluginActive(tx, installId, actor);
      if (install.kind !== "plugin" || install.clientNonce === null) return undefined;
      const id = randomUUID();
      const recoveryRef = this.secrets.prepareWrite?.(id);
      const entries = readPluginCleanupRefs([
        ...readPluginCleanupRefs(install.cleanupRefs),
        { id, pending: true, ...(recoveryRef ? { recoveryRef } : {}) },
      ]);
      await tx.capabilityInstall.update({
        where: { id: installId },
        data: { cleanupRefs: entries as Prisma.InputJsonArray },
      });
      return { id, ...(recoveryRef ? { recoveryRef } : {}) };
    });
  }

  async resolvePluginCredential(
    installId: string,
    actor: ActorRef,
    record: { id: string; ciphertext: string },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockPluginInstall(tx, installId);
      const install = await tx.capabilityInstall.findFirst({ where: { id: installId, ...actor } });
      if (!install) throw new Error("Plugin credential recovery state is unavailable");
      const current = readPluginCleanupRefs(install.cleanupRefs);
      const reservation = current.find((entry) => entry.id === record.id);
      if (!reservation) {
        // Reconciliation may already have consumed a late, one-shot write.
        // Never recreate a terminal tombstone's cleanup list or adopt its result.
        if (install.status !== "installed") return;
        throw new Error("Plugin credential reservation is unavailable");
      }
      if (!reservation.pending) {
        if (reservation.ref !== record.ciphertext)
          throw new Error("Plugin credential recovery identity changed");
        return;
      }
      const entries = current.filter((entry) => entry.id !== record.id);
      entries.push({ id: record.id, ref: record.ciphertext });
      await tx.capabilityInstall.update({
        where: { id: install.id },
        data: { cleanupRefs: readPluginCleanupRefs(entries) as Prisma.InputJsonArray },
      });
    });
  }

  /** A failed strict cleanup leaves its exact record on the parent for uninstall recovery. */
  async releasePluginCredential(installId: string, actor: ActorRef, id: string): Promise<void> {
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await lockPluginInstall(tx, installId);
          const install = await tx.capabilityInstall.findFirst({
            where: { id: installId, ...actor },
          });
          if (!install) return;
          const entries = readPluginCleanupRefs(install.cleanupRefs);
          let entry = entries.find((item) => item.id === id);
          if (!entry) return;
          if (entry.pending) {
            const result = await reconcileSecretWrite(this.secrets, entry.recoveryRef, {
              recordId: id,
              signal: AbortSignal.timeout(10_000),
            });
            if (result.state === "unknown") return;
            if (result.state === "found") entry = { id, ref: result.ref };
            else {
              await tx.capabilityInstall.update({
                where: { id: install.id },
                data: {
                  cleanupRefs: entries.filter((item) => item.id !== id) as Prisma.InputJsonArray,
                },
              });
              return;
            }
          }
          if (!(await isPluginSecretReferenced(tx, entry.id, entry.ref))) {
            await this.secrets.delete(entry.ref, {
              recordId: entry.id,
              signal: AbortSignal.timeout(10_000),
            });
            await tx.secret.deleteMany({
              where: { id: entry.id, ...actor, ciphertext: entry.ref },
            });
          }
          await tx.capabilityInstall.update({
            where: { id: install.id },
            data: {
              cleanupRefs: entries.filter((item) => item.id !== id) as Prisma.InputJsonArray,
            },
          });
        },
        { timeout: 20_000 },
      );
    } catch {
      getLogger().warn("Plugin credential cleanup remains pending");
    }
  }

  async statusFor(
    server: ServerRef,
    context: ActorRef,
  ): Promise<"none" | "connected" | "reconnect"> {
    const { material } = await this.loadMaterial(server, context);
    return this.summarizeMaterial(material).oauthStatus;
  }

  /** Shared validation for list status and already-committed connection replies; no I/O. */
  statusForMaterial(value: unknown): "none" | "connected" | "reconnect" {
    return this.summarizeMaterial(StoredStatusMaterialSchema.parse(value) as OAuthMaterial)
      .oauthStatus;
  }

  async statusForCiphertext(
    ciphertext: string | undefined,
    recordId: string | undefined,
  ): Promise<"none" | "connected" | "reconnect"> {
    return (await this.summaryForCiphertext(ciphertext, recordId)).oauthStatus;
  }

  async summaryForCiphertext(ciphertext: string | undefined, recordId: string | undefined) {
    if (ciphertext === undefined && recordId === undefined) return this.summarizeMaterial({});
    if (!ciphertext || !recordId) throw new Error("MCP credential reference is incomplete");
    const material = StoredStatusMaterialSchema.parse(
      JSON.parse(await this.secrets.load(ciphertext, recordId)),
    );
    return this.summarizeMaterial(material as OAuthMaterial);
  }

  private summarizeMaterial(material: OAuthMaterial): {
    oauthStatus: "none" | "connected" | "reconnect";
    stdioOAuthConfigured: boolean;
  } {
    const tokens = material.oauth?.tokens;
    const stdioOAuthConfigured = material.oauthClient !== undefined;
    let oauthStatus: "none" | "connected" | "reconnect" = material.oauth ? "reconnect" : "none";
    if (tokens) {
      const expired = (mcpOAuthAccessTokenExpiry(material) ?? Infinity) <= Date.now();
      if (
        !stdioOAuthConfigured ||
        (hasBoundStdioGrant(material) && (!expired || tokens.refresh_token))
      ) {
        oauthStatus = "connected";
      }
    }
    return { oauthStatus, stdioOAuthConfigured };
  }

  async providerFor(
    server: ServerRef,
    context: RuntimeActorRef,
    loaded?: { material: OAuthMaterial; secretId?: string },
    onPersisted?: ProviderOptions["onPersisted"],
  ): Promise<OAuthClientProvider | undefined> {
    const material = loaded ?? (await this.loadMaterial(server, context));
    if (!material.material.oauth) return undefined;
    if (
      server.transport === "stdio" &&
      (server.revision === undefined || !hasBoundStdioGrant(material.material))
    )
      return undefined;
    return this.createProvider(server, context, material, { onPersisted });
  }

  async begin(input: {
    mobile?: boolean;
    serverId: string;
    spaceId: string;
    userId: string;
    redirectUri: string;
  }): Promise<
    | { status: "authorization_required"; sessionId: string; authorizationUrl: string }
    | { status: "already_connected" | "authorization_not_requested" }
  > {
    const server = await this.prisma.mcpServer.findFirst({
      where: {
        id: input.serverId,
        spaceId: input.spaceId,
        userId: input.userId,
        enabled: true,
      },
    });
    if (!server || (!server.endpoint && server.transport !== "stdio"))
      throw new Error("MCP server endpoint is required for OAuth");
    await this.sweepExpiredPending();
    let actorPending = 0;
    for (const pending of this.pending.values()) {
      if (pending.spaceId === input.spaceId && pending.userId === input.userId) {
        actorPending += 1;
      }
    }
    if (actorPending >= MAX_PENDING_SESSIONS) {
      throw new Error("Too many pending MCP authorization attempts; wait and try again");
    }
    const activeCount = await this.prisma.mcpOAuthSession.count({
      where: { spaceId: input.spaceId, userId: input.userId },
    });
    if (activeCount >= MAX_PENDING_SESSIONS) {
      throw new Error("Too many pending MCP authorization attempts; wait and try again");
    }
    if (server.transport === "stdio") return this.beginStdio(server, input);
    if (!server.endpoint) throw new Error("MCP server endpoint is required for OAuth");
    const sessionId = mcpOAuthState(input.mobile);
    const context = { spaceId: input.spaceId, userId: input.userId };
    const loaded = await this.loadMaterial(server, context);
    let authorizationUrl: URL | undefined;
    const provider = this.createProvider(server, context, loaded, {
      redirectUri: input.redirectUri,
      state: sessionId,
      onAuthorization: (url) => {
        authorizationUrl = url;
      },
    });
    // Never destroy working tokens here: if this attempt fails (network error,
    // cancelled popup), the server keeps its valid connection. The SDK itself
    // invalidates dead tokens when a refresh is rejected with invalid_grant.
    const endpoint = new URL(server.endpoint);
    const networkFetch = oauthFetch(
      server.endpoint,
      this.network,
      loaded.material,
      await actorMayUsePrivateEndpoint(this.prisma, input.userId, this.allowPrivateEndpoint),
    );
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: networkFetch.headers },
      authProvider: provider,
      fetch: networkFetch.fetch,
    });
    const client = new Client({ name: "rakazo-oauth", version: "0.1.0" });
    const signal = AbortSignal.timeout(15_000);
    const checkedAt = new Date();
    try {
      await client.connect(transport, { signal, timeout: 15_000 });
    } catch (error) {
      if (!authorizationUrl) {
        const failure = needsMcpOAuthClient(error)
          ? new McpOAuthClientRequiredError()
          : networkFetch.publicError(error, "Could not start MCP OAuth");
        if (needsMcpOAuthClient(failure))
          await withAbort(
            recordMcpServerHealth(this.prisma, server, mcpHealthError(failure), checkedAt, true),
            signal,
          ).catch(() => undefined);
        throw failure;
      }
    } finally {
      await client.close().catch(() => undefined);
      await networkFetch.close().catch(() => undefined);
    }
    if (!authorizationUrl) {
      const tokens = await provider.tokens();
      return this.withActiveRemoteServer(server, context, async () => ({
        status: tokens ? "already_connected" : "authorization_not_requested",
      }));
    }
    const sessionMaterial = await this.secrets.put(
      JSON.stringify({ ...loaded.material, revision: server.revision }),
      {
        operationId: "mcp.oauth.session",
        traceId: "mcp.oauth.session",
        spaceId: input.spaceId,
        userId: input.userId,
        botId: "mcp",
        signal: new AbortController().signal,
      },
      { recordId: sessionId, ephemeral: true },
    );
    await this.withActiveRemoteServer(server, context, (tx) =>
      tx.mcpOAuthSession.create({
        data: {
          id: sessionId,
          serverId: server.id,
          spaceId: input.spaceId,
          userId: input.userId,
          endpoint: endpoint.toString(),
          redirectUri: input.redirectUri,
          oauthCiphertext: sessionMaterial.ciphertext,
        },
      }),
    );
    const expiry = setTimeout(() => {
      this.pending.delete(sessionId);
      void this.prisma.mcpOAuthSession
        .deleteMany({ where: { id: sessionId } })
        .catch(() => undefined);
    }, PENDING_TTL_MS);
    expiry.unref?.();
    this.pending.set(sessionId, {
      serverId: server.id,
      spaceId: input.spaceId,
      userId: input.userId,
      endpoint: server.endpoint,
      revision: server.revision,
      provider,
      createdAt: Date.now(),
      expiry,
    });
    return {
      status: "authorization_required",
      sessionId,
      authorizationUrl: authorizationUrl.toString(),
    };
  }

  private async beginStdio(
    server: ServerRef & { revision: number },
    input: ActorRef & { redirectUri: string; mobile?: boolean },
  ): Promise<
    | { status: "authorization_required"; sessionId: string; authorizationUrl: string }
    | { status: "already_connected" }
  > {
    await this.assertStdioOwner(input.userId);
    this.assertStdioCommand(server.command);
    const { material } = await this.loadMaterial(server, input);
    const parsed = McpStdioOAuthClientSchema.safeParse(material.oauthClient);
    if (!parsed.success) throw new McpOAuthClientRequiredError();
    const client = parsed.data;
    const expiresAt = mcpOAuthAccessTokenExpiry(material);
    if (hasBoundStdioGrant(material) && (expiresAt === undefined || Date.now() < expiresAt)) {
      return { status: "already_connected" };
    }
    const sessionId = `${STDIO_OAUTH_STATE_PREFIX}${mcpOAuthState(input.mobile)}`;
    const deadline = AbortSignal.timeout(STDIO_OAUTH_TIMEOUT_MS);
    const network = oauthFetch(
      client.authorizationServer,
      this.network,
      { oauthClient: client },
      false,
      deadline,
    );
    let started: Awaited<ReturnType<typeof beginMcpStdioAuthorization>>;
    try {
      started = await withAbort(
        beginMcpStdioAuthorization({
          client,
          redirectUri: input.redirectUri,
          state: sessionId,
          fetch: network.fetch,
          resolveHostname: this.network.resolveHostname,
        }),
        deadline,
      );
    } catch (error) {
      throw network.publicError(error, "Could not start MCP OAuth");
    } finally {
      await network.close().catch(() => undefined);
    }
    const sessionMaterial = await this.secrets.put(
      JSON.stringify({
        revision: server.revision,
        client,
        codeVerifier: started.codeVerifier,
        metadata: started.metadata,
        oauth: material.oauth,
      }),
      {
        operationId: "mcp.oauth.session",
        traceId: "mcp.oauth.session",
        spaceId: input.spaceId,
        userId: input.userId,
        botId: "mcp",
        signal: new AbortController().signal,
      },
      { recordId: sessionId, ephemeral: true },
    );
    await this.withStdioAuthorization(server.id, server.revision, input, (tx) =>
      tx.mcpOAuthSession.create({
        data: {
          id: sessionId,
          serverId: server.id,
          spaceId: input.spaceId,
          userId: input.userId,
          endpoint: client.authorizationServer,
          redirectUri: input.redirectUri,
          oauthCiphertext: sessionMaterial.ciphertext,
        },
      }),
    );
    return {
      status: "authorization_required",
      sessionId,
      authorizationUrl: started.authorizationUrl,
    };
  }

  /** Abandon exactly one attempt without disconnecting an existing grant. */
  async cancel({ sessionId, userId, spaceId }: ActorRef & { sessionId: string }): Promise<void> {
    await this.prisma.mcpOAuthSession.deleteMany({ where: { id: sessionId, userId, spaceId } });
    const pending = this.pending.get(sessionId);
    if (pending?.userId === userId && pending.spaceId === spaceId)
      this.discardPending(sessionId, pending);
  }

  async complete(input: {
    sessionId: string;
    code: string;
    state: string;
    spaceId: string;
    userId: string;
  }): Promise<OAuthCompletion | undefined> {
    await this.sweepExpiredPending();
    if (input.state !== input.sessionId) {
      throw new Error("MCP OAuth session is invalid or expired");
    }
    if (input.sessionId.startsWith(STDIO_OAUTH_STATE_PREFIX)) return this.completeStdio(input);
    let pending = this.pending.get(input.sessionId);
    if (pending && (pending.spaceId !== input.spaceId || pending.userId !== input.userId)) {
      pending = undefined;
    }
    if (!pending) {
      const session = await this.prisma.mcpOAuthSession.findFirst({
        where: {
          id: input.sessionId,
          spaceId: input.spaceId,
          userId: input.userId,
          createdAt: { gte: new Date(Date.now() - PENDING_TTL_MS) },
        },
      });
      if (!session) throw new Error("MCP OAuth session is invalid or expired");
      const server = await this.prisma.mcpServer.findFirst({
        where: {
          id: session.serverId,
          spaceId: input.spaceId,
          userId: input.userId,
          enabled: true,
        },
      });
      if (
        !server?.endpoint ||
        server.transport === "stdio" ||
        !sameMcpEndpoint(server.endpoint, session.endpoint)
      ) {
        throw new Error("MCP OAuth session is invalid or expired");
      }
      const context = { spaceId: input.spaceId, userId: input.userId };
      const material = await this.read(session.oauthCiphertext, session.id);
      const saved = RemoteAuthorizationSessionSchema.safeParse(material);
      if (!saved.success) throw new Error("MCP OAuth session is invalid or expired");
      const { revision } = saved.data;
      const loaded = {
        material,
        ...(server.secretId ? { secretId: server.secretId } : {}),
      };
      pending = {
        serverId: server.id,
        spaceId: input.spaceId,
        userId: input.userId,
        endpoint: session.endpoint,
        revision,
        provider: this.createProvider({ ...server, revision }, context, loaded, {
          redirectUri: session.redirectUri,
          state: session.id,
        }),
        createdAt: session.createdAt.getTime(),
        expiry: undefined,
      };
    }
    const activeServer = await this.prisma.mcpServer.findFirst({
      where: { id: pending.serverId, spaceId: input.spaceId, userId: input.userId, enabled: true },
    });
    if (!activeServer) throw new Error("MCP OAuth session is invalid or expired");
    const expectedServer = {
      ...activeServer,
      endpoint: pending.endpoint,
      revision: pending.revision,
    };
    // Consume the session up front so a failed token exchange cannot be
    // retried with a replayed code; the user starts a fresh flow instead.
    this.pending.delete(input.sessionId);
    if (pending.expiry) clearTimeout(pending.expiry);
    const consumed = await this.withActiveRemoteServer(expectedServer, input, (tx) =>
      tx.mcpOAuthSession.deleteMany({
        where: {
          id: input.sessionId,
          spaceId: input.spaceId,
          userId: input.userId,
        },
      }),
    );
    if (consumed.count !== 1) throw new Error("MCP OAuth session is invalid or expired");
    const endpoint = new URL(pending.endpoint);
    const networkFetch = oauthFetch(
      pending.endpoint,
      this.network,
      {},
      await actorMayUsePrivateEndpoint(this.prisma, pending.userId, this.allowPrivateEndpoint),
    );
    const transport = new StreamableHTTPClientTransport(endpoint, {
      authProvider: pending.provider,
      fetch: networkFetch.fetch,
    });
    let action: OAuthCredentialChange | undefined;
    try {
      action = await pending.provider.exchangeGrant(() => transport.finishAuth(input.code));
    } catch (error) {
      throw networkFetch.publicError(error, "Could not complete MCP OAuth");
    } finally {
      await transport.close().catch(() => undefined);
      await networkFetch.close().catch(() => undefined);
    }
    if (action) return { serverId: pending.serverId, action };
  }

  private async completeStdio(
    input: ActorRef & { sessionId: string; code: string },
  ): Promise<OAuthCompletion | undefined> {
    await this.assertStdioOwner(input.userId);
    const session = await this.prisma.mcpOAuthSession.findFirst({
      where: {
        id: input.sessionId,
        spaceId: input.spaceId,
        userId: input.userId,
        createdAt: { gte: new Date(Date.now() - PENDING_TTL_MS) },
      },
    });
    if (!session) throw new Error("MCP OAuth session is invalid or expired");
    const saved = StdioAuthorizationSessionSchema.safeParse(
      await this.read(session.oauthCiphertext, session.id),
    );
    if (!saved.success || saved.data.client.authorizationServer !== session.endpoint)
      throw new Error("MCP OAuth session is invalid or expired");
    const pending = saved.data;
    const consumed = await this.withStdioAuthorization(
      session.serverId,
      pending.revision,
      input,
      (tx) =>
        tx.mcpOAuthSession.deleteMany({
          where: { id: session.id, userId: input.userId, spaceId: input.spaceId },
        }),
    );
    if (consumed.count !== 1) throw new Error("MCP OAuth session is invalid or expired");
    const deadline = AbortSignal.timeout(STDIO_OAUTH_TIMEOUT_MS);
    const network = oauthFetch(
      session.endpoint,
      this.network,
      { oauthClient: pending.client },
      false,
      deadline,
    );
    let tokens: OAuthTokens;
    try {
      tokens = await withAbort(
        exchangeMcpStdioAuthorization({
          ...pending,
          code: input.code,
          redirectUri: session.redirectUri,
          fetch: network.fetch,
        }),
        deadline,
      );
    } catch {
      // The exchange error may echo the raw or form-encoded code, verifier or client secret.
      getLogger().warn("MCP OAuth token exchange failed");
      throw new Error("Could not complete MCP OAuth");
    } finally {
      await network.close().catch(() => undefined);
    }
    const action = await this.replaceMaterial(
      session.serverId,
      {
        oauth: {
          tokens,
          obtainedAt: Date.now(),
          redirectUri: session.redirectUri,
          clientInformation: mcpStdioClientInformation(pending.client),
          discoveryState: {
            authorizationServerUrl: session.endpoint,
            authorizationServerMetadata: pending.metadata,
          },
        },
      },
      input,
      true,
      null,
      undefined,
      {
        oauth: pending.oauth as OAuthState | undefined,
        revision: pending.revision,
        stdioClient: pending.client,
      },
    );
    if (action) return { serverId: session.serverId, action };
  }

  private async assertStdioOwner(userId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const reason = "check deployment ownership for MCP stdio authorization";
    const read = () =>
      (tx ?? this.prisma).deploymentSettings.findUnique({
        where: { id: "default" },
        select: { ownerUserId: true },
      });
    const deployment =
      tx && isInteractiveTransaction(tx)
        ? await runAsSystemInTransaction(tx, reason, async () => {
            const [owner] = await tx.$queryRaw<Array<{ ownerUserId: string | null }>>`
              SELECT "ownerUserId" FROM deployment_settings WHERE id = 'default' FOR SHARE`;
            return owner;
          })
        : await runAsSystem(reason, read);
    if (deployment?.ownerUserId !== userId)
      throw new Error("MCP stdio authorization requires the deployment owner");
  }

  private assertStdioCommand(command?: string | null): void {
    if (!this.stdio?.enabled) throw new Error("MCP stdio is disabled");
    if (!command || !this.stdio.allowedCommands.includes(command.trim())) {
      throw new Error("MCP stdio command is not allowed");
    }
  }

  private async withStdioAuthorization<T>(
    serverId: string,
    revision: number,
    actor: ActorRef,
    effect: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertStdioOwner(actor.userId, tx);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${serverId}))`;
      const server = await tx.mcpServer.findFirst({
        where: {
          id: serverId,
          spaceId: actor.spaceId,
          userId: actor.userId,
          revision,
          enabled: true,
          transport: "stdio",
        },
        select: { command: true },
      });
      if (!server) throw new Error("MCP OAuth session is invalid or expired");
      this.assertStdioCommand(server.command);
      return effect(tx);
    });
  }

  private async sweepExpiredPending(): Promise<void> {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [sessionId, pending] of this.pending) {
      if (pending.createdAt < cutoff) {
        this.discardPending(sessionId, pending);
      }
    }
    await this.prisma.mcpOAuthSession.deleteMany({
      where: { createdAt: { lt: new Date(cutoff) } },
    });
  }

  private discardPending(sessionId: string, pending: Pending): void {
    if (pending.expiry) clearTimeout(pending.expiry);
    this.pending.delete(sessionId);
  }

  async disconnect(input: { serverId: string; spaceId: string; userId: string }): Promise<boolean> {
    const server = await this.prisma.mcpServer.findFirst({
      where: { id: input.serverId, spaceId: input.spaceId, userId: input.userId },
    });
    if (!server?.secretId) return false;
    const row = await this.prisma.secret.findFirst({
      where: { id: server.secretId, spaceId: input.spaceId, userId: input.userId },
    });
    if (!row) return false;
    const material = await this.read(row.ciphertext, row.id);
    delete material.oauth;
    return (await this.replaceMaterial(server.id, material, input, true)) === "credential.deleted";
  }

  private async loadMaterial(
    server: ServerRef,
    context: ActorRef,
  ): Promise<{ material: OAuthMaterial; secretId?: string }> {
    if (!server.secretId) return { material: {} };
    const row = await this.prisma.secret.findFirst({
      where: { id: server.secretId, spaceId: context.spaceId, userId: context.userId },
    });
    return row
      ? { material: await this.read(row.ciphertext, row.id), secretId: row.id }
      : { material: {} };
  }

  private async withCurrentStdioGrant(
    server: ServerRef,
    actor: RuntimeActorRef,
    client: McpStdioOAuthClient,
    apply: (record: StoredOAuthMaterial) => Promise<void>,
  ): Promise<void> {
    if (this.closing) throw new McpOAuthCredentialsChangedError(server.id);
    const { userId, spaceId, signal } = actor;
    signal?.throwIfAborted();
    // The lock has its own connection. The main pool remains available for the
    // scoped read, conditional write, and commit acknowledgement recovery.
    const databaseUrl = this.stdio?.databaseUrl;
    if (!databaseUrl) throw new TemporarilyUnavailableError("MCP OAuth refresh is unavailable");
    this.refreshLockPool ??= createPool(databaseUrl, { applicationName: "mcp-stdio-refresh" });
    const lockPool = this.refreshLockPool;
    // Local callers for the same server queue before checking out a connection.
    // Different servers can use the other slots in the bounded refresh pool.
    const ready = this.stdioRefreshes.get(server.id)?.catch(() => undefined) ?? Promise.resolve();
    const refresh = ready.then(() => {
      if (this.closing) throw new McpOAuthCredentialsChangedError(server.id);
      signal?.throwIfAborted();
      return withSeparateRefreshLock(
        lockPool,
        ["mcp-stdio-oauth-refresh", server.id],
        async (lock) => {
          signal?.throwIfAborted();
          const where = {
            id: server.id,
            userId,
            spaceId,
            revision: server.revision,
            enabled: true,
            transport: "stdio",
          };
          const current = await this.prisma.mcpServer.findFirst({
            where,
            select: { secretId: true },
          });
          if (!current?.secretId) throw new McpOAuthCredentialsChangedError(server.id);
          const record = await this.prisma.secret.findFirst({
            where: { id: current.secretId, userId, spaceId },
          });
          if (!record) throw new McpOAuthCredentialsChangedError(server.id);
          const material = await this.read(record.ciphertext, record.id);
          if (!isDeepStrictEqual(material.oauthClient, client) || !hasBoundStdioGrant(material))
            throw new McpOAuthCredentialsChangedError(server.id);
          const latest = await this.prisma.mcpServer.findFirst({
            where: { ...where, secretId: record.id },
            select: { id: true },
          });
          if (!latest) throw new McpOAuthCredentialsChangedError(server.id);
          await lock.query("SELECT 1");
          signal?.throwIfAborted();
          await apply({ id: record.id, ref: record.ciphertext, material });
          signal?.throwIfAborted();
        },
      );
    });
    this.stdioRefreshes.set(server.id, refresh);
    try {
      await refresh;
    } finally {
      if (this.stdioRefreshes.get(server.id) === refresh) this.stdioRefreshes.delete(server.id);
    }
  }

  private createProvider(
    server: ServerRef,
    context: RuntimeActorRef,
    loaded: { material: OAuthMaterial; secretId?: string },
    options: ProviderOptions = {},
  ): StoredMcpOAuthProvider {
    const endpoint = server.endpoint;
    const stdio = server.transport === "stdio";
    const stdioClient = stdio ? loaded.material.oauthClient : undefined;
    const oauthTarget = stdio ? stdioClient?.authorizationServer : endpoint;
    const revision = server.revision;
    return new StoredMcpOAuthProvider(
      server.id,
      loaded.material,
      async (material, oauth, recoverSave, finalizeGrant) => {
        const save = () =>
          this.replaceMaterial(
            server.id,
            material,
            context,
            finalizeGrant,
            endpoint,
            options.onPersisted,
            {
              oauth,
              revision,
              stdioRefreshClient: stdioClient,
            },
          );
        if (!recoverSave) return save();
        // Keep retirement notifications behind adoption even when the first commit
        // loses its reply. The existing conditional save confirms this exact grant.
        return deferPreparedSecretCleanup(this.prisma, async () => {
          try {
            return await save();
          } catch (error) {
            if (error instanceof McpOAuthCredentialsChangedError) throw error;
            return save();
          }
        });
      },
      {
        stdio,
        ...(stdioClient
          ? {
              withCurrentStdioGrant: (apply) =>
                this.withCurrentStdioGrant(server, context, stdioClient, apply),
            }
          : {}),
        ...(oauthTarget
          ? {
              refreshNetwork: async () =>
                oauthFetch(
                  oauthTarget,
                  this.network,
                  {},
                  !stdio &&
                    (await actorMayUsePrivateEndpoint(
                      this.prisma,
                      context.userId,
                      this.allowPrivateEndpoint,
                    )),
                  stdio ? AbortSignal.timeout(STDIO_OAUTH_TIMEOUT_MS) : undefined,
                  stdio && context.signal
                    ? async () => context.signal?.throwIfAborted()
                    : undefined,
                ),
            }
          : {}),
        ...options,
      },
    );
  }

  private async replaceMaterial(
    serverId: string,
    material: OAuthMaterial,
    context: ActorRef,
    incrementRevision: boolean,
    expectedEndpoint?: string | null,
    onPersisted?: ProviderOptions["onPersisted"],
    expected?: {
      oauth: OAuthState | undefined;
      revision?: number;
      stdioClient?: McpStdioOAuthClient;
      stdioRefreshClient?: McpStdioOAuthClient;
    },
  ): Promise<OAuthCredentialChange | undefined> {
    // Take a DB-only snapshot, then do provider I/O with no transaction open.
    // Recheck both the pointer and ciphertext under the existing advisory lock.
    for (let attempt = 0; attempt < 5; attempt++) {
      const snapshot = await this.prisma.$transaction(async (tx) => {
        if (expected?.stdioClient) await this.assertStdioOwner(context.userId, tx);
        const server = await tx.mcpServer.findFirst({
          where: {
            id: serverId,
            spaceId: context.spaceId,
            userId: context.userId,
          },
          select: {
            endpoint: true,
            secretId: true,
            installId: true,
            revision: true,
            enabled: true,
            transport: true,
          },
        });
        if (!server) throw new Error("MCP server is unavailable");
        if (server.installId) {
          await lockPluginInstall(tx, server.installId);
          await assertManagedPluginActive(tx, server.installId, context);
        }
        if (expectedEndpoint !== undefined && server.endpoint !== expectedEndpoint)
          throw new Error(
            "MCP server endpoint changed during authorization; reconnect this server",
          );
        if (expected?.stdioRefreshClient) {
          // The issuer may have rotated the grant after dispatch. Keep it
          // through deactivation and permission edits while its identity holds.
          if (server.transport !== "stdio") throw new McpOAuthCredentialsChangedError(serverId);
        } else if (
          expected &&
          (server.enabled === false ||
            (expected.revision !== undefined && server.revision !== expected.revision))
        ) {
          throw new McpOAuthCredentialsChangedError(serverId);
        }
        const secret = server.secretId
          ? await tx.secret.findFirst({
              where: { id: server.secretId, spaceId: context.spaceId, userId: context.userId },
            })
          : null;
        return { server, secret };
      });
      const nextMaterial = snapshot.secret
        ? await this.read(snapshot.secret.ciphertext, snapshot.secret.id)
        : {};
      const expectedClient = expected?.stdioClient ?? expected?.stdioRefreshClient;
      if (expectedClient && !isDeepStrictEqual(expectedClient, nextMaterial.oauthClient)) {
        throw new McpOAuthCredentialsChangedError(serverId);
      }
      const oauthUnchanged = isDeepStrictEqual(nextMaterial.oauth, material.oauth);
      const hadGrant = Boolean(nextMaterial.oauth?.tokens?.access_token);
      const hasGrant = Boolean(material.oauth?.tokens?.access_token);
      // An acknowledgement may have been lost after this exact intent committed.
      // Confirm that no-op under the same commit fence before adopting its record.
      // Pending sign-ins own their PKCE state, so another flow's metadata does
      // not revoke this one. Client credentials and the full grant remain fenced.
      if (
        expected &&
        !isDeepStrictEqual(
          oauthAuthorization(nextMaterial.oauth),
          oauthAuthorization(expected.oauth),
        ) &&
        !isDeepStrictEqual(
          oauthAuthorization(nextMaterial.oauth),
          oauthAuthorization(material.oauth),
        )
      )
        throw new McpOAuthCredentialsChangedError(serverId);
      if (material.oauth) nextMaterial.oauth = structuredClone(material.oauth);
      else delete nextMaterial.oauth;
      const hasMaterial = Boolean(
        nextMaterial.secret ||
          Object.keys(nextMaterial.env ?? {}).length ||
          Object.keys(nextMaterial.headers ?? {}).length ||
          Object.keys(nextMaterial.files ?? {}).length ||
          nextMaterial.oauthClient ||
          nextMaterial.oauth,
      );
      const unchanged = hasMaterial && oauthUnchanged;
      const installId = snapshot.server.installId;
      const reservation =
        !unchanged && hasMaterial && installId
          ? await this.reservePluginCredential(installId, context)
          : undefined;
      // A pending marker survives a crash or an ambiguous provider write. It
      // cannot be mistaken for a resolved ref during plugin cleanup.
      const stored = unchanged
        ? (snapshot.secret ?? undefined)
        : hasMaterial
          ? await this.secrets.put(
              JSON.stringify(nextMaterial),
              {
                operationId: "mcp.oauth.persist",
                traceId: "mcp.oauth.persist",
                spaceId: context.spaceId,
                userId: context.userId,
                botId: "mcp",
                signal: new AbortController().signal,
              },
              reservation
                ? {
                    recordId: reservation.id,
                    recoveryRef: reservation.recoveryRef,
                  }
                : undefined,
            )
          : undefined;
      let retired: string | undefined;
      const commit = async () => {
        // The provider has acknowledged a known ref. Keep resolution and identity
        // checks inside compensation even if its parent was concurrently cascaded.
        if (reservation && stored && installId) {
          if (stored.id !== reservation.id)
            throw new Error("Credential store changed its reserved identity");
          await this.resolvePluginCredential(installId, context, stored);
        }
        return this.prisma.$transaction(async (tx) => {
          if (expected?.stdioClient) await this.assertStdioOwner(context.userId, tx);
          if (installId) await lockPluginInstall(tx, installId);
          const parent = installId
            ? await assertManagedPluginActive(tx, installId, context)
            : undefined;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp-oauth-material'), hashtext(${serverId}))`;
          const server = await tx.mcpServer.findFirst({
            where: {
              id: serverId,
              spaceId: context.spaceId,
              userId: context.userId,
            },
            select: {
              endpoint: true,
              secretId: true,
              installId: true,
              revision: true,
              enabled: true,
            },
          });
          if (!server) throw new Error("MCP server is unavailable");
          if (
            server.endpoint !== snapshot.server.endpoint ||
            server.secretId !== snapshot.server.secretId ||
            server.installId !== installId ||
            server.revision !== snapshot.server.revision ||
            server.enabled !== snapshot.server.enabled
          )
            return false;
          if (server.secretId)
            await tx.$queryRaw`SELECT id FROM secrets WHERE id = ${server.secretId} FOR UPDATE`;
          const current = server.secretId
            ? await tx.secret.findFirst({
                where: { id: server.secretId, spaceId: context.spaceId, userId: context.userId },
              })
            : null;
          if (current?.ciphertext !== snapshot.secret?.ciphertext) return false;
          if (unchanged) {
            if (incrementRevision)
              await tx.mcpServer.update({
                where: { id: serverId },
                data: { revision: { increment: 1 } },
              });
            return true;
          }
          if (stored)
            await tx.secret.create({
              data: {
                id: stored.id,
                spaceId: context.spaceId,
                userId: context.userId,
                kind: "mcp",
                ciphertext: stored.ciphertext,
              },
            });
          await tx.mcpServer.update({
            where: { id: serverId },
            data: {
              secretId: stored?.id ?? null,
              ...(incrementRevision ? { revision: { increment: 1 } } : {}),
            },
          });
          if (parent?.kind === "plugin" && parent.clientNonce !== null) {
            const entries = readPluginCleanupRefs(parent.cleanupRefs).filter(
              (entry) => entry.id !== reservation?.id,
            );
            if (current && current.id !== stored?.id) {
              retired = current.id;
              if (!entries.some((entry) => entry.id === current.id))
                entries.push({ id: current.id, ref: current.ciphertext });
            }
            await tx.capabilityInstall.update({
              where: { id: parent.id },
              data: { cleanupRefs: readPluginCleanupRefs(entries) as Prisma.InputJsonArray },
            });
          } else if (server.secretId && server.secretId !== stored?.id) {
            await tx.secret.deleteMany({ where: { id: server.secretId } });
          }
          return true;
        });
      };
      const adopted = (committed: boolean) => {
        if (committed && stored)
          onPersisted?.({ id: stored.id, ref: stored.ciphertext, material: nextMaterial });
      };
      try {
        const committed = await persistPreparedSecret(
          this.prisma,
          this.secrets,
          unchanged ? undefined : stored,
          commit,
          adopted,
        );
        if (committed) {
          if (retired && installId) await this.releasePluginCredential(installId, context, retired);
          if (oauthUnchanged) return undefined;
          if (hasGrant) return hadGrant ? "credential.changed" : "credential.created";
          if (hadGrant && material.oauth === undefined) return "credential.deleted";
          return undefined;
        }
      } finally {
        if (reservation && installId)
          await this.releasePluginCredential(installId, context, reservation.id);
      }
    }
    throw new Error("MCP credentials changed during authorization; retry");
  }

  private async read(ciphertext: string, recordId: string): Promise<OAuthMaterial> {
    try {
      const value = JSON.parse(await this.secrets.load(ciphertext, recordId));
      return value && typeof value === "object" ? (value as OAuthMaterial) : {};
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) throw error;
      return {};
    }
  }
}
