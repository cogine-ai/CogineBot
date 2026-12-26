import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  Me,
  ModelApiProtocol,
  ModelCatalogProbeResult,
  ModelCredentialReference,
  ModelHeaderRow,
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
  compatibleConnectionReady,
  compatibleModelRows,
  connectionFormFields,
  connectionFormModelId,
  createModelProbe,
  credentialModelSettings,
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
  DialogHeader,
  Input,
  Label,
  ModelThinkingOptions,
  NativeSelect,
  NativeSelectOption,
  Spinner,
} from "@rakazo/ui-web";
import { Check, ChevronRight, Copy, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ModelPreflightFeedback,
  modelPreflightTestingLabel,
} from "../components/ModelConnectionPreflightNotice";
import { ModelHeadersEditor } from "../components/ModelHeadersEditor";
import { useCopyText } from "../lib/copy-text";
import type { ModelCatalogEntry, ModelCredential } from "../lib/model-auth";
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
import { ImageModelDefaultRow } from "./ImageModelSettings";
import type { ModelConnectionSave } from "./ModelBackupsSettings";
import { ModelBackupsSettings } from "./ModelBackupsSettings";
import {
  connectedModelChoices,
  DefaultThinkingSetting,
  useModelDefaultSettings,
} from "./ModelDefaultSettings";
import { ModelSettingsTitle } from "./ModelSettingsTitle";
import {
  modelSettingsGroupLabel as groupLabel,
  modelSettingsCard as settingsGroup,
  modelSettingsRow as settingsRow,
} from "./model-settings-layout";
import { ModelSettingsPanel } from "./model-settings-panel";

function preferredConnection(connections: ModelCredential[], provider: string, id?: string | null) {
  const candidates = connections.filter(
    (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider),
  );
  return (
    candidates.find((entry) => entry.id === id) ??
    candidates.find((entry) => entry.isDefault) ??
    candidates.find((entry) => entry.modelId) ??
    candidates[0]
  );
}

function editableConnectionModel(
  input: Omit<Parameters<typeof connectionFormModelId>[0], "credential"> & {
    credential?: ModelCredential;
  },
) {
  return (
    connectionFormModelId(input) ||
    (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? (input.credential?.enabledModelIds?.[0] ?? "")
      : "")
  );
}

function ModelListSearch({
  label,
  value,
  onChange,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <div className="sticky top-0 z-10 border-b border-border bg-popover pb-3 pt-4">
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-3 top-3 size-4 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          autoFocus={autoFocus}
          aria-label={label}
          placeholder={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-10 rounded-[11px] ps-9"
        />
      </div>
    </div>
  );
}

export function ModelSettingsOverlay({
  onClose,
  embedded = false,
  localOwner = false,
  spaceName,
  onSubpageChange,
  onScrollChange,
}: {
  onClose: () => void;
  /** Render panel body only for the shared Settings shell. */
  embedded?: boolean;
  localOwner?: boolean;
  spaceName?: string;
  onSubpageChange?: (page: { title: string; back: () => void } | null) => void;
  onScrollChange?: (scrolled: boolean) => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const boundSpaceId = useBoundSpaceId();
  const contextCurrent = useSpaceRpcCurrent();
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const connectionLabels = useMemo(() => modelConnectionChoiceLabels(credentials), [credentials]);
  const [connectionSave, setConnectionSave] = useState<ModelConnectionSave | null>(null);
  const [backupCount, setBackupCount] = useState(0);
  const [chatgptProfiles, setChatgptProfiles] = useState<
    Awaited<ReturnType<typeof rpc.models.chatgptProfiles>>
  >([]);
  const [chatgptRegistrationId, setChatgptRegistrationId] = useState("");
  const [chatgptProfilesError, setChatgptProfilesError] = useState<string | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [defaultsRevision, setDefaultsRevision] = useState(0);
  const [thinkingRevision, setThinkingRevision] = useState(0);
  const [view, setView] = useState<
    "main" | "provider" | "add" | "connect" | "backups" | "approval"
  >("main");
  const mainScrollTop = useRef(0);
  const [replaceKey, setReplaceKey] = useState(false);
  const preferenceWriteOwner = useRef<number | null>(null);
  const [provider, setProvider] = useState("");
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [connectionRevision, setConnectionRevision] = useState<number | undefined>();
  const [savedBaseUrl, setSavedBaseUrl] = useState<string | undefined>();
  const [referenceRevision, setReferenceRevision] = useState(0);
  const refreshReferences = useCallback(() => setReferenceRevision((revision) => revision + 1), []);
  const [references, setReferences] = useState<ModelCredentialReference[]>([]);
  const [providerQuery, setProviderQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [scrolled, setScrolled] = useState(false);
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
  const writingModelSettings = useRef(false);
  const [modelSettingsBusy, setModelSettingsBusy] = useState(false);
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
  const modelCheckFeedbackRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (preflightFailure || (preflightTarget === "inference" && preflightSuccess)) {
      modelCheckFeedbackRef.current?.scrollIntoView?.({ block: "center" });
    }
  }, [preflightTarget, preflightSuccess, preflightFailure]);
  const preflightRevisionRef = useRef(0);
  const checkedConnectionRef = useRef<{ credentialId: string; expectedRevision: number } | null>(
    null,
  );
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const refreshRevisionRef = useRef(0);
  const selectionRevisionRef = useRef(0);
  const lastBackRevision = useRef(0);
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
      await refresh(credential.id, {
        preferredModelId: credential.modelId ?? undefined,
      });
      if (
        controller.signal.aborted ||
        !operationCurrent(owner.selectionRevision, owner.scope, owner.spaceGeneration)
      )
        return;
      if (view === "connect") {
        setView("provider");
        setNotice(t`Connected. Pick a model to set as default.`);
      } else {
        setNotice(t`Saved.`);
      }
    },
  });

  async function refresh(
    preferredConnectionId?: string,
    {
      keepForm = false,
      keepConnectionState = false,
      preferredModelId,
      selectionRevision = selectionRevisionRef.current,
    }: {
      keepForm?: boolean;
      keepConnectionState?: boolean;
      preferredModelId?: string;
      selectionRevision?: number;
    } = {},
  ) {
    const refreshRevision = ++refreshRevisionRef.current;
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
    setThinkingRevision((revision) => revision + 1);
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
    const nextCredential = preferredConnection(
      nextCredentials,
      nextProvider,
      preferredConnectionId ?? connectionId,
    );
    const nextConnectionCatalog = withConnectionCatalogModels(nextCatalog, nextCredential);
    const nextModel = editableConnectionModel({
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
  const connectedProviderIds = useMemo(
    () => new Set(credentials.map((entry) => canonicalPiProviderId(entry.provider))),
    [credentials],
  );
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
        Number(a.id === OPENAI_COMPATIBLE_PROVIDER_ID) -
          Number(b.id === OPENAI_COMPATIBLE_PROVIDER_ID) ||
        Number(connectedProviderIds.has(canonicalPiProviderId(b.id))) -
          Number(connectedProviderIds.has(canonicalPiProviderId(a.id))),
    );
  }, [groups, providerQuery, connectedProviderIds]);
  const connectedGroups = groups.filter(({ id }) =>
    connectedProviderIds.has(canonicalPiProviderId(id)),
  );
  const choices = useMemo(
    () => connectedModelChoices(catalog, credentials),
    [catalog, credentials],
  );
  const activeChoice = me?.defaultModelUnavailable
    ? undefined
    : choices.find(
        (choice) =>
          choice.credentialId === me?.defaultModelCredentialId &&
          choice.modelId === me?.defaultModel &&
          canonicalPiProviderId(choice.provider) ===
            canonicalPiProviderId(me?.defaultProvider ?? ""),
      );
  const localCredential = localOwner
    ? credentials.find((entry) => entry.id === activeChoice?.credentialId)
    : undefined;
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
  const signInLabel =
    provider === "chatgpt-plan"
      ? t`Continue with ChatGPT`
      : provider === "openai-codex"
        ? t`Sign in with ChatGPT Plus/Pro`
        : provider === "github-copilot"
          ? t`Sign in with GitHub Copilot`
          : provider === "anthropic"
            ? t`Sign in with Claude Pro/Max`
            : provider === "xai"
              ? t`Sign in with SuperGrok or X Premium`
              : provider === "opencode-go"
                ? t`Sign in with OpenCode Go`
                : provider === "opencode"
                  ? t`Sign in with OpenCode`
                  : t`Sign in`;
  const billingNote =
    provider === "chatgpt-plan"
      ? t`Uses your ChatGPT plan.`
      : provider === "openai-codex"
        ? t`Uses your OpenAI subscription.`
        : provider === "github-copilot"
          ? t`Uses your Copilot subscription.`
          : provider === "xai"
            ? t`Uses your xAI key or subscription.`
            : provider === "local" || provider === "scripted" || !selected?.billing
              ? null
              : selected?.auth !== "oauth"
                ? t`Uses your ${selectedProviderName} API key.`
                : null;
  const referenceLabel = (entry: ModelCredentialReference) =>
    entry.kind === "space-default"
      ? t({ id: "modelSettings.spaceDefault", message: "Space default" })
      : entry.kind === "image-default"
        ? t`Image generation`
        : entry.kind === "backup"
          ? t`Backup models`
          : entry.name;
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
    (entry) => entry.kind !== "space-default" && entry.kind !== "image-default",
  );
  const unresolvedReferences = references.filter((entry) => entry.unresolved);
  const unconfirmedDraft = selected?.draftCatalogModel === "unconfirmed";
  const directoryStatus = selectedModelDirectoryStatus(
    credential,
    connectionRevision,
    selected?.id,
    apiKey,
    unconfirmedDraft,
  );
  const acceptsKey = selected?.auth !== "oauth";
  const subscriptionSignIn = selected?.signIn !== undefined;
  const canTestSignIn = selected?.provider !== "openai-codex" || credential !== undefined;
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
  const defaultSettings = useModelDefaultSettings({
    choices,
    credentialId: me?.defaultModelCredentialId,
    spaceName,
    busy,
    loading,
    modelRevision: defaultsRevision,
    thinkingRevision,
    enabled: !localOwner,
    begin: beginPreferenceWrite,
    finish: finishPreferenceWrite,
    onChange: refreshDefaults,
  });
  const providerChoices = choices.filter((choice) => choice.credentialId === credential?.id);
  const pinnedChoice = providerChoices.find((choice) => choice.id === activeChoice?.id);
  const orderedChoices = pinnedChoice
    ? [pinnedChoice, ...providerChoices.filter((choice) => choice !== pinnedChoice)]
    : providerChoices;
  const searchableModels = orderedChoices.length > 10;
  const visibleChoices = !searchableModels
    ? orderedChoices
    : modelQuery.trim()
      ? orderedChoices.filter((choice) =>
          matchesSearchQuery(modelQuery, choice.label, choice.modelId),
        )
      : orderedChoices.slice(0, 6);
  const hiddenChoices =
    searchableModels && !modelQuery.trim() ? orderedChoices.length - visibleChoices.length : 0;
  const connectView = view === "connect";
  const cancelOAuthRef = useRef(cancelOAuthAttempt);
  cancelOAuthRef.current = cancelOAuthAttempt;
  const back = useCallback(() => {
    cancelOAuthRef.current();
    resetOpenAiCompatibleProbe();
    invalidatePreflight();
    setApiKey("");
    lastBackRevision.current = ++selectionRevisionRef.current;
    setError(null);
    setNotice(null);
    setView("main");
  }, []);

  const subpageTitle =
    view === "add"
      ? t`Add provider`
      : view === "backups"
        ? t`Backup models`
        : view === "approval"
          ? t`Approval model`
          : view === "provider" || view === "connect"
            ? (groups.find(
                ({ id }) => canonicalPiProviderId(id) === canonicalPiProviderId(provider),
              )?.name ?? provider)
            : null;
  useEffect(() => {
    onSubpageChange?.(subpageTitle ? { title: subpageTitle, back } : null);
    return () => onSubpageChange?.(null);
  }, [subpageTitle, onSubpageChange, back]);

  useLayoutEffect(() => {
    if (detailScrollRef.current)
      detailScrollRef.current.scrollTop = view === "main" ? mainScrollTop.current : 0;
  }, [view]);

  useLayoutEffect(() => {
    onScrollChange?.(scrolled);
  }, [onScrollChange, scrolled]);

  useLayoutEffect(() => () => onScrollChange?.(false), [onScrollChange]);

  function resetDetailScroll() {
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
  }

  function openPage(next: Exclude<typeof view, "main">) {
    if (view === "main") mainScrollTop.current = detailScrollRef.current?.scrollTop ?? 0;
    setView(next);
    setError(null);
    setNotice(null);
    if (next === "add") setProviderQuery("");
  }

  async function refreshDefaults(readConnection = false) {
    try {
      await refresh(undefined, {
        keepConnectionState: !readConnection,
        keepForm: true,
      });
    } catch (err) {
      if (contextCurrent()) setError(errorText(err, t`Could not load model defaults`));
    }
  }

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
  }

  function chooseProvider(nextProvider: string, nextConnectionId?: string | null) {
    cancelOAuthAttempt();
    selectionRevisionRef.current += 1;
    explicitModelChoice.current = false;
    const nextCredential =
      nextConnectionId === null
        ? undefined
        : preferredConnection(credentials, nextProvider, nextConnectionId);
    setReplaceKey(false);
    setConnectionId(nextCredential?.id ?? null);
    setConnectionRevision(nextCredential?.connectionRevision);
    setSavedBaseUrl(nextCredential?.baseUrl);
    const nextConnectionCatalog = withConnectionCatalogModels(catalog, nextCredential);
    const nextModelId = editableConnectionModel({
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
    setModelQuery("");
    resetDetailScroll();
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
    return (
      revision === selectionRevisionRef.current && operationScopeCurrent(scope, spaceGeneration)
    );
  }

  function operationScopeCurrent(scope: Me | null, spaceGeneration: number) {
    const current = meRef.current;
    const selectedSpace = selectedSpaceId();
    return (
      mountedRef.current &&
      contextCurrent() &&
      spaceGeneration === currentSpaceSelectionGeneration() &&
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

  async function setLocalOwnerDefault(key: string, thinkingLevel?: ThinkingLevel | null) {
    const choice = choices.find((entry) => entry.id === key);
    if (!choice || busy || !contextCurrent()) return;
    const owner = beginPending("default");
    const selectionRevision = selectionRevisionRef.current;
    try {
      await rpc.models.setDefault({
        provider: choice.provider,
        modelId: choice.modelId,
        modelCredentialId: choice.credentialId,
        expectedRevision: choice.revision,
        ...(thinkingLevel !== undefined && {
          thinkingLevel,
          updateThinkingLevelOnly: true as const,
        }),
      });
      await refresh(undefined, { keepForm: true, selectionRevision });
    } catch (error) {
      if (contextCurrent()) setError(errorText(error, t`Could not change the default model`));
    } finally {
      finishPending(owner);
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
        thinkingLevel: null,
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
    setError(null);
    setNotice(null);
    connectionSaving.current = true;
    const pendingOwner = beginPending("connect");
    let committed = false;
    try {
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      const { thinkingLevel: _thinkingLevel, ...connection } = request.input;
      const savedConnection = await rpc.models.connect(connection, {
        context: { spaceId: scope?.spaceId },
      });
      if (!operationScopeCurrent(scope, spaceGeneration)) return;
      committed = true;
      if (revision !== selectionRevisionRef.current) {
        if (lastBackRevision.current > revision)
          await refresh(undefined, { selectionRevision: revision });
        return;
      }
      if (scope)
        setConnectionSave({
          userId: scope.userId,
          spaceId: scope.spaceId,
          spaceGeneration,
          credential: savedConnection,
        });
      setApiKey("");
      setHeaderRows(null);
      setReplaceKey(false);
      const { inferenceStatus } = savedConnection;
      const unconfirmed = inferenceStatus !== undefined && inferenceStatus !== "accepted";
      setNotice(
        unconfirmed ? `${t`Saved.`} ${modelInferenceTestMessage(inferenceStatus)}` : t`Saved.`,
      );
      detailScrollRef.current?.scrollTo({ top: 0 });
      await refresh(savedConnection.id);
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      if (!credential && connectView) {
        setView("provider");
        if (!unconfirmed) setNotice(t`Connected. Pick a model to set as default.`);
      }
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
      if (!operationScopeCurrent(scope, spaceGeneration)) return;
      if (revision !== selectionRevisionRef.current) {
        if (lastBackRevision.current > revision)
          await refresh(undefined, { selectionRevision: revision });
        return;
      }
      setApiKey("");
      await refresh();
      if (!operationCurrent(revision, scope, spaceGeneration)) return;
      setView("main");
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
      selected.provider === "openai-codex" && !credential && !explicitModelChoice.current;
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
    const using =
      activeChoice &&
      canonicalPiProviderId(group.id) === canonicalPiProviderId(activeChoice.provider)
        ? activeChoice
        : undefined;
    const rowCredential = preferredConnection(credentials, group.id, using?.credentialId);
    const first = group.entries[0]!;
    return (
      <button
        key={group.id}
        type="button"
        data-testid={`model-provider-${group.id}`}
        disabled={busy}
        onClick={() => {
          chooseProvider(group.id, rowCredential?.id ?? null);
          openPage(rowCredential ? "provider" : "connect");
        }}
        className={`${settingsRow} hover:bg-accent/50`}
      >
        <span className="min-w-0">
          <span className="block truncate text-[15px]">{group.name}</span>
          <span className="block text-[12.5px] text-muted-foreground">
            {connectedSection ? (
              <>
                {rowCredential?.authKind === "oauth" ? t`Subscription · Signed in` : t`API key`}
                {using ? (
                  <>
                    {" · "}
                    <span className="text-foreground">
                      <Trans>Using {using.label}</Trans>
                    </span>
                  </>
                ) : null}
              </>
            ) : (
              <>
                {first.placeholder ? null : (
                  <>
                    <Plural value={group.entries.length} one="# model" other="# models" />
                    {" · "}
                  </>
                )}
                {group.id === OPENAI_COMPATIBLE_PROVIDER_ID || group.id === "scripted"
                  ? t`Custom server`
                  : first.signIn
                    ? t`Sign in`
                    : first.auth === "oauth"
                      ? t`Skip or deploy key`
                      : t`API key`}
              </>
            )}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[12.5px] text-muted-foreground">
          {!connectedSection && rowCredential ? t`Connected` : null}
          <ChevronRight className="size-4 rtl:rotate-180" aria-hidden="true" />
        </span>
      </button>
    );
  }

  const testModelOptions =
    !selected || selected.placeholder
      ? []
      : prioritizeProviderListedModels(
          modelsForProvider.filter((entry) => !entry.placeholder),
          credential,
          connectionRevision,
          apiKey,
        );
  function selectTestModel(nextModelId: string) {
    cancelOAuthAttempt();
    selectionRevisionRef.current += 1;
    invalidatePreflight();
    explicitModelChoice.current = true;
    setModelId(nextModelId);
    setError(null);
    setNotice(null);
  }

  const testModelSelect =
    testModelOptions.length > 1 ? (
      <NativeSelect
        aria-label={t`Model to test`}
        value={selected?.id ?? ""}
        disabled={busy || preflightTesting}
        onChange={(event) => selectTestModel(event.target.value)}
      >
        {testModelOptions.map((entry) => (
          <NativeSelectOption key={entry.id} value={entry.id}>
            {entry.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    ) : null;

  const directoryNotice = directoryStatus ? (
    <p className="mt-2 text-sm text-muted-foreground" role="status">
      {directoryStatus.confirmationUnavailable
        ? t`Confirmation is unavailable for this connection. Choose another model.`
        : directoryStatus.notListed
          ? t`This model is missing from the provider’s list. You can choose another model.`
          : t`Confirm this model for the current API key, or choose another.`}
    </p>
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

  const signInButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-9 rounded-[11px] px-3.5"
      disabled={busy || (provider === "chatgpt-plan" && Boolean(chatgptProfilesError))}
      onClick={() => beginSelectedSubscriptionSignIn()}
    >
      {oauthPending ? (
        <Trans>Starting…</Trans>
      ) : credential?.authKind === "oauth" ? (
        <Trans>Sign in again</Trans>
      ) : (
        signInLabel
      )}
    </Button>
  );
  const canTestSubscriptionModel = !oauth && selected?.auth === "oauth" && inferenceRequest;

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
            <div className="rounded-[18px] border border-border bg-card px-6 py-7 text-center">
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
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-3">
                    <p className="font-mono text-[32px] font-medium tracking-[0.12em] text-foreground">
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
          ) : credential?.authKind === "oauth" ? (
            <div className={settingsRow}>
              <div>
                <p className="text-[15px]">
                  <Trans>Subscription · Signed in</Trans>
                </p>
                {billingNote ? (
                  <p className="text-[12.5px] text-muted-foreground">{billingNote}</p>
                ) : null}
              </div>
              {signInButton}
            </div>
          ) : (
            signInButton
          )}
          {chatgptUsageLink}
          {!oauth && (credential || canTestSubscriptionModel) ? (
            <div className={`${settingsRow} border-t border-border`}>
              <div>
                <p className="text-[15px]">
                  <Trans>Test</Trans>
                </p>
                {canTestSubscriptionModel ? (
                  <p className="text-[12.5px] text-muted-foreground">
                    <Trans>Testing may count toward your subscription usage.</Trans>
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {credential?.authKind === "oauth" ? testModelSelect : null}
                {credential && canTestSignIn ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || preflightTesting}
                    onClick={() => void testOAuthConnection()}
                  >
                    {modelPreflightTestingLabel(
                      preflightTesting && preflightTarget === "sign-in",
                      "sign-in",
                    ) === t`Testing…`
                      ? t`Testing…`
                      : t`Check connection`}
                  </Button>
                ) : null}
                {canTestSubscriptionModel ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || preflightTesting}
                    onClick={() => void testSelectedConnection("inference")}
                  >
                    {preflightTesting && preflightTarget === "inference" ? (
                      <Trans>Testing…</Trans>
                    ) : (
                      <Trans>Test model</Trans>
                    )}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
          {selected?.auth === "oauth" && preflightTarget === "inference" ? (
            <div ref={modelCheckFeedbackRef}>
              <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
            </div>
          ) : null}
          {preflightTarget === "sign-in" ? (
            <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
          ) : null}
        </div>
      ) : null}

      {acceptsKey ? (
        <div className="mt-5 first:mt-0">
          {credential ? (
            <div className={settingsRow}>
              <div>
                <p className="text-[15px]">
                  <Trans>API key</Trans>
                </p>
                <p className="text-[12.5px] text-muted-foreground">
                  <Trans>Stored securely. Never shown here.</Trans>
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-expanded={replaceKey}
                onClick={() => {
                  if (replaceKey) {
                    setApiKey("");
                    invalidatePreflight();
                    resetOpenAiCompatibleProbe();
                  }
                  setReplaceKey(!replaceKey);
                }}
              >
                {replaceKey ? t`Cancel` : t`Replace`}
              </Button>
            </div>
          ) : null}
          {!credential || replaceKey ? (
            <>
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
            </>
          ) : null}
          {acceptsKey && (selected?.catalogProbe || selected?.inferenceProbe) ? (
            <>
              <div className={settingsRow}>
                <span className="text-[15px]">
                  <Trans>Test</Trans>
                </span>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {testModelSelect}
                  {selected.catalogProbe ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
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
                </div>
              </div>
              {preflightTarget === "api-key" || preflightTarget === "inference" ? (
                <div ref={modelCheckFeedbackRef}>
                  <ModelPreflightFeedback success={preflightSuccess} failure={preflightFailure} />
                </div>
              ) : null}
            </>
          ) : null}
          {(!credential || replaceKey) && modelConnectChecksInference(selected, apiKey) ? (
            <p className="mt-3 text-sm text-muted-foreground">
              <Trans>Connecting sends one test request that may incur usage charges.</Trans>
            </p>
          ) : null}
          {!credential || replaceKey ? (
            <Button
              type="button"
              variant="default"
              className="mt-3 rounded-full"
              size="sm"
              disabled={
                busy ||
                preflightTesting ||
                unconfirmedDraft ||
                !cloudflareRoutingReady ||
                apiKey.trim().length < 8
              }
              onClick={() => void connectKey()}
            >
              {pending === "connect" ? (
                <Trans>Saving…</Trans>
              ) : credential ? (
                <Trans>Replace API key</Trans>
              ) : (
                <Trans>Connect</Trans>
              )}
            </Button>
          ) : null}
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

  const body = (
    <>
      {!embedded ? (
        <DialogHeader
          className={`flex-row items-center justify-between border-b px-6 pb-4 pt-6 sm:px-8 sm:pt-7 ${scrolled ? "border-border" : "border-transparent"}`}
        >
          <ModelSettingsTitle
            title={subpageTitle ?? t`Models`}
            back={subpageTitle ? back : undefined}
          />
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={t`Close model settings`} />}
          >
            <X />
          </DialogClose>
        </DialogHeader>
      ) : null}

      <div
        ref={detailScrollRef}
        data-testid="model-settings-scroll"
        onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
        className="rk-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain bg-popover px-6 pb-6 sm:px-8"
      >
        <div className="max-w-[640px]">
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
            <p className="pb-3.5 pt-2 text-[13px] text-success" role="status">
              {notice}
            </p>
          ) : null}
          {view === "main" ? (
            <div className="space-y-[30px] pt-2">
              {!loading ? (
                <section aria-labelledby="connected-providers-heading">
                  <h2 id="connected-providers-heading" className={groupLabel}>
                    <Trans>Providers</Trans>
                  </h2>
                  {me?.defaultModelUnavailable ? (
                    <p className="pb-2.5 text-[13px] text-destructive" role="status">
                      <Trans>
                        My default model is unavailable in this space. Open a provider to choose a
                        model.
                      </Trans>
                    </p>
                  ) : null}
                  {connectedGroups.length ? (
                    <div className={settingsGroup}>
                      {connectedGroups.map((group) => renderProviderRow(group, true))}
                      <button
                        type="button"
                        disabled={!groups.length || busy}
                        className="flex min-h-[54px] w-full items-center gap-2 px-4 text-start text-[15px] font-medium hover:bg-accent/50"
                        onClick={() => openPage("add")}
                      >
                        <Plus className="size-4" aria-hidden="true" />
                        <Trans>Add provider</Trans>
                      </button>
                    </div>
                  ) : (
                    <Button
                      disabled={!groups.length || busy}
                      className="h-[42px] rounded-[11px] px-[18px] text-[15px]"
                      onClick={() => openPage("add")}
                    >
                      <Plus className="size-4" aria-hidden="true" />
                      <Trans>Add provider</Trans>
                    </Button>
                  )}
                </section>
              ) : null}
              <section aria-labelledby="model-default-heading">
                <h2 id="model-default-heading" className={groupLabel}>
                  <Trans>Default settings</Trans>
                </h2>
                <div className={settingsGroup}>
                  {localOwner ? (
                    activeChoice && localCredential ? (
                      <DefaultThinkingSetting
                        levels={modelThinkingLevels(
                          localCredential,
                          activeChoice,
                          activeChoice.modelId,
                        )}
                        level={localCredential.thinkingLevel ?? null}
                        disabled={busy}
                        onChange={(level) => void setLocalOwnerDefault(activeChoice.id, level)}
                      />
                    ) : null
                  ) : (
                    defaultSettings.rows
                  )}
                  {me && credentials.length ? (
                    <ImageModelDefaultRow
                      disabled={busy}
                      refreshSignal={credentials}
                      onSaved={refreshReferences}
                    />
                  ) : null}
                  {me ? (
                    <button
                      type="button"
                      className={`${settingsRow} text-[15px] hover:bg-accent/50`}
                      aria-label={t`Backup models`}
                      aria-describedby={backupCount > 0 ? "model-backup-count" : undefined}
                      onClick={() => openPage("backups")}
                    >
                      <Trans>Backup models</Trans>
                      <span className="flex shrink-0 items-center gap-2">
                        {backupCount > 0 ? (
                          <span
                            id="model-backup-count"
                            className="text-sm font-semibold tabular-nums"
                          >
                            {backupCount}
                          </span>
                        ) : null}
                        <ChevronRight
                          className="size-4 text-muted-foreground rtl:rotate-180"
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                  ) : null}
                  {defaultSettings.problem}
                </div>
              </section>
            </div>
          ) : null}
          {view === "add" ? (
            <>
              <ModelListSearch
                autoFocus
                label={t`Search providers or models`}
                value={providerQuery}
                onChange={(value) => {
                  setProviderQuery(value);
                  resetDetailScroll();
                }}
              />
              <div className={`mt-2 ${settingsGroup}`}>
                {filteredGroups.length ? (
                  filteredGroups.map((group) => renderProviderRow(group, false))
                ) : (
                  <p className="px-4 py-4 text-sm text-muted-foreground">
                    <Trans>No providers found.</Trans>
                  </p>
                )}
              </div>
            </>
          ) : null}
          {view === "provider" && providerChoices.length > 0 ? (
            <>
              <h2 id="provider-models-heading" className={`pt-2 ${groupLabel}`}>
                <Trans>Models</Trans>
                {searchableModels ? (
                  <span className="ms-2 text-[13px] font-normal text-muted-foreground">
                    {orderedChoices.length}
                  </span>
                ) : null}
              </h2>
              {searchableModels ? (
                <ModelListSearch
                  label={t`Search ${orderedChoices.length} models`}
                  value={modelQuery}
                  onChange={(value) => {
                    setModelQuery(value);
                    resetDetailScroll();
                  }}
                />
              ) : null}
              <section
                aria-labelledby="provider-models-heading"
                className={`mb-6 ${settingsGroup} ${searchableModels ? "mt-2" : ""}`}
              >
                {visibleChoices.map((choice) => {
                  const current = choice.id === activeChoice?.id;
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      aria-pressed={current}
                      data-model-id={choice.modelId}
                      className={`${settingsRow} text-[15px] hover:bg-accent/50 ${current ? "font-semibold" : ""}`}
                      disabled={localOwner ? busy : defaultSettings.disabled}
                      onClick={() => {
                        if (current) return;
                        if (localOwner) void setLocalOwnerDefault(choice.id);
                        else defaultSettings.choose(choice);
                      }}
                    >
                      <span className="min-w-0 wrap-anywhere">
                        {choice.label}
                        {searchableModels && choice.modelId !== choice.label ? (
                          <span className="block text-[12.5px] font-normal text-muted-foreground">
                            {choice.modelId}
                          </span>
                        ) : null}
                      </span>
                      {defaultSettings.savingChoiceId === choice.id ? (
                        <Spinner className="size-4 shrink-0" />
                      ) : current ? (
                        <Check className="size-[18px] shrink-0" aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
                {visibleChoices.length === 0 ? (
                  <p className="py-4 text-[13px] text-muted-foreground">
                    <Trans>No matching models</Trans>
                  </p>
                ) : null}
                {hiddenChoices > 0 ? (
                  <p className="px-4 py-3 text-[13px] text-muted-foreground">
                    <Trans>{hiddenChoices} more. Search by name.</Trans>
                  </p>
                ) : null}
                {defaultSettings.problem}
              </section>
            </>
          ) : null}
          {(view === "provider" || view === "connect") && selected ? (
            <div className={view === "connect" ? "pt-2" : undefined}>
              {view === "provider" ? (
                <h2 className={groupLabel}>
                  <Trans>Connection</Trans>
                </h2>
              ) : null}
              {isOpenAiCompatible || providerConnections.length > 1 ? (
                <label
                  className="mb-4 block text-[13.5px] text-muted-foreground"
                  htmlFor="model-connection"
                >
                  <Trans>Connection</Trans>
                  <NativeSelect
                    id="model-connection"
                    aria-label={t`Connection`}
                    className="mt-2 w-full text-foreground"
                    value={connectionId ?? ""}
                    disabled={busy}
                    onChange={(event) => {
                      const connection = event.target.value || null;
                      chooseProvider(provider, connection);
                      setView(connection ? "provider" : "connect");
                    }}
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
                    {isOpenAiCompatible ? (
                      <NativeSelectOption value="">
                        <Trans>New connection</Trans>
                      </NativeSelectOption>
                    ) : null}
                  </NativeSelect>
                </label>
              ) : null}
              {isOpenAiCompatible ? (
                <div className={`${settingsGroup} block p-4 text-[13.5px] text-muted-foreground`}>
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
                        <Trans>Chat Completions</Trans>
                      </NativeSelectOption>
                      <NativeSelectOption value="responses">
                        <Trans>Responses</Trans>
                      </NativeSelectOption>
                      <NativeSelectOption value="anthropic-messages">
                        <Trans>Anthropic Messages</Trans>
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
                            {referenceLabel(entry)}
                            {entry.modelId ? ` · ${entry.modelId}` : ""}
                          </li>
                        ))}
                      </ul>
                    </details>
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
                            setNotice(null);
                          }
                    }
                    disabled={busy}
                    advancedLabel={credential ? t`Thinking` : t`Advanced`}
                    thinkingLabel={t`Supports thinking`}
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
              {isOpenAiCompatible ? (
                compatSaveButton
              ) : (
                <>
                  {canonicalPiProviderId(provider) ===
                  canonicalPiProviderId(me?.hostCredentialProvider ?? "")
                    ? serverCredentialsNote
                    : null}
                  <div className={credential ? settingsGroup : undefined}>
                    {view === "provider" && credential?.authKind === "oauth" && !subscriptionSignIn
                      ? testModelSelect
                      : null}
                    {connectionControls}
                    {directoryNotice ? <div className="px-4 pb-2">{directoryNotice}</div> : null}
                    {billingNote && !(subscriptionSignIn && credential?.authKind === "oauth") ? (
                      <p className="px-4 py-2 text-[13px] text-muted-foreground">{billingNote}</p>
                    ) : null}
                  </div>
                </>
              )}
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
                  models={isOpenAiCompatible ? [] : testModelOptions}
                  onModelChange={selectTestModel}
                  pending={modelSettingsBusy}
                  onSave={async (settings) => {
                    if (writingModelSettings.current || !contextCurrent()) return false;
                    writingModelSettings.current = true;
                    setModelSettingsBusy(true);
                    try {
                      await rpc.models.saveModelSettings({
                        credentialId: credential.id,
                        modelId: settingsModelId,
                        settings,
                      });
                      if (!contextCurrent() || !mountedRef.current) return false;
                      setCredentials((rows) =>
                        rows.map((row) =>
                          row.id === credential.id
                            ? {
                                ...row,
                                modelSettings: {
                                  ...row.modelSettings,
                                  [settingsModelId]: settings,
                                },
                              }
                            : row,
                        ),
                      );
                      if (settingsSelectionRevision !== selectionRevisionRef.current) return false;
                      const applied = await refresh(credential.id, { keepForm: true });
                      if (
                        !applied ||
                        settingsSelectionRevision !== selectionRevisionRef.current ||
                        !contextCurrent()
                      )
                        throw new Error(t`Could not load model settings`);
                      return true;
                    } finally {
                      writingModelSettings.current = false;
                      if (mountedRef.current) setModelSettingsBusy(false);
                    }
                  }}
                />
              ) : null}
              {credential ? (
                <div className={`mt-6 ${settingsGroup}`}>
                  <button
                    type="button"
                    aria-label={t`Disconnect`}
                    className={`${settingsRow} text-[15px] text-destructive hover:bg-accent/50`}
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(true)}
                  >
                    <Trans>Disconnect connection</Trans>
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {view === "main" && unresolvedReferences.length ? (
            <details className="mt-6 text-sm text-muted-foreground">
              <summary>
                <Trans>Choose a connection for saved models</Trans>
              </summary>
              <ul className="mt-2 space-y-1">
                {unresolvedReferences.map((entry) => (
                  <li key={`${entry.kind}:${entry.id}:${entry.spaceId}`}>
                    {referenceLabel(entry)}
                    {entry.modelId ? ` · ${entry.modelId}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {!localOwner && me && credentials.length ? (
            <div hidden={view !== "main" && view !== "approval"}>
              <ApprovalModelSettings
                key={JSON.stringify([me.userId, me.spaceId])}
                connections={credentials}
                onSaved={refreshReferences}
                open={view === "approval"}
                onOpen={() => openPage("approval")}
                spaceName={spaceName}
              />
            </div>
          ) : null}
          {me ? (
            <div hidden={view !== "backups"} className="pt-2">
              <ModelBackupsSettings
                userId={me.userId}
                spaceId={me.spaceId}
                catalog={catalog}
                credentials={credentials}
                connectionSave={connectionSave}
                onCountChange={setBackupCount}
              />
            </div>
          ) : null}
        </div>
      </div>
      {defaultSettings.confirmation}
      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent className="max-w-[420px] rounded-[20px] p-7">
          <AlertDialogHeader className="items-center text-center sm:text-center">
            {disconnectName ? (
              <span
                aria-hidden="true"
                className="grid size-14 place-items-center rounded-2xl border border-border text-[22px] font-semibold"
              >
                {Array.from(disconnectName)[0]?.toUpperCase()}
              </span>
            ) : null}
            <AlertDialogTitle>
              <Trans>Disconnect {disconnectName}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>This removes the connection from every space.</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {connectionReferences.length ? (
            <ul className="divide-y divide-border border-y border-border text-sm">
              {connectionReferences.map((entry) => (
                <li
                  key={`${entry.kind}:${entry.id}:${entry.spaceId}`}
                  className="flex items-center justify-between gap-2 py-2"
                >
                  {referenceLabel(entry)}
                  {entry.modelId ? (
                    <span className="text-end font-mono text-[12.5px] text-muted-foreground">
                      {entry.modelId}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {blockingConnectionReferences.length ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Choose another model for these items before disconnecting.</Trans>
            </p>
          ) : null}
          <AlertDialogFooter className="grid grid-cols-2 gap-2.5">
            <AlertDialogCancel className="h-[42px]">
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="outline"
              className="h-[42px] text-destructive"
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
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === "escape-key" && view !== "main") {
          details.cancel();
          back();
          return;
        }
        handleClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[760px] max-h-[calc(100%-2rem)] w-[1080px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-popover p-0 sm:max-w-[1080px]"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
