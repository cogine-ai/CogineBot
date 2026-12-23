import { getBuiltinImageModels } from "@earendil-works/pi-ai/providers/all";
import type {
  ImageGenerationProtocol,
  ImageModelChoice,
  ImageModelOption,
  ModelCredential,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  modelConnectionChoiceLabels,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { credentialModelSettings } from "@rakazo/core";
import type { StoredModelSecret } from "../pi-oauth.js";

export type ImageDriverKind = "openrouter" | "google" | "openai" | "openai-compatible";

export interface ResolvedImageTarget {
  driver: ImageDriverKind;
  provider: string;
  modelId: string;
  modelCredentialId: string | null;
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  compatibleProtocol?: ImageGenerationProtocol;
  costOwner?: "user" | "deployment";
  authorize?: () => Promise<void>;
}

export const DEFAULT_GOOGLE_IMAGE_MODEL = "gemini-2.5-flash-image";
export const DEFAULT_OPENROUTER_IMAGE_MODEL = "google/gemini-3.1-flash-image";
export const DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-2";

export const CURATED_GOOGLE_IMAGE_MODELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image (Nano Banana)" },
  { id: "gemini-3.1-flash-lite-image", label: "Gemini 3.1 Flash Lite Image" },
  { id: "gemini-3-pro-image", label: "Gemini 3 Pro Image (Nano Banana Pro)" },
];

export const CURATED_OPENAI_IMAGE_MODELS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "gpt-image-2", label: "GPT Image 2" },
  { id: "gpt-image-2.6-sunburst", label: "GPT Image 2.6 Sunburst" },
  { id: "gpt-image-2.6-flare", label: "GPT Image 2.6 Flare" },
  { id: "gpt-image-2.5-sunburst", label: "GPT Image 2.5 Sunburst" },
  { id: "gpt-image-2.5-flare", label: "GPT Image 2.5 Flare" },
  { id: "gpt-image-1", label: "GPT Image 1" },
];

const CURATED_OPENROUTER_IMAGE_MODEL_IDS: readonly string[] = [
  "google/gemini-3.1-flash-image",
  "google/gemini-2.5-flash-image",
  "google/gemini-3-pro-image",
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-sunburst",
  "openai/gpt-image-2.5-flare",
  "black-forest-labs/flux-3-image",
  "black-forest-labs/flux.2-pro",
  "bytedance-seed/seedream-5-0-pro",
  "qwen/qwen-image-3",
  "recraft/recraft-v4.1",
];

function providerDisplayName(provider: string): string {
  const canonical = canonicalPiProviderId(provider);
  if (canonical === "google") return "Google Gemini";
  if (canonical === "openai") return "OpenAI";
  if (canonical === "openrouter") return "OpenRouter";
  if (canonical === OPENAI_COMPATIBLE_PROVIDER_ID) return "OpenAI-Compatible";
  return provider;
}

export function listOpenRouterImageCatalog(): Array<{ id: string; label: string }> {
  const builtin = getBuiltinImageModels("openrouter");
  const byId = new Map(builtin.map((model) => [model.id, model.name || model.id]));
  const ordered: Array<{ id: string; label: string }> = [];
  for (const id of CURATED_OPENROUTER_IMAGE_MODEL_IDS) {
    ordered.push({ id, label: byId.get(id) ?? id });
    byId.delete(id);
  }
  for (const [id, label] of byId.entries()) {
    ordered.push({ id, label });
  }
  return ordered;
}

function isKnownImageModelForProvider(provider: string, modelId: string): boolean {
  const canonical = canonicalPiProviderId(provider);
  if (canonical === "google") {
    return (
      CURATED_GOOGLE_IMAGE_MODELS.some((m) => m.id === modelId) ||
      /(?:^|[-/])(imagen|.*-image)(?:[-/]|$)/i.test(modelId)
    );
  }
  if (canonical === "openai") {
    return (
      CURATED_OPENAI_IMAGE_MODELS.some((m) => m.id === modelId) ||
      /^(?:gpt-image|gpt-5.*image|dall-e)/i.test(modelId)
    );
  }
  if (canonical === "openrouter") {
    return getBuiltinImageModels("openrouter").some((m) => m.id === modelId);
  }
  return false;
}

/**
 * List every valid image model option across a user's saved credentials for Settings -> Models.
 * Excludes OAuth subscription connections (such as ChatGPT Plus/Pro OAuth) that cannot invoke
 * image generation endpoints.
 */
export function listImageModelOptionsForCredentials(
  credentials: readonly ModelCredential[],
): ImageModelOption[] {
  const options: ImageModelOption[] = [];
  const connectionLabels = modelConnectionChoiceLabels(credentials);
  for (const credential of credentials) {
    const revision = credential.connectionRevision;
    if (!revision) continue;
    const provider = canonicalPiProviderId(credential.provider);
    if (provider !== OPENAI_COMPATIBLE_PROVIDER_ID && !credential.hasKey) continue;
    if (
      provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
      credential.authKind !== "openai_compatible" &&
      !credential.baseUrl?.trim()
    ) {
      continue;
    }
    const connectionLabel = connectionLabels.get(credential.id) ?? credential.label;

    if (provider === "openai") {
      if (credential.authKind && credential.authKind !== "api_key") continue;
      for (const model of CURATED_OPENAI_IMAGE_MODELS) {
        options.push({
          provider: credential.provider,
          providerName: providerDisplayName(provider),
          modelId: model.id,
          modelLabel: model.label,
          credentialId: credential.id,
          connectionLabel,
          revision,
        });
      }
      continue;
    }

    if (provider === "google") {
      if (credential.authKind && credential.authKind !== "api_key") continue;
      for (const model of CURATED_GOOGLE_IMAGE_MODELS) {
        options.push({
          provider: credential.provider,
          providerName: providerDisplayName(provider),
          modelId: model.id,
          modelLabel: model.label,
          credentialId: credential.id,
          connectionLabel,
          revision,
        });
      }
      continue;
    }

    if (provider === "openrouter") {
      if (credential.authKind && credential.authKind !== "api_key") continue;
      for (const model of listOpenRouterImageCatalog()) {
        options.push({
          provider: credential.provider,
          providerName: providerDisplayName(provider),
          modelId: model.id,
          modelLabel: model.label,
          credentialId: credential.id,
          connectionLabel,
          revision,
        });
      }
      continue;
    }

    if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
      const candidateIds = new Set<string>([
        ...(credential.modelId ? [credential.modelId.trim()] : []),
        ...(credential.enabledModelIds ?? []).map((id) => id.trim()),
        ...Object.keys(credential.modelSettings ?? {}).map((id) => id.trim()),
      ]);
      for (const modelId of candidateIds) {
        if (!modelId) continue;
        const settings = credentialModelSettings(credential, modelId);
        if (!settings.imageGeneration) continue;
        options.push({
          provider: credential.provider,
          providerName: providerDisplayName(provider),
          modelId,
          modelLabel: modelId,
          credentialId: credential.id,
          connectionLabel,
          revision,
        });
      }
    }
  }
  return options;
}

/**
 * Resolve an image target from a single already-loaded connection (either an explicit
 * cross-connection image preference or the run's own same-source connection).
 */
export function resolveImageTargetFromSecret(input: {
  provider: string;
  requestedModelId?: string | null;
  activeChatModelId?: string | null;
  credentialId: string | null;
  secret?: StoredModelSecret;
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  costOwner?: "user" | "deployment";
  authorize?: () => Promise<void>;
}): ResolvedImageTarget | null {
  const provider = canonicalPiProviderId(input.provider);

  if (provider === "openai") {
    if (input.secret && input.secret.kind !== "api_key") return null;
    const apiKey = input.secret?.kind === "api_key" ? input.secret.key : input.apiKey;
    if (!apiKey?.trim()) return null;
    const modelId =
      input.requestedModelId?.trim() ||
      (input.activeChatModelId && isKnownImageModelForProvider("openai", input.activeChatModelId)
        ? input.activeChatModelId
        : DEFAULT_OPENAI_IMAGE_MODEL);
    return {
      driver: "openai",
      provider: input.provider,
      modelId,
      modelCredentialId: input.credentialId,
      apiKey,
      costOwner: input.costOwner,
      authorize: input.authorize,
    };
  }

  if (provider === "google") {
    if (input.secret && input.secret.kind !== "api_key") return null;
    const apiKey = input.secret?.kind === "api_key" ? input.secret.key : input.apiKey;
    if (!apiKey?.trim()) return null;
    const modelId =
      input.requestedModelId?.trim() ||
      (input.activeChatModelId && isKnownImageModelForProvider("google", input.activeChatModelId)
        ? input.activeChatModelId
        : DEFAULT_GOOGLE_IMAGE_MODEL);
    return {
      driver: "google",
      provider: input.provider,
      modelId,
      modelCredentialId: input.credentialId,
      apiKey,
      costOwner: input.costOwner,
      authorize: input.authorize,
    };
  }

  if (provider === "openrouter") {
    if (input.secret && input.secret.kind !== "api_key") return null;
    const apiKey = input.secret?.kind === "api_key" ? input.secret.key : input.apiKey;
    if (!apiKey?.trim()) return null;
    const modelId =
      input.requestedModelId?.trim() ||
      (input.activeChatModelId &&
      isKnownImageModelForProvider("openrouter", input.activeChatModelId)
        ? input.activeChatModelId
        : DEFAULT_OPENROUTER_IMAGE_MODEL);
    return {
      driver: "openrouter",
      provider: input.provider,
      modelId,
      modelCredentialId: input.credentialId,
      apiKey,
      costOwner: input.costOwner,
      authorize: input.authorize,
    };
  }

  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (input.secret && input.secret.kind !== "openai_compatible") return null;
    const baseUrl =
      input.secret?.kind === "openai_compatible" ? input.secret.baseUrl : input.baseUrl;
    if (!baseUrl?.trim()) return null;
    const apiKey = input.secret?.kind === "openai_compatible" ? input.secret.apiKey : input.apiKey;
    const headers =
      input.secret?.kind === "openai_compatible" ? input.secret.headers : input.headers;
    const modelsMap = input.secret?.kind === "openai_compatible" ? (input.secret.models ?? {}) : {};

    if (input.requestedModelId?.trim()) {
      const targetModel = input.requestedModelId.trim();
      const protocol = modelsMap[targetModel]?.imageGeneration;
      if (!protocol) return null;
      return {
        driver: "openai-compatible",
        provider: input.provider,
        modelId: targetModel,
        modelCredentialId: input.credentialId,
        apiKey,
        baseUrl,
        headers,
        compatibleProtocol: protocol,
        costOwner: input.costOwner,
        authorize: input.authorize,
      };
    }

    // Same-connection zero-config: check if the active chat model or another model on this
    // same compatible connection has imageGeneration enabled.
    const activeId = input.activeChatModelId?.trim();
    if (activeId && modelsMap[activeId]?.imageGeneration) {
      return {
        driver: "openai-compatible",
        provider: input.provider,
        modelId: activeId,
        modelCredentialId: input.credentialId,
        apiKey,
        baseUrl,
        headers,
        compatibleProtocol: modelsMap[activeId].imageGeneration,
        costOwner: input.costOwner,
        authorize: input.authorize,
      };
    }
    const firstConfigured = Object.entries(modelsMap).find(
      ([, settings]) => settings?.imageGeneration !== undefined,
    );
    if (firstConfigured?.[1]?.imageGeneration) {
      return {
        driver: "openai-compatible",
        provider: input.provider,
        modelId: firstConfigured[0],
        modelCredentialId: input.credentialId,
        apiKey,
        baseUrl,
        headers,
        compatibleProtocol: firstConfigured[1].imageGeneration,
        costOwner: input.costOwner,
        authorize: input.authorize,
      };
    }
  }

  return null;
}

export function validateExplicitImageChoice(
  choice: ImageModelChoice,
  options: readonly ImageModelOption[],
): ImageModelOption | undefined {
  return options.find(
    (option) =>
      option.credentialId === choice.modelCredentialId &&
      canonicalPiProviderId(option.provider) === canonicalPiProviderId(choice.provider) &&
      option.modelId === choice.modelId,
  );
}
