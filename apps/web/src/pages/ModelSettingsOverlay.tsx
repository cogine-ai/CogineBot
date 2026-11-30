import { i18n } from "@lingui/core";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  Me,
  ModelApiProtocol,
  ModelCatalogProbeResult,
  ModelCredentialReference,
  ModelHeaderRow,
  ThinkingDefaults,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  CLOUDFLARE_AI_GATEWAY_PROVIDER_ID,
  canonicalPiProviderId,
  cloudflareGatewayRouting,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  ModelApiProtocolSchema,
  ModelHeaderRowsSchema,
  modelConnectionChoiceLabels,
  modelHeadersInput,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  openAiCompatibleProbeSuccessMessage,
  sameOpenAiCompatibleBaseUrl,
} from "@rakazo/contracts";
import {
  CHATGPT_USAGE_SETTINGS_URL,
  canUseCompatibleModelAsDefault,
  clampCatalogThinkingLevel,
  compatibleConnectionReady,
  compatibleModelRows,
  compatibleThinkingLevels,
  connectionFormFields,
  connectionFormModelId,
  createModelProbe,
  credentialModelSettings,
  effectiveDefaultModelCredential,
  filterModelCatalog,
  initialModelProbeState,
  matchesSearchQuery,
  modelCatalogProbeInput,
  modelConnectChecksInference,
  modelConnectInferenceRejection,
  modelConnectRequest,
  modelInferenceProbeInput,
  modelThinkingLevels,
  prioritizeProviderListedModels,
  savedCompatibleModelIds,
  selectedModelDirectoryStatus,
  toggleEnabledModelId,
  withConnectionCatalogModels,
  withDraftCatalogModels,
} from "@rakazo/core";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ModelThinkingOptions,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { Check, ChevronDown, Copy, X } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ModelPreflightFeedback,
  modelPreflightTestingLabel,
} from "../components/ModelConnectionPreflightNotice";
import { ModelHeadersEditor } from "../components/ModelHeadersEditor";
import { useCopyText } from "../lib/copy-text";
import { localizedProviderHint } from "../lib/localized-provider-hint";
import type { ModelCatalogEntry, ModelCredential } from "../lib/model-auth";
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
import { currentSpaceSelectionGeneration, rpcRecoveryScopeKey, selectedSpaceId } from "../lib/rpc";
import { useBoundSpaceId, useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { useModelOAuthSignIn } from "../lib/use-model-oauth-signin";
import { errorCode, errorText } from "../lib/user-error";
import { ApprovalModelSettings } from "./ApprovalModelSettings";
import type { ModelConnectionSave } from "./ModelBackupsSettings";
import { ModelBackupsSettings } from "./ModelBackupsSettings";
import { ModelDefaultSettings } from "./ModelDefaultSettings";
import { ModelSettingsPanel } from "./model-settings-panel";
import { ThinkingDefaultSettings } from "./ThinkingDefaultSettings";

export function ModelSettingsOverlay({
  onClose,
  embedded = false,
  localOwner = false,
}: {
  onClose: () => void;
  /** Render panel body only for the shared Settings shell. */
  embedded?: boolean;
  localOwner?: boolean;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const boundSpaceId = useBoundSpaceId();
  const contextCurrent = useSpaceRpcCurrent();
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const connectionLabels = useMemo(() => modelConnectionChoiceLabels(credentials), [credentials]);
  const [connectionSave, setConnectionSave] = useState<ModelConnectionSave | null>(null);
  const [chatgptProfiles, setChatgptProfiles] = useState<
    Awaited<ReturnType<typeof rpc.models.chatgptProfiles>>
  >([]);
  const [chatgptRegistrationId, setChatgptRegistrationId] = useState("");
  const [chatgptProfilesError, setChatgptProfilesError] = useState<string | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [defaultsRevision, setDefaultsRevision] = useState(0);
  const [thinkingRevision, setThinkingRevision] = useState(0);
  const [thinkingDefaults, setThinkingDefaults] = useState<ThinkingDefaults | null>(null);
  const preferenceWriteOwner = useRef<number | null>(null);
  const [provider, setProvider] = useState("");
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [connectionRevision, setConnectionRevision] = useState<number | undefined>();
  const [savedBaseUrl, setSavedBaseUrl] = useState<string | undefined>();
  const [references, setReferences] = useState<ModelCredentialReference[]>([]);
  const [referenceRevision, setReferenceRevision] = useState(0);
  const refreshReferences = useCallback(() => setReferenceRevision((revision) => revision + 1), []);
  // The provider whose optional personal-key form is open.
  const [ownKeyProvider, setOwnKeyProvider] = useState<string | null>(null);
  const [providerQuery, setProviderQuery] = useState("");
  const [modelId, setModelId] = useState("");
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;
  const [enabledModelIds, setEnabledModelIds] = useState<string[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [draftDirectory, setDraftDirectory] = useState<{
    ids: string[];
    retainedId?: string;
    scopeKey: string;
  }>();
  const [accountId, setAccountId] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiProtocol, setApiProtocol] = useState<ModelApiProtocol | "">("chat-completions");
  const [headerRows, setHeaderRows] = useState<ModelHeaderRow[] | null>(null);
  const [compatibleQuery, setCompatibleQuery] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(null);
  const [maxTokens, setMaxTokens] = useState(String(DEFAULT_MODEL_MAX_TOKENS));
  const [contextWindow, setContextWindow] = useState(String(DEFAULT_MODEL_CONTEXT_WINDOW));
  const [supportsImages, setSupportsImages] = useState(false);
  const [maxImagesPerPrompt, setMaxImagesPerPrompt] = useState("");
  const [{ models: probeModels, probing }, setProbe] = useState(initialModelProbeState);
  const probeSpaceGenerationRef = useRef(currentSpaceSelectionGeneration());
  const [modelProbe] = useState(() =>
    createModelProbe((next) =>
      setProbe(
        probeSpaceGenerationRef.current === currentSpaceSelectionGeneration()
          ? next
          : initialModelProbeState,
      ),
    ),
  );
  const resetOpenAiCompatibleProbe = modelProbe.reset;
  const [codeCopied, copyOAuthCode] = useCopyText();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<"connect" | "default" | "disconnect" | null>(null);
  const connectionSaving = useRef(false);
  const pendingOwnerRef = useRef(0);
  function beginPending(next: "connect" | "default" | "disconnect") {
    const owner = ++pendingOwnerRef.current;
    setPending(next);
    return owner;
  }
  function beginPreferenceWrite() {
    if (busy || preferenceWriteOwner.current !== null || !contextCurrent()) return null;
    const owner = beginPending("default");
    preferenceWriteOwner.current = owner;
    return owner;
  }

  function finishPreferenceWrite(owner: number) {
    if (preferenceWriteOwner.current === owner) preferenceWriteOwner.current = null;
    finishPending(owner);
  }

  function finishPending(owner: number) {
    if (owner === pendingOwnerRef.current) setPending(null);
  }
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preflightTesting, setPreflightTesting] = useState(false);
  const [preflightTarget, setPreflightTarget] = useState<
    "api-key" | "inference" | "sign-in" | "compatible" | null
  >(null);
  const [preflightSuccess, setPreflightSuccess] = useState<string | null>(null);
  const [preflightFailure, setPreflightFailure] = useState<ModelPreflightFailure | null>(null);
  const inferenceFeedbackRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (preflightTarget === "inference" && (preflightSuccess || preflightFailure))
      inferenceFeedbackRef.current?.scrollIntoView?.({ block: "center" });
  }, [preflightTarget, preflightSuccess, preflightFailure]);
  const preflightRevisionRef = useRef(0);
  const checkedConnectionRef = useRef<{ credentialId: string; expectedRevision: number } | null>(
    null,
  );
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const refreshRevisionRef = useRef(0);
  const selectionRevisionRef = useRef(0);
  const explicitModelChoice = useRef(false);
  const mountedRef = useRef(true);
  const meRef = useRef(me);
  meRef.current = me;
  const oauthScopeRef = useRef<{
    scope: Me | null;
    selectionRevision: number;
    spaceGeneration: number;
  } | null>(null);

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
    onFinished: async (controller, credential) => {
      const owner = oauthScopeRef.current;
      if (
        owner?.scope &&
        !controller.signal.aborted &&
        operationCurrent(owner.selectionRevision, owner.scope, owner.spaceGeneration)
      ) {
        setConnectionSave({
          userId: owner.scope.userId,
          spaceId: owner.scope.spaceId,
          spaceGeneration: owner.spaceGeneration,
          credential,
        });
      }
      if (
        !owner?.scope ||
        !operationCurrent(owner.selectionRevision, owner.scope, owner.spaceGeneration)
      )
        return;
      const effective = await refresh(credential.id, {
        preferredModelId: credential.modelId ?? undefined,
      });
      if (
        controller.signal.aborted ||
        !operationCurrent(owner.selectionRevision, owner.scope, owner.spaceGeneration)
      )
        return;
      const savedLabel =
        catalog.find(
          (entry) => entry.provider === credential.provider && entry.id === credential.modelId,
        )?.label ?? credential.modelId;
      setNotice(
        !effective ||
          (effective.defaultModelCredentialId !== undefined &&
            (effective.defaultModelCredentialId !== credential.id ||
              (credential.modelId && effective.defaultModel !== credential.modelId)))
          ? t`Saved.`
          : t`Connected and using ${savedLabel ?? "this model"}.`,
      );
    },
  });

  async function refresh(
    preferredConnectionId?: string,
    {
      keepForm = false,
      keepConnectionState = false,
      preferredModelId,
    }: { keepForm?: boolean; keepConnectionState?: boolean; preferredModelId?: string } = {},
  ) {
    const refreshRevision = ++refreshRevisionRef.current;
    const selectionRevision = selectionRevisionRef.current;
    const spaceGeneration = currentSpaceSelectionGeneration();
    const [nextCatalog, nextCredentials, nextMe] = await Promise.all([
      rpc.models.list(),
      rpc.models.credentials(keepConnectionState ? undefined : { includeProviderCatalog: true }),
      rpc.me(),
    ]);
    const profilesResult = nextCatalog.some((entry) => entry.provider === "chatgpt-plan")
      ? await rpc.models.chatgptProfiles().then(
          (profiles) => ({ profiles, error: null }),
          () => ({ profiles: [], error: t`Could not load ChatGPT accounts` }),
        )
      : { profiles: [], error: null };
    const nextProfiles = profilesResult.profiles;
    if (
      !mountedRef.current ||
      !contextCurrent() ||
      refreshRevision !== refreshRevisionRef.current ||
      spaceGeneration !== currentSpaceSelectionGeneration()
    )
      return;
    if (boundSpaceId && nextMe.spaceId !== boundSpaceId) return;
    setMe(nextMe);
    if (keepConnectionState) return nextMe;
    const checked = checkedConnectionRef.current;
    if (
      checked &&
      !nextCredentials.some(
        ({ id, connectionRevision }) =>
          id === checked.credentialId && connectionRevision === checked.expectedRevision,
      )
    ) {
      invalidatePreflight();
    }
    setDefaultsRevision((revision) => revision + 1);
    const nextProvider =
      provider &&
      nextCatalog.some(
        (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider ?? ""),
      )
        ? provider
        : (nextMe.defaultProvider ?? nextCatalog[0]?.provider ?? "");
    const nextCredential =
      nextCredentials.find(
        (entry) =>
          canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? "") &&
          entry.id === (preferredConnectionId ?? connectionId),
      ) ??
      nextCredentials.find(
        (entry) =>
          canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? "") &&
          entry.isDefault,
      ) ??
      nextCredentials.find(
        (entry) =>
          canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? ""),
      );
    const nextConnectionCatalog = withConnectionCatalogModels(nextCatalog, nextCredential);
    const nextModel = connectionFormModelId({
      catalog: nextConnectionCatalog,
      provider: nextProvider,
      credential: nextCredential,
      defaults: nextMe,
      current: preferredModelId ?? modelId,
    });
    setCatalog(nextCatalog);
    setCredentials(nextCredentials);
    setChatgptProfiles(nextProfiles);
    setChatgptProfilesError(profilesResult.error);
    setChatgptRegistrationId((current) =>
      nextProfiles.some((profile) => profile.id === current)
        ? current
        : (nextProfiles.find((profile) => profile.status === "connected")?.id ??
          nextProfiles[0]?.id ??
          ""),
    );
    if (selectionRevision === selectionRevisionRef.current) {
      if (keepForm) {
        setConnectionRevision(nextCredential?.connectionRevision);
        setSavedBaseUrl(nextCredential?.baseUrl);
        return nextMe;
      }
      invalidatePreflight();
      resetOpenAiCompatibleProbe();
      setDraftDirectory(undefined);
      explicitModelChoice.current = false;
      setProvider(nextProvider);
      setConnectionId(nextCredential?.id ?? null);
      setConnectionRevision(nextCredential?.connectionRevision);
      setSavedBaseUrl(nextCredential?.baseUrl);
      setModelId(nextModel);
      const fields = connectionFormFields({
        catalog: nextConnectionCatalog,
        provider: nextProvider,
        modelId: nextModel,
        credential: nextCredential,
      });
      applyConnectionFields(fields);
      setHeaderRows(null);
      setCompatibleQuery("");
      return nextMe;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    void refresh()
      .catch((err: unknown) => {
        if (mountedRef.current && contextCurrent())
          setError(errorText(err, t`Could not load model settings`));
      })
      .finally(() => {
        if (mountedRef.current && contextCurrent()) setLoading(false);
      });
    return () => {
      mountedRef.current = false;
      refreshRevisionRef.current += 1;
      modelProbe.invalidate();
    };
  }, []);

  const groups = useMemo(() => {
    const grouped = new Map<string, ModelCatalogEntry[]>();
    for (const entry of catalog) {
      const entries = grouped.get(entry.provider) ?? [];
      entries.push(entry);
      grouped.set(entry.provider, entries);
    }
    return [...grouped].map(([id, entries]) => ({
      id,
      name: entries[0]?.providerName ?? id,
      entries,
    }));
  }, [catalog]);
  const credentialByProvider = useMemo(
    () => new Map(credentials.map((entry) => [canonicalPiProviderId(entry.provider), entry])),
    [credentials],
  );
  const connectedProviderIds = useMemo(
    () => new Set(credentials.map((entry) => canonicalPiProviderId(entry.provider))),
    [credentials],
  );
  const searching = providerQuery.trim() !== "";
  const filteredGroups = useMemo(() => {
    const query = providerQuery.trim().toLowerCase();
    const matched = query
      ? groups.filter((group) =>
          [group.id, group.name, ...group.entries.flatMap((entry) => [entry.id, entry.label])]
            .join(" ")
            .toLowerCase()
            .includes(query),
        )
      : groups;
    // Rank exact/prefix provider-name hits above incidental substring matches,
    // then float connected providers so they are reachable without scrolling.
    const score = (group: (typeof groups)[number]) =>
      query
        ? group.id.toLowerCase().startsWith(query) || group.name.toLowerCase().startsWith(query)
          ? 0
          : group.name.toLowerCase().includes(query) || group.id.toLowerCase().includes(query)
            ? 1
            : 2
        : 0;
    return [...matched].sort(
      (a, b) =>
        score(a) - score(b) ||
        Number(connectedProviderIds.has(canonicalPiProviderId(b.id))) -
          Number(connectedProviderIds.has(canonicalPiProviderId(a.id))),
    );
  }, [groups, providerQuery, connectedProviderIds]);
  // Browsing separates connected providers into their own section; searching
  // flattens back into one ranked list.
  const connectedGroups = useMemo(
    () =>
      searching
        ? []
        : filteredGroups.filter((group) =>
            connectedProviderIds.has(canonicalPiProviderId(group.id)),
          ),
    [searching, filteredGroups, connectedProviderIds],
  );
  const otherGroups = useMemo(
    () =>
      searching
        ? filteredGroups
        : filteredGroups.filter(
            (group) => !connectedProviderIds.has(canonicalPiProviderId(group.id)),
          ),
    [searching, filteredGroups, connectedProviderIds],
  );
  const credential = credentials.find(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider ?? "") &&
      entry.id === connectionId,
  );
  const connectionCatalog =
    !connectionId && apiKey.trim() && draftDirectory?.scopeKey === rpcRecoveryScopeKey()
      ? withDraftCatalogModels(
          catalog,
          provider,
          draftDirectory.ids,
          draftDirectory.retainedId === modelId ? modelId : undefined,
        )
      : withConnectionCatalogModels(catalog, credential, connectionRevision, apiKey);
  const modelsForProvider = connectionCatalog.filter(
    (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider ?? ""),
  );
  const selected =
    modelsForProvider.find((entry) => entry.id === modelId) ??
    modelsForProvider.find((entry) => entry.id === credential?.modelId) ??
    modelsForProvider[0];
  const selectedProviderName = selected?.providerName ?? selected?.provider ?? "";
  const disconnectName = selectedProviderName;
  const hostCredentialSource = me?.hostCredentialSource ?? "";
  const serverCredentialsNote = (
    <p className="text-sm leading-[1.5] text-muted-foreground">
      <Trans>
        Uses this server's own {hostCredentialSource} credentials to access {selectedProviderName}.
      </Trans>
    </p>
  );
  const isOpenAiCompatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const isCloudflareGateway = provider === CLOUDFLARE_AI_GATEWAY_PROVIDER_ID;
  const cloudflareRoutingReady =
    !isCloudflareGateway || cloudflareGatewayRouting({ accountId, gatewayId }) !== undefined;
  const catalogRequest = modelCatalogProbeInput(selected, apiKey, credential, connectionRevision);
  const inferenceRequest = modelInferenceProbeInput(
    selected,
    apiKey,
    credential,
    connectionRevision,
  );
  const modelReasoning = credential
    ? credentialModelSettings(credential, modelId).reasoning === true
    : reasoning;
  const providerConnections = credentials.filter(
    (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider ?? ""),
  );
  const connectionReferences = references.filter(
    (entry) => entry.modelCredentialId === credential?.id,
  );
  const blockingConnectionReferences = connectionReferences.filter(
    (entry) => entry.kind !== "space-default",
  );
  const unresolvedReferences = references.filter((entry) => entry.unresolved);
  const currentEntry = catalog.find(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(me?.defaultProvider ?? "") &&
      entry.id === me?.defaultModel,
  );
  const activeCredential = effectiveDefaultModelCredential(
    credentials,
    me?.defaultModelCredentialId,
  );
  // The banner shows the effective effort — stored level or the runtime
  // default — only when the active model can actually think.
  const activeThinking =
    thinkingDefaults?.binding?.credentialId === activeCredential?.id &&
    thinkingDefaults?.binding?.model.modelId === me?.defaultModel
      ? thinkingDefaults
      : null;
  const effectiveThinkingLevel = activeThinking
    ? activeThinking.effective.level
    : activeCredential?.thinkingLevel;
  const connectionEffortLabel =
    activeThinking && (activeThinking.account.value || activeThinking.space.value)
      ? t`Connection reasoning effort`
      : t`Reasoning effort`;
  const activeLevels =
    activeThinking?.levels ?? modelThinkingLevels(activeCredential, currentEntry, me?.defaultModel);
  const preferredEffort = effectiveThinkingLevel ?? "medium";
  const displayedEffort =
    !activeThinking || activeThinking.levels.includes(preferredEffort)
      ? preferredEffort
      : ((clampCatalogThinkingLevel(
          preferredEffort === "off" ? "minimal" : preferredEffort,
          activeThinking.levels,
        ) as ThinkingLevel | null) ?? (activeThinking.levels.includes("off") ? "off" : null));
  const activeThinkingLabel =
    displayedEffort && activeLevels.some((level) => level !== "off")
      ? thinkingLevelLabel(displayedEffort)
      : null;
  const unconfirmedDraft = selected?.draftCatalogModel === "unconfirmed";
  const directoryStatus = selectedModelDirectoryStatus(
    credential,
    connectionRevision,
    selected?.id,
    apiKey,
    unconfirmedDraft,
  );
  const needsModelConfirmation = directoryStatus?.confirmationRequired === true;
  const cannotConfirmModel =
    needsModelConfirmation &&
    (directoryStatus?.notListed || directoryStatus?.confirmationUnavailable);
  const isActive =
    canonicalPiProviderId(me?.defaultProvider ?? "") ===
      canonicalPiProviderId(selected?.provider ?? "") &&
    me?.defaultModel === (isOpenAiCompatible ? modelId.trim() : selected?.id) &&
    credential !== undefined &&
    credential.id === activeCredential?.id;
  // Space still bills the host while this provider matches; model id alone is not credentials.
  const usingServerCredentials =
    canonicalPiProviderId(provider) === canonicalPiProviderId(me?.hostCredentialProvider ?? "");
  const saveThinkingOnly = isActive && !usingServerCredentials && !needsModelConfirmation;
  const acceptsKey = selected?.auth !== "oauth";
  const subscriptionSignIn = selected?.signIn !== undefined;
  const canTestSignIn = selected?.provider !== "openai-codex" || credential !== undefined;
  // Effort levels for the staged catalog model — "off" stays out, matching the
  // per-bot Thinking picker.
  const catalogThinkingLevels =
    !isOpenAiCompatible && selected
      ? modelThinkingLevels(credential, selected, selected.id).filter((level) => level !== "off")
      : [];
  const selectedStoredLevel =
    !isOpenAiCompatible && credential?.modelId === selected?.id
      ? (credential?.thinkingLevel ?? null)
      : null;
  const thinkingDirty = !isOpenAiCompatible && (thinkingLevel ?? null) !== selectedStoredLevel;
  const settingsModelId = isOpenAiCompatible ? modelId.trim() : (selected?.id ?? "");
  const settingsSelectionRevision = selectionRevisionRef.current;
  const busy = pending !== null || oauthPending;
  const effectiveBaseUrl = baseUrl.trim();
  const openAiCompatibleReady = compatibleConnectionReady({
    baseUrl: effectiveBaseUrl,
    modelId,
    apiProtocol,
    headerRows,
  });
  const compatibleRows = compatibleModelRows(
    savedCompatibleModelIds(credential, baseUrl),
    enabledModelIds,
    probeModels,
  );
  const defaultModelOptions = [...new Set([...enabledModelIds, modelId])].filter(Boolean);
  // Account-scoped limits use the per-model editor so saving cannot select a model.
  const builtinLimitSave =
    !isOpenAiCompatible &&
    provider !== "chatgpt-plan" &&
    credential !== undefined &&
    (provider !== "openai-codex" || credential.authKind === "api_key") &&
    selected !== undefined &&
    catalog.includes(selected) &&
    apiKey.trim().length === 0;

  function invalidatePreflight() {
    checkedConnectionRef.current = null;
    preflightRevisionRef.current += 1;
    setPreflightTesting(false);
    setPreflightTarget(null);
    setPreflightSuccess(null);
    setPreflightFailure(null);
  }

  function preflightStillCurrent(revision: number): boolean {
    return contextCurrent() && mountedRef.current && revision === preflightRevisionRef.current;
  }

  function applyConnectionFields(fields: ReturnType<typeof connectionFormFields>) {
    setEnabledModelIds(fields.enabledModelIds);
    setBaseUrl(fields.baseUrl);
    setApiProtocol(fields.apiProtocol);
    setReasoning(fields.reasoning);
    setThinkingLevel(fields.thinkingLevel);
    setMaxTokens(fields.maxTokens);
    setContextWindow(fields.contextWindow);
    setSupportsImages(fields.supportsImages);
    setMaxImagesPerPrompt(fields.maxImagesPerPrompt);
    setAccountId(fields.accountId);
    setGatewayId(fields.gatewayId);
  }

  function updateApiProtocol(value: string) {
    const parsed = ModelApiProtocolSchema.safeParse(value);
    const next = parsed.success ? parsed.data : "";
    selectionRevisionRef.current += 1;
    setApiProtocol(next);
    setThinkingLevel(
      (current) =>
        clampCatalogThinkingLevel(current, compatibleThinkingLevels(next)) as ThinkingLevel | null,
    );
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  function updateHeaderRows(rows: ModelHeaderRow[]) {
    selectionRevisionRef.current += 1;
    setHeaderRows(rows);
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  function updateBaseUrl(nextBaseUrl: string) {
    selectionRevisionRef.current += 1;
    if (!sameOpenAiCompatibleBaseUrl(baseUrl, nextBaseUrl)) {
      setApiKey("");
      setHeaderRows(sameOpenAiCompatibleBaseUrl(nextBaseUrl, savedBaseUrl) ? null : []);
      // A new endpoint starts with no ticks; the saved endpoint gets its saved list back.
      setEnabledModelIds(savedCompatibleModelIds(credential, nextBaseUrl));
    }
    setBaseUrl(nextBaseUrl);
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  function updateApiKey(nextApiKey: string) {
    selectionRevisionRef.current += 1;
    if (nextApiKey.trim() !== apiKey.trim()) {
      setDraftDirectory(undefined);
      if (selected?.draftCatalogModel) setModelId("");
    }
    setApiKey(nextApiKey);
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
  }

  function stageCompatibleModelId(nextModelId: string) {
    setModelId(nextModelId);
    setThinkingLevel(
      clampCatalogThinkingLevel(
        credential?.modelId === nextModelId ? credential.thinkingLevel : null,
        compatibleThinkingLevels(apiProtocol),
      ) as ThinkingLevel | null,
    );
  }

  function chooseProvider(nextProvider: string, nextConnectionId?: string | null) {
    cancelOAuthAttempt();
    selectionRevisionRef.current += 1;
    explicitModelChoice.current = false;
    const nextCredential =
      nextConnectionId === null
        ? undefined
        : (credentials.find(
            (entry) =>
              canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? "") &&
              entry.id === nextConnectionId,
          ) ??
          credentials.find(
            (entry) =>
              canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? "") &&
              entry.isDefault,
          ) ??
          credentials.find(
            (entry) =>
              canonicalPiProviderId(entry.provider) === canonicalPiProviderId(nextProvider ?? ""),
          ));
    setConnectionId(nextCredential?.id ?? null);
    setConnectionRevision(nextCredential?.connectionRevision);
    setSavedBaseUrl(nextCredential?.baseUrl);
    const nextConnectionCatalog = withConnectionCatalogModels(catalog, nextCredential);
    const nextModelId = connectionFormModelId({
      catalog: nextConnectionCatalog,
      provider: nextProvider,
      credential: nextCredential,
      defaults: me,
    });
    setProvider(nextProvider);
    setModelId(nextModelId);
    applyConnectionFields(
      connectionFormFields({
        catalog: nextConnectionCatalog,
        provider: nextProvider,
        modelId: nextModelId,
        credential: nextCredential,
      }),
    );
    setHeaderRows(null);
    setCompatibleQuery("");
    detailScrollRef.current?.scrollTo({ top: 0 });
    setApiKey("");
    setDraftDirectory(undefined);
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setError(null);
    setNotice(null);
  }

  async function probeServerModels() {
    if (!baseUrl.trim()) return;
    if (!ModelApiProtocolSchema.safeParse(apiProtocol).success) {
      setError(t`Choose an API protocol.`);
      return;
    }
    if (headerRows !== null && !ModelHeaderRowsSchema.safeParse(headerRows).success) {
      setError(t`Check the custom headers.`);
      return;
    }
    const headers = modelHeadersInput(headerRows);
    const revision = preflightRevisionRef.current;
    const spaceGeneration = currentSpaceSelectionGeneration();
    probeSpaceGenerationRef.current = spaceGeneration;
    setError(null);
    setNotice(null);
    setPreflightSuccess(null);
    setPreflightFailure(null);
    setPreflightTarget("compatible");
    await modelProbe.probe({
      baseUrl,
      apiKey,
      request: (input) =>
        rpc.models.probeOpenAiCompatible(
          {
            ...input,
            apiProtocol: apiProtocol || undefined,
            headers,
            ...(credential && sameOpenAiCompatibleBaseUrl(baseUrl, savedBaseUrl)
              ? { credentialId: credential.id, expectedBaseUrl: savedBaseUrl }
              : {}),
          },
          { context: { spaceId: me?.spaceId } },
        ),
      onSuccess: (models) => {
        if (
          !preflightStillCurrent(revision) ||
          !contextCurrent() ||
          spaceGeneration !== currentSpaceSelectionGeneration()
        )
          return;
        const current = modelIdRef.current;
        const next = current.trim() || models[0] || "";
        if (next !== current) stageCompatibleModelId(next);
        else setModelId(next);
        const unavailable = unavailableSelectedModel(current, models);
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
        if (
          !preflightStillCurrent(revision) ||
          !contextCurrent() ||
          spaceGeneration !== currentSpaceSelectionGeneration()
        )
          return;
        setPreflightFailure(classifyModelConnectionFailure(err, { modelId }));
        setNotice(null);
      },
    });
  }

  async function testSelectedConnection(target: "api-key" | "inference") {
    const [kind, request] =
      target === "inference"
        ? (["inference", inferenceRequest] as const)
        : (["api-key", catalogRequest] as const);
    if (!selected || !request) return;
    checkedConnectionRef.current =
      "credentialId" in request
        ? { credentialId: request.credentialId, expectedRevision: request.expectedRevision }
        : null;
    const revision = preflightRevisionRef.current;
    const spaceGeneration = currentSpaceSelectionGeneration();
    const scopeKey = rpcRecoveryScopeKey();
    const isCurrent = () =>
      preflightStillCurrent(revision) &&
      spaceGeneration === currentSpaceSelectionGeneration() &&
      scopeKey === rpcRecoveryScopeKey();
    const discardStaleResult = () => {
      if (isCurrent()) return false;
      if (mountedRef.current && revision === preflightRevisionRef.current)
        setPreflightTesting(false);
      return true;
    };
    setPreflightTarget(kind);
    setPreflightTesting(true);
    setPreflightSuccess(null);
    setPreflightFailure(null);
    setError(null);
    setNotice(null);
    if (kind === "inference") {
      const feedback = await rpc.models.probeInference(request).then(
        ({ status }) => ({
          accepted: status === "accepted",
          message: modelInferenceTestMessage(
            status,
            selected.auth === "oauth" ? "oauth" : undefined,
          ),
        }),
        (error: unknown) => ({
          accepted: false,
          message:
            errorCode(error) === "CONFLICT"
              ? t`Model connection changed. Reload and try again.`
              : errorText(error, modelInferenceTestMessage("unavailable")),
        }),
      );
      if (discardStaleResult()) return;
      setPreflightTesting(false);
      if (feedback.accepted) setPreflightSuccess(feedback.message);
      else setPreflightFailure({ outcome: "unknown", message: feedback.message });
      return;
    }
    let directory: ModelCatalogProbeResult | undefined;
    const result = await runModelConnectionPreflight({
      authKind: "api-key",
      provider: selected.provider,
      modelId: selected.id,
      catalogProbe: true,
      catalogRequest: request,
      probeCatalog: async (input) => {
        directory = await rpc.models.probeCatalog(input);
        return directory;
      },
    });
    if (discardStaleResult()) return;
    if (!connectionId && "apiKey" in request && directory)
      setDraftDirectory({
        ids: directory.draftModelIds ?? [],
        retainedId: selected.draftCatalogModel ? selected.id : undefined,
        scopeKey,
      });
    if (directory?.catalogUpdated && "credentialId" in request) {
      const applied = await refresh(request.credentialId, { keepForm: true }).catch(
        () => undefined,
      );
      if (discardStaleResult()) return;
      if (!applied) {
        setPreflightTesting(false);
        setPreflightFailure({ outcome: "unknown", message: t`Could not load model settings` });
        return;
      }
    }
    setPreflightTesting(false);
    if (result.ok) {
      setPreflightSuccess(modelPreflightSuccessMessage(result.discoveredModels.length));
      return;
    }
    setPreflightFailure(result.failure);
  }

  async function testOAuthConnection() {
    if (!selected || !canTestSignIn) return;
    const revision = preflightRevisionRef.current;
    const spaceGeneration = currentSpaceSelectionGeneration();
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
      selected.provider === "openai-codex" ? credential?.id : undefined,
    );
    if (
      !contextCurrent() ||
      !preflightStillCurrent(revision) ||
      spaceGeneration !== currentSpaceSelectionGeneration()
    )
      return;
    const result = await runModelConnectionPreflight({
      authKind: "oauth",
      provider: selected.provider,
      ...stored,
    });
    if (
      !contextCurrent() ||
      !preflightStillCurrent(revision) ||
      spaceGeneration !== currentSpaceSelectionGeneration()
    )
      return;
    setPreflightTesting(false);
    if (result.ok) {
      setPreflightSuccess(t`A subscription credential is stored securely.`);
      return;
    }
    setPreflightFailure(result.failure);
  }

  function operationCurrent(revision: number, scope: Me | null, spaceGeneration: number): boolean {
    const current = meRef.current;
    const selectedSpace = selectedSpaceId();
    return (
      mountedRef.current &&
      contextCurrent() &&
      spaceGeneration === currentSpaceSelectionGeneration() &&
      revision === selectionRevisionRef.current &&
      current?.userId === scope?.userId &&
      current?.spaceId === scope?.spaceId &&
      ((boundSpaceId ?? selectedSpace) === null ||
        (boundSpaceId ?? selectedSpace) === scope?.spaceId)
    );
  }

  useEffect(() => {
    if (!me) return;
    let current = true;
    const spaceGeneration = currentSpaceSelectionGeneration();
    const isCurrent = () =>
      current &&
      contextCurrent() &&
      mountedRef.current &&
      spaceGeneration === currentSpaceSelectionGeneration();
    void rpc.models
      .references({}, { context: { spaceId: me.spaceId } })
      .then((result) => {
        if (isCurrent()) setReferences(result.references);
      })
      .catch(() => {
        if (isCurrent()) setReferences([]);
      });
    return () => {
      current = false;
    };
  }, [credentials, me?.userId, me?.spaceId, referenceRevision]);

  async function setModelDefault() {
    const revision = selectionRevisionRef.current;
    const scope = me;
    const spaceGeneration = currentSpaceSelectionGeneration();
    if (!selected || !credential || connectionRevision === undefined || cannotConfirmModel) return;
    const activeModelId = isOpenAiCompatible ? modelId.trim() : selected.id;
    if (isOpenAiCompatible && !activeModelId) return;
    setError(null);
    setNotice(null);
    const pendingOwner = beginPending("default");
    try {
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      await rpc.models.setDefault(
        {
          provider: credential.provider,
          modelId: activeModelId,
          modelCredentialId: credential.id,
          expectedRevision: connectionRevision,
          // Catalog connections keep the space default effort on the preference;
          // openai-compatible still owns its level inside the stored endpoint config.
          ...(!isOpenAiCompatible
            ? {
                ...(saveThinkingOnly ? { updateThinkingLevelOnly: true as const } : {}),
                thinkingLevel: clampCatalogThinkingLevel(
                  thinkingLevel,
                  selected.thinkingLevels,
                ) as ThinkingLevel | null,
              }
            : {}),
        },
        { context: { spaceId: scope?.spaceId } },
      );
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      await refresh();
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      setNotice(isOpenAiCompatible ? t`Model updated.` : t`Now using ${selected.label}.`);
    } catch (err) {
      if (operationCurrent(revision, scope, spaceGeneration))
        setError(errorText(err, t`Could not change the default model`));
    } finally {
      finishPending(pendingOwner);
    }
  }

  async function connectKey() {
    const revision = selectionRevisionRef.current;
    const scope = me;
    const spaceGeneration = currentSpaceSelectionGeneration();
    if (!selected || busy || preflightTesting || connectionSaving.current) return;
    const request = modelConnectRequest({
      form: {
        apiKey,
        modelId,
        enabledModelIds,
        baseUrl,
        apiProtocol,
        headerRows,
        reasoning,
        thinkingLevel,
        maxTokens,
        contextWindow,
        supportsImages,
        maxImagesPerPrompt,
        accountId,
        gatewayId,
      },
      selected,
      credential,
      credentialId: connectionId,
      expectedRevision: connectionRevision,
    });
    if (request.status === "incomplete") return;
    if (request.status === "invalid") {
      setError(
        request.field === "maxTokens"
          ? t`Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`
          : request.field === "contextWindow"
            ? t`Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`
            : request.field === "maxImagesPerPrompt"
              ? t`Enter a whole number from 1 to 1000 for the image limit.`
              : request.field === "outputRoom"
                ? t`Maximum output tokens must be smaller than the context limit.`
                : request.field === "apiProtocol"
                  ? t`Choose an API protocol.`
                  : request.field === "headers"
                    ? t`Check the custom headers.`
                    : t`Reload this connection before saving.`,
      );
      return;
    }
    const { savingLimitOnly } = request;
    setError(null);
    setNotice(null);
    connectionSaving.current = true;
    const pendingOwner = beginPending("connect");
    let committed = false;
    try {
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      const savedConnection = await rpc.models.connect(request.input, {
        context: { spaceId: scope?.spaceId },
      });
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      committed = true;
      if (scope)
        setConnectionSave({
          userId: scope.userId,
          spaceId: scope.spaceId,
          spaceGeneration,
          credential: savedConnection,
        });
      setApiKey("");
      setHeaderRows(null);
      const { inferenceStatus } = savedConnection;
      const unconfirmed = inferenceStatus !== undefined && inferenceStatus !== "accepted";
      setNotice(
        unconfirmed ? `${t`Saved.`} ${modelInferenceTestMessage(inferenceStatus)}` : t`Saved.`,
      );
      detailScrollRef.current?.scrollTo({ top: 0 });
      const effective = await refresh(savedConnection.id);
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      if (unconfirmed) return;
      setNotice(
        isOpenAiCompatible ||
          savingLimitOnly ||
          !effective ||
          (effective.defaultModelCredentialId !== undefined &&
            (effective.defaultModelCredentialId !== savedConnection.id ||
              effective.defaultModel !== selected.id))
          ? t`Saved.`
          : t`Connected and using ${selected.label}.`,
      );
    } catch (err) {
      if (operationCurrent(revision, scope, spaceGeneration)) {
        const rejected = modelConnectInferenceRejection(err);
        setError(
          committed
            ? t`Could not load model settings`
            : rejected
              ? modelInferenceTestMessage(rejected)
              : errorText(err, t`Could not connect this provider`),
        );
      }
    } finally {
      connectionSaving.current = false;
      finishPending(pendingOwner);
    }
  }

  async function disconnectCredential() {
    const revision = selectionRevisionRef.current;
    const scope = me;
    const spaceGeneration = currentSpaceSelectionGeneration();
    if (!selected || !credential) return;
    cancelOAuthAttempt();
    setError(null);
    setNotice(null);
    const pendingOwner = beginPending("disconnect");
    try {
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      const result = await rpc.models.disconnect(
        {
          provider: credential.provider,
          credentialId: credential.id,
          expectedRevision: connectionRevision,
        },
        { context: { spaceId: scope?.spaceId } },
      );
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      setApiKey("");
      setThinkingLevel(null);
      await refresh();
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      detailScrollRef.current?.scrollTo({ top: 0 });
      if (result?.remoteRevocationConfirmed === false) {
        setError(
          t`Disconnected locally. Remote revocation was not confirmed; disconnect the app in ChatGPT settings.`,
        );
      } else {
        setNotice(t`Disconnected ${selected.providerName ?? selected.provider}.`);
      }
    } catch (err) {
      if (operationCurrent(revision, scope, spaceGeneration))
        setError(errorText(err, t`Could not disconnect this provider`));
    } finally {
      finishPending(pendingOwner);
    }
  }

  function handleClose() {
    cancelOAuthAttempt(false);
    onClose();
  }

  function beginSelectedSubscriptionSignIn(newRegistration = false) {
    if (!selected || (selected.provider === "chatgpt-plan" && chatgptProfilesError)) return;
    oauthScopeRef.current = {
      scope: me,
      selectionRevision: selectionRevisionRef.current,
      spaceGeneration: currentSpaceSelectionGeneration(),
    };
    setNotice(null);
    const pickFromAccount =
      selected.provider === "openai-codex" &&
      !credential &&
      !explicitModelChoice.current &&
      thinkingLevel === null;
    void startSubscriptionSignIn({
      provider: credential?.provider ?? selected.provider,
      modelId:
        pickFromAccount ||
        (selected.provider === "chatgpt-plan" &&
          (selected.placeholder ||
            newRegistration ||
            !chatgptProfiles.some(
              (profile) => profile.id === chatgptRegistrationId && profile.status === "connected",
            )))
          ? undefined
          : selected.id,
      thinkingLevel: clampCatalogThinkingLevel(
        thinkingLevel,
        selected.thinkingLevels,
      ) as ThinkingLevel | null,
      label: selected.providerName ?? selected.provider,
      ...(selected.provider === "chatgpt-plan"
        ? {
            registrationId: newRegistration ? undefined : chatgptRegistrationId || undefined,
            newRegistration,
          }
        : {}),
    });
  }

  function renderProviderRow(group: (typeof groups)[number], connectedSection: boolean) {
    const rowCredential = credentialByProvider.get(canonicalPiProviderId(group.id));
    const isSelected = canonicalPiProviderId(group.id) === canonicalPiProviderId(provider ?? "");
    const savedModelLabel = rowCredential?.modelId
      ? (group.entries.find((entry) => entry.id === rowCredential.modelId)?.label ??
        rowCredential.modelId)
      : null;
    return (
      <button
        key={group.id}
        type="button"
        disabled={pending === "connect"}
        aria-current={isSelected ? "true" : undefined}
        onClick={() => chooseProvider(group.id)}
        className={`flex w-full items-center gap-3 border-b border-border px-3.5 py-3 text-start last:border-0 ${
          isSelected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
        }`}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] text-foreground">{group.name}</span>
          <span className="mt-0.5 block truncate text-[12px] text-muted-foreground/80">
            {group.id === "chatgpt-plan" && group.entries.every((entry) => entry.placeholder) ? (
              <Trans>Sign in</Trans>
            ) : connectedSection && savedModelLabel ? (
              savedModelLabel
            ) : (
              <>
                <Plural value={group.entries.length} one="# model" other="# models" />
                {" · "}
                {localizedProviderHint(group.entries[0]!)}
              </>
            )}
          </span>
        </span>
        {!connectedSection && rowCredential ? (
          <span className="text-[12px] text-success">
            <Trans>Connected</Trans>
          </span>
        ) : null}
      </button>
    );
  }

  // The staged model's own configuration block: picker, effort, billing note.
  const catalogModelConfig =
    !isOpenAiCompatible && selected && !(provider === "chatgpt-plan" && selected.placeholder) ? (
      <>
        <div className="block text-[13.5px] text-muted-foreground">
          <span>
            <Trans>Model</Trans>
          </span>
          <ModelPicker
            disabled={pending === "connect"}
            options={prioritizeProviderListedModels(
              modelsForProvider,
              credential,
              connectionRevision,
              apiKey,
            )}
            value={selected.id}
            onChange={(nextModelId) => {
              cancelOAuthAttempt();
              selectionRevisionRef.current += 1;
              invalidatePreflight();
              explicitModelChoice.current = true;
              setModelId(nextModelId);
              const nextEntry = modelsForProvider.find((entry) => entry.id === nextModelId);
              setThinkingLevel(
                clampCatalogThinkingLevel(
                  nextModelId === credential?.modelId ? credential?.thinkingLevel : null,
                  nextEntry?.thinkingLevels,
                ) as ThinkingLevel | null,
              );
              setError(null);
              setNotice(null);
            }}
          />
          {directoryStatus ? (
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {directoryStatus.confirmationUnavailable ? (
                <Trans>
                  Confirmation is unavailable for this connection. Choose another model.
                </Trans>
              ) : directoryStatus.notListed ? (
                <Trans>
                  This model is missing from the provider’s list. You can choose another model.
                </Trans>
              ) : (
                <Trans>Confirm this model for the current API key, or choose another.</Trans>
              )}
            </p>
          ) : null}
          {provider !== "chatgpt-plan" && !credential ? (
            <ModelThinkingOptions
              showThinking={false}
              disabled={busy}
              advancedLabel={t`Advanced`}
              maxTokens={maxTokens}
              onMaxTokensChange={(value) => {
                selectionRevisionRef.current += 1;
                setMaxTokens(value);
                setNotice(null);
              }}
              maxTokensLabel={t`Maximum output tokens`}
            />
          ) : null}
        </div>
        {catalogThinkingLevels.length ? (
          <label
            className="mt-4 block text-[13.5px] text-muted-foreground"
            htmlFor="model-thinking-level"
          >
            <Trans>Thinking</Trans>
            <NativeSelect
              id="model-thinking-level"
              className="mt-2 w-full text-foreground"
              value={thinkingLevel ?? ""}
              disabled={busy}
              onChange={(event) => {
                selectionRevisionRef.current += 1;
                setThinkingLevel((event.target.value || null) as ThinkingLevel | null);
                setNotice(null);
              }}
            >
              <NativeSelectOption value="">
                {i18n._({
                  id: "Default ({0})",
                  message: "Default ({0})",
                  values: { "0": thinkingLevelLabel("medium") },
                })}
              </NativeSelectOption>
              {catalogThinkingLevels.map((level) => (
                <NativeSelectOption key={level} value={level}>
                  {thinkingLevelLabel(level)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        {selected.billing && !usingServerCredentials ? (
          <p className="mt-2 text-[13px] leading-[1.5] text-muted-foreground">{selected.billing}</p>
        ) : null}
      </>
    ) : null;

  const chatgptUsageLink =
    provider === "chatgpt-plan" ? (
      <a
        href={CHATGPT_USAGE_SETTINGS_URL}
        target="_blank"
        rel="noreferrer"
        className="ms-3 text-[13px] text-foreground underline underline-offset-4"
      >
        <Trans>Manage usage</Trans>
      </a>
    ) : null;

  // Sign-in/key controls shared between the unconnected connect flow and the
  // connected maintenance area.
  const connectionControls = !isOpenAiCompatible ? (
    <>
      {subscriptionSignIn ? (
        <div className="mt-5 first:mt-0">
          {provider === "chatgpt-plan" && chatgptProfilesError ? (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {chatgptProfilesError}
            </p>
          ) : null}
          {provider === "chatgpt-plan" && !oauth && chatgptProfiles.length > 0 ? (
            <div className="mb-3 flex items-center gap-2">
              <NativeSelect
                aria-label={t`ChatGPT account`}
                disabled={busy}
                value={chatgptRegistrationId}
                onChange={(event) => setChatgptRegistrationId(event.target.value)}
              >
                {chatgptProfiles.map((profile) => (
                  <NativeSelectOption key={profile.id} value={profile.id}>
                    {profile.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => beginSelectedSubscriptionSignIn(true)}
              >
                <Trans>Add account</Trans>
              </Button>
            </div>
          ) : null}
          {oauth ? (
            <div className="rounded-xl border border-border px-4 py-3">
              {oauth.mode === "auth-url" ? (
                <>
                  <p className="text-sm leading-[1.5] text-muted-foreground">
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
                        className="text-foreground md:text-[13px]"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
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
                  <p className="text-sm leading-[1.5] text-muted-foreground">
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
                  <div className="mt-2 flex items-center gap-3">
                    <p className="font-mono text-[22px] tracking-[0.2em] text-foreground">
                      {oauth.userCode}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copyOAuthCode(oauth.userCode)}
                    >
                      {codeCopied ? (
                        <Check size={14} strokeWidth={1.8} aria-hidden="true" />
                      ) : (
                        <Copy size={14} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      {codeCopied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
                    </Button>
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">
                    <Plural
                      value={Math.ceil(oauth.expiresInSeconds / 60)}
                      one="Waiting for sign-in — the code expires in about # minute."
                      other="Waiting for sign-in — the code expires in about # minutes."
                    />
                  </p>
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2 -ml-2 text-muted-foreground"
                onClick={() => cancelOAuthAttempt()}
              >
                <Trans>Cancel</Trans>
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || (provider === "chatgpt-plan" && Boolean(chatgptProfilesError))}
              onClick={() => beginSelectedSubscriptionSignIn()}
            >
              {oauthPending ? (
                <Trans>Starting…</Trans>
              ) : credential?.authKind === "oauth" ? (
                <Trans>Sign in again</Trans>
              ) : (
                (selected.oauthLabel ?? t`Sign in`)
              )}
            </Button>
          )}
          {canTestSignIn ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-3"
              disabled={busy || preflightTesting}
              onClick={() => void testOAuthConnection()}
            >
              {modelPreflightTestingLabel(
                preflightTesting && preflightTarget === "sign-in",
                "sign-in",
              )}
            </Button>
          ) : null}
          {chatgptUsageLink}
          {!oauth && selected?.auth === "oauth" && inferenceRequest ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-2 mt-3"
                disabled={busy || preflightTesting}
                onClick={() => void testSelectedConnection("inference")}
              >
                {preflightTesting && preflightTarget === "inference" ? (
                  <Trans>Testing…</Trans>
                ) : (
                  <Trans>Test model</Trans>
                )}
              </Button>
              <p className="mt-2 text-sm text-muted-foreground">
                <Trans>Testing may count toward your subscription usage.</Trans>
              </p>
            </>
          ) : null}
          {selected?.auth === "oauth" && preflightTarget === "inference" ? (
            <div ref={inferenceFeedbackRef}>
              <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
            </div>
          ) : null}
          {preflightTarget === "sign-in" ? (
            <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
          ) : null}
        </div>
      ) : null}

      {acceptsKey || builtinLimitSave ? (
        <div className="mt-5 first:mt-0">
          {isCloudflareGateway ? (
            <>
              <label
                className="block text-[13.5px] text-muted-foreground"
                htmlFor="cloudflare-account-id"
              >
                <Trans>Account ID</Trans>
                <Input
                  id="cloudflare-account-id"
                  value={accountId}
                  onChange={(event) => setAccountId(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-2 h-10 text-foreground"
                />
              </label>
              <label
                className="mt-4 block text-[13.5px] text-muted-foreground"
                htmlFor="cloudflare-gateway-id"
              >
                <Trans>Gateway ID</Trans>
                <Input
                  id="cloudflare-gateway-id"
                  value={gatewayId}
                  onChange={(event) => setGatewayId(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-2 h-10 text-foreground"
                />
              </label>
            </>
          ) : null}
          {acceptsKey ? (
            <label
              className={`block text-[13.5px] text-muted-foreground ${isCloudflareGateway ? "mt-4" : ""}`}
              htmlFor="model-api-key"
            >
              {credential ? (
                <Trans>Replace API key</Trans>
              ) : subscriptionSignIn ? (
                <Trans>Or connect an API key</Trans>
              ) : (
                <Trans>API key</Trans>
              )}
              <Input
                id="model-api-key"
                disabled={pending === "connect"}
                value={apiKey}
                onChange={(event) => updateApiKey(event.target.value)}
                placeholder={credential?.hasKey ? t`Paste a replacement key` : "sk-…"}
                type="password"
                autoComplete="new-password"
                className="mt-2 h-10 text-foreground"
              />
            </label>
          ) : null}
          {acceptsKey && (selected?.catalogProbe || selected?.inferenceProbe) ? (
            <>
              {selected.catalogProbe ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3 rounded-full"
                  disabled={busy || preflightTesting || !catalogRequest}
                  onClick={() => void testSelectedConnection("api-key")}
                >
                  {catalogRequest &&
                  "credentialId" in catalogRequest &&
                  !(preflightTesting && preflightTarget === "api-key") ? (
                    <Trans>Check models</Trans>
                  ) : (
                    modelPreflightTestingLabel(
                      preflightTesting && preflightTarget === "api-key",
                      "api-key",
                    )
                  )}
                </Button>
              ) : null}
              {selected.inferenceProbe ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={selected.catalogProbe ? "ml-2 mt-3 rounded-full" : "mt-3 rounded-full"}
                  disabled={busy || preflightTesting || !inferenceRequest}
                  onClick={() => void testSelectedConnection("inference")}
                >
                  {preflightTesting && preflightTarget === "inference" ? (
                    <Trans>Testing…</Trans>
                  ) : (
                    <Trans>Test model</Trans>
                  )}
                </Button>
              ) : null}
              {preflightTarget === "api-key" || preflightTarget === "inference" ? (
                <div ref={preflightTarget === "inference" ? inferenceFeedbackRef : undefined}>
                  <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
                </div>
              ) : null}
            </>
          ) : null}
          {modelConnectChecksInference(selected, apiKey) ? (
            <p className="mt-3 text-sm text-muted-foreground">
              <Trans>Connecting sends one test request that may incur usage charges.</Trans>
            </p>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            className="mt-3 rounded-full"
            size="sm"
            disabled={
              busy ||
              preflightTesting ||
              unconfirmedDraft ||
              !cloudflareRoutingReady ||
              (!builtinLimitSave && apiKey.trim().length < 8)
            }
            onClick={() => void connectKey()}
          >
            {pending === "connect" ? (
              <Trans>Saving…</Trans>
            ) : builtinLimitSave ? (
              <Trans>Save limits</Trans>
            ) : credential ? (
              <Trans>Replace API key</Trans>
            ) : (
              <Trans>Connect API key</Trans>
            )}
          </Button>
        </div>
      ) : null}

      {selected?.auth === "oauth" && !subscriptionSignIn ? (
        <p className="mt-5 text-sm leading-[1.5] text-muted-foreground first:mt-0">
          <Trans>
            This subscription sign-in is not available in CogineBot yet. Use a deployment credential
            or choose another provider.
          </Trans>
        </p>
      ) : null}
    </>
  ) : null;

  // OpenAI-compatible connections keep an optional key behind a disclosure.
  const compatKeyBlock = isOpenAiCompatible ? (
    <div className="mt-4 space-y-3">
      <details className="text-[13.5px] text-muted-foreground">
        <summary className="w-fit cursor-pointer select-none">
          <Trans>API key</Trans>
        </summary>
        <Input
          aria-label={t`API key`}
          value={apiKey}
          onChange={(event) => updateApiKey(event.target.value)}
          placeholder={credential?.hasKey ? t`Paste a replacement key` : t`Optional`}
          type="password"
          autoComplete="new-password"
          disabled={busy}
          className="mt-2 h-10 text-foreground"
        />
      </details>
      <details className="text-[13.5px] text-muted-foreground">
        <summary className="w-fit cursor-pointer select-none">
          <Trans>Custom headers</Trans>
        </summary>
        <ModelHeadersEditor
          rows={headerRows}
          savedNames={
            sameOpenAiCompatibleBaseUrl(baseUrl, savedBaseUrl) ? credential?.headerNames : []
          }
          onChange={updateHeaderRows}
          disabled={busy}
        />
      </details>
    </div>
  ) : null;

  const compatSaveButton = isOpenAiCompatible ? (
    <div className="mt-5">
      <Button
        type="button"
        variant="secondary"
        className="mt-3 rounded-full"
        size="sm"
        disabled={busy || !openAiCompatibleReady}
        onClick={() => void connectKey()}
      >
        {pending === "connect" ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
      </Button>
    </div>
  ) : null;

  const saveButton =
    credential && (!saveThinkingOnly || thinkingDirty) ? (
      <div className="mt-6">
        <Button
          type="button"
          variant="secondary"
          className="rounded-full"
          size="sm"
          disabled={
            busy ||
            cannotConfirmModel ||
            (isOpenAiCompatible &&
              (!modelId.trim() ||
                !canUseCompatibleModelAsDefault(credential.enabledModelIds, modelId.trim())))
          }
          onClick={() => void setModelDefault()}
        >
          {pending === "default" ? (
            <Trans>Switching…</Trans>
          ) : saveThinkingOnly ? (
            <Trans>Save</Trans>
          ) : (
            <Trans>Use this model</Trans>
          )}
        </Button>
      </div>
    ) : null;

  const description = loading ? (
    <Trans>Loading model catalog…</Trans>
  ) : localOwner ? (
    <Trans>Models for the server owner’s default space.</Trans>
  ) : (
    <Trans>Choose which connected model CogineBot uses.</Trans>
  );

  const body = (
    <>
      {!embedded ? (
        <DialogHeader className="flex-row items-start justify-between px-6 pt-6 sm:px-8 sm:pt-7">
          <div>
            <DialogTitle className="text-2xl text-foreground">
              <Trans>Models</Trans>
            </DialogTitle>
            <DialogDescription className="mt-1 text-[13.5px] text-muted-foreground/70">
              {description}
            </DialogDescription>
          </div>
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={t`Close model settings`} />}
          >
            <X />
          </DialogClose>
        </DialogHeader>
      ) : (
        <p className="px-6 pt-1 text-[13.5px] text-muted-foreground/70 sm:px-8">{description}</p>
      )}

      <div className={`mx-6 sm:mx-8 ${embedded ? "mt-4" : "mt-5"}`}>
        <div className="flex items-baseline gap-3">
          <span className="shrink-0 text-[12.5px] uppercase tracking-[0.08em] text-muted-foreground/80">
            <Trans>Active model</Trans>
          </span>
          <span className="truncate text-[15px] text-foreground">
            {me?.defaultModelUnavailable
              ? t`Unavailable`
              : (currentEntry?.label ?? me?.defaultModel ?? t`Deployment default`)}
          </span>
          <span className="truncate text-[13px] text-muted-foreground">
            {me?.defaultModelUnavailable
              ? null
              : (currentEntry?.providerName ??
                me?.defaultProvider ?? <Trans>Configured by deployment</Trans>)}
          </span>
          {activeThinkingLabel ? (
            <span className="shrink-0 text-[13px] text-muted-foreground">
              <Trans>Thinking: {activeThinkingLabel}</Trans>
            </span>
          ) : null}
        </div>
        {!localOwner && me?.defaultModelUnavailable !== undefined ? (
          <ModelDefaultSettings
            key={defaultsRevision}
            busy={busy}
            label={({ provider, modelId }) => {
              const entry = catalog.find(
                (candidate) => candidate.id === modelId && candidate.provider === provider,
              );
              return `${entry?.label ?? modelId} · ${entry?.providerName ?? provider}`;
            }}
            begin={beginPreferenceWrite}
            finish={finishPreferenceWrite}
            onChange={async () => {
              try {
                if (await refresh(undefined, { keepConnectionState: true }))
                  setThinkingRevision((value) => value + 1);
              } catch (err) {
                if (contextCurrent()) setError(errorText(err, t`Could not load model defaults`));
              }
            }}
          />
        ) : null}
        {!localOwner && me?.thinkingDefaultsAvailable ? (
          <ThinkingDefaultSettings
            key={`${defaultsRevision}:${thinkingRevision}`}
            busy={busy}
            begin={beginPreferenceWrite}
            finish={finishPreferenceWrite}
            onRead={setThinkingDefaults}
          />
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-hidden px-6 py-6 sm:px-8 md:flex-row">
        <div className="flex min-h-0 shrink-0 flex-col md:w-[310px]">
          <div className="mb-3 text-[13.5px] text-muted-foreground">
            <Trans>Providers</Trans>
          </div>
          <label className="sr-only" htmlFor="model-provider-search">
            <Trans>Search providers</Trans>
          </label>
          <Input
            id="model-provider-search"
            value={providerQuery}
            onChange={(event) => setProviderQuery(event.target.value)}
            placeholder={t`Search providers`}
            className="h-10 rounded-xl px-3.5"
          />
          <div className="rk-scroll mt-3 max-h-[240px] overflow-y-auto rounded-xl border border-border md:min-h-0 md:max-h-none md:flex-1">
            {filteredGroups.length ? (
              <>
                {connectedGroups.length ? (
                  <>
                    <p className="border-b border-border px-3.5 pb-1.5 pt-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
                      <Trans>Connected</Trans>
                    </p>
                    {connectedGroups.map((group) => renderProviderRow(group, true))}
                    {otherGroups.length ? (
                      <p className="border-b border-border px-3.5 pb-1.5 pt-3 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
                        <Trans>All providers</Trans>
                      </p>
                    ) : null}
                  </>
                ) : null}
                {otherGroups.map((group) => renderProviderRow(group, false))}
              </>
            ) : (
              <p className="px-3.5 py-4 text-[13px] text-muted-foreground">
                <Trans>No providers found.</Trans>
              </p>
            )}
          </div>
        </div>

        <div ref={detailScrollRef} className="rk-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
          {error ? (
            <div>
              <p className="mb-4 text-sm text-destructive" role="alert">
                {error}
              </p>
              {!loading && catalog.length === 0 ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    if (!contextCurrent()) return;
                    setLoading(true);
                    void refresh()
                      .then(() => {
                        if (contextCurrent()) setError(null);
                      })
                      .catch((error: unknown) => {
                        if (contextCurrent())
                          setError(errorText(error, t`Could not load model settings`));
                      })
                      .finally(() => {
                        if (contextCurrent()) setLoading(false);
                      });
                  }}
                >
                  <Trans>Retry</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}
          {notice ? (
            <p className="mb-4 text-sm text-success" role="status">
              {notice}
            </p>
          ) : null}
          {selected ? (
            <>
              {isOpenAiCompatible ? (
                <div className="block text-[13.5px] text-muted-foreground">
                  <label className="mb-4 block" htmlFor="model-connection">
                    <Trans>Connection</Trans>
                    <NativeSelect
                      id="model-connection"
                      aria-label={t`Connection`}
                      className="mt-2 w-full text-foreground"
                      value={connectionId ?? ""}
                      disabled={busy}
                      onChange={(event) => chooseProvider(provider, event.target.value || null)}
                    >
                      {connectionId &&
                      !providerConnections.some((entry) => entry.id === connectionId) ? (
                        <NativeSelectOption value={connectionId}>
                          <Trans>Unavailable connection</Trans>
                        </NativeSelectOption>
                      ) : null}
                      {providerConnections.map((entry) => (
                        <NativeSelectOption key={entry.id} value={entry.id}>
                          {connectionLabels.get(entry.id)}
                        </NativeSelectOption>
                      ))}
                      <NativeSelectOption value="">
                        <Trans>New connection</Trans>
                      </NativeSelectOption>
                    </NativeSelect>
                  </label>
                  <label className="block" htmlFor="model-base-url">
                    <Trans>Server URL</Trans>
                    <Input
                      id="model-base-url"
                      value={baseUrl}
                      onChange={(event) => updateBaseUrl(event.target.value)}
                      aria-label={t`OpenAI-compatible server URL`}
                      placeholder="http://127.0.0.1:8000/v1"
                      autoComplete="off"
                      className="mt-2 h-10 text-foreground"
                    />
                  </label>
                  <label className="mt-4 block" htmlFor="model-api-protocol">
                    <Trans>API protocol</Trans>
                    <NativeSelect
                      id="model-api-protocol"
                      aria-label={t`API protocol`}
                      value={apiProtocol}
                      disabled={busy}
                      onChange={(event) => updateApiProtocol(event.target.value)}
                      className="mt-2 w-full text-foreground"
                    >
                      {apiProtocol === "" ? (
                        <NativeSelectOption value="" disabled>
                          <Trans>Choose a protocol</Trans>
                        </NativeSelectOption>
                      ) : null}
                      <NativeSelectOption value="chat-completions">
                        Chat Completions
                      </NativeSelectOption>
                      <NativeSelectOption value="responses">Responses</NativeSelectOption>
                      <NativeSelectOption value="anthropic-messages">
                        Anthropic Messages
                      </NativeSelectOption>
                    </NativeSelect>
                  </label>
                  {compatKeyBlock}
                  <details className="mt-2 text-[13px] leading-[1.5] text-muted-foreground">
                    <summary className="w-fit cursor-pointer select-none">
                      <Trans>Setup help</Trans>
                    </summary>
                    <p className="mt-1">
                      {t`Paste the OpenAI-compatible address from your server. CogineBot adds /v1 if needed.`}
                    </p>
                  </details>
                  <div className="mt-3 flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || probing || !effectiveBaseUrl}
                      onClick={() => void probeServerModels()}
                    >
                      {probing ? <Trans>Finding…</Trans> : <Trans>Find models</Trans>}
                    </Button>
                  </div>
                  {preflightTarget === "compatible" ? (
                    <ModelPreflightFeedback success={null} failure={preflightFailure} />
                  ) : null}
                  {connectionReferences.length ? (
                    <details className="mt-3 text-sm">
                      <summary>
                        <Trans>Used by</Trans> ({connectionReferences.length})
                      </summary>
                      <ul className="mt-2 space-y-1">
                        {connectionReferences.map((entry) => (
                          <li key={`${entry.kind}:${entry.id}:${entry.spaceId}`}>
                            {entry.name}
                            {entry.modelId ? ` · ${entry.modelId}` : ""}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  {credential ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="mt-2"
                      disabled={busy}
                      onClick={() => setConfirmDisconnect(true)}
                    >
                      <Trans>Disconnect</Trans>
                    </Button>
                  ) : null}
                  <div className="mt-4 block">
                    <span>
                      <Trans>Model</Trans>
                    </span>
                    {compatibleRows.includes(modelId) ? (
                      <NativeSelect
                        className="mt-2 w-full text-foreground"
                        value={modelId}
                        onChange={(event) => {
                          cancelOAuthAttempt();
                          selectionRevisionRef.current += 1;
                          invalidatePreflight();
                          stageCompatibleModelId(event.target.value);
                          setError(null);
                          setNotice(null);
                        }}
                        aria-label={t`Models from server`}
                      >
                        {defaultModelOptions.map((id) => (
                          <NativeSelectOption key={id} value={id}>
                            {id}
                          </NativeSelectOption>
                        ))}
                        <NativeSelectOption value="">
                          <Trans>Other model…</Trans>
                        </NativeSelectOption>
                      </NativeSelect>
                    ) : (
                      <Input
                        value={modelId}
                        onChange={(event) => {
                          cancelOAuthAttempt();
                          selectionRevisionRef.current += 1;
                          invalidatePreflight();
                          stageCompatibleModelId(event.target.value);
                          setError(null);
                          setNotice(null);
                        }}
                        aria-label={t`Model id`}
                        placeholder="exact-model-id"
                        className="mt-2 h-10 text-foreground"
                      />
                    )}
                    {compatibleRows.length > 10 ? (
                      <Input
                        aria-label={t`Search models`}
                        placeholder={t`Search models`}
                        value={compatibleQuery}
                        onChange={(event) => setCompatibleQuery(event.target.value)}
                        className="mt-3"
                      />
                    ) : null}
                    {compatibleRows.length ? (
                      <div className="mt-3 grid gap-2">
                        {compatibleRows
                          .filter(
                            (id) =>
                              !compatibleQuery.trim() || matchesSearchQuery(compatibleQuery, id),
                          )
                          .map((id) => (
                            <Label key={id} className="font-normal text-foreground">
                              <Checkbox
                                checked={id === modelId || enabledModelIds.includes(id)}
                                disabled={busy || id === modelId}
                                onCheckedChange={(checked) => {
                                  selectionRevisionRef.current += 1;
                                  setEnabledModelIds((current) =>
                                    toggleEnabledModelId(current, id, checked),
                                  );
                                  setNotice(null);
                                }}
                              />
                              <span className="min-w-0 break-all">{id}</span>
                            </Label>
                          ))}
                      </div>
                    ) : null}
                    {probeModels.length && !compatibleRows.includes(modelId) ? (
                      <Button
                        type="button"
                        variant="link"
                        className="mt-2 h-auto px-0 text-[13px] text-muted-foreground underline"
                        onClick={() => {
                          selectionRevisionRef.current += 1;
                          invalidatePreflight();
                          stageCompatibleModelId(probeModels[0] ?? "");
                        }}
                      >
                        <Trans>Use a found model</Trans>
                      </Button>
                    ) : null}
                  </div>
                  <ModelThinkingOptions
                    reasoning={modelReasoning}
                    onReasoningChange={
                      credential
                        ? undefined
                        : (value) => {
                            selectionRevisionRef.current += 1;
                            setReasoning(value);
                            if (!value) setThinkingLevel(null);
                            setNotice(null);
                          }
                    }
                    disabled={busy}
                    advancedLabel={credential ? t`Thinking` : t`Advanced`}
                    thinkingLabel={t`Supports thinking`}
                    thinkingLevel={thinkingLevel}
                    onThinkingLevelChange={(value) => {
                      selectionRevisionRef.current += 1;
                      setThinkingLevel(value as ThinkingLevel | null);
                      setNotice(null);
                    }}
                    thinkingLevelOptions={compatibleThinkingLevels(apiProtocol).map((value) => ({
                      value,
                      label: thinkingLevelLabel(value as ThinkingLevel),
                    }))}
                    thinkingLevelLabel={connectionEffortLabel}
                    thinkingLevelDefaultLabel={t`Default`}
                    maxTokens={maxTokens}
                    onMaxTokensChange={
                      credential
                        ? undefined
                        : (value) => {
                            selectionRevisionRef.current += 1;
                            setMaxTokens(value);
                            setNotice(null);
                          }
                    }
                    maxTokensLabel={t`Maximum output tokens`}
                    contextWindow={contextWindow}
                    onContextWindowChange={
                      credential
                        ? undefined
                        : (value) => {
                            selectionRevisionRef.current += 1;
                            setContextWindow(value);
                            setNotice(null);
                          }
                    }
                    contextWindowLabel={t`Context limit`}
                    supportsImages={supportsImages}
                    onSupportsImagesChange={
                      credential
                        ? undefined
                        : (value) => {
                            selectionRevisionRef.current += 1;
                            setSupportsImages(value);
                            setNotice(null);
                          }
                    }
                    imagesLabel={t`Supports images`}
                    maxImagesPerPrompt={maxImagesPerPrompt}
                    onMaxImagesPerPromptChange={
                      credential
                        ? undefined
                        : (value) => {
                            selectionRevisionRef.current += 1;
                            setMaxImagesPerPrompt(value);
                            setNotice(null);
                          }
                    }
                    maxImagesLabel={t`Maximum images per request`}
                  />
                </div>
              ) : null}
              {credential &&
              settingsModelId &&
              (!isOpenAiCompatible ||
                credential.enabledModelIds?.includes(settingsModelId) ||
                credential.modelId === settingsModelId) ? (
                <ModelSettingsPanel
                  key={`${credential.id}:${settingsModelId}`}
                  credential={credential}
                  modelId={settingsModelId}
                  entry={selected}
                  spaceId={me?.spaceId}
                  connectionPending={pending === "connect" || oauthPending}
                  onSaved={async () => {
                    const current = () =>
                      settingsSelectionRevision === selectionRevisionRef.current &&
                      contextCurrent();
                    if (!current()) throw new Error(t`Could not load model settings`);
                    const applied = await refresh(credential.id, { keepForm: true });
                    if (!applied || !current()) throw new Error(t`Could not load model settings`);
                  }}
                />
              ) : null}
              {isOpenAiCompatible ? (
                <>
                  {compatSaveButton}
                  {saveButton}
                </>
              ) : credential ? (
                <>
                  {/* The key may be the default in another space while this one runs on server
                      credentials; saving here switches this space to the key. */}
                  {canonicalPiProviderId(provider) ===
                  canonicalPiProviderId(me?.hostCredentialProvider ?? "") ? (
                    <div className="mb-5">{serverCredentialsNote}</div>
                  ) : null}
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[15px] text-foreground">
                        <Trans>Connected · {credential.label}</Trans>
                      </div>
                      <div className="mt-0.5 text-[13px] text-muted-foreground">
                        <Trans>Stored securely. Never shown here.</Trans>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="-mr-2 shrink-0 text-muted-foreground"
                      disabled={busy}
                      onClick={() => setConfirmDisconnect(true)}
                    >
                      {pending === "disconnect" ? (
                        <Trans>Disconnecting…</Trans>
                      ) : (
                        <Trans>Disconnect</Trans>
                      )}
                    </Button>
                  </div>
                  <div className="mt-5">{catalogModelConfig}</div>
                  {saveButton}
                  <div className="mt-6 border-t border-border pt-5">{connectionControls}</div>
                </>
              ) : canonicalPiProviderId(provider) ===
                canonicalPiProviderId(me?.hostCredentialProvider ?? "") ? (
                <>
                  {serverCredentialsNote}
                  {ownKeyProvider !== provider ? chatgptUsageLink : null}
                  <details
                    className="mt-5 text-sm text-muted-foreground"
                    open={ownKeyProvider === provider}
                    onToggle={(event) =>
                      setOwnKeyProvider(event.currentTarget.open ? provider : null)
                    }
                  >
                    <summary className="w-fit cursor-pointer select-none">
                      <Trans>Use your own key</Trans>
                    </summary>
                    <div className="mt-5">{connectionControls}</div>
                    <div className="mt-6">{catalogModelConfig}</div>
                  </details>
                </>
              ) : (
                <>
                  <p className="text-sm leading-[1.5] text-muted-foreground">
                    <Trans>Connect this provider to use it as your personal model.</Trans>
                  </p>
                  {connectionControls}
                  <div className="mt-6">{catalogModelConfig}</div>
                </>
              )}
            </>
          ) : loading ? (
            <p className="text-muted-foreground">
              <Trans>Loading model catalog…</Trans>
            </p>
          ) : (
            <p className="text-muted-foreground">
              <Trans>No model catalog is available.</Trans>
            </p>
          )}
          {unresolvedReferences.length ? (
            <details className="mt-6 text-sm text-muted-foreground">
              <summary>
                <Trans>Choose a connection for saved models</Trans>
              </summary>
              <ul className="mt-2 space-y-1">
                {unresolvedReferences.map((entry) => (
                  <li key={`${entry.kind}:${entry.id}:${entry.spaceId}`}>
                    {entry.name}
                    {entry.modelId ? ` · ${entry.modelId}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {!localOwner && me ? (
            <ApprovalModelSettings
              key={JSON.stringify([me.userId, me.spaceId])}
              connections={credentials}
              onSaved={refreshReferences}
            />
          ) : null}
          {me ? (
            <ModelBackupsSettings
              userId={me.userId}
              spaceId={me.spaceId}
              catalog={catalog}
              credentials={credentials}
              connectionSave={connectionSave}
            />
          ) : null}
        </div>
      </div>
      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Disconnect {disconnectName}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>This removes the connection from every space.</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {connectionReferences.length ? (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {connectionReferences.map((entry) => (
                <li key={`${entry.kind}:${entry.id}:${entry.spaceId}`}>
                  {entry.name}
                  {entry.modelId ? ` · ${entry.modelId}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {blockingConnectionReferences.length ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Choose another model for these items before disconnecting.</Trans>
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending === "disconnect" || blockingConnectionReferences.length > 0}
              onClick={() => {
                setConfirmDisconnect(false);
                void disconnectCredential();
              }}
            >
              <Trans>Disconnect</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );

  if (embedded) {
    return (
      <div data-testid="model-settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {body}
      </div>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[760px] max-h-[calc(100%-2rem)] w-[1080px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-card p-0 sm:max-w-[1080px]"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}

function ModelPicker({
  options,
  value,
  disabled,
  onChange,
}: {
  options: ModelCatalogEntry[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.id === value),
  );
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(selectedIndex);
  const filteredOptions = useMemo(() => filterModelCatalog(options, query), [options, query]);
  const groups = useMemo(() => {
    const grouped = new Map<string, ModelCatalogEntry[]>();
    for (const option of filteredOptions) {
      const key = option.providerName ?? option.provider;
      const list = grouped.get(key);
      if (list) list.push(option);
      else grouped.set(key, [option]);
    }
    return [...grouped].map(([name, entries]) => ({ name, entries }));
  }, [filteredOptions]);
  const groupRanges = useMemo(() => {
    let index = 0;
    return groups.map((group) => {
      const start = index;
      index += group.entries.length;
      return { name: group.name, start, entries: group.entries };
    });
  }, [groups]);

  useEffect(() => {
    setHighlightedIndex(selectedIndex);
    setOpen(false);
  }, [selectedIndex, value]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    searchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  function choose(index: number) {
    const option = filteredOptions[index];
    if (!option) return;
    onChange(option.id);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function moveHighlight(index: number) {
    const count = filteredOptions.length;
    if (count === 0) return;
    const next = ((index % count) + count) % count;
    setHighlightedIndex(next);
    const option = optionRefs.current[next];
    option?.scrollIntoView({ block: "nearest" });
    // Keep typing focus on the search field; only follow highlight when an option
    // already has focus (e.g. after Tab / prior option key nav).
    if (document.activeElement !== searchRef.current) {
      option?.focus();
    }
  }

  function activeOptionIndex() {
    return highlightedIndex >= 0 && highlightedIndex < filteredOptions.length
      ? highlightedIndex
      : 0;
  }

  function optionDomId(index: number) {
    return `${listboxId}-option-${index}`;
  }

  const activeDescendantId =
    filteredOptions.length > 0 ? optionDomId(activeOptionIndex()) : undefined;

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(activeOptionIndex() + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(activeOptionIndex() - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(0);
    } else if (event.key === "End") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      moveHighlight(filteredOptions.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      choose(activeOptionIndex());
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  function onTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(true);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      setHighlightedIndex(Math.max(0, filteredOptions.length - 1));
    }
  }

  function onOptionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveHighlight(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveHighlight(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveHighlight(filteredOptions.length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(index);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  return (
    <div ref={rootRef} className="relative mt-2">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-label={t`Model`}
        aria-controls={listboxId}
        aria-expanded={open && !disabled}
        aria-haspopup="listbox"
        className="flex h-10 w-full items-center justify-between rounded-lg border border-input bg-transparent px-3 text-start text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
        onClick={() => setOpen((current) => !current)}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="min-w-0 truncate">{options[selectedIndex]?.label}</span>
        <span className="ml-3 shrink-0 text-muted-foreground" aria-hidden="true">
          <ChevronDown size={16} strokeWidth={1.8} />
        </span>
      </button>
      {open && !disabled ? (
        <div className="absolute left-0 right-0 top-full z-20 mt-2 overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10">
          <input
            ref={searchRef}
            type="text"
            value={query}
            role="combobox"
            aria-label={t`Search models`}
            aria-controls={listboxId}
            aria-expanded={open}
            aria-autocomplete="list"
            aria-activedescendant={activeDescendantId}
            placeholder={t`Search`}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightedIndex(0);
            }}
            onKeyDown={onSearchKeyDown}
            className="w-full border-b border-border bg-transparent px-3 py-2.5 text-[13.5px] text-foreground outline-none placeholder:text-muted-foreground/80"
          />
          <div
            id={listboxId}
            role="listbox"
            aria-label={t`Model options`}
            className="rk-scroll max-h-64 overflow-y-auto py-1"
          >
            {groupRanges.map((group) => (
              <div key={group.name}>
                {groupRanges.length > 1 ? (
                  <p className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground/80">
                    {group.name}
                  </p>
                ) : null}
                {group.entries.map((option, groupIndex) => {
                  const index = group.start + groupIndex;
                  return (
                    <ModelOption
                      key={`${option.provider}:${option.id}`}
                      option={option}
                      optionDomId={optionDomId(index)}
                      index={index}
                      value={value}
                      highlighted={highlightedIndex === index}
                      optionRefs={optionRefs}
                      choose={choose}
                      onOptionKeyDown={onOptionKeyDown}
                    />
                  );
                })}
              </div>
            ))}
            {filteredOptions.length === 0 ? (
              <p className="px-3 py-2 text-[13px] text-muted-foreground">
                <Trans>No matching models</Trans>
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ModelOption({
  option,
  optionDomId,
  index,
  value,
  highlighted,
  optionRefs,
  choose,
  onOptionKeyDown,
}: {
  option: ModelCatalogEntry;
  optionDomId: string;
  index: number;
  value: string;
  highlighted: boolean;
  optionRefs: RefObject<Array<HTMLButtonElement | null>>;
  choose: (index: number) => void;
  onOptionKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
}) {
  const { t } = useLingui();
  return (
    <button
      id={optionDomId}
      ref={(element) => {
        optionRefs.current[index] = element;
      }}
      type="button"
      role="option"
      aria-selected={option.id === value}
      tabIndex={highlighted ? 0 : -1}
      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-start text-[13.5px] text-foreground outline-none hover:bg-accent focus-visible:bg-accent ${
        highlighted ? "bg-accent" : ""
      }`}
      onClick={() => choose(index)}
      onKeyDown={(event) => onOptionKeyDown(event, index)}
    >
      <span className="min-w-0 truncate">{option.label}</span>
      <span className="flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground">
        {option.billing.toLowerCase().includes("free") ? t`Free` : null}
        {option.id === value ? (
          <Check size={14} strokeWidth={2} className="text-foreground" aria-hidden="true" />
        ) : null}
      </span>
    </button>
  );
}
