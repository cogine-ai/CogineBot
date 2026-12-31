import type {
  ImageGenerationProtocol,
  ModelCatalogEntry,
  ModelCredential,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  ImageGenerationProtocolSchema,
  modelOutputLeavesInputRoom,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  parseModelContextWindow,
  parseModelMaxImagesPerPrompt,
  parseModelMaxTokens,
} from "@rakazo/contracts";
import { compatibleThinkingLevels } from "./model-providers.js";

type SettingsCredential = Pick<
  ModelCredential,
  | "provider"
  | "modelSettings"
  | "maxTokens"
  | "contextWindow"
  | "reasoning"
  | "visionModelIds"
  | "maxImagesPerPrompt"
>;
type SettingsEntry = Pick<ModelCatalogEntry, "live" | "contextWindow" | "maxTokens">;

/** What a model settings form edits, as the strings and toggles its fields hold. */
export type ModelSettingsFields = {
  contextWindow: string;
  maxTokens: string;
  images: boolean;
  maxImagesPerPrompt: string;
  reasoning: boolean;
  imageGeneration?: "" | ImageGenerationProtocol;
};

/** A field whose number is out of range; each app words the message. */
export type ModelSettingsInvalidField =
  | "contextWindow"
  | "maxTokens"
  | "outputRoom"
  | "maxImagesPerPrompt";

/**
 * Image input and thinking can be set only where the catalog cannot describe the model: an
 * OpenAI-compatible model, or one a provider lists that the catalog does not know.
 */
export function modelCapabilitiesConfigurable(
  provider: string,
  entry: Pick<ModelCatalogEntry, "live"> | undefined,
): boolean {
  return (
    provider !== "chatgpt-plan" &&
    (provider === OPENAI_COMPATIBLE_PROVIDER_ID || !entry || entry.live === true)
  );
}

/** The catalog's entry for a model, matching provider aliases the way runs do. */
export function catalogEntryFor<T extends Pick<ModelCatalogEntry, "provider" | "id">>(
  catalog: readonly T[],
  provider: string,
  modelId: string,
): T | undefined {
  return catalog.find(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider) &&
      entry.id === modelId,
  );
}

/** Whether a model on this connection has settings of its own, not just its card's. */
export function modelHasOwnSettings(
  credential: Pick<ModelCredential, "modelSettings">,
  modelId: string,
): boolean {
  return Object.keys(credential.modelSettings?.[modelId] ?? {}).length > 0;
}

/** The values a model runs with when its fields are left empty. */
export function modelSettingsDefaults(
  provider: string,
  entry: SettingsEntry | undefined,
): { contextWindow?: number; maxTokens?: number } {
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID)
    return { contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW, maxTokens: DEFAULT_MODEL_MAX_TOKENS };
  return { contextWindow: entry?.contextWindow, maxTokens: entry?.maxTokens };
}

/**
 * The settings a model on this connection runs with: its own, else the values that were saved
 * for the whole connection before models had their own.
 */
export function credentialModelSettings(
  credential: SettingsCredential,
  modelId: string,
): ModelSettings {
  const id = modelId.trim();
  const own =
    credential.modelSettings && Object.hasOwn(credential.modelSettings, id)
      ? credential.modelSettings[id]
      : undefined;
  if (own) return own;
  const compatible = credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  return {
    ...(credential.maxTokens !== undefined ? { maxTokens: credential.maxTokens } : {}),
    ...(credential.contextWindow !== undefined ? { contextWindow: credential.contextWindow } : {}),
    ...(compatible && credential.reasoning ? { reasoning: true } : {}),
    ...(compatible && credential.visionModelIds?.includes(id) ? { images: true } : {}),
    ...(compatible && credential.maxImagesPerPrompt !== undefined
      ? { maxImagesPerPrompt: credential.maxImagesPerPrompt }
      : {}),
  };
}

/**
 * The efforts a model offers. An OpenAI-compatible model offers its endpoint's once its own
 * settings say it thinks; any other model offers the catalog's.
 */
export function modelThinkingLevels(
  credential: (SettingsCredential & Pick<ModelCredential, "apiProtocol">) | undefined,
  entry: Pick<ModelCatalogEntry, "thinkingLevels"> | undefined,
  modelId: string | null | undefined,
): ThinkingLevel[] {
  if (credential?.provider !== OPENAI_COMPATIBLE_PROVIDER_ID || !modelId)
    return entry?.thinkingLevels ?? [];
  return credentialModelSettings(credential, modelId).reasoning
    ? [...compatibleThinkingLevels(credential.apiProtocol)]
    : [];
}

/**
 * The fields for a model's settings. Without its own answer for image input or thinking, a
 * switch shows what the model already does, so saving a limit never turns either off.
 */
export function modelSettingsFields(
  settings: ModelSettings,
  entry?: Pick<ModelCatalogEntry, "images" | "reasoning">,
): ModelSettingsFields {
  return {
    contextWindow: settings.contextWindow !== undefined ? String(settings.contextWindow) : "",
    maxTokens: settings.maxTokens !== undefined ? String(settings.maxTokens) : "",
    images: settings.images ?? entry?.images ?? false,
    maxImagesPerPrompt:
      settings.maxImagesPerPrompt !== undefined ? String(settings.maxImagesPerPrompt) : "",
    reasoning: settings.reasoning ?? entry?.reasoning ?? false,
    ...(settings.imageGeneration ? { imageGeneration: settings.imageGeneration } : {}),
  };
}

export type ModelSettingsRequest =
  | { status: "invalid"; field: ModelSettingsInvalidField }
  | { status: "ready"; settings: ModelSettings };

/** The settings a form saves. Empty fields follow the model card. */
export function modelSettingsRequest(input: {
  fields: ModelSettingsFields;
  provider: string;
  entry: SettingsEntry | undefined;
}): ModelSettingsRequest {
  const { fields, provider, entry } = input;
  const settings: ModelSettings = {};
  if (fields.contextWindow.trim()) {
    const contextWindow = parseModelContextWindow(fields.contextWindow.trim());
    if (contextWindow === undefined) return { status: "invalid", field: "contextWindow" };
    settings.contextWindow = contextWindow;
  }
  if (fields.maxTokens.trim()) {
    const maxTokens = parseModelMaxTokens(fields.maxTokens.trim());
    if (maxTokens === undefined) return { status: "invalid", field: "maxTokens" };
    settings.maxTokens = maxTokens;
  }
  const defaults = modelSettingsDefaults(provider, entry);
  if (
    (settings.maxTokens !== undefined || settings.contextWindow !== undefined) &&
    !modelOutputLeavesInputRoom(
      settings.maxTokens ?? defaults.maxTokens,
      settings.contextWindow ?? defaults.contextWindow,
    )
  )
    return { status: "invalid", field: "outputRoom" };
  if (modelCapabilitiesConfigurable(provider, entry)) {
    settings.images = fields.images;
    settings.reasoning = fields.reasoning;
    if (fields.imageGeneration) {
      const parsed = ImageGenerationProtocolSchema.safeParse(fields.imageGeneration);
      if (parsed.success) settings.imageGeneration = parsed.data;
    }
  }
  // A subscription's reported capability can change without editing its saved image limit.
  if (
    (fields.images || canonicalPiProviderId(provider) === "openai-codex") &&
    fields.maxImagesPerPrompt.trim()
  ) {
    const maxImagesPerPrompt = parseModelMaxImagesPerPrompt(fields.maxImagesPerPrompt.trim());
    if (maxImagesPerPrompt === undefined) return { status: "invalid", field: "maxImagesPerPrompt" };
    settings.maxImagesPerPrompt = maxImagesPerPrompt;
  }
  return { status: "ready", settings };
}

export type SameProviderBackupWarning = {
  provider: string;
  alternateProviders: string[];
};

function failoverPoolKey(provider: string, credentialId?: string | null): string {
  const canonical = canonicalPiProviderId(provider.trim());
  if (canonical === OPENAI_COMPATIBLE_PROVIDER_ID && credentialId) {
    return `${canonical}:${credentialId}`;
  }
  return canonical;
}

/**
 * Returns a warning when every connected backup model shares the same failover pool as the
 * default model (so hitting that provider's quota or rate limit stops both primary and backup),
 * along with any other connected providers available as cross-provider fallbacks.
 */
export function sameProviderBackupWarning(input: {
  defaultProvider?: string | null;
  defaultCredentialId?: string | null;
  backups: readonly { provider: string; modelId: string; modelCredentialId?: string | null }[];
  connectedOptions: readonly {
    provider: string;
    modelId: string;
    providerName?: string;
    modelCredentialId?: string | null;
  }[];
}): SameProviderBackupWarning | null {
  const rawDefault = input.defaultProvider?.trim();
  if (!rawDefault || input.backups.length === 0) return null;
  const defaultKey = failoverPoolKey(rawDefault, input.defaultCredentialId);
  const connectedBackups = input.backups.filter((backup) =>
    input.connectedOptions.some(
      (option) =>
        canonicalPiProviderId(option.provider) === canonicalPiProviderId(backup.provider) &&
        option.modelId === backup.modelId &&
        (backup.modelCredentialId == null ||
          (option.modelCredentialId ?? null) === backup.modelCredentialId),
    ),
  );
  if (connectedBackups.length === 0) return null;
  if (
    connectedBackups.some(
      (backup) => failoverPoolKey(backup.provider, backup.modelCredentialId) !== defaultKey,
    )
  ) {
    return null;
  }
  const alternateProviders: string[] = [];
  const seenAlternatePools = new Set<string>();
  for (const option of input.connectedOptions) {
    const poolKey = failoverPoolKey(option.provider, option.modelCredentialId);
    if (poolKey === defaultKey || seenAlternatePools.has(poolKey)) continue;
    seenAlternatePools.add(poolKey);
    const label = option.providerName?.trim() || option.provider;
    if (!alternateProviders.includes(label)) alternateProviders.push(label);
  }
  return {
    provider: canonicalPiProviderId(rawDefault),
    alternateProviders,
  };
}
