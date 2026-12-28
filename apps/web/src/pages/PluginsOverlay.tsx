import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type {
  AgentSkillCatalogEntry,
  CapabilityInstall,
  Connection,
  ConnectionCatalogItem,
  IntegrationCatalogResult,
  IntegrationCatalogSurface,
  McpServer,
  NativeAppId,
  NativeBeginInput,
} from "@rakazo/contracts";
import { NativeAppIdSchema } from "@rakazo/contracts";
import type { ConnectionApp, OpenApiImportReviewState } from "@rakazo/core";
import {
  abortableDelay,
  BUILTIN_APP_BUNDLES,
  CONNECTION_CATALOG_PAGE_SIZE,
  catalogAccounts,
  catalogUninstallAccounts,
  connectionAppSummary,
  connectionCatalogKey,
  connectionMatchesCatalog,
  connectionRemovalState,
  createOpenApiImportReview,
  deriveAppBundleState,
  filterAppBundleStates,
  filterConnectionApps,
  groupConnectionCatalog,
  humanizeToolName,
  preferredConnectionSource,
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
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  NativeSelect,
  NativeSelectOption,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@rakazo/ui-web";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Pencil,
  Plus,
  Search,
  UserRound,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppBundleDetail } from "../components/integrations/AppBundleDetail";
import { GithubRepositoryPicker } from "../components/integrations/GithubRepositoryPicker";
import {
  IntegrationAppIcon,
  integrationCatalogIconId,
} from "../components/integrations/IntegrationAppIcon";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import { NativeAccountConnect } from "../components/integrations/NativeAccountConnect";
import { OpenApiImportReview } from "../components/integrations/OpenApiImportReview";
import { PluginInstallsPanel } from "../components/integrations/PluginInstallsPanel";
import type { SettingsSubpage } from "../components/SettingsGroup";
import { connectMcpOauth } from "../lib/mcp-connect";
import { optionalCatalogFeedProbe } from "../lib/optional-catalog-feed";
import {
  createSpaceRpc,
  currentSpaceSelectionGeneration,
  rpc as globalRpc,
  selectedSpaceId,
} from "../lib/rpc";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import { McpServersOverlay } from "./McpServersOverlay";

export type IntegrationView = "all" | "sources" | "mcp-add";

type SourceKind = "treg" | "executor" | "mcp" | "api" | "graphql";

type ConnectionTool = { name: string; description: string };

function displayToolName(name: string) {
  const native = /^native__([a-z0-9_]+?)__[a-f0-9]{10}__(.+)$/.exec(name);
  if (!native) return humanizeToolName(name);
  const [, app = "", action = ""] = native;
  return humanizeToolName(action.startsWith(`${app}_`) ? action.slice(app.length + 1) : action);
}

type NativeAttempt = {
  controller: AbortController;
  connectionId: string | null;
  spaceId: string | null;
};

function itemKey(item: Pick<ConnectionCatalogItem, "connectorId" | "slug">) {
  return connectionCatalogKey(item);
}

function markConnected(
  items: ConnectionCatalogItem[],
  connectorId: string,
  slug: string,
  connected: boolean,
) {
  return items.map((entry) =>
    entry.connectorId === connectorId && entry.slug === slug ? { ...entry, connected } : entry,
  );
}

function activeAccounts(
  connections: Connection[],
  item: Pick<ConnectionCatalogItem, "connectorId" | "slug">,
) {
  return connections.filter(
    (row) =>
      connectionMatchesCatalog(row, item) &&
      (row.status === "connected" || row.status === "pending"),
  );
}

function sourceLabel(item: Pick<ConnectionCatalogItem, "connectorId">) {
  const labels: Record<string, string> = {
    native: "Cogine",
    composio: "Composio",
    pipedream: "Pipedream",
  };
  return labels[item.connectorId] ?? item.connectorId;
}

function nextAccountLabel(itemName: string, existingCount: number) {
  return existingCount <= 0 ? itemName : `${itemName} ${existingCount + 1}`;
}
export function PluginsOverlay({
  onClose,
  embedded = false,
  initialView = "all",
  reviewServerId,
  headerActions,
  onSubpageChange,
  onOpenMcp,
  onOpenMessaging,
  activeBotId,
  initialNativeApp,
  onConnected,
  onConnectionsChanged,
  ownerKey = null,
  spaceId = null,
  isDeploymentOwner = false,
}: {
  onClose: () => void;
  embedded?: boolean;
  initialView?: IntegrationView;
  reviewServerId?: string;
  headerActions?: HTMLElement | null;
  onSubpageChange?: (page: SettingsSubpage | null) => void;
  onOpenMcp?: () => void;
  onOpenMessaging?: () => void;
  activeBotId?: string;
  initialNativeApp?: NativeAppId;
  onConnected?: (item: ConnectionCatalogItem) => void;
  onConnectionsChanged?: () => void;
  ownerKey?: string | null;
  spaceId?: string | null;
  isDeploymentOwner?: boolean;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const spaceCurrent = useSpaceRpcCurrent();
  const connectionSpace = () => (embedded ? spaceId : selectedSpaceId());
  const [setupOpen, setSetupOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(CONNECTION_CATALOG_PAGE_SIZE);
  const [catalog, setCatalog] = useState<ConnectionCatalogItem[]>([]);
  const [connections, applyConnections] = useState<Connection[]>([]);
  const connectionGeneration = useRef(0);
  function setConnections(rows: Parameters<typeof applyConnections>[0]) {
    connectionGeneration.current++;
    applyConnections(rows);
  }
  const [labelDrafts, setLabelDrafts] = useState<Record<string, string>>({});
  const [sources, setSources] = useState<CapabilityInstall[]>([]);
  const sourceListGeneration = useRef(0);
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [credential, setCredential] = useState("");
  const [authType, setAuthType] = useState<"none" | "bearer" | "header">("bearer");
  const [authName, setAuthName] = useState("x-api-key");
  const [pending, setPending] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceHint, setSourceHint] = useState<string | null>(null);
  const [sourceReview, setSourceReview] = useState<OpenApiImportReviewState | null>(null);
  const sourceFormGeneration = useRef(0);
  const sourceImport = useRef<ReturnType<typeof createOpenApiImportReview> | null>(null);
  const sourceAbort = useRef<AbortController | null>(null);
  const manualSourceAttempt = useRef<object | null>(null);
  const [manualSourcePending, setManualSourcePending] = useState(false);
  const sourceAuthority = useRef<object | null>(null);
  const selectedSourceSpace = selectedSpaceId();
  const sourceSpaceGeneration = currentSpaceSelectionGeneration();
  const sourceInputsLocked =
    manualSourcePending ||
    (!!sourceReview && ["confirming", "pending", "unknown"].includes(sourceReview.phase));
  function invalidateSourceReview() {
    sourceFormGeneration.current += 1;
    manualSourceAttempt.current = null;
    setManualSourcePending(false);
    sourceAbort.current?.abort();
    sourceImport.current = null;
    setSourceReview(null);
    setPending((current) => (current === "install-source" ? null : current));
  }
  useLayoutEffect(() => {
    const authority = {};
    sourceAuthority.current = authority;
    sourceListGeneration.current += 1;
    bundleGeneration.current += 1;
    setSources([]);
    setActiveBundleKey(null);
    setBundleMcpServers([]);
    setBundleSkills([]);
    setLarkConfigured(false);
    invalidateSourceReview();
    setCredential("");
    setSourceKind(null);
    setSourceError(null);
    return () => {
      if (sourceAuthority.current === authority) sourceAuthority.current = null;
      sourceFormGeneration.current += 1;
      bundleGeneration.current += 1;
      sourceAbort.current?.abort();
    };
  }, [ownerKey, spaceId, selectedSourceSpace, sourceSpaceGeneration]);
  const [catalogFeedEnabled, setCatalogFeedEnabled] = useState(false);
  const [catalogFeedQuery, setCatalogFeedQuery] = useState("");
  const [catalogFeedResults, setCatalogFeedResults] = useState<IntegrationCatalogResult[]>([]);
  const [catalogFeedError, setCatalogFeedError] = useState<string | null>(null);
  const [catalogFeedPending, setCatalogFeedPending] = useState(false);
  const [catalogFeedSearched, setCatalogFeedSearched] = useState(false);
  const [loading, setLoading] = useState(true);
  const [catalogFilter, setCatalogFilter] = useState<"all" | "connected" | "sources">(
    initialView === "all" ? "all" : "sources",
  );
  const [addingMcp, setAddingMcp] = useState(initialView === "mcp-add");
  const [domainSearch, setDomainSearch] = useState(false);
  const [localT3, setLocalT3] = useState<Awaited<ReturnType<typeof rpc.mcp.servers.localT3>>>(null);
  const [connectingT3, setConnectingT3] = useState(false);
  const [localT3Error, setLocalT3Error] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [unconfirmedRemovalId, setUnconfirmedRemovalId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<{
    item: ConnectionCatalogItem;
    targets: Connection[];
    account: boolean;
  } | null>(null);
  const [detailKey, setDetailKey] = useState<{ connectorId: string; slug: string } | null>(null);
  const [activeBundleKey, setActiveBundleKey] = useState<string | null>(null);
  const [bundleMcpServers, setBundleMcpServers] = useState<McpServer[]>([]);
  const [bundleSkills, setBundleSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [larkConfigured, setLarkConfigured] = useState(false);
  const bundleGeneration = useRef(0);
  const [nativeAccount, setNativeAccount] = useState<{
    appId: NativeAppId;
    previous?: Connection;
  } | null>(null);
  const [nativeAuthorizationUrl, setNativeAuthorizationUrl] = useState<string>();
  const [tools, setTools] = useState<ConnectionTool[]>([]);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(!embedded);
  const [toolsTick, setToolsTick] = useState(0);
  const connectionAttempt = useRef<AbortController | null>(null);
  const nativeAttempt = useRef<NativeAttempt | null>(null);
  const initialSelection = useRef(initialNativeApp);

  async function refreshBundles() {
    const generation = ++bundleGeneration.current;
    const targetSpace = connectionSpace();
    const [mcpRows, skillRows, larkSummary] = await Promise.all([
      typeof rpc.mcp?.servers?.list === "function"
        ? rpc.mcp.servers.list().catch(() => null)
        : Promise.resolve(null),
      typeof rpc.agentSkills?.list === "function"
        ? rpc.agentSkills.list().catch(() => null)
        : Promise.resolve(null),
      typeof rpc.messaging?.lark?.get === "function"
        ? rpc.messaging.lark.get().catch(() => null)
        : Promise.resolve(null),
    ]);
    if (
      !spaceCurrent() ||
      generation !== bundleGeneration.current ||
      connectionSpace() !== targetSpace
    )
      return;
    if (mcpRows) setBundleMcpServers(mcpRows);
    if (skillRows) setBundleSkills(skillRows);
    if (larkSummary !== null) setLarkConfigured(Boolean(larkSummary.configured));
  }

  async function refresh() {
    const bundlesPromise = refreshBundles();
    const generation = ++connectionGeneration.current;
    const spaceId = connectionSpace();
    const sourceGeneration = ++sourceListGeneration.current;
    const result = await Promise.all([
      rpc.connections.catalog({}),
      rpc.capabilities.list(),
      rpc.connections.list(),
      optionalCatalogFeedProbe(rpc.capabilities.catalogSearch({ query: "" })),
    ]).catch((error: unknown) => {
      if (spaceCurrent() && generation === connectionGeneration.current) throw error;
      return null;
    });
    if (!result || !spaceCurrent() || generation !== connectionGeneration.current) return;
    const [items, installs, rows, catalogFeed] = result;
    if (initialSelection.current) {
      const item = items.find(
        (entry) => entry.connectorId === "native" && entry.slug === initialSelection.current,
      );
      initialSelection.current = undefined;
      if (item) setDetailKey({ connectorId: item.connectorId, slug: item.slug });
    }
    setCatalog(items);
    applyConnections(rows);
    setLabelDrafts((current) => {
      const next: Record<string, string> = {};
      for (const row of rows) {
        next[row.id] = current[row.id] ?? row.displayName;
      }
      return next;
    });
    if (sourceGeneration === sourceListGeneration.current && connectionSpace() === spaceId)
      setSources(
        installs.filter(
          (install) =>
            install.kind === "mcp" || install.kind === "api" || install.kind === "graphql",
        ),
      );
    setCatalogFeedEnabled(catalogFeed.enabled);
    await bundlesPromise;
    if (connectionSpace() === spaceId) onConnectionsChanged?.();
    return { items, rows };
  }

  useEffect(() => {
    void refresh()
      .catch((err: unknown) => setCatalogError(errorText(err, t`Could not load integrations`)))
      .finally(() => setLoading(false));
    return () => {
      connectionAttempt.current?.abort();
      cancelNativeAttempt(false);
    };
  }, []);

  // The GitHub installation settings tab may outlive the initial polling window.
  useEffect(() => {
    if (
      pending ||
      !connections.some(
        (row) =>
          row.connectorId === "native" && row.provider === "github" && row.status === "pending",
      )
    )
      return;
    let checking = false;
    const check = () => {
      if (checking || connectionAttempt.current || !spaceCurrent()) return;
      checking = true;
      void refreshStatus().finally(() => {
        checking = false;
      });
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [connections, pending, spaceCurrent]);

  const detailItem = useMemo(() => {
    if (!detailKey) return null;
    return (
      catalog.find(
        (entry) => entry.connectorId === detailKey.connectorId && entry.slug === detailKey.slug,
      ) ?? null
    );
  }, [catalog, detailKey]);

  useEffect(() => {
    if (!detailKey) {
      setTools([]);
      setToolsLoading(false);
      return;
    }
    let cancelled = false;
    setToolsLoading(true);
    setToolsError(null);
    void rpc.connections
      .tools({ connectorId: detailKey.connectorId, provider: detailKey.slug })
      .then((list) => {
        if (!cancelled) setTools(list);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setTools([]);
          setToolsError(errorText(err, t`Could not load tools`));
        }
      })
      .finally(() => {
        if (!cancelled) setToolsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailKey, toolsTick]);

  const apps = useMemo(() => groupConnectionCatalog(catalog), [catalog]);
  const detailApp = apps.find((app) =>
    app.sources.some(
      (item) =>
        detailKey && item.connectorId === detailKey.connectorId && item.slug === detailKey.slug,
    ),
  );
  const visible = filterConnectionApps(apps, query).filter(
    (app) => catalogFilter === "all" || connectionAppSummary(app, connections).isConnected,
  );
  const connectedApps = new Set(
    apps.filter((app) => connectionAppSummary(app, connections).isConnected),
  );
  const rendered = visible
    .sort((a, b) => Number(connectedApps.has(b)) - Number(connectedApps.has(a)))
    .slice(0, visibleCount);
  const showLocalT3 =
    localT3 &&
    "t3".includes(query.trim().toLowerCase()) &&
    (catalogFilter === "all" || localT3 === "connected");

  useEffect(() => {
    if (!ownerKey) return;
    let active = true;
    async function loadLocalT3() {
      const status = await rpc.mcp.servers.localT3();
      if (active) setLocalT3(status);
    }
    void loadLocalT3().catch(() => undefined);
    return () => {
      active = false;
    };
  }, [ownerKey]);

  async function openLocalT3() {
    if (!localT3 || connectingT3) return;
    if (localT3 !== "ready") {
      openMcpSources();
      return;
    }
    setConnectingT3(true);
    setLocalT3Error(null);
    try {
      const { id } = await rpc.mcp.servers.prepareLocalT3();
      const outcome = await connectMcpOauth(id, undefined, rpc);
      setLocalT3(await rpc.mcp.servers.localT3());
      if (outcome === "connected") onConnectionsChanged?.();
      if (outcome === "authorization_not_requested")
        setLocalT3Error(t`This server did not request browser authorization.`);
    } catch (error) {
      setLocalT3Error(errorText(error, t`Could not start OAuth`));
    } finally {
      setConnectingT3(false);
    }
  }

  function openDetail(item: ConnectionCatalogItem) {
    initialSelection.current = undefined;
    setNativeAccount(null);
    setCatalogError(null);
    setNotice(null);
    setToolsOpen(!embedded);
    setDetailKey({ connectorId: item.connectorId, slug: item.slug });
  }

  function closeDetail() {
    if (nativeAccount) {
      cancelNativeAttempt();
      setNativeAccount(null);
      return;
    }
    setDetailKey(null);
    setTools([]);
  }

  const detailBack = useRef(closeDetail);
  useLayoutEffect(() => {
    detailBack.current = closeDetail;
  });
  const appBundleStates = useMemo(() => {
    const messagingConnectedProviders = new Set<string>(larkConfigured ? ["lark"] : []);
    return BUILTIN_APP_BUNDLES.map((manifest) =>
      deriveAppBundleState(manifest, {
        mcpServers: bundleMcpServers,
        messagingConnectedProviders,
        skills: bundleSkills,
      }),
    );
  }, [bundleMcpServers, bundleSkills, larkConfigured]);
  const visibleBundles = useMemo(
    () =>
      filterAppBundleStates(appBundleStates, {
        query,
        connectedOnly: catalogFilter === "connected",
      }),
    [appBundleStates, catalogFilter, query],
  );
  const activeBundle = activeBundleKey
    ? (appBundleStates.find((state) => state.manifest.appKey === activeBundleKey) ?? null)
    : null;
  const catalogAppIds = useMemo(() => new Set(apps.map((app) => app.id)), [apps]);
  const connectedCatalogAppIds = useMemo(
    () => new Set(Array.from(connectedApps, (app) => app.id)),
    [connectedApps],
  );
  const extraAllBundlesCount = appBundleStates.filter(
    (bundle) => !bundle.manifest.catalogAppId || !catalogAppIds.has(bundle.manifest.catalogAppId),
  ).length;
  const extraConnectedBundlesCount = appBundleStates.filter(
    (bundle) =>
      bundle.connected &&
      (!bundle.manifest.catalogAppId || !connectedCatalogAppIds.has(bundle.manifest.catalogAppId)),
  ).length;
  const detailTitle = detailApp?.name;
  const detailIconId = detailApp?.id;
  const addMcpTitle = t`Add MCP server`;
  useLayoutEffect(() => {
    if (!onSubpageChange) return;
    if (addingMcp) onSubpageChange({ title: addMcpTitle, back: () => setAddingMcp(false) });
    else if (activeBundle)
      onSubpageChange({
        title: activeBundle.manifest.displayName,
        back: () => setActiveBundleKey(null),
        icon: (
          <IntegrationAppIcon
            appId={activeBundle.manifest.iconId}
            name={activeBundle.manifest.displayName}
          />
        ),
      });
    else if (detailTitle)
      onSubpageChange({
        title: detailTitle,
        back: () => detailBack.current(),
        icon: detailIconId ? (
          <IntegrationAppIcon appId={detailIconId} name={detailTitle} />
        ) : undefined,
      });
    else onSubpageChange(null);
    return () => onSubpageChange(null);
  }, [onSubpageChange, addingMcp, addMcpTitle, activeBundle, detailTitle, detailIconId]);

  function openMcpSources() {
    if (embedded) setCatalogFilter("sources");
    else onOpenMcp?.();
  }

  function openApp(app: ConnectionApp) {
    const preferred = preferredConnectionSource(app, connections);
    if (preferred) openDetail(preferred);
  }

  async function notifyAppConnected(
    item: ConnectionCatalogItem,
    spaceId: string | null = connectionSpace(),
  ) {
    if (connectionSpace() !== spaceId) return;
    onConnectionsChanged?.();
    onConnected?.(item);
    if (!activeBotId) return;
    await rpc.onboarding
      .appConnected(
        { botId: activeBotId, provider: item.slug, connectorId: item.connectorId },
        { context: { spaceId } },
      )
      .catch(() => undefined);
  }

  function setItemConnected(item: ConnectionCatalogItem, connected: boolean) {
    setCatalog((prev) => markConnected(prev, item.connectorId, item.slug, connected));
  }

  function revokeNativeAttempt(attempt: NativeAttempt, report: boolean) {
    const connectionId = attempt.connectionId;
    attempt.connectionId = null;
    if (!connectionId) return;
    // Only the new connection returned by this attempt may be cancelled.
    void globalRpc.connections
      .revoke({ connectionId }, { context: { spaceId: attempt.spaceId } })
      .then(async () => {
        if (report) await refresh();
        else if (connectionSpace() === attempt.spaceId) onConnectionsChanged?.();
      })
      .catch((err: unknown) => {
        if (report)
          setCatalogError(
            errorText(err, t`Could not confirm cancellation. Check the pending account.`),
          );
      });
  }

  function cancelNativeAttempt(report = true) {
    if (report) setNativeAuthorizationUrl(undefined);
    const attempt = nativeAttempt.current;
    if (!attempt) return;
    nativeAttempt.current = null;
    attempt.controller.abort();
    if (connectionAttempt.current === attempt.controller) {
      connectionAttempt.current = null;
      if (report) setPending(null);
    }
    revokeNativeAttempt(attempt, report);
  }

  function abandonedNativeAttempt(attempt: NativeAttempt): boolean {
    if (
      !attempt.controller.signal.aborted &&
      spaceCurrent() &&
      connectionSpace() === attempt.spaceId
    )
      return false;
    attempt.controller.abort();
    revokeNativeAttempt(attempt, false);
    return true;
  }

  async function connect(
    item: ConnectionCatalogItem,
    previous?: Connection,
    nativeInput?: NativeBeginInput,
  ) {
    if (item.connectorId === "native" && !nativeInput) {
      const parsed = NativeAppIdSchema.safeParse(item.slug);
      if (!parsed.success) {
        setCatalogError(t`This application is not available for direct connection.`);
        return;
      }
      openDetail(item);
      setNativeAccount({ appId: parsed.data, previous });
      return;
    }
    connectionAttempt.current?.abort();
    const controller = new AbortController();
    connectionAttempt.current = controller;
    const attempt: NativeAttempt | null = nativeInput
      ? { controller, connectionId: null, spaceId: connectionSpace() }
      : null;
    if (attempt) {
      nativeAttempt.current = attempt;
      setNativeAuthorizationUrl(undefined);
    }
    let nativeStarted = false;
    setCatalogError(null);
    setNotice(null);
    const key = itemKey(item);
    setPending(key);
    try {
      const existing = activeAccounts(connections, item).filter(
        (row) => row.status === "connected",
      );
      const started = nativeInput
        ? await rpc.nativeConnectors.begin(nativeInput, { context: { spaceId: attempt!.spaceId } })
        : await rpc.connections.begin({
            connectorId: item.connectorId,
            provider: item.slug,
            displayName: previous?.displayName ?? nextAccountLabel(item.name, existing.length),
            ...(previous ? { connectionId: previous.id } : {}),
          });
      if (attempt) {
        nativeStarted = true;
        attempt.connectionId = started.connectionId;
        // Begin is allowed to return its ID after Back; that late attempt is stopped too.
        if (abandonedNativeAttempt(attempt)) return;
        setNativeAuthorizationUrl(started.authorizationUrl ?? undefined);
      }
      if (started.authorizationUrl)
        window.open(started.authorizationUrl, "rakazo-plugin-connect", "noopener,noreferrer");
      if (item.noAuth && !started.authorizationUrl) {
        if (controller.signal.aborted) return;
        setItemConnected(item, true);
        void notifyAppConnected(item, attempt?.spaceId);
        await refresh().catch(() => undefined);
        setToolsTick((tick) => tick + 1);
        return;
      }
      for (let i = 0; i < 45; i += 1) {
        if (controller.signal.aborted) return;
        const row = await rpc.connections
          .complete(
            { connectionId: started.connectionId },
            attempt ? { context: { spaceId: attempt.spaceId } } : undefined,
          )
          .catch(() => undefined);
        if (attempt && abandonedNativeAttempt(attempt)) return;
        if (row?.status === "connected") {
          if (controller.signal.aborted) return;
          setConnections((rows) => [...rows.filter((entry) => entry.id !== row.id), row]);
          if (attempt) {
            attempt.connectionId = null;
            setNativeAccount(null);
          }
          setItemConnected(item, true);
          void notifyAppConnected(item, attempt?.spaceId);
          await refresh().catch(() => undefined);
          setToolsTick((tick) => tick + 1);
          return;
        }
        if (row?.status === "error" || row?.status === "revoked") {
          if (attempt) {
            attempt.connectionId = null;
            setNativeAccount(null);
          }
          await refresh();
          setCatalogError(t`Authorization did not complete. You can authorize again.`);
          return;
        }
        await abortableDelay(2_000, controller.signal);
      }
      if (controller.signal.aborted) return;
      if (attempt) {
        attempt.connectionId = null;
        setNativeAccount(null);
      }
      setCatalogError(
        t`Connection to ${item.name} is still pending. You can close this and check again.`,
      );
      await refresh().catch(() => undefined);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (attempt && !nativeStarted) throw err;
      if (attempt) {
        setNativeAccount(null);
        await refresh().catch(() => undefined);
      }
      setCatalogError(errorText(err, t`Could not connect`));
    } finally {
      if (nativeAttempt.current === attempt) nativeAttempt.current = null;
      if (connectionAttempt.current === controller) {
        connectionAttempt.current = null;
        setPending(null);
      }
    }
  }

  async function checkAccount(row: Connection, item: ConnectionCatalogItem) {
    const spaceId = connectionSpace();
    setPending(`check:${row.id}`);
    setCatalogError(null);
    setNotice(null);
    try {
      const updated = await rpc.connections.complete(
        { connectionId: row.id },
        { context: { spaceId } },
      );
      setConnections((rows) => rows.map((entry) => (entry.id === updated.id ? updated : entry)));
      if (updated.status === "connected") {
        setItemConnected(item, true);
        void notifyAppConnected(item, spaceId);
      }
      await refresh();
      if (updated.status === "pending") setNotice(t`Authorization is still pending.`);
      setToolsTick((tick) => tick + 1);
    } catch (err) {
      setCatalogError(errorText(err, t`Could not check connection`));
    } finally {
      setPending(null);
    }
  }

  async function prepareRemoval(item: ConnectionCatalogItem, row?: Connection) {
    setCatalogError(null);
    setNotice(null);
    try {
      const rows = await rpc.connections.list();
      setConnections(rows);
      const targets = row
        ? rows.filter(
            (entry) =>
              entry.id === row.id &&
              connectionMatchesCatalog(entry, item) &&
              entry.status !== "revoked",
          )
        : catalogUninstallAccounts(rows, item);
      if (!targets.length) {
        setNotice(t`No connected or pending accounts remain for this source.`);
        return;
      }
      setRemoval({ item, targets, account: !!row });
    } catch (err) {
      setCatalogError(errorText(err, t`Could not check connection`));
    }
  }

  async function runRemoval() {
    if (!removal) return;
    const operation = removal;
    const spaceId = connectionSpace();
    setPending("remove");
    setCatalogError(null);
    let failedId: string | null = null;
    let failure: unknown;
    try {
      const current = await rpc.connections.list();
      const targets = operation.account
        ? current.filter(
            (entry) =>
              entry.id === operation.targets[0]?.id &&
              connectionMatchesCatalog(entry, operation.item) &&
              entry.status !== "revoked",
          )
        : catalogUninstallAccounts(current, operation.item);
      if (
        targets.length !== operation.targets.length ||
        targets.some(
          (row) =>
            !operation.targets.some(
              (original) =>
                original.id === row.id &&
                original.status === row.status &&
                original.remoteAccountId === row.remoteAccountId,
            ),
        )
      ) {
        setConnections(current);
        setNotice(t`Accounts changed. Review them before disconnecting.`);
        return;
      }
      for (const row of targets) {
        try {
          await rpc.connections.revoke({ connectionId: row.id });
          setConnections((rows) =>
            rows.map((entry) =>
              entry.id === row.id ? { ...entry, status: "revoked", remoteAccountId: null } : entry,
            ),
          );
        } catch (err) {
          failedId = row.id;
          failure = err;
          break;
        }
      }
      const remaining = await rpc.connections.list().catch(() => null);
      if (remaining) {
        setConnections(remaining);
        setItemConnected(
          operation.item,
          catalogAccounts(remaining, operation.item).some((row) => row.status === "connected"),
        );
      }
      if (failedId) {
        const state = connectionRemovalState(remaining, failedId);
        if (state === "revoked") setUnconfirmedRemovalId(failedId);
        const stopped = operation.targets.filter(
          (row) => connectionRemovalState(remaining, row.id) === "revoked",
        ).length;
        if (stopped)
          setNotice(
            stopped === 1
              ? t`1 account disconnected locally`
              : t`${stopped} accounts disconnected locally`,
          );
        setCatalogError(
          state === "revoked"
            ? t`Local access stopped · Provider confirmation pending`
            : state === "unverified"
              ? t`Connection status unconfirmed. Refresh status.`
              : errorText(
                  failure,
                  t`Disconnect did not complete. Review the remaining accounts before trying again.`,
                ),
        );
      } else if (
        !remaining ||
        operation.targets.some((row) => connectionRemovalState(remaining, row.id) !== "revoked")
      ) {
        setCatalogError(t`Connection status unconfirmed. Refresh status.`);
      } else
        setNotice(operation.account ? t`Account disconnected.` : t`Source accounts disconnected.`);
      setToolsTick((tick) => tick + 1);
    } catch (err) {
      setCatalogError(errorText(err, t`Could not check connection`));
    } finally {
      if (connectionSpace() === spaceId) onConnectionsChanged?.();
      setRemoval(null);
      setPending(null);
    }
  }

  async function refreshStatus() {
    try {
      const result = await refresh();
      if (!result) return;
      const { rows } = result;
      setToolsTick((tick) => tick + 1);
      setCatalogError(
        unconfirmedRemovalId && connectionRemovalState(rows, unconfirmedRemovalId) === "revoked"
          ? t`Local access stopped · Provider confirmation pending`
          : null,
      );
    } catch (err) {
      setCatalogError(errorText(err, t`Could not load integrations`));
    }
  }

  async function renameAccount(row: Connection) {
    const displayName = (labelDrafts[row.id] ?? row.displayName).trim();
    if (!displayName || displayName === row.displayName) return;
    const spaceId = connectionSpace();
    setPending(`rename:${row.id}`);
    setCatalogError(null);
    try {
      const updated = await rpc.connections.rename({ connectionId: row.id, displayName });
      setConnections((current) =>
        current.map((entry) =>
          entry.id === row.id ? { ...entry, displayName: updated.displayName } : entry,
        ),
      );
      setLabelDrafts((current) => ({ ...current, [row.id]: updated.displayName }));
      if (connectionSpace() === spaceId) onConnectionsChanged?.();
    } catch (err) {
      setCatalogError(errorText(err, t`Could not rename connection`));
    } finally {
      setPending(null);
    }
  }

  function beginSource(kind: SourceKind) {
    invalidateSourceReview();
    setSourceKind(kind);
    setSourceError(null);
    setSourceHint(null);
    setSourceName(kind === "treg" ? "Treg" : kind === "executor" ? "Executor" : "");
    setSourceUrl(kind === "treg" ? "https://treg.to/mcp/" : "");
    setCredential("");
    setAuthType(kind === "treg" || kind === "executor" ? "bearer" : "none");
    setAuthName("x-api-key");
  }

  async function searchCatalogFeed() {
    setCatalogFeedError(null);
    setCatalogFeedPending(true);
    setCatalogFeedSearched(false);
    setCatalogFeedResults([]);
    try {
      const response = await rpc.capabilities.catalogSearch({ query: catalogFeedQuery });
      setCatalogFeedResults(response.results);
      setCatalogFeedSearched(true);
    } catch (err) {
      setCatalogFeedError(errorText(err, t`Could not search catalog`));
    } finally {
      setCatalogFeedPending(false);
    }
  }

  function beginCatalogSurface(
    result: IntegrationCatalogResult,
    surface: IntegrationCatalogSurface,
  ) {
    if (!surface.source || (surface.kind !== "mcp" && surface.kind !== "openapi")) return;
    invalidateSourceReview();
    setSourceKind(surface.kind === "mcp" ? "mcp" : "api");
    setSourceName(result.name);
    setSourceUrl(surface.source);
    setCredential("");
    setAuthType(surface.auth?.type ?? "none");
    setAuthName(surface.auth?.headerName ?? "x-api-key");
    setSourceHint(surface.auth?.note ?? null);
    setSourceError(null);
  }

  async function previewOpenApi() {
    invalidateSourceReview();
    const generation = sourceFormGeneration.current;
    const authority = sourceAuthority.current;
    const selection = selectedSpaceId();
    const selectionGeneration = currentSpaceSelectionGeneration();
    const origin = window.location.origin;
    const isCurrent = () =>
      Boolean(ownerKey && spaceId && authority) &&
      sourceAuthority.current === authority &&
      generation === sourceFormGeneration.current &&
      selection === selectedSpaceId() &&
      selectionGeneration === currentSpaceSelectionGeneration() &&
      (embedded || !selection || selection === spaceId) &&
      spaceCurrent() &&
      origin === window.location.origin;
    if (!isCurrent()) return;
    const controller = new AbortController();
    sourceAbort.current = controller;
    const client = createSpaceRpc(spaceId, isCurrent);
    const attempt = createOpenApiImportReview({
      preview: (input) => client.capabilities.previewOpenApi(input, { signal: controller.signal }),
      confirm: (input) => client.capabilities.confirmOpenApi(input, { signal: controller.signal }),
      receipt: (input) => client.capabilities.openApiReceipt(input, { signal: controller.signal }),
      isCurrent,
      changed: setSourceReview,
      installed: (install) => {
        const sourceGeneration = ++sourceListGeneration.current;
        setSources((current) => [...current.filter((row) => row.id !== install.id), install]);
        setCredential("");
        setSourceKind(null);
        onConnectionsChanged?.();
        void client.capabilities
          .list()
          .then((rows) => {
            if (isCurrent() && sourceGeneration === sourceListGeneration.current)
              setSources(
                rows.filter(
                  (row) => row.kind === "mcp" || row.kind === "api" || row.kind === "graphql",
                ),
              );
          })
          .catch(() => undefined);
      },
    });
    sourceImport.current = attempt;
    setSourceError(null);
    await attempt.preview({
      name: sourceName.trim() || t`Custom connector`,
      source: sourceUrl.trim(),
      credential: credential.trim() || undefined,
      config: {
        auth: { type: authType, ...(authType === "header" ? { name: authName.trim() } : {}) },
      },
    });
  }

  async function installSource() {
    if (!sourceKind || sourceKind === "api" || manualSourceAttempt.current) return;
    const attempt = {};
    manualSourceAttempt.current = attempt;
    const generation = sourceFormGeneration.current;
    const authority = sourceAuthority.current;
    const selection = selectedSpaceId();
    const selectionGeneration = currentSpaceSelectionGeneration();
    const isCurrent = () =>
      manualSourceAttempt.current === attempt &&
      sourceAuthority.current === authority &&
      authority !== null &&
      spaceCurrent() &&
      generation === sourceFormGeneration.current &&
      selection === selectedSpaceId() &&
      selectionGeneration === currentSpaceSelectionGeneration();
    if (!isCurrent()) {
      manualSourceAttempt.current = null;
      return;
    }
    setManualSourcePending(true);
    const client = createSpaceRpc(spaceId ?? selection, isCurrent);
    setSourceError(null);
    setPending("install-source");
    try {
      const auth = {
        type: authType,
        ...(authType === "header" ? { name: authName.trim() } : {}),
      };
      await client.capabilities.install({
        kind: sourceKind === "treg" || sourceKind === "executor" ? "mcp" : sourceKind,
        name:
          sourceName.trim() ||
          (sourceKind === "treg"
            ? "Treg"
            : sourceKind === "executor"
              ? "Executor"
              : sourceKind === "graphql"
                ? "GraphQL"
                : "Custom connector"),
        source: sourceUrl.trim(),
        credential: credential.trim() || undefined,
        config:
          sourceKind === "treg"
            ? { preset: "treg", auth: { type: "bearer" } }
            : sourceKind === "graphql"
              ? { auth }
              : {
                  preset: "custom",
                  auth: sourceKind === "executor" ? { type: "bearer" } : auth,
                },
      });
      if (!isCurrent()) return;
      setCredential("");
      setSourceKind(null);
      await refresh();
    } catch (err) {
      if (isCurrent()) setSourceError(errorText(err, t`Could not install connector`));
    } finally {
      if (manualSourceAttempt.current === attempt) {
        const current = isCurrent();
        manualSourceAttempt.current = null;
        if (current) {
          setManualSourcePending(false);
          setPending((pending) => (pending === "install-source" ? null : pending));
        }
      }
    }
  }

  async function removeSource(install: CapabilityInstall) {
    setPending(install.id);
    setSourceError(null);
    try {
      await rpc.capabilities.remove({ id: install.id });
      sourceListGeneration.current += 1;
      setSources((current) => current.filter((source) => source.id !== install.id));
    } catch (err) {
      setSourceError(errorText(err, t`Could not remove connector`));
    } finally {
      setPending(null);
    }
  }

  function statusLabel(status: Connection["status"]) {
    return status === "connected"
      ? t`Connected`
      : status === "pending"
        ? t`Pending authorization`
        : status === "error"
          ? t`Needs attention`
          : t`Disconnected`;
  }

  function renderCatalogTile(app: ConnectionApp) {
    const summary = connectionAppSummary(app, connections);
    const waiting = summary.pending[0];
    const old = summary.errors[0] ?? summary.revoked[0];
    const label = summary.isConnected
      ? t`Manage`
      : waiting
        ? t`Check status`
        : old
          ? t`Authorize again`
          : t`Add`;
    function act() {
      if (summary.isConnected || app.sources.length > 1) {
        openApp(app);
        return;
      }
      const item = app.sources[0];
      if (!item) return;
      if (waiting) void checkAccount(waiting, item);
      else void connect(item, old);
    }
    return (
      <div
        key={app.id}
        data-testid={`connection-tile-${app.sources[0]?.slug.toLowerCase()}`}
        className="flex min-h-16 min-w-0 items-center gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-muted/60 focus-within:bg-muted/60"
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-start focus-visible:outline-ring"
          onClick={() => openApp(app)}
        >
          <IntegrationAppIcon appId={app.id} name={app.name} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-semibold leading-snug [overflow-wrap:anywhere]">
              {app.name}
            </span>
            {summary.status ? (
              <span
                className={
                  summary.isConnected
                    ? "text-xs text-success"
                    : summary.errors.length || summary.pending.length
                      ? "text-xs text-warning"
                      : "text-xs text-muted-foreground"
                }
              >
                {statusLabel(summary.status)}
                {summary.isConnected && summary.errors.length ? (
                  <>
                    {" "}
                    · <Trans>{summary.errors.length} need attention</Trans>
                  </>
                ) : null}
                {summary.isConnected && summary.pending.length ? (
                  <>
                    {" "}
                    · <Trans>{summary.pending.length} pending</Trans>
                  </>
                ) : null}
              </span>
            ) : app.firstParty ? (
              <span className="text-xs text-muted-foreground">
                <Trans>By Cogine</Trans>
              </span>
            ) : null}
          </span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 gap-1 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
          disabled={pending !== null}
          onClick={act}
          title={label}
          aria-label={label}
        >
          {summary.isConnected ? (
            <>
              <span>{label}</span>
              <ChevronRight aria-hidden className="size-3.5" />
            </>
          ) : waiting || old ? (
            label
          ) : (
            <Plus aria-hidden className="size-4" />
          )}
        </Button>
      </div>
    );
  }

  function renderAccount(row: Connection, item: ConnectionCatalogItem) {
    const editable = row.status === "connected" || row.status === "pending";
    return (
      <div
        key={row.id}
        data-testid={`connection-account-${row.id}`}
        className="flex min-w-0 flex-col gap-3 py-1.5"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            aria-hidden
            className="grid size-7 shrink-0 place-items-center text-muted-foreground"
          >
            <UserRound className="size-4" />
          </span>
          {editable ? (
            <div className="group/name relative flex min-w-24 flex-1 items-center">
              <Input
                value={labelDrafts[row.id] ?? row.displayName}
                aria-label={t`Account label`}
                className="min-w-0 flex-1 border-transparent bg-transparent ps-1 pe-1 @xl:pe-7 font-semibold shadow-none hover:bg-muted focus-visible:border-ring dark:bg-transparent"
                disabled={pending !== null}
                onChange={(event) =>
                  setLabelDrafts((current) => ({ ...current, [row.id]: event.target.value }))
                }
                onBlur={() => void renameAccount(row)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
              <Pencil
                aria-hidden
                className="pointer-events-none absolute end-2 hidden size-3.5 text-muted-foreground group-focus-within/name:hidden @xl:block"
              />
            </div>
          ) : (
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              {row.displayName}
            </span>
          )}
          <span
            className={
              row.status === "error"
                ? "text-xs text-destructive"
                : "inline-flex items-center gap-1.5 text-xs text-muted-foreground"
            }
          >
            {row.status === "connected" ? (
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
            ) : null}
            {statusLabel(row.status)}
          </span>
          <div className="flex flex-wrap gap-2">
            {row.status === "pending" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== null}
                onClick={() => void checkAccount(row, item)}
              >
                <Trans>Check status</Trans>
              </Button>
            ) : null}
            {!embedded && (row.status === "error" || row.status === "revoked") ? (
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== null}
                onClick={() => void connect(item, row)}
              >
                <Trans>Authorize again</Trans>
              </Button>
            ) : null}
            {!embedded && row.status !== "revoked" ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={pending !== null}
                onClick={() => void prepareRemoval(item, row)}
              >
                {row.status === "pending" ? (
                  <Trans>Cancel connection</Trans>
                ) : (
                  <Trans>Disconnect</Trans>
                )}
              </Button>
            ) : null}
            {embedded ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Manage`}
                      data-testid="connection-account-menu"
                      disabled={pending !== null}
                    />
                  }
                >
                  <Ellipsis />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {row.status === "error" || row.status === "revoked" ? (
                    <DropdownMenuItem onClick={() => void connect(item, row)}>
                      <Trans>Authorize again</Trans>
                    </DropdownMenuItem>
                  ) : null}
                  {row.status !== "revoked" ? (
                    <DropdownMenuItem
                      className="text-destructive"
                      onClick={() => void prepareRemoval(item, row)}
                    >
                      {row.status === "pending" ? (
                        <Trans>Cancel connection</Trans>
                      ) : (
                        <Trans>Disconnect</Trans>
                      )}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>
        {row.status === "connected" && row.connectorId === "native" && row.provider === "github" ? (
          <GithubRepositoryPicker connectionId={row.id} />
        ) : null}
        {row.status === "connected" && row.remoteAccountId ? (
          <details className="group/record text-xs text-muted-foreground @md:ms-10">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-foreground">
              <Trans>Account details</Trans>
              <ChevronRight aria-hidden className="size-3.5 group-open/record:rotate-90" />
            </summary>
            <p className="mt-2 break-all">
              <Trans>Authorization record: {row.remoteAccountId}</Trans>
            </p>
          </details>
        ) : null}
      </div>
    );
  }

  function renderDetail(item: ConnectionCatalogItem) {
    const accounts = catalogAccounts(connections, item);
    const current = accounts.filter((row) => row.status !== "revoked");
    const history = accounts.filter((row) => row.status === "revoked");
    const uninstallable = catalogUninstallAccounts(connections, item);
    return (
      <div data-testid="connection-detail" className="flex flex-col gap-5">
        {detailApp && detailApp.sources.length > 1 ? (
          <div className="flex flex-col gap-2">
            <label htmlFor="connection-source" className="text-sm font-medium">
              <Trans>Connection source</Trans>
            </label>
            <NativeSelect
              id="connection-source"
              value={itemKey(item)}
              disabled={pending !== null}
              onChange={(event) => {
                const source = detailApp.sources.find(
                  (entry) => itemKey(entry) === event.target.value,
                );
                if (source) openDetail(source);
              }}
            >
              {detailApp.sources.map((source) => (
                <NativeSelectOption key={itemKey(source)} value={itemKey(source)}>
                  {sourceLabel(source)} · {source.slug}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <section data-testid="connection-accounts" className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="flex items-center gap-2 text-base font-semibold">
              <span>
                <Trans>Accounts</Trans>
              </span>
              {detailApp && detailApp.sources.length > 1 ? null : (
                <span className="text-xs font-normal text-muted-foreground">
                  {sourceLabel(item)}
                </span>
              )}
            </h3>
            <div className="flex flex-wrap items-center gap-3">
              {isDeploymentOwner && item.connectorId === "native" ? (
                <a
                  href="/integrations/setup"
                  className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  <Trans>Application credentials</Trans>
                </a>
              ) : null}
              <Button size="sm" disabled={pending !== null} onClick={() => void connect(item)}>
                <Plus aria-hidden className="size-4" />
                <Trans>Add account</Trans>
              </Button>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-3 [&>div+div]:border-t [&>div+div]:pt-4">
            {current.length ? (
              current.map((row) => renderAccount(row, item))
            ) : (
              <p className="py-4 text-sm text-muted-foreground">
                <Trans>No active accounts.</Trans>
              </p>
            )}
            {history.length ? (
              <details className="group/history pt-2">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-1 text-sm text-muted-foreground hover:text-foreground">
                  <Trans>Disconnected accounts ({history.length})</Trans>
                  <ChevronDown aria-hidden className="size-4 group-open/history:rotate-180" />
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                  {history.map((row) => renderAccount(row, item))}
                </div>
              </details>
            ) : null}
          </div>
        </section>
        <section data-testid="connection-tools" className="border-t border-border/60 pt-4">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-3 text-left"
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((open) => !open)}
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              <Wrench aria-hidden className="size-4 text-muted-foreground" />
              {toolsLoading ? (
                <Trans>Tools</Trans>
              ) : (
                <Plural value={tools.length} one="# tool" other="# tools" />
              )}
            </span>
            <ChevronDown aria-hidden className={toolsOpen ? "size-4 rotate-180" : "size-4"} />
          </button>
          {toolsOpen ? (
            <div className="mt-3">
              {toolsLoading ? (
                <p className="text-sm text-muted-foreground">
                  <Trans>Loading tools…</Trans>
                </p>
              ) : toolsError ? (
                <p role="alert" className="text-sm text-destructive">
                  {toolsError}
                </p>
              ) : tools.length ? (
                <ul className="grid gap-2 @xl:grid-cols-2">
                  {tools.map((tool) => (
                    <li
                      key={tool.name}
                      title={tool.description}
                      className="ps-6 py-1 text-sm break-words text-muted-foreground"
                    >
                      {displayToolName(tool.name)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <Trans>No tools available.</Trans>
                </p>
              )}
            </div>
          ) : null}
        </section>
        {uninstallable.length ? (
          <div className="flex justify-end">
            <Button
              variant="ghost"
              size="sm"
              disabled={pending !== null}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => void prepareRemoval(item)}
            >
              <Trans>Uninstall source</Trans>
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const toolSources = (
    <div className={embedded ? "space-y-6" : "mt-4 space-y-4"}>
      {!embedded ? (
        <Button
          variant="outline"
          disabled={!ownerKey || !spaceId}
          onClick={() => setPluginsOpen((open) => !open)}
        >
          <Trans>GitHub plugins</Trans>
        </Button>
      ) : null}
      {embedded ? (
        <McpServersOverlay view="list" onClose={onClose} reviewServerId={reviewServerId} />
      ) : null}
      {pluginsOpen || (embedded && ownerKey && spaceId) ? (
        <PluginInstallsPanel
          ownerKey={ownerKey}
          spaceId={spaceId}
          onClose={() => setPluginsOpen(false)}
          showInstall={pluginsOpen}
          scopeCurrent={embedded ? spaceCurrent : undefined}
          onOpenMcp={openMcpSources}
        />
      ) : null}
      {catalogFeedEnabled && (!embedded || domainSearch) ? (
        <Card data-testid="integrations-catalog-feed">
          <CardHeader>
            <CardTitle>
              <Trans>Search by domain</Trans>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void searchCatalogFeed();
              }}
            >
              <Input
                value={catalogFeedQuery}
                disabled={catalogFeedPending}
                onChange={(event) => {
                  setCatalogFeedQuery(event.target.value);
                  setCatalogFeedResults([]);
                  setCatalogFeedError(null);
                  setCatalogFeedSearched(false);
                }}
                placeholder="github.com"
                aria-label={t`Integration domain`}
              />
              <Button
                type="submit"
                variant="secondary"
                className="rounded-full"
                size="sm"
                disabled={!catalogFeedQuery.trim() || catalogFeedPending}
              >
                {catalogFeedPending ? <Trans>Searching…</Trans> : <Trans>Search</Trans>}
              </Button>
            </form>
            {catalogFeedError ? (
              <p className="text-sm text-destructive">{catalogFeedError}</p>
            ) : null}
            {catalogFeedSearched && !catalogFeedPending && catalogFeedResults.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <Trans>No results</Trans>
              </p>
            ) : null}
            {catalogFeedResults.map((result) => (
              <div
                key={`${result.domain}:${result.name}:${result.pageUrl ?? ""}`}
                className="rounded-xl border border-border/70 p-3"
              >
                <div className="flex items-center gap-3">
                  <IntegrationAppIcon appId={integrationCatalogIconId(result)} name={result.name} />
                  <div className="min-w-0">
                    <div className="font-medium text-foreground">
                      {result.pageUrl ? (
                        <a
                          href={result.pageUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="hover:underline"
                        >
                          {result.name}
                        </a>
                      ) : (
                        result.name
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">{result.domain}</div>
                  </div>
                </div>
                {result.description ? (
                  <p className="mt-2 text-sm leading-5 text-muted-foreground">
                    {result.description}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  {result.surfaces.map((surface) => {
                    const canAdd =
                      Boolean(surface.source) &&
                      (surface.kind === "mcp" || surface.kind === "openapi");
                    return (
                      <Button
                        key={`${result.domain}:${surface.slug}`}
                        type="button"
                        variant="secondary"
                        className="rounded-full"
                        size="sm"
                        disabled={!canAdd}
                        title={canAdd ? undefined : t`Manual setup required`}
                        onClick={() => beginCatalogSurface(result, surface)}
                      >
                        {surface.kind.toUpperCase()} · {canAdd ? t`Add` : t`Manual`}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {!embedded ? (
        <div data-testid="integrations-advanced-add" className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            className="rounded-full"
            size="sm"
            onClick={() => beginSource("mcp")}
          >
            <Trans>Add MCP server</Trans>
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="rounded-full"
            size="sm"
            onClick={() => beginSource("api")}
          >
            <Trans>Add OpenAPI</Trans>
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="rounded-full"
            size="sm"
            onClick={() => beginSource("graphql")}
          >
            <Trans>Add GraphQL</Trans>
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="rounded-full"
            size="sm"
            onClick={() => beginSource("executor")}
          >
            <Trans>Add Executor</Trans>
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="rounded-full"
            size="sm"
            onClick={() => beginSource("treg")}
          >
            <Trans>Add Treg</Trans>
          </Button>
        </div>
      ) : null}

      {sourceError ? <p className="text-sm text-destructive">{sourceError}</p> : null}

      {sourceKind ? (
        <Card>
          <CardHeader>
            <CardTitle>
              {sourceKind === "treg" ? (
                <Trans>Connect Treg</Trans>
              ) : sourceKind === "executor" ? (
                <Trans>Connect Executor</Trans>
              ) : sourceKind === "mcp" ? (
                <Trans>Add remote MCP server</Trans>
              ) : sourceKind === "graphql" ? (
                <Trans>Add GraphQL endpoint</Trans>
              ) : (
                <Trans>Import OpenAPI</Trans>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input
              disabled={sourceInputsLocked}
              value={sourceName}
              onChange={(event) => {
                if (manualSourceAttempt.current || sourceInputsLocked) return;
                invalidateSourceReview();
                setSourceName(event.target.value);
              }}
              placeholder={t`Display name`}
            />
            {sourceKind !== "treg" ? (
              <Input
                disabled={sourceInputsLocked}
                value={sourceUrl}
                onChange={(event) => {
                  if (manualSourceAttempt.current || sourceInputsLocked) return;
                  invalidateSourceReview();
                  setSourceUrl(event.target.value);
                }}
                placeholder={
                  sourceKind === "mcp"
                    ? "https://example.com/mcp"
                    : sourceKind === "executor"
                      ? "https://executor.example/mcp"
                      : sourceKind === "graphql"
                        ? "https://example.com/graphql"
                        : "https://example.com/openapi.json"
                }
              />
            ) : null}
            {sourceKind !== "treg" && sourceKind !== "executor" ? (
              <NativeSelect
                className="w-full"
                disabled={sourceInputsLocked}
                value={authType}
                onChange={(event) => {
                  if (manualSourceAttempt.current || sourceInputsLocked) return;
                  invalidateSourceReview();
                  setAuthType(event.target.value as typeof authType);
                }}
              >
                <NativeSelectOption value="none">
                  <Trans>No authentication</Trans>
                </NativeSelectOption>
                <NativeSelectOption value="bearer">
                  <Trans>Bearer token</Trans>
                </NativeSelectOption>
                <NativeSelectOption value="header">
                  <Trans>API key header</Trans>
                </NativeSelectOption>
              </NativeSelect>
            ) : null}
            {authType === "header" && sourceKind !== "treg" && sourceKind !== "executor" ? (
              <Input
                disabled={sourceInputsLocked}
                value={authName}
                onChange={(event) => {
                  if (manualSourceAttempt.current || sourceInputsLocked) return;
                  invalidateSourceReview();
                  setAuthName(event.target.value);
                }}
                placeholder={t`Header name`}
              />
            ) : null}
            {sourceKind === "treg" || sourceKind === "executor" || authType !== "none" ? (
              <Input
                type="password"
                autoComplete="new-password"
                disabled={sourceInputsLocked}
                value={credential}
                onChange={(event) => {
                  if (manualSourceAttempt.current || sourceInputsLocked) return;
                  invalidateSourceReview();
                  setCredential(event.target.value);
                }}
                placeholder={
                  sourceKind === "treg"
                    ? t`Treg token`
                    : sourceKind === "executor"
                      ? t`Executor token`
                      : t`Credential`
                }
              />
            ) : null}
            <p className="text-xs leading-5 text-muted-foreground">
              <Trans>Credentials are encrypted and never sent to the model.</Trans>
            </p>
            {sourceHint ? (
              <p className="text-xs leading-5 text-muted-foreground">{sourceHint}</p>
            ) : null}
            {sourceKind === "api" && sourceReview ? (
              <OpenApiImportReview
                state={sourceReview}
                onConfirm={() => void sourceImport.current?.confirm()}
                onCheck={() => void sourceImport.current?.check()}
                onPreview={() => void previewOpenApi()}
              />
            ) : null}
            <div className="flex gap-2">
              {sourceKind !== "api" || !sourceReview ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="rounded-full"
                  size="sm"
                  disabled={
                    manualSourcePending ||
                    pending === "install-source" ||
                    (sourceKind === "api" && (!ownerKey || !spaceId))
                  }
                  onClick={() =>
                    sourceKind === "api" ? void previewOpenApi() : void installSource()
                  }
                >
                  {sourceKind === "api" ? (
                    <Trans>Preview</Trans>
                  ) : manualSourcePending ? (
                    <Trans>Verifying…</Trans>
                  ) : (
                    <Trans>Verify and add</Trans>
                  )}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                className="rounded-full"
                size="sm"
                onClick={() => {
                  invalidateSourceReview();
                  setSourceKind(null);
                }}
              >
                {manualSourcePending ||
                (sourceReview &&
                  ["confirming", "pending", "unknown", "terminal"].includes(sourceReview.phase)) ? (
                  <Trans>Close</Trans>
                ) : (
                  <Trans>Cancel</Trans>
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <div>
        <div className="mb-3 text-sm font-medium text-foreground/75">
          <Trans>Tool sources</Trans>
        </div>
        {sources.length === 0 && !sourceKind ? (
          <p className="text-muted-foreground/80">
            <Trans>No MCP or API tool sources installed yet.</Trans>
          </p>
        ) : null}
        {sources.map((source) => (
          <div
            key={source.id}
            className={
              embedded
                ? "flex min-h-[50px] items-center gap-4 border-b border-border py-2"
                : "flex items-center gap-4 rounded-xl px-3 py-2.5"
            }
          >
            <div className="grid h-[42px] w-[42px] place-items-center rounded-xl bg-accent font-semibold uppercase text-foreground">
              {source.kind === "mcp" ? "M" : source.kind === "graphql" ? "G" : "A"}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[15.5px] font-medium text-foreground">{source.name}</div>
              <div className="truncate text-[13.5px] text-muted-foreground/70">
                {source.kind.toUpperCase()} · {source.source} ·{" "}
                {source.secretConfigured ? <Trans>credential saved</Trans> : <Trans>no auth</Trans>}
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              className="rounded-full"
              size="sm"
              disabled={pending === source.id}
              onClick={() => void removeSource(source)}
            >
              {pending === source.id ? <Trans>Removing…</Trans> : <Trans>Remove</Trans>}
            </Button>
          </div>
        ))}
        {!embedded && onOpenMcp ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="mt-2 px-0 text-muted-foreground"
            onClick={onOpenMcp}
          >
            <Trans>Manage MCP servers</Trans>
          </Button>
        ) : null}
      </div>
    </div>
  );
  const addMenu = embedded ? (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" data-testid="integration-add-menu" />}>
        <Plus /> <Trans>Add</Trans>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            setAddingMcp(true);
          }}
        >
          <Trans>Add MCP server</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            beginSource("api");
          }}
        >
          <Trans>Add OpenAPI</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            beginSource("graphql");
          }}
        >
          <Trans>Add GraphQL</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            beginSource("executor");
          }}
        >
          <Trans>Add Executor</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            beginSource("treg");
          }}
        >
          <Trans>Add Treg</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!ownerKey || !spaceId}
          onClick={() => {
            setCatalogFilter("sources");
            setPluginsOpen(true);
          }}
        >
          <Trans>Install plugin</Trans>
        </DropdownMenuItem>
        {catalogFeedEnabled ? (
          <DropdownMenuItem
            onClick={() => {
              setCatalogFilter("sources");
              setDomainSearch(true);
            }}
          >
            <Trans>Search by domain</Trans>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          onClick={() => {
            setCatalogFilter("sources");
            setSetupOpen(true);
          }}
        >
          <Trans>Browse MCP servers</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
  const content = (
    <Tabs
      value={catalogFilter}
      className="@container flex min-h-0 flex-1 flex-col gap-0"
      onValueChange={(value) => {
        const next = value as typeof catalogFilter;
        setCatalogFilter(next);
        setVisibleCount(CONNECTION_CATALOG_PAGE_SIZE);
        if (next === "all" || next === "connected") void refreshBundles();
      }}
    >
      {!detailItem && !activeBundle && !addingMcp ? (
        <div className="flex flex-col gap-3 border-b border-border px-4 py-3 @xl:flex-row-reverse @xl:items-center @xl:justify-between @xl:px-8">
          <div className="relative flex min-w-0 items-center gap-3 @xl:w-56">
            <Search
              aria-hidden
              className="pointer-events-none absolute start-3 size-4 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setVisibleCount(CONNECTION_CATALOG_PAGE_SIZE);
              }}
              aria-label={t`Search apps`}
              placeholder={t`Search apps`}
              className="h-9 rounded-full border-transparent bg-muted ps-9 shadow-none md:text-sm"
            />
            {embedded && !headerActions ? addMenu : null}
          </div>
          <TabsList
            variant="line"
            className="max-w-full justify-start overflow-x-auto"
            aria-label={t`Application filter`}
          >
            <TabsTrigger value="all">
              <Trans>All apps</Trans> ·{" "}
              {apps.length + Number(Boolean(localT3)) + extraAllBundlesCount}
            </TabsTrigger>
            <TabsTrigger value="connected">
              <Trans>Connected</Trans> ·{" "}
              {connectedApps.size + Number(localT3 === "connected") + extraConnectedBundlesCount}
            </TabsTrigger>
            {embedded ? (
              <TabsTrigger value="sources">
                <Trans>Tool sources</Trans>
              </TabsTrigger>
            ) : null}
          </TabsList>
        </div>
      ) : null}

      <div
        id="integration-list"
        className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-5 @xl:px-8"
      >
        {addingMcp ? (
          <McpServersOverlay
            view="add"
            onClose={() => setAddingMcp(false)}
            onAdded={() => {
              setAddingMcp(false);
              void refreshBundles();
            }}
          />
        ) : (
          <>
            {!embedded && !detailItem && !activeBundle ? (
              <Button
                variant="outline"
                className="mb-4"
                onClick={() => setSetupOpen((current) => !current)}
              >
                <Trans>Browse MCP servers</Trans>
              </Button>
            ) : null}
            {setupOpen &&
            !detailItem &&
            !activeBundle &&
            (!embedded || catalogFilter === "sources") ? (
              <div className="mb-6">
                <IntegrationSetup
                  botId={activeBotId}
                  onDone={() => {
                    setSetupOpen(false);
                    void refresh().catch((err: unknown) =>
                      setCatalogError(errorText(err, t`Could not load integrations`)),
                    );
                  }}
                />
              </div>
            ) : null}
            {catalogError ? (
              <div className="mb-4 flex flex-col gap-2">
                <p role="alert" className="text-sm text-destructive">
                  {catalogError}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending !== null}
                  onClick={() => void refreshStatus()}
                >
                  <Trans>Refresh status</Trans>
                </Button>
              </div>
            ) : null}
            {notice ? (
              <p role="status" className="mb-4 text-sm text-muted-foreground">
                {notice}
              </p>
            ) : null}

            {activeBundle ? (
              <AppBundleDetail
                key={activeBundle.manifest.appKey}
                state={activeBundle}
                onRefresh={async () => {
                  await refreshBundles();
                  onConnectionsChanged?.();
                }}
                onOpenMessaging={onOpenMessaging}
                onOpenPlugins={
                  embedded && ownerKey && spaceId
                    ? () => {
                        setActiveBundleKey(null);
                        setCatalogFilter("sources");
                        setPluginsOpen(true);
                      }
                    : undefined
                }
              />
            ) : detailItem ? (
              nativeAccount ? (
                <NativeAccountConnect
                  key={`${itemKey(detailItem)}:${nativeAccount.previous?.id ?? "new"}`}
                  appId={nativeAccount.appId}
                  previousConnectionId={nativeAccount.previous?.id}
                  onSubmit={(input) => connect(detailItem, nativeAccount.previous, input)}
                  onCancel={closeDetail}
                  authorizationUrl={nativeAuthorizationUrl}
                />
              ) : (
                renderDetail(detailItem)
              )
            ) : (
              <>
                {catalogFilter !== "sources" ? (
                  <TabsContent value={catalogFilter} className="flex flex-col gap-5">
                    {loading ? (
                      <p className="text-muted-foreground">
                        <Trans>Loading integrations…</Trans>
                      </p>
                    ) : null}
                    {!loading && !catalog.length && !localT3 && appBundleStates.length === 0 ? (
                      <p className="text-muted-foreground">
                        <Trans>Configure a plugin catalog on the server to connect apps.</Trans>
                      </p>
                    ) : null}
                    {!loading &&
                    (catalog.length > 0 || localT3 || appBundleStates.length > 0) &&
                    !visible.length &&
                    !showLocalT3 &&
                    visibleBundles.length === 0 ? (
                      <p className="text-muted-foreground">
                        {query.trim() ? (
                          <Trans>No apps match your search.</Trans>
                        ) : (
                          <Trans>No connected apps.</Trans>
                        )}
                      </p>
                    ) : null}
                    {visibleBundles.length > 0 ? (
                      <div className="space-y-2.5" data-testid="app-bundles-section">
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            <Trans>App bundles · Channel, MCP & Skills</Trans>
                          </h3>
                        </div>
                        <div className="-mx-2 grid grid-cols-1 gap-x-9 gap-y-1 @xl:grid-cols-2 @5xl:grid-cols-3">
                          {visibleBundles.map((bundle) => {
                            const statusParts: string[] = [];
                            if (bundle.messagingConnected) statusParts.push(t`Messaging`);
                            if (bundle.mcpServers.length > 0) {
                              statusParts.push(
                                bundle.activeToolCount > 0
                                  ? t`${bundle.activeToolCount} tools`
                                  : t`MCP`,
                              );
                            }
                            if (bundle.skills.length > 0) {
                              statusParts.push(
                                bundle.skills.length === 1
                                  ? t`1 skill`
                                  : t`${bundle.skills.length} skills`,
                              );
                            }
                            return (
                              <Button
                                key={bundle.manifest.appKey}
                                type="button"
                                variant="ghost"
                                data-testid={`app-bundle-card-${bundle.manifest.appKey}`}
                                className="h-full min-h-16 w-full justify-start gap-3 overflow-hidden rounded-lg px-2 py-2 text-left text-sm font-semibold hover:bg-muted/60"
                                onClick={() => setActiveBundleKey(bundle.manifest.appKey)}
                              >
                                <IntegrationAppIcon
                                  appId={bundle.manifest.iconId}
                                  name={bundle.manifest.displayName}
                                />
                                <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                                  <span className="flex max-w-full flex-wrap items-center gap-1.5">
                                    <span className="truncate">{bundle.manifest.displayName}</span>
                                    {bundle.hasGuidanceDrift ? (
                                      <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                                        <Trans>Needs review</Trans>
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className="w-full truncate text-xs font-normal text-muted-foreground">
                                    {statusParts.length > 0
                                      ? statusParts.join(" · ")
                                      : bundle.manifest.summary}
                                  </span>
                                </span>
                                <ChevronRight
                                  aria-hidden
                                  className="ms-auto me-2 size-4 shrink-0 text-muted-foreground"
                                />
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                    <div
                      data-testid="featured-connectors"
                      className="-mx-2 grid grid-cols-1 gap-x-9 gap-y-1 @xl:grid-cols-2 @5xl:grid-cols-3"
                    >
                      {rendered.filter((app) => connectedApps.has(app)).map(renderCatalogTile)}
                      {showLocalT3 ? (
                        <div className="flex min-w-0 flex-col gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            className="h-full min-h-16 w-full justify-start gap-3 rounded-lg px-2 py-2 text-sm font-semibold hover:bg-muted/60"
                            disabled={connectingT3}
                            onClick={() => void openLocalT3()}
                          >
                            <IntegrationAppIcon appId="t3" name="T3" />
                            <span className="flex flex-col items-start gap-1">
                              <span>T3</span>
                              {connectingT3 || localT3 !== "ready" ? (
                                <span className="text-xs text-muted-foreground">
                                  {connectingT3 ? (
                                    <Trans>Connecting…</Trans>
                                  ) : localT3 === "connected" ? (
                                    <Trans>Connected</Trans>
                                  ) : (
                                    <Trans>Manage</Trans>
                                  )}
                                </span>
                              ) : null}
                            </span>
                            <ChevronRight
                              aria-hidden
                              className="ms-auto me-2 size-4 text-muted-foreground"
                            />
                          </Button>
                          {localT3Error ? (
                            <p role="alert" className="text-sm text-destructive">
                              {localT3Error}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {rendered.filter((app) => !connectedApps.has(app)).map(renderCatalogTile)}
                    </div>
                    {rendered.length < visible.length ? (
                      <div className="flex justify-center">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            setVisibleCount((count) => count + CONNECTION_CATALOG_PAGE_SIZE)
                          }
                        >
                          <Trans>Show more</Trans>
                        </Button>
                      </div>
                    ) : null}
                  </TabsContent>
                ) : null}

                {embedded ? (
                  catalogFilter === "sources" ? (
                    <TabsContent value="sources">{toolSources}</TabsContent>
                  ) : null
                ) : (
                  <details
                    data-testid="integrations-advanced"
                    className="group mt-8"
                    onToggle={(event) => {
                      if (!(event.currentTarget as HTMLDetailsElement).open) {
                        setPluginsOpen(false);
                        invalidateSourceReview();
                        setSourceKind(null);
                        setSourceError(null);
                        setSourceHint(null);
                        setSourceName("");
                        setSourceUrl("");
                        setCredential("");
                        setAuthType("none");
                        setAuthName("x-api-key");
                      }
                    }}
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-[14px] text-muted-foreground">
                      <span className="text-muted-foreground">
                        <Trans>Advanced</Trans>
                      </span>
                      <span
                        aria-hidden="true"
                        className="transition-transform group-open:rotate-90"
                      >
                        ›
                      </span>
                    </summary>

                    {toolSources}
                  </details>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Tabs>
  );
  const confirmation = (
    <AlertDialog
      open={removal !== null}
      onOpenChange={(open) => {
        if (!open && pending !== "remove") setRemoval(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {removal?.account ? (
              <Trans>Disconnect this account?</Trans>
            ) : (
              <Trans>Uninstall this source?</Trans>
            )}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {removal ? (
              <>
                {removal.item.name} · {sourceLabel(removal.item)} · {removal.item.slug}
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="flex flex-col gap-2 text-sm">
          {removal?.targets.map((row) => (
            <li key={row.id}>{row.displayName}</li>
          ))}
        </ul>
        {!removal?.account &&
        removal &&
        catalogAccounts(connections, removal.item).some((row) => row.status === "error") ? (
          <p className="text-sm text-muted-foreground">
            <Trans>Accounts that need attention are kept. Manage them individually.</Trans>
          </p>
        ) : null}
        <p className="text-sm text-muted-foreground">
          <Trans>Other sources stay connected. Operations already sent may still finish.</Trans>
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending === "remove"}>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending === "remove"}
            onClick={() => void runRemoval()}
          >
            {pending === "remove" ? (
              <Trans>Disconnecting…</Trans>
            ) : removal?.account ? (
              <Trans>Disconnect account</Trans>
            ) : (
              <Trans>Uninstall source</Trans>
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  if (embedded)
    return (
      <>
        {headerActions && !detailItem && !activeBundle && !addingMcp
          ? createPortal(addMenu, headerActions)
          : null}
        {content}
        {confirmation}
      </>
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancelNativeAttempt(false);
          onClose();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[760px] max-h-[calc(100%-2rem)] w-[1080px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-card p-0 sm:max-w-[1080px]"
      >
        <DialogHeader className="flex-row items-center justify-between px-6 pt-6 sm:px-8">
          <div className="flex min-w-0 items-center gap-3">
            {activeBundle ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t`Back`}
                onClick={() => setActiveBundleKey(null)}
              >
                <ChevronLeft />
              </Button>
            ) : detailItem ? (
              <Button variant="ghost" size="icon-sm" aria-label={t`Back`} onClick={closeDetail}>
                <ChevronLeft />
              </Button>
            ) : null}
            {activeBundle ? (
              <IntegrationAppIcon
                appId={activeBundle.manifest.iconId}
                name={activeBundle.manifest.displayName}
              />
            ) : detailApp ? (
              <IntegrationAppIcon appId={detailApp.id} name={detailApp.name} />
            ) : null}
            <DialogTitle className="truncate">
              {activeBundle ? (
                activeBundle.manifest.displayName
              ) : detailApp ? (
                detailApp.name
              ) : (
                <Trans>Integrations</Trans>
              )}
            </DialogTitle>
          </div>
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={t`Close integrations`} />}
          >
            <X />
          </DialogClose>
        </DialogHeader>

        {content}
      </DialogContent>
      {confirmation}
    </Dialog>
  );
}
