import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalPiProviderId, MODEL_DIRECTORY_PROBE_TIMEOUT_MS } from "@rakazo/contracts";
import { connectionModelSettings } from "./model-settings.js";
import { LiveCatalogCache } from "./pi-live-cache.js";
import {
  isChatModelId,
  providerCatalogModel,
  supportsProviderCatalogModels,
} from "./pi-live-model.js";
import {
  catalogProviderProbeBaseUrl,
  listPiCatalog,
  probeCatalogProviderModels,
} from "./pi-models.js";
import type { StoredModelSecret } from "./pi-oauth.js";
import type { ModelDirectoryFailure } from "./pi-openai-compatible-provider.js";
import { ModelDirectoryError } from "./pi-openai-compatible-provider.js";

export function modelLiveCatalogEnabled(
  source: NodeJS.ProcessEnv,
  onInvalid?: (message: string) => void,
) {
  const liveCatalog = source.MODEL_LIVE_CATALOG_ENABLED?.trim().toLowerCase();
  if (liveCatalog && !["true", "false", "on", "off", "1", "0", "yes", "no"].includes(liveCatalog)) {
    const message = "MODEL_LIVE_CATALOG_ENABLED must be on or off";
    if (!onInvalid) throw new Error(message);
    onInvalid(message);
    return false;
  }
  return (
    source.NODE_ENV !== "test" &&
    source.AGENT_RUNTIME !== "scripted" &&
    !["false", "off", "0", "no"].includes(liveCatalog ?? "")
  );
}

type CatalogConnection = {
  id: string;
  userId: string;
  provider: string;
  secretId: string;
  connectionRevision: number;
  ciphertext: string;
};

type ApiKeySecret = Extract<StoredModelSecret, { kind: "api_key" }>;
type CatalogOwner = Pick<CatalogConnection, "id" | "userId" | "provider"> & {
  providerCatalogSelection?: unknown;
};

/** Remember which OpenRouter models came from the directory after their key-bound proof expires. */
export function retainedProviderCatalogRequirements(
  owner: Pick<CatalogOwner, "provider" | "providerCatalogSelection">,
): { requiredModelIds: string[] } | undefined {
  const proof = owner.providerCatalogSelection;
  if (owner.provider !== "openrouter" || !proof || typeof proof !== "object") return undefined;
  const required = "requiredModelIds" in proof ? proof.requiredModelIds : undefined;
  const confirmed = "modelIds" in proof ? proof.modelIds : undefined;
  const ids = [required, confirmed].flatMap((value) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [],
  );
  return ids.length ? { requiredModelIds: [...new Set(ids)] } : undefined;
}

export function isLegacyConfiguredOpenRouterModel(
  owner: Pick<CatalogOwner, "provider" | "providerCatalogSelection">,
  secret: StoredModelSecret,
  modelId: string,
): boolean {
  return (
    owner.provider === "openrouter" &&
    secret.kind === "api_key" &&
    connectionModelSettings(secret, owner.provider, modelId).contextWindow !== undefined &&
    !retainedProviderCatalogRequirements(owner)?.requiredModelIds.includes(modelId)
  );
}

/** Bind the application-owned choice to its exact account, connection and key. */
export class ProviderCatalogSelections {
  constructor(private readonly key: string) {}

  read(owner: CatalogOwner, secret: StoredModelSecret): string[] {
    const proof = owner.providerCatalogSelection;
    if (
      secret.kind !== "api_key" ||
      !proof ||
      typeof proof !== "object" ||
      !("modelIds" in proof) ||
      !Array.isArray(proof.modelIds) ||
      !proof.modelIds.every((id): id is string => typeof id === "string") ||
      !("signature" in proof) ||
      typeof proof.signature !== "string" ||
      !/^[0-9a-f]{64}$/.test(proof.signature)
    )
      return [];
    const signature = Buffer.from(proof.signature, "hex");
    const expected = this.signature(owner, secret, proof.modelIds);
    if (!timingSafeEqual(signature, expected)) return [];
    return proof.modelIds.filter(
      (id) => !id.includes(secret.key.trim()) && providerCatalogModel(owner.provider, id),
    );
  }

  sign(owner: CatalogOwner, secret: ApiKeySecret, modelIds: string[]) {
    const { requiredModelIds } = retainedProviderCatalogRequirements(owner) ?? {};
    return {
      modelIds,
      signature: this.signature(owner, secret, modelIds).toString("hex"),
      ...(owner.provider === "openrouter"
        ? { requiredModelIds: [...new Set([...(requiredModelIds ?? []), ...modelIds])] }
        : {}),
    };
  }

  private signature(owner: CatalogOwner, secret: ApiKeySecret, modelIds: string[]): Buffer {
    return createHmac("sha256", this.key)
      .update(
        JSON.stringify([
          "model-directory:selection:v1",
          owner.userId,
          owner.id,
          owner.provider,
          secret.key.trim(),
          modelIds,
        ]),
      )
      .digest();
  }
}

/** Cached catalog observations for exactly one revision of an owned API key. */
export class ApiKeyModelCatalog {
  private readonly cache: LiveCatalogCache<string, ModelDirectoryFailure>;
  private readonly probe: typeof probeCatalogProviderModels;
  private readonly versionKey = randomBytes(32);
  private manualObservationOrder = 0;

  constructor({
    probe = probeCatalogProviderModels,
    now = Date.now,
  }: { probe?: typeof probeCatalogProviderModels; now?: () => number } = {}) {
    this.probe = probe;
    this.cache = new LiveCatalogCache({
      now,
      ttlMs: 6 * 60 * 60_000,
      failureTtlMs: 10 * 60_000,
      waitMs: 1_500,
      deadlineMs: MODEL_DIRECTORY_PROBE_TIMEOUT_MS,
      deadlineFailure: "timeout",
      staleMaxAgeMs: 24 * 60 * 60_000,
      maxEntries: 256,
    });
  }

  async read(
    connection: CatalogConnection,
    apiKey: string,
    current: () => Promise<boolean>,
  ): Promise<string[] | undefined> {
    return (await this.observe(connection, apiKey, current)).models;
  }

  async observe(
    connection: CatalogConnection,
    apiKey: string,
    current: () => Promise<boolean>,
    { waitForRefresh = false } = {},
  ): Promise<{ models: string[] | undefined; fresh: boolean; failure?: ModelDirectoryFailure }> {
    const scope = this.scope(connection, apiKey);
    if (!scope) return { models: undefined, fresh: false };
    const { models, failure } = await this.cache.readObservation(
      scope.key,
      async (signal) => {
        if (!(await current()) || signal.aborted) return { attempted: false };
        try {
          const listed = await this.probe({ provider: scope.provider, apiKey }, undefined, signal);
          return { attempted: true, models: trustedModels(scope, apiKey, listed) };
        } catch (error) {
          if (error instanceof ModelDirectoryError)
            return { attempted: true, failure: error.failure };
          throw error;
        }
      },
      { waitForRefresh },
    );
    return {
      models,
      fresh: models !== undefined && this.cache.isFresh(scope.key, models),
      ...(failure && { failure }),
    };
  }

  nextManualObservationOrder(): number {
    return ++this.manualObservationOrder;
  }

  /** Drafts have no stored credential or revision, so their observations are never cached. */
  draftModels(provider: string, apiKey: string, listed: readonly string[]) {
    if (!supportsProviderCatalogModels(provider)) return undefined;
    const endpoint = catalogProviderProbeBaseUrl(provider);
    return endpoint ? trustedModels({ provider, endpoint }, apiKey, listed) : undefined;
  }

  async observeDraft(
    provider: string,
    apiKey: string,
    signal?: AbortSignal,
  ): Promise<{ models?: string[]; failure?: ModelDirectoryFailure }> {
    try {
      const listed = await this.probe({ provider, apiKey }, undefined, signal);
      return { models: this.draftModels(provider, apiKey, listed) };
    } catch (error) {
      signal?.throwIfAborted();
      return { failure: error instanceof ModelDirectoryError ? error.failure : undefined };
    }
  }

  /** Reuse the exact-key result of a successful manual directory check. */
  record(
    connection: CatalogConnection,
    apiKey: string,
    listed: readonly string[],
    manualObservationOrder: number,
  ): boolean {
    const scope = this.scope(connection, apiKey);
    if (!scope) return false;
    const models = trustedModels(scope, apiKey, listed);
    if (!models) return false;
    return this.cache.record(scope.key, models, manualObservationOrder);
  }

  private scope(connection: CatalogConnection, apiKey: string) {
    const provider = canonicalPiProviderId(connection.provider);
    const endpoint = catalogProviderProbeBaseUrl(provider);
    if (!endpoint || !apiKey) return undefined;
    const version = createHash("sha256").update(connection.ciphertext).digest("hex");
    // External stores can rotate a key in place without changing the persisted reference.
    const keyVersion = createHmac("sha256", this.versionKey).update(apiKey).digest("hex");
    return {
      provider,
      endpoint,
      key: JSON.stringify([
        connection.userId,
        connection.id,
        provider,
        endpoint,
        connection.secretId,
        connection.connectionRevision,
        version,
        keyVersion,
      ]),
    };
  }
}

function trustedModels(
  { provider, endpoint }: { provider: string; endpoint: string },
  apiKey: string,
  listed: readonly string[],
) {
  const bundled = listPiCatalog().filter((entry) => entry.provider === provider);
  const eligible = [...new Set(listed)].filter(
    (id) => isChatModelId(id) && !id.endsWith(":batch") && !id.includes(apiKey),
  );
  const known = new Set(bundled.map(({ id }) => id));
  const eligibleKnownCount = eligible.filter((id) => known.has(id)).length;
  if (known.size === 0 || eligibleKnownCount < Math.ceil(bundled.length / 4)) return undefined;
  return eligible.filter(
    (id) => known.has(id) || providerCatalogModel(provider, id)?.baseUrl === endpoint,
  );
}
