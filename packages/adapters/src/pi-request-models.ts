import type {
  Api,
  Model,
  Models,
  ModelThinkingLevel,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { canonicalPiProviderId, ThinkingLevelSchema, usableModelId } from "@rakazo/contracts";
import {
  CHATGPT_PLAN_PROVIDER_ID,
  readChatGPTPlanModels,
  registerChatGPTPlanRuntime,
} from "./chatgpt-plan-provider.js";
import { DEFAULT_OPENROUTER_MODEL_ID } from "./deployment-model.js";
import {
  canResolveConfiguredOpenRouterModel,
  catalogModelWithOpenRouterFallback,
} from "./model-vision.js";
import { PiRuntimeCredentialStore, toOAuthCredential } from "./pi-credentials.js";
import { supplementPiModels } from "./pi-current-models.js";
import {
  codexDirectoryModel,
  liveModelSibling,
  providerCatalogModel,
  withLiveImageInput,
  withModelCapabilities,
} from "./pi-live-model.js";
import { registerLocalProvider } from "./pi-local-provider.js";
import { applyPiModelCompatibility } from "./pi-model-compat.js";
import { CHATGPT_OAUTH_PROVIDER, loadProviderOAuth } from "./pi-oauth.js";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  registerOpenAiCompatibleCatalog,
  registerOpenAiCompatibleRuntime,
} from "./pi-openai-compatible-provider.js";
import { isOpenCodeOAuthProvider, withOpenCodeOAuth } from "./pi-opencode-oauth.js";
import {
  operatorMaxTokens,
  REASONING_MODEL_MAX_TOKENS,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";

// Built on first use, not at module load: entry points call loadRootEnv() after
// their imports, and ESM hoists those imports, so module-level env reads here
// would run before .env is loaded and miss the local provider entirely.
let catalogModelsCache: Models | undefined;

function catalogModels(): Models {
  catalogModelsCache ??= registerOpenAiCompatibleCatalog(
    registerLocalProvider(applyPiModelCompatibility(supplementPiModels(builtinModels()))),
  );
  return catalogModelsCache;
}

// Reasoning-capable models must not start at "off": for OpenRouter, pi-ai maps
// that to reasoning.effort "none", which 400s on endpoints that mandate
// reasoning (e.g. google/gemini-3.7-flash). Keep a real level when model.reasoning
// is set; plain models stay off.
const REASONING_MODEL_THINKING_LEVEL: ModelThinkingLevel = "medium";

export function thinkingLevelFor(
  model: Model<Api>,
  preferred?: ModelThinkingLevel | null,
): ModelThinkingLevel {
  if (!model.reasoning) return "off";
  if (preferred) return clampThinkingLevel(model, preferred);
  return clampThinkingLevel(model, REASONING_MODEL_THINKING_LEVEL);
}

function configuredOpenRouterModel(
  id: string,
  contextWindow = 16_384,
): Model<"openai-completions"> {
  // A configured model can intentionally be newer than Pi's static catalog. Keep
  // pricing conservative, but enable reasoning: unknown OpenRouter endpoints
  // (e.g. gemini-3.7-flash before the snapshot catches up) often mandate it, and
  // thinkingLevel "off" becomes effort "none" which those endpoints reject.
  // Reserve half the conservative fallback window for input. A model card's
  // configured limits override this placeholder below.
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(REASONING_MODEL_MAX_TOKENS, Math.max(1, Math.floor(contextWindow / 2))),
  };
}

export function resolveRuntimeModel(modelConfig: AgentRunRequest["model"]): {
  provider: string;
  modelId: string;
  models: Models;
  model: Model<Api> | undefined;
  apiKey: string | undefined;
  /** Live credential store; OAuth refreshes swap the credential mid-run. */
  credentials: PiRuntimeCredentialStore | undefined;
} {
  const provider =
    modelConfig.provider === "scripted"
      ? "openrouter"
      : canonicalPiProviderId(modelConfig.provider);
  const envDefaultModel = process.env.PI_DEFAULT_MODEL?.trim();
  const requestedId =
    modelConfig.id === "scripted" ? envDefaultModel || DEFAULT_OPENROUTER_MODEL_ID : modelConfig.id;
  const modelId = usableModelId(requestedId) ?? "";
  const credentials = credentialStoreForRequest({ model: modelConfig }, provider);
  const models = modelsForRequest({ model: modelConfig }, provider, credentials);
  let model = catalogModelWithOpenRouterFallback(models, provider, modelId);
  const listed = model !== undefined;
  const discovered =
    !model && provider === CHATGPT_OAUTH_PROVIDER && modelConfig.oauth
      ? codexDirectoryModel(modelId)
      : !model && modelConfig.providerCatalogModel && modelConfig.apiKey && !modelConfig.oauth
        ? providerCatalogModel(provider, modelId, models)
        : undefined;
  model ??= discovered;
  if (
    !model &&
    provider === "openrouter" &&
    canResolveConfiguredOpenRouterModel(modelId, modelConfig.contextWindow)
  ) {
    model = configuredOpenRouterModel(modelId, modelConfig.contextWindow);
  }
  if (provider === CHATGPT_OAUTH_PROVIDER) {
    if (!modelConfig.oauth) model ??= liveModelSibling(models, provider, modelId);
    if (model) model = withLiveImageInput(model, modelConfig.acceptsImages);
  }
  if (
    model &&
    !listed &&
    !discovered &&
    provider !== OPENAI_COMPATIBLE_PROVIDER_ID &&
    provider !== CHATGPT_PLAN_PROVIDER_ID
  )
    model = withModelCapabilities(model, modelConfig);
  if (model && (modelConfig.contextWindow !== undefined || modelConfig.maxTokens !== undefined)) {
    model = {
      ...model,
      ...(modelConfig.contextWindow !== undefined
        ? { contextWindow: modelConfig.contextWindow }
        : {}),
      ...(modelConfig.maxTokens !== undefined ? { maxTokens: modelConfig.maxTokens } : {}),
    };
  }
  const supported = modelConfig.supportedThinkingLevels;
  if (model && supported?.length) {
    const thinkingLevelMap: ThinkingLevelMap = {};
    for (const level of ThinkingLevelSchema.options)
      thinkingLevelMap[level] = supported.includes(level) ? level : null;
    model = { ...model, reasoning: true, thinkingLevelMap };
  }
  const apiKey = modelConfig.oauth ? undefined : modelConfig.apiKey;
  return { provider, modelId, models, model, apiKey, credentials };
}

function credentialStoreForRequest(
  request: Pick<AgentRunRequest, "model">,
  provider: string,
): PiRuntimeCredentialStore | undefined {
  const oauth = request.model.oauth;
  if (!oauth) return undefined;
  const persist = oauth.persist;
  return new PiRuntimeCredentialStore(
    provider,
    toOAuthCredential(oauth.credential),
    persist ? (next) => persist(next) : undefined,
    oauth.retire,
    oauth.synchronize,
    oauth.refresh,
  );
}

export function modelsForRequest(
  request: Pick<AgentRunRequest, "model">,
  provider: string,
  credentials?: PiRuntimeCredentialStore,
): Models {
  const store = credentials ?? credentialStoreForRequest(request, provider);
  if (provider === CHATGPT_PLAN_PROVIDER_ID) {
    const oauth = loadProviderOAuth(CHATGPT_PLAN_PROVIDER_ID);
    const models = registerOpenAiCompatibleCatalog(
      registerLocalProvider(
        applyPiModelCompatibility(supplementPiModels(builtinModels({ credentials: store }))),
      ),
    );
    return registerChatGPTPlanRuntime(models, {
      models: store ? readChatGPTPlanModels(request.model.oauth?.credential) : [],
      ...(oauth ? { auth: { oauth } } : {}),
    });
  }
  if (store) {
    const models = registerOpenAiCompatibleCatalog(
      registerLocalProvider(
        applyPiModelCompatibility(supplementPiModels(builtinModels({ credentials: store }))),
      ),
    );
    return isOpenCodeOAuthProvider(provider) ? withOpenCodeOAuth(models) : models;
  }
  if (
    provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    request.model.baseUrl &&
    request.model.id.trim()
  ) {
    const models = registerOpenAiCompatibleCatalog(
      registerLocalProvider(applyPiModelCompatibility(supplementPiModels(builtinModels()))),
    );
    return registerOpenAiCompatibleRuntime(models, {
      modelId: request.model.id,
      baseUrl: request.model.baseUrl,
      reasoning: request.model.reasoning,
      acceptsImages: request.model.acceptsImages,
      maxTokens: request.model.maxTokens,
      contextWindow: request.model.contextWindow,
      apiProtocol: request.model.apiProtocol,
      headers: request.model.headers,
    });
  }
  return catalogModels();
}

/** Stable OpenCode affinity id for a bot conversation (and optional nested agent). */
export function conversationSessionId(threadId: string, botId: string, agentId?: string): string {
  return agentId ? `${threadId}:${botId}:${agentId}` : `${threadId}:${botId}`;
}

export function modelForCompletion(model: Model<Api>, configuredMaxTokens?: number): Model<Api> {
  const maxTokens = resolveCompletionMaxTokens(
    model.maxTokens,
    configuredMaxTokens,
    undefined,
    model.reasoning,
    model.contextWindow,
    operatorMaxTokens(model),
  );
  if (maxTokens === model.maxTokens) return model;
  return { ...model, maxTokens };
}

export function cardOutputCeiling(model: Model<Api>): number | undefined {
  return model.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? undefined : model.maxTokens;
}

export interface RuntimeModelTarget {
  config: AgentRunRequest["model"];
  models: Models;
  model: Model<Api>;
  cardMaxTokens?: number;
  apiKey?: string;
  credentials?: PiRuntimeCredentialStore;
  providerContextWindow?: number;
  quotaBackup?: true;
}
