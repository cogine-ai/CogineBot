import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { ModelCatalogProbeResult, ModelConnectResult } from "@rakazo/contracts";
import {
  CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
  cloudflareGatewayRouting,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  type IntegrationSetupState,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  openAiCompatibleConnectReady,
  openAiCompatibleProbeSuccessMessage,
  parseModelContextWindow,
  parseModelMaxImagesPerPrompt,
  parseModelMaxTokens,
  type ThinkingLevel,
} from "@rakazo/contracts";
import {
  COMPATIBLE_THINKING_LEVELS,
  clampCatalogThinkingLevel,
  createModelProbe,
  initialModelProbeState,
  modelConnectChecksInference,
  modelConnectInferenceRejection,
  pickCatalogModelId,
  withDraftCatalogModels,
} from "@rakazo/core";
import {
  Button,
  Input,
  Label,
  ModelThinkingOptions,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@rakazo/ui-web";
import { LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Shimmer } from "../components/ai/primitives";
import {
  ModelPreflightFeedback,
  modelPreflightTestingLabel,
} from "../components/ModelConnectionPreflightNotice";
import { useCopyText } from "../lib/copy-text";
import type { ModelCatalogEntry } from "../lib/model-auth";
import { thinkingLevelLabel } from "../lib/model-catalog";
import type { ModelPreflightFailure } from "../lib/model-connection-preflight";
import {
  classifyModelConnectionFailure,
  loadStoredModelAuth,
  modelInferenceTestMessage,
  modelPreflightSuccessMessage,
  runModelConnectionPreflight,
  unavailableSelectedModel,
} from "../lib/model-connection-preflight";
import { currentSpaceSelectionGeneration, rpc, rpcRecoveryScopeKey } from "../lib/rpc";
import { useModelOAuthSignIn } from "../lib/use-model-oauth-signin";
import { errorText } from "../lib/user-error";
import { FirstRunPane, useFirstRunView } from "./first-run-panel";
import { FirstRunT3 } from "./first-run-t3";
import { ModelPicker } from "./model-picker";

const CUSTOM_MODEL_OPTION = "__rakazo_custom_model__";
const DEFAULT_THINKING_LEVEL_OPTION = "__rakazo_default_thinking__";
const FIRST_BOT_NAME = "Chief";
const FIRST_BOT_SPAWN_KEY = "onboarding:first";
const FIRST_BOT_LOCK = "rakazo:onboarding-first-bot";

/** Survives StrictMode remounts; concurrent first-bot creates share one in-flight attempt. */
let firstBotEnsure: Promise<{ id: string }> | null = null;

function findFirstBot(
  bots: Array<{ id: string; name: string; spawnKey: string | null }>,
): { id: string } | undefined {
  const bySpawnKey = bots.find((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY);
  if (bySpawnKey) return { id: bySpawnKey.id };
  // Legacy first-run Chief created before spawnKey was set.
  const byName = bots.find((bot) => bot.name === FIRST_BOT_NAME);
  return byName ? { id: byName.id } : undefined;
}

async function createOrReuseFirstBot(): Promise<{ id: string }> {
  const existing = await rpc.bots.list();
  const reuse = findFirstBot(existing);
  if (reuse) return reuse;
  try {
    const created = await rpc.bots.create({
      name: FIRST_BOT_NAME,
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      spawnKey: FIRST_BOT_SPAWN_KEY,
    });
    return { id: created.id };
  } catch (error) {
    // Another tab won the unique (spaceId, spawnKey) race; reuse that bot only.
    const afterConflict = await rpc.bots.list();
    const winner = afterConflict.find((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY);
    if (winner) return { id: winner.id };
    throw error;
  }
}

async function withFirstBotLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) return run();
  return locks.request(FIRST_BOT_LOCK, run);
}

async function ensureFirstBot(): Promise<{ id: string }> {
  if (firstBotEnsure) return firstBotEnsure;
  // Web Lock serializes cross-tab creates; module promise covers same-tab StrictMode.
  // spawnKey makes create idempotent when locks are unavailable.
  // Clear after settle so a later empty-space visit re-lists instead of reusing a deleted id.
  firstBotEnsure = withFirstBotLock(createOrReuseFirstBot).finally(() => {
    firstBotEnsure = null;
  });
  return firstBotEnsure;
}

function providerLabel(entry: ModelCatalogEntry): string {
  return entry.provider === "openai-codex" ? "ChatGPT" : (entry.providerName ?? entry.provider);
}

export function OnboardingPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const fieldId = useId();
  const [nextStep, setStep] = useState<"loading" | "model" | "integrations" | "bot">("loading");
  const { view: step, leaving } = useFirstRunView(nextStep, (current) => current !== "loading");
  const [postModelStep, setPostModelStep] = useState<"integrations" | "bot">("integrations");
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [integrationSetup, setIntegrationSetup] = useState<IntegrationSetupState | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [provider, setProvider] = useState("openrouter");
  const [modelId, setModelId] = useState("");
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;
  const explicitModelChoice = useRef(false);
  const [apiKey, setApiKey] = useState("");
  const [draftDirectory, setDraftDirectory] = useState<{
    ids: string[];
    retainedId?: string;
    scopeKey: string;
  }>();
  const directoryScope = rpcRecoveryScopeKey();
  const [accountId, setAccountId] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [manualModelId, setManualModelId] = useState(false);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(null);
  const [maxTokens, setMaxTokens] = useState(String(DEFAULT_MODEL_MAX_TOKENS));
  const [contextWindow, setContextWindow] = useState(String(DEFAULT_MODEL_CONTEXT_WINDOW));
  const [supportsImages, setSupportsImages] = useState(false);
  const [maxImagesPerPrompt, setMaxImagesPerPrompt] = useState("");
  const [{ models: probeModels, probing }, setProbe] = useState(initialModelProbeState);
  const [modelProbe] = useState(() => createModelProbe(setProbe));
  const resetOpenAiCompatibleProbe = modelProbe.reset;
  const createStartedRef = useRef(false);
  const deploymentDefaultModelRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const connectAttempt = useRef<AbortController | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectionWarning, setConnectionWarning] = useState<string | null>(null);
  const [preflightTesting, setPreflightTesting] = useState(false);
  const [preflightTarget, setPreflightTarget] = useState<
    "api-key" | "sign-in" | "compatible" | null
  >(null);
  const [preflightSuccess, setPreflightSuccess] = useState<string | null>(null);
  const [preflightFailure, setPreflightFailure] = useState<ModelPreflightFailure | null>(null);
  const preflightRevisionRef = useRef(0);
  const [codeCopied, copyOAuthCode] = useCopyText();

  const {
    oauth,
    pasteCode,
    setPasteCode,
    oauthPending,
    popupBlocked,
    cancelOAuthAttempt,
    startSubscriptionSignIn,
    submitOAuthCode,
  } = useModelOAuthSignIn({
    onClearError: () => setError(null),
    onError: setError,
    onFinished: () => setStep(postModelStep),
  });

  useEffect(() => {
    let active = true;
    setError(null);
    void Promise.all([
      rpc.me(),
      rpc.models.list().catch(() => []),
      rpc.integrationSetup.get().catch(() => null),
      rpc.spaces.list(),
    ])
      .then(([me, models, integrations, navigation]) => {
        if (!active) return;
        setIntegrationSetup(integrations);
        setCatalog(models);
        deploymentDefaultModelRef.current = me.defaultModel;
        const preferred =
          models.find(
            (entry) => entry.provider === me.defaultProvider && entry.id === me.defaultModel,
          ) ??
          models.find((entry) => entry.provider === me.defaultProvider) ??
          models[0];
        if (preferred) {
          setProvider(preferred.provider);
          setModelId(preferred.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? "" : preferred.id);
        }
        // Shell also uses this route to create the Chief for a later Space.
        const next = navigation.spaces.some((space) => space.hasContent) ? "bot" : "integrations";
        setPostModelStep(next);
        setStep(me.needsModel && next === "integrations" ? "model" : next);
      })
      .catch((error) => {
        if (active) setError(errorText(error, t`Could not load onboarding`));
      });
    return () => {
      active = false;
      connectAttempt.current?.abort();
      modelProbe.invalidate();
    };
  }, [setupAttempt, t]);

  const providers = useMemo(() => {
    const seen = new Map<string, ModelCatalogEntry>();
    for (const entry of catalog) {
      if (!seen.has(entry.provider)) seen.set(entry.provider, entry);
    }
    return [...seen.values()];
  }, [catalog]);

  const modelsForProvider = useMemo(() => {
    const directory =
      apiKey.trim() && draftDirectory?.scopeKey === directoryScope ? draftDirectory : undefined;
    return withDraftCatalogModels(
      catalog,
      provider,
      directory?.ids ?? [],
      directory?.retainedId === modelId ? modelId : undefined,
    ).filter((entry) => entry.provider === provider);
  }, [apiKey, catalog, directoryScope, draftDirectory, modelId, provider]);

  const selected = modelsForProvider.find((entry) => entry.id === modelId) ?? modelsForProvider[0];
  const unconfirmedDraft = selected?.draftCatalogModel === "unconfirmed";
  const isOpenAiCompatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const isCloudflareGateway = provider === CLOUDFLARE_AI_GATEWAY_PROVIDER_ID;
  const cloudflareRoutingReady =
    !isCloudflareGateway || cloudflareGatewayRouting({ accountId, gatewayId }) !== undefined;
  // Effort levels for the staged catalog model — "off" stays out, matching the
  // model settings and per-bot Thinking pickers.
  const catalogThinkingLevels =
    !isOpenAiCompatible && selected
      ? (selected.thinkingLevels ?? []).filter((level) => level !== "off")
      : [];
  const subscriptionSignIn = selected?.signIn !== undefined;
  const acceptsKey = selected?.auth !== "oauth";
  const verifyInference = selected?.id === modelId && modelConnectChecksInference(selected, apiKey);
  const showsUsageNotice = Boolean(oauth || (acceptsKey && selected?.inferenceProbe));
  const signInLabel = selected?.oauthLabel ?? t`Sign in`;
  const openAiCompatibleReady = openAiCompatibleConnectReady({
    baseUrl,
    modelId,
  });
  const canSaveModel = Boolean(
    selected &&
      modelId.trim() &&
      !unconfirmedDraft &&
      !oauthPending &&
      cloudflareRoutingReady &&
      (isOpenAiCompatible
        ? openAiCompatibleReady
        : selected.id === modelId && acceptsKey && apiKey.trim()),
  );
  const otherModelLabel = t`Other model…`;
  // Base UI Select.Value only resolves labels when Root gets `items`.
  const providerItems = useMemo(
    () => providers.map((entry) => ({ ...entry, id: entry.provider, label: providerLabel(entry) })),
    [providers],
  );
  const modelItems = useMemo(
    () => modelsForProvider.map((entry) => ({ value: entry.id, label: entry.label })),
    [modelsForProvider],
  );
  const thinkingLevelItems = useMemo(
    () => [
      {
        value: DEFAULT_THINKING_LEVEL_OPTION,
        label: t`Default (${thinkingLevelLabel("medium")})`,
      },
      ...catalogThinkingLevels.map((level) => ({ value: level, label: thinkingLevelLabel(level) })),
    ],
    [catalogThinkingLevels, t],
  );
  const probeModelItems = useMemo(
    () => [
      ...probeModels.map((id) => ({ value: id, label: id })),
      { value: CUSTOM_MODEL_OPTION, label: otherModelLabel },
    ],
    [otherModelLabel, probeModels],
  );

  function invalidatePreflight() {
    connectAttempt.current?.abort();
    preflightRevisionRef.current += 1;
    setPreflightTesting(false);
    setPreflightTarget(null);
    setPreflightSuccess(null);
    setPreflightFailure(null);
  }

  function updateBaseUrl(nextBaseUrl: string) {
    setBaseUrl(nextBaseUrl);
    // Keep Other model… mode across URL edits; only provider change clears it.
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  function updateApiKey(nextApiKey: string) {
    if (nextApiKey.trim() !== apiKey.trim()) {
      setDraftDirectory(undefined);
      if (selected?.draftCatalogModel)
        setModelId(pickCatalogModelId(catalog, provider, deploymentDefaultModelRef.current));
    }
    setApiKey(nextApiKey);
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
  }

  function selectProvider(nextProvider: string) {
    if (nextProvider === provider) return;
    cancelOAuthAttempt();
    explicitModelChoice.current = false;
    setProvider(nextProvider);
    setApiKey("");
    setDraftDirectory(undefined);
    setAccountId("");
    setGatewayId("");
    setModelId(
      nextProvider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? ""
        : pickCatalogModelId(catalog, nextProvider, deploymentDefaultModelRef.current),
    );
    setBaseUrl("");
    setReasoning(false);
    setThinkingLevel(null);
    setManualModelId(false);
    setSupportsImages(false);
    setMaxTokens(String(DEFAULT_MODEL_MAX_TOKENS));
    setContextWindow(String(DEFAULT_MODEL_CONTEXT_WINDOW));
    setMaxImagesPerPrompt("");
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  function preflightStillCurrent(revision: number): boolean {
    return revision === preflightRevisionRef.current;
  }

  async function probeServerModels() {
    if (!baseUrl.trim()) return;
    const revision = preflightRevisionRef.current;
    setError(null);
    setNotice(null);
    setPreflightSuccess(null);
    setPreflightFailure(null);
    setPreflightTarget("compatible");
    await modelProbe.probe({
      baseUrl,
      apiKey,
      request: rpc.models.probeOpenAiCompatible,
      onSuccess: (models) => {
        if (!preflightStillCurrent(revision)) return;
        const trimmed = modelIdRef.current.trim();
        const next = trimmed || models[0] || "";
        if (next !== trimmed) setThinkingLevel(null);
        // Stay in manual entry across re-probes so a typed id that matches a
        // discovered model cannot yank the freeform field back to the Select.
        setManualModelId(
          (wasManual) => wasManual || (Boolean(trimmed) && !models.includes(trimmed)),
        );
        setModelId(next);
        const unavailable = unavailableSelectedModel(trimmed, models);
        if (unavailable) {
          setPreflightFailure(unavailable);
          setNotice(null);
          return;
        }
        setPreflightTarget(null);
        setPreflightFailure(null);
        setNotice(openAiCompatibleProbeSuccessMessage(models.length));
      },
      onError: (err) => {
        if (!preflightStillCurrent(revision)) return;
        setPreflightFailure(classifyModelConnectionFailure(err, { modelId }));
        setNotice(null);
      },
    });
  }

  async function testApiKeyConnection() {
    if (!selected?.catalogProbe || directoryScope !== rpcRecoveryScopeKey()) return;
    const revision = preflightRevisionRef.current;
    const scopeKey = directoryScope;
    setPreflightTarget("api-key");
    setPreflightTesting(true);
    setPreflightSuccess(null);
    setPreflightFailure(null);
    setError(null);
    setNotice(null);
    let directory: ModelCatalogProbeResult | undefined;
    const result = await runModelConnectionPreflight({
      authKind: "api-key",
      provider: selected.provider,
      apiKey,
      modelId: selected.id,
      catalogProbe: true,
      probeCatalog: async (input) => {
        directory = await rpc.models.probeCatalog(input, {
          context: {
            isCurrent: () => preflightStillCurrent(revision) && scopeKey === rpcRecoveryScopeKey(),
          },
        });
        return directory;
      },
    });
    if (!preflightStillCurrent(revision)) return;
    setPreflightTesting(false);
    if (scopeKey !== rpcRecoveryScopeKey()) return;
    if (directory)
      setDraftDirectory({
        ids: directory.draftModelIds ?? [],
        retainedId: selected.draftCatalogModel ? selected.id : undefined,
        scopeKey,
      });
    if (result.ok) {
      setPreflightSuccess(modelPreflightSuccessMessage(result.discoveredModels.length));
      return;
    }
    setPreflightFailure(
      result.failure.outcome === "unauthorized"
        ? {
            ...result.failure,
            message: modelInferenceTestMessage("auth"),
            nextAction: t`Copy a new key from your ${providerLabel(selected)} dashboard and paste it here.`,
          }
        : result.failure,
    );
  }

  async function testOAuthConnection() {
    if (!selected) return;
    const revision = preflightRevisionRef.current;
    setPreflightTarget("sign-in");
    setPreflightTesting(true);
    setPreflightSuccess(null);
    setPreflightFailure(null);
    setError(null);
    setNotice(null);
    const stored = await loadStoredModelAuth(
      selected.provider,
      () => rpc.models.credentials(),
      selected.id,
    );
    if (!preflightStillCurrent(revision)) return;
    const result = await runModelConnectionPreflight({
      authKind: "oauth",
      provider: selected.provider,
      ...stored,
    });
    if (!preflightStillCurrent(revision)) return;
    setPreflightTesting(false);
    if (result.ok) {
      setPreflightSuccess(t`A subscription credential is stored securely.`);
      return;
    }
    setPreflightFailure(result.failure);
  }

  function stagedThinkingLevel(): ThinkingLevel | null {
    return clampCatalogThinkingLevel(
      thinkingLevel,
      isOpenAiCompatible ? (reasoning ? COMPATIBLE_THINKING_LEVELS : []) : selected?.thinkingLevels,
    ) as ThinkingLevel | null;
  }

  async function saveModel() {
    if (!canSaveModel || probing || preflightTesting || connectAttempt.current) return;
    if (directoryScope !== rpcRecoveryScopeKey()) return;
    const controller = new AbortController();
    const spaceGeneration = currentSpaceSelectionGeneration();
    const current = () =>
      !controller.signal.aborted &&
      spaceGeneration === currentSpaceSelectionGeneration() &&
      directoryScope === rpcRecoveryScopeKey();
    connectAttempt.current = controller;
    setConnecting(true);
    setError(null);
    try {
      let connection: ModelConnectResult | undefined;
      if (isOpenAiCompatible) {
        const parsedMaxImagesPerPrompt = parseModelMaxImagesPerPrompt(
          maxImagesPerPrompt,
          supportsImages,
        );
        if (supportsImages && maxImagesPerPrompt.trim() && parsedMaxImagesPerPrompt === undefined) {
          setError(t`Enter a whole number from 1 to 1000 for the image limit.`);
          return;
        }
        const maxImagesPerPromptInput =
          supportsImages && !maxImagesPerPrompt.trim() ? null : parsedMaxImagesPerPrompt;

        const parsedMaxTokens = parseModelMaxTokens(maxTokens);
        if (parsedMaxTokens === undefined) {
          setError(
            t`Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`,
          );
          return;
        }
        const parsedContextWindow = parseModelContextWindow(contextWindow);
        if (parsedContextWindow === undefined) {
          setError(
            t`Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`,
          );
          return;
        }
        connection = await rpc.models.connect(
          {
            provider,
            baseUrl: baseUrl.trim(),
            modelId: modelId.trim(),
            reasoning,
            thinkingLevel: stagedThinkingLevel(),
            maxTokens: parsedMaxTokens,
            contextWindow: parsedContextWindow,
            supportsImages,
            maxImagesPerPrompt: maxImagesPerPromptInput,
            apiKey: apiKey.trim() || undefined,
            label: selected?.providerName ?? provider,
          },
          { signal: controller.signal, context: { isCurrent: current } },
        );
      } else if (apiKey) {
        connection = await rpc.models.connect(
          {
            provider,
            apiKey,
            ...(verifyInference ? { verifyInference: true as const } : {}),
            ...(isCloudflareGateway
              ? { accountId: accountId.trim(), gatewayId: gatewayId.trim() }
              : {}),
            modelId,
            thinkingLevel: stagedThinkingLevel(),
            label: selected?.providerName ?? provider,
          },
          { signal: controller.signal, context: { isCurrent: current } },
        );
      }
      if (!current()) return;
      // Catalog providers keep the staged effort on the saved model preference;
      // openai-compatible already stored its level inside the endpoint config.
      const level = stagedThinkingLevel();
      if (
        connection?.inferenceStatus === undefined &&
        level &&
        !isOpenAiCompatible &&
        modelId &&
        connection?.connectionRevision !== undefined
      ) {
        await rpc.models.setDefault(
          {
            provider,
            modelId,
            modelCredentialId: connection.id,
            expectedRevision: connection.connectionRevision,
            thinkingLevel: level,
          },
          { signal: controller.signal, context: { isCurrent: current } },
        );
      }
      if (!current()) return;
      if (connection?.inferenceStatus && connection.inferenceStatus !== "accepted") {
        setApiKey("");
        setConnectionWarning(
          connection.inferenceStatus === "timeout"
            ? t`The model test timed out.`
            : connection.inferenceStatus === "rate"
              ? t`The provider is rate-limiting requests.`
              : modelInferenceTestMessage(connection.inferenceStatus),
        );
      } else {
        setStep(postModelStep);
      }
    } catch (err) {
      if (current()) {
        const rejected = modelConnectInferenceRejection(err);
        setError(
          rejected ? modelInferenceTestMessage(rejected) : errorText(err, t`Could not save model`),
        );
      }
    } finally {
      connectAttempt.current = null;
      setConnecting(false);
    }
  }

  function beginSelectedSubscriptionSignIn() {
    if (!selected?.id) return;
    void startSubscriptionSignIn({
      provider: selected.provider,
      modelId:
        (selected.provider === "openai-codex" &&
          !explicitModelChoice.current &&
          thinkingLevel === null) ||
        (selected.provider === "chatgpt-plan" && selected.placeholder)
          ? undefined
          : selected.id,
      thinkingLevel: clampCatalogThinkingLevel(
        thinkingLevel,
        selected.thinkingLevels,
      ) as ThinkingLevel | null,
      label: selected.providerName ?? selected.provider,
    });
  }

  async function createFirstBot() {
    if (createStartedRef.current) return;
    createStartedRef.current = true;
    setError(null);
    try {
      const bot = await ensureFirstBot();
      await rpc.onboarding.start({ botId: bot.id }).catch(() => undefined);
      navigate(`/app/${bot.id}`);
    } catch (err) {
      createStartedRef.current = false;
      setError(errorText(err, t`Could not create your bot`));
    }
  }

  useEffect(() => {
    if (step !== "bot") return;
    void createFirstBot();
  }, [step]);

  return (
    <div className="first-run-pane-flow" data-leaving={leaving} inert={leaving}>
      {step === "integrations" ? (
        <FirstRunT3 integrations={integrationSetup} onDone={() => setStep("bot")} />
      ) : (
        <FirstRunPane
          key={step}
          wide={step !== "bot"}
          enter={step !== "loading"}
          step={step === "model" ? 2 : undefined}
          footer={
            step === "model" && !connectionWarning ? (
              <div className="first-run-footer-links" data-align="end">
                <button
                  type="button"
                  disabled={connecting || oauthPending}
                  onClick={() => {
                    cancelOAuthAttempt();
                    resetOpenAiCompatibleProbe();
                    invalidatePreflight();
                    setStep(postModelStep);
                  }}
                >
                  <Trans>Skip</Trans>
                </button>
              </div>
            ) : undefined
          }
        >
          {step === "loading" ? (
            error ? (
              <>
                <p role="alert" className="text-destructive">
                  {error}
                </p>
                <Button className="mt-4" onClick={() => setSetupAttempt((attempt) => attempt + 1)}>
                  <Trans>Try again</Trans>
                </Button>
              </>
            ) : (
              <p className="text-muted-foreground" role="status">
                <Trans>Loading…</Trans>
              </p>
            )
          ) : null}
          {step === "model" && connectionWarning ? (
            <div className="first-run-model-warning">
              <h1 className="text-[32px] font-medium text-foreground">
                <Trans>Connect a model</Trans>
              </h1>
              <p role="status">
                <TriangleAlert size={17} aria-hidden="true" />
                <span>
                  <Trans>Saved.</Trans> {connectionWarning}
                </span>
              </p>
              <Button className="first-run-primary w-full" onClick={() => setStep(postModelStep)}>
                <Trans>Continue</Trans>
              </Button>
            </div>
          ) : null}
          {step === "model" && !connectionWarning ? (
            <div className="first-run-model-form">
              <h1 className="text-[32px] font-medium text-foreground">
                <Trans>Connect a model</Trans>
              </h1>
              <div className="first-run-model-provider">
                <span>
                  <Trans>Provider</Trans>
                </span>
                <div className="first-run-model-control">
                  <ModelPicker
                    options={providerItems}
                    pickingProvider
                    label={t`Provider`}
                    value={provider}
                    disabled={connecting}
                    onChange={selectProvider}
                  />
                </div>
              </div>
              <div className="first-run-model-fields">
                {isOpenAiCompatible ? (
                  <>
                    <label htmlFor={`${fieldId}-base-url`} className="block font-medium">
                      <Trans>Server URL</Trans>
                    </label>
                    <div className="first-run-model-endpoint">
                      <Input
                        id={`${fieldId}-base-url`}
                        value={baseUrl}
                        disabled={connecting}
                        onChange={(e) => updateBaseUrl(e.target.value)}
                        aria-label={t`OpenAI-compatible server URL`}
                        placeholder="http://127.0.0.1:8000/v1"
                        autoComplete="off"
                      />
                      <Button
                        variant="secondary"
                        disabled={connecting || probing || !baseUrl.trim()}
                        onClick={() => void probeServerModels()}
                      >
                        {probing ? <Trans>Finding…</Trans> : <Trans>Find models</Trans>}
                      </Button>
                    </div>
                    {notice && (
                      <p className="first-run-model-hint text-success" role="status">
                        {notice}
                      </p>
                    )}
                    {preflightTarget === "compatible" && (
                      <ModelPreflightFeedback success={null} failure={preflightFailure} />
                    )}
                    <div className="mt-4 block">
                      <span className="font-medium">
                        <Trans>Model</Trans>
                      </span>
                      {probeModels.length && !manualModelId ? (
                        <Select
                          value={modelId}
                          disabled={connecting}
                          onValueChange={(value) => {
                            if (typeof value !== "string") return;
                            const next = value;
                            invalidatePreflight();
                            if (next === CUSTOM_MODEL_OPTION) {
                              setManualModelId(true);
                              setModelId("");
                            } else {
                              setManualModelId(false);
                              setModelId(next);
                            }
                          }}
                          items={probeModelItems}
                        >
                          <SelectTrigger aria-label={t`Models from server`} className="mt-2 w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {probeModels.map((id) => (
                              <SelectItem key={id} value={id}>
                                {id}
                              </SelectItem>
                            ))}
                            <SelectItem value={CUSTOM_MODEL_OPTION}>
                              <Trans>Other model…</Trans>
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      ) : (
                        <Input
                          value={modelId}
                          disabled={connecting}
                          onChange={(e) => {
                            setManualModelId(true);
                            setModelId(e.target.value);
                            invalidatePreflight();
                          }}
                          aria-label={t`Model id`}
                          placeholder="exact-model-id"
                          className="mt-2"
                        />
                      )}
                      {probeModels.length && manualModelId ? (
                        <Button
                          variant="link"
                          size="xs"
                          disabled={connecting}
                          className="mt-2 px-0 text-muted-foreground"
                          onClick={() => {
                            setManualModelId(false);
                            setModelId(probeModels[0] ?? "");
                            invalidatePreflight();
                          }}
                        >
                          <Trans>Use a found model</Trans>
                        </Button>
                      ) : null}
                    </div>
                    <ModelThinkingOptions
                      disabled={connecting}
                      reasoning={reasoning}
                      onReasoningChange={(value) => {
                        setReasoning(value);
                        if (!value) setThinkingLevel(null);
                      }}
                      advancedLabel={t`Advanced`}
                      thinkingLabel={t`Supports thinking`}
                      thinkingLevel={thinkingLevel}
                      onThinkingLevelChange={(value) =>
                        setThinkingLevel(value as ThinkingLevel | null)
                      }
                      thinkingLevelOptions={[
                        { value: "minimal", label: t`Minimal` },
                        { value: "low", label: t`Low` },
                        { value: "medium", label: t`Medium` },
                        { value: "high", label: t`High` },
                        { value: "xhigh", label: t`Extra high` },
                        { value: "max", label: t`Max` },
                      ]}
                      thinkingLevelLabel={t`Reasoning effort`}
                      thinkingLevelDefaultLabel={t`Default`}
                      maxTokens={maxTokens}
                      onMaxTokensChange={setMaxTokens}
                      maxTokensLabel={t`Maximum output tokens`}
                      contextWindow={contextWindow}
                      onContextWindowChange={setContextWindow}
                      contextWindowLabel={t`Context limit`}
                      supportsImages={supportsImages}
                      onSupportsImagesChange={setSupportsImages}
                      imagesLabel={t`Supports images`}
                      maxImagesPerPrompt={maxImagesPerPrompt}
                      onMaxImagesPerPromptChange={setMaxImagesPerPrompt}
                      maxImagesLabel={t`Maximum images per request`}
                    />
                  </>
                ) : (
                  <div
                    className={catalogThinkingLevels.length ? "first-run-model-columns" : undefined}
                  >
                    <div className="min-w-0">
                      <span className="font-medium">
                        <Trans>Model</Trans>
                      </span>
                      <Select
                        value={
                          modelsForProvider.some((entry) => entry.id === modelId) ? modelId : ""
                        }
                        onValueChange={(value) => {
                          if (typeof value !== "string" || !value) return;
                          explicitModelChoice.current = true;
                          if (value === modelId) return;
                          cancelOAuthAttempt();
                          setModelId(value);
                          setThinkingLevel(null);
                          invalidatePreflight();
                        }}
                        items={modelItems}
                        disabled={connecting}
                      >
                        <SelectTrigger aria-label={t`Model`} className="mt-2 w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {modelsForProvider.map((entry) => (
                            <SelectItem key={`${entry.provider}:${entry.id}`} value={entry.id}>
                              {entry.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {unconfirmedDraft ? (
                        <p className="mt-2 text-sm text-muted-foreground" role="status">
                          <Trans>
                            Confirm this model for the current API key, or choose another.
                          </Trans>
                        </p>
                      ) : null}
                    </div>
                    {catalogThinkingLevels.length ? (
                      <div className="min-w-0">
                        <span className="font-medium">
                          <Trans>Thinking</Trans>
                        </span>
                        <Select
                          value={thinkingLevel ?? DEFAULT_THINKING_LEVEL_OPTION}
                          disabled={connecting || oauthPending}
                          onValueChange={(value) => {
                            const next = String(value);
                            setThinkingLevel(
                              next === DEFAULT_THINKING_LEVEL_OPTION
                                ? null
                                : (next as ThinkingLevel),
                            );
                          }}
                          items={thinkingLevelItems}
                        >
                          <SelectTrigger aria-label={t`Thinking`} className="mt-2 w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={DEFAULT_THINKING_LEVEL_OPTION}>
                              {t`Default (${thinkingLevelLabel("medium")})`}
                            </SelectItem>
                            {catalogThinkingLevels.map((level) => (
                              <SelectItem key={level} value={level}>
                                {thinkingLevelLabel(level)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
              {subscriptionSignIn ? (
                <div className={oauth ? "mt-4" : "first-run-model-subscription"}>
                  {oauth ? (
                    <div className="first-run-model-code">
                      {oauth.mode === "auth-url" ? (
                        <>
                          <p className="text-sm text-muted-foreground">
                            {popupBlocked ? (
                              <Trans>
                                Open{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {new URL(oauth.verificationUri).hostname}
                                </a>{" "}
                                to finish signing in.
                              </Trans>
                            ) : (
                              <Trans>
                                Finish signing in at{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {new URL(oauth.verificationUri).hostname}
                                </a>
                                .
                              </Trans>
                            )}
                          </p>
                          {oauth.callbackTransport !== "loopback" ? (
                            <div className="mt-3 flex items-center gap-2">
                              <Input
                                value={pasteCode}
                                onChange={(e) => setPasteCode(e.target.value)}
                                aria-label={t`Authorization code or callback URL`}
                                autoComplete="off"
                                spellCheck={false}
                                placeholder="http://localhost:53692/callback?code=…"
                              />
                              <Button
                                disabled={!pasteCode.trim()}
                                onClick={() => void submitOAuthCode()}
                              >
                                <Trans>Submit</Trans>
                              </Button>
                            </div>
                          ) : null}
                          <p className="mt-2 text-sm text-muted-foreground">
                            <Plural
                              value={Math.ceil(oauth.expiresInSeconds / 60)}
                              one="Waiting for sign-in — the link expires in about # minute."
                              other="Waiting for sign-in — the link expires in about # minutes."
                            />
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="text-sm text-muted-foreground">
                            {popupBlocked ? (
                              <Trans>
                                Open{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {oauth.verificationUri.replace(/^https:\/\//, "")}
                                </a>{" "}
                                and enter this code:
                              </Trans>
                            ) : (
                              <Trans>
                                A sign-in tab opened at{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {oauth.verificationUri.replace(/^https:\/\//, "")}
                                </a>
                                . Enter this code there — this window keeps waiting:
                              </Trans>
                            )}
                          </p>
                          <div className="first-run-model-device-code">
                            <p>{oauth.userCode}</p>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => copyOAuthCode(oauth.userCode)}
                            >
                              {codeCopied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                            </Button>
                          </div>
                        </>
                      )}
                      <div className="first-run-model-code-actions">
                        {oauth.mode === "device-code" && (
                          <p>
                            <LoaderCircle className="first-run-spinner" aria-hidden="true" />
                            <span>
                              <Plural
                                value={Math.ceil(oauth.expiresInSeconds / 60)}
                                one="Waiting for sign-in — the code expires in about # minute."
                                other="Waiting for sign-in — the code expires in about # minutes."
                              />
                            </span>
                          </p>
                        )}
                        <button type="button" onClick={() => cancelOAuthAttempt()}>
                          <Trans>Cancel</Trans>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      variant="outline"
                      className="first-run-auth-sso w-full"
                      disabled={oauthPending}
                      onClick={() => beginSelectedSubscriptionSignIn()}
                    >
                      {oauthPending ? <Trans>Starting…</Trans> : signInLabel}
                    </Button>
                  )}
                  {!oauth && !acceptsKey && (
                    <Button
                      type="button"
                      variant="outline"
                      className="mt-3"
                      disabled={oauthPending || preflightTesting}
                      onClick={() => void testOAuthConnection()}
                    >
                      {modelPreflightTestingLabel(
                        preflightTesting && preflightTarget === "sign-in",
                        "sign-in",
                      )}
                    </Button>
                  )}
                  {preflightTarget === "sign-in" ? (
                    <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
                  ) : null}
                </div>
              ) : null}
              {isCloudflareGateway && acceptsKey ? (
                <div className="mt-4 grid gap-4">
                  <label
                    htmlFor={`${fieldId}-account-id`}
                    className="block text-sm font-medium text-foreground"
                  >
                    <Trans>Account ID</Trans>
                    <Input
                      id={`${fieldId}-account-id`}
                      disabled={connecting}
                      value={accountId}
                      onChange={(event) => setAccountId(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      className="mt-2"
                    />
                  </label>
                  <label
                    htmlFor={`${fieldId}-gateway-id`}
                    className="block text-sm font-medium text-foreground"
                  >
                    <Trans>Gateway ID</Trans>
                    <Input
                      id={`${fieldId}-gateway-id`}
                      disabled={connecting}
                      value={gatewayId}
                      onChange={(event) => setGatewayId(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      className="mt-2"
                    />
                  </label>
                </div>
              ) : null}
              {acceptsKey && !oauth ? (
                isOpenAiCompatible ? (
                  <details className="first-run-model-compatibility-key text-sm text-muted-foreground">
                    <summary className="w-fit cursor-pointer select-none">
                      <Trans>API key</Trans>
                    </summary>
                    <Input
                      aria-label={t`API key`}
                      disabled={connecting}
                      value={apiKey}
                      onChange={(e) => updateApiKey(e.target.value)}
                      placeholder={t`Optional`}
                      type="password"
                      autoComplete="new-password"
                      className="mt-2"
                    />
                  </details>
                ) : (
                  <div className="mt-4 text-sm font-medium">
                    <Label
                      htmlFor={`${fieldId}-api-key`}
                      className={subscriptionSignIn ? "first-run-model-or" : undefined}
                    >
                      {subscriptionSignIn ? (
                        <Trans>Or paste an API key</Trans>
                      ) : (
                        <Trans>API key</Trans>
                      )}
                    </Label>
                    <div className="relative mt-2">
                      <Input
                        id={`${fieldId}-api-key`}
                        disabled={connecting}
                        value={apiKey}
                        onChange={(e) => updateApiKey(e.target.value)}
                        placeholder="sk-…"
                        type="password"
                        autoComplete="new-password"
                        className={selected?.catalogProbe ? "h-10 pr-28" : "h-10"}
                      />
                      {selected?.catalogProbe && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          className="first-run-model-key-test absolute inset-y-0 right-1.5 my-auto"
                          disabled={preflightTesting || apiKey.trim().length < 8}
                          onClick={() => void testApiKeyConnection()}
                        >
                          {modelPreflightTestingLabel(
                            preflightTesting && preflightTarget === "api-key",
                            "api-key",
                          )}
                        </Button>
                      )}
                    </div>
                    {preflightTarget === "api-key" &&
                      (preflightSuccess ? (
                        <p className="first-run-model-key-feedback text-success" role="status">
                          {preflightSuccess}
                        </p>
                      ) : preflightFailure ? (
                        <div className="first-run-model-key-feedback" role="alert">
                          <p className="text-destructive">{preflightFailure.message}</p>
                          {preflightFailure.nextAction && (
                            <p className="mt-0.5 text-muted-foreground">
                              {preflightFailure.nextAction}
                            </p>
                          )}
                        </div>
                      ) : null)}
                  </div>
                )
              ) : null}
              {notice && !isOpenAiCompatible ? (
                <p className="mt-3 text-sm text-success" role="status">
                  {notice}
                </p>
              ) : null}
              {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
              <div className="first-run-model-submit">
                <Button
                  className="first-run-primary w-full"
                  disabled={!canSaveModel || connecting || probing || preflightTesting}
                  onClick={() => void saveModel()}
                >
                  {connecting ? (
                    <>
                      <LoaderCircle className="first-run-spinner" aria-hidden="true" />
                      <Trans>Saving…</Trans>
                    </>
                  ) : (
                    <Trans>Continue</Trans>
                  )}
                </Button>
              </div>
              {showsUsageNotice ? (
                <p className="first-run-model-fine-print">
                  <Trans>Connecting sends one test request that may incur usage charges.</Trans>
                </p>
              ) : null}
            </div>
          ) : null}
          {step === "bot" ? (
            <div>
              {error ? (
                <div>
                  <p className="text-sm text-destructive">{error}</p>
                  <Button className="mt-4" onClick={() => void createFirstBot()}>
                    <Trans>Try again</Trans>
                  </Button>
                </div>
              ) : (
                <p className="first-run-opening-chat" role="status">
                  <Shimmer>
                    <Trans>Opening chat…</Trans>
                  </Shimmer>
                </p>
              )}
            </div>
          ) : null}
        </FirstRunPane>
      )}
    </div>
  );
}
