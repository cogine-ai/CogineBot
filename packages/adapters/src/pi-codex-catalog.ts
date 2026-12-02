import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ThinkingLevel } from "@rakazo/contracts";
import { ThinkingLevelSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { credentialDigest } from "./credential-digest.js";
import type { ModelCredentialAuthKind } from "./pi-catalog-availability.js";
import { codexAccountCatalogModelIds } from "./pi-current-models.js";
import { LiveCatalogCache } from "./pi-live-cache.js";
import { codexDirectoryModel } from "./pi-live-model.js";
import type { PiCatalogEntry } from "./pi-models.js";
import { listPiCatalog } from "./pi-models.js";
import type { StoredModelSecret } from "./pi-oauth.js";
import { CHATGPT_OAUTH_PROVIDER, oauthCredentialAccountId, parseModelSecret } from "./pi-oauth.js";
import type { ModelDirectoryFailure } from "./pi-openai-compatible-provider.js";

/**
 * The ChatGPT backend reports which Codex models a subscription account can call.
 * Pin a client from the GPT-6.2 release window to request the corresponding
 * compatibility view. The returned catalog still decides account access.
 */
export const CODEX_MODELS_ENDPOINT = "https://chatgpt.com/backend-api/codex/models";
const CODEX_CLIENT_VERSION = "0.169.1";

const CODEX_CATALOG_TIMEOUT_MS = 12_000;
const CODEX_CATALOG_HARD_DEADLINE_MS = CODEX_CATALOG_TIMEOUT_MS + 10_000;
const CODEX_CATALOG_MAX_BYTES = 1024 * 1024;
const MAX_CODEX_MODELS = 128;
const MAX_CODEX_LIST_ITEMS = 32;
const MAX_REASONING_LEVELS = 16;
const MAX_CATALOG_CACHE_ENTRIES = 256;
const CATALOG_TTL_MS = 15 * 60_000;
const CATALOG_FAILURE_TTL_MS = 60_000;
const CATALOG_READ_WAIT_MS = 1_500;
// Verifying a specific directory model can wait longer than browsing the list.
export const CODEX_MODEL_CHECK_WAIT_MS = CODEX_CATALOG_TIMEOUT_MS;
/**
 * How long a last-good catalog may keep answering after its TTL while refreshes
 * keep failing. Beyond this window the account's list is distrusted entirely —
 * a model the backend removed must not stay selectable forever — and reads fall
 * back to the static catalog until a refresh finally succeeds.
 */
const CATALOG_STALE_MAX_AGE_MS = 4 * 60 * 60_000;

export type CodexCatalogModel = {
  slug: string;
  reasoningEfforts: string[];
  contextWindow?: number;
  /** Absent when the account catalog does not declare its image input support. */
  supportsImages?: boolean;
  supportsFastTier: boolean;
};

export type CodexCatalogFailureReason = "transport" | "timeout" | "http" | "malformed";

export type CodexCatalogResult =
  | { status: "ok"; models: CodexCatalogModel[] }
  | { status: "error"; reason: CodexCatalogFailureReason; httpStatus?: number };

type CodexConnectionScope = { secretId: string; connectionRevision: number };

/**
 * Account-scoped handle for one catalog read. `accessToken` returns the bearer
 * the credential already holds, or null once it expires — the catalog path
 * never refreshes or writes credentials; the runtime's locked refresh owns all
 * token writes. When the caller supplies `onExpiredToken` (see
 * `CodexLiveReadOptions`) an expired bearer fires it so a detached refresh can
 * warm the next read; this read still gets null.
 */
export type CodexCatalogAccount = {
  accountId: string;
  /** Identifies the bearer snapshot even before it belongs to a saved connection. */
  bearerDigest: string;
  accessToken: () => Promise<string | null>;
  connection?: CodexConnectionScope;
};

type CodexCacheReadOptions = {
  waitMs?: number;
  cacheOnly?: boolean;
  freshOnly?: boolean;
  waitIfMissing?: boolean;
  onFailure?: (failure: ModelDirectoryFailure) => void;
};

export interface CodexLiveCatalog {
  read(
    userId: string,
    account: CodexCatalogAccount,
    opts?: CodexCacheReadOptions,
  ): Promise<CodexCatalogModel[] | undefined>;
}

/**
 * Options for a live catalog check. `waitMs` bounds how long a cold read waits
 * for an in-flight fetch (`0` consults only settled cache state while still
 * kicking a background revalidation on a miss — safe inside a transaction).
 * `cacheOnly` reads settled cache state without triggering or awaiting a refresh.
 * `onExpiredToken` fires when the stored bearer is expired so the caller can
 * kick a detached refresh through the runtime's credential lock.
 */
export type CodexLiveReadOptions = CodexCacheReadOptions & {
  connection?: CodexConnectionScope;
  onExpiredToken?: () => void;
};

/** GET the backend's per-account model list. Failure modes are typed, never thrown. */
export async function fetchCodexCatalog(
  accessToken: string,
  accountId: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<CodexCatalogResult> {
  const url = `${CODEX_MODELS_ENDPOINT}?client_version=${CODEX_CLIENT_VERSION}`;
  const timeout = AbortSignal.timeout(CODEX_CATALOG_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const request = () =>
    fetchImpl(url, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        "chatgpt-account-id": accountId,
        originator: "rakazo",
        accept: "application/json",
      },
      redirect: "error",
      signal: requestSignal,
    });
  let response: Response;
  try {
    response = await request().catch((error: unknown) => {
      if (
        !requestSignal.aborted &&
        error instanceof Error &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNRESET"
      ) {
        return request();
      }
      throw error;
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { status: "error", reason: name === "TimeoutError" ? "timeout" : "transport" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: "error", reason: "http", httpStatus: response.status };
  }
  const text = await readBoundedText(response);
  if (requestSignal.aborted) {
    return {
      status: "error",
      reason: requestSignal.reason?.name === "TimeoutError" ? "timeout" : "transport",
    };
  }
  if (text === undefined) return { status: "error", reason: "malformed" };
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return { status: "error", reason: "malformed" };
  }
  const models = parseCodexCatalog(payload);
  return models ? { status: "ok", models } : { status: "error", reason: "malformed" };
}

async function readBoundedText(response: Response): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > CODEX_CATALOG_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > CODEX_CATALOG_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return undefined;
  }
}

const INVALID = Symbol("invalid-codex-catalog");

/**
 * Parse the backend response: keep only `visibility === "list" && supported_in_api`.
 * Any malformed entry fails the whole catalog so a broken response cannot wipe the list.
 */
export function parseCodexCatalog(payload: unknown): CodexCatalogModel[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models) || models.length > MAX_CODEX_MODELS) return undefined;
  const catalog: CodexCatalogModel[] = [];
  for (const item of models) {
    if (!item || typeof item !== "object") return undefined;
    const entry = item as Record<string, unknown>;
    if (typeof entry.visibility !== "string" || typeof entry.supported_in_api !== "boolean") {
      return undefined;
    }
    if (entry.visibility !== "list" || !entry.supported_in_api) continue;
    if (typeof entry.slug !== "string" || !isValidSlug(entry.slug)) return undefined;
    const reasoningEfforts = parseReasoningEfforts(entry.supported_reasoning_levels);
    const contextWindow = parseContextWindow(entry.context_window);
    const modalities = entry.input_modalities;
    const supportsImages =
      modalities === undefined || modalities === null
        ? undefined
        : stringListContains(modalities, "image");
    const supportsFastTier = stringListContains(entry.additional_speed_tiers, "fast");
    if (
      reasoningEfforts === INVALID ||
      contextWindow === INVALID ||
      supportsImages === INVALID ||
      supportsFastTier === INVALID
    ) {
      return undefined;
    }
    catalog.push({
      slug: entry.slug,
      reasoningEfforts,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(supportsImages !== undefined ? { supportsImages } : {}),
      supportsFastTier,
    });
  }
  return catalog;
}

/** Printable non-space ASCII only, bounded length. */
function isValidSlug(slug: string): boolean {
  return /^[\x21-\x7e]{1,1024}$/.test(slug);
}

function parseReasoningEfforts(value: unknown): string[] | typeof INVALID {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_REASONING_LEVELS) return INVALID;
  const efforts: string[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return INVALID;
    const effort = (entry as Record<string, unknown>).effort;
    if (typeof effort !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(effort)) return INVALID;
    efforts.push(effort);
  }
  return efforts;
}

function parseContextWindow(value: unknown): number | undefined | typeof INVALID {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return INVALID;
  }
  return value;
}

function stringListContains(value: unknown, expected: string): boolean | typeof INVALID {
  if (value === undefined || value === null) return false;
  if (!Array.isArray(value) || value.length > MAX_CODEX_LIST_ITEMS) return INVALID;
  let found = false;
  for (const entry of value) {
    if (typeof entry !== "string") return INVALID;
    if (entry === expected) found = true;
  }
  return found;
}

/** Process-local refresh policy for the subscription account's model catalog. */
export class CodexCatalogCache implements CodexLiveCatalog {
  private readonly cache: LiveCatalogCache<CodexCatalogModel, ModelDirectoryFailure>;
  private readonly fetchImpl: typeof fetch;

  constructor(
    opts: {
      fetch?: typeof fetch;
      now?: () => number;
      ttlMs?: number;
      failureTtlMs?: number;
      waitMs?: number;
      /** Bound on the shared refresh itself, so a signal-ignoring fetch cannot pin a key. */
      deadlineMs?: number;
      /** Max age of a last-good catalog that failures may keep serving. */
      staleMaxAgeMs?: number;
    } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.cache = new LiveCatalogCache({
      now: opts.now ?? Date.now,
      ttlMs: opts.ttlMs ?? CATALOG_TTL_MS,
      failureTtlMs: opts.failureTtlMs ?? CATALOG_FAILURE_TTL_MS,
      waitMs: opts.waitMs ?? CATALOG_READ_WAIT_MS,
      deadlineMs: opts.deadlineMs ?? CODEX_CATALOG_HARD_DEADLINE_MS,
      staleMaxAgeMs: opts.staleMaxAgeMs ?? CATALOG_STALE_MAX_AGE_MS,
      maxEntries: MAX_CATALOG_CACHE_ENTRIES,
    });
  }

  async read(
    userId: string,
    account: CodexCatalogAccount,
    opts?: CodexCacheReadOptions,
  ): Promise<CodexCatalogModel[] | undefined> {
    const key = JSON.stringify([
      userId,
      account.accountId,
      account.connection?.secretId,
      account.connection?.connectionRevision,
      account.bearerDigest,
    ]);
    const { models, failure } = await this.cache.readObservation(
      key,
      async (signal) => {
        let accessToken: string | null;
        try {
          accessToken = await account.accessToken();
        } catch {
          return { attempted: false };
        }
        // A missing or expired bearer leaves no negative cache entry.
        if (!accessToken || signal.aborted) return { attempted: false };
        const result = await fetchCodexCatalog(
          accessToken,
          account.accountId,
          this.fetchImpl,
          signal,
        );
        if (result.status === "ok") return { attempted: true, models: result.models };
        return { attempted: true, failure: codexCatalogFailureStatus(result) };
      },
      { ...opts, waitForRevalidation: opts?.freshOnly },
    );
    if (failure && account.connection) opts?.onFailure?.(failure);
    return opts?.freshOnly && models && !this.cache.isFresh(key, models) ? undefined : models;
  }
}

function codexCatalogFailureStatus(result: Extract<CodexCatalogResult, { status: "error" }>) {
  if (result.reason === "timeout") return "timeout";
  if (result.httpStatus === 401) return "auth";
  if (result.httpStatus === 429) return "rate";
}

export type CodexCatalogSpaceAuth = {
  byProvider: Partial<Record<string, ModelCredentialAuthKind>>;
  byModel: Partial<
    Record<string, Partial<Record<string, ModelCredentialAuthKind | "disconnected">>>
  >;
  /**
   * Secret id of the credential governing each provider/model slot, as resolved by
   * `modelCredentialAuthKindsForSpace`. Missing ids keep that slot on the static
   * catalog — the live overlay is only as per-credential as this mapping.
   */
  secretIdByProvider?: Partial<Record<string, string>>;
  secretIdByModel?: Partial<Record<string, Partial<Record<string, string>>>>;
  connectionRevisionBySecretId?: ReadonlyMap<string, number>;
};

/**
 * Account handle over a stored ChatGPT OAuth credential; null without an
 * account id. An expired bearer yields null — and fires `onExpiredToken` when
 * given so the caller can kick a detached refresh through the runtime's locked
 * credential path; this read still gets no catalog.
 */
function codexAccountHandle(
  credential: OAuthCredential,
  onExpiredToken?: () => void,
  connection?: CodexConnectionScope,
): CodexCatalogAccount | null {
  const accountId = oauthCredentialAccountId(credential);
  if (!accountId) return null;
  // The cache identity and token accessor use the same credential snapshot.
  const { access, expires } = credential;
  return {
    accountId,
    bearerDigest: credentialDigest(access),
    ...(connection && { connection }),
    accessToken: async () => {
      if (expires > Date.now()) return access;
      onExpiredToken?.();
      return null;
    },
  };
}

/**
 * Whether the live catalog for the account this credential signs into lists
 * `modelId` — the selection/run-time half of the models.list overlay, consulted
 * including a directory-only chat model on a trusted account list.
 */
export async function codexLiveModel(
  catalog: CodexLiveCatalog | undefined,
  userId: string,
  secret: StoredModelSecret,
  modelId: string,
  opts?: CodexLiveReadOptions,
): Promise<CodexCatalogModel | undefined> {
  const known = knownCodexSlugs();
  const directoryOnly = !known.has(modelId);
  if (directoryOnly && (!opts?.connection || !codexDirectoryModel(modelId))) return undefined;
  // A model availability check should wait for the bounded refresh when the
  // previous attempt produced no catalog and its negative cache has expired.
  const readOptions = opts?.waitMs && opts.waitMs > 0 ? { ...opts, waitIfMissing: true } : opts;
  const models = await readCodexLiveModels(catalog, userId, secret, readOptions);
  if (directoryOnly && !trustedCodexDirectory(models, known)) return undefined;
  return models?.find((model) => model.slug === modelId);
}

export function trustedCodexDirectory(
  models: readonly CodexCatalogModel[] | undefined,
  known: ReadonlySet<string> = knownCodexSlugs(),
) {
  return models &&
    known.size > 0 &&
    new Set(models.filter(({ slug }) => known.has(slug)).map(({ slug }) => slug)).size >=
      Math.ceil(known.size / 4)
    ? models
    : undefined;
}

function firstCodexModelBySlug(models: readonly CodexCatalogModel[]) {
  const bySlug = new Map<string, CodexCatalogModel>();
  for (const model of models) {
    if (!bySlug.has(model.slug)) bySlug.set(model.slug, model);
  }
  return bySlug;
}

/** Directory-only choices for the account whose credential the caller loaded. */
export function codexConnectionDirectory(
  models: readonly CodexCatalogModel[] | undefined,
  savedId: string | undefined,
  inferenceProbesEnabled = false,
) {
  const bundled = listPiCatalog().filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER);
  const known = new Set(bundled.map(({ id }) => id));
  const anchor = bundled[0];
  const accountModels = firstCodexModelBySlug(models ?? []);
  const observed = trustedCodexDirectory(models, known);
  const discovered = new Map<string, PiCatalogEntry>();
  const entryFor = (id: string, live?: CodexCatalogModel): PiCatalogEntry | undefined => {
    const model = !known.has(id) ? codexDirectoryModel(id) : undefined;
    if (!anchor || !model) return undefined;
    const thinkingLevels = live && liveThinkingLevels(live);
    return {
      provider: anchor.provider,
      providerName: anchor.providerName,
      id,
      label: id,
      auth: "oauth",
      subscription: true,
      billing: anchor.billing,
      signIn: anchor.signIn,
      oauthLabel: anchor.oauthLabel,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      images: live?.supportsImages,
      reasoning: Boolean(thinkingLevels?.some((level) => level !== "off")),
      thinkingLevels: thinkingLevels ?? ["off"],
      ...(live && inferenceProbesEnabled ? { inferenceProbe: true } : {}),
    };
  };
  for (const model of observed ?? []) {
    const entry = entryFor(model.slug, model);
    if (entry && !discovered.has(entry.id)) discovered.set(entry.id, entry);
  }
  const retained = savedId && !discovered.has(savedId) ? entryFor(savedId) : undefined;
  return {
    models: [...discovered.values(), ...(retained ? [retained] : [])],
    images: Object.fromEntries(
      bundled
        .filter(({ id }) => codexAccountCatalogModelIds.has(id) || accountModels.has(id))
        .map(({ id, images }) => [
          id,
          accountModels.get(id)?.supportsImages ??
            (codexAccountCatalogModelIds.has(id) ? null : (images ?? null)),
        ]),
    ),
    savedModelDirectory: retained
      ? {
          confirmationRequired: true as const,
          ...(observed ? { notListed: true as const } : { confirmationUnavailable: true as const }),
        }
      : undefined,
  };
}

/** Callable Bot choices on this connection. Null means no usable directory was observed. */
export function confirmedCodexModelIds(models: readonly CodexCatalogModel[] | undefined) {
  if (!models) return null;
  const known = knownCodexSlugs();
  const listed = models.filter(({ slug }) => known.has(slug)).map(({ slug }) => slug);
  if (models.length && !listed.length) return null;
  const additional = codexConnectionDirectory(models, undefined).models;
  return [...new Set([...listed, ...additional.map(({ id }) => id)])];
}

export async function readCodexLiveModels(
  catalog: CodexLiveCatalog | undefined,
  userId: string,
  secret: StoredModelSecret,
  opts?: CodexLiveReadOptions,
) {
  if (!catalog || secret.kind !== "oauth") return undefined;
  const account = codexAccountHandle(secret.credential, opts?.onExpiredToken, opts?.connection);
  return account ? catalog.read(userId, account, opts).catch(() => undefined) : undefined;
}

function knownCodexSlugs(): Set<string> {
  return new Set(
    listPiCatalog()
      .filter((entry) => entry.provider === CHATGPT_OAUTH_PROVIDER)
      .map((entry) => entry.id),
  );
}

/** Keep a callable pick, or start a new sign-in on a model the account lists. */
export async function resolveCodexOAuthDefaultModel(
  catalog: CodexLiveCatalog,
  userId: string,
  secret: StoredModelSecret,
  requested: string | undefined,
): Promise<string | undefined> {
  const models = await readCodexLiveModels(catalog, userId, secret);
  const known = knownCodexSlugs();
  const available = models?.filter(({ slug }) => known.has(slug)).map(({ slug }) => slug);
  if (!available?.length || (requested && available.includes(requested))) return requested;
  return available.find((id) => id === "gpt-6.2-sol") ?? available[0];
}

export async function codexLiveListsModel(
  catalog: CodexLiveCatalog | undefined,
  userId: string,
  secret: StoredModelSecret,
  modelId: string,
  opts?: CodexLiveReadOptions,
): Promise<boolean> {
  return Boolean(await codexLiveModel(catalog, userId, secret, modelId, opts));
}

/**
 * The live per-account catalog for every ChatGPT OAuth credential governing a
 * codex slot in this space, keyed by credential secret id. Credentials that are
 * unreadable, non-OAuth, or lack an account id — and reads that fail — map to no
 * entry, so their models keep the static availability (which hides Codex Spark).
 * No token refresh or credential write happens here: an expired bearer only
 * fires `opts.onExpiredToken` so the caller can kick the runtime's locked
 * refresh path, and this read still gets no catalog.
 */
export async function codexLiveCatalogsForSpace(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  scope: { userId: string; spaceId: string },
  auth: CodexCatalogSpaceAuth,
  catalog: CodexLiveCatalog,
  opts?: { onExpiredToken?: (secretId: string) => void },
): Promise<Map<string, CodexCatalogModel[]>> {
  const live = new Map<string, CodexCatalogModel[]>();
  const secretIds = oauthCodexSecretIds(auth);
  if (secretIds.length === 0) return live;
  const secrets = await prisma.secret.findMany({
    where: { id: { in: secretIds }, userId: scope.userId, spaceId: null },
    select: { id: true, ciphertext: true },
  });
  const accounts = new Map<string, CodexCatalogAccount>();
  for (const secret of secrets) {
    const connectionRevision = auth.connectionRevisionBySecretId?.get(secret.id);
    if (auth.connectionRevisionBySecretId && connectionRevision === undefined) continue;
    let credential: OAuthCredential | undefined;
    try {
      const parsed = parseModelSecret(await secretStore.load(secret.ciphertext, secret.id));
      credential = parsed.kind === "oauth" ? parsed.credential : undefined;
    } catch {
      // Unreadable secrets keep static behavior.
    }
    const account =
      credential &&
      codexAccountHandle(
        credential,
        () => opts?.onExpiredToken?.(secret.id),
        connectionRevision === undefined ? undefined : { secretId: secret.id, connectionRevision },
      );
    if (account) accounts.set(secret.id, account);
  }
  await Promise.all(
    [...accounts].map(async ([secretId, account]) => {
      const models = await catalog.read(scope.userId, account).catch(() => undefined);
      if (models) live.set(secretId, models);
    }),
  );
  return live;
}

/** Distinct secret ids of credentials governing an OAuth-kind codex slot. */
function oauthCodexSecretIds(auth: CodexCatalogSpaceAuth): string[] {
  const ids = new Set<string>();
  if (auth.byProvider[CHATGPT_OAUTH_PROVIDER] === "oauth") {
    const id = auth.secretIdByProvider?.[CHATGPT_OAUTH_PROVIDER];
    if (id) ids.add(id);
  }
  const byModel = auth.byModel[CHATGPT_OAUTH_PROVIDER] ?? {};
  for (const modelId of Object.keys(byModel)) {
    if (byModel[modelId] !== "oauth") continue;
    const id = auth.secretIdByModel?.[CHATGPT_OAUTH_PROVIDER]?.[modelId];
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * Overlay the live catalogs on the static-filtered list. A codex entry governed
 * by a ChatGPT OAuth credential is available exactly when that credential's own
 * catalog lists it — which can restore statically excluded models like Codex
 * Spark. Entries governed by an API key, by an unreadable (per-model
 * "disconnected") credential, or by a credential whose catalog could not be
 * read keep their static behavior. Only slugs the pi registry knows are
 * overlayable — a live-only model cannot resolve to a runtime Model, so unknown
 * slugs are ignored rather than listed as broken picks. The pi catalog supplies
 * every field the endpoint lacks; a catalog sharing no known static slug is
 * ignored as untrusted.
 */
export function applyCodexLiveCatalog(
  base: readonly PiCatalogEntry[],
  auth: CodexCatalogSpaceAuth,
  liveBySecretId: ReadonlyMap<string, readonly CodexCatalogModel[]>,
): PiCatalogEntry[] {
  const knownSlugs = knownCodexSlugs();
  const trusted = new Map<string, Map<string, CodexCatalogModel>>();
  for (const [secretId, models] of liveBySecretId) {
    if (!models.some((model) => knownSlugs.has(model.slug))) continue;
    trusted.set(secretId, firstCodexModelBySlug(models));
  }
  if (trusted.size === 0) return [...base];
  const baseSet = new Set(base);
  const out: PiCatalogEntry[] = [];
  for (const entry of listPiCatalog()) {
    if (entry.provider !== CHATGPT_OAUTH_PROVIDER) {
      if (baseSet.has(entry)) out.push(entry);
      continue;
    }
    const modelKind = auth.byModel[entry.provider]?.[entry.id];
    const kind = modelKind ?? auth.byProvider[entry.provider] ?? "disconnected";
    const secretId =
      modelKind === undefined
        ? auth.secretIdByProvider?.[entry.provider]
        : auth.secretIdByModel?.[entry.provider]?.[entry.id];
    const live = kind === "oauth" && secretId ? trusted.get(secretId) : undefined;
    if (!live) {
      if (baseSet.has(entry)) out.push(entry);
      continue;
    }
    const liveModel = live.get(entry.id);
    if (liveModel) out.push(withLiveFields(entry, liveModel));
  }
  return out;
}

function withLiveFields(entry: PiCatalogEntry, model: CodexCatalogModel): PiCatalogEntry {
  const listed = codexAccountCatalogModelIds.has(entry.id)
    ? { ...entry, images: model.supportsImages }
    : entry;
  const thinkingLevels = liveThinkingLevels(model);
  return thinkingLevels
    ? { ...listed, reasoning: true, thinkingLevels }
    : { ...listed, reasoning: listed.reasoning || model.reasoningEfforts.length > 0 };
}

export function liveThinkingLevels(model: CodexCatalogModel): ThinkingLevel[] | undefined {
  const levels = [
    ...new Set(
      model.reasoningEfforts.flatMap((effort) => {
        const parsed = ThinkingLevelSchema.safeParse(effort);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  ];
  return levels.length > 0 ? levels : undefined;
}
